import { buildQuintReplayTrace, QUINT_TRACE_FILE, QUINT_TRACE_MAX_BYTES, QUINT_TRACE_SEED } from '../../shared/utils/quint-trace.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { spawnManagedProcess } from '../../shared/utils/spawn.js';
import { getSelfProcessIdentity } from '../../infra/task/process.js';

const require = createRequire(import.meta.url);

const QUINT_TIMEOUT_MS = 60_000;
const QUINT_TEST_MAX_SAMPLES = 100;
const ALLOY_VERSION = '6.2.0';
const ALLOY_JAR_URL = `https://repo1.maven.org/maven2/org/alloytools/org.alloytools.alloy.dist/${ALLOY_VERSION}/org.alloytools.alloy.dist-${ALLOY_VERSION}.jar`;
const ALLOY_JAR_SHA256 = '6037cbeee0e8423c1c468447ed10f5fcf2f2743a2ffc39cb1c81f2905c0fdb9d';
const MAX_PROCESS_OUTPUT = 1024 * 1024;
const ALLOY_COMMAND_OUTPUT_TRUNCATED_MESSAGE = 'Alloy command enumeration output was truncated before all commands could be read.';
const ALLOY_RECEIPT_FILE = 'receipt.json';
const MAX_FAILURE_MESSAGE = 8_000;
const TLC_TIMEOUT_GUIDANCE = 'TLC exhaustively explores the entire state space; --max-steps does not limit TLC. Bound all state variables, especially int variables, to finite ranges.';
const TLC_OUTPUT_TRUNCATED_MESSAGE = 'TLC output was truncated at the capture limit; diagnostics may be missing.';
// Both languages: the verification result has no language setting.
const APALACHE_TIMEOUT_GUIDANCE = [
  'Apalache checks up to 20 steps. To make the model smaller, reduce the choices at each step (`nondet` and `any` branches) and narrow the ranges of integers, sets, and maps.',
  'Apalache は最大20ステップまで検査します。モデルを小さくするため、各ステップの選択肢（`nondet` や `any` の分岐）を減らし、整数・集合・Map の範囲を絞ってください。',
].join('\n');
// Each bounded process refreshes the workspace timestamp, so cleanup measures
// inactivity rather than the total duration of sequential verification stages.
const STALE_VERIFY_RUN_MAX_AGE_MS = 60 * 60 * 1000;
const RETAIN_VERIFY_RUN_MARKER = '.retain';
const ACTIVE_VERIFY_RUN_MARKER = '.active';
// A failed marker removal cannot erase the fact that the last consumer has finished.
const verifyRunDirectoriesPendingRemoval = new Set<string>();

export type FormalSpecVerificationStatus = 'passed' | 'failed' | 'error' | 'skipped';

export interface FormalSpecStageResult {
  readonly status: FormalSpecVerificationStatus;
  readonly message?: string;
  readonly checks?: readonly number[];
}

export interface FormalSpecQuintResult extends FormalSpecStageResult {
  readonly parse?: FormalSpecStageResult;
  readonly typecheck?: FormalSpecStageResult;
  readonly run?: FormalSpecStageResult;
  readonly test?: FormalSpecStageResult;
  readonly verify?: FormalSpecStageResult;
  readonly invariants?: readonly string[];
  readonly temporal?: readonly string[];
}

export interface FormalSpecAlloyResult extends FormalSpecStageResult {
  readonly commands?: readonly AlloyParsedCommand[];
  readonly commandResults?: readonly FormalSpecAlloyCommandResult[];
}

export type FormalSpecAlloyCommandResult = FormalSpecStageResult & AlloyParsedCommand & {
  readonly timedOut?: boolean;
};

export interface FormalSpecVerificationResult {
  readonly quintTrace?: string;
  readonly verdict: 'passed' | 'failed' | 'error';
  readonly verificationStarted: boolean;
  readonly message?: string;
  readonly javaMajorVersion?: number;
  readonly quint: FormalSpecQuintResult;
  readonly quintFeedback?: QuintVerificationFeedback;
  readonly alloy: FormalSpecAlloyResult;
  readonly artifacts?: FormalSpecVerificationArtifacts;
  readonly artifactRetention?: {
    readonly status: 'passed' | 'error';
    readonly message?: string;
  };
}

export interface QuintVerificationFeedback {
  readonly modelIssue?: { readonly stage: 'parse' | 'typecheck' | 'run' | 'test' | 'verify'; readonly message: string;
    readonly counterexample?: string };
  readonly targets?: { readonly invariants: readonly string[]; readonly temporal: readonly string[]; readonly scenarios: readonly string[] };
}

export interface FormalSpecVerificationArtifacts {
  readonly runDirectory: string;
  readonly specifications: {
    readonly quint?: string;
    readonly alloy?: string;
  };
  readonly parseJson?: string;
  readonly alloyOutputs?: readonly string[];
  readonly logs: Readonly<Record<string, { readonly stdout: string; readonly stderr: string }>>;
}

export interface FormalSpecVerificationOptions {
  readonly abortSignal?: AbortSignal;
  readonly modelCheckTimeoutSeconds: number;
  readonly captureQuintTrace?: boolean;
  readonly captureQuintFeedback?: boolean;
}

export interface FormalSpecBlocks {
  readonly quint: readonly string[];
  readonly alloy: readonly string[];
}

export interface QuintVerificationTargets {
  readonly invariants: readonly QuintVerificationTarget[];
  readonly temporal: readonly QuintVerificationTarget[];
  readonly runs: readonly QuintVerificationTarget[];
}

export interface QuintVerificationTarget {
  readonly moduleName: string;
  readonly name: string;
}

export interface AlloyParsedCommand {
  readonly number: number;
  readonly type: string;
  readonly label: string;
}

type ProcessOutcome = 'exit' | 'spawn_error' | 'timeout' | 'signal';
type QuintVerificationBackend = 'typescript' | 'apalache' | 'tlc';

interface ProcessResult {
  readonly outcome: ProcessOutcome;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly artifactWriteError?: string;
  readonly error?: string;
}

interface ProcessLogPaths {
  readonly stdout: string;
  readonly stderr: string;
}

interface AlloyExecutionSettings {
  readonly concurrency: number;
  readonly heap: string;
  readonly stack: string;
}

function resolveAlloyExecutionSettings(): AlloyExecutionSettings {
  const concurrencyName = 'TAKT_ALLOY_CONCURRENCY';
  const concurrencyValue = process.env[concurrencyName] ?? '2';
  const concurrency = Number(concurrencyValue);
  if (!/^[1-9]\d*$/u.test(concurrencyValue) || !Number.isSafeInteger(concurrency)) {
    throw new Error(`${concurrencyName} must be a positive safe integer.`);
  }
  const memorySetting = (name: string, defaultValue: string): string => {
    const value = process.env[name] ?? defaultValue;
    if (!/^[1-9]\d*[kmg]$/u.test(value)) {
      throw new Error(`${name} must be a positive integer followed by k, m, or g.`);
    }
    return value;
  };
  return {
    concurrency,
    heap: memorySetting('TAKT_ALLOY_HEAP', '4g'),
    stack: memorySetting('TAKT_ALLOY_STACK', '64m'),
  };
}

