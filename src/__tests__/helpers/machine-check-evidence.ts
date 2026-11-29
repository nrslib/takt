import type { MachineCheckEvidence } from '../../core/models/machine-check-types.js';

export function makeMachineCheckEvidence(
  overrides: Partial<MachineCheckEvidence> = {},
): MachineCheckEvidence {
  return {
    uses: 'project/existing-script',
    stepName: 'edit',
    entrySequence: 1,
    enforcement: 'required',
    onExhausted: 'abort',
    status: 'FAIL',
    attempt: 2,
    artifactSequence: 2,
    maxAttempts: 2,
    exhausted: true,
    continuedAfterExhaustion: false,
    startedAt: '2026-11-29T00:00:00.000Z',
    completedAt: '2026-11-29T00:00:01.000Z',
    findings: [{ message: 'not ready', path: 'input.ts', line: 1 }],
    reason: 'check failed',
    exitCode: 7,
    resultPath: '.takt/runs/run-1/machine-checks/steps/edit/project/existing-script/attempts/002/result.json',
    inputPath: '.takt/runs/run-1/machine-checks/steps/edit/project/existing-script/attempts/002/input.json',
    stdoutPath: '.takt/runs/run-1/machine-checks/steps/edit/project/existing-script/attempts/002/stdout.log',
    stderrPath: '.takt/runs/run-1/machine-checks/steps/edit/project/existing-script/attempts/002/stderr.log',
    summaryPath: '.takt/runs/run-1/machine-checks/summary.json',
    ...overrides,
  };
}
