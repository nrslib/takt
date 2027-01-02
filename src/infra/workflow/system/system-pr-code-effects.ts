import { execFileSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { SystemStepServicesOptions } from '../../../core/workflow/system/system-step-services.js';
import { stageAndCommit } from '../../task/git.js';
import { buildSafeGitEnvironment } from '../../task/git-environment.js';
import { suppressMergeDrivers } from '../../task/git-merge-environment.js';
import { toLocalBranchRef, toPullRequestBaseRef } from '../../../shared/utils/gitBranchValidation.js';
import { runSyncConflictResolver } from '../../service/runSyncConflictResolver.js';
import { captureSyncConflictFiles } from '../../service/syncConflictFiles.js';
import { getCommandErrorDetail } from './system-git-context.js';
import { runGitCommandAbortable } from '../../task/clone-exec.js';
import { savePublishedPrSummary, type WorkflowPrSummary } from '../../pr-summary/service.js';
import { observeRemoteHeadBeforePush } from '../../goals/git-command.js';

export type SystemStepServicesWithPrSummary = SystemStepServicesOptions & {
  readonly publishPrSummary?: WorkflowPrSummary['publish'];
};

function requirePrClone(options: SystemStepServicesOptions, pr: number) {
  const context = options.prExecutionContext;
  if (!context || context.prNumber !== pr || options.cwd === options.projectCwd) {
    throw new Error('A matching isolated PR execution context is required');
  }
  const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
    cwd: options.cwd, encoding: 'utf8', stdio: 'pipe',
  }).trim();
  if (branch !== context.headBranch) throw new Error('PR clone is on a different head branch');
  return context;
}

