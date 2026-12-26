import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, dirname, join, resolve } from 'node:path';

const LOCK_DIRECTORY_NAME = '.runtime-state-lock';
const RECLAIM_CLAIM_FILE = '.runtime-state-lock.reclaim';
const RETAINED_LOCK_FILE = 'retained';
const CLEANUP_BARRIER_FILE = 'cleanup-blocked';
const LOCK_WAIT_TIMEOUT_MS = 10_000;
const LOCK_RETRY_DELAY_MS = 10;
const WINDOWS_PROCESS_LIST_CACHE_MS = 1_000;
const PROCESS_CREATION_TIME_ATTEMPTS = 3;
const PROCESS_CREATION_TIME_RETRY_DELAY_MS = 25;
const PROCESS_CREATION_TIME_RETRY_BUDGET_MS = 500;
const RUNTIME_EXIT_POLL_INTERVAL_MS = 25;
const WINDOWS_PROCESS_ENUMERATION_TIMEOUT_MS = 5_000;
export const DEEPSEEK_CLEANUP_BLOCKED_MESSAGE =
  'DeepSeek Harness runtime cleanup is unconfirmed; no new runtime can start. Confirm that all previous DeepSeek runtimes, supervisors, tool processes, and other TAKT processes using the same state directory have exited; do not restart them until manual cleanup is complete, then manually remove .runtime-state-lock and cleanup-blocked (and .runtime-state-lock.reclaim if present) from deepseek-harness/state/ under the TAKT config directory.';
export const DEEPSEEK_RUNTIME_BUSY_MESSAGE =
  'DeepSeek Harness managed runtime home is in use by another TAKT process; wait for that process to close its runtimes or use a separate TAKT config directory. Do not remove runtime state while those processes are alive.';

/** Return the fixed fail-closed diagnostic, including guarded manual recovery. */
function cleanupBlockedError() {
  return new Error(DEEPSEEK_CLEANUP_BLOCKED_MESSAGE);
}

/** Probe a runtime group; treat permission denial as alive and uncertainty separately. */
function isProcessGroupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    return undefined;
  }
}

/** Probe supervisor liveness without attempting PID-based lock recovery. */
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    return undefined;
  }
}

/** Convert one WMI process record into the normalized shape used by the pure helpers. */
function toWindowsProcess(entry) {
  const pid = Number(entry?.ProcessId);
  const ppid = Number(entry?.ParentProcessId);
  const createdAt = Date.parse(entry?.CreationDate);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0 || !Number.isFinite(createdAt)) {
    return null;
  }
  return { pid, ppid, createdAt };
}

