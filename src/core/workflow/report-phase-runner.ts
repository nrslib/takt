import type { AgentResponse, WorkflowStep } from '../models/types.js';
import { resolveAgentErrorMessage } from '../models/response.js';
import type { RunAgentOptions } from '../../agents/runner.js';
import { executeAgent } from '../../agents/agent-usecases.js';
import { createLogger } from '../../shared/utils/index.js';
import type { StreamEvent } from '../../shared/types/provider.js';
import { buildPhaseExecutionId } from '../../shared/utils/phaseExecutionId.js';
import { buildSessionKey } from './session-key.js';
import { ReportInstructionBuilder } from './instruction/ReportInstructionBuilder.js';
import { getReportFiles } from './output-contract-files.js';
import type { PhasePromptParts, StepProviderInfo } from './types.js';
import type { ReportPhaseRunnerContext } from './phase-runner.js';
import { runWithPhaseSpan } from './observability/workflowSpans.js';
import { writeReportFile } from './report-writer.js';
import { reportPhaseEventTools, reportPhaseToolsMatchByKindOnly } from './report-phase-tools.js';
import { providerRequiresIsolatedReportSession } from '../../infra/providers/provider-capabilities.js';
import { AGENT_FAILURE_CATEGORIES, isSessionResumeFailureCategory } from '../../shared/types/agent-failure.js';
import { REDACTED_VALUE, sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { SessionDiscardedBeforeDispatch } from '../../shared/types/session-dispatch.js';

const log = createLogger('phase-runner');
const REPORT_PHASE_MAX_TURNS = 3;

/** Result when Phase 2 encounters a blocked status */
export type ReportPhaseBlockedResult = {
  blocked: true;
  response: AgentResponse;
  providerInfo: StepProviderInfo;
};
export type ReportPhaseRateLimitedResult = {
  rateLimited: true;
  response: AgentResponse;
  providerInfo: StepProviderInfo;
};
export interface GeneratedReport {
  readonly reportName: string;
  readonly reportContent: string;
  readonly response: AgentResponse;
  readonly attemptIdentity: ReportAttemptIdentity;
}
export interface GeneratedReportPhaseResult {
  readonly reports: readonly GeneratedReport[];
}

export type ReportContentValidationResult =
  | { readonly valid: true }
  | { readonly valid: false };

export type ReportContentValidator = (
  reportContent: string,
) => ReportContentValidationResult;

export interface ReportPhaseGenerationOptions {
  readonly validateReportContent?: ReportContentValidator;
  readonly retryMode?: 'standard' | 'single-attempt';
  readonly nextPhaseSequence?: () => number;
}

export interface ReportPhaseRecoveryMetadata {
  readonly requiresFreshPhase1: boolean;
  readonly failureReasons: readonly ReportRetryFailureReason[];
}

export interface ReportAttemptIdentity {
  readonly providerInfo: StepProviderInfo;
  readonly sessionKey: string;
  readonly sessionId: string | undefined;
  /** True when persisting this session would replace the Phase 1 session under its key. */
  readonly wouldOverwritePrimarySession: boolean;
  /** Phase 2 の実試行に渡した capability-sensitive options の完全なスナップショット。 */
  readonly agentOptions: Readonly<RunAgentOptions>;
}

class ReportPhaseToolCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportPhaseToolCallError';
  }
}

export class ReportPhaseGenerationError extends Error {
  constructor(
    message: string,
    readonly failureReason: ReportRetryFailureReason,
    readonly recovery: ReportPhaseRecoveryMetadata,
    readonly failureCategory?: AgentResponse['failureCategory'],
    readonly failureMessage?: string,
  ) {
    super(message);
    this.name = 'ReportPhaseGenerationError';
  }
}

/**
 * Phase 2: Report output.
 * Resumes the agent session with readonly tools to request report content.
 * Each report file is generated individually in a loop.
 * レポート本文は plain text として扱う。
 */
export async function runReportPhase(
  step: WorkflowStep,
  stepIteration: number,
  ctx: ReportPhaseRunnerContext,
  onReportWritten?: (reportName: string) => void,
): Promise<ReportPhaseBlockedResult | ReportPhaseRateLimitedResult | void> {
  return executeReportPhase(step, stepIteration, ctx, {}, (report) => {
    writeReportFile(
      ctx.reportDir,
      report.reportName,
      report.reportContent,
      ctx.reportContentSanitizer,
      (content) => ctx.onReportPersisted?.(report.reportName, content),
    );
    onReportWritten?.(report.reportName);
  });
}

export async function generateReportPhase(
  step: WorkflowStep,
  stepIteration: number,
  ctx: ReportPhaseRunnerContext,
  options: ReportPhaseGenerationOptions = {},
): Promise<GeneratedReportPhaseResult | ReportPhaseBlockedResult | ReportPhaseRateLimitedResult> {
  const reports: GeneratedReport[] = [];
  const result = await executeReportPhase(step, stepIteration, ctx, options, (report) => {
    reports.push(report);
  });
  return result ?? { reports };
}

