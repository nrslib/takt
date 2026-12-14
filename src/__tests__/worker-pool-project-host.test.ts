import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import { BuiltinProjectHost } from '../infra/worker-pool/projectHost.js';
import { installDaemonErrorLog } from '../infra/daemon/diagnostics.js';
import { ProjectRequestSchema, ProjectReplySchema } from '../core/worker-pool/projectProtocol.js';
import { deferred } from './helpers/controlledDaemon.js';

const doubles = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('../shared/utils/spawn.js', () => ({ spawnManagedProcess: doubles.spawn }));
beforeEach(() => { vi.resetAllMocks(); });

function fixture() {
  const exited = deferred<{ code: number; signal: null }>();
  const child = Object.assign(new EventEmitter(), { pid: 42, connected: true,
    stderr: new EventEmitter(),
    send: vi.fn((request: { kind: string; id: string }, callback: (error: Error | null) => void) => {
      callback(null);
      if (request.kind === 'shutdown') exited.resolve({ code: 0, signal: null });
    }),
  });
  const terminate = vi.fn(async () => {});
  doubles.spawn.mockReturnValue({ child, waitForExit: () => exited.promise, terminate });
  const finished = vi.fn();
  const host = new BuiltinProjectHost('/project', '/config', finished);
  return { host, child, terminate, finished, exited };
}

it('validates the local protocol and rejects extra fields and invalid responses', () => {
  expect(ProjectRequestSchema.safeParse({ kind: 'start', id: '1', taskName: '', workerName: 'builtin' }).success).toBe(false);
  expect(ProjectRequestSchema.safeParse({ kind: 'start', id: '1', taskName: 'a', workerName: 'builtin', queue: ['b'] }).success).toBe(false);
  expect(ProjectReplySchema.safeParse({ kind: 'snapshot', id: '1', work: { concurrency: 0, available: true, tasks: [] } }).success).toBe(false);
});

it('correlates snapshots and claims and emits completion separately', async () => {
  const f = fixture();
  try {
    const inspected = f.host.inspect();
    const request = f.child.send.mock.calls[0]![0];
    expect(request).toMatchObject({ kind: 'inspect' });
    f.child.emit('message', { kind: 'snapshot', id: request.id, work: { concurrency: 3, available: true, tasks: [] } });
    await expect(inspected).resolves.toEqual({ concurrency: 3, available: true, tasks: [] });
    const started = f.host.start('a', 'builtin');
    const start = f.child.send.mock.calls[1]![0];
    expect(start).toMatchObject({ kind: 'start', taskName: 'a', workerName: 'builtin' });
    f.child.emit('message', { kind: 'started', id: start.id, result: { kind: 'started' } });
    await expect(started).resolves.toEqual({ kind: 'started' });
    f.child.emit('message', { kind: 'finished', taskName: 'a' });
    expect(f.finished).toHaveBeenCalledExactlyOnceWith('a');
  } finally { await f.host.close(); }
  expect(f.terminate).toHaveBeenCalled();
});

it('transfers the candidate origin from the project reply to the dispatcher snapshot', async () => {
  const f = fixture();
  const work = { concurrency: 2, available: true, tasks: [
    { taskName: 'shared', mergeTask: false, origin: 'https://example.com/team/repository.git' },
    { taskName: 'local-only', mergeTask: false },
  ] };
  try {
    const reply = ProjectReplySchema.parse({ kind: 'snapshot', id: 'check', work });
    const inspected = f.host.inspect();
    const request = f.child.send.mock.calls[0]![0];
    f.child.emit('message', { ...reply, id: request.id });
    await expect(inspected).resolves.toEqual(work);
  } finally { await f.host.close(); }
});

it('preserves a multibyte stderr character split across chunk boundaries', async () => {
  const f = fixture();
  try {
    const inspected = f.host.inspect();
    const rejection = expect(inspected).rejects.toThrow('ファイルを書く');
    const output = 'worker failed: ファイルを書く\n';
    const bytes = Buffer.from(output, 'utf8');
    const index = bytes.indexOf(Buffer.from('書', 'utf8'));

    f.child.stderr.emit('data', bytes.subarray(0, index + 1));
    f.child.stderr.emit('data', bytes.subarray(index + 1));
    f.exited.resolve({ code: 1, signal: null });

    await rejection;
  } finally { await f.host.close(); }
});

