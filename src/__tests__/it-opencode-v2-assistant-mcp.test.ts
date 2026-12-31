vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
vi.mock('../infra/managed-providers/preflight.js', () => ({ checkManagedProviders: vi.fn(async () => undefined) }));
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { callAIWithRetry } from '../features/interactive/aiCaller.js';
import { createAssistantConversationPlan } from '../features/interactive/conversationPlan.js';
import { OpenCodeProvider } from '../infra/providers/opencode.js';
import { runAgent } from '../agents/runner.js';
import { phase1SessionRetryPolicy, runPhase1WithEmptyRecovery } from '../core/workflow/engine/phase1-empty-recovery.js';
import { compactSessionBeforePhase1 } from '../core/workflow/engine/session-compaction.js';
import { resetSharedServerPool } from '../infra/opencode/server-pool.js';
import { createV2Transport } from '../infra/opencode/v2-transport.js';
import type { OpenCodeRuntime } from '../infra/opencode/runtime.js';
import { SessionDiscardedBeforeDispatch } from '../shared/types/session-dispatch.js';
import { deferred } from './helpers/opencode-client-test-helpers.js';

const { api, startServer } = vi.hoisted(() => ({
  api: {
    session: { create: vi.fn(), get: vi.fn(), update: vi.fn(), switchAgent: vi.fn(), switchModel: vi.fn(), prompt: vi.fn(), interrupt: vi.fn(), wait: vi.fn(), compact: vi.fn() },
    agent: { list: vi.fn() }, model: { default: vi.fn() },
    plugin: { list: vi.fn() }, event: { subscribe: vi.fn() }, message: { list: vi.fn() }, permission: { reply: vi.fn() },
    rpc: { call: vi.fn() }, mcp: { list: vi.fn() },
  },
  startServer: vi.fn(),
}));

vi.mock('@opencode/client', () => ({ OpenCode: { make: () => api } }));
vi.mock('node:net', () => ({ createServer: () => ({
  unref: vi.fn(), on: vi.fn(), listen: (_port: number, _host: string, ready: () => void) => ready(),
  address: () => ({ port: 62000 }), close: (done: (error?: Error) => void) => done(),
}) }));
vi.mock('../infra/opencode/server-process.js', () => ({ startOpenCodeServer: startServer }));
vi.mock('../infra/opencode/runtime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../infra/opencode/runtime.js')>();
  return { ...actual, resolveOpenCodeRuntime: async (): Promise<OpenCodeRuntime> => ({
    ...actual.openCodeRuntimeSelection(), version: 'opencode v2.0.18',
  }) };
});

const TAKT_READ_TOOLS = ['takt_takt_get_goal', 'takt_takt_get_goal_proposal', 'takt_takt_get_run', 'takt_takt_list_goal_proposals', 'takt_takt_list_goals', 'takt_takt_list_tasks'];