async function executeReportPhase(
  step: WorkflowStep,
  stepIteration: number,
  ctx: ReportPhaseRunnerContext,
  options: ReportPhaseGenerationOptions,
  acceptReport: (report: GeneratedReport) => void,
): Promise<ReportPhaseBlockedResult | ReportPhaseRateLimitedResult | void> {
  const primarySessionKey = ctx.resolveSessionKey(step);
  let currentSessionId = ctx.getSessionId(primarySessionKey);
  const updatePrimarySession = (attempt: ReportAttemptIdentity): void => {
    const { sessionKey, sessionId } = attempt;
    if (!attempt.wouldOverwritePrimarySession
      && (sessionId === undefined
        ? ctx.getSessionId(sessionKey) === currentSessionId
        : ctx.isSessionDiscarded?.(sessionKey, sessionId) !== true)) {
      ctx.updatePersonaSession(sessionKey, sessionId);
    }
    currentSessionId = sessionId;
  };
  const lastResponse = ctx.lastStructuredOutput !== undefined && !ctx.lastResponse?.trim()
    ? JSON.stringify(ctx.lastStructuredOutput, null, 2)
    : ctx.lastResponse;
  const hasLastResponse = lastResponse != null && lastResponse.trim().length > 0;
  const missingResumeInformation = () => new Error(
    `Report phase requires a session to resume, but no sessionId found for persona "${primarySessionKey}" in step "${step.name}"`,
  );

  log.debug('Running report phase', {
    step: step.name,
    hasSession: currentSessionId !== undefined,
    hasLastResponse,
  });

  const reportFiles = getReportFiles(step.outputContracts);
  if (reportFiles.length === 0) {
    log.debug('No report files configured, skipping report phase');
    return;
  }

  let localPhaseSequence = 0;
  const nextPhaseSequence = options.nextPhaseSequence
    ?? (() => ++localPhaseSequence);
  for (const fileName of reportFiles) {
    const failureReasons = new Set<ReportRetryFailureReason>();
    if (!fileName) {
      throw new Error(`Invalid report file name: ${fileName}`);
    }

    const resumeSessionId = currentSessionId !== undefined
      && ctx.isSessionDiscarded?.(primarySessionKey, currentSessionId) === true
      ? undefined : currentSessionId;
    if (!resumeSessionId && !hasLastResponse) {
      throw missingResumeInformation();
    }

    log.debug('Generating report file', { step: step.name, fileName });

    const firstAttemptInstruction = new ReportInstructionBuilder(step, {
      workflowAssignment: ctx.workflowMeta?.context?.assignment,
      cwd: ctx.cwd,
      task: ctx.task,
      userInputs: ctx.userInputs,
      reportInputs: ctx.reportInputs,
      reviewScope: ctx.reviewScope,
      reportDir: ctx.reportDir,
      stepIteration,
      language: ctx.language,
      targetFile: fileName,
      lastResponse,
      phase1ExecutionLog: ctx.phase1ExecutionLog,
      beforeReportGateEvidence: ctx.beforeReportGateEvidence,
      machineCheckEvidence: ctx.machineCheckEvidence,
      machineCheckEntrySequence: ctx.machineCheckEntrySequence,
      machineCheckDisplayId: ctx.machineCheckDisplayId,
      injectedReports: ctx.injectedReports,
      completionRetryDiagnostic: ctx.completionRetryDiagnostic,
    }).build();
    let firstAttemptOptions: RunAgentOptions;
    if (resumeSessionId === undefined) {
      firstAttemptOptions = buildNewSessionRetryOptions(step, ctx);
    } else {
      const resumed = ctx.buildResumeOptions(step, resumeSessionId, {
        maxTurns: REPORT_PHASE_MAX_TURNS,
      });
      const isDiscarded = ctx.isSessionDiscarded;
      firstAttemptOptions = isDiscarded === undefined ? resumed : {
        ...resumed,
        validateSessionForDispatch: (candidate) => {
          if (candidate !== undefined && isDiscarded(primarySessionKey, candidate)) {
            throw new SessionDiscardedBeforeDispatch(candidate);
          }
        },
      };
    }
    const phaseExecutionId = nextReportPhaseExecutionId(step.name, ctx.iteration, nextPhaseSequence());
    const runFirstAttempt = (agentOptions: RunAgentOptions) => runSingleReportAttempt(
      step,
      firstAttemptInstruction,
      agentOptions,
      ctx,
      phaseExecutionId,
      options.validateReportContent,
    );
    let firstAttempt: ReportAttemptResult;
    try {
      firstAttempt = await runFirstAttempt(firstAttemptOptions);
    } catch (error) {
      if (!(error instanceof SessionDiscardedBeforeDispatch)
        || firstAttemptOptions.validateSessionForDispatch === undefined) throw error;
      if (!hasLastResponse) throw missingResumeInformation();
      firstAttemptOptions = buildNewSessionRetryOptions(step, ctx);
      firstAttempt = await runFirstAttempt(firstAttemptOptions);
    }
    if (firstAttempt.kind === 'blocked') {
      return {
        blocked: true,
        response: firstAttempt.response,
        providerInfo: firstAttempt.providerInfo,
      };
    }
    if (firstAttempt.kind === 'rate_limited') {
      return {
        rateLimited: true,
        response: firstAttempt.response,
        providerInfo: firstAttempt.providerInfo,
      };
    }
    if (firstAttempt.kind === 'success') {
      acceptReport({
        reportName: fileName,
        reportContent: firstAttempt.content,
        response: firstAttempt.response,
        attemptIdentity: firstAttempt.attemptIdentity,
      });
      updatePrimarySession(firstAttempt.attemptIdentity);
      log.debug('Report file generated', { step: step.name, fileName });
      continue;
    }
    if (firstAttempt.kind === 'non_retryable_failure') {
      throwNonRetryableReportFailure(fileName, firstAttempt);
    }
    failureReasons.add(firstAttempt.failureReason);

    if (options.retryMode === 'single-attempt' || !hasLastResponse) {
      throw new ReportPhaseGenerationError(
        `Report phase failed for ${fileName}: ${firstAttempt.errorMessage}`,
        firstAttempt.failureReason,
        buildReportPhaseRecoveryMetadata(failureReasons),
      );
    }

    const baseRetryInstruction = new ReportInstructionBuilder(step, {
      workflowAssignment: ctx.workflowMeta?.context?.assignment,
      cwd: ctx.cwd,
      task: ctx.task,
      userInputs: ctx.userInputs,
      reportInputs: ctx.reportInputs,
      reviewScope: ctx.reviewScope,
      reportDir: ctx.reportDir,
      stepIteration,
      language: ctx.language,
      targetFile: fileName,
      lastResponse,
      phase1ExecutionLog: ctx.phase1ExecutionLog,
      beforeReportGateEvidence: ctx.beforeReportGateEvidence,
      machineCheckEvidence: ctx.machineCheckEvidence,
      machineCheckEntrySequence: ctx.machineCheckEntrySequence,
      machineCheckDisplayId: ctx.machineCheckDisplayId,
      injectedReports: ctx.injectedReports,
      completionRetryDiagnostic: ctx.completionRetryDiagnostic,
    }).build();
    const retryInstruction = firstAttempt.failureReason === 'invalid_output'
      ? [
          baseRetryInstruction,
          '',
          'The previous report was rejected by deterministic output validation.',
          'Generate the complete report again from the authoritative Phase 1 response.',
          'Do not summarize, quote, repair, or reuse the rejected report.',
        ].join('\n')
      : baseRetryInstruction;
    const retryOptions = buildNewSessionRetryOptions(step, ctx);
    let retryFailure: Extract<ReportAttemptResult, { kind: 'retryable_failure' }> = firstAttempt;
    let fallbackBaseOptions = firstAttemptOptions;

    const canRetryIsolatedFailure = firstAttempt.failureReason === 'tool_call'
      || firstAttempt.failureReason === 'provider_error'
      || firstAttempt.failureReason === 'empty_output';
    const isolatedReportPrimarySessionId = canRetryIsolatedFailure
      && firstAttemptOptions.sessionId === undefined
      && providerRequiresIsolatedReportSession(resolveReportAttemptProviderInfo(step, firstAttemptOptions, ctx).provider)
      ? ctx.getSessionId(primarySessionKey)
      : undefined;
    const retryIsolatedReport = isolatedReportPrimarySessionId !== undefined
      && ctx.isSessionDiscarded?.(primarySessionKey, isolatedReportPrimarySessionId) !== true;

    if (firstAttemptOptions.sessionId || firstAttempt.failureReason === 'invalid_output' || retryIsolatedReport) {
      log.info('Report phase failed, retrying with new session', {
        step: step.name,
        fileName,
        reason: firstAttempt.failureReason,
        detail: firstAttempt.diagnostic,
      });

      const retryAttempt = await runSingleReportAttempt(
        step,
        retryInstruction,
        retryOptions,
        ctx,
        nextReportPhaseExecutionId(step.name, ctx.iteration, nextPhaseSequence()),
        options.validateReportContent,
      );
      if (retryAttempt.kind === 'blocked') {
        return {
          blocked: true,
          response: retryAttempt.response,
          providerInfo: retryAttempt.providerInfo,
        };
      }
      if (retryAttempt.kind === 'rate_limited') {
        return {
          rateLimited: true,
          response: retryAttempt.response,
          providerInfo: retryAttempt.providerInfo,
        };
      }
      if (retryAttempt.kind === 'success') {
        acceptReport({
          reportName: fileName,
          reportContent: retryAttempt.content,
          response: retryAttempt.response,
          attemptIdentity: retryAttempt.attemptIdentity,
        });
        updatePrimarySession(retryAttempt.attemptIdentity);
        log.debug('Report file generated', { step: step.name, fileName });
        continue;
      }
      if (retryAttempt.kind === 'non_retryable_failure') {
        throwNonRetryableReportFailure(fileName, retryAttempt);
      }

      retryFailure = retryAttempt;
      failureReasons.add(retryAttempt.failureReason);
      fallbackBaseOptions = retryOptions;
    }

    const fallbackOptions = buildFallbackReportOptions(step, fallbackBaseOptions, ctx);
    if (fallbackOptions === undefined) {
      throw new ReportPhaseGenerationError(
        `Report phase failed for ${fileName}: ${retryFailure.errorMessage}`,
        retryFailure.failureReason,
        buildReportPhaseRecoveryMetadata(failureReasons),
      );
    }

    log.info('Report phase failed, falling back to report provider', {
      step: step.name,
      fileName,
      reason: retryFailure.failureReason,
      detail: retryFailure.diagnostic,
      provider: fallbackOptions.resolvedProvider,
    });

    const fallbackAttempt = await runSingleReportAttempt(
      step,
      retryInstruction,
      fallbackOptions,
      ctx,
      nextReportPhaseExecutionId(step.name, ctx.iteration, nextPhaseSequence()),
      options.validateReportContent,
    );
    if (fallbackAttempt.kind === 'blocked') {
      return {
        blocked: true,
        response: fallbackAttempt.response,
        providerInfo: fallbackAttempt.providerInfo,
      };
    }
    if (fallbackAttempt.kind === 'rate_limited') {
      return {
        rateLimited: true,
        response: fallbackAttempt.response,
        providerInfo: fallbackAttempt.providerInfo,
      };
    }
    if (fallbackAttempt.kind === 'non_retryable_failure') {
      throwNonRetryableReportFailure(fileName, fallbackAttempt);
    }
    if (fallbackAttempt.kind === 'retryable_failure') {
      failureReasons.add(fallbackAttempt.failureReason);
      throw new ReportPhaseGenerationError(
        `Report phase failed for ${fileName}: ${fallbackAttempt.errorMessage}`,
        fallbackAttempt.failureReason,
        buildReportPhaseRecoveryMetadata(failureReasons),
      );
    }

    acceptReport({
      reportName: fileName,
      reportContent: fallbackAttempt.content,
      response: fallbackAttempt.response,
      attemptIdentity: fallbackAttempt.attemptIdentity,
    });
    const { sessionKey, sessionId, providerInfo } = fallbackAttempt.attemptIdentity;
    if (sessionId !== undefined && ctx.isSessionDiscarded?.(sessionKey, sessionId) !== true) {
      // Isolated report sessions are closed after the report. Keep their IDs
      // outside the key space used to resume work sessions.
      const storageKey = providerRequiresIsolatedReportSession(providerInfo.provider)
        ? JSON.stringify([{ reportSessionFor: sessionKey }])
        : sessionKey;
      ctx.updatePersonaSession(storageKey, sessionId);
    }
    log.debug('Report file generated by fallback provider', { step: step.name, fileName });
  }

  log.debug('Report phase complete', { step: step.name, filesGenerated: reportFiles.length });
}

