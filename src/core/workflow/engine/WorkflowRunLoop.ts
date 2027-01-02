import { resolveProviderAlias } from '../../../shared/types/provider.js';
import type { PreparedStepInstruction } from '../instruction/prepared-instruction.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { RATE_LIMIT_ERROR_MESSAGE } from '../../models/response.js';
import type {
  AgentResponse,
  FallbackContext,
  FallbackOperationOrigin,
  LoopMonitorConfig,
  RateLimitFallbackProvider,
  WorkflowMaxSteps,
  WorkflowState,
  WorkflowStep,
} from '../../models/types.js';
import { isNormalAgentWorkflowStep } from '../../models/types.js';
import { ABORT_STEP, COMPLETE_STEP, ERROR_MESSAGES } from '../constants.js';
import type {
  RuntimeStepResolution,
  StepProviderInfo,
  StepProviderInfoWithModelProvider,
  StepRunResult,
  WorkflowAbortKind,
  WorkflowAbortResult,
  WorkflowEngineOptions,
  WorkflowRunResult,
  WorkflowStepFailureSummary,
} from '../types.js';
import type { WorkflowRuleTransition } from './transitions.js';
import { decrementStepIteration } from './state-manager.js';
import { handleBlocked } from './blocked-handler.js';
import { getWorkflowStepKind, isDelegatedWorkflowStep } from '../step-kind.js';
import { resolvePromotionRuntime } from '../promotion/promotion-runtime.js';
import { createRoutingScope, resolveAutoRoutingRuntime } from '../auto-routing/resolver.js';
import { buildRoutingWorkSnapshot } from '../auto-routing/snapshot.js';
import { runWithStepSpan, type StepSpanParams } from '../observability/workflowSpans.js';
import {
  recordWorkflowCycleDetectedMetric,
  recordWorkflowLoopDetectedMetric,
} from '../observability/workflowMetrics.js';
import type { QualityGateRunResult } from '../quality-gates/types.js';
import type { MachineCheckEntry } from '../machine-checks/attempts.js';
import { RuleDetectionExhaustedError } from '../evaluation/RuleDetectionExhaustedError.js';
import { WorkflowCallAbortedError } from './WorkflowCallAbortedError.js';
import type { PreparedNormalStepExecution } from './StepExecutor.js';
import type { WorkflowCallExecutionToken } from './WorkflowCallRunner.js';
import { stepReportExecutionArgs } from '../step-completion.js';
import { requireWorkflowResumeStackSnapshot } from '../run/resume-point.js';
import { createRunFailure } from '../run/run-failure.js';
import {
  reviewerOperationOrigin,
  sameFallbackOperationOrigin,
} from './fallback-operation.js';
import {
  isAgentFailureError,
  isProviderStreamParseError,
} from '../../../shared/types/agent-failure.js';
import {
  recordWorkflowStepProviderActivity,
  recordWorkflowStepProviderEventActivity,
  type WorkflowStepAbortSignalContext,
  type WorkflowStepInactivityDeadline,
} from './step-deadline.js';
import type {
  ProviderActivityCallback,
  StreamCallback,
} from '../../../shared/types/provider.js';

const log = createLogger('workflow-run-loop');

interface SingleWorkflowIterationResult {
  response: AgentResponse;
  nextStep: string;
  isComplete: boolean;
  returnValue?: string;
  loopDetected?: boolean;
  abort?: WorkflowAbortResult;
}

type CommandGateTransitionResult =
  | { kind: 'transition'; transition: WorkflowRuleTransition }
  | { kind: 'quality_gate_failure'; response: AgentResponse };

interface WorkflowRunLoopDeps {
  state: WorkflowState;
  options: WorkflowEngineOptions;
  getWorkflowName: () => string;
  getWorkflowSteps?: () => WorkflowStep[];
  getTask: () => string;
  getCurrentWorkflowStack: () => StepSpanParams['workflowStack'];
  getCwd: () => string;
  machineCheckAttempts?: import('../machine-checks/attempts.js').MachineCheckAttemptTracker;
  getMachineCheckRetryEntry: () => MachineCheckEntry | undefined;
  setMachineCheckRetryEntry: (entry: MachineCheckEntry | undefined) => void;
  getMaxSteps: () => WorkflowMaxSteps;
  getReportDir: () => string;
  abortRequested: () => boolean;
  getStep: (name: string) => WorkflowStep;
  beginStepDeadline?: (
    step: WorkflowStep,
    runtime: RuntimeStepResolution | undefined,
    stepIteration: number,
  ) => WorkflowStepInactivityDeadline;
  refreshStepDeadline?: (
    step: WorkflowStep,
    runtime: RuntimeStepResolution | undefined,
    stepIteration: number,
  ) => WorkflowStepInactivityDeadline;
  disposeStepDeadline?: (step: WorkflowStep, stepIteration: number) => void;
  disposeAllStepDeadlines?: () => void;
  stepAbortSignalContext?: WorkflowStepAbortSignalContext;
  applyRuntimeEnvironment: (stage: 'step') => void;
  loopDetectorCheck: (stepName: string) => { shouldWarn?: boolean; shouldAbort?: boolean; count: number; isLoop: boolean };
  cycleDetectorRecordAndCheck: (stepName: string, nextStep: string) => { triggered: boolean; monitor?: LoopMonitorConfig; cycleCount: number };
  resolveDoneTransition: (step: WorkflowStep, response: AgentResponse) => WorkflowRuleTransition;
  runLoopMonitorJudge: (
    monitor: LoopMonitorConfig,
    cycleCount: number,
    triggeringStep: WorkflowStep,
    triggeringRuntime: RuntimeStepResolution | undefined,
    fallbackNextStep: string,
  ) => Promise<string>;
  runStep: (
    step: WorkflowStep,
    prebuiltInstruction?: PreparedStepInstruction,
    runtime?: RuntimeStepResolution,
    stepIteration?: number,
    preparedExecution?: PreparedNormalStepExecution,
    workflowCallExecution?: WorkflowCallExecutionToken,
    machineCheckEntry?: MachineCheckEntry,
  ) => Promise<StepRunResult>;
  runQualityGates: (options: {
    qualityGates: WorkflowStep['qualityGates'];
    projectRoot: string;
    step: WorkflowStep;
    childProcessEnv?: Readonly<Record<string, string>>;
    observabilityEnabled: boolean;
    runId?: string;
    workflowName?: string;
  }) => Promise<QualityGateRunResult>;
  persistPreviousResponseSnapshot: (
    state: WorkflowState,
    stepName: string,
    stepIteration: number,
    content: string,
  ) => void;
  prepareInstruction: (
    step: WorkflowStep,
    stepIteration: number,
    fallbackContext?: FallbackContext,
    machineCheckEntry?: MachineCheckEntry,
  ) => PreparedStepInstruction;
  buildPhase1Instruction: (step: WorkflowStep, instruction: string, runtime?: RuntimeStepResolution) => string;
  /** Engine が通常 agent ステップに渡す、実行前に一度だけ確定した入力。 */
  prepareNormalStepExecution: (
    step: WorkflowStep,
    stepIteration: number,
    runtime?: RuntimeStepResolution,
    machineCheckEntry?: MachineCheckEntry,
  ) => Promise<PreparedNormalStepExecution | undefined>;
  resolveStepProviderModel: (step: WorkflowStep, runtime?: RuntimeStepResolution) => StepProviderInfo;
  buildWorkflowMeta?: (step: WorkflowStep, runtime?: RuntimeStepResolution) => import('../../../agents/types.js').WorkflowMeta;
  /** auto-routing ルーター・promotion 評価への入力専用（補完前の解決）。 */
  resolveStepProviderModelBeforeAutoRouting: (
    step: WorkflowStep,
    runtime?: RuntimeStepResolution,
  ) => StepProviderInfoWithModelProvider;
  resolveRuntimeForStep: (step: WorkflowStep) => RuntimeStepResolution | undefined;
  claimStepOccurrence: (step: WorkflowStep) => number;
  setActiveStep: (
    step: WorkflowStep,
    iteration: number,
    occurrence: number,
    preparingNextStep?: boolean,
  ) => WorkflowCallExecutionToken | undefined;
  cancelPendingStepActivation: () => void;
  addUserInput: (input: string) => void;
  emit: (event: string, ...args: unknown[]) => void;
  updateMaxSteps: (maxSteps: number) => void;
}

