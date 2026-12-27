import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { success, error as logError, StreamDisplay } from '../../../shared/ui/index.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { runSyncConflictResolver } from '../../../infra/service/runSyncConflictResolver.js';
import { captureSyncConflictFiles } from '../../../infra/service/syncConflictFiles.js';
import { buildSafeGitEnvironment } from '../../../infra/task/git-environment.js';
import {
  type BranchActionTarget,
  resolveTargetBranch,
  resolveTargetInstruction,
  validateWorktreeTarget,
  pushWorktreeToOrigin,
} from './taskActionTarget.js';

const log = createLogger('list-tasks');

const SYNC_REF = 'refs/remotes/root/sync-target';

function getGitCommandErrorDetail(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'stderr' in err) {
    const stderr = (err as { stderr?: string | Buffer }).stderr;
    if (typeof stderr === 'string' && stderr.trim()) {
      return stderr.trim();
    }
    if (Buffer.isBuffer(stderr)) {
      const text = stderr.toString('utf-8').trim();
      if (text) {
        return text;
      }
    }
  }

  return getErrorMessage(err);
}

export async function syncBranchWithRoot(
  projectDir: string,
  target: BranchActionTarget,
): Promise<boolean> {
  if (!validateWorktreeTarget(target, 'Sync')) {
    return false;
  }
  const worktreePath = target.worktreePath;

  // origin is removed in worktrees; pass the project path directly as the remote
  try {
    execFileSync('git', ['fetch', projectDir, `HEAD:${SYNC_REF}`], {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: 'pipe',
    });
    log.info('Fetched root HEAD into sync-target ref', { worktreePath, projectDir });
  } catch (err) {
    const msg = getGitCommandErrorDetail(err);
    logError(`Failed to fetch from root: ${msg}`);
    log.error('git fetch failed', { worktreePath, projectDir, error: msg });
    return false;
  }

  const mergeHeadPath = resolve(worktreePath, execFileSync('git', ['rev-parse', '--git-path', 'MERGE_HEAD'], {
    cwd: worktreePath,
    encoding: 'utf-8',
    stdio: 'pipe',
  }).trim());
  const hadMergeInProgress = existsSync(mergeHeadPath);
  let mergeConflict = false;
  try {
    execFileSync('git', ['merge', SYNC_REF], {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: 'pipe',
    });
  } catch (err) {
    mergeConflict = true;
    log.info('Merge conflict detected, attempting AI resolution', {
      worktreePath,
      error: getGitCommandErrorDetail(err),
    });
  }

  if (!mergeConflict) {
    if (!pushSynced(worktreePath, projectDir, target)) {
      return false;
    }
    success('Synced & pushed.');
    log.info('Merge succeeded without conflicts', { worktreePath });
    return true;
  }

  let conflictFiles: ReturnType<typeof captureSyncConflictFiles>;
  let env: NodeJS.ProcessEnv;
  try {
    env = await buildSafeGitEnvironment(worktreePath, { allowGitHooks: false, allowGitFilters: false });
    conflictFiles = captureSyncConflictFiles(worktreePath, env);
  } catch (err) {
    abortMerge(worktreePath);
    logError(`Cannot use AI conflict resolution: ${getGitCommandErrorDetail(err)}`);
    return false;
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
  } catch (err) {
    if (!hadMergeInProgress && existsSync(mergeHeadPath)) abortMerge(worktreePath);
    throw err;
  } finally {
    display.flush();
  }

  if (response.status === 'done') {
    try {
      conflictFiles.validateAndStage();
      execFileSync('git', ['commit', '--no-verify', '--no-edit'], { cwd: worktreePath, env, stdio: 'pipe' });
    } catch (err) {
      abortMerge(worktreePath);
      logError(`Failed to finalize conflict resolution: ${getGitCommandErrorDetail(err)}`);
      return false;
    }
    if (!pushSynced(worktreePath, projectDir, target)) {
      return false;
    }
    success('Conflicts resolved & pushed.');
    log.info('AI conflict resolution succeeded', { worktreePath });
    return true;
  }

  abortMerge(worktreePath);
  logError('Failed to resolve conflicts. Merge aborted.');
  return false;
}

function pushSynced(worktreePath: string, projectDir: string, target: BranchActionTarget): boolean {
  const branch = resolveTargetBranch(target);
  try {
    pushWorktreeToOrigin(worktreePath, projectDir, branch);
  } catch (err) {
    const error = getGitCommandErrorDetail(err);
    logError(`Push failed after sync: ${error}`);
    log.error('pushWorktreeToOrigin failed', { worktreePath, projectDir, branch, error });
    return false;
  }
  return true;
}

function abortMerge(worktreePath: string): void {
  try {
    execFileSync('git', ['merge', '--abort'], {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: 'pipe',
    });
    log.info('git merge --abort completed', { worktreePath });
  } catch (err) {
    const error = getGitCommandErrorDetail(err);
    logError(`Failed to abort merge: ${error}`);
    log.error('git merge --abort failed', { worktreePath, error });
  }
}
