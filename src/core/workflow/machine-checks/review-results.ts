import type { MachineCheckEvidence, WorkflowStep } from '../../models/types.js';
import type { MachineCheckGuidance } from '../../models/machine-check-types.js';
import { isNormalOrTeamLeaderWorkflowStep } from '../../models/workflow-types.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import { resolveTaskReviewComparison, type TaskReviewScope } from '../review-scope.js';
import { declaredStepEdit } from '../permission-profile-resolution.js';
import { sanitizeMachineCheckEvidence } from './evidence.js';
import { indexMachineCheckIdsByFullFingerprint, isMachineCheckOpaqueId, machineCheckDisplayId, machineCheckEvidenceId, machineCheckOpaqueId } from './attempts.js';
import { fingerprintMachineCheckSources, JAVASCRIPT_SOURCE_EXTENSIONS } from './source-fingerprint.js';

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

function checkedSourceFingerprint(attempt: MachineCheckEvidence | undefined): string | undefined {
  return attempt?.status === 'PASS' && attempt.enforcement === 'required' ? attempt.sourceFingerprint : undefined;
}

function reviewSourceFingerprint(scope: TaskReviewScope | undefined, attempt: MachineCheckEvidence): string | undefined {
  if (scope?.kind !== 'collected') return undefined;
  const { source } = scope;
  if (source.kind === 'pull_request' ? source.diffRange === undefined : source.baseRange.kind === 'unresolved') {
    return undefined;
  }
  try {
    // Older attempts recorded fingerprints for JS/TS without listing their extensions.
    const { sourceExtensions, sourceFingerprintUsesTaskDiff } = attempt;
    const extensions = sourceExtensions === undefined ? JAVASCRIPT_SOURCE_EXTENSIONS : new Set(sourceExtensions);
    const comparisonBase = sourceFingerprintUsesTaskDiff === true ? resolveTaskReviewComparison(scope).baseCommit : undefined;
    return fingerprintMachineCheckSources(scope, extensions, { comparisonBase });
  } catch {
    // Files that cannot be read contribute no proof of current coverage.
    return undefined;
  }
}

function summarizeCheck(checkId: string, attempts: readonly MachineCheckEvidence[], currentFingerprint: string | undefined) {
  const visibleAttempts = attempts.map((attempt) => publicAttempt(checkId, attempt));
  const latest = visibleAttempts.at(-1);
  const lastAttempt = attempts.at(-1);
  const sourceMatches = currentFingerprint !== undefined && currentFingerprint === checkedSourceFingerprint(lastAttempt);
  return {
    check_id: checkId,
    status: latest?.status ?? 'NOT_RUN',
    attempts: visibleAttempts,
    ...(latest === undefined ? {} : { latest_result: latest }),
    ...(sourceMatches ? { verified_current_source: true } : {}),
    ...(sourceMatches && lastAttempt?.sourceExtensions !== undefined
      ? { verified_source_extensions: lastAttempt.sourceExtensions }
      : {}),
  };
}

interface MachineCheckReviewInput {
  readonly step: WorkflowStep;
  readonly entrySequence: number | undefined;
  readonly evidence: readonly MachineCheckEvidence[] | undefined;
  readonly directiveCheckIds: readonly string[];
  readonly displayCheckId?: (uses: string) => string;
  readonly reviewScope?: TaskReviewScope;
}

export interface MachineCheckReviewResults {
  readonly text: string;
  readonly verifiedUpstreamExtensions: ReadonlyMap<string, readonly string[]>;
  readonly upstreamGuidance: ReadonlyMap<string, MachineCheckGuidance | undefined>;
  readonly upstreamCheckIds: ReadonlySet<string>;
}

