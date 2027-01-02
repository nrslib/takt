import { open, stat, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { DAEMON_SAVE_RETRY_DELAYS_MS, DAEMON_SAVE_TIMEOUT_MS, type AsyncLock, type DaemonSaveLockTiming, type IoOptions, type ProcessOwner } from '../../core/daemon/io.js';
import { ensurePrivateDirectory, hasCode, preparePrivateFileWrite, readPrivateFile, writePrivateFile } from './privateFile.js';
import { DaemonStorageDeadlineError, ioScope, PublishedFileSyncError } from './io.js';
import { reportDaemonError, writeDaemonDiagnostic, type DiagnosticWriter } from './diagnostics.js';
import { observeProcess, readProcessOwner } from './process.js';

const RETRY_MS = 25;
const RECOVERY_INTERVAL_MS = 1000;
const STALE_MS = 30_000;
const LOCK_CONTENT_LIMIT = 16 * 1024;
const SLOW_SAVE_MS = 5_000;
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

const localReservation = Symbol('localLockReservation');

interface LocalReservation {
  ready: Promise<void>;
  release(): void;
}

function reserveLocal(path: string, signal: AbortSignal, failIfLocked: true | undefined): LocalReservation {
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
  return { ready: previous, release };
}

async function waitToRetry(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await waitWithSignal(new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }), signal); }
  finally { clearTimeout(timer); }
}

function reportDaemonSave(operation: string, attempt: number, outcome: string, lockWaitMs: number,
  writeMs: number, writer?: DiagnosticWriter): void {
  if (lockWaitMs + writeMs > SLOW_SAVE_MS || outcome === 'retry' || attempt > 1) {
    writeDaemonDiagnostic('info', `Daemon storage ${operation} attempt=${attempt} outcome=${outcome} lockWaitMs=${Math.round(lockWaitMs)} writeMs=${Math.round(writeMs)}`, writer);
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

function isTransientReleaseError(error: unknown): boolean {
  return hasCode(error, 'EIO') || hasCode(error, 'EAGAIN');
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
  recoveryGuard?: (action: () => Promise<void>, signal: AbortSignal) => Promise<void>;
}

export type MeasureSaveWrite = <T>(action: () => T) => T;

function createWriteMeasurement() {
  let milliseconds = 0;
  const measureWrite: MeasureSaveWrite = (write) => {
    const started = performance.now();
    const record = () => { milliseconds += performance.now() - started; };
    let pending = false;
    try {
      const result = write();
      if (result instanceof Promise) {
        void result.then(record, record);
        pending = true;
      }
      return result;
    } finally {
      if (!pending) record();
    }
  };
  return { measureWrite, get milliseconds() { return milliseconds; } };
}

/** Measures a write whose assignment locks are held by the caller in a different process. */
export async function measureDaemonSaveWrite<T>(operation: string, timing: DaemonSaveLockTiming,
  action: (measureWrite: MeasureSaveWrite) => Promise<T>): Promise<T> {
  const measurement = createWriteMeasurement();
  let outcome = 'failed';
  try {
    const result = await action(measurement.measureWrite);
    outcome = 'saved';
    return result;
  } finally {
    reportDaemonSave(operation, timing.attempt, outcome, timing.lockWaitMs, measurement.milliseconds);
  }
}

export interface DaemonSaveAttempt {
  signal: AbortSignal;
  measureWrite: MeasureSaveWrite;
  recordLockWait(milliseconds: number): void;
  throwIfExpired(): void;
  write<T>(action: (signal: AbortSignal) => Promise<T>): Promise<T>;
  writePending<T>(action: (signal: AbortSignal) => Promise<T>): Promise<T>;
  writeFile(path: string, content: string, measureWrite?: MeasureSaveWrite): Promise<void>;
  /** 操作が確定済みの結果を確認したことを記録する。 */
  markCommitted(): void;
  /** Defer to a downstream operation's own deadline without retrying its side effects. */
  handOff(): void;
}

interface DaemonSaveOptions extends FileLockContentionOptions {
  signal: AbortSignal;
  operation: string;
  acquisitionOnly?: true;
  retryIo?: true;
  retryDirectorySyncFailure?: true;
  recoverCommittedReleaseIo?: true;
  diagnosticWriter?: DiagnosticWriter;
  reportCommittedReleaseFailure?: (error: unknown) => void;
  acquireFileLock?: (path: string, signal: AbortSignal) => Promise<(retryOnIoError?: boolean) => void>;
  /** Reserve a place in the queue when the action acquires the file under another lock. */
  queueOnlyPaths?: readonly string[];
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
  const timeout = new AbortController();
  const deadline = new DOMException('I/O deadline exceeded', 'TimeoutError');
  const closed = new AbortController();
  const signal = AbortSignal.any([options.signal, timeout.signal]);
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
      if (!publishing && remaining <= 0) throw deadline;
      previousCheck = observedAt;
      wasPublishing = publishing;
      // Reaching the deadline wakes this same owner check before a timeout can be reported.
      await delay(publishing ? RETRY_MS : Math.min(RETRY_MS, remaining), undefined, { signal: watching });
    }
  };
  void watchOwner().catch((error: unknown) => {
    if (!watching.aborted) timeout.abort(error);
  });
  return { signal, deadline, close: () => closed.abort() };
}

