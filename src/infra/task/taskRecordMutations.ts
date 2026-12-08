import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { WorkflowRestartPoint, WorkflowResumePoint } from '../../core/models/index.js';
import type { RunResumeSource } from '../../core/workflow/run/run-meta.js';
import { nowIso } from './naming.js';
import { getSelfTaskProcessIdentity } from './taskProcessIdentity.js';
import type { TaskRecord, TaskStatus } from './schema.js';
import { TASK_RESTART_POINT_KEY } from './taskExecutionSchemas.js';

export interface ResolvedTaskRetryMetadata {
  startStep?: string;
  resumePoint?: WorkflowResumePoint;
  currentIteration?: number;
  preserveExisting?: boolean;
}

export interface ExceededTaskRecordUpdates {
  completion?: import('../goals/schema.js').GoalTaskResult;
  currentStep: string;
  newMaxSteps: number;
  currentIteration: number;
  resumePoint?: WorkflowResumePoint;
  worktreePath?: string;
  branch?: string;
}

type TerminalTaskUpdates = Omit<
  Partial<TaskRecord>,
  'start_step' | 'resume_point' | 'source_resume_point' | typeof TASK_RESTART_POINT_KEY | 'exceeded_current_iteration' | 'exceeded_max_steps'
>;

type ClearedRetryTaskRecord = Omit<
  TaskRecord,
  'start_step' | 'resume_point' | 'source_resume_point' | typeof TASK_RESTART_POINT_KEY | 'exceeded_current_iteration' | 'exceeded_max_steps'
>;

interface RetryTaskRecordOptions {
  startStep?: string;
  retryNote?: string;
  resumePoint?: WorkflowResumePoint;
  workflow?: string;
  runtimeAssignment?: string;
  taskDir?: string;
  resumeSource?: RunResumeSource;
  restartPoint?: WorkflowRestartPoint;
  sourceResumePoint?: WorkflowResumePoint;
}

export function buildClaimedTaskRecord(task: TaskRecord): TaskRecord {
  return {
    ...task,
    status: 'running',
    execution_id: randomUUID(),
    stop_request: undefined,
    started_at: nowIso(),
    owner_pid: process.pid,
    owner_start_time: getSelfTaskProcessIdentity()?.startTime ?? null,
    run_slug: undefined,
    report_cleanup_run_slugs: collectReportCleanupRunSlugs(task),
    completion: undefined,
  };
}

export function buildTerminalTaskRecord(
  task: TaskRecord,
  updates: TerminalTaskUpdates,
  retryMetadata?: ResolvedTaskRetryMetadata,
): TaskRecord {
  const nextTask = retryMetadata?.preserveExisting ? { ...task } : clearRetryMetadata(task);
  const nextRetryMetadata = retryMetadata?.preserveExisting ? undefined : retryMetadata;

  return {
    ...nextTask,
    ...updates,
    waiting_reason: undefined,
    owner_start_time: null,
    ...(nextRetryMetadata?.startStep ? { start_step: nextRetryMetadata.startStep } : {}),
    ...(nextRetryMetadata?.resumePoint ? { resume_point: nextRetryMetadata.resumePoint } : {}),
    ...(nextRetryMetadata?.currentIteration !== undefined
      ? { exceeded_current_iteration: nextRetryMetadata.currentIteration }
      : {}),
  };
}

export function buildExceededTaskRecord(
  task: TaskRecord,
  updates: ExceededTaskRecordUpdates,
): TaskRecord {
  return {
    ...clearRetryMetadata(task),
    status: 'exceeded',
    completed_at: nowIso(),
    owner_pid: null,
    owner_start_time: null,
    failure: undefined,
    ...(updates.completion === undefined ? {} : { completion: updates.completion }),
    start_step: updates.currentStep,
    exceeded_max_steps: updates.newMaxSteps,
    exceeded_current_iteration: updates.currentIteration,
    ...(updates.resumePoint === undefined ? {} : { resume_point: updates.resumePoint }),
    ...(updates.worktreePath ? { worktree_path: updates.worktreePath } : {}),
    ...(updates.branch ? { branch: updates.branch } : {}),
  };
}

