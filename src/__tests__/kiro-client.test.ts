import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockSpawn, debugSpy } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  debugSpy: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  spawn: mockSpawn,
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    realpathSync: Object.assign(vi.fn(fs.realpathSync), { native: (cwd: string) => cwd }),
  };
});

vi.mock('../infra/kiro/sessionList.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/kiro/sessionList.js')>(),
  requireKiroSessionInWorkspace: vi.fn(async (options: { cwd: string }) => options.cwd),
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: vi.fn(() => ({
    debug: debugSpy,
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
    enter: vi.fn(),
    exit: vi.fn(),
  })),
}));

import { callKiro } from '../infra/kiro/client.js';
import { execKiro } from '../infra/kiro/process.js';
import { formatTaskStateReferenceMarker } from '../shared/task-state-reference.js';
import { withExecutionEnvironment } from '../shared/utils/execution-env.js';
import { requireKiroSessionInWorkspace } from '../infra/kiro/sessionList.js';
import { runAgent } from '../agents/runner.js';
import { runPhase1WithEmptyRecovery } from '../core/workflow/engine/phase1-empty-recovery.js';

beforeEach(() => {
  vi.stubEnv('TAKT_KIRO_TRUSTED_WORKSPACES', JSON.stringify(['/repo']));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

type SpawnScenario = {
  stdout?: string;
  stderr?: string;
  stdinError?: Partial<NodeJS.ErrnoException> & { message: string };
  code?: number | null;
  signal?: NodeJS.Signals | null;
  error?: Partial<NodeJS.ErrnoException> & { message: string };
};

type MockChildProcess = EventEmitter & {
  stdin: EventEmitter & {
    write: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  };
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
};

const restoredEnvKeys = [
  'ALL_PROXY',
  'GITHUB_TOKEN',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'KIRO_API_KEY',
  'KIRO_HOME',
  'NODE_EXTRA_CA_CERTS',
  'NO_PROXY',
  'TAKT_OPENAI_API_KEY',
  'SERVICE_SECRET',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  'TAKT_OBSERVABILITY',
  'TAKT_OBSERVABILITY_ENABLED',
  'TAKT_OBSERVABILITY_MONITOR',
  'TAKT_OBSERVABILITY_SESSION_LOG_EXPORTER',
  'TAKT_OBSERVABILITY_USAGE_EVENTS_PHASE',
  'all_proxy',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const;

const kiroNetworkEnvCases: Array<[typeof restoredEnvKeys[number], string]> = [
  ['ALL_PROXY', 'http://all-proxy.example'],
  ['HTTP_PROXY', 'http://http-proxy.example'],
  ['HTTPS_PROXY', 'http://https-proxy.example'],
  ['NO_PROXY', 'localhost,127.0.0.1'],
  ['NODE_EXTRA_CA_CERTS', '/certs/node-extra.pem'],
  ['SSL_CERT_DIR', '/certs/dir'],
  ['SSL_CERT_FILE', '/certs/file.pem'],
  ['all_proxy', 'http://lower-all-proxy.example'],
  ['http_proxy', 'http://lower-http-proxy.example'],
  ['https_proxy', 'http://lower-https-proxy.example'],
  ['no_proxy', 'localhost,.internal'],
];

const kiroObservabilityEnvCases: Array<[typeof restoredEnvKeys[number], string]> = [
  ['TAKT_OBSERVABILITY', '{"enabled":true,"monitor":true,"session_log_exporter":true,"usage_events_phase":true}'],
  ['TAKT_OBSERVABILITY_ENABLED', 'true'],
  ['TAKT_OBSERVABILITY_MONITOR', 'true'],
  ['TAKT_OBSERVABILITY_SESSION_LOG_EXPORTER', 'true'],
  ['TAKT_OBSERVABILITY_USAGE_EVENTS_PHASE', 'true'],
  ['OTEL_EXPORTER_OTLP_ENDPOINT', 'http://otel.example:4318'],
  ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'http://otel.example:4318/v1/traces'],
  ['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', 'http://otel.example:4318/v1/metrics'],
];

const originalEnvValues = new Map(
  restoredEnvKeys.map((key) => [key, process.env[key]]),
);

function restoreEnv(): void {
  for (const [key, value] of originalEnvValues) {
    if (value !== undefined) {
      process.env[key] = value;
    } else {
      delete process.env[key];
    }
  }
}

function createMockChildProcess(): MockChildProcess {
  const child = new EventEmitter() as MockChildProcess;
  child.stdin = new EventEmitter() as EventEmitter & {
    write: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  };
  child.stdin.write = vi.fn();
  child.stdin.end = vi.fn();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => true);
  return child;
}

function splitAtFirstByteOfUtf8Character(text: string, character: string): [Buffer, Buffer] {
  const bytes = Buffer.from(text, 'utf8');
  const characterBytes = Buffer.from(character, 'utf8');
  const index = bytes.indexOf(characterBytes);
  if (index < 0) {
    throw new Error(`test fixture does not contain ${character}`);
  }
  return [bytes.subarray(0, index + 1), bytes.subarray(index + 1)];
}

function mockSpawnWithScenario(scenario: SpawnScenario): void {
  mockSpawn.mockImplementation((_cmd: string, _args: string[], _options: object) => {
    const child = createMockChildProcess();
    child.stdin.end.mockImplementation(() => {
      if (scenario.stdinError) {
        child.stdin.emit('error', Object.assign(new Error(scenario.stdinError.message), scenario.stdinError));
      }
    });

    queueMicrotask(() => {
      if (scenario.stdout) {
        child.stdout.emit('data', Buffer.from(scenario.stdout, 'utf-8'));
      }
      if (scenario.stderr) {
        child.stderr.emit('data', Buffer.from(scenario.stderr, 'utf-8'));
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

describe('callKiro', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.KIRO_API_KEY;
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreEnv();
  });

  it.each([
    { candidate: 'sess_old', discard: true, expected: undefined },
    { candidate: 'sess_old', discard: false, expected: 'sess_old' },
    { candidate: 'sess_valid', discard: true, expected: 'sess_valid' },
  ])('checks the Phase 1 candidate after the Kiro list ($candidate, discard: $discard)', async ({ candidate, discard, expected }) => {
    const realList = await vi.importActual<typeof import('../infra/kiro/sessionList.js')>('../infra/kiro/sessionList.js');
    let discarded: string | undefined;
    const onDispatch = vi.fn();
    mockSpawnWithScenario({ stdout: 'Repair complete.' });
    const spawn = mockSpawn.getMockImplementation()!;
    mockSpawnWithScenario({ stdout: JSON.stringify([{ cwd: '/repo', sessions: [{ sessionId: candidate, source: 'v3' }] }]) });
    const spawnList = mockSpawn.getMockImplementation()!;
    mockSpawn.mockImplementation((...args: [string, string[], object]) => {
      if (!args[1].includes('--list-sessions')) return spawn(...args);
      expect(onDispatch).not.toHaveBeenCalled();
      const child = spawnList(...args);
      if (discard) discarded = 'sess_old';
      return child;
    });
    vi.mocked(requireKiroSessionInWorkspace).mockImplementationOnce(realList.requireKiroSessionInWorkspace);
    const result = await runPhase1WithEmptyRecovery({
      instruction: 'Repair the existing change.',
      initialSessionId: candidate,
      resolveSessionId: (id) => id === discarded ? undefined : id,
      discardSession: (id) => { discarded = id; },
      execute: (attempt, onStream) => runAgent(undefined, attempt.instruction, {
        cwd: '/repo', resolvedProvider: 'kiro', executionPhase: 1, sessionId: attempt.sessionId,
        validateSessionForDispatch: attempt.validateSessionForDispatch, onStream, onDispatch,
      }, attempt.recoveryContext),
    });

    expect(mockSpawn).toHaveBeenCalledTimes(2);
    const args = mockSpawn.mock.calls[1]![1] as string[];
    const index = args.indexOf('--resume-id');
    expect(index < 0 ? undefined : args[index + 1]).toBe(expected);
    const child = mockSpawn.mock.results[1]!.value as MockChildProcess;
    expect(child.stdin.write).toHaveBeenCalledWith(expect.stringContaining('Repair the existing change.'));
    if (expected === undefined) expect(child.stdin.write).toHaveBeenCalledWith(expect.stringContaining('The previous session was discarded.'));
    expect(onDispatch).toHaveBeenCalledOnce();
    expect(result.finalAttempt.sequence).toBe(expected === undefined ? 2 : 1);
    expect(result.response).toMatchObject({ status: 'done', sessionId: expected });
  });

  it('passes the assigned GitHub account to each child without changing parent authentication', async () => {
    vi.stubEnv('GH_TOKEN', 'fixture-kiro-parent');
    vi.stubEnv('GITHUB_TOKEN', 'fixture-kiro-parent-alias');
    try {
      for (const token of ['fixture-kiro-account-a', 'fixture-kiro-account-b']) {
        mockSpawnWithScenario({ stdout: 'done', code: 0 });
        const result = await withExecutionEnvironment({ GH_TOKEN: token, GITHUB_TOKEN: token },
          () => callKiro('manager', 'inspect the repository', { cwd: '/repo' }));
        expect(result.status).toBe('done');
        const env = mockSpawn.mock.calls.at(-1)![2].env as NodeJS.ProcessEnv;
        expect([env.GH_TOKEN, env.GITHUB_TOKEN]).toEqual([token, token]);
        expect(process.env.GH_TOKEN).toBe('fixture-kiro-parent');
        expect(process.env.GITHUB_TOKEN).toBe('fixture-kiro-parent-alias');
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('Given full permission and a session, When called, Then invokes kiro-cli headless with trust-all and resume-id', async () => {
    const onActivity = vi.fn();
    mockSpawnWithScenario({
      stdout: 'Implementation complete.',
      code: 0,
    });

    const result = await callKiro('coder', 'implement feature', {
      cwd: '/repo',
      sessionId: 'sess_prev',
      permissionMode: 'full',
      kiroApiKey: 'kiro-secret',
      onActivity,
    });

    expect(result.status).toBe('done');
    expect(result.content).toBe('Implementation complete.');
    expect(result.sessionId).toBe('sess_prev');
    expect(onActivity).toHaveBeenCalledOnce();

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = mockSpawn.mock.calls[0] as [
      string,
      string[],
      { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: unknown; shell?: boolean },
    ];
    const child = mockSpawn.mock.results[0]?.value as MockChildProcess;

    expect(command).toBe('kiro-cli');
    expect(args).toEqual([
      'chat',
      '--no-interactive',
      '--agent-engine',
      'v3',
      '--output-format',
      'stream-json',
      '--trust-all-tools',
      '--resume-id',
      'sess_prev',
    ]);
    expect(child.stdin.write).toHaveBeenCalledWith('implement feature');
    expect(child.stdin.end).toHaveBeenCalledWith();
    expect(options.cwd).toBe('/repo');
    expect(options.env?.KIRO_API_KEY).toBe('kiro-secret');
    expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe']);
    expect(options.shell).toBeUndefined();
  });

  it('Given edit permission, When called, Then maps to conservative Kiro trust tools', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement feature', {
      cwd: '/repo',
      permissionMode: 'edit',
    });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).toContain('--trust-tools=read_file,list_directory,file_search,grep_search,fs_write,fs_append,str_replace,run_command,execute_pwsh,execute_bash');
    expect(args).not.toContain('--trust-all-tools');
  });

  it('Given readonly permission, When called, Then maps to read-only Kiro trust tools', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'inspect', {
      cwd: '/repo',
      permissionMode: 'readonly',
    });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).toContain('--trust-tools=read_file,list_directory,file_search,grep_search');
    expect(args).not.toContain('--trust-tools=read_file,list_directory,file_search,grep_search,fs_write,fs_append,str_replace,run_command,execute_pwsh,execute_bash');
  });

  it('Given no permission mode, When called, Then does not add Kiro trust flags', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'inspect', { cwd: '/repo' });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).not.toContain('--trust-all-tools');
    expect(args.some((arg) => arg.startsWith('--trust-tools'))).toBe(false);
  });

  it('Given system prompt, When called, Then prepends it to the user prompt', async () => {
    mockSpawnWithScenario({
      stdout: 'reviewed',
      code: 0,
    });

    const systemPrompt = 'custom system prompt';
    const userPrompt = 'custom user prompt';
    await callKiro('reviewer', userPrompt, {
      cwd: '/repo',
      systemPrompt,
    });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const child = mockSpawn.mock.results[0]?.value as MockChildProcess;
    expect(args).not.toContain(`${systemPrompt}\n\n${userPrompt}`);
    expect(child.stdin.write).toHaveBeenCalledWith(`${systemPrompt}\n\n${userPrompt}`);
  });

  it('Given Kiro home, network env, and run-local child process env, When called, Then passes only the Kiro child env allowlist', async () => {
    process.env.GITHUB_TOKEN = 'github-token';
    process.env.TAKT_OPENAI_API_KEY = 'openai-token';
    process.env.SERVICE_SECRET = 'service-secret';
    process.env.KIRO_HOME = '/kiro/home';
    for (const [key, value] of kiroNetworkEnvCases) {
      process.env[key] = value;
    }
    for (const [key, value] of kiroObservabilityEnvCases) {
      process.env[key] = value;
    }
    process.env.TAKT_OBSERVABILITY = '{"enabled":false}';
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    const result = await callKiro('coder', 'implement feature', {
      cwd: '/repo',
      childProcessEnv: {
        TAKT_OBSERVABILITY: '{"enabled":true,"monitor":true,"session_log_exporter":true,"usage_events_phase":true}',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://snapshot-otel.example:4318',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://snapshot-otel.example:4318/v1/traces',
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'https://snapshot-otel.example:4318/v1/metrics',
        SERVICE_SECRET: 'service-secret-from-overlay',
      },
    });

    expect(result.status).toBe('done');

    const [, , options] = mockSpawn.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv }];
    expect(options.env).not.toBe(process.env);
    expect(options.env?.GITHUB_TOKEN).toBeUndefined();
    expect(options.env?.TAKT_OPENAI_API_KEY).toBeUndefined();
    expect(options.env?.SERVICE_SECRET).toBeUndefined();
    expect(options.env?.KIRO_API_KEY).toBeUndefined();
    expect(options.env?.KIRO_HOME).toBe('/kiro/home');
    for (const [key, value] of kiroNetworkEnvCases) {
      expect(options.env?.[key]).toBe(value);
    }
    expect(options.env?.TAKT_OBSERVABILITY).toBe(
      '{"enabled":true,"monitor":true,"session_log_exporter":true,"usage_events_phase":true}',
    );
    expect(options.env?.TAKT_OBSERVABILITY_ENABLED).toBeUndefined();
    expect(options.env?.TAKT_OBSERVABILITY_MONITOR).toBeUndefined();
    expect(options.env?.TAKT_OBSERVABILITY_SESSION_LOG_EXPORTER).toBeUndefined();
    expect(options.env?.TAKT_OBSERVABILITY_USAGE_EVENTS_PHASE).toBeUndefined();
    expect(options.env?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://snapshot-otel.example:4318');
    expect(options.env?.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBe('https://snapshot-otel.example:4318/v1/traces');
    expect(options.env?.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBe('https://snapshot-otel.example:4318/v1/metrics');
  });

  it('Given ambient observability env and no child process env, When called, Then does not inherit ambient observability env', async () => {
    for (const [key, value] of kiroObservabilityEnvCases) {
      process.env[key] = value;
    }
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement feature', { cwd: '/repo' });

    const [, , options] = mockSpawn.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv }];
    for (const [key] of kiroObservabilityEnvCases) {
      expect(options.env?.[key]).toBeUndefined();
    }
  });

  it('Given parent KIRO_API_KEY, When called without a resolved key, Then passes it to Kiro child env', async () => {
    process.env.KIRO_API_KEY = 'parent-kiro-secret';
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement feature', { cwd: '/repo' });

    const [, , options] = mockSpawn.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv }];
    expect(options.env?.KIRO_API_KEY).toBe('parent-kiro-secret');
  });

  it('Given parent and explicit KIRO_API_KEY, When called, Then explicit key wins', async () => {
    process.env.KIRO_API_KEY = 'parent-kiro-secret';
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement feature', {
      cwd: '/repo',
      kiroApiKey: 'explicit-kiro-secret',
    });

    const [, , options] = mockSpawn.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv }];
    expect(options.env?.KIRO_API_KEY).toBe('explicit-kiro-secret');
  });

  it('Given KIRO_API_KEY resolved at config boundary, When called with resolved key, Then passes it to Kiro child env', async () => {
    process.env.GITHUB_TOKEN = 'github-token';
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement feature', {
      cwd: '/repo',
      kiroApiKey: 'inherited-kiro-secret',
    });

    const [, , options] = mockSpawn.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv }];
    expect(options.env?.KIRO_API_KEY).toBe('inherited-kiro-secret');
    expect(options.env?.GITHUB_TOKEN).toBeUndefined();
  });

  it('Given custom CLI path, When called, Then uses it as the executable', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement', {
      cwd: '/repo',
      kiroCliPath: '/custom/bin/kiro-cli',
    });

    const [command] = mockSpawn.mock.calls[0] as [string];
    expect(command).toBe('/custom/bin/kiro-cli');
  });

  it('Given no MCP-related options, When called, Then does not add MCP flags', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement', {
      cwd: '/repo',
      permissionMode: 'full',
    });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args.some((arg) => arg.includes('mcp'))).toBe(false);
  });

  it('Given a model option, When called, Then adds --model with the given value', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement', {
      cwd: '/repo',
      model: 'some-model',
    });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const modelFlagIndex = args.indexOf('--model');
    expect(modelFlagIndex).toBeGreaterThanOrEqual(0);
    expect(args[modelFlagIndex + 1]).toBe('some-model');
  });

  it('Given no model option, When called, Then does not add a --model flag', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement', {
      cwd: '/repo',
      permissionMode: 'full',
    });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).not.toContain('--model');
  });

  it('Given an effort option, When called, Then adds --effort with the given value', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement', {
      cwd: '/repo',
      effort: 'medium',
    });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const effortFlagIndex = args.indexOf('--effort');
    expect(effortFlagIndex).toBeGreaterThanOrEqual(0);
    expect(args[effortFlagIndex + 1]).toBe('medium');
  });

  it('Given no effort option, When called, Then does not add an --effort flag', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement', {
      cwd: '/repo',
      permissionMode: 'full',
    });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).not.toContain('--effort');
  });

  it('Given prompt starts with a Markdown list marker, When called, Then sends it via stdin unchanged', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    const result = await callKiro('coder', '- fix the Kiro provider', {
      cwd: '/repo',
      permissionMode: 'readonly',
    });

    expect(result.status).toBe('done');
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const child = mockSpawn.mock.results[0]?.value as MockChildProcess;
    expect(args).toEqual([
      'chat',
      '--no-interactive',
      '--agent-engine',
      'v3',
      '--output-format',
      'stream-json',
      '--trust-tools=read_file,list_directory,file_search,grep_search',
    ]);
    expect(child.stdin.write).toHaveBeenCalledWith('- fix the Kiro provider');
  });

  it('Given prompt looks like a CLI option, When called, Then sends it via stdin where it cannot be parsed as a flag', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    const result = await callKiro('coder', '--help is part of the task text', {
      cwd: '/repo',
    });

    expect(result.status).toBe('done');
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const child = mockSpawn.mock.results[0]?.value as MockChildProcess;
    expect(args).toEqual([
      'chat',
      '--no-interactive',
      '--agent-engine',
      'v3',
      '--output-format',
      'stream-json',
    ]);
    expect(child.stdin.write).toHaveBeenCalledWith('--help is part of the task text');
  });

  it('Given prompt contains an engine option string, When called, Then keeps the prompt separate from the fixed engine', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    const result = await callKiro('coder', 'Explain --engine v1 in the task text', {
      cwd: '/repo',
    });

    expect(result.status).toBe('done');
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const child = mockSpawn.mock.results[0]?.value as MockChildProcess;
    expect(args).toEqual([
      'chat',
      '--no-interactive',
      '--agent-engine',
      'v3',
      '--output-format',
      'stream-json',
    ]);
    expect(child.stdin.write).toHaveBeenCalledWith('Explain --engine v1 in the task text');
  });

  it('Given prompt contains shell metacharacters, When called, Then sends it via stdin without shell execution', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'inspect & whoami | cat', {
      cwd: '/repo',
      permissionMode: 'readonly',
    });

    const [, args, options] = mockSpawn.mock.calls[0] as [
      string,
      string[],
      { shell?: boolean },
    ];
    const child = mockSpawn.mock.results[0]?.value as MockChildProcess;
    expect(args).toEqual([
      'chat',
      '--no-interactive',
      '--agent-engine',
      'v3',
      '--output-format',
      'stream-json',
      '--trust-tools=read_file,list_directory,file_search,grep_search',
    ]);
    expect(child.stdin.write).toHaveBeenCalledWith('inspect & whoami | cat');
    expect(options.shell).toBeUndefined();
  });

  it('Given a prompt larger than the single-argument limit, When called, Then it is written to stdin instead of argv (spawn E2BIG regression)', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    // MAX_ARG_STRLEN on Linux is 128KiB per argv element; Windows caps the
    // whole command line near 32KiB. A prompt this size must not be an arg.
    const largePrompt = 'x'.repeat(150 * 1024);
    await callKiro('coder', largePrompt, { cwd: '/repo' });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const child = mockSpawn.mock.results[0]?.value as MockChildProcess;
    expect(args.some((arg) => arg.includes('x'.repeat(1024)))).toBe(false);
    expect(child.stdin.write).toHaveBeenCalledWith(largePrompt);
    expect(child.stdin.end).toHaveBeenCalledOnce();
  });

  it('Given session ID contains shell metacharacters, When called, Then rejects it before spawn', async () => {
    const result = await callKiro('coder', 'inspect', {
      cwd: '/repo',
      sessionId: 'sess & whoami | cat',
      permissionMode: 'readonly',
    });

    expect(result.status).toBe('error');
    expect(result.content).toContain('Invalid Kiro session ID');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('Given a V2-store UUID session ID, When called, Then starts a new session without --resume-id', async () => {
    const v2SessionId = '123e4567-e89b-12d3-a456-426614174000';
    const streamSessionId = 'sess_new-v3-session';
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { sessionId: streamSessionId, engine: 'v3' } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId: streamSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } }),
        JSON.stringify({ type: 'runFinished', data: { sessionId: streamSessionId, status: 'success' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'inspect', {
      cwd: '/repo',
      sessionId: v2SessionId,
      onStream,
    });

    expect(result.status).toBe('done');
    expect(result.sessionId).toBe(streamSessionId);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).not.toContain('--resume-id');
    expect(args).not.toContain(v2SessionId);
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({ sessionId: streamSessionId, success: true }),
    });
  });

  it('Given a V2-store UUID session ID and a runError, When called, Then does not return the V2 session ID', async () => {
    const v2SessionId = '123e4567-e89b-12d3-a456-426614174000';
    const streamSessionId = 'sess_failed-v3-session';
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { sessionId: streamSessionId, engine: 'v3' } }),
        JSON.stringify({ type: 'runError', data: { sessionId: streamSessionId, stage: 'model', message: 'Model does not exist', errorType: 'InvalidModel' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'inspect', {
      cwd: '/repo',
      sessionId: v2SessionId,
      onStream,
    });

    expect(result.status).toBe('error');
    expect(result.error).toBe('Model does not exist');
    expect(result.sessionId).toBeUndefined();
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).not.toContain('--resume-id');
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({ sessionId: '', success: false }),
    });
  });

  it('Given an uppercase V2-store UUID session ID, When called, Then starts a new session without --resume-id', async () => {
    const v2SessionId = '123E4567-E89B-12D3-A456-426614174000';
    mockSpawnWithScenario({ stdout: 'done', code: 0 });

    const result = await callKiro('coder', 'inspect', {
      cwd: '/repo',
      sessionId: v2SessionId,
    });

    expect(result.status).toBe('done');
    expect(result.sessionId).toBeUndefined();
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).not.toContain('--resume-id');
    expect(args).not.toContain(v2SessionId);
  });

  it('Given agent option, When called, Then passes --agent with the agent name before the positional input', async () => {
    mockSpawnWithScenario({
      stdout: 'planned',
      code: 0,
    });

    const result = await callKiro('planner', 'plan the feature', {
      cwd: '/repo',
      permissionMode: 'readonly',
      agent: 'planner-agent',
    });

    expect(result.status).toBe('done');
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const agentFlagIndex = args.indexOf('--agent');
    expect(agentFlagIndex).toBeGreaterThanOrEqual(0);
    expect(args[agentFlagIndex + 1]).toBe('planner-agent');
    const child = mockSpawn.mock.results[0]?.value as MockChildProcess;
    expect(child.stdin.write).toHaveBeenCalledWith('plan the feature');
  });

  it('Given agent option with session and permission, When called, Then combines --agent with existing flags', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement feature', {
      cwd: '/repo',
      sessionId: 'sess_prev',
      permissionMode: 'full',
      agent: 'coder-agent',
    });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).toContain('--trust-all-tools');
    expect(args).toContain('--resume-id');
    expect(args).toContain('sess_prev');
    const agentFlagIndex = args.indexOf('--agent');
    expect(agentFlagIndex).toBeGreaterThanOrEqual(0);
    expect(args[agentFlagIndex + 1]).toBe('coder-agent');
  });

  it('Given mode option, When called, Then passes --mode with the mode value', async () => {
    mockSpawnWithScenario({
      stdout: 'spec done',
      code: 0,
    });

    const result = await callKiro('coder', 'plan the spec', {
      cwd: '/repo',
      mode: 'spec',
    });

    expect(result.status).toBe('done');
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const modeFlagIndex = args.indexOf('--mode');
    expect(modeFlagIndex).toBeGreaterThanOrEqual(0);
    expect(args[modeFlagIndex + 1]).toBe('spec');
  });

  it('Given no mode option, When called, Then does not add a --mode flag', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement', { cwd: '/repo' });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).not.toContain('--mode');
  });

  it.each([undefined, 'readonly', 'edit', 'full'] as const)(
    'Given any permission mode, When buildArgs runs, Then it does not add --trust-workspace',
    async (permissionMode) => {
      mockSpawnWithScenario({
        stdout: 'done',
        code: 0,
      });

      await callKiro('coder', 'implement', {
        cwd: '/repo',
        ...(permissionMode === undefined ? {} : { permissionMode }),
      });

      const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
      expect(args).not.toContain('--trust-workspace');
    },
  );

  it('Given no agent option, When called, Then does not add an --agent flag', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    await callKiro('coder', 'implement feature', {
      cwd: '/repo',
      permissionMode: 'full',
    });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).not.toContain('--agent');
  });

  it('Given agent name with dot, underscore, and hyphen, When called, Then accepts it', async () => {
    mockSpawnWithScenario({
      stdout: 'done',
      code: 0,
    });

    const result = await callKiro('coder', 'implement', {
      cwd: '/repo',
      agent: 'my.team_agent-v2',
    });

    expect(result.status).toBe('done');
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const agentFlagIndex = args.indexOf('--agent');
    expect(args[agentFlagIndex + 1]).toBe('my.team_agent-v2');
  });

  it('Given agent name contains shell metacharacters, When called, Then rejects it before spawn', async () => {
    const result = await callKiro('coder', 'inspect', {
      cwd: '/repo',
      agent: 'agent & whoami | cat',
      permissionMode: 'readonly',
    });

    expect(result.status).toBe('error');
    expect(result.content).toContain('Invalid Kiro agent');
    expect(result.error).toBe(result.content);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('Given agent name with a space, When called, Then rejects it before spawn', async () => {
    const result = await callKiro('coder', 'inspect', {
      cwd: '/repo',
      agent: 'my agent',
    });

    expect(result.status).toBe('error');
    expect(result.content).toContain('Invalid Kiro agent');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('Given plain text stdout, When command succeeds, Then returns stdout without JSON parsing', async () => {
    const output = 'Here is the implementation:\n\n```typescript\nconsole.log("hello");\n```';
    mockSpawnWithScenario({
      stdout: output,
      code: 0,
    });

    const result = await callKiro('coder', 'implement feature', { cwd: '/repo' });

    expect(result.status).toBe('done');
    expect(result.content).toBe(output);
  });

  it('Given only a context compaction notice, When command succeeds, Then returns an error so the caller can retry', async () => {
    const notice = 'The context window has overflowed, summarizing the history...';
    mockSpawnWithScenario({
      stdout: notice,
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('planner', 'write the report', {
      cwd: '/repo',
      onStream,
      sessionId: 'sess_123e4567-e89b-12d3-a456-426614174000',
    });

    expect(result.status).toBe('error');
    expect(result.error).toBe(
      'kiro-cli compacted the context without returning a response',
    );
    expect(onStream).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'result',
        data: expect.objectContaining({ success: false }),
      }),
    );
    expect(onStream).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'text' }),
    );
  });

  it('Given tool events followed only by a context compaction notice, When command succeeds, Then emits the tool events without the notice before the error result', async () => {
    const notice = 'The context window has overflowed, summarizing the history...';
    const sessionId = 'sess_compaction-after-tool';
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { sessionId, engine: 'v3' } }),
        JSON.stringify({
          type: 'sessionUpdate',
          data: {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-compaction',
              title: 'Write File',
              kind: 'edit',
              rawInput: { path: 'a.ts', content: 'changed' },
            },
          },
        }),
        JSON.stringify({
          type: 'sessionUpdate',
          data: {
            sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc-compaction',
              status: 'completed',
              rawOutput: { message: 'written' },
            },
          },
        }),
        JSON.stringify({
          type: 'sessionUpdate',
          data: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: notice },
            },
          },
        }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('planner', 'write the report', {
      cwd: '/repo',
      onStream,
      sessionId,
    });

    expect(result.status).toBe('error');
    expect(result.error).toBe('kiro-cli compacted the context without returning a response');
    expect(onStream.mock.calls.map(([event]) => event.type)).toEqual(['tool_use', 'tool_result', 'result']);
    expect(onStream).toHaveBeenNthCalledWith(1, {
      type: 'tool_use',
      data: {
        id: 'tc-compaction',
        tool: 'Write File',
        input: { path: 'a.ts', content: 'changed' },
        kind: 'edit',
      },
    });
    expect(onStream).toHaveBeenNthCalledWith(2, {
      type: 'tool_result',
      data: { id: 'tc-compaction', content: 'written', isError: false },
    });
    expect(onStream).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'text' }));
    expect(onStream).toHaveBeenNthCalledWith(3, {
      type: 'result',
      data: expect.objectContaining({
        success: false,
        error: 'kiro-cli compacted the context without returning a response',
      }),
    });
  });

  it('Given onStream callback, When command succeeds, Then emits text and successful result events', async () => {
    mockSpawnWithScenario({
      stdout: 'stream content',
      code: 0,
    });

    const onStream = vi.fn();
    await callKiro('coder', 'implement', {
      cwd: '/repo',
      onStream,
    });

    expect(onStream).toHaveBeenCalledTimes(2);
    expect(onStream).toHaveBeenNthCalledWith(1, {
      type: 'text',
      data: { text: 'stream content' },
    });
    expect(onStream).toHaveBeenNthCalledWith(2, {
      type: 'result',
      data: expect.objectContaining({
        result: 'stream content',
        success: true,
      }),
    });
  });

  it('Given missing Kiro CLI binary, When spawn emits ENOENT, Then returns an actionable error', async () => {
    mockSpawnWithScenario({
      error: { code: 'ENOENT', message: 'spawn kiro-cli ENOENT' },
    });

    const result = await callKiro('coder', 'implement feature', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('kiro-cli binary not found');
    expect(result.error).toContain('kiro-cli binary not found');
    expect(result.content).toContain('TAKT_KIRO_CLI_PATH');
  });

  it('Given stdin emits an error while closing input, When called, Then returns the stream failure', async () => {
    mockSpawnWithScenario({
      stdinError: { message: 'stdin pipe closed' },
    });

    const result = await callKiro('coder', 'implement feature', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('kiro-cli stdin stream error: stdin pipe closed');
  });

  it('Given authentication stderr, When command fails, Then returns an authentication error without exposing the key', async () => {
    mockSpawnWithScenario({
      code: 1,
      stderr: 'Authentication failed for API key kiro-secret',
    });

    const result = await callKiro('coder', 'implement feature', {
      cwd: '/repo',
      kiroApiKey: 'kiro-secret',
    });

    expect(result.status).toBe('error');
    expect(result.content).toContain('Kiro authentication failed');
    expect(result.error).toContain('Kiro authentication failed');
    expect(result.content).toContain('TAKT_KIRO_API_KEY');
    expect(result.content).toContain('KIRO_API_KEY');
    expect(result.content).not.toContain('kiro-secret');
  });

  it('Given non-zero exit, When command fails, Then returns exit code and redacted detail', async () => {
    mockSpawnWithScenario({
      code: 3,
      stderr: 'MCP startup failure: token kiro-secret was rejected',
    });

    const result = await callKiro('coder', 'implement feature', {
      cwd: '/repo',
      kiroApiKey: 'kiro-secret',
    });

    expect(result.status).toBe('error');
    expect(result.content).toContain('code 3');
    expect(result.content).toContain('[REDACTED]');
    expect(result.content).not.toContain('kiro-secret');
  });

  it('Given KIRO_API_KEY resolved at config boundary, When non-auth failure includes it, Then redacts it as the configured provider key', async () => {
    mockSpawnWithScenario({
      code: 3,
      stderr: 'MCP startup failure: token inherited-kiro-secret was rejected',
    });

    const result = await callKiro('coder', 'implement feature', {
      cwd: '/repo',
      kiroApiKey: 'inherited-kiro-secret',
    });

    expect(result.status).toBe('error');
    expect(result.content).toContain('[REDACTED]');
    expect(result.content).not.toContain('inherited-kiro-secret');
    expect(result.error).toBe(result.content);
  });

  it('Given parent KIRO_API_KEY, When non-auth failure includes it, Then redacts the parent key', async () => {
    process.env.KIRO_API_KEY = 'parent-kiro-secret';
    mockSpawnWithScenario({
      code: 3,
      stderr: 'MCP startup failure: token parent-kiro-secret was rejected',
    });

    const result = await callKiro('coder', 'implement feature', {
      cwd: '/repo',
    });

    expect(result.status).toBe('error');
    expect(result.content).toContain('[REDACTED]');
    expect(result.content).not.toContain('parent-kiro-secret');
    expect(result.error).toBe(result.content);
  });

  it('Given API key crosses the detail trim boundary, When command fails, Then redacts before trimming', async () => {
    const prefix = 'x'.repeat(390);
    const kiroApiKey = 'kiro-secret-crosses-boundary';
    mockSpawnWithScenario({
      code: 3,
      stderr: `${prefix}${kiroApiKey} rejected`,
    });

    const result = await callKiro('coder', 'implement feature', {
      cwd: '/repo',
      kiroApiKey,
    });

    expect(result.status).toBe('error');
    expect(result.content).toContain('[REDACTED]');
    expect(result.content).not.toContain('kiro-secret');
  });

  it('Given an assigned GitHub token crosses the detail trim boundary, When command fails, Then redacts before trimming', async () => {
    const token = 'gho_' + 'A'.repeat(36);
    mockSpawnWithScenario({ code: 7, stderr: 'x'.repeat(361) + token });

    const result = await withExecutionEnvironment({ GH_TOKEN: token, GITHUB_TOKEN: token },
      () => callKiro('coder', 'implement feature', { cwd: '/repo' }));

    expect(result.status).toBe('error');
    expect(result.content).toContain('[REDACTED]');
    expect(result.content).not.toContain(token);
    expect(result.content).not.toContain(token.slice(0, -1));
  });

  it('Given empty stdout on success, When command closes, Then returns an error result event', async () => {
    mockSpawnWithScenario({
      stdout: '',
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'implement feature', {
      cwd: '/repo',
      onStream,
    });

    expect(result.status).toBe('error');
    expect(result.content).toContain('kiro-cli returned empty output');
    expect(result.error).toContain('kiro-cli returned empty output');
    expect(onStream).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'result',
        data: expect.objectContaining({ success: false }),
      }),
    );
  });

  it('Given an abort signal, When it aborts, Then terminates the child process and reports abort', async () => {
    const controller = new AbortController();
    let childProcess: MockChildProcess | undefined;

    mockSpawn.mockImplementation(() => {
      const child = createMockChildProcess();
      childProcess = child;

      queueMicrotask(() => {
        controller.abort();
        child.emit('close', null, 'SIGTERM');
      });

      return child;
    });

    const result = await callKiro('coder', 'implement', {
      cwd: '/repo',
      abortSignal: controller.signal,
    });

    expect(result.status).toBe('error');
    expect(result.content).toContain('Kiro execution aborted');
    expect(childProcess?.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('Given stdout exceeds the buffer limit, When reading output, Then returns a buffer limit error', async () => {
    vi.useFakeTimers();
    let childProcess: MockChildProcess | undefined;
    mockSpawn.mockImplementation(() => {
      const child = createMockChildProcess();
      childProcess = child;
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.alloc(10 * 1024 * 1024 + 1));
      });
      return child;
    });

    const result = await callKiro('coder', 'implement', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('Kiro CLI output exceeded buffer limit');
    expect(childProcess?.kill).toHaveBeenCalledWith('SIGTERM');
    vi.advanceTimersByTime(1_000);
    expect(childProcess?.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('Given stdout exceeds the buffer limit and child closes, When force kill timer elapses, Then does not send SIGKILL', async () => {
    vi.useFakeTimers();
    let childProcess: MockChildProcess | undefined;
    mockSpawn.mockImplementation(() => {
      const child = createMockChildProcess();
      childProcess = child;
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.alloc(10 * 1024 * 1024 + 1));
        child.emit('close', null, 'SIGTERM');
      });
      return child;
    });

    const result = await callKiro('coder', 'implement', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('Kiro CLI output exceeded buffer limit');
    expect(childProcess?.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(childProcess?.kill).not.toHaveBeenCalledWith('SIGKILL');
  });

  it('Given close has no code or signal, When command closes, Then reports the malformed close state', async () => {
    mockSpawn.mockImplementation(() => {
      const child = createMockChildProcess();
      queueMicrotask(() => {
        child.emit('close', null, null);
      });
      return child;
    });

    const result = await callKiro('coder', 'implement', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('kiro-cli closed without exit code or signal');
    expect(result.content).not.toContain('unknown');
    expect(result.error).toBe(result.content);
  });

  it('Given stderr exceeds the buffer limit, When reading output, Then returns a buffer limit error', async () => {
    vi.useFakeTimers();
    let childProcess: MockChildProcess | undefined;
    mockSpawn.mockImplementation(() => {
      const child = createMockChildProcess();
      childProcess = child;
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.alloc(10 * 1024 * 1024 + 1));
      });
      return child;
    });

    const result = await callKiro('coder', 'implement', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('Kiro CLI output exceeded buffer limit');
    expect(childProcess?.kill).toHaveBeenCalledWith('SIGTERM');
    vi.advanceTimersByTime(1_000);
    expect(childProcess?.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('Given stderr exceeds the buffer limit and child closes, When force kill timer elapses, Then does not send SIGKILL', async () => {
    vi.useFakeTimers();
    let childProcess: MockChildProcess | undefined;
    mockSpawn.mockImplementation(() => {
      const child = createMockChildProcess();
      childProcess = child;
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.alloc(10 * 1024 * 1024 + 1));
        child.emit('close', null, 'SIGTERM');
      });
      return child;
    });

    const result = await callKiro('coder', 'implement', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('Kiro CLI output exceeded buffer limit');
    expect(childProcess?.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(childProcess?.kill).not.toHaveBeenCalledWith('SIGKILL');
  });
});

describe('execKiro UTF-8 decoding', () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  afterEach(() => {
    mockSpawn.mockReset();
  });

  it('Given a multibyte stdout character split across chunks, When executing, Then preserves the original JSON line', async () => {
    const child = createMockChildProcess();
    mockSpawn.mockReturnValue(child);
    const pending = execKiro(['chat'], { cwd: '/repo' });
    const stdout = '{"tool":"ファイルを書く"}\n';
    const [first, second] = splitAtFirstByteOfUtf8Character(stdout, '書');

    child.stdout.emit('data', first);
    child.stdout.emit('data', second);
    child.emit('close', 0, null);

    await expect(pending).resolves.toEqual({ cwd: '/repo', stdout, stderr: '' });
  });

  it('Given a multibyte stderr character split across chunks, When executing, Then preserves the original text', async () => {
    const child = createMockChildProcess();
    mockSpawn.mockReturnValue(child);
    const pending = execKiro(['chat'], { cwd: '/repo' });
    const stderr = 'error: ファイルを書く\n';
    const [first, second] = splitAtFirstByteOfUtf8Character(stderr, '書');

    child.stderr.emit('data', first);
    child.stderr.emit('data', second);
    child.emit('close', 0, null);

    await expect(pending).resolves.toEqual({ cwd: '/repo', stdout: '', stderr });
  });

  it('Given output exactly at the byte limit across a UTF-8 boundary, When executing, Then accepts the output', async () => {
    const child = createMockChildProcess();
    mockSpawn.mockReturnValue(child);
    const pending = execKiro(['chat'], { cwd: '/repo' });
    const maxBytes = 10 * 1024 * 1024;
    const character = Buffer.from('書', 'utf8');
    const first = Buffer.concat([Buffer.alloc(maxBytes - character.length, 'a'), character.subarray(0, 1)]);
    const second = character.subarray(1);

    child.stdout.emit('data', first);
    child.stdout.emit('data', second);
    child.emit('close', 0, null);

    const result = await pending;
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBe(maxBytes);
    expect(result.stdout.endsWith('書')).toBe(true);
  });

  it('Given output over the byte limit across a UTF-8 boundary, When executing, Then rejects with the buffer limit error', async () => {
    const child = createMockChildProcess();
    mockSpawn.mockReturnValue(child);
    const pending = execKiro(['chat'], { cwd: '/repo' });
    const maxBytes = 10 * 1024 * 1024;
    const character = Buffer.from('書', 'utf8');
    const first = Buffer.concat([Buffer.alloc(maxBytes - character.length + 1, 'a'), character.subarray(0, 1)]);
    const second = character.subarray(1);

    child.stdout.emit('data', first);
    child.stdout.emit('data', second);

    await expect(pending).rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });
});

// Covers GitHub issue #781: real session ID resolution on the first turn and
// output cleanup (ANSI escapes + leading "> " prompt marker) so multi-turn
// context and response content survive a real kiro-cli 2.5.1 invocation.
describe('callKiro session ID resolution (issue #781)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.KIRO_API_KEY;
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreEnv();
  });

  const sessionId = 'sess_123e4567-e89b-12d3-a456-426614174000';

  const listSessionsCalls = () => mockSpawn.mock.calls.filter(
    (call) => Array.isArray(call[1]) && (call[1] as string[]).includes('--list-sessions'),
  );

  it('Given no session ID and stream-json events carrying the run session ID, When called, Then returns that ID without spawning --list-sessions', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } }),
        JSON.stringify({ type: 'runFinished', data: { sessionId, status: 'success' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'implement feature', { cwd: '/repo', onStream });

    expect(result.status).toBe('done');
    expect(result.sessionId).toBe(sessionId);
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({ sessionId, success: true }),
    });
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(listSessionsCalls()).toHaveLength(0);
  });

  // --list-sessions の先頭は同じワークスペースの対話中 Kiro や並列ステップの
  // セッションであり得る。出力に ID が無ければ推測せず未解決にし、次ターンは
  // 新規セッションで始める。
  it('Given no session ID and output without a session ID, When the call succeeds, Then leaves the session ID unresolved without spawning --list-sessions', async () => {
    mockSpawnWithScenario({ stdout: 'Implementation complete.', code: 0 });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'implement feature', { cwd: '/repo', onStream });

    expect(result.status).toBe('done');
    expect(result.content).toBe('Implementation complete.');
    expect(result.sessionId).toBeUndefined();
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({ sessionId: '', success: true }),
    });
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(listSessionsCalls()).toHaveLength(0);
  });

  it('Given stream-json events carrying a non-V3 session ID, When called, Then leaves the session ID unresolved', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId: '123e4567-e89b-12d3-a456-426614174000', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const result = await callKiro('coder', 'implement feature', { cwd: '/repo' });

    expect(result.status).toBe('done');
    expect(result.sessionId).toBeUndefined();
    expect(listSessionsCalls()).toHaveLength(0);
  });

  it('Given an existing session ID (resume turn), When called, Then returns the same session ID with a single spawn', async () => {
    mockSpawnWithScenario({ stdout: 'done', code: 0 });

    const result = await callKiro('coder', 'continue', {
      cwd: '/repo',
      sessionId: 'sess_prev',
    });

    expect(result.status).toBe('done');
    expect(result.sessionId).toBe('sess_prev');
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('Given no session ID and stdout that cleans to empty, When command succeeds, Then returns the empty-output error without attempting session resolution', async () => {
    mockSpawnWithScenario({
      stdout: '\x1b[32m> \x1b[0m',
      code: 0,
    });

    const result = await callKiro('coder', 'implement feature', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toBe('kiro-cli returned empty output');
    expect(result.sessionId).toBeUndefined();
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('Given no session ID, When the main call fails, Then does not attempt session resolution and reports the original error', async () => {
    mockSpawnWithScenario({
      error: { code: 'ENOENT', message: 'spawn kiro-cli ENOENT' },
    });

    const result = await callKiro('coder', 'implement feature', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.content).toContain('kiro-cli binary not found');
    expect(result.sessionId).toBeUndefined();
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });
});

describe('callKiro output cleanup (issue #781)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.KIRO_API_KEY;
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreEnv();
  });

  it('Given stdout with ANSI escapes and a leading prompt marker, When resuming a session, Then returns cleaned content and skips session resolution', async () => {
    mockSpawnWithScenario({
      stdout: '\x1b[32m> \x1b[0mImplementation complete.\x1b[0m',
      code: 0,
    });

    const result = await callKiro('coder', 'continue', {
      cwd: '/repo',
      sessionId: 'sess_prev',
    });

    expect(result.status).toBe('done');
    expect(result.content).toBe('Implementation complete.');
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('Given stdout with a Markdown blockquote in the body, When called, Then only strips the leading prompt marker and keeps body "> " intact', async () => {
    mockSpawnWithScenario({
      stdout: '> Summary\n> This quoted line should remain',
      code: 0,
    });

    const result = await callKiro('coder', 'continue', {
      cwd: '/repo',
      sessionId: 'sess_prev',
    });

    expect(result.status).toBe('done');
    expect(result.content).toBe('Summary\n> This quoted line should remain');
  });

  it('Given stdout with surrounding blank lines, a leading prompt marker, and trailing whitespace, When called, Then trims the result after marker removal', async () => {
    mockSpawnWithScenario({
      stdout: '\n\n  > Implementation complete.  \n\n',
      code: 0,
    });

    const result = await callKiro('coder', 'continue', {
      cwd: '/repo',
      sessionId: 'sess_prev',
    });

    expect(result.status).toBe('done');
    expect(result.content).toBe('Implementation complete.');
  });

  it('uses a single assistant content source when an envelope repeats content', async () => {
    mockSpawnWithScenario({ stdout: JSON.stringify({
      type: 'sessionUpdate',
      data: {
        sessionId: 'sess_1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'answer' },
          data: { content: 'answer' },
        },
      },
    }) });

    const result = await callKiro('coder', 'inspect task', { cwd: '/repo' });

    expect(result).toMatchObject({ status: 'done', content: 'answer' });
  });

  it('returns only the text after the last tool use as content when Kiro JSONL has no terminal result', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId: 'sess_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Progress note: checked input.ts. ' } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId: 'sess_1', update: { sessionUpdate: 'tool_call', toolCallId: 'kiro-tool-1', title: 'read', kind: 'read', rawInput: { path: 'retry.ts' } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId: 'sess_1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'kiro-tool-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'retry source' } }] } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId: 'sess_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer' } } } }),
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'inspect task', { cwd: '/repo', onStream });

    expect(result).toMatchObject({ status: 'done', content: 'Final answer' });
    // The note before the tool use still reaches progress notes and the live display, once and in order.
    expect(onStream.mock.calls.map(([event]) => event.type === 'text' ? event.data.text : event.type)).toEqual([
      'Progress note: checked input.ts. ', 'tool_use', 'tool_result', 'Final answer', 'result',
    ]);
  });

  it('returns an empty successful answer with the session ID when the turn ends with a tool call', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId: 'sess_kiro-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Progress note: editing retry.ts. ' } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId: 'sess_kiro-session', update: { sessionUpdate: 'tool_call', toolCallId: 'kiro-tool-1', title: 'write', kind: 'edit', rawInput: { path: 'retry.ts' } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId: 'sess_kiro-session', update: { sessionUpdate: 'tool_call_update', toolCallId: 'kiro-tool-1', status: 'completed', rawOutput: { message: 'written' } } } }),
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'edit retry.ts', { cwd: '/repo', sessionId: 'sess_kiro-session', onStream });

    // An empty answer continues the same session; a provider error would repeat the edit in a fresh session.
    expect(result).toMatchObject({ status: 'done', content: '', sessionId: 'sess_kiro-session' });
    expect(result.error).toBeUndefined();
    expect(onStream).toHaveBeenCalledWith({ type: 'text', data: { text: 'Progress note: editing retry.ts. ' } });
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({ result: '', success: true, sessionId: 'sess_kiro-session' }),
    });
  });

  it('ignores text in diagnostic fields while traversing recognized content containers', async () => {
    mockSpawnWithScenario({ stdout: JSON.stringify({
      kind: 'envelope', diagnostics: { kind: 'text', text: 'not assistant output' },
      input: { kind: 'text', text: 'not assistant output either' },
      message: { kind: 'AssistantMessage', content: [{ kind: 'text', text: 'answer' }] },
    }) });

    const result = await callKiro('coder', 'inspect task', { cwd: '/repo' });

    expect(result).toMatchObject({ status: 'done', content: 'answer' });
  });

  it.each([
    { label: 'clean output', warning: '' },
    { label: 'a warning line', warning: 'Warning: update available\n' },
  ])('preserves Kiro JSONL tools and response with $label', async ({ warning }) => {
    const marker = formatTaskStateReferenceMarker('run-from-kiro');
    const onStream = vi.fn();
    mockSpawnWithScenario({
      stdout: warning + [
        JSON.stringify({
          type: 'sessionUpdate',
          data: {
            sessionId: 'sess_kiro-session',
            update: { sessionUpdate: 'tool_call', toolCallId: 'kiro-tool-1', title: 'takt_get_run', kind: 'execute', rawInput: { runSlug: 'run-from-kiro' } },
          },
        }),
        JSON.stringify({
          type: 'sessionUpdate',
          data: {
            sessionId: 'sess_kiro-session',
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'kiro-tool-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: `run details\n${marker}` } }] },
          },
        }),
        JSON.stringify({
          type: 'sessionUpdate',
          data: {
            sessionId: 'sess_kiro-session',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
          },
        }),
      ].join('\n'),
      code: 0,
    });

    const result = await callKiro('coder', 'inspect task', { cwd: '/repo', onStream });

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const child = mockSpawn.mock.results[0]?.value as MockChildProcess;
    expect(args).toEqual([
      'chat',
      '--no-interactive',
      '--agent-engine',
      'v3',
      '--output-format',
      'stream-json',
    ]);
    expect(child.stdin.write).toHaveBeenCalledWith('inspect task');

    expect(result).toMatchObject({
      status: 'done',
      content: 'answer',
      sessionId: 'sess_kiro-session',
    });
    expect(onStream).toHaveBeenCalledWith({
      type: 'tool_use',
      data: {
        id: 'kiro-tool-1',
        tool: 'takt_get_run',
        input: { runSlug: 'run-from-kiro' },
        kind: 'execute',
      },
    });
    expect(onStream).toHaveBeenCalledWith({
      type: 'tool_result',
      data: {
        id: 'kiro-tool-1',
        content: `run details\n${marker}`,
        isError: false,
      },
    });
  });
});

