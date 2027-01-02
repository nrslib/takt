import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MachineCheckFinding } from '../../src/core/models/machine-check-types.js';
import { createIsolatedEnv, updateIsolatedConfig, type IsolatedEnv } from '../helpers/isolated-env.js';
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
    step: string;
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
const emptyCatchReason = /empty.*catch|catch.*empty/i;
const emptyCatchExplanation = {
  en: /\bempty\b|\bno\s+(?:statements|comments)\b|\bwithout\s+(?:any\s+)?(?:statements|comments)\b/i,
  ja: /空|文[^。]*コメント/,
};
const machineCheckResultsBlock = /^<takt-machine-check-results>\r?\n([\s\S]*?)\r?\n<\/takt-machine-check-results>$/m;
const commandRunMarker = 'custom-check-runs.log';

beforeEach(() => {
  isolatedEnv = createIsolatedEnv();
  updateIsolatedConfig(isolatedEnv.taktDir, { pr_summary: { enabled: false } });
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

function runWorkflow(workflow: string, scenario: ScenarioEntry[], extraEnv?: NodeJS.ProcessEnv) {
  const scenarioPath = join(isolatedEnv.taktDir, 'machine-check-scenario.json');
  const promptLogPath = join(isolatedEnv.taktDir, 'machine-check-prompts.jsonl');
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const inheritedEnv = { ...isolatedEnv.env };
  delete inheritedEnv.TAKT_WORKFLOW_MACHINE_CHECKS;
  delete inheritedEnv.TAKT_WORKFLOW_MACHINE_CHECKS_CUSTOM_SCRIPTS;
  if (workflow === 'simple-mini' || workflow === 'simple-backend') {
    delete inheritedEnv.TAKT_LANGUAGE;
    delete inheritedEnv.TAKT_ENABLE_BUILTIN_WORKFLOWS;
    delete inheritedEnv.TAKT_DISABLED_BUILTINS;
  }
  const result = runTakt({
    args: ['--task', 'Exercise machine checks', '--workflow', workflow, '--provider', 'mock'],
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

function readPromptEvidence(prompt: string): unknown {
  const match = machineCheckResultsBlock.exec(prompt);
  return match?.[1] === undefined ? undefined : JSON.parse(match[1]);
}

function readGuidanceBlocks(prompt: string) {
  const pattern = /^### [^\r\n]+ \((upstream_results|current_results|policy_reference)\): ([^\r\n]+)\r?\n\r?\n((?:^>[^\r\n]*(?:\r?\n|$))+)/gm;
  return [...prompt.matchAll(pattern)].map(([, source, id, lines]) => ({
    source, id, body: lines!.trimEnd().replace(/^> ?/gm, '').replace(/\r\n/g, '\n'),
  }));
}

function redundantCallGuidance(language: 'en' | 'ja', file: 'common' | 'js-ts'): string {
  return readFileSync(new URL(
    `../../builtins/checks/${redundantOptionalCallCheckId}/guidance/${language}/${file}.md`, import.meta.url,
  ), 'utf8').trim();
}

function readPhase2Prompt(path: string): string {
  const prompts = readPrompts(path).filter(({ prompt }) => (
    /^You are now in the report phase \(Phase 2\) of step edit\b/m.test(prompt) && prompt.includes(reportFormat)
  ));
  expect(prompts).toHaveLength(1);
  return prompts[0]!.prompt;
}

function writePlainWorkflow(editDeclaration = 'edit: true'): string {
  const workflowPath = join(repo.path, 'plain.yaml');
  writeFileSync(workflowPath, `
name: plain
steps:
  - name: implement
    ${editDeclaration}
    instruction: Implement the change.
    rules: [{condition: when(true), next: COMPLETE}]
`);
  return workflowPath;
}

function writeSameNameCommandDefinition(
  source: 'global' | 'project',
  guidance?: { common: string; typescript: string },
  failure?: { reason: string; exitCode: number },
): void {
  const configDir = source === 'global' ? isolatedEnv.taktDir : join(repo.path, '.takt');
  const definitionDir = join(configDir, 'checks', 'ai-antipattern');
  let command = `
import { appendFileSync } from 'node:fs';
appendFileSync('${commandRunMarker}', 'ran\\n');
`;
  if (failure !== undefined) {
    command += `process.stderr.write(${JSON.stringify(`${failure.reason}\n`)});\nprocess.exitCode = ${failure.exitCode};\n`;
  }
  if (guidance === undefined) {
    mkdirSync(definitionDir, { recursive: true });
    writeFileSync(join(definitionDir, 'empty-catch.yaml'), `
name: ${emptyCatchCheckId}
executor: {type: command, command: "node ./custom-check.mjs"}
applicability: {}
defaults: {scope: task_diff, enforcement: required}
`);
    writeFileSync(join(repo.path, 'custom-check.mjs'), command);
  } else {
    const checkDir = join(definitionDir, 'empty-catch');
    mkdirSync(checkDir, { recursive: true });
    writeFileSync(join(checkDir, 'check.mjs'), command);
    writeFileSync(join(checkDir, 'common.md'), guidance.common);
    writeFileSync(join(checkDir, 'typescript.md'), guidance.typescript);
    writeFileSync(join(checkDir, 'check.yaml'), `
name: ${emptyCatchCheckId}
implementations:
  - languages: [typescript]
    executor: {type: command, interpreter: node, script: check.mjs}
guidance:
  en:
    common: common.md
    languages: {typescript: typescript.md}
defaults: {scope: task_diff, enforcement: required}
`);
  }
}

function runGuidanceReview(
  editChecks: Array<{ uses: string; enforcement?: 'required' }>,
  reviewChecks: string[],
  policyChecks: string[],
  language: 'en' | 'ja' = 'en',
) {
  mkdirSync(join(repo.path, '.takt'), { recursive: true });
  writeFileSync(join(repo.path, '.takt', 'config.yaml'), stringifyYaml({
    workflow_machine_checks: { custom_scripts: true },
    workflow_overrides: { steps: {
      ...(editChecks.length > 0 ? { edit: { machine_checks: editChecks } } : {}),
      ...(reviewChecks.length > 0 ? { review: { machine_checks: reviewChecks.map((uses) => ({ uses })) } } : {}),
    } },
  }));
  writeFileSync(join(repo.path, 'check-review.md'), policyChecks.map((id) => `{{machine_check:${id}}}`).join('\n'));
  const workflow = join(repo.path, 'review-check.yaml');
  writeFileSync(workflow, `
name: review-check
steps:
  - name: edit
    edit: true
    instruction: Edit the input file.
    rules: [{condition: when(true), next: review}]
  - name: review
    edit: false
    instruction: Review the changes.
    policy: ./check-review.md
    output_contracts:
      report:
        - name: review.md
          format: ${reportFormat}
    rules: [{condition: when(true), next: COMPLETE}]
`);
  const { result, promptLogPath } = runWorkflow(workflow, [
    { content: 'Edited.', file_writes: [{ path: 'changed.ts', content: emptyCatchSource }] },
    { content: 'Reviewed.' },
    { content: 'Reported.' },
  ], { TAKT_LANGUAGE: language });
  expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
  const prompts = readPrompts(promptLogPath);
  expect(prompts).toHaveLength(3);
  return { work: prompts[1]!.prompt, report: prompts[2]!.prompt };
}

function writeSameNameCommandWorkflow(source: 'global' | 'project', guidance?: { common: string; typescript: string }): string {
  writeSameNameCommandDefinition(source, guidance);
  writeFileSync(join(repo.path, 'check-review.md'), `{{machine_check:${emptyCatchCheckId}}}\n`);
  const workflow = join(repo.path, 'same-name.yaml');
  writeFileSync(workflow, `
name: same-name
steps:
  - name: explicit-edit
    edit: true
    instruction: Implement the change.
    machine_checks: [{uses: ${emptyCatchCheckId}}]
    rules: [{condition: when(true), next: explicit-review}]
  - name: explicit-review
    edit: false
    instruction: Review the explicit check result.
    policy: ./check-review.md
    rules: [{condition: when(true), next: default-edit}]
  - name: default-edit
    edit: true
    instruction: Keep the source change.
    rules: [{condition: when(true), next: default-review}]
  - name: default-review
    edit: false
    instruction: Review the bundled check result.
    policy: ./check-review.md
    rules: [{condition: when(true), next: COMPLETE}]
`);
  return workflow;
}

function judgment(step: number): ScenarioEntry {
  return {
    persona: 'conductor', content: '', structured_output: { step, reason: 'Exercise the selected transition.' },
  };
}

function simpleBackendScenario(): ScenarioEntry[] {
  return [
    { persona: 'planner', content: 'Plan the edit.' },
    { persona: 'planner', content: 'Edit changed.ts.' },
    judgment(1),
    { persona: 'coder', content: 'Existing tests cover the change.' },
    { persona: 'coder', content: 'No new tests are required.' },
    judgment(1),
    {
      persona: 'coder', content: 'Implement the change.',
      file_writes: [{ path: 'changed.ts', content: emptyCatchSource }],
    },
    { persona: 'coder', content: 'Scope: changed.ts.' },
    { persona: 'coder', content: 'Decision: edit the input.' },
    { persona: 'coder', content: 'Implementation complete.' },
    judgment(1),
    { persona: 'coding-reviewer', content: 'Review the advisory finding.' },
    { persona: 'coding-reviewer', content: 'Reviewed changed.ts.' },
    judgment(1),
    { persona: 'supervisor', content: 'Check the task is complete.' },
    { persona: 'supervisor', content: 'The task meets the requirements.' },
    { persona: 'supervisor', content: 'Task complete.' },
    judgment(2),
  ];
}

function simpleMiniScenario(): ScenarioEntry[] {
  return [
    { persona: 'planner', content: 'Plan the edit.' },
    { persona: 'planner', content: 'Edit changed.ts.' },
    judgment(1),
    {
      persona: 'coder',
      content: 'Implement the change.',
      file_writes: [{ path: 'changed.ts', content: emptyCatchSource }],
    },
    { persona: 'coder', content: 'Scope: changed.ts.' },
    { persona: 'coder', content: 'Decision: edit the input.' },
    { persona: 'coder', content: 'Implementation complete.' },
    judgment(1),
    { persona: 'coding-reviewer', content: 'Request a fix.' },
    { persona: 'coding-reviewer', content: 'Fix the handling at changed.ts:2.' },
    judgment(2),
    { persona: 'review-adjudicator', content: 'Accept the finding.' },
    { persona: 'review-adjudicator', content: 'The finding requires a fix.' },
    judgment(1),
    { persona: 'planner', content: 'Plan the fix.' },
    { persona: 'planner', content: 'Apply the correction in changed.ts.' },
    judgment(1),
    {
      persona: 'coder',
      content: 'Apply the correction.',
      file_writes: [{
        path: 'changed.ts',
        content: 'const input: number = 1;\ntry { run(input) } catch (error) { report(error) }\ntry { close() } catch {}\n',
      }],
    },
    { persona: 'coder', content: 'The original catch now reports the exception.' },
    judgment(1),
    { persona: 'coding-reviewer', content: 'Verify the correction requested in the first review.' },
    { persona: 'coding-reviewer', content: 'The original finding is addressed.' },
    judgment(1),
    { persona: 'coding-reviewer', content: 'Approve the follow-up review.' },
    { persona: 'coding-reviewer', content: 'Follow-up review complete.' },
    judgment(1),
  ];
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
    { editor: 'agent', editing: 'edit: true', reviewing: 'edit: false' },
    { editor: 'Team Leader', editing: 'part_edit: true', reviewing: 'edit: false' },
    { editor: 'agent', editing: 'required_permission_mode: edit', reviewing: 'required_permission_mode: readonly' },
    { editor: 'Team Leader', editing: 'part_permission_mode: edit', reviewing: 'required_permission_mode: readonly' },
    {
      editor: 'agent', editing: 'required_permission_mode: edit', reviewing: 'required_permission_mode: readonly',
      comparison: {
        before: 'const low = 1; try { run(); } catch {} const high = 3;\n',
        after: 'const low = 2; try { run(); } catch {} const high = 4;\n',
        status: 'PASS', findingLines: [],
      },
    },
    {
      editor: 'agent', editing: 'required_permission_mode: edit', reviewing: 'required_permission_mode: readonly',
      comparison: {
        before: 'try { run(); } catch {}\nconst limit = 1;\n',
        after: 'try { run(); } catch {}\nconst limit = 2;\ntry { runOther(); } catch {}\n',
        status: 'FAIL', findingLines: [3],
      },
    },
  ])('passes default check evidence from $editor with $editing to $reviewing and completes (case %#)', ({
    editor, editing, reviewing, comparison,
  }) => {
    const path = join(repo.path, 'review.yaml');
    const reviewInstruction = 'Review the change.';
    const reviewReportFormat = 'Summarize the findings from the default machine check.';
    const editorFields = editor === 'Team Leader' ? `persona: team-leader
    team_leader:
      max_parts: 1
      part_persona: coder
      ${editing}` : `persona: coder\n    ${editing}`;
    const usesPermissionMode = reviewing === 'required_permission_mode: readonly';
    if (usesPermissionMode) {
      updateIsolatedConfig(isolatedEnv.taktDir, {
        provider_profiles: { mock: { default_permission_mode: 'readonly' } },
      });
    }
    writeFileSync(join(repo.path, 'reviewer.md'), 'Review the source using the supplied machine check evidence.\n');
    writeFileSync(path, `
name: review-default-check
steps:
  - name: implement
    ${editorFields}
    instruction: Implement the change.
    rules: [{condition: when(true), next: review}]
  - name: review
    persona: ./reviewer.md
    ${reviewing}
    instruction: ${reviewInstruction}
    output_contracts:
      report:
        - name: review.md
          format: ${reviewReportFormat}
    rules: [{condition: when(true), next: COMPLETE}]
`);
    const sourcePath = 'input.ts';
    const source = comparison?.after ?? emptyCatchSource;
    if (comparison !== undefined) {
      writeFileSync(join(repo.path, sourcePath), comparison.before);
      const gitOptions = { cwd: repo.path, env: isolatedEnv.env, stdio: 'pipe' as const };
      execFileSync('git', ['-c', 'core.autocrlf=false', 'add', sourcePath], gitOptions);
      execFileSync('git', ['commit', '-qm', 'seed comparison source'], gitOptions);
      expect(execFileSync('git', ['show', `HEAD:${sourcePath}`], gitOptions).toString('utf8')).toBe(comparison.before);
    }
    const probe = installCompilerLoadProbe();
    const edit: ScenarioEntry = {
      content: 'Implemented the change.',
      file_writes: [{ path: sourcePath, content: source }],
    };
    const scenario: ScenarioEntry[] = editor === 'Team Leader'
      ? [
          {
            persona: 'team-leader',
            content: 'Plan the source edit.',
            structured_output: {
              parts: [{ id: 'source', title: 'Edit the source', instruction: `Write ${sourcePath}.` }],
            },
          },
          {
            persona: 'team-leader',
            content: 'The change is complete.',
            structured_output: { done: true, reasoning: 'The source edit is complete.', cancelPartIds: [], parts: [] },
          },
          { ...edit, persona: 'coder' },
        ]
      : [edit];
    const callLogPath = join(isolatedEnv.taktDir, 'machine-check-calls.jsonl');
    const { result, promptLogPath } = runWorkflow(path, [
      ...scenario,
      { content: 'Reviewed the change.' },
      { content: 'Reported the review.' },
    ], { ...probe.env, TAKT_MOCK_CALL_LOG: callLogPath });

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    expect(readFileSync(join(repo.path, sourcePath), 'utf8')).toBe(source);
    const metadata = JSON.parse(readFileSync(join(runDirectory(), 'meta.json'), 'utf8')) as RunMetadata;
    expect(metadata.status).toBe('completed');
    if (usesPermissionMode) {
      const starts = readFileSync(callLogPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as {
        event: string; personaName: string; permissionMode: string;
      }).filter(({ event }) => event === 'start');
      expect(starts.filter(({ personaName }) => personaName === 'coder')).toMatchObject([{ permissionMode: 'edit' }]);
      expect(starts.find(({ personaName }) => personaName === 'reviewer')).toMatchObject({ permissionMode: 'readonly' });
    }
    const status = comparison?.status ?? 'FAIL';
    const findings = (comparison?.findingLines ?? [2]).map((line) => ({
      path: sourcePath, line, message: expect.stringMatching(emptyCatchReason),
    }));
    const attempts = readSummary().attempts;
    expect.soft(attempts).toMatchObject([
      { check_id: emptyCatchCheckId, step: 'implement', status, enforcement: 'advisory', attempt: 1, exhausted: false },
    ]);
    const checkResult = JSON.parse(readFileSync(join(repo.path, attempts[0]!.result), 'utf8')) as {
      findings: MachineCheckFinding[];
    };
    expect.soft(checkResult).toMatchObject({
      check_id: emptyCatchCheckId,
      step: 'implement',
      status,
      findings,
    });
    expect(probe.readLoadCount()).toBe(1);
    const prompts = readPrompts(promptLogPath);
    const reviewPrompts = {
      work: prompts.filter(({ prompt }) => prompt.includes(reviewInstruction)),
      report: prompts.filter(({ prompt }) => (
        prompt.includes(reviewReportFormat) && !prompt.includes(reviewInstruction)
      )),
    };
    for (const [phase, reviews] of Object.entries(reviewPrompts)) {
      expect(reviews, `${phase} review prompt`).toHaveLength(1);
      expect.soft(readPromptEvidence(reviews[0]!.prompt), `${phase} review evidence`).toMatchObject({
        current_step: 'review',
        upstream_results: [{
          check_id: emptyCatchCheckId,
          status,
          latest_result: {
            stepName: 'implement', findings: checkResult.findings, resultPath: attempts[0]!.result,
          },
        }],
      });
    }
  });

  it('does not pass a superseded default finding to an unconfigured review', () => {
    const workflow = join(repo.path, 'review-after-explicit.yaml');
    const reviewInstruction = 'Review the latest change.';
    writeFileSync(workflow, `
name: review-after-explicit
steps:
  - name: default-edit
    edit: true
    instruction: Implement the change.
    rules: [{condition: when(true), next: explicit-edit}]
  - name: explicit-edit
    edit: true
    instruction: Revise the change.
    machine_checks: [{uses: ${emptyCatchCheckId}, enforcement: advisory}]
    rules: [{condition: when(true), next: review}]
  - name: review
    edit: false
    instruction: ${reviewInstruction}
    rules: [{condition: when(true), next: COMPLETE}]
`);
    const { result, promptLogPath } = runWorkflow(workflow, [
      { content: 'Implemented.', file_writes: [{ path: 'changed.ts', content: emptyCatchSource }] },
      { content: 'Revised.', file_writes: [{ path: 'changed.ts', content: `\n${emptyCatchSource}` }] },
      { content: 'Reviewed.' },
    ]);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    expect(readSummary().attempts).toMatchObject(['default-edit', 'explicit-edit'].map((step) => ({
      check_id: emptyCatchCheckId, step, status: 'FAIL', enforcement: 'advisory', attempt: 1,
    })));
    const reviews = readPrompts(promptLogPath).filter(({ prompt }) => prompt.includes(reviewInstruction));
    expect(reviews).toHaveLength(1);
    expect(readPromptEvidence(reviews[0]!.prompt)).toBeUndefined();
  });

  it.each(['en', 'ja'] as const)('passes the default advisory finding to the bundled simple-backend review (%s)', (language) => {
    updateIsolatedConfig(isolatedEnv.taktDir, { language });

    const { result, promptLogPath } = runWorkflow('simple-backend', simpleBackendScenario());

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    const metadata: unknown = JSON.parse(readFileSync(join(runDirectory(), 'meta.json'), 'utf8'));
    expect(metadata).toMatchObject({ status: 'completed' });
    const attempts = readSummary().attempts.filter(({ check_id }) => check_id === emptyCatchCheckId);
    expect(attempts).toMatchObject([
      { step: 'write_tests', status: 'NOT_APPLICABLE', enforcement: 'advisory', attempt: 1 },
      { step: 'implement', status: 'FAIL', enforcement: 'advisory', attempt: 1, exhausted: false },
    ]);
    const attempt = attempts[1]!;
    const checkResult = JSON.parse(readFileSync(join(repo.path, attempt.result), 'utf8')) as {
      findings: MachineCheckFinding[];
    };
    expect(checkResult).toMatchObject({
      check_id: emptyCatchCheckId, step: 'implement', status: 'FAIL',
      findings: [{ path: 'changed.ts', line: 2, message: expect.stringMatching(emptyCatchReason) }],
    });
    const assignment = language === 'en'
      ? 'You are now in the work phase (Phase 1) of step review ('
      : '今は review ステップの作業フェーズ（Phase 1）です';
    const reviews = readPrompts(promptLogPath).filter(({ personaName, prompt }) => (
      personaName === 'coding-reviewer' && prompt.includes(assignment)
    ));
    expect(reviews).toHaveLength(1);
    const prompt = reviews[0]!.prompt;
    expect.soft(readPromptEvidence(prompt)).toMatchObject({
      current_step: 'review',
      current_results: [{ check_id: emptyCatchCheckId, status: 'NOT_RUN', attempts: [] }],
      upstream_results: [{
        check_id: emptyCatchCheckId, status: 'FAIL',
        latest_result: { stepName: 'implement', findings: checkResult.findings, resultPath: attempt.result },
      }],
      previous_results: [{ uses: emptyCatchCheckId, stepName: 'write_tests', resultPath: attempts[0]!.result }],
    });
    const guidance = readGuidanceBlocks(prompt).filter(({ id }) => id === emptyCatchCheckId);
    expect(guidance).toMatchObject([{
      source: 'upstream_results',
      body: expect.stringMatching(emptyCatchExplanation[language]),
    }]);
    expect(guidance[0]!.body).toMatch(/\bcatch\b/i);
  });

  it.each((['en', 'ja'] as const).flatMap((language) => [
    { language, variable: 'TAKT_LANGUAGE', value: language === 'en' ? 'ja' : 'en' },
    { language, variable: 'TAKT_ENABLE_BUILTIN_WORKFLOWS', value: 'false' },
    { language, variable: 'TAKT_DISABLED_BUILTINS', value: '["simple-mini"]' },
  ]))(
    'passes advisory findings to the matching bundled simple-mini review ($language) with inherited $variable',
    ({ language, variable, value }) => {
      updateIsolatedConfig(isolatedEnv.taktDir, { language });
      for (const key of ['TAKT_LANGUAGE', 'TAKT_ENABLE_BUILTIN_WORKFLOWS', 'TAKT_DISABLED_BUILTINS']) {
        delete isolatedEnv.env[key];
      }
      isolatedEnv.env[variable] = value;

      const { result, promptLogPath } = runWorkflow('simple-mini', simpleMiniScenario());

      expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
      const metadata: unknown = JSON.parse(readFileSync(join(runDirectory(), 'meta.json'), 'utf8'));
      expect(metadata).toMatchObject({ status: 'completed' });
      const attempts = readSummary().attempts;
      expect(attempts).toMatchObject(['implement', 'fix'].map((step) => ({
        check_id: emptyCatchCheckId, step, status: 'FAIL', enforcement: 'advisory', attempt: 1, exhausted: false,
      })));
      const prompts = readPrompts(promptLogPath);
      for (const { step, review, line } of [
        { step: 'implement', review: 'review', line: 2 },
        { step: 'fix', review: 'follow-up-review', line: 3 },
      ]) {
        const attempt = attempts.find((item) => item.step === step);
        if (attempt === undefined) throw new Error(`Missing machine check attempt for ${step}`);
        const checkResult = JSON.parse(readFileSync(join(repo.path, attempt.result), 'utf8')) as {
          findings: MachineCheckFinding[];
        };
        expect(checkResult).toMatchObject({
          check_id: emptyCatchCheckId, step, status: 'FAIL', enforcement: 'advisory',
          findings: [{ path: 'changed.ts', line, message: expect.stringMatching(emptyCatchReason) }],
        });
        const assignment = language === 'en'
          ? `You are now in the work phase (Phase 1) of step ${review} (`
          : `今は ${review} ステップの作業フェーズ（Phase 1）です`;
        const reviews = prompts.filter(({ personaName, prompt }) => (
          personaName === 'coding-reviewer' && prompt.includes(assignment)
        ));
        expect(reviews, `Phase 1 prompt for ${review}`).toHaveLength(1);
        expect.soft(readPromptEvidence(reviews[0]!.prompt), `upstream results for ${review}`).toMatchObject({
          current_step: review,
          upstream_results: [{
            check_id: emptyCatchCheckId,
            status: 'FAIL',
            latest_result: { stepName: step, findings: checkResult.findings, resultPath: attempt.result },
          }],
        });
      }
    },
  );

  it('records the default check as not applicable for a Python-only change with an edit permission floor', () => {
    const probe = installCompilerLoadProbe();
    const source = 'try:\n    run()\nexcept Exception:\n    pass\n';
    const { result } = runWorkflow(writePlainWorkflow('required_permission_mode: edit'), [{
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

  it('records a pass for catch examples, comments, and empty statements in a TypeScript diff', () => {
    const source = [
      'const example = "try { run() } catch {}";',
      '// try { run() } catch {}',
      'try { run() } catch { /* best effort */ }',
      'try { run() } catch { ; }',
      '',
    ].join('\n');
    const { result } = runWorkflow(writePlainWorkflow(), [{
      content: 'Implemented the change.',
      file_writes: [{ path: 'changed.ts', content: source }],
    }]);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    const attempts = readSummary().attempts;
    expect(attempts).toMatchObject([{ check_id: emptyCatchCheckId, step: 'implement', status: 'PASS' }]);
    const checkResult: unknown = JSON.parse(readFileSync(join(repo.path, attempts[0]!.result), 'utf8'));
    expect(checkResult).toMatchObject({ status: 'PASS', findings: [] });
  });

  it.each(['edit: true', 'required_permission_mode: edit'])('uses the explicit project settings exactly once with %s', (editDeclaration) => {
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
    const { result } = runWorkflow(writePlainWorkflow(editDeclaration), [{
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

  it.each(['en', 'ja'] as const)('reports the explicit same-name check failure with its own reason (%s)', (language) => {
    const reason = 'Fixture threshold exceeded';
    const exitCode = 7;
    writeSameNameCommandDefinition('project', undefined, { reason, exitCode });
    writeFileSync(join(repo.path, '.takt', 'config.yaml'), 'workflow_machine_checks: {custom_scripts: true}\n');
    const workflow = join(repo.path, 'review-explicit-check.yaml');
    writeFileSync(workflow, `
name: review-explicit-check
steps:
  - name: implement
    edit: true
    instruction: Implement the change.
    machine_checks: [{uses: ${emptyCatchCheckId}, enforcement: advisory}]
    rules: [{condition: when(true), next: review}]
  - name: review
    edit: false
    policy: ai-antipattern
    instruction: Review the explicit check result.
    rules: [{condition: when(true), next: COMPLETE}]
`);

    const { result, promptLogPath } = runWorkflow(workflow, [
      { content: 'Implemented.', file_writes: [{ path: 'changed.ts', content: emptyCatchSource }] },
      { content: 'Reviewed the explicit result.' },
    ], { TAKT_LANGUAGE: language });

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    const metadata: unknown = JSON.parse(readFileSync(join(runDirectory(), 'meta.json'), 'utf8'));
    expect(metadata).toMatchObject({ status: 'completed' });
    expect(readFileSync(join(repo.path, commandRunMarker), 'utf8')).toBe('ran\n');
    const attempts = readSummary().attempts;
    expect(attempts).toMatchObject([
      { check_id: emptyCatchCheckId, step: 'implement', status: 'FAIL', enforcement: 'advisory', attempt: 1 },
    ]);
    const attempt = attempts[0]!;
    const findings = [{ message: expect.stringContaining(reason) }];
    const checkResult: unknown = JSON.parse(readFileSync(join(repo.path, attempt.result), 'utf8'));
    expect(checkResult).toMatchObject({ status: 'FAIL', exit_code: exitCode, findings });
    const reviews = readPrompts(promptLogPath).filter(({ prompt }) => prompt.includes('Review the explicit check result.'));
    expect(reviews).toHaveLength(1);
    const prompt = reviews[0]!.prompt;
    expect(readPromptEvidence(prompt)).toMatchObject({
      current_step: 'review',
      upstream_results: [{
        check_id: emptyCatchCheckId, status: 'FAIL',
        latest_result: { stepName: 'implement', resultPath: attempt.result, exitCode, findings },
      }],
    });
    expect(readGuidanceBlocks(prompt).filter(({ id }) => id === emptyCatchCheckId)).toEqual([]);
    const policyPath = /(?:Read the following file from beginning to end before deciding|判断前に次のファイルを先頭から末尾まで確認してください): ([^\r\n]+)$/m.exec(prompt)?.[1];
    const policy = policyPath === undefined
      ? prompt.replace(machineCheckResultsBlock, '')
      : readFileSync(resolve(repo.path, policyPath), 'utf8');
    const failureExplanations = policy.split(/\r?\n[ \t]*\r?\n/)
      .map((paragraph) => paragraph.replaceAll(emptyCatchCheckId, ''))
      .filter((paragraph) => /\bFAIL\b/i.test(paragraph) && /\bcatch\b/i.test(paragraph));
    expect(failureExplanations).not.toContainEqual(expect.stringMatching(emptyCatchExplanation[language]));
  });

  it.each((['global', 'project'] as const).flatMap((source) => [
    { source, format: 'single file', guidance: undefined },
    {
      source,
      format: 'directory',
      guidance: { common: `Common guidance from the ${source} check.`, typescript: 'Guidance for the TypeScript diff.' },
    },
  ]))(
    'uses the explicit $source definition ($format) and reviews each attempt with its own guidance',
    ({ source, guidance }) => {
      const workflow = writeSameNameCommandWorkflow(source, guidance);
      if (source === 'global') {
        updateIsolatedConfig(isolatedEnv.taktDir, { workflow_machine_checks: { custom_scripts: true } });
      } else {
        writeFileSync(join(repo.path, '.takt', 'config.yaml'), 'workflow_machine_checks: {custom_scripts: true}\n');
      }

      const { result, promptLogPath } = runWorkflow(workflow, [
        { content: 'Implemented.', file_writes: [{ path: 'changed.ts', content: emptyCatchSource }] },
        { content: 'Reviewed the explicit result.' },
        { content: 'Kept the edit.' },
        { content: 'Reviewed the bundled result.' },
      ]);

      expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
      expect(readFileSync(join(repo.path, commandRunMarker), 'utf8')).toBe('ran\n');
      const attempts = readSummary().attempts;
      expect(attempts).toMatchObject([
        { check_id: emptyCatchCheckId, step: 'explicit-edit', status: 'PASS', enforcement: 'required', attempt: 1 },
        { check_id: emptyCatchCheckId, step: 'default-edit', status: 'FAIL', enforcement: 'advisory', attempt: 1 },
      ]);
      const checkResult: unknown = JSON.parse(readFileSync(join(repo.path, attempts[1]!.result), 'utf8'));
      expect(checkResult).toMatchObject({ findings: [{ path: 'changed.ts', line: 2 }] });
      const prompts = readPrompts(promptLogPath);
      for (const { attempt, review } of [
        { attempt: attempts[0]!, review: 'explicit-review' },
        { attempt: attempts[1]!, review: 'default-review' },
      ]) {
        const reviews = prompts.filter(({ prompt }) => {
          const evidence = readPromptEvidence(prompt);
          return typeof evidence === 'object' && evidence !== null && 'current_step' in evidence && evidence.current_step === review;
        });
        expect(reviews).toHaveLength(1);
        const prompt = reviews[0]!.prompt;
        expect(readPromptEvidence(prompt)).toMatchObject({
          current_step: review,
          upstream_results: [{
            check_id: emptyCatchCheckId,
            latest_result: { stepName: attempt.step, resultPath: attempt.result, status: attempt.status },
          }],
        });
        if (guidance === undefined) continue;
        for (const text of [guidance.common, guidance.typescript]) {
          if (review === 'explicit-review') expect(prompt).toContain(text);
          else expect(prompt).not.toContain(text);
        }
      }
      const metadata: unknown = JSON.parse(readFileSync(join(runDirectory(), 'meta.json'), 'utf8'));
      expect(metadata).toMatchObject({ status: 'completed' });
    },
  );

  it.each([
    { earlier: 'bundled', bindReview: true, sections: ['current_results'], variation: 'plain' },
    { earlier: 'custom', bindReview: true, sections: ['upstream_results', 'current_results'], variation: 'plain' },
    { earlier: 'custom', bindReview: true, sections: ['upstream_results', 'current_results'], variation: 'common heading' },
    { earlier: 'custom', bindReview: true, sections: ['upstream_results', 'current_results'], variation: 'TypeScript heading' },
    { earlier: 'bundled', bindReview: true, sections: ['current_results'], variation: 'second binding' },
    { earlier: 'bundled', bindReview: false, sections: [], variation: 'plain' },
  ])('attributes $variation guidance for a $earlier upstream check with review binding=$bindReview', ({ earlier, bindReview, sections, variation }) => {
    const guidance = {
      common: variation === 'common heading' ? '## Common guidance\n\nExplain omitted optional arguments.' : 'Explain omitted optional arguments.',
      typescript: variation === 'TypeScript heading' ? '### TypeScript guidance\n\nCheck the TypeScript call sites.' : 'Check the TypeScript call sites.',
    };
    writeSameNameCommandDefinition('project', guidance);
    const secondBinding = variation === 'second binding';
    const reviewChecks = bindReview ? [emptyCatchCheckId] : [];
    if (secondBinding) reviewChecks.push(redundantOptionalCallCheckId);
    const { work, report } = runGuidanceReview(
      earlier === 'custom' ? [{ uses: emptyCatchCheckId }] : [], reviewChecks, [emptyCatchCheckId],
    );
    const earlierStatus = earlier === 'custom' ? 'PASS' : 'FAIL';
    const attempts = readSummary().attempts;
    const reviewPass = { check_id: emptyCatchCheckId, step: 'review', status: 'PASS', enforcement: 'required', attempt: 1 };
    expect(attempts).toMatchObject([
      { check_id: emptyCatchCheckId, step: 'edit', status: earlierStatus, enforcement: earlier === 'custom' ? 'required' : 'advisory', attempt: 1 },
      ...(bindReview ? [reviewPass] : []),
      ...(secondBinding ? [{ check_id: redundantOptionalCallCheckId, step: 'review', status: 'PASS', attempt: 1 }] : []),
    ]);
    const earlierResult = { check_id: emptyCatchCheckId, status: earlierStatus, latest_result: { stepName: 'edit', resultPath: attempts[0]!.result } };
    const notRun = { check_id: emptyCatchCheckId, status: 'NOT_RUN', attempts: [] };
    expect(readPromptEvidence(work)).toMatchObject({
      current_results: [notRun, ...(secondBinding ? [{ ...notRun, check_id: redundantOptionalCallCheckId }] : [])],
      upstream_results: [earlierResult],
    });
    expect(readPromptEvidence(report)).toMatchObject({
      current_results: [bindReview ? {
        check_id: emptyCatchCheckId, status: 'PASS', latest_result: { stepName: 'review', resultPath: attempts[1]!.result },
      } : notRun, ...(secondBinding ? [{ check_id: redundantOptionalCallCheckId, status: 'PASS' }] : [])],
      upstream_results: [earlierResult],
    });
    const markerPath = join(repo.path, commandRunMarker);
    if (bindReview) expect(readFileSync(markerPath, 'utf8')).toBe('ran\n'.repeat(earlier === 'custom' ? 2 : 1));
    else expect(existsSync(markerPath)).toBe(false);

    const expected = sections.map((source) => ({
      source, id: emptyCatchCheckId, body: [guidance.common, guidance.typescript].join('\n\n'),
    }));
    if (earlier === 'bundled') expected.unshift({
      source: 'upstream_results', id: emptyCatchCheckId, body: expect.stringMatching(emptyCatchExplanation.en),
    });
    if (secondBinding) expected.push({
      source: 'current_results', id: redundantOptionalCallCheckId,
      body: [redundantCallGuidance('en', 'common'), redundantCallGuidance('en', 'js-ts')].join('\n\n'),
    });
    expect(readGuidanceBlocks(work)).toEqual(expected);
    for (const body of Object.values(guidance)) {
      expect(work.split(body.split('\n').at(-1)!)).toHaveLength(sections.length + 1);
    }
    expect(work).not.toMatch(/^#{2,3} (?:Common guidance|TypeScript guidance|Redundant conditional calls|JavaScript and TypeScript example)$/m);
  });

  it.each([
    { language: 'en', runEarlier: true, bindReview: true, sources: ['upstream_results', 'current_results'] },
    { language: 'ja', runEarlier: true, bindReview: true, sources: ['upstream_results', 'current_results'] },
    { language: 'en', runEarlier: true, bindReview: false, sources: ['upstream_results'] },
    { language: 'en', runEarlier: false, bindReview: false, sources: ['policy_reference'] },
    { language: 'en', runEarlier: false, bindReview: true, sources: ['current_results'] },
  ] as const)('bounds $language builtin guidance with upstream=$runEarlier and review binding=$bindReview', ({
    language, runEarlier, bindReview, sources,
  }) => {
    const id = redundantOptionalCallCheckId;
    const { work } = runGuidanceReview(
      runEarlier ? [{ uses: id, enforcement: 'required' }] : [], bindReview ? [id] : [], [id], language,
    );
    expect(readPromptEvidence(work)).toMatchObject({
      current_results: [{ check_id: id, status: 'NOT_RUN' }],
      upstream_results: [
        ...(runEarlier ? [{ check_id: id, status: 'PASS', verified_current_source: true }] : []),
        {
          check_id: emptyCatchCheckId,
          status: 'FAIL',
          latest_result: {
            stepName: 'edit',
            enforcement: 'advisory',
            findings: [{ path: 'changed.ts', line: 2, message: expect.stringMatching(emptyCatchReason) }],
          },
        },
      ],
    });
    const verified = runEarlier && !bindReview;
    const common = redundantCallGuidance(language, 'common');
    const specific = redundantCallGuidance(language, 'js-ts');
    const checked = `Machine Checked（id: ${id}） — .ts`;
    expect(readGuidanceBlocks(work)).toEqual([
      ...sources.map((source) => ({ source, id, body: [common, verified ? checked : specific].join('\n\n') })),
      { source: 'upstream_results', id: emptyCatchCheckId, body: expect.stringMatching(emptyCatchExplanation[language]) },
    ]);
    expect(work.split(checked)).toHaveLength(verified ? 2 : 1);
    for (const body of [common, specific]) {
      const heading = body.split('\n')[0]!;
      expect(work.split('\n')).not.toContain(heading);
    }
  });

  it.each([
    { format: 'single file', guidance: undefined },
    { format: 'directory', guidance: { common: 'Common guidance.', typescript: 'TypeScript guidance.' } },
  ])('rejects the same-name global command ($format) when the project denies execution', ({ guidance }) => {
    const workflow = writeSameNameCommandWorkflow('global', guidance);
    updateIsolatedConfig(isolatedEnv.taktDir, { workflow_machine_checks: { custom_scripts: true } });
    mkdirSync(join(repo.path, '.takt'), { recursive: true });
    writeFileSync(join(repo.path, '.takt', 'config.yaml'), 'workflow_machine_checks: {custom_scripts: false}\n');

    const { result } = runWorkflow(workflow, []);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(1);
    expect(existsSync(join(repo.path, commandRunMarker))).toBe(false);
    expect(formatTaktRunResult(result)).toContain('workflow_machine_checks.custom_scripts');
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
