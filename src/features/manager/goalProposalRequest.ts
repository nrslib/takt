import { getLabel } from '../../shared/i18n/index.js';
import { MAKE_GOAL_COMMAND, MAKE_GOALS_COMMAND } from './conversationCommands.js';
import type { ConversationCommand } from './conversationPort.js';
import type { GoalProposalRequest } from '../../shared/types/goal-proposal-request.js';

export function makeGoalRequest(language: 'ja' | 'en', audience: 'director' | 'manager' = 'manager'): Extract<ConversationCommand, { kind: 'message' }> {
  return { kind: 'message', text: getLabel(audience === 'director' ? 'director.goalProposalRequest' : 'manager.goSummaryRequest', language), display: false, requestProposal: true };
}

export function parseDirectorGoalRequest(text: string, port: 'tui' | 'web' | 'slack'): GoalProposalRequest | undefined {
  const trimmed = text.trim();
  const boundary = trimmed.search(/\s/u);
  const name = boundary === -1 ? trimmed : trimmed.slice(0, boundary);
  const command = port === 'slack' && !name.startsWith('/') ? `/${name}` : name;
  const mode = command === MAKE_GOAL_COMMAND ? 'single' : command === MAKE_GOALS_COMMAND ? 'batch' : undefined;
  if (mode === undefined) return undefined;
  if (boundary === -1) return { mode };
  const argument = trimmed.slice(boundary);
  if (!/^[^\S\r\n]+[^\s]/u.test(argument)) return undefined;
  return { mode, comment: argument.trimStart() };
}

export function makeDirectorGoalRequest(language: 'ja' | 'en', request: GoalProposalRequest,
  sourceText?: string): Extract<ConversationCommand, { kind: 'message' }> {
  if (request.mode === 'single' && request.comment === undefined) {
    return { ...makeGoalRequest(language, 'director'), goalProposalRequest: request };
  }
  const instruction = getLabel(request.mode === 'batch' ? 'director.goalProposalBatchRequest' : 'director.goalProposalRequest', language);
  return {
    kind: 'message',
    text: sourceText ?? (request.comment === undefined ? instruction : `${instruction}\n${request.comment}`),
    requestProposal: true,
    ...(request.mode === 'batch' ? { requestProposalBatch: true } : {}),
    goalProposalRequest: request,
  };
}
