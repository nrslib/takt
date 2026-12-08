import { basename, resolve } from 'node:path';
import type { WorkerPoolInspection } from '../../core/worker-pool/inspection.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { readWatchTasks, type WatchTask } from '../../infra/task/taskStateReader.js';
import type { ManagerAssignment } from '../manager/startupResolution.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { stripAnsi } from '../../shared/utils/text.js';
import { createLogger } from '../../shared/utils/debug.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import type { AgentLog, AgentLogEvent, Worker } from './director-api.js';
import { dashboardId } from './director-view-data.js';
import type { RunLogEvent } from './run-log-cache.js';
import { readLocalRunLogs } from './run-store.js';
import { resolveTaskRunDirectory } from '../tasks/taskStateWorktreeOwnership.js';

type Assignment = WorkerPoolInspection['assignments'][number];
type TaskObservation = { kind: 'observed'; tasks: readonly WatchTask[] } | { kind: 'incomplete' };

const log = createLogger('web-ui:director');

function displayText(value: string): string {
  return sanitizeSensitiveText(stripAnsi(value));
}

function displayEvent(event: RunLogEvent): AgentLogEvent | undefined {
  const { type, timestamp, step, status, content, preview, error, reason, phase } = event;
  let message: string | undefined;
  switch (type) {
    case 'workflow_start':
    case 'step_start':
    case 'phase_start':
    case 'workflow_call_start':
    case 'workflow_complete':
      break;
    case 'phase_complete':
      message = error || (phase === 1 || phase === 2 ? content || preview : undefined);
      break;
    case 'step_complete':
      message = error || content || preview;
      break;
    case 'workflow_abort':
    case 'workflow_call_complete':
      message = error || reason;
      break;
    default:
      return undefined;
  }
  return {
    type, timestamp, phase,
    step: step === undefined ? undefined : displayText(step),
    status: status === undefined ? undefined : displayText(status),
    message: displayText(message ?? ''),
  };
}

function taskKey(assignment: Assignment, task: WatchTask | undefined): string {
  return dashboardId(JSON.stringify([
    assignment.projectId, assignment.taskName, assignment.workerName, assignment.registrationGeneration,
    task?.execution_id, task?.run_slug,
  ]));
}

function runDirectory(project: string, task: WatchTask): string {
  return resolveTaskRunDirectory(project, {
    worktree: task.worktree,
    worktreePath: task.worktree_path === undefined ? undefined : resolve(project, task.worktree_path),
    branch: task.branch,
    mergeTask: task.merge_task, remoteAssignment: task.remote_assignment,
  });
}

function hasLiveRun(task: WatchTask | undefined): task is WatchTask & { execution_id: string; run_slug: string } {
  return task?.execution_id !== undefined && task.run_slug !== undefined
    && (task.remote_assignment === undefined || task.remote_assignment.leaseExpiresAt > Date.now());
}

function runningTask(tasks: readonly WatchTask[], assignment: Assignment): WatchTask | undefined {
  return tasks.find((task) =>
    task.name === assignment.taskName && task.status === 'running'
    && task.worker_name === assignment.workerName
    && task.remote_assignment?.registrationGeneration === assignment.registrationGeneration
    && (task.remote_assignment === undefined || task.remote_assignment.workerName === assignment.workerName
      && task.remote_assignment.executionId === task.execution_id));
}

async function assignedTasks(inventory: WorkerPoolInspection, managers: readonly ManagerAssignment[]) {
  const owner = new Map(managers.flatMap((manager) =>
    manager.repositoryDirectories.map((directory) => [directory, conversationId(manager)] as const)));
  const projects = [...new Set(inventory.assignments.map(({ projectId }) => projectId))];
  const tasks = new Map(await Promise.all(
    projects.filter((id) => owner.has(id)).map(async (id): Promise<[string, TaskObservation]> => {
      try { return [id, { kind: 'observed', tasks: await readWatchTasks(id) }]; }
      catch (error) {
        log.warn('Cannot read Worker task state', { project: id, reason: getErrorMessage(error) });
        return [id, { kind: 'incomplete' }];
      }
    }),
  ));
  return inventory.assignments.map((assignment) => {
    const project = tasks.get(assignment.projectId);
    const running = project?.kind === 'observed' ? runningTask(project.tasks, assignment) : undefined;
    return {
      assignment,
      running,
      task: {
        id: taskKey(assignment, running),
        name: assignment.taskName,
        managerId: owner.get(assignment.projectId),
        repository: basename(assignment.projectId),
        status: running !== undefined ? 'running' : project?.kind === 'observed' ? 'reserved' : project?.kind ?? 'unobserved',
      } satisfies Worker['tasks'][number],
    };
  });
}

export async function displayWorkers(inventory: WorkerPoolInspection, managers: readonly ManagerAssignment[]): Promise<readonly Worker[]> {
  const assigned = await assignedTasks(inventory, managers);
  return inventory.workers.map(({ name, kind, status, registrationGeneration }) => ({
    name,
    kind,
    status,
    tasks: assigned.filter(({ assignment }) =>
      assignment.workerName === name && assignment.registrationGeneration === registrationGeneration).map(({ task }) => task),
  }));
}

export async function workerLog(inventory: WorkerPoolInspection, managers: readonly ManagerAssignment[], id: string): Promise<AgentLog> {
  const selected = (await assignedTasks(inventory, managers)).find(({ task }) => task.id === id);
  if (selected === undefined) return { status: 'unavailable' };
  const { assignment, running, task } = selected;
  if (!inventory.workers.some((worker) => worker.name === assignment.workerName
    && worker.registrationGeneration === assignment.registrationGeneration)) return { status: 'unavailable' };
  if (task.status === 'incomplete') return { status: 'incomplete' };
  if (!hasLiveRun(running)) return { status: 'unavailable' };
  try {
    const directory = runDirectory(assignment.projectId, running);
    const { meta, logs } = await readLocalRunLogs(directory, running.run_slug);
    const current = runningTask(await readWatchTasks(assignment.projectId), assignment);
    if (!hasLiveRun(current) || taskKey(assignment, current) !== id
      || runDirectory(assignment.projectId, current) !== directory) return { status: 'unavailable' };
    const events = logs.events.map(displayEvent).filter((event) => event !== undefined);
    return {
      status: logs.warnings.length > 0 ? 'incomplete' : events.length > 0 ? 'available' : 'empty',
      events,
      run: {
        workflow: displayText(meta.workflow),
        currentStep: meta.currentStep === undefined ? undefined : displayText(meta.currentStep),
        phase: meta.phase,
      },
    };
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return { status: 'unavailable' };
    log.warn('Cannot read Worker run log', { project: assignment.projectId, reason: getErrorMessage(error) });
    return { status: 'incomplete' };
  }
}
