import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MachineCheckEvidence, ResolvedMachineCheck } from '../core/models/index.js';
import { MachineCheckAttemptTracker } from '../core/workflow/machine-checks/attempts.js';
import {
  readMachineCheckEvidenceHistory,
  writeMachineCheckEvidence,
  writeMachineCheckInput,
} from '../core/workflow/machine-checks/evidence.js';
import { runMachineChecks } from '../core/workflow/machine-checks/runner.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'takt-machine-check-evidence-'));
  roots.push(root);
  return root;
}

function evidence(
  stepName: string,
  artifactSequence: number,
  status: MachineCheckEvidence['status'],
  entrySequence = 1,
): MachineCheckEvidence {
  return {
    uses: 'custom/check',
    stepName,
    entrySequence,
    enforcement: 'required',
    onExhausted: 'abort',
    status,
    attempt: 1,
    artifactSequence,
    maxAttempts: 2,
    exhausted: false,
    continuedAfterExhaustion: false,
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z',
    findings: status === 'FAIL' ? [{ message: 'not ready' }] : [],
    exitCode: status === 'PASS' ? 0 : 7,
  };
}

function writeAttempt(input: {
  projectRoot: string;
  runRoot: string;
  stepName: string;
  artifactSequence: number;
  status: MachineCheckEvidence['status'];
  entrySequence?: number;
  history: MachineCheckEvidence[];
}): MachineCheckEvidence {
  writeMachineCheckInput({
    runRoot: input.runRoot,
    projectRoot: input.projectRoot,
    stepName: input.stepName,
    uses: 'custom/check',
    artifactSequence: input.artifactSequence,
    repositoryRoot: input.projectRoot,
    changedFiles: ['src/input.ts'],
  });
  return writeMachineCheckEvidence({
    runRoot: input.runRoot,
    projectRoot: input.projectRoot,
    evidence: evidence(input.stepName, input.artifactSequence, input.status, input.entrySequence),
    executor: { type: 'command', command: './scripts/check.sh' },
    cwd: input.projectRoot,
    stdout: 'token=top-secret\ncheck output\n',
    stderr: 'not ready\n',
    history: input.history,
  });
}

async function runPassingCheckWithSaveFailure(
  projectRoot: string,
  failure: 'result' | 'summary',
  enforcement: MachineCheckEvidence['enforcement'],
) {
  const runRoot = join(projectRoot, '.takt', 'runs', 'run');
  const stepSegment = `edit-${createHash('sha256').update('edit').digest('hex').slice(0, 12)}`;
  const machineChecksRoot = join(runRoot, 'machine-checks');
  if (failure === 'summary') {
    mkdirSync(join(machineChecksRoot, 'summary.json'), { recursive: true });
  } else {
    mkdirSync(join(
      machineChecksRoot, 'steps', stepSegment, 'custom', 'check', 'attempts', '001', 'result.json',
    ), { recursive: true });
  }
  const check: ResolvedMachineCheck = {
    uses: 'custom/check',
    enforcement,
    maxAttempts: 1,
    onExhausted: 'abort',
    definition: {
      name: 'custom/check',
      source: 'project',
      sourcePath: join(projectRoot, '.takt', 'checks', 'custom', 'check.yaml'),
      executor: { type: 'builtin', check: 'redundant_optional_call' },
      applicability: {},
      defaults: { scope: 'task_diff', enforcement, maxAttempts: 1, onExhausted: 'abort' },
    },
  };
  const evidenceHistory: MachineCheckEvidence[] = [];
  const attempts = new MachineCheckAttemptTracker();
  const result = await runMachineChecks({
    machineChecks: [check],
    projectRoot,
    runRoot,
    entry: attempts.beginStep('edit', 'machine-check-evidence/edit'),
    getReviewScope: () => ({
      kind: 'collected',
      repositoryRoot: projectRoot,
      paths: [],
      source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
    }),
    attempts,
    evidenceHistory,
  });
  return { result, evidenceHistory };
}

