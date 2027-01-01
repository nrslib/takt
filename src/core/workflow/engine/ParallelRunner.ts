import { machineCheckDisplayResolver } from '../machine-checks/review-results.js';
/**
 * Executes parallel workflow steps concurrently and aggregates results.
 *
 * When onStream is provided, uses ParallelLogger to prefix each
 * sub-step output with `[name]` for readable interleaved display.
 */

import type {
  WorkflowStep,
  AgentWorkflowStep,
  WorkflowState,
  AgentResponse,
  WorkflowMaxSteps,
  WorkflowResumePointEntry,
} from '../../models/types.js';
import type { InjectedReport } from '../instruction/prepared-instruction.js';
import { stepReportExecutionArgs } from '../step-completion.js';
import { isDynamicParallelSubSteps } from '../../models/types.js';
import { runAgent } from '../../../agents/runner.js';
import type { Phase1RecoveryContext } from '../../../shared/types/phase1-recovery.js';
import { getWorkflowResumeFrameKind, isWorkflowCallStep } from '../step-kind.js';
import { ParallelLogger } from './parallel-logger.js';
import { runReportPhase, ReportPhaseGenerationError } from '../phase-runner.js';
import { RuleDetectionExhaustedError } from '../evaluation/RuleDetectionExhaustedError.js';
import { WorkflowCallAbortedError } from './WorkflowCallAbortedError.js';
import { incrementStepIteration } from './state-manager.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { buildSessionKey } from '../session-key.js';
import type { OptionsBuilder } from './OptionsBuilder.js';
import type { StepExecutor } from './StepExecutor.js';
import type { WorkflowEngineOptions, PhaseName, PhasePromptParts, JudgeStageEntry, StepRunResult } from '../types.js';
import type { RuntimeStepResolution, StepProviderInfo } from '../types.js';
import type {
  WorkflowStepInactivityDeadline,
  WorkflowStepExecutionDeadlineContext,
} from './step-deadline.js';
import type { ParallelLoggerOptions } from './parallel-logger.js';
import type { RunAgentOptions } from '../../../agents/types.js';
import type {
  LiveInterventionChannel,
  PreparedLiveInterventionDelivery,
} from '../live-intervention/types.js';
import { resolveLiveInterventionPrompt } from '../live-intervention/prompt.js';
import {
  createLiveInterventionDeliveryCommitter,
  createScopedLiveInterventionChannel,
  type LiveInterventionDeliveryCommitter,
} from '../live-intervention/delivery.js';
import { createRoutingScope, resolveAutoRoutingBatch } from '../auto-routing/resolver.js';
import { buildRoutingWorkSnapshot } from '../auto-routing/snapshot.js';
import type { QualityGateRunResult, RunQualityGatesOptions } from '../quality-gates/types.js';
import { runQualityGates } from '../quality-gates/qualityGateRunner.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import { truncateUtf8PreservingMarker } from '../../../shared/utils/text.js';
import type { WorkflowCallRunner } from './WorkflowCallRunner.js';
import {
  getWorkflowCallChildExecutionState,
  type WorkflowCallSessionScope,
  type WorkflowCallIsolatedStateSync,
  type WorkflowCallSessionUpdate,
  type WorkflowCallSessionUpdates,
} from './WorkflowCallExecutor.js';
import { compactSessionBeforePhase1 } from './session-compaction.js';
import { Phase1ReportInputTracker } from '../instruction/report-inputs.js';
import { Phase1ExecutionLog } from '../phase1-execution-log.js';
import { getReportFiles } from '../output-contract-files.js';
import {
  discardPersonaSession,
  invalidateExpectedPersonaSession,
  invalidatePersonaSessionIfExpected,
  withoutExpectedPersonaSession,
  type SessionDiscard,
  type SessionDiscardCallback,
  type SessionDiscardPredicate,
} from './session-invalidation.js';
import { recordAgentUsageEvent } from './agent-usage-event.js';
import {
  aggregateConditionsOf,
  formatWorkflowRuleCondition,
  PARALLEL_TERMINAL_ERROR_LABEL,
  semanticLabelsOf,
} from '../../models/workflow-rule-condition.js';
import { evaluatePostExecutionRules } from './post-execution-rule-evaluator.js';
import { determineRuleTransition } from './transitions.js';
import { buildScopedStepIterationIdentity } from '../step-iteration-identity.js';
import { createRunFailure, isFreshRetryFailure } from '../run/run-failure.js';
import {
  completeObservedPhase1Attempt,
  executeObservedPhase1Attempt,
  PHASE1_EMPTY_OUTPUT_ERROR,
  type Phase1Attempt,
  phase1SessionRetryPolicy,
  runPhase1WithEmptyRecovery,
} from './phase1-empty-recovery.js';
import {
  fallbackContextForOperation,
  reviewerOperationOrigin,
  runtimeForOperation,
} from './fallback-operation.js';
import type { DynamicParallelSelectorCoordinator } from '../dynamic-parallel/selector-coordinator.js';
import { validateProviderModelRequirements } from '../provider-model-requirements.js';
import { formatCompletionRetryDiagnostic } from '../completion-retry.js';
import { Phase1ResumeRecoveryError } from '../phase1-recovery-result.js';
import { composeRecoveryInstruction } from '../progress-notes.js';
import { sumRetryCounts } from '../../models/response.js';
import { SessionDiscardedBeforeDispatch } from '../../../shared/types/session-dispatch.js';
import {
  AGENT_FAILURE_CATEGORIES,
  MAX_AGENT_FAILURE_MESSAGE_BYTES,
  createAgentFailureError,
  createProviderStreamParseError,
  isAgentFailureError,
  isProviderStreamParseError,
  isSessionResumeFailureCategory,
} from '../../../shared/types/agent-failure.js';

const log = createLogger('parallel-runner');
export const MAX_EXPLICIT_PARALLEL_ERROR_RETRIES = 3;

type ParallelSubStepResult = {
  subStep: WorkflowStep;
  response: AgentResponse;
  instruction: string;
  providerInfo?: StepRunResult['providerInfo'];
  durationMs?: number;
  qualityGateFailure?: boolean;
  workflowCallSessionUpdates?: WorkflowCallSessionUpdates;
  workflowCallSessionDiscards?: readonly SessionDiscard[];
  workflowCallStateSync?: WorkflowCallIsolatedStateSync;
  workflowCallFailure?: StepRunResult['workflowCallFailure'];
  workflowCallExecutionRejected?: boolean;
  executionRejected?: boolean;
  resumeRecoveryFailed?: boolean;
  freshRetryFailure?: AgentResponse;
  deferredFreshRetryFailure?: StepRunResult['deferredFreshRetryFailure'];
  terminalOperation?: StepRunResult['terminalOperation'];
  writtenReportNames?: readonly string[];
};

type ParallelTerminalStatus = 'error' | 'blocked' | 'rate_limited';

type RateLimitedAttemptConclusions = {
  readonly iteration: number;
  readonly stepIteration: number;
  readonly results: ReadonlyMap<string, ParallelSubStepResult>;
};

// Results of an earlier review round stay under the same sub-step names, so only the attempt
// that this fallback retries may supply results.
function selectReusableConclusions(
  conclusions: RateLimitedAttemptConclusions | undefined,
  step: WorkflowStep,
  stepIteration: number,
  fallback: RuntimeStepResolution['fallback'],
): ReadonlyMap<string, ParallelSubStepResult> {
  if (
    conclusions === undefined
    || fallback === undefined
    || fallback.stepName !== step.name
    || fallback.originalIteration !== conclusions.iteration
    || stepIteration !== conclusions.stepIteration
  ) {
    return new Map();
  }
  return conclusions.results;
}

type ParallelProgressNotesRequest = {
  readonly identityInstruction: string;
  retryInstruction: string;
};

class Phase1FreshRetryTimeoutError extends Error {
  constructor(cause: unknown, readonly resumedAfterRefusal: boolean) {
    super(getErrorMessage(cause), { cause });
    this.name = 'Phase1FreshRetryTimeoutError';
  }
}

class LiveInterventionParallelRestart extends Error {
  constructor(
    readonly delivery: PreparedLiveInterventionDelivery,
    readonly parentOccurrence?: number,
  ) {
    super('Parallel step must be rerun after a live intervention');
    this.name = 'LiveInterventionParallelRestart';
  }
}

class LiveInterventionParallelRestartRequested extends Error {
  constructor(readonly parentOccurrence?: number) {
    super('Parallel step restart requested after a live intervention');
    this.name = 'LiveInterventionParallelRestartRequested';
  }
}

interface ParallelAttemptState {
  readonly stepOutputs: Map<string, AgentResponse>;
  readonly structuredOutputs: Map<string, Record<string, unknown>>;
  readonly systemContexts: Map<string, Record<string, unknown>>;
  readonly effectResults: Map<string, Record<string, unknown>>;
  readonly lastOutput?: AgentResponse;
  readonly previousResponseSourcePath?: string;
  readonly userInputs: string[];
  readonly personaSessions: Map<string, string>;
  readonly stepIterations: Map<string, number>;
  readonly restoredStepIterationNames: Set<string>;
  readonly dynamicParallelSelections: WorkflowState['dynamicParallelSelections'];
  readonly activeDynamicParallelSelectionIdentity?: string;
  readonly dynamicFacetSelections: WorkflowState['dynamicFacetSelections'];
  readonly activeDynamicFacetSelectionIdentity?: string;
  readonly pendingFallback?: WorkflowState['pendingFallback'];
  readonly rateLimitFallbackState?: WorkflowState['rateLimitFallbackState'];
  readonly companion?: WorkflowState['companion'];
}

function captureParallelAttemptState(state: WorkflowState): ParallelAttemptState {
  return {
    stepOutputs: new Map(state.stepOutputs),
    structuredOutputs: new Map(state.structuredOutputs),
    systemContexts: new Map(state.systemContexts),
    effectResults: new Map(state.effectResults),
    ...(state.lastOutput === undefined ? {} : { lastOutput: state.lastOutput }),
    ...(state.previousResponseSourcePath === undefined
      ? {}
      : { previousResponseSourcePath: state.previousResponseSourcePath }),
    userInputs: [...state.userInputs],
    personaSessions: new Map(state.personaSessions),
    stepIterations: new Map(state.stepIterations),
    restoredStepIterationNames: new Set(state.restoredStepIterationNames),
    dynamicParallelSelections: new Map(state.dynamicParallelSelections),
    ...(state.activeDynamicParallelSelectionIdentity === undefined
      ? {}
      : { activeDynamicParallelSelectionIdentity: state.activeDynamicParallelSelectionIdentity }),
    dynamicFacetSelections: new Map(state.dynamicFacetSelections),
    ...(state.activeDynamicFacetSelectionIdentity === undefined
      ? {}
      : { activeDynamicFacetSelectionIdentity: state.activeDynamicFacetSelectionIdentity }),
    ...(state.pendingFallback === undefined ? {} : { pendingFallback: state.pendingFallback }),
    ...(state.rateLimitFallbackState === undefined
      ? {}
      : { rateLimitFallbackState: state.rateLimitFallbackState }),
    ...(state.companion === undefined ? {} : { companion: structuredClone(state.companion) }),
  };
}

function restoreParallelAttemptState(state: WorkflowState, snapshot: ParallelAttemptState): void {
  state.stepOutputs.clear();
  for (const [key, value] of snapshot.stepOutputs) state.stepOutputs.set(key, value);
  state.structuredOutputs.clear();
  for (const [key, value] of snapshot.structuredOutputs) state.structuredOutputs.set(key, value);
  state.systemContexts.clear();
  for (const [key, value] of snapshot.systemContexts) state.systemContexts.set(key, value);
  state.effectResults.clear();
  for (const [key, value] of snapshot.effectResults) state.effectResults.set(key, value);
  state.lastOutput = snapshot.lastOutput;
  state.previousResponseSourcePath = snapshot.previousResponseSourcePath;
  state.userInputs.splice(0, state.userInputs.length, ...snapshot.userInputs);
  state.personaSessions.clear();
  for (const [key, value] of snapshot.personaSessions) state.personaSessions.set(key, value);
  state.stepIterations.clear();
  for (const [key, value] of snapshot.stepIterations) state.stepIterations.set(key, value);
  state.restoredStepIterationNames.clear();
  for (const value of snapshot.restoredStepIterationNames) state.restoredStepIterationNames.add(value);
  state.dynamicParallelSelections.clear();
  for (const [key, value] of snapshot.dynamicParallelSelections) state.dynamicParallelSelections.set(key, value);
  state.activeDynamicParallelSelectionIdentity = snapshot.activeDynamicParallelSelectionIdentity;
  state.dynamicFacetSelections.clear();
  for (const [key, value] of snapshot.dynamicFacetSelections) state.dynamicFacetSelections.set(key, value);
  state.activeDynamicFacetSelectionIdentity = snapshot.activeDynamicFacetSelectionIdentity;
  state.pendingFallback = snapshot.pendingFallback;
  state.rateLimitFallbackState = snapshot.rateLimitFallbackState;
  state.companion = snapshot.companion === undefined ? undefined : structuredClone(snapshot.companion);
}

