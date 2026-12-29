import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupOrphanedClone } from '../../../infra/task/index.js';
import { getCloneMetaPath } from '../../../infra/task/clone-meta.js';
import { encodeWorktreePath } from '../../../infra/config/project/sessionStore.js';
import { info, success, error as logError, warn } from '../../../shared/ui/index.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { lstatOrUndefined } from '../../../shared/utils/private-path-identity.js';
import {
  type BranchActionTarget,
  ensureRootBranchReady,
  isWorktreeTaskWithoutRecordedPath,
  resolveTargetBranch,
  resolveTargetWorktreePath,
} from './taskActionTarget.js';

const log = createLogger('list-tasks');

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

export function isBranchMerged(projectDir: string, branch: string): boolean {
  const result = spawnSync('git', ['merge-base', '--is-ancestor', branch, 'HEAD'], {
    cwd: projectDir,
    encoding: 'utf-8',
    stdio: 'pipe',
  });

  if (result.error) {
    log.error('Failed to check if branch is merged', {
      branch,
      error: getErrorMessage(result.error),
    });
    return false;
  }

  return result.status === 0;
}

export function tryMergeBranch(projectDir: string, target: BranchActionTarget): boolean {
  if (!ensureRootBranchReady(projectDir, target, 'try merge')) {
    return false;
  }

  const branch = resolveTargetBranch(target);

  try {
    execFileSync('git', ['merge', '--squash', branch], {
      cwd: projectDir,
      encoding: 'utf-8',
      stdio: 'pipe',
    });

    success(`Squash-merged ${branch} (changes staged, not committed)`);
    info('Run `git status` to see staged changes, `git commit` to finalize, or `git reset` to undo.');
    log.info('Try-merge (squash) completed', { branch });
    return true;
  } catch (err) {
    const msg = getGitCommandErrorDetail(err);
    logError(`Squash merge failed: ${msg}`);
    logError('You may need to resolve conflicts manually.');
    log.error('Try-merge (squash) failed', { branch, error: msg });
    return false;
  }
}

export function mergeBranch(projectDir: string, target: BranchActionTarget): boolean {
  if (!ensureRootBranchReady(projectDir, target, 'merge')) {
    return false;
  }

  const branch = resolveTargetBranch(target);
  const alreadyMerged = isBranchMerged(projectDir, branch);

  try {
    if (alreadyMerged) {
      info(`${branch} is already merged, skipping merge.`);
      log.info('Branch already merged, cleanup only', { branch });
    } else {
      execFileSync('git', ['merge', '--no-edit', branch], {
        cwd: projectDir,
        encoding: 'utf-8',
        stdio: 'pipe',
        env: {
          ...process.env,
          GIT_MERGE_AUTOEDIT: 'no',
        },
      });
    }

    try {
      execFileSync('git', ['branch', '-d', branch], {
        cwd: projectDir,
        encoding: 'utf-8',
        stdio: 'pipe',
      });
    } catch (err) {
      warn(`Could not delete branch ${branch}. You may delete it manually.`);
      log.error('Failed to delete merged branch', {
        branch,
        error: getErrorMessage(err),
      });
    }

    cleanupOrphanedClone(projectDir, branch);

    success(`Merged & cleaned up ${branch}`);
    log.info('Branch merged & cleaned up', { branch, alreadyMerged });
    return true;
  } catch (err) {
    const msg = getGitCommandErrorDetail(err);
    logError(`Merge failed: ${msg}`);
    logError('You may need to resolve conflicts manually.');
    log.error('Merge & cleanup failed', { branch, error: msg });
    return false;
  }
}

/** squash merge では元のコミットが HEAD の祖先にならないため、ブランチ全体の差分が HEAD 側に取り込み済みかで判定する。 */
function isSquashMerged(projectDir: string, branch: string): boolean {
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: projectDir, encoding: 'utf-8', stdio: 'pipe' }).trim();
  try {
    const ref = `refs/heads/${branch}`;
    const squashed = git(
      '-c', 'user.name=takt', '-c', 'user.email=takt@localhost',
      'commit-tree', `${ref}^{tree}`, '-p', git('merge-base', 'HEAD', ref), '-m', 'squash',
    );
    return git('cherry', 'HEAD', squashed) === `- ${squashed}`;
  } catch (err) {
    log.debug('Could not determine whether the branch was squash merged', { branch, error: getErrorMessage(err) });
    return false;
  }
}

