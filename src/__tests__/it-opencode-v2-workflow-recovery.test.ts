vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
vi.mock('../infra/managed-providers/preflight.js', () => ({ checkManagedProviders: vi.fn(async () => undefined) }));
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeProvider } from '../infra/providers/opencode.js';
import { WorkflowEngine } from '../core/workflow/engine/WorkflowEngine.js';
import { buildSessionKey } from '../core/workflow/session-key.js';
import type { WorkflowConfig, WorkflowStep } from '../core/models/types.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { resetSharedServerPool } from '../infra/opencode/server-pool.js';
import { createV2Transport } from '../infra/opencode/v2-transport.js';
import type { OpenCodeRuntime } from '../infra/opencode/runtime.js';
import { LiveInterventionFileStore } from '../infra/workflow/live-intervention-store.js';
import { DebugLogger } from '../shared/utils/debug.js';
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
    api.session.create.mockReset().mockResolvedValue({ id: 'v2-assistant-session' });
    api.session.get.mockImplementation(async ({ sessionID }: { sessionID: string }) => ({
      id: sessionID, location: { directory: projectCwd }, metadata: {},
    }));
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

  function mockPromptReplies(reply: (request: { sessionID: string; text: string }) => string | Promise<string>) {
    const replies = new WeakMap<AbortSignal, ReturnType<typeof deferred<{ sessionID: string; text: string }>>>();
    api.session.prompt.mockImplementation(async (request, { signal }: { signal: AbortSignal }) => {
      const text = await reply(request);
      replies.get(signal)!.resolve({ sessionID: request.sessionID, text });
    });
    api.event.subscribe.mockImplementation(({ signal }: { signal: AbortSignal }) => {
      const response = deferred<{ sessionID: string; text: string }>();
      replies.set(signal, response);
      const stopped = deferred();
      signal.addEventListener('abort', () => stopped.resolve(), { once: true });
      return (async function* () {
        yield { type: 'server.connected' };
        const result = await Promise.race([response.promise, stopped.promise]);
        if (result === undefined || signal.aborted) return;
        yield { type: 'session.text.ended', data: {
          ...result, assistantMessageID: 'reply', ordinal: 0,
        } };
        yield { type: 'session.execution.succeeded', data: { sessionID: result.sessionID } };
      })();
    });
  }

  const saved = 'saved-session';
  const fresh = 'v2-assistant-session';
  const refusal = { _tag: 'SessionNotFoundError', sessionID: saved, message: `missing session ${saved}` } as const;
  const transientRateLimit = () => Object.assign(new Error('HTTP 429: Too Many Requests'), { statusCode: 429 });

  function expectRefusalHandoff(prompt: string | undefined) {
    expect(prompt).toMatch(/failure reason:[^\n]*missing session/i);
    expect(prompt).not.toContain(saved);
    expect(prompt).toMatch(/no tool events observed/i);
    expect(prompt).toMatch(/progress notes[^\n]*absent/i);
    expect(prompt).toMatch(/check the current state/i);
  }

  it.each([
    { refusalPoint: 'model resolution', parallel: false, retryFails: false },
    { refusalPoint: 'prompt setup', parallel: false, retryFails: false },
    { refusalPoint: 'prompt', parallel: false, retryFails: false },
    { refusalPoint: 'prompt', parallel: true, retryFails: false },
    { refusalPoint: 'prompt', parallel: false, retryFails: true },
  ] as const)(
    'handles a saved session refused during $refusalPoint (parallel=$parallel, retry fails=$retryFails)',
    async ({ refusalPoint, parallel, retryFails }) => {
      const directory = mkdtempSync(join(process.env.TAKT_CONFIG_DIR!, 'opencode-v2-resume-'));
      projectCwd = directory;
      const model = refusalPoint === 'model resolution' ? undefined : 'opencode/big-pickle';
      const step: WorkflowStep = {
        name: 'review', personaDisplayName: 'review', instruction: 'Review the current changes.',
        session: 'continue', rules: [makeRule('when(true)', 'COMPLETE')],
      };
      const sibling: WorkflowStep = {
        name: 'sibling', personaDisplayName: 'sibling', instruction: 'Review the independent changes.', rules: step.rules,
      };
      const entry: WorkflowStep = parallel ? {
        name: 'reviewers', personaDisplayName: 'reviewers', instruction: 'Review both changes.',
        parallel: [step, sibling], rules: step.rules,
      } : step;
      const key = buildSessionKey(step, { provider: 'opencode', model });
      const siblingKey = buildSessionKey(sibling, { provider: 'opencode', model });
      const siblingId = 'sibling-session';
      const onSessionUpdate = vi.fn();
      const stateAtFreshSend = vi.fn();
      const writeLog = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
      const engine = new WorkflowEngine({
        name: 'resume', initialStep: entry.name, maxSteps: 1, steps: [entry],
      }, directory, 'Review', {
        projectCwd: directory, provider: 'opencode', language: 'en', companionEnabled: false,
        ...(model === undefined ? { model: 'sonnet', modelProvider: 'claude-sdk' } : { model }),
        initialSessions: { [key]: saved, ...(parallel ? { [siblingKey]: siblingId } : {}) }, onSessionUpdate,
      });

      api.agent.list.mockResolvedValue({ data: [{ id: 'takt', name: 'takt' }] });
      api.model.default.mockResolvedValue({ data: { providerID: 'opencode', id: 'big-pickle' } });
      api.session.get.mockImplementation(async ({ sessionID }: { sessionID: string }) => {
        if (refusalPoint !== 'prompt' && sessionID === saved) throw refusal;
        return { id: sessionID, location: { directory }, metadata: {} };
      });
      api.session.interrupt.mockImplementation(async ({ sessionID }: { sessionID: string }) => {
        if (!parallel && sessionID === saved) throw refusal;
        return { interrupted: true };
      });
      api.session.wait.mockImplementation(async ({ sessionID }: { sessionID: string }) => {
        if (parallel && sessionID === saved) throw refusal;
      });
      api.rpc.call.mockResolvedValue({ output: [] });

      mockPromptReplies(({ sessionID, text }) => {
        if (text.includes(sibling.instruction)) return 'Independent review completed.';
        if (sessionID === saved) throw refusal;
        stateAtFreshSend(engine.getState().personaSessions.get(key), onSessionUpdate.mock.calls.slice());
        if (retryFails) throw transientRateLimit();
        return 'Review recovered.';
      });

      const state = await engine.run();

      expect(writeLog.mock.calls.filter(([, scope]) => scope === 'phase1-recovery')).toContainEqual([
        'INFO', 'phase1-recovery', 'Retrying Phase 1 in a fresh session',
        expect.objectContaining({ reason: 'resume_refusal_fresh', attempt: 2 }),
      ]);
      const requests = api.session.prompt.mock.calls.map(([request]) => request);
      const reviewRequests = requests.filter(({ text }) => !text.includes(sibling.instruction));
      expect(reviewRequests.map(({ sessionID }) => sessionID)).toEqual(refusalPoint === 'prompt' ? [saved, fresh] : [fresh]);
      expect(api.session.interrupt.mock.calls.filter(([{ sessionID }]) => sessionID === saved)).toHaveLength(
        refusalPoint === 'prompt' ? 1 : 0,
      );
      if (parallel) expect(api.session.wait).toHaveBeenCalledWith({ sessionID: saved }, expect.anything());
      expect(stateAtFreshSend).toHaveBeenCalledExactlyOnceWith(
        undefined, expect.arrayContaining([[key, undefined]]),
      );
      expectRefusalHandoff(reviewRequests.at(-1)?.text);
      if (retryFails) {
        expect(state.status).toBe('aborted');
        expect(state.stepOutputs.get(step.name)).toMatchObject({ status: 'error', error: expect.stringContaining('429') });
        expect(state.personaSessions.get(key)).not.toBe(saved);
        expect(writeLog.mock.calls.filter(([, scope]) => scope === 'phase1-recovery')).toContainEqual([
          'WARN', 'phase1-recovery', 'Phase 1 resume recovery failed to transfer the previous attempt',
          expect.objectContaining({ attempt: 2, failureReason: 'rate_limited' }),
        ]);
        return;
      }
      expect(state.status).toBe('completed');
      expect(state.stepOutputs.get(step.name)).toMatchObject({ status: 'done', content: 'Review recovered.' });
      expect(state.personaSessions.get(key)).toBe(fresh);
      if (parallel) {
        expect(requests.filter(({ text }) => text.includes(sibling.instruction)).map(({ sessionID }) => sessionID)).toEqual([siblingId]);
        expect(state.stepOutputs.get(sibling.name)).toMatchObject({ status: 'done', content: 'Independent review completed.' });
      }
    },
  );

  it.each(['feedback', 'live follow-up', 'different session', 'rate limit'] as const)(
    'handles OpenCode Team Leader session errors during %s',
    async (scenario) => {
      const directory = mkdtempSync(join(process.env.TAKT_CONFIG_DIR!, 'opencode-v2-leader-'));
      projectCwd = directory;
      const reportDirName = 'leader';
      const liveIntervention = new LiveInterventionFileStore(directory, reportDirName);
      const followup = 'Also check the boundary specified in the follow-up.';
      const workflow = normalizeWorkflowConfig({
        name: 'leader', initial_step: 'review', max_steps: 1,
        steps: [{
          name: 'review', edit: false, instruction: 'Review the assigned task.',
          team_leader: {
            persona: '# Team Leader\nDecompose the review.',
            part_persona: '# Reviewer\nReview the assigned boundary.',
            max_concurrency: 1, timeout_ms: 10_000,
          },
          rules: [{ condition: 'when(true)', next: 'COMPLETE' }],
        }],
      }, directory);
      const engine = new WorkflowEngine(workflow, directory, 'Review', {
        projectCwd: directory, provider: 'opencode', model: 'opencode/big-pickle', language: 'en',
        companionEnabled: false, reportDirName, liveIntervention,
      });
      const aborted = vi.fn();
      engine.on('workflow:abort', aborted);
      const writeLog = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
      const firstPart = { id: 'first-part', title: 'First part', instruction: 'Review the initial boundary.' };
      const secondPart = { id: 'second-part', title: 'Second part', instruction: 'Review the remaining boundary.' };
      const addPart = JSON.stringify({ done: false, reasoning: 'Continue', cancelPartIds: [], parts: [secondPart] });
      const finish = JSON.stringify({ done: true, reasoning: 'Review finished', cancelPartIds: [], parts: [] });
      const firstWorker = 'first-worker';
      const secondWorker = 'second-worker';
      const live = scenario === 'live follow-up';
      const succeeds = scenario === 'feedback' || live;
      const retryStart = live ? 4 : 3;

      api.session.create.mockResolvedValueOnce({ id: saved }).mockResolvedValueOnce({ id: firstWorker })
        .mockResolvedValueOnce({ id: fresh }).mockResolvedValueOnce({ id: secondWorker });
      api.session.interrupt.mockResolvedValue({ interrupted: true });
      api.session.wait.mockResolvedValue(undefined);
      api.rpc.call.mockResolvedValue({ output: [] });
      mockPromptReplies(async () => {
        const index = api.session.prompt.mock.calls.length - 1;
        if (index === 0) return JSON.stringify({ parts: [firstPart] });
        if (index === 1) return 'Initial boundary approved.';
        if (live && index === 2) {
          await liveIntervention.issue(followup);
          return addPart;
        }
        if (index === retryStart - 1) {
          throw scenario === 'different session' ? { ...refusal, sessionID: 'another-session' } : refusal;
        }
        if (index === retryStart) {
          if (scenario === 'rate limit') throw transientRateLimit();
          return live ? finish : addPart;
        }
        if (index === retryStart + 1) return 'Remaining boundary approved.';
        return finish;
      });

      const state = await engine.run();
      const requests = api.session.prompt.mock.calls.map(([request]) => request);
      const ids = [saved, firstWorker, saved, ...(live ? [saved] : [])];
      if (scenario !== 'different session') ids.push(fresh);
      if (succeeds) ids.push(secondWorker, fresh);
      expect(requests.map(({ sessionID }) => sessionID), String(aborted.mock.calls[0]?.[1] ?? '')).toEqual(ids);

      const recoveryLogs = writeLog.mock.calls.filter(([, scope]) => scope === 'phase1-recovery');
      if (scenario === 'different session') {
        expect(recoveryLogs).toEqual([]);
        expect(api.session.create).toHaveBeenCalledTimes(2);
        return;
      }

      expectRefusalHandoff(requests[retryStart]?.text);
      expect(requests[retryStart]?.text).toContain('Initial boundary approved.');
      expect(recoveryLogs).toContainEqual([
        'INFO', 'phase1-recovery', 'Retrying Phase 1 in a fresh session',
        expect.objectContaining({ reason: 'resume_refusal_fresh', attempt: 2 }),
      ]);
      if (scenario === 'rate limit') {
        expect(state.status).toBe('aborted');
        expect(aborted.mock.calls[0]?.[2]).toBe('runtime_error');
        expect(recoveryLogs).toContainEqual([
          'WARN', 'phase1-recovery', 'Phase 1 resume recovery failed to transfer the previous attempt',
          expect.objectContaining({ attempt: 2 }),
        ]);
        return;
      }

      expect(state.status).toBe('completed');
      expect(requests[retryStart + 1]?.text).toContain(secondPart.instruction);
      expect(requests.at(-1)?.text).toContain('Remaining boundary approved.');
      if (live) {
        expect(requests[retryStart]?.text).toContain(followup);
        expect(liveIntervention.read()).toMatchObject({ pending: 0, deliveredSameSession: 1, deliveredNextStep: 0 });
      }
    },
  );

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
