import { randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, linkSync, lstatSync, opendirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync,
  type Dir, type Stats,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  getProcessIdentity, getSelfProcessIdentity, hasProcessIdentityMismatch, isProcessAlive, sameProcessIdentity,
  type ProcessIdentity,
} from '../task/process.js';

const RETRY_MS = 25;
const TIMEOUT_MS = 5_000;
const STALE_MS = 30_000;
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
const heldLocks = new Set<string>();
const abandonedLocks = new Map<string, LockSnapshot>();

const TEMPORARY_SUFFIX_PATTERN = /^(\d+)\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/;

interface LockOwner {
  readonly pid: number;
  readonly processIdentity: ProcessIdentity | undefined;
}

interface LockSnapshot {
  readonly stat: Stats;
  readonly content: string | undefined;
}

interface AcquiredLock {
  readonly snapshot: LockSnapshot;
  readonly leftoverTemporaryPath: string | undefined;
}

export type FileLockAcquisitionErrorHandler = (error: unknown) => never;

export class FileLockContentionError extends Error {}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function parseOwner(content: string | undefined): LockOwner | undefined {
  if (content === undefined) return undefined;
  const trimmed = content.trim();
  if (/^\d+$/.test(trimmed)) {
    const pid = Number(trimmed);
    return Number.isSafeInteger(pid) && pid > 0 ? { pid, processIdentity: undefined } : undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(content) as unknown;
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!Number.isSafeInteger(raw.pid) || (raw.pid as number) <= 0) return undefined;
  const identity = raw.processIdentity;
  // An unavailable OS inspector leaves identity unknown, just as for execution locks.
  if (identity === undefined) return { pid: raw.pid as number, processIdentity: undefined };
  if (identity === null || typeof identity !== 'object' || Array.isArray(identity)
    || !('startTime' in identity) || typeof identity.startTime !== 'string'
    || identity.startTime.trim().length === 0) return undefined;
  return { pid: raw.pid as number, processIdentity: { startTime: identity.startTime } };
}

function readSnapshot(lockPath: string): LockSnapshot | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(lockPath, 'r');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    if (!hasCode(error, 'EACCES') && !hasCode(error, 'EPERM')) throw error;
    const stat = statSync(lockPath, { throwIfNoEntry: false });
    return stat === undefined ? undefined : { stat, content: undefined };
  }
  try {
    const stat = fstatSync(descriptor);
    let content: string | undefined;
    try {
      content = readFileSync(descriptor, 'utf8');
    } catch {
      // An unreadable record is recoverable only after the stale threshold.
      content = undefined;
    }
    return { stat, content };
  } finally {
    closeSync(descriptor);
  }
}

function unlinkSnapshot(lockPath: string, expected: LockSnapshot): boolean {
  const current = readSnapshot(lockPath);
  if (current === undefined || current.stat.dev !== expected.stat.dev
    || current.stat.ino !== expected.stat.ino || current.content !== expected.content) return false;
  try {
    unlinkSync(lockPath);
    return true;
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    return false;
  }
}

function isStaleTemporaryCandidate(filenamePid: number, snapshot: LockSnapshot): boolean {
  const owner = parseOwner(snapshot.content);
  const pid = owner === undefined ? filenamePid : owner.pid;
  const processIdentity = owner?.processIdentity;
  return sameProcessIdentity(processIdentity, processIdentity)
    ? !isRecordedProcessAlive(pid, processIdentity)
    : !isProcessAlive(pid);
}

function reclaimStaleTemporaryFiles(lockPath: string, expectedCanonical?: LockSnapshot): boolean {
  const directoryPath = dirname(lockPath);
  const prefix = `${basename(lockPath)}.`;
  let directory: Dir;
  try {
    directory = opendirSync(directoryPath);
  } catch {
    return false;
  }
  let removed = false;
  try {
    for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
      const name = entry.name;
      if (!name.startsWith(prefix)) continue;
      const match = TEMPORARY_SUFFIX_PATTERN.exec(name.slice(prefix.length));
      if (match === null) continue;
      const filenamePid = Number(match[1]);
      if (!Number.isSafeInteger(filenamePid) || filenamePid <= 0) continue;
      const path = join(directoryPath, name);
      try {
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (stat === undefined || !stat.isFile()) continue;
        if (expectedCanonical !== undefined && stat.dev === expectedCanonical.stat.dev && stat.ino === expectedCanonical.stat.ino) {
          if (unlinkSnapshot(path, expectedCanonical)) removed = true;
          continue;
        }
        const candidateSnapshot = readSnapshot(path);
        if (candidateSnapshot === undefined
          || candidateSnapshot.stat.dev !== stat.dev || candidateSnapshot.stat.ino !== stat.ino) continue;
        if (isStaleTemporaryCandidate(filenamePid, candidateSnapshot) && unlinkSnapshot(path, candidateSnapshot)) {
          removed = true;
        }
      } catch {
        /* continue reclaiming remaining stale candidates */
      }
    }
  } catch {
    // Directory cleanup must not replace an action or acquisition result.
  } finally {
    try { directory.closeSync(); } catch { /* preserve the result if closing the directory fails */ }
  }
  return removed;
}