function deleteMergedBranch(projectDir: string, branch: string, allowSquashMerged: boolean): void {
  const remove = (flag: '-d' | '-D'): void => {
    execFileSync('git', ['branch', flag, branch], { cwd: projectDir, encoding: 'utf-8', stdio: 'pipe' });
  };
  try {
    remove('-d');
  } catch (err) {
    if (!allowSquashMerged || !isSquashMerged(projectDir, branch)) throw err;
    remove('-D');
  }
}

export interface DeleteBranchOptions { quiet?: boolean; resume?: boolean; requireCleanupSuccess?: boolean }

export function deleteBranch(projectDir: string, target: BranchActionTarget, options?: DeleteBranchOptions): boolean {
  const branch = resolveTargetBranch(target);
  const worktreePath = resolveTargetWorktreePath(target);
  const cleanupOptions: [] | [{ throwOnError: true }] = options?.requireCleanupSuccess === true ? [{ throwOnError: true }] : [];

  try {
    if (worktreePath) {
      if (options?.resume === true ? lstatOrUndefined(worktreePath) !== undefined : existsSync(worktreePath)) {
        rmSync(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        log.info('Removed worktree directory', { worktreePath });
      }

      const encodedPath = encodeWorktreePath(worktreePath);
      const sessionFile = join(projectDir, '.takt', 'worktree-sessions', `${encodedPath}.json`);
      if (options?.resume === true ? lstatOrUndefined(sessionFile) !== undefined : existsSync(sessionFile)) {
        unlinkSync(sessionFile);
        log.info('Removed worktree-session file', { sessionFile });
      }

      if (options?.resume !== true || lstatOrUndefined(getCloneMetaPath(projectDir, branch)) !== undefined) {
        cleanupOrphanedClone(projectDir, branch, ...cleanupOptions);
      }
      const branchExists = execFileSync('git', [
        'for-each-ref', '--format=%(refname)', `refs/heads/${branch}`,
      ], { cwd: projectDir, encoding: 'utf-8', stdio: 'pipe' }).split('\n').includes(`refs/heads/${branch}`);
      if (branchExists) {
        try {
          deleteMergedBranch(projectDir, branch, options?.requireCleanupSuccess !== true);
        } catch (err) {
          if (options?.quiet !== true) warn(`Could not delete branch ${branch}. You may delete it manually.`);
          log.error('Failed to delete clone task branch', {
            branch,
            error: getErrorMessage(err),
          });
        }
      }
      if (options?.quiet !== true) success(`Deleted worktree ${branch}`);
      log.info('Worktree branch deleted', { branch, worktreePath });
      return true;
    }

    // A worktree task without a recorded path does not establish ownership of its root branch.
    const preserveRootBranch = isWorktreeTaskWithoutRecordedPath(target);
    if (!preserveRootBranch) {
      const branchExists = options?.resume !== true || execFileSync('git', [
        'for-each-ref', '--format=%(refname)', `refs/heads/${branch}`,
      ], { cwd: projectDir, encoding: 'utf-8', stdio: 'pipe' }).split('\n').includes(`refs/heads/${branch}`);
      if (branchExists) {
        execFileSync('git', ['branch', '-D', branch], {
          cwd: projectDir,
          encoding: 'utf-8',
          stdio: 'pipe',
        });
      }
    }

    if (options?.resume !== true || lstatOrUndefined(getCloneMetaPath(projectDir, branch)) !== undefined) {
      cleanupOrphanedClone(projectDir, branch, ...cleanupOptions);
    }

    if (options?.quiet !== true) {
      if (preserveRootBranch) info(`Preserved ${branch}: worktree task has no recorded worktree path.`);
      else success(`Deleted ${branch}`);
    }
    if (preserveRootBranch) log.info('Branch deletion skipped for worktree task without recorded path', { branch });
    else log.info('Branch deleted', { branch });
    return true;
  } catch (err) {
    const msg = getErrorMessage(err);
    if (options?.quiet !== true) logError(`Delete failed: ${msg}`);
    log.error('Delete failed', { branch, error: msg });
    return false;
  }
}
