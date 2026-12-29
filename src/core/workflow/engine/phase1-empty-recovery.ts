import type {
  AgentResponse,
  WorkflowResumePointEntry,
  WorkflowStep,
} from '../../models/types.js';
import type {
  PhasePromptParts,
  StepProviderInfo,
} from '../types.js';
import { runWithPhaseSpan } from '../observability/workflowSpans.js';
import { buildPhaseExecutionId } from '../../../shared/utils/phaseExecutionId.js';
import { AGENT_FAILURE_CATEGORIES, isSessionResumeFailureCategory } from '../../../shared/types/agent-failure.js';
import { getErrorMessage } from '../../../shared/utils/index.js';
import type { RunAgentOptions } from '../../../agents/types.js';
import { renderPhaseContext } from '../../../shared/prompts/phase-context.js';
import type { StreamCallback } from '../../../shared/types/provider.js';
import type { Phase1RecoveryContext } from '../../../shared/types/phase1-recovery.js';
import type { Phase1RecoveryResponse } from '../phase1-recovery-result.js';
import { Phase1ResumeRecoveryError } from '../phase1-recovery-result.js';
import { Phase1ToolObservations } from '../../../shared/tool-activity/phase1-observations.js';
import { createLogger } from '../../../shared/utils/debug.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import { SessionDiscardedBeforeDispatch } from '../../../shared/types/session-dispatch.js';
import { isConcreteSessionId } from './session-invalidation.js';

const log = createLogger('phase1-recovery');

const MAX_PHASE1_EXECUTIONS = 3;

export const PHASE1_EMPTY_OUTPUT_ERROR = 'Phase 1 returned empty output';

export const PHASE1_EMPTY_CONTINUATION_INSTRUCTION = [
  'Continue the review or work from the previous response.',
  'Complete the remaining work and return the final response body.',
  'Do not return an empty response.',
].join(' ');

export type Phase1AttemptReason =
  | 'initial'
  | 'provider_error_fresh'
  | 'resume_refusal_fresh'
  | 'empty_continuation'
  | 'empty_fresh'
  | 'publication_retry_fresh'
  | 'companion_fix'
  | 'live_intervention';

export interface Phase1Attempt {
  readonly sequence: number;
  readonly reason: Phase1AttemptReason;
  readonly instruction: string;
  readonly sessionId: string | undefined;
  readonly recoveryContext?: Phase1RecoveryContext;
  readonly validateSessionForDispatch?: RunAgentOptions['validateSessionForDispatch'];
}

interface Phase1EmptyRecoveryOptions extends Pick<RunAgentOptions, 'workflowMeta' | 'language'> {
  readonly resumeRefusalOnly?: true;
  readonly instruction: string;
  readonly initialSessionId: string | undefined;
  readonly resolveSessionId?: (sessionId: string | undefined) => string | undefined;
  readonly execute: (attempt: Phase1Attempt, observe: StreamCallback) => Promise<AgentResponse>;
  readonly discardSession: (sessionId: string | undefined) => void;
  readonly recordSupersededAttempt?: (
    response: AgentResponse,
    attempt: Phase1Attempt,
  ) => void;
}

export interface Phase1EmptyRecoveryResult extends Phase1RecoveryResponse {
  readonly finalAttempt: Phase1Attempt;
}

interface SingleFreshPhase1RetryOptions {
  readonly stepName: string;
  readonly sequence: number;
  readonly instruction: string;
  readonly discardSession: () => void;
  readonly execute: (
    attempt: Phase1Attempt,
  ) => Promise<{ response: AgentResponse; promptResolved: boolean }>;
  readonly complete: (
    response: AgentResponse,
    attempt: Phase1Attempt,
  ) => void;
}