function resolveMachineCheckEntry(
  deps: WorkflowRunLoopDeps,
  step: WorkflowStep,
): { entry: MachineCheckEntry | undefined; qualityGateRetry: boolean } {
  const retryEntry = deps.getMachineCheckRetryEntry();
  deps.setMachineCheckRetryEntry(undefined);
  if (retryEntry !== undefined) {
    return { entry: { ...retryEntry, continued: true }, qualityGateRetry: true };
  }
  const tracker = deps.machineCheckAttempts;
  if (tracker === undefined) return { entry: undefined, qualityGateRetry: false };
  return {
    entry: tracker.beginStep(step.name, JSON.stringify({
      workflow: deps.getWorkflowName(),
      stack: deps.getCurrentWorkflowStack(),
      step: step.name,
    }), deps.options.resumeStackPrefix),
    qualityGateRetry: false,
  };
}

function hasPendingParallelMachineCheckFailure(response: AgentResponse): boolean {
  return response.parallelBeforeReportGateFailures?.some((failure) => (
    failure.beforeReportGateFailed === true && failure.machineCheckEvidence !== undefined
  )) === true;
}

function retainMachineCheckEntryForContinuation(
  deps: WorkflowRunLoopDeps,
  entry: MachineCheckEntry | undefined,
  qualityGateRetry: boolean,
  response: AgentResponse,
): void {
  if (entry === undefined) return;
  if (
    qualityGateRetry
    || hasPendingParallelMachineCheckFailure(response)
    || deps.machineCheckAttempts?.hasStartedCheck(entry) === true
  ) {
    deps.setMachineCheckRetryEntry(entry);
  }
}

async function runWithStepDeadline<T>(
  deps: WorkflowRunLoopDeps,
  deadline: WorkflowStepInactivityDeadline | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  if (deadline === undefined || deps.stepAbortSignalContext === undefined) {
    return operation();
  }
  return deps.stepAbortSignalContext.runWith(deadline, operation);
}

function resolveStepAbortSignal(deps: WorkflowRunLoopDeps): AbortSignal | undefined {
  return deps.stepAbortSignalContext?.getAbortSignal() ?? deps.options.abortSignal;
}

function buildDeadlineActivityCallbacks(
  deps: WorkflowRunLoopDeps,
  executionUnitKey: string,
): { onStream?: StreamCallback; onActivity?: ProviderActivityCallback } {
  const recordActivity = deps.stepAbortSignalContext?.recordActivity;
  if (recordActivity === undefined) {
    return {};
  }
  return {
    onStream: (event) => recordWorkflowStepProviderEventActivity(
      recordActivity,
      executionUnitKey,
      event,
    ),
    onActivity: (activity) => recordWorkflowStepProviderActivity(
      recordActivity,
      executionUnitKey,
      activity,
    ),
  };
}

async function resolveStepPromotionRuntime(
  deps: WorkflowRunLoopDeps,
  step: WorkflowStep,
  stepIteration: number | undefined,
  runtime: RuntimeStepResolution | undefined,
): Promise<RuntimeStepResolution | undefined> {
  return resolvePromotionRuntime({
    cwd: deps.getCwd(),
    resolveStepProviderModel: deps.resolveStepProviderModelBeforeAutoRouting,
    providerLadders: deps.options.providerLadders,
    providerRoutingTagConflictPolicy: deps.options.providerRoutingTagConflictPolicy,
  }, step, stepIteration, runtime);
}

async function resolveStepAutoRoutingRuntime(
  deps: WorkflowRunLoopDeps,
  step: WorkflowStep,
  runtime: RuntimeStepResolution | undefined,
  routingInstruction: string | undefined,
): Promise<RuntimeStepResolution | undefined> {
  if (
    !deps.options.autoRouting
    || runtime?.fallback
    || getWorkflowStepKind(step) !== 'agent'
    || (isDelegatedWorkflowStep(step) && step.arpeggio === undefined)
    || step.parallel
  ) {
    return runtime;
  }

  const currentProviderInfo = deps.resolveStepProviderModelBeforeAutoRouting(step, runtime);
  const autoRuntime = await resolveAutoRoutingRuntime({
    workflowMeta: deps.buildWorkflowMeta?.(step, runtime),
    autoRouting: deps.options.autoRouting,
    scope: createRoutingScope({
      workflow: deps.getWorkflowName(),
      parentStep: step.name,
      workItem: step.name,
    }),
    step: {
      name: step.name,
      tags: step.tags,
      personaKey: step.providerRoutingPersonaKey,
      instruction: routingInstruction,
    },
    snapshot: buildRoutingWorkSnapshot({
      goal: deps.getTask(),
      userInputs: deps.state.userInputs,
      retryNote: deps.options.retryNote,
      step: {
        name: step.name,
        tags: step.tags ?? [],
        personaKey: step.providerRoutingPersonaKey,
        instruction: routingInstruction,
        stepType: 'normal',
        edit: step.edit,
        passPreviousResponse: step.passPreviousResponse === true,
      },
      lastOutput: deps.state.lastOutput?.content,
      sensitiveValues: deps.options.routingSensitiveValues,
    }),
    currentProviderInfo,
    estimator: deps.options.autoRoutingEstimator,
    runtime: deps.options.routingRuntime,
    logger: log,
    abortSignal: resolveStepAbortSignal(deps),
    ...buildDeadlineActivityCallbacks(deps, `auto-routing:${step.name}`),
  });
  if (!autoRuntime) {
    return runtime;
  }
  return {
    ...runtime,
    ...autoRuntime,
  };
}

function emitNormalRoutingDecision(
  deps: WorkflowRunLoopDeps,
  step: WorkflowStep,
  response: AgentResponse,
  instruction: string,
  providerInfo: StepProviderInfo,
  durationMs: number,
  iteration: number,
): void {
  if (isDelegatedWorkflowStep(step) || providerInfo.autoRoutingDecision === undefined) {
    return;
  }
  deps.emit(
    'routing:decision',
    step,
    response,
    instruction,
    providerInfo,
    'normal',
    durationMs,
    iteration,
    deps.getWorkflowName(),
  );
}

function recordNormalRoutingResult(
  deps: WorkflowRunLoopDeps,
  step: WorkflowStep,
  providerInfo: StepProviderInfo,
  response: AgentResponse,
): void {
  if (providerInfo.autoRoutingDecision === undefined) {
    return;
  }
  const scope = createRoutingScope({
    workflow: deps.getWorkflowName(),
    parentStep: step.name,
    workItem: step.name,
  });
  if (!deps.options.routingRuntime?.hasResolution(scope)) {
    return;
  }
  deps.options.routingRuntime.recordExecutionResult({
    scope,
    status: response.status === 'done' ? 'done' : 'failed',
  });
}

