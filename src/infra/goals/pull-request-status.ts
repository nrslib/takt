import { fetchPrMergeStatus, type PrMergeStatus } from '../github/pr-status.js';
import { parseGitHubPullRequestTarget } from '../github/pull-request-target.js';
import type { Goal } from './schema.js';
import { GithubAccountUnavailableError } from '../github/account-context.js';

export type GoalPullRequestStatus =
  | { status: 'unavailable' | 'mismatch' }
  | { status: 'available'; pullRequest: PrMergeStatus };

type GoalPullRequestReference = Pick<Goal, 'pullRequest'> & Partial<Pick<Goal, 'status' | 'completion'>>;

export function goalPullRequestForStatus(goal: GoalPullRequestReference): Goal['pullRequest'] {
  return goal.pullRequest ?? (goal.status === 'awaiting_merge' ? goal.completion?.pendingPullRequestBody : undefined);
}

export async function readGoalPullRequestStatus(
  cwd: string, goal: GoalPullRequestReference & Pick<Goal, 'branch' | 'integrationBranch'>, signal: AbortSignal | undefined,
): Promise<GoalPullRequestStatus | undefined> {
  signal?.throwIfAborted();
  const reference = goalPullRequestForStatus(goal);
  if (reference === undefined) return undefined;
  const pendingHead = goal.pullRequest === undefined ? goal.completion?.goalSha : undefined;
  try {
    const target = parseGitHubPullRequestTarget(reference.url);
    if (target.number !== reference.number) return { status: 'mismatch' };
    const pullRequest = await fetchPrMergeStatus(target, cwd, pendingHead === undefined ? { signal } : { signal, includeHead: true });
    signal?.throwIfAborted();
    if (pullRequest.headRefName !== goal.branch || pullRequest.baseRefName !== goal.integrationBranch
      || (pendingHead !== undefined && pullRequest.headRefOid !== pendingHead)) {
      return { status: 'mismatch' };
    }
    return { status: 'available', pullRequest };
  } catch (error) {
    if (error instanceof GithubAccountUnavailableError) throw error;
    signal?.throwIfAborted();
    // PRを確認できない場合も、完成確認では従来の内容比較を使う。
    return { status: 'unavailable' };
  }
}
