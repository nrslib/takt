import { getLabel } from '../../shared/i18n/index.js';
import type { ConversationCommand } from './conversationPort.js';

export function makeGoalRequest(language: 'ja' | 'en'): Extract<ConversationCommand, { kind: 'message' }> {
  return { kind: 'message', text: getLabel('manager.goSummaryRequest', language), display: false, requestProposal: true };
}
