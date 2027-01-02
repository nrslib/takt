/**
 * Shared post-execution logic: auto-commit, push, and PR creation.
 *
 * Used by taskExecution (takt run / watch path) and
 * instructBranch (takt list).
 */

import type { PullRequestContext } from '../../../core/workflow/pr-context.js';
import { PR_STATUS_TIMEOUT_MS } from '../../../core/workflow/system/pr-execution-context.js';
import { resolveConfigValue } from '../../../infra/config/index.js';
import { observeRemoteHeadBeforePush } from '../../../infra/goals/git-command.js';
import { autoCommitAndPush } from '../../../infra/task/index.js';
import { runGitCommandAbortable } from '../../../infra/task/clone-exec.js';
import { pushBranch } from '../../../infra/task/git.js';
import { GIT_TRACE2_DISABLED } from '../../../infra/task/git-environment-settings.js';
import { info, error, success } from '../../../shared/ui/index.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { buildChildProcessEnv } from '../../../shared/utils/child-process-env.js';
import { toLocalBranchRef } from '../../../shared/utils/gitBranchValidation.js';
import {
  buildPrBody,
  buildTaktManagedPrOptions,
  createPullRequestSafely,
  getGitProvider,
  stripTaktManagedPrMarker,
} from '../../../infra/git/index.js';
import type { ExistingPr, Issue, CreatePrResult, GitProvider } from '../../../infra/git/index.js';
import { observeExistingPrSummary, prSummaryUpdateOptions, savePublishedPrSummary,
  type PrSummaryObservation } from '../../../infra/pr-summary/service.js';
import type { RunSummarySource } from '../../../infra/pr-summary/evidence.js';
import { verifySummaryPrTarget } from '../../../infra/pr-summary/target.js';
import type { ExecuteTaskOptions, WorkflowExecutionEventSink } from './types.js';
import { readPrivateFileState, writePrivateFile } from '../../../shared/utils/private-file.js';
import { prepareLoopAnalysisReportForPublication } from './loopAnalysisReportPublication.js';
import { runLinkedMergeSafely } from '../../merge/index.js';
import { runLinkedCacciaSafely } from '../../caccia/linked.js';

const log = createLogger('postExecution');

const AUTO_COMMIT_FAILURE_MESSAGE = 'Auto-commit failed before PR creation.';
const LOCAL_PUSH_FAILURE_MESSAGE = 'Push to main repo failed after commit creation.';
const ORIGIN_PUSH_FAILURE_MESSAGE = 'Failed to push branch to origin.';
const PR_COMMENT_FAILURE_MESSAGE = 'Failed to update pull request comment.';
const PR_CREATION_FAILURE_MESSAGE = 'Failed to create pull request.';


export interface PostExecutionOptions {
  workflowHasCaccia?: boolean;
  goalId?: string;
  execCwd: string;
  projectCwd: string;
  task: string;
  parentTaskName?: string;
  branch?: string;
  baseBranch?: string;
  shouldCreatePr: boolean;
  managedPr?: boolean;
  shouldPublishBranchToOrigin?: boolean;
  prContext?: PullRequestContext;
  draftPr: boolean;
  workflowIdentifier?: string;
  issues?: Issue[];
  orderContent?: string;
  summaryRun?: RunSummarySource;
  repo?: string;
  outputMode?: ExecuteTaskOptions['outputMode'];
  eventSink?: WorkflowExecutionEventSink;
  taskPrefix?: ExecuteTaskOptions['taskPrefix'];
  taskColorIndex?: ExecuteTaskOptions['taskColorIndex'];
  taskDisplayLabel?: ExecuteTaskOptions['taskDisplayLabel'];
  gitProvider?: GitProvider;
  abortSignal?: AbortSignal;
}

export interface PostExecutionResult {
  prUrl?: string;
  prFailed?: boolean;
  prError?: string;
  taskFailed?: boolean;
  taskError?: string;
}

