import { createHash, type BinaryToTextEncoding } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { MachineCheckEvidence, ResolvedMachineCheck } from '../core/models/index.js';
import { MachineCheckAttemptTracker, machineCheckFingerprint, machineCheckOpaqueId } from '../core/workflow/machine-checks/attempts.js';
import { InstructionBuilder } from '../core/workflow/instruction/InstructionBuilder.js';
import { ReportInstructionBuilder } from '../core/workflow/instruction/ReportInstructionBuilder.js';
import { resolveMachineCheckDirectives } from '../core/workflow/machine-checks/directives.js';
import {
  MachineCheckAttemptReservationConflictError,
  readMachineCheckAttemptAllocations,
  readMachineCheckEvidenceHistory,
  reserveMachineCheckAttempt,
  restoreMachineCheckEvidenceHistory,
  writeMachineCheckEvidence,
  writeMachineCheckInput,
} from '../core/workflow/machine-checks/evidence.js';
import { runMachineChecks } from '../core/workflow/machine-checks/runner.js';
import { renderMachineCheckReviewResults } from '../core/workflow/machine-checks/review-results.js';
import { getExecutionSecrets, setExecutionSecrets } from '../shared/utils/execution-secrets.js';
import * as builtinMachineCheck from '../core/workflow/machine-checks/builtin.js';
import { makeStep } from './engine-test-helpers.js';
import { makeInstructionContext } from './test-helpers.js';
import { makeMachineCheckEvidence } from './helpers/machine-check-evidence.js';
import { findMachineCheckReviewResultsBlock, parseMachineCheckReviewResults } from './helpers/machine-check-review-results.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, lstatSync: vi.fn(actual.lstatSync) };
});

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, createHash: vi.fn(actual.createHash) };
});

const collidingCheckIds = ['custom/fixture-collision-first', 'custom/fixture-collision-second'];

async function mockCheckFingerprintCollision(onFinished: typeof onTestFinished): Promise<void> {
  const { createHash: actualCreateHash } = await vi.importActual<typeof import('node:crypto')>('node:crypto');
  onFinished(() => { vi.mocked(createHash).mockImplementation(actualCreateHash); });
  vi.mocked(createHash).mockImplementation((algorithm, options) => {
    const hash = actualCreateHash(algorithm, options);
    const update = vi.spyOn(hash, 'update');
    const digest = hash.digest.bind(hash);
    hash.digest = ((encoding?: BinaryToTextEncoding) => {
      const bytes = digest();
      const value = update.mock.calls[0]?.[0];
      if (algorithm === 'sha256' && typeof value === 'string' && collidingCheckIds.includes(value)) {
        // Keep the actual suffix while forcing both fixture IDs into the same 128-bit prefix.
        bytes.fill(0x5a, 0, 16);
      }
      return encoding === undefined ? bytes : bytes.toString(encoding);
    }) as typeof hash.digest;
    return hash;
  });
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'takt-machine-check-evidence-'));
  roots.push(root);
  return root;
}

function locateUnreservedInputPath(reservation: Parameters<typeof reserveMachineCheckAttempt>[0]): string {
  const probeProject = project();
  const probeRun = join(probeProject, 'run');
  const { absoluteInputPath } = reserveMachineCheckAttempt({
    ...reservation, projectRoot: probeProject, runRoot: probeRun,
  });
  return join(reservation.runRoot, relative(probeRun, absoluteInputPath));
}

function evidence(
  stepName: string,
  artifactSequence: number,
  status: MachineCheckEvidence['status'],
  entrySequence = 1,
  attempt = 1,
): MachineCheckEvidence {
  return {
    uses: 'custom/check',
    stepName,
    entrySequence,
    enforcement: 'required',
    onExhausted: 'abort',
    status,
    attempt,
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
  enforcement?: MachineCheckEvidence['enforcement'];
  entrySequence?: number;
  attempt?: number;
  history: readonly MachineCheckEvidence[];
}): MachineCheckEvidence {
  reserveMachineCheckAttempt({
    runRoot: input.runRoot,
    projectRoot: input.projectRoot,
    stepName: input.stepName,
    uses: 'custom/check',
    artifactSequence: input.artifactSequence,
    entrySequence: input.entrySequence ?? 1,
  });
  const { inputPath } = writeMachineCheckInput({
    runRoot: input.runRoot,
    projectRoot: input.projectRoot,
    stepName: input.stepName,
    uses: 'custom/check',
    artifactSequence: input.artifactSequence,
    entrySequence: input.entrySequence ?? 1,
    repositoryRoot: input.projectRoot,
    changedFiles: ['src/input.ts'],
  });
  return writeMachineCheckEvidence({
    runRoot: input.runRoot,
    projectRoot: input.projectRoot,
    reservedStepName: input.stepName,
    evidence: {
      ...evidence(input.stepName, input.artifactSequence, input.status, input.entrySequence, input.attempt),
      enforcement: input.enforcement ?? 'required',
      inputPath,
    },
    executor: { type: 'command', command: './scripts/check.sh' },
    cwd: input.projectRoot,
    stdout: 'token=top-secret\ncheck output\n',
    stderr: 'not ready\n',
    history: input.history,
  });
}

function reservedAttemptDirectory(runRoot: string, step: string, checkId: string, sequence: number): string {
  const matchingDirectories = readdirSync(join(runRoot, 'machine-checks', 'steps'), {
    recursive: true, withFileTypes: true,
  }).filter((entry) => {
    if (!entry.isFile() || entry.name !== 'allocation.json') return false;
    const allocation = JSON.parse(readFileSync(join(entry.parentPath, entry.name), 'utf8')) as {
      step: string;
      check_id: string;
      artifact_sequence: number;
    };
    return allocation.step === step && allocation.check_id === checkId && allocation.artifact_sequence === sequence;
  });
  const [reservation] = matchingDirectories;
  if (matchingDirectories.length !== 1 || reservation === undefined) {
    throw new Error(`Expected one reservation for ${step}, ${checkId}, sequence ${sequence}`);
  }
  return reservation.parentPath;
}

async function runPassingCheckWithSaveFailure(
  projectRoot: string,
  failure: 'paths' | 'result' | 'summary',
  enforcement: MachineCheckEvidence['enforcement'],
) {
  const runRoot = join(projectRoot, '.takt', 'runs', 'run');
  const stepName = 'edit/source';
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
  const checkedSources = { findings: [], sourceFingerprint: undefined };
  const checkExecutor = vi.spyOn(builtinMachineCheck, 'runBuiltinMachineCheck').mockImplementationOnce(async () => {
    const attemptDirectory = reservedAttemptDirectory(runRoot, stepName, check.uses, 1);
    if (failure === 'paths') {
      const lstat = vi.mocked(lstatSync).getMockImplementation()!;
      vi.mocked(lstatSync).mockImplementation((path, options) => {
        if (path === attemptDirectory) {
          throw Object.assign(new Error(`EACCES: permission denied, lstat '${path}'`), { code: 'EACCES', path });
        }
        return lstat(path, options);
      });
    } else if (failure === 'result') {
      mkdirSync(join(attemptDirectory, 'result.json'));
    } else {
      mkdirSync(join(runRoot, 'machine-checks', 'summary.json'));
    }
    return checkedSources;
  });
  try {
    const result = await runMachineChecks({
      machineChecks: [check],
      projectRoot,
      runRoot,
      entry: attempts.beginStep(stepName, 'machine-check-evidence/edit'),
      getReviewScope: () => ({
        kind: 'collected',
        repositoryRoot: projectRoot,
        paths: [],
        source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
      }),
      attempts,
      evidenceHistory,
    });
    expect(checkExecutor).toHaveBeenCalledTimes(1);
    await expect(checkExecutor.mock.results[0]?.value).resolves.toEqual(checkedSources);
    return { result, evidenceHistory };
  } finally {
    checkExecutor.mockRestore();
    vi.mocked(lstatSync).mockReset();
  }
}

