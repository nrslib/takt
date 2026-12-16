import { basename } from 'node:path';
import type { InspectedWorker, WorkerPoolInspection } from '../../core/worker-pool/inspection.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { readWatchTasks, type WatchTask } from '../../infra/task/taskStateReader.js';
import type { ManagerAssignment } from '../manager/startupResolution.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { stripAnsi } from '../../shared/utils/text.js';
import { createLogger } from '../../shared/utils/debug.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import type { AgentLog, AgentLogEvent, BoardRun, Worker, WorkerLastTask, WorkerWorkflow } from './director-api.js';
import { dashboardId } from './director-view-data.js';
import type { RunLogEvent } from './run-log-cache.js';
import { readLocalRunLogs, readLocalRunWorkflowDiagram } from './run-store.js';
import { DaemonRouting } from '../daemon/routing.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { currentRepositoryOwners } from './director-repositories.js';
import { resolveWatchTaskRunDirectory } from '../tasks/taskStateWorktreeOwnership.js';

type Assignment = WorkerPoolInspection['assignments'][number];
type WorkerProject = { directory: string; managerId: string; tasks?: readonly WatchTask[] };
type TerminalTask = WatchTask & { status: WorkerLastTask['status']; completed_at: string };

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

function hasLiveRun(task: WatchTask | undefined): task is WatchTask & { execution_id: string; run_slug: string } {
  return task?.execution_id !== undefined && task.run_slug !== undefined
    && (task.remote_assignment === undefined || task.remote_assignment.leaseExpiresAt > Date.now());
}

export function runningWorkerReference(projectId: string, task: WatchTask): BoardRun | undefined {
  const workerName = task.worker_name;
  if (task.status !== 'running' || workerName === undefined || !hasLiveRun(task)) return undefined;
  const remote = task.remote_assignment;
  if (remote !== undefined && (remote.projectId !== projectId || remote.taskName !== task.name
    || remote.workerName !== workerName || remote.workerId !== workerName || remote.executionId !== task.execution_id)) return undefined;
  const taskId = taskKey({ projectId, taskName: task.name, workerName, registrationGeneration: remote?.registrationGeneration }, task);
  return { taskId, workerName };
}

function runningTask(tasks: readonly WatchTask[], assignment: Assignment): WatchTask | undefined {
  return tasks.find((task) =>
    task.name === assignment.taskName && task.status === 'running'
    && task.worker_name === assignment.workerName
    && task.remote_assignment?.registrationGeneration === assignment.registrationGeneration
    && (task.remote_assignment === undefined || task.remote_assignment.workerName === assignment.workerName
      && task.remote_assignment.executionId === task.execution_id));
}

async function authorizedProjects(projects: readonly WorkerProject[], routing: DaemonRouting): Promise<WorkerProject[]> {
  const owners = await currentRepositoryOwners(routing, (error) => {
    log.warn('Cannot verify Worker repository registration', { reason: getErrorMessage(error) });
  });
  const states = new DirectorManagerStateStore(routing.directory);
  const active = new Map<string, boolean>();
  const verified: WorkerProject[] = [];
  for (const project of projects) {
    if (owners.get(project.directory) !== project.managerId) continue;
    let allowed = active.get(project.managerId);
    if (allowed === undefined) {
      try { allowed = !await states.isFired(project.managerId); }
      catch (error) {
        log.warn('Cannot verify Worker repository owner', { reason: getErrorMessage(error) });
        allowed = false;
      }
      active.set(project.managerId, allowed);
    }
    if (allowed) verified.push(project);
  }
  return verified;
}

function assignedTasks(inventory: WorkerPoolInspection, projects: readonly WorkerProject[]) {
  const byDirectory = new Map(projects.map((project) => [project.directory, project]));
  return inventory.assignments.flatMap((assignment) => {
    const project = byDirectory.get(assignment.projectId);
    if (project === undefined) return [];
    const running = project.tasks === undefined ? undefined : runningTask(project.tasks, assignment);
    return [{
      assignment, running, project,
      task: {
        id: taskKey(assignment, running),
        name: displayText(assignment.taskName),
        managerId: project.managerId,
        repository: displayText(basename(project.directory)),
        status: running !== undefined ? 'running' : project.tasks === undefined ? 'incomplete' : 'reserved',
      } satisfies Worker['tasks'][number],
    }];
  });
}

