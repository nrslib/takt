/**
 * Configuration types (global and project)
 *
 * 3-layer model:
 *   ProjectConfig  — .takt/config.yaml (project-level)
 *   GlobalConfig   — ~/.takt/config.yaml (user-level, superset of ProjectConfig)
 *   LoadedConfig   — resolved values with NonNullable defaults (defined in resolvedConfig.ts)
 */

import type { ProviderType } from '../../shared/types/provider.js';
import type { PermissionMode } from './types.js';
import type { QualityGate, RateLimitFallbackConfig, StepProviderOptions, WorkflowRuntimeConfig } from './workflow-types.js';
import type { MachineCheckReference } from './machine-check-types.js';
import type { ProviderPermissionProfiles } from './provider-profiles.js';
import type { VcsProviderType } from './vcs-types.js';

export type RoutingTier = 'high' | 'medium' | 'low';
export const MANAGER_NOTIFICATION_KINDS = ['question', 'awaiting_merge', 'completed', 'progress', 'blocked', 'custom'] as const;
export type ManagerNotificationKind = typeof MANAGER_NOTIFICATION_KINDS[number];
export type ManagerNotifications = Partial<Record<ManagerNotificationKind, boolean>>;
export type ManagerPermission = 'auto' | 'full';
export const MAIN_MERGE_MODES = ['approve', 'auto', 'branch', 'local'] as const;
export type MainMergeMode = typeof MAIN_MERGE_MODES[number];
export const GOAL_PR_PUSH_AUTH_MODES = ['manager', 'repository'] as const;
export type GoalPrPushAuth = typeof GOAL_PR_PUSH_AUTH_MODES[number];
export interface ManagerFinalReviewConfig {
  enabled: boolean;
  persona?: string;
  instruction?: string;
  policy?: string[];
  knowledge?: string[];
}

export type ManagerWorkflowsConfig = 'all' | (string | Record<string, string>)[];
export type ManagerRuntimeAssignmentsConfig = (string | Record<string, string>)[];
export type AutoRoutingStrategy = 'cost' | 'balanced' | 'performance';

export interface AutoRoutingCandidate {
  name: string;
  description?: string;
  provider: ProviderType;
  model: string | undefined;
  routingTier: RoutingTier;
  providerOptions?: StepProviderOptions;
  permissionMode?: PermissionMode;
}

export interface AutoRoutingConfig {
  /** Engine-local workflow identity used to resolve runtime.yaml `<workflow>/<step>` targets. */
  workflowName?: string;
  strategy: AutoRoutingStrategy;
  router: {
    provider: ProviderType;
    model: string | undefined;
    providerOptions?: StepProviderOptions;
    permissionMode?: PermissionMode;
  };
  candidates: AutoRoutingCandidate[];
  /** Legacy auto routing default; runtime.yaml requires an explicit target pool instead. */
  defaultPool?: string;
  candidatePools: Record<string, {
    candidates: string[];
    fallback: string;
  }>;
  poolRules?: {
    tags?: Record<string, string>;
    steps?: Record<string, string>;
    personas?: Record<string, string>;
  };
  rules?: {
    tags?: Record<string, string>;
    steps?: Record<string, string>;
    personas?: Record<string, string>;
  };
}

export interface PersonaProviderEntry {
  provider?: ProviderType;
  model?: string;
  /** A compiled runtime profile with no model stops lower-priority model lookup. */
  modelSpecified?: boolean;
  providerOptions?: StepProviderOptions;
  /** Exact permission mode declared by the resolved runtime profile. */
  permissionMode?: PermissionMode;
}

export type ProviderRoutingEntry = PersonaProviderEntry;

/**
 * runtime.yaml `provider.targets.internal_agents` の seat 割り当て（解決済み）。
 *
 * seat はエンジンが自前で合成するエージェント（ワークフローの step として書けない
 * 役職）の宛先を runtime 側から名指しするための口である。`targets.personas` が
 * 人間定義 persona の表示名照合であるのに対し、ここは固定のロールキーで引く。
 *
 * すべて **オプショナル**。未指定の seat は従来どおりの既定解決
 * （persona routing → project → global → provider 既定）に落ちる。
 * 指定された seat だけが合成ステップへ焼き込まれ、
 * step 直指定と同じ層（CLI/環境変数の明示 override より下、`provider_routing` より上）
 * で効く。
 */