function sameFallbackProvider(
  candidate: RateLimitFallbackProvider,
  current: { provider?: StepProviderInfo['provider']; model?: StepProviderInfo['model'] },
): boolean {
  if (resolveProviderAlias(candidate.provider) !== resolveProviderAlias(current.provider)) {
    return false;
  }
  if (candidate.model === undefined) {
    return true;
  }
  return candidate.model === current.model;
}

function pickNextFallbackProvider(
  switchChain: readonly RateLimitFallbackProvider[] | undefined,
  current: StepProviderInfo,
  attempted: readonly RateLimitFallbackProvider[],
): RateLimitFallbackProvider | undefined {
  if (!switchChain || switchChain.length === 0) {
    return undefined;
  }
  return switchChain.find((candidate) => (
    !sameFallbackProvider(candidate, current)
    && !attempted.some((tried) => sameFallbackProvider(candidate, tried))
  ));
}

function toFallbackProvider(providerInfo: StepProviderInfo): RateLimitFallbackProvider {
  if (!providerInfo.provider) {
    throw new Error('Resolved provider is required for rate limit fallback');
  }
  return {
    provider: providerInfo.provider,
    ...(providerInfo.model !== undefined ? { model: providerInfo.model } : {}),
  };
}

function appendFallbackAttempt(
  attempted: readonly RateLimitFallbackProvider[],
  providerInfo: StepProviderInfo,
): RateLimitFallbackProvider[] {
  const current = toFallbackProvider(providerInfo);
  if (attempted.some((tried) => sameFallbackProvider(current, tried))) {
    return [...attempted];
  }
  return [...attempted, current];
}

function buildFallbackContext(
  deps: WorkflowRunLoopDeps,
  step: WorkflowStep,
  current: StepProviderInfo,
  fallback: RateLimitFallbackProvider,
  originalIteration: number,
  origin: FallbackOperationOrigin,
): FallbackContext {
  if (!current.provider) {
    throw new Error(`Step "${step.name}" has no resolved provider for rate limit fallback`);
  }
  return {
    reason: 'rate_limited',
    reasonDetail: RATE_LIMIT_ERROR_MESSAGE,
    originalIteration,
    previousProvider: current.provider,
    ...(current.model !== undefined ? { previousModel: current.model } : {}),
    currentProvider: fallback.provider,
    ...(fallback.model !== undefined ? { currentModel: fallback.model } : {}),
    stepName: step.name,
    reportDir: deps.getReportDir(),
    origin,
  };
}

function withFallbackRuntime(
  state: WorkflowState,
  step: WorkflowStep,
  runtime: RuntimeStepResolution | undefined,
): RuntimeStepResolution | undefined {
  if (!state.pendingFallback) {
    return runtime;
  }
  const fallback = state.pendingFallback;
  if (
    fallback.origin.stage === 'reviewer'
    && fallback.origin.reviewerStepName === step.name
  ) {
    return {
      ...runtime,
      providerInfo: {
        provider: fallback.currentProvider,
        model: fallback.currentModel,
        providerSource: 'step',
        modelSource: fallback.currentModel !== undefined ? 'step' : undefined,
      },
      fallback,
    };
  }
  return {
    ...runtime,
    fallback,
  };
}

function settleFallbackAttempt(
  state: WorkflowState,
  runtime: RuntimeStepResolution | undefined,
  status: AgentResponse['status'],
): void {
  if (runtime?.fallback === undefined) {
    return;
  }
  state.pendingFallback = undefined;
  if (status !== 'rate_limited') {
    state.rateLimitFallbackState = undefined;
  }
}

function advanceActiveStep(deps: WorkflowRunLoopDeps, nextStep: string, iteration: number): void {
  const resolvedStep = deps.getStep(nextStep);
  deps.state.currentStep = nextStep;
  const nextOccurrence = (deps.state.stepIterations.get(nextStep) ?? 0) + 1;
  deps.setActiveStep(resolvedStep, iteration, nextOccurrence, true);
}

function buildWorkflowAbortResult(
  kind: WorkflowAbortKind,
  stepName: string,
  reason: string,
  error: string,
  failureCategory?: AgentResponse['failureCategory'],
): WorkflowAbortResult {
  const failure = createRunFailure({
    kind,
    step: stepName,
    reason,
    error,
    ...(failureCategory === undefined ? {} : { failureCategory }),
  });
  return {
    kind,
    reason: failure.reason,
    failure,
  };
}

function abortWorkflow(
  deps: WorkflowRunLoopDeps,
  kind: WorkflowAbortKind,
  reason: string,
  options: {
    clearLastOutput?: boolean;
    failureError?: string;
    failureCategory?: AgentResponse['failureCategory'];
    failure?: WorkflowStepFailureSummary;
  } = {},
): WorkflowAbortResult {
  deps.state.status = 'aborted';
  if (options.clearLastOutput) {
    deps.state.lastOutput = undefined;
  }
  const failureError = options.failureError === undefined
    ? reason
    : options.failureError;
  const result = options.failure === undefined
    ? buildWorkflowAbortResult(
        kind,
        deps.state.currentStep,
        reason,
        failureError,
        options.failureCategory,
      )
    : {
        kind: options.failure.kind,
        reason: options.failure.reason,
        failure: options.failure,
      };
  deps.emit('workflow:abort', deps.state, result.reason, result.kind, result.failure);
  return result;
}

function abortWorkflowRuntimeError(deps: WorkflowRunLoopDeps, error: unknown): WorkflowAbortResult {
  if (workflowInterruptRequested(deps)) {
    return abortInterruptedWorkflow(deps);
  }
  if (error instanceof WorkflowCallAbortedError) {
    return abortWorkflow(deps, error.failure.kind, error.failure.reason, {
      clearLastOutput: true,
      failure: error.failure,
    });
  }
  if (error instanceof RuleDetectionExhaustedError) {
    const reason = 'rule_no_match';
    return abortWorkflow(deps, 'rule_no_match', reason, {
      clearLastOutput: true,
      failure: createRunFailure({
        kind: 'rule_no_match',
        step: error.stepName,
        reason,
        error: reason,
      }),
    });
  }
  if (isProviderStreamParseError(error)) {
    const failureError = error.message;
    return abortWorkflow(
      deps,
      'step_error',
      failureError,
      {
        clearLastOutput: true,
        failureError,
        failureCategory: error.failureCategory,
      },
    );
  }
  if (isAgentFailureError(error)) {
    return abortWorkflow(
      deps,
      'step_error',
      error.reason,
      {
        clearLastOutput: true,
        failureError: error.reason,
        failureCategory: error.failureCategory,
      },
    );
  }
  const errorMessage = getErrorMessage(error);
  return abortWorkflow(
    deps,
    'runtime_error',
    ERROR_MESSAGES.STEP_EXECUTION_FAILED(errorMessage),
    { clearLastOutput: true, failureError: errorMessage },
  );
}

function workflowInterruptRequested(deps: WorkflowRunLoopDeps): boolean {
  return workflowInterruptReason(deps) !== undefined;
}

function workflowInterruptReason(deps: WorkflowRunLoopDeps): string | undefined {
  if (deps.abortRequested()) {
    return 'Workflow interrupted by user (SIGINT)';
  }
  if (deps.options.abortSignal?.aborted === true) {
    return 'Workflow interrupted by external AbortSignal';
  }
  return undefined;
}

