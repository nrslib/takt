import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDeepSeekTestModules } from './helpers/deepseek-managed-sdk.js';
const managedTestModules = await loadDeepSeekTestModules();
vi.mock('../infra/deepseek-harness/managed-package.js', async (importOriginal) => {
  const managed = await importOriginal<typeof import('../infra/deepseek-harness/managed-package.js')>();
  return {
    ...managed,
    loadManagedDeepSeekHarnessModules: async () => ({
      directory: managedTestModules.directory,
      sdk: testSdk,
      llm: managedTestModules.llm,
    }),
  };
});

const runtimeBehavior = vi.hoisted(() => ({
  startError: undefined as unknown,
  runError: undefined as unknown,
  closeError: undefined as unknown,
  notifications: [] as unknown[],
  finalResponse: 'ok',
  startCount: 0,
  runCount: 0,
  runRequests: [] as Array<{ prompt: string; sessionId: string | undefined }>,
  closeCount: 0,
  instanceCount: 0,
  uniqueSessions: false,
  confirmedExit: false,
  cleanupReceipts: [] as string[],
  environments: [] as NodeJS.ProcessEnv[],
  runGate: undefined as ((prompt: string) => Promise<void>) | undefined,
  onClose: undefined as (() => Promise<void>) | undefined,
  npmPluginFailureMarkerContent: undefined as string | undefined,
}));
const runtimeStateBehavior = vi.hoisted(() => ({
  blockCreationAtStart: false,
  failBarrierPublication: false,
  failPatchDisposal: false,
}));
const pluginResolutionBehavior = vi.hoisted(() => ({
  failureStage: undefined as 'source' | 'install' | 'entrypoint' | undefined,
  failFirstPluginDisposal: false,
  pluginResolutionCount: 0,
}));

vi.mock('../infra/deepseek-harness/plugin-resolution.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../infra/deepseek-harness/plugin-resolution.js')>();
  return {
    ...actual,
    resolveDeepSeekHarnessPlugins: async (...args: Parameters<typeof actual.resolveDeepSeekHarnessPlugins>) => {
      if (pluginResolutionBehavior.failureStage !== undefined) {
        const { DeepSeekHarnessNpmPluginResolutionError } = await import('../infra/deepseek-harness/npm-plugin.js');
        throw new DeepSeekHarnessNpmPluginResolutionError(pluginResolutionBehavior.failureStage);
      }
      const [options] = args;
      if (pluginResolutionBehavior.failFirstPluginDisposal
        && options?.some((plugin) => typeof plugin === 'string' || plugin.source.startsWith('npm:'))) {
        const failDisposal = pluginResolutionBehavior.pluginResolutionCount === 0;
        pluginResolutionBehavior.pluginResolutionCount += 1;
        return {
          plugins: options.map((plugin, index) => ({
            ...(typeof plugin === 'string' || plugin.id === undefined ? {} : { id: plugin.id }),
            name: index === 0
              ? 'file:///tmp/takt-deepseek-git-plugin/index.js'
              : 'file:///tmp/takt-deepseek-npm-plugin/index.js',
            ...(typeof plugin !== 'string' && plugin.config !== undefined ? { config: plugin.config } : {}),
          })),
          npmPluginEntrypoints: ['file:///tmp/takt-deepseek-npm-plugin/index.js'],
          cleanupPaths: ['/tmp/takt-deepseek-git-plugin', '/tmp/takt-deepseek-npm-plugin'],
          dispose: async (): Promise<void> => {
            if (failDisposal) throw new Error('temporary plugin cleanup failed');
          },
        };
      }
      return actual.resolveDeepSeekHarnessPlugins(...args);
    },
  };
});

const DeepSeekHarness = class {
  private readonly id = runtimeBehavior.uniqueSessions ? `cache-session-${++runtimeBehavior.instanceCount}` : 'error-mapping-session';
  /** Capture the mocked SDK environment so cleanup tests can publish the configured exit receipt. */
  constructor(private readonly options: { env?: NodeJS.ProcessEnv }) {
    runtimeBehavior.environments.push({ ...options.env });
    const receipt = options.env?.TAKT_DSH_CLEANUP_CONFIRMATION;
    if (receipt !== undefined) runtimeBehavior.cleanupReceipts.push(receipt);
  }

  /** Publish the supervisor marker exactly as the real runtime would before a failure surfaces. */
  private async writeNpmPluginFailureMarker(): Promise<void> {
    const markerPath = this.options.env?.TAKT_DSH_NPM_PLUGIN_FAILURE_MARKER_PATH;
    if (runtimeBehavior.npmPluginFailureMarkerContent !== undefined && markerPath !== undefined) {
      await mkdir(path.dirname(markerPath), { recursive: true });
      await writeFile(markerPath, runtimeBehavior.npmPluginFailureMarkerContent);
    }
  }

  /** Count SDK startup calls without creating a runtime process, or reject after the supervisor observed a plugin failure. */
  async start(): Promise<void> {
    runtimeBehavior.startCount += 1;
    if (runtimeBehavior.startError !== undefined) {
      await this.writeNpmPluginFailureMarker();
      throw runtimeBehavior.startError;
    }
  }

  session(sessionId?: string) {
    return {
      id: sessionId ?? this.id,
      run: async (prompt: string) => ({
        finishReason: 'completed' as const,
        events: [{ type: 'permission/preset', data: { preset: prompt.replace('/permission ', '') } }],
      }),
    };
  }

  /** Simulate SDK events or a controlled rejection, allowing tests to gate execution and inspect failure mapping. */
  async run(
    prompt: string,
    options?: { sessionId?: string; onNotification?: (notification: unknown) => void },
  ): Promise<{ sessionId: string; finalResponse: string; finishReason: 'completed' }> {
    runtimeBehavior.runCount += 1;
    runtimeBehavior.runRequests.push({ prompt, sessionId: options?.sessionId });
    await runtimeBehavior.runGate?.(prompt);
    if (runtimeBehavior.runError !== undefined) {
      await this.writeNpmPluginFailureMarker();
      throw runtimeBehavior.runError;
    }
    for (const notification of runtimeBehavior.notifications) {
      options?.onNotification?.(notification);
    }
    if (runtimeBehavior.uniqueSessions) {
      options?.onNotification?.({ method: 'session.event', params: { sessionId: this.id, event: {
        type: 'turn/end', data: { reason: { kind: 'completed' } },
      } } });
    }
    return { sessionId: this.id, finalResponse: runtimeBehavior.finalResponse, finishReason: 'completed' };
  }

  /** Simulate cleanup, optionally write a proven-exit receipt, then inject the configured close failure. */
  async close(): Promise<void> {
    runtimeBehavior.closeCount += 1;
    await runtimeBehavior.onClose?.();
    if (runtimeBehavior.confirmedExit && this.options.env?.TAKT_DSH_CLEANUP_CONFIRMATION) {
      await mkdir(path.dirname(this.options.env.TAKT_DSH_CLEANUP_CONFIRMATION), { recursive: true });
      await writeFile(this.options.env.TAKT_DSH_CLEANUP_CONFIRMATION, 'confirmed\n');
    }
    if (runtimeBehavior.closeError !== undefined) {
      throw runtimeBehavior.closeError;
    }
  }
};
const testSdk = { ...managedTestModules.sdk, DeepSeekHarness };

vi.mock('../infra/deepseek-harness/credential-patch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../infra/deepseek-harness/credential-patch.js')>();
  return {
    ...actual,
    createDeepSeekCredentialPatch: async (...args: Parameters<typeof actual.createDeepSeekCredentialPatch>) => {
      const patch = await actual.createDeepSeekCredentialPatch(...args);
      return {
        ...patch,
        dispose: async (): Promise<void> => {
          await patch.dispose();
          if (runtimeStateBehavior.failPatchDisposal) throw new Error('patch disposal failed');
        },
      };
    },
  };
});

vi.mock('../infra/deepseek-harness/runtime-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../infra/deepseek-harness/runtime-state.js')>();
  return {
    ...actual,
    markDeepSeekCleanupFailure: (): Promise<void> => runtimeStateBehavior.failBarrierPublication
      ? Promise.reject(new Error('barrier publication failed'))
      : actual.markDeepSeekCleanupFailure(),
    withDeepSeekRuntimeCreation: <T,>(
      create: () => Promise<T>,
      cleanupAfterFailure?: () => Promise<boolean>,
    ): Promise<T> => {
      if (runtimeStateBehavior.blockCreationAtStart) {
        return Promise.reject(new actual.DeepSeekRuntimeCreationBlockedError());
      }
      return actual.withDeepSeekRuntimeCreation(create, cleanupAfterFailure);
    },
  };
});

