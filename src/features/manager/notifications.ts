import { basename } from 'node:path';
import { resolveConfigValue } from '../../infra/config/resolveConfigValue.js';
import { resolveManagerConfig } from '../../infra/config/managerConfig.js';
import { formatGoalNotification, formatPreparedGoalPrNotification, formatStandaloneQuestionNotification, type GoalNotificationPolicy } from '../../infra/goals/notifications.js';
import type { Goal, GoalQuestion, GoalTaskResult } from '../../infra/goals/schema.js';
import { getSlackWebhookUrl, sendSlackNotification } from '../../shared/utils/slackWebhook.js';
import { parseGitHubPullRequestTarget } from '../../infra/github/pull-request-target.js';
import { saveManagerEvent } from '../../infra/goals/events.js';
import type { MainMergeMode } from '../../core/models/config-types.js';
import type { TaskInfo, TaskRunner } from '../../infra/task/index.js';
import { createLogger } from '../../shared/utils/debug.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { GoalStore } from '../../infra/goals/store.js';
import { deliverSlackPrState } from './slackPrFailureDelivery.js';
import { escapeSlackMentions, slackLinks } from '../../shared/utils/slackText.js';

export function resolveManagerNotificationOptions(cwd: string): {
  policy: GoalNotificationPolicy; webhookUrl: string | undefined; mainMerge: MainMergeMode; preserveGoalWorktree: boolean;
} {
  const config = resolveManagerConfig(cwd);
  return { policy: config.notifications, mainMerge: config.mainMerge, preserveGoalWorktree: config.preserveGoalWorktree, webhookUrl: getSlackWebhookUrl() };
}

export async function sendSavedStandaloneQuestionNotification(cwd: string, question: GoalQuestion): Promise<void> {
  const { policy, webhookUrl } = resolveManagerNotificationOptions(cwd);
  if (!policy.question || !webhookUrl) return;
  const language = resolveConfigValue(cwd, 'language');
  await sendSlackNotification(webhookUrl, escapeSlackMentions(slackLinks(formatStandaloneQuestionNotification(question, language, basename(cwd)))));
}

export async function sendSavedGoalNotifications(
  cwd: string, previous: Goal, current: Goal, webhookUrl: string | undefined, reconciledPr = false, signal?: AbortSignal,
): Promise<void> {
  if (!webhookUrl || signal?.aborted) return;
  const language = resolveConfigValue(cwd, 'language');
  const project = basename(cwd);
  const sent = new Set(previous.notifications?.map((notification) => notification.id));
  const notices = (current.notifications ?? []).filter((notice) => !sent.has(notice.id));
  const hasFailure = notices.some((notice) => notice.prFailure !== undefined);
  const changedPr = previous.pullRequest?.url !== current.pullRequest?.url && current.pullRequest !== undefined;
  if (previous.status === 'awaiting_merge' && current.status !== 'awaiting_merge'
    || current.completion?.pendingPullRequestBody === undefined && (
      changedPr && !hasFailure || notices.some((notice) => notice.source === 'goal_pr_published') || reconciledPr && !hasFailure
    )) {
    await deliverSlackPrState(cwd, current.id, webhookUrl, null, signal);
  }
  const existingPr = current.pullRequest !== undefined && previous.pullRequest?.url === current.pullRequest.url;
  for (const notification of notices) {
    if (signal?.aborted) return;
    if (notification.kind === 'awaiting_merge' && notification.source !== 'goal_pr_published' && (hasFailure || existingPr)) continue;
    const message = escapeSlackMentions(slackLinks(formatGoalNotification(current, notification, language, project)));
    if (notification.prFailure !== undefined) {
      await deliverSlackPrState(cwd, current.id, webhookUrl, { fingerprint: notification.prFailure.fingerprint, message }, signal);
    } else {
      await sendSlackNotification(webhookUrl, message, signal);
    }
  }
}

const log = createLogger('manager-notifications');

/** Publish durable completion before starting the optional Webhook delivery. */
export function publishGoalTaskCompletion(cwd: string, runner: Pick<TaskRunner, 'hasPreparedPrHead'>, task: TaskInfo,
  goalId: string, runSlug: string, result: GoalTaskResult, signal?: AbortSignal): Promise<void> | undefined {
  saveManagerEvent(cwd, { kind: 'completion', goalId, taskName: task.name, runSlug, result });
  const data = task.data;
  if (!result.success || result.interrupted || result.mergeOutcome !== 'prepared' || result.preparedPrHeadSha === undefined
    || data?.merge_task !== true || data.merge_until !== 'prepare' || data.goal_id !== goalId || data.pr_number === undefined
    || task.prUrl === undefined || data.branch === undefined || data.base_branch === undefined) return undefined;
  const target = { goalId, prNumber: data.pr_number, prUrl: task.prUrl, headBranch: data.branch,
    baseBranch: data.base_branch, headSha: result.preparedPrHeadSha };
  return sendPreparedGoalPrNotification(cwd, runner, target, signal).catch((error: unknown) => {
    log.error('Cannot notify that goal PR preparation completed', { goalId, error: sanitizeSensitiveText(getErrorMessage(error)) });
  });
}

async function sendPreparedGoalPrNotification(cwd: string, runner: Pick<TaskRunner, 'hasPreparedPrHead'>, target: {
  goalId: string; prNumber: number; prUrl: string; headBranch: string; baseBranch: string; headSha: string;
}, signal?: AbortSignal): Promise<void> {
  const { policy, webhookUrl } = resolveManagerNotificationOptions(cwd);
  if (signal?.aborted || !policy.awaiting_merge || !webhookUrl) return;
  const pr = parseGitHubPullRequestTarget(target.prUrl);
  const goal = await new GoalStore(cwd).get(target.goalId);
  if (signal?.aborted || goal.status !== 'awaiting_merge' || goal.executionStatus !== 'active' || goal.pullRequest?.number !== target.prNumber
    || parseGitHubPullRequestTarget(goal.pullRequest.url).url !== pr.url || goal.branch !== target.headBranch
    || goal.integrationBranch !== target.baseBranch || !runner.hasPreparedPrHead(target)) return;
  const language = resolveConfigValue(cwd, 'language');
  await sendSlackNotification(webhookUrl, escapeSlackMentions(formatPreparedGoalPrNotification(goal, language, basename(cwd), target.headSha)), signal);
}
