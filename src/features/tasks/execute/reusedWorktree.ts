import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveConfigValue } from '../../../infra/config/index.js';
import {
  resolveCloneBaseDir,
  type TaskInfo,
  type TaskListItem,
} from '../../../infra/task/index.js';
import { syncProjectLocalTaktForRetry } from '../../../infra/task/projectLocalTaktSync.js';
import {
  assertPathSegmentsAreSafe,
  isPathInside,
  isRealPathInside,
  lstatIfExists,
} from '../../../shared/utils/index.js';

export interface ReusedWorktreeExecution {
  execCwd: string;
  branch?: string;
  worktreePath: string;
  isWorktree: true;
}

export interface ReusedTaskPreparationOverride {
  workflow?: string;
  worktreePath?: string;
  resumeMode?: TaskInfo['resumeMode'];
}

export function toReusedTaskInfo(task: TaskInfo | TaskListItem, preparation?: ReusedTaskPreparationOverride): TaskInfo {
  const savedTask: TaskInfo = 'kind' in task
    ? { ...task, status: task.kind, data: task.data ?? null }
    : task;
  if (preparation === undefined) return savedTask;
  return {
    ...savedTask,
    worktreePath: preparation.worktreePath ?? savedTask.worktreePath,
    resumeMode: preparation.resumeMode ?? savedTask.resumeMode,
    data: savedTask.data === null || preparation.workflow === undefined
      ? savedTask.data
      : { ...savedTask.data, workflow: preparation.workflow },
  };
}

/**
 * Validate the trust boundary for a worktree that an existing task says to reuse.
 *
 * Callers that are about to operate on a task's existing worktree use this
 * named boundary before reading task data or mutating task state. Initial
 * executions may still choose a new clone when no reusable path is supplied;
 * retry/instruct callers must not use that fallback.
 */
export function assertReusableWorktreePath(projectDir: string, candidatePath: string): string {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(candidatePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Worktree directory does not exist: ${candidatePath}`, { cause: error });
    }
    throw error;
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`Worktree path must not be a symlink: ${candidatePath}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`Worktree path is not a directory: ${candidatePath}`);
  }

  const realCandidatePath = fs.realpathSync(candidatePath);
  const cloneBaseDir = resolveCloneBaseDir(projectDir);
  const fallbackCloneBaseDir = path.join(projectDir, '.takt', 'worktrees');
  const candidateAbsolutePath = path.resolve(candidatePath);
  const boundaryRoot = [cloneBaseDir, fallbackCloneBaseDir]
    .find((root) => isPathInside(root, candidateAbsolutePath) || isRealPathInside(root, candidateAbsolutePath));
  if (boundaryRoot === undefined) {
    throw new Error(`Worktree path is outside the clone base directory: ${candidatePath}`);
  }
  const rootStats = lstatIfExists(boundaryRoot);
  if (rootStats?.isSymbolicLink()) {
    throw new Error(`Clone base directory must not be a symlink: ${boundaryRoot}`);
  }
  const realBoundaryRoot = fs.realpathSync(boundaryRoot);
  let candidateBoundaryRoot = candidateAbsolutePath;
  while (fs.realpathSync(candidateBoundaryRoot) !== realBoundaryRoot) {
    const parent = path.dirname(candidateBoundaryRoot);
    if (parent === candidateBoundaryRoot) {
      throw new Error(`Worktree path is outside the clone base directory: ${candidatePath}`);
    }
    candidateBoundaryRoot = parent;
  }
  if (fs.lstatSync(candidateBoundaryRoot).isSymbolicLink()) {
    throw new Error(`Clone base directory must not be a symlink: ${candidateBoundaryRoot}`);
  }
  // Normalize ancestors of the boundary only: links inside it must still be inspected.
  assertPathSegmentsAreSafe(
    candidateBoundaryRoot,
    candidateAbsolutePath,
    (violation, segmentPath) => {
      switch (violation) {
        case 'symlink':
          return new Error(`Worktree path must not contain a symlink: ${segmentPath}`);
        case 'not_directory':
          return new Error(`Worktree path contains a non-directory segment: ${segmentPath}`);
        case 'outside':
          return new Error(`Worktree path is outside the clone base directory: ${candidatePath}`);
      }
    },
  );
  if (!isRealPathInside(boundaryRoot, realCandidatePath)) {
    throw new Error(`Worktree path is outside the clone base directory: ${candidatePath}`);
  }
  return realCandidatePath;
}

/** Permit a missing clone only while a saved PR merge task is still preparing it. */
export function assertPrMergeRetryWorktreePath(
  projectDir: string,
  candidatePath: string,
  clonePrepared: boolean,
): boolean {
  if (clonePrepared || lstatIfExists(candidatePath) !== null) {
    assertReusableWorktreePath(projectDir, candidatePath);
    return true;
  }
  const candidate = path.resolve(candidatePath);
  const base = [resolveCloneBaseDir(projectDir), path.join(projectDir, '.takt', 'worktrees')]
    .find((root) => isPathInside(root, candidate) && path.resolve(root) !== candidate);
  if (base === undefined) {
    throw new Error(`Worktree path is outside the clone base directory: ${candidatePath}`);
  }
  if (lstatIfExists(base)?.isSymbolicLink()) {
    throw new Error(`Clone base directory must not be a symlink: ${base}`);
  }
  assertPathSegmentsAreSafe(base, candidate, (violation, segment) =>
    new Error(`PR merge clone path ${violation}: ${segment}`));
  return false;
}

function shouldSyncProjectLocalTaktOnReuse(
  task: TaskInfo,
): boolean {
  if (task.status === 'failed' || task.status === 'pr_failed' || task.status === 'exceeded') {
    return true;
  }

  return task.resumeMode !== undefined
    || task.data?.start_step !== undefined
    || task.data?.resume_point !== undefined
    || task.data?.restart_point !== undefined
    || typeof task.data?.retry_note === 'string';
}

export function inspectReusedWorktreeExecution(
  projectDir: string,
  task: TaskInfo,
): ReusedWorktreeExecution | undefined {
  const worktreePath = task.worktreePath;
  const requiresExistingWorktree = task.resumeMode !== undefined
    || task.status === 'failed'
    || task.status === 'pr_failed'
    || task.status === 'exceeded';
  if (!worktreePath) {
    if (requiresExistingWorktree) {
      throw new Error(
        `Task "${task.name}" requires its existing worktree for ${task.resumeMode ?? task.status}, but the worktree path is missing; refusing to create a replacement clone.`,
      );
    }
    return undefined;
  }

  try {
    assertReusableWorktreePath(projectDir, worktreePath);
  } catch (error) {
    if (requiresExistingWorktree) {
      throw new Error(
        `Task "${task.name}" requires its existing worktree for ${task.resumeMode ?? task.status}, `
        + 'but the worktree is missing or invalid; refusing to create a replacement clone.',
        { cause: error },
      );
    }
    return undefined;
  }

  return {
    execCwd: worktreePath,
    branch: task.data?.branch,
    worktreePath,
    isWorktree: true,
  };
}

export function resolveReusedWorktreeExecution(
  projectDir: string,
  task: TaskInfo,
): ReusedWorktreeExecution | undefined {
  const reused = inspectReusedWorktreeExecution(projectDir, task);
  if (reused
    && shouldSyncProjectLocalTaktOnReuse(task)
    && resolveConfigValue(projectDir, 'syncProjectLocalTaktOnRetry')) {
    syncProjectLocalTaktForRetry(projectDir, reused.worktreePath);
  }
  return reused;
}
