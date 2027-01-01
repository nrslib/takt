vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
vi.mock('../infra/managed-providers/preflight.js', () => ({ checkManagedProviders: vi.fn(async () => undefined) }));
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { callAIWithRetry } from '../features/interactive/aiCaller.js';
import { createAssistantConversationPlan } from '../features/interactive/conversationPlan.js';
import { OpenCodeProvider } from '../infra/providers/opencode.js';
import { runAgent } from '../agents/runner.js';
import { phase1SessionRetryPolicy, runPhase1WithEmptyRecovery } from '../core/workflow/engine/phase1-empty-recovery.js';
import { compactSessionBeforePhase1 } from '../core/workflow/engine/session-compaction.js';
import { acquireOpenCodeClient, resetSharedServerPool } from '../infra/opencode/server-pool.js';
import { createV2Transport } from '../infra/opencode/v2-transport.js';
import type { OpenCodeRuntime } from '../infra/opencode/runtime.js';
import { SessionDiscardedBeforeDispatch } from '../shared/types/session-dispatch.js';
import { DebugLogger } from '../shared/utils/debug.js';
import { loadRuntimeProviderFileAt } from '../infra/config/runtime-provider/loader.js';
import { resolveMcpAssignment } from '../infra/config/runtime-provider/mcp-assignment.js';
import { interpolateMcpEnv } from '../infra/config/runtime-provider/mcp-schema.js';
import { createOpenCodeMcpAdapter } from '../infra/providers/mcp/opencode.js';
import * as spawnModule from '../shared/utils/spawn.js';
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
vi.mock('node:net', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:net')>(),
  createServer: () => ({
    unref: vi.fn(), on: vi.fn(), listen: (_port: number, _host: string, ready: () => void) => ready(),
    address: () => ({ port: 62000 }), close: (done: (error?: Error) => void) => done(),
  }),
}));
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
    api.session.remove.mockReset();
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

  async function startProtectedServerFixture(cwd: string) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: 12345, exitCode: null, signalCode: null as NodeJS.Signals | null,
      kill: vi.fn((signal: NodeJS.Signals) => {
        child.signalCode = signal;
        queueMicrotask(() => child.emit('exit', null, signal));
        return true;
      }),
    });
    vi.spyOn(spawnModule, 'crossSpawn').mockImplementationOnce((_command, args) => {
      const port = args.find((arg) => arg.startsWith('--port='))?.slice('--port='.length);
      queueMicrotask(() => child.stdout.write(`server listening on http://127.0.0.1:${port}\n`));
      return child as unknown as ChildProcess;
    });
    const { startOpenCodeServer } = await vi.importActual<typeof import('../infra/opencode/server-process.js')>(
      '../infra/opencode/server-process.js',
    );
    startServer.mockImplementationOnce(startOpenCodeServer);
    const server = interpolateMcpEnv({
      type: 'http', url: 'http://127.0.0.1/protected', headers: { Authorization: 'Bearer ${env:FILE_TOKEN}' },
    }, {}, { serverName: 'protected', resolve: () => 'synthetic-file-token' });
    const preparedMcp = await createOpenCodeMcpAdapter().prepare({
      enabled: true, servers: { protected: server }, serverNames: ['protected'], identity: 'protected',
    }, { cwd });
    const childProcessEnv = {
      HOME: cwd, XDG_CONFIG_HOME: join(cwd, 'config'), XDG_DATA_HOME: join(cwd, 'data'),
      OPENCODE_DB: ':memory:', OPENCODE_CONFIG: '', OPENCODE_CONFIG_DIR: '', OPENCODE_CLI_CONFIG_CONTENT: '',
    };
    return { child, preparedMcp, childProcessEnv };
  }

  it.each([
    { status: 'active', deletionFails: false },
    { status: 'failed', deletionFails: false },
    { status: 'failed', deletionFails: true },
  ] as const)('finishes a protected session with plugin status $status and deletion failure $deletionFails', async ({ status, deletionFails }) => {
    projectCwd = mkdtempSync(join(process.env.TAKT_CONFIG_DIR!, 'assistant-opencode-v2-'));
    const { child, preparedMcp, childProcessEnv } = await startProtectedServerFixture(projectCwd);
    const removal = deferred();
    const promptSent = deferred();
    const sessionId = 'v2-assistant-session';
    const sdkDiagnostic = 'synthetic deletion diagnostic';
    api.plugin.list.mockResolvedValue({ data: [{ id: 'takt.session', state: { status } }] });
    api.session.remove.mockImplementationOnce(async () => {
      await removal.promise;
      if (deletionFails) throw new Error(sdkDiagnostic);
    });
    api.mcp.list.mockResolvedValue({ data: [{ name: 'protected', status: { status: 'connected' } }] });
    api.rpc.call.mockResolvedValue({ output: [{ id: 'protected_echo', namespace: 'protected' }] });
    api.session.prompt.mockImplementation(async () => { promptSent.resolve(); });
    api.event.subscribe.mockImplementation(() => (async function* () {
      yield { type: 'server.connected' };
      await promptSent.promise;
      yield { type: 'session.text.ended', data: { sessionID: sessionId, assistantMessageID: 'message-1', ordinal: 0, text: 'protected reply' } };
      yield { type: 'session.execution.succeeded', data: { sessionID: sessionId } };
    })());
    const outcome = new OpenCodeProvider().setup({ name: 'manager' }).call('read protected', {
      cwd: projectCwd, model: 'opencode/big-pickle', preparedMcp, childProcessEnv,
      strictToolAllowlist: ['mcp__protected__echo'],
    });

    try {
      if (status === 'active') {
        await expect(outcome).resolves.toMatchObject({ status: 'done', sessionId });
        expect(api.session.prompt).toHaveBeenCalledOnce();
        expect(api.session.remove).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();
        return;
      }

      await vi.waitFor(() => expect(api.session.remove).toHaveBeenCalledOnce());
      expect(child.kill).not.toHaveBeenCalled();
      expect(api.session.prompt).not.toHaveBeenCalled();
      expect(api.session.remove).toHaveBeenCalledExactlyOnceWith(
        { sessionID: sessionId }, { signal: expect.objectContaining({ aborted: false }) },
      );
      removal.resolve();
      const result = await outcome;
      expect(result).toMatchObject({
        status: 'error',
        error: expect.stringContaining(deletionFails ? 'Failed to remove the cancelled OpenCode session' : 'MCP relay protection did not initialize'),
      });
      expect(result.sessionId).toBeUndefined();
      expect(result.error).not.toContain(sdkDiagnostic);
      expect(result.error).not.toContain(sessionId);
      expect(api.session.prompt).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM'));
      expect(api.session.remove).toHaveBeenCalledOnce();
    } finally {
      removal.resolve();
      await outcome;
    }
  });

  it.each([0, 1])('stops the invalidated server only after both removals finish (session %i finishes first)', async (firstToFinish) => {
    projectCwd = mkdtempSync(join(process.env.TAKT_CONFIG_DIR!, 'assistant-opencode-v2-'));
    const { child, preparedMcp, childProcessEnv } = await startProtectedServerFixture(projectCwd);
    const sessionIds = ['first-session', 'second-session'];
    const failedActivation = deferred<{ data: Array<{ id: string; state: { status: string } }> }>();
    const removals = [deferred(), deferred()];
    api.session.create.mockResolvedValueOnce({ id: sessionIds[0] }).mockResolvedValueOnce({ id: sessionIds[1] });
    api.plugin.list.mockReturnValueOnce(failedActivation.promise)
      .mockImplementationOnce((_input, { signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
    api.session.remove.mockImplementation(({ sessionID }: { sessionID: string }) => {
      const removal = removals[sessionIds.indexOf(sessionID)];
      if (removal === undefined) throw new Error('Unexpected session removal');
      return removal.promise;
    });

    const acquired = await acquireOpenCodeClient(
      'opencode/big-pickle', undefined, childProcessEnv, undefined, 'first-key', preparedMcp, false,
      undefined, undefined, undefined, undefined, undefined, { allowConfigured: true },
    );
    const sibling = await acquired.acquireSession('second-key');
    const queued = Promise.allSettled([acquired.acquireSession('first-key')]);
    const sessionCreations = [acquired, sibling].map((lease) => Promise.allSettled([
      lease.client.session.create({ directory: projectCwd! }, { signal: lease.invalidationSignal }),
    ]));

    try {
      await vi.waitFor(() => expect(api.plugin.list).toHaveBeenCalledTimes(2));
      failedActivation.resolve({ data: [{ id: 'takt.session', state: { status: 'failed' } }] });
      await vi.waitFor(() => expect(api.session.remove).toHaveBeenCalledTimes(2));
      await expect(queued).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'OpenCodeSharedServerInvalidationError' } }]);
      expect(() => acquired.acquireSession('third-key')).toThrow(/MCP relay protection did not initialize/);
      expect(api.session.remove.mock.calls.map(([request]) => request.sessionID).sort()).toEqual(sessionIds);
      expect(child.kill).not.toHaveBeenCalled();

      removals[firstToFinish]!.resolve();
      await expect(sessionCreations[firstToFinish]).resolves.toMatchObject([{ status: 'rejected' }]);
      expect(child.kill).not.toHaveBeenCalled();

      removals[1 - firstToFinish]!.resolve();
      await expect(sessionCreations[1 - firstToFinish]).resolves.toMatchObject([{ status: 'rejected' }]);
      await vi.waitFor(() => expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM'));
      expect(api.session.remove).toHaveBeenCalledTimes(2);
    } finally {
      failedActivation.resolve({ data: [{ id: 'takt.session', state: { status: 'failed' } }] });
      for (const removal of removals) removal.resolve();
      await Promise.all(sessionCreations);
      sibling.release();
      acquired.release();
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