it('does not finalize a split multibyte stderr character when the process exits', async () => {
  const diagnostics = vi.fn(async (_message: string) => {});
  const restore = installDaemonErrorLog(diagnostics);
  const terminated = deferred<void>();
  try {
    const f = fixture();
    f.terminate.mockImplementation(() => terminated.promise);
    const inspected = f.host.inspect().catch((error: unknown) => error);
    const output = 'worker failed: ファイルを書く\n';
    const bytes = Buffer.from(output, 'utf8');
    const index = bytes.indexOf(Buffer.from('書', 'utf8'));

    f.child.stderr.emit('data', bytes.subarray(0, index + 1));
    f.exited.resolve({ code: 1, signal: null });
    await vi.waitFor(() => expect(f.terminate).toHaveBeenCalled());

    const exitDiagnostic = diagnostics.mock.calls
      .map(([message]) => message)
      .find((message) => message.includes('exited (code=1'));
    expect(exitDiagnostic).toBeDefined();
    expect(exitDiagnostic).not.toContain('\uFFFD');

    f.child.stderr.emit('data', bytes.subarray(index + 1));
    f.child.stderr.emit('end');
    f.child.emit('close', 1, null);
    terminated.resolve();

    const error = await inspected;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain('\uFFFD');
    const finalDiagnostic = diagnostics.mock.calls
      .map(([message]) => message)
      .find((message) => message.includes('ファイルを書く'));
    expect(finalDiagnostic).toBeDefined();
    expect(finalDiagnostic).not.toContain('\uFFFD');
  } finally { restore(); }
});

it('retains occupied slots until the exited process tree has terminated', async () => {
  const f = fixture();
  const terminated = deferred<void>();
  f.terminate.mockImplementation(() => terminated.promise);
  const snapshot = f.host.inspect();
  const rejected = expect(snapshot).rejects.toThrow('exited');
  f.exited.resolve({ code: 1, signal: null });
  await vi.waitFor(() => expect(f.terminate).toHaveBeenCalled());
  expect(f.finished).not.toHaveBeenCalled();
  terminated.resolve();
  await rejected;
  expect(f.finished).toHaveBeenCalledExactlyOnceWith();
  await f.host.close();
  await expect(f.host.start('a', 'builtin')).rejects.toThrow('closed');
});

it.each(['process exit', 'wait failure'] as const)('settles pending requests when process cleanup fails after %s', async (cause) => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    const exitError = new Error('child process error');
    const cleanupError = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    f.terminate.mockRejectedValue(cleanupError);
    const pending = f.host.inspect().catch((error: unknown) => error);

    if (cause === 'process exit') f.exited.resolve({ code: 1, signal: null });
    else f.exited.reject(exitError);

    await expect(f.host.close()).rejects.toBe(cleanupError);
    expect(f.finished).toHaveBeenCalledExactlyOnceWith();
    if (cause === 'wait failure') expect(await pending).toBe(exitError);
    else expect(await pending).toBeInstanceOf(Error);
    await expect(f.host.start('a', 'builtin')).rejects.toThrow('closed');
  } finally { vi.useRealTimers(); }
});

it('settles pending requests when forced cleanup fails before the process exits', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    const cleanupError = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    f.terminate.mockRejectedValue(cleanupError);
    const pending = f.host.inspect().catch((error: unknown) => error);
    f.child.connected = false;
    const closed = expect(f.host.close()).rejects.toBe(cleanupError);

    await vi.advanceTimersByTimeAsync(5_000);

    await closed;
    expect(f.finished).toHaveBeenCalledExactlyOnceWith();
    expect(await pending).toBe(cleanupError);
    f.exited.resolve({ code: 0, signal: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finished).toHaveBeenCalledExactlyOnceWith();
  } finally { vi.useRealTimers(); }
});

