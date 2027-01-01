import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addDirectorManager, fireDirectorManager } from '../features/director/managerLifecycle.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { conversationId } from '../infra/conversations/identity.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import type { MeasureSaveWrite } from '../infra/daemon/lock.js';

const doubles = vi.hoisted(() => ({ git: vi.fn(), register: vi.fn(), goals: vi.fn(), setFired: vi.fn(), isFired: vi.fn(), realpath: vi.fn(), workspace: vi.fn(), saveAccount: vi.fn() }));
vi.mock('../infra/config/global/workspaceRegistry.js', () => ({ getOrCreateWorkspaceForRepositories: doubles.workspace }));
vi.mock('../infra/config/global/managerGithubAccounts.js', () => ({ saveManagerGithubAccount: doubles.saveAccount }));
vi.mock('../infra/task/gitRepositoryDirectory.js', () => ({ resolveGitRepositoryDirectory: doubles.git }));
vi.mock('../infra/conversations/managerLifecycleLock.js', () => ({
  withManagerLifecycleLock: async (_directory: string, _id: string, signal: AbortSignal, action: (measureWrite: MeasureSaveWrite) => Promise<unknown>) => {
    signal.throwIfAborted(); return action((write) => write());
  },
  withManagerLifecycleLocks: async (_directory: string, _ids: readonly string[], signal: AbortSignal, action: (measureWrite: MeasureSaveWrite) => Promise<unknown>) => {
    signal.throwIfAborted(); return action((write) => write());
  },
}));
vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof import('node:fs/promises')>(),
  realpath: doubles.realpath, stat: async () => ({ isDirectory: () => true }), access: vi.fn() }));