export interface InternalAgentSeats {
  /** `selector`: 動的 facet / 動的 parallel のセレクタ。 */
  selector?: ProviderRoutingEntry;
  /** `assistant`: 対話モードのアシスタント。 */
  assistant?: ProviderRoutingEntry;
  /** `loop-judge`: loop_monitors の判定役。 */
  loopJudge?: ProviderRoutingEntry;
  managerFinalReview?: ProviderRoutingEntry;
  /** `review-completion-judge`: completion-retry episode の網羅性判定役。 */
  completionRetryJudge?: ProviderRoutingEntry;
}

export interface ProviderRoutingConfig {
  /** Engine-local workflow identity used to resolve runtime.yaml `<workflow>/<step>` targets. */
  workflowName?: string;
  personas?: Record<string, ProviderRoutingEntry>;
  tags?: Record<string, ProviderRoutingEntry>;
  steps?: Record<string, ProviderRoutingEntry>;
}

/**
 * Fully-resolved provider ladders (issue #1208), keyed by the same assignment paths as
 * `ProviderRoutingConfig` plus `defaults`. Each value holds every stage of a `ladder`
 * assignment in order. Stage 0 is the initial assignment already reflected in
 * providerRouting/personaProviders/provider-model defaults; a matched target-less `{at:N}`
 * promotion advances to `stages[index]` at the runtime resolution seam. `personas` is keyed by
 * persona display name (runtime `targets.personas` compiles into `personaProviders`).
 */
export interface ProviderLadderConfig {
  /** Engine-local workflow identity used to resolve runtime.yaml `<workflow>/<step>` targets. */
  workflowName?: string;
  defaults?: ProviderRoutingEntry[];
  personas?: Record<string, ProviderRoutingEntry[]>;
  tags?: Record<string, ProviderRoutingEntry[]>;
  steps?: Record<string, ProviderRoutingEntry[]>;
}

/**
 * How to resolve a step whose tag set maps to two or more distinct tag routing
 * assignments at the same priority. `last-wins` merges them field-by-field in tag order
 * (legacy behavior); `fail-fast` throws before the agent runs (runtime-v1 behavior).
 */
export type TagRoutingConflictPolicy = 'last-wins' | 'fail-fast';

export interface TaktProviderEntry {
  provider: ProviderType;
  model?: string;
}

export type TaktProviderModelOnlyEntry = {
  provider?: ProviderType;
  model: string;
};

export type TaktProviderConfigEntry = TaktProviderEntry | TaktProviderModelOnlyEntry;

export interface TaktSelectorProviderConfigEntry {
  provider?: ProviderType;
  model?: string;
  providerOptions?: StepProviderOptions;
}

export interface TaktProvidersConfig {
  assistant?: TaktProviderConfigEntry;
  selector?: TaktSelectorProviderConfigEntry;
}

export type FormalSpecMode = boolean | 'Y/n' | 'y/N';

/** Default timeout for model-checking stages, in seconds. */
export const DEFAULT_FORMAL_SPEC_MODEL_CHECK_TIMEOUT_SECONDS = 900;

/** Maximum timeout accepted by the Node timer based model-checking stages, in seconds. */
export const MAX_FORMAL_SPEC_MODEL_CHECK_TIMEOUT_SECONDS = 86_400;

/** Structured formal specification settings. Fields are independently optional per layer. */
export interface FormalSpecConfig {
  mode?: FormalSpecMode;
  comments?: boolean;
  modelCheckTimeoutSeconds?: number;
}

/** Legacy scalar mode or the structured formal specification settings. */
export type FormalSpecSetting = FormalSpecMode | FormalSpecConfig;

export interface AssistantConfig {
  initFiles?: string[];
  /** Enable Alloy and Quint guidance, or ask with the configured default in interactive sessions. */
  formalSpec?: FormalSpecSetting;
}

export interface GlobalAssistantConfig {
  /** Enable Alloy and Quint guidance, or ask with the configured default in interactive sessions. */
  formalSpec?: FormalSpecSetting;
}

/** Step-specific quality gates override */
export interface StepQualityGatesOverride {
  qualityGates?: QualityGate[];
}

export interface StepWorkflowOverride extends StepQualityGatesOverride {
  machineChecks?: MachineCheckReference[];
}

