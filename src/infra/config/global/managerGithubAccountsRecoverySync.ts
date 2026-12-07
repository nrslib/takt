import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { hasCode } from '../../daemon/privateFile.js';
import { managerGithubConfigRecoveryLockFilename } from './managerGithubAccountConfig.js';

const LOCK_WAIT_MS = 5_000;
const RETRY_MS = 25;

export function withManagerGithubAccountRecoveryGuardSync<T>(directory: string, action: () => T): T {
  const path = join(directory, managerGithubConfigRecoveryLockFilename);
  const content = JSON.stringify({ pid: process.pid, token: randomUUID() });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let descriptor: number | undefined;
  while (descriptor === undefined) {
    try {
      descriptor = openSync(path, 'wx', 0o600);
      try { writeFileSync(descriptor, content, 'utf8'); }
      catch (error) {
        closeSync(descriptor);
        descriptor = undefined;
        try { unlinkSync(path); } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Recovery guard write and cleanup failed');
        }
        throw error;
      }
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for global config recovery guard: ${path}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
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
  try { releaseSync(path, content); }
  catch (error) { releaseFailed = true; releaseError = error; }
  if (actionFailed && releaseFailed) {
    throw new AggregateError([actionError, releaseError], 'Global config recovery action and guard release failed');
  }
  if (releaseFailed) throw releaseError;
  if (actionFailed) throw actionError;
  return result as T;
}

function releaseSync(path: string, content: string): void {
  try {
    if (readFileSync(path, 'utf8') !== content) throw new Error(`Global config recovery guard ownership changed: ${path}`);
    unlinkSync(path);
  } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
}
