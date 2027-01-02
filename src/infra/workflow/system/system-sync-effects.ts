import type { SystemStepPrReviewData } from '../../../core/workflow/system/system-step-services.js';
import { syncPrCloneEffect, type SystemStepServicesWithPrSummary } from './system-pr-code-effects.js';
import { runSyncConflictResolver } from '../../service/runSyncConflictResolver.js';
import { captureSyncConflictFiles } from '../../service/syncConflictFiles.js';
import { buildSafeGitEnvironment } from '../../task/git-environment.js';
import { GIT_TRACE2_DISABLED } from '../../task/git-environment-settings.js';
import { execFileSync } from 'node:child_process';
import { toRemoteTrackingBranchRef } from '../../../shared/utils/gitBranchValidation.js';
import { savePublishedPrSummary } from '../../pr-summary/service.js';
import {
  abortMerge,
  fastForwardPrBranch,
  fetchRemoteBranch,
  isMergeInProgressError,
  mergeBaseBranch,
  pushSynced,
} from './system-effect-git-helpers.js';
import {
  acquirePrSyncSession,
  releasePrSyncSession,
  type PrSyncSession,
  resolvePrSyncSessionStore,
} from './system-pr-sync-worktree.js';
import {
  appendSecondaryError,
  fetchPrContext,
  getCommandErrorDetail,
  isMergeConflictError,
} from './system-git-context.js';

function updatePrHeadBranch(projectCwd: string, worktreePath: string, headRefName: string): void {
  fetchRemoteBranch(projectCwd, worktreePath, headRefName);
  fastForwardPrBranch(worktreePath, headRefName);
}

async function pushAndSummarizeSyncedPr(
  options: SystemStepServicesWithPrSummary, directory: string, number: number, pr: SystemStepPrReviewData,
): Promise<void> {
  const previousHead = execFileSync('git', ['rev-parse', '--verify', toRemoteTrackingBranchRef(pr.headRefName)], {
    cwd: directory, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, ...GIT_TRACE2_DISABLED },
  }).trim();
  pushSynced(directory, options.projectCwd, pr.headRefName);
  const publish = options.publishPrSummary ?? savePublishedPrSummary;
  await publish({
    cwd: options.projectCwd, executionDirectory: directory, url: pr.url, selection: { number }, previousHead, waitForPreviousHead: true,
    headBranch: pr.headRefName, baseBranch: pr.baseRefName, signal: options.abortSignal, retainedExecutionDirectory: options.projectCwd,
  });
}

function getPrSyncSession(
  prSyncSessionStore: Map<number, PrSyncSession>,
  projectCwd: string,
  prNumber: number,
  headRefName: string,
): PrSyncSession {
  return acquirePrSyncSession(prSyncSessionStore, projectCwd, prNumber, headRefName);
}

export async function syncWithRootEffect(
  options: SystemStepServicesWithPrSummary,
  payload: { pr: number },
): Promise<Record<string, unknown>> {
  if (options.prExecutionContext) return syncPrCloneEffect(options, payload, false);
  const pr = fetchPrContext(options.projectCwd, payload.pr, options.gitProvider);
  const baseRefName = pr.baseRefName;
  if (!baseRefName) {
    return { success: false, failed: true, conflicted: false, error: 'PR base branch is not available' };
  }

  const prSyncSessionStore = resolvePrSyncSessionStore(options.runtimeState);
  let retainSession = false;
  try {
    const session = getPrSyncSession(prSyncSessionStore, options.projectCwd, payload.pr, pr.headRefName);
    const worktreePath = session.worktreePath;

    try {
      updatePrHeadBranch(options.projectCwd, worktreePath, pr.headRefName);
      fetchRemoteBranch(options.projectCwd, worktreePath, baseRefName);
      mergeBaseBranch(worktreePath, baseRefName);
    } catch (error) {
      const detail = getCommandErrorDetail(error);
      if (isMergeConflictError(error)) {
        const abortError = abortMerge(worktreePath);
        if (abortError) {
          return {
            success: false,
            failed: true,
            conflicted: false,
            error: appendSecondaryError(detail, 'merge abort failed', abortError),
          };
        }
        retainSession = options.runtimeState !== undefined;
        return { success: false, failed: false, conflicted: true, error: detail };
      }
      return { success: false, failed: true, conflicted: false, error: detail };
    }

    try {
      await pushAndSummarizeSyncedPr(options, worktreePath, payload.pr, pr);
      return { success: true, failed: false, conflicted: false };
    } catch (error) {
      return { success: false, failed: true, conflicted: false, error: String(error) };
    }
  } catch (error) {
    return { success: false, failed: true, conflicted: false, error: getCommandErrorDetail(error) };
  } finally {
    if (!retainSession) {
      releasePrSyncSession(prSyncSessionStore, payload.pr);
    }
  }
}