/** Workflow-level overrides (quality_gates, machine_checks, etc.) */
export interface WorkflowOverrides {
  /** Global quality gates applied to all steps */
  qualityGates?: QualityGate[];
  /** Whether to apply quality_gates only to edit: true steps */
  qualityGatesEditOnly?: boolean;
  machineChecks?: MachineCheckReference[];
  machineChecksEditOnly?: boolean;
  steps?: Record<string, StepWorkflowOverride>;
  /** Persona-specific quality gates overrides */
  personas?: Record<string, StepQualityGatesOverride>;
}

/** Custom agent configuration */
export interface CustomAgentConfig {
  name: string;
  promptFile?: string;
  prompt?: string;
  allowedTools?: string[];
}

/** Logging configuration for runtime output */
export interface LoggingConfig {
  /** Log level for global output behavior */
  level?: 'debug' | 'info' | 'warn' | 'error';
  /** Enable trace logging */
  trace?: boolean;
  /** Enable debug logging */
  debug?: boolean;
  /** Enable provider stream event logging (default: false when undefined) */
  providerEvents?: boolean;
  /** Enable usage event logging (default: false when undefined) */
  usageEvents?: boolean;
}

/** OpenTelemetry observability opt-in configuration */
export interface ObservabilityConfig {
  /** Master switch for observability initialization (default: false when undefined) */
  enabled?: boolean;
  /** Enable local monitor.json metric export for workflow runs */
  monitor?: boolean;
  /** Enable shadow session log export from OpenTelemetry spans */
  sessionLogExporter?: boolean;
  /** Reserved flag for phase-aware usage events in a later change */
  usageEventsPhase?: boolean;
}

export type ResolvedObservabilityConfig = Required<ObservabilityConfig>;

/** Analytics configuration for local metrics collection */
export interface AnalyticsConfig {
  /** Whether analytics collection is enabled */
  enabled?: boolean;
  /** Custom path for analytics events directory (default: ~/.takt/analytics/events) */
  eventsPath?: string;
  /** Retention period in days for analytics event files (default: 30) */
  retentionDays?: number;
}

/** Local-only telemetry configuration */
export interface TelemetryConfig {
  /** Enable local routing decision recording to .takt/events (default: true) */
  routingDecisions?: boolean;
}

/** Project-level submodule acquisition selection */
export type SubmoduleSelection = 'all' | string[];

/** Language setting for takt */
export type Language = 'en' | 'ja';

/** Pipeline execution configuration */
export interface PipelineConfig {
  /** Branch name prefix for pipeline-created branches (default: "takt/") */
  defaultBranchPrefix?: string;
  /** Commit message template. Variables: {title}, {issue} */
  commitMessageTemplate?: string;
  /** PR body template. Variables: {issue_body}, {report}, {issue} */
  prBodyTemplate?: string;
}

/** CodeRabbit review-loop settings shared by project and global configuration. */
export interface CacciaSettings {
  /** Allow the caccia system effect to wait for CodeRabbit reviews. */
  enabled: boolean;
  /** Maximum time to wait for a CodeRabbit review, in milliseconds. */
  waitTimeoutMs: number;
  /** Maximum number of fix-and-review iterations. */
  maxIterations: number;
  /** Workflow identifier used for each review iteration. */
  workflow: string;
}

/** Values explicitly stored in project/global config before defaults are applied. */
export type CacciaConfig = Partial<CacciaSettings>;

export type MergeMethod = 'squash' | 'merge' | 'rebase';
export type MergeCiMode = 'auto' | 'wait' | 'skip';

export interface MergeSettings {
  ci: MergeCiMode;
  workflow: string;
  prepareWorkflow: string;
  method: MergeMethod;
  concurrency: number;
  autoStart: boolean;
  includeDraft: boolean;
  includeForks: boolean;
  threatCheckMaxDiffBytes: number;
  where?: import('./workflow-system-input-types.js').WorkflowPrListWhere;
}

export type MergeConfig = Partial<MergeSettings>;

/** Workflow-level runtime.prepare policy */
export interface WorkflowRuntimePrepareConfig {
  /** Allow custom script paths from workflow YAML (default: false) */
  customScripts?: boolean;
}

