import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTimestampedTaktBranchName } from '../../shared/utils/takt-branch-name.js';
import { checkRealPathBoundary, createLogger, isPathInside, isSameCanonicalPath } from '../../shared/utils/index.js';
import { resolveConfigValue } from '../config/index.js';
import type { WorktreeOptions, WorktreeResult } from './types.js';
import {
  localBranchExists,
  localBranchExistsAbortable,
  remoteBranchExists,
  remoteBranchExistsAbortable,
  resolveBaseBranch as resolveBaseBranchInternal,
  resolveBaseBranchName as resolveBaseBranchNameInternal,
  resolveBaseBranchAbortable,
} from './clone-base-branch.js';
import {
  cloneAndIsolate,
  cloneAndIsolateAbortable,
  fetchPullRequestBaseIntoIsolatedClone,
  fetchPullRequestBaseIntoIsolatedCloneAbortable,
  fetchRemoteBranchIntoIsolatedClone,
  fetchRemoteBranchIntoIsolatedCloneAbortable,
  fetchCommitIntoIsolatedClone,
  fetchCommitIntoIsolatedCloneAbortable,
  REMOTE_BRANCH_FETCH_FAILED_MESSAGE,
  resolveCloneSubmoduleOptions,
  runGitCommandAbortable,
} from './clone-exec.js';
import { loadCloneMeta, removeCloneMeta as removeCloneMetaFile, saveCloneMeta as saveCloneMetaFile, saveGeneratedCloneMeta } from './clone-meta.js';
import { syncProjectLocalTaktForRetry } from './projectLocalTaktSync.js';
import {
  toCloneBaseRef,
  toLocalBranchRef,
  toPullRequestBaseRef,
  toRemoteTrackingBranchRef,
} from '../../shared/utils/gitBranchValidation.js';
import { isTaskAbortError, TASK_EXECUTION_ABORTED_MESSAGE } from './clone-errors.js';
import { createTaskClonePath, createTempClonePath } from './clone-path.js';
import { resolveGeneratedBranch, resolveGeneratedBranchAbortable } from './clone-generated-branch.js';

export type { WorktreeOptions, WorktreeResult };

/** clone清掃時の配置と削除失敗の扱い。 */
export interface CloneCleanupOptions {
  readonly worktreeBaseDirectory?: string;
  readonly metadataDirectory?: string;
  readonly throwOnError?: boolean;
}

export type CloneCleanupArgument = string | CloneCleanupOptions;

function normalizeCloneCleanupOptions(
  worktreeBaseDirectoryOrOptions?: CloneCleanupArgument,
  metadataDirectory?: string,
): CloneCleanupOptions {
  if (typeof worktreeBaseDirectoryOrOptions === 'string') {
    return {
      worktreeBaseDirectory: worktreeBaseDirectoryOrOptions,
      ...(metadataDirectory === undefined ? {} : { metadataDirectory }),
    };
  }
  return {
    ...(worktreeBaseDirectoryOrOptions ?? {}),
    ...(metadataDirectory === undefined ? {} : { metadataDirectory }),
  };
}

function isMissingOrCyclicClonePath(clonePath: string): boolean {
  try {
    fs.statSync(clonePath);
    return false;
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('code' in error)) return false;
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ELOOP';
  }
}

export {
  branchExists,
  createBaseBranchIfMissing,
  localBranchExists,
  remoteBranchExists,
  type CreateBaseBranchIfMissingConfig,
} from './clone-base-branch.js';

const log = createLogger('clone');

export class CloneManager {
  private static generateTimestamp(): string {
    return new Date().toISOString().replace(/[-:.]/g, '').slice(0, 13);
  }

  static resolveCloneBaseDir(projectDir: string): string {
    const worktreeDir = resolveConfigValue(projectDir, 'worktreeDir');
    if (worktreeDir) {
      return path.isAbsolute(worktreeDir)
        ? worktreeDir
        : path.resolve(projectDir, worktreeDir);
    }
    const defaultDir = path.join(projectDir, '..', 'takt-worktrees');
    if (!CloneManager.isParentWritable(defaultDir)) {
      log.info('Parent directory not writable, using fallback clone base dir', {
        defaultDir,
        fallback: path.join(projectDir, '.takt', 'worktrees'),
      });
      return path.join(projectDir, '.takt', 'worktrees');
    }
    return defaultDir;
  }

