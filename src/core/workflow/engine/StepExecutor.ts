import { reportInputEntries } from '../../models/workflow-report-input.js';
import { maskMachineCheckPolicyIds } from '../machine-checks/directives.js';
import { withPhase1RecoveryInformation } from '../../../shared/prompts/progress-notes.js';
import type { Phase1RecoveryResponse, Phase1RecoveryState } from '../phase1-recovery-result.js';
import { machineCheckDisplayResolver, prepareMachineCheckReviewResults } from '../machine-checks/review-results.js';
/**
 * Executes a single workflow step through the 3-phase model.
 *
 * Phase 1: Main agent execution (with tools)
 * Phase 2: Report output (Write-only, optional)
 * Phase 3: Status judgment (no tools, optional)
 */

import { existsSync, writeFileSync } from 'node:fs';
import { redactExecutionSecrets } from '../../../shared/utils/execution-secrets.js';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { renderPhaseContext, stripPhaseContext } from '../../../shared/prompts/phase-context.js';
import type {
  AgentWorkflowStep,
  WorkflowStep,
  WorkflowState,
  AgentResponse,
  Language,
  FallbackContext,
  WorkflowConfig,
  WorkflowWideRule,
  WorkflowResumePointEntry,
  CompanionReviewMode,
  NormalOrTeamLeaderWorkflowStep,
  ResolvedFacetPool,
  ResolvedFacetContent,
} from '../../models/types.js';
import { getAllParallelSubSteps, isNormalOrTeamLeaderWorkflowStep } from '../../models/types.js';
import type {
  PhaseName,
  PhasePromptParts,
  JudgeStageEntry,
  RuntimeStepResolution,
  StepProviderInfo,
  StepRunResult,
  WorkflowEngineOptions,
  WorkflowStepExecutionEventContext,
} from '../types.js';
import type { ProviderUsageSnapshot } from '../../models/response.js';
import { runAgent } from '../../../agents/runner.js';
import {
  executeStructuredAgent,
  executeStructuredTextAgent,
  requireStructuredAgentProvider,
  StructuredAgentResponseError,
} from '../../../agents/structured-caller/transport.js';
import { InstructionBuilder } from '../instruction/InstructionBuilder.js';
import { extractReportReferences } from '../instruction/report-reference.js';
import { getReportFiles } from '../output-contract-files.js';
import { classifyReportRelativePath } from '../../models/reserved-report-names.js';
import type { DeclaredReportInputs, InjectedReport, Phase1ReportInputs, PreparedStepInstruction, ReportReferenceObserver } from '../instruction/prepared-instruction.js';
import { Phase1ReportInputTracker } from '../instruction/report-inputs.js';
import type {
  DynamicFacetSelectionContext,
  DynamicFacetSelectorCoordinator,
} from '../dynamic-facets/dynamicFacetSelectorCoordinator.js';
import {
  runReportPhase,
  ReportPhaseGenerationError,
} from '../phase-runner.js';
import { RuleDetectionExhaustedError } from '../evaluation/RuleDetectionExhaustedError.js';
import type {
  BasePhaseRunnerContext,
  StatusJudgmentPhaseContext,
} from '../phase-runner.js';
import { buildSessionKey } from '../session-key.js';
import { incrementStepIteration, getPreviousOutput } from './state-manager.js';
import { createLogger, getErrorMessage, slugify } from '../../../shared/utils/index.js';
import { safeExternalErrorMessage } from '../../../shared/utils/safeExternalErrorMessage.js';
import type { OptionsBuilder } from './OptionsBuilder.js';
import type { RunPaths } from '../run/run-paths.js';
import { resolveReportDirectory } from '../run/run-paths.js';
import { buildResumeReportConsumerKeyFromStack } from '../run/resume-report-consumer.js';
import { waitForStepDelay } from './step-delay.js';
import { parseStructuredOutputObject } from '../../../agents/structured-caller/shared.js';
import {
  assertProviderResolvedForCapabilitySensitiveOptions,
} from './engine-provider-options.js';
import {
  StructuredOutputSchemaError,
  StructuredOutputValueValidationError,
  validateStructuredOutputAgainstSchema,
} from './structured-output-schema-validator.js';
import {
  providerSupportsStructuredOutput,
} from '../../../infra/providers/provider-capabilities.js';
import {
  AGENT_FAILURE_CATEGORIES,
  createAgentFailureError,
  createProviderStreamParseError,
  isSessionResumeFailureCategory,
} from '../../../shared/types/agent-failure.js';
import { buildStructuredJsonSchemaInstruction } from '../../../shared/prompts/index.js';
import type {
  StructuredOutputFailureReason,
  StructuredOutputNormalizerRegistry,
} from './structured-output-normalizer.js';
import { compactSessionBeforePhase1 } from './session-compaction.js';
import {
  discardPersonaSession,
  invalidateExpectedPersonaSession,
  invalidatePersonaSessionIfExpected,
  type SessionDiscardCallback,
  type SessionDiscardPredicate,
} from './session-invalidation.js';
import type { InstructionBuildTransaction } from './instruction-build-transaction.js';
import { evaluatePostExecutionRules } from './post-execution-rule-evaluator.js';
import type { PullRequestContext } from '../pr-context.js';
import type { TaskReviewScope } from '../review-scope.js';
import { composeRecoveryInstruction } from '../progress-notes.js';
import { requireWorkflowResumeStackSnapshot } from '../run/resume-point.js';
import {
  completeObservedPhase1Attempt,
  executeObservedPhase1Attempt,
  PHASE1_EMPTY_OUTPUT_ERROR,
  phase1SessionRetryPolicy,
  runPhase1WithEmptyRecovery,
  type Phase1Attempt,
  type Phase1EmptyRecoveryResult,
  type Phase1ResumeRetryValidation,
} from './phase1-empty-recovery.js';
import { buildCompanionInstructionContext } from '../companion/instruction-context.js';
import { runCompanionFixPolicy } from '../companion/fix-policy.js';
import type { CompanionFollowUpResult } from '../companion/fix-loop.js';
import {
  CompanionStepRuntime,
  type CompanionDiffBaseline,
} from '../companion/step-runtime.js';
import type { CompanionAgentPurpose } from '../companion/review-runner.js';
import type { RunAgentOptions } from '../../../agents/types.js';
import { isAbortError } from '../companion/abort.js';
import {
  DEFAULT_COMPANION_FIX_POLICY,
  type CompanionFixPolicy,
} from '../../models/companion-types.js';
import {
  buildCompletionRetryJudgePrompt,
  formatCompletionRetryDiagnostic,
  parseCompletionRetryDecision,
  runCompletionRetryEpisode,
  COMPLETION_RETRY_JUDGE_NAME,
  type CompletionRetryDiagnostic,
} from '../completion-retry.js';
import { buildCompletionRetryJudgeStep } from '../completion-retry-judge-step.js';
import { collectCompletionRetryEvidence } from '../completion-retry-evidence.js';
import { runWithCompletionRetryJudgeSpan } from '../observability/workflowSpans.js';
import {
  fallbackContextForOperation,
  reviewerOperationOrigin,
} from './fallback-operation.js';
import {
  StructuredOutputFinalizationError,
  type StructuredOutputFinalizationOrigin,
} from '../structured-output-finalization-error.js';
import type {
  LiveInterventionChannel,
  PreparedLiveInterventionDelivery,
} from '../live-intervention/types.js';
import { createLiveInterventionDeliveryCommitter } from '../live-intervention/delivery.js';
import { resolveLiveInterventionPrompt } from '../live-intervention/prompt.js';
import {
  Phase1ExecutionLog,
  savePhase1ExecutionLog,
  type Phase1ExecutionLogReference,
} from '../phase1-execution-log.js';
import { runQualityGates } from '../quality-gates/qualityGateRunner.js';
import { SessionDiscardedBeforeDispatch } from '../../../shared/types/session-dispatch.js';
import type { CommandQualityGateEvidence, QualityGateRunResult, RunQualityGatesOptions } from '../quality-gates/types.js';

const log = createLogger('step-executor');

function emitCompanionReviewSkippedSafely(
  emitEvent: StepExecutorDeps['emitEvent'],
  payload: Record<string, unknown>,
): void {
  try {
    emitEvent('companion:review_skipped', payload);
  } catch (error) {
    log.warn('Companion skip audit could not be emitted; continuing workflow', {
      error: safeExternalErrorMessage(error),
    });
  }
}

function requireActiveCompanionState(
  state: WorkflowState,
  stepName: string,
): NonNullable<WorkflowState['companion']> {
  if (state.companion === undefined) {
    throw new Error(`Missing companion workflow state for active step "${stepName}"`);
  }
  return state.companion;
}

function buildCompanionExecutionUnitKey(input: {
  readonly stepName: string;
  readonly agentName: string;
  readonly purpose: CompanionAgentPurpose;
  readonly callSequence: number;
}): string {
  return JSON.stringify([
    'companion',
    input.stepName,
    input.agentName,
    input.purpose,
    input.callSequence,
  ]);
}

export interface StepExecutorDeps {
  readonly onSessionDiscard?: SessionDiscardCallback;
  readonly isSessionDiscarded?: SessionDiscardPredicate;
  readonly goalSpecificationPaths?: readonly string[];
  readonly stagedQuintReplay?: WorkflowEngineOptions['stagedQuintReplay'];
  readonly reportReferenceObserver?: ReportReferenceObserver;
  readonly optionsBuilder: OptionsBuilder;
  readonly getCwd: () => string;
  readonly getProjectCwd: () => string;
  readonly getReportDir: () => string;
  readonly getRunPaths: () => RunPaths;
  readonly reportGenerationIndex?: import('../report-generation-index.js').ReportGenerationIndex;
  readonly isResumedReportInputStep?: (step: WorkflowStep, occurrence: number) => boolean;
  readonly getFailureDir: () => string;
  readonly getLanguage: () => Language | undefined;
  readonly getInteractive: () => boolean;
  readonly getWorkflowSteps: () => ReadonlyArray<{
    name: string;
    description?: string;
    instruction?: string;
    inputReports?: WorkflowStep['inputReports'];
    parallel?: WorkflowStep['parallel'];
  }>;
  readonly getWorkflowName: () => string;
  readonly getTask: () => string;
  readonly getWorkflowAssignment?: (step: WorkflowStep) => import('../workflow-prompt-context.js').WorkflowAssignment | undefined;
  readonly getWorkflowRules: () => readonly WorkflowWideRule[] | undefined;
  readonly getWorkflowCallVars?: () => Readonly<Record<string, string | number | boolean>> | undefined;
  readonly resolveDeclaredReportInputs: (
    step: Pick<WorkflowStep, 'name' | 'inputReports'>,
    state: WorkflowState,
    reportDir: string,
  ) => DeclaredReportInputs | undefined;
  readonly getInheritedReportInputs: () => DeclaredReportInputs | undefined;
  readonly getRetryNote: () => string | undefined;
  readonly getPrContext?: () => PullRequestContext | undefined;
  /** Changed file set for this task. Recomputed per instruction build (the working tree moves). */
  readonly getReviewScope: () => TaskReviewScope;
  readonly machineCheckAttempts?: import('../machine-checks/attempts.js').MachineCheckAttemptTracker;
  readonly machineCheckEvidence?: import('../../models/machine-check-types.js').MachineCheckEvidence[];
  readonly getObservabilityRunId?: () => string | undefined;
  readonly observabilityEnabled?: () => boolean;
  readonly sanitizeObservabilityText?: (text: string) => string;
  readonly getCurrentWorkflowStack?: () => WorkflowResumePointEntry[] | undefined;
  readonly structuredOutputNormalizers: StructuredOutputNormalizerRegistry;
  readonly abortSignal?: AbortSignal;
  readonly getAbortSignal?: () => AbortSignal | undefined;
  readonly runWithoutInactivityTimeout?: RunQualityGatesOptions['runWithoutInactivityTimeout'];
  readonly executionProvider: WorkflowEngineOptions['provider'];
  readonly executionModel: WorkflowEngineOptions['model'];
  readonly internalAgentSeats?: import('../../models/config-types.js').InternalAgentSeats;
  readonly emitEvent: (event: string, ...args: unknown[]) => void;
  /** 実行ループ外の合成ステップの LLM 呼び出しを usage-events へ記録する。 */
  readonly recordSynthesizedAgentUsage: (
    stepName: string,
    providerInfo: StepProviderInfo,
    success: boolean,
    usage: ProviderUsageSnapshot | undefined,
  ) => void;
  readonly getRunId: () => string;
  readonly getRunPathNamespace: () => readonly string[];
  readonly companionEnabled: boolean;
  readonly companionReviewMode: CompanionReviewMode;
  readonly companionFixPolicy?: CompanionFixPolicy;
  readonly companionDefinitions?: WorkflowConfig['companions'];
  readonly companionProviders?: WorkflowEngineOptions['companionProviders'];
  readonly companionSelectorProvider?: WorkflowEngineOptions['selectorProvider'];
  readonly companionDiffReader?: WorkflowEngineOptions['companionDiffReader'];
  readonly onPhaseStart?: (
    step: WorkflowStep,
    phase: 1 | 2 | 3,
    phaseName: PhaseName,
    instruction: string,
    promptParts: PhasePromptParts,
    phaseExecutionId?: string,
    iteration?: number,
  ) => void;
  readonly onPhaseComplete?: (
    step: WorkflowStep,
    phase: 1 | 2 | 3,
    phaseName: PhaseName,
    content: string,
    status: string,
    error?: string,
    phaseExecutionId?: string,
    iteration?: number,
  ) => void;
  readonly onJudgeStage?: (
    step: WorkflowStep,
    phase: 3,
    phaseName: 'judge',
    entry: JudgeStageEntry,
    phaseExecutionId?: string,
    iteration?: number,
  ) => void;
  readonly dynamicFacetSelectorCoordinator?: DynamicFacetSelectorCoordinator;
  readonly getFacetPool?: (name: string) => ResolvedFacetPool | undefined;
  readonly liveIntervention?: LiveInterventionChannel;
}

/**
 * 通常 agent ステップを実行前に確定した結果。RunLoop の観測イベント、
 * StepExecutor、provider がこの同じ値を共有する。
 */
export interface PreparedNormalStepExecution {
  readonly executableStep: AgentWorkflowStep;
  readonly phase1Instruction: string;
  readonly instructionWithoutLiveIntervention: string;
  readonly injectedReports: readonly InjectedReport[];
  readonly declaredReports?: readonly InjectedReport[];
  readonly requiredReferenceContents?: readonly string[];
  readonly reportInputs?: Phase1ReportInputs;
  readonly reviewScope: TaskReviewScope;
  readonly priorStepResponseText?: string;
  readonly stepIteration: number;
  readonly liveInterventionDelivery?: PreparedLiveInterventionDelivery;
}

