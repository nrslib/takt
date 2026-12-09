import * as fs from 'node:fs';
import * as path from 'node:path';
import { TaskFileSchema, type TaskFileData, type TaskRecord } from './schema.js';
import { TASK_RESTART_POINT_KEY } from './taskExecutionSchemas.js';
import { buildTaskInstruction } from './instruction.js';
import { firstLine } from './naming.js';
import type { TaskInfo, TaskListItem, TaskState } from './types.js';

function toDisplayPath(projectDir: string, targetPath: string): string {
  const relativePath = path.relative(projectDir, targetPath);
  if (!relativePath || relativePath.startsWith('..')) {
    return targetPath;
  }
  return relativePath;
}

export function resolveTaskContent(projectDir: string, task: TaskRecord): string {
  if (task.content) {
    return task.content;
  }
  if (task.task_dir) {
    const taskDirPath = path.join(projectDir, task.task_dir);
    const orderFilePath = path.join(taskDirPath, 'order.md');
    if (!fs.existsSync(orderFilePath)) {
      throw new Error(`Task spec file is missing: ${orderFilePath}`);
    }
    return buildTaskInstruction(
      toDisplayPath(projectDir, taskDirPath),
      toDisplayPath(projectDir, orderFilePath),
    );
  }
  if (!task.content_file) {
    throw new Error(`Task content is missing: ${task.name}`);
  }

  const contentPath = path.isAbsolute(task.content_file)
    ? task.content_file
    : path.join(projectDir, task.content_file);
  return fs.readFileSync(contentPath, 'utf-8');
}

function buildTaskFileData(task: TaskRecord, content: string): TaskFileData {
  return TaskFileSchema.parse({
    task: content,
    ...(task.goal_id === undefined ? {} : { goal_id: task.goal_id }),
    ...(task.goal_purpose === undefined ? {} : { goal_purpose: task.goal_purpose }),
    ...(task.goal_work_key === undefined ? {} : { goal_work_key: task.goal_work_key }),
    worktree: task.worktree,
    branch: task.branch,
    base_branch: task.base_branch,
    workflow: task.workflow,
    ...(task.runtime_assignment === undefined ? {} : { runtime_assignment: task.runtime_assignment }),
    issue: task.issue,
    start_step: task.start_step,
    ...(task.goal_id !== undefined && task.retry_note === undefined ? {} : { retry_note: task.retry_note }),
    auto_pr: task.auto_pr,
    draft_pr: task.draft_pr,
    managed_pr: task.managed_pr,
    should_publish_branch_to_origin: task.should_publish_branch_to_origin,
    exceeded_max_steps: task.exceeded_max_steps,
    exceeded_current_iteration: task.exceeded_current_iteration,
    resume_point: task.resume_point,
    source_resume_point: task.source_resume_point,
    [TASK_RESTART_POINT_KEY]: task[TASK_RESTART_POINT_KEY],
    source: task.source,
    pr_number: task.pr_number,
    context_pr_number: task.context_pr_number,
    caccia_execution_source: task.caccia_execution_source,
    caccia_pushed_head: task.caccia_pushed_head,
    merge_task: task.merge_task,
    merge_until: task.merge_until,
    merge_method: task.merge_method,
    merge_concurrency: task.merge_concurrency,
    merge_threat_check_max_diff_bytes: task.merge_threat_check_max_diff_bytes,
    merge_head_repository_url: task.merge_head_repository_url,
    merge_head_repository_push_urls: task.merge_head_repository_push_urls,
    merge_initial_head_sha: task.merge_initial_head_sha,
    merge_clone_prepared: task.merge_clone_prepared,
    merge_known_remote_head_sha: task.merge_known_remote_head_sha,
    merge_pushed_head_sha: task.merge_pushed_head_sha,
    merge_push_base_head_sha: task.merge_push_base_head_sha,
    merge_push_source: task.merge_push_source,
  });
}

export function toTaskData(projectDir: string, task: TaskRecord): TaskFileData {
  return buildTaskFileData(task, resolveTaskContent(projectDir, task));
}

export function toTaskInfo(projectDir: string, tasksFile: string, task: TaskRecord): TaskInfo {
  const content = resolveTaskContent(projectDir, task);
  return {
    workerName: task.worker_name,
    waitingReason: task.waiting_reason,
    filePath: tasksFile,
    name: task.name,
    slug: task.slug,
    runSlug: task.run_slug,
    reportCleanupRunSlugs: task.remote_assignment === undefined ? task.report_cleanup_run_slugs : undefined,
    executionId: task.execution_id,
    sourceRunSlug: task.source_run_slug,
    resumeMode: task.resume_mode,
    summary: task.summary,
    content,
    taskDir: task.task_dir,
    createdAt: task.created_at,
    status: task.status,
    worktreePath: task.worktree_path,
    ...(task.pr_url === undefined ? {} : { prUrl: task.pr_url }),
    data: buildTaskFileData(task, content),
  };
}

export function toPendingTaskItem(projectDir: string, tasksFile: string, task: TaskRecord): TaskListItem {
  return {
    kind: 'pending',
    ...toBaseTaskListItem(projectDir, tasksFile, task),
  };
}

