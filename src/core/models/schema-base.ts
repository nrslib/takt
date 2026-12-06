/**
 * Shared Zod schema primitives.
 *
 * Note: Uses zod v4 syntax for SDK compatibility.
 */

import {
  classifyReportRelativePath,
  reportPathRejectionMessage,
} from './reserved-report-names.js';
import { z } from 'zod/v4';
import { PROVIDER_TYPES } from '../../shared/types/provider.js';
import { STATUS_VALUES } from './status.js';
import {
  OPENCODE_GUARD_PROFILES,
  RUNTIME_PREPARE_PRESETS,
} from './workflow-types.js';
import { ConfiguredModelSchema } from './model-schema.js';

export { McpServerConfigSchema, McpServersSchema } from './mcp-schemas.js';

/** Agent model schema (opus, sonnet, haiku) */
export const AgentModelSchema = z.enum(['opus', 'sonnet', 'haiku']).default('sonnet');

/** Agent configuration schema */
export const AgentConfigSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  model: AgentModelSchema,
  systemPrompt: z.string().optional(),
  allowedTools: z.array(z.string()).optional(),
  maxTurns: z.number().int().positive().optional(),
});

/** Claude CLI configuration schema */
export const ClaudeConfigSchema = z.object({
  command: z.string().default('claude'),
  timeout: z.number().int().positive().default(300000),
});

/** TAKT global tool configuration schema */
export const TaktConfigSchema = z.object({
  defaultModel: AgentModelSchema,
  defaultWorkflow: z.string().default('default'),
  agentDirs: z.array(z.string()).default([]),
  workflowDirs: z.array(z.string()).default([]),
  sessionDir: z.string().optional(),
  claude: ClaudeConfigSchema.default({ command: 'claude', timeout: 300000 }),
});

/** Agent type schema */
export const AgentTypeSchema = z.enum(['coder', 'architect', 'supervisor', 'custom']);

/** Status schema */
export const StatusSchema = z.enum(STATUS_VALUES);

/** Permission mode schema for tool execution */
export const PermissionModeSchema = z.enum(['readonly', 'edit', 'full']);

const ClaudeSandboxShape = {
  allow_unsandboxed_commands: z.boolean().optional(),
  excluded_commands: z.array(z.string()).optional(),
};

/** Claude sandbox settings schema */
export const ClaudeSandboxSchema = z.object(ClaudeSandboxShape).optional();

const ClaudePermissionsShape = {
  deny: z.array(z.string().min(1)).optional(),
  import_user_read_deny: z.boolean().optional(),
};

/** Provider-specific step options schema */
const CodexSkillsShape = {
  repo: z.boolean().optional(),
  user: z.boolean().optional(),
};

const ProviderEffortSchema = z.string().trim().min(1, 'effort must not be empty');

const ProviderGuardOptionShape = {
  call_timeout_ms: z.number().int().min(60_000).max(86_400_000).optional(),
};

const ProviderGuardOptionsSchema = z.object(ProviderGuardOptionShape).strict();

export const CodexConfigProfileSchema = z.string()
  .min(1, 'config_profile must not be empty')
  .regex(/^[A-Za-z0-9_-]+$/, 'config_profile must be a profile name');

const CodexProviderOptionShape = {
  base_url: z.string().min(1).optional(),
  network_access: z.boolean().optional(),
  permission_control: z.enum(['takt', 'codex']).optional(),
  config_profile: CodexConfigProfileSchema.optional(),
  readonly_permission_base: CodexConfigProfileSchema.optional(),
  reasoning_effort: ProviderEffortSchema.optional(),
  fast_mode: z.boolean().optional(),
  skills: z.object(CodexSkillsShape).optional(),
  guards: ProviderGuardOptionsSchema.optional(),
};

const CodexProviderOptionsSchema = z.object(CodexProviderOptionShape);

const StrictCodexProviderOptionsSchema = z.object({
  ...CodexProviderOptionShape,
  skills: z.object(CodexSkillsShape).strict().optional(),
}).strict();

