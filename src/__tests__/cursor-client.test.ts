/**
 * Tests for Cursor Agent CLI client
 */

import { SessionDiscardedBeforeDispatch } from '../shared/types/session-dispatch.js';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockSpawn } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  spawn: mockSpawn,
}));

vi.mock('../infra/config/credentials-file-sync.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/config/credentials-file-sync.js')>(),
  createCredentialFileResolver: () => () => undefined,
}));

vi.mock('../infra/config/global/globalConfigCore.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/config/global/globalConfigCore.js')>(),
  loadGlobalConfig: () => ({}),
}));

import { callCursor, callCursorCustom } from '../infra/cursor/client.js';
import { CursorProvider } from '../infra/providers/cursor.js';
import { formatTaskStateReferenceMarker } from '../shared/task-state-reference.js';
import type { StreamCallback } from '../shared/types/provider.js';
import { runPhase1WithEmptyRecovery } from '../core/workflow/engine/phase1-empty-recovery.js';

type SpawnScenario = {
  stdout?: string | readonly Buffer[];
  stderr?: string | readonly Buffer[];
  code?: number | null;
  signal?: NodeJS.Signals | null;
  error?: Partial<NodeJS.ErrnoException> & { message: string };
};

type MockChildProcess = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
};

const CURSOR_CONFIG_RENAME_ENOENT =
  "Error: ENOENT: no such file or directory, rename '/home/user/.cursor/cli-config.json.tmp' -> '/home/user/.cursor/cli-config.json'";
const CURSOR_CONFIG_NON_RENAME_ENOENT =
  "Error: ENOENT: no such file or directory, open '/home/user/.cursor/cli-config.json.tmp'";
const CURSOR_CONFIG_RENAME_ENOENT_ATTEMPTS = 9;

function createMockChildProcess(): MockChildProcess {
  const child = new EventEmitter() as MockChildProcess;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => true);
  return child;
}

function mockSpawnWithScenarios(scenarios: SpawnScenario[]): void {
  let scenarioIndex = 0;

  mockSpawn.mockImplementation((_cmd: string, _args: string[], _options: object) => {
    const scenario = scenarios[scenarioIndex];
    scenarioIndex += 1;
    if (!scenario) {
      throw new Error(`Missing cursor spawn scenario for attempt ${scenarioIndex}`);
    }

    const child = createMockChildProcess();

    queueMicrotask(() => {
      const stdoutChunks = typeof scenario.stdout === 'string'
        ? [Buffer.from(scenario.stdout, 'utf-8')]
        : scenario.stdout ?? [];
      const stderrChunks = typeof scenario.stderr === 'string'
        ? [Buffer.from(scenario.stderr, 'utf-8')]
        : scenario.stderr ?? [];
      for (let index = 0; index < Math.max(stdoutChunks.length, stderrChunks.length); index += 1) {
        if (stdoutChunks[index] !== undefined) child.stdout.emit('data', stdoutChunks[index]);
        if (stderrChunks[index] !== undefined) child.stderr.emit('data', stderrChunks[index]);
      }

      if (scenario.error) {
        const error = Object.assign(new Error(scenario.error.message), scenario.error);
        child.emit('error', error);
        return;
      }

      child.emit(
        'close',
        scenario.code === undefined ? 0 : scenario.code,
        scenario.signal === undefined ? null : scenario.signal,
      );
    });

    return child;
  });
}

function mockSpawnWithScenario(scenario: SpawnScenario): void {
  mockSpawnWithScenarios([scenario]);
}

function splitUtf8Occurrences(text: string, character: string, byteOffset: number): Buffer[] {
  const bytes = Buffer.from(text);
  const chunks: Buffer[] = [];
  let start = 0;
  let index = bytes.indexOf(character);
  while (index !== -1) {
    const end = index + byteOffset;
    chunks.push(bytes.subarray(start, end));
    start = end;
    index = bytes.indexOf(character, index + Buffer.byteLength(character));
  }
  chunks.push(bytes.subarray(start));
  return chunks;
}

