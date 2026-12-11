import { getLabel } from '../../shared/i18n/index.js';
import type { ConversationCommand } from './conversationPort.js';

export function makeGoalRequest(language: 'ja' | 'en', audience: 'director' | 'manager' = 'manager'): Extract<ConversationCommand, { kind: 'message' }> {
  return { kind: 'message', text: getLabel(audience === 'director' ? 'director.goalProposalRequest' : 'manager.goSummaryRequest', language), display: false, requestProposal: true };
}
