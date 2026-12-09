import { expect, it } from 'vitest';
import { isRetiredProposalEvent, isLegacyDirectorRegistration, EventInputSchema, EventRecordSchema, StoredResultSchema, TurnResultSchema } from '../infra/daemon/eventRecord.js';
import { conversationId } from '../infra/conversations/identity.js';

function savedResult(change: Record<string, unknown>) {
  const director = conversationId({ kind: 'daemon' });
  return { conversationId: director, operationId: 'turn', generation: 1,
    event: { eventId: 'event', requestId: 'request', operationId: 'turn', conversationId: director,
      source: 'tui', occurredAt: '2026-12-06T00:00:00.000Z', acceptedSequence: 1, lane: 'human',
      event: { kind: 'human_command', speaker: { namespace: 'local', id: 'operator' }, command: { kind: 'message', text: 'Continue' } } },
    outcome: { kind: 'completed', result: { kind: 'reply', message: 'Saved' },
      change: { operationId: 'change', expectedVersion: 0, ...change } } };
}

const session = { provider: 'mock', model: null, sessionId: 'after' };
const oldProposal = { proposal: { revision: 4, pending: null } };
const oldApproval = { approval: { state: 'handed_off', revision: 4, operationId: 'handoff' } };

it('distinguishes a stored legacy handoff from a new handoff without accepting the legacy input', () => {
  const director = conversationId({ kind: 'daemon' });
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: '/repo' });
  const registration = { directorConversationId: director, managerId, revision: 4, repositoryDirectory: '/repo',
    summary: { objective: 'Approved', acceptanceCriteria: ['Ready'], constraints: [], outOfScope: [] } };
  const old = { ...savedResult({ session }).event, conversationId: managerId, source: 'director', lane: 'other',
    event: { kind: 'director_message', directorConversationId: director, text: 'Approved', registration } };
  expect(isLegacyDirectorRegistration(old)).toBe(true);
  expect(EventRecordSchema.parse({ state: 'queued', event: old })).toMatchObject({ state: 'queued', event: old });
  const { acceptedSequence: _oldSequence, operationId: _oldOperation, lane: _oldLane, ...oldInput } = old;
  expect(EventInputSchema.safeParse(oldInput).success).toBe(false);
  const current = { ...old, event: { ...old.event, registration: { ...registration, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } } };
  expect(isLegacyDirectorRegistration(current)).toBe(false);
  const { acceptedSequence: _sequence, operationId: _operationId, lane: _lane, ...input } = current;
  expect(EventInputSchema.safeParse(input).success).toBe(true);
});

it.each([oldProposal, oldApproval, { ...oldProposal, ...oldApproval }])(
  'preserves independent changes when removing legacy proposal state: %j', (legacy) => {
    const saved = savedResult({ ...legacy, session, interruptedMessage: 'Resume this message', interruptedImageAttachmentIds: [] });
    const before = structuredClone(saved);
    expect(StoredResultSchema.parse(saved).outcome).toMatchObject({ change: {
      operationId: 'change', expectedVersion: 0, session,
      interruptedMessage: 'Resume this message', interruptedImageAttachmentIds: [],
    } });
    const outcome = StoredResultSchema.parse(saved).outcome;
    expect(outcome).toHaveProperty('change');
    expect(outcome.change).not.toHaveProperty('proposal');
    expect(outcome.change).not.toHaveProperty('approval');
    expect(saved).toEqual(before);
    expect(TurnResultSchema.safeParse(saved).success).toBe(false);
  },
);

it.each([oldProposal, oldApproval, { ...oldProposal, ...oldApproval }])(
  'omits a legacy result change only when no independent change remains: %j', (legacy) => {
    expect(StoredResultSchema.parse(savedResult(legacy)).outcome).not.toHaveProperty('change');
  },
);

it.each(['Resume this message', null])('preserves the interrupted message update %j without a session', (interruptedMessage) => {
  expect(StoredResultSchema.parse(savedResult({ ...oldApproval, interruptedMessage })).outcome)
    .toMatchObject({ change: { operationId: 'change', expectedVersion: 0, interruptedMessage } });
});

it('rejects an invalid independent change instead of discarding it with the old proposal', () => {
  expect(StoredResultSchema.safeParse(savedResult({ ...oldProposal, session: { ...session, provider: '' } })).success).toBe(false);
});

it('preserves a current proposal and session in both stored and writable results', () => {
  const proposal = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 1, repositoryDirectory: '/repo',
    summary: { objective: 'Current proposal', outOfScope: [], acceptanceCriteria: ['Ready'], constraints: [] } };
  const saved = savedResult({ session, proposal: { revision: 1, proposals: [proposal] } });
  for (const schema of [StoredResultSchema, TurnResultSchema]) {
    expect(schema.parse(saved).outcome).toMatchObject({ change: { session, proposal: { revision: 1, proposals: [proposal] } } });
  }
});

it.each(['approve_summary', 'dismiss_summary'] as const)('retires a saved %s without an ID while accepting the current command', (kind) => {
  const id = conversationId({ kind: 'daemon' });
  const saved = { eventId: 'event', requestId: 'request', operationId: 'operation', conversationId: id,
    source: 'tui', occurredAt: '2026-12-06T00:00:00.000Z', acceptedSequence: 1, lane: 'human',
    event: { kind: 'human_command', speaker: { namespace: 'local', id: 'operator' },
      command: { kind, revision: 1, conversationId: id } } };
  expect(isRetiredProposalEvent(saved)).toBe(true);
  const { operationId: _operationId, acceptedSequence: _acceptedSequence, lane: _lane, ...input } = saved;
  expect(EventInputSchema.safeParse(input).success).toBe(false);
  const current = { ...saved, event: { ...saved.event, command: { ...saved.event.command,
    proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } } };
  expect(isRetiredProposalEvent(current)).toBe(false);
  expect(EventInputSchema.safeParse({ ...input, event: current.event }).success).toBe(true);
});

it('retires an old Manager handoff without assigning an ID to its approved proposal', () => {
  const director = conversationId({ kind: 'daemon' });
  const manager = conversationId({ kind: 'repository', repositoryDirectory: '/blog' });
  const saved = { eventId: 'handoff', requestId: 'handoff', operationId: 'operation', conversationId: manager,
    source: 'director', occurredAt: '2026-12-06T00:00:00.000Z', acceptedSequence: 1, lane: 'other',
    event: { kind: 'director_message', directorConversationId: director, text: 'Previously approved', origin: 'human',
      repositoryDirectory: '/blog', registration: { directorConversationId: director, managerId: manager,
        revision: 4, repositoryDirectory: '/blog', summary: { objective: '記事一覧', outOfScope: [],
          acceptanceCriteria: ['一覧できる'], constraints: [] } } } };
  expect(isRetiredProposalEvent(saved)).toBe(true);
  const { operationId: _operationId, acceptedSequence: _acceptedSequence, lane: _lane, ...input } = saved;
  expect(EventInputSchema.safeParse(input).success).toBe(false);
  expect(saved.event.registration).not.toHaveProperty('proposalId');
});
