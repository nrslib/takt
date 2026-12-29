vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
vi.mock('../infra/managed-providers/preflight.js', () => ({ checkManagedProviders: vi.fn(async () => undefined) }));
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeProvider } from '../infra/providers/opencode.js';
import { WorkflowEngine } from '../core/workflow/engine/WorkflowEngine.js';
import { buildSessionKey } from '../core/workflow/session-key.js';
import type { WorkflowConfig, WorkflowStep } from '../core/models/types.js';
import { resetSharedServerPool } from '../infra/opencode/server-pool.js';
import { createV2Transport } from '../infra/opencode/v2-transport.js';
import type { OpenCodeRuntime } from '../infra/opencode/runtime.js';
import { deferred } from './helpers/opencode-client-test-helpers.js';
import { makeRule } from './test-helpers.js';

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

describe('OpenCode v2 session recovery through WorkflowEngine', () => {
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
    api.mcp.list.mockResolvedValue({ data: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSharedServerPool();
    if (projectCwd !== undefined) {
      rmSync(projectCwd, { recursive: true, force: true });
      projectCwd = undefined;
    }
  });

  it.each([
    { parallel: false, phase: 1, discard: 'retry' },
    { parallel: true, phase: 1, discard: 'retry' },
    { parallel: false, phase: 2, discard: 'retry' },
    { parallel: true, phase: 2, discard: 'retry' },
    { parallel: false, phase: 1, discard: 'initial' },
    { parallel: true, phase: 1, discard: 'initial' },
    { parallel: false, phase: 2, discard: 'initial' },
    { parallel: true, phase: 2, discard: 'initial' },
  ] as const)('preserves the outcome of the sent OpenCode request (parallel=$parallel, phase=$phase, discard=$discard)', async ({
    parallel, phase, discard,
  }) => {
    const directory = mkdtempSync(join(process.env.TAKT_CONFIG_DIR!, 'opencode-v2-parent-discard-'));
    projectCwd = directory;
    const model = 'opencode/big-pickle';
    const phase1Body = 'Phase one review body.';
    const triggerInstruction = 'Simulate a refusal to resume the shared session.';
    const independentInstruction = 'Return an independent fixture result.';
    const reportName = 'opencode-dispatch-report.md';
    const diagnostic = 'HTTP 429: synthetic OpenCode rate limit';
    const preparing = deferred();
    const parentDiscarded = deferred();
    const step = (name: string) => ({
      name, personaDisplayName: name, instruction: name, rules: [makeRule('when(true)', 'COMPLETE')],
    });
    const waiting: WorkflowStep = {
      ...step('waiting'), session: 'continue', sessionKey: 'shared-review',
      ...(phase === 2 ? { outputContracts: [{ name: reportName, format: 'markdown' }] } : {}),
    };
    const independent = { ...step('independent'), instruction: independentInstruction };
    const childEntry = parallel ? { ...step('nested-reviews'), parallel: [waiting, independent] } : waiting;
    const child: WorkflowConfig = {
      name: 'waiting-child', subworkflow: { callable: true }, initialStep: childEntry.name,
      maxSteps: 3, steps: [childEntry],
    };
    const parent: WorkflowStep = { ...step('parent'), parallel: [
      { ...step('delegate'), kind: 'workflow_call', call: child.name, rules: [makeRule('COMPLETE', 'COMPLETE')] },
      { ...step('trigger'), instruction: triggerInstruction, session: 'continue', sessionKey: 'shared-review' },
    ] };

    const setup = OpenCodeProvider.prototype.setup;
    const independentCall = vi.fn();
    const responses = vi.fn();
    const triggerSessions: Array<string | undefined> = [];
    vi.spyOn(OpenCodeProvider.prototype, 'setup').mockImplementation(function (this: OpenCodeProvider, config) {
      const agent = setup.call(this, config);
      return { ...agent, async call(prompt, options) {
        const done = { persona: 'fixture', status: 'done' as const, content: phase1Body, timestamp: new Date() };
        if (prompt.includes(triggerInstruction)) {
          triggerSessions.push(options.sessionId);
          if (options.sessionId === 'old') {
            await preparing.promise;
            return { ...done, status: 'error', error: 'Synthetic continuation refusal',
              failureCategory: 'session_continuation_unsupported', sessionId: 'old' };
          }
          parentDiscarded.resolve();
          return { ...done, sessionId: 'valid-parent' };
        }
        if (prompt.includes(independentInstruction)) {
          independentCall();
          return { ...done, content: 'Independent review completed' };
        }
        if (phase === 2 && options.executionPhase === 1) return { ...done, sessionId: 'old' };
        const response = await agent.call(prompt, options);
        responses(response);
        return response;
      } };
    });

    let promptSent = deferred<string>();
    api.message.list.mockResolvedValue({ data: [], cursor: { next: null } });
    api.session.interrupt.mockResolvedValue(undefined);
    api.session.wait.mockResolvedValue(undefined);
    api.rpc.call.mockResolvedValue({ output: [] });
    api.session.switchModel.mockImplementation(async () => {
      if (api.session.switchModel.mock.calls.length === (discard === 'initial' ? 1 : 2)) {
        preparing.resolve();
        await parentDiscarded.promise;
      }
    });
    api.session.prompt.mockImplementation(async ({ sessionID }: { sessionID: string }) => {
      promptSent.resolve(sessionID);
      if (discard === 'retry' && sessionID === 'old') {
        throw Object.assign(new Error(diagnostic), { statusCode: 429 });
      }
    });
    api.event.subscribe.mockImplementation(({ signal }: { signal: AbortSignal }) => {
      promptSent = deferred<string>();
      const sent = promptSent;
      const stopped = deferred();
      signal.addEventListener('abort', () => stopped.resolve(), { once: true });
      return (async function* () {
        yield { type: 'server.connected' };
        const sessionID = await Promise.race([sent.promise, stopped.promise]);
        if (sessionID === undefined || signal.aborted) return;
        if (discard === 'retry' && sessionID === 'old') {
          await stopped.promise;
          return;
        }
        yield { type: 'session.text.ended', data: {
          sessionID, assistantMessageID: 'report', ordinal: 0, text: '# Recovered report',
        } };
        yield { type: 'session.execution.succeeded', data: { sessionID } };
      })();
    });

    const key = buildSessionKey(waiting, { provider: 'opencode', model });
    const abort = new AbortController();
    const engine = new WorkflowEngine({
      name: 'parent-discard', initialStep: parent.name, maxSteps: 8, steps: [parent],
    }, directory, 'Check OpenCode session recovery.', {
      projectCwd: directory, reportDirName: 'fixture-run', provider: 'opencode', model,
      language: 'en', companionEnabled: false, initialSessions: { [key]: 'old' },
      workflowCallResolver: () => child, abortSignal: abort.signal,
    });
    const starts = vi.fn();
    const completions = vi.fn();
    const rateLimits = vi.fn();
    const independentCompletion = vi.fn();
    engine.on('phase:start', (current, number, _name, _instruction, _prompt, id) => {
      if (current.name === waiting.name && number === phase) starts(id);
    });
    engine.on('phase:complete', (current, number, _name, content, status, error, id) => {
      if (current.name === waiting.name && number === phase) completions(status, error, id);
      if (current.name === independent.name && number === 1) independentCompletion(status, content);
    });
    engine.on('step:rate_limited', (current, response) => {
      if (current.name === childEntry.name) rateLimits(response);
    });
    const timeout = setTimeout(() => {
      abort.abort();
      preparing.resolve();
      parentDiscarded.resolve();
    }, 10_000);
    try {
      await engine.run();
    } finally {
      clearTimeout(timeout);
      engine.removeAllListeners();
    }

    expect(abort.signal.aborted, JSON.stringify({
      triggerSessions, modelPreparations: api.session.switchModel.mock.calls.length,
      requests: api.session.prompt.mock.calls.map(([request]) => request.sessionID),
      responses: responses.mock.calls.map(([response]) => [response.status, response.error, response.sessionId]),
    })).toBe(false);
    expect(triggerSessions).toEqual(['old', undefined]);
    expect(responses).toHaveBeenCalledOnce();
    const reports = readdirSync(directory, { recursive: true, encoding: 'utf8' })
      .filter((path) => !path.split('/').includes('.takt-report-internal') && path.endsWith(`/${reportName}`));
    if (discard === 'retry') {
      expect(starts).toHaveBeenCalledOnce();
      expect(api.session.prompt.mock.calls.map(([request]) => request.sessionID)).toEqual(['old']);
      expect(responses).toHaveBeenCalledWith(expect.objectContaining({
        status: 'rate_limited', error: diagnostic, errorKind: 'rate_limit',
      }));
      expect(completions).toHaveBeenCalledExactlyOnceWith('rate_limited', expect.stringContaining(diagnostic), starts.mock.calls[0]![0]);
      expect(rateLimits).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        status: 'rate_limited', errorKind: 'rate_limit', rateLimitInfo: expect.objectContaining({ provider: 'opencode' }),
      }));
      expect(reports).toEqual([]);
    } else {
      expect(api.session.prompt).toHaveBeenCalledExactlyOnceWith({
        sessionID: 'v2-assistant-session',
        text: expect.stringContaining(phase === 2 ? phase1Body : 'The previous session was discarded.'),
      }, expect.anything());
      expect(rateLimits).not.toHaveBeenCalled();
      if (phase === 2) {
        expect(starts).toHaveBeenCalledOnce();
        expect(completions).toHaveBeenCalledExactlyOnceWith('done', undefined, starts.mock.calls[0]![0]);
        expect(reports).toHaveLength(1);
        expect(readFileSync(join(directory, reports[0]!), 'utf8')).toContain('# Recovered report');
      } else {
        expect(starts).toHaveBeenCalledTimes(2);
        expect(starts.mock.calls[0]![0]).not.toBe(starts.mock.calls[1]![0]);
        expect(completions.mock.calls).toEqual([
          ['cancelled', undefined, starts.mock.calls[0]![0]], ['done', undefined, starts.mock.calls[1]![0]],
        ]);
        expect(api.session.prompt.mock.calls[0]![0].text).toContain(waiting.instruction);
      }
    }
    if (parallel) {
      expect(independentCall).toHaveBeenCalledOnce();
      expect(independentCompletion).toHaveBeenCalledExactlyOnceWith('done', 'Independent review completed');
    }
  });
});
