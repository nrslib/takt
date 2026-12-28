import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MachineCheckFinding } from '../../src/core/models/machine-check-types.js';
import { createIsolatedEnv, type IsolatedEnv } from '../helpers/isolated-env.js';
import { createLocalRepo, type LocalRepo } from '../helpers/test-repo.js';
import { formatTaktRunResult, runTakt } from '../helpers/takt-runner.js';

interface ScenarioEntry {
  content: string;
  persona?: string;
  structured_output?: Record<string, unknown>;
  file_condition?: { filename: string; parent_directory?: string; state: 'readable'; includes: string };
  file_writes?: Array<{ path: string; content: string }>;
}

interface Summary {
  attempts: Array<{
    check_id: string;
    status: string;
    enforcement: string;
    attempt: number;
    exhausted: boolean;
    continued_after_exhaustion: boolean;
    result: string;
    stdout: string;
    stderr: string;
  }>;
}

interface RunMetadata {
  status: string;
  failure?: {
    step: string;
    error: string;
    kind?: string;
    machineCheckEvidence?: {
      uses: string;
      status: string;
      attempt: number;
      resultPath?: string;
      stdoutPath?: string;
      stderrPath?: string;
      summaryPath?: string;
    };
  };
}

let isolatedEnv: IsolatedEnv;
let repo: LocalRepo;
const reportFormat = 'Report the machine check outcome and evidence paths.';
const emptyCatchCheckId = 'ai-antipattern/empty-catch';
const redundantOptionalCallCheckId = 'ai-antipattern/redundant-optional-call';
const commandCheckId = 'project/existing-script';
const emptyCatchSource = 'const input: number = 1;\ntry { run(input) } catch {}\n';

beforeEach(() => {
  isolatedEnv = createIsolatedEnv();
  repo = createLocalRepo();
});

function writeCommandCheckFixture(): string {
  const scriptDir = join(repo.path, 'scripts', 'takt');
  mkdirSync(scriptDir, { recursive: true });
  writeFileSync(join(scriptDir, 'check.mjs'), String.raw`import { readFileSync, statSync, writeFileSync } from 'node:fs';

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const countPath = '.takt/check-count';
const count = isFile(countPath) ? Number(readFileSync(countPath, 'utf8')) + 1 : 1;
writeFileSync(countPath, String(count));

if (!isFile(process.env.TAKT_MACHINE_CHECK_INPUT)) process.exit(98);

process.stdout.write('check output ' + count + '\n');
if (!isFile('fixed.marker')) {
  process.stderr.write('not ready\n');
  process.exitCode = 7;
}
`);
  const definitionDir = join(repo.path, '.takt', 'checks', 'project');
  mkdirSync(definitionDir, { recursive: true });
  const definitionPath = join(definitionDir, 'existing-script.yaml');
  writeFileSync(definitionPath, `name: project/existing-script
executor:
  type: command
  command: node ./scripts/takt/check.mjs
  cwd: .
  timeout_ms: 5000
applicability: {}
defaults:
  scope: task_diff
  enforcement: required
  max_attempts: 2
  on_exhausted: abort
`);
  writeFileSync(join(repo.path, '.takt', 'config.yaml'), 'workflow_machine_checks:\n  custom_scripts: true\n');
  return definitionPath;
}

afterEach(() => {
  try { repo.cleanup(); } catch { /* best-effort */ }
  try { isolatedEnv.cleanup(); } catch { /* best-effort */ }
});

