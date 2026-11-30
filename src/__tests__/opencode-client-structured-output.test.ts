vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
import { setImmediate } from 'node:timers/promises';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createOpenCodeServerStartMock } from './helpers/opencode-server-process-test-helpers.js';
import {
  MockEventStream,
  textPartUpdated,
  sessionIdle,
  successfulSessionAbort,
  unavailableToolErrorEvent,
  promptTextOfCall,
  startTimerPump,
} from './helpers/opencode-client-test-helpers.js';

const { createOpencodeMock } = vi.hoisted(() => ({
  createOpencodeMock: vi.fn(),
}));

vi.mock('node:net', () => ({
  createServer: () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    return {
      unref: vi.fn(),
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        handlers.set(event, handler);
      }),
      listen: vi.fn((_port: number, _host: string, cb: () => void) => {
        cb();
      }),
      address: vi.fn(() => ({ port: 62000 })),
      close: vi.fn((cb?: (err?: Error) => void) => cb?.()),
    };
  },
}));

vi.mock('../infra/opencode/server-process.js', () => ({
  startOpenCodeServer: createOpenCodeServerStartMock(createOpencodeMock),
}));

describe('OpenCodeClient structured output', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resetSharedServer } = await import('../infra/opencode/client.js');
    resetSharedServer();
  });

  // タイマー駆動の待ち（retry backoff・idle watchdog・permission タイムアウト）を
  // fake timers で実時間ゼロに圧縮する。アサーションは実時間版と同一。
  let pump: { stop: () => Promise<void> };

  beforeEach(() => {
    pump = startTimerPump(20);
  });

  afterEach(async () => {
    await pump.stop();
  });

  it('should not pass OpenCode native structured output format', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'message.updated',
        properties: {
          info: {
            sessionID: 'session-output-format',
            role: 'assistant',
            time: { created: Date.now(), completed: Date.now() + 1 },
          },
        },
      },
      sessionIdle('session-output-format'),
    ], 'session-output-format');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-output-format' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    const result = await client.call('coder', 'return json', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
    });

    expect(result.status).toBe('done');
    const promptPayload = promptAsync.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(promptPayload).not.toHaveProperty('format');
    expect(promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [{ type: 'text', text: 'return json' }],
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it.each(['auto', 'manual', undefined] as const)('emits context_compacted only for a verified automatic event (reason=%s)', async (reason) => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const sessionId = 'session-compacted';
    const stream = new MockEventStream([
      { type: 'session.compacted', properties: { sessionID: sessionId, ...(reason === undefined ? {} : { reason }) } },
      textPartUpdated(sessionId, 'reply', 'review result'),
      sessionIdle(sessionId),
    ], sessionId);
    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: vi.fn().mockResolvedValue({ data: {} }) },
        session: { create: vi.fn().mockResolvedValue({ data: { id: sessionId } }), promptAsync: vi.fn().mockResolvedValue(undefined), abort: successfulSessionAbort() },
        event: { subscribe: vi.fn().mockResolvedValue({ stream }) }, permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });
    const sessions: string[] = [];
    const result = await new OpenCodeClient().call('reviewer', 'review', {
      cwd: '/tmp', model: 'opencode/big-pickle', permissionMode: 'readonly',
      onStream: (event) => { if (event.type === 'context_compacted') sessions.push(event.data.sessionId!); },
    });
    expect(result.status).toBe('done');
    expect(sessions).toEqual(reason === 'auto' ? [sessionId] : []);
  });

  it.each(['interrupted', 'completed', 'failed', 'eof', 'stop-failed'] as const)('waits for the compaction stop and preserves the %s turn', async (ending) => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const sessionId = 'session-active-compaction';
    let confirmStopped!: (value: { data: boolean }) => void;
    const stopped = new Promise<{ data: boolean }>((resolve) => { confirmStopped = resolve; });
    let drained!: () => void;
    const streamDrained = new Promise<void>((resolve) => { drained = resolve; });
    const abort = vi.fn(() => stopped);
    const stream = (async function* () {
      try {
        yield textPartUpdated(sessionId, 'before-compaction', 'Checked the caller.');
        yield { type: 'session.compacted', properties: { sessionID: sessionId, reason: 'auto' } };
        if (ending === 'completed') {
          yield textPartUpdated(sessionId, 'verdict', ' REJECT: provider is still called twice.');
          yield sessionIdle(sessionId);
        } else if (ending === 'interrupted') {
          yield { type: 'session.error', properties: { sessionID: sessionId, error: { type: 'aborted', message: 'Step interrupted' }, stepFailure: true } };
          yield { type: 'session.interrupted', properties: { sessionID: sessionId, reason: 'user' } };
        } else if (ending === 'failed') {
          yield { type: 'session.error', properties: { sessionID: sessionId, error: { type: 'aborted', message: 'Execution failed' } } };
        }
      } finally {
        drained();
      }
    })();
    createOpencodeMock.mockResolvedValue({
      client: {
        session: { create: vi.fn().mockResolvedValue({ data: { id: sessionId } }), promptAsync: vi.fn().mockResolvedValue(undefined), abort },
        event: { subscribe: vi.fn().mockResolvedValue({ stream }) },
      },
      server: { close: vi.fn() },
    });
    const call = new OpenCodeClient().call('reviewer', 'review', {
      cwd: '/tmp', model: 'opencode/big-pickle', stopOnCompaction: true,
    });
    const returned = vi.fn();
    void call.then(returned, returned);
    try {
      await streamDrained;
      await setImmediate();
      expect(abort).toHaveBeenCalledExactlyOnceWith({ sessionID: sessionId, directory: '/tmp' }, { signal: expect.any(AbortSignal) });
      expect(returned).not.toHaveBeenCalled();
    } finally {
      confirmStopped({ data: ending !== 'stop-failed' });
    }
    const response = await call;
    if (ending === 'failed') {
      expect(response).toMatchObject({ status: 'error', sessionId, error: 'Execution failed' });
    } else if (ending === 'stop-failed') {
      expect(response).toMatchObject({ status: 'error', error: expect.stringContaining('OpenCode server session abort failed') });
    } else {
      expect(response).toMatchObject({
        status: 'done', sessionId,
        content: ending === 'completed' ? 'Checked the caller. REJECT: provider is still called twice.' : 'Checked the caller.',
      });
    }
  });

  it('should fall back to the trailing JSON block when structured is not emitted', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const schema = { type: 'object', required: ['records'], properties: { records: { type: 'array' } } };
    const stream = new MockEventStream([
      {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'part-1',
            sessionID: 'session-fallback',
            type: 'text',
            text: 'report text\n```json\n{"records": []}\n```',
          },
          delta: 'report text\n```json\n{"records": []}\n```',
        },
      },
      { type: 'session.idle', properties: { sessionID: 'session-fallback' } },
    ], 'session-fallback');
    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: vi.fn().mockResolvedValue({ data: {} }) },
        session: {
          create: vi.fn().mockResolvedValue({ data: { id: 'session-fallback' } }),
          promptAsync: vi.fn().mockResolvedValue(undefined),
          abort: successfulSessionAbort(),
        },
        event: { subscribe: vi.fn().mockResolvedValue({ stream }) },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    const result = await client.call('reviewer', 'review it', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      outputSchema: schema,
    });

    expect(result.status).toBe('done');
    expect(result.structuredOutput).toEqual({ records: [] });
  });

  it.each([
    {
      name: 'broken JSON inside the fence',
      text: 'report\n```json\n{"records": [}\n```',
      expected: undefined,
    },
    {
      name: 'array-rooted fenced JSON',
      text: 'report\n```json\n[1, 2]\n```',
      expected: undefined,
    },
    {
      name: 'multiple fenced blocks (last one wins)',
      text: '```json\n{"first": true}\n```\nmore text\n```json\n{"records": []}\n```',
      expected: { records: [] },
    },
    {
      name: 'explanation followed by bare JSON',
      text: 'report text\n{"records": []}',
      expected: undefined,
    },
    {
      name: 'formatless object accepted before downstream validation',
      text: '{"records": [], "extra": true}',
      expected: { records: [], extra: true },
      schema: {
        type: 'object',
        required: ['records'],
        properties: { records: { type: 'array' } },
        additionalProperties: false,
      },
    },
  ])('structured fallback edge case: $name', async ({ text, expected, schema: testSchema }) => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const schema = testSchema ?? { type: 'object', required: ['records'], properties: { records: { type: 'array' } } };
    const stream = new MockEventStream([
      {
        type: 'message.part.updated',
        properties: {
          part: { id: 'part-1', sessionID: 'session-edge', type: 'text', text },
          delta: text,
        },
      },
      { type: 'session.idle', properties: { sessionID: 'session-edge' } },
    ], 'session-edge');
    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: vi.fn().mockResolvedValue({ data: {} }) },
        session: {
          create: vi.fn().mockResolvedValue({ data: { id: 'session-edge' } }),
          promptAsync: vi.fn().mockResolvedValue(undefined),
          abort: successfulSessionAbort(),
        },
        event: { subscribe: vi.fn().mockResolvedValue({ stream }) },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    const result = await client.call('reviewer', 'review it', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      outputSchema: schema,
    });

    // 抽出に失敗しても done のまま返し、判定は下流（検証 + 是正リトライ）に委ねる
    expect(result.status).toBe('done');
    if (expected === undefined) {
      expect(result.structuredOutput).toBeUndefined();
    } else {
      expect(result.structuredOutput).toEqual(expected);
    }
  });

  it('should keep non-StructuredOutput loops on correction and fresh recovery only', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    // resumed session の run ループは correction と fresh recovery だけが受け持つ。
    const firstLoop = new MockEventStream([
      unavailableToolErrorEvent('tool-part-1', 'call-1', 'run'),
      unavailableToolErrorEvent('tool-part-2', 'call-2', 'run'),
    ], 'session-old');
    const correctionLoop = new MockEventStream([
      unavailableToolErrorEvent('tool-part-3', 'call-3', 'run'),
      unavailableToolErrorEvent('tool-part-4', 'call-4', 'run'),
    ], 'session-old');
    const freshLoop = new MockEventStream([
      unavailableToolErrorEvent('tool-part-5', 'call-5', 'run'),
      unavailableToolErrorEvent('tool-part-6', 'call-6', 'run'),
    ], 'session-fresh');
    const subscribe = vi.fn()
      .mockResolvedValueOnce({ stream: firstLoop })
      .mockResolvedValueOnce({ stream: correctionLoop })
      .mockResolvedValueOnce({ stream: freshLoop });
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-fresh' } });
    const promptAsync = vi.fn().mockResolvedValue(undefined);
    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: vi.fn().mockResolvedValue({ data: {} }) },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    const result = await client.call('reviewer', 'review it', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      sessionId: 'session-old',
    });

    expect(result.status).toBe('error');
    expect(result.content).toContain('run');
    expect(promptAsync).toHaveBeenCalledTimes(3);
    expect(sessionCreate).toHaveBeenCalledTimes(1);
    expect(promptTextOfCall(promptAsync, 1)).not.toContain('review it');
    expect(promptTextOfCall(promptAsync, 2)).toContain('review it');
  });

});
