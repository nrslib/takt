import type { MachineCheckEvidence, Language, WorkflowStep } from '../../models/types.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';

export function renderMachineCheckReviewResults(input: {
  readonly step: WorkflowStep;
  readonly entrySequence: number | undefined;
  readonly evidence: readonly MachineCheckEvidence[] | undefined;
  readonly directiveCheckIds: readonly string[];
  readonly language: Language;
}): string {
  const evidence = input.evidence ?? [];
  const currentAttempts = evidence.filter((attempt) => (
    attempt.entrySequence === input.entrySequence
  ));
  const checkIds = new Set<string>([
    ...input.directiveCheckIds,
    ...(input.step.machineChecks ?? []).map((check) => check.uses),
    ...currentAttempts.map((attempt) => attempt.uses),
  ]);
  if (checkIds.size === 0 && evidence.length === 0) {
    return input.language === 'ja'
      ? '未実行です。結果がないことを PASS とみなさないでください。'
      : 'NOT RUN. Do not interpret missing results as PASS.';
  }
  const currentResults = [...checkIds].map((checkId) => {
    const attempts = currentAttempts.filter((attempt) => attempt.uses === checkId);
    const latest = attempts.at(-1);
    return {
      check_id: checkId,
      status: latest?.status ?? 'NOT_RUN',
      attempts,
      ...(latest === undefined ? {} : { latest_result: latest }),
    };
  });
  const currentAttemptSet = new Set(currentAttempts);
  return JSON.stringify({
    current_step: sanitizeSensitiveText(input.step.name),
    current_entry_sequence: input.entrySequence ?? null,
    current_results: currentResults,
    previous_results: evidence.filter((attempt) => !currentAttemptSet.has(attempt)),
  }, null, 2);
}