function writeWorkflow(options: {
  enforcement?: 'required' | 'advisory';
  onExhausted?: 'abort' | 'continue';
  notApplicable?: boolean;
  executionError?: boolean;
} = {}): string {
  const definitionPath = writeCommandCheckFixture();
  if (options.notApplicable === true) {
    writeFileSync(definitionPath, readFileSync(
      definitionPath,
      'utf8',
    ).replace('applicability: {}', "applicability:\n  changed_files:\n    any: ['**/*.py']"));
  }
  if (options.executionError === true) {
    writeFileSync(definitionPath, readFileSync(definitionPath, 'utf8').replace('cwd: .', 'cwd: missing-working-directory'));
  }
  const workflowPath = join(repo.path, '.takt', 'workflows', 'machine-checks.yaml');
  mkdirSync(join(workflowPath, '..'), { recursive: true });
  writeFileSync(workflowPath, `name: machine-checks-e2e
personas:
  coder: Review the supplied machine check evidence.
max_steps: 5
steps:
  - name: edit
    edit: true
    persona: coder
    capabilities: edit
    required_permission_mode: edit
    instruction: Fix the source using the supplied machine check evidence.
    machine_checks:
      - uses: project/existing-script${options.enforcement === undefined ? '' : `\n        enforcement: ${options.enforcement}`}${options.onExhausted === undefined ? '' : `\n        on_exhausted: ${options.onExhausted}`}
    output_contracts:
      report:
        - name: report.md
          format: ${reportFormat}
    rules:
      - condition: when(true)
        next: COMPLETE
`);
  return workflowPath;
}

function runWorkflow(workflowPath: string, scenario: ScenarioEntry[], extraEnv?: NodeJS.ProcessEnv) {
  const scenarioPath = join(isolatedEnv.taktDir, 'machine-check-scenario.json');
  const promptLogPath = join(isolatedEnv.taktDir, 'machine-check-prompts.jsonl');
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const inheritedEnv = { ...isolatedEnv.env };
  delete inheritedEnv.TAKT_WORKFLOW_MACHINE_CHECKS;
  delete inheritedEnv.TAKT_WORKFLOW_MACHINE_CHECKS_CUSTOM_SCRIPTS;
  const result = runTakt({
    args: ['--task', 'Exercise machine checks', '--workflow', workflowPath, '--provider', 'mock'],
    cwd: repo.path,
    env: {
      ...inheritedEnv,
      ...extraEnv,
      TAKT_MOCK_SCENARIO: scenarioPath,
      TAKT_MOCK_PROMPT_LOG: promptLogPath,
    },
    timeout: 240_000,
  });
  return { result, promptLogPath };
}

function installCompilerLoadProbe() {
  const probePath = join(isolatedEnv.taktDir, 'compiler-probe.mjs');
  const probeLogPath = join(isolatedEnv.taktDir, 'compiler-probe.json');
  writeFileSync(probePath, `
import { writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
let compilerLoads = 0;
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/typescript/lib/typescript.js')) compilerLoads++;
    return nextLoad(url, context);
  },
});
process.on('exit', () => writeFileSync(${JSON.stringify(probeLogPath)}, JSON.stringify(compilerLoads)));
`);
  return {
    env: { NODE_OPTIONS: `--import=${pathToFileURL(probePath).href}` },
    readLoadCount: (): number => JSON.parse(readFileSync(probeLogPath, 'utf8')) as number,
  };
}

function runDirectory(): string {
  const runs = readdirSync(join(repo.path, '.takt', 'runs'));
  expect(runs).toHaveLength(1);
  return join(repo.path, '.takt', 'runs', runs[0]!);
}

function readSummary(): Summary {
  return JSON.parse(readFileSync(join(runDirectory(), 'machine-checks', 'summary.json'), 'utf8')) as Summary;
}

function readCommandAttempts(): Summary['attempts'] {
  return readSummary().attempts.filter(({ check_id }) => check_id === commandCheckId);
}

