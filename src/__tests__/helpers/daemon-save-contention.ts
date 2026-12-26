import { vi } from 'vitest';
import { FileAsyncLock } from '../../infra/daemon/lock.js';
import { deferred } from './daemon-turn.js';

/** Hold the actual lock while advancing only the save and retry clocks. */
export async function whileDaemonSaveLockIsHeld<T>(path: string, durationMs: number, action: () => Promise<T>) {
  const unlock = await new FileAsyncLock().acquire(path, { signal: new AbortController().signal, timeoutMs: 5_000 });
  const entered = deferred<void>();
  const times: number[] = [];
  const acquire = FileAsyncLock.prototype.acquire;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const observed = vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(function (this: FileAsyncLock, key, options) {
    if (key === path) { times.push(performance.now()); entered.resolve(); }
    return acquire.call(this, key, options);
  });
  let released = false;
  try {
    const pending = action();
    void pending.then(() => entered.reject(new Error('Save completed without waiting for the target lock')), entered.reject);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(durationMs);
    await unlock();
    released = true;
    return { result: await pending, times };
  } finally {
    observed.mockRestore();
    vi.useRealTimers();
    if (!released) await unlock();
  }
}
