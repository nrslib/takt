/**
 * Project/global config schemas and config-specific alias normalization.
 */

import { z } from 'zod/v4';
import { DaemonConfigSchema } from './daemon-config-schema.js';
import { DEFAULT_LANGUAGE } from '../../shared/constants.js';
import { MAX_ASSISTANT_INIT_FILES } from './assistant-config.js';
import { VCS_PROVIDER_TYPES } from './vcs-types.js';
import { GOAL_PR_PUSH_AUTH_MODES, MAIN_MERGE_MODES, PR_SUMMARY_PUBLISH_MODES, MAX_FORMAL_SPEC_MODEL_CHECK_TIMEOUT_SECONDS } from './config-types.js';
import type { CacciaConfig, MergeConfig } from './config-types.js';
import { PrListWhereRawSchema } from './workflow-system-schemas.js';
import {
  AnalyticsConfigSchema,
  AutoRoutingSchema,
  LanguageSchema,
  LoggingConfigSchema,
  ObservabilityConfigSchema,
  StepProviderOptionsSchema,
  StepQualityGatesOverrideSchema,
  StepWorkflowOverrideSchema,
  MachineChecksSchema,
  PersonaProviderReferenceSchema,
  PipelineConfigSchema,
  ProviderPermissionProfilesSchema,
  ProviderReferenceSchema,
  QualityGatesSchema,
  RateLimitFallbackSchema,
  RuntimeConfigSchema,
  TaktProvidersSchema,
  TelemetryConfigSchema,
} from './schema-base.js';

const PrSummaryCommandSchema = z.strictObject({
  executable: z.string().trim().min(1).max(4096).regex(/^[^\p{Cc}]+$/u),
  args: z.array(z.string().max(4096).regex(/^[^\p{Cc}]*$/u)).max(100).optional(),
});
const PrSummaryUrlSchema = z.url({ protocol: /^https?$/u }).pipe(z.string().refine((value) => {
  const url = new URL(value);
  return url.username === '' && url.password === '';
}));

/** Workflow overrides schema for config-level overrides */
export const WorkflowOverridesSchema = z.object({
  quality_gates: QualityGatesSchema,
  quality_gates_edit_only: z.boolean().optional(),
  machine_checks: MachineChecksSchema,
  machine_checks_edit_only: z.boolean().optional(),
  steps: z.record(z.string(), StepWorkflowOverrideSchema).optional(),
  personas: z.record(z.string(), StepQualityGatesOverrideSchema).optional(),
}).optional();

export const WorkflowRuntimePrepareConfigSchema = z.object({
  custom_scripts: z.boolean().optional(),
}).strict();

export const WorkflowCommandGatesConfigSchema = z.object({
  custom_scripts: z.boolean().optional(),
}).strict();

export const WorkflowMachineChecksConfigSchema = z.object({
  custom_scripts: z.boolean().optional(),
}).strict();

export const WorkflowSystemCommandsConfigSchema = z.object({
  custom_scripts: z.boolean().optional(),
}).strict();

export const WorkflowArpeggioConfigSchema = z.object({
  custom_data_source_modules: z.boolean().optional(),
  custom_merge_inline_js: z.boolean().optional(),
  custom_merge_files: z.boolean().optional(),
}).strict();

export const SyncConflictResolverConfigSchema = z.object({
  auto_approve_tools: z.boolean().optional(),
}).strict();

export const WorkflowMcpServersConfigSchema = z.object({
  stdio: z.boolean().optional(),
  sse: z.boolean().optional(),
  http: z.boolean().optional(),
}).strict();

export const CacciaConfigSchema = z.object({
  enabled: z.boolean().optional(),
  wait_timeout_ms: z.number().int().positive().safe().optional(),
  max_iterations: z.number().int().positive().safe().optional(),
  workflow: z.string().min(1).optional(),
}).strict().transform((config): CacciaConfig => ({
  ...(config.enabled === undefined ? {} : { enabled: config.enabled }),
  ...(config.wait_timeout_ms === undefined ? {} : { waitTimeoutMs: config.wait_timeout_ms }),
  ...(config.max_iterations === undefined ? {} : { maxIterations: config.max_iterations }),
  ...(config.workflow === undefined ? {} : { workflow: config.workflow }),
}));