function expectMachineCheckAbortMetadata(status: 'ERROR' | 'FAIL', attempt: number): void {
  const metadata = JSON.parse(readFileSync(join(runDirectory(), 'meta.json'), 'utf8')) as RunMetadata;
  expect(metadata.status).toBe('failed');
  expect(metadata.failure).toMatchObject({
    step: 'edit',
    kind: 'machine_check',
    machineCheckEvidence: {
      uses: 'project/existing-script',
      status,
      attempt,
    },
  });
  const evidence = metadata.failure?.machineCheckEvidence;
  if (evidence === undefined) throw new Error('Machine check evidence is missing from run metadata');
  const references = [evidence.resultPath, evidence.stdoutPath, evidence.stderrPath, evidence.summaryPath];
  for (const reference of references) {
    expect(reference).toEqual(expect.any(String));
    if (reference === undefined) throw new Error('Machine check artifact reference is missing');
    expect(existsSync(join(repo.path, reference)), reference).toBe(true);
  }
  if (evidence.resultPath === undefined || evidence.summaryPath === undefined) {
    throw new Error('Machine check result or summary reference is missing');
  }
  const result = JSON.parse(readFileSync(join(repo.path, evidence.resultPath), 'utf8')) as {
    check_id: string;
    status: string;
    attempt: number;
  };
  expect(result).toMatchObject({ check_id: evidence.uses, status, attempt });
  const summary = JSON.parse(readFileSync(join(repo.path, evidence.summaryPath), 'utf8')) as Summary;
  const finalAttempt = summary.attempts.filter(({ check_id }) => check_id === commandCheckId).at(-1);
  expect(finalAttempt).toMatchObject({ check_id: evidence.uses, status, attempt });
  expect({
    resultPath: evidence.resultPath,
    stdoutPath: evidence.stdoutPath,
    stderrPath: evidence.stderrPath,
  }).toEqual({
    resultPath: finalAttempt?.result,
    stdoutPath: finalAttempt?.stdout,
    stderrPath: finalAttempt?.stderr,
  });
}

function readPrompts(path: string): Array<{ personaName: string; prompt: string }> {
  return readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { personaName: string; prompt: string });
}

function readPhase2Prompt(path: string): string {
  const prompts = readPrompts(path).filter(({ prompt }) => (
    /^You are now in the report phase \(Phase 2\) of step edit\b/m.test(prompt) && prompt.includes(reportFormat)
  ));
  expect(prompts).toHaveLength(1);
  return prompts[0]!.prompt;
}

function writePlainWorkflow(): string {
  const workflowPath = join(repo.path, 'plain.yaml');
  writeFileSync(workflowPath, `
name: plain
steps:
  - name: implement
    edit: true
    instruction: Implement the change.
    rules: [{condition: when(true), next: COMPLETE}]
`);
  return workflowPath;
}

