import type { MachineCheckFinding } from '../../../../../../src/core/models/machine-check-types.js';

export function findRedundantOptionalCalls(sourceText: string, fileName?: string): MachineCheckFinding[];
export function inspectSource(path: string, contents: Buffer): MachineCheckFinding[];