export interface CommentLoopAnalysisReportOptions {
  projectCwd: string;
  branch: string;
  reportPath: string;
  sourceRunSlug: string;
  gitProvider?: GitProvider;
}

export async function commentLoopAnalysisReportOnPr(
  options: CommentLoopAnalysisReportOptions,
): Promise<ExistingPr | undefined> {
  const gitProvider = options.gitProvider ?? getGitProvider();
  const existingPr = gitProvider.findExistingPr(options.branch, options.projectCwd);
  if (existingPr === undefined) {
    return undefined;
  }

  const snapshot = readPrivateFileState(options.reportPath);
  if (!('content' in snapshot)) {
    throw new Error('Loop analysis report is no longer available');
  }
  const report = snapshot.content.toString('utf8');
  const publishedReport = prepareLoopAnalysisReportForPublication(report, options.sourceRunSlug);
  if (publishedReport !== report) {
    writePrivateFile(options.reportPath, publishedReport);
  }
  const result = gitProvider.commentOnPr(existingPr.number, publishedReport, options.projectCwd);
  if (!result.success) {
    throw new Error(result.error ?? PR_COMMENT_FAILURE_MESSAGE);
  }
  return existingPr;
}

async function observePrReviewOrigin(options: PostExecutionOptions): Promise<PrSummaryObservation | undefined> {
  const { projectCwd, prContext, branch, abortSignal } = options;
  if (prContext === undefined || branch !== prContext.headBranch) return;
  try {
    if (abortSignal?.aborted || resolveConfigValue(projectCwd, 'prSummary')?.enabled === false) return;
    const provider = options.gitProvider ?? getGitProvider();
    if (provider.fetchPrDetails === undefined) return;
    const deadline = AbortSignal.timeout(PR_STATUS_TIMEOUT_MS);
    const signal = abortSignal === undefined ? deadline : AbortSignal.any([abortSignal, deadline]);
    const details = await provider.fetchPrDetails(prContext.prNumber, projectCwd, signal);
    if (details.prUrl === undefined || details.number !== prContext.prNumber
      || details.headBranch !== branch || details.baseBranch !== prContext.baseBranch) return;
    const target = verifySummaryPrTarget(projectCwd, details.prUrl, { number: prContext.prNumber });
    const env = { ...buildChildProcessEnv(), ...GIT_TRACE2_DISABLED, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GCM_INTERACTIVE: '0' };
    const { stdout } = await runGitCommandAbortable(projectCwd, ['remote', 'get-url', '--push', '--all', 'origin'], signal, env);
    const pushUrls = stdout.trimEnd().split(/\r?\n/u);
    if (pushUrls.length !== details.headRepositoryPushUrls.length
      || pushUrls.some((url, index) => url !== details.headRepositoryPushUrls[index])) return;

    const head = await observeRemoteHeadBeforePush(projectCwd, pushUrls, toLocalBranchRef(branch), { signal, env });
    if (head === undefined) return;
    return { url: target.url, number: target.number, head, headBranch: branch, baseBranch: details.baseBranch };
  } catch (cause) {
    log.warn('Could not observe the PR review branch before publication', {
      kind: cause instanceof Error ? cause.name : 'UnknownError',
    });
    return undefined;
  }
}

/**
 * Auto-commit, push, and optionally create a PR after successful task execution.
 */
