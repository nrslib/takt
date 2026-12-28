import * as globalConfigModule from './global/globalConfig.js';
import { loadGlobalConfigTraceState } from './global/globalConfigCore.js';
import {
  mergeProviderOptions,
  resolveEffectiveProviderOptions,
} from './providerOptions.js';
import { loadProjectConfig, loadProjectConfigTraceState } from './project/projectConfig.js';
import { expandOptionalHomePath } from './pathExpansion.js';
import { resolveObservabilityConfig } from './observabilityConfig.js';
import {
  getProviderOptionRoots,
  PROVIDER_OPTIONS_TRACE_PATHS,
  getPresentProviderOptionPaths,
  hasProviderOptionsPath,
  toProviderOptionsTracePath,
} from './providerOptionsContract.js';
import {
  getCachedProjectConfig,
  getCachedResolvedValue,
  hasCachedResolvedValue,
  setCachedProjectConfig,
  setCachedResolvedValue,
} from './resolutionCache.js';
import type { ConfigParameterKey, LoadedConfig } from './resolvedConfig.js';
import type {
  ProviderResolutionSource,
  ProviderOptionsOriginResolver,
  ProviderOptionsSource,
  ProviderOptionsTraceOrigin,
} from '../../core/workflow/provider-options-trace.js';
import type { StepProviderOptions } from '../../core/models/workflow-types.js';
import type { ProviderType } from '../../shared/types/provider.js';
import { isDebugLoggingConfigured } from './debugLogging.js';
import { getConfigSnapshot, getProjectConfigSnapshot } from './configSnapshot.js';
import { PROVIDER_CREDENTIAL_FIELDS } from './credentials.js';
import { createCredentialFileResolver } from './credentials-file-sync.js';
import { envVarNameFromPath } from './env/config-env-overrides.js';
import { getGlobalConfigDir, getProjectConfigDir } from './paths.js';

export type { ConfigParameterKey } from './resolvedConfig.js';
export { invalidateResolvedConfigCache, invalidateAllResolvedConfigCache } from './resolutionCache.js';

export interface WorkflowContext {
  provider?: LoadedConfig['provider'];
  model?: LoadedConfig['model'];
  providerOptions?: LoadedConfig['providerOptions'];
}

export interface ResolveConfigOptions {
  workflowContext?: WorkflowContext;
}

export type ConfigValueSource = 'env' | 'project' | 'workflow' | 'global' | 'default';

/** Provider resolution never accepts workflow YAML as a source. */
export function toProviderResolutionSource(source: ConfigValueSource): Exclude<ConfigValueSource, 'workflow'> {
  if (source === 'workflow') {
    throw new Error('Workflow provider settings are not supported; configure provider/model in runtime.yaml');
  }
  return source;
}

export interface ResolvedConfigValue<K extends ConfigParameterKey> {
  value: LoadedConfig[K];
  source: ConfigValueSource;
  /** Present only when a config-file model was explicitly paired with a provider. */
  modelProvider?: ProviderType;
}

export interface CodexSkillDefaults {
  readonly repo: boolean;
  readonly user: boolean;
}

export interface ClaudeSkillDefaults {
  readonly enabled: boolean;
}

const DEFAULT_CODEX_SKILLS: CodexSkillDefaults = {
  repo: false,
  user: false,
};

const DEFAULT_CLAUDE_SKILLS: ClaudeSkillDefaults = {
  enabled: false,
};

function createDefaultProviderOptions(
  codexSkills: CodexSkillDefaults = DEFAULT_CODEX_SKILLS,
): StepProviderOptions {
  return {
    codex: {
      skills: { ...codexSkills },
    },
    claude: {
      skills: { ...DEFAULT_CLAUDE_SKILLS },
    },
    opencode: {
      skills: { enabled: false },
    },
  };
}

