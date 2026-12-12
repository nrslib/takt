import type { DirectorInquiryReminderEvent } from '../../core/daemon/events.js';
import type { DaemonNotifications } from '../../infra/daemon/notifications.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { StandaloneInquiryStore } from '../../infra/goals/standalone-inquiries.js';
import { GoalStore } from '../../infra/goals/store.js';
import { getLabel } from '../../shared/i18n/index.js';
import { toSingleLineText } from '../../shared/utils/displayText.js';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { listDirectorManagers } from './managers.js';

const director = conversationId({ kind: 'daemon' });

/** Undefined keeps the reminder eligible for a later observation. An empty reply records prior delivery. */
export async function humanInquiryReminder(configDirectory: string, { managerId, questionId, goal }: DirectorInquiryReminderEvent,
  notifications: Pick<DaemonNotifications, 'iterate'>, language: 'ja' | 'en', signal: AbortSignal): Promise<string | undefined> {
  const { managers } = await listDirectorManagers(configDirectory);
  const manager = managers.find((candidate) => goal === undefined ? conversationId(candidate) === managerId
    : candidate.repositoryDirectories.includes(goal.repositoryDirectory));
  if (manager === undefined) return undefined;

  for await (const { subject, conversationId: notifiedConversation } of notifications.iterate()) {
    signal.throwIfAborted();
    if (notifiedConversation !== undefined && notifiedConversation !== director) continue;
    const target = subject?.target;
    if (target?.inquiryId !== questionId) continue;
    if ('goalId' in target
      ? goal !== undefined && target.goalId === goal.goalId && target.cwd === goal.repositoryDirectory
      : goal === undefined && target.managerId === managerId) return '';
  }

  const question = goal === undefined
    ? await new StandaloneInquiryStore(configDirectory, manager).get(questionId).catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) return undefined;
      throw error;
    })
    : new GoalStore(goal.repositoryDirectory).find(goal.goalId)?.questions?.find(({ id }) => id === questionId);
  if (question?.status !== 'pending' || question.recipient !== 'human') return undefined;
  signal.throwIfAborted();
  return [
    getLabel(goal === undefined ? 'director.standaloneInquiryReminder' : 'director.humanInquiryReminder', language),
    '- ' + truncateUtf8(toSingleLineText(sanitizeSensitiveText(question.body)), 240).value,
  ].join('\n');
}
