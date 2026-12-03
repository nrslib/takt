import { chmodSync, mkdirSync, readdirSync } from 'node:fs';

import { basename, dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod/v4';
import {
  MACHINE_CHECK_STATUSES,
  type MachineCheckEvidence,
  type MachineCheckExecutor,
} from '../../models/machine-check-types.js';
import {
  machineCheckArtifactStepHash,
  machineCheckFingerprint,
  type MachineCheckAttemptAllocation,
} from './attempts.js';
import { MachineCheckFingerprintSchema, MachineCheckBranchAncestrySchema } from './evidence-schema.js';
import { assertPathSegmentsAreSafe } from '../../../shared/utils/index.js';
import { lstatOrUndefined, UnsafePrivateArtifactPathError } from '../../../shared/utils/private-path-identity.js';
import {
  capturePrivateDirectoryReadSnapshot,
  PrivateArtifactPublicationConflictError,
  readPrivateFileState,
  repairPrivateDirectory,
  writeNewPrivateFileWithMode,
  writePrivateFile,
  type PrivateFileReadSnapshot,
} from '../../../shared/utils/private-file.js';
import { sanitizeSensitiveText } from '../quality-gates/commandGateMessage.js';

const MACHINE_CHECK_ARTIFACTS_DIR = 'machine-checks';
const MACHINE_CHECK_ALLOCATION_FILENAME = 'allocation.json';
const MACHINE_CHECK_INPUT_FILENAME = 'input.json';
const MACHINE_CHECK_STDOUT_FILENAME = 'stdout.log';
const MACHINE_CHECK_STDERR_FILENAME = 'stderr.log';
const MACHINE_CHECK_RESULT_FILENAME = 'result.json';
const MACHINE_CHECK_SUMMARY_FILENAME = 'summary.json';
// Leave room for the separator and 12-character hash within a 255-byte component.
const MAX_STEP_SLUG_LENGTH = 242;

// Parent and child share the same in-memory history, including failures that could not be persisted.
const advisorySummarySaveFailures = new WeakMap<readonly MachineCheckEvidence[], Set<string>>();

function machineCheckSummaryPath(runRoot: string): string {
  return resolve(runRoot, MACHINE_CHECK_ARTIFACTS_DIR, MACHINE_CHECK_SUMMARY_FILENAME);
}

interface MachineCheckAttemptPaths {
  readonly attemptDirectory: string;
  readonly allocationPath: string;
  readonly inputPath: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  readonly resultPath: string;
  readonly summaryPath: string;
}

export interface MachineCheckArtifactReferences {
  readonly inputPath: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  readonly resultPath: string;
  readonly summaryPath: string;
  readonly absoluteInputPath: string;
}

export class MachineCheckAttemptReservationConflictError extends Error {
  constructor(message: string, options: ErrorOptions) {
    super(message, options);
    this.name = 'MachineCheckAttemptReservationConflictError';
  }
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeSensitiveText(value);
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, sanitizeValue(entry)]));
  }
  return value;
}

export function sanitizeMachineCheckEvidence(evidence: MachineCheckEvidence): MachineCheckEvidence {
  return sanitizeValue(evidence) as MachineCheckEvidence;
}

function artifactSegment(stepName: string): string {
  const sanitized = sanitizeSensitiveText(stepName).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
  const nonempty = sanitized.length > 0 ? sanitized : '_';
  return `${nonempty.slice(0, MAX_STEP_SLUG_LENGTH)}-${machineCheckArtifactStepHash(stepName)}`;
}

function checkPathSegments(uses: string): string[] {
  const segments = uses.split('/');
  if (segments.length < 2 || segments.some((segment) => !/^[a-z0-9][a-z0-9-]*$/.test(segment))) {
    throw new Error(`Invalid machine check ID for evidence path: ${uses}`);
  }
  return segments;
}

function projectRelative(projectRoot: string, path: string): string {
  return relative(projectRoot, path);
}

