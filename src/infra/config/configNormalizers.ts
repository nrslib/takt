import type {
  QualityGate,
  RateLimitFallbackConfig,
  StepProviderOptions,
  WorkflowRuntimeConfig,
} from '../../core/models/workflow-types.js';
import type { z } from 'zod';
import {
  NormalizedTaktSelectorProviderEntrySchema,
  type QualityGatesSchema,
  type MachineChecksSchema,
} from '../../core/models/schema-base.js';
import { ConfiguredModelSchema } from '../../core/models/model-schema.js';
import type { WorkflowOverridesSchema } from '../../core/models/config-schemas.js';
import type { MachineCheckReference } from '../../core/models/machine-check-types.js';
import type { PermissionMode } from '../../core/models/status.js';
import type { ProviderPermissionProfiles } from '../../core/models/provider-profiles.js';
import type {
  AssistantConfig,
  AutoRoutingConfig,
  CacciaConfig,
  MergeConfig,
  FormalSpecMode,
  FormalSpecSetting,
  WorkflowOverrides,
  PersonaProviderEntry,
  PipelineConfig,
  ProviderRoutingConfig,
  ProviderRoutingEntry,
  TaktProviderConfigEntry,
  TaktSelectorProviderConfigEntry,
  TaktProvidersConfig,
  TelemetryConfig,
} from '../../core/models/config-types.js';
import { validateProviderModelRequirements } from './providerModelRequirements.js';
import {
  normalizeConfigProviderReferenceDetailed,
  type ConfigProviderReference,
} from './providerReference.js';
import {
  assertAllowedNormalizedProviderBaseUrls,
  normalizeProviderOptions,
  type NormalizeProviderOptionsOptions,
} from './providerOptions.js';

type RawProviderRoutingEntry = string | {
  type?: string;
  provider?: string;
  model?: string;
  provider_options?: Record<string, unknown>;
};

type RawQualityGate = NonNullable<z.output<typeof QualityGatesSchema>>[number];
type RawMachineCheck = NonNullable<z.output<typeof MachineChecksSchema>>[number];
type RawWorkflowOverrides = z.output<typeof WorkflowOverridesSchema>;
type SerializedQualityGateOverride = { quality_gates?: RawQualityGate[] };
type SerializedStepWorkflowOverride = SerializedQualityGateOverride & { machine_checks?: RawMachineCheck[] };

export function denormalizeCacciaConfig(config: CacciaConfig | undefined): Record<string, unknown> | undefined {
  if (config === undefined) {
    return undefined;
  }

  return {
    ...(config.enabled !== undefined ? { enabled: config.enabled } : {}),
    ...(config.waitTimeoutMs !== undefined ? { wait_timeout_ms: config.waitTimeoutMs } : {}),
    ...(config.maxIterations !== undefined ? { max_iterations: config.maxIterations } : {}),
    ...(config.workflow !== undefined ? { workflow: config.workflow } : {}),
  };
}

export function denormalizeMergeConfig(config: MergeConfig | undefined): Record<string, unknown> | undefined {
  if (config === undefined) return undefined;
  return {
    ...(config.ci === undefined ? {} : { ci: config.ci }),
    ...(config.workflow === undefined ? {} : { workflow: config.workflow }),
    ...(config.prepareWorkflow === undefined ? {} : { prepare_workflow: config.prepareWorkflow }),
    ...(config.method === undefined ? {} : { method: config.method }),
    ...(config.concurrency === undefined ? {} : { concurrency: config.concurrency }),
    ...(config.autoStart === undefined ? {} : { auto_start: config.autoStart }),
    ...(config.includeDraft === undefined ? {} : { include_draft: config.includeDraft }),
    ...(config.includeForks === undefined ? {} : { include_forks: config.includeForks }),
    ...(config.threatCheckMaxDiffBytes === undefined ? {} : { threat_check_max_diff_bytes: config.threatCheckMaxDiffBytes }),
    ...(config.where === undefined ? {} : { where: config.where }),
  };
}

type RawFormalSpecConfig = {
  mode?: FormalSpecMode;
  comments?: boolean;
  model_check_timeout_seconds?: number;
};
type RawFormalSpecSetting = FormalSpecMode | RawFormalSpecConfig;

type RawAutoRoutingConfig = {
  strategy: AutoRoutingConfig['strategy'];
  router: {
    provider: AutoRoutingConfig['router']['provider'];
    model: string;
  };
  candidates: Array<{
    name: string;
    description?: string;
    provider: AutoRoutingConfig['candidates'][number]['provider'];
    model: string;
    routing_tier: AutoRoutingConfig['candidates'][number]['routingTier'];
    provider_options?: Record<string, unknown>;
  }>;
  rules?: AutoRoutingConfig['rules'];
  default_pool: string;
  candidate_pools: AutoRoutingConfig['candidatePools'];
  pool_rules?: AutoRoutingConfig['poolRules'];
};

function normalizeQualityGate(gate: RawQualityGate): QualityGate {
  if (typeof gate === 'string') {
    return gate;
  }
  return {
    type: gate.type,
    ...(gate.run_at === undefined ? {} : { runAt: gate.run_at }),
    ...(gate.name !== undefined ? { name: gate.name } : {}),
    ...(gate.covers !== undefined ? { covers: [...gate.covers] } : {}),
    ...(gate.guidance !== undefined ? { guidance: gate.guidance } : {}),
    command: gate.command,
    ...(gate.cwd !== undefined ? { cwd: gate.cwd } : {}),
    ...(gate.timeout_ms !== undefined ? { timeoutMs: gate.timeout_ms } : {}),
  };
}

