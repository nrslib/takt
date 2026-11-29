import type { GlobalConfig, ProjectConfig } from '../../../core/models/config-types.js';
import { MachineCheckRegistry } from './machineCheckDefinitionLoader.js';
import { resolveWorkflowMachineChecksPolicy } from './workflowNormalizationPolicies.js';

export function createWorkflowMachineCheckResolver(input: {
  readonly projectDir: string;
  readonly globalConfig: GlobalConfig;
  readonly projectConfig: ProjectConfig;
}) {
  const workflowMachineChecksPolicy = resolveWorkflowMachineChecksPolicy(
    input.globalConfig.workflowMachineChecks,
    input.projectConfig.workflowMachineChecks,
  );
  let machineCheckRegistry: MachineCheckRegistry | undefined;
  return {
    workflowMachineChecksPolicy,
    getMachineCheckRegistry: (): MachineCheckRegistry => {
      machineCheckRegistry ??= new MachineCheckRegistry({
        projectRoot: input.projectDir,
        customCommandsAllowed: workflowMachineChecksPolicy?.customScripts === true,
      });
      return machineCheckRegistry;
    },
  };
}