describe('machine check evidence persistence', () => {
  it('uses the reserved artifact references in the terminal evidence fixture', () => {
    const projectRoot = project();
    const fixture = makeMachineCheckEvidence();
    const { stepName, uses, artifactSequence, entrySequence } = fixture;
    const { absoluteInputPath: _absoluteInputPath, ...references } = reserveMachineCheckAttempt({
      projectRoot, runRoot: join(projectRoot, '.takt', 'runs', 'run-1'),
      stepName, uses, artifactSequence, entrySequence,
    });

    expect(fixture).toMatchObject(references);
  });

  it('preserves the reserved attempt when replacing fixture findings', () => {
    const original = makeMachineCheckEvidence();
    const findings = [{ message: 'replacement finding', path: 'input.ts' }];
    const overrides = { findings, artifactSequence: 3 };

    expect(makeMachineCheckEvidence(overrides)).toEqual({ ...original, findings });
  });

  it('preserves original paths in input.json and keeps the file private', () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const changedFile = 'src/token=top-secret.ts';
    const repositoryRoot = join(projectRoot, 'token=top-secret');
    reserveMachineCheckAttempt({
      runRoot,
      projectRoot,
      stepName: 'edit',
      uses: 'custom/check',
      artifactSequence: 1,
      entrySequence: 1,
    });

    const references = writeMachineCheckInput({
      runRoot,
      projectRoot,
      stepName: 'edit',
      uses: 'custom/check',
      artifactSequence: 1,
      entrySequence: 1,
      repositoryRoot,
      changedFiles: ['src/input.ts', changedFile],
    });

    const inputPath = join(projectRoot, references.inputPath);
    expect(JSON.parse(readFileSync(inputPath, 'utf8'))).toEqual({
      scope: 'task_diff',
      repository_root: repositoryRoot,
      changed_files: ['src/input.ts', changedFile],
    });
    if (process.platform !== 'win32') expect(statSync(inputPath).mode & 0o777).toBe(0o600);
  });

  it('publishes distinct, readable artifact references for two masked checks across resume', async ({ onTestFinished }) => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const secretValues = ['fixture-check-value', 'fixture-other-value'];
    const originalSecrets = getExecutionSecrets();
    onTestFinished(() => setExecutionSecrets(originalSecrets));
    setExecutionSecrets([...originalSecrets, ...secretValues]);
    const checkIds = secretValues.map((value) => `custom/${value}`);
    const checks: ResolvedMachineCheck[] = checkIds.map((uses) => ({
      uses,
      enforcement: 'required',
      maxAttempts: 1,
      onExhausted: 'abort',
      definition: {
        name: uses,
        source: 'project',
        sourcePath: join(projectRoot, '.takt', 'checks', `${uses}.yaml`),
        executor: { type: 'builtin', check: 'redundant_optional_call' },
        applicability: {},
        defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 1, onExhausted: 'abort' },
      },
    }));
    const run = async (attempts: MachineCheckAttemptTracker, evidenceHistory: MachineCheckEvidence[]) => {
      const result = await runMachineChecks({
        machineChecks: checks,
        projectRoot,
        runRoot,
        entry: attempts.beginStep('edit', 'edit'),
        getReviewScope: () => ({
          kind: 'collected',
          repositoryRoot: projectRoot,
          paths: [],
          source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
        }),
        attempts,
        evidenceHistory,
      });
      if (!result.ok || result.evidence === undefined) throw new Error('The checks did not complete');
      return result.evidence;
    };

    const first = await run(new MachineCheckAttemptTracker(), []);
    const publicIds = first.map(({ displayUses }) => displayUses);
    for (const { resultPath, stdoutPath, stderrPath } of first) {
      for (const path of [resultPath!, stdoutPath!, stderrPath!]) {
        expect.soft(existsSync(join(projectRoot, path)), 'Reference resolves to a saved artifact').toBe(true);
      }
    }
    expect(new Set(publicIds).size).toBe(checkIds.length);

    setExecutionSecrets(originalSecrets);
    const restored = readMachineCheckEvidenceHistory({ runRoot, projectRoot });
    expect(restored).toEqual(first);
    const resumedTracker = new MachineCheckAttemptTracker();
    resumedTracker.restoreArtifactSequences(restored, readMachineCheckAttemptAllocations(runRoot));
    const second = await run(resumedTracker, [...restored]);
    expect(second.map(({ displayUses }) => displayUses)).toEqual(publicIds);
    const report = new ReportInstructionBuilder(makeStep('edit', {
      machineChecks: checks,
      outputContracts: [{ name: 'report.md', format: 'Check findings' }],
    }), {
      ...makeInstructionContext({ machineCheckEntrySequence: 2, machineCheckEvidence: [...restored, ...second] }),
      reportDir: projectRoot,
    }).build();
    expect(parseMachineCheckReviewResults(report)).toMatchObject({
      current_results: second.map(({ displayUses, resultPath, stdoutPath, stderrPath }) => ({
        check_id: displayUses, status: 'PASS', latest_result: { uses: displayUses, resultPath, stdoutPath, stderrPath },
      })),
    });
    for (const secretValue of secretValues) expect(report).not.toContain(secretValue);

    for (const [index, uses] of checkIds.entries()) {
      for (const [offset, attempts] of [restored, second].entries()) {
        const sequence = offset + 1;
        const attempt = attempts[index]!;
        expect(attempt).toMatchObject({ uses, status: 'PASS', artifactSequence: sequence });
        const attemptDir = reservedAttemptDirectory(runRoot, 'edit', uses, sequence);
        expect(join(projectRoot, attempt.resultPath!)).toBe(join(attemptDir, 'result.json'));
        expect(join(projectRoot, attempt.stdoutPath!)).toBe(join(attemptDir, 'stdout.log'));
        expect(join(projectRoot, attempt.stderrPath!)).toBe(join(attemptDir, 'stderr.log'));
        for (const path of [attempt.inputPath!, attempt.resultPath!, attempt.stdoutPath!, attempt.stderrPath!]) {
          expect(statSync(join(projectRoot, path)).isFile()).toBe(true);
          for (const secretValue of secretValues) expect(path).not.toContain(secretValue);
        }
        expect(JSON.parse(readFileSync(join(projectRoot, attempt.resultPath!), 'utf8'))).toMatchObject({
          check_id: publicIds[index], status: 'PASS', artifact_sequence: sequence,
        });
      }
    }

    const summary = readFileSync(join(runRoot, 'machine-checks', 'summary.json'), 'utf8');
    for (const secretValue of secretValues) expect(summary).not.toContain(secretValue);
    expect(JSON.parse(summary)).toMatchObject({
      attempts: [...publicIds, ...publicIds].map((check_id) => ({ check_id, status: 'PASS' })),
    });
  });

  it.each(['PASS', 'FAIL', 'NOT_APPLICABLE', 'ERROR', 'legacy'] as const)(
    'uses the latest eligible default result after restoring a %s attempt',
    (latestStatus) => {
      const projectRoot = project();
      const runRoot = join(projectRoot, 'run');
      const paths = { projectRoot, runRoot };
      const uses = 'ai-antipattern/empty-catch';
      const history: MachineCheckEvidence[] = [];
      const write = (attempt: MachineCheckEvidence) => {
        reserveMachineCheckAttempt({ ...paths, ...attempt });
        history.push(writeMachineCheckEvidence({
          ...paths,
          reservedStepName: attempt.stepName,
          evidence: attempt,
          executor: { type: 'builtin', check: 'empty_catch' },
          cwd: projectRoot,
          history,
        }));
      };
      const status = latestStatus === 'legacy' ? 'FAIL' : latestStatus;
      if (latestStatus !== 'legacy') {
        write({ ...evidence('earlier-edit', 1, 'FAIL'), uses, enforcement: 'advisory', appliedByDefault: true });
      }
      const findings = status === 'FAIL' ? [{ path: 'input.ts', line: 2, message: 'Empty catch block' }] : [];
      write({
        ...evidence('latest-edit', 2, status, 2),
        uses,
        enforcement: 'advisory',
        findings,
        ...(latestStatus === 'legacy' ? {} : { appliedByDefault: true }),
      });

      const restored: MachineCheckEvidence[] = [];
      restoreMachineCheckEvidenceHistory({ ...paths, isChildWorkflow: false }, restored);
      const instruction = new InstructionBuilder(
        makeStep('review', { edit: false }),
        makeInstructionContext({ machineCheckEntrySequence: 3, machineCheckEvidence: restored }),
      ).build();

      if (latestStatus !== 'legacy' && (status === 'PASS' || status === 'FAIL')) {
        const resultPath = history.at(-1)!.resultPath;
        expect(resultPath).toBeDefined();
        expect(JSON.parse(readFileSync(join(projectRoot, resultPath!), 'utf8'))).toMatchObject({ status, findings });
        const results = parseMachineCheckReviewResults(instruction);
        expect(results).toMatchObject({
          current_results: [],
          upstream_results: [{
            check_id: uses, status, latest_result: { stepName: 'latest-edit', resultPath, findings },
          }],
          previous_results: [],
        });
        expect(results).not.toHaveProperty('upstream_results.0.latest_result.appliedByDefault');
        expect(results).not.toHaveProperty('upstream_results.0.verified_current_source');
      } else {
        expect(findMachineCheckReviewResultsBlock(instruction)).toBeUndefined();
      }
    },
  );

  it('publishes only references to existing regular files of the expected kind after resume', () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, 'run');
    const saved = writeAttempt({
      projectRoot, runRoot, stepName: 'edit', artifactSequence: 1, status: 'PASS', history: [],
    });
    const summaryPath = join(projectRoot, saved.summaryPath!);
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    summary.attempts[0].result = saved.stderrPath;
    const modifiedSummary = JSON.stringify(summary);
    writeFileSync(summaryPath, modifiedSummary);
    rmSync(join(projectRoot, saved.inputPath!));
    const stdoutPath = join(projectRoot, saved.stdoutPath!);
    rmSync(stdoutPath);
    mkdirSync(stdoutPath);
    const resultPath = join(projectRoot, saved.resultPath!);
    const originalResult = readFileSync(resultPath, 'utf8');

    const review = renderMachineCheckReviewResults({
      step: makeStep('edit'),
      entrySequence: 1,
      evidence: readMachineCheckEvidenceHistory({ runRoot, projectRoot }),
      directiveCheckIds: [saved.uses],
    });
    const expectedAttempt = {
      ...saved, resultPath: undefined, inputPath: undefined, stdoutPath: undefined,
    };
    expect(parseMachineCheckReviewResults(review)).toEqual({
      current_step: 'edit',
      current_entry_sequence: 1,
      current_results: [{
        check_id: saved.uses, status: 'PASS', attempts: [expectedAttempt], latest_result: expectedAttempt,
      }],
      previous_results: [],
    });
    expect(readFileSync(summaryPath, 'utf8')).toBe(modifiedSummary);
    expect(readFileSync(resultPath, 'utf8')).toBe(originalResult);
  });

  it.each([true, false])('keeps colliding masked checks and findings distinct with allocations present=%s', async (keepAllocations) => {
    await mockCheckFingerprintCollision(onTestFinished);
    const projectRoot = project();
    const runRoot = join(projectRoot, 'run');
    const paths = { projectRoot, runRoot };
    const tracker = new MachineCheckAttemptTracker();
    const originalSecrets = getExecutionSecrets();
    const fixtureSecrets = collidingCheckIds.map((uses) => uses.split('/')[1]!);
    onTestFinished(() => setExecutionSecrets(originalSecrets));
    setExecutionSecrets([...originalSecrets, ...fixtureSecrets]);

    const entry = tracker.beginStep('review', 'review');
    const policy = resolveMachineCheckDirectives({
      content: collidingCheckIds.map((uses) => `{{machine_check:${uses}}}`).join('\n'),
      sourceLabel: 'review policy',
      assertKnown: (uses) => { expect(collidingCheckIds).toContain(uses); return undefined; },
    });
    const history: MachineCheckEvidence[] = [];
    const expectedFindings = new Map([
      [collidingCheckIds[0]!, [{ message: 'not ready' }]],
      [collidingCheckIds[1]!, []],
    ]);
    for (const [index, uses] of collidingCheckIds.entries()) {
      const allocated = tracker.nextAttempt(entry, uses);
      const attempt = {
        ...evidence(entry.stepName, allocated.artifactSequence, index === 0 ? 'FAIL' : 'PASS'),
        ...allocated,
        uses,
        displayUses: tracker.displayCheckId(uses),
        findings: expectedFindings.get(uses)!.map((finding) => ({ ...finding })),
      };
      const { resultPath } = reserveMachineCheckAttempt({ ...paths, ...attempt });
      history.push(writeMachineCheckEvidence({
        ...paths,
        reservedStepName: entry.stepName,
        evidence: attempt,
        executor: { type: 'builtin', check: 'redundant_optional_call' },
        cwd: projectRoot,
        history,
      }));
      if (!keepAllocations) rmSync(join(projectRoot, dirname(resultPath), 'allocation.json'));
    }

    const reversedTracker = new MachineCheckAttemptTracker();
    const reversedAliases = [...collidingCheckIds].reverse().map((uses) => reversedTracker.displayCheckId(uses));
    const aliases = history.map(({ displayUses }) => displayUses);
    expect.soft(new Set(aliases).size).toBe(2);
    expect(aliases).toEqual(reversedAliases.reverse());
    expect.soft(history.map(({ artifactSequence }) => artifactSequence)).toEqual([1, 1]);
    for (const [index, { resultPath, status }] of history.entries()) {
      expect(JSON.parse(readFileSync(join(projectRoot, resultPath!), 'utf8'))).toMatchObject({
        check_id: aliases[index], status, findings: expectedFindings.get(collidingCheckIds[index]!),
      });
    }

    setExecutionSecrets(originalSecrets);
    const restored = readMachineCheckEvidenceHistory(paths);
    expect.soft(restored.map(({ uses }) => uses)).toEqual(keepAllocations ? collidingCheckIds : aliases);
    const instruction = new InstructionBuilder(
      makeStep('review', { policyContents: [policy] }),
      makeInstructionContext({ machineCheckEntrySequence: entry.entrySequence, machineCheckEvidence: restored }),
    ).build();
    expect(parseMachineCheckReviewResults(instruction)).toMatchObject({
      current_results: history.map(({ displayUses, status, resultPath }, index) => ({
        check_id: displayUses,
        status,
        latest_result: { uses: displayUses, status, findings: expectedFindings.get(collidingCheckIds[index]!), resultPath },
      })),
    });
    const resultsBlock = findMachineCheckReviewResultsBlock(instruction)!;
    const policyBody = instruction.replace(resultsBlock.text, '');
    for (const alias of aliases) expect(policyBody).not.toContain(alias!);
    for (const secret of fixtureSecrets) expect(instruction).not.toContain(secret);

    const summaryPath = join(runRoot, 'machine-checks', 'summary.json');
    const legacySummary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    const shortFingerprint = machineCheckFingerprint(collidingCheckIds[0]!);
    expect(machineCheckFingerprint(collidingCheckIds[1]!)).toEqual(shortFingerprint);
    for (const attempt of legacySummary.attempts) {
      attempt.artifact_check_id = shortFingerprint;
      attempt.check_id = machineCheckOpaqueId(shortFingerprint);
    }
    writeFileSync(summaryPath, JSON.stringify(legacySummary));

    // The reviewer must ignore short fingerprints even if the current configuration has only one candidate.
    const requestedIds = keepAllocations ? collidingCheckIds.slice(0, 1) : collidingCheckIds;
    const legacyResults = renderMachineCheckReviewResults({
      step: makeStep(entry.stepName),
      entrySequence: entry.entrySequence,
      evidence: readMachineCheckEvidenceHistory(paths),
      directiveCheckIds: requestedIds,
    });
    expect(parseMachineCheckReviewResults(legacyResults)).toMatchObject({
      current_results: aliases.slice(0, requestedIds.length).map((check_id) => ({ check_id, status: 'NOT_RUN', attempts: [] })),
    });

    if (keepAllocations) {
      // Leave only the FAILing check's allocation while the summary contains the other check's PASS.
      legacySummary.attempts = [legacySummary.attempts[1]];
      writeFileSync(summaryPath, JSON.stringify(legacySummary));
      rmSync(join(projectRoot, dirname(history[1]!.resultPath!), 'allocation.json'));
      const restoredLegacy = readMachineCheckEvidenceHistory(paths);
      expect(restoredLegacy.map(({ uses, status }) => ({ uses, status }))).toEqual([
        { uses: machineCheckOpaqueId(shortFingerprint), status: 'PASS' },
      ]);
    }

    const resumed = new MachineCheckAttemptTracker();
    resumed.restoreArtifactSequences(readMachineCheckEvidenceHistory(paths), readMachineCheckAttemptAllocations(runRoot));
    const resumedEntry = resumed.beginStep(entry.stepName, entry.stepIdentity);
    expect(collidingCheckIds.map((uses) => resumed.nextAttempt(resumedEntry, uses).artifactSequence))
      .toEqual(keepAllocations ? [2, 1] : [1, 1]);
  });

  it.each(['opaque', 'short opaque', 'legacy'] as const)('preserves the attempt when a %s summary has no private allocation', (format) => {
    const projectRoot = project();
    const runRoot = join(projectRoot, 'run');
    const paths = { projectRoot, runRoot };
    const secretValue = 'fixture-no-allocation';
    const uses = `custom/${secretValue}`;
    const originalSecrets = getExecutionSecrets();
    onTestFinished(() => setExecutionSecrets(originalSecrets));
    setExecutionSecrets([...originalSecrets, secretValue]);
    const reservation = { ...paths, stepName: 'edit', uses, artifactSequence: 1, entrySequence: 1 };
    const { resultPath, summaryPath } = reserveMachineCheckAttempt(reservation);
    const saved = writeMachineCheckEvidence({
      ...paths,
      reservedStepName: 'edit',
      evidence: { ...evidence('edit', 1, 'PASS'), uses },
      executor: { type: 'builtin', check: 'redundant_optional_call' },
      cwd: projectRoot,
      history: [],
    });
    const alias = saved.displayUses!;
    const fingerprint = machineCheckFingerprint(uses);
    const storedAlias = format === 'opaque' ? alias : machineCheckOpaqueId(fingerprint);
    const storedResultPath = resultPath.replace(alias, storedAlias);
    rmSync(join(projectRoot, dirname(resultPath), 'allocation.json'));
    if (format !== 'opaque') {
      const aliasDirectory = dirname(dirname(dirname(resultPath)));
      renameSync(join(projectRoot, aliasDirectory), join(projectRoot, aliasDirectory.replace(alias, storedAlias)));
      const absoluteSummaryPath = join(projectRoot, summaryPath);
      const storedId = format === 'legacy' ? 'custom/[REDACTED]' : storedAlias;
      const summary = JSON.parse(readFileSync(absoluteSummaryPath, 'utf8').replaceAll(alias, storedId));
      summary.attempts[0].artifact_check_id = fingerprint;
      writeFileSync(absoluteSummaryPath, JSON.stringify(summary));
    }
    const absoluteResultPath = join(projectRoot, storedResultPath);
    const originalResult = readFileSync(absoluteResultPath, 'utf8');

    setExecutionSecrets(originalSecrets);
    const restored = readMachineCheckEvidenceHistory(paths);
    expect(restored).toHaveLength(1);
    expect(restored[0]!.uses).toBe(storedAlias);
    expect(restored[0]!.resultPath).toBe(format === 'legacy' ? undefined : storedResultPath);
    const reviewerResults = renderMachineCheckReviewResults({
      step: makeStep('edit'),
      entrySequence: 1,
      evidence: restored,
      directiveCheckIds: [uses],
    });
    expect(parseMachineCheckReviewResults(reviewerResults)).toMatchObject({
      current_results: [format === 'opaque' ? {
        check_id: alias,
        status: 'PASS',
        latest_result: { uses: alias, resultPath: storedResultPath },
      } : { check_id: alias, status: 'NOT_RUN', attempts: [] }],
    });
    const tracker = new MachineCheckAttemptTracker();
    tracker.restoreArtifactSequences(restored, readMachineCheckAttemptAllocations(runRoot));
    const entry = tracker.beginStep('edit', 'edit');
    const next = tracker.nextAttempt(entry, uses);
    expect(next.artifactSequence).toBe(format === 'opaque' ? 2 : 1);
    const displayUses = tracker.displayCheckId(uses);
    expect(displayUses).toBe(saved.displayUses);
    const reserved = reserveMachineCheckAttempt({ ...reservation, ...next, displayUses });
    expect(reserved.resultPath).not.toBe(storedResultPath);
    expect(dirname(dirname(reserved.resultPath))).toBe(dirname(dirname(resultPath)));
    expect(readFileSync(absoluteResultPath, 'utf8')).toBe(originalResult);
  });

  it('shows current, upstream, and previous results after resuming without private allocations', ({ onTestFinished }) => {
    const projectRoot = project();
    const runRoot = join(projectRoot, 'run');
    const paths = { projectRoot, runRoot };
    const secretValue = 'fixture-resumed-check';
    const otherSecretValue = 'fixture-unrelated-check';
    const uses = `custom/${secretValue}`;
    const otherCheck = `custom/${otherSecretValue}`;
    const originalSecrets = getExecutionSecrets();
    onTestFinished(() => setExecutionSecrets(originalSecrets));
    setExecutionSecrets([...originalSecrets, secretValue, otherSecretValue]);

    const attempts = [
      { ...evidence('review', 1, 'FAIL', 1), uses, findings: [{ message: 'previous finding' }] },
      { ...evidence('review', 2, 'FAIL', 2), uses, findings: [{ message: 'upstream finding' }] },
      { ...evidence('review', 3, 'FAIL', 3), uses, findings: [{ message: 'current finding' }] },
      { ...evidence('review', 4, 'PASS', 3), uses, attempt: 2 },
      { ...evidence('review', 1, 'FAIL', 3), uses: otherCheck, findings: [{ message: 'unrelated finding' }] },
    ];
    const history: MachineCheckEvidence[] = [];
    for (const attempt of attempts) {
      const { resultPath } = reserveMachineCheckAttempt({ ...paths, ...attempt });
      history.push(writeMachineCheckEvidence({
        ...paths,
        reservedStepName: attempt.stepName,
        evidence: attempt,
        executor: { type: 'builtin', check: 'redundant_optional_call' },
        cwd: projectRoot,
        history,
      }));
      rmSync(join(projectRoot, dirname(resultPath), 'allocation.json'));
    }

    setExecutionSecrets(originalSecrets);
    expect(readMachineCheckAttemptAllocations(runRoot)).toEqual([]);
    const restored: MachineCheckEvidence[] = [];
    restoreMachineCheckEvidenceHistory({ ...paths, isChildWorkflow: false }, restored);
    const policy = resolveMachineCheckDirectives({
      content: `{{machine_check:${uses}}}`,
      sourceLabel: 'review policy',
      assertKnown: (checkId) => { expect(checkId).toBe(uses); return undefined; },
    });
    const instruction = new InstructionBuilder(
      makeStep('review', { policyContents: [policy] }),
      makeInstructionContext({ machineCheckEntrySequence: 3, machineCheckEvidence: restored }),
    ).build();

    const alias = history[0]!.displayUses;
    expect(alias).toMatch(/^~[A-F0-9]{64}$/);
    expect(restored.map((attempt) => attempt.uses)).toEqual([
      alias, alias, alias, alias, history[4]!.displayUses,
    ]);
    const publicResult = ({ entrySequence, status, enforcement, findings }: MachineCheckEvidence) => (
      expect.objectContaining({ uses: alias, entrySequence, status, enforcement, findings })
    );
    const previous = publicResult(attempts[0]!);
    const upstream = publicResult(attempts[1]!);
    const currentFailure = publicResult(attempts[2]!);
    const currentPass = publicResult(attempts[3]!);
    expect(parseMachineCheckReviewResults(instruction)).toMatchObject({
      current_results: [{
        check_id: alias, status: 'PASS', attempts: [currentFailure, currentPass], latest_result: currentPass,
      }],
      upstream_results: [{
        check_id: alias, status: 'FAIL', attempts: [upstream], latest_result: upstream,
      }],
      previous_results: [previous],
    });
    expect(instruction).not.toContain(secretValue);
    expect(instruction).not.toContain(otherSecretValue);
  });

  it('uses the restored display ID in the results after removing the secret', ({ onTestFinished }) => {
    const projectRoot = project();
    const runRoot = join(projectRoot, 'run');
    const secretValue = 'fixture-policy-value';
    const uses = `custom/${secretValue}`;
    const originalSecrets = getExecutionSecrets();
    onTestFinished(() => setExecutionSecrets(originalSecrets));
    setExecutionSecrets([...originalSecrets, secretValue]);
    reserveMachineCheckAttempt({ runRoot, projectRoot, stepName: 'edit', uses, artifactSequence: 1, entrySequence: 1 });
    writeMachineCheckEvidence({
      runRoot,
      projectRoot,
      reservedStepName: 'edit',
      evidence: { ...evidence('edit', 1, 'PASS'), uses },
      executor: { type: 'builtin', check: 'redundant_optional_call' },
      cwd: projectRoot,
      history: [],
    });

    setExecutionSecrets(originalSecrets);
    const restored = readMachineCheckEvidenceHistory({ runRoot, projectRoot });
    const policy = resolveMachineCheckDirectives({
      content: `{{machine_check:${uses}}}`,
      sourceLabel: 'review policy',
      assertKnown: (checkId) => { expect(checkId).toBe(uses); return undefined; },
    });
    expect(policy.machineCheckIds).toEqual([uses]);
    const instruction = new InstructionBuilder(
      makeStep('review', { policyContents: [policy] }),
      makeInstructionContext({ machineCheckEntrySequence: 2, machineCheckEvidence: restored }),
    ).build();

    const displayId = restored[0]!.displayUses!;
    const resultsBlock = findMachineCheckReviewResultsBlock(instruction)!;
    expect(instruction.replace(resultsBlock.text, '')).not.toContain(displayId);
    expect(instruction).not.toContain(secretValue);
    expect(parseMachineCheckReviewResults(instruction)).toMatchObject({
      current_results: [{ check_id: displayId, status: 'NOT_RUN' }],
      upstream_results: [{ check_id: displayId, status: 'PASS', latest_result: { uses: displayId } }],
    });
  });

  it('restores sequences when the latest allocation is newer than the summary', () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const tracker = new MachineCheckAttemptTracker();
    const first = tracker.nextAttempt(tracker.beginStep('edit', 'resume/edit'), 'custom/check');
    writeAttempt({ projectRoot, runRoot, stepName: 'edit', artifactSequence: first.artifactSequence, status: 'FAIL', history: [] });
    const legacyReservation = reserveMachineCheckAttempt({
      projectRoot, runRoot, stepName: 'edit', uses: 'custom/check', entrySequence: 4, artifactSequence: 2,
    });
    writeFileSync(join(dirname(legacyReservation.absoluteInputPath), 'allocation.json'), JSON.stringify({
      version: 1, step: 'edit', check_id: 'custom/check', entry_sequence: 4, artifact_sequence: 2,
    }));
    reserveMachineCheckAttempt({
      projectRoot, runRoot, stepName: 'edit', uses: 'custom/other', entrySequence: 4, artifactSequence: 9,
    });

    const restored = readMachineCheckEvidenceHistory({ runRoot, projectRoot });
    const allocations = readMachineCheckAttemptAllocations(runRoot);
    expect(restored).toEqual([expect.objectContaining({
      entrySequence: 1, artifactSequence: 1, inputPath: expect.any(String),
    })]);
    expect(JSON.parse(readFileSync(join(projectRoot, restored[0]!.inputPath!), 'utf8'))).toEqual({
      scope: 'task_diff',
      repository_root: projectRoot,
      changed_files: ['src/input.ts'],
    });
    expect(allocations).toEqual(expect.arrayContaining([
      expect.objectContaining({ stepName: 'edit', uses: 'custom/check', entrySequence: 4, artifactSequence: 2 }),
      expect.objectContaining({ stepName: 'edit', uses: 'custom/other', entrySequence: 4, artifactSequence: 9 }),
    ]));
    const resumedTracker = new MachineCheckAttemptTracker();
    resumedTracker.restoreArtifactSequences(restored, allocations);
    const resumedEntry = resumedTracker.beginStep('edit', 'resume/edit');
    const resumed = resumedTracker.nextAttempt(resumedEntry, 'custom/check');
    expect(resumed).toEqual({ attempt: 1, artifactSequence: 3, entrySequence: 5 });
    expect(resumedTracker.nextAttempt(resumedEntry, 'custom/other'))
      .toEqual({ attempt: 1, artifactSequence: 10, entrySequence: 5 });
    expect(resumedTracker.nextAttempt(resumedTracker.beginStep('review', 'resume/review'), 'custom/check'))
      .toEqual({ attempt: 1, artifactSequence: 1, entrySequence: 6 });
    const resumedEvidence = writeAttempt({
      projectRoot, runRoot, stepName: 'edit', artifactSequence: resumed.artifactSequence,
      status: 'PASS', entrySequence: resumed.entrySequence, history: restored,
    });

    const summary = readMachineCheckEvidenceHistory({ runRoot, projectRoot });
    expect(restored.map(({ artifactSequence }) => artifactSequence)).toEqual([1]);
    expect(summary.at(-1)).toEqual(resumedEvidence);
    expect(summary.map((attempt) => [attempt.entrySequence, attempt.artifactSequence, attempt.status]))
      .toEqual([[1, 1, 'FAIL'], [5, 3, 'PASS']]);
    expect(summary[0]!.resultPath).toContain(join('attempts', '001'));
    expect(summary[1]!.resultPath).toContain(join('attempts', '003'));
    expect(readFileSync(join(projectRoot, summary[0]!.resultPath!), 'utf8')).toContain('"status": "FAIL"');
    expect(readFileSync(join(projectRoot, summary[0]!.stdoutPath!), 'utf8')).not.toContain('top-secret');
    if (process.platform !== 'win32') {
      expect(statSync(join(projectRoot, summary[0]!.resultPath!)).mode & 0o777).toBe(0o600);
    }
  });

  it.each([
    { winner: 'artifact', summaryStep: 'edit', summaryArtifact: 7, summaryEntry: 2, nextArtifact: 8, nextEntry: 6 },
    { winner: 'entry', summaryStep: 'edit', summaryArtifact: 2, summaryEntry: 8, nextArtifact: 5, nextEntry: 9 },
  ])('restores maximum sequences when the summary has the highest $winner number', ({
    summaryStep, summaryArtifact, summaryEntry, nextArtifact, nextEntry,
  }) => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const saved = writeAttempt({
      projectRoot, runRoot, stepName: summaryStep, status: 'PASS', history: [],
      artifactSequence: summaryArtifact, entrySequence: summaryEntry,
    });
    // Keep the completed attempt in the summary while the allocation scan sees only the other attempt.
    rmSync(join(projectRoot, dirname(saved.resultPath!), 'allocation.json'));
    reserveMachineCheckAttempt({
      projectRoot, runRoot, stepName: 'edit', uses: 'custom/check', artifactSequence: 4, entrySequence: 5,
    });

    const tracker = new MachineCheckAttemptTracker();
    tracker.restoreArtifactSequences(
      readMachineCheckEvidenceHistory({ runRoot, projectRoot }),
      readMachineCheckAttemptAllocations(runRoot),
    );
    const resumed = tracker.nextAttempt(tracker.beginStep('edit', 'resume/edit'), 'custom/check');

    expect(resumed).toEqual({ attempt: 1, artifactSequence: nextArtifact, entrySequence: nextEntry });
  });

  it.each(['current', 'legacy'] as const)('reserves the next artifact after resuming a redacted step from a %s summary with a corrupt allocation', (format) => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const stepName = 'edit token=fixture-resume-secret';
    const saved = writeAttempt({
      projectRoot, runRoot, stepName, status: 'PASS', history: [], artifactSequence: 7, entrySequence: 5,
    });
    const savedResultPath = join(projectRoot, saved.resultPath!);
    const originalResult = readFileSync(savedResultPath, 'utf8');
    const allocationPath = join(dirname(savedResultPath), 'allocation.json');
    const summaryPath = join(projectRoot, saved.summaryPath!);
    if (format === 'legacy') {
      const summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as {
        version: number;
        attempts: Record<string, unknown>[];
      };
      const { artifact_step_id: _stepId, ...legacyAttempt } = summary.attempts[0]!;
      writeFileSync(summaryPath, JSON.stringify({ ...summary, attempts: [legacyAttempt] }));
    } else {
      const allocation = JSON.parse(readFileSync(allocationPath, 'utf8')) as { step: string; artifact_step_id: number[] };
      expect(allocation.step).toBe('edit token=[REDACTED]');
      expect(allocation.artifact_step_id).toHaveLength(4);
      expect(allocation.artifact_step_id).toEqual(saved.artifactStepId);
    }
    writeFileSync(allocationPath, '{');

    const history = readMachineCheckEvidenceHistory({ runRoot, projectRoot });
    expect(history[0]?.stepName).toBe('edit token=[REDACTED]');
    expect(history[0]?.artifactStepId).toEqual(format === 'current' ? saved.artifactStepId : undefined);
    const allocations = readMachineCheckAttemptAllocations(runRoot);
    expect(allocations).toEqual([]);
    const tracker = new MachineCheckAttemptTracker();
    tracker.restoreArtifactSequences(history, allocations);
    const resumed = tracker.nextAttempt(tracker.beginStep(stepName, 'resume/edit'), saved.uses);

    expect(resumed).toEqual({ attempt: 1, artifactSequence: 8, entrySequence: 6 });
    const reservation = reserveMachineCheckAttempt({
      projectRoot, runRoot, stepName, uses: saved.uses,
      artifactSequence: resumed.artifactSequence, entrySequence: resumed.entrySequence,
    });
    expect(dirname(reservation.absoluteInputPath)).toBe(join(dirname(savedResultPath), '..', '008'));
    expect(readFileSync(allocationPath, 'utf8')).toBe('{');
    expect(readFileSync(savedResultPath, 'utf8')).toBe(originalResult);
  });

  it('allocates a new attempt directory when resuming an interrupted partial attempt', async () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const interruptedAttempts = new MachineCheckAttemptTracker();
    const interruptedEntry = interruptedAttempts.beginStep('edit', 'resume/edit');
    const interruptedAttempt = interruptedAttempts.nextAttempt(interruptedEntry, 'custom/check');
    reserveMachineCheckAttempt({
      runRoot,
      projectRoot,
      stepName: interruptedEntry.stepName,
      uses: 'custom/check',
      artifactSequence: interruptedAttempt.artifactSequence,
      entrySequence: interruptedAttempt.entrySequence,
    });
    const partial = writeMachineCheckInput({
      runRoot,
      projectRoot,
      stepName: interruptedEntry.stepName,
      uses: 'custom/check',
      artifactSequence: interruptedAttempt.artifactSequence,
      entrySequence: interruptedAttempt.entrySequence,
      repositoryRoot: projectRoot,
      changedFiles: [],
    });
    const originalInput = readFileSync(join(projectRoot, partial.inputPath), 'utf8');
    const restored = readMachineCheckEvidenceHistory({ runRoot, projectRoot });
    expect(restored).toEqual([]);

    const resumedAttempts = new MachineCheckAttemptTracker();
    resumedAttempts.restoreArtifactSequences(restored, readMachineCheckAttemptAllocations(runRoot));
    const entry = resumedAttempts.beginStep('edit', 'resume/edit');
    const check: ResolvedMachineCheck = {
      uses: 'custom/check',
      enforcement: 'required',
      maxAttempts: 1,
      onExhausted: 'abort',
      definition: {
        name: 'custom/check',
        source: 'project',
        sourcePath: join(projectRoot, '.takt', 'checks', 'custom', 'check.yaml'),
        executor: { type: 'builtin', check: 'redundant_optional_call' },
        applicability: {},
        defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 1, onExhausted: 'abort' },
      },
    };
    const result = await runMachineChecks({
      machineChecks: [check],
      projectRoot,
      runRoot,
      entry,
      getReviewScope: () => ({
        kind: 'collected',
        repositoryRoot: projectRoot,
        paths: [],
        source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
      }),
      attempts: resumedAttempts,
      evidenceHistory: restored,
    });

    expect(result.ok, result.ok ? undefined : result.response.error).toBe(true);
    if (result.ok) {
      expect(result.evidence?.[0]).toMatchObject({
        status: 'PASS', attempt: 1, artifactSequence: 2, entrySequence: 2,
      });
    }
    expect(entry.entrySequence).toBe(2);
    expect(readFileSync(join(projectRoot, partial.inputPath), 'utf8')).toBe(originalInput);
    expect(existsSync(join(projectRoot, partial.inputPath, '..', 'result.json'))).toBe(false);
    expect(readMachineCheckEvidenceHistory({ runRoot, projectRoot }).map((item) => item.artifactSequence)).toEqual([2]);
  });

  it('keeps sanitized step paths distinct for distinct raw step names', () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const first = writeAttempt({ projectRoot, runRoot, stepName: 'a/b', artifactSequence: 1, status: 'FAIL', history: [] });
    const stepDirectories = readdirSync(join(runRoot, 'machine-checks', 'steps'));
    expect(stepDirectories).toHaveLength(1);
    const [collidingSanitizedName] = stepDirectories;
    const second = writeAttempt({ projectRoot, runRoot, stepName: 'a:b', artifactSequence: 1, status: 'PASS', history: [first] });
    const third = writeAttempt({
      projectRoot, runRoot, stepName: collidingSanitizedName!, artifactSequence: 1, status: 'PASS', history: [first, second],
    });

    expect(new Set([first.resultPath, second.resultPath, third.resultPath]).size).toBe(3);
    expect(readMachineCheckEvidenceHistory({ runRoot, projectRoot })).toEqual([first, second, third]);
  });

  it.each(['a', '実装🚀'])('bounds long step names containing %s without losing their identity', (character) => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const stepsRoot = join(runRoot, 'machine-checks', 'steps');
    const prefix = character.repeat(260);
    const first = writeAttempt({ projectRoot, runRoot, stepName: `${prefix}-first`, artifactSequence: 1, status: 'PASS', history: [] });
    const second = writeAttempt({ projectRoot, runRoot, stepName: `${prefix}-second`, artifactSequence: 1, status: 'PASS', history: [first] });

    expect(first.resultPath).not.toBe(second.resultPath);
    const segments = readdirSync(stepsRoot);
    expect(segments).toHaveLength(2);
    for (const segment of segments) expect(Buffer.byteLength(segment)).toBeLessThanOrEqual(255);
    expect(readMachineCheckEvidenceHistory({ runRoot, projectRoot })).toEqual([first, second]);
  });

  it('publishes readable evidence paths without the sensitive step value', async () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const stepName = 'token=top-secret';
    const attempts = new MachineCheckAttemptTracker();
    const check: ResolvedMachineCheck = {
      uses: 'custom/check',
      enforcement: 'required',
      maxAttempts: 1,
      onExhausted: 'abort',
      definition: {
        name: 'custom/check',
        source: 'project',
        sourcePath: join(projectRoot, '.takt', 'checks', 'custom', 'check.yaml'),
        executor: { type: 'builtin', check: 'redundant_optional_call' },
        applicability: {},
        defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 1, onExhausted: 'abort' },
      },
    };

    const entry = attempts.beginStep(stepName, 'machine-check-evidence/edit');
    const result = await runMachineChecks({
      machineChecks: [check],
      projectRoot,
      runRoot,
      entry,
      getReviewScope: () => ({
        kind: 'collected',
        repositoryRoot: projectRoot,
        paths: [],
        source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
      }),
      attempts,
      evidenceHistory: [],
    });

    expect(result.ok, result.ok ? undefined : result.response.error).toBe(true);
    if (result.ok) {
      const saved = result.evidence?.[0];
      expect(saved).toMatchObject({ status: 'PASS', stepName: 'token=[REDACTED]' });
      const view = parseMachineCheckReviewResults(renderMachineCheckReviewResults({
        step: makeStep(stepName, { machineChecks: [check] }),
        entrySequence: entry.entrySequence,
        evidence: result.evidence,
        directiveCheckIds: [],
      })) as {
        current_step: string;
        current_results: Array<{ status: string; attempts: MachineCheckEvidence[]; latest_result: MachineCheckEvidence }>;
        previous_results: MachineCheckEvidence[];
      };
      expect(view.current_results).toEqual([
        expect.objectContaining({ status: 'PASS', attempts: [saved] }),
      ]);
      expect(view.previous_results).toEqual([]);
      const published = view.current_results[0]!.latest_result;
      for (const path of [published.inputPath, published.stdoutPath, published.stderrPath, published.resultPath]) {
        expect(path).not.toContain('top-secret');
        expect(statSync(join(projectRoot, path!)).isFile()).toBe(true);
      }
      expect(JSON.parse(readFileSync(join(projectRoot, published.resultPath!), 'utf8')))
        .toMatchObject({ status: 'PASS', step: 'token=[REDACTED]' });
      expect(view.current_step).toBe('token=[REDACTED]');
      expect(readMachineCheckEvidenceHistory({ runRoot, projectRoot })).toEqual([published]);
      expect(readMachineCheckAttemptAllocations(runRoot)).toEqual([{
        stepName: 'token=[REDACTED]', artifactStepId: published.artifactStepId,
        uses: check.uses, artifactSequence: 1, entrySequence: entry.entrySequence,
      }]);
      const other = writeAttempt({
        projectRoot, runRoot, stepName: 'token=other-secret', artifactSequence: 1, status: 'PASS', history: [published],
      });
      expect(other.resultPath).not.toBe(published.resultPath);
    }
  });

  it('rejects a file-symlinked summary instead of reading through it on resume', (context) => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    mkdirSync(join(runRoot, 'machine-checks'), { recursive: true });
    const target = join(projectRoot, 'outside.json');
    writeFileSync(target, '{}\n');
    try {
      symlinkSync(target, join(runRoot, 'machine-checks', 'summary.json'), 'file');
    } catch (error) {
      if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        context.skip();
        return;
      }
      throw error;
    }

    expect(() => readMachineCheckEvidenceHistory({ runRoot, projectRoot })).toThrow('not a regular file');
  });

  it.each(['omitted', 'broken'] as const)('deduplicates a restored attempt when its result reference is %s', (reference) => {
    const projectRoot = project();
    const runRoot = join(projectRoot, 'run');
    const first = writeAttempt({
      projectRoot, runRoot, stepName: 'edit', artifactSequence: 1, status: 'FAIL', history: [],
    });
    const second = writeAttempt({
      projectRoot, runRoot, stepName: 'edit', attempt: 2, artifactSequence: 2, status: 'PASS', history: [first],
    });
    if (reference === 'omitted') {
      const summaryPath = join(projectRoot, first.summaryPath!);
      const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
      delete summary.attempts[0].result;
      writeFileSync(summaryPath, JSON.stringify(summary));
    } else {
      rmSync(join(projectRoot, first.resultPath!));
    }
    const history = [first];

    restoreMachineCheckEvidenceHistory({ projectRoot, runRoot, isChildWorkflow: true }, history);

    expect(history).toEqual([first, second]);
  });

  it('only recovers a child summary read when the parent recorded a save failure for that summary', () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'parent');
    const otherRunRoot = join(projectRoot, '.takt', 'runs', 'other');
    const summaryPath = join(runRoot, 'machine-checks', 'summary.json');
    mkdirSync(summaryPath, { recursive: true });
    mkdirSync(join(otherRunRoot, 'machine-checks', 'summary.json'), { recursive: true });
    const history: MachineCheckEvidence[] = [];
    history.push(writeAttempt({
      projectRoot, runRoot, stepName: 'edit', artifactSequence: 1, status: 'PASS', enforcement: 'advisory', history,
    }));
    expect(history[0]).toMatchObject({ status: 'ERROR', enforcement: 'advisory' });
    expect(history[0]!.summaryPath).toBeUndefined();

    expect(() => restoreMachineCheckEvidenceHistory({ projectRoot, runRoot, isChildWorkflow: true }, history))
      .not.toThrow();
    expect(() => restoreMachineCheckEvidenceHistory({ projectRoot, runRoot: otherRunRoot, isChildWorkflow: true }, history))
      .toThrow('not a regular file');
    expect(() => restoreMachineCheckEvidenceHistory({ projectRoot, runRoot, isChildWorkflow: false }, []))
      .toThrow('not a regular file');

    rmSync(summaryPath, { recursive: true });
    writeFileSync(summaryPath, '{');
    expect(() => restoreMachineCheckEvidenceHistory({ projectRoot, runRoot, isChildWorkflow: true }, history))
      .toThrow(SyntaxError);
  });

  it('recovers a child summary read after a different filesystem error on the same advisory summary write', () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, 'parent');
    const otherRunRoot = join(projectRoot, 'other');
    const summaryPath = join(runRoot, 'machine-checks', 'summary.json');
    const otherSummaryPath = join(otherRunRoot, 'machine-checks', 'summary.json');
    const history: MachineCheckEvidence[] = [];
    const lstat = vi.mocked(lstatSync);
    const originalLstat = lstat.getMockImplementation()!;
    const saveError = Object.assign(new Error('EACCES: summary save denied'), { code: 'EACCES', path: summaryPath });
    const readError = Object.assign(new Error('EIO: summary read failed'), { code: 'EIO', path: summaryPath });
    const otherReadError = Object.assign(new Error('EIO: other summary read failed'), { code: 'EIO', path: otherSummaryPath });

    try {
      lstat.mockImplementation((path, options) => {
        if (path === summaryPath) throw saveError;
        return originalLstat(path, options);
      });
      const saved = writeAttempt({
        projectRoot, runRoot, stepName: 'edit', artifactSequence: 1, status: 'PASS', enforcement: 'advisory', history,
      });
      history.push(saved);
      expect(saved).toMatchObject({ status: 'ERROR', enforcement: 'advisory' });
      expect(saved.reason).toContain(saveError.message);
      expect(saved.summaryPath).toBeUndefined();

      lstat.mockImplementation((path, options) => {
        if (path === summaryPath) throw readError;
        if (path === otherSummaryPath) throw otherReadError;
        return originalLstat(path, options);
      });
      expect(() => restoreMachineCheckEvidenceHistory({ projectRoot, runRoot, isChildWorkflow: true }, history))
        .not.toThrow();
      expect(history).toEqual([saved]);
      expect(() => restoreMachineCheckEvidenceHistory({ projectRoot, runRoot: otherRunRoot, isChildWorkflow: true }, history))
        .toThrow(otherReadError);
      expect(() => restoreMachineCheckEvidenceHistory({ projectRoot, runRoot, isChildWorkflow: true }, [saved]))
        .toThrow(readError);
      expect(() => restoreMachineCheckEvidenceHistory({ projectRoot, runRoot, isChildWorkflow: false }, history))
        .toThrow(readError);
    } finally {
      lstat.mockReset();
    }

    writeFileSync(summaryPath, '{');
    expect(() => restoreMachineCheckEvidenceHistory({ projectRoot, runRoot, isChildWorkflow: true }, history))
      .toThrow(SyntaxError);
    writeFileSync(summaryPath, '{"version":1,"attempts":{}}');
    expect(() => restoreMachineCheckEvidenceHistory({ projectRoot, runRoot, isChildWorkflow: true }, history))
      .toThrow(/Invalid machine check summary/);
  });

  it.each([false, true])('propagates corrupt required summary JSON when isChildWorkflow is %s', (isChildWorkflow) => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const history: MachineCheckEvidence[] = [];
    history.push(writeAttempt({ projectRoot, runRoot, stepName: 'edit', artifactSequence: 1, status: 'PASS', history }));
    writeFileSync(join(projectRoot, history[0]!.summaryPath!), '{');

    expect(() => restoreMachineCheckEvidenceHistory(
      { projectRoot, runRoot, isChildWorkflow }, isChildWorkflow ? history : [],
    )).toThrow(SyntaxError);
  });

  it.skipIf(process.platform === 'win32')('sets new parent and attempt modes to 0700 under a restrictive umask', () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const reservation = { runRoot, projectRoot, stepName: 'edit', uses: 'custom/check', entrySequence: 1, artifactSequence: 1 };
    const attemptDirectory = dirname(locateUnreservedInputPath(reservation));
    const attemptsRoot = dirname(attemptDirectory);
    mkdirSync(dirname(attemptsRoot), { recursive: true });
    const originalUmask = process.umask(0o777);
    try {
      reserveMachineCheckAttempt(reservation);
    } finally {
      process.umask(originalUmask);
    }

    expect(statSync(attemptsRoot).mode & 0o777).toBe(0o700);
    expect(statSync(attemptDirectory).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(attemptDirectory, 'allocation.json'), 'utf8'))).toMatchObject({
      version: 1,
      entry_sequence: 1,
      artifact_sequence: 1,
    });
  });

  it.skipIf(process.platform === 'win32')('reserves the first attempt before steps exist under umask 0777', () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const machineChecksRoot = join(runRoot, 'machine-checks');
    const stepsRoot = join(machineChecksRoot, 'steps');
    mkdirSync(machineChecksRoot, { recursive: true });
    chmodSync(machineChecksRoot, 0o750);
    expect(existsSync(stepsRoot)).toBe(false);

    const originalUmask = process.umask(0o777);
    try {
      const { absoluteInputPath } = reserveMachineCheckAttempt({
        runRoot,
        projectRoot,
        stepName: 'edit',
        uses: 'custom/check',
        entrySequence: 1,
        artifactSequence: 1,
      });

      expect(JSON.parse(readFileSync(join(dirname(absoluteInputPath), 'allocation.json'), 'utf8'))).toEqual({
        version: 1,
        step: 'edit',
        artifact_step_id: expect.any(Array),
        entry_sequence: 1,
        check_id: 'custom/check',
        artifact_sequence: 1,
      });
      expect(statSync(stepsRoot).mode & 0o777).toBe(0o700);
      expect(statSync(machineChecksRoot).mode & 0o777).toBe(0o750);
    } finally {
      process.umask(originalUmask);
      // Let the test cleanup remove a mode-0000 steps directory after a regression.
      if (existsSync(stepsRoot)) chmodSync(stepsRoot, 0o700);
    }
  });

  it.skipIf(process.platform === 'win32')('preserves existing parent and attempt modes and contents under a restrictive umask when a reservation is relocated', () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const reservation = { runRoot, projectRoot, stepName: 'edit', uses: 'custom/check', entrySequence: 1, artifactSequence: 1 };
    const oldAttemptDirectory = dirname(locateUnreservedInputPath(reservation));
    const attemptsRoot = dirname(oldAttemptDirectory);
    mkdirSync(oldAttemptDirectory, { recursive: true });
    chmodSync(attemptsRoot, 0o755);
    chmodSync(oldAttemptDirectory, 0o750);
    writeFileSync(join(oldAttemptDirectory, 'previous.txt'), 'previous attempt\n');
    writeFileSync(join(oldAttemptDirectory, 'allocation.json'), 'previous allocation\n');
    const originalEntries = readdirSync(oldAttemptDirectory).sort();
    const originalUmask = process.umask(0o777);
    try {
      expect(() => reserveMachineCheckAttempt(reservation)).toThrow(MachineCheckAttemptReservationConflictError);
      reserveMachineCheckAttempt({ ...reservation, artifactSequence: 2 });
    } finally {
      process.umask(originalUmask);
    }

    expect(statSync(attemptsRoot).mode & 0o777).toBe(0o755);
    expect(statSync(oldAttemptDirectory).mode & 0o777).toBe(0o750);
    expect(readdirSync(oldAttemptDirectory).sort()).toEqual(originalEntries);
    expect(readFileSync(join(oldAttemptDirectory, 'previous.txt'), 'utf8')).toBe('previous attempt\n');
    expect(readFileSync(join(oldAttemptDirectory, 'allocation.json'), 'utf8')).toBe('previous allocation\n');
    expect(statSync(join(attemptsRoot, '002')).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(attemptsRoot, '002', 'allocation.json'), 'utf8'))).toMatchObject({
      entry_sequence: 1,
      artifact_sequence: 2,
    });
  });

  it.each(['allocation', 'input', 'input-directory', 'attempt-symlink'] as const)('relocates an attempt after an existing %s reservation collision', async (collision) => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const stepName = 'edit';
    const uses = 'custom/check';
    const oldInputPath = locateUnreservedInputPath({ runRoot, projectRoot, stepName, uses, entrySequence: 1, artifactSequence: 1 });
    const oldAttemptDirectory = dirname(oldInputPath);
    if (collision === 'attempt-symlink') {
      mkdirSync(dirname(oldAttemptDirectory), { recursive: true });
      const oldAttemptTarget = join(projectRoot, 'previous-attempt');
      mkdirSync(oldAttemptTarget);
      symlinkSync(oldAttemptTarget, oldAttemptDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    } else {
      mkdirSync(oldAttemptDirectory, { recursive: true });
    }
    const originalInput = 'previous input\n';
    if (collision === 'input-directory') {
      mkdirSync(oldInputPath);
      writeFileSync(join(oldInputPath, 'previous'), originalInput);
    } else {
      writeFileSync(oldInputPath, originalInput);
    }
    const oldAllocationPath = join(oldAttemptDirectory, 'allocation.json');
    const originalAllocation = collision === 'allocation' ? 'previous allocation\n' : undefined;
    if (originalAllocation !== undefined) writeFileSync(oldAllocationPath, originalAllocation);
    const originalEntries = readdirSync(oldAttemptDirectory).sort();
    const originalMode = process.platform === 'win32' ? undefined : statSync(oldAttemptDirectory).mode & 0o777;
    const check: ResolvedMachineCheck = {
      uses,
      enforcement: 'required',
      maxAttempts: 1,
      onExhausted: 'abort',
      definition: {
        name: uses,
        source: 'project',
        sourcePath: join(projectRoot, '.takt', 'checks', 'custom', 'check.yaml'),
        executor: { type: 'builtin', check: 'redundant_optional_call' },
        applicability: {},
        defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 1, onExhausted: 'abort' },
      },
    };

    const attempts = new MachineCheckAttemptTracker();
    const result = await runMachineChecks({
      machineChecks: [check],
      projectRoot,
      runRoot,
      entry: attempts.beginStep(stepName, 'save-failure/edit'),
      getReviewScope: () => ({
        kind: 'collected',
        repositoryRoot: projectRoot,
        paths: [],
        source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
      }),
      attempts,
      evidenceHistory: [],
    });

    expect(result.ok, result.ok ? undefined : result.response.error).toBe(true);
    if (result.ok) {
      expect(result.evidence?.[0]).toMatchObject({ status: 'PASS', attempt: 1, artifactSequence: 2 });
    }
    expect(readdirSync(oldAttemptDirectory).sort()).toEqual(originalEntries);
    if (originalMode !== undefined) {
      expect(statSync(oldAttemptDirectory).mode & 0o777).toBe(originalMode);
    }
    expect(readFileSync(collision === 'input-directory' ? join(oldInputPath, 'previous') : oldInputPath, 'utf8')).toBe(originalInput);
    if (originalAllocation !== undefined) {
      expect(readFileSync(oldAllocationPath, 'utf8')).toBe(originalAllocation);
    }
    expect(existsSync(join(oldAttemptDirectory, 'result.json'))).toBe(false);
    expect(existsSync(join(oldAttemptDirectory, 'stdout.log'))).toBe(false);
    expect(existsSync(join(oldAttemptDirectory, 'stderr.log'))).toBe(false);
    const history = readMachineCheckEvidenceHistory({ runRoot, projectRoot });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ status: 'PASS', artifactSequence: 2 });
  });

  it.each(['file', 'directory'] as const)('relocates an attempt when input.json appears as a %s after reservation', async (kind) => {
    const projectRoot = project();
    mkdirSync(join(projectRoot, 'src'));
    writeFileSync(join(projectRoot, 'src', 'input.ts'), 'export const value = 1;\n');
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const stepName = 'edit/source';
    const originalInput = 'competing input\n';
    const check: ResolvedMachineCheck = {
      uses: 'custom/check',
      enforcement: 'required',
      maxAttempts: 1,
      onExhausted: 'abort',
      definition: {
        name: 'custom/check',
        source: 'project',
        sourcePath: join(projectRoot, '.takt', 'checks', 'custom', 'check.yaml'),
        executor: { type: 'builtin', check: 'redundant_optional_call' },
        applicability: {},
        defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 1, onExhausted: 'abort' },
      },
    };
    const scope = {
      kind: 'collected',
      repositoryRoot: projectRoot,
      paths: ['src/input.ts'],
      source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
    } as const;
    const getReviewScope = vi.fn(() => scope).mockImplementationOnce(() => {
      const firstAttempt = reservedAttemptDirectory(runRoot, stepName, check.uses, 1);
      const inputPath = join(firstAttempt, 'input.json');
      if (kind === 'directory') mkdirSync(inputPath);
      const competingPath = kind === 'directory' ? join(inputPath, 'original.txt') : inputPath;
      writeFileSync(competingPath, originalInput, { flag: 'wx' });
      return scope;
    });
    const attempts = new MachineCheckAttemptTracker();

    const result = await runMachineChecks({
      machineChecks: [check],
      projectRoot,
      runRoot,
      entry: attempts.beginStep(stepName, 'save-failure/edit'),
      getReviewScope,
      attempts,
      evidenceHistory: [],
    });

    expect(result.ok, result.ok ? undefined : result.response.error).toBe(true);
    const firstAttempt = reservedAttemptDirectory(runRoot, stepName, check.uses, 1);
    const inputPath = join(firstAttempt, 'input.json');
    const competingPath = kind === 'directory' ? join(inputPath, 'original.txt') : inputPath;
    expect(readFileSync(competingPath, 'utf8')).toBe(originalInput);
    if (kind === 'directory') expect(readdirSync(inputPath)).toEqual(['original.txt']);
    expect(readdirSync(firstAttempt).sort()).toEqual(['allocation.json', 'input.json']);
    const history = readMachineCheckEvidenceHistory({ runRoot, projectRoot });
    expect(history).toEqual([
      expect.objectContaining({ status: 'PASS', attempt: 1, entrySequence: 1, artifactSequence: 2 }),
    ]);
    const relocatedInputPath = history[0]!.inputPath!;
    expect(relocatedInputPath).toContain(join('attempts', '002', 'input.json'));
    expect(JSON.parse(readFileSync(join(projectRoot, relocatedInputPath), 'utf8'))).toEqual({
      scope: 'task_diff', repository_root: projectRoot, changed_files: scope.paths,
    });
  });

  it.each(['not_a_git_repository', 'resolution_error'] as const)('relocates an existing attempt without modifying it when scope resolution ends in %s', async (scopeFailure) => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const stepName = 'edit';
    const uses = 'custom/check';
    const oldInputPath = locateUnreservedInputPath({ runRoot, projectRoot, stepName, uses, entrySequence: 1, artifactSequence: 1 });
    const oldAttemptDirectory = dirname(oldInputPath);
    const attemptsRoot = dirname(oldAttemptDirectory);
    mkdirSync(oldAttemptDirectory, { recursive: true });
    const oldMarkerPath = join(oldAttemptDirectory, 'previous.txt');
    writeFileSync(oldMarkerPath, 'previous attempt\n');
    const originalEntries = readdirSync(oldAttemptDirectory).sort();
    const originalMode = process.platform === 'win32' ? undefined : statSync(oldAttemptDirectory).mode & 0o777;
    const check: ResolvedMachineCheck = {
      uses,
      enforcement: 'required',
      maxAttempts: 1,
      onExhausted: 'abort',
      definition: {
        name: uses,
        source: 'project',
        sourcePath: join(projectRoot, '.takt', 'checks', 'custom', 'check.yaml'),
        executor: { type: 'builtin', check: 'redundant_optional_call' },
        applicability: {},
        defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 1, onExhausted: 'abort' },
      },
    };
    const attempts = new MachineCheckAttemptTracker();
    const evidenceHistory: MachineCheckEvidence[] = [];

    const result = await runMachineChecks({
      machineChecks: [check],
      projectRoot,
      runRoot,
      entry: attempts.beginStep(stepName, 'scope-error/edit'),
      getReviewScope: () => {
        if (scopeFailure === 'resolution_error') throw new Error('scope resolution failed');
        return { kind: 'not_a_git_repository' };
      },
      attempts,
      evidenceHistory,
    });

    expect(result.ok).toBe(false);
    expect(evidenceHistory).toHaveLength(1);
    expect(evidenceHistory[0]).toMatchObject({
      status: 'ERROR', attempt: 1, artifactSequence: 2,
    });
    expect(evidenceHistory[0]!.inputPath).toBeUndefined();
    expect(readdirSync(oldAttemptDirectory).sort()).toEqual(originalEntries);
    expect(readFileSync(oldMarkerPath, 'utf8')).toBe('previous attempt\n');
    if (originalMode !== undefined) {
      expect(statSync(oldAttemptDirectory).mode & 0o777).toBe(originalMode);
    }
    expect(readMachineCheckAttemptAllocations(runRoot)).toEqual([
      expect.objectContaining({ entrySequence: 1, artifactSequence: 2 }),
    ]);
    expect(existsSync(join(attemptsRoot, '002', 'result.json'))).toBe(true);
    expect(existsSync(join(attemptsRoot, '002', 'input.json'))).toBe(false);
    expect(readMachineCheckEvidenceHistory({ runRoot, projectRoot })).toEqual([
      expect.objectContaining({ status: 'ERROR', artifactSequence: 2 }),
    ]);
  });

  it('restores a scope ERROR allocation for resume after summary saving fails', async () => {
    const projectRoot = project();
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const summaryDirectory = join(runRoot, 'machine-checks', 'summary.json');
    mkdirSync(summaryDirectory, { recursive: true });
    const check: ResolvedMachineCheck = {
      uses: 'custom/check',
      enforcement: 'required',
      maxAttempts: 1,
      onExhausted: 'abort',
      definition: {
        name: 'custom/check',
        source: 'project',
        sourcePath: join(projectRoot, '.takt', 'checks', 'custom', 'check.yaml'),
        executor: { type: 'builtin', check: 'redundant_optional_call' },
        applicability: {},
        defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 1, onExhausted: 'abort' },
      },
    };
    const initialAttempts = new MachineCheckAttemptTracker();
    const initialHistory: MachineCheckEvidence[] = [];
    const getReviewScope = () => ({ kind: 'not_a_git_repository' } as const);

    const initial = await runMachineChecks({
      machineChecks: [check],
      projectRoot,
      runRoot,
      entry: initialAttempts.beginStep('edit', 'scope-error/edit'),
      getReviewScope,
      attempts: initialAttempts,
      evidenceHistory: initialHistory,
    });

    expect(initial.ok).toBe(false);
    expect(initialHistory).toHaveLength(1);
    expect(initialHistory[0]).toMatchObject({
      status: 'ERROR', attempt: 1, artifactSequence: 1, summaryPath: undefined,
    });
    const initialResultPath = initialHistory[0]!.resultPath;
    expect(initialResultPath).toBeDefined();
    const initialResult = readFileSync(join(projectRoot, initialResultPath!), 'utf8');
    rmSync(summaryDirectory, { recursive: true });
    const restoredHistory = readMachineCheckEvidenceHistory({ runRoot, projectRoot });
    expect(restoredHistory).toEqual([]);
    const resumedAttempts = new MachineCheckAttemptTracker();
    resumedAttempts.restoreArtifactSequences(restoredHistory, readMachineCheckAttemptAllocations(runRoot));

    const resumed = await runMachineChecks({
      machineChecks: [check],
      projectRoot,
      runRoot,
      entry: resumedAttempts.beginStep('edit', 'scope-error/edit'),
      getReviewScope,
      attempts: resumedAttempts,
      evidenceHistory: restoredHistory,
    });

    expect(resumed.ok).toBe(false);
    expect(restoredHistory).toEqual([
      expect.objectContaining({ status: 'ERROR', attempt: 1, artifactSequence: 2, entrySequence: 2 }),
    ]);
    expect(readFileSync(join(projectRoot, initialResultPath!), 'utf8')).toBe(initialResult);
    expect(readMachineCheckAttemptAllocations(runRoot).map((allocation) => allocation.artifactSequence).sort((left, right) => left - right)).toEqual([1, 2]);
    expect(readMachineCheckEvidenceHistory({ runRoot, projectRoot })).toEqual([
      expect.objectContaining({ status: 'ERROR', artifactSequence: 2, entrySequence: 2 }),
    ]);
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

  it('redacts the path from an evidence path resolution error before publishing the failure', async () => {
    const sensitiveValue = 'fixture-save-secret';
    const projectRoot = join(project(), `token=${sensitiveValue}`);
    mkdirSync(projectRoot);

    const { result, evidenceHistory } = await runPassingCheckWithSaveFailure(projectRoot, 'paths', 'required');

    expect(evidenceHistory).toEqual([expect.objectContaining({
      status: 'ERROR',
      reason: expect.stringMatching(/EACCES.*token=\[REDACTED\]/),
    })]);
    expect(result).toMatchObject({
      ok: false,
      response: {
        machineCheckAbort: true,
        machineCheckEvidence: evidenceHistory[0],
        content: expect.stringContaining('EACCES'),
      },
    });
    if (!result.ok) {
      expect(JSON.stringify(result.response.machineCheckEvidence)).not.toContain(sensitiveValue);
      expect(result.response.content).not.toContain(sensitiveValue);
      expect(result.response.error).not.toContain(sensitiveValue);
    }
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
      artifacts: { input: string; stdout: string; stderr: string };
    };
    expect(resultDocument.status).toBe('ERROR');
    const { input, stdout, stderr } = resultDocument.artifacts;
    const resultDir = join(projectRoot, saved.resultPath!, '..');
    expect(resultDocument.artifacts).toEqual({ input: 'input.json', stdout: 'stdout.log', stderr: 'stderr.log' });
    expect(join(resultDir, input)).toBe(join(projectRoot, saved.inputPath!));
    expect(join(resultDir, stdout)).toBe(join(projectRoot, saved.stdoutPath!));
    expect(join(resultDir, stderr)).toBe(join(projectRoot, saved.stderrPath!));
    expect(JSON.parse(readFileSync(join(resultDir, input), 'utf8'))).toMatchObject({ scope: 'task_diff', changed_files: [] });
    expect(readFileSync(join(resultDir, stdout), 'utf8')).toBe('');
    expect(readFileSync(join(resultDir, stderr), 'utf8')).toBe('');
  });

  it('retains an exhausted continued binding for its entry and resets it on a new entry', async () => {
    const projectRoot = project();
    writeFileSync(join(projectRoot, 'input.ts'), `
      if (format) {
        processFile(input, { format: format });
      } else {
        processFile(input);
      }
    `);
    const runRoot = join(projectRoot, '.takt', 'runs', 'run');
    const check = (name: string, maxAttempts: number, onExhausted: 'abort' | 'continue'): ResolvedMachineCheck => ({
      uses: `custom/${name}`,
      enforcement: 'required',
      maxAttempts,
      onExhausted,
      definition: {
        name: `custom/${name}`,
        source: 'project',
        sourcePath: join(projectRoot, '.takt', 'checks', 'custom', `${name}.yaml`),
        executor: { type: 'builtin', check: 'redundant_optional_call' },
        applicability: {},
        defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts, onExhausted },
      },
    });
    const first = check('first', 1, 'continue');
    const second = check('second', 2, 'abort');
    const attempts = new MachineCheckAttemptTracker();
    const evidenceHistory: MachineCheckEvidence[] = [];
    const entry = attempts.beginStep('edit', 'machine-check-evidence/edit');
    const scope = () => ({
      kind: 'collected' as const,
      repositoryRoot: projectRoot,
      paths: ['input.ts'],
      source: { kind: 'working_tree' as const, baseRange: { kind: 'base_branch_head' as const } },
    });

    const initial = await runMachineChecks({
      machineChecks: [first, second], projectRoot, runRoot, entry,
      getReviewScope: scope, attempts, evidenceHistory,
    });
    const retried = await runMachineChecks({
      machineChecks: [first, second], projectRoot, runRoot, entry,
      getReviewScope: scope, attempts, evidenceHistory,
    });

    expect(initial).toMatchObject({ ok: false, response: { beforeReportGateFailed: true } });
    expect(retried).toMatchObject({ ok: false, response: { machineCheckAbort: true } });
    expect(evidenceHistory.map((item) => [item.uses, item.entrySequence, item.attempt])).toEqual([
      ['custom/first', 1, 1],
      ['custom/second', 1, 1],
      ['custom/second', 1, 2],
    ]);
    expect(evidenceHistory[0]).toMatchObject({ status: 'FAIL', continuedAfterExhaustion: true });

    const newEntry = attempts.beginStep('edit', 'machine-check-evidence/edit');
    const reentered = await runMachineChecks({
      machineChecks: [first], projectRoot, runRoot, entry: newEntry,
      getReviewScope: scope, attempts, evidenceHistory,
    });

    expect(reentered.ok).toBe(true);
    expect(evidenceHistory.at(-1)).toMatchObject({
      uses: 'custom/first', entrySequence: 2, attempt: 1, continuedAfterExhaustion: true,
    });
  });
});
