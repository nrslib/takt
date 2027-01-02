import { executionEnvironmentIdentity } from '../../shared/utils/execution-env.js';
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import type {
  DefaultPackageManager,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  AgentSession,
  AgentSessionEvent,
  CreateAgentSessionOptions,
  ExtensionError,
  LoadExtensionsResult,
  ResolvedPaths,
} from '@earendil-works/pi-coding-agent';
import type {
  InMemoryCredentialStore,
  Api,
  Credential,
  ImageContent,
  Model,
} from '@earendil-works/pi-ai';
import type { AgentResponse, ProviderUsageSnapshot } from '../../core/models/index.js';
import type { PiProviderOptions } from '../../core/models/workflow-provider-options.js';
import { buildEnvWithNestedObservabilitySnapshot } from '../../shared/telemetry/index.js';
import {
  classifyAbortSignalReason,
  createProviderErrorFailure,
  formatAgentFailure,
} from '../../shared/types/agent-failure.js';
import type { StreamCallback } from '../../shared/types/provider.js';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';
import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import type { ProviderImageAttachment } from '../providers/types.js';
import { validateProviderImageAttachments } from '../providers/imageAttachments.js';
import type { PiCallOptions } from './types.js';
import { PI_CODEMODE_TOOL_NAME, PI_INSPECTION_TOOLS, resolvePiActiveTools } from '../providers/pi-tool-policy.js';

import { loadManagedSdk } from '../managed-providers/loader.js';
import { SessionDiscardedBeforeDispatch } from '../../shared/types/session-dispatch.js';
import { currentPiSessionDispatch, runWithPiSessionDispatch, wrapPiDispatchFetch } from './session-dispatch.js';
import { usesLegacyPiGoogleTransport } from './transport-dispatch-hook.js';
import { managedFailureResponse, managedFailureStream, warnStaleProvider } from '../managed-providers/messages.js';

type PiModules = Awaited<ReturnType<typeof loadManagedSdk<'pi'>>>;

interface PiClient {
  call: (agentType: string, prompt: string, options: PiCallOptions, prepare?: () => Promise<void>) => Promise<AgentResponse>;
  completeCompactionAssessment: (agentType: string, prompt: string, options: PiCallOptions) => Promise<AgentResponse>;
  ownsSession: (options: PiCallOptions) => boolean;
  cachedSessions: () => { lastUsedAt: number; activeOperations: number; retire: () => void }[];
  canDiscard: () => boolean;
}

const MAX_CACHED_PI_SESSIONS = 64;
// These transports accept an injected fetch in each supported managed SDK.
const PI_CUSTOM_FETCH_APIS = new Set<Api>([
  'google-interactions',
  'mistral-conversations',
  'pi-messages',
  'anthropic-messages',
  'azure-openai-responses',
  'openai-completions',
  'openai-responses',
]);

