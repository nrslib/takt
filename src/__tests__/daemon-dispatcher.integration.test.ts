import { describe, expect, it, vi } from 'vitest';
import { dirname, join } from 'node:path';
import * as files from 'node:fs/promises';
import { accepted, deferred, harness, input, MemoryEventStore, ControlledTurnRunner, turnState } from './helpers/controlledDaemon.js';
import { createDaemonDispatcher } from '../features/daemon/dispatcher.js';
import type { TurnIdentity, TurnResult } from '../core/daemon/messages.js';
import type { AssistantCliOverrides } from '../core/config/provider-resolution.js';
import { parseDaemonProcessMessage, TURN_PROTOCOL_VERSION } from '../core/daemon/processProtocol.js';
import { conversationId } from '../infra/conversations/identity.js';
import type { AcceptedEvent, TurnEvent } from '../core/daemon/events.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { installDaemonErrorLog } from '../infra/daemon/diagnostics.js';
import { DaemonStorageDeadlineError } from '../infra/daemon/io.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import type { EventStore } from '../core/daemon/ports.js';
import type { ConversationProgress } from '../shared/types/conversation-activity.js';

const interrupt = (turn: TurnIdentity) => ({ kind: 'interrupt' as const, ...turn });

vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof files>() }));

async function storedDispatcher(h: Awaited<ReturnType<typeof harness>>, store: EventStore) {
  const runner = new ControlledTurnRunner();
  const dispatcher = await createDaemonDispatcher({
    store, runner, conversations: h.owner, stateRequests: h.stateRequests, resources: h.resources,
    limits: { maxPendingEvents: 32, maxPendingBytes: 1024 * 1024 }, onFailure: h.failures,
  });
  runner.bus = dispatcher;
  return { dispatcher, runner };
}

async function stopAfterStorageFault(dispatcher: Awaited<ReturnType<typeof createDaemonDispatcher>>) {
  await dispatcher.control({ kind: 'stop' }).catch((error: unknown) => {
    // Preserve the test assertion when the injected failure leaves an active turn behind.
    if (error instanceof AggregateError && error.errors.length === 1) {
      const cause: unknown = error.errors[0];
      if (cause instanceof Error && cause.message === 'Unsettled turns remain at shutdown') return;
    }
    throw error;
  });
}

const repositoryGoal = { repositoryDirectory: '/project', goalId: '650e8400-e29b-41d4-a716-446655440001' };
const interruptedEvents: TurnEvent[] = [
  { kind: 'task_failed', task: { ...repositoryGoal, taskName: 'merge-pr' }, result: { success: false, interrupted: false, failureReason: 'merge failed' } },
  { kind: 'task_completed', task: { ...repositoryGoal, taskName: 'build' }, result: { success: true, interrupted: false } },
  { kind: 'watch_observation', observation: { kind: 'pr_changed', ...repositoryGoal, url: 'https://example.com/pr/1', state: 'MERGED',
    targetId: 'pr', generation: 'watch-1', observedAt: '2026-11-03T00:00:00Z' } },
  { kind: 'watch_observation', observation: { kind: 'pr_conflicting', ...repositoryGoal, url: 'https://example.com/pr/1',
    targetId: 'pr', generation: 'watch-1', observedAt: '2026-11-03T00:00:00Z' } },
  { kind: 'patrol', repositoryDirectory: repositoryGoal.repositoryDirectory, goalIds: [repositoryGoal.goalId] },
];

