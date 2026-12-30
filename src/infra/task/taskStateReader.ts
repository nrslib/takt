import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod/v4';
import { GoalCompletionSchema, GoalTaskResultSchema } from '../goals/schema.js';
import { RemoteAssignmentSchema } from '../../core/worker-pool/remoteProtocol.js';

export const TASKS_FILE_NAME = 'tasks.yaml';

// 業務側の巨大な schema 依存は持ち込まず、観測に使う列だけを検証する。
const WatchTaskSchema = z.object({
  name: z.string().min(1), status: z.enum(['pending', 'running', 'completed', 'failed', 'exceeded', 'pr_failed']),
  goal_id: z.uuid().optional(), run_slug: z.string().min(1).optional(), execution_id: z.string().min(1).optional(),
  worktree: z.union([z.boolean(), z.string()]).optional(), worktree_path: z.string().optional(),
  task_dir: z.string().optional(), worker_name: z.string().optional(),
  merge_task: z.boolean().optional(), merge_until: z.enum(['prepare', 'merge']).optional(),
  merge_pushed_head_sha: GoalCompletionSchema.shape.goalSha.optional(),
  merge_initial_head_sha: GoalCompletionSchema.shape.goalSha.optional(),
  merge_submission_sha: GoalCompletionSchema.shape.goalSha.optional(),
  merge_clone_head_sha: GoalCompletionSchema.shape.goalSha.optional(),
  merge_retry_heads: z.array(GoalCompletionSchema.shape.goalSha).optional(),
  pr_number: z.number().int().positive().optional(), pr_url: z.string().optional(),
  branch: z.string().optional(), base_branch: z.string().optional(),
  completion: GoalTaskResultSchema.pick({ success: true, interrupted: true, mergeOutcome: true, preparedPrHeadSha: true }).strip().optional(),
  waiting_reason: z.string().optional(), remote_assignment: RemoteAssignmentSchema.optional(),
  owner_pid: z.number().int().positive().nullable().optional(), owner_start_time: z.string().min(1).nullable().optional(),
  created_at: z.string(), started_at: z.string().nullable(), completed_at: z.string().nullable(),
});
const TasksSchema = z.object({ tasks: z.array(WatchTaskSchema) });
export type WatchTask = z.infer<typeof WatchTaskSchema>;

export async function readWatchTasks(cwd: string): Promise<readonly WatchTask[]> {
  const projectState = join(cwd, '.takt');
  const path = join(projectState, TASKS_FILE_NAME);
  let ancestor;
  let expected;
  try {
    ancestor = await lstat(projectState);
    if (!ancestor.isDirectory()) throw new Error('Unsafe task state directory');
    expected = await lstat(path);
  }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  if (!expected.isFile()) throw new Error('Unsafe tasks.yaml');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let content;
  try {
    const actual = await file.stat();
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) throw new Error('Task file changed during observation');
    content = await file.readFile('utf8');
  } finally { await file.close(); }
  const current = await lstat(projectState);
  if (!current.isDirectory() || current.dev !== ancestor.dev || current.ino !== ancestor.ino) {
    throw new Error('Task state directory changed during observation');
  }
  const document = parseDocument(content);
  if (document.errors.length > 0) throw document.errors[0];
  return TasksSchema.parse(document.toJS({ maxAliasCount: 0 })).tasks;
}

export async function hasTaskDirectory(repositoryDirectory: string, directory: string): Promise<boolean> {
  const target = resolve(repositoryDirectory, directory);
  const tasks = await readWatchTasks(repositoryDirectory);
  return tasks.some((task) => task.task_dir !== undefined
    && resolve(repositoryDirectory, task.task_dir) === target);
}
