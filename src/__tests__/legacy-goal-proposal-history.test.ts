import { describe, expect, it } from 'vitest';
import type { AcceptedEvent, HumanCommand } from '../core/daemon/events.js';
import { conversationId } from '../infra/conversations/identity.js';
import { restoreLegacyGoalProposalRequest } from '../infra/daemon/legacyGoalProposalHistory.js';

const director = conversationId({ kind: 'daemon' });
const manager = conversationId({ kind: 'repository', repositoryDirectory: '/repository' });
// Persisted text from the 27940676 Web client.
const managerPrompt = "Summarize the current conversation for goal registration. Return the objective, out-of-scope items, acceptance criteria, and work constraints in the structured response's summary. If there is insufficient material to summarize, explain why in message and return summary: null.";

function saved(id: string, command: Extract<HumanCommand, { kind: 'message' }>): AcceptedEvent {
  return { eventId: 'event', requestId: 'request', operationId: 'operation', acceptedSequence: 1, lane: 'human',
    conversationId: id, source: 'tui', occurredAt: '2026-12-01T00:00:00.000Z',
    event: { kind: 'human_command', speaker: { namespace: 'local', id: 'operator' }, command } };
}

describe('legacy goal proposal history', () => {
  it('recovers a Manager comment only after the complete prompt and an empty line', () => {
    const request = { kind: 'message', requestProposal: true, display: true } as const;
    const comment = 'CSV only\nInclude column names';
    const text = `${managerPrompt}\n\n${comment}`;

    expect(restoreLegacyGoalProposalRequest(saved(manager, { ...request, text }))).toEqual({ mode: 'single', comment });
    expect(restoreLegacyGoalProposalRequest(saved(manager, { ...request, text: managerPrompt }))).toEqual({ mode: 'single' });
    expect(restoreLegacyGoalProposalRequest(saved(manager, { ...request, text: `${managerPrompt}\n${comment}` }))).toBeUndefined();
    expect(restoreLegacyGoalProposalRequest(saved(manager, { kind: 'message', text, display: true }))).toBeUndefined();
    expect(restoreLegacyGoalProposalRequest(saved(director, { ...request, text }))).toBeUndefined();
  });

  it('uses the saved Director batch flags and the old command boundary', () => {
    const request = { kind: 'message', requestProposal: true, requestProposalBatch: true } as const;
    const comment = 'CSV only\nInclude column names';
    const text = `  /make-goal\t${comment}`;

    expect(restoreLegacyGoalProposalRequest(saved(director, { ...request, text }))).toEqual({ mode: 'batch', comment });
    expect(restoreLegacyGoalProposalRequest(saved(director, { ...request, text: `/make-goal\n${comment}` }))).toBeUndefined();
    expect(restoreLegacyGoalProposalRequest(saved(director, { ...request, text: `> ${text}` }))).toBeUndefined();
    expect(restoreLegacyGoalProposalRequest(saved(director, { ...request, text, requestProposalBatch: undefined }))).toBeUndefined();
    expect(restoreLegacyGoalProposalRequest({ ...saved(director, { ...request, text }), source: 'slack' })).toBeUndefined();
  });
});
