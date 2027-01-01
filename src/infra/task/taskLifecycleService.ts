import { TaskRecordSchema, type TaskFileData, type TaskRecord, type TaskFailure } from './schema.js';
import type { TaskInfo, TaskResult, TaskState } from './types.js';
import { resolveTaskContent, toTaskInfo, toTaskState } from './mapper.js';
import { cleanupTaskSpecDirectory, prepareTaskSpecDirectory, type PreparedTaskSpecDirectory } from './enqueueService.js';
import { TaskStore, type LockedTaskStore } from './store.js';
import { goalPreparationHistory } from './goalPreparation.js';
import { firstLine, nowIso } from './naming.js';
import { slugify } from '../../shared/utils/slug.js';
import { isProcessAlive, isStaleRunningTask } from './process.js';
import { readRetryMetadataByRunSlug } from '../../core/workflow/run/retry-metadata.js';
import {
  buildClaimedTaskRecord,
  type ResolvedTaskRetryMetadata,
  buildTerminalTaskRecord,
  generateTaskName,
} from './taskRecordMutations.js';
import { findActiveTaskTargetConflict } from './activeTaskTarget.js';
import { TASK_RESTART_POINT_KEY } from './taskExecutionSchemas.js';
import { randomUUID } from 'node:crypto';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { parseGitHubPullRequestTarget } from '../github/pull-request-target.js';
import type { Goal } from '../goals/schema.js';
import type { MeasureSaveWrite } from '../daemon/lock.js';
import { GoalStore } from '../goals/store.js';
import { isGoalPaused } from '../goals/state.js';
import { withGoalExecutionLock, withGoalExecutionLockAsync } from '../goals/execution-lock.js';
import { reportDaemonError } from '../daemon/diagnostics.js';
import type { MergeMethod } from '../../core/models/config-types.js';
import type { PrExecutionContext } from '../../core/workflow/system/pr-execution-context.js';
import { getSelfTaskProcessIdentity, getTaskProcessIdentity } from './taskProcessIdentity.js';
import { assertTaskStopHandled } from './taskStop.js';
import { assertTaskExecutionCurrent, TaskExecutionSupersededError } from './taskExecutionOwnership.js';

export interface PrMergeTaskInput {
  prNumber: number; headBranch: string; baseBranch: string; headSha: string;
  prUrl?: string;
  headRepositoryUrl: string; headRepositoryPushUrls: readonly string[];
  until?: 'prepare' | 'merge';
  workflow: string; method: MergeMethod; worktreePath: string;
  threatCheckMaxDiffBytes: number;
  concurrency?: number;
}

export type NewTaskOptions = Omit<TaskFileData, 'task'> & {
  content_file?: string;
  task_dir?: string;
  worktree_path?: string;
  slug?: string;
  summary?: string;
  deduplicateActiveTargets?: boolean;
};

export class TaskClaimLockAcquisitionError extends Error {}

export type TaskClaimResult =
  | { kind: 'claimed'; task: TaskInfo }
  | { kind: 'failed'; task: TaskState }
  | { kind: 'declined' };

function formatGoalList(items: readonly string[]): string {
  return items.map((item) => `- ${item.replace(/\r?\n/g, '\n  ')}`).join('\n');
}

export class TaskLifecycleService {
  constructor(
    private readonly projectDir: string,
    private readonly tasksFile: string,
    private readonly store: TaskStore,
    private readonly onWarning?: (warning: string) => void,
    private readonly goalTasksOnly?: boolean,
    private readonly isWaitingForCi?: (task: TaskRecord) => boolean,
  ) {}

  startPrMergeTask(input: PrMergeTaskInput & { parentTaskName?: string }): TaskInfo {
    return this.createPrMergeTask(this.store, input, 'running');
  }