function nextReportPhaseExecutionId(stepName: string, iteration: number | undefined, sequence: number): string | undefined {
  if (iteration == null) {
    return undefined;
  }
  return buildPhaseExecutionId({
    step: stepName,
    iteration,
    phase: 2,
    sequence,
  });
}

function buildNewSessionRetryOptions(step: WorkflowStep, ctx: ReportPhaseRunnerContext): RunAgentOptions {
  return ctx.buildNewSessionReportOptions(step, {
    maxTurns: REPORT_PHASE_MAX_TURNS,
  });
}

function buildFallbackReportOptions(
  step: WorkflowStep,
  retryOptions: RunAgentOptions,
  ctx: ReportPhaseRunnerContext,
): RunAgentOptions | undefined {
  return ctx.buildFallbackReportOptions(step, retryOptions, {
    maxTurns: REPORT_PHASE_MAX_TURNS,
  });
}

export function detectReportPhaseToolCall(
  event: StreamEvent,
  allowedTools: ReadonlySet<string>,
  allowedCalls: Map<string, string>,
  matchByKindOnly = false,
): ReportPhaseToolCallError | undefined {
  if (event.type === 'tool_use') {
    // When the provider reports a permission kind, `tool` is only a display label
    // (free text for some calls), so the kind alone decides.
    const allowed = event.data.kind !== undefined
      ? allowedTools.has(event.data.kind)
      : !matchByKindOnly && allowedTools.has(event.data.tool);
    if (!allowed || !event.data.id) {
      return new ReportPhaseToolCallError(`Report phase does not allow tool "${event.data.tool}".`);
    }
    allowedCalls.set(event.data.id, event.data.tool);
  }
  if (event.type === 'tool_result') {
    const ids = [...(event.data.id === undefined ? [] : [event.data.id]), ...(event.data.completedToolIds ?? [])];
    if (ids.length === 0 || ids.some((id) => !allowedCalls.has(id))) {
      return new ReportPhaseToolCallError('Report phase received an unmatched tool result.');
    }
  }
  if (event.type === 'tool_output'
    && (event.data.id === undefined || allowedCalls.get(event.data.id) !== event.data.tool)) {
    return new ReportPhaseToolCallError('Report phase received unmatched tool output.');
  }
  return undefined;
}