/** Resolve defaults owned by one provider without pulling in another provider's defaults. */
export function createDefaultProviderOptionsForProvider(
  provider: ProviderType,
  codexSkillDefaults: CodexSkillDefaults = DEFAULT_CODEX_SKILLS,
): StepProviderOptions | undefined {
  const defaults = createDefaultProviderOptions(codexSkillDefaults);
  const selected = Object.fromEntries(
    getProviderOptionRoots(provider)
      .filter((root) => defaults[root] !== undefined)
      .map((root) => [root, defaults[root]]),
  ) as StepProviderOptions;
  return Object.keys(selected).length === 0 ? undefined : selected;
}

type ResolutionLayer = 'local' | 'workflow' | 'global';
interface ResolutionRule<K extends ConfigParameterKey> {
  layers: readonly ResolutionLayer[];
  mergeMode?: 'analytics' | 'observability';
  workflowValue?: (workflowContext: WorkflowContext | undefined) => LoadedConfig[K] | undefined;
}

/** Default values for project-local keys that need NonNullable guarantees */
const PROJECT_LOCAL_DEFAULTS: Partial<Record<ConfigParameterKey, unknown>> = {
  minimalOutput: false,
  concurrency: 1,
  taskPollIntervalMs: 500,
  interactivePreviewSteps: 3,
  syncProjectLocalTaktOnRetry: true,
  autoRequeueMaxAttempts: 0,
  ignoreExceed: false,
};

export function projectConfigDefault(key: ConfigParameterKey): unknown {
  return PROJECT_LOCAL_DEFAULTS[key];
}

function loadProjectConfigCached(projectDir: string) {
  const snapshot = getProjectConfigSnapshot(projectDir);
  if (snapshot !== undefined) return snapshot.project;
  const cached = getCachedProjectConfig(projectDir);
  if (cached !== undefined) {
    return cached;
  }
  const loaded = loadProjectConfig(projectDir);
  setCachedProjectConfig(projectDir, loaded);
  return loaded;
}

const DEFAULT_RULE: ResolutionRule<ConfigParameterKey> = {
  layers: ['local', 'global'],
};

const RESOLUTION_REGISTRY: Partial<{ [K in ConfigParameterKey]: ResolutionRule<K> }> = {
  providerOptions: {
    layers: ['local', 'workflow', 'global'],
    workflowValue: (workflowContext) => workflowContext?.providerOptions,
  },
  allowGitHooks: { layers: ['local', 'global'] },
  allowGitFilters: { layers: ['local', 'global'] },
  vcsProvider: { layers: ['local', 'global'] },
  caccia: { layers: ['local', 'global'] },
  merge: { layers: ['local', 'global'] },
  autoPr: { layers: ['local', 'global'] },
  draftPr: { layers: ['local', 'global'] },
  analytics: { layers: ['local', 'global'], mergeMode: 'analytics' },
  telemetry: { layers: ['local', 'global'] },
  observability: { layers: ['local', 'global'], mergeMode: 'observability' },
  autoFetch: { layers: ['global'] },
  baseBranch: { layers: ['local', 'global'] },
  workflowOverrides: { layers: ['local', 'global'] },
};

function resolveAnalyticsMerged(
  project: ReturnType<typeof loadProjectConfigCached>,
  global: ReturnType<typeof globalConfigModule.loadGlobalConfig>,
): LoadedConfig['analytics'] {
  const localAnalytics = project.analytics;
  const globalAnalytics = global.analytics;

  const enabled = localAnalytics?.enabled ?? globalAnalytics?.enabled;
  const eventsPath = expandOptionalHomePath(localAnalytics?.eventsPath ?? globalAnalytics?.eventsPath);
  const retentionDays = localAnalytics?.retentionDays ?? globalAnalytics?.retentionDays;

  if (enabled === undefined && eventsPath === undefined && retentionDays === undefined) {
    return undefined;
  }
  return { enabled, eventsPath, retentionDays };
}

