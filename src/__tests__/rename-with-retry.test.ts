import { afterEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({ rename: vi.fn(), delay: vi.fn(async () => undefined) }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, rename: io.rename };
});
vi.mock('../shared/utils/delay.js', () => ({ delay: io.delay }));

import { renameWithRetry } from '../shared/utils/rename-with-retry.js';

const originalPlatform = process.platform;
function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { configurable: true, value: platform });
}
const codeError = (code: string) => Object.assign(new Error(`rename failed: ${code}`), { code });

afterEach(() => {
  setPlatform(originalPlatform);
  io.rename.mockReset();
  io.delay.mockClear();
});

describe('renameWithRetry', () => {
  it('retries transient Windows rename errors until the destination is released', async () => {
    setPlatform('win32');
    io.rename.mockRejectedValueOnce(codeError('EPERM')).mockRejectedValueOnce(codeError('EBUSY')).mockResolvedValueOnce(undefined);
    await renameWithRetry('/tmp/a.tmp', '/tmp/a.json');
    expect(io.rename).toHaveBeenCalledTimes(3);
    expect(io.rename).toHaveBeenLastCalledWith('/tmp/a.tmp', '/tmp/a.json');
    expect(io.delay.mock.calls).toEqual([[25], [50]]);
  });

  it('does not retry on other platforms', async () => {
    setPlatform('linux');
    const failure = codeError('EPERM');
    io.rename.mockRejectedValueOnce(failure);
    await expect(renameWithRetry('/tmp/a.tmp', '/tmp/a.json')).rejects.toBe(failure);
    expect(io.rename).toHaveBeenCalledTimes(1);
    expect(io.delay).not.toHaveBeenCalled();
  });

  it('does not retry non-transient errors on Windows', async () => {
    setPlatform('win32');
    const failure = codeError('ENOENT');
    io.rename.mockRejectedValueOnce(failure);
    await expect(renameWithRetry('/tmp/a.tmp', '/tmp/a.json')).rejects.toBe(failure);
    expect(io.rename).toHaveBeenCalledTimes(1);
    expect(io.delay).not.toHaveBeenCalled();
  });

  it('gives up after the retry budget and rethrows the last error', async () => {
    setPlatform('win32');
    const failure = codeError('EPERM');
    io.rename.mockRejectedValue(failure);
    await expect(renameWithRetry('/tmp/a.tmp', '/tmp/a.json')).rejects.toBe(failure);
    expect(io.rename).toHaveBeenCalledTimes(6);
    expect(io.delay.mock.calls).toEqual([[25], [50], [100], [200], [400]]);
  });

  it('runs the publication guard before every attempt', async () => {
    setPlatform('win32');
    const guard = vi.fn(async () => undefined);
    io.rename.mockRejectedValueOnce(codeError('EPERM')).mockResolvedValueOnce(undefined);
    await renameWithRetry('/tmp/a.tmp', '/tmp/a.json', undefined, guard);
    expect(guard).toHaveBeenCalledTimes(2);
    expect(io.rename).toHaveBeenCalledTimes(2);
  });

  it('stops retrying without renaming when the guard rejects after a backoff', async () => {
    setPlatform('win32');
    const conflict = new Error('Settings file changed');
    const guard = vi.fn(async () => undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(conflict);
    io.rename.mockRejectedValueOnce(codeError('EPERM'));
    await expect(renameWithRetry('/tmp/a.tmp', '/tmp/a.json', undefined, guard)).rejects.toBe(conflict);
    expect(io.rename).toHaveBeenCalledTimes(1);
  });

  it('stops before renaming when the signal is already aborted', async () => {
    setPlatform('win32');
    const controller = new AbortController();
    controller.abort();
    await expect(renameWithRetry('/tmp/a.tmp', '/tmp/a.json', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(io.rename).not.toHaveBeenCalled();
  });
});