describe('event driven daemon dispatcher', () => {
  it.each([
    { kind: 'manager', state: 'queued' }, { kind: 'manager', state: 'running' },
    { kind: 'director', state: 'queued' }, { kind: 'director', state: 'running' },
  ] as const)('restores a $kind deletion saved as $state without executing a started deletion twice', async ({ kind, state }) => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const store = new FileEventStore(directory);
    const managerId = conversationId({ kind: 'repository', repositoryDirectory: '/project' });
    const id = kind === 'manager' ? managerId : conversationId({ kind: 'daemon' });
    const command = kind === 'manager' ? { kind: 'delete_goal' as const, ...repositoryGoal }
      : { kind: 'delete_director_goal' as const, target: { ...repositoryGoal, managerId } };
    const event: AcceptedEvent = { ...input('deletion', id), operationId: 'deletion-operation', acceptedSequence: 1,
      lane: 'human', event: { kind: 'human_command', command, speaker: { namespace: 'local', id: 'operator' } } };
    await store.accept(event);
    if (state === 'running') await store.markStarted(event.eventId, { conversationId: id, operationId: event.operationId, generation: 1 });
    const restarted = await storedDispatcher(h, new FileEventStore(directory));
    try {
      if (state === 'queued') {
        const call = await restarted.runner.started(1);
        expect(call.input.event).toEqual(event);
        await restarted.runner.finish(call);
      }
      await restarted.dispatcher.drain();
      expect(restarted.runner.calls).toHaveLength(state === 'queued' ? 1 : 0);
      if (state === 'running') expect(h.applied.get(event.operationId)?.outcome.kind).toBe('interrupted');
    } finally { await restarted.dispatcher.control({ kind: 'stop' }); }
    const again = await storedDispatcher(h, new FileEventStore(directory));
    try {
      expect(await again.dispatcher.accept(event)).toMatchObject({ kind: 'accepted', operationId: event.operationId });
      await again.dispatcher.drain();
      expect(again.runner.calls).toHaveLength(0);
      expect(h.failures).not.toHaveBeenCalled();
    } finally { await again.dispatcher.control({ kind: 'stop' }); await h.dispatcher.control({ kind: 'stop' }); }
  });

  it.each(['queued', 'running'] as const)('restores an approved proposal saved as %s without replaying started registration', async (state) => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const store = new FileEventStore(directory);
    const managerId = conversationId({ kind: 'repository', repositoryDirectory: '/project' });
    const event: AcceptedEvent = { ...input('approved', managerId, 'other'), operationId: 'approved-operation', acceptedSequence: 1,
      lane: 'other', source: 'director', event: {
      kind: 'director_message', directorConversationId: conversationId({ kind: 'daemon' }), origin: 'human', text: 'Register approved proposal',
      registration: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', directorConversationId: conversationId({ kind: 'daemon' }), managerId, revision: 4,
        repositoryDirectory: '/project', summary: { objective: 'Approved', acceptanceCriteria: ['Original criterion'], outOfScope: [], constraints: [] } },
    } };
    await store.accept(event);
    if (state === 'running') await store.markStarted(event.eventId, { conversationId: managerId, operationId: event.operationId, generation: 1 });
    const restarted = await storedDispatcher(h, new FileEventStore(directory));
    try {
      if (state === 'queued') {
        const running = await restarted.runner.started(1);
        expect(running.input.event).toEqual(event);
        await restarted.runner.finish(running);
      }
      await restarted.dispatcher.drain();
      expect(restarted.runner.calls.filter((call) => call.input.event.event.kind === 'director_message')).toHaveLength(state === 'queued' ? 1 : 0);
      for (const followup of restarted.runner.calls.filter((call) => call.input.event.event.kind === 'manager_result')) {
        await restarted.runner.finish(followup);
      }
    } finally { await restarted.dispatcher.control({ kind: 'stop' }); }
    const restoredAgain = await storedDispatcher(h, new FileEventStore(directory));
    try {
      expect(await restoredAgain.dispatcher.accept(event)).toMatchObject({ kind: 'accepted', operationId: event.operationId });
      await restoredAgain.dispatcher.drain();
      expect(restoredAgain.runner.calls.filter((call) => call.input.event.event.kind === 'director_message')).toHaveLength(0);
      expect(h.failures).not.toHaveBeenCalled();
    } finally { await restoredAgain.dispatcher.control({ kind: 'stop' }); }
  });
  it('terminalizes saved turns for the same conversation in accepted order', async () => {
    const h = await harness();
    const applied: TurnResult[] = [];
    const apply = h.owner.apply.bind(h.owner);
    h.owner.apply = async (result) => { applied.push(result); await apply(result); };
    const directorId = conversationId({ kind: 'daemon' });
    const managerId = conversationId({ kind: 'repository', repositoryDirectory: '/project' });
    const firstEvent = { ...input('first', 'conversation'), operationId: 'first-operation', acceptedSequence: 1, lane: 'human' } as AcceptedEvent;
    const legacyEvent = { ...input('legacy', 'conversation', 'other'), source: 'director', operationId: 'legacy-operation', acceptedSequence: 2,
      lane: 'other', event: { kind: 'director_message', directorConversationId: directorId, text: 'Saved registration',
        registration: { directorConversationId: directorId, revision: 1, managerId, repositoryDirectory: '/project',
          summary: { objective: 'Legacy goal', outOfScope: [], acceptanceCriteria: ['Goal is registered'], constraints: [] } } } } as unknown as AcceptedEvent;
    const firstTurn = { conversationId: 'conversation', operationId: firstEvent.operationId, generation: 1 };
    h.store.records.set(firstEvent.eventId, { state: 'running', event: firstEvent, turn: firstTurn });
    h.store.records.set(legacyEvent.eventId, { state: 'queued', event: legacyEvent });
    const runner = new ControlledTurnRunner();
    const restored = await createDaemonDispatcher({ store: h.store, runner, conversations: h.owner, stateRequests: h.stateRequests,
      resources: h.resources, limits: { maxPendingEvents: 32, maxPendingBytes: 1024 * 1024 }, onFailure: h.failures });
    runner.bus = restored;

    try {
      await restored.drain();
      expect(applied.map((result) => result.operationId)).toEqual(['first-operation', 'legacy-operation']);
      expect(applied.map((result) => result.outcome.kind)).toEqual(['interrupted', 'failed']);
      expect(runner.calls.map((call) => call.input.event.event.kind)).toEqual(['manager_result']);
      expect(h.failures).not.toHaveBeenCalled();
    } finally {
      await restored.control({ kind: 'stop' });
      await h.dispatcher.control({ kind: 'stop' });
    }
  });
  it.each([
    { kind: 'fire_director_manager' as const, managerId: `manager-${'a'.repeat(64)}` },
    { kind: 'add_director_manager' as const, repositoryDirectories: ['/work/blog', '/work/infra'], assignmentLockTiming: { attempt: 1, lockWaitMs: 0 } },
  ])('rejects $kind from a human command that is not a message without blocking other state requests', async (request) => {
    const h = await harness();
    await h.dispatcher.accept({ ...input('summary'), event: { kind: 'human_command',
      command: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'dismiss_summary', revision: 1, conversationId: input('summary').conversationId }, speaker: { namespace: 'test', id: 'operator' } } });
    const active = await h.runner.started(1);
    try {
      expect(await h.dispatcher.request(active.turn, request, active.signal))
        .toMatchObject({ kind: 'error', code: 'forbidden' });
      expect(h.stateRequests.handle).not.toHaveBeenCalled();
      expect(await h.dispatcher.request(active.turn, { kind: 'get_delivery', conversationId: 'conversation' }, active.signal))
        .toMatchObject({ kind: 'delivery' });
    } finally { await h.dispatcher.control({ kind: 'stop' }); }
  });
  it('restores queued image messages in order with their own attachment IDs and does not replay them again', async () => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const first = await storedDispatcher(h, new FileEventStore(directory));
    const imageA = '11111111-1111-4111-8111-111111111111';
    const imageB = '22222222-2222-4222-8222-222222222222';
    const messageA = { kind: 'message' as const, text: 'First image [Image #1]', imageAttachmentIds: [imageA] };
    const messageB = { kind: 'message' as const, text: 'Second image [Image #2]', imageAttachmentIds: [imageB] };
    const queued = [messageA, messageB].map((command, index) => ({ ...input(`image-${index}`), event: {
      kind: 'human_command' as const, command, speaker: { namespace: 'test', id: 'operator' },
    } }));
    try {
      await first.dispatcher.accept(input('blocking-turn'));
      await first.runner.started(1);
      for (const event of queued) expect(await first.dispatcher.accept(event)).toMatchObject({ kind: 'accepted' });
      expect(first.runner.calls).toHaveLength(1);
    } finally { await first.dispatcher.control({ kind: 'stop' }); }

    const restarted = await storedDispatcher(h, new FileEventStore(directory));
    try {
      for (const [index, expected] of queued.entries()) {
        const running = await restarted.runner.started(index + 1);
        expect(running.input.event.event).toEqual(expected.event);
        const delivered = parseDaemonProcessMessage({ protocolVersion: TURN_PROTOCOL_VERSION, launchId: 'image-launch',
          kind: 'start_turn', input: running.input }, 'image-launch');
        expect(delivered).toMatchObject({ kind: 'start_turn', input: { event: { event: expected.event } } });
        await restarted.runner.finish(running);
      }
      expect(restarted.runner.calls).toHaveLength(2);
    } finally { await restarted.dispatcher.control({ kind: 'stop' }); }

    const restoredAgain = await storedDispatcher(h, new FileEventStore(directory));
    try {
      for (const event of queued) expect(await restoredAgain.dispatcher.accept(event)).toMatchObject({ kind: 'accepted' });
      await restoredAgain.dispatcher.drain();
      expect(restoredAgain.runner.calls).toHaveLength(0);
      expect(h.failures).not.toHaveBeenCalled();
    } finally { await restoredAgain.dispatcher.control({ kind: 'stop' }); }
  });
  it.each([false, true])('persists interrupted image references when the child omits interruption fields (session change=%s)', async (withSessionChange) => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const { dispatcher, runner } = await storedDispatcher(h, new FileEventStore(directory));
    const imageId = '11111111-1111-4111-8111-111111111111';
    const command = { kind: 'message' as const, text: 'Inspect [Image #1]', imageAttachmentIds: [imageId] };
    try {
      await dispatcher.accept({ ...input('interrupted-image'), event: {
        kind: 'human_command', command, speaker: { namespace: 'test', id: 'operator' },
      } });
      const active = await runner.started(1);
      expect(await dispatcher.control(interrupt(active.turn))).toEqual({ kind: 'interrupted' });
      const sessionChange = withSessionChange ? { operationId: 'child-change', expectedVersion: 0,
        session: { ...turnState().session, sessionId: 'saved-session' } } : undefined;
      await runner.finish(active, { kind: 'interrupted', ...(sessionChange === undefined ? {} : { change: sessionChange }) });
      const expected = { kind: 'interrupted', change: {
        operationId: active.turn.operationId, expectedVersion: 0, ...sessionChange,
        interruptedMessage: command.text, interruptedImageAttachmentIds: [imageId],
      } };
      expect(h.applied.get(active.turn.operationId)?.outcome).toEqual(expected);
      expect(await new FileEventStore(directory).readTurns(active.turn.conversationId)).toEqual([
        expect.objectContaining({ operationId: active.turn.operationId, outcome: expected }),
      ]);
      expect(h.failures).not.toHaveBeenCalled();
    } finally { await dispatcher.control({ kind: 'stop' }); }
  });
  it('preserves director image references when an interrupted child returns no conversation change', async () => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const { dispatcher, runner } = await storedDispatcher(h, new FileEventStore(directory));
    const directorId = conversationId({ kind: 'daemon' });
    const imageId = '11111111-1111-4111-8111-111111111111';
    const command = { kind: 'message' as const, text: 'Inspect [Image #1]', imageAttachmentIds: [imageId] };
    try {
      await dispatcher.accept({ ...input('director-image', directorId), event: {
        kind: 'human_command', command, speaker: { namespace: 'local', id: 'operator' },
      } });
      const active = await runner.started(1);
      expect(await dispatcher.control(interrupt(active.turn))).toEqual({ kind: 'interrupted' });
      await runner.finish(active, { kind: 'interrupted' });
      expect(await new FileEventStore(directory).readTurns(directorId)).toEqual([
        expect.objectContaining({ outcome: { kind: 'interrupted', change: {
          operationId: active.turn.operationId, expectedVersion: 0,
          interruptedMessage: command.text, interruptedImageAttachmentIds: [imageId],
        } } }),
      ]);
      expect(h.failures).not.toHaveBeenCalled();
    } finally { await dispatcher.control({ kind: 'stop' }); }
  });
  it('delivers a pending progress backlog in FIFO order', async () => {
    const h = await harness(); await h.dispatcher.accept(input('fifo-progress'));
    const active = await h.runner.started(1);
    const entered = deferred<void>(); const release = deferred<void>();
    const observed: string[] = [];
    h.owner.progress = vi.fn(async (_turn: TurnIdentity, message: ConversationProgress) => {
      if (observed.length === 0) { entered.resolve(); await release.promise; }
      if (typeof message !== 'string' && message.kind === 'tool_event') observed.push(message.eventId);
    });
    const post = (index: number) => h.dispatcher.post({ kind: 'turn_progress', turn: active.turn, message: {
      kind: 'tool_event', eventId: String(index), event: { type: 'tool_use', toolActivity: { callId: 'call', operationId: active.turn.operationId, generation: active.turn.generation }, data: { id: String(index), tool: 'Read', input: {} } },
    } });
    const pending = [post(0)]; await entered.promise;
    try {
      for (let index = 1; index < 500; index++) pending.push(post(index));
      release.resolve(); await Promise.all(pending);
      expect(observed).toEqual(Array.from({ length: 500 }, (_, index) => String(index)));
    } finally {
      release.resolve();
      await Promise.all(pending); await h.dispatcher.control({ kind: 'stop' });
    }
  });
  it('keeps tool starts and results ordered and drains their persistence before settling the turn', async () => {
    const h = await harness(); await h.dispatcher.accept(input('history'));
    const active = await h.runner.started(1);
    const entered = deferred<void>(); const release = deferred<void>();
    const observed: ConversationProgress[] = [];
    h.owner.progress = vi.fn(async (_turn: TurnIdentity, message: ConversationProgress) => {
      if (observed.length === 0) { entered.resolve(); await release.promise; }
      observed.push(message);
    });
    const context = { callId: 'call', operationId: active.turn.operationId, generation: active.turn.generation };
    const start: ConversationProgress = { kind: 'tool_event', eventId: 'start', event: {
      type: 'tool_use', data: { id: 'tool', tool: 'Read', input: {} }, toolActivity: context,
    } };
    const result: ConversationProgress = { kind: 'tool_event', eventId: 'result', event: {
      type: 'tool_result', data: { id: 'tool', content: 'done', isError: false }, toolActivity: context,
    } };
    const first = h.dispatcher.post({ kind: 'turn_progress', turn: active.turn, message: start }); await entered.promise;
    const second = h.dispatcher.post({ kind: 'turn_progress', turn: active.turn, message: result });
    const finish = h.runner.finish(active);
    try {
      expect(h.owner.progress).toHaveBeenCalledTimes(1);
      expect(h.store.saveResult).not.toHaveBeenCalled();
      release.resolve(); await Promise.all([first, second, finish]);
      expect(observed).toEqual([start, result]);
      expect(h.store.records.get('history')?.state).toBe('settled');
      expect(h.failures).not.toHaveBeenCalled();
    } finally { release.resolve(); await h.dispatcher.control({ kind: 'stop' }); }
  });

  it.each([false, true])('orders pending text deliveries and cancels them when interrupted=%s', async (interrupted) => {
    const h = await harness();
    await h.dispatcher.accept(input('ordered-text'));
    const running = await h.runner.started(1);
    const entered = deferred<void>();
    const release = deferred<void>();
    const observed: ConversationProgress[] = [];
    h.owner.progress = vi.fn(async (_turn: TurnIdentity, message: ConversationProgress, signal: AbortSignal) => {
      if (typeof message !== 'string' && message.kind === 'turn_text' && message.message === 'first') {
        entered.resolve(); await release.promise;
      }
      if (!signal.aborted) observed.push(message);
    });
    const post = (message: ConversationProgress) => h.dispatcher.post({ kind: 'turn_progress', turn: running.turn, message });
    const first = post({ kind: 'turn_text', message: 'first' });
    await entered.promise;
    const second = post({ kind: 'turn_text', message: 'second' });
    const tool = post({ kind: 'tool', tool: 'Bash', description: '調査' });
    try {
      expect(h.owner.progress).toHaveBeenCalledTimes(1);
      if (interrupted) await h.dispatcher.control(interrupt(running.turn));
      const finishing = h.runner.finish(running);
      expect(h.store.saveResult).not.toHaveBeenCalled();
      release.resolve();
      await Promise.all([first, second, tool, finishing]);
      expect(observed).toEqual(interrupted ? [] : [
        { kind: 'turn_text', message: 'first' }, { kind: 'turn_text', message: 'second' },
        { kind: 'tool', tool: 'Bash', description: '調査' },
      ]);
      expect(h.applied.get(running.turn.operationId)?.outcome.kind).toBe(interrupted ? 'interrupted' : 'completed');
      expect(h.failures).not.toHaveBeenCalled();
    } finally { release.resolve(); await Promise.all([first, second, tool]); await h.dispatcher.control({ kind: 'stop' }); }
  });

  it.each(['starting', 'reading'] as const)('redelivers an event interrupted by shutdown while %s before provider execution', async (phase) => {
    const h = await harness();
    const entered = deferred<void>();
    const release = deferred<void>();
    if (phase === 'starting') h.store.beforeStart = async () => { entered.resolve(); await release.promise; };
    else {
      const snapshot = h.owner.snapshot;
      h.owner.snapshot = vi.fn(async (id, request) => { entered.resolve(); await release.promise; return snapshot(id, request); });
    }
    await h.dispatcher.accept(input('E1', 'conversation', 'other'));
    await entered.promise;
    const stopping = h.dispatcher.control({ kind: 'stop' });
    release.resolve();
    await stopping;
    expect(h.store.records.get('E1')?.state).toBe('queued');
    expect(h.runner.calls).toHaveLength(0);

    const restarted = await storedDispatcher(h, h.store);
    const redelivered = await restarted.runner.started(1);
    expect(redelivered.input.event).toEqual(h.store.records.get('E1')?.event);
    await restarted.runner.finish(redelivered);
    await restarted.dispatcher.control({ kind: 'stop' });
  });

  it.each(interruptedEvents)('redelivers $kind interrupted by shutdown in its original queue position', async (event) => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const first = await storedDispatcher(h, new FileEventStore(directory));
    await first.dispatcher.accept({ ...input('E1', 'conversation', 'other'), event });
    const active = await first.runner.started(1);
    await first.dispatcher.accept({ ...input('E2', 'conversation', 'other'), event });

    expect(await first.dispatcher.control({ kind: 'stop' })).toEqual({ kind: 'stopped' });
    expect(first.runner.calls).toHaveLength(1);
    const pending = [];
    for await (const record of (await new FileEventStore(directory).restore()).pending) pending.push(record);
    expect(pending).toEqual(expect.arrayContaining([{ state: 'queued', event: active.input.event }]));

    const restarted = await storedDispatcher(h, new FileEventStore(directory));
    const redelivered = await restarted.runner.started(1);
    expect(redelivered.input.event).toEqual(active.input.event);
    await restarted.runner.finish(redelivered);
    const next = await restarted.runner.started(2);
    expect(next.input.event.eventId).toBe('E2');
    await restarted.runner.finish(next);
    expect(restarted.runner.calls).toHaveLength(2);
    expect(h.failures).not.toHaveBeenCalled();
    await restarted.dispatcher.control({ kind: 'stop' });
  });

  it.each(['running', 'settling'] as const)('redelivers an event restored as %s before later queued events', async (state) => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const store = new FileEventStore(directory);
    const event: AcceptedEvent = { ...input('E1', 'conversation', 'other'), event: interruptedEvents[0]!,
      operationId: 'saved-operation', acceptedSequence: 1, lane: 'other' };
    const turn = { conversationId: event.conversationId, operationId: event.operationId, generation: 42 };
    await store.accept(event);
    await store.markStarted(event.eventId, turn);
    if (state === 'settling') await store.saveResult(event.eventId, { ...turn, event, outcome: { kind: 'deferred' } });
    await store.accept({ ...input('E2', 'conversation', 'other'), operationId: 'next-operation', acceptedSequence: 2, lane: 'other' });

    const restarted = await storedDispatcher(h, new FileEventStore(directory));
    const redelivered = await restarted.runner.started(1);
    expect(redelivered.input.event).toEqual(event);
    expect(redelivered.turn.generation).toBeGreaterThan(turn.generation);
    await restarted.runner.finish(redelivered);
    const next = await restarted.runner.started(2);
    expect(next.input.event.eventId).toBe('E2');
    await restarted.runner.finish(next);
    expect(h.failures).not.toHaveBeenCalled();
    await restarted.dispatcher.control({ kind: 'stop' });
  });

  it.each(['finish', 'shutdown'] as const)('does not redeliver a manually interrupted event after %s and restart', async (completion) => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const first = await storedDispatcher(h, new FileEventStore(directory));
    await first.dispatcher.accept(input('E1', 'conversation', 'other'));
    const active = await first.runner.started(1);
    await first.dispatcher.control(interrupt(active.turn));
    if (completion === 'finish') await first.runner.finish(active, { kind: 'interrupted' });
    await first.dispatcher.control({ kind: 'stop' });

    expect(h.applied.get(active.turn.operationId)?.outcome.kind).toBe('interrupted');
    const restarted = await storedDispatcher(h, new FileEventStore(directory));
    await restarted.dispatcher.drain();
    expect(restarted.runner.calls).toHaveLength(0);
    expect(await restarted.dispatcher.accept(input('E1', 'conversation', 'other'))).toMatchObject({ operationId: active.turn.operationId });
    await restarted.dispatcher.drain();
    expect(restarted.runner.calls).toHaveLength(0);
    await restarted.dispatcher.control({ kind: 'stop' });
  });

  it('keeps /verify as an interrupted ordinary message in the director conversation', async () => {
    const h = await harness();
    await h.dispatcher.accept({ ...input('verify', conversationId({ kind: 'daemon' })), event: {
      kind: 'human_command', command: { kind: 'message', text: '/verify' }, speaker: { namespace: 'test', id: 'operator' },
    } });
    const active = await h.runner.started(1);
    await h.dispatcher.control(interrupt(active.turn));
    await h.runner.finish(active, { kind: 'interrupted' });
    expect(h.applied.get(active.turn.operationId)?.outcome.change?.interruptedMessage).toBe('/verify');
    await h.dispatcher.control({ kind: 'stop' });
  });

  it('accepts and persists H1/H2 during T1 without waiting for provider completion', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    const replies = await Promise.all([h.dispatcher.accept(input('H1')), h.dispatcher.accept(input('H2'))]);
    expect(replies.map((reply) => reply.kind)).toEqual(['accepted', 'accepted']);
    expect(h.store.records.get('H1')?.state).toBe('queued');
    expect(h.store.records.get('H2')?.state).toBe('queued');
    expect(t1.signal.aborted).toBe(false);
    expect(h.runner.calls).toHaveLength(1);
    await h.runner.finish(t1);
    expect((await h.runner.started(2)).input.event.eventId).toBe('H1');
  });

  it('runs H1 H2 E1 E2 after T1, with global human priority', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    for (const [id, lane] of [['E1', 'other'], ['H1', 'human'], ['E2', 'other'], ['H2', 'human']] as const) {
      await h.dispatcher.accept(input(id, 'conversation', lane));
    }
    await h.runner.finish(t1);
    for (const count of [2, 3, 4, 5]) await h.runner.finish(await h.runner.started(count));
    expect(h.runner.calls.map((call) => call.input.event.eventId)).toEqual(['T1', 'H1', 'H2', 'E1', 'E2']);
  });

  it('preserves acceptance order when Slack persistence completes before the earlier TUI message', async () => {
    const h = await harness();
    const first = deferred<void>();
    h.store.beforeAccept = async (event) => { if (event.eventId === 'H1') await first.promise; };
    const h1 = h.dispatcher.accept(input('H1'));
    const h2 = await h.dispatcher.accept({ ...input('H2'), source: 'slack' });
    accepted(h2);
    expect(h.runner.calls).toHaveLength(0);
    first.resolve();
    const reply = await h1;
    accepted(reply);
    expect(reply.acceptedSequence).toBeLessThan(h2.acceptedSequence);
    const t1 = await h.runner.started(1);
    expect(t1.input.event.eventId).toBe('H1');
    await h.runner.finish(t1);
    expect((await h.runner.started(2)).input.event.eventId).toBe('H2');
  });

  it('starts different conversations in parallel while workspace repositories share a conversation slot', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('repo-a', 'workspace'));
    const first = await h.runner.started(1);
    await h.dispatcher.accept(input('repo-b', 'workspace'));
    await h.dispatcher.accept(input('independent', 'other-conversation'));
    expect((await h.runner.started(2)).input.event.eventId).toBe('independent');
    expect(h.runner.calls).toHaveLength(2);
    await h.runner.finish(first);
    expect((await h.runner.started(3)).input.event.eventId).toBe('repo-b');
  });

  it('accepts another conversation while state reading is paused and cancels before provider start', async () => {
    const h = await harness();
    const entered = deferred<TurnIdentity>();
    const release = deferred<void>();
    const snapshot = h.owner.snapshot;
    h.owner.snapshot = vi.fn(async (id, request) => {
      entered.resolve(h.store.markStarted.mock.calls[0]![1]);
      await release.promise;
      return snapshot(id, request);
    });
    await h.dispatcher.accept(input('T1'));
    const turn = await entered.promise;
    expect(await h.dispatcher.accept(input('H1'))).toMatchObject({ kind: 'accepted' });
    expect(await h.dispatcher.control(interrupt(turn))).toEqual({ kind: 'interrupted' });
    release.resolve();
    await h.dispatcher.drain();
    expect(h.runner.calls.map((call) => call.input.event.eventId)).toEqual(['H1']);
    expect(h.applied.get(turn.operationId)?.outcome.kind).toBe('interrupted');
  });

  it('interrupts only T1, retains H1/H2, and ignores stale interrupts and results during T2', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    await h.dispatcher.accept(input('H1'));
    await h.dispatcher.accept(input('H2'));
    expect(await h.dispatcher.control(interrupt(t1.turn))).toEqual({ kind: 'interrupted' });
    expect(t1.signal.aborted).toBe(true);
    expect(h.runner.calls).toHaveLength(1);
    // 終了確認までは同じ session の次ターンを開始しない。
    await h.runner.finish(t1);
    const t2 = await h.runner.started(2);
    expect(h.applied.get(t1.turn.operationId)?.outcome.kind).toBe('interrupted');
    expect(await h.dispatcher.control(interrupt(t1.turn))).toEqual({ kind: 'ignored' });
    expect(await h.dispatcher.control(interrupt({ ...t2.turn, generation: t1.turn.generation }))).toEqual({ kind: 'ignored' });
    await h.runner.finish(t1, { kind: 'completed', result: { kind: 'reply', message: 'late' } });
    await h.runner.progress(t1, 'stale progress');
    expect(h.owner.progress).not.toHaveBeenCalled();
    expect(h.owner.apply).toHaveBeenCalledTimes(1);
    expect(t2.signal.aborted).toBe(false);
    await h.runner.finish(t2);
    expect((await h.runner.started(3)).input.event.eventId).toBe('H2');
  });

  it.each(['completed', 'failed'] as const)('discards %s changes received after interruption', async (kind) => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    await h.dispatcher.control(interrupt(t1.turn));
    const change = { operationId: 'obsolete-change', expectedVersion: 0, session: { ...turnState().session, sessionId: 'obsolete' } };
    await h.runner.finish(t1, kind === 'completed'
      ? { kind, change, result: { kind: 'reply', message: 'late' } }
      : { kind, change, message: 'late failure' });
    expect(h.applied.get(t1.turn.operationId)?.outcome).toEqual({ kind: 'interrupted', change: {
      operationId: t1.turn.operationId, expectedVersion: 0, interruptedMessage: 'T1',
    } });
    expect(h.store.records.get('T1')).toMatchObject({ state: 'settled', result: { outcome: { kind: 'interrupted' } } });
  });

  it('persists current interrupted cleanup changes and ignores interrupted changes from stale turns', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    await h.dispatcher.accept(input('H1'));
    await h.dispatcher.control(interrupt(t1.turn));
    const change = {
      operationId: 'interrupt-cleanup', expectedVersion: 0,
      session: { ...turnState().session, sessionId: 'resumable-session' }, approvals: [],
    };
    await h.dispatcher.post({ kind: 'turn_finished', turn: { ...t1.turn, generation: t1.turn.generation + 1 }, outcome: { kind: 'interrupted', change } });
    expect(h.owner.apply).not.toHaveBeenCalled();
    await h.runner.finish(t1, { kind: 'interrupted', change });
    const t2 = await h.runner.started(2);
    const interruptedChange = { ...change, interruptedMessage: 'T1' };
    expect(h.applied.get(t1.turn.operationId)?.outcome).toEqual({ kind: 'interrupted', change: interruptedChange });
    expect(h.store.records.get('T1')).toMatchObject({ state: 'settled', result: { outcome: { kind: 'interrupted', change: interruptedChange } } });
    await h.runner.finish(t1, { kind: 'interrupted', change: { ...change, operationId: 'stale-cleanup' } });
    expect(h.owner.apply).toHaveBeenCalledTimes(1);
    expect(t2.signal.aborted).toBe(false);
  });

  it('ignores duplicate finish notifications while the first finish is being persisted', async () => {
    const h = await harness();
    const entered = deferred<void>();
    const release = deferred<void>();
    h.store.beforeSettle = async () => { entered.resolve(); await release.promise; };
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    const finishing = h.runner.finish(t1);
    await entered.promise;
    await h.runner.finish(t1, { kind: 'failed', message: 'stale' });
    expect(h.owner.apply).toHaveBeenCalledTimes(1);
    expect(h.runner.committed).toEqual([]);
    release.resolve();
    await finishing;
    expect(h.store.records.get('T1')?.state).toBe('settled');
  });

  it('rejects a failed admission, allows retry, and deduplicates both requestId and eventId', async () => {
    const h = await harness();
    h.store.beforeAccept = async () => { throw new Error('storage unavailable'); };
    expect(await h.dispatcher.accept(input('H1'))).toEqual({ kind: 'rejected', reason: 'storage' });
    expect(h.runner.calls).toHaveLength(0);
    h.store.beforeAccept = async () => {};
    const first = await h.dispatcher.accept(input('H1'));
    accepted(first);
    expect(await h.dispatcher.accept({ ...input('new-event-id'), requestId: 'H1' })).toEqual(first);
    expect(await h.dispatcher.accept({ ...input('H1'), requestId: 'new-request-id' })).toEqual(first);
    await h.dispatcher.drain();
    expect(h.runner.calls).toHaveLength(1);
    expect(h.store.records.size).toBe(1);
  });

  it('discards a rejected admission after publication and runs only the resent message', async () => {
    const h = await harness();
    h.store.afterAccept = async () => { throw new Error('acknowledgement failed after publication'); };
    expect(await h.dispatcher.accept(input('H1'))).toEqual({ kind: 'rejected', reason: 'storage' });
    expect(h.store.records.size).toBe(0);
    h.store.afterAccept = async () => {};
    await h.dispatcher.drain();
    expect(h.runner.calls).toHaveLength(0);
    accepted(await h.dispatcher.accept(input('resent-H1')));
    await h.runner.finish(await h.runner.started(1));
    await h.dispatcher.drain();
    expect(h.runner.calls.map((call) => call.input.event.eventId)).toEqual(['resent-H1']);
    expect(h.store.records.has('H1')).toBe(false);
  });

  it('deduplicates simultaneous submissions before admission persistence finishes', async () => {
    const h = await harness();
    const release = deferred<void>();
    h.store.beforeAccept = () => release.promise;
    const first = h.dispatcher.accept(input('H1'));
    const duplicate = h.dispatcher.accept(input('H1'));
    expect(first).toBe(duplicate);
    release.resolve();
    expect(await duplicate).toEqual(await first);
    expect(h.store.accept).toHaveBeenCalledTimes(1);
  });

  it('rejects new Quint requests while the same revision is saving, running, or settling', async () => {
    const h = await harness();
    const saving = deferred<void>();
    const settling = deferred<void>();
    const finishSettlement = deferred<void>();
    const submit = (requestId: string) => h.dispatcher.accept({ ...input(requestId), source: 'slack', event: {
      kind: 'human_command', command: { kind: 'verify_summary_quint', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversationId: 'conversation', revision: 4 },
      speaker: { namespace: 'test', id: 'operator' },
    } });
    h.store.beforeAccept = () => saving.promise;
    h.store.beforeSettle = () => { settling.resolve(); return finishSettlement.promise; };
    const pending = { kind: 'rejected', reason: 'verification_pending' };
    try {
      const first = submit('quint');
      const replay = submit('quint');
      expect(await submit('during-save')).toEqual(pending);
      saving.resolve();
      const receipt = await first;
      accepted(receipt);
      expect(await replay).toEqual(receipt);
      const active = await h.runner.started(1);
      expect(await submit('quint')).toEqual(receipt);
      expect(await submit('during-run')).toEqual(pending);

      const finished = h.runner.finish(active);
      await settling.promise;
      expect(await submit('quint')).toEqual({ ...receipt, terminalReplay: true });
      expect(await submit('during-settlement')).toEqual(pending);
      finishSettlement.resolve();
      await finished;
      expect(h.store.accept).toHaveBeenCalledOnce();
      expect(h.runner.calls).toHaveLength(1);
    } finally {
      saving.resolve();
      finishSettlement.resolve();
      await h.dispatcher.control({ kind: 'stop' });
    }
  });

  it('accepts a Quint request for a different proposal with the same revision', async () => {
    const h = await harness();
    const submit = (requestId: string, proposalId: string) => h.dispatcher.accept({ ...input(requestId), source: 'slack',
      event: { kind: 'human_command', command: { kind: 'verify_summary_quint', conversationId: 'conversation', proposalId, revision: 1 },
        speaker: { namespace: 'test', id: 'operator' } } });
    const firstId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const secondId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    try {
      accepted(await submit('first', firstId));
      const first = await h.runner.started(1);
      accepted(await submit('second', secondId));
      expect(await submit('duplicate', firstId)).toEqual({ kind: 'rejected', reason: 'verification_pending' });
      await h.runner.finish(first);
      const second = await h.runner.started(2);
      expect(second.input.event.event).toMatchObject({ command: { proposalId: secondId, revision: 1 } });
      await h.runner.finish(second);
    } finally { await h.dispatcher.control({ kind: 'stop' }); }
  });

  it.each(['queued', 'running'] as const)('returns the original Slack Quint receipt after restoring a %s request before delivering its result', async (state) => {
    const h = await harness();
    const store = new FileEventStore(getGlobalConfigDir());
    const id = conversationId({ kind: 'repository', repositoryDirectory: repositoryGoal.repositoryDirectory });
    const event: AcceptedEvent = { ...input('quint', id), source: 'slack', operationId: 'quint-operation', acceptedSequence: 1,
      lane: 'human', event: { kind: 'human_command', command: { kind: 'verify_summary_quint', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversationId: id, revision: 4 },
        speaker: { namespace: 'test', id: 'operator' } } };
    await store.accept(event);
    const resume = deferred<void>();
    if (state === 'running') {
      await store.markStarted(event.eventId, { conversationId: event.conversationId, operationId: event.operationId, generation: 1 });
      const saveResult = store.saveResult.bind(store);
      vi.spyOn(store, 'saveResult').mockImplementationOnce(async (...args) => { await resume.promise; await saveResult(...args); });
    }
    const restarted = await storedDispatcher(h, store);
    try {
      expect(await restarted.dispatcher.accept({ ...event, eventId: 'replayed-quint' })).toEqual({
        kind: 'accepted', eventId: event.eventId, operationId: event.operationId, acceptedSequence: event.acceptedSequence,
      });
    } finally {
      resume.resolve();
      await restarted.dispatcher.control({ kind: 'stop' });
    }
  });

  it.each(['before-publication', 'after-publication'] as const)('discards a failed admission and releases later messages (%s)', async (phase) => {
    const h = await harness();
    const entered = deferred<void>();
    const write = deferred<void>();
    const pause = async (event: Parameters<typeof h.store.accept>[0]) => {
      if (event.eventId === 'H1') { entered.resolve(); await write.promise; }
    };
    if (phase === 'before-publication') h.store.beforeAccept = pause;
    else h.store.afterAccept = pause;
    const first = h.dispatcher.accept(input('H1'));
    await entered.promise;
    accepted(await h.dispatcher.accept(input('H2')));
    expect(h.runner.calls).toHaveLength(0);
    write.reject(new Error('admission failed'));
    expect(await first).toEqual({ kind: 'rejected', reason: 'storage' });
    const second = await h.runner.started(1);
    expect(second.input.event.eventId).toBe('H2');
    await h.runner.finish(second);
    h.store.beforeAccept = async () => {};
    h.store.afterAccept = async () => {};
    await h.dispatcher.drain();
    accepted(await h.dispatcher.accept(input('resent-H1')));
    await h.runner.finish(await h.runner.started(2));
    await h.dispatcher.drain();
    expect(h.runner.calls.map((call) => call.input.event.eventId)).toEqual(['H2', 'resent-H1']);
    expect(h.store.records.has('H1')).toBe(false);
    const runner = new ControlledTurnRunner();
    const restored = await createDaemonDispatcher({
      store: h.store, runner, conversations: h.owner, stateRequests: h.stateRequests, resources: h.resources,
      limits: { maxPendingEvents: 32, maxPendingBytes: 1024 * 1024 }, onFailure: h.failures,
    });
    runner.bus = restored;
    await restored.drain();
    expect(runner.calls).toHaveLength(0);
  });

  it('keeps an unpublished start queued without calling its provider or writing the start again', async () => {
    const h = await harness();
    h.store.beforeStart = vi.fn().mockRejectedValueOnce(new Error('start storage')).mockResolvedValue(undefined);
    await h.dispatcher.accept(input('H1'));
    await h.dispatcher.drain();
    expect(h.runner.calls).toHaveLength(0);
    expect(h.owner.snapshot).not.toHaveBeenCalled();
    expect(h.store.records.get('H1')?.state).toBe('queued');
    expect(h.store.markStarted.mock.calls.map(([id, turn]) => [id, turn.generation])).toEqual([['H1', 1]]);
    expect(h.store.saveResult).not.toHaveBeenCalled();
    expect(h.failures).toHaveBeenCalledWith(expect.objectContaining({ phase: 'start' }));
  });

  it('settles a start committed before acknowledgement failure using its original generation', async () => {
    const h = await harness();
    h.store.afterStart = vi.fn().mockRejectedValueOnce(new Error('start acknowledgement failed')).mockResolvedValue(undefined);
    await h.dispatcher.accept(input('H1'));
    await h.dispatcher.accept(input('H2'));
    const next = await h.runner.started(1);
    expect(next.input.event.eventId).toBe('H2');
    expect(h.store.records.get('H1')).toMatchObject({ state: 'settled', result: { generation: 1, outcome: { kind: 'failed' } } });
    expect(h.store.markStarted.mock.calls.filter(([id]) => id === 'H1').map(([, turn]) => turn.generation)).toEqual([1]);
    await h.runner.finish(next);
  });

  const startSaveBoundaries = process.platform === 'win32' ? ['before'] as const : ['before', 'after'] as const;
  it.each(startSaveBoundaries)('runs the turn after a one-time start save EIO %s publication', async (boundary) => {
    const directory = getGlobalConfigDir();
    const eventDirectory = join(directory, 'daemon-events');
    const store = new FileEventStore(directory);
    const h = await harness();
    const { dispatcher, runner } = await storedDispatcher(h, store);
    const failure = Object.assign(new Error('Start sync failed'), { code: 'EIO' });
    const failedSync = vi.fn(async () => { throw failure; });
    const directorySynced = vi.fn();
    const published = vi.fn();
    const markStarted = store.markStarted.bind(store);
    const start = vi.spyOn(store, 'markStarted').mockImplementation(async (...args) => {
      const open = files.open;
      const rename = files.rename;
      const renamed = vi.spyOn(files, 'rename').mockImplementation(async (from, to) => {
        await rename(from, to);
        if (dirname(String(to)) === eventDirectory) published();
      });
      const opened = vi.spyOn(files, 'open').mockImplementation(async (...parameters) => {
        const handle = await open(...parameters);
        const [path, flags] = parameters;
        const isDirectorySync = path === eventDirectory && flags === 'r';
        const isTemporary = dirname(String(path)) === eventDirectory && flags === 'wx' && String(path).endsWith('.tmp');
        if ((boundary === 'before' ? isTemporary : isDirectorySync) && failedSync.mock.calls.length === 0) {
          handle.sync = failedSync;
        } else if (isDirectorySync) {
          const sync = handle.sync.bind(handle);
          handle.sync = async () => { await sync(); directorySynced(); };
        }
        return handle;
      });
      try { await markStarted(...args); } finally { opened.mockRestore(); renamed.mockRestore(); }
    });
    try {
      const event = input('start-io-failure');
      const admission = await dispatcher.accept(event);
      accepted(admission);
      await dispatcher.drain();
      expect(failedSync).toHaveBeenCalledOnce();
      expect(runner.calls.map(({ turn }) => turn.operationId)).toEqual([admission.operationId]);
      expect(published).toHaveBeenCalledOnce();
      if (boundary === 'after') expect(directorySynced).toHaveBeenCalled();
      const running = await runner.started(1);
      await runner.finish(running);
      expect(runner.committed).toEqual([running.turn]);
    } finally { start.mockRestore(); await stopAfterStorageFault(dispatcher); }
  }, 10_000);

  it('does not restart an initial start save after its deadline is exhausted', async () => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const store = new FileEventStore(directory);
    const { dispatcher, runner } = await storedDispatcher(h, store);
    const allowStart = deferred<void>();
    vi.spyOn(h.owner, 'begin').mockImplementation(() => allowStart.promise);
    const starting = deferred<void>();
    const markStarted = store.markStarted.bind(store);
    const starts = vi.spyOn(store, 'markStarted').mockImplementation((...args) => {
      const result = markStarted(...args);
      starting.resolve();
      return result;
    });
    const saveResult = vi.spyOn(store, 'saveResult');
    accepted(await dispatcher.accept(input('start-deadline')));
    const unlock = await new FileAsyncLock().acquire(join(directory, 'daemon-events', '.lock'), {
      signal: new AbortController().signal, timeoutMs: 5_000,
    });
    vi.useFakeTimers();
    try {
      allowStart.resolve();
      await starting.promise;
      await vi.advanceTimersByTimeAsync(94_000);
    } finally {
      await unlock();
      vi.useRealTimers();
    }
    await dispatcher.drain();
    expect(h.failures).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      phase: 'start', error: expect.objectContaining({ name: 'TimeoutError', message: 'I/O deadline exceeded' }),
    }));
    expect(starts).toHaveBeenCalledExactlyOnceWith('start-deadline', expect.objectContaining({ generation: 1 }));
    expect(saveResult).not.toHaveBeenCalled();
    expect(runner.calls).toEqual([]);
  }, 10_000);

  it.each(['before', 'after'] as const)('settles a failed start when the next message was saved %s the start failure', async (admissionTiming) => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const eventDirectory = join(directory, 'daemon-events');
    const store = new FileEventStore(directory);
    const { dispatcher, runner } = await storedDispatcher(h, store);
    const first = input('failed-start');
    const next = input('next-message', first.conversationId);
    const allowStart = deferred<void>();
    const starting = deferred<void>();
    const startFinished = deferred<void>();
    const retryingWrite = deferred<void>();
    const begin = h.owner.begin.bind(h.owner);
    const beginSpy = vi.spyOn(h.owner, 'begin').mockImplementationOnce(async (...args) => {
      await begin(...args);
      await allowStart.promise;
    });
    const failSync = vi.fn(async () => { throw Object.assign(new Error('Start sync failed'), { code: 'EIO' }); });
    const restoreLog = installDaemonErrorLog(async () => {}, async (message) => {
      if (message.includes('attempt=2 outcome=retry')) retryingWrite.resolve();
    });
    const markStarted = store.markStarted.bind(store);
    const starts = vi.spyOn(store, 'markStarted').mockImplementationOnce(async (...args) => {
      const open = files.open;
      const opened = vi.spyOn(files, 'open').mockImplementation(async (path, flags, mode) => {
        const handle = await open(path, flags, mode);
        if (flags === 'wx' && dirname(String(path)) === eventDirectory && String(path).endsWith('.tmp')) handle.sync = failSync;
        return handle;
      });
      try {
        const saving = markStarted(...args);
        starting.resolve();
        await saving;
      } finally {
        opened.mockRestore();
        startFinished.resolve();
      }
    });

    try {
      const firstAdmission = await dispatcher.accept(first);
      accepted(firstAdmission);
      const queuedAdmission = admissionTiming === 'before' ? await dispatcher.accept(next) : undefined;
      if (queuedAdmission !== undefined) accepted(queuedAdmission);
      const unlock = await new FileAsyncLock().acquire(join(eventDirectory, '.lock'), {
        signal: new AbortController().signal, timeoutMs: 5_000,
      });
      vi.useFakeTimers();
      try {
        try {
          allowStart.resolve();
          await starting.promise;
          await vi.advanceTimersByTimeAsync(30_000);
          expect(failSync).not.toHaveBeenCalled();
        } finally { await unlock(); }
        await vi.advanceTimersByTimeAsync(1_000);
        await retryingWrite.promise;
        await vi.advanceTimersByTimeAsync(3_000);
        await startFinished.promise;
      } finally { vi.useRealTimers(); }
      const nextAdmission = queuedAdmission ?? await dispatcher.accept(next);
      accepted(nextAdmission);
      await dispatcher.drain();

      expect(failSync).toHaveBeenCalledTimes(2);
      expect(runner.calls.map(({ input: { event } }) => event.eventId), 'The next message was accepted but did not run').toEqual([next.eventId]);
      expect(h.failures).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        phase: 'start', error: expect.objectContaining({ name: 'TimeoutError', message: 'I/O deadline exceeded' }),
      }));
      expect(starts.mock.calls.filter(([id]) => id === first.eventId)).toHaveLength(1);
      await runner.finish(await runner.started(1));
      await dispatcher.drain();

      expect(await new FileEventStore(directory).readTurns(first.conversationId)).toEqual([
        { operationId: firstAdmission.operationId, acceptedSequence: firstAdmission.acceptedSequence, pending: false,
          message: first.eventId, outcome: expect.objectContaining({ kind: 'failed' }) },
        { operationId: nextAdmission.operationId, acceptedSequence: nextAdmission.acceptedSequence, pending: false,
          message: next.eventId, outcome: { kind: 'completed', result: { kind: 'reply', message: next.eventId } } },
      ]);
    } finally {
      restoreLog();
      starts.mockRestore();
      beginSpy.mockRestore();
      allowStart.resolve();
      await stopAfterStorageFault(dispatcher);
    }
  }, 10_000);

  it('keeps a delegated result admission deadline terminal during settlement', async () => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const store = new FileEventStore(directory);
    const { dispatcher, runner } = await storedDispatcher(h, store);
    const admitted = await dispatcher.accept({ ...input('delegated-result'), source: 'director', event: {
      kind: 'director_message', origin: 'human', directorConversationId: conversationId({ kind: 'daemon' }), text: 'Inspect',
    } });
    accepted(admitted);
    const turn = await runner.started(1);
    const eventId = `manager-result-${turn.turn.operationId}`;
    const publishing = deferred<void>();
    const acceptEvent = store.accept.bind(store);
    const admissions = vi.spyOn(store, 'accept').mockImplementation((event) => {
      const result = acceptEvent(event);
      if (event.eventId === eventId) publishing.resolve();
      return result;
    });
    const apply = h.owner.apply;
    let unlock: (() => Promise<void>) | undefined;
    h.owner.apply = async (result) => {
      await apply(result);
      unlock ??= await new FileAsyncLock().acquire(join(directory, 'daemon-events', '.lock'), {
        signal: new AbortController().signal, timeoutMs: 5_000,
      });
    };
    vi.useFakeTimers();
    try {
      const finish = runner.finish(turn);
      await publishing.promise;
      await vi.advanceTimersByTimeAsync(94_000);
      await finish;
    } finally {
      await unlock?.();
      h.owner.apply = apply;
      vi.useRealTimers();
    }
    await dispatcher.drain();
    const deadline = h.failures.mock.calls.find(([failure]) => failure.phase === 'accept')?.[0].error;
    expect(deadline).toMatchObject({ name: 'TimeoutError', message: 'I/O deadline exceeded' });
    expect(h.failures).toHaveBeenCalledWith(expect.objectContaining({ phase: 'settle', error: deadline }));
    expect(admissions.mock.calls.filter(([event]) => event.eventId === eventId)).toHaveLength(1);
    expect(runner.committed).toEqual([]);
  }, 10_000);

  it.each(['checkpoint', 'apply', 'event-store'] as const)('keeps later admissions queued after %s exhausts the storage deadline', async (phase) => {
    const h = await harness();
    const exhausted = async () => { throw new DaemonStorageDeadlineError(new DOMException('I/O deadline exceeded', 'TimeoutError')); };
    if (phase === 'apply') h.owner.apply = vi.fn(exhausted);
    else if (phase === 'checkpoint') h.store.beforeResult = exhausted;
    else h.store.beforeSettle = exhausted;
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    await h.runner.finish(t1);
    accepted(await h.dispatcher.accept(input('H1')));
    accepted(await h.dispatcher.accept(input('H2')));
    await h.dispatcher.drain();
    expect(h.runner.calls).toHaveLength(1);
    expect(h.runner.committed).toEqual([]);
    expect(h.store.saveResult).toHaveBeenCalledOnce();
    expect(h.store.records.get('H1')?.state).toBe('queued');
    expect(h.store.records.get('H2')?.state).toBe('queued');
  });

  it.each([
    { kind: 'watch_observation', observation: { kind: 'pr_changed', ...repositoryGoal, url: 'https://example.com/pr/1', state: 'MERGED',
      targetId: 'pr', generation: 'watch-1', observedAt: '2026-11-03T00:00:00Z' } },
    { kind: 'patrol', repositoryDirectory: repositoryGoal.repositoryDirectory, goalIds: [repositoryGoal.goalId] },
  ] satisfies TurnEvent[])('starts and settles $kind in another conversation after result storage fails', async (event) => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const store = new FileEventStore(directory);
    const { dispatcher, runner } = await storedDispatcher(h, store);
    const first = input('failed-result', 'conversation-a');
    const followup = input('waiting-human', first.conversationId);
    const independent = { ...input('independent-event', 'conversation-b'),
      source: event.kind === 'patrol' ? 'daemon' as const : 'watcher' as const, event };
    const storageError = new DaemonStorageDeadlineError(new DOMException('I/O deadline exceeded', 'TimeoutError'));
    const saves = vi.spyOn(store, 'saveResult').mockRejectedValueOnce(storageError);

    try {
      accepted(await dispatcher.accept(first));
      await runner.finish(await runner.started(1));
      await dispatcher.drain();
      expect(h.failures).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ phase: 'settle', error: storageError }));

      const queued = await dispatcher.accept(followup);
      accepted(queued);
      if (event.kind === 'patrol') {
        accepted(await dispatcher.accept(input('waiting-ordinary-event', first.conversationId, 'other')));
      }
      const admitted = await dispatcher.accept(independent);
      accepted(admitted);
      await dispatcher.drain();

      expect(runner.calls.map(({ input: { event } }) => event.eventId), 'Only the independent event should start after the failed turn')
        .toEqual([first.eventId, independent.eventId]);
      await runner.finish(await runner.started(2));
      await dispatcher.drain();

      const reader = new FileEventStore(directory);
      expect(await reader.readTurns(independent.conversationId)).toEqual([{
        operationId: admitted.operationId, acceptedSequence: admitted.acceptedSequence, pending: false,
        outcome: { kind: 'completed', result: { kind: 'reply', message: independent.eventId } },
      }]);
      expect(await reader.readTurns(first.conversationId)).toContainEqual({
        operationId: queued.operationId, acceptedSequence: queued.acceptedSequence, pending: true, message: followup.eventId,
      });
      expect(saves.mock.calls.map(([eventId]) => eventId)).toEqual([first.eventId, independent.eventId]);
    } finally {
      saves.mockRestore();
      await stopAfterStorageFault(dispatcher);
    }
  });

  it.each([
    { phase: 'save', delayIndependent: false },
    { phase: 'apply', delayIndependent: false },
    { phase: 'finalize', delayIndependent: false },
    { phase: 'save', delayIndependent: true },
  ] as const)('bounds turn recovery after a $phase failure (delayed independent start: $delayIndependent)', async ({ phase, delayIndependent }) => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const store = new FileEventStore(directory);
    const { dispatcher, runner } = await storedDispatcher(h, store);
    const first = input('first-turn', 'conversation-a');
    const next = input('next-turn', first.conversationId);
    const independent = input('independent-turn', 'conversation-b');
    const retryGate = deferred<void>();
    const independentStartGate = deferred<void>();
    const failed = deferred<void>();
    const storageError = Object.assign(new Error('Storage temporarily unavailable'), { code: 'EAGAIN' });
    const saveResult = store.saveResult.bind(store);
    const saves = vi.spyOn(store, 'saveResult');
    const applies = vi.mocked(h.owner.apply);
    const finalizes = vi.spyOn(store, 'markSettled');
    if (phase === 'save') {
      saves.mockImplementationOnce(async () => { failed.resolve(); throw storageError; });
      saves.mockImplementation(async (eventId, result) => {
        if (eventId === first.eventId) await retryGate.promise;
        await saveResult(eventId, result);
      });
    } else if (phase === 'apply') {
      applies.mockRejectedValueOnce(storageError);
    } else {
      finalizes.mockRejectedValueOnce(storageError);
    }
    const previousCommits: TurnIdentity[][] = [];
    const start = runner.start.bind(runner);
    const starts = vi.spyOn(runner, 'start').mockImplementation((value, signal) => {
      if (value.event.eventId === next.eventId) previousCommits.push([...runner.committed]);
      start(value, signal);
    });
    const markStarted = store.markStarted.bind(store);
    const startWrites = vi.spyOn(store, 'markStarted').mockImplementation(async (eventId, turn) => {
      if (delayIndependent && eventId === independent.eventId) await independentStartGate.promise;
      return markStarted(eventId, turn);
    });

    try {
      const firstAdmission = await dispatcher.accept(first);
      accepted(firstAdmission);
      const firstRun = await runner.started(1);
      const nextAdmission = await dispatcher.accept(next);
      accepted(nextAdmission);
      const finish = runner.finish(firstRun);
      if (phase === 'save') {
        await failed.promise;
        accepted(await dispatcher.accept(independent));
        const independentStarted = vi.waitFor(() => {
          const call = runner.calls.find(({ input: { event } }) => event.eventId === independent.eventId);
          if (call === undefined) throw new Error('The independent turn has not started');
          return call;
        }, { timeout: 3_000 });
        if (delayIndependent) {
          await expect(independentStarted).rejects.toThrow('The independent turn has not started');
          expect(runner.committed).toEqual([]);
          return;
        }
        const independentRun = await independentStarted;
        await runner.finish(independentRun);
        expect(runner.committed).toEqual([independentRun.turn]);
        expect(await new FileEventStore(directory).readTurns(independent.conversationId)).toEqual([expect.objectContaining({
          operationId: independentRun.turn.operationId, pending: false, outcome: { kind: 'completed', result: { kind: 'reply', message: independent.eventId } },
        })]);
        retryGate.resolve();
      }
      await finish;
      await vi.waitFor(() => expect(runner.calls.at(-1)?.input.event.eventId).toBe(next.eventId), { timeout: 3_000 });
      await runner.finish(runner.calls.at(-1)!);
      await dispatcher.drain();

      expect(runner.calls.filter(({ turn }) => turn.conversationId === first.conversationId)
        .map(({ input: { event } }) => event.eventId)).toEqual([first.eventId, next.eventId]);
      expect(previousCommits).toEqual([expect.arrayContaining([firstRun.turn])]);
      expect(runner.committed.filter((turn) => turn.operationId === firstAdmission.operationId)).toEqual([firstRun.turn]);
      expect(saves.mock.calls.filter(([id]) => id === first.eventId)).toHaveLength(phase === 'save' ? 2 : 1);
      expect(applies.mock.calls.filter(([result]) => result.operationId === firstAdmission.operationId)).toHaveLength(phase === 'apply' ? 2 : 1);
      expect(finalizes.mock.calls.filter(([id]) => id === first.eventId)).toHaveLength(phase === 'finalize' ? 2 : 1);
      expect(await new FileEventStore(directory).readTurns(first.conversationId)).toEqual([
        { operationId: firstAdmission.operationId, acceptedSequence: firstAdmission.acceptedSequence, pending: false,
          message: first.eventId, outcome: { kind: 'completed', result: { kind: 'reply', message: first.eventId } } },
        { operationId: nextAdmission.operationId, acceptedSequence: nextAdmission.acceptedSequence, pending: false,
          message: next.eventId, outcome: { kind: 'completed', result: { kind: 'reply', message: next.eventId } } },
      ]);
    } finally {
      retryGate.resolve();
      independentStartGate.resolve();
      startWrites.mockRestore();
      starts.mockRestore();
      finalizes.mockRestore();
      saves.mockRestore();
      await stopAfterStorageFault(dispatcher);
      if (delayIndependent) expect(runner.closed).toBe(true);
    }
  }, 10_000);

  it.each(['before publication', 'after publication'] as const)('delivers one Director result after its admission fails %s', async (failurePoint) => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const store = new FileEventStore(directory);
    const { dispatcher, runner } = await storedDispatcher(h, store);
    const directorId = conversationId({ kind: 'daemon' });
    const admission = await dispatcher.accept({ ...input('delegated-work'), source: 'director', event: {
      kind: 'director_message', origin: 'human', directorConversationId: directorId, text: 'Inspect',
    } });
    accepted(admission);
    const active = await runner.started(1);
    const resultEventId = `manager-result-${admission.operationId}`;
    const fail = vi.fn(() => { throw Object.assign(new Error('Result admission acknowledgement failed'), { code: 'EAGAIN' }); });
    const accept = store.accept.bind(store);
    let published: AcceptedEvent | undefined;
    const admissions = vi.spyOn(store, 'accept').mockImplementation(async (event) => {
      if (event.eventId !== resultEventId || fail.mock.calls.length > 0) return accept(event);
      if (failurePoint === 'after publication') {
        await accept(event);
        published = event;
      }
      return fail();
    });

    try {
      await runner.finish(active);
      expect(fail).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(runner.committed).toContainEqual(active.turn), { timeout: 3_000 });
      await dispatcher.drain();
      const restored = await new FileEventStore(directory).restore();
      const directorEvents = [];
      for await (const record of restored.pending) {
        if (record.event.conversationId === directorId) directorEvents.push(record.event);
      }
      expect(directorEvents).toEqual([expect.objectContaining({ eventId: resultEventId, event: {
        kind: 'manager_result', managerId: active.turn.conversationId, operationId: admission.operationId, outcome: 'completed',
      } })]);
      if (failurePoint === 'after publication') expect(directorEvents).toEqual([published]);
      expect(vi.mocked(h.owner.apply).mock.calls.filter(([result]) => result.operationId === admission.operationId)).toHaveLength(1);
      expect(runner.calls.map(({ input: { event } }) => event.eventId)).toEqual(['delegated-work', resultEventId]);
    } finally {
      admissions.mockRestore();
      await stopAfterStorageFault(dispatcher);
    }
  }, 10_000);

  it('cancels a settlement retry that has not started when the daemon stops', async () => {
    const h = await harness();
    accepted(await h.dispatcher.accept(input('stopping-turn')));
    const active = await h.runner.started(1);
    h.store.saveResult.mockRejectedValueOnce(Object.assign(new Error('Storage temporarily unavailable'), { code: 'EAGAIN' }));
    vi.useFakeTimers();
    try {
      const finish = h.runner.finish(active);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.failures).toHaveBeenCalledOnce();
      await stopAfterStorageFault(h.dispatcher);
      await finish;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(h.store.saveResult).toHaveBeenCalledTimes(1);
      expect(h.runner.committed).toEqual([]);
      expect(h.store.records.get('stopping-turn')?.state).toBe('running');
    } finally { vi.useRealTimers(); }
  });

  it('accepts and saves both turns after a one-time EIO releasing the first admission lock', async () => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const eventDirectory = join(directory, 'daemon-events');
    const lockPath = join(eventDirectory, '.lock');
    const store = new FileEventStore(directory);
    const { dispatcher, runner } = await storedDispatcher(h, store);
    const first = input('first-turn');
    const next = input('next-turn', first.conversationId);
    const open = files.open;
    const rename = files.rename;
    const unlink = files.unlink;
    let published = false;
    let synchronized = false;
    const failedRelease = vi.fn(async () => { throw Object.assign(new Error('Admission lock release failed'), { code: 'EIO' }); });
    const publishedSpy = vi.spyOn(files, 'rename').mockImplementation(async (...args) => {
      await rename(...args);
      if (dirname(String(args[1])) === eventDirectory) published = true;
    });
    const opened = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === eventDirectory && args[1] === 'r' && published) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { await sync(); synchronized = true; };
      }
      return handle;
    });
    const unlinked = vi.spyOn(files, 'unlink').mockImplementation(async (path) => {
      if (path === lockPath && published && (synchronized || process.platform === 'win32') && failedRelease.mock.calls.length === 0) {
        return failedRelease();
      }
      return unlink(path);
    });

    try {
      const firstAdmission = await dispatcher.accept(first);
      expect(failedRelease).toHaveBeenCalledOnce();
      accepted(firstAdmission);
      const running = await runner.started(1);
      const nextAdmission = await dispatcher.accept(next);
      accepted(nextAdmission);
      await runner.finish(running);
      await runner.finish(await runner.started(2));
      await dispatcher.drain();

      expect(runner.calls.map(({ input: { event } }) => event.eventId)).toEqual([first.eventId, next.eventId]);
      expect(await new FileEventStore(directory).readTurns(first.conversationId)).toEqual([
        { operationId: firstAdmission.operationId, acceptedSequence: firstAdmission.acceptedSequence, pending: false,
          message: first.eventId, outcome: { kind: 'completed', result: { kind: 'reply', message: first.eventId } } },
        { operationId: nextAdmission.operationId, acceptedSequence: nextAdmission.acceptedSequence, pending: false,
          message: next.eventId, outcome: { kind: 'completed', result: { kind: 'reply', message: next.eventId } } },
      ]);
    } finally {
      unlinked.mockRestore();
      opened.mockRestore();
      publishedSpy.mockRestore();
      await stopAfterStorageFault(dispatcher);
    }
  }, 10_000);

  it.each(['settling', 'settled'] as const)('releases the event lock after one EAGAIN following %s publication', async (state) => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const eventDirectory = join(directory, 'daemon-events');
    const lockPath = join(eventDirectory, '.lock');
    const store = new FileEventStore(directory);
    const { dispatcher, runner } = await storedDispatcher(h, store);
    const first = input('release-one', 'conversation-a');
    const second = input('release-two', 'conversation-b');
    const open = files.open;
    const rename = files.rename;
    const unlink = files.unlink;
    const publications = vi.fn();
    const failRelease = vi.fn(() => { throw Object.assign(new Error('Event lock temporarily unavailable'), { code: 'EAGAIN' }); });
    let synchronized = false;
    const renamed = vi.spyOn(files, 'rename').mockImplementation(async (source, target) => {
      await rename(source, target);
      if (dirname(String(target)) !== eventDirectory) return;
      const record = JSON.parse(await files.readFile(target, 'utf8')) as { state?: string; event?: { eventId?: string } };
      if (record.state === state && record.event?.eventId === first.eventId) publications();
    });
    const opened = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === eventDirectory && args[1] === 'r' && publications.mock.calls.length === 1) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { await sync(); synchronized = true; };
      }
      return handle;
    });
    const unlinked = vi.spyOn(files, 'unlink').mockImplementation(async (path) => {
      if (path === lockPath && publications.mock.calls.length === 1 && (synchronized || process.platform === 'win32')
        && failRelease.mock.calls.length === 0) failRelease();
      await unlink(path);
    });

    try {
      const firstAdmission = await dispatcher.accept(first);
      accepted(firstAdmission);
      const firstRun = await runner.started(1);
      const finish = runner.finish(firstRun);
      await vi.waitFor(() => expect(runner.committed).toEqual([firstRun.turn]), { timeout: 3_000 });
      await finish;
      expect(failRelease).toHaveBeenCalledOnce();
      expect(publications).toHaveBeenCalledOnce();
      const secondAdmission = await dispatcher.accept(second);
      accepted(secondAdmission);
      await runner.finish(await runner.started(2));
      await dispatcher.drain();
      expect(runner.committed).toEqual(runner.calls.map(({ turn }) => turn));
      const restored = new FileEventStore(directory);
      for (const [event, admission] of [[first, firstAdmission], [second, secondAdmission]] as const) {
        expect(await restored.readTurns(event.conversationId)).toEqual([expect.objectContaining({
          operationId: admission.operationId, acceptedSequence: admission.acceptedSequence, pending: false,
          outcome: { kind: 'completed', result: { kind: 'reply', message: event.eventId } },
        })]);
      }
    } finally {
      unlinked.mockRestore();
      opened.mockRestore();
      renamed.mockRestore();
      await stopAfterStorageFault(dispatcher);
    }
  }, 10_000);

  it('executes and saves the next turn in the same conversation after a one-time result save EIO', async () => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const eventDirectory = join(directory, 'daemon-events');
    const { dispatcher, runner } = await storedDispatcher(h, new FileEventStore(directory));
    const first = input('first-turn');
    const next = input('next-turn', first.conversationId);
    const failSync = vi.fn(async () => { throw Object.assign(new Error('Result sync failed'), { code: 'EIO' }); });
    const log = vi.fn(async (_message: string) => {});
    const restoreLog = installDaemonErrorLog(log, log);

    try {
      const firstAdmission = await dispatcher.accept(first);
      accepted(firstAdmission);
      const running = await runner.started(1);
      const open = files.open;
      const opened = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        const [path, flags] = args;
        if (flags === 'wx' && dirname(String(path)) === eventDirectory && String(path).endsWith('.tmp')
          && failSync.mock.calls.length === 0) handle.sync = failSync;
        return handle;
      });
      try { await runner.finish(running); } finally { opened.mockRestore(); }
      expect(failSync).toHaveBeenCalledOnce();

      const nextAdmission = await dispatcher.accept(next);
      accepted(nextAdmission);
      await dispatcher.drain();
      expect(runner.calls.map(({ input: { event } }) => event.eventId), 'The next turn was accepted but did not run')
        .toEqual([first.eventId, next.eventId]);
      await runner.finish(await runner.started(2));
      await dispatcher.drain();

      expect(await new FileEventStore(directory).readTurns(first.conversationId)).toEqual([
        { operationId: firstAdmission.operationId, acceptedSequence: firstAdmission.acceptedSequence, pending: false,
          message: first.eventId, outcome: { kind: 'completed', result: { kind: 'reply', message: first.eventId } } },
        { operationId: nextAdmission.operationId, acceptedSequence: nextAdmission.acceptedSequence, pending: false,
          message: next.eventId, outcome: { kind: 'completed', result: { kind: 'reply', message: next.eventId } } },
      ]);
      expect(log.mock.calls.flat()).toContainEqual(expect.stringMatching(/\boutcome=retry\b.*\blockWaitMs=\d+\b.*\bwriteMs=\d+\b/));
    } finally {
      restoreLog();
      await stopAfterStorageFault(dispatcher);
    }
  }, 10_000);

  it('leaves settlement failed after the save deadline is exhausted', async () => {
    const h = await harness();
    const directory = getGlobalConfigDir();
    const store = new FileEventStore(directory);
    const { dispatcher, runner } = await storedDispatcher(h, store);
    accepted(await dispatcher.accept(input('settlement-deadline')));
    const active = await runner.started(1);
    const unlock = await new FileAsyncLock().acquire(join(directory, 'daemon-events', '.lock'), {
      signal: new AbortController().signal, timeoutMs: 5_000,
    });
    const started = deferred<void>();
    const markStarted = store.markStarted.bind(store);
    const startSaves = vi.spyOn(store, 'markStarted').mockImplementation((...args) => {
      const saving = markStarted(...args);
      started.resolve();
      return saving;
    });
    vi.useFakeTimers();

    try {
      const finish = runner.finish(active);
      try {
        await started.promise;
        await vi.advanceTimersByTimeAsync(94_000);
      } finally { await unlock(); }
      await finish;
      await dispatcher.drain();
      expect(h.failures).toHaveBeenCalledWith(expect.objectContaining({
        phase: 'settle', error: expect.objectContaining({ name: 'TimeoutError', message: 'I/O deadline exceeded' }),
      }));

      await vi.advanceTimersByTimeAsync(1_000);
      await dispatcher.drain();
      expect(startSaves).toHaveBeenCalledExactlyOnceWith('settlement-deadline', active.turn);
      expect(runner.committed).toEqual([]);
      expect(h.owner.apply).not.toHaveBeenCalled();
    } finally {
      startSaves.mockRestore();
      vi.useRealTimers();
    }
  }, 10_000);

  it('keeps an interrupted start queued when its start write fails before publication', async () => {
    const h = await harness();
    const entered = deferred<void>();
    const write = deferred<void>();
    h.store.beforeStart = vi.fn().mockImplementationOnce(async () => { entered.resolve(); await write.promise; }).mockResolvedValue(undefined);
    const admission = await h.dispatcher.accept(input('T1'));
    accepted(admission);
    await entered.promise;
    // generation は開始保存に渡された値を、保存前の観測点で捕捉する。
    const turn = h.store.markStarted.mock.calls[0]![1];
    expect(await h.dispatcher.control(interrupt(turn))).toEqual({ kind: 'interrupted' });
    write.reject(new Error('disk failure'));
    await h.dispatcher.drain();
    expect(h.runner.calls).toHaveLength(0);
    expect(h.store.records.get('T1')?.state).toBe('queued');
    expect(h.store.markStarted).toHaveBeenCalledExactlyOnceWith('T1', turn);
    expect(h.store.saveResult).not.toHaveBeenCalled();
  });

  it('aborts outstanding state requests at shutdown and waits for their cleanup', async () => {
    const h = await harness();
    const toolCleanup = deferred<void>();
    const entered = deferred<AbortSignal>();
    h.stateRequests.handle.mockImplementationOnce(async (_turn, _request, signal) => {
      entered.resolve(signal);
      await toolCleanup.promise;
      signal.throwIfAborted();
      return { kind: 'state_saved', version: 1, duplicate: false };
    });
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    const reply = h.dispatcher.request(t1.turn, { kind: 'get_delivery', conversationId: 'conversation' }, t1.signal);
    const signal = await entered.promise;
    const rejected = expect(reply).rejects.toMatchObject({ name: 'AbortError' });
    const stop = h.dispatcher.control({ kind: 'stop' });
    expect(signal.aborted).toBe(true);
    toolCleanup.resolve();
    await rejected;
    expect(await stop).toEqual({ kind: 'stopped' });
  });

  it('does not overwrite new admissions received while end persistence is paused', async () => {
    const h = await harness();
    const entered = deferred<void>();
    const release = deferred<void>();
    h.store.beforeSettle = async (id) => { if (id === 'T1') { entered.resolve(); await release.promise; } };
    await h.dispatcher.accept(input('T1'));
    const finishing = h.runner.finish(await h.runner.started(1));
    await entered.promise;
    await h.dispatcher.accept(input('H1'));
    release.resolve();
    await finishing;
    expect((await h.runner.started(2)).input.event.eventId).toBe('H1');
    expect(h.store.records.get('H1')?.state).toBe('running');
  });

  it('routes bounded state requests while a turn and another request are pending', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    const request = deferred<{ kind: 'state_saved'; version: number; duplicate: boolean }>();
    h.stateRequests.handle.mockImplementationOnce(() => request.promise);
    const change = { operationId: 'save-session', expectedVersion: 0, session: turnState().session };
    const reply = h.dispatcher.request(t1.turn, { kind: 'save_conversation', change }, t1.signal);
    const result = await h.dispatcher.request(t1.turn, { kind: 'get_delivery', conversationId: 'conversation' }, t1.signal);
    expect(result).toEqual({ kind: 'delivery', conversationId: 'conversation', assignment: turnState().assignment, connectedPorts: ['tui'] });
    expect(h.stateRequests.handle).toHaveBeenCalledWith(t1.turn, { kind: 'save_conversation', change }, expect.any(AbortSignal));
    expect(await h.dispatcher.accept(input('H1'))).toMatchObject({ kind: 'accepted' });
    expect(h.runner.calls).toHaveLength(1);
    request.resolve({ kind: 'state_saved', version: 1, duplicate: false });
    expect((await reply).kind).toBe('state_saved');
    await h.runner.finish(t1);
    expect(await h.dispatcher.request(t1.turn, { kind: 'get_delivery', conversationId: 'conversation' }, t1.signal))
      .toMatchObject({ kind: 'error', code: 'stale_turn' });
    expect(h.stateRequests.handle).toHaveBeenCalledTimes(2);
  });

  it.each(['cancelled', 'committed'] as const)('waits for a %s state save at normal turn end before applying results or starting the next turn', async (state) => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    await h.dispatcher.accept(input('independent', 'other-conversation'));
    const independent = await h.runner.started(2);
    const release = deferred<void>();
    const otherRelease = deferred<void>();
    const order: string[] = [];
    let savedVersion = 0;
    const snapshot = h.owner.snapshot;
    h.owner.snapshot = vi.fn(async (id, request) => {
      const read = await snapshot(id, request);
      return { ...read, turnState: { ...read.turnState, version: savedVersion } };
    });
    h.stateRequests.handle.mockImplementationOnce(async (_turn, _request, signal) => {
      // 確定済みの場合は、保存後の応答・後始末だけを保留する。
      if (state === 'committed') savedVersion = 1;
      await release.promise;
      order.push('request-cleanup');
      if (state === 'cancelled') {
        signal.throwIfAborted();
        savedVersion = 1;
      }
      return { kind: 'state_saved', version: savedVersion, duplicate: false };
    }).mockImplementationOnce(async () => {
      await otherRelease.promise;
      return { kind: 'state_saved', version: 1, duplicate: false };
    });
    const change = { operationId: 'save-session', expectedVersion: 0, session: turnState().session };
    const reply = h.dispatcher.request(t1.turn, { kind: 'save_conversation', change }, t1.signal);
    const checkedReply = state === 'cancelled' ? expect(reply).rejects.toMatchObject({ name: 'AbortError' })
      : expect(reply).resolves.toMatchObject({ kind: 'state_saved' });
    const otherReply = h.dispatcher.request(independent.turn, { kind: 'save_conversation', change }, independent.signal);
    const requestSignal = h.stateRequests.handle.mock.calls[0]![2];
    const otherSignal = h.stateRequests.handle.mock.calls[1]![2];
    await h.dispatcher.accept(input('H1'));
    h.store.beforeResult = async () => { order.push('result-save'); };
    const finishing = h.runner.finish(t1);
    const drained = h.dispatcher.drain();
    expect(requestSignal.aborted).toBe(true);
    expect(otherSignal.aborted).toBe(false);
    expect(t1.signal.aborted).toBe(false);
    expect(h.store.saveResult).not.toHaveBeenCalled();
    expect(h.owner.apply).not.toHaveBeenCalled();
    expect(h.runner.calls).toHaveLength(2);
    expect(await h.dispatcher.request(t1.turn, { kind: 'save_conversation', change }, t1.signal)).toMatchObject({ code: 'stale_turn' });
    release.resolve();
    await checkedReply;
    await Promise.all([finishing, drained]);
    const next = await h.runner.started(3);
    expect(next.input.event.eventId).toBe('H1');
    expect(next.input.state.version).toBe(state === 'committed' ? 1 : 0);
    expect(savedVersion).toBe(state === 'committed' ? 1 : 0);
    expect(order).toEqual(['request-cleanup', 'result-save']);
    expect(h.applied.get(t1.turn.operationId)?.outcome.kind).toBe('completed');
    expect(otherSignal.aborted).toBe(false);
    otherRelease.resolve();
    await otherReply;
    await h.runner.finish(independent);
    await h.runner.finish(next);
  });

  it('delivers current progress and snapshots without waiting for provider completion', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    const read = await h.dispatcher.snapshot('conversation');
    expect({ operationId: read.operationId, generation: read.generation }).toEqual({
      operationId: t1.turn.operationId, generation: t1.turn.generation,
    });
    expect(h.owner.snapshot).toHaveBeenCalledWith('conversation', { toolHistory: false });
    await h.runner.progress(t1, 'progress');
    expect(h.owner.progress).toHaveBeenCalledWith(t1.turn, 'progress', expect.any(AbortSignal));
    await h.runner.finish(t1);
    expect(await h.dispatcher.snapshot('conversation')).toMatchObject({ operationId: null, generation: null });
    await h.dispatcher.accept(input('H1'));
    const t2 = await h.runner.started(2);
    expect(await h.dispatcher.snapshot('conversation')).toMatchObject({ operationId: t2.turn.operationId, generation: t2.turn.generation });
  });

  it('delivers ephemeral patrol activity while suppressing patrol messages and stale generations', async () => {
    const h = await harness();
    const event = input('patrol', 'conversation', 'other');
    await h.dispatcher.accept({ ...event, source: 'watcher', event: {
      kind: 'patrol', repositoryDirectory: '/repo', goalIds: ['goal'],
    } });
    const active = await h.runner.started(1);
    await h.dispatcher.post({ kind: 'turn_progress', turn: active.turn, message: { kind: 'thinking' } });
    expect(h.owner.progress).toHaveBeenCalledExactlyOnceWith(active.turn, { kind: 'thinking' }, expect.any(AbortSignal));
    await h.dispatcher.post({ kind: 'turn_progress', turn: active.turn, message: 'patrol message' });
    await h.dispatcher.post({ kind: 'turn_progress', turn: { ...active.turn, generation: active.turn.generation + 1 },
      message: { kind: 'tool', tool: 'StaleTool' } });
    await h.dispatcher.control(interrupt(active.turn));
    await h.dispatcher.post({ kind: 'turn_progress', turn: active.turn, message: { kind: 'tool', tool: 'InterruptedTool' } });
    expect(h.owner.progress).toHaveBeenCalledOnce();
    await h.runner.finish(active, { kind: 'interrupted' });
  });

  it.each(['delivered', 'failed'] as const)('waits for %s progress before saving the result and starting the next turn', async (delivery) => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    accepted(await h.dispatcher.accept(input('H1')));
    const entered = deferred<void>();
    const release = deferred<void>();
    const order: string[] = [];
    h.owner.progress = vi.fn(async () => {
      entered.resolve();
      await release.promise;
      order.push('progress-finished');
      if (delivery === 'failed') throw new Error('delivery failed');
    });
    h.store.beforeResult = async () => { order.push('result-saved'); };
    const progress = h.runner.progress(t1, 'last progress');
    await entered.promise;
    const finishing = h.runner.finish(t1);
    expect(h.store.saveResult).not.toHaveBeenCalled();
    expect(h.owner.apply).not.toHaveBeenCalled();
    expect(h.runner.calls).toHaveLength(1);
    await h.runner.progress(t1, 'late progress');
    expect(h.owner.progress).toHaveBeenCalledTimes(1);
    // 別会話の終了処理は、T1 の配送待ちに巻き込まない。
    accepted(await h.dispatcher.accept(input('independent', 'other-conversation')));
    const independent = await h.runner.started(2);
    await h.runner.finish(independent);
    expect(h.store.records.get('independent')?.state).toBe('settled');
    expect(h.store.records.get('T1')?.state).toBe('running');
    order.length = 0;
    release.resolve();
    await Promise.all([progress, finishing]);
    const next = await h.runner.started(3);
    expect(next.input.event.eventId).toBe('H1');
    expect(order).toEqual(['progress-finished', 'result-saved']);
    expect(h.store.records.get('T1')?.state).toBe('settled');
    await h.runner.progress(t1, 'stale progress');
    expect(h.owner.progress).toHaveBeenCalledTimes(1);
    if (delivery === 'failed') expect(h.failures).toHaveBeenCalledWith(expect.objectContaining({ phase: 'progress' }));
    await h.runner.finish(next);
  });

  it('attaches the current turn to snapshots while start persistence is paused', async () => {
    const h = await harness();
    const entered = deferred<void>();
    const release = deferred<void>();
    h.store.beforeStart = async () => { entered.resolve(); await release.promise; };
    await h.dispatcher.accept(input('T1'));
    await entered.promise;
    const turn = h.store.markStarted.mock.calls[0]![1];
    const read = await h.dispatcher.snapshot('conversation');
    expect(read).toMatchObject({ operationId: turn.operationId, generation: turn.generation });
    expect(h.runner.calls).toHaveLength(0);
    expect(await h.dispatcher.control({ kind: 'interrupt', conversationId: read.conversationId, operationId: read.operationId!, generation: read.generation! }))
      .toEqual({ kind: 'interrupted' });
    release.resolve();
    await h.dispatcher.drain();
    expect(await h.dispatcher.snapshot('conversation')).toMatchObject({ operationId: null, generation: null });
  });

  it('saves provider failure once', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    await h.runner.finish(await h.runner.started(1), { kind: 'failed', message: 'provider error' });
    await h.dispatcher.drain();
    expect(h.runner.calls).toHaveLength(1);
    expect(h.store.records.get('T1')).toMatchObject({ state: 'settled', result: { outcome: { kind: 'failed' } } });
  });

  it.each(['admission-first', 'result-first'] as const)('closes communication after child exit, request cleanup and admission/result persistence (%s)', async (completionOrder) => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    const order: string[] = [];
    const admissionEntered = deferred<void>();
    const save = deferred<void>();
    const exited = deferred<void>();
    const runnerClosed = deferred<void>();
    const requestCleanup = deferred<void>();
    const resultEntered = deferred<void>();
    const resultSave = deferred<void>();
    h.stateRequests.handle.mockImplementationOnce(async (_turn, _request, signal) => {
      signal.addEventListener('abort', () => { order.push('request-cancelled'); }, { once: true });
      await requestCleanup.promise;
      order.push('request-cleaned');
      signal.throwIfAborted();
      return { kind: 'state_saved', version: 1, duplicate: false };
    });
    const reply = h.dispatcher.request(t1.turn, { kind: 'get_delivery', conversationId: 'conversation' }, t1.signal);
    const rejected = expect(reply).rejects.toMatchObject({ name: 'AbortError' });
    h.store.beforeAccept = async () => { admissionEntered.resolve(); await save.promise; };
    h.store.beforeResult = async () => {
      order.push('result-saving');
      resultEntered.resolve();
      await resultSave.promise;
    };
    h.store.beforeSettle = async () => { order.push('result-settling'); };
    h.runner.beforeClose = async () => { await exited.promise; order.push('child-exited'); };
    const closeRunner = h.runner.close.bind(h.runner);
    vi.spyOn(h.runner, 'close').mockImplementation(async () => {
      await closeRunner();
      order.push('runner-closed');
      runnerClosed.resolve();
    });
    h.resources.close.mockImplementation(async () => { order.push('resources-closed'); });
    const pending = h.dispatcher.accept(input('H1')).then((receipt) => { order.push('admission-complete'); return receipt; });
    await admissionEntered.promise;
    const stop = h.dispatcher.control({ kind: 'stop' });
    expect(h.dispatcher.control({ kind: 'stop' })).toBe(stop);
    expect(await h.dispatcher.accept(input('late'))).toEqual({ kind: 'rejected', reason: 'stopping' });
    expect(t1.signal.aborted).toBe(true);
    expect(h.runner.closed).toBe(false);
    expect(order).toEqual(['request-cancelled']);
    expect(h.resources.close).not.toHaveBeenCalled();
    if (completionOrder === 'admission-first') {
      save.resolve();
      expect(await pending).toMatchObject({ kind: 'accepted' });
    }
    exited.resolve();
    requestCleanup.resolve();
    await rejected;
    await resultEntered.promise;
    expect(h.resources.close).not.toHaveBeenCalled();
    resultSave.resolve();
    await runnerClosed.promise;
    if (completionOrder === 'result-first') {
      expect(h.resources.close).not.toHaveBeenCalled();
      save.resolve();
      expect(await pending).toMatchObject({ kind: 'accepted' });
    }
    expect(await stop).toEqual({ kind: 'stopped' });
    expect(h.runner.closed).toBe(true);
    expect(h.resources.close).toHaveBeenCalledTimes(1);
    expect(h.store.records.get('H1')?.state).toBe('queued');
    expect(h.runner.calls).toHaveLength(1);
    expect(h.applied.get(t1.turn.operationId)?.outcome.kind).toBe('interrupted');
    expect(order.indexOf('result-saving')).toBeGreaterThan(order.indexOf('child-exited'));
    expect(order.indexOf('result-saving')).toBeGreaterThan(order.indexOf('request-cleaned'));
    expect(order.indexOf('resources-closed')).toBeGreaterThan(order.indexOf('admission-complete'));
    expect(order.indexOf('resources-closed')).toBeGreaterThan(order.indexOf('result-settling'));
    expect(order.indexOf('resources-closed')).toBeGreaterThan(order.indexOf('runner-closed'));
  });

  it('reports shutdown failure when result persistence fails, retaining its result', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const turn = await h.runner.started(1);
    h.store.beforeSettle = async () => { throw new Error('disk unavailable'); };
    await expect(h.dispatcher.control({ kind: 'stop' })).rejects.toBeInstanceOf(AggregateError);
    expect(h.store.records.get('T1')).toMatchObject({ state: 'settling', result: { ...turn.turn, outcome: { kind: 'interrupted' } } });
    expect(h.store.markSettled).toHaveBeenCalledOnce();
    expect(h.runner.committed).toEqual([]);
    expect(h.runner.calls).toHaveLength(1);
  });

  it('reports shutdown failure when an admission pending at shutdown fails to persist', async () => {
    const h = await harness();
    const entered = deferred<void>();
    const save = deferred<void>();
    const storageError = new Error('storage unavailable');
    h.store.beforeAccept = async () => { entered.resolve(); await save.promise; };
    const admission = h.dispatcher.accept(input('H1'));
    await entered.promise;
    const stop = h.dispatcher.control({ kind: 'stop' });
    const failedStop = expect(stop).rejects.toBeInstanceOf(AggregateError);
    expect(h.resources.close).not.toHaveBeenCalled();
    save.reject(storageError);
    expect(await admission).toEqual({ kind: 'rejected', reason: 'storage' });
    await failedStop;
    expect(h.failures).toHaveBeenCalledWith({ phase: 'accept', event: expect.objectContaining({ eventId: 'H1' }), error: storageError });
    expect(h.store.records.size).toBe(0);
    expect(h.runner.calls).toHaveLength(0);
    expect(h.runner.closed).toBe(true);
    expect(h.resources.close).toHaveBeenCalledTimes(1);
  });

  it('rejects capacity before persistence and keeps previously accepted messages', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    await h.runner.started(1);
    for (let i = 0; i < 31; i++) accepted(await h.dispatcher.accept(input(`H${i}`)));
    expect(await h.dispatcher.accept(input('overflow'))).toEqual({ kind: 'rejected', reason: 'capacity' });
    expect(h.store.accept).toHaveBeenCalledTimes(32);
    const huge = input('huge', 'another');
    huge.event = { kind: 'director_message', directorConversationId: 'director', text: 'x'.repeat(1024 * 1024) };
    expect(await h.dispatcher.accept(huge)).toEqual({ kind: 'rejected', reason: 'capacity' });
    expect(h.store.accept).toHaveBeenCalledTimes(32);
  });

  it('restores queued work and interrupts saved running work without calling its provider again', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    await h.dispatcher.accept(input('H1'));
    const runner = new ControlledTurnRunner();
    const restored = await createDaemonDispatcher({
      store: h.store, runner, conversations: h.owner, stateRequests: h.stateRequests, resources: h.resources,
      limits: { maxPendingEvents: 32, maxPendingBytes: 1024 * 1024 }, onFailure: h.failures,
    });
    runner.bus = restored;
    const first = await runner.started(1);
    expect(first.input.event.eventId).toBe('H1');
    expect(h.applied.get(t1.turn.operationId)?.outcome.kind).toBe('interrupted');
    expect(await restored.accept(input('T1'))).toMatchObject({ operationId: t1.turn.operationId });
    expect(runner.calls).toHaveLength(1);
  });

  it('persists distinct per-message agent overrides and passes them to start_turn after restoration', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    await h.runner.started(1);
    const overrides: (AssistantCliOverrides | undefined)[] = [
      { provider: 'codex', model: 'first-model' },
      { provider: 'claude-sdk', model: 'second-model' },
      { provider: 'codex' }, { model: 'model-only' }, undefined,
    ];
    for (const [index, agentOverrides] of overrides.entries()) {
      const message = input(`H${index + 1}`);
      if (message.event.kind !== 'human_command') throw new Error('Expected human command');
      message.event = { ...message.event, ...(agentOverrides === undefined ? {} : { agentOverrides }) };
      accepted(await h.dispatcher.accept(message));
      expect(h.store.records.get(message.eventId)).toMatchObject({ state: 'queued', event: message });
    }
    await h.dispatcher.control({ kind: 'stop' });
    const store = new MemoryEventStore();
    for (const [id, record] of h.store.records) {
      store.records.set(id, JSON.parse(JSON.stringify(record)) as typeof record);
    }
    const runner = new ControlledTurnRunner();
    const restored = await createDaemonDispatcher({
      store, runner, conversations: h.owner, stateRequests: h.stateRequests, resources: h.resources,
      limits: { maxPendingEvents: 32, maxPendingBytes: 1024 * 1024 }, onFailure: h.failures,
    });
    runner.bus = restored;
    for (const [index, agentOverrides] of overrides.entries()) {
      const call = await runner.started(index + 1);
      expect(call.input.event.eventId).toBe(`H${index + 1}`);
      const message = parseDaemonProcessMessage(JSON.parse(JSON.stringify({
        protocolVersion: TURN_PROTOCOL_VERSION, launchId: 'restored-child', kind: 'start_turn', input: call.input,
      })), 'restored-child');
      if (message.kind !== 'start_turn' || message.input.event.event.kind !== 'human_command') throw new Error('Expected human start_turn');
      expect(message.input.event.event.agentOverrides).toEqual(agentOverrides);
      expect(message.input.state.session).toEqual(turnState().session);
      await runner.finish(call);
    }
    expect(runner.calls).toHaveLength(overrides.length);
    await restored.control({ kind: 'stop' });
  });

  it('restores a saved result and retries conversation application without provider execution', async () => {
    const h = await harness();
    const apply = h.owner.apply;
    h.owner.apply = vi.fn(async () => { throw new Error('conversation storage unavailable'); });
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    await h.runner.finish(t1, { kind: 'completed', result: { kind: 'reply', message: 'saved result' }, change: { operationId: 'save-session', expectedVersion: 0, session: { provider: 'mock', model: null, sessionId: 'saved-session' } } });
    expect(h.store.records.get('T1')?.state).toBe('settling');
    h.owner.apply = apply;
    const runner = new ControlledTurnRunner();
    const restored = await createDaemonDispatcher({
      store: h.store, runner, conversations: h.owner, stateRequests: h.stateRequests, resources: h.resources,
      limits: { maxPendingEvents: 32, maxPendingBytes: 1024 * 1024 }, onFailure: h.failures,
    });
    runner.bus = restored;
    await restored.drain();
    expect(runner.calls).toHaveLength(0);
    expect(h.applied.get(t1.turn.operationId)?.outcome).toMatchObject({ kind: 'completed', change: { operationId: 'save-session', expectedVersion: 0, session: { provider: 'mock', model: null, sessionId: 'saved-session' } } });
    expect(h.store.records.get('T1')?.state).toBe('settled');
  });

  it('reuses a saved interrupted result without adding fields during restoration', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const active = await h.runner.started(1);
    const event = h.store.records.get('T1')!.event;
    const savedResult: TurnResult = { ...active.turn, event, outcome: { kind: 'interrupted', change: {
      operationId: 'saved-cleanup', expectedVersion: 0, session: { ...turnState().session, sessionId: 'saved-session' },
    } } };
    h.store.records.set('T1', { state: 'settling', event, result: savedResult });
    const runner = new ControlledTurnRunner();
    const restored = await createDaemonDispatcher({
      store: h.store, runner, conversations: h.owner, stateRequests: h.stateRequests, resources: h.resources,
      limits: { maxPendingEvents: 32, maxPendingBytes: 1024 * 1024 }, onFailure: h.failures,
    });
    runner.bus = restored;
    await restored.drain();
    expect(h.store.saveResult).toHaveBeenCalledWith('T1', savedResult);
    expect(h.applied.get(active.turn.operationId)).toEqual(savedResult);
    expect(h.store.records.get('T1')).toEqual({ state: 'settled', event, result: savedResult });
    expect(runner.calls).toHaveLength(0);
  });

  it('returns durable duplicate admission after restart without queueing a settled event', async () => {
    const h = await harness();
    const admission = await h.dispatcher.accept(input('T1'));
    await h.runner.finish(await h.runner.started(1));
    const store = new MemoryEventStore();
    for (const [id, record] of h.store.records) store.records.set(id, record);
    const runner = new ControlledTurnRunner();
    const restored = await createDaemonDispatcher({
      store, runner, conversations: h.owner, stateRequests: h.stateRequests, resources: h.resources,
      limits: { maxPendingEvents: 32, maxPendingBytes: 1024 * 1024 }, onFailure: h.failures,
    });
    runner.bus = restored;
    expect(await restored.accept(input('T1'))).toEqual(admission);
    await restored.drain();
    expect(runner.calls).toHaveLength(0);
  });

  it.each(['state-read', 'process-start'] as const)('records %s failure without losing the next event', async (phase) => {
    const h = await harness();
    if (phase === 'state-read') vi.mocked(h.owner.snapshot).mockRejectedValueOnce(new Error('read failed'));
    else vi.spyOn(h.runner, 'start').mockImplementationOnce(() => { throw new Error('process launch failed'); });
    await h.dispatcher.accept(input('T1'));
    await h.dispatcher.drain();
    expect(h.store.records.get('T1')).toMatchObject({ state: 'settled', result: { outcome: { kind: 'failed' } } });
    await h.dispatcher.accept(input('H1'));
    expect((await h.runner.started(1)).input.event.eventId).toBe('H1');
  });

  it('rejects state requests from stale generations and interrupted turns before dispatch', async () => {
    const h = await harness();
    await h.dispatcher.accept(input('T1'));
    const t1 = await h.runner.started(1);
    const request = { kind: 'get_delivery' as const, conversationId: 'conversation' };
    for (const turn of [{ ...t1.turn, generation: t1.turn.generation + 1 }, { ...t1.turn, operationId: 'other' }]) {
      expect(await h.dispatcher.request(turn, request, t1.signal)).toMatchObject({ code: 'stale_turn' });
    }
    await h.dispatcher.control(interrupt(t1.turn));
    expect(await h.dispatcher.request(t1.turn, request, new AbortController().signal)).toMatchObject({ code: 'stale_turn' });
    expect(h.stateRequests.handle).not.toHaveBeenCalled();
    await h.dispatcher.control({ kind: 'stop' });
    expect(await h.dispatcher.request(t1.turn, request, new AbortController().signal)).toMatchObject({ code: 'stopping' });
  });

  it('passes the accepted event and versioned state unchanged to the turn process', async () => {
    const h = await harness();
    const snapshot = await h.owner.snapshot('conversation', { toolHistory: false });
    snapshot.turnState.version = 7;
    snapshot.cancel = vi.fn();
    h.owner.snapshot = vi.fn(async () => snapshot);
    await h.dispatcher.accept(input('short'));
    const call = await h.runner.started(1);
    expect(call.input).toEqual({ event: h.store.records.get('short')!.event, turn: call.turn, state: snapshot.turnState });
    expect(call.input.state).toBe(snapshot.turnState);
    expect(h.owner.snapshot).toHaveBeenCalledWith('conversation', { toolHistory: false });
    expect(snapshot.cancel).toHaveBeenCalledTimes(1);
    expect(h.store.records.get('short')?.state).toBe('running');
    await h.runner.finish(call);
    expect(h.store.records.get('short')?.state).toBe('settled');
    expect(h.runner.committed).toEqual([call.turn]);
    expect(vi.mocked(h.owner.apply).mock.invocationCallOrder[0]).toBeGreaterThan(h.store.saveResult.mock.invocationCallOrder[0]!);
    expect(h.store.markSettled.mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(h.owner.apply).mock.invocationCallOrder[0]!);
  });
});
