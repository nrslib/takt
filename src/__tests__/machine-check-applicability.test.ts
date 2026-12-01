import { describe, expect, it, vi } from 'vitest';
import { evaluateMachineCheckApplicability } from '../core/workflow/machine-checks/applicability.js';

describe('machine check applicability', () => {
  it('matches any changed-file glob and all required tools', () => {
    expect(evaluateMachineCheckApplicability({
      changedFiles: { any: ['**/*.ts', '**/*.tsx'] },
      tools: { all: ['node', 'git'] },
    }, {
      repositoryRoot: '/unused',
      projectRoot: '/unused',
      commandCwd: '/unused',
      changedFiles: ['src/input.ts'],
    }, () => true)).toEqual({ status: 'APPLICABLE' });
  });

  it('returns NOT_APPLICABLE before checking tools when no changed file matches', () => {
    const toolAvailable = vi.fn(() => false);

    expect(evaluateMachineCheckApplicability({
      changedFiles: { any: ['**/*.py'] },
      tools: { all: ['missing'] },
    }, {
      repositoryRoot: '/unused',
      projectRoot: '/unused',
      commandCwd: '/unused',
      changedFiles: ['src/input.ts'],
    }, toolAvailable)).toMatchObject({ status: 'NOT_APPLICABLE' });
    expect(toolAvailable).not.toHaveBeenCalled();
  });

  it('returns ERROR when an applicable check lacks a required tool', () => {
    expect(evaluateMachineCheckApplicability({
      changedFiles: { any: ['**/*.ts'] },
      tools: { all: ['node', 'missing'] },
    }, {
      repositoryRoot: '/unused',
      projectRoot: '/unused',
      commandCwd: '/unused',
      changedFiles: ['src/input.ts'],
    }, (tool) => tool === 'node')).toMatchObject({ status: 'ERROR', reason: expect.stringContaining('missing') });
  });
});
