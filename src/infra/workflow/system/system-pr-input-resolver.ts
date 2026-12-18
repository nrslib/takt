import type {
  WorkflowPrListWhere,
  WorkflowState,
  WorkflowSystemInput,
} from '../../../core/models/types.js';
import { stringifyWorkflowPrListWhere } from '../../../core/models/workflow-types.js';
import type {
  SystemStepGitProvider,
  SystemStepInputResolutionContext,
  SystemStepPrListItem,
  SystemStepServicesOptions,
} from '../../../core/workflow/system/system-step-services.js';
import { PR_STATUS_TIMEOUT_MS, PrHeadObservationMismatchError, PrStatusTimeoutError,
  type PrStatus, type PrStatusFetchOptions } from '../../../core/workflow/system/pr-execution-context.js';
import { getGitProvider } from '../../git/index.js';
import { hasCodeRabbitReviewThreads } from '../../github/pr.js';
import { parseGitHubPullRequestTarget } from '../../github/pull-request-target.js';
import { fetchOpenPrList } from './system-git-context.js';
import { matchesPrWhere } from '../../../core/workflow/system/pr-matcher.js';
import { prCiStatusOptions } from './system-pr-ci.js';
import { ciAccepted, ciWaitFinished, isMergeStatePending } from '../../../core/workflow/system/pr-ci-policy.js';
import {
  getCachedCandidateSnapshot,
  readPreviousSelectedNumber,
  selectNextCandidate,
} from './system-selection-helpers.js';

