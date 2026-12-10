import { realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DaemonDisplayFiles } from '../../infra/daemon/displayFiles.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { DaemonRouting, routeAssignment } from '../daemon/routing.js';
import { resolveGitRepositoryDirectory } from '../../infra/task/repositoryDirectory.js';
import { watchGoalDirectory } from '../daemon/watchers/goalPaths.js';
import { readWatchTasks, type WatchTask } from '../../infra/task/taskStateReader.js';
import { createLogger } from '../../shared/utils/debug.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { stripAnsi } from '../../shared/utils/text.js';
import { pagedResult } from '../mcp/response.js';
import { resolveDirectorManager } from './managers.js';

const log = createLogger('director');

interface ActivityInput {
  managerId: string;
  cwd: string;
  goalId?: string;
  offset?: number;
  limit?: number;
}

function rank(task: WatchTask): number {
  if (task.status === 'running') return task.merge_task ? 0 : 1;
  return task.status === 'pending' ? 2 : 3;
}

export async function listDirectorGoalActivity(configDirectory: string, input: ActivityInput, signal: AbortSignal) {
  const scope = { managerId: input.managerId, cwd: input.cwd, goalId: input.goalId };
  const routing = new DaemonRouting(configDirectory);
  const verify = async () => {
    const assignment = await resolveDirectorManager(configDirectory, input.managerId);
    if (!assignment.repositoryDirectories.includes(input.cwd)) throw new Error('Repository is outside manager assignment');
    const route = (await routing.routes()).find(({ repositoryDirectory }) => repositoryDirectory === input.cwd);
    if (route === undefined || conversationId(routeAssignment(route)) !== input.managerId) {
      throw new Error('The assigned repository is unavailable or its assignment has changed');
    }
    const directory = await stat(input.cwd);
    if (!directory.isDirectory() || await realpath(input.cwd) !== input.cwd
      || await resolveGitRepositoryDirectory(input.cwd) !== input.cwd) {
      throw new Error('The assigned repository has changed identity');
    }
    signal.throwIfAborted();
    return directory;
  };
  const opened = await verify();
  const files = new DaemonDisplayFiles();
  const readGoal = async (id: string) => {
    const folder = await watchGoalDirectory(input.cwd, id);
    const goal = await files.goal(join(folder, 'goal.json'));
    if (goal.id !== id) throw new Error('Goal identity mismatch');
    return goal;
  };
  const selected = input.goalId === undefined ? undefined : await readGoal(input.goalId);
  const tasks = await readWatchTasks(input.cwd).catch((error: unknown) => {
    log.warn('Cannot read Director task activity', { project: input.cwd, reason: getErrorMessage(error) });
    throw new Error('Saved task activity is unavailable for this repository');
  });
  const observedAt = new Date().toISOString();
  const verifiedGoals = new Set(selected === undefined ? [] : [selected.id]);
  const visible: WatchTask[] = [];
  const missing = new Set<string>();
  for (const task of tasks) {
    const id = task.goal_id;
    if (id === undefined || (input.goalId !== undefined && input.goalId !== id) || missing.has(id)) continue;
    if (!verifiedGoals.has(id)) {
      try {
        await readGoal(id);
        verifiedGoals.add(id);
      }
      catch (error) {
        if (!hasCode(error, 'ENOENT')) throw error;
        missing.add(id);
        continue;
      }
    }
    visible.push(task);
  }
  visible.sort((a, b) => rank(a) - rank(b) || (b.completed_at ?? b.started_at ?? b.created_at)
    .localeCompare(a.completed_at ?? a.started_at ?? a.created_at));
  const offset = input.offset ?? 0;
  const activity = visible.slice(offset, offset + (input.limit ?? 20)).map((task) => ({
    goalId: task.goal_id,
    name: sanitizeSensitiveText(stripAnsi(task.name)),
    activity: task.status === 'running' && task.merge_task === true ? 'finishing'
      : task.status === 'pending' ? 'queued' : task.status,
    startedAt: task.started_at,
    completedAt: task.completed_at,
  }));
  const current = await verify();
  if (current.dev !== opened.dev || current.ino !== opened.ino) throw new Error('The assigned repository changed during observation');
  return pagedResult('tasks', activity, visible.length, offset, false, {
    scope, observedAt, processLiveness: 'unverified',
    ...(selected === undefined ? {} : { goalStatus: selected.status, goalExecutionStatus: selected.executionStatus }),
  });
}
