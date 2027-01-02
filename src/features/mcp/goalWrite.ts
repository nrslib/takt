import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';
import { textResult } from './response.js';
import { GoalStore } from '../../infra/goals/store.js';
import type { Goal } from '../../infra/goals/schema.js';
import { isGoalPaused } from '../../infra/goals/state.js';
import { resolveManagerNotificationOptions, sendSavedGoalNotifications } from '../manager/notifications.js';
import { assertCwdAllowedByMcpRoot, errorResult, jsonResult, type McpOperationDependencies } from './operations.js';
import {
  askGoalQuestionInputSchema, completeGoalInputSchema, enqueueGoalTaskInputSchema, goalWriteInputSchema,
  mergeGoalTaskInputSchema, mergeGoalPrInputSchema, notifyGoalInputSchema, reopenGoalInputSchema, tellGoalRunInputSchema, updateGoalBranchesInputSchema, withdrawGoalQuestionInputSchema, type GoalIdentityInput,
} from './schemas.js';
import { requeueGoalTaskInputSchema, retryGoalTaskInputSchema } from './goalTaskRetrySchemas.js';
import { removeGoalTaskInputSchema } from './goalTaskRemovalSchemas.js';
import { stopGoalTaskInputSchema } from './goalTaskStopSchemas.js';

const inputSchemas = {
  enqueue: enqueueGoalTaskInputSchema, integrate: mergeGoalTaskInputSchema, complete: completeGoalInputSchema,
  question: askGoalQuestionInputSchema, notify: notifyGoalInputSchema,
  withdraw_question: withdrawGoalQuestionInputSchema, check_completion: goalWriteInputSchema,
  requeue: requeueGoalTaskInputSchema, retry: retryGoalTaskInputSchema, remove: removeGoalTaskInputSchema,
  reopen: reopenGoalInputSchema, tell: tellGoalRunInputSchema,
  update_branches: updateGoalBranchesInputSchema,
  stop: stopGoalTaskInputSchema,
  merge_pr: mergeGoalPrInputSchema,
};

function removalFailureDetails(error: AggregateError): string {
  const messages: string[] = [];
  const seen = new Set<AggregateError>([error]);
  const pending: unknown[] = [...error.errors].reverse();
  while (pending.length > 0) {
    const cause = pending.pop();
    if (cause instanceof AggregateError) {
      if (seen.has(cause)) continue;
      seen.add(cause);
      for (let i = cause.errors.length - 1; i >= 0; i--) pending.push(cause.errors[i]);
    }
    messages.push(safeExternalErrorMessage(cause));
  }
  return messages.join(' / ');
}

export async function goalWrite<Result extends Record<string, unknown>>(
  input: GoalIdentityInput, deps: McpOperationDependencies, signal: AbortSignal,
  action: (options: ReturnType<typeof resolveManagerNotificationOptions>) => Promise<Result>,
  errorContext: string, tool: keyof typeof inputSchemas,
  present?: (result: Result) => { response: Record<string, unknown>; savedGoal: Goal; previousGoal?: Goal },
) {
  try {
    inputSchemas[tool].parse(input);
    assertCwdAllowedByMcpRoot(input.cwd, deps.allowedProjectRoot);
    const store = new GoalStore(input.cwd);
    const previous = await store.get(input.goalId);
    signal.throwIfAborted();
    if (previous.executionStatus === 'aborted' && tool !== 'withdraw_question' && tool !== 'remove') {
      throw new Error('Goal is aborted. Work cannot continue for this goal.');
    }
    if (isGoalPaused(previous) && ['enqueue', 'integrate', 'complete', 'check_completion', 'requeue', 'retry', 'reopen', 'tell', 'merge_pr', 'update_branches'].includes(tool)) {
      throw new Error('Goal is paused. Resume it before continuing work.');
    }
    const options = resolveManagerNotificationOptions(input.cwd);
    const result = await action(options);
    const { pullRequestBodyUpdateDeferred, ...body } = result;
    const presented = present?.(result);
    const current = presented?.savedGoal ?? await store.get(input.goalId);
    const prBodyFailed = tool === 'complete' && typeof result.pullRequestBodyError === 'string';
    const previousPr = previous.completion?.pendingPullRequestBody ?? previous.pullRequest;
    const reconciledPr = tool === 'complete' && !prBodyFailed && pullRequestBodyUpdateDeferred !== true
      && result.status === 'awaiting_merge' && current.status === 'awaiting_merge'
      && previousPr !== undefined && current.pullRequest?.number === previousPr.number
      && current.pullRequest.url === previousPr.url
      && previous.notifications?.some((notice) => notice.prFailure !== undefined);
    await sendSavedGoalNotifications(input.cwd, presented?.previousGoal ?? previous, current, options.webhookUrl,
      ...(reconciledPr ? [true] as const : [] as const));
    return jsonResult(pullRequestBodyUpdateDeferred === true ? {
      ...(presented?.response ?? body),
      pullRequestBodyUpdateDeferred: true,
      pullRequestBodyUpdateGuidance: 'When the PR shows the reviewed HEAD, call takt_complete_goal again with the same expectedSha.',
    } : presented?.response ?? body, prBodyFailed);
  } catch (error) {
    if (tool === 'remove' && error instanceof AggregateError) {
      const causes = removalFailureDetails(error);
      return textResult(`${errorContext}: ${safeExternalErrorMessage(error)} (${causes})`, true);
    }
    return errorResult(errorContext, error);
  }
}