const OpenCodeGuardOptionShape = {
  profile: z.enum(OPENCODE_GUARD_PROFILES).optional(),
  model_profiles: z.record(
    z.string().min(1),
    z.enum(OPENCODE_GUARD_PROFILES),
  ).optional(),
  call_timeout_ms: z.number().int().min(60_000).max(86_400_000).optional(),
  event_limit: z.number().int().positive().optional(),
  text_byte_limit: z.number().int().positive().optional(),
  reasoning_byte_limit: z.number().int().positive().optional(),
};

const OpenCodeProviderOptionShape = {
  network_access: z.boolean().optional(),
  skills: z.object({ enabled: z.boolean().optional() }).strict().optional(),
  variant: z.string().min(1).optional(),
  allowed_tools: z.array(z.string()).optional(),
  readonly_directories: z.array(z.string().min(1)).optional(),
  guards: z.object(OpenCodeGuardOptionShape).optional(),
};

const OpenCodeProviderOptionsSchema = z.object(OpenCodeProviderOptionShape);

const StrictOpenCodeProviderOptionsSchema = z.object({
  ...OpenCodeProviderOptionShape,
  guards: z.object(OpenCodeGuardOptionShape).strict().optional(),
}).strict();

const ClaudeSkillsShape = { enabled: z.boolean().optional() };
const ClaudeSkillsSchema = z.object(ClaudeSkillsShape).strict();

const ClaudeProviderOptionShape = {
  base_url: z.string().min(1).optional(),
  allowed_tools: z.array(z.string()).optional(),
  effort: ProviderEffortSchema.optional(),
  skills: ClaudeSkillsSchema.optional(),
  sandbox: z.object(ClaudeSandboxShape).optional(),
  permissions: z.object(ClaudePermissionsShape).strict().optional(),
  guards: ProviderGuardOptionsSchema.optional(),
};

const ClaudeProviderOptionsSchema = z.object(ClaudeProviderOptionShape);

const StrictClaudeProviderOptionsSchema = z.object({
  ...ClaudeProviderOptionShape,
  sandbox: z.object(ClaudeSandboxShape).strict().optional(),
}).strict();

const ClaudeTerminalProviderOptionsSchema = z.object({
  backend: z.enum(['tmux']).optional(),
  guards: ProviderGuardOptionsSchema.optional(),
  timeout_ms: z.number().int().positive().optional(),
  keep_session: z.boolean().optional(),
  transcript_poll_interval_ms: z.number().int().positive().optional(),
}).strict();

const CopilotProviderOptionsSchema = z.object({
  effort: ProviderEffortSchema.optional(),
  guards: ProviderGuardOptionsSchema.optional(),
});

const KiroEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max'], {
  error: (issue) => `Invalid Kiro effort ${JSON.stringify(issue.input)}; expected low, medium, high, xhigh, or max`,
});

const KiroModeSchema = z.enum(['default', 'spec'], {
  error: (issue) => `Invalid Kiro mode ${JSON.stringify(issue.input)}; expected default or spec`,
});

const KiroProviderOptionsSchema = z.object({
  agent: z.string().min(1).optional(),
  effort: KiroEffortSchema.optional(),
  mode: KiroModeSchema.optional(),
  guards: ProviderGuardOptionsSchema.optional(),
});

const CursorProviderOptionsSchema = z.object({
  guards: ProviderGuardOptionsSchema.optional(),
});

const DevinProviderOptionsSchema = z.object({
  guards: ProviderGuardOptionsSchema.optional(),
});

const DeepSeekReasoningEffortSchema = z.enum(['off', 'low', 'high', 'max'], {
  error: (issue) => `Invalid DeepSeek reasoning_effort ${JSON.stringify(issue.input)}; expected off, low, high, or max`,
});

/** Require an explicit npm prefix and a nonempty package spec for string plugin options. */
function hasNpmPackageSpec(source: string): boolean {
  return source.startsWith('npm:') && source.slice('npm:'.length).trim().length > 0;
}

const DeepSeekHarnessPluginObjectSchema = z.object({
  id: z.string().min(1).optional(),
  source: z.string().min(1),
  ref: z.string().min(1).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
}).strict().superRefine((plugin, ctx) => {
  if (plugin.source.startsWith('npm:')) {
    if (!hasNpmPackageSpec(plugin.source)) {
      ctx.addIssue({ code: 'custom', path: ['source'], message: 'npm plugins require a package spec.' });
    }
    if (plugin.ref !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['ref'], message: 'npm plugins do not support ref.' });
    }
    return;
  }
  if (plugin.id === undefined) {
    ctx.addIssue({ code: 'custom', path: ['id'], message: 'Git plugins require an id.' });
  }
});

