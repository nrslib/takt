/**
 * Worker pool task execution strategy.
 *
 * Runs tasks using a fixed-size worker pool. Each worker picks up the next
 * available task as soon as it finishes the current one, maximizing slot
 * utilization. Works for both sequential (concurrency=1) and parallel
 * (concurrency>1) execution through the same code path.
 *
 * Polls for newly added tasks at a configurable interval so that tasks
 * added to .takt/tasks.yaml during execution are picked up without waiting
 * for an active task to complete.
 */

import type { AutoRequeueResult, AutoRequeueSkipReason, TaskRunner, TaskInfo, TaskListItem } from '../../../infra/task/index.js';
import { ActiveTaskTargetConflictError } from '../../../infra/task/activeTaskTarget.js';
import { info, warn, blankLine } from '../../../shared/ui/index.js';
import { TaskPrefixWriter } from '../../../shared/ui/TaskPrefixWriter.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { sanitizeTerminalText } from '../../../shared/utils/text.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import { executeRunTaskAndComplete, executeRunTaskAndCompleteWithDetails } from './runTaskExecution.js';
import { ShutdownManager } from './shutdownManager.js';
import { forceExitAfterOpenCodeCleanup } from './forceShutdown.js';
import { isInputWaiting } from './inputWait.js';
import type { TaskExecutionOptions } from './types.js';
import { CLAIM_RETRY_INTERVAL_MS, claimTasksWithGoalCompletions, TaskClaimLockUnavailableError } from './claimTasks.js';
import { checkQueuedTaskProviders, checkPendingTaskProviders } from './providerPreflight.js';

const log = createLogger('worker-pool');

export interface WorkerPoolResult {
  success: number;
  fail: number;
  executedTaskNames: string[];
}

interface RunWorkerOptions {
  ignoreIterationLimit?: boolean;
  autoRequeueMaxAttempts?: number;
}

export interface WorkerPoolShutdownSignals {
  readonly schedulingSignal: AbortSignal;
  readonly taskAbortSignal: AbortSignal;
  readonly onTasksClaimed?: () => void;
}

type RaceResult =
  | { type: 'completion'; promise: Promise<boolean>; result: boolean }
  | { type: 'poll' };

interface PollTimer {
  promise: Promise<RaceResult>;
  cancel: () => void;
}

function createPollTimer(intervalMs: number, signal: AbortSignal): PollTimer {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const promise = new Promise<RaceResult>((resolve) => {
    if (signal.aborted) {
      resolve({ type: 'poll' });
      return;
    }

    onAbort = () => {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      resolve({ type: 'poll' });
    };

    timeoutId = setTimeout(() => {
      signal.removeEventListener('abort', onAbort!);
      onAbort = undefined;
      resolve({ type: 'poll' });
    }, intervalMs);

    signal.addEventListener('abort', onAbort, { once: true });
  });

  return {
    promise,
    cancel: () => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = undefined;
      }
    },
  };
}

/**
 * Run tasks using a worker pool with the given concurrency.
 *
 * Algorithm:
 * 1. Separate scheduling shutdown from task interruption
 * 2. Maintain a queue of pending tasks and a set of active promises
 * 3. Fill available slots from the queue
 * 4. Wait for any active task to complete OR a poll timer to fire (Promise.race)
 * 5. On task completion: record result
 * 6. On poll tick or completion: claim new tasks and fill freed slots
 * 7. Run drains the queue; watch stays resident until interrupted
 */
