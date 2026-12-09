import { type TaskInfo, type TaskResult, TaskRunner } from '../../../infra/task/index.js';
import { error, info, success } from '../../../shared/ui/index.js';
import { getErrorMessage } from '../../../shared/utils/index.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import { sanitizeTerminalText } from '../../../shared/utils/text.js';
import type { ExceededInfo, WorkflowExecutionResult } from './types.js';
import type { GoalTaskResult } from '../../../infra/goals/schema.js';
import { TaskStoppedError } from '../../../infra/task/taskStop.js';
import { GoalAbortedError } from './goalAbortMonitor.js';

interface BuildTaskResultParams {
  task: TaskInfo;
  runResult: WorkflowExecutionResult;
  startedAt: string;
  completedAt: string;
  branch?: string;
  worktreePath?: string;
  prUrl?: string;
}

interface BuildBooleanTaskResultParams {
  task: TaskInfo;
  taskSuccess: boolean;
  startedAt: string;
  completedAt: string;
  successResponse: string;
  failureResponse: string;
  branch?: string;
  worktreePath?: string;
}

interface PersistTaskResultOptions {
  emitStatusLog?: boolean;
}

interface PersistTaskErrorOptions {
  completion?: GoalTaskResult;
  emitStatusLog?: boolean;
  responsePrefix?: string;
}

export function buildTaskResult(params: BuildTaskResultParams): TaskResult {
  const { task, runResult, startedAt, completedAt, branch, worktreePath, prUrl } = params;
  const taskSuccess = runResult.success;

  if (!taskSuccess && !runResult.reason) {
    throw new Error('Task failed without reason');
  }

  const lastMessage = runResult.lastMessage === undefined
    ? undefined
    : sanitizeSensitiveText(runResult.lastMessage);

  return {
    task,
    success: taskSuccess,
    response: taskSuccess ? 'Task completed successfully' : runResult.reason!,
    executionLog: lastMessage ? [lastMessage] : [],
    failureStep: runResult.lastStep,
    failureLastMessage: lastMessage,
    failureRetryable: runResult.retryable,
    startedAt,
    completedAt,
    ...(branch ? { branch } : {}),
    ...(worktreePath ? { worktreePath } : {}),
    ...(prUrl ? { prUrl } : {}),
  };
}

export function buildBooleanTaskResult(params: BuildBooleanTaskResultParams): TaskResult {
  const {
    task,
    taskSuccess,
    startedAt,
    completedAt,
    successResponse,
    failureResponse,
    branch,
    worktreePath,
  } = params;

  return {
    task,
    success: taskSuccess,
    response: taskSuccess ? successResponse : failureResponse,
    executionLog: [],
    startedAt,
    completedAt,
    ...(branch ? { branch } : {}),
    ...(worktreePath ? { worktreePath } : {}),
  };
}

export function persistPrFailedTaskResult(
  taskRunner: TaskRunner,
  taskResult: TaskResult,
  prError: string,
  options?: PersistTaskResultOptions,
): void {
  taskRunner.prFailTask(taskResult, prError);
  if (options?.emitStatusLog !== false) {
    info(`Task "${sanitizeTerminalText(taskResult.task.name)}" completed (PR creation failed)`);
  }
}

export function persistTaskResult(
  taskRunner: TaskRunner,
  taskResult: TaskResult,
  options?: PersistTaskResultOptions,
): void {
  const emitStatusLog = options?.emitStatusLog !== false;
  if (taskResult.success) {
    taskRunner.completeTask(taskResult);
    if (emitStatusLog) {
      success(`Task "${sanitizeTerminalText(taskResult.task.name)}" completed`);
    }
    return;
  }

  taskRunner.failTask(taskResult);
  if (emitStatusLog) {
    error(`Task "${sanitizeTerminalText(taskResult.task.name)}" failed`);
  }
}

export function persistExceededTaskResult(
  taskRunner: TaskRunner,
  task: TaskInfo,
  exceeded: ExceededInfo,
  context?: { worktreePath?: string; branch?: string; completion?: GoalTaskResult },
  options?: PersistTaskResultOptions,
): void {
  taskRunner.exceedTask(task.name, {
    ...(task.executionId === undefined ? {} : { executionId: task.executionId }),
    currentStep: exceeded.currentStep,
    newMaxSteps: exceeded.newMaxSteps,
    currentIteration: exceeded.currentIteration,
    ...(exceeded.resumePoint ? { resumePoint: exceeded.resumePoint } : {}),
    ...(context?.worktreePath ? { worktreePath: context.worktreePath } : {}),
    ...(context?.branch ? { branch: context.branch } : {}),
    ...(context?.completion === undefined ? {} : { completion: context.completion }),
  });
  if (options?.emitStatusLog !== false) {
    info(`Task "${sanitizeTerminalText(task.name)}" exceeded iteration limit at step "${exceeded.currentStep}"`);
  }
}

export function persistTaskError(
  taskRunner: TaskRunner,
  task: TaskInfo,
  startedAt: string,
  completedAt: string,
  err: unknown,
  options?: PersistTaskErrorOptions,
): void {
  const emitStatusLog = options?.emitStatusLog !== false;
  const responsePrefix = options?.responsePrefix ?? '';
  taskRunner.failTask({
    task,
    success: false,
    response: `${responsePrefix}${getErrorMessage(err)}`,
    ...(err instanceof TaskStoppedError || err instanceof GoalAbortedError ? { failureRetryable: false } : {}),
    executionLog: [],
    startedAt,
    completedAt,
    ...(options?.completion === undefined ? {} : { completion: options.completion }),
    ...(task.data?.branch ? { branch: task.data.branch } : {}),
    ...(task.worktreePath ? { worktreePath: task.worktreePath } : {}),
  });

  if (emitStatusLog) {
    error(`Task "${sanitizeTerminalText(task.name)}" error: ${sanitizeTerminalText(getErrorMessage(err))}`);
  }
}
