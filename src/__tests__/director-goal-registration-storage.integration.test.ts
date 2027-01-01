import { randomUUID } from 'node:crypto';
import * as files from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { conversationId } from '../infra/conversations/identity.js';
import type { AcceptedEvent } from '../core/daemon/events.js';
import { DirectorRegistrationProgressSchema, type DirectorRegistrationProgress } from '../core/daemon/goalRegistration.js';
import { goalInput } from './helpers/goal-fixtures.js';

vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof files>() }));

function proposalEvent(): AcceptedEvent {
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: '/repository' });
  const directorId = conversationId({ kind: 'daemon' });
  return { eventId: 'director-proposal-4', requestId: 'director-proposal-4', operationId: randomUUID(),
    conversationId: managerId, source: 'director', acceptedSequence: 1, lane: 'other', occurredAt: new Date().toISOString(),
    event: { kind: 'director_message', directorConversationId: directorId, origin: 'human', text: 'Approved proposal',
      repositoryDirectory: '/repository', registration: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        directorConversationId: directorId, revision: 4, managerId, repositoryDirectory: '/repository', summary: goalInput(),
      } } };
}

it.each(['running', 'failed'] as const)('preserves current %s progress with a goal operation', async (state) => {
  const directory = getGlobalConfigDir();
  const store = new FileEventStore(directory);
  const event = proposalEvent();
  const current: DirectorRegistrationProgress = { state, operation: 'goal', decision: { kind: 'goal' },
    goals: [], createdGoalIds: [], ...(state === 'failed' ? { error: 'Saved registration failure' } : {}) };
  await store.accept(event);
  await store.markStarted(event.eventId, { conversationId: event.conversationId, operationId: event.operationId, generation: 1 });
  await store.saveDirectorRegistration(event.operationId, current);
  expect(await new FileEventStore(directory).readDirectorRegistration(event.operationId, new AbortController().signal)).toEqual(current);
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

it('saves registration progress after a one-time EIO without rerunning the registration action', async () => {
  const directory = getGlobalConfigDir();
  const eventDirectory = join(directory, 'daemon-events');
  const store = new FileEventStore(directory);
  const event = proposalEvent();
  const signal = new AbortController().signal;
  await store.accept(event);
  const progress: DirectorRegistrationProgress = { state: 'failed', goals: [], createdGoalIds: [], error: 'Manager disconnected' };
  const reconcile = vi.fn(() => progress);
  const failSync = vi.fn(async () => { throw Object.assign(new Error('Progress sync failed'), { code: 'EIO' }); });
  const open = files.open;
  const opened = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    const file = await open(...args);
    const [path, flags] = args;
    if (flags === 'wx' && dirname(String(path)) === eventDirectory && String(path).endsWith('.tmp')
      && failSync.mock.calls.length === 0) file.sync = failSync;
    return file;
  });

  try {
    await store.withDirectorRegistrationLock(event.operationId, signal, async (measureWrite) => {
      await store.saveDirectorRegistration(event.operationId, reconcile(), measureWrite);
    });
  } finally { opened.mockRestore(); }
  expect(failSync).toHaveBeenCalledOnce();
  expect(reconcile).toHaveBeenCalledOnce();
  expect(await new FileEventStore(directory).readDirectorRegistration(event.operationId, signal)).toEqual(progress);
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

it.each([{ summary: { ...goalInput(), objective: 'Different agreement' } }, { createIssue: true }] as const)(
  'rejects different approval content using the same durable registration key (%j)', async (change) => {
  const directory = getGlobalConfigDir();
  const original = proposalEvent();
  await new FileEventStore(directory).accept(original);
  if (original.event.kind !== 'director_message' || original.event.registration === undefined) throw new Error('Expected approved proposal');
  const changed = { ...original, operationId: randomUUID(), acceptedSequence: 2, event: {
    ...original.event, registration: { ...original.event.registration, ...change },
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
  const progress = DirectorRegistrationProgressSchema.parse({ state: 'returned', decision: { kind: 'return', reason },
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