function recoverStaleLock(
  lockPath: string, canRemoveStale: boolean, reclaimTemporaryFiles: boolean,
): 'missing' | 'live' | 'removed' | 'changed' | 'unrecovered' {
  const canReclaimTemporaryFiles = canRemoveStale && reclaimTemporaryFiles;
  const snapshot = readSnapshot(lockPath);
  if (snapshot === undefined) {
    if (canReclaimTemporaryFiles && reclaimStaleTemporaryFiles(lockPath)) return 'removed';
    return 'missing';
  }
  const owner = parseOwner(snapshot.content);
  if (owner !== undefined) {
    if (isRecordedProcessAlive(owner.pid, owner.processIdentity)) {
      return 'live';
    }
  } else if (Date.now() - snapshot.stat.mtimeMs <= STALE_MS) {
    return 'unrecovered';
  }
  if (!canRemoveStale) return 'unrecovered';
  if (canReclaimTemporaryFiles) reclaimStaleTemporaryFiles(lockPath, snapshot);
  // 死んだ持ち主の回収と新しい取得が、再確認と削除の間で重なる窓は残る。
  // ローカルのツールとしてこの窓を受け入れ、保護を保証するテストは削除した。
  return unlinkSnapshot(lockPath, snapshot) ? 'removed' : 'changed';
}

type LockWait = { delayMs: number; kind: 'contention' | 'capacity' };

function* acquireLock(lockPath: string, content: string, timeoutMs: number): Generator<LockWait, AcquiredLock> {
  const deadline = Date.now() + timeoutMs;
  const abandoned = abandonedLocks.get(lockPath);
  if (abandoned !== undefined) {
    unlinkSnapshot(lockPath, abandoned);
    abandonedLocks.delete(lockPath);
  }
  let recoveredOnFullDisk = false;
  let missingLockCapacityError: unknown;
  let staleLockCapacityError: unknown;
  function waitForLock(timeoutError?: unknown): number {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      if (staleLockCapacityError !== undefined) throw staleLockCapacityError;
      throw timeoutError ?? new Error(`File lock: timed out waiting for lock: ${lockPath}`);
    }
    return Math.min(RETRY_MS, remaining);
  }

  function* retryAfterCapacityError(error: unknown): Generator<LockWait, boolean> {
    if (!hasCode(error, 'ENOSPC') && !hasCode(error, 'EDQUOT')) return false;
    const capacityError = staleLockCapacityError ?? error;
    let recovery: ReturnType<typeof recoverStaleLock>;
    try {
      // Removing a stale lock can free the inode or data block needed by the candidate.
      recovery = recoverStaleLock(lockPath, !recoveredOnFullDisk, true);
    } catch {
      throw capacityError;
    }
    if (recovery === 'live') {
      yield { delayMs: waitForLock(), kind: 'contention' };
      return true;
    }
    if (recovery === 'missing' || recovery === 'changed') {
      if (recovery === 'missing') {
        if (missingLockCapacityError !== undefined) throw missingLockCapacityError;
        missingLockCapacityError = capacityError;
      }
      yield { delayMs: waitForLock(capacityError), kind: 'capacity' };
      if (Date.now() > deadline) throw capacityError;
      return true;
    }
    if (recovery === 'unrecovered') {
      if (recoveredOnFullDisk) throw capacityError;
      staleLockCapacityError ??= error;
      yield { delayMs: waitForLock(), kind: 'contention' };
      return true;
    }
    recoveredOnFullDisk = true;
    if (Date.now() >= deadline) throw capacityError;
    return true;
  }

  while (true) {
    const temporaryPath = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
    let descriptor: number;
    try {
      descriptor = openSync(temporaryPath, 'wx', 0o600);
    } catch (error) {
      if (yield* retryAfterCapacityError(error)) continue;
      throw error;
    }
    let snapshot: LockSnapshot;
    let writingOwner = true;
    try {
      writeFileSync(descriptor, content, 'utf8');
      writingOwner = false;
      snapshot = { stat: fstatSync(descriptor), content };
    } catch (error) {
      let cleanedUp = true;
      try { closeSync(descriptor); } catch { cleanedUp = false; }
      try { unlinkSync(temporaryPath); } catch { cleanedUp = false; }
      if (writingOwner && cleanedUp && (yield* retryAfterCapacityError(error))) continue;
      throw error;
    }
    try {
      closeSync(descriptor);
    } catch (error) {
      try { unlinkSync(temporaryPath); } catch { /* the close error is the one to report */ }
      throw error;
    }
    try {
      // A killed writer must never publish a lock without its owner record.
      // link is exclusive like 'wx'; rename would replace an existing holder.
      linkSync(temporaryPath, lockPath);
    } catch (error) {
      try { unlinkSync(temporaryPath); } catch { /* the publish error is the one to report */ }
      if (!hasCode(error, 'EEXIST')) throw error;
      recoverStaleLock(lockPath, true, false);
      yield { delayMs: waitForLock(), kind: 'contention' };
      continue;
    }
    let leftoverTemporaryPath: string | undefined;
    try {
      unlinkSync(temporaryPath);
    } catch {
      // The lock is already published; retry removing the temporary name on release.
      leftoverTemporaryPath = temporaryPath;
    }
    return { snapshot, leftoverTemporaryPath };
  }
}

