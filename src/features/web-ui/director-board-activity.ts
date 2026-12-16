import { join, win32 } from 'node:path';
import { conversationId } from '../../infra/conversations/identity.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import type { DaemonDisplayFiles } from '../../infra/daemon/displayFiles.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { isGoalFinished } from '../../infra/goals/activity.js';
import type { Goal } from '../../infra/goals/schema.js';
import { readWatchTasks, type WatchTask } from '../../infra/task/taskStateReader.js';
import { createLogger } from '../../shared/utils/debug.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { stripAnsi } from '../../shared/utils/text.js';
import { goalDeletionVersion } from '../director/deleteGoal.js';
import { goalInquiries } from '../daemon/conversationProjection.js';
import { isPendingHumanQuestion } from '../manager/inquiryAnswer.js';
import { currentPreparedGoalPr } from '../daemon/preparedGoalPrNotice.js';
import { DaemonRouting } from '../daemon/routing.js';
import { watchGoalDirectory } from '../daemon/watchers/goalPaths.js';
import { resolveWatchTaskRunDirectory } from '../tasks/taskStateWorktreeOwnership.js';
import type { BoardActivity, BoardTask } from './director-api.js';
import { runningWorkerReference } from './director-workers.js';
import { dashboardId, goalBoardState, type BoardGoalObservation, type DirectorGoal, type directorInventory } from './director-view-data.js';
import { readLocalRunWorkflow } from './run-store.js';
import { currentRepositoryOwners } from './director-repositories.js';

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

async function boardTask(repository: string, task: WatchTask): Promise<BoardTask> {
  return {
    id: dashboardId(JSON.stringify([repository, task.name])),
    name: sanitizeSensitiveText(stripAnsi(task.name)),
    workflow: await runWorkflow(repository, task),
    run: runningWorkerReference(repository, task),
  };
}

async function goalActivity(repository: string, tasks: readonly WatchTask[]): Promise<BoardActivity> {
  const running = tasks.filter(({ status }) => status === 'running');
  const finishing = running.filter(({ merge_task }) => merge_task === true);
  const queued = tasks.filter(({ status }) => status === 'pending');
  const active = [...finishing, ...running.filter(({ merge_task }) => merge_task !== true), ...queued];
  if (active.length === 0) return { status: 'waiting' };
  return {
    status: finishing.length > 0 ? 'finishing' : running.length > 0 ? 'running' : 'queued',
    tasks: await Promise.all(active.map((task) => boardTask(repository, task))),
  };
}

function retainedPrNumber(item: DirectorGoal, goal: Goal, tasks: readonly WatchTask[]): number | undefined {
  const previous = item.preparedPr;
  if (previous === undefined) return undefined;
  try {
    const prepared = currentPreparedGoalPr(goal, tasks);
    return prepared?.head === previous.head && prepared.pr.url === previous.url && prepared.pr.number === previous.number ? previous.number : undefined;
  } catch (error) {
    log.warn('Cannot verify Board prepared PR', { goal: goal.id, reason: getErrorMessage(error) });
    return undefined;
  }
}

export async function observeBoardGoals({ goals, managers }: ReturnType<typeof directorInventory>,
  configDirectory: string, snapshotComplete: boolean, files: DaemonDisplayFiles): Promise<Map<DirectorGoal, BoardGoalObservation>> {
  const observed = new Map<DirectorGoal, BoardGoalObservation>();
  if (!snapshotComplete) return observed;
  const ownedRepositories = new Map(managers.map((manager) => [conversationId(manager), new Set(manager.repositoryDirectories)]));
  const groups = new Map<string, DirectorGoal[]>();
  for (const item of goals) {
    const repository = item.goal.repositoryDirectory;
    if (isGoalFinished(item.goal) || !ownedRepositories.get(item.managerId)?.has(repository)) continue;
    const grouped = groups.get(repository);
    if (grouped === undefined) groups.set(repository, [item]);
    else grouped.push(item);
  }
  if (groups.size === 0) return observed;

  try {
    const directory = await resolveDaemonConfigDirectory(configDirectory);
    const states = new DirectorManagerStateStore(directory);
    const routing = new DaemonRouting(directory);
    const owners = await currentRepositoryOwners(routing, (error) => { throw error; });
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
          try {
            const folder = await watchGoalDirectory(repository, item.goal.id);
            const goal = await files.goal(join(folder, 'goal.json'));
            if (goal.id !== item.goal.id) throw new Error('Board goal identity mismatch');
            const { title, objective, status, executionStatus, acceptanceCriteriaVersion } = goal;
            const current = { ...item, goal: { ...item.goal, title, objective, status, executionStatus } };
            const inquiries = [...goalInquiries(goal, repository)].filter(({ inquiry }) => isPendingHumanQuestion(inquiry.question));
            const state = goalBoardState(current, inquiries, tasks);
            pending.set(item, { ...state, title, objective, executionStatus, acceptanceCriteriaVersion, inquiries, preparedPrNumber: retainedPrNumber(item, goal, tasks),
              deletionVersion: isGoalFinished(goal) ? goalDeletionVersion(item.managerId, repository, goal) : undefined,
              activity: state.lane === 'work' ? await goalActivity(repository, tasks) : undefined });
          } catch (error) {
            log.warn('Cannot read Board goal state', { project: repository, goal: item.goal.id, reason: getErrorMessage(error) });
          }
        }
      } catch (error) {
        log.warn('Cannot read Board task state', { project: repository, reason: getErrorMessage(error) });
      }
    }
    if (pending.size === 0) return observed;
    const latestOwners = await currentRepositoryOwners(routing, (error) => { throw error; });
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