export async function runWithWorkerPool(
  taskRunner: TaskRunner,
  initialTasks: TaskInfo[],
  concurrency: number,
  cwd: string,
  taskExecutionOptions: TaskExecutionOptions | undefined,
  runOptions: RunWorkerOptions | undefined,
  pollIntervalMs: number,
  mode: 'run' | 'watch' = 'run',
  shutdownSignals?: WorkerPoolShutdownSignals,
): Promise<WorkerPoolResult> {
  const schedulingController = shutdownSignals === undefined ? new AbortController() : undefined;
  const taskAbortController = shutdownSignals === undefined ? new AbortController() : undefined;
  const schedulingSignal = shutdownSignals?.schedulingSignal ?? schedulingController!.signal;
  const taskAbortSignal = shutdownSignals?.taskAbortSignal ?? taskAbortController!.signal;
  const notificationSignal = AbortSignal.any([schedulingSignal, taskAbortSignal]);
  const shutdownManager = shutdownSignals === undefined ? new ShutdownManager({
    callbacks: {
      onGraceful: () => {
        schedulingController!.abort();
        if (mode === 'run') taskAbortController!.abort();
      },
      onForceKill: () => { void forceExitAfterOpenCodeCleanup(); },
    },
  }) : undefined;
  shutdownManager?.install();
  const selfSigintOnce = process.env.TAKT_E2E_SELF_SIGINT_ONCE === '1';
  const selfSigintTwice = process.env.TAKT_E2E_SELF_SIGINT_TWICE === '1';
  let selfSigintInjected = false;

  let successCount = 0;
  let failCount = 0;
  const executedTaskNames: string[] = [];

  const queue = [...initialTasks];
  const active = new Map<Promise<boolean>, TaskInfo>();
  const pendingNotifications = new Set<Promise<void>>();
  const colorCounter = { value: 0 };
  let preparationFailure: { error: unknown } | undefined;
  let claimRetryAt: number | undefined;

  const reportPreparationFailure = (error: unknown): void => {
    preparationFailure = { error };
    const detail = sanitizeSensitiveText(getErrorMessage(error));
    warn(`Cannot prepare pending tasks: ${detail}`);
    log.error('Task preparation failed', { error: detail });
  };

  const claimPreparedTasks = async (): Promise<void> => {
    if (schedulingSignal.aborted || preparationFailure !== undefined
      || (claimRetryAt !== undefined && Date.now() < claimRetryAt)) return;
    try {
      const { attempted, setupFailedTaskNames } = await claimAvailableTasks(taskRunner, queue, active.size, concurrency, schedulingSignal,
        cwd, taskExecutionOptions);
      if (mode === 'run') {
        for (const taskName of setupFailedTaskNames) {
          failCount++;
          executedTaskNames.push(taskName);
        }
      }
      if (claimRetryAt !== undefined) {
        if (attempted) {
          claimRetryAt = undefined;
          info('Task claiming resumed after disk space became available.');
          log.info('Task claiming resumed after ENOSPC');
        } else {
          claimRetryAt = Date.now() + CLAIM_RETRY_INTERVAL_MS;
        }
      }
    } catch (error) {
      if (schedulingSignal.aborted && error === schedulingSignal.reason) return;
      if (error instanceof TaskClaimLockUnavailableError) {
        if (claimRetryAt === undefined) {
          warn('Cannot claim pending tasks because the disk is full. Waiting to retry.');
          log.warn('Task claim lock creation failed with ENOSPC; waiting to retry', { error: sanitizeSensitiveText(getErrorMessage(error)) });
        }
        claimRetryAt = Date.now() + CLAIM_RETRY_INTERVAL_MS;
      } else {
        reportPreparationFailure(error);
      }
    }
  };

  try {
    if (mode === 'watch') {
      const maxAttempts = runOptions?.autoRequeueMaxAttempts ?? 0;
      const failedTasks = maxAttempts > 0 ? taskRunner.listFailedTasks() : [];
      for (const task of failedTasks) {
        if (!taskRunner.isAutoRequeueEligible(task.name, maxAttempts)) continue;
        await checkRequeueProviders(cwd, task, taskExecutionOptions, schedulingSignal);
      }
      requeueExistingFailedTasks(taskRunner, maxAttempts, schedulingSignal, failedTasks);
      await claimPreparedTasks();
    } else if (initialTasks.length === 0) {
      await claimPreparedTasks();
    }
    while (mode === 'watch' || queue.length > 0 || active.size > 0 || claimRetryAt !== undefined) {
      if (!schedulingSignal.aborted && preparationFailure === undefined) {
        if (queue.length > 0) shutdownSignals?.onTasksClaimed?.();
        fillSlots(queue, active, pendingNotifications, concurrency, taskRunner, cwd, taskExecutionOptions, runOptions,
          schedulingSignal, taskAbortSignal, notificationSignal, colorCounter);
        if ((selfSigintOnce || selfSigintTwice) && !selfSigintInjected && active.size > 0) {
          selfSigintInjected = true;
          process.emit('SIGINT');
          if (selfSigintTwice) {
            // E2E deterministic path: force-exit shortly after graceful SIGINT.
            // Avoids intermittent hangs caused by listener ordering/races.
            setTimeout(() => { void forceExitAfterOpenCodeCleanup(); }, 25);
          }
        }
      }

      if (active.size === 0
        && (schedulingSignal.aborted || preparationFailure !== undefined
          || (mode === 'run' && claimRetryAt === undefined && queue.length === 0))) {
        break;
      }

      const completionPromises: Promise<RaceResult>[] = [...active.keys()].map((p) =>
        p.then(
          (result): RaceResult => ({ type: 'completion', promise: p, result }),
          (): RaceResult => ({ type: 'completion', promise: p, result: false }),
        ),
      );
      let settled: RaceResult;
      if (schedulingSignal.aborted || preparationFailure !== undefined) {
        // Graceful shutdown: stop scheduling new work but wait for in-flight tasks to settle.
        settled = await Promise.race(completionPromises);
      } else {
        const waitMs = claimRetryAt === undefined ? pollIntervalMs : Math.max(0, claimRetryAt - Date.now());
        const pollTimer = createPollTimer(waitMs, schedulingSignal);
        try {
          settled = await Promise.race([...completionPromises, pollTimer.promise]);
        } finally {
          pollTimer.cancel();
        }
      }

      if (settled.type === 'completion') {
        const task = active.get(settled.promise);
        active.delete(settled.promise);

        if (task) {
          const maxAttempts = runOptions?.autoRequeueMaxAttempts ?? 0;
          if (!settled.result && !schedulingSignal.aborted && preparationFailure === undefined
            && maxAttempts > 0 && taskRunner.isAutoRequeueEligible(task.name, maxAttempts)) {
            try {
              const failedState = taskRunner.listTaskStateItems()
                .find((candidate) => candidate.name === task.name && candidate.kind === 'failed');
              const failedTask: TaskInfo = failedState === undefined ? task : {
                ...task,
                status: 'failed',
                worktreePath: failedState.worktreePath ?? task.worktreePath,
                data: task.data === null ? null : {
                  ...task.data,
                  worktree: failedState.worktree ?? task.data.worktree,
                  workflow: failedState.workflow ?? task.data.workflow,
                },
              };
              await checkRequeueProviders(cwd, failedTask, taskExecutionOptions, schedulingSignal);
            } catch (error) {
              reportPreparationFailure(error);
            }
          }
          const failed = !settled.result
            && (schedulingSignal.aborted || preparationFailure !== undefined
              || !tryAutoRequeueFailedTask(taskRunner, task, runOptions));
          if (mode === 'run') {
            executedTaskNames.push(task.name);
            if (settled.result) successCount++;
            else if (failed) failCount++;
          }
        }
      }

      await claimPreparedTasks();
    }
  } finally {
    // The caller owns the project lock until every task has finished saving.
    await Promise.allSettled([...active.keys()]);
    // The CLI exits after this command returns. Finish sending saved notifications without occupying task slots.
    await Promise.allSettled([...pendingNotifications]);
    shutdownManager?.cleanup();
  }

  if (preparationFailure !== undefined) throw preparationFailure.error;
  return { success: successCount, fail: failCount, executedTaskNames };
}

