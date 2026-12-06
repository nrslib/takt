import { describe, expect, it } from 'vitest';
import { createRunFailure } from '../core/workflow/run/run-failure.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';
import { makeMachineCheckEvidence } from './helpers/machine-check-evidence.js';

describe('createRunFailure', () => {
  it('preserves failure metadata while sanitizing sensitive reason and error text', () => {
    const privateKey = [
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'b3BlbnNzaC1rZXktdjEAAAAA',
      '-----END OPENSSH PRIVATE KEY-----',
    ].join('\n');

    expect(createRunFailure({
      kind: 'step_error',
      step: 'review',
      reason: `before\n${privateKey}\nafter`,
      error: privateKey,
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
    })).toEqual({
      kind: 'step_error',
      step: 'review',
      reason: 'before\n[REDACTED]\nafter',
      error: '[REDACTED]',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
    });
  });

  it('preserves machine check references while sanitizing nested evidence text', () => {
    const privateKey = [
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'b3BlbnNzaC1rZXktdjEAAAAA',
      '-----END OPENSSH PRIVATE KEY-----',
    ].join('\n');
    const evidence = makeMachineCheckEvidence({
      findings: [{ message: privateKey, path: 'input.ts', line: 1 }],
    });

    const failure = createRunFailure({
      kind: 'machine_check',
      step: evidence.stepName,
      reason: 'machine check failed',
      error: 'machine check failed',
      machineCheckEvidence: evidence,
    });

    expect(failure).toMatchObject({
      kind: 'machine_check',
      machineCheckEvidence: {
        uses: evidence.uses,
        attempt: 2,
        resultPath: evidence.resultPath,
        stdoutPath: evidence.stdoutPath,
        stderrPath: evidence.stderrPath,
        summaryPath: evidence.summaryPath,
        findings: [{ message: '[REDACTED]', path: 'input.ts', line: 1 }],
      },
    });
    expect(JSON.stringify(failure)).not.toContain(privateKey);
  });
});
