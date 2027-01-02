import { chmodSync, mkdirSync, readdirSync } from 'node:fs';

import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod/v4';
import {
  MACHINE_CHECK_STATUSES,
  type MachineCheckEvidence,
  type MachineCheckExecutor,
  type MachineCheckGuidance,
} from '../../models/machine-check-types.js';
import {
  indexMachineCheckIdsByFullFingerprint,
  isMachineCheckOpaqueId,
  legacyMachineCheckOpaqueId,
  machineCheckArtifactStepHash,
  machineCheckDisplayId,
  machineCheckFingerprint,
  machineCheckIdFingerprint,
  machineCheckOpaqueId,
  type MachineCheckAttemptAllocation,
} from './attempts.js';
import { MachineCheckBranchAncestrySchema, MachineCheckFingerprintSchema, MachineCheckIdFingerprintSchema } from './evidence-schema.js';
import { assertPathSegmentsAreSafe, createLogger } from '../../../shared/utils/index.js';
import { getExecutionSecrets } from '../../../shared/utils/execution-secrets.js';
import { isPathInside } from '../../../shared/utils/pathBoundary.js';
import { artifactBoundary, lstatOrUndefined, UnsafePrivateArtifactPathError } from '../../../shared/utils/private-path-identity.js';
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
const MACHINE_CHECK_STEPS_DIR = 'steps';
const MACHINE_CHECK_ATTEMPTS_DIR = 'attempts';
const MACHINE_CHECK_ALLOCATION_FILENAME = 'allocation.json';
const MACHINE_CHECK_INPUT_FILENAME = 'input.json';
const MACHINE_CHECK_STDOUT_FILENAME = 'stdout.log';
const MACHINE_CHECK_STDERR_FILENAME = 'stderr.log';
const MACHINE_CHECK_RESULT_FILENAME = 'result.json';
const MACHINE_CHECK_SUMMARY_FILENAME = 'summary.json';
// Leave room for the separator and 12-character hash within a 255-byte component.
const MAX_STEP_SLUG_LENGTH = 242;
const log = createLogger('machine-check-evidence');

// Parent and child share the same in-memory history, including failures that could not be persisted.
const advisorySummarySaveFailures = new WeakMap<readonly MachineCheckEvidence[], Set<string>>();

function machineCheckSummaryPath(runRoot: string): string {
  return resolve(runRoot, MACHINE_CHECK_ARTIFACTS_DIR, MACHINE_CHECK_SUMMARY_FILENAME);
}

export function excludeMachineCheckArtifactPaths(
  paths: readonly string[],
  repositoryRoot: string,
  runRoot: string,
): string[] {
  const { targetPath } = artifactBoundary(join(runRoot, MACHINE_CHECK_ARTIFACTS_DIR));
  return paths.filter((path) => !isPathInside(targetPath, resolve(repositoryRoot, path)));
}

interface MachineCheckAttemptPaths {
  readonly displayUses: string;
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

function sanitizeValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return sanitizeSensitiveText(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => sanitizeValue(entry, secrets));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, sanitizeValue(entry, secrets)]));
  }
  return value;
}

function evidenceSecrets(uses: string, displayUses: string): readonly string[] {
  const secrets = getExecutionSecrets();
  return displayUses === uses ? secrets : [...secrets, uses];
}

export function sanitizeMachineCheckEvidence(evidence: MachineCheckEvidence): MachineCheckEvidence {
  return sanitizeEvidence(evidence, 'public');
}

function isRegularArtifactFile(projectRoot: string, path: string): boolean {
  try {
    return lstatOrUndefined(resolve(projectRoot, path))?.isFile() === true;
  } catch {
    // An unverifiable reference must not prevent the rest of the evidence from being restored.
    return false;
  }
}

