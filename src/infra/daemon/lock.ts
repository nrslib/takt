import { open, stat, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { AsyncLock, IoOptions, ProcessOwner } from '../../core/daemon/io.js';
import { ensurePrivateDirectory, hasCode, readPrivateFile } from './privateFile.js';
import { ioScope } from './io.js';
import { observeProcess, readProcessOwner } from './process.js';

const RETRY_MS = 25;
const RECOVERY_INTERVAL_MS = 1000;
const STALE_MS = 30_000;
const LOCK_CONTENT_LIMIT = 16 * 1024;
interface LocalLockQueue {
  tail: Promise<void>;
  pending: number;
}

const localQueues = new Map<string, LocalLockQueue>();
const abandonedCommittedLocks = new Map<string, Buffer>();
let processOwner: ReturnType<typeof readProcessOwner> | undefined;

export async function waitWithSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let listener: ReturnType<typeof addAbortListener> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    })]);
  } finally { listener?.[Symbol.dispose](); }
}

function getProcessOwner(options: IoOptions): ReturnType<typeof readProcessOwner> {
  // 共有の照会は、個々のロック待機のキャンセルから独立させる。
  processOwner ??= readProcessOwner(process.pid, { signal: new AbortController().signal, timeoutMs: options.timeoutMs })
    .catch((error: unknown) => { processOwner = undefined; throw error; });
  return processOwner;
}