type ReportAttemptResult =
  | {
    kind: 'success';
    content: string;
    response: AgentResponse;
    attemptIdentity: ReportAttemptIdentity;
  }
  | { kind: 'blocked'; response: AgentResponse; providerInfo: StepProviderInfo }
  | { kind: 'rate_limited'; response: AgentResponse; providerInfo: StepProviderInfo }
  | {
    kind: 'non_retryable_failure';
    response: AgentResponse;
    providerInfo: StepProviderInfo;
    errorMessage: string;
  }
  | {
    kind: 'retryable_failure';
    errorMessage: string;
    failureReason: ReportRetryFailureReason;
    errorKind?: AgentResponse['errorKind'];
    /** Redacted, bounded provider error for events and logs. `errorMessage` keeps the raw text. */
    diagnostic?: string;
  };

export type ReportRetryFailureReason =
  | 'tool_call'
  | 'empty_output'
  | 'provider_error'
  | 'invalid_output'
  | 'context_compacted';

function isFreshPhase1RecoveryFailure(
  failureReason: ReportRetryFailureReason,
): boolean {
  return failureReason !== 'provider_error';
}

function buildReportPhaseRecoveryMetadata(
  failureReasons: ReadonlySet<ReportRetryFailureReason>,
): ReportPhaseRecoveryMetadata {
  const reasons = [...failureReasons];
  return {
    requiresFreshPhase1: reasons.some(isFreshPhase1RecoveryFailure),
    failureReasons: reasons,
  };
}

