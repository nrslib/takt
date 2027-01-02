vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  interface Deferred {
    promise: Promise<void>;
    resolve: () => void;
  }

  interface SessionState {
    requestedId: string;
    instanceId: string;
    gate: Deferred;
    listener?: (event: unknown) => void;
    promptRejects: boolean;
    abortGate?: Deferred;
    shutdownRejects: boolean;
    shutdownGate?: Deferred;
    disposed: boolean;
    currentThinkingLevel: string;
    thinkingLevels: string[];
    promptThinkingLevels: string[];
    modelApplications: string[];
    promptCount: number;
  }

  function deferred(): Deferred {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  let sequence = 0;
  const states: SessionState[] = [];
  const events: string[] = [];
  const started = new Set<string>();
  let loadedExtensions: Array<{ path: string }> = [];

  function extensionsFromLoaderOptions(options: unknown): Array<{ path: string }> {
    const paths = (options as { additionalExtensionPaths?: unknown }).additionalExtensionPaths;
    if (!Array.isArray(paths)) {
      return [];
    }
    return paths
      .filter((extensionPath): extensionPath is string => typeof extensionPath === 'string')
      .map((extensionPath) => ({
        path: extensionPath,
        resolvedPath: extensionPath,
        sourceInfo: {
          path: extensionPath,
          source: extensionPath,
          scope: 'temporary' as const,
          origin: 'top-level' as const,
        },
        tools: new Map(),
      }));
  }

  const createAgentSession = vi.fn(/** Creates a fake SDK runtime with observable lease and shutdown gates. */ async (options: {
    sessionManager: { requestedId?: string };
  }) => {
    const requestedId = options.sessionManager.requestedId ?? `anonymous-${sequence + 1}`;
    const instanceId = `${requestedId}-${++sequence}`;
    const state: SessionState = {
      requestedId,
      instanceId,
      gate: deferred(),
      promptRejects: false,
      shutdownRejects: false,
      disposed: false,
      currentThinkingLevel: 'medium',
      thinkingLevels: [],
      promptThinkingLevels: [],
      modelApplications: [],
      promptCount: 0,
    };
    states.push(state);

    const session = {
      sessionId: requestedId,
      model: { provider: 'test', id: 'model' },
      messages: [],
      setActiveToolsByName: vi.fn(),
      setModel: vi.fn(async (model: { provider: string; id: string }) => {
        state.modelApplications.push(`${model.provider}/${model.id}`);
        session.model = model;
      }),
      setThinkingLevel: vi.fn((level: string) => {
        state.currentThinkingLevel = level;
        state.thinkingLevels.push(level);
      }),
      getAllTools: vi.fn(/** Returns fresh original builtin provenance for each registry inspection. */ () => [
        { name: 'read', sourceInfo: { path: 'builtin:read', source: 'builtin' } },
        { name: 'grep', sourceInfo: { path: 'builtin:grep', source: 'builtin' } },
        { name: 'find', sourceInfo: { path: 'builtin:find', source: 'builtin' } },
        { name: 'ls', sourceInfo: { path: 'builtin:ls', source: 'builtin' } },
        { name: 'edit', sourceInfo: { path: 'builtin:edit', source: 'builtin' } },
        { name: 'write', sourceInfo: { path: 'builtin:write', source: 'builtin' } },
        { name: 'bash', sourceInfo: { path: '<sdk:bash>', source: 'sdk' } },
      ]),
      bindExtensions: vi.fn(async () => undefined),
      dispose: vi.fn(() => {
        state.disposed = true;
        events.push(`dispose:${instanceId}`);
      }),
      hasExtensionHandlers: vi.fn(() => true),
      extensionRunner: {
        emit: vi.fn(async () => {
          events.push(`shutdown:start:${instanceId}`);
          await state.shutdownGate?.promise;
          events.push(`shutdown:end:${instanceId}`);
          if (state.shutdownRejects) {
            throw new Error('shutdown failed');
          }
        }),
      },
      subscribe: vi.fn((listener: (event: unknown) => void) => {
        state.listener = listener;
        return () => {
          state.listener = undefined;
        };
      }),
      prompt: vi.fn(async () => {
        state.promptCount += 1;
        state.promptThinkingLevels.push(state.currentThinkingLevel);
        started.add(instanceId);
        await state.gate.promise;
        if (state.promptRejects) {
          throw new Error('prompt failed');
        }
        state.listener?.({
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `response:${instanceId}` }],
            stopReason: 'stop',
          },
        });
      }),
      abort: vi.fn(async () => {
        events.push(`abort:start:${instanceId}`);
        await state.abortGate?.promise;
        events.push(`abort:end:${instanceId}`);
      }),
      getLastAssistantText: vi.fn(() => `response:${instanceId}`),
    };

    return {
      session,
      extensionsResult: {
        extensions: loadedExtensions,
        errors: [],
        runtime: {
          pendingProviderRegistrations: [],
          pendingNativeProviderRegistrations: [],
        },
      },
    };
  });

  return {
    reset: () => {
      sequence = 0;
      states.length = 0;
      events.length = 0;
      started.clear();
      loadedExtensions = [];
    },
    createAgentSession,
    modelRuntimeCreate: vi.fn(async () => ({
      getModel: vi.fn((provider: string, id: string) => ({ provider, id })),
      getModels: vi.fn(() => [{ provider: 'test', id: 'model' }]),
      registerProvider: vi.fn(),
      registerNativeProvider: vi.fn(),
      streamSimple: vi.fn(),
    })),
    resourceLoader: vi.fn(function (options: unknown) {
      loadedExtensions = extensionsFromLoaderOptions(options);
      return {
        reload: vi.fn(async () => undefined),
        getExtensions: vi.fn(() => ({
          extensions: loadedExtensions,
          errors: [],
          runtime: {
            pendingProviderRegistrations: [],
            pendingNativeProviderRegistrations: [],
          },
        })),
      };
    }),
    packageManagerConstructor: vi.fn(function () {
      return {
        resolveExtensionSources: vi.fn(async (sources: readonly string[]) => ({
          extensions: sources.map((source) => ({ enabled: true, path: source })),
          skills: [],
          prompts: [],
          themes: [],
        })),
      };
    }),
    sessionManager: {
      inMemory: vi.fn((_cwd: string, options?: { id?: string }) => ({ requestedId: options?.id })),
    },
    settingsManagerInMemory: vi.fn(() => ({})),
    createBashToolDefinition: vi.fn((_cwd: string, _options?: {
      spawnHook(context: { env: NodeJS.ProcessEnv }): { env: NodeJS.ProcessEnv };
    }) => ({ name: 'bash' })),
    getAgentDir: vi.fn(() => path.join(tmpdir(), 'pi-cache-agent-test')),
    states,
    events,
    started,
    latestState: (requestedId: string) => [...states].reverse().find((state) => state.requestedId === requestedId),
    holdShutdown: (requestedId: string) => {
      const state = [...states].reverse().find((candidate) => candidate.requestedId === requestedId);
      if (state === undefined) {
        throw new Error(`Missing session state for ${requestedId}`);
      }
      const gate = deferred();
      state.shutdownGate = gate;
      return gate;
    },
    holdAbort: (requestedId: string) => {
      const state = [...states].reverse().find((candidate) => candidate.requestedId === requestedId);
      if (state === undefined) {
        throw new Error(`Missing session state for ${requestedId}`);
      }
      const gate = deferred();
      state.abortGate = gate;
      return gate;
    },
    releaseLatest: (requestedId: string) => {
      const state = [...states].reverse().find((candidate) => candidate.requestedId === requestedId);
      if (state === undefined) {
        throw new Error(`Missing session state for ${requestedId}`);
      }
      state.gate.resolve();
    },
  };
});

