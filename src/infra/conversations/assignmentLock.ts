import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { acquireFileLocks, withFileLocks, type FileLockOptions } from '../daemon/fileLocks.js';
import type { MeasureSaveWrite } from '../daemon/lock.js';
import { conversationId } from './identity.js';

async function assignmentLockPaths(configDirectory: string, repositories: readonly string[]): Promise<string[]> {
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  const directory = await realpath(configDirectory);
  return repositories.map((repositoryDirectory) => join(directory, 'conversations', 'assignment-locks',
    `${conversationId({ kind: 'repository', repositoryDirectory })}.lock`));
}

export async function acquireRepositoryAssignmentLocks(configDirectory: string, canonicalRepositories: readonly string[],
  signal: AbortSignal, options?: FileLockOptions): Promise<() => Promise<void>> {
  return acquireFileLocks(await assignmentLockPaths(configDirectory, canonicalRepositories), signal, options);
}

export async function withRepositoryAssignmentLocks<T>(configDirectory: string, canonicalRepositories: readonly string[],
  signal: AbortSignal, action: (measureWrite: MeasureSaveWrite) => Promise<T>, options?: FileLockOptions): Promise<T> {
  return withFileLocks(await assignmentLockPaths(configDirectory, canonicalRepositories), signal, action, options);
}