interface ObservedPhase1AttemptOptions {
  readonly enabled: boolean;
  readonly runId: string | undefined;
  readonly workflowName: string;
  readonly eventStep: WorkflowStep;
  readonly spanStep: WorkflowStep;
  readonly iteration: number;
  readonly attempt: Phase1Attempt;
  readonly workflowStack: WorkflowResumePointEntry[] | undefined;
  readonly sanitizeText: ((text: string) => string) | undefined;
  readonly providerInfo: StepProviderInfo;
  readonly onPromptResolved?: (promptParts: PhasePromptParts) => void;
  readonly onAttemptError?: (error: unknown) => void;
  readonly execute: (
    instruction: string,
    sessionId: string | undefined,
    onPromptResolved: (promptParts: PhasePromptParts) => void,
  ) => Promise<AgentResponse>;
  readonly onPhaseStart: ((
    step: WorkflowStep,
    phase: 1,
    phaseName: 'execute',
    instruction: string,
    promptParts: PhasePromptParts,
    phaseExecutionId: string,
    iteration: number,
  ) => void) | undefined;
  readonly onPhaseCancelled?: CompleteObservedPhase1AttemptOptions['onPhaseComplete'];
  readonly onPhaseComplete?: CompleteObservedPhase1AttemptOptions['onPhaseComplete'];
  readonly failurePersona?: string;
  readonly recordFailure?: () => void;
}

interface CompleteObservedPhase1AttemptOptions {
  readonly eventStep: WorkflowStep;
  readonly iteration: number;
  readonly attempt: Phase1Attempt;
  readonly response: AgentResponse;
  readonly onPhaseComplete: ((
    step: WorkflowStep,
    phase: 1,
    phaseName: 'execute',
    content: string,
    status: string,
    error: string | undefined,
    phaseExecutionId: string,
    iteration: number,
  ) => void) | undefined;
}

export async function executeObservedPhase1Attempt(
  options: ObservedPhase1AttemptOptions,
): Promise<{ response: AgentResponse; promptResolved: boolean }> {
  const phaseExecutionId = buildPhaseExecutionId({
    step: options.eventStep.name,
    iteration: options.iteration,
    phase: 1,
    sequence: options.attempt.sequence,
  });
  let resolvedPromptParts: PhasePromptParts | undefined;
  let phaseStarted = false;
  const onPromptResolved = (promptParts: PhasePromptParts): void => {
    resolvedPromptParts = promptParts;
    options.onPromptResolved?.(promptParts);
    if (options.onPhaseStart === undefined) return;
    options.onPhaseStart(
      options.eventStep,
      1,
      'execute',
      options.attempt.instruction,
      promptParts,
      phaseExecutionId,
      options.iteration,
    );
    phaseStarted = true;
  };
  let response: AgentResponse;
  try {
    response = await runWithPhaseSpan({
      enabled: options.enabled,
      runId: options.runId,
      workflowName: options.workflowName,
      step: options.spanStep,
      iteration: options.iteration,
      phase: 1,
      phaseName: 'execute',
      instruction: options.attempt.instruction,
      phaseExecutionId,
      workflowStack: options.workflowStack,
      sanitizeText: options.sanitizeText,
      providerInfo: options.providerInfo,
      getPromptParts: () => resolvedPromptParts,
    }, () => options.execute(
      options.attempt.instruction,
      options.attempt.sessionId,
      onPromptResolved,
    ), (result) => ({
      status: result.status,
      content: result.content,
      error: result.error,
      providerUsage: result.providerUsage,
    }), (error) => error instanceof SessionDiscardedBeforeDispatch ? { status: 'cancelled' } : undefined);
  } catch (error) {
    if (error instanceof SessionDiscardedBeforeDispatch) {
      if (phaseStarted) {
        options.onPhaseCancelled?.(
          options.eventStep,
          1,
          'execute',
          '',
          'cancelled',
          undefined,
          phaseExecutionId,
          options.iteration,
        );
      }
      throw error;
    }
    options.onAttemptError?.(error);
    if (resolvedPromptParts !== undefined && options.onPhaseComplete !== undefined) {
      completeObservedPhase1Attempt({
        eventStep: options.eventStep,
        iteration: options.iteration,
        attempt: options.attempt,
        response: {
          persona: options.failurePersona ?? options.spanStep.name,
          status: 'error',
          content: '',
          error: getErrorMessage(error),
          timestamp: new Date(),
        },
        onPhaseComplete: options.onPhaseComplete,
      });
    }
    options.recordFailure?.();
    throw error;
  }
  return {
    response,
    promptResolved: resolvedPromptParts !== undefined,
  };
}