function resolveAttemptPaths(input: {
  readonly runRoot: string;
  readonly projectRoot: string;
  readonly stepName: string;
  readonly uses: string;
  readonly artifactSequence: number;
}): MachineCheckAttemptPaths {
  const machineChecksRoot = join(input.runRoot, MACHINE_CHECK_ARTIFACTS_DIR);
  const checkRoot = join(
    machineChecksRoot,
    'steps',
    artifactSegment(input.stepName),
    ...checkPathSegments(input.uses),
  );
  const attemptDirectory = join(
    checkRoot,
    'attempts',
    String(input.artifactSequence).padStart(3, '0'),
  );
  assertPathSegmentsAreSafe(input.runRoot, attemptDirectory, (_violation, segmentPath) => (
    segmentPath === resolve(attemptDirectory)
      ? new PrivateArtifactPublicationConflictError('Unsafe machine check evidence directory')
      : new UnsafePrivateArtifactPathError('Unsafe machine check evidence directory')
  ));
  return {
    attemptDirectory,
    allocationPath: join(attemptDirectory, MACHINE_CHECK_ALLOCATION_FILENAME),
    inputPath: join(attemptDirectory, MACHINE_CHECK_INPUT_FILENAME),
    stdoutPath: join(attemptDirectory, MACHINE_CHECK_STDOUT_FILENAME),
    stderrPath: join(attemptDirectory, MACHINE_CHECK_STDERR_FILENAME),
    resultPath: join(attemptDirectory, MACHINE_CHECK_RESULT_FILENAME),
    summaryPath: machineCheckSummaryPath(input.runRoot),
  };
}

function toReferences(projectRoot: string, paths: MachineCheckAttemptPaths): MachineCheckArtifactReferences {
  return {
    inputPath: projectRelative(projectRoot, paths.inputPath),
    stdoutPath: projectRelative(projectRoot, paths.stdoutPath),
    stderrPath: projectRelative(projectRoot, paths.stderrPath),
    resultPath: projectRelative(projectRoot, paths.resultPath),
    summaryPath: projectRelative(projectRoot, paths.summaryPath),
    absoluteInputPath: paths.inputPath,
  };
}

interface MachineCheckAttemptReservationInput {
  readonly runRoot: string;
  readonly projectRoot: string;
  readonly stepName: string;
  readonly uses: string;
  readonly artifactSequence: number;
  readonly entrySequence: number;
}

function inputSaveError(error: unknown, attemptDirectoryReserved: boolean): Error {
  const message = saveFailureReason(error);
  if (error instanceof PrivateArtifactPublicationConflictError
    || attemptDirectoryReserved && error instanceof UnsafePrivateArtifactPathError) {
    return new MachineCheckAttemptReservationConflictError(message, { cause: error });
  }
  return new Error(message, { cause: error });
}

function ensureAttemptParentDirectory(path: string): void {
  const absolute = resolve(path);
  const missing: string[] = [];
  for (let current = absolute; current !== dirname(current); current = dirname(current)) {
    if (lstatOrUndefined(current) !== undefined) break;
    missing.push(current);
  }
  for (const directory of missing.reverse()) {
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      capturePrivateDirectoryReadSnapshot(directory);
      continue;
    }
    // A restrictive umask can prevent creation of children until this directory is searchable.
    repairPrivateDirectory(directory);
  }
  capturePrivateDirectoryReadSnapshot(absolute);
}

export function reserveMachineCheckAttempt(input: MachineCheckAttemptReservationInput): MachineCheckArtifactReferences {
  let attemptDirectoryReserved = false;
  try {
    const paths = resolveAttemptPaths(input);
    ensureAttemptParentDirectory(dirname(paths.attemptDirectory));
    const references = toReferences(input.projectRoot, paths);
    try {
      mkdirSync(paths.attemptDirectory, { mode: 0o700 });
      if (process.platform !== 'win32') {
        chmodSync(paths.attemptDirectory, 0o700);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new PrivateArtifactPublicationConflictError(`Machine check attempt directory already exists: ${paths.attemptDirectory}`, { cause: error });
      }
      throw error;
    }
    attemptDirectoryReserved = true;
    writeNewPrivateFileWithMode(paths.allocationPath, `${JSON.stringify({
      version: 1,
      step: sanitizeSensitiveText(input.stepName),
      artifact_step_id: machineCheckFingerprint(input.stepName),
      entry_sequence: input.entrySequence,
      check_id: input.uses,
      artifact_sequence: input.artifactSequence,
    }, null, 2)}\n`, 0o600);
    return references;
  } catch (error) {
    throw inputSaveError(error, attemptDirectoryReserved);
  }
}

