/**
 * Workflow YAML parsing and normalization.
 */

import { join } from 'node:path';
import type { WorkflowArpeggioConfig, WorkflowCommandGatesConfig, WorkflowMachineChecksConfig, WorkflowSystemCommandsConfig, WorkflowMcpServersConfig, WorkflowOverrides, WorkflowRuntimePrepareConfig } from '../../../core/models/config-types.js';
import { WorkflowConfigRawSchema } from '../../../core/models/index.js';
import type {
  WorkflowCallArgValue,
  WorkflowConfig,
  WorkflowStep,
  WorkflowSubworkflowConfig,
} from '../../../core/models/index.js';
import {
  enumerateRawParallelSubSteps,
} from './workflowParallelTraversal.js';
import { normalizeRuntime } from '../configNormalizers.js';
import type {
  FacetResolutionContext,
  WorkflowSections,
} from './resource-resolver.js';
import {
  resolveSectionMapWithSource,
  unwrapResolvedSectionMap,
} from './resource-resolver.js';
import {
  validateWorkflowRuntimePrepare,
  validateWorkflowCommandGates,
  validateWorkflowSystemCommands,
} from './workflowNormalizationPolicies.js';
import { normalizeLoopMonitors } from './workflowLoopMonitorNormalizer.js';
import { normalizeStepFromRaw, type WorkflowLevelDefinitions } from './workflowStepNormalizer.js';
import { resolveCapabilitySets } from './capabilitySetResolver.js';
import { compileFacetPool, type FacetPoolCompilationInput } from './facetPoolCompiler.js';
import { hasOwnFacetPool } from './workflowFacetPoolLookup.js';
import type { ResolvedFacetPool } from '../../../core/models/index.js';
import {
  collectSelectorInstructionRefs,
  expandCallableSubworkflowRaw,
  type WorkflowCallArgResolutionPolicy,
} from './workflowCallableArgResolver.js';
import { prepareCallableSubworkflowDiscoveryArgs } from './workflowCallableDiscoveryArgs.js';
import {
  annotateWorkflowFragmentError,
  parseWorkflowRaw,
  registerWorkflowFragmentErrorSource,
} from './workflowRawParser.js';
import type { WorkflowTrustInfo } from './workflowTrustSource.js';
import { attachWorkflowResolvedSections } from './workflowSourceMetadata.js';
import { withWorkflowConfigErrorPath as withWorkflowStepErrorPath } from '../../../core/workflow/workflow-config-error.js';
import { validateDynamicParallelContracts } from '../../../core/workflow/dynamic-parallel/validator.js';
import { resolveWorkflowWideRules } from './workflowAllStepsRuleResolver.js';
import { MachineCheckRegistry } from './machineCheckDefinitionLoader.js';

type RawSubworkflowParams = NonNullable<ReturnType<typeof WorkflowConfigRawSchema.parse>['subworkflow']>['params'];

function normalizeSubworkflowParams(
  rawParams: NonNullable<RawSubworkflowParams>,
): NonNullable<WorkflowSubworkflowConfig['params']> {
  const params: NonNullable<WorkflowSubworkflowConfig['params']> = {};
  for (const [name, param] of Object.entries(rawParams)) {
    if (param.type === 'workflow_ref') {
      params[name] = {
        type: 'workflow_ref',
        default: param.default,
      };
    } else if (param.type === 'facet_pool_ref') {
      params[name] = {
        type: 'facet_pool_ref',
        default: param.default,
      };
    } else if (param.type === 'companion_ref[]') {
      params[name] = {
        type: 'companion_ref[]',
        default: param.default,
      };
    } else {
      params[name] = {
        type: param.type,
        facetKind: param.facet_kind,
        default: param.default,
      };
    }
  }
  return params;
}

