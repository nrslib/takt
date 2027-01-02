import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { StructuredCaller } from '../agents/structured-caller.js';
import type { MachineCheckEnforcement, MachineCheckEvidence, MachineCheckOnExhausted, ResolvedMachineCheck, WorkflowConfig, WorkflowResumePoint, WorkflowStep } from '../core/models/index.js';
import type { StepProviderInfo, WorkflowEvents } from '../core/workflow/types.js';
import { MachineCheckAttemptTracker, machineCheckIdFingerprint, machineCheckOpaqueId } from '../core/workflow/machine-checks/attempts.js';
import { resolveMachineCheckDirectives } from '../core/workflow/machine-checks/directives.js';
import { renderMachineCheckReviewResults } from '../core/workflow/machine-checks/review-results.js';
import { findMachineCheckExecutable, resolveMachineCheckExecutable } from '../core/workflow/machine-checks/executable.js';
import { readMachineCheckEvidenceHistory, reserveMachineCheckAttempt, writeMachineCheckInput } from '../core/workflow/machine-checks/evidence.js';
import { runMachineChecks } from '../core/workflow/machine-checks/runner.js';
import * as builtinMachineCheck from '../core/workflow/machine-checks/builtin.js';
import * as machineCheckApplicability from '../core/workflow/machine-checks/applicability.js';
import * as machineCheckCommand from '../core/workflow/machine-checks/command.js';
import * as reviewScope from '../core/workflow/review-scope.js';
import { GitSelectorCommandRunner } from '../infra/task/selector-git-command-runner.js';
import { MachineCheckRegistry } from '../infra/config/loaders/machineCheckDefinitionLoader.js';
import { loadWorkflowFromFile } from '../infra/config/loaders/workflowFileLoader.js';
import { getBuiltinWorkflowsDir } from '../infra/config/paths.js';
import { LiveInterventionFileStore } from '../infra/workflow/live-intervention-store.js';
import { MAX_COMMAND_OUTPUT_BYTES } from '../shared/utils/bounded-command-runner.js';
import * as boundedCommand from '../shared/utils/bounded-command-runner.js';
import { getExecutionSecrets, setExecutionSecrets } from '../shared/utils/execution-secrets.js';
import { RunMetaManager } from '../features/tasks/execute/runMeta.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { withManagerGithubAccount } from '../features/manager/githubAccount.js';

vi.mock('../agents/runner.js', () => ({ runAgent: vi.fn() }));

vi.mock('../core/workflow/evaluation/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/workflow/evaluation/index.js')>();
  const { MockRuleEvaluator } = await import('./rule-evaluator-test-double.js');
  return { ...actual, RuleEvaluator: MockRuleEvaluator };
});

vi.mock('../core/workflow/phase-runner.js', () => ({
  runReportPhase: vi.fn().mockResolvedValue(undefined),
  runStatusJudgmentPhase: vi.fn().mockResolvedValue({ label: '', method: 'auto_select' }),
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  generateReportDir: vi.fn().mockReturnValue('test-report-dir'),
}));

import { runAgent } from '../agents/runner.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { runReportPhase } from '../core/workflow/phase-runner.js';
import { findMachineCheckReviewResultsBlock, parseMachineCheckReviewResults } from './helpers/machine-check-review-results.js';
import { writePhaseReportFixture } from './helpers/phase-report-fixture.js';
import { mockRuleEvaluation } from './rule-evaluator-test-double.js';
import {
  applyDefaultMocks,
  cleanupWorkflowEngine,
  createTestTmpDir,
  makeResponse,
  makeRule,
  makeStep,
} from './engine-test-helpers.js';

let cwd: string;
let engine: WorkflowEngine | undefined;
let lastAbortReason: string | undefined;
const externalRoots: string[] = [];
const gitRepositoryEnvKeys = [
  'GIT_INDEX_FILE',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_CONFIG_PARAMETERS',
] as const;

function git(...args: string[]): string {
  const env = { ...process.env };
  for (const key of gitRepositoryEnvKeys) delete env[key];
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function scriptFilePath(): string {
  return join(cwd, '.takt', 'quality-gates', 'check.mjs');
}

function writeScript(passOnCall: number, scriptName = 'check'): string {
  const scriptPath = join(cwd, '.takt', 'quality-gates', `${scriptName}.mjs`);
  mkdirSync(join(scriptPath, '..'), { recursive: true });
  writeFileSync(scriptPath, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const countPath = '.takt/${scriptName}-count';
const count = (existsSync(countPath) ? Number(readFileSync(countPath, 'utf8')) : 0) + 1;
writeFileSync(countPath, String(count));
const inputPath = process.env.TAKT_MACHINE_CHECK_INPUT;
if (inputPath === undefined || !existsSync(inputPath)) process.exit(98);
console.log(\`check output \${count}\`);
if (count < ${passOnCall}) {
  console.error('not ready');
  process.exit(7);
}
`);
  return `node ./.takt/quality-gates/${scriptName}.mjs`;
}

function writeExternalScript(): string {
  const root = mkdtempSync(join(tmpdir(), 'takt-machine-check-outside-'));
  externalRoots.push(root);
  const scriptPath = join(root, 'outside.sh');
  writeFileSync(scriptPath, '#!/bin/sh\nprintf ran > outside-check-marker\n', { mode: 0o700 });
  return scriptPath;
}

function externalWindowsExecutable(kind: 'traversal' | 'absolute'): string {
  if (kind === 'absolute' || !isAbsolute(relative(cwd, process.execPath))) return process.execPath;
  const root = mkdtempSync(join(dirname(cwd), 'takt-machine-check-outside-'));
  externalRoots.push(root);
  const executable = join(root, 'node.exe');
  copyFileSync(process.execPath, executable);
  return executable;
}

function makeCheck(
  command: string,
  enforcement: MachineCheckEnforcement = 'required',
  maxAttempts = 2,
  applicability: ResolvedMachineCheck['definition']['applicability'] = {},
  onExhausted: MachineCheckOnExhausted = 'abort',
): ResolvedMachineCheck & { definition: Extract<ResolvedMachineCheck['definition'], { executor: object }> } {
  return {
    uses: 'project/existing-script',
    enforcement,
    maxAttempts,
    onExhausted,
    definition: {
      name: 'project/existing-script',
      source: 'project',
      sourcePath: join(cwd, '.takt', 'checks', 'project', 'existing-script.yaml'),
      executor: { type: 'command', command, timeoutMs: 5000 },
      applicability,
      defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 3, onExhausted: 'abort' },
    },
  };
}

function makeLaterCheck(): ResolvedMachineCheck {
  const check = makeCheck(writeScript(2, 'later-check'), 'required', 2);
  const uses = 'project/later-check';
  return {
    ...check,
    uses,
    definition: {
      ...check.definition,
      name: uses,
      sourcePath: join(cwd, '.takt', 'checks', 'project', 'later-check.yaml'),
    },
  };
}

function makeBuiltinCheck(): ResolvedMachineCheck {
  return new MachineCheckRegistry({ projectRoot: cwd, customCommandsAllowed: false }).resolve({
    uses: 'ai-antipattern/redundant-optional-call',
    enforcement: 'required',
    maxAttempts: 1,
  });
}

function makeRequiredAbortCheck(failure: 'error' | 'exhausted'): ResolvedMachineCheck {
  return failure === 'error'
    ? makeCheck('./.takt/quality-gates/check.sh', 'required', 3)
    : makeCheck(writeScript(99), 'required', 1);
}

function makeCall(name: string): WorkflowStep {
  return {
    name,
    kind: 'workflow_call',
    call: name,
    personaDisplayName: name,
    instruction: '',
    rules: [makeRule('COMPLETE', 'COMPLETE')],
  };
}

function makeCallableChild(name: string, step: WorkflowStep): WorkflowConfig {
  return {
    name,
    subworkflow: { callable: true },
    maxSteps: 5,
    initialStep: step.name,
    steps: [step],
  };
}

function makeConfig(check: ResolvedMachineCheck): WorkflowConfig {
  return {
    name: 'machine-check-engine-test',
    maxSteps: 10,
    initialStep: 'edit',
    steps: [makeStep('edit', {
      edit: true,
      machineChecks: [check],
      outputContracts: [{ name: 'edit.md', format: 'Changes and verification' }],
      rules: [makeRule('done', 'COMPLETE')],
    })],
  };
}

function createEngine(check: ResolvedMachineCheck, abortSignal?: AbortSignal): void {
  engine = new WorkflowEngine(makeConfig(check), cwd, 'Edit the source', {
    projectCwd: cwd,
    provider: 'mock',
    reportDirName: 'machine-checks',
    abortSignal,
  });
  engine.on('workflow:abort', (_state, reason) => {
    lastAbortReason = String(reason);
  });
}

function makeContinuationConfig(
  execution: 'direct' | 'parallel',
  check: ResolvedMachineCheck,
): WorkflowConfig {
  const checkedStep = makeStep('edit', {
    persona: 'edit',
    edit: true,
    machineChecks: [check],
    outputContracts: [{ name: 'edit.md', format: 'Changes and verification' }],
    rules: [makeRule('done', 'COMPLETE')],
  });
  if (execution === 'direct') {
    return {
      name: 'machine-check-continuation-direct',
      maxSteps: 10,
      initialStep: checkedStep.name,
      steps: [checkedStep],
    };
  }
  return {
    name: 'machine-check-continuation-parallel',
    maxSteps: 10,
    initialStep: 'work',
    steps: [makeStep('work', {
      parallel: [checkedStep],
      rules: [makeRule('done', 'COMPLETE')],
    })],
  };
}

function makeUserInputConfig(check: ResolvedMachineCheck): WorkflowConfig {
  const config = makeConfig(check);
  config.steps[0]!.requiresUserInput = true;
  config.steps[0]!.rules = [
    makeRule('needs_details', '', { requiresUserInput: true }),
    makeRule('done', 'COMPLETE'),
  ];
  return config;
}

interface MachineCheckSummary {
  attempts: Array<{
    step: string;
    check_id: string;
    entry_sequence: number;
    artifact_sequence: number;
    branch_ancestry?: unknown;
    source_fingerprint?: string;
    status: string;
    attempt: number;
    exhausted: boolean;
    continued_after_exhaustion: boolean;
    result: string;
    input: string;
    stdout: string;
    stderr: string;
  }>;
}

function readSummary(runName = 'machine-checks'): MachineCheckSummary {
  return JSON.parse(readFileSync(join(cwd, '.takt', 'runs', runName, 'machine-checks', 'summary.json'), 'utf8')) as MachineCheckSummary;
}

function readResult(resultPath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(cwd, resultPath), 'utf8')) as Record<string, unknown>;
}

function expectInterruptedAttemptWithoutEvidence(
  check: ResolvedMachineCheck,
  inputSaved: boolean,
): void {
  const runRoot = join(cwd, '.takt', 'runs', 'machine-checks');
  const stepsRoot = join(runRoot, 'machine-checks', 'steps');
  const allocations = readdirSync(stepsRoot, { recursive: true, withFileTypes: true }).filter((entry) => {
    if (!entry.isFile() || entry.name !== 'allocation.json') return false;
    const allocation = JSON.parse(readFileSync(join(entry.parentPath, entry.name), 'utf8')) as {
      step: string;
      check_id: string;
      artifact_sequence: number;
    };
    return allocation.step === 'edit' && allocation.check_id === check.uses && allocation.artifact_sequence === 1;
  });
  expect(allocations).toHaveLength(1);
  const attemptDirectory = allocations[0]!.parentPath;
  expect(existsSync(join(attemptDirectory, 'input.json'))).toBe(inputSaved);
  expect(existsSync(join(attemptDirectory, 'stdout.log'))).toBe(false);
  expect(existsSync(join(attemptDirectory, 'stderr.log'))).toBe(false);
  expect(existsSync(join(attemptDirectory, 'result.json'))).toBe(false);
  expect(existsSync(join(runRoot, 'machine-checks', 'summary.json'))).toBe(false);
}

function reviewView(
  step: WorkflowStep,
  entrySequence: number,
  evidence: readonly MachineCheckEvidence[],
) {
  return parseMachineCheckReviewResults(renderMachineCheckReviewResults({
    step,
    entrySequence,
    evidence,
    directiveCheckIds: [],
  })) as {
    current_results: Array<{ attempts: Array<{ entrySequence: number }> }>;
    previous_results: Array<{ entrySequence: number }>;
  };
}

function unquoteMachineCheckGuidance(prompt: string): string {
  return prompt.replace(/^> ?/gm, '');
}

function instructionReviewView(instruction: string) {
  const view = parseMachineCheckReviewResults(instruction) as {
    current_step: string;
    current_entry_sequence: number | null;
    current_results: Array<{
      check_id: string;
      status: string;
      attempts: Array<{ attempt: number; entrySequence: number; resultPath: string }>;
    }>;
    upstream_results?: Array<{
      check_id: string;
      status: string;
      attempts: MachineCheckEvidence[];
      latest_result: MachineCheckEvidence;
      verified_current_source?: true;
      verified_source_extensions?: readonly string[];
    }>;
    previous_results: MachineCheckEvidence[];
  };
  expect(view).toMatchObject({
    current_step: expect.any(String),
    current_results: expect.any(Array),
    previous_results: expect.any(Array),
  });
  if (view.current_entry_sequence !== null) expect(view.current_entry_sequence).toEqual(expect.any(Number));
  return view;
}

beforeEach(({ onTestFinished }) => {
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const key of gitRepositoryEnvKeys) vi.stubEnv(key, undefined);

  vi.resetAllMocks();
  applyDefaultMocks();
  lastAbortReason = undefined;
  cwd = createTestTmpDir();
  git('init', '-q', '-b', 'main', '.');
  writeFileSync(join(cwd, 'input.ts'), 'export const value = 1;\n');
  git('add', 'input.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  writeFileSync(join(cwd, 'input.ts'), 'export const value = 2;\n');
  vi.mocked(runAgent).mockImplementation(async (_persona, _task, options) => {
    if (options?.outputSchema !== undefined) {
      return makeResponse({
        persona: 'dynamic-facet-selector',
        structuredOutput: { selected_ids: ['selected'], rationale: 'Relevant to this review' },
      });
    }
    options?.onPromptResolved?.({ systemPrompt: '', userInstruction: 'Edit the source' });
    return makeResponse({ persona: 'edit', content: 'done' });
  });
});

afterEach(() => {
  if (engine !== undefined) cleanupWorkflowEngine(engine);
  engine = undefined;
  rmSync(cwd, { recursive: true, force: true });
  for (const root of externalRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function runAdvisoryCommand(
  command: string,
  commandCwd?: string,
  applicability: ResolvedMachineCheck['definition']['applicability'] = {},
) {
  const check = makeCheck(command, 'advisory', 2, applicability);
  createEngine(commandCwd === undefined ? check : {
    ...check,
    definition: {
      ...check.definition,
      executor: { type: 'command', command, cwd: commandCwd, timeoutMs: 5000 },
    },
  });
  mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });
  const state = await engine!.run();
  expect(state.status, lastAbortReason).toBe('completed');
  const evidence = vi.mocked(runReportPhase).mock.calls[0]?.[2].machineCheckEvidence;
  expect(evidence).toHaveLength(1);
  return evidence![0]!;
}

function createAbortObserver() {
  let notifyStarted!: () => void;
  let rejectStarted!: (error: unknown) => void;
  const started = new Promise<void>((resolve, reject) => {
    notifyStarted = resolve;
    rejectStarted = reject;
  });
  const onAbort = vi.fn();
  return {
    started,
    onAbort,
    waitForAbort(signal: AbortSignal | undefined): Promise<never> {
      try {
        if (signal === undefined) throw new Error('Expected an abort signal for the running sibling');
        signal.throwIfAborted();
      } catch (error) {
        rejectStarted(error);
        throw error;
      }
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          onAbort();
          reject(signal.reason);
        }, { once: true });
        notifyStarted();
      });
    },
  };
}

describe.skipIf(process.platform === 'win32')('Manager authentication in before-report machine checks', () => {
  const managerA = 'manager-' + 'a'.repeat(64);
  const managerB = 'manager-' + 'b'.repeat(64);

  function writeAssignments(accounts: Record<string, string>): void {
    const directory = join(cwd, '.takt', 'daemon-config');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'config.yaml'), JSON.stringify({ daemon: { manager_github_accounts: accounts } }));
  }

  beforeEach(() => {
    const bin = join(cwd, 'gh-bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), [
      '#!' + process.execPath,
      "const { existsSync, writeFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      "const { setTimeout: delay } = require('node:timers/promises');",
      'const args = process.argv.slice(2);',
      'async function main() {',
      "  if (args[0] === 'auth' && args[1] === 'token') {",
      '    if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) process.exit(90);',
      "    if (args.at(-1) === 'missing') { process.stderr.write('untrusted-fixture-diagnostic'); process.exit(1); }",
      "    if (args.at(-1) === 'account-oauth') { process.stdout.write('gho_' + 'A1b2C3d4'.repeat(5)); return; }",
      "    if (args.at(-1) === 'account-pat') { process.stdout.write('github_pat_' + 'E5f6G7h8'.repeat(10)); return; }",
      "    process.stdout.write('fixture-' + args.at(-1) + '-value'); return;",
      '  }',
      "  if (args[0] !== 'probe') process.exit(91);",
      '  if (!existsSync(process.env.TAKT_MACHINE_CHECK_INPUT)) process.exit(98);',
      '  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;',
      "  const account = token === undefined ? 'main'",
      "    : token === 'ambient-fixture-value' ? 'ambient' : token.replace(/^fixture-(account-[ab])-value$/, '$1');",
      "  if (!['account-a', 'account-b', 'ambient', 'main'].includes(account)) process.exit(92);",
      '  if (args[2] !== undefined) {',
      '    const barrier = args[2]; const role = args[3];',
      "    writeFileSync(join(barrier, role), 'entered');",
      "    const peer = join(barrier, role === 'a' ? 'b' : 'a');",
      '    const deadline = Date.now() + 4000;',
      '    while (!existsSync(peer)) {',
      "      if (Date.now() >= deadline) throw new Error('Peer did not enter the command');",
      '      await delay(10);',
      '    }',
      '  }',
      '  process.stdout.write(JSON.stringify({ account, bothStarted: args[2] !== undefined,',
      '    credentials: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(GH_TOKEN|GITHUB_TOKEN|GH_CONFIG_DIR|GIT_CONFIG_.*|GIT_TERMINAL_PROMPT)$/.test(key))),',
      '    gitConfigCount: Number(process.env.GIT_CONFIG_COUNT || 0),',
      '    unrelatedKey: process.env.OPENAI_API_KEY !== undefined }) + "\\n");',
      '  process.stdout.write("diagnostic " + (token || "ordinary-main-result") + "\\n");',
      '  process.stderr.write("detail " + (token || "ordinary-main-result"));',
      '  process.exitCode = Number(args[1]);',
      '}',
      'main().catch(() => process.exit(95));',
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', [bin, process.env.PATH].join(delimiter));
    vi.stubEnv('GH_CONFIG_DIR', join(cwd, 'parent-gh-config'));
    vi.stubEnv('GH_TOKEN', 'ambient-fixture-value');
    vi.stubEnv('GITHUB_TOKEN', 'other-ambient-fixture-value');
    vi.stubEnv('OPENAI_API_KEY', 'unrelated-fixture-value');
    writeAssignments({ [managerA]: 'account-a', [managerB]: 'account-b' });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });
  });

  async function runAuthenticationCheck(
    runName: string,
    exitCode: number,
    role?: 'a' | 'b',
  ) {
    const barrier = join(cwd, '.takt', 'gh-barrier');
    const command = ['gh', 'probe', String(exitCode),
      ...(role === undefined ? [] : [JSON.stringify(barrier), role])].join(' ');
    const instance = new WorkflowEngine(makeConfig(makeCheck(command, 'required', 1)), cwd, 'Check assigned authentication', {
      projectCwd: cwd, provider: 'mock', reportDirName: runName,
    });
    const state = await instance.run().finally(() => cleanupWorkflowEngine(instance));
    expect(state.status).toBe(exitCode === 0 ? 'completed' : 'aborted');
    const summary = readSummary(runName);
    expect(summary.attempts).toHaveLength(1);
    const attempt = summary.attempts[0]!;
    expect(attempt.status).toBe(exitCode === 0 ? 'PASS' : 'FAIL');
    const stdout = readFileSync(join(cwd, attempt.stdout), 'utf8');
    const stderr = readFileSync(join(cwd, attempt.stderr), 'utf8');
    const artifacts = [
      stdout, stderr, readFileSync(join(cwd, attempt.result), 'utf8'),
      readFileSync(join(cwd, '.takt', 'runs', runName, 'machine-checks', 'summary.json'), 'utf8'),
      JSON.stringify(state.lastOutput),
    ];
    for (const artifact of artifacts) {
      for (const secret of ['fixture-account-a-value', 'fixture-account-b-value']) {
        expect(artifact).not.toContain(secret);
      }
    }
    const observed = JSON.parse(stdout.split('\n')[0]!) as {
      account: string; bothStarted: boolean; gitConfigCount: number; unrelatedKey: boolean;
      credentials: Record<string, string>;
    };
    expect(observed.unrelatedKey).toBe(false);
    if (observed.account === 'main') expect(observed.credentials).toEqual({});
    return { observed, state, stdout, stderr };
  }

  it.each([0, 7])('uses assigned credentials and redacts saved output and workflow responses (exit %s)', async (exitCode) => {
    const parent = { ...process.env };
    const result = await withManagerGithubAccount(join(cwd, '.takt', 'daemon-config'), managerA,
      () => runAuthenticationCheck('assigned-auth', exitCode));
    expect(result.observed.account).toBe('account-a');
    expect(result.observed.gitConfigCount).toBeGreaterThan(0);
    expect(result.stdout).toContain('diagnostic [REDACTED]');
    expect(result.stderr).toBe('detail [REDACTED]');
    if (exitCode !== 0) {
      expect(result.state.lastOutput).toMatchObject({ machineCheckAbort: true });
      expect(result.state.lastOutput?.content).toContain('diagnostic [REDACTED]');
    }
    expect(process.env).toEqual(parent);
  });

  it('rereads changes and removal in the same Manager context for subsequent checks', async () => {
    const parent = { ...process.env };
    const accounts: string[] = [];
    await withManagerGithubAccount(join(cwd, '.takt', 'daemon-config'), managerA, async () => {
      accounts.push((await runAuthenticationCheck('initial-auth', 0)).observed.account);
      accounts.push((await runAuthenticationCheck('unchanged-auth', 0)).observed.account);
      writeAssignments({ [managerA]: 'account-b' });
      accounts.push((await runAuthenticationCheck('changed-auth', 0)).observed.account);
      writeAssignments({});
      accounts.push((await runAuthenticationCheck('removed-auth', 0)).observed.account);
    });
    expect(accounts).toEqual(['account-a', 'account-a', 'account-b', 'main']);
    expect(process.env).toEqual(parent);
  });

  it.each([
    ['stdout', 'account-oauth', 'gho_' + 'A1b2C3d4'.repeat(5)],
    ['stderr', 'account-pat', 'github_pat_' + 'E5f6G7h8'.repeat(10)],
  ] as const)('redacts assigned tokens cut at the capture limit from %s and saved evidence', async (stream, account, token) => {
    writeAssignments({ [managerA]: account });
    const script = join(cwd, 'capture-boundary.mjs');
    writeFileSync(script, [
      "const diagnostic = 'ordinary diagnostic\\n';",
      "const padding = ('x'.repeat(127) + '\\n').repeat(511);",
      'const prefix = diagnostic + padding;',
      `process.${stream}.write(prefix + 'x'.repeat(${MAX_COMMAND_OUTPUT_BYTES} - 16 - prefix.length) + process.env.GH_TOKEN);`,
    ].join('\n'));
    await withManagerGithubAccount(join(cwd, '.takt', 'daemon-config'), managerA, async () => {
      engine = new WorkflowEngine(makeConfig(makeCheck('node ./capture-boundary.mjs', 'required', 1)), cwd, 'Check bounded secret output', {
        projectCwd: cwd, provider: 'mock', reportDirName: 'capture-boundary',
      });
      const state = await engine.run();
      expect(state.status).toBe('aborted');
      const summary = readSummary('capture-boundary');
      const attempt = summary.attempts[0]!;
      expect(attempt.status).toBe('ERROR');
      expect(readResult(attempt.result).findings).toEqual([]);
      const output = readFileSync(join(cwd, attempt[stream]), 'utf8');
      expect(output).toContain('ordinary diagnostic\n');
      expect(output).toContain('[REDACTED]\n[OUTPUT TRUNCATED:');
      for (const artifact of [attempt.stdout, attempt.stderr, attempt.result,
        join('.takt', 'runs', 'capture-boundary', 'machine-checks', 'summary.json')]) {
        const content = readFileSync(join(cwd, artifact), 'utf8');
        expect(content).not.toContain(token);
        expect(content).not.toContain(token.slice(0, 16));
      }
      expect(JSON.stringify(summary)).not.toContain(token.slice(0, 16));
      expect(state.lastOutput).toMatchObject({ machineCheckAbort: true });
      expect(JSON.stringify(state.lastOutput)).not.toContain(token.slice(0, 16));
    });
  });

  it.each([true, false])('keeps main authentication inputs when unassigned (parent tokens: %s)', async (parentTokens) => {
    writeAssignments({});
    if (!parentTokens) {
      vi.stubEnv('GH_TOKEN', undefined);
      vi.stubEnv('GITHUB_TOKEN', undefined);
    }
    const parent = { ...process.env };
    await withManagerGithubAccount(join(cwd, '.takt', 'daemon-config'), managerA, async () => {
      const result = await runAuthenticationCheck('unassigned-auth', 0);
      expect(result.observed.account).toBe('main');
      expect(result.observed.credentials).toEqual({});
    });
    expect(process.env).toEqual(parent);
  });

  it('redacts assigned tokens from execution errors, saved reasons and workflow responses', async () => {
    const runner = vi.spyOn(boundedCommand, 'runBoundedCommand').mockResolvedValueOnce({
      exitCode: null, stdout: 'diagnostic fixture-account-a-value', stderr: 'ordinary detail',
      timedOut: false, aborted: false, outputLimitExceeded: false,
      error: new Error('execution fixture-account-a-value'),
    });
    onTestFinished(() => runner.mockRestore());
    await withManagerGithubAccount(join(cwd, '.takt', 'daemon-config'), managerA, async () => {
      const instance = new WorkflowEngine(makeConfig(makeCheck('gh probe 0', 'required', 1)), cwd, 'Check assigned error', {
        projectCwd: cwd, provider: 'mock', reportDirName: 'assigned-error',
      });
      const state = await instance.run().finally(() => cleanupWorkflowEngine(instance));
      expect(state.status).toBe('aborted');
      const attempt = readSummary('assigned-error').attempts[0]!;
      expect(attempt.status).toBe('ERROR');
      const result = readResult(attempt.result);
      expect(result.error).toEqual({ message: 'execution [REDACTED]' });
      expect(state.lastOutput?.content).toContain('execution [REDACTED]');
      const artifacts = [attempt.stdout, attempt.stderr, attempt.result,
        join('.takt', 'runs', 'assigned-error', 'machine-checks', 'summary.json')];
      for (const path of artifacts) expect(readFileSync(join(cwd, path), 'utf8')).not.toContain('fixture-account-a-value');
      expect(JSON.stringify(state.lastOutput)).not.toContain('fixture-account-a-value');
      expect(readFileSync(join(cwd, attempt.stderr), 'utf8')).toBe('ordinary detail');
    });
  });

  it.each(['account-b', 'account-a'])('isolates overlapping checks when Manager B uses %s', async (accountB) => {
    writeAssignments({ [managerA]: 'account-a', [managerB]: accountB });
    mkdirSync(join(cwd, '.takt', 'gh-barrier'));
    const parent = { ...process.env };
    const [a, b] = await Promise.all([
      withManagerGithubAccount(join(cwd, '.takt', 'daemon-config'), managerA,
        () => runAuthenticationCheck('concurrent-a', 0, 'a')),
      withManagerGithubAccount(join(cwd, '.takt', 'daemon-config'), managerB,
        () => runAuthenticationCheck('concurrent-b', 0, 'b')),
    ]);
    expect([a.observed.account, b.observed.account]).toEqual(['account-a', accountB]);
    expect(a.observed.bothStarted).toBe(true);
    expect(b.observed.bothStarted).toBe(true);
    expect(process.env).toEqual(parent);
  });

  it('never starts a check when the assigned account cannot be retrieved', async () => {
    writeAssignments({ [managerA]: 'missing' });
    const action = vi.fn(() => runAuthenticationCheck('missing-auth', 0));
    const error = await withManagerGithubAccount(join(cwd, '.takt', 'daemon-config'), managerA, action)
      .catch((value: unknown) => value);
    expect(action).not.toHaveBeenCalled();
    expect(String(error)).toContain('missing');
    expect(String(error)).toContain('gh auth login');
    expect(String(error)).not.toContain('untrusted-fixture-diagnostic');
    expect(existsSync(join(cwd, '.takt', 'runs', 'missing-auth'))).toBe(false);
  });
});

