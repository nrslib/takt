import { randomUUID } from 'node:crypto';
import type { ManagerNotificationKind } from '../../core/models/config-types.js';
import type { Language } from '../../core/models/types.js';
import { normalizeErrorReason } from '../../shared/utils/errorReason.js';
import { containsSlackPrBodyCommand } from '../../shared/utils/slackText.js';
import { getLabel } from '../../shared/i18n/index.js';
import { GoalNotificationInputSchema, type Goal, type GoalNotificationInput, type GoalQuestion } from './schema.js';

export type GoalNotificationPolicy = Record<ManagerNotificationKind, boolean>;

export function appendGoalNotification(goal: Goal, input: GoalNotificationInput, policy: GoalNotificationPolicy, id: string = randomUUID()): Goal {
  if (!policy[input.kind]) return goal;
  const notification = {
    ...GoalNotificationInputSchema.parse(input), id, recordedAt: new Date().toISOString(),
  };
  if (goal.notifications?.some((saved) => saved.id === notification.id)) throw new Error('Notification ID already exists');
  return { ...goal, notifications: [...(goal.notifications ?? []), notification] };
}

export function managerTurnFailureNotification(goalId: string, error: unknown, language: Language): GoalNotificationInput {
  return { kind: 'blocked', severity: 'error', source: 'manager_turn_failure', body: getLabel('manager.turnFailureNotification', language, {
    goalId, reason: normalizeErrorReason(error),
  }) };
}

const OBJECTIVE_LIMIT = 60;
const BODY_LIMIT = 600;
const QUESTION_BODY_LIMIT = 300;
const QUESTION_OPTIONS_LIMIT = 300;
const QUESTION_RECOMMENDATION_LIMIT = 200;
const VISIBLE_OPTIONS_LIMIT = 5;

function shortenText(text: string, limit: number): string {
  let count = 0;
  let cutoff = 0;
  for (const { index } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) {
    count += 1;
    if (count === limit) cutoff = index;
    if (count > limit) return text.slice(0, cutoff).trimEnd() + '…';
  }
  return text;
}

function singleLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function formatQuestionDetails(question: GoalQuestion, language: Language, shortenDetails: boolean): string {
  const lines = [shortenDetails ? shortenText(question.body, QUESTION_BODY_LIMIT) : question.body];
  if (question.options !== undefined) {
    lines.push(getLabel('manager.notificationOptions', language, { options: question.options.join(', ') }));
  }
  if (question.recommendation !== undefined) {
    lines.push(getLabel('manager.notificationRecommendation', language, {
      recommendation: shortenDetails ? shortenText(question.recommendation, QUESTION_RECOMMENDATION_LIMIT) : question.recommendation,
    }));
  }
  return lines.join('\n');
}

function firstParagraph(text: string): string {
  return singleLine(text.trim().split(/\r?\n\s*\r?\n/u)[0]!);
}

function firstParagraphSentences(text: string, language: Language): Intl.Segments {
  const prose = text.replace(/^[\t ]*(?:\d+[.)]|[-+*•・])[\t ]+/gmu, '');
  return new Intl.Segmenter(language, { granularity: 'sentence' }).segment(firstParagraph(prose));
}

function notificationObjective(objective: string, language: Language): string {
  const sentences = firstParagraphSentences(objective, language);
  return sentences[Symbol.iterator]().next().value?.segment.trim() ?? objective.trim();
}

function completionDigest(summary: string, language: Language): string {
  let digest = '';
  for (const { segment } of firstParagraphSentences(summary, language)) {
    if (digest !== '' && (digest + segment).length > BODY_LIMIT) break;
    digest += segment;
  }
  return digest.trim() || summary.trim();
}

export function formatIntegratedWorkNotification(purpose: string, language: Language): string {
  return getLabel('manager.notificationIntegratedBody', language, { purpose: singleLine(purpose) });
}

function slackHeading(label: string, project: string, title: string): string {
  return `*Manager｜${label} · ${project} · ${shortenText(singleLine(title), OBJECTIVE_LIMIT)}*`;
}