  enqueuePrMergeTask(input: PrMergeTaskInput & { goalId: string }, signal?: AbortSignal,
    measureWrite?: MeasureSaveWrite): Promise<TaskInfo> {
    return this.store.save(signal, (tasks) => {
      const goal = new GoalStore(this.projectDir).getSync(input.goalId);
      if (isGoalPaused(goal) || goal.executionStatus === 'aborted' || goal.status !== 'awaiting_merge'
        || goal.pullRequest?.number !== input.prNumber || input.prUrl === undefined
        || parseGitHubPullRequestTarget(goal.pullRequest.url).url !== parseGitHubPullRequestTarget(input.prUrl).url
        || goal.branch !== input.headBranch || goal.integrationBranch !== input.baseBranch) {
        throw new Error('Goal is no longer available for this PR merge task');
      }
      return this.createPrMergeTask(tasks, input, 'pending', goal, measureWrite);
    }, (attempt, apply) => withGoalExecutionLockAsync(this.projectDir, apply, {
      signal: attempt.signal, reportCommittedReleaseFailure: reportDaemonError,
    }));
  }

  private createPrMergeTask(
    store: LockedTaskStore, input: PrMergeTaskInput & { parentTaskName?: string; goalId?: string },
    status: 'pending' | 'running', goal?: Goal,
    measureWrite?: MeasureSaveWrite,
  ): TaskInfo {
    const content = [
      `Evaluate pull request #${input.prNumber} using this workflow. Review the cumulative PR diff and record the outcome on the PR.`,
      ...(goal === undefined ? [] : [
        `Goal: ${goal.objective}`,
        ...(goal.outOfScope.length === 0 ? [] : [
          `Out of scope:\n${formatGoalList(goal.outOfScope)}`,
        ]),
        `Compatibility:\n${formatGoalList([goal.compatibility ?? 'Unconfirmed'])}`,
        `Constraints:\n${formatGoalList(goal.constraints)}`,
        `Acceptance criteria:\n${formatGoalList(goal.acceptanceCriteria)}`,
      ]),
    ].join('\n\n');
    const ownerStartTime = getSelfTaskProcessIdentity()?.startTime ?? null;
    const state = store.update((current) => {
      const parent = input.parentTaskName === undefined ? undefined
        : current.tasks.find((task) => task.name === input.parentTaskName);
      if (input.parentTaskName !== undefined && (parent?.status !== 'running'
        || parent.owner_pid !== process.pid || parent.branch !== input.headBranch
        || parent.owner_start_time !== ownerStartTime
        || (parent.pr_number !== undefined && parent.pr_number !== input.prNumber)
        || parent.merge_task === true)) {
        throw new Error(`Linked merge parent task is no longer running on ${input.headBranch}`);
      }
      const slug = `merge-pr-${input.prNumber}`;
      // Preserve the verified link even if the previous preparation task is later deleted.
      const submission = goal?.completion?.goalSha;
      const inherited = goal !== undefined && submission !== undefined && input.headSha !== submission
        && goalPreparationHistory(goal, current.tasks).heads.has(input.headSha);
      const record = TaskRecordSchema.parse({
        name: generateTaskName(slug, current.tasks.map((task) => task.name)),
        slug, summary: `Merge PR #${input.prNumber}`, content,
        status, created_at: nowIso(), started_at: status === 'running' ? nowIso() : null, completed_at: null,
        owner_pid: status === 'running' ? process.pid : null,
        owner_start_time: status === 'running' ? ownerStartTime : null,
        ...(status === 'running' ? { execution_id: randomUUID() } : {}),
        ...(input.goalId === undefined ? {} : { goal_id: input.goalId }),
        worktree: true, worktree_path: input.worktreePath,
        source: 'pr_review', pr_number: input.prNumber, branch: input.headBranch,
        ...(input.prUrl === undefined ? {} : { pr_url: input.prUrl }),
        base_branch: input.baseBranch, workflow: input.workflow,
        merge_task: true, merge_method: input.method,
        merge_until: input.until,
        merge_threat_check_max_diff_bytes: input.threatCheckMaxDiffBytes,
        merge_concurrency: input.concurrency,
        merge_head_repository_url: input.headRepositoryUrl,
        merge_head_repository_push_urls: input.headRepositoryPushUrls,
        ...(inherited ? { merge_submission_sha: submission } : {}),
        merge_initial_head_sha: input.headSha,
        merge_clone_prepared: false,
        auto_pr: false, should_publish_branch_to_origin: false,
      });
      const conflict = findActiveTaskTargetConflict(
        current.tasks.filter((task) => task.name !== parent?.name), record,
      );
      if (conflict) throw conflict;
      return { tasks: [...current.tasks, record] };
    }, { measureWrite });
    return toTaskInfo(this.projectDir, this.tasksFile, state.tasks[state.tasks.length - 1]!);
  }

