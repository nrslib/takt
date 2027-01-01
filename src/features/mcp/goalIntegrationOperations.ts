import { checkGoalCompletion, completeGoal, integrateGoalTask, reopenGoal, updateGoalBranches } from '../../infra/goals/integration.js';
import { resolveConfigValue } from '../../infra/config/index.js';
import { ensureManagerRun } from '../manager/autoRun.js';
import { appendGoalWorkLog } from '../../infra/goals/workLog.js';
import { mergeGoalPr } from '../manager/mergeGoalPr.js';
import { GoalStore } from '../../infra/goals/store.js';
import type { Goal } from '../../infra/goals/schema.js';
import type { McpOperationDependencies } from './operations.js';
import { goalWrite } from './goalWrite.js';
import { integrationSummary } from './goalResponse.js';
import type { CompleteGoalInput, GoalIdentityInput, MergeGoalTaskInput, MergeGoalPrInput, ReopenGoalInput, UpdateGoalBranchesInput } from './schemas.js';

function presentGoalIntegration(result: Record<string, unknown> & { goal: Goal }) {
  return { response: integrationSummary(result), savedGoal: result.goal };
}

export function mergeTaktGoalTask(input: MergeGoalTaskInput, deps: McpOperationDependencies, signal: AbortSignal) {
  return goalWrite(input, deps, signal, ({ policy, preserveGoalWorktree }) => integrateGoalTask(
    input.cwd, input.goalId, input.taskName, input.expectedSha, signal, policy, resolveConfigValue(input.cwd, 'language'), preserveGoalWorktree,
  ), 'Goal integration failed', 'integrate', ({ previousGoal, ...result }) => ({
    ...presentGoalIntegration(result), previousGoal,
  }));
}

export function completeTaktGoal(input: CompleteGoalInput, deps: McpOperationDependencies, signal: AbortSignal) {
  return goalWrite(input, deps, signal, ({ policy, mainMerge }) => completeGoal(
    input.cwd, input.goalId, input.expectedSha, input.summary, mainMerge, signal, policy, input.humanChecks, resolveConfigValue(input.cwd, 'language'),
  ), 'Goal integration failed', 'complete', presentGoalIntegration);
}

export async function mergeTaktGoalPr(input: MergeGoalPrInput, deps: McpOperationDependencies, signal: AbortSignal) {
  let enqueued = false;
  try {
    return await goalWrite(input, deps, signal, async () => {
      const store = new GoalStore(input.cwd);
      const goal = await store.get(input.goalId);
      if (goal.status !== 'awaiting_merge' || goal.completion === undefined) throw new Error('Goal is not awaiting a merge');
      if (goal.pullRequest?.number !== input.prNumber) throw new Error('PR number does not match the saved goal PR');
      signal.throwIfAborted();
      const result = await mergeGoalPr(input.cwd, goal, input.until, signal);
      enqueued = true;
      await store.update(goal.id, (current) => appendGoalWorkLog(current, {
        summary: `Submitted ${result.taskName} for PR #${input.prNumber} (until: ${input.until})`,
      }));
      return result;
    }, 'Goal PR merge failed', 'merge_pr');
  } finally {
    if (enqueued) await ensureManagerRun(input.cwd);
  }
}

export function checkTaktGoalCompletion(input: GoalIdentityInput, deps: McpOperationDependencies, signal: AbortSignal) {
  return goalWrite(input, deps, signal, async ({ policy }) => integrationSummary(await checkGoalCompletion(input.cwd, input.goalId, signal, policy)), 'Goal integration failed', 'check_completion');
}

export function reopenTaktGoal(input: ReopenGoalInput, deps: McpOperationDependencies, signal: AbortSignal) {
  return goalWrite(input, deps, signal, async () => integrationSummary(await reopenGoal(
    input.cwd, input.goalId, input.reason, signal,
  )), 'Goal reopen failed', 'reopen');
}

export function updateTaktGoalBranches(input: UpdateGoalBranchesInput, deps: McpOperationDependencies, signal: AbortSignal) {
  return goalWrite(input, deps, signal, async () => integrationSummary(await updateGoalBranches(
    input.cwd, input.goalId, input.integrationBranch, input.reason, signal,
  )), 'Goal branch correction failed', 'update_branches');
}
