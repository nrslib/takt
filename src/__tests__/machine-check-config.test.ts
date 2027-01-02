import { describe, expect, it } from 'vitest';
import type { MachineCheckReference } from '../core/models/machine-check-types.js';
import { applyMachineCheckOverrides } from '../infra/config/loaders/machineCheckOverrides.js';
import {
  denormalizeWorkflowOverrides,
  normalizeWorkflowOverrides,
} from '../infra/config/configNormalizers.js';
import { WorkflowOverridesSchema } from '../core/models/config-schemas.js';
import { MachineCheckDefinitionSchema } from '../core/workflow/machine-checks/definition-schema.js';

function registry(): NonNullable<Parameters<typeof applyMachineCheckOverrides>[0]['registry']> {
  return {
    resolve: (reference: MachineCheckReference) => ({
      ...reference,
      enforcement: reference.enforcement ?? 'required',
      maxAttempts: reference.maxAttempts ?? 3,
      onExhausted: reference.onExhausted ?? 'abort',
      definition: {
        name: reference.uses,
        source: 'builtin',
        sourcePath: '/checks/builtin.yaml',
        executor: { type: 'builtin', check: 'redundant_optional_call' },
        applicability: {},
        defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 3, onExhausted: 'abort' },
      },
    }),
    resolveDefaultEditCheck: () => undefined,
  };
}

describe('machine check configuration', () => {
  it('normalizes and serializes shared, step, enforcement, and edit-only settings', () => {
    const raw = WorkflowOverridesSchema.parse({
      machine_checks: [{ uses: 'custom/global', enforcement: 'required', max_attempts: 1, on_exhausted: 'continue' }],
      machine_checks_edit_only: true,
      steps: { edit: { machine_checks: [{ uses: 'custom/step' }] } },
    });

    const normalized = normalizeWorkflowOverrides(raw);

    expect(normalized).toMatchObject({
      machineChecks: [{ uses: 'custom/global', enforcement: 'required', maxAttempts: 1, onExhausted: 'continue' }],
      machineChecksEditOnly: true,
      steps: { edit: { machineChecks: [{ uses: 'custom/step' }] } },
    });
    expect(denormalizeWorkflowOverrides(normalized)).toEqual(raw);
  });

  it.each([
    {
      inheritCommonChecks: true,
      expected: ['custom/global', 'custom/global-step', 'custom/project', 'custom/project-step', 'custom/workflow'],
    },
    {
      inheritCommonChecks: false,
      expected: ['custom/global-step', 'custom/project-step', 'custom/workflow'],
    },
  ])('composes step and workflow checks with inheritCommonChecks=$inheritCommonChecks', ({
    inheritCommonChecks, expected,
  }) => {
    const result = applyMachineCheckOverrides({
      stepName: 'edit',
      workflowChecks: [{ uses: 'custom/workflow' }],
      workflowChecksPath: ['steps', 0, 'machine_checks'],
      edit: true,
      includeDefaultEditCheck: true,
      inheritCommonChecks,
      globalOverrides: {
        machineChecks: [{ uses: 'custom/global' }],
        steps: { edit: { machineChecks: [{ uses: 'custom/global-step', onExhausted: 'continue' }] } },
      },
      projectOverrides: {
        machineChecks: [{ uses: 'custom/project' }],
        steps: { edit: { machineChecks: [{ uses: 'custom/project-step' }] } },
      },
      registry: registry(),
    });

    expect(result?.map((check) => check.uses)).toEqual(expected);
    expect(result?.find((check) => check.uses === 'custom/global-step')?.onExhausted).toBe('continue');
  });

  it('filters shared checks independently by edit while retaining step-specific checks', () => {
    const result = applyMachineCheckOverrides({
      stepName: 'review',
      workflowChecks: undefined,
      workflowChecksPath: ['steps', 0, 'machine_checks'],
      edit: false,
      includeDefaultEditCheck: false,
      inheritCommonChecks: true,
      globalOverrides: {
        machineChecks: [{ uses: 'custom/global' }],
        machineChecksEditOnly: true,
        steps: { review: { machineChecks: [{ uses: 'custom/review' }] } },
      },
      projectOverrides: {
        machineChecks: [{ uses: 'custom/project' }],
        machineChecksEditOnly: false,
      },
      registry: registry(),
    });

    expect(result?.map((check) => check.uses)).toEqual(['custom/review', 'custom/project']);
  });

  it('filters edit-only shared checks before checking for duplicate IDs', () => {
    const options = {
      stepName: 'review',
      workflowChecks: undefined,
      workflowChecksPath: ['steps', 0, 'machine_checks'],
      inheritCommonChecks: true,
      globalOverrides: {
        machineChecks: [{ uses: 'custom/review' }],
        machineChecksEditOnly: true,
        steps: { review: { machineChecks: [{ uses: 'custom/review' }] } },
      },
      projectOverrides: undefined,
      registry: registry(),
    };

    expect(applyMachineCheckOverrides({ ...options, edit: false, includeDefaultEditCheck: false })?.map((check) => check.uses))
      .toEqual(['custom/review']);
    expect(() => applyMachineCheckOverrides({ ...options, edit: true, includeDefaultEditCheck: true }))
      .toThrow(/duplicate machine check "custom\/review"/i);
  });

  it('rejects machine checks on persona overrides and invalid attempt limits', () => {
    expect(WorkflowOverridesSchema.safeParse({
      personas: { coder: { machine_checks: [{ uses: 'custom/check' }] } },
    }).success).toBe(false);
    expect(WorkflowOverridesSchema.safeParse({
      machine_checks: [{ uses: 'custom/check', max_attempts: 0 }],
    }).success).toBe(false);
    expect(WorkflowOverridesSchema.safeParse({
      machine_checks: [{ uses: 'custom/check', enforcement: 'advisory', on_exhausted: 'continue' }],
    }).success).toBe(false);
  });

  it('accepts only command timeouts within the Node.js timer range', () => {
    const definition = {
      name: 'custom/check',
      executor: { type: 'command', command: 'node --version' },
      applicability: {},
      defaults: { scope: 'task_diff' },
    };

    expect(MachineCheckDefinitionSchema.safeParse({
      ...definition,
      executor: { ...definition.executor, timeout_ms: 2_147_483_647 },
    }).success).toBe(true);
    expect(MachineCheckDefinitionSchema.safeParse({
      ...definition,
      executor: { ...definition.executor, timeout_ms: 2_147_483_648 },
    }).success).toBe(false);
  });

  it.each([
    ['src/**', true],
    ['src\\**', true],
    ['{src,test}/**', true],
    ['/repo/src/**', false],
    ['C:/repo/src/**', false],
    ['C:\\repo\\src\\**', false],
    ['C:src/**', false],
    ['//server/share/src/**', false],
    ['\\\\server\\share\\src\\**', false],
    ['src/../**', false],
    ['src\\..\\**', false],
    ['{/repo/src,src}/**', false],
    ['{C:/repo/src,src}/**', false],
    ['src/{..,test}/**', false],
  ])('validates repository-relative applicability glob %s (accepted: %s)', (pattern, accepted) => {
    const result = MachineCheckDefinitionSchema.safeParse({
      name: 'custom/check',
      executor: { type: 'builtin', check: 'redundant_optional_call' },
      applicability: { changed_files: { any: [pattern] } },
      defaults: { scope: 'task_diff' },
    });

    expect(result.success).toBe(accepted);
  });
});