interface FenceState {
  readonly character: '`' | '~';
  readonly length: number;
  readonly target?: 'quint' | 'alloy';
  readonly content: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseFenceLine(line: string): { character: '`' | '~'; length: number; info: string } | undefined {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/u.exec(line);
  if (!match) {
    return undefined;
  }

  const marker = match[2];
  if (!marker) {
    return undefined;
  }
  const character = marker[0];
  if (character !== '`' && character !== '~') {
    return undefined;
  }
  return {
    character,
    length: marker.length,
    info: (match[3] ?? '').trim(),
  };
}

/** Extract only closed Quint and Alloy fences from one provider response. */
export function extractFormalSpecBlocks(response: string): FormalSpecBlocks {
  const blocks: { quint: string[]; alloy: string[] } = { quint: [], alloy: [] };
  let fence: FenceState | undefined;

  for (const line of response.split(/\r\n?|\n/u)) {
    const parsedFence = parseFenceLine(line);

    if (fence) {
      const closesFence = parsedFence !== undefined
        && parsedFence.character === fence.character
        && parsedFence.length >= fence.length
        && parsedFence.info === '';
      if (closesFence) {
        if (fence.target) {
          blocks[fence.target].push(fence.content.join('\n').trim());
        }
        fence = undefined;
      } else if (fence.target) {
        fence.content.push(line);
      }
      continue;
    }

    if (!parsedFence) {
      continue;
    }

    const normalizedInfo = parsedFence.info.toLowerCase();
    const target = normalizedInfo === 'quint' || normalizedInfo === 'alloy'
      ? normalizedInfo
      : undefined;
    fence = {
      character: parsedFence.character,
      length: parsedFence.length,
      ...(target ? { target } : {}),
      content: [],
    };
  }

  if (fence?.target) {
    throw new Error(`Unclosed ${fence.target} code fence`);
  }

  return blocks;
}

/** Parse the Java version strings emitted by common JDK distributions. */
export function detectJavaMajorVersion(output: string): number | undefined {
  const versionMatch = /\bversion\s+["']?(\d+)(?:\.(\d+))?/iu.exec(output);
  const directMatch = /\b(?:openjdk|java)\s+["']?(\d+)(?:\.(\d+))?/iu.exec(output);
  const match = versionMatch ?? directMatch;
  if (!match) {
    return undefined;
  }

  const first = Number.parseInt(match[1] ?? '', 10);
  if (!Number.isInteger(first)) {
    return undefined;
  }
  if (first === 1) {
    const legacyMinor = Number.parseInt(match[2] ?? '', 10);
    return Number.isInteger(legacyMinor) ? legacyMinor : undefined;
  }
  return first;
}

/** Select conventionally named Quint properties and every run declaration. */
export function selectQuintVerificationTargets(parseResult: unknown): QuintVerificationTargets {
  const invariants: QuintVerificationTarget[] = [];
  const temporal: QuintVerificationTarget[] = [];
  const runs: QuintVerificationTarget[] = [];
  if (!isRecord(parseResult) || !Array.isArray(parseResult.modules)) {
    return { invariants, temporal, runs };
  }

  for (const module of parseResult.modules) {
    if (!isRecord(module) || typeof module.name !== 'string' || !Array.isArray(module.declarations)) {
      continue;
    }
    for (const declaration of module.declarations) {
      if (!isRecord(declaration) || declaration.kind !== 'def' || typeof declaration.name !== 'string') {
        continue;
      }
      if (declaration.qualifier === 'val' && declaration.name.startsWith('inv')) {
        invariants.push({ moduleName: module.name, name: declaration.name });
      }
      if (declaration.qualifier === 'temporal' && declaration.name.startsWith('prop')) {
        temporal.push({ moduleName: module.name, name: declaration.name });
      }
      if (declaration.qualifier === 'run') {
        runs.push({ moduleName: module.name, name: declaration.name });
      }
    }
  }

  return { invariants, temporal, runs };
}

const QUINT_MAIN_REQUIRED_MESSAGE = 'Quint verification requires a module with action init and action step.';

function formatQuintTarget(target: QuintVerificationTarget): string {
  return `${target.moduleName}::${target.name}`;
}

function quintTargetsOutsideMainModule(
  targets: QuintVerificationTargets,
  mainModule: string,
): QuintVerificationTarget[] {
  return [...targets.invariants, ...targets.temporal, ...targets.runs]
    .filter((target) => target.moduleName !== mainModule);
}

function quintTargetScopeError(
  targets: QuintVerificationTargets,
  mainModule: string,
): string | undefined {
  const outOfScopeTargets = quintTargetsOutsideMainModule(targets, mainModule);
  if (outOfScopeTargets.length === 0) {
    return undefined;
  }
  return `Quint verification targets must be declared in the main module ${mainModule}: ${outOfScopeTargets.map(formatQuintTarget).join(', ')}.`;
}

function selectQuintMainModule(parseResult: unknown): string | undefined {
  if (!isRecord(parseResult) || !Array.isArray(parseResult.modules)) {
    return undefined;
  }

  for (const module of parseResult.modules) {
    if (!isRecord(module) || typeof module.name !== 'string' || !Array.isArray(module.declarations)) {
      continue;
    }

    const actionNames = new Set(
      module.declarations
        .filter((declaration): declaration is Record<string, unknown> => (
          isRecord(declaration)
          && declaration.kind === 'def'
          && declaration.qualifier === 'action'
          && typeof declaration.name === 'string'
        ))
        .map((declaration) => declaration.name),
    );
    if (actionNames.has('init') && actionNames.has('step')) {
      return module.name;
    }
  }

  return undefined;
}

/** Return all parsed Alloy checks, including repeated command numbers. */
export function selectAlloyCheckTargets(commands: readonly AlloyParsedCommand[]): readonly number[] {
  return commands
    .filter((command) => command.type === 'check')
    .map((command) => command.number);
}

function toProcessText(value: string | Buffer | null): string {
  return value === null ? '' : String(value);
}

function appendProcessOutput(current: string, chunk: string): { output: string; truncated: boolean } {
  const remaining = MAX_PROCESS_OUTPUT - current.length;
  return {
    output: remaining > 0 ? current + chunk.slice(0, remaining) : current,
    truncated: chunk.length > Math.max(remaining, 0),
  };
}

const TLC_ERROR_LINE_PATTERN = /^\s*Error:/u;
const TLC_FAILURE_LINE_PATTERN = /^\s*\[failure\]/u;

function extractTlcDiagnostics(output: string): string | undefined {
  const ansiEscapePattern = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'gu');
  const lines = output
    .replace(ansiEscapePattern, '')
    .split(/\r\n?|\n/u);
  const startIndex = lines.findIndex((line) => TLC_ERROR_LINE_PATTERN.test(line));
  if (startIndex < 0) {
    return undefined;
  }

  const failureIndex = lines.findIndex((line, index) => (
    index >= startIndex && TLC_FAILURE_LINE_PATTERN.test(line)
  ));
  const endIndex = failureIndex >= 0 ? failureIndex + 1 : lines.length;
  return lines
    .slice(startIndex, endIndex)
    .join('\n')
    .trim();
}

async function runProcess(
  command: string,
  args: readonly string[],
  cwd: string,
  timeout: number,
  abortSignal?: AbortSignal,
  logPaths?: ProcessLogPaths,
): Promise<ProcessResult> {
  abortSignal?.throwIfAborted();
  const now = new Date();
  utimesSync(cwd, now, now);
  const processAbortController = new AbortController();
  let timedOut = false;
  let stdout = '';
  let stderr = '';
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let stdoutLogFd: number | undefined;
  let stderrLogFd: number | undefined;
  let artifactWriteError: string | undefined;
  const closeLogFile = (fileDescriptor: number | undefined): undefined => {
    if (fileDescriptor === undefined) {
      return undefined;
    }
    try {
      closeSync(fileDescriptor);
    } catch (error) {
      artifactWriteError ??= error instanceof Error ? error.message : String(error);
    }
    return undefined;
  };
  const closeLogFiles = (): void => {
    stdoutLogFd = closeLogFile(stdoutLogFd);
    stderrLogFd = closeLogFile(stderrLogFd);
  };
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    processAbortController.abort(new Error(`Process timed out after ${timeout} ms`));
  }, timeout);
  const onAbort = (): void => {
    processAbortController.abort(abortSignal?.reason);
  };
  abortSignal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (logPaths) {
      try {
        stdoutLogFd = openSync(logPaths.stdout, 'w', 0o600);
        stderrLogFd = openSync(logPaths.stderr, 'w', 0o600);
      } catch (error) {
        artifactWriteError ??= error instanceof Error ? error.message : String(error);
        throw error;
      }
    }
    // A partially spawned process is killed with its tree through the abort
    // contract of spawnManagedProcess.
    const managedProcess = spawnManagedProcess(
      command,
      args,
      {
        cwd,
        env: {
          ...process.env,
          TMPDIR: cwd,
          TMP: cwd,
          TEMP: cwd,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
      processAbortController.signal,
    );
    managedProcess.child.stdout?.setEncoding('utf8');
    managedProcess.child.stdout?.on('data', (chunk: string | Buffer) => {
      const text = toProcessText(chunk);
      const appended = appendProcessOutput(stdout, text);
      stdout = appended.output;
      stdoutTruncated ||= appended.truncated;
      if (stdoutLogFd !== undefined) {
        try {
          writeLogChunk(stdoutLogFd, text);
        } catch (error) {
          artifactWriteError ??= error instanceof Error ? error.message : String(error);
        }
      }
    });
    managedProcess.child.stderr?.setEncoding('utf8');
    managedProcess.child.stderr?.on('data', (chunk: string | Buffer) => {
      const text = toProcessText(chunk);
      const appended = appendProcessOutput(stderr, text);
      stderr = appended.output;
      stderrTruncated ||= appended.truncated;
      if (stderrLogFd !== undefined) {
        try {
          writeLogChunk(stderrLogFd, text);
        } catch (error) {
          artifactWriteError ??= error instanceof Error ? error.message : String(error);
        }
      }
    });

    const exit = await managedProcess.wait();
    abortSignal?.throwIfAborted();
    if (timedOut) {
      closeLogFiles();
      return {
        outcome: 'timeout',
        status: null,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        ...(artifactWriteError === undefined ? {} : { artifactWriteError }),
        error: `Process timed out after ${timeout} ms`,
      };
    }
    closeLogFiles();
    return {
      outcome: exit.signal === null ? 'exit' : 'signal',
      status: exit.code,
      stdout,
      stderr,
      stdoutTruncated,
      stderrTruncated,
      ...(artifactWriteError === undefined ? {} : { artifactWriteError }),
    };
  } catch (error) {
    abortSignal?.throwIfAborted();
    if (timedOut) {
      closeLogFiles();
      return {
        outcome: 'timeout',
        status: null,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        ...(artifactWriteError === undefined ? {} : { artifactWriteError }),
        error: `Process timed out after ${timeout} ms`,
      };
    }
    closeLogFiles();
    return {
      outcome: 'spawn_error',
      status: null,
      stdout,
      stderr,
      stdoutTruncated,
      stderrTruncated,
      ...(artifactWriteError === undefined ? {} : { artifactWriteError }),
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    closeLogFiles();
    clearTimeout(timeoutHandle);
    abortSignal?.removeEventListener('abort', onAbort);
  }
}

function writeLogChunk(fileDescriptor: number, text: string): void {
  const chunk = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < chunk.length) {
    offset += writeSync(fileDescriptor, chunk, offset, chunk.length - offset);
  }
}

function rawProcessOutput(result: ProcessResult): string {
  return [result.stderr.trim(), result.stdout.trim()]
    .filter((detail) => detail.length > 0)
    .join('\n');
}

function truncateFailureMessage(message: string): string {
  return message.length > MAX_FAILURE_MESSAGE
    ? `${message.slice(0, MAX_FAILURE_MESSAGE)}\n[output truncated]`
    : message;
}

function formatProcessFailureMessage(
  result: ProcessResult,
  output: string,
  additionalMessage?: string,
): string {
  const details = [additionalMessage, result.error, result.artifactWriteError, output]
    .filter((detail): detail is string => detail !== undefined && detail.length > 0)
    .join('\n');
  const exitStatus = result.status === null ? 'unknown' : String(result.status);
  const defaultMessage = result.outcome === 'signal'
    ? 'Process was terminated by a signal.'
    : result.outcome === 'timeout'
      ? 'Process timed out.'
      : `Process exited with status ${exitStatus}`;
  return truncateFailureMessage(details || defaultMessage);
}

// Quint's `--out` JSON reports 0-based line/col; render 1-based for file:line:col.
function formatQuintParseErrorLocation(loc: unknown): string | undefined {
  if (!isRecord(loc) || typeof loc.source !== 'string') {
    return undefined;
  }
  const start = loc.start;
  if (!isRecord(start) || typeof start.line !== 'number' || typeof start.col !== 'number') {
    return loc.source;
  }
  return `${loc.source}:${start.line + 1}:${start.col + 1}`;
}

function formatQuintParseError(entry: unknown): string | undefined {
  if (!isRecord(entry) || typeof entry.explanation !== 'string') {
    return undefined;
  }
  const locs = Array.isArray(entry.locs) ? entry.locs : [];
  const location = formatQuintParseErrorLocation(locs[0]);
  return location === undefined ? entry.explanation : `${entry.explanation} (${location})`;
}

function readQuintReport(path: string): Record<string, unknown> | undefined {
  try {
    if (statSync(path).size > MAX_PROCESS_OUTPUT) return undefined;
    const report: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isRecord(report) ? report : undefined;
  } catch {
    return undefined;
  }
}

function quintErrorsMessage(report: Record<string, unknown> | undefined): string | undefined {
  if (!Array.isArray(report?.errors)) return undefined;
  const messages = report.errors
    .map(formatQuintParseError)
    .filter((message): message is string => message !== undefined);
  return messages.length > 0 ? truncateFailureMessage(messages.join('\n')) : undefined;
}

function quintReportedModelIssue(
  stage: NonNullable<QuintVerificationFeedback['modelIssue']>['stage'],
  process: ProcessResult,
  report: Record<string, unknown> | undefined,
): QuintVerificationFeedback['modelIssue'] {
  if (process.outcome !== 'exit' || process.status !== 1 || process.artifactWriteError !== undefined) return undefined;
  const errors = quintErrorsMessage(report);
  const modelIssue = stage === 'parse' || stage === 'typecheck' ? errors !== undefined
    : stage === 'run' ? report?.status === 'violation' || report?.stage === 'running' && errors !== undefined
      : stage === 'test' ? Array.isArray(report?.failed) && report.failed.length > 0
        : report?.status === 'violation';
  if (!modelIssue) return undefined;
  const counterexample = Array.isArray(report?.trace) && report.trace.length > 0
    ? truncateFailureMessage(JSON.stringify(report.trace))
    : stage === 'verify' && report?.status === 'violation' ? truncateFailureMessage(rawProcessOutput(process)) : undefined;
  const message = errors ?? (report?.status === 'violation' ? 'Quint reported a property violation.' : processFailureMessage(process));
  return { stage, message, ...(counterexample ? { counterexample } : {}) };
}

function tlcReportedModelIssue(process: ProcessResult): QuintVerificationFeedback['modelIssue'] {
  if (process.outcome !== 'exit' || process.status !== 1 || process.artifactWriteError !== undefined) return undefined;
  const stdout = stripVTControlCharacters(process.stdout);
  const stderr = stripVTControlCharacters(process.stderr);
  const diagnostics = extractTlcDiagnostics(stdout);
  // Quint emits this stderr line only for violations. A large trace can push the stdout summary past the capture limit.
  if (/^error: found a counterexample\s*$/mu.test(stderr)
    && (process.stdoutTruncated || /^\s*\[violation\] Found an issue\b/mu.test(stdout))) {
    const counterexample = diagnostics ?? (process.stdoutTruncated ? undefined : stdout.trim());
    return {
      stage: 'verify',
      message: 'TLC reported a property violation.',
      ...(counterexample ? { counterexample: truncateFailureMessage(counterexample) } : {}),
    };
  }
  if (diagnostics !== undefined
    && /^error: TLC error \(see output above\)\s*$/mu.test(stderr)
    && /^:[ \t]+TLC encountered a non-enumerable quantifier bound[ \t]*$/mu.test(diagnostics)) {
    return { stage: 'verify', message: truncateFailureMessage(diagnostics) };
  }
  if (/^\s*(?:Error \[QNT409\]:|error: \[QNT409\])/mu.test(stderr)) {
    return { stage: 'verify', message: truncateFailureMessage(stderr.trim()) };
  }
  return undefined;
}

function processFailureMessage(result: ProcessResult): string {
  return formatProcessFailureMessage(result, rawProcessOutput(result));
}

function tlcFailureMessage(result: ProcessResult): string {
  // Preserve unrecognized failures instead of replacing their details with a generic summary.
  const output = extractTlcDiagnostics(result.stdout) ?? rawProcessOutput(result);
  const notices: string[] = [];
  if (result.outcome === 'timeout') {
    notices.push(TLC_TIMEOUT_GUIDANCE);
  }
  if (result.stdoutTruncated || result.stderrTruncated) {
    notices.push(TLC_OUTPUT_TRUNCATED_MESSAGE);
  }
  return formatProcessFailureMessage(result, output, notices.join('\n'));
}

function apalacheFailureMessage(result: ProcessResult): string {
  // The guidance precedes the process output so that truncation cannot remove it.
  return formatProcessFailureMessage(
    result,
    rawProcessOutput(result),
    result.outcome === 'timeout' ? APALACHE_TIMEOUT_GUIDANCE : undefined,
  );
}

function verificationFailureMessage(result: ProcessResult, backend: QuintVerificationBackend): string {
  switch (backend) {
    case 'tlc':
      return tlcFailureMessage(result);
    case 'apalache':
      return apalacheFailureMessage(result);
    case 'typescript':
      return processFailureMessage(result);
  }
}

function passedStage(): FormalSpecStageResult {
  return { status: 'passed' };
}

function skippedStage(message: string): FormalSpecStageResult {
  return { status: 'skipped', message };
}

function errorStage(message: string): FormalSpecStageResult {
  return { status: 'error', message };
}

function isSuccessfulProcess(result: ProcessResult): boolean {
  return result.outcome === 'exit' && result.status === 0 && result.artifactWriteError === undefined;
}

function specificationProcessStage(result: ProcessResult): FormalSpecStageResult {
  return isSuccessfulProcess(result)
    ? passedStage()
    : errorStage(processFailureMessage(result));
}

function verificationProcessStage(
  result: ProcessResult,
  backend: QuintVerificationBackend,
): FormalSpecStageResult {
  if (isSuccessfulProcess(result)) {
    return passedStage();
  }
  const message = verificationFailureMessage(result, backend);
  return result.outcome === 'exit' && result.status !== null
    ? { status: 'failed', message }
    : errorStage(message);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function quintTestStage(
  result: ProcessResult,
  outputPath: string,
  runNames: readonly string[],
): FormalSpecStageResult {
  const processStage = verificationProcessStage(result, 'typescript');
  if (result.outcome !== 'exit' || result.status === null || result.artifactWriteError !== undefined) {
    return processStage;
  }

  let output: unknown;
  try {
    output = JSON.parse(readFileSync(outputPath, 'utf8')) as unknown;
  } catch (error) {
    return isSuccessfulProcess(result)
      ? errorStage(`Quint test output could not be read: ${error instanceof Error ? error.message : String(error)}`)
      : processStage;
  }
  if (!isRecord(output)
    || !isStringArray(output.passed)
    || !isStringArray(output.failed)
    || !isStringArray(output.ignored)) {
    return isSuccessfulProcess(result)
      ? errorStage('Quint test output must contain passed, failed, and ignored arrays of declaration names.')
      : processStage;
  }

  const passed = new Set(output.passed);
  const failed = new Set(output.failed);
  const unsuccessful = runNames.filter((name) => failed.has(name) || !passed.has(name));
  return unsuccessful.length === 0
    ? passedStage()
    : { status: 'failed', message: truncateFailureMessage(`Quint run declarations did not pass: ${unsuccessful.join(', ')}.`) };
}

function selectPrimaryStage(stages: readonly FormalSpecStageResult[]): FormalSpecStageResult {
  return stages.find((stage) => stage.status === 'error')
    ?? stages.find((stage) => stage.status === 'failed')
    ?? stages.find((stage) => stage.status === 'passed')
    ?? stages.find((stage) => stage.status === 'skipped')
    ?? skippedStage('No verification stage was executed.');
}

function aggregateStageResult(
  stages: readonly FormalSpecStageResult[],
  emptyMessage: string,
): FormalSpecStageResult {
  return stages.length > 0 ? selectPrimaryStage(stages) : skippedStage(emptyMessage);
}

function hasActiveVerifyMarker(directory: string): boolean {
  try {
    statSync(join(directory, ACTIVE_VERIFY_RUN_MARKER));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    // An inaccessible marker cannot establish that artifacts are safe to remove.
    return true;
  }
}

/** Remove abandoned verify run workspaces older than the stale threshold. */
function cleanupAbandonedVerifyRuns(cwd: string): void {
  for (const directory of verifyRunDirectoriesPendingRemoval) {
    try {
      statSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        verifyRunDirectoriesPendingRemoval.delete(directory);
      }
    }
  }
  const runsDirectory = join(cwd, '.takt', 'runs');
  let entries;
  try {
    entries = readdirSync(runsDirectory, { withFileTypes: true });
  } catch {
    return;
  }
  const staleBefore = Date.now() - STALE_VERIFY_RUN_MAX_AGE_MS;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('verify-')) continue;
    const directory = join(runsDirectory, entry.name);
    try {
      if (existsSync(join(directory, RETAIN_VERIFY_RUN_MARKER))) continue;
      if (!verifyRunDirectoriesPendingRemoval.has(resolve(directory)) && hasActiveVerifyMarker(directory)) continue;
      if (statSync(directory).mtimeMs < staleBefore) {
        removeVerifyRunDirectory(directory);
      }
    } catch {
      // A workspace removed concurrently is not an error.
    }
  }
}