interface ReportRetryableFailure {
  readonly failureReason: ReportRetryFailureReason;
  readonly errorMessage: string;
}

/** Execute one report attempt and preserve terminal provider failures before applying report validation or retry policy. */
async function runSingleReportAttempt(
  step: WorkflowStep,
  instruction: string,
  options: RunAgentOptions,
  ctx: ReportPhaseRunnerContext,
  phaseExecutionId: string | undefined,
  validateReportContent: ReportContentValidator | undefined,
): Promise<ReportAttemptResult> {
  let didEmitPhaseStart = false;
  let resolvedPromptParts: PhasePromptParts | undefined;
  let reportToolCallError: ReportPhaseToolCallError | undefined;
  const attemptProviderInfo = resolveReportAttemptProviderInfo(step, options, ctx);
  const allowedTools = new Set(reportPhaseEventTools(attemptProviderInfo.provider));
  const matchByKindOnly = reportPhaseToolsMatchByKindOnly(attemptProviderInfo.provider);
  const allowedCalls = new Map<string, string>();
  let compactionDetected = false;
  let compactionSessionId: string | undefined;
  const classifyAttemptFailure = (result: AgentResponse): ReportRetryableFailure | undefined => {
    const responseSessionId = result.sessionId ?? options.sessionId;
    const compactionMatchesResponse = compactionSessionId === undefined
      || compactionSessionId === responseSessionId;
    const outputFailure = classifyRetryableFailure(step, result, validateReportContent);
    if (result.status === 'done' && compactionDetected && compactionMatchesResponse
      && (validateReportContent === undefined || outputFailure !== undefined)) {
      return {
        failureReason: 'context_compacted',
        errorMessage: buildRetryableFailureEventError('context_compacted'),
      };
    }
    return outputFailure;
  };
  const emitPhaseStart = (): void => {
    if (didEmitPhaseStart || resolvedPromptParts === undefined) return;
    didEmitPhaseStart = true;
    ctx.onPhaseStart?.(step, 2, 'report', instruction, resolvedPromptParts, phaseExecutionId, ctx.iteration);
  };
  const callOptions: RunAgentOptions = {
    ...options,
    onPromptResolved: (promptParts) => {
      resolvedPromptParts = promptParts;
      if (options.validateSessionForDispatch === undefined) emitPhaseStart();
    },
    onDispatch: (permissionMode) => {
      options.onDispatch?.(permissionMode);
      emitPhaseStart();
    },
    onStream: (event) => {
      if (event.type === 'context_compacted') {
        compactionDetected = true;
        compactionSessionId = event.data.sessionId;
      }
      const detected = detectReportPhaseToolCall(event, allowedTools, allowedCalls, matchByKindOnly);
      if (detected !== undefined) {
        reportToolCallError ??= detected;
        throw reportToolCallError;
      }
      if (reportToolCallError !== undefined) {
        throw reportToolCallError;
      }

      const streamCallback = options.onStream ?? ctx.onStream;
      streamCallback?.(event);
    },
  };

  let response: AgentResponse;
  let classifiedFailure: ReportRetryableFailure | undefined;
  let didClassifySpanOutcome = false;
  let didRecordProviderAttempt = false;
  let providerResponse: AgentResponse | undefined;
  try {
    response = await runWithPhaseSpan({
      enabled: ctx.observabilityEnabled === true,
      runId: ctx.observabilityRunId,
      workflowName: ctx.workflowName,
      step,
      iteration: ctx.iteration,
      phase: 2,
      phaseName: 'report',
      instruction,
      phaseExecutionId,
      workflowStack: ctx.getCurrentWorkflowStack?.(),
      sanitizeText: ctx.sanitizeObservabilityText,
      providerInfo: attemptProviderInfo,
      getPromptParts: () => resolvedPromptParts,
    }, async () => {
      const result = await executeAgent(step.persona, instruction, callOptions);
      providerResponse = result;
      return result;
    }, (result) => {
      didClassifySpanOutcome = true;
      classifiedFailure = classifyAttemptFailure(result);
      return buildReportAttemptSpanOutcome(
        result,
        reportToolCallError,
        classifiedFailure,
      );
    }, (error) => error instanceof SessionDiscardedBeforeDispatch ? { status: 'cancelled' } : undefined);
    emitPhaseStart();
    if (!didClassifySpanOutcome) {
      classifiedFailure = classifyAttemptFailure(response);
    }
    didRecordProviderAttempt = true;
    ctx.onProviderAttempt?.(
      attemptProviderInfo,
      response.status === 'done'
        && reportToolCallError === undefined
        && classifiedFailure === undefined,
      response.providerUsage,
    );
    if (!didEmitPhaseStart) {
      throw new Error(`Missing prompt parts for phase start: ${step.name}:2`);
    }
  } catch (error) {
    if (error instanceof SessionDiscardedBeforeDispatch) throw error;
    emitPhaseStart();
    if (!didRecordProviderAttempt) {
      didRecordProviderAttempt = true;
      ctx.onProviderAttempt?.(
        attemptProviderInfo,
        false,
        providerResponse?.providerUsage,
      );
    }
    if (error instanceof ReportPhaseToolCallError) {
      ctx.onPhaseComplete?.(step, 2, 'report', '', 'error', error.message, phaseExecutionId, ctx.iteration);
      return { kind: 'retryable_failure', errorMessage: error.message, failureReason: 'tool_call' };
    }

    const errorMsg = error instanceof Error ? error.message : String(error);
    if (didEmitPhaseStart) {
      ctx.onPhaseComplete?.(step, 2, 'report', '', 'error', errorMsg, phaseExecutionId, ctx.iteration);
    }
    throw error;
  }

  if (reportToolCallError !== undefined) {
    ctx.onPhaseComplete?.(step, 2, 'report', '', 'error', reportToolCallError.message, phaseExecutionId, ctx.iteration);
    return { kind: 'retryable_failure', errorMessage: reportToolCallError.message, failureReason: 'tool_call' };
  }

  if (response.status === 'blocked') {
    ctx.onPhaseComplete?.(step, 2, 'report', response.content, response.status, undefined, phaseExecutionId, ctx.iteration);
    return { kind: 'blocked', response, providerInfo: attemptProviderInfo };
  }

  if (response.status === 'rate_limited' || response.errorKind === 'rate_limit') {
    const errorMessage = resolveAgentErrorMessage(response.errorKind, response.error || response.content);
    ctx.onPhaseComplete?.(step, 2, 'report', '', response.status, buildProviderErrorEventMessage(response), phaseExecutionId, ctx.iteration);
    return {
      kind: 'rate_limited',
      providerInfo: attemptProviderInfo,
      response: {
        ...response,
        status: 'rate_limited',
        content: '',
        error: errorMessage,
      },
    };
  }

  if (response.status !== 'done' && isNonRetryableReportFailure(response.failureCategory)) {
    const errorMessage = resolveAgentErrorMessage(response.errorKind, response.error || response.content);
    ctx.onPhaseComplete?.(step, 2, 'report', '', response.status, buildProviderErrorEventMessage(response), phaseExecutionId, ctx.iteration);
    return {
      kind: 'non_retryable_failure',
      response,
      providerInfo: attemptProviderInfo,
      errorMessage,
    };
  }

  if (response.status !== 'done') {
    const fallbackMessage = response.error || response.content || 'Unknown error';
    const errorMessage = resolveAgentErrorMessage(response.errorKind, fallbackMessage);
    const diagnostic = buildProviderErrorEventMessage(response);
    ctx.onPhaseComplete?.(
      step,
      2,
      'report',
      '',
      response.status,
      diagnostic,
      phaseExecutionId,
      ctx.iteration,
    );
    return {
      kind: 'retryable_failure',
      errorMessage,
      failureReason: 'provider_error',
      errorKind: response.errorKind,
      diagnostic,
    };
  }

  const finalReportContent = response.content.trim();
  if (classifiedFailure !== undefined) {
    ctx.onPhaseComplete?.(
      step,
      2,
      'report',
      '',
      'error',
      classifiedFailure.errorMessage,
      phaseExecutionId,
      ctx.iteration,
    );
    return {
      kind: 'retryable_failure',
      errorMessage: classifiedFailure.errorMessage,
      failureReason: classifiedFailure.failureReason,
    };
  }

  ctx.onPhaseComplete?.(step, 2, 'report', finalReportContent, response.status, undefined, phaseExecutionId, ctx.iteration);
  return {
    kind: 'success',
    content: finalReportContent,
    response,
    attemptIdentity: buildReportAttemptIdentity(step, options, response, ctx),
  };
}

