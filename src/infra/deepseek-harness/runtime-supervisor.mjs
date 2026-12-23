#!/usr/bin/env node

import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { clearTimeout } from 'node:timers';
import { writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { URL } from 'node:url';
import {
  classifyWindowsProcessWithoutCreationTime,
  cleanupDeepSeekRuntimeResources,
  assertDeepSeekRuntimeCreationAllowedLocked,
  planWindowsProcessTreeTermination,
  isWindowsProcessTreeAlive,
  listWindowsProcesses,
  markDeepSeekCleanupBarrierLocked,
  publishDeepSeekStartupBarrierLocked,
  releaseDeepSeekStartupBarrierLocked,
  resolveWindowsProcessCreatedAt,
  validateDeepSeekRuntimeCleanup,
  waitForDeepSeekRuntimeTreeExit,
  withDeepSeekRuntimeStateFileLock,
} from './runtime-state-lock.mjs';

const ownerDirectory = process.env.TAKT_DSH_OWNER_DIRECTORY;
const stateDirectory = process.env.TAKT_DSH_STATE_DIRECTORY;
const managedPackageDirectory = process.env.TAKT_DSH_MANAGED_PACKAGE_DIRECTORY;
const parentPid = Number(process.env.TAKT_DSH_PARENT_PID);
if (!ownerDirectory || !stateDirectory || !managedPackageDirectory || !Number.isSafeInteger(parentPid) || parentPid <= 0) {
  process.exit(70);
}

const cleanupConfirmationPath = process.env.TAKT_DSH_CLEANUP_CONFIRMATION;
const cleanupRoot = process.env.TAKT_DSH_CLEANUP_ROOT;
let cleanupPaths = [];
try {
  if (process.env.TAKT_DSH_CLEANUP_PATHS !== undefined) {
    cleanupPaths = JSON.parse(process.env.TAKT_DSH_CLEANUP_PATHS);
  }
  const cleanupMetadataPresent = cleanupConfirmationPath !== undefined
    || cleanupRoot !== undefined
    || process.env.TAKT_DSH_CLEANUP_PATHS !== undefined;
  if (cleanupMetadataPresent && (cleanupConfirmationPath === undefined
    || cleanupRoot === undefined
    || process.env.TAKT_DSH_CLEANUP_PATHS === undefined)) {
    process.exit(70);
  }
  validateDeepSeekRuntimeCleanup(stateDirectory, cleanupPaths, cleanupConfirmationPath, cleanupRoot);
} catch {
  process.exit(70);
}

const npmPluginFailureMarkerPath = process.env.TAKT_DSH_NPM_PLUGIN_FAILURE_MARKER_PATH;
if (npmPluginFailureMarkerPath !== undefined && npmPluginFailureMarkerPath.length === 0) {
  process.exit(70);
}

let npmPluginEntrypoints = [];
try {
  npmPluginEntrypoints = JSON.parse(process.env.TAKT_DSH_NPM_PLUGIN_ENTRYPOINTS ?? '[]');
  if (!Array.isArray(npmPluginEntrypoints)
    || npmPluginEntrypoints.some((entrypoint) => typeof entrypoint !== 'string' || !entrypoint.startsWith('file://'))) {
    process.exit(70);
  }
} catch {
  process.exit(70);
}

const require = createRequire(join(managedPackageDirectory, 'package.json'));
const runtimePackage = require('@deepseek-ai/dsh/package.json');
const runtimeBin = require.resolve(`@deepseek-ai/dsh/${runtimePackage.bin.dsh}`);
const ownerPath = join(ownerDirectory, `${process.pid}.json`);
let runtime;
let runtimeCreatedAt;
let terminationPromise;
let npmPluginLoadFailureObserved = false;
let runtimeDiagnosticLine = '';
let resolveRuntimeStderrClosed;
let runtimeStderrClosedSettled = false;
const runtimeStderrClosed = new Promise((resolve) => { resolveRuntimeStderrClosed = resolve; });
const CORDIS_NPM_PLUGIN_LOAD_FAILURE_MARKER = 'TAKT_DSH_CORDIS_NPM_PLUGIN_LOAD_FAILURE';
const MAX_RUNTIME_DIAGNOSTIC_LINE_LENGTH = 16_384;
const runtimeDiagnosticToken = randomBytes(32);
// `node --import` needs a file URL on Windows, where an absolute path parses as a c: scheme.
const runtimeDiagnosticObserver = new URL('./runtime-diagnostic-observer.mjs', import.meta.url).href;
const runtimeBootModule = createRequire(runtimeBin).resolve('@deepseek-ai/dsh-app-boot');
let resolveOwnerReady;
const ownerReady = new Promise((resolve) => { resolveOwnerReady = resolve; });

/** Bind diagnostic events to this invocation so child plugins cannot impersonate the observer. */
function inspectRuntimeDiagnosticLine(line) {
  let diagnostic;
  try {
    diagnostic = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof diagnostic?.entrypoint !== 'string' || !npmPluginEntrypoints.includes(diagnostic.entrypoint)) return;
  if (typeof diagnostic.token !== 'string' || diagnostic.token.length !== runtimeDiagnosticToken.length * 2) return;
  const receivedToken = Buffer.from(diagnostic.token, 'hex');
  if (receivedToken.length !== runtimeDiagnosticToken.length
    || !timingSafeEqual(receivedToken, runtimeDiagnosticToken)) return;
  npmPluginLoadFailureObserved = true;
  if (npmPluginFailureMarkerPath !== undefined) {
    try {
      writeFileSync(npmPluginFailureMarkerPath, 'npm-plugin-load-failure\n', { mode: 0o600 });
    } catch {
      // The marker channel must not change startup behavior; the stderr marker remains a fallback.
    }
  }
  if (runtime?.pid !== undefined) signalProcessGroup(runtime.pid, 'SIGTERM');
}

/** Consume private observer events while bounding the pending line. */
function inspectRuntimeDiagnostic(chunk) {
  const lines = `${runtimeDiagnosticLine}${chunk.toString('utf8')}`.split(/\r?\n/u);
  runtimeDiagnosticLine = lines.pop() ?? '';
  if (runtimeDiagnosticLine.length > MAX_RUNTIME_DIAGNOSTIC_LINE_LENGTH) {
    runtimeDiagnosticLine = runtimeDiagnosticLine.slice(-MAX_RUNTIME_DIAGNOSTIC_LINE_LENGTH);
  }
  for (const line of lines) inspectRuntimeDiagnosticLine(line);
}

/** Let shutdown publish its one fixed safe marker after observer events settle. */
function settleRuntimeStderr() {
  if (runtimeStderrClosedSettled) return;
  runtimeStderrClosedSettled = true;
  resolveRuntimeStderrClosed();
}

/** Drain diagnostics briefly, then close pipes that detached descendants may still hold open. */
async function drainRuntimeStderr() {
  let timeout;
  try {
    await Promise.race([
      runtimeStderrClosed,
      new Promise((resolve) => { timeout = setTimeout(resolve, 1_000); }),
    ]);
  } finally {
    clearTimeout(timeout);
    runtime.stderr?.destroy();
    settleRuntimeStderr();
  }
}

/** Atomically publish the supervised runtime PID and optional failed-cleanup marker. */
async function writeOwner(cleanupFailure = false) {
  if (runtime?.pid === undefined) return;
  if (process.platform === 'win32' && runtimeCreatedAt === undefined) {
    runtimeCreatedAt = await resolveWindowsProcessCreatedAt(runtime.pid);
  }
  const tempPath = `${ownerPath}.${process.pid}.tmp`;
  const record = {
    parentPid,
    supervisorPid: process.pid,
    runtimePid: runtime.pid,
    ...(process.platform === 'win32' ? { runtimeCreatedAt } : {}),
    ...(cleanupConfirmationPath === undefined ? {} : {
      cleanupPaths,
      cleanupConfirmationPath,
      cleanupRoot,
    }),
    ...(cleanupFailure ? { cleanupFailed: true } : {}),
  };
  await mkdir(dirname(ownerPath), { recursive: true, mode: 0o700 });
  await writeFile(tempPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  try {
    await rename(tempPath, ownerPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

/** Probe the whole runtime group, preserving uncertainty as distinct from exit. */
function processGroupState(pid) {
  if (process.platform === 'win32') {
    // The supervisor owns this ChildProcess; an open handle proves the leader is alive
    // without a slow process-list lookup.
    if (runtime !== null && runtime !== undefined && runtime.exitCode === null && runtime.signalCode === null) {
      return true;
    }
    if (Number.isFinite(runtimeCreatedAt)) {
      return isWindowsProcessTreeAlive(listWindowsProcesses(), pid, runtimeCreatedAt);
    }
    return classifyWindowsProcessWithoutCreationTime(listWindowsProcesses(), pid);
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    return undefined;
  }
}

/** Wait a bounded interval for every tool/runtime process in the group to exit. */
async function waitForProcessGroupExit(pid, timeoutMs) {
  return waitForDeepSeekRuntimeTreeExit({
    probe: () => processGroupState(pid),
    timeoutMs,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}

/** Signal the entire supervised group without surfacing raw OS diagnostic text. */
function signalProcessGroup(pid, signal) {
  if (process.platform === 'win32') return terminateWindowsProcessTree(pid);
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return true;
    return false;
  }
}

/** End a Windows runtime tree; taskkill /T is the OS-provided descendant termination. */
function terminateWindowsProcessTree(pid) {
  const systemRoot = process.env.SystemRoot ?? process.env.windir;
  const taskkill = systemRoot === undefined ? 'taskkill' : join(systemRoot, 'System32', 'taskkill.exe');
  const processes = listWindowsProcesses();
  const plan = planWindowsProcessTreeTermination(pid, runtime, runtimeCreatedAt, processes);
  if (plan === null) return false;
  if (plan.alreadyDone) return true;
  const targets = plan.targets;
  if (targets.length === 0) return true;
  const args = targets.flatMap((targetPid) => ['/PID', String(targetPid), '/T', '/F']);
  const result = spawnSync(taskkill, args.length > 0 ? args : ['/PID', String(pid), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: 10_000,
  });
  if (!Number.isFinite(runtimeCreatedAt)) {
    return classifyWindowsProcessWithoutCreationTime(listWindowsProcesses(), pid) === false;
  }
  if (result.error?.code === 'ENOENT') return isWindowsProcessTreeAlive(listWindowsProcesses(), pid, runtimeCreatedAt) === false;
  return isWindowsProcessTreeAlive(listWindowsProcesses(), pid, runtimeCreatedAt) === false;
}

/** Persist failed cleanup, including unpublished runtime PIDs, or retain the state lock. */
async function recordUnconfirmedCleanup(lock) {
  try {
    await writeOwner(true);
  } catch {
    try {
      await markDeepSeekCleanupBarrierLocked(stateDirectory, ownerDirectory, runtime?.pid, runtimeCreatedAt);
    } catch {
      lock.retain();
    }
  }
}

/** Escalate TERM to KILL under the state lock; remove owners only after proven exit. */
async function cleanRuntimeGroupLocked(lock) {
  if (runtime?.pid === undefined) {
    try {
      await cleanupDeepSeekRuntimeResources(stateDirectory, cleanupPaths, cleanupConfirmationPath, cleanupRoot);
      if (cleanupConfirmationPath === undefined) await rm(ownerPath, { force: true });
      return true;
    } catch {
      await recordUnconfirmedCleanup(lock);
      return false;
    }
  }
  signalProcessGroup(runtime.pid, 'SIGTERM');
  // Process enumeration is slow on Windows; keep enough probes to observe a delayed exit
  // while staying well inside the parent's receipt grace period.
  const termGraceMs = process.platform === 'win32' ? 2_000 : 1_000;
  const killGraceMs = process.platform === 'win32' ? 3_000 : 2_000;
  if (await waitForProcessGroupExit(runtime.pid, termGraceMs)) {
    try {
      await cleanupDeepSeekRuntimeResources(stateDirectory, cleanupPaths, cleanupConfirmationPath, cleanupRoot);
      if (cleanupConfirmationPath === undefined) await rm(ownerPath, { force: true });
      return true;
    } catch {
      await recordUnconfirmedCleanup(lock);
      return false;
    }
  }
  signalProcessGroup(runtime.pid, 'SIGKILL');
  if (await waitForProcessGroupExit(runtime.pid, killGraceMs)) {
    try {
      await cleanupDeepSeekRuntimeResources(stateDirectory, cleanupPaths, cleanupConfirmationPath, cleanupRoot);
      if (cleanupConfirmationPath === undefined) await rm(ownerPath, { force: true });
      return true;
    } catch {
      await recordUnconfirmedCleanup(lock);
      return false;
    }
  }
  await recordUnconfirmedCleanup(lock);
  return false;
}

/** Acquire the shared state lock before group termination and owner removal. */
async function cleanRuntimeGroup() {
  return withDeepSeekRuntimeStateFileLock(stateDirectory, (lock) => cleanRuntimeGroupLocked(lock));
}

/** Share one termination promise between exit, cancellation and parent-loss handlers. */
function terminateRuntime() {
  if (terminationPromise === undefined) {
    terminationPromise = cleanRuntimeGroup();
  }
  return terminationPromise;
}

let startupFailed = false;
try {
  await withDeepSeekRuntimeStateFileLock(stateDirectory, async (lock) => {
    await assertDeepSeekRuntimeCreationAllowedLocked(stateDirectory, ownerDirectory, parentPid, lock);
    try {
      // Cover the spawn-to-owner-publication window: if this supervisor dies
      // before publishing its owner, the provisional barrier fails closed.
      // It stays inside this try so a partial publication failure is released
      // (or the lock is retained when even that cleanup fails).
      await publishDeepSeekStartupBarrierLocked(stateDirectory);
      const runtimeEnv = {
        ...process.env,
        TAKT_DSH_RUNTIME_BOOT_MODULE: runtimeBootModule,
        TAKT_DSH_NPM_PLUGIN_ENTRYPOINTS: JSON.stringify(npmPluginEntrypoints),
      };
      delete runtimeEnv.TAKT_DSH_NPM_PLUGIN_FAILURE_MARKER_PATH;
      runtime = spawn(process.execPath, ['--import', runtimeDiagnosticObserver, runtimeBin, ...process.argv.slice(2)], {
        cwd: process.cwd(),
        env: runtimeEnv,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'inherit', 'pipe', 'pipe', 'pipe'],
      });
      const observerTokenPipe = runtime.stdio[4];
      if (observerTokenPipe === null || observerTokenPipe === undefined) {
        throw new Error('Failed to create the runtime observer token pipe');
      }
      if (runtime.stderr === null) {
        settleRuntimeStderr();
      } else {
        runtime.stderr.once('end', settleRuntimeStderr);
        runtime.stderr.once('error', settleRuntimeStderr);
        runtime.stderr.once('close', settleRuntimeStderr);
        runtime.stderr.resume();
      }
      runtime.stdio[3]?.on('data', inspectRuntimeDiagnostic);

      runtime.once('exit', async (code, signal) => {
        await ownerReady;
        const cleanupConfirmed = await terminateRuntime().catch(() => false);
        await drainRuntimeStderr();
        if (npmPluginLoadFailureObserved) {
          process.stderr.write(`${CORDIS_NPM_PLUGIN_LOAD_FAILURE_MARKER}\n`);
          process.exitCode = 1;
        } else {
          process.exitCode = cleanupConfirmed ? (code ?? (signal ? 1 : 0)) : 1;
        }
        process.stdin.destroy();
      });

      await new Promise((resolve, reject) => {
        observerTokenPipe.once('error', reject);
        runtime.once('spawn', () => {
          try {
            observerTokenPipe.end(runtimeDiagnosticToken.toString('hex'), resolve);
          } catch (error) {
            reject(error);
          }
        });
        runtime.once('error', reject);
      });
      await writeOwner();
      await releaseDeepSeekStartupBarrierLocked(stateDirectory);
    } catch (error) {
      // Until publication succeeds, the shared registry cannot account for this group.
      // Reap it under the same lock; otherwise a peer may spawn across this gap.
      if (runtime?.pid === undefined) {
        // No runtime child exists, so the provisional barrier can be removed.
        try {
          await releaseDeepSeekStartupBarrierLocked(stateDirectory);
        } catch {
          lock.retain();
        }
      } else {
        let cleanupConfirmed = false;
        try {
          cleanupConfirmed = await cleanRuntimeGroupLocked(lock);
        } finally {
          if (cleanupConfirmed) {
            try {
              await releaseDeepSeekStartupBarrierLocked(stateDirectory);
            } catch {
              lock.retain();
            }
          } else {
            lock.retain();
          }
        }
      }
      throw error;
    }
  });
} catch {
  startupFailed = true;
}

if (startupFailed) {
  resolveOwnerReady();
  if (runtime?.pid !== undefined) await terminateRuntime().catch(() => false);
  process.exit(70);
}

resolveOwnerReady();
if (runtime.exitCode !== null || runtime.signalCode !== null) {
  await terminateRuntime();
  process.stdin.destroy();
}
process.stdin.pipe(runtime.stdin);
process.stdin.on('end', () => { void terminateRuntime(); });
process.on('SIGTERM', () => { void terminateRuntime(); });
process.on('SIGINT', () => { void terminateRuntime(); });
runtime.stdout?.on('error', () => { void terminateRuntime(); });
runtime.stdin?.on('error', () => { void terminateRuntime(); });