export function normalizeQualityGates(gates: RawQualityGate[] | undefined): QualityGate[] | undefined {
  return gates?.map(normalizeQualityGate);
}

function denormalizeQualityGate(gate: QualityGate): RawQualityGate {
  if (typeof gate === 'string') {
    return gate;
  }
  return {
    type: gate.type,
    ...(gate.runAt === undefined ? {} : { run_at: gate.runAt }),
    ...(gate.name !== undefined ? { name: gate.name } : {}),
    ...(gate.covers !== undefined ? { covers: [...gate.covers] } : {}),
    ...(gate.guidance !== undefined ? { guidance: gate.guidance } : {}),
    command: gate.command,
    ...(gate.cwd !== undefined ? { cwd: gate.cwd } : {}),
    ...(gate.timeoutMs !== undefined ? { timeout_ms: gate.timeoutMs } : {}),
  };
}

function denormalizeQualityGates(gates: QualityGate[] | undefined): RawQualityGate[] | undefined {
  return gates?.map(denormalizeQualityGate);
}

export function normalizeMachineChecks(checks: RawMachineCheck[] | undefined): MachineCheckReference[] | undefined {
  return checks?.map((check) => ({
    uses: check.uses,
    ...(check.enforcement === undefined ? {} : { enforcement: check.enforcement }),
    ...(check.max_attempts === undefined ? {} : { maxAttempts: check.max_attempts }),
    ...(check.on_exhausted === undefined ? {} : { onExhausted: check.on_exhausted }),
  }));
}

function denormalizeMachineChecks(checks: MachineCheckReference[] | undefined): RawMachineCheck[] | undefined {
  return checks?.map((check) => ({
    uses: check.uses,
    ...(check.enforcement === undefined ? {} : { enforcement: check.enforcement }),
    ...(check.maxAttempts === undefined ? {} : { max_attempts: check.maxAttempts }),
    ...(check.onExhausted === undefined ? {} : { on_exhausted: check.onExhausted }),
  }));
}

function assertNormalizedProviderOptions(
  path: string,
  providerOptions: unknown,
): void {
  if (providerOptions !== undefined) {
    return;
  }

  throw new Error(
    `Configuration error: ${path}.provider_options must include at least one provider-specific option`,
  );
}

export function normalizeRuntime(
  runtime: { prepare?: string[] } | undefined,
): WorkflowRuntimeConfig | undefined {
  if (!runtime?.prepare || runtime.prepare.length === 0) {
    return undefined;
  }
  return { prepare: [...new Set(runtime.prepare)] };
}

export function normalizeRateLimitFallback(
  raw: { switch_chain?: Array<{ provider: RateLimitFallbackConfig['switchChain'][number]['provider']; model?: string }> } | undefined,
): RateLimitFallbackConfig | undefined {
  if (!raw) {
    return undefined;
  }
  const switchChain = raw.switch_chain ?? [];
  return {
    switchChain: switchChain.map((entry, index) => {
      validateProviderModelRequirements(entry.provider, entry.model, {
        modelFieldName: `Configuration error: rate_limit_fallback.switch_chain[${index}].model`,
      });
      return {
        provider: entry.provider,
        ...(entry.model !== undefined ? { model: entry.model } : {}),
      };
    }),
  };
}

export function normalizeAutoRoutingConfig(
  raw: RawAutoRoutingConfig | undefined,
  options: NormalizeProviderOptionsOptions = {},
): AutoRoutingConfig | undefined {
  if (!raw) {
    return undefined;
  }

  validateProviderModelRequirements(raw.router.provider, raw.router.model, {
    modelFieldName: 'Configuration error: auto_routing.router.model',
  });
  return {
    strategy: raw.strategy,
    router: {
      provider: raw.router.provider,
      model: raw.router.model,
    },
    candidates: raw.candidates.map((candidate, index) => {
      validateProviderModelRequirements(candidate.provider, candidate.model, {
        modelFieldName: `Configuration error: auto_routing.candidates[${index}].model`,
      });
      return {
        name: candidate.name,
        ...(candidate.description !== undefined ? { description: candidate.description } : {}),
        provider: candidate.provider,
        model: candidate.model,
        routingTier: candidate.routing_tier,
        providerOptions: normalizeProviderOptions(candidate.provider_options, {
          ...options,
          pathPrefix: `auto_routing.candidates[${index}].provider_options`,
        }),
      };
    }),
    rules: raw.rules,
    defaultPool: raw.default_pool,
    candidatePools: raw.candidate_pools,
    poolRules: raw.pool_rules,
  };
}

