import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveOpenCodeManagerCloneDirectories } from '../infra/opencode/manager-clone-directories.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import type { WatchTask } from '../infra/task/taskStateReader.js';

const doubles = vi.hoisted(() => ({ tasks: vi.fn(), find: vi.fn(), realpath: vi.fn(), stat: vi.fn(), owned: vi.fn() }));
vi.mock('../infra/opencode/manager-clone-ownership.js', () => ({ isOpenCodeManagerCloneOwned: doubles.owned }));
vi.mock('../infra/task/taskStateReader.js', () => ({ readWatchTasks: doubles.tasks }));
vi.mock('../infra/goals/store.js', () => ({ GoalStore: class { find = doubles.find; } }));
vi.mock('node:fs', () => ({ realpathSync: doubles.realpath, statSync: doubles.stat }));

function assignedTask(overrides: Partial<WatchTask> = {}): WatchTask {
  return { name: 'task', status: 'completed', goal_id: goalId, worktree_path: '/opaque',
    created_at: '2026-11-29T00:00:00Z', started_at: null, completed_at: null, ...overrides };
}

beforeEach(() => {
  vi.resetAllMocks();
  doubles.tasks.mockResolvedValue([assignedTask()]);
  doubles.find.mockReturnValue(goalRecord());
  doubles.realpath.mockImplementation((path: string) => path);
  doubles.stat.mockReturnValue({ isDirectory: () => true });
  doubles.owned.mockResolvedValue(true);
});

describe('OpenCode manager clone directory resolution', () => {
  it('reads only assigned repositories and resolves saved goal tasks without a name convention', async () => {
    doubles.tasks.mockResolvedValue([assignedTask(), assignedTask({ status: 'failed' })]);
    doubles.realpath.mockReturnValue('/canonical');
    expect(await resolveOpenCodeManagerCloneDirectories(['/repository'])).toEqual(['/canonical']);
    expect(doubles.tasks).toHaveBeenCalledExactlyOnceWith('/repository');
    expect(doubles.find).toHaveBeenCalledWith(goalId);
  });

  it('does not retain previous results when task or goal ownership disappears', async () => {
    expect(await resolveOpenCodeManagerCloneDirectories(['/repository'])).toEqual(['/opaque']);
    doubles.tasks.mockResolvedValue([]);
    expect(await resolveOpenCodeManagerCloneDirectories(['/repository'])).toEqual([]);
    doubles.tasks.mockResolvedValue([assignedTask()]);
    doubles.find.mockReturnValue(undefined);
    expect(await resolveOpenCodeManagerCloneDirectories(['/repository'])).toEqual([]);
  });

  it('does not approve a clone when its local ownership evidence is missing', async () => {
    doubles.owned.mockResolvedValue(false);
    expect(await resolveOpenCodeManagerCloneDirectories(['/repository'])).toEqual([]);
  });

  it('excludes missing associations and relative paths', async () => {
    doubles.tasks.mockResolvedValue([
      assignedTask({ goal_id: undefined }), assignedTask({ worktree_path: undefined }),
      assignedTask({ worktree_path: '../opaque' }),
    ]);
    expect(await resolveOpenCodeManagerCloneDirectories(['/repository'])).toEqual([]);
    expect(doubles.realpath).not.toHaveBeenCalled();
  });

  it('excludes files and filesystem roots', async () => {
    doubles.stat.mockReturnValue({ isDirectory: () => false });
    expect(await resolveOpenCodeManagerCloneDirectories(['/repository'])).toEqual([]);
    doubles.stat.mockReturnValue({ isDirectory: () => true });
    doubles.realpath.mockReturnValue('/');
    expect(await resolveOpenCodeManagerCloneDirectories(['/repository'])).toEqual([]);
  });

  it.each(['ENOENT', 'ENOTDIR'])('excludes disappeared clones (%s)', async (code) => {
    doubles.realpath.mockImplementation(() => { throw Object.assign(new Error('missing'), { code }); });
    expect(await resolveOpenCodeManagerCloneDirectories(['/repository'])).toEqual([]);
  });

  it('propagates storage failures instead of returning stale approval', async () => {
    const failure = new Error('storage failed');
    doubles.tasks.mockRejectedValueOnce(failure);
    await expect(resolveOpenCodeManagerCloneDirectories(['/repository'])).rejects.toBe(failure);
    doubles.find.mockImplementationOnce(() => { throw failure; });
    await expect(resolveOpenCodeManagerCloneDirectories(['/repository'])).rejects.toBe(failure);
    doubles.realpath.mockImplementationOnce(() => { throw Object.assign(failure, { code: 'EACCES' }); });
    await expect(resolveOpenCodeManagerCloneDirectories(['/repository'])).rejects.toBe(failure);
  });
});
