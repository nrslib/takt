import { parseGitHubPullRequestTarget } from '../github/pull-request-target.js';
import type { Goal } from '../goals/schema.js';
import type { WatchTask } from './taskStateReader.js';

function matchingPr(goal: Goal, task: WatchTask) {
  if (goal.status !== 'awaiting_merge' || goal.executionStatus !== 'active' || goal.pullRequest === undefined
    || task.pr_number !== goal.pullRequest.number || task.pr_url === undefined
    || task.branch !== goal.branch || task.base_branch !== goal.integrationBranch) return undefined;
  const pr = parseGitHubPullRequestTarget(goal.pullRequest.url);
  if (pr.number !== goal.pullRequest.number || parseGitHubPullRequestTarget(task.pr_url).url !== pr.url) return undefined;
  return pr;
}

export function preparedGoalTask(goal: Goal, task: WatchTask | undefined) {
  if (task?.run_slug === undefined || task.status !== 'completed' || task.merge_until !== 'prepare'
    || task.completion?.success !== true || task.completion.interrupted || task.completion.mergeOutcome !== 'prepared'
    || task.completion.preparedPrHeadSha === undefined) return undefined;
  const pr = matchingPr(goal, task);
  if (pr === undefined) return undefined;
  return { pr, head: task.completion.preparedPrHeadSha, branch: goal.branch, baseBranch: goal.integrationBranch,
    taskName: task.name, runSlug: task.run_slug };
}

export function goalPreparationHistory(goal: Goal, tasks: readonly WatchTask[]) {
  const submission = goal.completion?.goalSha;
  const heads = new Set<string>();
  let prepared: ReturnType<typeof preparedGoalTask>;
  if (submission === undefined) return { heads, prepared };
  heads.add(submission);
  for (const task of tasks) {
    if (task.goal_id !== goal.id || task.merge_task !== true) continue;
    prepared = undefined;
    const start = task.merge_clone_head_sha ?? task.merge_initial_head_sha;
    const linked = (task.merge_submission_sha === submission && start === task.merge_initial_head_sha)
      || (start !== undefined && heads.has(start)) || task.merge_retry_heads?.some((sha) => heads.has(sha));
    if (!linked) continue;
    try {
      prepared = preparedGoalTask(goal, task);
      if (prepared !== undefined) heads.add(prepared.head);
      // A push can succeed before a later check fails. Only a completed preparation is ready.
      if (task.merge_pushed_head_sha !== undefined && matchingPr(goal, task)) heads.add(task.merge_pushed_head_sha);
    } catch {
      // A malformed historical PR URL cannot establish ancestry or prevent a new task from being queued.
      continue;
    }
  }
  return { heads, prepared };
}