export const MergeConfigSchema = z.object({
  ci: z.enum(['auto', 'wait', 'skip']).optional(),
  workflow: z.string().min(1).optional(),
  prepare_workflow: z.string().min(1).optional(),
  method: z.enum(['squash', 'merge', 'rebase']).optional(),
  concurrency: z.number().int().positive().safe().optional(),
  auto_start: z.boolean().optional(),
  include_draft: z.boolean().optional(),
  include_forks: z.boolean().optional(),
  threat_check_max_diff_bytes: z.number().int().positive().safe().optional(),
  where: PrListWhereRawSchema.optional(),
}).strict().transform((config): MergeConfig => ({
  ...(config.ci === undefined ? {} : { ci: config.ci }),
  ...(config.workflow === undefined ? {} : { workflow: config.workflow }),
  ...(config.prepare_workflow === undefined ? {} : { prepareWorkflow: config.prepare_workflow }),
  ...(config.method === undefined ? {} : { method: config.method }),
  ...(config.concurrency === undefined ? {} : { concurrency: config.concurrency }),
  ...(config.auto_start === undefined ? {} : { autoStart: config.auto_start }),
  ...(config.include_draft === undefined ? {} : { includeDraft: config.include_draft }),
  ...(config.include_forks === undefined ? {} : { includeForks: config.include_forks }),
  ...(config.threat_check_max_diff_bytes === undefined ? {} : { threatCheckMaxDiffBytes: config.threat_check_max_diff_bytes }),
  ...(config.where === undefined ? {} : { where: config.where }),
}));

export const FormalSpecModeSchema = z.union([
  z.boolean(),
  z.literal('Y/n'),
  z.literal('y/N'),
]);

export const FormalSpecSettingSchema = z.union([
  FormalSpecModeSchema,
  z.object({
    mode: FormalSpecModeSchema.optional(),
    comments: z.boolean().optional(),
    model_check_timeout_seconds: z.number()
      .int()
      .positive()
      .max(MAX_FORMAL_SPEC_MODEL_CHECK_TIMEOUT_SECONDS)
      .safe()
      .optional(),
  }).strict(),
]);

export const AssistantConfigSchema = z.object({
  init_files: z.array(z.string().min(1)).max(MAX_ASSISTANT_INIT_FILES).optional(),
  formal_spec: FormalSpecSettingSchema.optional(),
}).strict();

export const GlobalAssistantConfigSchema = z.object({
  formal_spec: FormalSpecSettingSchema.optional(),
}).strict();

export const ProviderRoutingSchema = z.object({
  personas: z.record(z.string(), PersonaProviderReferenceSchema).optional(),
  tags: z.record(z.string(), PersonaProviderReferenceSchema).optional(),
  steps: z.record(z.string(), PersonaProviderReferenceSchema).optional(),
}).strict().optional();

/** Workflow category config schema (recursive). A workflows entry is a plain name or a `{ name: description }` pair. */
export type WorkflowCategoryConfigNode = {
  workflows?: (string | Record<string, string>)[];
  [key: string]: WorkflowCategoryConfigNode | (string | Record<string, string>)[] | undefined;
};

export const WorkflowCategoryConfigNodeSchema: z.ZodType<WorkflowCategoryConfigNode> = z.lazy(() =>
  z.object({
    workflows: z.array(z.union([z.string(), z.record(z.string(), z.string())])).optional(),
  }).catchall(WorkflowCategoryConfigNodeSchema)
);

export const WorkflowCategoryConfigSchema = z.record(z.string(), WorkflowCategoryConfigNodeSchema);

export const WorkflowCategoryOverlaySchema = z.object({
  workflow_categories: WorkflowCategoryConfigSchema.optional(),
  show_others_category: z.boolean().optional(),
  others_category_name: z.string().min(1).optional(),
}).strict();

const ManagerPermissionSchema = z.enum(['auto', 'full']);

const ManagerWorkflowEntrySchema = z.union([
  z.string().trim().min(1),
  z.record(z.string(), z.string()).refine((entry) => Object.keys(entry).length === 1, {
    message: 'A manager workflow entry must contain exactly one name and description pair',
  }).pipe(z.record(z.string().trim().min(1), z.string())),
]);

const ManagerRuntimeAssignmentEntrySchema = z.union([
  z.string().trim().min(1),
  z.record(z.string(), z.string()).refine((entry) => Object.keys(entry).length === 1, {
    message: 'A manager runtime assignment entry must contain exactly one name and description pair',
  }).pipe(z.record(z.string().trim().min(1), z.string())),
]);