vi.mock('@earendil-works/pi-coding-agent', () => ({
  createBashToolDefinition: mocks.createBashToolDefinition,
  createCodemodeExtension: vi.fn(() => () => undefined),
  createAgentSession: mocks.createAgentSession,
  DefaultPackageManager: mocks.packageManagerConstructor,
  DefaultResourceLoader: mocks.resourceLoader,
  getAgentDir: mocks.getAgentDir,
  ModelRuntime: { create: mocks.modelRuntimeCreate },
  SessionManager: mocks.sessionManager,
  SettingsManager: { inMemory: mocks.settingsManagerInMemory },
}));

vi.mock('@earendil-works/pi-ai', () => ({
  PI_AI_VERSION: '1.10.0',
  InMemoryCredentialStore: class {
    async modify(_providerId: string, action: (current: undefined) => Promise<unknown>) {
      return action(undefined);
    }
  },
  InMemoryModelsStore: class {},
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  readFile: vi.fn().mockRejectedValue(Object.assign(new Error('No fixture credentials'), { code: 'ENOENT' })),
}));

import { callPi } from '../infra/pi/client.js';
import * as managedSdkLoader from '../infra/managed-providers/loader.js';
import * as managedMessages from '../infra/managed-providers/messages.js';
import type { PiCallOptions } from '../infra/pi/types.js';
import { createWorkflowStepDeadline } from '../core/workflow/engine/step-deadline.js';
import { withExecutionEnvironment } from '../shared/utils/execution-env.js';