export function writeMachineCheckInput(input: MachineCheckAttemptReservationInput & {
  readonly repositoryRoot: string;
  readonly changedFiles: readonly string[];
}): MachineCheckArtifactReferences {
  try {
    const paths = resolveAttemptPaths(input);
    capturePrivateDirectoryReadSnapshot(paths.attemptDirectory);
    writeNewPrivateFileWithMode(paths.inputPath, `${JSON.stringify({
      scope: 'task_diff',
      repository_root: input.repositoryRoot,
      changed_files: input.changedFiles,
    }, null, 2)}\n`, 0o600);
    return toReferences(input.projectRoot, paths);
  } catch (error) {
    throw inputSaveError(error, true);
  }
}

function serializeExecutor(executor: MachineCheckExecutor): Record<string, unknown> {
  if (executor.type === 'builtin') return { type: executor.type, check: executor.check };
  return {
    type: executor.type,
    command: executor.command,
    ...(executor.timeoutMs === undefined ? {} : { timeout_ms: executor.timeoutMs }),
  };
}

interface EvidenceWriteInput {
  readonly runRoot: string;
  readonly projectRoot: string;
  readonly reservedStepName: string;
  readonly evidence: MachineCheckEvidence;
  readonly executor: MachineCheckExecutor;
  readonly cwd: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly history: readonly MachineCheckEvidence[];
}

function serializeResult(input: EvidenceWriteInput, evidence: MachineCheckEvidence): string {
  return `${JSON.stringify(sanitizeValue({
    run_id: basename(input.runRoot),
    step: evidence.stepName,
    entry_sequence: evidence.entrySequence,
    branch_ancestry: evidence.branchAncestry,
    check_id: evidence.uses,
    status: evidence.status,
    enforcement: evidence.enforcement,
    on_exhausted: evidence.onExhausted,
    attempt: evidence.attempt,
    artifact_sequence: evidence.artifactSequence,
    max_attempts: evidence.maxAttempts,
    exhausted: evidence.exhausted,
    continued_after_exhaustion: evidence.continuedAfterExhaustion,
    started_at: evidence.startedAt,
    completed_at: evidence.completedAt,
    findings: evidence.findings,
    executor: serializeExecutor(input.executor),
    cwd: input.cwd,
    exit_code: evidence.exitCode ?? null,
    error: evidence.reason === undefined ? null : { message: evidence.reason },
    artifacts: {
      ...(evidence.inputPath === undefined ? {} : { input: MACHINE_CHECK_INPUT_FILENAME }),
      ...(evidence.stdoutPath === undefined ? {} : { stdout: MACHINE_CHECK_STDOUT_FILENAME }),
      ...(evidence.stderrPath === undefined ? {} : { stderr: MACHINE_CHECK_STDERR_FILENAME }),
    },
  }), null, 2)}\n`;
}

function serializeSummary(history: readonly MachineCheckEvidence[], evidence: MachineCheckEvidence): string {
  return `${JSON.stringify(sanitizeValue({
    version: 1,
    attempts: [...history, evidence].map(toSummaryAttempt),
  }), null, 2)}\n`;
}

function saveFailureReason(error: unknown): string {
  return `Could not save machine check evidence: ${error instanceof Error ? error.message : String(error)}`;
}

export function appendEvidenceSaveFailureReason(reason: string | undefined, error: unknown): string {
  const saveReason = saveFailureReason(error);
  return reason === undefined ? saveReason : `${reason}\n${saveReason}`;
}