export function toFailedTaskItem(projectDir: string, tasksFile: string, task: TaskRecord): TaskListItem {
  return {
    kind: 'failed',
    ...toBaseTaskListItem(projectDir, tasksFile, task),
    failure: task.failure,
  };
}

export function toPrFailedTaskItem(projectDir: string, tasksFile: string, task: TaskRecord): TaskListItem {
  return {
    kind: 'pr_failed',
    ...toBaseTaskListItem(projectDir, tasksFile, task),
    failure: task.failure,
  };
}

export function toExceededTaskItem(projectDir: string, tasksFile: string, task: TaskRecord): TaskListItem {
  return {
    kind: 'exceeded',
    ...toBaseTaskListItem(projectDir, tasksFile, task),
    exceededMaxSteps: task.exceeded_max_steps,
    exceededCurrentIteration: task.exceeded_current_iteration,
  };
}

function toRunningTaskItem(projectDir: string, tasksFile: string, task: TaskRecord): TaskListItem {
  return {
    kind: 'running',
    ...toBaseTaskListItem(projectDir, tasksFile, task),
  };
}

function toCompletedTaskItem(projectDir: string, tasksFile: string, task: TaskRecord): TaskListItem {
  return {
    kind: 'completed',
    ...toBaseTaskListItem(projectDir, tasksFile, task),
  };
}

function toBaseTaskListItem(projectDir: string, tasksFile: string, task: TaskRecord): Omit<TaskListItem, 'kind' | 'failure' | 'exceededMaxSteps' | 'exceededCurrentIteration'> {
  return {
    remoteAssignment: task.remote_assignment,
    executionId: task.execution_id,
    goalId: task.goal_id,
    name: task.name,
    createdAt: task.created_at,
    filePath: tasksFile,
    content: firstLine(resolveTaskContent(projectDir, task)),
    summary: task.summary,
    taskDir: task.task_dir,
    runSlug: task.run_slug,
    sourceRunSlug: task.source_run_slug,
    branch: task.branch,
    worktreePath: task.worktree_path,
    prUrl: task.pr_url,
    startedAt: task.started_at ?? undefined,
    completedAt: task.completed_at ?? undefined,
    ownerPid: task.owner_pid ?? undefined,
    ownerStartTime: task.owner_start_time ?? undefined,
    data: toTaskData(projectDir, task),
    issueNumber: task.issue,
    source: task.source,
    prNumber: task.pr_number,
  };
}

export function toTaskListItem(projectDir: string, tasksFile: string, task: TaskRecord): TaskListItem {
  switch (task.status) {
    case 'pending':
      return toPendingTaskItem(projectDir, tasksFile, task);
    case 'running':
      return toRunningTaskItem(projectDir, tasksFile, task);
    case 'completed':
      return toCompletedTaskItem(projectDir, tasksFile, task);
    case 'failed':
      return toFailedTaskItem(projectDir, tasksFile, task);
    case 'exceeded':
      return toExceededTaskItem(projectDir, tasksFile, task);
    case 'pr_failed':
      return toPrFailedTaskItem(projectDir, tasksFile, task);
  }
}

export function toTaskState(tasksFile: string, task: TaskRecord): TaskState {
  return {
    remoteArtifacts: task.remote_artifacts,
    remoteAssignment: task.remote_assignment,
    workerName: task.worker_name,
    waitingReason: task.waiting_reason,
    executionId: task.execution_id,
    ...(task.goal_id === undefined ? {} : { goalId: task.goal_id }),
    ...(task.goal_purpose === undefined ? {} : { goalPurpose: task.goal_purpose }),
    ...(task.goal_work_key === undefined ? {} : { goalWorkKey: task.goal_work_key }),
    ...(task.completion === undefined ? {} : { completion: task.completion }),
    kind: task.status,
    status: task.status,
    name: task.name,
    createdAt: task.created_at,
    filePath: tasksFile,
    ...(task.summary === undefined && task.content === undefined
      ? {}
      : { summary: task.summary ?? firstLine(task.content!) }),
    taskDir: task.task_dir,
    runSlug: task.run_slug,
    sourceRunSlug: task.source_run_slug,
    resumeMode: task.resume_mode,
    branch: task.branch,
    worktree: task.worktree,
    worktreePath: task.worktree_path,
    ...(task.merge_task === undefined ? {} : { mergeTask: task.merge_task }),
    workflow: task.workflow,
    ...(task.runtime_assignment === undefined ? {} : { runtimeAssignment: task.runtime_assignment }),
    prUrl: task.pr_url,
    failure: task.failure,
    startedAt: task.started_at ?? undefined,
    completedAt: task.completed_at ?? undefined,
    ownerPid: task.owner_pid ?? undefined,
    ownerStartTime: task.owner_start_time ?? undefined,
    issueNumber: task.issue,
    exceededMaxSteps: task.exceeded_max_steps,
    exceededCurrentIteration: task.exceeded_current_iteration,
    source: task.source,
    prNumber: task.pr_number,
  };
}