function resolveAnalyticsSource(
  project: ReturnType<typeof loadProjectConfigCached>,
  global: ReturnType<typeof globalConfigModule.loadGlobalConfig>,
): ConfigValueSource {
  if (project.analytics !== undefined) return 'project';
  if (global.analytics !== undefined) return 'global';
  return 'default';
}

function resolveObservabilityMerged(
  project: ReturnType<typeof loadProjectConfigCached>,
  global: ReturnType<typeof globalConfigModule.loadGlobalConfig>,
): LoadedConfig['observability'] {
  return resolveObservabilityConfig(project.observability, global.observability);
}

function resolveObservabilitySource(
  project: ReturnType<typeof loadProjectConfigCached>,
  global: ReturnType<typeof globalConfigModule.loadGlobalConfig>,
): ConfigValueSource {
  if (project.observability !== undefined) return 'project';
  if (global.observability !== undefined) return 'global';
  return 'default';
}

function getLocalLayerValue<K extends ConfigParameterKey>(
  project: ReturnType<typeof loadProjectConfigCached>,
  key: K,
): LoadedConfig[K] | undefined {
  return project[key as keyof typeof project] as LoadedConfig[K] | undefined;
}

function getGlobalLayerValue<K extends ConfigParameterKey>(
  global: ReturnType<typeof globalConfigModule.loadGlobalConfig>,
  key: K,
): LoadedConfig[K] | undefined {
  return global[key as keyof typeof global] as LoadedConfig[K] | undefined;
}

function getProviderModelSource(
  trace: TracedConfigState,
  key: 'provider' | 'model',
): ConfigValueSource {
  const nestedProviderModelOrigin = key === 'model' && trace.getOrigin(key) === 'default'
    ? trace.getFileOrigin('provider.model')
    : undefined;
  const origin = nestedProviderModelOrigin ?? trace.getOrigin(key);
  if (origin === 'env' || origin === 'cli') {
    return 'env';
  }
  if (origin === 'local') {
    return 'project';
  }
  if (origin === 'global') {
    return 'global';
  }
  // A schema-injected default (e.g. GlobalConfigSchema defaults `provider: claude-sdk`) is not a
  // configured legacy value: attributing it to the project/global layer would make it trip the
  // runtime-v1 mixed-config gate even though the user never set a legacy provider. Report it as a
  // default so it is not treated as a legacy provider signal.
  return 'default';
}

/** Return only a provider explicitly written beside the selected config model value. */
function resolveConfiguredModelProvider(
  projectDir: string,
  modelSource: ProviderResolutionSource,
): ProviderType | undefined {
  const trace = modelSource === 'project'
    ? loadProjectConfigTraceState(projectDir)
    : modelSource === 'global'
      ? loadGlobalConfigTraceState()
      : undefined;
  if (trace === undefined) {
    return undefined;
  }

  const hasConfiguredModel = trace.getFileValue('model') !== undefined
    || trace.getFileValue('provider.model') !== undefined;
  if (!hasConfiguredModel) {
    return undefined;
  }

  const configuredProvider = trace.getFileValue('provider');
  if (typeof configuredProvider === 'string') {
    return configuredProvider as ProviderType;
  }
  if (typeof configuredProvider === 'object' && configuredProvider !== null && !Array.isArray(configuredProvider)) {
    const providerType = (configuredProvider as Record<string, unknown>).type;
    return typeof providerType === 'string' ? providerType as ProviderType : undefined;
  }
  return undefined;
}

