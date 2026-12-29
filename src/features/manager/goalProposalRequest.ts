import { getLabel } from '../../shared/i18n/index.js';
import type { ConversationCommand } from './conversationPort.js';
import type { GoalProposalRequest } from '../../shared/types/goal-proposal-request.js';

export { parseGoalProposalRequest } from '../../shared/conversations/goal-proposal-command.js';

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
