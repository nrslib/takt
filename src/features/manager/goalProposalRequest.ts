import { getLabel } from '../../shared/i18n/index.js';
import { MAKE_GOAL_COMMAND } from './conversationCommands.js';
import type { ConversationCommand } from './conversationPort.js';

export function makeGoalRequest(language: 'ja' | 'en', audience: 'director' | 'manager' = 'manager'): Extract<ConversationCommand, { kind: 'message' }> {
  return { kind: 'message', text: getLabel(audience === 'director' ? 'director.goalProposalRequest' : 'manager.goSummaryRequest', language), display: false, requestProposal: true };
}

export function makeDirectorGoalRequest(language: 'ja' | 'en'): Extract<ConversationCommand, { kind: 'message' }> {
  return { kind: 'message', text: getLabel('director.requestGoalProposal', language), requestProposal: true };
}

export function directorGoalRequestKind(text: string, port: 'tui' | 'web' | 'slack'): 'single' | 'batch' | undefined {
  const trimmed = text.trim();
  const boundary = trimmed.search(/\s/u);
  const name = boundary === -1 ? trimmed : trimmed.slice(0, boundary);
  if (name !== MAKE_GOAL_COMMAND && !(port === 'slack' && `/${name}` === MAKE_GOAL_COMMAND)) return undefined;
  if (boundary === -1) return 'single';
  return /^[^\S\r\n]+[^\s]/u.test(trimmed.slice(boundary)) ? 'batch' : undefined;
}

export function makeDirectorGoalBatchRequest(text: string): Extract<ConversationCommand, { kind: 'message' }> {
  return { kind: 'message', text, requestProposal: true, requestProposalBatch: true };
}
