import { MACHINE_CHECK_RESULTS_TAG } from '../../core/workflow/machine-checks/review-results.js';

const RESULTS_BLOCK = new RegExp(`^<${MACHINE_CHECK_RESULTS_TAG}>\\r?\\n([\\s\\S]*?)^</${MACHINE_CHECK_RESULTS_TAG}>\\r?$`, 'gm');

export function parseMachineCheckReviewResults(instruction: string): unknown {
  const sections = [...instruction.matchAll(RESULTS_BLOCK)];
  if (sections.length === 0) throw new Error('Missing machine check results block');
  if (sections.length > 1) throw new Error('Multiple machine check results blocks');
  return JSON.parse(sections[0]![1]!) as unknown;
}