function publicArtifactReference(
  path: string | undefined,
  expectedFilename: string,
  secrets: readonly string[],
  verificationRoot: string | undefined,
  alias?: string,
): string | undefined {
  if (path === undefined || path.includes('[REDACTED]')) return undefined;
  const segments = path.split(sep);
  if (segments.at(-1) !== expectedFilename) return undefined;
  let variablePath = path;
  if (alias !== undefined) {
    if (segments.at(-4) !== alias || segments.at(-3) !== MACHINE_CHECK_ATTEMPTS_DIR
      || segments.at(-6) !== MACHINE_CHECK_STEPS_DIR || segments.at(-7) !== MACHINE_CHECK_ARTIFACTS_DIR) return undefined;
    // Fixed artifact components and the generated alias carry no source text.
    variablePath = [...segments.slice(0, -7), segments.at(-5)].join(sep);
  } else if (expectedFilename === MACHINE_CHECK_SUMMARY_FILENAME && segments.at(-2) === MACHINE_CHECK_ARTIFACTS_DIR) {
    variablePath = segments.slice(0, -2).join(sep);
  }
  if (sanitizeSensitiveText(variablePath, secrets) !== variablePath) return undefined;
  if (verificationRoot !== undefined && !isRegularArtifactFile(verificationRoot, path)) return undefined;
  return path;
}

export function sanitizeMachineCheckEvidenceDetails(evidence: MachineCheckEvidence): MachineCheckEvidence {
  return sanitizeEvidence(evidence, 'internal');
}

function sanitizeEvidence(
  evidence: MachineCheckEvidence,
  visibility: 'internal' | 'public',
  verificationRoot?: string,
): MachineCheckEvidence {
  const { uses, displayUses: savedDisplayUses, artifactCheckId, inputPath, resultPath, stdoutPath, stderrPath,
    summaryPath, sourceFingerprint, sourceFingerprintUsesTaskDiff, sourceExtensions,
    definitionGuidance, appliedByDefault, ...details } = evidence;
  const displayUses = savedDisplayUses ?? machineCheckDisplayId(uses);
  const alias = isMachineCheckOpaqueId(displayUses) ? displayUses : undefined;
  const secrets = evidenceSecrets(uses, displayUses);
  const references = {
    inputPath: publicArtifactReference(inputPath, MACHINE_CHECK_INPUT_FILENAME, secrets, verificationRoot, alias),
    resultPath: publicArtifactReference(resultPath, MACHINE_CHECK_RESULT_FILENAME, secrets, verificationRoot, alias),
    stdoutPath: publicArtifactReference(stdoutPath, MACHINE_CHECK_STDOUT_FILENAME, secrets, verificationRoot, alias),
    stderrPath: publicArtifactReference(stderrPath, MACHINE_CHECK_STDERR_FILENAME, secrets, verificationRoot, alias),
    summaryPath: publicArtifactReference(summaryPath, MACHINE_CHECK_SUMMARY_FILENAME, secrets, verificationRoot),
  };
  const identity = visibility === 'public' ? { uses: displayUses } : {
    uses,
    ...(artifactCheckId === undefined ? {} : { artifactCheckId }),
    ...(displayUses === uses ? {} : { displayUses }),
  };
  return {
    ...identity,
    ...(sanitizeValue(details, secrets) as typeof details),
    ...(visibility === 'internal' && appliedByDefault !== undefined ? { appliedByDefault } : {}),
    ...(visibility === 'internal' && definitionGuidance !== undefined ? { definitionGuidance } : {}),
    ...(visibility === 'internal' && evidence.status === 'PASS' && sourceFingerprint !== undefined
      ? {
          sourceFingerprint,
          ...(sourceFingerprintUsesTaskDiff === true ? { sourceFingerprintUsesTaskDiff } : {}),
          ...(sourceExtensions === undefined ? {} : { sourceExtensions }),
        }
      : {}),
    ...Object.fromEntries(Object.entries(references).filter(([key, path]) => path !== undefined || Object.hasOwn(evidence, key))),
  };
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
  readonly displayUses?: string;
  readonly artifactSequence: number;
}): MachineCheckAttemptPaths {
  const machineChecksRoot = join(input.runRoot, MACHINE_CHECK_ARTIFACTS_DIR);
  const originalSegments = checkPathSegments(input.uses);
  const displayUses = input.displayUses === undefined
    ? machineCheckDisplayId(input.uses)
    : machineCheckOpaqueId(machineCheckIdFingerprint(input.uses));
  const checkRoot = join(
    machineChecksRoot,
    MACHINE_CHECK_STEPS_DIR,
    artifactSegment(input.stepName),
    ...(displayUses === input.uses ? originalSegments : [displayUses]),
  );
  const attemptDirectory = join(
    checkRoot,
    MACHINE_CHECK_ATTEMPTS_DIR,
    String(input.artifactSequence).padStart(3, '0'),
  );
  assertPathSegmentsAreSafe(input.runRoot, attemptDirectory, (_violation, segmentPath) => (
    segmentPath === resolve(attemptDirectory)
      ? new PrivateArtifactPublicationConflictError('Unsafe machine check evidence directory')
      : new UnsafePrivateArtifactPathError('Unsafe machine check evidence directory')
  ));
  return {
    displayUses,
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
  readonly displayUses?: string;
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
      ...(paths.displayUses === input.uses ? {} : { redacted_check_id: true }),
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
  readonly deletedFiles?: readonly string[];
  readonly implementation?: number;
}): MachineCheckArtifactReferences {
  try {
    const paths = resolveAttemptPaths(input);
    capturePrivateDirectoryReadSnapshot(paths.attemptDirectory);
    const inputPath = input.implementation === undefined
      ? paths.inputPath
      : join(paths.attemptDirectory, `input-${input.implementation}.json`);
    writeNewPrivateFileWithMode(inputPath, `${JSON.stringify({
      scope: 'task_diff',
      repository_root: input.repositoryRoot,
      changed_files: input.changedFiles,
      ...(input.deletedFiles === undefined ? {} : { deleted_files: input.deletedFiles }),
    }, null, 2)}\n`, 0o600);
    return toReferences(input.projectRoot, { ...paths, inputPath });
  } catch (error) {
    throw inputSaveError(error, true);
  }
}