function resolveProviderModelConfigValue(
  projectDir: string,
  key: 'provider' | 'model',
  project: ReturnType<typeof loadProjectConfigCached>,
  global: ReturnType<typeof globalConfigModule.loadGlobalConfig>,
  workflowContext: WorkflowContext | undefined,
): ResolvedConfigValue<'provider' | 'model'> {
  const resolvedValue = (
    value: LoadedConfig['provider'] | LoadedConfig['model'] | undefined,
    source: ConfigValueSource,
  ): ResolvedConfigValue<'provider' | 'model'> => {
    const modelProvider = key === 'model' && (source === 'project' || source === 'global')
      ? resolveConfiguredModelProvider(projectDir, source)
      : undefined;
    return {
      value,
      source,
      ...(modelProvider !== undefined ? { modelProvider } : {}),
    };
  };

  const projectValue = getLocalLayerValue(project, key);
  const projectSource = getProviderModelSource(
    loadProjectConfigTraceState(projectDir),
    key,
  );
  if (projectValue !== undefined && projectSource === 'env') {
    return resolvedValue(projectValue, projectSource);
  }

  const globalValue = getGlobalLayerValue(global, key);
  const globalSource = getProviderModelSource(loadGlobalConfigTraceState(), key);
  if (globalValue !== undefined && globalSource === 'env') {
    return resolvedValue(globalValue, globalSource);
  }

  if (projectValue !== undefined) {
    return resolvedValue(projectValue, projectSource);
  }
  const workflowValue = workflowContext?.[key];
  if (workflowValue !== undefined) {
    return resolvedValue(workflowValue, 'workflow');
  }
  if (globalValue !== undefined) {
    return resolvedValue(globalValue, globalSource);
  }
  return resolvedValue(undefined, 'default');
}

function resolveByRegistry<K extends ConfigParameterKey>(
  projectDir: string,
  key: K,
  project: ReturnType<typeof loadProjectConfigCached>,
  global: ReturnType<typeof globalConfigModule.loadGlobalConfig>,
  options: ResolveConfigOptions | undefined,
): ResolvedConfigValue<K> {
  if (key === 'provider' || key === 'model') {
    return resolveProviderModelConfigValue(
      projectDir,
      key,
      project,
      global,
      options?.workflowContext,
    ) as ResolvedConfigValue<K>;
  }
  const rule = (RESOLUTION_REGISTRY[key] ?? DEFAULT_RULE) as ResolutionRule<K>;
  if (rule.mergeMode === 'analytics') {
    return {
      value: resolveAnalyticsMerged(project, global) as LoadedConfig[K],
      source: resolveAnalyticsSource(project, global),
    };
  }
  if (rule.mergeMode === 'observability') {
    return {
      value: resolveObservabilityMerged(project, global) as LoadedConfig[K],
      source: resolveObservabilitySource(project, global),
    };
  }

  for (const layer of rule.layers) {
    let value: LoadedConfig[K] | undefined;
    if (layer === 'local') {
      value = getLocalLayerValue(project, key);
    } else if (layer === 'workflow') {
      value = rule.workflowValue?.(options?.workflowContext);
    } else {
      value = getGlobalLayerValue(global, key);
    }
    if (value !== undefined) {
      if (layer === 'local') {
        if (key === 'providerOptions') {
          return { value, source: getProviderOptionsSource(loadProjectConfigTraceState(projectDir)) };
        }
        return { value, source: 'project' };
      }
      if (layer === 'workflow') {
        return { value, source: 'workflow' };
      }
      if (key === 'providerOptions') {
        return { value, source: getProviderOptionsSource(loadGlobalConfigTraceState()) };
      }
      return { value, source: 'global' };
    }
  }

  const fallbackDefaultValue = PROJECT_LOCAL_DEFAULTS[key];
  if (fallbackDefaultValue !== undefined) {
    return { value: fallbackDefaultValue as LoadedConfig[K], source: 'default' };
  }
  return { value: undefined as LoadedConfig[K], source: 'default' };
}

function resolveUncachedConfigValue<K extends ConfigParameterKey>(
  projectDir: string,
  key: K,
  options?: ResolveConfigOptions,
): ResolvedConfigValue<K> {
  const project = loadProjectConfigCached(projectDir);
  const global = globalConfigModule.loadGlobalConfig();
  return resolveByRegistry(projectDir, key, project, global, options);
}