export function writeMachineCheckEvidence(input: EvidenceWriteInput): MachineCheckEvidence {
  const paths = resolveAttemptPaths({
    runRoot: input.runRoot,
    projectRoot: input.projectRoot,
    stepName: input.reservedStepName,
    uses: input.evidence.uses,
    artifactSequence: input.evidence.artifactSequence,
  });
  const references = toReferences(input.projectRoot, paths);
  advisorySummarySaveFailures.get(input.history)?.delete(paths.summaryPath);
  let evidence = sanitizeMachineCheckEvidence({
    ...input.evidence,
    artifactStepId: machineCheckFingerprint(input.reservedStepName),
    ...(input.evidence.inputPath === undefined ? {} : { inputPath: references.inputPath }),
  });
  let resultWritten = false;
  try {
    capturePrivateDirectoryReadSnapshot(paths.attemptDirectory);
    writeNewPrivateFileWithMode(paths.stdoutPath, sanitizeSensitiveText(input.stdout ?? ''), 0o600);
    evidence = { ...evidence, stdoutPath: references.stdoutPath };
    writeNewPrivateFileWithMode(paths.stderrPath, sanitizeSensitiveText(input.stderr ?? ''), 0o600);
    evidence = { ...evidence, stderrPath: references.stderrPath };
    const resultEvidence = { ...evidence, resultPath: references.resultPath };
    writeNewPrivateFileWithMode(paths.resultPath, serializeResult(input, resultEvidence), 0o600);
    evidence = resultEvidence;
    resultWritten = true;
    const summaryEvidence = { ...evidence, summaryPath: references.summaryPath };
    writePrivateFile(paths.summaryPath, serializeSummary(input.history, summaryEvidence));
    evidence = summaryEvidence;
  } catch (error) {
    evidence = sanitizeMachineCheckEvidence({
      ...evidence,
      status: 'ERROR',
      exhausted: false,
      continuedAfterExhaustion: false,
      completedAt: new Date().toISOString(),
      reason: appendEvidenceSaveFailureReason(evidence.reason, error),
    });
    try {
      const resultEvidence = { ...evidence, resultPath: references.resultPath };
      if (resultWritten) writePrivateFile(paths.resultPath, serializeResult(input, resultEvidence));
      else writeNewPrivateFileWithMode(paths.resultPath, serializeResult(input, resultEvidence), 0o600);
      evidence = resultEvidence;
    } catch (resultError) {
      evidence = {
        ...evidence,
        resultPath: undefined,
        reason: appendEvidenceSaveFailureReason(evidence.reason, resultError),
      };
    }
    try {
      const summaryEvidence = { ...evidence, summaryPath: references.summaryPath };
      writePrivateFile(paths.summaryPath, serializeSummary(input.history, summaryEvidence));
      evidence = summaryEvidence;
    } catch (summaryError) {
      if (evidence.enforcement === 'advisory') {
        const failures = advisorySummarySaveFailures.get(input.history) ?? new Set<string>();
        failures.add(paths.summaryPath);
        advisorySummarySaveFailures.set(input.history, failures);
      }
      evidence = {
        ...evidence,
        summaryPath: undefined,
        reason: appendEvidenceSaveFailureReason(evidence.reason, summaryError),
      };
    }
  }
  return sanitizeMachineCheckEvidence(evidence);
}

const MachineCheckAttemptAllocationSchema = z.object({
  version: z.literal(1),
  step: z.string(),
  artifact_step_id: MachineCheckFingerprintSchema.optional(),
  entry_sequence: z.number().int().positive(),
  check_id: z.string(),
  artifact_sequence: z.number().int().positive(),
}).strict();

