import { expect, it, vi } from 'vitest';
import { createTurnProcessRuntime, type TurnIo } from '../features/daemonTurn/processRuntime.js';
import { TURN_PROTOCOL_VERSION, type TurnProcessMessage } from '../core/daemon/processProtocol.js';
import { deferred, turnStart } from './helpers/daemon-turn.js';
import { goalInput } from './helpers/goal-fixtures.js';
import type { TurnOutcome, TurnStart } from '../core/daemon/messages.js';

function fixture(execute = vi.fn(async (_input: TurnStart, _io: TurnIo): Promise<TurnOutcome> => ({ kind: 'completed', result: { kind: 'reply', message: 'done' } }))) {
  const messages: TurnProcessMessage[] = [];
  const sent = new Map<string, ReturnType<typeof deferred<TurnProcessMessage>>>();
  const onFatal = vi.fn();
  const close = vi.fn(async () => {});
  const transport = { send: vi.fn(async (message: TurnProcessMessage) => { messages.push(message); sent.get(message.kind)?.resolve(message); }) };
  const runtime = createTurnProcessRuntime({ createBusiness: () => ({ execute, close }), onFatal,
    transport });
  const envelope = { protocolVersion: TURN_PROTOCOL_VERSION, launchId: 'launch' };
  const wait = (kind: string) => { const value = deferred<TurnProcessMessage>(); sent.set(kind, value); return value.promise; };
  const initialize = () => runtime.receive({ ...envelope, kind: 'initialize', conversationId: turnStart().turn.conversationId,
    assignment: turnStart().state.assignment, configDirectory: '/config' });
  return { runtime, messages, wait, initialize, execute, close, onFatal, envelope, transport };
}

function sentToolMessages(messages: readonly TurnProcessMessage[]) {
  return messages.flatMap((message) => message.kind === 'turn_progress' && typeof message.message !== 'string'
    && message.message.kind === 'tool_event' ? [message.message] : []);
}

function sentTexts(messages: readonly TurnProcessMessage[]) {
  return messages.flatMap((message) => message.kind === 'turn_progress' && typeof message.message !== 'string'
    && message.message.kind === 'turn_text' ? [message.message.message] : []);
}

function sentRequests(messages: readonly TurnProcessMessage[]) {
  return messages.flatMap((message) => message.kind === 'daemon_request' ? [message] : []);
}

it('does not send a state request with an already aborted request signal', async () => {
  const controller = new AbortController(); controller.abort();
  const f = fixture(vi.fn(async (_input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    await expect(async () => io.request({ kind: 'get_delivery', conversationId: 'manager' }, controller.signal)).rejects.toThrow();
    return { kind: 'completed', result: { kind: 'reply', message: 'done' } };
  }));
  await f.initialize(); const done = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: turnStart() }); await done;
  expect(sentRequests(f.messages)).toEqual([]);
  await f.runtime.disconnect();
});

it('waits for scoped state processing to end during graceful shutdown and releases it on transport loss', async () => {
  const controller = new AbortController();
  const f = fixture(vi.fn(async (_input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    await io.request({ kind: 'get_delivery', conversationId: 'manager' }, controller.signal);
    return { kind: 'interrupted' };
  }));
  await f.initialize(); const active = turnStart(); const requested = f.wait('daemon_request');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: active });
  const request = await requested;
  if (request.kind !== 'daemon_request') throw new Error('Expected request');
  const closing = f.runtime.receive({ ...f.envelope, kind: 'shutdown' });
  await vi.waitFor(() => expect(f.messages.some(({ kind }) => kind === 'cancel_daemon_request')).toBe(true));
  expect(f.messages.some(({ kind }) => kind === 'shutdown_complete')).toBe(false);
  await f.runtime.receive({ ...f.envelope, kind: 'daemon_reply', turn: active.turn, requestId: request.requestId,
    reply: { kind: 'error', code: 'stale_turn', message: 'processing ended' } });
  await closing;
  expect(f.messages.at(-1)?.kind).toBe('shutdown_complete');
});