function buildReportAttemptSpanOutcome(
  result: AgentResponse,
  reportToolCallError: ReportPhaseToolCallError | undefined,
  retryableFailure: ReportRetryableFailure | undefined,
) {
  if (reportToolCallError !== undefined) {
    return {
      status: 'error',
      content: '',
      error: reportToolCallError.message,
      providerUsage: result.providerUsage,
    };
  }

  if (retryableFailure !== undefined) {
    return {
      status: 'error',
      content: '',
      error: retryableFailure.errorMessage,
      providerUsage: result.providerUsage,
    };
  }

  if (result.status === 'error' || result.status === 'rate_limited' || result.errorKind === 'rate_limit') {
    return {
      status: result.status,
      content: '',
      error: buildProviderErrorEventMessage(result),
      providerUsage: result.providerUsage,
    };
  }

  return {
    status: result.status,
    content: result.content,
    error: result.error,
    providerUsage: result.providerUsage,
  };
}

function isNonRetryableReportFailure(category: AgentResponse['failureCategory']): boolean {
  return category === AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR
    || isSessionResumeFailureCategory(category);
}

/** Classify report failures for retry without treating blocked, rate-limited or terminal session/auth responses as retryable. */
function classifyRetryableFailure(
  step: WorkflowStep,
  response: AgentResponse,
  validateReportContent: ReportContentValidator | undefined,
): ReportRetryableFailure | undefined {
  if (response.status === 'blocked' || response.status === 'rate_limited' || response.errorKind === 'rate_limit') {
    return undefined;
  }
  if (response.status !== 'done') {
    if (isNonRetryableReportFailure(response.failureCategory)) {
      return undefined;
    }
    return {
      failureReason: 'provider_error',
      errorMessage: buildProviderErrorEventMessage(response),
    };
  }
  const finalReportContent = response.content.trim();
  if (finalReportContent.length === 0) {
    return {
      failureReason: 'empty_output',
      errorMessage: buildRetryableFailureEventError('empty_output'),
    };
  }
  const validation = validateReportContent?.(finalReportContent);
  if (validation !== undefined && !validation.valid) {
    return {
      failureReason: 'invalid_output',
      errorMessage: buildRetryableFailureEventError('invalid_output'),
    };
  }
  return undefined;
}