export async function postExecutionFlow(options: PostExecutionOptions): Promise<PostExecutionResult> {
  const { execCwd, projectCwd, task, branch, shouldCreatePr, shouldPublishBranchToOrigin,
    outputMode, abortSignal } = options;
  const emitStatusLog = outputMode !== 'silent';

  const commitResult = await autoCommitAndPush(execCwd, task, projectCwd, branch);
  if (commitResult.commitHash) {
    if (emitStatusLog) {
      success(`Auto-committed: ${commitResult.commitHash}`);
    }
  } else if (!commitResult.success) {
    log.error('Auto-commit failed before PR handling', {
      outcome: AUTO_COMMIT_FAILURE_MESSAGE,
    });
    if (emitStatusLog) {
      error(AUTO_COMMIT_FAILURE_MESSAGE);
    }
    return { taskFailed: true, taskError: AUTO_COMMIT_FAILURE_MESSAGE };
  }

  if (commitResult.localPushFailed) {
    log.error('Local push failed for task', {
      outcome: LOCAL_PUSH_FAILURE_MESSAGE,
    });
    if (emitStatusLog) {
      error(LOCAL_PUSH_FAILURE_MESSAGE);
    }
    return { taskFailed: true, taskError: LOCAL_PUSH_FAILURE_MESSAGE };
  }

  const head = commitResult.publishedHead;
  if (head && branch && (shouldPublishBranchToOrigin === true || shouldCreatePr)) {
    let previousSummary: PrSummaryObservation | undefined;
    if (options.goalId === undefined) {
      if (!shouldCreatePr) {
        previousSummary = await observePrReviewOrigin(options);
      } else if (options.summaryRun !== undefined) {
        previousSummary = await observeExistingPrSummary(projectCwd, () => (options.gitProvider ?? getGitProvider()).findExistingPr(branch, projectCwd),
          { headBranch: branch, baseBranch: options.baseBranch, signal: abortSignal });
      }
    }
    abortSignal?.throwIfAborted();
    try {
      pushBranch(projectCwd, branch);
    } catch (pushError) {
      const pushDetail = getErrorMessage(pushError);
      log.error('Push to origin failed after root branch materialization', {
        branch,
        outcome: ORIGIN_PUSH_FAILURE_MESSAGE,
        error: pushDetail,
      });
      const pushFailureMessage = [
        'Workflow completed, but publishing failed. Local results are preserved.',
        `Branch: ${branch}`,
        `Commit: ${commitResult.publishedHead}`,
        'Remote: origin',
        `${ORIGIN_PUSH_FAILURE_MESSAGE} ${pushDetail}`.trim(),
        'TAKT does not prompt for Git HTTPS credentials.',
        shouldCreatePr
          ? 'Fix authentication or the push error, then retry with Create PR in takt list.'
          : 'Fix authentication or the push error, then retry git push for the branch shown above to origin from the project repository.',
      ].join('\n');
      if (emitStatusLog) {
        error(pushFailureMessage);
      }
      return { prFailed: true, prError: pushFailureMessage };
    }
    if (shouldCreatePr) {
      return publishTaskPullRequest({ ...options, branch, summaryCommit: {
        executionDirectory: execCwd, head, previousSummary,
      } });
    }
    if (previousSummary !== undefined && previousSummary.head !== head) {
      await savePublishedPrSummary({
        cwd: projectCwd, executionDirectory: execCwd, url: previousSummary.url, selection: { number: previousSummary.number },
        head, run: options.summaryRun, signal: abortSignal,
        ...prSummaryUpdateOptions(previousSummary, previousSummary, head),
      });
    }
  }

  return {};
}

type PullRequestPublicationOptions = Omit<PostExecutionOptions, 'execCwd' | 'shouldCreatePr' | 'shouldPublishBranchToOrigin' | 'prContext'> & {
  branch: string;
  summaryCommit?: { executionDirectory: string; head: string; previousSummary?: PrSummaryObservation };
};

