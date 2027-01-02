import { open, stat, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observeProcess, readProcessOwner } from '../infra/daemon/process.js';
import { ensurePrivateDirectory, preparePrivateFileWrite, readPrivateFile } from '../infra/daemon/privateFile.js';
import type { IoOptions } from '../core/daemon/io.js';
import { deferred } from './helpers/controlledDaemon.js';

vi.mock('node:fs/promises', () => ({ open: vi.fn(), stat: vi.fn(), unlink: vi.fn() }));
vi.mock('../infra/daemon/privateFile.js', () => ({
  ensurePrivateDirectory: vi.fn(), preparePrivateFileWrite: vi.fn(), readPrivateFile: vi.fn(),
  hasCode: (error: unknown, code: string) => error instanceof Error && 'code' in error && error.code === code,
}));
vi.mock('../infra/daemon/process.js', () => ({ readProcessOwner: vi.fn(), observeProcess: vi.fn() }));
// timers/promises の待機も Vitest の仮想時計で進める。
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value: unknown, { signal }: { signal: AbortSignal }) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = (): void => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(value); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  }),
}));

const path = resolve('daemon-test.lock');
const files = new Map<string, Buffer>();
const options = (): IoOptions => ({ signal: new AbortController().signal, timeoutMs: 5000 });
let FileAsyncLock: typeof import('../infra/daemon/lock.js').FileAsyncLock;
let FileLockBusyError: typeof import('../infra/daemon/lock.js').FileLockBusyError;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  vi.resetModules();
  files.clear();
  vi.mocked(readProcessOwner).mockResolvedValue({ pid: process.pid, startTime: 'self-start' });
  vi.mocked(readPrivateFile).mockImplementation(async (name) => files.get(name));
  vi.mocked(unlink).mockImplementation(async (name) => { files.delete(String(name)); });
  vi.mocked(open).mockImplementation(async (name) => {
    const key = String(name);
    if (files.has(key)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
    files.set(key, Buffer.alloc(0));
    return {
      chmod: vi.fn(), close: vi.fn(),
      writeFile: async (content: Buffer) => { files.set(key, content); },
    } as unknown as Awaited<ReturnType<typeof open>>;
  });
  ({ FileAsyncLock, FileLockBusyError } = await import('../infra/daemon/lock.js'));
});

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('daemon storage deadlines', () => {
  it.each([3_000, 4_000])('uses only %i ms of lock wait and the measured write for the threshold', async (wait) => {
    const log = vi.fn(async (_message: string) => {});
    const lock = new FileAsyncLock();
    const unlock = await lock.acquire(path, options());
    const saving = lock.save([path], {
      signal: options().signal, operation: 'test', diagnosticWriter: log,
    }, async (attempt) => {
      vi.advanceTimersByTime(1_000);
      await attempt.write(async () => { vi.advanceTimersByTime(2_000); });
    });
    await vi.advanceTimersByTimeAsync(wait);
    await unlock();
    await saving;
    expect(log.mock.calls).toEqual(wait === 3_000 ? []
      : [['Daemon storage test attempt=1 outcome=saved lockWaitMs=4000 writeMs=2000']]);
  });

  it('logs a lock retry and the action time of its successful attempt separately', async () => {
    const { installDaemonErrorLog } = await import('../infra/daemon/diagnostics.js');
    const log = vi.fn(async (_message: string) => {});
    const restore = installDaemonErrorLog(async () => {}, log);
    const lock = new FileAsyncLock();
    const unlock = await lock.acquire(path, options());
    try {
      const action = vi.fn(async () => { vi.advanceTimersByTime(2_000); });
      const saving = lock.save([path], { signal: options().signal, operation: 'test' }, (attempt) => attempt.write(action));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(action).not.toHaveBeenCalled();
      await unlock();
      await vi.advanceTimersByTimeAsync(1_000);
      await saving;
      expect(action).toHaveBeenCalledOnce();
      expect(log.mock.calls.flat()).toEqual([
        'Daemon storage test attempt=1 outcome=retry lockWaitMs=30000 writeMs=0',
        'Daemon storage test attempt=2 outcome=saved lockWaitMs=0 writeMs=2000',
      ]);
    } finally { restore(); }
  });

  it('does not retry a TimeoutError supplied by the operation', async () => {
    const lock = new FileAsyncLock();
    const failure = new DOMException('I/O deadline exceeded', 'TimeoutError');
    const write = vi.fn(async () => { throw failure; });
    const save = lock.save([path], { signal: new AbortController().signal, operation: 'test' }, (attempt) => attempt.write(write));
    const rejected = expect(save).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(94_000);
    await rejected;
    expect(write).toHaveBeenCalledTimes(1);
    expect(files.size).toBe(0);
  });

  it('shares the acquisition retry budget with pending writes and retains the lock between writes', async () => {
    const lock = new FileAsyncLock();
    const unlock = await lock.acquire(path, options());
    const first = vi.fn(async () => {});
    const second = vi.fn(async () => {}).mockRejectedValueOnce(Object.assign(new Error('Write failed'), { code: 'EIO' }));
    const saving = lock.save([path], { signal: options().signal, operation: 'pending-writes' }, async (attempt) => {
      await attempt.writePending(first);
      await attempt.writePending(second);
      attempt.markCommitted();
    });
    try { await vi.advanceTimersByTimeAsync(30_000); } finally { await unlock(); }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(second).toHaveBeenCalledOnce();
    expect(files.has(path)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await saving;
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledTimes(2);
    expect(files.has(path)).toBe(false);
  });

  it('reports deadline exhaustion after the lock deadline and both write retries fail', async () => {
    const { DaemonStorageDeadlineError } = await import('../infra/daemon/io.js');
    const lock = new FileAsyncLock();
    const unlock = await lock.acquire(path, options());
    const failure = Object.assign(new Error('Write failed'), { code: 'EIO' });
    const write = vi.fn(async () => { throw failure; });
    vi.mocked(preparePrivateFileWrite).mockReturnValue(write);
    const log = vi.fn(async (_message: string) => {});
    const saving = lock.save([path], {
      signal: options().signal, operation: 'mixed-retry', retryIo: true, diagnosticWriter: log,
    }, (attempt) => attempt.writeFile(`${path}.json`, '{}'));
    const failureResult = saving.catch((error: unknown) => error);
    try { await vi.advanceTimersByTimeAsync(30_000); } finally { await unlock(); }
    await vi.advanceTimersByTimeAsync(999);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledOnce();
    expect(files.has(path)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(write).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(files.has(path)).toBe(false);
    expect(log.mock.calls.flat()).toEqual([
      'Daemon storage mixed-retry attempt=1 outcome=retry lockWaitMs=30000 writeMs=0',
      'Daemon storage mixed-retry attempt=2 outcome=retry lockWaitMs=0 writeMs=0',
      'Daemon storage mixed-retry attempt=3 outcome=exhausted lockWaitMs=0 writeMs=0',
    ]);
    const error = await failureResult;
    expect(error).toBeInstanceOf(DaemonStorageDeadlineError);
    expect(error).toMatchObject({ message: 'I/O deadline exceeded' });
  });

  it('retains earlier locks during backoff and releases them on caller cancellation', async () => {
    const lock = new FileAsyncLock();
    const laterPath = `${path}.later`;
    const releaseLater = await lock.acquire(laterPath, options());
    const caller = new AbortController();
    const reason = new DOMException('caller cancelled', 'TimeoutError');
    const acquiring = lock.acquireForSave([path, laterPath], { signal: caller.signal, operation: 'test' });
    const cancelled = expect(acquiring).rejects.toBe(reason);
    try {
      await vi.advanceTimersByTimeAsync(30_500);
      expect(files.has(path)).toBe(true);
      await expect(lock.acquire(path, { ...options(), failIfLocked: true })).rejects.toBeInstanceOf(FileLockBusyError);
      caller.abort(reason);
      await cancelled;
      expect([...files.keys()]).toEqual([laterPath]);
    } finally { await releaseLater(); }
  });
});

describe('FileAsyncLock acquisition-only deadline', () => {
  const publicationPurpose = 'summary-publication';

  it.each(['local', 'foreign'] as const)('pauses the deadline for the current %s publication owner', async (kind) => {
    const owner = { pid: kind === 'local' ? process.pid : 123456, startTime: 'publication-start' };
    vi.mocked(readProcessOwner).mockResolvedValue({ pid: process.pid, startTime: 'publication-start' });
    vi.mocked(observeProcess).mockResolvedValue({ kind: 'alive', owner });
    const lock = new FileAsyncLock();
    const entered = deferred<void>();
    const release = deferred<void>();
    let holding: Promise<void> | undefined;
    if (kind === 'local') {
      const ownership = { ...options(), ownerPurpose: publicationPurpose };
      holding = lock.exclusiveWithAcquisitionTimeout(path, async () => {
        entered.resolve();
        await release.promise;
      }, ownership);
      await entered.promise;
    } else {
      files.set(path, Buffer.from(JSON.stringify({ ...owner, purpose: publicationPurpose, token: 'published-acquisition' })));
    }
    const waiting = vi.fn(async () => 42);
    const cancelled = vi.fn(async () => 0);
    const cancellation = new AbortController();
    const acquisitionOptions = { ...options(), pauseAcquisitionTimeoutFor: publicationPurpose };
    const first = lock.exclusiveWithAcquisitionTimeout(path, cancelled, { ...acquisitionOptions, signal: cancellation.signal });
    const firstResult = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const second = lock.exclusiveWithAcquisitionTimeout(path, waiting, acquisitionOptions);
    const secondResult = expect(second).resolves.toBe(42);
    await vi.advanceTimersByTimeAsync(4_000);
    cancellation.abort();
    await firstResult;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cancelled).not.toHaveBeenCalled();
    expect(waiting).not.toHaveBeenCalled();
    if (kind === 'local') {
      release.resolve();
      await holding;
    } else {
      files.delete(path);
      await vi.advanceTimersByTimeAsync(25);
    }
    await secondResult;
    expect(files.size).toBe(0);
  });

  it('keeps the acquisition retry budget while a summary owns the same lock', async () => {
    const lock = new FileAsyncLock();
    const owner = { pid: 123456, startTime: 'publication-start' };
    files.set(path, Buffer.from(JSON.stringify({ ...owner, purpose: publicationPurpose, token: 'summary' })));
    vi.mocked(observeProcess).mockResolvedValue({ kind: 'alive', owner });
    const diagnosticWriter = vi.fn();
    const action = vi.fn(async () => 42);
    const saving = lock.save([path], {
      signal: options().signal, operation: 'goal-agreement', acquisitionOnly: true,
      pauseAcquisitionTimeoutFor: publicationPurpose, diagnosticWriter,
    }, action);
    const result = expect(saving).resolves.toBe(42);
    try {
      await vi.advanceTimersByTimeAsync(31_000);
      expect(action).not.toHaveBeenCalled();
      expect(diagnosticWriter).not.toHaveBeenCalled();
    } finally {
      files.delete(path);
      await vi.advanceTimersByTimeAsync(25);
      await result;
    }
    expect(action).toHaveBeenCalledOnce();
  });

  it('counts ordinary contention before and after a publication on the same path', async () => {
    const lock = new FileAsyncLock();
    const owner = { pid: 123456, startTime: 'publication-start' };
    const ordinary = Buffer.from(JSON.stringify({ ...owner, token: 'ordinary-acquisition' }));
    const publication = Buffer.from(JSON.stringify({ ...owner, token: 'published-acquisition', purpose: publicationPurpose }));
    vi.mocked(observeProcess).mockResolvedValue({ kind: 'alive', owner });
    files.set(path, ordinary);
    const action = vi.fn();
    const acquisition = { ...options(), pauseAcquisitionTimeoutFor: publicationPurpose };
    const request = lock.exclusiveWithAcquisitionTimeout(path, action, acquisition);
    const result = expect(request).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(2_000);
    files.set(path, publication);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(action).not.toHaveBeenCalled();
    files.set(path, ordinary);
    await vi.advanceTimersByTimeAsync(3_050);
    await result;
    expect(action).not.toHaveBeenCalled();
    expect(files.get(path)).toBe(ordinary);
  });

  it.each(['publication', 'ordinary'] as const)('checks the new %s owner at the acquisition deadline', async (purpose) => {
    const lock = new FileAsyncLock();
    const owner = { pid: 123456, startTime: 'fixture-start' };
    const nextOwner = { ...owner, pid: 123457 };
    files.set(path, Buffer.from(JSON.stringify({ ...owner, token: 'ordinary-acquisition' })));
    vi.mocked(observeProcess).mockImplementation(async ({ pid }) =>
      ({ kind: 'alive', owner: { ...owner, pid } }));
    const action = vi.fn(async () => 42);
    const result = vi.fn();
    const request = lock.exclusiveWithAcquisitionTimeout(path, action, {
      ...options(), pauseAcquisitionTimeoutFor: publicationPurpose,
    }).then(value => result(value), (error: unknown) => result(error));
    try {
      await vi.advanceTimersByTimeAsync(4_990);
      files.set(path, Buffer.from(JSON.stringify({
        ...nextOwner, token: 'next-acquisition', purpose: purpose === 'publication' ? publicationPurpose : undefined,
      })));
      await vi.advanceTimersByTimeAsync(10);
      expect(action).not.toHaveBeenCalled();
      if (purpose === 'ordinary') {
        expect(result).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError' }));
      } else {
        await vi.advanceTimersByTimeAsync(6_000);
        expect(result).not.toHaveBeenCalled();
        files.delete(path);
        await vi.advanceTimersByTimeAsync(25);
        await request;
        expect(action).toHaveBeenCalledOnce();
        expect(result).toHaveBeenCalledWith(42);
      }
    } finally {
      files.delete(path);
      await vi.advanceTimersByTimeAsync(25);
      await request;
    }
  });

  it.each(['writing owner record', 'owner changed during verification'] as const)(
    'rechecks ownership at the deadline while %s', async (phase) => {
      const lock = new FileAsyncLock();
      const ordinary = { pid: 123456, startTime: 'ordinary-start', token: 'ordinary-acquisition' };
      const publisher = { pid: 123457, startTime: 'publication-start', token: 'published-acquisition', purpose: publicationPurpose };
      const publishing = Buffer.from(JSON.stringify(publisher));
      const writing = phase === 'writing owner record';
      const verification = deferred<void>();
      vi.mocked(stat).mockImplementation(async () => ({ mtimeMs: Date.now() }) as Awaited<ReturnType<typeof stat>>);
      vi.mocked(observeProcess).mockImplementation(async (owner) => {
        if (!writing && owner.pid === publisher.pid) await verification.promise;
        return { kind: 'alive', owner };
      });
      files.set(path, Buffer.from(JSON.stringify(ordinary)));
      const action = vi.fn(async () => 42);
      const result = vi.fn();
      const request = lock.exclusiveWithAcquisitionTimeout(path, action, {
        ...options(), pauseAcquisitionTimeoutFor: publicationPurpose,
      }).then(value => result(value), (error: unknown) => result(error));
      try {
        await vi.advanceTimersByTimeAsync(4_990);
        files.set(path, writing ? Buffer.alloc(0) : publishing);
        await vi.advanceTimersByTimeAsync(60);
        expect(result).not.toHaveBeenCalled();
        expect(action).not.toHaveBeenCalled();
        if (!writing) expect(observeProcess).toHaveBeenCalledWith(
          { pid: publisher.pid, startTime: publisher.startTime }, expect.anything());

        const successor = Buffer.from(JSON.stringify({ ...ordinary, token: 'successor-acquisition' }));
        files.set(path, writing ? publishing : successor);
        verification.resolve();
        await vi.advanceTimersByTimeAsync(25);
        if (writing) {
          await vi.advanceTimersByTimeAsync(6_000);
          expect(result).not.toHaveBeenCalled();
          files.set(path, successor);
          await vi.advanceTimersByTimeAsync(75);
        }
        expect(result).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError' }));
        expect(action).not.toHaveBeenCalled();
        expect(files.get(path)).toBe(successor);
      } finally {
        verification.resolve();
        files.delete(path);
        await vi.advanceTimersByTimeAsync(25);
        await request;
      }
    },
  );

  it('applies the ordinary five-second deadline while a different path is publishing', async () => {
    const lock = new FileAsyncLock();
    const owner = { pid: 123456, startTime: 'publication-start' };
    const otherPath = path + '.other';
    files.set(path, Buffer.from(JSON.stringify({ ...owner, token: 'ordinary-acquisition' })));
    files.set(otherPath, Buffer.from(JSON.stringify({ ...owner, token: 'published-acquisition', purpose: publicationPurpose })));
    vi.mocked(observeProcess).mockResolvedValue({ kind: 'alive', owner });
    const action = vi.fn();
    const acquisition = { ...options(), pauseAcquisitionTimeoutFor: publicationPurpose };
    const request = lock.exclusiveWithAcquisitionTimeout(path, action, acquisition);
    const result = expect(request).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(5_000);
    await result;
    expect(action).not.toHaveBeenCalled();
    expect(files.has(otherPath)).toBe(true);
  });

  it.each([[4_000, false], [3_000, true], [4_000, true]] as const)(
    'counts only measured writes after %i ms of lock wait (write: %s)', async (lockWaitMs, writes) => {
    const { installDaemonErrorLog } = await import('../infra/daemon/diagnostics.js');
    const log = vi.fn(async (_message: string) => {});
    const restore = installDaemonErrorLog(async () => {}, log);
    const lock = new FileAsyncLock();
    const unlock = await lock.acquire(path, options());
    try {
      const saving = lock.exclusiveWithAcquisitionTimeout(path, async (measureWrite) => {
        vi.advanceTimersByTime(1_000);
        if (writes) measureWrite(() => vi.advanceTimersByTime(2_000));
        else vi.advanceTimersByTime(2_000);
        return 42;
      }, options());
      await vi.advanceTimersByTimeAsync(lockWaitMs);
      await unlock();
      expect(await saving).toBe(42);
      expect(log.mock.calls.flat()).toEqual(writes && lockWaitMs === 4_000 ? [
        'Daemon storage exclusive attempt=1 outcome=saved lockWaitMs=4000 writeMs=2000',
      ] : []);
    } finally { restore(); }
  });

  it('keeps the file and local queue held while an acquired action exceeds the acquisition deadline', async () => {
    const entered = deferred<void>(); const release = deferred<void>();
    const first = new FileAsyncLock().exclusiveWithAcquisitionTimeout(path, async () => {
      entered.resolve(); await release.promise; return 42;
    }, options());
    await entered.promise;
    const action = vi.fn(async () => 2);
    const second = new FileAsyncLock().exclusive(path, action, { ...options(), timeoutMs: 20000 });
    await vi.advanceTimersByTimeAsync(6000);
    expect(files.has(path)).toBe(true);
    expect(action).not.toHaveBeenCalled();
    release.resolve();
    expect(await first).toBe(42);
    expect(await second).toBe(2);
    expect(files.size).toBe(0);
  });

  it.each(['abort', 'deadline'] as const)('does not start a local waiter after acquisition %s', async (kind) => {
    const entered = deferred<void>(); const release = deferred<void>();
    const holder = new FileAsyncLock().exclusive(path, async () => { entered.resolve(); await release.promise; }, options());
    await entered.promise;
    const abort = new AbortController(); const action = vi.fn(async () => 2);
    const waiting = new FileAsyncLock().exclusiveWithAcquisitionTimeout(path, action, { signal: abort.signal, timeoutMs: 100 });
    const rejected = expect(waiting).rejects.toMatchObject({ name: kind === 'abort' ? 'AbortError' : 'TimeoutError' });
    if (kind === 'abort') abort.abort(); else await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(action).not.toHaveBeenCalled();
    expect(files.has(path)).toBe(true);
    release.resolve(); await holder;
    expect(await new FileAsyncLock().exclusiveWithAcquisitionTimeout(path, async () => 3, options())).toBe(3);
  });

  it('checks the deadline after writing the ownership file and before starting the action', async () => {
    const written = deferred<void>(); const finish = deferred<void>();
    vi.mocked(open).mockResolvedValueOnce({
      chmod: async () => {}, close: async () => {},
      writeFile: async (content: Buffer) => { files.set(path, content); written.resolve(); await finish.promise; },
    } as unknown as Awaited<ReturnType<typeof open>>);
    const action = vi.fn(async () => 1);
    const waiting = new FileAsyncLock().exclusiveWithAcquisitionTimeout(path, action, { ...options(), timeoutMs: 100 });
    const rejected = expect(waiting).rejects.toMatchObject({ name: 'TimeoutError' });
    await written.promise;
    await vi.advanceTimersByTimeAsync(100);
    finish.resolve(); await rejected;
    expect(action).not.toHaveBeenCalled();
    expect(files.has(path)).toBe(false);
    expect(await new FileAsyncLock().exclusiveWithAcquisitionTimeout(path, async () => 2, options())).toBe(2);
  });

  it('bounds acquisition of a foreign file lock without removing its live owner', async () => {
    const content = Buffer.from(JSON.stringify({ pid: 123456, startTime: 'foreign-start' }));
    files.set(path, content);
    vi.mocked(observeProcess).mockResolvedValue({ kind: 'alive', owner: { pid: 123456, startTime: 'foreign-start' } });
    const action = vi.fn(async () => 1);
    const waiting = new FileAsyncLock().exclusiveWithAcquisitionTimeout(path, action, { ...options(), timeoutMs: 100 });
    const rejected = expect(waiting).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(100); await rejected;
    expect(action).not.toHaveBeenCalled();
    expect(files.get(path)).toEqual(content);
    files.delete(path);
    expect(await new FileAsyncLock().exclusiveWithAcquisitionTimeout(path, async () => 2, options())).toBe(2);
  });

  it('propagates an action failure after its acquisition deadline and releases the lock', async () => {
    const failure = new Error('publication failed');
    await expect(new FileAsyncLock().exclusiveWithAcquisitionTimeout(path, async () => {
      await vi.advanceTimersByTimeAsync(6000); throw failure;
    }, options())).rejects.toBe(failure);
    expect(files.size).toBe(0);
    expect(await new FileAsyncLock().exclusive(path, async () => 2, options())).toBe(2);
  });

  it.each([false, true])('propagates release failure and aggregates a simultaneous action failure (%s)', async (actionFails) => {
    const actionFailure = new Error('publication failed'); const releaseFailure = new Error('unlink failed');
    vi.mocked(unlink).mockRejectedValueOnce(releaseFailure);
    const waiting = new FileAsyncLock().exclusiveWithAcquisitionTimeout(path, async () => {
      await vi.advanceTimersByTimeAsync(6000);
      if (actionFails) throw actionFailure;
      return 42;
    }, options());
    if (actionFails) await expect(waiting).rejects.toMatchObject({ errors: [actionFailure, releaseFailure] });
    else await expect(waiting).rejects.toBe(releaseFailure);
    files.clear();
    expect(await new FileAsyncLock().exclusive(path, async () => 2, options())).toBe(2);
  });

  it('rejects ownership changes even after an acquisition-only action succeeds', async () => {
    const other = Buffer.from('another owner');
    await expect(new FileAsyncLock().exclusiveWithAcquisitionTimeout(path, async () => {
      files.set(path, other); return 42;
    }, options())).rejects.toThrow();
    expect(files.get(path)).toEqual(other);
    expect(unlink).not.toHaveBeenCalled();
  });

  it('propagates a release EIO when admission did not commit a write', async () => {
    const failure = Object.assign(new Error('unlink failed'), { code: 'EIO' });
    vi.mocked(unlink).mockRejectedValueOnce(failure);
    const lock = new FileAsyncLock();

    await expect(lock.save([path], { signal: options().signal, operation: 'events',
      recoverCommittedReleaseIo: true }, async () => 'duplicate')).rejects.toBe(failure);
    expect(unlink).toHaveBeenCalledExactlyOnceWith(path);
  });

  it.each(['EIO', 'EAGAIN'])('checks ownership again before retrying release after a committed action (%s)', async (code) => {
    const other = Buffer.from('another owner');
    vi.mocked(unlink).mockImplementationOnce(async () => {
      files.set(path, other);
      throw Object.assign(new Error('unlink failed'), { code });
    });
    const reportFailure = vi.fn();
    const committed = new FileAsyncLock().save([path], { signal: options().signal, operation: 'web-accept',
      acquisitionOnly: true, reportCommittedReleaseFailure: reportFailure }, async () => 42);

    await expect(committed).resolves.toBe(42);
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining('Lock ownership changed') }));
    expect(files.get(path)).toEqual(other);
    expect(unlink).toHaveBeenCalledExactlyOnceWith(path);
  });

  it.each(['EIO', 'EAGAIN'])('preserves a new holder when another acquisition encounters a previously abandoned lock (%s)', async (code) => {
    const failure = Object.assign(new Error('unlink failed'), { code });
    vi.mocked(unlink).mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    const lock = new FileAsyncLock();
    const reportFailure = vi.fn();
    await expect(lock.save([path], { signal: options().signal, operation: 'web-accept',
      acquisitionOnly: true, reportCommittedReleaseFailure: reportFailure }, async () => 42)).resolves.toBe(42);
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith(failure);
    expect(unlink).toHaveBeenCalledTimes(2);

    const other = Buffer.from('another owner');
    files.set(path, other);
    await expect(new FileAsyncLock().acquire(path, { ...options(), failIfLocked: true })).rejects.toBeInstanceOf(FileLockBusyError);
    expect(files.get(path)).toEqual(other);
    expect(unlink).toHaveBeenCalledTimes(2);
  });
});

