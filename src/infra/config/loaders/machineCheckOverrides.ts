import type { WorkflowOverrides } from '../../../core/models/config-types.js';
import type {
  MachineCheckReference,
  ResolvedMachineCheck,
} from '../../../core/models/machine-check-types.js';
import type { MachineCheckRegistry } from './machineCheckDefinitionLoader.js';

export function rejectUnsupportedMachineCheckStepOverrides(input: {
  readonly stepName: string;
  readonly projectOverrides: WorkflowOverrides | undefined;
  readonly globalOverrides: WorkflowOverrides | undefined;
}): void {
  if (
    input.globalOverrides?.steps?.[input.stepName]?.machineChecks !== undefined
    || input.projectOverrides?.steps?.[input.stepName]?.machineChecks !== undefined
  ) {
    throw new Error('machine_checks is only supported on agent steps and parallel agent sub-steps');
  }
}

export function applyMachineCheckOverrides(input: {
  readonly stepName: string;
  readonly workflowChecks: readonly MachineCheckReference[] | undefined;
  readonly edit: boolean | undefined;
  readonly inheritCommonChecks: boolean;
  readonly projectOverrides: WorkflowOverrides | undefined;
  readonly globalOverrides: WorkflowOverrides | undefined;
  readonly registry: MachineCheckRegistry | undefined;
}): ResolvedMachineCheck[] | undefined {
  const checks: MachineCheckReference[] = [];
  if (input.inheritCommonChecks
    && input.globalOverrides?.machineChecks !== undefined
    && (input.globalOverrides.machineChecksEditOnly !== true || input.edit === true)) {
    checks.push(...input.globalOverrides.machineChecks);
  }
  const globalStepChecks = input.globalOverrides?.steps?.[input.stepName]?.machineChecks;
  if (globalStepChecks !== undefined) checks.push(...globalStepChecks);
  if (input.inheritCommonChecks
    && input.projectOverrides?.machineChecks !== undefined
    && (input.projectOverrides.machineChecksEditOnly !== true || input.edit === true)) {
    checks.push(...input.projectOverrides.machineChecks);
  }
  const projectStepChecks = input.projectOverrides?.steps?.[input.stepName]?.machineChecks;
  if (projectStepChecks !== undefined) checks.push(...projectStepChecks);
  if (input.workflowChecks !== undefined) checks.push(...input.workflowChecks);

  const seen = new Set<string>();
  for (const check of checks) {
    if (seen.has(check.uses)) {
      throw new Error(`Step "${input.stepName}" contains duplicate machine check "${check.uses}" after applying overrides`);
    }
    seen.add(check.uses);
  }
  if (checks.length === 0) return input.workflowChecks === undefined ? undefined : [];
  const registry = input.registry;
  if (registry === undefined) {
    throw new Error(`Step "${input.stepName}" has machine checks but no definition registry`);
  }
  return checks.map((check) => registry.resolve(check));
}