export function denormalizeAutoRoutingConfig(
  config: AutoRoutingConfig | undefined,
): RawAutoRoutingConfig | undefined {
  if (!config) {
    return undefined;
  }
  if (config.defaultPool === undefined) {
    throw new Error('Cannot serialize auto routing without a default pool');
  }
  if (config.router.model === undefined) {
    throw new Error('Cannot serialize legacy auto_routing.router without a model');
  }
  return {
    strategy: config.strategy,
    router: {
      provider: config.router.provider,
      model: config.router.model,
    },
    candidates: config.candidates.map((candidate, index) => {
      const path = `auto_routing.candidates[${index}]`;
      if (candidate.model === undefined) {
        throw new Error(`Cannot serialize legacy ${path} without a model`);
      }
      const rawProviderOptions = denormalizeProviderOptions(candidate.providerOptions);
      if (candidate.providerOptions !== undefined) {
        assertNormalizedProviderOptions(path, rawProviderOptions);
      }
      return {
        name: candidate.name,
        ...(candidate.description !== undefined ? { description: candidate.description } : {}),
        provider: candidate.provider,
        model: candidate.model,
        routing_tier: candidate.routingTier,
        ...(rawProviderOptions !== undefined ? { provider_options: rawProviderOptions } : {}),
      };
    }),
    ...(config.rules !== undefined ? { rules: config.rules } : {}),
    default_pool: config.defaultPool,
    candidate_pools: config.candidatePools,
    ...(config.poolRules !== undefined ? { pool_rules: config.poolRules } : {}),
  };
}

export function normalizeTelemetryConfig(
  raw: { routing_decisions?: boolean } | undefined,
): TelemetryConfig | undefined {
  if (!raw || raw.routing_decisions === undefined) {
    return undefined;
  }
  return { routingDecisions: raw.routing_decisions };
}

export function denormalizeTelemetryConfig(
  config: TelemetryConfig | undefined,
): Record<string, unknown> | undefined {
  if (!config || config.routingDecisions === undefined) {
    return undefined;
  }
  return { routing_decisions: config.routingDecisions };
}

export function denormalizeRateLimitFallback(
  config: RateLimitFallbackConfig | undefined,
): { switch_chain: Array<{ provider: RateLimitFallbackConfig['switchChain'][number]['provider']; model?: string }> } | undefined {
  if (!config) {
    return undefined;
  }
  return {
    switch_chain: config.switchChain.map((entry) => ({
      provider: entry.provider,
      ...(entry.model !== undefined ? { model: entry.model } : {}),
    })),
  };
}

export function normalizeProviderProfiles(
  raw: Record<string, {
    default_permission_mode: PermissionMode;
    step_permission_overrides?: Record<string, string>;
  }> | undefined,
): ProviderPermissionProfiles | undefined {
  if (!raw) return undefined;

  const entries = Object.entries(raw).map(([provider, profile]) => [
    provider,
    {
      defaultPermissionMode: profile.default_permission_mode,
      stepPermissionOverrides: profile.step_permission_overrides,
    },
  ]);

  return Object.fromEntries(entries) as ProviderPermissionProfiles;
}

export function denormalizeProviderProfiles(
  profiles: ProviderPermissionProfiles | undefined,
): Record<string, { default_permission_mode: string; step_permission_overrides?: Record<string, string> }> | undefined {
  if (!profiles) return undefined;
  const entries = Object.entries(profiles);
  if (entries.length === 0) return undefined;

  return Object.fromEntries(entries.map(([provider, profile]) => [provider, {
    default_permission_mode: profile.defaultPermissionMode,
    ...(profile.stepPermissionOverrides
      ? { step_permission_overrides: profile.stepPermissionOverrides }
      : {}),
  }])) as Record<string, { default_permission_mode: string; step_permission_overrides?: Record<string, string> }>;
}

export function normalizeWorkflowOverrides(
  raw: RawWorkflowOverrides,
): WorkflowOverrides | undefined {
  if (!raw) return undefined;
  return {
    qualityGates: normalizeQualityGates(raw.quality_gates),
    qualityGatesEditOnly: raw.quality_gates_edit_only,
    machineChecks: normalizeMachineChecks(raw.machine_checks),
    machineChecksEditOnly: raw.machine_checks_edit_only,
    steps: raw.steps
      ? Object.fromEntries(
        Object.entries(raw.steps).map(([name, override]) => [
          name,
          {
            qualityGates: normalizeQualityGates(override?.quality_gates),
            machineChecks: normalizeMachineChecks(override?.machine_checks),
          },
        ])
      )
      : undefined,
    personas: raw.personas
      ? Object.fromEntries(
        Object.entries(raw.personas).map(([name, override]) => [
          name,
          { qualityGates: normalizeQualityGates(override?.quality_gates) },
        ])
      )
      : undefined,
  };
}

