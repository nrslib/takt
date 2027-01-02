import { vi } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { DAEMON_SAVE_RETRY_DELAYS_MS, DAEMON_SAVE_TIMEOUT_MS } from '../../core/daemon/io.js';
import { FileAsyncLock } from '../../infra/daemon/lock.js';
import { DaemonLogger } from '../../infra/daemon/logger.js';
import { deferred } from './daemon-turn.js';

async function waitForSaveObservation<T>(observation: Promise<T>, label: string): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([observation, delay(5_000, undefined, { signal: timer.signal, ref: false }).then(() => {
      throw new Error(`Timed out observing ${label}`);
    })]);
  } finally { timer.abort(); }
}

/** Hold the actual lock while advancing only the save and retry clocks. */
export async function whileDaemonSaveLockIsHeld<T>(path: string, durationMs: number, action: () => Promise<T>, retryOperation?: string) {
  const unlock = await new FileAsyncLock().acquire(path, { signal: new AbortController().signal, timeoutMs: 5_000 });
  let entered = deferred<void>();
  let retry = deferred<void>();
  const times: number[] = [];
  const write = DaemonLogger.prototype.write;
  const diagnostics = retryOperation === undefined ? undefined
    : vi.spyOn(DaemonLogger.prototype, 'write').mockImplementation(async function (this: DaemonLogger, level, message) {
      await write.call(this, level, message);
      if (message.startsWith(`Daemon storage ${retryOperation} `) && message.includes('outcome=retry')) retry.resolve();
    });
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
    if (retryOperation === undefined) await entered.promise;
    else await waitForSaveObservation(entered.promise, `${retryOperation} first attempt`);
    let remaining = durationMs;
    if (retryOperation !== undefined) {
      // Owner checks and diagnostic writes still use real I/O. Wait for each retry before moving its backoff clock.
      for (const backoff of DAEMON_SAVE_RETRY_DELAYS_MS) {
        if (remaining < DAEMON_SAVE_TIMEOUT_MS + backoff) break;
        retry = deferred<void>();
        await vi.advanceTimersByTimeAsync(DAEMON_SAVE_TIMEOUT_MS);
        await waitForSaveObservation(retry.promise, `${retryOperation} retry`);
        entered = deferred<void>();
        await vi.advanceTimersByTimeAsync(backoff);
        await waitForSaveObservation(entered.promise, `${retryOperation} next attempt`);
        remaining -= DAEMON_SAVE_TIMEOUT_MS + backoff;
      }
    }
    await vi.advanceTimersByTimeAsync(remaining);
    if (retryOperation !== undefined && remaining >= DAEMON_SAVE_TIMEOUT_MS) {
      await waitForSaveObservation(pending, `${retryOperation} deadline`);
    }
    await unlock();
    released = true;
    return { result: await pending, times };
  } finally {
    diagnostics?.mockRestore();
    observed.mockRestore();
    vi.useRealTimers();
    if (!released) await unlock();
  }
}