function serializeExecutor(executor: MachineCheckExecutor): Record<string, unknown> {
  if (executor.type === 'builtin') return { type: executor.type, check: executor.check };
  return {
    type: executor.type,
    command: executor.command,
    ...(executor.script === undefined ? {} : { script: executor.script }),
    ...(executor.timeoutMs === undefined ? {} : { timeout_ms: executor.timeoutMs }),
  };
}

interface EvidenceWriteInput {
  readonly runRoot: string;
  readonly projectRoot: string;
  readonly reservedStepName: string;
  readonly evidence: MachineCheckEvidence;
  readonly executor?: MachineCheckExecutor;
  readonly implementations?: readonly {
    readonly languages: readonly string[];
    readonly executor: MachineCheckExecutor;
    readonly status: MachineCheckEvidence['status'];
    readonly input: string;
    readonly reason?: string;
    readonly exitCode?: number | null;
  }[];
  readonly cwd: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly history: readonly MachineCheckEvidence[];
}

function serializeResult(input: EvidenceWriteInput, evidence: MachineCheckEvidence): string {
  const checkId = evidence.displayUses ?? evidence.uses;
  const secrets = evidenceSecrets(evidence.uses, checkId);
  return `${JSON.stringify({
    run_id: sanitizeSensitiveText(basename(input.runRoot), secrets),
    step: evidence.stepName,
    entry_sequence: evidence.entrySequence,
    branch_ancestry: evidence.branchAncestry,
    check_id: checkId,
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
    ...(input.executor === undefined ? {} : { executor: sanitizeValue(serializeExecutor(input.executor), secrets) }),
    ...(input.implementations === undefined ? {} : { implementations: sanitizeValue(
      input.implementations.map((item) => ({
        languages: item.languages,
        executor: serializeExecutor(item.executor),
        status: item.status,
        input: item.input,
        ...(item.reason === undefined ? {} : { error: item.reason }),
        ...(item.exitCode === undefined ? {} : { exit_code: item.exitCode }),
      })), secrets,
    ) }),
    cwd: sanitizeSensitiveText(input.cwd, secrets),
    exit_code: evidence.exitCode ?? null,
    error: evidence.reason === undefined ? null : { message: evidence.reason },
    artifacts: {
      ...(evidence.inputPath === undefined ? {} : { input: MACHINE_CHECK_INPUT_FILENAME }),
      ...(evidence.stdoutPath === undefined ? {} : { stdout: MACHINE_CHECK_STDOUT_FILENAME }),
      ...(evidence.stderrPath === undefined ? {} : { stderr: MACHINE_CHECK_STDERR_FILENAME }),
    },
  }, null, 2)}\n`;
}