export class FileLockBusyError extends Error {
  constructor() { super('File lock is held'); }
}

export class FileAsyncLock implements AsyncLock {
  private reserveSaveLocks(paths: readonly string[], options: DaemonSaveOptions) {
    const physicalPaths = new Set(paths.map((path) => resolve(path)));
    const queuePaths = options.queueOnlyPaths?.map((path) => resolve(path)) ?? [];
    const locks = [...new Set([...queuePaths, ...physicalPaths])].map((path) => ({
      path, reservation: undefined as LocalReservation | undefined,
      unlock: undefined as ((retryOnIoError?: boolean) => void | Promise<void>) | undefined,
    }));
    return {
      acquisitionPath: paths.length === 1 && queuePaths.length === 0 ? locks[0]?.path : undefined,
      acquire: async (signal: AbortSignal) => {
        for (const lock of locks) {
          if (lock.unlock !== undefined) continue;
          lock.reservation ??= reserveLocal(lock.path, signal, options.failIfLocked);
          if (!physicalPaths.has(lock.path)) {
            await waitWithSignal(lock.reservation.ready, signal);
          } else if (options.acquireFileLock === undefined) {
            lock.unlock = await this.acquire(lock.path, { ...options, signal, timeoutMs: DAEMON_SAVE_TIMEOUT_MS,
              [localReservation]: lock.reservation });
          } else {
            await waitWithSignal(lock.reservation.ready, signal);
            lock.unlock = await options.acquireFileLock(lock.path, signal);
          }
        }
      },
      release: async (failures: unknown[], reportFailure?: (error: unknown) => void, recoverCommittedIo = false) => {
        for (const lock of locks.reverse()) {
          try { await lock.unlock?.(reportFailure !== undefined || recoverCommittedIo); }
          catch (error) {
            if (reportFailure !== undefined) reportFailure(error);
            else if (recoverCommittedIo && isTransientReleaseError(error)) reportDaemonError(error);
            else failures.push(error);
          } finally { lock.reservation?.release(); }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'Lock action and release failed');
      },
    };
  }

  async save<T>(paths: readonly string[], options: DaemonSaveOptions, action: (attempt: DaemonSaveAttempt) => Promise<T>): Promise<T> {
    const locks = this.reserveSaveLocks(paths, options);
    let result: { value: T; committed: boolean };
    try { result = await this.trySave(options, locks.acquire, action, locks.acquisitionPath); }
    catch (error) { await locks.release([error]); throw error; }
    const recoverCommittedIo = options.retryIo === true || (options.recoverCommittedReleaseIo === true && result.committed);
    await locks.release([], options.reportCommittedReleaseFailure, recoverCommittedIo);
    return result.value;
  }

  async acquireForSave(paths: readonly string[], options: DaemonSaveOptions): Promise<{ release(): Promise<void>; timing: DaemonSaveLockTiming }> {
    const acquisition: DaemonSaveOptions = { ...options, acquisitionOnly: true };
    const locks = this.reserveSaveLocks(paths, acquisition);
    try {
      const { timing } = await this.trySave(acquisition, locks.acquire, async () => {}, locks.acquisitionPath);
      return { release: () => locks.release([]), timing };
    }
    catch (error) { await locks.release([error]); throw error; }
  }