function formatSlackQuestion(question: GoalQuestion, language: Language, project: string, goal?: Pick<Goal, 'objective' | 'pullRequest'>): string {
  const status = question.status === 'pending' ? question.kind === 'operation_request' ? 'operation' : 'human' : question.status;
  const title = slackHeading(getLabel(`manager.slack.inquiryStatus.${status}`, language), project, question.body);
  const lines = [title];
  if (goal !== undefined) lines.push('', shortenText(singleLine(goal.objective), OBJECTIVE_LIMIT));
  lines.push('', `*${getLabel(question.kind === 'operation_request' ? 'manager.slack.requestedOperation' : 'manager.slack.decision', language)}*`,
    shortenText(question.body, QUESTION_BODY_LIMIT));
  if (question.recommendation !== undefined) {
    lines.push('', `*${getLabel('manager.answerRecommendation', language)}*`, shortenText(question.recommendation, QUESTION_RECOMMENDATION_LIMIT));
  }
  if (question.options !== undefined && question.kind !== 'operation_request' && question.kind !== 'approval') {
    const visible = question.options.slice(0, VISIBLE_OPTIONS_LIMIT);
    lines.push('', `*${getLabel('manager.answerOptions', language)}*`,
      ...visible.map((option, index) => {
        const text = shortenText(singleLine(option), Math.floor(QUESTION_OPTIONS_LIMIT / visible.length));
        const recommended = option === question.recommendation ? getLabel('manager.notificationRecommended', language) : '';
        return `${index + 1}. ${text}${recommended}`;
      }));
    if (visible.length < question.options.length) {
      lines.push(getLabel('manager.notificationMoreOptions', language, { count: String(question.options.length - visible.length) }));
    }
  }
  if (question.status === 'pending' && question.kind !== 'approval') lines.push('', getLabel('manager.notificationAnswer', language));
  lines.push(getLabel('manager.slack.inquiryId', language, { id: question.id }));
  if (goal?.pullRequest !== undefined) lines.push(goal.pullRequest.url);
  return lines.join('\n');
}

export function formatStandaloneQuestionNotification(question: GoalQuestion, language: Language, project: string): string {
  return formatSlackQuestion(question, language, project);
}

function slackCompletionSummary(summary: string, language: Language): string {
  return containsSlackPrBodyCommand(summary) ? getLabel('manager.slack.failureDetailOmitted', language)
    : shortenText(completionDigest(summary, language), BODY_LIMIT);
}

export function formatPreparedGoalPrNotification(goal: Goal, language: Language, project: string, head: string): string {
  const pullRequest = goal.pullRequest;
  if (pullRequest === undefined) throw new Error('Prepared PR notification requires a pull request');
  return [
    slackHeading(getLabel('manager.slack.mergeReady', language), project, `PR #${pullRequest.number}`),
    '', slackCompletionSummary(goal.completion?.summary ?? goal.objective, language),
    '', getLabel('manager.slack.recordedPreparation', language, { head }),
    getLabel('manager.slack.mergeAction', language, { branch: goal.integrationBranch }),
    pullRequest.url,
  ].join('\n');
}