it('rejects scoped requests when the IPC transport is lost during shutdown', async () => {
  const controller = new AbortController();
  const f = fixture(vi.fn(async (_input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    await expect(io.request({ kind: 'get_delivery', conversationId: 'manager' }, controller.signal)).rejects.toThrow();
    return { kind: 'interrupted' };
  }));
  await f.initialize(); const requested = f.wait('daemon_request');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: turnStart() }); await requested;
  const closing = f.runtime.receive({ ...f.envelope, kind: 'shutdown' });
  const outcomes = await Promise.allSettled([closing, f.runtime.transportClosed()]);
  expect(outcomes.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  const cancellations = f.messages.filter(({ kind }) => kind === 'cancel_daemon_request').length;
  controller.abort();
  expect(f.messages.filter(({ kind }) => kind === 'cancel_daemon_request')).toHaveLength(cancellations);
});

it.each(['daemon_request', 'cancel_daemon_request'])('cleans up a scoped request after %s send failure', async (failedKind) => {
  const controller = new AbortController();
  const f = fixture(vi.fn(async (_input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    await expect(io.request({ kind: 'get_delivery', conversationId: 'manager' }, controller.signal)).rejects.toThrow();
    return { kind: 'completed', result: { kind: 'reply', message: 'failed send observed' } };
  }));
  await f.initialize(); const send = f.transport.send.getMockImplementation()!;
  const requested = f.wait('daemon_request'); const done = f.wait('turn_finished');
  f.transport.send.mockImplementation(async (message) => {
    if (message.kind === failedKind) throw new Error('transport failure');
    await send(message);
  });
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: turnStart() });
  if (failedKind === 'cancel_daemon_request') { await requested; controller.abort(); }
  await done; controller.abort();
  expect(f.messages.filter(({ kind }) => kind === 'cancel_daemon_request')).toHaveLength(0);
  expect(f.onFatal).toHaveBeenCalledOnce(); await f.runtime.disconnect();
});

it('sends a per-request cancellation in order and waits for the matching daemon reply', async () => {
  const one = new AbortController(); const two = new AbortController();
  const replies: unknown[] = [];
  const f = fixture(vi.fn(async (_input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    replies.push(...await Promise.all([
      io.request({ kind: 'get_delivery', conversationId: 'one' }, one.signal),
      io.request({ kind: 'get_delivery', conversationId: 'two' }, two.signal),
    ]));
    return { kind: 'completed', result: { kind: 'reply', message: 'done' } };
  }));
  await f.initialize(); const active = turnStart(); const done = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: active });
  await vi.waitFor(() => expect(sentRequests(f.messages)).toHaveLength(2));
  const requests = sentRequests(f.messages); one.abort();
  await vi.waitFor(() => expect(f.messages.filter(({ kind }) => kind === 'cancel_daemon_request')).toHaveLength(1));
  expect(f.messages.find(({ kind }) => kind === 'cancel_daemon_request')).toMatchObject({ turn: active.turn, requestId: requests[0]!.requestId });
  expect(f.messages.findIndex(({ kind }) => kind === 'cancel_daemon_request')).toBeGreaterThan(f.messages.indexOf(requests[0]!));
  expect(f.messages.some(({ kind }) => kind === 'turn_finished')).toBe(false);
  for (const request of requests) await f.runtime.receive({ ...f.envelope, kind: 'daemon_reply', turn: active.turn, requestId: request.requestId,
    reply: { kind: 'error', code: 'forbidden', message: 'finished processing' } });
  await done; expect(replies).toHaveLength(2);
  two.abort();
  expect(f.messages.filter(({ kind }) => kind === 'cancel_daemon_request')).toHaveLength(1);
  expect(f.onFatal).not.toHaveBeenCalled(); await f.runtime.disconnect();
});

