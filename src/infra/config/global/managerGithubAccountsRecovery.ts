import { open, readFile, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hasCode } from '../../daemon/privateFile.js';
import { managerGithubConfigRecoveryLockFilename } from './managerGithubAccountConfig.js';
import { managerGithubAccountRecoveryGuardIsStale } from './managerGithubAccountsRecoveryOwner.js';

const LOCK_WAIT_MS = 5_000;
const RETRY_MS = 25;

export async function withManagerGithubAccountRecoveryGuard<T>(directory: string, signal: AbortSignal,
  action: () => Promise<T>, options?: { useSignalDeadline: true }): Promise<T> {
  const path = join(directory, managerGithubConfigRecoveryLockFilename);
  const content = Buffer.from(JSON.stringify({ pid: process.pid, token: randomUUID() }));
  const deadline = options?.useSignalDeadline === true ? undefined : Date.now() + LOCK_WAIT_MS;
  let descriptor;
  while (descriptor === undefined) {
    signal.throwIfAborted();
    descriptor = await open(path, 'wx', 0o600).catch((error: unknown) => {
      if (hasCode(error, 'EEXIST')) return undefined;
      throw error;
    });
    if (descriptor !== undefined) break;
    await recoverStaleGuard(path);
    if (deadline !== undefined && Date.now() >= deadline) throw new Error(`Timed out waiting for global config recovery guard: ${path}`);
    try { await delay(RETRY_MS, undefined, { signal }); }
    catch (error) { signal.throwIfAborted(); throw error; }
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

async function recoverStaleGuard(path: string): Promise<void> {
  const snapshot = await readGuardSnapshot(path);
  if (snapshot === undefined || !managerGithubAccountRecoveryGuardIsStale(snapshot.content, snapshot.mtimeMs)) return;
  const current = await readGuardSnapshot(path);
  if (current === undefined || !current.content.equals(snapshot.content)
    || !managerGithubAccountRecoveryGuardIsStale(current.content, current.mtimeMs)) return;
  await unlink(path).catch((error: unknown) => { if (!hasCode(error, 'ENOENT')) throw error; });
}

async function readGuardSnapshot(path: string): Promise<{ content: Buffer; mtimeMs: number } | undefined> {
  const content = await readFile(path).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (content === undefined) return undefined;
  const metadata = await stat(path).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  return metadata === undefined ? undefined : { content, mtimeMs: metadata.mtimeMs };
}

async function releaseAsync(path: string, content: Buffer): Promise<void> {
  try {
    const current = await readFile(path);
    if (!current.equals(content)) throw new Error(`Global config recovery guard ownership changed: ${path}`);
    await unlink(path);
  } catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
}