async function acquireLocal(path: string, signal: AbortSignal, failIfLocked: true | undefined): Promise<() => void> {
  signal.throwIfAborted();
  const current = localQueues.get(path);
  if (failIfLocked === true && current !== undefined) throw new FileLockBusyError();
  const queue = current ?? { tail: Promise.resolve(), pending: 0 };
  const previous = queue.tail;

  let resolveHold!: () => void;
  const held = new Promise<void>((resolve) => { resolveHold = resolve; });
  queue.pending++;
  queue.tail = previous.then(() => held);
  localQueues.set(path, queue);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    resolveHold();
    queue.pending--;
    // A cancelled waiter can finish before its predecessor, so only the last live entry can retire the queue.
    if (queue.pending === 0) localQueues.delete(path);
  };
  try {
    await waitWithSignal(previous, signal);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

async function removeUnchanged(path: string, content: Buffer): Promise<boolean> {
  const current = await readPrivateFile(path, LOCK_CONTENT_LIMIT);
  if (current === undefined || !content.equals(current)) return false;
  await unlink(path);
  return true;
}

function parseLockOwner(content: Buffer): unknown {
  try { return JSON.parse(content.toString('utf8')) as unknown; } catch { return undefined; }
}

async function recover(path: string, selfStartTime: string | undefined, options: IoOptions): Promise<void> {
  const content = await readPrivateFile(path, LOCK_CONTENT_LIMIT);
  if (content === undefined) return;
  const owner = parseLockOwner(content);
  if (owner !== null && typeof owner === 'object' && 'pid' in owner && Number.isSafeInteger(owner.pid) && (owner.pid as number) > 0) {
    const value = owner as { pid: number; startTime?: string; processIdentity?: { startTime: string } };
    const startTime = value.startTime ?? value.processIdentity?.startTime;
    if (typeof startTime === 'string') {
      if (value.pid === process.pid && startTime === selfStartTime) return;
      const observed = await observeProcess({ pid: value.pid, startTime }, options);
      if (observed.kind !== 'dead') return;
    } else {
      try { process.kill(value.pid, 0); return; } catch (error) { if (!hasCode(error, 'ESRCH')) return; }
    }
  } else {
    const metadata = await stat(path).catch((error: unknown) => { if (hasCode(error, 'ENOENT')) return undefined; throw error; });
    if (metadata === undefined || Date.now() - metadata.mtimeMs <= STALE_MS) return;
  }
  // ローカルの協調ロック。再確認と削除の間の競合は許容する。
  try { await removeUnchanged(path, content); } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
}

interface FileLockOwnershipOptions {
  ownerPurpose?: string;
  pauseAcquisitionTimeoutFor?: string;
}

export interface FileLockContentionOptions extends FileLockOwnershipOptions {
  failIfLocked?: true;
  recoveryGuard?: (action: () => Promise<void>) => Promise<void>;
}

function readOwnerWithPurpose(content: Buffer, purpose: string): ProcessOwner | undefined {
  const owner = parseLockOwner(content);
  if (owner === null || typeof owner !== 'object' || !('purpose' in owner) || owner.purpose !== purpose
    || !('token' in owner) || typeof owner.token !== 'string' || owner.token.length === 0
    || !('pid' in owner) || typeof owner.pid !== 'number' || !Number.isSafeInteger(owner.pid) || owner.pid <= 0
    || !('startTime' in owner) || typeof owner.startTime !== 'string' || owner.startTime.length === 0) return undefined;
  return { pid: owner.pid, startTime: owner.startTime };
}

function acquisitionScope(path: string, options: IoOptions, purpose: string): ReturnType<typeof ioScope> {
  options.signal.throwIfAborted();
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0) throw new Error('Invalid I/O timeout');
  const deadline = new AbortController();
  const closed = new AbortController();
  const signal = AbortSignal.any([options.signal, deadline.signal]);
  const watching = AbortSignal.any([signal, closed.signal]);
  const startedAt = performance.now();
  const watchOwner = async () => {
    let checked: { content: Buffer; live: boolean; expiresAt: number } | undefined;
    let writingSince: number | undefined;
    let previousCheck = startedAt;
    let wasPublishing = false;
    let remaining = options.timeoutMs;
    while (!watching.aborted) {
      const content = await readPrivateFile(path, LOCK_CONTENT_LIMIT);
      const observedAt = performance.now();
      if (content?.length === 0) {
        // The exclusive create can be visible before its owner record is written.
        writingSince ??= observedAt;
        if (observedAt - writingSince < options.timeoutMs) {
          await delay(RETRY_MS, undefined, { signal: watching });
          continue;
        }
      } else writingSince = undefined;

      if (content === undefined) checked = undefined;
      else if (checked === undefined || !content.equals(checked.content) || observedAt >= checked.expiresAt) {
        const owner = readOwnerWithPurpose(content, purpose);
        let live = false;
        if (owner !== undefined) {
          const observed = await observeProcess(owner, { ...options, signal: watching });
          const current = await readPrivateFile(path, LOCK_CONTENT_LIMIT);
          if (current === undefined || !content.equals(current)) continue;
          live = observed.kind === 'alive';
        }
        checked = { content, live, expiresAt: observedAt + RECOVERY_INTERVAL_MS };
      }

      watching.throwIfAborted();
      const publishing = checked?.live === true;
      // Charge an interval once both observations establish ordinary waiting.
      if (!wasPublishing && !publishing) remaining -= observedAt - previousCheck;
      if (!publishing && remaining <= 0) throw new DOMException('I/O deadline exceeded', 'TimeoutError');
      previousCheck = observedAt;
      wasPublishing = publishing;
      // Reaching the deadline wakes this same owner check before a timeout can be reported.
      await delay(publishing ? RETRY_MS : Math.min(RETRY_MS, remaining), undefined, { signal: watching });
    }
  };
  void watchOwner().catch((error: unknown) => {
    if (!watching.aborted) deadline.abort(error);
  });
  return { signal, close: () => closed.abort() };
}

export class FileLockBusyError extends Error {
  constructor() { super('File lock is held'); }
}

export class FileAsyncLock implements AsyncLock {
  exclusive<T>(path: string, action: () => Promise<T>, options: IoOptions): Promise<T> {
    return this.runExclusive(path, action, options, 'operation');
  }

  exclusiveWithAcquisitionTimeout<T>(path: string, action: () => Promise<T>, options: IoOptions & FileLockOwnershipOptions,
    reportCommittedReleaseFailure?: (error: unknown) => void): Promise<T> {
    return this.runExclusive(path, action, options, 'acquisition', reportCommittedReleaseFailure);
  }

