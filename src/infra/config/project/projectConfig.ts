import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { stringify } from 'yaml';
import { ProjectConfigSchema } from '../../../core/models/index.js';
import { copyProjectResourcesToDir } from '../../resources/index.js';
import type { ProjectConfig } from '../types.js';
import type { TaktProviderConfigEntry } from '../../../core/models/config-types.js';
import {
  normalizeConfigProviderReference,
  type ConfigProviderReference,
} from '../providerReference.js';
import {
  normalizePipelineConfig,
  normalizeProviderProfiles,
  denormalizeProviderProfiles,
  denormalizeProviderOptions,
  denormalizePersonaProviders,
  denormalizeProviderRouting,
  normalizePersonaProviders,
  normalizeProviderRouting,
  normalizeTaktProviders,
  buildRawTaktProvidersOrThrow,
  normalizeAssistantConfig,
  denormalizeAssistantConfig,
  normalizeWorkflowOverrides,
  denormalizeWorkflowOverrides,
  normalizeRuntime,
  normalizeRateLimitFallback,
  normalizeAutoRoutingConfig,
  denormalizeAutoRoutingConfig,
  denormalizeRateLimitFallback,
  normalizeTelemetryConfig,
  denormalizeTelemetryConfig,
  denormalizeCacciaConfig,
  denormalizeMergeConfig,
} from '../configNormalizers.js';
import {
  resolveAliasedPreviewCount,
} from '../configKeyAliases.js';
import { invalidateResolvedConfigCache } from '../resolutionCache.js';
import { expandOptionalHomePath } from '../pathExpansion.js';
import { getProjectConfigDir, getProjectConfigPath } from './projectConfigPaths.js';
import {
  normalizeSubmodules,
  normalizeWithSubmodules,
  normalizeAnalytics,
  denormalizeAnalytics,
  normalizeWorkflowRuntimePreparePolicy,
  denormalizeWorkflowRuntimePreparePolicy,
  normalizeWorkflowCommandGatesPolicy,
  denormalizeWorkflowCommandGatesPolicy,
  normalizeWorkflowMachineChecksPolicy,
  denormalizeWorkflowMachineChecksPolicy,
  normalizeWorkflowSystemCommandsPolicy,
  denormalizeWorkflowSystemCommandsPolicy,
  normalizeWorkflowArpeggioPolicy,
  denormalizeWorkflowArpeggioPolicy,
  normalizeSyncConflictResolver,
  denormalizeSyncConflictResolver,
  normalizeWorkflowMcpServers,
  denormalizeWorkflowMcpServers,
} from './projectConfigTransforms.js';
import {
  denormalizeObservabilityConfig,
  normalizeObservabilityConfig,
} from '../observabilityConfig.js';
import { loadProjectConfigTrace, type ConfigTrace } from '../traced/tracedConfigLoader.js';
import { PROVIDER_OPTIONS_FILE_PREFERRED_ENV_PATHS } from '../providerOptionsContract.js';
import { getCachedProjectConfigTrace, setCachedProjectConfigTrace } from '../resolutionCache.js';
import { assertValidConfig } from '../configValidation.js';
import { getProjectConfigSnapshot } from '../configSnapshot.js';
import {
  omitDeprecatedAssistantGherkin,
  warnDeprecatedAssistantGherkin,
} from '../deprecatedAssistantConfig.js';

export type { ProjectConfig as ProjectLocalConfig } from '../types.js';

type ProviderType = NonNullable<ProjectConfig['provider']>;
type RawProviderReference = ConfigProviderReference<ProviderType>;

/** Load project configuration with provenance, validating it before normalizing provider options. */
export function loadProjectConfig(projectDir: string): ProjectConfig {
  const snapshot = getProjectConfigSnapshot(projectDir);
  if (snapshot !== undefined) return snapshot.project;
  const configPath = getProjectConfigPath(projectDir);
  const loadedTrace = loadProjectConfigTrace(
    configPath,
    PROVIDER_OPTIONS_FILE_PREFERRED_ENV_PATHS,
  );
  setCachedProjectConfigTrace(projectDir, loadedTrace.trace);
  return normalizeProjectConfig(configPath, loadedTrace);
}

export function readProjectConfigSource(configPath: string, content?: string): { config: ProjectConfig; trace: ConfigTrace } {
  const loadedTrace = loadProjectConfigTrace(configPath, PROVIDER_OPTIONS_FILE_PREFERRED_ENV_PATHS, content);
  return { config: normalizeProjectConfig(configPath, loadedTrace), trace: loadedTrace.trace };
}

