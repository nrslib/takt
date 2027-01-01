import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDocument } from 'yaml';
import type { GlobalConfig } from '../core/models/config-types.js';
import type { ResolvedMachineCheck } from '../core/models/index.js';

const globalState = vi.hoisted(() => ({ config: {} as Partial<GlobalConfig> }));
const fileSystemState = vi.hoisted(() => ({
  denied: undefined as { directory: string; error: NodeJS.ErrnoException } | undefined,
  reads: [] as string[],
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      const path = String(args[0]);
      fileSystemState.reads.push(path);
      if (path === fileSystemState.denied?.directory) throw fileSystemState.denied.error;
      return actual.readdirSync(...args);
    },
  };
});

vi.mock('../infra/config/global/globalConfig.js', () => ({
  loadGlobalConfig: vi.fn((): GlobalConfig => ({
    language: 'en',
    autoFetch: false,
    ...globalState.config,
  })),
}));

import { loadWorkflowFromFile } from '../infra/config/loaders/workflowFileLoader.js';
import { resolveWorkflowCallTarget } from '../infra/config/loaders/workflowCallResolver.js';
import { loadWorkflow } from '../infra/config/loaders/workflowLoader.js';
import { evaluateMachineCheckApplicability } from '../core/workflow/machine-checks/applicability.js';
import { runMachineChecks } from '../core/workflow/machine-checks/runner.js';
import { MachineCheckAttemptTracker } from '../core/workflow/machine-checks/attempts.js';
import { MachineCheckRegistry } from '../infra/config/loaders/machineCheckDefinitionLoader.js';
import { getGlobalConfigDir, getGlobalConfigPath, getProjectConfigPath } from '../infra/config/paths.js';
import { MachineCheckOverrideResolutionError } from '../infra/config/loaders/machineCheckOverrides.js';

const roots: string[] = [];
const emptyCatchCheckId = 'ai-antipattern/empty-catch';

function createProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'takt-machine-check-loader-'));
  roots.push(root);
  mkdirSync(join(root, '.takt', 'workflows'), { recursive: true });
  return root;
}

function writeDefinition(
  root: string,
  name: string,
  defaults: 'advisory' | { maxAttempts: number; onExhausted: 'abort' | 'continue' } = { maxAttempts: 3, onExhausted: 'abort' },
): void {
  const path = join(root, '.takt', 'checks', ...`${name}.yaml`.split('/'));
  mkdirSync(join(path, '..'), { recursive: true });
  const settings = defaults === 'advisory'
    ? 'enforcement: advisory'
    : `enforcement: required\n  max_attempts: ${defaults.maxAttempts}\n  on_exhausted: ${defaults.onExhausted}`;
  writeFileSync(path, `
name: ${name}
executor:
  type: command
  command: ./.takt/quality-gates/check.sh
applicability: {}
defaults:
  scope: task_diff
  ${settings}
`);
}

function writeWorkflow(root: string, machineChecks: string, stepFields = ''): string {
  const path = join(root, '.takt', 'workflows', 'machine.yaml');
  writeFileSync(path, `
name: machine-check-test
initial_step: edit
steps:
  - name: edit
    edit: true
    instruction: Edit the source
    machine_checks: ${machineChecks}
    rules:
      - condition: when(true)
        next: COMPLETE
${stepFields}
`);
  return path;
}

function writeTeamLeaderWorkflow(root: string, options: {
  partEdit: boolean;
  edit?: true;
  machineChecks?: string;
}): string {
  const path = join(root, '.takt', 'workflows', 'team.yaml');
  writeFileSync(path, `
name: team-check-test
steps:
  - name: implement
    instruction: Edit the source
    team_leader:
      part_edit: ${options.partEdit}
${options.edit === true ? '    edit: true' : ''}
${options.machineChecks === undefined ? '' : `    machine_checks: ${options.machineChecks}`}
    rules: [{condition: when(true), next: COMPLETE}]
`);
  return path;
}

function writeUnsupportedStepWorkflow(root: string, kind: 'system' | 'workflow_call'): string {
  const stepName = kind === 'system' ? 'wait' : 'delegate';
  const path = join(root, '.takt', 'workflows', `${kind}.yaml`);
  writeFileSync(path, `
name: unsupported-${kind}
initial_step: ${stepName}
steps:
  - name: ${stepName}
    kind: ${kind}${kind === 'workflow_call' ? '\n    call: child' : ''}
    rules: [{condition: ${kind === 'workflow_call' ? 'COMPLETE' : 'when(true)'}, next: COMPLETE}]
`);
  return path;
}