export function prepareMachineCheckReviewResults(input: MachineCheckReviewInput): MachineCheckReviewResults {
  const verifiedUpstreamExtensions = new Map<string, readonly string[]>();
  const upstreamGuidance = new Map<string, MachineCheckGuidance | undefined>();
  const upstreamCheckIds = new Set<string>();
  if (!isNormalOrTeamLeaderWorkflowStep(input.step)) return { text: '', verifiedUpstreamExtensions, upstreamGuidance, upstreamCheckIds };
  const promptContext = input.step.internalPromptContext;
  const teamPart = promptContext?.kind === 'team_part' ? promptContext : undefined;
  const directiveChecks = new Set(input.directiveCheckIds);
  const boundChecks = [
    ...(input.step.machineChecks?.map((check) => check.uses) ?? []),
    ...(teamPart?.parentMachineCheckIds ?? []),
  ];
  const checkIds = new Set([...directiveChecks, ...boundChecks]);
  const includeDefaultChecks = declaredStepEdit(input.step.edit, input.step.requiredPermissionMode) === false;
  if (checkIds.size === 0 && !includeDefaultChecks) {
    return { text: '', verifiedUpstreamExtensions, upstreamGuidance, upstreamCheckIds };
  }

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
  const priorEntries = new Map<string, { entrySequence: number; attempts: MachineCheckEvidence[] }>();
  for (const attempt of evidence) {
    if (entrySequence === undefined) continue;
    const checkId = checkIds.has(attempt.uses) || attempt.artifactCheckId === undefined
      ? attempt.uses
      : checkIdsByFingerprint?.get(machineCheckOpaqueId(attempt.artifactCheckId)) ?? attempt.uses;
    const requested = checkIds.has(checkId);
    if (requested && attempt.entrySequence === entrySequence && attempt.stepName === checkOwnerStep) {
      const current = currentAttempts.get(checkId) ?? [];
      current.push(attempt);
      currentAttempts.set(checkId, current);
    } else if (attempt.entrySequence < entrySequence) {
      if (requested) previousAttempts.push({ checkId, attempt });
      if (!directiveChecks.has(checkId) && (requested || !includeDefaultChecks)) continue;
      const prior = priorEntries.get(checkId);
      if (prior === undefined || attempt.entrySequence > prior.entrySequence) {
        priorEntries.set(checkId, { entrySequence: attempt.entrySequence, attempts: [attempt] });
      } else if (attempt.entrySequence === prior.entrySequence) {
        prior.attempts.push(attempt);
      }
    }
  }

  const upstreamEntries = [...priorEntries].filter(([checkId, entry]) => {
    if (directiveChecks.has(checkId)) return true;
    const latest = entry.attempts.at(-1);
    // A later explicit execution or inapplicable attempt supersedes an older default result.
    return latest?.appliedByDefault === true && (latest.status === 'PASS' || latest.status === 'FAIL');
  });
  if (checkIds.size === 0 && upstreamEntries.length === 0) {
    return { text: '', verifiedUpstreamExtensions, upstreamGuidance, upstreamCheckIds };
  }
  const fingerprints = new Map<string, string | undefined>();
  const fingerprintFor = (attempt: MachineCheckEvidence | undefined): string | undefined => {
    if (attempt === undefined || checkedSourceFingerprint(attempt) === undefined) return undefined;
    const key = JSON.stringify([attempt.sourceExtensions ?? null, attempt.sourceFingerprintUsesTaskDiff === true]);
    if (!fingerprints.has(key)) fingerprints.set(key, reviewSourceFingerprint(input.reviewScope, attempt));
    return fingerprints.get(key);
  };
  const displayCheckId = input.displayCheckId ?? machineCheckDisplayResolver(input.evidence);
  const upstreamResults = upstreamEntries.map(([checkId, { attempts }]) => {
    upstreamCheckIds.add(checkId);
    const latest = attempts.at(-1);
    const result = summarizeCheck(displayCheckId(checkId), attempts, fingerprintFor(latest));
    if (latest?.definitionGuidance !== undefined) upstreamGuidance.set(checkId, latest.definitionGuidance.content);
    if (includeDefaultChecks && !boundChecks.includes(checkId) && result.verified_current_source === true
      && result.latest_result?.inputPath !== undefined && result.latest_result.resultPath !== undefined) {
      const extensions = latest?.sourceExtensions;
      if (extensions !== undefined) verifiedUpstreamExtensions.set(checkId, extensions);
    }
    return result;
  });
  const json = JSON.stringify({
    current_step: currentStep,
    current_entry_sequence: entrySequence ?? null,
    current_results: [...checkIds].map((checkId) => summarizeCheck(
      displayCheckId(checkId),
      currentAttempts.get(checkId) ?? [],
      fingerprintFor(currentAttempts.get(checkId)?.at(-1)),
    )),
    ...(upstreamResults.length === 0 ? {} : { upstream_results: upstreamResults }),
    previous_results: previousAttempts
      .filter(({ checkId, attempt }) => attempt.entrySequence !== priorEntries.get(checkId)?.entrySequence)
      .slice(-MAX_PREVIOUS_RESULTS)
      .map(({ checkId, attempt }) => publicAttempt(displayCheckId(checkId), attempt)),
  }, null, 2);
  return {
    text: `<${MACHINE_CHECK_RESULTS_TAG}>\n${json}\n</${MACHINE_CHECK_RESULTS_TAG}>`,
    verifiedUpstreamExtensions,
    upstreamGuidance,
    upstreamCheckIds,
  };
}

export function renderMachineCheckReviewResults(input: MachineCheckReviewInput): string {
  return prepareMachineCheckReviewResults(input).text;
}
