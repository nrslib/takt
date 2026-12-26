import { getLabel } from '../../shared/i18n/index.js';
import { MAKE_GOAL_COMMAND, MAKE_GOALS_COMMAND } from './conversationCommands.js';
import type { ConversationCommand } from './conversationPort.js';
import type { GoalProposalRequest } from '../../shared/types/goal-proposal-request.js';

export function parseGoalProposalRequest(text: string, port: 'manager-tui' | 'director-tui' | 'web' | 'slack'): GoalProposalRequest | undefined {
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

export function makeGoalRequest(language: 'ja' | 'en', audience: 'director' | 'manager' = 'manager',
  request: GoalProposalRequest = { mode: 'single' }, sourceText?: string): Extract<ConversationCommand, { kind: 'message' }> {
  const batch = request.mode === 'batch';
  const key = audience === 'director'
    ? (batch ? 'director.goalProposalBatchRequest' : 'director.goalProposalRequest')
    : (batch ? 'manager.goBatchSummaryRequest' : 'manager.goSummaryRequest');
  const instruction = getLabel(key, language);
  const directorWithoutComment = audience === 'director' && !batch && request.comment === undefined;
  return {
    kind: 'message',
    text: directorWithoutComment ? instruction : sourceText ?? (request.comment === undefined ? instruction : `${instruction}\n${request.comment}`),
    ...(audience === 'manager' || directorWithoutComment ? { display: false } : {}),
    requestProposal: true,
    ...(batch ? { requestProposalBatch: true } : {}),
    goalProposalRequest: request,
  };
}