  clearCompletedPrMergeWorktree(taskName: string): void {
    this.store.update((current) => ({ tasks: current.tasks.map((task) =>
      task.name === taskName && task.merge_task === true && task.status === 'completed'
        ? { ...task, worktree_path: undefined } : task),
    }));
  }

  recordPrMergeClonePrepared(taskName: string, executionId?: string, initialHeadSha?: string): void {
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName);
      const task = current.tasks[index];
      assertTaskExecutionCurrent(task, executionId);
      if (task?.status !== 'running' || task.merge_task !== true) {
        throw new Error(`Running PR merge task not found: ${taskName}`);
      }
      const tasks = [...current.tasks];
      tasks[index] = { ...task, merge_clone_prepared: true,
        ...(task.goal_id !== undefined && initialHeadSha !== undefined && initialHeadSha !== task.merge_initial_head_sha
          ? { merge_clone_head_sha: initialHeadSha } : {}) };
      return { tasks };
    });
  }

  recordPrMergeKnownRemoteHead(taskName: string, headSha: string, executionId?: string): void {
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName);
      const task = current.tasks[index];
      assertTaskExecutionCurrent(task, executionId);
      if (task?.status !== 'running' || task.merge_task !== true) {
        throw new Error(`Running PR merge task not found: ${taskName}`);
      }
      const tasks = [...current.tasks];
      // A later push replaces the known remote head, but the synchronized heads remain part of the clone.
      const rememberHead = task.goal_id !== undefined && headSha !== (task.merge_clone_head_sha ?? task.merge_initial_head_sha)
        && !task.merge_retry_heads?.includes(headSha);
      tasks[index] = { ...task, merge_known_remote_head_sha: headSha,
        ...(rememberHead ? { merge_retry_heads: [...(task.merge_retry_heads ?? []), headSha] } : {}) };
      return { tasks };
    });
  }

  recordPrMergePushedHead(
    taskName: string, headSha: string, previousRemoteHeadSha: string,
    source: NonNullable<TaskFileData['merge_push_source']>,
    executionId?: string,
  ): void {
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName);
      const task = current.tasks[index];
      assertTaskExecutionCurrent(task, executionId);
      if ((task?.status !== 'running' && task?.status !== 'failed') || task.merge_task !== true) {
        throw new Error(`Active or failed PR merge task not found: ${taskName}`);
      }
      const tasks = [...current.tasks];
      tasks[index] = { ...task, merge_known_remote_head_sha: headSha, merge_pushed_head_sha: headSha,
        merge_push_base_head_sha: previousRemoteHeadSha, merge_push_source: source };
      return { tasks };
    });
  }

  recordCacciaPushedHead(taskName: string, headSha: string, context: PrExecutionContext): void {
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName);
      const task = current.tasks[index];
      if (task?.status !== 'running' || task.caccia_execution_source !== 'from_pr'
        || task.merge_task === true || task.pr_number !== context.prNumber
        || task.branch !== context.headBranch) {
        throw new Error(`Matching running from_pr task not found: ${taskName}`);
      }
      const tasks = [...current.tasks];
      tasks[index] = { ...task, caccia_pushed_head: {
        headSha, baseBranch: context.baseBranch, headRepositoryUrl: context.headRepositoryUrl,
        headRepositoryPushUrls: [...context.headRepositoryPushUrls],
      } };
      return { tasks };
    });
  }

  addTask(content: string, options?: NewTaskOptions): TaskInfo {
    return this.addTaskToStore(this.store, content, options);
  }

  addTaskForSave(content: string, options: NewTaskOptions, signal: AbortSignal | undefined): Promise<TaskInfo> {
    return this.store.save(signal, (tasks) => this.addTaskToStore(tasks, content, options));
  }

  private addTaskToStore(store: LockedTaskStore, content: string, options?: NewTaskOptions): TaskInfo {
    const { deduplicateActiveTargets, ...recordOptions } = options ?? {};
    const state = store.update((current) => {
      const slug = options?.slug ?? slugify(firstLine(content));
      const name = generateTaskName(slug, current.tasks.map((task) => task.name));
      const contentValue = options?.task_dir ? undefined : content;
      const record: TaskRecord = TaskRecordSchema.parse({
        name,
        slug,
        summary: options?.summary,
        status: 'pending',
        content: contentValue,
        created_at: nowIso(),
        started_at: null,
        completed_at: null,
        owner_pid: null,
        ...recordOptions,
      });
      if (deduplicateActiveTargets === true) {
        const conflict = findActiveTaskTargetConflict(current.tasks, record);
        if (conflict) {
          throw conflict;
        }
      }
      return { tasks: [...current.tasks, record] };
    });

    const created = state.tasks[state.tasks.length - 1];
    if (!created) {
      throw new Error('Failed to create task.');
    }
    return toTaskInfo(this.projectDir, this.tasksFile, created);
  }

  claimNextTasks(count: number, goalSetupFailure?: (task: TaskInfo) => string | undefined): TaskInfo[] {
    return this.claimPendingTasks(count, undefined, goalSetupFailure).claimed;
  }

  claimTask(taskName: string, workerName: string, resolveConcurrency?: () => number): TaskClaimResult {
    const result = this.claimPendingTasks(1, { taskName, workerName, resolveConcurrency });
    if (result.claimed[0] !== undefined) return { kind: 'claimed', task: result.claimed[0] };
    if (result.failed[0] !== undefined) return { kind: 'failed', task: result.failed[0] };
    return { kind: 'declined' };
  }

  failUnreadableGoalTask(taskName: string): TaskState | undefined {
    let failed = false;
    const saved = withGoalExecutionLock(this.projectDir, () => this.store.update((current) => {
      const tasks = current.tasks.map((task) => {
        if (task.name !== taskName || task.status !== 'pending' || task.deletion !== undefined || task.goal_id === undefined) return task;
        let goal: Goal;
        try { goal = new GoalStore(this.projectDir).getSync(task.goal_id); }
        catch (error) {
          this.onWarning?.(`Cannot read goal for task ${task.name}: ${sanitizeSensitiveText(getErrorMessage(error))}`);
          return task;
        }
        if (isGoalPaused(goal) || goal.executionStatus === 'aborted') return task;
        try { resolveTaskContent(this.projectDir, task); return task; }
        catch (error) { failed = true; return this.buildUnreadableGoalTask(task, error); }
      });
      return failed ? { tasks } : undefined;
    }));
    return failed ? toTaskState(this.tasksFile, saved.tasks.find((task) => task.name === taskName)!) : undefined;
  }

  private buildUnreadableGoalTask(task: TaskRecord, error: unknown, record = task): TaskRecord {
    const reason = sanitizeSensitiveText(getErrorMessage(error));
    return buildTerminalTaskRecord(record, {
      status: 'failed', started_at: record.started_at ?? nowIso(), completed_at: nowIso(), owner_pid: null,
      failure: { error: reason }, run_slug: `setup-${randomUUID()}`,
      completion: { success: false, interrupted: false, workflowResult: 'error', branch: task.branch,
        failureReason: reason, shaUnavailableReason: 'Workflow execution did not start' },
    }, this.readTerminalRetryMetadata(task));
  }

  setPendingWaitingReason(taskNames: readonly string[], reason: string | undefined): void {
    const selected = new Set(taskNames);
    this.store.update((current) => {
      let changed = false;
      const tasks = current.tasks.map((task) => {
        if (task.status !== 'pending' || task.deletion !== undefined || task.goal_id === undefined
          || !selected.has(task.name) || task.waiting_reason === reason) return task;
        changed = true;
        return { ...task, waiting_reason: reason };
      });
      return changed ? { tasks } : undefined;
    });
  }

  private claimPendingTasks(
    count: number,
    selection?: { taskName: string; workerName: string; resolveConcurrency?: () => number },
    goalSetupFailure?: (task: TaskInfo) => string | undefined,
  ): { claimed: TaskInfo[]; failed: TaskState[] } {
    if (count <= 0) {
      return { claimed: [], failed: [] };
    }

    const claimed: TaskInfo[] = [];
    const failed = new Set<string>();

    const saved = withGoalExecutionLock(this.projectDir, () => this.store.update((current) => {
      const concurrency = selection?.resolveConcurrency?.();
      if (concurrency !== undefined && current.tasks.filter((task) =>
        task.status === 'running' && (this.goalTasksOnly !== true || task.goal_id !== undefined)
        && !this.isWaitingForCi?.(task)).length >= concurrency) return undefined;
      let remaining = count;
      const goalStore = new GoalStore(this.projectDir);
      const blockedByGoal = new Map<string, boolean>();
      const tasks = current.tasks.map((task) => {
        if (remaining > 0 && task.status === 'pending' && task.deletion === undefined && task.remote_assignment === undefined
          && (selection === undefined || selection.taskName === task.name)
          && (this.goalTasksOnly !== true || task.goal_id !== undefined)) {
          if (task.goal_id !== undefined) {
            try {
              let blocked = blockedByGoal.get(task.goal_id);
              if (blocked === undefined) {
                const goal = goalStore.getSync(task.goal_id);
                blocked = isGoalPaused(goal) || goal.executionStatus === 'aborted';
                blockedByGoal.set(task.goal_id, blocked);
              }
              if (blocked) return task;
            } catch (error) {
              this.onWarning?.(`Cannot read goal for task ${task.name}: ${sanitizeSensitiveText(getErrorMessage(error))}`);
              return task;
            }
          }
          const next = { ...buildClaimedTaskRecord(task), worker_name: selection?.workerName, waiting_reason: undefined };
          let info: TaskInfo;
          try {
            info = toTaskInfo(this.projectDir, this.tasksFile, next);
          } catch (error) {
            if (task.goal_id === undefined) throw error;
            failed.add(task.name);
            return this.buildUnreadableGoalTask(task, error, next);
          }
          if (task.goal_id !== undefined && goalSetupFailure !== undefined) {
            const reason = goalSetupFailure(info);
            if (reason !== undefined) {
              this.onWarning?.(`Task ${task.name} cannot run: ${sanitizeSensitiveText(reason)}`);
              failed.add(task.name);
              return this.buildSetupFailedTaskRecord(task, next, reason);
            }
          }
          claimed.push(info);
          remaining--;
          return next;
        }
        return task;
      });
      return { tasks };
    }, {
      onAcquisitionError: (error) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOSPC') {
          throw new TaskClaimLockAcquisitionError(error.message, { cause: error });
        }
        throw error;
      },
    }));

    return { claimed, failed: saved.tasks.filter((task) => failed.has(task.name)).map((task) => toTaskState(this.tasksFile, task)) };
  }

  private buildSetupFailedTaskRecord(task: TaskRecord, next: TaskRecord, reason: string): TaskRecord {
    return buildTerminalTaskRecord(next, {
      status: 'failed', completed_at: nowIso(), owner_pid: null,
      failure: { error: reason },
      run_slug: `setup-${randomUUID()}`,
      completion: {
        success: false, interrupted: false, workflowResult: 'error',
        branch: task.branch, failureReason: reason,
        shaUnavailableReason: 'Workflow execution did not start',
      },
    }, this.readTerminalRetryMetadata(task));
  }

  invalidatePendingGoalTasks(goalId: string): void {
    withGoalExecutionLock(this.projectDir, () => this.store.update((current) => ({
      tasks: current.tasks.map((task) => {
        if (task.goal_id === goalId && task.status !== 'running' && task.remote_assignment !== undefined) {
          const released = { ...task, remote_assignment: { ...task.remote_assignment, retryReservation: false } };
          return task.status !== 'pending' ? released : buildTerminalTaskRecord(released, {
            status: 'failed', owner_pid: null, failure: { error: `Goal ${goalId} was aborted`, retryable: false },
          });
        }
        if (task.status !== 'pending' || task.goal_id !== goalId) return task;
        return buildTerminalTaskRecord(task, {
          status: 'failed', owner_pid: null,
          failure: { error: `Goal ${goalId} was aborted`, retryable: false },
        });
      }),
    })));
  }

  failInterruptedRunningTasks(goalId?: string, onRecovered?: (task: TaskState) => void): number {
    const snapshot = this.store.read();
    const candidates = new Map(snapshot.tasks
      .filter((task) => task.status === 'running'
        && (this.goalTasksOnly !== true || task.goal_id !== undefined)
        && (goalId === undefined || task.goal_id === goalId)
        && this.isRunningTaskStale(task))
      .map((task) => [task.name, task]));
    if (candidates.size === 0) return 0;

    const recovered: TaskRecord[] = [];
    this.store.update((current) => {
      const tasks = current.tasks.map((task) => {
        const candidate = candidates.get(task.name);
        if (candidate === undefined || task.status !== candidate.status
          || task.owner_pid !== candidate.owner_pid || task.owner_start_time !== candidate.owner_start_time) {
          return task;
        }
        const reason = 'Task was interrupted before this TAKT run started. Requeue it explicitly to run again.';
        let retryMetadata: ResolvedTaskRetryMetadata;
        try {
          retryMetadata = this.readTerminalRetryMetadata(task);
        } catch (error) {
          // 補助情報の読込失敗で回復を止めず、保存済みの再試行情報を保持する。
          retryMetadata = { preserveExisting: true };
          this.onWarning?.(sanitizeSensitiveText(`Cannot read retry metadata for interrupted task ${task.name}: ${getErrorMessage(error)}`));
        }
        const completed = buildTerminalTaskRecord(task, {
          status: 'failed',
          completed_at: nowIso(),
          owner_pid: null,
          failure: {
            error: reason,
          },
          ...(task.goal_id === undefined ? {} : {
            run_slug: task.run_slug ?? `setup-${randomUUID()}`,
            completion: {
              success: false, interrupted: true, workflowResult: 'error',
              branch: task.branch, failureReason: reason,
              shaUnavailableReason: 'Execution process stopped before saving its result',
            },
          }),
        }, retryMetadata);
        recovered.push(completed);
        return completed;
      });
      return recovered.length === 0 ? undefined : { tasks };
    });
    for (const task of recovered) onRecovered?.(toTaskState(this.tasksFile, task));
    return recovered.length;
  }

  private readTerminalRetryMetadata(task: TaskRecord): ResolvedTaskRetryMetadata {
    if (!task.run_slug) {
      return hasInheritedRetryCheckpoint(task) ? { preserveExisting: true } : {};
    }

    const retryMetadata = readRetryMetadataByRunSlug(
      task.merge_task === true ? this.projectDir : task.worktree_path ?? this.projectDir,
      task.run_slug,
      this.onWarning,
    );
    if (retryMetadata.preserveExisting) {
      return retryMetadata;
    }

    if (retryMetadata.resumePoint) {
      return retryMetadata;
    }

    if (retryMetadata.startStep) {
      return {
        startStep: retryMetadata.startStep,
        ...(retryMetadata.currentIteration !== undefined
          ? { currentIteration: retryMetadata.currentIteration }
          : {}),
      };
    }

    if (hasInheritedRetryCheckpoint(task)) {
      return { preserveExisting: true };
    }

    return {};
  }

  requestTaskStop(goalId: string | undefined, taskName: string, executionId: string): NonNullable<TaskRecord['stop_request']> {
    const state = this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName);
      const task = current.tasks[index];
      if (task === undefined) throw new Error(`Task name does not match a saved task: ${taskName}`);
      if (task.goal_id !== goalId) throw new Error('Task does not belong to this goal');
      if (task.execution_id !== executionId) throw new Error('Task executionId does not match the saved execution');
      if (task.status !== 'running') throw new Error(`Task is not running: ${task.status}`);
      if (task.remote_assignment !== undefined) {
        if (task.remote_assignment.executionId !== executionId || task.remote_assignment.leaseExpiresAt <= Date.now()) {
          throw new Error('Remote task execution has ended or its lease has expired');
        }
      } else if (task.owner_pid == null || !isProcessAlive(task.owner_pid)) {
        throw new Error('Task execution has ended: its owner is not alive');
      }
      if (task.remote_assignment === undefined && task.owner_start_time != null && task.owner_pid != null) {
        const ownerIdentity = getTaskProcessIdentity(task.owner_pid);
        if (ownerIdentity === undefined) {
          throw new Error('Cannot verify task execution owner: current owner start time is unavailable');
        }
        if (ownerIdentity.startTime !== task.owner_start_time) {
          throw new Error('Task execution has ended or its owner no longer matches');
        }
      }
      if (task.stop_request?.execution_id === executionId) return undefined;
      const tasks = [...current.tasks];
      tasks[index] = { ...task, stop_request: { execution_id: executionId, requested_at: nowIso() } };
      return { tasks };
    });
    return state.tasks.find((task) => task.name === taskName)!.stop_request!;
  }

  completeTask(result: TaskResult): string {
    if (!result.success) {
      throw new Error('Cannot complete a failed task. Use failTask() instead.');
    }

    this.store.update((current) => {
      const index = this.findActiveTaskIndex(current.tasks, result.task.name, result.task.executionId);
      if (index === -1) {
        throw new Error(`Task not found: ${result.task.name}`);
      }

      const target = current.tasks[index]!;
      assertTaskStopHandled(target, result.completion);
      const updated = buildTerminalTaskRecord(target, {
        status: 'completed',
        started_at: result.startedAt,
        completed_at: result.completedAt,
        owner_pid: null,
        failure: undefined,
        branch: result.branch ?? target.branch,
        worktree_path: result.worktreePath ?? target.worktree_path,
        pr_url: result.prUrl ?? target.pr_url,
        ...(result.completion === undefined ? {} : { completion: result.completion }),
      });
      const tasks = [...current.tasks];
      tasks[index] = updated;
      return { tasks };
    });
    return this.tasksFile;
  }

  failTask(result: TaskResult): string {
    const failure: TaskFailure = {
      step: result.failureStep,
      error: result.response,
      last_message: result.failureLastMessage ?? result.executionLog[result.executionLog.length - 1],
      retryable: result.failureRetryable,
    };

    this.store.update((current) => {
      const index = this.findActiveTaskIndex(current.tasks, result.task.name, result.task.executionId);
      if (index === -1) {
        throw new Error(`Task not found: ${result.task.name}`);
      }

      const target = current.tasks[index]!;
      assertTaskStopHandled(target, result.completion);
      const updated = buildTerminalTaskRecord(target, {
        status: 'failed',
        started_at: result.startedAt,
        completed_at: result.completedAt,
        owner_pid: null,
        failure,
        branch: result.branch ?? target.branch,
        worktree_path: result.worktreePath ?? target.worktree_path,
        ...(result.completion === undefined ? {} : { completion: result.completion }),
        ...(target.goal_id === undefined || result.completion === undefined ? {} : { run_slug: result.task.runSlug }),
      }, this.readTerminalRetryMetadata(target));
      const tasks = [...current.tasks];
      tasks[index] = updated;
      return { tasks };
    });
    return this.tasksFile;
  }

  forceFailRunningTask(taskName: string, failure: TaskFailure): string {
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName && task.status === 'running');
      if (index === -1) {
        throw new Error(`Running task not found for force-fail: ${taskName}`);
      }

      const target = current.tasks[index]!;
      const updated = buildTerminalTaskRecord(target, {
        status: 'failed',
        completed_at: nowIso(),
        owner_pid: null,
        failure,
      }, this.readTerminalRetryMetadata(target));
      const tasks = [...current.tasks];
      tasks[index] = updated;
      return { tasks };
    });

    return this.tasksFile;
  }

  completeReportCleanup(taskName: string, executionId: string, runSlugs: readonly string[]): void {
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName
        && task.status === 'running' && task.execution_id === executionId
        && task.remote_assignment === undefined);
      if (index === -1) throw new TaskExecutionSupersededError(executionId);
      if (runSlugs.length === 0) return undefined;
      const task = current.tasks[index]!;
      const cleaned = new Set(runSlugs);
      const remaining = task.report_cleanup_run_slugs?.filter((slug) => !cleaned.has(slug));
      const tasks = [...current.tasks];
      tasks[index] = { ...task, report_cleanup_run_slugs: remaining?.length ? remaining : undefined };
      return { tasks };
    });
  }

  assertCurrentTaskExecution(taskName: string, executionId: string): void {
    const task = this.store.read().tasks.find((candidate) => candidate.name === taskName);
    assertTaskExecutionCurrent(task, executionId);
    if (task?.remote_assignment !== undefined) throw new TaskExecutionSupersededError(executionId);
    if (task) assertTaskStopHandled(task);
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
    let found: TaskRecord | undefined;
    let preparedSpec: PreparedTaskSpecDirectory | undefined;
    try {
      this.store.update((current) => {
        const index = current.tasks.findIndex((task) => task.name === taskName && task.status === 'running');
        assertTaskExecutionCurrent(current.tasks[index], execution.executionId);
        if (index === -1) {
          throw new Error(`Running task not found for execution update: ${taskName}`);
        }

        const target = current.tasks[index]!;
        let summary = target.summary;
        if (target.task_dir === undefined && (target.merge_task === true
          || (execution.worktreePath !== undefined && target.worktree !== false))) {
          const content = resolveTaskContent(this.projectDir, target);
          preparedSpec = prepareTaskSpecDirectory(this.projectDir, content);
          summary ??= firstLine(content);
        }
        const updated: TaskRecord = {
          ...target,
          ...(preparedSpec === undefined ? {} : {
            content: undefined,
            content_file: undefined,
            task_dir: preparedSpec.taskDirRelative,
            summary,
          }),
          run_slug: execution.runSlug,
          worktree_path: execution.worktreePath ?? target.worktree_path,
          branch: execution.branch ?? target.branch,
        };

        found = updated;
        const tasks = [...current.tasks];
        tasks[index] = updated;
        return { tasks };
      });
    } catch (error) {
      if (preparedSpec !== undefined) cleanupTaskSpecDirectory(preparedSpec.taskDir);
      throw error;
    }

    return toTaskInfo(this.projectDir, this.tasksFile, found!);
  }

  prFailTask(result: TaskResult, prError: string): string {
    const failure: TaskFailure = {
      error: `PR creation failed: ${prError}`,
    };

    this.store.update((current) => {
      const index = this.findActiveTaskIndex(current.tasks, result.task.name, result.task.executionId);
      if (index === -1) {
        throw new Error(`Task not found: ${result.task.name}`);
      }

      const target = current.tasks[index]!;
      assertTaskStopHandled(target, result.completion);
      const updated = buildTerminalTaskRecord(target, {
        status: 'pr_failed',
        started_at: result.startedAt,
        completed_at: result.completedAt,
        owner_pid: null,
        failure,
        branch: result.branch ?? target.branch,
        worktree_path: result.worktreePath ?? target.worktree_path,
        pr_url: result.prUrl ?? target.pr_url,
        ...(result.completion === undefined ? {} : { completion: result.completion }),
      }, this.readTerminalRetryMetadata(target));
      const tasks = [...current.tasks];
      tasks[index] = updated;
      return { tasks };
    });
    return this.tasksFile;
  }

  completePublishedTask(taskName: string, prUrl: string | undefined): void {
    this.store.update((current) => {
      const index = current.tasks.findIndex((task) => task.name === taskName && task.status === 'pr_failed');
      if (index === -1) {
        throw new Error(`Publish-failed task not found: ${taskName}`);
      }

      const target = current.tasks[index]!;
      const tasks = [...current.tasks];
      tasks[index] = buildTerminalTaskRecord(target, {
        status: 'completed',
        failure: undefined,
        pr_url: prUrl ?? target.pr_url,
      });
      return { tasks };
    });
  }

  private findActiveTaskIndex(tasks: TaskRecord[], name: string, executionId: string | undefined): number {
    const index = tasks.findIndex((task) => task.name === name && (task.status === 'running' || task.status === 'pending'));
    assertTaskExecutionCurrent(tasks[index], executionId);
    return index;
  }

  private isRunningTaskStale(task: TaskRecord): boolean {
    if (task.remote_assignment !== undefined) return false;
    return isStaleRunningTask(task.owner_pid ?? undefined, task.owner_start_time ?? undefined);
  }
}

function hasInheritedRetryCheckpoint(task: TaskRecord): boolean {
  return task.resume_mode !== undefined
    && (
      task.start_step !== undefined
      || task.resume_point !== undefined
      || task[TASK_RESTART_POINT_KEY] !== undefined
    );
}
