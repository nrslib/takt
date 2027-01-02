import type { TaskFileData, TaskFailure, TaskRecord } from './schema.js';
import type { TaskInfo, TaskResult, TaskListItem, TaskState } from './types.js';
import type { TaskStatus } from './schema.js';
import { TaskStore } from './store.js';
import { TaskLifecycleService, type NewTaskOptions, type PrMergeTaskInput, type TaskClaimResult } from './taskLifecycleService.js';
import { TaskQueryService, type PreparedPrHead } from './taskQueryService.js';
import { TaskDeletionService, type TaskDeletionCleanup } from './taskDeletionService.js';
import { TaskExceedService, type ExceedTaskOptions, type RequeueExceededTaskOptions } from './taskExceedService.js';
import type { RunResumeSource } from '../../core/workflow/run/run-meta.js';
import {
  TaskRetryService,
  type AutoRequeueResult,
  type TaskRetryOptions,
} from './taskRetryService.js';
import type { PrExecutionContext } from '../../core/workflow/system/pr-execution-context.js';
import type { FileLockAcquisitionErrorHandler } from '../fs/file-lock.js';
import type { MeasureSaveWrite } from '../daemon/lock.js';

export type { TaskInfo, TaskResult, TaskListItem, TaskState };

export interface TaskRunnerOptions {
  onWarning?: (warning: string) => void;
  goalTasksOnly?: boolean;
  isWaitingForCi?: (task: TaskRecord) => boolean;
  onAcquisitionError?: FileLockAcquisitionErrorHandler;
}

export class TaskRunner {
  private readonly store: TaskStore;
  private readonly tasksFile: string;
  private readonly lifecycle: TaskLifecycleService;
  private readonly query: TaskQueryService;
  private readonly deletion: TaskDeletionService;
  private readonly exceed: TaskExceedService;
  private readonly retry: TaskRetryService;

  constructor(
    private readonly projectDir: string,
    options?: TaskRunnerOptions,
  ) {
    this.store = new TaskStore(projectDir, options?.onAcquisitionError);
    this.tasksFile = this.store.getTasksFilePath();
    this.lifecycle = new TaskLifecycleService(projectDir, this.tasksFile, this.store, options?.onWarning, options?.goalTasksOnly, options?.isWaitingForCi);
    this.query = new TaskQueryService(projectDir, this.tasksFile, this.store);
    this.deletion = new TaskDeletionService(this.store);
    this.exceed = new TaskExceedService(this.store);
    this.retry = new TaskRetryService(projectDir, this.tasksFile, this.store);
  }

  ensureDirs(): void {
    this.store.ensureDirs();
  }

  claimTask(taskName: string, workerName: string, resolveConcurrency?: () => number): TaskClaimResult {
    return this.lifecycle.claimTask(taskName, workerName, resolveConcurrency);
  }

  failUnreadableGoalTask(taskName: string): TaskState | undefined {
    return this.lifecycle.failUnreadableGoalTask(taskName);
  }

  setPendingWaitingReason(taskNames: readonly string[], reason: string | undefined): void {
    this.lifecycle.setPendingWaitingReason(taskNames, reason);
  }

  getTasksFilePath(): string {
    return this.tasksFile;
  }

  addTask(content: string, options?: NewTaskOptions): TaskInfo {
    return this.lifecycle.addTask(content, options);
  }

  addTaskForSave(content: string, options: NewTaskOptions, signal: AbortSignal | undefined): Promise<TaskInfo> {
    return this.lifecycle.addTaskForSave(content, options, signal);
  }

  startPrMergeTask(input: PrMergeTaskInput & { parentTaskName?: string }): TaskInfo {
    return this.lifecycle.startPrMergeTask(input);
  }

  enqueuePrMergeTask(input: PrMergeTaskInput & { goalId: string }, signal?: AbortSignal,
    measureWrite?: MeasureSaveWrite): Promise<TaskInfo> {
    return this.lifecycle.enqueuePrMergeTask(input, signal, measureWrite);
  }

  async cleanupCompletedPrMergeWorktree(taskName: string, worktreePath: string, cleanup: () => Promise<boolean>): Promise<void> {
    const target = this.listTaskStateItems().find((task) => task.name === taskName);
    if (target?.worktreePath !== worktreePath || !target.mergeTask || target.status !== 'completed') return;
    await this.deletion.cleanupCompletedPrClone(target, cleanup);
  }

  recordPrMergeClonePrepared(taskName: string, executionId?: string, initialHeadSha?: string): void {
    this.lifecycle.recordPrMergeClonePrepared(taskName, executionId, initialHeadSha);
  }

  recordPrMergeKnownRemoteHead(taskName: string, headSha: string, executionId?: string): void {
    this.lifecycle.recordPrMergeKnownRemoteHead(taskName, headSha, executionId);
  }

  recordPrMergePushedHead(
    taskName: string, headSha: string, previousRemoteHeadSha: string,
    source: NonNullable<TaskFileData['merge_push_source']>,
    executionId?: string,
  ): void {
    this.lifecycle.recordPrMergePushedHead(taskName, headSha, previousRemoteHeadSha, source, executionId);
  }

