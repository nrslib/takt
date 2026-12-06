import { MACHINE_CHECK_RESULTS_TAG } from '../../core/workflow/machine-checks/review-results.js';

const RESULTS_BLOCK = new RegExp(`^<${MACHINE_CHECK_RESULTS_TAG}>\\r?\\n([\\s\\S]*?)^</${MACHINE_CHECK_RESULTS_TAG}>\\r?$`, 'gm');

export function findMachineCheckReviewResultsBlock(instruction: string): { text: string; json: string } | undefined {
  const sections = [...instruction.matchAll(RESULTS_BLOCK)];
  if (sections.length > 1) throw new Error('Multiple machine check results blocks');
  const section = sections[0];
  return section === undefined ? undefined : { text: section[0], json: section[1]! };
}

export function parseMachineCheckReviewResults(instruction: string): unknown {
  const section = findMachineCheckReviewResultsBlock(instruction);
  if (section === undefined) throw new Error('Missing machine check results block');
  return JSON.parse(section.json) as unknown;
}