/** Project config schema */
const ProjectConfigObjectBaseSchema = z.object({
  manager: z.object({
    permission: ManagerPermissionSchema.optional(),
    provider_permissions: z.record(z.string(), ManagerPermissionSchema).optional(),
    auto_run: z.boolean().optional(),
    preserve_goal_worktree: z.boolean().optional(),
    workflows: z.union([z.literal('all'), z.array(ManagerWorkflowEntrySchema)]).optional(),
    main_merge: z.enum(MAIN_MERGE_MODES).optional(),
    final_review: z.object({
      enabled: z.boolean(),
      persona: z.string().trim().min(1).optional(),
      instruction: z.string().trim().min(1).optional(),
      policy: z.array(z.string().trim().min(1)).optional(),
      knowledge: z.array(z.string().trim().min(1)).optional(),
    }).strict().optional(),
    runtime_assignments: z.array(ManagerRuntimeAssignmentEntrySchema).optional(),
    // Deprecated: accepted for existing configuration files and ignored.
    sensitive_paths: z.unknown().optional(),
    notifications: z.object({
      question: z.boolean().optional(),
      awaiting_merge: z.boolean().optional(),
      completed: z.boolean().optional(),
      progress: z.boolean().optional(),
      blocked: z.boolean().optional(),
      custom: z.boolean().optional(),
    }).strict().optional(),
    patrol_interval: z.number().int().positive().optional(),
    // Node.js timers clamp delays above 2^31 - 1 to 1ms, so larger values are rejected.
    refresh_interval_ms: z.number().int().positive().max(2_147_483_647).optional(),
  }).strict().optional(),
  language: LanguageSchema.optional(),
  provider: ProviderReferenceSchema.optional(),
  model: z.string().optional(),
  auto_routing: AutoRoutingSchema.optional(),
  analytics: AnalyticsConfigSchema.optional(),
  telemetry: TelemetryConfigSchema.optional(),
  observability: ObservabilityConfigSchema.optional(),
  allow_git_hooks: z.boolean().optional(),
  allow_git_filters: z.boolean().optional(),
  auto_pr: z.boolean().optional(),
  draft_pr: z.boolean().optional(),
  pipeline: PipelineConfigSchema.optional(),
  caccia: CacciaConfigSchema.optional(),
  pr_summary: z.strictObject({
    enabled: z.boolean().optional(),
    publish: z.enum(PR_SUMMARY_PUBLISH_MODES).optional(),
    custom_scripts: z.boolean().optional(),
    screenshot: z.strictObject({
      command: PrSummaryCommandSchema,
      ready_url: PrSummaryUrlSchema,
      pages: z.array(z.strictObject({
        url: PrSummaryUrlSchema,
        mask: z.array(z.string().trim().min(1)).max(30).optional(),
      })).min(1).max(5),
    }).optional(),
    recording: z.strictObject({
      cli: PrSummaryCommandSchema.optional(),
      tui: PrSummaryCommandSchema.optional(),
    }).optional(),
  }).optional(),
  merge: MergeConfigSchema.optional(),
  takt_providers: TaktProvidersSchema.optional(),
  assistant: AssistantConfigSchema.optional(),
  persona_providers: z.record(z.string(), PersonaProviderReferenceSchema).optional(),
  provider_routing: ProviderRoutingSchema,
  branch_name_strategy: z.enum(['romaji', 'ai']).optional(),
  minimal_output: z.boolean().optional(),
  provider_options: StepProviderOptionsSchema,
  rate_limit_fallback: RateLimitFallbackSchema.optional(),
  provider_profiles: ProviderPermissionProfilesSchema,
  runtime: RuntimeConfigSchema,
  workflow_runtime_prepare: WorkflowRuntimePrepareConfigSchema.optional(),
  workflow_command_gates: WorkflowCommandGatesConfigSchema.optional(),
  workflow_machine_checks: WorkflowMachineChecksConfigSchema.optional(),
  workflow_system_commands: WorkflowSystemCommandsConfigSchema.optional(),
  workflow_arpeggio: WorkflowArpeggioConfigSchema.optional(),
  sync_conflict_resolver: SyncConflictResolverConfigSchema.optional(),
  workflow_mcp_servers: WorkflowMcpServersConfigSchema.optional(),
  concurrency: z.number().int().min(1).max(10).optional(),
  task_poll_interval_ms: z.number().int().min(100).max(5000).optional(),
  interactive_preview_steps: z.number().int().min(0).max(10).optional(),
  sync_project_local_takt_on_retry: z.boolean().optional(),
  auto_requeue_max_attempts: z.number().int().min(0).optional(),
  ignore_exceed: z.boolean().optional(),
  base_branch: z.string().optional(),
  workflow_overrides: WorkflowOverridesSchema,
  vcs_provider: z.enum(VCS_PROVIDER_TYPES).optional(),
  submodules: z.union([
    z.string().refine((value) => value.trim().toLowerCase() === 'all', {
      message: 'Invalid submodules: string value must be "all"',
    }),
    z.array(z.string().min(1)).refine((paths) => paths.every((path) => !path.includes('*')), {
      message: 'Invalid submodules: path entries must not include wildcard "*"',
    }),
  ]).optional(),
  with_submodules: z.boolean().optional(),
}).strict();