afterEach(() => {
  globalState.config = {};
  fileSystemState.denied = undefined;
  fileSystemState.reads = [];
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('machine check definition loading', () => {
  it.each(['en', 'ja'] as const)('resolves machine check directives in the shipped %s policy', (language) => {
    const root = createProject();
    writeFileSync(join(root, '.takt', 'config.yaml'), `language: ${language}\n`);
    const path = join(root, '.takt', 'workflows', 'policy.yaml');
    writeFileSync(path, `
name: machine-check-policy-test
initial_step: edit
steps:
  - name: edit
    policy: ai-antipattern
    instruction: Review the source
    machine_checks: []
    rules: [{condition: when(true), next: COMPLETE}]
`);

    const config = loadWorkflowFromFile(path, root);

    const policy = config.steps[0]?.policyContents?.[0];
    const shippedPolicy = fileURLToPath(new URL(`../../builtins/${language}/facets/policies/ai-antipattern.md`, import.meta.url));
    expect(policy?.sourcePath).toBe(shippedPolicy);
    expect(policy?.machineCheckIds).toContain('ai-antipattern/redundant-optional-call');
    expect(policy?.machineCheckIds).toContain(emptyCatchCheckId);
    expect(policy?.content).not.toContain('{{machine_check:');
  });

  it.each(['global', 'project'] as const)(
    'requires permission to reference a %s custom command in a policy directive without a binding',
    (source) => {
      const root = createProject();
      const uses = 'custom/check';
      writeDefinition(source === 'global' ? dirname(getGlobalConfigDir()) : root, uses);
      const policyPath = join(root, '.takt', 'facets', 'policies', 'review.md');
      mkdirSync(dirname(policyPath), { recursive: true });
      writeFileSync(policyPath, `{{machine_check:${uses}}}\n`);
      const workflowPath = writeWorkflow(root, '[]', '    policy: review');

      expect(() => loadWorkflowFromFile(workflowPath, root)).toThrow('workflow_machine_checks.custom_scripts');

      writeFileSync(join(root, '.takt', 'config.yaml'), 'workflow_machine_checks: {custom_scripts: true}\n');
      const config = loadWorkflowFromFile(workflowPath, root);

      expect(config.steps[0]?.policyContents?.[0]?.machineCheckIds).toEqual([uses]);
      expect(config.steps[0]?.machineChecks?.map(({ uses }) => uses)).toEqual([emptyCatchCheckId]);
    },
  );

  it.skipIf(process.platform === 'win32').each([false, true])('loads empty machine checks through a project .takt symlink (policy directive: %s)', (withPolicy) => {
    const root = createProject();
    const linkedProject = createProject();
    const linkedWorkflow = join(linkedProject, '.takt', 'workflows', 'policy.yaml');
    writeFileSync(linkedWorkflow, `
name: linked-machine-check-policy-test
initial_step: edit
steps:
  - name: edit
${withPolicy ? '    policy: ai-antipattern\n' : ''}    instruction: Review the source
    machine_checks: []
    rules: [{condition: when(true), next: COMPLETE}]
`);
    rmSync(join(root, '.takt'), { recursive: true });
    symlinkSync(join(linkedProject, '.takt'), join(root, '.takt'), 'dir');

    const config = loadWorkflowFromFile(join(root, '.takt', 'workflows', 'policy.yaml'), root);

    expect(config.steps[0]?.machineChecks).toEqual([]);
    if (withPolicy) {
      const policy = config.steps[0]?.policyContents?.[0];
      expect(policy?.machineCheckIds).toContain('ai-antipattern/redundant-optional-call');
      expect(policy?.content).not.toContain('{{machine_check:');
    }
  });

  it('resolves the builtin check by ID from its own directory', () => {
    const root = createProject();
    const config = loadWorkflowFromFile(writeWorkflow(root, `
    - uses: ai-antipattern/redundant-optional-call
`), root);

    expect(config.steps[0]?.machineChecks?.[0]).toMatchObject({
      uses: 'ai-antipattern/redundant-optional-call',
      definition: {
        source: 'builtin',
        implementations: [
          { executor: { type: 'builtin' } },
          { languages: ['python'], executor: { type: 'command', command: 'python3' } },
        ],
      },
    });
  });

  it('preserves a single-file definition whose check ID ends in check', () => {
    const root = createProject();
    writeDefinition(root, 'custom/check');
    const registry = new MachineCheckRegistry({ projectRoot: root, customCommandsAllowed: true });

    expect(registry.resolve({ uses: 'custom/check' }).definition.executor).toMatchObject({ type: 'command' });
  });

  it('uses explicitly referenced YAML files as scripts and retains unrelated nested definitions', () => {
    const root = createProject();
    const directory = join(root, '.takt', 'checks', 'custom', 'parent');
    writeDefinition(root, 'custom/parent/scripts/nested');
    writeDefinition(root, 'custom/parent/scripts/commands');
    const checkScript = join(directory, 'scripts', 'check.yaml');
    const commandsScript = join(directory, 'scripts', 'commands.yml');
    const commandsDefinition = join(directory, 'scripts', 'commands.yaml');
    writeFileSync(checkScript, '#!/bin/sh\nprintf "check script"\n');
    writeFileSync(commandsScript, readFileSync(commandsDefinition));
    rmSync(commandsDefinition);
    const checkReference = existsSync(join(directory, 'SCRIPTS', 'CHECK.YAML')) ? 'SCRIPTS/CHECK.YAML' : 'scripts/check.yaml';
    writeFileSync(join(directory, 'check.yaml'), `
name: custom/parent
implementations:
  - languages: [python]
    executor: {type: command, interpreter: bash, script: ${checkReference}}
  - languages: [typescript]
    executor: {type: command, interpreter: custom-checker, script: scripts/commands.yml}
defaults: {scope: task_diff}
`);
    const registry = new MachineCheckRegistry({ projectRoot: root, customCommandsAllowed: true });

    expect(registry.resolve({ uses: 'custom/parent' }).definition.implementations).toMatchObject([
      { executor: { script: join(directory, checkReference) } },
      { executor: { script: commandsScript } },
    ]);
    expect(registry.resolve({ uses: 'custom/parent/scripts/nested' }).definition.executor).toMatchObject({ type: 'command' });
    expect(() => registry.resolve({ uses: 'custom/parent/scripts/commands' })).toThrow(/Unknown machine check/);
  });

  it.skipIf(process.platform === 'win32')('rejects a directory check that links a guidance file outside its directory', () => {
    const root = createProject();
    const check = join(root, '.takt', 'checks', 'custom', 'linked');
    const outside = join(root, 'outside.md');
    mkdirSync(check, { recursive: true });
    writeFileSync(outside, 'Outside');
    symlinkSync(outside, join(check, 'common.md'), 'file');
    writeFileSync(join(check, 'check.yaml'), `
name: custom/linked
implementations: []
guidance: {en: {common: common.md}}
defaults: {scope: task_diff}
`);
    const registry = new MachineCheckRegistry({ projectRoot: root, customCommandsAllowed: true });

    expect(() => registry.resolve({ uses: 'custom/linked' })).toThrow(/symlinks.*common\.md/);
  });

  it('resolves omitted binding settings from a check definition', () => {
    const root = createProject();
    const checks = join(root, '.takt', 'checks', 'custom');
    mkdirSync(checks, { recursive: true });
    writeFileSync(join(checks, 'defaults.yaml'), `
name: custom/defaults
executor: {type: builtin, check: redundant_optional_call}
applicability: {}
defaults: {scope: task_diff, enforcement: required, max_attempts: 7, on_exhausted: continue}
`);

    const config = loadWorkflowFromFile(writeWorkflow(root, '[{uses: custom/defaults}]'), root);

    expect(config.steps[0]?.machineChecks?.[0]).toMatchObject({
      uses: 'custom/defaults', enforcement: 'required', maxAttempts: 7, onExhausted: 'continue',
    });
  });

  it('loads a recursive project definition only after custom commands are allowed', () => {
    const root = createProject();
    writeDefinition(root, 'project/nested/check');
    const workflowPath = writeWorkflow(root, '[{uses: project/nested/check}]');

    expect(() => loadWorkflowFromFile(workflowPath, root)).toThrow('workflow_machine_checks.custom_scripts');

    writeFileSync(join(root, '.takt', 'config.yaml'), 'workflow_machine_checks:\n  custom_scripts: true\n');
    const config = loadWorkflowFromFile(workflowPath, root);
    expect(config.steps[0]?.machineChecks?.[0]?.definition).toMatchObject({
      name: 'project/nested/check',
      source: 'project',
      executor: { command: './.takt/quality-gates/check.sh' },
    });
  });

  it('rejects a custom command when project false overrides global true', () => {
    const root = createProject();
    writeDefinition(root, 'project/check');
    const workflowPath = writeWorkflow(root, '[{uses: project/check}]');
    globalState.config = { workflowMachineChecks: { customScripts: true } };

    expect(loadWorkflowFromFile(workflowPath, root).steps[0]?.machineChecks?.[0]?.uses).toBe('project/check');

    writeFileSync(join(root, '.takt', 'config.yaml'), 'workflow_machine_checks:\n  custom_scripts: false\n');

    expect(() => loadWorkflowFromFile(workflowPath, root)).toThrow('workflow_machine_checks.custom_scripts');
  });

  it('requires opt-in for an explicit project command sharing the default check ID', () => {
    const root = createProject();
    writeDefinition(root, emptyCatchCheckId);
    const path = writeWorkflow(root, `[{uses: ${emptyCatchCheckId}}]`);

    expect(() => loadWorkflowFromFile(path, root)).toThrow('workflow_machine_checks.custom_scripts');
  });

  it('rejects unknown checks and duplicate bindings at load time', () => {
    const root = createProject();
    expect(() => loadWorkflowFromFile(writeWorkflow(root, '[{uses: missing/check}]'), root)).toThrow('Unknown machine check');
    expect(() => loadWorkflowFromFile(writeWorkflow(root, `
    - uses: ai-antipattern/redundant-optional-call
    - uses: ai-antipattern/redundant-optional-call
`), root)).toThrow('Duplicate machine check');
  });

  it('rejects an invalid applicability condition and inappropriate step kinds', () => {
    const root = createProject();
    const invalidCondition = join(root, '.takt', 'checks', 'project', 'invalid.yaml');
    mkdirSync(join(invalidCondition, '..'), { recursive: true });
    writeFileSync(invalidCondition, `
name: project/invalid
executor: {type: builtin, check: redundant_optional_call}
applicability: {changed_files: {any: []}}
defaults: {scope: task_diff}
`);
    expect(() => loadWorkflowFromFile(writeWorkflow(root, '[{uses: project/invalid}]'), root))
      .toThrow('Invalid machine check definition');

    rmSync(invalidCondition);
    const systemPath = join(root, '.takt', 'workflows', 'system.yaml');
    writeFileSync(systemPath, `
name: invalid-system-machine-check
initial_step: wait
steps:
  - name: wait
    kind: system
    machine_checks: [{uses: ai-antipattern/redundant-optional-call}]
    rules: [{condition: when(true), next: COMPLETE}]
`);
    expect(() => loadWorkflowFromFile(systemPath, root)).toThrow('machine_checks is only supported on agent steps');
  });

  it('evaluates project_files.any against repository files', () => {
    const root = createProject();
    writeFileSync(join(root, 'package.json'), '{}\n');

    expect(evaluateMachineCheckApplicability(
      { projectFiles: { any: ['package.json', 'tsconfig.json'] } },
      { repositoryRoot: root, changedFiles: [], projectRoot: root, commandCwd: root },
    )).toEqual({ status: 'APPLICABLE' });
    expect(evaluateMachineCheckApplicability(
      { projectFiles: { any: ['tsconfig.json'] } },
      { repositoryRoot: root, changedFiles: [], projectRoot: root, commandCwd: root },
    )).toMatchObject({ status: 'NOT_APPLICABLE' });
  });

  it('does not search root or nested node_modules for project files', () => {
    const root = createProject();
    const dependencyDirs = [join(root, 'node_modules'), join(root, 'packages', 'app', 'node_modules')];
    for (const directory of dependencyDirs) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'dependency.d.ts'), '');
    }
    const applicability = { projectFiles: { any: ['**/*.ts'] } };
    const input = { repositoryRoot: root, changedFiles: [], projectRoot: root, commandCwd: root };

    expect(evaluateMachineCheckApplicability(applicability, input)).toMatchObject({ status: 'NOT_APPLICABLE' });
    for (const directory of dependencyDirs) {
      expect(fileSystemState.reads).not.toContain(directory);
    }
  });

  it('matches project files inside a hidden directory', () => {
    const root = createProject();
    mkdirSync(join(root, '.storybook'));
    writeFileSync(join(root, '.storybook', 'main.ts'), '');

    expect(evaluateMachineCheckApplicability(
      { projectFiles: { any: ['**/*.ts'] } },
      { repositoryRoot: root, changedFiles: [], projectRoot: root, commandCwd: root },
    )).toEqual({ status: 'APPLICABLE' });
  });

  it('allows a normal system executable outside ProjectRoot in tools.all', () => {
    const root = createProject();
    const originalPath = process.env.PATH;
    process.env.PATH = dirname(process.execPath);

    try {
      expect(evaluateMachineCheckApplicability(
        { tools: { all: [basename(process.execPath)] } },
        { repositoryRoot: root, changedFiles: [], projectRoot: root, commandCwd: root },
      )).toEqual({ status: 'APPLICABLE' });
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it('stops project_files.any traversal as soon as a match is found', () => {
    const root = createProject();
    writeFileSync(join(root, 'package.json'), '{}\n');
    const unreadable = join(root, 'unreadable');
    mkdirSync(unreadable);
    fileSystemState.denied = {
      directory: unreadable,
      error: Object.assign(new Error('access denied'), { code: 'EACCES' }),
    };

    expect(evaluateMachineCheckApplicability(
      { projectFiles: { any: ['package.json'] } },
      { repositoryRoot: root, changedFiles: [], projectRoot: root, commandCwd: root },
    )).toEqual({ status: 'APPLICABLE' });
    expect(fileSystemState.reads).not.toContain(unreadable);
  });

  it('does not report NOT_APPLICABLE when a directory read fails before a match', () => {
    const root = createProject();
    const unreadable = join(root, 'unreadable');
    mkdirSync(unreadable);
    const input = { repositoryRoot: root, changedFiles: [], projectRoot: root, commandCwd: root };
    expect(evaluateMachineCheckApplicability(
      { projectFiles: { any: ['tsconfig.json'] } }, input,
    )).toMatchObject({ status: 'NOT_APPLICABLE' });
    fileSystemState.reads = [];
    const failure = Object.assign(new Error('access denied'), { code: 'EACCES' });
    fileSystemState.denied = { directory: unreadable, error: failure };

    expect(() => evaluateMachineCheckApplicability(
      { projectFiles: { any: ['tsconfig.json'] } }, input,
    )).toThrow(failure);
    expect(fileSystemState.reads).toContain(unreadable);
  });

  it('ignores current and previous run artifacts in project_files.any without excluding other .takt files', async () => {
    const root = createProject();
    const runsRoot = join(root, 'custom-runs');
    const applicability = {
      projectFiles: { any: ['.takt/runs/**/input.json', 'custom-runs/**/input.json', '.takt/checks/input.json'] },
    };
    const input = { repositoryRoot: root, changedFiles: [], projectRoot: root, commandCwd: root };

    const previousInput = join(root, '.takt', 'runs', 'previous', 'machine-checks', 'input.json');
    mkdirSync(join(previousInput, '..'), { recursive: true });
    writeFileSync(previousInput, '{}\n');

    const previousCustomInput = join(runsRoot, 'previous', 'machine-checks', 'input.json');
    mkdirSync(dirname(previousCustomInput), { recursive: true });
    writeFileSync(previousCustomInput, '{}\n');
    const excludedInput = { ...input, excludedProjectFileRoots: [runsRoot] };
    expect(evaluateMachineCheckApplicability(applicability, excludedInput)).toMatchObject({ status: 'NOT_APPLICABLE' });
    expect(evaluateMachineCheckApplicability(applicability, input)).toEqual({ status: 'APPLICABLE' });

    const check: ResolvedMachineCheck = {
      uses: 'custom/project-files',
      enforcement: 'advisory',
      maxAttempts: 3,
      onExhausted: 'abort',
      definition: {
        name: 'custom/project-files',
        source: 'project',
        sourcePath: join(root, '.takt', 'checks', 'custom', 'project-files.yaml'),
        executor: { type: 'command', command: './scripts/must-not-run.sh' },
        applicability,
        defaults: { scope: 'task_diff', enforcement: 'advisory', maxAttempts: 3, onExhausted: 'abort' },
      },
    };
    const attempts = new MachineCheckAttemptTracker();
    const result = await runMachineChecks({
      machineChecks: [check],
      projectRoot: root,
      runRoot: join(runsRoot, 'current'),
      entry: attempts.beginStep('edit', 'project-files/edit'),
      getReviewScope: () => ({
        kind: 'collected',
        repositoryRoot: root,
        paths: [],
        source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
      }),
      attempts,
      evidenceHistory: [],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.evidence?.[0]).toMatchObject({ status: 'NOT_APPLICABLE' });
      expect(existsSync(join(root, result.evidence![0]!.inputPath!))).toBe(true);
    }
    expect(evaluateMachineCheckApplicability(applicability, excludedInput)).toMatchObject({ status: 'NOT_APPLICABLE' });

    mkdirSync(join(root, '.takt', 'checks'), { recursive: true });
    writeFileSync(join(root, '.takt', 'checks', 'input.json'), '{}\n');
    expect(evaluateMachineCheckApplicability(applicability, excludedInput)).toEqual({ status: 'APPLICABLE' });
  });

  it('records review-scope resolution failure as advisory ERROR evidence', async () => {
    const root = createProject();
    const attempts = new MachineCheckAttemptTracker();
    const result = await runMachineChecks({
      machineChecks: [{
        uses: 'custom/scope-error',
        enforcement: 'advisory',
        maxAttempts: 3,
        onExhausted: 'abort',
        definition: {
          name: 'custom/scope-error',
          source: 'project',
          sourcePath: join(root, '.takt', 'checks', 'custom', 'scope-error.yaml'),
          executor: { type: 'command', command: './.takt/quality-gates/check.sh' },
          applicability: {},
          defaults: { scope: 'task_diff', enforcement: 'advisory', maxAttempts: 3, onExhausted: 'abort' },
        },
      }],
      projectRoot: root,
      runRoot: join(root, '.takt', 'runs', 'scope-error'),
      entry: attempts.beginStep('edit', 'machine-check-loader/edit'),
      getReviewScope: () => { throw new Error('scope unavailable'); },
      attempts,
      evidenceHistory: [],
    });

    expect(result).toMatchObject({
      ok: true,
      evidence: [expect.objectContaining({ status: 'ERROR', reason: 'scope unavailable' })],
    });
    if (result.ok) {
      const evidence = result.evidence?.[0];
      expect(evidence?.inputPath).toBeUndefined();
      expect(evidence?.resultPath).toBeDefined();
      const resultDocument = JSON.parse(readFileSync(join(root, evidence!.resultPath!), 'utf8')) as {
        artifacts: Record<string, string>;
      };
      expect(resultDocument.artifacts).not.toHaveProperty('input');
      for (const path of [evidence?.resultPath, evidence?.stdoutPath, evidence?.stderrPath, evidence?.summaryPath]) {
        expect(path).toBeDefined();
        expect(existsSync(join(root, path!))).toBe(true);
      }
      const summary = JSON.parse(readFileSync(join(root, evidence!.summaryPath!), 'utf8')) as {
        attempts: Array<Record<string, unknown>>;
      };
      expect(summary.attempts[0]).not.toHaveProperty('input');
      expect(summary.attempts[0]).toMatchObject({ status: 'ERROR', error: 'scope unavailable' });
    }
  });

  it.skipIf(process.platform === 'win32')('loads the standard workflow and its callable implementation through a linked project .takt', () => {
    const root = createProject();
    const external = createProject();
    rmSync(join(root, '.takt'), { recursive: true });
    symlinkSync(join(external, '.takt'), join(root, '.takt'), 'dir');

    const workflow = loadWorkflow('takt-default', root);
    expect(workflow?.name).toBe('takt-default');
    const develop = workflow?.steps.find((step) => step.name === workflow.initialStep);
    if (!workflow || develop?.kind !== 'workflow_call') throw new Error('Missing takt-default workflow call');
    const core = resolveWorkflowCallTarget(workflow, develop, root);
    const implement = core?.steps.find((step) => step.name === 'implement');
    if (!core || implement?.kind !== 'workflow_call') throw new Error('Missing implementation workflow call');

    const implementation = resolveWorkflowCallTarget(core, implement, root);

    expect(implementation?.steps.find((step) => step.name === implementation.initialStep)).toMatchObject({
      dynamicFacets: expect.any(Object),
      machineChecks: expect.arrayContaining([expect.objectContaining({
        uses: 'ai-antipattern/redundant-optional-call',
        enforcement: 'advisory',
      })]),
    });
  });

  it.skipIf(process.platform === 'win32')('loads a project workflow, its step fragment and check definition through a linked .takt', () => {
    const root = createProject();
    const external = createProject();
    writeDefinition(external, 'custom/external');
    mkdirSync(join(external, '.takt', 'steps'));
    writeFileSync(join(external, '.takt', 'steps', 'edit.yaml'), `
instruction: Edit the source from the fragment
machine_checks: [{uses: custom/external}]
`);
    writeFileSync(join(external, '.takt', 'workflows', 'linked.yaml'), `
name: linked
steps:
  - name: edit
    uses: edit
    rules: [{condition: when(true), next: COMPLETE}]
`);
    writeFileSync(join(external, '.takt', 'config.yaml'), 'workflow_machine_checks: {custom_scripts: true}\n');
    rmSync(join(root, '.takt'), { recursive: true });
    symlinkSync(join(external, '.takt'), join(root, '.takt'), 'dir');

    const workflow = loadWorkflow('linked', root);

    expect(workflow?.steps[0]).toMatchObject({
      instruction: 'Edit the source from the fragment',
      machineChecks: [{ uses: 'custom/external', definition: { source: 'project' } }],
    });
  });

  it.skipIf(process.platform === 'win32')('still rejects a linked check definition in a linked project .takt', () => {
    const root = createProject();
    const external = createProject();
    writeDefinition(external, 'custom/external');
    const definition = join(external, '.takt', 'checks', 'custom', 'external.yaml');
    symlinkSync(definition, join(dirname(definition), 'linked.yaml'), 'file');
    rmSync(join(root, '.takt'), { recursive: true });
    symlinkSync(join(external, '.takt'), join(root, '.takt'), 'dir');

    const registry = new MachineCheckRegistry({ projectRoot: root, customCommandsAllowed: true });

    expect(() => registry.resolve({ uses: 'custom/external' })).toThrow(/entries.*symlinks/i);
  });

  it('rejects a checks root that is a regular file', () => {
    const root = createProject();
    writeFileSync(join(root, '.takt', 'checks'), 'not a directory\n');

    const registry = new MachineCheckRegistry({
      projectRoot: root,
      builtinChecksDir: join(root, 'no-builtins'),
      globalChecksDir: join(root, 'no-global'),
      customCommandsAllowed: true,
    });
    expect(() => registry.resolve({ uses: 'custom/check' })).toThrow('Machine check directory must be a real directory');
  });

  it.skipIf(process.platform === 'win32').each(['linked', 'dangling'] as const)('rejects a %s checks root symlink', (kind) => {
    const root = createProject();
    const external = createProject();
    const target = kind === 'linked' ? join(external, '.takt') : join(root, 'missing-checks');
    symlinkSync(target, join(root, '.takt', 'checks'), 'dir');

    const registry = new MachineCheckRegistry({
      projectRoot: root,
      builtinChecksDir: join(root, 'no-builtins'),
      globalChecksDir: join(root, 'no-global'),
      customCommandsAllowed: true,
    });
    expect(() => registry.resolve({ uses: 'custom/check' })).toThrow('Machine check directory must be a real directory');
  });

  it('loads global definitions from the configured global checks directory', () => {
    const projectRoot = createProject();
    const globalRoot = createProject();
    writeDefinition(globalRoot, 'custom/global-check');
    const registry = new MachineCheckRegistry({
      projectRoot,
      globalChecksDir: join(globalRoot, '.takt', 'checks'),
      customCommandsAllowed: true,
    });

    expect(registry.resolve({ uses: 'custom/global-check' }).definition).toMatchObject({
      source: 'global',
      name: 'custom/global-check',
    });
  });

  it('loads a shared checks directory once when TAKT_CONFIG_DIR points to the project config', () => {
    const root = createProject();
    writeDefinition(root, 'custom/shared');
    const configDir = join(root, '.takt');
    const workflow = writeWorkflow(root, '[{uses: custom/shared}]');
    globalState.config = { workflowMachineChecks: { customScripts: true } };
    vi.stubEnv('TAKT_CONFIG_DIR', configDir);

    try {
      const config = loadWorkflowFromFile(workflow, root);

      expect(config.steps[0]?.machineChecks?.map((check) => check.uses)).toEqual(['custom/shared', emptyCatchCheckId]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(process.platform === 'win32')('loads the shared checks directory through a global config ancestor symlink', () => {
    const root = createProject();
    writeDefinition(root, 'custom/shared');
    const configAlias = join(createProject(), 'config-link');
    symlinkSync(join(root, '.takt'), configAlias, 'dir');

    const check = new MachineCheckRegistry({
      projectRoot: root,
      globalChecksDir: join(configAlias, 'checks'),
      customCommandsAllowed: true,
    }).resolve({ uses: 'custom/shared' });

    expect(check.definition.name).toBe('custom/shared');
  });

  it('loads case aliases of a checks directory once on a case-insensitive filesystem', (context) => {
    const root = createProject();
    writeDefinition(root, 'custom/shared');
    const globalChecksDir = join(root, '.takt', 'CHECKS');
    if (!existsSync(globalChecksDir)) {
      context.skip();
      return;
    }
    const registry = new MachineCheckRegistry({ projectRoot: root, globalChecksDir, customCommandsAllowed: true });

    expect(registry.resolve({ uses: 'custom/shared' }).definition.name).toBe('custom/shared');
  });

  it.each(['custom/shared', emptyCatchCheckId])(
    'rejects duplicate definitions of %s from distinct global and project checks directories',
    (name) => {
      const root = createProject();
      const globalRoot = createProject();
      writeDefinition(root, name);
      writeDefinition(globalRoot, name);
      const registry = new MachineCheckRegistry({
        projectRoot: root,
        globalChecksDir: join(globalRoot, '.takt', 'checks'),
        customCommandsAllowed: true,
      });

      const globalDefinition = join(globalRoot, '.takt', 'checks', `${name}.yaml`);
      const projectDefinition = join(root, '.takt', 'checks', `${name}.yaml`);
      expect(() => registry.resolve({ uses: name })).toThrow(
        `Duplicate machine check name "${name}" in ${globalDefinition} and ${projectDefinition}`,
      );
    },
  );

  it('still rejects a custom definition of another bundled check', () => {
    const root = createProject();
    const name = 'ai-antipattern/redundant-optional-call';
    writeDefinition(root, name);
    writeFileSync(join(root, '.takt', 'config.yaml'), 'workflow_machine_checks: {custom_scripts: true}\n');
    const path = writeWorkflow(root, `[{uses: ${name}}]`);

    expect(() => loadWorkflowFromFile(path, root)).toThrow(`Duplicate machine check name "${name}"`);
  });

  it('rejects a definition whose name does not match its namespace path', () => {
    const root = createProject();
    writeDefinition(root, 'custom/declared');
    const definitionPath = join(root, '.takt', 'checks', 'custom', 'declared.yaml');
    writeFileSync(definitionPath, readFileSync(definitionPath, 'utf8').replace('name: custom/declared', 'name: custom/other'));

    expect(() => loadWorkflowFromFile(writeWorkflow(root, '[{uses: custom/other}]'), root))
      .toThrow('does not match its definition path');
  });

  it('rejects retry settings on advisory defaults and bindings', () => {
    const root = createProject();
    writeDefinition(root, 'custom/advisory', 'advisory');
    const definitionPath = join(root, '.takt', 'checks', 'custom', 'advisory.yaml');
    writeFileSync(definitionPath, `${readFileSync(definitionPath, 'utf8')}  on_exhausted: continue\n`);
    expect(() => loadWorkflowFromFile(writeWorkflow(root, '[{uses: custom/advisory}]'), root))
      .toThrow('advisory machine checks do not accept');

    writeDefinition(root, 'custom/advisory', 'advisory');
    expect(() => loadWorkflowFromFile(writeWorkflow(root, `
    - uses: custom/advisory
      max_attempts: 2
`), root)).toThrow(/advisory machine checks do not accept/i);
  });

  it('rejects a project definition that collides with a builtin instead of overriding it', () => {
    const root = createProject();
    writeDefinition(root, 'ai-antipattern/redundant-optional-call');

    expect(() => loadWorkflowFromFile(writeWorkflow(root, '[{uses: ai-antipattern/redundant-optional-call}]'), root))
      .toThrow('Duplicate machine check name');
  });

  it('applies global and project common checks to parallel children without inheriting them on the parent', () => {
    const root = createProject();
    writeDefinition(root, 'custom/global');
    writeDefinition(root, 'custom/project');
    globalState.config = {
      workflowMachineChecks: { customScripts: true },
      workflowOverrides: { machineChecks: [{ uses: 'custom/global' }] },
    };
    writeFileSync(join(root, '.takt', 'config.yaml'), `
workflow_machine_checks: {custom_scripts: true}
workflow_overrides:
  machine_checks: [{uses: custom/project}]
`);
    const path = join(root, '.takt', 'workflows', 'parallel.yaml');
    writeFileSync(path, `
name: machine-check-parallel-inheritance
initial_step: review
steps:
  - name: review
    parallel:
      - name: edit
        edit: true
        instruction: Edit the source
        rules: [{condition: when(true), next: COMPLETE}]
    rules: [{condition: when(true), next: COMPLETE}]
`);

    const config = loadWorkflowFromFile(path, root);

    expect(config.steps[0]?.machineChecks).toBeUndefined();
    const parallel = config.steps[0]?.parallel;
    expect(Array.isArray(parallel)).toBe(true);
    if (Array.isArray(parallel)) {
      expect(parallel[0]?.machineChecks?.map((check) => check.uses)).toEqual([
        'custom/global',
        'custom/project',
        emptyCatchCheckId,
      ]);
    }
  });

  it('still rejects direct and step-specific checks on parallel parents', () => {
    const root = createProject();
    const directPath = join(root, '.takt', 'workflows', 'parallel-direct.yaml');
    writeFileSync(directPath, `
name: machine-check-parallel-direct
initial_step: review
steps:
  - name: review
    parallel: []
    machine_checks: [{uses: ai-antipattern/redundant-optional-call}]
    rules: [{condition: when(true), next: COMPLETE}]
`);
    expect(() => loadWorkflowFromFile(directPath, root)).toThrow(expect.objectContaining({
      issues: expect.arrayContaining([expect.objectContaining({
        path: ['steps', 0, 'machine_checks'],
        message: expect.stringContaining(realpathSync(directPath)),
      })]),
    }));
    expect(() => loadWorkflowFromFile(directPath, root)).toThrow('machine_checks is not supported');

    globalState.config = {
      workflowOverrides: {
        steps: { review: { machineChecks: [{ uses: 'ai-antipattern/redundant-optional-call' }] } },
      },
    };
    const overriddenPath = join(root, '.takt', 'workflows', 'parallel-override.yaml');
    writeFileSync(overriddenPath, readFileSync(directPath, 'utf8').replace('    machine_checks: [{uses: ai-antipattern/redundant-optional-call}]\n', ''));
    expect(() => loadWorkflowFromFile(overriddenPath, root)).toThrow('machine_checks is not supported');
  });

  it('registers the default check for dynamic parallel children with an edit permission floor', () => {
    const root = createProject();
    const path = join(root, '.takt', 'workflows', 'parallel-dynamic.yaml');
    writeFileSync(path, `
name: dynamic-parallel-default-check
steps:
  - name: work
    parallel:
      fixed:
        - name: implement
          required_permission_mode: edit
          instruction: Edit the source.
          rules: [{condition: done}]
      pool:
        - name: revise
          description: Update the source when revisions are needed.
          required_permission_mode: edit
          instruction: Revise the source.
          rules: [{condition: done}]
    rules: [{condition: all("done"), next: COMPLETE}]
`);

    const [parent] = loadWorkflowFromFile(path, root).steps;

    expect(parent?.machineChecks).toBeUndefined();
    expect(parent?.parallel).toMatchObject({
      fixed: [{ name: 'implement', machineChecks: [{ uses: emptyCatchCheckId, enforcement: 'advisory' }] }],
      pool: [{ name: 'revise', machineChecks: [{ uses: emptyCatchCheckId, enforcement: 'advisory' }] }],
    });
  });
});

describe('machine check override and fragment resolution', () => {
  it('omits the default when the active bundled definitions do not contain it', () => {
    const root = createProject();
    writeDefinition(root, emptyCatchCheckId);
    const registry = new MachineCheckRegistry({
      projectRoot: root,
      builtinChecksDir: join(root, 'historical-checks'),
      customCommandsAllowed: true,
    });

    expect(registry.resolve({ uses: emptyCatchCheckId }).definition.source).toBe('project');
    expect(registry.resolveDefaultEditCheck()).toBeUndefined();
  });

  it('adds the advisory builtin to an edit step with an unreferenced invalid custom definition', () => {
    const root = createProject();
    const path = join(root, '.takt', 'workflows', 'default-check.yaml');
    writeFileSync(path, `
name: default-check
steps:
  - name: edit
    edit: true
    instruction: Edit the source
    rules: [{condition: when(true), next: COMPLETE}]
`);
    const customChecksDir = join(root, '.takt', 'checks', 'custom');
    mkdirSync(customChecksDir, { recursive: true });
    writeFileSync(join(customChecksDir, 'unreferenced.yaml'), 'not a check definition\n');
    writeFileSync(join(root, '.takt', 'config.yaml'), 'workflow_machine_checks: {custom_scripts: true}\n');

    const { steps } = loadWorkflowFromFile(path, root);

    expect(steps[0]?.machineChecks).toMatchObject([
      { uses: emptyCatchCheckId, enforcement: 'advisory', definition: { source: 'builtin' } },
    ]);
  });

  it.each([
    { partEdit: false, edit: undefined, expected: undefined },
    { partEdit: true, edit: undefined, expected: [emptyCatchCheckId] },
    { partEdit: true, edit: true, expected: ['ai-antipattern/redundant-optional-call', emptyCatchCheckId] },
    { partEdit: false, edit: true, expected: ['ai-antipattern/redundant-optional-call', emptyCatchCheckId] },
  ] as const)('resolves Team Leader checks with part_edit=$partEdit and parent edit=$edit', ({ partEdit, edit, expected }) => {
    const root = createProject();
    writeFileSync(join(root, '.takt', 'config.yaml'), `
workflow_overrides:
  machine_checks_edit_only: true
  machine_checks: [{uses: ai-antipattern/redundant-optional-call}]
`);
    const path = writeTeamLeaderWorkflow(root, { partEdit, edit });

    const [step] = loadWorkflowFromFile(path, root).steps;

    expect(step).toMatchObject({ name: 'implement', teamLeader: { partEdit } });
    expect(step?.edit).toBe(edit);
    expect(step?.machineChecks?.map(({ uses }) => uses)).toEqual(expected);
    if (expected !== undefined) {
      expect(step?.machineChecks?.at(-1)).toMatchObject({ enforcement: 'advisory', definition: { source: 'builtin' } });
    }
  });

  it('honors an explicit check on Team Leader and still rejects duplicate explicit bindings', () => {
    const root = createProject();
    const binding = `[{uses: ${emptyCatchCheckId}, enforcement: required, max_attempts: 2, on_exhausted: continue}]`;
    writeFileSync(join(root, '.takt', 'config.yaml'), `workflow_overrides:\n  machine_checks: ${binding}\n`);
    const path = writeTeamLeaderWorkflow(root, { partEdit: true });

    const [step] = loadWorkflowFromFile(path, root).steps;

    expect(step?.machineChecks).toMatchObject([
      { uses: emptyCatchCheckId, enforcement: 'required', maxAttempts: 2, onExhausted: 'continue' },
    ]);
    writeTeamLeaderWorkflow(root, { partEdit: true, machineChecks: binding });
    expect(() => loadWorkflowFromFile(path, root)).toThrow(expect.objectContaining({
      path: ['steps', 0, 'machine_checks', 0],
      message: expect.stringContaining(`duplicate machine check "${emptyCatchCheckId}" after applying overrides (first declared in project workflow_overrides.machine_checks.0)`),
    }));
  });

  it.each([
    { partPermission: 'inherited', partModeField: '', expected: [emptyCatchCheckId] },
    { partPermission: 'readonly override', partModeField: '      part_permission_mode: readonly\n', expected: [] },
  ])('resolves the Team Leader default with a parent edit permission floor and $partPermission', ({
    partModeField, expected,
  }) => {
    const root = createProject();
    writeFileSync(join(root, '.takt', 'config.yaml'), `
workflow_overrides:
  machine_checks_edit_only: true
  machine_checks: [{uses: ai-antipattern/redundant-optional-call}]
`);
    const path = join(root, '.takt', 'workflows', 'team.yaml');
    writeFileSync(path, `
name: team-permission-check
steps:
  - name: implement
    required_permission_mode: edit
    instruction: Edit the source
    team_leader:
      max_parts: 1
${partModeField}    rules: [{condition: when(true), next: COMPLETE}]
`);

    const [step] = loadWorkflowFromFile(path, root).steps;

    expect(step?.name).toBe('implement');
    expect(step?.machineChecks?.map(({ uses }) => uses) ?? []).toEqual(expected);
  });

  it('does not register a default check when edit is explicitly disabled with an edit permission floor', () => {
    const root = createProject();
    const path = join(root, '.takt', 'workflows', 'readonly-step.yaml');
    writeFileSync(path, `
name: readonly-step
steps:
  - name: inspect
    edit: false
    required_permission_mode: edit
    instruction: Inspect the source
    rules: [{condition: when(true), next: COMPLETE}]
`);

    const [step] = loadWorkflowFromFile(path, root).steps;

    expect(step?.name).toBe('inspect');
    expect(step?.machineChecks ?? []).toEqual([]);
  });

  it.each(['global', 'project', 'workflow'] as const)('uses a single explicit %s binding for the default check', (source) => {
    const root = createProject();
    const binding = `{uses: ${emptyCatchCheckId}, enforcement: required, max_attempts: 1, on_exhausted: continue}`;
    if (source === 'global') {
      globalState.config = {
        workflowOverrides: {
          machineChecks: [{ uses: emptyCatchCheckId, enforcement: 'required', maxAttempts: 1, onExhausted: 'continue' }],
        },
      };
    }
    if (source === 'project') {
      writeFileSync(join(root, '.takt', 'config.yaml'), `workflow_overrides:\n  machine_checks: [${binding}]\n`);
    }
    const path = writeWorkflow(root, source === 'workflow' ? `[${binding}]` : '[]');

    const { steps } = loadWorkflowFromFile(path, root);

    expect(steps[0]?.machineChecks).toMatchObject([
      { uses: emptyCatchCheckId, enforcement: 'required', maxAttempts: 1, onExhausted: 'continue' },
    ]);
  });

  it('still reports both locations when a workflow binding duplicates an explicit project binding for the default check', () => {
    const root = createProject();
    const bindings = `[{uses: ${emptyCatchCheckId}}]`;
    writeFileSync(join(root, '.takt', 'config.yaml'), `workflow_overrides:\n  machine_checks: ${bindings}\n`);
    const path = writeWorkflow(root, bindings);

    expect(() => loadWorkflowFromFile(path, root)).toThrow(expect.objectContaining({
      path: ['steps', 0, 'machine_checks', 0],
      message: expect.stringContaining(`duplicate machine check "${emptyCatchCheckId}" after applying overrides (first declared in project workflow_overrides.machine_checks.0)`),
    }));
  });

  it.each([
    { language: 'en', docName: 'configuration.md', lineEnding: '\n', insertComment: false },
    { language: 'ja', docName: 'configuration.ja.md', lineEnding: '\r\n', insertComment: false },
    { language: 'ja', docName: 'configuration.ja.md', lineEnding: '\r\n', insertComment: true },
  ].flatMap((example) => (['advisory', 'required'] as const).map((enforcement) => ({ ...example, enforcement }))))(
    'loads the $language configuration example with the standard implementation workflows (comments=$insertComment, default=$enforcement)',
    ({ language, docName, lineEnding, insertComment, enforcement }) => {
      const root = createProject();
      writeDefinition(root, 'project/lint', enforcement === 'advisory' ? 'advisory' : { maxAttempts: 7, onExhausted: 'continue' });
      writeDefinition(root, 'project/existing-script');
      const markdown = readFileSync(new URL(`../../docs/${docName}`, import.meta.url), 'utf8');
      const doc = (insertComment
        ? markdown.replace(/^workflow_overrides:[ \t]*$/gm, '$&\n  # Shared and step-specific checks')
        : markdown).replace(/\r?\n/g, lineEnding);
      const yamlBlocks = doc.replaceAll('\r\n', '\n').matchAll(/^```ya?ml[ \t]*\n([\s\S]*?)^```[ \t]*$/gm);
      const example = Array.from(yamlBlocks, (block) => block[1]!).find((block) => {
        const parsed = parseDocument(block);
        return parsed.errors.length === 0 && parsed.hasIn(['workflow_overrides', 'machine_checks']);
      });
      if (example === undefined) throw new Error(`Machine check configuration example missing from ${docName}`);
      writeFileSync(join(root, '.takt', 'config.yaml'), `workflow_machine_checks: {custom_scripts: true}\n${example}`);

      for (const name of ['development-implement', 'development-implement-dynamic', 'development-implement-team']) {
        const path = fileURLToPath(new URL(`../../builtins/${language}/workflows/${name}.yaml`, import.meta.url));
        const workflow = loadWorkflowFromFile(path, root);
        const checks = workflow.steps.find((step) => step.name === 'implement')?.machineChecks;
        expect(checks, name).toContainEqual(expect.objectContaining({
          uses: 'project/lint', enforcement: 'required', maxAttempts: 3, onExhausted: 'abort',
        }));
        expect(checks, name).toContainEqual(expect.objectContaining({
          uses: 'project/existing-script',
          enforcement: 'advisory',
        }));
        expect(checks, name).toContainEqual(expect.objectContaining({
          uses: 'ai-antipattern/redundant-optional-call',
          definition: expect.objectContaining({ source: 'builtin' }),
        }));
        expect(checks, name).toContainEqual(expect.objectContaining({
          uses: emptyCatchCheckId,
          enforcement: 'advisory',
          definition: expect.objectContaining({ source: 'builtin' }),
        }));
      }
    },
  );

  it.each([
    { source: 'global', kind: 'system' },
    { source: 'global', kind: 'workflow_call' },
    { source: 'project', kind: 'system' },
    { source: 'project', kind: 'workflow_call' },
  ] as const)('rejects $source step-specific overrides on $kind steps in the runtime loader', ({ source, kind }) => {
    const root = createProject();
    const stepName = kind === 'system' ? 'wait' : 'delegate';
    const override = `steps:\n    ${stepName}:\n      machine_checks: [{uses: ai-antipattern/redundant-optional-call}]`;
    if (source === 'global') {
      globalState.config = {
        workflowOverrides: {
          steps: { [stepName]: { machineChecks: [{ uses: 'ai-antipattern/redundant-optional-call' }] } },
        },
      };
    } else {
      writeFileSync(join(root, '.takt', 'config.yaml'), `workflow_overrides:\n  ${override}\n`);
    }
    const path = writeUnsupportedStepWorkflow(root, kind);

    const load = () => loadWorkflowFromFile(path, root);
    const configPath = source === 'global' ? getGlobalConfigPath() : getProjectConfigPath(root);
    expect(load).toThrow(MachineCheckOverrideResolutionError);
    expect(load).toThrow(`${source} workflow_overrides.steps.${stepName}.machine_checks:`);
    expect(load).toThrow(configPath);
    expect(load).not.toThrow(realpathSync(path));
  });

  it.each([
    { source: 'global', kind: 'parallel' },
    { source: 'global', kind: 'arpeggio' },
    { source: 'project', kind: 'parallel' },
    { source: 'project', kind: 'arpeggio' },
  ] as const)('rejects empty $source step-specific overrides on $kind parents', ({ source, kind }) => {
    const root = createProject();
    if (source === 'global') {
      globalState.config = {
        workflowOverrides: {
          steps: { review: { machineChecks: [] } },
        },
      };
    } else {
      writeFileSync(join(root, '.takt', 'config.yaml'), `
workflow_overrides:
  steps:
    review:
      machine_checks: []
`);
    }
    const stepFields = kind === 'parallel'
      ? `parallel:
      - name: child
        instruction: Review the child
        rules: [{condition: when(true), next: COMPLETE}]`
      : `arpeggio:
      source: csv
      source_path: items.csv
      template: prompt.md`;
    const path = join(root, '.takt', 'workflows', `${kind}-${source}-empty-override.yaml`);
    writeFileSync(path, `
name: ${kind}-${source}-empty-override
initial_step: review
steps:
  - name: review
    instruction: Review the source
    ${stepFields}
    rules: [{condition: when(true), next: COMPLETE}]
`);

    const load = () => loadWorkflowFromFile(path, root);
    const configPath = source === 'global' ? getGlobalConfigPath() : getProjectConfigPath(root);
    expect(load).toThrow(MachineCheckOverrideResolutionError);
    expect(load).toThrow(`${source} workflow_overrides.steps.review.machine_checks:`);
    expect(load).toThrow(configPath);
    expect(load).not.toThrow(realpathSync(path));
  });

  it.each(['system', 'workflow_call'] as const)('does not inherit common overrides on %s steps', (kind) => {
    const root = createProject();
    globalState.config = {
      workflowOverrides: { machineChecks: [{ uses: 'ai-antipattern/redundant-optional-call' }] },
    };
    writeFileSync(join(root, '.takt', 'config.yaml'), `
workflow_overrides:
  machine_checks: [{uses: ai-antipattern/redundant-optional-call}]
`);
    const path = writeUnsupportedStepWorkflow(root, kind);

    const config = loadWorkflowFromFile(path, root);

    expect(config.steps[0]).not.toHaveProperty('machineChecks');
  });

  it('adds global, project, fragment, and workflow bindings in deterministic order', () => {
    const root = createProject();
    const ids = ['global', 'global-step', 'project', 'project-step', 'fragment', 'workflow']
      .map((id) => `custom/${id}`);
    for (const id of ids) {
      writeDefinition(root, id);
    }
    globalState.config = {
      workflowMachineChecks: { customScripts: true },
      workflowOverrides: {
        machineChecks: [{ uses: 'custom/global' }],
        steps: { edit: { machineChecks: [{ uses: 'custom/global-step', maxAttempts: 1 }] } },
      },
    };
    writeFileSync(join(root, '.takt', 'config.yaml'), `
workflow_machine_checks: {custom_scripts: true}
workflow_overrides:
  machine_checks: [{uses: custom/project}]
  steps:
    edit:
      machine_checks: [{uses: custom/project-step, enforcement: advisory}]
`);
    mkdirSync(join(root, '.takt', 'steps'), { recursive: true });
    writeFileSync(join(root, '.takt', 'steps', 'shared.yaml'), `
edit: true
machine_checks: [{uses: custom/fragment}]
`);
    const path = join(root, '.takt', 'workflows', 'machine.yaml');
    writeFileSync(path, `
name: machine-check-fragment-test
initial_step: edit
steps:
  - uses: shared
    name: edit
    instruction: Edit the source
    machine_checks: [{uses: custom/workflow}]
    rules: [{condition: when(true), next: COMPLETE}]
`);

    const config = loadWorkflowFromFile(path, root);

    expect(config.steps[0]?.machineChecks?.map((check) => check.uses)).toEqual([...ids, emptyCatchCheckId]);
    expect(config.steps[0]?.machineChecks?.map((check) => check.enforcement)).toEqual([
      'required', 'required', 'required', 'advisory', 'required', 'required', 'advisory',
    ]);
    expect(config.steps[0]?.machineChecks?.[1]?.maxAttempts).toBe(1);
  });

  it.each(['global', 'project'] as const)('reports the original and duplicate %s override locations', (source) => {
    const root = createProject();
    const uses = 'ai-antipattern/redundant-optional-call';
    globalState.config = {
      workflowOverrides: {
        machineChecks: [{ uses }],
        ...(source === 'global' ? { steps: { edit: { machineChecks: [{ uses }] } } } : {}),
      },
    };
    if (source === 'project') {
      writeFileSync(join(root, '.takt', 'config.yaml'), `
workflow_overrides:
  steps:
    edit:
      machine_checks: [{uses: ${uses}}]
`);
    }
    const path = writeWorkflow(root, '[]');

    expect(() => loadWorkflowFromFile(path, root)).toThrow(expect.objectContaining({
      message: expect.stringMatching(new RegExp(
        `^${source} workflow_overrides\\.steps\\.edit\\.machine_checks\\.0: .*duplicate machine check.*global workflow_overrides\\.machine_checks\\.0`,
      )),
    }));
  });

  it('applies common edit-only checks only to edit steps and keeps step-specific checks on non-edit steps', () => {
    const root = createProject();
    writeDefinition(root, 'custom/shared');
    writeDefinition(root, 'custom/review');
    writeFileSync(join(root, '.takt', 'config.yaml'), `
workflow_machine_checks: {custom_scripts: true}
workflow_overrides:
  machine_checks: [{uses: custom/shared}]
  machine_checks_edit_only: true
  steps:
    review:
      machine_checks: [{uses: custom/review}]
`);
    const path = join(root, '.takt', 'workflows', 'machine.yaml');
    writeFileSync(path, `
name: edit-only-checks
initial_step: edit
steps:
  - name: edit
    edit: true
    instruction: Edit the source
    rules: [{condition: when(true), next: review}]
  - name: review
    edit: false
    instruction: Review the source
    rules: [{condition: when(true), next: COMPLETE}]
`);

    const config = loadWorkflowFromFile(path, root);

    expect(config.steps.map((step) => [step.name, step.machineChecks?.map((check) => check.uses)])).toEqual([
      ['edit', ['custom/shared', emptyCatchCheckId]],
      ['review', ['custom/review']],
    ]);
  });

  it('rejects fragment duplicates after expansion with machine_checks_edit_only enabled', () => {
    const root = createProject();
    writeDefinition(root, 'custom/shared');
    globalState.config = {
      workflowMachineChecks: { customScripts: true },
      workflowOverrides: {
        machineChecks: [{ uses: 'custom/shared' }],
        machineChecksEditOnly: true,
        steps: { edit: { machineChecks: [{ uses: 'custom/fragment' }] } },
      },
    };
    writeDefinition(root, 'custom/fragment');
    writeDefinition(root, 'custom/inline');
    mkdirSync(join(root, '.takt', 'steps'), { recursive: true });
    writeFileSync(join(root, '.takt', 'steps', 'shared.yaml'), 'machine_checks: [{uses: custom/shared}]\n');
    const path = join(root, '.takt', 'workflows', 'machine.yaml');
    writeFileSync(path, `
name: duplicate-fragment-test
initial_step: edit
steps:
  - uses: shared
    name: edit
    edit: true
    instruction: Edit the source
    machine_checks: [{uses: custom/inline}]
    rules: [{condition: when(true), next: COMPLETE}]
`);

    expect(() => loadWorkflowFromFile(path, root)).toThrow(expect.objectContaining({
      message: expect.stringMatching(/duplicate machine check "custom\/shared".*from step fragment "shared"/i),
      cause: expect.objectContaining({ path: ['steps', 0, 'machine_checks', 0] }),
    }));
  });
});