function finishedTask(task: WatchTask, worker: InspectedWorker, project: string): task is TerminalTask {
  if (task.status === 'pending' || task.status === 'running' || task.completed_at === null
    || !Number.isFinite(Date.parse(task.completed_at)) || task.worker_name !== worker.name) return false;
  const remote = task.remote_assignment;
  if (worker.kind === 'builtin') return remote === undefined;
  return remote !== undefined && worker.registrationGeneration !== undefined
    && remote.registrationGeneration === worker.registrationGeneration && remote.workerId === worker.name && remote.workerName === worker.name
    && remote.executionId === task.execution_id && remote.projectId === project && remote.taskName === task.name;
}

function previousTaskKey(project: WorkerProject, task: TerminalTask, worker: InspectedWorker): string {
  return dashboardId(JSON.stringify(['finished', project.directory, project.managerId, worker.name, worker.registrationGeneration,
    task.name, task.execution_id, task.run_slug, task.completed_at]));
}

function lastTask(projects: readonly WorkerProject[], worker: InspectedWorker) {
  let latest: { project: WorkerProject; record: TerminalTask } | undefined;
  for (const project of projects) for (const record of project.tasks ?? []) {
    if (finishedTask(record, worker, project.directory) && (latest === undefined || Date.parse(record.completed_at) > Date.parse(latest.record.completed_at))) {
      latest = { project, record };
    }
  }
  if (latest === undefined) return undefined;
  const { project, record } = latest;
  return {
    ...latest,
    task: {
      id: previousTaskKey(project, record, worker),
      name: displayText(record.name),
      repository: displayText(basename(project.directory)),
      status: record.status,
      completedAt: new Date(record.completed_at).toISOString(),
    } satisfies WorkerLastTask,
  };
}

async function observeWorkerProjects(managers: readonly ManagerAssignment[], routing: DaemonRouting, complete: boolean) {
  if (!complete) return { projects: [], incomplete: true };
  const candidates = managers.flatMap((manager) =>
    manager.repositoryDirectories.map((directory) => ({ directory, managerId: conversationId(manager) })));
  try {
    const authorized = await authorizedProjects(candidates, routing);
    const observations = await Promise.all(authorized.map(async (project): Promise<WorkerProject> => {
      try { return { ...project, tasks: await readWatchTasks(project.directory) }; }
      catch (error) {
        log.warn('Cannot read Worker task state', { project: project.directory, reason: getErrorMessage(error) });
        return project;
      }
    }));
    const projects = await authorizedProjects(observations, routing);
    return { projects, incomplete: projects.length !== candidates.length || projects.some(({ tasks }) => tasks === undefined) };
  } catch (error) {
    log.warn('Cannot verify Worker repository assignments', { reason: getErrorMessage(error) });
    return { projects: [], incomplete: true };
  }
}

export async function displayWorkers(inventory: WorkerPoolInspection, managers: readonly ManagerAssignment[],
  routing: DaemonRouting, complete: boolean): Promise<readonly Worker[]> {
  const { projects, incomplete } = await observeWorkerProjects(managers, routing, complete);
  const assigned = assignedTasks(inventory, projects);
  return inventory.workers.map((worker) => {
    const { name, kind, status, registrationGeneration } = worker;
    const tasks = assigned.filter(({ assignment }) =>
      assignment.workerName === name && assignment.registrationGeneration === registrationGeneration).map(({ task }) => task);
    const unverified = inventory.assignments.some((assignment) => assignment.workerName === name
      && assignment.registrationGeneration === registrationGeneration && !projects.some(({ directory }) => directory === assignment.projectId));
    // A retained observation cannot establish which task was most recent if a repository could not be read.
    const historyIncomplete = incomplete || unverified;
    const last = tasks.length === 0 && !historyIncomplete ? lastTask(projects, worker)?.task : undefined;
    return { name, kind, status, tasks, ...(historyIncomplete ? { historyIncomplete: true as const } : {}), ...(last === undefined ? {} : { lastTask: last }) };
  });
}

export async function workerLog(inventory: WorkerPoolInspection, managers: readonly ManagerAssignment[],
  routing: DaemonRouting, complete: boolean, id: string): Promise<AgentLog> {
  const result = await readWorkerRun(inventory, managers, routing, complete, id, readLocalRunLogs);
  if ('status' in result) return result;
  const { meta, logs } = result.value;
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
}