/** Publish PR metadata after the caller has committed and pushed the branch. */
export async function publishTaskPullRequest(options: PullRequestPublicationOptions): Promise<PostExecutionResult> {
  const { projectCwd, task, branch, baseBranch, managedPr, draftPr, workflowIdentifier,
    issues, orderContent, repo, outputMode, gitProvider, abortSignal } = options;
  const emitStatusLog = outputMode !== 'silent';
  const display = {
    ...(options.eventSink === undefined ? {} : { eventSink: options.eventSink }),
    outputMode: outputMode ?? 'terminal',
    taskPrefix: options.taskPrefix,
    taskColorIndex: options.taskColorIndex,
    taskDisplayLabel: options.taskDisplayLabel,
  };
  abortSignal?.throwIfAborted();
  const resolvedGitProvider = gitProvider ?? getGitProvider();
  const report = workflowIdentifier ? `Workflow \`${workflowIdentifier}\` completed successfully.` : 'Task completed successfully.';
  const existingPr = resolvedGitProvider.findExistingPr(branch, projectCwd);
  const summarize = async (url: string, selection: { number?: number; repo?: string }, existing?: ExistingPr) => {
    if (options.summaryCommit === undefined || options.summaryRun === undefined || options.goalId !== undefined) return;
    const { executionDirectory, head, previousSummary } = options.summaryCommit;
    const update = existing === undefined ? {} : prSummaryUpdateOptions(previousSummary, existing, head);
    await savePublishedPrSummary({ cwd: projectCwd, executionDirectory,
      url, selection, head, headBranch: branch, baseBranch, run: options.summaryRun, signal: abortSignal, ...update });
  };
  const prBody = stripTaktManagedPrMarker(buildPrBody(issues, report, orderContent));
  if (existingPr) {
    abortSignal?.throwIfAborted();
    const commentResult = resolvedGitProvider.commentOnPr(existingPr.number, prBody, projectCwd);
    await summarize(existingPr.url, { number: existingPr.number }, existingPr);
    if (commentResult.success) {
      if (emitStatusLog) {
        success(`PR updated with comment: ${existingPr.url}`);
      }
      if (options.goalId === undefined) {
        await runLinkedCacciaSafely(projectCwd, existingPr.url, options.workflowHasCaccia, abortSignal, display);
        await runLinkedMergeSafely(projectCwd, existingPr.url, abortSignal, display, options.parentTaskName);
      }
      return { prUrl: existingPr.url };
    } else {
      log.error('PR comment failed', {
        prNumber: existingPr.number,
        outcome: PR_COMMENT_FAILURE_MESSAGE,
      });
      if (emitStatusLog) {
        error(PR_COMMENT_FAILURE_MESSAGE);
      }
      return { prFailed: true, prError: PR_COMMENT_FAILURE_MESSAGE };
    }
  } else {
    if (emitStatusLog) {
      info('Creating pull request...');
    }
    const firstIssue = issues?.[0];
    const issuePrefix = firstIssue ? `[#${firstIssue.number}] ` : '';
    const truncatedTask = task.length > 100 - issuePrefix.length ? `${task.slice(0, 100 - issuePrefix.length - 3)}...` : task;
    const prTitle = issuePrefix + truncatedTask;
    abortSignal?.throwIfAborted();
    const prResult: CreatePrResult = createPullRequestSafely(resolvedGitProvider, {
      branch,
      title: prTitle,
      ...(managedPr === true ? buildTaktManagedPrOptions(prBody) : { body: prBody }),
      base: baseBranch,
      repo,
      draft: draftPr,
    }, projectCwd);
    if (prResult.success) {
      if (emitStatusLog) {
        success(`PR created: ${prResult.url}`);
      }
      if (prResult.url && options.goalId === undefined) {
        await summarize(prResult.url, { repo });
        await runLinkedCacciaSafely(projectCwd, prResult.url, options.workflowHasCaccia, abortSignal, display);
        await runLinkedMergeSafely(projectCwd, prResult.url, abortSignal, display, options.parentTaskName);
      }
      return { prUrl: prResult.url };
    } else {
      const detailedPrError = prResult.error
        ? `${PR_CREATION_FAILURE_MESSAGE} ${prResult.error}`
        : PR_CREATION_FAILURE_MESSAGE;
      log.error('PR creation failed', {
        branch,
        baseBranch,
        outcome: detailedPrError,
      });
      if (emitStatusLog) {
        error(detailedPrError);
      }
      return { prFailed: true, prError: detailedPrError };
    }
  }
}
