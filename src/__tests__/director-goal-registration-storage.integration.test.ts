import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { conversationId } from '../infra/conversations/identity.js';
import type { AcceptedEvent } from '../core/daemon/events.js';
import type { DirectorRegistrationProgress } from '../core/daemon/goalRegistration.js';
import { goalInput } from './helpers/goal-fixtures.js';

function proposalEvent(): AcceptedEvent {
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: '/repository' });
  const directorId = conversationId({ kind: 'daemon' });
  return { eventId: 'director-proposal-4', requestId: 'director-proposal-4', operationId: randomUUID(),
    conversationId: managerId, source: 'director', acceptedSequence: 1, lane: 'other', occurredAt: new Date().toISOString(),
    event: { kind: 'director_message', directorConversationId: directorId, origin: 'human', text: 'Approved proposal',
      repositoryDirectory: '/repository', registration: {
        directorConversationId: directorId, revision: 4, managerId, repositoryDirectory: '/repository', summary: goalInput(),
      } } };
}

it('restores an undelivered approved proposal with its original operation identity', async () => {
  const directory = getGlobalConfigDir();
  const event = proposalEvent();
  await new FileEventStore(directory).accept(event);
  const restored = await new FileEventStore(directory).restore();
  const pending = [];
  for await (const value of restored.pending) pending.push(value);
  expect(pending).toEqual([{ state: 'queued', event }]);
  expect(await new FileEventStore(directory).accept({ ...event, operationId: randomUUID(), acceptedSequence: 2 }))
    .toEqual({ kind: 'duplicate', event, state: 'queued' });
});

it('preserves registration progress through start, result persistence and settlement', async () => {
  const directory = getGlobalConfigDir();
  const store = new FileEventStore(directory);
  const event = proposalEvent();
  await store.accept(event);
  const progress: DirectorRegistrationProgress = { state: 'completed', decision: { kind: 'goal' },
    goals: [{ id: '11111111-1111-4111-8111-111111111111', repositoryDirectory: '/repository', acceptanceCriteriaIndices: [0] }],
    createdGoalIds: ['11111111-1111-4111-8111-111111111111'] };
  await store.saveDirectorRegistration(event.operationId, progress);
  const turn = { conversationId: event.conversationId, operationId: event.operationId, generation: 1 };
  await store.markStarted(event.eventId, turn);
  const result = { ...turn, event, outcome: { kind: 'completed' as const, result: { kind: 'notice' as const, message: '' } } };
  await store.saveResult(event.eventId, result);
  await store.markSettled(event.eventId, result);
  expect(await new FileEventStore(directory).readDirectorRegistration(event.operationId, new AbortController().signal)).toEqual(progress);
  expect(await new FileEventStore(directory).readDirectorDelegationEvent(event.operationId, new AbortController().signal)).toEqual(event);
});

it('rejects a different proposal using the same durable registration key', async () => {
  const directory = getGlobalConfigDir();
  const original = proposalEvent();
  await new FileEventStore(directory).accept(original);
  if (original.event.kind !== 'director_message' || original.event.registration === undefined) throw new Error('Expected approved proposal');
  const changed = { ...original, operationId: randomUUID(), acceptedSequence: 2, event: {
    ...original.event, registration: { ...original.event.registration, summary: { ...goalInput(), objective: 'Different agreement' } },
  } };
  await expect(new FileEventStore(directory).accept(changed)).rejects.toThrow();
  expect(await new FileEventStore(directory).readDirectorDelegationEvent(original.operationId, new AbortController().signal)).toEqual(original);
});