function abortInterruptedWorkflow(deps: WorkflowRunLoopDeps): WorkflowAbortResult {
  const reason = workflowInterruptReason(deps);
  if (reason === undefined) {
    throw new Error('Cannot abort workflow as interrupted without an interrupt request');
  }
  return abortWorkflow(deps, 'interrupt', reason, {
    clearLastOutput: true,
  });
}

function buildInterruptedIterationResult(
  deps: WorkflowRunLoopDeps,
  step: WorkflowStep,
  loopDetected?: boolean,
): SingleWorkflowIterationResult {
  const abort = abortInterruptedWorkflow(deps);
  return {
    response: {
      persona: step.persona ?? step.name,
      status: 'blocked',
      content: abort.reason,
      timestamp: new Date(),
    },
    nextStep: ABORT_STEP,
    isComplete: true,
    ...(loopDetected !== undefined ? { loopDetected } : {}),
    abort,
  };
}

function finalizeCompletion(deps: WorkflowRunLoopDeps): void {
  deps.state.status = 'completed';
}

type TerminalTransitionResult =
  | { handled: false }
  | {
      handled: true;
      transitionAccepted: boolean;
      abort?: WorkflowAbortResult;
    };

function abortStepTransition(
  deps: WorkflowRunLoopDeps,
  workflowCallFailure?: WorkflowStepFailureSummary,
): WorkflowAbortResult {
  if (workflowCallFailure === undefined) {
    return abortWorkflow(
      deps,
      'step_transition',
      'Workflow aborted by step transition',
    );
  }
  return abortWorkflow(
    deps,
    workflowCallFailure.kind,
    workflowCallFailure.reason,
    { failure: workflowCallFailure },
  );
}

function abortStepError(
  deps: WorkflowRunLoopDeps,
  step: WorkflowStep,
  result: StepRunResult,
): WorkflowAbortResult {
  const failureError = result.response.error ?? result.response.content;
  if (result.response.machineCheckAbort === true) {
    const evidence = result.response.machineCheckEvidence;
    if (evidence === undefined) {
      throw new Error(`Machine check abort for step "${step.name}" is missing final evidence`);
    }
    const failure = createRunFailure({
      kind: 'machine_check',
      step: evidence.stepName,
      reason: failureError,
      error: failureError,
      machineCheckEvidence: evidence,
    });
    return abortWorkflow(deps, 'machine_check', failure.reason, { failure });
  }
  if (result.workflowCallFailure !== undefined) {
    return abortWorkflow(
      deps,
      result.workflowCallFailure.kind,
      result.workflowCallFailure.reason,
      { failure: result.workflowCallFailure },
    );
  }
  if (result.response.failureCategory !== undefined) {
    return abortWorkflow(
      deps,
      'step_error',
      failureError,
      { failureError, failureCategory: result.response.failureCategory },
    );
  }
  return abortWorkflow(
    deps,
    'step_error',
    `Step "${step.name}" failed: ${failureError}`,
    { failureError },
  );
}

function handleTerminalTransition(
  deps: WorkflowRunLoopDeps,
  nextStep: string,
  workflowCallFailure?: WorkflowStepFailureSummary,
): TerminalTransitionResult {
  if (nextStep === COMPLETE_STEP) {
    finalizeCompletion(deps);
    deps.emit('workflow:complete', deps.state);
    return { handled: true, transitionAccepted: true };
  }
  if (nextStep === ABORT_STEP) {
    return {
      handled: true,
      transitionAccepted: true,
      abort: abortStepTransition(deps, workflowCallFailure),
    };
  }
  return { handled: false };
}

function validateUserInputRuntime(
  deps: WorkflowRunLoopDeps,
  step: WorkflowStep,
): WorkflowAbortResult | undefined {
  if (step.requiresUserInput !== true) {
    return undefined;
  }
  if (deps.options.interactive !== true) {
    return abortWorkflow(
      deps,
      'user_input_required',
      `Step "${step.name}" requires interactive user input but workflow interactive mode is disabled`,
    );
  }
  if (!deps.options.onUserInput) {
    return abortWorkflow(
      deps,
      'user_input_required',
      `Step "${step.name}" requires user input but no handler is configured`,
    );
  }
  return undefined;
}

function prepareRateLimitFallback(
  deps: WorkflowRunLoopDeps,
  step: WorkflowStep,
  response: AgentResponse,
  currentProvider: StepProviderInfo,
  origin: FallbackOperationOrigin,
  activeIteration: number,
  consumedStepIterations: readonly string[],
): { queued: true } | { queued: false; abort: WorkflowAbortResult } {
  deps.emit('step:rate_limited', step, response, response.rateLimitInfo);
  const previousAttempts = deps.state.rateLimitFallbackState !== undefined
    && sameFallbackOperationOrigin(deps.state.rateLimitFallbackState.origin, origin)
    ? deps.state.rateLimitFallbackState.attempts
    : [];
  const currentAttempts = appendFallbackAttempt(previousAttempts, currentProvider);
  const fallback = pickNextFallbackProvider(
    deps.options.rateLimitFallback?.switchChain,
    currentProvider,
    currentAttempts,
  );
  if (!fallback) {
    deps.state.rateLimitFallbackState = undefined;
    return {
      queued: false,
      abort: abortWorkflow(deps, 'rate_limited', `Step "${step.name}" hit a rate limit and no fallback provider is configured`),
    };
  }

  deps.state.rateLimitFallbackState = {
    origin,
    attempts: [...currentAttempts, fallback],
  };
  deps.state.pendingFallback = buildFallbackContext(
    deps,
    step,
    currentProvider,
    fallback,
    activeIteration,
    origin,
  );
  deps.state.iteration--;
  for (const stepName of new Set(consumedStepIterations)) {
    decrementStepIteration(deps.state, stepName);
  }
  return { queued: true };
}

function requireNextStep(step: WorkflowStep, transition: WorkflowRuleTransition): string {
  if (transition.nextStep) {
    return transition.nextStep;
  }
  throw new Error(`Step "${step.name}" resolved to a return transition where a next step is required`);
}

function applyQualityGateFailure(
  deps: WorkflowRunLoopDeps,
  step: WorkflowStep,
  stepIteration: number,
  response: AgentResponse,
): void {
  deps.state.stepOutputs.set(step.name, response);
  deps.state.lastOutput = response;
  deps.state.currentStep = step.name;
  deps.persistPreviousResponseSnapshot(deps.state, step.name, stepIteration, response.content);
}

function resolveQualityGateSnapshotIteration(
  state: WorkflowState,
  step: WorkflowStep,
  stepIteration: number | undefined,
): number {
  if (stepIteration !== undefined) {
    return stepIteration;
  }
  const currentIteration = state.stepIterations.get(step.name);
  if (currentIteration !== undefined) {
    return currentIteration;
  }
  throw new Error(`Step "${step.name}" completed without a step iteration for quality gate feedback`);
}

