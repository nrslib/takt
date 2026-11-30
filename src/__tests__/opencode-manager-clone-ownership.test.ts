import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isOpenCodeManagerCloneOwned } from '../infra/opencode/manager-clone-ownership.js';
import type { WatchTask } from '../infra/task/taskStateReader.js';
const doubles = vi.hoisted(() => ({ records: vi.fn(), local: vi.fn(), read: vi.fn(), realpath: vi.fn() }));
vi.mock('../infra/opencode/manager-authorization.js', () => ({
  openCodeManagerAuthorizationRecords: doubles.records, areOpenCodeManagerAuthorizationRecordsLocal: doubles.local,
}));
vi.mock('node:fs', () => ({ realpathSync: doubles.realpath }));
vi.mock('../shared/utils/private-file.js', () => ({ readPrivateFileState: doubles.read }));
const task: WatchTask = { name: 'owned', status: 'completed', goal_id: '550e8400-e29b-41d4-a716-446655440000',
  branch: 'takt/owned', worktree_path: '/clone', created_at: '', started_at: null, completed_at: null };
beforeEach(() => {
  vi.resetAllMocks();
  doubles.records.mockReturnValue(['/tasks', '/goal', '/metadata']);
  doubles.local.mockResolvedValue(true);
  doubles.realpath.mockImplementation((path: string) => path);
  doubles.read.mockReturnValue({ content: Buffer.from(JSON.stringify({ branch: task.branch, clonePath: '/clone' })) });
});
describe('OpenCode clone ownership', () => {
  it('requires local authorization records before matching canonical ownership metadata', async () => {
    expect(await isOpenCodeManagerCloneOwned('/repo', task)).toBe(true);
    expect(doubles.local).toHaveBeenCalledWith('/repo', ['/tasks', '/goal', '/metadata']);
    expect(doubles.read).toHaveBeenCalledWith('/metadata');
    doubles.local.mockResolvedValue(false); doubles.read.mockClear();
    expect(await isOpenCodeManagerCloneOwned('/repo', task)).toBe(false);
    expect(doubles.read).not.toHaveBeenCalled();
  });
  it.each([undefined, '../clone'])('rejects invalid clone path %s', async worktree_path => {
    expect(await isOpenCodeManagerCloneOwned('/repo', { ...task, worktree_path })).toBe(false);
    expect(doubles.local).not.toHaveBeenCalled();
  });
  it.each([{ branch: 'other', clonePath: '/clone' }, { branch: task.branch, clonePath: '/other' },
    { branch: task.branch, clonePath: '../clone' }, null])('rejects mismatched metadata %j', async value => {
    doubles.read.mockReturnValue({ content: Buffer.from(JSON.stringify(value)) });
    expect(await isOpenCodeManagerCloneOwned('/repo', task)).toBe(false);
  });
  it('rejects absent metadata and propagates authorization and file errors', async () => {
    doubles.read.mockReturnValue({ state: { exists: false } });
    expect(await isOpenCodeManagerCloneOwned('/repo', task)).toBe(false);
    const error = new Error('unavailable'); doubles.local.mockRejectedValueOnce(error);
    await expect(isOpenCodeManagerCloneOwned('/repo', task)).rejects.toBe(error);
    doubles.read.mockImplementationOnce(() => { throw error; });
    await expect(isOpenCodeManagerCloneOwned('/repo', task)).rejects.toBe(error);
  });
});