const DeepSeekHarnessProviderOptionsSchema = z.object({
  base_url: z.string().min(1).optional(),
  max_tokens: z.number().int().positive().safe().optional(),
  request_timeout_ms: z.number().int().positive().safe().max(2_147_483_647).optional(),
  shutdown_timeout_ms: z.number().int().positive().safe().max(2_147_483_647).optional(),
  reasoning_effort: DeepSeekReasoningEffortSchema.optional(),
  plugins: z.array(z.union([
    z.string().min(1).refine(hasNpmPackageSpec, {
      message: 'Plugin string sources must use npm:<package-spec>.',
    }),
    DeepSeekHarnessPluginObjectSchema,
  ])).optional(),
}).strict();

const PiProviderOptionsSchema = z.object({
  guards: ProviderGuardOptionsSchema.optional(),
  extensions: z.array(z.string().min(1)).optional(),
  thinking_level: z.string().min(1).optional(),
  system_prompt_mode: z.enum(['append', 'replace']).optional(),
  no_extensions: z.boolean().optional(),
  no_skills: z.boolean().optional(),
  no_prompt_templates: z.boolean().optional(),
  no_themes: z.boolean().optional(),
  no_context_files: z.boolean().optional(),
});

export const StepProviderOptionsObjectSchema = z.object({
  codex: CodexProviderOptionsSchema.optional(),
  opencode: OpenCodeProviderOptionsSchema.optional(),
  claude: ClaudeProviderOptionsSchema.optional(),
  claude_terminal: ClaudeTerminalProviderOptionsSchema.optional(),
  cursor: CursorProviderOptionsSchema.optional(),
  copilot: CopilotProviderOptionsSchema.optional(),
  kiro: KiroProviderOptionsSchema.optional(),
  pi: PiProviderOptionsSchema.optional(),
  deepseek_harness: DeepSeekHarnessProviderOptionsSchema.optional(),
  devin: DevinProviderOptionsSchema.optional(),
});

export const StepProviderOptionsSchema = StepProviderOptionsObjectSchema.optional();

const StrictStepProviderOptionsSchema = z.object({
  codex: StrictCodexProviderOptionsSchema.optional(),
  opencode: StrictOpenCodeProviderOptionsSchema.optional(),
  claude: StrictClaudeProviderOptionsSchema.optional(),
  claude_terminal: ClaudeTerminalProviderOptionsSchema.strict().optional(),
  cursor: CursorProviderOptionsSchema.strict().optional(),
  copilot: CopilotProviderOptionsSchema.strict().optional(),
  kiro: KiroProviderOptionsSchema.strict().optional(),
  pi: PiProviderOptionsSchema.strict().optional(),
  deepseek_harness: DeepSeekHarnessProviderOptionsSchema.strict().optional(),
  devin: DevinProviderOptionsSchema.strict().optional(),
}).strict().optional();

/** Provider key schema for profile maps */
export const ProviderProfileNameSchema = z.enum(PROVIDER_TYPES, {
  error: (issue) => issue.input === 'auto'
    ? 'provider: auto has been removed; set a concrete provider and configure auto_routing separately'
    : undefined,
});
export const ProviderTypeSchema = ProviderProfileNameSchema;

export const ProviderBlockSchema = z.object({
  type: ProviderTypeSchema,
  model: z.string().optional(),
  network_access: z.boolean().optional(),
  sandbox: ClaudeSandboxSchema,
}).strict().superRefine((provider, ctx) => {
  const hasNetworkAccess = provider.network_access !== undefined;
  const hasSandbox = provider.sandbox !== undefined;

  if (provider.type === 'claude-sdk' || provider.type === 'claude' || provider.type === 'claude-headless') {
    if (hasNetworkAccess) {
      ctx.addIssue({
        code: 'custom',
        path: ['network_access'],
        message: `provider.type '${provider.type}' does not support 'network_access'.`,
      });
    }
    return;
  }

  if (provider.type === 'claude-terminal') {
    if (hasNetworkAccess) {
      ctx.addIssue({
        code: 'custom',
        path: ['network_access'],
        message: "provider.type 'claude-terminal' does not support 'network_access'.",
      });
    }
    if (hasSandbox) {
      ctx.addIssue({
        code: 'custom',
        path: ['sandbox'],
        message: "provider.type 'claude-terminal' does not support 'sandbox'.",
      });
    }
    return;
  }

  if (provider.type === 'codex' || provider.type === 'opencode') {
    if (hasSandbox) {
      ctx.addIssue({
        code: 'custom',
        path: ['sandbox'],
        message: `provider.type '${provider.type}' does not support 'sandbox'.`,
      });
    }
    return;
  }

  if (hasNetworkAccess || hasSandbox) {
    ctx.addIssue({
      code: 'custom',
      message: `provider.type '${provider.type}' does not support provider-specific options in provider block.`,
    });
  }
});

