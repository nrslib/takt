import type { PortOutput, SnapshotItem } from '../manager/conversationPort.js';

type TransferItem = SnapshotItem | Exclude<PortOutput, { kind: 'snapshot' }>;

export function projectLegacyWebItem(item: TransferItem): TransferItem {
  if (item.kind === 'user_message' && (item.goalProposalRequest !== undefined || item.proposalImages !== undefined)) {
    // Keep the transfer identity while hiding the internal instruction used to create the proposal.
    const message = { ...item, message: item.goalProposalRequest === undefined ? item.message : '' };
    delete message.goalProposalRequest;
    delete message.proposalImages;
    return message;
  }
  if ((item.kind === 'state' || item.kind === 'pending' || item.kind === 'running') && item.state.assignment.kind !== 'daemon') {
    const { state } = item;
    const current = state.proposals.find((proposal) => proposal.revision === state.revision);
    return { ...item, state: { ...state, proposals: current === undefined ? [] : [current] } };
  }
  return item;
}