function throwNonRetryableReportFailure(
  fileName: string,
  failure: Extract<ReportAttemptResult, { kind: 'non_retryable_failure' }>,
): never {
  throw new ReportPhaseGenerationError(
    `Report phase failed for ${fileName}: ${failure.errorMessage}`,
    'provider_error',
    {
      requiresFreshPhase1: false,
      failureReasons: ['provider_error'],
    },
    failure.response.failureCategory,
    failure.errorMessage,
  );
}

function buildReportAttemptIdentity(
  step: WorkflowStep,
  options: RunAgentOptions,
  response: AgentResponse,
  ctx: ReportPhaseRunnerContext,
): ReportAttemptIdentity {
  const providerInfo = resolveReportAttemptProviderInfo(step, options, ctx);
  const primaryProviderInfo = ctx.resolveStepProviderModel(step);
  const primarySessionKey = ctx.resolveSessionKey(step);
  const isPrimaryTarget = providerInfo.provider === primaryProviderInfo.provider
    && providerInfo.model === primaryProviderInfo.model;
  return {
    providerInfo,
    sessionKey: isPrimaryTarget
      ? primarySessionKey
      : buildSessionKey(step, {
        provider: providerInfo.provider,
        model: providerInfo.model,
        mcpServerIdentity: options.mcpServerIdentity,
      }),
    sessionId: response.sessionId ?? options.sessionId,
    // A fresh DSH report session is isolated from the Phase 1 session by design;
    // other providers keep their existing retry recovery (replace/clear the
    // saved session when a fresh attempt succeeds).
    wouldOverwritePrimarySession: isPrimaryTarget
      && providerRequiresIsolatedReportSession(providerInfo.provider),
    agentOptions: Object.freeze({ ...options }),
  };
}

function buildRetryableFailureEventError(
  failureReason: Exclude<ReportRetryFailureReason, 'provider_error'>,
): string {
  if (failureReason === 'empty_output') {
    return 'Report output is empty';
  }
  if (failureReason === 'tool_call') {
    return 'Report phase emitted a tool call';
  }
  if (failureReason === 'context_compacted') {
    return 'Report phase context was compacted';
  }
  return 'Report output failed deterministic validation';
}