function formatSlackGoalNotification(goal: Goal, notification: GoalNotificationInput, language: Language, project: string): string {
  const { kind } = notification;
  const objective = notificationObjective(goal.objective, language);
  const pullRequest = goal.pullRequest;
  const question = kind === 'question' ? goal.questions?.find((saved) =>
    saved.recipient === 'human' && notification.body.startsWith(questionNotificationPrefix(saved.id))) : undefined;
  if (question !== undefined) return formatSlackQuestion(question, language, project, goal);
  if (kind === 'awaiting_merge') {
    return [
      slackHeading(getLabel(pullRequest === undefined ? 'manager.slack.prPending' : 'manager.slack.prPublished', language), project,
        pullRequest === undefined ? objective : `PR #${pullRequest.number}`),
      ...(pullRequest === undefined ? [] : ['', shortenText(singleLine(objective), OBJECTIVE_LIMIT)]),
      '', slackCompletionSummary(goal.completion?.summary ?? notification.body, language),
      ...(pullRequest === undefined ? [] : ['', getLabel('manager.slack.prFinishingPending', language), pullRequest.url]),
    ].join('\n');
  }
  const lines = [slackHeading(getLabel(`manager.slack.goalStatuses.${kind}`, language), project, objective)];
  if (notification.severity !== undefined) {
    lines.push(getLabel('manager.notificationSeverity', language, {
      severity: getLabel(`manager.notificationSeverities.${notification.severity}`, language),
    }));
  }
  lines.push('');
  const failure = notification.prFailure;
  if (kind === 'blocked' && (failure !== undefined || containsSlackPrBodyCommand(notification.body))) {
    if (failure !== undefined) {
      lines.push(getLabel(`manager.slack.failureOperations.${failure.operation}`, language));
      lines.push(getLabel(`manager.slack.failureCauses.${failure.cause}`, language));
    } else lines.push(getLabel('manager.slack.failureDetailOmitted', language));
    lines.push('', getLabel('manager.slack.prFailureAction', language));
  } else {
    const omitBody = containsSlackPrBodyCommand(notification.body);
    const completion = goal.completion;
    if (omitBody && kind === 'completed' && completion?.mode === 'branch') {
      lines.push(getLabel('manager.notificationCompletedBranch', language, { branch: completion.goalBranch, sha: completion.goalSha }), '');
    }
    const body = omitBody ? getLabel('manager.slack.failureDetailOmitted', language) : shortenText(notification.body, BODY_LIMIT);
    lines.push(body);
    if (kind === 'custom' && body !== notification.body) lines.push(getLabel('manager.notificationFullMessage', language, { project }));
    if (kind === 'blocked') lines.push(getLabel('manager.notificationHumanBlockedAction', language, { project }));
  }
  if (pullRequest !== undefined && (kind === 'blocked' || kind === 'completed')) lines.push(pullRequest.url);
  return lines.join('\n');
}

export function formatGoalNotification(
  goal: Goal, notification: GoalNotificationInput, language: Language, project: string,
  destination: 'slack' | 'tui' = 'slack',
): string {
  if (destination === 'slack') return formatSlackGoalNotification(goal, notification, language, project);
  const lines = [
    getLabel(`manager.notificationHeadings.${notification.kind}`, language, { project }),
    getLabel('manager.notificationGoal', language, { objective: shortenText(singleLine(goal.objective), OBJECTIVE_LIMIT), id: goal.id.slice(0, 8) }),
  ];
  if (notification.severity !== undefined) {
    lines.push(getLabel('manager.notificationSeverity', language, {
      severity: getLabel(`manager.notificationSeverities.${notification.severity}`, language),
    }));
  }
  const question = notification.kind === 'question' ? goal.questions?.find((saved) =>
    saved.recipient === 'human' && notification.body.startsWith(questionNotificationPrefix(saved.id))) : undefined;
  if (question !== undefined) {
    lines.push(formatQuestionDetails(question, language, true));
    if (question.status === 'pending') {
      lines.push(getLabel('manager.answerHint', language));
    }
  } else {
    const source = notification.kind === 'awaiting_merge' && goal.completion !== undefined
      ? goal.completion.summary : notification.body;
    if (notification.kind !== 'question') {
      const bodyLines = source.split('\n');
      const visibleLines = notification.kind === 'blocked' && notification.severity === 'error' ? 4 : 3;
      lines.push(bodyLines.slice(0, visibleLines).join('\n'));
      if (bodyLines.length > visibleLines) {
        lines.push(getLabel('manager.notificationDigestHint', language));
      }
    } else {
      lines.push(shortenText(source, BODY_LIMIT));
    }
    if (notification.kind === 'blocked') {
      lines.push(getLabel('manager.notificationBlockedAction', language, { project }));
    }
  }
  if (notification.kind === 'awaiting_merge' && goal.completion !== undefined) {
    const completion = goal.completion;
    lines.push(getLabel('manager.notificationMerge', language, { branch: completion.targetBranch }));
    lines.push(...completion.instructions);
  }
  return lines.join('\n');
}

function questionNotificationPrefix(questionId: string): string {
  return `${questionId}: `;
}

export function formatGoalQuestionNotification(question: GoalQuestion, language: Language): string {
  return questionNotificationPrefix(question.id) + formatQuestionDetails(question, language, false);
}