describe('machine check evidence persistence', () => {
  it('restores the summary and artifact sequence without overwriting an earlier run attempt', () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const history: MachineCheckEvidence[] = [];
    const tracker = new MachineCheckAttemptTracker();
    const first = tracker.nextAttempt(tracker.beginStep('edit', 'resume/edit'), 'custom/check');
    writeAttempt({ projectRoot, runRoot, stepName: 'edit', artifactSequence: first.artifactSequence, status: 'FAIL', history });

    const restored = readMachineCheckEvidenceHistory({ runRoot, projectRoot });
    const resumedTracker = new MachineCheckAttemptTracker();
    resumedTracker.restoreArtifactSequences(restored);
    const second = resumedTracker.nextAttempt(resumedTracker.beginStep('edit', 'resume/edit'), 'custom/check');
    writeAttempt({
      projectRoot, runRoot, stepName: 'edit', artifactSequence: second.artifactSequence,
      status: 'PASS', entrySequence: second.entrySequence, history: restored,
    });

    expect(second).toEqual({ attempt: 1, artifactSequence: 2, entrySequence: 2 });
    const summary = readMachineCheckEvidenceHistory({ runRoot, projectRoot });
    expect(summary.map((attempt) => [attempt.artifactSequence, attempt.status])).toEqual([[1, 'FAIL'], [2, 'PASS']]);
    expect(summary[0]!.resultPath).toContain('/attempts/001/');
    expect(summary[1]!.resultPath).toContain('/attempts/002/');
    expect(readFileSync(join(projectRoot, summary[0]!.resultPath!), 'utf8')).toContain('"status": "FAIL"');
    expect(readFileSync(join(projectRoot, summary[0]!.stdoutPath!), 'utf8')).not.toContain('top-secret');
    if (process.platform !== 'win32') {
      expect(statSync(join(projectRoot, summary[0]!.resultPath!)).mode & 0o777).toBe(0o600);
    }
  });

  it('keeps sanitized step paths distinct for distinct raw step names', () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const history: MachineCheckEvidence[] = [];
    const first = writeAttempt({ projectRoot, runRoot, stepName: 'a/b', artifactSequence: 1, status: 'FAIL', history });
    const second = writeAttempt({ projectRoot, runRoot, stepName: 'a:b', artifactSequence: 1, status: 'PASS', history });
    const collidingSanitizedName = `a_b-${createHash('sha256').update('a/b').digest('hex').slice(0, 12)}`;
    const third = writeAttempt({ projectRoot, runRoot, stepName: collidingSanitizedName, artifactSequence: 1, status: 'PASS', history });

    expect(new Set([first.resultPath, second.resultPath, third.resultPath]).size).toBe(3);
    expect(history).toHaveLength(3);
  });

  it('rejects a symlinked summary instead of reading through it on resume', () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    mkdirSync(join(runRoot, 'machine-checks'), { recursive: true });
    const target = join(projectRoot, 'outside.json');
    writeFileSync(target, '{}\n');
    symlinkSync(target, join(runRoot, 'machine-checks', 'summary.json'));

    expect(() => readMachineCheckEvidenceHistory({ runRoot, projectRoot })).toThrow('not a regular file');
  });

  it('turns an evidence-save failure into ERROR instead of a successful check', async () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const stepSegment = `edit-${createHash('sha256').update('edit').digest('hex').slice(0, 12)}`;
    const inputDirectory = join(runRoot, 'machine-checks', 'steps', stepSegment, 'custom', 'check', 'attempts', '001', 'input.json');
    mkdirSync(inputDirectory, { recursive: true });
    const check: ResolvedMachineCheck = {
      uses: 'custom/check',
      enforcement: 'required',
      maxAttempts: 1,
      onExhausted: 'abort',
      definition: {
        name: 'custom/check',
        source: 'project',
        sourcePath: join(projectRoot, '.takt', 'checks', 'custom', 'check.yaml'),
        executor: { type: 'command', command: './scripts/check.sh' },
        applicability: {},
        defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 1, onExhausted: 'abort' },
      },
    };

    const attempts = new MachineCheckAttemptTracker();
    const result = await runMachineChecks({
      machineChecks: [check],
      projectRoot,
      runRoot,
      entry: attempts.beginStep('edit', 'save-failure/edit'),
      getReviewScope: () => ({
        kind: 'collected',
        repositoryRoot: projectRoot,
        paths: ['src/input.ts'],
        source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
      }),
      attempts,
      evidenceHistory: [],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe('error');
      expect(result.response.error).toContain('Could not save machine check evidence');
    }
    const history = readMachineCheckEvidenceHistory({ runRoot, projectRoot });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ status: 'ERROR', reason: expect.stringContaining('Could not save machine check evidence') });
  });

  it.each(['required', 'advisory'] as const)('keeps %s result-save ERROR in shared history without a missing result reference', async (enforcement) => {
    const projectRoot = project();

    const { result, evidenceHistory } = await runPassingCheckWithSaveFailure(projectRoot, 'result', enforcement);

    expect(result.ok).toBe(enforcement === 'advisory');
    expect(evidenceHistory).toHaveLength(1);
    expect(evidenceHistory[0]).toMatchObject({
      status: 'ERROR',
      enforcement,
      reason: expect.stringContaining('Could not save machine check evidence'),
    });
    expect(evidenceHistory[0]!.resultPath).toBeUndefined();
    expect(evidenceHistory[0]!.summaryPath).toBeDefined();
    const saved = readMachineCheckEvidenceHistory({
      runRoot: join(projectRoot, '.takt', 'runs', 'run'),
      projectRoot,
    });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ status: 'ERROR', enforcement });
    expect(saved[0]!.resultPath).toBeUndefined();
  });

  it.each(['required', 'advisory'] as const)('makes a written result consistent when %s summary saving fails', async (enforcement) => {
    const projectRoot = project();

    const { result, evidenceHistory } = await runPassingCheckWithSaveFailure(projectRoot, 'summary', enforcement);

    expect(result.ok).toBe(enforcement === 'advisory');
    expect(evidenceHistory).toHaveLength(1);
    const saved = evidenceHistory[0]!;
    expect(saved).toMatchObject({ status: 'ERROR', enforcement });
    expect(saved.summaryPath).toBeUndefined();
    expect(saved.resultPath).toBeDefined();
    const resultDocument = JSON.parse(readFileSync(join(projectRoot, saved.resultPath!), 'utf8')) as {
      status: string;
      artifacts: Record<string, string>;
    };
    expect(resultDocument.status).toBe('ERROR');
    for (const artifact of Object.values(resultDocument.artifacts)) {
      expect(existsSync(join(projectRoot, saved.resultPath!, '..', artifact))).toBe(true);
    }
  });
});
