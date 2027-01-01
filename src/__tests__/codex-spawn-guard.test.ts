import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { spawn as esmSpawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CodexProvider } from '../infra/providers/codex.js';
import type { ProviderCallOptions } from '../infra/providers/types.js';
import {
  invalidateAllResolvedConfigCache,
  invalidateGlobalConfigCache,
  resolveNonWorkflowProviderOptions,
} from '../infra/config/index.js';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { captureCodexSdkExec } from '../infra/codex/codex-spawn-guard.js';
import { CODEX_SPAWN_OPTIONS, type CodexSandboxMode } from '../infra/codex/types.js';
import { runAgent } from '../agents/runner.js';
import { runPhase1WithEmptyRecovery } from '../core/workflow/engine/phase1-empty-recovery.js';
import { loadManagedSdk } from '../infra/managed-providers/loader.js';
import { runReportPhase } from '../core/workflow/report-phase-runner.js';
import type { RunAgentOptions } from '../agents/types.js';

vi.mock('../infra/codex/mcp-list.js', () => ({
  runCodexMcpList: vi.fn(async () => '[]'),
  hasCodexMcpServer: vi.fn(async () => false),
}));

vi.mock('../infra/managed-providers/loader.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadManagedSdk: vi.fn(async (provider: string) => {
    if (provider !== 'codex') throw new Error(`Unexpected provider: ${provider}`);
    return { directory: '/test/managed-codex', modules: [await import('@openai/codex-sdk')], stale: false };
  }),
}));

type SpawnFunction = (
  command: string,
  argsOrOptions?: readonly string[] | SpawnOptions,
  options?: SpawnOptions,
) => ChildProcess;

type FakeExecutableMode = 'exit' | 'epipe' | 'hang' | 'line-separator-json';
type ProtocolExecutableMode = 'success' | 'capacity-first' | 'throttle-first' | 'refusal-first' | 'profile-failure' | 'parallel' | 'timeout-first' | 'record-prompt';

interface ProtocolExecutable {
  executablePath: string;
  recordPath: string;
  directory: string;
}

interface RecordedInvocation {
  args: string[];
  marker: string;
}

const require = createRequire(import.meta.url);
const childProcessModule = require('node:child_process') as { spawn: SpawnFunction };
const tempRoots = new Set<string>();
const trackedCodexChildren = new Set<ChildProcess>();
const activeCodexCalls = new Set<Promise<unknown>>();
const activeCodexAbortControllers = new Set<AbortController>();
let trackedSpawnOriginal: SpawnFunction | undefined;
let trackedSpawn: SpawnFunction | undefined;

function installCodexChildTracking(): void {
  if (trackedSpawnOriginal !== undefined) {
    return;
  }
  trackedSpawnOriginal = childProcessModule.spawn;
  trackedSpawn = (command, argsOrOptions, options) => {
    const child = trackedSpawnOriginal!(command, argsOrOptions, options);
    trackedCodexChildren.add(child);
    const remove = (): void => {
      trackedCodexChildren.delete(child);
    };
    // The SDK removes all ChildProcess listeners in its stream finally block. Re-install the
    // test-owned close observer after that cleanup so a real close event remains observable.
    const originalRemoveAllListeners = child.removeAllListeners.bind(child);
    child.removeAllListeners = ((event?: string | symbol) => {
      const result = originalRemoveAllListeners(event);
      if (event === undefined || event === 'close') {
        child.once('close', remove);
      }
      return result;
    }) as ChildProcess['removeAllListeners'];
    child.once('close', remove);
    child.once('error', remove);
    return child;
  };
  childProcessModule.spawn = trackedSpawn;
  syncBuiltinESMExports();
}

function restoreCodexChildTracking(): void {
  if (trackedSpawnOriginal === undefined || childProcessModule.spawn !== trackedSpawn) {
    return;
  }
  childProcessModule.spawn = trackedSpawnOriginal;
  syncBuiltinESMExports();
  trackedSpawnOriginal = undefined;
  trackedSpawn = undefined;
}

function trackCodexCall<T>(promise: Promise<T>): Promise<T> {
  activeCodexCalls.add(promise);
  void promise.then(
    () => activeCodexCalls.delete(promise),
    () => activeCodexCalls.delete(promise),
  );
  return promise;
}

async function cleanupCodexProcesses(): Promise<void> {
  for (const controller of activeCodexAbortControllers) {
    if (!controller.signal.aborted) {
      controller.abort(new Error('Codex test cleanup'));
    }
  }
  await Promise.allSettled([...activeCodexCalls]);

  const children = [...trackedCodexChildren];
  const closePromises = children.map(waitForCloseWithDeadline);
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null && !child.killed) {
      child.kill('SIGTERM');
    }
  }
  const closeResults = await Promise.allSettled(closePromises);
  trackedCodexChildren.clear();
  restoreCodexChildTracking();
  const closeFailure = closeResults.find((result) => result.status === 'rejected');
  if (closeFailure?.status === 'rejected') {
    throw closeFailure.reason;
  }
}

function makeFakeExecutable(name: string, mode: FakeExecutableMode = 'exit'): string {
  const dir = mkdtempSync(join(tmpdir(), 'takt-codex-guard-'));
  tempRoots.add(dir);
  const fileName = process.platform === 'win32' ? `${name}.cmd` : name;
  const file = join(dir, fileName);
  if (process.platform === 'win32') {
    writeFileSync(file, '@echo off\r\nexit /b 0\r\n');
  } else {
    const script = mode === 'exit'
      ? '#!/bin/sh\nexit 0\n'
      : mode === 'epipe'
        ? '#!/bin/sh\nexec 0<&-\nsleep 0.2\nexit 42\n'
        : mode === 'line-separator-json'
          ? '#!/bin/sh\nprintf \'{"a":"abc\\342\\200\\250def"}\\n\'\n'
          : '#!/bin/sh\nexec 0<&-\nwhile :; do :; done\n';
    writeFileSync(file, script);
    chmodSync(file, 0o755);
  }
  return file;
}

function makeRecordingExecutable(): { executablePath: string; recordPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'takt-codex-profile-'));
  tempRoots.add(dir);
  const executablePath = join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  const recordPath = join(dir, 'record.txt');
  if (process.platform === 'win32') {
    writeFileSync(executablePath, '@echo off\r\nexit /b 0\r\n');
  } else {
    writeFileSync(executablePath, [
      '#!/bin/sh',
      'printf \'%s\\n\' "$@" > "$TAKT_TEST_RECORD"',
      'if [ -n "${TAKT_CODEX_CONFIG_PROFILE+x}" ]; then printf \'marker=%s\\n\' "$TAKT_CODEX_CONFIG_PROFILE" >> "$TAKT_TEST_RECORD"; fi',
      'exit 0',
      '',
    ].join('\n'));
    chmodSync(executablePath, 0o755);
  }
  return { executablePath, recordPath };
}