it.each(['timeout', 'send callback error', 'send exception'] as const)('preserves the request failure and reports cleanup failure after %s', async (cause) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const diagnostics = vi.fn(async (_message: string) => {});
  const restore = installDaemonErrorLog(diagnostics);
  try {
    const f = fixture();
    const sendError = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    const cleanupError = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    f.terminate.mockRejectedValue(cleanupError);
    f.child.send.mockImplementation((request, callback) => {
      if (request.kind === 'shutdown' || cause === 'timeout') callback(null);
      else if (cause === 'send exception') throw sendError;
      else callback(sendError);
    });

    const pending = f.host.inspect().catch((error: unknown) => error);
    if (cause === 'timeout') await vi.advanceTimersByTimeAsync(120_000);
    const reason = cause === 'timeout' ? 'timed out' : sendError.message;
    const requestDiagnostic = diagnostics.mock.calls.find(([message]) => message.includes(reason))?.[0];

    await vi.advanceTimersByTimeAsync(5_000);

    expect(requestDiagnostic).toEqual(expect.stringContaining('inspect'));
    expect(requestDiagnostic).toEqual(expect.stringContaining('/project'));
    expect(requestDiagnostic).toEqual(expect.stringContaining('pid=42'));
    expect(requestDiagnostic).toEqual(expect.stringContaining(cause === 'timeout' ? 'elapsedMs=120000' : 'elapsedMs=0'));
    expect(diagnostics).toHaveBeenCalledWith(expect.stringContaining(cleanupError.message));
    if (cause === 'timeout') expect(await pending).toEqual(expect.objectContaining({ message: expect.stringContaining(reason) }));
    else expect(await pending).toBe(sendError);
  } finally {
    restore();
    vi.useRealTimers();
  }
});

it('does not close the worker when a single inspect or waiting request exceeds 30 seconds', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const f = fixture();
    const closeSpy = vi.spyOn(f.host, 'close');
    const inspected = f.host.inspect();
    const waiting = f.host.setWaitingReasons([]);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(closeSpy).not.toHaveBeenCalled();
    expect(f.child.send).toHaveBeenCalledTimes(2);
    const [inspect, wait] = f.child.send.mock.calls.map(([request]) => request);
    f.child.emit('message', { kind: 'snapshot', id: inspect.id, work: { concurrency: 1, available: true, tasks: [] } });
    f.child.emit('message', { kind: 'updated', id: wait.id });
    await expect(inspected).resolves.toEqual({ concurrency: 1, available: true, tasks: [] });
    await expect(waiting).resolves.toEqual({ kind: 'updated' });
    expect(closeSpy).not.toHaveBeenCalled();
    await f.host.close();
  } finally { vi.useRealTimers(); }
});

it('keeps the 30 second deadline for start requests', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  try {
    const f = fixture();
    const started = f.host.start('a', 'builtin').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await started).toEqual(expect.objectContaining({ message: expect.stringContaining('timed out') }));
    await vi.advanceTimersByTimeAsync(5_000);
  } finally { vi.useRealTimers(); }
});

it.each(['disconnect', 'process exit', 'wait failure'] as const)('diagnoses requests interrupted by %s even if cleanup fails', async (cause) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const diagnostics = vi.fn(async (_message: string) => {});
  const restore = installDaemonErrorLog(diagnostics);
  try {
    const f = fixture();
    const waitError = new Error('child wait failed');
    const cleanupError = new Error('kill EPERM');
    f.terminate.mockRejectedValue(cleanupError);
    const result = f.host.inspect().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_250);

    if (cause === 'process exit') f.exited.resolve({ code: 1, signal: null });
    else if (cause === 'wait failure') f.exited.reject(waitError);
    else {
      f.child.connected = false;
      f.child.emit('disconnect');
    }
    await vi.advanceTimersByTimeAsync(cause === 'disconnect' ? 5_000 : 0);

    const reason = cause === 'process exit' ? 'exited (code=1' : cause === 'wait failure' ? waitError.message : 'disconnected';
    const requestDiagnostic = diagnostics.mock.calls.find(([message]) => message.includes(reason))?.[0];
    expect(requestDiagnostic).toEqual(expect.stringContaining('inspect'));
    expect(requestDiagnostic).toEqual(expect.stringContaining('/project'));
    expect(requestDiagnostic).toEqual(expect.stringContaining('pid=42'));
    expect(requestDiagnostic).toEqual(expect.stringContaining('elapsedMs=1250'));
    expect(diagnostics).toHaveBeenCalledWith(expect.stringContaining(cleanupError.message));
    expect(await result).toEqual(expect.objectContaining({ message: expect.stringContaining(reason) }));
  } finally {
    restore();
    vi.useRealTimers();
  }
});