function removeVerifyRunDirectory(directory: string): void {
  const normalizedDirectory = resolve(directory);
  verifyRunDirectoriesPendingRemoval.add(normalizedDirectory);
  try {
    rmSync(join(directory, ACTIVE_VERIFY_RUN_MARKER), { force: true });
  } catch {
    // Ownership release must not prevent the remaining best-effort cleanup.
  }
  try {
    rmSync(directory, { recursive: true, force: true });
    verifyRunDirectoriesPendingRemoval.delete(normalizedDirectory);
  } catch {
    // Cleanup is best effort and must not replace the verification result.
  }
}

function createRunDirectory(cwd: string): string {
  const runsDirectory = join(cwd, '.takt', 'runs');
  mkdirSync(runsDirectory, { recursive: true });
  return mkdtempSync(join(runsDirectory, 'verify-'));
}

function createFormalSpecVerificationArtifacts(
  runDirectory: string,
  quintSpecificationPath: string | undefined,
  alloySpecificationPath: string | undefined,
  parseJsonPath: string | undefined,
  logs: Readonly<Record<string, ProcessLogPaths>>,
  alloyOutputs: readonly string[],
): FormalSpecVerificationArtifacts {
  return {
    runDirectory,
    specifications: {
      ...(quintSpecificationPath ? { quint: quintSpecificationPath } : {}),
      ...(alloySpecificationPath ? { alloy: alloySpecificationPath } : {}),
    },
    ...(parseJsonPath ? { parseJson: parseJsonPath } : {}),
    ...(alloyOutputs.length > 0 ? { alloyOutputs: [...alloyOutputs] } : {}),
    logs: Object.fromEntries(Object.entries(logs).map(([stage, paths]) => [stage, { ...paths }])),
  };
}