async function checkRequeueProviders(
  cwd: string,
  task: TaskInfo | TaskListItem,
  options: TaskExecutionOptions | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  try {
    await checkQueuedTaskProviders(cwd, task, options ?? {}, undefined, signal);
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) throw error;
  }
}

async function claimAvailableTasks(
  taskRunner: TaskRunner,
  queue: TaskInfo[],
  activeCount: number,
  concurrency: number,
  signal: AbortSignal,
  cwd: string,
  overrides: TaskExecutionOptions | undefined,
): Promise<{ attempted: boolean; setupFailedTaskNames: string[] }> {
  if (signal.aborted || isInputWaiting()) return { attempted: false, setupFailedTaskNames: [] };
  const freeSlots = concurrency - activeCount - queue.length;
  if (freeSlots <= 0) return { attempted: false, setupFailedTaskNames: [] };
  await checkPendingTaskProviders(taskRunner, cwd, overrides ?? {}, undefined, [], signal);
  if (signal.aborted || isInputWaiting()) return { attempted: false, setupFailedTaskNames: [] };
  const { tasks: newTasks, setupFailedTaskNames } = claimTasksWithGoalCompletions(
    taskRunner, freeSlots, cwd, signal,
  );
  log.trace('poll_tick', { active: activeCount, queued: queue.length, freeSlots });
  if (newTasks.length > 0) {
    log.debug('poll_new_tasks', { count: newTasks.length });
    queue.push(...newTasks);
  } else {
    log.trace('no_new_tasks');
  }
  return { attempted: true, setupFailedTaskNames };
}

export function requeueExistingFailedTasks(
  taskRunner: TaskRunner,
  maxAttempts: number | undefined,
  signal?: AbortSignal,
  failedTasks?: readonly Pick<TaskInfo, 'name'>[],
): number {
  if (maxAttempts === undefined || maxAttempts <= 0 || signal?.aborted) return 0;
  let requeuedCount = 0;
  for (const task of failedTasks ?? taskRunner.listFailedTasks()) {
    if (signal?.aborted) break;
    if (attemptAutoRequeueTask(taskRunner, task.name, maxAttempts)) requeuedCount++;
  }
  return requeuedCount;
}