async function resolveCommandGateTransition(
  deps: WorkflowRunLoopDeps,
  step: WorkflowStep,
  response: AgentResponse,
  stepIteration: number | undefined,
  observabilityEnabled: boolean,
  pendingReportGateId: string | undefined,
): Promise<CommandGateTransitionResult> {
  const transition = deps.resolveDoneTransition(step, response);
  const confirmReportGate = () => {
    if (pendingReportGateId !== undefined && !workflowInterruptRequested(deps)) {
      deps.options.sharedRuntime?.reportExecutions?.confirmReviewGate(pendingReportGateId);
    }
  };
  if (transition.commandGates === 'skip') {
    confirmReportGate();
    return { kind: 'transition', transition };
  }

  const qualityGateResult = await deps.runQualityGates({
    qualityGates: step.qualityGates,
    projectRoot: deps.getCwd(),
    step,
    childProcessEnv: deps.options.childProcessEnv,
    observabilityEnabled,
    runId: deps.options.observabilityRunId,
    workflowName: deps.getWorkflowName(),
  });
  if (qualityGateResult.ok) {
    confirmReportGate();
    return { kind: 'transition', transition };
  }

  applyQualityGateFailure(
    deps,
    step,
    resolveQualityGateSnapshotIteration(deps.state, step, stepIteration),
    qualityGateResult.response,
  );
  return { kind: 'quality_gate_failure', response: qualityGateResult.response };
}

export async function runWorkflowToCompletion(deps: WorkflowRunLoopDeps): Promise<WorkflowRunResult> {
  try {
    return await runWorkflowToCompletionCore(deps);
  } finally {
    deps.disposeAllStepDeadlines?.();
    deps.cancelPendingStepActivation();
  }
}

