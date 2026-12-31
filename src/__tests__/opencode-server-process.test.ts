vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withExecutionSecrets } from '../shared/utils/execution-secrets.js';

const { crossSpawnMock, createClientMock } = vi.hoisted(() => ({
  crossSpawnMock: vi.fn(),
  createClientMock: vi.fn(),
}));

vi.unmock('../infra/opencode/server-process.js');

vi.mock('../shared/utils/spawn.js', () => ({
  crossSpawn: crossSpawnMock,
}));

vi.mock('@opencode/client', () => ({ OpenCode: { make: createClientMock } }));

interface TestChildProcess {
  child: ChildProcess;
  stdin: EventEmitter;
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
}

interface MutableChildProcessState {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: (signal?: number | NodeJS.Signals) => boolean;
}

function createTestChildProcess(markTerminatedOnSigterm = true): TestChildProcess {
  const stdin = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const rawChild = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    pid: 12345,
    exitCode: null,
    signalCode: null,
  });
  const state = rawChild as unknown as MutableChildProcessState;
  const kill = vi.fn((signal?: number | NodeJS.Signals) => {
    if ((markTerminatedOnSigterm && signal === 'SIGTERM') || signal === 'SIGKILL') {
      state.signalCode = signal;
      queueMicrotask(() => rawChild.emit('exit', null, signal));
    }
    return true;
  });
  state.kill = kill;
  return {
    child: rawChild as unknown as ChildProcess,
    stdin,
    stdout,
    stderr,
    kill,
  };
}

function emitExit(testChild: TestChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
  const state = testChild.child as unknown as MutableChildProcessState;
  state.exitCode = code;
  state.signalCode = signal;
  testChild.child.emit('exit', code, signal);
}

async function getStartOpenCodeServer(): Promise<typeof import('../infra/opencode/server-process.js').startOpenCodeServer> {
  const module = await import('../infra/opencode/server-process.js');
  return module.startOpenCodeServer;
}

function startOptions(timeoutMs = 100): {
  runtime: import('../infra/opencode/runtime.js').OpenCodeRuntime;
  port: number;
  timeoutMs: number;
  config: Record<string, unknown>;
} {
  return {
    runtime: { command: 'opencode', version: 'opencode v2.0.18' },
    port: 62000,
    timeoutMs,
    config: { model: 'opencode/model' },
  };
}

async function expectPromisePending(promise: Promise<unknown>): Promise<void> {
  let settled = false;
  void promise.then(
    () => { settled = true; },
    () => { settled = true; },
  );
  await Promise.resolve();
  expect(settled).toBe(false);
}

function splitAtFirstByteOfUtf8Character(text: string, character: string): [Buffer, Buffer] {
  const bytes = Buffer.from(text, 'utf8');
  const index = bytes.indexOf(Buffer.from(character, 'utf8'));
  if (index < 0) {
    throw new Error(`test fixture does not contain ${character}`);
  }
  return [bytes.subarray(0, index + 1), bytes.subarray(index + 1)];
}