describe('WorkflowEngine machine checks', () => {
  it.each(['missing', 'already aborted'] as const)('rejects the abort observer startup when the signal is %s', async (state) => {
    const observer = createAbortObserver();
    const signal = state === 'missing' ? undefined : AbortSignal.abort(new Error('cancelled'));
    const waitFailure = await Promise.resolve().then(() => observer.waitForAbort(signal)).catch((error: unknown) => error);

    expect(waitFailure).toBeInstanceOf(Error);
    const pending = Symbol('startup still pending');
    const startFailure = await Promise.race([observer.started, Promise.resolve(pending)]).catch((error: unknown) => error);
    expect(startFailure).toBe(waitFailure);
  });

  it('passes a machine check and reaches Phase 2 with caller-provided partial shared runtime', async () => {
    const check = makeCheck(writeScript(1), 'required', 1);
    engine = new WorkflowEngine(makeConfig(check), cwd, 'Edit with a shared runtime', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      sharedRuntime: { startedAtMs: 0 },
    });
    engine.on('workflow:abort', (_state, reason) => {
      lastAbortReason = String(reason);
    });
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(runReportPhase).toHaveBeenCalledOnce();
    const phase2 = vi.mocked(runReportPhase).mock.calls[0]?.[2];
    expect(phase2?.machineCheckEvidence).toEqual([
      expect.objectContaining({ status: 'PASS', attempt: 1, entrySequence: 1 }),
    ]);
    expect(readSummary().attempts).toEqual([
      expect.objectContaining({ status: 'PASS', attempt: 1, entry_sequence: 1, artifact_sequence: 1 }),
    ]);
  });

  it('aborts after the initial failure when max_attempts is 1', async () => {
    const command = writeScript(2);
    createEngine(makeCheck(command, 'required', 1));

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(state.lastOutput).toMatchObject({
      status: 'error', machineCheckAbort: true, error: lastAbortReason,
    });
    expect(state.stepOutputs.get('edit')).toEqual(state.lastOutput);
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('1');
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
    expect(runReportPhase).not.toHaveBeenCalled();
    expect(mockRuleEvaluation).not.toHaveBeenCalled();
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(1);
    expect(summary.attempts[0]).toMatchObject({
      check_id: 'project/existing-script', attempt: 1, status: 'FAIL', exhausted: true,
    });
    const result = readResult(summary.attempts[0]!.result);
    expect(result).toMatchObject({
      check_id: 'project/existing-script',
      status: 'FAIL',
      enforcement: 'required',
      on_exhausted: 'abort',
      attempt: 1,
      max_attempts: 1,
      exhausted: true,
      continued_after_exhaustion: false,
      exit_code: 7,
      executor: { type: 'command', command },
      artifacts: { input: 'input.json', stdout: 'stdout.log', stderr: 'stderr.log' },
    });
    expect(result).toHaveProperty('started_at');
    expect(result).toHaveProperty('completed_at');
    expect(result).toHaveProperty('cwd');
    expect(readFileSync(join(cwd, summary.attempts[0]!.stdout), 'utf8')).toContain('check output 1');
    expect(readFileSync(join(cwd, summary.attempts[0]!.stderr), 'utf8')).toContain('not ready');
    if (process.platform !== 'win32') {
      expect(statSync(join(cwd, summary.attempts[0]!.result)).mode & 0o777).toBe(0o600);
    }
    expect(lastAbortReason).toContain(summary.attempts[0]!.result);
    expect(lastAbortReason).toContain(summary.attempts[0]!.stdout);
    expect(lastAbortReason).toContain(summary.attempts[0]!.stderr);
  });

  it('resumes an interrupted partial attempt in a new directory without synthesizing its result', async () => {
    const check = makeCheck(writeScript(1), 'required', 1);
    const runRoot = join(cwd, '.takt', 'runs', 'machine-checks');
    reserveMachineCheckAttempt({
      runRoot,
      projectRoot: cwd,
      stepName: 'edit',
      uses: check.uses,
      artifactSequence: 1,
      entrySequence: 1,
    });
    const partial = writeMachineCheckInput({
      runRoot,
      projectRoot: cwd,
      stepName: 'edit',
      uses: check.uses,
      artifactSequence: 1,
      entrySequence: 1,
      repositoryRoot: cwd,
      changedFiles: ['input.ts'],
    });
    const originalInput = readFileSync(join(cwd, partial.inputPath), 'utf8');
    createEngine(check);
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(1);
    expect(summary.attempts[0]).toMatchObject({
      status: 'PASS', attempt: 1, artifact_sequence: 2, entry_sequence: 2,
    });
    expect(readFileSync(join(cwd, partial.inputPath), 'utf8')).toBe(originalInput);
    expect(existsSync(join(cwd, partial.inputPath, '..', 'result.json'))).toBe(false);
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('1');
  });

  it.each(['{"incomplete"', '{}'])('resumes after invalid allocation %s by allocating a new attempt directory', async (invalidAllocation) => {
    const check = makeCheck(writeScript(1), 'required', 1);
    const runRoot = join(cwd, '.takt', 'runs', 'machine-checks');
    const reservation = reserveMachineCheckAttempt({
      runRoot,
      projectRoot: cwd,
      stepName: 'edit',
      uses: check.uses,
      artifactSequence: 1,
      entrySequence: 1,
    });
    const allocationPath = join(cwd, reservation.inputPath, '..', 'allocation.json');
    writeFileSync(allocationPath, invalidAllocation);
    createEngine(check);
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(readSummary().attempts).toEqual([
      expect.objectContaining({ status: 'PASS', artifact_sequence: 2, entry_sequence: 1 }),
    ]);
    expect(readFileSync(allocationPath, 'utf8')).toBe(invalidAllocation);
  });

  it('restores a valid allocation after an allocation with an invalid schema', async () => {
    const check = makeCheck(writeScript(1), 'required', 1);
    const reservation = {
      runRoot: join(cwd, '.takt', 'runs', 'machine-checks'),
      projectRoot: cwd,
      stepName: 'edit',
      uses: check.uses,
    };
    const first = reserveMachineCheckAttempt({ ...reservation, artifactSequence: 1, entrySequence: 1 });
    const allocationPath = join(dirname(first.absoluteInputPath), 'allocation.json');
    writeFileSync(allocationPath, '{}');
    reserveMachineCheckAttempt({ ...reservation, artifactSequence: 2, entrySequence: 7 });
    createEngine(check);
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(readSummary().attempts).toEqual([
      expect.objectContaining({ status: 'PASS', attempt: 1, artifact_sequence: 3, entry_sequence: 8 }),
    ]);
    expect(readFileSync(allocationPath, 'utf8')).toBe('{}');
  });

  it.each(['unresolved', 'PR diff'] as const)('checks a detached HEAD after an allocation collision with %s scope', async (scope) => {
    git('checkout', '-q', '--detach');
    writeFileSync(join(cwd, 'committed.ts'), 'export const committed = true;\n');
    git('add', 'committed.ts');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'task change');

    const check = makeCheck(writeScript(1), 'required', 1);
    const reservation = reserveMachineCheckAttempt({
      runRoot: join(cwd, '.takt', 'runs', 'machine-checks'),
      projectRoot: cwd,
      stepName: 'edit',
      uses: check.uses,
      artifactSequence: 1,
      entrySequence: 1,
    });
    writeFileSync(join(cwd, reservation.inputPath, '..', 'allocation.json'), '{"incomplete"');
    engine = new WorkflowEngine(makeConfig(check), cwd, 'Edit the source', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      ...(scope === 'PR diff' ? {
        prContext: {
          source: 'pr_review', prNumber: 42, baseBranch: 'main', headBranch: 'feature',
          baseBranchSource: 'pull_request',
        },
      } : {}),
    });
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    const [attempt] = readSummary().attempts;
    expect(attempt).toMatchObject({ artifact_sequence: 2, attempt: 1 });
    if (scope === 'unresolved') {
      expect(state.status).toBe('aborted');
      expect(readResult(attempt!.result)).toMatchObject({
        status: 'ERROR', error: { message: expect.stringContaining('HEAD is detached') },
      });
      expect(existsSync(join(cwd, '.takt', 'check-count'))).toBe(false);
    } else {
      expect(state.status).toBe('completed');
      expect(attempt).toMatchObject({ status: 'PASS' });
      expect(readResult(attempt!.input)).toMatchObject({
        changed_files: expect.arrayContaining(['committed.ts', 'input.ts']),
      });
    }
  });

  it('rejects a missing PR diff even when the local branch base is known', async () => {
    git('checkout', '-q', '-b', 'feature');
    writeFileSync(join(cwd, 'committed.ts'), 'export const committed = true;\n');
    git('add', 'committed.ts');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'task change');
    expect(reviewScope.resolveReviewScopeBaseRange(cwd)).toMatchObject({ kind: 'branch_base' });
    const check = makeCheck(writeScript(1), 'required', 1);
    engine = new WorkflowEngine(makeConfig(check), cwd, 'Edit the source', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      prContext: {
        source: 'pr_review', prNumber: 42, baseBranch: 'main', headBranch: 'feature',
        baseBranchSource: 'pull_request', baseDiffRef: 'refs/takt/pr-base/another-checkout',
      },
    });
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    const attempts = readSummary().attempts;
    expect(attempts).toEqual([expect.objectContaining({ status: 'ERROR', attempt: 1 })]);
    expect(readResult(attempts[0]!.result)).toMatchObject({
      error: { message: expect.stringMatching(/diff range for PR #42/) },
    });
    expect(existsSync(join(cwd, '.takt', 'check-count'))).toBe(false);
    expect(runReportPhase).not.toHaveBeenCalled();
  });

  it('retries the same editing step and reports evidence after an intermediate success', async () => {
    createEngine(makeCheck(writeScript(2), 'required', 3));
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('2');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    const evidence = vi.mocked(runReportPhase).mock.calls[0]?.[2].machineCheckEvidence;
    expect(evidence).toEqual([
      expect.objectContaining({ uses: 'project/existing-script', status: 'FAIL', attempt: 1, exitCode: 7 }),
      expect.objectContaining({ uses: 'project/existing-script', status: 'PASS', attempt: 2, exitCode: 0 }),
    ]);
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(2);
    expect(readFileSync(join(cwd, summary.attempts[1]!.stdout), 'utf8')).toContain('check output 2');
    const retryInstruction = vi.mocked(runAgent).mock.calls[1]?.[1];
    expect(retryInstruction).toContain(summary.attempts[0]!.result);
    expect(retryInstruction).toContain(summary.attempts[0]!.stdout);
    expect(retryInstruction).toContain(summary.attempts[0]!.stderr);
    expect(retryInstruction).toContain('not ready');
  });

  it('retries a passing check after a later check fails without counting PASS attempts toward max_attempts', async () => {
    const first = makeCheck(writeScript(1), 'required', 1);
    const later = makeLaterCheck();
    const config = makeConfig(first);
    config.steps[0]!.machineChecks = [first, later];
    engine = new WorkflowEngine(config, cwd, 'Edit until both checks pass', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(abort).not.toHaveBeenCalled();
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    const summary = readSummary();
    expect(summary.attempts.map((attempt) => ({
      checkId: attempt.check_id,
      status: attempt.status,
      attempt: attempt.attempt,
      entrySequence: attempt.entry_sequence,
      artifactSequence: attempt.artifact_sequence,
      exhausted: attempt.exhausted,
    }))).toEqual([
      { checkId: first.uses, status: 'PASS', attempt: 1, entrySequence: 1, artifactSequence: 1, exhausted: false },
      { checkId: later.uses, status: 'FAIL', attempt: 1, entrySequence: 1, artifactSequence: 1, exhausted: false },
      { checkId: first.uses, status: 'PASS', attempt: 2, entrySequence: 1, artifactSequence: 2, exhausted: false },
      { checkId: later.uses, status: 'PASS', attempt: 2, entrySequence: 1, artifactSequence: 2, exhausted: false },
    ]);
    expect(readResult(summary.attempts[2]!.result)).toMatchObject({
      check_id: first.uses,
      status: 'PASS',
      attempt: 2,
      max_attempts: 1,
      entry_sequence: 1,
      exhausted: false,
    });
    const finalReport = vi.mocked(runReportPhase).mock.calls[0]?.[2];
    expect(finalReport?.machineCheckEntrySequence).toBe(1);
    expect(finalReport?.machineCheckEvidence?.map((evidence) => ({
      checkId: evidence.uses,
      status: evidence.status,
      attempt: evidence.attempt,
      entrySequence: evidence.entrySequence,
      resultPath: evidence.resultPath,
    }))).toEqual(summary.attempts.map((attempt) => ({
      checkId: attempt.check_id,
      status: attempt.status,
      attempt: attempt.attempt,
      entrySequence: attempt.entry_sequence,
      resultPath: attempt.result,
    })));
  });

  it('retries the first FAIL after a PASS and exhausts on the second FAIL in the same entry', async () => {
    const first = makeCheck(writeScript(1), 'required', 2);
    const later = makeLaterCheck();
    writeFileSync(scriptFilePath(), `
import { existsSync } from 'node:fs';
process.exit(existsSync('.takt/later-check-count') ? 7 : 0);
`);
    const config = makeConfig(first);
    config.steps[0]!.machineChecks = [first, later];
    engine = new WorkflowEngine(config, cwd, 'Retry failed checks in the same entry', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
    expect(runReportPhase).not.toHaveBeenCalled();
    expect(readSummary().attempts).toEqual([
      expect.objectContaining({ check_id: first.uses, status: 'PASS', attempt: 1, entry_sequence: 1, exhausted: false }),
      expect.objectContaining({ check_id: later.uses, status: 'FAIL', attempt: 1, entry_sequence: 1, exhausted: false }),
      expect.objectContaining({ check_id: first.uses, status: 'FAIL', attempt: 2, entry_sequence: 1, exhausted: false }),
      expect.objectContaining({ check_id: first.uses, status: 'FAIL', attempt: 3, entry_sequence: 1, exhausted: true }),
    ]);
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'machine_check',
      machineCheckEvidence: { uses: first.uses, status: 'FAIL', attempt: 3, maxAttempts: 2, exhausted: true },
    });
  });

  it('retains the retry entry when the iteration limit is extended', async () => {
    const check = makeCheck(writeScript(99), 'required', 2);
    const config = makeConfig(check);
    config.maxSteps = 1;
    const onIterationLimit = vi.fn().mockResolvedValueOnce(1);
    engine = new WorkflowEngine(config, cwd, 'Edit within an extended budget', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      onIterationLimit,
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(onIterationLimit).toHaveBeenCalledOnce();
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    const summary = readSummary();
    expect(summary.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);
    expect(new Set(summary.attempts.map((attempt) => attempt.entry_sequence)).size).toBe(1);
  });

  it('starts a new attempt series when a reviewer sends the workflow back to the editing step', async () => {
    const command = writeScript(1);
    writeFileSync(scriptFilePath(), `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const countPath = '.takt/check-count';
const count = (existsSync(countPath) ? Number(readFileSync(countPath, 'utf8')) : 0) + 1;
writeFileSync(countPath, String(count));
process.exit(count % 2 === 1 ? 7 : 0);
`);
    const check = makeCheck(command, 'required', 2);
    const config = makeConfig(check);
    config.steps[0]!.rules = [makeRule('done', 'review')];
    config.steps.push(makeStep('review', {
      rules: [makeRule('done', 'COMPLETE'), makeRule('needs_fix', 'edit')],
    }));
    config.maxSteps = 10;
    engine = new WorkflowEngine(config, cwd, 'Edit and review', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks-reentry',
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });
    mockRuleEvaluation.mockReturnValueOnce({ index: 1, method: 'auto_select' });
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('4');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(6);
    const summary = readSummary('machine-checks-reentry');
    expect(summary.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2, 1, 2]);
    expect(summary.attempts.map((attempt) => attempt.entry_sequence)).toEqual([1, 1, 3, 3]);
    expect(new Set(summary.attempts.map((attempt) => attempt.result)).size).toBe(4);
    expect(summary.attempts.map((attempt) => attempt.result)).toEqual([
      expect.stringMatching(/[\\/]attempts[\\/]001[\\/]/),
      expect.stringMatching(/[\\/]attempts[\\/]002[\\/]/),
      expect.stringMatching(/[\\/]attempts[\\/]003[\\/]/),
      expect.stringMatching(/[\\/]attempts[\\/]004[\\/]/),
    ]);
    const secondEntryReport = vi.mocked(runReportPhase).mock.calls[1]?.[2];
    expect(secondEntryReport?.machineCheckEntrySequence).toBe(3);
    const view = reviewView(config.steps[0]!, 3, secondEntryReport!.machineCheckEvidence!);
    expect(view.current_results[0]?.attempts.map((attempt) => attempt.entrySequence)).toEqual([3, 3]);
    expect(view.previous_results.map((attempt) => attempt.entrySequence)).toEqual([1, 1]);
  });

  it('aborts exactly at the configured attempt limit without consulting rules or a reviewer', async () => {
    createEngine(makeCheck(writeScript(99), 'required', 2));
    const abort = vi.fn();
    engine!.on('workflow:abort', abort);

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('2');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    expect(runReportPhase).not.toHaveBeenCalled();
    expect(mockRuleEvaluation).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledOnce();
    expect(String(abort.mock.calls[0]?.[1])).toContain('project/existing-script');
    expect(String(abort.mock.calls[0]?.[1])).toContain('2 attempts');
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'machine_check',
      step: 'edit',
      machineCheckEvidence: {
        uses: 'project/existing-script',
        status: 'FAIL',
        attempt: 2,
        resultPath: expect.any(String),
      },
    });
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(2);
    expect(String(abort.mock.calls[0]?.[1])).toContain(summary.attempts[1]!.result);
  });

  it.each([
    { execution: 'direct', api: 'full' },
    { execution: 'direct', api: 'single' },
    { execution: 'parallel', api: 'full' },
    { execution: 'parallel', api: 'single' },
  ] as const)('keeps the required attempt series through Phase 1 rate-limit fallback in $execution $api execution', async ({ execution, api }) => {
    const checkedStep = makeStep('edit', {
      edit: true,
      machineChecks: [makeCheck(writeScript(99), 'required', 2)],
      outputContracts: [{ name: 'edit.md', format: 'Changes and verification' }],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const config: WorkflowConfig = execution === 'direct'
      ? {
          name: 'machine-check-rate-limit-direct',
          maxSteps: 10,
          initialStep: checkedStep.name,
          steps: [checkedStep],
        }
      : {
          name: 'machine-check-rate-limit-parallel',
          maxSteps: 10,
          initialStep: 'work',
          steps: [makeStep('work', {
            parallel: [checkedStep],
            rules: [makeRule('done', 'COMPLETE')],
          })],
        };
    engine = new WorkflowEngine(config, cwd, 'Edit through provider fallback', {
      projectCwd: cwd,
      provider: 'codex',
      model: 'primary-model',
      reportDirName: 'machine-checks',
      rateLimitFallback: { switchChain: [{ provider: 'opencode', model: 'fallback-model' }] },
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    const providerCalls: Array<Pick<StepProviderInfo, 'provider' | 'model'>> = [];
    const instructions: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (_persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
      providerCalls.push({ provider: options.resolvedProvider, model: options.resolvedModel });
      instructions.push(instruction);
      if (providerCalls.length === 2) {
        return makeResponse({
          persona: 'edit',
          status: 'rate_limited',
          content: '',
          error: 'Rate limit',
          errorKind: 'rate_limit',
        });
      }
      return makeResponse({ persona: 'edit', content: 'done' });
    });

    if (api === 'full') {
      const state = await engine.run();
      expect(state.status, lastAbortReason).toBe('aborted');
    } else {
      const initial = await engine.runSingleIteration();
      const rateLimited = await engine.runSingleIteration();
      const exhausted = await engine.runSingleIteration();
      expect(initial.isComplete).toBe(false);
      expect(rateLimited.isComplete).toBe(false);
      expect(exhausted.isComplete).toBe(true);
      expect(exhausted.abort?.kind).toBe('machine_check');
      expect(engine.getState().status).toBe('aborted');
    }

    expect(providerCalls).toEqual([
      { provider: 'codex', model: 'primary-model' },
      { provider: 'codex', model: 'primary-model' },
      { provider: 'opencode', model: 'fallback-model' },
    ]);
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('2');
    expect(runReportPhase).not.toHaveBeenCalled();
    expect(mockRuleEvaluation).not.toHaveBeenCalled();
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(2);
    expect(summary.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);
    expect(new Set(summary.attempts.map((attempt) => attempt.entry_sequence)).size).toBe(1);
    expect(summary.attempts[1]).toMatchObject({
      check_id: 'project/existing-script', status: 'FAIL', exhausted: true,
    });
    expect(readResult(summary.attempts[1]!.result)).toMatchObject({
      check_id: 'project/existing-script',
      status: 'FAIL',
      attempt: 2,
      max_attempts: 2,
      exhausted: true,
      continued_after_exhaustion: false,
      entry_sequence: summary.attempts[0]!.entry_sequence,
    });
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'machine_check',
      step: 'edit',
      machineCheckEvidence: {
        uses: 'project/existing-script',
        status: 'FAIL',
        attempt: 2,
        resultPath: summary.attempts[1]!.result,
      },
    });
    const fallbackView = instructionReviewView(instructions[2]!);
    expect(fallbackView.current_entry_sequence).toBe(summary.attempts[0]!.entry_sequence);
    expect(fallbackView.current_results).toEqual([
      expect.objectContaining({
        check_id: 'project/existing-script',
        status: 'FAIL',
        attempts: [expect.objectContaining({
          attempt: 1,
          entrySequence: summary.attempts[0]!.entry_sequence,
          resultPath: summary.attempts[0]!.result,
        })],
      }),
    ]);
    expect(fallbackView.previous_results).toEqual([]);
  });

  it.each(['full', 'single'] as const)('keeps the required attempt series when a parallel sibling rate-limits in %s execution', async (api) => {
    const checkedStep = makeStep('edit', {
      persona: 'edit',
      edit: true,
      machineChecks: [makeCheck(writeScript(99), 'required', 2)],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const sibling = makeStep('sibling', {
      persona: 'sibling',
      rules: [makeRule('done', 'COMPLETE')],
    });
    const config: WorkflowConfig = {
      name: 'machine-check-sibling-rate-limit',
      maxSteps: 10,
      initialStep: 'work',
      steps: [makeStep('work', {
        parallel: [checkedStep, sibling],
        rules: [makeRule('done', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, cwd, 'Edit through sibling provider fallback', {
      projectCwd: cwd,
      provider: 'codex',
      model: 'primary-model',
      reportDirName: 'machine-checks',
      rateLimitFallback: { switchChain: [{ provider: 'opencode', model: 'fallback-model' }] },
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    const providersByStep = new Map<string | undefined, Array<Pick<StepProviderInfo, 'provider' | 'model'>>>();
    const editInstructions: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
      const providers = providersByStep.get(persona) ?? [];
      providers.push({ provider: options.resolvedProvider, model: options.resolvedModel });
      providersByStep.set(persona, providers);
      if (persona === 'edit') editInstructions.push(instruction);
      if (persona === 'sibling' && options.resolvedProvider === 'codex') {
        return makeResponse({
          persona: 'sibling',
          status: 'rate_limited',
          content: '',
          error: 'Rate limit',
          errorKind: 'rate_limit',
        });
      }
      return makeResponse({ persona, content: 'done' });
    });

    if (api === 'full') {
      const state = await engine.run();
      expect(state.status, lastAbortReason).toBe('aborted');
    } else {
      const rateLimited = await engine.runSingleIteration();
      expect(rateLimited.isComplete).toBe(false);
      expect(rateLimited.response.status).toBe('rate_limited');
      expect(rateLimited.response.parallelBeforeReportGateFailures).toEqual([
        expect.objectContaining({
          persona: 'edit',
          machineCheckEvidence: expect.objectContaining({ status: 'FAIL', attempt: 1 }),
        }),
      ]);
      const exhausted = await engine.runSingleIteration();
      expect(exhausted.isComplete).toBe(true);
      expect(exhausted.abort?.kind).toBe('machine_check');
      expect(engine.getState().status).toBe('aborted');
    }

    expect(providersByStep).toEqual(new Map([
      ['edit', [
        { provider: 'codex', model: 'primary-model' },
        { provider: 'codex', model: 'primary-model' },
      ]],
      ['sibling', [
        { provider: 'codex', model: 'primary-model' },
        { provider: 'opencode', model: 'fallback-model' },
      ]],
    ]));
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('2');
    expect(runReportPhase).not.toHaveBeenCalled();
    expect(mockRuleEvaluation.mock.calls.map(([ruleStep]) => ruleStep.name)).toEqual(['sibling']);
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(2);
    expect(summary.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);
    expect(new Set(summary.attempts.map((attempt) => attempt.entry_sequence)).size).toBe(1);
    expect(readResult(summary.attempts[1]!.result)).toMatchObject({
      status: 'FAIL',
      attempt: 2,
      max_attempts: 2,
      exhausted: true,
      entry_sequence: summary.attempts[0]!.entry_sequence,
    });
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'machine_check',
      step: 'edit',
      machineCheckEvidence: {
        uses: 'project/existing-script',
        status: 'FAIL',
        attempt: 2,
        resultPath: summary.attempts[1]!.result,
      },
    });
    const fallbackView = instructionReviewView(editInstructions[1]!);
    expect(fallbackView.current_entry_sequence).toBe(summary.attempts[0]!.entry_sequence);
    expect(fallbackView.current_results).toEqual([
      expect.objectContaining({
        check_id: 'project/existing-script',
        status: 'FAIL',
        attempts: [expect.objectContaining({
          attempt: 1,
          entrySequence: summary.attempts[0]!.entry_sequence,
          resultPath: summary.attempts[0]!.result,
        })],
      }),
    ]);
    expect(fallbackView.previous_results).toEqual([]);
  });

  it('keeps the required attempt series when a blocked parallel sibling continues with user input', async () => {
    const checkedStep = makeStep('edit', {
      persona: 'edit',
      edit: true,
      machineChecks: [makeCheck(writeScript(99), 'required', 2)],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const sibling = makeStep('sibling', {
      persona: 'sibling',
      rules: [makeRule('done', 'COMPLETE')],
    });
    const config: WorkflowConfig = {
      name: 'machine-check-sibling-blocked',
      maxSteps: 10,
      initialStep: 'work',
      steps: [makeStep('work', {
        parallel: [checkedStep, sibling],
        rules: [makeRule('done', 'COMPLETE')],
      })],
    };
    const onUserInput = vi.fn().mockResolvedValue('Continue with the implementation');
    engine = new WorkflowEngine(config, cwd, 'Edit through sibling user input', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      onUserInput,
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    let siblingCalls = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, _instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: 'Run parallel work' });
      siblingCalls += persona === 'sibling' ? 1 : 0;
      if (persona === 'sibling' && siblingCalls === 1) {
        return makeResponse({ persona, status: 'blocked', content: '質問: Continue?' });
      }
      return makeResponse({ persona, content: 'done' });
    });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(lastAbortReason).toContain('2 attempts');
    expect(onUserInput).toHaveBeenCalledOnce();
    expect(vi.mocked(runAgent).mock.calls.map(([persona]) => persona).filter((persona) => persona === 'edit')).toHaveLength(2);
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('2');
    const summary = readSummary();
    expect(summary.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);
    expect(new Set(summary.attempts.map((attempt) => attempt.entry_sequence)).size).toBe(1);
    expect(summary.attempts[1]).toMatchObject({ status: 'FAIL', exhausted: true });
  });

  it('continues to Phase 2 with unresolved FAIL evidence after exhausting attempts', async () => {
    createEngine(makeCheck(writeScript(99), 'required', 2, {}, 'continue'));
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('2');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    expect(runReportPhase).toHaveBeenCalledOnce();
    expect(mockRuleEvaluation).toHaveBeenCalledOnce();
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(2);
    expect(summary.attempts[1]).toMatchObject({
      status: 'FAIL', exhausted: true, continued_after_exhaustion: true,
    });
    expect(readResult(summary.attempts[1]!.result)).toMatchObject({
      status: 'FAIL', on_exhausted: 'continue', exhausted: true, continued_after_exhaustion: true,
    });
    expect(vi.mocked(runReportPhase).mock.calls[0]?.[2].machineCheckEvidence).toEqual([
      expect.objectContaining({ status: 'FAIL', exhausted: false, continuedAfterExhaustion: false }),
      expect.objectContaining({ status: 'FAIL', exhausted: true, continuedAfterExhaustion: true }),
    ]);
  });

  it.each([
    { execution: 'direct', api: 'full' },
    { execution: 'direct', api: 'single' },
    { execution: 'parallel', api: 'full' },
    { execution: 'parallel', api: 'single' },
  ] as const)('preserves exhausted-continue evidence through Phase 2 rate-limit fallback in $execution $api execution', async ({ execution, api }) => {
    const check = makeCheck(writeScript(99), 'required', 1, {}, 'continue');
    engine = new WorkflowEngine(makeContinuationConfig(execution, check), cwd, 'Continue after an exhausted check', {
      projectCwd: cwd,
      provider: 'codex',
      model: 'primary-model',
      reportDirName: 'machine-checks',
      rateLimitFallback: { switchChain: [{ provider: 'opencode', model: 'fallback-model' }] },
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    const reportProviders: Array<Pick<StepProviderInfo, 'provider' | 'model'>> = [];
    vi.mocked(runReportPhase).mockImplementation(async (step, _iteration, context) => {
      const providerInfo = context.resolveStepProviderModel(step);
      const { provider, model } = providerInfo;
      reportProviders.push({ provider, model });
      if (reportProviders.length > 1) return undefined;
      return {
        rateLimited: true,
        response: makeResponse({
          persona: 'edit',
          status: 'rate_limited',
          content: '',
          error: 'Rate limit',
          errorKind: 'rate_limit',
        }),
        providerInfo,
      };
    });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    if (api === 'full') {
      const state = await engine.run();
      expect(state.status, lastAbortReason).toBe('completed');
    } else {
      const rateLimited = await engine.runSingleIteration();
      expect(rateLimited.isComplete).toBe(false);
      expect(rateLimited.response.status).toBe('rate_limited');
      const completed = await engine.runSingleIteration();
      expect(completed.isComplete).toBe(true);
      expect(completed.abort).toBeUndefined();
      expect(engine.getState().status).toBe('completed');
    }

    expect(reportProviders).toEqual([
      { provider: 'codex', model: 'primary-model' },
      { provider: 'opencode', model: 'fallback-model' },
    ]);
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('1');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(1);
    expect(summary.attempts[0]).toMatchObject({
      status: 'FAIL', attempt: 1, exhausted: true, continued_after_exhaustion: true,
    });
    expect(vi.mocked(runReportPhase).mock.calls.map((call) => call[2].machineCheckEntrySequence)).toEqual([
      summary.attempts[0]!.entry_sequence,
      summary.attempts[0]!.entry_sequence,
    ]);
    expect(vi.mocked(runReportPhase).mock.calls[1]?.[2].machineCheckEvidence).toEqual([
      expect.objectContaining({
        entrySequence: summary.attempts[0]!.entry_sequence,
        attempt: 1,
        status: 'FAIL',
        continuedAfterExhaustion: true,
        resultPath: summary.attempts[0]!.result,
      }),
    ]);
  });

  it.each(['direct', 'parallel'] as const)('continues a pending retry entry when Phase 2 blocks in %s single-iteration execution', async (execution) => {
    const check = makeCheck(writeScript(2), 'required', 3);
    const userInput = 'Continue with the pending retry evidence';
    const onUserInput = vi.fn().mockResolvedValue(userInput);
    engine = new WorkflowEngine(makeContinuationConfig(execution, check), cwd, 'Continue a retry after a blocked report', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      onUserInput,
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    vi.mocked(runReportPhase)
      .mockResolvedValueOnce({
        blocked: true,
        response: makeResponse({ persona: 'edit', status: 'blocked', content: 'Continue?' }),
        providerInfo: { provider: 'mock', model: undefined },
      })
      .mockResolvedValue(undefined);
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    const failed = await engine.runSingleIteration();
    const blocked = await engine.runSingleIteration();
    const completed = await engine.runSingleIteration();

    expect(failed.isComplete).toBe(false);
    expect(blocked).toMatchObject({
      isComplete: false,
      nextStep: execution === 'direct' ? 'edit' : 'work',
      response: { status: 'blocked' },
    });
    expect(completed.isComplete).toBe(true);
    expect(completed.abort).toBeUndefined();
    expect(engine.getState().status, lastAbortReason).toBe('completed');
    expect(engine.getState().userInputs).toEqual([userInput]);
    expect(onUserInput).toHaveBeenCalledOnce();
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
    const summary = readSummary();
    expect(summary.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2, 3]);
    expect(summary.attempts.map((attempt) => attempt.status)).toEqual(['FAIL', 'PASS', 'PASS']);
    expect(new Set(summary.attempts.map((attempt) => attempt.entry_sequence)).size).toBe(1);
    expect(new Set(summary.attempts.map((attempt) => attempt.result)).size).toBe(3);
    expect(vi.mocked(runReportPhase).mock.calls.map((call) => call[2].machineCheckEntrySequence)).toEqual([
      summary.attempts[0]!.entry_sequence,
      summary.attempts[0]!.entry_sequence,
    ]);
    expect(vi.mocked(runReportPhase).mock.calls[1]?.[2].machineCheckEvidence?.map((evidence) => ({
      entrySequence: evidence.entrySequence,
      attempt: evidence.attempt,
      status: evidence.status,
      resultPath: evidence.resultPath,
    }))).toEqual(summary.attempts.map((attempt) => ({
      entrySequence: attempt.entry_sequence,
      attempt: attempt.attempt,
      status: attempt.status,
      resultPath: attempt.result,
    })));
  });

  it.each([
    { execution: 'direct', api: 'full' },
    { execution: 'direct', api: 'single' },
    { execution: 'parallel', api: 'full' },
    { execution: 'parallel', api: 'single' },
  ] as const)('preserves exhausted-continue evidence when Phase 2 blocks in $execution $api execution', async ({ execution, api }) => {
    const check = makeCheck(writeScript(99), 'required', 1, {}, 'continue');
    const userInput = 'Continue with the existing evidence';
    const onUserInput = vi.fn().mockResolvedValue(userInput);
    engine = new WorkflowEngine(makeContinuationConfig(execution, check), cwd, 'Continue after a blocked report', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      onUserInput,
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    vi.mocked(runReportPhase)
      .mockResolvedValueOnce({
        blocked: true,
        response: makeResponse({ persona: 'edit', status: 'blocked', content: 'Continue?' }),
        providerInfo: { provider: 'mock', model: undefined },
      })
      .mockResolvedValue(undefined);
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    if (api === 'full') {
      const state = await engine.run();
      expect(state.status, lastAbortReason).toBe('completed');
    } else {
      const blocked = await engine.runSingleIteration();
      expect(blocked).toMatchObject({
        isComplete: false,
        nextStep: execution === 'direct' ? 'edit' : 'work',
        response: { status: 'blocked' },
      });
      const completed = await engine.runSingleIteration();
      expect(completed.isComplete).toBe(true);
      expect(completed.abort).toBeUndefined();
      expect(engine.getState().status, lastAbortReason).toBe('completed');
    }

    expect(engine.getState().userInputs).toEqual([userInput]);
    expect(onUserInput).toHaveBeenCalledOnce();
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('1');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(1);
    expect(summary.attempts[0]).toMatchObject({
      status: 'FAIL', attempt: 1, exhausted: true, continued_after_exhaustion: true,
    });
    expect(vi.mocked(runReportPhase).mock.calls.map((call) => call[2].machineCheckEntrySequence)).toEqual([
      summary.attempts[0]!.entry_sequence,
      summary.attempts[0]!.entry_sequence,
    ]);
    expect(vi.mocked(runReportPhase).mock.calls[1]?.[2].machineCheckEvidence).toEqual([
      expect.objectContaining({
        status: 'FAIL',
        continuedAfterExhaustion: true,
        resultPath: summary.attempts[0]!.result,
      }),
    ]);
  });

  it.each(['full', 'single'] as const)('continues the current retry entry and attempts after user input in %s execution', async (api) => {
    const check = makeCheck(writeScript(2), 'required', 3);
    const onUserInput = vi.fn().mockResolvedValue('Use the requested export target');
    engine = new WorkflowEngine(makeUserInputConfig(check), cwd, 'Continue a retry with user input', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      interactive: true,
      onUserInput,
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    mockRuleEvaluation
      .mockReturnValueOnce({ index: 0, method: 'auto_select' })
      .mockReturnValueOnce({ index: 1, method: 'auto_select' });

    if (api === 'full') {
      const state = await engine.run();
      expect(state.status, lastAbortReason).toBe('completed');
    } else {
      const failed = await engine.runSingleIteration();
      expect(failed.isComplete).toBe(false);
      const waiting = await engine.runSingleIteration();
      expect(waiting.isComplete).toBe(false);
      expect(onUserInput).toHaveBeenCalledOnce();
      const completed = await engine.runSingleIteration();
      expect(completed.isComplete).toBe(true);
      expect(completed.abort).toBeUndefined();
      expect(engine.getState().status).toBe('completed');
    }

    expect(onUserInput).toHaveBeenCalledOnce();
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
    const summary = readSummary();
    expect(summary.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2, 3]);
    expect(summary.attempts.map((attempt) => attempt.status)).toEqual(['FAIL', 'PASS', 'PASS']);
    expect(new Set(summary.attempts.map((attempt) => attempt.entry_sequence)).size).toBe(1);
    expect(new Set(summary.attempts.map((attempt) => attempt.result)).size).toBe(3);
    const finalReport = vi.mocked(runReportPhase).mock.calls.at(-1)?.[2];
    expect(finalReport?.machineCheckEntrySequence).toBe(summary.attempts[0]!.entry_sequence);
    expect(finalReport?.machineCheckEvidence?.map((evidence) => ({
      entrySequence: evidence.entrySequence,
      attempt: evidence.attempt,
      status: evidence.status,
      resultPath: evidence.resultPath,
    }))).toEqual(summary.attempts.map((attempt) => ({
      entrySequence: attempt.entry_sequence,
      attempt: attempt.attempt,
      status: attempt.status,
      resultPath: attempt.result,
    })));
  });

  it.each(['full', 'single'] as const)('retains exhausted-continue evidence without re-execution after user input in %s execution', async (api) => {
    const check = makeCheck(writeScript(99), 'required', 1, {}, 'continue');
    const onUserInput = vi.fn().mockResolvedValue('Continue with the unresolved finding');
    engine = new WorkflowEngine(makeUserInputConfig(check), cwd, 'Continue an exhausted check with user input', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      interactive: true,
      onUserInput,
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    mockRuleEvaluation
      .mockReturnValueOnce({ index: 0, method: 'auto_select' })
      .mockReturnValueOnce({ index: 1, method: 'auto_select' });

    if (api === 'full') {
      const state = await engine.run();
      expect(state.status, lastAbortReason).toBe('completed');
    } else {
      const waiting = await engine.runSingleIteration();
      expect(waiting.isComplete).toBe(false);
      expect(onUserInput).toHaveBeenCalledOnce();
      const completed = await engine.runSingleIteration();
      expect(completed.isComplete).toBe(true);
      expect(completed.abort).toBeUndefined();
      expect(engine.getState().status).toBe('completed');
    }

    expect(onUserInput).toHaveBeenCalledOnce();
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('1');
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(1);
    expect(summary.attempts[0]).toMatchObject({
      status: 'FAIL', attempt: 1, exhausted: true, continued_after_exhaustion: true,
    });
    expect(vi.mocked(runReportPhase).mock.calls.map((call) => call[2].machineCheckEntrySequence)).toEqual([
      summary.attempts[0]!.entry_sequence,
      summary.attempts[0]!.entry_sequence,
    ]);
    expect(vi.mocked(runReportPhase).mock.calls[1]?.[2].machineCheckEvidence).toEqual([
      expect.objectContaining({
        entrySequence: summary.attempts[0]!.entry_sequence,
        attempt: 1,
        status: 'FAIL',
        continuedAfterExhaustion: true,
        resultPath: summary.attempts[0]!.result,
      }),
    ]);
  });

  it('records advisory FAIL once and continues without retrying', async () => {
    createEngine(makeCheck(writeScript(99), 'advisory', 3));
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('1');
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
    expect(vi.mocked(runReportPhase).mock.calls[0]?.[2].machineCheckEvidence).toEqual([
      expect.objectContaining({ status: 'FAIL', enforcement: 'advisory', attempt: 1, exitCode: 7, exhausted: false }),
    ]);
  });

  it('records advisory ERROR distinctly from PASS and continues', async () => {
    const check = makeCheck('./.takt/quality-gates/check.sh', 'advisory', 3);
    createEngine(check);
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(vi.mocked(runReportPhase).mock.calls[0]?.[2].machineCheckEvidence).toEqual([
      expect.objectContaining({ status: 'ERROR', enforcement: 'advisory', attempt: 1 }),
    ]);
    expect(existsSync(join(cwd, '.takt', 'check-count'))).toBe(false);
  });

  it('passes an advisory summary-save ERROR through shared history to Phase 2', async () => {
    const command = writeScript(1);
    writeFileSync(scriptFilePath(), `
import { writeFileSync } from 'node:fs';
writeFileSync('.takt/check-count', '1');
console.log('x'.repeat(${MAX_COMMAND_OUTPUT_BYTES}));
`);
    createEngine(makeCheck(command, 'advisory'));
    mkdirSync(join(cwd, '.takt', 'runs', 'machine-checks', 'machine-checks', 'summary.json'), { recursive: true });
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('1');
    const evidence = vi.mocked(runReportPhase).mock.calls[0]?.[2].machineCheckEvidence;
    expect(evidence).toEqual([
      expect.objectContaining({
        status: 'ERROR', enforcement: 'advisory', exitCode: 0,
        reason: expect.stringContaining('Could not save machine check evidence'),
      }),
    ]);
    expect(evidence![0]!.reason).toContain('bounded output limit');
    expect(evidence![0]!.summaryPath).toBeUndefined();
    const result = readResult(evidence![0]!.resultPath!);
    expect(result).toMatchObject({
      status: 'ERROR', exit_code: 0, error: { message: expect.stringContaining('bounded output limit') },
    });
  });

  it('runs a called workflow after a required PASS and an advisory summary-save ERROR', async () => {
    const required = makeCheck(writeScript(1));
    const advisoryCommand = writeScript(1, 'advisory-check');
    const advisoryScript = join(cwd, '.takt', 'quality-gates', 'advisory-check.mjs');
    const summaryPath = join(cwd, '.takt', 'runs', 'machine-checks', 'machine-checks', 'summary.json');
    writeFileSync(advisoryScript, `
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
const summaryPath = ${JSON.stringify(summaryPath)};
const previous = JSON.parse(readFileSync(summaryPath, 'utf8')).attempts;
if (previous.length !== 1 || previous[0].status !== 'PASS' || previous[0].enforcement !== 'required') {
  process.exit(7);
}
rmSync(summaryPath);
mkdirSync(summaryPath);
`);
    const advisory = makeCheck(advisoryCommand, 'advisory');
    const uses = 'project/advisory-check';
    const call = makeCall('child');
    const child = makeCallableChild('child', makeStep('inner', {
      outputContracts: [{ name: 'child.md', format: 'Child results' }],
      rules: [makeRule('done', 'COMPLETE')],
    }));
    const config = {
      ...makeConfig(required),
      steps: [
        makeStep('edit', {
          edit: true,
          machineChecks: [required, { ...advisory, uses, definition: { ...advisory.definition, name: uses } }],
          outputContracts: [{ name: 'edit.md', format: 'Changes and verification' }],
          rules: [makeRule('done', call.name)],
        }),
        call,
      ],
    };
    engine = new WorkflowEngine(config, cwd, 'Run checks and delegate', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      workflowCallResolver: () => child,
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    expect(statSync(summaryPath).isDirectory()).toBe(true);
    const [parentReport] = vi.mocked(runReportPhase).mock.calls;
    const evidence = parentReport?.[2].machineCheckEvidence;
    expect(evidence).toEqual([
      expect.objectContaining({ uses: required.uses, status: 'PASS', enforcement: 'required' }),
      expect.objectContaining({ uses, status: 'ERROR', enforcement: 'advisory', exitCode: 0 }),
    ]);
    expect(evidence![1]!.summaryPath).toBeUndefined();
    expect(readResult(evidence![1]!.resultPath!)).toMatchObject({ status: 'ERROR' });
    expect(state.status, lastAbortReason).toBe('completed');
    expect(vi.mocked(runReportPhase).mock.calls.map(([step]) => step.name)).toEqual(['edit', 'inner']);
  });

  it('keeps a Phase 1 provider error when the required check would return ERROR', async () => {
    createEngine(makeRequiredAbortCheck('error'));
    const providerResponse = makeResponse({
      persona: 'edit', status: 'error', content: 'Provider response content', error: 'Provider failed',
    });
    vi.mocked(runAgent).mockImplementation(async (_persona, _task, options) => {
      options?.onPromptResolved?.({ systemPrompt: '', userInstruction: 'Edit the source' });
      return providerResponse;
    });
    const abort = vi.fn();
    engine!.on('workflow:abort', abort);

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(state.stepOutputs.get('edit'), lastAbortReason).toMatchObject({
      status: 'error', content: providerResponse.content, error: providerResponse.error,
    });
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[1]).toContain(providerResponse.error);
    expect(abort.mock.calls[0]?.[2]).toBe('step_error');
    expect(runAgent).toHaveBeenCalledTimes(2);
    expect(existsSync(join(cwd, '.takt', 'runs', 'machine-checks', 'machine-checks', 'summary.json'))).toBe(false);
    expect(runReportPhase).not.toHaveBeenCalled();
  });

  it.each(['missing', 'regular file'])('aborts a required check without retrying when cwd is a %s path', async (kind) => {
    const command = writeScript(1);
    const invalidCwd = 'invalid-working-directory';
    if (kind === 'regular file') writeFileSync(join(cwd, invalidCwd), 'not a directory');
    const check = makeCheck(command, 'required', 3);
    createEngine({
      ...check,
      definition: { ...check.definition, executor: { type: 'command', command, cwd: invalidCwd } },
    });
    const abort = vi.fn();
    engine!.on('workflow:abort', abort);

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({ machineCheckEvidence: { status: 'ERROR' } });
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
    expect(runReportPhase).not.toHaveBeenCalled();
    expect(existsSync(join(cwd, '.takt', 'check-count'))).toBe(false);
  });

  it.each(['traversal', 'absolute'] as const)('launches an external executable specified by %s path', async (kind) => {
    const outsideExecutable = process.platform === 'win32' ? externalWindowsExecutable(kind) : writeExternalScript();
    const path = kind === 'traversal' ? relative(cwd, outsideExecutable) : outsideExecutable;
    if (kind === 'traversal') {
      expect(isAbsolute(path)).toBe(false);
      expect(path.startsWith(`..${sep}`)).toBe(true);
    }
    const args = process.platform === 'win32'
      ? ` -e "require('node:fs').writeFileSync('outside-check-marker', 'ran')"`
      : '';

    const evidence = await runAdvisoryCommand(`"${path}"${args}`);

    expect(evidence).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(readFileSync(join(cwd, 'outside-check-marker'), 'utf8')).toBe('ran');
  });

  it.skipIf(process.platform === 'win32')('directly launches a project symlink to an external executable', async () => {
    const outsideScript = writeExternalScript();
    const linkPath = join(cwd, '.takt', 'quality-gates', 'outside-link.sh');
    mkdirSync(join(linkPath, '..'), { recursive: true });
    symlinkSync(outsideScript, linkPath);

    const evidence = await runAdvisoryCommand('./.takt/quality-gates/outside-link.sh');

    expect(evidence).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(readFileSync(join(cwd, 'outside-check-marker'), 'utf8')).toBe('ran');
  });

  it.each(['relative', 'absolute'] as const)('runs the command from an external %s cwd', async (kind) => {
    const outsideDirectory = mkdtempSync(join(tmpdir(), 'takt-machine-check-cwd-'));
    externalRoots.push(outsideDirectory);
    const commandCwd = kind === 'relative' ? relative(cwd, outsideDirectory) : outsideDirectory;
    const command = `node -e "require('node:fs').writeFileSync('cwd-marker', 'ran')"`;

    const evidence = await runAdvisoryCommand(command, commandCwd);

    expect(evidence).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(readFileSync(join(outsideDirectory, 'cwd-marker'), 'utf8')).toBe('ran');
  });

  it.skipIf(process.platform === 'win32')('allows a symlink whose executable target stays inside ProjectRoot', async () => {
    const scriptPath = join(cwd, 'inside.sh');
    writeFileSync(scriptPath, '#!/bin/sh\nprintf ran > inside-check-marker\n', { mode: 0o700 });
    symlinkSync(scriptPath, join(cwd, 'inside-link.sh'));

    const evidence = await runAdvisoryCommand('./inside-link.sh');

    expect(evidence).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(readFileSync(join(cwd, 'inside-check-marker'), 'utf8')).toBe('ran');
  });

  it.each(['missing', 'not-executable'] as const)('records a %s script as ERROR before shell exit classification', async (kind) => {
    const scriptPath = join(cwd, '.takt', 'quality-gates', 'unavailable.sh');
    if (kind === 'not-executable') {
      mkdirSync(join(scriptPath, '..'), { recursive: true });
      writeFileSync(scriptPath, '#!/bin/sh\nexit 0\n');
    }

    const evidence = await runAdvisoryCommand('./.takt/quality-gates/unavailable.sh');

    expect(evidence.status).toBe('ERROR');
    expect(evidence.exitCode).toBeUndefined();
    expect(evidence.reason).toContain('cannot start');
  });

  it.each([126, 127])('keeps an intentional script exit %s as FAIL after a successful launch', async (exitCode) => {
    const command = writeScript(1);
    writeFileSync(scriptFilePath(), `process.exit(${exitCode});\n`);

    const evidence = await runAdvisoryCommand(command);

    expect(evidence).toMatchObject({ status: 'FAIL', exitCode });
  });

  it('runs an ordinary PATH executable with parsed arguments', async () => {
    const evidence = await runAdvisoryCommand('node --version');

    expect(evidence).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(evidence.stdoutPath).toBeDefined();
    expect(readFileSync(join(cwd, evidence.stdoutPath!), 'utf8').trim()).toMatch(/^v\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/);
  });

  it.each([
    { paths: [], status: 'NOT_APPLICABLE' },
    { paths: ['.takt/config.json', '.takt/runs/other/machine-checks/user.json'], status: 'PASS' },
  ])('filters the current machine check artifacts from runner inputs with status $status', async ({ paths, status }) => {
    for (const path of paths) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), '{}');
    }
    const check = makeCheck(writeScript(1), 'required', 1, { changedFiles: { any: ['**/*.json'] } });
    writeFileSync(scriptFilePath(), `
import { readFileSync } from 'node:fs';
process.stdout.write(readFileSync(process.env.TAKT_MACHINE_CHECK_INPUT));
`);
    const runRoot = join(cwd, '.takt', 'runs', 'machine-checks');
    const attempts = new MachineCheckAttemptTracker();
    const getReviewScope = reviewScope.createTaskReviewScopeResolver({ getCwd: () => cwd, getPrContext: () => undefined });

    const result = await runMachineChecks({
      machineChecks: [check], projectRoot: cwd, runRoot, getReviewScope, attempts,
      entry: attempts.beginStep('edit', 'edit'), evidenceHistory: [],
    });

    expect(getReviewScope()).toMatchObject({ paths: expect.arrayContaining([
      expect.stringMatching(/^\.takt\/runs\/machine-checks\/machine-checks\/.*\/allocation\.json$/),
    ]) });
    expect(result).toMatchObject({ ok: true, evidence: [{ status }] });
    const [attempt] = readSummary().attempts;
    const changedFiles = ['.takt/quality-gates/check.mjs', ...paths, 'input.ts'].sort();
    expect(readResult(attempt!.input).changed_files).toEqual(changedFiles);
    const stdout = readFileSync(join(cwd, attempt!.stdout), 'utf8');
    if (status === 'PASS') {
      expect(JSON.parse(stdout)).toMatchObject({ changed_files: changedFiles });
    } else {
      expect(stdout).toBe('');
    }
  });

  it('runs the command with the original repository root and changed file paths in private input', async () => {
    externalRoots.push(cwd);
    cwd = join(cwd, 'token=example-path');
    mkdirSync(cwd);
    git('init', '-q', '-b', 'main', '.');
    mkdirSync(join(cwd, '.git', 'info'), { recursive: true });
    writeFileSync(join(cwd, '.git', 'info', 'exclude'), '/.takt/\n');
    const changedFile = 'token=example-file.ts';
    const source = 'export const value = 1;\n';
    writeFileSync(join(cwd, changedFile), source);
    const command = writeScript(1);
    const receivedPath = '.takt/received-input.json';
    writeFileSync(scriptFilePath(), `
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const input = JSON.parse(readFileSync(process.env.TAKT_MACHINE_CHECK_INPUT, 'utf8'));
const contents = input.changed_files.map((path) => readFileSync(join(input.repository_root, path), 'utf8'));
writeFileSync(${JSON.stringify(receivedPath)}, JSON.stringify({
  input, contents, repositoryRootEnv: process.env.TAKT_MACHINE_CHECK_REPOSITORY_ROOT,
}));
`);

    const evidence = await runAdvisoryCommand(command);

    expect(evidence).toMatchObject({ status: 'PASS', exitCode: 0 });
    const inputPath = join(cwd, evidence.inputPath!);
    const repositoryRoot = git('rev-parse', '--show-toplevel').trimEnd();
    const expectedInput = { scope: 'task_diff', repository_root: repositoryRoot, changed_files: [changedFile] };
    expect(JSON.parse(readFileSync(inputPath, 'utf8'))).toEqual(expectedInput);
    expect(JSON.parse(readFileSync(join(cwd, receivedPath), 'utf8'))).toEqual({
      input: expectedInput, contents: [source], repositoryRootEnv: repositoryRoot,
    });
  });

  it.skipIf(process.platform === 'win32')('preserves the requested PATH command name as argv[0] after canonicalization', async () => {
    const toolDirectory = mkdtempSync(join(tmpdir(), 'takt-machine-check-argv0-'));
    externalRoots.push(toolDirectory);
    const requestedCommand = 'requested-node';
    symlinkSync(process.execPath, join(toolDirectory, requestedCommand));
    const originalPath = process.env.PATH;
    process.env.PATH = `${toolDirectory}:${originalPath ?? ''}`;

    let evidence: MachineCheckEvidence;
    try {
      evidence = await runAdvisoryCommand(`${requestedCommand} -e "process.stdout.write(process.argv0)"`);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }

    expect(evidence).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(readFileSync(join(cwd, evidence.stdoutPath!), 'utf8')).toBe(requestedCommand);
  });

  it.skipIf(process.platform === 'win32')('launches a project PATH candidate that links to an external executable', async () => {
    const outsideScript = writeExternalScript();
    const toolDirectory = join(cwd, 'tools');
    mkdirSync(toolDirectory, { recursive: true });
    symlinkSync(outsideScript, join(toolDirectory, 'outside-check'));
    const originalPath = process.env.PATH;
    process.env.PATH = `tools:${originalPath ?? ''}`;

    let evidence: MachineCheckEvidence;
    try {
      evidence = await runAdvisoryCommand('outside-check');
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }

    expect(evidence).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(readFileSync(join(cwd, 'outside-check-marker'), 'utf8')).toBe('ran');
  });

  it.skipIf(process.platform === 'win32')('accepts a project PATH symlink to an external tool in tools.all and launches the command', async () => {
    const outsideScript = writeExternalScript();
    const toolDirectory = join(cwd, 'tools');
    mkdirSync(toolDirectory, { recursive: true });
    symlinkSync(outsideScript, join(toolDirectory, 'outside-check'));
    const originalPath = process.env.PATH;
    process.env.PATH = `${toolDirectory}:${originalPath ?? ''}`;

    let evidence: MachineCheckEvidence;
    try {
      evidence = await runAdvisoryCommand(writeScript(1), undefined, { tools: { all: ['outside-check'] } });
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }

    expect(evidence).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('1');
  });

  it.skipIf(process.platform === 'win32').each([
    {
      label: 'an unquoted Windows script path',
      command: String.raw`node.exe scripts\check.js`,
      expectedArgs: [String.raw`scripts\check.js`],
    },
    {
      label: 'a quoted Windows script path containing spaces',
      command: String.raw`node.exe "scripts folder\check.js"`,
      expectedArgs: [String.raw`scripts folder\check.js`],
    },
    {
      label: 'Unix quoting and escapes',
      command: String.raw`node.exe plain\ value "double quoted" 'single quoted' \"literal\" "say \"hello\"" dir\\file`,
      expectedArgs: ['plain value', 'double quoted', 'single quoted', '"literal"', 'say "hello"', String.raw`dir\file`],
    },
  ])('preserves $label when tokenizing a command', async ({ command, expectedArgs }) => {
    const toolDirectory = join(cwd, 'tools');
    mkdirSync(toolDirectory, { recursive: true });
    const nodeShim = join(toolDirectory, 'node.exe');
    writeFileSync(nodeShim, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
    execFileSync('chmod', ['+x', nodeShim]);
    const originalPath = process.env.PATH;
    process.env.PATH = `tools:${originalPath ?? ''}`;

    let evidence: MachineCheckEvidence;
    try {
      evidence = await runAdvisoryCommand(command);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }

    expect(evidence).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(JSON.parse(readFileSync(join(cwd, evidence.stdoutPath!), 'utf8'))).toEqual(expectedArgs);
  });

  it.skipIf(process.platform === 'win32')('resolves relative PATH entries from the command cwd for applicability and launch', async () => {
    const toolDirectory = join(cwd, 'src', 'tools');
    mkdirSync(toolDirectory, { recursive: true });
    const executable = join(toolDirectory, 'relative-check');
    writeFileSync(executable, '#!/bin/sh\nprintf ran > relative-path-marker\n');
    execFileSync('chmod', ['+x', executable]);
    const originalPath = process.env.PATH;
    process.env.PATH = `tools:${originalPath ?? ''}`;

    let evidence: MachineCheckEvidence;
    try {
      evidence = await runAdvisoryCommand('relative-check', 'src', { tools: { all: ['relative-check'] } });
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }

    expect(evidence).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(existsSync(join(cwd, 'src', 'relative-path-marker'))).toBe(true);
  });

  it('does not select Windows batch shims for shell-free execution', () => {
    const toolDirectory = join(cwd, 'windows-tools');
    mkdirSync(toolDirectory, { recursive: true });
    writeFileSync(join(toolDirectory, 'check'), 'extensionless');
    writeFileSync(join(toolDirectory, 'check.cmd'), 'exit 0\r\n');
    writeFileSync(join(toolDirectory, 'check.js'), 'module.exports = {};\n');
    writeFileSync(join(toolDirectory, 'check.exe'), 'binary');
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    try {
      expect(findMachineCheckExecutable('check', toolDirectory, '.JS;.CMD;.EXE', cwd)).toBe(join(toolDirectory, 'check.exe'));
      expect(findMachineCheckExecutable('check.cmd', toolDirectory, '.CMD;.EXE', cwd)).toBeUndefined();
      expect(findMachineCheckExecutable('check.js', toolDirectory, '.JS;.EXE', cwd)).toBeUndefined();
    } finally {
      platform.mockRestore();
    }
  });

  it.each(['check.js', 'check.cmd', 'check.bat', 'check'])('rejects an explicit Windows executable path for %s', (name) => {
    const toolDirectory = join(cwd, 'windows-explicit-tools');
    mkdirSync(toolDirectory, { recursive: true });
    const executable = join(toolDirectory, name);
    writeFileSync(executable, 'not directly executable');
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    try {
      expect(() => resolveMachineCheckExecutable(executable, cwd, cwd, {})).toThrow();
    } finally {
      platform.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')('records signal termination as ERROR rather than an ordinary FAIL', async () => {
    const command = writeScript(1);
    writeFileSync(scriptFilePath(), "process.kill(process.pid, 'SIGTERM');\n");

    const evidence = await runAdvisoryCommand(command);

    expect(evidence).toMatchObject({ status: 'ERROR', exitCode: null });
    expect(evidence.reason).toContain('SIGTERM');
  });

  it('aborts before reporting when the builtin AST check is explicitly required', async () => {
    writeFileSync(join(cwd, 'input.ts'), `
export function run(input: string, options: { format?: string }): void {
  if (options.format !== undefined) {
    processFile(input, { format: options.format });
  } else {
    processFile(input);
  }
}
`);
    const check = makeBuiltinCheck();
    createEngine(check);

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    const summary = readSummary();
    const result = readResult(summary.attempts[0]!.result);
    expect(result.findings).toEqual([expect.objectContaining({ path: 'input.ts' })]);
    expect(runReportPhase).not.toHaveBeenCalled();
  });

  it('passes a default advisory finding on an arity-sensitive call to Phase 2 and normal review', async () => {
    writeFileSync(join(cwd, 'input.ts'), `
function f(a: string, options?: { opt: string }): string {
  return arguments.length === 1 ? a : options!.opt;
}
export function run(a: string, x: string): void {
  if (x) f(a, { opt: x }); else f(a);
}
`);
    const workflowPath = join(cwd, 'workflow.yaml');
    writeFileSync(workflowPath, `
name: builtin-advisory-review
steps:
  - name: edit
    edit: true
    instruction: Edit the source
    machine_checks: [{uses: ai-antipattern/redundant-optional-call}]
    output_contracts:
      report: [{name: edit.md, format: Changes and verification}]
    rules: [{condition: when(true), next: review}]
  - name: review
    policy: ai-antipattern
    instruction: Review the source
    rules: [{condition: when(true), next: COMPLETE}]
`);
    const config = loadWorkflowFromFile(workflowPath, cwd);
    engine = new WorkflowEngine(config, cwd, 'Edit and review arity-sensitive code', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('completed');
    const { attempts } = readSummary();
    expect(attempts).toMatchObject([
      { check_id: 'ai-antipattern/redundant-optional-call', status: 'FAIL', attempt: 1, exhausted: false },
      { check_id: 'ai-antipattern/empty-catch', status: 'PASS', attempt: 1, exhausted: false },
    ]);
    expect(runReportPhase).toHaveBeenCalledOnce();
    const advisoryFinding = expect.objectContaining({
      uses: 'ai-antipattern/redundant-optional-call',
      enforcement: 'advisory',
      status: 'FAIL',
      resultPath: attempts[0]!.result,
      findings: [expect.objectContaining({ path: 'input.ts' })],
    });
    const emptyCatchPass = expect.objectContaining({
      uses: 'ai-antipattern/empty-catch',
      enforcement: 'advisory',
      status: 'PASS',
      resultPath: attempts[1]!.result,
      findings: [],
    });
    expect(vi.mocked(runReportPhase).mock.calls[0]?.[2].machineCheckEvidence)
      .toEqual([advisoryFinding, emptyCatchPass]);
    const workCalls = vi.mocked(runAgent).mock.calls;
    expect(workCalls).toHaveLength(2);
    const details = config.steps[0]!.machineChecks![0]!.definition.guidance!.localized.en!;
    const reviewText = unquoteMachineCheckGuidance(workCalls[1]![1]);
    expect(reviewText).toContain(details.common);
    expect(reviewText).toContain(details.languages.typescript!);
    const reviewView = instructionReviewView(workCalls[1]![1]);
    expect(reviewView.current_results).toEqual([
      { check_id: 'ai-antipattern/redundant-optional-call', status: 'NOT_RUN', attempts: [] },
      { check_id: 'ai-antipattern/empty-catch', status: 'NOT_RUN', attempts: [] },
    ]);
    expect(reviewView.upstream_results).toEqual([
      {
        check_id: 'ai-antipattern/redundant-optional-call', status: 'FAIL',
        attempts: [advisoryFinding], latest_result: advisoryFinding,
      },
      {
        check_id: 'ai-antipattern/empty-catch', status: 'PASS',
        attempts: [emptyCatchPass], latest_result: emptyCatchPass,
      },
    ]);
    expect(reviewView.upstream_results?.[0]?.latest_result.stepName).toBe('edit');
    expect(reviewView.previous_results).toEqual([]);
  });

  it('does not hand off check results from a different run in the same project', async () => {
    const check = makeCheck(writeScript(1));
    const options = { projectCwd: cwd, provider: 'mock' as const, reportDirName: 'machine-checks' };
    engine = new WorkflowEngine(makeConfig(check), cwd, 'Implement', options);
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });
    expect((await engine.run()).status).toBe('completed');
    expect(readSummary().attempts).toMatchObject([{ check_id: check.uses, status: 'PASS' }]);
    cleanupWorkflowEngine(engine);
    vi.mocked(runAgent).mockClear();

    const review = makeStep('review', {
      policyContents: [{ content: 'Review the check result.', machineCheckIds: [check.uses] }],
      rules: [makeRule('done', 'COMPLETE')],
    });
    engine = new WorkflowEngine(
      { name: 'review-run', maxSteps: 5, initialStep: review.name, steps: [review] },
      cwd,
      'Review',
      { ...options, reportDirName: 'another-run' },
    );

    expect((await engine.run()).status).toBe('completed');
    const view = instructionReviewView(vi.mocked(runAgent).mock.calls[0]![1]);
    expect(view.current_results).toEqual([{ check_id: check.uses, status: 'NOT_RUN', attempts: [] }]);
    expect(view.upstream_results).toBeUndefined();
    expect(view.previous_results).toEqual([]);
  });

  it.each(['input.ts', 'added.ts'])('keeps upstream PASS as history after adding a matching branch to %s', async (file) => {
    const check = makeBuiltinCheck();
    const checked = makeStep('edit', {
      edit: true, machineChecks: [check], rules: [makeRule('done', 'review-before')],
    });
    const guidance = check.definition.guidance!;
    const common = guidance.localized.en!.common;
    const jsTs = guidance.localized.en!.languages.typescript!;
    const policy = resolveMachineCheckDirectives({
      content: `{{machine_check:${check.uses}}}`,
      sourceLabel: 'review policy',
      assertKnown: (uses) => {
        expect(uses).toBe(check.uses);
        return guidance;
      },
    });
    const reviewBefore = makeStep('review-before', {
      edit: false,
      policyContents: [policy], rules: [makeRule('done', 'revise')],
    });
    const revise = makeStep('revise', { edit: true, policyContents: [policy], rules: [makeRule('done', 'review-after')] });
    const reviewAfter = makeStep('review-after', {
      edit: false,
      policyContents: [policy], rules: [makeRule('done', 'COMPLETE')],
    });
    engine = new WorkflowEngine({
      name: 'check-source-matching',
      maxSteps: 10,
      initialStep: checked.name,
      steps: [checked, reviewBefore, revise, reviewAfter],
    }, cwd, 'Implement and review', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
    });
    const runAgentNormally = vi.mocked(runAgent).getMockImplementation()!;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (persona === revise.persona) {
        writeFileSync(join(cwd, file), '\nif (format) run({ format }); else run();\n', { flag: 'a' });
      }
      return runAgentNormally(persona, instruction, options);
    });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    expect((await engine.run()).status).toBe('completed');
    const [, before, writing, after] = vi.mocked(runAgent).mock.calls.map(([, prompt]) => prompt);
    const initialResult = instructionReviewView(before!).upstream_results?.[0];
    expect(initialResult).toMatchObject({
      check_id: check.uses, status: 'PASS', verified_current_source: true,
      attempts: [expect.objectContaining({ stepName: checked.name, status: 'PASS' })],
    });
    expect(initialResult?.latest_result).toMatchObject({
      inputPath: expect.stringContaining('/input.json'),
      resultPath: expect.stringContaining('/result.json'),
    });
    expect(readResult(initialResult!.latest_result.inputPath!).changed_files).toContain('input.ts');
    expect(before).toContain(`Machine Checked（id: ${check.uses}） — .ts`);
    expect(unquoteMachineCheckGuidance(before!)).not.toContain(jsTs);
    expect(unquoteMachineCheckGuidance(before!)).toContain(common);
    expect(unquoteMachineCheckGuidance(writing!)).toContain(jsTs);
    expect(writing).not.toContain('Machine Checked（id:');
    expect(initialResult?.latest_result).not.toHaveProperty('sourceFingerprint');
    const { verified_current_source: _verified, verified_source_extensions: _extensions, ...historicalResult } = initialResult!;
    expect(instructionReviewView(after!).upstream_results).toEqual([historicalResult]);
    expect(unquoteMachineCheckGuidance(after!)).toContain(jsTs);
    expect(after).not.toContain('Machine Checked（id:');
    expect(unquoteMachineCheckGuidance(after!)).toContain(common);
    const { attempts } = readSummary();
    expect(attempts).toHaveLength(1);
    const fingerprint = attempts[0]?.source_fingerprint;
    expect(fingerprint).toEqual(expect.any(String));
    expect(before).not.toContain(fingerprint);
    expect(after).not.toContain(fingerprint);
  });

  it('skips unused language gates and keeps guidance for the unmatched diff', async () => {
    writeFileSync(join(cwd, 'input.ts'), 'export const value = 1;\n');
    writeFileSync(join(cwd, 'input.py'), 'def save(value):\n    return value\n');
    const builtin = makeBuiltinCheck();
    const { definition } = builtin;
    if (definition.implementations === undefined) throw new Error('Expected a language-specific check');
    const check: ResolvedMachineCheck = {
      ...builtin,
      definition: {
        ...definition,
        applicability: { tools: { all: ['takt-machine-check-fixture-missing-tool'] } },
        implementations: definition.implementations.filter(({ languages }) => !languages.includes('python')),
      },
    };
    const guidance = check.definition.guidance!;
    const policy = resolveMachineCheckDirectives({
      content: `{{machine_check:${check.uses}}}`,
      sourceLabel: 'review policy',
      assertKnown: (uses) => {
        expect(uses).toBe(check.uses);
        return guidance;
      },
    });
    const edit = makeStep('edit', { edit: true, machineChecks: [check], rules: [makeRule('done', 'review')] });
    const review = makeStep('review', { edit: false, policyContents: [policy], rules: [makeRule('done', 'COMPLETE')] });
    engine = new WorkflowEngine({
      name: 'check-out-of-scope',
      maxSteps: 4,
      initialStep: edit.name,
      steps: [edit, review],
    }, cwd, 'Review the changes', { projectCwd: cwd, provider: 'mock', reportDirName: 'machine-checks' });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    expect((await engine.run()).status).toBe('completed');
    const prompt = vi.mocked(runAgent).mock.calls[1]![1];
    expect(instructionReviewView(prompt).upstream_results?.[0]).toMatchObject({
      check_id: check.uses,
      status: 'NOT_APPLICABLE',
    });
    const reviewText = unquoteMachineCheckGuidance(prompt);
    expect(reviewText).toContain(guidance.localized.en!.languages.python!);
    expect(reviewText).not.toContain(guidance.localized.en!.languages.typescript!);
    expect(prompt).not.toContain('Machine Checked（id:');
  });

  const pythonAvailable = spawnSync('python3', ['--version'], { timeout: 4000 }).status === 0;

  it.skipIf(!pythonAvailable).each([
    {
      file: 'example.py',
      source: 'if value is not None:\n    save(path, opt=value)\nelse:\n    save(path)\n',
      status: 'FAIL',
    },
    {
      file: 'example.pyi',
      source: 'if value is not None:\n    save(path, opt=other)\nelse:\n    save(path)\n',
      status: 'PASS',
    },
  ])('runs the packaged Python check on $file and records $status', async ({ file, source, status }) => {
    writeFileSync(join(cwd, file), source);
    const registry = new MachineCheckRegistry({ projectRoot: cwd, customCommandsAllowed: false });
    const uses = 'ai-antipattern/redundant-optional-call';
    const check = registry.resolve({ uses, enforcement: 'required', maxAttempts: 1, onExhausted: 'continue' });
    const policy = resolveMachineCheckDirectives({
      content: `{{machine_check:${uses}}}`,
      sourceLabel: 'review policy',
      assertKnown: (id) => registry.assertDirectiveAllowed(id),
    });
    const edit = makeStep('edit', { edit: true, machineChecks: [check], rules: [makeRule('done', 'review')] });
    const review = makeStep('review', { edit: false, policyContents: [policy], rules: [makeRule('done', 'COMPLETE')] });
    engine = new WorkflowEngine({
      name: 'check-packaged-python', maxSteps: 4, initialStep: edit.name, steps: [edit, review],
    }, cwd, 'Review the changes', { projectCwd: cwd, provider: 'mock', reportDirName: 'machine-checks' });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    expect((await engine.run()).status, lastAbortReason).toBe('completed');
    const { attempts } = readSummary();
    expect(attempts).toHaveLength(1);
    const result = readResult(attempts[0]!.result);
    expect(result).toMatchObject({
      status,
      implementations: [
        { languages: ['javascript', 'typescript'], status: 'PASS', input: 'input-1.json' },
        { languages: ['python'], status, input: 'input-2.json' },
      ],
    });
    expect(readResult(join(dirname(attempts[0]!.result), 'input-2.json')).changed_files).toEqual([file]);
    if (status === 'FAIL') {
      expect(result).toMatchObject({
        continued_after_exhaustion: true,
        findings: [expect.objectContaining({ message: expect.stringContaining(`${file}:1:`) })],
      });
    }
    const reviewPrompt = vi.mocked(runAgent).mock.calls.at(-1)![1];
    const upstream = instructionReviewView(reviewPrompt).upstream_results?.[0];
    expect(upstream).toMatchObject({ status });
    expect(upstream?.verified_source_extensions?.includes('.py') ?? false).toBe(false);
    expect(unquoteMachineCheckGuidance(reviewPrompt)).toContain(check.definition.guidance!.localized.en!.languages.python!);
  });

  it.skipIf(!pythonAvailable)('stops a required Python check on invalid syntax even with continue on exhaustion', async () => {
    const file = 'malformed.py';
    writeFileSync(join(cwd, file), 'def impossible(\n');
    createEngine({ ...makeBuiltinCheck(), onExhausted: 'continue' });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    expect((await engine!.run()).status).toBe('aborted');
    const [attempt] = readSummary().attempts;
    const result = readResult(attempt!.result);
    expect(result).toMatchObject({
      status: 'ERROR', exit_code: 2, continued_after_exhaustion: false, findings: [],
      error: { message: expect.stringContaining(file) },
    });
  });

  it.skipIf(!pythonAvailable)('rejects a Python source omitted by sparse checkout even with continue on exhaustion', async () => {
    const file = 'omitted/check.py';
    git('checkout', '-qb', 'feature');
    mkdirSync(join(cwd, 'omitted'));
    writeFileSync(join(cwd, file), 'if option:\n    save(path, opt=option)\nelse:\n    save(path)\n');
    git('add', file);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'add Python source');
    git('sparse-checkout', 'set', '--cone', '--sparse-index', 'included');
    expect(existsSync(join(cwd, file))).toBe(false);
    createEngine({ ...makeBuiltinCheck(), onExhausted: 'continue' });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    expect((await engine!.run()).status).toBe('aborted');
    const [attempt] = readSummary().attempts;
    const result = readResult(attempt!.result);
    expect(result).toMatchObject({
      status: 'ERROR', continued_after_exhaustion: false,
      error: { message: expect.stringContaining(file) },
    });
    expect(readResult(join(dirname(attempt!.result), 'input-2.json'))).toMatchObject({
      changed_files: [file], deleted_files: [],
    });
  });

  it.skipIf(!pythonAvailable).each([
    { change: 'a deletion', source: undefined, status: 'PASS' },
    { change: 'a directory replacement with clean Python', source: 'save(path)\n', status: 'PASS' },
    {
      change: 'a directory replacement with a Python finding',
      source: 'if mode:\n    save(path, opt=mode)\nelse:\n    save(path)\n',
      status: 'FAIL',
    },
  ])('inspects Python files after $change', async ({ source, status }) => {
    const file = 'deleted.py';
    const nested = `${file}/nested.py`;
    writeFileSync(join(cwd, file), 'if option:\n    save(path, opt=option)\nelse:\n    save(path)\n');
    git('add', file);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'add Python source');
    rmSync(join(cwd, file));
    if (source !== undefined) {
      mkdirSync(join(cwd, file));
      writeFileSync(join(cwd, nested), source);
      git('add', '-A', '--', file);
    }
    createEngine({ ...makeBuiltinCheck(), onExhausted: 'continue' });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    expect((await engine!.run()).status, lastAbortReason).toBe('completed');
    const [attempt] = readSummary().attempts;
    const result = readResult(attempt!.result);
    expect(result).toMatchObject({
      status,
      implementations: [
        { languages: ['javascript', 'typescript'], status: 'PASS' },
        { languages: ['python'], status },
      ],
    });
    expect(readResult(join(dirname(attempt!.result), 'input-2.json'))).toMatchObject({
      changed_files: source === undefined ? [file] : [file, nested], deleted_files: [file],
    });
    expect(result.findings).toEqual(status === 'FAIL'
      ? [expect.objectContaining({ message: expect.stringContaining(`${nested}:1:`) })]
      : []);
  });

  it('routes a mixed diff to separate implementations and keeps guidance where source proof is unavailable', async () => {
    const uses = 'project/mixed';
    const dir = join(cwd, '.takt', 'checks', uses);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'check.yaml'), `
name: ${uses}
implementations:
  - languages: [javascript, typescript]
    executor: {type: builtin, check: redundant_optional_call}
  - languages: [python]
    executor: {type: command, interpreter: node, script: check.mjs}
guidance:
  en:
    common: common.md
    languages:
      javascript: js-ts.md
      typescript: js-ts.md
      python: python.md
defaults: {scope: task_diff}
`);
    writeFileSync(join(dir, 'check.mjs'), `
import { readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(process.env.TAKT_MACHINE_CHECK_INPUT, 'utf8'));
if (input.repository_root !== process.cwd() || input.changed_files.join(',') !== 'source.py') process.exit(7);
console.log('Python executor inspected source.py');
`);
    writeFileSync(join(dir, 'common.md'), 'Preserve the behavior of omitted arguments.');
    writeFileSync(join(dir, 'js-ts.md'), 'JS/TS scoped example.');
    writeFileSync(join(dir, 'python.md'), 'Python scoped example.');
    git('add', '.takt/checks');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'define check');
    writeFileSync(join(cwd, 'source.py'), 'def save(value):\n    return value\n');
    const lockedRegistry = new MachineCheckRegistry({ projectRoot: cwd, customCommandsAllowed: false });
    expect(() => lockedRegistry.resolve({ uses })).toThrow(/disabled by default/);
    const registry = new MachineCheckRegistry({ projectRoot: cwd, customCommandsAllowed: true });
    const check = registry.resolve({ uses });
    const policy = resolveMachineCheckDirectives({
      content: `{{machine_check:${uses}}}`,
      sourceLabel: 'review policy',
      assertKnown: (id) => registry.assertDirectiveAllowed(id),
    });
    const edit = makeStep('edit', { edit: true, machineChecks: [check], rules: [makeRule('done', 'review')] });
    const review = makeStep('review', { edit: false, policyContents: [policy], rules: [makeRule('done', 'COMPLETE')] });
    engine = new WorkflowEngine({
      name: 'check-mixed-language-diff',
      maxSteps: 4,
      initialStep: edit.name,
      steps: [edit, review],
    }, cwd, 'Review the changes', { projectCwd: cwd, provider: 'mock', reportDirName: 'machine-checks' });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    expect((await engine.run()).status, lastAbortReason).toBe('completed');

    const { attempts } = readSummary();
    expect(attempts).toHaveLength(1);
    const result = readResult(attempts[0]!.result);
    expect(result).toMatchObject({
      status: 'PASS',
      implementations: [
        { languages: ['javascript', 'typescript'], status: 'PASS', input: 'input-1.json' },
        { languages: ['python'], status: 'PASS', input: 'input-2.json' },
      ],
    });
    const attemptDir = dirname(attempts[0]!.result);
    expect(readResult(join(attemptDir, 'input-1.json')).changed_files).toEqual(['input.ts']);
    expect(readResult(join(attemptDir, 'input-2.json'))).toEqual({
      scope: 'task_diff', repository_root: cwd, changed_files: ['source.py'],
    });
    const [editPrompt, reviewPrompt] = vi.mocked(runAgent).mock.calls.map(([, prompt]) => prompt);
    expect(editPrompt).toContain('JS/TS scoped example.');
    expect(editPrompt).toContain('Python scoped example.');
    expect(reviewPrompt).toContain('Preserve the behavior of omitted arguments.');
    expect(reviewPrompt).toContain(`Machine Checked（id: ${uses}） — .ts`);
    expect(reviewPrompt).not.toContain('JS/TS scoped example.');
    expect(reviewPrompt).toContain('Python scoped example.');
  });

  it.each(['agent', 'workflow_call'] as const)(
    'keeps a %s reviewer in a parallel branch from using sibling evidence before the join',
    async (kind) => {
      const check = makeCheck(writeScript(1));
      const checkStep = makeStep('implement', { edit: true, machineChecks: [check], rules: [makeRule('done', 'COMPLETE')] });
      const review = makeStep('branch-review', {
        policyContents: [{ content: 'Review the check result.', machineCheckIds: [check.uses] }],
        rules: [makeRule('done', 'COMPLETE')],
      });
      const child = makeCallableChild('child-review', review);
      const joinedReview = { ...review, name: 'joined-review' };
      const config: WorkflowConfig = {
        name: 'parallel-check-visibility',
        maxSteps: 10,
        initialStep: 'work',
        steps: [
          makeStep('work', {
            concurrency: 1,
            parallel: [checkStep, kind === 'agent' ? review : makeCall(child.name)],
            rules: [makeRule('done', joinedReview.name)],
          }),
          joinedReview,
        ],
      };
      engine = new WorkflowEngine(config, cwd, 'Implement and review', {
        projectCwd: cwd,
        provider: 'mock',
        reportDirName: 'machine-checks',
        workflowCallResolver: () => child,
      });
      engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
      mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

      expect((await engine.run()).status, lastAbortReason).toBe('completed');
      const prompts = vi.mocked(runAgent).mock.calls.map(([, prompt]) => prompt);
      expect(prompts).toHaveLength(3);
      const branch = instructionReviewView(prompts[1]!);
      expect(branch.current_results).toEqual([{ check_id: check.uses, status: 'NOT_RUN', attempts: [] }]);
      expect(branch.upstream_results).toBeUndefined();
      expect(branch.previous_results).toEqual([]);
      const afterJoin = instructionReviewView(prompts[2]!);
      expect(afterJoin.upstream_results).toMatchObject([{
        check_id: check.uses, status: 'PASS', latest_result: { stepName: checkStep.name, status: 'PASS' },
      }]);
      expect(afterJoin.upstream_results?.[0]).not.toHaveProperty('verified_current_source');
    },
  );

  it.each([
    { editing: 'edit: true', reviewing: 'edit: false' },
    { editing: 'edit: true', reviewing: 'required_permission_mode: readonly' },
    { editing: 'required_permission_mode: edit', reviewing: 'required_permission_mode: readonly' },
  ])('shares a finding from a parallel child with $editing only after the join for $reviewing', async ({ editing, reviewing }) => {
    const workflowPath = join(cwd, 'workflow.yaml');
    writeFileSync(join(cwd, 'input.ts'), 'try { run() } catch {}\n');
    writeFileSync(workflowPath, `
name: parallel-default-check
steps:
  - name: work
    concurrency: 1
    parallel:
      - name: implement
        ${editing}
        instruction: Edit the source.
        rules: [{condition: done}]
      - name: branch-review
        ${reviewing}
        instruction: Review the branch.
        rules: [{condition: done}]
    rules: [{condition: all("done"), next: joined-review}]
  - name: joined-review
    ${reviewing}
    instruction: Review the joined changes.
    rules: [{condition: done, next: COMPLETE}]
`);
    engine = new WorkflowEngine(loadWorkflowFromFile(workflowPath, cwd), cwd, 'Implement and review', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    expect((await engine.run()).status, lastAbortReason).toBe('completed');
    const { attempts } = readSummary();
    expect(attempts).toMatchObject([{ check_id: 'ai-antipattern/empty-catch', step: 'implement', status: 'FAIL' }]);
    const prompts = vi.mocked(runAgent).mock.calls.map(([, prompt]) => prompt);
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain('Review the branch.');
    expect(findMachineCheckReviewResultsBlock(prompts[1]!)).toBeUndefined();
    expect(instructionReviewView(prompts[2]!).upstream_results).toMatchObject([{
      check_id: 'ai-antipattern/empty-catch',
      status: 'FAIL',
      latest_result: {
        stepName: 'implement',
        resultPath: attempts[0]!.result,
        findings: [{ path: 'input.ts', line: 1, message: expect.stringMatching(/empty catch/i) }],
      },
    }]);
  });

  it('passes visible upstream machine check evidence to a Team Leader part inside a parallel branch', async () => {
    const check = makeCheck(writeScript(1));
    const unrelated = makeLaterCheck();
    const neverRun = makeBuiltinCheck().uses;
    const review = makeStep('review', {
      teamLeader: { maxConcurrency: 1, timeoutMs: 10000, partEdit: false },
      policyContents: [{ content: 'Review the check results.', machineCheckIds: [check.uses, neverRun] }],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const child = makeCallableChild('child-team', review);
    const config: WorkflowConfig = {
      name: 'team-part-check-visibility',
      maxSteps: 10,
      initialStep: 'prepare',
      steps: [
        makeStep('prepare', {
          machineChecks: [check, { ...unrelated, enforcement: 'advisory' }],
          rules: [makeRule('done', 'parallel-work')],
        }),
        makeStep('parallel-work', {
          concurrency: 1,
          parallel: [
            makeStep('sibling', { machineChecks: [check], rules: [makeRule('done', 'COMPLETE')] }),
            makeCall(child.name),
          ],
          rules: [makeRule('done', 'COMPLETE')],
        }),
      ],
    };
    const part = { id: 'audit', title: 'Audit', instruction: 'Audit the check evidence' };
    const decomposeTask = vi.fn<StructuredCaller['decomposeTask']>().mockImplementation(async (instruction, _limit, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
      return { parts: [part] };
    });
    engine = new WorkflowEngine(config, cwd, 'Implement and review', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      workflowCallResolver: () => child,
      structuredCaller: {
        decomposeTask,
        requestMoreParts: async (instruction, _results, _ids, options) => {
          options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
          return { done: true, reasoning: 'Audit complete', cancelPartIds: [], parts: [] };
        },
        evaluateCondition: async () => { throw new Error('Unexpected condition evaluation'); },
        judgeStatus: async () => { throw new Error('Unexpected status judgment'); },
      },
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    expect((await engine.run()).status, lastAbortReason).toBe('completed');

    const { attempts } = readSummary();
    expect(attempts).toMatchObject([
      { step: 'prepare', check_id: check.uses, status: 'PASS' },
      { step: 'prepare', check_id: unrelated.uses },
      { step: 'sibling', check_id: check.uses, status: 'PASS' },
    ]);
    const leader = instructionReviewView(decomposeTask.mock.calls[0]![0]);
    const partPrompt = vi.mocked(runAgent).mock.calls.find(([, prompt]) => prompt.includes(part.instruction))?.[1];
    expect(partPrompt).toBeDefined();
    const partView = instructionReviewView(partPrompt!);
    const upstreamEvidence = {
      stepName: 'prepare', status: 'PASS', resultPath: attempts[0]!.result,
    };
    expect(partView.upstream_results).toMatchObject([{
      check_id: check.uses, status: 'PASS', attempts: [upstreamEvidence], latest_result: upstreamEvidence,
    }]);
    expect(partView.current_entry_sequence).toBe(leader.current_entry_sequence);
    expect(partView.current_entry_sequence).toBeGreaterThan(attempts[2]!.entry_sequence);
    expect(partView.current_results).toEqual([
      { check_id: check.uses, status: 'NOT_RUN', attempts: [] },
      { check_id: neverRun, status: 'NOT_RUN', attempts: [] },
    ]);
    expect(partView.previous_results).toEqual([]);
  });

  it('passes the parent machine check attempts as current results to a retried Team Leader part', async () => {
    const check = makeCheck(writeScript(3), 'required', 3);
    const part = { id: 'fix', title: 'Fix', instruction: 'Fix the source using the check evidence' };
    const step = makeStep('edit', {
      edit: true,
      teamLeader: { maxConcurrency: 1, timeoutMs: 10000, partEdit: true },
      machineChecks: [check],
      policyContents: [{ content: 'Use the check evidence.' }],
      rules: [makeRule('done', 'COMPLETE')],
    });
    engine = new WorkflowEngine({
      name: 'team-part-check-retry', maxSteps: 5, initialStep: step.name, steps: [step],
    }, cwd, 'Edit the source', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      structuredCaller: {
        decomposeTask: async (instruction, _limit, options) => {
          options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
          return { parts: [part] };
        },
        requestMoreParts: async (instruction, _results, _ids, options) => {
          options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
          return { done: true, reasoning: 'Part complete', cancelPartIds: [], parts: [] };
        },
        evaluateCondition: async () => { throw new Error('Unexpected condition evaluation'); },
        judgeStatus: async () => { throw new Error('Unexpected status judgment'); },
      },
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    expect((await engine.run()).status, lastAbortReason).toBe('completed');

    const { attempts } = readSummary();
    expect(attempts).toMatchObject([
      { step: step.name, check_id: check.uses, status: 'FAIL', attempt: 1 },
      { step: step.name, check_id: check.uses, status: 'FAIL', attempt: 2 },
      { step: step.name, check_id: check.uses, status: 'PASS', attempt: 3 },
    ]);
    const entrySequence = attempts[0]!.entry_sequence;
    expect(attempts.map((attempt) => attempt.entry_sequence)).toEqual([entrySequence, entrySequence, entrySequence]);

    const partViews = vi.mocked(runAgent).mock.calls
      .filter(([, prompt]) => prompt.includes(part.instruction))
      .map(([, prompt]) => instructionReviewView(prompt));
    expect(partViews.map((view) => view.current_entry_sequence)).toEqual([entrySequence, entrySequence, entrySequence]);
    expect(partViews[0]?.current_results).toEqual([{ check_id: check.uses, status: 'NOT_RUN', attempts: [] }]);

    const failures = attempts.slice(0, 2).map((attempt) => expect.objectContaining({
      stepName: step.name,
      entrySequence,
      status: 'FAIL',
      attempt: attempt.attempt,
      resultPath: attempt.result,
      inputPath: attempt.input,
      stdoutPath: attempt.stdout,
      stderrPath: attempt.stderr,
    }));
    for (const retry of [1, 2]) {
      expect(partViews[retry]?.current_results).toEqual([{
        check_id: check.uses, status: 'FAIL', attempts: failures.slice(0, retry), latest_result: failures[retry - 1],
      }]);
      expect(partViews[retry]?.upstream_results).toBeUndefined();
      expect(partViews[retry]?.previous_results).toEqual([]);
    }
  });

  it.each([
    { scenario: 'required exhaustion', check: () => makeRequiredAbortCheck('exhausted'), status: 'FAIL', aborts: true },
    { scenario: 'required ERROR', check: () => makeRequiredAbortCheck('error'), status: 'ERROR', aborts: true },
    { scenario: 'required PASS', check: () => makeCheck(writeScript(1)), status: 'PASS', aborts: false },
    { scenario: 'advisory FAIL', check: () => makeCheck(writeScript(99), 'advisory'), status: 'FAIL', aborts: false },
    {
      scenario: 'required exhaustion with continue',
      check: () => makeCheck(writeScript(99), 'required', 1, {}, 'continue'),
      status: 'FAIL',
      aborts: false,
    },
  ])('handles live Team Leader planning after a before-report check with $scenario', async ({ check, status, aborts }) => {
    const binding = check();
    const config = makeConfig(binding);
    config.steps[0]!.teamLeader = { maxConcurrency: 1, timeoutMs: 10000, partEdit: true };
    const store = new LiveInterventionFileStore(cwd, 'machine-checks');
    const liveInstruction = 'Add the follow-up part';
    const initialPart = { id: 'initial', title: 'Initial', instruction: 'Perform the initial change' };
    const followUpPart = { id: 'follow-up', title: 'Follow-up', instruction: 'Perform the follow-up change' };
    const requestMoreParts = vi.fn<StructuredCaller['requestMoreParts']>().mockImplementation(
      async (instruction, _results, _ids, options) => {
        options.onDispatch?.(undefined);
        return instruction.includes(liveInstruction)
          ? { done: false, reasoning: 'Follow the live instruction', cancelPartIds: [], parts: [followUpPart] }
          : { done: true, reasoning: 'Work complete', cancelPartIds: [], parts: [] };
      },
    );
    engine = new WorkflowEngine(config, cwd, 'Edit the source', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      liveIntervention: store,
      structuredCaller: {
        decomposeTask: async (instruction, _limit, options) => {
          options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
          options.onDispatch?.(undefined);
          return { parts: [initialPart], sessionId: 'leader-session' };
        },
        requestMoreParts,
        evaluateCondition: async () => { throw new Error('Unexpected condition evaluation'); },
        judgeStatus: async () => { throw new Error('Unexpected status judgment'); },
      },
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });
    const runCommand = machineCheckCommand.runCommandMachineCheck;
    const checkCommand = vi.spyOn(machineCheckCommand, 'runCommandMachineCheck').mockImplementationOnce(async (input) => {
      await store.issue(liveInstruction);
      return runCommand(input);
    });

    const state = await engine.run().finally(() => checkCommand.mockRestore());

    const expectedFeedback = aborts
      ? [[initialPart.id]]
      : [[initialPart.id], [initialPart.id], [initialPart.id, followUpPart.id]];
    const expectedParts = aborts ? [initialPart] : [initialPart, followUpPart];
    expect.soft(requestMoreParts.mock.calls.map(([, , ids]) => ids)).toEqual(expectedFeedback);
    expect.soft(vi.mocked(runAgent).mock.calls.map(([, prompt]) => prompt)).toEqual(
      expectedParts.map(({ instruction }) => expect.stringContaining(instruction)),
    );
    expect(state.status, abort.mock.calls[0]?.[1]).toBe(aborts ? 'aborted' : 'completed');
    const { attempts } = readSummary();
    expect(attempts[0]).toMatchObject({ check_id: binding.uses, status, attempt: 1 });
    expect(store.read()).toMatchObject({ issuedTotal: 1, deliveredSameSession: aborts ? 0 : 1 });
    if (aborts) {
      expect(attempts).toHaveLength(1);
      expect(abort).toHaveBeenCalledOnce();
      expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
      expect(state.lastOutput).toMatchObject({
        status: 'error', machineCheckAbort: true, error: abort.mock.calls[0]?.[1],
      });
      expect(state.stepOutputs.get(config.initialStep)).toEqual(state.lastOutput);
      expect(abort.mock.calls[0]?.[3]).toMatchObject({
        machineCheckEvidence: { status, attempt: 1, exhausted: status === 'FAIL', resultPath: attempts[0]!.result },
      });
      expect(runReportPhase).not.toHaveBeenCalled();
    } else {
      expect(requestMoreParts.mock.calls[1]?.[0]).toContain(liveInstruction);
      expect(runReportPhase).toHaveBeenCalledOnce();
    }
  });

  it('merges saved child evidence into a resumed workflow with parent evidence already loaded', async () => {
    const check = makeBuiltinCheck();
    const scope = vi.spyOn(reviewScope, 'createTaskReviewScopeResolver').mockReturnValue(() => ({
      kind: 'collected',
      repositoryRoot: cwd,
      paths: ['input.ts'],
      source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
    }));
    onTestFinished(() => { scope.mockRestore(); });
    const review = makeStep('child-review', {
      policyContents: [{ content: 'Review the check result.', machineCheckIds: [check.uses] }],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const childCheck = makeStep('child-check', {
      edit: true, machineChecks: [check], rules: [makeRule('done', review.name)],
    });
    const child = { ...makeCallableChild('child', childCheck), steps: [childCheck, review] };
    const call = makeCall(child.name);
    const parentCheck = makeStep('parent-check', {
      edit: true, machineChecks: [check], rules: [makeRule('done', call.name)],
    });
    const config: WorkflowConfig = {
      name: 'parent-check-resume', maxSteps: 10, initialStep: parentCheck.name, steps: [parentCheck, call],
    };
    const options = {
      projectCwd: cwd,
      provider: 'mock' as const,
      reportDirName: 'machine-checks',
      workflowCallResolver: () => child,
    };
    const runAgentNormally = vi.mocked(runAgent).getMockImplementation()!;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, agentOptions) => {
      if (persona === review.persona) throw new Error('Stop at the child reviewer');
      return runAgentNormally(persona, instruction, agentOptions);
    });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });
    engine = new WorkflowEngine(config, cwd, 'Implement and review', options);

    expect((await engine.run()).status).toBe('aborted');
    const resumePoint = engine.getResumePoint();
    expect(resumePoint?.stack.map(({ step }) => step)).toEqual([call.name, review.name]);
    const summary = readSummary();
    expect(summary.attempts.map(({ step }) => step)).toEqual([parentCheck.name, childCheck.name]);
    const [parentEvidence, childEvidence] = summary.attempts;
    const summaryPath = join(cwd, '.takt', 'runs', options.reportDirName, 'machine-checks', 'summary.json');
    cleanupWorkflowEngine(engine);

    // Expose the child history only after the parent has loaded its own evidence.
    writeFileSync(summaryPath, JSON.stringify({ ...summary, attempts: [parentEvidence] }));
    engine = new WorkflowEngine(config, cwd, 'Implement and review', {
      ...options, resumePoint, startStep: call.name,
    });
    writeFileSync(summaryPath, JSON.stringify(summary));
    vi.mocked(runAgent).mockClear().mockImplementation(runAgentNormally);
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });

    expect((await engine.run()).status, lastAbortReason).toBe('completed');
    expect(runAgent).toHaveBeenCalledTimes(1);
    const [persona, prompt] = vi.mocked(runAgent).mock.calls[0]!;
    expect(persona).toBe(review.persona);
    const view = instructionReviewView(prompt);
    const savedChildAttempt = expect.objectContaining({ resultPath: childEvidence!.result });
    expect(view.upstream_results).toEqual([{
      check_id: check.uses, status: 'PASS', attempts: [savedChildAttempt], latest_result: savedChildAttempt,
      verified_current_source: true,
      verified_source_extensions: expect.arrayContaining(['.ts']),
    }]);
    expect(view.previous_results).toEqual([expect.objectContaining({ resultPath: parentEvidence!.result })]);
  });

  it('resumes a child after a parent advisory check fails to save its summary', async () => {
    const check = makeCheck(writeScript(1), 'advisory');
    const review = makeStep('child-review', { rules: [makeRule('done', 'COMPLETE')] });
    const prepare = makeStep('child-prepare', { rules: [makeRule('done', review.name)] });
    const child = { ...makeCallableChild('child', prepare), steps: [prepare, review] };
    const advisory = makeStep('advisory', {
      edit: true, machineChecks: [check], rules: [makeRule('done', 'COMPLETE')],
    });
    const joinedReview = makeStep('joined-review', {
      policyContents: [{ content: 'Review the check result.', machineCheckIds: [check.uses] }],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const work = makeStep('work', {
      concurrency: 1,
      parallel: [advisory, makeCall(child.name)],
      rules: [makeRule('done', joinedReview.name)],
    });
    const config: WorkflowConfig = {
      name: 'advisory-child-resume', maxSteps: 10, initialStep: work.name, steps: [work, joinedReview],
    };
    const options = {
      projectCwd: cwd,
      provider: 'mock' as const,
      reportDirName: 'machine-checks',
      workflowCallResolver: () => child,
    };
    const runAgentNormally = vi.mocked(runAgent).getMockImplementation()!;
    let resumePoint: WorkflowResumePoint | undefined;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, agentOptions) => {
      if (persona === review.persona) {
        resumePoint = engine!.getResumePoint();
        throw new Error('Stop at the child reviewer');
      }
      return runAgentNormally(persona, instruction, agentOptions);
    });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });
    engine = new WorkflowEngine(config, cwd, 'Implement and review', options);
    expect((await engine.run()).status).toBe('aborted');
    expect(resumePoint?.stack.map(({ step }) => step)).toEqual([work.name, child.name, review.name]);
    cleanupWorkflowEngine(engine);
    vi.mocked(runAgent).mockClear().mockImplementation(runAgentNormally);

    const reportDirName = 'resumed-machine-checks';
    engine = new WorkflowEngine(config, cwd, 'Implement and review', {
      ...options, reportDirName, resumePoint, startStep: work.name,
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    const summaryPath = join(cwd, '.takt', 'runs', reportDirName, 'machine-checks', 'summary.json');
    mkdirSync(summaryPath, { recursive: true });

    expect((await engine.run()).status, lastAbortReason).toBe('completed');
    const prompts = vi.mocked(runAgent).mock.calls;
    expect(prompts.map(([persona]) => persona)).toEqual([advisory.persona, review.persona, joinedReview.persona]);
    const view = instructionReviewView(prompts[2]![1]);
    expect(view.upstream_results).toHaveLength(1);
    const upstream = view.upstream_results![0]!;
    expect(upstream.attempts).toHaveLength(1);
    expect(upstream.latest_result).toMatchObject({
      status: 'ERROR', enforcement: 'advisory', exitCode: 0, resultPath: expect.any(String),
    });
    expect(upstream.latest_result.summaryPath).toBeUndefined();
    expect(readResult(upstream.latest_result.resultPath!)).toMatchObject({ status: 'ERROR', exit_code: 0 });
  });

  it.each([
    { occurrence: 1, savedFormat: 'provenance' },
    { occurrence: 1, savedFormat: 'legacy sibling evidence' },
    { occurrence: 2, savedFormat: 'provenance' },
  ])(
    'isolates restored siblings of parallel occurrence $occurrence until the join with $savedFormat',
    async ({ occurrence, savedFormat }) => {
      const check = makeBuiltinCheck();
      const scope = vi.spyOn(reviewScope, 'createTaskReviewScopeResolver').mockReturnValue(() => ({
        kind: 'collected',
        repositoryRoot: cwd,
        paths: ['input.ts'],
        source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
      }));
      onTestFinished(() => { scope.mockRestore(); });
      const checkedStep = (name: string, next: string) => makeStep(name, {
        edit: true, machineChecks: [check], rules: [makeRule('done', next)],
      });
      const review = makeStep('branch-review', {
        policyContents: [{ content: 'Review the check result.', machineCheckIds: [check.uses] }],
        rules: [makeRule('done', 'COMPLETE')],
      });
      const joinedReview = makeStep('joined-review', {
        policyContents: review.policyContents,
        rules: [makeRule('done', 'COMPLETE'), makeRule('another round', 'work')],
      });
      const own = checkedStep('own-check', review.name);
      const sibling = checkedStep('sibling-check', 'COMPLETE');
      const setup = checkedStep('shared-check', 'work');
      const child = { ...makeCallableChild('review-branch', own), steps: [own, review] };
      const config: WorkflowConfig = {
        name: 'parallel-check-resume',
        maxSteps: 20,
        initialStep: setup.name,
        steps: [
          setup,
          makeStep('work', {
            concurrency: 1,
            parallel: [sibling, makeCall(child.name)],
            rules: [makeRule('done', joinedReview.name)],
          }),
          joinedReview,
        ],
      };
      const options = {
        projectCwd: cwd,
        provider: 'mock' as const,
        reportDirName: 'machine-checks',
        workflowCallResolver: () => child,
      };
      const runAgentNormally = vi.mocked(runAgent).getMockImplementation()!;
      let resumePoint: WorkflowResumePoint | undefined;
      vi.mocked(runAgent).mockImplementation(async (persona, instruction, agentOptions) => {
        if (persona === review.persona && engine!.getResumePoint()?.stack[0]?.occurrence === occurrence) {
          resumePoint = engine!.getResumePoint();
          throw new Error('Stop at the branch reviewer');
        }
        return runAgentNormally(persona, instruction, agentOptions);
      });
      mockRuleEvaluation.mockImplementation((step) => ({
        index: step.name === joinedReview.name && occurrence === 2 ? 1 : 0,
        method: 'auto_select',
      }));
      engine = new WorkflowEngine(config, cwd, 'Implement and review', options);

      expect((await engine.run()).status).toBe('aborted');
      expect(resumePoint?.stack.map(({ step }) => step)).toEqual(['work', child.name, review.name]);
      expect(resumePoint?.stack[0]?.occurrence).toBe(occurrence);
      const summary = readSummary();
      const completedRoundSteps = occurrence === 2 ? [sibling.name, own.name] : [];
      expect(summary.attempts.map(({ step }) => step)).toEqual([
        setup.name, ...completedRoundSteps, sibling.name, own.name,
      ]);
      const preResumeResultPaths = summary.attempts.map(({ result }) => result);
      const completedResults = summary.attempts.slice(0, -2);
      const [originalSibling, ownResult] = summary.attempts.slice(-2);
      if (savedFormat === 'legacy sibling evidence') {
        const { branch_ancestry: _branchAncestry, ...legacyAttempt } = originalSibling!;
        const summaryPath = join(cwd, '.takt', 'runs', options.reportDirName, 'machine-checks', 'summary.json');
        writeFileSync(summaryPath, JSON.stringify({
          ...summary, attempts: [...completedResults, legacyAttempt, ownResult],
        }));
      }
      cleanupWorkflowEngine(engine);
      vi.mocked(runAgent).mockClear().mockImplementation(runAgentNormally);
      mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });
      engine = new WorkflowEngine(config, cwd, 'Implement and review', {
        ...options, resumePoint, startStep: 'work',
      });
      engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });

      expect((await engine.run()).status, lastAbortReason).toBe('completed');
      const prompts = vi.mocked(runAgent).mock.calls;
      const branch = instructionReviewView(prompts.find(([persona]) => persona === review.persona)![1]);
      const joined = instructionReviewView(prompts.find(([persona]) => persona === joinedReview.persona)![1]);
      expect(branch.current_results).toEqual([{ check_id: check.uses, status: 'NOT_RUN', attempts: [] }]);
      expect(branch.upstream_results).toMatchObject([{
        attempts: [{ resultPath: ownResult!.result }], latest_result: { resultPath: ownResult!.result },
      }]);
      expect(branch.previous_results).toEqual(completedResults.map(({ result }) => (
        expect.objectContaining({ resultPath: result })
      )));
      const joinedAttempts = [
        ...(joined.upstream_results ?? []).flatMap(({ attempts }) => attempts),
        ...joined.previous_results,
      ];
      const joinedResultPaths = joinedAttempts.map(({ resultPath }) => resultPath);
      for (const resultPath of preResumeResultPaths) {
        expect(joinedResultPaths.filter((joinedPath) => joinedPath === resultPath)).toEqual([resultPath]);
      }
      // A sibling runs again on resume and saves another attempt before the join.
      const savedResultPaths = readSummary().attempts.map(({ result }) => result);
      expect(joinedResultPaths.sort()).toEqual(savedResultPaths.sort());
      expect(new Set(savedResultPaths).size).toBe(savedResultPaths.length);
    },
  );

  it('checks edits introduced during builtin dynamic reimplementation before completing', async () => {
    const config = loadWorkflowFromFile(
      join(getBuiltinWorkflowsDir('en'), 'development-implement-dynamic.yaml'),
      cwd,
    );
    engine = new WorkflowEngine(config, cwd, 'Edit the source', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      selectorProvider: { provider: 'mock', model: undefined },
      selectorGitCommandRunner: new GitSelectorCommandRunner(),
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    vi.mocked(runAgent).mockImplementation(async (persona, task, options) => {
      if (options?.outputSchema !== undefined) {
        return makeResponse({ persona, structuredOutput: { selected_ids: [], rationale: 'No extra facets needed' } });
      }
      options?.onPromptResolved?.({ systemPrompt: '', userInstruction: task });
      return makeResponse({ persona, content: 'done' });
    });
    vi.mocked(runReportPhase).mockImplementation(async (step, _iteration, context, onReportWritten) => {
      for (const report of step.outputContracts ?? []) {
        writePhaseReportFixture(context, report.name, 'Recorded implementation');
        onReportWritten?.(report.name);
      }
    });
    const reimplementRuleIndex = config.steps[0]!.rules!.findIndex((rule) => rule.next === 'reimplement');
    mockRuleEvaluation
      .mockReturnValueOnce({ index: reimplementRuleIndex, method: 'auto_select' })
      .mockReturnValueOnce({ index: 0, method: 'auto_select' });
    engine.on('step:start', (step) => {
      if (step.name !== 'reimplement') return;
      writeFileSync(join(cwd, 'input.ts'), `
export function run(input: string, format?: string): void {
  if (format !== undefined) processFile(input, { format });
  else processFile(input);
  try { processFile(input); } catch {}
}
`);
    });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(readSummary().attempts).toMatchObject([
      { step: 'implement', check_id: 'ai-antipattern/redundant-optional-call', status: 'PASS' },
      { step: 'implement', check_id: 'ai-antipattern/empty-catch', status: 'PASS' },
      { step: 'reimplement', check_id: 'ai-antipattern/redundant-optional-call', status: 'FAIL', enforcement: 'advisory' },
      { step: 'reimplement', check_id: 'ai-antipattern/empty-catch', status: 'FAIL', enforcement: 'advisory' },
    ]);
  });

  it.each([
    {
      change: 'removing the block comment around an empty catch',
      before: '/*\ntry { run() } catch {}\n*/\n',
      after: 'try { run() } catch {}\n',
      status: 'FAIL',
      findingLines: [1],
    },
    {
      change: 'adding a line outside a block comment that contains an empty catch example',
      before: '/*\ntry { run() } catch {}\n*/\n',
      after: '/*\ntry { run() } catch {}\n*/\nconst limit = 2;\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'reattaching an unchanged catch line to a new try',
      before: 'try {\n  oldWork();\n} catch {}\n',
      after: 'try {\n  oldWork();\n} finally {\n  cleanup();\n}\ntry {\n  newWork();\n} catch {}\n',
      status: 'FAIL',
      findingLines: [8],
    },
    {
      change: 'an unrelated insertion before an existing empty catch',
      before: 'try { run() } catch {}\n',
      after: 'const limit = 2;\ntry { run() } catch {}\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'changing only a constant on the line before an existing try',
      before: 'export const limit = 1;\ntry {\n  run();\n} catch {}\n',
      after: 'export const limit = 2;\ntry {\n  run();\n} catch {}\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'changing only a constant on the same line as an existing try',
      before: 'export const limit = 1; try {\n  run();\n} catch {}\n',
      after: 'export const limit = 2; try {\n  run();\n} catch {}\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'changing only the preceding constant on a line with an empty catch',
      before: "const low = 1; try { JSON.parse('0'); } catch {} const high = 3;\n",
      after: "const low = 2; try { JSON.parse('0'); } catch {} const high = 3;\n",
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'changing constants on both sides of an empty catch on the same line',
      before: "const low = 1; try { JSON.parse('0'); } catch {} const high = 3;\n",
      after: "const low = 2; try { JSON.parse('0'); } catch {} const high = 4;\n",
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'swapping constant values around an otherwise unchanged try/catch',
      before: 'const low = 1; try { run(); } catch {} const high = 2;\n',
      after: 'const low = 2; try { run(); } catch {} const high = 1;\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'changing a constant on the try line with a CRLF base and LF current source',
      before: 'export const limit = 1; try {\r\n  run();\r\n} catch {}\r\n',
      after: 'export const limit = 2; try {\n  run();\n} catch {}\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'adding a catch after a valid comparison source with an existing catch',
      before: 'try {\n  run();\n} catch {}\nconst limit = 1;\n',
      after: 'try {\n  run();\n} catch {}\nconst limit = 2;\ntry { runOther(); } catch {}\n',
      status: 'FAIL',
      findingLines: [5],
    },
    {
      change: 'adding a catch next to an unchanged try/catch within a replacement hunk',
      before: 'try { oldWork(); } catch {} const limit = 3;\n',
      after: 'try { oldWork(); } catch {} try { newWork();\n} catch {} const limit = 3;\n',
      status: 'FAIL',
      findingLines: [2],
    },
    {
      change: 'adding a catch while fixing a separate syntax error in the comparison source',
      before: 'try {\n  run();\n} catch {}\nconst limit = ;\n',
      after: 'try {\n  run();\n} catch {}\nconst limit = 2;\ntry { runOther(); } catch {}\n',
      status: 'FAIL',
      findingLines: [5],
    },
    {
      change: 'repairing a syntax error inside the owner of an empty catch',
      before: 'try {\n  run( ;\n} catch {}\n',
      after: 'try {\n  run();\n} catch {}\n',
      status: 'FAIL',
      findingLines: [3],
    },
    {
      change: 'introducing a syntax error in the current source',
      before: 'try {\n  run();\n} catch {}\nconst limit = ;\n',
      after: 'try {\n  run();\n} catch {}\nconst limit = 2;\ntry { runOther(); } catch {\n',
      status: 'ERROR',
      findingLines: [],
    },
    {
      change: 'deleting the last comment from a multiline catch',
      before: 'try { run() } catch {\n  // best effort\n}\n',
      after: 'try { run() } catch {\n}\n',
      status: 'FAIL',
      findingLines: [1],
    },
    {
      change: 'moving a try/catch after other declarations',
      before: 'try { run() } catch {}\nconst limit = 2;\nconst mode = "safe";\nconst enabled = true;\n',
      after: 'const limit = 2;\nconst mode = "safe";\nconst enabled = true;\ntry { run() } catch {}\n',
      status: 'FAIL',
      findingLines: [4],
    },
    {
      change: 'moving a try/catch past a declaration within the same line',
      before: 'try { run(); } catch {} const limit = 2;\n',
      after: 'const limit = 2; try { run(); } catch {}\n',
      status: 'FAIL',
      findingLines: [1],
    },
    {
      change: 'swapping signed initializers on either side of the existing catch',
      before: 'const low = -1; try { run(); } catch {} const high = +2;\n',
      after: 'const low = +2; try { run(); } catch {} const high = -1;\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'reusing a signed initializer in a different declaration',
      before: 'const low = 0; try { run(); } catch {} const high = -1;\n',
      after: 'const low = -1; try { run(); } catch {} const high = 2;\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'adding an empty catch with the same try body inside a new block',
      before: 'try { run(); } catch {} const limit = 1;\n',
      after: 'try { run(); } catch {}\nif (retry) { try { run(); } catch {} }\nconst limit = 1;\n',
      status: 'FAIL',
      findingLines: [2],
    },
    {
      change: 'adding a try/finally with the same try body on the same line',
      before: 'try { run(); } catch {}\n',
      after: 'try { run(); } catch {} try { run(); } finally { cleanup(); }\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'adding an identical empty catch in the same statement list',
      before: 'try { run(); } catch {}\n',
      after: 'try { run(); } catch {} try { run(); } catch {}\n',
      status: 'FAIL',
      findingLines: [1],
    },
    {
      change: 'adding a function with a non-empty catch and the same try body',
      before: 'function original() { try { work(); } catch {} }\n',
      after: 'function original() { try { work(); } catch {} } function added() { try { work(); } catch { recover(); } }\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'moving a catch past a renamed declaration on the same line',
      before: 'try { run(); } catch {} const limit = 2;\n',
      after: 'const threshold = 3; try { run(); } catch {}\n',
      status: 'FAIL',
      findingLines: [1],
    },
    {
      change: 'moving a catch into another function',
      before: 'function first() { beforeFirst();\n  try { run(); } catch {}\n}\nfunction second() { beforeSecond(); }\n',
      after: 'function first() { beforeFirst(); }\nfunction second() { beforeSecond();\n  try { run(); } catch {}\n}\n',
      status: 'FAIL',
      findingLines: [3],
    },
    {
      change: 'moving a catch outside its enclosing block',
      before: 'if (enabled) { try { run(); } catch {} }\n',
      after: 'if (enabled) {} try { run(); } catch {}\n',
      status: 'FAIL',
      findingLines: [1],
    },
    {
      change: 'changing initializers inside array callbacks',
      before: 'const handlers = [\n  () => { const low = 1; try { readLow(low); } catch {} },\n  () => { const high = 3; try { readHigh(high); } catch {} },\n];\n',
      after: 'const handlers = [\n  () => { const low = 2; try { readLow(low); } catch {} },\n  () => { const high = 4; try { readHigh(high); } catch {} },\n];\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'changing initializers around two identical try statements on the same line',
      before: 'const low = 1; try { run(); } catch {} try { run(); } catch {} const high = 3;\n',
      after: 'const low = 10; try { run(); } catch {} try { run(); } catch {} const high = 4;\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'renaming a binding in an enclosing condition on the same line',
      before: 'const enabled = true; if (enabled) { try { run(); } catch {} }\n',
      after: 'const isEnabled = true; if (isEnabled) { try { run(); } catch {} }\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'changing initializers inside sibling if statements with the same condition',
      before: 'if (enabled) { const low = 1; try { run(); } catch {} }\nif (enabled) { const high = 2; work(); }\n',
      after: 'if (enabled) { const low = 3; try { run(); } catch {} }\nif (enabled) { const high = 4; work(); }\n',
      status: 'PASS',
      findingLines: [],
    },
    {
      change: 'inserting an identical empty catch before a statement with edited call arguments',
      before: 'prepare(); try { run(); } catch {} finish();\n',
      after: 'try { run(); } catch {}\nprepare(1); try { run(); } catch {} finish();\n',
      status: 'FAIL',
      findingLines: [1],
    },
    {
      change: 'renaming the preceding declaration and adding an identical empty catch on the same line',
      before: 'const a = 1; try { run(); } catch {}\n',
      after: 'const longer = 1; try { run(); } catch {} try { run(); } catch {}\n',
      status: 'FAIL',
      findingLines: [1],
    },
    {
      change: 'appending an identical empty catch after changing an initializer to 10',
      before: 'const limit = 1; try { run(); } catch {}\n',
      after: 'const limit = 10; try { run(); } catch {}\ntry { run(); } catch {}\n',
      status: 'FAIL',
      findingLines: [2],
    },
    {
      change: 'appending an identical empty catch after changing an initializer to 100',
      before: 'const limit = 1; try { run(); } catch {}\n',
      after: 'const limit = 100; try { run(); } catch {}\ntry { run(); } catch {}\n',
      status: 'FAIL',
      findingLines: [2],
    },
    {
      change: 'moving a catch past a renamed declaration changed to let',
      before: 'try { run(); } catch {} const limit = 2;\n',
      after: 'let threshold = 3; try { run(); } catch {}\n',
      status: 'FAIL',
      findingLines: [1],
    },
    {
      change: 'moving a catch past a declaration with an added binding',
      before: 'try { run(); } catch {} const limit = 2;\n',
      after: 'const limit = 3, enabled = true; try { run(); } catch {}\n',
      status: 'FAIL',
      findingLines: [1],
    },
    {
      change: 'appending a nonempty catch with the same try body',
      before: 'try { run(); } catch {}\n',
      after: 'try { run(); } catch {} try { run(); } catch { recover(); }\n',
      status: 'PASS',
      findingLines: [],
    },
  ])('records $status for $change', async ({ before, after, status, findingLines }) => {
    vi.stubEnv('GIT_DIFF_OPTS', '--unified=99');
    const file = 'input.ts';
    writeFileSync(join(cwd, file), before);
    git('-c', 'core.autocrlf=false', 'add', file);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'seed catch fixture');
    expect(git('show', `HEAD:${file}`)).toBe(before);
    const workflowPath = join(cwd, 'workflow.yaml');
    writeFileSync(workflowPath, `
name: empty-catch-diff
steps:
  - name: edit
    required_permission_mode: edit
    instruction: Edit the source.
    output_contracts:
      report: [{name: edit.md, format: Describe the edit.}]
    rules: [{condition: done, next: review}]
  - name: review
    required_permission_mode: readonly
    instruction: Review the change.
    rules: [{condition: done, next: COMPLETE}]
`);
    engine = new WorkflowEngine(loadWorkflowFromFile(workflowPath, cwd), cwd, 'Edit and review the source', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    engine.on('step:start', (step) => {
      if (step.name === 'edit') writeFileSync(join(cwd, file), after);
    });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    expect((await engine.run()).status, lastAbortReason).toBe('completed');
    const { attempts } = readSummary();
    const checkId = 'ai-antipattern/empty-catch';
    expect(attempts).toMatchObject([{ check_id: checkId, step: 'edit', status, enforcement: 'advisory', attempt: 1 }]);
    const resultPath = attempts[0]!.result;
    const findings = findingLines.map((line) => ({ path: file, line, message: expect.stringMatching(/empty catch/i) }));
    const result = readResult(resultPath);
    expect(result).toMatchObject({ status, findings });
    const [, review] = vi.mocked(runAgent).mock.calls.map(([, prompt]) => prompt);
    if (status === 'ERROR') {
      expect(result).toMatchObject({ error: { message: expect.stringMatching(/parse.*input\.ts/i) } });
      expect(findMachineCheckReviewResultsBlock(review!)).toBeUndefined();
    } else {
      expect(instructionReviewView(review!).upstream_results).toMatchObject([{
        check_id: checkId,
        status,
        latest_result: { stepName: 'edit', resultPath, findings: result.findings },
      }]);
    }
  });

  it('reports PR-introduced empty catches at their positions after local edits', async () => {
    const file = 'input.ts';
    const base = 'try { legacy() } catch {}\nexport const value = 1;\n';
    const addedCatch = 'try { updated() } catch {}\n';
    writeFileSync(join(cwd, file), base);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'seed PR base');
    git('checkout', '-qb', 'feature');
    writeFileSync(join(cwd, file), `${base}${addedCatch}`);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'add PR catch');
    writeFileSync(join(cwd, file), `// Local edit\n${base}${addedCatch}`);
    const check = new MachineCheckRegistry({ projectRoot: cwd, customCommandsAllowed: false }).resolve({
      uses: 'ai-antipattern/empty-catch', enforcement: 'advisory',
    });
    const getReviewScope = reviewScope.createTaskReviewScopeResolver({
      getCwd: () => cwd,
      getPrContext: () => ({
        source: 'pr_review', prNumber: 1, baseBranch: 'main', headBranch: 'feature',
        baseBranchSource: 'pull_request', baseDiffRef: 'refs/heads/main', headDiffRef: 'refs/heads/feature',
      }),
    });
    const runRoot = join(cwd, '.takt', 'runs', 'machine-checks');
    const attempts = new MachineCheckAttemptTracker();
    const result = await runMachineChecks({
      machineChecks: [check], projectRoot: cwd, runRoot, getReviewScope, attempts,
      entry: attempts.beginStep('edit', 'edit'), evidenceHistory: [],
    });

    expect(result).toMatchObject({ ok: true, evidence: [{ status: 'FAIL' }] });
    const [attempt] = readSummary().attempts;
    expect(readResult(attempt!.result)).toMatchObject({
      findings: [{ path: file, line: 4, message: expect.stringMatching(/empty catch/i) }],
    });
  });

  it.each(['source', 'comparison base'] as const)('keeps the required empty catch pass as history when the %s changes', async (change) => {
    const path = join(cwd, 'input.ts');
    const existingCatch = 'try { run() } catch {}\n';
    const unchangedSource = `export const value = 2;\n${existingCatch}`;
    if (change === 'comparison base') {
      writeFileSync(path, `export const value = 1;\n${existingCatch}`);
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'seed comparison base');
      writeFileSync(path, unchangedSource);
    }
    const check = new MachineCheckRegistry({ projectRoot: cwd, customCommandsAllowed: false }).resolve({
      uses: 'ai-antipattern/empty-catch', enforcement: 'required',
    });
    const policy = { content: 'Review the check result.', machineCheckIds: [check.uses] };
    const steps = [
      makeStep('check', { edit: true, machineChecks: [check], rules: [makeRule('done', 'review-before')] }),
      makeStep('review-before', { edit: false, policyContents: [policy], rules: [makeRule('done', 'revise')] }),
      makeStep('revise', { edit: true, rules: [makeRule('done', 'review-after')] }),
      makeStep('review-after', { edit: false, policyContents: [policy], rules: [makeRule('done', 'COMPLETE')] }),
    ];
    engine = new WorkflowEngine({
      name: 'empty-catch-source-freshness', initialStep: 'check', maxSteps: 4, steps,
    }, cwd, 'Implement and review', { projectCwd: cwd, provider: 'mock', reportDirName: 'machine-checks' });
    engine.on('step:start', (step) => {
      if (step.name !== 'revise') return;
      if (change === 'comparison base') {
        writeFileSync(path, 'export const value = 1;\n');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'advance comparison base');
        writeFileSync(path, unchangedSource);
      } else {
        writeFileSync(path, existingCatch, { flag: 'a' });
      }
    });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    expect((await engine.run()).status).toBe('completed');
    const { attempts } = readSummary();
    expect(attempts).toMatchObject([{ check_id: check.uses, status: 'PASS' }]);
    expect(readMachineCheckEvidenceHistory({ runRoot: join(cwd, '.takt', 'runs', 'machine-checks'), projectRoot: cwd }))
      .toMatchObject([{ status: 'PASS', sourceFingerprintUsesTaskDiff: true }]);
    const [, before, , after] = vi.mocked(runAgent).mock.calls.map(([, prompt]) => prompt);
    const initialResult = instructionReviewView(before!).upstream_results?.[0];
    const historicalResult = instructionReviewView(after!).upstream_results?.[0];
    expect(initialResult).toMatchObject({
      check_id: check.uses, status: 'PASS', verified_current_source: true,
      latest_result: { resultPath: attempts[0]!.result },
    });
    expect(historicalResult).toMatchObject({
      check_id: check.uses, status: 'PASS', latest_result: { resultPath: attempts[0]!.result },
    });
    expect(historicalResult).not.toHaveProperty('verified_current_source');
  });

  it('passes the required builtin AST check with a source-suffixed gitlink directory', async () => {
    const head = git('rev-parse', 'HEAD').trim();
    const submodulePath = 'vendor.ts';
    mkdirSync(join(cwd, submodulePath));
    git('update-index', '--add', '--cacheinfo', `160000,${head},${submodulePath}`);
    createEngine(makeBuiltinCheck());
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    const { attempts } = readSummary();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.status).toBe('PASS');
    expect(JSON.parse(readFileSync(join(cwd, attempts[0]!.input), 'utf8'))).toMatchObject({
      changed_files: expect.arrayContaining([submodulePath, 'input.ts']),
    });
  });

  it('requires complete current sources when a changed file is outside a sparse checkout', async () => {
    const check = makeBuiltinCheck();
    const runRoot = join(cwd, '.takt', 'runs', 'machine-checks');
    git('checkout', '-qb', 'feature');
    createEngine(check);
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });
    expect((await engine!.run()).status, lastAbortReason).toBe('completed');
    const evidence = readMachineCheckEvidenceHistory({ runRoot, projectRoot: cwd });
    expect(evidence).toEqual([expect.objectContaining({ status: 'PASS', sourceFingerprint: expect.any(String) })]);
    cleanupWorkflowEngine(engine!);

    const omittedSource = 'omitted/violation.ts';
    mkdirSync(join(cwd, 'omitted'));
    writeFileSync(join(cwd, omittedSource), 'if (opt) f(a, {opt}); else f(a);\n');
    git('add', omittedSource);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'add changed source');
    git('sparse-checkout', 'set', '--cone', '--sparse-index', 'included');
    expect(existsSync(join(cwd, omittedSource))).toBe(false);
    const reviewStep = makeStep('review');
    const getReviewScope = reviewScope.createTaskReviewScopeResolver({ getCwd: () => cwd, getPrContext: () => undefined });
    const scope = getReviewScope();
    expect(scope).toMatchObject({ paths: expect.arrayContaining(['input.ts', omittedSource]) });

    const review = instructionReviewView(renderMachineCheckReviewResults({
      step: reviewStep, entrySequence: 2, evidence, directiveCheckIds: [check.uses], reviewScope: scope,
    }));
    expect(review.upstream_results).toEqual([{
      check_id: check.uses, status: 'PASS', attempts: [expect.objectContaining({ status: 'PASS' })],
      latest_result: expect.objectContaining({ status: 'PASS' }),
    }]);

    createEngine(check);
    const state = await engine!.run();

    expect(state.status).toBe('aborted');
    expect(readSummary().attempts.at(-1)).toMatchObject({ status: 'ERROR' });
    expect(readSummary().attempts.at(-1)).not.toHaveProperty('source_fingerprint');
    expect(lastAbortReason).toContain(omittedSource);
  });

  it.each(['unstaged', 'staged', 'committed'])('skips a %s source deletion in a required builtin check', async (kind) => {
    const deletedSource = 'deleted.ts';
    writeFileSync(join(cwd, deletedSource), 'if (opt) f(a, {opt}); else f(a);\n');
    git('add', deletedSource);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'add source');
    git('checkout', '-qb', 'feature');
    rmSync(join(cwd, deletedSource));
    if (kind !== 'unstaged') git('add', deletedSource);
    if (kind === 'committed') {
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'delete source');
    }
    createEngine(makeBuiltinCheck());
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    const [attempt] = readSummary().attempts;
    expect(attempt).toMatchObject({ status: 'PASS', source_fingerprint: expect.any(String) });
    expect(readResult(attempt!.input).changed_files).toEqual(expect.arrayContaining([deletedSource, 'input.ts']));
  });

  describe.each([
    { encoding: 'UTF-16LE', bom: [0xff, 0xfe] },
    { encoding: 'UTF-16BE', bom: [0xfe, 0xff] },
  ])('required builtin check with $encoding source', ({ encoding, bom }) => {
    it.each([
      { status: 'PASS', sourceText: 'export const label = "日本語";\n' },
      { status: 'FAIL', sourceText: 'export const label = "日本語";\nif (opt) f(a, {opt}); else f(a);\n' },
    ] as const)('records $status after decoding the source', async ({ status, sourceText }) => {
      const source = Buffer.from(sourceText, 'utf16le');
      writeFileSync(join(cwd, 'input.ts'), Buffer.concat([Buffer.from(bom), encoding === 'UTF-16BE' ? source.swap16() : source]));
      createEngine(makeBuiltinCheck());
      mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

      const state = await engine!.run();

      const { attempts } = readSummary();
      expect(attempts).toHaveLength(1);
      const [attempt] = attempts;
      if (status === 'PASS') {
        expect(state.status, lastAbortReason).toBe('completed');
        expect(attempt).toMatchObject({ status, source_fingerprint: expect.any(String) });
      } else {
        expect(state.status).toBe('aborted');
        expect(attempt).toMatchObject({ status, exhausted: true });
        expect(readResult(attempt!.result)).toMatchObject({
          status,
          findings: [expect.objectContaining({ path: 'input.ts', line: 2 })],
        });
      }
    });
  });

  it.skipIf(process.platform === 'win32')('rejects a source path resolving to a directory outside the repository', async () => {
    const outsideDirectory = mkdtempSync(join(tmpdir(), 'takt-machine-check-source-'));
    externalRoots.push(outsideDirectory);
    symlinkSync(outsideDirectory, join(cwd, 'outside.ts'), 'dir');
    createEngine(makeBuiltinCheck());

    const state = await engine!.run();

    expect(state.status).toBe('aborted');
    expect(readSummary().attempts[0]?.status).toBe('ERROR');
    expect(lastAbortReason).toMatch(/inside the repository.*outside\.ts/);
  });

  it('interrupts without saving evidence when scope resolution is aborted', async () => {
    const controller = new AbortController();
    const check = makeBuiltinCheck();
    let phase1Completed = false;
    vi.mocked(runAgent).mockImplementation(async (_persona, _task, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: 'Edit the source' });
      phase1Completed = true;
      return makeResponse({ persona: 'edit', content: 'done' });
    });
    const createResolver = reviewScope.createTaskReviewScopeResolver;
    const scopeSpy = vi.spyOn(reviewScope, 'createTaskReviewScopeResolver').mockImplementation((deps) => {
      const resolve = createResolver(deps);
      return () => {
        const scope = resolve();
        if (phase1Completed && !controller.signal.aborted) controller.abort(new Error('cancelled'));
        return scope;
      };
    });
    createEngine(check, controller.signal);
    const abort = vi.fn();
    engine!.on('workflow:abort', abort);

    const state = await engine!.run().finally(() => {
      scopeSpy.mockRestore();
    });

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort.mock.calls[0]?.[2]).toBe('interrupt');
    expectInterruptedAttemptWithoutEvidence(check, false);
  });

  it('interrupts before saving input when applicability evaluation is aborted', async () => {
    const controller = new AbortController();
    const check = makeBuiltinCheck();
    const evaluate = machineCheckApplicability.evaluateMachineCheckApplicability;
    const applicabilitySpy = vi.spyOn(machineCheckApplicability, 'evaluateMachineCheckApplicability').mockImplementationOnce((...args) => {
      controller.abort(new Error('cancelled'));
      return evaluate(...args);
    });
    createEngine(check, controller.signal);
    const abort = vi.fn();
    engine!.on('workflow:abort', abort);

    const state = await engine!.run().finally(() => {
      applicabilitySpy.mockRestore();
    });

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort.mock.calls[0]?.[2]).toBe('interrupt');
    expectInterruptedAttemptWithoutEvidence(check, false);
  });

  it('interrupts without saving evidence when builtin execution is aborted', async () => {
    const controller = new AbortController();
    const check = makeBuiltinCheck();
    const builtinSpy = vi.spyOn(builtinMachineCheck, 'runBuiltinMachineCheck').mockImplementationOnce(async () => {
      controller.abort(new Error('cancelled'));
      return { findings: [], sourceFingerprint: undefined };
    });
    createEngine(check, controller.signal);
    const abort = vi.fn();
    engine!.on('workflow:abort', abort);

    const state = await engine!.run().finally(() => {
      builtinSpy.mockRestore();
    });

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort.mock.calls[0]?.[2]).toBe('interrupt');
    expectInterruptedAttemptWithoutEvidence(check, true);
  });

  it('records NOT_APPLICABLE separately and does not execute the command', async () => {
    const check = makeCheck(writeScript(1), 'required', 1, { changedFiles: { any: ['**/*.py'] } });
    createEngine(check);
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(existsSync(join(cwd, '.takt', 'check-count'))).toBe(false);
    expect(vi.mocked(runReportPhase).mock.calls[0]?.[2].machineCheckEvidence).toEqual([
      expect.objectContaining({ status: 'NOT_APPLICABLE', findings: [] }),
    ]);
  });

  it('retains directive IDs from every policy when the instruction snapshot merges them', async () => {
    const workflowRule = 'Use {example} as a placeholder in the report.';
    const review = makeStep('review', {
      policyContents: [
        { content: 'First policy', machineCheckIds: ['custom/first-policy'] },
        { content: 'Second policy', machineCheckIds: ['custom/second-policy'] },
      ],
      rules: [makeRule('done', 'COMPLETE')],
    });
    engine = new WorkflowEngine({
      name: 'machine-check-merged-policy-directives',
      maxSteps: 3,
      initialStep: review.name,
      steps: [review],
      allStepsRules: [{ ref: 'report-placeholder', position: 'before_instruction', content: workflowRule }],
    }, cwd, 'Review merged policies', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });
    let instruction = '';
    vi.mocked(runAgent).mockImplementation(async (persona, task, options) => {
      instruction = task;
      options?.onPromptResolved?.({ systemPrompt: '', userInstruction: task });
      return makeResponse({ persona, content: 'done' });
    });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(instruction).toContain(workflowRule);
    expect(instructionReviewView(instruction).current_results).toEqual([
      expect.objectContaining({ check_id: 'custom/first-policy', status: 'NOT_RUN', attempts: [] }),
      expect.objectContaining({ check_id: 'custom/second-policy', status: 'NOT_RUN', attempts: [] }),
    ]);
  });

  it('masks the ID in a previously expanded dynamic policy snapshot', async () => {
    const secret = 'fixture-selected-policy-secret';
    const uses = `project/${secret}`;
    const alias = machineCheckOpaqueId(machineCheckIdFingerprint(uses));
    const fixedPolicy = 'Review the source.\n'.repeat(120);
    const policy = { content: `### Machine check coordination: ${uses}`, machineCheckIds: [uses] };
    const runPaths = buildRunPaths(cwd, 'machine-checks');
    const originalSecrets = getExecutionSecrets();
    onTestFinished(() => setExecutionSecrets(originalSecrets));
    setExecutionSecrets([...originalSecrets, secret]);
    reserveMachineCheckAttempt({
      runRoot: runPaths.runRootAbs, projectRoot: cwd, stepName: 'edit', uses, artifactSequence: 1, entrySequence: 1,
    });
    setExecutionSecrets(originalSecrets);

    const review = makeStep('review', {
      policyContents: [{ content: fixedPolicy }],
      dynamicFacets: { pool: 'review-checks' },
      rules: [makeRule('done', 'COMPLETE')],
    });
    engine = new WorkflowEngine({
      name: 'dynamic-machine-check-policy-snapshot',
      maxSteps: 3,
      initialStep: review.name,
      steps: [review],
      facetPools: {
        'review-checks': {
          name: 'review-checks',
          source: 'inline',
          candidates: [{
            id: 'selected', description: 'Selected review policy', policyRefs: [], knowledgeRefs: [],
            resolvedPolicyContents: [policy], resolvedKnowledgeContents: [],
          }],
        },
      },
    }, cwd, 'Review dynamic checks', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      selectorProvider: { provider: 'mock', model: undefined },
      selectorGitCommandRunner: new GitSelectorCommandRunner(),
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('completed');
    const phase1Call = vi.mocked(runAgent).mock.calls.find(
      ([persona, , options]) => persona === review.persona && options?.executionPhase === 1,
    );
    const [snapshotName, ...otherSnapshots] = readdirSync(runPaths.contextPolicyAbs);
    expect(snapshotName).toBeDefined();
    expect(otherSnapshots).toEqual([]);
    expect(phase1Call?.[1]).toContain(join(runPaths.contextPolicyRel, snapshotName!));
    expect(instructionReviewView(phase1Call![1]).current_results).toContainEqual({
      check_id: alias, status: 'NOT_RUN', attempts: [],
    });
    const snapshot = readFileSync(join(runPaths.contextPolicyAbs, snapshotName!), 'utf8');
    expect(snapshot).toContain(fixedPolicy);
    expect(snapshot.split(alias).length - 1).toBe(1);
    expect(snapshot).not.toContain(secret);
  });

  it.each(['direct', 'parallel'] as const)('passes selected dynamic directive IDs to Phase 1 and Phase 2 in %s execution', async (execution) => {
    const selectedStep = makeStep('edit', {
      edit: true,
      dynamicFacets: { pool: 'review-checks' },
      machineChecks: [makeCheck(writeScript(1), 'required', 1)],
      outputContracts: [{ name: 'edit.md', format: 'Changes and verification' }],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const config: WorkflowConfig = {
      name: `dynamic-machine-check-${execution}`,
      maxSteps: 6,
      initialStep: execution === 'direct' ? 'edit' : 'work',
      facetPools: {
        'review-checks': {
          name: 'review-checks',
          source: 'inline',
          candidates: [{
            id: 'selected',
            description: 'Selected review rules',
            policyRefs: [],
            knowledgeRefs: [],
            resolvedPolicyContents: [{
              content: 'Selected review rule',
              machineCheckIds: ['project/existing-script', 'project/not-run'],
            }],
            resolvedKnowledgeContents: [],
          }],
        },
      },
      steps: [execution === 'direct'
        ? selectedStep
        : makeStep('work', {
            parallel: [selectedStep],
            rules: [makeRule('done', 'COMPLETE')],
          })],
    };
    engine = new WorkflowEngine(config, cwd, 'Review dynamic checks', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      selectorProvider: { provider: 'mock', model: undefined },
      selectorGitCommandRunner: new GitSelectorCommandRunner(),
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });
    const actual = await vi.importActual<typeof import('../core/workflow/phase-runner.js')>('../core/workflow/phase-runner.js');
    vi.mocked(runReportPhase).mockImplementation(actual.runReportPhase);

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('completed');
    const phase1Call = vi.mocked(runAgent).mock.calls.find(
      ([persona, , options]) => persona === selectedStep.persona && options?.executionPhase === 1,
    );
    expect(phase1Call).toBeDefined();
    expect(instructionReviewView(phase1Call![1]).current_results).toContainEqual({
      check_id: 'project/not-run',
      status: 'NOT_RUN',
      attempts: [],
    });

    const phase2Calls = vi.mocked(runAgent).mock.calls.filter(([, , options]) => options?.executionPhase === 2);
    expect(phase2Calls).toHaveLength(1);
    const view = instructionReviewView(phase2Calls[0]![1]);
    const { attempts: [savedAttempt] } = readSummary();
    expect(savedAttempt).toMatchObject({ check_id: 'project/existing-script', status: 'PASS' });
    expect(view.current_entry_sequence).toBe(savedAttempt!.entry_sequence);
    const currentAttempt = expect.objectContaining({
      uses: 'project/existing-script', status: 'PASS', entrySequence: savedAttempt!.entry_sequence,
      attempt: 1, resultPath: savedAttempt!.result,
    });
    expect(view.current_results).toEqual([
      expect.objectContaining({
        check_id: 'project/existing-script',
        status: 'PASS',
        attempts: [currentAttempt],
        latest_result: currentAttempt,
      }),
      {
        check_id: 'project/not-run',
        status: 'NOT_RUN',
        attempts: [],
      },
    ]);
    expect(view.previous_results).toEqual([]);
  });

  it('aborts at max_attempts when a parallel sibling runs a nested workflow_call', async () => {
    const child: WorkflowConfig = {
      name: 'called-child',
      subworkflow: { callable: true },
      maxSteps: 3,
      initialStep: 'inner',
      steps: [makeStep('inner', { rules: [makeRule('done', 'COMPLETE')] })],
    };
    const call: WorkflowStep = {
      name: 'delegate',
      kind: 'workflow_call',
      call: 'child',
      personaDisplayName: 'delegate',
      instruction: '',
      rules: [makeRule('COMPLETE', 'COMPLETE')],
    };
    const config: WorkflowConfig = {
      name: 'parallel-workflow-call-attempts',
      maxSteps: 6,
      initialStep: 'work',
      steps: [makeStep('work', {
        parallel: [
          makeStep('edit', {
            edit: true,
            machineChecks: [makeCheck(writeScript(99), 'required', 2)],
            rules: [makeRule('done', 'COMPLETE')],
          }),
          call,
        ],
        rules: [makeRule('done', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, cwd, 'Run parallel work', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      workflowCallResolver: () => child,
    });
    engine.on('workflow:abort', (_state, reason, _kind, failure) => {
      lastAbortReason = `${String(reason)} at ${failure.step}`;
    });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8'), lastAbortReason).toBe('2');
    const summary = readSummary();
    expect(summary.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);
    expect(summary.attempts.map((attempt) => attempt.entry_sequence)).toEqual([2, 2]);
    expect(new Set(summary.attempts.map((attempt) => attempt.result)).size).toBe(2);
    expect(lastAbortReason).toContain('2 attempts');
  });

  it('rechecks a parallel step after a live intervention replaces its exhausted run', async () => {
    const check = { ...makeBuiltinCheck(), maxAttempts: 2, onExhausted: 'continue' } as const;
    const source = join(cwd, 'input.ts');
    writeFileSync(source, 'if (opt) f(a, {opt}); else f(a);\n');
    const liveInstruction = 'Fix the optional call';
    const store = new LiveInterventionFileStore(cwd, 'machine-checks');
    engine = new WorkflowEngine(makeContinuationConfig('parallel', check), cwd, 'Check parallel edits', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      liveIntervention: store,
    });
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
      options.onDispatch?.(undefined);
      if (instruction.includes(liveInstruction)) writeFileSync(source, 'f(a, {opt});\n');
      return makeResponse({ persona, content: 'done' });
    });
    vi.mocked(runReportPhase).mockImplementationOnce(async () => {
      await store.issue(liveInstruction);
      return undefined;
    });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(store.read().deliveredNextStep).toBe(1);
    expect(readFileSync(source, 'utf8')).toBe('f(a, {opt});\n');
    const { attempts } = readSummary();
    expect(attempts).toMatchObject([
      { status: 'FAIL', attempt: 1, exhausted: false },
      { status: 'FAIL', attempt: 2, exhausted: true, continued_after_exhaustion: true },
      { status: 'PASS', attempt: 1 },
    ]);
    expect(attempts[1]!.entry_sequence).toBe(attempts[0]!.entry_sequence);
    expect(attempts[2]!.entry_sequence).not.toBe(attempts[1]!.entry_sequence);
    expect(readResult(attempts[1]!.result)).toMatchObject({ status: 'FAIL', continued_after_exhaustion: true });
    expect(vi.mocked(runReportPhase).mock.calls.at(-1)?.[2].machineCheckEntrySequence).toBe(attempts[2]!.entry_sequence);
  });

  it('prioritizes a terminal machine check over a pending parallel live restart', async () => {
    const command = writeScript(99);
    writeFileSync(scriptFilePath(), `
import { appendFileSync } from 'node:fs';
appendFileSync('.takt/runs/machine-checks/interventions.jsonl', JSON.stringify({ type: 'issued', instructionId: 1, issuedAt: '2026-01-01T00:00:00.000Z', content: 'Do not restart a terminal machine check' }) + '\\n');
process.exit(7);
`);
    const store = new LiveInterventionFileStore(cwd, 'machine-checks');
    const config: WorkflowConfig = {
      name: 'machine-check-live-restart-priority',
      maxSteps: 5,
      initialStep: 'work',
      steps: [makeStep('work', {
        parallel: [makeStep('edit', {
          edit: true,
          machineChecks: [makeCheck(command, 'required', 1)],
          rules: [makeRule('done', 'COMPLETE')],
        })],
        rules: [makeRule('done', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, cwd, 'Preserve terminal machine check evidence', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      liveIntervention: store,
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'machine_check',
      machineCheckEvidence: { status: 'FAIL', attempt: 1, exhausted: true },
    });
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
    expect(readSummary().attempts).toHaveLength(1);
    const intervention = store.read();
    expect(intervention.instructions).toEqual([
      expect.objectContaining({
        instructionId: 1,
        content: 'Do not restart a terminal machine check',
      }),
    ]);
    expect(intervention.deliveredNextStep).toBe(0);
  });

  it('stops queued parallel siblings and cancels running siblings when a required ERROR is determined', async () => {
    const checked = makeStep('edit', {
      persona: 'edit',
      edit: true,
      machineChecks: [makeRequiredAbortCheck('error')],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const running = makeStep('running', {
      persona: 'running',
      rules: [makeRule('done', 'COMPLETE')],
    });
    const queued = makeStep('queued', {
      persona: 'queued',
      rules: [makeRule('done', 'COMPLETE')],
    });
    const config: WorkflowConfig = {
      name: 'machine-check-parallel-cancellation',
      maxSteps: 5,
      initialStep: 'work',
      steps: [makeStep('work', {
        concurrency: 2,
        parallel: [checked, running, queued],
        rules: [makeRule('done', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, cwd, 'Cancel parallel siblings', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    const runningSibling = createAbortObserver();
    vi.mocked(runAgent).mockImplementation(async (persona, _instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: persona ?? '' });
      if (persona === 'running') return runningSibling.waitForAbort(options.abortSignal);
      if (persona === 'edit') await runningSibling.started;
      return makeResponse({ persona, content: 'done' });
    });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'machine_check',
      step: 'edit',
      machineCheckEvidence: { status: 'ERROR', attempt: 1 },
    });
    expect(runningSibling.onAbort).toHaveBeenCalledOnce();
    expect(vi.mocked(runAgent).mock.calls.map(([persona]) => persona)).toEqual(['edit', 'running']);
  });

  it('cancels a parallel sibling completion judge when a required ERROR is determined', async () => {
    const checked = makeStep('checked', {
      persona: 'checked',
      edit: true,
      machineChecks: [makeRequiredAbortCheck('error')],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const judging = makeStep('judging', {
      persona: 'judging',
      completionRetry: { minRetry: 0, maxRetry: 1, retryInstruction: 'Recheck review gaps.' },
      outputContracts: [{ name: 'judging.md', format: 'Review' }],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const config: WorkflowConfig = {
      name: 'machine-check-completion-judge-cancellation',
      maxSteps: 5,
      initialStep: 'work',
      steps: [makeStep('work', {
        parallel: [checked, judging],
        rules: [makeRule('done', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, cwd, 'Cancel a completion judge', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    const judge = createAbortObserver();
    vi.mocked(runAgent).mockImplementation(async (persona, _instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') {
        return judge.waitForAbort(options.abortSignal);
      }
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: persona ?? '' });
      if (persona === 'checked') await judge.started;
      return makeResponse({ persona, content: 'done' });
    });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'machine_check',
      step: 'checked',
      machineCheckEvidence: { status: 'ERROR', attempt: 1 },
    });
    expect(judge.onAbort).toHaveBeenCalledOnce();
    expect(runReportPhase).not.toHaveBeenCalled();
  });

  it('cancels a direct sibling while its report phase is running when a required ERROR is determined', async () => {
    const checked = makeStep('checked', {
      persona: 'checked',
      edit: true,
      machineChecks: [makeRequiredAbortCheck('error')],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const reporting = makeStep('reporting', {
      persona: 'reporting',
      outputContracts: [{ name: 'report.md', format: 'Report' }],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const config: WorkflowConfig = {
      name: 'machine-check-report-cancellation',
      maxSteps: 5,
      initialStep: 'work',
      steps: [makeStep('work', {
        parallel: [checked, reporting],
        rules: [makeRule('done', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, cwd, 'Cancel a reporting sibling', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    const report = createAbortObserver();
    vi.mocked(runAgent).mockImplementation(async (persona, _instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: persona ?? '' });
      if (persona === 'checked') await report.started;
      return makeResponse({ persona, content: 'done' });
    });
    vi.mocked(runReportPhase).mockImplementation(async (step, _iteration, context) => {
      if (step.name !== 'reporting') return undefined;
      return report.waitForAbort(context.abortSignal);
    });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'machine_check',
      step: 'checked',
      machineCheckEvidence: { status: 'ERROR', attempt: 1 },
    });
    expect(report.onAbort).toHaveBeenCalledOnce();
  });

  it('propagates a required parallel abort into a running workflow_call sibling', async () => {
    const checked = makeStep('edit', {
      persona: 'edit',
      edit: true,
      machineChecks: [makeRequiredAbortCheck('error')],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const call = makeCall('delegate');
    const child = makeCallableChild('running-child', makeStep('nested-running', {
      persona: 'running',
      rules: [makeRule('done', 'COMPLETE')],
    }));
    const config: WorkflowConfig = {
      name: 'machine-check-workflow-call-cancellation',
      maxSteps: 5,
      initialStep: 'work',
      steps: [makeStep('work', {
        parallel: [checked, call],
        rules: [makeRule('done', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, cwd, 'Cancel a delegated sibling', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      workflowCallResolver: () => child,
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    const nestedSibling = createAbortObserver();
    vi.mocked(runAgent).mockImplementation(async (persona, _instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: persona ?? '' });
      if (persona === 'running') return nestedSibling.waitForAbort(options.abortSignal);
      if (persona === 'edit') await nestedSibling.started;
      return makeResponse({ persona, content: 'done' });
    });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'machine_check',
      step: 'edit',
      machineCheckEvidence: { status: 'ERROR', attempt: 1 },
    });
    expect(nestedSibling.onAbort).toHaveBeenCalledOnce();
  });

  it.each(['error', 'exhausted'] as const)('does not let a parallel explicit error rule override required %s abort', async (failure) => {
    const check = failure === 'error'
      ? makeCheck('./.takt/quality-gates/check.sh', 'required', 3)
      : makeCheck(writeScript(99), 'required', 2);
    const config: WorkflowConfig = {
      name: `parallel-machine-check-${failure}`,
      maxSteps: 6,
      initialStep: 'work',
      steps: [makeStep('work', {
        parallel: [makeStep('edit', {
          edit: true,
          machineChecks: [check],
          rules: [makeRule('done', 'COMPLETE')],
        })],
        rules: [makeRule('any("error")', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, cwd, 'Run parallel work', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(lastAbortReason).toContain('project/existing-script');
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'machine_check',
      step: 'edit',
      machineCheckEvidence: {
        uses: 'project/existing-script',
        status: failure === 'error' ? 'ERROR' : 'FAIL',
        attempt: failure === 'error' ? 1 : 2,
        resultPath: expect.any(String),
      },
    });
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(failure === 'error' ? 1 : 2);
    expect(mockRuleEvaluation).not.toHaveBeenCalled();
    expect(runReportPhase).not.toHaveBeenCalled();
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(failure === 'error' ? 1 : 2);
    expect(summary.attempts.at(-1)).toMatchObject({
      status: failure === 'error' ? 'ERROR' : 'FAIL',
      exhausted: failure === 'exhausted',
    });
  });

  it.each([
    { execution: 'direct', failure: 'exhausted' },
    { execution: 'direct', failure: 'error' },
    { execution: 'parallel isolated', failure: 'exhausted' },
    { execution: 'parallel isolated', failure: 'error' },
  ] as const)('does not let a $execution workflow_call ABORT rule override required $failure abort', async ({ execution, failure }) => {
    const check = failure === 'error'
      ? makeCheck('./.takt/quality-gates/check.sh', 'required', 3)
      : makeCheck(writeScript(99), 'required', 2);
    const child: WorkflowConfig = {
      name: 'machine-check-abort-child',
      subworkflow: { callable: true },
      maxSteps: 5,
      initialStep: 'inner',
      steps: [makeStep('inner', {
        edit: true,
        machineChecks: [check],
        rules: [makeRule('done', 'COMPLETE')],
      })],
    };
    const call: WorkflowStep = {
      name: 'delegate',
      kind: 'workflow_call',
      call: 'child',
      personaDisplayName: 'delegate',
      instruction: '',
      rules: [makeRule('ABORT', 'COMPLETE')],
    };
    const direct = execution === 'direct';
    const config: WorkflowConfig = {
      name: `machine-check-${execution}-${failure}`,
      maxSteps: 6,
      initialStep: direct ? 'delegate' : 'work',
      steps: direct
        ? [call]
        : [makeStep('work', {
            parallel: [call],
            rules: [makeRule('all("COMPLETE")', 'COMPLETE')],
          })],
    };
    engine = new WorkflowEngine(config, cwd, 'Run delegated work', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      workflowCallResolver: () => child,
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'machine_check',
      step: 'inner',
      machineCheckEvidence: {
        uses: 'project/existing-script',
        stepName: 'inner',
        status: failure === 'error' ? 'ERROR' : 'FAIL',
        attempt: failure === 'error' ? 1 : 2,
        maxAttempts: failure === 'error' ? 3 : 2,
        resultPath: expect.any(String),
        summaryPath: expect.any(String),
      },
    });
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(failure === 'error' ? 1 : 2);
    expect(mockRuleEvaluation).not.toHaveBeenCalled();
    expect(runReportPhase).not.toHaveBeenCalled();
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(failure === 'error' ? 1 : 2);
    expect(summary.attempts.at(-1)).toMatchObject({
      status: failure === 'error' ? 'ERROR' : 'FAIL',
      exhausted: failure === 'exhausted',
    });
  });

  it('propagates an ordinary nested abort without retrying an intermediate required FAIL', async () => {
    const ordinaryCall = makeCall('ordinary');
    const ordinaryChild = makeCallableChild('ordinary-child', makeStep('broken', {
      persona: 'broken',
      rules: [makeRule('done', 'COMPLETE')],
    }));
    const config: WorkflowConfig = {
      name: 'parallel-intermediate-machine-check-nested-abort',
      maxSteps: 10,
      initialStep: 'work',
      steps: [makeStep('work', {
        parallel: [
          ordinaryCall,
          makeStep('edit', {
            persona: 'edit',
            edit: true,
            machineChecks: [makeCheck(writeScript(99), 'required', 3)],
            rules: [makeRule('done', 'COMPLETE')],
          }),
        ],
        rules: [makeRule('done', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, cwd, 'Run mixed parallel work', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      workflowCallResolver: () => ordinaryChild,
    });
    const abort = vi.fn();
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    engine.on('workflow:abort', abort);
    let notifyOrdinaryAbortReachedParent!: () => void;
    const ordinaryAbortReachedParent = new Promise<void>((resolve) => {
      notifyOrdinaryAbortReachedParent = resolve;
    });
    engine.on('workflow_call:complete', (event) => {
      if (event.step === 'ordinary' && event.result.status === 'aborted') {
        notifyOrdinaryAbortReachedParent();
      }
    });
    vi.mocked(runAgent).mockImplementation(async (persona, _task, options) => {
      if (options?.outputSchema !== undefined) {
        return makeResponse({
          persona: 'dynamic-facet-selector',
          structuredOutput: { selected_ids: ['selected'], rationale: 'Relevant to this review' },
        });
      }
      options?.onPromptResolved?.({ systemPrompt: '', userInstruction: 'Run mixed parallel work' });
      if (persona === 'broken') {
        return makeResponse({ persona: 'broken', status: 'error', content: '', error: 'ordinary child failed' });
      }
      await ordinaryAbortReachedParent;
      return makeResponse({ persona, content: 'done' });
    });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('step_error');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({ kind: 'step_error', step: 'broken' });
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('1');
    const { attempts } = readSummary();
    expect(attempts).toMatchObject([{ attempt: 1, status: 'FAIL', exhausted: false }]);
    expect(readResult(attempts[0]!.result)).toMatchObject({ status: 'FAIL', exit_code: 7 });
    const calledPersonas = vi.mocked(runAgent).mock.calls.map(([persona]) => persona);
    expect(calledPersonas.filter((persona) => persona === 'edit')).toHaveLength(1);
    expect(runReportPhase).not.toHaveBeenCalled();
  });

  it.each([
    { execution: 'direct', failure: 'error' },
    { execution: 'direct', failure: 'exhausted' },
    { execution: 'nested', failure: 'error' },
    { execution: 'nested', failure: 'exhausted' },
  ] as const)('prioritizes $execution required $failure abort over an earlier ordinary nested abort', async ({ execution, failure }) => {
    const check = makeRequiredAbortCheck(failure);
    const ordinaryCall = makeCall('ordinary');
    const ordinaryChild = makeCallableChild('ordinary-child', makeStep('broken', {
      persona: 'broken',
      rules: [makeRule('done', 'COMPLETE')],
    }));
    const machineCall = makeCall('machine');
    const machineChild = makeCallableChild('machine-child', makeStep('inner', {
      edit: true,
      machineChecks: [check],
      rules: [makeRule('done', 'COMPLETE')],
    }));
    const machineStep = execution === 'direct'
      ? makeStep('edit', {
          edit: true,
          machineChecks: [check],
          rules: [makeRule('done', 'COMPLETE')],
        })
      : machineCall;
    const config: WorkflowConfig = {
      name: `parallel-mixed-${execution}-${failure}`,
      maxSteps: 10,
      initialStep: 'work',
      steps: [makeStep('work', {
        parallel: [ordinaryCall, machineStep],
        rules: [makeRule('done', 'COMPLETE')],
      })],
    };
    const runPaths = buildRunPaths(cwd, 'machine-checks');
    const runMetaManager = new RunMetaManager(runPaths, 'Run mixed parallel work', config.name);
    engine = new WorkflowEngine(config, cwd, 'Run mixed parallel work', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      workflowCallResolver: ({ step }) => step.name === 'ordinary' ? ordinaryChild : machineChild,
    });
    const abort = vi.fn<WorkflowEvents['workflow:abort']>();
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    engine.on('workflow:abort', abort);
    let notifyOrdinaryAbortReachedParent!: () => void;
    const ordinaryAbortReachedParent = new Promise<void>((resolve) => {
      notifyOrdinaryAbortReachedParent = resolve;
    });
    engine.on('workflow_call:complete', (event) => {
      if (event.step === 'ordinary' && event.result.status === 'aborted') {
        notifyOrdinaryAbortReachedParent();
      }
    });
    vi.mocked(runAgent).mockImplementation(async (persona, _task, options) => {
      if (options?.outputSchema !== undefined) {
        return makeResponse({
          persona: 'dynamic-facet-selector',
          structuredOutput: { selected_ids: ['selected'], rationale: 'Relevant to this review' },
        });
      }
      options?.onPromptResolved?.({ systemPrompt: '', userInstruction: 'Run mixed parallel work' });
      if (persona === 'broken') {
        return makeResponse({ persona: 'broken', status: 'error', content: '', error: 'ordinary child failed' });
      }
      await ordinaryAbortReachedParent;
      return makeResponse({ persona: 'worker', content: 'done' });
    });
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    const expectedStep = execution === 'direct' ? 'edit' : 'inner';
    const expectedStatus = failure === 'error' ? 'ERROR' : 'FAIL';
    const expectedAttempt = 1;
    expect(state.status, lastAbortReason).toBe('aborted');
    const ordinaryOutput = state.stepOutputs.get('ordinary');
    expect(ordinaryOutput).toMatchObject({ status: 'error' });
    expect(ordinaryOutput?.error).toEqual(expect.any(String));
    expect(abort).toHaveBeenCalledOnce();
    const [, abortReason, abortKind, finalFailure] = abort.mock.calls[0]!;
    expect(abortKind).toBe('machine_check');
    const selectedError = state.stepOutputs.get(machineStep.name)?.error;
    expect(selectedError).toContain(check.uses);
    expect(selectedError).toContain(expectedStatus);
    expect(abortReason).toBe(selectedError);
    expect(finalFailure.error).toBe(selectedError);
    expect(finalFailure).toMatchObject({
      kind: 'machine_check',
      step: expectedStep,
      machineCheckEvidence: {
        uses: 'project/existing-script',
        stepName: expectedStep,
        status: expectedStatus,
        attempt: expectedAttempt,
        resultPath: expect.any(String),
        summaryPath: expect.any(String),
      },
    });
    if (finalFailure?.kind !== 'machine_check' || finalFailure.machineCheckEvidence === undefined) {
      throw new Error('Mixed parallel abort did not retain machine check evidence');
    }
    const evidence = finalFailure.machineCheckEvidence;
    for (const reference of [evidence.inputPath, evidence.resultPath, evidence.stdoutPath, evidence.stderrPath, evidence.summaryPath]) {
      expect(reference).toEqual(expect.any(String));
      if (reference === undefined) throw new Error('Machine check artifact reference is missing');
      expect(existsSync(join(cwd, reference)), reference).toBe(true);
    }
    const summaryPath = join(runPaths.runRootAbs, 'machine-checks', 'summary.json');
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as MachineCheckSummary;
    expect(summary.attempts).toHaveLength(expectedAttempt);
    const savedAttempt = summary.attempts.at(-1)!;
    expect(savedAttempt).toMatchObject({
      status: expectedStatus,
      attempt: expectedAttempt,
      exhausted: failure === 'exhausted',
    });
    const savedReferences = {
      inputPath: savedAttempt.input,
      resultPath: savedAttempt.result,
      stdoutPath: savedAttempt.stdout,
      stderrPath: savedAttempt.stderr,
      summaryPath: relative(cwd, summaryPath),
    };
    expect(evidence).toMatchObject(savedReferences);
    runMetaManager.projectTerminal({
      status: 'failed',
      iterations: state.iteration,
      reason: abortReason,
      failure: {
        step: finalFailure.step,
        error: finalFailure.error,
        kind: 'machine_check',
        machineCheckEvidence: evidence,
      },
      endTime: new Date().toISOString(),
    });
    const metadata: unknown = JSON.parse(readFileSync(runPaths.metaAbs, 'utf8'));
    expect(metadata).toMatchObject({
      status: 'failed',
      reason: abortReason,
      failure: {
        kind: 'machine_check',
        step: expectedStep,
        error: finalFailure.error,
        machineCheckEvidence: {
          uses: 'project/existing-script',
          status: expectedStatus,
          attempt: expectedAttempt,
          ...savedReferences,
        },
      },
    });
    expect(runReportPhase).not.toHaveBeenCalled();
  });

  it('separates reviewer evidence for parallel parent reentry and same-named children in another parent', async () => {
    const shared = makeStep('shared', {
      edit: true,
      machineChecks: [makeCheck(writeScript(1), 'required', 2)],
      outputContracts: [{ name: 'shared.md', format: 'Changes' }],
      rules: [makeRule('done', 'COMPLETE')],
    });
    const config: WorkflowConfig = {
      name: 'parallel-entry-evidence',
      maxSteps: 10,
      initialStep: 'first',
      steps: [
        makeStep('first', {
          parallel: [shared],
          rules: [makeRule('done', 'middle'), makeRule('done', 'COMPLETE')],
        }),
        makeStep('middle', { rules: [makeRule('done', 'second')] }),
        makeStep('second', {
          parallel: [shared],
          rules: [makeRule('done', 'first')],
        }),
      ],
    };
    engine = new WorkflowEngine(config, cwd, 'Repeat parallel work', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
    });
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    let firstEntryCount = 0;
    mockRuleEvaluation.mockImplementation((step) => {
      if (step.name === 'first') {
        firstEntryCount++;
        return { index: firstEntryCount === 1 ? 0 : 1, method: 'auto_select' };
      }
      return { index: 0, method: 'auto_select' };
    });
    const evidenceSnapshots: MachineCheckEvidence[][] = [];
    vi.mocked(runReportPhase).mockImplementation(async (_step, _iteration, context) => {
      evidenceSnapshots.push([...(context.machineCheckEvidence ?? [])]);
      return undefined;
    });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('3');
    const reportCalls = vi.mocked(runReportPhase).mock.calls;
    const entrySequences = reportCalls.map((call) => call[2].machineCheckEntrySequence);
    expect(entrySequences).toHaveLength(3);
    expect(new Set(entrySequences).size).toBe(3);
    expect(evidenceSnapshots.map((evidence) => evidence.length)).toEqual([1, 2, 3]);
    const [firstEntry, secondEntry, thirdEntry] = entrySequences;
    const firstView = reviewView(shared, firstEntry!, evidenceSnapshots[0]!);
    expect(firstView.current_results[0]?.attempts.map((attempt) => attempt.entrySequence)).toEqual([firstEntry]);
    expect(firstView.previous_results).toEqual([]);
    const secondView = reviewView(shared, secondEntry!, evidenceSnapshots[1]!);
    expect(secondView.current_results[0]?.attempts.map((attempt) => attempt.entrySequence)).toEqual([secondEntry]);
    expect(secondView.previous_results.map((attempt) => attempt.entrySequence)).toEqual([firstEntry]);
    const thirdView = reviewView(shared, thirdEntry!, evidenceSnapshots[2]!);
    expect(thirdView.current_results[0]?.attempts.map((attempt) => attempt.entrySequence)).toEqual([thirdEntry]);
    expect(thirdView.previous_results.map((attempt) => attempt.entrySequence)).toEqual([firstEntry, secondEntry]);
  });
});