async function runWorkflowToCompletionCore(deps: WorkflowRunLoopDeps): Promise<WorkflowRunResult> {
  let abort: WorkflowAbortResult | undefined;
  let returnValue: string | undefined;
  let deferredFreshRetryFailure: WorkflowStepFailureSummary | undefined;

  while (deps.state.status === 'running') {
    if (workflowInterruptRequested(deps)) {
      abort = abortInterruptedWorkflow(deps);
      break;
    }

    const step = deps.getStep(deps.state.currentStep);
    const stepKind = getWorkflowStepKind(step);
    const consumesIterationBudget = stepKind !== 'workflow_call';
    const maxSteps = deps.getMaxSteps();
    if (
      consumesIterationBudget
      &&
      deps.options.ignoreIterationLimit !== true
      && typeof maxSteps === 'number'
      && deps.state.iteration >= maxSteps
    ) {
      deps.emit('iteration:limit', deps.state.iteration, maxSteps);

      if (deps.options.onIterationLimit) {
        const additionalIterations = await deps.options.onIterationLimit({
          currentIteration: deps.state.iteration,
          maxSteps,
          currentStep: deps.state.currentStep,
        });
        if (additionalIterations !== null && additionalIterations > 0) {
          deps.updateMaxSteps(maxSteps + additionalIterations);
          continue;
        }
      }

      abort = abortWorkflow(deps, 'iteration_limit', ERROR_MESSAGES.MAX_STEPS_REACHED);
      break;
    }

    const { entry: machineCheckEntry, qualityGateRetry } = resolveMachineCheckEntry(deps, step);
    const userInputRuntimeAbort = validateUserInputRuntime(deps, step);
    if (userInputRuntimeAbort) {
      abort = userInputRuntimeAbort;
      break;
    }
    deps.applyRuntimeEnvironment('step');
    const loopCheck = deps.loopDetectorCheck(step.name);

    const observabilityEnabled = deps.options.observability?.enabled === true;

    if (loopCheck.shouldWarn) {
      if (observabilityEnabled) {
        recordWorkflowLoopDetectedMetric({
          runId: deps.options.observabilityRunId,
          workflowName: deps.getWorkflowName(),
          stepName: step.name,
        });
      }
      deps.emit('step:loop_detected', step, loopCheck.count);
    }
    if (loopCheck.shouldAbort) {
      abort = abortWorkflow(deps, 'loop_detected', ERROR_MESSAGES.LOOP_DETECTED(step.name, loopCheck.count));
      break;
    }

    if (consumesIterationBudget) {
      deps.state.iteration++;
    }
    const isDelegated = isDelegatedWorkflowStep(step);
    const activeIteration = deps.state.iteration;
    const stepIteration = deps.claimStepOccurrence(step);
    let workflowCallExecution: WorkflowCallExecutionToken | undefined;
    try {
      workflowCallExecution = deps.setActiveStep(step, activeIteration, stepIteration);
    } catch (error) {
      abort = abortWorkflowRuntimeError(deps, error);
      break;
    }
    let stepDeadline: WorkflowStepInactivityDeadline | undefined;
    let stepRuntime: RuntimeStepResolution | undefined;
    let preparedExecution: PreparedNormalStepExecution | undefined;
    let executionStep: WorkflowStep;
    let prebuiltInstruction: PreparedStepInstruction | undefined;
    let stepInstruction: string;
    let providerInfo: StepProviderInfo;
    let stepEventWorkflowStack: StepSpanParams['workflowStack'];
    try {
      stepDeadline = isNormalAgentWorkflowStep(step)
        ? deps.beginStepDeadline?.(
            step,
            withFallbackRuntime(deps.state, step, undefined),
            stepIteration,
          )
        : undefined;
      const prepared = await runWithStepDeadline(deps, stepDeadline, async () => {
        const baseStepRuntime = deps.resolveRuntimeForStep(step);
        const promotedRuntime = await resolveStepPromotionRuntime(
          deps,
          step,
          isDelegated ? undefined : stepIteration,
          baseStepRuntime,
        );
        const fallbackRuntime = withFallbackRuntime(deps.state, step, promotedRuntime);
        const resolvedRuntime = await resolveStepAutoRoutingRuntime(deps, step, fallbackRuntime, step.instruction);
        if (
          stepDeadline !== undefined
          && resolvedRuntime?.fallback === undefined
          && resolvedRuntime?.providerInfo?.autoRoutingDecision !== undefined
        ) {
          stepDeadline = deps.refreshStepDeadline?.(step, resolvedRuntime, stepIteration) ?? stepDeadline;
        }
        return runWithStepDeadline(deps, stepDeadline, async () => {
          const resolvedPreparedExecution = await deps.prepareNormalStepExecution(
            step,
            stepIteration,
            resolvedRuntime,
            machineCheckEntry,
          );
          const resolvedExecutionStep = resolvedPreparedExecution?.executableStep ?? step;
          const resolvedPrebuiltInstruction = resolvedPreparedExecution === undefined && !isDelegated
            ? deps.prepareInstruction(step, stepIteration, resolvedRuntime?.fallback, machineCheckEntry)
            : undefined;
          const resolvedStepInstruction = resolvedPreparedExecution?.phase1Instruction
            ?? (resolvedPrebuiltInstruction
            ? deps.buildPhase1Instruction(step, resolvedPrebuiltInstruction.text, resolvedRuntime)
            : '');
          const resolvedProviderInfo = deps.resolveStepProviderModel(resolvedExecutionStep, resolvedRuntime);
          const resolvedWorkflowStack = requireWorkflowResumeStackSnapshot(
            deps.getCurrentWorkflowStack(),
          );
          return {
            stepRuntime: resolvedRuntime,
            preparedExecution: resolvedPreparedExecution,
            executionStep: resolvedExecutionStep,
            prebuiltInstruction: resolvedPrebuiltInstruction,
            stepInstruction: resolvedStepInstruction,
            providerInfo: resolvedProviderInfo,
            stepEventWorkflowStack: resolvedWorkflowStack,
          };
        });
      });
      ({
        stepRuntime,
        preparedExecution,
        executionStep,
        prebuiltInstruction,
        stepInstruction,
        providerInfo,
        stepEventWorkflowStack,
      } = prepared);
    } catch (error) {
      workflowCallExecution?.fail(error);
      if (workflowInterruptRequested(deps)) {
        abort = abortInterruptedWorkflow(deps);
        break;
      }
      abort = abortWorkflowRuntimeError(deps, error);
      break;
    }
    if (workflowInterruptRequested(deps)) {
      workflowCallExecution?.cancel();
      abort = abortInterruptedWorkflow(deps);
      break;
    }
    if (consumesIterationBudget) {
      const ownWorkflowSteps = deps.getWorkflowSteps?.();
      const ownStepIndex = ownWorkflowSteps?.findIndex((candidate) => candidate.name === executionStep.name);
      deps.emit(
        'step:start',
        executionStep,
        activeIteration,
        stepInstruction,
        providerInfo,
        deps.getWorkflowName(),
        step.name,
        stepIteration,
        stepEventWorkflowStack,
        ownStepIndex !== undefined && ownStepIndex >= 0 ? ownStepIndex : undefined,
        ownWorkflowSteps?.length,
      );
    }

    try {
      const startedAt = Date.now();
      const executeStep = () => deps.runStep(
        step,
        prebuiltInstruction,
        stepRuntime,
        stepIteration,
        preparedExecution,
        workflowCallExecution,
        machineCheckEntry,
      );
      const result = await runWithStepDeadline(
        deps,
        stepDeadline,
        consumesIterationBudget
          ? () => runWithStepSpan({
              enabled: observabilityEnabled,
              runId: deps.options.observabilityRunId,
              workflowName: deps.getWorkflowName(),
              step: executionStep,
              iteration: activeIteration,
              stepIteration,
              instruction: stepInstruction,
              workflowStack: stepEventWorkflowStack,
              sanitizeText: deps.options.sanitizeObservabilityText,
              providerInfo,
              getFinalStepIteration: () => deps.state.stepIterations.get(step.name),
              traceTaskMetadata: deps.options.traceTaskMetadata,
            }, executeStep)
          : executeStep,
      );
      if (workflowInterruptRequested(deps)) {
        abort = abortInterruptedWorkflow(deps);
        break;
      }
      const { response, instruction, providerInfo: resultProviderInfo } = result;
      const completedProviderInfo = resultProviderInfo ?? providerInfo;
      if (consumesIterationBudget) {
        recordNormalRoutingResult(deps, step, completedProviderInfo, response);
        emitNormalRoutingDecision(
          deps,
          step,
          response,
          instruction,
          completedProviderInfo,
          Math.max(0, Date.now() - startedAt),
          activeIteration,
        );
        settleFallbackAttempt(deps.state, stepRuntime, response.status);
        deps.emit(
          'step:complete',
          executionStep,
          response,
          instruction,
          step.name,
          stepEventWorkflowStack,
        );
      }

      const reportStore = deps.options.sharedRuntime?.reportExecutions;
      const reviewEnabled = consumesIterationBudget && reportStore?.reviewEvidenceEnabled === true;
      if (reviewEnabled && (response.status !== 'done' || result.qualityGateFailure !== undefined)) {
        deps.emit('step:reviewable', executionStep, response, instruction, step.name, stepEventWorkflowStack);
      }

      if (response.status === 'rate_limited') {
        const terminalOperation = result.terminalOperation ?? {
          origin: reviewerOperationOrigin(step.name),
          providerInfo: completedProviderInfo,
        };
        const consumedStepIterations = result.consumedStepIterations ?? [step.name];
        const fallbackResult = prepareRateLimitFallback(
          deps,
          step,
          response,
          terminalOperation.providerInfo,
          terminalOperation.origin,
          activeIteration,
          consumedStepIterations,
        );
        if (!fallbackResult.queued) {
          abort = fallbackResult.abort;
          break;
        }
        retainMachineCheckEntryForContinuation(deps, machineCheckEntry, qualityGateRetry, response);
        continue;
      }

      if (result.qualityGateFailure) {
        deps.setMachineCheckRetryEntry(machineCheckEntry);
        applyQualityGateFailure(
          deps,
          step,
          result.qualityGateFailure.stepIteration,
          result.qualityGateFailure.response,
        );
        continue;
      }

      if (response.status === 'blocked') {
        deps.emit('step:blocked', step, response);
        const result = await handleBlocked(step, response, deps.options);
        if (result.kind === 'continued') {
          retainMachineCheckEntryForContinuation(deps, machineCheckEntry, qualityGateRetry, response);
          deps.addUserInput(result.userInput);
          deps.emit('step:user_input', step, result.userInput);
          continue;
        }
        abort = result.kind === 'cancelled'
          ? abortWorkflow(deps, 'user_input_cancelled', 'User input cancelled')
          : abortWorkflow(
              deps,
              'blocked',
              'Workflow blocked and no user input provided',
            );
        break;
      }

      if (response.status === 'error') {
        abort = abortStepError(deps, step, result);
        break;
      }

      const commandGateTransition = await resolveCommandGateTransition(
        deps,
        step,
        response,
        stepIteration,
        observabilityEnabled,
        result.pendingReportGate === true ? result.reportExecutionId : undefined,
      );
      if (reviewEnabled) {
        const accepted = commandGateTransition.kind === 'transition';
        const prepared = preparedExecution ?? prebuiltInstruction;
        deps.emit(
          'step:reviewable', executionStep, accepted ? response : commandGateTransition.response,
          instruction, step.name, stepEventWorkflowStack,
          ...(accepted ? stepReportExecutionArgs(
            deps.options,
            result.reportExecutionId,
            result.declaredReports ?? (prepared === undefined ? undefined : prepared.declaredReports ?? []),
            step.inputReports !== undefined,
          ) : []),
        );
      }
      if (commandGateTransition.kind === 'quality_gate_failure') {
        deps.setMachineCheckRetryEntry(machineCheckEntry);
        continue;
      }
      const { transition } = commandGateTransition;

      if (transition.requiresUserInput) {
        if (!deps.options.onUserInput) {
          abort = abortWorkflow(deps, 'user_input_required', 'User input required but no handler is configured');
          break;
        }
        const userInput = await deps.options.onUserInput({ step, response, prompt: response.content });
        if (userInput === null) {
          abort = abortWorkflow(deps, 'user_input_cancelled', 'User input cancelled');
          break;
        }
        retainMachineCheckEntryForContinuation(deps, machineCheckEntry, qualityGateRetry, response);
        deps.addUserInput(userInput);
        deps.emit('step:user_input', step, userInput);
        deps.state.currentStep = step.name;
        continue;
      }

      // Automatic routing can return a label without replacing the previous review.
      if (stepKind !== 'system' || response.systemWaitTimeout === true || response.matchedRuleMethod !== 'auto_select') {
        deferredFreshRetryFailure = result.deferredFreshRetryFailure;
      }

      if (transition.returnValue !== undefined) {
        finalizeCompletion(deps);
        result.commitTransition?.({
          kind: 'return',
          returnValue: transition.returnValue,
        });
        returnValue = transition.returnValue;
        deps.emit('workflow:complete', deps.state);
        break;
      }

      let nextStep = requireNextStep(step, transition);
      log.debug('Step transition', {
        from: step.name,
        status: response.status,
        matchedRuleIndex: response.matchedRuleIndex,
        nextStep,
      });

      const naturalTerminal = handleTerminalTransition(
        deps,
        nextStep,
        result.workflowCallFailure,
      );
      if (naturalTerminal.handled) {
        if (naturalTerminal.transitionAccepted) {
          result.commitTransition?.({ kind: 'next_step', nextStep });
        }
        abort = naturalTerminal.abort;
        break;
      }

      const cycleCheck = deps.cycleDetectorRecordAndCheck(step.name, nextStep);
      if (cycleCheck.triggered && cycleCheck.monitor) {
        log.info('Loop monitor cycle threshold reached', {
          cycle: cycleCheck.monitor.cycle,
          cycleCount: cycleCheck.cycleCount,
          threshold: cycleCheck.monitor.threshold,
        });
        if (observabilityEnabled) {
          recordWorkflowCycleDetectedMetric({
            runId: deps.options.observabilityRunId,
            workflowName: deps.getWorkflowName(),
            stepName: step.name,
          });
        }
        deps.emit('step:cycle_detected', cycleCheck.monitor, cycleCheck.cycleCount);
        nextStep = await deps.runLoopMonitorJudge(cycleCheck.monitor, cycleCheck.cycleCount, step, stepRuntime, nextStep);
      }

      const monitoredTerminal = handleTerminalTransition(deps, nextStep);
      if (monitoredTerminal.handled) {
        if (monitoredTerminal.transitionAccepted) {
          result.commitTransition?.({ kind: 'next_step', nextStep });
        }
        abort = monitoredTerminal.abort;
        break;
      }
      result.commitTransition?.({ kind: 'next_step', nextStep });
      advanceActiveStep(deps, nextStep, deps.state.iteration);
    } catch (error) {
      workflowCallExecution?.fail(error);
      abort = abortWorkflowRuntimeError(deps, error);
      break;
    } finally {
      workflowCallExecution?.cancel();
    }
  }

  return abort
    ? { state: deps.state, abort }
    : {
        state: deps.state,
        ...(returnValue !== undefined ? { returnValue } : {}),
        ...(deferredFreshRetryFailure === undefined ? {} : { deferredFreshRetryFailure }),
      };
}

