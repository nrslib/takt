import { describe, expect, it, vi } from 'vitest';
import { Phase1ResumeRecoveryError } from '../core/workflow/phase1-recovery-result.js';
import type { AgentResponse } from '../core/models/types.js';
import {
  buildCompletionRetryJudgePrompt,
  runCompletionRetryEpisode,
  type CompletionRetryAttemptInput,
} from '../core/workflow/completion-retry.js';
import { StructuredOutputFinalizationError } from '../core/workflow/structured-output-finalization-error.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';

function response(content: string, sessionId = 'review-session'): AgentResponse {
  return {
    persona: 'reviewer',
    status: 'done',
    content,
    sessionId,
    timestamp: new Date(0),
  };
}

describe('completion retry episode', () => {
  it('does not retain an old success when a fresh resume recovery throws', async () => {
    const failure = new Phase1ResumeRecoveryError(new Error('fresh provider threw'));
    const executeRetry = vi.fn().mockRejectedValue(failure);
    await expect(runCompletionRetryEpisode({
      config: { minRetry: 1, maxRetry: 2, retryInstruction: 'retry' },
      originalInstruction: 'review', initialResponse: response('old'), initialSessionId: 'refused',
      executeRetry,
      judge: vi.fn().mockResolvedValue({ complete: true, reason: 'complete', missingObligations: [] }),
      isAbort: () => false,
    })).rejects.toEqual(expect.objectContaining({ constructor: Phase1ResumeRecoveryError, cause: failure.cause }));
    expect(executeRetry).toHaveBeenCalledOnce();
  });

  it.each(['done', 'error'] as const)('retains fresh recovery %s without restoring the refused session', async (status) => {
    const fresh: AgentResponse = { ...response('fresh'), sessionId: undefined, status };
    const result = await runCompletionRetryEpisode({
      config: { minRetry: 1, maxRetry: 1, retryInstruction: 'retry' },
      originalInstruction: 'review', initialResponse: response('old'), initialSessionId: 'refused',
      executeRetry: vi.fn().mockResolvedValue({
        response: fresh, recovery: { sessionDiscarded: true, resumeRecoveryFailed: status === 'error' },
      }),
      judge: vi.fn().mockResolvedValue({ complete: true, reason: 'complete', missingObligations: [] }),
      isAbort: () => false,
    });
    expect({ status: result.response.status, content: result.response.content, sessionId: result.response.sessionId })
      .toEqual({ status, content: fresh.content, sessionId: fresh.sessionId });
    expect(result.reviewerSessionId).toBeUndefined();
  });

  it.each(['failed', 'replaced'] as const)('keeps the discard reason attached to the selected success (%s)', async (outcome) => {
    const adopted = { ...response('Companion review'), sessionId: undefined };
    const subsequent: AgentResponse = {
      ...response('Later reviewer response'),
      sessionId: undefined,
      status: outcome === 'failed' ? 'error' : 'done',
    };
    const result = await runCompletionRetryEpisode({
      config: { minRetry: 0, maxRetry: 2, retryInstruction: 'retry' },
      originalInstruction: 'review',
      initialResponse: response('initial'),
      initialSessionId: 'review-session',
      executeRetry: vi.fn()
        .mockResolvedValueOnce({ response: adopted, responseSessionDiscarded: true })
        .mockResolvedValueOnce({ response: subsequent }),
      judge: vi.fn().mockResolvedValue({ complete: false, reason: 'gap remains',
        missingObligations: [{ path: 'consumer.ts', reason: 'not inspected' }] }),
      isAbort: () => false,
    });

    expect(result.response).toEqual(outcome === 'failed' ? adopted : subsequent);
    expect(result.responseSessionDiscarded).toBe(outcome === 'failed' ? true : undefined);
    expect(result.diagnostic?.kind).toBe(outcome === 'failed' ? 'reviewer_retry_failed' : 'max_retry_reached');
  });

  it('uses the actual review requirements to limit the coverage check', () => {
    const reviewerInstruction = 'Review only regressions related to the accepted repair. Do not explore unrelated problems.';
    const prompt = buildCompletionRetryJudgePrompt({
      language: 'en',
      task: 'review the change',
      reviewerInstruction,
      reviewScope: { changedPaths: ['src/changed.ts'] },
      evidence: {
        status: 'collected',
        files: [],
        references: [],
        priorGapPaths: [],
        omissions: [],
      },
      reviewResponse: 'No regression found.',
    });

    expect(prompt.instruction).toContain(reviewerInstruction);
  });

  it('keeps the reviewer session and original scope for retries', async () => {
    const executeRetry = vi.fn(async ({ sessionId }: CompletionRetryAttemptInput) => (
      { response: response('retry', sessionId) }
    ));
    const judge = vi.fn()
      .mockResolvedValueOnce({
        complete: false,
        reason: 'missing consumer',
        missingObligations: [{
          path: 'consumer.ts',
          reason: 'not inspected',
        }],
      })
      .mockResolvedValueOnce({ complete: true, reason: 'closed', missingObligations: [] });

    const result = await runCompletionRetryEpisode({
      config: {
        minRetry: 0,
        maxRetry: 4,
        retryInstruction: 'close only the supplied gaps',
      },
      originalInstruction: 'review',
      initialResponse: response('initial'),
      initialSessionId: 'review-session',
      executeRetry,
      judge,
      isAbort: () => false,
    });

    expect(result.attempts).toBe(2);
    expect(executeRetry).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'review-session',
      instruction: expect.stringContaining('close only the supplied gaps'),
    }));
    expect(executeRetry.mock.calls[0]?.[0].instruction).toContain('consumer.ts');
    expect(judge).toHaveBeenCalledTimes(2);
    expect(result.diagnostic).toBeUndefined();
  });

  it('stops immediately when the judge confirms completeness', async () => {
    const initial = response('complete review');
    const executeRetry = vi.fn();
    const result = await runCompletionRetryEpisode({
      config: { minRetry: 0, maxRetry: 4, retryInstruction: 'retry' },
      originalInstruction: 'review',
      initialResponse: initial,
      initialSessionId: initial.sessionId,
      executeRetry,
      judge: vi.fn().mockResolvedValue({
        complete: true,
        reason: 'complete',
        missingObligations: [],
      }),
      isAbort: () => false,
    });

    expect(result).toMatchObject({
      attempts: 1,
      response: initial,
    });
    expect(result.diagnostic).toBeUndefined();
    expect(executeRetry).not.toHaveBeenCalled();
  });

  it('returns a Phase 2 diagnostic without modifying the latest reviewer response', async () => {
    const latest = response('authoritative reviewer report');
    const executeRetry = vi.fn();
    const result = await runCompletionRetryEpisode({
      config: {
        minRetry: 0,
        maxRetry: 0,
        retryInstruction: 'retry',
      },
      originalInstruction: 'review',
      initialResponse: latest,
      initialSessionId: latest.sessionId,
      executeRetry,
      judge: vi.fn().mockRejectedValue(new Error('judge unavailable')),
      isAbort: () => false,
    });

    expect(result.response).toBe(latest);
    expect(result.diagnostic?.kind).toBe('judge_unavailable');
    expect(result.reviewerSessionId).toBe(latest.sessionId);
    expect(executeRetry).not.toHaveBeenCalled();
  });

  it('stops immediately with judge_unavailable even before the configured minimum retry', async () => {
    const initial = response('initial');
    const executeRetry = vi.fn();
    const result = await runCompletionRetryEpisode({
      config: { minRetry: 2, maxRetry: 4, retryInstruction: 'retry' },
      originalInstruction: 'review',
      initialResponse: initial,
      initialSessionId: initial.sessionId,
      executeRetry,
      judge: vi.fn().mockRejectedValue(new Error('judge unavailable')),
      isAbort: () => false,
    });

    expect(executeRetry).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      attempts: 1,
      response: initial,
      reviewerSessionId: initial.sessionId,
      diagnostic: {
        kind: 'judge_unavailable',
        retriesUsed: 0,
      },
    });
  });

  it('executes the configured minimum retry even when the initial review is complete', async () => {
    const executeRetry = vi.fn(async () => ({ response: response('mandatory retry', 'retry-session') }));
    const judge = vi.fn().mockResolvedValue({
      complete: true,
      reason: 'complete',
      missingObligations: [],
    });

    const result = await runCompletionRetryEpisode({
      config: { minRetry: 1, maxRetry: 2, retryInstruction: 'retry' },
      originalInstruction: 'review',
      initialResponse: response('initial'),
      initialSessionId: 'review-session',
      executeRetry,
      judge,
      isAbort: () => false,
    });

    expect(executeRetry).toHaveBeenCalledOnce();
    expect(judge).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ attempts: 2, response: { content: 'mandatory retry' } });
    expect(result.diagnostic).toBeUndefined();
  });

  it('reports max_retry_reached when the mandatory final retry remains incomplete', async () => {
    const judge = vi.fn()
      .mockResolvedValueOnce({ complete: true, reason: 'initially complete', missingObligations: [] })
      .mockResolvedValueOnce({
        complete: false,
        reason: 'final retry introduced a gap',
        missingObligations: [{
          path: 'consumer.ts',
          reason: 'regression remains',
        }],
      });

    const result = await runCompletionRetryEpisode({
      config: { minRetry: 1, maxRetry: 1, retryInstruction: 'retry' },
      originalInstruction: 'review',
      initialResponse: response('initial'),
      initialSessionId: 'review-session',
      executeRetry: vi.fn(async () => ({ response: response('mandatory retry', 'retry-session') })),
      judge,
      isAbort: () => false,
    });

    expect(result.attempts).toBe(2);
    expect(result.diagnostic?.kind).toBe('max_retry_reached');
    expect(result.diagnostic?.retriesUsed).toBe(1);
    expect(result.diagnostic?.missingObligations).toEqual([{
      path: 'consumer.ts',
      reason: 'regression remains',
    }]);
  });

  it('reports the incomplete decision when the explicit retry ceiling is zero', async () => {
    const missingObligation = {
      path: 'consumer.ts',
      reason: 'unvisited',
    };
    const executeRetry = vi.fn();
    const judge = vi.fn().mockResolvedValue({
      complete: false,
      reason: 'gap remains',
      missingObligations: [missingObligation],
    });
    const initialResponse = response('initial');

    const result = await runCompletionRetryEpisode({
      config: { minRetry: 0, maxRetry: 0, retryInstruction: 'retry' },
      originalInstruction: 'review',
      initialResponse,
      initialSessionId: initialResponse.sessionId,
      executeRetry,
      judge,
      isAbort: () => false,
    });

    expect(judge).toHaveBeenCalledOnce();
    expect(executeRetry).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      attempts: 1,
      response: initialResponse,
      reviewerSessionId: initialResponse.sessionId,
      diagnostic: {
        kind: 'max_retry_reached',
        retriesUsed: 0,
        missingObligations: [missingObligation],
      },
    });
  });

  it('stops at the internal ceiling when every completeness decision remains incomplete', async () => {
    const missingObligation = {
      path: 'consumer.ts',
      reason: 'unvisited',
    };
    const executeRetry = vi.fn(async ({ attemptIndex }: { attemptIndex: number }) => (
      { response: response(`retry-${attemptIndex}`, `retry-session-${attemptIndex}`) }
    ));
    const judge = vi.fn().mockResolvedValue({
      complete: false,
      reason: 'gap remains',
      missingObligations: [missingObligation],
    });

    const result = await runCompletionRetryEpisode({
      config: { minRetry: 0, maxRetry: 4, retryInstruction: 'retry' },
      originalInstruction: 'review',
      initialResponse: response('initial'),
      initialSessionId: 'review-session',
      executeRetry,
      judge,
      isAbort: () => false,
    });

    expect(executeRetry).toHaveBeenCalledTimes(4);
    expect(judge).toHaveBeenCalledTimes(5);
    expect(result).toMatchObject({
      attempts: 5,
      diagnostic: {
        kind: 'max_retry_reached',
        retriesUsed: 4,
        missingObligations: [missingObligation],
      },
    });
  });

  it('honors an explicit retry ceiling above the internal ceiling', async () => {
    const missingObligation = {
      path: 'consumer.ts',
      reason: 'unvisited',
    };
    const executeRetry = vi.fn(async ({ attemptIndex }: { attemptIndex: number }) => (
      { response: response(`retry-${attemptIndex}`, `retry-session-${attemptIndex}`) }
    ));
    const judge = vi.fn().mockResolvedValue({
      complete: false,
      reason: 'gap remains',
      missingObligations: [missingObligation],
    });

    const result = await runCompletionRetryEpisode({
      config: { minRetry: 0, maxRetry: 8, retryInstruction: 'retry' },
      originalInstruction: 'review',
      initialResponse: response('initial'),
      initialSessionId: 'review-session',
      executeRetry,
      judge,
      isAbort: () => false,
    });

    expect(executeRetry).toHaveBeenCalledTimes(8);
    expect(judge).toHaveBeenCalledTimes(9);
    expect(result).toMatchObject({
      attempts: 9,
      diagnostic: {
        kind: 'max_retry_reached',
        retriesUsed: 8,
        missingObligations: [missingObligation],
      },
    });
  });

  it.each([
    ['non-done', async () => ({ response: { ...response('failed'), status: 'error' as const, error: 'retry failed' } })],
    ['throw', async () => { throw new Error('retry threw'); }],
  ])('keeps the latest valid response when a reviewer retry %s', async (_name, executeRetry) => {
    const latest = response('authoritative reviewer report', 'stable-session');
    const result = await runCompletionRetryEpisode({
      config: { minRetry: 0, maxRetry: 1, retryInstruction: 'retry' },
      originalInstruction: 'review',
      initialResponse: latest,
      initialSessionId: latest.sessionId,
      executeRetry,
      judge: vi.fn().mockResolvedValue({
        complete: false,
        reason: 'gap',
        missingObligations: [{
          path: 'consumer.ts',
          reason: 'unvisited',
        }],
      }),
      isAbort: () => false,
    });

    expect(result.response).toBe(latest);
    expect(result.reviewerSessionId).toBe('stable-session');
    expect(result.diagnostic?.kind).toBe('reviewer_retry_failed');
  });

  it('returns a Kiro session verification failure instead of publishing the previous review', async () => {
    const reviewerSessionId = 'stable-session';
    const failure: AgentResponse = {
      ...response('Kiro session lookup failed.', reviewerSessionId),
      status: 'error',
      error: 'Kiro session lookup failed.',
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED,
    };
    const executeRetry = vi.fn().mockResolvedValue({ response: failure });
    const judge = vi.fn().mockResolvedValue({ complete: false, reason: 'gap', missingObligations: [] });

    const result = await runCompletionRetryEpisode({
      config: { minRetry: 0, maxRetry: 2, retryInstruction: 'retry' },
      originalInstruction: 'review',
      initialResponse: response('initial', reviewerSessionId),
      initialSessionId: reviewerSessionId,
      executeRetry,
      judge,
      isAbort: () => false,
    });

    expect(executeRetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: reviewerSessionId }));
    expect(judge).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ response: failure, reviewerSessionId });
  });

  it('propagates structured output finalization errors from a reviewer retry', async () => {
    const finalizationError = new StructuredOutputFinalizationError(
      'structured output is missing',
      'live_intervention',
    );

    await expect(runCompletionRetryEpisode({
      config: { minRetry: 0, maxRetry: 1, retryInstruction: 'retry' },
      originalInstruction: 'review',
      initialResponse: response('initial'),
      initialSessionId: 'review-session',
      executeRetry: vi.fn().mockRejectedValue(finalizationError),
      judge: vi.fn().mockResolvedValue({
        complete: false,
        reason: 'gap',
        missingObligations: [{ path: 'consumer.ts', reason: 'unvisited' }],
      }),
      isAbort: () => false,
    })).rejects.toBe(finalizationError);
  });

  it('keeps the latest valid response and reports a normal retry structured output error', async () => {
    const latest = response('authoritative reviewer report', 'stable-session');
    const finalizationError = new StructuredOutputFinalizationError(
      'structured output is missing',
      'normal',
    );

    const result = await runCompletionRetryEpisode({
      config: { minRetry: 0, maxRetry: 1, retryInstruction: 'retry' },
      originalInstruction: 'review',
      initialResponse: latest,
      initialSessionId: latest.sessionId,
      executeRetry: vi.fn().mockRejectedValue(finalizationError),
      judge: vi.fn().mockResolvedValue({
        complete: false,
        reason: 'gap',
        missingObligations: [{ path: 'consumer.ts', reason: 'unvisited' }],
      }),
      isAbort: () => false,
    });

    expect(result.response).toBe(latest);
    expect(result.reviewerSessionId).toBe('stable-session');
    expect(result.diagnostic).toMatchObject({
      kind: 'reviewer_retry_failed',
      reason: 'structured output is missing',
    });
  });
});