export function completeObservedPhase1Attempt(
  options: CompleteObservedPhase1AttemptOptions,
): void {
  options.onPhaseComplete?.(
    options.eventStep,
    1,
    'execute',
    options.response.content,
    options.response.status,
    options.response.error,
    buildPhaseExecutionId({
      step: options.eventStep.name,
      iteration: options.iteration,
      phase: 1,
      sequence: options.attempt.sequence,
    }),
    options.iteration,
  );
}

export async function runSingleFreshPhase1Retry(
  options: SingleFreshPhase1RetryOptions,
): Promise<AgentResponse> {
  options.discardSession();
  const attempt: Phase1Attempt = {
    sequence: options.sequence,
    reason: 'publication_retry_fresh',
    instruction: options.instruction,
    sessionId: undefined,
  };
  const result = await options.execute(attempt);
  if (!result.promptResolved) {
    throw new Error(`Missing prompt parts for phase start: ${options.stepName}:1`);
  }
  const response = isEmptyPhase1Response(result.response)
    ? { ...asEmptyOutputError(result.response), content: '' }
    : result.response;
  options.complete(response, attempt);
  return response;
}

function isEmptyPhase1Response(response: AgentResponse): boolean {
  return response.status === 'done'
    && response.structuredOutput === undefined
    && response.content.trim().length === 0;
}

function isResumeRefusal(response: AgentResponse): boolean {
  return response.status === 'error'
    && response.failureCategory === AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED;
}

/** Allow a fresh retry only for provider errors that are not rate limits, aborts or session resume failures. */
function isProviderErrorEligibleForFreshRetry(response: AgentResponse): boolean {
  return response.status === 'error'
    && response.errorKind !== 'rate_limit'
    && response.failureCategory !== AGENT_FAILURE_CATEGORIES.EXTERNAL_ABORT
    && !isSessionResumeFailureCategory(response.failureCategory);
}

function withEffectiveSession(
  response: AgentResponse,
  requestSessionId: string | undefined,
): AgentResponse {
  if (response.sessionId !== undefined || requestSessionId === undefined) {
    return response;
  }
  return { ...response, sessionId: requestSessionId };
}

function asEmptyOutputError(response: AgentResponse): AgentResponse {
  const withoutSession = { ...response };
  delete withoutSession.sessionId;
  return {
    ...withoutSession,
    status: 'error',
    error: PHASE1_EMPTY_OUTPUT_ERROR,
  };
}

