import { describe, expect, it } from 'vitest';
import { projectLegacyWebItem } from '../features/daemon/conversationLegacyWebProjection.js';
import type { ConversationState } from '../features/manager/conversationPort.js';
import { conversationId } from '../infra/conversations/identity.js';
import { conversationRecord } from './helpers/conversation-fixtures.js';

describe('IPC v1 Web conversation projection', () => {
  it('removes proposal metadata and instructions from both user message shapes', () => {
    const operation = { kind: 'user_message', operationId: 'operation', message: '/make-goals CSV',
      goalProposalRequest: { mode: 'batch', comment: 'CSV' }, proposalImages: ['[Image #1]'] } as const;
    const message = { kind: 'user_message', operationId: operation.operationId, message: '' } as const;
    const history = { ...operation, acceptedSequence: 5, pending: false };

    expect(projectLegacyWebItem(operation)).toEqual(message);
    expect(projectLegacyWebItem(history)).toEqual({ ...message, acceptedSequence: 5, pending: false });
    expect(operation).toMatchObject({ message: '/make-goals CSV', goalProposalRequest: { mode: 'batch', comment: 'CSV' },
      proposalImages: ['[Image #1]'] });
    const ordinary = { ...message, message: 'Please include CSV' } as const;
    expect(projectLegacyWebItem(ordinary)).toEqual(ordinary);
  });

  it.each(['state', 'pending', 'running'] as const)('projects the current Manager proposal in %s', (kind) => {
    const record = conversationRecord('/repository');
    const first = { ...record.proposals[0]!, revision: 3 };
    const current = { ...first, proposalId: '3fa85f64-5717-4562-b3fc-2c963f66afa6', revision: 4 };
    const state: ConversationState = { conversationId: record.id, assignment: record.assignment, revision: 4,
      proposals: [first, current], approvals: [], running: null, interrupted: false };

    expect(projectLegacyWebItem({ kind, state })).toEqual({ kind, state: { ...state, proposals: [current] } });
    expect(projectLegacyWebItem({ kind, state: { ...state, revision: 5 } }))
      .toEqual({ kind, state: { ...state, revision: 5, proposals: [] } });
    expect(state.proposals).toEqual([first, current]);
    const assignment = { kind: 'daemon' } as const;
    const directorState: ConversationState = { ...state, assignment, conversationId: conversationId(assignment),
      proposals: state.proposals.map((proposal) => ({ ...proposal, managerId: record.id })) };
    expect(projectLegacyWebItem({ kind, state: directorState })).toEqual({ kind, state: directorState });
  });
});