/** Remove successful verification artifacts after interpretation has finished. */
export function cleanupFormalSpecVerificationArtifacts(result: FormalSpecVerificationResult): void {
  if (result.verdict === 'passed' && result.artifacts) {
    removeVerifyRunDirectory(result.artifacts.runDirectory);
  }
}

function writeSpecification(directory: string, name: string, content: string): string {
  const path = join(directory, 'specs', name);
  writeFileSync(path, content, { encoding: 'utf8', mode: 0o600 });
  return path;
}

function resolveQuintCli(): string {
  return require.resolve('@informalsystems/quint/dist/src/cli.js') as string;
}

function skippedQuintResult(message: string): FormalSpecQuintResult {
  return { status: 'skipped', message };
}

function skippedAlloyResult(message: string): FormalSpecAlloyResult {
  return { status: 'skipped', message };
}

function resultForNoBlocks(message: string): FormalSpecVerificationResult {
  return {
    verdict: 'error',
    verificationStarted: false,
    message,
    quint: skippedQuintResult(message),
    alloy: skippedAlloyResult(message),
  };
}

function resultForUnexpectedError(
  error: unknown,
  verificationStarted: boolean,
): FormalSpecVerificationResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    verdict: 'error',
    verificationStarted,
    message,
    quint: errorStage(message),
    alloy: skippedAlloyResult('Verification stopped before Alloy could run.'),
  };
}