export async function runPhase1WithEmptyRecovery(
  options: Phase1EmptyRecoveryOptions,
): Promise<Phase1EmptyRecoveryResult> {
  let executionCount = 0;
  let attemptSequence = 0;
  let sessionDiscarded = false;
  let resumeRecoveryFailed = false;
  let observations = new Phase1ToolObservations();
  const discardSession = (sessionId: string | undefined): void => {
    if (!isConcreteSessionId(sessionId)) return;
    sessionDiscarded = true;
    options.discardSession(sessionId);
  };

  const execute = async (
    reason: Phase1AttemptReason,
    instruction: string,
    sessionId: string | undefined,
    recoveryContext?: Phase1RecoveryContext,
    discardedBeforeDispatch?: string,
  ): Promise<{ attempt: Phase1Attempt; response: AgentResponse }> => {
    const effectiveSessionId = options.resolveSessionId === undefined ? sessionId : options.resolveSessionId(sessionId);
    const discardedSessionId = discardedBeforeDispatch
      ?? (effectiveSessionId === undefined ? sessionId : undefined);
    if (discardedSessionId !== undefined) {
      discardSession(discardedSessionId);
      if (reason === 'empty_continuation') {
        reason = 'empty_fresh';
        instruction = options.instruction;
      }
      recoveryContext = {
        failureReason: 'The previous session was discarded.',
        tools: observations.snapshot(),
      };
    }
    const resolveSessionId = options.resolveSessionId;
    const validateSessionForDispatch = resolveSessionId === undefined || !isConcreteSessionId(effectiveSessionId)
      ? undefined
      : (candidate: string | undefined) => {
          if (isConcreteSessionId(candidate) && resolveSessionId(candidate) === undefined) {
            throw new SessionDiscardedBeforeDispatch(candidate);
          }
        };
    const attempt: Phase1Attempt = {
      sequence: ++attemptSequence,
      reason,
      instruction,
      sessionId: effectiveSessionId,
      ...(recoveryContext === undefined ? {} : { recoveryContext }),
      ...(validateSessionForDispatch === undefined ? {} : { validateSessionForDispatch }),
    };
    const attemptObservations = new Phase1ToolObservations();
    executionCount++;
    let rawResponse: AgentResponse;
    try {
      rawResponse = await options.execute(attempt, (event) => attemptObservations.observe(event));
    } catch (error) {
      if (!(error instanceof SessionDiscardedBeforeDispatch) || validateSessionForDispatch === undefined) throw error;
      executionCount--;
      return execute(reason, instruction, undefined, recoveryContext, error.sessionId);
    }
    observations = attemptObservations;
    const response = withEffectiveSession(rawResponse, effectiveSessionId);
    return { attempt, response };
  };

  const recoverFresh = async (
    previous: { attempt: Phase1Attempt; response: AgentResponse },
    reason: 'provider_error_fresh' | 'empty_fresh' | 'resume_refusal_fresh',
    discardedSessionId: string | undefined,
  ) => {
    const providerError = previous.response.error?.trim();
    const recoveryContext: Phase1RecoveryContext = {
      failureReason: sanitizeSensitiveText(providerError || (isEmptyPhase1Response(previous.response)
        ? PHASE1_EMPTY_OUTPUT_ERROR
        : previous.response.failureCategory ?? previous.response.status)),
      tools: observations.snapshot(),
    };
    options.recordSupersededAttempt?.(previous.response, previous.attempt);
    discardSession(discardedSessionId);
    log.info('Retrying Phase 1 in a fresh session', {
      step: options.workflowMeta?.context?.assignment?.stepName ?? previous.response.persona,
      attempt: executionCount + 1,
      reason,
      failureReason: isEmptyPhase1Response(previous.response)
        ? PHASE1_EMPTY_OUTPUT_ERROR
        : previous.response.failureCategory ?? previous.response.status,
    });
    return execute(reason, options.instruction, undefined, recoveryContext);
  };

  const recoverRefusal = async (previous: { attempt: Phase1Attempt; response: AgentResponse }) => {
    if (!isResumeRefusal(previous.response)) return previous;
    if (executionCount >= MAX_PHASE1_EXECUTIONS) {
      discardSession(previous.response.sessionId);
      resumeRecoveryFailed = true;
      log.warn('Phase 1 resume recovery exhausted the execution limit', {
        step: options.workflowMeta?.context?.assignment?.stepName ?? previous.response.persona,
        attempt: executionCount,
        failureReason: previous.response.failureCategory,
      });
      const response = { ...previous.response };
      delete response.sessionId;
      return { ...previous, response };
    }
    let retried: typeof previous;
    try {
      retried = await recoverFresh(previous, 'resume_refusal_fresh', previous.response.sessionId);
    } catch (error) {
      log.warn('Phase 1 resume recovery failed to transfer the previous attempt', {
        step: options.workflowMeta?.context?.assignment?.stepName ?? previous.response.persona,
        attempt: executionCount,
        failureReason: previous.response.failureCategory,
      });
      throw new Phase1ResumeRecoveryError(error);
    }
    if (retried.response.status !== 'done' || isEmptyPhase1Response(retried.response)) {
      resumeRecoveryFailed = true;
      log.warn('Phase 1 resume recovery failed to transfer the previous attempt', {
        step: options.workflowMeta?.context?.assignment?.stepName ?? previous.response.persona,
        attempt: executionCount,
        failureReason: isEmptyPhase1Response(retried.response)
          ? PHASE1_EMPTY_OUTPUT_ERROR
          : retried.response.failureCategory ?? retried.response.status,
      });
      if (isEmptyPhase1Response(retried.response)) {
        discardSession(retried.response.sessionId);
        return { ...retried, response: asEmptyOutputError(retried.response) };
      }
      return { ...retried, response: { ...retried.response, status: 'error' as const } };
    }
    return retried;
  };

  const finish = (current: { attempt: Phase1Attempt; response: AgentResponse }): Phase1EmptyRecoveryResult => ({
    response: current.response,
    finalAttempt: current.attempt,
    ...(sessionDiscarded || resumeRecoveryFailed ? { recovery: { sessionDiscarded, resumeRecoveryFailed } } : {}),
  });

  const assignment = options.workflowMeta?.context?.assignment;
  const continuationInstruction = assignment === undefined
    ? PHASE1_EMPTY_CONTINUATION_INSTRUCTION
    : [
        renderPhaseContext(assignment, 1, options.language ?? 'en'),
        PHASE1_EMPTY_CONTINUATION_INSTRUCTION,
      ].join('\n\n');

  let current = await execute('initial', options.instruction, options.initialSessionId);
  current = await recoverRefusal(current);
  if (options.resumeRefusalOnly === true) return finish(current);
  if (current.attempt.reason === 'resume_refusal_fresh') return finish(current);

  if (
    isProviderErrorEligibleForFreshRetry(current.response)
    && executionCount < MAX_PHASE1_EXECUTIONS
  ) {
    current = await recoverFresh(current, 'provider_error_fresh', options.initialSessionId);
    current = await recoverRefusal(current);
    if (current.attempt.reason === 'resume_refusal_fresh') return finish(current);
  }

  if (!isEmptyPhase1Response(current.response)) {
    return finish(current);
  }

  const providerFreshCannotResume = current.attempt.reason === 'provider_error_fresh'
    && current.response.sessionId === undefined;
  if (executionCount < MAX_PHASE1_EXECUTIONS && !providerFreshCannotResume) {
    if (current.response.sessionId === undefined) {
      current = await recoverFresh(current, 'empty_fresh', options.initialSessionId);
    } else {
      options.recordSupersededAttempt?.(current.response, current.attempt);
      current = await execute(
        'empty_continuation',
        continuationInstruction,
        current.response.sessionId,
      );
    }
    current = await recoverRefusal(current);
    if (current.attempt.reason === 'resume_refusal_fresh') return finish(current);
  }

  if (!isEmptyPhase1Response(current.response)) {
    const isContinuation = current.attempt.reason === 'empty_continuation';
    const canRetry = isProviderErrorEligibleForFreshRetry(current.response);
    const retryInFreshSession = current.attempt.reason === 'empty_fresh'
      || (isContinuation && current.response.failureCategory === AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR);
    if (retryInFreshSession && canRetry && executionCount < MAX_PHASE1_EXECUTIONS) {
      const discardedSessionId = isContinuation ? current.attempt.sessionId : options.initialSessionId;
      current = await recoverFresh(current, 'provider_error_fresh', discardedSessionId);
      current = await recoverRefusal(current);
    } else if (!isContinuation || !canRetry) {
      return finish(current);
    }
  }

  if (
    current.attempt.reason === 'empty_continuation'
    && current.response.sessionId !== undefined
    && executionCount < MAX_PHASE1_EXECUTIONS
  ) {
    options.recordSupersededAttempt?.(current.response, current.attempt);
    // Keep the same session for the remaining continuation cases so completed tools are not replayed.
    current = await execute(
      'empty_continuation',
      options.instruction,
      current.response.sessionId,
    );
    current = await recoverRefusal(current);
  }

  if (isEmptyPhase1Response(current.response)) {
    discardSession(current.response.sessionId);
    return finish({ ...current, response: asEmptyOutputError(current.response) });
  }

  return finish(current);
}