const {
  JsonRpcResponseError,
  RequestTimeoutError,
  SdkProtocolError,
  TransportClosedError,
} = managedTestModules.sdk;
import { callDeepSeekHarness, closeDeepSeekHarnessProcesses } from '../infra/deepseek-harness/index.js';
import {
  DeepSeekRuntimeCreationBlockedError,
  deepSeekCleanupBlockedMessage,
  getDeepSeekRuntimePaths,
  markDeepSeekSessionUsed,
  withDeepSeekRuntimeCreation,
} from '../infra/deepseek-harness/runtime-state.js';
import * as runtimeStateModule from '../infra/deepseek-harness/runtime-state.js';
import { requestMoreParts } from '../agents/decompose-task-usecase.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { Phase1ResumeRecoveryError } from '../core/workflow/phase1-recovery-result.js';
import { runPhase1WithEmptyRecovery } from '../core/workflow/engine/phase1-empty-recovery.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { DeepSeekHarnessProvider } from '../infra/providers/deepseek-harness.js';
import { withPhase1RecoveryInformation } from '../shared/prompts/progress-notes.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';
import type { StreamEvent } from '../shared/types/provider.js';
import { DebugLogger } from '../shared/utils/debug.js';
import { withExecutionEnvironment } from '../shared/utils/execution-env.js';

const environmentKeys = ['TAKT_CONFIG_DIR', 'DSH_HOME', 'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'TMPDIR'] as const;
const savedEnvironment = new Map<string, string | undefined>();
const RAW_FAILURE_SENTINEL = 'TAKT_RAW_SDK_FAILURE_SENTINEL';
let temporaryRoot: string;
let resourceCleanup: Promise<void> | undefined;
const drainGatedTurns: (() => Promise<void>)[] = [];

/** Create an explicit arrival/release boundary for deterministic async lifecycle tests. */
function createSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((notify) => { resolve = notify; });
  return { promise, resolve };
}

/** Track gated turns so fixture teardown drains startup and pruning before removing their root. */
function createRunGate(prompts: string[]) {
  const release = createSignal();
  const arrivals = new Map(prompts.map((prompt) => [prompt, createSignal()]));
  const gatedTurns = new Map<string, ReturnType<typeof callDeepSeekHarness>>();
  const turns: ReturnType<typeof callDeepSeekHarness>[] = [];
  let draining = false;

  runtimeBehavior.runGate = async (prompt) => {
    const arrival = arrivals.get(prompt);
    if (arrival === undefined) return;
    arrival.resolve();
    await release.promise;
  };

  const drain = async () => {
    draining = true;
    release.resolve();
    // Cleanup must wait for startup and pruning, even when a test assertion failed.
    await Promise.allSettled(turns);
  };
  drainGatedTurns.push(drain);

  return {
    startTurn(prompt: string, sessionId?: string) {
      if (draining) throw new Error('Cannot start a turn after cleanup has begun.');
      const turn = callDeepSeekHarness('worker', prompt, { cwd: temporaryRoot, sessionId });
      turns.push(turn);
      if (arrivals.has(prompt)) gatedTurns.set(prompt, turn);
      return turn;
    },
    async waitForArrivals() {
      await Promise.all([...arrivals].map(([prompt, arrival]) => {
        const turn = gatedTurns.get(prompt)!;
        return Promise.race([
          arrival.promise,
          turn.then(() => { throw new Error('A turn completed before reaching the SDK gate.'); }),
        ]);
      }));
    },
    release: release.resolve,
    drain,
  };
}