export const ProviderReferenceSchema = z.union([ProviderTypeSchema, ProviderBlockSchema]);

export const RoutingTierSchema = z.enum(['high', 'medium', 'low']);
export const AutoRoutingStrategySchema = z.enum(['cost', 'balanced', 'performance']);
const AutoRoutingFullModelIdSchema = z.string().min(1).refine((value) => (
  /[0-9]/.test(value) || value.includes('/')
), {
  message: 'auto_routing model must be a full model id',
});
const AutoRoutingCandidateSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1).optional(),
  provider: ProviderTypeSchema,
  model: AutoRoutingFullModelIdSchema,
  routing_tier: RoutingTierSchema,
  provider_options: StepProviderOptionsSchema,
}).strict();

const AutoRoutingSchemaBase = z.object({
  strategy: AutoRoutingStrategySchema,
  router: z.object({
    provider: ProviderTypeSchema,
    model: AutoRoutingFullModelIdSchema,
  }).strict(),
  candidates: z.array(AutoRoutingCandidateSchema).min(1),
  default_pool: z.string().min(1),
  candidate_pools: z.record(z.string().min(1), z.object({
    candidates: z.array(z.string().min(1)).min(1),
    fallback: z.string().min(1),
  }).strict()),
  pool_rules: z.object({
    tags: z.record(z.string(), z.string().min(1)).optional(),
    steps: z.record(z.string(), z.string().min(1)).optional(),
    personas: z.record(z.string(), z.string().min(1)).optional(),
  }).strict().optional(),
  rules: z.object({
    tags: z.record(z.string(), z.string().min(1)).optional(),
    steps: z.record(z.string(), z.string().min(1)).optional(),
    personas: z.record(z.string(), z.string().min(1)).optional(),
  }).strict().optional(),
}, {
  error: (issue) => issue.code === 'unrecognized_keys' && issue.keys.includes('default_provider')
    ? 'auto_routing.default_provider has been removed; move its provider and model to the top-level provider and model fields'
    : undefined,
}).strict();

function validateAutoRoutingSchema(
  config: z.infer<typeof AutoRoutingSchemaBase>,
  ctx: z.RefinementCtx,
): void {
  const candidateNames = new Set<string>();
  config.candidates.forEach((candidate, index) => {
    if (candidateNames.has(candidate.name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['candidates', index, 'name'],
        message: `auto_routing candidates contain duplicate candidate name "${candidate.name}"`,
      });
    }
    candidateNames.add(candidate.name);
  });

  for (const [ruleKind, rules] of Object.entries(config.rules ?? {})) {
    for (const [ruleKey, candidateName] of Object.entries(rules ?? {})) {
      if (!candidateNames.has(candidateName)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['rules', ruleKind, ruleKey],
          message: `auto_routing rule references unknown candidate "${candidateName}"`,
        });
      }
    }
  }

  if (!Object.hasOwn(config.candidate_pools, config.default_pool)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['default_pool'],
      message: `auto_routing default_pool references unknown pool "${config.default_pool}"`,
    });
  }
  for (const [poolName, pool] of Object.entries(config.candidate_pools)) {
    for (const candidateName of pool.candidates) {
      if (!candidateNames.has(candidateName)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['candidate_pools', poolName, 'candidates'], message: `auto_routing pool "${poolName}" references unknown candidate "${candidateName}"` });
      }
    }
    if (!pool.candidates.includes(pool.fallback)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['candidate_pools', poolName, 'fallback'], message: `auto_routing pool fallback must belong to its pool candidates` });
    }
    if (!candidateNames.has(pool.fallback)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['candidate_pools', poolName, 'fallback'], message: `auto_routing pool "${poolName}" fallback references unknown candidate "${pool.fallback}"` });
    }
  }
  for (const [ruleKind, rules] of Object.entries(config.pool_rules ?? {})) {
    for (const [ruleKey, poolName] of Object.entries(rules ?? {})) {
      if (!Object.hasOwn(config.candidate_pools, poolName)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['pool_rules', ruleKind, ruleKey], message: `auto_routing pool rule references unknown pool "${poolName}"` });
      }
    }
  }
}

