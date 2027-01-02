/**
 * Task execution logic
 */

import type { TaskRunner, TaskInfo, TaskResult, WorktreeResult } from '../../../infra/task/index.js';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { GoalTaskResult } from '../../../infra/goals/schema.js';
import type { GitProvider } from '../../../infra/git/index.js';
import { getErrorMessage } from '../../../shared/utils/index.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import type {
  TaskExecutionOptions,
  ExecuteTaskOptions,
  WorkflowExecutionResult,
  TaskExecutionParallelOptions,
  TaskExecutionContextOverride,
  ExceededInfo,
  ResumeReportCleanup,
} from './types.js';
import { resolveTaskExecution, resolveTaskIssue, type ResolveTaskExecutionOptions } from './resolveTask.js';
import { buildTraceTaskMetadata } from './traceTaskMetadata.js';
import { beginRunSummary, prepareCompletedRunSummary, savePreparedRunSummary } from '../../../infra/pr-summary/service.js';
import { postExecutionFlow } from './postExecution.js';
import { GoalAbortMonitor, GoalAbortedError, GoalPausedError } from './goalAbortMonitor.js';
import { TaskStoppedError } from '../../../infra/task/taskStop.js';
import { TaskExecutionSupersededError } from '../../../infra/task/taskExecutionOwnership.js';
import {
  buildBooleanTaskResult,
  buildTaskResult,
  persistExceededTaskResult,
  persistTaskError,
  persistPrFailedTaskResult,
  persistTaskResult,
} from './taskResultHandler.js';
import { runWorkflowExecution } from './workflowExecutionApi.js';
import { resolveTaskSpecForExecution } from './taskSpecContext.js';
import { withTaskRuntimeAssignment } from '../../../infra/config/runtime-provider/invocation.js';
import {
  createLoopAnalysisPublicationCoordinator,
  settleLoopAnalysisPublication,
  type LoopAnalysisPublicationCoordinator,
} from './loopAnalysisPublication.js';

export type { TaskExecutionOptions, ExecuteTaskOptions };

export interface TaskCompletionResult {
  completion?: GoalTaskResult;
  runSlug?: string;
  success: boolean;
  failureReason?: string;
  prFailed?: boolean;
  postExecutionFailureReason?: string;
  taskResult?: TaskResult;
}

export async function executeTaskWithResult(options: ExecuteTaskOptions): Promise<WorkflowExecutionResult> {
  return runWorkflowExecution(options);
}

/**
 * Execute a single task with workflow.
 */
export async function executeTask(options: ExecuteTaskOptions): Promise<boolean> {
  const result = await executeTaskWithResult(options);
  return result.success;
}

/**
 * Execute a task: resolve clone → run workflow → auto-commit+push → remove clone → record completion.
 *
 * Shared by watch/list/retry flows to avoid duplicated
 * resolve → execute → autoCommit → complete logic.
 *
 * @returns true if the task succeeded
 */
export async function executeAndCompleteTask(
  task: TaskInfo,
  taskRunner: TaskRunner,
  cwd: string,
  taskExecutionOptions?: TaskExecutionOptions,
  parallelOptions?: TaskExecutionParallelOptions,
): Promise<boolean> {
  const result = await executeTaskAndCompleteWithDetails(
    task,
    taskRunner,
    cwd,
    executeTaskWithResult,
    taskExecutionOptions,
    parallelOptions,
  );
  return result.success;
}

export async function executeTaskAndCompleteWithResult(
  task: TaskInfo,
  taskRunner: TaskRunner,
  cwd: string,
  taskExecutor: (options: ExecuteTaskOptions) => Promise<WorkflowExecutionResult>,
  taskExecutionOptions?: TaskExecutionOptions,
  parallelOptions?: TaskExecutionParallelOptions,
  taskContext?: TaskExecutionContextOverride,
): Promise<boolean> {
  const result = await executeTaskAndCompleteWithDetails(
    task,
    taskRunner,
    cwd,
    taskExecutor,
    taskExecutionOptions,
    parallelOptions,
    taskContext,
  );
  return result.success;
}

export async function executeTaskAndCompleteWithDetails(
  task: TaskInfo,
  taskRunner: TaskRunner,
  cwd: string,
  taskExecutor: (options: ExecuteTaskOptions) => Promise<WorkflowExecutionResult>,
  taskExecutionOptions?: TaskExecutionOptions,
  parallelOptions?: TaskExecutionParallelOptions,
  taskContext?: TaskExecutionContextOverride,
  gitProvider?: GitProvider,
): Promise<TaskCompletionResult> {
  return withTaskRuntimeAssignment(task.data?.runtime_assignment, () => executeTaskAndCompleteWithDetailsInScope(
    task, taskRunner, cwd, taskExecutor, taskExecutionOptions, parallelOptions, taskContext, gitProvider,
  ));
}