function readMachineCheckAttemptAllocationDirectory(directory: string): MachineCheckAttemptAllocation[] {
  const allocations: MachineCheckAttemptAllocation[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.name === MACHINE_CHECK_ALLOCATION_FILENAME) {
      const snapshot = readPrivateFileState(path);
      if (!('content' in snapshot)) throw new Error(`Machine check allocation disappeared while reading: ${path}`);
      let raw: unknown;
      try {
        raw = JSON.parse(snapshot.content.toString('utf8'));
      } catch {
        continue;
      }
      const parsed = MachineCheckAttemptAllocationSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error(`Invalid machine check allocation ${path}: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
      }
      allocations.push({
        stepName: parsed.data.step,
        artifactStepId: parsed.data.artifact_step_id ?? machineCheckFingerprint(parsed.data.step),
        uses: parsed.data.check_id,
        entrySequence: parsed.data.entry_sequence,
        artifactSequence: parsed.data.artifact_sequence,
      });
    } else if (entry.isDirectory()) {
      allocations.push(...readMachineCheckAttemptAllocationDirectory(path));
    }
  }
  return allocations;
}

export function readMachineCheckAttemptAllocations(runRoot: string): MachineCheckAttemptAllocation[] {
  const stepsRoot = join(runRoot, MACHINE_CHECK_ARTIFACTS_DIR, 'steps');
  const stat = lstatOrUndefined(stepsRoot);
  if (stat === undefined) return [];
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Machine check steps path is not a regular directory: ${stepsRoot}`);
  }
  return readMachineCheckAttemptAllocationDirectory(stepsRoot);
}

const MachineCheckSummaryAttemptSchema = z.object({
  step: z.string(),
  artifact_step_id: MachineCheckFingerprintSchema.optional(),
  entry_sequence: z.number().int().positive(),
  branch_ancestry: MachineCheckBranchAncestrySchema,
  check_id: z.string(),
  status: z.enum(MACHINE_CHECK_STATUSES),
  enforcement: z.enum(['required', 'advisory']),
  on_exhausted: z.enum(['abort', 'continue']),
  attempt: z.number().int().positive(),
  artifact_sequence: z.number().int().positive(),
  max_attempts: z.number().int().positive(),
  exhausted: z.boolean(),
  continued_after_exhaustion: z.boolean(),
  started_at: z.string(),
  completed_at: z.string(),
  findings: z.array(z.object({
    message: z.string(),
    path: z.string().optional(),
    line: z.number().int().positive().optional(),
  }).strict()),
  exit_code: z.number().int().nullable().optional(),
  error: z.string().optional(),
  result: z.string().optional(),
  input: z.string().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
}).strict();

const MachineCheckSummarySchema = z.object({
  version: z.literal(1),
  attempts: z.array(MachineCheckSummaryAttemptSchema),
}).strict();

type MachineCheckSummaryAttempt = z.output<typeof MachineCheckSummaryAttemptSchema>;

function toSummaryAttempt(attempt: MachineCheckEvidence): MachineCheckSummaryAttempt {
  return {
    step: attempt.stepName,
    ...(attempt.artifactStepId === undefined ? {} : { artifact_step_id: [...attempt.artifactStepId] }),
    entry_sequence: attempt.entrySequence,
    ...(attempt.branchAncestry === undefined ? {} : { branch_ancestry: attempt.branchAncestry.map(({ parallel, occurrence, branch }) => ({
      parallel: [...parallel], occurrence, branch: [...branch],
    })) }),
    check_id: attempt.uses,
    status: attempt.status,
    enforcement: attempt.enforcement,
    on_exhausted: attempt.onExhausted,
    attempt: attempt.attempt,
    artifact_sequence: attempt.artifactSequence,
    max_attempts: attempt.maxAttempts,
    exhausted: attempt.exhausted,
    continued_after_exhaustion: attempt.continuedAfterExhaustion,
    started_at: attempt.startedAt,
    completed_at: attempt.completedAt,
    findings: attempt.findings.map((finding) => ({ ...finding })),
    ...(attempt.exitCode === undefined ? {} : { exit_code: attempt.exitCode }),
    ...(attempt.reason === undefined ? {} : { error: attempt.reason }),
    ...(attempt.resultPath === undefined ? {} : { result: attempt.resultPath }),
    ...(attempt.inputPath === undefined ? {} : { input: attempt.inputPath }),
    ...(attempt.stdoutPath === undefined ? {} : { stdout: attempt.stdoutPath }),
    ...(attempt.stderrPath === undefined ? {} : { stderr: attempt.stderrPath }),
  };
}

