import { z } from 'zod/v4';
import type { CommandPort, IoOptions } from '../../../core/daemon/io.js';
import { ProjectSummaryHeadSchema } from '../../../core/worker-pool/projectProtocol.js';
import { assertGitHubPullRequestTarget, parseGitHubPullRequestTarget } from '../../../infra/github/pull-request-target.js';
import { WatchObservations, type WatchTarget } from './observations.js';
import { withManagerGithubAccount } from '../githubAccount.js';
import { buildChildProcessEnv } from '../../../shared/utils/child-process-env.js';

export interface PullRequestWatchTarget extends WatchTarget {
  repositoryDirectory: string;
  goalId: string;
  awaitingMerge: boolean;
  pendingHead?: string;
  paused: boolean;
  goalFinished: boolean;
  number: number;
  url: string;
  headBranch: string;
  baseBranch: string;
}

const ResponseSchema = z.object({
  number: z.number().int().positive(), url: z.url(), state: z.enum(['OPEN', 'MERGED', 'CLOSED']),
  headRefName: z.string(), baseRefName: z.string(),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
  headRefOid: z.unknown().optional(),
});

export async function observePullRequest(target: PullRequestWatchTarget, command: CommandPort,
  observations: WatchObservations, options: IoOptions, configDirectory: string): Promise<string | undefined> {
  options.signal.throwIfAborted();
  if (!target.goalFinished && !target.paused && !target.awaitingMerge) {
    await observations.normal(target, 'pr_changed');
    await observations.normal(target, 'pr_mismatch');
    await observations.normal(target, 'pr_conflicting');
  }
  return withManagerGithubAccount(configDirectory, target.conversationId,
    () => observeAssignedPullRequest(target, command, observations, options), options.signal);
}

async function observeAssignedPullRequest(target: PullRequestWatchTarget, command: CommandPort,
  observations: WatchObservations, options: IoOptions): Promise<string | undefined> {
  const published = parseGitHubPullRequestTarget(target.url);
  const notify = target.awaitingMerge && !target.paused && !target.goalFinished;
  let mismatch: string | undefined;
  if (published.number !== target.number) mismatch = 'Saved PR number differs from its URL';
  else {
    const result = await command.run({ executable: 'gh',
      args: ['pr', 'view', published.url, '--json', 'number,url,state,headRefName,baseRefName,mergeable,headRefOid'],
      cwd: target.repositoryDirectory, env: buildChildProcessEnv(), maxOutputBytes: 16 * 1024,
    }, options);
    options.signal.throwIfAborted();
    if (result.code !== 0 || result.signal !== null || result.truncated) throw new Error('PR observation is unavailable');
    const response = ResponseSchema.parse(JSON.parse(Buffer.from(result.stdout).toString('utf8')));
    try { assertGitHubPullRequestTarget(response.url, published); }
    catch { mismatch = 'Returned PR repository or URL differs from the saved PR'; }
    if (response.number !== target.number || response.headRefName !== target.headBranch || response.baseRefName !== target.baseBranch) {
      mismatch = 'Returned PR number or branches differ from the saved PR';
    }
    if (mismatch === undefined) {
      const head = ProjectSummaryHeadSchema.safeParse(response.headRefOid).data;
      // An unassociated PR is evidence for this submission only after its reviewed HEAD becomes visible.
      if (target.pendingHead !== undefined && head !== target.pendingHead) return undefined;
      if (!notify) return response.state === 'OPEN' ? head : undefined;
      await observations.normal(target, 'pr_mismatch');
      if (response.state === 'OPEN') {
        await observations.normal(target, 'pr_changed');
        if (response.mergeable === 'CONFLICTING') {
          await observations.abnormal(target, { ...observations.evidence(target), kind: 'pr_conflicting',
            repositoryDirectory: target.repositoryDirectory, goalId: target.goalId, url: target.url });
        } else if (response.mergeable === 'MERGEABLE') {
          await observations.normal(target, 'pr_conflicting');
        }
        return head;
      }
      await observations.normal(target, 'pr_conflicting');
      await observations.abnormal(target, { ...observations.evidence(target), kind: 'pr_changed',
        repositoryDirectory: target.repositoryDirectory, goalId: target.goalId, url: target.url, state: response.state });
      return;
    }
  }
  if (!notify) return;
  await observations.abnormal(target, { ...observations.evidence(target), kind: 'pr_mismatch',
    repositoryDirectory: target.repositoryDirectory, goalId: target.goalId, url: target.url, reason: mismatch });
  return undefined;
}