export const DirectorSlackConfigSchema = z.object({
  channel_id: z.string().trim().min(1),
  allowed_user_ids: z.array(z.string().trim().min(1)),
}).strict();

export const ProjectManagerSlackConfigSchema = z.strictObject({
  channel_id: z.string().trim().min(1),
}, {
  error: (issue) => issue.code === 'unrecognized_keys' && issue.keys.includes('allowed_user_ids')
    ? 'Move manager.slack.allowed_user_ids from the repository configuration to ~/.takt/config.yaml.'
    : undefined,
});

export const GlobalManagerSlackConfigSchema = z.object({
  allowed_user_ids: z.array(z.string().trim().min(1)).optional(),
}).strict();

const ProjectConfigObjectSchema = ProjectConfigObjectBaseSchema.extend({
  manager: ProjectConfigObjectBaseSchema.shape.manager.unwrap().extend({
    goal_pr_push_auth: z.enum(GOAL_PR_PUSH_AUTH_MODES).optional(),
    slack: ProjectManagerSlackConfigSchema.optional(),
  }).optional(),
});

export const ProjectConfigSchema = ProjectConfigObjectSchema;

const GlobalOnlyConfigSchema = z.object({
  daemon: DaemonConfigSchema.optional(),
  director: z.object({ slack: DirectorSlackConfigSchema.optional(), patrol_interval: z.unknown().optional() }).strict().optional(),
  language: LanguageSchema.optional().default(DEFAULT_LANGUAGE),
  logging: LoggingConfigSchema.optional(),
  worktree_dir: z.string().optional(),
  disabled_builtins: z.array(z.string()).optional().default([]),
  enable_builtin_workflows: z.boolean().optional(),
  anthropic_api_key: z.string().optional(),
  openai_api_key: z.string().optional(),
  gemini_api_key: z.string().optional(),
  google_api_key: z.string().optional(),
  groq_api_key: z.string().optional(),
  openrouter_api_key: z.string().optional(),
  codex_cli_path: z.string().optional(),
  claude_cli_path: z.string().optional(),
  cursor_cli_path: z.string().optional(),
  copilot_cli_path: z.string().optional(),
  kiro_cli_path: z.string().optional(),
  devin_cli_path: z.string().optional(),
  copilot_github_token: z.string().optional(),
  kiro_api_key: z.string().optional(),
  opencode_api_key: z.string().optional(),
  cursor_api_key: z.string().optional(),
  bookmarks_file: z.string().optional(),
  workflow_categories_file: z.string().optional(),
  prevent_sleep: z.boolean().optional(),
  notification_sound: z.boolean().optional(),
  notification_sound_events: z.object({
    iteration_limit: z.boolean().optional(),
    workflow_complete: z.boolean().optional(),
    workflow_abort: z.boolean().optional(),
    run_complete: z.boolean().optional(),
    run_abort: z.boolean().optional(),
  }).strict().optional(),
  auto_fetch: z.boolean().optional().default(false),
});

/** Global config schema = ProjectConfig + global-only fields. */
export const GlobalConfigSchema = ProjectConfigObjectBaseSchema
  .omit({ submodules: true, with_submodules: true, assistant: true })
  .merge(GlobalOnlyConfigSchema)
  .extend({
    manager: ProjectConfigObjectBaseSchema.shape.manager.unwrap().extend({
      slack: GlobalManagerSlackConfigSchema.optional(),
    }).optional(),
    assistant: GlobalAssistantConfigSchema.optional(),
    provider: ProviderReferenceSchema.optional().default('claude-sdk'),
  })
  .strict();