function hasMergeHead(git: (args: string[]) => string): boolean {
  try {
    git(['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
    return true;
  } catch (error) {
    if (error instanceof Error && 'status' in error && error.status === 1) return false;
    throw error;
  }
}

export async function commitAndPushEffect(
  options: SystemStepServicesWithPrSummary,
  payload: { pr: number },
): Promise<Record<string, unknown>> {
  try {
    const context = requirePrClone(options, payload.pr);
    const summaryUrl = context.reviewPrUrl ?? context.prUrl;
    await stageAndCommit(options.cwd, 'fix: apply TAKT PR review changes', options);
    const ref = toLocalBranchRef(context.headBranch);
    const refspec = `HEAD:${ref}`;
    let previousHead: string | undefined;
    if (options.prGitOperations) {
      const pushedFrom = summaryUrl === undefined
        ? await options.prGitOperations.push(refspec)
        : await options.prGitOperations.push(refspec, { observePreviousHead: true });
      previousHead = pushedFrom ?? undefined;
    } else {
      const urls = context.headRepositoryPushUrls;
      if (urls.length === 0 || urls.some((url) => !isAbsolute(url)
        && !/^[a-z][a-z\d+.-]*:\/\//iu.test(url) && !/^[^\s/:]+(?:@[^\s/:]+)?:.+/u.test(url))) {
        throw new Error('Explicit PR head push URLs are required');
      }
      const env = await buildSafeGitEnvironment(options.cwd, options);
      if (summaryUrl !== undefined) {
        previousHead = await observeRemoteHeadBeforePush(options.cwd, urls, ref, { signal: options.abortSignal, env });
      }
      for (const url of urls) {
        await runGitCommandAbortable(options.cwd, ['push', url, refspec], options.abortSignal, env);
      }
    }
    const env = await buildSafeGitEnvironment(options.cwd, options);
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: options.cwd, encoding: 'utf8', stdio: 'pipe', env,
    }).trim();
    const shouldSummarize = previousHead === undefined ? context.reviewPrUrl === undefined : headSha !== previousHead;
    if (summaryUrl !== undefined && shouldSummarize) {
      const publish = options.publishPrSummary ?? savePublishedPrSummary;
      await publish({ cwd: options.projectCwd, executionDirectory: options.cwd, url: summaryUrl,
        selection: { number: context.prNumber, publishedUrl: context.selectedPrUrl },
        head: headSha, previousHead, waitForPreviousHead: previousHead === undefined ? undefined : true,
        headBranch: context.headBranch, baseBranch: context.baseBranch,
        signal: options.abortSignal });
    }
    return { success: true, failed: false, headSha };
  } catch (error) {
    return { success: false, failed: true, error: getCommandErrorDetail(error) };
  }
}

function abortFailedMerge(
  abortMerge: (() => void) | undefined,
  failure: { failed: boolean; conflicted: boolean; error: string },
): Record<string, unknown> {
  try {
    abortMerge?.();
    return { success: false, ...failure };
  } catch (cleanupError) {
    return {
      success: false, ...failure, failed: true,
      error: `${failure.error}; merge abort failed: ${getCommandErrorDetail(cleanupError)}`,
    };
  }
}

export async function syncPrCloneEffect(
  options: SystemStepServicesOptions,
  payload: { pr: number },
  resolveConflicts: boolean,
): Promise<Record<string, unknown>> {
  let conflicted = false;
  let abortMerge: (() => void) | undefined;
  try {
    const context = requirePrClone(options, payload.pr);
    const env = suppressMergeDrivers(options.cwd, await buildSafeGitEnvironment(options.cwd, {
      ...options, allowGitFilters: false,
    }));
    const git = (args: string[]) => execFileSync('git', args, {
      cwd: options.cwd, encoding: 'utf8', stdio: 'pipe', env,
    }).trim();
    const baseRef = toPullRequestBaseRef(context.baseBranch);
    options.abortSignal?.throwIfAborted();
    const resolveCurrentConflicts = async (): Promise<Record<string, unknown> | undefined> => {
      const conflictFiles = captureSyncConflictFiles(options.cwd, env);
      const response = await runSyncConflictResolver({
        projectCwd: options.projectCwd, cwd: options.cwd, originalInstruction: options.task,
        ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
        ...(options.createProviderStream === undefined ? {} : { createProviderStream: options.createProviderStream }),
      });
      options.abortSignal?.throwIfAborted();
      if (response.status !== 'done') {
        if (context.preserveConflictState) return { success: false, failed: true, conflicted: true,
          error: response.error ?? 'AI conflict resolution failed' };
        return abortFailedMerge(abortMerge, {
          failed: true, conflicted: true, error: response.error ?? 'AI conflict resolution failed',
        });
      }
      conflictFiles.validateAndStage();
      if (hasMergeHead(git)) git(['commit', '--no-edit']);
      if (hasMergeHead(git)) throw new Error('PR merge commit was not created');
      abortMerge = undefined;
      return undefined;
    };
    if (context.preserveConflictState && hasMergeHead(git)) {
      if (git(['ls-files', '-u']) !== '') {
        if (!resolveConflicts) return { success: false, failed: false, conflicted: true };
        conflicted = true;
        const failure = await resolveCurrentConflicts();
        if (failure) return failure;
      } else if (resolveConflicts) {
        git(['commit', '--no-edit']);
        if (hasMergeHead(git)) throw new Error('PR merge commit was not created');
      } else {
        return { success: false, failed: false, conflicted: true };
      }
    }
    const refspec = `${toLocalBranchRef(context.baseBranch)}:${baseRef}`;
    if (options.prGitOperations) {
      await options.prGitOperations.fetch('base', refspec);
    } else {
      await runGitCommandAbortable(options.cwd, ['fetch', '--force', 'base', refspec], options.abortSignal, env);
    }
    try {
      options.abortSignal?.throwIfAborted();
      git(['merge', '--ff', '--no-edit', baseRef]);
    } catch (error) {
      abortMerge = () => { git(['merge', '--abort']); };
      if (git(['ls-files', '-u']) === '') {
        abortMerge = undefined;
        throw error;
      }
      conflicted = true;
      if (!resolveConflicts) {
        if (context.preserveConflictState) return { success: false, failed: false, conflicted: true };
        return abortFailedMerge(abortMerge, { failed: false, conflicted: true, error: getCommandErrorDetail(error) });
      }
    }
    if (conflicted && hasMergeHead(git)) {
      const failure = await resolveCurrentConflicts();
      if (failure) return failure;
    }
    return { success: true, failed: false, conflicted: false };
  } catch (error) {
    if (options.prExecutionContext?.preserveConflictState) {
      return { success: false, failed: true, conflicted, error: getCommandErrorDetail(error) };
    }
    return abortFailedMerge(abortMerge, { failed: true, conflicted, error: getCommandErrorDetail(error) });
  }
}
