import { constants, type Stats } from 'node:fs';
import { chmod, lstat, mkdir, open, rm, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { hasMatchingDirectoryIdentity, hasMatchingIdentity, UnsafePrivateArtifactPathError } from './private-path-identity.js';
import { PrivateArtifactContentWriteFailedError, PrivateArtifactPublicationConflictError, type PrivateDirectoryReadSnapshot } from './private-file.js';
import { renameWithRetry } from './rename-with-retry.js';

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

export async function lstatOrUndefinedAsync(path: string): Promise<Stats | undefined> {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function ensurePrivateDirectoryAsync(path: string): Promise<void> {
  const absolute = resolve(path);
  const firstCreated = await mkdir(absolute, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    if (firstCreated !== undefined) {
      let current = firstCreated;
      await chmod(current, 0o700);
      for (const component of relative(firstCreated, absolute).split(sep).filter(Boolean)) {
        current = join(current, component);
        await chmod(current, 0o700);
      }
    }
    const stat = await lstat(absolute);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new UnsafePrivateArtifactPathError(`Private artifact path is not a directory: ${absolute}`);
    await chmod(absolute, 0o700);
  }
}

export async function readRegularFileNoFollowAsync(path: string, expected: Stats): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | NO_FOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !hasMatchingIdentity(expected, stat)) throw new PrivateArtifactPublicationConflictError(`Private file changed: ${path}`);
    return await handle.readFile();
  } finally { await handle.close(); }
}

async function fileStat(path: string): Promise<Stats | undefined> {
  const stat = await lstatOrUndefinedAsync(path);
  if (stat !== undefined && !stat.isFile()) throw new UnsafePrivateArtifactPathError(`Private artifact path is not a regular file: ${path}`);
  return stat;
}

async function withCleanup<T>(action: () => Promise<T>, cleanup: () => Promise<void>): Promise<T> {
  let failed = false;
  let failure: unknown;
  let result!: T;
  try { result = await action(); } catch (error) { failed = true; failure = error; }
  try { await cleanup(); } catch (error) {
    if (failed) throw new AggregateError([failure, error], 'Private file operation and cleanup failed');
    throw error;
  }
  if (failed) throw failure;
  return result;
}

export async function writePrivateFileWithModeAsync(path: string, content: string | Buffer, mode: number): Promise<void> {
  const absolute = resolve(path);
  const original = await fileStat(absolute);
  const temporary = join(dirname(absolute), `.${basename(absolute)}.${randomUUID()}.tmp`);
  let created = false;
  await withCleanup(async () => {
    const handle = await open(temporary, 'wx', mode);
    created = true;
    const written = await withCleanup(async () => {
      try {
        await handle.chmod(mode);
        await handle.writeFile(content);
        await handle.sync();
        return await handle.stat();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
          throw new PrivateArtifactContentWriteFailedError(error instanceof Error ? error.message : String(error), (error as NodeJS.ErrnoException).errno, { cause: error });
        }
        throw error;
      }
    }, () => handle.close());
    let chmodApplied = false;
    let readOnly = false;
    let currentMode: number | undefined;
    const checkPublicationIdentity = async (): Promise<void> => {
      const current = await fileStat(absolute);
      if (original === undefined ? current !== undefined : current === undefined || !hasMatchingIdentity(original, current)) {
        throw new PrivateArtifactPublicationConflictError(`Private file changed before publication: ${absolute}`);
      }
      const temporaryStat = await fileStat(temporary);
      if (temporaryStat === undefined || !hasMatchingIdentity(written, temporaryStat)) throw new PrivateArtifactPublicationConflictError(`Temporary private file changed: ${temporary}`);
      if (!chmodApplied) {
        readOnly = process.platform === 'win32' && current !== undefined && (current.mode & 0o200) === 0;
        if (readOnly) await chmod(absolute, 0o600);
        chmodApplied = true;
        currentMode = current?.mode;
      }
    };
    try { await renameWithRetry(temporary, absolute, undefined, checkPublicationIdentity); }
    catch (error) {
      if (readOnly) await chmod(absolute, currentMode as number);
      throw error;
    }
  }, async () => {
    if (created) {
      try { await unlink(temporary); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  });
}

export async function capturePrivateDirectoryReadSnapshotAsync(path: string): Promise<PrivateDirectoryReadSnapshot> {
  const absolute = resolve(path);
  const stat = await lstat(absolute);
  if (!stat.isDirectory()) throw new Error(`Private artifact path is not a directory: ${absolute}`);
  return { path: absolute, stat };
}

export async function assertPrivateDirectoryReadSnapshotAsync(snapshot: PrivateDirectoryReadSnapshot): Promise<void> {
  const stat = await lstat(snapshot.path);
  if (!hasMatchingDirectoryIdentity(snapshot.stat, stat)) throw new Error('Private directory changed during traversal');
}

export async function publishPrivateDirectoryAsync(parentPath: string, staging: string, target: string, stagingStat: Stats, targetStat: Stats | undefined): Promise<void> {
  if (dirname(resolve(staging)) !== resolve(parentPath) || dirname(resolve(target)) !== resolve(parentPath)) throw new Error('Private directory must be an immediate child');
  const checkPublicationIdentity = async (): Promise<void> => {
    if (!hasMatchingDirectoryIdentity(stagingStat, await lstat(staging))) throw new Error('Staging directory changed');
    const current = await lstatOrUndefinedAsync(target);
    if (targetStat === undefined ? current !== undefined : current === undefined || !hasMatchingDirectoryIdentity(targetStat, current)) throw new Error('Publication directory changed');
  };
  await renameWithRetry(staging, target, undefined, checkPublicationIdentity);
}

export async function removePrivateDirectoryAsync(parentPath: string, staging: string, stagingStat: Stats): Promise<void> {
  if (dirname(resolve(staging)) !== resolve(parentPath)) throw new Error('Private directory must be an immediate child');
  const current = await lstatOrUndefinedAsync(staging);
  if (current === undefined) return;
  if (!hasMatchingDirectoryIdentity(stagingStat, current)) throw new Error('Staging directory changed');
  try { await rm(staging, { recursive: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