function normalizeSubworkflowConfig(
  raw: ReturnType<typeof WorkflowConfigRawSchema.parse>['subworkflow'],
): WorkflowSubworkflowConfig | undefined {
  if (!raw) {
    return undefined;
  }

  return {
    callable: raw.callable,
    visibility: raw.visibility,
    returns: raw.returns,
    params: raw.params ? normalizeSubworkflowParams(raw.params) : undefined,
  };
}

function rawStepsHaveMachineChecks(steps: RawWorkflowSteps): boolean {
  for (const step of steps) {
    if (step.machine_checks !== undefined) return true;
    const children = step.parallel === undefined
      ? []
      : enumerateRawParallelSubSteps(step.parallel, ['parallel']).map(({ subStep }) => subStep);
    if (rawStepsHaveMachineChecks(children as RawWorkflowSteps)) return true;
  }
  return false;
}

function overridesHaveMachineChecks(overrides: WorkflowOverrides | undefined): boolean {
  return overrides?.machineChecks !== undefined
    || Object.values(overrides?.steps ?? {}).some((step) => step?.machineChecks !== undefined);
}

interface NormalizeWorkflowConfigOptions {
  callableArgs?: Record<string, WorkflowCallArgValue>,
  callableArgPolicy?: WorkflowCallArgResolutionPolicy,
  callableArgMode?: 'runtime' | 'discovery',
  workflowCommandGatesPolicy?: WorkflowCommandGatesConfig,
  workflowMachineChecksPolicy?: WorkflowMachineChecksConfig,
  workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig,
  workflowPath?: string,
  workflowTrustInfo?: WorkflowTrustInfo,
  getMachineCheckRegistry?: () => MachineCheckRegistry,
}