describe('OpenCode server process', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    crossSpawnMock.mockReset();
    createClientMock.mockReset();
  });

  it('should pass repository identity to the server child without changing the parent environment', async () => {
    const testChild = createTestChildProcess();
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});

    const originalGhRepo = process.env.GH_REPO;
    let closeServer: (() => Promise<void>) | undefined;
    process.env.GH_REPO = 'ambient/repo';
    try {
      const startOpenCodeServer = await getStartOpenCodeServer();
      const startPromise = startOpenCodeServer({
        ...startOptions(),
        childProcessEnv: { GH_REPO: 'child/repo' },
      });
      testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
      const server = await startPromise;
      closeServer = server.close;

      expect(crossSpawnMock).toHaveBeenCalledWith(
        'opencode',
        ['serve', '--hostname=127.0.0.1', '--port=62000'],
        expect.objectContaining({ env: expect.objectContaining({ GH_REPO: 'child/repo' }) }),
      );
      expect(process.env.GH_REPO).toBe('ambient/repo');
    } finally {
      try {
        await closeServer?.();
      } finally {
        if (originalGhRepo === undefined) delete process.env.GH_REPO;
        else process.env.GH_REPO = originalGhRepo;
      }
    }
  });

  it('passes native MCP credentials only to the OpenCode process environment', async () => {
    const child = createTestChildProcess();
    crossSpawnMock.mockReturnValue(child.child);
    createClientMock.mockReturnValue({});
    const secret = 'fixture-opencode-native-credential';
    const key = 'TAKT_MCP_CREDENTIAL_fixture';
    const startOpenCodeServer = await getStartOpenCodeServer();

    const started = startOpenCodeServer({ ...startOptions(), mcpEnvironment: { [key]: secret } });
    child.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
    const server = await started;
    try {
      const env = crossSpawnMock.mock.calls[0]?.[2]?.env as Record<string, string> | undefined;
      expect(env?.[key] === secret).toBe(true);
      expect(env?.OPENCODE_CONFIG_CONTENT?.includes(secret)).toBe(false);
      expect(Object.hasOwn(process.env, key)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('should preserve a multibyte startup output character split across chunk boundaries', async () => {
    const testChild = createTestChildProcess();
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});

    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer(startOptions());
    const output = '起動に失敗しました: ファイルを書く\n';
    const [first, second] = splitAtFirstByteOfUtf8Character(output, '書');
    const rejection = expect(startPromise).rejects.toThrow('起動に失敗しました: ファイルを書く');

    testChild.stderr.emit('data', first);
    testChild.stderr.emit('data', second);
    emitExit(testChild, 1, null);

    await rejection;
  });

  it.each(['stdin', 'stdout', 'stderr'] as const)(
    'should report a %s EPIPE after startup through onError',
    async (streamName) => {
      const testChild = createTestChildProcess();
      const client = {};
      crossSpawnMock.mockReturnValue(testChild.child);
      createClientMock.mockReturnValue(client);

      const startOpenCodeServer = await getStartOpenCodeServer();
      const startPromise = startOpenCodeServer(startOptions());
      testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
      const server = await startPromise;
      const errors: Error[] = [];
      server.onError((error) => errors.push(error));

      const stream = testChild[streamName];
      stream.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));

      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).toBe(`OpenCode server ${streamName} stream failed: write EPIPE`);

      await server.close();
    },
  );

  it('should include recent post-startup output in an unexpected exit error', async () => {
    const testChild = createTestChildProcess();
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});

    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer(startOptions());
    testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
    const server = await startPromise;
    const errors: Error[] = [];
    server.onError((error) => errors.push(error));

    testChild.stderr.emit('data', 'FATAL: model backend unreachable\n');
    testChild.child.emit('exit', 1, null);

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain('FATAL: model backend unreachable');
    await server.close();
  });

  it('should not finalize a multibyte output character on exit before the remaining bytes arrive', async () => {
    const testChild = createTestChildProcess();
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});

    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer(startOptions());
    testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
    const server = await startPromise;
    const errors: Error[] = [];
    server.onError((error) => errors.push(error));
    const write = vi.spyOn(StringDecoder.prototype, 'write');
    const end = vi.spyOn(StringDecoder.prototype, 'end');

    try {
      const output = 'fatal: ファイルを書く\n';
      const [first, second] = splitAtFirstByteOfUtf8Character(output, '書');
      testChild.stderr.emit('data', first);
      emitExit(testChild, 1, null);

      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).not.toContain('\uFFFD');
      expect(end).not.toHaveBeenCalled();

      testChild.stderr.emit('data', second);
      testChild.stderr.emit('end');
      testChild.child.emit('close', 1, null);

      const decoded = write.mock.results.map((result) => String(result.value)).join('');
      expect(decoded).toContain('書');
      expect(decoded).not.toContain('\uFFFD');
      expect(end).toHaveBeenCalled();
    } finally {
      write.mockRestore();
      end.mockRestore();
      await server.close();
    }
  });

  it('should keep only the bounded tail of post-startup output in an exit error', async () => {
    const testChild = createTestChildProcess();
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});

    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer(startOptions());
    testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
    const server = await startPromise;
    const errors: Error[] = [];
    server.onError((error) => errors.push(error));

    testChild.stderr.emit('data', `OLD-HEAD ${'x'.repeat(2100)}`);
    testChild.stderr.emit('data', 'RECENT-TAIL\n');
    testChild.child.emit('exit', 1, null);

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).not.toContain('OLD-HEAD');
    expect(errors[0]?.message).toContain('RECENT-TAIL');
    await server.close();
  });

  it('should wait for a complete stdout line before parsing a server URL', async () => {
    const testChild = createTestChildProcess();
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});

    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer(startOptions());
    testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000');
    await expectPromisePending(startPromise);

    testChild.stdout.emit('data', '\n');
    const server = await startPromise;

    expect(createClientMock).toHaveBeenCalledWith({
      baseUrl: 'http://127.0.0.1:62000', headers: { Authorization: expect.stringMatching(/^Basic /) },
    });
    await server.close();
  });

  it('should wait for the rest of an incomplete listening line instead of failing', async () => {
    const testChild = createTestChildProcess();
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});

    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer(startOptions());
    testChild.stdout.emit('data', 'server listening');
    await expectPromisePending(startPromise);

    testChild.stdout.emit('data', ' on http://127.0.0.1:62000\n');
    const server = await startPromise;

    expect(createClientMock).toHaveBeenCalledWith({
      baseUrl: 'http://127.0.0.1:62000', headers: { Authorization: expect.stringMatching(/^Basic /) },
    });
    await server.close();
  });

  it('should sanitize server output included in a startup failure', async () => {
    const testChild = createTestChildProcess();
    const secret = 'server-output-api-key-secret';
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});

    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer(startOptions());
    testChild.stderr.emit('data', `server config: apiKey=${secret}\n`);
    emitExit(testChild, 1, null);

    const error = await startPromise.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('[REDACTED]');
    expect((error as Error).message).not.toContain(secret);
  });

  it.each([
    { phase: 'startup', encoding: 'raw' },
    { phase: 'runtime', encoding: 'raw' },
    { phase: 'runtime', encoding: 'URL' },
  ])('redacts a split $encoding credential at the output tail boundary on $phase exit', async ({ phase, encoding }) => {
    const testChild = createTestChildProcess();
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});
    const credential = encoding === 'URL' ? `${'/'.repeat(96)}private-value-abcdef` : 'fixture-opencode-private-value-abcdef';
    const displayedCredential = encoding === 'URL' ? encodeURIComponent(credential) : credential;
    const firstPart = displayedCredential.slice(0, -12);
    const lastPart = displayedCredential.slice(-12);
    const context = '\nretained diagnostic ';
    const recent = '\nrecent diagnostic\n';
    const tail = `${context}${'.'.repeat(2000 - context.length - recent.length - 12)}${recent}`;
    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer({
      ...startOptions(),
      mcpEnvironment: { TAKT_MCP_CREDENTIAL_fixture: credential },
    });
    if (phase === 'runtime') {
      testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
    }
    const server = phase === 'runtime' ? await startPromise : undefined;
    const errors: unknown[] = [];
    server?.onError((error) => errors.push(error));
    const startupFailure = startPromise.catch((error: unknown) => errors.push(error));

    try {
      testChild.stderr.emit('data', Buffer.from(`old diagnostic ${firstPart}`));
      testChild.stderr.emit('data', Buffer.from(lastPart));
      testChild.stderr.emit('data', Buffer.from(tail));
      emitExit(testChild, 1, null);
      await startupFailure;

      expect(errors).toHaveLength(1);
      const [error] = errors;
      expect(error).toBeInstanceOf(Error);
      const { message } = error as Error;
      expect(message).toContain('retained diagnostic');
      expect(message).toContain('recent diagnostic');
      expect(message).not.toContain('old diagnostic');
      expect(message).not.toContain(lastPart);
    } finally {
      await server?.close();
    }
  });

  it.each([
    { phase: 'startup', crossesBoundary: false },
    { phase: 'startup', crossesBoundary: true },
    { phase: 'runtime', crossesBoundary: false },
    { phase: 'runtime', crossesBoundary: true },
  ])('redacts a literal MCP header on $phase exit (crosses boundary: $crossesBoundary)', async ({ phase, crossesBoundary }) => {
    const testChild = createTestChildProcess();
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});
    const credential = 'fixture-mcp-'.repeat(12) + 'private-tail';
    const suffix = credential.slice(-12);
    const header = `Bearer ${credential}`;
    const recent = '\nrecent diagnostic\n';
    const padding = crossesBoundary ? '.'.repeat(2000 - recent.length - suffix.length) : '';
    const { buildV2ServerConfig } = await import('../infra/opencode/v2-config.js');
    const config = buildV2ServerConfig(undefined, undefined, 'test-plugin', {
      remote: { type: 'remote', url: 'https://example.invalid/mcp', headers: { Authorization: header } },
    });
    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer({ ...startOptions(), config });
    if (phase === 'runtime') {
      testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
    }
    const server = phase === 'runtime' ? await startPromise : undefined;
    const errors: Error[] = [];
    server?.onError((error) => errors.push(error));
    const startupFailure = startPromise.catch((error: Error) => errors.push(error));

    try {
      testChild.stderr.emit('data', Buffer.from(`Authorization: Bearer ${credential.slice(0, -suffix.length)}`));
      testChild.stderr.emit('data', Buffer.from(`${suffix}${padding}${recent}`));
      emitExit(testChild, 1, null);
      await startupFailure;

      expect(errors).toHaveLength(1);
      const diagnostic = errors[0]!.message.split('\nServer output: ')[1];
      expect(diagnostic).toContain(recent);
      expect(diagnostic!.length).toBeLessThanOrEqual(2000);
      expect(diagnostic?.includes(credential) || diagnostic?.includes(suffix)).toBe(false);
      const [, , spawnOptions] = crossSpawnMock.mock.calls[0] as [string, string[], { env: NodeJS.ProcessEnv }];
      expect(JSON.parse(spawnOptions.env.OPENCODE_CONFIG_CONTENT!)).toMatchObject({
        mcp: { servers: { remote: { headers: { Authorization: header } } } },
      });
    } finally {
      await server?.close();
    }
  });

  it.each([
    { phase: 'startup', cookieOutput: 'absent' },
    { phase: 'startup', cookieOutput: 'complete' },
    { phase: 'startup', cookieOutput: 'split' },
    { phase: 'runtime', cookieOutput: 'absent' },
    { phase: 'runtime', cookieOutput: 'complete' },
    { phase: 'runtime', cookieOutput: 'split' },
  ])('preserves ordinary diagnostics on $phase exit with $cookieOutput Cookie output', async ({ phase, cookieOutput }) => {
    const testChild = createTestChildProcess();
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});
    const session = 'fixture-cookie-'.repeat(12) + 'private-tail';
    const suffix = session.slice(-12);
    const cookie = `locale=en; session=${session}`;
    const recent = '\nrecent diagnostic\n';
    const { buildV2ServerConfig } = await import('../infra/opencode/v2-config.js');
    const config = buildV2ServerConfig(undefined, undefined, 'test-plugin', {
      remote: { type: 'remote', url: 'https://example.invalid/mcp', headers: { Cookie: cookie } },
    });
    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer({ ...startOptions(), config });
    if (phase === 'runtime') {
      testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
    }
    const server = phase === 'runtime' ? await startPromise : undefined;
    const errors: Error[] = [];
    server?.onError((error) => errors.push(error));
    const startupFailure = startPromise.catch((error: Error) => errors.push(error));

    try {
      if (cookieOutput === 'complete') {
        testChild.stderr.emit('data', Buffer.from(`Cookie: ${cookie}\nLanguage selected: en\n`));
      } else if (cookieOutput === 'split') {
        testChild.stderr.emit('data', Buffer.from(`Cookie: locale=en; session=${session.slice(0, -suffix.length)}`));
        testChild.stderr.emit('data', Buffer.from(`${suffix}\n${'.'.repeat(2000 - recent.length - suffix.length - 1)}`));
      }
      testChild.stderr.emit('data', Buffer.from(recent));
      emitExit(testChild, 1, null);
      await startupFailure;

      expect(errors).toHaveLength(1);
      const diagnostic = errors[0]!.message.split('\nServer output: ')[1]!;
      expect(diagnostic.endsWith(recent)).toBe(true);
      expect(diagnostic.length).toBeLessThanOrEqual(2000);
      if (cookieOutput !== 'absent') {
        expect(diagnostic).toContain('[REDACTED]');
        expect(diagnostic.includes(suffix) || diagnostic.includes('locale=en')).toBe(false);
      }
      if (cookieOutput === 'complete') {
        expect(diagnostic).toContain('Language selected: [REDACTED]\n');
      }
    } finally {
      await server?.close();
    }
  });

  it('should fail startup when a child stdio stream emits an error', async () => {
    const testChild = createTestChildProcess(false);
    crossSpawnMock.mockReturnValue(testChild.child);

    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer(startOptions());
    const rejection = expect(startPromise).rejects.toThrow(
      'OpenCode server stdin stream failed: startup stdin failed',
    );
    testChild.stdin.emit('error', new Error('startup stdin failed'));

    await expectPromisePending(startPromise);
    expect(testChild.kill).toHaveBeenCalledWith('SIGTERM');
    emitExit(testChild, null, 'SIGTERM');
    await rejection;
  });

  it('should fail startup after the configured timeout', async () => {
    vi.useFakeTimers();
    try {
      const testChild = createTestChildProcess();
      crossSpawnMock.mockReturnValue(testChild.child);

      const startOpenCodeServer = await getStartOpenCodeServer();
      const startPromise = startOpenCodeServer(startOptions(20));
      const rejection = expect(startPromise).rejects.toThrow(
        'Timeout waiting for OpenCode server to start after 20ms',
      );
      await vi.advanceTimersByTimeAsync(20);

      await rejection;
      expect(testChild.kill).toHaveBeenCalledWith('SIGTERM');
    } finally {
      vi.useRealTimers();
    }
  });

  it('should wait for child exit when transport creation fails', async () => {
    vi.useFakeTimers();
    try {
      const testChild = createTestChildProcess(false);
      crossSpawnMock.mockReturnValue(testChild.child);
      createClientMock.mockImplementationOnce(() => {
        throw new Error('transport initialization failed');
      });

      const startOpenCodeServer = await getStartOpenCodeServer();
      const startPromise = startOpenCodeServer(startOptions());
      const rejection = expect(startPromise).rejects.toThrow('transport initialization failed');
      testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');

      await expectPromisePending(startPromise);
      await vi.waitFor(() => expect(testChild.kill).toHaveBeenCalledWith('SIGTERM'));
      await vi.advanceTimersByTimeAsync(500);
      expect(testChild.kill).toHaveBeenCalledWith('SIGKILL');
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('should propagate a child exit after startup through onError', async () => {
    const testChild = createTestChildProcess();
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});

    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer(startOptions());
    testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
    const server = await startPromise;
    const errors: Error[] = [];
    server.onError((error) => errors.push(error));

    emitExit(testChild, 1, null);

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain('OpenCode server exited with code 1');
  });

  it('should not notify listeners for events emitted after close', async () => {
    const testChild = createTestChildProcess();
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});

    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer(startOptions());
    testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
    const server = await startPromise;
    const errors: Error[] = [];
    server.onError((error) => errors.push(error));
    await server.close();

    testChild.stdin.on('error', () => {});
    testChild.stdout.on('error', () => {});
    testChild.stderr.on('error', () => {});
    testChild.child.on('error', () => {});
    testChild.stdin.emit('error', new Error('stdin after close'));
    testChild.stdout.emit('error', new Error('stdout after close'));
    testChild.stderr.emit('error', new Error('stderr after close'));
    testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
    testChild.child.emit('error', new Error('child after close'));
    testChild.child.emit('exit', 1, null);

    expect(errors).toHaveLength(0);
  });

  it('should wait for child exit before resolving close and escalate after 500ms when SIGTERM is ignored', async () => {
    vi.useFakeTimers();
    try {
      const testChild = createTestChildProcess(false);
      crossSpawnMock.mockReturnValue(testChild.child);
      createClientMock.mockReturnValue({});

      const startOpenCodeServer = await getStartOpenCodeServer();
      const startPromise = startOpenCodeServer(startOptions());
      testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
      const server = await startPromise;
      testChild.kill.mockImplementation(() => true);
      const closePromise = server.close();
      const duplicateClosePromise = server.close();

      expect(testChild.kill).toHaveBeenCalledWith('SIGTERM');
      expect(testChild.kill).toHaveBeenCalledTimes(1);
      await expectPromisePending(closePromise);
      await expectPromisePending(duplicateClosePromise);
      await vi.advanceTimersByTimeAsync(500);
      expect(testChild.kill).toHaveBeenCalledWith('SIGKILL');
      expect(testChild.kill).toHaveBeenCalledTimes(2);
      await expectPromisePending(closePromise);
      await expectPromisePending(duplicateClosePromise);

      emitExit(testChild, null, 'SIGKILL');
      await Promise.all([closePromise, duplicateClosePromise]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should wait for a SIGTERM-responsive child exit before resolving close', async () => {
    const testChild = createTestChildProcess(false);
    crossSpawnMock.mockReturnValue(testChild.child);
    createClientMock.mockReturnValue({});

    const startOpenCodeServer = await getStartOpenCodeServer();
    const startPromise = startOpenCodeServer(startOptions());
    testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
    const server = await startPromise;
    const closePromise = server.close();

    expect(testChild.kill).toHaveBeenCalledWith('SIGTERM');
    await expectPromisePending(closePromise);
    emitExit(testChild, null, 'SIGTERM');
    await closePromise;
    expect(testChild.kill).not.toHaveBeenCalledWith('SIGKILL');
  });

  it.each([
    ['exit state is updated before kill returns and the event follows later', 'state-before-return'],
    ['exit state is updated after kill returns without an event yet', 'state-after-return'],
    ['the exit event arrives in the next event-loop turn', 'next-turn'],
    ['the exit event arrives after the first confirmation check', 'second-check'],
    ['no exit confirmation arrives', 'none'],
  ] as const)(
    'should settle SIGKILL false based on child exit confirmation when %s',
    async (_description, confirmation) => {
      vi.useFakeTimers();
      try {
        const testChild = createTestChildProcess(false);
        const state = testChild.child as unknown as MutableChildProcessState;
        const events: string[] = [];
        testChild.kill.mockImplementation((signal?: number | NodeJS.Signals) => {
          if (signal !== 'SIGKILL') return true;
          const emitConfirmedExit = (): void => {
            state.signalCode = 'SIGKILL';
            events.push('exit-state-updated');
            events.push('exit-event');
            testChild.child.emit('exit', null, 'SIGKILL');
          };
          if (confirmation === 'state-before-return') {
            state.signalCode = 'SIGKILL';
            events.push('exit-state-updated-before-return');
            events.push('sigkill-return-false');
            setTimeout(() => {
              events.push('exit-event');
              testChild.child.emit('exit', null, 'SIGKILL');
            }, 1);
          } else if (confirmation === 'state-after-return') {
            events.push('sigkill-return-false');
            setTimeout(() => {
              state.signalCode = 'SIGKILL';
              events.push('exit-state-updated-after-return');
            }, 0);
          } else if (confirmation === 'next-turn') {
            events.push('sigkill-return-false');
            setImmediate(emitConfirmedExit);
          } else if (confirmation === 'second-check') {
            events.push('sigkill-return-false');
            setTimeout(() => setTimeout(emitConfirmedExit, 0), 0);
          } else {
            events.push('sigkill-return-false');
          }
          return false;
        });
        crossSpawnMock.mockReturnValue(testChild.child);
        createClientMock.mockReturnValue({});

        const startOpenCodeServer = await getStartOpenCodeServer();
        const startPromise = startOpenCodeServer(startOptions());
        testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
        const server = await startPromise;
        const exitListenerCountBeforeClose = testChild.child.listenerCount('exit');
        const closePromise = server.close();
        void closePromise.then(
          () => events.push('close-resolved'),
          () => events.push('close-rejected'),
        );

        expect(testChild.kill).toHaveBeenCalledWith('SIGTERM');
        await expectPromisePending(closePromise);
        await vi.advanceTimersByTimeAsync(500);
        expect(testChild.kill).toHaveBeenCalledWith('SIGKILL');

        if (confirmation === 'state-before-return') {
          await expect(closePromise).resolves.toBeUndefined();
          expect(events.indexOf('exit-state-updated-before-return'))
            .toBeLessThan(events.indexOf('sigkill-return-false'));
          await vi.runOnlyPendingTimersAsync();
          expect(events.indexOf('close-resolved')).toBeLessThan(events.indexOf('exit-event'));
        } else {
          await vi.runOnlyPendingTimersAsync();
          await vi.runOnlyPendingTimersAsync();
        }

        if (confirmation === 'none') {
          await expect(closePromise).rejects.toThrow('Failed to terminate the OpenCode server process');
          expect(events).toContain('close-rejected');
          expect(events.indexOf('sigkill-return-false')).toBeLessThan(events.indexOf('close-rejected'));
        } else if (confirmation === 'state-before-return') {
          expect(events.indexOf('exit-state-updated-before-return'))
            .toBeLessThan(events.indexOf('sigkill-return-false'));
        } else if (confirmation === 'state-after-return') {
          await expect(closePromise).resolves.toBeUndefined();
          expect(events.indexOf('sigkill-return-false'))
            .toBeLessThan(events.indexOf('exit-state-updated-after-return'));
          expect(events.indexOf('exit-state-updated-after-return'))
            .toBeLessThan(events.indexOf('close-resolved'));
        } else {
          await expect(closePromise).resolves.toBeUndefined();
          expect(events.indexOf('sigkill-return-false')).toBeLessThan(events.indexOf('exit-state-updated'));
          expect(events.indexOf('exit-state-updated')).toBeLessThan(events.indexOf('exit-event'));
          expect(events.indexOf('exit-event')).toBeLessThan(events.indexOf('close-resolved'));
        }
        expect(testChild.child.listenerCount('exit')).toBe(exitListenerCountBeforeClose - 1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('should wait for child exit confirmation after SIGKILL throws', async () => {
    vi.useFakeTimers();
    try {
      const testChild = createTestChildProcess(false);
      const state = testChild.child as unknown as MutableChildProcessState;
      testChild.kill.mockImplementation((signal?: number | NodeJS.Signals) => {
        if (signal === 'SIGKILL') {
          setImmediate(() => {
            state.signalCode = 'SIGKILL';
            testChild.child.emit('exit', null, 'SIGKILL');
          });
          throw new Error('SIGKILL failed after child exit began');
        }
        return true;
      });
      crossSpawnMock.mockReturnValue(testChild.child);
      createClientMock.mockReturnValue({});

      const startOpenCodeServer = await getStartOpenCodeServer();
      const startPromise = startOpenCodeServer(startOptions());
      testChild.stdout.emit('data', 'server listening on http://127.0.0.1:62000\n');
      const server = await startPromise;
      const closePromise = server.close();

      await vi.advanceTimersByTimeAsync(500);
      await vi.runOnlyPendingTimersAsync();

      await expect(closePromise).resolves.toBeUndefined();
      expect(testChild.child.listenerCount('exit')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