export function readMachineCheckEvidenceHistory(input: {
  readonly runRoot: string;
  readonly projectRoot: string;
}): MachineCheckEvidence[] {
  return parseMachineCheckEvidenceHistory(readPrivateFileState(machineCheckSummaryPath(input.runRoot)), input.projectRoot);
}

function parseMachineCheckEvidenceHistory(snapshot: PrivateFileReadSnapshot, projectRoot: string): MachineCheckEvidence[] {
  if (!('content' in snapshot)) return [];
  const summaryPath = snapshot.state.path;
  const parsed = MachineCheckSummarySchema.safeParse(JSON.parse(snapshot.content.toString('utf8')));
  if (!parsed.success) {
    throw new Error(`Invalid machine check summary ${summaryPath}: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  }
  return parsed.data.attempts.map((attempt): MachineCheckEvidence => ({
    uses: attempt.check_id,
    stepName: attempt.step,
    ...(attempt.artifact_step_id === undefined ? {} : { artifactStepId: attempt.artifact_step_id }),
    entrySequence: attempt.entry_sequence,
    ...(attempt.branch_ancestry === undefined ? {} : { branchAncestry: attempt.branch_ancestry }),
    enforcement: attempt.enforcement,
    onExhausted: attempt.on_exhausted,
    status: attempt.status,
    attempt: attempt.attempt,
    artifactSequence: attempt.artifact_sequence,
    maxAttempts: attempt.max_attempts,
    exhausted: attempt.exhausted,
    continuedAfterExhaustion: attempt.continued_after_exhaustion,
    startedAt: attempt.started_at,
    completedAt: attempt.completed_at,
    findings: attempt.findings.map((finding) => ({ ...finding })),
    ...(attempt.exit_code === undefined ? {} : { exitCode: attempt.exit_code }),
    ...(attempt.error === undefined ? {} : { reason: attempt.error }),
    ...(attempt.result === undefined ? {} : { resultPath: attempt.result }),
    ...(attempt.input === undefined ? {} : { inputPath: attempt.input }),
    ...(attempt.stdout === undefined ? {} : { stdoutPath: attempt.stdout }),
    ...(attempt.stderr === undefined ? {} : { stderrPath: attempt.stderr }),
    summaryPath: projectRelative(projectRoot, summaryPath),
  }));
}

function machineCheckEvidenceKey(attempt: MachineCheckEvidence): string {
  // The same attempt can be read from more than one summary.
  return JSON.stringify([
    attempt.artifactStepId ?? attempt.stepName,
    attempt.uses,
    attempt.entrySequence,
    attempt.artifactSequence,
    attempt.resultPath,
    attempt.startedAt,
  ]);
}

export function restoreMachineCheckEvidenceHistory(input: {
  readonly runRoot: string;
  readonly projectRoot: string;
  readonly isChildWorkflow: boolean;
}, history: MachineCheckEvidence[]): void {
  const summaryPath = machineCheckSummaryPath(input.runRoot);
  const saveFailures = advisorySummarySaveFailures.get(history);
  let snapshot: PrivateFileReadSnapshot;
  try {
    snapshot = readPrivateFileState(summaryPath);
  } catch (error) {
    if (input.isChildWorkflow && saveFailures?.has(summaryPath)) {
      // The parent already recorded the save failure; the child can continue with that evidence.
      return;
    }
    throw error;
  }
  const saved = parseMachineCheckEvidenceHistory(snapshot, input.projectRoot);
  saveFailures?.delete(summaryPath);
  if (saved.length === 0) return;

  const known = new Set(history.map(machineCheckEvidenceKey));
  for (const attempt of saved) {
    const key = machineCheckEvidenceKey(attempt);
    if (known.has(key)) continue;
    history.push(attempt);
    known.add(key);
  }
}
