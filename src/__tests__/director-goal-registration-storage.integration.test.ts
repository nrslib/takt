import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { EventRecordWriteSchema } from '../infra/daemon/eventRecord.js';
import { recoverDirectorRegistration } from '../features/manager/directorGoalRegistrationRecovery.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { conversationId } from '../infra/conversations/identity.js';
import type { AcceptedEvent } from '../core/daemon/events.js';
import { DirectorRegistrationProgressSchema, type DirectorRegistrationProgress } from '../core/daemon/goalRegistration.js';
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

async function storedQuestionFixture(state: 'running' | 'settling' | 'settled', registration: unknown) {
  const directory = getGlobalConfigDir();
  const event = proposalEvent();
  if (event.event.kind !== 'director_message' || event.event.registration === undefined) throw new Error('Expected approved proposal');
  const context = { operationId: event.operationId, proposal: event.event.registration };
  const store = new FileEventStore(directory);
  await store.accept(event);
  const turn = { conversationId: event.conversationId, operationId: event.operationId, generation: 1 };
  await store.markStarted(event.eventId, turn);
  const result = { ...turn, event, outcome: { kind: 'completed' as const,
    result: { kind: 'notice' as const, message: 'Registration decision processed' } } };
  if (state !== 'running') await store.saveResult(event.eventId, result);
  if (state === 'settled') await store.markSettled(event.eventId, result);
  const records = join(directory, 'daemon-events');
  const names = readdirSync(records).filter((name) => name.endsWith('.json'));
  expect(names).toHaveLength(1);
  const path = join(records, names[0]!);
  const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...record, registration }));
  return { directory, context, event, result, path, store: new FileEventStore(directory) };
}

function legacyQuestionProgress(state: 'question' | 'running' | 'failed', questionId?: string) {
  return { state, operation: 'question', decision: { kind: 'question', body: '担当リポジトリの追加が必要です' },
    goals: [], createdGoalIds: [], ...(questionId === undefined ? {} : { questionId }),
    ...(state === 'failed' ? { error: 'Saved notification failure' } : {}) };
}

it.each(['running', 'settling', 'settled'] as const)(
  'reads a legacy completed question as a returned proposal from a %s record', async (state) => {
    const legacy = legacyQuestionProgress('question', randomUUID());
    const f = await storedQuestionFixture(state, legacy);
    const bytes = readFileSync(f.path, 'utf8');
    const signal = new AbortController().signal;
    const expected = { state: 'returned', decision: legacy.decision, goals: [], createdGoalIds: [] };
    expect((await f.store.restore()).lastAcceptedSequence).toBe(1);
    expect(await f.store.readDirectorDelegationEvent(f.event.operationId, signal)).toEqual(f.event);
    expect(await f.store.readDirectorRegistration(f.event.operationId, signal)).toEqual(expected);
    expect(JSON.parse((await f.store.readDirectorDelegation(f.event.operationId, signal))!.reply!))
      .toEqual({ state: 'returned', proposal: f.context.proposal, reason: legacy.decision.body });
    expect(await recoverDirectorRegistration(f.directory, f.context, 'Manager interrupted', signal)).toEqual(expected);
    expect(readFileSync(f.path, 'utf8')).toBe(bytes);
    await f.store.saveDirectorRegistration(f.event.operationId, DirectorRegistrationProgressSchema.parse(expected));
    await f.store.saveResult(f.event.eventId, f.result);
    await f.store.markSettled(f.event.eventId, f.result);
    expect(JSON.parse(readFileSync(f.path, 'utf8'))).toMatchObject({ state: 'settled', event: f.event, registration: expected });
    expect(JSON.parse(readFileSync(f.path, 'utf8')).registration).toEqual(expected);
  },
);