function parseAlloyCommands(output: string): AlloyParsedCommand[] {
  const commands: AlloyParsedCommand[] = [];
  for (const line of output.split(/\r\n?|\n/u)) {
    const match = /^\s*(\d+)\s*\.\s+(Check|Run)\s+(.+?)\s*$/iu.exec(line);
    if (!match) {
      if (line.trim() !== '') {
        throw new Error('Unrecognized Alloy command enumeration output.');
      }
      continue;
    }
    const number = Number.parseInt(match[1] ?? '', 10);
    const type = (match[2] ?? '').toLowerCase();
    const label = (match[3] ?? '').replace(/\s+(?:for|expect)\s+.+$/iu, '').trim();
    if (number !== commands.length || !label) {
      throw new Error('Incomplete Alloy command enumeration output.');
    }
    commands.push({ number, type, label });
  }
  return commands;
}

interface AlloyExpectationMismatch {
  readonly expects: number;
  readonly satisfied: boolean;
}

function alloyExpectationMismatch(
  result: ProcessResult,
  command: AlloyParsedCommand,
): AlloyExpectationMismatch | undefined {
  if (result.outcome !== 'exit' || result.status !== 1 || result.artifactWriteError !== undefined
    || result.stdout.trim() !== '' || result.stdoutTruncated || result.stderrTruncated) {
    return undefined;
  }
  const match = /^Error\r?\n {2}0\. '(Run|Check) (.+) expect ([01])' was (not )?satisfied against expectation\r?\n?$/u.exec(result.stderr);
  if (!match || match[1]?.toLowerCase() !== command.type) {
    return undefined;
  }
  const label = match[2]?.replace(/\s+for\s+.+$/iu, '').trim();
  if (label !== command.label) {
    return undefined;
  }
  return { expects: Number(match[3]), satisfied: match[4] === undefined };
}