/** Workflow-level command quality gate policy */
export interface WorkflowCommandGatesConfig {
  /** Allow command gates from workflow YAML (default: false) */
  customScripts?: boolean;
}

export interface WorkflowMachineChecksConfig {
  /** Allow project-defined command machine checks (default: false) */
  customScripts?: boolean;
}

/** Workflow-level system command input policy */
export interface WorkflowSystemCommandsConfig {
  customScripts?: boolean;
}

/** Workflow-level Arpeggio custom capability policy */
export interface WorkflowArpeggioConfig {
  /** Allow non-builtin Arpeggio data sources from workflow YAML (default: false) */
  customDataSourceModules?: boolean;
  /** Allow inline JS custom merge functions from workflow YAML (default: false) */
  customMergeInlineJs?: boolean;
  /** Allow external JS custom merge files from workflow YAML (default: false) */
  customMergeFiles?: boolean;
}

/** Sync conflict resolver configuration */
export interface SyncConflictResolverConfig {
  /** Auto-approve conflict resolver tool requests (default: false) */
  autoApproveTools?: boolean;
}

/** Workflow-level MCP transport policy */
export interface WorkflowMcpServersConfig {
  /** Allow stdio MCP servers from workflow YAML (default: false) */
  stdio?: boolean;
  /** Allow SSE MCP servers from workflow YAML (default: false) */
  sse?: boolean;
  /** Allow HTTP MCP servers from workflow YAML (default: false) */
  http?: boolean;
}


/** Notification sound toggles per event timing */
export interface NotificationSoundEventsConfig {
  /** Warning when iteration limit is reached */
  iterationLimit?: boolean;
  /** Success notification when workflow execution completes */
  workflowComplete?: boolean;
  /** Error notification when workflow execution aborts */
  workflowAbort?: boolean;
  /** Success notification when runAllTasks finishes without failures */
  runComplete?: boolean;
  /** Error notification when runAllTasks finishes with failures or aborts */
  runAbort?: boolean;
}

/**
 * Project-level configuration stored in .takt/config.yaml.
 */
export const PR_SUMMARY_PUBLISH_MODES = ['text', 'text_and_diagram', 'text_diagram_and_images', 'none'] as const;
export type PrSummaryPublishMode = typeof PR_SUMMARY_PUBLISH_MODES[number];

export interface PrSummaryCommand {
  executable: string;
  args?: string[];
}

export interface PrSummaryConfig {
  enabled?: boolean;
  publish?: PrSummaryPublishMode;
  custom_scripts?: boolean;
  screenshot?: {
    command: PrSummaryCommand;
    ready_url: string;
    pages: { url: string; mask?: string[] }[];
  };
  recording?: {
    cli?: PrSummaryCommand;
    tui?: PrSummaryCommand;
  };
}