/**
 * Whether a record is a retry that resumes a run saved on this machine: it has no remote
 * assignment, and it carries one of the fields that tie it to the previous run. These are the
 * same fields the remote retry-state path clears when it restarts from the original SHA.
 */
export function resumesLocalRun(task: TaskRecord): boolean {
  return task.remote_assignment === undefined
    && (task.source_run_slug !== undefined
      || task.resume_mode !== undefined
      || task.start_step !== undefined
      || task.resume_point !== undefined
      || task[TASK_RESTART_POINT_KEY] !== undefined
      || task.source_resume_point !== undefined);
}

export function buildRetryTaskRecord(
  task: TaskRecord,
  status: Extract<TaskStatus, 'pending' | 'running'>,
  options: RetryTaskRecordOptions,
): TaskRecord {
  if (options.resumePoint !== undefined && options.restartPoint !== undefined) {
    throw new Error('Retry task cannot own both resume_point and restart_point');
  }
  if (options.startStep !== undefined && options.restartPoint !== undefined) {
    throw new Error('Retry task cannot own both start_step and restart_point');
  }
  const baseTask = options.resumePoint === undefined
    ? clearRetryMetadata(task)
    : { ...task, [TASK_RESTART_POINT_KEY]: undefined };
  delete baseTask.source_run_slug;
  const taskSpecSource = options.taskDir
    ? { content: undefined, content_file: undefined, task_dir: options.taskDir }
    : {};

  return {
    ...baseTask,
    ...(options.workflow ? { workflow: options.workflow } : {}),
    ...(options.runtimeAssignment === undefined ? {} : { runtime_assignment: options.runtimeAssignment }),
    ...taskSpecSource,
    status,
    worker_name: task.remote_assignment?.workerName,
    remote_assignment: task.remote_assignment === undefined ? undefined : { ...task.remote_assignment,
      retryReady: false, retryWaitUntil: undefined },
    waiting_reason: undefined,
    execution_id: status === 'running' ? randomUUID() : undefined,
    stop_request: undefined,
    started_at: status === 'running' ? nowIso() : null,
    completed_at: null,
    owner_pid: status === 'running' ? process.pid : null,
    owner_start_time: status === 'running' ? getSelfTaskProcessIdentity()?.startTime ?? null : null,
    run_slug: undefined,
    report_cleanup_run_slugs: collectReportCleanupRunSlugs(task),
    completion: undefined,
    ...(options.resumeSource?.sourceRunSlug
      ? { source_run_slug: options.resumeSource.sourceRunSlug }
      : {}),
    resume_mode: options.resumeSource?.resumeMode,
    failure: undefined,
    start_step: options.startStep,
    retry_note: options.retryNote,
    resume_point: options.resumePoint,
    source_resume_point: options.sourceResumePoint,
    ...(options.restartPoint === undefined
      ? {}
      : { [TASK_RESTART_POINT_KEY]: options.restartPoint }),
  };
}

function collectReportCleanupRunSlugs(task: TaskRecord): string[] | undefined {
  const runs = new Set(task.report_cleanup_run_slugs);
  if (task.remote_assignment === undefined && task.run_slug !== undefined) runs.add(task.run_slug);
  return runs.size === 0 ? undefined : [...runs];
}

export function normalizeTaskRef(taskRef: string): string {
  if (!taskRef.includes(path.sep)) {
    return taskRef;
  }

  const base = path.basename(taskRef);
  if (base.includes('_')) {
    return base.slice(base.indexOf('_') + 1);
  }

  return base;
}

export function generateTaskName(slug: string, existingNames: string[]): string {
  const base = slug || `task-${Date.now()}`;
  let candidate = base;
  let counter = 1;
  while (existingNames.includes(candidate)) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  return candidate;
}

function clearRetryMetadata(task: TaskRecord): ClearedRetryTaskRecord {
  const retryMetadataKeys = new Set<string>([
    'start_step',
    'resume_point',
    'source_resume_point',
    TASK_RESTART_POINT_KEY,
    'exceeded_current_iteration',
    'exceeded_max_steps',
  ]);
  return Object.fromEntries(
    Object.entries(task).filter(([key]) => !retryMetadataKeys.has(key)),
  ) as ClearedRetryTaskRecord;
}
