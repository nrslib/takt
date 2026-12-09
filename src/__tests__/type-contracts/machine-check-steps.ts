import type { ResolvedMachineCheck } from '../../core/models/machine-check-types.js';
import type {
  ArpeggioStepConfig,
  ArpeggioWorkflowStep,
  NormalAgentWorkflowStep,
  ParallelWorkflowStep,
  TeamLeaderWorkflowStep,
} from '../../core/models/workflow-types.js';

declare const machineChecks: ResolvedMachineCheck[];
declare const arpeggio: ArpeggioStepConfig;
declare const teamLeader: TeamLeaderWorkflowStep['teamLeader'];
const base = { name: 'verify', personaDisplayName: 'reviewer', instruction: 'Review the source' };

const normal: NormalAgentWorkflowStep = { ...base, machineChecks };
const team: TeamLeaderWorkflowStep = { ...base, teamLeader, machineChecks };
const parallel: ParallelWorkflowStep = {
  ...base,
  parallel: [normal],
  // @ts-expect-error Parallel parents cannot bind machine checks.
  machineChecks,
};
const batch: ArpeggioWorkflowStep = {
  ...base,
  arpeggio,
  // @ts-expect-error Arpeggio steps cannot bind machine checks.
  machineChecks,
};

void team;
void parallel;
void batch;