describe('callCursor', () => {
  const originalEnv = {
    CURSOR_API_KEY: process.env.CURSOR_API_KEY,
    TAKT_OBSERVABILITY: process.env.TAKT_OBSERVABILITY,
    OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CURSOR_API_KEY;
    delete process.env.TAKT_OBSERVABILITY;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllEnvs();

    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('should invoke cursor-agent with required args and map model/session/permission', async () => {
    mockSpawnWithScenario({
      stdout: JSON.stringify({ content: 'done', sessionId: 'sess-new' }),
      code: 0,
    });

    const result = await callCursor('coder', 'implement feature', {
      cwd: '/repo',
      model: 'cursor/gpt-5',
      sessionId: 'sess-prev',
      permissionMode: 'full',
      cursorApiKey: 'cursor-key',
    });

    expect(result.status).toBe('done');
    expect(result.content).toBe('done');
    expect(result.sessionId).toBe('sess-new');

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = mockSpawn.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv; stdio?: unknown }];

    expect(command).toBe('cursor-agent');
    expect(args).toEqual([
      '-p',
      '--trust',
      '--output-format',
      'stream-json',
      '--workspace',
      '/repo',
      '--model',
      'cursor/gpt-5',
      '--resume',
      'sess-prev',
      '--force',
      '--',
      'implement feature',
    ]);
    expect(options.env?.CURSOR_API_KEY).toBe('cursor-key');
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
  });

  it.each([undefined, 'sess-prev'])('uses Ask mode for readonly with session %s', async (sessionId) => {
    mockSpawnWithScenario({ stdout: JSON.stringify({ content: 'verification passed', sessionId: 'sess-new' }) });

    const result = await callCursor('assistant', 'interpret verification', {
      cwd: '/repo', model: 'cursor/gpt-5', sessionId, permissionMode: 'readonly',
    });

    expect(result).toMatchObject({ status: 'done', content: 'verification passed', sessionId: 'sess-new' });
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).toContain('--mode=ask');
    expect(args).not.toContain('--force');
    expect(args).toContain('cursor/gpt-5');
    if (sessionId !== undefined) expect(args).toContain('--resume');
    else expect(args).not.toContain('--resume');
  });

  it('should pass prompt after end-of-options marker', async () => {
    mockSpawnWithScenario({
      stdout: JSON.stringify({ content: 'done' }),
      code: 0,
    });

    const result = await callCursor('coder', '--workspace=/', {
      cwd: '/repo',
    });

    expect(result.status).toBe('done');

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).toContain('--');
    expect(args.at(-2)).toBe('--');
    expect(args.at(-1)).toBe('--workspace=/');
  });

  it('should not inject CURSOR_API_KEY when cursorApiKey is undefined', async () => {
    mockSpawnWithScenario({
      stdout: JSON.stringify({ content: 'done' }),
      code: 0,
    });

    const result = await callCursor('coder', 'implement feature', {
      cwd: '/repo',
      permissionMode: 'edit',
    });

    expect(result.status).toBe('done');

    const [, args, options] = mockSpawn.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv }];
    expect(args).not.toContain('--force');
    expect(options.env).not.toBe(process.env);
    expect(options.env?.CURSOR_API_KEY).toBeUndefined();
  });

  it.each([
    ['normal', false, undefined, false],
    ['custom', true, '/prepared-root', false],
    ['failure', false, undefined, true],
    ['abort', false, undefined, true],
  ] as const)('forwards owned MCP environment and disposes it after %s execution', async (_label, custom, configRoot, failure) => {
    mockSpawnWithScenario(failure ? { code: 2, stderr: 'failed' } : { stdout: JSON.stringify({ content: 'done' }) });
    const dispose = vi.fn(async () => {});
    const controller = new AbortController();
    if (_label === 'abort') controller.abort();
    const options = { cwd: '/repo', childProcessEnv: { CURSOR_DATA_DIR: '/original-data', OTEL_EXPORTER_OTLP_ENDPOINT: 'https://snapshot.example.test' },
      abortSignal: controller.signal,
      preparedMcp: { configRoot, env: { CURSOR_DATA_DIR: '/owned-data' }, dispose } };
    const result = custom ? await callCursorCustom('custom', 'prompt', 'system', options) : await callCursor('coder', 'prompt', options);
    expect(result.status).toBe(failure ? 'error' : 'done');
    const [, args, spawned] = mockSpawn.mock.calls[0] as [string, string[], { cwd: string; env: NodeJS.ProcessEnv }];
    expect(args[args.indexOf('--workspace') + 1]).toBe(configRoot ?? '/repo');
    expect(spawned.cwd).toBe('/repo');
    expect(spawned.env).toMatchObject({ CURSOR_DATA_DIR: '/owned-data', OTEL_EXPORTER_OTLP_ENDPOINT: 'https://snapshot.example.test' });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('preserves ambient OTEL env when childProcessEnv is undefined', async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://ambient-collector.example.test';
    mockSpawnWithScenario({
      stdout: JSON.stringify({ content: 'done' }),
      code: 0,
    });

    const result = await callCursor('coder', 'implement feature', {
      cwd: '/repo',
      permissionMode: 'edit',
    });

    expect(result.status).toBe('done');

    const [, , options] = mockSpawn.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv }];
    expect(options.env?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://ambient-collector.example.test');
  });

  it('passes only run-local observability snapshot to cursor child env', async () => {
    process.env.TAKT_OBSERVABILITY = '{"enabled":false}';
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://ambient-user:pass@collector.example.test';
    mockSpawnWithScenario({
      stdout: JSON.stringify({ content: 'done' }),
      code: 0,
    });

    const result = await callCursor('coder', 'implement feature', {
      cwd: '/repo',
      childProcessEnv: {
        TAKT_OBSERVABILITY: '{"enabled":true}',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://snapshot-collector.example.test',
      },
    });

    expect(result.status).toBe('done');

    const [, , options] = mockSpawn.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv }];
    expect(options.env?.TAKT_OBSERVABILITY).toBe('{"enabled":true}');
    expect(options.env?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://snapshot-collector.example.test');
  });

  it('should return structured error when cursor-agent binary is not found', async () => {
    mockSpawnWithScenario({
      error: { code: 'ENOENT', message: 'spawn cursor-agent ENOENT' },
    });

    const result = await callCursor('coder', 'implement feature', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('cursor-agent binary not found');
    expect(result.failureCategory).toBeUndefined();
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('should classify authentication errors', async () => {
    mockSpawnWithScenario({
      code: 1,
      stderr: 'Authentication required. Please login.',
    });

    const result = await callCursor('coder', 'implement feature', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('cursor-agent login');
    expect(result.content).toContain('TAKT_CURSOR_API_KEY');
    expect(result.failureCategory).toBeUndefined();
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('should classify non-zero exits', async () => {
    mockSpawnWithScenario({
      code: 2,
      stderr: 'unexpected failure',
    });

    const result = await callCursor('coder', 'implement feature', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('code 2');
    expect(result.content).toContain('unexpected failure');
    expect(result.failureCategory).toBeUndefined();
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it.each([0, 392])('redacts a registered credential from unclassified exit diagnostics at offset %i', async (offset) => {
    const cursorApiKey = 'fixture-cursor-value-abcdef';
    const diagnostic = 'unexpected failure: ';
    const prefix = offset === 0 ? diagnostic : diagnostic.padEnd(offset, '.');
    const onStream = vi.fn<StreamCallback>();
    mockSpawnWithScenario({ code: 2, stderr: `${prefix}${cursorApiKey}` });

    const result = await callCursor('coder', 'implement feature', { cwd: '/repo', cursorApiKey, onStream });

    expect(result.status).toBe('error');
    expect(result.failureCategory).toBeUndefined();
    const event = onStream.mock.calls.map(([value]) => value).find((value) => value.type === 'result');
    expect(event?.data.success).toBe(false);
    for (const detail of [result.content, event?.data.error]) {
      expect(detail).toContain('unexpected failure');
      expect.soft(detail).not.toContain(cursorApiKey.slice(0, 8));
    }
  });

  it.each([
    { systemPrompt: undefined, offset: 0 },
    { systemPrompt: undefined, offset: 392 },
    { systemPrompt: 'Custom instructions', offset: 0 },
    { systemPrompt: 'Custom instructions', offset: 392 },
  ])('redacts the inherited credential with system prompt $systemPrompt at offset $offset', async ({ systemPrompt, offset }) => {
    vi.stubEnv('TAKT_CURSOR_API_KEY', undefined);
    vi.stubEnv('TAKT_CURSOR_CLI_PATH', undefined);
    const cursorApiKey = 'fixture-cursor-value-abcdef';
    const stderr = 'unexpected failure: '.padEnd(offset, '.') + cursorApiKey;
    const agent = new CursorProvider().setup({ name: 'coder', systemPrompt });
    const redactedDiagnostics: Array<Array<string | undefined>> = [];

    for (const source of ['option', 'environment'] as const) {
      vi.stubEnv('CURSOR_API_KEY', source === 'environment' ? cursorApiKey : undefined);
      const onStream = vi.fn<StreamCallback>();
      mockSpawnWithScenario({ code: 2, stderr });

      const result = await agent.call('implement feature', {
        cwd: '/repo',
        cursorApiKey: source === 'option' ? cursorApiKey : undefined,
        onStream,
      });

      expect(mockSpawn.mock.lastCall?.[2]?.env?.CURSOR_API_KEY === cursorApiKey).toBe(true);
      expect(result.status).toBe('error');
      expect(result.failureCategory).toBeUndefined();
      const event = onStream.mock.calls.map(([value]) => value).find((value) => value.type === 'result');
      expect(event?.data.success).toBe(false);
      const details = [result.content, event?.data.error];
      for (const detail of details) {
        expect(detail).toContain('exited with code 2: unexpected failure');
        expect.soft(detail?.includes(cursorApiKey.slice(0, 8))).toBe(false);
      }
      redactedDiagnostics.push(details);
    }
    expect(redactedDiagnostics[1]?.every((detail, index) => detail === redactedDiagnostics[0]?.[index])).toBe(true);
  });

  it.each([
    { code: 2, output: (key: string) => `unexpected failure: ${key}`, diagnostic: 'exited with code 2: unexpected failure' },
    { code: 0, output: (key: string) => `invalid JSON: ${key}`, diagnostic: 'Failed to parse cursor-agent JSON output' },
    { code: 0, output: (key: string) => JSON.stringify({ type: 'unknown', key }), diagnostic: 'Failed to extract assistant content' },
  ])('redacts the inherited credential in stdout diagnostics ($diagnostic)', async ({ code, output, diagnostic }) => {
    const cursorApiKey = 'fixture-cursor-value-abcdef';
    vi.stubEnv('CURSOR_API_KEY', cursorApiKey);
    const onStream = vi.fn<StreamCallback>();
    mockSpawnWithScenario({ code, stdout: output(cursorApiKey) });

    const result = await callCursor('coder', 'implement feature', { cwd: '/repo', onStream });

    expect(result.status).toBe('error');
    const event = onStream.mock.calls.map(([value]) => value).find((value) => value.type === 'result');
    expect(event?.data.success).toBe(false);
    for (const detail of [result.content, event?.data.error]) {
      expect(detail).toContain(diagnostic);
      expect.soft(detail?.includes(cursorApiKey)).toBe(false);
    }
  });

  it.each(['option', 'environment'] as const)('preserves assistant content and text events with a credential from %s', async (source) => {
    const cursorApiKey = 'fixture-cursor-value-abcdef';
    if (source === 'environment') vi.stubEnv('CURSOR_API_KEY', cursorApiKey);
    const content = `Assistant output: ${cursorApiKey}`;
    const onStream = vi.fn<StreamCallback>();
    mockSpawnWithScenario({ stdout: JSON.stringify({ content }) });

    const result = await callCursor('coder', 'implement feature', {
      cwd: '/repo', cursorApiKey: source === 'option' ? cursorApiKey : undefined, onStream,
    });

    expect(result).toMatchObject({ status: 'done', content });
    expect(onStream).toHaveBeenCalledWith({ type: 'text', data: { text: content } });
  });

  it('should distinguish signal termination from a numeric exit code', async () => {
    mockSpawnWithScenario({
      code: null,
      signal: 'SIGTERM',
    });

    const result = await callCursor('coder', 'implement feature', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('signal SIGTERM');
    expect(result.content).not.toContain('code 0');
  });

  it('should report a close event with neither code nor signal', async () => {
    mockSpawnWithScenario({
      code: null,
      signal: null,
    });

    const result = await callCursor('coder', 'implement feature', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('no exit code or signal');
    expect(result.content).not.toContain('unknown');
  });

  it('should retry cli-config rename ENOENT and return successful retry result', async () => {
    vi.useFakeTimers();
    const onActivity = vi.fn();
    mockSpawnWithScenarios([
      {
        code: 1,
        stderr: `${'x'.repeat(450)}${CURSOR_CONFIG_RENAME_ENOENT}`,
      },
      {
        stdout: JSON.stringify({ content: 'retry succeeded', sessionId: 'sess-after-retry' }),
        code: 0,
      },
    ]);

    const resultPromise = callCursor('coding-review', 'review changes', {
      cwd: '/repo',
      sessionId: 'sess-before-retry',
      permissionMode: 'readonly',
      onActivity,
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(mockSpawn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    const result = await resultPromise;

    expect(mockSpawn).toHaveBeenCalledTimes(2);
    for (const [, args] of mockSpawn.mock.calls) {
      expect(args).toContain('--mode=ask');
      expect(args).not.toContain('--force');
    }
    expect(result.status).toBe('done');
    expect(result.content).toBe('retry succeeded');
    expect(result.sessionId).toBe('sess-after-retry');
    expect(onActivity).toHaveBeenCalledTimes(2);
    expect(onActivity).toHaveBeenNthCalledWith(2, { kind: 'attempt_started' });
    expect(onActivity.mock.invocationCallOrder[1]).toBeLessThan(
      mockSpawn.mock.invocationCallOrder[1]!,
    );
  });

  it('keeps the previous failure when discarded during the retry delay', async () => {
    vi.useFakeTimers();
    let discarded = false;
    const sessionId = 'cursor-old';
    const markDispatched = vi.fn();
    mockSpawnWithScenarios([{ code: 1, stderr: CURSOR_CONFIG_RENAME_ENOENT }]);
    const pending = callCursor('reviewer', 'prompt', {
      cwd: '/repo', sessionId,
      sessionDispatchGuard: {
        validate(id) { if (discarded && id === sessionId) throw new SessionDiscardedBeforeDispatch(id); },
        markDispatched,
      },
    });
    await vi.advanceTimersByTimeAsync(999);
    discarded = true;
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ status: 'error', sessionId, failureCategory: 'provider_error' });
    expect(mockSpawn).toHaveBeenCalledOnce();
    expect(mockSpawn.mock.calls[0]?.[1]).toEqual(expect.arrayContaining(['--resume', sessionId]));
    expect(markDispatched).toHaveBeenCalledOnce();
  });

  it('redacts diagnostics with the key sent to the retried process', async () => {
    vi.useFakeTimers();
    const firstKey = 'fixture-initial-cursor-value';
    const retryKey = 'fixture-retry-cursor-value';
    vi.stubEnv('CURSOR_API_KEY', firstKey);
    const onStream = vi.fn<StreamCallback>();
    mockSpawnWithScenarios([
      { code: 1, stderr: CURSOR_CONFIG_RENAME_ENOENT },
      { code: 2, stderr: `unexpected failure: ${retryKey}` },
    ]);

    const resultPromise = callCursor('coder', 'implement feature', { cwd: '/repo', onStream });
    await vi.advanceTimersByTimeAsync(999);
    expect(mockSpawn).toHaveBeenCalledOnce();
    vi.stubEnv('CURSOR_API_KEY', retryKey);

    await vi.advanceTimersByTimeAsync(1);
    const result = await resultPromise;

    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(mockSpawn.mock.calls[0]?.[2]?.env?.CURSOR_API_KEY === firstKey).toBe(true);
    expect(mockSpawn.mock.calls[1]?.[2]?.env?.CURSOR_API_KEY === retryKey).toBe(true);
    expect(result.status).toBe('error');
    const event = onStream.mock.calls.map(([value]) => value).find((value) => value.type === 'result');
    expect(event?.data.success).toBe(false);
    for (const detail of [result.content, event?.data.error]) {
      expect(detail).toContain('exited with code 2: unexpected failure');
      expect.soft(detail?.includes(retryKey)).toBe(false);
    }
  });

  it('should stop cli-config rename ENOENT retry when aborted during retry delay', async () => {
    vi.useFakeTimers();
    const abortController = new AbortController();
    const onStream = vi.fn();
    mockSpawnWithScenarios([
      {
        code: 1,
        stderr: CURSOR_CONFIG_RENAME_ENOENT,
      },
      {
        stdout: JSON.stringify({ content: 'should not run' }),
        code: 0,
      },
    ]);

    const resultPromise = callCursor('coding-review', 'review changes', {
      cwd: '/repo',
      sessionId: 'sess-aborted-retry',
      abortSignal: abortController.signal,
      onStream,
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(mockSpawn).toHaveBeenCalledTimes(1);

    abortController.abort();
    const result = await resultPromise;

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('error');
    expect(result.content).toBe('Cursor execution aborted');
    expect(result.failureCategory).toBeUndefined();
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: {
        result: '',
        success: false,
        error: 'Cursor execution aborted',
        sessionId: 'sess-aborted-retry',
      },
    });
  });

  it('should not retry cli-config ENOENT when it is not a rename failure', async () => {
    vi.useFakeTimers();
    mockSpawnWithScenario({
      code: 1,
      stderr: CURSOR_CONFIG_NON_RENAME_ENOENT,
    });

    const result = await callCursor('coding-review', 'review changes', { cwd: '/repo' });

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBeUndefined();
    expect(result.content).toContain('code 1');
    expect(result.content).toContain('cli-config.json.tmp');
  });

  it('should return provider_error when cli-config rename ENOENT retry attempts are exhausted', async () => {
    vi.useFakeTimers();
    const onStream = vi.fn();
    mockSpawnWithScenarios(Array.from({ length: CURSOR_CONFIG_RENAME_ENOENT_ATTEMPTS }, () => ({
      code: 1,
      stderr: CURSOR_CONFIG_RENAME_ENOENT,
    })));

    const resultPromise = callCursor('coding-review', 'review changes', {
      cwd: '/repo',
      sessionId: 'sess-retry-exhausted',
      onStream,
    });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(mockSpawn).toHaveBeenCalledTimes(CURSOR_CONFIG_RENAME_ENOENT_ATTEMPTS);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBe('provider_error');
    expect(result.content).toContain('code 1');
    expect(result.content).toContain('cli-config.json.tmp');
    expect(result.content).toContain('cli-config.json');
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({
        success: false,
        error: expect.stringContaining('cli-config.json.tmp'),
        failureCategory: 'provider_error',
      }),
    });
  });

  it('should return parse error when stdout is not valid JSON', async () => {
    const onStream = vi.fn();
    mockSpawnWithScenario({
      stdout: 'not-json',
      code: 0,
    });

    const result = await callCursor('coder', 'implement feature', {
      cwd: '/repo',
      sessionId: 'sess-parse-error',
      onStream,
    });

    expect(result.status).toBe('error');
    expect(result.content).toContain('Failed to parse cursor-agent JSON output');
    expect(result.sessionId).toBe('sess-parse-error');
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: {
        result: '',
        success: false,
        error: expect.stringContaining('Failed to parse cursor-agent JSON output'),
        sessionId: 'sess-parse-error',
      },
    });
  });

  it.each(['system', 'init', 'error'])('ignores content in an unknown typed %s event after the final result', async (type) => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'result', result: 'assistant answer' }),
        JSON.stringify({ type, content: 'unrelated diagnostic' }),
      ].join('\n'),
    });

    const result = await callCursor('coder', 'inspect task', { cwd: '/repo' });

    expect(result).toMatchObject({ status: 'done', content: 'assistant answer' });
  });

  it('keeps assistant content and tool events when JSONL includes banner lines', async () => {
    const onStream = vi.fn();
    mockSpawnWithScenario({
      stdout: [
        'Cursor agent starting...',
        JSON.stringify({ type: 'tool_call', subtype: 'started', call_id: 'tool-1',
          tool_call: { mcpToolCall: { args: { name: 'takt_get_run', args: { runSlug: 'selected-run' } } } } }),
        'Warning: optional integration unavailable',
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'answer' }] } }),
      ].join('\n'),
    });

    const result = await callCursor('coder', 'inspect task', { cwd: '/repo', onStream });

    expect(result).toMatchObject({ status: 'done', content: 'answer' });
    expect(onStream).toHaveBeenCalledWith({ type: 'tool_use', data: {
      id: 'tool-1', tool: 'takt_get_run', input: { runSlug: 'selected-run' },
    } });
  });

  // cursor-agent's stream-json `result` is the concatenation of every text delta of the turn.
  it.each([
    { label: 'the concatenated result event', result: 'Progress note: checked input.ts.Final answer' },
    { label: 'no result event', result: undefined },
  ])('returns only the text after the last tool call as content and streams the earlier text with $label', async ({ result: terminal }) => {
    const onStream = vi.fn();
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Progress note: checked input.ts.' }] } }),
        JSON.stringify({ type: 'tool_call', subtype: 'started', call_id: 'tool-1',
          tool_call: { mcpToolCall: { args: { name: 'read_file', args: { path: 'retry.ts' } } } } }),
        JSON.stringify({ type: 'tool_call', subtype: 'completed', call_id: 'tool-1',
          tool_call: { mcpToolCall: { args: { name: 'read_file' }, result: { success: { content: 'retry source' } } } } }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Final answer' }] } }),
        ...(terminal === undefined ? [] : [JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: terminal })]),
      ].join('\n'),
    });

    const result = await callCursor('coder', 'inspect task', { cwd: '/repo', onStream });

    expect(result).toMatchObject({ status: 'done', content: 'Final answer' });
    const streamed = onStream.mock.calls.map(([event]) => event as { type: string; data: Record<string, unknown> });
    expect(streamed.map((event) => event.type)).toEqual(['text', 'tool_use', 'tool_result', 'text', 'result']);
    expect(streamed.filter((event) => event.type === 'text').map((event) => event.data.text))
      .toEqual(['Progress note: checked input.ts.', 'Final answer']);
    expect(streamed.at(-1)?.data).toMatchObject({ result: 'Final answer', success: true });
  });

  it.each([
    { label: 'the concatenated result event', result: 'Progress note: editing retry.ts.' },
    { label: 'no result event', result: undefined },
  ])('returns an empty successful answer with the new session ID when the turn ends with a tool call and $label', async ({ result: terminal }) => {
    const onStream = vi.fn();
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-new' }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Progress note: editing retry.ts.' }] } }),
        JSON.stringify({ type: 'tool_call', subtype: 'started', call_id: 'tool-1',
          tool_call: { mcpToolCall: { args: { name: 'write_file', args: { path: 'retry.ts' } } } } }),
        JSON.stringify({ type: 'tool_call', subtype: 'completed', call_id: 'tool-1',
          tool_call: { mcpToolCall: { args: { name: 'write_file' }, result: { success: { content: 'written' } } } } }),
        ...(terminal === undefined ? [] : [JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: terminal })]),
      ].join('\n'),
    });

    const result = await callCursor('coder', 'edit retry.ts', { cwd: '/repo', onStream });

    // An empty answer continues the same session; a provider error would repeat the edit in a fresh session.
    expect(result).toMatchObject({ status: 'done', content: '', sessionId: 'sess-new' });
    expect(result.error).toBeUndefined();
    expect(onStream).toHaveBeenCalledWith({ type: 'text', data: { text: 'Progress note: editing retry.ts.' } });
    expect(onStream).toHaveBeenLastCalledWith({ type: 'result', data: { result: '', success: true, sessionId: 'sess-new' } });
  });

  it('continues the same session instead of a fresh retry when Phase 1 ends with a tool call', async () => {
    mockSpawnWithScenarios([
      {
        stdout: [
          JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-new' }),
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Progress note: editing retry.ts.' }] } }),
          JSON.stringify({ type: 'tool_call', subtype: 'started', call_id: 'tool-1',
            tool_call: { mcpToolCall: { args: { name: 'write_file', args: { path: 'retry.ts' } } } } }),
        ].join('\n'),
        code: 0,
      },
      {
        stdout: JSON.stringify({ type: 'assistant', session_id: 'sess-new', message: { content: [{ type: 'text', text: 'Edit complete.' }] } }),
        code: 0,
      },
    ]);

    const recovered = await runPhase1WithEmptyRecovery({
      instruction: 'edit retry.ts',
      initialSessionId: undefined,
      execute: (attempt) => callCursor('coder', attempt.instruction, { cwd: '/repo', sessionId: attempt.sessionId }),
      discardSession: vi.fn(),
    });

    expect(recovered.response).toMatchObject({ status: 'done', content: 'Edit complete.' });
    expect(recovered.finalAttempt).toMatchObject({ reason: 'empty_continuation', sessionId: 'sess-new' });
    const [, continuationArgs] = mockSpawn.mock.calls[1] as [string, string[]];
    expect(continuationArgs).toEqual(expect.arrayContaining(['--resume', 'sess-new']));
  });

  it('preserves the error text of failed Cursor tool results', async () => {
    const onStream = vi.fn();
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({
          type: 'tool_call', subtype: 'completed', call_id: 'failed-lookup',
          tool_call: { mcpToolCall: {
            args: { name: 'takt_get_run', args: { runSlug: 'missing-run' } },
            result: { success: false, error: 'lookup failed' },
          } },
        }),
        JSON.stringify({ type: 'result', result: 'The run could not be found.' }),
      ].join('\n'),
    });

    const result = await callCursor('coder', 'inspect task', { cwd: '/repo', onStream });

    expect(result).toMatchObject({ status: 'done', content: 'The run could not be found.' });
    expect(onStream).toHaveBeenCalledWith({ type: 'tool_result', data: {
      id: 'failed-lookup', content: 'lookup failed', isError: true,
    } });
  });

  it.each([
    { mode: 'standard', systemPrompt: undefined },
    { mode: 'custom', systemPrompt: 'Custom instructions' },
  ])('redacts only failed tool results in a successful $mode invocation', async ({ systemPrompt }) => {
    vi.stubEnv('TAKT_CURSOR_API_KEY', undefined);
    vi.stubEnv('TAKT_CURSOR_CLI_PATH', undefined);
    const cursorApiKey = 'fixture-cursor-value-abcdef';
    const toolContent = `lookup failed: ${cursorApiKey}`;
    const agent = new CursorProvider().setup({ name: 'coder', systemPrompt });
    const stdout = [
      JSON.stringify({
        type: 'tool_call', subtype: 'completed', call_id: 'failed-lookup',
        tool_call: { mcpToolCall: {
          args: { name: 'takt_get_run' },
          result: { success: false, error: toolContent },
        } },
      }),
      JSON.stringify({
        type: 'tool_call', subtype: 'completed', call_id: 'successful-lookup',
        tool_call: { mcpToolCall: {
          args: { name: 'takt_get_run' },
          result: { success: true, content: toolContent },
        } },
      }),
      JSON.stringify({ type: 'result', result: 'Lookup complete.' }),
    ].join('\n');

    for (const source of ['option', 'environment'] as const) {
      vi.stubEnv('CURSOR_API_KEY', source === 'environment' ? cursorApiKey : undefined);
      const onStream = vi.fn<StreamCallback>();
      mockSpawnWithScenario({ code: 0, stdout });

      const result = await agent.call('inspect task', {
        cwd: '/repo',
        cursorApiKey: source === 'option' ? cursorApiKey : undefined,
        onStream,
      });

      expect(mockSpawn.mock.lastCall?.[2]?.env?.CURSOR_API_KEY === cursorApiKey).toBe(true);
      expect(result).toMatchObject({ status: 'done', content: 'Lookup complete.' });
      expect(onStream.mock.calls.map(([event]) => event), source).toEqual([
        { type: 'tool_result', data: { id: 'failed-lookup', content: 'lookup failed: [REDACTED]', isError: true } },
        { type: 'tool_result', data: { id: 'successful-lookup', content: toolContent, isError: false } },
        { type: 'text', data: { text: 'Lookup complete.' } },
        { type: 'result', data: { result: 'Lookup complete.', success: true, sessionId: '' } },
      ]);
    }
  });

  it.each([
    { label: 'success object', payload: (content: string) => ({ success: { content } }), isError: false },
    { label: 'success string', payload: (content: string) => ({ success: content }), isError: false },
    { label: 'success array', payload: (content: string) => ({ success: [{ type: 'text', text: content }] }), isError: false },
    { label: 'true with content', payload: (content: string) => ({ success: true, content }), isError: false },
    { label: 'true with output', payload: (output: string) => ({ success: true, output }), isError: false },
    { label: 'true with result', payload: (content: string) => ({ success: true, result: { content } }), isError: false },
    { label: 'unwrapped content', payload: (content: string) => ({ content }), isError: false },
    { label: 'unwrapped string', payload: (content: string) => content, isError: false },
    { label: 'false with error', payload: (error: string) => ({ success: false, error }), isError: true },
    { label: 'false with structured error', payload: (content: string) => ({ success: false, error: { content } }), isError: true },
    { label: 'error without success', payload: (error: string) => ({ error }), isError: true },
    { label: 'explicit error flag', payload: (content: string) => ({ isError: true, content }), isError: true },
  ])('forwards Cursor MCP payload and error status from $label', async ({ payload, isError }) => {
    const marker = formatTaskStateReferenceMarker('run-from-cursor');
    const onStream = vi.fn();
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({
          type: 'tool_call',
          subtype: 'started',
          call_id: 'cursor-tool-1',
          tool_call: {
            mcpToolCall: {
              args: { name: 'takt_get_run', args: { runSlug: 'run-from-cursor' } },
            },
          },
          session_id: 'cursor-session',
        }),
        JSON.stringify({
          type: 'tool_call',
          subtype: 'completed',
          call_id: 'cursor-tool-1',
          tool_call: {
            mcpToolCall: {
              args: { name: 'takt_get_run', args: { runSlug: 'run-from-cursor' } },
              result: payload(`run details\n${marker}`),
            },
          },
          session_id: 'cursor-session',
        }),
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: 'answer',
          session_id: 'cursor-session',
        }),
      ].join('\n'),
      code: 0,
    });

    const result = await callCursor('coder', 'inspect task', { cwd: '/repo', onStream });

    expect(result).toMatchObject({ status: 'done', content: 'answer', sessionId: 'cursor-session' });
    expect(onStream).toHaveBeenCalledWith({
      type: 'tool_use',
      data: {
        id: 'cursor-tool-1',
        tool: 'takt_get_run',
        input: { runSlug: 'run-from-cursor' },
      },
    });
    expect(onStream).toHaveBeenCalledWith({
      type: 'tool_result',
      data: {
        id: 'cursor-tool-1',
        content: `run details\n${marker}`,
        isError,
      },
    });
  });

  it.each([
    { character: 'é', byteOffset: 1 },
    { character: '界', byteOffset: 1 },
    { character: '界', byteOffset: 2 },
    { character: '𠮷', byteOffset: 1 },
    { character: '𠮷', byteOffset: 2 },
    { character: '𠮷', byteOffset: 3 },
  ])('preserves UTF-8 $character split at byte $byteOffset in interleaved streams', async ({ character, byteOffset }) => {
    const onStream = vi.fn();
    const stdout = [
      JSON.stringify({ type: 'tool_call', subtype: 'started', call_id: 'utf8-tool',
        tool_call: { mcpToolCall: { args: { name: 'read_file', args: { path: `${character}.md` } } } } }),
      JSON.stringify({ type: 'tool_call', subtype: 'completed', call_id: 'utf8-tool',
        tool_call: { mcpToolCall: { args: { name: 'read_file' }, result: { success: { content: `file ${character}` } } } } }),
      JSON.stringify({ type: 'result', result: `answer ${character}`, session_id: 'utf8-session' }),
    ].join('\n');
    mockSpawnWithScenario({
      stdout: splitUtf8Occurrences(stdout, character, byteOffset),
      stderr: splitUtf8Occurrences(`diagnostic ${character}`, character, byteOffset),
    });

    const result = await callCursor('coder', 'inspect task', { cwd: '/repo', onStream });

    expect(result).toMatchObject({ status: 'done', content: `answer ${character}`, sessionId: 'utf8-session' });
    expect(onStream).toHaveBeenCalledWith({ type: 'tool_use', data: {
      id: 'utf8-tool', tool: 'read_file', input: { path: `${character}.md` },
    } });
    expect(onStream).toHaveBeenCalledWith({ type: 'tool_result', data: {
      id: 'utf8-tool', content: `file ${character}`, isError: false,
    } });
  });

  it.each(['stdout', 'stderr'] as const)('preserves split UTF-8 %s diagnostics on a non-zero exit', async (stream) => {
    const diagnostic = '失敗 café 𠮷';
    const bytes = Buffer.from(diagnostic);
    mockSpawnWithScenario({
      [stream]: Array.from(bytes, (_byte, index) => bytes.subarray(index, index + 1)),
      code: 2,
    });

    const result = await callCursor('coder', 'inspect task', { cwd: '/repo' });

    expect(result).toMatchObject({ status: 'error', content: `Cursor Agent CLI exited with code 2: ${diagnostic}` });
  });

  it.each(['stdout', 'stderr'] as const)('flushes an incomplete UTF-8 tail in %s before reporting an exit error', async (stream) => {
    mockSpawnWithScenario({
      [stream]: [Buffer.from('diagnostic '), Buffer.from('𠮷').subarray(0, 2)],
      code: 2,
    });

    const result = await callCursor('coder', 'inspect task', { cwd: '/repo' });

    expect(result).toMatchObject({ status: 'error', content: 'Cursor Agent CLI exited with code 2: diagnostic �' });
  });

  it.each([
    { stream: 'stdout', extraBytes: 0 },
    { stream: 'stderr', extraBytes: 0 },
    { stream: 'stdout', extraBytes: 1 },
    { stream: 'stderr', extraBytes: 1 },
  ])('enforces the raw byte limit for $stream with $extraBytes excess bytes across UTF-8 chunks', async ({ stream, extraBytes }) => {
    const prefix = Buffer.from('{"content":"é');
    const suffix = Buffer.from('"}');
    const padding = Buffer.alloc(10 * 1024 * 1024 - prefix.length - suffix.length + extraBytes, 'a');
    const chunks = [
      prefix.subarray(0, prefix.length - 1),
      Buffer.concat([prefix.subarray(prefix.length - 1), padding, suffix]),
    ];
    mockSpawnWithScenario({ stdout: '{"content":"done"}', [stream]: chunks });

    const result = await callCursor('coder', 'inspect task', { cwd: '/repo' });

    expect(result.status).toBe(extraBytes === 0 ? 'done' : 'error');
    if (extraBytes > 0) {
      expect(result.content).toBe('Cursor Agent CLI output exceeded buffer limit');
    }
  });
});
