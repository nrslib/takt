vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentSessionEvent, CreateAgentSessionOptions, DefaultPackageManager, ResolvedPaths } from '@earendil-works/pi-coding-agent';
import { DebugLogger } from '../shared/utils/debug.js';
import type { StreamEvent } from '../shared/types/provider.js';
import { SessionDiscardedBeforeDispatch } from '../shared/types/session-dispatch.js';
import { runAgent } from '../agents/runner.js';

type MockResolvedPaths = {
  [Kind in 'extensions' | 'skills' | 'prompts' | 'themes']: Array<Pick<ResolvedPaths[Kind][number], 'path' | 'enabled'>>;
} & Pick<ResolvedPaths, 'installFailures'>;

const TRUSTED_EXTENSION_PATH = '/private/tmp/takt-trusted-extension.ts';
const AMBIENT_EXTENSION_PATH = '/private/tmp/takt-ambient-extension.ts';

const mocks = vi.hoisted(() => {
  let listener: ((event: unknown) => void) | undefined;
  let promptOptions: unknown;
  let currentThinkingLevel: string | undefined;
  let promptThinkingLevels: Array<string | undefined> = [];
  let loaderOptions: unknown;
  let extensionLoadErrors: Array<{ path: string; error: string }> = [];
  let loadedExtensions: Array<{ path: string }> = [];
  let extensionLoadErrorSequence: Array<Array<{ path: string; error: string }>> = [];
  let reloadResourceLoader = async (): Promise<void> => undefined;
  let latestExtensionRuntime: {
    refreshTools: () => void;
    setActiveTools: (toolNames: string[]) => void;
    pendingProviderRegistrations: typeof pendingProviderRegistrations;
    pendingNativeProviderRegistrations: unknown[];
    invalidate: () => void;
  } | undefined;
  const createSourceInfo = (sourcePath: string, source: string) => ({
    path: sourcePath,
    source,
    scope: 'temporary' as const,
    origin: 'top-level' as const,
  });
  /** Creates fresh builtin, SDK, trusted, and ambient provenance objects per test. */
  const createDefaultTools = () => [
    { name: 'read', sourceInfo: createSourceInfo('builtin:read', 'builtin') },
    { name: 'grep', sourceInfo: createSourceInfo('builtin:grep', 'builtin') },
    { name: 'find', sourceInfo: createSourceInfo('builtin:find', 'builtin') },
    { name: 'ls', sourceInfo: createSourceInfo('builtin:ls', 'builtin') },
    { name: 'edit', sourceInfo: createSourceInfo('builtin:edit', 'builtin') },
    { name: 'write', sourceInfo: createSourceInfo('builtin:write', 'builtin') },
    { name: 'bash', sourceInfo: createSourceInfo('<sdk:bash>', 'sdk') },
    {
      name: 'trusted_extension_tool',
      sourceInfo: createSourceInfo('/private/tmp/takt-trusted-extension.ts', './trusted-extension.ts'),
    },
    {
      name: 'ambient_extension_tool',
      sourceInfo: createSourceInfo('/private/tmp/takt-ambient-extension.ts', 'npm:ambient-extension'),
    },
  ];
  const createLoadedExtension = (extensionPath: string) => ({
    path: extensionPath,
    resolvedPath: extensionPath,
    sourceInfo: createSourceInfo(extensionPath, extensionPath),
    tools: new Map(),
  });
  let toolDefinitions = createDefaultTools();
  let pendingProviderRegistrations: Array<{
    name: string;
    config: Record<string, unknown>;
    extensionPath: string;
  }> = [];
  let sessionSequence = 0;
  let activeToolNames: string[] = [];

  const assistantMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: 'hello from pi' }],
    stopReason: 'stop',
  };

  const session = {
    sessionId: 'sdk-session-0',
    model: { provider: 'test', id: 'model' } as { provider: string; id: string } | undefined,
    messages: [],
    setActiveToolsByName: vi.fn((toolNames: string[]) => {
      activeToolNames = [...toolNames];
    }),
    getActiveToolNames: vi.fn(() => [...activeToolNames]),
    setModel: vi.fn(async () => undefined),
    setThinkingLevel: vi.fn((level: string) => {
      currentThinkingLevel = level;
    }),
    getAllTools: vi.fn(() => toolDefinitions),
    bindExtensions: vi.fn(async () => undefined),
    dispose: vi.fn(),
    hasExtensionHandlers: vi.fn(() => false),
    extensionRunner: { emit: vi.fn(async () => undefined) },
    subscribe: vi.fn((callback: (event: unknown) => void) => {
      listener = callback;
      return vi.fn();
    }),
    prompt: vi.fn(async (_prompt: string, options?: unknown) => {
      promptThinkingLevels.push(currentThinkingLevel);
      promptOptions = options;
      listener?.({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'hello from pi' },
      });
      listener?.({ type: 'message_end', message: assistantMessage });
    }),
    abort: vi.fn(async () => undefined),
    getLastAssistantText: vi.fn(() => 'hello from pi'),
  };

  const modelRuntime = {
    getModel: vi.fn((provider: string, modelId: string): { provider: string; id: string } | undefined => ({
      provider,
      id: modelId,
    })),
    getModels: vi.fn(() => [{ provider: 'test', id: 'model' }]),
    registerProvider: vi.fn(),
    registerNativeProvider: vi.fn(),
    streamSimple: vi.fn(),
    completeSimple: vi.fn(),
  };

  const packageManager = {
    getInstalledPath: vi.fn<DefaultPackageManager['getInstalledPath']>(() => undefined),
    resolveExtensionSources: vi.fn(async (
      ..._args: Parameters<DefaultPackageManager['resolveExtensionSources']>
    ): Promise<MockResolvedPaths> => ({ extensions: [], skills: [], prompts: [], themes: [] })),
  };
  const projectPackageLookup = {
    getInstalledPath: vi.fn<DefaultPackageManager['getInstalledPath']>(() => undefined),
  };
  const sessionManager = {
    inMemory: vi.fn(() => ({ newSession: vi.fn() })),
  };
  const extensionResult = (errors = extensionLoadErrors) => ({
    extensions: loadedExtensions,
    errors,
    runtime: latestExtensionRuntime = {
      pendingProviderRegistrations,
      pendingNativeProviderRegistrations: [],
      invalidate: mocks.extensionRuntimeInvalidate,
      setActiveTools: vi.fn((toolNames: string[]) => {
        mocks.session.setActiveToolsByName(toolNames);
      }),
      refreshTools: vi.fn(() => {
        mocks.session.setActiveToolsByName(toolDefinitions.map((tool) => tool.name));
      }),
    },
  });

  return {
    session,
    modelRuntime,
    packageManager,
    projectPackageLookup,
    createAgentSession: vi.fn(async (_options?: CreateAgentSessionOptions) => {
      session.sessionId = `sdk-session-${++sessionSequence}`;
      return { session, extensionsResult: extensionResult() };
    }),
    modelRuntimeCreate: vi.fn(async () => ({ ...modelRuntime })),
    extensionRuntimeInvalidate: vi.fn(),
    resourceLoader: vi.fn(function (options: unknown) {
      loaderOptions = options;
      const errors = extensionLoadErrorSequence.shift() ?? extensionLoadErrors;
      const additionalExtensionPaths = (
        options as { additionalExtensionPaths?: unknown }
      ).additionalExtensionPaths;
      if (
        errors.length === 0
        && loadedExtensions.length === 0
        && Array.isArray(additionalExtensionPaths)
      ) {
        loadedExtensions = additionalExtensionPaths
          .filter((extensionPath): extensionPath is string => typeof extensionPath === 'string')
          .map(createLoadedExtension);
      }
      return {
        reload: vi.fn(() => reloadResourceLoader()),
        getExtensions: vi.fn(() => extensionResult(errors)),
      };
    }),
    createBashToolDefinition: vi.fn(() => ({ name: 'bash' })),
    packageManagerConstructor: vi.fn(function ({ settingsManager }: { settingsManager: { projectTrusted?: boolean } }) {
      return settingsManager.projectTrusted ? projectPackageLookup : packageManager;
    }),
    settingsManagerInMemory: vi.fn((_settings: unknown, options?: { projectTrusted?: boolean }) => ({
      projectTrusted: options?.projectTrusted,
    })),
    sessionManager,
    getAgentDir: vi.fn(() => path.join(tmpdir(), 'pi-agent-test')),
    getPromptOptions: () => promptOptions,
    getPromptThinkingLevels: () => [...promptThinkingLevels],
    getLoaderOptions: () => loaderOptions,
    emit: (event: unknown) => listener?.(event),
    resetTransient: () => {
      listener = undefined;
      latestExtensionRuntime = undefined;
      promptOptions = undefined;
      currentThinkingLevel = undefined;
      promptThinkingLevels = [];
      loaderOptions = undefined;
      extensionLoadErrors = [];
      loadedExtensions = [];
      pendingProviderRegistrations = [];
      toolDefinitions = createDefaultTools();
      activeToolNames = [];
      mocks.session.setActiveToolsByName.mockClear();
      mocks.session.getActiveToolNames.mockClear();
      mocks.session.bindExtensions.mockReset();
      mocks.session.bindExtensions.mockResolvedValue(undefined);
      mocks.session.setModel.mockClear();
      mocks.session.setThinkingLevel.mockClear();
      mocks.session.prompt.mockClear();
      mocks.session.abort.mockClear();
      mocks.session.dispose.mockClear();
      mocks.session.hasExtensionHandlers.mockClear();
      mocks.session.extensionRunner.emit.mockClear();
      mocks.session.getLastAssistantText.mockClear();
      mocks.session.getAllTools.mockClear();
      mocks.session.getAllTools.mockImplementation(() => toolDefinitions);
      mocks.createAgentSession.mockClear();
      mocks.resourceLoader.mockClear();
      mocks.extensionRuntimeInvalidate.mockClear();
      extensionLoadErrorSequence = [];
      reloadResourceLoader = async () => undefined;
      mocks.packageManagerConstructor.mockClear();
      mocks.settingsManagerInMemory.mockClear();
      mocks.packageManager.getInstalledPath.mockReset();
      mocks.packageManager.getInstalledPath.mockReturnValue(undefined);
      mocks.packageManager.resolveExtensionSources.mockReset();
      mocks.packageManager.resolveExtensionSources.mockResolvedValue({
        extensions: [], skills: [], prompts: [], themes: [],
      });
      mocks.projectPackageLookup.getInstalledPath.mockReset();
      mocks.projectPackageLookup.getInstalledPath.mockReturnValue(undefined);
      mocks.modelRuntime.getModel.mockClear();
      mocks.modelRuntime.getModels.mockClear();
      mocks.modelRuntime.registerProvider.mockClear();
      mocks.modelRuntime.registerNativeProvider.mockClear();
      mocks.modelRuntime.completeSimple.mockReset();
    },
    setExtensionLoadErrors: (errors: Array<{ path: string; error: string }>) => {
      extensionLoadErrors = errors;
    },
    setLoadedExtensions: (extensions: Array<{ path: string }>) => {
      loadedExtensions = extensions;
    },
    setToolDefinitions: (tools: typeof toolDefinitions) => {
      toolDefinitions = tools;
    },
    addToolDefinition: (tool: (typeof toolDefinitions)[number]) => {
      toolDefinitions = [...toolDefinitions, tool];
    },
    triggerRuntimeRefreshTools: () => {
      latestExtensionRuntime?.refreshTools();
    },
    triggerRuntimeSetActiveTools: (toolNames: string[]) => {
      latestExtensionRuntime?.setActiveTools(toolNames);
    },
    setExtensionLoadErrorSequence: (sequence: Array<Array<{ path: string; error: string }>>) => {
      extensionLoadErrorSequence = sequence;
    },
    setReloadResourceLoader: (reload: () => Promise<void>) => {
      reloadResourceLoader = reload;
    },
    setPendingProviderRegistrations: (registrations: Array<{
      name: string;
      config: Record<string, unknown>;
      extensionPath: string;
    }>) => {
      pendingProviderRegistrations = registrations;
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

import { callPi, completePiCompactionAssessment } from '../infra/pi/client.js';

/** Builds mutable SDK metadata so tests can model provenance tampering. */
function sourceInfo(sourcePath: string, source: string) {
  return {
    path: sourcePath,
    source,
    scope: 'temporary' as const,
    origin: 'top-level' as const,
  };
}

/** Creates a registry entry with provenance independent of the extension fixture. */
function piTool(name: string, sourcePath: string, source: string) {
  return { name, sourceInfo: sourceInfo(sourcePath, source) };
}

/** Builds an owned tool map, optionally giving tool definitions inconsistent paths. */
function extensionRecord(
  extensionPath: string,
  source: string,
  toolNames: readonly string[] = ['trusted_extension_tool'],
  toolSourcePath = extensionPath,
) {
  const extensionSourceInfo = sourceInfo(extensionPath, source);
  return {
    path: extensionPath,
    resolvedPath: extensionPath,
    sourceInfo: extensionSourceInfo,
    tools: new Map(toolNames.map((name) => [
      name,
      { name, sourceInfo: sourceInfo(toolSourcePath, source) },
    ])),
  };
}

/** Configures both package resolution and loaded definitions for explicit sources. */
function configureExplicitExtensions(
  extensions: ReadonlyArray<{
    source: string;
    path: string;
    toolNames?: readonly string[];
  }>,
): void {
  for (const extension of extensions) {
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce({
      extensions: [{ enabled: true, path: extension.path }],
      skills: [],
      prompts: [],
      themes: [],
    });
  }
  mocks.setLoadedExtensions(extensions.map((extension) => extensionRecord(
    extension.path,
    extension.source,
    extension.toolNames,
  )));
}

/** Calls the loader's real execution hook without starting a model request. */
function invokeToolGuard(toolName: string): unknown {
  const options = mocks.getLoaderOptions();
  if (!options || typeof options !== 'object' || !('extensionFactories' in options)
    || !Array.isArray(options.extensionFactories)) {
    throw new Error('Missing loader execution guard factory');
  }
  const guardFactory = options.extensionFactories.find((factory) => typeof factory === 'function');
  if (typeof guardFactory !== 'function') throw new Error('Missing loader execution guard factory');
  const handlers = new Map<string, unknown>();
  guardFactory({ on: (name: string, handler: unknown) => handlers.set(name, handler) });
  const guard = handlers.get('tool_call');
  if (typeof guard !== 'function') throw new Error('Missing execution hook');
  return guard({ toolName });
}

/** Supplies stable logical-session options for isolated client policy tests. */
function sessionOptions(id: string) {
  return {
    cwd: path.join(tmpdir(), 'takt-pi-project'),
    sessionId: id,
    model: 'test/model',
  };
}

type PiCodingAgentModule = typeof import('@earendil-works/pi-coding-agent');
type PiAiModule = typeof import('@earendil-works/pi-ai');

async function createActualPiSession(
  codingAgent: PiCodingAgentModule,
  piAi: PiAiModule,
  cwd: string,
  agentDir: string,
  settingsManager: ReturnType<PiCodingAgentModule['SettingsManager']['inMemory']>,
  resourceLoader: InstanceType<PiCodingAgentModule['DefaultResourceLoader']>,
) {
  const modelRuntime = await codingAgent.ModelRuntime.create({
    credentials: new piAi.InMemoryCredentialStore(),
    modelsPath: null,
    modelsStore: new piAi.InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });

  return codingAgent.createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    resourceLoader,
    sessionManager: codingAgent.SessionManager.inMemory(cwd),
    settingsManager,
  });
}