  private async runExclusive<T>(
    path: string, action: () => Promise<T>, options: IoOptions & FileLockOwnershipOptions, timeoutScope: 'operation' | 'acquisition',
    reportCommittedReleaseFailure?: (error: unknown) => void,
  ): Promise<T> {
    const scope = options.pauseAcquisitionTimeoutFor === undefined ? ioScope(options) : undefined;
    const signal = scope?.signal ?? options.signal;
    try {
      const release = await this.acquire(path, { ...options, signal });
      let value!: T;
      let failure: unknown;
      let failed = false;
      try {
        signal.throwIfAborted();
        if (timeoutScope === 'acquisition') scope?.close();
        value = await action();
        if (timeoutScope === 'operation') signal.throwIfAborted();
      } catch (error) { failed = true; failure = error; }
      try { await release(!failed && reportCommittedReleaseFailure !== undefined); } catch (error) {
        if (failed) throw new AggregateError([failure, error], 'Lock action and release failed');
        if (reportCommittedReleaseFailure === undefined) throw error;
        reportCommittedReleaseFailure(error);
      }
      if (failed) throw failure;
      return value;
    } finally { scope?.close(); }
  }

  async acquire(path: string, options: IoOptions & FileLockContentionOptions): Promise<(retryOnIoError?: boolean) => Promise<void>> {
    const absolute = resolve(path);
    const purpose = options.pauseAcquisitionTimeoutFor;
    const scope = purpose === undefined ? ioScope(options) : acquisitionScope(absolute, options, purpose);
    let content: Buffer | undefined;
    let releaseLocal: (() => void) | undefined;
    try {
      releaseLocal = await acquireLocal(absolute, scope.signal, options.failIfLocked);
      scope.signal.throwIfAborted();
      await ensurePrivateDirectory(dirname(absolute));
      scope.signal.throwIfAborted();
      const abandoned = abandonedCommittedLocks.get(absolute);
      if (abandoned !== undefined) {
        await removeUnchanged(absolute, abandoned).catch((error: unknown) => { if (!hasCode(error, 'ENOENT')) throw error; });
        abandonedCommittedLocks.delete(absolute);
        scope.signal.throwIfAborted();
      }
      const owner = await waitWithSignal(getProcessOwner(options), scope.signal);
      content = Buffer.from(JSON.stringify({
        pid: process.pid, startTime: owner?.startTime, token: randomUUID(), purpose: options.ownerPurpose,
      }));
      let nextRecovery = 0;
      while (true) {
        scope.signal.throwIfAborted();
        const file = await open(absolute, 'wx', 0o600).catch((error: unknown) => {
          if (hasCode(error, 'EEXIST')) return undefined;
          throw error;
        });
        if (file !== undefined) {
          const failures: unknown[] = [];
          try { await file.chmod(0o600); await file.writeFile(content); } catch (error) { failures.push(error); }
          try { await file.close(); } catch (error) { failures.push(error); }
          if (failures.length > 0) {
            try { await unlink(absolute); } catch (error) { failures.push(error); }
            if (failures.length === 1) throw failures[0];
            throw new AggregateError(failures, 'Lock acquisition and cleanup failed');
          }
          break;
        }
        if (options.failIfLocked === true) throw new FileLockBusyError();
        if (Date.now() >= nextRecovery) {
          const runRecovery = () => recover(absolute, owner?.startTime, { signal: scope.signal, timeoutMs: options.timeoutMs });
          await (options.recoveryGuard === undefined ? runRecovery() : options.recoveryGuard(runRecovery));
          nextRecovery = Date.now() + RECOVERY_INTERVAL_MS;
        }
        try { await delay(RETRY_MS, undefined, { signal: scope.signal }); } catch (error) {
          scope.signal.throwIfAborted();
          throw error;
        }
      }
      const ownedContent = content;
      const ownedLocal = releaseLocal;
      releaseLocal = undefined;
      const release = async (retryOnIoError = false) => {
        try {
          const removed = await removeUnchanged(absolute, ownedContent).catch((error: unknown) => {
            if (!retryOnIoError || !hasCode(error, 'EIO')) throw error;
            return removeUnchanged(absolute, ownedContent);
          });
          if (!removed) throw new Error(`Lock ownership changed: ${absolute}`);
        } catch (error) {
          if (retryOnIoError && hasCode(error, 'EIO')) abandonedCommittedLocks.set(absolute, ownedContent);
          throw error;
        } finally { ownedLocal(); }
      };
      try { scope.signal.throwIfAborted(); }
      catch (error) {
        try { await release(); } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Lock acquisition and cleanup failed');
        }
        throw error;
      }
      return release;
    } finally { releaseLocal?.(); scope.close(); }
  }
}
