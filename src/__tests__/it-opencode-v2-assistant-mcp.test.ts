vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
vi.mock('../infra/managed-providers/preflight.js', () => ({ checkManagedProviders: vi.fn(async () => undefined) }));
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { callAIWithRetry } from '../features/interactive/aiCaller.js';
import { createAssistantConversationPlan } from '../features/interactive/conversationPlan.js';
import { OpenCodeProvider } from '../infra/providers/opencode.js';
import { resetSharedServerPool } from '../infra/opencode/server-pool.js';
import { createV2Transport } from '../infra/opencode/v2-transport.js';
import type { OpenCodeRuntime } from '../infra/opencode/runtime.js';
import { DebugLogger } from '../shared/utils/debug.js';
import { loadRuntimeProviderFileAt } from '../infra/config/runtime-provider/loader.js';
import { resolveMcpAssignment } from '../infra/config/runtime-provider/mcp-assignment.js';
import { createOpenCodeMcpAdapter } from '../infra/providers/mcp/opencode.js';
import { deferred } from './helpers/opencode-client-test-helpers.js';

const { api, startServer } = vi.hoisted(() => ({
  api: {
    session: { create: vi.fn(), remove: vi.fn(), get: vi.fn(), update: vi.fn(), switchAgent: vi.fn(), switchModel: vi.fn(), prompt: vi.fn(), interrupt: vi.fn(), wait: vi.fn(), compact: vi.fn() },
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
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetSharedServerPool();
    if (projectCwd !== undefined) {
      rmSync(projectCwd, { recursive: true, force: true });
      projectCwd = undefined;
    }
  });

  it('resolves the default model and resumes a direct MCP session with an unapproved file-backed server assigned', async () => {
    projectCwd = mkdtempSync(join(process.env.TAKT_CONFIG_DIR!, 'assistant-opencode-v2-'));
    const configDirectory = join(projectCwd, '.takt');
    const runtimePath = join(configDirectory, 'runtime.yaml');
    mkdirSync(configDirectory);
    vi.stubEnv('OPENCODE_CONFIG_DIR', configDirectory);
    vi.stubEnv('DIRECT_TOKEN', 'synthetic-direct-token');
    writeFileSync(join(configDirectory, 'credentials.yaml'), stringify({ mcp: { servers: {
      protected: { FILE_TOKEN: 'synthetic-file-token' },
    } } }), { mode: 0o600 });
    writeFileSync(runtimePath, stringify({ version: 1, mcp: {
      servers: {
        direct: { type: 'http', url: 'http://127.0.0.1/direct', headers: { Authorization: 'Bearer ${env:DIRECT_TOKEN}' } },
        protected: { type: 'http', url: 'http://127.0.0.1/protected', headers: { Authorization: 'Bearer ${env:FILE_TOKEN}' } },
      },
      defaults: { servers: ['direct', 'protected'] },
    } }));
    const section = loadRuntimeProviderFileAt(runtimePath)?.mcp;
    if (section === undefined) throw new Error('Missing test MCP assignment');
    const assignment = resolveMcpAssignment(section, {
      persona: 'manager', tags: [], stepQualifiedName: 'default/run', isWorkflowCallNode: false, isInternalAgent: false,
    }, projectCwd);
    const preparedMcp = await createOpenCodeMcpAdapter().prepare(assignment, { cwd: projectCwd, sourcePath: runtimePath });
    expect(Object.keys(preparedMcp.serverConfig ?? {})).toEqual(['direct']);
    api.agent.list.mockResolvedValue({ data: [{ id: 'takt-review' }] });
    api.model.default.mockResolvedValue({ data: { providerID: 'opencode', id: 'big-pickle' } });
    api.mcp.list.mockResolvedValue({ data: [{ name: 'direct', status: { status: 'connected' } }] });
    api.rpc.call.mockResolvedValue({ output: [{ id: 'direct_echo', namespace: 'direct' }] });
    const agent = new OpenCodeProvider().setup({ name: 'manager' });
    const sessionId = 'v2-assistant-session';
    for (const entry of [{ allowDefaultModel: true }, { model: 'opencode/big-pickle', sessionId }]) {
      const promptSent = deferred();
      api.session.prompt.mockImplementation(async () => { promptSent.resolve(); });
      api.event.subscribe.mockImplementation(() => (async function* () {
        yield { type: 'server.connected' };
        await promptSent.promise;
        yield { type: 'session.text.ended', data: { sessionID: sessionId, assistantMessageID: 'message-1', ordinal: 0, text: 'direct reply' } };
        yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
      })());
      const result = await agent.call('read direct', {
        cwd: projectCwd, permissionMode: 'readonly', strictToolAllowlist: ['Read', 'mcp__direct__echo'], preparedMcp, ...entry,
      });
      expect(result).toMatchObject({ status: 'done', sessionId });
    }
    expect(api.model.default).toHaveBeenCalledOnce();
    expect(api.session.create).toHaveBeenCalledOnce();
    expect(api.session.prompt).toHaveBeenCalledTimes(2);
    expect(startServer).toHaveBeenCalledTimes(2);
    for (const [options] of startServer.mock.calls) {
      expect(options.mcpServerNames).toEqual(['direct']);
      expect(options.protectedMcp).toBeUndefined();
    }
  });

  it('returns the connection state for an individually allowed tool using its original server name', async () => {
    projectCwd = mkdtempSync(join(process.env.TAKT_CONFIG_DIR!, 'assistant-opencode-v2-'));
    api.rpc.call.mockResolvedValue({ output: [] });
    api.mcp.list.mockResolvedValue({ data: [{ name: 'probe.example', status: { status: 'needs_auth' } }] });
    api.event.subscribe.mockImplementation(({ signal }: { signal: AbortSignal }) => (async function* () {
      yield { type: 'server.connected' };
      if (!signal.aborted) {
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      }
    })());

    const result = await new OpenCodeProvider().setup({ name: 'manager' }).call('read probe', {
      cwd: projectCwd, model: 'opencode/big-pickle', permissionMode: 'readonly',
      strictToolAllowlist: ['Read', 'mcp__probe.example__echo'],
    });

    expect(result).toMatchObject({ status: 'error', error: expect.stringContaining('MCP server probe.example is needs_auth') });
    expect(api.session.prompt).not.toHaveBeenCalled();
    expect(api.session.interrupt).not.toHaveBeenCalled();
  });

  it('sends the prompt with only the individually allowed tool when a similarly named server needs auth', async () => {
    projectCwd = mkdtempSync(join(process.env.TAKT_CONFIG_DIR!, 'assistant-opencode-v2-'));
    api.mcp.list.mockResolvedValue({ data: [
      { name: 'probe', status: { status: 'needs_auth' } },
      { name: 'probe_extra', status: { status: 'connected' } },
    ] });
    api.rpc.call.mockResolvedValue({ output: [
      { id: 'probe_extra_echo', namespace: 'probe_extra' },
      { id: 'probe_extra_write', namespace: 'probe_extra' },
    ] });
    const promptSent = deferred();
    api.session.prompt.mockImplementation(async () => { promptSent.resolve(); });
    api.event.subscribe.mockImplementation(() => (async function* () {
      yield { type: 'server.connected' };
      await promptSent.promise;
      yield { type: 'session.text.ended', data: { sessionID: 'v2-assistant-session', assistantMessageID: 'message-1', ordinal: 0, text: 'probe reply' } };
      yield { type: 'session.execution.succeeded', data: { sessionID: 'v2-assistant-session' } };
    })());

    const result = await new OpenCodeProvider().setup({ name: 'manager' }).call('read probe', {
      cwd: projectCwd, model: 'opencode/big-pickle', permissionMode: 'readonly',
      strictToolAllowlist: ['Read', 'mcp__probe_extra__echo'],
    });

    expect(result.status).toBe('done');
    expect(api.session.prompt).toHaveBeenCalledOnce();
    const update = api.session.update.mock.calls[0]![0] as { permissions: Array<{ action: string; effect: string }> };
    const actions = update.permissions.filter(({ effect }) => effect === 'allow').map(({ action }) => action);
    expect(actions.filter((action) => action.startsWith('probe'))).toEqual(['probe_extra_echo']);
  });

  it('reports failed deletion without exposing the session ID or SDK error after canceling protection activation', async () => {
    projectCwd = mkdtempSync(join(process.env.TAKT_CONFIG_DIR!, 'assistant-opencode-v2-'));
    const controller = new AbortController();
    const waitingForActivation = deferred();
    const onInitializationError = vi.fn();
    const writeLog = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
    const sessionId = 'v2-cancelled-session-fixture';
    const secret = 'synthetic-cleanup-secret';
    const deletionFailure = 'Failed to remove the cancelled OpenCode session';
    api.session.create.mockResolvedValueOnce({ id: sessionId });
    startServer.mockImplementationOnce(async () => ({
      client: await createV2Transport('http://localhost', 'fixture-password', [], onInitializationError),
      close: vi.fn(async () => {}),
      onError: () => () => {},
    }));
    api.plugin.list.mockImplementationOnce((_input, { signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      waitingForActivation.resolve();
    }));
    api.session.remove.mockRejectedValueOnce(new Error(`Server rejected deletion with ${secret}`));

    const outcome = new OpenCodeProvider().setup({ name: 'manager' }).call('read probe', {
      cwd: projectCwd, model: 'opencode/big-pickle', allowedTools: ['Read'], abortSignal: controller.signal,
    });
    await waitingForActivation.promise;
    controller.abort();

    const result = await outcome;
    expect(result).toMatchObject({
      status: 'error', failureCategory: 'external_abort',
      content: deletionFailure, error: deletionFailure,
    });
    expect(result.sessionId).toBeUndefined();
    const completionLogs = writeLog.mock.calls.filter(([, component, message]) => (
      component === 'opencode-sdk' && message === 'Stream completed'
    ));
    expect(completionLogs).toEqual([[
      'DEBUG', 'opencode-sdk', 'Stream completed', expect.objectContaining({ reason: 'abort', detail: deletionFailure }),
    ]]);
    const resultAndLogs = JSON.stringify({ result, completionLogs });
    expect(resultAndLogs).not.toContain(sessionId);
    expect(resultAndLogs).not.toContain(secret);
    expect(api.session.remove).toHaveBeenCalledExactlyOnceWith({ sessionID: sessionId }, { signal: expect.any(AbortSignal) });
    expect(api.session.prompt).not.toHaveBeenCalled();
    expect(onInitializationError).not.toHaveBeenCalled();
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
