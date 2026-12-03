import type { MachineCheckEvidence, WorkflowStep } from '../../models/types.js';
import { isNormalOrTeamLeaderWorkflowStep } from '../../models/workflow-types.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';

const MAX_PREVIOUS_RESULTS = 20;
export const MACHINE_CHECK_RESULTS_TAG = 'takt-machine-check-results';
const RESULTS_TAG_LINE = new RegExp(`^<(/?${MACHINE_CHECK_RESULTS_TAG})>(?=\\r?$)`, 'gm');

export function escapeMachineCheckResultTags(variables: Record<string, string | boolean>): Record<string, string | boolean> {
  // Reserve standalone tag lines for the structured block inserted by the builder.
  return Object.fromEntries(Object.entries(variables).map(([key, value]) => [
    key, typeof value === 'string' ? value.replace(RESULTS_TAG_LINE, '&lt;$1&gt;') : value,
  ]));
}

function summarizeCheck(checkId: string, attempts: readonly MachineCheckEvidence[]) {
  const latest = attempts.at(-1);
  return {
    check_id: checkId,
    status: latest?.status ?? 'NOT_RUN',
    attempts,
    ...(latest === undefined ? {} : { latest_result: latest }),
  };
}

export function renderMachineCheckReviewResults(input: {
  readonly step: WorkflowStep;
  readonly entrySequence: number | undefined;
  readonly evidence: readonly MachineCheckEvidence[] | undefined;
  readonly directiveCheckIds: readonly string[];
}): string {
  if (!isNormalOrTeamLeaderWorkflowStep(input.step)) return '';
  const promptContext = input.step.internalPromptContext;
  const teamPart = promptContext?.kind === 'team_part' ? promptContext : undefined;
  const directiveChecks = new Set(input.directiveCheckIds);
  const checkIds = new Set<string>([
    ...directiveChecks,
    ...(input.step.machineChecks?.map((check) => check.uses) ?? []),
    ...(teamPart?.parentMachineCheckIds ?? []),
  ]);
  if (checkIds.size === 0) return '';

  const currentStep = sanitizeSensitiveText(input.step.name);
  const checkOwnerStep = teamPart !== undefined
    ? sanitizeSensitiveText(teamPart.ownerStepName)
    : currentStep;
  const { entrySequence } = input;
  const currentAttempts = new Map<string, MachineCheckEvidence[]>();
  const previousAttempts: MachineCheckEvidence[] = [];
  const upstreamEntries = new Map<string, number>();
  for (const attempt of input.evidence ?? []) {
    if (entrySequence === undefined || !checkIds.has(attempt.uses)) continue;
    if (attempt.entrySequence === entrySequence && attempt.stepName === checkOwnerStep) {
      const current = currentAttempts.get(attempt.uses) ?? [];
      current.push(attempt);
      currentAttempts.set(attempt.uses, current);
    } else if (attempt.entrySequence < entrySequence) {
      previousAttempts.push(attempt);
      if (directiveChecks.has(attempt.uses)) {
        const upstream = upstreamEntries.get(attempt.uses);
        if (upstream === undefined || attempt.entrySequence > upstream) {
          upstreamEntries.set(attempt.uses, attempt.entrySequence);
        }
      }
    }
  }

  const upstreamResults = [...upstreamEntries].map(([checkId, sourceEntry]) => summarizeCheck(
    checkId,
    previousAttempts.filter((attempt) => attempt.uses === checkId && attempt.entrySequence === sourceEntry),
  ));
  const json = JSON.stringify({
    current_step: currentStep,
    current_entry_sequence: entrySequence ?? null,
    current_results: [...checkIds].map((checkId) => summarizeCheck(checkId, currentAttempts.get(checkId) ?? [])),
    ...(upstreamResults.length === 0 ? {} : { upstream_results: upstreamResults }),
    previous_results: previousAttempts
      .filter((attempt) => attempt.entrySequence !== upstreamEntries.get(attempt.uses))
      .slice(-MAX_PREVIOUS_RESULTS),
  }, null, 2);
  return `<${MACHINE_CHECK_RESULTS_TAG}>\n${json}\n</${MACHINE_CHECK_RESULTS_TAG}>`;
}