function normalizeProjectConfig(configPath: string, loadedTrace: ReturnType<typeof loadProjectConfigTrace>): ProjectConfig {
  const parsedWithoutLegacy = omitDeprecatedAssistantGherkin(loadedTrace.parsedConfig);
  const rawWithoutLegacy = omitDeprecatedAssistantGherkin(loadedTrace.rawConfig);
  if (parsedWithoutLegacy.ignored || rawWithoutLegacy.ignored) {
    warnDeprecatedAssistantGherkin();
  }
  const parsedConfig = parsedWithoutLegacy.config;
  const rawConfig = rawWithoutLegacy.config;
  const { trace } = loadedTrace;
  assertValidConfig(ProjectConfigSchema, parsedConfig, configPath, true);
  assertValidConfig(ProjectConfigSchema, rawConfig, configPath);
  const parsedConfigResult = ProjectConfigSchema.parse(rawConfig);

  const {
    language,
    provider,
    model,
    allow_git_hooks,
    allow_git_filters,
    auto_pr,
    draft_pr,
    vcs_provider,
    base_branch,
    submodules,
    with_submodules,
    provider_options,
    auto_routing,
    analytics,
    telemetry,
    pipeline,
    caccia,
    pr_summary,
    merge,
    assistant,
    manager,
    takt_providers,
    persona_providers,
    provider_routing,
    branch_name_strategy,
    minimal_output,
    concurrency,
    task_poll_interval_ms,
    runtime,
    rate_limit_fallback,
    sync_project_local_takt_on_retry,
    auto_requeue_max_attempts,
    ignore_exceed,
    sync_conflict_resolver,
    observability,
  } = parsedConfigResult;
  const projectProviderOptionsPolicy = {
    baseUrlTrust: 'local-loopback-only' as const,
    getOrigin: trace.getOrigin,
  };
  const normalizedProvider = normalizeConfigProviderReference(
    provider as RawProviderReference,
    model as string | undefined,
    provider_options as Record<string, unknown> | undefined,
    {
      ...projectProviderOptionsPolicy,
      pathPrefix: 'provider_options',
    },
  );
  const normalizedSubmodules = normalizeSubmodules(submodules);
  const normalizedWithSubmodules = normalizeWithSubmodules(with_submodules);
  const effectiveWithSubmodules = normalizedSubmodules === undefined ? normalizedWithSubmodules : undefined;
  const normalizedPipeline = normalizePipelineConfig(
    pipeline as { default_branch_prefix?: string; commit_message_template?: string; pr_body_template?: string } | undefined,
  );
  const normalizedPersonaProviders = normalizePersonaProviders(
    persona_providers as Record<string, string | {
      type?: string;
      provider?: string;
      model?: string;
      provider_options?: Record<string, unknown>;
    }> | undefined,
    projectProviderOptionsPolicy,
  );
  const normalizedProviderRouting = normalizeProviderRouting(
    provider_routing as {
      personas?: Record<string, string | { type?: string; provider?: string; model?: string; provider_options?: Record<string, unknown> }>;
      tags?: Record<string, string | { type?: string; provider?: string; model?: string; provider_options?: Record<string, unknown> }>;
      steps?: Record<string, string | { type?: string; provider?: string; model?: string; provider_options?: Record<string, unknown> }>;
    } | undefined,
    projectProviderOptionsPolicy,
  );
  const analyticsConfig = normalizeAnalytics(analytics as Record<string, unknown> | undefined);
  const normalizedTaktProviders = normalizeTaktProviders(
    takt_providers as {
      assistant?: {
        provider?: TaktProviderConfigEntry['provider'];
        model?: string;
      };
      selector?: {
        provider?: TaktProviderConfigEntry['provider'];
        model?: string;
        provider_options?: Record<string, unknown>;
      };
    } | undefined,
    {
      ...projectProviderOptionsPolicy,
      pathPrefix: 'takt_providers.selector.provider_options',
    },
  );

  return {
    language: language as ProjectConfig['language'],
    pipeline: normalizedPipeline,
    caccia,
    prSummary: pr_summary,
    merge,
    assistant: normalizeAssistantConfig(assistant),
    manager: manager === undefined ? undefined : { permission: manager.permission, providerPermissions: manager.provider_permissions, patrolInterval: manager.patrol_interval, refreshIntervalMs: manager.refresh_interval_ms, autoRun: manager.auto_run, preserveGoalWorktree: manager.preserve_goal_worktree, workflows: manager.workflows, runtimeAssignments: manager.runtime_assignments, mainMerge: manager.main_merge, finalReview: manager.final_review, notifications: manager.notifications,
      goalPrPushAuth: manager.goal_pr_push_auth,
      slack: manager.slack === undefined ? undefined : { channelId: manager.slack.channel_id } },
    taktProviders: normalizedTaktProviders,
    personaProviders: normalizedPersonaProviders,
    providerRouting: normalizedProviderRouting,
    branchNameStrategy: branch_name_strategy as ProjectConfig['branchNameStrategy'],
    minimalOutput: minimal_output as boolean | undefined,
    concurrency: concurrency as number | undefined,
    taskPollIntervalMs: task_poll_interval_ms as number | undefined,
    interactivePreviewSteps: resolveAliasedPreviewCount(parsedConfigResult as Record<string, unknown>),
    syncProjectLocalTaktOnRetry: sync_project_local_takt_on_retry as boolean | undefined,
    autoRequeueMaxAttempts: auto_requeue_max_attempts as number | undefined,
    ignoreExceed: ignore_exceed as boolean | undefined,
    allowGitHooks: allow_git_hooks as boolean | undefined,
    allowGitFilters: allow_git_filters as boolean | undefined,
    autoPr: auto_pr as boolean | undefined,
    draftPr: draft_pr as boolean | undefined,
    vcsProvider: vcs_provider as ProjectConfig['vcsProvider'],
    baseBranch: base_branch as string | undefined,
    submodules: normalizedSubmodules,
    withSubmodules: effectiveWithSubmodules,
    analytics: analyticsConfig ? {
      ...analyticsConfig,
      eventsPath: expandOptionalHomePath(analyticsConfig.eventsPath),
    } : undefined,
    telemetry: normalizeTelemetryConfig(telemetry),
    observability: normalizeObservabilityConfig(observability),
    provider: normalizedProvider.provider,
    model: normalizedProvider.model,
    providerOptions: normalizedProvider.providerOptions,
    autoRouting: normalizeAutoRoutingConfig(auto_routing, projectProviderOptionsPolicy),
    rateLimitFallback: normalizeRateLimitFallback(rate_limit_fallback),
    providerProfiles: normalizeProviderProfiles(
      parsedConfigResult.provider_profiles as Record<string, {
        default_permission_mode: 'readonly' | 'edit' | 'full';
        step_permission_overrides?: Record<string, string>;
      }> | undefined,
    ),
    workflowOverrides: normalizeWorkflowOverrides(parsedConfigResult.workflow_overrides),
    runtime: normalizeRuntime(runtime),
    workflowRuntimePrepare: normalizeWorkflowRuntimePreparePolicy(parsedConfigResult.workflow_runtime_prepare),
    workflowCommandGates: normalizeWorkflowCommandGatesPolicy(parsedConfigResult.workflow_command_gates),
    workflowMachineChecks: normalizeWorkflowMachineChecksPolicy(parsedConfigResult.workflow_machine_checks),
    workflowSystemCommands: normalizeWorkflowSystemCommandsPolicy(parsedConfigResult.workflow_system_commands),
    workflowArpeggio: normalizeWorkflowArpeggioPolicy(parsedConfigResult.workflow_arpeggio),
    syncConflictResolver: normalizeSyncConflictResolver(sync_conflict_resolver),
    workflowMcpServers: normalizeWorkflowMcpServers(parsedConfigResult.workflow_mcp_servers),
  };
}

