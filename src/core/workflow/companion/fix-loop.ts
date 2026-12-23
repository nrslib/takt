import type { AgentResponse, CompanionFinding } from '../../models/index.js';
import { safeExternalErrorMessage } from '../../../shared/utils/safeExternalErrorMessage.js';
import { createAbortError } from './abort.js';
import type { Phase1RecoveryState } from '../phase1-recovery-result.js';
import { Phase1ResumeRecoveryError } from '../phase1-recovery-result.js';
import { buildCompanionFollowUpInstruction } from './evidence.js';
import {
  isLiveInterventionStructuredOutputFinalizationError,
} from '../structured-output-finalization-error.js';

export interface CompanionFollowUpContext {
  readonly followUpRound: number;
}

export type CompanionFollowUpResult = (
  | {
      readonly kind: 'normal_follow_up';
      readonly response: AgentResponse;
    }
  | {
      readonly kind: 'live_intervention';
      readonly response: AgentResponse;
    }) & { readonly recovery?: Phase1RecoveryState };

export async function runCompanionFixLoop<TOptions extends object>(input: {
  readonly initialResponse: AgentResponse;
  readonly phase1Options: TOptions;
  readonly onResponseReplaced?: (response: AgentResponse) => void;
  readonly completeReview: (
    context: CompanionFollowUpContext & { readonly implementerResponse: string },
  ) => Promise<{ readonly findings: readonly CompanionFinding[] }>;
  readonly executeFollowUp: (attempt: {
    readonly sequence: number;
    readonly phase: 1;
    readonly findingCount: number;
    readonly sessionId: string | undefined;
    readonly options: TOptions & { sessionId: string | undefined };
    readonly instruction: string;
  }) => Promise<CompanionFollowUpResult>;
  readonly abortSignal?: AbortSignal;
}): Promise<{
  readonly phaseResponse: AgentResponse;
  readonly latestSessionId: string | undefined;
  readonly followUpRounds: number;
  readonly followUpFailureReason?: string;
  readonly recovery?: Phase1RecoveryState;
}> {
  let latestResponse = input.initialResponse;
  let latestSessionId = input.initialResponse.sessionId;
  let latestImplementerResponse = input.initialResponse.content;
  let followUpRounds = 0;
  let recovery: Phase1RecoveryState | undefined;

  for (;;) {
    throwIfAborted(input.abortSignal);
    const review = await input.completeReview({
      implementerResponse: latestImplementerResponse,
      followUpRound: followUpRounds,
    });
    throwIfAborted(input.abortSignal);
    if (review.findings.length === 0) {
      return { phaseResponse: latestResponse, latestSessionId, followUpRounds, ...(recovery === undefined ? {} : { recovery }) };
    }

    let fixedResult: CompanionFollowUpResult;
    try {
      fixedResult = await input.executeFollowUp({
        sequence: followUpRounds + 2,
        phase: 1,
        findingCount: review.findings.length,
        sessionId: latestSessionId,
        options: { ...input.phase1Options, sessionId: latestSessionId },
        instruction: buildCompanionFollowUpInstruction(review.findings),
      });
    } catch (error) {
      if (error instanceof Phase1ResumeRecoveryError) {
        input.onResponseReplaced?.(latestResponse);
        throw error;
      }
      followUpRounds += 1;
      throwIfAborted(input.abortSignal);
      if (isLiveInterventionStructuredOutputFinalizationError(error)) {
        input.onResponseReplaced?.(latestResponse);
        throw error;
      }
      return {
        phaseResponse: latestResponse,
        latestSessionId,
        followUpRounds,
        followUpFailureReason: safeExternalErrorMessage(error),
        ...(recovery === undefined ? {} : { recovery }),
      };
    }
    throwIfAborted(input.abortSignal);
    followUpRounds += 1;
    const fixed = fixedResult.response;
    if (fixedResult.recovery !== undefined) recovery = fixedResult.recovery;
    if (fixedResult.recovery?.sessionDiscarded === true) latestSessionId = undefined;
    if (fixedResult.recovery?.resumeRecoveryFailed === true) {
      input.onResponseReplaced?.(latestResponse);
      return {
        phaseResponse: fixed,
        latestSessionId: fixed.sessionId,
        followUpRounds,
        followUpFailureReason: safeExternalErrorMessage(fixed.error ?? fixed.content),
        recovery,
      };
    }
    if (fixedResult.kind === 'live_intervention' && fixed.status !== 'done') {
      input.onResponseReplaced?.(latestResponse);
      return {
        phaseResponse: fixed,
        ...(recovery === undefined ? {} : { recovery }),
        latestSessionId: fixed.sessionId ?? latestSessionId,
        followUpRounds,
        followUpFailureReason: safeExternalErrorMessage(fixed.error ?? fixed.content),
      };
    }
    if (fixed.status !== 'done') {
      return {
        phaseResponse: latestResponse,
        ...(recovery === undefined ? {} : { recovery }),
        latestSessionId,
        followUpRounds,
        followUpFailureReason: safeExternalErrorMessage(fixed.error ?? fixed.content),
      };
    }
    input.onResponseReplaced?.(latestResponse);
    latestSessionId = fixed.sessionId ?? latestSessionId;
    latestResponse = fixed.sessionId === undefined && latestSessionId !== undefined
      ? { ...fixed, sessionId: latestSessionId }
      : fixed;
    latestImplementerResponse = fixed.content;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError(signal.reason);
}
