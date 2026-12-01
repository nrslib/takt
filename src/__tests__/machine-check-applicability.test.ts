import { describe, expect, it, vi } from 'vitest';
import { evaluateMachineCheckApplicability } from '../core/workflow/machine-checks/applicability.js';
import { compileMachineCheckGlob } from '../core/workflow/machine-checks/applicability-glob.js';
import { resolveMachineCheckExecutable } from '../core/workflow/machine-checks/executable.js';

vi.mock('../core/workflow/machine-checks/executable.js', () => ({
  resolveMachineCheckExecutable: vi.fn(),
}));

describe('machine check applicability', () => {
  it('matches repository paths case-sensitively in both literal and wildcard segments', () => {
    const glob = compileMachineCheckGlob('src/**/*.ts');

    expect(glob.match('src/a.ts')).toBe(true);
    expect(glob.match('Src/a.ts')).toBe(false);
    expect(glob.match('src/a.TS')).toBe(false);
  });

  it('matches any changed-file glob and all required tools', () => {
    expect(evaluateMachineCheckApplicability({
      changedFiles: { any: ['**/*.tsx', '**/*.ts'] },
      tools: { all: ['node', 'git'] },
    }, {
      repositoryRoot: '/unused',
      projectRoot: '/unused',
      commandCwd: '/unused',
      changedFiles: ['src/input.ts'],
    }, () => true)).toEqual({ status: 'APPLICABLE' });
  });

  it.each([
    ['**/*.ts', '.storybook/main.ts'],
    ['.github/*/check.ts', '.github/.scripts/check.ts'],
    ['**/{main,check}.@(ts|tsx)', '.github/scripts/check.ts'],
    ['**/*.ts', 'src/.config.ts'],
    ['**/.*.ts', 'src/.config.ts'],
  ])('matches glob %s against changed path %s including hidden entries', (pattern, path) => {
    expect(evaluateMachineCheckApplicability({ changedFiles: { any: [pattern] } }, {
      repositoryRoot: '/unused',
      projectRoot: '/unused',
      commandCwd: '/unused',
      changedFiles: [path],
    })).toEqual({ status: 'APPLICABLE' });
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

  it('returns the executable resolution reasons for all unavailable tools', () => {
    const resolver = vi.mocked(resolveMachineCheckExecutable);
    resolver.mockImplementation((tool) => {
      if (tool === 'node') return '/bin/node';
      if (tool === 'npm') throw new Error('Use a directly executable binary such as node.exe');
      throw new Error(`Executable is unavailable on PATH: ${tool}`);
    });

    const result = evaluateMachineCheckApplicability({ tools: { all: ['node', 'npm', 'check'] } }, {
      repositoryRoot: '/unused',
      projectRoot: '/unused',
      commandCwd: '/unused',
      changedFiles: [],
    });

    expect(resolver.mock.calls.map(([tool]) => tool)).toEqual(['node', 'npm', 'check']);
    expect(result).toMatchObject({
      status: 'ERROR',
      reason: expect.stringMatching(/npm.*node\.exe.*check.*unavailable on PATH/s),
    });
  });
});