export function loadProjectConfigTraceState(projectDir: string): ConfigTrace {
  const snapshot = getProjectConfigSnapshot(projectDir);
  if (snapshot !== undefined) return snapshot.projectTrace;
  const cached = getCachedProjectConfigTrace(projectDir);
  if (cached) {
    return cached;
  }
  loadProjectConfig(projectDir);
  const trace = getCachedProjectConfigTrace(projectDir);
  if (!trace) {
    throw new Error(`Project config trace is not available for ${projectDir}`);
  }
  return trace;
}

export function saveProjectConfig(projectDir: string, config: ProjectConfig): void {
  const configDir = getProjectConfigDir(projectDir);
  const configPath = getProjectConfigPath(projectDir);
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true });
  }
  copyProjectResourcesToDir(configDir);

  const savePayload: Record<string, unknown> = { ...config };
  const normalizedSubmodules = normalizeSubmodules(config.submodules);

  const rawAnalytics = denormalizeAnalytics(config.analytics);
  if (rawAnalytics) {
    savePayload.analytics = rawAnalytics;
  } else {
    delete savePayload.analytics;
  }

  const rawTelemetry = denormalizeTelemetryConfig(config.telemetry);
  if (rawTelemetry) {
    savePayload.telemetry = rawTelemetry;
  } else {
    delete savePayload.telemetry;
  }

  const rawAutoRouting = denormalizeAutoRoutingConfig(config.autoRouting);
  if (rawAutoRouting) {
    savePayload.auto_routing = rawAutoRouting;
  } else {
    delete savePayload.auto_routing;
  }


  const rawObservability = denormalizeObservabilityConfig(config.observability);
  if (rawObservability) {
    savePayload.observability = rawObservability;
  } else {
    delete savePayload.observability;
  }

  const rawProfiles = denormalizeProviderProfiles(config.providerProfiles);
  if (rawProfiles && Object.keys(rawProfiles).length > 0) {
    savePayload.provider_profiles = rawProfiles;
  } else {
    delete savePayload.provider_profiles;
  }
  const rawProviderOptions = denormalizeProviderOptions(config.providerOptions);
  if (rawProviderOptions) {
    savePayload.provider_options = rawProviderOptions;
  } else {
    delete savePayload.provider_options;
  }
  const rawRateLimitFallback = denormalizeRateLimitFallback(config.rateLimitFallback);
  if (rawRateLimitFallback) {
    savePayload.rate_limit_fallback = rawRateLimitFallback;
  } else {
    delete savePayload.rate_limit_fallback;
  }
  for (const [camel, snake] of [['language', 'language'], ['autoPr', 'auto_pr'], ['draftPr', 'draft_pr'], ['allowGitHooks', 'allow_git_hooks'], ['allowGitFilters', 'allow_git_filters'], ['vcsProvider', 'vcs_provider'], ['baseBranch', 'base_branch'], ['branchNameStrategy', 'branch_name_strategy'], ['minimalOutput', 'minimal_output'], ['taskPollIntervalMs', 'task_poll_interval_ms'], ['interactivePreviewSteps', 'interactive_preview_steps'], ['syncProjectLocalTaktOnRetry', 'sync_project_local_takt_on_retry'], ['autoRequeueMaxAttempts', 'auto_requeue_max_attempts'], ['ignoreExceed', 'ignore_exceed'], ['concurrency', 'concurrency']] as const) {
    if (config[camel] !== undefined) savePayload[snake] = config[camel];
  }
  delete savePayload.pipeline;
  if (config.pipeline) {
    const pr: Record<string, unknown> = {};
    if (config.pipeline.defaultBranchPrefix !== undefined) pr.default_branch_prefix = config.pipeline.defaultBranchPrefix;
    if (config.pipeline.commitMessageTemplate !== undefined) pr.commit_message_template = config.pipeline.commitMessageTemplate;
    if (config.pipeline.prBodyTemplate !== undefined) pr.pr_body_template = config.pipeline.prBodyTemplate;
    if (Object.keys(pr).length > 0) savePayload.pipeline = pr;
  }
  delete savePayload.prSummary;
  if (config.prSummary !== undefined) savePayload.pr_summary = config.prSummary;
  delete savePayload.caccia;
  delete savePayload.manager;
  if (config.manager !== undefined) {
    savePayload.manager = { permission: config.manager.permission, provider_permissions: config.manager.providerPermissions, patrol_interval: config.manager.patrolInterval, refresh_interval_ms: config.manager.refreshIntervalMs, auto_run: config.manager.autoRun, preserve_goal_worktree: config.manager.preserveGoalWorktree, workflows: config.manager.workflows, runtime_assignments: config.manager.runtimeAssignments, main_merge: config.manager.mainMerge, final_review: config.manager.finalReview, notifications: config.manager.notifications,
      goal_pr_push_auth: config.manager.goalPrPushAuth,
      slack: config.manager.slack === undefined ? undefined : { channel_id: config.manager.slack.channelId } };
  }
  delete savePayload.merge;
  const rawMerge = denormalizeMergeConfig(config.merge);
  if (rawMerge !== undefined) savePayload.merge = rawMerge;
  const rawCaccia = denormalizeCacciaConfig(config.caccia);
  if (rawCaccia !== undefined) {
    savePayload.caccia = rawCaccia;
  }
  const rawPersonaProviders = denormalizePersonaProviders(config.personaProviders);
  if (rawPersonaProviders && Object.keys(rawPersonaProviders).length > 0) {
    savePayload.persona_providers = rawPersonaProviders;
  } else {
    delete savePayload.persona_providers;
  }
  const rawProviderRouting = denormalizeProviderRouting(config.providerRouting);
  if (rawProviderRouting) {
    savePayload.provider_routing = rawProviderRouting;
  } else {
    delete savePayload.provider_routing;
  }
  const rawTaktProviders = buildRawTaktProvidersOrThrow(config.taktProviders, {
    baseUrlTrust: 'loopback-only',
    pathPrefix: 'takt_providers.selector.provider_options',
  });
  if (rawTaktProviders) {
    savePayload.takt_providers = rawTaktProviders;
  } else {
    delete savePayload.takt_providers;
  }
  const rawAssistant = denormalizeAssistantConfig(config.assistant);
  if (rawAssistant) {
    savePayload.assistant = rawAssistant;
  } else {
    delete savePayload.assistant;
  }
  if (normalizedSubmodules !== undefined) {
    savePayload.submodules = normalizedSubmodules;
    delete savePayload.with_submodules;
  } else {
    delete savePayload.submodules;
    if (config.withSubmodules !== undefined) {
      savePayload.with_submodules = config.withSubmodules;
    } else {
      delete savePayload.with_submodules;
    }
  }
  for (const k of ['providerProfiles', 'providerOptions', 'autoRouting', 'rateLimitFallback', 'autoPr', 'draftPr', 'allowGitHooks', 'allowGitFilters', 'vcsProvider', 'baseBranch', 'withSubmodules', 'branchNameStrategy', 'minimalOutput', 'taskPollIntervalMs', 'interactivePreviewSteps', 'syncProjectLocalTaktOnRetry', 'autoRequeueMaxAttempts', 'ignoreExceed', 'personaProviders', 'providerRouting', 'taktProviders', 'workflowRuntimePrepare', 'workflowCommandGates', 'workflowMachineChecks', 'workflowSystemCommands', 'workflowArpeggio', 'syncConflictResolver', 'workflowMcpServers'] as const) {
    delete savePayload[k];
  }

  const rawWorkflowOverrides = denormalizeWorkflowOverrides(config.workflowOverrides);
  if (rawWorkflowOverrides) {
    savePayload.workflow_overrides = rawWorkflowOverrides;
  }
  delete savePayload.workflowOverrides;

  const normalizedRuntime = normalizeRuntime(config.runtime);
  if (normalizedRuntime) {
    savePayload.runtime = normalizedRuntime;
  } else {
    delete savePayload.runtime;
  }
  for (const [key, raw] of [['workflow_runtime_prepare', denormalizeWorkflowRuntimePreparePolicy(config.workflowRuntimePrepare)], ['workflow_command_gates', denormalizeWorkflowCommandGatesPolicy(config.workflowCommandGates)], ['workflow_machine_checks', denormalizeWorkflowMachineChecksPolicy(config.workflowMachineChecks)], ['workflow_system_commands', denormalizeWorkflowSystemCommandsPolicy(config.workflowSystemCommands)], ['workflow_arpeggio', denormalizeWorkflowArpeggioPolicy(config.workflowArpeggio)], ['sync_conflict_resolver', denormalizeSyncConflictResolver(config.syncConflictResolver)], ['workflow_mcp_servers', denormalizeWorkflowMcpServers(config.workflowMcpServers)]] as const) {
    if (raw) { savePayload[key] = raw; } else { delete savePayload[key]; }
  }

  const content = stringify(savePayload, { indent: 2 });
  writeFileSync(configPath, content, 'utf-8');
  invalidateResolvedConfigCache(projectDir);
}

export function updateProjectConfig<K extends keyof ProjectConfig>(projectDir: string, key: K, value: ProjectConfig[K]): void {
  const config = loadProjectConfig(projectDir);
  config[key] = value;
  saveProjectConfig(projectDir, config);
}