function makeProtocolExecutable(mode: ProtocolExecutableMode, threadId = 'thread-fake'): ProtocolExecutable {
  const directory = mkdtempSync(join(tmpdir(), 'takt-codex-protocol-'));
  tempRoots.add(directory);
  const executablePath = join(directory, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  const recordPath = join(directory, 'record.txt');
  if (process.platform === 'win32') {
    writeFileSync(executablePath, '@echo off\r\nexit /b 0\r\n');
  } else {
    const script = [
      '#!/bin/sh',
      'set -eu',
      'record="${TAKT_OBSERVABILITY:?TAKT_OBSERVABILITY is required}"',
      'for argument in "$@"; do',
      '  if [ "$argument" = "app-server" ]; then exec node -e ' + "'const readline=require(\"node:readline\");\nconst lines=readline.createInterface({input:process.stdin});\nlines.on(\"line\",line=>{\n const q=JSON.parse(line);\n if(q.id===undefined)return;\n const result=q.id===1?{}:{config:{default_permissions:\"configured-user-profile\"}};\n console.log(JSON.stringify({id:q.id,result}));\n});'" + '; fi',
      'done',
      'counter="${record}.count"',
      'attempt=1',
      'if [ -f "$counter" ]; then attempt=$(( $(cat "$counter") + 1 )); fi',
      'printf "%s\\n" "$attempt" > "$counter"',
      'profile=""',
      'previous=""',
      'for argument in "$@"; do',
      '  if [ "$previous" = "--profile" ]; then profile="$argument"; fi',
      '  previous="$argument"',
      'done',
      'printf "%s\\n" "begin" >> "$record"',
      'for argument in "$@"; do printf "arg=%s\\n" "$argument" >> "$record"; done',
      'if [ -n "${TAKT_CODEX_CONFIG_PROFILE+x}" ]; then',
      '  printf "marker=%s\\n" "$TAKT_CODEX_CONFIG_PROFILE" >> "$record"',
      'else',
      '  printf "%s\\n" "marker=absent" >> "$record"',
      'fi',
      'printf "%s\\n" "end" >> "$record"',
      `mode='${mode}'`,
      'if [ "$mode" = "record-prompt" ]; then cat > "$record.prompt"; fi',
      `if [ "$mode" = "timeout-first" ] && [ "$attempt" -eq 1 ]; then`,
      '  printf "%s\\n" \'{"type":"thread.started","thread_id":"thread-fake"}\'',
      `  trap 'printf "%s\\n" "terminated" >> "$record"; exit 0' TERM INT`,
      '  while :; do :; done',
      'fi',
      'if [ "$mode" = "parallel" ]; then',
      '  barrier="${TAKT_OBSERVABILITY_SESSION_LOG_EXPORTER:?TAKT_OBSERVABILITY_SESSION_LOG_EXPORTER is required}"',
      '  printf "%s\\n" "$profile" >> "$barrier"',
      '  attempts=0',
      '  while [ "$(wc -l < "$barrier")" -lt 2 ] && [ "$attempts" -lt 100 ]; do',
      '    attempts=$((attempts + 1))',
      '    sleep 0.01',
      '  done',
      '  if [ "$(wc -l < "$barrier")" -lt 2 ]; then exit 42; fi',
      'fi',
      'if [ "$mode" = "profile-failure" ]; then',
      '  printf "%s\\n" "profile selection failed" >&2',
      '  exit 23',
      'fi',
      'if [ "$mode" = "capacity-first" ] && [ "$attempt" -eq 1 ]; then',
      '  printf "%s\\n" \'{"type":"thread.started","thread_id":"thread-fake"}\'',
      '  printf "%s\\n" \'{"type":"turn.failed","error":{"message":"Selected model is at capacity."}}\'',
      '  exit 0',
      'fi',
      'if [ "$mode" = "throttle-first" ] && [ "$attempt" -eq 1 ]; then',
      '  printf "%s\\n" \'{"type":"thread.started","thread_id":"thread-fake"}\'',
      '  printf "%s\\n" \'{"type":"turn.failed","error":{"message":"HTTP 429: Too Many Requests"}}\'',
      '  exit 0',
      'fi',
      'if [ "$mode" = "refusal-first" ] && [ "$attempt" -eq 1 ]; then',
      '  printf "%s\\n" \'{"type":"thread.started","thread_id":"thread-fake"}\'',
      '  printf "%s\\n" \'{"type":"item.completed","item":{"id":"msg-fake","type":"agent_message","text":"This request was flagged for possible cybersecurity risk."}}\'',
      '  printf "%s\\n" \'{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"cache_write_input_tokens":0,"output_tokens":1,"reasoning_output_tokens":0}}\'',
      '  exit 0',
      'fi',
      `printf "%s\\n" '${JSON.stringify({ type: 'thread.started', thread_id: threadId })}'`,
      'printf "%s\\n" \'{"type":"item.completed","item":{"id":"msg-fake","type":"agent_message","text":"{\\"ok\\":true}"}}\'',
      'printf "%s\\n" \'{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"cache_write_input_tokens":0,"output_tokens":1,"reasoning_output_tokens":0}}\'',
    ].join('\n');
    writeFileSync(executablePath, `${script}\n`);
    chmodSync(executablePath, 0o755);
  }
  return { executablePath, recordPath, directory };
}

function readProtocolInvocations(recordPath: string): RecordedInvocation[] {
  const lines = readFileSync(recordPath, 'utf8').trim().split('\n');
  const invocations: RecordedInvocation[] = [];
  let current: RecordedInvocation | undefined;
  for (const line of lines) {
    if (line === 'begin') {
      current = { args: [], marker: '' };
    } else if (current && line.startsWith('arg=')) {
      current.args.push(line.slice('arg='.length));
    } else if (current && line.startsWith('marker=')) {
      current.marker = line.slice('marker='.length);
    } else if (current && line === 'end') {
      invocations.push(current);
      current = undefined;
    }
  }
  return invocations;
}

function appendPermissionTurnContext(
  codexHome: string,
  cwd: string,
  sessionId: string,
  sandboxMode: CodexSandboxMode,
  namedProfile?: string,
): void {
  const now = new Date();
  const timestamp = now.toISOString();
  const directory = join(codexHome, 'sessions', String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
  mkdirSync(directory, { recursive: true });
  const rolloutPath = join(directory, `rollout-${timestamp.slice(0, 10)}T00-00-00-${sessionId}.jsonl`);
  if (!existsSync(rolloutPath)) {
    writeFileSync(rolloutPath, `${JSON.stringify({
      timestamp, type: 'session_meta', payload: { id: sessionId, timestamp, cwd, source: 'exec' },
    })}\n`);
  }
  const rootRead = { path: { type: 'special', value: { kind: 'root' } }, access: 'read' };
  const writableEntries = sandboxMode === 'workspace-write' ? [
    { path: { type: 'path', path: cwd }, access: 'write' },
    { path: { type: 'special', value: { kind: 'slash_tmp' } }, access: 'write' },
    { path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'write' },
    ...(namedProfile === undefined ? ['.git', '.agents', '.codex', '.aws'].map((name) => ({
      path: { type: 'path', path: join(cwd, name) }, access: 'read', missing_path_behavior: 'skip',
    })) : []),
  ] : [];
  // Permission fields were observed in an isolated Codex 0.177.4 turn_context.
  const fileSystem = { type: 'restricted', entries: [rootRead, ...writableEntries] };
  const sandboxPolicy = sandboxMode === 'workspace-write'
    ? { type: sandboxMode, network_access: false, exclude_tmpdir_env_var: false, exclude_slash_tmp: false }
    : { type: sandboxMode };
  appendFileSync(rolloutPath, [
    JSON.stringify({ timestamp, type: 'turn_context', payload: {
      cwd,
      approval_policy: 'never',
      sandbox_policy: sandboxPolicy,
      permission_profile: sandboxMode === 'danger-full-access'
        ? { type: 'disabled' }
        : { type: 'managed', file_system: fileSystem, network: 'restricted' },
      ...(namedProfile === undefined ? {} : {
        active_permission_profile: { id: namedProfile, extends: ':workspace' },
      }),
    } }),
    '',
  ].join('\n'));
}

async function waitForRealCondition(
  condition: () => boolean,
  description: string,
): Promise<void> {
  const startedAt = process.hrtime.bigint();
  while (!condition()) {
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    if (elapsedMs >= 5000) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function recordContains(recordPath: string, text: string): boolean {
  try {
    return readFileSync(recordPath, 'utf8').includes(text);
  } catch {
    return false;
  }
}

function fakeProviderOptions(configProfile: string) {
  return {
    codex: {
      permissionControl: 'codex' as const,
      configProfile,
    },
  };
}

function fakeChildProcessEnv(recordPath: string, barrierPath?: string): Record<string, string> {
  const home = dirname(recordPath);
  const codexHome = join(home, 'codex-home');
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEX_HOME', codexHome);
  for (const sessionId of ['thread-resume', 'thread-fake']) {
    appendPermissionTurnContext(codexHome, '/tmp', sessionId, 'workspace-write');
  }
  return {
    HOME: home,
    CODEX_HOME: codexHome,
    TAKT_OBSERVABILITY: recordPath,
    ...(barrierPath ? { TAKT_OBSERVABILITY_SESSION_LOG_EXPORTER: barrierPath } : {}),
  };
}

function cleanupTempRoots(): void {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots.clear();
}

function spawnOptions(): SpawnOptions {
  return {
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(process.platform === 'win32' ? { shell: true } : {}),
  };
}

function waitForClose(child: ChildProcess): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
}> {
  return new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

async function waitForCloseWithDeadline(child: ChildProcess): Promise<void> {
  const startedAt = process.hrtime.bigint();
  let closed = false;
  let resolveClose!: () => void;
  const onClose = (): void => {
    closed = true;
    resolveClose();
  };
  const closePromise = new Promise<void>((resolve) => {
    resolveClose = resolve;
    child.once('close', onClose);
  });

  try {
    while (!closed) {
      const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      if (elapsedMs >= 5000) {
        throw new Error('Timed out waiting for the Codex child to close during cleanup');
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await closePromise;
  } finally {
    child.removeListener('close', onClose);
  }
}

async function runCodex(executablePath: string): Promise<void> {
  const { Codex } = await import('@openai/codex-sdk');
  const thread = new Codex({ codexPathOverride: executablePath }).startThread();
  const streamed = await thread.runStreamed('x'.repeat(1024 * 1024));
  for await (const _event of streamed.events) {
    void _event;
  }
}

describe('codex-spawn-guard', () => {
  it.skipIf(process.platform === 'win32').each([
    { candidate: 'old', discard: true, retry: false, expected: undefined },
    { candidate: 'old', discard: false, retry: false, expected: 'old' },
    { candidate: 'valid', discard: true, retry: false, expected: 'valid' },
    { candidate: 'thread-fake', discard: true, retry: true, expected: 'thread-fake' },
  ])('checks the Codex report candidate at exec ($candidate, discard: $discard, retry: $retry)', async ({ candidate, discard, retry, expected }) => {
    const fixture = makeProtocolExecutable(retry ? 'throttle-first' : 'record-prompt');
    vi.stubEnv('TAKT_CODEX_CLI_PATH', fixture.executablePath);
    let discarded: string | undefined;
    const sdkLoader = vi.mocked(loadManagedSdk);
    const loadSdk = sdkLoader.getMockImplementation()!;
    sdkLoader.mockImplementationOnce(async (...args) => {
      const sdk = await loadSdk(...args);
      if (discard && !retry) discarded = 'old';
      return sdk;
    });
    const key = 'shared-report';
    const buildOptions = (sessionId?: string): RunAgentOptions => ({
      cwd: fixture.directory, resolvedProvider: 'codex', resolvedModel: 'gpt-5',
      executionPhase: 2, permissionMode: 'readonly', allowedTools: ['Read'],
      sessionId, childProcessEnv: fakeChildProcessEnv(fixture.recordPath),
    });
    const onProviderAttempt = vi.fn();
    const onReportPersisted = vi.fn();
    const result = await runReportPhase({
      name: 'review', persona: 'reviewer', personaDisplayName: 'Reviewer', instruction: '',
      outputContracts: [{ name: 'review.md', format: 'markdown' }],
    }, 1, {
      cwd: fixture.directory, reportDir: fixture.directory, workflowName: 'test', lastResponse: 'Authoritative Phase 1 result.',
      completionRetryDiagnostic: 'Verification diagnostic.', resolveSessionKey: () => key,
      getSessionId: () => candidate, isSessionDiscarded: (k, id) => k === key && id === discarded,
      buildResumeOptions: (_step, id) => buildOptions(id), buildNewSessionReportOptions: () => buildOptions(),
      buildFallbackReportOptions: () => undefined, resolveReportFallbackProviderModel: () => undefined,
      resolveStepProviderModel: () => ({ provider: 'codex', model: 'gpt-5' }),
      updatePersonaSession: vi.fn(), onProviderAttempt, onReportPersisted,
      onStream: (event) => { if (retry && event.type === 'init') discarded = candidate; },
    });
    const invocations = readProtocolInvocations(fixture.recordPath);
    expect(invocations.map(({ args }) => {
      const index = args.indexOf('resume');
      return index < 0 ? undefined : args[index + 1];
    })).toEqual([expected]);
    const args = invocations[0]!.args;
    expect(args).toContain('read-only');
    expect(onProviderAttempt).toHaveBeenCalledOnce();
    if (retry) {
      expect(result).toMatchObject({
        rateLimited: true,
        response: { status: 'rate_limited', error: expect.stringContaining('429') },
      });
      expect(result && 'response' in result ? result.response.retryCount : undefined).toBeUndefined();
      expect(onReportPersisted).not.toHaveBeenCalled();
      return;
    }
    const { userInstruction } = JSON.parse(readFileSync(`${fixture.recordPath}.prompt`, 'utf8'));
    expect(userInstruction).toContain('Authoritative Phase 1 result.');
    expect(userInstruction).toContain('Verification diagnostic.');
    expect(readFileSync(join(fixture.directory, 'review.md'), 'utf8')).toContain('{"ok":true}');
    expect(onReportPersisted).toHaveBeenCalledOnce();
  });

  it.skipIf(process.platform === 'win32').each(['model', 'sdk', 'sent', 'different'])(
    'checks the Phase 1 candidate at Codex exec (%s)', async (timing) => {
      const fixture = makeProtocolExecutable('record-prompt');
      vi.stubEnv('TAKT_CODEX_CLI_PATH', fixture.executablePath);
      const sdkLoader = vi.mocked(loadManagedSdk);
      const loadSdk = sdkLoader.getMockImplementation()!;
      let discarded: string | undefined;
      let discard: () => void = () => {};
      const preparation = new Promise<void>((resolve) => { discard = resolve; });
      let prepare: () => void = () => {};
      const prepared = new Promise<void>((resolve) => { prepare = resolve; });
      const pausePreparation = async () => {
        prepare();
        await preparation;
      };
      const limits = vi.spyOn(CodexProvider.prototype, 'getContextWindowLimits').mockImplementation(async () => {
        if (timing === 'model' || timing === 'different') await pausePreparation();
        return undefined;
      });
      if (timing === 'sdk') sdkLoader.mockImplementationOnce(async (...args) => {
        await pausePreparation();
        return loadSdk(...args);
      });
      const onDispatch = vi.fn();
      const candidate = timing === 'different' ? 'valid' : 'old';
      const recoveryContexts: Array<string | undefined> = [];
      try {
        const resultPromise = runPhase1WithEmptyRecovery({
          instruction: 'Original review. Repair the consumer.',
          initialSessionId: candidate,
          resolveSessionId: (id) => id === discarded ? undefined : id,
          discardSession: (id) => { discarded = id; },
          execute: (attempt, observe) => {
            recoveryContexts.push(attempt.recoveryContext?.failureReason);
            return runAgent(undefined, attempt.instruction, {
              cwd: fixture.directory, provider: 'codex', executionPhase: 1,
              model: 'gpt-5', sessionId: attempt.sessionId, onDispatch,
              validateSessionForDispatch: attempt.validateSessionForDispatch,
              onStream: (event) => {
                if (timing === 'sent' && event.type === 'init') discarded = 'old';
                observe(event);
              },
              childProcessEnv: fakeChildProcessEnv(fixture.recordPath),
            }, attempt.recoveryContext);
          },
        });
        if (timing !== 'sent') {
          await prepared;
          discarded = 'old';
          discard();
        }
        const result = await resultPromise;
        const invocations = readProtocolInvocations(fixture.recordPath);
        const stale = timing === 'model' || timing === 'sdk';
        expect(invocations).toHaveLength(1);
        const resumeIndex = invocations[0]!.args.indexOf('resume');
        expect(resumeIndex < 0 ? undefined : invocations[0]!.args[resumeIndex + 1])
          .toBe(stale ? undefined : candidate);
        expect(result.response).toMatchObject({ status: 'done', sessionId: 'thread-fake' });
        expect(result.finalAttempt.sequence).toBe(stale ? 2 : 1);
        expect(result.recovery?.sessionDiscarded).toBe(stale ? true : undefined);
        expect(recoveryContexts.at(-1)).toBe(stale ? 'The previous session was discarded.' : undefined);
        const sent = JSON.parse(readFileSync(`${fixture.recordPath}.prompt`, 'utf8'));
        expect(sent.userInstruction).toContain('Original review. Repair the consumer.');
        if (stale) expect(sent.userInstruction).toContain('The previous session was discarded.');
        expect(onDispatch).toHaveBeenCalledTimes(1);
      } finally {
        limits.mockRestore();
      }
    },
  );

  const retryPhaseCases = [
    { executionPhase: 1 as const, execPrefix: ['exec', '--profile', 'automation-review'], ignoreRulesCount: 0 },
    { executionPhase: 2 as const, execPrefix: ['exec', '--ignore-rules', '--profile', 'automation-review'], ignoreRulesCount: 1 },
  ];
  const permissionCases: Array<{
    name: string;
    options: Partial<ProviderCallOptions>;
    ignoreRules: boolean;
    isolated?: boolean;
    readOnlyNetwork?: boolean;
    derivedReadonlyProfile?: boolean;
  }> = [
    { name: 'default writable', options: { permissionMode: 'full' }, ignoreRules: true },
    { name: 'explicit TAKT writable', options: { edit: true, providerOptions: { codex: { permissionControl: 'takt', networkAccess: true } } }, ignoreRules: true },
    { name: 'edit=false with network', options: { edit: false, permissionMode: 'full', providerOptions: { codex: { networkAccess: true } } }, ignoreRules: true, readOnlyNetwork: true },
    { name: 'readonly with network', options: { permissionMode: 'readonly', providerOptions: { codex: { networkAccess: true } } }, ignoreRules: true, readOnlyNetwork: true },
    { name: 'delegated edit=false', options: { edit: false, providerOptions: { codex: { permissionControl: 'codex', networkAccess: true } } }, ignoreRules: false },
    { name: 'delegated readonly', options: { permissionMode: 'readonly', providerOptions: { codex: { permissionControl: 'codex' } } }, ignoreRules: false },
    { name: 'TAKT Phase 2', options: { executionPhase: 2, providerOptions: { codex: { networkAccess: true } } }, ignoreRules: true },
    { name: 'delegated Phase 2 with profile', options: { executionPhase: 2, providerOptions: fakeProviderOptions('automation-review') }, ignoreRules: true },
    { name: 'delegated Phase 2 with readonly permission base', options: { executionPhase: 2, providerOptions: { codex: { permissionControl: 'codex', configProfile: 'automation-review', readonlyPermissionBase: 'review-base' } } }, ignoreRules: true, derivedReadonlyProfile: true },
    { name: 'MCP-only', options: { mcpOnlySideEffects: [], providerOptions: { codex: { networkAccess: true } } }, ignoreRules: true },
    { name: 'isolated structured', options: { edit: false, permissionMode: 'full', providerOptions: { codex: { networkAccess: true } } }, ignoreRules: true, isolated: true },
    { name: 'delegated isolated structured', options: { edit: false, providerOptions: { codex: { permissionControl: 'codex', configProfile: 'automation-review', networkAccess: true } } }, ignoreRules: true, isolated: true },
    { name: 'delegated isolated structured with readonly permission base', options: { edit: false, providerOptions: { codex: { permissionControl: 'codex', configProfile: 'automation-review', readonlyPermissionBase: 'review-base' } } }, ignoreRules: true, isolated: true, derivedReadonlyProfile: true },
  ];

  it.skipIf(process.platform === 'win32').each(permissionCases.flatMap((entry) =>
    [undefined, 'thread-resume'].map((sessionId) => ({ ...entry, sessionId })),
  ))('passes resolved rule loading through Provider and SDK to exec ($name, session=$sessionId)', async ({ options, ignoreRules, isolated, readOnlyNetwork, derivedReadonlyProfile, sessionId }) => {
    const fixture = makeProtocolExecutable('success');
    vi.stubEnv('TAKT_CODEX_CLI_PATH', fixture.executablePath);
    const provider = new CodexProvider();
    const setup = { name: 'fixture', ...(sessionId === undefined ? {} : { systemPrompt: 'Review' }) };
    const agent = isolated ? provider.setupIsolatedStructured(setup) : provider.setup(setup);
    const result = await agent.call('Inspect', {
      cwd: '/tmp', executionPhase: 1, sessionId, outputSchema: { type: 'object' },
      ...options, childProcessEnv: fakeChildProcessEnv(fixture.recordPath),
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('done');
    const invocations = readProtocolInvocations(fixture.recordPath);
    expect(invocations).toHaveLength(1);
    const args = invocations[0]!.args;
    expect(args[0]).toBe('exec');
    expect(args.filter((arg) => arg === '--ignore-rules')).toHaveLength(ignoreRules ? 1 : 0);
    if (ignoreRules) expect(args[1]).toBe('--ignore-rules');
    const configOverrides = args.flatMap((arg, index) => arg === '--config' ? args.slice(index + 1, index + 2) : []);
    if (readOnlyNetwork) {
      expect(configOverrides).toEqual(expect.arrayContaining([
        'default_permissions="takt-readonly-network"',
        'permissions.takt-readonly-network.extends=":read-only"',
        'permissions.takt-readonly-network.network.enabled=true',
      ]));
      expect(args).not.toContain('--sandbox');
    }
    if (isolated && !derivedReadonlyProfile) {
      const sandboxIndex = args.indexOf('--sandbox');
      expect(args.slice(sandboxIndex, sandboxIndex + 2)).toEqual(['--sandbox', 'read-only']);
      expect(configOverrides).toContain('sandbox_workspace_write.network_access=false');
    }
    if (derivedReadonlyProfile) {
      expect(args).not.toContain('--sandbox');
      const overridesText = configOverrides.join('\n').replace(/[ \t]+/g, ' ');
      expect(overridesText).not.toMatch(/sandbox_mode\s*=/);
      expect(overridesText).not.toMatch(/sandbox_workspace_write\./);
      const defaultPermissions = configOverrides.find((value) => value.startsWith('default_permissions='));
      expect(defaultPermissions).toBeDefined();
      const derivedProfileName = JSON.parse(defaultPermissions!.slice('default_permissions='.length)) as string;
      expect(derivedProfileName).not.toBe('review-base');
      expect(overridesText).toContain('extends="review-base"');
      expect(overridesText).toMatch(/":workspace_roots" = \{"\." = "read"\}/);
      expect(overridesText).toMatch(/":slash_tmp" = "read"/);
      expect(overridesText).toMatch(/":tmpdir" = "read"/);
      expect(overridesText).toMatch(/network(?:\.enabled)?\s*=\s*(?:false|\{\s*enabled\s*=\s*false\s*\})/);
    }
    const profile = options.providerOptions?.codex?.configProfile;
    if (profile !== undefined) {
      const profileIndex = args.indexOf('--profile');
      expect(args.slice(profileIndex, profileIndex + 2)).toEqual(['--profile', profile]);
    }
    expect(args.includes('resume')).toBe(sessionId !== undefined && !isolated);
    expect(invocations[0]?.marker).toBe('absent');
  });

  it.skipIf(process.platform === 'win32').each([
    { sandboxMode: 'workspace-write' as const, namedProfile: undefined },
    { sandboxMode: 'danger-full-access' as const, namedProfile: undefined },
    { sandboxMode: 'read-only' as const, namedProfile: undefined },
    { sandboxMode: 'workspace-write' as const, namedProfile: 'limited-writer' },
  ])('restores delegated permissions on the same session after repeated reports (sandbox=$sandboxMode, profile=$namedProfile)', async ({ sandboxMode, namedProfile }) => {
    const fixture = makeProtocolExecutable('success');
    const codexHome = join(fixture.directory, 'codex-home');
    const cwd = join(fixture.directory, 'workspace');
    mkdirSync(codexHome);
    mkdirSync(cwd);
    const permissionConfig = namedProfile === undefined
      ? `sandbox_mode="${sandboxMode}"\n`
      : `default_permissions="${namedProfile}"\n[permissions.${namedProfile}]\nextends=":workspace"\n[permissions.${namedProfile}.network]\nenabled=false\n`;
    writeFileSync(join(codexHome, 'automation-review.config.toml'), permissionConfig);
    vi.stubEnv('TAKT_CODEX_CLI_PATH', fixture.executablePath);
    const options: ProviderCallOptions = {
      cwd,
      permissionMode: 'full',
      edit: true,
      providerOptions: { codex: {
        permissionControl: 'codex', configProfile: 'automation-review',
        ...(namedProfile === undefined ? {} : { readonlyPermissionBase: namedProfile }),
      } },
      childProcessEnv: {
        ...fakeChildProcessEnv(fixture.recordPath), HOME: fixture.directory, CODEX_HOME: codexHome,
      },
    };
    const agent = new CodexProvider().setup({ name: 'coder' });
    const first = await agent.call('Implement', { ...options, executionPhase: 1 });
    expect(first.status).toBe('done');
    expect(first.sessionId).toBe('thread-fake');
    const sessionId = first.sessionId!;
    appendPermissionTurnContext(codexHome, cwd, sessionId, sandboxMode, namedProfile);

    for (let report = 0; report < 2; report++) {
      const result = await agent.call('Report', { ...options, executionPhase: 2, sessionId });
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ status: 'done', sessionId });
      appendPermissionTurnContext(codexHome, cwd, sessionId, 'read-only');
    }
    const resumed = await agent.call('Revise', { ...options, executionPhase: 1, sessionId });
    expect(resumed).toMatchObject({ status: 'done', sessionId });

    const invocations = readProtocolInvocations(fixture.recordPath);
    expect(invocations).toHaveLength(4);
    expect(invocations[0]!.args).not.toContain('resume');
    expect(invocations[0]!.args).not.toContain('--sandbox');
    for (const { args } of invocations) {
      const profileIndex = args.indexOf('--profile');
      expect(args.slice(profileIndex, profileIndex + 2)).toEqual(['--profile', 'automation-review']);
      expect(args).toContain('approval_policy="never"');
    }
    for (const { args } of invocations.slice(1)) {
      const resumeIndex = args.indexOf('resume');
      expect(args.slice(resumeIndex, resumeIndex + 2)).toEqual(['resume', sessionId]);
    }
    for (const { args } of invocations.slice(1, 3)) {
      expect(args).toContain('--ignore-rules');
      if (namedProfile === undefined) {
        const sandboxIndex = args.indexOf('--sandbox');
        expect(args.slice(sandboxIndex, sandboxIndex + 2)).toEqual(['--sandbox', 'read-only']);
        expect(args).toContain('sandbox_workspace_write.network_access=false');
      } else {
        expect(args).not.toContain('--sandbox');
        const overrides = args.flatMap((arg, index) => arg === '--config' ? [args[index + 1]!] : []);
        const selection = overrides.find((value) => value.startsWith('default_permissions='));
        expect(selection).toBeDefined();
        const derivedProfile = JSON.parse(selection!.slice('default_permissions='.length)) as string;
        expect(derivedProfile).not.toBe(namedProfile);
        expect(overrides).toContain(`permissions.${derivedProfile}.extends="${namedProfile}"`);
      }
    }
    const restoredArgs = invocations[3]!.args;
    expect(restoredArgs).not.toContain('--ignore-rules');
    expect(restoredArgs).not.toContain('--sandbox');
    const selections = restoredArgs.flatMap((arg, index) => arg === '--config' && restoredArgs[index + 1]!.startsWith('default_permissions=') ? [restoredArgs[index + 1]] : []);
    expect(selections).toEqual([]);
    writeFileSync(join(codexHome, 'automation-review.config.toml'), 'sandbox_mode="read-only"\n');
    expect(await agent.call('Restricted retry', { ...options, executionPhase: 1, sessionId })).toMatchObject({status:'done',sessionId});
    const retryArgs = readProtocolInvocations(fixture.recordPath).at(-1)!.args;
    expect(retryArgs).toContain('automation-review');
    expect(retryArgs).not.toContain('--sandbox');
    expect(retryArgs.filter((value)=>value.startsWith('default_permissions='))).toEqual([]);

  });

  it.skipIf(process.platform === 'win32').each([['mcp', 'list'], ['mcp', 'get', 'docs']])('keeps exec flags out of auxiliary command %j', async (...args) => {
    const { executablePath, recordPath } = makeRecordingExecutable();
    const child = childProcessModule.spawn(executablePath, args, {
      ...spawnOptions(),
      env: {
        ...process.env, TAKT_TEST_RECORD: recordPath,
        [CODEX_SPAWN_OPTIONS]: { execArgs: ['--ignore-rules'], preserveConfigProfileEnv: false },
      },
    });
    await waitForClose(child);
    expect(readFileSync(recordPath, 'utf8').trim().split('\n')).toEqual(args);
  });

  afterEach(() => {
    return cleanupCodexProcesses().finally(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      invalidateGlobalConfigCache();
      invalidateAllResolvedConfigCache();
      cleanupTempRoots();
    });
  });

  it('synchronizes the CJS patch into ESM child_process bindings', () => {
    expect(childProcessModule.spawn).toBe(esmSpawn);
  });

  it.skipIf(process.platform === 'win32')('captures only the first SDK exec child with the registered AbortSignal', async () => {
    const executable = makeFakeExecutable('codex');
    const otherExecutable = makeFakeExecutable('other');
    const args = ['exec', '--experimental-json'];
    const signal = new AbortController().signal;
    const unrelatedSignal = new AbortController().signal;
    const env = { ...process.env, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'codex_sdk_ts' };
    const capture = vi.fn();
    captureCodexSdkExec(signal, capture);

    const auxiliary = esmSpawn(executable, ['mcp', 'list'], { env, signal });
    const unrelatedExec = esmSpawn(executable, args, { env, signal: unrelatedSignal });
    const unrelatedBinary = esmSpawn(otherExecutable, args, { env: {}, signal });
    const ownedExec = esmSpawn(executable, args, { env, signal });
    const duplicate = esmSpawn(executable, args, { env, signal });

    await Promise.all([auxiliary, unrelatedExec, unrelatedBinary, ownedExec, duplicate].map(waitForClose));
    expect(capture).toHaveBeenCalledExactlyOnceWith(ownedExec);
  });

  it('attaches and removes stdio listeners independently for parallel Codex spawns', async () => {
    const children = [
      childProcessModule.spawn(makeFakeExecutable('codex'), [], spawnOptions()),
      childProcessModule.spawn(makeFakeExecutable('codex'), [], spawnOptions()),
    ];

    for (const child of children) {
      expect(child.stdin).not.toBeNull();
      expect((child.stdin as EventEmitter).listenerCount('error')).toBeGreaterThan(0);
      expect((child.stdout as EventEmitter).listenerCount('error')).toBeGreaterThan(0);
      expect((child.stderr as EventEmitter).listenerCount('error')).toBeGreaterThan(0);
      expect((child as EventEmitter).listenerCount('error')).toBeGreaterThan(0);
    }

    await Promise.all(children.map(waitForClose));
    for (const child of children) {
      expect((child.stdin as EventEmitter).listenerCount('error')).toBe(0);
      expect((child.stdout as EventEmitter).listenerCount('error')).toBe(0);
      expect((child.stderr as EventEmitter).listenerCount('error')).toBe(0);
      expect((child as EventEmitter).listenerCount('error')).toBe(0);
    }
  });

  it('does not alter non-Codex spawns or the spawn(command, options) overload', async () => {
    const environment = { ...process.env };
    delete environment.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
    const child = childProcessModule.spawn(
      makeFakeExecutable('other'),
      ['exec', '--experimental-json'],
      { ...spawnOptions(), env: environment },
    );
    const overloadChild = childProcessModule.spawn(makeFakeExecutable('other-overload'), spawnOptions());

    for (const spawnedChild of [child, overloadChild]) {
      expect(spawnedChild.stdin).not.toBeNull();
      expect((spawnedChild.stdin as EventEmitter).listenerCount('error')).toBe(0);
      expect((spawnedChild.stdout as EventEmitter).listenerCount('error')).toBe(0);
      expect((spawnedChild.stderr as EventEmitter).listenerCount('error')).toBe(0);
    }

    await Promise.all([waitForClose(child), waitForClose(overloadChild)]);
  });

  it.skipIf(process.platform === 'win32')('injects --profile after exec and removes the internal marker from the child environment', async () => {
    const { executablePath, recordPath } = makeRecordingExecutable();
    const environment = {
      ...process.env,
      TAKT_TEST_RECORD: recordPath,
      TAKT_CODEX_CONFIG_PROFILE: 'automation-review',
    };
    const child = childProcessModule.spawn(
      executablePath,
      ['exec', '--experimental-json', 'prompt'],
      { ...spawnOptions(), env: environment },
    );

    await waitForClose(child);
    const recorded = readFileSync(recordPath, 'utf8').trim().split('\n');
    expect(recorded).toEqual(['exec', '--profile', 'automation-review', '--experimental-json', 'prompt']);
    expect(recorded).not.toContain('marker=automation-review');
  });

  it.skipIf(process.platform === 'win32')('does not inject a profile when the internal marker is absent', async () => {
    const { executablePath, recordPath } = makeRecordingExecutable();
    const environment = { ...process.env, TAKT_TEST_RECORD: recordPath } as Record<string, string | undefined>;
    delete environment.TAKT_CODEX_CONFIG_PROFILE;
    const child = childProcessModule.spawn(
      executablePath,
      ['exec', '--experimental-json', 'prompt'],
      { ...spawnOptions(), env: environment },
    );

    await waitForClose(child);
    expect(readFileSync(recordPath, 'utf8').trim().split('\n'))
      .toEqual(['exec', '--experimental-json', 'prompt']);
  });

  it.skipIf(process.platform === 'win32').each(['review', undefined])('keeps a referenced profile environment value separate from explicit profile %s', async (configProfile) => {
    const { executablePath, recordPath } = makeRecordingExecutable();
    const env = {
      ...process.env, TAKT_TEST_RECORD: recordPath,
      TAKT_CODEX_CONFIG_PROFILE: 'synthetic-header-value',
      [CODEX_SPAWN_OPTIONS]: { configProfile, execArgs: [], preserveConfigProfileEnv: true },
    };
    const child = childProcessModule.spawn(executablePath, ['exec', '--experimental-json', 'prompt'], { ...spawnOptions(), env: { ...env } });
    await waitForClose(child);
    const recorded = readFileSync(recordPath, 'utf8').trim().split('\n');
    expect(recorded).toEqual([
      'exec', ...(configProfile === undefined ? [] : ['--profile', configProfile]),
      '--experimental-json', 'prompt', 'marker=synthetic-header-value',
    ]);
    expect(env.TAKT_CODEX_CONFIG_PROFILE).toBe('synthetic-header-value');
    expect(env[CODEX_SPAWN_OPTIONS]).toEqual({ configProfile, execArgs: [], preserveConfigProfileEnv: true });
  });

  it.skipIf(process.platform === 'win32')('forwards a profile through Provider, SDK, and the real CLI process', async () => {
    const fixture = makeProtocolExecutable('success');
    vi.stubEnv('TAKT_CODEX_CLI_PATH', fixture.executablePath);
    const providerOptions = fakeProviderOptions('automation-review');
    const provider = new CodexProvider();
    const commonOptions = {
      cwd: '/tmp',
      openaiApiKey: 'test-api-key',
      providerOptions,
      childProcessEnv: fakeChildProcessEnv(fixture.recordPath),
    };

    const normalResult = await provider.setup({ name: 'coder' }).call('prompt', commonOptions);
    const resumeResult = await provider.setup({ name: 'coder' }).call('prompt', {
      ...commonOptions,
      sessionId: 'thread-resume',
    });
    const isolatedResult = await provider.setupIsolatedStructured({ name: 'selector' }).call('prompt', {
      ...commonOptions,
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    });

    expect(normalResult.status).toBe('done');
    expect(resumeResult.status).toBe('done');
    expect(isolatedResult.status).toBe('done');

    const invocations = readProtocolInvocations(fixture.recordPath);
    expect(invocations).toHaveLength(3);
    for (const invocation of invocations) {
      const profileIndex = invocation.args.indexOf('--profile');
      expect(invocation.args.slice(profileIndex, profileIndex + 2)).toEqual(['--profile', 'automation-review']);
      expect(invocation.marker).toBe('absent');
      expect(invocation.args).toContain('approval_policy="never"');
    }
    for (const invocation of invocations.slice(0, 2)) {
      expect(invocation.args.slice(0, 3)).toEqual(['exec', '--profile', 'automation-review']);
      expect(invocation.args).not.toContain('--sandbox');
      expect(invocation.args).not.toContain('sandbox_workspace_write.network_access=false');
    }
    expect(invocations[1]?.args).toEqual(expect.arrayContaining(['resume', 'thread-resume']));
    expect(invocations[2]?.args.slice(0, 4)).toEqual(['exec', '--ignore-rules', '--profile', 'automation-review']);
    expect(invocations[2]?.args).toContain('sandbox_workspace_write.network_access=false');
    expect(invocations[2]?.args).toContain('--output-schema');
  });

  it.skipIf(process.platform === 'win32')('passes split global/project provider options to the real CLI', async () => {
    const fixture = makeProtocolExecutable('success');
    const root = mkdtempSync(join(tmpdir(), 'takt-codex-config-'));
    tempRoots.add(root);
    const projectDir = join(root, 'project');
    const globalDir = process.env.TAKT_CONFIG_DIR;
    if (globalDir === undefined) {
      throw new Error('TAKT_CONFIG_DIR must be provided by the shared test setup');
    }
    mkdirSync(join(projectDir, '.takt'), { recursive: true });
    writeFileSync(join(globalDir, 'config.yaml'), [
      'provider_options:',
      '  codex:',
      '    permission_control: codex',
    ].join('\n'));
    writeFileSync(join(projectDir, '.takt', 'config.yaml'), [
      'provider_options:',
      '  codex:',
      '    config_profile: project-review',
    ].join('\n'));
    vi.stubEnv('TAKT_CODEX_CLI_PATH', fixture.executablePath);
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();

    const providerOptions = resolveNonWorkflowProviderOptions(projectDir, undefined, undefined, 'codex');
    expect(providerOptions).toMatchObject({
      codex: { permissionControl: 'codex', configProfile: 'project-review' },
    });
    const result = await new CodexProvider().setup({ name: 'coder' }).call('prompt', {
      cwd: projectDir,
      openaiApiKey: 'test-api-key',
      providerOptions,
      childProcessEnv: fakeChildProcessEnv(fixture.recordPath),
    });

    expect(result.status).toBe('done');
    const invocation = readProtocolInvocations(fixture.recordPath)[0];
    expect(invocation?.args.slice(0, 3)).toEqual(['exec', '--profile', 'project-review']);
    expect(invocation?.marker).toBe('absent');
    expect(invocation?.args).toContain('approval_policy="never"');
  });

  it.skipIf(process.platform === 'win32').each(retryPhaseCases)('keeps the profile and rule-loading mode in every real standard retry spawn (Phase $executionPhase)', async ({ executionPhase, execPrefix, ignoreRulesCount }) => {
    const fixture = makeProtocolExecutable('capacity-first');
    vi.stubEnv('TAKT_CODEX_CLI_PATH', fixture.executablePath);
    const result = await new CodexProvider().setup({ name: 'coder' }).call('prompt', {
      cwd: '/tmp',
      openaiApiKey: 'test-api-key',
      executionPhase,
      providerOptions: fakeProviderOptions('automation-review'),
      childProcessEnv: fakeChildProcessEnv(fixture.recordPath),
    });

    expect(result.status).toBe('done');
    expect(result.retryCount).toBe(1);
    const invocations = readProtocolInvocations(fixture.recordPath);
    expect(invocations).toHaveLength(2);
    for (const invocation of invocations) {
      expect(invocation.args.slice(0, execPrefix.length)).toEqual(execPrefix);
      expect(invocation.args.filter((arg) => arg === '--ignore-rules')).toHaveLength(ignoreRulesCount);
      expect(invocation.marker).toBe('absent');
    }
    expect(invocations[1]?.args).toEqual(expect.arrayContaining(['resume', 'thread-fake']));
  });

  it.skipIf(process.platform === 'win32').each(retryPhaseCases)('keeps the profile and rule-loading mode in every real refusal retry spawn (Phase $executionPhase)', async ({ executionPhase, execPrefix, ignoreRulesCount }) => {
    const fixture = makeProtocolExecutable('refusal-first');
    vi.stubEnv('TAKT_CODEX_CLI_PATH', fixture.executablePath);
    const result = await new CodexProvider().setup({ name: 'coder' }).call('prompt', {
      cwd: '/tmp',
      openaiApiKey: 'test-api-key',
      executionPhase,
      providerOptions: fakeProviderOptions('automation-review'),
      childProcessEnv: fakeChildProcessEnv(fixture.recordPath),
    });

    expect(result.status).toBe('done');
    expect(result.retryCount).toBe(1);
    const invocations = readProtocolInvocations(fixture.recordPath);
    expect(invocations).toHaveLength(2);
    for (const invocation of invocations) {
      expect(invocation.args.slice(0, execPrefix.length)).toEqual(execPrefix);
      expect(invocation.args.filter((arg) => arg === '--ignore-rules')).toHaveLength(ignoreRulesCount);
      expect(invocation.marker).toBe('absent');
    }
    expect(invocations.every((invocation) => !invocation.args.includes('resume'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32').each(retryPhaseCases)('keeps the profile and rule-loading mode across a real idle-timeout retry spawn (Phase $executionPhase)', async ({ executionPhase, execPrefix, ignoreRulesCount }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const fixture = makeProtocolExecutable('timeout-first');
    vi.stubEnv('TAKT_CODEX_CLI_PATH', fixture.executablePath);
    installCodexChildTracking();
    const abortController = new AbortController();
    activeCodexAbortControllers.add(abortController);
    let resolveFirstInit!: () => void;
    const firstInit = new Promise<void>((resolve) => {
      resolveFirstInit = resolve;
    });
    try {
      const attempts: string[] = [];
      const resultPromise = trackCodexCall(new CodexProvider().setup({ name: 'coder' }).call('prompt', {
        cwd: '/tmp',
        openaiApiKey: 'test-api-key',
        executionPhase,
        providerOptions: fakeProviderOptions('automation-review'),
        abortSignal: abortController.signal,
        onActivity: (event) => {
          if (event?.kind === 'attempt_started') {
            attempts.push(event.kind);
          }
        },
        onStream: (event) => {
          if (event.type === 'init') {
            resolveFirstInit();
          }
        },
        childProcessEnv: fakeChildProcessEnv(fixture.recordPath),
      }));

      await firstInit;
      expect(attempts).toHaveLength(1);
      expect(readProtocolInvocations(fixture.recordPath)).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      await waitForRealCondition(
        () => recordContains(fixture.recordPath, 'terminated'),
        'the first timed-out Codex child to terminate',
      );
      await waitForRealCondition(
        () => vi.getTimerCount() === 1,
        'the retry timer after the first child closes',
      );

      await vi.advanceTimersByTimeAsync(1000);
      await waitForRealCondition(() => attempts.length === 2, 'the retry attempt to start');
      const result = await resultPromise;
      await waitForRealCondition(
        () => readProtocolInvocations(fixture.recordPath).length === 2,
        'the retry invocation to finish recording',
      );

      expect(result.status).toBe('done');
      expect(result.retryCount).toBe(1);
      const invocations = readProtocolInvocations(fixture.recordPath);
      expect(invocations).toHaveLength(2);
      for (const invocation of invocations) {
        expect(invocation.args.slice(0, execPrefix.length)).toEqual(execPrefix);
        expect(invocation.args.filter((arg) => arg === '--ignore-rules')).toHaveLength(ignoreRulesCount);
        expect(invocation.marker).toBe('absent');
      }
      expect(invocations[1]?.args).toEqual(expect.arrayContaining(['resume', 'thread-fake']));
    } finally {
      await cleanupCodexProcesses();
      activeCodexAbortControllers.delete(abortController);
    }
  });

  it.skipIf(process.platform === 'win32')('cleans up the timeout child when the test fails mid-call', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const fixture = makeProtocolExecutable('timeout-first');
    vi.stubEnv('TAKT_CODEX_CLI_PATH', fixture.executablePath);
    installCodexChildTracking();
    const abortController = new AbortController();
    activeCodexAbortControllers.add(abortController);
    let resolveFirstInit!: () => void;
    const firstInit = new Promise<void>((resolve) => {
      resolveFirstInit = resolve;
    });
    let failure: unknown;

    try {
      trackCodexCall(new CodexProvider().setup({ name: 'coder' }).call('prompt', {
        cwd: '/tmp',
        openaiApiKey: 'test-api-key',
        providerOptions: fakeProviderOptions('automation-review'),
        abortSignal: abortController.signal,
        onStream: (event) => {
          if (event.type === 'init') {
            resolveFirstInit();
          }
        },
        childProcessEnv: fakeChildProcessEnv(fixture.recordPath),
      }));

      await firstInit;
      throw new Error('intentional timeout test failure');
    } catch (error) {
      failure = error;
    } finally {
      await cleanupCodexProcesses();
      activeCodexAbortControllers.delete(abortController);
    }

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('intentional timeout test failure');
    expect(readProtocolInvocations(fixture.recordPath)).toHaveLength(1);
    expect(activeCodexCalls.size).toBe(0);
    expect(trackedCodexChildren.size).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('returns AgentResponse.error after a real profile selection failure without fallback', async () => {
    const fixture = makeProtocolExecutable('profile-failure');
    vi.stubEnv('TAKT_CODEX_CLI_PATH', fixture.executablePath);
    const result = await new CodexProvider().setup({ name: 'coder' }).call('prompt', {
      cwd: '/tmp',
      openaiApiKey: 'test-api-key',
      providerOptions: fakeProviderOptions('missing-profile'),
      childProcessEnv: fakeChildProcessEnv(fixture.recordPath),
    });

    expect(result.status).toBe('error');
    expect(result.error).toContain('Codex Exec exited with code 23');
    const invocations = readProtocolInvocations(fixture.recordPath);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.args.slice(0, 3)).toEqual(['exec', '--profile', 'missing-profile']);
    expect(invocations[0]?.marker).toBe('absent');
  });

  it.skipIf(process.platform === 'win32')('keeps concurrent real CLI histories isolated by profile', async () => {
    const fixture = makeProtocolExecutable('parallel');
    const barrierPath = join(fixture.directory, 'barrier.txt');
    vi.stubEnv('TAKT_CODEX_CLI_PATH', fixture.executablePath);
    const provider = new CodexProvider();
    const [reviewResult, implementResult] = await Promise.all([
      provider.setup({ name: 'review' }).call('prompt', {
        cwd: '/tmp',
        openaiApiKey: 'test-api-key',
        providerOptions: fakeProviderOptions('review'),
        childProcessEnv: fakeChildProcessEnv(join(fixture.directory, 'review-record.txt'), barrierPath),
      }),
      provider.setup({ name: 'implement' }).call('prompt', {
        cwd: '/tmp',
        openaiApiKey: 'test-api-key',
        providerOptions: fakeProviderOptions('implement'),
        childProcessEnv: fakeChildProcessEnv(join(fixture.directory, 'implement-record.txt'), barrierPath),
      }),
    ]);

    expect(reviewResult.status).toBe('done');
    expect(implementResult.status).toBe('done');
    const reviewInvocations = readProtocolInvocations(join(fixture.directory, 'review-record.txt'));
    const implementInvocations = readProtocolInvocations(join(fixture.directory, 'implement-record.txt'));
    expect(reviewInvocations).toHaveLength(1);
    expect(implementInvocations).toHaveLength(1);
    expect(reviewInvocations[0]?.args.slice(0, 3)).toEqual(['exec', '--profile', 'review']);
    expect(implementInvocations[0]?.args.slice(0, 3)).toEqual(['exec', '--profile', 'implement']);
    expect(reviewInvocations[0]?.marker).toBe('absent');
    expect(implementInvocations[0]?.marker).toBe('absent');
    expect(readFileSync(barrierPath, 'utf8').trim().split('\n').sort()).toEqual(['implement', 'review']);
  });

  it.skipIf(process.platform === 'win32')('keeps a JSON line with a raw U+2028 as one line through the Codex spawn wiring', async () => {
    const child = childProcessModule.spawn(
      makeFakeExecutable('codex', 'line-separator-json'),
      [],
      spawnOptions(),
    );
    const closePromise = waitForClose(child);
    expect(child.stdout).not.toBeNull();

    const rl = createInterface({ input: child.stdout as Readable, crlfDelay: Infinity });
    const lines: string[] = [];
    for await (const line of rl) {
      lines.push(line);
    }
    const result = await closePromise;

    expect(result.code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({ a: 'abc\u2028def' });
  });

  it.skipIf(process.platform === 'win32')('guards late stdin errors between Codex abort and close', async () => {
    const controller = new AbortController();
    const child = esmSpawn(makeFakeExecutable('codex', 'hang'), [], { signal: controller.signal });
    const closed = waitForClose(child);
    const onError = vi.fn();
    child.once('error', onError);

    controller.abort();
    const brokenPipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    try {
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'ABORT_ERR' }));
      expect(() => child.stdin.emit('error', brokenPipe)).not.toThrow();
    } finally {
      await closed;
    }
    expect(child.stdin.listenerCount('error')).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('releases stream guards when the SDK clears child listeners on abort', async () => {
    const { Codex } = await import('@openai/codex-sdk');
    const controller = new AbortController();
    const thread = new Codex({ codexPathOverride: makeFakeExecutable('codex', 'hang') }).startThread();
    const streams: EventEmitter[] = [];
    const closed: Promise<void>[] = [];
    captureCodexSdkExec(controller.signal, (child) => {
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        if (!stream) throw new Error('Codex fixture must have piped stdio');
        streams.push(stream);
        closed.push(new Promise((resolve) => stream.once('close', resolve)));
      }
      queueMicrotask(() => controller.abort());
    });

    await expect(thread.run('x'.repeat(1024 * 1024), { signal: controller.signal }))
      .rejects.toMatchObject({ code: 'ABORT_ERR' });
    await Promise.all(closed);
    expect(streams.map((stream) => stream.listenerCount('error'))).toEqual([0, 0, 0]);
  });

  it.skipIf(process.platform === 'win32')('handles a real EPIPE and terminates a stuck Codex child', async () => {
    const child = childProcessModule.spawn(makeFakeExecutable('codex', 'hang'), [], spawnOptions());
    const stdin = child.stdin;
    expect(stdin).not.toBeNull();
    if (!stdin) {
      throw new Error('Codex fixture must have a stdin pipe');
    }

    const epipe = new Promise<Error>((resolve) => {
      stdin.once('error', resolve);
    });
    stdin.write('x'.repeat(1024 * 1024));
    stdin.end();

    await expect(epipe).resolves.toMatchObject({ code: 'EPIPE' });
    const result = await waitForClose(child);

    expect(result.signal).toBe('SIGTERM');
    expect(stdin.listenerCount('error')).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('protects the actual SDK ESM spawn binding for a renamed Codex executable', async () => {
    const codexPath = makeFakeExecutable('renamed-codex', 'epipe');

    await expect(runCodex(codexPath)).rejects.toThrow(/Codex Exec exited with/);
  });
});