function createPiClient(modules: PiModules['modules']): PiClient {
  const { createBashToolDefinition, createAgentSession, createCodemodeExtension, DefaultPackageManager, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager } = modules[0];
  const { InMemoryCredentialStore, InMemoryModelsStore } = modules[1];
  const { PI_AI_VERSION: sdkVersion }: { PI_AI_VERSION: string } = modules[1];
  const legacyGoogleTransport = usesLegacyPiGoogleTransport(sdkVersion);

  const PI_THINKING_LEVEL_VALUES = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
  type PiThinkingLevel = (typeof PI_THINKING_LEVEL_VALUES)[number];
  const PI_SDK_DEFAULT_THINKING_LEVEL: PiThinkingLevel = 'medium';
  const PI_THINKING_LEVELS = new Set<string>(PI_THINKING_LEVEL_VALUES);

  function isPiThinkingLevel(value: string): value is PiThinkingLevel {
    return PI_THINKING_LEVELS.has(value);
  }

  function resolvePiThinkingLevel(value: string | undefined): PiThinkingLevel | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (isPiThinkingLevel(value)) {
      return value;
    }
    throw new Error(
      `Invalid Pi thinking level "${value}". Allowed values: ${PI_THINKING_LEVEL_VALUES.join(', ')}`,
    );
  }

  function isAbortRequested(signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true;
  }

  interface PiSessionRuntime {
    session: AgentSession;
    runtime: ModelRuntime;
    configurationFingerprint: string;
    setPiToolPolicyOptions: (options: PiCallOptions) => void;
    assertPiToolPolicyHealthy: () => void;
    thinkingLevelOverrideActive: boolean;
    extensionErrors: string[];
    shutdownPromise?: Promise<void>;
  }

  interface PiToolPolicyState {
    failure?: unknown;
  }

  class PiToolPolicyError extends Error {}
  class PiRuntimeCleanupError extends Error {}

  interface PiExecutionGuard {
    check: (toolName: string) => boolean;
  }

  interface PiSessionRecord {
    current: PiSessionRuntime;
    sessionManager: SessionManager;
    toolPolicyState: PiToolPolicyState;
    runtimeCleanupFailure?: PiRuntimeCleanupError;
    cwd: string;
    operationTail: Promise<void>;
    activeOperations: number;
    compactionHolders?: Map<NonNullable<PiCallOptions['retainCompactedSession']>, PiCompactedRuntime>;
    lastUsedAt: number;
    retired: boolean;
    disposed: boolean;
    disposalPromise?: Promise<void>;
  }

  interface PiCompactedRuntime {
    current: PiSessionRuntime;
    model: AgentSession['model'];
    thinkingLevel: AgentSession['thinkingLevel'];
  }

  interface PiSessionCreation {
    promise: Promise<PiSessionRecord>;
    abortController: AbortController;
    waiters: number;
    settled: boolean;
    record?: PiSessionRecord;
    handoffLeaseHeld: boolean;
  }

  interface PiResourceLoaderResolution {
    resourceLoader: DefaultResourceLoader;
    explicitExtensionPaths: readonly string[];
  }

  type PiAgentToolInfo = ReturnType<AgentSession['getAllTools']>[number];

  interface PiToolProvenance {
    readonly source: string;
    readonly sourcePath: string;
  }

  const sessions = new Map<string, PiSessionRecord>();
  const sessionCreations = new Map<string, PiSessionCreation>();
  let activeCalls = 0;
  const ABORT_CLEANUP_TIMEOUT_MS = 30_000;
  const log = createLogger('pi');

  async function awaitAbortCleanup(cleanup: Promise<void>): Promise<void> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        cleanup,
        new Promise<void>((resolve) => {
          timeoutId = setTimeout(() => {
            log.debug('Pi session abort cleanup timed out', {
              timeoutMs: ABORT_CLEANUP_TIMEOUT_MS,
            });
            resolve();
          }, ABORT_CLEANUP_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }

  function isCredential(value: unknown): value is Credential {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const type = (value as Record<string, unknown>).type;
    return type === 'api_key' || type === 'oauth';
  }

  async function loadPiCredentials(authPath: string): Promise<InMemoryCredentialStore> {
    const credentials = new InMemoryCredentialStore();
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(authPath, 'utf8')) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return credentials;
      }
      throw new Error(`Failed to read Pi credentials from ${authPath}`, { cause: error });
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Pi credentials at ${authPath} must be a JSON object`);
    }
    for (const [providerId, credential] of Object.entries(parsed)) {
      if (!isCredential(credential)) {
        throw new Error(`Pi credential for provider "${providerId}" is invalid`);
      }
      await credentials.modify(providerId, async () => structuredClone(credential));
    }
    return credentials;
  }

  async function createModelRuntime(agentDir: string): Promise<ModelRuntime> {
    const runtime = await ModelRuntime.create({
      credentials: await loadPiCredentials(path.join(agentDir, 'auth.json')),
      // Read the user's provider/model declarations, but keep refreshed catalogs
      // in memory so a TAKT call never writes Pi's models-store.json.
      modelsPath: path.join(agentDir, 'models.json'),
      modelsStore: new InMemoryModelsStore(),
      // Resolve the SDK's default model from the local credential store/env without
      // fetching remote catalogs. Keep refreshed credentials and catalogs process-local.
      allowModelNetwork: false,
      refreshOnCreate: true,
    });
    const streamSimple = runtime.streamSimple.bind(runtime);
    runtime.streamSimple = (model, context, options) => {
      const dispatch = currentPiSessionDispatch();
      if (dispatch === undefined || model.api === 'openai-codex-responses') {
        return streamSimple(model, context, options);
      }
      const googleGenerate = model.api === 'google-generative-ai' || model.api === 'google-vertex';
      if (model.api === 'bedrock-converse-stream' || (googleGenerate && legacyGoogleTransport)) {
        return streamSimple(model, context, options);
      }
      if (!googleGenerate && !PI_CUSTOM_FETCH_APIS.has(model.api)) {
        // For SDK transports without this hook, retain the initial dispatch notification.
        dispatch.validate();
        dispatch.markDispatched();
        return streamSimple(model, context, options);
      }
      return streamSimple(model, context, {
        ...options,
        fetch: wrapPiDispatchFetch(options?.fetch ?? globalThis.fetch),
      });
    };
    return runtime;
  }

  function splitModelReference(modelReference: string): {
    provider?: string;
    modelId: string;
  } {
    const trimmed = modelReference.trim();
    const slashIndex = trimmed.indexOf('/');

    return {
      provider: slashIndex > 0 ? trimmed.slice(0, slashIndex) : undefined,
      modelId: slashIndex > 0 ? trimmed.slice(slashIndex + 1) : trimmed,
    };
  }

  function validatePiThinkingConfiguration(thinkingLevelOption: string | undefined): void {
    resolvePiThinkingLevel(thinkingLevelOption);
  }

  function resolvePiModel(
    modelReference: string | undefined,
    runtime: ModelRuntime,
  ): { model?: Model<Api> } {
    if (!modelReference?.trim()) {
      return {};
    }

    const parsed = splitModelReference(modelReference);
    if (parsed.provider) {
      const model = runtime.getModel(parsed.provider, parsed.modelId);
      if (model) {
        return { model };
      }
      throw new Error(
        `Pi model "${modelReference}" was not found. Use provider/model format or configure the model in Pi.`,
      );
    }

    const matches = runtime.getModels().filter((model) => model.id === parsed.modelId);
    if (matches.length === 1) {
      return { model: matches[0] };
    }

    throw new Error(
      `Pi model "${modelReference}" was not found. Use provider/model format or configure the model in Pi.`,
    );
  }

  function assertSafeExtensionSources(sources: readonly string[]): void {
    for (const source of sources) {
      const trimmedSource = source.trim();
      if (trimmedSource.startsWith('npm:') && !getSafeNpmPackageName(trimmedSource)) {
        throw new Error('Pi npm extension sources must use a valid package name');
      }
      const candidate = trimmedSource.startsWith('git:') && !trimmedSource.startsWith('git://')
        ? trimmedSource.slice('git:'.length)
        : trimmedSource;
      const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#\s]*)/u.exec(candidate)?.[1];
      if (authority?.includes('@')) {
        throw new Error(
          'Pi extension URLs must not embed credentials; use SSH or a Git credential helper',
        );
      }
      try {
        const url = new URL(candidate);
        if (url.username || url.password) {
          throw new Error(
            'Pi extension URLs must not embed credentials; use SSH or a Git credential helper',
          );
        }
        for (const key of url.searchParams.keys()) {
          if (/api[_-]?key|token|password|secret|credential/iu.test(key)) {
            throw new Error(
              'Pi extension URLs must not embed credentials; use SSH or a Git credential helper',
            );
          }
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Pi extension URLs')) {
          throw error;
        }
        // Local paths, npm package specs, and SCP-style Git sources are not URLs.
      }
    }
  }

  /** Normalizes SDK ownership metadata into a comparable source/path identity. */
  function getPiToolProvenance(
    cwd: string,
    sourceInfo: { source: string; path: string },
  ): PiToolProvenance {
    return {
      source: sourceInfo.source,
      sourcePath: sourceInfo.source === 'builtin' && sourceInfo.path.startsWith('builtin:')
        ? sourceInfo.path
        : extensionPathKey(cwd, sourceInfo.path),
    };
  }

  function hasMatchingPiToolProvenance(
    left: PiToolProvenance,
    right: PiToolProvenance,
  ): boolean {
    return left.source === right.source && left.sourcePath === right.sourcePath;
  }

  type PiResolvedTool = PiToolProvenance & { readonly name: string };

  /** Copies the live registry's mutable source metadata for integrity validation. */
  function readPiTools(session: AgentSession, options: PiCallOptions): PiResolvedTool[] {
    return session.getAllTools().map((tool) => ({
      name: tool.name,
      ...getPiToolProvenance(options.cwd, tool.sourceInfo),
    }));
  }

  /** Checks registry identity in every mode without changing grants or active selection. */
  function validatePiToolProvenance(
    allTools: readonly PiResolvedTool[],
    explicitExtensionPaths: readonly string[],
    registeredProvenance: ReadonlyMap<string, PiToolProvenance>,
  ): void {
    for (const tool of allTools) {
      const original = registeredProvenance.get(tool.name);
      if (original !== undefined
        ? !hasMatchingPiToolProvenance(original, tool)
        : tool.source === 'builtin' || explicitExtensionPaths.includes(tool.sourcePath)) {
        throw new PiToolPolicyError('Pi explicit extension provenance could not be verified');
      }
    }
    for (const [name, original] of registeredProvenance) {
      if (explicitExtensionPaths.includes(original.sourcePath)
        && allTools.filter((tool) => tool.name === name).length !== 1) {
        throw new PiToolPolicyError('Pi explicit extension provenance could not be verified');
      }
    }
  }

  /** Validates registry identity before selecting tools allowed by the current call. */
  function applyPiTools(
    session: AgentSession,
    options: PiCallOptions,
    explicitExtensionPaths: readonly string[],
    registeredProvenance: ReadonlyMap<string, PiToolProvenance>,
  ): void {
    const registeredTools = readPiTools(session, options);
    validatePiToolProvenance(registeredTools, explicitExtensionPaths, registeredProvenance);
    const allowedTools = options.allowedTools === undefined && options.internalAgentIsolation === 'strict-readonly'
      ? [...PI_INSPECTION_TOOLS]
      : options.allowedTools;
    const activeTools = resolvePiActiveTools(
      options.permissionMode,
      allowedTools,
      registeredTools,
      explicitExtensionPaths,
    );
    session.setActiveToolsByName(options.internalAgentIsolation === 'strict-readonly'
      ? activeTools.filter((tool) => PI_INSPECTION_TOOLS.some((allowed) => allowed === tool))
      : activeTools);
  }

  /**
   * Enforces tool policy across SDK updates and cached calls using captured owners.
   * Validation failure revokes tools, aborts the session, and remains latched even
   * when an extension hook catches the exception.
   */
  function installPiToolRefreshPolicy(
    session: AgentSession,
    extensionsResult: LoadExtensionsResult,
    initialOptions: PiCallOptions,
    explicitExtensionPaths: readonly string[],
    policyState: PiToolPolicyState,
    executionGuard: PiExecutionGuard,
  ): { setOptions: (options: PiCallOptions) => void; assertHealthy: () => void } {
    let currentOptions = initialOptions;
    const extensionRuntime = extensionsResult.runtime;
    const owners = extensionsResult.extensions.map((extension) => ({
      tools: extension.tools,
      ...getPiToolProvenance(initialOptions.cwd, extension.sourceInfo),
    }));
    // Copy primitive provenance before binding extension lifecycle callbacks. SDK
    // getAllTools() exposes mutable sourceInfo objects; never retain those objects.
    const registeredProvenance = new Map(session.getAllTools().map((tool) => [tool.name, {
      ...getPiToolProvenance(initialOptions.cwd, tool.sourceInfo),
    }]));
    const refreshTools = extensionRuntime.refreshTools;
    const setActiveTools = extensionRuntime.setActiveTools;
    /** Latches integrity failures and optionally preserves the SDK's active selection. */
    const enforce = (update?: () => void, preserveSelection = false) => {
      try {
        if (policyState.failure) throw policyState.failure;
        for (const owner of owners) {
          for (const [name, tool] of owner.tools) {
            const toolProvenance = getPiToolProvenance(initialOptions.cwd, tool.sourceInfo);
            if (!hasMatchingPiToolProvenance(toolProvenance, owner)) {
              throw new PiToolPolicyError('Pi explicit extension provenance could not be verified');
            }
            const original = registeredProvenance.get(name);
            if (original && !hasMatchingPiToolProvenance(original, owner)) {
              throw new PiToolPolicyError('Pi explicit extension provenance could not be verified');
            }
            if (!original) {
              registeredProvenance.set(name, { source: owner.source, sourcePath: owner.sourcePath });
            }
          }
        }
        update?.();
        if (preserveSelection) {
          validatePiToolProvenance(readPiTools(session, currentOptions), explicitExtensionPaths, registeredProvenance);
        } else {
          applyPiTools(session, currentOptions, explicitExtensionPaths, registeredProvenance);
        }
      } catch (error) {
        policyState.failure = error;
        // SDK hook dispatch may swallow exceptions. Revoke tools synchronously,
        // request cancellation, and retain the failure for the next call too.
        session.setActiveToolsByName([]);
        void session.abort().catch(() => undefined);
        throw error;
      }
    };
    extensionRuntime.refreshTools = () => {
      enforce(refreshTools);
    };
    extensionRuntime.setActiveTools = (toolNames) => {
      if (currentOptions.internalAgentIsolation === 'strict-readonly'
        || currentOptions.permissionMode === 'readonly'
        || currentOptions.permissionMode === 'edit'
        || currentOptions.allowedTools !== undefined) {
        enforce();
      } else {
        enforce(undefined, true);
        setActiveTools(toolNames);
      }
    };
    executionGuard.check = (toolName) => {
      if (currentOptions.internalAgentIsolation !== 'strict-readonly'
        && currentOptions.permissionMode === 'full' && currentOptions.allowedTools === undefined) {
        enforce(undefined, true);
        return true;
      }
      enforce();
      return session.getActiveToolNames().includes(toolName);
    };

    return {
      setOptions: (options) => {
        currentOptions = options;
        enforce();
      },
      assertHealthy: () => {
        if (policyState.failure) throw policyState.failure;
      },
    };
  }

  /** Extracts enabled paths of one Pi resource kind from a resolved package. */
  function enabledResourcePaths(paths: ResolvedPaths, key: 'extensions' | 'skills' | 'prompts' | 'themes'): string[] {
    return paths[key]
      .filter((resource) => resource.enabled)
      .map((resource) => resource.path);
  }

  /** Counts all supported resource kinds, including packages with no extension module. */
  function countEnabledResolvedResources(paths: ResolvedPaths): number {
    return enabledResourcePaths(paths, 'extensions').length
      + enabledResourcePaths(paths, 'skills').length
      + enabledResourcePaths(paths, 'prompts').length
      + enabledResourcePaths(paths, 'themes').length;
  }

  function mergeResolvedPaths(base: ResolvedPaths, additions: ResolvedPaths): ResolvedPaths {
    return {
      extensions: [...base.extensions, ...additions.extensions],
      skills: [...base.skills, ...additions.skills],
      prompts: [...base.prompts, ...additions.prompts],
      themes: [...base.themes, ...additions.themes],
    };
  }

  function isNpmExtensionSource(source: string): boolean {
    return source.trim().startsWith('npm:');
  }

  function getSafeNpmPackageName(source: string): string | undefined {
    const trimmed = source.trim();
    if (!trimmed.startsWith('npm:')) {
      return undefined;
    }
    const spec = trimmed.slice('npm:'.length);
    const versionDelimiter = spec.startsWith('@')
      ? spec.indexOf('@', spec.indexOf('/') + 1)
      : spec.indexOf('@');
    const packageName = versionDelimiter >= 0 ? spec.slice(0, versionDelimiter) : spec;
    const unscopedName = /^[a-z0-9][a-z0-9._~-]*$/u;
    const scopedName = /^@[a-z0-9][a-z0-9._~-]*\/[a-z0-9._~-]+$/u;
    if (scopedName.test(packageName)) {
      const member = packageName.slice(packageName.indexOf('/') + 1);
      if (member === '.' || member === '..') {
        return undefined;
      }
    }
    return unscopedName.test(packageName) || scopedName.test(packageName)
      ? packageName
      : undefined;
  }

  function isVersionQualifiedNpmExtensionSource(source: string): boolean {
    const spec = source.trim().slice('npm:'.length);
    return spec.startsWith('@') ? spec.indexOf('@', 1) >= 0 : spec.includes('@');
  }

  interface InstalledPackageLookup {
    getInstalledPath(source: string): string | undefined;
  }

  type ExtensionSourceScope = 'project' | 'user' | 'temporary';

  interface ExtensionCandidateFailure {
    scope: ExtensionSourceScope;
    reason: string;
  }

  type ExtensionLoadError = LoadExtensionsResult['errors'][number];

  interface ResolvedExtensionCandidate {
    scope: ExtensionSourceScope;
    paths: ResolvedPaths;
  }

  interface ExtensionSourceSearch {
    source: string;
    scopes: readonly ExtensionSourceScope[];
    nextScopeIndex: number;
    failures: ExtensionCandidateFailure[];
  }

  interface ExtensionSourceResolution extends ExtensionSourceSearch {
    candidate: ResolvedExtensionCandidate;
  }

  type ExtensionPackageManager = Pick<
    DefaultPackageManager,
    'getInstalledPath' | 'resolveExtensionSources'
  >;

  function createProjectInstalledPackageLookup(
    cwd: string,
    agentDir: string,
  ): InstalledPackageLookup {
    // This manager exists only to pass the SDK's project-storage trust guard for
    // a read-only existence lookup. Its settings are in-memory, it is never given
    // to the resource loader, and no mutating or resolving methods escape.
    const lookupSettingsManager = SettingsManager.inMemory({}, { projectTrusted: true });
    const lookupPackageManager = new DefaultPackageManager({
      cwd,
      agentDir,
      settingsManager: lookupSettingsManager,
    });
    const projectPackageRoot = path.resolve(cwd, '.pi', 'npm', 'node_modules');
    return {
      getInstalledPath: (source) => {
        const installedPath = lookupPackageManager.getInstalledPath(source, 'project');
        if (!installedPath) {
          return undefined;
        }
        let canonicalProjectPackageRoot: string;
        let canonicalInstalledPath: string;
        try {
          canonicalProjectPackageRoot = realpathSync(projectPackageRoot);
          canonicalInstalledPath = realpathSync(installedPath);
        } catch (error) {
          throw new Error(
            `Project package path could not be verified: ${getErrorMessage(error)}`,
            { cause: error },
          );
        }
        const relativePath = path.relative(canonicalProjectPackageRoot, canonicalInstalledPath);
        if (relativePath === '' || relativePath === '..' || relativePath.startsWith(`..${path.sep}`)
          || path.isAbsolute(relativePath)) {
          throw new Error('Project package path is outside project package storage');
        }
        return canonicalInstalledPath;
      },
    };
  }

  function extensionSourceDiagnosticLabel(source: string): string {
    if (isNpmExtensionSource(source)) {
      const packageName = getSafeNpmPackageName(source);
      return packageName === undefined ? 'npm source' : `npm:${packageName}`;
    }
    const trimmed = source.trim();
    if (trimmed.startsWith('git:')) {
      return 'git source';
    }
    return 'local source';
  }

  function extensionCandidateFailureReason(error: unknown): string {
    const reason = safeExternalErrorMessage(error).trim();
    return reason || 'unknown resolution failure';
  }

  function recordExtensionCandidateFailure(
    source: string,
    failures: ExtensionCandidateFailure[],
    scope: ExtensionSourceScope,
    reason: string,
  ): void {
    failures.push({ scope, reason });
    log.debug('Pi extension candidate failed', {
      source: extensionSourceDiagnosticLabel(source),
      scope,
      reason,
    });
  }

  function formatExtensionSourceResolutionFailure(
    source: string,
    failures: readonly ExtensionCandidateFailure[],
  ): Error {
    const details = failures.length === 0
      ? ''
      : ` (${failures.map(({ scope, reason }) => `${scope}: ${reason}`).join('; ')})`;
    return new Error(
      `Pi extension source could not be resolved for ${extensionSourceDiagnosticLabel(source)}${details}`,
    );
  }

  function extensionSourceScopes(source: string): readonly ExtensionSourceScope[] {
    return isNpmExtensionSource(source) && !isVersionQualifiedNpmExtensionSource(source)
      ? ['project', 'user', 'temporary']
      : ['temporary'];
  }

  function createExtensionSourceSearch(source: string): ExtensionSourceSearch {
    return {
      source,
      scopes: extensionSourceScopes(source),
      nextScopeIndex: 0,
      failures: [],
    };
  }

  /**
   * Resolves how the TAKT runtime prompt reaches the Pi SDK.
   *
   * Pi builds its own system prompt from a preamble, tool guidance, documentation pointers, and the
   * skill catalog. Passing `systemPrompt` replaces that built-in prompt; appending keeps it and adds
   * the TAKT prompt after it. The CLI-harness providers (Codex, Cursor, Copilot, Kiro) leave their own
   * instructions intact and add the TAKT prompt to the user turn, so keeping the Pi prompt is the
   * consistent behavior and the default here.
   *
   * The append path uses `appendSystemPromptOverride` rather than `appendSystemPrompt`, because an
   * explicit `appendSystemPrompt` replaces the loader's sources and would suppress a discovered
   * `APPEND_SYSTEM.md`. The override receives those discovered sources and returns them with the TAKT
   * prompt appended.
   */
  function resolveSystemPromptOptions(
    systemPrompt: string | undefined,
    mode: PiProviderOptions['systemPromptMode'],
  ): {
    systemPrompt?: string;
    appendSystemPromptOverride?: (base: string[]) => string[];
  } {
    if (systemPrompt === undefined) {
      return {};
    }
    return mode === 'replace'
      ? { systemPrompt }
      : { appendSystemPromptOverride: (base: string[]) => [...base, systemPrompt] };
  }

  /** Builds the isolated SDK loader and installs the per-tool execution guard. */
  function createPiResourceLoader(
    cwd: string,
    agentDir: string,
    options: PiCallOptions,
    settingsManager: SettingsManager,
    resolvedResources: ResolvedPaths,
    executionGuard: PiExecutionGuard,
  ): DefaultResourceLoader {
    const providerOptions = options.providerOptions;
    return new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      extensionFactories: [
        { name: PI_CODEMODE_TOOL_NAME, factory: createCodemodeExtension({ models: false }) },
        (pi) => {
          pi.on('tool_call', (event) => (
            executionGuard.check(event.toolName)
              ? undefined
              : { block: true, reason: 'Tool is not allowed by the TAKT Pi tool policy' }
          ));
        },
      ],
      additionalExtensionPaths: enabledResourcePaths(resolvedResources, 'extensions'),
      additionalSkillPaths: enabledResourcePaths(resolvedResources, 'skills'),
      additionalPromptTemplatePaths: enabledResourcePaths(resolvedResources, 'prompts'),
      additionalThemePaths: enabledResourcePaths(resolvedResources, 'themes'),
      noExtensions: providerOptions?.noExtensions,
      noSkills: providerOptions?.noSkills,
      noPromptTemplates: providerOptions?.noPromptTemplates,
      noThemes: providerOptions?.noThemes,
      noContextFiles: providerOptions?.noContextFiles,
      ...(options.internalAgentIsolation === 'strict-readonly' ? {
        // Copy definitions before SDK registration so an extension cannot replace
        // a builtin or reintroduce tools through its original registration closure.
        extensionsOverride: (base: LoadExtensionsResult): LoadExtensionsResult => ({
          ...base,
          extensions: base.extensions.map((extension) => ({ ...extension, tools: new Map() })),
        }),
      } : {}),
      ...resolveSystemPromptOptions(options.systemPrompt, providerOptions?.systemPromptMode),
    });
  }

  function throwPiSessionAborted(): never {
    throw new Error('Pi session aborted');
  }

  function assertPiSessionNotAborted(abortSignal: AbortSignal | undefined): void {
    if (isAbortRequested(abortSignal)) {
      throwPiSessionAborted();
    }
  }

  function candidateSourceForScope(
    packageManager: ExtensionPackageManager,
    projectLookup: InstalledPackageLookup,
    source: string,
    scope: ExtensionSourceScope,
  ): string | undefined {
    switch (scope) {
      case 'project':
        return projectLookup.getInstalledPath(source);
      case 'user':
        return packageManager.getInstalledPath(source, 'user');
      case 'temporary':
        return source;
    }
  }

  async function resolveNextExtensionCandidate(
    packageManager: ExtensionPackageManager,
    projectLookup: InstalledPackageLookup,
    search: ExtensionSourceSearch,
    abortSignal: AbortSignal | undefined,
  ): Promise<ResolvedExtensionCandidate> {
    while (search.nextScopeIndex < search.scopes.length) {
      const scope = search.scopes[search.nextScopeIndex];
      if (scope === undefined) {
        break;
      }
      search.nextScopeIndex += 1;
      try {
        const candidateSource = candidateSourceForScope(
          packageManager,
          projectLookup,
          search.source,
          scope,
        );
        assertPiSessionNotAborted(abortSignal);
        if (candidateSource === undefined) {
          continue;
        }
        const paths = await packageManager.resolveExtensionSources(
          [candidateSource],
          { temporary: true },
        );
        assertPiSessionNotAborted(abortSignal);
        if (paths.installFailures && paths.installFailures.length > 0) {
          const reason = paths.installFailures
            .map(({ message }) => extensionCandidateFailureReason(message))
            .join('; ');
          recordExtensionCandidateFailure(search.source, search.failures, scope, reason);
          continue;
        }
        if (countEnabledResolvedResources(paths) === 0) {
          recordExtensionCandidateFailure(
            search.source,
            search.failures,
            scope,
            'no enabled resources',
          );
          continue;
        }
        return { scope, paths };
      } catch (error) {
        if (isAbortRequested(abortSignal)) {
          throwPiSessionAborted();
        }
        recordExtensionCandidateFailure(
          search.source,
          search.failures,
          scope,
          extensionCandidateFailureReason(error),
        );
      }
    }

    throw formatExtensionSourceResolutionFailure(search.source, search.failures);
  }

  function mergeExtensionSourcePaths(
    resolutions: readonly ExtensionSourceResolution[],
  ): ResolvedPaths {
    return resolutions.reduce<ResolvedPaths>(
      (resolved, resolution) => mergeResolvedPaths(resolved, resolution.candidate.paths),
      { extensions: [], skills: [], prompts: [], themes: [] },
    );
  }

  function extensionPathKey(cwd: string, extensionPath: string): string {
    return path.resolve(cwd, extensionPath);
  }

  /** Filters loader errors whose module did not also load successfully. */
  function actualExtensionLoadErrors(
    cwd: string,
    extensionsResult: LoadExtensionsResult,
  ): ExtensionLoadError[] {
    const loadedExtensionPaths = new Set(
      extensionsResult.extensions.map((extension) => extensionPathKey(cwd, extension.path)),
    );
    return extensionsResult.errors.filter((error) => (
      !loadedExtensionPaths.has(extensionPathKey(cwd, error.path))
    ));
  }

  /** Returns normalized loader identities used to match an explicitly resolved module. */
  function explicitExtensionPathCandidates(
    cwd: string,
    extension: LoadExtensionsResult['extensions'][number],
  ): Set<string> {
    return new Set([
      extension.path,
      extension.resolvedPath,
      extension.sourceInfo.path,
    ].map((extensionPath) => extensionPathKey(cwd, extensionPath)));
  }

  /**
   * Extracts trusted module paths without rejecting skill/prompt/theme-only packages.
   * Candidate resolution already rejects packages with no enabled resources.
   */
  function explicitExtensionPathsForResolutions(
    cwd: string,
    resolutions: readonly ExtensionSourceResolution[],
  ): string[] {
    const paths = resolutions.flatMap((resolution) => {
      const extensionPaths = enabledResourcePaths(resolution.candidate.paths, 'extensions');
      return extensionPaths.map((extensionPath) => extensionPathKey(cwd, extensionPath));
    });
    return [...new Set(paths)];
  }

  /** Requires each explicit module path to identify exactly one consistent loaded extension. */
  function assertLoadedExplicitExtensions(
    cwd: string,
    explicitExtensionPaths: readonly string[],
    extensionsResult: LoadExtensionsResult,
  ): void {
    const explicitPaths = new Set(explicitExtensionPaths);
    for (const explicitPath of explicitPaths) {
      const matches = extensionsResult.extensions.filter((extension) => (
        explicitExtensionPathCandidates(cwd, extension).has(explicitPath)
      ));
      if (matches.length !== 1) {
        throw new PiToolPolicyError('Pi explicit extension provenance could not be verified');
      }
      const extension = matches[0];
      if (extension === undefined) {
        throw new PiToolPolicyError('Pi explicit extension provenance could not be verified');
      }
      const extensionPath = extensionPathKey(cwd, extension.path);
      const resolvedPath = extensionPathKey(cwd, extension.resolvedPath);
      const sourceInfoPath = extensionPathKey(cwd, extension.sourceInfo.path);
      if (sourceInfoPath !== extensionPath && sourceInfoPath !== resolvedPath) {
        throw new PiToolPolicyError('Pi explicit extension provenance could not be verified');
      }
    }
  }

  /** Checks that explicit tool definitions and the SDK registry agree on ownership. */
  function assertExplicitExtensionTools(
    cwd: string,
    explicitExtensionPaths: readonly string[],
    extensionsResult: LoadExtensionsResult,
    allTools: readonly PiAgentToolInfo[],
  ): void {
    const explicitPaths = new Set(explicitExtensionPaths);
    if (explicitPaths.size === 0) {
      return;
    }

    const explicitToolNames = new Set<string>();
    for (const extension of extensionsResult.extensions) {
      if (![...explicitExtensionPathCandidates(cwd, extension)].some((candidate) => explicitPaths.has(candidate))) {
        continue;
      }
      for (const [toolName, tool] of extension.tools) {
        explicitToolNames.add(toolName);
        const toolProvenance = getPiToolProvenance(cwd, tool.sourceInfo);
        if (!explicitPaths.has(toolProvenance.sourcePath)) {
          throw new PiToolPolicyError('Pi explicit extension provenance could not be verified');
        }
        const registeredTools = allTools.filter((candidate) => candidate.name === toolName);
        if (registeredTools.length !== 1) {
          throw new PiToolPolicyError('Pi explicit extension provenance could not be verified');
        }
        const registeredTool = registeredTools[0];
        if (registeredTool === undefined
          || !hasMatchingPiToolProvenance(
            toolProvenance,
            getPiToolProvenance(cwd, registeredTool.sourceInfo),
          )) {
          throw new PiToolPolicyError('Pi explicit extension provenance could not be verified');
        }
      }
    }

    for (const tool of allTools) {
      if (!explicitPaths.has(extensionPathKey(cwd, tool.sourceInfo.path))) {
        continue;
      }
      if (!explicitToolNames.has(tool.name)) {
        throw new PiToolPolicyError('Pi explicit extension provenance could not be verified');
      }
    }
  }

  /** Releases extension runtime resources when no session will own the rejected loader. */
  function invalidateRejectedResourceLoader(resourceLoader: DefaultResourceLoader): void {
    resourceLoader.getExtensions().runtime.invalidate('Pi extension candidate was rejected');
  }

  /** Resolves and loads explicit Pi resources, rejecting load errors and ambiguous provenance. */
  async function resolvePiResourceLoader(
    cwd: string,
    agentDir: string,
    options: PiCallOptions,
    settingsManager: SettingsManager,
    executionGuard: PiExecutionGuard,
  ): Promise<PiResourceLoaderResolution> {
    assertPiSessionNotAborted(options.abortSignal);
    const sources = (options.providerOptions?.extensions ?? []).map((source) => source.trim());
    if (sources.length > 0) {
      assertSafeExtensionSources(sources);
    }

    const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
    const projectLookup = createProjectInstalledPackageLookup(cwd, agentDir);
    const resolutions: ExtensionSourceResolution[] = [];
    for (const search of sources.map(createExtensionSourceSearch)) {
      const candidate = await resolveNextExtensionCandidate(
        packageManager,
        projectLookup,
        search,
        options.abortSignal,
      );
      resolutions.push({ ...search, candidate });
    }

    assertPiSessionNotAborted(options.abortSignal);
    const resolved = mergeExtensionSourcePaths(resolutions);
    const explicitExtensionPaths = explicitExtensionPathsForResolutions(cwd, resolutions);
    const resourceLoader = createPiResourceLoader(cwd, agentDir, options, settingsManager, resolved, executionGuard);
    try {
      assertPiSessionNotAborted(options.abortSignal);
      try {
        await resourceLoader.reload();
      } catch (error) {
        if (isAbortRequested(options.abortSignal)) {
          throwPiSessionAborted();
        }
        throw new Error(
          `Pi extension resource loading failed: ${safeExternalErrorMessage(error)}`,
          { cause: error },
        );
      }
      if (isAbortRequested(options.abortSignal)) {
        throwPiSessionAborted();
      }

      const extensionsResult = resourceLoader.getExtensions();
      const loadErrors = actualExtensionLoadErrors(cwd, extensionsResult);
      if (loadErrors.length > 0) {
        throw new Error(`Pi extension loading failed: ${formatExtensionLoadErrors(loadErrors)}`);
      }
      assertLoadedExplicitExtensions(cwd, explicitExtensionPaths, extensionsResult);
      return { resourceLoader, explicitExtensionPaths };
    } catch (error) {
      invalidateRejectedResourceLoader(resourceLoader);
      if (isAbortRequested(options.abortSignal)) {
        throwPiSessionAborted();
      }
      throw error;
    }
  }

  function inferImageMimeType(filePath: string): string {
    switch (path.extname(filePath).toLowerCase()) {
      case '.jpg':
      case '.jpeg':
        return 'image/jpeg';
      case '.gif':
        return 'image/gif';
      case '.webp':
        return 'image/webp';
      case '.png':
      default:
        return 'image/png';
    }
  }

  async function buildPiImages(
    attachments: readonly ProviderImageAttachment[] | undefined,
  ): Promise<ImageContent[]> {
    if (!attachments || attachments.length === 0) {
      return [];
    }

    validateProviderImageAttachments(attachments);
    return Promise.all(attachments.map(async (attachment) => {
      let data: Buffer;
      try {
        data = await readFile(attachment.path);
      } catch (error) {
        throw new Error(`Failed to read image attachment at ${attachment.path}`, { cause: error });
      }
      return {
        type: 'image' as const,
        data: data.toString('base64'),
        mimeType: inferImageMimeType(attachment.path),
      };
    }));
  }

  function extractTextContent(content: unknown): string {
    if (typeof content === 'string') {
      return content;
    }
    if (!Array.isArray(content)) {
      return '';
    }
    return content
      .filter((part): part is { type: 'text'; text: string } => (
        part !== null
        && typeof part === 'object'
        && !Array.isArray(part)
        && (part as Record<string, unknown>).type === 'text'
        && typeof (part as Record<string, unknown>).text === 'string'
      ))
      .map((part) => part.text)
      .join('');
  }

  function extractAssistantText(message: unknown): string {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return '';
    }
    const record = message as Record<string, unknown>;
    return record.role === 'assistant' ? extractTextContent(record.content) : '';
  }

  function extractToolResultText(result: unknown): string {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      return typeof result === 'string' ? result : '';
    }
    return extractTextContent((result as Record<string, unknown>).content);
  }

  function hasAppliedPiEdit(
    event: Extract<AgentSessionEvent, { type: 'tool_execution_end' }>,
    session: AgentSession,
  ): boolean {
    if (event.isError || event.toolName !== 'edit') return false;
    const result: unknown = event.result;
    if (result === null || typeof result !== 'object' || !('details' in result)) return false;
    const { details } = result;
    // The native edit tool provides both details only after writing changed content.
    return details !== null && typeof details === 'object'
      && 'diff' in details && typeof details.diff === 'string' && details.diff.trim() !== ''
      && 'patch' in details && typeof details.patch === 'string' && details.patch.trim() !== ''
      && session.getAllTools().some(({ name, sourceInfo }) =>
        name === 'edit' && sourceInfo.source === 'builtin' && sourceInfo.path === 'builtin:edit',
      );
  }

  function emitResult(
    onStream: StreamCallback | undefined,
    content: string,
    success: boolean,
    sessionId: string | undefined,
    failureCategory?: ReturnType<typeof createProviderErrorFailure>['category'],
    error?: string,
  ): void {
    onStream?.({
      type: 'result',
      data: {
        result: content,
        success,
        sessionId: sessionId ?? 'unknown',
        error: success ? undefined : error ?? content,
        ...(failureCategory !== undefined ? { failureCategory } : {}),
      },
    });
  }

  function createFailureResponse(
    agentType: string,
    error: unknown,
    options: PiCallOptions,
    sessionId: string | undefined,
  ): AgentResponse {
    const aborted = options.abortSignal?.aborted === true
      || (error instanceof Error && error.message === 'Pi session aborted');
    const detail = aborted
      ? classifyAbortSignalReason(options.abortSignal?.reason ?? error)
      : createProviderErrorFailure(sanitizeSensitiveText(getErrorMessage(error)));
    const content = formatAgentFailure(detail);
    emitResult(options.onStream, content, false, sessionId, detail.category, content);
    return {
      persona: agentType,
      status: 'error',
      content,
      error: content,
      failureCategory: detail.category,
      timestamp: new Date(),
      sessionId,
    };
  }

  function normalizeSessionCwd(cwd: string): string {
    const resolved = path.resolve(cwd);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  function sessionCacheKey(sessionId: string, cwd: string): string {
    return `${normalizeSessionCwd(cwd)}\u0000${sessionId}`;
  }

  function stableEnvironment(
    environment: Readonly<Record<string, string>> | undefined,
  ): Array<[string, string]> | undefined {
    return environment === undefined
      ? undefined
      : Object.entries(environment).sort(([left], [right]) => left.localeCompare(right));
  }

  function stableJsonValue(value: unknown): unknown {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map(stableJsonValue);
    }
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stableJsonValue(entry)]),
    );
  }

  function buildSessionConfigurationFingerprint(options: PiCallOptions, agentDir: string): string {
    const providerOptionEntries = options.providerOptions === undefined
      ? []
      : Object.entries(options.providerOptions)
        .filter(([key]) => key !== 'thinkingLevel');
    const fingerprintProviderOptions = providerOptionEntries.length === 0
      ? undefined
      : Object.fromEntries(providerOptionEntries);

    return JSON.stringify({
      agentDir: normalizeSessionCwd(agentDir),
      systemPrompt: options.systemPrompt,
      internalAgentIsolation: options.internalAgentIsolation,
      providerOptions: stableJsonValue(fingerprintProviderOptions),
      childProcessEnv: stableEnvironment(options.childProcessEnv),
      executionEnvironment: executionEnvironmentIdentity(),
    });
  }

  function formatExtensionLoadErrors(
    errors: ReadonlyArray<{ path: string; error: string }>,
  ): string {
    return errors
      .map((error) => `extension: ${safeExternalErrorMessage(error.error)}`)
      .join('; ');
  }

  function formatExtensionRuntimeError(error: ExtensionError): string {
    return `extension (${error.event}): ${safeExternalErrorMessage(error.error)}`;
  }

  function registerPendingExtensionProviders(
    runtime: ModelRuntime,
    extensionsResult: LoadExtensionsResult,
  ): void {
    const errors: Array<{ path: string; error: string }> = [];
    const pendingProviders = extensionsResult.runtime.pendingProviderRegistrations.splice(0);
    const pendingNativeProviders = extensionsResult.runtime.pendingNativeProviderRegistrations.splice(0);
    for (const registration of pendingProviders) {
      try {
        runtime.registerProvider(registration.name, registration.config);
      } catch (error) {
        errors.push({ path: registration.extensionPath, error: getErrorMessage(error) });
      }
    }
    for (const registration of pendingNativeProviders) {
      try {
        runtime.registerNativeProvider(registration.provider);
      } catch (error) {
        errors.push({ path: registration.extensionPath, error: getErrorMessage(error) });
      }
    }
    if (errors.length > 0) {
      throw new Error(
        `Pi extension provider registration failed: ${formatExtensionLoadErrors(errors)}`,
      );
    }
  }

  /** Applies a model override and resets a removed thinking-level override. */
  async function applyPiModel(
    record: PiSessionRuntime,
    modelReference: string | undefined,
    thinkingLevelOption: string | undefined,
  ): Promise<void> {
    const configuredThinkingLevel = resolvePiThinkingLevel(thinkingLevelOption);
    const resolved = resolvePiModel(modelReference, record.runtime);
    const currentModel = record.session.model;
    if (resolved.model !== undefined && (
      currentModel?.provider !== resolved.model.provider
      || currentModel?.id !== resolved.model.id
    )) {
      await record.session.setModel(resolved.model);
    }
    if (configuredThinkingLevel !== undefined) {
      record.session.setThinkingLevel(configuredThinkingLevel);
      record.thinkingLevelOverrideActive = true;
    } else if (record.thinkingLevelOverrideActive) {
      record.session.setThinkingLevel(PI_SDK_DEFAULT_THINKING_LEVEL);
      record.thinkingLevelOverrideActive = false;
    }
  }

  /** Runs extension shutdown and always disposes, including handler failures. */
  async function shutdownPiSession(session: AgentSession, extensionErrors: readonly string[] = []): Promise<void> {
    try {
      if (session.hasExtensionHandlers('session_shutdown')) {
        await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      }
      // The SDK reports handler failures through onError instead of rejecting
      // emit(). Check the notifications before acknowledging a safe cleanup.
      if (extensionErrors.length > 0) {
        throw new Error(`Pi extension shutdown failed: ${extensionErrors.join('; ')}`);
      }
    } finally {
      session.dispose();
    }
  }

  /** Shares the original shutdown promise so reconstruction sees cleanup failures. */
  function getPiRuntimeShutdown(runtime: PiSessionRuntime): Promise<void> {
    runtime.shutdownPromise ??= Promise.resolve()
      .then(() => shutdownPiSession(runtime.session, runtime.extensionErrors));
    return runtime.shutdownPromise;
  }

  /** Retires a cached record with idempotent, best-effort runtime disposal. */
  function disposePiSessionRecord(record: PiSessionRecord): Promise<void> {
    if (record.disposed) {
      return record.disposalPromise ?? Promise.resolve();
    }
    record.disposed = true;
    // Retirement is best-effort; replacement awaits the original rejecting
    // promise so a failed cleanup can never be mistaken for a safe barrier.
    record.disposalPromise = getPiRuntimeShutdown(record.current).catch(() => undefined);
    return record.disposalPromise;
  }

  function retireSessionRecord(record: PiSessionRecord): Promise<void> {
    if (record.retired) {
      return record.disposalPromise ?? Promise.resolve();
    }
    record.retired = true;
    for (const [key, value] of sessions) {
      if (value === record) {
        sessions.delete(key);
      }
    }
    if (record.activeOperations === 0) {
      return disposePiSessionRecord(record);
    }
    return Promise.resolve();
  }

  function cacheSessionRecord(record: PiSessionRecord, sessionIds: readonly string[]): void {
    for (const sessionId of new Set(sessionIds)) {
      const key = sessionCacheKey(sessionId, record.cwd);
      const previous = sessions.get(key);
      if (previous !== undefined && previous !== record) {
        void retireSessionRecord(previous);
      }
      sessions.set(key, record);
    }

    enforcePiSessionCacheLimit();
  }

  /** Creates a session with verified resources and policy hooks before extension startup. */
  async function createPiSessionRuntime(
    options: PiCallOptions,
    agentDir: string,
    configurationFingerprint: string,
    sessionManager: SessionManager,
    toolPolicyState: PiToolPolicyState,
  ): Promise<PiSessionRuntime> {
    if (isAbortRequested(options.abortSignal)) {
      throw new Error('Pi session aborted');
    }
    // Explicit provider options are trusted input. Project-local Pi resources are
    // not: keep implicit .pi discovery disabled while loading only explicitly
    // resolved extension paths through additionalExtensionPaths.
    const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
    const runtime = await createModelRuntime(agentDir);
    const executionGuard: PiExecutionGuard = {
      check: () => { throw new Error('Pi tool policy is not initialized'); },
    };
    if (isAbortRequested(options.abortSignal)) {
      throw new Error('Pi session aborted');
    }
    const resourceLoaderResolution = await resolvePiResourceLoader(
      options.cwd,
      agentDir,
      options,
      settingsManager,
      executionGuard,
    );
    const { resourceLoader, explicitExtensionPaths } = resourceLoaderResolution;
    let result: Awaited<ReturnType<typeof createAgentSession>>;
    try {
      if (isAbortRequested(options.abortSignal)) {
        throw new Error('Pi session aborted');
      }
      const extensionsResult = resourceLoader.getExtensions();
      // SDK conflicts do not select a fallback candidate, but they still make the final session unsafe.
      const loadErrors = extensionsResult.errors;
      if (loadErrors.length > 0) {
        throw new Error(`Pi extension loading failed: ${formatExtensionLoadErrors(loadErrors)}`);
      }
      registerPendingExtensionProviders(runtime, extensionsResult);
      const bashTool = createBashToolDefinition(options.cwd, {
        spawnHook: (context) => ({
          ...context,
          env: buildEnvWithNestedObservabilitySnapshot(context.env, options.childProcessEnv),
        }),
      }) as unknown as NonNullable<CreateAgentSessionOptions['customTools']>[number];
      result = await createAgentSession({
        cwd: options.cwd,
        agentDir,
        modelRuntime: runtime,
        resourceLoader,
        sessionManager,
        settingsManager,
        customTools: [bashTool],
      });
    } catch (error) {
      // No session owns the loader yet, so release event-bus subscriptions from
      // an extension factory when setup or session creation fails.
      invalidateRejectedResourceLoader(resourceLoader);
      throw error;
    }
    const extensionErrors: string[] = [];
    try {
      if (isAbortRequested(options.abortSignal)) {
        throw new Error('Pi session aborted');
      }
      if (result.extensionsResult.errors.length > 0) {
        throw new Error(
          `Pi extension loading failed: ${formatExtensionLoadErrors(result.extensionsResult.errors)}`,
        );
      }
      const toolPolicy = installPiToolRefreshPolicy(
        result.session,
        result.extensionsResult,
        options,
        explicitExtensionPaths,
        toolPolicyState,
        executionGuard,
      );
      assertExplicitExtensionTools(
        options.cwd,
        explicitExtensionPaths,
        result.extensionsResult,
        result.session.getAllTools(),
      );

      await result.session.bindExtensions({
        mode: 'print',
        onError: (error) => extensionErrors.push(formatExtensionRuntimeError(error)),
      });
      if (isAbortRequested(options.abortSignal)) {
        throw new Error('Pi session aborted');
      }
      if (extensionErrors.length > 0) {
        throw new Error(`Pi extension startup failed: ${extensionErrors.join('; ')}`);
      }

      const record: PiSessionRuntime = {
        session: result.session,
        runtime,
        configurationFingerprint,
        setPiToolPolicyOptions: toolPolicy.setOptions,
        assertPiToolPolicyHealthy: toolPolicy.assertHealthy,
        thinkingLevelOverrideActive: false,
        extensionErrors,
      };
      await applyPiModel(record, options.model, options.providerOptions?.thinkingLevel);
      return record;
    } catch (error) {
      if (error instanceof PiToolPolicyError) {
        toolPolicyState.failure = error;
        result.session.setActiveToolsByName([]);
        void result.session.abort().catch(() => undefined);
      }
      // The original error already captures startup failure. Clear those
      // notifications so only errors from cleanup can poison the logical session.
      extensionErrors.length = 0;
      try {
        await shutdownPiSession(result.session, extensionErrors);
      } catch (cleanupError) {
        const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new PiRuntimeCleanupError(`Pi runtime cleanup failed after initialization failure: ${message}`, { cause: error });
      }
      throw error;
    }
  }

  /** Creates a logical session with an in-memory history and shared policy latch. */
  async function createPiSession(
    options: PiCallOptions,
    agentDir: string,
    configurationFingerprint: string,
  ): Promise<PiSessionRecord> {
    const sessionManager = SessionManager.inMemory(
      options.cwd,
      options.sessionId === undefined ? undefined : { id: options.sessionId },
    );
    const toolPolicyState: PiToolPolicyState = {};
    const current = await createPiSessionRuntime(
      options, agentDir, configurationFingerprint, sessionManager, toolPolicyState,
    );
    const record: PiSessionRecord = {
      current,
      sessionManager,
      toolPolicyState,
      cwd: options.cwd,
      operationTail: Promise.resolve(),
      activeOperations: 0,
      lastUsedAt: Date.now(),
      retired: false,
      disposed: false,
    };
    return record;
  }

  /** Keeps canonical history and the queue while replacing an idle SDK runtime. */
  async function updatePiSessionConfiguration(record: PiSessionRecord, options: PiCallOptions): Promise<void> {
    if (record.runtimeCleanupFailure !== undefined) throw record.runtimeCleanupFailure;
    record.current.assertPiToolPolicyHealthy();
    const agentDir = getAgentDir();
    const fingerprint = buildSessionConfigurationFingerprint(options, agentDir);
    const configurationChanged = record.current.configurationFingerprint !== fingerprint;
    if (!configurationChanged && record.current.shutdownPromise === undefined) return;
    if (configurationChanged && (record.compactionHolders?.size ?? 0) > 0) {
      throw new Error('Cannot change Pi session configuration during compaction recovery');
    }
    const thinkingLevelOverrideActive = record.current.thinkingLevelOverrideActive;
    const shutdown = getPiRuntimeShutdown(record.current);
    const signal = options.abortSignal;
    let onAbort: (() => void) | undefined;
    try {
      if (signal === undefined) {
        await shutdown;
      } else {
        await new Promise<void>((resolve, reject) => {
          onAbort = () => {
            // Remove the record before the queue is released. Cleanup continues
            // under the session's shared shutdown promise, without restarting it.
            void retireSessionRecord(record);
            reject(new Error('Pi session aborted'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
          void shutdown.then(resolve, reject);
        });
      }
    } finally {
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    }
    if (isAbortRequested(signal)) {
      void retireSessionRecord(record);
      throw new Error('Pi session aborted');
    }
    try {
      record.current = await createPiSessionRuntime(
        options, agentDir, fingerprint, record.sessionManager, record.toolPolicyState,
      );
      // Canonical restoration also restores the preceding turn's thinking level.
      // Keep its override state so an unset option resets it before the next turn.
      record.current.thinkingLevelOverrideActive ||= thinkingLevelOverrideActive;
    } catch (error) {
      if (error instanceof PiRuntimeCleanupError) record.runtimeCleanupFailure = error;
      if (error instanceof PiToolPolicyError) record.toolPolicyState.failure = error;
      // Retain the canonical manager and queue after a transient creation error.
      // shutdownPromise marks the old runtime unusable, even if the next request
      // returns to its old fingerprint. Policy failures remain sticky as before.
      throw error;
    }
  }

  function releasePiSessionCreationHandoff(creation: PiSessionCreation): void {
    if (!creation.handoffLeaseHeld || creation.record === undefined) {
      return;
    }
    creation.handoffLeaseHeld = false;
    releasePiSessionLease(creation.record);
  }

  async function waitForPiSessionCreation(
    key: string,
    creation: PiSessionCreation,
    abortSignal: AbortSignal | undefined,
  ): Promise<PiSessionRecord> {
    creation.waiters += 1;
    try {
      let record: PiSessionRecord;
      if (abortSignal === undefined) {
        record = await creation.promise;
      } else if (abortSignal.aborted) {
        throw new Error('Pi session aborted');
      } else {
        record = await new Promise<PiSessionRecord>((resolve, reject) => {
          const onAbort = (): void => {
            abortSignal.removeEventListener('abort', onAbort);
            reject(new Error('Pi session aborted'));
          };
          abortSignal.addEventListener('abort', onAbort, { once: true });
          void creation.promise.then(
            (created) => {
              abortSignal.removeEventListener('abort', onAbort);
              resolve(created);
            },
            (error: unknown) => {
              abortSignal.removeEventListener('abort', onAbort);
              reject(error instanceof Error ? error : new Error(String(error)));
            },
          );
        });
      }
      record.activeOperations += 1;
      return record;
    } finally {
      creation.waiters -= 1;
      if (creation.waiters === 0) {
        if (!creation.settled) {
          creation.abortController.abort('All Pi session creation waiters aborted');
        }
        releasePiSessionCreationHandoff(creation);
        if (sessionCreations.get(key) === creation) {
          sessionCreations.delete(key);
        }
      }
    }
  }

  /** Starts shared construction and retains a lease until waiting callers take over. */
  function startPiSessionCreation(
    key: string,
    requestedSessionId: string,
    options: PiCallOptions,
    agentDir: string,
    configurationFingerprint: string,
  ): PiSessionCreation {
    const abortController = new AbortController();
    const creation = {
      abortController,
      waiters: 0,
      settled: false,
      handoffLeaseHeld: false,
    } as PiSessionCreation;
    creation.promise = createPiSession(
      { ...options, abortSignal: abortController.signal },
      agentDir,
      configurationFingerprint,
    ).then(
      (record) => {
        creation.settled = true;
        if (
          abortController.signal.aborted
          || sessionCreations.get(key) !== creation
        ) {
          record.retired = true;
          void disposePiSessionRecord(record);
          throw new Error('Pi session aborted');
        }
        creation.record = record;
        creation.handoffLeaseHeld = true;
        record.activeOperations += 1;
        cacheSessionRecord(record, [record.current.session.sessionId, requestedSessionId]);
        return record;
      },
      (error: unknown) => {
        creation.settled = true;
        throw error;
      },
    );
    void creation.promise.catch(() => undefined);
    sessionCreations.set(key, creation);
    return creation;
  }

  /** Acquires a cached session lease or shares construction for a requested ID. */
  async function getOrCreatePiSession(options: PiCallOptions): Promise<PiSessionRecord> {
    const agentDir = getAgentDir();
    const configurationFingerprint = buildSessionConfigurationFingerprint(options, agentDir);
    if (options.sessionId !== undefined) {
      const requestedSessionId = options.sessionId;
      const key = sessionCacheKey(requestedSessionId, options.cwd);
      const existing = sessions.get(key);
      if (existing !== undefined && !existing.retired) {
        existing.lastUsedAt = Date.now();
        existing.activeOperations += 1;
        return existing;
      }
      const creationKey = key;
      const creation = sessionCreations.get(creationKey)
        ?? startPiSessionCreation(
          creationKey,
          requestedSessionId,
          options,
          agentDir,
          configurationFingerprint,
        );
      return waitForPiSessionCreation(creationKey, creation, options.abortSignal);
    }

    const record = await createPiSession(options, agentDir, configurationFingerprint);
    record.activeOperations += 1;
    cacheSessionRecord(record, [record.current.session.sessionId]);
    return record;
  }

  function releasePiSessionLease(record: PiSessionRecord): void {
    record.activeOperations -= 1;
    if (record.activeOperations !== 0) return;
    if (record.retired) {
      // Cleanup can outlive a call or a queued operation.
      void disposePiSessionRecord(record);
    } else {
      enforcePiSessionCacheLimit();
    }
  }

  function retainPiCompactedSession(record: PiSessionRecord, retain: PiCallOptions['retainCompactedSession']): void {
    if (retain === undefined) return;
    const { current } = record;
    record.compactionHolders ??= new Map();
    const alreadyHeld = record.compactionHolders.has(retain);
    record.compactionHolders.set(retain, {
      current, model: current.session.model, thinkingLevel: current.session.thinkingLevel,
    });
    if (alreadyHeld) return;
    // Recovery can now leave the turn lock without making this record evictable.
    record.activeOperations += 1;
    retain(() => {
      if (record.compactionHolders?.delete(retain)) releasePiSessionLease(record);
    });
  }

  function findCompactedPiSession(options: PiCallOptions): (PiCompactedRuntime & { record: PiSessionRecord }) | undefined {
    const { sessionId, retainCompactedSession } = options;
    if (sessionId === undefined || retainCompactedSession === undefined) return undefined;
    const record = sessions.get(sessionCacheKey(sessionId, options.cwd));
    const held = record?.compactionHolders?.get(retainCompactedSession);
    // A cache entry with the same ID may have been rebuilt after retirement.
    return record !== undefined && held !== undefined ? { ...held, record } : undefined;
  }

  function acquireCompactedPiSession(options: PiCallOptions): PiCompactedRuntime & { record: PiSessionRecord } {
    const held = findCompactedPiSession(options);
    if (held === undefined) throw new Error('Original Pi compaction session is unavailable');
    held.record.activeOperations += 1;
    return held;
  }

  async function waitForPiOperation<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) return operation;
    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error('Pi session aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try {
      return await Promise.race([aborted, operation]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Serializes logical-session operations and releases their leases on every exit. */
  async function runWithPiSessionLock<T>(
    record: PiSessionRecord,
    abortSignal: AbortSignal | undefined,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = record.operationTail.catch(() => undefined);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    record.operationTail = previous.then(() => gate);
    try {
      await waitForPiOperation(previous, abortSignal);
      if (isAbortRequested(abortSignal)) throw new Error('Pi session aborted');
      if (record.retired) {
        throw new Error('Pi session configuration changed while the call was waiting');
      }
      record.lastUsedAt = Date.now();
      return await action();
    } finally {
      release();
      record.lastUsedAt = Date.now();
      releasePiSessionLease(record);
    }
  }

  interface PiTurnState {
    responseText: string;
    calledTool: boolean;
    assistantError?: string;
    assistantAborted: boolean;
    compacted: boolean;
    partialToolOutput: Map<string, string>;
  }

  function handlePiEvent(
    event: AgentSessionEvent,
    options: PiCallOptions,
    state: PiTurnState,
    sessionId: string,
    session: AgentSession,
    onCompaction: () => void,
  ): void {
    if (event.type === 'compaction_end') {
      const automatic = event.reason === 'threshold' || event.reason === 'overflow';
      // Pi continues retrying turns inside prompt(); TAKT must not replay them again.
      if (automatic && event.willRetry === false && event.result !== undefined && !event.aborted && event.errorMessage === undefined) {
        state.compacted = true;
        options.onStream?.({ type: 'context_compacted', data: { sessionId } });
        onCompaction();
      }
      return;
    }
    if (event.type === 'message_update') {
      const update = event.assistantMessageEvent;
      if (update.type === 'text_delta') {
        state.responseText += update.delta;
        options.onStream?.({ type: 'text', data: { text: update.delta } });
      } else if (update.type === 'thinking_delta') {
        options.onStream?.({ type: 'thinking', data: { thinking: update.delta } });
      }
      return;
    }

    if (event.type === 'tool_execution_start') {
      options.onStream?.({
        type: 'tool_use',
        data: {
          tool: event.toolName,
          input: event.args as Record<string, unknown>,
          id: event.toolCallId,
        },
      });
      return;
    }

    if (event.type === 'tool_execution_update') {
      const output = extractToolResultText(event.partialResult);
      const previous = state.partialToolOutput.get(event.toolCallId) ?? '';
      const delta = output.startsWith(previous) ? output.slice(previous.length) : output;
      state.partialToolOutput.set(event.toolCallId, output);
      if (!delta) {
        return;
      }
      options.onStream?.({
        type: 'tool_output',
        data: {
          tool: event.toolName,
          output: delta,
          id: event.toolCallId,
        },
      });
      return;
    }

    if (event.type === 'tool_execution_end') {
      state.partialToolOutput.delete(event.toolCallId);
      options.onStream?.({
        type: 'tool_result',
        data: {
          id: event.toolCallId,
          content: extractToolResultText(event.result),
          isError: event.isError,
          ...(hasAppliedPiEdit(event, session) ? { fileChangeApplied: true } : {}),
        },
      });
      return;
    }

    if (event.type === 'message_end') {
      const message = event.message as unknown as Record<string, unknown>;
      if (message.role === 'assistant') {
        recordAssistantMessage(state, message);
      }
      return;
    }

    if (event.type === 'agent_end') {
      const messages = event.messages;
      const lastAssistant = [...messages].reverse().find((message) => message.role === 'assistant');
      if (lastAssistant) {
        recordAssistantMessage(state, lastAssistant as unknown as Record<string, unknown>);
      }
    }
  }

  /**
   * Text before a tool call is working text (progress notes, commentary) and the answer follows the
   * last call, so a message that calls a tool replaces the answer with the text after its last
   * toolCall block, which may be empty. A message without a tool call replaces it only when it has text.
   */
  function recordAssistantMessage(state: PiTurnState, message: Record<string, unknown>): void {
    if (state.assistantError !== undefined && currentPiSessionDispatch()?.discarded !== undefined) return;
    const blocks: readonly unknown[] = Array.isArray(message.content) ? message.content : [];
    let answerStart = 0;
    blocks.forEach((block, index) => {
      if (block !== null && typeof block === 'object' && (block as Record<string, unknown>).type === 'toolCall') {
        answerStart = index + 1;
      }
    });
    if (answerStart > 0) {
      state.calledTool = true;
      state.responseText = extractTextContent(blocks.slice(answerStart));
    } else {
      const text = extractTextContent(message.content);
      if (text) {
        state.responseText = text;
      }
    }
    if (message.stopReason === 'error') {
      state.assistantError = typeof message.errorMessage === 'string'
        ? message.errorMessage
        : 'Pi assistant message ended with an error';
    } else if (message.stopReason === 'aborted') {
      state.assistantAborted = true;
    } else {
      state.assistantError = undefined;
      state.assistantAborted = false;
    }
  }

  /** Runs a serialized Pi turn, reusing compatible sessions and reporting provider failures. */
  async function callPi(
    agentType: string,
    prompt: string,
    options: PiCallOptions,
    prepare?: () => Promise<void>,
  ): Promise<AgentResponse> {
    let sessionId = options.sessionId;

    try {
      if (isAbortRequested(options.abortSignal)) {
        throw new Error('Pi session aborted');
      }
      validatePiThinkingConfiguration(options.providerOptions?.thinkingLevel);
      const record = options.resumeCompactedSession
        ? acquireCompactedPiSession(options).record
        : await getOrCreatePiSession(options);
      const activeSessionId = record.current.session.sessionId;
      sessionId = activeSessionId;
      return await runWithPiSessionLock(record, options.abortSignal, async () => {
        await prepare?.();
        await updatePiSessionConfiguration(record, options);
        const current = record.current;
        const session = current.session;
        if (isAbortRequested(options.abortSignal)) {
          await retireSessionRecord(record);
          throw new Error('Pi session aborted');
        }
        if (current.extensionErrors.length > 0) {
          throw new Error(`Pi extension failed: ${current.extensionErrors.splice(0).join('; ')}`);
        }
        await applyPiModel(current, options.model, options.providerOptions?.thinkingLevel);
        current.setPiToolPolicyOptions(options);
        const state: PiTurnState = {
          responseText: '',
          calledTool: false,
          assistantError: undefined,
          assistantAborted: false,
          compacted: false,
          partialToolOutput: new Map(),
        };
        const initialMessageCount = session.messages.length;
        type StopResult = { ok: true } | { ok: false; error: unknown };
        let compactionStop: Promise<StopResult> | undefined;
        let stopResult: StopResult | undefined;
        let agentRunning = false;
        const onCompaction = (): void => {
          // Before agent_start the full prompt is still queued locally. After agent_end
          // the SDK is settling its finished response. Only interrupt active generation.
          if (options.stopOnCompaction && agentRunning && compactionStop === undefined && !options.abortSignal?.aborted) {
            compactionStop = session.abort().then(
              () => ({ ok: true }),
              (error: unknown) => {
                void retireSessionRecord(record);
                return { ok: false, error };
              },
            );
          }
        };
        const unsubscribe = session.subscribe((event) => {
          if (event.type === 'agent_start') agentRunning = true;
          if (event.type === 'agent_end') agentRunning = false;
          handlePiEvent(event, options, state, activeSessionId, session, onCompaction);
        });
        let rejectPromptAbort: ((error: unknown) => void) | undefined;
        let abortCleanup: Promise<void> | undefined;
        let abortStarted = false;
        const promptAbort = new Promise<never>((_resolve, reject) => {
          rejectPromptAbort = reject;
        });
        promptAbort.catch(() => undefined);
        const onAbort = (): void => {
          if (abortStarted) {
            return;
          }
          abortStarted = true;
          // Retire before releasing the session lock so a following call cannot
          // acquire this session while the SDK is still stopping it.
          void retireSessionRecord(record);
          abortCleanup = (compactionStop ?? Promise.resolve().then(() => session.abort()))
            .then(() => undefined)
            .catch(() => undefined);
          rejectPromptAbort?.(new Error('Pi session aborted'));
        };

        options.onStream?.({
          type: 'init',
          data: {
            model: session.model ? `${session.model.provider}/${session.model.id}` : options.model ?? 'pi',
            sessionId: activeSessionId,
          },
        });

        try {
          options.abortSignal?.addEventListener('abort', onAbort, { once: true });
          if (isAbortRequested(options.abortSignal)) {
            onAbort();
            throw new Error('Pi session aborted');
          }
          const images = await buildPiImages(options.imageAttachments);
          if (isAbortRequested(options.abortSignal)) {
            onAbort();
            throw new Error('Pi session aborted');
          }
          const imagePrompt = options.imageAttachments && options.imageAttachments.length > 0
            ? `${prompt}\n\n${options.imageAttachments.map((attachment) => attachment.placeholder).join('\n')}`
            : prompt;
          options.onActivity?.({ kind: 'attempt_started' });
          options.sessionDispatchGuard?.validate(options.sessionId);
          const promptPromise = runWithPiSessionDispatch(options.sessionDispatchGuard, options.sessionId, () => session.prompt(
            imagePrompt,
            images.length > 0 ? { images } : undefined,
          ));
          await Promise.race([promptPromise, promptAbort]);
        } finally {
          options.abortSignal?.removeEventListener('abort', onAbort);
          unsubscribe();
          if (abortCleanup !== undefined) {
            await awaitAbortCleanup(abortCleanup);
          } else if (compactionStop !== undefined) {
            stopResult = await compactionStop;
          }
        }

        if (stopResult?.ok === false) throw stopResult.error;
        if (isAbortRequested(options.abortSignal) || (state.assistantAborted && compactionStop === undefined)) {
          throw new Error('Pi session aborted');
        }
        current.assertPiToolPolicyHealthy();
        if (state.assistantError !== undefined) {
          throw new Error(state.assistantError);
        }
        if (current.extensionErrors.length > 0) {
          throw new Error(`Pi extension failed: ${current.extensionErrors.splice(0).join('; ')}`);
        }

        // A turn that ends with a tool call has an empty answer, not an unreadable output: the session
        // continues (empty continuation) instead of a fresh session repeating the tools' side effects.
        if (!state.responseText && !state.calledTool && !(options.stopOnCompaction && state.compacted)) {
          const newMessages = session.messages.slice(initialMessageCount);
          const lastAssistant = [...newMessages].reverse().find((message) => message.role === 'assistant');
          state.responseText = extractAssistantText(lastAssistant);
          if (!state.responseText) {
            throw new Error('Pi SDK returned no assistant text');
          }
        }

        if (state.compacted) retainPiCompactedSession(record, options.retainCompactedSession);
        emitResult(options.onStream, state.responseText, true, activeSessionId);
        return {
          persona: agentType,
          status: 'done',
          content: state.responseText,
          timestamp: new Date(),
          sessionId: activeSessionId,
        };
      });
    } catch (error) {
      if (error instanceof SessionDiscardedBeforeDispatch) throw error;
      return createFailureResponse(agentType, error, options, sessionId);
    }
  }

  async function completeCompactionAssessment(
    agentType: string,
    prompt: string,
    options: PiCallOptions,
  ): Promise<AgentResponse> {
    let providerUsage: ProviderUsageSnapshot | undefined;
    try {
      const { record, current, model, thinkingLevel } = acquireCompactedPiSession(options);
      return await runWithPiSessionLock(record, options.abortSignal, async () => {
        if (current !== record.current || current.shutdownPromise !== undefined) {
          throw new Error('Original Pi compaction model runtime is unavailable');
        }
        if (model === undefined) throw new Error('Pi compaction session has no selected model');
        options.onActivity?.({ kind: 'attempt_started' });
        // Use the original model and auth registry with an independent, tools-free transcript.
        const signal = options.abortSignal;
        signal?.throwIfAborted();
        const operation = current.runtime.completeSimple(model, {
          systemPrompt: options.systemPrompt,
          messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
        }, {
          signal,
          reasoning: thinkingLevel === 'off' ? undefined : thinkingLevel,
          cacheRetention: 'none',
        });
        const assessment = await waitForPiOperation(operation, signal);
        const { usage } = assessment;
        providerUsage = {
          inputTokens: usage.input,
          outputTokens: usage.output,
          totalTokens: usage.totalTokens,
          cachedInputTokens: usage.cacheRead,
          cacheCreationInputTokens: usage.cacheWrite,
          usageMissing: false,
        };
        if (isAbortRequested(options.abortSignal) || assessment.stopReason === 'aborted') {
          throw new Error('Pi session aborted');
        }
        if (assessment.stopReason !== 'stop') {
          throw new Error(assessment.errorMessage ?? `Pi compaction assessment ended with ${assessment.stopReason}`);
        }
        return {
          persona: agentType,
          status: 'done',
          content: extractAssistantText(assessment),
          timestamp: new Date(),
          providerUsage,
        };
      });
    } catch (error) {
      return { ...createFailureResponse(agentType, error, options, options.sessionId), providerUsage };
    }
  }

  return {
    call: async (...args) => {
      activeCalls += 1;
      try { return await callPi(...args); }
      finally { activeCalls -= 1; }
    },
    completeCompactionAssessment,
    ownsSession: (options) => options.resumeCompactedSession
      ? findCompactedPiSession(options) !== undefined
      : options.sessionId !== undefined && (sessions.has(sessionCacheKey(options.sessionId, options.cwd))
        || sessionCreations.has(sessionCacheKey(options.sessionId, options.cwd))),
    cachedSessions: () => [...new Set(sessions.values())].map((record) => ({
      lastUsedAt: record.lastUsedAt,
      activeOperations: record.activeOperations,
      retire: () => { void retireSessionRecord(record); },
    })),
    canDiscard: () => sessions.size === 0 && sessionCreations.size === 0 && activeCalls === 0,
  };
}

const clients = new Map<string, PiClient>();

function enforcePiSessionCacheLimit(): void {
  const records = [...clients.values()].flatMap((client) => client.cachedSessions());
  const evictable = records.filter((record) => record.activeOperations === 0)
    .sort((left, right) => left.lastUsedAt - right.lastUsedAt);
  for (const record of evictable.slice(0, Math.max(0, records.length - MAX_CACHED_PI_SESSIONS))) record.retire();
  for (const [directory, client] of clients) {
    if (client.canDiscard()) clients.delete(directory);
  }
}

export async function callPi(agentType: string, prompt: string, options: PiCallOptions): Promise<AgentResponse> {
  try {
    let stale = false;
    const owned = [...clients].find(([, client]) => client.ownsSession(options));
    const turnOptions = { ...options, onStream: (event: Parameters<NonNullable<PiCallOptions['onStream']>>[0]) => managedFailureStream(options.onStream, stale, 'pi')?.(event) };
    let response: AgentResponse;
    if (owned !== undefined) {
      response = await owned[1].call(agentType, prompt, turnOptions, async () => {
        const loaded = await loadManagedSdk('pi');
        stale = loaded.stale || loaded.directory !== owned[0];
        if (loaded.directory !== owned[0]) warnStaleProvider('pi');
      });
    } else {
      if (options.resumeCompactedSession) throw new Error('Original Pi compaction session is unavailable');
      const loaded = await loadManagedSdk('pi');
      stale = loaded.stale;
      let client = clients.get(loaded.directory);
      if (client === undefined) {
        client = createPiClient(loaded.modules);
        clients.set(loaded.directory, client);
      }
      response = await client.call(agentType, prompt, turnOptions);
    }
    return managedFailureResponse(response, stale, 'pi');
  } catch (error) {
    if (error instanceof SessionDiscardedBeforeDispatch) throw error;
    const failure = options.abortSignal?.aborted
      ? classifyAbortSignalReason(options.abortSignal.reason)
      : createProviderErrorFailure(getErrorMessage(error));
    const content = formatAgentFailure(failure);
    options.onStream?.({ type: 'result', data: { success: false, result: content, sessionId: options.sessionId ?? 'unknown', error: content, failureCategory: failure.category } });
    return { persona: agentType, status: 'error', content, error: content, failureCategory: failure.category, timestamp: new Date() };
  } finally {
    enforcePiSessionCacheLimit();
  }
}

export async function completePiCompactionAssessment(
  agentType: string,
  prompt: string,
  options: PiCallOptions,
): Promise<AgentResponse> {
  const retainedOptions = { ...options, resumeCompactedSession: true as const };
  const client = [...clients.values()].find((candidate) => candidate.ownsSession(retainedOptions));
  if (client === undefined) throw new Error('Original Pi compaction session is unavailable');
  return client.completeCompactionAssessment(agentType, prompt, retainedOptions);
}