export interface ProjectConfig {
  manager?: { permission?: ManagerPermission; providerPermissions?: Record<string, ManagerPermission>; patrolInterval?: number; refreshIntervalMs?: number; autoRun?: boolean; preserveGoalWorktree?: boolean; workflows?: ManagerWorkflowsConfig; runtimeAssignments?: ManagerRuntimeAssignmentsConfig; mainMerge?: MainMergeMode; finalReview?: ManagerFinalReviewConfig; goalPrPushAuth?: GoalPrPushAuth; notifications?: ManagerNotifications;
    slack?: { channelId: string } };
  /** UI / builtin resource language override for this project */
  language?: Language;
  /** Provider selection for agent runtime */
  provider?: ProviderType;
  /** Model selection for agent runtime */
  model?: string;
  /** Allow git hooks during TAKT-managed auto-commit */
  allowGitHooks?: boolean;
  /** Allow git filters during TAKT-managed auto-commit */
  allowGitFilters?: boolean;
  /** Auto-create PR after worktree execution */
  autoPr?: boolean;
  /** Create PR as draft */
  draftPr?: boolean;
  /** VCS provider selection (github or gitlab) */
  vcsProvider?: VcsProviderType;
  /** Base branch to clone from (overrides global baseBranch) */
  baseBranch?: string;
  /** Submodule acquisition mode (all or explicit path list) */
  submodules?: SubmoduleSelection;
  /** Compatibility flag for full submodule acquisition when submodules is unset */
  withSubmodules?: boolean;
  /** Pipeline execution settings */
  pipeline?: PipelineConfig;
  /** CodeRabbit review-loop settings */
  caccia?: CacciaConfig;
  prSummary?: PrSummaryConfig;
  merge?: MergeConfig;
  /** TAKT internal target provider/model overrides */
  taktProviders?: TaktProvidersConfig;
  /** Initial context files explicitly loaded by assistant interactive mode */
  assistant?: AssistantConfig;
  /** Per-persona provider/model overrides */
  personaProviders?: Record<string, PersonaProviderEntry>;
  /** Provider/model/provider_options routing by raw persona key, step tag, and step name */
  providerRouting?: ProviderRoutingConfig;
  /** Branch name generation strategy */
  branchNameStrategy?: 'romaji' | 'ai';
  /** Minimal output mode */
  minimalOutput?: boolean;
  /** Number of concurrent tasks in takt run / takt watch (1-10) */
  concurrency?: number;
  /** Task polling interval in ms for takt run / takt watch */
  taskPollIntervalMs?: number;
  /** Number of step previews in interactive mode */
  interactivePreviewSteps?: number;
  /** Sync project-local .takt resources from root when retry reuses a worktree */
  syncProjectLocalTaktOnRetry?: boolean;
  /** Maximum automatic requeue attempts for failed tasks */
  autoRequeueMaxAttempts?: number;
  /** Continue takt run when a workflow reaches the iteration limit */
  ignoreExceed?: boolean;
  /** Project-level analytics overrides */
  analytics?: AnalyticsConfig;
  /** Local-only telemetry settings */
  telemetry?: TelemetryConfig;
  /** Project-level observability opt-in overrides */
  observability?: ObservabilityConfig;
  /** Provider-specific options (overrides global, overridden by workflow/step) */
  providerOptions?: StepProviderOptions;
  /** Automatic provider/model routing configuration. */
  autoRouting?: AutoRoutingConfig;
  /** Rate limit fallback provider switch chain */
  rateLimitFallback?: RateLimitFallbackConfig;
  /** Provider-specific permission profiles (project-level override) */
  providerProfiles?: ProviderPermissionProfiles;
  /** Workflow-level overrides (quality_gates, etc.) */
  workflowOverrides?: WorkflowOverrides;
  /** Runtime environment configuration (project-level override) */
  runtime?: WorkflowRuntimeConfig;
  /** Workflow-level runtime.prepare policy */
  workflowRuntimePrepare?: WorkflowRuntimePrepareConfig;
  /** Workflow-level command quality gate policy */
  workflowCommandGates?: WorkflowCommandGatesConfig;
  workflowMachineChecks?: WorkflowMachineChecksConfig;
  workflowSystemCommands?: WorkflowSystemCommandsConfig;
  /** Workflow-level Arpeggio policy */
  workflowArpeggio?: WorkflowArpeggioConfig;
  /** Sync conflict resolver behavior */
  syncConflictResolver?: SyncConflictResolverConfig;
  /** Workflow-level MCP transport policy */
  workflowMcpServers?: WorkflowMcpServersConfig;
}

/**
 * Global configuration persisted in ~/.takt/config.yaml.
 *
 * Extends ProjectConfig with global-only fields (API keys, CLI paths, etc.).
 * For overlapping keys, ProjectConfig values take priority at runtime
 * — handled by the resolution layer.
 */
