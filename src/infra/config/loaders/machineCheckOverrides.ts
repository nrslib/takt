import type { WorkflowOverrides } from '../../../core/models/config-types.js';
import type {
  MachineCheckReference,
  ResolvedMachineCheck,
} from '../../../core/models/machine-check-types.js';
import { withWorkflowConfigErrorPath } from '../../../core/workflow/workflow-config-error.js';
import { getErrorMessage } from '../../../shared/utils/error.js';
import { formatIssuePath } from '../issuePath.js';
import type { MachineCheckRegistry } from './machineCheckDefinitionLoader.js';

type MachineCheckBindingSource = 'global' | 'project' | 'workflow';

interface MachineCheckBinding {
  readonly reference: MachineCheckReference;
  readonly source: MachineCheckBindingSource;
  readonly path: readonly PropertyKey[];
}

export class MachineCheckOverrideResolutionError extends Error {
  constructor(cause: unknown, source: 'global' | 'project', path: readonly PropertyKey[]) {
    super(`${source} ${formatIssuePath(path)}: ${getErrorMessage(cause)}`, { cause });
    this.name = 'MachineCheckOverrideResolutionError';
  }
}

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
  readonly workflowChecksPath: readonly PropertyKey[];
  readonly edit: boolean | undefined;
  readonly inheritCommonChecks: boolean;
  readonly projectOverrides: WorkflowOverrides | undefined;
  readonly globalOverrides: WorkflowOverrides | undefined;
  readonly registry: MachineCheckRegistry | undefined;
}): ResolvedMachineCheck[] | undefined {
  const bindings: MachineCheckBinding[] = [];
  const commonOverridePath = ['workflow_overrides', 'machine_checks'];
  const stepOverridePath = ['workflow_overrides', 'steps', input.stepName, 'machine_checks'];
  const append = (
    references: readonly MachineCheckReference[] | undefined,
    source: MachineCheckBindingSource,
    path: readonly PropertyKey[],
  ): void => {
    references?.forEach((reference, index) => {
      bindings.push({ reference, source, path: [...path, index] });
    });
  };

  if (input.inheritCommonChecks
    && input.globalOverrides?.machineChecks !== undefined
    && (input.globalOverrides.machineChecksEditOnly !== true || input.edit === true)) {
    append(input.globalOverrides.machineChecks, 'global', commonOverridePath);
  }
  append(input.globalOverrides?.steps?.[input.stepName]?.machineChecks, 'global', stepOverridePath);
  if (input.inheritCommonChecks
    && input.projectOverrides?.machineChecks !== undefined
    && (input.projectOverrides.machineChecksEditOnly !== true || input.edit === true)) {
    append(input.projectOverrides.machineChecks, 'project', commonOverridePath);
  }
  append(input.projectOverrides?.steps?.[input.stepName]?.machineChecks, 'project', stepOverridePath);
  append(input.workflowChecks, 'workflow', input.workflowChecksPath);

  const seen = new Set<string>();
  for (const { reference } of bindings) {
    if (seen.has(reference.uses)) {
      throw withWorkflowConfigErrorPath(
        new Error(`Step "${input.stepName}" contains duplicate machine check "${reference.uses}" after applying overrides`),
        input.workflowChecksPath,
      );
    }
    seen.add(reference.uses);
  }
  if (bindings.length === 0) return input.workflowChecks === undefined ? undefined : [];
  const registry = input.registry;
  if (registry === undefined) {
    throw withWorkflowConfigErrorPath(
      new Error(`Step "${input.stepName}" has machine checks but no definition registry`),
      input.workflowChecksPath,
    );
  }
  return bindings.map(({ reference, source, path }) => {
    try {
      return registry.resolve(reference);
    } catch (error) {
      if (source === 'workflow') throw withWorkflowConfigErrorPath(error, path);
      throw new MachineCheckOverrideResolutionError(error, source, path);
    }
  });
}
