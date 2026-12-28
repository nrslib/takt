import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync,
  statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { hasCode } from '../../daemon/privateFile.js';
import { managerGithubConfigFilename, managerGithubConfigLockFilename, maxManagerGithubConfigBytes, parseManagerGithubConfig } from './managerGithubAccountConfig.js';
import { withManagerGithubAccountRecoveryGuardSync } from './managerGithubAccountsRecoverySync.js';

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;

export function readManagerGithubAccountsSync(directory: string): Record<string, string> {
  return readGlobalConfigForSave(directory)?.daemon.manager_github_accounts ?? {};
}

export function readGlobalConfigForSave(directory: string): ReturnType<typeof parseManagerGithubConfig> | undefined {
  const path = join(directory, managerGithubConfigFilename);
  let entry;
  try { entry = lstatSync(path); }
  catch (error) { if (hasCode(error, 'ENOENT')) return undefined; throw error; }
  const target = entry.isSymbolicLink() ? realpathSync(path) : path;
  const fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Daemon configuration is not a regular file');
    const bytes = Buffer.alloc(maxManagerGithubConfigBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size === bytes.length) throw new Error('Daemon configuration exceeds capacity');
    return parseManagerGithubConfig(bytes.subarray(0, size).toString('utf8'));
  } finally { closeSync(fd); }
}

export function withManagerGithubAccountsLockSync<T>(directory: string, action: () => T): T {
  const lockPath = join(directory, managerGithubConfigLockFilename);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lockContent = JSON.stringify({ pid: process.pid, token: randomUUID() });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let descriptor: number | undefined;
  while (descriptor === undefined) {
    try {
      const acquired = openSync(lockPath, 'wx', 0o600);
      try { writeFileSync(acquired, lockContent, 'utf8'); }
      catch (error) {
        closeSync(acquired);
        try { unlinkSync(lockPath); } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Global config lock write and cleanup failed'); }
        throw error;
      }
      descriptor = acquired;
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      let existing: Buffer | undefined;
      try { existing = readFileSync(lockPath); }
      catch (readError) { if (!hasCode(readError, 'ENOENT')) throw readError; }
      if (existing !== undefined) {
        let owner: unknown;
        try { owner = JSON.parse(existing.toString('utf8')) as unknown; } catch { owner = undefined; }
        const pid = owner !== null && typeof owner === 'object' && 'pid' in owner ? owner.pid : undefined;
        if (Number.isSafeInteger(pid) && (pid as number) > 0) {
          if (pid === process.pid) throw new Error(`Global config lock is held by this process: ${lockPath}`);
          try { process.kill(pid as number, 0); }
          catch (processError) {
            if (!hasCode(processError, 'ESRCH')) throw processError;
            removeUnchangedLock(directory, lockPath, existing, () => {
              try { process.kill(pid as number, 0); return false; }
              catch (ownerError) { return hasCode(ownerError, 'ESRCH'); }
            });
          }
        } else {
          const metadata = statSync(lockPath, { throwIfNoEntry: false });
          if (metadata !== undefined && Date.now() - metadata.mtimeMs > LOCK_STALE_MS) {
            removeUnchangedLock(directory, lockPath, existing, () => {
              const current = statSync(lockPath, { throwIfNoEntry: false });
              return current !== undefined && Date.now() - current.mtimeMs > LOCK_STALE_MS;
            });
          }
        }
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for global config lock: ${lockPath}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  closeSync(descriptor);
  let result: T | undefined;
  let actionFailed = false;
  let actionError: unknown;
  try { result = action(); }
  catch (error) { actionFailed = true; actionError = error; }
  let releaseFailed = false;
  let releaseError: unknown;
  try {
    if (readFileSync(lockPath, 'utf8') !== lockContent) throw new Error(`Global config lock ownership changed: ${lockPath}`);
    unlinkSync(lockPath);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) { releaseFailed = true; releaseError = error; }
  }
  if (actionFailed && releaseFailed) throw new AggregateError([actionError, releaseError], 'Global config action and lock release failed');
  if (releaseFailed) throw releaseError;
  if (actionFailed) throw actionError;
  return result as T;
}

function removeUnchangedLock(directory: string, lockPath: string, expected: Buffer, stillStale: () => boolean): void {
  withManagerGithubAccountRecoveryGuardSync(directory, () => {
    let current: Buffer | undefined;
    try { current = readFileSync(lockPath); }
    catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
    if (current?.equals(expected) && stillStale()) unlinkSync(lockPath);
  });
}
