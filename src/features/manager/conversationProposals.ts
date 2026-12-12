import type { ConversationRecord, PendingSummary } from '../../infra/conversations/schema.js';
import { ConversationError } from './conversationErrors.js';
import { getLabel } from '../../shared/i18n/index.js';

type ProposalState = Pick<ConversationRecord, 'proposals' | 'approvals'>;

export function requireProposal(state: ProposalState, proposalId: string, revision: number): PendingSummary {
  const proposal = state.proposals.find((value) => value.proposalId === proposalId);
  if (proposal === undefined || proposal.revision !== revision) throw new ConversationError('stale_summary');
  return proposal;
}

export function replaceProposal(state: ProposalState, proposal: PendingSummary, creating: boolean): PendingSummary[] {
  const existing = state.proposals.some((value) => value.proposalId === proposal.proposalId);
  if (creating) {
    if (existing || state.approvals.some((value) => value.proposalId === proposal.proposalId)) throw new ConversationError('operation_failed');
    return [...state.proposals, proposal];
  }
  if (!existing) throw new ConversationError('stale_summary');
  return state.proposals.map((value) => value.proposalId === proposal.proposalId ? proposal : value);
}

export function proposalOperationError(state: ProposalState, proposalId: string, revision: number, language: 'ja' | 'en'): string {
  const current = state.proposals.find((value) => value.proposalId === proposalId);
  if (current !== undefined && current.revision !== revision) return getLabel('manager.conversation.stale_summary', language);
  const terminal = state.approvals.find((value) => value.proposalId === proposalId);
  if (terminal?.state === 'revised') return getLabel('director.goalRevised', language);
  if (terminal?.state === 'handed_off') return getLabel('manager.conversation.handed_off_summary', language);
  if (terminal !== undefined && terminal.state !== 'reserved') return terminal.state === 'dismissed'
    ? getLabel('manager.conversation.dismissed_summary', language)
    : getLabel('manager.conversation.registered_summary', language);
  return getLabel('manager.conversation.missing_summary', language);
}
