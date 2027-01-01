import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ensurePrivateDirectory,
  PrivateArtifactContentWriteFailedError,
  PrivateArtifactPublicationConflictError,
  readPrivateFileState,
  writeNewPrivateFileWithMode,
  type PrivateFileState,
} from './private-file.js';

const LOCK_MODE = 0o600;
const LOCK_RETRY_DELAY_MS = 10;
const LOCK_TIMEOUT_MS = 10_000;
const lockWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

export class PrivateFileLockAcquisitionError extends Error {
  constructor(message: string, readonly code: string, readonly errno: number | undefined, options: ErrorOptions) {
    super(message, options);
  }
}

export interface PrivateFileExclusiveAsyncOptions {
  timeoutMs?: number;
  onWait?: () => void;
  signal?: AbortSignal;
  reportCommittedReleaseFailure?: (error: unknown) => void;
}

interface LockHolder {
  pid: number;
  token: string;
}

interface AcquiredPrivateFileLock {
  state: Extract<PrivateFileState, { exists: true }>;
  content: string;
}

function waitForLock(): void {
  Atomics.wait(lockWaitBuffer, 0, 0, LOCK_RETRY_DELAY_MS);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function parseLockHolder(content: string): LockHolder | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed === null
      || typeof parsed !== 'object'
      || !Number.isSafeInteger((parsed as Record<string, unknown>).pid)
      || typeof (parsed as Record<string, unknown>).token !== 'string') {
      return undefined;
    }
    return parsed as LockHolder;
  } catch {
    return undefined;
  }
}

function sameState(
  left: Extract<PrivateFileState, { exists: true }>,
  right: Extract<PrivateFileState, { exists: true }>,
): boolean {
  return left.stat.dev === right.stat.dev
    && left.stat.ino === right.stat.ino
    && left.contentSha256 === right.contentSha256;
}