function hasPendingOutsideDelivery(
  channel: WorkflowEngineOptions['liveIntervention'],
  delivery: PreparedLiveInterventionDelivery | undefined,
): boolean {
  if (channel === undefined) return false;
  const deliveredIds = new Set(delivery?.instructionIds ?? []);
  return channel.read().instructions.some((instruction) => (
    instruction.state === 'pending' && !deliveredIds.has(instruction.instructionId)
  ));
}

function isAgentParallelSubStep(step: WorkflowStep): step is AgentWorkflowStep {
  return !isWorkflowCallStep(step) && step.kind !== 'system';
}

async function runWithExecutionDeadline<T>(
  context: WorkflowStepExecutionDeadlineContext | undefined,
  deadline: WorkflowStepInactivityDeadline | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  if (context === undefined || deadline === undefined) {
    return operation();
  }
  return context.runWith(deadline, operation);
}

/**
 * Simple semaphore for controlling concurrency.
 * Limits the number of concurrent async operations.
 * Same implementation as ArpeggioRunner's Semaphore.
 */
class Semaphore {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  async acquire(): Promise<void> {
    if (this.running < this.maxConcurrency) {
      this.running++;
      return;
    }
    return new Promise<void>((resolve) => {
      this.waiting.push(resolve);
    });
  }

  release(): void {
    if (this.waiting.length > 0) {
      const next = this.waiting.shift()!;
      next();
    } else {
      this.running--;
    }
  }
}

export interface ParallelRunnerDeps {
  readonly onSessionDiscard?: SessionDiscardCallback;
  readonly isSessionDiscarded?: SessionDiscardPredicate;
  readonly optionsBuilder: OptionsBuilder;
  readonly stepExecutor: StepExecutor;
  readonly engineOptions: WorkflowEngineOptions;
  readonly getAbortSignal?: () => AbortSignal | undefined;
  readonly runWithoutInactivityTimeout?: RunQualityGatesOptions['runWithoutInactivityTimeout'];
  readonly getCwd: () => string;
  readonly getReviewScope?: () => import('../review-scope.js').TaskReviewScope;
  readonly machineCheckAttempts?: import('../machine-checks/attempts.js').MachineCheckAttemptTracker;
  readonly machineCheckEvidence?: import('../../models/machine-check-types.js').MachineCheckEvidence[];
  readonly getRunPaths?: () => import('../run/run-paths.js').RunPaths;
  readonly dynamicParallelSelector: DynamicParallelSelectorCoordinator;
  readonly getWorkflowName: () => string;
  readonly getTask: () => string;
  readonly getInteractive: () => boolean;
  readonly observabilityEnabled: boolean;
  readonly observabilityRunId?: string;
  readonly sanitizeObservabilityText?: (text: string) => string;
  readonly getCurrentWorkflowStack?: () => WorkflowResumePointEntry[] | undefined;
  readonly emitEvent: (event: string, ...args: unknown[]) => void;
  readonly getWorkflowCallRunner?: () => WorkflowCallRunner;
  readonly beginReportExecution?: (step: WorkflowStep, parallelParentStepName: string) => string | undefined;
  readonly finishReportExecution?: (id: string, completed: boolean, reviewGatePending?: true) => void;
  readonly carryReportsIntoActiveExecution?: (
    step: WorkflowStep,
    parallelParentStepName: string,
    reportNames: readonly string[],
  ) => void;
  readonly carryWorkflowCallReportsIntoActiveExecution?: (
    step: WorkflowStep,
    parallelParentStepName: string,
  ) => void;
  readonly claimStepOccurrence: (
    step: WorkflowStep,
    resumeStackPrefix: readonly WorkflowResumePointEntry[],
  ) => number;
  readonly updateMaxSteps: (maxSteps: WorkflowMaxSteps) => void;
  readonly setActiveResumePoint: (
    step: WorkflowStep,
    iteration: number,
    occurrence: number,
  ) => void;
  readonly getRunId: () => string;
  readonly runQualityGates: (options: {
    qualityGates: WorkflowStep['qualityGates'];
    projectRoot: string;
    step: WorkflowStep;
    childProcessEnv?: Readonly<Record<string, string>>;
    signal?: AbortSignal;
    observabilityEnabled: boolean;
    runId?: string;
    workflowName?: string;
  }) => Promise<QualityGateRunResult>;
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
}

export class ParallelRunner {
  private readonly explicitErrorAttemptsByStep = new Map<string, number>();
  private readonly rateLimitedAttemptConclusionsByStep = new Map<string, RateLimitedAttemptConclusions>();

  constructor(
    private readonly deps: ParallelRunnerDeps,
  ) {}

  private resolveAbortSignal(): AbortSignal | undefined {
    return this.deps.getAbortSignal?.() ?? this.deps.engineOptions.abortSignal;
  }

  /**
   * Run a parallel step: execute all sub-steps concurrently, then aggregate results.
   * The aggregated output becomes the parent step response for rules evaluation.
   */
  async runParallelStep(
    step: WorkflowStep,
    state: WorkflowState,
    task: string,
    maxSteps: WorkflowMaxSteps,
    updatePersonaSession: (persona: string, sessionId: string | undefined) => void,
    runtime?: RuntimeStepResolution,
    activeStepIteration?: number,
    executionDeadlineContext?: WorkflowStepExecutionDeadlineContext,
    machineCheckParentEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
  ): Promise<StepRunResult> {
    const liveIntervention = this.deps.engineOptions.liveIntervention;
    const attemptIteration = state.iteration;
    const previousConclusions = this.rateLimitedAttemptConclusionsByStep.get(step.name);
    this.rateLimitedAttemptConclusionsByStep.delete(step.name);
    let attemptState = captureParallelAttemptState(state);
    const discardedSessions = new Map<string, Set<string>>();
    const recordDiscardedSession = (sessionKey: string, sessionId: string): boolean => {
      const ids = discardedSessions.get(sessionKey);
      if (sessionId === 'new' || ids?.has(sessionId)) {
        return false;
      }
      if (ids === undefined) discardedSessions.set(sessionKey, new Set([sessionId]));
      else ids.add(sessionId);
      attemptState = {
        ...attemptState,
        personaSessions: withoutExpectedPersonaSession(attemptState.personaSessions, sessionKey, sessionId),
      };
      return true;
    };
    // Progress notes identity and the active retry request outlive rolled-back parallel attempts.
    const progressNotesRequests = new Map<string, ParallelProgressNotesRequest>();
    const lastOutput = state.lastOutput;
    const previousFailures = state.currentStep === step.name && lastOutput?.persona === step.name
      ? lastOutput.parallelBeforeReportGateFailures
      : undefined;
    // Keep the diagnostic until a successful check is accepted with its attempt.
    const pendingGateFailures = new Map(previousFailures?.map((failure) => [failure.persona, failure]));
    const invalidatedSessions = new Map<string, string>();
    const restoreAttemptState = (): void => {
      restoreParallelAttemptState(state, attemptState);
      for (const [sessionKey, sessionId] of invalidatedSessions) {
        invalidatePersonaSessionIfExpected(state, sessionKey, sessionId, updatePersonaSession);
      }
      invalidatedSessions.clear();
    };
    let liveDelivery = liveIntervention !== undefined
      && liveIntervention.read().pending > 0
      ? await liveIntervention.prepareDelivery({
          language: this.deps.engineOptions.language,
          mode: 'next_step',
          step: step.name,
          phase: 1,
          target: 'parallel_step',
        })
      : undefined;

    while (true) {
      const liveDeliveryCommitter = createLiveInterventionDeliveryCommitter(
        liveIntervention,
        liveDelivery,
        undefined,
      );
      try {
        const result = await this.runParallelStepAttempt(
          step,
          state,
          task,
          maxSteps,
          updatePersonaSession,
          invalidatedSessions,
          recordDiscardedSession,
          discardedSessions,
          progressNotesRequests,
          pendingGateFailures,
          attemptIteration,
          previousConclusions,
          runtime,
          activeStepIteration,
          executionDeadlineContext,
          liveDelivery,
          liveDeliveryCommitter,
          machineCheckParentEntry,
        );
        await liveDeliveryCommitter?.settle();
        return result;
      } catch (error) {
        await liveDeliveryCommitter?.settle();
        if (error instanceof LiveInterventionParallelRestartRequested) {
          if (liveIntervention === undefined) {
            throw error;
          }
          restoreAttemptState();
          this.deps.stepExecutor.drainReportFiles();
          if (error.parentOccurrence !== undefined) {
            this.deps.setActiveResumePoint(step, state.iteration, error.parentOccurrence);
          }
          liveDelivery = await liveIntervention.prepareDelivery({
            language: this.deps.engineOptions.language,
            mode: 'next_step',
            step: step.name,
            phase: 1,
            target: 'parallel_restart',
          });
          continue;
        }
        if (!(error instanceof LiveInterventionParallelRestart)) {
          throw error;
        }
        restoreAttemptState();
        this.deps.stepExecutor.drainReportFiles();
        if (error.parentOccurrence !== undefined) {
          this.deps.setActiveResumePoint(step, state.iteration, error.parentOccurrence);
        }
        liveDelivery = error.delivery;
      }
    }
  }

