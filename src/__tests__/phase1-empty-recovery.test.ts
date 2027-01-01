import { describe, expect, it, vi } from 'vitest';
import type { AgentResponse } from '../core/models/types.js';
import {
  PHASE1_EMPTY_OUTPUT_ERROR,
  executeObservedPhase1Attempt,
  runPhase1WithEmptyRecovery,
  runSingleFreshPhase1Retry,
} from '../core/workflow/engine/phase1-empty-recovery.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';
import { SessionDiscardedBeforeDispatch } from '../shared/types/session-dispatch.js';
import { Phase1ResumeRecoveryError } from '../core/workflow/phase1-recovery-result.js';
import { makeStep } from './test-helpers.js';
import { DebugLogger } from '../shared/utils/debug.js';

function response(overrides: Partial<AgentResponse>): AgentResponse {
  return {
    persona: 'reviewer',
    status: 'done',
    content: 'complete',
    timestamp: new Date('2026-07-29T00:00:00.000Z'),
    ...overrides,
  };
}

type ExecuteUnobservedAttempt = NonNullable<Parameters<typeof runPhase1WithEmptyRecovery>[0]['execute']>;

describe('Phase 1 empty response recovery', () => {
  it.each([
    response({ sessionId: undefined }),
    response({ content: '', sessionId: undefined }),
    response({ status: 'error', content: '', error: 'parse failed',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR }),
    response({ status: 'error', failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED }),
    response({ status: 'error', failureCategory: AGENT_FAILURE_CATEGORIES.CREDENTIAL_BINDING_CHANGED }),
  ])('preserves a non-refusal response in resume-only mode (%j)', async (initial) => {
    const execute = vi.fn().mockResolvedValue(initial);
    const discardSession = vi.fn();
    const result = await runPhase1WithEmptyRecovery({ instruction: 'Live', initialSessionId: 'old',
      resumeRefusalOnly: true, execute, discardSession });
    expect(execute).toHaveBeenCalledOnce();
    expect(discardSession).not.toHaveBeenCalled();
    expect(result.response).toEqual({ ...initial, sessionId: 'old' });
    expect(result.recovery).toBeUndefined();
  });

  it.each([
    { requestId: 'old', responseId: 'provider-session', expectedId: 'provider-session' },
    { requestId: undefined, responseId: 'provider-session', expectedId: 'provider-session' },
    { requestId: undefined, responseId: undefined, expectedId: undefined },
  ])('prefers the response session without inventing an ID (%j)', async ({ requestId, responseId, expectedId }) => {
    const initial = response({ sessionId: responseId });
    const execute = vi.fn().mockResolvedValue(initial);
    const discardSession = vi.fn();
    const result = await runPhase1WithEmptyRecovery({ instruction: 'Live', initialSessionId: requestId,
      resumeRefusalOnly: true, execute, discardSession });
    expect(result.response).toEqual({ ...initial, sessionId: expectedId });
    expect(execute).toHaveBeenCalledOnce();
    expect(discardSession).not.toHaveBeenCalled();
  });

  it.each(['done', 'error', 'empty', 'throw'] as const)('recovers only once in resume-only mode (fresh=%s)', async (outcome) => {
    const cause = new Error('fresh failure');
    const execute = vi.fn<ExecuteUnobservedAttempt>()
      .mockResolvedValueOnce(response({ status: 'error', content: '', error: 'resume refused',
        failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED }));
    if (outcome === 'throw') execute.mockRejectedValueOnce(cause);
    else execute.mockResolvedValueOnce(response({ status: outcome === 'error' ? 'error' : 'done',
      content: outcome === 'empty' ? '' : 'fresh', error: outcome === 'error' ? 'fresh failure' : undefined }));
    const discardSession = vi.fn();
    const result = runPhase1WithEmptyRecovery({ instruction: 'Live', initialSessionId: 'old',
      resumeRefusalOnly: true, execute, discardSession });
    if (outcome === 'throw') {
      await expect(result).rejects.toBeInstanceOf(Phase1ResumeRecoveryError);
      await expect(result).rejects.toMatchObject({ cause: { message: cause.message } });
    } else {
      const recovered = await result;
      expect(recovered.response.status).toBe(outcome === 'done' ? 'done' : 'error');
      expect(recovered.response.sessionId).toBeUndefined();
      expect(recovered.recovery).toEqual({ sessionDiscarded: true, resumeRecoveryFailed: outcome !== 'done' });
      if (outcome === 'done') {
        expect(recovered.freshRetryFailure).toBeUndefined();
      } else {
        expect(recovered.freshRetryFailure).toEqual(recovered.response);
      }
    }
    expect(discardSession).toHaveBeenCalledWith('old');
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls.map(([attempt]) => attempt.sessionId)).toEqual(['old', undefined]);
    expect(execute.mock.calls[1]![0].reason).toBe('resume_refusal_fresh');
  });

  it.each(['accept', 'reject'] as const)('records the validated refusal retry result when validation says %s', async (outcome) => {
    const refused = response({
      status: 'error', content: '', error: 'resume refused', sessionId: 'reported-session',
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
    });
    const fresh = response({ structuredOutput: { accepted: outcome === 'accept' }, sessionId: 'old' });
    const execute = vi.fn()
      .mockResolvedValueOnce(refused)
      .mockResolvedValueOnce(fresh);
    const validationError = 'fixture schema mismatch';
    const validateResumeRefusalRetry = vi.fn(
      (candidate: AgentResponse) => outcome === 'accept'
        ? { response: candidate }
        : { error: validationError },
    );
    const recordAttemptResult = vi.fn();
    const discardSession = vi.fn();

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'Review', initialSessionId: 'old', execute,
      discardSession, validateResumeRefusalRetry, recordAttemptResult,
    });

    expect(discardSession).toHaveBeenCalledExactlyOnceWith('old');
    expect(execute).toHaveBeenCalledTimes(2);
    expect(validateResumeRefusalRetry).toHaveBeenCalledOnce();
    expect(result.response).not.toHaveProperty('sessionId');
    expect(result.response.status).toBe(outcome === 'accept' ? 'done' : 'error');
    expect(result.recovery?.resumeRecoveryFailed).toBe(outcome === 'reject');
    expect(recordAttemptResult.mock.calls).toEqual([[refused], [result.response]]);
    if (outcome === 'reject') {
      expect(result.response).toMatchObject({ content: '', error: validationError });
      expect(result.response).not.toHaveProperty('structuredOutput');
    }
  });

  it.each(['limit', 'response', 'throw', 'empty'] as const)('omits session IDs from the %s refusal logs', async (failureAt) => {
    const diagnostic = 'No conversation found with session ID: fixture-session';
    const failure = new Error(diagnostic);
    const execute = vi.fn<ExecuteUnobservedAttempt>();
    if (failureAt === 'limit') {
      execute.mockResolvedValueOnce(response({ content: '' })).mockResolvedValueOnce(response({ content: '' }));
    }
    execute.mockResolvedValueOnce(response({ status: 'error', content: '', error: diagnostic,
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED }));
    if (failureAt === 'throw') execute.mockRejectedValueOnce(failure);
    if (failureAt === 'response') execute.mockResolvedValueOnce(response({ status: 'error', error: diagnostic,
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR }));
    if (failureAt === 'empty') execute.mockResolvedValueOnce(response({ content: '', sessionId: 'fresh' }));
    const logger = vi.spyOn(DebugLogger.getInstance(), 'writeLog').mockImplementation(() => {});
    try {
      const result = runPhase1WithEmptyRecovery({ instruction: 'Review', initialSessionId: 'old', execute, discardSession: vi.fn() });
      if (failureAt === 'throw') {
        await expect(result).rejects.toBeInstanceOf(Phase1ResumeRecoveryError);
        await expect(result).rejects.toMatchObject({ cause: { message: diagnostic } });
      } else {
        const recovered = await result;
        expect(recovered.response.status).toBe('error');
        expect(recovered.recovery?.resumeRecoveryFailed).toBe(true);
        if (failureAt !== 'empty') expect(recovered.response.error).toBe(diagnostic);
      }
      const warnings = logger.mock.calls.filter(([level, component]) => level === 'WARN' && component === 'phase1-recovery');
      expect(warnings).toHaveLength(1);
      const data = warnings[0]![3];
      expect(data).toMatchObject({ step: 'reviewer', attempt: failureAt === 'limit' ? 3 : 2,
        failureReason: failureAt === 'empty' ? PHASE1_EMPTY_OUTPUT_ERROR
          : failureAt === 'response' ? AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR
          : AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED });
      expect(JSON.stringify(data)).not.toContain('fixture-session');
      const events = logger.mock.calls.filter(([level, component]) => (
        (level === 'INFO' || level === 'WARN') && component === 'phase1-recovery'
      ));
      expect(events).toHaveLength(failureAt === 'limit' ? 1 : 2);
      for (const [, , , eventData] of events) expect(JSON.stringify(eventData)).not.toContain('fixture-session');
      if (failureAt !== 'limit') {
        expect(events[0]![3]).toMatchObject({ step: 'reviewer', attempt: 2, reason: 'resume_refusal_fresh',
          failureReason: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED });
      }
      expect(execute).toHaveBeenCalledTimes(failureAt === 'limit' ? 3 : 2);
    } finally { logger.mockRestore(); }
  });

  it.each([
    { kind: 'resume', detail: 'No conversation found with session ID: fixture-session' },
    { kind: 'parse', detail: 'First parse failure with session ID: fixture-session' },
    { kind: 'parse', detail: 'Second parse failure with session ID: fixture-session' },
    { kind: 'unclassified', detail: 'Provider failure with session ID: fixture-session' },
    { kind: 'empty', detail: undefined },
    { kind: 'nonempty', detail: undefined },
  ] as const)('separates the $kind retry log reason from prompt details ($detail)', async ({ kind, detail }) => {
    const failureCategory = kind === 'resume' ? AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED
      : kind === 'parse' ? AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR : undefined;
    const empty = kind === 'empty';
    const normal = kind === 'nonempty';
    const initial = response({ status: empty || normal ? 'done' : 'error', content: normal ? 'complete' : '',
      error: detail, failureCategory });
    const execute = vi.fn<ExecuteUnobservedAttempt>()
      .mockImplementationOnce(async (_attempt, observe) => {
        observe({ type: 'tool_use', data: { id: 'write', tool: 'Write', input: {} } });
        return initial;
      })
      .mockResolvedValueOnce(response({ content: 'fresh result', sessionId: 'fresh' }));
    const discardSession = vi.fn();
    const logger = vi.spyOn(DebugLogger.getInstance(), 'writeLog').mockImplementation(() => {});
    try {
      const result = await runPhase1WithEmptyRecovery({ instruction: 'Review',
        initialSessionId: empty || normal ? undefined : 'old', execute, discardSession });
      const events = logger.mock.calls.filter(([level, component]) => (
        (level === 'INFO' || level === 'WARN') && component === 'phase1-recovery'
      ));
      expect(execute).toHaveBeenCalledTimes(normal ? 1 : 2);
      expect(result.response.status).toBe('done');
      if (normal) {
        expect(events).toHaveLength(0);
        expect(discardSession).not.toHaveBeenCalled();
        expect(result.response.content).toBe(initial.content);
      } else {
        const reason = kind === 'resume' ? 'resume_refusal_fresh' : empty ? 'empty_fresh' : 'provider_error_fresh';
        expect(events).toHaveLength(1);
        expect(events[0]![0]).toBe('INFO');
        expect(events[0]![3]).toMatchObject({ step: 'reviewer', attempt: 2, reason,
          failureReason: empty ? PHASE1_EMPTY_OUTPUT_ERROR : failureCategory ?? 'error' });
        expect(JSON.stringify(events[0]![3])).not.toContain('fixture-session');
        expect(execute.mock.calls[1]![0]).toMatchObject({ reason, sessionId: undefined,
          recoveryContext: { failureReason: detail === undefined ? PHASE1_EMPTY_OUTPUT_ERROR
            : detail.replace('fixture-session', '[REDACTED]'),
            tools: [{ tool: 'Write', toolUse: 1, toolOutput: 0, toolResult: 0 }] } });
        expect(result.response.content).toBe('fresh result');
        expect(result.response.sessionId).toBe('fresh');
      }
    } finally { logger.mockRestore(); }
  });

  it('records a resolved thrown attempt as one failed completion and one failed usage', async () => {
    const onPhaseComplete = vi.fn();
    const recordFailure = vi.fn();
    await expect(executeObservedPhase1Attempt({
      finalizeResponse: (response) => ({ response }),
      enabled: false,
      runId: undefined,
      workflowName: 'review',
      eventStep: makeStep({ name: 'reviewer' }),
      spanStep: makeStep({ name: 'reviewer' }),
      iteration: 1,
      attempt: {
        sequence: 2,
        reason: 'initial',
        instruction: 'review',
        sessionId: 'session',
      },
      workflowStack: undefined,
      sanitizeText: undefined,
      providerInfo: { provider: 'mock', model: undefined },
      execute: async (_instruction, _sessionId, onPromptResolved) => {
        onPromptResolved({ systemPrompt: 'system', userInstruction: 'review' });
        throw new Error('provider failed');
      },
      onPhaseStart: vi.fn(),
      onPhaseComplete,
      recordFailure,
    })).rejects.toThrow('provider failed');

    expect(onPhaseComplete).toHaveBeenCalledOnce();
    expect(onPhaseComplete).toHaveBeenCalledWith(
      expect.anything(),
      1,
      'execute',
      '',
      'error',
      'provider failed',
      expect.stringContaining(':1:2'),
      1,
    );
    expect(recordFailure).toHaveBeenCalledOnce();
  });

  it('records a resolved thrown attempt even when no usage recorder is configured', async () => {
    const onPhaseComplete = vi.fn();
    await expect(executeObservedPhase1Attempt({
      finalizeResponse: (response) => ({ response }),
      enabled: false,
      runId: undefined,
      workflowName: 'review',
      eventStep: makeStep({ name: 'reviewer' }),
      spanStep: makeStep({ name: 'reviewer' }),
      iteration: 1,
      attempt: { sequence: 2, reason: 'initial', instruction: 'review', sessionId: undefined },
      workflowStack: undefined,
      sanitizeText: undefined,
      providerInfo: { provider: 'mock', model: undefined },
      execute: async (_instruction, _sessionId, onPromptResolved) => {
        onPromptResolved({ systemPrompt: 'system', userInstruction: 'review' });
        throw new Error('provider failed');
      },
      onPhaseStart: undefined,
      onPhaseComplete,
    })).rejects.toThrow('provider failed');

    expect(onPhaseComplete).toHaveBeenCalledOnce();
  });

  it('records a failure without completing a phase when prompt resolution throws', async () => {
    const onPhaseComplete = vi.fn();
    const recordFailure = vi.fn();

    await expect(executeObservedPhase1Attempt({
      finalizeResponse: (response) => ({ response }),
      enabled: false,
      runId: undefined,
      workflowName: 'review',
      eventStep: makeStep({ name: 'reviewer' }),
      spanStep: makeStep({ name: 'reviewer' }),
      iteration: 1,
      attempt: { sequence: 2, reason: 'initial', instruction: 'review', sessionId: undefined },
      workflowStack: undefined,
      sanitizeText: undefined,
      providerInfo: { provider: 'mock', model: undefined },
      execute: async () => {
        throw new Error('prompt resolution failed');
      },
      onPhaseStart: undefined,
      onPhaseComplete,
      recordFailure,
    })).rejects.toThrow('prompt resolution failed');

    expect(onPhaseComplete).not.toHaveBeenCalled();
    expect(recordFailure).toHaveBeenCalledOnce();
  });

  it.each(['before prompt', 'failed start', 'after start'] as const)(
    'only cancels an observed phase after a successful start (%s)',
    async (discardAt) => {
      const discarded = new SessionDiscardedBeforeDispatch('old');
      const onPhaseStart = vi.fn(() => {
        if (discardAt === 'failed start') throw discarded;
      });
      const onPhaseCancelled = vi.fn();
      const onPhaseComplete = vi.fn();
      const recordFailure = vi.fn();
      const step = makeStep({ name: 'reviewer' });

      await expect(executeObservedPhase1Attempt({
        finalizeResponse: (response) => ({ response }),
        enabled: false,
        runId: undefined,
        workflowName: 'review',
        eventStep: step,
        spanStep: step,
        iteration: 1,
        attempt: { sequence: 2, reason: 'initial', instruction: 'review', sessionId: 'old' },
        workflowStack: undefined,
        sanitizeText: undefined,
        providerInfo: { provider: 'mock', model: undefined },
        execute: async (_instruction, _sessionId, onPromptResolved) => {
          if (discardAt !== 'before prompt') {
            onPromptResolved({ systemPrompt: 'system', userInstruction: 'review' });
          }
          throw discarded;
        },
        onPhaseStart,
        onPhaseCancelled,
        onPhaseComplete,
        recordFailure,
      })).rejects.toBe(discarded);

      if (discardAt === 'after start') {
        expect(onPhaseCancelled).toHaveBeenCalledExactlyOnceWith(
          step, 1, 'execute', '', 'cancelled', undefined, 'reviewer:1:1:2', 1,
        );
      } else {
        expect(onPhaseCancelled).not.toHaveBeenCalled();
      }
      expect(onPhaseComplete).not.toHaveBeenCalled();
      expect(recordFailure).not.toHaveBeenCalled();
    },
  );

  it('publication retryは指定sequenceでfresh Phase 1を一度だけ実行する', async () => {
    const discardSession = vi.fn();
    const complete = vi.fn();
    const execute = vi.fn(async (attempt) => ({
      response: response({
        content: 'fresh review',
        sessionId: 'fresh-session',
      }),
      promptResolved: true,
      attempt,
    }));

    const result = await runSingleFreshPhase1Retry({
      stepName: 'architecture-review',
      sequence: 4,
      instruction: 'Review the implementation.',
      discardSession,
      execute,
      complete,
    });

    expect(discardSession).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith({
      sequence: 4,
      reason: 'publication_retry_fresh',
      instruction: 'Review the implementation.',
      sessionId: undefined,
    });
    expect(complete).toHaveBeenCalledWith(
      result,
      expect.objectContaining({
        sequence: 4,
        reason: 'publication_retry_fresh',
      }),
    );
    expect(result.sessionId).toBe('fresh-session');
  });

  it('publication retryのfresh Phase 1が空なら再試行せず明示errorにする', async () => {
    const complete = vi.fn();
    const execute = vi.fn(async () => ({
      response: response({
        content: '   ',
        sessionId: 'discarded-session',
      }),
      promptResolved: true,
    }));

    const result = await runSingleFreshPhase1Retry({
      stepName: 'architecture-review',
      sequence: 4,
      instruction: 'Review the implementation.',
      discardSession: vi.fn(),
      execute,
      complete,
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      status: 'error',
      content: '',
      error: PHASE1_EMPTY_OUTPUT_ERROR,
    });
    expect(result.sessionId).toBeUndefined();
    expect(complete).toHaveBeenCalledWith(
      result,
      expect.objectContaining({ reason: 'publication_retry_fresh' }),
    );
  });

  it.each([
    ['structured output', response({ content: '', structuredOutput: { result: 'ok' } })],
    ['blocked response', response({ status: 'blocked', content: '' })],
    ['rate limited response', response({ status: 'rate_limited', content: '', errorKind: 'rate_limit' })],
    ['external abort response', response({
      status: 'error',
      content: '',
      error: 'external abort: orchestrator timeout',
      failureCategory: AGENT_FAILURE_CATEGORIES.EXTERNAL_ABORT,
    })],
  ])('does not retry a %s', async (_label, terminalResponse) => {
    const execute = vi.fn().mockResolvedValue(terminalResponse);

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'original instruction',
      initialSessionId: 'session-1',
      execute,
      discardSession: vi.fn(),
      recordSupersededAttempt: vi.fn(),
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(result.response.status).toBe(terminalResponse.status);
    expect(result.response.structuredOutput).toEqual(terminalResponse.structuredOutput);
  });

  it.each([AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED, AGENT_FAILURE_CATEGORIES.CREDENTIAL_BINDING_CHANGED])('does not discard the session or start a fresh Phase 1 after %s', async (failureCategory) => {
    const continuationRefusal = response({
      status: 'error',
      content: 'DeepSeek Harness cannot continue this session after runtime replacement or teardown; start a new TAKT session or run.',
      error: 'DeepSeek Harness cannot continue this session after runtime replacement or teardown; start a new TAKT session or run.',
    });
    Object.assign(continuationRefusal, { failureCategory });
    const execute = vi.fn().mockResolvedValue(continuationRefusal);
    const discardSession = vi.fn();

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'original instruction',
      initialSessionId: 'persisted-session',
      execute,
      discardSession,
      recordSupersededAttempt: vi.fn(),
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'initial',
      sessionId: 'persisted-session',
    }), expect.any(Function));
    expect(discardSession).not.toHaveBeenCalled();
    expect(result.response).toMatchObject({
      status: 'error',
      error: 'DeepSeek Harness cannot continue this session after runtime replacement or teardown; start a new TAKT session or run.',
      failureCategory,
    });
    expect(result.finalAttempt.reason).toBe('initial');
  });

  it.each(['initial', 'empty_continuation'] as const)(
    'discards the refused session before one fresh retry after the %s attempt',
    async (refusedAttempt) => {
      let savedSession: string | undefined = 'persisted-session';
      const refusal = response({
        status: 'error',
        content: 'This session cannot be continued.',
        error: 'This session cannot be continued.',
        failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
      });
      const execute = vi.fn<ExecuteUnobservedAttempt>();
      if (refusedAttempt === 'empty_continuation') {
        execute.mockResolvedValueOnce(response({ content: '', sessionId: savedSession }));
      }
      execute.mockResolvedValueOnce(refusal).mockImplementationOnce(async (attempt) => {
        expect(savedSession).toBeUndefined();
        expect(attempt.sessionId).toBeUndefined();
        return response({ sessionId: undefined, content: 'recovered review' });
      });
      const discardSession = vi.fn((sessionId: string | undefined) => {
        expect(sessionId).toBe('persisted-session');
        savedSession = undefined;
      });

      const result = await runPhase1WithEmptyRecovery({
        instruction: 'Review the current implementation.',
        initialSessionId: savedSession,
        execute,
        discardSession,
      });

      expect(execute.mock.calls.map(([attempt]) => attempt.sessionId)).toEqual(
        refusedAttempt === 'initial'
          ? ['persisted-session', undefined]
          : ['persisted-session', 'persisted-session', undefined],
      );
      expect(discardSession).toHaveBeenCalledOnce();
      expect(result.response).toMatchObject({ status: 'done', content: 'recovered review' });
      expect(result.response.sessionId).toBeUndefined();
    },
  );

  it.each(['initial', 'empty_continuation'] as const)(
    'ends with an error when the fresh retry after refusal in %s fails',
    async (refusedAttempt) => {
      for (const retryResponse of [
        response({ status: 'error', content: '', error: 'fresh provider failure' }),
        response({ content: '', sessionId: 'fresh-but-empty' }),
        response({ status: 'error', content: '', error: 'still refused',
          failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED }),
      ]) {
        const execute = vi.fn<ExecuteUnobservedAttempt>();
        if (refusedAttempt === 'empty_continuation') {
          execute.mockResolvedValueOnce(response({ content: '', sessionId: 'persisted-session' }));
        }
        execute.mockResolvedValueOnce(response({
          status: 'error', content: '', error: 'resume refused',
          failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
        })).mockResolvedValueOnce(retryResponse);

        const result = await runPhase1WithEmptyRecovery({
          instruction: 'Review', initialSessionId: 'persisted-session', execute, discardSession: vi.fn(),
        });

        expect(execute).toHaveBeenCalledTimes(refusedAttempt === 'initial' ? 2 : 3);
        expect(execute.mock.calls.at(-1)?.[0].sessionId).toBeUndefined();
        expect(result.response.status).toBe('error');
      }
    },
  );

  it.each([false, true])('stops when the third sent attempt refuses continuation (unsent attempt: %s)', async (unsent) => {
    let initialDiscarded = false;
    const discardSession = vi.fn();
    const send = vi.fn()
      .mockResolvedValueOnce(response({ content: '', sessionId: 'persisted-session' }))
      .mockResolvedValueOnce(response({ content: '', sessionId: 'persisted-session' }))
      .mockResolvedValueOnce(response({
        status: 'error', content: '', error: 'resume refused', sessionId: 'response-session',
        failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
      }));
    const execute = vi.fn<ExecuteUnobservedAttempt>(async (attempt) => {
      if (unsent && attempt.sessionId === 'old') {
        initialDiscarded = true;
        attempt.validateSessionForDispatch?.(attempt.sessionId);
      }
      return send(attempt.sessionId);
    });
    const logger = vi.spyOn(DebugLogger.getInstance(), 'writeLog').mockImplementation(() => {});
    try {
      const result = await runPhase1WithEmptyRecovery({
        instruction: 'Review',
        initialSessionId: 'old',
        resolveSessionId: (id) => initialDiscarded && id === 'old' ? undefined : id,
        execute,
        discardSession,
      });

      expect(send.mock.calls).toEqual([[unsent ? undefined : 'old'], ['persisted-session'], ['persisted-session']]);
      const sequences = execute.mock.calls.map(([attempt]) => attempt.sequence);
      expect(sequences).toEqual(unsent ? [1, 2, 3, 4] : [1, 2, 3]);
      expect(discardSession.mock.calls).toEqual(unsent ? [['old'], ['persisted-session']] : [['persisted-session']]);
      expect(result.response).toMatchObject({
        status: 'error',
        error: 'resume refused',
        failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
      });
      expect(result.response).not.toHaveProperty('sessionId');
      expect(result.finalAttempt.sequence).toBe(sequences.at(-1));
      expect(result.recovery).toEqual({ sessionDiscarded: true, resumeRecoveryFailed: true });
      expect(logger.mock.calls).toContainEqual([
        'WARN', 'phase1-recovery', 'Phase 1 resume recovery exhausted the execution limit',
        expect.objectContaining({ attempt: 3 }),
      ]);
    } finally {
      logger.mockRestore();
    }
  });

  it('returns a nonempty successful response without retrying or discarding its session', async () => {
    const done = response({ content: 'Review complete', sessionId: 'persisted-session' });
    const execute = vi.fn().mockResolvedValue(done);
    const discardSession = vi.fn();

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'Review', initialSessionId: 'persisted-session', execute, discardSession,
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(discardSession).not.toHaveBeenCalled();
    expect(result.response).toEqual(done);
  });

  it('propagates terminal refusal on the third fresh execution without starting a fourth', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce(response({ content: '' }))
      .mockResolvedValueOnce(response({ status: 'error', error: 'parse failed' }))
      .mockResolvedValueOnce(response({
        status: 'error', error: 'resume refused',
        failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
      }));
    const result = await runPhase1WithEmptyRecovery({
      instruction: 'Review', initialSessionId: undefined, execute, discardSession: vi.fn(),
    });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(result.response).toMatchObject({ status: 'error', error: 'resume refused' });
    expect(result.recovery).toEqual({ sessionDiscarded: false, resumeRecoveryFailed: true });
    expect(result.freshRetryFailure).toEqual(result.response);
  });

  it('propagates a thrown fresh retry as a terminal resume recovery failure', async () => {
    const failure = new Error('fresh provider threw');
    const execute = vi.fn()
      .mockResolvedValueOnce(response({
        status: 'error', error: 'resume refused',
        failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
      }))
      .mockRejectedValueOnce(failure);
    const discardSession = vi.fn();
    const result = runPhase1WithEmptyRecovery({
      instruction: 'Review', initialSessionId: 'refused', execute, discardSession,
    });
    await expect(result).rejects.toBeInstanceOf(Phase1ResumeRecoveryError);
    await expect(result).rejects.toHaveProperty('cause', failure);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(discardSession).toHaveBeenCalledExactlyOnceWith('refused');
  });

  it.each([undefined, '', '   '])('retains a failure category when the provider error text is %j', async (error) => {
    const execute = vi.fn()
      .mockResolvedValueOnce(response({
        status: 'error', error,
        failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR,
      }))
      .mockResolvedValueOnce(response({}));
    const result = await runPhase1WithEmptyRecovery({
      instruction: 'Review', initialSessionId: undefined, execute, discardSession: vi.fn(),
    });
    expect(result.finalAttempt.recoveryContext?.failureReason)
      .toBe(AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('keeps late stream observations bound to their original attempt', async () => {
    let firstObserver: Parameters<ExecuteUnobservedAttempt>[1] | undefined;
    const result = await runPhase1WithEmptyRecovery({
      instruction: 'Review', initialSessionId: undefined, discardSession: vi.fn(),
      execute: async (attempt, observe) => {
        if (attempt.sequence === 1) {
          firstObserver = observe;
          return response({ content: '' });
        }
        if (attempt.sequence === 2) {
          firstObserver!({ type: 'tool_use', data: { id: 'same', tool: 'LatePreviousTool', input: {} } });
          observe({ type: 'tool_use', data: { id: 'same', tool: 'CurrentTool', input: {} } });
          return response({ status: 'error', error: 'parse failed' });
        }
        return response({});
      },
    });
    expect(result.finalAttempt.recoveryContext?.tools).toEqual([
      { tool: 'CurrentTool', toolUse: 1, toolOutput: 0, toolResult: 0 },
    ]);
  });

  it.each(['initial', 'empty_continuation'] as const)(
    'preserves the session and returns a verification failure from the %s attempt',
    async (reason) => {
      const sessionId = 'persisted-session';
      const verificationFailure = response({
        status: 'error',
        content: 'Kiro session lookup failed.',
        error: 'Kiro session lookup failed.',
        failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED,
        sessionId,
      });
      const execute = vi.fn().mockResolvedValue(verificationFailure);
      if (reason === 'empty_continuation') {
        execute.mockResolvedValueOnce(response({ content: '', sessionId }));
      }
      const discardSession = vi.fn();

      const result = await runPhase1WithEmptyRecovery({
        instruction: 'original instruction',
        initialSessionId: sessionId,
        execute,
        discardSession,
      });

      expect(execute.mock.calls.map(([attempt]) => [attempt.reason, attempt.sessionId])).toEqual(
        reason === 'initial' ? [['initial', sessionId]] : [['initial', sessionId], [reason, sessionId]],
      );
      expect(discardSession).not.toHaveBeenCalled();
      expect(result.response).toEqual(verificationFailure);
      expect(result.finalAttempt.reason).toBe(reason);
    },
  );

  it('retries a provider stream parse error once in a fresh session', async () => {
    const discardSession = vi.fn();
    const execute = vi.fn()
      .mockResolvedValueOnce(response({
        status: 'error',
        content: '',
        error: 'provider stream parse error: Failed to parse item: invalid stdout line',
        failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR,
      }))
      .mockResolvedValueOnce(response({ content: 'recovered fresh', sessionId: 'session-fresh' }));

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'original instruction',
      initialSessionId: 'session-1',
      execute,
      discardSession,
      recordSupersededAttempt: vi.fn(),
    });

    expect(execute.mock.calls.map(([attempt]) => [
      attempt.reason,
      attempt.instruction,
      attempt.sessionId,
    ])).toEqual([
      ['initial', 'original instruction', 'session-1'],
      ['provider_error_fresh', 'original instruction', undefined],
    ]);
    expect(discardSession).toHaveBeenCalledWith('session-1');
    expect(result.response.content).toBe('recovered fresh');
  });

  it('discards the requested session when the empty continuation fails to parse', async () => {
    const continuedSession = 'empty-response-session';
    const discardSession = vi.fn();
    const execute = vi.fn()
      .mockResolvedValueOnce(response({ content: '', sessionId: continuedSession }))
      .mockResolvedValueOnce(response({
        status: 'error',
        content: '',
        failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR,
        sessionId: 'different-reported-session',
      }))
      .mockResolvedValueOnce(response({ content: 'recovered fresh', sessionId: 'fresh-session' }));

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'original instruction', initialSessionId: undefined, execute, discardSession,
    });

    expect(execute.mock.calls.map(([attempt]) => [attempt.reason, attempt.sessionId])).toEqual([
      ['initial', undefined],
      ['empty_continuation', continuedSession],
      ['provider_error_fresh', undefined],
    ]);
    expect(discardSession).toHaveBeenCalledExactlyOnceWith(continuedSession);
    expect(result.response).toMatchObject({ status: 'done', sessionId: 'fresh-session' });
  });

  it('returns the parse error when the fresh retry also fails with a parse error', async () => {
    const parseError = response({
      status: 'error',
      content: '',
      error: 'provider stream parse error: Failed to parse item: invalid stdout line',
      failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR,
    });
    const execute = vi.fn()
      .mockResolvedValueOnce(parseError)
      .mockResolvedValueOnce(parseError);

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'original instruction',
      initialSessionId: 'session-1',
      execute,
      discardSession: vi.fn(),
      recordSupersededAttempt: vi.fn(),
    });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.response.status).toBe('error');
    expect(result.response.failureCategory).toBe(AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR);
  });

  it('does not turn a provider error into an empty-output retry', async () => {
    const execute = vi.fn().mockResolvedValue(response({
      status: 'error',
      content: '',
      error: 'provider failed',
    }));

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'original instruction',
      initialSessionId: 'session-1',
      execute,
      discardSession: vi.fn(),
      recordSupersededAttempt: vi.fn(),
    });

    expect(execute.mock.calls.map(([attempt]) => [
      attempt.reason,
      attempt.sessionId,
    ])).toEqual([
      ['initial', 'session-1'],
      ['provider_error_fresh', undefined],
    ]);
    expect(result.response).toMatchObject({
      status: 'error',
      error: 'provider failed',
    });
  });

  it('stops empty recovery when the continuation returns structured output', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce(response({ content: '', sessionId: 'session-1' }))
      .mockResolvedValueOnce(response({
        content: '',
        sessionId: 'session-1',
        structuredOutput: { result: 'ok' },
      }));

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'original instruction',
      initialSessionId: 'session-1',
      execute,
      discardSession: vi.fn(),
      recordSupersededAttempt: vi.fn(),
    });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.response.structuredOutput).toEqual({ result: 'ok' });
  });

  it('continues in the same session instead of restarting fresh when continuation hits a provider error', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce(response({ content: '', sessionId: 'session-1' }))
      .mockResolvedValueOnce(response({
        status: 'error',
        content: 'provider failed',
        error: 'provider failed',
        sessionId: 'session-1',
      }))
      .mockResolvedValueOnce(response({ content: 'complete after continuation', sessionId: 'session-1' }));

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'original instruction',
      initialSessionId: 'session-1',
      execute,
      discardSession: vi.fn(),
      recordSupersededAttempt: vi.fn(),
    });

    expect(execute.mock.calls.map(([attempt]) => [
      attempt.reason,
      attempt.instruction,
      attempt.sessionId,
    ])).toEqual([
      ['initial', 'original instruction', 'session-1'],
      ['empty_continuation', expect.stringMatching(/\S/), 'session-1'],
      ['empty_continuation', expect.stringMatching(/\S/), 'session-1'],
    ]);
    expect(result.response.content).toBe('complete after continuation');
  });

  it('bounds repeated empty continuations without restarting the original instruction fresh', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce(response({ content: '', sessionId: 'session-1' }))
      .mockResolvedValueOnce(response({ content: '', sessionId: 'session-1' }))
      .mockResolvedValueOnce(response({ content: '', sessionId: 'session-1' }));

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'original instruction',
      initialSessionId: 'session-1',
      execute,
      discardSession: vi.fn(),
      recordSupersededAttempt: vi.fn(),
    });

    expect(execute.mock.calls.map(([attempt]) => [attempt.reason, attempt.sessionId])).toEqual([
      ['initial', 'session-1'],
      ['empty_continuation', 'session-1'],
      ['empty_continuation', 'session-1'],
    ]);
    expect(result.response).toMatchObject({ status: 'error', error: PHASE1_EMPTY_OUTPUT_ERROR });
  });

  it('skips fake continuation when an empty response has no effective session', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce(response({ content: '', sessionId: undefined }))
      .mockResolvedValueOnce(response({ content: 'complete fresh', sessionId: 'session-fresh' }));

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'original instruction',
      initialSessionId: undefined,
      execute,
      discardSession: vi.fn(),
      recordSupersededAttempt: vi.fn(),
    });

    expect(execute.mock.calls.map(([attempt]) => [
      attempt.reason,
      attempt.instruction,
      attempt.sessionId,
    ])).toEqual([
      ['initial', 'original instruction', undefined],
      ['empty_fresh', 'original instruction', undefined],
    ]);
    expect(result.response.content).toBe('complete fresh');
  });

  it('retries a provider error fresh after an empty fresh recovery', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce(response({ content: '', sessionId: undefined }))
      .mockResolvedValueOnce(response({
        status: 'error',
        content: '',
        error: 'provider stream parse error: Failed to parse item: invalid stdout line',
        failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR,
      }))
      .mockResolvedValueOnce(response({ content: 'complete after provider error', sessionId: 'session-fresh' }));

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'original instruction',
      initialSessionId: undefined,
      execute,
      discardSession: vi.fn(),
      recordSupersededAttempt: vi.fn(),
    });

    expect(execute.mock.calls.map(([attempt]) => [
      attempt.reason,
      attempt.instruction,
      attempt.sessionId,
    ])).toEqual([
      ['initial', 'original instruction', undefined],
      ['empty_fresh', 'original instruction', undefined],
      ['provider_error_fresh', 'original instruction', undefined],
    ]);
    expect(result.response.content).toBe('complete after provider error');
  });

  it('does not start a second fresh retry when provider recovery returns empty without a session', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce(response({
        status: 'error',
        content: 'provider failed',
        error: 'provider failed',
        sessionId: 'session-1',
      }))
      .mockResolvedValueOnce(response({ content: '', sessionId: undefined }));

    const result = await runPhase1WithEmptyRecovery({
      instruction: 'original instruction',
      initialSessionId: 'session-1',
      execute,
      discardSession: vi.fn(),
      recordSupersededAttempt: vi.fn(),
    });

    expect(execute.mock.calls.map(([attempt]) => attempt.reason)).toEqual([
      'initial',
      'provider_error_fresh',
    ]);
    expect(result.response).toMatchObject({
      status: 'error',
      error: 'Phase 1 returned empty output',
    });
  });
});