const credentialFields = [
  PROVIDER_CREDENTIAL_FIELDS.gemini,
  PROVIDER_CREDENTIAL_FIELDS.google,
  PROVIDER_CREDENTIAL_FIELDS.groq,
  PROVIDER_CREDENTIAL_FIELDS.openrouter,
] as const;
type CredentialField = typeof credentialFields[number];
const credentialsByConfigKey = new Map<ConfigParameterKey, CredentialField>(
  credentialFields.map((field) => [field[1], field]),
);

function resolveCredentialConfigValue(
  projectDir: string,
  [yamlKey, , nativeEnv]: CredentialField,
): ResolvedConfigValue<CredentialField[1]> {
  const legacy = loadGlobalConfigTraceState().getFileValue(yamlKey);
  const environment = process.env[envVarNameFromPath(yamlKey)] || process.env[nativeEnv];
  if (environment) return { value: environment, source: 'env' };

  const projectConfigDir = getProjectConfigDir(projectDir);
  const project = createCredentialFileResolver(projectConfigDir, undefined)([yamlKey]);
  if (project !== undefined) return { value: project, source: 'project' };

  const globalConfigDir = getGlobalConfigDir();
  const global = globalConfigDir === projectConfigDir
    ? undefined
    : createCredentialFileResolver(globalConfigDir, undefined)([yamlKey]);
  if (global !== undefined) return { value: global, source: 'global' };
  return typeof legacy === 'string'
    ? { value: legacy, source: 'global' }
    : { value: undefined, source: 'default' };
}

export function resolveConfigValueWithSource<K extends ConfigParameterKey>(
  projectDir: string,
  key: K,
  options?: ResolveConfigOptions,
): ResolvedConfigValue<K> {
  const credential = credentialsByConfigKey.get(key);
  if (credential !== undefined) {
    return resolveCredentialConfigValue(projectDir, credential) as ResolvedConfigValue<K>;
  }
  const resolved = resolveUncachedConfigValue(projectDir, key, options);
  if (!options?.workflowContext && getConfigSnapshot() === undefined) {
    setCachedResolvedValue(projectDir, key, resolved.value);
  }
  return resolved;
}

export function resolveConfigValue<K extends ConfigParameterKey>(
  projectDir: string,
  key: K,
  options?: ResolveConfigOptions,
): LoadedConfig[K] {
  if (!credentialsByConfigKey.has(key)
    && !options?.workflowContext
    && getConfigSnapshot() === undefined
    && hasCachedResolvedValue(projectDir, key)) {
    return getCachedResolvedValue(projectDir, key) as LoadedConfig[K];
  }
  return resolveConfigValueWithSource(projectDir, key, options).value;
}

export function resolveConfigValues<K extends ConfigParameterKey>(
  projectDir: string,
  keys: readonly K[],
  options?: ResolveConfigOptions,
): Pick<LoadedConfig, K> {
  const result = {} as Pick<LoadedConfig, K>;
  for (const key of keys) {
    result[key] = resolveConfigValue(projectDir, key, options);
  }
  return result;
}

export function isDebugLoggingEnabled(
  projectDir: string,
  options?: ResolveConfigOptions,
): boolean {
  return isDebugLoggingConfigured(resolveConfigValue(projectDir, 'logging', options));
}

type TracedConfigState = {
  getOrigin(path: string): ProviderOptionsTraceOrigin;
  getFileValue(path: string): unknown;
  getFileOrigin(path: string): 'global' | 'local' | undefined;
};

type ConfigBaseUrlPath = 'codex.baseUrl' | 'claude.baseUrl' | 'deepseekHarness.baseUrl';

const CONFIG_BASE_URL_PATHS = [
  'codex.baseUrl',
  'claude.baseUrl',
  'deepseekHarness.baseUrl',
] as const satisfies readonly ConfigBaseUrlPath[];