function blockFirstProgress(f: ReturnType<typeof fixture>, release: Promise<void>): Promise<void> {
  const entered = deferred<void>();
  const send = f.transport.send.getMockImplementation()!;
  f.transport.send.mockImplementation(async (message) => {
    await send(message);
    if (message.kind === 'turn_progress') { entered.resolve(); await release; }
  });
  return entered.promise;
}

it('releases a blocked send when the IPC transport closes without sending terminal messages on it', async () => {
  const release = deferred<void>();
  const f = fixture(vi.fn(async (_input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    io.progress('blocked');
    return { kind: 'completed', result: { kind: 'reply', message: 'done' } };
  }));
  await f.initialize();
  const entered = blockFirstProgress(f, release.promise);
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: turnStart() });
  await entered;
  let outcome: PromiseSettledResult<void> | undefined;
  const closed = Promise.allSettled([f.runtime.transportClosed()]).then(([result]) => { outcome = result; });
  try {
    await vi.waitFor(() => expect(outcome?.status).toBe('rejected'), { timeout: 200 });
    expect(f.messages.some((message) => message.kind === 'turn_finished' || message.kind === 'shutdown_complete')).toBe(false);
    expect(f.close).toHaveBeenCalledOnce();
  } finally { release.resolve(); await closed; }
});

it('settles an already pending graceful shutdown when the IPC transport closes during its terminal send', async () => {
  const f = fixture();
  await f.initialize();
  const release = deferred<void>();
  const entered = deferred<void>();
  f.transport.send.mockImplementation(async (message) => {
    if (message.kind === 'shutdown_complete') { entered.resolve(); await release.promise; }
  });
  const closing = f.runtime.receive({ ...f.envelope, kind: 'shutdown' });
  await entered.promise;
  try {
    const results = await Promise.allSettled([closing, f.runtime.transportClosed()]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
  } finally { release.resolve(); }
});

it('keeps the completed outcome and change when tool history delivery fails', async () => {
  const f = fixture(vi.fn(async (input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    for (let index = 0; index < 2; index++) {
      io.progress({ kind: 'tool_event', eventId: `event-${index}`, event: {
        type: 'tool_use', data: { id: `tool-${index}`, tool: 'Read', input: {} },
        toolActivity: { callId: 'call', operationId: input.turn.operationId, generation: input.turn.generation },
      } });
    }
    return { kind: 'completed', result: { kind: 'reply', message: 'done' }, change: {
      operationId: 'retained-change', expectedVersion: 0,
      session: { provider: 'mock', model: null, sessionId: 'retained-session' },
    } };
  }));
  await f.initialize();
  const send = f.transport.send.getMockImplementation()!;
  f.transport.send.mockImplementation(async (message) => {
    if (message.kind === 'turn_progress') throw new Error('lost transport');
    await send(message);
  });
  const done = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: turnStart() });
  expect(await done).toMatchObject({ outcome: { kind: 'completed', result: { message: 'done' },
    change: { session: { sessionId: 'retained-session' } } } });
  expect(f.onFatal).not.toHaveBeenCalled();
  await f.runtime.disconnect();
});

it('sends a tool result larger than 12 MiB as one progress message', async () => {
  const content = 'x'.repeat(13 * 1024 * 1024);
  const f = fixture(vi.fn(async (input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    io.progress({ kind: 'tool_event', eventId: 'large-result', event: {
      type: 'tool_result', data: { id: 'tool', content, isError: false },
      toolActivity: { callId: 'call', operationId: input.turn.operationId, generation: input.turn.generation } } });
    return { kind: 'completed', result: { kind: 'reply', message: 'done' } };
  }));
  await f.initialize();
  const done = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: turnStart() });
  expect(await done).toMatchObject({ outcome: { kind: 'completed' } });
  expect(f.messages.filter((message) => message.kind === 'turn_progress')).toHaveLength(1);
  expect(sentToolMessages(f.messages)[0]).toMatchObject({ eventId: 'large-result', event: { type: 'tool_result', data: { content } } });
  expect(f.onFatal).not.toHaveBeenCalled();
  await f.runtime.disconnect();
});

