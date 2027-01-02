import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { GlobalConfigSchema } from '../../../core/models/index.js';
import { assertValidConfig } from '../configValidation.js';
import type { GlobalConfig, TaktProviderConfigEntry } from '../../../core/models/config-types.js';
import {
  normalizeConfigProviderReference,
  type ConfigProviderReference,
} from '../providerReference.js';
import {
  normalizeProviderProfiles,
  normalizeWorkflowOverrides,
  normalizePipelineConfig,
  normalizePersonaProviders,
  normalizeProviderRouting,
  normalizeTaktProviders,
  buildRawTaktProvidersOrThrow,
  normalizeRuntime,
  normalizeRateLimitFallback,
  normalizeAutoRoutingConfig,
  normalizeTelemetryConfig,
  normalizeAssistantConfig,
} from '../configNormalizers.js';
import {
  resolveAliasedPreviewCount,
} from '../configKeyAliases.js';
import { normalizeObservabilityConfig } from '../observabilityConfig.js';
import { credentialAt, PROVIDER_CREDENTIAL_FIELDS } from '../credentials.js';
import { getGlobalConfigPath } from '../paths.js';
import { invalidateAllResolvedConfigCache } from '../resolutionCache.js';
import { getConfigSnapshot } from '../configSnapshot.js';
import { validateProviderModelRequirements } from '../providerModelRequirements.js';
import { expandOptionalHomePath } from '../pathExpansion.js';
import { sanitizeConfigValue } from './globalConfigLegacyMigration.js';
import { serializeGlobalConfig } from './globalConfigSerializer.js';
import { loadGlobalConfigTrace, type ConfigTrace } from '../traced/tracedConfigLoader.js';
import { PROVIDER_OPTIONS_FILE_PREFERRED_ENV_PATHS } from '../providerOptionsContract.js';
import {
  omitDeprecatedAssistantGherkin,
  warnDeprecatedAssistantGherkin,
} from '../deprecatedAssistantConfig.js';
import { readGlobalConfigForSave, withManagerGithubAccountsLockSync } from './managerGithubAccountsSync.js';
import { registerGlobalConfigCacheInvalidator } from './globalConfigCache.js';
import { writeFileAtomic } from '../../../shared/utils/atomic-file.js';
import { PrivateFileCapacityError } from '../../daemon/privateFile.js';
import { maxManagerGithubConfigBytes } from './managerGithubAccountConfig.js';
export { validateCliPath } from './cliPathValidator.js';
export { invalidateGlobalConfigCache } from './globalConfigCache.js';

function getRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function configWriteTarget(configPath: string): string {
  let entry;
  try { entry = lstatSync(configPath); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return configPath;
    throw error;
  }
  if (!entry.isSymbolicLink()) return configPath;
  try { return realpathSync(configPath); }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    const target = readlinkSync(configPath);
    return isAbsolute(target) ? target : resolve(dirname(configPath), target);
  }
}

function writeGlobalConfigAtomically(configPath: string, content: string): void {
  const target = configWriteTarget(configPath);
  if (Buffer.byteLength(content, 'utf8') > maxManagerGithubConfigBytes) {
    throw new PrivateFileCapacityError(`Daemon configuration exceeds capacity: ${target}`);
  }
  const existing = statSync(target, { throwIfNoEntry: false });
  const mode = existing === undefined ? 0o600 : existing.mode & 0o777;
  writeFileAtomic(target, content, mode);
}

type ProviderType = NonNullable<GlobalConfig['provider']>;
type RawProviderReference = ConfigProviderReference<ProviderType>;
export class GlobalConfigManager {
  private static instance: GlobalConfigManager | null = null;
  private cachedConfig: GlobalConfig | null = null;
  private cachedTrace: ConfigTrace | null = null;
  private constructor() {}

  static getInstance(): GlobalConfigManager {
    if (!GlobalConfigManager.instance) {
      GlobalConfigManager.instance = new GlobalConfigManager();
    }
    return GlobalConfigManager.instance;
  }

  static resetInstance(): void {
    GlobalConfigManager.instance = null;
  }

  invalidateCache(): void {
    this.cachedConfig = null;
    this.cachedTrace = null;
  }