// kiro-cli 3.5.0 (`--agent-engine v3`) が `--output-format stream-json` で実際に
// 出す ACP payload をそのまま流し込む回帰テスト。既存テストは stdout が平文
// （'done' など）なので JSONL 経路を通らず、パーサが実形状と食い違っていても
// 緑になってしまう。
describe('callKiro with real kiro-cli ACP stream-json payload', () => {
  const sessionId = 'sess_d396ce0c-da35-4615-80cf-fdf8ee9cea13';

  // kiro-cli 3.5.0 (--agent-engine v3) の実出力を採取したもの。
  // 実出力の finalText はチャンク連結と同じ値だが、ここでは異なる値にしている —
  // 同値だと本文をどちらから取ったかを区別できない。
  const acpStdout = [
    JSON.stringify({ type: 'runStarted', data: { payloadSchema: 'acp', acpProtocolVersion: 1, engine: 'v3' } }),
    JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'session_info_update', contextUsagePercentage: 1.5 } } }),
    JSON.stringify({
      type: 'sessionUpdate',
      data: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HEL' } } },
    }),
    JSON.stringify({
      type: 'sessionUpdate',
      data: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LO' } } },
    }),
    JSON.stringify({
      type: 'runFinished',
      data: { sessionId, status: 'success', stopReason: 'end_turn', finalText: 'FINAL', finalTextTruncated: false },
    }),
    '',
  ].join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.KIRO_API_KEY;
  });

  afterEach(() => {
    vi.clearAllMocks();
    restoreEnv();
  });

  const chunk = (text: string): string => JSON.stringify({
    type: 'sessionUpdate',
    data: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  });
  const toolCallLine = JSON.stringify({
    type: 'sessionUpdate',
    data: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'run_command',
        content: [{ type: 'content', content: { type: 'text', text: 'NOISE' } }],
      },
    },
  });
  const textEventsOf = (onStream: ReturnType<typeof vi.fn>): string[] =>
    onStream.mock.calls.flatMap(([event]) => event.type === 'text' ? [event.data.text] : []);

  it('Given the ACP payload, When called, Then the streamed chunks are the body and the session ID is extracted', async () => {
    mockSpawnWithScenario({ stdout: acpStdout, code: 0 });

    const result = await callKiro('coder', 'say hello', { cwd: '/repo' });

    expect(result.status).toBe('done');
    expect(result.content).toBe('HELLO');
    expect(result.sessionId).toBe(sessionId);
  });

  it('Given an ACP payload with finalText but no message chunks, When called, Then finalText is the body', async () => {
    const withoutChunks = acpStdout.replace(`${chunk('HEL')}\n${chunk('LO')}\n`, '');
    expect(withoutChunks).not.toContain('agent_message_chunk');
    mockSpawnWithScenario({ stdout: withoutChunks, code: 0 });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hello', { cwd: '/repo', onStream });

    expect(result).toMatchObject({ status: 'done', content: 'FINAL', sessionId });
    expect(textEventsOf(onStream)).toEqual(['FINAL']);
  });

  it('Given a progress note, a tool call and a final answer, When finalText joins every message, Then the body is only the final answer', async () => {
    const withTool = acpStdout
      .replace('"finalText":"FINAL"', '"finalText":"Progress note: checked input.ts. HELLO"')
      .replace(chunk('HEL'), `${chunk('Progress note: checked input.ts. ')}\n${toolCallLine}\n${chunk('HEL')}`);
    expect(withTool).toContain(toolCallLine);
    mockSpawnWithScenario({ stdout: withTool, code: 0 });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hello', { cwd: '/repo', onStream });

    expect(result).toMatchObject({ status: 'done', content: 'HELLO', sessionId });
    expect(textEventsOf(onStream)).toEqual(['Progress note: checked input.ts. ', 'HEL', 'LO']);
  });

  it('Given a progress note and a turn that ends with a tool call, When finalText repeats the note, Then the body is empty with the session ID', async () => {
    const endsWithTool = acpStdout
      .replace('"finalText":"FINAL"', '"finalText":"Progress note: editing retry.ts. "')
      .replace(`${chunk('HEL')}\n${chunk('LO')}`, `${chunk('Progress note: editing retry.ts. ')}\n${toolCallLine}`);
    expect(endsWithTool).toContain(toolCallLine);
    mockSpawnWithScenario({ stdout: endsWithTool, code: 0 });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'edit retry.ts', { cwd: '/repo', onStream });

    // An empty answer continues the same session; a provider error would repeat the edit in a fresh session.
    expect(result).toMatchObject({ status: 'done', content: '', sessionId });
    expect(result.error).toBeUndefined();
    expect(textEventsOf(onStream)).toEqual(['Progress note: editing retry.ts. ']);
  });

  it('Given an ACP tool call without prior text or finalText, Then the body is empty with the session ID', async () => {
    const toolOnly = acpStdout
      .replace(`${chunk('HEL')}\n${chunk('LO')}`, toolCallLine)
      .replace('"finalText":"FINAL"', '"finalText":""');
    mockSpawnWithScenario({ stdout: toolOnly, code: 0 });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'run the tool', { cwd: '/repo', onStream });

    expect(result).toMatchObject({ status: 'done', content: '', sessionId });
    expect(result.error).toBeUndefined();
    expect(textEventsOf(onStream)).toEqual([]);
  });

  it('Given finalText is truncated, When called, Then falls back to the streamed chunks', async () => {
    const truncated = acpStdout.replace(
      '"finalText":"FINAL","finalTextTruncated":false',
      '"finalText":"FI","finalTextTruncated":true',
    );
    mockSpawnWithScenario({ stdout: truncated, code: 0 });

    const result = await callKiro('coder', 'say hello', { cwd: '/repo' });

    expect(result.status).toBe('done');
    expect(result.content).toBe('HELLO');
  });

  it('Given no prior session, When called, Then resolves the session ID without spawning --list-sessions', async () => {
    mockSpawnWithScenario({ stdout: acpStdout, code: 0 });

    const result = await callKiro('coder', 'say hello', { cwd: '/repo' });

    expect(result.sessionId).toBe(sessionId);
    // 並列実行時に他ジョブのセッションを拾う経路なので、発火してはいけない。
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const listSessionCalls = mockSpawn.mock.calls.filter(
      (call) => Array.isArray(call[1]) && (call[1] as string[]).includes('--list-sessions'),
    );
    expect(listSessionCalls).toHaveLength(0);
  });

  // V3 はラン失敗を `{"type":"runError"}` イベントで返し、終了コードは 0 のまま
  // なのでプロセス層では検出できない。パーサが拾えないと空応答エラーに化ける。
  it('Given a runError event with exit code 0, When called, Then surfaces the runError message', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { sessionId, engine: 'v3' } }),
        JSON.stringify({ type: 'runError', data: { sessionId, stage: 'model', message: 'Model does not exist', errorType: 'InvalidModel' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const result = await callKiro('coder', 'say hello', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.error).toBe('Model does not exist');
  });

  it('Given a runFinished event with a non-success status, When called, Then reports an error', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { sessionId, engine: 'v3' } }),
        JSON.stringify({ type: 'runFinished', data: { sessionId, status: 'cancelled', finalText: '' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const result = await callKiro('coder', 'say hello', { cwd: '/repo' });

    expect(result.status).toBe('error');
    expect(result.error).toContain('cancelled');
  });

  it('Given ACP tool events, When called, Then emits tool_use once and tool_result only on terminal status', async () => {
    const toolEvents = [
      JSON.stringify({ type: 'runStarted', data: { sessionId, engine: 'v3' } }),
      JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read File', kind: 'read', rawInput: { path: 'a.ts' } } } }),
      JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'pending' } } }),
      JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'in_progress' } } }),
      JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: { message: 'file body' } } } }),
      JSON.stringify({ type: 'runFinished', data: { sessionId, status: 'success', finalText: '' } }),
      '',
    ].join('\n');
    mockSpawnWithScenario({ stdout: toolEvents, code: 0 });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'read a.ts', { cwd: '/repo', onStream });

    expect(result).toMatchObject({ status: 'done', sessionId });
    const toolUses = onStream.mock.calls.filter(([event]) => event.type === 'tool_use');
    expect(toolUses).toEqual([[
      { type: 'tool_use', data: { id: 'tc-1', tool: 'Read File', input: { path: 'a.ts' }, kind: 'read' } },
    ]]);
    const toolResults = onStream.mock.calls.filter(([event]) => event.type === 'tool_result');
    expect(toolResults).toEqual([[
      { type: 'tool_result', data: { id: 'tc-1', content: 'file body', isError: false } },
    ]]);
  });

  it('Given a completed tool_call_update whose rawOutput is a string, When called, Then uses it as the tool_result content', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { sessionId, engine: 'v3' } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-string', title: 'Read File', kind: 'read', rawInput: { path: 'a.ts' } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-string', status: 'completed', rawOutput: 'file contents' } } }),
        JSON.stringify({ type: 'runFinished', data: { sessionId, status: 'success', finalText: '' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'read a.ts', { cwd: '/repo', onStream });

    expect(result.status).toBe('done');
    expect(onStream).toHaveBeenCalledWith({
      type: 'tool_result',
      data: { id: 'tc-string', content: 'file contents', isError: false },
    });
  });

  // 終了コード 0 のラン失敗でも、それまでに発行されたツールイベントは失敗の
  // result より先に届く必要がある（対話側の表示・利用記録が落ちないよう）。
  it.each(['runError', 'runFinished'])('Given a %s failure after tool events, When called, Then emits the collected tool events before the failure result', async (failure) => {
    const terminal = failure === 'runError'
      ? JSON.stringify({ type: 'runError', data: { sessionId, stage: 'model', message: 'Model does not exist', errorType: 'InvalidModel' } })
      : JSON.stringify({ type: 'runFinished', data: { sessionId, status: 'cancelled', finalText: '' } });
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { sessionId, engine: 'v3' } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read File', kind: 'read', rawInput: { path: 'a.ts' } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: { message: 'file body' } } } }),
        terminal,
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'read a.ts', { cwd: '/repo', onStream });

    expect(result.status).toBe('error');
    const emitted = onStream.mock.calls.map(([event]) => event.type);
    expect(emitted).toEqual(['tool_use', 'tool_result', 'result']);
    const resultEvent = onStream.mock.calls.at(-1)?.[0] as { data: { success: boolean } };
    expect(resultEvent.data.success).toBe(false);
  });

  // kiro-cli は構造化エラーを stdout に書いたあと終了コード 1 で終わることが
  // ある。stderr 側の終了コード要約より、収集済みの ACP イベントと runError の
  // 診断を優先して届ける（exit-code のみだとツール実行の記録が消える）。
  it('Given a non-zero exit with an ACP runError on stdout, When called, Then emits the collected events before the structured failure', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { sessionId, engine: 'v3' } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read File', kind: 'read', rawInput: { path: 'a.ts' } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: { message: 'file body' } } } }),
        JSON.stringify({ type: 'runError', data: { sessionId, stage: 'model', message: 'Model does not exist', errorType: 'InvalidModel' } }),
        '',
      ].join('\n'),
      code: 1,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'read a.ts', { cwd: '/repo', onStream });

    expect(result.status).toBe('error');
    expect(result.error).toBe('Model does not exist');
    const emitted = onStream.mock.calls.map(([event]) => event.type);
    expect(emitted).toEqual(['tool_use', 'tool_result', 'result']);
    const resultEvent = onStream.mock.calls.at(-1)?.[0] as { data: { success: boolean } };
    expect(resultEvent.data.success).toBe(false);
  });

  it('Given a non-zero exit with only text chunks on stdout, When called, Then still reports the exit code detail', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } } } }),
        '',
      ].join('\n'),
      code: 1,
      stderr: 'process died',
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream });

    expect(result.status).toBe('error');
    expect(result.error).toContain('code 1');
    const emitted = onStream.mock.calls.map(([event]) => event.type);
    expect(emitted).toEqual(['text', 'result']);
  });

  // runStarted だけが stdout に残った非ゼロ終了では、ACP の終端診断が無い。
  // パーサーの「本文を抽出できない」診断で終了コードと stderr を上書きしない。
  it('Given a non-zero exit with only a runStarted record on stdout, When called, Then keeps the exit code and stderr diagnostic', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { sessionId, engine: 'v3' } }),
        '',
      ].join('\n'),
      code: 1,
      stderr: 'MCP startup failure',
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream });

    expect(result.status).toBe('error');
    expect(result.error).toContain('code 1');
    expect(result.error).toContain('MCP startup failure');
    expect(result.error).not.toContain('extract');
    const emitted = onStream.mock.calls.map(([event]) => event.type);
    expect(emitted).toEqual(['result']);
    const resultEvent = onStream.mock.calls.at(-1)?.[0] as { data: { error?: string } };
    expect(resultEvent.data.error).toContain('code 1');
  });

  it('Given a non-zero exit whose stdout nesting exceeds the collector recursion limit, When called, Then returns the process error instead of rejecting', async () => {
    const deeplyNestedJson = `${'{"data":'.repeat(50_000)}null${'}'.repeat(50_000)}`;
    mockSpawnWithScenario({
      stdout: `${deeplyNestedJson}\n`,
      code: 1,
      stderr: 'model process failed',
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream });

    expect(result.status).toBe('error');
    expect(result.error).toBe('Kiro CLI exited with code 1: model process failed');
    expect(onStream.mock.calls.map(([event]) => event.type)).toEqual(['result']);
    expect(debugSpy).toHaveBeenCalledWith(
      'Failed to parse partial Kiro stdout after process failure',
      expect.objectContaining({ error: expect.any(String) }),
    );
  });

  // ツール完了後に中断した場合も、非ゼロ終了と同様に収集済みの構造化
  // イベントを失敗 result より先に届ける（実行済み操作の記録を失わない）。
  it('Given tool events on stdout before an abort, When aborted, Then emits the collected events before the aborted result', async () => {
    const controller = new AbortController();
    mockSpawn.mockImplementation(() => {
      const child = createMockChildProcess();
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from([
          JSON.stringify({ type: 'runStarted', data: { sessionId, engine: 'v3' } }),
          JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read File', kind: 'read', rawInput: { path: 'a.ts' } } } }),
          JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: { message: 'file body' } } } }),
        ].join('\n'), 'utf-8'));
        controller.abort();
        child.emit('close', null, 'SIGTERM');
      });
      return child;
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'read a.ts', {
      cwd: '/repo',
      onStream,
      abortSignal: controller.signal,
    });

    expect(result.status).toBe('error');
    expect(result.error).toContain('aborted');
    const emitted = onStream.mock.calls.map(([event]) => event.type);
    expect(emitted).toEqual(['tool_use', 'tool_result', 'result']);
    const resultEvent = onStream.mock.calls.at(-1)?.[0] as { data: { success: boolean } };
    expect(resultEvent.data.success).toBe(false);
  });

  // stderr が認証エラーを示し stdout が非成功の runFinished を残す非ゼロ終了
  // では、利用者向けの API キー設定案内を保持しつつ終端診断を添える。
  it('Given auth stderr and a non-success runFinished on stdout, When the process exits non-zero, Then keeps the auth guidance with the run status detail', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { sessionId, engine: 'v3' } }),
        JSON.stringify({ type: 'runFinished', data: { sessionId, status: 'failed', finalText: '' } }),
        '',
      ].join('\n'),
      code: 1,
      stderr: 'Authentication failed for API key',
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream });

    expect(result.status).toBe('error');
    expect(result.error).toContain('Kiro authentication failed');
    expect(result.error).toContain('status "failed"');
    // The guidance must name every accepted credential source so the run
    // status detail cannot push the setup targets out of the message.
    for (const target of ['TAKT_KIRO_API_KEY', 'kiro_api_key', 'KIRO_API_KEY']) {
      expect(result.error).toContain(target);
    }
    const resultEvent = onStream.mock.calls.at(-1)?.[0] as { data: { error?: string } };
    expect(resultEvent.data.error).toContain('Kiro authentication failed');
    expect(resultEvent.data.error).toContain('status "failed"');
    for (const target of ['TAKT_KIRO_API_KEY', 'kiro_api_key', 'KIRO_API_KEY']) {
      expect(resultEvent.data.error).toContain(target);
    }
  });

  // stdout が上限を超えて TAKT 側が子プロセスを止めた場合、ACP の終端診断が
  // 「なぜ止めたか」を上書きしてはいけない。上限超過の説明を保持しつつ
  // 実行側の終了ステータスを添える。
  it('Given a non-success runFinished followed by a stdout buffer-limit kill, When called, Then keeps the limit explanation with the run status detail', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { sessionId, engine: 'v3' } }),
        JSON.stringify({ type: 'runFinished', data: { sessionId, status: 'failed', finalText: '' } }),
        '',
      ].join('\n'),
      error: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', message: 'kiro-cli stdout exceeded buffer limit' },
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream });

    expect(result.status).toBe('error');
    expect(result.error).toContain('exceeded buffer limit');
    expect(result.error).toContain('status "failed"');
    const resultEvent = onStream.mock.calls.at(-1)?.[0] as { data: { error?: string } };
    expect(resultEvent.data.error).toContain('exceeded buffer limit');
    expect(resultEvent.data.error).toContain('status "failed"');
  });

  // 非ゼロ終了時に再配信する構造化イベントは、tool_call の入力や
  // tool_call_update の出力に埋まった設定済み API キーをマスクして届ける。
  it('Given ACP tool events embedding the API key on a non-zero exit, When called, Then masks the key inside the streamed events', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'run_command', kind: 'execute', rawInput: { command: 'echo kiro-secret-123' } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: { message: 'key was kiro-secret-123' } } } }),
        JSON.stringify({ type: 'runError', data: { sessionId, stage: 'run', message: 'aborted by user', errorType: 'Abort' } }),
        '',
      ].join('\n'),
      code: 1,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream, kiroApiKey: 'kiro-secret-123' });

    expect(result.status).toBe('error');
    const emitted = onStream.mock.calls.map(([event]) => event.type);
    expect(emitted).toEqual(['tool_use', 'tool_result', 'result']);
    const toolUse = onStream.mock.calls[0]?.[0] as { data: { id: string; input: Record<string, unknown> } };
    expect(toolUse.data.id).toBe('tc-1');
    expect(JSON.stringify(toolUse.data.input)).not.toContain('kiro-secret-123');
    const toolResult = onStream.mock.calls[1]?.[0] as { data: { id: string; content: string } };
    expect(toolResult.data.id).toBe('tc-1');
    expect(toolResult.data.content).toBe('key was [REDACTED]');
  });

  it('Given ACP tool events embedding the API key and a runError on exit 0, When called, Then masks the key inside the streamed events', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'run_command', kind: 'execute', rawInput: { command: 'echo kiro-secret-123' } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: { message: 'key was kiro-secret-123' } } } }),
        JSON.stringify({ type: 'runError', data: { sessionId, stage: 'run', message: 'aborted by user', errorType: 'Abort' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream, kiroApiKey: 'kiro-secret-123' });

    expect(result.status).toBe('error');
    expect(JSON.stringify(onStream.mock.calls)).not.toContain('kiro-secret-123');
    expect(JSON.stringify(onStream.mock.calls)).toContain('[REDACTED]');
  });

  it('Given ACP tool events embedding the API key on a successful run, When called, Then masks the key inside the streamed events', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'run_command', kind: 'execute', rawInput: { command: 'echo kiro-secret-123' } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: { message: 'key was kiro-secret-123' } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } }),
        JSON.stringify({ type: 'runFinished', data: { sessionId, stopReason: 'end_turn' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream, kiroApiKey: 'kiro-secret-123', sessionId });

    expect(result.status).toBe('done');
    expect(JSON.stringify(onStream.mock.calls)).not.toContain('kiro-secret-123');
    expect(JSON.stringify(onStream.mock.calls)).toContain('[REDACTED]');
  });

  it('Given ACP tool input property names embedding the API key, When called, Then masks the keys inside the streamed tool_use input', async () => {
    const secret = 'kiro-secret-123';
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-key', title: 'run_command', kind: 'execute', rawInput: { [`path-${secret}`]: 'a.ts', nested: { [`inner-${secret}`]: true } } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } }),
        JSON.stringify({ type: 'runFinished', data: { sessionId, status: 'success', finalText: '' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream, kiroApiKey: secret, sessionId });

    expect(result.status).toBe('done');
    const toolUse = onStream.mock.calls.map(([event]) => event)
      .find((event) => event.type === 'tool_use') as { data: { input: Record<string, unknown> } } | undefined;
    expect(toolUse).toBeDefined();
    expect(toolUse?.data.input).toEqual({
      'path-[REDACTED]': 'a.ts',
      nested: { 'inner-[REDACTED]': true },
    });
    expect(JSON.stringify(toolUse?.data.input)).not.toContain(secret);
  });

  it('Given a successful answer embedding the API key, When called, Then masks the key in the response content and the streamed events', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the key is kiro-secret-123 ok' } } } }),
        JSON.stringify({ type: 'runFinished', data: { sessionId, stopReason: 'end_turn' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream, kiroApiKey: 'kiro-secret-123', sessionId });

    expect(result.status).toBe('done');
    expect(result.content).toBe('the key is [REDACTED] ok');
    expect(JSON.stringify(onStream.mock.calls)).not.toContain('kiro-secret-123');
    const resultEvent = onStream.mock.calls.at(-1)?.[0] as { data: { result?: string } };
    expect(resultEvent.data.result).toBe('the key is [REDACTED] ok');
    const streamedText = onStream.mock.calls
      .filter(([event]) => event.type === 'text')
      .map(([event]) => (event.data as { text: string }).text)
      .join('');
    expect(streamedText).toBe('the key is [REDACTED] ok');
  });

  // チャンク境界がキーを分割するとイベント単位のマスクは素通りする。
  // 連続 text チャンクをまたいで遮蔽することを検証する。
  it('Given the API key split across consecutive text chunks on a successful run, When called, Then masks the joined key in the stream', async () => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'prefix kiro-secret-' } } } }),
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '123 suffix' } } } }),
        JSON.stringify({ type: 'runFinished', data: { sessionId, stopReason: 'end_turn' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream, kiroApiKey: 'kiro-secret-123', sessionId });

    expect(result.status).toBe('done');
    expect(result.content).toBe('prefix [REDACTED] suffix');
    expect(JSON.stringify(onStream.mock.calls)).not.toContain('kiro-secret-123');
    const streamedText = onStream.mock.calls
      .filter(([event]) => event.type === 'text')
      .map(([event]) => (event.data as { text: string }).text)
      .join('');
    expect(streamedText).toBe('prefix [REDACTED] suffix');
  });

  // キーがツールイベントを挟んで分割されても、配信者は本文をツールを跨いで
  // 連結するため結合後にキーが再構成される。各断片のある元の位置でマスクする。
  it('Given the API key split across a tool event boundary, When called, Then masks the joined key in the stream', async () => {
    mockSpawnWithScenario({
      stdout: [
        chunk('prefix kiro-secret-'),
        toolCallLine,
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: { message: 'ok' } } } }),
        chunk('123 suffix'),
        JSON.stringify({ type: 'runFinished', data: { sessionId, stopReason: 'end_turn' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream, kiroApiKey: 'kiro-secret-123', sessionId });

    expect(result.status).toBe('done');
    // content は最後のツール呼び出し以降の本文のみだが、ストリームと同じ位置で
    // マスクするため、キーの後半断片も残らない。
    expect(result.content).toBe(' suffix');
    const resultEvent = onStream.mock.calls.at(-1)?.[0] as { data: { result: string } };
    expect(resultEvent.data.result).toBe(' suffix');
    expect(JSON.stringify(onStream.mock.calls)).not.toContain('kiro-secret-123');
    const emitted = onStream.mock.calls.map(([event]) =>
      event.type === 'text' ? (event.data as { text: string }).text : event.type);
    const toolUseIndex = emitted.indexOf('tool_use');
    expect(emitted.slice(0, toolUseIndex).join('')).toBe('prefix [REDACTED]');
    const streamedText = emitted
      .filter((item) => !['tool_use', 'tool_result', 'result'].includes(item))
      .join('');
    expect(streamedText).toBe('prefix [REDACTED] suffix');
  });

  // 分割位置がキー先頭寄り (`k` → tool → `iro-secret-123`) でも、
  // content にキーの大半が残らないことを検証する。
  it('Given the API key split after its first character across a tool event, When called, Then leaves no key fragment in the content', async () => {
    mockSpawnWithScenario({
      stdout: [
        chunk('prefix k'),
        toolCallLine,
        chunk('iro-secret-123 suffix'),
        JSON.stringify({ type: 'runFinished', data: { sessionId, stopReason: 'end_turn' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream, kiroApiKey: 'kiro-secret-123', sessionId });

    expect(result.status).toBe('done');
    expect(result.content).toBe(' suffix');
    expect(JSON.stringify(onStream.mock.calls)).not.toContain('iro-secret-123');
    const streamedText = onStream.mock.calls
      .filter(([event]) => event.type === 'text')
      .map(([event]) => (event.data as { text: string }).text)
      .join('');
    expect(streamedText).toBe('prefix [REDACTED] suffix');
  });

  // キー設定時でも、ツールイベントの前の進捗本文はツールより先に届く —
  // チャンク末尾の保留がツールイベントを追い越してはいけない。
  it('Given an API key and text around a tool call on a successful run, When called, Then progress text reaches the stream before the tool events', async () => {
    mockSpawnWithScenario({
      stdout: [
        chunk('Checking'),
        toolCallLine,
        JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: { message: 'ok' } } } }),
        chunk('Done'),
        JSON.stringify({ type: 'runFinished', data: { sessionId, stopReason: 'end_turn' } }),
        '',
      ].join('\n'),
      code: 0,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream, kiroApiKey: 'kiro-secret-123', sessionId });

    expect(result.status).toBe('done');
    const emitted = onStream.mock.calls.map(([event]) =>
      event.type === 'text' ? (event.data as { text: string }).text : event.type);
    const toolUseIndex = emitted.indexOf('tool_use');
    const toolResultIndex = emitted.indexOf('tool_result');
    const preToolText = emitted.slice(0, toolUseIndex).filter((item) => item !== 'tool_use').join('');
    const postToolText = emitted.slice(toolResultIndex + 1, -1).join('');
    expect(toolUseIndex).toBeGreaterThanOrEqual(0);
    expect(toolResultIndex).toBeGreaterThan(toolUseIndex);
    expect(preToolText).toBe('Checking');
    expect(postToolText).toBe('Done');
  });

  // JSONL に解釈できない平文 stdout は API キーを含み得る。失敗経路では
  // text イベントとして流さず、マスク済みのプロセス診断として届ける。
  it('Given plaintext stdout embedding the API key on a non-zero exit, When called, Then does not stream raw text and masks the key in the diagnostic', async () => {
    mockSpawnWithScenario({
      stdout: 'token kiro-secret-123 was rejected by the server',
      code: 1,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream, kiroApiKey: 'kiro-secret-123' });

    expect(result.status).toBe('error');
    expect(result.error).toContain('code 1');
    expect(result.error).toContain('[REDACTED]');
    expect(result.error).not.toContain('kiro-secret-123');
    const emitted = onStream.mock.calls.map(([event]) => event.type);
    expect(emitted).toEqual(['result']);
    const resultEvent = onStream.mock.calls.at(-1)?.[0] as { data: { error?: string } };
    expect(resultEvent.data.error).not.toContain('kiro-secret-123');
    expect(resultEvent.data.error).toContain('[REDACTED]');
  });

  // runError の message には CLI 側がエラー文をそのまま乗せることがあり、
  // API キーを含み得る。終了コード 0 / 非ゼロのどちらの経路でも、ストリームの
  // result イベントと返り値の error の両方がマスク済みであることを確認する。
  it.each([0, 1])('Given a runError message embedding the API key (exit %i), When called, Then the key is masked in the stream and the response', async (code) => {
    mockSpawnWithScenario({
      stdout: [
        JSON.stringify({ type: 'runStarted', data: { sessionId, engine: 'v3' } }),
        JSON.stringify({ type: 'runError', data: { sessionId, stage: 'auth', message: 'Rejected API key kiro-secret-123 for model', errorType: 'Auth' } }),
        '',
      ].join('\n'),
      code,
    });

    const onStream = vi.fn();
    const result = await callKiro('coder', 'say hi', { cwd: '/repo', onStream, kiroApiKey: 'kiro-secret-123' });

    expect(result.status).toBe('error');
    expect(result.error).not.toContain('kiro-secret-123');
    expect(result.error).toContain('[REDACTED]');
    const resultEvent = onStream.mock.calls.at(-1)?.[0] as { data: { error?: string } };
    expect(resultEvent.data.error).not.toContain('kiro-secret-123');
    expect(resultEvent.data.error).toContain('[REDACTED]');
  });

  it('Given a failed ACP tool_call_update, When called, Then marks the tool_result as an error', async () => {
    const failedTool = [
      JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-9', title: 'write', kind: 'edit', rawInput: { path: 'a.ts' } } } }),
      JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-9', status: 'failed', rawOutput: { message: 'denied' } } } }),
      JSON.stringify({ type: 'runFinished', data: { sessionId, status: 'success', finalText: 'blocked' } }),
      '',
    ].join('\n');
    mockSpawnWithScenario({ stdout: failedTool, code: 0 });

    const onStream = vi.fn();
    await callKiro('coder', 'write a.ts', { cwd: '/repo', onStream });

    expect(onStream).toHaveBeenCalledWith({
      type: 'tool_result',
      data: { id: 'tc-9', content: 'denied', isError: true },
    });
  });
});