export interface GlobalConfig extends Omit<ProjectConfig, 'submodules' | 'withSubmodules' | 'assistant' | 'manager'> {
  /** @globalOnly */
  daemon?: { managerGithubAccounts?: Record<string, string>; builtinWorker?: { concurrency?: number }; remoteWorker?: { host: string; port: number;
    credentials?: import('./daemon-config-schema.js').RemoteCredentialsConfig; excludeRepositories?: string[] } };
  /** @globalOnly */
  director?: { slack?: { channelId: string; allowedUserIds: string[] } };
  manager?: { permission?: ManagerPermission; providerPermissions?: Record<string, ManagerPermission>; patrolInterval?: number; refreshIntervalMs?: number; autoRun?: boolean; preserveGoalWorktree?: boolean; workflows?: ManagerWorkflowsConfig; runtimeAssignments?: ManagerRuntimeAssignmentsConfig; mainMerge?: MainMergeMode; finalReview?: ManagerFinalReviewConfig; notifications?: ManagerNotifications;
    slack?: { allowedUserIds?: string[] } };
  /** Global default for assistant task-instruction formatting. */
  assistant?: GlobalAssistantConfig;
  /** @globalOnly */
  language: Language;
  /** @globalOnly */
  logging?: LoggingConfig;
  /** Directory for shared clones (worktree_dir in config). If empty, uses ../{clone-name} relative to project */
  worktreeDir?: string;
  /** @globalOnly */
  /** List of builtin workflow/agent names to exclude from fallback loading */
  disabledBuiltins?: string[];
  /** @globalOnly */
  /** Enable builtin workflows from builtins/{lang}/workflows */
  enableBuiltinWorkflows?: boolean;
  /** @globalOnly */
  /** Anthropic API key for Claude Code SDK (overridden by TAKT_ANTHROPIC_API_KEY env var) */
  anthropicApiKey?: string;
  /** @globalOnly */
  /** OpenAI API key for Codex SDK (overridden by TAKT_OPENAI_API_KEY env var) */
  openaiApiKey?: string;
  /** @globalOnly */
  /** Gemini API key (overridden by TAKT_GEMINI_API_KEY env var) */
  geminiApiKey?: string;
  /** @globalOnly */
  /** Google API key (overridden by TAKT_GOOGLE_API_KEY env var) */
  googleApiKey?: string;
  /** @globalOnly */
  /** Groq API key (overridden by TAKT_GROQ_API_KEY env var) */
  groqApiKey?: string;
  /** @globalOnly */
  /** OpenRouter API key (overridden by TAKT_OPENROUTER_API_KEY env var) */
  openrouterApiKey?: string;
  /** @globalOnly */
  /** External Codex CLI path for Codex SDK override (overridden by TAKT_CODEX_CLI_PATH env var) */
  codexCliPath?: string;
  /** @globalOnly */
  /** External Claude Code CLI path (overridden by TAKT_CLAUDE_CLI_PATH env var) */
  claudeCliPath?: string;
  /** @globalOnly */
  /** External cursor-agent CLI path (overridden by TAKT_CURSOR_CLI_PATH env var) */
  cursorCliPath?: string;
  /** @globalOnly */
  /** External Copilot CLI path (overridden by TAKT_COPILOT_CLI_PATH env var) */
  copilotCliPath?: string;
  /** @globalOnly */
  /** External Kiro CLI path (overridden by TAKT_KIRO_CLI_PATH env var) */
  kiroCliPath?: string;
  /** @globalOnly */
  /** External Devin CLI path (overridden by TAKT_DEVIN_CLI_PATH env var) */
  devinCliPath?: string;
  /** @globalOnly */
  /** Copilot GitHub token (overridden by TAKT_COPILOT_GITHUB_TOKEN env var) */
  copilotGithubToken?: string;
  /** @globalOnly */
  /** Kiro API key (overridden by TAKT_KIRO_API_KEY env var) */
  kiroApiKey?: string;
  /** @globalOnly */
  /** OpenCode API key for OpenCode SDK (overridden by TAKT_OPENCODE_API_KEY env var) */
  opencodeApiKey?: string;
  /** @globalOnly */
  /** Cursor API key for Cursor Agent CLI/API (overridden by TAKT_CURSOR_API_KEY env var) */
  cursorApiKey?: string;
  /** @globalOnly */
  /** Path to bookmarks file (default: ~/.takt/preferences/bookmarks.yaml) */
  bookmarksFile?: string;
  /** @globalOnly */
  /**
   * User categories overlay path (default: ~/.takt/preferences/workflow-categories.yaml).
   * Builtin defaults: builtins/{lang}/workflow-categories.yaml (canonical keys: `workflow_categories` / `workflows`).
   */
  workflowCategoriesFile?: string;
  /** @globalOnly */
  /** Prevent macOS idle sleep during takt execution using caffeinate (default: false) */
  preventSleep?: boolean;
  /** @globalOnly */
  /** Enable notification sounds (default: true when undefined) */
  notificationSound?: boolean;
  /** @globalOnly */
  /** Notification sound toggles per event timing */
  notificationSoundEvents?: NotificationSoundEventsConfig;
  /** @globalOnly */
  /** Opt-in: fetch remote before cloning to keep clones up-to-date (default: false) */
  autoFetch: boolean;
}
