import type { MachineCheckEvidence, WorkflowStep } from '../../models/types.js';
import { isNormalOrTeamLeaderWorkflowStep } from '../../models/workflow-types.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import { sanitizeMachineCheckEvidence } from './evidence.js';
import { indexMachineCheckIdsByFullFingerprint, isMachineCheckOpaqueId, machineCheckDisplayId, machineCheckEvidenceId, machineCheckOpaqueId } from './attempts.js';

const MAX_PREVIOUS_RESULTS = 20;
export const MACHINE_CHECK_RESULTS_TAG = 'takt-machine-check-results';
const RESULTS_TAG_LINE = new RegExp(`^<(/?${MACHINE_CHECK_RESULTS_TAG})>(?=\\r?$)`, 'gm');

export function escapeMachineCheckResultTags(variables: Record<string, string | boolean>): Record<string, string | boolean> {
  // Reserve standalone tag lines for the structured block inserted by the builder.
  return Object.fromEntries(Object.entries(variables).map(([key, value]) => [
    key, typeof value === 'string' ? value.replace(RESULTS_TAG_LINE, '&lt;$1&gt;') : value,
  ]));
}

export function machineCheckDisplayResolver(
  evidence: readonly MachineCheckEvidence[] | undefined,
): (uses: string) => string {
  const maskedCheckIds = new Set<string>();
  for (const attempt of evidence ?? []) {
    if (attempt.displayUses !== undefined || attempt.artifactCheckId !== undefined || isMachineCheckOpaqueId(attempt.uses)) {
      maskedCheckIds.add(machineCheckEvidenceId(attempt));
    }
  }
  return maskedCheckIds.size === 0 ? machineCheckDisplayId : (uses) => machineCheckDisplayId(uses, maskedCheckIds);
}

function publicAttempt(checkId: string, attempt: MachineCheckEvidence): MachineCheckEvidence {
  const visibleAttempt = sanitizeMachineCheckEvidence(
    attempt.displayUses !== undefined || isMachineCheckOpaqueId(attempt.uses) || checkId === attempt.uses
      ? attempt
      : { ...attempt, displayUses: checkId },
  );
  return { ...visibleAttempt, uses: checkId };
}

function summarizeCheck(checkId: string, attempts: readonly MachineCheckEvidence[]) {
  const visibleAttempts = attempts.map((attempt) => publicAttempt(checkId, attempt));
  const latest = visibleAttempts.at(-1);
  return {
    check_id: checkId,
    status: latest?.status ?? 'NOT_RUN',
    attempts: visibleAttempts,
    ...(latest === undefined ? {} : { latest_result: latest }),
  };
}

export function renderMachineCheckReviewResults(input: {
  readonly step: WorkflowStep;
  readonly entrySequence: number | undefined;
  readonly evidence: readonly MachineCheckEvidence[] | undefined;
  readonly directiveCheckIds: readonly string[];
  readonly displayCheckId?: (uses: string) => string;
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

  const evidence = input.evidence ?? [];
  const checkIdsByFingerprint = evidence.some(({ artifactCheckId }) => artifactCheckId !== undefined)
    ? indexMachineCheckIdsByFullFingerprint(new Set([...checkIds, ...evidence.map(({ uses }) => uses).filter((uses) => !isMachineCheckOpaqueId(uses))]))
    : undefined;
  const currentStep = sanitizeSensitiveText(input.step.name);
  const checkOwnerStep = teamPart !== undefined
    ? sanitizeSensitiveText(teamPart.ownerStepName)
    : currentStep;
  const { entrySequence } = input;
  const currentAttempts = new Map<string, MachineCheckEvidence[]>();
  const previousAttempts: { checkId: string; attempt: MachineCheckEvidence }[] = [];
  const upstreamEntries = new Map<string, number>();
  for (const attempt of evidence) {
    if (entrySequence === undefined) continue;
    const checkId = checkIds.has(attempt.uses) || attempt.artifactCheckId === undefined
      ? attempt.uses
      : checkIdsByFingerprint?.get(machineCheckOpaqueId(attempt.artifactCheckId));
    if (checkId == null || !checkIds.has(checkId)) continue;
    if (attempt.entrySequence === entrySequence && attempt.stepName === checkOwnerStep) {
      const current = currentAttempts.get(checkId) ?? [];
      current.push(attempt);
      currentAttempts.set(checkId, current);
    } else if (attempt.entrySequence < entrySequence) {
      previousAttempts.push({ checkId, attempt });
      if (directiveChecks.has(checkId)) {
        const upstream = upstreamEntries.get(checkId);
        if (upstream === undefined || attempt.entrySequence > upstream) {
          upstreamEntries.set(checkId, attempt.entrySequence);
        }
      }
    }
  }

  const displayCheckId = input.displayCheckId ?? machineCheckDisplayResolver(input.evidence);
  const upstreamResults = [...upstreamEntries].map(([checkId, sourceEntry]) => summarizeCheck(
    displayCheckId(checkId),
    previousAttempts
      .filter(({ checkId: previousCheckId, attempt }) => previousCheckId === checkId && attempt.entrySequence === sourceEntry)
      .map(({ attempt }) => attempt),
  ));
  const json = JSON.stringify({
    current_step: currentStep,
    current_entry_sequence: entrySequence ?? null,
    current_results: [...checkIds].map((checkId) => summarizeCheck(
      displayCheckId(checkId),
      currentAttempts.get(checkId) ?? [],
    )),
    ...(upstreamResults.length === 0 ? {} : { upstream_results: upstreamResults }),
    previous_results: previousAttempts
      .filter(({ checkId, attempt }) => attempt.entrySequence !== upstreamEntries.get(checkId))
      .slice(-MAX_PREVIOUS_RESULTS)
      .map(({ checkId, attempt }) => publicAttempt(displayCheckId(checkId), attempt)),
  }, null, 2);
  return `<${MACHINE_CHECK_RESULTS_TAG}>\n${json}\n</${MACHINE_CHECK_RESULTS_TAG}>`;
}