function preparedPrStatus(
  status: PrStatus,
  preparedHeadSha: string | undefined,
  state: WorkflowState | undefined,
) {
  const preparedWithoutSync = (preparedHeadSha !== undefined || state?.stepIterations.has('wait_prepared_ci') === true)
    && state?.effectResults.has('sync') !== true;
  return {
    preparedWithoutSync,
    preparedHeadMatches: status.headSha === preparedHeadSha,
    preparedMergeStatePending: preparedWithoutSync && isMergeStatePending(status),
    preparedNeedsSync: preparedWithoutSync && (status.mergeable === 'CONFLICTING'
      || status.mergeStateStatus === 'DIRTY' || status.mergeStateStatus === 'BEHIND'),
    preparedMergeable: status.mergeable === 'MERGEABLE' && !status.merged
      && ['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(status.mergeStateStatus)
      && ['', 'APPROVED'].includes(status.reviewDecision),
  };
}

function shouldRecheckCaccia(status: PrStatus, state: WorkflowState | undefined, cacciaStepName: string): boolean {
  if (!ciAccepted(status.ci) || !ciWaitFinished(status.ci) || status.ci.rerunHeadChange !== undefined) return false;
  if ((status.mergeable !== 'MERGEABLE' && status.mergeable !== 'BEHIND')
    || status.reviewDecision === 'CHANGES_REQUESTED') return false;
  const result = state?.effectResults.get(cacciaStepName)?.caccia;
  if (typeof result !== 'object' || result === null || !('headSha' in result) || !('outcome' in result)) {
    throw new Error(`Missing Caccia result from step ${cacciaStepName} for pr_status recheck`);
  }
  return status.headSha === result.headSha && (result.outcome === 'success'
    || (result.outcome === 'skipped' && 'skipReason' in result && result.skipReason === 'no_review_threads'));
}

export function resolvePrStatusInput(
  options: SystemStepServicesOptions,
  input: Extract<WorkflowSystemInput, { type: 'pr_status' }>,
  state: WorkflowState | undefined,
  fetchOptions: PrStatusFetchOptions,
) {
  const context = options.prExecutionContext;
  if (!context) throw new Error('pr_status requires PR execution context');
  const provider = options.gitProvider ?? getGitProvider();
  if (!provider.fetchPrStatus) throw new Error('PR status is not supported by this Git provider');
  const fetchStatus = provider.fetchPrStatus.bind(provider, context.prNumber, options.projectCwd);
  const ciMode = context.ci ?? 'auto';
  const statusOptions = prCiStatusOptions(input, state, { ...fetchOptions, ci: ciMode });
  return fetchStatus(statusOptions).then(async (value) => {
    const cacciaStep = input.recheck_caccia_from;
    let status = value;
    let prepared = preparedPrStatus(status, context.preparedHeadSha, state);
    let hasLateCodeRabbitReviewThreads = false;
    if (cacciaStep !== undefined && !prepared.preparedNeedsSync && !prepared.preparedMergeStatePending
      && shouldRecheckCaccia(status, state, cacciaStep)) {
      const target = context.prUrl === undefined ? undefined : parseGitHubPullRequestTarget(context.prUrl);
      const deadlineAt = Date.now() + (fetchOptions.timeoutMs ?? PR_STATUS_TIMEOUT_MS);
      try {
        hasLateCodeRabbitReviewThreads = await hasCodeRabbitReviewThreads(
          context.prNumber, options.projectCwd, value.headSha, fetchOptions.signal, target, deadlineAt,
        );
      } catch (error) {
        fetchOptions.signal?.throwIfAborted();
        if (!(error instanceof PrHeadObservationMismatchError)) throw error;
        const timeoutMs = deadlineAt - Date.now();
        if (timeoutMs <= 0) throw new PrStatusTimeoutError();
        status = await fetchStatus({ ...statusOptions, timeoutMs });
        prepared = preparedPrStatus(status, context.preparedHeadSha, state);
        // The status endpoint may still report the old head after the thread endpoint sees the new one.
        if (status.headSha === value.headSha) throw new PrStatusTimeoutError();
      }
    }
    return { ...status, ci: { ...status.ci, none: status.ci.none === true, skipped: status.ci.skipped === true },
      ...prepared, ciMode, ciWaitFinished: ciWaitFinished(status.ci), ciAccepted: ciAccepted(status.ci),
      mergeStatePending: isMergeStatePending(status),
      rerunHeadChanged: status.ci.rerunHeadChange !== undefined,
      rerunHeadChangeReason: status.ci.rerunHeadChange?.reason ?? '',
      ...(cacciaStep === undefined ? {} : { hasLateCodeRabbitReviewThreads }) };
  });
}


function listMatchingPrs(
  projectCwd: string,
  where: WorkflowPrListWhere | undefined,
  gitProvider?: SystemStepGitProvider,
): SystemStepPrListItem[] {
  const openPrs = fetchOpenPrList(projectCwd, gitProvider);
  const filtered = openPrs.filter((pr) => matchesPrWhere(pr, where));
  filtered.sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  return filtered;
}

function getPrCandidateSnapshot(
  projectCwd: string,
  where: WorkflowPrListWhere | undefined,
  gitProvider: SystemStepGitProvider | undefined,
  resolutionContext?: SystemStepInputResolutionContext,
): SystemStepPrListItem[] {
  const cacheKey = `pr_candidates:${stringifyWorkflowPrListWhere(where)}`;
  return getCachedCandidateSnapshot(
    cacheKey,
    () => listMatchingPrs(projectCwd, where, gitProvider),
    resolutionContext,
  );
}

function toPrSummary({
  number,
  author,
  base_branch,
  head_branch,
  managed_by_takt,
  labels,
  same_repository,
  draft,
}: SystemStepPrListItem) {
  return {
    number,
    author,
    base_branch,
    head_branch,
    managed_by_takt,
    labels,
    same_repository,
    draft,
  };
}

export function resolvePrListInput(
  input: Extract<WorkflowSystemInput, { type: 'pr_list' }>,
  projectCwd: string,
  gitProvider?: SystemStepGitProvider,
  resolutionContext?: SystemStepInputResolutionContext,
) {
  return getPrCandidateSnapshot(projectCwd, input.where, gitProvider, resolutionContext).map(toPrSummary);
}

export function resolvePrSelectionInput(
  input: Extract<WorkflowSystemInput, { type: 'pr_selection' }>,
  projectCwd: string,
  gitProvider: SystemStepGitProvider | undefined,
  state: WorkflowState | undefined,
  stepName: string | undefined,
  resolutionContext?: SystemStepInputResolutionContext,
) {
  if (!state) {
    throw new Error('pr_selection requires workflow state');
  }
  if (!stepName) {
    throw new Error('pr_selection requires step name');
  }

  const candidates = getPrCandidateSnapshot(projectCwd, input.where, gitProvider, resolutionContext);
  const selectedPr = selectNextCandidate(
    candidates,
    readPreviousSelectedNumber(state, stepName, input.as),
  );
  if (!selectedPr) {
    return { exists: false };
  }

  return {
    exists: true,
    ...toPrSummary(selectedPr),
  };
}
