import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Stats } from 'node:fs';
import { resolve } from 'node:path';

const io = vi.hoisted(() => ({
  lstat: vi.fn(), mkdir: vi.fn(), chmod: vi.fn(), open: vi.fn(), rename: vi.fn(), rm: vi.fn(), unlink: vi.fn(),
  handle: { stat: vi.fn(), readFile: vi.fn(), writeFile: vi.fn(), chmod: vi.fn(), sync: vi.fn(), close: vi.fn() },
}));
vi.mock('node:fs/promises', () => io);

import {
  assertPrivateDirectoryReadSnapshotAsync, capturePrivateDirectoryReadSnapshotAsync,
  ensurePrivateDirectoryAsync, lstatOrUndefinedAsync, publishPrivateDirectoryAsync,
  readRegularFileNoFollowAsync, removePrivateDirectoryAsync, writePrivateFileWithModeAsync,
} from '../shared/utils/private-file-async.js';
import { PrivateArtifactPublicationConflictError, PrivateArtifactContentWriteFailedError } from '../shared/utils/private-file.js';

function stat(kind: 'file' | 'directory', ino = 1): Stats {
  return { dev: 1, ino, mode: kind === 'file' ? 0o100600 : 0o40700,
    isFile: () => kind === 'file', isDirectory: () => kind === 'directory', isSymbolicLink: () => false } as Stats;
}
const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
const codeError = (code: string) => Object.assign(new Error(`rename failed: ${code}`), { code });
const originalPlatform = process.platform;
function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { configurable: true, value: platform });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

