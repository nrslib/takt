import { z } from 'zod/v4';
import { GoalCompletionSchema, GoalTaskResultSchema } from '../goals/schema.js';
import { isValidReportDirName, isValidTaskDir } from '../../shared/utils/taskPaths.js';
import { TaskExecutionConfigObjectSchema } from './taskExecutionSchemas.js';
import { buildTaskSchema, serializeTaskConfig } from './taskConfigSerialization.js';
import { RUN_RESUME_MODES } from '../../core/workflow/run/run-meta.js';
import { boundPersistedFailureText } from '../../shared/utils/persistedFailureText.js';
import { RemoteAssignmentSchema } from '../../core/worker-pool/remoteProtocol.js';
import { RemoteArtifactsSchema } from '../../core/worker-pool/remoteExecutionProtocol.js';

export const TaskStatusSchema = z.enum(['pending', 'running', 'completed', 'failed', 'exceeded', 'pr_failed']);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskFailureSchema = z.object({
  step: z.string().optional(),
  // Bounded (not rejected) so an oversized upstream error normalizes instead of
  // breaking existing tasks.yaml records on read. See issue #1273.
  error: z.string().min(1).transform(boundPersistedFailureText),
  last_message: z.string().optional(),
  retryable: z.boolean().optional(),
}).strict();
export type TaskFailure = z.infer<typeof TaskFailureSchema>;