export async function workerWorkflow(inventory: WorkerPoolInspection, managers: readonly ManagerAssignment[],
  routing: DaemonRouting, complete: boolean, id: string, signal: AbortSignal): Promise<WorkerWorkflow | undefined> {
  const result = await readWorkerRun(inventory, managers, routing, complete, id,
    (directory, slug) => readLocalRunWorkflowDiagram(directory, slug, signal), signal);
  if ('status' in result || result.value === undefined) return undefined;
  const { workflow, currentStep } = result.value;
  const index = workflow.steps.findIndex(({ name }) => name === currentStep);
  const stepId = (stepIndex: number) => `step:${stepIndex}`;
  const stepIds = new Map(workflow.steps.map(({ name }, stepIndex) => [name, stepId(stepIndex)]));
  const initialStep = stepIds.get(workflow.initialStep);
  if (initialStep === undefined) return undefined;
  const label = (value: string | undefined) => value === undefined ? undefined : displayText(value);
  function destination(value: string | undefined) {
    if (value === undefined || value === 'COMPLETE' || value === 'ABORT') return value;
    return stepIds.get(value) ?? `不明なステップ ${displayText(value)}`;
  }
  return {
    name: displayText(workflow.name), initialStep,
    currentStep: index < 0 ? undefined : index,
    steps: workflow.steps.map((step, stepIndex) => ({
      name: stepId(stepIndex), title: displayText(step.name), call: label(step.call), parallel: step.parallel,
      onTimeout: destination(step.onTimeout),
      rules: step.rules?.map(({ condition, next, returned }) => ({
        condition: displayText(condition), next: destination(next), returned: label(returned),
      })),
    })),
  };
}

async function readWorkerRun<T>(inventory: WorkerPoolInspection, managers: readonly ManagerAssignment[],
  routing: DaemonRouting, complete: boolean, id: string, read: (directory: string, slug: string) => Promise<T>, signal?: AbortSignal):
  Promise<{ value: T } | { status: 'unavailable' | 'incomplete' }> {
  const { projects, incomplete } = await observeWorkerProjects(managers, routing, complete);
  signal?.throwIfAborted();
  const assigned = assignedTasks(inventory, projects);
  const selected = assigned.find(({ task }) => task.id === id);
  if (selected?.task.status === 'incomplete') return { status: 'incomplete' };
  const recent = selected !== undefined || incomplete ? undefined : inventory.workers.flatMap((worker) => {
    const active = inventory.assignments.some((assignment) => assignment.workerName === worker.name
      && assignment.registrationGeneration === worker.registrationGeneration);
    const previous = active ? undefined : lastTask(projects, worker);
    return previous?.task.id === id ? [{ ...previous, worker }] : [];
  })[0];
  let project: WorkerProject;
  let record: WatchTask | undefined;
  let readCurrent: (tasks: readonly WatchTask[]) => WatchTask | undefined;
  if (selected !== undefined) {
    const { assignment, running } = selected;
    if (!inventory.workers.some((worker) => worker.name === assignment.workerName
      && worker.registrationGeneration === assignment.registrationGeneration) || !hasLiveRun(running)) return { status: 'unavailable' };
    ({ project, running: record } = selected);
    readCurrent = (tasks) => {
      const current = runningTask(tasks, assignment);
      return hasLiveRun(current) && taskKey(assignment, current) === id ? current : undefined;
    };
  } else if (recent !== undefined) {
    ({ project, record } = recent);
    readCurrent = (tasks) => tasks.find((task) =>
      finishedTask(task, recent.worker, project.directory) && previousTaskKey(project, task, recent.worker) === id);
  } else return { status: 'unavailable' };

  if (record?.execution_id === undefined || record.run_slug === undefined) return { status: 'unavailable' };
  try {
    const directory = resolveWatchTaskRunDirectory(project.directory, record);
    const value = await read(directory, record.run_slug);
    signal?.throwIfAborted();
    const current = readCurrent(await readWatchTasks(project.directory));
    if (current === undefined
      || resolveWatchTaskRunDirectory(project.directory, current) !== directory
      || (await authorizedProjects([project], routing)).length === 0) return { status: 'unavailable' };
    return { value };
  } catch (error) {
    signal?.throwIfAborted();
    if (hasCode(error, 'ENOENT')) return { status: 'unavailable' };
    log.warn('Cannot read Worker run', { project: project.directory, reason: getErrorMessage(error) });
    return { status: 'incomplete' };
  }
}