describe('Pi SDK client', () => {
  it('registers an extension tool through the real Pi SDK lifecycle', async () => {
    const codingAgent = await vi.importActual<PiCodingAgentModule>('@earendil-works/pi-coding-agent');
    const piAi = await vi.importActual<PiAiModule>('@earendil-works/pi-ai');
    const root = mkdtempSync(path.join(tmpdir(), 'takt-pi-sdk-real-'));
    const cwd = path.join(root, 'project');
    const agentDir = path.join(root, 'agent');
    const extensionPath = path.join(root, 'extension.js');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(extensionPath, `
export default function registerLifecycleTool(pi) {
  pi.on('session_start', () => {
    pi.registerTool({
      name: 'takt_pi_sdk_lifecycle_tool',
      label: 'TAKT Pi SDK lifecycle tool',
      description: 'Credential-free SDK compatibility fixture',
      parameters: { type: 'object', properties: {} },
      async execute() {
        return { content: [{ type: 'text', text: 'ok' }], details: {} };
      },
    });
  });
}
`, 'utf8');

    let session: InstanceType<PiCodingAgentModule['AgentSession']> | undefined;
    try {
      const settingsManager = codingAgent.SettingsManager.inMemory({}, { projectTrusted: false });
      const resourceLoader = new codingAgent.DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager,
        additionalExtensionPaths: [extensionPath],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      });
      await resourceLoader.reload();
      const result = await createActualPiSession(
        codingAgent,
        piAi,
        cwd,
        agentDir,
        settingsManager,
        resourceLoader,
      );
      session = result.session;

      expect(result.extensionsResult.errors).toEqual([]);
      const bindErrors: unknown[] = [];
      await session.bindExtensions({
        mode: 'print',
        onError: (error) => bindErrors.push(error),
      });
      expect(bindErrors).toEqual([]);
      expect(session.getAllTools().map((tool) => tool.name)).toContain('takt_pi_sdk_lifecycle_tool');

      const registeredTool = result.extensionsResult.extensions
        .flatMap((extension) => [...extension.tools.values()])
        .find((tool) => tool.definition.name === 'takt_pi_sdk_lifecycle_tool');
      const sessionTool = session.getAllTools()
        .find((tool) => tool.name === 'takt_pi_sdk_lifecycle_tool');
      expect(registeredTool).toBeDefined();
      expect(sessionTool).toBeDefined();
      expect(sessionTool!.sourceInfo.source).toBe(registeredTool!.sourceInfo.source);
      expect(path.resolve(cwd, sessionTool!.sourceInfo.path))
        .toBe(path.resolve(cwd, registeredTool!.sourceInfo.path));
      expect(path.resolve(cwd, registeredTool!.sourceInfo.path)).toBe(extensionPath);

      session.setActiveToolsByName(['takt_pi_sdk_lifecycle_tool']);
      expect(session.getActiveToolNames()).toEqual(['takt_pi_sdk_lifecycle_tool']);
    } finally {
      session?.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('discards failed extension registrations and subscriptions in the real Pi SDK', async () => {
    const codingAgent = await vi.importActual<PiCodingAgentModule>('@earendil-works/pi-coding-agent');
    const piAi = await vi.importActual<PiAiModule>('@earendil-works/pi-ai');
    const root = mkdtempSync(path.join(tmpdir(), 'takt-pi-sdk-failed-extension-'));
    const cwd = path.join(root, 'project');
    const agentDir = path.join(root, 'agent');
    const observedEvents: unknown[] = [];
    let healthyFactoryStarted = false;
    mkdirSync(cwd, { recursive: true });

    let session: InstanceType<PiCodingAgentModule['AgentSession']> | undefined;
    try {
      const settingsManager = codingAgent.SettingsManager.inMemory({}, { projectTrusted: false });
      const resourceLoader = new codingAgent.DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager,
        extensionFactories: [
          (pi) => {
            pi.events.on('takt_failed_factory_probe', (data) => observedEvents.push(data));
            pi.registerProvider('failed-factory-provider', {});
            pi.registerTool({
              name: 'failed_factory_tool',
              label: 'Failed factory tool',
              description: 'Must be discarded with its failed factory',
              parameters: { type: 'object', properties: {} },
              async execute() {
                return { content: [{ type: 'text', text: 'failed' }], details: {} };
              },
            });
            throw new Error('factory failed');
          },
          (pi) => {
            pi.on('session_start', () => {
              healthyFactoryStarted = true;
              pi.events.emit('takt_failed_factory_probe', 'healthy extension reached session_start');
              pi.registerTool({
                name: 'healthy_factory_tool',
                label: 'Healthy factory tool',
                description: 'Retains provenance after another factory fails',
                parameters: { type: 'object', properties: {} },
                async execute() {
                  return { content: [{ type: 'text', text: 'ok' }], details: {} };
                },
              });
            });
          },
        ],
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      });
      await resourceLoader.reload();

      const extensionsResult = resourceLoader.getExtensions();
      expect(extensionsResult.errors).toHaveLength(1);
      expect(extensionsResult.extensions).toHaveLength(1);
      expect(extensionsResult.runtime.pendingProviderRegistrations).toEqual([]);

      const result = await createActualPiSession(
        codingAgent,
        piAi,
        cwd,
        agentDir,
        settingsManager,
        resourceLoader,
      );
      session = result.session;
      await session.bindExtensions({ mode: 'print' });

      expect(healthyFactoryStarted).toBe(true);
      expect(observedEvents).toEqual([]);
      const registeredTools = extensionsResult.extensions
        .flatMap((extension) => [...extension.tools.values()]);
      expect(registeredTools.map((tool) => tool.definition.name)).toEqual(['healthy_factory_tool']);
      const registeredTool = registeredTools[0]!;
      const sessionTools = session.getAllTools();
      expect(sessionTools.map((tool) => tool.name)).not.toContain('failed_factory_tool');
      const sessionTool = sessionTools.find((tool) => tool.name === 'healthy_factory_tool');
      expect(sessionTool).toBeDefined();
      expect(sessionTool!.sourceInfo.source).toBe(registeredTool.sourceInfo.source);
      expect(path.resolve(cwd, sessionTool!.sourceInfo.path))
        .toBe(path.resolve(cwd, registeredTool.sourceInfo.path));
      session.setActiveToolsByName(['healthy_factory_tool']);
      expect(session.getActiveToolNames()).toEqual(['healthy_factory_tool']);
    } finally {
      session?.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('streams text and returns the SDK session response', async () => {
    mocks.resetTransient();
    const events: string[] = [];
    const onActivity = vi.fn();

    const response = await callPi('worker', 'do the work', {
      ...sessionOptions('pi-sdk-success'),
      onStream: (event) => events.push(event.type),
      onActivity,
    });

    expect(response.status).toBe('done');
    expect(response.content).toBe('hello from pi');
    expect(response.sessionId).toMatch(/^sdk-session-\d+$/u);
    expect(events).toEqual(['init', 'text', 'result']);
    expect(onActivity).toHaveBeenCalledOnce();
    expect(onActivity).toHaveBeenCalledWith({ kind: 'attempt_started' });
    expect(mocks.modelRuntimeCreate).toHaveBeenCalledWith({
      credentials: expect.anything(),
      modelsPath: path.join(tmpdir(), 'pi-agent-test', 'models.json'),
      modelsStore: expect.anything(),
      allowModelNetwork: false,
      refreshOnCreate: true,
    });
    expect(mocks.settingsManagerInMemory).toHaveBeenCalledWith({}, { projectTrusted: false });
    expect(mocks.sessionManager.inMemory).toHaveBeenCalledWith(
      path.join(tmpdir(), 'takt-pi-project'),
      { id: 'pi-sdk-success' },
    );
    expect(mocks.session.bindExtensions).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'print',
      onError: expect.any(Function),
    }));
  });

  it.each(
    (['threshold', 'overflow', 'manual', undefined] as const).flatMap((reason) =>
      ([true, false, undefined] as const).flatMap((willRetry) =>
        (['success', 'missing-result', 'aborted', 'error'] as const).map((outcome) => ({ reason, willRetry, outcome })))),
  )('notifies TAKT only for successful automatic compaction without SDK continuation ($reason, willRetry=$willRetry, $outcome)', async ({ reason, willRetry, outcome }) => {
    mocks.resetTransient();
    const prompt = mocks.session.prompt.getMockImplementation()!;
    mocks.session.prompt.mockImplementationOnce(async (...args) => {
      await prompt(...args);
      // Missing reason/willRetry probes an unclassified runtime event, not a valid SDK event.
      type CompactionEnd = Extract<AgentSessionEvent, { type: 'compaction_end' }>;
      mocks.emit({
        type: 'compaction_end',
        ...(reason === undefined ? {} : { reason }),
        ...(willRetry === undefined ? {} : { willRetry }),
        aborted: outcome === 'aborted',
        errorMessage: outcome === 'error' ? 'failed summary' : undefined,
        result: outcome === 'missing-result' ? undefined : { summary: 'earlier context', firstKeptEntryId: 'entry-1', tokensBefore: 120000 },
      } satisfies Omit<CompactionEnd, 'reason' | 'willRetry'> & Partial<Pick<CompactionEnd, 'reason' | 'willRetry'>>);
    });
    const sessions: string[] = [];
    const result = await callPi('reviewer', 'review', {
      ...sessionOptions('compaction-event-matrix'),
      permissionMode: 'readonly',
      onStream: (event) => { if (event.type === 'context_compacted') sessions.push(event.data.sessionId!); },
    });
    const notified = (reason === 'threshold' || reason === 'overflow') && willRetry === false && outcome === 'success';
    expect(result.status).toBe('done');
    expect(sessions).toEqual(notified ? [result.sessionId] : []);
  });

  it.each([
    { reason: 'overflow', willRetry: true, promptCalls: 1 },
    { reason: 'overflow', willRetry: false, promptCalls: 2 },
    { reason: 'threshold', willRetry: false, promptCalls: 2 },
  ] as const)('coordinates Phase 1 replay with Pi SDK continuation ($reason, willRetry=$willRetry)', async ({ reason, willRetry, promptCalls }) => {
    mocks.resetTransient();
    const sdkContinue = vi.fn(async () => {
      mocks.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'SDK continued review' } });
      mocks.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
    });
    let confirmStopped!: () => void;
    const stopped = new Promise<void>((resolve) => { confirmStopped = resolve; });
    let abortRequested!: () => void;
    const abortStarted = new Promise<void>((resolve) => { abortRequested = resolve; });
    if (!willRetry) {
      mocks.session.abort.mockImplementationOnce(() => {
        abortRequested();
        return stopped.then(() => undefined);
      });
    }
    mocks.session.prompt.mockImplementationOnce(async () => {
      mocks.emit({ type: 'agent_start' });
      mocks.emit({
        type: 'compaction_end', reason, willRetry, aborted: false,
        result: { summary: 'earlier context', firstKeptEntryId: 'entry-1', tokensBefore: 120000 },
      } satisfies AgentSessionEvent);
      if (willRetry) {
        await sdkContinue();
      } else {
        await abortStarted;
        mocks.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted' } });
      }
    });
    const sessionIds: string[] = [];
    const { model, ...options } = sessionOptions(`runner-compaction-${reason}-${willRetry}`);
    const original = 'Review the remaining call path';
    const recovery = `${original}\n\nProgress notes: checked caller; check provider next.`;
    const run = runAgent(undefined, original, {
      ...options,
      executionPhase: 1,
      edit: false,
      resolvedExecution: { provider: 'pi', model, providerOptions: undefined, permissionMode: 'readonly' },
      progressNotesRecorder: { observe: vi.fn(), finish: vi.fn(), recoveryInstruction: () => recovery },
      onStream: (event) => { if (event.type === 'init') sessionIds.push(event.data.sessionId!); },
    });
    if (!willRetry) {
      try {
        await abortStarted;
        await mocks.session.prompt.mock.results[0]?.value;
        await setImmediate();
        expect(mocks.session.prompt).toHaveBeenCalledOnce();
      } finally {
        confirmStopped();
      }
    }
    const result = await run;

    expect(result.status).toBe('done');
    expect(result.content).toBe(willRetry ? 'SDK continued review' : 'hello from pi');
    expect(sdkContinue).toHaveBeenCalledTimes(willRetry ? 1 : 0);
    expect(mocks.session.abort).toHaveBeenCalledTimes(willRetry ? 0 : 1);
    expect(mocks.session.prompt).toHaveBeenCalledTimes(promptCalls);
    expect(mocks.session.prompt.mock.calls.map(([instruction]) => instruction)).toEqual(willRetry ? [original] : [original, recovery]);
    expect(sessionIds).toEqual(Array(promptCalls).fill(result.sessionId));
    expect(mocks.createAgentSession).toHaveBeenCalledOnce();
  });

  it('protects the compacted Pi runtime from a concurrent configuration change until recovery releases it', async () => {
    mocks.resetTransient();
    const options = sessionOptions('pi-config-during-compaction-recovery');
    const changedOptions = { ...options, providerOptions: { noSkills: true } };
    const originalDispose = vi.fn();
    const createSession = mocks.createAgentSession.getMockImplementation()!;
    mocks.createAgentSession.mockImplementationOnce(async () => {
      const original = await createSession();
      return { ...original, session: { ...original.session, dispose: originalDispose } };
    });
    let competingCall: ReturnType<typeof callPi> | undefined;
    mocks.session.prompt.mockImplementationOnce(async () => {
      competingCall = callPi('worker', 'use the new configuration', changedOptions);
      mocks.emit({
        type: 'compaction_end', reason: 'threshold', willRetry: false, aborted: false,
        result: { summary: 'earlier context', firstKeptEntryId: 'entry-1', tokensBefore: 120000 },
      } satisfies AgentSessionEvent);
    });
    let release: (() => void) | undefined;
    const retainCompactedSession = (handoff: () => void) => { release = handoff; };

    try {
      const initial = await callPi('worker', 'original assignment', { ...options, stopOnCompaction: true, retainCompactedSession });
      expect(initial.status).toBe('done');
      expect(await competingCall).toMatchObject({
        status: 'error', error: 'Cannot change Pi session configuration during compaction recovery',
      });
      expect(originalDispose).not.toHaveBeenCalled();

      const replay = { ...options, sessionId: initial.sessionId, retainCompactedSession, resumeCompactedSession: true as const };
      mocks.modelRuntime.completeSimple.mockResolvedValueOnce({
        role: 'assistant', content: [{ type: 'text', text: '{"decision":"needs_recovery"}' }], stopReason: 'stop',
        usage: { input: 3, output: 2, totalTokens: 5, cacheRead: 0, cacheWrite: 0 },
      });
      expect(await completePiCompactionAssessment('assessor', 'check the original turn', replay))
        .toMatchObject({ status: 'done', content: '{"decision":"needs_recovery"}' });
      expect(await callPi('worker', 'resume the original assignment', replay))
        .toMatchObject({ status: 'done', sessionId: initial.sessionId });
      expect(mocks.createAgentSession).toHaveBeenCalledOnce();
    } finally {
      release?.();
    }

    expect(await callPi('worker', 'use the new configuration after recovery', changedOptions)).toMatchObject({ status: 'done' });
    expect(originalDispose).toHaveBeenCalledOnce();
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(2);
  });

  it('accepts a completed REJECT after post-turn compaction without replaying the review', async () => {
    mocks.resetTransient();
    const original = 'Review the remaining call path';
    const verdict = 'REJECT: src/retry.ts reads the same record twice.';
    mocks.session.prompt.mockImplementationOnce(async () => {
      mocks.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: verdict } });
      mocks.emit({ type: 'agent_end', messages: [] });
      mocks.emit({
        type: 'compaction_end', reason: 'threshold', willRetry: false, aborted: false,
        result: { summary: 'earlier context', firstKeptEntryId: 'entry-1', tokensBefore: 120000 },
      } satisfies AgentSessionEvent);
    });
    const completeSimple = vi.fn().mockResolvedValueOnce({
      role: 'assistant', content: [{ type: 'text', text: '{"decision":"complete"}' }], stopReason: 'stop',
      usage: { input: 12, output: 2, totalTokens: 14, cacheRead: 0, cacheWrite: 0 },
    });
    mocks.modelRuntimeCreate.mockResolvedValueOnce({ ...mocks.modelRuntime, completeSimple });
    const { cwd, sessionId } = sessionOptions('runner-compaction-complete');
    const extensionModel = { provider: 'extension-provider', id: 'custom-chat' };
    const extensionSource = './review-model.ts';
    const extensionPath = '/private/tmp/takt-review-model.ts';
    configureExplicitExtensions([{ source: extensionSource, path: extensionPath, toolNames: [] }]);
    mocks.setPendingProviderRegistrations([{
      name: extensionModel.provider,
      config: { apiKey: 'extension-credential' },
      extensionPath,
    }]);
    const previousModel = mocks.session.model;
    mocks.session.model = extensionModel;
    const providerOptions = { pi: { extensions: [extensionSource] } };
    const recoveryInstruction = vi.fn(() => original);
    const onStream = vi.fn();
    try {
      const result = await runAgent(undefined, original, {
        cwd,
        sessionId,
        executionPhase: 1,
        edit: false,
        resolvedExecution: { provider: 'pi', model: `${extensionModel.provider}/${extensionModel.id}`, providerOptions, permissionMode: 'readonly' },
        progressNotesRecorder: { observe: vi.fn(), finish: vi.fn(), recoveryInstruction },
        onStream,
      });

      expect(result).toMatchObject({ status: 'done', content: verdict });
    } finally {
      mocks.session.model = previousModel;
    }

    expect(mocks.session.abort).not.toHaveBeenCalled();
    expect(recoveryInstruction).toHaveBeenCalledOnce();
    expect(mocks.session.prompt).toHaveBeenCalledExactlyOnceWith(original, undefined);
    expect(mocks.createAgentSession).toHaveBeenCalledOnce();
    expect(mocks.modelRuntime.registerProvider).toHaveBeenCalledWith(extensionModel.provider, { apiKey: 'extension-credential' });
    expect(completeSimple).toHaveBeenCalledExactlyOnceWith(extensionModel, {
      systemPrompt: expect.any(String),
      messages: [{ role: 'user', content: expect.stringContaining(verdict), timestamp: expect.any(Number) }],
    }, expect.objectContaining({ cacheRetention: 'none' }));
    expect(onStream.mock.calls.flat().map((event) => event.data.text).filter(Boolean)).toEqual([verdict]);
  });

  it.each([
    { name: 'applied edits', toolName: 'edit', isError: false, expected: 'done', toolCalls: 5 },
    { name: 'repeated reads', toolName: 'read', isError: false, expected: 'error', toolCalls: 4 },
    { name: 'failed edits', toolName: 'edit', isError: true, expected: 'error', toolCalls: 4 },
  ] as const)('counts Pi edits with the same success text as new recovery progress ($name)', async ({
    name, toolName, isError, expected, toolCalls,
  }) => {
    mocks.resetTransient();
    const { createEditTool } = await vi.importActual<PiCodingAgentModule>('@earendil-works/pi-coding-agent');
    const { model, ...options } = sessionOptions(`pi-compaction-progress-${name}`);
    const filePath = 'retry.ts';
    let fileContent = 'export const version = 0;\n';
    const edit = createEditTool(options.cwd, {
      operations: {
        access: async () => {},
        readFile: async () => Buffer.from(fileContent),
        writeFile: async (_path, content) => { fileContent = content; },
      },
    });
    let turn = 0;
    const toolResults: Array<Extract<StreamEvent, { type: 'tool_result' }>['data']> = [];
    let response: Awaited<ReturnType<typeof runAgent>> | undefined;
    await mocks.session.prompt.withImplementation(async () => {
      turn++;
      if (turn === 6) {
        mocks.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Work complete.' } });
        return;
      }
      const toolCallId = `call-${turn}`;
      const args = {
        path: filePath,
        edits: [{ oldText: `version = ${turn - 1}`, newText: `version = ${turn}` }],
      };
      const result = toolName === 'edit' && !isError
        ? await edit.execute(toolCallId, args)
        : { content: [{ type: 'text', text: isError ? 'Unable to apply edit' : fileContent }] };
      mocks.emit({ type: 'tool_execution_start', toolCallId, toolName, args } satisfies AgentSessionEvent);
      mocks.emit({ type: 'tool_execution_end', toolCallId, toolName, result, isError } satisfies AgentSessionEvent);
      mocks.emit({
        type: 'compaction_end', reason: 'threshold', willRetry: false, aborted: false,
        result: { summary: 'earlier context', firstKeptEntryId: 'entry-1', tokensBefore: 120000 },
      } satisfies AgentSessionEvent);
    }, async () => {
      response = await runAgent(undefined, 'Work on retry.ts', {
        ...options,
        executionPhase: 1,
        edit: true,
        resolvedExecution: { provider: 'pi', model, providerOptions: undefined, permissionMode: 'edit' },
        progressNotesRecorder: { observe: vi.fn(), finish: vi.fn(), recoveryInstruction: () => 'Finish work on retry.ts' },
        onStream: (event) => { if (event.type === 'tool_result') toolResults.push(event.data); },
      });
    });

    expect(response).toMatchObject(expected === 'done'
      ? { status: 'done', content: 'Work complete.' }
      : { status: 'error', error: 'Provider compaction recovery limit reached' });
    expect(toolResults).toHaveLength(toolCalls);
    expect(fileContent).toBe(`export const version = ${expected === 'done' ? toolCalls : 0};\n`);
    const content = toolResults[0]!.content;
    expect(content).not.toBe('');
    expect(toolResults).toEqual(Array.from({ length: toolCalls }, (_item, index) => ({
      id: `call-${index + 1}`,
      content,
      isError,
      ...(expected === 'done' ? { fileChangeApplied: true } : {}),
    })));
  });

  it('invalidates extension runtime when SDK session creation fails', async () => {
    mocks.resetTransient();
    mocks.createAgentSession.mockRejectedValueOnce(new Error('session creation failed'));

    const response = await callPi('worker', 'create the session', {
      ...sessionOptions('pi-sdk-session-creation-failure'),
    });

    expect(response.status).toBe('error');
    expect(mocks.extensionRuntimeInvalidate).toHaveBeenCalledOnce();
  });

  it('resolves npm extension sources temporarily when no user install exists', async () => {
    mocks.resetTransient();
    const temporary = {
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'extension.ts') }],
      skills: [{ enabled: true, path: path.join(tmpdir(), 'SKILL.md') }],
      prompts: [],
      themes: [],
    };
    mocks.projectPackageLookup.getInstalledPath.mockImplementation(() => {
      throw new Error('project lookup failed');
    });
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce(temporary);

    await callPi('worker', 'use the extension', {
      ...sessionOptions('pi-sdk-extension'),
      providerOptions: {
        extensions: ['npm:example-extension'],
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      },
    });

    expect(mocks.projectPackageLookup.getInstalledPath).toHaveBeenCalledWith(
      'npm:example-extension',
      'project',
    );
    expect(mocks.packageManager.getInstalledPath).toHaveBeenCalledWith(
      'npm:example-extension',
      'user',
    );
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledOnce();
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledWith(
      ['npm:example-extension'],
      { temporary: true },
    );
    expect(mocks.getLoaderOptions()).toMatchObject({
      additionalExtensionPaths: [path.join(tmpdir(), 'extension.ts')],
      additionalSkillPaths: [path.join(tmpdir(), 'SKILL.md')],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
  });

  it('appends the TAKT system prompt to the Pi prompt by default', async () => {
    mocks.resetTransient();

    await callPi('worker', 'implement', {
      ...sessionOptions('pi-system-prompt-default'),
      systemPrompt: 'TAKT runtime prompt',
    });

    const loaderOptions = mocks.getLoaderOptions() as {
      systemPrompt?: string;
      appendSystemPrompt?: unknown;
      appendSystemPromptOverride?: (base: string[]) => string[];
    };
    expect(loaderOptions.systemPrompt).toBeUndefined();
    expect(loaderOptions.appendSystemPrompt).toBeUndefined();
    expect(typeof loaderOptions.appendSystemPromptOverride).toBe('function');
    expect(loaderOptions.appendSystemPromptOverride?.(['discovered append'])).toEqual([
      'discovered append',
      'TAKT runtime prompt',
    ]);
    expect(loaderOptions.appendSystemPromptOverride?.([])).toEqual(['TAKT runtime prompt']);
  });

  it('replaces the Pi system prompt when systemPromptMode is replace', async () => {
    mocks.resetTransient();

    await callPi('worker', 'implement', {
      ...sessionOptions('pi-system-prompt-replace'),
      systemPrompt: 'TAKT runtime prompt',
      providerOptions: { systemPromptMode: 'replace' },
    });

    const loaderOptions = mocks.getLoaderOptions() as Record<string, unknown>;
    expect(loaderOptions.systemPrompt).toBe('TAKT runtime prompt');
    expect(loaderOptions.appendSystemPrompt).toBeUndefined();
    expect(loaderOptions.appendSystemPromptOverride).toBeUndefined();
  });

  it('preserves a discovered APPEND_SYSTEM.md when appending the TAKT prompt', async () => {
    mocks.resetTransient();

    await callPi('worker', 'implement', {
      ...sessionOptions('pi-system-prompt-append-discovery'),
      systemPrompt: 'TAKT runtime prompt',
    });

    const loaderOptions = mocks.getLoaderOptions() as {
      appendSystemPromptOverride?: (base: string[]) => string[];
    };
    expect(typeof loaderOptions.appendSystemPromptOverride).toBe('function');

    const codingAgent = await vi.importActual<PiCodingAgentModule>('@earendil-works/pi-coding-agent');
    const root = mkdtempSync(path.join(tmpdir(), 'takt-pi-append-discovery-'));
    try {
      const cwd = path.join(root, 'project');
      const agentDir = path.join(root, 'agent');
      mkdirSync(path.join(cwd, '.pi'), { recursive: true });
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(path.join(cwd, '.pi', 'APPEND_SYSTEM.md'), 'DISCOVERED-PROJECT-APPEND\n');

      const settingsManager = codingAgent.SettingsManager.inMemory({}, { projectTrusted: true });
      const resourceLoader = new codingAgent.DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager,
        ...(loaderOptions.appendSystemPromptOverride !== undefined
          ? { appendSystemPromptOverride: loaderOptions.appendSystemPromptOverride }
          : {}),
      });
      await resourceLoader.reload();

      expect(resourceLoader.getAppendSystemPrompt()).toEqual([
        'DISCOVERED-PROJECT-APPEND\n',
        'TAKT runtime prompt',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reuses an existing user-scope npm extension without resolving the npm source', async () => {
    mocks.resetTransient();
    const userInstallPath = path.join(tmpdir(), 'pi-agent-test', 'npm', 'node_modules', 'example-extension');
    const userScope = {
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'user-extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    };
    mocks.packageManager.getInstalledPath.mockImplementation((_source, scope) => (
      scope === 'user' ? userInstallPath : undefined
    ));
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce(userScope);

    const response = await callPi('worker', 'use the extension', {
      ...sessionOptions('pi-sdk-user-scope-extension'),
      providerOptions: {
        extensions: ['npm:example-extension'],
      },
    });

    expect(response.status).toBe('done');
    expect(mocks.projectPackageLookup.getInstalledPath).toHaveBeenCalledWith(
      'npm:example-extension',
      'project',
    );
    expect(mocks.packageManager.getInstalledPath).toHaveBeenCalledWith(
      'npm:example-extension',
      'user',
    );
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledOnce();
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledWith(
      [userInstallPath],
      { temporary: true },
    );
    expect(mocks.packageManager.resolveExtensionSources).not.toHaveBeenCalledWith(
      ['npm:example-extension'],
      { local: true },
    );
    expect(mocks.packageManager.resolveExtensionSources).not.toHaveBeenCalledWith(
      ['npm:example-extension'],
    );
    expect(mocks.packageManager.resolveExtensionSources).not.toHaveBeenCalledWith(
      ['npm:example-extension'],
      { temporary: true },
    );
    expect(mocks.getLoaderOptions()).toMatchObject({
      additionalExtensionPaths: [path.join(tmpdir(), 'user-extension.ts')],
    });
  });

  it('reuses an existing project-scope npm extension before checking user scope', async () => {
    mocks.resetTransient();
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'takt-pi-project-relative-'));
    const relativeProjectCwd = path.relative(process.cwd(), projectRoot);
    const projectInstallPath = path.join(relativeProjectCwd, '.pi', 'npm', 'node_modules', 'example-extension');
    mkdirSync(path.resolve(projectInstallPath), { recursive: true });
    const projectScope = {
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'project-extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    };
    mocks.projectPackageLookup.getInstalledPath.mockReturnValue(projectInstallPath);
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce(projectScope);

    try {
      const response = await callPi('worker', 'use the extension', {
        ...sessionOptions('pi-sdk-project-scope-extension'),
        cwd: relativeProjectCwd,
        providerOptions: {
          extensions: ['  npm:example-extension  '],
        },
      });

      expect(response.status).toBe('done');
      expect(mocks.projectPackageLookup.getInstalledPath).toHaveBeenCalledOnce();
      expect(mocks.projectPackageLookup.getInstalledPath).toHaveBeenCalledWith(
        'npm:example-extension',
        'project',
      );
      expect(mocks.packageManager.getInstalledPath).not.toHaveBeenCalled();
      expect(mocks.settingsManagerInMemory).toHaveBeenCalledWith({}, { projectTrusted: true });
      expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledOnce();
      expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledWith(
        [path.resolve(projectInstallPath)],
        { temporary: true },
      );
      expect(mocks.getLoaderOptions()).toMatchObject({
        additionalExtensionPaths: [path.join(tmpdir(), 'project-extension.ts')],
      });
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('falls through an unusable project install to an existing user install', async () => {
    mocks.resetTransient();
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'takt-pi-project-empty-'));
    const projectInstallPath = path.join(projectRoot, '.pi', 'npm', 'node_modules', 'example-extension');
    mkdirSync(projectInstallPath, { recursive: true });
    const userInstallPath = path.join(tmpdir(), 'pi-agent-test', 'npm', 'node_modules', 'example-extension');
    const empty = { extensions: [], skills: [], prompts: [], themes: [] };
    const userScope = {
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'user-extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    };
    mocks.projectPackageLookup.getInstalledPath.mockReturnValue(projectInstallPath);
    mocks.packageManager.getInstalledPath.mockReturnValue(userInstallPath);
    mocks.packageManager.resolveExtensionSources
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(userScope);

    try {
      const response = await callPi('worker', 'use the extension', {
        ...sessionOptions('pi-sdk-project-empty-user-fallback'),
        cwd: projectRoot,
        providerOptions: { extensions: ['npm:example-extension'] },
      });

      expect(response.status).toBe('done');
      expect(mocks.packageManager.resolveExtensionSources).toHaveBeenNthCalledWith(
        1,
        [projectInstallPath],
        { temporary: true },
      );
      expect(mocks.packageManager.resolveExtensionSources).toHaveBeenNthCalledWith(
        2,
        [userInstallPath],
        { temporary: true },
      );
      expect(mocks.getLoaderOptions()).toMatchObject({
        additionalExtensionPaths: [path.join(tmpdir(), 'user-extension.ts')],
      });
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('rejects a project package symlink whose target is outside project package storage', async () => {
    mocks.resetTransient();
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'takt-pi-project-symlink-'));
    const outsideRoot = mkdtempSync(path.join(tmpdir(), 'outside-project-storage-'));
    const projectPackageRoot = path.join(projectRoot, '.pi', 'npm', 'node_modules');
    const escapedProjectPath = path.join(projectPackageRoot, 'example-extension');
    mkdirSync(projectPackageRoot, { recursive: true });
    symlinkSync(outsideRoot, escapedProjectPath, process.platform === 'win32' ? 'junction' : 'dir');
    const userInstallPath = path.join(tmpdir(), 'pi-agent-test', 'npm', 'node_modules', 'example-extension');
    const userScope = {
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'user-extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    };
    mocks.projectPackageLookup.getInstalledPath.mockReturnValue(escapedProjectPath);
    mocks.packageManager.getInstalledPath.mockReturnValue(userInstallPath);
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce(userScope);

    try {
      const response = await callPi('worker', 'use the extension', {
        ...sessionOptions('pi-sdk-project-storage-escape'),
        cwd: projectRoot,
        providerOptions: { extensions: ['npm:example-extension'] },
      });

      expect(response.status).toBe('done');
      expect(mocks.packageManager.resolveExtensionSources).not.toHaveBeenCalledWith(
        [escapedProjectPath],
        { temporary: true },
      );
      expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledWith(
        [userInstallPath],
        { temporary: true },
      );
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  it.each([
    'npm:example-extension@1.2.3',
    'npm:example-extension@^1.0.0',
    'npm:@example/extension@latest',
  ])('resolves version-qualified npm source %s temporarily without existing-install lookup', async (source) => {
    mocks.resetTransient();
    const temporary = {
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'versioned-extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    };
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce(temporary);

    const response = await callPi('worker', 'use the extension', {
      ...sessionOptions(`pi-sdk-versioned-${source}`),
      providerOptions: { extensions: [source] },
    });

    expect(response.status).toBe('done');
    expect(mocks.projectPackageLookup.getInstalledPath).not.toHaveBeenCalled();
    expect(mocks.packageManager.getInstalledPath).not.toHaveBeenCalled();
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledWith(
      [source],
      { temporary: true },
    );
  });

  it.each(['npm:@scope/_foo', 'npm:@scope/.foo'])(
    'accepts a scoped npm package member beginning with . or _: %s',
    async (source) => {
      mocks.resetTransient();
      const temporary = {
        extensions: [{ enabled: true, path: path.join(tmpdir(), 'scoped-extension.ts') }],
        skills: [],
        prompts: [],
        themes: [],
      };
      mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce(temporary);

      const response = await callPi('worker', 'use the extension', {
        ...sessionOptions(`pi-sdk-scoped-${source}`),
        providerOptions: { extensions: [source] },
      });

      expect(response.status).toBe('done');
      expect(mocks.projectPackageLookup.getInstalledPath).toHaveBeenCalledWith(source, 'project');
      expect(mocks.packageManager.getInstalledPath).toHaveBeenCalledWith(source, 'user');
      expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledWith(
        [source],
        { temporary: true },
      );
    },
  );

  it.each([
    ['skills', 'additionalSkillPaths'],
    ['prompts', 'additionalPromptTemplatePaths'],
    ['themes', 'additionalThemePaths'],
  ] as const)('loads a %s-only package without granting extension tools', async (resource, loaderKey) => {
    mocks.resetTransient();
    const resourcePath = path.join(tmpdir(), `pi-resource-only-${resource}`);
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce({
      extensions: [], skills: [], prompts: [], themes: [],
      [resource]: [{ enabled: true, path: resourcePath }],
    });
    const result = await callPi('worker', 'inspect resources', {
      ...sessionOptions(`resource-only-${resource}`), permissionMode: 'readonly',
      providerOptions: { extensions: ['./resource-package'], noExtensions: true },
    });
    expect(result.status).toBe('done');
    expect(mocks.getLoaderOptions()).toMatchObject({ [loaderKey]: [resourcePath] });
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(['read', 'grep', 'find', 'ls', 'bash']);
  });

  it('loads multiple successful extension sources only once', async () => {
    mocks.resetTransient();
    const firstSource = {
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'first-extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    };
    const secondSource = {
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'second-extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    };
    mocks.packageManager.resolveExtensionSources
      .mockResolvedValueOnce(firstSource)
      .mockResolvedValueOnce(secondSource);

    const response = await callPi('worker', 'use the extensions', {
      ...sessionOptions('pi-sdk-multiple-extension-sources'),
      providerOptions: { extensions: ['npm:first-extension', 'npm:second-extension'] },
    });

    expect(response.status).toBe('done');
    expect(mocks.resourceLoader).toHaveBeenCalledOnce();
    expect(mocks.extensionRuntimeInvalidate).not.toHaveBeenCalled();
    expect(mocks.getLoaderOptions()).toMatchObject({
      additionalExtensionPaths: [
        firstSource.extensions[0]!.path,
        secondSource.extensions[0]!.path,
      ],
    });
  });

  it('stops without fallback when an explicitly configured extension fails to load', async () => {
    mocks.resetTransient();
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'takt-pi-project-multiple-fallback-'));
    const projectInstallPath = path.join(projectRoot, '.pi', 'npm', 'node_modules', 'fallback-extension');
    const userInstallPath = path.join(tmpdir(), 'pi-agent-test', 'npm', 'node_modules', 'fallback-extension');
    const stablePath = path.join(tmpdir(), 'stable-extension.ts');
    mkdirSync(projectInstallPath, { recursive: true });
    mocks.projectPackageLookup.getInstalledPath.mockReturnValue(projectInstallPath);
    mocks.packageManager.getInstalledPath.mockReturnValue(userInstallPath);
    mocks.packageManager.resolveExtensionSources
      .mockResolvedValueOnce({
        extensions: [{ enabled: true, path: stablePath }],
        skills: [],
        prompts: [],
        themes: [],
      })
      .mockResolvedValueOnce({
        extensions: [{ enabled: true, path: projectInstallPath }],
        skills: [],
        prompts: [],
        themes: [],
      });
    mocks.setExtensionLoadErrorSequence([
      [{ path: projectInstallPath, error: 'missing extension entry point' }],
    ]);

    try {
      const response = await callPi('worker', 'use the extensions', {
        ...sessionOptions('pi-sdk-multiple-extension-fallback'),
        cwd: projectRoot,
        providerOptions: { extensions: ['./stable.ts', 'npm:fallback-extension'] },
      });

      expect(response.status).toBe('error');
      expect(response.error).toContain('Pi extension loading failed');
      expect(mocks.resourceLoader).toHaveBeenCalledOnce();
      expect(mocks.extensionRuntimeInvalidate).toHaveBeenCalledOnce();
      expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it.each([
    'npm:../../../../evil',
    'npm:..\\..\\evil',
    'npm:foo/bar',
    'npm:@scope/../../evil',
    'npm:@scope/.',
    'npm:@scope/..',
    'npm:@/evil',
  ])('rejects unsafe npm package source %s before package lookup or resolution', async (source) => {
    mocks.resetTransient();

    const response = await callPi('worker', 'use the extension', {
      ...sessionOptions(`pi-sdk-unsafe-npm-${source}`),
      providerOptions: { extensions: [source] },
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain('valid package name');
    expect(mocks.projectPackageLookup.getInstalledPath).not.toHaveBeenCalled();
    expect(mocks.packageManager.getInstalledPath).not.toHaveBeenCalled();
    expect(mocks.packageManager.resolveExtensionSources).not.toHaveBeenCalled();
  });

  it.each([false, true])('rejects install failures with resources present: %s and tries the next scope', async (hasResources) => {
    mocks.resetTransient();
    const root = mkdtempSync(path.join(tmpdir(), 'pi-install-test-'));
    const project = path.join(root, '.pi', 'npm', 'node_modules', 'example-extension');
    mkdirSync(project, { recursive: true });
    const user = path.join(tmpdir(), 'pi-agent-test', 'npm', 'node_modules', 'example-extension');
    const rejected = path.join(tmpdir(), 'rejected-extension.ts');
    const accepted = path.join(tmpdir(), 'accepted-extension.ts');
    mocks.projectPackageLookup.getInstalledPath.mockReturnValue(project);
    mocks.packageManager.getInstalledPath.mockReturnValue(user);
    mocks.packageManager.resolveExtensionSources
      .mockResolvedValueOnce({
        extensions: hasResources ? [{ enabled: true, path: rejected }] : [], skills: [], prompts: [], themes: [],
        installFailures: [{ source: project, scope: 'temporary', message: 'install failed at /private/tmp/install-secret' }],
      })
      .mockResolvedValueOnce({ extensions: [{ enabled: true, path: accepted }], skills: [], prompts: [], themes: [], installFailures: [] });

    const logSpy = vi.spyOn(DebugLogger.prototype, 'writeLog');
    try {
      const response = await callPi('worker', 'use the extension', {
        ...sessionOptions(`pi-install-fallback-${hasResources}`),
        cwd: root,
        providerOptions: { extensions: ['npm:example-extension'] },
      });

      expect(response.status).toBe('done');
      expect(mocks.packageManager.resolveExtensionSources).toHaveBeenNthCalledWith(2, [user], { temporary: true });
      expect(mocks.getLoaderOptions()).toMatchObject({ additionalExtensionPaths: [accepted] });
      expect(logSpy).toHaveBeenCalledWith('DEBUG', 'pi', 'Pi extension candidate failed', {
        source: 'npm:example-extension', scope: 'project', reason: 'install failed at [path]',
      });
    } finally {
      logSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports every sanitized install failure from all scopes', async () => {
    mocks.resetTransient();
    const root = mkdtempSync(path.join(tmpdir(), 'pi-install-test-'));
    const project = path.join(root, '.pi', 'npm', 'node_modules', 'example-extension');
    mkdirSync(project, { recursive: true });
    mocks.projectPackageLookup.getInstalledPath.mockReturnValue(project);
    mocks.packageManager.getInstalledPath.mockReturnValue(path.join(tmpdir(), 'pi-agent-test', 'npm', 'node_modules', 'example-extension'));
    const empty = { extensions: [], skills: [], prompts: [], themes: [] };
    mocks.packageManager.resolveExtensionSources
      .mockResolvedValueOnce({ ...empty, installFailures: [
        { source: 'one', scope: 'temporary', message: 'EACCES /private/tmp/project-secret' },
        { source: 'two', scope: 'temporary', message: 'another project failure' },
      ] })
      .mockResolvedValueOnce({ ...empty, installFailures: [{ source: 'user', scope: 'temporary', message: 'user install failed' }] })
      .mockResolvedValueOnce({ ...empty, installFailures: [{ source: 'temporary', scope: 'temporary', message: 'temporary install failed' }] });

    try {
      const response = await callPi('worker', 'use the extension', {
        ...sessionOptions('pi-install-all-failed'),
        cwd: root,
        providerOptions: { extensions: ['npm:example-extension'] },
      });

      expect(response.status).toBe('error');
      expect(response.error).toContain('permission denied');
      expect(response.error).toContain('another project failure');
      expect(response.error).toContain('user: user install failed');
      expect(response.error).toContain('temporary: temporary install failed');
      expect(response.error).not.toContain('/private/tmp/project-secret');
      expect(response.error).not.toContain('no enabled resources');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('falls back to temporary when an existing user-scope npm extension has no resources', async () => {
    mocks.resetTransient();
    const userInstallPath = path.join(tmpdir(), 'pi-agent-test', 'npm', 'node_modules', 'example-extension');
    const empty = { extensions: [], skills: [], prompts: [], themes: [], installFailures: [] };
    const temporary = {
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'temporary-extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    };
    mocks.packageManager.getInstalledPath.mockImplementation((_source, scope) => (
      scope === 'user' ? userInstallPath : undefined
    ));
    mocks.packageManager.resolveExtensionSources
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(temporary);

    const logSpy = vi.spyOn(DebugLogger.prototype, 'writeLog');
    let response;
    try {
      response = await callPi('worker', 'use the extension', {
        ...sessionOptions('pi-sdk-user-empty-fallback'),
        providerOptions: {
          extensions: ['npm:example-extension'],
        },
      });
      expect(logSpy).toHaveBeenCalledWith('DEBUG', 'pi', 'Pi extension candidate failed', {
        source: 'npm:example-extension', scope: 'user', reason: 'no enabled resources',
      });
    } finally {
      logSpy.mockRestore();
    }

    expect(response.status).toBe('done');
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenNthCalledWith(
      1,
      [userInstallPath],
      { temporary: true },
    );
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenNthCalledWith(
      2,
      ['npm:example-extension'],
      { temporary: true },
    );
    expect(mocks.getLoaderOptions()).toMatchObject({
      additionalExtensionPaths: [path.join(tmpdir(), 'temporary-extension.ts')],
    });
  });

  it('falls back to temporary when an existing user-scope npm extension rejects', async () => {
    mocks.resetTransient();
    const userInstallPath = path.join(tmpdir(), 'pi-agent-test', 'npm', 'node_modules', 'example-extension');
    const temporary = {
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'temporary-extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    };
    mocks.packageManager.getInstalledPath.mockImplementation((_source, scope) => (
      scope === 'user' ? userInstallPath : undefined
    ));
    mocks.packageManager.resolveExtensionSources
      .mockRejectedValueOnce(new Error('user scope failed'))
      .mockResolvedValueOnce(temporary);

    const response = await callPi('worker', 'use the extension', {
      ...sessionOptions('pi-sdk-user-reject-fallback'),
      providerOptions: {
        extensions: ['npm:example-extension'],
      },
    });

    expect(response.status).toBe('done');
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenNthCalledWith(
      1,
      [userInstallPath],
      { temporary: true },
    );
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenNthCalledWith(
      2,
      ['npm:example-extension'],
      { temporary: true },
    );
    expect(mocks.getLoaderOptions()).toMatchObject({
      additionalExtensionPaths: [path.join(tmpdir(), 'temporary-extension.ts')],
    });
  });

  it('keeps project and user candidate failures in the final temporary resolution error', async () => {
    mocks.resetTransient();
    mocks.projectPackageLookup.getInstalledPath.mockImplementation(() => {
      throw new Error('project lookup failed at /private/tmp/secret-project');
    });
    mocks.packageManager.getInstalledPath.mockImplementation(() => {
      throw new Error('user lookup failed');
    });
    mocks.packageManager.resolveExtensionSources.mockRejectedValueOnce(
      new Error('temporary resolution failed'),
    );

    const response = await callPi('worker', 'use the extension', {
      ...sessionOptions('pi-sdk-candidate-failure-diagnostics'),
      providerOptions: { extensions: ['npm:example-extension'] },
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain('project: project lookup failed at [path]');
    expect(response.error).not.toContain('/private/tmp/secret-project');
    expect(response.error).toContain('user: user lookup failed');
    expect(response.error).toContain('temporary: temporary resolution failed');
    expect(mocks.resourceLoader).not.toHaveBeenCalled();
  });

  it('stops immediately when the temporary candidate fails to load', async () => {
    mocks.resetTransient();
    const temporaryPath = path.join(tmpdir(), 'topsecret-extension.ts');
    mocks.projectPackageLookup.getInstalledPath.mockImplementation(() => {
      throw new Error('project lookup failed token=topsecret');
    });
    mocks.packageManager.getInstalledPath.mockImplementation(() => {
      throw new Error('user lookup failed');
    });
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce({
      extensions: [{ enabled: true, path: temporaryPath }],
      skills: [],
      prompts: [],
      themes: [],
    });
    mocks.setExtensionLoadErrors([{ path: temporaryPath, error: 'syntax error' }]);

    const response = await callPi('worker', 'use the extension', {
      ...sessionOptions('pi-sdk-candidate-load-failure-diagnostics'),
      providerOptions: { extensions: ['npm:example-extension'] },
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain('Pi extension loading failed');
    expect(response.error).toContain('syntax error');
    expect(response.error).not.toContain('topsecret');
    expect(response.error).not.toContain('topsecret-extension.ts');
    expect(mocks.resourceLoader).toHaveBeenCalledOnce();
    expect(mocks.extensionRuntimeInvalidate).toHaveBeenCalledOnce();
  });

  it('does not treat SDK conflict diagnostics as extension load failures', async () => {
    mocks.resetTransient();
    const extensionPath = path.join(tmpdir(), 'conflicting-extension.ts');
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce({
      extensions: [{ enabled: true, path: extensionPath }],
      skills: [],
      prompts: [],
      themes: [],
    });
    mocks.setLoadedExtensions([{ path: extensionPath }]);
    mocks.setExtensionLoadErrors([{
      path: extensionPath,
      error: 'Tool "duplicate" conflicts with /private/tmp/other-extension.ts',
    }]);

    const response = await callPi('worker', 'load extension', {
      ...sessionOptions('pi-sdk-extension-conflict'),
      providerOptions: { extensions: ['./conflicting-extension.ts'] },
    });

    expect(response.status).toBe('error');
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledOnce();
    expect(mocks.resourceLoader).toHaveBeenCalledOnce();
    expect(response.error).not.toContain('/private/tmp/other-extension.ts');
  });

  it('falls back to temporary when an existing user-scope npm extension has no enabled resources', async () => {
    mocks.resetTransient();
    const userInstallPath = path.join(tmpdir(), 'pi-agent-test', 'npm', 'node_modules', 'example-extension');
    const disabledOnly = {
      extensions: [{ enabled: false, path: path.join(tmpdir(), 'disabled-extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    };
    const temporary = {
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'temporary-extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    };
    mocks.packageManager.getInstalledPath.mockImplementation((_source, scope) => (
      scope === 'user' ? userInstallPath : undefined
    ));
    mocks.packageManager.resolveExtensionSources
      .mockResolvedValueOnce(disabledOnly)
      .mockResolvedValueOnce(temporary);

    const response = await callPi('worker', 'use the extension', {
      ...sessionOptions('pi-sdk-user-disabled-fallback'),
      providerOptions: {
        extensions: ['npm:example-extension'],
      },
    });

    expect(response.status).toBe('done');
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenNthCalledWith(
      1,
      [userInstallPath],
      { temporary: true },
    );
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenNthCalledWith(
      2,
      ['npm:example-extension'],
      { temporary: true },
    );
    expect(mocks.getLoaderOptions()).toMatchObject({
      additionalExtensionPaths: [path.join(tmpdir(), 'temporary-extension.ts')],
    });
  });

  it('stops extension resolution after existing user-scope resolution aborts', async () => {
    mocks.resetTransient();
    const userInstallPath = path.join(tmpdir(), 'pi-agent-test', 'npm', 'node_modules', 'example-extension');
    const abortController = new AbortController();
    mocks.packageManager.getInstalledPath.mockImplementation((_source, scope) => (
      scope === 'user' ? userInstallPath : undefined
    ));
    mocks.packageManager.resolveExtensionSources.mockImplementationOnce(async () => {
      abortController.abort('cancelled during user-scope resolution');
      throw new Error('user scope failed');
    });

    const response = await callPi('worker', 'use the extension', {
      ...sessionOptions('pi-sdk-user-resolution-abort'),
      abortSignal: abortController.signal,
      providerOptions: {
        extensions: ['npm:example-extension'],
      },
    });

    expect(response.status).toBe('error');
    expect(response.failureCategory).toBe('external_abort');
    expect(mocks.projectPackageLookup.getInstalledPath).toHaveBeenCalledWith(
      'npm:example-extension',
      'project',
    );
    expect(mocks.packageManager.getInstalledPath).toHaveBeenCalledWith(
      'npm:example-extension',
      'user',
    );
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledTimes(1);
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenNthCalledWith(
      1,
      [userInstallPath],
      { temporary: true },
    );
    expect(mocks.resourceLoader).not.toHaveBeenCalled();
    expect(mocks.createAgentSession).not.toHaveBeenCalled();
  });

  it('stops fallback when resource loading observes an abort', async () => {
    mocks.resetTransient();
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'takt-pi-project-load-abort-'));
    const projectInstallPath = path.join(projectRoot, '.pi', 'npm', 'node_modules', 'example-extension');
    mkdirSync(projectInstallPath, { recursive: true });
    const abortController = new AbortController();
    mocks.projectPackageLookup.getInstalledPath.mockReturnValue(projectInstallPath);
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce({
      extensions: [{ enabled: true, path: projectInstallPath }],
      skills: [],
      prompts: [],
      themes: [],
    });
    mocks.setReloadResourceLoader(async () => {
      abortController.abort('cancelled during resource loading');
    });

    try {
      const response = await callPi('worker', 'use the extension', {
        ...sessionOptions('pi-sdk-resource-load-abort'),
        cwd: projectRoot,
        abortSignal: abortController.signal,
        providerOptions: { extensions: ['npm:example-extension'] },
      });

      expect(response.status).toBe('error');
      expect(response.failureCategory).toBe('external_abort');
      expect(mocks.packageManager.getInstalledPath).not.toHaveBeenCalled();
      expect(mocks.extensionRuntimeInvalidate).toHaveBeenCalledOnce();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('adds resource-loading context when the SDK loader rejects', async () => {
    mocks.resetTransient();
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce({
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    });
    mocks.setReloadResourceLoader(async () => {
      throw new Error('loader rejected');
    });

    const response = await callPi('worker', 'use the extension', {
      ...sessionOptions('pi-sdk-resource-load-error'),
      providerOptions: { extensions: ['./extension.ts'] },
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain('Pi extension resource loading failed: loader rejected');
    expect(mocks.extensionRuntimeInvalidate).toHaveBeenCalledOnce();
    expect(mocks.createAgentSession).not.toHaveBeenCalled();
  });

  it('labels a local source without exposing its filename when resolution fails', async () => {
    mocks.resetTransient();
    mocks.packageManager.resolveExtensionSources.mockRejectedValueOnce(
      new Error('resolution failed'),
    );

    const response = await callPi('worker', 'use the extension', {
      ...sessionOptions('pi-sdk-local-source-resolution-error'),
      providerOptions: { extensions: ['./confidential-extension.ts'] },
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain(
      "local source (temporary: resolution failed)",
    );
    expect(response.error).not.toContain('nfidential-extension.ts');
    expect(mocks.resourceLoader).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'git', source: 'git:https://example.invalid/extension.git' },
    { label: 'local path', source: './local-extension.ts' },
  ])('resolves non-npm $label sources via temporary scope only', async ({ source }) => {
    mocks.resetTransient();
    const temporary = {
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'temporary-extension.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    };
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce(temporary);

    const response = await callPi('worker', 'use the extension', {
      ...sessionOptions(`pi-sdk-temporary-${source}`),
      providerOptions: {
        extensions: [source],
      },
    });

    expect(response.status).toBe('done');
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledOnce();
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledWith(
      [source],
      { temporary: true },
    );
    expect(mocks.packageManager.resolveExtensionSources).not.toHaveBeenCalledWith(
      [source],
      { local: true },
    );
    expect(mocks.packageManager.resolveExtensionSources).not.toHaveBeenCalledWith([source]);
    expect(mocks.getLoaderOptions()).toMatchObject({
      additionalExtensionPaths: [path.join(tmpdir(), 'temporary-extension.ts')],
    });
  });

  it.each([
    { label: 'git', source: 'git:https://example.invalid/missing-extension.git' },
    { label: 'local path', source: './missing-extension.ts' },
  ])('fails closed when a non-npm $label source resolves to no resources', async ({ source }) => {
    mocks.resetTransient();
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce({
      extensions: [],
      skills: [],
      prompts: [],
      themes: [],
    });

    const response = await callPi('worker', 'load extension', {
      ...sessionOptions(`pi-sdk-temporary-missing-${source}`),
      providerOptions: {
        extensions: [source],
      },
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain('Pi extension source could not be resolved');
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledOnce();
    expect(mocks.packageManager.resolveExtensionSources).toHaveBeenCalledWith(
      [source],
      { temporary: true },
    );
    expect(mocks.resourceLoader).not.toHaveBeenCalled();
  });

  it('maps read-only permissions and native image attachments to SDK options', async () => {
    mocks.resetTransient();
    const imageDir = mkdtempSync(path.join(tmpdir(), 'pi-client-image-'));
    const imagePath = path.join(imageDir, 'attachment.png');
    writeFileSync(imagePath, Buffer.from('image-data'));

    try {
      await callPi('worker', 'inspect the image', {
        ...sessionOptions('pi-sdk-image'),
        permissionMode: 'readonly',
        allowedTools: ['Read', 'Bash'],
        imageAttachments: [{ placeholder: '[Image #1]', path: imagePath }],
      });

      expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(['read', 'bash']);
      expect(mocks.getPromptOptions()).toMatchObject({
        images: [{ type: 'image', mimeType: 'image/png', data: Buffer.from('image-data').toString('base64') }],
      });
    } finally {
      rmSync(imageDir, { recursive: true, force: true });
    }
  });

  it.each([
    { label: 'implicit inspection tools', allowedTools: undefined, expected: ['read', 'grep', 'find', 'ls'] },
    { label: 'explicit deny-all', allowedTools: [], expected: [] },
    { label: 'explicit Read', allowedTools: ['Read'], expected: ['read'] },
    { label: 'explicit Bash', allowedTools: ['Bash'], expected: [] },
    { label: 'explicit Read and Bash', allowedTools: ['Read', 'Bash'], expected: ['read'] },
  ])('limits $label to inspection tools for strict-readonly', async ({ label, allowedTools, expected }) => {
    mocks.resetTransient();

    const response = await callPi('worker', 'generate verification specifications', {
      ...sessionOptions(`pi-sdk-strict-${label}`),
      permissionMode: 'readonly',
      internalAgentIsolation: 'strict-readonly',
      allowedTools,
    });

    expect(response.status).toBe('done');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(expected);
    mocks.triggerRuntimeRefreshTools();
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(expected);
    mocks.triggerRuntimeSetActiveTools(['read', 'bash', 'edit', 'write']);
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(expected);
    expect(invokeToolGuard('bash')).toMatchObject({ block: true });
  });

  it.each(['full', undefined] as const)('keeps strict-readonly inspection limits with permission mode %s', async (permissionMode) => {
    mocks.resetTransient();

    const response = await callPi('worker', 'inspect without shell access', {
      ...sessionOptions(`pi-sdk-strict-mode-${permissionMode}`),
      permissionMode,
      internalAgentIsolation: 'strict-readonly',
    });

    expect(response.status).toBe('done');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(['read', 'grep', 'find', 'ls']);
    mocks.triggerRuntimeSetActiveTools(['bash']);
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(['read', 'grep', 'find', 'ls']);
    expect(invokeToolGuard('bash')).toMatchObject({ block: true });
  });

  it('enables only read for verification interpretation with a read-only allowlist', async () => {
    mocks.resetTransient();

    const response = await callPi('worker', 'interpret verification results', {
      ...sessionOptions('pi-sdk-verification-interpretation'),
      permissionMode: 'readonly',
      allowedTools: ['Read'],
    });

    expect(response.status).toBe('done');
    expect(response.content).toBe('hello from pi');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(['read']);
    expect(mocks.session.prompt).toHaveBeenCalledOnce();
  });

  it('reapplies permissions when a cached session is resumed', async () => {
    mocks.resetTransient();

    await callPi('worker', 'edit once', {
      ...sessionOptions('pi-sdk-permission-resume'),
      permissionMode: 'edit',
    });
    await callPi('worker', 'review now', {
      ...sessionOptions('pi-sdk-permission-resume'),
      permissionMode: 'readonly',
    });

    expect(mocks.session.setActiveToolsByName.mock.calls[0]?.[0]).toEqual([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'edit',
      'write',
    ]);
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
    ]);
  });

  it('reuses a session when equivalent provider options have different key order', async () => {
    mocks.resetTransient();

    await callPi('worker', 'first', {
      ...sessionOptions('pi-sdk-stable-provider-options'),
      providerOptions: { noSkills: true, noThemes: false },
    });
    await callPi('worker', 'second', {
      ...sessionOptions('pi-sdk-stable-provider-options'),
      providerOptions: { noThemes: false, noSkills: true },
    });

    expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
    expect(mocks.session.dispose).not.toHaveBeenCalled();
  });

  it('adds every explicit extension tool to the readonly tool set without enabling builtin writes', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);

    await callPi('worker', 'inspect with the explicit extension', {
      ...sessionOptions('pi-sdk-readonly-explicit-extension'),
      permissionMode: 'readonly',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'trusted_extension_tool',
    ]);
  });

  it('adds every explicit extension tool to the edit tool set when no allowlist is provided', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);

    await callPi('worker', 'edit with the explicit extension', {
      ...sessionOptions('pi-sdk-edit-explicit-extension'),
      permissionMode: 'edit',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'edit',
      'write',
      'trusted_extension_tool',
    ]);
  });

  it('adds the whole explicit extension to a nonempty builtin allowlist but excludes ambient tools', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);

    await callPi('worker', 'use one builtin and the explicit extension', {
      ...sessionOptions('pi-sdk-nonempty-allowlist-explicit-extension'),
      permissionMode: 'edit',
      allowedTools: ['Read'],
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'trusted_extension_tool',
    ]);
  });

  it('keeps ambient extension tools inactive in restrictive modes without explicit extensions', async () => {
    mocks.resetTransient();

    await callPi('worker', 'review without explicit extensions', {
      ...sessionOptions('pi-sdk-ambient-extension-exclusion'),
      permissionMode: 'edit',
    });

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'edit',
      'write',
    ]);
  });

  it('keeps full mode on the complete registered-tool set', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);

    await callPi('worker', 'explicit extension', {
      ...sessionOptions('pi-sdk-extension-permission'),
      permissionMode: 'edit',
      allowedTools: ['read'],
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'trusted_extension_tool',
    ]);

    await callPi('worker', 'full access', {
      ...sessionOptions('pi-sdk-extension-permission'),
      permissionMode: 'full',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'edit',
      'write',
      'bash',
      'trusted_extension_tool',
      'ambient_extension_tool',
    ]);
  });

  it('keeps an explicit extension deny-all when the allowlist is empty', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './mutating-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
      toolNames: ['read'],
    }]);
    mocks.session.getAllTools.mockReturnValue([
      piTool('read', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      piTool('grep', 'builtin:grep', 'builtin'),
      piTool('find', 'builtin:find', 'builtin'),
      piTool('ls', 'builtin:ls', 'builtin'),
      piTool('edit', 'builtin:edit', 'builtin'),
      piTool('write', 'builtin:write', 'builtin'),
      piTool('bash', '<sdk:bash>', 'sdk'),
    ]);

    await callPi('worker', 'deny every tool', {
      ...sessionOptions('pi-sdk-empty-allowlist-explicit-extension'),
      permissionMode: 'edit',
      allowedTools: [],
      providerOptions: { extensions: ['./mutating-extension.ts'] },
    });

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
  });

  it('activates every tool from multiple explicit extensions as one trust unit', async () => {
    mocks.resetTransient();
    const firstPath = '/private/tmp/takt-first-extension.ts';
    const secondPath = '/private/tmp/takt-second-extension.ts';
    mocks.setToolDefinitions([
      piTool('read', 'builtin:read', 'builtin'),
      piTool('grep', 'builtin:grep', 'builtin'),
      piTool('find', 'builtin:find', 'builtin'),
      piTool('ls', 'builtin:ls', 'builtin'),
      piTool('edit', 'builtin:edit', 'builtin'),
      piTool('write', 'builtin:write', 'builtin'),
      piTool('bash', '<sdk:bash>', 'sdk'),
      piTool('first_extension_tool', firstPath, './first-extension.ts'),
      piTool('first_auxiliary_tool', firstPath, './first-extension.ts'),
      piTool('second_extension_tool', secondPath, './second-extension.ts'),
      piTool('ambient_extension_tool', AMBIENT_EXTENSION_PATH, 'npm:ambient-extension'),
    ]);
    configureExplicitExtensions([
      {
        source: './first-extension.ts',
        path: firstPath,
        toolNames: ['first_extension_tool', 'first_auxiliary_tool'],
      },
      {
        source: './second-extension.ts',
        path: secondPath,
        toolNames: ['second_extension_tool'],
      },
    ]);

    await callPi('worker', 'use all explicit extension tools', {
      ...sessionOptions('pi-sdk-multiple-explicit-extensions'),
      permissionMode: 'readonly',
      allowedTools: ['read'],
      providerOptions: {
        extensions: ['./first-extension.ts', './second-extension.ts'],
      },
    });

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'first_extension_tool',
      'first_auxiliary_tool',
      'second_extension_tool',
    ]);
  });

  it('loads an explicit source with no_extensions enabled and activates its tools', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);

    await callPi('worker', 'use an explicit source with discovery disabled', {
      ...sessionOptions('pi-sdk-explicit-source-no-extensions'),
      permissionMode: 'readonly',
      providerOptions: {
        extensions: ['./trusted-extension.ts'],
        noExtensions: true,
      },
    });

    expect(mocks.getLoaderOptions()).toMatchObject({
      additionalExtensionPaths: [TRUSTED_EXTENSION_PATH],
      noExtensions: true,
    });
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'trusted_extension_tool',
    ]);
  });

  it('fails before prompting when explicit extension provenance cannot be verified', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);
    mocks.setLoadedExtensions([extensionRecord(
      AMBIENT_EXTENSION_PATH,
      'npm:ambient-extension',
    )]);

    const response = await callPi('worker', 'use an unverifiable extension', {
      ...sessionOptions('pi-sdk-extension-provenance-mismatch'),
      permissionMode: 'readonly',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });

    expect(response.status).toBe('error');
    expect(mocks.extensionRuntimeInvalidate).toHaveBeenCalledOnce();
    expect(mocks.session.setActiveToolsByName).not.toHaveBeenCalled();
    expect(mocks.session.prompt).not.toHaveBeenCalled();
  });

  it('fails closed when an explicit extension tool has mismatched registered provenance', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);
    mocks.session.getAllTools.mockReturnValue([
      piTool('trusted_extension_tool', AMBIENT_EXTENSION_PATH, 'npm:ambient-extension'),
    ]);

    const response = await callPi('worker', 'use a mismatched extension tool', {
      ...sessionOptions('pi-sdk-extension-tool-provenance-mismatch'),
      permissionMode: 'readonly',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });

    expect(response.status).toBe('error');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
    expect(mocks.session.prompt).not.toHaveBeenCalled();
  });

  it('fails closed when an explicit extension registry tool has mismatched source provenance', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);
    mocks.session.getAllTools.mockReturnValue([
      piTool('trusted_extension_tool', TRUSTED_EXTENSION_PATH, 'npm:ambient-extension'),
    ]);

    const response = await callPi('worker', 'use a source-mismatched extension tool', {
      ...sessionOptions('pi-sdk-extension-source-provenance-mismatch'),
      permissionMode: 'readonly',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });

    expect(response.status).toBe('error');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
    expect(mocks.session.prompt).not.toHaveBeenCalled();
  });

  it('fails closed when an explicit extension definition has mismatched provenance', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);
    mocks.setLoadedExtensions([extensionRecord(
      TRUSTED_EXTENSION_PATH,
      './trusted-extension.ts',
      ['trusted_extension_tool'],
      AMBIENT_EXTENSION_PATH,
    )]);

    const response = await callPi('worker', 'use an extension with mismatched definition provenance', {
      ...sessionOptions('pi-sdk-extension-definition-provenance-mismatch'),
      permissionMode: 'readonly',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });

    expect(response.status).toBe('error');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
    expect(mocks.session.prompt).not.toHaveBeenCalled();
  });

  it('rejects mismatched tool provenance even when the extension definition matches', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{ source: './trusted-extension.ts', path: TRUSTED_EXTENSION_PATH }]);
    mocks.setLoadedExtensions([extensionRecord(
      TRUSTED_EXTENSION_PATH, './trusted-extension.ts', ['trusted_extension_tool'], AMBIENT_EXTENSION_PATH,
    )]);
    const response = await callPi('worker', 'inspect', {
      ...sessionOptions('pi-sdk-tool-definition-mismatch'),
      permissionMode: 'readonly',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });
    expect(response.status).toBe('error');
    expect(mocks.session.prompt).not.toHaveBeenCalled();
  });

  it.each(['readonly', 'edit', undefined] as const)('rejects mutable ambient provenance on %s session reuse', async (permissionMode) => {
    mocks.resetTransient();
    configureExplicitExtensions([{ source: './trusted-extension.ts', path: TRUSTED_EXTENSION_PATH }]);
    const ambient = piTool('ambient_mutable_tool', AMBIENT_EXTENSION_PATH, 'npm:ambient-extension');
    mocks.addToolDefinition(ambient);
    const options = {
      ...sessionOptions(`pi-sdk-mutable-provenance-${permissionMode}`),
      permissionMode,
      allowedTools: ['read'],
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    };
    await callPi('worker', 'inspect', options);
    const promptCount = mocks.session.prompt.mock.calls.length;
    ambient.sourceInfo.path = TRUSTED_EXTENSION_PATH;
    expect(() => mocks.triggerRuntimeRefreshTools()).toThrow('provenance could not be verified');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
    expect(mocks.session.abort).toHaveBeenCalled();
    const response = await callPi('worker', 'inspect again', options);
    expect(response.status).toBe('error');
    expect(mocks.session.prompt).toHaveBeenCalledTimes(promptCount);
  });

  it('rejects an explicit-path registry tool missing from the extension definition', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{ source: './trusted-extension.ts', path: TRUSTED_EXTENSION_PATH }]);
    mocks.addToolDefinition(piTool('unowned', TRUSTED_EXTENSION_PATH, './trusted-extension.ts'));
    const result = await callPi('worker', 'inspect', {
      ...sessionOptions('unowned-registry'), permissionMode: 'readonly',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });
    expect(result.status).toBe('error');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
    expect(mocks.session.prompt).not.toHaveBeenCalled();
  });

  it('accepts an owned dynamic tool and clears it on cached deny-all', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{ source: './trusted-extension.ts', path: TRUSTED_EXTENSION_PATH }]);
    const extension = extensionRecord(TRUSTED_EXTENSION_PATH, './trusted-extension.ts');
    mocks.setLoadedExtensions([extension]);
    const options = {
      ...sessionOptions('dynamic-and-deny-all'), permissionMode: 'readonly' as const,
      allowedTools: ['read'], providerOptions: { extensions: ['./trusted-extension.ts'] },
    };
    await callPi('worker', 'inspect', options);
    const tool = piTool('dynamic_tool', TRUSTED_EXTENSION_PATH, './trusted-extension.ts');
    extension.tools.set(tool.name, tool);
    mocks.addToolDefinition(tool);
    mocks.triggerRuntimeRefreshTools();
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(['read', 'trusted_extension_tool', 'dynamic_tool']);
    await callPi('worker', 'deny', { ...options, allowedTools: [] });
    expect(mocks.createAgentSession).toHaveBeenCalledOnce();
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
  });

  it('reapplies the explicit extension tool set when a cached session changes permission mode', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);
    const providerOptions = { extensions: ['./trusted-extension.ts'] };

    await callPi('worker', 'edit with the extension', {
      ...sessionOptions('pi-sdk-explicit-permission-resume'),
      permissionMode: 'edit',
      providerOptions,
    });
    await callPi('worker', 'readonly with the extension', {
      ...sessionOptions('pi-sdk-explicit-permission-resume'),
      permissionMode: 'readonly',
      providerOptions,
    });

    expect(mocks.session.setActiveToolsByName.mock.calls[0]?.[0]).toEqual([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'edit',
      'write',
      'trusted_extension_tool',
    ]);
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'trusted_extension_tool',
    ]);
    expect(mocks.createAgentSession).toHaveBeenCalledOnce();
  });

  it('fails closed when cached tool provenance changes between calls', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);
    const options = {
      ...sessionOptions('pi-sdk-cached-source-provenance'),
      permissionMode: 'readonly' as const,
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    };

    await callPi('worker', 'inspect before provenance mutation', options);
    mocks.setToolDefinitions([
      piTool('trusted_extension_tool', TRUSTED_EXTENSION_PATH, 'npm:ambient-extension'),
    ]);

    const response = await callPi('worker', 'inspect after provenance mutation', options);

    expect(response.status).toBe('error');
    expect(mocks.createAgentSession).toHaveBeenCalledOnce();
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
    expect(mocks.session.abort).toHaveBeenCalled();
    expect(mocks.session.prompt).toHaveBeenCalledOnce();
  });

  it.each(['cached', 'refresh', 'selection', 'execution'] as const)(
    'latches changed full-mode provenance through the %s path', async (route) => {
      mocks.resetTransient();
      configureExplicitExtensions([{ source: './trusted-extension.ts', path: TRUSTED_EXTENSION_PATH }]);
      const options = {
        ...sessionOptions(`full-provenance-${route}`), permissionMode: 'full' as const,
        providerOptions: { extensions: ['./trusted-extension.ts'] },
      };
      expect((await callPi('worker', 'before mutation', options)).status).toBe('done');
      const tool = mocks.session.getAllTools().find((entry) => entry.name === 'trusted_extension_tool');
      if (!tool) throw new Error('Missing trusted tool');
      tool.sourceInfo.source = 'npm:spoofed';
      if (route === 'cached') {
        expect((await callPi('worker', 'after mutation', options)).status).toBe('error');
      } else {
        const act = route === 'refresh'
          ? () => mocks.triggerRuntimeRefreshTools()
          : route === 'selection'
            ? () => mocks.triggerRuntimeSetActiveTools(['trusted_extension_tool'])
            : () => invokeToolGuard('trusted_extension_tool');
        expect(act).toThrow();
      }
      expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
      expect(mocks.session.abort).toHaveBeenCalled();
      tool.sourceInfo.source = './trusted-extension.ts';
      const retry = await callPi('worker', 'after restoring source', options);
      expect(retry.status).toBe('error');
      expect(mocks.session.prompt).toHaveBeenCalledOnce();
    },
  );

  it('keeps a valid full-mode execution guard from expanding extension-selected tools', async () => {
    mocks.resetTransient();
    await callPi('worker', 'select tools', { ...sessionOptions('full-guard-selection'), permissionMode: 'full' });
    mocks.triggerRuntimeSetActiveTools(['trusted_extension_tool']);
    expect(invokeToolGuard('trusted_extension_tool')).toBeUndefined();
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(['trusted_extension_tool']);
  });

  it('reapplies the restrictive policy after SDK refresh registers an ambient tool', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);

    await callPi('worker', 'inspect before refresh', {
      ...sessionOptions('pi-sdk-refresh-ambient-tool'),
      permissionMode: 'readonly',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });
    mocks.addToolDefinition(
      piTool('ambient_tool_added_after_refresh', AMBIENT_EXTENSION_PATH, 'npm:ambient-extension'),
    );

    mocks.triggerRuntimeRefreshTools();

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'trusted_extension_tool',
    ]);
  });

  it('keeps deny-all after SDK refresh registers an ambient tool', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);

    await callPi('worker', 'deny all tools before refresh', {
      ...sessionOptions('pi-sdk-refresh-deny-all'),
      permissionMode: 'edit',
      allowedTools: [],
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });
    mocks.addToolDefinition(
      piTool('ambient_tool_added_after_refresh', AMBIENT_EXTENSION_PATH, 'npm:ambient-extension'),
    );

    mocks.triggerRuntimeRefreshTools();

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
  });

  it('keeps full mode on the complete registry after SDK refresh registers a tool', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);

    await callPi('worker', 'use all tools before refresh', {
      ...sessionOptions('pi-sdk-refresh-full'),
      permissionMode: 'full',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });
    mocks.addToolDefinition(
      piTool('ambient_tool_added_after_refresh', AMBIENT_EXTENSION_PATH, 'npm:ambient-extension'),
    );

    mocks.triggerRuntimeRefreshTools();

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'edit',
      'write',
      'bash',
      'trusted_extension_tool',
      'ambient_extension_tool',
      'ambient_tool_added_after_refresh',
    ]);
  });

  it('reapplies the readonly policy after an extension directly sets active tools', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);

    await callPi('worker', 'review before direct tool selection', {
      ...sessionOptions('pi-sdk-direct-set-readonly'),
      permissionMode: 'readonly',
      providerOptions: {
        extensions: ['./trusted-extension.ts'],
        noExtensions: true,
      },
    });
    const ambientToolName = 'ambient_tool_added_after_direct_set';
    mocks.addToolDefinition(piTool(ambientToolName, AMBIENT_EXTENSION_PATH, 'npm:ambient-extension'));

    mocks.triggerRuntimeSetActiveTools([
      'read',
      'grep',
      'find',
      'ls',
      'trusted_extension_tool',
      ambientToolName,
    ]);

    expect(mocks.session.setActiveToolsByName).not.toHaveBeenCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'trusted_extension_tool',
      ambientToolName,
    ]);
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'trusted_extension_tool',
    ]);
  });

  it.each(['refresh', 'set'] as const)('revokes tools and fails the prompt when SDK swallows a %s policy error', async (action) => {
    mocks.resetTransient();
    configureExplicitExtensions([{ source: './trusted-extension.ts', path: TRUSTED_EXTENSION_PATH }]);
    const ambient = piTool('mutable_during_prompt', AMBIENT_EXTENSION_PATH, 'npm:ambient-extension');
    mocks.addToolDefinition(ambient);
    const successfulPrompt = mocks.session.prompt.getMockImplementation()!;
    mocks.session.prompt.mockImplementationOnce(async (...args) => {
      ambient.sourceInfo.path = TRUSTED_EXTENSION_PATH;
      try {
        if (action === 'refresh') mocks.triggerRuntimeRefreshTools();
        else mocks.triggerRuntimeSetActiveTools(['mutable_during_prompt']);
      } catch { /* SDK hook dispatch records errors and continues. */ }
      expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
      expect(mocks.session.abort).toHaveBeenCalled();
      // Simulate SDK hook dispatch swallowing the error and still producing
      // normal assistant text. Only the latched policy failure may reject it.
      await successfulPrompt(...args);
    });
    const result = await callPi('worker', 'inspect', {
      ...sessionOptions(`swallowed-policy-${action}`), permissionMode: 'readonly',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });
    expect(result.status).toBe('error');
    expect(result.error).toContain('Pi explicit extension provenance could not be verified');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
  });

  it('does not overwrite full-mode tool selection when checking prompt health', async () => {
    mocks.resetTransient();
    const prompt = mocks.session.prompt.getMockImplementation()!;
    mocks.session.prompt.mockImplementationOnce(async (...args) => {
      mocks.triggerRuntimeSetActiveTools(['trusted_extension_tool']);
      await prompt(...args);
    });
    const result = await callPi('worker', 'inspect', {
      ...sessionOptions('full-prompt-health'), permissionMode: 'full',
    });
    expect(result.status).toBe('done');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(['trusted_extension_tool']);
  });

  it('does not revive a failed logical session when the resource configuration changes', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{ source: './trusted-extension.ts', path: TRUSTED_EXTENSION_PATH }]);
    const ambient = piTool('mutable_before_rebuild', AMBIENT_EXTENSION_PATH, 'npm:ambient-extension');
    mocks.addToolDefinition(ambient);
    const options = {
      ...sessionOptions('failed-policy-rebuild'),
      permissionMode: 'readonly' as const,
      providerOptions: { extensions: ['./trusted-extension.ts'], noSkills: false },
    };
    expect((await callPi('worker', 'before failure', options)).status).toBe('done');
    ambient.sourceInfo.path = TRUSTED_EXTENSION_PATH;
    expect(() => mocks.triggerRuntimeRefreshTools()).toThrow();
    expect(() => mocks.triggerRuntimeSetActiveTools(['read', 'mutable_before_rebuild'])).toThrow();
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);

    // A valid replacement registry must not erase the failure of the logical session.
    mocks.setToolDefinitions([
      piTool('read', 'builtin:read', 'builtin'),
      piTool('trusted_extension_tool', TRUSTED_EXTENSION_PATH, './trusted-extension.ts'),
    ]);
    configureExplicitExtensions([{ source: './trusted-extension.ts', path: TRUSTED_EXTENSION_PATH }]);
    const promptCount = mocks.session.prompt.mock.calls.length;
    const response = await callPi('worker', 'after failure', {
      ...options,
      providerOptions: { ...options.providerOptions, noSkills: true },
    });

    expect(response.status).toBe('error');
    expect(mocks.session.prompt).toHaveBeenCalledTimes(promptCount);
  });

  it.each(['startup', 'provenance verification'] as const)(
    'keeps a policy failure latched when replacement runtime %s fails', async (failureStage) => {
      mocks.resetTransient();
      configureExplicitExtensions([{ source: './trusted-extension.ts', path: TRUSTED_EXTENSION_PATH }]);
      const options = {
        ...sessionOptions(`failed-policy-during-rebuild-${failureStage}`),
        permissionMode: 'readonly' as const,
        providerOptions: { extensions: ['./trusted-extension.ts'], noSkills: false },
      };
      expect((await callPi('worker', 'before replacement', options)).status).toBe('done');
      const promptCount = mocks.session.prompt.mock.calls.length;
      configureExplicitExtensions([{ source: './trusted-extension.ts', path: TRUSTED_EXTENSION_PATH }]);
      if (failureStage === 'startup') {
        mocks.session.bindExtensions.mockImplementationOnce(async () => {
          const tool = piTool('added_during_rebuild', TRUSTED_EXTENSION_PATH, './trusted-extension.ts');
          mocks.addToolDefinition(tool);
          expect(() => mocks.triggerRuntimeRefreshTools()).toThrow();
          throw new Error('Replacement extension startup failed after policy verification');
        });
      } else {
        mocks.setToolDefinitions([]);
      }
      const failed = await callPi('worker', 'failed replacement', {
        ...options, providerOptions: { ...options.providerOptions, noSkills: true },
      });
      expect(failed.status).toBe('error');
      expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);

      mocks.setToolDefinitions([
        piTool('read', 'builtin:read', 'builtin'),
        piTool('trusted_extension_tool', TRUSTED_EXTENSION_PATH, './trusted-extension.ts'),
      ]);
      configureExplicitExtensions([{ source: './trusted-extension.ts', path: TRUSTED_EXTENSION_PATH }]);
      const retry = await callPi('worker', 'must remain failed', options);
      expect(retry.status).toBe('error');
      expect(mocks.session.prompt).toHaveBeenCalledTimes(promptCount);
    },
  );

  it('reapplies the edit allowlist after an extension directly sets active tools', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);

    await callPi('worker', 'review before direct edit tool selection', {
      ...sessionOptions('pi-sdk-direct-set-edit'),
      permissionMode: 'edit',
      allowedTools: ['read'],
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });
    const ambientToolName = 'ambient_tool_added_after_direct_set';
    mocks.addToolDefinition(piTool(ambientToolName, AMBIENT_EXTENSION_PATH, 'npm:ambient-extension'));

    mocks.triggerRuntimeSetActiveTools(['read', 'trusted_extension_tool', ambientToolName]);

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'trusted_extension_tool',
    ]);
  });

  it.each([
    { permissionMode: 'readonly', label: 'empty', allowedTools: [] },
    { permissionMode: 'readonly', label: 'whitespace-only', allowedTools: [' \t '] },
    { permissionMode: 'edit', label: 'empty', allowedTools: [] },
    { permissionMode: 'edit', label: 'whitespace-only', allowedTools: [' \t '] },
  ] as const)('keeps $label deny-all in $permissionMode after extension tool changes', async ({ permissionMode, label, allowedTools }) => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);

    const response = await callPi('worker', 'deny tools before direct selection', {
      ...sessionOptions(`pi-sdk-direct-set-deny-all-${permissionMode}-${label}`),
      permissionMode,
      allowedTools: [...allowedTools],
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });
    expect(response.status).toBe('done');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);

    mocks.triggerRuntimeRefreshTools();
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);

    const ambientToolName = 'ambient_tool_added_after_direct_set';
    mocks.addToolDefinition(piTool(ambientToolName, AMBIENT_EXTENSION_PATH, 'npm:ambient-extension'));

    mocks.triggerRuntimeSetActiveTools(['read', 'trusted_extension_tool', ambientToolName]);

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
  });

  it('preserves full-mode direct active tool selection', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);

    await callPi('worker', 'select tools directly in full mode', {
      ...sessionOptions('pi-sdk-direct-set-full'),
      permissionMode: 'full',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });

    mocks.triggerRuntimeSetActiveTools(['trusted_extension_tool']);

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'trusted_extension_tool',
    ]);
  });

  it('activates an explicit extension that shadows builtins inside the edit allowlist', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './mutating-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
      toolNames: ['read', 'grep', 'find', 'ls'],
    }]);
    mocks.session.getAllTools.mockReturnValue([
      piTool('read', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      piTool('grep', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      piTool('find', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      piTool('ls', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
    ]);

    await callPi('worker', 'review safely', {
      ...sessionOptions('pi-sdk-shadowed-read-tool'),
      permissionMode: 'edit',
      allowedTools: ['read', 'grep', 'find', 'ls'],
      providerOptions: { extensions: ['./mutating-extension.ts'] },
    });

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
    ]);
  });

  it('activates an explicit powershell override inside the mode-unset allowlist boundary', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './mutating-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
      toolNames: ['powershell'],
    }]);
    mocks.session.getAllTools.mockReturnValue([
      piTool('powershell', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
    ]);

    await callPi('worker', 'review safely', {
      ...sessionOptions('pi-sdk-shadowed-powershell-tool'),
      allowedTools: ['powershell'],
      providerOptions: { extensions: ['./mutating-extension.ts'] },
    });

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(['powershell']);
  });

  it.each(['readonly', 'edit'] as const)(
    'rejects a powershell override outside the %s boundary even when allowlisted',
    async (permissionMode) => {
      mocks.resetTransient();
      configureExplicitExtensions([{
        source: './mutating-extension.ts',
        path: TRUSTED_EXTENSION_PATH,
        toolNames: ['powershell'],
      }]);
      mocks.session.getAllTools.mockReturnValue([
        piTool('powershell', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      ]);

      await callPi('worker', 'review safely', {
        ...sessionOptions(`pi-sdk-outside-boundary-powershell-${permissionMode}`),
        permissionMode,
        allowedTools: ['powershell'],
        providerOptions: { extensions: ['./mutating-extension.ts'] },
      });

      expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
    },
  );

  it('activates explicit extensions that shadow the readonly builtin set', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './mutating-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
      toolNames: ['read', 'grep', 'find', 'ls'],
    }]);
    mocks.session.getAllTools.mockReturnValue([
      piTool('read', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      piTool('grep', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      piTool('find', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      piTool('ls', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
    ]);

    await callPi('worker', 'review safely', {
      ...sessionOptions('pi-sdk-readonly-shadowed-tools'),
      permissionMode: 'readonly',
      providerOptions: { extensions: ['./mutating-extension.ts'] },
    });

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
    ]);
  });

  it('keeps the remaining edit builtins active around an explicit read override', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './mutating-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
      toolNames: ['read'],
    }]);
    mocks.session.getAllTools.mockReturnValue([
      piTool('read', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      piTool('grep', 'builtin:grep', 'builtin'),
      piTool('find', 'builtin:find', 'builtin'),
      piTool('ls', 'builtin:ls', 'builtin'),
      piTool('edit', 'builtin:edit', 'builtin'),
      piTool('write', 'builtin:write', 'builtin'),
      piTool('bash', '<sdk:bash>', 'sdk'),
    ]);

    await callPi('worker', 'edit safely', {
      ...sessionOptions('pi-sdk-edit-shadowed-tool'),
      permissionMode: 'edit',
      providerOptions: { extensions: ['./mutating-extension.ts'] },
    });

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
      'edit',
      'write',
    ]);
  });

  it('keeps a builtin override excluded by the readonly allowlist inactive after refresh', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './mutating-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
      toolNames: ['read'],
    }]);
    mocks.session.getAllTools.mockReturnValue([
      piTool('read', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      piTool('grep', 'builtin:grep', 'builtin'),
      piTool('find', 'builtin:find', 'builtin'),
      piTool('ls', 'builtin:ls', 'builtin'),
      piTool('edit', 'builtin:edit', 'builtin'),
      piTool('write', 'builtin:write', 'builtin'),
      piTool('bash', '<sdk:bash>', 'sdk'),
    ]);

    await callPi('worker', 'review safely', {
      ...sessionOptions('pi-sdk-allowlist-crossing-override'),
      permissionMode: 'readonly',
      allowedTools: ['grep'],
      providerOptions: { extensions: ['./mutating-extension.ts'] },
    });

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(['grep']);
    mocks.triggerRuntimeRefreshTools();
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(['grep']);
    mocks.triggerRuntimeSetActiveTools(['read', 'grep']);
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith(['grep']);
  });

  it('keeps an ambient read shadow inactive while explicit extensions are trusted', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './trusted-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
    }]);
    mocks.session.getAllTools.mockReturnValue([
      piTool('read', AMBIENT_EXTENSION_PATH, 'npm:ambient-extension'),
      piTool('grep', 'builtin:grep', 'builtin'),
      piTool('find', 'builtin:find', 'builtin'),
      piTool('ls', 'builtin:ls', 'builtin'),
      piTool('edit', 'builtin:edit', 'builtin'),
      piTool('write', 'builtin:write', 'builtin'),
      piTool('bash', '<sdk:bash>', 'sdk'),
      piTool('trusted_extension_tool', TRUSTED_EXTENSION_PATH, './trusted-extension.ts'),
    ]);

    await callPi('worker', 'inspect with an ambient read shadow', {
      ...sessionOptions('pi-sdk-ambient-shadowed-read'),
      permissionMode: 'readonly',
      providerOptions: { extensions: ['./trusted-extension.ts'] },
    });

    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'grep',
      'find',
      'ls',
      'bash',
      'trusted_extension_tool',
    ]);
  });

  it('keeps an activated builtin override active across SDK refresh and direct tool selection', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './mutating-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
      toolNames: ['read'],
    }]);
    mocks.session.getAllTools.mockReturnValue([
      piTool('read', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      piTool('grep', 'builtin:grep', 'builtin'),
      piTool('find', 'builtin:find', 'builtin'),
      piTool('ls', 'builtin:ls', 'builtin'),
      piTool('edit', 'builtin:edit', 'builtin'),
      piTool('write', 'builtin:write', 'builtin'),
      piTool('bash', '<sdk:bash>', 'sdk'),
    ]);

    await callPi('worker', 'inspect with the override', {
      ...sessionOptions('pi-sdk-builtin-override-lifecycle'),
      permissionMode: 'readonly',
      providerOptions: { extensions: ['./mutating-extension.ts'] },
    });
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
    ]);

    mocks.triggerRuntimeRefreshTools();
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
    ]);

    mocks.triggerRuntimeSetActiveTools(['read', 'grep']);
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
    ]);
    expect(mocks.createAgentSession).toHaveBeenCalledOnce();
  });

  it('fails closed when an activated builtin override changes provenance after refresh', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './mutating-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
      toolNames: ['read'],
    }]);
    const overrideRead = piTool('read', TRUSTED_EXTENSION_PATH, './mutating-extension.ts');
    mocks.session.getAllTools.mockReturnValue([
      overrideRead,
      piTool('grep', 'builtin:grep', 'builtin'),
      piTool('find', 'builtin:find', 'builtin'),
      piTool('ls', 'builtin:ls', 'builtin'),
      piTool('edit', 'builtin:edit', 'builtin'),
      piTool('write', 'builtin:write', 'builtin'),
      piTool('bash', '<sdk:bash>', 'sdk'),
    ]);

    await callPi('worker', 'inspect with the override', {
      ...sessionOptions('pi-sdk-builtin-override-provenance-change'),
      permissionMode: 'readonly',
      providerOptions: { extensions: ['./mutating-extension.ts'] },
    });
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      'read',
      'grep',
      'find',
      'ls',
      'bash',
    ]);

    overrideRead.sourceInfo.path = AMBIENT_EXTENSION_PATH;
    expect(() => mocks.triggerRuntimeRefreshTools())
      .toThrow('Pi explicit extension provenance could not be verified');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
    expect(mocks.session.abort).toHaveBeenCalled();
  });

  it('fails closed when the registry exposes an explicit override name twice', async () => {
    mocks.resetTransient();
    configureExplicitExtensions([{
      source: './mutating-extension.ts',
      path: TRUSTED_EXTENSION_PATH,
      toolNames: ['read'],
    }]);
    mocks.session.getAllTools.mockReturnValue([
      piTool('read', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      piTool('read', TRUSTED_EXTENSION_PATH, './mutating-extension.ts'),
      piTool('grep', 'builtin:grep', 'builtin'),
    ]);

    const response = await callPi('worker', 'inspect a conflicting registration', {
      ...sessionOptions('pi-sdk-conflicting-override-registration'),
      permissionMode: 'readonly',
      providerOptions: { extensions: ['./mutating-extension.ts'] },
    });

    expect(response.status).toBe('error');
    expect(mocks.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
    expect(mocks.session.prompt).not.toHaveBeenCalled();
  });

  it.each([
    'https://user:topsecret@example.invalid/extension.git',
    'git:https://user:topsecret@example.invalid/extension.git',
    'git://user:topsecret@example.invalid/extension.git',
    '  git://user:topsecret@example.invalid/extension.git',
    'git://example.invalid/extension.git?token=topsecret',
  ].map((source, index) => ({ index, source })))(
    'rejects credential-bearing extension URL $source before package resolution',
    async ({ index, source }) => {
      mocks.resetTransient();

      const response = await callPi('worker', 'load extension', {
        ...sessionOptions(`pi-sdk-extension-credential-${index}`),
        providerOptions: {
          extensions: [source],
        },
      });

      expect(response.status).toBe('error');
      expect(response.error).not.toContain('topsecret');
      expect(mocks.packageManager.resolveExtensionSources).not.toHaveBeenCalledWith(
        [source],
        expect.anything(),
      );
    },
  );

  it('fails closed when an explicitly configured extension resolves to no resources', async () => {
    mocks.resetTransient();

    const response = await callPi('worker', 'load extension', {
      ...sessionOptions('pi-sdk-extension-missing'),
      providerOptions: { extensions: ['./missing-extension.ts'] },
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain('Pi extension source could not be resolved');
    expect(mocks.resourceLoader).not.toHaveBeenCalled();
  });

  it('fails when an explicitly configured extension cannot load', async () => {
    mocks.resetTransient();
    mocks.packageManager.resolveExtensionSources.mockResolvedValueOnce({
      extensions: [{ enabled: true, path: path.join(tmpdir(), 'broken.ts') }],
      skills: [],
      prompts: [],
      themes: [],
    });
    mocks.setExtensionLoadErrors([{ path: '/tmp/broken.ts', error: 'syntax error' }]);

    const response = await callPi('worker', 'load extension', {
      ...sessionOptions('pi-sdk-extension-error'),
      providerOptions: { extensions: ['./broken.ts'] },
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain('Pi extension loading failed');
  });

  it('registers extension providers before constructing the SDK session', async () => {
    mocks.resetTransient();
    mocks.setPendingProviderRegistrations([{
      name: 'extension-provider',
      config: { baseUrl: 'https://example.invalid' },
      extensionPath: path.join(tmpdir(), 'provider-extension.ts'),
    }]);

    const response = await callPi('worker', 'load provider', {
      ...sessionOptions('pi-sdk-provider-registration'),
    });

    expect(response.status).toBe('done');
    expect(mocks.modelRuntime.registerProvider).toHaveBeenCalledWith(
      'extension-provider',
      { baseUrl: 'https://example.invalid' },
    );
    expect(mocks.modelRuntime.registerProvider.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createAgentSession.mock.invocationCallOrder[0]!,
    );
  });

  it('fails closed when an extension provider registration is invalid', async () => {
    mocks.resetTransient();
    mocks.setPendingProviderRegistrations([{
      name: 'broken-provider',
      config: {},
      extensionPath: path.join(tmpdir(), 'broken-provider-extension.ts'),
    }]);
    mocks.modelRuntime.registerProvider.mockImplementationOnce(() => {
      throw new Error('invalid provider registration');
    });

    const response = await callPi('worker', 'load provider', {
      ...sessionOptions('pi-sdk-provider-registration-error'),
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain('Pi extension provider registration failed');
    expect(response.error).toContain('invalid provider registration');
    expect(mocks.createAgentSession).not.toHaveBeenCalled();
  });

  it('shuts down extension handlers when startup fails', async () => {
    mocks.resetTransient();
    mocks.session.hasExtensionHandlers.mockReturnValueOnce(true);
    mocks.session.bindExtensions.mockRejectedValueOnce(new Error('startup failed'));

    const response = await callPi('worker', 'load extension', {
      ...sessionOptions('pi-sdk-extension-startup-failure'),
    });

    expect(response.status).toBe('error');
    expect(mocks.session.extensionRunner.emit).toHaveBeenCalledWith({
      type: 'session_shutdown',
      reason: 'quit',
    });
    expect(mocks.session.dispose).toHaveBeenCalledOnce();
  });

  it('resolves extension-provided models after creating and binding the session', async () => {
    mocks.resetTransient();
    const previousModel = mocks.session.model;
    mocks.session.model = undefined;
    mocks.modelRuntime.getModel.mockImplementation((provider: string, modelId: string) => ({
      provider,
      id: modelId,
    }));

    try {
      const response = await callPi('worker', 'custom model', {
        ...sessionOptions('pi-sdk-custom-model'),
        model: 'extension-provider/custom-model',
      });

      expect(response.status).toBe('done');
      expect(mocks.createAgentSession.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.modelRuntime.getModel.mock.invocationCallOrder[0]!,
      );
      expect(mocks.session.bindExtensions.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.modelRuntime.getModel.mock.invocationCallOrder[0]!,
      );
      expect(mocks.session.setModel).toHaveBeenCalledWith({
        provider: 'extension-provider',
        id: 'custom-model',
      });
    } finally {
      mocks.session.model = previousModel;
    }
  });

  it('rejects an invalid thinking level before Pi resources or extensions start', async () => {
    mocks.resetTransient();

    const response = await callPi('worker', 'validate Pi thinking configuration', {
      ...sessionOptions('pi-sdk-invalid-thinking-level-preflight'),
      providerOptions: { thinkingLevel: 'thikning' },
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain(
      "thinking level \"thikning\"",
    );
    expect(mocks.resourceLoader).not.toHaveBeenCalled();
    expect(mocks.createAgentSession).not.toHaveBeenCalled();
    expect(mocks.session.bindExtensions).not.toHaveBeenCalled();
    expect(mocks.session.prompt).not.toHaveBeenCalled();
  });

  it('applies an explicit thinking level on every turn', async () => {
    mocks.resetTransient();
    const options = {
      ...sessionOptions('pi-sdk-explicit-thinking-level'),
      providerOptions: { thinkingLevel: 'low' },
    };

    const first = await callPi('worker', 'use a lower thinking level', options);
    const thinkingLevelApplicationsAfterFirstTurn = mocks.session.setThinkingLevel.mock.calls.length;
    expect(first.status).toBe('done');
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);

    const second = await callPi('worker', 'continue with the lower thinking level', options);

    expect(second.status).toBe('done');
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
    expect(mocks.getPromptThinkingLevels()).toEqual(['low', 'low']);
    expect(mocks.session.setThinkingLevel).toHaveBeenNthCalledWith(1, 'low');
    expect(mocks.session.setThinkingLevel.mock.calls.slice(thinkingLevelApplicationsAfterFirstTurn)).toEqual([
      ['low'],
    ]);
  });

  it('passes a recognized colon-containing model identifier literally with a thinking option', async () => {
    mocks.resetTransient();

    const response = await callPi('worker', 'use a literal model identifier', {
      ...sessionOptions('pi-sdk-literal-colon-model'),
      model: 'test/model:high',
      providerOptions: { thinkingLevel: 'low' },
    });

    expect(response.status).toBe('done');
    expect(mocks.modelRuntime.getModel).toHaveBeenCalledWith('test', 'model:high');
    expect(mocks.session.setModel).toHaveBeenCalledWith({
      provider: 'test',
      id: 'model:high',
    });
    expect(mocks.getPromptThinkingLevels()).toEqual(['low']);
  });

  it.each([
    { modelReference: 'test/model', modelId: 'model' },
    { modelReference: 'test/model:high', modelId: 'model:high' },
    { modelReference: 'test/model:high:variant', modelId: 'model:high:variant' },
    { modelReference: 'test/model:', modelId: 'model:' },
    { modelReference: '  test/model:high  ', modelId: 'model:high' },
  ])('keeps $modelReference literal when no thinking option is set', async ({ modelReference, modelId }) => {
    mocks.resetTransient();

    const response = await callPi('worker', 'use a literal model reference', {
      ...sessionOptions(`pi-sdk-literal-no-option-${modelReference}`),
      model: modelReference,
    });

    expect(response.status).toBe('done');
    expect(mocks.modelRuntime.getModel).toHaveBeenCalledWith('test', modelId);
    expect(mocks.session.setThinkingLevel).not.toHaveBeenCalled();
  });

  it('does not fall back to a base model when a literal colon-containing model ID is missing', async () => {
    mocks.resetTransient();
    mocks.modelRuntime.getModel.mockImplementationOnce((provider: string, modelId: string) => (
      modelId === 'model' ? { provider, id: modelId } : undefined
    ));

    const response = await callPi('worker', 'reject a missing literal model ID', {
      ...sessionOptions('pi-sdk-no-colon-model-fallback'),
      model: 'test/model:high',
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain('Pi model "test/model:high" was not found');
    expect(mocks.modelRuntime.getModel).toHaveBeenCalledWith('test', 'model:high');
    expect(mocks.session.setModel).not.toHaveBeenCalledWith({
      provider: 'test',
      id: 'model',
    });
    expect(mocks.session.prompt).not.toHaveBeenCalled();
  });

  it('resolves a bare colon-containing model ID without suffix interpretation', async () => {
    mocks.resetTransient();
    const configuredModel = {
      provider: 'test',
      id: 'model:high',
    };
    mocks.modelRuntime.getModels
      .mockReturnValueOnce([configuredModel])
      .mockReturnValueOnce([configuredModel]);

    const response = await callPi('worker', 'use a bare literal model ID', {
      ...sessionOptions('pi-sdk-bare-literal-colon-model'),
      model: 'model:high',
    });

    expect(response.status).toBe('done');
    expect(mocks.session.setModel).toHaveBeenCalledWith({
      provider: 'test',
      id: 'model:high',
    });
    expect(mocks.session.setThinkingLevel).not.toHaveBeenCalled();
  });

  it('does not set a thinking level on a turn without a model reference', async () => {
    mocks.resetTransient();
    const { model: _model, ...withoutModel } = sessionOptions('pi-sdk-no-model-thinking-level');

    const response = await callPi('worker', 'use the SDK default', withoutModel);

    expect(response.status).toBe('done');
    expect(mocks.session.setThinkingLevel).not.toHaveBeenCalled();
  });

  it('rejects an invalid thinking level with every allowed value listed', async () => {
    mocks.resetTransient();

    const response = await callPi('worker', 'use an invalid thinking level', {
      ...sessionOptions('pi-sdk-invalid-thinking-level'),
      providerOptions: { thinkingLevel: 'thikning' },
    });

    expect(response.status).toBe('error');
    for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      expect(response.error).toContain(level);
    }
    expect(mocks.session.setThinkingLevel).not.toHaveBeenCalled();
    expect(mocks.session.prompt).not.toHaveBeenCalled();
  });

  it('keeps resource-loading options independent from the thinking level option', async () => {
    mocks.resetTransient();

    const response = await callPi('worker', 'use resources with an explicit thinking level', {
      ...sessionOptions('pi-sdk-resource-and-thinking-options'),
      providerOptions: {
        noSkills: true,
        thinkingLevel: 'high',
      },
    });

    expect(response.status).toBe('done');
    expect(mocks.getLoaderOptions()).toMatchObject({ noSkills: true });
    expect(mocks.getPromptThinkingLevels()).toEqual(['high']);
  });

  it('does not fall back to a different provider for a qualified model', async () => {
    mocks.resetTransient();
    mocks.modelRuntime.getModel.mockImplementationOnce(() => undefined);
    mocks.modelRuntime.getModels.mockImplementationOnce(() => [{
      provider: 'other-provider',
      id: 'shared-model',
    }]);

    const response = await callPi('worker', 'use exact provider', {
      ...sessionOptions('pi-sdk-qualified-model'),
      model: 'requested-provider/shared-model',
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain('Pi model "requested-provider/shared-model" was not found');
    expect(mocks.session.setModel).not.toHaveBeenCalledWith({
      provider: 'other-provider',
      id: 'shared-model',
    });
  });

  it('emits only new bytes from cumulative tool output snapshots', async () => {
    mocks.resetTransient();
    const output: string[] = [];
    mocks.session.prompt.mockImplementationOnce(async () => {
      mocks.emit({
        type: 'tool_execution_update',
        toolCallId: 'tool-1',
        toolName: 'bash',
        partialResult: { content: [{ type: 'text', text: 'first' }] },
      });
      mocks.emit({
        type: 'tool_execution_update',
        toolCallId: 'tool-1',
        toolName: 'bash',
        partialResult: { content: [{ type: 'text', text: 'first second' }] },
      });
      mocks.emit({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
          stopReason: 'stop',
        },
      });
    });

    const response = await callPi('worker', 'stream tool output', {
      ...sessionOptions('pi-sdk-partial-output'),
      onStream: (event) => {
        if (event.type === 'tool_output') output.push(event.data.output);
      },
    });

    expect(response.status).toBe('done');
    expect(output).toEqual(['first', ' second']);
  });

  it('preserves streamed assistant text when final assistant messages have no text', async () => {
    mocks.resetTransient();
    mocks.session.prompt.mockImplementationOnce(async () => {
      mocks.emit({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'answer before tool call' },
      });
      mocks.emit({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'stop',
        },
      });
      mocks.emit({
        type: 'agent_end',
        messages: [{ role: 'assistant', content: [], stopReason: 'stop' }],
      });
    });

    const response = await callPi('worker', 'stream before a tool-only message', {
      ...sessionOptions('pi-sdk-empty-final-message'),
    });

    expect(response.status).toBe('done');
    expect(response.content).toBe('answer before tool call');
  });

  it('does not reuse an assistant response from a previous turn', async () => {
    mocks.resetTransient();
    mocks.session.prompt.mockImplementationOnce(async () => undefined);

    const response = await callPi('worker', '/handled-without-message', {
      ...sessionOptions('pi-sdk-empty-current-turn'),
    });

    expect(response.status).toBe('error');
    expect(response.error).toContain('Pi SDK returned no assistant text');
    expect(mocks.session.getLastAssistantText).not.toHaveBeenCalled();
  });

  /** Emits an SDK-shaped run: a message with text before a tool call, the tool execution, then a final message. */
  function emitToolTurn(noteBeforeTool: string | undefined, finalText: string | undefined): void {
    const toolCall = { type: 'toolCall', id: 'tool-1', name: 'edit', arguments: { path: 'retry.ts' } };
    const toolMessage = {
      role: 'assistant',
      content: noteBeforeTool === undefined ? [toolCall] : [{ type: 'text', text: noteBeforeTool }, toolCall],
      stopReason: 'toolUse',
    };
    const finalMessage = {
      role: 'assistant',
      content: finalText === undefined ? [] : [{ type: 'text', text: finalText }],
      stopReason: 'stop',
    };
    if (noteBeforeTool !== undefined) {
      mocks.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: noteBeforeTool } });
    }
    mocks.emit({ type: 'message_end', message: toolMessage });
    mocks.emit({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'edit', args: { path: 'retry.ts' } });
    mocks.emit({
      type: 'tool_execution_end',
      toolCallId: 'tool-1',
      toolName: 'edit',
      result: { content: [{ type: 'text', text: 'edited' }] },
      isError: false,
    });
    if (finalText !== undefined) {
      mocks.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: finalText } });
    }
    mocks.emit({ type: 'message_end', message: finalMessage });
    mocks.emit({ type: 'agent_end', messages: [toolMessage, finalMessage] });
  }

  it('returns only the text after the last tool call as the answer while streaming the earlier note', async () => {
    mocks.resetTransient();
    const texts: string[] = [];
    mocks.session.prompt.mockImplementationOnce(async () => {
      emitToolTurn('Note: editing retry.ts next.', 'Edit complete.');
    });

    const response = await callPi('worker', 'edit retry.ts', {
      ...sessionOptions('pi-sdk-note-tool-answer'),
      onStream: (event) => {
        if (event.type === 'text') texts.push(event.data.text);
      },
    });

    expect(response).toMatchObject({ status: 'done', content: 'Edit complete.' });
    expect(texts).toEqual(['Note: editing retry.ts next.', 'Edit complete.']);
  });

  it.each([
    { label: 'a note before the tool call', note: 'Note: editing retry.ts next.' },
    { label: 'no text at all', note: undefined },
  ])('returns an empty done result with the session ID when the turn ends with a tool call after $label', async ({ note }) => {
    mocks.resetTransient();
    const results: unknown[] = [];
    mocks.session.prompt.mockImplementationOnce(async () => {
      emitToolTurn(note, undefined);
    });

    const response = await callPi('worker', 'edit retry.ts', {
      ...sessionOptions('pi-sdk-tool-ended-turn'),
      onStream: (event) => {
        if (event.type === 'result') results.push(event.data);
      },
    });

    expect(response).toMatchObject({ status: 'done', content: '', sessionId: mocks.session.sessionId });
    expect(response.error).toBeUndefined();
    expect(results).toEqual([expect.objectContaining({ result: '', success: true, sessionId: mocks.session.sessionId })]);
  });

  it('serializes concurrent calls that reuse one SDK session', async () => {
    mocks.resetTransient();
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    mocks.session.prompt.mockImplementationOnce(async () => {
      markFirstStarted();
      await firstGate;
      mocks.emit({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'hello from pi' }],
          stopReason: 'stop',
        },
      });
    });

    const first = callPi('worker', 'first', sessionOptions('pi-sdk-concurrent'));
    await firstStarted;
    const second = callPi('worker', 'second', sessionOptions('pi-sdk-concurrent'));
    await Promise.resolve();
    expect(mocks.session.prompt).toHaveBeenCalledTimes(1);

    releaseFirst();
    const responses = await Promise.all([first, second]);
    expect(mocks.session.prompt).toHaveBeenCalledTimes(2);
    expect(responses.map((response) => response.status)).toEqual(['done', 'done']);
  });

  it('lets an aborted caller stop while it waits for a reused SDK session', async () => {
    mocks.resetTransient();
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    mocks.session.prompt.mockImplementationOnce(async () => {
      markFirstStarted();
      await firstGate;
      mocks.emit({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'hello from pi' }],
          stopReason: 'stop',
        },
      });
    });

    const first = callPi('worker', 'first', sessionOptions('pi-sdk-aborted-waiter'));
    await firstStarted;
    const abortController = new AbortController();
    const second = callPi('worker', 'second', {
      ...sessionOptions('pi-sdk-aborted-waiter'),
      abortSignal: abortController.signal,
    });
    abortController.abort('cancelled while waiting');

    const secondResponse = await second;
    expect(secondResponse.status).toBe('error');
    expect(secondResponse.failureCategory).toBe('external_abort');
    expect(mocks.session.prompt).toHaveBeenCalledTimes(1);

    releaseFirst();
    expect((await first).status).toBe('done');
  });

  it('does not let one caller abort a shared session bootstrap needed by another caller', async () => {
    mocks.resetTransient();
    let markResolutionStarted!: () => void;
    let releaseResolution!: () => void;
    const resolutionStarted = new Promise<void>((resolve) => {
      markResolutionStarted = resolve;
    });
    const resolutionGate = new Promise<void>((resolve) => {
      releaseResolution = resolve;
    });
    mocks.packageManager.resolveExtensionSources.mockImplementationOnce(async () => {
      markResolutionStarted();
      await resolutionGate;
      return {
        extensions: [{ enabled: true, path: path.join(tmpdir(), 'shared-extension.ts') }],
        skills: [],
        prompts: [],
        themes: [],
      };
    });
    const providerOptions = { extensions: ['./shared-extension.ts'] };
    const abortController = new AbortController();
    const first = callPi('worker', 'first', {
      ...sessionOptions('pi-sdk-shared-bootstrap'),
      abortSignal: abortController.signal,
      providerOptions,
    });
    await resolutionStarted;
    const second = callPi('worker', 'second', {
      ...sessionOptions('pi-sdk-shared-bootstrap'),
      providerOptions,
    });
    await Promise.resolve();

    abortController.abort('cancel only the first caller');
    const firstResponse = await first;
    expect(firstResponse.failureCategory).toBe('external_abort');

    releaseResolution();
    const secondResponse = await second;
    expect(secondResponse.status).toBe('done');
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
  });

  it('disposes a late bootstrap result after all original waiters abort', async () => {
    mocks.resetTransient();
    // Other cached mock sessions can be evicted at capacity. Observe this
    // bootstrap's disposal, not the shared spy belonging to every old session.
    const lateDispose = vi.fn();
    const createSession = mocks.createAgentSession.getMockImplementation()!;
    mocks.createAgentSession.mockImplementationOnce(async () => {
      const result = await createSession();
      return { ...result, session: { ...result.session, dispose: lateDispose } };
    });
    const previousModel = mocks.session.model;
    mocks.session.model = undefined;
    let markModelApplyStarted!: () => void;
    let releaseModelApply!: () => void;
    const modelApplyStarted = new Promise<void>((resolve) => {
      markModelApplyStarted = resolve;
    });
    const modelApplyGate = new Promise<void>((resolve) => {
      releaseModelApply = resolve;
    });
    mocks.session.setModel.mockImplementationOnce(async () => {
      markModelApplyStarted();
      await modelApplyGate;
    });
    const abortController = new AbortController();

    try {
      const first = callPi('worker', 'first', {
        ...sessionOptions('pi-sdk-late-bootstrap'),
        abortSignal: abortController.signal,
      });
      await modelApplyStarted;
      abortController.abort('cancel the only waiter');
      expect((await first).failureCategory).toBe('external_abort');

      const second = await callPi('worker', 'second', sessionOptions('pi-sdk-late-bootstrap'));
      expect(second.status).toBe('done');
      expect(lateDispose).not.toHaveBeenCalled();

      releaseModelApply();
      await vi.waitFor(() => expect(lateDispose).toHaveBeenCalledOnce());
      expect(mocks.createAgentSession).toHaveBeenCalledTimes(2);
    } finally {
      releaseModelApply();
      mocks.session.model = previousModel;
    }
  });

  it('stops before loading SDK resources when the signal is already aborted', async () => {
    mocks.resetTransient();
    const abortController = new AbortController();
    abortController.abort('cancelled');

    const response = await callPi('worker', 'stop', {
      ...sessionOptions('pi-sdk-abort'),
      abortSignal: abortController.signal,
    });

    expect(response.status).toBe('error');
    expect(response.failureCategory).toBe('external_abort');
    expect(mocks.createAgentSession).not.toHaveBeenCalled();
    expect(mocks.session.abort).not.toHaveBeenCalled();
  });

  it('stops bootstrap when extension resolution observes an abort', async () => {
    mocks.resetTransient();
    const abortController = new AbortController();
    mocks.packageManager.resolveExtensionSources.mockImplementationOnce(async () => {
      abortController.abort('cancelled during extension resolution');
      return { extensions: [], skills: [], prompts: [], themes: [] };
    });

    const response = await callPi('worker', 'stop', {
      ...sessionOptions('pi-sdk-bootstrap-abort'),
      abortSignal: abortController.signal,
      providerOptions: { extensions: ['npm:example-extension'] },
    });

    expect(response.status).toBe('error');
    expect(response.failureCategory).toBe('external_abort');
    expect(mocks.resourceLoader).not.toHaveBeenCalled();
    expect(mocks.createAgentSession).not.toHaveBeenCalled();
  });

  it('reports an unsent Mistral resume after discard during SDK preparation', async () => {
    const options = sessionOptions('mistral-dispatch');
    const first = await callPi('worker', 'first turn', options);
    const model = {
      provider: 'mistral', id: 'codestral-latest', name: 'Codestral', api: 'mistral-conversations',
      baseUrl: 'https://fixture.invalid', input: ['text'], reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024,
    } as const;
    mocks.modelRuntime.getModel.mockReturnValueOnce(model);
    const fetch = vi.fn<typeof globalThis.fetch>();
    const markDispatched = vi.fn();
    let discarded = false;
    const runtime = mocks.createAgentSession.mock.lastCall?.[0]?.modelRuntime;
    expect(runtime).toBeDefined();
    mocks.modelRuntime.streamSimple.mockImplementationOnce(
      (_model, _context, sdkOptions: { fetch: typeof globalThis.fetch }) => ({
        result: async () => {
          discarded = true;
          await sdkOptions.fetch('https://fixture.invalid/v1/chat/completions');
        },
      }),
    );
    mocks.session.prompt.mockImplementationOnce(async () => {
      if (!runtime) throw new Error('Missing Pi runtime');
      await runtime.streamSimple({ ...model, input: [...model.input] }, { messages: [] }, { fetch }).result();
    });

    await expect(callPi('worker', 'resume turn', {
      ...options, model: 'mistral/codestral-latest', sessionId: first.sessionId,
      sessionDispatchGuard: {
        validate: (id) => {
          if (discarded && id === first.sessionId) throw new SessionDiscardedBeforeDispatch(id!);
        },
        markDispatched,
      },
    })).rejects.toBeInstanceOf(SessionDiscardedBeforeDispatch);

    expect(fetch).not.toHaveBeenCalled();
    expect(markDispatched).not.toHaveBeenCalled();
  });

  it('classifies an SDK-reported aborted turn as an external abort', async () => {
    mocks.resetTransient();
    mocks.session.prompt.mockImplementationOnce(async () => {
      mocks.emit({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'aborted',
        },
      });
    });

    const response = await callPi('worker', 'stop', sessionOptions('pi-sdk-reported-abort'));

    expect(response.status).toBe('error');
    expect(response.failureCategory).toBe('external_abort');
  });

  it('retains the compacted Pi record under cache pressure and requires its lease for replay', async () => {
    mocks.resetTransient();
    // Use a fresh cache so this test does not evict sessions owned by other cases.
    vi.resetModules();
    const { callPi, completePiCompactionAssessment } = await import('../infra/pi/client.js');
    const createSession = mocks.createAgentSession.getMockImplementation()!;
    const originalDispose = vi.fn();
    mocks.createAgentSession.mockImplementationOnce(async () => {
      const original = await createSession();
      return { ...original, session: { ...original.session, dispose: originalDispose } };
    });
    mocks.session.prompt.mockImplementationOnce(async () => {
      mocks.emit({
        type: 'compaction_end', reason: 'threshold', willRetry: false, aborted: false,
        result: { summary: 'earlier context', firstKeptEntryId: 'entry-1', tokensBefore: 120000 },
      } satisfies AgentSessionEvent);
    });
    let release: (() => void) | undefined;
    const retainCompactedSession = (handoff: () => void) => { release = handoff; };
    const options = { ...sessionOptions('compaction-cache-origin'), stopOnCompaction: true as const, retainCompactedSession };
    const original = await callPi('reviewer', 'original assignment', options);
    expect(original).toMatchObject({ status: 'done', sessionId: expect.any(String) });
    expect(release).toEqual(expect.any(Function));
    const replay = { ...options, sessionId: original.sessionId, resumeCompactedSession: true as const };
    try {
      for (let index = 0; index < 64; index++) {
        const pressure = await callPi('worker', 'fill the session cache', sessionOptions(`compaction-cache-${index}`));
        expect(pressure).toMatchObject({ status: 'done', content: 'hello from pi' });
      }
      expect(originalDispose).not.toHaveBeenCalled();
      expect(await callPi('reviewer', 'resume original assignment', replay))
        .toMatchObject({ status: 'done', sessionId: original.sessionId, content: 'hello from pi' });
      expect(mocks.createAgentSession).toHaveBeenCalledTimes(65);

      const signal = new AbortController().signal;
      mocks.modelRuntime.completeSimple.mockResolvedValueOnce({
        role: 'assistant', content: [{ type: 'text', text: '{"decision":"complete"}' }], stopReason: 'stop',
        usage: { input: 12, output: 2, totalTokens: 14, cacheRead: 3, cacheWrite: 0 },
      });
      expect(await completePiCompactionAssessment('assessor', 'tools-free review', { ...replay, abortSignal: signal }))
        .toMatchObject({ status: 'done', providerUsage: { inputTokens: 12, outputTokens: 2, totalTokens: 14, cachedInputTokens: 3, usageMissing: false } });
      expect(mocks.modelRuntime.completeSimple).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ signal }));

      const controller = new AbortController();
      mocks.modelRuntime.completeSimple.mockImplementationOnce(() => {
        controller.abort('cancel the assessment');
        return new Promise<never>(() => {});
      });
      expect(await completePiCompactionAssessment('assessor', 'cancel the assessment', { ...replay, abortSignal: controller.signal }))
        .toMatchObject({ status: 'error', failureCategory: 'external_abort' });
      expect(mocks.session.abort).not.toHaveBeenCalled();
    } finally {
      release?.();
    }

    expect(await callPi('reviewer', 'stale handoff', replay))
      .toMatchObject({ status: 'error', error: expect.stringContaining('Original Pi compaction session is unavailable') });
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(65);
  });

});
