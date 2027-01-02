import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { registerProject } from '../../infra/config/global/projectRegistry.js';
import { getOrCreateWorkspaceForRepositories } from '../../infra/config/global/workspaceRegistry.js';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { withManagerLifecycleLock, withManagerLifecycleLocks } from '../../infra/conversations/managerLifecycleLock.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { isGoalFinished } from '../../infra/goals/activity.js';
import { readDirectorManagerGoals } from '../../infra/director/managerGoals.js';
import { resolveGitRepositoryDirectory } from '../../infra/task/gitRepositoryDirectory.js';
import type { DaemonConversations } from '../daemon/conversationState.js';
import { routeAssignment, type DaemonRouting } from '../daemon/routing.js';
import { resolveManagerRepositories } from './managerRepositories.js';
import { MAX_WATCH_ENTRIES } from '../daemon/watchers/files.js';
import { saveManagerGithubAccount } from '../../infra/config/global/managerGithubAccounts.js';
import type { MeasureSaveWrite } from '../../infra/daemon/lock.js';
import type { DaemonSaveLockTiming } from '../../core/daemon/io.js';

export async function addDirectorManager(conversations: Pick<DaemonConversations, 'routing' | 'ensure'>,
  lockedDirectories: readonly string[], signal: AbortSignal,
  assignmentLockTiming: DaemonSaveLockTiming, githubAccount?: string): Promise<{ managerId: string }> {
  const directories = await resolveManagerRepositories(lockedDirectories, signal);
  if (directories.some((directory, index) => directory !== lockedDirectories[index])) {
    throw new Error('Repository path changed after assignment locking');
  }
  const configDirectory = conversations.routing.directory;
  const routes = await conversations.routing.routes();
  signal.throwIfAborted();
  const states = new DirectorManagerStateStore(configDirectory);
  const routedDirectories = new Set([...routes.map(route => route.repositoryDirectory), ...directories]);
  if (routedDirectories.size > MAX_WATCH_ENTRIES) {
    throw new Error(`Daemon route count exceeds the limit of ${MAX_WATCH_ENTRIES}`);
  }
  let assignment: ConversationAssignment;
  if (directories.length === 1) {
    const directory = directories[0]!;
    const route = routes.find((entry) => entry.repositoryDirectory === directory);
    assignment = route === undefined ? { kind: 'repository', repositoryDirectory: directory } : routeAssignment(route);
  } else {
    for (const route of routes) {
      if (route.workspaceId !== null || !directories.includes(route.repositoryDirectory)) continue;
      const managerId = conversationId(routeAssignment(route));
      if (!await states.isFired(managerId)) {
        throw new Error(`Repository already has a standalone manager (${managerId}): ${route.repositoryDirectory}`);
      }
    }
    const workspace = await getOrCreateWorkspaceForRepositories(configDirectory, directories, signal, assignmentLockTiming);
    assignment = { kind: 'workspace', workspaceId: workspace.id };
  }
  const managerId = conversationId(assignment);
  await conversations.ensure(assignment, signal);
  for (const directory of directories) {
    await registerProject({ globalConfigDirectory: configDirectory, projectDirectory: directory, command: 'director', managerUsed: true, signal });
  }
  if (githubAccount !== undefined) await saveManagerGithubAccount(configDirectory, managerId, githubAccount, signal);
  await states.setFired(managerId, false, signal);
  return { managerId };
}

export async function fireDirectorManager(routing: DaemonRouting, managerId: string, signal: AbortSignal): Promise<{ managerId: string }> {
  signal.throwIfAborted();
  return withManagerLifecycleLock(routing.directory, managerId, signal, async (measureWrite) => {
    const states = new DirectorManagerStateStore(routing.directory);
    const assignment = (await routing.assignments()).find((manager) => conversationId(manager) === managerId);
    if (assignment === undefined || assignment.kind === 'daemon' || await states.isFired(managerId)) {
      throw new Error('Manager is outside the daemon assignment');
    }
    const display = await routing.display(assignment);
    const repositories: Array<{ directory: string; canonical: string }> = [];
    for (const directory of display.repositoryDirectories) {
      signal.throwIfAborted();
      const canonical = await realpath(directory);
      if (!(await stat(canonical)).isDirectory()) throw new Error('Assigned repository is not a directory');
      await access(canonical, constants.R_OK | constants.X_OK);
      if (await resolveGitRepositoryDirectory(canonical) !== canonical
        || !await routing.permits({ kind: 'repository', repositoryDirectory: canonical }, managerId)) {
        throw new Error('Assigned repository has changed identity');
      }
      repositories.push({ directory, canonical });
    }
    const fire = async (measureStateWrite: MeasureSaveWrite) => {
      for (const { directory, canonical } of repositories) {
        for await (const goal of readDirectorManagerGoals(canonical, signal)) {
          if (!isGoalFinished(goal)) throw new Error(`Cannot fire manager: unfinished goal ${goal.id} in ${directory}`);
        }
      }
      await states.setFired(managerId, true, signal, measureStateWrite);
      return { managerId };
    };
    return assignment.kind === 'repository' ? fire(measureWrite)
      : withManagerLifecycleLocks(routing.directory, repositories.map(({ canonical }) =>
        conversationId({ kind: 'repository', repositoryDirectory: canonical })), signal, (measureRepositoryWrite) =>
        fire((write) => measureWrite(() => measureRepositoryWrite(write))), { daemonSave: true });
  }, { daemonSave: true });
}