it.each([
  { state: 'running' as const, questionId: undefined },
  { state: 'failed' as const, questionId: undefined },
  { state: 'failed' as const, questionId: '11111111-1111-4111-8111-111111111111' },
])('terminates legacy question progress without retrying: %j', async ({ state, questionId }) => {
  const legacy = legacyQuestionProgress(state, questionId);
  const f = await storedQuestionFixture('running', legacy);
  const signal = new AbortController().signal;
  const progress = await f.store.readDirectorRegistration(f.event.operationId, signal);
  expect(progress).toEqual({ state: 'failed', decision: legacy.decision, goals: [], createdGoalIds: [],
    error: state === 'failed' ? legacy.error : expect.any(String) });
  expect(await recoverDirectorRegistration(f.directory, f.context, 'New recovery failure', signal)).toEqual(progress);
  expect(await f.store.readDirectorDelegationEvent(f.event.operationId, signal)).toEqual(f.event);
  await f.store.saveResult(f.event.eventId, f.result);
  await f.store.markSettled(f.event.eventId, f.result);
  expect(JSON.parse(readFileSync(f.path, 'utf8')).registration).toEqual(progress);
});

it.each([
  { ...legacyQuestionProgress('question', '11111111-1111-4111-8111-111111111111'), state: 'returned' },
  { ...legacyQuestionProgress('question', '11111111-1111-4111-8111-111111111111'), state: 'unknown' },
  legacyQuestionProgress('question'),
  { ...legacyQuestionProgress('question', '11111111-1111-4111-8111-111111111111'), decision: { kind: 'goal' } },
])('rejects invalid legacy registration shapes instead of repairing them: %j', async (registration) => {
  const f = await storedQuestionFixture('running', registration);
  await expect(f.store.readDirectorRegistration(f.event.operationId, new AbortController().signal)).rejects.toThrow();
});

it.each(['question', 'running', 'failed'] as const)('rejects new writes of legacy %s question progress', async (state) => {
  const registration = legacyQuestionProgress(state, state === 'running' ? undefined : randomUUID());
  const f = await storedQuestionFixture('running', registration);
  expect(DirectorRegistrationProgressSchema.safeParse(registration).success).toBe(false);
  expect(EventRecordWriteSchema.safeParse(JSON.parse(readFileSync(f.path, 'utf8'))).success).toBe(false);
});

it.each(['running', 'failed'] as const)('preserves current %s progress with a goal operation', async (state) => {
  const current = { ...legacyQuestionProgress(state), operation: 'goal' };
  const f = await storedQuestionFixture('running', current);
  expect(await f.store.readDirectorRegistration(f.event.operationId, new AbortController().signal)).toEqual(current);
});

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

it.each(['completed', 'failed'] as const)('preserves the returned proposal and reason through %s settlement and reload', async (kind) => {
  const directory = getGlobalConfigDir();
  const store = new FileEventStore(directory);
  const event = proposalEvent();
  if (event.event.kind !== 'director_message' || event.event.registration === undefined) throw new Error('Expected approved proposal');
  const proposal = event.event.registration;
  const reason = '受け入れ条件を保つには担当外のリポジトリが必要です';
  await store.accept(event);
  const turn = { conversationId: event.conversationId, operationId: event.operationId, generation: 1 };
  await store.markStarted(event.eventId, turn);
  const progress = DirectorRegistrationProgressSchema.parse({ state: 'returned', decision: { kind: 'question', body: reason },
    goals: [], createdGoalIds: [] });
  await store.saveDirectorRegistration(event.operationId, progress);
  const outcome = kind === 'completed'
    ? { kind, result: { kind: 'notice' as const, message: 'Registration decision processed' } }
    : { kind, message: 'Manager disconnected after returning the proposal' };
  const result = { ...turn, event, outcome };
  await store.saveResult(event.eventId, result);
  await store.markSettled(event.eventId, result);
  const restored = new FileEventStore(directory);
  const signal = new AbortController().signal;
  expect(await restored.readDirectorRegistration(event.operationId, signal)).toEqual(progress);
  expect(await restored.readDirectorDelegationEvent(event.operationId, signal)).toEqual(event);
  const delegation = await restored.readDirectorDelegation(event.operationId, signal);
  expect(delegation).toMatchObject({ state: 'settled' });
  expect(JSON.parse(delegation!.reply!)).toEqual({ state: 'returned', proposal, reason });
  expect(await restored.accept({ ...event, operationId: randomUUID(), acceptedSequence: 2 }))
    .toEqual({ kind: 'duplicate', event, state: 'settled' });
});
