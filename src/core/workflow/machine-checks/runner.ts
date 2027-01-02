import { basename, dirname, extname } from 'node:path';
import type { AgentResponse } from '../../models/response.js';
import type {
  MachineCheckEvidence,
  MachineCheckExecutor,
  MachineCheckFinding,
  ResolvedMachineCheck,
  StagedQuintReplay,
} from '../../models/machine-check-types.js';
import { readTaskReviewScopeDeletedPaths, type TaskReviewScope } from '../review-scope.js';
import { resolveGateCwd } from '../quality-gates/commandGateCwd.js';
import { machineCheckFingerprint, type MachineCheckAttemptTracker, type MachineCheckEntry } from './attempts.js';
import { evaluateMachineCheckApplicability, type MachineCheckApplicabilityResult } from './applicability.js';
import { runCommandMachineCheck, type MachineCheckExecutionResult } from './command.js';
import { prepareQuintReplay } from './quint-replay.js';
import { machineCheckDefinitionGuidance } from './guidance.js';
import {
  MachineCheckAttemptReservationConflictError,
  appendEvidenceSaveFailureReason,
  excludeMachineCheckArtifactPaths,
  reserveMachineCheckAttempt,
  sanitizeMachineCheckEvidence,
  sanitizeMachineCheckEvidenceDetails,
  writeMachineCheckEvidence,
  writeMachineCheckInput,
  type MachineCheckArtifactReferences,
} from './evidence.js';

export type MachineCheckRunResult =
  | { readonly ok: true; readonly evidence?: readonly MachineCheckEvidence[] }
  | { readonly ok: false; readonly response: AgentResponse };

type SourceProof = Pick<MachineCheckEvidence, 'sourceFingerprint' | 'sourceFingerprintUsesTaskDiff' | 'sourceExtensions'>;

type MachineCheckExecution = MachineCheckExecutionResult & SourceProof & {
  readonly implementations?: readonly ImplementationResult[];
};

type CollectedScope = Extract<TaskReviewScope, { kind: 'collected' }>;

interface ImplementationRun {
  readonly languages: readonly string[];
  readonly extensions: readonly string[];
  readonly executor: MachineCheckExecutor;
  readonly scope: CollectedScope;
  readonly inputPath: string;
  readonly bundledScript: boolean;
}

interface ImplementationResult {
  readonly languages: readonly string[];
  readonly executor: MachineCheckExecutor;
  readonly input: string;
  readonly status: MachineCheckExecutionResult['status'];
  readonly reason?: string;
  readonly exitCode?: number | null;
}

