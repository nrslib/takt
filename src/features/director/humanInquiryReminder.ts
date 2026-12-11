import type { TurnEvent } from '../../core/daemon/events.js';
import { DaemonNotifications } from '../../infra/daemon/notifications.js';
import type { GoalQuestion } from '../../infra/goals/schema.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { StandaloneInquiryStore } from '../../infra/goals/standalone-inquiries.js';
import { GoalStore } from '../../infra/goals/store.js';
import { getLabel } from '../../shared/i18n/index.js';
import { toSingleLineText } from '../../shared/utils/displayText.js';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { listDirectorManagers } from './managers.js';

export async function humanInquiryReminder(configDirectory: string, event: TurnEvent, language: 'ja' | 'en',
  signal: AbortSignal): Promise<string> {
  if (event.kind !== 'watch_observation' || event.observation.kind !== 'director_state_changed') return '';
  const { newHumanInquiryIds, managerConversationId, repositoryDirectory, goalId } = event.observation;
  if (newHumanInquiryIds === undefined) return '';
  const { managers } = await listDirectorManagers(configDirectory);
  const manager = managers.find((candidate) => conversationId(candidate) === managerConversationId);
  if (manager === undefined || (goalId !== null && !manager.repositoryDirectories.includes(repositoryDirectory))) return '';

  const remaining = new Set(newHumanInquiryIds);
  const director = conversationId({ kind: 'daemon' });
  for await (const { subject, conversationId: notifiedConversation } of new DaemonNotifications(configDirectory).iterate()) {
    signal.throwIfAborted();
    if (notifiedConversation !== undefined && notifiedConversation !== director) continue;
    const target = subject?.target;
    if (target?.managerId === managerConversationId && target.inquiryId !== undefined
      && ('goalId' in target ? target.goalId === goalId && target.cwd === repositoryDirectory : goalId === null)) {
      remaining.delete(target.inquiryId);
      if (remaining.size === 0) return '';
    }
  }

  let questions: readonly GoalQuestion[];
  if (goalId === null) {
    questions = await new StandaloneInquiryStore(configDirectory, manager).listPending();
  } else {
    const goal = new GoalStore(repositoryDirectory).find(goalId);
    if (goal === undefined) return '';
    questions = goal.questions ?? [];
  }
  signal.throwIfAborted();
  const pending = questions.filter(({ id, status, recipient }) => remaining.has(id) && status === 'pending' && recipient === 'human');
  if (pending.length === 0) return '';
  return [getLabel(goalId === null ? 'director.standaloneInquiryReminder' : 'director.humanInquiryReminder', language),
    ...pending.map(({ body }) => '- ' + truncateUtf8(toSingleLineText(sanitizeSensitiveText(body)), 240).value),
  ].join('\n');
}
