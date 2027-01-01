import { join, win32 } from 'node:path';
import { conversationId } from '../../infra/conversations/identity.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import type { DaemonDisplayFiles } from '../../infra/daemon/displayFiles.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { isGoalFinished } from '../../infra/goals/activity.js';
import type { Goal } from '../../infra/goals/schema.js';
import { isStaleRunningTask } from '../../infra/task/process.js';
import { readWatchTasks, type WatchTask } from '../../infra/task/taskStateReader.js';
import { createLogger } from '../../shared/utils/debug.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { stripAnsi } from '../../shared/utils/text.js';
import { goalDeletionVersion } from '../director/deleteGoal.js';
import { goalInquiries } from '../daemon/conversationProjection.js';
import { isPendingHumanQuestion } from '../manager/inquiryAnswer.js';
import { displayPreparedGoalPr } from '../daemon/preparedGoalPrNotice.js';
import { DaemonRouting } from '../daemon/routing.js';
import { watchGoalDirectory } from '../daemon/watchers/goalPaths.js';
import { resolveWatchTaskRunDirectory } from '../tasks/taskStateWorktreeOwnership.js';
import type { BoardActivity, BoardTask } from './director-api.js';
import { runningWorkerReference } from './director-workers.js';
import { dashboardId, goalBoardState, type BoardGoalObservation, type DirectorGoal, type directorInventory } from './director-view-data.js';
import { readLocalRunProgress } from './run-store.js';
import { currentRepositoryOwners } from './director-repositories.js';

const log = createLogger('web-ui:director');

function displayWorkflowName(rawName: string): string | undefined {
  const name = stripAnsi(rawName).trim();
  const isPath = win32.isAbsolute(name) || /^(?:[a-z]:|(?:\.{1,2}|~)[/\\])/iu.test(name);
  return name === '' || name === '.' || name === '..' || isPath ? undefined : sanitizeSensitiveText(name);
}

async function taskProgress(repository: string, task: WatchTask): Promise<Pick<BoardTask, 'workflow' | 'currentStep'> | undefined> {
  if (task.status !== 'running' || task.run_slug === undefined) return undefined;
  try {
    const runDirectory = resolveWatchTaskRunDirectory(repository, task);
    const { status, workflow, currentStep } = await readLocalRunProgress(runDirectory, task.run_slug);
    const step = status === 'running' && currentStep !== undefined ? stripAnsi(currentStep).trim() : '';
    return {
      workflow: displayWorkflowName(workflow),
      ...(step === '' ? {} : { currentStep: sanitizeSensitiveText(step) }),
    };
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) log.warn('Cannot read Board run metadata', { project: repository, reason: getErrorMessage(error) });
    return undefined;
  }
}

async function boardTask(repository: string, task: WatchTask): Promise<BoardTask> {
  return {
    id: dashboardId(JSON.stringify([repository, task.name])),
    name: sanitizeSensitiveText(stripAnsi(task.name)),
    ...await taskProgress(repository, task),
    run: runningWorkerReference(repository, task),
  };
}

function isCurrentRunningTask(task: WatchTask, runningOwners: Map<string, boolean>): boolean {
  const { remote_assignment: remote, execution_id, owner_pid, owner_start_time } = task;
  if (remote !== undefined) return remote.executionId === execution_id && remote.leaseExpiresAt > Date.now();
  if (owner_pid == null) return true;

  const key = JSON.stringify([owner_pid, owner_start_time ?? null]);
  const observed = runningOwners.get(key);
  if (observed !== undefined) return observed;
  const running = !isStaleRunningTask(owner_pid, owner_start_time ?? undefined);
  runningOwners.set(key, running);
  return running;
}

async function goalActivity(repository: string, tasks: readonly WatchTask[], runningOwners: Map<string, boolean>): Promise<BoardActivity> {
  const recordedRunning = tasks.filter(({ status }) => status === 'running');
  const running = recordedRunning.filter((task) => isCurrentRunningTask(task, runningOwners));
  const finishing = running.filter(({ merge_task }) => merge_task === true);
  const queued = tasks.filter(({ status }) => status === 'pending');
  const active = [...finishing, ...running.filter(({ merge_task }) => merge_task !== true), ...queued];
  if (active.length === 0) return { status: recordedRunning.length === 0 ? 'waiting' : 'unavailable' };
  return {
    status: finishing.length > 0 ? 'finishing' : running.length > 0 ? 'running' : 'queued',
    tasks: await Promise.all(active.map((task) => boardTask(repository, task))),
  };
}

async function preparedPrNumber(directory: string, repository: string, goal: Goal, tasks: readonly WatchTask[]) {
  try {
    return (await displayPreparedGoalPr(directory, repository, goal, tasks))?.number;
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
    const runningOwners = new Map<string, boolean>();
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
            const state = goalBoardState(current, inquiries, await preparedPrNumber(directory, repository, goal, tasks), tasks);
            pending.set(item, { ...state, title, objective, executionStatus, acceptanceCriteriaVersion, inquiries,
              deletionVersion: goalDeletionVersion(item.managerId, repository, goal),
              activity: state.lane === 'work' ? await goalActivity(repository, tasks, runningOwners) : undefined });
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