it.each([false, true])('keeps intermediate text ordered behind a slow send and suppresses queued text after interruption=%s', async (interrupted) => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const finish = deferred<void>();
  const f = fixture(vi.fn(async (_input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    io.progress({ kind: 'turn_text', message: 'first block' });
    io.progress({ kind: 'tool', tool: 'Bash', description: '調査する' });
    io.progress({ kind: 'turn_text', message: 'second block' });
    await finish.promise;
    return { kind: 'completed', result: { kind: 'reply', message: 'final' } };
  }));
  await f.initialize();
  const send = f.transport.send.getMockImplementation()!;
  f.transport.send.mockImplementation(async (message) => {
    await send(message);
    if (message.kind === 'turn_progress' && typeof message.message !== 'string'
      && message.message.kind === 'turn_text' && message.message.message === 'first block') {
      entered.resolve(); await release.promise;
    }
  });
  const input = turnStart();
  const done = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input });
  try {
    await entered.promise;
    expect(f.messages.filter((message) => message.kind === 'turn_progress')).toHaveLength(1);
    if (interrupted) await f.runtime.receive({ ...f.envelope, kind: 'interrupt', turn: input.turn });
    finish.resolve();
    await Promise.resolve();
    expect(f.messages.some((message) => message.kind === 'turn_finished')).toBe(false);
    release.resolve();
    expect(await done).toMatchObject({ outcome: { kind: interrupted ? 'interrupted' : 'completed' } });
    const texts = f.messages.flatMap((message) => message.kind === 'turn_progress' && typeof message.message !== 'string'
      && message.message.kind === 'turn_text' ? [message.message.message] : []);
    expect(texts).toEqual(interrupted ? ['first block'] : ['first block', 'second block']);
    f.execute.mock.calls[0]![1].progress({ kind: 'turn_text', message: 'after finish' }); await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(f.messages.at(-1)?.kind).toBe('turn_finished');
    expect(f.onFatal).not.toHaveBeenCalled();
  } finally { release.resolve(); finish.resolve(); await f.runtime.disconnect(); }
});

it('sends typed activity through the existing progress transport before the final result', async () => {
  const responded = deferred<void>();
  const f = fixture(vi.fn(async (_input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    io.progress({ kind: 'thinking' });
    io.progress({ kind: 'tool', tool: 'Bash' });
    io.progress({ kind: 'responding' });
    await responded.promise;
    return { kind: 'completed', result: { kind: 'reply', message: 'done' } };
  }));
  await f.initialize();
  const send = f.transport.send.getMockImplementation()!;
  f.transport.send.mockImplementation(async (message) => {
    await send(message);
    if (message.kind === 'turn_progress' && typeof message.message !== 'string' && message.message.kind === 'responding') responded.resolve();
  });
  const input = turnStart();
  const done = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input });
  await done;
  expect(f.messages.filter((value) => value.kind === 'turn_progress')).toEqual([
    { ...f.envelope, kind: 'turn_progress', turn: input.turn, message: { kind: 'thinking' } },
    { ...f.envelope, kind: 'turn_progress', turn: input.turn, message: { kind: 'tool', tool: 'Bash' } },
    { ...f.envelope, kind: 'turn_progress', turn: input.turn, message: { kind: 'responding' } },
  ]);
  expect(f.messages.at(-1)?.kind).toBe('turn_finished');
  expect(f.onFatal).not.toHaveBeenCalled();
  await f.runtime.disconnect();
});

