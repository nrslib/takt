import { dirname } from 'node:path';
import type { AgentResponse } from '../../models/response.js';
import type {
  MachineCheckEvidence,
  MachineCheckFinding,
  ResolvedMachineCheck,
} from '../../models/machine-check-types.js';
import type { TaskReviewScope } from '../review-scope.js';
import type { MachineCheckAttemptTracker, MachineCheckEntry } from './attempts.js';
import { evaluateMachineCheckApplicability, type MachineCheckApplicabilityResult } from './applicability.js';
import { runCommandMachineCheck, type MachineCheckExecutionResult } from './command.js';
import {
  sanitizeMachineCheckEvidence,
  writeMachineCheckEvidence,
  writeMachineCheckInput,
  type MachineCheckArtifactReferences,
} from './evidence.js';
import { runRedundantOptionalCallCheck } from './redundant-optional-call.js';

export type MachineCheckRunResult =
  | { readonly ok: true; readonly evidence?: readonly MachineCheckEvidence[] }
  | { readonly ok: false; readonly response: AgentResponse };

interface RunMachineChecksOptions {
  readonly machineChecks: readonly ResolvedMachineCheck[];
  readonly projectRoot: string;
  readonly runRoot: string;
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

function failureResponse(stepName: string, evidence: MachineCheckEvidence, terminal: boolean): AgentResponse {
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
  check: ResolvedMachineCheck,
  repositoryRoot: string,
  changedFiles: readonly string[],
  inputPath: string,
  applicability: MachineCheckApplicabilityResult,
  options: RunMachineChecksOptions,
): Promise<MachineCheckExecutionResult> {
  try {
    if (applicability.status !== 'APPLICABLE') {
      return {
        status: applicability.status,
        findings: [],
        reason: applicability.reason,
        cwd: repositoryRoot,
      };
    }
    if (check.definition.executor.type === 'command') {
      return await runCommandMachineCheck({
        executor: check.definition.executor,
        repositoryRoot,
        projectRoot: options.projectRoot,
        inputPath,
        childProcessEnv: options.childProcessEnv,
        signal: options.signal,
      });
    }
    const findings = runRedundantOptionalCallCheck({ repositoryRoot, changedFiles });
    return {
      status: findings.length > 0 ? 'FAIL' : 'PASS',
      findings,
      cwd: repositoryRoot,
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

function unavailableScopeResult(reason: string, projectRoot: string): MachineCheckExecutionResult {
  return { status: 'ERROR', findings: [], reason, cwd: projectRoot };
}

export async function runMachineChecks(options: RunMachineChecksOptions): Promise<MachineCheckRunResult> {
  const evidenceItems: MachineCheckEvidence[] = [];
  for (const check of options.machineChecks) {
    options.signal?.throwIfAborted();
    const { attempt, artifactSequence, entrySequence } = options.attempts.nextAttempt(options.entry, check.uses);
    const startedAt = new Date().toISOString();
    let execution: MachineCheckExecutionResult;
    let references: MachineCheckArtifactReferences | undefined;
    try {
      const scope = options.getReviewScope();
      if (scope.kind !== 'collected') {
        execution = unavailableScopeResult('task_diff review scope is unavailable because the execution directory is not a Git repository', options.projectRoot);
      } else {
        const applicability = evaluateMachineCheckApplicability(check.definition.applicability, {
          repositoryRoot: scope.repositoryRoot,
          changedFiles: scope.paths,
          excludedProjectFileRoots: [dirname(options.runRoot)],
        });
        references = writeMachineCheckInput({
          runRoot: options.runRoot,
          projectRoot: options.projectRoot,
          stepName: options.entry.stepName,
          uses: check.uses,
          artifactSequence,
          repositoryRoot: scope.repositoryRoot,
          changedFiles: scope.paths,
        });
        execution = await executeMachineCheck(
          check,
          scope.repositoryRoot,
          scope.paths,
          references.absoluteInputPath,
          applicability,
          options,
        );
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      execution = unavailableScopeResult(error instanceof Error ? error.message : String(error), options.projectRoot);
    }
    const exhausted = check.enforcement === 'required' && execution.status === 'FAIL' && attempt >= check.maxAttempts;
    let evidence = sanitizeMachineCheckEvidence({
      uses: check.uses,
      stepName: options.entry.stepName,
      entrySequence,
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
      ...(execution.reason === undefined ? {} : { reason: execution.reason }),
      ...(execution.exitCode === undefined ? {} : { exitCode: execution.exitCode }),
      ...(references === undefined ? {} : { inputPath: references.inputPath }),
    });
    try {
      evidence = writeMachineCheckEvidence({
        runRoot: options.runRoot,
        projectRoot: options.projectRoot,
        evidence,
        executor: check.definition.executor,
        cwd: execution.cwd,
        stdout: execution.stdout,
        stderr: execution.stderr,
        history: options.evidenceHistory,
      });
    } catch (error) {
      evidence = {
        ...evidence,
        status: 'ERROR',
        exhausted: false,
        continuedAfterExhaustion: false,
        completedAt: new Date().toISOString(),
        reason: `Could not save machine check evidence: ${error instanceof Error ? error.message : String(error)}`,
      };
      options.evidenceHistory.push(evidence);
    }

    if (evidence.status !== 'FAIL' || evidence.enforcement === 'advisory' || evidence.continuedAfterExhaustion) {
      options.attempts.complete(options.entry, check.uses);
    }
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