export function normalizeWorkflowConfig(
  raw: unknown,
  workflowDir: string,
  context?: FacetResolutionContext,
  projectOverrides?: WorkflowOverrides,
  globalOverrides?: WorkflowOverrides,
  workflowRuntimePreparePolicy?: WorkflowRuntimePrepareConfig,
  workflowArpeggioPolicy?: WorkflowArpeggioConfig,
  workflowMcpServersPolicy?: WorkflowMcpServersConfig,
  options: NormalizeWorkflowConfigOptions = {},
): WorkflowConfig {
  const {
    callableArgs,
    callableArgPolicy,
    callableArgMode = 'runtime',
    workflowCommandGatesPolicy,
    workflowMachineChecksPolicy,
    workflowSystemCommandsPolicy,
    workflowPath,
    workflowTrustInfo,
    getMachineCheckRegistry: providedMachineCheckRegistry,
  } = options;
  const parsedRaw = parseWorkflowRaw(raw, {
    context,
    workflowPath: workflowPath ?? workflowDir,
    trustInfo: workflowTrustInfo,
  });
  try {
  let machineCheckRegistry: MachineCheckRegistry | undefined;
  const getMachineCheckRegistry = providedMachineCheckRegistry ?? ((): MachineCheckRegistry => {
    machineCheckRegistry ??= new MachineCheckRegistry({
      projectRoot: context?.projectDir ?? workflowDir,
      customCommandsAllowed: workflowMachineChecksPolicy?.customScripts === true,
    });
    return machineCheckRegistry;
  });
  const facetContext: FacetResolutionContext | undefined = context === undefined
    ? undefined
    : {
        ...context,
        assertMachineCheckExists: (uses) => getMachineCheckRegistry().assertExists(uses),
      };
  const callableDiscovery = callableArgMode === 'discovery'
    ? prepareCallableSubworkflowDiscoveryArgs(parsedRaw)
    : { raw: parsedRaw, callableArgs };
  const parsed = expandCallableSubworkflowRaw(
    callableDiscovery.raw,
    {
      args: callableDiscovery.callableArgs ?? callableArgs,
      argPolicy: callableArgPolicy,
      workflowDir,
      context: facetContext,
    },
  );
  const workflowWideRules = resolveWorkflowWideRules(
    parsed.all_steps?.rules,
    context?.projectDir ?? workflowDir,
    context?.lang ?? 'en',
    context?.resourceRoot === undefined ? undefined : join(context.resourceRoot, 'workflows'),
    context?.resourceRoot,
  );
  const selectorInstructionRefs = collectSelectorInstructionRefs(parsed.steps);
  const resolvedPoliciesWithSource = resolveSectionMapWithSource(parsed.policies, workflowDir, 'policies', facetContext);
  const resolvedKnowledgeWithSource = resolveSectionMapWithSource(parsed.knowledge, workflowDir, 'knowledge', facetContext);
  const resolvedInstructionsWithSource = resolveSectionMapWithSource(
    parsed.instructions,
    workflowDir,
    'instructions',
    facetContext,
    undefined,
    selectorInstructionRefs,
  );
  const resolvedReportFormatsWithSource = resolveSectionMapWithSource(parsed.report_formats, workflowDir, 'output-contracts', facetContext);
  const sections: WorkflowSections = {
    personas: parsed.personas,
    resolvedPolicies: unwrapResolvedSectionMap(resolvedPoliciesWithSource),
    resolvedPoliciesWithSource,
    resolvedKnowledge: unwrapResolvedSectionMap(resolvedKnowledgeWithSource),
    resolvedKnowledgeWithSource,
    resolvedInstructions: unwrapResolvedSectionMap(resolvedInstructionsWithSource),
    resolvedInstructionsWithSource,
    resolvedReportFormats: unwrapResolvedSectionMap(resolvedReportFormatsWithSource),
    resolvedReportFormatsWithSource,
  };

  const workflowRuntime = normalizeRuntime(parsed.workflow_config?.runtime);
  validateWorkflowRuntimePrepare(workflowRuntime, workflowRuntimePreparePolicy);
  validateWorkflowCommandGates(parsed.steps, workflowCommandGatesPolicy);
  validateWorkflowSystemCommands(parsed.steps, workflowSystemCommandsPolicy);
  const workflowDefinitions: WorkflowLevelDefinitions = {
    ...(parsed.capabilities !== undefined
      ? { capabilityOptions: resolveCapabilitySets(parsed.capabilities, workflowDir, context) }
      : {}),
    ...(parsed.mcp_servers !== undefined ? { mcpServers: parsed.mcp_servers } : {}),
    ...(
      rawStepsHaveMachineChecks(parsed.steps)
      || overridesHaveMachineChecks(projectOverrides)
      || overridesHaveMachineChecks(globalOverrides)
      ? {
          machineCheckRegistry: getMachineCheckRegistry(),
        }
      : {}
    ),
  };
  const steps: WorkflowStep[] = parsed.steps.map((step, index) =>
    normalizeStepFromRaw(
      step,
      workflowDir,
      sections,
      parsed.schemas,
      ['steps', index],
      undefined,
      facetContext,
      projectOverrides,
      globalOverrides,
      workflowArpeggioPolicy,
      workflowMcpServersPolicy,
      workflowDefinitions,
    ),
  );

  const loopMonitors = normalizeLoopMonitors(parsed.loop_monitors, workflowDir, sections, facetContext);
  validateDynamicParallelContracts(steps, ['steps']);
  const facetPools = compileWorkflowFacetPools(parsed.facet_pools, workflowDir, facetContext, sections);
  validateDynamicFacetsReferences(parsed.steps, facetPools);
  const config: WorkflowConfig = {
    name: parsed.name,
    description: parsed.description,
    subworkflow: normalizeSubworkflowConfig(parsed.subworkflow),
    schemas: parsed.schemas,
    runtime: workflowRuntime,
    personas: parsed.personas,
    policies: sections.resolvedPolicies,
    knowledge: sections.resolvedKnowledge,
    instructions: sections.resolvedInstructions,
    reportFormats: sections.resolvedReportFormats,
    ...(workflowWideRules === undefined ? {} : { allStepsRules: workflowWideRules }),
    steps,
    ...(parsed.repository_identity === undefined ? {} : { repositoryIdentity: parsed.repository_identity }),
    initialStep: parsed.initial_step ?? steps[0]!.name,
    maxSteps: parsed.max_steps,
    loopMonitors,
    ...(facetPools === undefined ? {} : { facetPools }),
  };
  attachWorkflowResolvedSections(config, {
    policies: resolvedPoliciesWithSource,
    knowledge: resolvedKnowledgeWithSource,
    instructions: resolvedInstructionsWithSource,
    'output-contracts': resolvedReportFormatsWithSource,
  });
  registerWorkflowFragmentErrorSource(config, parsedRaw, workflowPath ?? workflowDir);
  return config;
  } catch (error) {
    throw annotateWorkflowFragmentError(
      error,
      parsedRaw,
      workflowPath ?? workflowDir,
    );
  }
}