/** Enumerate Windows processes via PowerShell without native code, bounded by the caller's budget. */
export function listWindowsProcesses(timeoutMs = WINDOWS_PROCESS_ENUMERATION_TIMEOUT_MS) {
  if (process.platform !== 'win32') return undefined;
  const systemRoot = process.env.SystemRoot ?? process.env.windir;
  if (systemRoot === undefined) return undefined;
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(
    powershell,
    ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{Name='CreationDate';Expression={$_.CreationDate.ToUniversalTime().ToString('o')}} | ConvertTo-Json -Compress"],
    // A zero timeout would disable the bound, so keep at least 1 ms.
    { encoding: 'utf8', timeout: Math.max(timeoutMs, 1), windowsHide: true },
  );
  if (result.error || result.status !== 0) return undefined;
  const stdout = typeof result.stdout === 'string' ? result.stdout.trim() : '';
  if (stdout.length === 0) return [];
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const normalized = [];
  for (const entry of entries) {
    const pid = Number(entry?.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const item = toWindowsProcess(entry);
    if (item === null) return undefined;
    normalized.push(item);
  }
  return normalized;
}

/** Collect descendant PIDs whose creation time is at or after the leader's. */
export function collectWindowsDescendantPids(processes, rootPid, rootCreatedAt) {
  if (!Number.isFinite(rootCreatedAt)) return undefined;
  if (!Array.isArray(processes)) return undefined;
  for (const entry of processes) {
    if (!Number.isInteger(entry?.pid) || entry.pid <= 0
      || !Number.isInteger(entry?.ppid) || entry.ppid < 0
      || !Number.isFinite(entry?.createdAt)) {
      return undefined;
    }
  }
  const childrenByParent = new Map();
  for (const item of processes) {
    const list = childrenByParent.get(item.ppid) ?? [];
    list.push(item);
    childrenByParent.set(item.ppid, list);
  }
  const result = [];
  const visited = new Set();
  const pending = [...(childrenByParent.get(Number(rootPid)) ?? [])];
  while (pending.length > 0) {
    const item = pending.pop();
    if (visited.has(item.pid)) continue;
    if (item.createdAt < rootCreatedAt) continue;
    visited.add(item.pid);
    result.push(item.pid);
    for (const child of childrenByParent.get(item.pid) ?? []) pending.push(child);
  }
  return result;
}

/** Pure Windows liveness check: leader or any qualifying descendant is alive. */
export function isWindowsProcessTreeAlive(processes, rootPid, rootCreatedAt) {
  if (!Number.isFinite(rootCreatedAt)) return undefined;
  if (!Array.isArray(processes)) return undefined;
  for (const entry of processes) {
    if (!Number.isInteger(entry?.pid) || entry.pid <= 0
      || !Number.isInteger(entry?.ppid) || entry.ppid < 0
      || !Number.isFinite(entry?.createdAt)) {
      return undefined;
    }
  }
  const rootPidNumber = Number(rootPid);
  const rootAlive = processes.some((item) => item.pid === rootPidNumber && item.createdAt === rootCreatedAt);
  const descendants = collectWindowsDescendantPids(processes, rootPidNumber, rootCreatedAt);
  if (descendants === undefined) return undefined;
  if (rootAlive || descendants.length > 0) return true;
  return false;
}

/** Classify a Windows process tree when its creation time was not recorded.

   Without a creation time a PID match cannot prove the process is the same one,
   but a successful process list that contains neither the PID nor any process
   whose parent is that PID proves the tree is gone. Any other observation stays
   indeterminate so the caller keeps failing closed. */
export function classifyWindowsProcessWithoutCreationTime(processes, rootPid) {
  if (!Array.isArray(processes)) return undefined;
  for (const entry of processes) {
    if (!Number.isInteger(entry?.pid) || entry.pid <= 0
      || !Number.isInteger(entry?.ppid) || entry.ppid < 0
      || !Number.isFinite(entry?.createdAt)) {
      return undefined;
    }
  }
  const rootPidNumber = Number(rootPid);
  if (!Number.isInteger(rootPidNumber) || rootPidNumber <= 0) return undefined;
  if (processes.some((item) => item.pid === rootPidNumber)) return undefined;
  if (processes.some((item) => item.ppid === rootPidNumber)) return undefined;
  return false;
}

/** Resolve a Windows process creation time within a total budget for slow/stale snapshots. */
export async function resolveWindowsProcessCreatedAt(pid, timeoutMs = WINDOWS_PROCESS_ENUMERATION_TIMEOUT_MS) {
  if (process.platform !== 'win32') return undefined;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  for (let attempt = 0; attempt < PROCESS_CREATION_TIME_ATTEMPTS; attempt += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const processes = listWindowsProcesses(remainingMs);
    if (Array.isArray(processes)) {
      const match = processes.find((item) => item.pid === pid);
      if (match !== undefined) return match.createdAt;
    }
    if (attempt + 1 >= PROCESS_CREATION_TIME_ATTEMPTS) break;
    // Enumeration can itself be slow; never retry past the total budget.
    if (Date.now() - startedAt >= PROCESS_CREATION_TIME_RETRY_BUDGET_MS) break;
    if (Date.now() >= deadline) break;
    await delay(Math.min(PROCESS_CREATION_TIME_RETRY_DELAY_MS, deadline - Date.now()));
  }
  return undefined;
}

/** Wait a bounded interval for a runtime tree to exit, re-probing the same tree with the remaining budget. */
export async function waitForDeepSeekRuntimeTreeExit({
  probe,
  timeoutMs,
  now = Date.now,
  sleep = delay,
}) {
  const deadline = now() + timeoutMs;
  while (now() <= deadline) {
    if (probe(Math.max(deadline - now(), 0)) === false) return true;
    const remainingMs = deadline - now();
    if (remainingMs <= 0) return false;
    await sleep(Math.min(RUNTIME_EXIT_POLL_INTERVAL_MS, remainingMs));
  }
  return false;
}

/** Plan Windows process-tree termination targets from ChildProcess liveness.

   When the runtime ChildProcess is still open (`exitCode` and `signalCode` are both
   `null`), the leader PID is the supervisor's own live child and cannot have been
   reused on Windows, so it is targeted even without `runtimeCreatedAt`. When the
   child has already exited, the leader is excluded and only descendants whose
   creation time is at/after `runtimeCreatedAt` are targeted; missing process list
   or creation time makes the plan unavailable (`null`). */
export function planWindowsProcessTreeTermination(pid, runtime, runtimeCreatedAt, processes) {
  const runtimeAlive = runtime !== null && runtime !== undefined
    && runtime.exitCode === null && runtime.signalCode === null;
  if (runtimeAlive) {
    return { targets: [pid], alreadyDone: false };
  }
  if (!Array.isArray(processes)) return null;
  if (!Number.isFinite(runtimeCreatedAt)) {
    // Without a creation time, only a clean process list proves the tree is gone.
    return classifyWindowsProcessWithoutCreationTime(processes, pid) === false
      ? { targets: [], alreadyDone: true }
      : null;
  }
  const descendants = collectWindowsDescendantPids(processes, pid, runtimeCreatedAt);
  if (descendants === undefined) return null;
  if (descendants.length === 0) return { targets: [], alreadyDone: true };
  return { targets: descendants, alreadyDone: false };
}

/** Probe a runtime; Windows uses descendant-aware check when creation time is supplied. */
function isRuntimeAlive(pid, createdAt) {
  if (process.platform === 'win32') {
    if (Number.isFinite(createdAt)) {
      return isWindowsProcessTreeAlive(listWindowsProcesses(), pid, createdAt);
    }
    if (isProcessAlive(pid) !== false) return undefined;
    return classifyWindowsProcessWithoutCreationTime(listWindowsProcesses(), pid);
  }
  return isProcessGroupAlive(pid);
}

/** Validate that cleanup only targets TAKT-owned temporary directories and a state-owned receipt. */
export function validateDeepSeekRuntimeCleanup(stateDirectory, cleanupPaths, cleanupConfirmationPath, cleanupRoot) {
  if (!Array.isArray(cleanupPaths) || !cleanupPaths.every((path) => typeof path === 'string')) {
    throw cleanupBlockedError();
  }

  let normalizedCleanupRoot;
  if (cleanupRoot !== undefined) {
    normalizedCleanupRoot = resolve(cleanupRoot);
    if (normalizedCleanupRoot !== cleanupRoot || dirname(normalizedCleanupRoot) === normalizedCleanupRoot) {
      throw cleanupBlockedError();
    }
  }
  const normalizedPaths = cleanupPaths.map((path) => resolve(path));
  if (normalizedPaths.some((path, index) => path !== cleanupPaths[index]
    || normalizedCleanupRoot === undefined
    || dirname(path) !== normalizedCleanupRoot
    || !basename(path).startsWith('takt-deepseek-'))
    || new Set(normalizedPaths).size !== normalizedPaths.length
    || (cleanupPaths.length > 0 && normalizedCleanupRoot === undefined)
    || (cleanupPaths.length === 0 && normalizedCleanupRoot !== undefined)) {
    throw cleanupBlockedError();
  }

  if (cleanupConfirmationPath !== undefined) {
    const receiptPath = resolve(cleanupConfirmationPath);
    if (receiptPath !== cleanupConfirmationPath
      || dirname(receiptPath) !== resolve(stateDirectory, 'cleanup-receipts')
      || !basename(receiptPath).startsWith('takt-deepseek-')
      || !basename(receiptPath).endsWith('.confirmed')) {
      throw cleanupBlockedError();
    }
  } else if (cleanupPaths.length > 0) {
    throw cleanupBlockedError();
  }

  return { cleanupPaths: normalizedPaths, cleanupConfirmationPath, cleanupRoot: normalizedCleanupRoot };
}

/** Remove owned temporary resources and publish the receipt only after every removal succeeds. */
export async function cleanupDeepSeekRuntimeResources(
  stateDirectory,
  cleanupPaths,
  cleanupConfirmationPath,
  cleanupRoot,
) {
  const cleanup = validateDeepSeekRuntimeCleanup(stateDirectory, cleanupPaths, cleanupConfirmationPath, cleanupRoot);
  for (const path of cleanup.cleanupPaths) {
    await rm(path, { recursive: true, force: true });
  }
  if (cleanup.cleanupConfirmationPath === undefined) return;

  const receiptPath = cleanup.cleanupConfirmationPath;
  const temporaryPath = `${receiptPath}.${process.pid}.tmp`;
  await mkdir(dirname(receiptPath), { recursive: true, mode: 0o700 });
  await writeFile(temporaryPath, 'confirmed\n', { mode: 0o600 });
  try {
    await rename(temporaryPath, receiptPath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

/** Require complete, validated cleanup metadata before acting on a durable runtime owner. */
function ownerCleanup(owner, stateDirectory) {
  const hasPaths = Object.hasOwn(owner, 'cleanupPaths');
  const hasReceipt = Object.hasOwn(owner, 'cleanupConfirmationPath');
  const hasRoot = Object.hasOwn(owner, 'cleanupRoot');
  if (!hasPaths && !hasReceipt && !hasRoot) return undefined;
  if (!hasPaths || !hasReceipt || !hasRoot || typeof owner.cleanupConfirmationPath !== 'string'
    || typeof owner.cleanupRoot !== 'string') {
    throw cleanupBlockedError();
  }
  return validateDeepSeekRuntimeCleanup(
    stateDirectory,
    owner.cleanupPaths,
    owner.cleanupConfirmationPath,
    owner.cleanupRoot,
  );
}

/** Atomically retain resource ownership after cleanup fails. */
async function persistCleanupFailure(ownerPath, owner) {
  const temporaryPath = `${ownerPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify({ ...owner, cleanupFailed: true })}\n`, { mode: 0o600 });
  try {
    await rename(temporaryPath, ownerPath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

/** Persist failed cleanup or retain the state lock so uncertain resources cannot be reused. */
async function failClosedAfterCleanupError(lock, stateDirectory, ownerDirectory, ownerPath, owner) {
  try {
    await persistCleanupFailure(ownerPath, owner);
  } catch {
    // The durable process-group barrier below remains the fallback owner.
  }
  try {
    await markDeepSeekCleanupBarrierLocked(stateDirectory, ownerDirectory, owner.runtimePid);
  } catch {
    lock.retain();
  }
  throw cleanupBlockedError();
}

/** Validate durable cleanup evidence; malformed or unreadable barriers fail closed. */
async function readCleanupBarrier(stateDirectory) {
  const barrierPath = join(stateDirectory, CLEANUP_BARRIER_FILE);
  let content;
  try {
    content = await readFile(barrierPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw cleanupBlockedError();
  }
  try {
    const barrier = JSON.parse(content);
    const runtimePids = barrier?.runtimePids;
    const unknownRuntime = barrier?.unknownRuntime;
    const runtimeCreationTimes = barrier?.runtimeCreationTimes;
    if (unknownRuntime !== true && !Array.isArray(runtimePids)) {
      throw cleanupBlockedError();
    }
    if (!Array.isArray(runtimePids)
      || !runtimePids.every((pid) => Number.isSafeInteger(pid) && pid > 0)) {
      throw cleanupBlockedError();
    }
    if (runtimeCreationTimes !== undefined) {
      if (!Array.isArray(runtimeCreationTimes) || runtimeCreationTimes.length !== runtimePids.length) {
        throw cleanupBlockedError();
      }
    }
    const normalizedCreationTimes = runtimeCreationTimes?.map((value) =>
      (Number.isFinite(value) ? value : undefined));
    return { path: barrierPath, runtimePids, unknownRuntime, runtimeCreationTimes: normalizedCreationTimes };
  } catch {
    throw cleanupBlockedError();
  }
}

/** Clear a barrier only when every recorded process group is confirmed exited. */
async function clearExitedCleanupBarrier(barrier) {
  if (barrier.unknownRuntime === true
    || barrier.runtimePids.some((pid, index) => {
      const createdAt = barrier.runtimeCreationTimes?.[index];
      return isRuntimeAlive(pid, createdAt) !== false;
    })) {
    return false;
  }
  try {
    await rm(barrier.path, { force: true });
  } catch {
    throw cleanupBlockedError();
  }
  return true;
}

/** True unless the retained marker is provably absent; unreadable markers fail closed. */
async function hasRetainedLockMarker(lockDirectory) {
  try {
    await readFile(join(lockDirectory, RETAINED_LOCK_FILE), 'utf8');
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

/** Format the current two-line lock owner record. */
function formatOwnerRecord(pid, createdAt) {
  return `${pid}\n${createdAt}\n`;
}

/** Parse a current two-line record; legacy single-line or malformed records return undefined. */
function parseOwnerRecord(record) {
  const lines = record.split('\n');
  // Current records always end with a second (possibly empty) line. A legacy
  // single-line record may represent unconfirmed cleanup left by an older TAKT
  // version, so fail closed instead of reclaiming it.
  if (lines.length < 3 || lines[lines.length - 1] !== '') return undefined;
  const pid = Number(lines[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const createdAt = lines[1] === '' ? undefined : Number(lines[1]);
  if (lines[1] !== '' && !Number.isFinite(createdAt)) return undefined;
  return { pid, createdAt };
}

/** Read and parse a lock owner record without distinguishing unreadable from malformed. */
async function readLockOwnerRecord(lockDirectory) {
  try {
    const record = await readFile(join(lockDirectory, 'owner'), 'utf8');
    return { record, ...(parseOwnerRecord(record) ?? { pid: Number.NaN, createdAt: undefined }) };
  } catch {
    return { record: undefined, pid: Number.NaN, createdAt: undefined };
  }
}

/** Decide whether a parsed lock owner has exited, reusing the cached Windows snapshot. */
function isStaleLockOwner(ownerRecord, ownerPid, ownerCreatedAt, cache, deadline) {
  const alive = isProcessAlive(ownerPid);
  if (alive === false) return true;
  if (alive !== true || process.platform !== 'win32') return false;
  const refresh = (force) => {
    const now = Date.now();
    if (!force && cache.cached && cache.owner === ownerRecord
      && now - cache.at < WINDOWS_PROCESS_LIST_CACHE_MS) {
      return;
    }
    const remainingMs = deadline - now;
    if (remainingMs <= 0) return;
    cache.processes = listWindowsProcesses(remainingMs);
    cache.at = now;
    cache.owner = ownerRecord;
    cache.cached = true;
  };
  refresh(false);
  let processes = cache.processes;
  let match = Array.isArray(processes) ? processes.find((entry) => entry.pid === ownerPid) : undefined;
  if (match === undefined && cache.forcedRefreshOwner !== ownerRecord) {
    // The cached snapshot may predate this live PID; re-enumerate once
    // and re-decide instead of treating absence as death.
    cache.forcedRefreshOwner = ownerRecord;
    refresh(true);
    processes = cache.processes;
    match = Array.isArray(processes) ? processes.find((entry) => entry.pid === ownerPid) : undefined;
  }
  return Array.isArray(processes)
    && match !== undefined
    && Number.isFinite(ownerCreatedAt)
    && match.createdAt !== ownerCreatedAt;
}

/** Take the reclamation claim; an existing claim is safety state and fails closed until timeout. */
async function acquireReclaimClaim(stateDirectory) {
  const claimPath = join(stateDirectory, RECLAIM_CLAIM_FILE);
  let claim;
  try {
    claim = await open(claimPath, 'wx', 0o600);
    await claim.writeFile(`${process.pid}\n`);
    await claim.close();
    return claimPath;
  } catch (error) {
    if (claim !== undefined) {
      try { await claim.close(); } catch { /* already closed */ }
      try { await rm(claimPath, { force: true }); } catch { /* best effort */ }
    }
    if (error?.code !== 'EEXIST') throw cleanupBlockedError();
    // Never remove an existing claim here: a dead reclaimer's claim can be
    // replaced by a live one between a liveness check and unlink, which would
    // delete the new owner's claim and admit concurrent reclaimers. Leave it
    // for operator cleanup after the lock timeout instead.
    return undefined;
  }
}

/** Reclaim one stale lock while holding the claim, then release the claim outside finally throws. */
async function reclaimStaleLockUnderClaim(stateDirectory, lockDirectory, ownerRecord) {
  const claimPath = await acquireReclaimClaim(stateDirectory);
  if (claimPath === undefined) return false;
  let pendingError;
  try {
    // The owner may call retain() after the initial marker check but before
    // this claim; re-check inside the claim so a retained lock is never stolen.
    if (await hasRetainedLockMarker(lockDirectory)) throw cleanupBlockedError();
    const confirmedOwner = await readFile(join(lockDirectory, 'owner'), 'utf8').catch(() => undefined);
    if (confirmedOwner === ownerRecord) {
      const quarantine = `${lockDirectory}.reclaim-${process.pid}-${randomUUID()}`;
      let quarantined = false;
      try {
        await rename(lockDirectory, quarantine);
        quarantined = true;
      } catch {
        // Another contender moved or removed the lock first; retry.
      }
      if (quarantined) {
        let quarantinedOwner;
        try {
          quarantinedOwner = await readFile(join(quarantine, 'owner'), 'utf8');
        } catch {
          quarantinedOwner = undefined;
        }
        if (quarantinedOwner === ownerRecord) {
          try { await rm(quarantine, { recursive: true, force: true }); } catch { throw cleanupBlockedError(); }
        } else {
          // The owner changed after the decision: never delete it.
          try { await rename(quarantine, lockDirectory); } catch { throw cleanupBlockedError(); }
        }
      }
    }
  } catch (error) {
    pendingError = error;
  }
  try {
    await rm(claimPath, { force: true });
  } catch {
    pendingError ??= cleanupBlockedError();
  }
  if (pendingError !== undefined) throw pendingError;
  return true;
}

/** Serialize runtime publication/cleanup across processes; never steal a stale lock. */
export async function withDeepSeekRuntimeStateFileLock(stateDirectory, operation, options = {}) {
  try {
    await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  } catch {
    throw cleanupBlockedError();
  }

  const lockDirectory = join(stateDirectory, LOCK_DIRECTORY_NAME);
  const deadline = options.deadline ?? Date.now() + LOCK_WAIT_TIMEOUT_MS;
  // Enumerating Windows processes is a synchronous PowerShell call; cache it
  // for a coarse interval so a live owner is not re-enumerated every retry.
  const windowsProcessCache = {
    processes: undefined,
    at: 0,
    owner: undefined,
    cached: false,
    forcedRefreshOwner: undefined,
  };
  while (true) {
    try {
      await mkdir(lockDirectory, { mode: 0o700 });
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw cleanupBlockedError();
      }
      // A retained lock is a durable safety barrier, not an abandoned mutex.
      const retainedLock = await hasRetainedLockMarker(lockDirectory);
      // Reclaim a stale lock whose owner process has exited.
      const owner = await readLockOwnerRecord(lockDirectory);
      const reclaimable = !retainedLock
        && Number.isSafeInteger(owner.pid)
        && owner.pid > 0
        && isStaleLockOwner(owner.record, owner.pid, owner.createdAt, windowsProcessCache, deadline);
      if (reclaimable && Date.now() < deadline) {
        const processed = await reclaimStaleLockUnderClaim(stateDirectory, lockDirectory, owner.record);
        if (!processed) await delay(LOCK_RETRY_DELAY_MS);
        continue;
      }
      if (Date.now() >= deadline) {
        throw cleanupBlockedError();
      }
      await delay(LOCK_RETRY_DELAY_MS);
    }
  }

  let retainLock = false;
  const lock = {
    retain: () => {
      retainLock = true;
      // Keep a durable marker so a later process cannot mistake this safety
      // lock for an abandoned mutex after this process exits.
      try {
        writeFileSync(join(lockDirectory, RETAINED_LOCK_FILE), 'retained\n', { mode: 0o600, flag: 'wx' });
      } catch (error) {
        if (error?.code === 'EEXIST') return;
        // Creating a new file failed. Removing or corrupting the existing
        // owner record keeps the directory fail-closed for later acquirers
        // without depending on creating another file.
        try {
          unlinkSync(join(lockDirectory, 'owner'));
        } catch (unlinkError) {
          if (unlinkError?.code === 'ENOENT') return;
          try {
            writeFileSync(join(lockDirectory, 'owner'), 'retained\n', { mode: 0o600 });
          } catch {
            throw cleanupBlockedError();
          }
        }
      }
    },
  };
  let operationFailed = false;
  let operationError;
  let result;
  let ownerCreatedAt = '';
  try {
    if (process.platform === 'win32') {
      const createdAt = await resolveWindowsProcessCreatedAt(process.pid, Math.max(deadline - Date.now(), 0));
      if (createdAt !== undefined) ownerCreatedAt = String(createdAt);
    }
    try {
      await writeFile(join(lockDirectory, 'owner'), formatOwnerRecord(process.pid, ownerCreatedAt), { mode: 0o600, flag: 'wx' });
    } catch {
      lock.retain();
      throw cleanupBlockedError();
    }
    result = await operation(lock);
  } catch (error) {
    operationFailed = true;
    operationError = error;
  }
  if (!retainLock) {
    // Delete only while this process still owns the lock record.
    let ownerMatches = false;
    try {
      const currentOwner = await readFile(join(lockDirectory, 'owner'), 'utf8');
      const parsedOwner = parseOwnerRecord(currentOwner);
      ownerMatches = parsedOwner !== undefined
        && parsedOwner.pid === process.pid
        && String(parsedOwner.createdAt ?? '') === ownerCreatedAt;
    } catch {
      ownerMatches = false;
    }
    if (!ownerMatches) throw cleanupBlockedError();
    try {
      await rm(lockDirectory, { recursive: true });
    } catch {
      throw cleanupBlockedError();
    }
  }
  if (operationFailed) throw operationError;
  return result;
}

/** Caller must hold `withDeepSeekRuntimeStateFileLock` for `stateDirectory`. */
export async function assertDeepSeekRuntimeCreationAllowedLocked(
  stateDirectory,
  ownerDirectory,
  parentPid,
  lock,
) {
  try {
    await mkdir(ownerDirectory, { recursive: true, mode: 0o700 });
  } catch {
    throw cleanupBlockedError();
  }

  let ownerEntries;
  try {
    ownerEntries = await readdir(ownerDirectory);
  } catch {
    throw cleanupBlockedError();
  }

  const barrier = await readCleanupBarrier(stateDirectory);
  if (barrier !== undefined && !(await clearExitedCleanupBarrier(barrier))) {
    throw cleanupBlockedError();
  }

  for (const entry of ownerEntries) {
    const ownerPath = join(ownerDirectory, entry);
    let owner;
    try {
      owner = JSON.parse(await readFile(ownerPath, 'utf8'));
      if (![owner?.parentPid, owner?.supervisorPid, owner?.runtimePid]
        .every((pid) => Number.isSafeInteger(pid) && pid > 0)) {
        throw cleanupBlockedError();
      }
    } catch {
      throw cleanupBlockedError();
    }

    const groupAlive = isRuntimeAlive(owner.runtimePid, owner.runtimeCreatedAt);
    if (groupAlive === false) {
      let cleanup;
      try {
        cleanup = ownerCleanup(owner, stateDirectory);
        if (cleanup !== undefined) {
          await cleanupDeepSeekRuntimeResources(
            stateDirectory,
            cleanup.cleanupPaths,
            cleanup.cleanupConfirmationPath,
            cleanup.cleanupRoot,
          );
          if (isProcessAlive(owner.parentPid) !== false) continue;
          await rm(owner.cleanupConfirmationPath, { force: true });
        }
        await rm(ownerPath, { force: true });
      } catch {
        await failClosedAfterCleanupError(lock, stateDirectory, ownerDirectory, ownerPath, owner);
      }
      continue;
    }
    if (owner.cleanupFailed === true) throw cleanupBlockedError();
    if (isProcessAlive(owner.supervisorPid) === true) {
      if (owner.parentPid === parentPid) continue;
      const error = new Error(DEEPSEEK_RUNTIME_BUSY_MESSAGE);
      error.code = 'DEEPSEEK_RUNTIME_BUSY';
      throw error;
    }
    throw cleanupBlockedError();
  }
}

/**
 * Acknowledge one completed runtime after its process group and resources are gone.
 * Returns true on confirmation, false for a live owned group, null for an unowned blocking barrier,
 * or undefined when no owner or receipt exists.
 */
export async function acknowledgeDeepSeekRuntimeCleanup(stateDirectory, ownerDirectory, cleanupConfirmationPath) {
  const cleanup = validateDeepSeekRuntimeCleanup(stateDirectory, [], cleanupConfirmationPath);
  return withDeepSeekRuntimeStateFileLock(stateDirectory, async (lock) => {
    const barrier = await readCleanupBarrier(stateDirectory);
    let barrierBlocksCleanup = false;
    let barrierConfirmsGroupExit = false;
    if (barrier !== undefined) {
      if (!(await clearExitedCleanupBarrier(barrier))) {
        barrierBlocksCleanup = true;
      } else {
        barrierConfirmsGroupExit = barrier.runtimePids.length > 0;
      }
    }

    let matchingOwner;
    let matchingOwnerPath;
    let ownerEntries;
    try {
      await mkdir(ownerDirectory, { recursive: true, mode: 0o700 });
      ownerEntries = await readdir(ownerDirectory);
    } catch {
      throw cleanupBlockedError();
    }
    for (const entry of ownerEntries) {
      const ownerPath = join(ownerDirectory, entry);
      let owner;
      try {
        owner = JSON.parse(await readFile(ownerPath, 'utf8'));
        if (![owner?.parentPid, owner?.supervisorPid, owner?.runtimePid]
          .every((pid) => Number.isSafeInteger(pid) && pid > 0)) {
          throw cleanupBlockedError();
        }
      } catch {
        throw cleanupBlockedError();
      }
      if (owner.cleanupConfirmationPath !== cleanup.cleanupConfirmationPath) continue;
      if (matchingOwner !== undefined) throw cleanupBlockedError();
      matchingOwner = owner;
      matchingOwnerPath = ownerPath;
    }

    if (matchingOwner === undefined || matchingOwnerPath === undefined) {
      let receipt;
      try {
        receipt = await readFile(cleanup.cleanupConfirmationPath, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') {
          if (barrierBlocksCleanup) {
            if (!(await clearExitedCleanupBarrier(barrier))) return null;
            return barrier.runtimePids.length > 0 ? true : undefined;
          }
          return barrierConfirmsGroupExit ? true : undefined;
        }
        throw cleanupBlockedError();
      }
      if (receipt !== 'confirmed\n') throw cleanupBlockedError();
      await rm(cleanup.cleanupConfirmationPath, { force: true });
      if (barrierBlocksCleanup) await clearExitedCleanupBarrier(barrier);
      return true;
    }

    if (isRuntimeAlive(matchingOwner.runtimePid, matchingOwner.runtimeCreatedAt) !== false) return false;
    let ownerResources;
    try {
      ownerResources = ownerCleanup(matchingOwner, stateDirectory);
      if (ownerResources === undefined) throw cleanupBlockedError();
      await cleanupDeepSeekRuntimeResources(
        stateDirectory,
        ownerResources.cleanupPaths,
        ownerResources.cleanupConfirmationPath,
        ownerResources.cleanupRoot,
      );
      await rm(matchingOwnerPath, { force: true });
      await rm(cleanup.cleanupConfirmationPath, { force: true });
    } catch {
      await failClosedAfterCleanupError(
        lock,
        stateDirectory,
        ownerDirectory,
        matchingOwnerPath,
        matchingOwner,
      );
    }
    if (barrierBlocksCleanup) await clearExitedCleanupBarrier(barrier);
    return true;
  });
}

/** Caller must hold `withDeepSeekRuntimeStateFileLock` for `stateDirectory`. */
export async function markDeepSeekCleanupBarrierLocked(
  stateDirectory,
  ownerDirectory,
  unregisteredRuntimePid,
  unregisteredRuntimeCreatedAt,
) {
  let runtimePids = [];
  let runtimeCreationTimes = [];
  let unknownRuntime = false;
  try {
    const entries = await readdir(ownerDirectory);
    unknownRuntime = entries.length === 0 && unregisteredRuntimePid === undefined;
    const owners = await Promise.all(entries.map(async (entry) => {
      const owner = JSON.parse(await readFile(join(ownerDirectory, entry), 'utf8'));
      if (!Number.isSafeInteger(owner?.runtimePid) || owner.runtimePid <= 0) {
        throw cleanupBlockedError();
      }
      return owner;
    }));
    runtimePids = owners.map((owner) => owner.runtimePid);
    runtimeCreationTimes = owners.map((owner) =>
      (Number.isFinite(owner.runtimeCreatedAt) ? owner.runtimeCreatedAt : undefined));
  } catch {
    unknownRuntime = true;
  }
  if (unregisteredRuntimePid !== undefined) {
    if (Number.isSafeInteger(unregisteredRuntimePid) && unregisteredRuntimePid > 0) {
      if (!runtimePids.includes(unregisteredRuntimePid)) {
        runtimePids.push(unregisteredRuntimePid);
        runtimeCreationTimes.push(
          Number.isFinite(unregisteredRuntimeCreatedAt) ? unregisteredRuntimeCreatedAt : undefined,
        );
      }
    } else {
      unknownRuntime = true;
    }
  }
  // An empty registry alone cannot rule out a supervisor not yet published.
  // The parent skips this barrier only with its own supervisor's exit receipt.

  const barrierPath = join(stateDirectory, CLEANUP_BARRIER_FILE);
  try {
    await writeFile(barrierPath, `${JSON.stringify({ runtimePids, runtimeCreationTimes, unknownRuntime })}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw cleanupBlockedError();
  }
  // EEXIST alone is not confirmation: reject a directory, malformed/partial
  // file, or a prior barrier that does not cover this failed runtime cleanup.
  const persisted = await readCleanupBarrier(stateDirectory);
  if (persisted === undefined || typeof persisted.unknownRuntime !== 'boolean'
    || (persisted.unknownRuntime !== true
      && (unknownRuntime || runtimePids.some((pid) => !persisted.runtimePids.includes(pid))))) {
    throw cleanupBlockedError();
  }
}

/**
 * Publish a provisional barrier before spawning a runtime. If the supervisor
 * dies between spawn and owner publication, this fail-closed barrier keeps
 * the next launch from admitting a runtime while the unregistered child may
 * still be alive.
 */
export async function publishDeepSeekStartupBarrierLocked(stateDirectory) {
  const barrierPath = join(stateDirectory, CLEANUP_BARRIER_FILE);
  try {
    await writeFile(
      barrierPath,
      `${JSON.stringify({ runtimePids: [], runtimeCreationTimes: [], unknownRuntime: true })}\n`,
      { flag: 'wx', mode: 0o600 },
    );
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      try { await rm(barrierPath, { force: true }); } catch { /* caller keeps lock retained */ }
      throw cleanupBlockedError();
    }
  }
  const persisted = await readCleanupBarrier(stateDirectory);
  if (persisted === undefined || persisted.unknownRuntime !== true) throw cleanupBlockedError();
}

/** Remove the provisional startup barrier after the owner is durably published. */
export async function releaseDeepSeekStartupBarrierLocked(stateDirectory) {
  try {
    await rm(join(stateDirectory, CLEANUP_BARRIER_FILE), { force: true });
  } catch {
    throw cleanupBlockedError();
  }
}
