import type { MachineCheckFinding } from '../../../../../../src/core/models/machine-check-types.js';

export function inspectSource(path: string, contents: Buffer): MachineCheckFinding[];
