import { describe, expect, it, vi } from 'vitest';
import type { AgentResponse, WorkflowStep } from '../core/models/types.js';
import type { OptionsBuilder } from '../core/workflow/engine/OptionsBuilder.js';
import { runTeamLeaderPart } from '../core/workflow/engine/team-leader-part-runner.js';
import { createTeamLeaderPartCancellation } from '../core/workflow/engine/team-leader-part-cancellation.js';
import { Phase1ExecutionLog } from '../core/workflow/phase1-execution-log.js';
import type { ParallelLogger } from '../core/workflow/engine/parallel-logger.js';
import type { StreamCallback } from '../shared/types/provider.js';
import type { CompanionStepRuntime } from '../core/workflow/companion/step-runtime.js';
import { buildPartScopedSessionKey } from '../core/workflow/engine/team-leader-part-runner.js';

vi.mock('../agents/runner.js', () => ({ runAgent: vi.fn() }));
import { runAgent } from '../agents/runner.js';

const step = {
  name: 'review', persona: 'reviewer', personaDisplayName: 'Reviewer', instruction: 'Review',
  teamLeader: { partPersona: 'reviewer', partEdit: false, partPermissionMode: 'readonly' },
} as WorkflowStep;
const part = { id: 'part-1', title: 'Inspect', instruction: 'Inspect source' };
const providerInfo = { provider: 'mock' as const, model: undefined };
const optionsBuilder = {
  buildProgressNotesRequest: () => undefined,
  buildAgentOptions: () => ({ cwd: process.cwd(), provider: 'mock', permissionMode: 'readonly' }),
  buildProviderStream: (_step: WorkflowStep, _provider: unknown, _model: unknown, onStream: StreamCallback) => onStream,
} as unknown as OptionsBuilder;

const completed: AgentResponse = {
  persona: 'reviewer', status: 'done', content: 'This result must not be published', timestamp: new Date(),
};

function loggerDouble(): ParallelLogger {
  return { createStreamHandler: vi.fn(() => vi.fn()), flushSubStep: vi.fn() } as unknown as ParallelLogger;
}

describe('team leader part execution log', () => {
  it('saves the fresh part session returned by companion recovery', async () => {
    vi.mocked(runAgent).mockResolvedValueOnce({ ...completed, sessionId: 'refused' });
    const updateSession = vi.fn();
    const runtime = {
      beginReviewAttempt: vi.fn(),
      composeOptions: (options: object) => options,
      [Symbol.dispose]: vi.fn(),
    } as unknown as CompanionStepRuntime;
    let expectedKey: string | undefined;
    const result = await runTeamLeaderPart(
      optionsBuilder, step, undefined, part, 0, 1000, updateSession, loggerDouble(),
      { enabled: false, workflowName: 'test', iteration: 1 },
      () => ({ phase1Instruction: 'Inspect', instructionWithoutLiveIntervention: 'Inspect', reviewScope: { kind: 'not_a_git_repository' } }),
      undefined, undefined,
      {
        forceNewSession: false, providerInfo,
        createCompanionRuntime: async () => runtime,
        completeCompanionReview: async (input) => {
          expectedKey = buildPartScopedSessionKey(input.partStep, providerInfo);
          return { ...completed, content: 'fresh result', sessionId: 'fresh' };
        },
      },
    );
    expect(expectedKey).toContain('review.part-1');
    expect(updateSession).toHaveBeenCalledExactlyOnceWith(expectedKey, 'fresh');
    expect(result.response).toMatchObject({ status: 'done', content: 'fresh result', sessionId: 'fresh' });
  });

  it.each(['response_race', 'throw'] as const)('records cancellation without a completed result (%s)', async (mode) => {
    const controller = new AbortController();
    const cancellation = createTeamLeaderPartCancellation(part.id);
    const log = new Phase1ExecutionLog();
    const logger = loggerDouble();
    vi.mocked(runAgent).mockImplementationOnce(async (_persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: 'reviewer', userInstruction: instruction });
      options.onDispatch?.(options.permissionMode);
      options.onStream?.({ type: 'tool_result', data: { id: 'read', content: 'partial evidence', isError: false } });
      controller.abort(cancellation);
      if (mode === 'throw') throw cancellation;
      return completed;
    });

    await expect(runTeamLeaderPart(
      optionsBuilder, step, undefined, part, 0, 1000, () => undefined, logger,
      { enabled: false, workflowName: 'test', iteration: 1 },
      () => ({ phase1Instruction: 'Inspect source', instructionWithoutLiveIntervention: 'Inspect source', reviewScope: { kind: 'not_a_git_repository' } }), undefined, undefined,
      { forceNewSession: false, deadlineSignal: controller.signal, providerInfo, phase1ExecutionLog: log },
    )).rejects.toBe(cancellation);
    expect(logger.flushSubStep).toHaveBeenCalledWith(part.id);

    const entries = log.toReportInput().trim().split('\n').map((line) => JSON.parse(line)) as Array<{ kind: string; status?: string; content?: string }>;
    expect(entries.filter((entry) => entry.kind === 'attempt_result').map((entry) => entry.status))
      .toEqual(['cancelled']);
    expect(log.toReportInput()).toContain('partial evidence');
    expect(log.toReportInput()).not.toContain(completed.content);
  });

  it('returns a failed part with its provider and releases the part deadline when the instruction cannot be built', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(runAgent).mockClear();
      const failure = new Error('git rev-parse failed');
      const logger = loggerDouble();

      const result = await runTeamLeaderPart(
        optionsBuilder, step, undefined, part, 0, 1000, () => undefined, logger,
        { enabled: false, workflowName: 'test', iteration: 1 },
        () => { throw failure; }, undefined, undefined,
        { forceNewSession: false, providerInfo },
      );

      expect(result).toMatchObject({ part, providerInfo, response: { status: 'error', error: failure.message } });
      expect(runAgent).not.toHaveBeenCalled();
      expect(logger.flushSubStep).toHaveBeenCalledWith(part.id);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('releases only its part display after a successful response', async () => {
    const logger = loggerDouble();
    vi.mocked(runAgent).mockResolvedValueOnce(completed);
    const result = await runTeamLeaderPart(
      optionsBuilder, step, undefined, part, 0, 1000, () => undefined, logger,
      { enabled: false, workflowName: 'test', iteration: 1 },
      () => ({ phase1Instruction: 'Inspect source', instructionWithoutLiveIntervention: 'Inspect source', reviewScope: { kind: 'not_a_git_repository' } }), undefined, undefined,
      { forceNewSession: false, providerInfo },
    );
    expect(result.response.status).toBe('done');
    expect(logger.flushSubStep).toHaveBeenCalledExactlyOnceWith(part.id);
  });
});