it('keeps a completed result and change when text delivery fails, then allows the next turn to complete', async () => {
  const failed = new Error('text transport failed');
  const execute = vi.fn(async (input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    io.progress({ kind: 'turn_text', message: 'first' });
    io.progress({ kind: 'turn_text', message: 'queued' });
    return { kind: 'completed', result: { kind: 'reply', message: 'done' }, change: {
      operationId: input.turn.operationId, expectedVersion: 0,
      session: { provider: 'claude', model: null, sessionId: 'saved-session' },
      proposal: { revision: 1, proposals: [{ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',  revision: 1, repositoryDirectory: '/repository', summary: goalInput() }] },
    } };
  });
  const f = fixture(execute);
  await f.initialize();
  f.transport.send.mockRejectedValueOnce(failed);
  const input = turnStart();
  const done = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input });
  expect(await done).toMatchObject({ outcome: { kind: 'completed', result: { message: 'done' }, change: {
    session: { sessionId: 'saved-session' },
    proposal: { proposals: [{ summary: { objective: 'ローカルのゴールを管理する' } }] },
  } } });
  expect(f.onFatal).not.toHaveBeenCalled();
  expect(f.messages.filter((message) => message.kind === 'turn_progress')).toEqual([]);
  await f.runtime.receive({ ...f.envelope, kind: 'result_committed', turn: input.turn });
  execute.mockResolvedValueOnce({ kind: 'completed', result: { kind: 'reply', message: 'next' } });
  const next = turnStart(input.turn.generation + 1);
  const finished = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: next });
  expect(await finished).toMatchObject({ outcome: { kind: 'completed', result: { message: 'next' } } });
  await f.runtime.disconnect();
});