const MAX_PROVIDER_ERROR_MESSAGE_CHARS = 300;
const HOME_DIRECTORY_USER_REGEX = /((?:(["'])|(?<![\w+./\\-]))(?:(?:file:\/\/)?\/(?:Users|home)\/|(?:[A-Za-z]:)?\\{1,2}Users\\{1,2}))([^/\\\r\n\u2028\u2029"'<>]+)/g;
const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// A UUID distinguishes a colon-separated diagnostic field from ordinary text.
const DIAGNOSTIC_FIELD_REGEX = new RegExp(
  String.raw`(?<![ \t])[ \t]+[A-Za-z_][\w.-]*(?:=|:[ \t]+(?=${UUID_PATTERN}(?![\w-])))`, 'i',
);
const BARE_AUTH_CREDENTIAL_REGEX = /(\b(Bearer|Basic)[ \t]+)([A-Za-z0-9._~+/-]+=*)/gi;
// A recognized home path can have a long suffix that resembles Base64.
const LONG_BASE64_WITH_SLASH_REGEX = /(?<![\w+./\\-]|\/(?:Users|home)\/<user>)(?=[A-Za-z0-9+/]{32})[A-Za-z0-9+]*\/[A-Za-z0-9+/]*={0,2}(?![\w+/\\=-]|\.\w)/g;
// A long run of letters and digits is treated as a credential here. This is too broad for the
// shared sanitizer (it would hide commit hashes in every log), but fits a short diagnostic.
const LONG_TOKEN_LIKE_REGEX = /[A-Za-z0-9_+-]{32,}=*/g;
// A UUID is a request or session ID that a provider asks for in a support request.
const UUID_REGEX = new RegExp(`^${UUID_PATTERN}$`, 'i');

function hasLettersAndDigits(value: string): boolean {
  return /[A-Za-z]/.test(value) && /\d/.test(value);
}

/**
 * Event and log message for a provider error: status, failure category, and the provider's
 * error text with credentials and home directory user names redacted, on one line, bounded.
 * Never the response content.
 */
function buildProviderErrorEventMessage(response: AgentResponse): string {
  const category = response.failureCategory === undefined ? '' : ` (${response.failureCategory})`;
  const redacted = (response.error ?? '')
    .replace(BARE_AUTH_CREDENTIAL_REGEX, (match, prefix: string, scheme: string, value: string) => (
      scheme.toLowerCase() === 'bearer' || Buffer.from(value, 'base64').includes(':')
        ? prefix + REDACTED_VALUE
        : match
    ))
    .replace(HOME_DIRECTORY_USER_REGEX, (_match, prefix: string, quote: string | undefined, userSegment: string) => {
      const field = quote === undefined ? DIAGNOSTIC_FIELD_REGEX.exec(userSegment) : null;
      const trailingFields = field === null ? '' : userSegment.slice(field.index);
      return `${prefix}<user>${trailingFields}`;
    })
    .replace(LONG_BASE64_WITH_SLASH_REGEX, (run) => hasLettersAndDigits(run) ? REDACTED_VALUE : run);
  const text = sanitizeSensitiveText(redacted)
    .replace(LONG_TOKEN_LIKE_REGEX, (run) => (
      hasLettersAndDigits(run) && !UUID_REGEX.test(run) ? REDACTED_VALUE : run
    ))
    .replace(/\s+/g, ' ')
    .trim();
  const detail = text.length === 0 ? '' : `: ${text}`;
  const message = `Report phase provider returned status "${response.status}"${category}${detail}`;
  return message.length > MAX_PROVIDER_ERROR_MESSAGE_CHARS
    ? `${message.slice(0, MAX_PROVIDER_ERROR_MESSAGE_CHARS - 1)}…`
    : message;
}

function resolveReportAttemptProviderInfo(
  step: WorkflowStep,
  options: RunAgentOptions,
  ctx: ReportPhaseRunnerContext,
): StepProviderInfo {
  if (options.resolvedExecution !== undefined) {
    return {
      provider: options.resolvedExecution.provider,
      model: options.resolvedExecution.model,
      providerOptions: options.resolvedExecution.providerOptions,
    };
  }
  const providerInfo = ctx.resolveStepProviderModel(step);
  const fallbackProviderInfo = ctx.resolveReportFallbackProviderModel();
  if (
    fallbackProviderInfo?.provider !== undefined
    && options.resolvedProvider === fallbackProviderInfo.provider
    && providerInfo.provider !== fallbackProviderInfo.provider
  ) {
    return {
      ...fallbackProviderInfo,
      model: options.resolvedModel ?? fallbackProviderInfo.model,
      ...(options.resolvedProviderOptions != null
        ? { providerOptions: options.resolvedProviderOptions }
        : {}),
    };
  }
  if (options.resolvedProvider !== undefined || options.resolvedModel !== undefined) {
    return {
      ...providerInfo,
      provider: options.resolvedProvider ?? providerInfo.provider,
      model: options.resolvedModel ?? providerInfo.model,
      ...(options.resolvedProviderOptions != null
        ? { providerOptions: options.resolvedProviderOptions }
        : {}),
    };
  }

  return providerInfo;
}
