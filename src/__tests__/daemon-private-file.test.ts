import { constants } from 'node:fs/promises';
import { beforeEach, expect, it, vi } from 'vitest';
import { readAppendedPrivateFile } from '../infra/daemon/privateFile.js';

const files = vi.hoisted(() => ({
  open: vi.fn(),
  stat: vi.fn(),
  read: vi.fn<(buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number; buffer: Buffer }>>(),
  close: vi.fn(),
}));
vi.mock('node:fs/promises', async (original) => ({
  constants: (await original<typeof import('node:fs/promises')>()).constants, open: files.open,
}));

const previous = { dev: 1n, ino: 2n, offset: 3 };
beforeEach(() => {
  vi.resetAllMocks();
  files.open.mockResolvedValue({ stat: files.stat, read: files.read, close: files.close });
  files.stat.mockResolvedValue({ dev: 1n, ino: 2n, size: 6n, isFile: () => true });
  files.read.mockImplementation(async (buffer, offset, length, position) => {
    const bytesRead = Buffer.from('abcDEFextra').copy(buffer, offset, position, position + Math.min(length, 2));
    return { bytesRead, buffer };
  });
});

it('reads only the appended range through short reads up to the inspected size', async () => {
  const read = await readAppendedPrivateFile('/history', previous);
  expect(read).toEqual({ content: Buffer.from('DEF'), reset: false, position: { dev: 1n, ino: 2n, offset: 6 } });
  expect(files.read.mock.calls.map(([, , , position]) => position)).toEqual([3, 5]);
  expect(files.open).toHaveBeenCalledWith('/history', constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  expect(files.close).toHaveBeenCalledOnce();
});

it('does not read a body when no bytes have been appended', async () => {
  const cursor = { ...previous, offset: 6 };
  expect(await readAppendedPrivateFile('/history', cursor)).toEqual({ content: Buffer.alloc(0), reset: false, position: cursor });
  expect(files.read).not.toHaveBeenCalled();
  expect(files.close).toHaveBeenCalledOnce();
});

it.each([
  { dev: 3n, ino: 2n, size: 6n },
  { dev: 1n, ino: 3n, size: 6n },
  { dev: 1n, ino: 2n, size: 2n },
])('reads from the beginning after replacement or truncation', async (stat) => {
  files.stat.mockResolvedValue({ ...stat, isFile: () => true });
  const read = await readAppendedPrivateFile('/history', previous);
  expect(read).toEqual({ content: Buffer.from('abcDEF').subarray(0, Number(stat.size)), reset: true,
    position: { dev: stat.dev, ino: stat.ino, offset: Number(stat.size) } });
  expect(files.read.mock.calls[0]![3]).toBe(0);
  expect(files.close).toHaveBeenCalledOnce();
});

it('detects replacement when 64-bit file identifiers differ beyond number precision', async () => {
  const previous = { dev: 9007199254740992n, ino: 9007199254740992n, offset: 6 };
  const stat = { dev: 9007199254740993n, ino: 9007199254740993n, size: 6n };
  expect(Number(previous.dev)).toBe(Number(stat.dev));
  expect(Number(previous.ino)).toBe(Number(stat.ino));
  files.stat.mockResolvedValue({ ...stat, isFile: () => true });

  const read = await readAppendedPrivateFile('/history', previous);

  expect(read).toEqual({ content: Buffer.from('abcDEF'), reset: true,
    position: { dev: stat.dev, ino: stat.ino, offset: Number(stat.size) } });
  expect(files.stat).toHaveBeenCalledWith({ bigint: true });
  expect(files.read.mock.calls[0]![3]).toBe(0);
});

it('starts the first read at zero without a previous position', async () => {
  expect((await readAppendedPrivateFile('/history', undefined))?.content.toString()).toBe('abcDEF');
  expect(files.read.mock.calls[0]![3]).toBe(0);
});

it('closes a partial failed read and permits retry from the unchanged position', async () => {
  const failure = Object.assign(new Error('read failed'), { code: 'EIO' });
  files.read.mockImplementationOnce(async (buffer, offset) => {
    buffer[offset] = 'D'.charCodeAt(0);
    return { bytesRead: 1, buffer };
  }).mockRejectedValueOnce(failure);
  await expect(readAppendedPrivateFile('/history', previous)).rejects.toBe(failure);
  expect(previous.offset).toBe(3);
  expect(files.close).toHaveBeenCalledOnce();
  expect((await readAppendedPrivateFile('/history', previous))?.content.toString()).toBe('DEF');
  expect(files.close).toHaveBeenCalledTimes(2);
});

it('rejects an early EOF instead of advancing past unread bytes', async () => {
  files.read.mockResolvedValue({ bytesRead: 0, buffer: Buffer.alloc(0) });
  await expect(readAppendedPrivateFile('/history', previous)).rejects.toThrow();
  expect(previous.offset).toBe(3);
  expect(files.close).toHaveBeenCalledOnce();
});

it('rejects a nonregular file before reading and closes its descriptor', async () => {
  files.stat.mockResolvedValue({ isFile: () => false });
  await expect(readAppendedPrivateFile('/history', previous)).rejects.toThrow();
  expect(files.read).not.toHaveBeenCalled();
  expect(files.close).toHaveBeenCalledOnce();
});

it('closes the descriptor when inspection fails', async () => {
  const failure = new Error('stat failed');
  files.stat.mockRejectedValue(failure);
  await expect(readAppendedPrivateFile('/history', previous)).rejects.toBe(failure);
  expect(files.read).not.toHaveBeenCalled();
  expect(files.close).toHaveBeenCalledOnce();
});

it('distinguishes an absent file from a rejected open', async () => {
  files.open.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
  expect(await readAppendedPrivateFile('/history', previous)).toBeUndefined();
  const failure = Object.assign(new Error('symlink rejected'), { code: 'ELOOP' });
  files.open.mockRejectedValueOnce(failure);
  await expect(readAppendedPrivateFile('/history', previous)).rejects.toBe(failure);
  expect(files.close).not.toHaveBeenCalled();
});