describe('assistant MCP servers through the default OpenCode v2 transport', () => {
  let projectCwd: string | undefined;

  beforeEach(() => {
    resetSharedServerPool();
    vi.clearAllMocks();
    startServer.mockImplementation(async (options: { mcpServerNames?: readonly string[] }) => ({
      client: await createV2Transport('http://localhost', 'password', options.mcpServerNames),
      close: vi.fn(async () => {}),
      onError: () => () => {},
    }));
    api.plugin.list.mockResolvedValue({ data: [{ id: 'takt.session', state: { status: 'active' } }] });
    api.session.create.mockResolvedValue({ id: 'v2-assistant-session' });
    api.session.get.mockImplementation(async () => ({ id: 'v2-assistant-session', location: { directory: projectCwd }, metadata: {} }));
    api.session.update.mockResolvedValue(undefined);
    api.session.switchAgent.mockResolvedValue(undefined);
    api.session.switchModel.mockResolvedValue(undefined);
    api.permission.reply.mockResolvedValue(undefined);
    api.mcp.list.mockResolvedValue({ data: [] });
  });

  afterEach(() => {
    resetSharedServerPool();
    if (projectCwd !== undefined) {
      rmSync(projectCwd, { recursive: true, force: true });
      projectCwd = undefined;
    }
  });

  it.each([
    { compact: false, discard: true },
    { compact: false, discard: false },
    { compact: true, discard: true },
    { compact: true, discard: false },
  ])('rechecks an OpenCode v2 session at dispatch (compact=$compact, discard=$discard)', async ({ compact, discard }) => {
    const directory = mkdtempSync(join(process.env.TAKT_CONFIG_DIR!, 'opencode-v2-dispatch-'));
    projectCwd = directory;
    const preparing = deferred();
    const prepared = deferred();
    let discarded = false;
    let promptSent = deferred();
    let promptedSession: string;
    api.session.switchModel.mockImplementationOnce(async () => {
      preparing.resolve();
      await prepared.promise;
    });
    api.session.compact.mockResolvedValue(undefined);
    api.message.list.mockResolvedValue({
      data: [{ type: 'compaction', id: 'summary', status: 'completed', time: { created: 1 } }],
      cursor: { next: null },
    }).mockResolvedValueOnce({ data: [], cursor: { next: null } });
    api.session.prompt.mockImplementation(async ({ sessionID }: { sessionID: string }) => {
      promptedSession = sessionID;
      promptSent.resolve();
    });
    api.event.subscribe.mockImplementation(({ signal }: { signal: AbortSignal }) => {
      promptSent = deferred();
      const ready = promptSent;
      const stopped = deferred();
      signal.addEventListener('abort', () => stopped.resolve(), { once: true });
      return (async function* () {
        yield { type: 'server.connected' };
        await Promise.race([ready.promise, stopped.promise]);
        if (signal.aborted) return;
        yield { type: 'session.text.ended', data: {
          sessionID: promptedSession, assistantMessageID: 'reply', ordinal: 0, text: 'repaired',
        } };
        yield { type: 'session.execution.succeeded', data: { sessionID: promptedSession } };
      })();
    });
    const onDispatch = vi.fn();
    const validateSessionForDispatch = (id: string | undefined) => {
      if (discarded && id === 'old') throw new SessionDiscardedBeforeDispatch(id);
    };
    const resultPromise = (async () => {
      if (compact) {
        await compactSessionBeforePhase1({
          name: 'review', personaDisplayName: 'review', session: 'compact', instruction: 'Repair the consumer.',
        }, {
          cwd: directory, resolvedProvider: 'opencode', resolvedModel: 'opencode/big-pickle',
          sessionId: 'old', validateSessionForDispatch,
        });
      }
      return runPhase1WithEmptyRecovery({
        instruction: 'Original review. Repair the consumer.',
        initialSessionId: 'old',
        resolveSessionId: (id) => discarded && id === 'old' ? undefined : id,
        discardSession: () => {},
        execute: (attempt, observe) => runAgent(undefined, attempt.instruction, {
          cwd: directory, provider: 'opencode', model: 'opencode/big-pickle', executionPhase: 1,
          allowedTools: [],
          sessionId: attempt.sessionId, validateSessionForDispatch: attempt.validateSessionForDispatch,
          onDispatch, onStream: observe,
        }, attempt.recoveryContext),
      });
    })();
    await Promise.race([
      preparing.promise,
      resultPromise.then((result) => {
        throw new Error(`OpenCode finished before model preparation: ${result.response.error ?? result.response.status}`);
      }),
    ]);
    discarded = discard;
    prepared.resolve();
    const result = await resultPromise;

    const expectedSession = discard ? 'v2-assistant-session' : 'old';
    expect(result.response).toMatchObject({ status: 'done', content: 'repaired', sessionId: expectedSession });
    expect(result.finalAttempt.sequence).toBe(discard && !compact ? 2 : 1);
    expect(api.session.prompt).toHaveBeenCalledOnce();
    expect(api.session.compact.mock.calls).toEqual(compact && !discard
      ? [[{ sessionID: 'old' }, { signal: expect.any(AbortSignal) }]]
      : []);
    expect(api.session.prompt.mock.calls[0]![0]).toEqual({
      sessionID: expectedSession,
      text: expect.stringContaining('Original review. Repair the consumer.'),
    });
    expect(api.session.prompt.mock.calls[0]![0].text.includes('The previous session was discarded.')).toBe(discard);
    expect(api.session.interrupt).not.toHaveBeenCalled();
    expect(onDispatch).toHaveBeenCalledOnce();
  });

  it.each([
    { source: 'stream', discard: true },
    { source: 'stream', discard: false },
    { source: 'prompt', discard: true },
    { source: 'prompt', discard: false },
  ] as const)('keeps the sent 429 when the next OpenCode attempt is discarded ($source, discard=$discard)', async ({ source, discard }) => {
    const directory = mkdtempSync(join(process.env.TAKT_CONFIG_DIR!, 'opencode-v2-rate-limit-'));
    projectCwd = directory;
    const diagnostic = 'HTTP 429: synthetic OpenCode rate limit; resets 18:30 UTC';
    const rejected = { name: 'RateLimitError', data: { statusCode: 429, message: diagnostic } };
    const order: string[] = [];
    let discarded = false;
    let firstPrompt = deferred<string>();
    api.message.list.mockResolvedValue({ data: [], cursor: { next: null } });
    api.session.interrupt.mockImplementation(async () => { order.push('interrupt'); });
    api.session.wait.mockImplementation(async () => { order.push('idle'); });
    api.session.prompt.mockImplementation(async ({ sessionID }: { sessionID: string }) => {
      order.push(`send:${sessionID}`);
      firstPrompt.resolve(sessionID);
      if (source === 'prompt' && api.session.prompt.mock.calls.length === 1) {
        order.push('429');
        throw Object.assign(new Error(diagnostic), rejected.data);
      }
    });
    api.event.subscribe.mockImplementation(({ signal }: { signal: AbortSignal }) => {
      firstPrompt = deferred<string>();
      const sent = firstPrompt;
      const stopped = deferred();
      signal.addEventListener('abort', () => stopped.resolve(), { once: true });
      return (async function* () {
        yield { type: 'server.connected' };
        const sessionID = await Promise.race([sent.promise, stopped.promise]);
        if (signal.aborted || sessionID === undefined) return;
        if (api.session.prompt.mock.calls.length === 1) {
          if (source === 'prompt') {
            await stopped.promise;
            return;
          }
          order.push('429');
          yield { type: 'session.execution.failed', data: { sessionID, error: rejected } };
          return;
        }
        yield { type: 'session.text.ended', data: {
          sessionID, assistantMessageID: 'reply', ordinal: 0, text: 'retry succeeded',
        } };
        yield { type: 'session.execution.succeeded', data: { sessionID } };
      })();
    });
    const onStream = vi.fn();
    const started = vi.fn();
    const result = await runPhase1WithEmptyRecovery({
      instruction: 'Review the shared session.',
      initialSessionId: 'old',
      resolveSessionId: (id) => discarded && id === 'old' ? undefined : id,
      discardSession: () => {},
      execute: (attempt, observe) => {
        started(attempt.sequence);
        let providerAttempt = 0;
        return runAgent(undefined, attempt.instruction, {
          cwd: directory, provider: 'opencode', model: 'opencode/big-pickle', executionPhase: 1,
          allowedTools: [], sessionId: attempt.sessionId, validateSessionForDispatch: attempt.validateSessionForDispatch,
          sessionRetryPolicy: phase1SessionRetryPolicy(attempt),
          onActivity: (event) => {
            if (event?.kind !== 'attempt_started' || ++providerAttempt !== 2) return;
            order.push('retry');
            discarded = discard;
            if (discarded) order.push('discard:old');
          },
          onStream: (event) => { observe(event); onStream(event); },
        }, attempt.recoveryContext);
      },
    });

    expect(order.slice(0, 5)).toEqual(['send:old', '429', 'interrupt', 'idle', 'retry']);
    expect(result.response).toMatchObject(discard ? {
      status: 'rate_limited', errorKind: 'rate_limit', error: diagnostic,
      rateLimitInfo: { provider: 'opencode', source: 'sdk_error', detectedAt: expect.any(Date), resetAtRaw: '18:30 UTC' },
    } : { status: 'done', content: 'retry succeeded', sessionId: 'old', retryCount: 1 });
    expect(started.mock.calls).toEqual([[1]]);
    expect(api.session.prompt.mock.calls.map(([request]) => request.sessionID))
      .toEqual(discard ? ['old'] : ['old', 'old']);
    expect(onStream.mock.calls.filter(([event]) => event.type === 'result')).toEqual([[
      expect.objectContaining({ data: {
        sessionId: 'old', success: !discard,
        result: discard ? diagnostic : 'retry succeeded',
        error: discard ? diagnostic : undefined,
      } }),
    ]]);
  });

  it.each([
    { serverName: 'backlog', similarServerTool: undefined },
    { serverName: 'backlog__main', similarServerTool: 'backlog_get_issue' },
    { serverName: 'queue_', similarServerTool: 'backlog_get_issue' },
  ])(
    'lets a conversation reach the reply when the assigned server $serverName registers its tools, enabling only that server\'s tools',
    async ({ serverName, similarServerTool }) => {
      projectCwd = mkdtempSync(join(process.env.TAKT_CONFIG_DIR!, 'assistant-opencode-v2-'));
      mkdirSync(join(projectCwd, '.takt'));
      writeFileSync(join(projectCwd, '.takt', 'runtime.yaml'), stringify({ version: 1, mcp: {
        servers: { backlog: { type: 'stdio', command: 'backlog-fixture' }, [serverName]: { type: 'stdio', command: 'named-fixture' } },
        targets: { personas: { assistant: { servers: [serverName] } } },
      } }));
      const assignedTools = [`${serverName}_get_issue`, `${serverName}_add_issue`];
      const unassignedTools = [...(similarServerTool === undefined ? [] : [similarServerTool]), 'takt_takt_enqueue_goal_task'];
      const registry = [
        ...assignedTools.map((id) => ({ id, namespace: serverName })),
        ...(similarServerTool === undefined ? [] : [{ id: similarServerTool, namespace: 'backlog' }]),
        ...TAKT_READ_TOOLS.map((id) => ({ id, namespace: 'takt' })),
        { id: 'takt_takt_enqueue_goal_task', namespace: 'takt' },
      ];
      api.rpc.call.mockResolvedValueOnce({ output: [] }).mockResolvedValue({ output: registry });
      const promptSent = deferred();
      api.session.prompt.mockImplementation(async () => { promptSent.resolve(); });
      const asked = [...assignedTools, ...unassignedTools];
      api.event.subscribe.mockImplementation(() => (async function* () {
        yield { type: 'server.connected' };
        await promptSent.promise;
        for (const [index, action] of asked.entries()) {
          yield { type: 'permission.asked', data: { id: `permission-${index}`, sessionID: 'v2-assistant-session', action, resources: ['*'] } };
        }
        yield { type: 'session.text.ended', data: { sessionID: 'v2-assistant-session', assistantMessageID: 'message-1', ordinal: 0, text: 'assistant reply' } };
        yield { type: 'session.execution.succeeded', data: { sessionID: 'v2-assistant-session' } };
      })());
      const plan = createAssistantConversationPlan(projectCwd, {
        assistantMode: 'assistant', formalSpec: false, formalSpecComments: true, modelCheckTimeoutSeconds: 300,
        resolvedSessionContext: {
          provider: new OpenCodeProvider(), providerType: 'opencode', model: 'opencode/big-pickle',
          lang: 'en', personaName: 'interactive', sessionId: undefined,
        },
      });

      const outcome = await callAIWithRetry('read and register issues', plan.strategy.systemPrompt, plan.strategy.allowedTools,
        projectCwd, plan.ctx, { outputMode: 'silent', persistSession: false });

      expect(outcome.error).toBeUndefined();
      expect(outcome.result?.success).toBe(true);
      expect(api.rpc.call.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(api.session.prompt).toHaveBeenCalledOnce();
      const update = api.session.update.mock.calls[0]![0] as {
        permissions: Array<{ action: string; effect: string }>;
        metadata: { takt: { tools: Record<string, boolean> } };
      };
      const allowed = update.permissions.filter((rule) => rule.effect === 'allow').map((rule) => rule.action);
      expect(allowed).toEqual(expect.arrayContaining([...assignedTools, ...TAKT_READ_TOOLS]));
      for (const tool of unassignedTools) expect(allowed).not.toContain(tool);
      expect(allowed.filter((action) => action.includes('*'))).toEqual([]);
      const enabledTools = Object.entries(update.metadata.takt.tools).filter(([, enabled]) => enabled).map(([tool]) => tool);
      expect(enabledTools).toEqual(expect.arrayContaining([...assignedTools, ...TAKT_READ_TOOLS]));
      expect(enabledTools.filter((tool) => tool.includes('*'))).toEqual([]);
      for (const tool of unassignedTools) expect(enabledTools).not.toContain(tool);
      expect(api.permission.reply.mock.calls.map(([request]) => (request as { decision: string }).decision))
        .toEqual(['once', 'once', ...unassignedTools.map(() => 'reject')]);
    },
  );
});