describe('FileAsyncLock contention', () => {
  it('attempts exclusive creation once and leaves an externally held lock intact in no-wait mode', async () => {
    const owner = Buffer.from(JSON.stringify({ pid: 1234, startTime: 'other owner' }));
    files.set(path, owner);
    const lock = new FileAsyncLock();

    await expect(lock.acquire(path, { ...options(), failIfLocked: true })).rejects.toBeInstanceOf(FileLockBusyError);
    expect(open).toHaveBeenCalledExactlyOnceWith(path, 'wx', 0o600);
    expect(observeProcess).not.toHaveBeenCalled();
    expect(files.get(path)).toEqual(owner);

    files.delete(path);
    const release = await lock.acquire(path, { ...options(), failIfLocked: true });
    await release();
    expect(files.has(path)).toBe(false);
  });

  it.each([false, true])('acquires without waiting immediately after release (cancelled waiter: %s)', async (cancelWaiter) => {
    const lock = new FileAsyncLock();
    const release = await lock.acquire(path, options());
    if (cancelWaiter) {
      const abort = new AbortController();
      const blocked = lock.acquire(path, { ...options(), signal: abort.signal });
      abort.abort();
      await expect(blocked).rejects.toMatchObject({ name: 'AbortError' });
    }

    await release();
    const releaseAgain = await lock.acquire(path, { ...options(), failIfLocked: true });
    await releaseAgain();

    expect(files.has(path)).toBe(false);
  });

  it('reserves the next waiter before opening the lock file when a later waiter was cancelled', async () => {
    const lock = new FileAsyncLock();
    const release = await lock.acquire(path, options());
    const openFile = vi.mocked(open).getMockImplementation()!;
    const opening = deferred<void>();
    const create = deferred<void>();
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      opening.resolve();
      await create.promise;
      return openFile(...args);
    });
    const next = lock.acquire(path, options());
    const abort = new AbortController();
    const cancelled = lock.acquire(path, { ...options(), signal: abort.signal });
    abort.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });

    await release();
    await opening.promise;
    try {
      expect(files.has(path)).toBe(false);
      await expect(lock.acquire(path, { ...options(), failIfLocked: true })).rejects.toBeInstanceOf(FileLockBusyError);
    } finally { create.resolve(); }
    const releaseNext = await next;
    await releaseNext();
    expect(files.has(path)).toBe(false);
  });

  it('limits acquisition without expiring a held operation and keeps contenders waiting', async () => {
    const lock = new FileAsyncLock();
    const release = await lock.acquire(path, { ...options(), timeoutMs: 100 });
    const action = vi.fn(async () => 2);
    const second = lock.exclusive(path, action, options());
    await vi.advanceTimersByTimeAsync(200);
    expect(files.has(path)).toBe(true);
    expect(action).not.toHaveBeenCalled();
    await release();
    expect(await second).toBe(2);
    expect(files.size).toBe(0);
  });

  it.each(['abort', 'deadline'] as const)('cleans up an acquisition cancelled by %s', async (kind) => {
    const release = await new FileAsyncLock().acquire(path, options());
    const controller = new AbortController();
    const waiting = new FileAsyncLock().acquire(path, { signal: controller.signal, timeoutMs: 100 });
    const rejected = expect(waiting).rejects.toMatchObject({ name: kind === 'abort' ? 'AbortError' : 'TimeoutError' });
    if (kind === 'abort') controller.abort();
    else await vi.advanceTimersByTimeAsync(100);
    await rejected;
    await release();
    expect(await new FileAsyncLock().exclusive(path, async () => 3, options())).toBe(3);
    expect(files.size).toBe(0);
  });

  it('reports release failure and unblocks the local queue', async () => {
    const release = await new FileAsyncLock().acquire(path, options());
    vi.mocked(unlink).mockRejectedValueOnce(new Error('release denied'));
    await expect(release()).rejects.toThrow('release denied');
    files.clear();
    expect(await new FileAsyncLock().exclusive(path, async () => 4, options())).toBe(4);
  });

  it('removes a lock whose publication finishes after the acquisition deadline', async () => {
    const publish = deferred<void>(); const writing = deferred<void>();
    const openFile = vi.mocked(open).getMockImplementation()!;
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const file = await openFile(...args);
      const write = file.writeFile.bind(file);
      file.writeFile = vi.fn(async (data, options) => {
        writing.resolve(); await publish.promise; return write(data, options);
      });
      return file;
    });
    const acquiring = new FileAsyncLock().acquire(path, { ...options(), timeoutMs: 100 });
    const rejected = expect(acquiring).rejects.toMatchObject({ name: 'TimeoutError' });
    await writing.promise;
    await vi.advanceTimersByTimeAsync(100);
    publish.resolve(); await rejected;
    expect(files.size).toBe(0);
    expect(await new FileAsyncLock().exclusive(path, async () => 5, options())).toBe(5);
  });

  it('shares one process identity lookup across concurrent paths and later acquisitions', async () => {
    const identity = deferred<Awaited<ReturnType<typeof readProcessOwner>>>();
    vi.mocked(readProcessOwner).mockReturnValue(identity.promise);
    const first = new FileAsyncLock().exclusive(path, async () => 1, options());
    const second = new FileAsyncLock().exclusive(`${path}.other`, async () => 2, options());
    await vi.advanceTimersByTimeAsync(0);
    expect(readProcessOwner).toHaveBeenCalledTimes(1);
    identity.resolve({ pid: process.pid, startTime: 'self-start' });
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    await new FileAsyncLock().exclusive(path, async () => {
      expect(JSON.parse(files.get(path)!.toString())).toMatchObject({ pid: process.pid, startTime: 'self-start' });
    }, options());
    expect(readProcessOwner).toHaveBeenCalledTimes(1);
  });

  it('queues normalized paths across instances in order without file retries or process observations', async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const order: number[] = [];
    const first = new FileAsyncLock().exclusive(path, async () => { entered.resolve(); await release.promise; order.push(0); }, options());
    await entered.promise;
    const waiters = [1, 2, 3].map((index) => new FileAsyncLock().exclusive(`./${path.slice(process.cwd().length + 1)}`,
      async () => { order.push(index); }, options()));
    await vi.advanceTimersByTimeAsync(1500);
    expect(order).toEqual([]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(readProcessOwner).toHaveBeenCalledTimes(1);
    expect(observeProcess).not.toHaveBeenCalled();
    release.resolve();
    await Promise.all([first, ...waiters]);
    expect(order).toEqual([0, 1, 2, 3]);
    expect(open).toHaveBeenCalledTimes(4);
    expect(readProcessOwner).toHaveBeenCalledTimes(1);
    expect(files.size).toBe(0);
  });

  it('keeps a shared identity lookup available when its first waiter is cancelled', async () => {
    const identity = deferred<Awaited<ReturnType<typeof readProcessOwner>>>();
    vi.mocked(readProcessOwner).mockReturnValue(identity.promise);
    const abort = new AbortController();
    const action = vi.fn(async () => 1);
    const first = new FileAsyncLock().exclusive(path, action, { ...options(), signal: abort.signal });
    const second = new FileAsyncLock().exclusive(`${path}.other`, async () => 2, options());
    const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    abort.abort();
    await rejected;
    expect(vi.mocked(readProcessOwner).mock.calls[0]![1].signal.aborted).toBe(false);
    identity.resolve({ pid: process.pid, startTime: 'self-start' });
    expect(await second).toBe(2);
    expect(action).not.toHaveBeenCalled();
    expect(readProcessOwner).toHaveBeenCalledTimes(1);
    expect(await new FileAsyncLock().exclusive(path, async () => 3, options())).toBe(3);
  });

  it('retries an identity lookup after failure instead of caching the rejection', async () => {
    const failure = new Error('identity unavailable');
    vi.mocked(readProcessOwner).mockRejectedValueOnce(failure);
    await expect(new FileAsyncLock().exclusive(path, async () => 1, options())).rejects.toBe(failure);
    expect(await new FileAsyncLock().exclusive(path, async () => 2, options())).toBe(2);
    expect(readProcessOwner).toHaveBeenCalledTimes(2);
  });

  it.each(['abort', 'deadline'] as const)('does not start an identity lookup after %s during directory creation', async (kind) => {
    const directory = deferred<void>();
    vi.mocked(ensurePrivateDirectory).mockReturnValueOnce(directory.promise);
    const abort = new AbortController();
    const action = vi.fn(async () => 1);
    const run = new FileAsyncLock().exclusive(path, action, { signal: abort.signal, timeoutMs: 100 });
    const rejected = expect(run).rejects.toMatchObject({ name: kind === 'abort' ? 'AbortError' : 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(0);
    expect(ensurePrivateDirectory).toHaveBeenCalledTimes(1);
    if (kind === 'abort') abort.abort();
    else await vi.advanceTimersByTimeAsync(100);
    directory.resolve();
    await rejected;
    expect(readProcessOwner).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    expect(await new FileAsyncLock().exclusive(path, async () => 2, options())).toBe(2);
  });

  it('handles a shared identity lookup failure after its only waiter is cancelled', async () => {
    const identity = deferred<Awaited<ReturnType<typeof readProcessOwner>>>();
    vi.mocked(readProcessOwner).mockReturnValueOnce(identity.promise);
    const abort = new AbortController();
    const action = vi.fn(async () => 1);
    const run = new FileAsyncLock().exclusive(path, action, { ...options(), signal: abort.signal });
    const rejected = expect(run).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    expect(readProcessOwner).toHaveBeenCalledTimes(1);
    abort.abort();
    await rejected;
    identity.reject(new Error('identity unavailable'));
    await vi.advanceTimersByTimeAsync(0);
    expect(open).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    expect(await new FileAsyncLock().exclusive(path, async () => 2, options())).toBe(2);
    expect(readProcessOwner).toHaveBeenCalledTimes(2);
  });

  it.each(['abort', 'deadline'] as const)('removes a %s waiter without letting later waiters bypass the holder', async (kind) => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const first = new FileAsyncLock().exclusive(path, async () => { entered.resolve(); await release.promise; }, options());
    await entered.promise;
    const abort = new AbortController();
    const cancelledAction = vi.fn(async () => 2);
    const second = new FileAsyncLock().exclusive(path, cancelledAction, { signal: abort.signal, timeoutMs: 100 });
    const rejected = expect(second).rejects.toMatchObject({ name: kind === 'abort' ? 'AbortError' : 'TimeoutError' });
    if (kind === 'abort') abort.abort();
    else await vi.advanceTimersByTimeAsync(100);
    await rejected;
    const thirdAction = vi.fn(async () => 3);
    const third = new FileAsyncLock().exclusive(path, thirdAction, options());
    expect(await new FileAsyncLock().exclusive(`${path}.other`, async () => 4, options())).toBe(4);
    await vi.advanceTimersByTimeAsync(100);
    expect(cancelledAction).not.toHaveBeenCalled();
    expect(thirdAction).not.toHaveBeenCalled();
    release.resolve();
    await first;
    expect(await third).toBe(3);
    expect(await new FileAsyncLock().exclusive(path, async () => 5, options())).toBe(5);
  });

  it('keeps the local queue held until a timed-out action finishes cleanup', async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const first = new FileAsyncLock().exclusive(path, async () => { entered.resolve(); await release.promise; },
      { ...options(), timeoutMs: 100 });
    const rejected = expect(first).rejects.toMatchObject({ name: 'TimeoutError' });
    await entered.promise;
    const action = vi.fn(async () => 2);
    const second = new FileAsyncLock().exclusive(path, action, options());
    await vi.advanceTimersByTimeAsync(100);
    expect(action).not.toHaveBeenCalled();
    expect(files.has(path)).toBe(true);
    release.resolve();
    await rejected;
    expect(await second).toBe(2);
    expect(files.size).toBe(0);
  });

  it('releases the local queue after acquisition and action failures', async () => {
    vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    await expect(new FileAsyncLock().exclusive(path, async () => 1, options())).rejects.toMatchObject({ code: 'EACCES' });
    const failure = new Error('action failed');
    const first = new FileAsyncLock().exclusive(path, async () => { throw failure; }, options());
    const second = new FileAsyncLock().exclusive(path, async () => 2, options());
    await expect(first).rejects.toBe(failure);
    expect(await second).toBe(2);
    expect(files.size).toBe(0);
  });

  it.each([true, false])('preserves a self-owned file (start time present: %s)', async (withStartTime) => {
    const content = Buffer.from(JSON.stringify({ pid: process.pid, ...(withStartTime ? { startTime: 'self-start' } : {}) }));
    files.set(path, content);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const action = vi.fn(async () => 1);
    const run = new FileAsyncLock().exclusive(path, action, { ...options(), timeoutMs: 1500 });
    const rejected = expect(run).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(1500);
    await rejected;
    expect(observeProcess).not.toHaveBeenCalled();
    if (withStartTime) expect(kill).not.toHaveBeenCalled();
    else expect(kill).toHaveBeenCalledWith(process.pid, 0);
    expect(unlink).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    expect(files.get(path)).toEqual(content);
  });

  it.each([
    { startTime: 'previous-start' },
    { processIdentity: { startTime: 'previous-start' } },
  ])('recovers a previous process lock with the same PID and a different start time: %j', async (identity) => {
    files.set(path, Buffer.from(JSON.stringify({ pid: process.pid, ...identity })));
    vi.mocked(observeProcess).mockResolvedValue({ kind: 'dead' });
    const action = vi.fn(async () => {
      expect(JSON.parse(files.get(path)!.toString())).toMatchObject({ pid: process.pid, startTime: 'self-start' });
      return 42;
    });
    const run = new FileAsyncLock().exclusive(path, action, options());
    await vi.advanceTimersByTimeAsync(25);
    expect(await run).toBe(42);
    expect(observeProcess).toHaveBeenCalledExactlyOnceWith(
      { pid: process.pid, startTime: 'previous-start' }, expect.objectContaining({ timeoutMs: 5000 }));
    expect(readProcessOwner).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(1);
    expect(files.size).toBe(0);
  });

  it.each(['alive', 'unknown'] as const)('spaces foreign %s owner checks one second apart and recovers after death', async (kind) => {
    const owner = { pid: 123456, startTime: 'foreign-start' };
    files.set(path, Buffer.from(JSON.stringify(owner)));
    vi.mocked(observeProcess).mockResolvedValue(kind === 'alive' ? { kind, owner } : { kind, reason: 'unavailable' });
    const action = vi.fn(async () => 42);
    const run = new FileAsyncLock().exclusive(path, action, options());
    await vi.advanceTimersByTimeAsync(0);
    expect(observeProcess).toHaveBeenCalledExactlyOnceWith(owner, expect.objectContaining({ timeoutMs: 5000 }));
    await vi.advanceTimersByTimeAsync(999);
    expect(observeProcess).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(observeProcess).toHaveBeenCalledTimes(2);
    vi.mocked(observeProcess).mockResolvedValue({ kind: 'dead' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(observeProcess).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(25);
    expect(await run).toBe(42);
    expect(files.size).toBe(0);
  });
});