function alloyCommandStage(
  result: ProcessResult,
  command: AlloyParsedCommand,
  outputDirectory: string,
  artifacts: string[],
): FormalSpecStageResult {
  try {
    for (const entry of readdirSync(outputDirectory, { withFileTypes: true })) {
      if (entry.isFile()) {
        const path = join(outputDirectory, entry.name);
        chmodSync(path, 0o600);
        artifacts.push(path);
      }
    }
    const expectationMismatch = alloyExpectationMismatch(result, command);
    if (!isSuccessfulProcess(result) && expectationMismatch === undefined) {
      return errorStage(processFailureMessage(result));
    }
    if (result.stdoutTruncated || result.stderrTruncated) {
      return errorStage('Alloy execution output was truncated; the command result is incomplete.');
    }
    const receiptPath = join(outputDirectory, ALLOY_RECEIPT_FILE);
    if (statSync(receiptPath).size > MAX_PROCESS_OUTPUT) {
      return errorStage('Alloy receipt exceeds the capture limit; the command result is incomplete.');
    }
    const receipt: unknown = JSON.parse(readFileSync(receiptPath, 'utf8'));
    if (!isRecord(receipt) || !isRecord(receipt.commands)) {
      return errorStage('Alloy receipt contains no command results.');
    }
    const entries = Object.values(receipt.commands);
    const entry = entries[0];
    if (entries.length !== 1 || !isRecord(entry)
      || entry.name !== command.label || entry.type !== command.type
      || Object.keys(receipt.commands)[0] !== command.label
      || typeof entry.source !== 'string' || entry.source.trim().length === 0) {
      return errorStage('Alloy receipt does not match the selected command.');
    }
    const hasSolution = Object.hasOwn(entry, 'solution');
    if (hasSolution && (!Array.isArray(entry.solution) || entry.solution.length !== 1
      || !isRecord(entry.solution[0]) || !Array.isArray(entry.solution[0].instances)
      || entry.solution[0].instances.length === 0
      || !entry.solution[0].instances.every((instance: unknown) => isRecord(instance)))) {
      return errorStage('Alloy receipt contains an incomplete solution.');
    }
    if (hasSolution && !isUsableFile(join(outputDirectory, `${command.label}-solution-0.txt`))) {
      return errorStage('Alloy instance or counterexample artifact is missing or empty.');
    }
    // Alloy's receipt serializer omits expects when its numeric value is zero.
    const receiptExpects = entry.expects === undefined ? 0 : entry.expects;
    if (expectationMismatch !== undefined && (receiptExpects !== expectationMismatch.expects
      || hasSolution !== expectationMismatch.satisfied
      || Number(hasSolution) === expectationMismatch.expects)) {
      return errorStage(processFailureMessage(result));
    }
    const passed = command.type === 'run' ? hasSolution : !hasSolution;
    const message = command.type === 'run'
      ? hasSolution ? 'An instance was found within the specified scope.' : 'No instance exists within the specified scope (UNSAT).'
      : hasSolution ? 'A counterexample was found within the specified scope.' : 'No counterexample was found within the specified scope.';
    return {
      status: passed ? 'passed' : 'failed',
      message: expectationMismatch === undefined
        ? message
        : `${message} The Alloy expect annotation disagreed; TAKT uses run/check semantics.`,
    };
  } catch (error) {
    return errorStage(`Alloy command result could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function isUsableFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile() && statSync(path).size > 0;
  } catch {
    return false;
  }
}

function assertTrustedAlloyJar(bytes: Buffer, source: string): void {
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== ALLOY_JAR_SHA256) {
    throw new Error(`Alloy jar SHA-256 mismatch for ${source}`);
  }
}

async function ensureAlloyJar(
  cwd: string,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<string> {
  const configuredPath = process.env.TAKT_ALLOY_JAR;
  if (configuredPath) {
    const resolvedConfiguredPath = resolve(cwd, configuredPath);
    if (!isUsableFile(resolvedConfiguredPath)) {
      throw new Error(`Configured Alloy jar is not a readable file: ${resolvedConfiguredPath}`);
    }
    return resolvedConfiguredPath;
  }

  const cacheDirectory = join(cwd, '.takt', 'cache', 'alloy', ALLOY_VERSION);
  const cachedPath = join(cacheDirectory, 'alloy.jar');
  if (isUsableFile(cachedPath)) {
    assertTrustedAlloyJar(readFileSync(cachedPath), cachedPath);
    return cachedPath;
  }

  mkdirSync(cacheDirectory, { recursive: true, mode: 0o700 });
  const temporaryPath = join(cacheDirectory, `.alloy-${randomUUID()}.tmp`);
  try {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = abortSignal === undefined
      ? timeoutSignal
      : AbortSignal.any([abortSignal, timeoutSignal]);
    const response = await fetch(ALLOY_JAR_URL, { signal });
    if (!response.ok) {
      throw new Error(`Alloy jar download failed with HTTP status ${response.status}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length < 2 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      throw new Error('Alloy jar download did not return a valid archive');
    }
    assertTrustedAlloyJar(bytes, ALLOY_JAR_URL);
    writeFileSync(temporaryPath, bytes, { mode: 0o600 });
    renameSync(temporaryPath, cachedPath);
    return cachedPath;
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

async function javaVersion(
  cwd: string,
  abortSignal?: AbortSignal,
  logPaths?: ProcessLogPaths,
): Promise<number | undefined> {
  const result = await runProcess('java', ['-version'], cwd, 10_000, abortSignal, logPaths);
  if (result.artifactWriteError !== undefined) {
    throw new Error(result.artifactWriteError);
  }
  if (!isSuccessfulProcess(result)) {
    return undefined;
  }
  return detectJavaMajorVersion(`${result.stdout}\n${result.stderr}`);
}

async function runQuintCommand(
  quintCli: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  abortSignal?: AbortSignal,
  logPaths?: ProcessLogPaths,
): Promise<ProcessResult> {
  return runProcess(
    process.execPath,
    [quintCli, ...args],
    cwd,
    timeoutMs,
    abortSignal,
    logPaths,
  );
}

async function runAlloyCommand(
  jarPath: string,
  settings: AlloyExecutionSettings,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  abortSignal?: AbortSignal,
  logPaths?: ProcessLogPaths,
): Promise<ProcessResult> {
  return runProcess(
    'java',
    [`-Xmx${settings.heap}`, `-Xss${settings.stack}`, '-jar', jarPath, ...args],
    cwd,
    timeoutMs,
    abortSignal,
    logPaths,
  );
}

async function runAlloyCommands(
  commands: readonly AlloyParsedCommand[],
  jarPath: string,
  settings: AlloyExecutionSettings,
  specificationPath: string,
  runDirectory: string,
  timeoutMs: number,
  processLogs: Record<string, ProcessLogPaths>,
  alloyOutputs: string[],
  abortSignal: AbortSignal | undefined,
): Promise<FormalSpecAlloyCommandResult[]> {
  let nextCommandIndex = 0;
  const results: FormalSpecAlloyCommandResult[] = [];
  const worker = async (): Promise<void> => {
    while (!abortSignal?.aborted) {
      const index = nextCommandIndex++;
      const command = commands[index];
      if (command === undefined) return;
      let stage: FormalSpecStageResult;
      let timedOut = false;
      try {
        const stageName = `alloy-${command.type}-${command.number}`;
        const outputDirectory = join(runDirectory, stageName);
        mkdirSync(outputDirectory, { mode: 0o700 });
        const process = await runAlloyCommand(
          jarPath,
          settings,
          ['exec', '--quiet', '--type', 'text', '--output', outputDirectory, '--command', String(command.number), specificationPath],
          runDirectory,
          timeoutMs,
          abortSignal,
          createProcessLogPaths(join(runDirectory, 'logs'), stageName, processLogs),
        );
        timedOut = process.outcome === 'timeout';
        stage = alloyCommandStage(process, command, outputDirectory, alloyOutputs);
      } catch (error) {
        if (abortSignal?.aborted) return;
        stage = errorStage(error instanceof Error ? error.message : String(error));
      }
      results[index] = {
        ...command,
        ...stage,
        timedOut,
        ...(stage.message ? { message: `${command.type} ${command.number} (${command.label}): ${stage.message}` } : {}),
      };
    }
  };
  // Workers own their running processes until every wait settles, including abort.
  await Promise.all(Array.from({ length: Math.min(settings.concurrency, commands.length) }, worker));
  abortSignal?.throwIfAborted();
  return results;
}

function retainVerifyRunDirectory(directory: string): NonNullable<FormalSpecVerificationResult['artifactRetention']> {
  const diagnostics: string[] = [];
  try {
    writeFileSync(join(directory, RETAIN_VERIFY_RUN_MARKER), '', { mode: 0o600 });
  } catch (error) {
    diagnostics.push(`Failed to write verification retention marker: ${error instanceof Error ? error.message : String(error)}`);
    // The sweeper only needs marker existence; reuse ownership without another write.
    try {
      renameSync(join(directory, ACTIVE_VERIFY_RUN_MARKER), join(directory, RETAIN_VERIFY_RUN_MARKER));
    } catch (renameError) {
      diagnostics.push(`Failed to move verification ownership marker: ${renameError instanceof Error ? renameError.message : String(renameError)}`);
      return { status: 'error', message: diagnostics.join('\n') };
    }
  }
  try {
    rmSync(join(directory, ACTIVE_VERIFY_RUN_MARKER), { force: true });
  } catch (error) {
    diagnostics.push(`Failed to release verification workspace ownership: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { status: 'passed', ...(diagnostics.length === 0 ? {} : { message: diagnostics.join('\n') }) };
}

function createProcessLogPaths(
  logsDirectory: string,
  stage: string,
  logs: Record<string, ProcessLogPaths>,
): ProcessLogPaths {
  const paths = {
    stdout: join(logsDirectory, `${stage}.stdout.log`),
    stderr: join(logsDirectory, `${stage}.stderr.log`),
  };
  logs[stage] = paths;
  return paths;
}

interface QuintStageSet {
  readonly parse?: FormalSpecStageResult;
  readonly typecheck?: FormalSpecStageResult;
  readonly run?: FormalSpecStageResult;
  readonly test?: FormalSpecStageResult;
  readonly verify?: FormalSpecStageResult;
}

function quintResultFromStages(
  stageSet: QuintStageSet,
  targets: QuintVerificationTargets,
): FormalSpecQuintResult {
  const stages = [stageSet.parse, stageSet.typecheck, stageSet.run, stageSet.test, stageSet.verify]
    .filter((stage): stage is FormalSpecStageResult => stage !== undefined);
  const primary = aggregateStageResult(stages, 'No Quint verification stage was executed.');
  return {
    status: primary.status,
    ...(primary.message ? { message: primary.message } : {}),
    ...(stageSet.parse ? { parse: stageSet.parse } : {}),
    ...(stageSet.typecheck ? { typecheck: stageSet.typecheck } : {}),
    ...(stageSet.run ? { run: stageSet.run } : {}),
    ...(stageSet.test ? { test: stageSet.test } : {}),
    ...(stageSet.verify ? { verify: stageSet.verify } : {}),
    invariants: targets.invariants.map(({ name }) => name),
    temporal: targets.temporal.map(({ name }) => name),
  };
}

/**
 * Extract and deterministically verify one newly generated provider response.
 * The conversation layer supplies only the response and resolved verifier options.
 */
export async function runFormalSpecVerification(
  response: string | FormalSpecBlocks,
  cwd: string,
  options: FormalSpecVerificationOptions,
): Promise<FormalSpecVerificationResult> {
  const { abortSignal, modelCheckTimeoutSeconds, captureQuintTrace, captureQuintFeedback } = options;
  abortSignal?.throwIfAborted();
  cleanupAbandonedVerifyRuns(cwd);
  let blocks: FormalSpecBlocks;
  try {
    blocks = typeof response === 'string' ? extractFormalSpecBlocks(response) : response;
  } catch (error) {
    return resultForUnexpectedError(error, false);
  }

  if (blocks.quint.length === 0 && blocks.alloy.length === 0) {
    return resultForNoBlocks('No formal specification blocks found.');
  }

  const modelCheckTimeoutMs = modelCheckTimeoutSeconds * 1000;

  let runDirectory: string | undefined;
  let quintSpecificationPath: string | undefined;
  let alloySpecificationPath: string | undefined;
  let parseJsonPath: string | undefined;
  let verificationStarted = false;
  let result: FormalSpecVerificationResult;
  const processLogs: Record<string, ProcessLogPaths> = {};
  const alloyOutputs: string[] = [];
  try {
    verificationStarted = true;
    runDirectory = createRunDirectory(cwd);
    writeFileSync(join(runDirectory, ACTIVE_VERIFY_RUN_MARKER), JSON.stringify({
      pid: process.pid,
      identity: getSelfProcessIdentity(),
    }), { mode: 0o600 });
    const specsDirectory = join(runDirectory, 'specs');
    const logsDirectory = join(runDirectory, 'logs');
    mkdirSync(specsDirectory, { mode: 0o700 });
    mkdirSync(logsDirectory, { mode: 0o700 });
    const trailingNewline = typeof response === 'string' ? '\n' : '';
    quintSpecificationPath = blocks.quint.length > 0
      ? writeSpecification(runDirectory, 'spec.qnt', blocks.quint.join('\n\n') + trailingNewline)
      : undefined;
    alloySpecificationPath = blocks.alloy.length > 0
      ? writeSpecification(runDirectory, 'spec.als', blocks.alloy.join('\n\n') + trailingNewline)
      : undefined;

    let alloySettings: AlloyExecutionSettings | undefined;
    let alloySettingsError: string | undefined;
    if (alloySpecificationPath !== undefined) {
      try {
        alloySettings = resolveAlloyExecutionSettings();
      } catch (error) {
        alloySettingsError = error instanceof Error ? error.message : String(error);
      }
    }
    const stages: FormalSpecStageResult[] = [];
    let quint: FormalSpecQuintResult;
    let quintTrace: string | undefined;
    let targets: QuintVerificationTargets = { invariants: [], temporal: [], runs: [] };
    let mainModule: string | undefined;
    let targetScopeError: string | undefined;
    let quintStageSet: QuintStageSet = {};
    let modelIssue: QuintVerificationFeedback['modelIssue'];
    let feedbackTargets: QuintVerificationFeedback['targets'];
    if (!quintSpecificationPath) {
      quint = skippedQuintResult('No Quint specification block was present.');
      stages.push(quint);
    } else {
      const quintCli = resolveQuintCli();
      parseJsonPath = join(specsDirectory, 'parse.json');
      writeFileSync(parseJsonPath, '', { encoding: 'utf8', mode: 0o600 });
      const parseProcess = await runQuintCommand(
        quintCli,
        ['parse', quintSpecificationPath, '--out', parseJsonPath],
        runDirectory,
        QUINT_TIMEOUT_MS,
        abortSignal,
        createProcessLogPaths(logsDirectory, 'quint-parse', processLogs),
      );
      let parse = specificationProcessStage(parseProcess);
      if (existsSync(parseJsonPath)) {
        chmodSync(parseJsonPath, 0o600);
      }
      let parseResult: unknown;
      // Failed parses can still report declarations; unavailable JSON must not replace the original failure.
      try {
        parseResult = JSON.parse(readFileSync(parseJsonPath, 'utf8')) as unknown;
      } catch (error) {
        if (parse.status === 'passed') {
          const message = `Quint parse output could not be read: ${error instanceof Error ? error.message : String(error)}`;
          parse = errorStage(message);
        }
      }
      if (parse.status === 'error') {
        const report = isRecord(parseResult) ? parseResult : undefined;
        const detailedMessage = quintErrorsMessage(report);
        if (detailedMessage !== undefined) parse = errorStage(detailedMessage);
        if (captureQuintFeedback) modelIssue = quintReportedModelIssue('parse', parseProcess, report);
      }
      const parsedTargets = selectQuintVerificationTargets(parseResult);
      targets = parse.status === 'passed'
        ? parsedTargets
        : { invariants: [], temporal: [], runs: parsedTargets.runs };
      mainModule = selectQuintMainModule(parseResult);
      targetScopeError = mainModule === undefined
        ? undefined
        : quintTargetScopeError(targets, mainModule);

      let typecheck: FormalSpecStageResult = skippedStage('Quint typechecking was skipped because parsing did not pass.');
      let run: FormalSpecStageResult = skippedStage('Quint simulation was skipped because typechecking did not pass.');
      if (parse.status === 'passed') {
        const report = captureQuintFeedback ? join(specsDirectory, 'typecheck.json') : undefined;
        const typecheckProcess = await runQuintCommand(
          quintCli,
          ['typecheck', quintSpecificationPath, ...(report === undefined ? [] : ['--out', report])],
          runDirectory,
          QUINT_TIMEOUT_MS,
          abortSignal,
          createProcessLogPaths(logsDirectory, 'quint-typecheck', processLogs),
        );
        typecheck = specificationProcessStage(typecheckProcess);
        if (report !== undefined) {
          modelIssue = quintReportedModelIssue('typecheck', typecheckProcess, readQuintReport(report));
          if (modelIssue !== undefined) typecheck = errorStage(modelIssue.message);
        }
      }
      if (typecheck.status === 'passed') {
        if (mainModule === undefined) {
          run = errorStage(QUINT_MAIN_REQUIRED_MESSAGE);
          if (captureQuintFeedback) modelIssue = { stage: 'run', message: QUINT_MAIN_REQUIRED_MESSAGE };
        } else if (targetScopeError) {
          run = errorStage(targetScopeError);
          if (captureQuintFeedback) modelIssue = { stage: 'run', message: targetScopeError };
        } else {
          const invariantNames = targets.invariants.map(({ name }) => name);
          const tracePath = captureQuintTrace ? join(specsDirectory, QUINT_TRACE_FILE) : undefined;
          const report = captureQuintFeedback ? join(specsDirectory, 'run.json') : undefined;
          const runArgs = [
            'run',
            quintSpecificationPath,
            '--main',
            mainModule,
            '--backend',
            'typescript',
            '--max-samples',
            '1',
            '--max-steps',
            '20',
            '--verbosity',
            '2',
            ...(report === undefined ? [] : ['--out', report]),
            ...(tracePath === undefined ? [] : ['--seed', QUINT_TRACE_SEED, '--n-traces', '1', '--mbt', '--out-itf', tracePath]),
            ...(invariantNames.length > 0 ? ['--invariants', ...invariantNames] : []),
          ];
          const runProcess = await runQuintCommand(
            quintCli, runArgs, runDirectory, QUINT_TIMEOUT_MS, abortSignal,
            createProcessLogPaths(logsDirectory, 'quint-run', processLogs),
          );
          run = verificationProcessStage(runProcess, 'typescript');
          if (report !== undefined && run.status !== 'passed') {
            modelIssue = quintReportedModelIssue('run', runProcess, readQuintReport(report));
            if (modelIssue !== undefined) run = { ...run, message: modelIssue.message };
          }
          if (tracePath !== undefined && run.status === 'passed') {
            try {
              if (runProcess.stderr.trim() !== '' || /^\s*(?:warning:|\[warn(?:ing)?\])/im.test(runProcess.stdout) || runProcess.stdoutTruncated || runProcess.stderrTruncated) {
                throw new Error('Quint reported a warning or incomplete output while producing an ITF trace.');
              }
              if (statSync(tracePath).size > QUINT_TRACE_MAX_BYTES) throw new Error('Quint trace exceeds the size limit.');
              quintTrace = buildQuintReplayTrace(readFileSync(tracePath, 'utf8'), readFileSync(quintSpecificationPath));
            } catch (error) {
              run = errorStage(`Cannot prepare Quint ITF trace: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
      }
      const runNames = targets.runs
        .filter((target) => target.moduleName === mainModule)
        .map(({ name }) => name);
      if (captureQuintFeedback && parse.status === 'passed') {
        feedbackTargets = { invariants: targets.invariants.map(({ name }) => name),
          temporal: targets.temporal.map(({ name }) => name), scenarios: targets.runs.map(({ name }) => name) };
      }
      let test: FormalSpecStageResult | undefined;
      if (runNames.length > 0) {
        test = skippedStage('Quint scenario testing was skipped because an earlier Quint stage did not pass.');
        if (run.status === 'passed' && mainModule !== undefined) {
          const testOutputPath = join(specsDirectory, 'test.json');
          writeFileSync(testOutputPath, '', { encoding: 'utf8', mode: 0o600 });
          const match = `^(${runNames.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`;
          const testProcess = await runQuintCommand(
            quintCli,
            [
              'test', quintSpecificationPath, '--main', mainModule, '--backend', 'typescript',
              '--max-samples', String(QUINT_TEST_MAX_SAMPLES), '--match', match, '--out', testOutputPath,
            ],
            runDirectory,
            QUINT_TIMEOUT_MS,
            abortSignal,
            createProcessLogPaths(logsDirectory, 'quint-test', processLogs),
          );
          if (existsSync(testOutputPath)) {
            chmodSync(testOutputPath, 0o600);
          }
          test = quintTestStage(testProcess, testOutputPath, runNames);
          if (captureQuintFeedback && test.status !== 'passed') {
            modelIssue = quintReportedModelIssue('test', testProcess, readQuintReport(testOutputPath));
          }
        }
      }
      quintStageSet = { parse, typecheck, run, ...(test === undefined ? {} : { test }) };
      quint = quintResultFromStages(quintStageSet, targets);
    }

    const canRunQuintVerify = quintSpecificationPath !== undefined
      && mainModule !== undefined
      && quint.parse?.status === 'passed'
      && quint.typecheck?.status === 'passed'
      && quint.run?.status === 'passed'
      && (quint.test === undefined || quint.test.status === 'passed');
    const javaDetectionRan = alloySpecificationPath !== undefined || canRunQuintVerify;
    const detectedJavaMajorVersion = javaDetectionRan
      ? await javaVersion(
        runDirectory,
        abortSignal,
        createProcessLogPaths(logsDirectory, 'java-version', processLogs),
      )
      : undefined;
    const hasJava17 = detectedJavaMajorVersion !== undefined && detectedJavaMajorVersion >= 17;
    const javaSkipMessage = alloySpecificationPath === undefined
      ? 'Java 17 or later was not detected; Quint verification was skipped.'
      : 'Java 17 or later was not detected; Quint verify and Alloy verification were skipped. Alloy specifications remain unverified.';

    if (canRunQuintVerify && hasJava17 && quintSpecificationPath !== undefined && mainModule !== undefined) {
      const quintCli = resolveQuintCli();
      const verifyBackend: QuintVerificationBackend = targets.temporal.length > 0 ? 'tlc' : 'apalache';
      // Quint suppresses TLC's counterexample output when --out is present.
      const report = captureQuintFeedback && verifyBackend !== 'tlc' ? join(specsDirectory, 'verify.json') : undefined;
      const verifyArgs = [
        'verify',
        quintSpecificationPath,
        '--main',
        mainModule,
        ...(verifyBackend === 'tlc' ? ['--backend', verifyBackend] : []),
        '--max-steps',
        '20',
        ...(verifyBackend === 'tlc' ? [] : ['--verbosity', report === undefined ? '0' : '2']),
        ...(report === undefined ? [] : ['--out', report]),
        ...(targets.invariants.length > 0
          ? ['--invariant', targets.invariants.map(({ name }) => name).join(',')]
          : []),
        ...(targets.temporal.length > 0
          ? ['--temporal', targets.temporal.map(({ name }) => name).join(',')]
          : []),
      ];
      const verifyProcess = await runQuintCommand(
        quintCli,
        verifyArgs,
        runDirectory,
        modelCheckTimeoutMs,
        abortSignal,
        createProcessLogPaths(logsDirectory, 'quint-verify', processLogs),
      );
      let verify = verificationProcessStage(verifyProcess, verifyBackend);
      if (captureQuintFeedback && verify.status !== 'passed') {
        if (verifyProcess.outcome === 'timeout') {
          modelIssue = { stage: 'verify', message: verificationFailureMessage(verifyProcess, verifyBackend) };
        } else if (verifyBackend === 'tlc') {
          modelIssue = tlcReportedModelIssue(verifyProcess);
        } else if (report !== undefined) {
          const verificationReport = readQuintReport(report);
          modelIssue = quintReportedModelIssue('verify', verifyProcess, verificationReport);
          const detail = modelIssue?.message ?? quintErrorsMessage(verificationReport);
          if (detail !== undefined) verify = { ...verify, message: detail };
        }
      }
      if (quintSpecificationPath) {
        quintStageSet = { ...quintStageSet, verify };
        quint = quintResultFromStages(quintStageSet, targets);
      }
    } else if (quintSpecificationPath) {
      const message = canRunQuintVerify && javaDetectionRan
        ? javaSkipMessage
        : 'Quint verification was skipped because an earlier Quint stage did not pass.';
      quintStageSet = { ...quintStageSet, verify: skippedStage(message) };
      quint = quintResultFromStages(quintStageSet, targets);
    }
    if (quintSpecificationPath) {
      stages.push(
        ...[quintStageSet.parse, quintStageSet.typecheck, quintStageSet.run, quintStageSet.test, quintStageSet.verify]
          .filter((stage): stage is FormalSpecStageResult => stage !== undefined),
      );
    }

    let alloy: FormalSpecAlloyResult = skippedAlloyResult('Alloy verification was not run.');
    if (!alloySpecificationPath) {
      alloy = skippedAlloyResult('No Alloy specification block was present.');
      stages.push(alloy);
    } else if (alloySettingsError !== undefined) {
      alloy = errorStage(alloySettingsError);
      stages.push(alloy);
    } else if (!alloySettings) {
      alloy = errorStage('Alloy execution settings were not resolved.');
      stages.push(alloy);
    } else if (!hasJava17) {
      alloy = skippedAlloyResult(javaSkipMessage);
      stages.push(alloy);
    } else {
      let jarPath: string | undefined;
      try {
        jarPath = await ensureAlloyJar(cwd, modelCheckTimeoutMs, abortSignal);
      } catch (error) {
        const message = `Alloy Analyzer could not be prepared: ${error instanceof Error ? error.message : String(error)}`;
        alloy = { status: 'error', message };
        stages.push(alloy);
      }

      if (jarPath !== undefined) {
        const commandsProcess = await runAlloyCommand(
          jarPath,
          alloySettings,
          ['commands', alloySpecificationPath],
          runDirectory,
          modelCheckTimeoutMs,
          abortSignal,
          createProcessLogPaths(logsDirectory, 'alloy-commands', processLogs),
        );
        if (!isSuccessfulProcess(commandsProcess)) {
          alloy = { status: 'error', message: processFailureMessage(commandsProcess) };
          stages.push(alloy);
        } else if (commandsProcess.stdoutTruncated || commandsProcess.stderrTruncated) {
          alloy = { status: 'error', message: ALLOY_COMMAND_OUTPUT_TRUNCATED_MESSAGE };
          stages.push(alloy);
        } else {
          let commands: AlloyParsedCommand[];
          try {
            commands = parseAlloyCommands(commandsProcess.stdout);
          } catch (error) {
            commands = [];
            alloy = errorStage(error instanceof Error ? error.message : String(error));
          }
          if (commands.length === 0) {
            if (alloy.status !== 'error') {
              alloy = { status: 'error', message: 'Alloy specification contains no run or check command.', commands };
            }
            stages.push(alloy);
          } else {
            const commandResults = await runAlloyCommands(
              commands, jarPath, alloySettings, alloySpecificationPath, runDirectory,
              modelCheckTimeoutMs, processLogs, alloyOutputs, abortSignal,
            );
            const primary = aggregateStageResult(commandResults, 'No Alloy command was executed.');
            alloy = {
              status: primary.status,
              ...(primary.message ? { message: primary.message } : {}),
              checks: selectAlloyCheckTargets(commands),
              commands,
              commandResults,
            };
            stages.push(...commandResults);
          }
        }
      }
    }

    const primary = selectPrimaryStage(stages);
    result = {
      verdict: primary.status === 'skipped' ? 'error' : primary.status,
      ...(primary.status === 'passed' && quintTrace !== undefined ? { quintTrace } : {}),
      verificationStarted: true,
      ...(primary.message ? { message: primary.message } : {}),
      ...(detectedJavaMajorVersion === undefined ? {} : { javaMajorVersion: detectedJavaMajorVersion }),
      quint,
      alloy,
      ...(captureQuintFeedback ? { quintFeedback: {
        ...(modelIssue === undefined ? {} : { modelIssue }),
        ...(feedbackTargets === undefined ? {} : { targets: feedbackTargets }),
      } } : {}),
      artifacts: createFormalSpecVerificationArtifacts(
        runDirectory,
        quintSpecificationPath,
        alloySpecificationPath,
        parseJsonPath,
        processLogs,
        alloyOutputs,
      ),
    };
  } catch (error) {
    if (abortSignal?.aborted) {
      throw abortSignal.reason ?? error;
    }
    const errorResult = resultForUnexpectedError(error, verificationStarted);
    result = runDirectory === undefined
      ? errorResult
      : {
        ...errorResult,
        artifacts: createFormalSpecVerificationArtifacts(
          runDirectory,
          quintSpecificationPath,
          alloySpecificationPath,
          parseJsonPath,
          processLogs,
          alloyOutputs,
        ),
      };
  } finally {
    if (runDirectory && abortSignal?.aborted) {
      removeVerifyRunDirectory(runDirectory);
    }
  }
  if (result.verdict !== 'passed' && result.artifacts !== undefined) {
    const directory = result.artifacts.runDirectory;
    const artifactRetention = retainVerifyRunDirectory(directory);
    const artifactMessage = artifactRetention.status === 'passed'
      ? `Verification artifacts retained at: ${directory}`
      : `Verification artifact retention could not be confirmed at: ${directory}`;
    result = {
      ...result,
      artifactRetention,
      message: [result.message, artifactMessage, artifactRetention.message]
        .filter((message) => message !== undefined).join('\n'),
    };
  }
  return result;
}