interface RunMachineChecksOptions {
  readonly machineChecks: readonly ResolvedMachineCheck[];
  readonly projectRoot: string;
  readonly runRoot: string;
  readonly stagedQuintReplay?: StagedQuintReplay;
  readonly entry: MachineCheckEntry;
  readonly getReviewScope: () => TaskReviewScope;
  readonly attempts: MachineCheckAttemptTracker;
  readonly evidenceHistory: MachineCheckEvidence[];
  readonly childProcessEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

function formatFailure(evidence: MachineCheckEvidence): string {
  return [
    `Machine check "${evidence.uses}" returned ${evidence.status} (attempt ${evidence.attempt}/${evidence.maxAttempts}, ${evidence.enforcement}).`,
    `Exhausted: ${evidence.exhausted}; continued after exhaustion: ${evidence.continuedAfterExhaustion}.`,
    ...(evidence.reason === undefined ? [] : [evidence.reason]),
    ...evidence.findings.map((finding) => [
      finding.path,
      finding.line?.toString(),
      finding.message,
    ].filter((value) => value !== undefined).join(':')),
    ...(evidence.resultPath === undefined ? [] : [`Result JSON: ${evidence.resultPath}`]),
    ...(evidence.stdoutPath === undefined ? [] : [`Stdout log: ${evidence.stdoutPath}`]),
    ...(evidence.stderrPath === undefined ? [] : [`Stderr log: ${evidence.stderrPath}`]),
    ...(evidence.summaryPath === undefined ? [] : [`Summary: ${evidence.summaryPath}`]),
  ].join('\n');
}

function failureResponse(stepName: string, attempt: MachineCheckEvidence, terminal: boolean): AgentResponse {
  const evidence = sanitizeMachineCheckEvidence(attempt);
  const content = terminal && evidence.status === 'FAIL'
    ? `Machine check "${evidence.uses}" exhausted max_attempts ${evidence.maxAttempts} after ${evidence.attempt} attempts.\n${formatFailure(evidence)}`
    : formatFailure(evidence);
  return {
    persona: stepName,
    status: terminal ? 'error' : 'done',
    content,
    timestamp: new Date(),
    machineCheckEvidence: evidence,
    ...(terminal
      ? { error: content, machineCheckAbort: true }
      : { beforeReportGateFailed: true }),
  };
}

async function executeMachineCheck(
  executor: MachineCheckExecutor,
  enforcement: ResolvedMachineCheck['enforcement'],
  scope: CollectedScope,
  inputPath: string,
  options: RunMachineChecksOptions,
  bundledScript = false,
): Promise<MachineCheckExecution> {
  const { repositoryRoot } = scope;
  try {
    if (executor.type === 'command') {
      const quintTracePath = executor.quintReplay === true && options.stagedQuintReplay !== undefined
        ? prepareQuintReplay(options.runRoot, inputPath, options.stagedQuintReplay)
        : undefined;
      return await runCommandMachineCheck({
        executor,
        repositoryRoot,
        projectRoot: options.projectRoot,
        inputPath,
        ...(bundledScript ? { bundledScript } : {}),
        quintTracePath,
        childProcessEnv: options.childProcessEnv,
        signal: options.signal,
      });
    }
    const { runBuiltinMachineCheck } = await import('./builtin.js');
    const { findings, ...proof } = await runBuiltinMachineCheck(executor.check, scope, options.signal);
    const status = findings.length > 0 ? 'FAIL' : 'PASS';
    return {
      status,
      findings,
      cwd: repositoryRoot,
      ...(status === 'PASS' && enforcement === 'required' ? proof : {}),
    };
  } catch (error) {
    options.signal?.throwIfAborted();
    return {
      status: 'ERROR',
      findings: [],
      reason: error instanceof Error ? error.message : String(error),
      cwd: repositoryRoot,
    };
  }
}

function notRun(
  status: Exclude<MachineCheckApplicabilityResult, { status: 'APPLICABLE' }>['status'],
  reason: string,
  cwd: string,
): MachineCheckExecution {
  return { status, reason, findings: [], cwd };
}

async function executeImplementations(
  implementations: readonly ImplementationRun[],
  check: ResolvedMachineCheck,
  options: RunMachineChecksOptions,
): Promise<MachineCheckExecution> {
  const results: ImplementationResult[] = [];
  const executions: MachineCheckExecution[] = [];
  let proof: SourceProof = {};
  for (const implementation of implementations) {
    options.signal?.throwIfAborted();
    const execution = await executeMachineCheck(
      implementation.executor,
      check.enforcement,
      implementation.scope,
      implementation.inputPath,
      options,
      implementation.bundledScript,
    );
    if (execution.sourceFingerprint !== undefined) {
      proof = {
        sourceFingerprint: execution.sourceFingerprint,
        sourceFingerprintUsesTaskDiff: execution.sourceFingerprintUsesTaskDiff,
        sourceExtensions: implementation.extensions,
      };
    }
    const { status, reason, exitCode } = execution;
    results.push({
      languages: implementation.languages,
      executor: implementation.executor,
      input: basename(implementation.inputPath),
      status,
      ...(reason === undefined ? {} : { reason }),
      ...(exitCode === undefined ? {} : { exitCode }),
    });
    executions.push(execution);
  }
  const primary = executions.find(({ status }) => status === 'ERROR')
    ?? executions.find(({ status }) => status === 'FAIL')
    ?? executions.find(({ status }) => status === 'PASS')
    ?? executions[0]!;
  const logs = (stream: 'stdout' | 'stderr') => executions.flatMap((execution, index) => {
    const output = execution[stream];
    return output === undefined || output === '' ? [] : [`[${results[index]!.languages.join(', ')}]\n${output}`];
  }).join('\n');
  return {
    ...primary,
    ...(primary.status === 'PASS' ? proof : {}),
    findings: executions.flatMap(({ findings }) => findings),
    implementations: results,
    stdout: logs('stdout'),
    stderr: logs('stderr'),
  };
}

function unavailableScopeResult(reason: string, projectRoot: string): MachineCheckExecutionResult {
  return { status: 'ERROR', findings: [], reason, cwd: projectRoot };
}

export async function runMachineChecks(options: RunMachineChecksOptions): Promise<MachineCheckRunResult> {
  const evidenceItems: MachineCheckEvidence[] = [];
  for (const check of options.machineChecks) {
    options.signal?.throwIfAborted();
    const retainedEvidence = options.evidenceHistory.find((evidence) => (
      evidence.entrySequence === options.entry.entrySequence
      && evidence.uses === check.uses
      && evidence.continuedAfterExhaustion
    ));
    if (retainedEvidence !== undefined) {
      evidenceItems.push(retainedEvidence);
      continue;
    }
    const publicId = options.attempts.displayCheckId(check.uses);
    const displayUses = publicId === check.uses ? undefined : publicId;
    const allocatedAttempt = options.attempts.nextAttempt(options.entry, check.uses);
    const { attempt, entrySequence } = allocatedAttempt;
    let artifactSequence = allocatedAttempt.artifactSequence;
    const startedAt = new Date().toISOString();
    let execution: MachineCheckExecution;
    let references: MachineCheckArtifactReferences | undefined;
    let inputPath: string | undefined;
    try {
      for (;;) {
        try {
          references = reserveMachineCheckAttempt({
            runRoot: options.runRoot,
            projectRoot: options.projectRoot,
            stepName: options.entry.stepName,
            uses: check.uses,
            displayUses,
            artifactSequence,
            entrySequence,
          });
        } catch (error) {
          if (!(error instanceof MachineCheckAttemptReservationConflictError)) throw error;
          artifactSequence = options.attempts.nextArtifactSequence(options.entry, check.uses);
          continue;
        }
        options.signal?.throwIfAborted();
        const { executor, implementations } = check.definition;
        if (executor?.type === 'command' && executor.quintReplay === true
          && options.stagedQuintReplay === undefined) {
          execution = { status: 'NOT_APPLICABLE', findings: [], reason: 'No approved Quint replay trace for this run.', cwd: options.projectRoot };
          break;
        }
        const scope = options.getReviewScope();
        options.signal?.throwIfAborted();
        if (scope.kind !== 'collected') {
          execution = unavailableScopeResult('task_diff review scope is unavailable because the execution directory is not a Git repository', options.projectRoot);
          break;
        }
        const { source } = scope;
        if (source.kind === 'pull_request' && source.diffRange === undefined) {
          execution = unavailableScopeResult(`task_diff review scope is unavailable because the diff range for PR #${source.prNumber} is unavailable in this checkout`, options.projectRoot);
          break;
        }
        const { baseRange } = source;
        if (source.kind === 'working_tree' && baseRange.kind === 'unresolved') {
          execution = unavailableScopeResult(`task_diff review scope is unavailable because the review base is unresolved: ${baseRange.reason}`, options.projectRoot);
          break;
        }
        const changedFiles = excludeMachineCheckArtifactPaths(scope.paths, scope.repositoryRoot, options.runRoot);
        const plan = implementations?.flatMap((implementation, index) => {
          const paths = changedFiles.filter((file) => implementation.extensions.includes(extname(file)));
          return paths.length === 0 ? [] : [{ implementation, paths, index }];
        });
        const applicability: MachineCheckApplicabilityResult = plan?.length === 0 ? {
          status: 'NOT_APPLICABLE',
          reason: 'No machine check implementation matched the languages in the task diff.',
        } : evaluateMachineCheckApplicability(check.definition.applicability, {
          repositoryRoot: scope.repositoryRoot,
          changedFiles,
          excludedProjectFileRoots: [dirname(options.runRoot)],
          projectRoot: options.projectRoot,
          commandCwd: resolveGateCwd(
            options.projectRoot,
            executor?.type === 'command' ? executor.cwd : undefined,
          ),
        });
        let routed: ImplementationRun[] = [];
        try {
          options.signal?.throwIfAborted();
          const input = {
            runRoot: options.runRoot,
            projectRoot: options.projectRoot,
            stepName: options.entry.stepName,
            uses: check.uses,
            displayUses,
            artifactSequence,
            entrySequence,
            repositoryRoot: scope.repositoryRoot,
            changedFiles,
          };
          writeMachineCheckInput(input);
          if (applicability.status === 'APPLICABLE' && plan !== undefined) {
            let deletedPaths: ReadonlySet<string> | undefined;
            routed = plan.map(({ implementation, paths, index }) => {
              const bundledScript = check.definition.source === 'builtin'
                && implementation.executor.type === 'command' && implementation.executor.script !== undefined;
              let deletedFiles: string[] | undefined;
              if (bundledScript) {
                const gitDeletions = deletedPaths ??= readTaskReviewScopeDeletedPaths(scope);
                deletedFiles = paths.filter((path) => gitDeletions.has(path));
              }
              const files = writeMachineCheckInput({
                ...input, changedFiles: paths, deletedFiles, implementation: index + 1,
              });
              return { ...implementation, scope: { ...scope, paths }, inputPath: files.absoluteInputPath, bundledScript };
            });
          }
          inputPath = references.inputPath;
        } catch (error) {
          if (!(error instanceof MachineCheckAttemptReservationConflictError)) throw error;
          references = undefined;
          artifactSequence = options.attempts.nextArtifactSequence(options.entry, check.uses);
          continue;
        }
        options.signal?.throwIfAborted();
        if (applicability.status !== 'APPLICABLE') {
          execution = notRun(applicability.status, applicability.reason, scope.repositoryRoot);
        } else if (executor === undefined) {
          execution = await executeImplementations(routed, check, options);
        } else {
          execution = await executeMachineCheck(
            executor, check.enforcement, { ...scope, paths: changedFiles }, references.absoluteInputPath, options,
          );
        }
        break;
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      execution = unavailableScopeResult(error instanceof Error ? error.message : String(error), options.projectRoot);
    }
    options.signal?.throwIfAborted();
    const exhausted = check.enforcement === 'required'
      && execution.status === 'FAIL'
      && options.attempts.recordFailure(options.entry, check.uses) >= check.maxAttempts;
    const definitionGuidance = machineCheckDefinitionGuidance(check.definition);
    let evidence = sanitizeMachineCheckEvidenceDetails({
      uses: check.uses,
      displayUses,
      stepName: options.entry.stepName,
      artifactStepId: machineCheckFingerprint(options.entry.stepName),
      entrySequence,
      branchAncestry: options.entry.branchAncestry.map(({ parallel, occurrence, branch }) => ({ parallel, occurrence, branch })),
      ...(check.appliedByDefault === undefined ? {} : { appliedByDefault: check.appliedByDefault }),
      enforcement: check.enforcement,
      onExhausted: check.onExhausted,
      status: execution.status,
      attempt,
      artifactSequence,
      maxAttempts: check.maxAttempts,
      exhausted,
      continuedAfterExhaustion: exhausted && check.onExhausted === 'continue',
      startedAt,
      completedAt: new Date().toISOString(),
      findings: execution.findings.map((finding): MachineCheckFinding => ({ ...finding })),
      ...(definitionGuidance === undefined ? {} : { definitionGuidance }),
      ...(execution.reason === undefined ? {} : { reason: execution.reason }),
      ...(execution.exitCode === undefined ? {} : { exitCode: execution.exitCode }),
      ...(inputPath === undefined ? {} : { inputPath }),
      ...(execution.sourceFingerprint === undefined ? {} : { sourceFingerprint: execution.sourceFingerprint }),
      ...(execution.sourceFingerprintUsesTaskDiff === true ? { sourceFingerprintUsesTaskDiff: true } : {}),
      ...(execution.sourceExtensions === undefined ? {} : { sourceExtensions: execution.sourceExtensions }),
    });
    try {
      options.signal?.throwIfAborted();
      evidence = writeMachineCheckEvidence({
        runRoot: options.runRoot,
        projectRoot: options.projectRoot,
        reservedStepName: options.entry.stepName,
        evidence,
        executor: check.definition.executor ?? (execution.implementations?.length === 1 ? execution.implementations[0]?.executor : undefined),
        implementations: execution.implementations,
        cwd: execution.cwd,
        stdout: execution.stdout,
        stderr: execution.stderr,
        history: options.evidenceHistory,
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      evidence = sanitizeMachineCheckEvidenceDetails({
        ...evidence,
        status: 'ERROR',
        exhausted: false,
        continuedAfterExhaustion: false,
        completedAt: new Date().toISOString(),
        reason: appendEvidenceSaveFailureReason(evidence.reason, error),
      });
    }
    options.evidenceHistory.push(evidence);

    if (evidence.enforcement === 'advisory') {
      evidenceItems.push(evidence);
      continue;
    }
    if (evidence.status === 'FAIL') {
      if (evidence.continuedAfterExhaustion) {
        evidenceItems.push(evidence);
        continue;
      }
      return {
        ok: false,
        response: failureResponse(options.entry.stepName, evidence, evidence.exhausted),
      };
    }
    if (evidence.status === 'ERROR') {
      return { ok: false, response: failureResponse(options.entry.stepName, evidence, true) };
    }
    evidenceItems.push(evidence);
  }
  return { ok: true, ...(evidenceItems.length > 0 ? { evidence: evidenceItems } : {}) };
}
