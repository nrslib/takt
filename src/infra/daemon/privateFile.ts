import { constants, type BigIntStats } from 'node:fs';
import { chmod, link, mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative, sep } from 'node:path';
import { renameWithRetry } from '../../shared/utils/rename-with-retry.js';

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

/** 公開前に対象ファイルとリビジョンを再確認するチェック。 */
type PublicationGuard = () => Promise<void>;

export async function ensurePrivateDirectory(path: string): Promise<void> {
  const first = await mkdir(path, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    if (first !== undefined) {
      let current = first;
      await chmod(current, 0o700);
      for (const component of relative(first, path).split(sep).filter(Boolean)) {
        current = join(current, component);
        await chmod(current, 0o700);
      }
    }
    await chmod(path, 0o700);
  }
}

async function readRegularFile<T>(path: string, read: (file: FileHandle, stat: BigIntStats) => Promise<T>): Promise<T | undefined> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (file === undefined) return undefined;
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile()) throw new Error(`Invalid private file: ${path}`);
    return await read(file, stat);
  } finally {
    await file.close();
  }
}

export class PrivateFileCapacityError extends Error {}

/** サイズ確認後に同じ記述子から読む。増大中のファイルも上限を越えて保持しない。 */
export async function readPrivateFile(path: string, maxBytes: number): Promise<Buffer | undefined> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('Invalid file capacity');
  return readRegularFile(path, async (file, stat) => {
    if (stat.size > BigInt(maxBytes)) throw new PrivateFileCapacityError(`Invalid or oversized private file: ${path}`);
    const chunks: Buffer[] = [];
    let size = 0;
    while (true) {
      const buffer = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - size));
      const { bytesRead } = await file.read(buffer);
      if (bytesRead === 0) return Buffer.concat(chunks, size);
      size += bytesRead;
      if (size > maxBytes) throw new PrivateFileCapacityError(`Private file exceeds capacity: ${path}`);
      chunks.push(buffer.subarray(0, bytesRead));
    }
  });
}

/** 業務データとして保存したファイルを、大きさで拒否せず全体を読む。 */
export async function readEntirePrivateFile(path: string): Promise<Buffer | undefined> {
  return readRegularFile(path, (file) => file.readFile());
}

export interface PrivateFilePosition {
  dev: bigint;
  ino: bigint;
  offset: number;
}

/** 追記位置が無効なら先頭へ戻し、同じ記述子で確認したサイズまでを読む。 */
export async function readAppendedPrivateFile(path: string, previous: PrivateFilePosition | undefined): Promise<{
  content: Buffer; reset: boolean; position: PrivateFilePosition;
} | undefined> {
  return readRegularFile(path, async (file, stat) => {
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size)) throw new Error(`Invalid private file size: ${path}`);
    const reset = previous === undefined || previous.dev !== stat.dev || previous.ino !== stat.ino || previous.offset > size;
    const start = reset ? 0 : previous.offset;
    const content = Buffer.alloc(size - start);
    let offset = 0;
    while (offset < content.length) {
      const { bytesRead } = await file.read(content, offset, Math.min(64 * 1024, content.length - offset), start + offset);
      if (bytesRead === 0) throw new Error(`Private file changed during read: ${path}`);
      offset += bytesRead;
    }
    return { content, reset, position: { dev: stat.dev, ino: stat.ino, offset: size } };
  });
}

/** 完了したJSONL記録を追記する。初回のファイルは所有者だけが読める権限で作る。 */
export async function appendPrivateFile(path: string, content: string): Promise<void> {
  const file = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function syncPrivateDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const directory = await open(path, 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

/** Publishes a new private image without replacing an existing file. */
export async function writeNewPrivateFile(path: string, content: Uint8Array): Promise<void> {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    try { await file.writeFile(content); await file.sync(); }
    finally { await file.close(); }
    await syncPrivateDirectory(dirname(path));
  } catch (error) {
    await unlink(path);
    throw error;
  }
}

export class PrivateFileWriteError extends Error {
  constructor(readonly published: boolean, cause: unknown, readonly cleanupError?: unknown) {
    super('Private file write failed', { cause });
  }
}

export async function writePrivateFile(path: string, content: string | Uint8Array, signal?: AbortSignal,
  options?: { directoryExists: true; mode?: number; beforePublish?: PublicationGuard; overwrite?: boolean;
    reportPublication?: true }): Promise<void> {
  signal?.throwIfAborted();
  const directory = dirname(path);
  if (options?.directoryExists !== true) await ensurePrivateDirectory(directory);
  const temporary = join(directory, `.takt-private-${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  let failure: unknown;
  let failed = false;
  let published = false;
  try {
    try {
      await file.writeFile(content);
      await file.chmod(options?.mode ?? 0o600);
      await file.sync();
    } finally {
      await file.close();
    }
    if (options?.overwrite === false) {
      await options?.beforePublish?.();
      signal?.throwIfAborted();
      await link(temporary, path);
    } else {
      await renameWithRetry(temporary, path, signal, options?.beforePublish);
    }
    published = true;
    await syncPrivateDirectory(directory);
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    await unlink(temporary).catch((error: unknown) => { if (!hasCode(error, 'ENOENT')) throw error; });
  } catch (error) {
    if (options?.reportPublication === true) {
      throw new PrivateFileWriteError(published, failed ? failure : error, failed ? error : undefined);
    }
    if (failed) throw new AggregateError([failure, error], 'Private file write and cleanup failed');
    throw error;
  }
  if (failed) {
    if (options?.reportPublication === true) throw new PrivateFileWriteError(published, failure);
    throw failure;
  }
}