vi.mock('../infra/config/global/projectRegistry.js', () => ({ registerProject: doubles.register }));
vi.mock('../infra/director/managerGoals.js', () => ({ readDirectorManagerGoals: async function* (directory: string, signal: AbortSignal) {
  for (const goal of await doubles.goals(directory, signal)) yield goal;
} }));
vi.mock('../infra/director/managerState.js', () => ({ DirectorManagerStateStore: class { setFired = doubles.setFired; isFired = doubles.isFired; } }));
const identity = { kind: 'repository' as const, repositoryDirectory: '/repo' };
const assignment = { ...identity, repositoryDirectories: ['/repo'] };
const id = conversationId(assignment);
const signal = () => new AbortController().signal;
const timing = { attempt: 2, lockWaitMs: 200 };
beforeEach(() => {
  vi.resetAllMocks();
  doubles.git.mockResolvedValue('/repo');
  doubles.realpath.mockResolvedValue('/repo');
  doubles.isFired.mockResolvedValue(false);
  doubles.goals.mockResolvedValue([]);
  doubles.workspace.mockResolvedValue({ id: '550e8400-e29b-41d4-a716-446655440000' });
  doubles.saveAccount.mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

function conversations() {
  const routing = new DaemonRouting('/config');
  vi.spyOn(routing, 'routes').mockResolvedValue([]);
  vi.spyOn(routing, 'assignments').mockResolvedValue([identity]);
  vi.spyOn(routing, 'display').mockResolvedValue(assignment);
  vi.spyOn(routing, 'permits').mockResolvedValue(true);
  return { routing, ensure: vi.fn(async () => {}) };
}

it('prepares the resolved conversation and returns its existing identity', async () => {
  const owner = conversations();
  const abortSignal = signal();
  expect(await addDirectorManager(owner, ['/repo'], abortSignal, timing)).toEqual({ managerId: id });
  expect(doubles.git).toHaveBeenCalledExactlyOnceWith('/repo');
  expect(doubles.register).toHaveBeenCalledWith({ globalConfigDirectory: '/config', projectDirectory: '/repo', command: 'director', managerUsed: true, signal: abortSignal });
  expect(owner.ensure).toHaveBeenCalledWith(identity, abortSignal);
  expect(owner.ensure.mock.invocationCallOrder[0]).toBeLessThan(doubles.register.mock.invocationCallOrder[0]!);
  expect(doubles.setFired).toHaveBeenCalledWith(id, false, abortSignal);
});

it('does not restore a fired manager when its GitHub account cannot be saved', async () => {
  const owner = conversations();
  const abortSignal = signal();
  doubles.saveAccount.mockRejectedValueOnce(new Error('configuration write failed'));

  await expect(addDirectorManager(owner, ['/repo'], abortSignal, timing, 'account-a')).rejects.toThrow('configuration write failed');

  expect(doubles.saveAccount).toHaveBeenCalledExactlyOnceWith('/config', id, 'account-a', abortSignal);
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('reuses a resolved workspace identity when preparing a member repository', async () => {
  const owner = conversations();
  const workspace = { kind: 'workspace' as const, workspaceId: '550e8400-e29b-41d4-a716-446655440000' };
  vi.mocked(owner.routing.routes).mockResolvedValue([{ repositoryDirectory: '/repo', workspaceId: workspace.workspaceId }]);
  expect(await addDirectorManager(owner, ['/repo'], signal(), timing)).toEqual({ managerId: conversationId(workspace) });
  expect(owner.ensure).toHaveBeenCalledWith(workspace, expect.any(AbortSignal));
});

it.each([false, true])('only allows a workspace to take a standalone assignment when the existing manager is fired (%s)', async (fired) => {
  const owner = conversations();
  doubles.git.mockImplementation(async (path: string) => path);
  doubles.isFired.mockResolvedValue(fired);
  vi.mocked(owner.routing.routes).mockResolvedValue([{ repositoryDirectory: '/repo', workspaceId: null }]);

  const adding = addDirectorManager(owner, ['/new', '/repo'], signal(), timing);
  if (fired) {
    await expect(adding).resolves.toEqual({ managerId: conversationId({ kind: 'workspace', workspaceId: '550e8400-e29b-41d4-a716-446655440000' }) });
    expect(doubles.workspace).toHaveBeenCalledWith('/config', ['/new', '/repo'], expect.any(AbortSignal), timing);
  } else {
    await expect(adding).rejects.toThrow(/standalone manager/);
    expect(doubles.workspace).not.toHaveBeenCalled();
    expect(owner.ensure).not.toHaveBeenCalled();
    expect(doubles.register).not.toHaveBeenCalled();
    expect(doubles.setFired).not.toHaveBeenCalled();
  }
  expect(doubles.isFired).toHaveBeenCalledExactlyOnceWith(id);
});

it('refuses to prepare a different repository than the one locked for the request', async () => {
  const owner = conversations();
  doubles.git.mockResolvedValue('/other');
  await expect(addDirectorManager(owner, ['/repo'], signal(), timing)).rejects.toThrow();
  expect(owner.ensure).not.toHaveBeenCalled();
  expect(doubles.register).not.toHaveBeenCalled();
});

it.each([126, 127])('checks %i existing routes before adding two new repositories', async (count) => {
  const owner = conversations();
  doubles.git.mockImplementation(async (path: string) => path);
  vi.mocked(owner.routing.routes).mockResolvedValue(Array.from({ length: count }, (_, index) => ({
    repositoryDirectory: `/existing-${index}`, workspaceId: null,
  })));
  const adding = addDirectorManager(owner, ['/new-a', '/new-b'], signal(), timing);
  if (count === 126) {
    await expect(adding).resolves.toEqual({ managerId: conversationId({ kind: 'workspace', workspaceId: '550e8400-e29b-41d4-a716-446655440000' }) });
    expect(doubles.workspace).toHaveBeenCalledOnce();
    expect(owner.ensure).toHaveBeenCalledOnce();
    expect(doubles.register).toHaveBeenCalledTimes(2);
  } else {
    await expect(adding).rejects.toThrow(/128/);
    expect(doubles.workspace).not.toHaveBeenCalled();
    expect(owner.ensure).not.toHaveBeenCalled();
    expect(doubles.register).not.toHaveBeenCalled();
    expect(doubles.setFired).not.toHaveBeenCalled();
  }
});

it('counts canonical routes once when reusing repositories at capacity', async () => {
  const owner = conversations();
  doubles.git.mockImplementation(async (path: string) => path);
  vi.mocked(owner.routing.routes).mockResolvedValue(Array.from({ length: 128 }, (_, index) => ({
    repositoryDirectory: `/existing-${index}`, workspaceId: index < 2 ? '550e8400-e29b-41d4-a716-446655440000' : null,
  })));
  await expect(addDirectorManager(owner, ['/existing-1', '/existing-0'], signal(), timing)).resolves.toEqual({
    managerId: conversationId({ kind: 'workspace', workspaceId: '550e8400-e29b-41d4-a716-446655440000' }),
  });
  expect(doubles.workspace).toHaveBeenCalledWith('/config', ['/existing-1', '/existing-0'], expect.any(AbortSignal), timing);
  doubles.workspace.mockClear(); owner.ensure.mockClear(); doubles.register.mockClear(); doubles.setFired.mockClear();
  await expect(addDirectorManager(owner, ['/existing-1', '/new'], signal(), timing)).rejects.toThrow(/128/);
  expect(doubles.workspace).not.toHaveBeenCalled();
  expect(owner.ensure).not.toHaveBeenCalled();
  expect(doubles.register).not.toHaveBeenCalled();
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('rejects an oversized daemon request before reading routes or saving state', async () => {
  const owner = conversations();
  doubles.git.mockImplementation(async (path: string) => path);
  await expect(addDirectorManager(owner, Array.from({ length: 129 }, (_, index) => `/repo-${index}`), signal(), timing)).rejects.toThrow(/128/);
  expect(owner.routing.routes).not.toHaveBeenCalled();
  expect(doubles.workspace).not.toHaveBeenCalled();
  expect(owner.ensure).not.toHaveBeenCalled();
  expect(doubles.register).not.toHaveBeenCalled();
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('rejects a relative path before Git validation or registration', async () => {
  await expect(addDirectorManager(conversations(), ['relative'], signal(), timing)).rejects.toThrow();
  expect(doubles.git).not.toHaveBeenCalled();
  expect(doubles.register).not.toHaveBeenCalled();
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('does not register or prepare a repository that fails Git validation', async () => {
  doubles.git.mockRejectedValue(new Error('not Git'));
  const owner = conversations();
  await expect(addDirectorManager(owner, ['/repo'], signal(), timing)).rejects.toThrow();
  expect(doubles.register).not.toHaveBeenCalled();
  expect(owner.ensure).not.toHaveBeenCalled();
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('keeps a fired manager excluded after preparation failure and permits a later retry', async () => {
  const owner = conversations();
  owner.ensure.mockRejectedValueOnce(new Error('conversation unavailable'));
  await expect(addDirectorManager(owner, ['/repo'], signal(), timing)).rejects.toThrow();
  expect(doubles.setFired).not.toHaveBeenCalled();
  expect(doubles.register).not.toHaveBeenCalled();
  await expect(addDirectorManager(owner, ['/repo'], signal(), timing)).resolves.toEqual({ managerId: id });
  expect(doubles.setFired).toHaveBeenCalledOnce();
});

it.each([
  { path: 'relative/repo', reason: /absolute|相対|絶対/i },
  { path: '/missing', reason: /exist|ENOENT|存在/i, error: 'ENOENT: no such file or directory' },
  { path: '/not-git', reason: /git|repository|リポジトリ/i, error: 'not a git repository' },
  { path: '/repo', reason: /duplicat|重複/i },
  { path: '/repo/subdirectory', reason: /duplicat|重複/i },
])('rejects the entire repository request for $path before any manager side effect', async ({ path, reason, error }) => {
  const owner = conversations();
  doubles.git.mockImplementation(async (input: string) => {
    if (input === path && error !== undefined) throw new Error(error);
    return '/repo';
  });
  const adding = addDirectorManager(owner, ['/repo', path], signal(), timing);
  await expect(adding).rejects.toMatchObject({
    message: expect.stringContaining(path),
  });
  await expect(adding).rejects.toThrow(reason);
  expect(owner.ensure).not.toHaveBeenCalled();
  expect(doubles.register).not.toHaveBeenCalled();
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('fires a manager without goals by updating only its director lifecycle state', async () => {
  const abortSignal = signal();
  expect(await fireDirectorManager(conversations().routing, id, abortSignal)).toEqual({ managerId: id });
  expect(doubles.setFired).toHaveBeenCalledExactlyOnceWith(id, true, abortSignal, expect.any(Function));
  expect(doubles.register).not.toHaveBeenCalled();
});

it.each([
  { status: 'created', executionStatus: 'active' }, { status: 'created', executionStatus: 'paused' },
  { status: 'awaiting_merge', executionStatus: 'active' },
])('refuses fire for $status/$executionStatus without updating state', async (state) => {
  const goal = { ...goalRecord(), ...state, ...(state.status === 'awaiting_merge' ? { completion: {
    goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'ready', instructions: [],
    changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
  } } : {}) };
  doubles.goals.mockResolvedValue([goal]);
  await expect(fireDirectorManager(conversations().routing, id, signal())).rejects.toThrow();
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('refuses fire when goal reading reports a corrupt record', async () => {
  doubles.goals.mockRejectedValue(new Error('invalid JSON'));
  await expect(fireDirectorManager(conversations().routing, id, signal())).rejects.toThrow();
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('refuses fire when an assigned repository is unreadable', async () => {
  doubles.realpath.mockRejectedValue(new Error('unreadable'));
  await expect(fireDirectorManager(conversations().routing, id, signal())).rejects.toThrow();
  expect(doubles.goals).not.toHaveBeenCalled();
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('does not create lifecycle state for an unknown manager', async () => {
  const owner = conversations();
  vi.mocked(owner.routing.assignments).mockResolvedValue([]);
  await expect(fireDirectorManager(owner.routing, id, signal())).rejects.toThrow();
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('does not fire a manager that is already excluded', async () => {
  doubles.isFired.mockResolvedValue(true);
  await expect(fireDirectorManager(conversations().routing, id, signal())).rejects.toThrow();
  expect(doubles.goals).not.toHaveBeenCalled();
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('refuses a repository that no longer belongs to the selected manager', async () => {
  const owner = conversations();
  vi.mocked(owner.routing.permits).mockResolvedValue(false);
  await expect(fireDirectorManager(owner.routing, id, signal())).rejects.toThrow();
  expect(doubles.goals).not.toHaveBeenCalled();
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('checks an unreadable workspace member even when readable members have no goals', async () => {
  const owner = conversations();
  const workspace = { kind: 'workspace' as const, workspaceId: '550e8400-e29b-41d4-a716-446655440000' };
  const workspaceId = conversationId(workspace);
  vi.mocked(owner.routing.assignments).mockResolvedValue([workspace]);
  vi.mocked(owner.routing.display).mockResolvedValue({ ...workspace, name: 'apps', repositoryDirectories: ['/repo', '/missing'] });
  doubles.realpath.mockImplementation(async (path: string) => {
    if (path === '/missing') throw new Error('unreadable member');
    return path;
  });
  await expect(fireDirectorManager(owner.routing, workspaceId, signal())).rejects.toThrow();
  expect(owner.routing.display).toHaveBeenCalledWith(workspace);
  expect(doubles.goals).not.toHaveBeenCalled();
  expect(doubles.realpath).toHaveBeenLastCalledWith('/missing');
  expect(doubles.setFired).not.toHaveBeenCalled();
});

it('refuses a member that is no longer a Git repository before reading goals', async () => {
  doubles.git.mockRejectedValue(new Error('not a repository'));
  await expect(fireDirectorManager(conversations().routing, id, signal())).rejects.toThrow();
  expect(doubles.goals).not.toHaveBeenCalled();
  expect(doubles.setFired).not.toHaveBeenCalled();
});
