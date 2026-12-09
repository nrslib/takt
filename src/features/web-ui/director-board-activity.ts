import { win32 } from 'node:path';
import { conversationId } from '../../infra/conversations/identity.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { isGoalFinished } from '../../infra/goals/activity.js';
import { parseGitHubPullRequestTarget } from '../../infra/github/pull-request-target.js';
import { readWatchTasks, type WatchTask } from '../../infra/task/taskStateReader.js';
import { createLogger } from '../../shared/utils/debug.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { stripAnsi } from '../../shared/utils/text.js';
import { latestPreparedGoalTask } from '../daemon/preparedGoalPrNotice.js';
import { DaemonRouting, routeAssignment } from '../daemon/routing.js';
import { watchGoalDirectory } from '../daemon/watchers/goalPaths.js';
import { resolveWatchTaskRunDirectory } from '../tasks/taskStateWorktreeOwnership.js';
import type { BoardActivity } from './director-api.js';
import { goalLane, type BoardGoalObservation, type DirectorGoal, type directorInventory } from './director-view-data.js';
import { readLocalRunWorkflow } from './run-store.js';

const log = createLogger('web-ui:director');

async function runWorkflow(repository: string, task: WatchTask): Promise<string | undefined> {
  if (task.status !== 'running' || task.run_slug === undefined) return undefined;
  const remote = task.remote_assignment;
  if (remote !== undefined && (remote.executionId !== task.execution_id || remote.leaseExpiresAt <= Date.now())) return undefined;
  try {
    const runDirectory = resolveWatchTaskRunDirectory(repository, task);
    const name = stripAnsi(await readLocalRunWorkflow(runDirectory, task.run_slug)).trim();
    const isPath = win32.isAbsolute(name) || /^(?:[a-z]:|(?:\.{1,2}|~)[/\\])/iu.test(name);
    return name === '' || name === '.' || name === '..' || isPath ? undefined : sanitizeSensitiveText(name);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) log.warn('Cannot read Board run metadata', { project: repository, reason: getErrorMessage(error) });
    return undefined;
  }
}

async function goalActivity(repository: string, tasks: readonly WatchTask[]): Promise<BoardActivity> {
  const active = tasks.filter(({ status }) => status === 'pending' || status === 'running');
  const finishing = active.find(({ status, merge_task }) => status === 'running' && merge_task === true);
  const running = finishing ?? active.find(({ status }) => status === 'running');
  const task = running ?? active[0];
  if (task === undefined) return { status: 'waiting' };
  return {
    status: finishing !== undefined ? 'finishing' : running !== undefined ? 'running' : 'queued',
    task: { name: sanitizeSensitiveText(stripAnsi(task.name)), workflow: await runWorkflow(repository, task) },
    taskCount: active.length,
  };
}

function retainedPrNumber(item: DirectorGoal, tasks: readonly WatchTask[]): number | undefined {
  const previous = item.preparedPr;
  if (previous === undefined) return undefined;
  const prepared = latestPreparedGoalTask(item.goal.id, tasks);
  if (prepared === undefined || prepared.head !== previous.head
    || prepared.task.pr_number !== previous.number || prepared.task.pr_url === undefined) return undefined;
  try {
    return parseGitHubPullRequestTarget(prepared.task.pr_url).url === previous.url ? previous.number : undefined;
  } catch { return undefined; }
}

async function currentOwners(routing: DaemonRouting): Promise<Map<string, string>> {
  const routes = await routing.routes((error) => { throw error; });
  return new Map(routes.map((route) => [route.repositoryDirectory, conversationId(routeAssignment(route))]));
}

export async function observeBoardGoals({ goals, managers, inquiries }: ReturnType<typeof directorInventory>,
  configDirectory: string, snapshotComplete: boolean): Promise<Map<DirectorGoal, BoardGoalObservation>> {
  const observed = new Map<DirectorGoal, BoardGoalObservation>();
  if (!snapshotComplete) return observed;
  const ownedRepositories = new Map(managers.map((manager) => [conversationId(manager), new Set(manager.repositoryDirectories)]));
  const groups = new Map<string, DirectorGoal[]>();
  for (const item of goals) {
    const repository = item.goal.repositoryDirectory;
    if (item.goal.executionStatus !== 'active' || isGoalFinished(item.goal) || !ownedRepositories.get(item.managerId)?.has(repository)) continue;
    const grouped = groups.get(repository);
    if (grouped === undefined) groups.set(repository, [item]);
    else grouped.push(item);
  }
  if (groups.size === 0) return observed;

  try {
    const directory = await resolveDaemonConfigDirectory(configDirectory);
    const states = new DirectorManagerStateStore(directory);
    const routing = new DaemonRouting(directory);
    const owners = await currentOwners(routing);
    const pending = new Map<DirectorGoal, BoardGoalObservation>();
    for (const [repository, candidates] of groups) {
      const owner = owners.get(repository);
      if (owner === undefined) continue;
      const scoped = candidates.filter(({ managerId }) => managerId === owner);
      if (scoped.length === 0) continue;
      try {
        if (await states.isFired(owner)) continue;
        await watchGoalDirectory(repository);
        const tasksByGoal = new Map(scoped.map((item) => [item.goal.id, { item, tasks: [] as WatchTask[] }]));
        for (const task of await readWatchTasks(repository)) {
          if (task.goal_id !== undefined) tasksByGoal.get(task.goal_id)?.tasks.push(task);
        }
        for (const { item, tasks } of tasksByGoal.values()) {
          const lane = goalLane(item, inquiries, tasks);
          pending.set(item, { lane, preparedPrNumber: retainedPrNumber(item, tasks),
            activity: lane === 'work' ? await goalActivity(repository, tasks) : undefined });
        }
      } catch (error) {
        log.warn('Cannot read Board task state', { project: repository, reason: getErrorMessage(error) });
      }
    }
    if (pending.size === 0) return observed;
    const latestOwners = await currentOwners(routing);
    const fired = new Map<string, boolean>();
    for (const [item, facts] of pending) {
      if (latestOwners.get(item.goal.repositoryDirectory) !== item.managerId) continue;
      const isFired = fired.get(item.managerId) ?? await states.isFired(item.managerId);
      fired.set(item.managerId, isFired);
      if (!isFired) observed.set(item, facts);
    }
  } catch (error) {
    log.warn('Cannot verify Board repository assignments', { reason: getErrorMessage(error) });
  }
  return observed;
}