async function executeTaskAndCompleteWithDetailsInScope(
  task: TaskInfo,
  taskRunner: TaskRunner,
  cwd: string,
  taskExecutor: (options: ExecuteTaskOptions) => Promise<WorkflowExecutionResult>,
  taskExecutionOptions?: TaskExecutionOptions,
  parallelOptions?: TaskExecutionParallelOptions,
  taskContext?: TaskExecutionContextOverride,
  gitProvider?: GitProvider,
): Promise<TaskCompletionResult> {
  if (task.data?.merge_task === true) {
    const { executePersistedPrMergeTask } = await import('../../merge/index.js');
    try {
      const result = await executePersistedPrMergeTask(task, taskRunner, cwd, parallelOptions?.abortSignal, {
        outputMode: parallelOptions?.outputMode,
        taskPrefix: parallelOptions?.taskPrefix,
        taskColorIndex: parallelOptions?.taskColorIndex,
        taskDisplayLabel: parallelOptions?.taskDisplayLabel,
      }, parallelOptions?.ciSlot);
      return { success: result.success,
        ...(result.completion === undefined ? {} : {
          completion: result.completion, runSlug: result.runSlug, failureReason: result.completion.failureReason,
        }) };
    } catch (error) {
      if (error instanceof TaskExecutionSupersededError) throw error;
      const saved = taskRunner.listTaskStateItems().find((item) => item.name === task.name);
      return { success: false, failureReason: getErrorMessage(error),
        ...(saved?.completion === undefined ? {} : { completion: saved.completion, runSlug: saved.runSlug }) };
    }
  }
  const startedAt = new Date().toISOString();
  let taskForPersistence = task;
  const taskAbortController = new AbortController();
  const externalAbortSignal = parallelOptions?.abortSignal;
  const goalId = task.data?.goal_id;
  const taskAbortSignal = externalAbortSignal || goalId !== undefined || task.executionId !== undefined
    ? taskAbortController.signal : undefined;
  let goalAbortMonitor: GoalAbortMonitor | undefined;
  let workflowStarted = false;
  let loopAnalysisPublication: LoopAnalysisPublicationCoordinator | undefined;
  let executionCwd: string | undefined;
  let executionBranch: string | undefined;
  let workflowResult: GoalTaskResult['workflowResult'] = 'error';
  let interrupted = false;
  let taskStopError: TaskStoppedError | undefined;
  let runSlug: string | undefined;
  const snapshot = (success: boolean, failureReason?: string): GoalTaskResult | undefined => {
    if (task.data?.goal_id === undefined) {
      return taskStopError !== undefined
        ? { success, interrupted, workflowResult, failureReason }
        : undefined;
    }
    const completion: GoalTaskResult = {
      success,
      interrupted, workflowResult,
      failureReason,
      ...(executionBranch === undefined ? {} : { branch: executionBranch }),
    };
    if (executionCwd !== undefined && workflowResult !== 'error') {
      completion.branch = executionBranch;
      try {
        completion.branch ??= execFileSync('git', ['branch', '--show-current'], { cwd: executionCwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        completion.sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: executionCwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      } catch (error) {
        completion.shaUnavailableReason = sanitizeSensitiveText(getErrorMessage(error));
      }
    } else {
      completion.shaUnavailableReason = 'Workflow execution did not start';
    }
    return completion;
  };

  const onExternalAbort = (): void => {
    taskAbortController.abort(externalAbortSignal?.reason);
  };

  if (externalAbortSignal) {
    if (externalAbortSignal.aborted) {
      onExternalAbort();
    } else {
      externalAbortSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    if (task.data?.goal_id !== undefined) {
      runSlug = `setup-${randomUUID()}`;
      taskForPersistence = { ...taskForPersistence, runSlug };
      taskForPersistence = taskRunner.updateRunningTaskExecution(task.name, { runSlug, executionId: task.executionId });
    }
    if (goalId !== undefined || taskForPersistence.executionId !== undefined) {
      if (taskForPersistence.executionId === undefined) throw new Error(`Goal task is missing executionId: ${task.name}`);
      goalAbortMonitor = new GoalAbortMonitor(cwd, goalId, taskAbortController, {
        taskName: task.name, executionId: taskForPersistence.executionId,
      });
      taskAbortSignal?.throwIfAborted();
    }
    const emitStatusLog = parallelOptions?.outputMode !== 'silent';
    const {
      execCwd,
      workflowIdentifier,
      isWorktree,
      taskSpec: resolvedTaskSpec,
      reportDirName,
      branch,
      worktreePath,
      baseBranch,
      startStep,
      retryNote,
      resumePoint,
      restartPoint,
      resumeSource,
      sourceResumePoint,
      autoPr,
      draftPr,
      managedPr,
      shouldPublishBranchToOrigin,
      issueNumber,
      maxStepsOverride,
      initialIterationOverride,
      prNumber,
      prContext,
    } = await resolveTaskExecution(task, cwd, taskAbortSignal, {
      ...buildResolveTaskExecutionOptions(parallelOptions, taskContext),
      ...(goalId === undefined ? {} : { onCloneCreated: (clone: WorktreeResult) => {
        taskForPersistence = taskRunner.updateRunningTaskExecution(task.name, {
          runSlug: runSlug!, worktreePath: clone.path, branch: clone.branch, executionId: task.executionId,
        });
      } }),
    });
    executionCwd = execCwd;
    executionBranch = branch;
    goalAbortMonitor?.check();
    if (isManagedTaskInterruption(taskAbortController.signal.reason)) throw taskAbortController.signal.reason;

    runSlug = reportDirName;
    if (task.data?.goal_id !== undefined) taskForPersistence = { ...taskForPersistence, runSlug };
    const executionTask = taskRunner.updateRunningTaskExecution(task.name, {
      executionId: task.executionId,
      runSlug: reportDirName,
      ...(worktreePath ? { worktreePath } : {}),
      ...(branch ? { branch } : {}),
    });
    taskForPersistence = executionTask;
    let resumeReportCleanup: ResumeReportCleanup | undefined;
    if (executionTask.reportCleanupRunSlugs !== undefined && executionTask.reportCleanupRunSlugs.length > 0) {
      const executionId = executionTask.executionId;
      if (executionId === undefined) throw new Error('Report cleanup requires a task executionId');
      resumeReportCleanup = {
        runSlugs: executionTask.reportCleanupRunSlugs,
        complete(cleaned) {
          goalAbortMonitor?.check();
          taskAbortSignal?.throwIfAborted();
          taskRunner.completeReportCleanup(task.name, executionId, cleaned);
        },
      };
    }
    const executionId = executionTask.executionId;
    const assertExecutionCurrent = executionId === undefined
      ? undefined
      : () => taskRunner.assertCurrentTaskExecution(task.name, executionId);
    let taskSpec = resolvedTaskSpec;
    if (taskSpec === undefined && isWorktree) {
      if (executionTask.taskDir === undefined) {
        throw new Error(`Clone task is missing task_dir: ${task.name}`);
      }
      taskSpec = resolveTaskSpecForExecution(cwd, execCwd, executionTask.taskDir, reportDirName);
    }

    const projectRootCwd = cwd;
    loopAnalysisPublication = autoPr && branch
      ? createLoopAnalysisPublicationCoordinator(branch)
      : undefined;
    const summaryBase = prContext === undefined
      ? await beginRunSummary(projectRootCwd, execCwd, taskAbortSignal) : undefined;
    workflowStarted = true;
    let taskRunResult = await taskExecutor({
      task: taskSpec?.taskPrompt ?? task.content,
      ...(taskSpec === undefined ? {} : { taskSpec }),
      cwd: execCwd,
      workflowIdentifier,
      projectCwd: projectRootCwd,
      ...(task.data?.goal_id === undefined ? {} : { goalId: task.data.goal_id }),
      agentOverrides: taskExecutionOptions,
      startStep,
      retryNote,
      resumePoint,
      restartPoint,
      resumeSource,
      sourceResumePoint,
      reportDirName,
      ...(resumeReportCleanup === undefined ? {} : { resumeReportCleanup }),
      ...(assertExecutionCurrent === undefined ? {} : { assertExecutionCurrent }),
      abortSignal: taskAbortSignal,
      handleSigint: externalAbortSignal === undefined,
      taskPrefix: parallelOptions?.taskPrefix,
      taskColorIndex: parallelOptions?.taskColorIndex,
      taskDisplayLabel: parallelOptions?.taskDisplayLabel,
      outputMode: parallelOptions?.outputMode,
      maxStepsOverride,
      initialIterationOverride,
      currentTaskIssueNumber: issueNumber,
      traceTaskMetadata: buildTraceTaskMetadata({
        task,
        taskContent: taskSpec?.taskPrompt ?? task.content,
        branch,
        baseBranch,
        worktreePath,
        issueNumber,
        prNumber,
      }),
      ...(prContext ? { prContext } : {}),
      cacciaExecutionSource: task.data?.caccia_execution_source,
      cacciaPushedHead: task.data?.caccia_pushed_head,
      ...(task.data?.caccia_execution_source === 'from_pr' ? { prMergePushRecorder: {
        record: (headSha, _previousRemoteHeadSha, context) =>
          taskRunner.recordCacciaPushedHead(task.name, headSha, context),
      } } : {}),
      ...(loopAnalysisPublication === undefined
        ? {}
        : { loopAnalysisPublication }),
    });
    goalAbortMonitor?.check();
    if (isManagedTaskInterruption(taskAbortController.signal.reason)) {
      if (taskAbortController.signal.reason instanceof TaskStoppedError) taskStopError = taskAbortController.signal.reason;
      taskRunResult = { ...taskRunResult, success: false, interrupted: true, reason: taskAbortController.signal.reason.message,
        exceeded: false, retryable: taskAbortController.signal.reason instanceof GoalPausedError };
    }
    interrupted = taskRunResult.interrupted === true;
    workflowResult = taskRunResult.setupFailed === true ? 'error'
      : taskRunResult.exceeded ? 'exceeded' : taskRunResult.success ? 'completed' : 'aborted';

    if (taskRunResult.exceeded && taskRunResult.exceededInfo) {
      const failureReason = buildExceededFailureReason(taskRunResult.exceededInfo);
      const completion = snapshot(false, failureReason);
      persistExceededTaskResult(taskRunner, executionTask, taskRunResult.exceededInfo, {
        worktreePath,
        branch,
        ...(completion === undefined ? {} : { completion }),
      }, {
        emitStatusLog,
      });
      return {
        success: false,
        failureReason,
        ...(completion === undefined ? {} : { completion, runSlug }),
      };
    }

    const taskSuccess = taskRunResult.success;
    const completedAt = new Date().toISOString();

    let prUrl: string | undefined;
    let prFailedError: string | undefined;
    let postExecutionTaskError: string | undefined;
    if (taskSuccess && isWorktree) {
      const issues = gitProvider === undefined
        ? resolveTaskIssue(issueNumber, projectRootCwd)
        : resolveTaskIssue(issueNumber, projectRootCwd, gitProvider);
      const postResult = await postExecutionFlow({
        workflowHasCaccia: taskRunResult.workflowHasCaccia,
        goalId: task.data?.goal_id,
        execCwd,
        projectCwd: projectRootCwd,
        task: task.name,
        parentTaskName: task.name,
        branch,
        baseBranch,
        shouldCreatePr: autoPr,
        managedPr,
        shouldPublishBranchToOrigin,
        ...(prContext === undefined ? {} : { prContext }),
        draftPr,
        workflowIdentifier,
        abortSignal: taskAbortSignal,
        issues,
        orderContent: taskSpec?.orderContent,
        ...(taskRunResult.runDirectory === undefined ? {} : {
          summaryRun: { task: taskSpec?.orderContent ?? task.content, runDirectory: taskRunResult.runDirectory,
            reportDirectory: taskRunResult.reportDirectory },
        }),
        outputMode: parallelOptions?.outputMode,
        taskPrefix: parallelOptions?.taskPrefix,
        taskColorIndex: parallelOptions?.taskColorIndex,
        taskDisplayLabel: parallelOptions?.taskDisplayLabel,
        ...(gitProvider === undefined ? {} : { gitProvider }),
      });
      prUrl = postResult.prUrl;
      if (postResult.prFailed) {
        prFailedError = postResult.prError;
      }
      if (postResult.taskFailed) {
        postExecutionTaskError = postResult.taskError;
      }
    }

    goalAbortMonitor?.check();

    let summary: Awaited<ReturnType<typeof prepareCompletedRunSummary>>;
    if (taskSuccess && !taskAbortSignal?.aborted
      && prUrl === undefined && prFailedError === undefined && postExecutionTaskError === undefined
      && summaryBase !== undefined && taskRunResult.runDirectory !== undefined && runSlug !== undefined) {
      summary = await prepareCompletedRunSummary({ cwd: projectRootCwd, executionDirectory: execCwd, base: summaryBase, runId: runSlug,
        task: taskSpec?.orderContent ?? task.content, runDirectory: taskRunResult.runDirectory,
        reportDirectory: taskRunResult.reportDirectory, signal: taskAbortSignal });
      goalAbortMonitor?.check();
    }
    if (taskSuccess && isManagedTaskInterruption(taskAbortController.signal.reason)) throw taskAbortController.signal.reason;

    if (postExecutionTaskError !== undefined) {
      const taskResult = buildBooleanTaskResult({
        task: executionTask,
        taskSuccess: false,
        startedAt,
        completedAt,
        successResponse: 'Task completed successfully',
        failureResponse: postExecutionTaskError,
        worktreePath,
        branch,
      });
      const completion = snapshot(false, taskResult.response);
      if (completion !== undefined) taskResult.completion = completion;
      persistTaskResult(taskRunner, taskResult, { emitStatusLog });
      return {
        success: false,
        failureReason: taskResult.response,
        taskResult,
        ...(completion === undefined ? {} : { completion, runSlug }),
      };
    }

    const taskResult = buildTaskResult({
      task: executionTask,
      runResult: taskRunResult,
      startedAt,
      completedAt,
      branch,
      worktreePath,
      prUrl,
    });

    if (prFailedError !== undefined) {
      const completion = snapshot(false, prFailedError);
      if (completion !== undefined) taskResult.completion = completion;
      persistPrFailedTaskResult(taskRunner, taskResult, prFailedError, { emitStatusLog });
      return {
        success: true,
        prFailed: true,
        postExecutionFailureReason: prFailedError,
        taskResult,
        ...(completion === undefined ? {} : { completion, runSlug }),
      };
    }

    const completion = snapshot(taskRunResult.success, taskRunResult.success ? undefined : taskResult.response);
    if (completion !== undefined) taskResult.completion = completion;
    persistTaskResult(taskRunner, taskResult, { emitStatusLog });
    if (summary !== undefined) await savePreparedRunSummary(summary);
    return {
      success: taskRunResult.success,
      ...(taskRunResult.success ? {} : { failureReason: taskResult.response }),
      taskResult,
      ...(completion === undefined ? {} : { completion, runSlug }),
    };
  } catch (err) {
    if (err instanceof TaskExecutionSupersededError) throw err;
    const error = err instanceof TaskStoppedError ? err
      : isManagedTaskInterruption(taskAbortController.signal.reason) ? taskAbortController.signal.reason : err;
    const completedAt = new Date().toISOString();
    const saveFailure = (failure: unknown): TaskCompletionResult => {
      if (failure instanceof GoalPausedError && !workflowStarted) {
        // 準備中の識別子を再試行元の run として保存しない。
        taskForPersistence = { ...taskForPersistence, runSlug: undefined };
      }
      if (failure instanceof TaskStoppedError) taskStopError = failure;
      if (isManagedTaskInterruption(failure)) {
        interrupted = true;
        if (workflowStarted) workflowResult = 'aborted';
      }
      interrupted ||= taskAbortSignal?.aborted === true;
      const failureReason = getErrorMessage(failure);
      const completion = snapshot(false, failureReason);
      persistTaskError(taskRunner, taskForPersistence, startedAt, completedAt, failure, {
        emitStatusLog: parallelOptions?.outputMode !== 'silent',
        ...(completion === undefined ? {} : { completion }),
      });
      return { success: false, failureReason,
        ...(completion === undefined ? {} : { completion, runSlug }) };
    };
    try {
      return saveFailure(error);
    } catch (terminalError) {
      if (!(terminalError instanceof TaskStoppedError)) throw terminalError;
      return saveFailure(terminalError);
    }
  } finally {
    goalAbortMonitor?.stop();
    settleLoopAnalysisPublication(loopAnalysisPublication);
    if (externalAbortSignal) {
      externalAbortSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

function isManagedTaskInterruption(error: unknown): error is GoalAbortedError | GoalPausedError | TaskStoppedError {
  return error instanceof GoalAbortedError || error instanceof GoalPausedError || error instanceof TaskStoppedError;
}

function buildExceededFailureReason(exceeded: ExceededInfo): string {
  return `Task exceeded iteration limit at step "${exceeded.currentStep}"`;
}

function buildResolveTaskExecutionOptions(
  parallelOptions: TaskExecutionParallelOptions | undefined,
  taskContext: TaskExecutionContextOverride | undefined,
): ResolveTaskExecutionOptions {
  return {
    ...(parallelOptions?.outputMode !== undefined ? { outputMode: parallelOptions.outputMode } : {}),
    ...(taskContext !== undefined ? { taskContext } : {}),
  };
}