  private async trySave<T>(options: DaemonSaveOptions, acquire: (signal: AbortSignal) => Promise<void>,
    action: (attempt: DaemonSaveAttempt) => Promise<T>, acquisitionPath: string | undefined,
  ): Promise<{ value: T; committed: boolean; timing: DaemonSaveLockTiming }> {
    const timeout = { signal: options.signal, timeoutMs: DAEMON_SAVE_TIMEOUT_MS };
    const publicationPurpose = options.pauseAcquisitionTimeoutFor;
    const startScope = () => options.acquisitionOnly === true && acquisitionPath !== undefined && publicationPurpose !== undefined
      ? acquisitionScope(acquisitionPath, timeout, publicationPurpose) : ioScope(timeout);
    const startAttempt = () => ({ scope: startScope(),
      started: performance.now(), acquired: undefined as number | undefined, additionalWaitMs: 0,
      measurement: createWriteMeasurement(), finished: false });
    let index = 0;
    let attempt = startAttempt();
    let deadline: DOMException | undefined;
    const lockTiming = (): DaemonSaveLockTiming => ({
      attempt: index + 1, lockWaitMs: (attempt.acquired ?? performance.now()) - attempt.started + attempt.additionalWaitMs,
    });
    const finishAttempt = (outcome: string) => {
      if (attempt.finished) return;
      attempt.finished = true;
      attempt.scope.close();
      const timing = lockTiming();
      reportDaemonSave(options.operation, timing.attempt, outcome, timing.lockWaitMs,
        attempt.measurement.milliseconds, options.diagnosticWriter);
    };
    const retry = async (error: unknown, retryIo: boolean) => {
      const expired = error === attempt.scope.deadline;
      if (!expired && !(retryIo && (hasCode(error, 'EIO') || error instanceof PublishedFileSyncError))) throw error;
      options.signal.throwIfAborted();
      if (expired) deadline = attempt.scope.deadline;
      const backoff = DAEMON_SAVE_RETRY_DELAYS_MS[index];
      if (backoff === undefined) {
        finishAttempt('exhausted');
        throw deadline === undefined ? error : new DaemonStorageDeadlineError(deadline);
      }
      finishAttempt('retry');
      await waitToRetry(backoff, options.signal);
      index++;
      attempt = startAttempt();
    };

    let committed = false;
    const attemptSignal = () => options.acquisitionOnly === true ? options.signal : attempt.scope.signal;
    const markCommitted = () => { committed = true; attempt.scope.close(); };
    const measureWrite: MeasureSaveWrite = (write) => attempt.measurement.measureWrite(write);
    const throwIfExpired = () => {
      attemptSignal().throwIfAborted();
      if (!committed && options.acquisitionOnly !== true && performance.now() - attempt.started >= DAEMON_SAVE_TIMEOUT_MS) {
        throw attempt.scope.deadline;
      }
    };
    const writeOnce: DaemonSaveAttempt['write'] = async (save) => {
      const signal = committed ? options.signal : attemptSignal();
      signal.throwIfAborted();
      return measureWrite(() => save(signal));
    };
    const write: DaemonSaveAttempt['write'] = async (save) => {
      const value = await writeOnce(save);
      committed = true;
      return value;
    };
    const writePending: DaemonSaveAttempt['writePending'] = async (save) => {
      for (;;) {
        try { return await writeOnce(save); }
        catch (error) {
          if (committed) throw error;
          await retry(error, true);
          // Keep the lock and the original record while retrying a write or completing its directory sync.
          attempt.acquired = attempt.started;
        }
      }
    };
    const writeFile: DaemonSaveAttempt['writeFile'] = async (path, content, measure) => {
      const save = options.retryIo === true
        ? preparePrivateFileWrite(path, content, reportDaemonError, options.retryDirectorySyncFailure)
        : (signal: AbortSignal) => writePrivateFile(path, content, signal, { reportCommittedCleanupFailure: reportDaemonError });
      const publish = (signal: AbortSignal) => measure === undefined ? save(signal) : measure(() => save(signal));
      if (options.retryIo !== true) return write(publish);
      await writePending(publish);
      committed = true;
    };

    try {
      for (;;) {
        try {
          await acquire(attempt.scope.signal);
          attempt.scope.signal.throwIfAborted();
          attempt.acquired = performance.now();
          if (options.acquisitionOnly === true) attempt.scope.close();
          const value = await action({
            get signal() { return attemptSignal(); }, measureWrite, throwIfExpired, markCommitted, write, writePending, writeFile,
            recordLockWait: (milliseconds) => { attempt.additionalWaitMs += milliseconds; },
            handOff: () => { attemptSignal().throwIfAborted(); markCommitted(); },
          });
          if (!committed && options.acquisitionOnly !== true) attempt.scope.signal.throwIfAborted();
          finishAttempt('saved');
          return { value, committed, timing: lockTiming() };
        } catch (error) {
          if (committed || attempt.finished) throw error;
          // Acquisition-only actions can perform external side effects after the lock is obtained.
          await retry(error, options.retryIo === true && (attempt.acquired === undefined || options.acquisitionOnly !== true));
        }
      }
    } finally {
      finishAttempt('failed');
    }
  }