it('initializes without running AI, retains results until committed, and reuses the child', async () => {
  const f = fixture();
  await f.initialize();
  expect(f.execute).not.toHaveBeenCalled();
  const first = turnStart();
  const finished = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: first });
  expect(await finished).toMatchObject({ turn: first.turn, outcome: { kind: 'completed' } });
  await expect(f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: turnStart(2) })).rejects.toThrow();
  await f.runtime.receive({ ...f.envelope, kind: 'result_committed', turn: first.turn });
  const second = turnStart(2);
  const done = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: second });
  await done;
  expect(f.execute).toHaveBeenCalledTimes(2);
  expect(f.execute.mock.calls[1]![0].state.session.sessionId).toBe('shared-session');
  await f.runtime.receive({ ...f.envelope, kind: 'shutdown' });
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.messages.at(-1)?.kind).toBe('shutdown_complete');
});
it('handles a state reply while a turn is waiting and ignores a different generation', async () => {
  const execute = vi.fn(async (_input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    const reply = await io.request({ kind: 'get_delivery', conversationId: 'manager' });
    expect(reply.kind).toBe('error');
    return { kind: 'completed', result: { kind: 'reply', message: 'done' } };
  });
  const f = fixture(execute);
  await f.initialize();
  const input = turnStart();
  const requested = f.wait('daemon_request');
  const finished = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input });
  const request = await requested;
  if (request.kind !== 'daemon_request') throw new Error('Expected request');
  await f.runtime.receive({ ...f.envelope, kind: 'daemon_reply', turn: { ...input.turn, generation: 99 }, requestId: request.requestId,
    reply: { kind: 'error', code: 'forbidden', message: 'denied' } });
  expect(f.messages.some((value) => value.kind === 'turn_finished')).toBe(false);
  await f.runtime.receive({ ...f.envelope, kind: 'daemon_reply', turn: input.turn, requestId: request.requestId,
    reply: { kind: 'error', code: 'forbidden', message: 'denied' } });
  await finished;
  await f.runtime.receive({ ...f.envelope, kind: 'shutdown' });
});
it('interrupts only the matching turn and preserves its interrupted change', async () => {
  const gate = deferred<void>();
  const execute = vi.fn(async (input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    await gate.promise;
    expect(io.signal.aborted).toBe(true);
    return { kind: 'interrupted', change: { operationId: 'cleanup', expectedVersion: input.state.version,
      session: { ...input.state.session, sessionId: null } } };
  });
  const f = fixture(execute);
  await f.initialize();
  const input = turnStart();
  const done = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input });
  await f.runtime.receive({ ...f.envelope, kind: 'interrupt', turn: { ...input.turn, generation: 2 } });
  expect(f.execute.mock.calls[0]![1].signal.aborted).toBe(false);
  await f.runtime.receive({ ...f.envelope, kind: 'interrupt', turn: input.turn });
  gate.resolve();
  expect(await done).toMatchObject({ outcome: { kind: 'interrupted', change: { session: { sessionId: null } } } });
  await f.runtime.receive({ ...f.envelope, kind: 'shutdown' });
});
it('sends an interrupted legacy message larger than one MiB back to the daemon', async () => {
  const interruptedMessage = 'legacy'.repeat(256 * 1024);
  const execute = vi.fn(async (input: TurnStart): Promise<TurnOutcome> => ({ kind: 'interrupted', change: {
    operationId: 'cleanup', expectedVersion: input.state.version, interruptedMessage,
  } }));
  const f = fixture(execute);
  await f.initialize();
  const input = turnStart();
  const done = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input });
  const finished = await done;
  expect(finished.kind).toBe('turn_finished');
  if (finished.kind !== 'turn_finished') throw new Error('Expected turn_finished');
  expect(Buffer.byteLength(JSON.stringify(finished))).toBeGreaterThan(1024 * 1024);
  expect(finished.outcome).toEqual({ kind: 'interrupted', change: {
    operationId: 'cleanup', expectedVersion: input.state.version, interruptedMessage,
  } });
  await f.runtime.receive({ ...f.envelope, kind: 'shutdown' });
});
it('sends concurrent state requests and resolves each by its own reply, including a request larger than 1 MiB', async () => {
  const interruptedMessage = 'i'.repeat(2 * 1024 * 1024);
  const f = fixture(vi.fn(async (_input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    const replies = await Promise.all([
      io.request({ kind: 'get_delivery', conversationId: 'first' }),
      io.request({ kind: 'save_conversation', change: { operationId: 'large', expectedVersion: 0, interruptedMessage } }),
      io.request({ kind: 'get_delivery', conversationId: 'third' }),
    ]);
    return { kind: 'completed', result: { kind: 'reply', message: replies.map((reply) => reply.kind === 'state_saved' ? reply.version : 0).join(',') } };
  }));
  await f.initialize();
  const input = turnStart();
  const done = f.wait('turn_finished');
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input });
  await vi.waitFor(() => expect(sentRequests(f.messages)).toHaveLength(3));
  for (const index of [2, 0, 1]) {
    await f.runtime.receive({ ...f.envelope, kind: 'daemon_reply', turn: input.turn, requestId: sentRequests(f.messages)[index]!.requestId,
      reply: { kind: 'state_saved', version: index + 1, duplicate: false } });
  }
  expect(await done).toMatchObject({ outcome: { kind: 'completed', result: { message: '1,2,3' } } });
  expect(sentRequests(f.messages).map((message) => message.request)).toMatchObject([
    { conversationId: 'first' }, { kind: 'save_conversation', change: { interruptedMessage } }, { conversationId: 'third' },
  ]);
  expect(f.onFatal).not.toHaveBeenCalled();
  await f.runtime.disconnect();
});