  /** Run one parallel step attempt, aggregate part results, and preserve terminal continuation/auth failures across phases. */
  private async runParallelStepAttempt(
    step: WorkflowStep,
    state: WorkflowState,
    task: string,
    maxSteps: WorkflowMaxSteps,
    updatePersonaSession: (persona: string, sessionId: string | undefined) => void,
    invalidatedSessions: Map<string, string>,
    recordDiscardedSession: (sessionKey: string, sessionId: string) => boolean,
    discardedSessions: ReadonlyMap<string, ReadonlySet<string>>,
    progressNotesRequests: Map<string, ParallelProgressNotesRequest>,
    pendingGateFailures: Map<string, AgentResponse>,
    attemptIteration: number,
    previousConclusions: RateLimitedAttemptConclusions | undefined,
    runtime?: RuntimeStepResolution,
    activeStepIteration?: number,
    executionDeadlineContext?: WorkflowStepExecutionDeadlineContext,
    liveDelivery?: PreparedLiveInterventionDelivery,
    liveDeliveryCommitter?: LiveInterventionDeliveryCommitter,
    machineCheckParentEntry?: import('../machine-checks/attempts.js').MachineCheckEntry,
  ): Promise<StepRunResult> {
    if (!step.parallel) {
      throw new Error(`Step "${step.name}" has no parallel sub-steps`);
    }
    const liveIntervention = this.deps.engineOptions.liveIntervention;
    const invalidatedSessionKeys = new Set<string>();
    const isSessionDiscarded = (sessionKey: string, sessionId: string): boolean => (
      discardedSessions.get(sessionKey)?.has(sessionId) === true
      || this.deps.isSessionDiscarded?.(sessionKey, sessionId) === true
    );
    const resolveSessionId = (sessionKey: string, sessionId: string | undefined): string | undefined => (
      sessionId !== undefined && isSessionDiscarded(sessionKey, sessionId) ? undefined : sessionId
    );
    const updatePersonaSessionForAttempt = (sessionKey: string, sessionId: string | undefined): void => {
      if (sessionId !== undefined && (invalidatedSessionKeys.has(sessionKey)
        || resolveSessionId(sessionKey, sessionId) === undefined)) {
        return;
      }
      updatePersonaSession(sessionKey, sessionId);
    };
    const onSessionDiscard = (key: string, id: string): boolean => {
      if (!recordDiscardedSession(key, id)) return false;
      this.deps.onSessionDiscard?.(key, id);
      return true;
    };
    const workflowCallDiscards: SessionDiscard[] = [];
    const onWorkflowCallSessionDiscard: SessionDiscardCallback = (key, id) => {
      if (onSessionDiscard(key, id)) workflowCallDiscards.push({ sessionKey: key, sessionId: id });
    };
    const discardSession = (sessionKey: string, sessionId: string | undefined): void => {
      discardPersonaSession(state, sessionKey, sessionId, updatePersonaSessionForAttempt, onSessionDiscard);
    };
    const recordSessionInvalidation = (sessionKey: string, expectedSessionId: string | undefined): void => {
      if (
        expectedSessionId !== undefined
        && expectedSessionId !== 'new'
        && state.personaSessions.get(sessionKey) === expectedSessionId
      ) {
        invalidatedSessionKeys.add(sessionKey);
        invalidatedSessions.set(sessionKey, expectedSessionId);
      }
    };
    const invalidateSessionIfExpected = (sessionKey: string, expectedSessionId: string | undefined): void => {
      recordSessionInvalidation(sessionKey, expectedSessionId);
      invalidatePersonaSessionIfExpected(
        state,
        sessionKey,
        expectedSessionId,
        updatePersonaSessionForAttempt,
      );
    };
    let restartRequested = false;
    const requestRestart = (parentOccurrence?: number): never => {
      if (liveIntervention === undefined) {
        throw new Error('Live intervention restart requested without a live intervention channel');
      }
      restartRequested = true;
      throw new LiveInterventionParallelRestartRequested(parentOccurrence);
    };
    const deferredFreshRetryFailures = new Map<string, NonNullable<StepRunResult['deferredFreshRetryFailure']>>();
    const restartIfLiveInterventionPending = (parentOccurrence?: number): void => {
      throwIfAbortRequested();
      if (deferredFreshRetryFailures.size === 0 && hasPendingOutsideDelivery(liveIntervention, liveDelivery)) {
        requestRestart(parentOccurrence);
      }
    };
    const stepIteration = activeStepIteration ?? incrementStepIteration(state, step.name);
    let subSteps: WorkflowStep[];
    if (!isDynamicParallelSubSteps(step.parallel)) {
      subSteps = step.parallel;
    } else if (step.parallel.selection.mode === 'replace' && pendingGateFailures.size > 0) {
      subSteps = this.deps.dynamicParallelSelector.reuseSelectionForGateRetry(
        step, state, pendingGateFailures.keys(),
      );
    } else {
      const selectorProvider = this.deps.engineOptions.selectorProvider;
      const key = 'parallel-selector';
      const deadline = selectorProvider === undefined
        ? undefined
        : executionDeadlineContext?.begin(key, selectorProvider);
      try {
        subSteps = await runWithExecutionDeadline(
          executionDeadlineContext,
          deadline,
          () => this.deps.dynamicParallelSelector.selectParticipants(step, state, task),
        );
      } finally {
        if (deadline !== undefined) executionDeadlineContext?.finish(key);
      }
    }
    const machineCheckAbortController = subSteps.some((subStep) => (
      isWorkflowCallStep(subStep) || (subStep.machineChecks?.length ?? 0) > 0
    ))
      ? new AbortController()
      : undefined;
    const throwIfAbortRequested = (): void => {
      this.resolveAbortSignal()?.throwIfAborted();
      machineCheckAbortController?.signal.throwIfAborted();
    };
    // The active deadline can hide the workflow signal once a sub-step enters its scope.
    const workflowAbortSignal = this.resolveAbortSignal();
    const throwIfRunAborted = (): void => {
      workflowAbortSignal?.throwIfAborted();
      machineCheckAbortController?.signal.throwIfAborted();
    };
    const dispatchedFreshRetries = new Map<string, NonNullable<Phase1Attempt['freshRetryReason']>>();
    const trackPhase1Dispatch = (
      stepName: string,
      attempt: Phase1Attempt,
      onDispatch: RunAgentOptions['onDispatch'],
    ): RunAgentOptions['onDispatch'] => {
      dispatchedFreshRetries.delete(stepName);
      const reason = attempt.freshRetryReason;
      if (reason === undefined) return onDispatch;
      return (permissionMode) => {
        dispatchedFreshRetries.set(stepName, reason);
        onDispatch?.(permissionMode);
      };
    };
    const preserveFreshRetryTimeout = (stepName: string, signal: AbortSignal | undefined): void => {
      throwIfRunAborted();
      if (signal?.aborted === true) {
        const reason = dispatchedFreshRetries.get(stepName);
        if (reason !== undefined) throw new Phase1FreshRetryTimeoutError(signal.reason, reason === 'resume_refusal_fresh');
        signal.throwIfAborted();
      }
    };
    const hasPendingIntervention = (): boolean => (
      restartRequested || hasPendingOutsideDelivery(liveIntervention, liveDelivery)
    );
    const resolveSubStepAbortSignal = (agentAbortSignal?: AbortSignal): AbortSignal | undefined => {
      if (machineCheckAbortController === undefined) return agentAbortSignal;
      const signals = [...new Set([
        workflowAbortSignal,
        agentAbortSignal,
        machineCheckAbortController.signal,
      ])].filter((signal) => signal !== undefined);
      return signals.length === 1
        ? machineCheckAbortController.signal
        : AbortSignal.any(signals);
    };
    throwIfAbortRequested();
    log.debug('Running parallel step', {
      step: step.name,
      subSteps: subSteps.map(s => s.name),
      stepIteration,
    });

    // Create parallel logger for prefixed output (only when streaming is enabled)
    const parallelLogger = this.deps.engineOptions.onStream
      ? new ParallelLogger(this.buildParallelLoggerOptions(step.name, stepIteration, subSteps.map((s) => s.name), state.iteration, maxSteps))
      : undefined;

    const parentPm = runtime
      ? this.deps.optionsBuilder.resolveStepProviderModel(step, runtime)
      : this.deps.optionsBuilder.resolveStepProviderModel(step);
    const parentRuleCtx = {
      state,
      interactive: this.deps.getInteractive(),
    };

    // Create semaphore for concurrency control (if configured)
    const semaphore = step.concurrency != null
      ? new Semaphore(step.concurrency)
      : undefined;
    if (semaphore) {
      log.debug('Concurrency limit enabled', { step: step.name, concurrency: step.concurrency });
    }
    // A live instruction has to reach every sub-step, so an attempt that delivers one reuses nothing.
    const reusableConclusions = selectReusableConclusions(
      liveDelivery === undefined ? previousConclusions : undefined,
      step,
      stepIteration,
      runtime?.fallback,
    );
    const reusedResults = new Map(subSteps.flatMap((subStep) => {
      const result = reusableConclusions.get(subStep.name);
      return result === undefined ? [] : [[subStep.name, result] as const];
    }));
    for (const [name, result] of reusedResults) {
      if (result.deferredFreshRetryFailure !== undefined) {
        deferredFreshRetryFailures.set(name, result.deferredFreshRetryFailure);
      }
    }
    const agentSubSteps = subSteps.filter(isAgentParallelSubStep)
      .filter((subStep) => !reusedResults.has(subStep.name));
    const configuredProviderInfoByStep = new Map(agentSubSteps.map((subStep) => {
      const providerInfo = this.deps.optionsBuilder.resolveStepProviderModelBeforeAutoRouting(subStep, runtime);
      validateProviderModelRequirements(providerInfo.provider, providerInfo.model, {
        modelFieldName: `Configuration error: parallel sub-step "${subStep.name}" model`,
        modelSource: providerInfo.modelSource,
      });
      return [subStep.name, providerInfo];
    }));
    const autoRouting = this.deps.engineOptions.autoRouting;
    let routedProviderInfoByStep = new Map<string, StepProviderInfo>();
    if (autoRouting !== undefined) {
      const routingKey = `parallel:auto-routing:${step.name}`;
      const routingDeadline = executionDeadlineContext?.begin(routingKey, {
        provider: autoRouting.router.provider,
        providerOptions: autoRouting.router.providerOptions,
      });
      try {
        routedProviderInfoByStep = await runWithExecutionDeadline(executionDeadlineContext, routingDeadline, () => resolveAutoRoutingBatch({
          autoRouting,
          concurrency: step.concurrency,
          items: agentSubSteps.map((subStep) => ({
            id: subStep.name,
            workflowMeta: this.deps.optionsBuilder.buildWorkflowMeta(step, runtime),
            scope: createRoutingScope({
              workflow: this.deps.getWorkflowName(),
              parentStep: step.name,
              workItem: subStep.name,
            }),
            step: {
              name: subStep.name,
              tags: subStep.tags,
              personaKey: subStep.providerRoutingPersonaKey,
              instruction: subStep.instruction,
            },
            snapshot: buildRoutingWorkSnapshot({
              goal: task,
              userInputs: state.userInputs,
              retryNote: this.deps.engineOptions.retryNote,
              step: {
                name: subStep.name,
                tags: subStep.tags ?? [],
                personaKey: subStep.providerRoutingPersonaKey,
                instruction: subStep.instruction,
                stepType: 'parallel',
                edit: subStep.edit,
                passPreviousResponse: subStep.passPreviousResponse === true,
              },
              lastOutput: runtime?.fallback === undefined
                ? state.lastOutput?.content
                : undefined,
              sensitiveValues: this.deps.engineOptions.routingSensitiveValues,
            }),
            currentProviderInfo: configuredProviderInfoByStep.get(subStep.name)!,
          })),
          estimator: this.deps.engineOptions.autoRoutingEstimator,
          runtime: this.deps.engineOptions.routingRuntime,
          logger: log,
          abortSignal: this.resolveAbortSignal(),
          ...this.deps.optionsBuilder.buildDeadlineActivityCallbacks(
            routingKey,
            routingDeadline?.recordActivity,
          ),
        }));
      } finally {
        executionDeadlineContext?.finish(routingKey);
      }
    }
    const workflowCallResumeStack = subSteps.some(isWorkflowCallStep)
      ? this.requireParallelResumeStack(step, stepIteration)
      : undefined;
    if (machineCheckParentEntry !== undefined) {
      this.deps.machineCheckAttempts?.registerParallelInvocation(
        machineCheckParentEntry,
        workflowCallResumeStack ?? this.requireParallelResumeStack(step, stepIteration),
      );
    }
    const parallelParentOccurrence = workflowCallResumeStack === undefined ? undefined : stepIteration;
    const providerInfoByStep = new Map(agentSubSteps.map((subStep) => {
      const routedProviderInfo = routedProviderInfoByStep.get(subStep.name);
      const subRuntime = routedProviderInfo === undefined
        ? runtime
        : { ...runtime, providerInfo: routedProviderInfo };
      const providerInfo = routedProviderInfo === undefined
        ? (runtime
          ? this.deps.optionsBuilder.resolveStepProviderModel(subStep, runtime)
          : this.deps.optionsBuilder.resolveStepProviderModel(subStep))
        : this.deps.optionsBuilder.resolveStepProviderModel(subStep, subRuntime);
      validateProviderModelRequirements(providerInfo.provider, providerInfo.model, {
        modelFieldName: `Configuration error: parallel sub-step "${subStep.name}" model`,
        modelSource: providerInfo.modelSource,
      });
      return [subStep.name, providerInfo];
    }));

    const runWithSubStepDeadline = async <T>(subStep: WorkflowStep, operation: () => Promise<T>): Promise<T> => {
      if (executionDeadlineContext === undefined || !isAgentParallelSubStep(subStep)) {
        return operation();
      }
      const providerInfo = providerInfoByStep.get(subStep.name);
      if (providerInfo === undefined) {
        throw new Error(`Provider preflight result is missing for parallel sub-step "${subStep.name}"`);
      }
      // Preparation and execution each hold their own semaphore slot. The wait between them has no active provider.
      const key = `parallel:${subStep.name}`;
      const deadline = executionDeadlineContext.begin(key, providerInfo);
      try {
        return await executionDeadlineContext.runWith(deadline, operation);
      } catch (error) {
        if (error instanceof Phase1ResumeRecoveryError) preserveFreshRetryTimeout(subStep.name, deadline.signal);
        throw error;
      } finally {
        executionDeadlineContext.finish(key);
      }
    };

    const passedBeforeReportGates = new Set<string>();
    const subStepStartedAtByName = new Map<string, number>();
    const subStepInstructionByName = new Map<string, string>();
    const phase1ProviderInfoByStep = new Map<string, StepProviderInfo>();
    const dynamicFacetIdentityPath = this.deps.getCurrentWorkflowStack?.() ?? [];
    // The rate-limited attempt gave back the iteration of every sub-step, including the reused ones.
    const reusedSubIterations = new Map(subSteps.filter((subStep) => reusedResults.has(subStep.name)).map((subStep) => [
      subStep.name,
      incrementStepIteration(state, buildScopedStepIterationIdentity(subStep.name, [step.name])),
    ]));
    const preparationResults = await Promise.allSettled(
      agentSubSteps.map(async (subStep) => {
        if (semaphore) {
          await semaphore.acquire();
        }
        try {
          return await runWithSubStepDeadline(
            subStep,
            async () => {
              const subIteration = incrementStepIteration(
                state,
                buildScopedStepIterationIdentity(subStep.name, [step.name]),
              );
              const executableSubStep = await this.deps.stepExecutor.prepareDynamicFacetStep(
                subStep,
                state,
                task,
                subIteration,
                { identityPath: dynamicFacetIdentityPath },
              );
              return [subStep.name, { executableSubStep, subIteration }] as const;
            },
          );
        } finally {
          if (semaphore) {
            semaphore.release();
          }
        }
      }),
    );
    const preparationFailure = preparationResults.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (preparationFailure !== undefined) {
      throw preparationFailure.reason;
    }
    const preparedAgentSubSteps = new Map(preparationResults.map((result) => {
      if (result.status !== 'fulfilled') {
        throw result.reason;
      }
      return result.value;
    }));

    // Run all sub-steps concurrently only after every dynamic facet selector succeeds.
    // When semaphore is set, at most `concurrency` sub-steps execute simultaneously.
    const settled = await Promise.allSettled(
      subSteps.map(async (subStep, index) => {
        const reusedResult = reusedResults.get(subStep.name);
        if (reusedResult !== undefined) {
          state.stepOutputs.set(subStep.name, reusedResult.response);
          // The retried parent starts a new report execution and participation record, so the
          // reports of the first attempt have to be recorded there again.
          if (isWorkflowCallStep(subStep)) {
            this.deps.carryWorkflowCallReportsIntoActiveExecution?.(subStep, step.name);
          } else {
            const subIteration = reusedSubIterations.get(subStep.name);
            if (
              subIteration === undefined
              || reusedResult.providerInfo === undefined
              || reusedResult.writtenReportNames === undefined
            ) {
              throw new Error(`Reused parallel sub-step "${subStep.name}" has no execution to report`);
            }
            this.deps.carryReportsIntoActiveExecution?.(subStep, step.name, reusedResult.writtenReportNames);
            this.deps.stepExecutor.emitStepReports(
              subStep,
              {
                iteration: state.iteration,
                resumeStepName: step.name,
                stepIteration: subIteration,
                providerInfo: reusedResult.providerInfo,
              },
              reusedResult.writtenReportNames,
            );
          }
          return reusedResult;
        }
        if (semaphore) {
          await semaphore.acquire();
        }
        let reportExecution: string | undefined;
        let injectedReports: readonly InjectedReport[] | undefined;
        let completed = false;
        let pendingReportGate: true | undefined;
        try {
          throwIfAbortRequested();
          reportExecution = this.deps.beginReportExecution?.(subStep, step.name);
          restartIfLiveInterventionPending();
          const startedAt = Date.now();
          subStepStartedAtByName.set(subStep.name, startedAt);
          const result = await runWithSubStepDeadline(
            subStep,
            async () => {
          if (isWorkflowCallStep(subStep)) {
            if (workflowCallResumeStack === undefined) {
              throw new Error(
                `Parallel workflow_call sub-step "${subStep.name}" has no parent resume stack`,
              );
            }
            const scopedWorkflowCallLiveIntervention = liveIntervention !== undefined
              ? createScopedLiveInterventionChannel(
                  liveIntervention,
                  liveDelivery,
                  liveDeliveryCommitter,
                )
              : undefined;
            subStepInstructionByName.set(subStep.name, '');
            const child = await this.runWorkflowCallSubStep(
              step.inputReports === undefined || subStep.inputReports !== undefined
                ? subStep
                : { ...subStep, inputReports: step.inputReports },
              state,
              runtime,
              startedAt,
              workflowCallResumeStack,
              { isDiscarded: isSessionDiscarded, onSessionDiscard: onWorkflowCallSessionDiscard },
              scopedWorkflowCallLiveIntervention,
              resolveSubStepAbortSignal(),
            );
            if (child.deferredFreshRetryFailure !== undefined) {
              deferredFreshRetryFailures.set(subStep.name, child.deferredFreshRetryFailure);
            }
            return child;
          }
          if (!isAgentParallelSubStep(subStep)) {
            throw new Error(`Unsupported parallel sub-step kind for "${subStep.name}"`);
          }

          const routedRuntime = routedProviderInfoByStep.has(subStep.name)
            ? {
                ...runtime,
                providerInfo: routedProviderInfoByStep.get(subStep.name)!,
              }
            : runtime;
          const subRuntime = runtimeForOperation(
            routedRuntime,
            reviewerOperationOrigin(subStep.name),
            routedRuntime?.providerInfo,
          );
          const preparedSubStep = preparedAgentSubSteps.get(subStep.name);
          if (preparedSubStep === undefined) {
            throw new Error(`Prepared parallel sub-step is missing for "${subStep.name}"`);
          }
          const { executableSubStep, subIteration } = preparedSubStep;
          const gateFailure = pendingGateFailures.get(subStep.name);
          const continueMachineChecks = liveDelivery?.context.target !== 'parallel_restart'
            && (gateFailure !== undefined || machineCheckParentEntry?.continued === true);
          const machineCheckEntry = machineCheckParentEntry === undefined
            ? undefined
            : this.deps.machineCheckAttempts?.beginParallelSubStep(
                machineCheckParentEntry,
                subStep.name,
                continueMachineChecks,
              );
          const subInstruction = this.deps.stepExecutor.prepareInstruction(
            step.inputReports === undefined || executableSubStep.inputReports !== undefined
              ? executableSubStep
              : { ...executableSubStep, inputReports: step.inputReports },
            subIteration,
            state,
            task,
            maxSteps,
            fallbackContextForOperation(
              subRuntime,
              reviewerOperationOrigin(subStep.name),
            ),
            undefined,
            { gateFailure },
            machineCheckEntry,
          );
          injectedReports = subInstruction.declaredReports ?? [];
          const phase1Instruction = [subInstruction.text, resolveLiveInterventionPrompt(
            liveIntervention, liveDelivery, this.deps.engineOptions.language,
          )]
            .filter((part) => part.length > 0)
            .join('\n\n');
          const reportInputTracker = new Phase1ReportInputTracker(subInstruction.reportInputs);
          const phase1ExecutionLog = getReportFiles(subStep.outputContracts).length > 0
            ? new Phase1ExecutionLog()
            : undefined;
          subStepInstructionByName.set(subStep.name, phase1Instruction);
          const parentIteration = state.iteration;
          const preflightPm = providerInfoByStep.get(subStep.name);
          if (preflightPm === undefined) {
            throw new Error(`Provider preflight result is missing for parallel sub-step "${subStep.name}"`);
          }
          // A fallback retry runs on the fallback provider, so session keys and usage must follow it.
          const subPm = subRuntime?.fallback === undefined
            ? preflightPm
            : this.deps.optionsBuilder.resolveStepProviderModel(executableSubStep, subRuntime);
          const subRuleCtx = {
            state,
            interactive: this.deps.getInteractive(),
          };

        // Phase 1: main execution (Write excluded if sub-step has report)
        const subExecutionRuntime = {
          ...subRuntime,
          workflowAssignment: {
            stepName: subStep.name,
            parallelParent: step.name,
            stepIteration: subIteration,
            iteration: parentIteration,
            maxSteps,
          },
        };
        const phase1Options = this.deps.optionsBuilder.buildAgentOptions(executableSubStep, subExecutionRuntime);
        const subSessionKey = buildSessionKey(executableSubStep, {
          provider: subPm.provider,
          model: subPm.model,
          mcpServerIdentity: phase1Options.mcpServerIdentity,
        });
        const abortSignal = resolveSubStepAbortSignal(phase1Options.abortSignal);
        const baseOptions: RunAgentOptions = {
          ...phase1Options,
          sessionId: resolveSessionId(subSessionKey, phase1Options.sessionId),
          abortSignal,
          progressNotes: this.deps.optionsBuilder.buildProgressNotesRequest(executableSubStep, subInstruction.reviewScope),
        };
        let progressNotesRequest = progressNotesRequests.get(subStep.name);
        if (progressNotesRequest === undefined) {
          progressNotesRequest = { identityInstruction: phase1Instruction, retryInstruction: '' };
          progressNotesRequests.set(subStep.name, progressNotesRequest);
        }
        // Each restart's Phase 1 already contains the full live delivery history.
        const phase1RecoveryInstruction = composeRecoveryInstruction(
          phase1Instruction, progressNotesRequest.retryInstruction,
        );
        try {
          await compactSessionBeforePhase1(executableSubStep, {
            ...baseOptions,
            validateSessionForDispatch: (candidate) => {
              if (candidate !== undefined && resolveSessionId(subSessionKey, candidate) === undefined) {
                throw new SessionDiscardedBeforeDispatch(candidate);
              }
            },
          });
        } catch (error) {
          if (baseOptions.abortSignal?.aborted !== true) {
            invalidateSessionIfExpected(subSessionKey, baseOptions.sessionId);
          }
          throw error;
        }
        // Preserve provider activity/logging while replacing only the display callback.
        const agentOptions: RunAgentOptions = parallelLogger
          ? {
              ...baseOptions,
              onStream: this.deps.optionsBuilder.buildProviderStream(
                executableSubStep,
                subPm.provider,
                subPm.model,
                parallelLogger.createStreamHandler(subStep.name, index),
              ),
            }
          : baseOptions;
        const recordingAgentOptions: RunAgentOptions = phase1ExecutionLog === undefined
          ? agentOptions
          : {
              ...agentOptions,
              onStream: (event) => {
                phase1ExecutionLog.recordEvent(event);
                agentOptions.onStream?.(event);
              },
              onDispatch: (permissionMode) => {
                agentOptions.onDispatch?.(permissionMode);
                phase1ExecutionLog.markDispatched();
              },
            };
        const agentCallOptions: RunAgentOptions = liveDeliveryCommitter === undefined
          ? recordingAgentOptions
          : {
              ...recordingAgentOptions,
              onDispatch: (permissionMode) => {
                recordingAgentOptions.onDispatch?.(permissionMode);
                liveDeliveryCommitter.onDispatch(permissionMode);
                reportInputTracker.recordDelivery(liveDelivery);
              },
            };
        const promptResolvedAttempts = new Set<number>();
        abortSignal?.throwIfAborted();
        phase1ProviderInfoByStep.set(subStep.name, subPm);
        const phase1Result = await runPhase1WithEmptyRecovery({
          abortSignal: agentCallOptions.abortSignal,
          workflowMeta: agentOptions.workflowMeta,
          language: agentOptions.language,
          instruction: phase1RecoveryInstruction,
          initialSessionId: agentOptions.sessionId,
          resolveSessionId: (sessionId) => resolveSessionId(subSessionKey, sessionId),
          validateResumeRefusalRetry: executableSubStep.structuredOutput === undefined
            ? undefined
            : (response) => this.deps.stepExecutor.validateResumeRefusalRetry(executableSubStep, response, subRuntime),
          recordAttemptResult: (response) => {
            phase1ExecutionLog?.recordResult(response);
            if (executableSubStep.completionRetry === undefined) {
              recordAgentUsageEvent(
                this.deps.engineOptions,
                subStep.name,
                'parallel',
                subPm,
                response.status === 'done',
                response.providerUsage,
              );
            }
          },
          executeObserved: async (attempt, observe, finalizeResponse) => {
            const result = await executeObservedPhase1Attempt({
              finalizeResponse,
              enabled: this.deps.observabilityEnabled,
              runId: this.deps.observabilityRunId,
              workflowName: this.deps.getWorkflowName(),
              eventStep: subStep,
              spanStep: executableSubStep,
              iteration: parentIteration,
              attempt,
              workflowStack: this.deps.getCurrentWorkflowStack?.(),
              sanitizeText: this.deps.sanitizeObservabilityText,
              providerInfo: subPm,
              onPromptResolved: (prompt) => phase1ExecutionLog?.recordInstruction(attempt.reason, prompt),
              onAttemptError: (error) => phase1ExecutionLog?.recordFailure(error),
              execute: (attemptInstruction, sessionId, onPromptResolved) => (
                this.executeSubStepAgent(
                  executableSubStep,
                  subPm,
                  attemptInstruction,
                  {
                    ...agentCallOptions,
                    progressNotesInstruction: progressNotesRequest.identityInstruction,
                    onStream: (event) => {
                      observe(event);
                      agentCallOptions.onStream?.(event);
                    },
                    progressNotesRecoveryInstruction: composeRecoveryInstruction(
                      phase1RecoveryInstruction,
                      attempt.reason === 'empty_continuation' ? attemptInstruction : '',
                    ),
                    sessionId,
                    validateSessionForDispatch: attempt.validateSessionForDispatch,
                    sessionRetryPolicy: phase1SessionRetryPolicy(attempt),
                    onDispatch: trackPhase1Dispatch(subStep.name, attempt, agentCallOptions.onDispatch),
                    onPromptResolved,
                  },
                  attempt.recoveryContext,
                  executableSubStep.completionRetry === undefined,
                )
              ),
              onPhaseStart: this.deps.onPhaseStart,
              onPhaseCancelled: this.deps.onPhaseComplete,
              ...(executableSubStep.completionRetry === undefined
                ? {}
                : {
                    onPhaseComplete: this.deps.onPhaseComplete,
                    failurePersona: executableSubStep.persona ?? executableSubStep.name,
                    recordFailure: () => recordAgentUsageEvent(
                      this.deps.engineOptions,
                      subStep.name,
                      'parallel',
                      subPm,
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
          discardSession: (sessionId) => discardSession(subSessionKey, sessionId),
          recordSupersededAttempt: (supersededResponse, attempt) => {
            if (promptResolvedAttempts.has(attempt.sequence)) {
              completeObservedPhase1Attempt({
                eventStep: subStep,
                iteration: parentIteration,
                attempt,
                response: supersededResponse,
                onPhaseComplete: this.deps.onPhaseComplete,
              });
            }
            if (executableSubStep.completionRetry !== undefined) {
              recordAgentUsageEvent(
                this.deps.engineOptions,
                subStep.name,
                'parallel',
                subPm,
                supersededResponse.status === 'done',
                supersededResponse.providerUsage,
              );
            }
          },
        });
        if (liveDeliveryCommitter !== undefined) {
          await liveDeliveryCommitter.settle();
        }
        let subResponse = phase1Result.response;
        if (!promptResolvedAttempts.has(phase1Result.finalAttempt.sequence)) {
          throw new Error(`Missing prompt parts for phase start: ${subStep.name}:1`);
        }
        if (phase1Result.freshRetryFailure !== undefined) {
          preserveFreshRetryTimeout(subStep.name, this.resolveAbortSignal());
        } else {
          restartIfLiveInterventionPending();
        }
        if (subResponse.error === PHASE1_EMPTY_OUTPUT_ERROR) {
          log.info('Phase 1 returned empty output for parallel sub-step, treating as error', {
            step: subStep.name,
          });
        }
        if (subResponse.sessionId !== undefined) {
          updatePersonaSessionForAttempt(subSessionKey, subResponse.sessionId);
        }
        if (executableSubStep.completionRetry !== undefined) {
          subResponse = this.deps.stepExecutor.finalizeObservedReviewerAttempt({
            eventStep: subStep,
            executableStep: executableSubStep,
            iteration: parentIteration,
            attempt: phase1Result.finalAttempt,
            result: phase1Result,
            runtime: subRuntime,
            recordUsage: (success, usage) => recordAgentUsageEvent(
              this.deps.engineOptions,
              subStep.name,
              'parallel',
              subPm,
              success,
              usage,
            ),
          });
        } else {
          completeObservedPhase1Attempt({
            eventStep: subStep,
            iteration: parentIteration,
            attempt: phase1Result.finalAttempt,
            response: subResponse,
            onPhaseComplete: this.deps.onPhaseComplete,
          });
        }
        if (subResponse.status === 'error' || subResponse.status === 'blocked' || subResponse.status === 'rate_limited') {
          state.stepOutputs.set(subStep.name, subResponse);
          return {
            subStep,
            response: subResponse,
            instruction: phase1Instruction,
            providerInfo: subPm,
            resumeRecoveryFailed: phase1Result.recovery?.resumeRecoveryFailed,
            freshRetryFailure: phase1Result.freshRetryFailure,
            ...(subResponse.status === 'blocked' || subResponse.status === 'rate_limited'
              ? {
                  terminalOperation: {
                    origin: reviewerOperationOrigin(subStep.name),
                    providerInfo: subPm,
                  },
                }
              : {}),
            durationMs: Math.max(0, subResponse.timestamp.getTime() - startedAt),
          };
        }

        let completionRetryDiagnostic: string | undefined;
        if (executableSubStep.completionRetry !== undefined) {
          let reviewerPhaseExecutionSequence = phase1Result.finalAttempt.sequence + 1;
          const reviewerSessionId = subResponse.sessionId;
          const completion = await this.deps.stepExecutor.completeReviewerResponse({
            step: executableSubStep,
            originalInstruction: subInstruction.text,
            getReviewRequirementsInstruction: () => phase1Instruction,
            initialResponse: subResponse,
            isSessionDiscarded: (sessionId) => isSessionDiscarded(subSessionKey, sessionId),
            signal: abortSignal,
            hasPendingIntervention,
            executeRetry: async (instruction, sessionId) => {
              // Completion retry prefixes this attempt's original instruction; retain only its retry suffix across restarts.
              const retrySuffix = instruction.slice(subInstruction.text.length);
              progressNotesRequest.retryInstruction = composeRecoveryInstruction(
                progressNotesRequest.retryInstruction, retrySuffix,
              );
              const retryRecoveryInstruction = composeRecoveryInstruction(
                phase1Instruction, progressNotesRequest.retryInstruction,
              );
              const observedAttempts = new Map<typeof phase1Result.finalAttempt, typeof phase1Result.finalAttempt>();
              const resolveObservedAttempt = (attempt: typeof phase1Result.finalAttempt) => {
                const existing = observedAttempts.get(attempt);
                if (existing !== undefined) return existing;
                const created = { ...attempt, sequence: reviewerPhaseExecutionSequence++ };
                observedAttempts.set(attempt, created);
                return created;
              };
              const retry = await runPhase1WithEmptyRecovery({
                abortSignal: agentCallOptions.abortSignal,
                workflowMeta: agentOptions.workflowMeta,
                language: agentOptions.language,
                instruction: retryRecoveryInstruction,
                initialSessionId: sessionId,
                resolveSessionId: (attemptSessionId) => resolveSessionId(subSessionKey, attemptSessionId),
                validateResumeRefusalRetry: (response) => this.deps.stepExecutor.validateResumeRefusalRetry(
                  executableSubStep, response, subRuntime,
                ),
                recordAttemptResult: (response) => phase1ExecutionLog?.recordResult(response),
                executeObserved: async (attempt, observe, finalizeResponse) => {
                  const observedAttempt = resolveObservedAttempt(attempt);
                  const observed = await executeObservedPhase1Attempt({
                    finalizeResponse,
                    enabled: this.deps.observabilityEnabled,
                    runId: this.deps.observabilityRunId,
                    workflowName: this.deps.getWorkflowName(),
                    eventStep: subStep,
                    spanStep: executableSubStep,
                    iteration: parentIteration,
                    attempt: observedAttempt,
                    workflowStack: this.deps.getCurrentWorkflowStack?.(),
                    sanitizeText: this.deps.sanitizeObservabilityText,
                    providerInfo: subPm,
                    onPromptResolved: (prompt) => phase1ExecutionLog?.recordInstruction(attempt.reason, prompt),
                    onAttemptError: (error) => phase1ExecutionLog?.recordFailure(error),
                    execute: (attemptInstruction, attemptSessionId, onPromptResolved) => (
                      this.executeSubStepAgent(
                        executableSubStep,
                        subPm,
                        attemptInstruction,
                        {
                          ...agentCallOptions,
                          progressNotesInstruction: progressNotesRequest.identityInstruction,
                          onStream: (event) => {
                            observe(event);
                            agentCallOptions.onStream?.(event);
                          },
                          progressNotesRecoveryInstruction: composeRecoveryInstruction(
                            retryRecoveryInstruction, attemptInstruction,
                          ),
                          sessionId: attemptSessionId,
                          validateSessionForDispatch: attempt.validateSessionForDispatch,
                          sessionRetryPolicy: phase1SessionRetryPolicy(attempt),
                          onDispatch: trackPhase1Dispatch(subStep.name, attempt, agentCallOptions.onDispatch),
                          onPromptResolved,
                        },
                        attempt.recoveryContext,
                        false,
                      )
                    ),
                    onPhaseStart: this.deps.onPhaseStart,
                    onPhaseCancelled: this.deps.onPhaseComplete,
                    onPhaseComplete: this.deps.onPhaseComplete,
                    failurePersona: executableSubStep.persona ?? executableSubStep.name,
                    recordFailure: () => recordAgentUsageEvent(
                      this.deps.engineOptions,
                      subStep.name,
                      'parallel',
                      subPm,
                      false,
                      undefined,
                    ),
                  });
                  return observed;
                },
                discardSession: (sessionId) => discardSession(subSessionKey, sessionId),
                recordSupersededAttempt: (response, attempt) => {
                  const observedAttempt = resolveObservedAttempt(attempt);
                  completeObservedPhase1Attempt({
                    eventStep: subStep,
                    iteration: parentIteration,
                    attempt: observedAttempt,
                    response,
                    onPhaseComplete: this.deps.onPhaseComplete,
                  });
                  recordAgentUsageEvent(
                    this.deps.engineOptions,
                    subStep.name,
                    'parallel',
                    subPm,
                    response.status === 'done',
                    response.providerUsage,
                  );
                },
              });
              if (retry.freshRetryFailure !== undefined) preserveFreshRetryTimeout(subStep.name, this.resolveAbortSignal());
              const response = this.deps.stepExecutor.finalizeObservedReviewerAttempt({
                eventStep: subStep,
                executableStep: executableSubStep,
                iteration: parentIteration,
                attempt: resolveObservedAttempt(retry.finalAttempt),
                result: retry,
                runtime: subRuntime,
                recordUsage: (success, usage) => recordAgentUsageEvent(
                  this.deps.engineOptions,
                  subStep.name,
                  'parallel',
                  subPm,
                  success,
                  usage,
                ),
              });
              return { response, recovery: retry.recovery, freshRetryFailure: retry.freshRetryFailure };
            },
          });
          const { freshRetryFailure } = completion;
          if (freshRetryFailure !== undefined && completion.response.status === 'done') {
            const deferred = this.toRunFailure({
              subStep, response: freshRetryFailure, instruction: phase1Instruction, freshRetryFailure,
            });
            if (deferred !== undefined) deferredFreshRetryFailures.set(subStep.name, deferred);
          }
          subResponse = completion.response;
          if (completion.reviewerSessionId !== undefined) {
            updatePersonaSessionForAttempt(subSessionKey, completion.reviewerSessionId);
          } else {
            invalidatePersonaSessionIfExpected(state, subSessionKey, reviewerSessionId, updatePersonaSessionForAttempt);
          }
          completionRetryDiagnostic = completion.diagnostic === undefined
            ? undefined
            : formatCompletionRetryDiagnostic(
                completion.diagnostic,
                this.deps.engineOptions.language,
              );
          if (subResponse.status === 'error' || subResponse.status === 'blocked' || subResponse.status === 'rate_limited') {
            state.stepOutputs.set(subStep.name, subResponse);
            return {
              subStep,
              response: subResponse,
              instruction: phase1Instruction,
              providerInfo: subPm,
              resumeRecoveryFailed: completion.resumeRecoveryFailed,
              freshRetryFailure,
              durationMs: Math.max(0, subResponse.timestamp.getTime() - startedAt),
            };
          }
        }

        restartIfLiveInterventionPending();

        const beforeReportGates = await runQualityGates({
          qualityGates: subStep.qualityGates,
          runAt: 'before_report',
          projectRoot: this.deps.getCwd(),
          step: subStep,
          childProcessEnv: this.deps.engineOptions.childProcessEnv,
          signal: abortSignal,
          runWithoutInactivityTimeout: this.deps.runWithoutInactivityTimeout,
          observabilityEnabled: this.deps.observabilityEnabled,
          runId: this.deps.observabilityRunId,
          workflowName: this.deps.getWorkflowName(),
          getReviewScope: this.deps.getReviewScope,
          machineCheckAttempts: this.deps.machineCheckAttempts,
          machineCheckEntry,
          machineCheckRunRoot: this.deps.getRunPaths?.().runRootAbs,
          stagedQuintReplay: this.deps.engineOptions.stagedQuintReplay,
          machineCheckEvidenceHistory: this.deps.machineCheckEvidence,
        });
        if (!beforeReportGates.ok) {
          if (beforeReportGates.response.machineCheckAbort === true) {
            machineCheckAbortController?.abort();
          }
          pendingGateFailures.set(subStep.name, beforeReportGates.response);
          state.stepOutputs.set(subStep.name, beforeReportGates.response);
          return {
            subStep,
            response: beforeReportGates.response,
            instruction: phase1Instruction,
            providerInfo: subPm,
            durationMs: Math.max(0, beforeReportGates.response.timestamp.getTime() - startedAt),
            ...(beforeReportGates.response.status === 'error' ? {} : { qualityGateFailure: true }),
          };
        }
        if (beforeReportGates.evidence !== undefined || beforeReportGates.machineCheckEvidence !== undefined) {
          passedBeforeReportGates.add(subStep.name);
        }
        restartIfLiveInterventionPending();

        let finalResponse = subResponse;
        const basePhaseContext = this.deps.optionsBuilder.buildPhaseRunnerContext(
            subStep,
            state,
            subResponse.content,
            updatePersonaSessionForAttempt,
            this.deps.onPhaseStart,
            this.deps.onPhaseComplete,
            this.deps.onJudgeStage,
            parentIteration,
            subExecutionRuntime,
            (
              providerInfo: NonNullable<StepRunResult['providerInfo']>,
              success: boolean,
              usage: AgentResponse['providerUsage'],
            ): void => {
              recordAgentUsageEvent(
                this.deps.engineOptions,
                subStep.name,
                'parallel',
                providerInfo,
                success,
                usage,
              );
            },
            abortSignal,
          );
          const phaseCtx = {
            ...basePhaseContext,
            isSessionDiscarded,
            ...(completionRetryDiagnostic === undefined ? {} : { completionRetryDiagnostic }),
          };
          const writtenReportNames: string[] = [];
          if (subStep.outputContracts && subStep.outputContracts.length > 0) {
            let reportGenerationError: ReportPhaseGenerationError | undefined;
            try {
              abortSignal?.throwIfAborted();
              const reportResult = await runReportPhase(executableSubStep, subIteration, {
                ...phaseCtx,
                lastStructuredOutput: subResponse.structuredOutput,
                injectedReports: subInstruction.injectedReports,
                reportInputs: reportInputTracker.snapshot(),
                beforeReportGateEvidence: beforeReportGates.evidence,
                machineCheckEvidence: this.deps.machineCheckAttempts?.promptEvidence(
                  machineCheckEntry, this.deps.machineCheckEvidence,
                ) ?? this.deps.machineCheckEvidence,
                machineCheckEntrySequence: machineCheckEntry?.entrySequence,
                machineCheckDisplayId: this.deps.machineCheckAttempts?.displayCheckId.bind(this.deps.machineCheckAttempts)
                  ?? machineCheckDisplayResolver(this.deps.machineCheckEvidence),
                phase1ExecutionLog: phase1ExecutionLog === undefined
                  ? undefined
                  : await this.deps.stepExecutor.savePhase1ExecutionLog(
                    phase1ExecutionLog,
                    subStep.name,
                    subIteration,
                  ),
              }, (reportName) => {
                writtenReportNames.push(reportName);
                this.deps.stepExecutor.recordReportGeneration(phaseCtx.reportDir, reportName, true);
              });
              restartIfLiveInterventionPending();
              if (reportResult && 'blocked' in reportResult) {
                const blockedResponse: AgentResponse = {
                  ...subResponse,
                  status: 'blocked',
                  content: reportResult.response.content,
                };
                state.stepOutputs.set(subStep.name, blockedResponse);
                return {
                  subStep,
                  response: blockedResponse,
                  instruction: phase1Instruction,
                  providerInfo: subPm,
                  terminalOperation: {
                    origin: reviewerOperationOrigin(subStep.name),
                    providerInfo: reportResult.providerInfo,
                  },
                  durationMs: Math.max(
                    0,
                    blockedResponse.timestamp.getTime() - startedAt,
                  ),
                };
              }
              if (reportResult && 'rateLimited' in reportResult) {
                const rateLimitedResponse: AgentResponse = {
                  ...reportResult.response,
                  persona: subStep.name,
                };
                state.stepOutputs.set(subStep.name, rateLimitedResponse);
                return {
                  subStep,
                  response: rateLimitedResponse,
                  instruction: phase1Instruction,
                  providerInfo: subPm,
                  terminalOperation: {
                    origin: reviewerOperationOrigin(subStep.name),
                    providerInfo: reportResult.providerInfo,
                  },
                  durationMs: Math.max(
                    0,
                    rateLimitedResponse.timestamp.getTime() - startedAt,
                  ),
                };
              }
            } catch (reportError) {
              if (reportError instanceof ReportPhaseGenerationError) {
                if (reportError.failureCategory === AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR) {
                  throw createProviderStreamParseError(reportError.failureMessage ?? getErrorMessage(reportError));
                }
                if (isSessionResumeFailureCategory(reportError.failureCategory)) {
                  if (reportError.failureCategory === AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED) {
                    this.deps.stepExecutor.recordMissingReportGenerations(
                      subStep,
                      phaseCtx.reportDir,
                      new Set(writtenReportNames),
                    );
                  }
                  throw createAgentFailureError(
                    reportError.failureCategory,
                    reportError.failureMessage ?? getErrorMessage(reportError),
                  );
                }
                log.info(
                  'Report phase failed for parallel sub-step',
                  {
                    step: subStep.name,
                    error: getErrorMessage(reportError),
                  },
                );
                reportGenerationError = reportError;
              } else {
                throw reportError;
              }
            }
            this.deps.stepExecutor.finalizeReportGeneration(
              subStep,
              state,
              phaseCtx.reportDir,
              new Set(writtenReportNames),
              reportGenerationError,
            );
          }
          let match;
          let commandGates: 'required' | 'skip' = 'required';
          try {
            abortSignal?.throwIfAborted();
            restartIfLiveInterventionPending();
            match = await evaluatePostExecutionRules(
              subStep,
              () => phaseCtx,
              subRuleCtx,
            );
            restartIfLiveInterventionPending();
            if (match !== undefined && subStep.rules !== undefined && subStep.rules.length > 0) {
              const transition = determineRuleTransition(subStep, match.index);
              if (transition === null) {
                throw new RuleDetectionExhaustedError(subStep.name);
              }
              commandGates = transition.commandGates;
            }
          } catch (error) {
            if (error instanceof RuleDetectionExhaustedError) {
              invalidateExpectedPersonaSession(
                state,
                subSessionKey,
                subResponse,
                baseOptions.sessionId,
                updatePersonaSessionForAttempt,
              );
            }
            throw error;
          }
        finalResponse = match
          ? {
              ...subResponse,
              matchedRuleIndex: match.index,
              matchedRuleMethod: match.method,
            }
          : subResponse;

        if (commandGates === 'required') {
          const qualityGateResult = await this.deps.runQualityGates({
            qualityGates: subStep.qualityGates,
            projectRoot: this.deps.getCwd(),
            step: subStep,
            childProcessEnv: this.deps.engineOptions.childProcessEnv,
            signal: abortSignal,
            observabilityEnabled: this.deps.observabilityEnabled,
            runId: this.deps.observabilityRunId,
            workflowName: this.deps.getWorkflowName(),
          });
          restartIfLiveInterventionPending();
          if (!qualityGateResult.ok) {
            state.stepOutputs.set(subStep.name, qualityGateResult.response);
            return {
              subStep,
              response: qualityGateResult.response,
              instruction: phase1Instruction,
              providerInfo: subPm,
              durationMs: Math.max(0, qualityGateResult.response.timestamp.getTime() - startedAt),
              qualityGateFailure: true,
            };
          }
        }

        restartIfLiveInterventionPending();
        state.stepOutputs.set(subStep.name, finalResponse);
        this.deps.stepExecutor.emitStepReports(
          subStep,
          {
            iteration: parentIteration,
            resumeStepName: step.name,
            stepIteration: subIteration,
            providerInfo: subPm,
          },
          writtenReportNames,
        );

        return {
          subStep,
          response: finalResponse,
          instruction: phase1Instruction,
          providerInfo: subPm,
          durationMs: Math.max(0, finalResponse.timestamp.getTime() - startedAt),
          deferredFreshRetryFailure: deferredFreshRetryFailures.get(subStep.name),
          writtenReportNames,
        };
            },
          );
          if (result.response.machineCheckAbort === true) {
            machineCheckAbortController?.abort();
          }
          completed = result.response.status === 'done' && result.response.beforeReportGateFailed !== true;
          if (completed && result.qualityGateFailure === true
            && this.deps.engineOptions.sharedRuntime?.reportExecutions?.reviewEvidenceEnabled) {
            pendingReportGate = true;
          }
          this.deps.emitEvent('parallel:step_complete', result.subStep, result.response, result.instruction,
            step.name, this.deps.getCurrentWorkflowStack?.() ?? [],
            ...(result.qualityGateFailure === true ? [] : stepReportExecutionArgs(
              this.deps.engineOptions, reportExecution, injectedReports,
              step.inputReports !== undefined || subStep.inputReports !== undefined,
            )));
          return result;
        } catch (error) {
          if (error instanceof WorkflowCallAbortedError && error.failure.kind === 'machine_check') {
            machineCheckAbortController?.abort();
          }
          throw error;
        } finally {
          parallelLogger?.flushSubStep(subStep.name);
          if (reportExecution !== undefined) {
            this.deps.finishReportExecution?.(reportExecution, completed, ...(pendingReportGate === true ? [pendingReportGate] as const : []));
          }
          if (semaphore) {
            semaphore.release();
          }
        }
      }),
    );

    parallelLogger?.flush();

    const hasTerminalMachineCheckAbort = settled.some((result) => (
      result.status === 'fulfilled'
        ? result.value.response.machineCheckAbort === true
        : result.reason instanceof WorkflowCallAbortedError && result.reason.failure.kind === 'machine_check'
    ));
    const isRejectedFreshRetry = (reason: unknown, subStep: WorkflowStep): boolean => (
      phase1ProviderInfoByStep.has(subStep.name)
        && (reason instanceof Phase1ResumeRecoveryError || reason instanceof Phase1FreshRetryTimeoutError)
    );
    const hasFreshRetryFailure = settled.some((result, index) => (
      result.status === 'fulfilled'
        ? result.value.freshRetryFailure !== undefined
        : isRejectedFreshRetry(result.reason, subSteps[index]!)
          || (result.reason instanceof WorkflowCallAbortedError && isFreshRetryFailure(result.reason.failure))
    ));
    for (const result of settled) {
      const rejectedChild = result.status === 'rejected'
        ? getWorkflowCallChildExecutionState(result.reason)
        : undefined;
      const sessionDiscards = result.status === 'fulfilled'
        ? result.value.workflowCallSessionDiscards
        : rejectedChild?.sessionDiscards;
      for (const discard of sessionDiscards ?? []) {
        onWorkflowCallSessionDiscard(discard.sessionKey, discard.sessionId);
      }
      const sessionUpdates = result.status === 'fulfilled'
        ? result.value.workflowCallSessionUpdates
        : rejectedChild?.sessionUpdates;
      for (const [sessionKey, update] of sessionUpdates ?? []) {
        for (const sessionId of update.removedSessionIds ?? []) {
          if (recordDiscardedSession(sessionKey, sessionId)) {
            workflowCallDiscards.push({ sessionKey, sessionId });
          }
        }
      }
    }
    const invalidateWorkflowCallDiscards = (): void => {
      for (const { sessionKey, sessionId } of workflowCallDiscards) {
        invalidatePersonaSessionIfExpected(state, sessionKey, sessionId, updatePersonaSessionForAttempt);
      }
    };
    const interventionPending = hasPendingIntervention();
    if (!hasTerminalMachineCheckAbort && !hasFreshRetryFailure && deferredFreshRetryFailures.size === 0 && interventionPending) {
      if (liveIntervention === undefined) {
        throw new Error('Live intervention restart requested without a live intervention channel');
      }
      invalidateWorkflowCallDiscards();
      await liveDeliveryCommitter?.settle();
      const restartDelivery = await liveIntervention.prepareDelivery({
        language: this.deps.engineOptions.language,
        mode: 'next_step',
        step: step.name,
        phase: 1,
        target: 'parallel_restart',
      });
      throw new LiveInterventionParallelRestart(
        restartDelivery,
        workflowCallResumeStack === undefined ? undefined : stepIteration,
      );
    }

    // Map settled results: fulfilled → as-is, rejected → error AgentResponse
    const subResults: ParallelSubStepResult[] = settled.map((result, index) => {
      if (result.status === 'fulfilled') {
        return result.value;
      }
      const failedStep = subSteps[index]!;
      const errorMsg = getErrorMessage(result.reason);
      const workflowCallFailure = result.reason instanceof WorkflowCallAbortedError
        ? result.reason.failure
        : undefined;
      const machineCheckAbortFailure = workflowCallFailure?.kind === 'machine_check'
        ? workflowCallFailure
        : undefined;
      log.error('Sub-step failed', { step: failedStep.name, error: sanitizeSensitiveText(errorMsg) });
      const errorResponse: AgentResponse = {
        persona: failedStep.name,
        status: 'error',
        content: '',
        timestamp: new Date(),
        error: errorMsg,
        ...(machineCheckAbortFailure === undefined ? {} : {
          machineCheckAbort: true,
          ...(machineCheckAbortFailure.machineCheckEvidence === undefined
            ? {}
            : { machineCheckEvidence: machineCheckAbortFailure.machineCheckEvidence }),
        }),
        ...(result.reason instanceof Phase1FreshRetryTimeoutError
          ? { failureCategory: AGENT_FAILURE_CATEGORIES.PART_TIMEOUT }
          : isProviderStreamParseError(result.reason)
          ? { failureCategory: result.reason.failureCategory }
          : isAgentFailureError(result.reason)
            ? { failureCategory: result.reason.failureCategory }
            : {}),
      };
      state.stepOutputs.set(failedStep.name, errorResponse);
      const startedAt = subStepStartedAtByName.get(failedStep.name);
      const instruction = subStepInstructionByName.get(failedStep.name);
      const childExecutionState = getWorkflowCallChildExecutionState(result.reason);
      const resumeRecoveryFailed = result.reason instanceof Phase1ResumeRecoveryError
        || (result.reason instanceof Phase1FreshRetryTimeoutError && result.reason.resumedAfterRefusal);
      const freshRetryFailed = isRejectedFreshRetry(result.reason, failedStep);
      return {
        subStep: failedStep,
        response: errorResponse,
        instruction: instruction === undefined ? '' : instruction,
        providerInfo: freshRetryFailed
          ? phase1ProviderInfoByStep.get(failedStep.name)
          : routedProviderInfoByStep.get(failedStep.name),
        executionRejected: true,
        resumeRecoveryFailed,
        ...(freshRetryFailed ? { freshRetryFailure: errorResponse } : {}),
        ...(workflowCallFailure === undefined ? {} : { workflowCallFailure }),
        durationMs: startedAt === undefined
          ? 0
          : Math.max(0, errorResponse.timestamp.getTime() - startedAt),
        ...(childExecutionState !== undefined
          ? {
              workflowCallSessionUpdates: childExecutionState.sessionUpdates,
              workflowCallStateSync: childExecutionState.stateSync,
            }
          : isWorkflowCallStep(failedStep)
            ? { workflowCallExecutionRejected: true }
            : {}),
      };
    });
    const executedSubResults = subResults.filter((result) => !reusedResults.has(result.subStep.name));
    this.mergeWorkflowCallSubStepEffects(step, executedSubResults, state, updatePersonaSessionForAttempt, resolveSessionId);
    invalidateWorkflowCallDiscards();
    // A fallback retry runs on the fallback provider, but the routing decision belongs to the routed provider.
    const routingSubResults = executedSubResults.map((result) => {
      if (result.executionRejected === true) {
        return { ...result, providerInfo: routedProviderInfoByStep.get(result.subStep.name) };
      }
      const routedProviderInfo = providerInfoByStep.get(result.subStep.name);
      return routedProviderInfo === undefined
        ? result
        : { ...result, providerInfo: routedProviderInfo };
    });
    this.recordSubStepRoutingResults(step, routingSubResults);
    this.emitSubStepRoutingDecisionEvents(routingSubResults, state.iteration);

    const gateFailures = subResults.flatMap(({ subStep }) => {
      const failure = passedBeforeReportGates.has(subStep.name) ? undefined : pendingGateFailures.get(subStep.name);
      return failure === undefined ? [] : [failure];
    });
    const gateDiagnostics = gateFailures.length > 0 ? { parallelBeforeReportGateFailures: gateFailures } : {};
    const terminalParentContext = { step, state, stepIteration, subResults, gateDiagnostics };
    const terminalResults = this.collectTerminalResults(subResults);
    const deferredFailureResult = subResults.find((result) => deferredFreshRetryFailures.has(result.subStep.name));
    const deferredFreshRetryFailure = deferredFailureResult === undefined
      ? undefined : deferredFreshRetryFailures.get(deferredFailureResult.subStep.name);
    const settlePendingIntervention = (restartParent: boolean): StepRunResult | undefined => {
      const pending = hasPendingIntervention();
      if (restartParent || pending) throwIfAbortRequested();
      if (!pending) return undefined;
      if (deferredFailureResult === undefined || deferredFreshRetryFailure === undefined) {
        if (restartParent) requestRestart(parallelParentOccurrence);
        return undefined;
      }
      const response: AgentResponse = {
        persona: deferredFailureResult.response.persona,
        status: 'error', content: '', timestamp: new Date(), error: deferredFreshRetryFailure.error,
        failureCategory: deferredFreshRetryFailure.failureCategory,
      };
      state.stepOutputs.set(deferredFailureResult.subStep.name, response);
      this.explicitErrorAttemptsByStep.delete(step.name);
      const primaryFailure = { ...deferredFailureResult, response, workflowCallFailure: deferredFreshRetryFailure };
      return this.createTerminalParentResult({
        ...terminalParentContext, terminalResults: [primaryFailure], status: 'error',
        providerInfo: primaryFailure.providerInfo ?? parentPm, primaryFailure,
      });
    };
    const machineCheckAbortResult = terminalResults.find(
      (result) => result.response.machineCheckAbort === true,
    );
    if (machineCheckAbortResult !== undefined) {
      this.explicitErrorAttemptsByStep.delete(step.name);
      return this.createTerminalParentResult({
        ...terminalParentContext,
        terminalResults,
        status: 'error',
        providerInfo: machineCheckAbortResult.providerInfo ?? parentPm,
        primaryFailure: machineCheckAbortResult,
      });
    }

    const machineCheckRetryResult = subResults.find((result) => (
      result.qualityGateFailure === true
      && result.response.beforeReportGateFailed === true
      && result.response.machineCheckEvidence !== undefined
    ));

    const unhandledChildFailure = settled.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
        && (
          result.reason instanceof RuleDetectionExhaustedError
          || result.reason instanceof WorkflowCallAbortedError
          || getWorkflowCallChildExecutionState(result.reason)?.originalError
            instanceof RuleDetectionExhaustedError
        ),
    );
    if (unhandledChildFailure) {
      const childExecutionState = getWorkflowCallChildExecutionState(unhandledChildFailure.reason);
      throw childExecutionState?.originalError ?? unhandledChildFailure.reason;
    }
    const terminalError = terminalResults.find(
      (result) => result.response.failureCategory
        === AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR,
    ) ?? terminalResults.find(
      (result) => isSessionResumeFailureCategory(result.response.failureCategory),
    ) ?? terminalResults.find(
      (result) => result.resumeRecoveryFailed === true,
    ) ?? (interventionPending
      ? terminalResults.find((result) => result.freshRetryFailure !== undefined)
      : undefined);
    const rateLimitedResult = terminalResults.find((r) => r.response.status === 'rate_limited');
    if (terminalError !== undefined || rateLimitedResult !== undefined) {
      this.explicitErrorAttemptsByStep.delete(step.name);
    }
    if (terminalError !== undefined) {
      return this.createTerminalParentResult({
        ...terminalParentContext,
        terminalResults,
        status: 'error',
        providerInfo: terminalError.providerInfo ?? parentPm,
        primaryFailure: terminalError,
      });
    }
    const pendingDeferredFailure = settlePendingIntervention(false);
    if (pendingDeferredFailure !== undefined) return pendingDeferredFailure;
    if (rateLimitedResult) {
      this.rateLimitedAttemptConclusionsByStep.set(step.name, {
        iteration: attemptIteration,
        stepIteration,
        results: new Map(subResults.flatMap((result) => (
          result.response.status === 'done' && result.qualityGateFailure !== true
            ? [[result.subStep.name, result] as const]
            : []
        ))),
      });
      return this.createTerminalParentResult({
        ...terminalParentContext,
        terminalResults,
        status: 'rate_limited',
        providerInfo: rateLimitedResult.providerInfo ?? parentPm,
        primaryFailure: rateLimitedResult,
      });
    }

    const errorResults = terminalResults.filter((r) => r.response.status === 'error');
    const hasExplicitErrorRule = this.hasExplicitErrorAggregateRule(step);
    if (errorResults.length === 0) {
      this.explicitErrorAttemptsByStep.delete(step.name);
    } else if (!hasExplicitErrorRule) {
      this.explicitErrorAttemptsByStep.delete(step.name);
      const primaryFailure = this.firstFailureResult(errorResults);
      if (primaryFailure === undefined) {
        throw new Error(`Parallel step "${step.name}" has no primary error result`);
      }
      return this.createTerminalParentResult({
        ...terminalParentContext,
        terminalResults,
        status: 'error',
        providerInfo: primaryFailure.providerInfo ?? parentPm,
        primaryFailure,
      });
    } else {
      const attempts = (this.explicitErrorAttemptsByStep.get(step.name) ?? 0) + 1;
      this.explicitErrorAttemptsByStep.set(step.name, attempts);
      if (attempts > MAX_EXPLICIT_PARALLEL_ERROR_RETRIES) {
        const primaryFailure = this.firstFailureResult(errorResults);
        if (primaryFailure === undefined) {
          throw new Error(`Parallel step "${step.name}" has no primary error result`);
        }
        const reason = `Parallel step "${step.name}" exceeded its explicit error retry limit (${MAX_EXPLICIT_PARALLEL_ERROR_RETRIES})`;
        return this.createTerminalParentResult({
          ...terminalParentContext,
          terminalResults: errorResults,
          status: 'error',
          providerInfo: primaryFailure.providerInfo ?? parentPm,
          primaryFailure,
          failure: createRunFailure({
            kind: 'step_error',
            step: step.name,
            reason,
            error: reason,
            ...(primaryFailure.response.failureCategory === undefined
              ? {}
              : { failureCategory: primaryFailure.response.failureCategory }),
          }),
        });
      }
    }

    const blockedResults = terminalResults.filter((r) => r.response.status === 'blocked');
    if (blockedResults.length > 0) {
      const primaryFailure = blockedResults[0];
      if (primaryFailure === undefined) {
        throw new Error(`Parallel step "${step.name}" has no primary blocked result`);
      }
      return this.createTerminalParentResult({
        ...terminalParentContext,
        terminalResults: blockedResults,
        status: 'blocked',
        providerInfo: primaryFailure.providerInfo ?? parentPm,
        primaryFailure,
      });
    }

    const qualityGateFailure = machineCheckRetryResult ?? subResults.find((r) => (
      'qualityGateFailure' in r && r.qualityGateFailure === true
    ));
    const retryCount = sumRetryCounts(subResults.map((result) => result.response));
    if (qualityGateFailure) {
      const failureResponse: AgentResponse = {
        persona: step.name,
        status: 'done',
        content: [
          `Parallel sub-step quality gate failed: ${qualityGateFailure.subStep.name}`,
          '',
          qualityGateFailure.response.content,
        ].join('\n'),
        timestamp: new Date(),
        ...(qualityGateFailure.response.beforeReportGateFailed === true ? { beforeReportGateFailed: true } : {}),
        ...gateDiagnostics,
        ...(retryCount === undefined ? {} : { retryCount }),
      };
      return {
        response: failureResponse,
        instruction: qualityGateFailure.instruction,
        providerInfo: qualityGateFailure.providerInfo ?? parentPm,
        qualityGateFailure: {
          response: failureResponse,
          stepIteration,
        },
      };
    }

    // Print completion summary
    if (parallelLogger) {
      parallelLogger.printSummary(
        step.name,
        subResults.map((r) => ({
          name: r.subStep.name,
          condition: r.response.matchedRuleIndex != null && r.subStep.rules
            ? r.subStep.rules[r.response.matchedRuleIndex] === undefined
              ? undefined
              : formatWorkflowRuleCondition(r.subStep.rules[r.response.matchedRuleIndex]!.condition)
            : undefined,
        })),
      );
    }
    const deferredBeforeJudgment = settlePendingIntervention(true);
    if (deferredBeforeJudgment !== undefined) return deferredBeforeJudgment;

    // Aggregate sub-step outputs into the parent step response
    const aggregatedContent = subResults
      .map((r) => `## ${r.subStep.name}\n${r.response.status === 'error'
        ? this.buildSubStepErrorDiagnostic(r)
        : r.response.content}`)
      .join('\n\n---\n\n');

    const aggregatedInstruction = subResults
      .map((r) => r.instruction)
      .join('\n\n');

    const match = await evaluatePostExecutionRules(
      step,
      () => this.deps.optionsBuilder.buildPhaseRunnerContext(
        step,
        state,
        aggregatedContent,
        updatePersonaSessionForAttempt,
        this.deps.onPhaseStart,
        this.deps.onPhaseComplete,
        this.deps.onJudgeStage,
        state.iteration,
        runtime,
      ),
      parentRuleCtx,
    );
    const deferredAfterJudgment = settlePendingIntervention(true);
    if (deferredAfterJudgment !== undefined) return deferredAfterJudgment;

    const aggregatedResponse: AgentResponse = {
      persona: step.name,
      status: 'done',
      content: aggregatedContent,
      timestamp: new Date(),
      ...(match && { matchedRuleIndex: match.index, matchedRuleMethod: match.method }),
      ...gateDiagnostics,
      ...(retryCount === undefined ? {} : { retryCount }),
    };

    state.stepOutputs.set(step.name, aggregatedResponse);
    state.lastOutput = aggregatedResponse;
    this.deps.stepExecutor.persistPreviousResponseSnapshot(
      state,
      step.name,
      stepIteration,
      aggregatedResponse.content,
    );
    this.deps.stepExecutor.emitStepReports(
      step,
      {
        iteration: state.iteration,
        resumeStepName: step.name,
        stepIteration,
        providerInfo: parentPm,
      },
      [],
    );
    const selectedFailure = this.selectFailureByDefinitionOrder(subResults);
    return {
      response: aggregatedResponse,
      instruction: aggregatedInstruction,
      providerInfo: parentPm,
      ...(deferredFreshRetryFailure === undefined ? {} : { deferredFreshRetryFailure }),
      ...(selectedFailure === undefined ? {} : { workflowCallFailure: selectedFailure }),
    };
  }

  private async runWorkflowCallSubStep(
    subStep: WorkflowStep,
    state: WorkflowState,
    runtime: RuntimeStepResolution | undefined,
    startedAt: number,
    resumeStackPrefix: readonly WorkflowResumePointEntry[],
    sessionScope: WorkflowCallSessionScope,
    liveIntervention?: LiveInterventionChannel,
    abortSignal?: AbortSignal,
  ): Promise<ParallelSubStepResult> {
    if (!isWorkflowCallStep(subStep)) {
      throw new Error(`Parallel sub-step "${subStep.name}" is not a workflow_call`);
    }

    const occurrence = this.deps.claimStepOccurrence(subStep, resumeStackPrefix);
    const workflowCallRunner = this.deps.getWorkflowCallRunner?.();
    if (!workflowCallRunner) {
      throw new Error(`Parallel workflow_call sub-step "${subStep.name}" requires workflowCallRunner`);
    }
    const workflowCallExecution = workflowCallRunner.activateInvocation(
      subStep,
      state.iteration,
      occurrence,
      resumeStackPrefix,
    );
    try {
      const operationRuntime = runtimeForOperation(
        runtime,
        reviewerOperationOrigin(subStep.name),
      );
      const subRuntime = operationRuntime?.fallback
        ? operationRuntime
        : workflowCallRunner.resolveRuntime(subStep);
      const result = await workflowCallRunner.runIsolated(
        subStep,
        subRuntime,
        resumeStackPrefix,
        workflowCallExecution,
        { liveIntervention: liveIntervention ?? null, abortSignal, sessionScope },
      );
      return {
        subStep,
        response: result.result.response,
        instruction: result.result.instruction,
        providerInfo: result.result.providerInfo,
        ...(result.result.deferredFreshRetryFailure === undefined
          ? {} : { deferredFreshRetryFailure: result.result.deferredFreshRetryFailure }),
        ...(result.result.terminalOperation !== undefined
          ? { terminalOperation: result.result.terminalOperation }
          : {}),
        ...(result.result.workflowCallFailure === undefined
          ? {}
          : { workflowCallFailure: result.result.workflowCallFailure }),
        durationMs: Math.max(0, result.result.response.timestamp.getTime() - startedAt),
        workflowCallSessionUpdates: result.sessionUpdates,
        workflowCallSessionDiscards: result.sessionDiscards,
        workflowCallStateSync: result.stateSync,
      };
    } catch (error) {
      workflowCallExecution.fail(error);
      throw error;
    } finally {
      workflowCallExecution.cancel();
    }
  }

  private requireParallelResumeStack(
    step: WorkflowStep,
    occurrence: number,
  ): WorkflowResumePointEntry[] {
    const stack = this.deps.getCurrentWorkflowStack?.();
    const parentFrame = stack?.at(-1);
    if (
      stack === undefined
      || parentFrame === undefined
      || parentFrame.step !== step.name
      || parentFrame.kind !== getWorkflowResumeFrameKind(step)
      || parentFrame.occurrence !== occurrence
    ) {
      throw new Error(
        `Parallel parent "${this.deps.getWorkflowName()}/${step.name}" has no active resume frame`,
      );
    }
    return [...stack];
  }

  private mergeWorkflowCallSubStepEffects(
    step: WorkflowStep,
    subResults: ParallelSubStepResult[],
    state: WorkflowState,
    updatePersonaSession: (persona: string, sessionId: string | undefined) => void,
    resolveSessionId: (sessionKey: string, sessionId: string | undefined) => string | undefined,
  ): void {
    let didSyncWorkflowCallState = false;
    for (const result of subResults) {
      if (!isWorkflowCallStep(result.subStep)) {
        continue;
      }
      state.stepOutputs.set(result.subStep.name, result.response);
      if (result.workflowCallExecutionRejected) {
        continue;
      }
      if (!result.workflowCallSessionUpdates) {
        throw new Error(`Parallel workflow_call sub-step "${result.subStep.name}" did not return session updates`);
      }
      if (!result.workflowCallStateSync) {
        throw new Error(`Parallel workflow_call sub-step "${result.subStep.name}" did not return state sync`);
      }
      state.iteration = Math.max(state.iteration, result.workflowCallStateSync.iteration);
      if (result.workflowCallStateSync.maxSteps !== undefined) {
        this.deps.updateMaxSteps(result.workflowCallStateSync.maxSteps);
      }
      didSyncWorkflowCallState = true;
    }
    this.mergeWorkflowCallSessionUpdates(subResults, state, updatePersonaSession, resolveSessionId);
    if (didSyncWorkflowCallState) {
      const occurrence = state.stepIterations.get(step.name);
      if (occurrence === undefined) {
        throw new Error(`Parallel step "${step.name}" has no occurrence after child execution`);
      }
      this.deps.setActiveResumePoint(step, state.iteration, occurrence);
    }
  }

  private mergeWorkflowCallSessionUpdates(
    subResults: ParallelSubStepResult[],
    state: WorkflowState,
    updatePersonaSession: (persona: string, sessionId: string | undefined) => void,
    resolveSessionId: (sessionKey: string, sessionId: string | undefined) => string | undefined,
  ): void {
    const updatesBySessionKey = new Map<string, WorkflowCallSessionUpdate[]>();
    for (const result of subResults) {
      if (!result.workflowCallSessionUpdates || result.workflowCallExecutionRejected) {
        continue;
      }
      for (const [sessionKey, update] of result.workflowCallSessionUpdates) {
        const updates = updatesBySessionKey.get(sessionKey) ?? [];
        updates.push(update);
        updatesBySessionKey.set(sessionKey, updates);
      }
    }

    for (const [sessionKey, updates] of updatesBySessionKey) {
      const currentSessionId = state.personaSessions.get(sessionKey);
      const applicableUpdates = updates.filter((update) => {
        const expectedSessionWasRemoved = update.expectedSessionId !== undefined
          && update.removedSessionIds?.includes(update.expectedSessionId) === true;
        const expectedSessionMatches = update.expectedSessionId === currentSessionId
          || (currentSessionId === undefined
            && update.sessionId !== undefined
            && expectedSessionWasRemoved);
        return expectedSessionMatches
          && resolveSessionId(sessionKey, update.sessionId) === update.sessionId;
      });
      const finalUpdate = applicableUpdates.at(-1);
      if (finalUpdate !== undefined) {
        for (const sessionId of finalUpdate.removedSessionIds ?? []) {
          invalidatePersonaSessionIfExpected(state, sessionKey, sessionId, updatePersonaSession);
        }
        updatePersonaSession(sessionKey, finalUpdate.sessionId);
      }
    }
  }

  private emitSubStepRoutingDecisionEvents(subResults: ParallelSubStepResult[], iteration: number): void {
    for (const result of subResults) {
      const providerInfo = result.providerInfo;
      if (providerInfo?.autoRoutingDecision === undefined) {
        continue;
      }
      this.deps.emitEvent(
        'routing:decision',
        result.subStep,
        result.response,
        result.instruction,
        providerInfo,
        'parallel',
        result.durationMs ?? 0,
        iteration,
        this.deps.getWorkflowName(),
      );
    }
  }

  private recordSubStepRoutingResults(step: WorkflowStep, subResults: ParallelSubStepResult[]): void {
    const routingRuntime = this.deps.engineOptions.routingRuntime;
    if (routingRuntime === undefined) {
      return;
    }
    for (const result of subResults) {
      const scope = createRoutingScope({
        workflow: this.deps.getWorkflowName(),
        parentStep: step.name,
        workItem: result.subStep.name,
      });
      if (
        result.providerInfo?.autoRoutingDecision === undefined
        || !routingRuntime.hasResolution(scope)
      ) {
        continue;
      }
      routingRuntime.recordExecutionResult({
        scope,
        status: result.response.status === 'done' ? 'done' : 'failed',
      });
    }
  }

  private async executeSubStepAgent(
    subStep: AgentWorkflowStep,
    providerInfo: NonNullable<StepRunResult['providerInfo']>,
    instruction: string,
    options: RunAgentOptions,
    phase1Recovery: Phase1RecoveryContext | undefined,
    recordThrownErrorUsage = true,
  ): Promise<AgentResponse> {
    let response: AgentResponse;
    try {
      response = await runAgent(subStep.persona, instruction, options, phase1Recovery);
    } catch (error) {
      if (error instanceof SessionDiscardedBeforeDispatch) throw error;
      if (recordThrownErrorUsage) recordAgentUsageEvent(
        this.deps.engineOptions,
        subStep.name,
        'parallel',
        providerInfo,
        false,
        undefined,
      );
      throw error;
    }
    return response;
  }

  private buildParallelLoggerOptions(
    stepName: string,
    stepIteration: number,
    subStepNames: string[],
    iteration: number,
    maxSteps: WorkflowMaxSteps,
  ): ParallelLoggerOptions {
    const options: ParallelLoggerOptions = {
      subStepNames,
      parentOnStream: this.deps.engineOptions.onStream,
      toolDisplayMode: this.deps.engineOptions.toolDisplayMode,
      quiet: this.deps.engineOptions.streamQuiet,
      progressInfo: {
        iteration,
        maxSteps,
      },
    };

    if (this.deps.engineOptions.taskPrefix != null && this.deps.engineOptions.taskColorIndex != null) {
      return {
        ...options,
        taskLabel: this.deps.engineOptions.taskPrefix,
        taskColorIndex: this.deps.engineOptions.taskColorIndex,
        parentStepName: stepName,
        stepIteration,
      };
    }

    return options;
  }

  private createTerminalParentResult(options: {
    step: WorkflowStep;
    state: WorkflowState;
    stepIteration: number;
    subResults: ParallelSubStepResult[];
    gateDiagnostics: Pick<AgentResponse, 'parallelBeforeReportGateFailures'>;
    terminalResults: ParallelSubStepResult[];
    status: ParallelTerminalStatus;
    providerInfo: StepRunResult['providerInfo'];
    primaryFailure: ParallelSubStepResult;
    failure?: StepRunResult['workflowCallFailure'];
  }): StepRunResult {
    const content = this.buildTerminalDiagnostic(
      options.step,
      options.terminalResults,
      options.status,
    );
    const primaryFailure = options.primaryFailure;
    const failureCategory = primaryFailure.response.failureCategory;
    const boundedContent = truncateUtf8PreservingMarker(content, MAX_AGENT_FAILURE_MESSAGE_BYTES);
    const failureError = truncateUtf8PreservingMarker(
      sanitizeSensitiveText(
        options.failure?.error
          ?? primaryFailure.response.error
          ?? primaryFailure.response.content,
      ),
      MAX_AGENT_FAILURE_MESSAGE_BYTES,
    );
    const retryCount = sumRetryCounts(options.subResults.map((result) => result.response));
    const response: AgentResponse = {
      persona: options.step.name,
      status: options.status,
      content: boundedContent,
      timestamp: new Date(),
      ...(options.status === 'error' || options.status === 'rate_limited'
        ? { error: failureError || boundedContent }
        : {}),
      ...(failureCategory && { failureCategory }),
      ...(primaryFailure.response.machineCheckAbort === true ? { machineCheckAbort: true } : {}),
      ...(primaryFailure.response.machineCheckEvidence === undefined
        ? {}
        : { machineCheckEvidence: primaryFailure.response.machineCheckEvidence }),
      ...(retryCount === undefined ? {} : { retryCount }),
      ...options.gateDiagnostics,
      ...(options.status === 'rate_limited'
        ? {
            ...(primaryFailure.response.errorKind === undefined
              ? {}
              : { errorKind: primaryFailure.response.errorKind }),
            ...(primaryFailure.response.rateLimitInfo === undefined
              ? {}
              : { rateLimitInfo: primaryFailure.response.rateLimitInfo }),
          }
        : {}),
    };

    options.state.stepOutputs.set(options.step.name, response);
    options.state.lastOutput = response;
    if (options.status === 'blocked') {
      this.deps.stepExecutor.persistPreviousResponseSnapshot(
        options.state,
        options.step.name,
        options.stepIteration,
        response.content,
      );
    }

    const selectedFailure = options.failure ?? this.toRunFailure(primaryFailure);
    return {
      response,
      instruction: options.subResults.map((result) => result.instruction).join('\n\n'),
      providerInfo: options.providerInfo,
      ...(selectedFailure === undefined ? {} : { workflowCallFailure: selectedFailure }),
      ...(primaryFailure.terminalOperation !== undefined
        ? { terminalOperation: primaryFailure.terminalOperation }
        : {}),
      consumedStepIterations: [
        options.step.name,
        ...options.subResults.map((result) => (
          buildScopedStepIterationIdentity(
            result.subStep.name,
            [options.step.name],
          )
        )),
      ],
    };
  }

  private selectFailureByDefinitionOrder(
    results: ParallelSubStepResult[],
  ): StepRunResult['workflowCallFailure'] {
    for (const result of results) {
      const failure = this.toRunFailure(result);
      if (failure !== undefined) {
        return failure;
      }
    }
    return undefined;
  }

  private toRunFailure(
    result: ParallelSubStepResult,
  ): StepRunResult['workflowCallFailure'] {
    const failureError = truncateUtf8PreservingMarker(
      sanitizeSensitiveText(result.response.error ?? result.response.content),
      MAX_AGENT_FAILURE_MESSAGE_BYTES,
    );
    if (result.response.machineCheckAbort === true) {
      const evidence = result.response.machineCheckEvidence;
      if (evidence === undefined) {
        throw new Error(`Machine check abort for parallel sub-step "${result.subStep.name}" is missing final evidence`);
      }
      return createRunFailure({
        kind: 'machine_check',
        step: evidence.stepName,
        reason: failureError,
        error: failureError,
        machineCheckEvidence: evidence,
      });
    }
    if (result.workflowCallFailure !== undefined) {
      return result.workflowCallFailure;
    }
    if (result.response.status !== 'error') {
      return undefined;
    }
    return createRunFailure({
      kind: 'step_error',
      step: result.subStep.name,
      reason: failureError,
      error: failureError,
      ...(result.freshRetryFailure === undefined ? {} : { freshRetryFailed: true }),
      ...(result.response.failureCategory === undefined
        ? {}
        : { failureCategory: result.response.failureCategory }),
    });
  }

  private collectTerminalResults(results: ParallelSubStepResult[]): ParallelSubStepResult[] {
    return results.filter((result) => (
      result.response.status === 'error'
      || result.response.status === 'blocked'
      || result.response.status === 'rate_limited'
    ));
  }

  private hasExplicitErrorAggregateRule(step: WorkflowStep): boolean {
    return step.rules?.some((rule) => aggregateConditionsOf(rule.condition).some(
      (condition) => condition.targetConditions.some(
        (target) => semanticLabelsOf(target).includes(PARALLEL_TERMINAL_ERROR_LABEL),
      ),
    )) === true;
  }

  private buildSubStepErrorDiagnostic(result: ParallelSubStepResult): string {
    const failureCategory = result.response.failureCategory ?? 'none';
    const detail = truncateUtf8PreservingMarker(
      sanitizeSensitiveText(result.response.error ?? result.response.content),
      MAX_AGENT_FAILURE_MESSAGE_BYTES,
    );
    return [
      '[ERROR]',
      `status: ${result.response.status}`,
      `failureCategory: ${failureCategory}`,
      `detail: ${detail}`,
    ].join('\n');
  }

  private buildTerminalDiagnostic(
    step: WorkflowStep,
    terminalResults: ParallelSubStepResult[],
    status: ParallelTerminalStatus,
  ): string {
    const detailLines = terminalResults.map((result) => {
      const failureCategory = result.response.failureCategory ?? 'none';
      const detail = sanitizeSensitiveText(result.response.error ?? result.response.content);
      const lines = [
        `- sub-step: ${result.subStep.name}`,
        `  status: ${result.response.status}`,
        `  failureCategory: ${failureCategory}`,
      ];
      if (result.response.rateLimitInfo) {
        lines.push(`  rateLimitInfo: provider=${result.response.rateLimitInfo.provider}, source=${result.response.rateLimitInfo.source}`);
      }
      lines.push(`  detail: ${detail}`);
      return lines.join('\n');
    });

    return [
      `Parallel step "${step.name}" returned ${status} because one or more sub-steps ended in a non-rule terminal status.`,
      'Aggregate rules were not evaluated as a normal review result because terminal sub-step statuses',
      'do not represent matched aggregate conditions such as all("approved") or any("needs_fix").',
      '',
      'Sub-step diagnostics:',
      ...detailLines,
    ].join('\n');
  }

  private firstFailureResult(results: ParallelSubStepResult[]): ParallelSubStepResult | undefined {
    return results.find(
      (result) => result.response.failureCategory
        === AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR,
    )
      ?? results.find((result) => result.response.failureCategory !== undefined)
      ?? results.find((result) => result.response.status === 'error');
  }

}
