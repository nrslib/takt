import { randomUUID } from 'node:crypto';
import { addWorkspaceRepository, createWorkspaceWithAssignmentLocksHeld, generateWorkspaceName, readWorkspace, removeWorkspaceRepository, renameWorkspace, type Workspace } from '../../infra/config/global/workspaceRegistry.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { withRepositoryAssignmentLocks } from '../../infra/conversations/assignmentLock.js';
import { withManagerGithubAccountMove } from '../../infra/config/global/managerGithubAccounts.js';
import { resolveGitRepositoryDirectory } from '../../infra/task/repositoryDirectory.js';
import { GoalStore } from '../../infra/goals/store.js';
import { isGoalFinished } from '../../infra/goals/activity.js';
import { withWorkspaceEpicLock } from '../../infra/epics/lock.js';
import { assertRepositoryHasNoActiveEpics } from '../../infra/epics/service.js';
import type { ManagerAssignment } from './startupResolution.js';

export async function addManagerRepository(assignment: ManagerAssignment, repositoryDirectory: string, globalConfigDirectory: string): Promise<Workspace | undefined> {
  const repository = await resolveGitRepositoryDirectory(repositoryDirectory);
  if (assignment.kind === 'repository' && repository === assignment.repositoryDirectory) return undefined;
  if (assignment.kind === 'workspace') return addWorkspaceRepository(globalConfigDirectory, assignment.workspaceId, repository);
  const workspaceId = randomUUID();
  const signal = new AbortController().signal;
  return withRepositoryAssignmentLocks(globalConfigDirectory, [assignment.repositoryDirectory, repository], signal, (measureAssignmentWrite) =>
    withManagerGithubAccountMove(globalConfigDirectory,
      conversationId({ kind: 'repository', repositoryDirectory: assignment.repositoryDirectory }),
      conversationId({ kind: 'workspace', workspaceId }), signal,
      (measureWrite) => createWorkspaceWithAssignmentLocksHeld({ globalConfigDirectory, id: workspaceId,
        name: generateWorkspaceName([assignment.repositoryDirectory, repository]),
        repositoryDirectories: [assignment.repositoryDirectory, repository], signal, measureWrite }),
      async () => await readWorkspace(globalConfigDirectory, workspaceId) !== undefined,
      measureAssignmentWrite), { daemonSave: true });
}

export async function removeManagerRepository(assignment: ManagerAssignment, repositoryDirectory: string, globalConfigDirectory: string): Promise<Workspace> {
  if (assignment.kind !== 'workspace') throw new Error('Manager does not belong to a workspace');
  const repository = assignment.repositoryDirectories.includes(repositoryDirectory)
    ? repositoryDirectory : await resolveGitRepositoryDirectory(repositoryDirectory);
  if (!assignment.repositoryDirectories.includes(repository)) throw new Error(`Repository is not assigned to this manager: ${repository}`);
  return withWorkspaceEpicLock(globalConfigDirectory, assignment.workspaceId, async (measureWrite) => {
    const workspace = await readWorkspace(globalConfigDirectory, assignment.workspaceId);
    if (workspace === undefined || !workspace.repositoryDirectories.includes(repository)) throw new Error(`Repository is not assigned to this manager: ${repository}`);
    const { goals, errors } = await new GoalStore(repository).list();
    if (errors.length > 0) throw new Error(`Cannot read goals before removing repository: ${errors.map(({ goalId }) => goalId).join(', ')}`);
    const unfinished = goals.filter((goal) => !isGoalFinished(goal));
    if (unfinished.length > 0) throw new Error(`Repository has unfinished goals: ${unfinished.map((goal) => goal.id).join(', ')}`);
    await assertRepositoryHasNoActiveEpics({ globalConfigDirectory, workspaceId: assignment.workspaceId }, repository);
    return removeWorkspaceRepository(globalConfigDirectory, assignment.workspaceId, repository, measureWrite);
  });
}

export async function renameManagerWorkspace(assignment: ManagerAssignment, name: string, globalConfigDirectory: string): Promise<Workspace> {
  if (assignment.kind !== 'workspace') throw new Error('Manager does not belong to a workspace');
  return renameWorkspace(globalConfigDirectory, assignment.workspaceId, name);
}