export const TaskRecordSchema = buildTaskSchema(
  TaskExecutionConfigObjectSchema.extend({
    name: z.string().min(1),
    status: TaskStatusSchema,
    deletion: z.object({
      remote_ack: z.boolean().optional(),
      id: z.string().uuid(),
      owner_pid: z.number().int().positive(),
      owner_start_time: z.string().min(1).optional(),
    }).optional(),
    slug: z.string().optional(),
    run_slug: z.string().min(1).optional(),
    report_cleanup_run_slugs: z.array(z.string().refine(isValidReportDirName)).optional(),
    execution_id: z.string().min(1).optional(),
    worker_name: z.string().min(1).optional(),
    remote_assignment: RemoteAssignmentSchema.optional(),
    remote_artifacts: RemoteArtifactsSchema.optional(),
    assignment_generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    waiting_reason: z.string().min(1).optional(),
    stop_request: z.object({
      execution_id: z.string().min(1),
      requested_at: z.iso.datetime(),
    }).strict().optional(),
    source_run_slug: z.string().min(1).optional(),
    resume_mode: z.enum(RUN_RESUME_MODES).optional(),
    summary: z.string().optional(),
    worktree_path: z.string().optional(),
    pr_url: z.string().optional(),
    merge_submission_sha: GoalCompletionSchema.shape.goalSha.optional(),
    merge_clone_head_sha: GoalCompletionSchema.shape.goalSha.optional(),
    merge_retry_heads: z.array(GoalCompletionSchema.shape.goalSha).optional(),
    content: z.string().min(1).optional(),
    content_file: z.string().min(1).optional(),
    task_dir: z.string().optional(),
    created_at: z.string().min(1),
    started_at: z.string().nullable(),
    completed_at: z.string().nullable(),
    owner_pid: z.number().int().positive().nullable().optional(),
    owner_start_time: z.string().min(1).nullable().optional(),
    failure: TaskFailureSchema.optional(),
    completion: GoalTaskResultSchema.optional(),
    auto_requeue_count: z.number().int().min(0).optional(),
  }),
).superRefine((value, ctx) => {
  const sourceFields = [value.content, value.content_file, value.task_dir].filter((field) => field !== undefined);
  if (sourceFields.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['content'],
      message: 'Either content, content_file, or task_dir is required.',
    });
  }
  if (sourceFields.length > 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['content'],
      message: 'Exactly one of content, content_file, or task_dir must be set.',
    });
  }
  if (value.task_dir !== undefined && !isValidTaskDir(value.task_dir)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['task_dir'],
      message: 'task_dir must match .takt/tasks/<slug> format.',
    });
  }
  if (value.source_run_slug !== undefined && value.resume_mode === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['resume_mode'],
      message: 'resume_mode is required when source_run_slug is set.',
    });
  }

  const hasFailure = value.failure !== undefined;
  const hasOwnerPid = typeof value.owner_pid === 'number';
  if (value.owner_start_time != null && (value.status !== 'running' || !hasOwnerPid)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['owner_start_time'],
      message: 'owner_start_time requires a running task with owner_pid.',
    });
  }

  if (value.status === 'pending') {
    if (value.started_at !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['started_at'],
        message: 'Pending task must not have started_at.',
      });
    }
    if (value.completed_at !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at'],
        message: 'Pending task must not have completed_at.',
      });
    }
    if (hasFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['failure'],
        message: 'Pending task must not have failure.',
      });
    }
    if (hasOwnerPid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['owner_pid'],
        message: 'Pending task must not have owner_pid.',
      });
    }
  }

  if (value.status === 'running') {
    if (value.started_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['started_at'],
        message: 'Running task requires started_at.',
      });
    }
    if (value.completed_at !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at'],
        message: 'Running task must not have completed_at.',
      });
    }
    if (hasFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['failure'],
        message: 'Running task must not have failure.',
      });
    }
  }

  if (value.status === 'completed') {
    if (value.started_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['started_at'],
        message: 'Completed task requires started_at.',
      });
    }
    if (value.completed_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at'],
        message: 'Completed task requires completed_at.',
      });
    }
    if (hasFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['failure'],
        message: 'Completed task must not have failure.',
      });
    }
    if (hasOwnerPid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['owner_pid'],
        message: 'Completed task must not have owner_pid.',
      });
    }
  }

  if (value.status === 'failed') {
    const isUnstartedGoalFailure = value.goal_id !== undefined
      && value.failure?.retryable === false
      && value.started_at === null
      && value.completed_at === null;
    if (value.started_at === null && !isUnstartedGoalFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['started_at'],
        message: 'Failed task requires started_at.',
      });
    }
    if (value.completed_at === null && !isUnstartedGoalFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at'],
        message: 'Failed task requires completed_at.',
      });
    }
    if (!hasFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['failure'],
        message: 'Failed task requires failure.',
      });
    }
    if (hasOwnerPid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['owner_pid'],
        message: 'Failed task must not have owner_pid.',
      });
    }
  }

  if (value.status === 'exceeded') {
    if (value.started_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['started_at'],
        message: 'Exceeded task requires started_at.',
      });
    }
    if (value.completed_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at'],
        message: 'Exceeded task requires completed_at.',
      });
    }
    if (hasFailure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['failure'],
        message: 'Exceeded task must not have failure.',
      });
    }
    if (hasOwnerPid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['owner_pid'],
        message: 'Exceeded task must not have owner_pid.',
      });
    }
    const hasExceededMax = value.exceeded_max_steps !== undefined;
    const hasExceededIter = value.exceeded_current_iteration !== undefined;
    if (hasExceededMax !== hasExceededIter) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['exceeded_max_steps'],
        message: 'exceeded_max_steps and exceeded_current_iteration must both be set or both be absent.',
      });
    }
  }

  if (value.status === 'pr_failed') {
    if (value.started_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['started_at'],
        message: 'PR-failed task requires started_at.',
      });
    }
    if (value.completed_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completed_at'],
        message: 'PR-failed task requires completed_at.',
      });
    }
    if (hasOwnerPid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['owner_pid'],
        message: 'PR-failed task must not have owner_pid.',
      });
    }
  }
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const TasksFileSchema = z.object({
  tasks: z.array(TaskRecordSchema),
});
export type TasksFileData = z.infer<typeof TasksFileSchema>;

export function serializeTaskRecord(record: TaskRecord): Record<string, unknown> {
  return serializeTaskConfig(record as Record<string, unknown>);
}

export function serializeTasksFileData(state: TasksFileData): { tasks: Record<string, unknown>[] } {
  return {
    tasks: state.tasks.map(serializeTaskRecord),
  };
}