export async function runSingleWorkflowIteration(deps: WorkflowRunLoopDeps): Promise<SingleWorkflowIterationResult> {
  const step = deps.getStep(deps.state.currentStep);
  try {
    const result = await runSingleWorkflowIterationCore(deps);
    if (result.isComplete || result.abort !== undefined) {
      deps.cancelPendingStepActivation();
    }
    if (result.isComplete || result.nextStep !== step.name) {
      deps.disposeStepDeadline?.(step, deps.state.stepIterations.get(step.name) ?? 0);
    }
    return result;
  } catch (error) {
    deps.disposeAllStepDeadlines?.();
    deps.cancelPendingStepActivation();
    if (
      !workflowInterruptRequested(deps)
      && !(error instanceof RuleDetectionExhaustedError)
      && !(error instanceof WorkflowCallAbortedError)
    ) {
      throw error;
    }
    const abort = abortWorkflowRuntimeError(deps, error);
    return {
      response: {
        persona: step.persona ?? step.name,
        status: 'blocked',
        content: abort.reason,
        timestamp: new Date(),
      },
      nextStep: ABORT_STEP,
      isComplete: true,
      abort,
    };
  }
}

async function runSingleWorkflowIterationCore(deps: WorkflowRunLoopDeps): Promise<SingleWorkflowIterationResult> {
  const step = deps.getStep(deps.state.currentStep);
  const { entry: machineCheckEntry, qualityGateRetry } = resolveMachineCheckEntry(deps, step);
  if (workflowInterruptRequested(deps)) {
    return buildInterruptedIterationResult(deps, step);
  }
  const userInputRuntimeAbort = validateUserInputRuntime(deps, step);
  if (userInputRuntimeAbort) {
    return {
      response: {
        persona: step.persona ?? step.name,
        status: 'blocked',
        content: userInputRuntimeAbort.reason,
        timestamp: new Date(),
      },
      nextStep: ABORT_STEP,
      isComplete: true,
      abort: userInputRuntimeAbort,
    };
  }
  deps.applyRuntimeEnvironment('step');
  const loopCheck = deps.loopDetectorCheck(step.name);
  const observabilityEnabled = deps.options.observability?.enabled === true;

  if (loopCheck.shouldWarn && observabilityEnabled) {
    recordWorkflowLoopDetectedMetric({
      runId: deps.options.observabilityRunId,
      workflowName: deps.getWorkflowName(),
      stepName: step.name,
    });
  }

  if (loopCheck.shouldAbort) {
    const abort = abortWorkflow(deps, 'loop_detected', ERROR_MESSAGES.LOOP_DETECTED(step.name, loopCheck.count));
    return {
      response: {
        persona: step.persona ?? step.name,
        status: 'blocked',
        content: abort.reason,
        timestamp: new Date(),
      },
      nextStep: ABORT_STEP,
      isComplete: true,
      loopDetected: true,
      abort,
    };
  }

  if (getWorkflowStepKind(step) !== 'workflow_call') {
    deps.state.iteration++;
  }
  const activeIteration = deps.state.iteration;
  const isDelegated = isDelegatedWorkflowStep(step);
  const stepIteration = deps.claimStepOccurrence(step);
  const workflowCallExecution = deps.setActiveStep(step, activeIteration, stepIteration);
  let stepDeadline: WorkflowStepInactivityDeadline | undefined;
  try {
    stepDeadline = isNormalAgentWorkflowStep(step)
      ? deps.beginStepDeadline?.(
          step,
          withFallbackRuntime(deps.state, step, undefined),
          stepIteration,
        )
      : undefined;
    const prepared = await runWithStepDeadline(deps, stepDeadline, async () => {
      const baseStepRuntime = deps.resolveRuntimeForStep(step);
      const promotedRuntime = await resolveStepPromotionRuntime(
        deps,
        step,
        isDelegated ? undefined : stepIteration,
        baseStepRuntime,
      );
      const fallbackRuntime = withFallbackRuntime(deps.state, step, promotedRuntime);
      const resolvedRuntime = await resolveStepAutoRoutingRuntime(deps, step, fallbackRuntime, step.instruction);
      if (
        stepDeadline !== undefined
        && resolvedRuntime?.fallback === undefined
        && resolvedRuntime?.providerInfo?.autoRoutingDecision !== undefined
      ) {
        stepDeadline = deps.refreshStepDeadline?.(step, resolvedRuntime, stepIteration) ?? stepDeadline;
      }
      return runWithStepDeadline(deps, stepDeadline, async () => {
        const resolvedPreparedExecution = await deps.prepareNormalStepExecution(
          step,
          stepIteration,
          resolvedRuntime,
          machineCheckEntry,
        );
        const resolvedExecutionStep = resolvedPreparedExecution?.executableStep ?? step;
        const resolvedPrebuiltInstruction = resolvedPreparedExecution === undefined && !isDelegated
          ? deps.prepareInstruction(step, stepIteration, resolvedRuntime?.fallback, machineCheckEntry)
          : undefined;
        const resolvedStepInstruction = resolvedPreparedExecution?.phase1Instruction
          ?? (deps.options.observability?.enabled === true && resolvedPrebuiltInstruction
            ? deps.buildPhase1Instruction(step, resolvedPrebuiltInstruction.text, resolvedRuntime)
            : '');
        const resolvedProviderInfo = deps.resolveStepProviderModel(resolvedExecutionStep, resolvedRuntime);
        return {
          stepRuntime: resolvedRuntime,
          preparedExecution: resolvedPreparedExecution,
          executionStep: resolvedExecutionStep,
          prebuiltInstruction: resolvedPrebuiltInstruction,
          stepInstruction: resolvedStepInstruction,
          providerInfo: resolvedProviderInfo,
        };
      });
    });
    if (workflowInterruptRequested(deps)) {
      return buildInterruptedIterationResult(deps, step, loopCheck.isLoop);
    }
    const {
      stepRuntime,
      preparedExecution,
      executionStep,
      prebuiltInstruction,
      stepInstruction,
      providerInfo,
    } = prepared;
    const startedAt = Date.now();
    const executeStep = () => deps.runStep(
      step,
      prebuiltInstruction,
      stepRuntime,
      stepIteration,
      preparedExecution,
      workflowCallExecution,
      machineCheckEntry,
    );
    const result = await runWithStepDeadline(
      deps,
      stepDeadline,
      getWorkflowStepKind(step) === 'workflow_call'
        ? executeStep
        : () => runWithStepSpan({
            enabled: observabilityEnabled,
            runId: deps.options.observabilityRunId,
            workflowName: deps.getWorkflowName(),
            step: executionStep,
            iteration: activeIteration,
            stepIteration,
            instruction: stepInstruction,
            workflowStack: deps.getCurrentWorkflowStack(),
            sanitizeText: deps.options.sanitizeObservabilityText,
            providerInfo,
            getFinalStepIteration: () => deps.state.stepIterations.get(step.name),
            traceTaskMetadata: deps.options.traceTaskMetadata,
          }, executeStep),
    );
  if (workflowInterruptRequested(deps)) {
    return buildInterruptedIterationResult(deps, step, loopCheck.isLoop);
  }
  const { response, providerInfo: resultProviderInfo } = result;
  const completedProviderInfo = resultProviderInfo ?? providerInfo;
  if (getWorkflowStepKind(step) !== 'workflow_call') {
    recordNormalRoutingResult(deps, step, completedProviderInfo, response);
    emitNormalRoutingDecision(
      deps,
      step,
      response,
      result.instruction,
      completedProviderInfo,
      Math.max(0, Date.now() - startedAt),
      activeIteration,
    );
    settleFallbackAttempt(deps.state, stepRuntime, response.status);
  }

  if (response.status === 'blocked') {
    deps.emit('step:blocked', step, response);
    const blockedResult = await handleBlocked(step, response, deps.options);
    if (blockedResult.kind === 'continued') {
      retainMachineCheckEntryForContinuation(deps, machineCheckEntry, qualityGateRetry, response);
      deps.addUserInput(blockedResult.userInput);
      deps.emit('step:user_input', step, blockedResult.userInput);
      return { response, nextStep: step.name, isComplete: false, loopDetected: loopCheck.isLoop };
    }
    const abort = blockedResult.kind === 'cancelled'
      ? abortWorkflow(deps, 'user_input_cancelled', 'User input cancelled')
      : abortWorkflow(deps, 'blocked', 'Workflow blocked and no user input provided');
    return { response, nextStep: ABORT_STEP, isComplete: true, loopDetected: loopCheck.isLoop, abort };
  }
  if (response.status === 'rate_limited') {
    const terminalOperation = result.terminalOperation ?? {
      origin: reviewerOperationOrigin(step.name),
      providerInfo: completedProviderInfo,
    };
    const consumedStepIterations = result.consumedStepIterations ?? [step.name];
    const fallbackResult = prepareRateLimitFallback(
      deps,
      step,
      response,
      terminalOperation.providerInfo,
      terminalOperation.origin,
      activeIteration,
      consumedStepIterations,
    );
    if (fallbackResult.queued) {
      retainMachineCheckEntryForContinuation(deps, machineCheckEntry, qualityGateRetry, response);
      return { response, nextStep: step.name, isComplete: false, loopDetected: loopCheck.isLoop };
    }
    return {
      response,
      nextStep: ABORT_STEP,
      isComplete: true,
      loopDetected: loopCheck.isLoop,
      abort: fallbackResult.abort,
    };
  }
  if (response.status === 'error') {
    const abort = abortStepError(deps, step, result);
    return { response, nextStep: ABORT_STEP, isComplete: true, loopDetected: loopCheck.isLoop, abort };
  }

  if (result.qualityGateFailure) {
    deps.setMachineCheckRetryEntry(machineCheckEntry);
    applyQualityGateFailure(
      deps,
      step,
      result.qualityGateFailure.stepIteration,
      result.qualityGateFailure.response,
    );
    return {
      response: result.qualityGateFailure.response,
      nextStep: step.name,
      isComplete: false,
      loopDetected: loopCheck.isLoop,
    };
  }

  const commandGateTransition = await resolveCommandGateTransition(
    deps,
    step,
    response,
    stepIteration,
    observabilityEnabled,
    result.pendingReportGate === true ? result.reportExecutionId : undefined,
  );
  if (commandGateTransition.kind === 'quality_gate_failure') {
    deps.setMachineCheckRetryEntry(machineCheckEntry);
    return {
      response: commandGateTransition.response,
      nextStep: step.name,
      isComplete: false,
      loopDetected: loopCheck.isLoop,
    };
  }
  const { transition } = commandGateTransition;

  if (transition.requiresUserInput) {
    if (!deps.options.onUserInput) {
      const abort = abortWorkflow(deps, 'user_input_required', 'User input required but no handler is configured');
      return { response, nextStep: ABORT_STEP, isComplete: true, loopDetected: loopCheck.isLoop, abort };
    }
    const userInput = await deps.options.onUserInput({ step, response, prompt: response.content });
    if (userInput === null) {
      const abort = abortWorkflow(deps, 'user_input_cancelled', 'User input cancelled');
      return { response, nextStep: ABORT_STEP, isComplete: true, loopDetected: loopCheck.isLoop, abort };
    }
    retainMachineCheckEntryForContinuation(deps, machineCheckEntry, qualityGateRetry, response);
    deps.addUserInput(userInput);
    deps.emit('step:user_input', step, userInput);
    deps.state.currentStep = step.name;
    return { response, nextStep: step.name, isComplete: false, loopDetected: loopCheck.isLoop };
  }

  if (transition.returnValue !== undefined) {
    finalizeCompletion(deps);
    result.commitTransition?.({
      kind: 'return',
      returnValue: transition.returnValue,
    });
    return {
      response,
      nextStep: COMPLETE_STEP,
      isComplete: true,
      returnValue: transition.returnValue,
      loopDetected: loopCheck.isLoop,
    };
  }

  const nextStep = requireNextStep(step, transition);
  const isComplete = nextStep === COMPLETE_STEP || nextStep === ABORT_STEP;

  if (!isComplete) {
    result.commitTransition?.({ kind: 'next_step', nextStep });
    advanceActiveStep(deps, nextStep, deps.state.iteration);
  } else if (nextStep === COMPLETE_STEP) {
    finalizeCompletion(deps);
    result.commitTransition?.({ kind: 'next_step', nextStep });
  } else {
    result.commitTransition?.({ kind: 'next_step', nextStep });
  }

  if (nextStep === ABORT_STEP) {
    const abort = abortStepTransition(deps, result.workflowCallFailure);
    return { response, nextStep, isComplete, loopDetected: loopCheck.isLoop, abort };
  }

  return { response, nextStep, isComplete, loopDetected: loopCheck.isLoop };
  } catch (error) {
    workflowCallExecution?.fail(error);
    throw error;
  } finally {
    workflowCallExecution?.cancel();
  }
}