export async function resolveConflictsWithAiEffect(
  options: SystemStepServicesWithPrSummary,
  payload: { pr: number },
): Promise<Record<string, unknown>> {
  if (options.prExecutionContext) return syncPrCloneEffect(options, payload, true);
  const pr = fetchPrContext(options.projectCwd, payload.pr, options.gitProvider);
  const baseRefName = pr.baseRefName;
  if (!baseRefName) {
    return { success: false, failed: true, conflicted: false, error: 'PR base branch is not available' };
  }

  const prSyncSessionStore = resolvePrSyncSessionStore(options.runtimeState);
  try {
    const session = getPrSyncSession(prSyncSessionStore, options.projectCwd, payload.pr, pr.headRefName);
    const worktreePath = session.worktreePath;

    let hasConflict = false;
    let retriedAfterAbort = false;
    while (true) {
      try {
        updatePrHeadBranch(options.projectCwd, worktreePath, pr.headRefName);
        fetchRemoteBranch(options.projectCwd, worktreePath, baseRefName);
        mergeBaseBranch(worktreePath, baseRefName);
        break;
      } catch (error) {
        if (isMergeConflictError(error)) {
          hasConflict = true;
          break;
        }
        if (!retriedAfterAbort && isMergeInProgressError(error)) {
          const abortError = abortMerge(worktreePath);
          if (abortError) {
            return {
              success: false,
              failed: true,
              conflicted: false,
              error: appendSecondaryError(getCommandErrorDetail(error), 'merge abort failed', abortError),
            };
          }
          retriedAfterAbort = true;
          continue;
        }
        return { success: false, failed: true, conflicted: false, error: getCommandErrorDetail(error) };
      }
    }

    if (!hasConflict) {
      try {
        await pushAndSummarizeSyncedPr(options, worktreePath, payload.pr, pr);
        return { success: true, failed: false, conflicted: false };
      } catch (error) {
        return { success: false, failed: true, conflicted: false, error: String(error) };
      }
    }

    let conflictFiles: ReturnType<typeof captureSyncConflictFiles>;
    let env: NodeJS.ProcessEnv;
    try {
      env = await buildSafeGitEnvironment(worktreePath, { allowGitHooks: false, allowGitFilters: false });
      conflictFiles = captureSyncConflictFiles(worktreePath, env);
    } catch (error) {
      const abortError = abortMerge(worktreePath);
      return {
        success: false, failed: true, conflicted: true,
        error: abortError
          ? appendSecondaryError(getCommandErrorDetail(error), 'merge abort failed', abortError)
          : getCommandErrorDetail(error),
      };
    }
    const response = await runSyncConflictResolver({
      projectCwd: options.projectCwd,
      cwd: worktreePath,
      originalInstruction: options.task,
      ...(options.createProviderStream === undefined ? {} : { createProviderStream: options.createProviderStream }),
    });

    if (response.status !== 'done') {
      const abortError = abortMerge(worktreePath);
      const responseError = response.error ?? 'AI conflict resolution failed';
      return {
        success: false,
        failed: true,
        conflicted: true,
        error: abortError
          ? appendSecondaryError(responseError, 'merge abort failed', abortError)
          : responseError,
      };
    }

    try {
      conflictFiles.validateAndStage();
      execFileSync('git', ['commit', '--no-verify', '--no-edit'], { cwd: worktreePath, env, stdio: 'pipe' });
    } catch (error) {
      const abortError = abortMerge(worktreePath);
      return {
        success: false, failed: true, conflicted: true,
        error: abortError
          ? appendSecondaryError(getCommandErrorDetail(error), 'merge abort failed', abortError)
          : getCommandErrorDetail(error),
      };
    }

    try {
      await pushAndSummarizeSyncedPr(options, worktreePath, payload.pr, pr);
    } catch (error) {
      return { success: false, failed: true, conflicted: false, error: getCommandErrorDetail(error) };
    }

    return { success: true, failed: false, conflicted: false };
  } catch (error) {
    return { success: false, failed: true, conflicted: false, error: getCommandErrorDetail(error) };
  } finally {
    releasePrSyncSession(prSyncSessionStore, payload.pr);
  }
}