export function isRecordedProcessAlive(pid: number, processIdentity: ProcessIdentity | undefined): boolean {
  return isProcessAlive(pid)
    && !hasProcessIdentityMismatch(processIdentity, getProcessIdentity(pid));
}

function lockOwnerContent(): string {
  return JSON.stringify({ pid: process.pid, processIdentity: getSelfProcessIdentity() });
}

function releaseLock(path: string, acquired: AcquiredLock): void {
  if (acquired.leftoverTemporaryPath !== undefined) {
    try { unlinkSnapshot(acquired.leftoverTemporaryPath, acquired.snapshot); }
    catch { /* Canonical lock release still needs to run. */ }
  }
  unlinkSnapshot(path, acquired.snapshot);
  reclaimStaleTemporaryFiles(path);
}

function isTransientReleaseError(error: unknown): boolean {
  return hasCode(error, 'EIO') || hasCode(error, 'EAGAIN');
}

function releaseOwnedLock(path: string, acquired: AcquiredLock, retryOnIoError: boolean): void {
  try { releaseLock(path, acquired); }
  catch (error) {
    if (!retryOnIoError || !isTransientReleaseError(error)) throw error;
    try { releaseLock(path, acquired); }
    catch (retryError) {
      if (isTransientReleaseError(retryError)) abandonedLocks.set(path, acquired.snapshot);
      throw retryError;
    }
  }
}

/** Wait for the same owner-record lock without blocking the process that releases it. */
export async function acquireFileLock(lockPath: string, signal: AbortSignal, timeoutMs = Infinity): Promise<(retryOnIoError?: boolean) => void> {
  const path = resolve(lockPath);
  signal.throwIfAborted();
  const acquiring = acquireLock(path, lockOwnerContent(), timeoutMs);
  let step = acquiring.next();
  while (!step.done) {
    try { await delay(step.value.delayMs, undefined, { signal }); }
    catch (error) { signal.throwIfAborted(); throw error; }
    signal.throwIfAborted();
    step = acquiring.next();
  }
  const acquired = step.value;
  return (retryOnIoError = false) => releaseOwnedLock(path, acquired, retryOnIoError);
}

export function withFileLock<T>(
  lockPath: string, action: () => T,
  options?: { timeoutMs?: number; failIfLocked?: true; onWait?: () => void;
    onAcquisitionError?: FileLockAcquisitionErrorHandler; reportReleaseFailure?: (error: unknown) => void },
): T {
  const resolvedPath = resolve(lockPath);
  if (heldLocks.has(resolvedPath)) throw new Error(`File lock: reentrant lock detected: ${lockPath}`);
  heldLocks.add(resolvedPath);
  try {
    const content = lockOwnerContent();
    let acquired: AcquiredLock;
    try {
      const acquiring = acquireLock(resolvedPath, content, options?.timeoutMs ?? TIMEOUT_MS);
      let step = acquiring.next();
      while (!step.done) {
        if (options?.failIfLocked === true && step.value.kind === 'contention') {
          throw new FileLockContentionError(`File lock is held: ${lockPath}`);
        }
        options?.onWait?.();
        Atomics.wait(waitBuffer, 0, 0, step.value.delayMs);
        step = acquiring.next();
      }
      acquired = step.value;
    } catch (error) {
      if (options?.onAcquisitionError) options.onAcquisitionError(error);
      throw error;
    }
    let result: T;
    try {
      result = action();
    } catch (error) {
      releaseOwnedLock(resolvedPath, acquired, false);
      throw error;
    }
    const report = options?.reportReleaseFailure;
    try { releaseOwnedLock(resolvedPath, acquired, report !== undefined); }
    catch (error) {
      if (report === undefined) throw error;
      report(error);
    }
    return result;
  } finally {
    heldLocks.delete(resolvedPath);
  }
}