it('does not report the IPC disconnect triggered by graceful shutdown as a failure', async () => {
  const diagnostics = vi.fn(async (_message: string) => {});
  const restore = installDaemonErrorLog(diagnostics);
  try {
    const f = fixture();
    f.child.send.mockImplementation((request, callback) => {
      callback(null);
      if (request.kind !== 'shutdown') return;
      f.child.connected = false;
      f.child.emit('disconnect');
      f.exited.resolve({ code: 0, signal: null });
    });
    const result = f.host.inspect().catch((error: unknown) => error);

    await f.host.close();

    expect(await result).toBeInstanceOf(Error);
    expect(f.finished).toHaveBeenCalledExactlyOnceWith();
    expect(diagnostics).not.toHaveBeenCalled();
  } finally { restore(); }
});

it('propagates an error reply without inventing a successful claim', async () => {
  const f = fixture();
  try {
    const started = f.host.start('a', 'builtin');
    const rejected = expect(started).rejects.toThrow('claim failed');
    f.child.emit('message', { kind: 'error', id: f.child.send.mock.calls[0]![0].id, message: 'claim failed' });
    await rejected;
    expect(f.finished).not.toHaveBeenCalled();
  } finally { await f.host.close(); }
});

it.each([
  { kind: 'declined' }, { kind: 'preparation_failed', message: 'provider unavailable' },
  { kind: 'claim_retry', retryAt: 5000 },
] as const)('returns $kind without closing the host or holding the request open', async (result) => {
  const f = fixture();
  try {
    const started = f.host.start('b', 'builtin');
    f.child.emit('message', { kind: 'started', id: f.child.send.mock.calls[0]![0].id, result });
    await expect(started).resolves.toEqual(result);
    expect(f.terminate).not.toHaveBeenCalled();
    expect(f.finished).not.toHaveBeenCalled();
    const update = f.host.setWaitingReasons([{ taskName: 'b', reason: 'Waiting for an available worker slot' }]);
    expect(f.child.send.mock.calls[1]![0]).toMatchObject({ kind: 'waiting', reasons: [{ taskName: 'b', reason: expect.any(String) }] });
    f.child.emit('message', { kind: 'updated', id: f.child.send.mock.calls[1]![0].id });
    await update;
  } finally { await f.host.close(); }
});

it('rejects pending work after a failed spawn without trying to terminate a missing PID', async () => {
  const child = Object.assign(new EventEmitter(), { pid: undefined, connected: false, send: vi.fn() });
  const terminate = vi.fn();
  doubles.spawn.mockReturnValue({ child, waitForExit: async () => { throw new Error('spawn failed'); }, terminate });
  const finished = vi.fn();
  const host = new BuiltinProjectHost('/project', '/config', finished);
  await vi.waitFor(() => expect(finished).toHaveBeenCalledExactlyOnceWith());
  await expect(host.start('a', 'builtin')).rejects.toThrow('closed');
  await host.close();
  expect(terminate).not.toHaveBeenCalled();
});

it.each(['inspect', 'waiting'] as const)('returns acquisition retry from %s without a successful snapshot or update', async (operation) => {
  const f = fixture();
  try {
    const result = operation === 'inspect' ? f.host.inspect() : f.host.setWaitingReasons([{ taskName: 'b', reason: 'waiting' }]);
    const request = f.child.send.mock.calls[0]![0];
    expect(request.kind).toBe(operation);
    f.child.emit('message', { kind: 'claim_retry', id: request.id, retryAt: 5000 });
    await expect(result).resolves.toEqual({ kind: 'claim_retry', retryAt: 5000 });
    expect(f.terminate).not.toHaveBeenCalled();
    expect(f.finished).not.toHaveBeenCalled();
    expect(ProjectReplySchema.safeParse({ kind: 'claim_retry', id: request.id, retryAt: Infinity }).success).toBe(false);
  } finally { await f.host.close(); }
});