export function attemptAutoRequeueTask(
  taskRunner: TaskRunner,
  taskName: string,
  maxAttempts: number,
): boolean {
  if (maxAttempts <= 0) {
    return false;
  }
  let result: AutoRequeueResult;
  try {
    result = taskRunner.autoRequeueFailedTask(taskName, { maxAttempts });
  } catch (error) {
    if (error instanceof ActiveTaskTargetConflictError) return false;
    throw error;
  }
  const displayName = sanitizeTerminalText(taskName);
  if (result.requeued) {
    info(`Task "${displayName}" auto-requeued (${result.attempt}/${result.maxAttempts})`);
    return true;
  }
  info(
    `Task "${displayName}" was not auto-requeued: ${formatAutoRequeueSkipReason(result.reason)} `
    + `(${result.attempt}/${result.maxAttempts})`,
  );
  return false;
}

function tryAutoRequeueFailedTask(
  taskRunner: TaskRunner,
  task: TaskInfo,
  runOptions: RunWorkerOptions | undefined,
): boolean {
  const maxAttempts = runOptions?.autoRequeueMaxAttempts;
  if (maxAttempts === undefined) {
    return false;
  }
  return attemptAutoRequeueTask(taskRunner, task.name, maxAttempts);
}

function formatAutoRequeueSkipReason(reason: AutoRequeueSkipReason): string {
  switch (reason) {
    case 'goal_owned':
      return 'goal tasks are managed by the manager';
    case 'disabled':
      return 'auto requeue is disabled';
    case 'task_not_failed':
      return 'task is not failed';
    case 'max_attempts_reached':
      return 'max attempts reached';
    case 'failure_not_retryable':
      return 'failure is not retryable';
    case 'missing_failed_step':
      return 'failed step is missing';
    case 'missing_failure_detail':
      return 'failure detail is missing';
  }
}

function fillSlots(
  queue: TaskInfo[],
  active: Map<Promise<boolean>, TaskInfo>,
  pendingNotifications: Set<Promise<void>>,
  concurrency: number,
  taskRunner: TaskRunner,
  cwd: string,
  taskExecutionOptions: TaskExecutionOptions | undefined,
  runOptions: RunWorkerOptions | undefined,
  schedulingSignal: AbortSignal,
  taskAbortSignal: AbortSignal,
  notificationSignal: AbortSignal,
  colorCounter: { value: number },
): void {
  while (!schedulingSignal.aborted && active.size < concurrency && queue.length > 0) {
    const task = queue.shift()!;
    const isParallel = concurrency > 1;
    const colorIndex = colorCounter.value++;
    const issueNumber = task.data?.issue;
    const taskPrefix = issueNumber === undefined ? task.name : `#${issueNumber}`;
    const taskDisplayLabel = issueNumber === undefined ? undefined : taskPrefix;
    const displayName = sanitizeTerminalText(task.name);

    if (isParallel) {
      const writer = new TaskPrefixWriter({
        taskName: task.name,
        colorIndex,
        issue: issueNumber,
        displayLabel: taskDisplayLabel,
      });
      writer.writeLine(`=== Task: ${displayName} ===`);
    } else {
      blankLine();
      info(`=== Task: ${displayName} ===`);
    }

    const executionOptions = {
      abortSignal: taskAbortSignal,
      taskPrefix: isParallel ? taskPrefix : undefined,
      taskColorIndex: isParallel ? colorIndex : undefined,
      taskDisplayLabel: isParallel ? taskDisplayLabel : undefined,
    };
    const context = runOptions?.ignoreIterationLimit === true ? { ignoreIterationLimit: true } : undefined;
    const goalId = task.data?.goal_id;
    const promise = goalId === undefined
      ? executeRunTaskAndComplete(task, taskRunner, cwd, taskExecutionOptions, executionOptions, context)
      : executeRunTaskAndCompleteWithDetails(task, taskRunner, cwd, taskExecutionOptions, executionOptions, context)
        .then(async (result) => {
          if (result.completion === undefined || result.runSlug === undefined) {
            log.error('Goal task completion is missing its saved result or run identifier', { goalId, task: task.name });
            return result.success;
          }
          const { publishGoalTaskCompletion } = await import('../../manager/notifications.js');
          const notification = publishGoalTaskCompletion(cwd, taskRunner, task, goalId, result.runSlug, result.completion, notificationSignal);
          if (notification !== undefined) {
            pendingNotifications.add(notification);
            const settled = () => pendingNotifications.delete(notification);
            void notification.then(settled, settled);
          }
          return result.success;
        });
    active.set(promise, task);
  }
}