describe('asynchronous private file operations', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    io.open.mockResolvedValue(io.handle);
    io.handle.stat.mockResolvedValue(stat('file'));
    io.handle.readFile.mockResolvedValue(Buffer.from('report'));
    io.lstat.mockRejectedValue(missing());
  });

  it('treats only a missing path as absent and propagates other asynchronous inspection errors', async () => {
    expect(await lstatOrUndefinedAsync('/missing')).toBeUndefined();
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    io.lstat.mockRejectedValueOnce(denied);
    await expect(lstatOrUndefinedAsync('/private')).rejects.toBe(denied);
  });

  it('reads from the verified descriptor and closes it', async () => {
    expect(await readRegularFileNoFollowAsync('/report', stat('file'))).toEqual(Buffer.from('report'));
    expect(io.handle.readFile).toHaveBeenCalledOnce();
    expect(io.handle.close).toHaveBeenCalledOnce();
  });

  it('rejects a replaced file before reading and closes the descriptor', async () => {
    io.handle.stat.mockResolvedValue(stat('file', 2));
    await expect(readRegularFileNoFollowAsync('/report', stat('file'))).rejects.toBeInstanceOf(PrivateArtifactPublicationConflictError);
    expect(io.handle.readFile).not.toHaveBeenCalled();
    expect(io.handle.close).toHaveBeenCalledOnce();
  });

  it('closes a descriptor after an asynchronous read rejection', async () => {
    const failure = new Error('read failed');
    io.handle.readFile.mockRejectedValueOnce(failure);
    await expect(readRegularFileNoFollowAsync('/report', stat('file'))).rejects.toBe(failure);
    expect(io.handle.close).toHaveBeenCalledOnce();
  });

  it('creates and repairs private directory permissions', async () => {
    const path = resolve('/private/nested');
    io.mkdir.mockResolvedValue(resolve('/private'));
    io.lstat.mockResolvedValue(stat('directory'));
    await ensurePrivateDirectoryAsync(path);
    expect(io.mkdir).toHaveBeenCalledWith(path, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') expect(io.chmod).toHaveBeenCalledWith(path, 0o700);
  });

  it('detects a directory replacement between traversal inspections', async () => {
    io.lstat.mockResolvedValueOnce(stat('directory')).mockResolvedValueOnce(stat('directory', 2));
    const snapshot = await capturePrivateDirectoryReadSnapshotAsync('/reports');
    await expect(assertPrivateDirectoryReadSnapshotAsync(snapshot)).rejects.toThrow();
  });

  it('syncs and closes a private file before publishing its verified temporary file', async () => {
    io.lstat.mockRejectedValueOnce(missing()).mockRejectedValueOnce(missing()).mockResolvedValueOnce(stat('file'));
    const syncStarted = deferred<void>();
    const releaseSync = deferred<void>();
    const closeStarted = deferred<void>();
    const releaseClose = deferred<void>();
    io.handle.sync.mockImplementation(async () => {
      syncStarted.resolve();
      await releaseSync.promise;
    });
    io.handle.close.mockImplementation(async () => {
      closeStarted.resolve();
      await releaseClose.promise;
    });
    const writing = writePrivateFileWithModeAsync('/report', 'body', 0o400);
    try {
      await syncStarted.promise;
      expect(io.rename).not.toHaveBeenCalled();
      releaseSync.resolve();
      await closeStarted.promise;
      expect(io.rename).not.toHaveBeenCalled();
      releaseClose.resolve();
      await writing;
      expect(io.handle.chmod).toHaveBeenCalledWith(0o400);
      expect(io.handle.writeFile).toHaveBeenCalledWith('body');
      expect(io.handle.sync).toHaveBeenCalledOnce();
      expect(io.handle.close).toHaveBeenCalledOnce();
      expect(io.rename).toHaveBeenCalledOnce();
      expect(io.unlink).toHaveBeenCalledOnce();
    } finally {
      releaseSync.resolve();
      releaseClose.resolve();
      await writing.catch(() => {});
    }
  });

  it('preserves disk-full classification and cleans a failed private write without publication', async () => {
    io.handle.writeFile.mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC', errno: -28 }));
    await expect(writePrivateFileWithModeAsync('/report', 'body', 0o600)).rejects.toBeInstanceOf(PrivateArtifactContentWriteFailedError);
    expect(io.handle.close).toHaveBeenCalledOnce();
    expect(io.unlink).toHaveBeenCalledOnce();
    expect(io.rename).not.toHaveBeenCalled();
  });

  it('rejects a publication conflict without replacing the destination', async () => {
    io.lstat.mockRejectedValueOnce(missing()).mockResolvedValueOnce(stat('file', 2));
    await expect(writePrivateFileWithModeAsync('/report', 'body', 0o600)).rejects.toBeInstanceOf(PrivateArtifactPublicationConflictError);
    expect(io.rename).not.toHaveBeenCalled();
    expect(io.unlink).toHaveBeenCalledOnce();
  });

  it('publishes a completed directory with one rename and rejects changed targets', async () => {
    io.lstat.mockResolvedValueOnce(stat('directory')).mockRejectedValueOnce(missing());
    await publishPrivateDirectoryAsync('/run', '/run/staging', '/run/reports', stat('directory'), undefined);
    expect(io.rename).toHaveBeenCalledExactlyOnceWith('/run/staging', '/run/reports');
    io.rename.mockClear();
    io.lstat.mockResolvedValueOnce(stat('directory')).mockResolvedValueOnce(stat('directory', 2));
    await expect(publishPrivateDirectoryAsync('/run', '/run/staging', '/run/reports', stat('directory'), undefined)).rejects.toThrow();
    expect(io.rename).not.toHaveBeenCalled();
  });

  it('removes only the verified staging child and tolerates concurrent removal', async () => {
    io.lstat.mockResolvedValueOnce(stat('directory'));
    io.rm.mockRejectedValueOnce(missing());
    await removePrivateDirectoryAsync('/run', '/run/staging', stat('directory'));
    expect(io.rm).toHaveBeenCalledWith('/run/staging', { recursive: true });
    io.rm.mockClear();
    await expect(removePrivateDirectoryAsync('/run', '/outside', stat('directory'))).rejects.toThrow();
    expect(io.rm).not.toHaveBeenCalled();
  });

  it('re-checks file identity before retrying a transient Windows rename', async () => {
    setPlatform('win32');
    try {
      io.lstat
        .mockRejectedValueOnce(missing())
        .mockRejectedValueOnce(missing())
        .mockResolvedValueOnce(stat('file'))
        .mockResolvedValueOnce(stat('file', 2));
      io.rename.mockRejectedValueOnce(codeError('EPERM'));
      await expect(writePrivateFileWithModeAsync('/report', 'body', 0o600)).rejects.toBeInstanceOf(PrivateArtifactPublicationConflictError);
      expect(io.rename).toHaveBeenCalledTimes(1);
    } finally {
      setPlatform(originalPlatform);
    }
  });

  it('re-checks directory identity before retrying a transient Windows rename', async () => {
    setPlatform('win32');
    try {
      io.lstat
        .mockResolvedValueOnce(stat('directory'))
        .mockRejectedValueOnce(missing())
        .mockResolvedValueOnce(stat('directory'))
        .mockResolvedValueOnce(stat('directory', 2));
      io.rename.mockRejectedValueOnce(codeError('EPERM'));
      await expect(publishPrivateDirectoryAsync('/run', '/run/staging', '/run/reports', stat('directory'), undefined)).rejects.toThrow();
      expect(io.rename).toHaveBeenCalledTimes(1);
    } finally {
      setPlatform(originalPlatform);
    }
  });
});