function serializeSummary(history: readonly MachineCheckEvidence[], evidence: MachineCheckEvidence): string {
  return `${JSON.stringify({
    version: 1,
    attempts: [...history, evidence].map(toSummaryAttempt),
  }, null, 2)}\n`;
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
    displayUses: input.evidence.displayUses,
    artifactSequence: input.evidence.artifactSequence,
  });
  const references = toReferences(input.projectRoot, paths);
  advisorySummarySaveFailures.get(input.history)?.delete(paths.summaryPath);
  let evidence = sanitizeMachineCheckEvidenceDetails({
    ...input.evidence,
    artifactStepId: machineCheckFingerprint(input.reservedStepName),
    ...(paths.displayUses === input.evidence.uses ? {} : { displayUses: paths.displayUses }),
    ...(input.evidence.inputPath === undefined ? {} : { inputPath: references.inputPath }),
  });
  let resultWritten = false;
  try {
    capturePrivateDirectoryReadSnapshot(paths.attemptDirectory);
    const secrets = evidenceSecrets(evidence.uses, paths.displayUses);
    writeNewPrivateFileWithMode(paths.stdoutPath, sanitizeSensitiveText(input.stdout ?? '', secrets), 0o600);
    evidence = { ...evidence, stdoutPath: references.stdoutPath };
    writeNewPrivateFileWithMode(paths.stderrPath, sanitizeSensitiveText(input.stderr ?? '', secrets), 0o600);
    evidence = { ...evidence, stderrPath: references.stderrPath };
    const resultEvidence = { ...evidence, resultPath: references.resultPath };
    writeNewPrivateFileWithMode(paths.resultPath, serializeResult(input, resultEvidence), 0o600);
    evidence = resultEvidence;
    resultWritten = true;
    const summaryEvidence = { ...evidence, summaryPath: references.summaryPath };
    writePrivateFile(paths.summaryPath, serializeSummary(input.history, summaryEvidence));
    evidence = summaryEvidence;
  } catch (error) {
    evidence = sanitizeMachineCheckEvidenceDetails({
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
  return sanitizeMachineCheckEvidenceDetails(evidence);
}

const MachineCheckAttemptAllocationSchema = z.object({
  version: z.literal(1),
  step: z.string(),
  artifact_step_id: MachineCheckFingerprintSchema.optional(),
  entry_sequence: z.number().int().positive(),
  check_id: z.string(),
  redacted_check_id: z.literal(true).optional(),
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
        log.warn(sanitizeSensitiveText(`Skipping machine check allocation with an invalid schema: ${path}`, getExecutionSecrets()));
        continue;
      }
      allocations.push({
        stepName: parsed.data.step,
        artifactStepId: parsed.data.artifact_step_id ?? machineCheckFingerprint(parsed.data.step),
        uses: parsed.data.check_id,
        ...(parsed.data.redacted_check_id === undefined ? {} : {
          displayUses: machineCheckOpaqueId(machineCheckIdFingerprint(parsed.data.check_id)),
        }),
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
  const stepsRoot = join(runRoot, MACHINE_CHECK_ARTIFACTS_DIR, MACHINE_CHECK_STEPS_DIR);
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
  artifact_check_id: MachineCheckIdFingerprintSchema.optional(),
  applied_by_default: z.literal(true).optional(),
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
  source_fingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  source_fingerprint_uses_task_diff: z.literal(true).optional(),
  source_extensions: z.array(z.string().regex(/^\.[a-z][a-z0-9]*$/)).min(1).optional(),
  definition_guidance_id: MachineCheckFingerprintSchema.optional(),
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

function toSummaryAttempt(evidence: MachineCheckEvidence): MachineCheckSummaryAttempt {
  const attempt = sanitizeMachineCheckEvidenceDetails(evidence);
  const checkId = attempt.displayUses ?? attempt.uses;
  const artifactCheckId = attempt.artifactCheckId
    ?? (attempt.displayUses === undefined ? undefined : machineCheckIdFingerprint(attempt.uses));
  return {
    step: attempt.stepName,
    ...(attempt.artifactStepId === undefined ? {} : { artifact_step_id: [...attempt.artifactStepId] }),
    entry_sequence: attempt.entrySequence,
    ...(attempt.branchAncestry === undefined ? {} : { branch_ancestry: attempt.branchAncestry.map(({ parallel, occurrence, branch }) => ({
      parallel: [...parallel], occurrence, branch: [...branch],
    })) }),
    check_id: checkId,
    ...(artifactCheckId === undefined ? {} : { artifact_check_id: [...artifactCheckId] }),
    ...(attempt.appliedByDefault === undefined ? {} : { applied_by_default: attempt.appliedByDefault }),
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
    ...(attempt.sourceFingerprint === undefined ? {} : { source_fingerprint: attempt.sourceFingerprint }),
    ...(attempt.sourceFingerprintUsesTaskDiff === true ? { source_fingerprint_uses_task_diff: true as const } : {}),
    ...(attempt.sourceExtensions === undefined ? {} : { source_extensions: [...attempt.sourceExtensions] }),
    ...(attempt.definitionGuidance === undefined ? {} : { definition_guidance_id: [...attempt.definitionGuidance.fingerprint] }),
    findings: attempt.findings.map((finding) => ({ ...finding })),
    ...(attempt.exitCode === undefined ? {} : { exit_code: attempt.exitCode }),
    ...(attempt.reason === undefined ? {} : { error: attempt.reason }),
    ...(attempt.resultPath === undefined ? {} : { result: attempt.resultPath }),
    ...(attempt.inputPath === undefined ? {} : { input: attempt.inputPath }),
    ...(attempt.stdoutPath === undefined ? {} : { stdout: attempt.stdoutPath }),
    ...(attempt.stderrPath === undefined ? {} : { stderr: attempt.stderrPath }),
  };
}

function restoreSummaryCheckId(
  attempt: MachineCheckSummaryAttempt,
  allocatedCheckIds: ReadonlyMap<string, string | null> | undefined,
): Pick<MachineCheckEvidence, 'uses' | 'displayUses' | 'artifactCheckId'> {
  if (attempt.artifact_check_id === undefined) return { uses: attempt.check_id };
  const alias = machineCheckOpaqueId(attempt.artifact_check_id);
  const displayUses = attempt.check_id === legacyMachineCheckOpaqueId(attempt.artifact_check_id) ? attempt.check_id : alias;
  const uses = allocatedCheckIds?.get(alias);
  // An ambiguous fingerprint must not be resolved again against a smaller set of IDs.
  if (uses === null) return { uses: displayUses };
  return uses === undefined
    ? { uses: displayUses, artifactCheckId: attempt.artifact_check_id }
    : { uses, displayUses };
}

interface MachineCheckEvidenceHistoryLocation {
  readonly runRoot: string;
  readonly projectRoot: string;
  readonly guidanceByDefinition?: ReadonlyMap<string, MachineCheckGuidance>;
}

export function readMachineCheckEvidenceHistory(input: MachineCheckEvidenceHistoryLocation): MachineCheckEvidence[] {
  return parseMachineCheckEvidenceHistory(readPrivateFileState(machineCheckSummaryPath(input.runRoot)), input);
}

function parseMachineCheckEvidenceHistory(snapshot: PrivateFileReadSnapshot, input: MachineCheckEvidenceHistoryLocation): MachineCheckEvidence[] {
  if (!('content' in snapshot)) return [];
  const summaryPath = snapshot.state.path;
  const parsed = MachineCheckSummarySchema.safeParse(JSON.parse(snapshot.content.toString('utf8')));
  if (!parsed.success) {
    throw new Error(`Invalid machine check summary ${summaryPath}: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  }
  const allocatedCheckIds = parsed.data.attempts.some((attempt) => attempt.artifact_check_id?.length === 8)
    ? indexMachineCheckIdsByFullFingerprint(new Set(readMachineCheckAttemptAllocations(input.runRoot).map(({ uses }) => uses)))
    : undefined;
  return parsed.data.attempts.map((attempt) => sanitizeEvidence({
    ...restoreSummaryCheckId(attempt, allocatedCheckIds),
    stepName: attempt.step,
    ...(attempt.artifact_step_id === undefined ? {} : { artifactStepId: attempt.artifact_step_id }),
    entrySequence: attempt.entry_sequence,
    ...(attempt.branch_ancestry === undefined ? {} : { branchAncestry: attempt.branch_ancestry }),
    ...(attempt.applied_by_default === undefined ? {} : { appliedByDefault: attempt.applied_by_default }),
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
    ...(attempt.source_fingerprint === undefined ? {} : { sourceFingerprint: attempt.source_fingerprint }),
    ...(attempt.source_fingerprint_uses_task_diff === true ? { sourceFingerprintUsesTaskDiff: true as const } : {}),
    ...(attempt.source_extensions === undefined ? {} : { sourceExtensions: attempt.source_extensions }),
    ...(attempt.definition_guidance_id === undefined ? {} : {
      definitionGuidance: {
        fingerprint: attempt.definition_guidance_id,
        content: input.guidanceByDefinition?.get(machineCheckOpaqueId(attempt.definition_guidance_id)),
      },
    }),
    findings: attempt.findings.map((finding) => ({ ...finding })),
    ...(attempt.exit_code === undefined ? {} : { exitCode: attempt.exit_code }),
    ...(attempt.error === undefined ? {} : { reason: attempt.error }),
    ...(attempt.result === undefined ? {} : { resultPath: attempt.result }),
    ...(attempt.input === undefined ? {} : { inputPath: attempt.input }),
    ...(attempt.stdout === undefined ? {} : { stdoutPath: attempt.stdout }),
    ...(attempt.stderr === undefined ? {} : { stderrPath: attempt.stderr }),
    summaryPath: projectRelative(input.projectRoot, summaryPath),
  }, 'internal', input.projectRoot));
}

function machineCheckEvidenceKey(attempt: MachineCheckEvidence): string {
  // The same attempt can be read from more than one summary, even if its artifacts are missing.
  return JSON.stringify([
    attempt.artifactStepId ?? attempt.stepName,
    attempt.displayUses ?? attempt.uses,
    attempt.entrySequence,
    attempt.artifactSequence,
    attempt.startedAt,
  ]);
}

export function restoreMachineCheckEvidenceHistory(input: MachineCheckEvidenceHistoryLocation & {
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
  const saved = parseMachineCheckEvidenceHistory(snapshot, input);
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