export const AutoRoutingSchema = AutoRoutingSchemaBase.superRefine(validateAutoRoutingSchema);

export const RateLimitFallbackSchema = z.object({
  switch_chain: z.array(z.object({
    provider: ProviderTypeSchema,
    model: z.string().optional(),
  }).strict()).optional(),
}).strict();

/** Provider permission profile schema */
export const ProviderPermissionProfileSchema = z.object({
  default_permission_mode: PermissionModeSchema,
  step_permission_overrides: z.record(z.string(), PermissionModeSchema).optional(),
}).strict();

/** Provider permission profiles schema */
export const ProviderPermissionProfilesSchema = z.object({
  claude: ProviderPermissionProfileSchema.optional(),
  'claude-sdk': ProviderPermissionProfileSchema.optional(),
  'claude-headless': ProviderPermissionProfileSchema.optional(),
  'claude-terminal': ProviderPermissionProfileSchema.optional(),
  codex: ProviderPermissionProfileSchema.optional(),
  opencode: ProviderPermissionProfileSchema.optional(),
  cursor: ProviderPermissionProfileSchema.optional(),
  copilot: ProviderPermissionProfileSchema.optional(),
  kiro: ProviderPermissionProfileSchema.optional(),
  pi: ProviderPermissionProfileSchema.optional(),
  'deepseek-harness': ProviderPermissionProfileSchema.optional(),
  devin: ProviderPermissionProfileSchema.optional(),
  mock: ProviderPermissionProfileSchema.optional(),
}).strict().optional();

/** Runtime prepare preset identifiers */
export const RuntimePreparePresetSchema = z.enum(RUNTIME_PREPARE_PRESETS);

/** Runtime prepare entry: preset name or script path */
export const RuntimePrepareEntrySchema = z.union([
  RuntimePreparePresetSchema,
  z.string().min(1),
]);

/** Workflow-level runtime settings */
export const RuntimeConfigSchema = z.object({
  prepare: z.array(RuntimePrepareEntrySchema).optional(),
}).optional();

function createReportRelativePathSchema(label: string) {
  return z.string().min(1).transform((name, ctx) => {
    const classification = classifyReportRelativePath(name);
    if (classification.kind !== 'public') {
      ctx.addIssue({
        code: 'custom',
        message: `${label} ${reportPathRejectionMessage(name)}`,
      });
      return z.NEVER;
    }
    return classification.normalizedPath;
  });
}

export const ReportRelativePathSchema = createReportRelativePathSchema('report path');

/**
 * Output contract item schema (new structured format).
 */
export const OutputContractItemSchema = z.object({
  name: createReportRelativePathSchema('output contract report name'),
  format: z.union([
    z.string().min(1),
    z.object({
      $param: z.string().min(1),
    }).strict(),
  ]),
  use_judge: z.boolean().optional().default(true),
  order: z.string().optional(),
});

/** Output contracts field schema for step-level definition. */
export const OutputContractsFieldSchema = z.object({
  report: z.array(OutputContractItemSchema).optional(),
}).optional();

const CommandQualityGateInputSchema = z.object({
  type: z.literal('command'),
  run_at: z.literal('before_report').optional(),
  name: z.string().min(1).optional(),
  covers: z.array(z.string().trim().min(1)).optional(),
  guidance: z.string().trim().min(1).optional(),
  command: z.string({ error: 'command quality gate requires "command"' }).min(1),
  cwd: z.string().min(1).optional(),
  timeout_ms: z.number().int().positive().optional(),
}).strict().refine((gate) => gate.guidance === undefined || gate.run_at === 'before_report', {
  path: ['guidance'],
  message: 'command quality gate guidance requires run_at: before_report',
}).refine((gate) => gate.covers === undefined || gate.run_at === 'before_report', {
  path: ['covers'],
  message: 'command quality gate covers requires run_at: before_report',
});

