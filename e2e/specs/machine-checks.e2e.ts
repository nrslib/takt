import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createIsolatedEnv, type IsolatedEnv } from '../helpers/isolated-env.js';
import { createLocalRepo, type LocalRepo } from '../helpers/test-repo.js';
import { formatTaktRunResult, runTakt } from '../helpers/takt-runner.js';

interface ScenarioEntry {
  content: string;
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

beforeEach(() => {
  isolatedEnv = createIsolatedEnv();
  repo = createLocalRepo();
  const scriptDir = join(repo.path, 'scripts', 'takt');
  mkdirSync(scriptDir, { recursive: true });
  writeFileSync(join(scriptDir, 'check.sh'), `#!/bin/sh
count=0
if [ -f .takt/check-count ]; then count=$(cat .takt/check-count); fi
count=$((count + 1))
printf '%s' "$count" > .takt/check-count
[ -f "$TAKT_MACHINE_CHECK_INPUT" ] || exit 98
printf 'check output %s\\n' "$count"
if [ -f fixed.marker ]; then
  exit 0
fi
printf 'not ready\\n' >&2
exit 7
`);
  chmodSync(join(scriptDir, 'check.sh'), 0o755);
  const definitionDir = join(repo.path, '.takt', 'checks', 'project');
  mkdirSync(definitionDir, { recursive: true });
  writeFileSync(join(definitionDir, 'existing-script.yaml'), `name: project/existing-script
executor:
  type: command
  command: ./scripts/takt/check.sh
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
});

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
  const definitionPath = join(repo.path, '.takt', 'checks', 'project', 'existing-script.yaml');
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

function runWorkflow(workflowPath: string, scenario: ScenarioEntry[]) {
  const scenarioPath = join(isolatedEnv.taktDir, 'machine-check-scenario.json');
  const promptLogPath = join(isolatedEnv.taktDir, 'machine-check-prompts.jsonl');
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const result = runTakt({
    args: ['--task', 'Exercise machine checks', '--workflow', workflowPath, '--provider', 'mock'],
    cwd: repo.path,
    env: {
      ...isolatedEnv.env,
      TAKT_MOCK_SCENARIO: scenarioPath,
      TAKT_MOCK_PROMPT_LOG: promptLogPath,
    },
    timeout: 240_000,
  });
  return { result, promptLogPath };
}

function runDirectory(): string {
  const runs = readdirSync(join(repo.path, '.takt', 'runs'));
  expect(runs).toHaveLength(1);
  return join(repo.path, '.takt', 'runs', runs[0]!);
}

function readSummary(): Summary {
  return JSON.parse(readFileSync(join(runDirectory(), 'machine-checks', 'summary.json'), 'utf8')) as Summary;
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
  const finalAttempt = summary.attempts.at(-1);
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

// E2E更新時は docs/testing/e2e.md も更新すること
describe('E2E: machine checks (mock)', () => {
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
    const summary = readSummary();
    expect(summary.attempts.map((attempt) => attempt.status)).toEqual(['FAIL', 'PASS']);
    expect(summary.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);
    expect(readFileSync(join(repo.path, summary.attempts[1]!.stdout), 'utf8')).toContain('check output 2');
    expect(existsSync(join(repo.path, 'fixed.marker'))).toBe(true);
    const retryPrompts = readPrompts(promptLogPath).filter(({ prompt }) => (
      /^## Retry after a failed completion check$/m.test(prompt)
    ));
    expect(retryPrompts).toHaveLength(1);
    const retryPrompt = retryPrompts[0]!.prompt;
    expect(retryPrompt).toContain(summary.attempts[0]!.result);
    expect(retryPrompt).toContain(summary.attempts[0]!.stdout);
    expect(retryPrompt).toContain(summary.attempts[0]!.stderr);
    expect(retryPrompt).toContain('not ready');
    const reportPrompt = readPhase2Prompt(promptLogPath);
    expect(reportPrompt).toContain(summary.attempts[1]!.result);
    expect(reportPrompt).toContain(summary.attempts[1]!.stdout);
    expect(readFileSync(join(runDirectory(), 'reports', 'report.md'), 'utf8')).toContain(reportContent);
  }, 240_000);

  it('records advisory FAIL without retry and exposes the same artifact to Phase 2', () => {
    const { result, promptLogPath } = runWorkflow(writeWorkflow({ enforcement: 'advisory' }), [
      { content: 'Initial edit complete.' },
      {
        content: 'Advisory FAIL recorded; no retry.',
        file_condition: { filename: 'result.json', state: 'readable', includes: '"enforcement": "advisory"' },
      },
    ]);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(1);
    expect(summary.attempts[0]).toMatchObject({ status: 'FAIL', enforcement: 'advisory', attempt: 1, exhausted: false });
    expect(readFileSync(join(repo.path, '.takt', 'check-count'), 'utf8')).toBe('1');
    expect(readPhase2Prompt(promptLogPath)).toContain(summary.attempts[0]!.result);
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
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(2);
    expect(summary.attempts[1]).toMatchObject({
      status: 'FAIL',
      exhausted: true,
      continued_after_exhaustion: onExhausted === 'continue',
    });
    expect(readFileSync(join(repo.path, '.takt', 'check-count'), 'utf8')).toBe('2');
    if (onExhausted === 'continue') {
      expect(readPhase2Prompt(promptLogPath)).toContain(summary.attempts[1]!.result);
    } else {
      expect(result.stdout).toContain(summary.attempts[1]!.result);
      expectMachineCheckAbortMetadata('FAIL', 2);
    }
    expect(existsSync(join(runDirectory(), 'reports', 'report.md'))).toBe(onExhausted === 'continue');
  }, 240_000);

  it('persists required ERROR abort metadata with readable artifact references', () => {
    const { result } = runWorkflow(writeWorkflow({ executionError: true }), [
      { content: 'Initial edit complete.' },
    ]);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(1);
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(1);
    expect(summary.attempts[0]).toMatchObject({ status: 'ERROR', attempt: 1, exhausted: false });
    expect(existsSync(join(repo.path, '.takt', 'check-count'))).toBe(false);
    expectMachineCheckAbortMetadata('ERROR', 1);
    expect(existsSync(join(runDirectory(), 'reports', 'report.md'))).toBe(false);
  }, 240_000);

  it('records NOT_APPLICABLE without executing the script and exposes the state to Phase 2', () => {
    const { result, promptLogPath } = runWorkflow(writeWorkflow({ notApplicable: true }), [
      { content: 'Edit complete without an applicable check.' },
      {
        content: 'The check was NOT_APPLICABLE, not PASS.',
        file_condition: { filename: 'result.json', state: 'readable', includes: '"status": "NOT_APPLICABLE"' },
      },
    ]);

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(1);
    expect(summary.attempts[0]).toMatchObject({ status: 'NOT_APPLICABLE', exhausted: false });
    expect(existsSync(join(repo.path, '.takt', 'check-count'))).toBe(false);
    expect(readPhase2Prompt(promptLogPath)).toContain(summary.attempts[0]!.result);
  }, 240_000);
});