it('releases every in-flight state request when the process disconnects', async () => {
  const settled: Array<PromiseSettledResult<unknown>> = [];
  const f = fixture(vi.fn(async (_input: TurnStart, io: TurnIo): Promise<TurnOutcome> => {
    settled.push(...await Promise.allSettled(Array.from({ length: 3 }, () => io.request({ kind: 'get_delivery', conversationId: 'manager' }))));
    return { kind: 'interrupted' };
  }));
  await f.initialize();
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: turnStart() });
  await vi.waitFor(() => expect(sentRequests(f.messages)).toHaveLength(3));
  await f.runtime.disconnect();
  expect(settled.map((result) => result.status)).toEqual(['rejected', 'rejected', 'rejected']);
  expect(sentRequests(f.messages)).toHaveLength(3);
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.messages.filter((value) => value.kind === 'turn_finished')).toHaveLength(1);
  expect(f.onFatal).not.toHaveBeenCalled();
});
it('rejects stale launch and malformed input before execution', async () => {
  const f = fixture(); await f.initialize();
  await expect(f.runtime.receive({ ...f.envelope, launchId: 'stale', kind: 'start_turn', input: turnStart() })).rejects.toThrow();
  await expect(f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: {} })).rejects.toThrow();
  expect(f.execute).not.toHaveBeenCalled();
  await f.runtime.disconnect();
});
it('waits for initialization cleanup on shutdown and never advertises a ready child afterwards', async () => {
  const initialization = deferred<Awaited<ReturnType<Parameters<typeof createTurnProcessRuntime>[0]['createBusiness']>>>();
  const messages: TurnProcessMessage[] = []; const close = vi.fn(async () => {});
  const runtime = createTurnProcessRuntime({ createBusiness: () => initialization.promise, onFatal: vi.fn(),
    transport: { async send(message) { messages.push(message); } } });
  const input = turnStart(); const envelope = { protocolVersion: TURN_PROTOCOL_VERSION, launchId: 'initializing' };
  const opening = runtime.receive({ ...envelope, kind: 'initialize', conversationId: input.turn.conversationId,
    assignment: input.state.assignment, configDirectory: '/config' });
  const closing = runtime.receive({ ...envelope, kind: 'shutdown' });
  expect(close).not.toHaveBeenCalled(); expect(messages).toHaveLength(0);
  initialization.resolve({ execute: vi.fn(async () => ({ kind: 'interrupted' as const })), close });
  await Promise.all([opening, closing]);
  expect(close).toHaveBeenCalledOnce();
  expect(messages.map((message) => message.kind)).toEqual(['shutdown_complete']);
});

it('waits for diagnostic writes before acknowledging shutdown and closes the output once', async () => {
  const work = deferred<void>();
  const diagnosticWrite = deferred<void>();
  const closeDiagnostics = vi.fn(() => diagnosticWrite.promise);
  const close = vi.fn(async () => { work.resolve(); });
  const execute = vi.fn(async (): Promise<TurnOutcome> => { await work.promise; return { kind: 'interrupted' }; });
  const send = vi.fn(async (_message: TurnProcessMessage) => {});
  const runtime = createTurnProcessRuntime({ createBusiness: () => ({ execute, close }), closeDiagnostics,
    onFatal: vi.fn(), transport: { send } });
  const input = turnStart();
  const envelope = { protocolVersion: TURN_PROTOCOL_VERSION, launchId: 'diagnostics' };
  await runtime.receive({ ...envelope, kind: 'initialize', conversationId: input.turn.conversationId,
    assignment: input.state.assignment, configDirectory: '/config' });
  await runtime.receive({ ...envelope, kind: 'start_turn', input });
  const closing = runtime.receive({ ...envelope, kind: 'shutdown' });
  try {
    await vi.waitFor(() => expect(closeDiagnostics).toHaveBeenCalledOnce());
    expect(send.mock.calls.map(([message]) => message.kind)).toEqual(['ready', 'turn_finished']);
  } finally { diagnosticWrite.resolve(); await closing; }
  expect(send.mock.calls.map(([message]) => message.kind)).toEqual(['ready', 'turn_finished', 'shutdown_complete']);
  await runtime.transportClosed();
  expect(closeDiagnostics).toHaveBeenCalledOnce();
});

it('starts resource cleanup before waiting for a blocked execution to finish', async () => {
  const released = deferred<void>();
  const f = fixture(vi.fn(async (): Promise<TurnOutcome> => { await released.promise; return { kind: 'interrupted' }; }));
  f.close.mockImplementation(async () => { released.resolve(); });
  await f.initialize();
  await f.runtime.receive({ ...f.envelope, kind: 'start_turn', input: turnStart() });
  await f.runtime.receive({ ...f.envelope, kind: 'shutdown' });
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.messages.map((message) => message.kind)).toEqual(['ready', 'turn_finished', 'shutdown_complete']);
});