const QualityGateRawSchema = z.unknown().superRefine((gate, ctx) => {
  if (typeof gate === 'string') {
    return;
  }

  if (gate !== null && typeof gate === 'object' && (gate as { type?: unknown }).type === 'command') {
    const parsed = CommandQualityGateInputSchema.safeParse(gate);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: issue.path,
          message: issue.message,
        });
      }
    }
    return;
  }

  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: 'quality gate must be a string or command gate object',
  });
}).transform((gate) => {
  if (typeof gate === 'string') {
    return gate;
  }

  return CommandQualityGateInputSchema.parse(gate);
});

/** Quality gates schema - AI directives and command gates for step completion */
export const QualityGatesSchema = z.array(QualityGateRawSchema).optional();

export const MachineChecksSchema = z.array(z.object({
  uses: z.string().regex(
    /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)+$/,
    'machine check uses must be a namespaced lowercase identifier',
  ),
  enforcement: z.enum(['required', 'advisory']).optional(),
  max_attempts: z.number().int().positive().safe().optional(),
  on_exhausted: z.enum(['abort', 'continue']).optional(),
}).strict()).optional().superRefine((checks, ctx) => {
  const seen = new Set<string>();
  checks?.forEach((check, index) => {
    if (check.enforcement === 'advisory'
      && (check.max_attempts !== undefined || check.on_exhausted !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [index],
        message: 'advisory machine checks do not accept max_attempts or on_exhausted',
      });
    }
    if (seen.has(check.uses)) {
      ctx.addIssue({
        code: 'custom',
        path: [index, 'uses'],
        message: `Duplicate machine check "${check.uses}"`,
      });
    }
    seen.add(check.uses);
  });
});

/** Step-specific quality gates override schema */
export const StepQualityGatesOverrideSchema = z.object({
  quality_gates: QualityGatesSchema,
  machine_checks: z.never().optional(),
}).optional();

export const StepWorkflowOverrideSchema = z.object({
  quality_gates: QualityGatesSchema,
  machine_checks: MachineChecksSchema,
}).optional();

export function hasProviderOptionsLeaf(
  providerOptions: Readonly<Record<string, unknown>>,
): boolean {
  return Object.values(providerOptions).some(hasDefinedProviderOptionLeaf);
}

function hasDefinedProviderOptionLeaf(value: unknown): boolean {
  if (value === undefined) {
    return false;
  }

  if (Array.isArray(value)) {
    return true;
  }

  if (value === null || typeof value !== 'object') {
    return true;
  }

  return Object.values(value).some(hasDefinedProviderOptionLeaf);
}

export const PersonaProviderEntrySchema = z.object({
  type: ProviderTypeSchema.optional(),
  provider: ProviderTypeSchema.optional(),
  model: z.string().optional(),
  provider_options: StepProviderOptionsSchema,
}).strict().superRefine((entry, ctx) => {
  if (entry.type !== undefined && entry.provider !== undefined) {
    ctx.addIssue({
      code: 'custom',
      message: "persona_providers entry cannot include both 'type' and 'provider'",
    });
  }

  if (
    entry.type === undefined
    && entry.provider === undefined
    && entry.model === undefined
    && entry.provider_options === undefined
  ) {
    ctx.addIssue({
      code: 'custom',
      message: "persona_providers entry must include at least one of 'provider', 'type', 'model', or 'provider_options'",
    });
  }

  if (
    entry.provider_options !== undefined
    && !hasProviderOptionsLeaf(entry.provider_options)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['provider_options'],
      message: "persona_providers entry 'provider_options' must include at least one provider-specific option",
    });
  }
});

export const PersonaProviderReferenceSchema = z.union([
  ProviderTypeSchema,
  PersonaProviderEntrySchema,
]);

export const TaktProviderEntrySchema = z.object({
  provider: ProviderTypeSchema.optional(),
  model: z.string().optional(),
}).strict().refine(
  (entry) => entry.provider !== undefined || entry.model !== undefined,
  { message: "takt_providers.assistant must include either 'provider' or 'model'" }
);