function getConfigBaseUrl(
  providerOptions: StepProviderOptions | undefined,
  path: ConfigBaseUrlPath,
): string | undefined {
  if (path === 'codex.baseUrl') {
    return providerOptions?.codex?.baseUrl;
  }
  if (path === 'claude.baseUrl') {
    return providerOptions?.claude?.baseUrl;
  }
  return providerOptions?.deepseekHarness?.baseUrl;
}

function setConfigBaseUrl(
  providerOptions: StepProviderOptions | undefined,
  path: ConfigBaseUrlPath,
  value: string,
): StepProviderOptions {
  if (path === 'codex.baseUrl') {
    return {
      ...providerOptions,
      codex: {
        ...providerOptions?.codex,
        baseUrl: value,
      },
    };
  }
  if (path === 'claude.baseUrl') {
    return {
      ...providerOptions,
      claude: {
        ...providerOptions?.claude,
        baseUrl: value,
      },
    };
  }
  return {
    ...providerOptions,
    deepseekHarness: {
      ...providerOptions?.deepseekHarness,
      baseUrl: value,
    },
  };
}

function selectConfigBaseUrl(
  path: ConfigBaseUrlPath,
  project: StepProviderOptions | undefined,
  projectTrace: TracedConfigState,
  global: StepProviderOptions | undefined,
  globalTrace: TracedConfigState,
): { value: string; origin: ProviderOptionsTraceOrigin } | undefined {
  const projectValue = getConfigBaseUrl(project, path);
  const globalValue = getConfigBaseUrl(global, path);
  if (projectValue === undefined && globalValue === undefined) {
    return undefined;
  }

  const tracePath = toProviderOptionsTracePath(path);
  const projectOrigin = projectValue !== undefined ? projectTrace.getOrigin(tracePath) : 'default';
  const globalOrigin = globalValue !== undefined ? globalTrace.getOrigin(tracePath) : 'default';

  if (projectValue !== undefined && projectOrigin === 'local') {
    return { value: projectValue, origin: projectOrigin };
  }
  if (globalValue !== undefined && globalOrigin === 'global') {
    return { value: globalValue, origin: globalOrigin };
  }
  if (projectValue !== undefined) {
    return { value: projectValue, origin: projectOrigin };
  }
  if (globalValue !== undefined) {
    return { value: globalValue, origin: globalOrigin };
  }
  return undefined;
}

function mergeConfigProviderOptionsWithTrace(
  globalOptions: StepProviderOptions | undefined,
  globalTrace: TracedConfigState,
  projectOptions: StepProviderOptions | undefined,
  projectTrace: TracedConfigState,
): {
  value: StepProviderOptions | undefined;
  baseUrlOrigins: Partial<Record<ConfigBaseUrlPath, ProviderOptionsTraceOrigin>>;
} {
  let value = mergeProviderOptions(globalOptions, projectOptions);
  const baseUrlOrigins: Partial<Record<ConfigBaseUrlPath, ProviderOptionsTraceOrigin>> = {};

  for (const path of CONFIG_BASE_URL_PATHS) {
    const selected = selectConfigBaseUrl(path, projectOptions, projectTrace, globalOptions, globalTrace);
    if (selected !== undefined) {
      value = setConfigBaseUrl(value, path, selected.value);
      baseUrlOrigins[path] = selected.origin;
    }
  }

  return { value, baseUrlOrigins };
}

function resolveProviderOptionsSourceFromValues(
  providerOptions: StepProviderOptions | undefined,
  originResolver: ProviderOptionsOriginResolver,
): ProviderOptionsSource {
  const paths = getPresentProviderOptionPaths(providerOptions);
  let sawLocal = false;
  let sawGlobal = false;
  for (const path of paths) {
    const origin = originResolver(path);
    if (origin === 'env' || origin === 'cli') {
      return 'env';
    }
    if (origin === 'local') {
      sawLocal = true;
      continue;
    }
    if (origin === 'global') {
      sawGlobal = true;
    }
  }
  if (sawLocal) {
    return 'project';
  }
  if (sawGlobal) {
    return 'global';
  }
  return 'default';
}

