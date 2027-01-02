import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withWorkspaceEpicLock } from '../infra/epics/lock.js';
import { epicWorkspaceId } from './helpers/epic-fixtures.js';
import { deferred } from './helpers/daemon-turn.js';
import type { MeasureSaveWrite } from '../infra/daemon/lock.js';

const doubles = vi.hoisted(() => ({ realpath: vi.fn(), exclusive: vi.fn(), lstat: vi.fn(), stat: vi.fn(), directory: vi.fn() }));
vi.mock('node:fs/promises', async (original) => ({
  ...await original<typeof import('node:fs/promises')>(), realpath: doubles.realpath, lstat: doubles.lstat, stat: doubles.stat,
}));
vi.mock('../infra/daemon/privateFile.js', async (original) => ({
  ...await original<typeof import('../infra/daemon/privateFile.js')>(), ensurePrivateDirectory: doubles.directory,
}));
vi.mock('../infra/daemon/lock.js', () => ({ FileAsyncLock: class { exclusiveWithAcquisitionTimeout = doubles.exclusive; } }));

beforeEach(() => {
  vi.resetAllMocks();
  doubles.realpath.mockImplementation(async (path: string) => path);
  const directory = { isDirectory: () => true, isSymbolicLink: () => false };
  doubles.lstat.mockResolvedValue(directory);
  doubles.stat.mockResolvedValue(directory);
  doubles.directory.mockResolvedValue(undefined);
  doubles.exclusive.mockImplementation(async (_path: string, action: (measureWrite: MeasureSaveWrite) => Promise<unknown>) =>
    action((write) => write()));
});

describe('workspace Epic exclusion scope', () => {
  it('waits for the asynchronous action and returns its result', async () => {
    const started = deferred<void>();
    const completed = deferred<string>();
    const action = vi.fn(() => { started.resolve(); return completed.promise; });
    let settled = false;
    const pending = withWorkspaceEpicLock('/configuration', epicWorkspaceId, action)
      .then((value) => { settled = true; return value; });
    await started.promise;
    expect(settled).toBe(false);
    completed.resolve('saved');
    expect(await pending).toBe('saved');
    expect(action).toHaveBeenCalledOnce();
    expect(doubles.exclusive).toHaveBeenCalledWith(expect.any(String), action, {
      signal: expect.any(AbortSignal), timeoutMs: 60_000,
    });
  });

  it('propagates lock acquisition failure without starting the action', async () => {
    const failure = new Error('Cannot acquire workspace lock');
    doubles.exclusive.mockRejectedValueOnce(failure);
    const action = vi.fn(async () => undefined);
    await expect(withWorkspaceEpicLock('/configuration', epicWorkspaceId, action)).rejects.toBe(failure);
    expect(action).not.toHaveBeenCalled();
  });
});