export const TaktSelectorProviderEntrySchema = z.object({
  provider: ProviderTypeSchema.optional(),
  model: ConfiguredModelSchema.optional(),
  provider_options: StrictStepProviderOptionsSchema,
}).strict().superRefine((entry, ctx) => {
  if (entry.provider === undefined && entry.model === undefined && entry.provider_options === undefined) {
    ctx.addIssue({ code: 'custom', message: "takt_providers.selector must include provider, model, or provider_options" });
  }
  if (entry.provider_options !== undefined && !hasProviderOptionsLeaf(entry.provider_options)) {
    ctx.addIssue({
      code: 'custom',
      path: ['provider_options'],
      message: 'takt_providers.selector provider_options must include at least one provider-specific option',
    });
  }
});

const NormalizedStepProviderOptionsSchema = z.object({
  codex: z.object({
    baseUrl: z.string().min(1).optional(),
    networkAccess: z.boolean().optional(),
    permissionControl: z.enum(['takt', 'codex']).optional(),
    configProfile: CodexConfigProfileSchema.optional(),
    readonlyPermissionBase: CodexConfigProfileSchema.optional(),
    reasoningEffort: ProviderEffortSchema.optional(),
    fastMode: z.boolean().optional(),
    guards: z.object({
      callTimeoutMs: z.number().int().min(60_000).max(86_400_000).optional(),
    }).strict().optional(),
    skills: z.object(CodexSkillsShape).strict().optional(),
  }).strict().optional(),
  opencode: z.object({
    networkAccess: z.boolean().optional(),
    skills: z.object({ enabled: z.boolean().optional() }).strict().optional(),
    variant: z.string().min(1).optional(),
    allowedTools: z.array(z.string()).optional(),
    readonlyDirectories: z.array(z.string().min(1)).optional(),
    guards: z.object({
      profile: z.enum(OPENCODE_GUARD_PROFILES).optional(),
      modelProfiles: z.record(
        z.string().min(1),
        z.enum(OPENCODE_GUARD_PROFILES),
      ).optional(),
      callTimeoutMs: z.number().int().min(60_000).max(86_400_000).optional(),
      eventLimit: z.number().int().positive().optional(),
      textByteLimit: z.number().int().positive().optional(),
      reasoningByteLimit: z.number().int().positive().optional(),
    }).strict().optional(),
  }).strict().optional(),
  claude: z.object({
    baseUrl: z.string().min(1).optional(),
    allowedTools: z.array(z.string()).optional(),
    effort: ProviderEffortSchema.optional(),
    guards: z.object({
      callTimeoutMs: z.number().int().min(60_000).max(86_400_000).optional(),
    }).strict().optional(),
    skills: z.object(ClaudeSkillsShape).strict().optional(),
    sandbox: z.object({
      allowUnsandboxedCommands: z.boolean().optional(),
      excludedCommands: z.array(z.string()).optional(),
    }).strict().optional(),
    permissions: z.object({
      deny: z.array(z.string().min(1)).optional(),
      importUserReadDeny: z.boolean().optional(),
    }).strict().optional(),
  }).strict().optional(),
  claudeTerminal: z.object({
    backend: z.enum(['tmux']).optional(),
    guards: z.object({
      callTimeoutMs: z.number().int().min(60_000).max(86_400_000).optional(),
    }).strict().optional(),
    timeoutMs: z.number().int().positive().optional(),
    keepSession: z.boolean().optional(),
    transcriptPollIntervalMs: z.number().int().positive().optional(),
  }).strict().optional(),
  copilot: z.object({
    effort: ProviderEffortSchema.optional(),
    guards: z.object({
      callTimeoutMs: z.number().int().min(60_000).max(86_400_000).optional(),
    }).strict().optional(),
  }).strict().optional(),
  kiro: z.object({
    agent: z.string().min(1).optional(),
    effort: KiroEffortSchema.optional(),
    mode: KiroModeSchema.optional(),
    guards: z.object({
      callTimeoutMs: z.number().int().min(60_000).max(86_400_000).optional(),
    }).strict().optional(),
  }).strict().optional(),
  cursor: z.object({
    guards: z.object({
      callTimeoutMs: z.number().int().min(60_000).max(86_400_000).optional(),
    }).strict().optional(),
  }).strict().optional(),
  devin: z.object({
    guards: z.object({
      callTimeoutMs: z.number().int().min(60_000).max(86_400_000).optional(),
    }).strict().optional(),
  }).strict().optional(),
  deepseekHarness: z.object({
    baseUrl: z.string().min(1).optional(),
    maxTokens: z.number().int().positive().safe().optional(),
    requestTimeoutMs: z.number().int().positive().safe().max(2_147_483_647).optional(),
    shutdownTimeoutMs: z.number().int().positive().safe().max(2_147_483_647).optional(),
    reasoningEffort: DeepSeekReasoningEffortSchema.optional(),
    plugins: z.array(z.union([
      z.string().min(1).refine(hasNpmPackageSpec, {
        message: 'Plugin string sources must use npm:<package-spec>.',
      }),
      DeepSeekHarnessPluginObjectSchema,
    ])).optional(),
  }).strict().optional(),
  pi: z.object({
    guards: z.object({
      callTimeoutMs: z.number().int().min(60_000).max(86_400_000).optional(),
    }).strict().optional(),
    extensions: z.array(z.string().min(1)).optional(),
    thinkingLevel: z.string().min(1).optional(),
    systemPromptMode: z.enum(['append', 'replace']).optional(),
    noExtensions: z.boolean().optional(),
    noSkills: z.boolean().optional(),
    noPromptTemplates: z.boolean().optional(),
    noThemes: z.boolean().optional(),
    noContextFiles: z.boolean().optional(),
  }).strict().optional(),
}).strict().optional();

