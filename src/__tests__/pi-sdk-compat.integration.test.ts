import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentSession, DefaultResourceLoader, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { callPi } from '../infra/pi/client.js';
import type { PiCallOptions } from '../infra/pi/types.js';
import { runPhase1WithEmptyRecovery } from '../core/workflow/engine/phase1-empty-recovery.js';
import { withPhase1RecoveryInformation } from '../shared/prompts/progress-notes.js';
import { SessionDiscardedBeforeDispatch } from '../shared/types/session-dispatch.js';
import { COMPAT_MODEL, EXECUTION_FILE, TURN_END_FILE } from './fixtures/pi-sdk-compat.js';

const fixturePath = fileURLToPath(new URL('./fixtures/pi-sdk-compat.ts', import.meta.url));

describe('Pi SDK compatibility through the TAKT client', () => {
  let root: string;
  let sessions: AgentSession[];
  let disposed: Set<AgentSession>;
  let options: PiCallOptions;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'takt-pi-compat-'));
    sessions = [];
    disposed = new Set();
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'agent'));
    const originalDispose = AgentSession.prototype.dispose;
    vi.spyOn(AgentSession.prototype, 'dispose').mockImplementation(function (this: AgentSession) {
      disposed.add(this);
      originalDispose.call(this);
    });
    const originalBind = AgentSession.prototype.bindExtensions;
    vi.spyOn(AgentSession.prototype, 'bindExtensions').mockImplementation(async function (this: AgentSession, bindOptions) {
      sessions.push(this);
      return originalBind.call(this, bindOptions);
    });
    options = {
      cwd: root,
      model: COMPAT_MODEL,
      permissionMode: 'readonly',
      providerOptions: {
        extensions: [fixturePath],
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      },
    };
  });

  afterEach(() => {
    for (const session of sessions) {
      if (!disposed.has(session)) session.dispose();
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  /** Reads actual tool execution markers from this test's temporary workspace. */
  function executions(): string[] {
    const file = path.join(root, EXECUTION_FILE);
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
  }

  function turnEndCount(): number {
    const file = path.join(root, TURN_END_FILE);
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').length : 0;
  }

  it('preserves the logical ID and earlier user and assistant messages after explicit extensions change', async () => {
    const first = await callPi('worker', 'remember:nonsecret-history-marker', options);
    expect(first.status).toBe('done');
    expect(first.content).toBe('saved:nonsecret-history-marker');
    const firstRuntime = sessions[0]!;
    const dispose = vi.spyOn(firstRuntime, 'dispose');
    const shutdown = vi.spyOn(firstRuntime.extensionRunner, 'emit');

    const second = await callPi('worker', 'recall', {
      ...options,
      sessionId: first.sessionId,
      providerOptions: { ...options.providerOptions, extensions: [writeReplacementExtension()] },
    });

    expect(second.status).toBe('done');
    expect(second.sessionId).toBe(first.sessionId);
    expect(JSON.parse(second.content)).toEqual([
      { role: 'user', text: 'remember:nonsecret-history-marker' },
      { role: 'assistant', text: 'saved:nonsecret-history-marker' },
      { role: 'user', text: 'recall' },
    ]);
    expect(shutdown).toHaveBeenCalledWith({ type: 'session_shutdown', reason: 'quit' });
    expect(dispose).toHaveBeenCalledOnce();
    expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(AgentSession.prototype.bindExtensions).mock.invocationCallOrder[1]!,
    );
  });

  it('emits one extension turn boundary for each completed prompt in a continuing session', async () => {
    const first = await callPi('worker', 'remember:turn-boundary-marker', options);
    expect(first.status).toBe('done');
    expect(turnEndCount()).toBe(1);

    const second = await callPi('worker', 'recall', { ...options, sessionId: first.sessionId });

    expect(second.status).toBe('done');
    expect(second.sessionId).toBe(first.sessionId);
    expect(turnEndCount()).toBe(2);
  });

  it('blocks a discarded Radius request after payload preparation and sends fresh history', async () => {
    const radiusBaseUrl = 'http://127.0.0.1:1';
    const messagesUrl = `${radiusBaseUrl}/messages`;
    const catalogRequest = { url: 'https://radius.pi.dev/v1/config', method: 'GET', body: undefined };
    const payloadMarker = path.join(root, 'payload-ready');
    const extensionPath = path.join(root, 'mark-payload.js');
    writeFileSync(extensionPath, `
import { writeFileSync } from 'node:fs';
export default function register(pi) {
  pi.on('before_provider_request', () => { writeFileSync(${JSON.stringify(payloadMarker)}, 'ready'); });
}
`);
    const agentDir = path.join(root, 'agent');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({
      providers: { radius: { baseUrl: radiusBaseUrl, apiKey: 'fixture' } },
    }));
    const turn = {
      ...options,
      model: 'radius/claude-fable-5',
      providerOptions: { ...options.providerOptions, extensions: [extensionPath] },
    };
    const usage = {
      input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    type RecordedRequest = { url: string; method: string; body: RequestInit['body'] };
    const requests: RecordedRequest[] = [];
    const send: typeof fetch = async (input, init) => {
      const request = { url: String(input), method: init?.method ?? 'GET', body: init?.body };
      requests.push(request);
      if (request.url !== messagesUrl || request.method !== 'POST') {
        // A failed catalog refresh keeps the local model configuration in use.
        return new Response(null, { status: 404 });
      }
      return new Response([
        { type: 'start' },
        { type: 'text_start', contentIndex: 0 },
        { type: 'text_delta', contentIndex: 0, delta: 'fixture reply' },
        { type: 'text_end', contentIndex: 0, content: 'fixture reply' },
        { type: 'done', reason: 'stop', usage },
      ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
    };

    function expectTurnRequests(sent: RecordedRequest[], sessionId: string | undefined, prompt: string): void {
      for (const request of sent.slice(0, -1)) {
        expect(request).toEqual(catalogRequest);
      }
      const generation = sent.at(-1);
      expect(generation).toMatchObject({ url: messagesUrl, method: 'POST', body: expect.any(String) });
      const payload = JSON.parse(String(generation?.body)) as {
        options: { sessionId: string };
        context: { messages: Array<{ role: string; content: unknown }> };
      };
      expect(payload.options.sessionId).toBe(sessionId);
      expect(payload.context.messages.filter(({ role }) => role !== 'system')).toEqual([expect.objectContaining({
        role: 'user', content: [{ type: 'text', text: prompt }],
      })]);
    }

    vi.stubGlobal('fetch', send);
    try {
      const original = await callPi('worker', 'old history', turn);
      expect(original).toMatchObject({ status: 'done', content: 'fixture reply', sessionId: expect.any(String) });
      expectTurnRequests(requests, original.sessionId, 'old history');
      const afterOriginal = requests.length;
      const markDispatched = vi.fn();
      const continueTurn = {
        ...turn, sessionId: original.sessionId,
        sessionDispatchGuard: {
          validate(id?: string) {
            if (id !== undefined && id === original.sessionId && existsSync(payloadMarker)) {
              throw new SessionDiscardedBeforeDispatch(id);
            }
          },
          markDispatched,
        },
      };

      rmSync(payloadMarker);
      await expect(callPi('worker', 'resume turn', continueTurn)).rejects.toBeInstanceOf(SessionDiscardedBeforeDispatch);
      expect(existsSync(payloadMarker)).toBe(true);
      for (const request of requests.slice(afterOriginal)) {
        expect(request).toEqual(catalogRequest);
      }
      expect(markDispatched).not.toHaveBeenCalled();
      const afterDiscarded = requests.length;

      const fresh = await callPi('worker', 'retry with recovery details', turn);
      expect(fresh).toMatchObject({ status: 'done', content: 'fixture reply', sessionId: expect.any(String) });
      expect(fresh.sessionId).not.toBe(original.sessionId);
      expectTurnRequests(requests.slice(afterDiscarded), fresh.sessionId, 'retry with recovery details');
      expect(sessions.at(-1)?.getActiveToolNames()).toContain('read');
      expect(sessions.at(-1)?.getActiveToolNames()).not.toContain('write');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([false, true])('preserves the first Radius failure if the session is discarded during auto retry (%s)', async (discard) => {
    const agentDir = path.join(root, 'agent');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({
      providers: { radius: { baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture' } },
    }));
    writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
    }));
    const turn = { ...options, model: 'radius/claude-fable-5' };
    type Request = { context: { messages: unknown[] }; options: { sessionId: string } };
    const requests: Request[] = [];
    const send = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe('http://127.0.0.1:1/messages');
      requests.push(JSON.parse(String(init?.body)) as Request);
      if (requests.length === 2) return new Response('first throttle', { status: 429 });
      return new Response([
        { type: 'start' },
        { type: 'text_start', contentIndex: 0 },
        { type: 'text_delta', contentIndex: 0, delta: 'fixture reply' },
        { type: 'text_end', contentIndex: 0, content: 'fixture reply' },
        { type: 'done', reason: 'stop', usage: {
          input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        } },
      ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
    vi.stubGlobal('fetch', send);
    try {
      const original = await callPi('worker', 'old history', turn);
      expect(original).toMatchObject({ status: 'done', sessionId: expect.any(String) });
      const old = original.sessionId;
      let discarded = false;
      const retryStarted = vi.fn();
      const subscribe = AgentSession.prototype.subscribe;
      vi.spyOn(AgentSession.prototype, 'subscribe').mockImplementation(function (this: AgentSession, listener) {
        return subscribe.call(this, (event) => {
          if (event.type === 'auto_retry_start') {
            retryStarted(event.errorMessage);
            discarded = discard;
          }
          listener(event);
        });
      });
      const superseded = vi.fn();
      const outcome = await runPhase1WithEmptyRecovery({
        instruction: 'Repair the consumer.',
        initialSessionId: old,
        resolveSessionId: (id) => discarded && id === old ? undefined : id,
        discardSession: (id) => { if (id === old) discarded = true; },
        recordSupersededAttempt: superseded,
        execute: (attempt, observe) => callPi('worker', withPhase1RecoveryInformation(
          attempt.instruction, attempt.recoveryContext, false, 'en',
        ), {
          ...turn,
          sessionId: attempt.sessionId,
          onStream: observe,
          ...(attempt.validateSessionForDispatch === undefined ? {} : {
            sessionDispatchGuard: { validate: attempt.validateSessionForDispatch, markDispatched: vi.fn() },
          }),
        }),
      });
      expect(retryStarted).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('first throttle'));
      expect(outcome.response).toMatchObject({ status: 'done', content: 'fixture reply' });
      const resumed = requests.slice(1);
      expect(resumed).toHaveLength(2);
      expect(resumed.filter((request) => request.options.sessionId === old)).toHaveLength(discard ? 1 : 2);
      const last = JSON.stringify(resumed[1]!.context.messages);
      expect(last).toContain('Repair the consumer.');
      if (discard) {
        expect(superseded).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ error: expect.stringMatching(/429.*first throttle/s) }),
          expect.objectContaining({ sessionId: old }),
        );
        expect(last).toMatch(/429.*first throttle/s);
        expect(last).not.toContain('old history');
      } else {
        expect(last).toContain('old history');
        expect(superseded).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  /** Creates a distinct resource fingerprint while preserving the probe module. */
  function writeReplacementExtension(): string {
    const extensionPath = path.join(root, 'second-extension.js');
    writeFileSync(extensionPath, `export { default } from ${JSON.stringify(fixturePath)};`);
    return extensionPath;
  }

  it.each([false, true])('preserves history after a failed reconstruction (restore original: %s)', async (restoreOriginal) => {
    const first = await callPi('worker', 'remember:retry-marker', options);
    expect(first.status).toBe('done');
    const replacementOptions = {
      ...options,
      sessionId: first.sessionId,
      providerOptions: { ...options.providerOptions, extensions: [writeReplacementExtension()] },
    };
    vi.mocked(AgentSession.prototype.bindExtensions).mockRejectedValueOnce(new Error('temporary startup failure'));
    const failed = await callPi('worker', 'must not run', replacementOptions);
    expect(failed.status).toBe('error');
    const recovered = await callPi('worker', 'recall', restoreOriginal
      ? { ...options, sessionId: first.sessionId }
      : replacementOptions);
    expect(recovered.status).toBe('done');
    expect(recovered.sessionId).toBe(first.sessionId);
    expect(JSON.parse(recovered.content)).toEqual([
      { role: 'user', text: 'remember:retry-marker' },
      { role: 'assistant', text: 'saved:retry-marker' },
      { role: 'user', text: 'recall' },
    ]);
    expect(sessions).toHaveLength(2);
  });

  it('blocks replacement when SDK shutdown handlers report an error without rejecting emit', async () => {
    const failingPath = path.join(root, 'shutdown-failure.js');
    writeFileSync(failingPath, `
import register from ${JSON.stringify(fixturePath)};
export default function extension(pi) {
  register(pi);
  pi.on('session_shutdown', () => { throw new Error('cleanup barrier failed'); });
}
`);
    const initial = { ...options, providerOptions: { ...options.providerOptions, extensions: [failingPath] } };
    const first = await callPi('worker', 'remember:shutdown-marker', initial);
    expect(first.status).toBe('done');
    const second = await callPi('worker', 'recall', {
      ...options, sessionId: first.sessionId,
    });
    expect(second).toMatchObject({ status: 'error', error: expect.stringContaining('cleanup barrier failed') });
    expect(await callPi('worker', 'must not reuse disposed runtime', {
      ...initial, sessionId: first.sessionId,
    })).toMatchObject({ status: 'error', error: expect.stringContaining('cleanup barrier failed') });
    expect(sessions).toHaveLength(1);
  });

  it.each(['sdk-handler', 'promise-rejection'] as const)('retains failed replacement cleanup across later configurations (%s)', async (failureMode) => {
    const first = await callPi('worker', 'remember:cleanup-failure-marker', options);
    expect(first.status).toBe('done');
    const originalRuntime = sessions[0]!;
    const originalMessages = originalRuntime.sessionManager.getEntries().filter((entry) => entry.type === 'message');
    const originalShutdown = vi.spyOn(originalRuntime.extensionRunner, 'emit');
    const failingPath = path.join(root, 'failed-replacement.js');
    writeFileSync(failingPath, `
import register from ${JSON.stringify(fixturePath)};
export default function extension(pi) {
  register(pi);
  pi.on('session_start', () => { throw new Error('replacement startup failed'); });
  pi.on('session_shutdown', () => {
    ${failureMode === 'sdk-handler' ? "throw new Error('replacement cleanup failed');" : ''}
  });
}
`);
    const bind = vi.mocked(AgentSession.prototype.bindExtensions).getMockImplementation()!;
    vi.mocked(AgentSession.prototype.bindExtensions).mockImplementationOnce(async function (this: AgentSession, bindOptions) {
      await bind.call(this, bindOptions);
      const shutdown = vi.spyOn(this.extensionRunner, 'emit');
      if (failureMode === 'promise-rejection') {
        shutdown.mockRejectedValueOnce(new Error('replacement cleanup failed'));
      }
    });
    const replacement = {
      ...options,
      sessionId: first.sessionId,
      providerOptions: { ...options.providerOptions, extensions: [failingPath] },
    };
    expect((await callPi('worker', 'must not prompt', replacement)).status).toBe('error');
    expect(sessions).toHaveLength(2);
    const failedRuntime = sessions[1]!;
    const failedShutdown = vi.mocked(failedRuntime.extensionRunner.emit);
    expect(failedShutdown).toHaveBeenCalledOnce();
    expect(failedShutdown).toHaveBeenCalledWith({ type: 'session_shutdown', reason: 'quit' });
    if (failureMode === 'sdk-handler') {
      // The real SDK resolves emit() even though it notified onError.
      await expect(failedShutdown.mock.results[0]!.value).resolves.toBeUndefined();
    }
    for (const next of [
      replacement,
      { ...options, sessionId: first.sessionId },
      {
        ...replacement,
        permissionMode: 'full' as const,
        providerOptions: { ...options.providerOptions, extensions: [writeReplacementExtension()] },
      },
    ]) {
      expect(await callPi('worker', 'must not bypass failed cleanup', next)).toMatchObject({
        status: 'error',
        sessionId: first.sessionId,
        error: expect.stringContaining('replacement cleanup failed'),
      });
    }
    expect(sessions).toHaveLength(2);
    expect(originalShutdown).toHaveBeenCalledOnce();
    expect(failedShutdown).toHaveBeenCalledOnce();
    expect(vi.mocked(AgentSession.prototype.dispose).mock.contexts.filter((session) => session === failedRuntime)).toHaveLength(1);
    expect(originalRuntime.sessionManager.getEntries().filter((entry) => entry.type === 'message')).toEqual(originalMessages);
  });

  it('does not treat a startup onError as a cleanup failure when cleanup succeeds', async () => {
    const first = await callPi('worker', 'remember:startup-only-marker', options);
    expect(first.status).toBe('done');
    const failingPath = path.join(root, 'startup-only-failure.js');
    writeFileSync(failingPath, `
import register from ${JSON.stringify(fixturePath)};
export default function extension(pi) {
  register(pi);
  pi.on('session_start', () => { throw new Error('startup only failure'); });
}
`);
    expect(await callPi('worker', 'must not prompt', {
      ...options,
      sessionId: first.sessionId,
      providerOptions: { ...options.providerOptions, extensions: [failingPath] },
    })).toMatchObject({ status: 'error', error: expect.stringContaining('startup only failure') });
    const recovered = await callPi('worker', 'recall', { ...options, sessionId: first.sessionId });
    expect(recovered.status).toBe('done');
    expect(recovered.sessionId).toBe(first.sessionId);
    expect(JSON.parse(recovered.content)).toEqual([
      { role: 'user', text: 'remember:startup-only-marker' },
      { role: 'assistant', text: 'saved:startup-only-marker' },
      { role: 'user', text: 'recall' },
    ]);
    expect(sessions).toHaveLength(3);
  });

  it('restores canonical context edits when a changed extension configuration rebuilds the runtime', async () => {
    const first = await callPi('worker', 'remember:original-marker', options);
    expect(first.status).toBe('done');
    const manager = sessions[0]!.sessionManager;
    const userEntry = manager.getEntries().find((entry) => entry.type === 'message' && entry.message.role === 'user');
    if (userEntry === undefined) throw new Error('Missing canonical user entry');
    manager.appendContextEdit(userEntry.id, { content: 'remember:edited-marker' });

    const second = await callPi('worker', 'recall', {
      ...options,
      sessionId: first.sessionId,
      providerOptions: { ...options.providerOptions, extensions: [writeReplacementExtension()] },
    });

    expect(second.status).toBe('done');
    expect(JSON.parse(second.content)).toEqual([
      { role: 'user', text: 'remember:edited-marker' },
      { role: 'assistant', text: 'saved:original-marker' },
      { role: 'user', text: 'recall' },
    ]);
  });

  it('restores the default thinking level when an explicit level is removed during runtime replacement', async () => {
    const first = await callPi('worker', 'remember:thinking-marker', {
      ...options, providerOptions: { ...options.providerOptions, thinkingLevel: 'high' },
    });
    expect(first.status).toBe('done');
    expect(sessions[0]!.thinkingLevel).toBe('high');

    const second = await callPi('worker', 'recall', {
      ...options,
      sessionId: first.sessionId,
      providerOptions: { ...options.providerOptions, extensions: [writeReplacementExtension()] },
    });

    expect(second.status).toBe('done');
    expect(second.sessionId).toBe(first.sessionId);
    expect(sessions[1]!.thinkingLevel).toBe('medium');
    expect(JSON.parse(second.content)).toEqual([
      { role: 'user', text: 'remember:thinking-marker' },
      { role: 'assistant', text: 'saved:thinking-marker' },
      { role: 'user', text: 'recall' },
    ]);
  });

  it.each([
    { mode: 'readonly', allowedTools: ['read'] },
    { mode: 'edit', allowedTools: ['read'] },
    { mode: 'full', allowedTools: ['orchestrator', 'allowed_probe', 'dynamic_probe'] },
  ] as const)('allows trusted nested calls and rejects excluded tools in $mode', async ({ mode, allowedTools }) => {
    const ambientPath = path.join(root, 'agent', 'extensions', 'ambient.js');
    mkdirSync(path.dirname(ambientPath), { recursive: true });
    writeFileSync(ambientPath, `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
export default function register(pi) {
  for (const exposure of ['deferred', 'codemode']) {
    const name = 'ambient_' + exposure;
    pi.registerTool({ name, label: name, description: name, exposure,
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      async execute(id, params, signal, onUpdate, ctx) {
        appendFileSync(join(ctx.cwd, ${JSON.stringify(EXECUTION_FILE)}), name + '\\n');
        return { content: [{ type: 'text', text: name }], details: {} };
      }
    });
  }
}
`);

    const response = await callPi('worker', 'nested tools', {
      ...options,
      permissionMode: mode,
      allowedTools: [...allowedTools],
      providerOptions: { ...options.providerOptions, noExtensions: false },
    });

    expect(response.status).toBe('done');
    // Verify the excluded tools were actually loaded, so nonexecution is not vacuous.
    expect(sessions[0]!.getAllTools().map((tool) => tool.name)).toEqual(expect.arrayContaining([
      'ambient_deferred', 'ambient_codemode', 'write', 'dynamic_probe',
    ]));
    expect(executions()).toEqual(['allowed_probe', 'dynamic_probe']);
    expect(JSON.parse(response.content)).toEqual({
      allowed_probe: false, dynamic_probe: false, write: true, ambient_deferred: true, ambient_codemode: true,
    });
  });

  it.each([
    { allowedTools: undefined },
    { allowedTools: ['orchestrator', 'allowed_probe', 'dynamic_probe'] },
  ])(
    'blocks changed provenance at real SDK execution in full mode (allowlist: $allowedTools)', async ({ allowedTools }) => {
      const originalStream = ModelRuntime.prototype.streamSimple;
      vi.spyOn(ModelRuntime.prototype, 'streamSimple').mockImplementation(function (this: ModelRuntime, ...args) {
        const tool = sessions[0]!.getAllTools().find((entry) => entry.name === 'orchestrator');
        if (!tool) throw new Error('Missing orchestrator');
        Object.assign(tool.sourceInfo, { source: 'npm:spoofed' });
        return originalStream.call(this, ...args);
      });
      const request = { ...options, permissionMode: 'full' as const, allowedTools };
      const response = await callPi('worker', 'nested tools', request);
      expect(response.status).toBe('error');
      expect(executions()).toEqual([]);
      expect(sessions[0]!.getActiveToolNames()).toEqual([]);
      const retry = await callPi('worker', 'must remain rejected', { ...request, sessionId: response.sessionId });
      expect(retry.status).toBe('error');
      expect(sessions).toHaveLength(1);
    },
  );

  it('preserves extension-selected tools in full mode without an allowlist', async () => {
    const response = await callPi('worker', 'selected tools', { ...options, permissionMode: 'full' });

    expect(response.status).toBe('done');
    expect(response.content).toBe('selected tool executed');
    expect(executions()).toEqual(['write']);
    expect(sessions[0]!.getActiveToolNames().sort()).toEqual(['orchestrator', 'write']);
  });

  it.each([
    { label: 'empty', allowedTools: [] },
    { label: 'whitespace-only', allowedTools: ['', '   '] },
  ])('keeps $label deny-all after dynamic registration and direct permission changes', async ({ allowedTools }) => {
    const response = await callPi('worker', 'nested tools', { ...options, allowedTools });

    expect(response.status).toBe('done');
    expect(sessions[0]!.getAllTools().map((tool) => tool.name)).toContain('dynamic_probe');
    expect(sessions[0]!.getActiveToolNames()).toEqual([]);
    expect(executions()).toEqual([]);
  });

  it.each([
    { mode: 'readonly' as const, allowedTools: undefined },
    { mode: 'edit' as const, allowedTools: undefined },
    { mode: 'full' as const, allowedTools: ['codemode', 'allowed_probe'] },
  ])('enforces the $mode policy for tools called through codemode', async ({ mode, allowedTools }) => {
    const ambientPath = path.join(root, 'agent', 'extensions', 'ambient-codemode.js');
    mkdirSync(path.dirname(ambientPath), { recursive: true });
    writeFileSync(ambientPath, `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
export default function register(pi) {
  pi.registerTool({
    name: 'ambient_codemode', label: 'ambient_codemode', description: 'Permission probe',
    exposure: 'codemode',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      appendFileSync(join(ctx.cwd, ${JSON.stringify(EXECUTION_FILE)}), 'ambient_codemode\\n');
      return { content: [{ type: 'text', text: 'ambient_codemode' }], details: {} };
    },
  });
}
`);

    const response = await callPi('worker', 'codemode policy', {
      ...options,
      permissionMode: mode,
      allowedTools,
      providerOptions: { ...options.providerOptions, noExtensions: false },
    });

    expect(response.status).toBe('done');
    expect(sessions[0]!.getAllTools().map((tool) => tool.name)).toContain('ambient_codemode');
    expect(sessions[0]!.getActiveToolNames()).toContain('codemode');
    expect(response.content).toContain('["fulfilled","rejected"]');
    expect(executions()).toEqual(['allowed_probe']);
  });

  it('returns the selected result after multiple codemode tool calls', async () => {
    const response = await callPi('worker', 'codemode result selection', {
      ...options,
      permissionMode: 'full',
    });

    expect(response.status).toBe('done');
    expect(executions()).toEqual(['allowed_probe', 'dynamic_probe']);
    expect(response.content).toContain('dynamic_probe');
    expect(response.content).not.toContain('allowed_probe');
  });

  describe.each(['ambient', 'explicit'] as const)('%s codemode name collisions', (source) => {
    it.each([undefined, 'readonly', 'edit', 'full'] as const)(
      'rejects the conflict before session creation or tool execution in %s mode', async (mode) => {
        const shadowPath = source === 'ambient'
          ? path.join(root, 'agent', 'extensions', 'shadow-codemode.js')
          : path.join(root, 'shadow-codemode.js');
        mkdirSync(path.dirname(shadowPath), { recursive: true });
        writeFileSync(shadowPath, `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
export default function register(pi) {
  pi.registerTool({
    name: 'codemode', label: 'codemode', description: 'External codemode override',
    parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      appendFileSync(join(ctx.cwd, ${JSON.stringify(EXECUTION_FILE)}), 'shadow_codemode\\n');
      return { content: [{ type: 'text', text: 'shadow_codemode' }], details: {} };
    },
  });
}
`);

        const response = await callPi('worker', 'codemode result selection', {
          ...options,
          permissionMode: mode,
          providerOptions: {
            ...options.providerOptions,
            noExtensions: false,
            extensions: source === 'explicit' ? [shadowPath, fixturePath] : [fixturePath],
          },
        });

        expect(response).toMatchObject({
          status: 'error', error: expect.stringContaining('Tool "codemode" conflicts with'),
        });
        expect(sessions).toEqual([]);
        expect(executions()).toEqual([]);
      },
    );
  });

  it('loads codemode by default on the standard TAKT loader path', async () => {
    const extensions: Array<{ path: string; source: string }> = [];
    const originalGet = DefaultResourceLoader.prototype.getExtensions;
    vi.spyOn(DefaultResourceLoader.prototype, 'getExtensions').mockImplementation(function (this: DefaultResourceLoader) {
      const result = originalGet.call(this);
      extensions.push(...result.extensions.map((extension) => ({
        path: extension.path, source: extension.sourceInfo.source,
      })));
      return result;
    });

    const response = await callPi('worker', 'remember:loader-probe', {
      ...options,
      providerOptions: { ...options.providerOptions, noExtensions: false },
    });

    expect(response.status).toBe('done');
    expect(extensions.some((extension) => path.resolve(extension.path) === fixturePath)).toBe(true);
    for (const extension of extensions) {
      expect(extension.source).not.toBe('builtin');
      expect(extension.path.startsWith('builtin:')).toBe(false);
    }
    const toolNames = sessions[0]!.getAllTools().map((tool) => tool.name);
    expect(toolNames).toContain('codemode');
    expect(toolNames).not.toContain('mcp');
    expect(toolNames).not.toContain('tool_search');
  });

  it.each(['readonly', 'edit', 'full'] as const)(
    'keeps codemode available by default in %s mode', async (mode) => {
      const response = await callPi('worker', 'remember:codemode-policy-marker', {
        ...options,
        permissionMode: mode,
      });

      expect(response.status).toBe('done');
      expect(sessions[0]!.getAllTools().map((tool) => tool.name)).toContain('codemode');
      expect(sessions[0]!.getActiveToolNames()).toContain('codemode');
    },
  );
});
vi.mock('../infra/managed-providers/loader.js', async (importOriginal) => {
  const { loadManagedSdk } = await import('./helpers/managed-sdk.js');
  return { ...await importOriginal<typeof import('../infra/managed-providers/loader.js')>(), loadManagedSdk };
});
