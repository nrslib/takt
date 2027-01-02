import type { MachineCheckFinding } from '../../../../../../src/core/models/machine-check-types.js';
import type { SourceDiffHunk } from '../../../../../../src/core/workflow/machine-checks/source-diff.js';

export interface SourceComparison {
  readonly before: string;
  readonly hunks: readonly SourceDiffHunk[];
}

export function inspectSource(
  path: string,
  contents: Buffer,
  compareSource?: (text: string) => SourceComparison | undefined,
): MachineCheckFinding[];
