vi.mock('../infra/managed-providers/preflight.js', () => ({ checkManagedProviders: vi.fn(async () => undefined) }));
/**
 * `outputMode` decides who owns stdout. A silent caller (the Ink TUI) draws its
 * own frames, so nothing in the AI call may write to the terminal behind it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImageAttachmentReference } from '../shared/types/image-attachments.js';
import type { StreamEvent } from '../shared/types/provider.js';
import { EXIT_SIGINT } from '../shared/exitCodes.js';
import { createAssistantConversationPlan } from '../features/interactive/conversationPlan.js';
import { StreamDisplay } from '../shared/ui/index.js';
import { formatTaskStateReferenceMarker } from '../shared/task-state-reference.js';
import { recordMcpExecutionCredentials } from '../infra/config/runtime-provider/mcp-credentials.js';

const { mockInfo, mockError, mockBlankLine, mockCreateMcpAdapter } = vi.hoisted(() => ({
  mockInfo: vi.fn(),
  mockError: vi.fn(),
  mockBlankLine: vi.fn(),
  mockCreateMcpAdapter: vi.fn(),
}));

vi.mock('../shared/ui/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  info: (...args: unknown[]) => mockInfo(...args),
  error: (...args: unknown[]) => mockError(...args),
  blankLine: (...args: unknown[]) => mockBlankLine(...args),
}));

vi.mock('../infra/config/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../infra/config/index.js')>()),
  updatePersonaSession: vi.fn(),
}));

vi.mock('../infra/providers/mcp/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../infra/providers/mcp/index.js')>()),
  createMcpAdapter: (...args: unknown[]) => mockCreateMcpAdapter(...args),
}));

import { callAIWithRetry, type SessionContext } from '../features/interactive/aiCaller.js';

const ATTACHMENT: ImageAttachmentReference = {
  placeholder: '{{image:1}}',
  path: '/tmp/takt-image-1.png',
};

/** Mirrors a provider that cannot take images natively, e.g. the mock provider. */
function createContext(
  responses: Array<{ content: string; status?: 'done' | 'error' | 'blocked'; sessionId?: string }> = [
    { content: 'answer' },
  ],
  customCall?: () => Promise<{
    persona: string;
    status: 'done' | 'error' | 'blocked';
    content: string;
    timestamp: Date;
    sessionId?: string;
  }>,
): SessionContext {
  let responseIndex = 0;
  const agent = {
    call: customCall ?? vi.fn(async () => {
      const response = responses[responseIndex++] ?? responses.at(-1)!;
      return {
        persona: 'interactive',
        status: response.status ?? 'done',
        content: response.content,
        timestamp: new Date(),
        ...(response.sessionId === undefined ? {} : { sessionId: response.sessionId }),
      };
    }),
  };
  return {
    provider: {
      supportsNativeImageInput: false,
      getRuntimeInstructions: () => null,
      setup: vi.fn(() => agent),
    } as unknown as SessionContext['provider'],
    providerType: 'mock',
    model: 'mock-model',
    lang: 'en',
    personaName: 'interactive',
    sessionId: undefined,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('AI call output ownership', () => {
  it.each([false, true])('flushes the active display when a provider rejects (retry=%s)', async (retry) => {
    const ctx = createContext();
    if (retry) ctx.sessionId = 'stale-session';
    let attempt = 0;
    vi.spyOn(ctx.provider, 'setup').mockReturnValue({
      call: async (_prompt, options) => {
        attempt++;
        options.onStream?.({ type: 'thinking', data: { thinking: 'private-reasoning' } });
        if (retry && attempt === 1) {
          return { persona: 'interactive', status: 'error', content: '', timestamp: new Date() };
        }
        throw new Error('provider rejected');
      },
    });
    const thinking = vi.spyOn(StreamDisplay.prototype, 'showThinking').mockImplementation(() => {});
    const flush = vi.spyOn(StreamDisplay.prototype, 'flush').mockImplementation(() => {});
    try {
      const outcome = await callAIWithRetry('prompt', 'system', undefined, '/repo', ctx, {
        outputMode: 'terminal', persistSession: false,
      });

      expect(outcome.result).toBeNull();
      expect(outcome.error).toContain('provider rejected');
      expect(thinking).toHaveBeenCalledTimes(retry ? 2 : 1);
      for (const context of thinking.mock.contexts) {
        expect(flush.mock.contexts).toContain(context);
      }
    } finally {
      thinking.mockRestore();
      flush.mockRestore();
    }
  });

  it('flushes the thinking display when a provider succeeds without subsequent stream events', async () => {
    const ctx = createContext();
    vi.spyOn(ctx.provider, 'setup').mockReturnValue({
      call: async (_prompt, options) => {
        options.onStream?.({ type: 'thinking', data: { thinking: 'private-reasoning' } });
        return { persona: 'interactive', status: 'done', content: 'answer', timestamp: new Date() };
      },
    });
    const thinking = vi.spyOn(StreamDisplay.prototype, 'showThinking').mockImplementation(() => {});
    const flush = vi.spyOn(StreamDisplay.prototype, 'flush').mockImplementation(() => {});
    try {
      const outcome = await callAIWithRetry('prompt', 'system', undefined, '/repo', ctx, {
        outputMode: 'terminal', persistSession: false,
      });

      expect(outcome.result).toMatchObject({ success: true, content: 'answer' });
      expect(thinking).toHaveBeenCalledOnce();
      expect(flush.mock.contexts).toContain(thinking.mock.contexts[0]);
    } finally {
      thinking.mockRestore();
      flush.mockRestore();
    }
  });

  it('should assign a fresh stream call identity when retrying a stale interactive session', async () => {
    const ctx = createContext();
    ctx.sessionId = 'stale-session';
    let attempt = 0;
    vi.spyOn(ctx.provider, 'setup').mockReturnValue({
      call: async (_prompt, options) => {
        attempt += 1;
        options.onStream?.({ type: 'tool_use', data: { id: 'item_0', tool: 'Read', input: { file_path: 'file.txt' } } });
        options.onStream?.({ type: 'tool_result', data: { id: 'item_0', content: 'done', isError: false } });
        return { persona: 'interactive', status: attempt === 1 ? 'error' : 'done', content: 'answer', timestamp: new Date() };
      },
    });
    const events: StreamEvent[] = [];
    const outcome = await callAIWithRetry('prompt', 'system', ['Read'], '/repo', ctx, {
      outputMode: 'silent', persistSession: false, onStream: (event) => events.push(event),
    });
    expect(outcome.result?.success).toBe(true);
    expect(events).toHaveLength(4);
    expect(events[0]!.toolActivity?.callId).toEqual(expect.any(String));
    expect(events[0]!.toolActivity?.callId).toBe(events[1]!.toolActivity?.callId);
    expect(events[2]!.toolActivity?.callId).toBe(events[3]!.toolActivity?.callId);
    expect(events[0]!.toolActivity?.callId).not.toBe(events[2]!.toolActivity?.callId);
    expect(events.map((event) => 'id' in event.data ? event.data.id : undefined)).toEqual(['item_0', 'item_0', 'item_0', 'item_0']);
  });

  it.each(['external abort', 'SIGINT'] as const)('should notify the caller once for %s before the provider settles', async (source) => {
    let settle!: (value: { persona: string; status: 'done'; content: string; timestamp: Date }) => void;
    const entered = vi.fn();
    const ctx = createContext([], () => {
      entered();
      return new Promise((resolve) => { settle = resolve; });
    });
    const controller = new AbortController();
    const onAbort = vi.fn();
    const options = { outputMode: 'terminal' as const, abortSignal: controller.signal, onAbort, persistSession: false };
    const call = callAIWithRetry('A', 'system', [], '/repo', ctx, options);
    try {
      await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
      if (source === 'SIGINT') {
        process.emit('SIGINT');
      } else {
        controller.abort();
      }
      controller.abort();
      expect(onAbort).toHaveBeenCalledOnce();
    } finally {
      settle({ persona: 'interactive', status: 'done', content: 'late', timestamp: new Date() });
      await call;
    }
  });

  it('should hand a silent caller the notice instead of writing it to the terminal', async () => {
    const notices: string[] = [];

    const { result } = await callAIWithRetry(
      'prompt {{image:1}}',
      'system',
      ['Read'],
      '/repo',
      createContext(),
      {
        outputMode: 'silent',
        imageAttachments: [ATTACHMENT],
        onNotice: (message) => notices.push(message),
      },
    );

    expect(result?.success).toBe(true);
    expect(mockInfo).not.toHaveBeenCalled();
    expect(mockError).not.toHaveBeenCalled();
    // The caller renders it itself; losing it would leave the user wondering
    // why the image was ignored.
    expect(notices).toEqual([expect.stringContaining('mock')]);
  });

  it.each([
    'codex', 'claude', 'claude-headless',
    'claude-terminal', 'cursor', 'copilot', 'kiro',
  ] as const)(
    'passes verification interpretation to %s with read-only access',
    async (providerType) => {
      const ctx = createContext();
      ctx.providerType = providerType;
      ctx.permissionMode = 'full';
      ctx.mcpServers = { untrusted: { type: 'stdio', command: 'must-not-start' } };

      const outcome = await callAIWithRetry(
        'interpret verification results',
        'read-only interpreter',
        ['Read'],
        '/repo',
        ctx,
        {
          outputMode: 'silent',
          permissionMode: 'readonly',
          internalAgentIsolation: 'strict-readonly',
          allowReadonlyFileRead: true,
          readonlyFileReadPaths: ['/repo/.takt/runs/verify/specs/spec.qnt'],
        },
      );

      expect(outcome.error).toBeUndefined();
      expect(outcome.result).toMatchObject({ success: true, content: 'answer' });
      expect(ctx.provider.setup).toHaveBeenCalledOnce();
      const agent = vi.mocked(ctx.provider.setup).mock.results[0]!.value;
      expect(agent.call).toHaveBeenCalledOnce();
      expect(agent.call).toHaveBeenCalledWith('interpret verification results', expect.objectContaining({
        permissionMode: 'readonly',
        internalAgentIsolation: 'strict-readonly',
        allowReadonlyFileRead: true,
        readonlyFileReadPaths: ['/repo/.takt/runs/verify/specs/spec.qnt'],
      }));
      const callOptions = vi.mocked(agent.call).mock.calls[0]![1];
      expect(callOptions.allowedTools).toEqual(
        ['claude', 'claude-headless', 'claude-terminal'].includes(providerType)
          ? ['Read']
          : undefined,
      );
      expect(callOptions.mcpServers).toBeUndefined();
      expect(callOptions.preparedMcp).toBeUndefined();
      expect(mockCreateMcpAdapter).not.toHaveBeenCalled();
    },
  );

  it.each(['opencode', 'pi'] as const)(
    'rejects verification artifact access for %s before starting the provider',
    async (providerType) => {
      const ctx = createContext();
      ctx.providerType = providerType;

      const outcome = await callAIWithRetry(
        'interpret verification results',
        'read-only interpreter',
        ['Read'],
        '/repo',
        ctx,
        {
          outputMode: 'silent',
          permissionMode: 'readonly',
          internalAgentIsolation: 'strict-readonly',
          allowReadonlyFileRead: true,
          readonlyFileReadPaths: ['/repo/.takt/runs/verify/specs/spec.qnt'],
        },
      );

      expect(outcome.error).toContain(`Provider "${providerType}" does not support read-only access limited to verification artifacts`);
      expect(ctx.provider.setup).not.toHaveBeenCalled();
    },
  );

  it.each(['opencode', 'pi'] as const)(
    'keeps ordinary %s calls working without verification artifact access',
    async (providerType) => {
      const ctx = createContext();
      ctx.providerType = providerType;

      const outcome = await callAIWithRetry(
        'ordinary prompt',
        'ordinary assistant',
        ['Read'],
        '/repo',
        ctx,
        { outputMode: 'silent' },
      );

      expect(outcome.result).toMatchObject({ success: true, content: 'answer' });
      expect(ctx.provider.setup).toHaveBeenCalledOnce();
    },
  );

  it('should still tell a terminal caller that image paths were inlined', async () => {
    await callAIWithRetry(
      'prompt {{image:1}}',
      'system',
      ['Read'],
      '/repo',
      createContext(),
      { outputMode: 'terminal', imageAttachments: [ATTACHMENT] },
    );

    expect(mockInfo).toHaveBeenCalledWith(
      expect.stringContaining('mock'),
    );
  });

  it('should prepare fresh MCP material for a stale-session retry', async () => {
    const firstPrepared = { dispose: vi.fn(async () => {}) };
    const secondPrepared = { dispose: vi.fn(async () => {}) };
    const adapter = {
      validate: vi.fn(),
      prepare: vi.fn()
        .mockResolvedValueOnce(firstPrepared)
        .mockResolvedValueOnce(secondPrepared),
      classifyFailure: vi.fn(),
    };
    mockCreateMcpAdapter.mockReturnValue(adapter);
    const ctx = createContext([
      { content: 'stale', status: 'error' },
      { content: 'fresh', sessionId: 'fresh-session' },
    ]);
    ctx.sessionId = 'stale-session';
    ctx.mcpServers = { takt: { type: 'stdio', command: 'takt-mcp' } };

    const { result } = await callAIWithRetry(
      'prompt',
      'system',
      ['Read'],
      '/repo',
      ctx,
      { outputMode: 'silent' },
    );

    expect(result?.content).toBe('fresh');
    expect(adapter.prepare).toHaveBeenCalledTimes(2);
    expect(firstPrepared.dispose).toHaveBeenCalledTimes(1);
    expect(secondPrepared.dispose).toHaveBeenCalledTimes(1);
  });

  it('should return a preparation error without calling a supported provider', async () => {
    const preparationError = new Error('MCP config preparation failed');
    const providerCall = vi.fn(async () => ({
      persona: 'interactive',
      status: 'done' as const,
      content: 'must not run',
      timestamp: new Date(),
    }));
    const ctx = createContext([], providerCall);
    ctx.mcpServers = { takt: { type: 'stdio', command: 'takt-mcp' } };
    mockCreateMcpAdapter.mockReturnValue({
      validate: vi.fn(),
      prepare: vi.fn().mockRejectedValue(preparationError),
      classifyFailure: vi.fn(),
    });

    const result = await callAIWithRetry(
      'prompt',
      'system',
      ['Read'],
      '/repo',
      ctx,
      { outputMode: 'silent' },
    );

    expect(result.result).toBeNull();
    expect(result.error).toBe('MCP config preparation failed');
    expect(providerCall).not.toHaveBeenCalled();
  });

  it('cancels on the first SIGINT without requesting a forced exit', async () => {
    let started!: () => void;
    const callStarted = new Promise<void>((resolve) => { started = resolve; });
    const ctx = createContext();
    vi.spyOn(ctx.provider, 'setup').mockReturnValue({
      call: async (_prompt, options) => {
        started();
        await new Promise<void>((resolve) => options.abortSignal?.addEventListener('abort', () => resolve(), { once: true }));
        return { persona: 'interactive', status: 'blocked', content: 'cancelled', timestamp: new Date() };
      },
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const flush = vi.spyOn(StreamDisplay.prototype, 'flush').mockImplementation(() => {});
    try {
      const call = callAIWithRetry('prompt', 'system', ['Read'], '/repo', ctx);
      await callStarted;
      process.emit('SIGINT');

      expect((await call).result?.success).toBe(false);
      expect(exit).not.toHaveBeenCalled();
      expect(flush).toHaveBeenCalledOnce();
    } finally {
      exit.mockRestore();
      flush.mockRestore();
    }
  });

  it('forces exit within a bounded time when both the provider and MCP cleanup are pending', async () => {
    vi.useFakeTimers();
    let started!: () => void;
    let finishCall!: () => void;
    let finishCleanup!: () => void;
    const callStarted = new Promise<void>((resolve) => { started = resolve; });
    const callCompletion = new Promise<void>((resolve) => { finishCall = resolve; });
    const cleanupCompletion = new Promise<void>((resolve) => { finishCleanup = resolve; });
    const ctx = createContext([], async () => {
      started();
      await callCompletion;
      return { persona: 'interactive', status: 'done', content: 'answer', timestamp: new Date() };
    });
    ctx.mcpServers = { takt: { type: 'stdio', command: 'takt-mcp' } };
    const prepared = { dispose: vi.fn(() => cleanupCompletion) };
    mockCreateMcpAdapter.mockReturnValue({ validate: vi.fn(), prepare: vi.fn().mockResolvedValue(prepared) });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const flush = vi.spyOn(StreamDisplay.prototype, 'flush').mockImplementation(() => {});
    const call = callAIWithRetry('prompt', 'system', ['Read'], '/repo', ctx);
    try {
      await callStarted;
      process.emit('SIGINT');
      expect(exit).not.toHaveBeenCalled();
      process.emit('SIGINT');
      await vi.advanceTimersByTimeAsync(1_000);

      expect(prepared.dispose).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledWith(EXIT_SIGINT);
      expect(flush).toHaveBeenCalledOnce();
    } finally {
      finishCleanup();
      finishCall();
      await call;
      exit.mockRestore();
      flush.mockRestore();
      vi.useRealTimers();
    }
  });

  it('should dispose MCP resources before a forced SIGINT exit', async () => {
    const events: string[] = [];
    let markCallStarted!: () => void;
    let releaseCall!: () => void;
    const callStarted = new Promise<void>((resolve) => {
      markCallStarted = resolve;
    });
    const callCompletion = new Promise<void>((resolve) => {
      releaseCall = resolve;
    });
    const ctx = createContext([], async () => {
      markCallStarted();
      await callCompletion;
      return {
        persona: 'interactive',
        status: 'done',
        content: 'answer',
        timestamp: new Date(),
      };
    });
    ctx.mcpServers = { takt: { type: 'stdio', command: 'takt-mcp' } };
    const prepared = {
      dispose: vi.fn(async () => {
        events.push('dispose');
      }),
    };
    mockCreateMcpAdapter.mockReturnValue({
      validate: vi.fn(),
      prepare: vi.fn().mockResolvedValue(prepared),
      classifyFailure: vi.fn(),
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
      events.push(`exit:${code}`);
      return undefined as never;
    });

    try {
      const call = callAIWithRetry(
        'prompt',
        'system',
        ['Read'],
        '/repo',
        ctx,
        { outputMode: 'terminal' },
      );
      await callStarted;
      process.emit('SIGINT');
      expect(exit).not.toHaveBeenCalled();
      process.emit('SIGINT');
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(EXIT_SIGINT));
      releaseCall();

      const result = await call;
      expect(result.result?.success).toBe(true);
      expect(prepared.dispose).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledWith(EXIT_SIGINT);
      expect(events).toEqual(['dispose', `exit:${EXIT_SIGINT}`]);
    } finally {
      releaseCall();
      exit.mockRestore();
    }
  });

  it('should carry the assistant plan read-only MCP server into the provider call', async () => {
    const prepared = { dispose: vi.fn(async () => {}) };
    const adapter = {
      validate: vi.fn(),
      prepare: vi.fn().mockResolvedValue(prepared),
      classifyFailure: vi.fn(),
    };
    mockCreateMcpAdapter.mockReturnValue(adapter);
    const baseContext = createContext();
    const { ctx, strategy } = createAssistantConversationPlan('/repo', {
      assistantMode: 'assistant',
      formalSpec: false,
      formalSpecComments: true,
      modelCheckTimeoutSeconds: 300,
      resolvedSessionContext: baseContext,
    });

    await callAIWithRetry(
      'inspect the selected task',
      strategy.systemPrompt,
      strategy.allowedTools,
      '/repo',
      ctx,
      { outputMode: 'silent' },
    );

    expect(ctx.mcpServers).toEqual({
      takt: expect.objectContaining({
        type: 'stdio',
        args: [expect.any(String), '--tool-set', 'read-only', '--include-reference-markers'],
      }),
    });
    expect(adapter.validate).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true,
      servers: ctx.mcpServers,
      serverNames: ['takt'],
    }));
    expect(adapter.prepare).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true,
      servers: ctx.mcpServers,
      serverNames: ['takt'],
    }), expect.objectContaining({ cwd: '/repo', abortSignal: expect.any(AbortSignal) }));
    const providerAgent = (ctx.provider.setup as ReturnType<typeof vi.fn>).mock.results[0]?.value as {
      call: ReturnType<typeof vi.fn>;
    };
    const providerOptions = providerAgent.call.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(providerOptions.mcpServers).toEqual(ctx.mcpServers);
    expect(providerOptions.preparedMcp).toEqual(prepared);
    expect(prepared.dispose).toHaveBeenCalledOnce();
  });

  it.each([
    ['tool_result', true], ['tool_result', false], ['tool_output', true], ['tool_output', false],
  ] as const)(
    'tracks the original run reference for MCP %s with matching ID %s',
    async (eventType, matches) => {
      const credential = 'payments';
      const runSlug = 'payments-run';
      const prepared = { dispose: vi.fn(async () => {}) };
      mockCreateMcpAdapter.mockReturnValue({
        validate: vi.fn(),
        prepare: vi.fn().mockResolvedValue(prepared),
        classifyFailure: vi.fn(),
      });
      const ctx = createContext();
      const server = { type: 'stdio' as const, command: 'takt-mcp' };
      recordMcpExecutionCredentials(server, {}, [credential]);
      ctx.mcpServers = { takt: server };
      const marker = formatTaskStateReferenceMarker(runSlug);
      const resultId = matches ? 'tool-1' : 'unmatched-tool';
      const event: StreamEvent = eventType === 'tool_result'
        ? {
          type: 'tool_result',
          data: { id: resultId, content: marker, isError: false },
        }
        : {
          type: 'tool_output',
          data: { id: resultId, tool: 'takt_get_run', output: marker },
        };
      vi.spyOn(ctx.provider, 'setup').mockReturnValue({
        call: async (_prompt, options) => {
          options.onStream?.({
            type: 'tool_use',
            data: { id: 'tool-1', tool: 'takt_get_run', input: { runSlug } },
          });
          options.onStream?.(event);
          return {
            persona: 'interactive',
            status: 'done',
            content: 'answer',
            timestamp: new Date(),
          };
        },
      });

      const onStream = vi.fn();
      const { result } = await callAIWithRetry(
        'inspect the selected task',
        'system',
        ['Read'],
        '/repo',
        ctx,
        { outputMode: 'silent', onStream },
      );

      expect(result?.success).toBe(true);
      expect(result?.referenceRunSlug === (matches ? runSlug : undefined)).toBe(true);
      expect(onStream.mock.calls).toHaveLength(2);
      expect(JSON.stringify(onStream.mock.calls).includes(credential)).toBe(false);
      expect(prepared.dispose).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { idless: true, expected: undefined },
    { idless: false, expected: 'run-b' },
  ])('matches parallel tool outputs only when their IDs are unambiguous: $idless', async ({ idless, expected }) => {
    const ctx = createContext();
    vi.spyOn(ctx.provider, 'setup').mockReturnValue({
      call: async (_prompt, options) => {
        for (const id of ['a', 'b']) {
          options.onStream?.({ type: 'tool_use', data: {
            id, tool: 'takt_get_run', input: { runSlug: `run-${id}` },
          } });
        }
        for (const id of ['a', 'b']) {
          options.onStream?.({ type: 'tool_output', data: {
            ...(idless ? {} : { id }), tool: 'takt_get_run', output: formatTaskStateReferenceMarker(`run-${id}`),
          } });
        }
        return { persona: 'interactive', status: 'done', content: 'answer', timestamp: new Date() };
      },
    });

    const { result } = await callAIWithRetry('prompt', 'system', ['Read'], '/repo', ctx, {
      outputMode: 'silent', onStream: vi.fn(),
    });

    expect(result?.referenceRunSlug).toBe(expected);
  });

  it('accepts an ID-less tool output when only one run is pending', async () => {
    const ctx = createContext();
    vi.spyOn(ctx.provider, 'setup').mockReturnValue({
      call: async (_prompt, options) => {
        options.onStream?.({ type: 'tool_use', data: {
          id: 'only-call', tool: 'takt_get_run', input: { runSlug: 'only-run' },
        } });
        options.onStream?.({ type: 'tool_output', data: {
          tool: 'takt_get_run', output: formatTaskStateReferenceMarker('only-run'),
        } });
        return { persona: 'interactive', status: 'done', content: 'answer', timestamp: new Date() };
      },
    });

    const { result } = await callAIWithRetry('prompt', 'system', ['Read'], '/repo', ctx, {
      outputMode: 'silent', onStream: vi.fn(),
    });

    expect(result?.referenceRunSlug).toBe('only-run');
  });

  it('should not derive a run reference from displayed text or the final response', async () => {
    const marker = formatTaskStateReferenceMarker('displayed-text-is-not-authoritative');
    const ctx = createContext();
    vi.spyOn(ctx.provider, 'setup').mockReturnValue({
      call: async (_prompt, options) => {
        options.onStream?.({ type: 'text', data: { text: marker } });
        options.onStream?.({
          type: 'result',
          data: { result: marker, success: true, sessionId: '' },
        });
        return {
          persona: 'interactive',
          status: 'done',
          content: marker,
          timestamp: new Date(),
        };
      },
    });

    const { result } = await callAIWithRetry(
      'prompt',
      'system',
      ['Read'],
      '/repo',
      ctx,
      { outputMode: 'silent' },
    );

    expect(result).toMatchObject({ success: true, content: marker });
    expect(result).not.toHaveProperty('referenceRunSlug');
  });

  it('should ignore failed or mismatched task-state tool results', async () => {
    const marker = formatTaskStateReferenceMarker('must-not-be-selected');
    const ctx = createContext();
    vi.spyOn(ctx.provider, 'setup').mockReturnValue({
      call: async (_prompt, options) => {
        options.onStream?.({
          type: 'tool_use',
          data: { id: 'tool-1', tool: 'takt_get_run', input: { runSlug: 'must-not-be-selected' } },
        });
        options.onStream?.({
          type: 'tool_result',
          data: { id: 'different-tool', content: marker, isError: false },
        });
        options.onStream?.({
          type: 'tool_result',
          data: { id: 'tool-1', content: marker, isError: true },
        });
        return {
          persona: 'interactive',
          status: 'done',
          content: 'answer',
          timestamp: new Date(),
        };
      },
    });

    const { result } = await callAIWithRetry(
      'prompt',
      'system',
      ['Read'],
      '/repo',
      ctx,
      { outputMode: 'silent' },
    );

    expect(result).toMatchObject({ success: true, content: 'answer' });
    expect(result).not.toHaveProperty('referenceRunSlug');
  });

  it.each(['pi', 'deepseek-harness'] as const)(
    'should keep an unsupported %s conversation usable without assigning MCP',
    async (providerType) => {
      const ctx = createContext();
      ctx.providerType = providerType;
      const { ctx: plannedContext, strategy } = createAssistantConversationPlan('/repo', {
        assistantMode: 'assistant',
        formalSpec: false,
        formalSpecComments: true,
        modelCheckTimeoutSeconds: 300,
        resolvedSessionContext: ctx,
      });

      const { result } = await callAIWithRetry(
        'prompt',
        'system',
        ['Read'],
        '/repo',
        plannedContext,
        { outputMode: 'silent' },
      );

      expect(result?.success).toBe(true);
      expect(strategy.mcpUnavailableNotice).toEqual(expect.stringContaining('MCP'));
      expect(plannedContext.mcpServers).toBeUndefined();
      expect(plannedContext.taskStateMcpServers).toBeUndefined();
      expect(mockInfo).not.toHaveBeenCalled();
    },
  );
});
