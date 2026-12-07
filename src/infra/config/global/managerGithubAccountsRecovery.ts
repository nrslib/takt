import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, readFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
  try { return action(); }
  finally { releaseSync(path, content); }
}

export async function withManagerGithubAccountRecoveryGuard<T>(directory: string, signal: AbortSignal,
  action: () => Promise<T>): Promise<T> {
  const path = join(directory, managerGithubConfigRecoveryLockFilename);
  const content = Buffer.from(JSON.stringify({ pid: process.pid, token: randomUUID() }));
  const deadline = Date.now() + LOCK_WAIT_MS;
  let descriptor;
  while (descriptor === undefined) {
    signal.throwIfAborted();
    descriptor = await open(path, 'wx', 0o600).catch((error: unknown) => {
      if (hasCode(error, 'EEXIST')) return undefined;
      throw error;
    });
    if (descriptor !== undefined) break;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for global config recovery guard: ${path}`);
    await delay(RETRY_MS, undefined, { signal });
  }
  try {
    await descriptor.writeFile(content);
    await descriptor.sync();
  } catch (error) {
    await descriptor.close();
    await unlink(path).catch((cleanupError: unknown) => {
      if (!hasCode(cleanupError, 'ENOENT')) throw new AggregateError([error, cleanupError], 'Recovery guard write and cleanup failed');
    });
    throw error;
  }
  await descriptor.close();
  try { return await action(); }
  finally { await releaseAsync(path, content); }
}

function releaseSync(path: string, content: string): void {
  try {
    if (readFileSync(path, 'utf8') !== content) throw new Error(`Global config recovery guard ownership changed: ${path}`);
    unlinkSync(path);
  } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
}

async function releaseAsync(path: string, content: Buffer): Promise<void> {
  try {
    const current = await readFile(path);
    if (!current.equals(content)) throw new Error(`Global config recovery guard ownership changed: ${path}`);
    await unlink(path);
  } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
}
