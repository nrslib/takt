import type { WorkflowOverrides } from '../../../core/models/config-types.js';
import type {
  MachineCheckReference,
  ResolvedMachineCheck,
} from '../../../core/models/machine-check-types.js';
import { withWorkflowConfigErrorPath } from '../../../core/workflow/workflow-config-error.js';
import { getErrorMessage } from '../../../shared/utils/error.js';
import { formatIssuePath } from '../issuePath.js';
import { getGlobalConfigPath, getProjectConfigPath } from '../paths.js';
import type { MachineCheckRegistry } from './machineCheckDefinitionLoader.js';

type MachineCheckBindingSource = 'global' | 'project' | 'workflow';

interface MachineCheckBinding {
  readonly reference: MachineCheckReference;
  readonly source: MachineCheckBindingSource;
  readonly path: readonly PropertyKey[];
}

export class MachineCheckOverrideResolutionError extends Error {
  constructor(cause: unknown, source: 'global' | 'project', path: readonly PropertyKey[], configPath?: string) {
    const location = configPath === undefined ? '' : ` (${configPath})`;
    super(`${source} ${formatIssuePath(path)}: ${getErrorMessage(cause)}${location}`, { cause });
    this.name = 'MachineCheckOverrideResolutionError';
  }
}

function bindingResolutionError(error: unknown, { source, path }: MachineCheckBinding): Error {
  return source === 'workflow'
    ? withWorkflowConfigErrorPath(error, path)
    : new MachineCheckOverrideResolutionError(error, source, path);
}

function machineCheckStepOverridePath(stepName: string): readonly string[] {
  return ['workflow_overrides', 'steps', stepName, 'machine_checks'];
}

export function rejectUnsupportedMachineCheckStepOverrides(input: {
  readonly stepName: string;
  readonly projectDir: string;
  readonly reason: string;
  readonly projectOverrides: WorkflowOverrides | undefined;
  readonly globalOverrides: WorkflowOverrides | undefined;
}): void {
  const path = machineCheckStepOverridePath(input.stepName);
  if (input.globalOverrides?.steps?.[input.stepName]?.machineChecks !== undefined) {
    throw new MachineCheckOverrideResolutionError(new Error(input.reason), 'global', path, getGlobalConfigPath());
  }
  if (input.projectOverrides?.steps?.[input.stepName]?.machineChecks !== undefined) {
    throw new MachineCheckOverrideResolutionError(new Error(input.reason), 'project', path, getProjectConfigPath(input.projectDir));
  }
}

export function applyMachineCheckOverrides(input: {
  readonly stepName: string;
  readonly workflowChecks: readonly MachineCheckReference[] | undefined;
  readonly workflowChecksPath: readonly PropertyKey[];
  readonly edit: boolean | undefined;
  readonly includeDefaultEditCheck: boolean;
  readonly inheritCommonChecks: boolean;
  readonly projectOverrides: WorkflowOverrides | undefined;
  readonly globalOverrides: WorkflowOverrides | undefined;
  readonly registry: Pick<MachineCheckRegistry, 'resolve' | 'resolveDefaultEditCheck'> | undefined;
}): ResolvedMachineCheck[] | undefined {
  const bindings: MachineCheckBinding[] = [];
  const commonOverridePath = ['workflow_overrides', 'machine_checks'];
  const stepOverridePath = machineCheckStepOverridePath(input.stepName);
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

  const firstBindings = new Map<string, MachineCheckBinding>();
  for (const binding of bindings) {
    const { uses } = binding.reference;
    const first = firstBindings.get(uses);
    if (first !== undefined) {
      const firstLocation = `${first.source} ${formatIssuePath(first.path)}`;
      throw bindingResolutionError(new Error(
        `Step "${input.stepName}" contains duplicate machine check "${uses}" after applying overrides (first declared in ${firstLocation})`,
      ), binding);
    }
    firstBindings.set(uses, binding);
  }
  const registry = input.registry;
  if (registry === undefined) {
    if (bindings.length === 0) return input.workflowChecks === undefined ? undefined : [];
    throw withWorkflowConfigErrorPath(
      new Error(`Step "${input.stepName}" has machine checks but no definition registry`),
      input.workflowChecksPath,
    );
  }
  const resolved = bindings.map((binding) => {
    try {
      return registry.resolve(binding.reference);
    } catch (error) {
      throw bindingResolutionError(error, binding);
    }
  });
  if (input.inheritCommonChecks && input.includeDefaultEditCheck) {
    const defaultCheck = registry.resolveDefaultEditCheck();
    if (defaultCheck !== undefined && !firstBindings.has(defaultCheck.uses)) {
      resolved.push({ ...defaultCheck, appliedByDefault: true });
    }
  }
  return resolved.length === 0 && input.workflowChecks === undefined ? undefined : resolved;
}