  private static isParentWritable(targetDir: string): boolean {
    const parentDir = path.dirname(targetDir);
    try {
      fs.accessSync(parentDir, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  private static resolveClonePath(projectDir: string, options: WorktreeOptions): string {
    const timestamp = CloneManager.generateTimestamp();
    if (typeof options.worktree === 'string') {
      return path.isAbsolute(options.worktree)
        ? options.worktree
        : path.resolve(projectDir, options.worktree);
    }

    return createTaskClonePath(
      options.worktreeBaseDirectory ?? CloneManager.resolveCloneBaseDir(projectDir),
      timestamp,
      options.issueNumber,
      options.taskSlug,
    );
  }

  private static resolveBranchName(options: WorktreeOptions): string {
    const slug = options.taskSlug;

    if (options.issueNumber !== undefined && slug) {
      return `takt/${options.issueNumber}/${slug}`;
    }

    return createTimestampedTaktBranchName(slug);
  }

  static resolveBaseBranch(
    projectDir: string,
    explicitBaseBranch?: string,
  ): { branch: string; fetchedCommit?: string } {
    return resolveBaseBranchInternal(projectDir, explicitBaseBranch);
  }

  static resolveBaseBranchName(
    projectDir: string,
    explicitBaseBranch?: string,
  ): string {
    return resolveBaseBranchNameInternal(projectDir, explicitBaseBranch);
  }

  createSharedClone(projectDir: string, options: WorktreeOptions): WorktreeResult {
    const clonePath = CloneManager.resolveClonePath(projectDir, options);
    const requestedBranch = options.branch || CloneManager.resolveBranchName(options);
    let branch = options.branch
      ? requestedBranch
      : resolveGeneratedBranch(projectDir, requestedBranch, options.cloneMetadataDirectory);
    const cloneSubmoduleOptions = resolveCloneSubmoduleOptions(projectDir);
    let reviewBaseCommit: string | undefined;

    log.info(
      `Creating shared clone (${cloneSubmoduleOptions.label}, targets: ${cloneSubmoduleOptions.targets})`,
      { path: clonePath, branch }
    );

    if (options.branch) {
      try {
        execFileSync('git', [
          'fetch',
          '--force',
          'origin',
          `${toLocalBranchRef(branch)}:${toRemoteTrackingBranchRef(branch)}`,
        ], {
          cwd: projectDir,
          stdio: 'pipe',
        });
      } catch {
        if (options.pullRequestBaseBranch !== undefined) {
          throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
        }
        // eslint-disable-next-line takt/catch-log-includes-error -- The git error can contain the source repository path or credentials, so it is deliberately not logged
        log.info('Failed to prefetch branch from origin, continuing', {
          branch,
        });
      }
    }

    if (options.pullRequestBaseBranch !== undefined) {
      try {
        execFileSync('git', [
          'fetch',
          '--force',
          'origin',
          `${toLocalBranchRef(options.pullRequestBaseBranch)}:${toRemoteTrackingBranchRef(options.pullRequestBaseBranch)}`,
        ], {
          cwd: projectDir,
          stdio: 'pipe',
        });
      } catch {
        throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
      }
    }

    if (options.branch && remoteBranchExists(projectDir, branch)) {
      cloneAndIsolate(projectDir, clonePath);
      fetchRemoteBranchIntoIsolatedClone(projectDir, clonePath, branch);
      execFileSync('git', ['checkout', '-B', branch, toLocalBranchRef(branch)], {
        cwd: clonePath,
        stdio: 'pipe',
      });
    } else if (options.branch && localBranchExists(projectDir, branch)) {
      cloneAndIsolate(projectDir, clonePath, branch);
    } else {
      const { branch: baseBranch, fetchedCommit } = CloneManager.resolveBaseBranch(projectDir, options.baseBranch);
      let baseCommit = fetchedCommit;
      if (!baseCommit && !localBranchExists(projectDir, baseBranch) && remoteBranchExists(projectDir, baseBranch)) {
        baseCommit = execFileSync('git', ['rev-parse', toRemoteTrackingBranchRef(baseBranch)], {
          cwd: projectDir,
          encoding: 'utf-8',
          stdio: 'pipe',
        }).trim();
      }
      // Initialize from the base tree so source HEAD submodule URLs and commits are not used.
      cloneAndIsolate(projectDir, clonePath, baseCommit ? undefined : baseBranch, Boolean(baseCommit));
      if (baseCommit) {
        fetchCommitIntoIsolatedClone(projectDir, clonePath, baseCommit);
        execFileSync('git', ['reset', '--hard', baseCommit], { cwd: clonePath, stdio: 'pipe' });
        if (cloneSubmoduleOptions.updateArgs.length > 0) {
          execFileSync('git', ['submodule', 'update', ...cloneSubmoduleOptions.updateArgs], {
            cwd: clonePath,
            stdio: 'pipe',
          });
        }
        execFileSync('git', ['remote', 'remove', 'origin'], { cwd: clonePath, stdio: 'pipe' });
      }
      reviewBaseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: clonePath, encoding: 'utf-8', stdio: 'pipe',
      }).toString().trim();
      execFileSync('git', ['checkout', '-b', branch], { cwd: clonePath, stdio: 'pipe' });
    }

    if (options.pullRequestBaseBranch !== undefined) {
      fetchPullRequestBaseIntoIsolatedClone(projectDir, clonePath, options.pullRequestBaseBranch);
    }

    if (!options.skipProjectLocalTaktSync) syncProjectLocalTaktForRetry(projectDir, clonePath);
    if (options.branch) {
      this.saveCloneMeta(projectDir, branch, clonePath, options.cloneMetadataDirectory);
    } else {
      try {
        while (!saveGeneratedCloneMeta(projectDir, branch, clonePath, options.cloneMetadataDirectory)) {
          const nextBranch = resolveGeneratedBranch(projectDir, requestedBranch, options.cloneMetadataDirectory);
          execFileSync('git', ['branch', '-m', branch, nextBranch], { cwd: clonePath, stdio: 'pipe' });
          branch = nextBranch;
        }
      } catch (err) {
        this.removeClone(clonePath);
        throw err;
      }
    }
    if (reviewBaseCommit !== undefined) {
      try {
        execFileSync('git', ['update-ref', toCloneBaseRef(branch), reviewBaseCommit, ''], {
          cwd: clonePath, stdio: 'pipe',
        });
      } catch (err) {
        this.removeClone(clonePath);
        this.removeCloneMeta(projectDir, branch, options.cloneMetadataDirectory);
        throw err;
      }
    }
    log.info('Clone created', { path: clonePath, branch });

    return {
      path: clonePath,
      branch,
      ...(options.pullRequestBaseBranch === undefined
        ? {}
        : {
          pullRequestBaseRef: toPullRequestBaseRef(options.pullRequestBaseBranch),
          pullRequestHeadRef: toLocalBranchRef(branch),
        }),
    };
  }

  async createSharedCloneAbortable(
    projectDir: string,
    options: WorktreeOptions,
    abortSignal?: AbortSignal,
  ): Promise<WorktreeResult> {
    const clonePath = CloneManager.resolveClonePath(projectDir, options);
    const requestedBranch = options.branch || CloneManager.resolveBranchName(options);
    let branch = options.branch
      ? requestedBranch
      : await resolveGeneratedBranchAbortable(projectDir, requestedBranch, abortSignal, options.cloneMetadataDirectory);
    const cloneSubmoduleOptions = resolveCloneSubmoduleOptions(projectDir);
    let reviewBaseCommit: string | undefined;

    log.info(
      `Creating shared clone (${cloneSubmoduleOptions.label}, targets: ${cloneSubmoduleOptions.targets})`,
      { path: clonePath, branch },
    );

    if (options.branch) {
      try {
        await runGitCommandAbortable(projectDir, [
          'fetch',
          '--force',
          'origin',
          `${toLocalBranchRef(branch)}:${toRemoteTrackingBranchRef(branch)}`,
        ], abortSignal);
      } catch (err) {
        if (options.pullRequestBaseBranch !== undefined) {
          if (isTaskAbortError(err)) {
            throw err;
          }
          throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
        }
        // The git error can contain the source repository path or credentials, so it is deliberately not logged
        log.info('Failed to prefetch branch from origin, continuing', {
          branch,
        });
      }
    }

    if (options.pullRequestBaseBranch !== undefined) {
      try {
        await runGitCommandAbortable(projectDir, [
          'fetch',
          '--force',
          'origin',
          `${toLocalBranchRef(options.pullRequestBaseBranch)}:${toRemoteTrackingBranchRef(options.pullRequestBaseBranch)}`,
        ], abortSignal);
      } catch (err) {
        if (isTaskAbortError(err)) {
          throw err;
        }
        throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
      }
    }

    if (options.branch && await remoteBranchExistsAbortable(projectDir, branch, abortSignal)) {
      await cloneAndIsolateAbortable(projectDir, clonePath, undefined, abortSignal);
      await fetchRemoteBranchIntoIsolatedCloneAbortable(projectDir, clonePath, branch, abortSignal);
      await runGitCommandAbortable(
        clonePath,
        ['checkout', '-B', branch, toLocalBranchRef(branch)],
        abortSignal,
      );
    } else if (options.branch && await localBranchExistsAbortable(projectDir, branch, abortSignal)) {
      await cloneAndIsolateAbortable(projectDir, clonePath, branch, abortSignal);
    } else {
      const { branch: baseBranch, fetchedCommit } = await resolveBaseBranchAbortable(
        projectDir,
        options.baseBranch,
        abortSignal,
      );
      let baseCommit = fetchedCommit;
      if (!baseCommit
        && !await localBranchExistsAbortable(projectDir, baseBranch, abortSignal)
        && await remoteBranchExistsAbortable(projectDir, baseBranch, abortSignal)) {
        const { stdout } = await runGitCommandAbortable(
          projectDir,
          ['rev-parse', toRemoteTrackingBranchRef(baseBranch)],
          abortSignal,
        );
        baseCommit = stdout.trim();
      }
      await cloneAndIsolateAbortable(
        projectDir, clonePath, baseCommit ? undefined : baseBranch, abortSignal, Boolean(baseCommit),
      );
      if (baseCommit) {
        await fetchCommitIntoIsolatedCloneAbortable(projectDir, clonePath, baseCommit, abortSignal);
        await runGitCommandAbortable(clonePath, ['reset', '--hard', baseCommit], abortSignal);
        if (cloneSubmoduleOptions.updateArgs.length > 0) {
          await runGitCommandAbortable(
            clonePath,
            ['submodule', 'update', ...cloneSubmoduleOptions.updateArgs],
            abortSignal,
          );
        }
        await runGitCommandAbortable(clonePath, ['remote', 'remove', 'origin'], abortSignal);
      }
      const { stdout } = await runGitCommandAbortable(clonePath, ['rev-parse', 'HEAD'], abortSignal);
      reviewBaseCommit = stdout.trim();
      await runGitCommandAbortable(clonePath, ['checkout', '-b', branch], abortSignal);
    }

    if (options.pullRequestBaseBranch !== undefined) {
      await fetchPullRequestBaseIntoIsolatedCloneAbortable(
        projectDir,
        clonePath,
        options.pullRequestBaseBranch,
        abortSignal,
      );
    }

    if (!options.skipProjectLocalTaktSync) syncProjectLocalTaktForRetry(projectDir, clonePath);
    if (options.branch) {
      this.saveCloneMeta(projectDir, branch, clonePath, options.cloneMetadataDirectory);
    } else {
      try {
        for (;;) {
          if (abortSignal?.aborted) throw new Error(TASK_EXECUTION_ABORTED_MESSAGE);
          if (saveGeneratedCloneMeta(projectDir, branch, clonePath, options.cloneMetadataDirectory)) break;
          const nextBranch = await resolveGeneratedBranchAbortable(
            projectDir, requestedBranch, abortSignal, options.cloneMetadataDirectory,
          );
          await runGitCommandAbortable(clonePath, ['branch', '-m', branch, nextBranch], abortSignal);
          branch = nextBranch;
        }
      } catch (err) {
        this.removeClone(clonePath);
        throw err;
      }
    }
    if (reviewBaseCommit !== undefined) {
      try {
        await runGitCommandAbortable(
          clonePath, ['update-ref', toCloneBaseRef(branch), reviewBaseCommit, ''], abortSignal,
        );
      } catch (err) {
        this.removeClone(clonePath);
        this.removeCloneMeta(projectDir, branch, options.cloneMetadataDirectory);
        throw err;
      }
    }
    log.info('Clone created', { path: clonePath, branch });

    return {
      path: clonePath,
      branch,
      ...(options.pullRequestBaseBranch === undefined
        ? {}
        : {
          pullRequestBaseRef: toPullRequestBaseRef(options.pullRequestBaseBranch),
          pullRequestHeadRef: toLocalBranchRef(branch),
        }),
    };
  }

  createTempCloneForBranch(projectDir: string, branch: string): WorktreeResult {
    CloneManager.resolveBaseBranch(projectDir);

    const timestamp = CloneManager.generateTimestamp();
    const clonePath = createTempClonePath(
      CloneManager.resolveCloneBaseDir(projectDir),
      timestamp,
    );

    log.info('Creating temp clone for branch', { path: clonePath, branch });

    cloneAndIsolate(projectDir, clonePath, branch);

    syncProjectLocalTaktForRetry(projectDir, clonePath);
    this.saveCloneMeta(projectDir, branch, clonePath);
    log.info('Temp clone created', { path: clonePath, branch });

    return { path: clonePath, branch };
  }

  removeClone(clonePath: string, options?: CloneCleanupOptions): void {
    log.info('Removing clone', { path: clonePath });
    try {
      fs.rmSync(clonePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      log.info('Clone removed', { path: clonePath });
    } catch (err) {
      log.error('Failed to remove clone', { path: clonePath, error: String(err) });
      if (options?.throwOnError === true) throw err;
    }
  }

  saveCloneMeta(projectDir: string, branch: string, clonePath: string, metadataDirectory?: string): void {
    saveCloneMetaFile(projectDir, branch, clonePath, metadataDirectory);
  }

  removeCloneMeta(projectDir: string, branch: string, metadataDirectory?: string): void {
    removeCloneMetaFile(projectDir, branch, metadataDirectory);
  }

  cleanupOrphanedClone(
    projectDir: string,
    branch: string,
    worktreeBaseDirectoryOrOptions?: CloneCleanupArgument,
    metadataDirectory?: string,
  ): void {
    const options = normalizeCloneCleanupOptions(worktreeBaseDirectoryOrOptions, metadataDirectory);
    const meta = loadCloneMeta(projectDir, branch, options.metadataDirectory);
    if (!meta) {
      this.removeCloneMeta(projectDir, branch, options.metadataDirectory);
      return;
    }
    const cloneBaseDir = path.resolve(
      options.worktreeBaseDirectory ?? CloneManager.resolveCloneBaseDir(projectDir),
    );
    const resolvedClonePath = path.resolve(meta.clonePath);
    const boundary = checkRealPathBoundary(cloneBaseDir, resolvedClonePath, { rejectSamePath: true });
    if (boundary === 'unresolved'
      && isPathInside(cloneBaseDir, resolvedClonePath)
      && !isSameCanonicalPath(cloneBaseDir, resolvedClonePath)
      && isMissingOrCyclicClonePath(resolvedClonePath)) {
      this.removeCloneMeta(projectDir, branch, options.metadataDirectory);
      return;
    }
    if (boundary !== 'inside') {
      log.error('Refusing to remove clone outside of clone base directory', {
        branch,
        clonePath: meta.clonePath,
        cloneBaseDir,
      });
      if (options.throwOnError === true) throw new Error('Refusing to remove clone outside of clone base directory');
      return;
    }
    if (fs.existsSync(resolvedClonePath)) {
      this.removeClone(resolvedClonePath, options);
      log.info('Orphaned clone cleaned up', { branch, clonePath: resolvedClonePath });
    }
    this.removeCloneMeta(projectDir, branch, options.metadataDirectory);
  }
}

const defaultManager = new CloneManager();

export function createSharedClone(projectDir: string, options: WorktreeOptions): WorktreeResult {
  return defaultManager.createSharedClone(projectDir, options);
}

export function createSharedCloneAbortable(
  projectDir: string,
  options: WorktreeOptions,
  abortSignal?: AbortSignal,
): Promise<WorktreeResult> {
  return defaultManager.createSharedCloneAbortable(projectDir, options, abortSignal);
}

export function createTempCloneForBranch(projectDir: string, branch: string): WorktreeResult {
  return defaultManager.createTempCloneForBranch(projectDir, branch);
}

export function removeClone(clonePath: string): void {
  defaultManager.removeClone(clonePath);
}

export function saveCloneMeta(projectDir: string, branch: string, clonePath: string, metadataDirectory?: string): void {
  defaultManager.saveCloneMeta(projectDir, branch, clonePath, metadataDirectory);
}

export function removeCloneMeta(projectDir: string, branch: string, metadataDirectory?: string): void {
  defaultManager.removeCloneMeta(projectDir, branch, metadataDirectory);
}

export function cleanupOrphanedClone(
  projectDir: string,
  branch: string,
  worktreeBaseDirectoryOrOptions?: CloneCleanupArgument,
  metadataDirectory?: string,
): void {
  defaultManager.cleanupOrphanedClone(projectDir, branch, worktreeBaseDirectoryOrOptions, metadataDirectory);
}

export function resolveBaseBranch(
  projectDir: string,
  explicitBaseBranch?: string,
): { branch: string; fetchedCommit?: string } {
  return CloneManager.resolveBaseBranch(projectDir, explicitBaseBranch);
}

export function resolveBaseBranchName(
  projectDir: string,
  explicitBaseBranch?: string,
): string {
  return CloneManager.resolveBaseBranchName(projectDir, explicitBaseBranch);
}

export function resolveCloneBaseDir(projectDir: string): string {
  return CloneManager.resolveCloneBaseDir(projectDir);
}