function removeLockIfUnchanged(
  lockPath: string,
  expected: AcquiredPrivateFileLock,
): boolean {
  for (let verification = 0; verification < 2; verification += 1) {
    const current = readPrivateFileState(lockPath);
    if (!current.state.exists
      || !('content' in current)
      || !sameState(expected.state, current.state)
      || current.content.toString('utf-8') !== expected.content) {
      return false;
    }
  }
  try {
    unlinkSync(lockPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function recoverUnchangedDeadHolder(lockPath: string): void {
  const current = readPrivateFileState(lockPath);
  if (!current.state.exists) {
    return;
  }
  if (!('content' in current)) {
    throw new Error(`Private file lock content is missing: ${lockPath}`);
  }
  const content = current.content.toString('utf-8');
  const holder = parseLockHolder(content);
  if (holder === undefined || isProcessAlive(holder.pid)) {
    return;
  }
  removeLockIfUnchanged(lockPath, { state: current.state, content });
}

function tryAcquirePrivateFileLock(lockPath: string): AcquiredPrivateFileLock | undefined {
  const holder: LockHolder = { pid: process.pid, token: randomUUID() };
  const content = JSON.stringify(holder);
  try {
    try {
      writeNewPrivateFileWithMode(lockPath, content, LOCK_MODE);
    } catch (error) {
      // Only a failed unpublished temporary artifact is safe to retry.
      if (((error as NodeJS.ErrnoException).code === 'ENOSPC')
        || error instanceof PrivateArtifactContentWriteFailedError) {
        throw new PrivateFileLockAcquisitionError(error instanceof Error ? error.message : String(error), 'ENOSPC', (error as NodeJS.ErrnoException).errno, { cause: error });
      }
      throw error;
    }
    const acquired = readPrivateFileState(lockPath);
    if (!acquired.state.exists
      || !('content' in acquired)
      || acquired.content.toString('utf-8') !== content) {
      throw new Error(`Private file lock identity changed after acquisition: ${lockPath}`);
    }
    return { state: acquired.state, content };
  } catch (error) {
    if (!(error instanceof PrivateArtifactPublicationConflictError)
      && !String(error).includes('already exists')) {
      throw error;
    }
  }
  try { recoverUnchangedDeadHolder(lockPath); } catch (error) {
    // A holder can release the lock between the recovery snapshot's stat and open.
    if (!(error instanceof PrivateArtifactPublicationConflictError)
      && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return undefined;
}

function assertLockDeadline(lockPath: string, deadline: number): void {
  if (Date.now() >= deadline) {
    throw new Error(`Timed out waiting for private file lock: ${lockPath}`);
  }
}

function acquirePrivateFileLock(lockPath: string, onWait?: () => void): AcquiredPrivateFileLock {
  ensurePrivateDirectory(dirname(lockPath));
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (true) {
    const acquired = tryAcquirePrivateFileLock(lockPath);
    if (acquired !== undefined) return acquired;
    assertLockDeadline(lockPath, deadline);
    onWait?.();
    waitForLock();
  }
}

/** Wait without blocking other users of the same file in this process. */
export async function runPrivateFileExclusiveAsync<Result>(
  lockPath: string,
  action: () => Result | PromiseLike<Result>,
  options: PrivateFileExclusiveAsyncOptions = {},
): Promise<Result> {
  ensurePrivateDirectory(dirname(lockPath));
  const deadline = Date.now() + (options.timeoutMs ?? (options.signal === undefined ? LOCK_TIMEOUT_MS : Infinity));
  while (true) {
    options.signal?.throwIfAborted();
    const acquired = tryAcquirePrivateFileLock(lockPath);
    if (acquired !== undefined) return runWithAcquiredLockAsync(lockPath, acquired, action, options.reportCommittedReleaseFailure);
    assertLockDeadline(lockPath, deadline);
    options.onWait?.();
    if (options.signal === undefined) {
      await new Promise<void>((resolve) => setTimeout(resolve, LOCK_RETRY_DELAY_MS));
    } else {
      try { await delay(LOCK_RETRY_DELAY_MS, undefined, { signal: options.signal }); }
      catch (error) { options.signal.throwIfAborted(); throw error; }
    }
  }
}

export function runPrivateFileExclusive<Result>(
  lockPath: string,
  action: () => Result,
  onWait?: () => void,
): Result {
  const acquired = acquirePrivateFileLock(lockPath, onWait);
  return runWithAcquiredLock(lockPath, acquired, action);
}

function releasePrivateFileLock(
  lockPath: string,
  acquired: AcquiredPrivateFileLock,
): unknown {
  try {
    if (!removeLockIfUnchanged(lockPath, acquired)) {
      throw new Error(`Private file lock ownership changed before release: ${lockPath}`);
    }
    return undefined;
  } catch (error) {
    return error;
  }
}

function combineLockActionErrors(
  lockPath: string,
  actionFailed: boolean,
  actionError: unknown,
  releaseError: unknown,
): never | undefined {
  const releaseFailed = releaseError !== undefined;
  if (actionFailed && releaseFailed) {
    throw new AggregateError(
      [actionError, releaseError],
      `Private file action and lock release both failed: ${lockPath}`,
    );
  }
  if (actionFailed) {
    throw actionError;
  }
  if (releaseFailed) {
    throw releaseError;
  }
  return undefined;
}

function runWithAcquiredLock<Result>(
  lockPath: string,
  acquired: AcquiredPrivateFileLock,
  action: () => Result,
): Result {
  let result!: Result;
  let actionFailed = false;
  let actionError: unknown;
  try {
    result = action();
  } catch (error) {
    actionFailed = true;
    actionError = error;
  }
  const releaseError = releasePrivateFileLock(lockPath, acquired);
  combineLockActionErrors(lockPath, actionFailed, actionError, releaseError);
  return result;
}

async function runWithAcquiredLockAsync<Result>(
  lockPath: string,
  acquired: AcquiredPrivateFileLock,
  action: () => Result | PromiseLike<Result>,
  reportCommittedReleaseFailure: PrivateFileExclusiveAsyncOptions['reportCommittedReleaseFailure'],
): Promise<Result> {
  let result!: Result;
  let actionFailed = false;
  let actionError: unknown;
  try {
    const value = action();
    // A synchronous lock user in this process cannot wait for a pending microtask to release the lock.
    result = typeof (value as PromiseLike<Result> | undefined)?.then === 'function' ? await value : value as Result;
  } catch (error) {
    actionFailed = true;
    actionError = error;
  }
  const releaseError = releasePrivateFileLock(lockPath, acquired);
  if (!actionFailed && releaseError !== undefined && reportCommittedReleaseFailure !== undefined) {
    const failure = releaseError instanceof Error && (releaseError as NodeJS.ErrnoException).code === 'EIO'
      ? releasePrivateFileLock(lockPath, acquired)
      : releaseError;
    if (failure !== undefined) reportCommittedReleaseFailure(failure);
    return result;
  }
  combineLockActionErrors(lockPath, actionFailed, actionError, releaseError);
  return result;
}
