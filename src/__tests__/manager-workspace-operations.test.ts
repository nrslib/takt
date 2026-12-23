import { beforeEach, expect, it, vi } from 'vitest';
import { addManagerRepository } from '../features/manager/workspaceOperations.js';
import type { MeasureSaveWrite } from '../infra/daemon/lock.js';

const { events, createWorkspaceWithLocksHeld, withAssignmentLocks, withAccountMove } = vi.hoisted(() => ({
  events: [] as string[],
  createWorkspaceWithLocksHeld: vi.fn(),
  withAssignmentLocks: vi.fn(),
  withAccountMove: vi.fn(),
}));
const measureWrite: MeasureSaveWrite = (write) => write();

vi.mock('../infra/config/global/workspaceRegistry.js', () => ({
  addWorkspaceRepository: vi.fn(),
  createWorkspace: vi.fn(),
  createWorkspaceWithAssignmentLocksHeld: createWorkspaceWithLocksHeld,
  generateWorkspaceName: vi.fn(() => 'repo-a + repo-b'),
  readWorkspace: vi.fn(async () => undefined),
  removeWorkspaceRepository: vi.fn(),
  renameWorkspace: vi.fn(),
}));
vi.mock('../infra/conversations/identity.js', () => ({
  conversationId: (assignment: { kind: string }) => assignment.kind === 'repository' ? 'manager-source' : 'manager-target',
}));
vi.mock('../infra/conversations/assignmentLock.js', () => ({
  withRepositoryAssignmentLocks: withAssignmentLocks,
}));
vi.mock('../infra/config/global/managerGithubAccounts.js', () => ({
  withManagerGithubAccountMove: withAccountMove,
}));
vi.mock('../infra/task/repositoryDirectory.js', () => ({ resolveGitRepositoryDirectory: async (directory: string) => directory }));

beforeEach(() => {
  events.length = 0;
  createWorkspaceWithLocksHeld.mockImplementation(async (options) => {
    events.push('publish');
    return { id: options.id, name: options.name, repositoryDirectories: options.repositoryDirectories };
  });
  withAssignmentLocks.mockImplementation(async (_directory, _repositories, _signal, action) => {
    events.push('assignment lock');
    return action(measureWrite);
  });
  withAccountMove.mockImplementation(async (_directory, _source, _target, _signal, action) => {
    events.push('account lock');
    return action(measureWrite);
  });
});

it('takes repository assignment locks before moving the account into the workspace', async () => {
  const workspace = await addManagerRepository({ kind: 'repository', repositoryDirectory: '/repo-a', repositoryDirectories: ['/repo-a'] },
    '/repo-b', '/config');

  expect(events).toEqual(['assignment lock', 'account lock', 'publish']);
  expect(withAssignmentLocks).toHaveBeenCalledWith('/config', ['/repo-a', '/repo-b'], expect.any(AbortSignal), expect.any(Function), { daemonSave: true });
  expect(withAccountMove).toHaveBeenCalledWith('/config', 'manager-source', 'manager-target',
    expect.any(AbortSignal), expect.any(Function), expect.any(Function), measureWrite);
  expect(createWorkspaceWithLocksHeld).toHaveBeenCalledWith(expect.objectContaining({ measureWrite }));
  expect(workspace).toMatchObject({ name: 'repo-a + repo-b', repositoryDirectories: ['/repo-a', '/repo-b'] });
});