function getProviderOptionsSource(trace: TracedConfigState): ConfigValueSource {
  let sawLocal = false;
  let sawGlobal = false;
  for (const path of PROVIDER_OPTIONS_TRACE_PATHS) {
    const origin = trace.getOrigin(path);
    if (origin === 'env') {
      return 'env';
    }
    if (origin === 'cli') {
      return 'env';
    }
    if (origin === 'local') {
      sawLocal = true;
      continue;
    }
    if (origin === 'global') {
      sawGlobal = true;
    }
  }
  if (sawLocal) {
    return 'project';
  }
  if (sawGlobal) {
    return 'global';
  }
  return 'default';
}

export function resolveProviderOptionsWithTrace(
  projectDir: string,
  codexSkillDefaults: CodexSkillDefaults = DEFAULT_CODEX_SKILLS,
): {
  value: LoadedConfig['providerOptions'];
  source: ProviderOptionsSource;
  originResolver: ProviderOptionsOriginResolver;
} {
  const project = loadProjectConfigCached(projectDir);
  const global = globalConfigModule.loadGlobalConfig();
  const preliminaryProviderOptions = mergeProviderOptions(global.providerOptions, project.providerOptions);
  const defaultProviderOptions = createDefaultProviderOptions(codexSkillDefaults);
  if (preliminaryProviderOptions === undefined) {
    return {
      value: defaultProviderOptions,
      source: 'default',
      originResolver: () => 'default',
    };
  }

  const projectTrace = loadProjectConfigTraceState(projectDir);
  const globalTrace = loadGlobalConfigTraceState();
  const {
    value: mergedProviderOptions,
    baseUrlOrigins,
  } = mergeConfigProviderOptionsWithTrace(
    global.providerOptions,
    globalTrace,
    project.providerOptions,
    projectTrace,
  );

  const originResolver: ProviderOptionsOriginResolver = (path: string) => {
    if (
      path === 'codex.baseUrl'
      || path === 'claude.baseUrl'
      || path === 'deepseekHarness.baseUrl'
    ) {
      const origin = baseUrlOrigins[path];
      if (origin !== undefined) {
        return origin;
      }
    }
    if (hasProviderOptionsPath(project.providerOptions, path)) {
      return projectTrace.getOrigin(toProviderOptionsTracePath(path));
    }
    if (hasProviderOptionsPath(global.providerOptions, path)) {
      return globalTrace.getOrigin(toProviderOptionsTracePath(path));
    }
    if (
      path === 'codex.skills'
      || path.startsWith('codex.skills.')
      || path === 'claude.skills'
      || path.startsWith('claude.skills.')
      || path === 'opencode.skills'
      || path.startsWith('opencode.skills.')
    ) {
      return 'default';
    }
    if (project.providerOptions !== undefined) {
      return projectTrace.getOrigin(toProviderOptionsTracePath(path));
    }
    if (global.providerOptions !== undefined) {
      return globalTrace.getOrigin(toProviderOptionsTracePath(path));
    }
    return 'default';
  };
  return {
    value: mergeProviderOptions(defaultProviderOptions, mergedProviderOptions),
    source: resolveProviderOptionsSourceFromValues(mergedProviderOptions, originResolver),
    originResolver,
  };
}

/** Resolve provider options for calls outside a workflow using the same origin-aware precedence. */
export function resolveNonWorkflowProviderOptions(
  projectDir: string,
  callOptions?: StepProviderOptions,
  codexSkillDefaults?: CodexSkillDefaults,
  resolvedProvider?: ProviderType,
): StepProviderOptions | undefined {
  const resolved = resolveProviderOptionsWithTrace(projectDir, codexSkillDefaults);
  const providerOptions = resolveEffectiveProviderOptions(
    resolved.source,
    resolved.originResolver,
    resolved.value,
    callOptions,
    undefined,
    resolvedProvider,
  );
  return providerOptions;
}