type RawFacetPools = NonNullable<ReturnType<typeof WorkflowConfigRawSchema.parse>['facet_pools']>;
type RawWorkflowSteps = ReturnType<typeof WorkflowConfigRawSchema.parse>['steps'];

function validateDynamicFacetsReferences(
  steps: RawWorkflowSteps,
  facetPools: Record<string, ResolvedFacetPool> | undefined,
): void {
  const candidates = steps.flatMap((step, index) => [
    { step, path: ['steps', index] as readonly PropertyKey[] },
    ...(step.parallel === undefined
      ? []
      : enumerateRawParallelSubSteps(step.parallel, ['steps', index, 'parallel']).map((entry) => ({
          step: entry.subStep as RawWorkflowSteps[number],
          path: entry.path,
        }))),
  ]);
  for (const { step, path } of candidates) {
    if (step.dynamic_facets === undefined) continue;
    const poolName = step.dynamic_facets.pool;
    const dynamicFacetsPath = [...path, 'dynamic_facets'] as readonly PropertyKey[];
    const stepLabel = path.includes('parallel')
      ? `parallel sub-step "${step.name}"`
      : `step "${step.name}"`;
    if (typeof poolName !== 'string') {
      throw withWorkflowStepErrorPath(
        new Error(`Configuration error: ${stepLabel} has an unresolved facet pool parameter`),
        [...dynamicFacetsPath, 'pool'],
      );
    }
    if (!hasOwnFacetPool(facetPools, poolName)) {
      throw withWorkflowStepErrorPath(
        new Error(`Configuration error: ${stepLabel} references unknown facet pool "${poolName}"`),
        [...dynamicFacetsPath, 'pool'],
      );
    }
    const pool = facetPools![poolName]!;
    const candidateCount = pool.candidates.length;
    if (
      step.dynamic_facets.max_selected !== undefined
      && step.dynamic_facets.max_selected > candidateCount
    ) {
      throw withWorkflowStepErrorPath(
        new Error(
          `Configuration error: ${stepLabel} dynamic_facets.max_selected (${step.dynamic_facets.max_selected}) exceeds candidate count (${candidateCount}) of pool "${poolName}"`,
        ),
        [...dynamicFacetsPath, 'max_selected'],
      );
    }
  }
}

function compileWorkflowFacetPools(
  raw: RawFacetPools | undefined,
  workflowDir: string,
  context: FacetResolutionContext | undefined,
  sections: WorkflowSections,
): Record<string, ResolvedFacetPool> | undefined {
  if (!raw) return undefined;
  const result: Record<string, ResolvedFacetPool> = {};
  for (const [name, pool] of Object.entries(raw)) {
    const input: FacetPoolCompilationInput = 'uses' in pool
      ? { kind: 'external', name, ref: pool.uses }
      : {
        kind: 'inline',
        name,
        policies: pool.policies,
        knowledge: pool.knowledge,
        candidates: pool.candidates.map((c) => ({
          id: c.id,
          description: c.description,
          ...(c.policy === undefined ? {} : { policy: c.policy }),
          ...(c.knowledge === undefined ? {} : { knowledge: c.knowledge }),
        })),
      };
    result[name] = compileFacetPool(input, workflowDir, context, { workflowSections: sections });
  }
  return result;
}