  load(): GlobalConfig {
    if (this.cachedConfig !== null) {
      return this.cachedConfig;
    }
    const { config, trace } = GlobalConfigManager.readSource(getGlobalConfigPath());
    this.cachedConfig = config;
    this.cachedTrace = trace;
    return config;
  }

  static readSource(configPath: string, content?: string): { config: GlobalConfig; trace: ConfigTrace } {
    const loadedTrace = loadGlobalConfigTrace(
      configPath,
      (value: unknown) => {
        if (value == null) {
          return value;
        }
        const sanitized = getRecord(sanitizeConfigValue(value, 'config'));
        if (!sanitized) {
          throw new Error('Configuration error: ~/.takt/config.yaml must be a YAML object.');
        }
        return sanitized;
      },
      PROVIDER_OPTIONS_FILE_PREFERRED_ENV_PATHS,
      content,
    );
    const parsedWithoutLegacy = omitDeprecatedAssistantGherkin(loadedTrace.parsedConfig);
    const rawWithoutLegacy = omitDeprecatedAssistantGherkin(loadedTrace.rawConfig);
    if (parsedWithoutLegacy.ignored || rawWithoutLegacy.ignored) {
      warnDeprecatedAssistantGherkin();
    }
    const parsedConfig = parsedWithoutLegacy.config;
    const rawConfig = rawWithoutLegacy.config;
    const { trace } = loadedTrace;
    assertValidConfig(GlobalConfigSchema, parsedConfig, configPath, true);
    assertValidConfig(GlobalConfigSchema, rawConfig, configPath, true);
    const parsed = GlobalConfigSchema.parse(rawConfig);
    const normalizedProvider = normalizeConfigProviderReference(
      parsed.provider as RawProviderReference,
      parsed.model,
      parsed.provider_options as Record<string, unknown> | undefined,
      { getOrigin: trace.getOrigin },
    );
    const config: GlobalConfig = {
      language: parsed.language,
      provider: normalizedProvider.provider,
      model: normalizedProvider.model,
      autoRouting: normalizeAutoRoutingConfig(parsed.auto_routing),
      logging: parsed.logging ? {
        level: parsed.logging.level,
        trace: parsed.logging.trace,
        debug: parsed.logging.debug,
        providerEvents: parsed.logging.provider_events,
        usageEvents: parsed.logging.usage_events,
      } : undefined,
      analytics: parsed.analytics ? {
        enabled: parsed.analytics.enabled,
        eventsPath: expandOptionalHomePath(parsed.analytics.events_path),
        retentionDays: parsed.analytics.retention_days,
      } : undefined,
      telemetry: normalizeTelemetryConfig(parsed.telemetry),
      observability: normalizeObservabilityConfig(parsed.observability),
      worktreeDir: expandOptionalHomePath(parsed.worktree_dir),
      allowGitHooks: parsed.allow_git_hooks,
      allowGitFilters: parsed.allow_git_filters,
      vcsProvider: parsed.vcs_provider as GlobalConfig['vcsProvider'],
      autoPr: parsed.auto_pr,
      draftPr: parsed.draft_pr,
      disabledBuiltins: parsed.disabled_builtins,
      enableBuiltinWorkflows: parsed.enable_builtin_workflows,
      anthropicApiKey: parsed.anthropic_api_key,
      openaiApiKey: parsed.openai_api_key,
      geminiApiKey: parsed.gemini_api_key,
      googleApiKey: parsed.google_api_key,
      groqApiKey: parsed.groq_api_key,
      openrouterApiKey: parsed.openrouter_api_key,
      codexCliPath: expandOptionalHomePath(parsed.codex_cli_path),
      claudeCliPath: expandOptionalHomePath(parsed.claude_cli_path),
      cursorCliPath: expandOptionalHomePath(parsed.cursor_cli_path),
      copilotCliPath: expandOptionalHomePath(parsed.copilot_cli_path),
      kiroCliPath: expandOptionalHomePath(parsed.kiro_cli_path),
      devinCliPath: expandOptionalHomePath(parsed.devin_cli_path),
      copilotGithubToken: parsed.copilot_github_token,
      kiroApiKey: parsed.kiro_api_key,
      opencodeApiKey: parsed.opencode_api_key,
      cursorApiKey: parsed.cursor_api_key,
      bookmarksFile: expandOptionalHomePath(parsed.bookmarks_file),
      workflowCategoriesFile: expandOptionalHomePath(parsed.workflow_categories_file),
      providerOptions: normalizedProvider.providerOptions,
      rateLimitFallback: normalizeRateLimitFallback(parsed.rate_limit_fallback),
      providerProfiles: normalizeProviderProfiles(
        parsed.provider_profiles as Record<string, {
          default_permission_mode: 'readonly' | 'edit' | 'full';
          step_permission_overrides?: Record<string, string>;
        }> | undefined,
      ),
      runtime: normalizeRuntime(parsed.runtime),
      workflowRuntimePrepare: parsed.workflow_runtime_prepare ? {
        customScripts: parsed.workflow_runtime_prepare.custom_scripts,
      } : undefined,
      workflowCommandGates: parsed.workflow_command_gates ? {
        customScripts: parsed.workflow_command_gates.custom_scripts,
      } : undefined,
      workflowMachineChecks: parsed.workflow_machine_checks ? {
        customScripts: parsed.workflow_machine_checks.custom_scripts,
      } : undefined,
      workflowSystemCommands: parsed.workflow_system_commands ? {
        customScripts: parsed.workflow_system_commands.custom_scripts,
      } : undefined,
      workflowArpeggio: parsed.workflow_arpeggio ? {
        customDataSourceModules: parsed.workflow_arpeggio.custom_data_source_modules,
        customMergeInlineJs: parsed.workflow_arpeggio.custom_merge_inline_js,
        customMergeFiles: parsed.workflow_arpeggio.custom_merge_files,
      } : undefined,
      syncConflictResolver: parsed.sync_conflict_resolver ? {
        autoApproveTools: parsed.sync_conflict_resolver.auto_approve_tools,
      } : undefined,
      workflowMcpServers: parsed.workflow_mcp_servers ? {
        stdio: parsed.workflow_mcp_servers.stdio,
        sse: parsed.workflow_mcp_servers.sse,
        http: parsed.workflow_mcp_servers.http,
      } : undefined,
      preventSleep: parsed.prevent_sleep,
      notificationSound: parsed.notification_sound,
      notificationSoundEvents: parsed.notification_sound_events ? {
        iterationLimit: parsed.notification_sound_events.iteration_limit as boolean | undefined,
        workflowComplete: parsed.notification_sound_events.workflow_complete as boolean | undefined,
        workflowAbort: parsed.notification_sound_events.workflow_abort as boolean | undefined,
        runComplete: parsed.notification_sound_events.run_complete as boolean | undefined,
        runAbort: parsed.notification_sound_events.run_abort as boolean | undefined,
      } : undefined,
      autoFetch: parsed.auto_fetch,
      baseBranch: parsed.base_branch,
      workflowOverrides: normalizeWorkflowOverrides(parsed.workflow_overrides),
      // Project-local keys (also accepted in global config)
      pipeline: normalizePipelineConfig(
        parsed.pipeline as { default_branch_prefix?: string; commit_message_template?: string; pr_body_template?: string } | undefined,
      ),
      caccia: parsed.caccia,
      prSummary: parsed.pr_summary,
      daemon: parsed.daemon === undefined ? undefined : {
        managerGithubAccounts: parsed.daemon.manager_github_accounts,
        remoteWorker: parsed.daemon.remote_worker === undefined ? undefined : {
          host: parsed.daemon.remote_worker.host,
          port: parsed.daemon.remote_worker.port,
          credentials: parsed.daemon.remote_worker.credentials,
          excludeRepositories: parsed.daemon.remote_worker.exclude_repositories,
        },
        builtinWorker: parsed.daemon.builtin_worker === undefined ? undefined : {
          concurrency: parsed.daemon.builtin_worker.concurrency,
        },
      },
      director: parsed.director === undefined ? undefined : {
        slack: parsed.director.slack === undefined ? undefined : {
          channelId: parsed.director.slack.channel_id, allowedUserIds: parsed.director.slack.allowed_user_ids,
        },
      },
      manager: parsed.manager === undefined ? undefined : {
        permission: parsed.manager.permission, providerPermissions: parsed.manager.provider_permissions,
        patrolInterval: parsed.manager.patrol_interval, refreshIntervalMs: parsed.manager.refresh_interval_ms, autoRun: parsed.manager.auto_run, preserveGoalWorktree: parsed.manager.preserve_goal_worktree, workflows: parsed.manager.workflows, runtimeAssignments: parsed.manager.runtime_assignments, mainMerge: parsed.manager.main_merge, finalReview: parsed.manager.final_review, notifications: parsed.manager.notifications,
        slack: parsed.manager.slack === undefined ? undefined : { allowedUserIds: parsed.manager.slack.allowed_user_ids },
      },
      merge: parsed.merge,
      assistant: normalizeAssistantConfig(parsed.assistant),
      taktProviders: normalizeTaktProviders(
        parsed.takt_providers as {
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
      ),
      personaProviders: normalizePersonaProviders(
        parsed.persona_providers as Record<string, string | {
          type?: string;
          provider?: string;
          model?: string;
          provider_options?: Record<string, unknown>;
        }> | undefined,
      ),
      providerRouting: normalizeProviderRouting(
        parsed.provider_routing as {
          personas?: Record<string, string | { type?: string; provider?: string; model?: string; provider_options?: Record<string, unknown> }>;
          tags?: Record<string, string | { type?: string; provider?: string; model?: string; provider_options?: Record<string, unknown> }>;
          steps?: Record<string, string | { type?: string; provider?: string; model?: string; provider_options?: Record<string, unknown> }>;
        } | undefined,
      ),
      branchNameStrategy: parsed.branch_name_strategy as GlobalConfig['branchNameStrategy'],
      minimalOutput: parsed.minimal_output as boolean | undefined,
      concurrency: parsed.concurrency as number | undefined,
      taskPollIntervalMs: parsed.task_poll_interval_ms as number | undefined,
      interactivePreviewSteps: resolveAliasedPreviewCount(parsed as Record<string, unknown>),
      syncProjectLocalTaktOnRetry: parsed.sync_project_local_takt_on_retry as boolean | undefined,
      autoRequeueMaxAttempts: parsed.auto_requeue_max_attempts as number | undefined,
      ignoreExceed: parsed.ignore_exceed as boolean | undefined,
    };
    validateProviderModelRequirements(config.provider, config.model);
    return { config, trace };
  }

  getTrace(): ConfigTrace {
    if (this.cachedTrace !== null) {
      return this.cachedTrace;
    }
    this.load();
    if (this.cachedTrace === null) {
      throw new Error('Global config trace is not available');
    }
    return this.cachedTrace;
  }

  save(config: GlobalConfig): void {
    const configPath = getGlobalConfigPath();
    withManagerGithubAccountsLockSync(dirname(configPath), () => {
      const raw = serializeGlobalConfig(config);
      const previous = readGlobalConfigForSave(dirname(configPath));
      for (const [key] of Object.values(PROVIDER_CREDENTIAL_FIELDS)) {
        const stored = credentialAt(previous?.raw, [key]);
        if (typeof stored === 'string') raw[key] = stored;
      }
      const accounts = previous?.daemon.manager_github_accounts ?? {};
      const daemon = getRecord(raw.daemon) ?? {};
      if (Object.keys(accounts).length === 0) delete daemon.manager_github_accounts;
      else daemon.manager_github_accounts = accounts;
      if (raw.daemon !== undefined || Object.keys(daemon).length > 0) raw.daemon = daemon;

      const rawTaktProviders = buildRawTaktProvidersOrThrow(config.taktProviders);
      if (rawTaktProviders) raw.takt_providers = rawTaktProviders;
      writeGlobalConfigAtomically(configPath, stringifyYaml(raw));
      this.invalidateCache();
      invalidateAllResolvedConfigCache();
    });
  }
}

registerGlobalConfigCacheInvalidator(() => {
  GlobalConfigManager.getInstance().invalidateCache();
  invalidateAllResolvedConfigCache();
});

export function loadGlobalConfig(): GlobalConfig {
  const snapshot = getConfigSnapshot();
  if (snapshot !== undefined) return snapshot.global;
  return GlobalConfigManager.getInstance().load();
}

export function saveGlobalConfig(config: GlobalConfig): void {
  GlobalConfigManager.getInstance().save(config);
}

export function loadGlobalConfigTraceState(): ConfigTrace {
  const snapshot = getConfigSnapshot();
  if (snapshot !== undefined) return snapshot.globalTrace;
  return GlobalConfigManager.getInstance().getTrace();
}
