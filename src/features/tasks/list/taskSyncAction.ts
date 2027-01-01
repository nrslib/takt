import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { success, error as logError, StreamDisplay } from '../../../shared/ui/index.js';
import { createLogger } from '../../../shared/utils/index.js';
import { runSyncConflictResolver } from '../../../infra/service/runSyncConflictResolver.js';
import { captureSyncConflictFiles } from '../../../infra/service/syncConflictFiles.js';
import { buildSafeGitEnvironment } from '../../../infra/task/git-environment.js';
import { isSameMergeHead, mergeFailureCreatedState, readMergeHead, type MergeHead } from '../../../infra/task/merge-head.js';
import {
  type BranchActionTarget,
  resolveTargetBranch,
  resolveTargetInstruction,
  validateWorktreeTarget,
  pushWorktreeToOrigin,
} from './taskActionTarget.js';

const log = createLogger('list-tasks');

const SYNC_REF = 'refs/remotes/root/sync-target';
const MERGE_IN_PROGRESS = 'The task worktree has an unfinished merge. Finish it before syncing.';
const MERGE_STATE_UNAVAILABLE = 'Cannot verify the merge state. Check the task worktree before syncing.';
const MERGE_CHANGED = 'The active merge changed. Review the task worktree before retrying.';

type SyncFailure = { success: false; reason: string };
type SyncResult = { success: true } | SyncFailure;

function reportSyncFailure(reason: string): SyncFailure {
  logError(reason);
  return { success: false, reason };
}

function mergeHeadFailureReason(mergeHeadPath: string, startedMerge: MergeHead): string | undefined {
  try {
    return isSameMergeHead(mergeHeadPath, startedMerge) ? undefined : MERGE_CHANGED;
  } catch {
    return MERGE_STATE_UNAVAILABLE;
  }
}

export async function syncBranchWithRoot(
  projectDir: string,
  target: BranchActionTarget,
): Promise<SyncResult> {
  if (!validateWorktreeTarget(target, 'Sync')) {
    return { success: false, reason: 'The task worktree is unavailable.' };
  }
  const worktreePath = target.worktreePath;
  const git = (args: string[]) => execFileSync('git', args, {
    cwd: worktreePath, encoding: 'utf-8', stdio: 'pipe',
  }).trim();

  let mergeHeadPath: string;
  try {
    mergeHeadPath = resolve(worktreePath, git(['rev-parse', '--git-path', 'MERGE_HEAD']));
    if (readMergeHead(mergeHeadPath) !== undefined) {
      return reportSyncFailure(MERGE_IN_PROGRESS);
    }
  } catch {
    return reportSyncFailure(MERGE_STATE_UNAVAILABLE);
  }

  // origin is removed in worktrees; pass the project path directly as the remote
  let mergeTarget: string;
  try {
    git(['fetch', projectDir, `HEAD:${SYNC_REF}`]);
    mergeTarget = git(['rev-parse', '--verify', SYNC_REF]);
    log.info('Fetched root HEAD into sync-target ref', { worktreePath, projectDir });
  } catch {
    return reportSyncFailure('Failed to fetch the root HEAD for synchronization.');
  }

  try {
    if (readMergeHead(mergeHeadPath) !== undefined) {
      return reportSyncFailure(MERGE_IN_PROGRESS);
    }
  } catch {
    return reportSyncFailure(MERGE_STATE_UNAVAILABLE);
  }

  let startedMerge: MergeHead | undefined;
  try {
    execFileSync('git', ['merge', mergeTarget], {
      cwd: worktreePath, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, LC_ALL: 'C' },
    });
  } catch (err) {
    try {
      startedMerge = readMergeHead(mergeHeadPath);
    } catch {
      return reportSyncFailure(MERGE_STATE_UNAVAILABLE);
    }
    if (!mergeFailureCreatedState(err)) {
      return reportSyncFailure(startedMerge === undefined ? 'Git could not merge the root HEAD.' : MERGE_IN_PROGRESS);
    }
    if (startedMerge?.sha !== mergeTarget) {
      return reportSyncFailure(MERGE_CHANGED);
    }
    log.info('Merge conflict detected, attempting AI resolution', { worktreePath });
  }

  if (startedMerge !== undefined) {
    const result = await resolveSyncConflicts(projectDir, target, worktreePath, mergeHeadPath, startedMerge);
    if (!result.success) return reportSyncFailure(result.reason);
  }

  const branch = resolveTargetBranch(target);
  try {
    pushWorktreeToOrigin(worktreePath, projectDir, branch);
  } catch {
    return reportSyncFailure('Push failed after sync. The synchronized branch is still in the task worktree.');
  }
  success(startedMerge === undefined ? 'Synced & pushed.' : 'Conflicts resolved & pushed.');
  log.info(startedMerge === undefined ? 'Merge succeeded without conflicts' : 'AI conflict resolution succeeded', { worktreePath });
  return { success: true };
}

async function resolveSyncConflicts(
  projectDir: string,
  target: BranchActionTarget,
  worktreePath: string,
  mergeHeadPath: string,
  startedMerge: MergeHead,
): Promise<SyncResult> {
  let conflictFiles: ReturnType<typeof captureSyncConflictFiles>;
  let env: NodeJS.ProcessEnv;
  try {
    env = await buildSafeGitEnvironment(worktreePath, { allowGitHooks: false, allowGitFilters: false });
    const reason = mergeHeadFailureReason(mergeHeadPath, startedMerge);
    if (reason !== undefined) return { success: false, reason };
    conflictFiles = captureSyncConflictFiles(worktreePath, env);
  } catch {
    return { success: false, reason: 'Cannot prepare AI conflict resolution. Review the merge in the task worktree.' };
  }
  const display = new StreamDisplay('conflict-resolver', false);
  let response: Awaited<ReturnType<typeof runSyncConflictResolver>>;
  try {
    response = await runSyncConflictResolver({
      projectCwd: projectDir,
      cwd: worktreePath,
      originalInstruction: resolveTargetInstruction(target),
      onStream: display.createHandler(),
    });
  } catch {
    return { success: false, reason: 'AI conflict resolution stopped unexpectedly. Review the merge in the task worktree.' };
  } finally {
    display.flush();
  }

  if (response.status !== 'done') {
    return { success: false, reason: 'AI could not resolve the conflicts. Review the merge in the task worktree.' };
  }

  try {
    const beforeStaging = mergeHeadFailureReason(mergeHeadPath, startedMerge);
    if (beforeStaging !== undefined) return { success: false, reason: beforeStaging };
    conflictFiles.validateAndStage();
    const beforeCommit = mergeHeadFailureReason(mergeHeadPath, startedMerge);
    if (beforeCommit !== undefined) return { success: false, reason: beforeCommit };
    execFileSync('git', ['commit', '--no-verify', '--no-edit'], { cwd: worktreePath, env, stdio: 'pipe' });
  } catch {
    return { success: false, reason: 'Failed to finalize conflict resolution. Review the merge in the task worktree.' };
  }
  return { success: true };
}