/** Drain all turns and runtime cleanup before removing fixtures and restoring their environment. */
function cleanupTestResources(): Promise<void> {
  if (resourceCleanup === undefined) {
    resourceCleanup = (async () => {
      try {
        for (const drain of drainGatedTurns) await drain();
        await closeDeepSeekHarnessProcesses().catch(() => undefined);
        await rm(temporaryRoot, { recursive: true, force: true });
      } finally {
        for (const key of environmentKeys) {
          const value = savedEnvironment.get(key);
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        savedEnvironment.clear();
      }
    })();
  }
  return resourceCleanup;
}

describe('DeepSeek Harness SDK error mapping', () => {
  beforeEach(async () => {
    resourceCleanup = undefined;
    drainGatedTurns.length = 0;
    for (const key of environmentKeys) savedEnvironment.set(key, process.env[key]);
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'takt-deepseek-error-mapping-'));
    process.env.TMPDIR = path.join(temporaryRoot, 'tmp');
    await mkdir(process.env.TMPDIR, { recursive: true });
    process.env.TAKT_CONFIG_DIR = path.join(temporaryRoot, 'takt-config');
    process.env.DSH_HOME = path.join(temporaryRoot, 'credential-source');
    process.env.DEEPSEEK_API_KEY = 'TAKT_DUMMY_ERROR_MAPPING_CREDENTIAL';
    delete process.env.DEEPSEEK_BASE_URL;
    await mkdir(process.env.DSH_HOME, { recursive: true });
    runtimeBehavior.startError = undefined;
    runtimeBehavior.runError = undefined;
    runtimeBehavior.closeError = undefined;
    runtimeStateBehavior.blockCreationAtStart = false;
    runtimeStateBehavior.failBarrierPublication = false;
    runtimeStateBehavior.failPatchDisposal = false;
    runtimeBehavior.notifications = [];
    runtimeBehavior.finalResponse = 'ok';
    runtimeBehavior.startCount = 0;
    runtimeBehavior.runCount = 0;
    runtimeBehavior.runRequests.length = 0;
    runtimeBehavior.closeCount = 0;
    runtimeBehavior.instanceCount = 0;
    runtimeBehavior.uniqueSessions = false;
    runtimeBehavior.confirmedExit = false;
    runtimeBehavior.cleanupReceipts.length = 0;
    runtimeBehavior.environments.length = 0;
    runtimeBehavior.runGate = undefined;
    runtimeBehavior.onClose = undefined;
    runtimeBehavior.npmPluginFailureMarkerContent = undefined;
    pluginResolutionBehavior.failureStage = undefined;
    pluginResolutionBehavior.failFirstPluginDisposal = false;
    pluginResolutionBehavior.pluginResolutionCount = 0;
  });

  afterEach(cleanupTestResources);

  it('passes assigned GitHub authentication to the SDK environment without changing the parent', async () => {
    runtimeBehavior.uniqueSessions = true;
    vi.stubEnv('GH_TOKEN', 'fixture-deepseek-parent');
    vi.stubEnv('GITHUB_TOKEN', 'fixture-deepseek-parent-alias');
    try {
      for (const token of ['fixture-deepseek-account-a', 'fixture-deepseek-account-b']) {
        const result = await withExecutionEnvironment({ GH_TOKEN: token, GITHUB_TOKEN: token },
          () => callDeepSeekHarness('manager', 'inspect the repository', { cwd: temporaryRoot }));
        expect(result.status, JSON.stringify({ error: result.error, content: result.content })).toBe('done');
        const env = runtimeBehavior.environments.at(-1);
        expect([env?.GH_TOKEN, env?.GITHUB_TOKEN]).toEqual([token, token]);
        expect(process.env.GH_TOKEN).toBe('fixture-deepseek-parent');
        expect(process.env.GITHUB_TOKEN).toBe('fixture-deepseek-parent-alias');
        await closeDeepSeekHarnessProcesses();
      }
      expect(runtimeBehavior.environments).toHaveLength(2);
    } finally { vi.unstubAllEnvs(); }
  });

  it('shares in-flight receipt reconciliation between the watcher and explicit shutdown', async () => {
    runtimeBehavior.uniqueSessions = true;
    expect((await callDeepSeekHarness('worker', 'fresh', { cwd: temporaryRoot })).status).toBe('done');
    const receipt = runtimeBehavior.cleanupReceipts[0]!;
    const arrived = createSignal();
    const release = createSignal();
    let acknowledgementCount = 0;
    const acknowledgement = vi.spyOn(runtimeStateModule, 'acknowledgeDeepSeekRuntimeCleanup')
      .mockImplementation(async () => {
        acknowledgementCount += 1;
        if (acknowledgementCount === 1) return undefined;
        arrived.resolve();
        await release.promise;
        return false;
      });
    runtimeBehavior.closeError = new Error('unconfirmed cleanup');
    const closing = closeDeepSeekHarnessProcesses();
    // Attach a rejection handler before controlling the asynchronous receipt boundary.
    void closing.catch(() => undefined);
    try {
      await arrived.promise;
      await new Promise((resolve) => setImmediate(resolve));
      expect(acknowledgementCount).toBe(2);
      release.resolve();
      await expect(closing).rejects.toThrow('cleanup is unconfirmed');
      expect(acknowledgementCount).toBe(2);
    } finally {
      release.resolve();
      await closing.catch(() => undefined);
      acknowledgement.mockRestore();
      // The SDK is entirely mocked: confirm its no-process fixture so no watcher escapes this test.
      await mkdir(path.dirname(receipt), { recursive: true });
      await writeFile(receipt, 'confirmed\n');
      await closeDeepSeekHarnessProcesses();
    }
  });

  it.each([
    [
      'JSON-RPC errors',
      new JsonRpcResponseError(-32000, `raw ${RAW_FAILURE_SENTINEL}`, { detail: RAW_FAILURE_SENTINEL }),
      AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      'DeepSeek Harness runtime returned a JSON-RPC error. Upstream error details are withheld.',
    ],
    [
      'SDK protocol errors',
      new SdkProtocolError(`raw ${RAW_FAILURE_SENTINEL}`),
      AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR,
      'provider stream parse error: DeepSeek Harness SDK protocol validation failed',
    ],
    [
      'transport closure errors',
      new TransportClosedError(
        `runtime closed; dsh: startup failed: 1 required plugins did not activate; stderr ${RAW_FAILURE_SENTINEL}`,
      ),
      AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      'DeepSeek Harness runtime connection closed. Verify the runtime installation and retry. Upstream error details are withheld.',
    ],
    [
      'official Cordis npm plugin load diagnostics',
      new TransportClosedError('runtime closed; TAKT_DSH_CORDIS_NPM_PLUGIN_LOAD_FAILURE'),
      AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      'DeepSeek Harness npm plugin failed to load. Check the package entrypoint and configuration, then retry. Upstream error details are withheld.',
    ],
    [
      'official server shutdown response to a failed npm plugin load',
      new JsonRpcResponseError(-32603, 'SDK server is shutting down'),
      AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      'DeepSeek Harness npm plugin failed to load. Check the package entrypoint and configuration, then retry. Upstream error details are withheld.',
    ],
    [
      'request timeout errors',
      new RequestTimeoutError(`request timed out; stderr ${RAW_FAILURE_SENTINEL}`),
      AGENT_FAILURE_CATEGORIES.PART_TIMEOUT,
      'part timeout: DeepSeek Harness SDK request timed out; the runtime was closed.',
    ],
  ] as const)('returns a fixed diagnostic for %s without exposing raw SDK data', async (_label, sdkError, category, expected) => {
    runtimeBehavior.runError = sdkError;
    const events: StreamEvent[] = [];
    const response = await callDeepSeekHarness('worker', 'trigger an SDK failure', {
      cwd: temporaryRoot,
      onStream: (event) => events.push(event),
    });

    expect(response).toMatchObject({ status: 'error', failureCategory: category, content: expected, error: expected });
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      data: { success: false, error: expected, result: expected, failureCategory: category },
    });
    expect(JSON.stringify({ response, events })).not.toContain(RAW_FAILURE_SENTINEL);
  });

  it('returns the npm plugin load diagnostic when the supervisor marker has the exact content', async () => {
    runtimeBehavior.npmPluginFailureMarkerContent = 'npm-plugin-load-failure\n';
    runtimeBehavior.runError = new JsonRpcResponseError(-32000, `raw ${RAW_FAILURE_SENTINEL}`);
    const events: StreamEvent[] = [];
    const response = await callDeepSeekHarness('worker', 'trigger an SDK failure', {
      cwd: temporaryRoot,
      onStream: (event) => events.push(event),
    });

    const expected = 'DeepSeek Harness npm plugin failed to load. Check the package entrypoint and configuration, then retry. Upstream error details are withheld.';
    expect(runtimeBehavior.environments.at(-1)?.TAKT_DSH_NPM_PLUGIN_FAILURE_MARKER_PATH).toEqual(expect.any(String));
    expect(response).toMatchObject({
      status: 'error',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      content: expected,
      error: expected,
    });
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      data: { success: false, error: expected, result: expected, failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR },
    });
    expect(JSON.stringify({ response, events })).not.toContain(RAW_FAILURE_SENTINEL);
  });

  it('does not return the npm plugin load diagnostic when the marker content differs', async () => {
    runtimeBehavior.npmPluginFailureMarkerContent = 'npm-plugin-load-failure';
    runtimeBehavior.runError = new JsonRpcResponseError(-32000, `raw ${RAW_FAILURE_SENTINEL}`);
    const events: StreamEvent[] = [];
    const response = await callDeepSeekHarness('worker', 'trigger an SDK failure', {
      cwd: temporaryRoot,
      onStream: (event) => events.push(event),
    });

    const expected = 'DeepSeek Harness runtime returned a JSON-RPC error. Upstream error details are withheld.';
    expect(runtimeBehavior.environments.at(-1)?.TAKT_DSH_NPM_PLUGIN_FAILURE_MARKER_PATH).toEqual(expect.any(String));
    expect(response).toMatchObject({
      status: 'error',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      content: expected,
      error: expected,
    });
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      data: { success: false, error: expected, result: expected, failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR },
    });
    expect(JSON.stringify({ response, events })).not.toContain(RAW_FAILURE_SENTINEL);
  });

  it('returns the npm plugin load diagnostic when startup fails after the supervisor marker is cleaned up', async () => {
    runtimeBehavior.npmPluginFailureMarkerContent = 'npm-plugin-load-failure\n';
    runtimeBehavior.startError = new JsonRpcResponseError(-32000, `raw ${RAW_FAILURE_SENTINEL}`);
    runtimeBehavior.onClose = async () => {
      const markerPath = runtimeBehavior.environments.at(-1)?.TAKT_DSH_NPM_PLUGIN_FAILURE_MARKER_PATH;
      if (markerPath !== undefined) await rm(path.dirname(markerPath), { recursive: true, force: true });
    };
    const events: StreamEvent[] = [];
    const response = await callDeepSeekHarness('worker', 'trigger a startup failure', {
      cwd: temporaryRoot,
      onStream: (event) => events.push(event),
    });

    const expected = 'DeepSeek Harness npm plugin failed to load. Check the package entrypoint and configuration, then retry. Upstream error details are withheld.';
    expect(runtimeBehavior.startCount).toBe(1);
    expect(response).toMatchObject({
      status: 'error',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      content: expected,
      error: expected,
    });
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      data: { success: false, error: expected, result: expected, failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR },
    });
    expect(JSON.stringify({ response, events })).not.toContain(RAW_FAILURE_SENTINEL);
  });

  it.each([
    [
      'source',
      'DeepSeek Harness npm plugin source acquisition failed. Verify the package spec and registry access, then retry.',
    ],
    [
      'install',
      'DeepSeek Harness npm plugin installation failed. Check package dependencies and npm configuration, then retry.',
    ],
    [
      'entrypoint',
      'DeepSeek Harness npm plugin entrypoint could not be resolved. Add a valid exports or main entrypoint, then retry.',
    ],
  ] as const)('reports an actionable npm plugin %s failure', async (stage, expected) => {
    pluginResolutionBehavior.failureStage = stage;
    const response = await callDeepSeekHarness('worker', 'trigger an npm plugin failure', {
      cwd: temporaryRoot,
      providerOptions: { plugins: ['npm:fixture-plugin@1.0.0'] },
    });

    expect(response).toMatchObject({
      status: 'error',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      content: expected,
      error: expected,
    });
    expect(runtimeBehavior.startCount).toBe(0);
    expect(runtimeBehavior.runCount).toBe(0);
  });

  it('classifies the SDK duplicate-session response as unsupported continuation', async () => {
    runtimeBehavior.notifications = [{
      method: 'session.event',
      params: { sessionId: 'error-mapping-session', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
    }];
    const first = await callDeepSeekHarness('worker', 'create a live SDK session', { cwd: temporaryRoot });
    expect(first.status).toBe('done');
    const sessionId = first.sessionId!;
    runtimeBehavior.runError = new JsonRpcResponseError(-32603, `session "${sessionId}" already exists`);
    const response = await callDeepSeekHarness('worker', 'continue saved session', {
      cwd: temporaryRoot,
      sessionId,
    });

    expect(response).toMatchObject({
      status: 'error',
      sessionId,
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
      content: 'DeepSeek Harness cannot continue this session after runtime replacement or teardown; start a new TAKT session or run.',
    });
    expect(response.sessionId).toBe(sessionId);
    expect(response.content).not.toContain(sessionId);
    expect(runtimeBehavior.runCount).toBe(2);
  });

  it.each([
    { changed: false, retryFails: false, cleanupFails: false, permissionMode: undefined },
    { changed: true, retryFails: false, cleanupFails: false, permissionMode: undefined },
    { changed: false, retryFails: true, cleanupFails: false, permissionMode: undefined },
    { changed: true, retryFails: false, cleanupFails: false, permissionMode: 'readonly' as const },
    { changed: false, retryFails: true, cleanupFails: true, permissionMode: undefined },
    { changed: true, retryFails: false, cleanupFails: true, permissionMode: undefined },
  ])('handles the same SDK duplicate ID in Phase 1 (changed=$changed, retryFails=$retryFails, cleanupFails=$cleanupFails, permission=$permissionMode)', async ({
    changed,
    retryFails,
    cleanupFails,
    permissionMode,
  }) => {
    runtimeBehavior.uniqueSessions = true;
    const provider = new DeepSeekHarnessProvider();
    const savedAgent = provider.setup({ name: 'worker', systemPrompt: 'Original system prompt.' });
    const turnOptions = { cwd: temporaryRoot, executionPhase: 1 as const };
    const saved = await savedAgent.call('Create the original session.', turnOptions);
    expect(saved.status).toBe('done');
    const savedId = saved.sessionId!;
    const agent = changed
      ? provider.setup({ name: 'worker', systemPrompt: 'Updated system prompt.' })
      : savedAgent;
    const generatedId = permissionMode === undefined ? undefined : 'cache-session-2';
    const duplicateError = new JsonRpcResponseError(-32603, `session "${generatedId ?? savedId}" already exists`);
    const retryError = retryFails ? new JsonRpcResponseError(-32000, 'fresh retry failed') : undefined;
    runtimeBehavior.runGate = async () => {
      runtimeBehavior.runError = runtimeBehavior.runCount === 2 ? duplicateError : retryError;
      runtimeStateBehavior.failPatchDisposal = cleanupFails && runtimeBehavior.runCount === 2;
    };
    const discardedAfter = vi.fn(() => runtimeBehavior.runRequests.length - 1);
    const writeLog = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
    try {
      const result = await runPhase1WithEmptyRecovery({
        instruction: 'Continue the task.',
        initialSessionId: savedId,
        discardSession: discardedAfter,
        execute: (attempt, observe) => agent.call(
          withPhase1RecoveryInformation(attempt.instruction, attempt.recoveryContext, false, 'en'),
          { ...turnOptions, permissionMode, sessionId: attempt.sessionId, onStream: observe },
        ),
      });
      const requests = runtimeBehavior.runRequests.slice(1);
      if (changed) {
        expect(discardedAfter).not.toHaveBeenCalled();
        expect(requests.map(({ sessionId }) => sessionId)).toEqual([generatedId]);
        expect(result.response).toMatchObject({ status: 'error', sessionId: savedId });
        if (cleanupFails) {
          expect(result.response.failureCategory).toBe(AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR);
          expect(result.response.error).toContain('The provider SDK/runtime failed.');
          runtimeStateBehavior.failPatchDisposal = false;
        }
        expect(await savedAgent.call('Continue the original session.', { ...turnOptions, sessionId: savedId }))
          .toMatchObject({ status: 'done', sessionId: savedId });
        return;
      }
      expect(requests.map(({ sessionId }) => sessionId)).toEqual([savedId, undefined]);
      expect(discardedAfter).toHaveBeenCalledExactlyOnceWith(savedId);
      expect(discardedAfter).toHaveReturnedWith(1);
      expect(requests[1]!.prompt).toContain(cleanupFails
        ? 'The provider SDK/runtime failed.'
        : 'Failure reason: DeepSeek Harness cannot continue');
      expect(requests[1]!.prompt).toMatch(/Progress notes: absent/);
      expect(requests[1]!.prompt).toMatch(/No tool events observed/);
      expect(requests[1]!.prompt).toMatch(/Check the current state/);
      if (retryFails) {
        expect(result.response.status).toBe('error');
        expect(result.recovery?.resumeRecoveryFailed).toBe(true);
        expect(writeLog).toHaveBeenCalledWith('WARN', 'phase1-recovery', expect.any(String),
          expect.objectContaining({ attempt: 2, failureReason: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR }));
      } else {
        expect(result.response).toMatchObject({ status: 'done', sessionId: 'cache-session-2', content: 'ok' });
      }
    } finally {
      writeLog.mockRestore();
    }
  });

  it.each([
    { parallel: false, retryFails: false },
    { parallel: false, retryFails: true },
    { parallel: true, retryFails: false },
    { parallel: true, retryFails: true },
  ])('handles post-exit cleanup failure in workflow Phase 1 (parallel=$parallel, retryFails=$retryFails)', async ({
    parallel, retryFails,
  }) => {
    runtimeBehavior.uniqueSessions = true;
    const review = {
      name: 'review', session: 'continue' as const, edit: true, instruction: 'Review the changed code.',
      rules: [{ condition: 'when(true)', next: 'COMPLETE' }],
    };
    const siblingInstruction = 'Check the independent boundary.';
    const reviewers = {
      name: 'reviewers', parallel: [review, { ...review, name: 'sibling', instruction: siblingInstruction }],
      rules: review.rules,
    };
    const workflow = normalizeWorkflowConfig({
      name: 'deepseek-resume', max_steps: 1, initial_step: parallel ? reviewers.name : review.name,
      steps: parallel ? [reviewers] : [review],
    }, temporaryRoot);
    const options = {
      provider: 'deepseek-harness' as const, projectCwd: temporaryRoot, language: 'en' as const,
      reportDirName: 'deepseek-resume',
    };
    const seed = await new WorkflowEngine(workflow, temporaryRoot, 'Review', options).run();
    expect(seed.status).toBe('completed');
    const savedId = seed.stepOutputs.get('review')?.sessionId;
    const savedKey = [...seed.personaSessions].find(([, id]) => id === savedId)?.[0];
    expect(savedId).toBeDefined();
    expect(savedKey).toBeDefined();
    runtimeBehavior.runRequests.length = 0;

    const onSessionUpdate = vi.fn();
    const engine = new WorkflowEngine(workflow, temporaryRoot, 'Review', {
      ...options, initialSessions: Object.fromEntries(seed.personaSessions), onSessionUpdate,
    });
    const sessionBeforeFreshSend = vi.fn();
    runtimeBehavior.runGate = async (prompt) => {
      if (prompt.includes(siblingInstruction)) return;
      if (runtimeBehavior.runRequests.at(-1)?.sessionId === savedId) {
        runtimeStateBehavior.failPatchDisposal = true;
        throw new JsonRpcResponseError(-32603, `session "${savedId}" already exists`);
      }
      runtimeStateBehavior.failPatchDisposal = false;
      sessionBeforeFreshSend(engine.getState().personaSessions.get(savedKey!), onSessionUpdate.mock.calls.slice());
      if (retryFails) throw new JsonRpcResponseError(-32000, 'fresh retry failed');
    };
    const writeLog = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
    try {
      const state = await engine.run();
      const requests = runtimeBehavior.runRequests.filter(({ prompt }) => !prompt.includes(siblingInstruction));
      expect(requests).toHaveLength(2);
      expect(requests[0]?.sessionId).toBe(savedId);
      expect(requests[1]?.sessionId).not.toBe(savedId);
      expect(requests[1]?.prompt).toContain('The provider SDK/runtime failed.');
      expect(sessionBeforeFreshSend).toHaveBeenCalledExactlyOnceWith(
        undefined, expect.arrayContaining([[savedKey, undefined]]),
      );
      if (retryFails) {
        expect(state.status).toBe('aborted');
        expect(state.stepOutputs.get('review')).toMatchObject({ status: 'error' });
        expect(state.personaSessions.has(savedKey!)).toBe(false);
        expect(writeLog).toHaveBeenCalledWith('WARN', 'phase1-recovery',
          'Phase 1 resume recovery failed to transfer the previous attempt', expect.objectContaining({ attempt: 2 }));
      } else {
        expect(state.status).toBe('completed');
        const recovered = state.stepOutputs.get('review');
        expect(recovered).toMatchObject({ status: 'done', content: 'ok', sessionId: expect.any(String) });
        expect(recovered?.sessionId).not.toBe(savedId);
        expect(state.personaSessions.get(savedKey!)).toBe(recovered?.sessionId);
      }
      if (parallel) {
        expect(state.stepOutputs.get('reviewers')?.status).toBe(retryFails ? 'error' : 'done');
        expect(state.stepOutputs.get('sibling')).toMatchObject({ status: 'done', content: 'ok' });
      }
    } finally {
      writeLog.mockRestore();
    }
  });

  it.each([false, true])('recovers leader feedback after resume refusal and cleanup failure (retryFails=%s)', async (retryFails) => {
    runtimeBehavior.uniqueSessions = true;
    runtimeBehavior.finalResponse = JSON.stringify({ done: true, reasoning: 'Review finished', cancelPartIds: [], parts: [] });
    const options = {
      cwd: temporaryRoot, provider: 'deepseek-harness' as const, language: 'en' as const, cancellablePartIds: [],
    };
    const instruction = 'Review the current change.';
    const saved = await requestMoreParts(instruction, [], [], options);
    expect(saved.sessionId).toBe('cache-session-1');
    const duplicateError = new JsonRpcResponseError(-32603, `session "${saved.sessionId}" already exists`);
    const retryError = retryFails ? new JsonRpcResponseError(-32000, 'fresh retry failed') : undefined;
    runtimeBehavior.runGate = async () => {
      runtimeBehavior.runError = runtimeBehavior.runCount === 2 ? duplicateError : retryError;
      runtimeStateBehavior.failPatchDisposal = runtimeBehavior.runCount === 2;
    };
    const discardRefusedSession = vi.fn(() => runtimeBehavior.runRequests.length);
    const onAgentResponse = vi.fn();
    const writeLog = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
    try {
      const feedback = requestMoreParts(instruction, [], [], {
        ...options, sessionId: saved.sessionId, discardRefusedSession, onAgentResponse,
      });
      if (retryFails) {
        await expect(feedback).rejects.toBeInstanceOf(Phase1ResumeRecoveryError);
        expect(writeLog).toHaveBeenCalledWith('WARN', 'phase1-recovery',
          'Phase 1 resume recovery failed to transfer the previous attempt', expect.objectContaining({ attempt: 2 }));
      } else {
        await expect(feedback).resolves.toMatchObject({ done: true, sessionId: 'cache-session-2' });
      }
      expect(onAgentResponse).toHaveBeenNthCalledWith(1, expect.objectContaining({
        status: 'error', failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
        error: expect.stringContaining('The provider SDK/runtime failed.'),
      }));
      expect(discardRefusedSession).toHaveBeenCalledExactlyOnceWith(saved.sessionId);
      expect(discardRefusedSession).toHaveReturnedWith(2);
      expect(runtimeBehavior.runRequests.map(({ sessionId }) => sessionId)).toEqual([undefined, saved.sessionId, undefined]);
      expect(runtimeBehavior.runRequests[2]!.prompt).toContain('The provider SDK/runtime failed.');
      expect(runtimeBehavior.runRequests[2]!.prompt).toContain('Check the current state');
    } finally {
      writeLog.mockRestore();
    }
  });

  it.each([
    { hasSavedSession: false, cleanupFails: false },
    { hasSavedSession: true, cleanupFails: false },
    { hasSavedSession: true, cleanupFails: true },
  ])('ends Phase 1 after a fresh response reuses a session ID (saved=$hasSavedSession, cleanupFails=$cleanupFails)', async ({
    hasSavedSession,
    cleanupFails,
  }) => {
    const sessionId = 'error-mapping-session';
    const turnOptions = { cwd: temporaryRoot, executionPhase: 1 as const };
    const provider = new DeepSeekHarnessProvider();
    const savedAgent = provider.setup({ name: 'worker', systemPrompt: 'Original system prompt.' });
    if (hasSavedSession) {
      runtimeBehavior.notifications = [{
        method: 'session.event',
        params: { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
      }];
      expect(await savedAgent.call('Create the original session.', turnOptions))
        .toMatchObject({ status: 'done', sessionId });
    } else {
      expect(await markDeepSeekSessionUsed(sessionId)).toBe(true);
    }
    runtimeStateBehavior.failPatchDisposal = cleanupFails;
    const agent = provider.setup({ name: 'worker', systemPrompt: 'Updated system prompt.' });
    const discardSession = vi.fn();
    const previousRequestCount = runtimeBehavior.runRequests.length;
    const result = await runPhase1WithEmptyRecovery({
      instruction: 'Run in a fresh session.',
      initialSessionId: hasSavedSession ? sessionId : undefined,
      execute: (attempt, observe) => agent.call(attempt.instruction, {
        ...turnOptions, sessionId: attempt.sessionId, onStream: observe,
      }),
      discardSession,
    });

    expect(runtimeBehavior.runRequests.slice(previousRequestCount).map((request) => request.sessionId))
      .toEqual([undefined]);
    expect(discardSession).not.toHaveBeenCalled();
    expect(result.response.status).toBe('error');
    expect(result.response.sessionId).toBe(hasSavedSession ? sessionId : undefined);
    if (cleanupFails) {
      expect(result.response.content).toContain('The provider SDK/runtime failed.');
      expect(result.response.failureCategory).toBe(AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR);
    } else if (hasSavedSession) {
      expect(await savedAgent.call('Continue the original session.', { ...turnOptions, sessionId }))
        .toMatchObject({ status: 'done', sessionId });
    }
  });

  it('does not classify a different SDK JSON-RPC error as duplicate session', async () => {
    runtimeBehavior.runError = new JsonRpcResponseError(-32603, 'invalid request');
    const response = await callDeepSeekHarness('worker', 'send an invalid request', {
      cwd: temporaryRoot,
    });

    expect(response).toMatchObject({
      status: 'error',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      content: 'DeepSeek Harness runtime returned a JSON-RPC error. Upstream error details are withheld.',
    });
    expect(response.content).not.toContain('invalid request');
    expect(runtimeBehavior.runCount).toBe(1);
  });

  it.each([
    ['the shutdown message with a different error code', new JsonRpcResponseError(-32000, 'SDK server is shutting down')],
    ['the shutdown message carrying additional upstream text', new JsonRpcResponseError(-32603, `SDK server is shutting down ${RAW_FAILURE_SENTINEL}`)],
  ] as const)('keeps the generic JSON-RPC diagnostic for %s', async (_label, sdkError) => {
    runtimeBehavior.runError = sdkError;
    const events: StreamEvent[] = [];
    const response = await callDeepSeekHarness('worker', 'trigger a non-plugin-load SDK failure', {
      cwd: temporaryRoot,
      onStream: (event) => events.push(event),
    });

    expect(response).toMatchObject({
      status: 'error',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      content: 'DeepSeek Harness runtime returned a JSON-RPC error. Upstream error details are withheld.',
    });
    expect(JSON.stringify({ response, events })).not.toContain(RAW_FAILURE_SENTINEL);
    expect(runtimeBehavior.runCount).toBe(1);
  });

  it('maps SDK assistant/message text, reasoning, tool, and completion notifications to provider stream events', async () => {
    const sessionId = 'error-mapping-session';
    const event = (value: Record<string, unknown>) => ({
      method: 'session.event',
      params: { sessionId, event: value },
    });
    runtimeBehavior.notifications = [
      { method: 'session.started', params: { sessionId } },
      event({
        type: 'assistant/message',
        data: {
          message: {
            content: [
              { type: 'text', text: 'answer' },
              { type: 'reasoning', text: 'reasoning' },
              { type: 'tool-call', id: 'tool-call-1', name: 'Read', arguments: '{"file":"README.md"}' },
              {
                type: 'tool-result',
                toolCallId: 'tool-call-1',
                content: [{ type: 'text', text: 'README content' }],
                isError: false,
              },
            ],
          },
        },
      }),
      event({
        type: 'tool/call',
        data: { callId: 'tool-call-1', name: 'Read', arguments: '{"file":"README.md"}' },
      }),
      event({
        type: 'tool/result',
        data: {
          message: {
            source: { callId: 'tool-call-1' },
            content: [{
              type: 'tool-result',
              content: [{ type: 'text', text: 'README content' }],
              isError: false,
            }],
          },
        },
      }),
      event({ type: 'turn/end', data: { reason: { kind: 'completed' } } }),
    ];
    const events: StreamEvent[] = [];

    const response = await callDeepSeekHarness('worker', 'map SDK events', {
      cwd: temporaryRoot,
      onStream: (streamEvent) => events.push(streamEvent),
    });

    expect(response).toMatchObject({ status: 'done', content: '', sessionId });
    expect(events.map((streamEvent) => streamEvent.type)).toEqual([
      'init',
      'text',
      'thinking',
      'tool_use',
      'tool_result',
      'result',
    ]);
    expect(events[1]?.data).toEqual({ text: 'answer' });
    expect(events[2]?.data).toEqual({ thinking: 'reasoning' });
    expect(events[3]?.data).toEqual({
      id: 'tool-call-1',
      tool: 'Read',
      input: { file: 'README.md' },
    });
    expect(events[4]?.data).toEqual({
      id: 'tool-call-1',
      content: 'README content',
      isError: false,
    });
  });

  const toolEndedTurnNotifications = (sessionId: string, afterToolCall: readonly string[] = []): unknown[] => {
    const event = (value: Record<string, unknown>) => ({
      method: 'session.event',
      params: { sessionId, event: value },
    });
    return [
      { method: 'session.started', params: { sessionId } },
      event({
        type: 'assistant/message',
        data: {
          message: {
            content: [
              { type: 'text', text: 'Note: editing retry.ts next.' },
              { type: 'tool-call', id: 'edit-1', name: 'Edit', arguments: '{"path":"retry.ts"}' },
              ...afterToolCall.map((text) => ({ type: 'text', text })),
            ],
          },
        },
      }),
      event({
        type: 'tool/result',
        data: {
          message: {
            source: { callId: 'edit-1' },
            content: [{ type: 'tool-result', content: [{ type: 'text', text: 'edited' }], isError: false }],
          },
        },
      }),
      event({ type: 'turn/end', data: { reason: { kind: 'completed' } } }),
    ];
  };

  it('returns an empty done result with the session ID when a completed turn ends with a tool call', async () => {
    const sessionId = 'error-mapping-session';
    runtimeBehavior.notifications = toolEndedTurnNotifications(sessionId);
    // The SDK's finalResponse joins every text block of the last assistant message, including the note before its tool call.
    runtimeBehavior.finalResponse = 'Note: editing retry.ts next.';
    const events: StreamEvent[] = [];

    const response = await callDeepSeekHarness('worker', 'edit retry.ts', {
      cwd: temporaryRoot,
      onStream: (streamEvent) => events.push(streamEvent),
    });

    expect(response).toMatchObject({ status: 'done', content: '', sessionId });
    expect(response.error).toBeUndefined();
    expect(events.map((streamEvent) => streamEvent.type)).toEqual(['init', 'text', 'tool_use', 'tool_result', 'result']);
    expect(events[1]?.data).toEqual({ text: 'Note: editing retry.ts next.' });
    expect(events.at(-1)?.data).toEqual({ result: '', success: true, sessionId });
  });

  it('keeps a completed turn with neither assistant text nor a tool call as a provider error', async () => {
    runtimeBehavior.notifications = [{
      method: 'session.event',
      params: { sessionId: 'error-mapping-session', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
    }];
    runtimeBehavior.finalResponse = '';

    const response = await callDeepSeekHarness('worker', 'say nothing', { cwd: temporaryRoot });

    expect(response).toMatchObject({
      status: 'error',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR,
    });
  });

  it('answers with the text after the last tool call of the last assistant message', async () => {
    const sessionId = 'error-mapping-session';
    runtimeBehavior.notifications = toolEndedTurnNotifications(sessionId, ['Edited retry.ts.']);
    runtimeBehavior.finalResponse = 'Note: editing retry.ts next.Edited retry.ts.';
    const events: StreamEvent[] = [];

    const response = await callDeepSeekHarness('worker', 'edit retry.ts', {
      cwd: temporaryRoot,
      onStream: (streamEvent) => events.push(streamEvent),
    });

    expect(response).toMatchObject({ status: 'done', content: 'Edited retry.ts.', sessionId });
    expect(events.filter((streamEvent) => streamEvent.type === 'text').map((streamEvent) => streamEvent.data))
      .toEqual([{ text: 'Note: editing retry.ts next.Edited retry.ts.' }]);
    expect(events.at(-1)?.data).toEqual({ result: 'Edited retry.ts.', success: true, sessionId });
  });

  it('answers with the SDK finalResponse when no assistant message was observed', async () => {
    const sessionId = 'error-mapping-session';
    runtimeBehavior.notifications = [
      { method: 'session.started', params: { sessionId } },
      { method: 'session.event', params: { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } },
    ];
    runtimeBehavior.finalResponse = 'Final answer.';
    const events: StreamEvent[] = [];

    const response = await callDeepSeekHarness('worker', 'answer', {
      cwd: temporaryRoot,
      onStream: (streamEvent) => events.push(streamEvent),
    });

    expect(response).toMatchObject({ status: 'done', content: 'Final answer.', sessionId });
    expect(events.map((streamEvent) => streamEvent.type)).toEqual(['init', 'text', 'result']);
    expect(events[1]?.data).toEqual({ text: 'Final answer.' });
  });

  it('keeps a credential split by the tool call out of the answer and the stream', async () => {
    const sessionId = 'error-mapping-session';
    const credential = process.env.DEEPSEEK_API_KEY!;
    const split = Math.floor(credential.length / 2);
    runtimeBehavior.notifications = [
      { method: 'session.started', params: { sessionId } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/message',
        data: { message: { content: [
          { type: 'text', text: `Key ${credential.slice(0, split)}` },
          { type: 'tool-call', id: 'read-1', name: 'Read', arguments: '{"path":"README.md"}' },
          { type: 'text', text: `${credential.slice(split)} is configured.` },
        ] } },
      } } },
      { method: 'session.event', params: { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } },
    ];
    runtimeBehavior.finalResponse = `Key ${credential} is configured.`;
    const events: StreamEvent[] = [];

    const response = await callDeepSeekHarness('worker', 'report the key', {
      cwd: temporaryRoot,
      onStream: (streamEvent) => events.push(streamEvent),
    });

    expect(response).toMatchObject({ status: 'done', sessionId });
    expect(response.content).toMatch(/ is configured\.$/);
    for (const fragment of [credential.slice(0, split), credential.slice(split), 'Key ']) {
      expect(response.content).not.toContain(fragment);
    }
    expect(JSON.stringify(events)).not.toContain(credential.slice(split));
  });

  it('masks a credential assignment split by a tool call even when it is not a configured secret', async () => {
    const sessionId = 'error-mapping-session';
    const suffix = 'rivateValue987654321';
    runtimeBehavior.notifications = [
      { method: 'session.started', params: { sessionId } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/message',
        data: { message: { content: [
          { type: 'text', text: 'password=p' },
          { type: 'tool-call', id: 'read-1', name: 'Read', arguments: '{"path":"README.md"}' },
          { type: 'text', text: suffix },
        ] } },
      } } },
      { method: 'session.event', params: { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } },
    ];
    runtimeBehavior.finalResponse = `password=p${suffix}`;
    const events: StreamEvent[] = [];

    const response = await callDeepSeekHarness('worker', 'report the credential', {
      cwd: temporaryRoot,
      onStream: (streamEvent) => events.push(streamEvent),
    });

    expect(response).toMatchObject({ status: 'done', content: '[REDACTED]', sessionId });
    expect(response.content).not.toContain(suffix);
    expect(JSON.stringify(events)).not.toContain(`password=p${suffix}`);
    expect(JSON.stringify(events)).not.toContain(suffix);
    expect(events.at(-1)?.data).toEqual({ result: '[REDACTED]', success: true, sessionId });
  });

  it('masks a credential split across assistant chunks and a standalone tool call', async () => {
    const sessionId = 'error-mapping-session';
    const fragment = 'rivateValue987654321';
    const suffix = `${fragment} is configured.\n`;
    runtimeBehavior.notifications = [
      { method: 'session.started', params: { sessionId } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: 'password=p' } },
      } } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'tool/call', data: { callId: 'read-1', name: 'Read', arguments: '{"path":"README.md"}' },
      } } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: suffix } },
      } } },
      { method: 'session.event', params: { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } },
    ];
    runtimeBehavior.finalResponse = `password=p${suffix}`;
    const events: StreamEvent[] = [];

    const response = await callDeepSeekHarness('worker', 'report the credential', {
      cwd: temporaryRoot,
      onStream: (streamEvent) => events.push(streamEvent),
    });

    expect(response.status).toBe('done');
    expect(response.content).toContain('password=[REDACTED] is configured.');
    expect(JSON.stringify(events)).not.toContain(fragment);
    expect(events.at(-1)?.data).toEqual({ result: response.content, success: true, sessionId });
  });

  it('masks an unregistered credential continued by short chunks after a tool call', async () => {
    const sessionId = 'error-mapping-session';
    const fragments = ['password=p', 'riv', 'ateValue987654321\n'];
    runtimeBehavior.notifications = [
      { method: 'session.started', params: { sessionId } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: fragments[0] } },
      } } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'tool/call', data: { callId: 'read-1', name: 'Read', arguments: '{"path":"README.md"}' },
      } } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: fragments[1] } },
      } } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: fragments[2] } },
      } } },
      { method: 'session.event', params: { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } },
    ];
    runtimeBehavior.finalResponse = fragments.join('');
    const events: StreamEvent[] = [];

    const response = await callDeepSeekHarness('worker', 'report the credential', {
      cwd: temporaryRoot,
      onStream: (streamEvent) => events.push(streamEvent),
    });

    expect(response.status).toBe('done');
    expect(JSON.stringify(events)).not.toContain(fragments[1]!);
    expect(JSON.stringify(events)).not.toContain(fragments[2]!);
    expect(JSON.stringify(events)).not.toContain(fragments[2]!.trim());
    expect(response.content.trim()).toBe('password=[REDACTED]');
  });

  it('keeps both halves of a configured credential split across ordinary chunks out of the stream', async () => {
    const sessionId = 'error-mapping-session';
    const credential = process.env.DEEPSEEK_API_KEY!;
    const split = credential.length - 1;
    runtimeBehavior.notifications = [
      { method: 'session.started', params: { sessionId } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: credential.slice(0, split) } },
      } } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: `${credential.slice(split)}\n` } },
      } } },
      { method: 'session.event', params: { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } },
    ];
    runtimeBehavior.finalResponse = credential;
    const events: StreamEvent[] = [];

    const response = await callDeepSeekHarness('worker', 'report the credential', {
      cwd: temporaryRoot,
      onStream: (streamEvent) => events.push(streamEvent),
    });

    expect(response.status).toBe('done');
    expect(JSON.stringify(events)).not.toContain(credential.slice(0, split));
    expect(JSON.stringify(events)).not.toContain(credential.slice(split));
    expect(events.at(-1)?.data).toEqual({ result: '[REDACTED]', success: true, sessionId });
  });

  it('keeps the tool boundary until a configured credential split across several later chunks is resolved', async () => {
    const sessionId = 'error-mapping-session';
    const credential = 'opaqueValue987654321';
    process.env.DEEPSEEK_API_KEY = credential;
    const prefix = credential.slice(0, -5);
    const middle = credential.slice(-5, -3);
    const suffix = `${credential.slice(-3)}\n`;
    runtimeBehavior.notifications = [
      { method: 'session.started', params: { sessionId } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: prefix } },
      } } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'tool/call', data: { callId: 'read-1', name: 'Read', arguments: '{"path":"README.md"}' },
      } } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/chunk', data: { chunk: { type: 'reasoning-delta', text: 'analysis' } },
      } } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: middle } },
      } } },
      { method: 'session.event', params: { sessionId, event: {
        type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: suffix } },
      } } },
      { method: 'session.event', params: { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } },
    ];
    runtimeBehavior.finalResponse = credential;
    const events: StreamEvent[] = [];

    const response = await callDeepSeekHarness('worker', 'report the credential', {
      cwd: temporaryRoot,
      onStream: (streamEvent) => events.push(streamEvent),
    });

    expect(response.status).toBe('done');
    expect(JSON.stringify(events)).not.toContain(prefix);
    expect(JSON.stringify(events)).not.toContain(middle);
    expect(JSON.stringify(events)).not.toContain(credential.slice(-5));
    expect(JSON.stringify(events)).not.toContain(credential.slice(-3));
    expect(events.at(-1)?.data).toEqual({ result: '[REDACTED]', success: true, sessionId });
  });

  it('continues the same session instead of a fresh retry when Phase 1 ends with a tool call', async () => {
    const sessionId = 'error-mapping-session';
    runtimeBehavior.notifications = toolEndedTurnNotifications(sessionId);
    runtimeBehavior.finalResponse = 'Note: editing retry.ts next.';
    const requestedSessionIds: (string | undefined)[] = [];

    const recovered = await runPhase1WithEmptyRecovery({
      instruction: 'edit retry.ts',
      initialSessionId: undefined,
      execute: (attempt) => {
        if (attempt.reason === 'empty_continuation') {
          runtimeBehavior.notifications = [
            {
              method: 'session.event',
              params: { sessionId, event: {
                type: 'assistant/message',
                data: { message: { content: [{ type: 'text', text: 'Edit complete.' }] } },
              } },
            },
            {
              method: 'session.event',
              params: { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
            },
          ];
          runtimeBehavior.finalResponse = 'Edit complete.';
        }
        requestedSessionIds.push(attempt.sessionId);
        return callDeepSeekHarness('worker', attempt.instruction, { cwd: temporaryRoot, sessionId: attempt.sessionId });
      },
      discardSession: vi.fn(),
    });

    expect(recovered.response).toMatchObject({ status: 'done', content: 'Edit complete.', sessionId });
    expect(recovered.finalAttempt).toMatchObject({ reason: 'empty_continuation', sessionId });
    expect(requestedSessionIds).toEqual([undefined, sessionId]);
    expect(runtimeBehavior.runCount).toBe(2);
  });

  it('reports cleanup failure with a fixed diagnostic and prevents later runtime creation', async () => {
    runtimeBehavior.runError = new JsonRpcResponseError(-32000, 'original failure');
    runtimeBehavior.closeError = new Error(`cleanup ${RAW_FAILURE_SENTINEL}`);
    runtimeBehavior.onClose = async () => {
      await writeFile(path.join(getDeepSeekRuntimePaths().owners, 'unconfirmed.json'), '{invalid');
    };
    const events: StreamEvent[] = [];
    const response = await callDeepSeekHarness('worker', 'trigger cleanup failure', {
      cwd: temporaryRoot,
      onStream: (event) => events.push(event),
    });

    const expected = deepSeekCleanupBlockedMessage();
    expect(response).toMatchObject({
      status: 'error',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      content: expected,
      error: expected,
    });
    expect(runtimeBehavior.startCount).toBe(1);
    expect(runtimeBehavior.runCount).toBe(1);
    expect(JSON.stringify({ response, events })).not.toContain(RAW_FAILURE_SENTINEL);
    await expect(callDeepSeekHarness('worker', 'must not overlap the uncleared runtime', {
      cwd: temporaryRoot,
    })).resolves.toMatchObject({
      status: 'error',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      content: expected,
    });
    expect(runtimeBehavior.startCount).toBe(1);
    expect(runtimeBehavior.runCount).toBe(1);
  });

  it('reports a generic plugin cleanup failure when the combined Git and npm resolution is disposed', async () => {
    runtimeBehavior.uniqueSessions = true;
    runtimeBehavior.confirmedExit = true;
    pluginResolutionBehavior.failFirstPluginDisposal = true;
    const providerOptions = {
      plugins: [
        { id: 'git-fixture', source: 'git:file:///unused/git-fixture.git' },
        'npm:fixture-plugin@1.0.0',
      ],
    };
    let response: Awaited<ReturnType<typeof callDeepSeekHarness>> | undefined;
    for (let index = 0; index < 9; index += 1) {
      response = await callDeepSeekHarness('worker', `create runtime ${index}`, {
        cwd: temporaryRoot,
        providerOptions,
      });
    }

    const expected = 'DeepSeek Harness plugin cleanup failed. Verify temporary storage access and retry. Upstream error details are withheld.';
    expect(response).toMatchObject({
      status: 'error',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      content: expected,
      error: expected,
    });
    expect(runtimeBehavior.startCount).toBe(9);
    expect(runtimeBehavior.runCount).toBe(9);
    expect(JSON.stringify(response)).not.toContain('Git plugin cleanup failed');
  });

  it('fails closed with a fixed diagnostic when shared runtime state cannot be read', async () => {
    const paths = getDeepSeekRuntimePaths();
    await mkdir(paths.state, { recursive: true });
    await writeFile(path.join(paths.state, 'cleanup-blocked'), '{invalid');
    let createCalled = false;

    await expect(withDeepSeekRuntimeCreation(async () => {
      createCalled = true;
    })).rejects.toBeInstanceOf(DeepSeekRuntimeCreationBlockedError);
    expect(createCalled).toBe(false);

    const response = await callDeepSeekHarness('worker', 'must fail before runtime creation', {
      cwd: temporaryRoot,
    });
    const expected = deepSeekCleanupBlockedMessage();
    expect(response).toMatchObject({
      status: 'error',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      content: expected,
      error: expected,
    });
    expect(runtimeBehavior.startCount).toBe(0);
    expect(runtimeBehavior.runCount).toBe(0);
  });

  it('fails closed when another process keeps the shared runtime state lock', async () => {
    const paths = getDeepSeekRuntimePaths();
    const lockDirectory = path.join(paths.state, '.runtime-state-lock');
    await mkdir(lockDirectory, { recursive: true });
    await writeFile(path.join(lockDirectory, 'owner'), `${process.pid}\n`);

    try {
      const response = await callDeepSeekHarness('worker', 'must not start without the shared lock', {
        cwd: temporaryRoot,
      });
      const expected = deepSeekCleanupBlockedMessage();
      expect(response).toMatchObject({
        status: 'error',
        failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
        content: expected,
        error: expected,
      });
      expect(runtimeBehavior.startCount).toBe(0);
      expect(runtimeBehavior.runCount).toBe(0);
    } finally {
      await rm(lockDirectory, { recursive: true, force: true });
    }
  }, 20_000);

  it('preserves the cleanup diagnostic when the runtime start gate fails after provider setup', async () => {
    runtimeStateBehavior.blockCreationAtStart = true;

    const response = await callDeepSeekHarness('worker', 'fail at the runtime start gate', {
      cwd: temporaryRoot,
    });

    const expected = deepSeekCleanupBlockedMessage();
    expect(response).toMatchObject({
      status: 'error',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      content: expected,
      error: expected,
    });
    expect(runtimeBehavior.startCount).toBe(0);
    expect(runtimeBehavior.runCount).toBe(0);
  });

  it('does not persist an unknown-runtime barrier after an SDK close error with no remaining owners', async () => {
    runtimeBehavior.confirmedExit = true;
    runtimeBehavior.runError = new Error('SDK failure');
    runtimeBehavior.closeError = new Error('SDK close failure after process exit');
    expect((await callDeepSeekHarness('worker', 'first', { cwd: temporaryRoot })).status).toBe('error');
    await expect(readFile(path.join(getDeepSeekRuntimePaths().state, 'cleanup-blocked'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    runtimeBehavior.runError = undefined;
    runtimeBehavior.closeError = undefined;
    runtimeBehavior.uniqueSessions = true;
    expect((await callDeepSeekHarness('worker', 'new session', { cwd: temporaryRoot })).status).toBe('done');
  });

  it('keeps an empty registry fail-closed without supervisor exit confirmation', async () => {
    runtimeBehavior.runError = new Error('SDK failure');
    runtimeBehavior.closeError = new Error('SDK close failure with unpublished supervisor');
    expect((await callDeepSeekHarness('worker', 'first', { cwd: temporaryRoot })).status).toBe('error');
    const barrier = JSON.parse(await readFile(path.join(getDeepSeekRuntimePaths().state, 'cleanup-blocked'), 'utf8'));
    expect(barrier).toMatchObject({ unknownRuntime: true });
    const starts = runtimeBehavior.startCount;
    runtimeBehavior.closeError = undefined;
    runtimeBehavior.runError = undefined;
    expect((await callDeepSeekHarness('worker', 'must not overlap', { cwd: temporaryRoot })).status).toBe('error');
    expect(runtimeBehavior.startCount).toBe(starts);
  });

  it('bounds idle runtimes at eight and refuses evicted session IDs without silently replaying', async () => {
    runtimeBehavior.uniqueSessions = true;
    const sessions: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const result = await callDeepSeekHarness('worker', `fresh ${index}`, { cwd: temporaryRoot });
      expect(result.status).toBe('done');
      sessions.push(result.sessionId!);
    }
    expect((await callDeepSeekHarness('worker', 'touch oldest', { cwd: temporaryRoot, sessionId: sessions[0] })).status).toBe('done');
    expect((await callDeepSeekHarness('worker', 'ninth', { cwd: temporaryRoot })).status).toBe('done');
    expect(runtimeBehavior.closeCount).toBe(1);
    const runs = runtimeBehavior.runCount;
    expect(await callDeepSeekHarness('worker', 'evicted', { cwd: temporaryRoot, sessionId: sessions[1] }))
      .toMatchObject({ status: 'error', failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED });
    expect(runtimeBehavior.runCount).toBe(runs);
    expect((await callDeepSeekHarness('worker', 'still live', { cwd: temporaryRoot, sessionId: sessions[0] })).status).toBe('done');
  });

  it.each([false, true])('drains twelve turns before deleting their root with early SDK failure=%s', async (failBeforeArrival) => {
    runtimeBehavior.uniqueSessions = true;
    const start = vi.spyOn(DeepSeekHarness.prototype, 'start');
    if (failBeforeArrival) start.mockRejectedValueOnce(new Error('controlled startup failure'));
    const prompts = Array.from({ length: 12 }, (_, index) => `fresh ${index}`);
    const gate = createRunGate(prompts);
    const completed: string[] = [];
    const turns = prompts.map((prompt) => gate.startTurn(prompt).then((turn) => {
      completed.push(turn.status);
      return turn;
    }));
    runtimeBehavior.onClose = async () => {
      await writeFile(path.join(temporaryRoot, 'cleanup-observed'), 'closed');
    };
    try {
      if (failBeforeArrival) {
        await expect(gate.waitForArrivals()).rejects.toThrow('A turn completed before reaching the SDK gate.');
      } else {
        await gate.waitForArrivals();
        expect(completed).toHaveLength(0);
        expect(runtimeBehavior.runCount).toBe(12);
        gate.release();
        expect((await Promise.all(turns)).every((turn) => turn.status === 'done')).toBe(true);
        expect(runtimeBehavior.closeCount).toBe(4);
      }
    } finally {
      try {
        await cleanupTestResources();
      } finally {
        start.mockRestore();
      }
    }
    if (failBeforeArrival) {
      expect(runtimeBehavior.runCount).toBe(11);
      expect(completed.filter((status) => status === 'error')).toHaveLength(1);
      expect(completed.filter((status) => status === 'done')).toHaveLength(11);
    } else {
      expect(completed).toEqual(Array.from({ length: 12 }, () => 'done'));
    }
    await expect(readFile(temporaryRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(() => gate.startTurn('after cleanup')).toThrow();
  });

  it('preserves an arrival-wait failure while draining twelve quarantined turns before root deletion', async () => {
    runtimeBehavior.uniqueSessions = true;
    runtimeBehavior.closeError = new Error('unconfirmed cleanup');
    const prompts = Array.from({ length: 12 }, (_, index) => `fresh ${index}`);
    const gate = createRunGate(prompts);
    const completed: string[] = [];
    for (const prompt of prompts) {
      void gate.startTurn(prompt).then((turn) => { completed.push(turn.status); });
    }
    const failure = new Error('controlled arrival-wait failure');
    const exercise = async () => {
      try {
        await gate.waitForArrivals().then(() => {
          expect(completed).toHaveLength(0);
          throw failure;
        });
      } finally {
        await cleanupTestResources();
      }
    };
    await expect(exercise()).rejects.toBe(failure);
    expect(completed).toEqual(Array.from({ length: 12 }, () => 'done'));
    await expect(readFile(temporaryRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves a short-turn assertion failure while draining the held long turn before root deletion', async () => {
    runtimeBehavior.uniqueSessions = true;
    const gate = createRunGate(['hold-first']);
    let longStatus: string | undefined;
    let assertionFailure: unknown;
    void gate.startTurn('hold-first').then((turn) => { longStatus = turn.status; });
    const exercise = async () => {
      try {
        await gate.waitForArrivals();
        const short = await gate.startTurn('fresh');
        expect(short.status).toBe('done');
        expect(longStatus).toBeUndefined();
        try {
          expect(short.status).toBe('error');
        } catch (error) {
          assertionFailure = error;
          throw error;
        }
      } finally {
        await cleanupTestResources();
      }
    };
    const result = await exercise().catch((error: unknown) => error);
    expect(assertionFailure).toBeInstanceOf(Error);
    expect(result).toBe(assertionFailure);
    expect(longStatus).toBe('done');
    await expect(readFile(temporaryRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not evict active or queued turns when pruning idle runtimes', async () => {
    runtimeBehavior.uniqueSessions = true;
    const first = await callDeepSeekHarness('worker', 'first', { cwd: temporaryRoot });
    const gate = createRunGate(['hold']);
    try {
      const active = gate.startTurn('hold', first.sessionId);
      await gate.waitForArrivals();
      expect(runtimeBehavior.runCount).toBe(2);
      const queued = gate.startTurn('queued', first.sessionId);
      for (let index = 0; index < 9; index += 1) {
        expect((await gate.startTurn(`fresh ${index}`)).status).toBe('done');
      }
      gate.release();
      expect((await active).status).toBe('done');
      expect((await queued).status).toBe('done');
      expect((await gate.startTurn('still live', first.sessionId)).status).toBe('done');
    } finally { await gate.drain(); }
  });

  it('bounds the idle cache after simultaneous fresh-turn completions', async () => {
    runtimeBehavior.uniqueSessions = true;
    const prompts = Array.from({ length: 12 }, (_, index) => `fresh ${index}`);
    const gate = createRunGate(prompts);
    try {
      const turns = prompts.map((prompt) => gate.startTurn(prompt));
      await gate.waitForArrivals();
      expect(runtimeBehavior.runCount).toBe(12);
      gate.release();
      expect((await Promise.all(turns)).every((turn) => turn.status === 'done')).toBe(true);
      expect(runtimeBehavior.closeCount).toBe(4);
    } finally { await gate.drain(); }
  });

  it('preserves a completed turn when failed idle eviction has a confirmed quarantine barrier', async () => {
    runtimeBehavior.uniqueSessions = true;
    for (let index = 0; index < 8; index += 1) {
      expect((await callDeepSeekHarness('worker', `fresh ${index}`, { cwd: temporaryRoot })).status).toBe('done');
    }
    runtimeBehavior.closeError = new Error('unconfirmed cleanup');
    runtimeBehavior.onClose = async () => {
      await writeFile(path.join(getDeepSeekRuntimePaths().owners, 'unconfirmed.json'), '{invalid');
    };
    expect(await callDeepSeekHarness('worker', 'ninth', { cwd: temporaryRoot }))
      .toMatchObject({ status: 'done', content: 'ok' });
    expect(JSON.parse(await readFile(path.join(getDeepSeekRuntimePaths().state, 'cleanup-blocked'), 'utf8')))
      .toMatchObject({ unknownRuntime: true });
    const starts = runtimeBehavior.startCount;
    expect((await callDeepSeekHarness('worker', 'blocked', { cwd: temporaryRoot })).status).toBe('error');
    expect(runtimeBehavior.startCount).toBe(starts);
  });

  it('withholds completion when eviction cannot confirm barrier publication', async () => {
    runtimeBehavior.uniqueSessions = true;
    for (let index = 0; index < 8; index += 1) {
      expect((await callDeepSeekHarness('worker', `fresh ${index}`, { cwd: temporaryRoot })).status).toBe('done');
    }
    runtimeStateBehavior.failBarrierPublication = true;
    runtimeBehavior.closeError = new Error('unconfirmed cleanup');
    const events: StreamEvent[] = [];
    expect(await callDeepSeekHarness('worker', 'ninth', { cwd: temporaryRoot, onStream: (event) => { events.push(event); } }))
      .toMatchObject({ status: 'error', content: deepSeekCleanupBlockedMessage() });
    expect(events.some((event) => event.type === 'result' && event.data.success === true)).toBe(false);
    expect(runtimeBehavior.closeCount).toBeGreaterThan(1);
  });

  it('keeps a just-completed long turn live when newer short turns fill the idle cache', async () => {
    runtimeBehavior.uniqueSessions = true;
    const gate = createRunGate(['hold-first']);
    try {
      const longTurn = gate.startTurn('hold-first');
      await gate.waitForArrivals();
      expect(runtimeBehavior.runCount).toBe(1);
      for (let index = 0; index < 8; index += 1) {
        expect((await gate.startTurn(`fresh ${index}`)).status).toBe('done');
      }
      gate.release();
      const completed = await longTurn;
      expect(completed.status).toBe('done');
      expect(runtimeBehavior.closeCount).toBe(1);
      expect((await gate.startTurn('continue completed', completed.sessionId)).status).toBe('done');
    } finally { await gate.drain(); }
  });

  it('still bounds the idle cache when simultaneous evictions are durably quarantined', async () => {
    runtimeBehavior.uniqueSessions = true;
    const prompts = Array.from({ length: 12 }, (_, index) => `fresh ${index}`);
    const gate = createRunGate(prompts);
    runtimeBehavior.closeError = new Error('unconfirmed cleanup');
    try {
      const turns = prompts.map((prompt) => gate.startTurn(prompt));
      await gate.waitForArrivals();
      expect(runtimeBehavior.runCount).toBe(12);
      gate.release();
      expect((await Promise.all(turns)).every((turn) => turn.status === 'done')).toBe(true);
      expect(runtimeBehavior.closeCount).toBe(4);
      const starts = runtimeBehavior.startCount;
      expect((await gate.startTurn('blocked')).status).toBe('error');
      expect(runtimeBehavior.startCount).toBe(starts);
    } finally { await gate.drain(); }
  });

  it('withholds completion when the evicted runtime credential patch cannot be disposed', async () => {
    runtimeBehavior.uniqueSessions = true;
    for (let index = 0; index < 8; index += 1) {
      expect((await callDeepSeekHarness('worker', `fresh ${index}`, { cwd: temporaryRoot })).status).toBe('done');
    }
    runtimeStateBehavior.failPatchDisposal = true;
    const events: StreamEvent[] = [];
    expect((await callDeepSeekHarness('worker', 'ninth', { cwd: temporaryRoot, onStream: (event) => { events.push(event); } })).status)
      .toBe('error');
    expect(events.some((event) => event.type === 'result' && event.data.success === true)).toBe(false);
    expect(runtimeBehavior.closeCount).toBeGreaterThan(1);
  });
});