  exclusive<T>(path: string, action: (measureWrite: MeasureSaveWrite) => Promise<T>, options: IoOptions): Promise<T> {
    return this.runExclusive(path, action, options, 'operation');
  }

  exclusiveWithAcquisitionTimeout<T>(path: string, action: (measureWrite: MeasureSaveWrite) => Promise<T>, options: IoOptions & FileLockOwnershipOptions,
    reportCommittedReleaseFailure?: (error: unknown) => void): Promise<T> {
    return this.runExclusive(path, action, options, 'acquisition', reportCommittedReleaseFailure);
  }

  private async runExclusive<T>(
    path: string, action: (measureWrite: MeasureSaveWrite) => Promise<T>, options: IoOptions & FileLockOwnershipOptions, timeoutScope: 'operation' | 'acquisition',
    reportCommittedReleaseFailure?: (error: unknown) => void,
  ): Promise<T> {
    const scope = options.pauseAcquisitionTimeoutFor === undefined ? ioScope(options) : undefined;
    const signal = scope?.signal ?? options.signal;
    const started = performance.now();
    let acquired: number | undefined;
    const measurement = createWriteMeasurement();
    let outcome = 'failed';
    try {
      const release = await this.acquire(path, { ...options, signal });
      acquired = performance.now();
      let value!: T;
      let failure: unknown;
      let failed = false;
      try {
        signal.throwIfAborted();
        if (timeoutScope === 'acquisition') scope?.close();
        value = await action(measurement.measureWrite);
        if (timeoutScope === 'operation') signal.throwIfAborted();
      } catch (error) { failed = true; failure = error; }
      try { await release(!failed && reportCommittedReleaseFailure !== undefined); } catch (error) {
        if (failed) throw new AggregateError([failure, error], 'Lock action and release failed');
        if (reportCommittedReleaseFailure === undefined) throw error;
        reportCommittedReleaseFailure(error);
      }
      if (failed) throw failure;
      outcome = 'saved';
      return value;
    } finally {
      scope?.close();
      const lockWaitMs = (acquired ?? performance.now()) - started;
      reportDaemonSave('exclusive', 1, outcome, lockWaitMs, measurement.milliseconds);
    }
  }

  async acquire(path: string, options: IoOptions & FileLockContentionOptions & { [localReservation]?: LocalReservation }): Promise<(retryOnIoError?: boolean) => Promise<void>> {
    const absolute = resolve(path);
    const purpose = options.pauseAcquisitionTimeoutFor;
    const reservation = options[localReservation];
    // Grouped saves already supply the shared attempt deadline for their reserved locks.
    const scope = reservation !== undefined ? { signal: options.signal, close() {} }
      : purpose === undefined ? ioScope(options) : acquisitionScope(absolute, options, purpose);
    let content: Buffer | undefined;
    let releaseLocal: (() => void) | undefined;
    try {
      const local = reservation ?? reserveLocal(absolute, scope.signal, options.failIfLocked);
      if (reservation === undefined) releaseLocal = local.release;
      await waitWithSignal(local.ready, scope.signal);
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
          await (options.recoveryGuard === undefined ? runRecovery() : options.recoveryGuard(runRecovery, scope.signal));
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
            if (!retryOnIoError || !isTransientReleaseError(error)) throw error;
            return removeUnchanged(absolute, ownedContent);
          });
          if (!removed) throw new Error(`Lock ownership changed: ${absolute}`);
        } catch (error) {
          if (retryOnIoError && isTransientReleaseError(error)) abandonedCommittedLocks.set(absolute, ownedContent);
          throw error;
        } finally { ownedLocal?.(); }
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