  recordCacciaPushedHead(taskName: string, headSha: string, context: PrExecutionContext): void {
    this.lifecycle.recordCacciaPushedHead(taskName, headSha, context);
  }

  listTasks(): TaskInfo[] {
    return this.query.listTasks();
  }

  listTasksForProviderPreflight(): TaskInfo[] {
    return this.query.listTasksForProviderPreflight();
  }

  claimNextTasks(count: number, goalSetupFailure?: (task: TaskInfo) => string | undefined): TaskInfo[] {
    return this.lifecycle.claimNextTasks(count, goalSetupFailure);
  }

  failInterruptedRunningTasks(goalId?: string, onRecovered?: (task: TaskState) => void): number {
    return this.lifecycle.failInterruptedRunningTasks(goalId, onRecovered);
  }

  invalidatePendingGoalTasks(goalId: string): void {
    this.lifecycle.invalidatePendingGoalTasks(goalId);
  }

  completeTask(result: TaskResult): string {
    return this.lifecycle.completeTask(result);
  }

  requestTaskStop(goalId: string | undefined, taskName: string, executionId: string) {
    return this.lifecycle.requestTaskStop(goalId, taskName, executionId);
  }

  failTask(result: TaskResult): string {
    return this.lifecycle.failTask(result);
  }

  forceFailRunningTask(taskName: string, failure: TaskFailure): string {
    return this.lifecycle.forceFailRunningTask(taskName, failure);
  }

  completeReportCleanup(taskName: string, executionId: string, runSlugs: readonly string[]): void {
    this.lifecycle.completeReportCleanup(taskName, executionId, runSlugs);
  }

  assertCurrentTaskExecution(taskName: string, executionId: string): void {
    this.lifecycle.assertCurrentTaskExecution(taskName, executionId);
  }

  updateRunningTaskExecution(
    taskName: string,
    execution: {
      executionId?: string;
      runSlug: string;
      worktreePath?: string;
      branch?: string;
    },
  ): TaskInfo {
    return this.lifecycle.updateRunningTaskExecution(taskName, execution);
  }

  prFailTask(result: TaskResult, prError: string): string {
    return this.lifecycle.prFailTask(result, prError);
  }

  completePublishedTask(taskName: string, prUrl: string | undefined): void {
    this.lifecycle.completePublishedTask(taskName, prUrl);
  }

  listPendingTaskItems(): TaskListItem[] {
    return this.query.listPendingTaskItems();
  }

  listAllTaskItems(): TaskListItem[] {
    return this.query.listAllTaskItems();
  }

  listTaskStateItems(): TaskState[] {
    return this.query.listTaskStateItems();
  }

  readTaskSnapshotForSave(signal: AbortSignal | undefined, includeOrders: boolean) {
    return this.query.readTaskSnapshotForSave(signal, includeOrders);
  }

  hasPreparedPrHead(target: PreparedPrHead): boolean {
    return this.query.hasPreparedPrHead(target);
  }

  listFailedTasks(): TaskListItem[] {
    return this.query.listFailedTasks();
  }

  listExceededTasks(): TaskListItem[] {
    return this.query.listExceededTasks();
  }

  requeueFailedTask(taskRef: string, startStep?: string, retryNote?: string): string {
    return this.retry.requeueFailedTask(taskRef, startStep, retryNote);
  }

  autoRequeueFailedTask(taskRef: string, options: { maxAttempts: number }): AutoRequeueResult {
    return this.retry.autoRequeueFailedTask(taskRef, options);
  }

  isAutoRequeueEligible(taskRef: string, maxAttempts: number): boolean {
    return this.retry.isAutoRequeueEligible(taskRef, maxAttempts);
  }

  requeueTask(
    taskRef: string,
    allowedStatuses: readonly TaskStatus[],
    options: TaskRetryOptions = {},
  ): string {
    return this.retry.requeueTask(taskRef, allowedStatuses, options);
  }

  startReExecution(
    taskRef: string,
    allowedStatuses: readonly TaskStatus[],
    resumeMode: RunResumeSource['resumeMode'],
    options: TaskRetryOptions = {},
  ): TaskInfo {
    return this.retry.startReExecution(taskRef, allowedStatuses, resumeMode, options);
  }

  deleteTask(
    name: string,
    kind: 'pending' | 'failed' | 'completed' | 'exceeded' | 'pr_failed',
    cleanup?: TaskDeletionCleanup,
  ): void {
    this.deletion.deleteTaskByNameAndStatus(name, kind, cleanup);
  }

  deleteTaskWithCleanup(
    name: string,
    kind: 'pending' | 'failed' | 'completed' | 'exceeded' | 'pr_failed',
    cleanup: () => boolean,
  ): boolean {
    return this.deletion.deleteTaskWithCleanup(name, kind, cleanup);
  }

  deleteFinishedGoalTasks(goalId: string, measureWrite?: MeasureSaveWrite): void {
    this.deletion.deleteFinishedGoalTasks(goalId, measureWrite);
  }

  exceedTask(taskName: string, options: ExceedTaskOptions): void {
    this.exceed.exceedTask(taskName, options);
  }

  requeueExceededTask(taskName: string, options?: RequeueExceededTaskOptions): void {
    this.exceed.requeueExceededTask(taskName, options);
  }
}