interface StructuredOutputNormalizationResult {
  readonly response: AgentResponse;
  readonly invalidDetail?: string;
  readonly invalidKind?: 'model_output' | 'schema_config';
  readonly invalidIssues?: readonly {
    readonly path: string;
    readonly keyword: string;
    readonly message: string;
  }[];
}

export class StepExecutor {
  private static isProviderStreamParseFailure(response: AgentResponse): boolean {
    return response.failureCategory === AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR;
  }

  private readonly structuredOutputNormalizers: StructuredOutputNormalizerRegistry;

  constructor(
    private readonly deps: StepExecutorDeps,
  ) {
    this.structuredOutputNormalizers = deps.structuredOutputNormalizers;
  }

  private resolveAbortSignal(): AbortSignal | undefined {
    return this.deps.getAbortSignal?.() ?? this.deps.abortSignal;
  }

  private static buildTimestamp(): string {
    return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  }

  private static buildSnapshotFileName(
    stepName: string,
    stepIteration: number,
    timestamp: string,
  ): string {
    const safeStepName = slugify(stepName) || 'step';
    return `${safeStepName}.${stepIteration}.${timestamp}.md`;
  }

  async completeReviewerResponse(input: {
    readonly step: AgentWorkflowStep;
    readonly originalInstruction: string;
    readonly getReviewRequirementsInstruction: () => string;
    readonly initialResponse: AgentResponse;
    readonly initialResponseSessionDiscarded?: true;
    readonly isSessionDiscarded: (sessionId: string) => boolean;
    readonly onResponseDiscarded?: (response: AgentResponse) => void;
    readonly signal: AbortSignal | undefined;
    readonly hasPendingIntervention?: () => boolean;
    readonly executeRetry: (
      instruction: string,
      sessionId: string | undefined,
    ) => Promise<Phase1RecoveryResponse>;
  }): Promise<{
    readonly response: AgentResponse;
    readonly reviewerSessionId: string | undefined;
    readonly responseSessionDiscarded?: true;
    readonly resumeRecoveryFailed?: true;
    readonly freshRetryFailure?: AgentResponse;
    readonly diagnostic?: CompletionRetryDiagnostic;
  }> {
    const config = input.step.completionRetry;
    if (config === undefined) {
      return {
        response: input.initialResponse,
        reviewerSessionId: input.initialResponse.sessionId,
      };
    }
    const workflowMeta = this.deps.optionsBuilder.buildWorkflowMeta(input.step);
    const language = this.deps.getLanguage() ?? 'en';
    const assignment = workflowMeta.context?.assignment;
    const phase1Context = assignment === undefined ? undefined : renderPhaseContext(assignment, 1, language).trimStart();
    const priorJudgeGapPaths = new Set<string>();
    const result = await runCompletionRetryEpisode({
      config,
      originalInstruction: input.originalInstruction,
      initialResponse: input.initialResponse,
      initialSessionId: input.initialResponse.sessionId,
      initialResponseSessionDiscarded: input.initialResponseSessionDiscarded,
      isSessionDiscarded: input.isSessionDiscarded,
      onResponseDiscarded: input.onResponseDiscarded,
      executeRetry: async ({ attemptIndex, instruction, sessionId }) => {
        this.deps.emitEvent('review_completion:retry:start', {
          step: input.step.name,
          attempt: attemptIndex,
        });
        try {
          const result = await input.executeRetry(instruction, sessionId);
          const response = result.response;
          this.deps.emitEvent('review_completion:retry:complete', {
            step: input.step.name,
            attempt: attemptIndex,
            status: response.status,
            ...(response.error === undefined ? {} : { error: response.error }),
          });
          return result;
        } catch (error) {
          this.deps.emitEvent('review_completion:retry:complete', {
            step: input.step.name,
            attempt: attemptIndex,
            status: 'error',
            error: getErrorMessage(error),
          });
          throw error;
        }
      },
      judge: async (reviewResponse, attemptIndex) => {
        const requirementsInstruction = input.getReviewRequirementsInstruction();
        const reviewRequirements = phase1Context !== undefined
          ? stripPhaseContext(requirementsInstruction, phase1Context)
          : requirementsInstruction;
        const judgeStep = buildCompletionRetryJudgeStep({
          reviewerStepName: input.step.name,
          internalAgentSeats: this.deps.internalAgentSeats,
        });
        const reviewScope = this.deps.getReviewScope();
        const prompt = buildCompletionRetryJudgePrompt({
          language: this.deps.getLanguage(),
          task: this.deps.getTask(),
          reviewerInstruction: reviewRequirements,
          reviewScope,
          evidence: collectCompletionRetryEvidence({
            cwd: this.deps.getCwd(),
            reviewScope,
            priorGapPaths: [...priorJudgeGapPaths],
          }),
          reviewResponse: reviewResponse.content,
        });
        let judgeProviderInfo: StepProviderInfo = { provider: undefined, model: undefined };
        let usageRecorded = false;
        try {
          judgeProviderInfo = this.deps.optionsBuilder.resolveStepProviderModel(judgeStep);
          const provider = requireStructuredAgentProvider(
            judgeProviderInfo.provider,
            COMPLETION_RETRY_JUDGE_NAME,
          );
          const judgeOptions = this.deps.optionsBuilder.buildAgentOptions(judgeStep);
          const judgeInstruction = assignment === undefined ? prompt.instruction : [
            renderPhaseContext(assignment, 3, language, false),
            prompt.instruction,
          ].join('\n\n');
          this.deps.emitEvent('review_completion:judge:start', {
            step: input.step.name,
            attempt: attemptIndex,
            provider,
            model: judgeProviderInfo.model,
          });
          const response = await runWithCompletionRetryJudgeSpan(
            {
              enabled: this.deps.observabilityEnabled?.() === true,
              runId: this.deps.getObservabilityRunId?.(),
              workflowName: this.deps.getWorkflowName(),
              reviewerStep: input.step.name,
              attempt: attemptIndex,
              providerInfo: judgeProviderInfo,
            },
            () => executeStructuredAgent(
              judgeInstruction,
              judgeStep.structuredOutput!.schema,
              {
                name: COMPLETION_RETRY_JUDGE_NAME,
                cwd: this.deps.getCwd(),
                projectCwd: this.deps.getProjectCwd(),
                systemPrompt: prompt.systemPrompt,
                language: this.deps.getLanguage(),
                workflowMeta,
                executionPhase: 3,
                abortSignal: input.signal,
                childProcessEnv: judgeOptions.childProcessEnv,
                failureDir: judgeOptions.failureDir,
                ...(judgeOptions.openCodeExternalDirectories === undefined
                  ? {}
                  : { openCodeExternalDirectories: judgeOptions.openCodeExternalDirectories }),
                onStream: judgeOptions.onStream,
                onActivity: judgeOptions.onActivity,
                mcpServers: judgeOptions.mcpServers,
                mcpAssignment: judgeOptions.mcpAssignment,
                mcpServerIdentity: judgeOptions.mcpServerIdentity,
                resolution: {
                  provider,
                  model: judgeProviderInfo.model,
                  providerOptions: judgeOptions.providerOptions,
                  permissionMode: judgeOptions.permissionMode,
                  permissionModeSource: judgeOptions.permissionMode === undefined ? 'synthetic' : 'explicit',
                },
              },
            ),
            (judgeResponse) => ({
              status: judgeResponse.status,
              gapCount: Array.isArray(judgeResponse.structuredOutput?.missing_paths)
                ? judgeResponse.structuredOutput.missing_paths.length
                : 0,
            }),
          );
          this.deps.recordSynthesizedAgentUsage(
            COMPLETION_RETRY_JUDGE_NAME,
            judgeProviderInfo,
            true,
            response.providerUsage,
          );
          usageRecorded = true;
          const decision = parseCompletionRetryDecision(response.structuredOutput);
          decision.missingObligations.forEach((gap) => priorJudgeGapPaths.add(gap.path));
          this.deps.emitEvent('review_completion:judge:complete', {
            step: input.step.name,
            attempt: attemptIndex,
            status: response.status,
            complete: decision.complete,
            gapCount: decision.missingObligations.length,
          });
          return decision;
        } catch (error) {
          if (!usageRecorded && judgeProviderInfo.provider !== undefined) {
            this.deps.recordSynthesizedAgentUsage(
              COMPLETION_RETRY_JUDGE_NAME,
              judgeProviderInfo,
              false,
              undefined,
            );
          }
          this.deps.emitEvent('review_completion:judge:complete', {
            step: input.step.name,
            attempt: attemptIndex,
            status: 'error',
            error: getErrorMessage(error),
          });
          throw error;
        }
      },
      isAbort: (error) => isAbortError(error) || input.signal?.aborted === true,
      hasPendingIntervention: input.hasPendingIntervention,
    });
    return {
      response: result.response,
      reviewerSessionId: result.reviewerSessionId,
      ...(result.responseSessionDiscarded === true ? { responseSessionDiscarded: true } : {}),
      ...(result.resumeRecoveryFailed === true ? { resumeRecoveryFailed: true } : {}),
      ...(result.freshRetryFailure === undefined ? {} : { freshRetryFailure: result.freshRetryFailure }),
      ...(result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic }),
    };
  }

  normalizeReviewerResponse(
    step: AgentWorkflowStep,
    response: AgentResponse,
    runtime?: RuntimeStepResolution,
  ): AgentResponse {
    return this.normalizeReviewerResponseWithOrigin(step, response, runtime, 'normal');
  }

  private normalizeReviewerResponseWithOrigin(
    step: AgentWorkflowStep,
    response: AgentResponse,
    runtime: RuntimeStepResolution | undefined,
    origin: StructuredOutputFinalizationOrigin,
  ): AgentResponse {
    const normalized = this.normalizeStructuredOutputWithDiagnostics(step, response, runtime);
    if (normalized.invalidDetail !== undefined) {
      throw new StructuredOutputFinalizationError(
        `Reviewer attempt for step "${step.name}" produced invalid structured_output: ${normalized.invalidDetail}`,
        origin,
      );
    }
    return normalized.response;
  }

  private finalizeObservedNormalAttempt(input: {
    readonly eventStep: WorkflowStep;
    readonly executableStep: AgentWorkflowStep;
    readonly iteration: number;
    readonly attempt: Phase1Attempt;
    readonly result: Phase1EmptyRecoveryResult;
    readonly runtime?: RuntimeStepResolution;
  },
  origin: StructuredOutputFinalizationOrigin,
  ): AgentResponse {
    const { response, requiresStructuredOutputFinalization } = input.result;
    let normalized: StructuredOutputNormalizationResult;
    try {
      normalized = requiresStructuredOutputFinalization
        ? this.normalizeStructuredOutputWithDiagnostics(input.executableStep, response, input.runtime)
        : { response };
    } catch (error) {
      completeObservedPhase1Attempt({
        eventStep: input.eventStep,
        iteration: input.iteration,
        attempt: input.attempt,
        response: {
          ...response,
          status: 'error',
          error: getErrorMessage(error),
        },
        onPhaseComplete: this.deps.onPhaseComplete,
      });
      throw error;
    }
    if (normalized.invalidDetail !== undefined) {
      const provider = this.deps.optionsBuilder
        .resolveStepProviderModel(input.executableStep, input.runtime)
        .provider;
      const error = new StructuredOutputFinalizationError(
        `Step "${input.executableStep.name}" requires structured_output for provider "${provider}": ${normalized.invalidDetail}`,
        origin,
      );
      completeObservedPhase1Attempt({
        eventStep: input.eventStep,
        iteration: input.iteration,
        attempt: input.attempt,
        response: { ...response, status: 'error', error: error.message },
        onPhaseComplete: this.deps.onPhaseComplete,
      });
      throw error;
    }
    completeObservedPhase1Attempt({
      eventStep: input.eventStep,
      iteration: input.iteration,
      attempt: input.attempt,
      response: normalized.response,
      onPhaseComplete: this.deps.onPhaseComplete,
    });
    return normalized.response;
  }

  private finalizeObservedLiveInterventionResponse(input: {
    readonly eventStep: WorkflowStep;
    readonly executableStep: AgentWorkflowStep;
    readonly iteration: number;
    readonly attempt: Phase1Attempt;
    readonly result: Phase1EmptyRecoveryResult;
    readonly runtime?: RuntimeStepResolution;
  }): AgentResponse {
    if (input.executableStep.completionRetry !== undefined) {
      return this.finalizeObservedReviewerAttemptWithOrigin(input, 'live_intervention');
    }
    return this.finalizeObservedNormalAttempt(input, 'live_intervention');
  }

  private finalizeObservedReviewerAttemptWithOrigin(input: {
    readonly eventStep: WorkflowStep;
    readonly executableStep: AgentWorkflowStep;
    readonly iteration: number;
    readonly attempt: Phase1Attempt;
    readonly result: Phase1EmptyRecoveryResult;
    readonly runtime?: RuntimeStepResolution;
    readonly recordUsage?: (success: boolean, usage: AgentResponse['providerUsage']) => void;
  }, origin: StructuredOutputFinalizationOrigin): AgentResponse {
    const { response, requiresStructuredOutputFinalization } = input.result;
    let normalized: AgentResponse;
    try {
      normalized = requiresStructuredOutputFinalization
        ? this.normalizeReviewerResponseWithOrigin(input.executableStep, response, input.runtime, origin)
        : response;
    } catch (error) {
      completeObservedPhase1Attempt({
        eventStep: input.eventStep,
        iteration: input.iteration,
        attempt: input.attempt,
        response: {
          ...response,
          status: 'error',
          error: getErrorMessage(error),
        },
        onPhaseComplete: this.deps.onPhaseComplete,
      });
      input.recordUsage?.(false, response.providerUsage);
      throw error;
    }
    completeObservedPhase1Attempt({
      eventStep: input.eventStep,
      iteration: input.iteration,
      attempt: input.attempt,
      response: normalized,
      onPhaseComplete: this.deps.onPhaseComplete,
    });
    input.recordUsage?.(normalized.status === 'done', normalized.providerUsage);
    return normalized;
  }

  finalizeObservedReviewerAttempt(input: {
    readonly eventStep: WorkflowStep;
    readonly executableStep: AgentWorkflowStep;
    readonly iteration: number;
    readonly attempt: Phase1Attempt;
    readonly result: Phase1EmptyRecoveryResult;
    readonly runtime?: RuntimeStepResolution;
    readonly recordUsage?: (success: boolean, usage: AgentResponse['providerUsage']) => void;
  }): AgentResponse {
    return this.finalizeObservedReviewerAttemptWithOrigin(input, 'normal');
  }

  async completeCompanionReview(input: {
    readonly phase1Instruction: string;
    /** Accumulated Phase 1 and follow-up instructions, excluding replaceable live history. */
    readonly phase1RecoveryInstruction: string;
    readonly eventStep: WorkflowStep;
    readonly executableStep: AgentWorkflowStep;
    readonly state: WorkflowState;
    readonly initialResponse: AgentResponse;
    readonly initialResponseSessionDiscarded?: true;
    /** The caller has already recorded the input and owns all follow-up usage. */
    readonly usageOwner?: 'caller';
    readonly agentOptions: RunAgentOptions;
    readonly runtime?: RuntimeStepResolution;
    readonly companionRuntime: CompanionStepRuntime | undefined;
    readonly providerInfo: StepProviderInfo;
    readonly nextSequence: () => number;
    readonly discardSession: (sessionId: string | undefined) => void;
    readonly resolveSessionId?: (sessionId: string | undefined) => string | undefined;
    readonly phase1ExecutionLog?: Phase1ExecutionLog;
    readonly phase1LogSource?: string;
    readonly onSingleFixSettled?: () => void;
    readonly abortSignal: AbortSignal | undefined;
    readonly afterPhase1Response?: (
      result: Phase1RecoveryResponse,
      recoveryInstruction: string,
      discardSession: (sessionId: string | undefined) => void,
    ) => Promise<CompanionFollowUpResult>;
    readonly recordUsage?: (
      success: boolean,
      usage: AgentResponse['providerUsage'],
    ) => void;
  }): Promise<Phase1RecoveryResponse> {
    const initialResponse = {
      response: input.initialResponse,
      ...(input.initialResponseSessionDiscarded === true ? { responseSessionDiscarded: true as const } : {}),
    };
    if (input.companionRuntime === undefined) return initialResponse;
    const fixPolicy = this.deps.companionFixPolicy ?? DEFAULT_COMPANION_FIX_POLICY;
    const recordUsage = input.recordUsage
      ?? ((success: boolean, usage: AgentResponse['providerUsage']) => {
        this.deps.recordSynthesizedAgentUsage(
          input.eventStep.name,
          input.providerInfo,
          success,
          usage,
        );
      });
    let phase1RecoveryInstruction = input.phase1RecoveryInstruction;
    const discardedSessionIds = new Set<string>();
    const hasDiscardedSession = (sessionId: string | undefined): boolean =>
      sessionId === undefined && (discardedSessionIds.size > 0 || input.initialResponseSessionDiscarded === true);
    const discardSession = (sessionId: string | undefined): void => {
      if (sessionId !== undefined && sessionId !== 'new') {
        discardedSessionIds.add(sessionId);
      }
      input.discardSession(sessionId);
    };
    const fixResult = await runCompanionFixPolicy({
      policy: fixPolicy,
      initialResponse: input.initialResponse,
      phase1Options: input.agentOptions,
      onResponseReplaced: input.usageOwner === 'caller' ? undefined : (response) => {
        recordUsage(response.status === 'done', response.providerUsage);
      },
      completeReview: ({ implementerResponse, followUpRound }) => (
        input.companionRuntime!.complete(input.state, implementerResponse, { followUpRound })
      ),
      executeFollowUp: async (attempt): Promise<CompanionFollowUpResult> => {
        input.companionRuntime!.beginFollowUpRound(attempt.sequence, attempt.findingCount);
        const promptResolvedAttempts = new Set<number>();
        const phaseAttempts = new Map<Phase1Attempt, Phase1Attempt>();
        const resolvePhaseAttempt = (recoveryAttempt: Phase1Attempt): Phase1Attempt => {
          const existing = phaseAttempts.get(recoveryAttempt);
          if (existing !== undefined) return existing;
          const created = {
            ...recoveryAttempt,
            sequence: input.nextSequence(),
            reason: recoveryAttempt.reason === 'initial'
              ? 'companion_fix' as const
              : recoveryAttempt.reason,
          };
          phaseAttempts.set(recoveryAttempt, created);
          return created;
        };
        phase1RecoveryInstruction = composeRecoveryInstruction(
          phase1RecoveryInstruction,
          this.buildPhase1FollowUpInstruction(attempt.instruction, attempt.options),
        );
        const followUpInstruction = this.appendLiveInterventionInstruction(phase1RecoveryInstruction, undefined);
        const recovery = await runPhase1WithEmptyRecovery({
          abortSignal: attempt.options.abortSignal,
          workflowMeta: attempt.options.workflowMeta,
          language: attempt.options.language,
          instruction: followUpInstruction,
          initialSessionId: attempt.sessionId,
          resolveSessionId: input.resolveSessionId,
          validateResumeRefusalRetry: (response) => this.validateResumeRefusalRetry(
            input.executableStep, response, input.runtime,
          ),
          recordAttemptResult: (response) => input.phase1ExecutionLog?.recordResult(response, input.phase1LogSource),
          executeObserved: async (recoveryAttempt, observe, finalizeResponse) => {
            const phaseAttempt = resolvePhaseAttempt(recoveryAttempt);
            try {
              const observed = await executeObservedPhase1Attempt({
                finalizeResponse,
                enabled: this.deps.observabilityEnabled?.() === true,
                runId: this.deps.getObservabilityRunId?.(),
                workflowName: this.deps.getWorkflowName(),
                eventStep: input.eventStep,
                spanStep: input.executableStep,
                iteration: input.state.iteration,
                attempt: phaseAttempt,
                workflowStack: this.deps.getCurrentWorkflowStack?.(),
                sanitizeText: this.deps.sanitizeObservabilityText,
                providerInfo: input.providerInfo,
                onPromptResolved: (prompt) => {
                  input.phase1ExecutionLog?.recordInstruction(phaseAttempt.reason, prompt, input.phase1LogSource);
                  promptResolvedAttempts.add(phaseAttempt.sequence);
                },
                onAttemptError: (error) => input.phase1ExecutionLog?.recordFailure(error, input.phase1LogSource),
                execute: (instruction, sessionId, onPromptResolved) => runAgent(
                  input.executableStep.persona,
                  instruction,
                  {
                    ...attempt.options,
                    progressNotesInstruction: input.phase1Instruction,
                    onStream: (event) => {
                      observe(event);
                      attempt.options.onStream?.(event);
                    },
                    progressNotesRecoveryInstruction: composeRecoveryInstruction(followUpInstruction, instruction),
                    sessionId,
                    validateSessionForDispatch: recoveryAttempt.validateSessionForDispatch,
                    sessionRetryPolicy: phase1SessionRetryPolicy(recoveryAttempt),
                    onPromptResolved,
                  },
                  recoveryAttempt.recoveryContext,
                ),
                onPhaseStart: this.deps.onPhaseStart,
                onPhaseCancelled: this.deps.onPhaseComplete,
              });
              return observed;
            } catch (error) {
              if (error instanceof SessionDiscardedBeforeDispatch) throw error;
              if (promptResolvedAttempts.has(phaseAttempt.sequence)) {
                completeObservedPhase1Attempt({
                  eventStep: input.eventStep,
                  iteration: input.state.iteration,
                  attempt: phaseAttempt,
                  response: {
                    persona: input.executableStep.persona ?? input.executableStep.name,
                    status: 'error',
                    content: '',
                    error: getErrorMessage(error),
                    timestamp: new Date(),
                  },
                  onPhaseComplete: this.deps.onPhaseComplete,
                });
              }
              recordUsage(false, undefined);
              throw error;
            }
          },
          discardSession,
          recordSupersededAttempt: (response, recoveryAttempt) => {
            const phaseAttempt = resolvePhaseAttempt(recoveryAttempt);
            if (promptResolvedAttempts.has(phaseAttempt.sequence)) {
              completeObservedPhase1Attempt({
                eventStep: input.eventStep,
                iteration: input.state.iteration,
                attempt: phaseAttempt,
                response,
                onPhaseComplete: this.deps.onPhaseComplete,
              });
            }
            recordUsage(response.status === 'done', response.providerUsage);
          },
        });
        const finalAttempt = resolvePhaseAttempt(recovery.finalAttempt);
        if (!promptResolvedAttempts.has(finalAttempt.sequence)) {
          throw new Error(
            `Missing prompt parts for companion fix: ${input.eventStep.name}:1:${finalAttempt.sequence}`,
          );
        }
        const afterPhase1Response = input.afterPhase1Response;
        let normalizedResponse: AgentResponse;
        if (input.executableStep.completionRetry !== undefined) {
          try {
            normalizedResponse = this.finalizeObservedReviewerAttempt({
              eventStep: input.eventStep,
              executableStep: input.executableStep,
              iteration: input.state.iteration,
              attempt: finalAttempt,
              result: recovery,
              runtime: input.runtime,
            });
          } catch (error) {
            recordUsage(false, recovery.response.providerUsage);
            throw error;
          }
        } else {
          const normalized = recovery.requiresStructuredOutputFinalization
            ? this.normalizeStructuredOutputWithDiagnostics(input.executableStep, recovery.response, input.runtime)
            : { response: recovery.response };
          if (normalized.invalidDetail !== undefined) {
            const error = new StructuredOutputFinalizationError(
              `Companion fix for step "${input.executableStep.name}" produced invalid structured_output: ${normalized.invalidDetail}`,
              'normal',
            );
            completeObservedPhase1Attempt({
              eventStep: input.eventStep,
              iteration: input.state.iteration,
              attempt: finalAttempt,
              response: { ...recovery.response, status: 'error', error: error.message },
              onPhaseComplete: this.deps.onPhaseComplete,
            });
            recordUsage(false, recovery.response.providerUsage);
            throw error;
          }
          completeObservedPhase1Attempt({
            eventStep: input.eventStep,
            iteration: input.state.iteration,
            attempt: finalAttempt,
            response: normalized.response,
            onPhaseComplete: this.deps.onPhaseComplete,
          });
          normalizedResponse = normalized.response;
        }
        if (afterPhase1Response === undefined) {
          if (input.usageOwner === 'caller'
            || (normalizedResponse.status !== 'done' && recovery.recovery?.resumeRecoveryFailed !== true)) {
            recordUsage(normalizedResponse.status === 'done', normalizedResponse.providerUsage);
          }
          return { kind: 'normal_follow_up', response: normalizedResponse, recovery: recovery.recovery };
        }
        if (normalizedResponse.status !== 'done') {
          if (recovery.recovery?.resumeRecoveryFailed !== true) {
            recordUsage(false, normalizedResponse.providerUsage);
          }
          return { kind: 'normal_follow_up', response: normalizedResponse, recovery: recovery.recovery };
        }
        const responseAfterLiveIntervention = await afterPhase1Response(
          {
            response: normalizedResponse,
            ...(hasDiscardedSession(normalizedResponse.sessionId) ? { responseSessionDiscarded: true } : {}),
          },
          phase1RecoveryInstruction,
          discardSession,
        );
        return { ...responseAfterLiveIntervention, recovery: responseAfterLiveIntervention.recovery ?? recovery.recovery };
      },
      abortSignal: input.abortSignal,
    });
    if (fixResult.followUpFailureReason === undefined) {
      const companionState = requireActiveCompanionState(input.state, input.eventStep.name);
      input.state.companion = { ...companionState, followUpRounds: fixResult.followUpRounds };
      if (fixPolicy === 'single' && fixResult.followUpRounds > 0) {
        input.companionRuntime.completeSingleFix(input.state, fixResult.followUpRounds);
        input.onSingleFixSettled?.();
      }
    } else {
      input.companionRuntime.completeFollowUpFailure(
        input.state,
        fixResult.followUpRounds,
        fixResult.followUpFailureReason,
      );
      if (fixPolicy === 'single' && fixResult.followUpRounds > 0) {
        input.onSingleFixSettled?.();
      }
    }
    const { sessionId: responseSessionId, ...responseBody } = fixResult.phaseResponse;
    const latestSessionId = fixResult.latestSessionId;
    const sessionId = latestSessionId !== undefined && discardedSessionIds.has(latestSessionId)
      ? undefined : latestSessionId;
    const response = sessionId === responseSessionId
      ? fixResult.phaseResponse
      : { ...responseBody, ...(sessionId === undefined ? {} : { sessionId }) };
    const recovery = discardedSessionIds.size === 0
      ? fixResult.recovery
      : { sessionDiscarded: true, resumeRecoveryFailed: fixResult.recovery?.resumeRecoveryFailed === true };
    return {
      response,
      recovery,
      ...(hasDiscardedSession(sessionId) ? { responseSessionDiscarded: true } : {}),
    };
  }

  private resolveDynamicFacetPool(step: NormalOrTeamLeaderWorkflowStep): ResolvedFacetPool | undefined {
    if (step.dynamicFacets === undefined) return undefined;
    return this.deps.getFacetPool?.(step.dynamicFacets.pool);
  }

  async prepareDynamicFacetStep(
    step: AgentWorkflowStep,
    state: WorkflowState,
    task: string,
    stepIteration: number,
    context?: DynamicFacetSelectionContext,
  ): Promise<AgentWorkflowStep> {
    const dynamicFacetStep = isNormalOrTeamLeaderWorkflowStep(step) ? step : undefined;
    if (dynamicFacetStep === undefined || dynamicFacetStep.dynamicFacets === undefined) {
      return step;
    }
    if (this.deps.dynamicFacetSelectorCoordinator === undefined) {
      throw new Error(
        `Configuration error: step "${step.name}" has dynamic_facets but no dynamic facet selector coordinator is configured`,
      );
    }
    const pool = this.resolveDynamicFacetPool(dynamicFacetStep);
    if (pool === undefined) {
      throw new Error(
        `Configuration error: step "${step.name}" references unknown facet pool "${dynamicFacetStep.dynamicFacets.pool}"`,
      );
    }
    const displayCheckId = this.resolveMachineCheckDisplayId();
    const result = await this.deps.dynamicFacetSelectorCoordinator.resolveDynamicFacets(
      {
        ...dynamicFacetStep,
        policyContents: dynamicFacetStep.policyContents?.map((policy) => (
          maskMachineCheckPolicyIds(policy, displayCheckId)
        )),
      },
      state,
      task,
      pool,
      { ...context, stepIteration },
    );
    return {
      ...step,
      policyContents: result.effectivePolicyContents.map((content, index) => ({
        content,
        ...(index === 0 && result.machineCheckIds.length > 0 ? { machineCheckIds: result.machineCheckIds } : {}),
        ...(index === 0 && result.machineCheckGuidance !== undefined ? { machineCheckGuidance: result.machineCheckGuidance } : {}),
      })),
      knowledgeContents: result.effectiveKnowledgeContents.map((content) => ({ content })),
    } as AgentWorkflowStep;
  }

  async createCompanionRuntime(
    step: NormalOrTeamLeaderWorkflowStep,
    task: string,
    state: WorkflowState,
    abortSignal?: AbortSignal,
    options?: {
      readonly diffBaseline?: CompanionDiffBaseline;
    },
  ): Promise<CompanionStepRuntime | undefined> {
    if (!this.deps.companionEnabled) {
      if (step.companion !== undefined && step.engineSynthesized !== true) {
        emitCompanionReviewSkippedSafely(this.deps.emitEvent, {
          step: step.name,
          phase: 'initial',
          reason: 'companion_disabled',
          runPathNamespace: [...this.deps.getRunPathNamespace()],
        });
      }
      return undefined;
    }
    if (step.companion === undefined) {
      emitCompanionReviewSkippedSafely(this.deps.emitEvent, {
        step: step.name,
        phase: 'initial',
        reason: 'companion_not_configured',
        runPathNamespace: [...this.deps.getRunPathNamespace()],
      });
      return undefined;
    }

    const companionDefinitions = this.deps.companionDefinitions;
    const companionProviders = this.deps.companionProviders;
    const companionDiffReader = this.deps.companionDiffReader;
    const workflowMeta = this.deps.optionsBuilder.buildWorkflowMeta(step);
    const runtimeAbortSignal = abortSignal ?? this.resolveAbortSignal();
    state.companion = {
      completionSettled: false,
      followUpRounds: 0,
    };
    try {
      if (
        companionDefinitions === undefined
        || companionProviders === undefined
        || companionDiffReader === undefined
      ) {
        throw new Error(`Companion runtime configuration is missing for step "${step.name}"`);
      }
      return await CompanionStepRuntime.create({
        cwd: this.deps.getCwd(),
        projectCwd: this.deps.getProjectCwd(),
        failureDir: this.deps.getFailureDir(),
        runRootDirectory: this.deps.getRunPaths().runRootAbs,
        runSlug: this.deps.getRunId(),
        runPathNamespace: this.deps.getRunPathNamespace(),
        language: this.deps.getLanguage() ?? 'en',
        task,
        workflowMeta,
        step,
        definitions: companionDefinitions,
        providers: companionProviders,
        selectorProvider: this.deps.companionSelectorProvider,
        diffReader: companionDiffReader,
        diffBaseline: options?.diffBaseline,
        reviewMode: this.deps.companionReviewMode,
        fixPolicy: this.deps.companionFixPolicy ?? DEFAULT_COMPANION_FIX_POLICY,
        abortSignal: runtimeAbortSignal,
        buildProviderCallCallbacks: ({
          agentName,
          purpose,
          callSequence,
          provider,
        }) => this.deps.optionsBuilder.buildProviderCallCallbacks(
          step,
          provider.provider,
          provider.model,
          buildCompanionExecutionUnitKey({
            stepName: step.name,
            agentName,
            purpose,
            callSequence,
          }),
        ),
        emitEvent: this.deps.emitEvent,
        recordUsage: (name, companionProvider, success, usage) => {
          this.deps.recordSynthesizedAgentUsage(
            `companion:${name}`,
            {
              provider: companionProvider.provider,
              model: companionProvider.model,
              providerOptions: companionProvider.providerOptions,
            },
            success,
            usage,
          );
        },
      });
    } catch (error) {
      runtimeAbortSignal?.throwIfAborted();
      const reason = safeExternalErrorMessage(error);
      state.companion = {
        ...requireActiveCompanionState(state, step.name),
        completionFailure: true,
        reason,
      };
      emitCompanionReviewSkippedSafely(this.deps.emitEvent, {
        step: step.name,
        phase: 'initial',
        reason: 'companion_runtime_unavailable',
        runPathNamespace: [...this.deps.getRunPathNamespace()],
      });
      log.warn(
        `Companion startup failed for "${step.name}"; main step will continue without completion review: ${reason}`,
      );
      return undefined;
    }
  }

  createCompanionDiffBaseline(abortSignal?: AbortSignal): CompanionDiffBaseline | undefined {
    const diffReader = this.deps.companionDiffReader;
    if (!this.deps.companionEnabled || diffReader === undefined) return undefined;
    const cwd = this.deps.getCwd();
    let baselinePromise: Promise<string> | undefined;
    return {
      resolve: () => {
        baselinePromise ??= diffReader.readBaselineSha(cwd, abortSignal);
        return baselinePromise;
      },
    };
  }

  private writeSnapshot(
    content: string,
    directory: string,
    filename: string,
    transaction?: InstructionBuildTransaction,
  ): string {
    const absPath = join(resolveReportDirectory(this.deps.getCwd(), directory), filename);
    transaction?.recordSnapshotWrite(absPath);
    writeFileSync(absPath, redactExecutionSecrets(content), 'utf-8');
    return join(directory, filename);
  }

  private contextSnapshotDirectory(relativePath: string, absolutePath: string): string {
    return isAbsolute(this.deps.getReportDir()) ? absolutePath : relativePath;
  }

  private writeFacetSnapshot(
    facet: 'knowledge' | 'policy',
    stepName: string,
    stepIteration: number,
    contents: readonly ResolvedFacetContent[] | undefined,
    transaction?: InstructionBuildTransaction,
  ): { content: string[]; sourcePath: string } | undefined {
    if (!contents || contents.length === 0) return undefined;
    const contentStrings = contents.map((c) => c.content);
    const merged = contentStrings.join('\n\n---\n\n');
    const timestamp = StepExecutor.buildTimestamp();
    const runPaths = this.deps.getRunPaths();
    const directory = facet === 'knowledge'
      ? this.contextSnapshotDirectory(runPaths.contextKnowledgeRel, runPaths.contextKnowledgeAbs)
      : this.contextSnapshotDirectory(runPaths.contextPolicyRel, runPaths.contextPolicyAbs);
    const sourcePath = this.writeSnapshot(
      merged,
      directory,
      StepExecutor.buildSnapshotFileName(stepName, stepIteration, timestamp),
      transaction,
    );
    return { content: [merged], sourcePath };
  }

  private ensurePreviousResponseSnapshot(
    state: WorkflowState,
    stepName: string,
    stepIteration: number,
    transaction?: InstructionBuildTransaction,
  ): void {
    if (!state.lastOutput || state.previousResponseSourcePath) return;
    const timestamp = StepExecutor.buildTimestamp();
    const runPaths = this.deps.getRunPaths();
    const directory = this.contextSnapshotDirectory(
      runPaths.contextPreviousResponsesRel,
      runPaths.contextPreviousResponsesAbs,
    );
    const fileName = StepExecutor.buildSnapshotFileName(stepName, stepIteration, timestamp);
    const sourcePath = this.writeSnapshot(
      state.lastOutput.content,
      directory,
      fileName,
      transaction,
    );
    this.writeSnapshot(
      state.lastOutput.content,
      directory,
      'latest.md',
      transaction,
    );
    state.previousResponseSourcePath = sourcePath;
  }

  persistPreviousResponseSnapshot(
    state: WorkflowState,
    stepName: string,
    stepIteration: number,
    content: string,
  ): void {
    const timestamp = StepExecutor.buildTimestamp();
    const runPaths = this.deps.getRunPaths();
    const directory = this.contextSnapshotDirectory(
      runPaths.contextPreviousResponsesRel,
      runPaths.contextPreviousResponsesAbs,
    );
    const fileName = StepExecutor.buildSnapshotFileName(stepName, stepIteration, timestamp);
    const sourcePath = this.writeSnapshot(content, directory, fileName);
    this.writeSnapshot(content, directory, 'latest.md');
    state.previousResponseSourcePath = sourcePath;
  }

  private buildPhase1FollowUpInstruction(instruction: string, options: RunAgentOptions): string {
    const assignment = options.workflowMeta?.context?.assignment;
    return assignment === undefined ? instruction : [
      renderPhaseContext(assignment, 1, options.language ?? 'en'),
      instruction,
    ].join('\n\n');
  }

  buildPhase1Instruction(
    instruction: string,
    step: WorkflowStep,
    runtime?: RuntimeStepResolution,
  ): string {
    const provider = this.deps.optionsBuilder.resolveStepProviderModel(step, runtime).provider;
    assertProviderResolvedForCapabilitySensitiveOptions(provider, {
      stepName: step.name,
      usesStructuredOutput: step.structuredOutput !== undefined,
    });
    const supportsStructuredOutput = providerSupportsStructuredOutput(provider);
    if (!step.structuredOutput || supportsStructuredOutput !== false) {
      return instruction;
    }

    return buildStructuredJsonSchemaInstruction(
      instruction,
      step.structuredOutput.schema,
      this.deps.getLanguage() ?? 'en',
    );
  }

  async prepareNormalStepExecution(
    step: WorkflowStep,
    state: WorkflowState,
    task: string,
    maxSteps: number | 'infinite',
    stepIteration: number,
    runtime?: RuntimeStepResolution,
    machineCheckEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
  ): Promise<PreparedNormalStepExecution> {
    const executableStep = await this.prepareDynamicFacetStep(
      step as AgentWorkflowStep,
      state,
      task,
      stepIteration,
    );
    const instruction = this.prepareInstruction(
      executableStep,
      stepIteration,
      state,
      task,
      maxSteps,
      fallbackContextForOperation(
        runtime,
        reviewerOperationOrigin(step.name),
      ),
      undefined,
      undefined,
      machineCheckEntry,
    );

    const liveInterventionDelivery = await this.prepareLiveInterventionDelivery({
      mode: 'next_step',
      step: executableStep.name,
      phase: 1,
    }, executableStep.engineSynthesized === true);
    const instructionWithoutLiveIntervention = this.buildPhase1Instruction(instruction.text, executableStep, runtime);
    return {
      executableStep,
      instructionWithoutLiveIntervention,
      // Without a prepared delivery, resolve history after the final pending check in runNormalStep.
      phase1Instruction: liveInterventionDelivery === undefined
        ? instructionWithoutLiveIntervention
        : this.appendLiveInterventionInstruction(instructionWithoutLiveIntervention, liveInterventionDelivery),
      injectedReports: instruction.injectedReports,
      declaredReports: instruction.declaredReports,
      requiredReferenceContents: instruction.requiredReferenceContents,
      reportInputs: instruction.reportInputs,
      reviewScope: instruction.reviewScope,
      ...(state.lastOutput?.content !== undefined ? { priorStepResponseText: state.lastOutput.content } : {}),
      stepIteration,
      ...(liveInterventionDelivery === undefined ? {} : { liveInterventionDelivery }),
    };
  }

  private async prepareLiveInterventionDelivery(
    context: Parameters<LiveInterventionChannel['prepareDelivery']>[0],
    engineSynthesized: boolean,
  ): Promise<PreparedLiveInterventionDelivery | undefined> {
    if (context.mode === 'next_step' && engineSynthesized) {
      return undefined;
    }
    const liveIntervention = this.deps.liveIntervention;
    if (liveIntervention?.read().pending === 0) {
      return undefined;
    }
    return liveIntervention?.prepareDelivery({ ...context, language: this.deps.getLanguage() });
  }

  private appendLiveInterventionInstruction(
    instruction: string,
    delivery: PreparedLiveInterventionDelivery | undefined,
  ): string {
    const liveInstruction = resolveLiveInterventionPrompt(
      this.deps.liveIntervention,
      delivery,
      this.deps.getLanguage(),
    );
    return liveInstruction.length === 0
      ? instruction
      : composeRecoveryInstruction(instruction, liveInstruction);
  }

  /**
   * 実行ループを通らない合成ステップ
   * の LLM 呼び出しを usage-events へ記録する。通常ステップは step:complete
   * イベント経由、parallel / team_leader は recordDelegatedAgentUsage 経由で
   * 記録されるが、合成ステップの executeAgent 直呼びはどちらの経路にも
   * 乗らず、トークン集計の死角になっていた。
   *
   * `attemptProviderInfo` は、その呼び出しが実際に使った provider/model。
   * report phase の fallback のように attempt ごとに provider が変わる経路では
   * これを渡さないと、fallback で走った試行を primary として計上してしまう。
   * 単発呼び出しでは省略でき、ステップ解決結果を使う。
   */
  recordSynthesizedAgentUsage(
    step: WorkflowStep,
    success: boolean,
    usage: ProviderUsageSnapshot | undefined,
    attemptProviderInfo?: StepProviderInfo,
  ): void {
    this.deps.recordSynthesizedAgentUsage(
      step.name,
      attemptProviderInfo ?? this.deps.optionsBuilder.resolveStepProviderModel(step),
      success,
      usage,
    );
  }

  normalizeStructuredOutput(
    step: WorkflowStep,
    response: AgentResponse,
    runtime?: RuntimeStepResolution,
  ): AgentResponse {
    const result = this.normalizeStructuredOutputWithDiagnostics(step, response, runtime);
    if (result.invalidDetail !== undefined) {
      const provider = this.deps.optionsBuilder.resolveStepProviderModel(step, runtime).provider;
      throw new Error(
        `Step "${step.name}" requires structured_output for provider "${provider}": ${result.invalidDetail}`,
      );
    }
    return result.response;
  }

  normalizeStructuredOutputWithDiagnostics(
    step: WorkflowStep,
    response: AgentResponse,
    runtime?: RuntimeStepResolution,
    failureHandling: 'allow_fallback' | 'reject' = 'allow_fallback',
  ): StructuredOutputNormalizationResult {
    if (StepExecutor.isProviderStreamParseFailure(response)) {
      return { response };
    }
    if (!step.structuredOutput) {
      return { response };
    }

    const provider = this.deps.optionsBuilder.resolveStepProviderModel(step, runtime).provider;
    assertProviderResolvedForCapabilitySensitiveOptions(provider, {
      stepName: step.name,
      usesStructuredOutput: true,
    });
    const supportsStructuredOutput = providerSupportsStructuredOutput(provider);

    if (response.status !== 'done') {
      const detail = response.error ?? response.content;
      const failureReason = this.resolveStructuredOutputFailureReason(response);
      const fallback = this.buildStructuredOutputFailureFallback(
        step,
        response,
        failureReason,
        detail,
      );
      if (fallback) {
        return { response: fallback };
      }
      this.logStructuredOutputFailure(step, failureReason, detail);
      return { response };
    }

    try {
      let structuredOutput = response.structuredOutput;
      if (structuredOutput === undefined) {
        if (supportsStructuredOutput !== false) {
          throw new Error('Structured output response is missing');
        }
        structuredOutput = parseStructuredOutputObject(response.content);
      }

      const validationSchema = step.structuredOutput.validationSchema
        ?? step.structuredOutput.schema;
      validateStructuredOutputAgainstSchema(structuredOutput, validationSchema);
      structuredOutput = this.structuredOutputNormalizers.normalize(structuredOutput, {
        step,
        language: this.deps.getLanguage(),
      });
      validateStructuredOutputAgainstSchema(structuredOutput, validationSchema);
      if (structuredOutput === response.structuredOutput) {
        return { response };
      }
      return {
        response: {
          ...response,
          structuredOutput,
        },
      };
    } catch (error) {
      const detail = getErrorMessage(error);
      const failureReason = supportsStructuredOutput !== false
        && response.structuredOutput === undefined
        ? 'missing'
        : 'schema_error';
      if (failureHandling === 'allow_fallback') {
        const fallback = this.buildStructuredOutputFailureFallback(step, response, failureReason, detail);
        if (fallback) return { response: fallback };
        this.logStructuredOutputFailure(step, failureReason, detail);
      }
      return {
        response,
        invalidDetail: detail,
        invalidKind: error instanceof StructuredOutputSchemaError
          ? 'schema_config'
          : 'model_output',
        ...(error instanceof StructuredOutputValueValidationError
          ? { invalidIssues: error.issues }
          : {}),
      };
    }
  }

  validateResumeRefusalRetry(
    step: AgentWorkflowStep,
    response: AgentResponse,
    runtime: RuntimeStepResolution | undefined,
  ): Phase1ResumeRetryValidation {
    const normalized = this.normalizeStructuredOutputWithDiagnostics(step, response, runtime, 'reject');
    if (normalized.invalidDetail !== undefined) {
      // JSON parser diagnostics can quote parts of the provider reply.
      return { error: normalized.invalidKind === 'schema_config'
        ? 'Invalid structured_output schema during resume recovery'
        : 'Resume recovery returned invalid structured_output' };
    }
    return { response: normalized.response };
  }

  private buildStructuredOutputFailureFallback(
    step: WorkflowStep,
    response: AgentResponse,
    failureReason: StructuredOutputFailureReason,
    detail: string,
  ): AgentResponse | undefined {
    const structuredOutputConfig = step.structuredOutput;
    if (structuredOutputConfig === undefined) {
      return undefined;
    }

    return this.structuredOutputNormalizers.buildFailureFallback({
      step,
      response,
      failureReason,
      detail,
      language: this.deps.getLanguage(),
      validate: (value) => validateStructuredOutputAgainstSchema(
        value,
        structuredOutputConfig.validationSchema ?? structuredOutputConfig.schema,
      ),
    });
  }

  private resolveStructuredOutputFailureReason(response: AgentResponse): StructuredOutputFailureReason {
    if (
      response.failureCategory === AGENT_FAILURE_CATEGORIES.STREAM_IDLE_TIMEOUT
      || response.failureCategory === AGENT_FAILURE_CATEGORIES.PART_TIMEOUT
    ) {
      return 'timeout';
    }
    if (response.status === 'error') {
      return 'provider_error';
    }
    return response.structuredOutput === undefined ? 'missing' : 'schema_error';
  }

  private logStructuredOutputFailure(
    step: WorkflowStep,
    failureReason: StructuredOutputFailureReason,
    detail: string,
  ): void {
    log.info('Structured output failed', {
      step: step.name,
      used_structured_output: false,
      structured_output_failure_reason: failureReason,
      error: detail,
    });
  }

  /** Build Phase 1 instruction from template */
  recordReportGeneration(
    reportDir: string,
    reportName: string,
    written: boolean,
    recovery?: readonly WorkflowResumePointEntry[],
  ): void {
    this.deps.reportGenerationIndex?.record(
      this.deps.getRunPaths().reportsRootAbs,
      reportDir,
      reportName,
      written,
      recovery,
    );
  }

  recordMissingReportGenerations(
    step: WorkflowStep,
    reportDir: string,
    writtenReports: ReadonlySet<string>,
    injectedReports?: readonly InjectedReport[],
  ): string[] {
    const missingReports = getReportFiles(step.outputContracts)
      .filter((name) => !writtenReports.has(name));
    for (const reportName of missingReports) {
      const stack = this.deps.getCurrentWorkflowStack?.();
      const frame = stack?.at(-1);
      const readLocalInput = injectedReports?.some((report) => (
        report.scope === 'step' && resolve(reportDir, report.reference) === resolve(reportDir, reportName)
      )) === true;
      const recovery = readLocalInput && frame?.kind === 'agent' && frame.step === step.name
        ? stack : undefined;
      this.recordReportGeneration(reportDir, reportName, false, recovery);
    }
    return missingReports;
  }

  finalizeReportGeneration(
    step: WorkflowStep,
    state: WorkflowState,
    reportDir: string,
    writtenReports: ReadonlySet<string>,
    reportGenerationError?: ReportPhaseGenerationError,
    injectedReports?: readonly InjectedReport[],
  ): void {
    const missingReports = this.recordMissingReportGenerations(step, reportDir, writtenReports, injectedReports);
    const consumers = missingReports.length === 0 ? [] : this.deps.getWorkflowSteps().flatMap((workflowStep) => [
      workflowStep,
      ...(workflowStep.parallel === undefined ? [] : getAllParallelSubSteps(workflowStep.parallel)),
    ]);
    const missingRequiredReports = missingReports.filter((name) => consumers.some((consumer) => {
      for (const declared of reportInputEntries(consumer.inputReports)) {
        if (declared.fromStep === step.name
          && (declared.reports === 'all' || declared.reports.includes(name))) {
          return true;
        }
        if (declared.fromStep !== step.name) {
          if (declared.reports !== 'all' && declared.reports.includes(name)) return false;
          if (declared.reports === 'all') {
            try {
              // An unrun producer reserves its names here; the consumer enforces completion.
              const ownershipProbe = {
                ...consumer,
                inputReports: { ...declared, optionalIfUnrun: true as const },
              };
              const declaredNames = this.deps.resolveDeclaredReportInputs(
                ownershipProbe, state, reportDir,
              )?.declaredNames ?? [];
              if (declaredNames.includes(name)) return false;
            } catch (error) {
              log.debug('Could not resolve another producer while checking a current report', {
                step: step.name,
                consumer: consumer.name,
                error: getErrorMessage(error),
              });
            }
          }
        }
      }
      return extractReportReferences(consumer.instruction).some((reference) => {
        const classification = classifyReportRelativePath(reference.trim());
        return classification.kind === 'public' && classification.normalizedPath === name;
      });
    }));
    if (missingRequiredReports.length > 0) {
      const message = `Step "${step.name}" did not generate required report(s) in the current execution: ${missingRequiredReports.join(', ')}`;
      if (reportGenerationError !== undefined) {
        throw createAgentFailureError(
          reportGenerationError.failureCategory ?? AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
          message,
        );
      }
      throw new Error(message);
    }
  }

  private resolveMachineCheckDisplayId(): (uses: string) => string {
    const tracker = this.deps.machineCheckAttempts;
    return tracker?.displayCheckId.bind(tracker) ?? machineCheckDisplayResolver(this.deps.machineCheckEvidence);
  }

  prepareInstruction(
    step: WorkflowStep,
    stepIteration: number,
    state: WorkflowState,
    task: string,
    maxSteps: number | 'infinite',
    fallbackContext?: FallbackContext,
    transaction?: InstructionBuildTransaction,
    parallelRetry?: { readonly gateFailure?: AgentResponse },
    machineCheckEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
  ): PreparedStepInstruction {
    const suppressPreviousResponse = state.pendingFallback !== undefined
      && (state.lastOutput?.status === 'error' || state.lastOutput?.status === 'rate_limited');
    const includePreviousResponse = !suppressPreviousResponse;
    if (includePreviousResponse) {
      this.ensurePreviousResponseSnapshot(state, step.name, stepIteration, transaction);
    }
    const previousOutput = includePreviousResponse ? getPreviousOutput(state) : undefined;
    const parallelGateFailure = parallelRetry?.gateFailure;
    const usePreviousOutput = parallelGateFailure === undefined
      && (parallelRetry === undefined || previousOutput?.beforeReportGateFailed !== true);
    const displayCheckId = this.resolveMachineCheckDisplayId();
    const policyMachineCheckIds = step.policyContents?.flatMap((policy) => policy.machineCheckIds ?? []);
    const policyMachineCheckGuidance = step.policyContents?.flatMap((policy) => policy.machineCheckGuidance ?? []);
    const reviewScope = this.deps.getReviewScope();
    const machineCheckEvidence = this.deps.machineCheckAttempts?.promptEvidence(
      machineCheckEntry, this.deps.machineCheckEvidence,
    ) ?? this.deps.machineCheckEvidence;
    const machineCheckReview = prepareMachineCheckReviewResults({
      step,
      entrySequence: machineCheckEntry?.entrySequence,
      evidence: machineCheckEvidence,
      reviewScope,
      displayCheckId,
      directiveCheckIds: policyMachineCheckIds ?? [],
    });
    const policySnapshot = this.writeFacetSnapshot(
      'policy',
      step.name,
      stepIteration,
      // Dynamic selection combines the IDs on the first policy, regardless of where the headings appear.
      step.policyContents?.map((policy) => (
        maskMachineCheckPolicyIds({ ...policy, machineCheckIds: policyMachineCheckIds }, displayCheckId)
      )),
      transaction,
    );
    const knowledgeSnapshot = this.writeFacetSnapshot(
      'knowledge',
      step.name,
      stepIteration,
      step.knowledgeContents,
      transaction,
    );
    const reportDir = resolveReportDirectory(this.deps.getCwd(), this.deps.getReportDir());
    // workflow_call の子（subworkflows 名前空間）の {report:X} が親成果物へ
    // read-only フォールバックするための reports ルート。engine の runPaths から
    // 明示的に渡す（リゾルバ側でパス文字列から推測しない）。
    const reportsRootDir = this.deps.getRunPaths().reportsRootAbs;
    const readableResumeOutputs = new Set(
      this.deps.isResumedReportInputStep?.(step, stepIteration) === true
        ? getReportFiles(step.outputContracts)
          .filter((name) => this.deps.reportGenerationIndex?.canRecoverInput(
            reportsRootDir, reportDir, name, this.deps.getCurrentWorkflowStack?.(),
          ) === true)
          .map((name) => resolve(reportDir, name))
        : [],
    );
    const isUnavailableReportPath = (path: string): boolean => {
      const resolvedPath = resolve(path);
      return !readableResumeOutputs.has(resolvedPath)
        && this.deps.reportGenerationIndex?.isMissing(
          reportsRootDir,
          dirname(resolvedPath),
          basename(resolvedPath),
        ) === true;
    };
    const localInputs = this.deps.resolveDeclaredReportInputs(step, state, reportDir);
    const inheritedInputs = this.deps.getInheritedReportInputs();
    const overriddenNames = new Set(localInputs?.declaredNames ?? []);
    const declaredReportInputs = [
      inheritedInputs === undefined ? undefined : {
        declaredNames: inheritedInputs.declaredNames.filter((name) => !overriddenNames.has(name)),
        reports: inheritedInputs.reports.filter((report) => !overriddenNames.has(report.reference)),
      },
      localInputs,
    ].filter((value): value is DeclaredReportInputs => value !== undefined);
    const resumeReportConsumerKey = buildResumeReportConsumerKeyFromStack(
      this.deps.getCurrentWorkflowStack?.() ?? [],
    );
    const instruction = new InstructionBuilder(step, {
      task,
      goalSpecificationPaths: this.deps.goalSpecificationPaths,
      iteration: state.iteration,
      maxSteps,
      stepIteration,
      cwd: this.deps.getCwd(),
      projectCwd: this.deps.getProjectCwd(),
      userInputs: state.userInputs,
      previousOutput: usePreviousOutput ? previousOutput : parallelGateFailure,
      reportDir,
      reportsRootDir,
      resumeReportConsumerKey,
      language: this.deps.getLanguage(),
      interactive: this.deps.getInteractive(),
      workflowAssignment: this.deps.getWorkflowAssignment?.(step),
      workflowCallVars: this.deps.getWorkflowCallVars?.(),
      declaredReportInputs,
      unavailableLocalReports: this.deps.reportGenerationIndex?.missingNames(reportsRootDir, reportDir)
        .filter((name) => isUnavailableReportPath(resolve(reportDir, name))),
      isUnavailableReportPath,
      retryNote: this.deps.getRetryNote(),
      prContext: this.deps.getPrContext?.(),
      reviewScope,
      machineCheckReview,
      machineCheckDisplayId: displayCheckId,
      policyContents: policySnapshot
        ? policySnapshot.content.map((content) => ({
          content,
          sourcePath: policySnapshot.sourcePath,
          ...(policyMachineCheckIds === undefined || policyMachineCheckIds.length === 0
            ? {}
            : { machineCheckIds: policyMachineCheckIds }),
          ...(policyMachineCheckGuidance === undefined || policyMachineCheckGuidance.length === 0
            ? {}
            : { machineCheckGuidance: policyMachineCheckGuidance }),
        }))
        : step.policyContents,
      policySourcePath: policySnapshot?.sourcePath,
      knowledgeContents: knowledgeSnapshot
        ? knowledgeSnapshot.content.map((content) => ({ content, sourcePath: knowledgeSnapshot.sourcePath }))
        : step.knowledgeContents,
      knowledgeSourcePath: knowledgeSnapshot?.sourcePath,
      previousResponseSourcePath: includePreviousResponse && usePreviousOutput
        ? state.previousResponseSourcePath
        : undefined,
      fallbackContext,
      workflowState: state,
      ...(step.engineSynthesized === true ? {} : { workflowRules: this.deps.getWorkflowRules() }),
      companion: buildCompanionInstructionContext({
        companionEnabled: this.deps.companionEnabled,
        companionReviewMode: this.deps.companionReviewMode,
        cwd: this.deps.getCwd(),
        getRunRootDirectory: () => this.deps.getRunPaths().runRootAbs,
        step,
        getRunSlug: () => this.deps.getRunId(),
        getRunPathNamespace: () => this.deps.getRunPathNamespace(),
      }),
    }).prepare();
    if (instruction.injectedReports.length > 0) {
      this.deps.reportReferenceObserver?.resolved(
        step,
        state.currentStep,
        instruction.injectedReports.map(({ reference, scope, producer }) => ({
          reference,
          scope,
          ...(producer === undefined ? {} : { producer }),
        })),
      );
    }
    return { ...instruction, reviewScope, declaredReports: declaredReportInputs.flatMap(({ reports }) => reports) };
  }

  savePhase1ExecutionLog(
    executionLog: Phase1ExecutionLog,
    stepName: string,
    stepIteration: number,
  ): Promise<Phase1ExecutionLogReference> {
    return savePhase1ExecutionLog(
      executionLog,
      this.deps.getRunPaths().logsAbs,
      stepName,
      stepIteration,
    );
  }

  /**
   * Apply shared post-execution phases (Phase 2/3 + fallback rule evaluation).
   *
   * This method is intentionally reusable by non-normal step runners
   * (e.g., team_leader) so rule/report behavior stays consistent.
   */
  async applyPostExecutionPhases(
    step: WorkflowStep,
    state: WorkflowState,
    stepIteration: number,
    response: AgentResponse,
    updatePersonaSession: (persona: string, sessionId: string | undefined) => void,
    runtime?: RuntimeStepResolution,
    onProviderAttempt?: BasePhaseRunnerContext['onProviderAttempt'],
    onTerminalOperation?: (
      terminalOperation: NonNullable<StepRunResult['terminalOperation']>,
    ) => void,
    phase2Diagnostic?: string,
    injectedReports?: readonly InjectedReport[],
    reportInputs?: Phase1ReportInputs,
    onReportWritten?: (reportName: string) => void,
    phase1ExecutionLog?: Phase1ExecutionLogReference,
    beforeReportGateEvidence?: readonly CommandQualityGateEvidence[],
    machineCheckEvidence?: readonly import('../../models/machine-check-types.js').MachineCheckEvidence[],
    machineCheckEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
  ): Promise<AgentResponse> {
    let nextResponse = response;

    if (nextResponse.status === 'error' || nextResponse.status === 'blocked' || nextResponse.status === 'rate_limited') {
      return nextResponse;
    }

    const recordPhaseProviderAttempt = onProviderAttempt
      ?? ((providerInfo, success, usage) => {
        this.deps.recordSynthesizedAgentUsage(
          step.name,
          providerInfo,
          success,
          usage,
        );
      });
    const basePhaseContext = this.deps.optionsBuilder.buildPhaseRunnerContext(
      step,
      state,
      nextResponse.content,
      updatePersonaSession,
      this.deps.onPhaseStart,
      this.deps.onPhaseComplete,
      this.deps.onJudgeStage,
      state.iteration,
      runtime,
      recordPhaseProviderAttempt,
    );
    const phaseCtx = phase2Diagnostic === undefined
      ? basePhaseContext
      : { ...basePhaseContext, completionRetryDiagnostic: phase2Diagnostic };

    // Phase 2: report output (no tools)
    // Report generation is only valid after a completed Phase 1 response.
    if (nextResponse.status === 'done' && step.outputContracts && step.outputContracts.length > 0) {
      const writtenReports = new Set<string>();
      let reportGenerationError: ReportPhaseGenerationError | undefined;
      try {
        const reportResult = await runReportPhase(
          step,
          stepIteration,
          {
            ...phaseCtx,
            lastStructuredOutput: nextResponse.structuredOutput,
            injectedReports,
            reportInputs,
            phase1ExecutionLog,
            beforeReportGateEvidence,
            machineCheckEvidence: this.deps.machineCheckAttempts?.promptEvidence(
              machineCheckEntry, machineCheckEvidence,
            ) ?? machineCheckEvidence,
            machineCheckEntrySequence: machineCheckEntry?.entrySequence,
            machineCheckDisplayId: this.resolveMachineCheckDisplayId(),
          },
          (reportName) => {
            writtenReports.add(reportName);
            this.recordReportGeneration(phaseCtx.reportDir, reportName, true);
            onReportWritten?.(reportName);
          },
        );
        if (reportResult && 'blocked' in reportResult) {
          onTerminalOperation?.({
            origin: reviewerOperationOrigin(step.name),
            providerInfo: reportResult.providerInfo,
          });
          nextResponse = { ...nextResponse, status: 'blocked', content: reportResult.response.content };
          return nextResponse;
        }
        if (reportResult && 'rateLimited' in reportResult) {
          onTerminalOperation?.({
            origin: reviewerOperationOrigin(step.name),
            providerInfo: reportResult.providerInfo,
          });
          return {
            ...reportResult.response,
            persona: step.name,
          };
        }
      } catch (reportError) {
        if (reportError instanceof ReportPhaseGenerationError) {
          if (reportError.failureCategory === AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR) {
            throw createProviderStreamParseError(reportError.failureMessage ?? getErrorMessage(reportError));
          }
          if (isSessionResumeFailureCategory(reportError.failureCategory)) {
            if (reportError.failureCategory === AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED) {
              this.recordMissingReportGenerations(step, phaseCtx.reportDir, writtenReports, injectedReports);
            }
            throw createAgentFailureError(
              reportError.failureCategory,
              reportError.failureMessage ?? getErrorMessage(reportError),
            );
          }
          log.info('Report phase failed', {
            step: step.name,
            error: getErrorMessage(reportError),
          });
          reportGenerationError = reportError;
        } else {
          throw reportError;
        }
      }
      this.finalizeReportGeneration(step, state, phaseCtx.reportDir, writtenReports, reportGenerationError, injectedReports);
    }

    return this.applyPostExecutionRules(
      step,
      state,
      nextResponse,
      () => this.deps.optionsBuilder.buildPhaseRunnerContext(
        step,
        state,
        nextResponse.content,
        updatePersonaSession,
        this.deps.onPhaseStart,
        this.deps.onPhaseComplete,
        this.deps.onJudgeStage,
        state.iteration,
        runtime,
        recordPhaseProviderAttempt,
      ),
    );
  }

  private async applyPostExecutionRules(
    step: WorkflowStep,
    state: WorkflowState,
    response: AgentResponse,
    phaseContext: () => StatusJudgmentPhaseContext,
  ): Promise<AgentResponse> {
    if (response.structuredOutput) {
      state.structuredOutputs.set(step.name, response.structuredOutput);
    }
    const match = await evaluatePostExecutionRules(step, phaseContext, {
      state,
      interactive: this.deps.getInteractive(),
    });
    if (match) {
      log.debug('Rule matched', { step: step.name, ruleIndex: match.index, method: match.method });
      return {
        ...response,
        matchedRuleIndex: match.index,
        matchedRuleMethod: match.method,
      };
    }
    return response;
  }

  async applyPostExecutionRulesOnly(
    step: WorkflowStep,
    state: WorkflowState,
    response: AgentResponse,
    updatePersonaSession: (persona: string, sessionId: string | undefined) => void,
    runtime?: RuntimeStepResolution,
  ): Promise<AgentResponse> {
    return this.applyPostExecutionRules(
      step,
      state,
      response,
      () => this.deps.optionsBuilder.buildPhaseRunnerContext(
        step,
        state,
        response.content,
        updatePersonaSession,
        this.deps.onPhaseStart,
        this.deps.onPhaseComplete,
        this.deps.onJudgeStage,
        state.iteration,
        runtime,
      ),
    );
  }

  /**
   * Execute a normal (non-parallel) step through all 3 phases.
   *
   * Returns the final response (with matchedRuleIndex if a rule matched)
   * and the instruction used for Phase 1.
   */
  async runNormalStep(
    step: WorkflowStep,
    state: WorkflowState,
    task: string,
    maxSteps: number | 'infinite',
    updatePersonaSession: (persona: string, sessionId: string | undefined) => void,
    prebuiltInstruction?: PreparedStepInstruction,
    runtime?: RuntimeStepResolution,
    preparedExecution?: PreparedNormalStepExecution,
    machineCheckEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
  ): Promise<StepRunResult> {
    await waitForStepDelay(step);
    const stepIteration = preparedExecution?.stepIteration ?? (prebuiltInstruction
      ? state.stepIterations.get(step.name) ?? 1
      : incrementStepIteration(state, step.name));

    const executableStep = preparedExecution?.executableStep ?? step as AgentWorkflowStep;
    const executionRuntime = runtime;

    const preparedInstruction = preparedExecution === undefined
      ? prebuiltInstruction ?? this.prepareInstruction(
        executableStep,
        stepIteration,
        state,
        task,
        maxSteps,
        undefined,
        undefined,
        undefined,
        machineCheckEntry,
      )
      : {
        text: preparedExecution.phase1Instruction,
        injectedReports: preparedExecution.injectedReports,
        requiredReferenceContents: preparedExecution.requiredReferenceContents,
        reportInputs: preparedExecution.reportInputs,
        reviewScope: preparedExecution.reviewScope,
      };
    const instruction = preparedInstruction.text;
    const instructionWithoutLiveIntervention = preparedExecution?.instructionWithoutLiveIntervention
      ?? this.buildPhase1Instruction(instruction, executableStep, executionRuntime);
    let phase1Instruction = preparedExecution?.phase1Instruction ?? instructionWithoutLiveIntervention;
    const providerInfo = this.deps.optionsBuilder.resolveStepProviderModel(
      executableStep,
      executionRuntime,
    );
    let liveInterventionDelivery = preparedExecution?.liveInterventionDelivery;
    if (liveInterventionDelivery === undefined) {
      liveInterventionDelivery = await this.prepareLiveInterventionDelivery({
        mode: 'next_step',
        step: executableStep.name,
        phase: 1,
      }, executableStep.engineSynthesized === true);
      phase1Instruction = this.appendLiveInterventionInstruction(
        phase1Instruction,
        liveInterventionDelivery,
      );
    }
    const builtAgentOptions: RunAgentOptions = {
      ...this.deps.optionsBuilder.buildAgentOptions(executableStep, executionRuntime),
      requiredReferenceContents: preparedInstruction.requiredReferenceContents,
      progressNotes: this.deps.optionsBuilder.buildProgressNotesRequest(executableStep, preparedInstruction.reviewScope),
    };
    const sessionKey = buildSessionKey(executableStep, {
      provider: providerInfo.provider,
      model: providerInfo.model,
      mcpServerIdentity: builtAgentOptions.mcpServerIdentity,
    });
    const discardedSessions = new Set<string>();
    const isSessionDiscarded = (sessionId: string): boolean => discardedSessions.has(sessionId)
      || this.deps.isSessionDiscarded?.(sessionKey, sessionId) === true;
    const resolveSessionId = (sessionId: string | undefined): string | undefined => (
      sessionId !== undefined && isSessionDiscarded(sessionId) ? undefined : sessionId
    );
    const discardSession = (sessionId: string | undefined): void => {
      discardPersonaSession(state, sessionKey, sessionId, updatePersonaSession, (key, id) => {
        discardedSessions.add(id);
        this.deps.onSessionDiscard?.(key, id);
      });
    };
    log.debug('Running step', {
      step: step.name,
      persona: step.persona ?? '(none)',
      stepIteration,
      iteration: state.iteration,
      sessionId: state.personaSessions.get(sessionKey) ?? 'new',
    });

    // Phase 1: main execution (Write excluded if step has report)
    const companionStep = isNormalOrTeamLeaderWorkflowStep(executableStep)
      ? executableStep
      : undefined;
    const companionRuntime = companionStep === undefined
      ? undefined
      : await this.createCompanionRuntime(companionStep, task, state);
    using activeCompanionRuntime = companionRuntime;
    const baseAgentOptions = activeCompanionRuntime?.composeOptions(builtAgentOptions)
      ?? builtAgentOptions;
    try {
      await compactSessionBeforePhase1(executableStep, {
        ...baseAgentOptions,
        validateSessionForDispatch: (candidate) => {
          if (candidate !== undefined && resolveSessionId(candidate) === undefined) {
            throw new SessionDiscardedBeforeDispatch(candidate);
          }
        },
      });
    } catch (error) {
      if (baseAgentOptions.abortSignal?.aborted !== true) {
        invalidatePersonaSessionIfExpected(
          state,
          sessionKey,
          baseAgentOptions.sessionId,
          updatePersonaSession,
        );
      }
      throw error;
    }
    const reportInputTracker = new Phase1ReportInputTracker(preparedInstruction.reportInputs);
    const phase1ExecutionLog = getReportFiles(step.outputContracts).length > 0
      ? new Phase1ExecutionLog()
      : undefined;
    const initialDeliveryCommitter = createLiveInterventionDeliveryCommitter(
      this.deps.liveIntervention,
      liveInterventionDelivery,
      (permissionMode) => {
        baseAgentOptions.onDispatch?.(permissionMode);
        reportInputTracker.recordDelivery(liveInterventionDelivery);
      },
    );
    const agentOptions: RunAgentOptions = {
      ...baseAgentOptions,
      ...(phase1ExecutionLog === undefined ? {} : {
        onStream: (event) => {
          phase1ExecutionLog.recordEvent(event);
          baseAgentOptions.onStream?.(event);
        },
      }),
      onDispatch: (permissionMode) => {
        if (initialDeliveryCommitter === undefined) baseAgentOptions.onDispatch?.(permissionMode);
        else initialDeliveryCommitter.onDispatch(permissionMode);
        phase1ExecutionLog?.markDispatched();
      },
    };
    activeCompanionRuntime?.beginReviewAttempt();
    const promptResolvedAttempts = new Set<number>();
    let phase1Result: Awaited<ReturnType<typeof runPhase1WithEmptyRecovery>>;
    try {
      phase1Result = await runPhase1WithEmptyRecovery({
        abortSignal: agentOptions.abortSignal,
        workflowMeta: agentOptions.workflowMeta,
        language: agentOptions.language,
        instruction: phase1Instruction,
        initialSessionId: executableStep.internalFreshSession === true
          ? undefined
          : agentOptions.sessionId,
        resolveSessionId,
        validateResumeRefusalRetry: (response) => this.validateResumeRefusalRetry(
          executableStep, response, executionRuntime,
        ),
        recordAttemptResult: (response) => phase1ExecutionLog?.recordResult(response),
        executeObserved: async (attempt, observe, finalizeResponse) => {
          const result = await executeObservedPhase1Attempt({
            finalizeResponse,
            enabled: this.deps.observabilityEnabled?.() === true,
            runId: this.deps.getObservabilityRunId?.(),
            workflowName: this.deps.getWorkflowName(),
            eventStep: step,
            spanStep: executableStep,
            iteration: state.iteration,
            attempt,
            workflowStack: this.deps.getCurrentWorkflowStack?.(),
            sanitizeText: this.deps.sanitizeObservabilityText,
            providerInfo,
            onPromptResolved: (prompt) => phase1ExecutionLog?.recordInstruction(attempt.reason, prompt),
            onAttemptError: (error) => phase1ExecutionLog?.recordFailure(error),
            execute: (attemptInstruction, sessionId, onPromptResolved) => (
              executableStep.internalFreshSession === true
                ? executeStructuredTextAgent(withPhase1RecoveryInformation(
                    attemptInstruction, attempt.recoveryContext, false, agentOptions.language ?? 'en',
                  ), {
                    name: executableStep.name,
                    cwd: agentOptions.cwd,
                    projectCwd: agentOptions.projectCwd,
                    persona: executableStep.persona,
                    personaPath: agentOptions.personaPath,
                    workflowBundleResourceRoot: agentOptions.workflowBundleResourceRoot,
                    resolution: {
                      provider: requireStructuredAgentProvider(
                        providerInfo.provider,
                        executableStep.name,
                      ),
                      model: providerInfo.model,
                      allowDefaultModel: agentOptions.allowDefaultModel,
                      providerOptions: providerInfo.providerOptions,
                      permissionMode: agentOptions.permissionMode,
                      permissionModeSource: agentOptions.permissionMode === undefined ? 'synthetic' : 'explicit',
                    },
                    language: agentOptions.language,
                    abortSignal: agentOptions.abortSignal,
                    childProcessEnv: agentOptions.childProcessEnv,
                    failureDir: agentOptions.failureDir,
                    onStream: (event) => {
                      observe(event);
                      agentOptions.onStream?.(event);
                    },
                    onActivity: agentOptions.onActivity,
                    onPromptResolved,
                    onDispatch: agentOptions.onDispatch,
                    workflowMeta: agentOptions.workflowMeta,
                    executionPhase: agentOptions.executionPhase,
                    edit: agentOptions.edit,
                    mcpServers: agentOptions.mcpServers,
                    mcpAssignment: agentOptions.mcpAssignment,
                    mcpServerIdentity: agentOptions.mcpServerIdentity,
                    ...(agentOptions.openCodeExternalDirectories === undefined
                      ? {}
                      : { openCodeExternalDirectories: agentOptions.openCodeExternalDirectories }),
                  }).then((response) => {
                    const freshResponse = { ...response };
                    delete freshResponse.sessionId;
                    return freshResponse;
                  }).catch((error: unknown) => {
                    if (
                      !(error instanceof StructuredAgentResponseError)
                      || error.response.status === 'done'
                    ) {
                      throw error;
                    }
                    const failedResponse = { ...error.response };
                    delete failedResponse.sessionId;
                    return failedResponse;
                  })
                : runAgent(
                    executableStep.persona,
                    attemptInstruction,
                    {
                      ...agentOptions,
                      progressNotesInstruction: phase1Instruction,
                      onStream: (event) => {
                        observe(event);
                        agentOptions.onStream?.(event);
                      },
                      sessionId,
                      validateSessionForDispatch: attempt.validateSessionForDispatch,
                      sessionRetryPolicy: phase1SessionRetryPolicy(attempt),
                      onPromptResolved,
                    },
                    attempt.recoveryContext,
                  )
            ),
            onPhaseStart: this.deps.onPhaseStart,
            onPhaseCancelled: this.deps.onPhaseComplete,
            ...(executableStep.completionRetry === undefined
              ? {}
              : {
                  onPhaseComplete: this.deps.onPhaseComplete,
                  failurePersona: executableStep.persona ?? executableStep.name,
                  recordFailure: () => this.deps.recordSynthesizedAgentUsage(
                    step.name,
                    providerInfo,
                    false,
                    undefined,
                  ),
                }),
          });
          if (result.promptResolved) {
            promptResolvedAttempts.add(attempt.sequence);
          }
          return result;
        },
        discardSession: (sessionId) => {
          if (executableStep.internalFreshSession === true) {
            return;
          }
          discardSession(sessionId);
        },
        recordSupersededAttempt: (supersededResponse, attempt) => {
          if (promptResolvedAttempts.has(attempt.sequence)) {
            completeObservedPhase1Attempt({
              eventStep: step,
              iteration: state.iteration,
              attempt,
              response: supersededResponse,
              onPhaseComplete: this.deps.onPhaseComplete,
            });
          }
          this.deps.recordSynthesizedAgentUsage(
            step.name,
            providerInfo,
            supersededResponse.status === 'done',
            supersededResponse.providerUsage,
          );
        },
      });
    } finally {
      await initialDeliveryCommitter?.settle();
    }
    let response = phase1Result.response;
    if (!promptResolvedAttempts.has(phase1Result.finalAttempt.sequence)) {
      throw new Error(`Missing prompt parts for phase start: ${step.name}:1`);
    }
    if (response.error === PHASE1_EMPTY_OUTPUT_ERROR) {
      log.info('Phase 1 returned empty output, treating as error', { step: step.name });
    }

    if (executableStep.completionRetry === undefined) {
      response = this.finalizeObservedNormalAttempt({
        eventStep: step,
        executableStep,
        iteration: state.iteration,
        attempt: phase1Result.finalAttempt,
        result: phase1Result,
        runtime: executionRuntime,
      }, 'normal');
      if (executableStep.internalFreshSession !== true && response.sessionId !== undefined) {
        updatePersonaSession(sessionKey, response.sessionId);
      }
    } else {
      response = this.finalizeObservedReviewerAttempt({
        eventStep: step,
        executableStep,
        iteration: state.iteration,
        attempt: phase1Result.finalAttempt,
        result: phase1Result,
        runtime: executionRuntime,
      });
      if (response.sessionId !== undefined) {
        updatePersonaSession(sessionKey, response.sessionId);
      }
    }

    let phaseExecutionSequence = phase1Result.finalAttempt.sequence + 1;
    // Follow-ups accumulate independently; live history is replaced from the store at each call.
    let phase1RecoveryInstruction = instructionWithoutLiveIntervention;
    const drainLiveIntervention = async (
      initial: Phase1RecoveryResponse,
      discardLiveSession: (sessionId: string | undefined) => void = discardSession,
    ): Promise<CompanionFollowUpResult> => {
      let drainedResponse = initial.response;
      let drainedLiveIntervention = false;
      let liveRecoveryState: Phase1RecoveryState | undefined;
      let responseSessionDiscarded = initial.responseSessionDiscarded;
      if (
        this.deps.liveIntervention === undefined
        || executableStep.internalFreshSession === true
      ) {
        return { ...initial, kind: 'normal_follow_up' };
      }
      while (drainedResponse.status === 'done' && this.deps.liveIntervention.read().pending > 0) {
        if (drainedResponse.sessionId === undefined && responseSessionDiscarded === true) break;
        const sameSessionDelivery = await this.prepareLiveInterventionDelivery({
          mode: 'same_session',
          step: executableStep.name,
          phase: 1,
        }, false);
        if (sameSessionDelivery === undefined) {
          break;
        }
        const { sessionId, ...responseWithoutSession } = drainedResponse;
        if (sessionId === undefined) {
          throw new Error(
            `Live intervention requires a session ID for Phase 1 step "${executableStep.name}"`,
          );
        }
        if (isSessionDiscarded(sessionId)) {
          drainedResponse = responseWithoutSession;
          responseSessionDiscarded = true;
          break;
        }
        const liveInstruction = this.buildPhase1Instruction(
          this.buildPhase1FollowUpInstruction(sameSessionDelivery.prompt, agentOptions),
          executableStep,
          executionRuntime,
        );
        const liveRecoveryInstruction = composeRecoveryInstruction(phase1RecoveryInstruction, liveInstruction);
        const liveAttempts = new Map<number, Phase1Attempt>();
        const resolveLiveAttempt = (attempt: Phase1Attempt): Phase1Attempt => {
          const existing = liveAttempts.get(attempt.sequence);
          if (existing !== undefined) return existing;
          const created: Phase1Attempt = {
            ...attempt,
            sequence: phaseExecutionSequence++,
            reason: attempt.reason === 'initial' ? 'live_intervention' : attempt.reason,
            instruction: attempt.reason === 'initial' ? liveInstruction : attempt.instruction,
          };
          liveAttempts.set(attempt.sequence, created);
          return created;
        };
        drainedLiveIntervention = true;
        const sameSessionCommitter = createLiveInterventionDeliveryCommitter(
          this.deps.liveIntervention,
          sameSessionDelivery,
          (permissionMode) => {
            baseAgentOptions.onDispatch?.(permissionMode);
            reportInputTracker.recordDelivery(sameSessionDelivery);
          },
        );
        // The final response is counted by its caller. Preserve each response
        // that this extra provider turn is about to replace.
        this.deps.recordSynthesizedAgentUsage(
          step.name, providerInfo, drainedResponse.status === 'done', drainedResponse.providerUsage,
        );
        try {
          const liveResult = await runPhase1WithEmptyRecovery({
            workflowMeta: agentOptions.workflowMeta,
            language: agentOptions.language,
            resumeRefusalOnly: true,
            instruction: liveRecoveryInstruction,
            initialSessionId: sessionId,
            resolveSessionId,
            validateResumeRefusalRetry: (response) => this.validateResumeRefusalRetry(
              executableStep, response, executionRuntime,
            ),
            recordAttemptResult: (response) => phase1ExecutionLog?.recordResult(response),
            executeObserved: async (attempt, observe, finalizeResponse) => {
              const liveAttempt = resolveLiveAttempt(attempt);
              const observed = await executeObservedPhase1Attempt({
                finalizeResponse,
                enabled: this.deps.observabilityEnabled?.() === true,
                runId: this.deps.getObservabilityRunId?.(),
                workflowName: this.deps.getWorkflowName(),
                eventStep: step,
                spanStep: executableStep,
                iteration: state.iteration,
                attempt: liveAttempt,
                workflowStack: this.deps.getCurrentWorkflowStack?.(),
                sanitizeText: this.deps.sanitizeObservabilityText,
                providerInfo,
                onPromptResolved: (prompt) => phase1ExecutionLog?.recordInstruction(liveAttempt.reason, prompt),
                onAttemptError: (error) => phase1ExecutionLog?.recordFailure(error),
                execute: (attemptInstruction, sessionId, onPromptResolved) => runAgent(
                  executableStep.persona,
                  attemptInstruction,
                  {
                    ...agentOptions,
                    progressNotesInstruction: phase1Instruction,
                    progressNotesRecoveryInstruction: liveRecoveryInstruction,
                    sessionId,
                    validateSessionForDispatch: attempt.validateSessionForDispatch,
                    sessionRetryPolicy: phase1SessionRetryPolicy(attempt),
                    onPromptResolved,
                    onStream: (event) => {
                      observe(event);
                      agentOptions.onStream?.(event);
                    },
                    ...(sameSessionCommitter === undefined
                      ? {}
                      : { onDispatch: (permissionMode) => {
                          sameSessionCommitter.onDispatch(permissionMode);
                          phase1ExecutionLog?.markDispatched();
                        } }),
                  },
                  liveAttempt.recoveryContext,
                ),
                onPhaseStart: this.deps.onPhaseStart,
                onPhaseCancelled: this.deps.onPhaseComplete,
                onPhaseComplete: this.deps.onPhaseComplete,
                failurePersona: executableStep.persona ?? executableStep.name,
                recordFailure: () => this.deps.recordSynthesizedAgentUsage(
                  step.name, providerInfo, false, undefined,
                ),
              });
              if (!observed.promptResolved) {
                phase1ExecutionLog?.recordResult(observed.response);
                throw new Error(`Missing prompt parts for phase start: ${step.name}:1`);
              }
              return observed;
            },
            discardSession: discardLiveSession,
            recordSupersededAttempt: (supersededResponse, attempt) => {
              completeObservedPhase1Attempt({
                eventStep: step,
                iteration: state.iteration,
                attempt: resolveLiveAttempt(attempt),
                response: supersededResponse,
                onPhaseComplete: this.deps.onPhaseComplete,
              });
              this.deps.recordSynthesizedAgentUsage(
                step.name, providerInfo, supersededResponse.status === 'done', supersededResponse.providerUsage,
              );
            },
          });
          liveRecoveryState = liveResult.recovery ?? liveRecoveryState;
          try {
            drainedResponse = this.finalizeObservedLiveInterventionResponse({
              eventStep: step,
              executableStep,
              iteration: state.iteration,
              attempt: resolveLiveAttempt(liveResult.finalAttempt),
              result: liveResult,
              runtime: executionRuntime,
            });
            responseSessionDiscarded = drainedResponse.sessionId === undefined
              && liveResult.recovery?.sessionDiscarded === true ? true : undefined;
          } catch (error) {
            this.deps.recordSynthesizedAgentUsage(step.name, providerInfo, false, liveResult.response.providerUsage);
            throw error;
          }
        } finally {
          await sameSessionCommitter?.settle();
        }
        if (drainedResponse.sessionId !== undefined) {
          updatePersonaSession(sessionKey, drainedResponse.sessionId);
        }
      }
      return {
        kind: drainedLiveIntervention ? 'live_intervention' : 'normal_follow_up',
        response: drainedResponse,
        recovery: liveRecoveryState ?? initial.recovery,
        responseSessionDiscarded,
      };
    };
    let responseSessionDiscarded: true | undefined = phase1Result.recovery?.sessionDiscarded === true
      && (response.sessionId === undefined || isSessionDiscarded(response.sessionId))
      ? true
      : undefined;
    if (
      this.deps.liveIntervention !== undefined
      && executableStep.internalFreshSession !== true
      && response.status === 'done'
    ) {
      const initialPhase1Response: Phase1RecoveryResponse = {
        response,
        ...(phase1Result.recovery === undefined ? {} : { recovery: phase1Result.recovery }),
        ...(responseSessionDiscarded === true ? { responseSessionDiscarded: true } : {}),
      };
      const drained = await drainLiveIntervention(initialPhase1Response);
      response = drained.response;
      responseSessionDiscarded = drained.responseSessionDiscarded;
    }

    // Provider failures should abort immediately.
    if (response.status === 'error' || response.status === 'rate_limited') {
      state.stepOutputs.set(step.name, response);
      state.lastOutput = response;
      return { response, instruction: phase1Instruction, providerInfo };
    }

    // Blocked responses should be handled by WorkflowEngine's blocked flow.
    // Persist snapshot so re-execution receives the latest blocked context.
    if (response.status === 'blocked') {
      state.stepOutputs.set(step.name, response);
      state.lastOutput = response;
      this.persistPreviousResponseSnapshot(state, step.name, stepIteration, response.content);
      return { response, instruction: phase1Instruction, providerInfo };
    }

    const afterCompanionPhase1Response = (
      companionResponse: Phase1RecoveryResponse,
      recoveryInstruction: string,
      discardCompanionSession: (sessionId: string | undefined) => void,
    ) => {
      phase1RecoveryInstruction = recoveryInstruction;
      return drainLiveIntervention(companionResponse, discardCompanionSession);
    };
    let companionSingleFixSettled = false;
    const initialCompanionResult = await this.completeCompanionReview({
      phase1Instruction,
      phase1RecoveryInstruction,
      eventStep: step,
      executableStep,
      state,
      initialResponse: response,
      initialResponseSessionDiscarded: responseSessionDiscarded,
      agentOptions,
      runtime: executionRuntime,
      companionRuntime: activeCompanionRuntime,
      providerInfo,
      nextSequence: () => phaseExecutionSequence++,
      discardSession,
      resolveSessionId,
      phase1ExecutionLog,
      afterPhase1Response: afterCompanionPhase1Response,
      onSingleFixSettled: () => {
        companionSingleFixSettled = true;
      },
      abortSignal: this.resolveAbortSignal(),
    });
    if (initialCompanionResult.response.sessionId !== undefined) {
      updatePersonaSession(sessionKey, initialCompanionResult.response.sessionId);
    }
    ({ response, responseSessionDiscarded } = await drainLiveIntervention(initialCompanionResult));
    if (response.status === 'error' || response.status === 'rate_limited') {
      state.stepOutputs.set(step.name, response);
      state.lastOutput = response;
      return { response, instruction: phase1Instruction, providerInfo };
    }
    if (response.status === 'blocked') {
      state.stepOutputs.set(step.name, response);
      state.lastOutput = response;
      this.persistPreviousResponseSnapshot(state, step.name, stepIteration, response.content);
      return { response, instruction: phase1Instruction, providerInfo };
    }
    let completionRetryDiagnostic: string | undefined;
    if (executableStep.completionRetry !== undefined) {
      const completion = await this.completeReviewerResponse({
        step: executableStep,
        originalInstruction: instructionWithoutLiveIntervention,
        getReviewRequirementsInstruction: () => this.appendLiveInterventionInstruction(
          instructionWithoutLiveIntervention, undefined,
        ),
        initialResponse: response,
        initialResponseSessionDiscarded: responseSessionDiscarded,
        onResponseDiscarded: (discarded) => this.deps.recordSynthesizedAgentUsage(
          step.name, providerInfo, discarded.status === 'done', discarded.providerUsage,
        ),
        isSessionDiscarded,
        signal: this.resolveAbortSignal(),
        executeRetry: async (retryInstruction, retrySessionId) => {
          phase1RecoveryInstruction = composeRecoveryInstruction(phase1RecoveryInstruction, retryInstruction);
          const retryRecoveryInstruction = this.appendLiveInterventionInstruction(phase1RecoveryInstruction, undefined);
          if (!companionSingleFixSettled) {
            activeCompanionRuntime?.beginReviewAttempt();
          }
          const observedAttempts = new Map<Phase1Attempt, Phase1Attempt>();
          const resolveObservedAttempt = (attempt: Phase1Attempt): Phase1Attempt => {
            const existing = observedAttempts.get(attempt);
            if (existing !== undefined) return existing;
            const created = { ...attempt, sequence: phaseExecutionSequence++ };
            observedAttempts.set(attempt, created);
            return created;
          };
          const retryResponse = await runPhase1WithEmptyRecovery({
            abortSignal: agentOptions.abortSignal,
            workflowMeta: agentOptions.workflowMeta,
            language: agentOptions.language,
            instruction: retryRecoveryInstruction,
            initialSessionId: retrySessionId,
            resolveSessionId,
            validateResumeRefusalRetry: (response) => this.validateResumeRefusalRetry(
              executableStep, response, executionRuntime,
            ),
            recordAttemptResult: (response) => phase1ExecutionLog?.recordResult(response),
            executeObserved: async (attempt, observe, finalizeResponse) => {
              const observedAttempt = resolveObservedAttempt(attempt);
              const observed = await executeObservedPhase1Attempt({
                finalizeResponse,
                enabled: this.deps.observabilityEnabled?.() === true,
                runId: this.deps.getObservabilityRunId?.(),
                workflowName: this.deps.getWorkflowName(),
                eventStep: step,
                spanStep: executableStep,
                iteration: state.iteration,
                attempt: observedAttempt,
                workflowStack: this.deps.getCurrentWorkflowStack?.(),
                sanitizeText: this.deps.sanitizeObservabilityText,
                providerInfo,
                onPromptResolved: (prompt) => phase1ExecutionLog?.recordInstruction(attempt.reason, prompt),
                onAttemptError: (error) => phase1ExecutionLog?.recordFailure(error),
                execute: (attemptInstruction, attemptSessionId, onPromptResolved) => runAgent(
                  executableStep.persona,
                  attemptInstruction,
                  {
                    ...agentOptions,
                    progressNotesInstruction: phase1Instruction,
                    onStream: (event) => {
                      observe(event);
                      agentOptions.onStream?.(event);
                    },
                    progressNotesRecoveryInstruction: composeRecoveryInstruction(
                      retryRecoveryInstruction, attemptInstruction,
                    ),
                    sessionId: attemptSessionId,
                    validateSessionForDispatch: attempt.validateSessionForDispatch,
                    sessionRetryPolicy: phase1SessionRetryPolicy(attempt),
                    onPromptResolved,
                  },
                  attempt.recoveryContext,
                ),
                onPhaseStart: this.deps.onPhaseStart,
                onPhaseCancelled: this.deps.onPhaseComplete,
                onPhaseComplete: this.deps.onPhaseComplete,
                failurePersona: executableStep.persona ?? executableStep.name,
                recordFailure: () => this.deps.recordSynthesizedAgentUsage(
                  step.name,
                  providerInfo,
                  false,
                  undefined,
                ),
              });
              return observed;
            },
            discardSession,
            recordSupersededAttempt: (supersededResponse, attempt) => {
              completeObservedPhase1Attempt({
                eventStep: step,
                iteration: state.iteration,
                attempt: resolveObservedAttempt(attempt),
                response: supersededResponse,
                onPhaseComplete: this.deps.onPhaseComplete,
              });
              this.deps.recordSynthesizedAgentUsage(
                step.name,
                providerInfo,
                supersededResponse.status === 'done',
                supersededResponse.providerUsage,
              );
            },
          });
          let normalized: AgentResponse;
          try {
            normalized = this.finalizeObservedReviewerAttempt({
              eventStep: step,
              executableStep,
              iteration: state.iteration,
              attempt: resolveObservedAttempt(retryResponse.finalAttempt),
              result: retryResponse,
              runtime: executionRuntime,
            });
          } catch (error) {
            this.deps.recordSynthesizedAgentUsage(step.name, providerInfo, false, retryResponse.response.providerUsage);
            throw error;
          }
          if (retryResponse.recovery?.resumeRecoveryFailed === true) {
            return { response: normalized, recovery: retryResponse.recovery };
          }
          const normalizedAfterLiveIntervention = await drainLiveIntervention({
            response: normalized,
            recovery: retryResponse.recovery,
            responseSessionDiscarded: normalized.sessionId === undefined
              && retryResponse.recovery?.sessionDiscarded === true ? true : undefined,
          });
          if (
            normalizedAfterLiveIntervention.kind === 'live_intervention'
            && normalizedAfterLiveIntervention.response.status !== 'done'
          ) {
            return normalizedAfterLiveIntervention;
          }
          if (companionSingleFixSettled) {
            return normalizedAfterLiveIntervention;
          }
          const companion = await this.completeCompanionReview({
            phase1Instruction,
            phase1RecoveryInstruction,
            eventStep: step,
            executableStep,
            state,
            initialResponse: normalizedAfterLiveIntervention.response,
            initialResponseSessionDiscarded: normalizedAfterLiveIntervention.responseSessionDiscarded,
            agentOptions,
            runtime: executionRuntime,
            companionRuntime: activeCompanionRuntime,
            providerInfo,
            nextSequence: () => phaseExecutionSequence++,
            discardSession,
            resolveSessionId,
            phase1ExecutionLog,
            afterPhase1Response: afterCompanionPhase1Response,
            onSingleFixSettled: () => {
              companionSingleFixSettled = true;
            },
            abortSignal: this.resolveAbortSignal(),
          });
          return { ...companion, recovery: companion.recovery ?? normalizedAfterLiveIntervention.recovery };
        },
      });
      updatePersonaSession(sessionKey, completion.reviewerSessionId);
      ({ response, responseSessionDiscarded } = await drainLiveIntervention(completion));
      completionRetryDiagnostic = completion.diagnostic === undefined
        ? undefined
        : formatCompletionRetryDiagnostic(completion.diagnostic, this.deps.getLanguage());
      if (response.status === 'error' || response.status === 'rate_limited' || response.status === 'blocked') {
        state.stepOutputs.set(step.name, response);
        state.lastOutput = response;
        return { response, instruction: phase1Instruction, providerInfo };
      }
    }

    let terminalOperation: StepRunResult['terminalOperation'];
    const runBeforeReportGates = async (): Promise<QualityGateRunResult> => {
      if (response.status !== 'done') return { ok: true };
      return runQualityGates({
        qualityGates: step.qualityGates,
        runAt: 'before_report',
        projectRoot: this.deps.getCwd(),
        step,
        childProcessEnv: baseAgentOptions.childProcessEnv,
        signal: this.resolveAbortSignal(),
        runWithoutInactivityTimeout: this.deps.runWithoutInactivityTimeout,
        observabilityEnabled: this.deps.observabilityEnabled?.() === true,
        runId: this.deps.getObservabilityRunId?.(),
        workflowName: this.deps.getWorkflowName(),
        getReviewScope: this.deps.getReviewScope,
        machineCheckAttempts: this.deps.machineCheckAttempts,
        machineCheckEntry,
        machineCheckRunRoot: this.deps.getRunPaths().runRootAbs,
        stagedQuintReplay: this.deps.stagedQuintReplay,
        machineCheckEvidenceHistory: this.deps.machineCheckEvidence,
      });
    };
    let beforeReportGates = await runBeforeReportGates();
    while (beforeReportGates.ok
      && (beforeReportGates.evidence !== undefined || beforeReportGates.machineCheckEvidence !== undefined)) {
      const followUp = await drainLiveIntervention({ response, responseSessionDiscarded });
      if (followUp.kind !== 'live_intervention') break;
      ({ response, responseSessionDiscarded } = followUp);
      if (response.status === 'error' || response.status === 'rate_limited' || response.status === 'blocked') {
        state.stepOutputs.set(step.name, response);
        state.lastOutput = response;
        if (response.status === 'blocked') {
          this.persistPreviousResponseSnapshot(state, step.name, stepIteration, response.content);
        }
        return { response, instruction: phase1Instruction, providerInfo };
      }
      beforeReportGates = await runBeforeReportGates();
    }
    if (!beforeReportGates.ok) {
      const failureResponse: AgentResponse = {
        ...beforeReportGates.response,
        ...(response.providerUsage === undefined ? {} : { providerUsage: response.providerUsage }),
      };
      if (failureResponse.status === 'error') {
        state.stepOutputs.set(step.name, failureResponse);
        state.lastOutput = failureResponse;
        return { response: failureResponse, instruction: phase1Instruction, providerInfo };
      }
      return {
        response: failureResponse,
        instruction: phase1Instruction,
        providerInfo,
        qualityGateFailure: { response: failureResponse, stepIteration },
      };
    }
    const writtenReportNames: string[] = [];
    try {
      response = await this.applyPostExecutionPhases(
        executableStep,
        state,
        stepIteration,
        response,
        updatePersonaSession,
        executionRuntime,
        undefined,
        (operation) => {
          terminalOperation = operation;
        },
        completionRetryDiagnostic,
        preparedInstruction.injectedReports,
        reportInputTracker.snapshot(),
        (reportName) => writtenReportNames.push(reportName),
        phase1ExecutionLog === undefined
          ? undefined
          : await this.savePhase1ExecutionLog(phase1ExecutionLog, step.name, stepIteration),
        beforeReportGates.evidence,
        this.deps.machineCheckEvidence,
        machineCheckEntry,
      );
    } catch (error) {
      if (error instanceof RuleDetectionExhaustedError) {
        invalidateExpectedPersonaSession(
          state,
          sessionKey,
          response,
          baseAgentOptions.sessionId,
          updatePersonaSession,
        );
      }
      throw error;
    }

    state.stepOutputs.set(step.name, response);
    state.lastOutput = response;
    if (response.status === 'rate_limited') {
      return {
        response,
        instruction: phase1Instruction,
        providerInfo,
        ...(terminalOperation !== undefined ? { terminalOperation } : {}),
      };
    }
    this.persistPreviousResponseSnapshot(state, step.name, stepIteration, response.content);
    this.emitStepReports(
      step,
      {
        iteration: state.iteration,
        resumeStepName: step.name,
        stepIteration,
        providerInfo,
      },
      writtenReportNames,
    );
    return {
      response,
      instruction: phase1Instruction,
      providerInfo,
      ...(terminalOperation !== undefined ? { terminalOperation } : {}),
    };
  }

  private createReportExecutionContext(input: {
    readonly iteration: number;
    readonly resumeStepName: string;
    readonly stepIteration: number;
    readonly providerInfo: StepProviderInfo;
  }): WorkflowStepExecutionEventContext {
    const workflowStack = requireWorkflowResumeStackSnapshot(
      this.deps.getCurrentWorkflowStack?.(),
    );
    const provider = input.providerInfo.provider
      ?? this.deps.executionProvider;
    if (provider === undefined) {
      throw new Error(
        `Step report "${input.resumeStepName}" has no resolved provider`,
      );
    }
    const model = input.providerInfo.modelSource !== undefined
      ? input.providerInfo.model ?? '(default)'
      : input.providerInfo.model
        ?? (
          provider === this.deps.executionProvider
            ? this.deps.executionModel
            : undefined
        )
        ?? '(default)';
    return Object.freeze({
      iteration: input.iteration,
      workflowName: this.deps.getWorkflowName(),
      resumeStepName: input.resumeStepName,
      stepIteration: input.stepIteration,
      providerInfo: Object.freeze({ ...input.providerInfo }),
      provider,
      model,
      workflowStack,
    });
  }

  /** Collect step:report events for each report file that exists */
  emitStepReports(
    step: WorkflowStep,
    execution: {
      readonly iteration: number;
      readonly resumeStepName: string;
      readonly stepIteration: number;
      readonly providerInfo: StepProviderInfo;
    },
    writtenReportNames?: readonly string[],
  ): void {
    if (!step.outputContracts || step.outputContracts.length === 0) return;
    const context = this.createReportExecutionContext(execution);
    const baseDir = resolveReportDirectory(this.deps.getCwd(), this.deps.getReportDir());

    const written = writtenReportNames === undefined ? undefined : new Set(writtenReportNames);
    for (const entry of step.outputContracts) {
      const fileName = entry.name;
      if (written !== undefined && !written.has(fileName)) continue;
      this.checkReportFile(step, baseDir, fileName, context);
    }
  }

  // Collects report file paths that exist (used by WorkflowEngine to emit events)
  private reportFiles: Array<{
    step: WorkflowStep;
    filePath: string;
    fileName: string;
    context: WorkflowStepExecutionEventContext;
  }> = [];

  /** Check if report file exists and collect for emission */
  private checkReportFile(
    step: WorkflowStep,
    baseDir: string,
    fileName: string,
    context: WorkflowStepExecutionEventContext,
  ): void {
    const filePath = join(baseDir, fileName);
    if (existsSync(filePath)) {
      this.reportFiles.push({ step, filePath, fileName, context });
    }
  }

  /** Drain collected report files (called by engine after step execution) */
  drainReportFiles(): Array<{
    step: WorkflowStep;
    filePath: string;
    fileName: string;
    context: WorkflowStepExecutionEventContext;
  }> {
    const files = this.reportFiles;
    this.reportFiles = [];
    return files;
  }

}
