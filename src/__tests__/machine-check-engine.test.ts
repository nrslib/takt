import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineCheckEnforcement, MachineCheckEvidence, MachineCheckOnExhausted, ResolvedMachineCheck, WorkflowConfig, WorkflowStep } from '../core/models/index.js';
import { renderMachineCheckReviewResults } from '../core/workflow/machine-checks/review-results.js';
import { GitSelectorCommandRunner } from '../infra/task/selector-git-command-runner.js';
import { ReportInstructionBuilder } from '../core/workflow/instruction/ReportInstructionBuilder.js';
import { RunMetaManager } from '../features/tasks/execute/runMeta.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';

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

function git(...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function writeScript(passOnCall: number): string {
  const scriptPath = join(cwd, '.takt', 'quality-gates', 'check.sh');
  mkdirSync(join(scriptPath, '..'), { recursive: true });
  writeFileSync(scriptPath, `#!/bin/sh
count=0
if [ -f .takt/check-count ]; then count=$(cat .takt/check-count); fi
count=$((count + 1))
printf '%s' "$count" > .takt/check-count
[ -f "$TAKT_MACHINE_CHECK_INPUT" ] || exit 98
printf 'check output %s\\n' "$count"
if [ "$count" -lt ${passOnCall} ]; then
  printf 'not ready\\n' >&2
  exit 7
fi
exit 0
`);
  execFileSync('chmod', ['+x', scriptPath]);
  return './.takt/quality-gates/check.sh';
}

function writeExternalScript(): string {
  const root = mkdtempSync(join(tmpdir(), 'takt-machine-check-outside-'));
  externalRoots.push(root);
  const scriptPath = join(root, 'outside.sh');
  writeFileSync(scriptPath, '#!/bin/sh\nprintf ran > escape-marker\n');
  execFileSync('chmod', ['+x', scriptPath]);
  return scriptPath;
}

function makeCheck(
  command: string,
  enforcement: MachineCheckEnforcement = 'required',
  maxAttempts = 2,
  applicability: ResolvedMachineCheck['definition']['applicability'] = {},
  onExhausted: MachineCheckOnExhausted = 'abort',
): ResolvedMachineCheck {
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

function makeRequiredAbortCheck(failure: 'error' | 'exhausted'): ResolvedMachineCheck {
  const baseCheck = failure === 'error'
    ? makeCheck('./.takt/quality-gates/check.sh', 'required', 3)
    : makeCheck(writeScript(99), 'required', 1);
  return failure === 'error'
    ? {
        ...baseCheck,
        definition: {
          ...baseCheck.definition,
          executor: { type: 'command', command: './.takt/quality-gates/check.sh', cwd: '..' },
        },
      }
    : baseCheck;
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

function createEngine(check: ResolvedMachineCheck): void {
  engine = new WorkflowEngine(makeConfig(check), cwd, 'Edit the source', {
    projectCwd: cwd,
    provider: 'mock',
    reportDirName: 'machine-checks',
  });
  engine.on('workflow:abort', (_state, reason) => {
    lastAbortReason = String(reason);
  });
}

interface MachineCheckSummary {
  attempts: Array<{
    check_id: string;
    entry_sequence: number;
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

function reviewView(
  step: WorkflowStep,
  entrySequence: number,
  evidence: readonly MachineCheckEvidence[],
) {
  return JSON.parse(renderMachineCheckReviewResults({
    step,
    entrySequence,
    evidence,
    directiveCheckIds: [],
    language: 'en',
  })) as {
    current_results: Array<{ attempts: Array<{ entrySequence: number }> }>;
    previous_results: Array<{ entrySequence: number }>;
  };
}

function instructionReviewView(instruction: string) {
  const resultJson = instruction.match(
    /## Machine check results[\s\S]*?(\{\n  "current_step":[\s\S]*?\n\})\n+## /,
  )?.[1];
  expect(resultJson).toBeDefined();
  return JSON.parse(resultJson!) as {
    current_entry_sequence: number;
    current_results: Array<{
      check_id: string;
      status: string;
      attempts: Array<{ attempt: number; entrySequence: number; resultPath: string }>;
    }>;
    previous_results: unknown[];
  };
}

beforeEach(() => {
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

async function runAdvisoryCommand(command: string) {
  createEngine(makeCheck(command, 'advisory'));
  mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });
  const state = await engine!.run();
  expect(state.status, lastAbortReason).toBe('completed');
  const evidence = vi.mocked(runReportPhase).mock.calls[0]?.[2].machineCheckEvidence;
  expect(evidence).toHaveLength(1);
  return evidence![0]!;
}

describe('WorkflowEngine machine checks', () => {
  it('aborts after the initial failure when max_attempts is 1', async () => {
    createEngine(makeCheck(writeScript(2), 'required', 1));

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('aborted');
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
      executor: { type: 'command', command: './.takt/quality-gates/check.sh' },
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

  it('starts a new attempt series when a reviewer sends the workflow back to the editing step', async () => {
    const scriptPath = writeScript(1);
    writeFileSync(join(cwd, '.takt', 'quality-gates', 'check.sh'), `#!/bin/sh
count=0
if [ -f .takt/check-count ]; then count=$(cat .takt/check-count); fi
count=$((count + 1))
printf '%s' "$count" > .takt/check-count
if [ $((count % 2)) -eq 1 ]; then exit 7; fi
exit 0
`);
    execFileSync('chmod', ['+x', join(cwd, '.takt', 'quality-gates', 'check.sh')]);
    const check = makeCheck(scriptPath, 'required', 2);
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
      expect.stringContaining('/attempts/001/'),
      expect.stringContaining('/attempts/002/'),
      expect.stringContaining('/attempts/003/'),
      expect.stringContaining('/attempts/004/'),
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
    const providers: Array<string | undefined> = [];
    const instructions: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (_persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
      providers.push(options.resolvedProvider);
      instructions.push(instruction);
      if (providers.length === 2) {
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

    expect(providers).toEqual(['codex', 'codex', 'opencode']);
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
    const providersByStep = new Map<string | undefined, Array<string | undefined>>();
    const editInstructions: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
      const providers = providersByStep.get(persona) ?? [];
      providers.push(options.resolvedProvider);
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
      ['edit', ['codex', 'codex']],
      ['sibling', ['codex', 'opencode']],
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
    const erroredCheck: ResolvedMachineCheck = {
      ...check,
      definition: {
        ...check.definition,
        executor: { type: 'command', command: './.takt/quality-gates/check.sh', cwd: '..' },
      },
    };
    createEngine(erroredCheck);
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    expect(vi.mocked(runReportPhase).mock.calls[0]?.[2].machineCheckEvidence).toEqual([
      expect.objectContaining({ status: 'ERROR', enforcement: 'advisory', attempt: 1 }),
    ]);
    expect(existsSync(join(cwd, '.takt', 'check-count'))).toBe(false);
  });

  it('passes an advisory summary-save ERROR through shared history to Phase 2', async () => {
    createEngine(makeCheck(writeScript(1), 'advisory'));
    mkdirSync(join(cwd, '.takt', 'runs', 'machine-checks', 'machine-checks', 'summary.json'), { recursive: true });
    mockRuleEvaluation.mockReturnValueOnce({ index: 0, method: 'auto_select' });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('completed');
    const evidence = vi.mocked(runReportPhase).mock.calls[0]?.[2].machineCheckEvidence;
    expect(evidence).toEqual([
      expect.objectContaining({
        status: 'ERROR', enforcement: 'advisory',
        reason: expect.stringContaining('Could not save machine check evidence'),
      }),
    ]);
    expect(evidence![0]!.summaryPath).toBeUndefined();
    const result = readResult(evidence![0]!.resultPath!);
    expect(result.status).toBe('ERROR');
  });

  it('aborts a required ERROR immediately without retrying', async () => {
    const check = makeCheck('./.takt/quality-gates/check.sh', 'required', 3);
    createEngine({
      ...check,
      definition: { ...check.definition, executor: { type: 'command', command: check.definition.executor.type === 'command' ? check.definition.executor.command : 'unreachable', cwd: '..' } },
    });

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
    expect(runReportPhase).not.toHaveBeenCalled();
    expect(existsSync(join(cwd, '.takt', 'check-count'))).toBe(false);
  });

  it.each(['traversal', 'absolute'] as const)('rejects %s escape before executing the outside script', async (kind) => {
    const outsideScript = writeExternalScript();
    const command = kind === 'traversal' ? relative(cwd, outsideScript) : outsideScript;

    const evidence = await runAdvisoryCommand(command);

    expect(evidence.status).toBe('ERROR');
    expect(evidence.reason).toContain('cannot start');
    expect(existsSync(join(cwd, 'escape-marker'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('rejects a symlink whose executable target is outside ProjectRoot', async () => {
    const outsideScript = writeExternalScript();
    const linkPath = join(cwd, '.takt', 'quality-gates', 'outside-link.sh');
    mkdirSync(join(linkPath, '..'), { recursive: true });
    symlinkSync(outsideScript, linkPath);

    const evidence = await runAdvisoryCommand('./.takt/quality-gates/outside-link.sh');

    expect(evidence.status).toBe('ERROR');
    expect(existsSync(join(cwd, 'escape-marker'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('allows a symlink whose executable target stays inside ProjectRoot', async () => {
    const target = writeScript(1);
    const linkPath = join(cwd, '.takt', 'quality-gates', 'inside-link.sh');
    symlinkSync(join(cwd, target), linkPath);

    const evidence = await runAdvisoryCommand('./.takt/quality-gates/inside-link.sh');

    expect(evidence.status).toBe('PASS');
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('1');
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
    const scriptPath = writeScript(1);
    writeFileSync(join(cwd, scriptPath), `#!/bin/sh\nexit ${exitCode}\n`);
    execFileSync('chmod', ['+x', join(cwd, scriptPath)]);

    const evidence = await runAdvisoryCommand(scriptPath);

    expect(evidence).toMatchObject({ status: 'FAIL', exitCode });
  });

  it('runs an ordinary PATH executable with parsed arguments', async () => {
    const evidence = await runAdvisoryCommand('node --version');

    expect(evidence).toMatchObject({ status: 'PASS', exitCode: 0 });
  });

  it('runs the builtin AST check against the task diff before reporting', async () => {
    writeFileSync(join(cwd, 'input.ts'), `
export function run(input: string, options: { format?: string }): void {
  if (options.format !== undefined) {
    processFile(input, { format: options.format });
  } else {
    processFile(input);
  }
}
`);
    const check: ResolvedMachineCheck = {
      uses: 'ai-antipattern/redundant-optional-call',
      enforcement: 'required',
      maxAttempts: 1,
      onExhausted: 'abort',
      definition: {
        name: 'ai-antipattern/redundant-optional-call',
        source: 'builtin',
        sourcePath: 'builtins/checks/ai-antipattern/redundant-optional-call.yaml',
        executor: { type: 'builtin', check: 'redundant_optional_call' },
        applicability: { changedFiles: { any: ['**/*.ts'] } },
        defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 3, onExhausted: 'abort' },
      },
    };
    createEngine(check);

    const state = await engine!.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    const summary = readSummary();
    const result = readResult(summary.attempts[0]!.result);
    expect(result.findings).toEqual([expect.objectContaining({ path: 'input.ts' })]);
    expect(runReportPhase).not.toHaveBeenCalled();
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

  it.each(['direct', 'parallel'] as const)('passes selected dynamic directive IDs and current evidence to Phase 2 in $execution execution', async (execution) => {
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
    let reportPrompt = '';
    vi.mocked(runReportPhase).mockImplementation(async (step, _iteration, context) => {
      reportPrompt = new ReportInstructionBuilder(step, {
        cwd,
        reportDir: join(cwd, 'reports'),
        stepIteration: 1,
        machineCheckEntrySequence: context.machineCheckEntrySequence,
        machineCheckEvidence: context.machineCheckEvidence,
        language: 'en',
      }).build();
    });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('completed');
    const reportCall = vi.mocked(runReportPhase).mock.calls[0];
    expect(reportCall).toBeDefined();
    const [reportStep, , reportContext] = reportCall!;
    const directiveCheckIds = reportStep.policyContents?.flatMap((content) => content.machineCheckIds ?? []) ?? [];
    expect(directiveCheckIds).toEqual(['project/existing-script', 'project/not-run']);
    const resultJson = reportPrompt.match(
      /## Machine check results[\s\S]*?(\{\n  "current_step":[\s\S]*?\n\})\n\n## Output/,
    )?.[1];
    expect(resultJson).toBeDefined();
    const view = JSON.parse(resultJson!) as {
      current_entry_sequence: number;
      current_results: Array<{
        check_id: string;
        status: string;
        attempts: unknown[];
        latest_result?: unknown;
      }>;
      previous_results: unknown[];
    };
    expect(view.current_entry_sequence).toBe(reportContext.machineCheckEntrySequence);
    expect(view.current_results).toEqual([
      expect.objectContaining({
        check_id: 'project/existing-script',
        status: 'PASS',
        attempts: [expect.any(Object)],
        latest_result: expect.any(Object),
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

  it.each(['error', 'exhausted'] as const)('does not let a parallel explicit error rule override required %s abort', async (failure) => {
    const baseCheck = failure === 'error'
      ? makeCheck('./.takt/quality-gates/check.sh', 'required', 3)
      : makeCheck(writeScript(99), 'required', 2);
    const check = failure === 'error'
      ? {
          ...baseCheck,
          definition: {
            ...baseCheck.definition,
            executor: { type: 'command' as const, command: './.takt/quality-gates/check.sh', cwd: '..' },
          },
        }
      : baseCheck;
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
    const baseCheck = failure === 'error'
      ? makeCheck('./.takt/quality-gates/check.sh', 'required', 3)
      : makeCheck(writeScript(99), 'required', 2);
    const check = failure === 'error'
      ? {
          ...baseCheck,
          definition: {
            ...baseCheck.definition,
            executor: { type: 'command' as const, command: './.takt/quality-gates/check.sh', cwd: '..' },
          },
        }
      : baseCheck;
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
      return makeResponse({ persona, content: 'done' });
    });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('step_error');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({ kind: 'step_error', step: 'broken' });
    expect(readFileSync(join(cwd, '.takt', 'check-count'), 'utf8')).toBe('1');
    expect(readSummary().attempts.map((attempt) => attempt.attempt)).toEqual([1]);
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
    const abort = vi.fn();
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    engine.on('workflow:abort', abort);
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
    expect(ordinaryOutput?.error).toContain('ordinary child failed');
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    const finalFailure = abort.mock.calls[0]?.[3];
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
    for (const reference of [evidence.resultPath, evidence.stdoutPath, evidence.stderrPath, evidence.summaryPath]) {
      expect(reference).toEqual(expect.any(String));
      if (reference === undefined) throw new Error('Machine check artifact reference is missing');
      expect(existsSync(join(cwd, reference)), reference).toBe(true);
    }
    runMetaManager.projectTerminal({
      status: 'failed',
      iterations: state.iteration,
      reason: String(abort.mock.calls[0]?.[1]),
      failure: {
        step: finalFailure.step,
        error: finalFailure.error,
        kind: 'machine_check',
        machineCheckEvidence: evidence,
      },
      endTime: new Date().toISOString(),
    });
    const metadata = JSON.parse(readFileSync(runPaths.metaAbs, 'utf8')) as {
      status: string;
      failure?: { kind?: string; step: string; machineCheckEvidence?: MachineCheckEvidence };
    };
    expect(metadata).toMatchObject({
      status: 'failed',
      failure: {
        kind: 'machine_check',
        step: expectedStep,
        machineCheckEvidence: {
          uses: 'project/existing-script',
          status: expectedStatus,
          attempt: expectedAttempt,
        },
      },
    });
    const summary = readSummary();
    expect(summary.attempts).toHaveLength(expectedAttempt);
    expect(summary.attempts.at(-1)).toMatchObject({
      status: expectedStatus,
      attempt: expectedAttempt,
      exhausted: failure === 'exhausted',
    });
    expect(runReportPhase).not.toHaveBeenCalled();
  });

  it('keeps definition order when direct and nested machine checks both abort', async () => {
    const nestedCheck = makeRequiredAbortCheck('error');
    const directCheck = makeRequiredAbortCheck('error');
    const machineCall = makeCall('machine');
    const machineChild = makeCallableChild('machine-child', makeStep('inner', {
      edit: true,
      machineChecks: [nestedCheck],
      rules: [makeRule('done', 'COMPLETE')],
    }));
    const config: WorkflowConfig = {
      name: 'parallel-machine-check-definition-order',
      maxSteps: 10,
      initialStep: 'work',
      steps: [makeStep('work', {
        parallel: [
          machineCall,
          makeStep('edit', {
            edit: true,
            machineChecks: [directCheck],
            rules: [makeRule('done', 'COMPLETE')],
          }),
        ],
        rules: [makeRule('done', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, cwd, 'Run parallel machine checks', {
      projectCwd: cwd,
      provider: 'mock',
      reportDirName: 'machine-checks',
      workflowCallResolver: () => machineChild,
    });
    const abort = vi.fn();
    engine.on('workflow:abort', (_state, reason) => { lastAbortReason = String(reason); });
    engine.on('workflow:abort', abort);
    mockRuleEvaluation.mockReturnValue({ index: 0, method: 'auto_select' });

    const state = await engine.run();

    expect(state.status, lastAbortReason).toBe('aborted');
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[2]).toBe('machine_check');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'machine_check',
      step: 'inner',
      machineCheckEvidence: { stepName: 'inner', status: 'ERROR', attempt: 1 },
    });
    expect(readSummary().attempts).toHaveLength(2);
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
