import { join, normalize } from 'node:path';
import type { MachineCheckEvidence } from '../../core/models/machine-check-types.js';
import { machineCheckFingerprint } from '../../core/workflow/machine-checks/attempts.js';

// Captured from reserveMachineCheckAttempt so terminal tests can use real references without reserving files.
const attemptDirectory = normalize(
  '.takt/runs/run-1/machine-checks/steps/edit-262121c5372b/project/existing-script/attempts/002',
);

export function makeMachineCheckEvidence(
  overrides: Partial<MachineCheckEvidence> = {},
): MachineCheckEvidence {
  const stepName = overrides.stepName ?? 'edit';
  return {
    uses: 'project/existing-script',
    stepName,
    artifactStepId: machineCheckFingerprint(stepName),
    entrySequence: 1,
    branchAncestry: [{
      parallel: machineCheckFingerprint('reviewers'),
      occurrence: 1,
      branch: machineCheckFingerprint(stepName),
    }],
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
    resultPath: join(attemptDirectory, 'result.json'),
    inputPath: join(attemptDirectory, 'input.json'),
    stdoutPath: join(attemptDirectory, 'stdout.log'),
    stderrPath: join(attemptDirectory, 'stderr.log'),
    summaryPath: normalize('.takt/runs/run-1/machine-checks/summary.json'),
    ...overrides,
  };
}
