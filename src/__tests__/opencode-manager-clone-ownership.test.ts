import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isOpenCodeManagerCloneOwned } from '../infra/opencode/manager-clone-ownership.js';
import type { WatchTask } from '../infra/task/taskStateReader.js';

const doubles = vi.hoisted(() => ({ metadataPath: vi.fn(), read: vi.fn(), realpath: vi.fn() }));
vi.mock('../infra/task/clone-meta.js', async (original) => ({
  ...await original<typeof import('../infra/task/clone-meta.js')>(),
  getCloneMetaPath: doubles.metadataPath,
}));
vi.mock('node:fs', async (original) => ({
  ...await original<typeof import('node:fs')>(),
  readFileSync: doubles.read,
  realpathSync: doubles.realpath,
}));

const task: WatchTask = {
  name: 'owned', status: 'completed', goal_id: '550e8400-e29b-41d4-a716-446655440000',
  branch: 'takt/owned', worktree_path: '/clone', created_at: '', started_at: null, completed_at: null,
};

beforeEach(() => {
  vi.resetAllMocks();
  doubles.metadataPath.mockReturnValue('/metadata');
  doubles.realpath.mockImplementation((path: string) => path);
  doubles.read.mockReturnValue(JSON.stringify({ branch: task.branch, clonePath: '/clone' }));
});

describe('OpenCode clone ownership', () => {
  it('matches saved branch and canonical clone path', async () => {
    expect(await isOpenCodeManagerCloneOwned('/repo', task)).toBe(true);
    expect(doubles.metadataPath).toHaveBeenCalledWith('/repo', task.branch);
  });

  it('accepts different paths resolving to the same clone', async () => {
    doubles.read.mockReturnValue(JSON.stringify({ branch: task.branch, clonePath: '/clone-link' }));
    doubles.realpath.mockReturnValue('/canonical-clone');
    expect(await isOpenCodeManagerCloneOwned('/repo', task)).toBe(true);
  });

  it.each([undefined, '../clone'])('rejects invalid clone path %s', async (worktree_path) => {
    expect(await isOpenCodeManagerCloneOwned('/repo', { ...task, worktree_path })).toBe(false);
  });

  it.each([undefined, '../escape', 'HEAD'])('rejects invalid branch %s', async (branch) => {
    expect(await isOpenCodeManagerCloneOwned('/repo', { ...task, branch })).toBe(false);
  });

  it.each([
    { branch: 'other', clonePath: '/clone' }, { branch: task.branch, clonePath: '/other' },
    { branch: task.branch, clonePath: '../clone' }, null,
  ])('rejects mismatched metadata %j', async (value) => {
    doubles.read.mockReturnValue(JSON.stringify(value));
    expect(await isOpenCodeManagerCloneOwned('/repo', task)).toBe(false);
  });

  it('rejects absent metadata', async () => {
    doubles.read.mockImplementation(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
    expect(await isOpenCodeManagerCloneOwned('/repo', task)).toBe(false);
  });

  it('propagates file access errors', async () => {
    const error = Object.assign(new Error('unavailable'), { code: 'EACCES' });
    doubles.read.mockImplementation(() => { throw error; });
    await expect(isOpenCodeManagerCloneOwned('/repo', task)).rejects.toBe(error);
  });

  it('rejects ownership of a clone with malformed metadata', async () => {
    doubles.read.mockReturnValue('{');
    expect(await isOpenCodeManagerCloneOwned('/repo', task)).toBe(false);
  });
});