export const NormalizedTaktSelectorProviderEntrySchema = z.object({
  provider: ProviderTypeSchema.optional(),
  model: ConfiguredModelSchema.optional(),
  providerOptions: NormalizedStepProviderOptionsSchema,
}).strict().superRefine((entry, ctx) => {
  if (entry.provider === undefined && entry.model === undefined && entry.providerOptions === undefined) {
    ctx.addIssue({ code: 'custom', message: "takt_providers.selector must include provider, model, or providerOptions" });
  }
  if (entry.providerOptions !== undefined && !hasProviderOptionsLeaf(entry.providerOptions)) {
    ctx.addIssue({
      code: 'custom',
      path: ['providerOptions'],
      message: 'takt_providers.selector providerOptions must include at least one provider-specific option',
    });
  }
});

export const TaktProvidersSchema = z.object({
  assistant: TaktProviderEntrySchema.optional(),
  selector: TaktSelectorProviderEntrySchema.optional(),
}).strict().refine(
  (entry) => entry.assistant !== undefined || entry.selector !== undefined,
  { message: "takt_providers must include 'assistant' or 'selector'" },
);

/** Custom agent configuration schema */
export const CustomAgentConfigSchema = z.object({
  name: z.string().min(1),
  prompt_file: z.string().optional(),
  prompt: z.string().optional(),
  allowed_tools: z.array(z.string()).optional(),
}).strict().refine(
  (data) => data.prompt_file || data.prompt,
  { message: 'Agent must have prompt_file or prompt' }
);

export const LoggingConfigSchema = z.object({
  level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
  trace: z.boolean().optional(),
  debug: z.boolean().optional(),
  provider_events: z.boolean().optional(),
  usage_events: z.boolean().optional(),
});

export const ObservabilityConfigSchema = z.object({
  enabled: z.boolean().optional(),
  monitor: z.boolean().optional(),
  session_log_exporter: z.boolean().optional(),
  usage_events_phase: z.boolean().optional(),
}).strict();

/** Analytics config schema */
export const AnalyticsConfigSchema = z.object({
  enabled: z.boolean().optional(),
  events_path: z.string().optional(),
  retention_days: z.number().int().positive().optional(),
});

/** Local-only telemetry config schema */
export const TelemetryConfigSchema = z.object({
  routing_decisions: z.boolean().optional(),
}).strict();

/** Language setting schema */
export const LanguageSchema = z.enum(['en', 'ja']);

/** Pipeline execution config schema */
export const PipelineConfigSchema = z.object({
  default_branch_prefix: z.string().optional(),
  commit_message_template: z.string().optional(),
  pr_body_template: z.string().optional(),
}).strict();