/** Builds deterministic cache options without external model or file discovery. */
function options(sessionId: string) {
  return {
    cwd: path.join(tmpdir(), 'takt-pi-cache-project'),
    sessionId,
    model: 'test/model',
  };
}

describe('Pi SDK session cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.reset();
    mocks.getAgentDir.mockReturnValue(path.join(tmpdir(), 'pi-cache-agent-test'));
  });

  it('recreates the same session for account changes and passes the current credentials to its shell', async () => {
    const sessionId = 'github-account-cache';
    const tokens = ['fixture-pi-account-a', 'fixture-pi-account-b', 'fixture-pi-account-a'];
    for (const [index, token] of tokens.entries()) {
      await withExecutionEnvironment({ GH_TOKEN: token, GITHUB_TOKEN: token }, async () => {
        const pending = callPi('worker', 'inspect assigned account', options(sessionId));
        await vi.waitFor(() => expect(mocks.states).toHaveLength(index + 1));
        const hook = mocks.createBashToolDefinition.mock.calls[index]![1]!.spawnHook;
        const child = hook({ env: { GH_TOKEN: 'ambient-pi-account', GITHUB_TOKEN: 'ambient-pi-account' } });
        expect(child.env).toMatchObject({ GH_TOKEN: token, GITHUB_TOKEN: token });
        mocks.releaseLatest(sessionId);
        expect((await pending).status).toBe('done');
      });
    }
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(3);
    expect(mocks.states.map(state => state.disposed)).toEqual([true, true, false]);
  });

  it('continues the same cached session after the current managed SDK generation changes', async () => {
    const sdk = await managedSdkLoader.loadManagedSdk('pi');
    const loader = vi.spyOn(managedSdkLoader, 'loadManagedSdk').mockResolvedValue({ ...sdk, directory: '/test/managed/pi-generation-first' });
    const warning = vi.spyOn(managedMessages, 'warnStaleProvider').mockImplementation(() => undefined);
    try {
      const first = callPi('worker', 'first', options('generation-owned-session'));
      await vi.waitFor(() => expect(mocks.started.size).toBe(1));
      mocks.releaseLatest('generation-owned-session');
      expect((await first).status).toBe('done');
      loader.mockResolvedValue({ ...sdk, directory: '/test/managed/pi-generation-next' });
      expect((await callPi('worker', 'continue', options('generation-owned-session'))).status).toBe('done');
      expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
      expect(mocks.latestState('generation-owned-session')!.promptCount).toBe(2);
      expect(warning).toHaveBeenCalledWith('pi');
    } finally {
      warning.mockRestore();
      loader.mockRestore();
    }
  });

  it('retains the global idle session limit across managed SDK generations', async () => {
    const sdk = await managedSdkLoader.loadManagedSdk('pi');
    const loader = vi.spyOn(managedSdkLoader, 'loadManagedSdk');
    try {
      for (let index = 0; index < 65; index += 1) {
        loader.mockResolvedValue({ ...sdk, directory: `/test/managed/pi-generation-limit-${index}` });
        const id = `generation-limit-session-${index}`;
        const pending = callPi('worker', 'work', options(id));
        await vi.waitFor(() => expect(mocks.latestState(id)).toBeDefined());
        mocks.releaseLatest(id);
        expect((await pending).status).toBe('done');
      }
      await vi.waitFor(() => expect(mocks.states.filter((state) => !state.disposed).length).toBeLessThanOrEqual(64));
    } finally {
      loader.mockRestore();
    }
  });

  it('reuses a cached session when only the configured thinking level changes', async () => {
    const sessionId = 'thinking-level-cache';
    const first = callPi('worker', 'use low reasoning', {
      ...options(sessionId),
      providerOptions: { thinkingLevel: 'low' },
    });

    await vi.waitFor(() => expect(mocks.started.size).toBe(1));
    const firstState = mocks.latestState(sessionId)!;
    mocks.releaseLatest(sessionId);
    expect((await first).status).toBe('done');

    const second = callPi('worker', 'use high reasoning', {
      ...options(sessionId),
      providerOptions: { thinkingLevel: 'high' },
    });

    await vi.waitFor(() => expect(
      mocks.states.reduce((promptCount, state) => promptCount + state.promptCount, 0),
    ).toBe(2));
    mocks.releaseLatest(sessionId);

    expect((await second).status).toBe('done');
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
    expect(firstState.thinkingLevels.slice(-2)).toEqual(['low', 'high']);
    expect(firstState.promptThinkingLevels).toEqual(['low', 'high']);
  });

  it('reuses a cached session when thinking level is the only configured option', async () => {
    const sessionId = 'thinking-level-only-cache';
    const first = callPi('worker', 'use the default reasoning', options(sessionId));

    await vi.waitFor(() => expect(mocks.started.size).toBe(1));
    const firstState = mocks.latestState(sessionId)!;
    mocks.releaseLatest(sessionId);
    expect((await first).status).toBe('done');

    const second = callPi('worker', 'use high reasoning', {
      ...options(sessionId),
      providerOptions: { thinkingLevel: 'high' },
    });

    await vi.waitFor(() => expect(
      mocks.states.reduce((promptCount, state) => promptCount + state.promptCount, 0),
    ).toBe(2));
    mocks.releaseLatest(sessionId);

    expect((await second).status).toBe('done');
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
    expect(firstState.promptThinkingLevels).toEqual(['medium', 'high']);
  });

  it('restores the SDK default when an explicit thinking level becomes unset', async () => {
    const sessionId = 'thinking-level-reset-cache';
    const first = callPi('worker', 'use high reasoning', {
      ...options(sessionId),
      providerOptions: { thinkingLevel: 'high' },
    });

    await vi.waitFor(() => expect(mocks.started.size).toBe(1));
    const firstState = mocks.latestState(sessionId)!;
    mocks.releaseLatest(sessionId);
    expect((await first).status).toBe('done');

    const second = callPi('worker', 'use the SDK default', options(sessionId));

    await vi.waitFor(() => expect(
      mocks.states.reduce((promptCount, state) => promptCount + state.promptCount, 0),
    ).toBe(2));
    mocks.releaseLatest(sessionId);

    expect((await second).status).toBe('done');
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
    expect(firstState.promptThinkingLevels).toEqual(['high', 'medium']);
  });

  it('rebuilds the runtime and applies current thinking when a resource option changes', async () => {
    const sessionId = 'resource-option-cache';
    const first = callPi('worker', 'include skills', {
      ...options(sessionId),
      providerOptions: { noSkills: false, thinkingLevel: 'low' },
    });

    await vi.waitFor(() => expect(mocks.started.size).toBe(1));
    const firstState = mocks.latestState(sessionId)!;
    mocks.releaseLatest(sessionId);
    expect((await first).status).toBe('done');

    const second = callPi('worker', 'exclude skills', {
      ...options(sessionId),
      providerOptions: { noSkills: true, thinkingLevel: 'high' },
    });

    await vi.waitFor(() => expect(
      mocks.states.filter((state) => state.requestedId === sessionId),
    ).toHaveLength(2));
    const secondState = mocks.latestState(sessionId)!;
    mocks.releaseLatest(sessionId);

    expect((await second).status).toBe('done');
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(2);
    expect(firstState.promptThinkingLevels).toEqual(['low']);
    expect(secondState.promptThinkingLevels).toEqual(['high']);
  });

  it('rebuilds the extension runtime and disposes the previous runtime', async () => {
    const sessionId = 'extension-configuration-cache';
    const first = callPi('worker', 'use the first extension', {
      ...options(sessionId),
      providerOptions: { extensions: ['./first-extension.ts'] },
    });

    await vi.waitFor(() => expect(mocks.started.size).toBe(1));
    const firstState = mocks.latestState(sessionId)!;
    mocks.releaseLatest(sessionId);
    expect((await first).status).toBe('done');

    const second = callPi('worker', 'use the second extension', {
      ...options(sessionId),
      providerOptions: { extensions: ['./second-extension.ts'] },
    });

    await vi.waitFor(() => expect(
      mocks.states.filter((state) => state.requestedId === sessionId),
    ).toHaveLength(2));
    const secondState = mocks.latestState(sessionId)!;
    mocks.releaseLatest(sessionId);

    expect((await second).status).toBe('done');
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(2);
    expect(firstState.disposed).toBe(true);
    expect(secondState.disposed).toBe(false);
  });

  it('serializes extension changes behind the active turn and waits for old runtime shutdown', async () => {
    const sessionId = 'serialized-extension-replacement';
    const first = callPi('worker', 'first extension', {
      ...options(sessionId),
      providerOptions: { extensions: ['./first-extension.ts'], thinkingLevel: 'low' },
    });
    await vi.waitFor(() => expect(mocks.started.size).toBe(1));
    const firstState = mocks.latestState(sessionId)!;
    const shutdownGate = mocks.holdShutdown(sessionId);
    const controller = new AbortController();
    const second = callPi('worker', 'second extension', {
      ...options(sessionId),
      model: 'test/second-model',
      abortSignal: controller.signal,
      providerOptions: { extensions: ['./second-extension.ts'], thinkingLevel: 'high' },
    });

    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mocks.states).toHaveLength(1);
      expect(firstState.disposed).toBe(false);
      firstState.gate.resolve();
      await vi.waitFor(() => expect(mocks.events).toContain(`shutdown:start:${firstState.instanceId}`));
      expect(mocks.started.size).toBe(1);
      shutdownGate.resolve();
      await vi.waitFor(() => expect(mocks.started.size).toBe(2));
      mocks.releaseLatest(sessionId);

      expect((await first).status).toBe('done');
      expect((await second).status).toBe('done');
      const secondState = mocks.latestState(sessionId)!;
      expect(firstState.promptThinkingLevels).toEqual(['low']);
      expect(secondState.promptThinkingLevels).toEqual(['high']);
      expect(secondState.modelApplications).toEqual(['test/second-model']);
      expect(mocks.events.filter((event) => event === `dispose:${firstState.instanceId}`)).toHaveLength(1);
    } finally {
      firstState.gate.resolve();
      shutdownGate.resolve();
      for (const state of mocks.states) state.gate.resolve();
      controller.abort('test cleanup');
      await Promise.all([first, second]);
    }
  });

  it.each([false, true])('does not replace or reuse a runtime whose shutdown failed (signal: %s)', async (withSignal) => {
    const sessionId = `failed-replacement-shutdown-${withSignal}`;
    const initial = { ...options(sessionId), providerOptions: { extensions: ['./first-extension.ts'] } };
    const first = callPi('worker', 'first', initial);
    await vi.waitFor(() => expect(mocks.started.size).toBe(1));
    const state = mocks.latestState(sessionId)!;
    state.gate.resolve();
    expect((await first).status).toBe('done');
    state.shutdownRejects = true;
    const replacement = callPi('worker', 'replacement', {
      ...initial,
      ...(withSignal ? { abortSignal: new AbortController().signal } : {}),
      providerOptions: { extensions: ['./second-extension.ts'] },
    });
    let response: Awaited<typeof replacement> | undefined;
    void replacement.then((value) => { response = value; });
    try {
      await vi.waitFor(() => expect(response !== undefined || mocks.states.length > 1).toBe(true));
      for (const session of mocks.states) session.gate.resolve();
      expect(await replacement).toMatchObject({ status: 'error', error: expect.stringContaining('shutdown failed') });
      expect(await callPi('worker', 'return to the original configuration', initial)).toMatchObject({
        status: 'error', error: expect.stringContaining('shutdown failed'),
      });
      expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
      expect(state.promptCount).toBe(1);
      expect(mocks.events.filter((event) => event === `dispose:${state.instanceId}`)).toHaveLength(1);
    } finally {
      for (const session of mocks.states) session.gate.resolve();
      await replacement;
    }
  });

  it.each(['extensions', 'repeat', 'resources', 'systemPrompt', 'environment', 'agentDir'])('releases an aborted %s replacement and following calls while shutdown is pending', async (change) => {
    const sessionId = `aborted-replacement-${change}`;
    const initial: PiCallOptions = {
      ...options(sessionId),
      systemPrompt: 'A',
      childProcessEnv: { PI_TEST_MARKER: 'A' },
      providerOptions: { extensions: ['./first-extension.ts'], noSkills: false },
    };
    const first = callPi('worker', 'first', {
      ...initial,
    });
    await vi.waitFor(() => expect(mocks.started.size).toBe(1));
    const state = mocks.latestState(sessionId)!;
    const shutdown = mocks.holdShutdown(sessionId);
    const controller = new AbortController();
    const changed: PiCallOptions = { ...initial };
    if (change === 'extensions' || change === 'repeat') {
      changed.providerOptions = { ...initial.providerOptions, extensions: ['./second-extension.ts'] };
    } else if (change === 'resources') {
      changed.providerOptions = { ...initial.providerOptions, noSkills: true };
    } else if (change === 'systemPrompt') {
      changed.systemPrompt = 'B';
    } else if (change === 'environment') {
      changed.childProcessEnv = { PI_TEST_MARKER: 'B' };
    } else {
      mocks.getAgentDir.mockReturnValue(path.join(tmpdir(), 'pi-cache-agent-test-B'));
    }
    const replacement = callPi('worker', 'replacement', {
      ...changed,
      abortSignal: controller.signal,
    });
    const queued = callPi('worker', 'already queued', changed);
    let queuedResponse: Awaited<typeof queued> | undefined;
    void queued.then((result) => { queuedResponse = result; });
    let later: ReturnType<typeof callPi> | undefined;
    let response: Awaited<typeof replacement> | undefined;
    void replacement.then((result) => { response = result; });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      state.gate.resolve();
      await vi.waitFor(() => expect(mocks.events).toContain(`shutdown:start:${state.instanceId}`));
      expect(response).toBeUndefined();
      expect(state.disposed).toBe(false);
      controller.abort('cancelled during replacement');
      await vi.waitFor(() => expect(response).toBeDefined(), { timeout: 200 });
      expect(response).toMatchObject({ status: 'error', failureCategory: 'external_abort' });
      expect(response?.error).toContain('cancelled during replacement');
      expect(mocks.states).toHaveLength(1);
      expect(state.promptCount).toBe(1);
      expect(state.disposed).toBe(false);
      await vi.waitFor(() => expect(queuedResponse).toBeDefined(), { timeout: 200 });
      expect(queuedResponse?.status).toBe('error');
      later = callPi('worker', 'after retirement', changed);
      await vi.waitFor(() => expect(mocks.states).toHaveLength(2));
      const laterState = mocks.latestState(sessionId)!;
      expect(laterState.instanceId).not.toBe(state.instanceId);
      laterState.gate.resolve();
      expect((await later).status).toBe('done');
    } finally {
      shutdown.resolve();
      controller.abort('test cleanup');
      for (const session of mocks.states) session.gate.resolve();
      await Promise.all([first, replacement, queued, later]);
    }
    expect(mocks.events.filter((event) => event === `shutdown:start:${state.instanceId}`)).toHaveLength(1);
    expect(mocks.events.filter((event) => event === `dispose:${state.instanceId}`)).toHaveLength(1);
    expect(mocks.states).toHaveLength(2);
    expect(state.promptCount).toBe(1);
  });

  it('returns part_timeout at the real inactivity deadline during replacement shutdown', async () => {
    const sessionId = 'replacement-inactivity-timeout';
    const first = callPi('worker', 'first', {
      ...options(sessionId), providerOptions: { extensions: ['./first-extension.ts'] },
    });
    await vi.waitFor(() => expect(mocks.started.size).toBe(1));
    const state = mocks.latestState(sessionId)!;
    const shutdown = mocks.holdShutdown(sessionId);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const deadline = createWorkflowStepDeadline('pi', { pi: { guards: { callTimeoutMs: 60_000 } } }, undefined);
    const replacement = callPi('worker', 'replacement', {
      ...options(sessionId), providerOptions: { extensions: ['./second-extension.ts'] },
      abortSignal: deadline.signal, onActivity: deadline.recordActivity,
    });
    let response: Awaited<typeof replacement> | undefined;
    void replacement.then((result) => { response = result; });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      state.gate.resolve();
      await vi.waitFor(() => expect(mocks.events).toContain(`shutdown:start:${state.instanceId}`));
      deadline.recordActivity();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(deadline.signal.aborted).toBe(false);
      expect(response).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      vi.useRealTimers();
      await vi.waitFor(() => expect(response).toBeDefined(), { timeout: 200 });
      expect(response).toMatchObject({ status: 'error', failureCategory: 'part_timeout' });
      expect(response?.error).toContain('Part timeout after 60000ms');
      expect(mocks.states).toHaveLength(1);
      expect(state.disposed).toBe(false);
    } finally {
      deadline.dispose();
      vi.useRealTimers();
      shutdown.resolve();
      await Promise.all([first, replacement]);
    }
    expect(mocks.events.filter((event) => event === `shutdown:start:${state.instanceId}`)).toHaveLength(1);
    expect(mocks.events.filter((event) => event === `dispose:${state.instanceId}`)).toHaveLength(1);
    expect(state.promptCount).toBe(1);
  });

  it('keeps a literal colon-containing model ID when a session is reused', async () => {
    const sessionId = 'literal-colon-model-cache';
    const first = callPi('worker', 'use the literal model ID', {
      ...options(sessionId),
      model: 'test/model:high',
    });

    await vi.waitFor(() => expect(mocks.started.size).toBe(1));
    const state = mocks.latestState(sessionId)!;
    mocks.releaseLatest(sessionId);
    expect((await first).status).toBe('done');

    const second = await callPi('worker', 'reuse the literal model ID', {
      ...options(sessionId),
      model: 'test/model:high',
    });

    expect(second.status).toBe('done');
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
    expect(state.modelApplications).toEqual(['test/model:high']);
    expect(state.promptThinkingLevels).toEqual(['medium', 'medium']);
    expect(state.thinkingLevels).toEqual([]);
  });

  it('applies an explicit thinking option on every turn of a reused session', async () => {
    const sessionId = 'explicit-thinking-level-cache';
    const first = callPi('worker', 'use explicit low reasoning', {
      ...options(sessionId),
      providerOptions: { thinkingLevel: 'low' },
    });

    await vi.waitFor(() => expect(mocks.started.size).toBe(1));
    const state = mocks.latestState(sessionId)!;
    mocks.releaseLatest(sessionId);
    expect((await first).status).toBe('done');
    const thinkingLevelApplicationsAfterFirstTurn = state.thinkingLevels.length;

    const second = await callPi('worker', 'use a literal colon-containing model ID', {
      ...options(sessionId),
      model: 'test/model:high',
      providerOptions: { thinkingLevel: 'low' },
    });

    expect(second.status).toBe('done');
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
    expect(state.thinkingLevels.slice(thinkingLevelApplicationsAfterFirstTurn)).toEqual(['low']);
    expect(state.promptThinkingLevels).toEqual(['low', 'low']);
    expect(state.modelApplications).toEqual(['test/model:high']);
  });

  it('retires an aborted session before releasing its lock', async () => {
    const controller = new AbortController();
    const first = callPi('worker', 'first', {
      ...options('abort-session'),
      abortSignal: controller.signal,
    });

    await vi.waitFor(() => expect(mocks.started.size).toBe(1));
    const firstState = mocks.latestState('abort-session')!;
    const abortGate = mocks.holdAbort('abort-session');
    controller.abort(new Error('deadline reached'));

    await vi.waitFor(() => expect(mocks.events).toContain(`abort:start:${firstState.instanceId}`));
    const second = callPi('worker', 'second', options('abort-session'));
    await vi.waitFor(() => expect(mocks.states.filter((state) => state.requestedId === 'abort-session')).toHaveLength(2));

    let firstSettled = false;
    void first.then(() => {
      firstSettled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(firstSettled).toBe(false);

    abortGate.resolve();
    expect((await first).status).toBe('error');
    mocks.releaseLatest('abort-session');
    expect((await second).status).toBe('done');
    expect(mocks.events.indexOf(`abort:end:${firstState.instanceId}`)).toBeLessThan(
      mocks.events.indexOf(`dispose:${firstState.instanceId}`),
    );
  });

  it('abort cleanupがハングしても有限時間で呼び出しを解放する', async () => {
    let releaseAbort: (() => void) | undefined;
    try {
      const controller = new AbortController();
      const first = callPi('worker', 'first', {
        ...options('abort-timeout-session'),
        abortSignal: controller.signal,
      });

      await vi.waitFor(() => expect(mocks.started.size).toBe(1));
      const state = mocks.latestState('abort-timeout-session')!;
      const abortGate = mocks.holdAbort('abort-timeout-session');
      releaseAbort = abortGate.resolve;
      vi.useFakeTimers();
      controller.abort(new Error('deadline reached'));

      for (let attempt = 0; attempt < 20 && vi.getTimerCount() === 0; attempt += 1) {
        await Promise.resolve();
      }
      expect(mocks.events).toContain(`abort:start:${state.instanceId}`);

      await vi.advanceTimersByTimeAsync(30_000);
      expect((await first).status).toBe('error');
    } finally {
      releaseAbort?.();
      vi.useRealTimers();
    }
  });

  it('converges to the idle cache limit after 65 active sessions finish', async () => {
    const sessionIds = Array.from({ length: 65 }, (_, index) => `cache-session-${index}`);
    const calls = sessionIds.map((sessionId) => callPi('worker', 'work', options(sessionId)));

    await vi.waitFor(() => expect(mocks.started.size).toBe(65), { timeout: 10_000 });
    expect(mocks.states.some((state) => state.disposed)).toBe(false);

    const evictedId = sessionIds[0]!;
    const evictedState = mocks.latestState(evictedId)!;
    evictedState.promptRejects = true;
    evictedState.shutdownRejects = true;
    const shutdownGate = mocks.holdShutdown(evictedId);
    mocks.releaseLatest(evictedId);

    expect((await calls[0]!).status).toBe('error');
    await vi.waitFor(() => expect(mocks.events).toContain(`shutdown:start:${evictedState.instanceId}`));
    expect(evictedState.disposed).toBe(false);

    const createCountBeforeRecreation = mocks.createAgentSession.mock.calls.length;
    const recreated = callPi('worker', 'recreate while shutdown is pending', options(evictedId));
    await vi.waitFor(() => expect(mocks.createAgentSession).toHaveBeenCalledTimes(createCountBeforeRecreation + 1));
    const recreatedState = mocks.latestState(evictedId)!;
    mocks.releaseLatest(evictedId);
    expect((await recreated).status).toBe('done');
    await vi.waitFor(() => expect(recreatedState.disposed).toBe(true));

    shutdownGate.resolve();
    await vi.waitFor(() => expect(evictedState.disposed).toBe(true));
    expect(mocks.events.indexOf(`shutdown:start:${evictedState.instanceId}`)).toBeLessThan(
      mocks.events.indexOf(`shutdown:end:${evictedState.instanceId}`),
    );
    expect(mocks.events.indexOf(`shutdown:end:${evictedState.instanceId}`)).toBeLessThan(
      mocks.events.indexOf(`dispose:${evictedState.instanceId}`),
    );
    expect(mocks.states.filter((state) => state.disposed)).toHaveLength(2);

    for (const sessionId of sessionIds.slice(1)) {
      mocks.releaseLatest(sessionId);
    }
    const remaining = await Promise.all(calls.slice(1));
    expect(remaining.every((response) => response.status === 'done')).toBe(true);
    expect(mocks.states.filter((state) => state.disposed)).toHaveLength(2);

    const retainedId = sessionIds[1]!;
    const createCountBeforeReuse = mocks.createAgentSession.mock.calls.length;
    expect((await callPi('worker', 'reuse', options(retainedId))).status).toBe('done');
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(createCountBeforeReuse);
  });
});