// E2E更新時は docs/testing/e2e.md も更新すること
describe('E2E: machine checks (mock)', () => {
  it.each([
    { source: 'if (format) run({ format }); else run();\n', status: 'FAIL' },
    { source: 'run({ format });\n', status: 'PASS' },
  ])('records $status after implement in a task cloned from a goal worktree', ({ source, status }) => {
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, {
      cwd, env: isolatedEnv.env, encoding: 'utf8', stdio: 'pipe',
    }).trim();
    git(repo.path, 'branch', '-M', 'main');
    const goalPath = join(repo.path, 'goal-worktree');
    git(repo.path, 'worktree', 'add', '--quiet', '-b', 'goal/demo', goalPath);
    const baseCommit = git(goalPath, 'rev-parse', 'HEAD');
    const workflowPath = join(goalPath, '.takt', 'workflows', 'goal-check.yaml');
    mkdirSync(join(goalPath, '.takt', 'workflows'), { recursive: true });
    writeFileSync(workflowPath, `
name: goal-check
steps:
  - name: implement
    edit: true
    instruction: Implement the task change.
    machine_checks:
      - uses: ai-antipattern/redundant-optional-call
    rules: [{condition: when(true), next: COMPLETE}]
`);
    const taskBranch = 'takt/task-a';
    const tasksPath = join(goalPath, '.takt', 'tasks.yaml');
    writeFileSync(tasksPath, stringifyYaml({ tasks: [{
      name: 'goal-task', content: 'Implement the goal task', workflow: workflowPath,
      status: 'pending', branch: taskBranch, base_branch: 'goal/demo', worktree: true,
      auto_pr: false, created_at: new Date().toISOString(), started_at: null, completed_at: null,
    }] }));
    const scenarioPath = join(isolatedEnv.taktDir, 'goal-task-scenario.json');
    writeFileSync(scenarioPath, JSON.stringify([{
      content: 'Implemented the goal task.',
      file_writes: [{ path: 'changed.ts', content: source }],
    }]));
    const env: NodeJS.ProcessEnv = { ...isolatedEnv.env, TAKT_MOCK_SCENARIO: scenarioPath };
    delete env.TAKT_WORKFLOW_MACHINE_CHECKS;
    delete env.TAKT_WORKFLOW_MACHINE_CHECKS_CUSTOM_SCRIPTS;
    const result = runTakt({ args: ['run', '--provider', 'mock'], cwd: goalPath, env, timeout: 240_000 });

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    const saved = parseYaml(readFileSync(tasksPath, 'utf8')) as { tasks: Array<{ worktree_path: string }> };
    expect(saved.tasks).toHaveLength(1);
    const clonePath = saved.tasks[0]!.worktree_path;
    expect(clonePath).toEqual(expect.any(String));
    expect(clonePath).not.toBe(goalPath);
    expect(git(clonePath, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).toBe(
      ['goal/demo', taskBranch].sort().join('\n'),
    );
    const runsRoot = join(clonePath, '.takt', 'runs');
    const runs = readdirSync(runsRoot);
    expect(runs).toHaveLength(1);
    const summary = JSON.parse(readFileSync(join(runsRoot, runs[0]!, 'machine-checks', 'summary.json'), 'utf8')) as Summary;
    const attempts = summary.attempts.filter(({ check_id }) => check_id === redundantOptionalCallCheckId);
    expect(attempts).toMatchObject([{ status }]);
    const checkResult = JSON.parse(readFileSync(join(clonePath, attempts[0]!.result), 'utf8')) as {
      status: string; findings: Array<{ path: string }>;
    };
    expect(checkResult.status).toBe(status);
    expect(checkResult.findings.map(({ path }) => path)).toEqual(status === 'FAIL' ? ['changed.ts'] : []);
    expect(git(clonePath, 'rev-parse', `refs/takt/base/${taskBranch}`)).toBe(baseCommit);
  }, 240_000);

  it('previews an ordinary workflow without loading the TypeScript compiler', () => {
    const workflowPath = writePlainWorkflow();
    const probe = installCompilerLoadProbe();

    const result = runTakt({
      args: ['prompt', workflowPath],
      cwd: repo.path,
      env: { ...isolatedEnv.env, ...probe.env },
      injectProvider: false,
    });

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    expect(result.stdout).toContain('Implement the change.');
    expect(probe.readLoadCount()).toBe(0);
  });

  it.each([
    { mode: 'agent', editorFields: 'edit: true' },
    { mode: 'Team Leader', editorFields: `persona: team-leader
    team_leader:
      max_parts: 1
      part_persona: coder
      part_edit: true` },
  ])('reports the default advisory finding from an editing $mode to the bundled reviewer and completes the workflow', ({
    mode, editorFields,
  }) => {
    const path = join(repo.path, 'review.yaml');
    const reviewInstruction = 'Review the change.';
    writeFileSync(path, `
name: review-default-check
personas:
  reviewer: Review the source using the supplied machine check evidence.
steps:
  - name: implement
    ${editorFields}
    instruction: Implement the change.
    rules: [{condition: when(true), next: review}]
  - name: review
    persona: reviewer
    edit: false
    policy: ai-antipattern
    instruction: ${reviewInstruction}
    rules: [{condition: when(true), next: COMPLETE}]
`);
    const probe = installCompilerLoadProbe();
    const edit: ScenarioEntry = {
      content: 'Implemented the change.',
      file_writes: [{ path: 'changed.ts', content: emptyCatchSource }],
    };
    const scenario: ScenarioEntry[] = mode === 'Team Leader'
      ? [
          {
            persona: 'team-leader',
            content: 'Plan the source edit.',
            structured_output: {
              parts: [{ id: 'source', title: 'Edit the source', instruction: 'Write changed.ts.' }],
            },
          },
          {
            persona: 'team-leader',
            content: 'The change is complete.',
            structured_output: { done: true, reasoning: 'The source edit is complete.', cancelPartIds: [], parts: [] },
          },
          { ...edit, persona: 'coder' },
          { content: 'Reviewed the change.' },
        ]
      : [edit, { content: 'Reviewed the change.' }];
    const { result, promptLogPath } = runWorkflow(path, scenario, probe.env);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    const reviews = readPrompts(promptLogPath).filter(({ prompt }) => prompt.includes(reviewInstruction));
    expect(reviews).toHaveLength(1);
    const metadata = JSON.parse(readFileSync(join(runDirectory(), 'meta.json'), 'utf8')) as RunMetadata;
    expect(metadata.status).toBe('completed');
    const attempts = readSummary().attempts;
    expect(attempts).toMatchObject([
      { check_id: emptyCatchCheckId, step: 'implement', status: 'FAIL', enforcement: 'advisory', attempt: 1, exhausted: false },
    ]);
    const checkResult = JSON.parse(readFileSync(join(repo.path, attempts[0]!.result), 'utf8')) as {
      findings: MachineCheckFinding[];
    };
    expect(checkResult).toMatchObject({
      check_id: emptyCatchCheckId,
      step: 'implement',
      status: 'FAIL',
      findings: [{ path: 'changed.ts', line: 2, message: expect.stringMatching(/empty.*catch|catch.*empty/i) }],
    });
    const evidence = /^<takt-machine-check-results>\r?\n([\s\S]*?)\r?\n<\/takt-machine-check-results>$/m.exec(reviews[0]!.prompt);
    if (evidence?.[1] === undefined) throw new Error('Structured machine check evidence is missing from the review prompt');
    expect(JSON.parse(evidence[1])).toMatchObject({
      current_step: 'review',
      upstream_results: [expect.objectContaining({
        check_id: emptyCatchCheckId,
        status: 'FAIL',
        latest_result: expect.objectContaining({
          stepName: 'implement', findings: checkResult.findings, resultPath: attempts[0]!.result,
        }),
      })],
    });
    expect(probe.readLoadCount()).toBe(1);
  });

  it('records the default check as not applicable for a Python-only change without loading TypeScript', () => {
    const probe = installCompilerLoadProbe();
    const source = 'try:\n    run()\nexcept Exception:\n    pass\n';
    const { result } = runWorkflow(writePlainWorkflow(), [{
      content: 'Implemented the change.',
      file_writes: [{ path: 'changed.py', content: source }],
    }], probe.env);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    expect(readFileSync(join(repo.path, 'changed.py'), 'utf8')).toBe(source);
    const metadata = JSON.parse(readFileSync(join(runDirectory(), 'meta.json'), 'utf8')) as RunMetadata;
    expect(metadata.status).toBe('completed');
    const attempts = readSummary().attempts;
    expect(attempts).toMatchObject([{ check_id: emptyCatchCheckId, status: 'NOT_APPLICABLE', attempt: 1 }]);
    const checkResult: unknown = JSON.parse(readFileSync(join(repo.path, attempts[0]!.result), 'utf8'));
    expect(checkResult).toMatchObject({
      check_id: emptyCatchCheckId,
      status: 'NOT_APPLICABLE',
      findings: [],
      error: { message: expect.stringMatching(/languages.*task diff/i) },
    });
    expect(probe.readLoadCount()).toBe(0);
  });

  it('uses the explicit project settings for the default check exactly once', () => {
    const configDir = join(repo.path, '.takt');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'config.yaml'), `
workflow_overrides:
  machine_checks:
    - uses: ${emptyCatchCheckId}
      enforcement: required
      max_attempts: 1
      on_exhausted: continue
`);
    const { result } = runWorkflow(writePlainWorkflow(), [{
      content: 'Implemented the change.',
      file_writes: [{ path: 'changed.ts', content: emptyCatchSource }],
    }]);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    const attempts = readSummary().attempts;
    expect(attempts).toMatchObject([{
      check_id: emptyCatchCheckId, status: 'FAIL', enforcement: 'required', attempt: 1,
      exhausted: true, continued_after_exhaustion: true,
    }]);
    const checkResult: unknown = JSON.parse(readFileSync(join(repo.path, attempts[0]!.result), 'utf8'));
    expect(checkResult).toMatchObject({
      check_id: emptyCatchCheckId, max_attempts: 1, on_exhausted: 'continue',
    });
    const metadata = JSON.parse(readFileSync(join(runDirectory(), 'meta.json'), 'utf8')) as RunMetadata;
    expect(metadata.status).toBe('completed');
  });

  it('loads the standard workflow without loading the TypeScript compiler', () => {
    const probe = installCompilerLoadProbe();
    const result = runTakt({
      args: ['workflow', 'inspect', 'default'],
      cwd: repo.path,
      env: { ...isolatedEnv.env, ...probe.env },
      injectProvider: false,
    });

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    expect(result.stdout).toContain('Workflow inspect: default');
    expect(probe.readLoadCount()).toBe(0);
  });

  it.each([
    { path: 'changed.txt', status: 'NOT_APPLICABLE', loadCount: 0 },
    { path: 'changed.ts', status: 'FAIL', loadCount: 1 },
  ])('loads TypeScript $loadCount time(s) for a builtin check with $status', ({ path, status, loadCount }) => {
    const workflowPath = join(repo.path, 'builtin-check.yaml');
    writeFileSync(workflowPath, `
name: builtin-check
steps:
  - name: edit
    edit: true
    instruction: Edit the source.
    machine_checks:
      - uses: ai-antipattern/redundant-optional-call
    rules: [{condition: when(true), next: COMPLETE}]
`);
    const probe = installCompilerLoadProbe();
    const { result } = runWorkflow(workflowPath, [{
      content: 'Edited the source.',
      file_writes: [{ path, content: 'if (format) run({ format }); else run();\n' }],
    }], probe.env);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    expect(readSummary().attempts.filter(({ check_id }) => check_id === redundantOptionalCallCheckId))
      .toMatchObject([{ status }]);
    expect(probe.readLoadCount()).toBe(loadCount);
  });

  it('lets Phase 1 read structured failure evidence, fix the existing script condition, and pass reinspection', () => {
    const reportContent = 'PASS after retry; final stdout.log was read.';
    const { result, promptLogPath } = runWorkflow(writeWorkflow(), [
      { content: 'Initial edit complete.' },
      {
        content: 'Fixed after reading result.json.',
        file_condition: { filename: 'result.json', state: 'readable', includes: '"status": "FAIL"' },
        file_writes: [{ path: 'fixed.marker', content: 'fixed\n' }],
      },
      {
        content: reportContent,
        file_condition: { filename: 'stdout.log', parent_directory: '002', state: 'readable', includes: 'check output 2' },
      },
    ]);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    const attempts = readCommandAttempts();
    expect(attempts.map((attempt) => attempt.status)).toEqual(['FAIL', 'PASS']);
    expect(attempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);
    expect(statSync(join(repo.path, 'scripts', 'takt', 'check.mjs')).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(join(repo.path, attempts[0]!.result), 'utf8'))).toMatchObject({
      executor: { type: 'command', command: 'node ./scripts/takt/check.mjs' },
      exit_code: 7,
    });
    expect(readFileSync(join(repo.path, attempts[1]!.stdout), 'utf8')).toContain('check output 2');
    expect(existsSync(join(repo.path, 'fixed.marker'))).toBe(true);
    const retryPrompts = readPrompts(promptLogPath).filter(({ prompt }) => (
      /^## Retry after a failed completion check$/m.test(prompt)
    ));
    expect(retryPrompts).toHaveLength(1);
    const retryPrompt = retryPrompts[0]!.prompt;
    expect(retryPrompt).toContain(attempts[0]!.result);
    expect(retryPrompt).toContain(attempts[0]!.stdout);
    expect(retryPrompt).toContain(attempts[0]!.stderr);
    expect(retryPrompt).toContain('not ready');
    const reportPrompt = readPhase2Prompt(promptLogPath);
    expect(reportPrompt).toContain(attempts[1]!.result);
    expect(reportPrompt).toContain(attempts[1]!.stdout);
    expect(readFileSync(join(runDirectory(), 'reports', 'report.md'), 'utf8')).toContain(reportContent);
  }, 240_000);

  it('records advisory FAIL without retry and exposes the same artifact to Phase 2', () => {
    const { result, promptLogPath } = runWorkflow(writeWorkflow({ enforcement: 'advisory' }), [
      { content: 'Initial edit complete.' },
      {
        content: 'Advisory FAIL recorded; no retry.',
        file_condition: { filename: 'summary.json', state: 'readable', includes: '"enforcement": "advisory"' },
      },
    ]);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    const attempts = readCommandAttempts();
    expect(attempts).toMatchObject([{ status: 'FAIL', enforcement: 'advisory', attempt: 1, exhausted: false }]);
    const checkResult: unknown = JSON.parse(readFileSync(join(repo.path, attempts[0]!.result), 'utf8'));
    expect(checkResult).toMatchObject({ check_id: commandCheckId, status: 'FAIL', enforcement: 'advisory' });
    expect(readFileSync(join(repo.path, '.takt', 'check-count'), 'utf8')).toBe('1');
    expect(readPhase2Prompt(promptLogPath)).toContain(attempts[0]!.result);
  }, 240_000);

  it.each([
    { onExhausted: 'abort' as const, expectedExitCode: 1 },
    { onExhausted: 'continue' as const, expectedExitCode: 0 },
  ])('handles max_attempts exhaustion with $onExhausted and preserves readable results', ({ onExhausted, expectedExitCode }) => {
    const scenario: ScenarioEntry[] = [
      { content: 'First edit complete.' },
      { content: 'Second edit complete.' },
    ];
    if (onExhausted === 'continue') {
      scenario.push({
        content: 'Unresolved FAIL continued after exhaustion.',
        file_condition: { filename: 'summary.json', state: 'readable', includes: '"continued_after_exhaustion": true' },
      });
    }
    const { result, promptLogPath } = runWorkflow(writeWorkflow({ onExhausted }), scenario);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(expectedExitCode);
    const attempts = readCommandAttempts();
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toMatchObject({
      status: 'FAIL',
      exhausted: true,
      continued_after_exhaustion: onExhausted === 'continue',
    });
    expect(readFileSync(join(repo.path, '.takt', 'check-count'), 'utf8')).toBe('2');
    if (onExhausted === 'continue') {
      expect(readPhase2Prompt(promptLogPath)).toContain(attempts[1]!.result);
    } else {
      expect(result.stdout).toContain(attempts[1]!.result);
      expectMachineCheckAbortMetadata('FAIL', 2);
    }
    expect(existsSync(join(runDirectory(), 'reports', 'report.md'))).toBe(onExhausted === 'continue');
  }, 240_000);

  it('persists required ERROR abort metadata with readable artifact references', () => {
    const { result } = runWorkflow(writeWorkflow({ executionError: true }), [
      { content: 'Initial edit complete.' },
    ]);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(1);
    expect(readCommandAttempts()).toMatchObject([{ status: 'ERROR', attempt: 1, exhausted: false }]);
    expect(existsSync(join(repo.path, '.takt', 'check-count'))).toBe(false);
    expectMachineCheckAbortMetadata('ERROR', 1);
    expect(existsSync(join(runDirectory(), 'reports', 'report.md'))).toBe(false);
  }, 240_000);

  it('records NOT_APPLICABLE without executing the script and exposes the state to Phase 2', () => {
    const { result, promptLogPath } = runWorkflow(writeWorkflow({ notApplicable: true }), [
      { content: 'Edit complete without an applicable check.' },
      {
        content: 'The check was NOT_APPLICABLE, not PASS.',
        file_condition: { filename: 'summary.json', state: 'readable', includes: '"status": "NOT_APPLICABLE"' },
      },
    ]);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    const attempts = readCommandAttempts();
    expect(attempts).toMatchObject([{ status: 'NOT_APPLICABLE', exhausted: false }]);
    const checkResult: unknown = JSON.parse(readFileSync(join(repo.path, attempts[0]!.result), 'utf8'));
    expect(checkResult).toMatchObject({ check_id: commandCheckId, status: 'NOT_APPLICABLE' });
    expect(existsSync(join(repo.path, '.takt', 'check-count'))).toBe(false);
    expect(readPhase2Prompt(promptLogPath)).toContain(attempts[0]!.result);
  }, 240_000);
});