export function denormalizeWorkflowOverrides(
  overrides: WorkflowOverrides | undefined,
): {
  quality_gates?: RawQualityGate[];
  quality_gates_edit_only?: boolean;
  machine_checks?: RawMachineCheck[];
  machine_checks_edit_only?: boolean;
  steps?: Record<string, SerializedStepWorkflowOverride>;
  personas?: Record<string, SerializedQualityGateOverride>;
} | undefined {
  if (!overrides) return undefined;
  const result: {
    quality_gates?: RawQualityGate[];
    quality_gates_edit_only?: boolean;
    machine_checks?: RawMachineCheck[];
    machine_checks_edit_only?: boolean;
    steps?: Record<string, SerializedStepWorkflowOverride>;
    personas?: Record<string, SerializedQualityGateOverride>;
  } = {};
  if (overrides.qualityGates !== undefined) {
    result.quality_gates = denormalizeQualityGates(overrides.qualityGates);
  }
  if (overrides.qualityGatesEditOnly !== undefined) {
    result.quality_gates_edit_only = overrides.qualityGatesEditOnly;
  }
  if (overrides.machineChecks !== undefined) {
    result.machine_checks = denormalizeMachineChecks(overrides.machineChecks);
  }
  if (overrides.machineChecksEditOnly !== undefined) {
    result.machine_checks_edit_only = overrides.machineChecksEditOnly;
  }
  if (overrides.steps) {
    result.steps = Object.fromEntries(
      Object.entries(overrides.steps).map(([name, override]) => {
        const stepOverride: SerializedStepWorkflowOverride = {};
        if (override.qualityGates !== undefined) {
          stepOverride.quality_gates = denormalizeQualityGates(override.qualityGates);
        }
        if (override.machineChecks !== undefined) {
          stepOverride.machine_checks = denormalizeMachineChecks(override.machineChecks);
        }
        return [name, stepOverride];
      })
    );
  }
  if (overrides.personas) {
    result.personas = Object.fromEntries(
      Object.entries(overrides.personas).map(([name, override]) => {
        const personaOverride: SerializedQualityGateOverride = {};
        if (override.qualityGates !== undefined) {
          personaOverride.quality_gates = denormalizeQualityGates(override.qualityGates);
        }
        return [name, personaOverride];
      })
    );
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function normalizePersonaProviders(
  raw: Record<string, RawProviderRoutingEntry> | undefined,
  options: NormalizeProviderOptionsOptions = {},
): Record<string, PersonaProviderEntry> | undefined {
  return normalizeProviderRoutingEntries(raw, 'persona_providers', options);
}

export function denormalizePersonaProviders(
  personaProviders: Record<string, PersonaProviderEntry> | undefined,
): Record<string, Record<string, unknown>> | undefined {
  return denormalizeProviderRoutingEntries(personaProviders, 'persona_providers');
}

function normalizeProviderRoutingEntries<TEntry extends PersonaProviderEntry>(
  raw: Record<string, RawProviderRoutingEntry> | undefined,
  pathPrefix: string,
  options: NormalizeProviderOptionsOptions,
  allowProviderOnlyOpenCode = false,
): Record<string, TEntry> | undefined {
  if (!raw) return undefined;
  const entries = Object.entries(raw);
  if (entries.length === 0) return undefined;

  return Object.fromEntries(entries.map(([key, entry]) => {
    const path = `${pathPrefix}.${key}`;
    const rawProviderOptions = typeof entry === 'string' ? undefined : entry.provider_options;
    const normalizedReference = normalizeConfigProviderReferenceDetailed(
      (typeof entry === 'string' ? entry : (entry.provider ?? entry.type)) as ConfigProviderReference<NonNullable<TEntry['provider']>>,
      typeof entry === 'string' ? undefined : entry.model,
      rawProviderOptions,
      {
        ...options,
        pathPrefix: `${path}.provider_options`,
      },
    );
    if (rawProviderOptions !== undefined) {
      assertNormalizedProviderOptions(path, normalizedReference.providerOptions);
    }
    const normalizedEntry: PersonaProviderEntry = {
      ...(normalizedReference.provider !== undefined ? { provider: normalizedReference.provider } : {}),
      ...(normalizedReference.model !== undefined ? { model: normalizedReference.model } : {}),
      ...(normalizedReference.providerOptions !== undefined
        ? { providerOptions: normalizedReference.providerOptions }
        : {}),
    };
    if (
      normalizedEntry.provider === undefined
      && normalizedEntry.model === undefined
      && normalizedEntry.providerOptions === undefined
    ) {
      throw new Error(
        `Configuration error: ${path} must include at least one of 'provider', 'model', or 'provider_options'`,
      );
    }
    if (
      !allowProviderOnlyOpenCode
      || normalizedEntry.provider !== 'opencode'
      || normalizedEntry.model !== undefined
    ) {
      validateProviderModelRequirements(
        normalizedEntry.provider,
        normalizedEntry.model,
        {
          modelFieldName: `Configuration error: ${path}.model`,
        },
      );
    }
    return [key, normalizedEntry as TEntry];
  }));
}

function denormalizeProviderRoutingEntries<TEntry extends PersonaProviderEntry>(
  entriesByKey: Record<string, TEntry> | undefined,
  pathPrefix: string,
): Record<string, Record<string, unknown>> | undefined {
  if (!entriesByKey) {
    return undefined;
  }

  const entries = Object.entries(entriesByKey);
  if (entries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(entries.map(([key, entry]) => {
    const path = `${pathPrefix}.${key}`;
    const rawEntry: Record<string, unknown> = {};
    if (entry.provider !== undefined) {
      rawEntry.provider = entry.provider;
    }
    if (entry.model !== undefined) {
      rawEntry.model = entry.model;
    }

    const rawProviderOptions = denormalizeProviderOptions(entry.providerOptions);
    if (entry.providerOptions !== undefined) {
      assertNormalizedProviderOptions(path, rawProviderOptions);
    }
    if (rawProviderOptions !== undefined) {
      rawEntry.provider_options = rawProviderOptions;
    }

    if (Object.keys(rawEntry).length === 0) {
      throw new Error(
        `Configuration error: ${path} must include at least one of 'provider', 'model', or 'provider_options'`,
      );
    }

    return [key, rawEntry];
  }));
}

export function normalizeProviderRouting(
  raw: {
    personas?: Record<string, RawProviderRoutingEntry>;
    tags?: Record<string, RawProviderRoutingEntry>;
    steps?: Record<string, RawProviderRoutingEntry>;
  } | undefined,
  options: NormalizeProviderOptionsOptions = {},
): ProviderRoutingConfig | undefined {
  if (!raw) return undefined;
  const result: ProviderRoutingConfig = {
    personas: normalizeProviderRoutingEntries<ProviderRoutingEntry>(raw.personas, 'provider_routing.personas', options, true),
    tags: normalizeProviderRoutingEntries<ProviderRoutingEntry>(raw.tags, 'provider_routing.tags', options, true),
    steps: normalizeProviderRoutingEntries<ProviderRoutingEntry>(raw.steps, 'provider_routing.steps', options, true),
  };
  return result.personas || result.tags || result.steps ? result : undefined;
}

export function denormalizeProviderRouting(
  providerRouting: ProviderRoutingConfig | undefined,
): {
  personas?: Record<string, Record<string, unknown>>;
  tags?: Record<string, Record<string, unknown>>;
  steps?: Record<string, Record<string, unknown>>;
} | undefined {
  if (!providerRouting) return undefined;
  const result = {
    personas: denormalizeProviderRoutingEntries(providerRouting.personas, 'provider_routing.personas'),
    tags: denormalizeProviderRoutingEntries(providerRouting.tags, 'provider_routing.tags'),
    steps: denormalizeProviderRoutingEntries(providerRouting.steps, 'provider_routing.steps'),
  };
  return result.personas || result.tags || result.steps ? result : undefined;
}

export function normalizePipelineConfig(raw: {
  default_branch_prefix?: string;
  commit_message_template?: string;
  pr_body_template?: string;
} | undefined): PipelineConfig | undefined {
  if (!raw) return undefined;
  const { default_branch_prefix, commit_message_template, pr_body_template } = raw;
  if (default_branch_prefix === undefined && commit_message_template === undefined && pr_body_template === undefined) {
    return undefined;
  }
  return {
    defaultBranchPrefix: default_branch_prefix,
    commitMessageTemplate: commit_message_template,
    prBodyTemplate: pr_body_template,
  };
}

export function normalizeAssistantConfig(
  raw: { init_files?: string[]; formal_spec?: RawFormalSpecSetting } | undefined,
): AssistantConfig | undefined {
  const initFiles = raw?.init_files?.length ? raw.init_files : undefined;
  if (initFiles === undefined && raw?.formal_spec === undefined) {
    return undefined;
  }
  return {
    ...(initFiles !== undefined ? { initFiles } : {}),
    ...(raw?.formal_spec !== undefined ? { formalSpec: normalizeFormalSpecSetting(raw.formal_spec) } : {}),
  };
}

function normalizeFormalSpecSetting(setting: RawFormalSpecSetting | FormalSpecSetting): FormalSpecSetting {
  if (typeof setting !== 'object' || setting === null) {
    return setting;
  }
  const rawSetting = setting as {
    mode?: FormalSpecMode;
    comments?: boolean;
    model_check_timeout_seconds?: number;
    modelCheckTimeoutSeconds?: number;
  };
  const modelCheckTimeoutSeconds = rawSetting.model_check_timeout_seconds
    ?? rawSetting.modelCheckTimeoutSeconds;
  return {
    ...(rawSetting.mode !== undefined ? { mode: rawSetting.mode } : {}),
    ...(rawSetting.comments !== undefined ? { comments: rawSetting.comments } : {}),
    ...(modelCheckTimeoutSeconds !== undefined ? { modelCheckTimeoutSeconds } : {}),
  };
}

function denormalizeFormalSpecSetting(setting: FormalSpecSetting): RawFormalSpecSetting {
  if (typeof setting !== 'object' || setting === null) {
    return setting;
  }
  return {
    ...(setting.mode !== undefined ? { mode: setting.mode } : {}),
    ...(setting.comments !== undefined ? { comments: setting.comments } : {}),
    ...(setting.modelCheckTimeoutSeconds !== undefined
      ? { model_check_timeout_seconds: setting.modelCheckTimeoutSeconds }
      : {}),
  };
}

export function denormalizeAssistantConfig(
  config: AssistantConfig | undefined,
): { init_files?: string[]; formal_spec?: RawFormalSpecSetting } | undefined {
  const initFiles = config?.initFiles?.length ? config.initFiles : undefined;
  if (initFiles === undefined && config?.formalSpec === undefined) {
    return undefined;
  }
  return {
    ...(initFiles !== undefined ? { init_files: initFiles } : {}),
    ...(config?.formalSpec !== undefined ? { formal_spec: denormalizeFormalSpecSetting(config.formalSpec) } : {}),
  };
}

export function normalizeTaktProviders(raw: {
  assistant?: {
    provider?: TaktProviderConfigEntry['provider'];
    model?: string;
  };
  selector?: {
    provider?: TaktProviderConfigEntry['provider'];
    model?: string;
    provider_options?: Record<string, unknown>;
  };
} | undefined, options: NormalizeProviderOptionsOptions = {}): TaktProvidersConfig | undefined {
  if (!raw) {
    return undefined;
  }
  const normalizedAssistant = normalizeTaktAssistantProvider(raw.assistant);
  const normalizedSelector = normalizeTaktSelectorProvider(raw.selector, options);
  if (!normalizedAssistant && !normalizedSelector) {
    return undefined;
  }
  return {
    ...(normalizedAssistant ? { assistant: normalizedAssistant } : {}),
    ...(normalizedSelector ? { selector: normalizedSelector } : {}),
  };
}

export function normalizeTaktSelectorProvider(
  selector: { provider?: TaktProviderConfigEntry['provider']; model?: string; provider_options?: Record<string, unknown> } | undefined,
  options: NormalizeProviderOptionsOptions = {},
): TaktSelectorProviderConfigEntry | undefined {
  if (!selector) return undefined;
  const providerOptions = normalizeProviderOptions(selector.provider_options, options);
  const model = selector.model === undefined
    ? undefined
    : ConfiguredModelSchema.parse(selector.model);
  if (selector.provider === undefined && model === undefined && providerOptions === undefined) {
    throw new Error("Configuration error: 'takt_providers.selector' must include provider, model, or provider_options.");
  }
  return {
    ...(selector.provider !== undefined ? { provider: selector.provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(providerOptions !== undefined ? { providerOptions } : {}),
  };
}

export function normalizeTaktAssistantProvider(
  assistant:
    | {
      provider?: TaktProviderConfigEntry['provider'];
      model?: string;
    }
    | undefined,
): TaktProviderConfigEntry | undefined {
  if (!assistant) {
    return undefined;
  }
  const { provider, model } = assistant;
  if (provider === undefined && model === undefined) {
    throw new Error("Configuration error: 'takt_providers.assistant' must include provider or model.");
  }
  validateProviderModelRequirements(
    provider,
    model,
    {
      modelFieldName: 'Configuration error: takt_providers.assistant.model',
    },
  );
  if (provider !== undefined) {
    return {
      provider,
      ...(model !== undefined ? { model } : {}),
    };
  }
  if (model === undefined) {
    throw new Error("Configuration error: 'takt_providers.assistant' must include provider or model.");
  }
  return { model };
}

export function buildRawTaktProvidersOrThrow(
  taktProviders: TaktProvidersConfig | undefined,
  options: NormalizeProviderOptionsOptions = {},
): { assistant?: TaktProviderConfigEntry; selector?: { provider?: TaktSelectorProviderConfigEntry['provider']; model?: string; provider_options?: Record<string, unknown> } } | undefined {
  if (taktProviders === undefined) {
    return undefined;
  }
  const assistant = normalizeTaktAssistantProvider(taktProviders.assistant);
  const selector = taktProviders.selector === undefined
    ? undefined
    : NormalizedTaktSelectorProviderEntrySchema.parse(taktProviders.selector);
  assertAllowedNormalizedProviderBaseUrls(selector?.providerOptions, options);
  if (!assistant && !selector) {
    throw new Error("Configuration error: 'takt_providers' must include assistant or selector.");
  }
  return {
    ...(assistant ? { assistant } : {}),
    ...(selector ? {
      selector: {
        ...(selector.provider !== undefined ? { provider: selector.provider } : {}),
        ...(selector.model !== undefined ? { model: selector.model } : {}),
        ...(selector.providerOptions !== undefined ? { provider_options: denormalizeProviderOptions(selector.providerOptions) } : {}),
      },
    } : {}),
  };
}

/**
 * Serialize supported internal provider options to legacy YAML keys, omitting unset values.
 * Reject runtime-only DeepSeek effort instead of silently losing it during persistence.
 */
export function denormalizeProviderOptions(
  providerOptions: StepProviderOptions | undefined,
): Record<string, unknown> | undefined {
  if (!providerOptions) {
    return undefined;
  }
  if (providerOptions.deepseekHarness?.reasoningEffort !== undefined) {
    throw new Error(
      'Configuration error: DeepSeek reasoning_effort cannot be saved in legacy provider_options; '
      + 'use runtime profile options or the standard environment override.',
    );
  }

  const raw: Record<string, unknown> = {};
  if (
    providerOptions.codex?.baseUrl !== undefined
    || providerOptions.codex?.networkAccess !== undefined
    || providerOptions.codex?.permissionControl !== undefined
    || providerOptions.codex?.configProfile !== undefined
    || providerOptions.codex?.readonlyPermissionBase !== undefined
    || providerOptions.codex?.reasoningEffort !== undefined
    || providerOptions.codex?.fastMode !== undefined
    || providerOptions.codex?.guards?.callTimeoutMs !== undefined
    || providerOptions.codex?.skills?.repo !== undefined
    || providerOptions.codex?.skills?.user !== undefined
  ) {
    raw.codex = {
      ...(providerOptions.codex.baseUrl !== undefined
        ? { base_url: providerOptions.codex.baseUrl }
        : {}),
      ...(providerOptions.codex.networkAccess !== undefined
        ? { network_access: providerOptions.codex.networkAccess }
        : {}),
      ...(providerOptions.codex.permissionControl !== undefined
        ? { permission_control: providerOptions.codex.permissionControl }
        : {}),
      ...(providerOptions.codex.configProfile !== undefined
        ? { config_profile: providerOptions.codex.configProfile }
        : {}),
      ...(providerOptions.codex.readonlyPermissionBase !== undefined
        ? { readonly_permission_base: providerOptions.codex.readonlyPermissionBase }
        : {}),
      ...(providerOptions.codex.reasoningEffort !== undefined
        ? { reasoning_effort: providerOptions.codex.reasoningEffort }
        : {}),
      ...(providerOptions.codex.fastMode !== undefined
        ? { fast_mode: providerOptions.codex.fastMode }
        : {}),
      ...(providerOptions.codex.skills?.repo !== undefined || providerOptions.codex.skills?.user !== undefined
        ? {
            skills: {
              ...(providerOptions.codex.skills.repo !== undefined
                ? { repo: providerOptions.codex.skills.repo }
                : {}),
              ...(providerOptions.codex.skills.user !== undefined
                ? { user: providerOptions.codex.skills.user }
                : {}),
            },
          }
        : {}),
    };
  }
  if (
    providerOptions.opencode?.networkAccess !== undefined
    || providerOptions.opencode?.skills?.enabled !== undefined
    || providerOptions.opencode?.variant !== undefined
    || providerOptions.opencode?.allowedTools !== undefined
    || providerOptions.opencode?.readonlyDirectories !== undefined
    || providerOptions.opencode?.guards !== undefined
  ) {
    raw.opencode = {
      ...(providerOptions.opencode.skills?.enabled !== undefined
        ? { skills: { enabled: providerOptions.opencode.skills.enabled } }
        : {}),
      ...(providerOptions.opencode.networkAccess !== undefined
        ? { network_access: providerOptions.opencode.networkAccess }
        : {}),
      ...(providerOptions.opencode.variant !== undefined
        ? { variant: providerOptions.opencode.variant }
        : {}),
      ...(providerOptions.opencode.allowedTools !== undefined
        ? { allowed_tools: providerOptions.opencode.allowedTools }
        : {}),
      ...(providerOptions.opencode.readonlyDirectories !== undefined
        ? { readonly_directories: providerOptions.opencode.readonlyDirectories }
        : {}),
      ...(providerOptions.opencode.guards !== undefined
        ? {
            guards: {
              ...(providerOptions.opencode.guards.profile !== undefined
                ? { profile: providerOptions.opencode.guards.profile }
                : {}),
              ...(providerOptions.opencode.guards.modelProfiles !== undefined
                ? { model_profiles: { ...providerOptions.opencode.guards.modelProfiles } }
                : {}),
              ...(providerOptions.opencode.guards.callTimeoutMs !== undefined
                ? { call_timeout_ms: providerOptions.opencode.guards.callTimeoutMs }
                : {}),
              ...(providerOptions.opencode.guards.eventLimit !== undefined
                ? { event_limit: providerOptions.opencode.guards.eventLimit }
                : {}),
              ...(providerOptions.opencode.guards.textByteLimit !== undefined
                ? { text_byte_limit: providerOptions.opencode.guards.textByteLimit }
                : {}),
              ...(providerOptions.opencode.guards.reasoningByteLimit !== undefined
                ? { reasoning_byte_limit: providerOptions.opencode.guards.reasoningByteLimit }
                : {}),
            },
          }
        : {}),
    };
  }
  if (providerOptions.codex?.guards?.callTimeoutMs !== undefined) {
    raw.codex = {
      ...(raw.codex ?? {}),
      guards: { call_timeout_ms: providerOptions.codex.guards.callTimeoutMs },
    };
  }
  if (providerOptions.claude) {
    const claude: Record<string, unknown> = {};
    if (providerOptions.claude.baseUrl !== undefined) {
      claude.base_url = providerOptions.claude.baseUrl;
    }
    if (providerOptions.claude.allowedTools !== undefined) {
      claude.allowed_tools = providerOptions.claude.allowedTools;
    }
    if (providerOptions.claude.effort !== undefined) {
      claude.effort = providerOptions.claude.effort;
    }
    if (providerOptions.claude.guards?.callTimeoutMs !== undefined) {
      claude.guards = { call_timeout_ms: providerOptions.claude.guards.callTimeoutMs };
    }
    if (providerOptions.claude.skills?.enabled !== undefined) {
      claude.skills = { enabled: providerOptions.claude.skills.enabled };
    }
    const sandbox: Record<string, unknown> = {};
    if (providerOptions.claude.sandbox?.allowUnsandboxedCommands !== undefined) {
      sandbox.allow_unsandboxed_commands = providerOptions.claude.sandbox.allowUnsandboxedCommands;
    }
    if (providerOptions.claude.sandbox?.excludedCommands !== undefined) {
      sandbox.excluded_commands = providerOptions.claude.sandbox.excludedCommands;
    }
    if (Object.keys(sandbox).length > 0) {
      claude.sandbox = sandbox;
    }
    const permissions: Record<string, unknown> = {};
    if (providerOptions.claude.permissions?.deny !== undefined) {
      permissions.deny = providerOptions.claude.permissions.deny;
    }
    if (providerOptions.claude.permissions?.importUserReadDeny !== undefined) {
      permissions.import_user_read_deny = providerOptions.claude.permissions.importUserReadDeny;
    }
    if (Object.keys(permissions).length > 0) {
      claude.permissions = permissions;
    }
    if (Object.keys(claude).length > 0) {
      raw.claude = claude;
    }
  }
  if (providerOptions.copilot?.effort !== undefined || providerOptions.copilot?.guards?.callTimeoutMs !== undefined) {
    raw.copilot = {
      ...(providerOptions.copilot.effort !== undefined ? { effort: providerOptions.copilot.effort } : {}),
      ...(providerOptions.copilot.guards?.callTimeoutMs !== undefined
        ? { guards: { call_timeout_ms: providerOptions.copilot.guards.callTimeoutMs } }
        : {}),
    };
  }
  if (providerOptions.kiro?.agent !== undefined || providerOptions.kiro?.effort !== undefined || providerOptions.kiro?.mode !== undefined || providerOptions.kiro?.guards?.callTimeoutMs !== undefined) {
    raw.kiro = {
      ...(providerOptions.kiro.agent !== undefined ? { agent: providerOptions.kiro.agent } : {}),
      ...(providerOptions.kiro.effort !== undefined ? { effort: providerOptions.kiro.effort } : {}),
      ...(providerOptions.kiro.mode !== undefined ? { mode: providerOptions.kiro.mode } : {}),
      ...(providerOptions.kiro.guards?.callTimeoutMs !== undefined
        ? { guards: { call_timeout_ms: providerOptions.kiro.guards.callTimeoutMs } }
        : {}),
    };
  }
  if (providerOptions.cursor?.guards?.callTimeoutMs !== undefined) {
    raw.cursor = {
      guards: {
        ...(providerOptions.cursor.guards.callTimeoutMs !== undefined
          ? { call_timeout_ms: providerOptions.cursor.guards.callTimeoutMs }
          : {}),
      },
    };
  }
  if (providerOptions.devin?.guards?.callTimeoutMs !== undefined) {
    raw.devin = {
      guards: {
        ...(providerOptions.devin.guards.callTimeoutMs !== undefined
          ? { call_timeout_ms: providerOptions.devin.guards.callTimeoutMs }
          : {}),
      },
    };
  }
  if (providerOptions.deepseekHarness !== undefined) {
    const deepseekHarness = {
      ...(providerOptions.deepseekHarness.baseUrl !== undefined
        ? { base_url: providerOptions.deepseekHarness.baseUrl }
        : {}),
      ...(providerOptions.deepseekHarness.maxTokens !== undefined
        ? { max_tokens: providerOptions.deepseekHarness.maxTokens }
        : {}),
      ...(providerOptions.deepseekHarness.requestTimeoutMs !== undefined
        ? { request_timeout_ms: providerOptions.deepseekHarness.requestTimeoutMs }
        : {}),
      ...(providerOptions.deepseekHarness.shutdownTimeoutMs !== undefined
        ? { shutdown_timeout_ms: providerOptions.deepseekHarness.shutdownTimeoutMs }
        : {}),
      ...(providerOptions.deepseekHarness.plugins !== undefined
        ? { plugins: providerOptions.deepseekHarness.plugins.map((plugin) => (
            typeof plugin === 'string' ? plugin : { ...plugin }
          )) }
        : {}),
    };
    if (Object.keys(deepseekHarness).length > 0) {
      raw.deepseek_harness = deepseekHarness;
    }
  }
  if (providerOptions.pi !== undefined) {
    const pi = {
      ...(providerOptions.pi.guards?.callTimeoutMs !== undefined
        ? { guards: { call_timeout_ms: providerOptions.pi.guards.callTimeoutMs } }
        : {}),
      ...(providerOptions.pi.extensions !== undefined ? { extensions: [...providerOptions.pi.extensions] } : {}),
      ...(providerOptions.pi.thinkingLevel !== undefined ? { thinking_level: providerOptions.pi.thinkingLevel } : {}),
      ...(providerOptions.pi.systemPromptMode !== undefined
        ? { system_prompt_mode: providerOptions.pi.systemPromptMode }
        : {}),
      ...(providerOptions.pi.noExtensions !== undefined ? { no_extensions: providerOptions.pi.noExtensions } : {}),
      ...(providerOptions.pi.noSkills !== undefined ? { no_skills: providerOptions.pi.noSkills } : {}),
      ...(providerOptions.pi.noPromptTemplates !== undefined
        ? { no_prompt_templates: providerOptions.pi.noPromptTemplates }
        : {}),
      ...(providerOptions.pi.noThemes !== undefined ? { no_themes: providerOptions.pi.noThemes } : {}),
      ...(providerOptions.pi.noContextFiles !== undefined
        ? { no_context_files: providerOptions.pi.noContextFiles }
        : {}),
    };
    if (Object.keys(pi).length > 0) {
      raw.pi = pi;
    }
  }
  if (providerOptions.claudeTerminal) {
    const claudeTerminal: Record<string, unknown> = {};
    if (providerOptions.claudeTerminal.backend !== undefined) {
      claudeTerminal.backend = providerOptions.claudeTerminal.backend;
    }
    if (providerOptions.claudeTerminal.guards?.callTimeoutMs !== undefined) {
      claudeTerminal.guards = { call_timeout_ms: providerOptions.claudeTerminal.guards.callTimeoutMs };
    }
    if (providerOptions.claudeTerminal.timeoutMs !== undefined) {
      claudeTerminal.timeout_ms = providerOptions.claudeTerminal.timeoutMs;
    }
    if (providerOptions.claudeTerminal.keepSession !== undefined) {
      claudeTerminal.keep_session = providerOptions.claudeTerminal.keepSession;
    }
    if (providerOptions.claudeTerminal.transcriptPollIntervalMs !== undefined) {
      claudeTerminal.transcript_poll_interval_ms = providerOptions.claudeTerminal.transcriptPollIntervalMs;
    }
    if (Object.keys(claudeTerminal).length > 0) {
      raw.claude_terminal = claudeTerminal;
    }
  }

  return Object.keys(raw).length > 0 ? raw : undefined;
}
