import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { infoSpy } = vi.hoisted(() => ({
  infoSpy: vi.fn(),
}));

type CapturedProviderInfo = {
  provider?: string;
  model?: string;
  providerSource?: string;
  modelSource?: string;
};

const { capturedProviderInfo, capturedOutcomes } = vi.hoisted(() => ({
  capturedProviderInfo: [] as CapturedProviderInfo[],
  capturedOutcomes: [] as unknown[],
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: vi.fn(() => ({
    debug: vi.fn(),
    info: infoSpy,
    error: vi.fn(),
    trace: vi.fn(),
    enter: vi.fn(),
    exit: vi.fn(),
  })),
}));

vi.mock('../core/workflow/observability/workflowSpans.js', () => ({
  runWithPhaseSpan: vi.fn(async (
    params: { providerInfo?: CapturedProviderInfo },
    execute: () => Promise<AgentResponse>,
    getOutcome: (response: AgentResponse) => unknown,
  ) => {
    capturedProviderInfo.push(params.providerInfo ?? {});
    const response = await execute();
    capturedOutcomes.push(getOutcome(response));
    return response;
  }),
}));

import {
  generateReportPhase,
  ReportPhaseGenerationError,
  runReportPhase,
  type ReportPhaseRunnerContext,
} from '../core/workflow/phase-runner.js';
import type { NormalAgentWorkflowStep, WorkflowStep } from '../core/models/types.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';
import type { StreamEvent } from '../shared/types/provider.js';
import { runWithPiSessionDispatch, wrapPiDispatchFetch } from '../infra/pi/session-dispatch.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

import { runAgent } from '../agents/runner.js';
import type { AgentResponse } from '../core/models/types.js';

const RATE_LIMIT_MESSAGE = 'Rate limit exceeded. Please try again later.';

function createStep(fileName: string): NormalAgentWorkflowStep {
  return {
    name: 'implement',
    persona: 'coder',
    personaDisplayName: 'Coder',
    instruction: 'Implement task',
    passPreviousResponse: false,
    outputContracts: [{ name: fileName, format: 'markdown' }],
  };
}

function createContext(
  reportDir: string,
  lastResponse?: string,
  initialSessionId?: string,
  providers: {
    primaryProvider?: 'claude' | 'codex' | 'opencode' | 'kiro' | 'mock' | 'pi' | 'deepseek-harness';
    fallbackProvider?: 'claude' | 'codex' | 'opencode' | 'mock';
    fallbackModel?: string;
  } = {},
): ReportPhaseRunnerContext {
  const currentLastResponse = arguments.length >= 2 ? lastResponse : 'Phase 1 result';
  let currentSessionId = arguments.length >= 3 ? initialSessionId : 'session-resume-1';
  const primaryProvider = providers.primaryProvider ?? 'opencode';
  const fallbackProvider = providers.fallbackProvider ?? 'claude';
  const failureDir = join(reportDir, '..', 'failures');

  const context: ReportPhaseRunnerContext = {
    workflowName: 'test-workflow',
    cwd: reportDir,
    reportDir,
    language: 'en',
    lastResponse: currentLastResponse,
    resolveSessionKey: (step) => step.persona ?? step.name,
    getSessionId: (_persona: string) => currentSessionId,
    // 本番の OptionsBuilder.buildResumeOptions / buildNewSessionReportOptions と同じく
    // report phase では outputSchema を渡さない。
    buildResumeOptions: (_step, sessionId, overrides) => ({
      cwd: reportDir,
      executionPhase: 2,
      resolvedProvider: primaryProvider,
      failureDir,
      sessionId,
      allowedTools: ['Read', 'Glob', 'Grep'],
      permissionMode: 'readonly',
      maxTurns: overrides.maxTurns,
    }),
    buildNewSessionReportOptions: (_step, overrides) => ({
      cwd: reportDir,
      executionPhase: 2,
      permissionMode: 'readonly',
      resolvedProvider: primaryProvider,
      failureDir,
      allowedTools: ['Read', 'Glob', 'Grep'],
      maxTurns: overrides.maxTurns,
    }),
    buildFallbackReportOptions: (_step, failedPrimaryOptions, overrides) => {
      if (
        failedPrimaryOptions.resolvedProvider !== 'opencode'
        || fallbackProvider === failedPrimaryOptions.resolvedProvider
      ) {
        return undefined;
      }

      return {
        cwd: reportDir,
        failureDir,
        permissionMode: 'readonly',
        resolvedProvider: fallbackProvider,
        resolvedModel: providers.fallbackModel,
        resolvedProviderOptions: fallbackProvider === 'codex'
          ? { codex: { reasoningEffort: 'high' } }
          : undefined,
        sessionId: undefined,
        allowedTools: ['Read', 'Glob', 'Grep'],
        maxTurns: overrides.maxTurns,
      };
    },
    updatePersonaSession: (_persona, sessionId) => {
      if (sessionId === undefined) {
        currentSessionId = undefined;
      } else {
        currentSessionId = sessionId;
      }
    },
    resolveReportFallbackProviderModel: () => ({
      provider: fallbackProvider,
      model: providers.fallbackModel,
    }),
    resolveStepProviderModel: (_step) => ({
      provider: primaryProvider,
      model: undefined,
    }),
    failureDir,
  };
  return context;
}

function queueRunAgentResponses(responses: AgentResponse[]): void {
  const runAgentMock = vi.mocked(runAgent);
  for (const response of responses) {
    runAgentMock.mockImplementationOnce(async (persona, task, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: task,
      });
      return response;
    });
  }
}

function queueRunAgentAttempts(
  attempts: Array<{ response: AgentResponse; streamEvents?: StreamEvent[] }>,
): void {
  const runAgentMock = vi.mocked(runAgent);
  for (const attempt of attempts) {
    runAgentMock.mockImplementationOnce(async (persona, task, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: task,
      });
      for (const event of attempt.streamEvents ?? []) {
        options?.onStream?.(event);
      }
      return attempt.response;
    });
  }
}

describe('runReportPhase retry with new session', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'takt-report-retry-'));
    vi.resetAllMocks();
    infoSpy.mockClear();
  });

  afterEach(() => {
    if (existsSync(tmpRoot)) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it.each(['old', 'valid'] as const)('persists a readonly report after the Pi transport selects its session (%s)', async (candidate) => {
    const reportDir = join(tmpRoot, 'reports');
    const ctx = createContext(reportDir, 'Authoritative Phase 1 response', candidate, { primaryProvider: 'pi' });
    const persist = vi.fn();
    ctx.onReportPersisted = persist;
    let discarded = false;
    ctx.isSessionDiscarded = (_key, id) => discarded && id === 'old';
    const send = vi.fn<typeof fetch>(async () => new Response('Pi report'));
    const sentSessions: Array<string | undefined> = [];
    vi.mocked(runAgent).mockImplementation(async (_persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
      const validate = options.validateSessionForDispatch;
      let content = '';
      await runWithPiSessionDispatch(validate === undefined ? undefined : {
        validate,
        markDispatched: () => options.onDispatch?.(options.permissionMode),
      }, options.sessionId, async () => {
        const fetch = wrapPiDispatchFetch(send);
        await Promise.resolve();
        discarded = true;
        const response = await fetch('https://fixture.invalid/messages', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: options.sessionId, permissionMode: options.permissionMode, tools: options.allowedTools, instruction,
          }),
        });
        sentSessions.push(options.sessionId);
        content = await response.text();
      });
      return { persona: 'coder', status: 'done', content, timestamp: new Date(), sessionId: options.sessionId };
    });

    await runReportPhase(createStep('report.md'), 1, ctx);

    expect(runAgent).toHaveBeenCalledTimes(candidate === 'old' ? 2 : 1);
    expect(send).toHaveBeenCalledOnce();
    expect(sentSessions).toEqual([candidate === 'old' ? undefined : 'valid']);
    const body = JSON.parse(String(send.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({ permissionMode: 'readonly', tools: ['Read', 'Glob', 'Grep'] });
    expect(body.instruction).toContain('Authoritative Phase 1 response');
    expect(readFileSync(join(reportDir, 'report.md'), 'utf8')).toBe('Pi report');
    expect(persist).toHaveBeenCalledExactlyOnceWith('report.md', 'Pi report');
  });

  it.each(['text', 'structured', 'missing'] as const)('rebuilds a discarded report request with %s Phase 1 input', async (input) => {
    const reportDir = join(tmpRoot, 'reports');
    const step = createStep('report.md');
    const ctx = createContext(reportDir, input === 'text' ? 'Authoritative response' : undefined, 'old', { primaryProvider: 'codex' });
    if (input === 'structured') ctx.lastStructuredOutput = { result: 'Authoritative response' };
    ctx.completionRetryDiagnostic = 'Completion diagnostic';
    ctx.onProviderAttempt = vi.fn();
    ctx.onReportPersisted = vi.fn();
    ctx.onPhaseStart = vi.fn();
    let discarded = false;
    ctx.isSessionDiscarded = (key, id) => discarded && key === 'coder' && id === 'old';
    vi.mocked(runAgent).mockImplementationOnce(async (_persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
      discarded = true;
      options.validateSessionForDispatch?.(options.sessionId);
      throw new Error('The old session reached the provider');
    });
    queueRunAgentResponses([{ persona: 'coder', status: 'done', content: 'Report body', timestamp: new Date() }]);

    if (input === 'missing') {
      await expect(runReportPhase(step, 1, ctx)).rejects.toThrow('Report phase requires a session to resume');
      expect(runAgent).toHaveBeenCalledOnce();
      expect(ctx.onProviderAttempt).not.toHaveBeenCalled();
      expect(ctx.onPhaseStart).not.toHaveBeenCalled();
      expect(existsSync(join(reportDir, 'report.md'))).toBe(false);
      return;
    }
    await runReportPhase(step, 1, ctx);
    const [, instruction, options] = vi.mocked(runAgent).mock.calls[1]!;
    expect(options).toMatchObject({ permissionMode: 'readonly', allowedTools: ['Read', 'Glob', 'Grep'], executionPhase: 2 });
    expect(options.sessionId).toBeUndefined();
    expect(instruction).toContain('Authoritative response');
    expect(instruction).toContain('Completion diagnostic');
    expect(readFileSync(join(reportDir, 'report.md'), 'utf8')).toBe('Report body');
    expect(ctx.getSessionId('coder')).toBeUndefined();
    expect(ctx.onProviderAttempt).toHaveBeenCalledOnce();
    expect(ctx.onPhaseStart).toHaveBeenCalledOnce();
    expect(ctx.onReportPersisted).toHaveBeenCalledOnce();
  });

  it.each(['standard', 'single-attempt'] as const)('applies %s to the fresh report that was sent', async (retryMode) => {
    const step = createStep('report.md');
    const ctx = createContext(join(tmpRoot, 'reports'), 'Phase 1 result', 'old');
    let discarded = false;
    ctx.isSessionDiscarded = (_key, id) => discarded && id === 'old';
    const fallback = vi.spyOn(ctx, 'buildFallbackReportOptions');
    vi.mocked(runAgent).mockImplementationOnce(async (_persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: '', userInstruction: instruction });
      discarded = true;
      options.validateSessionForDispatch?.(options.sessionId);
      throw new Error('The old session reached the provider');
    });
    queueRunAgentResponses([
      { persona: 'coder', status: 'error', content: '', error: 'report transport failed', timestamp: new Date() },
      { persona: 'coder', status: 'done', content: 'Fallback report', timestamp: new Date() },
    ]);
    const operation = generateReportPhase(step, 1, ctx, { retryMode });
    if (retryMode === 'single-attempt') {
      await expect(operation).rejects.toMatchObject({ failureReason: 'provider_error' });
      expect(fallback).not.toHaveBeenCalled();
      expect(runAgent).toHaveBeenCalledTimes(2);
    } else {
      await expect(operation).resolves.toMatchObject({ reports: [{ reportContent: 'Fallback report' }] });
      expect(fallback).toHaveBeenCalledOnce();
      expect(fallback.mock.calls[0]?.[1].sessionId).toBeUndefined();
      expect(runAgent).toHaveBeenCalledTimes(3);
    }
  });

  it.each([
    { language: 'en' as const, sessionId: 'phase1-session' },
    { language: 'ja' as const, sessionId: 'phase1-session' },
    { language: 'en' as const, sessionId: undefined },
    { language: 'ja' as const, sessionId: undefined },
  ])('passes the latest Phase 1 result to each report ($language, session=$sessionId)', async ({ language, sessionId }) => {
    const reportDir = join(tmpRoot, 'reports');
    const step: WorkflowStep = {
      ...createStep('implementation.md'),
      outputContracts: [{ name: 'implementation.md', format: 'markdown' }, { name: 'verification.md', format: 'markdown' }],
    };
    const latestResult = 'REQ-A completed: negative limits are rejected. Regression test passed. REQ-B remains unverified.';
    const ctx = createContext(reportDir, latestResult, sessionId);
    ctx.language = language;
    ctx.task = 'Reject negative limits and preserve ordering. Use report files in Report Directory as primary execution history. Do not rely on previous response or conversation summary.';
    ctx.injectedReports = [{
      reference: 'previous-implementation.md',
      scope: 'resume-snapshot-readonly',
      content: 'REQ-A incomplete: negative limits are still accepted. REQ-B complete.',
    }];
    queueRunAgentResponses(['implementation body', 'verification body'].map((content) => ({
      persona: 'coder',
      status: 'done' as const,
      content,
      timestamp: new Date('2026-09-08T00:00:00Z'),
      sessionId: 'report-session',
    })));

    await runReportPhase(step, 1, ctx);

    const calls = vi.mocked(runAgent).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[2]?.sessionId).toBe(sessionId);
    expect(calls[1]?.[2]?.sessionId).toBe('report-session');
    for (const [, instruction] of calls) {
      expect(instruction).toContain(latestResult);
      expect(instruction).toContain(ctx.task);
      const reports = instruction.split('\n').filter((line) => line.startsWith('{"reference":')).map((line) => JSON.parse(line));
      expect(reports).toEqual(ctx.injectedReports);
    }
    expect(readFileSync(join(reportDir, 'implementation.md'), 'utf-8')).toBe('implementation body');
    expect(readFileSync(join(reportDir, 'verification.md'), 'utf-8')).toBe('verification body');
  });

  it.each([0, 1, 2])('saves Markdown with internal code blocks after %i empty attempts', async (emptyAttempts) => {
    const reportDir = join(tmpRoot, 'reports');
    const body = '# Verification report\n\nThe checks passed.\n\n```typescript\nconst passed = true;\n```\n';
    queueRunAgentResponses([...Array.from({ length: emptyAttempts }, () => ({
      persona: 'coder', status: 'done' as const, content: ' ', timestamp: new Date(),
    })), {
      persona: 'coder', status: 'done', content: body,
      timestamp: new Date(), sessionId: 'report-session',
    }]);

    const ctx = createContext(reportDir, 'Phase 1 result', 'phase1-session');
    await runReportPhase(createStep('plain-report.md'), 1, ctx);

    expect(readFileSync(join(reportDir, 'plain-report.md'), 'utf8')).toBe(body.trim());
    expect(vi.mocked(runAgent).mock.calls[0]![2]).toMatchObject({
      resolvedProvider: 'opencode', allowedTools: ['Read', 'Glob', 'Grep'],
    });
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(emptyAttempts + 1);
    for (const [, instruction, options] of vi.mocked(runAgent).mock.calls) {
      expect(instruction).toMatch(/markdown/i);
      expect(options).toMatchObject({ allowedTools: ['Read', 'Glob', 'Grep'] });
    }
    expect(vi.mocked(runAgent).mock.calls.at(-1)![2]!.resolvedProvider).toBe(emptyAttempts === 2 ? 'claude' : 'opencode');
  });

  it('should retry with new session when first attempt returns empty content', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('02-coder.md');
    const ctx = createContext(reportDir, 'Implemented feature X');
    ctx.task = 'Preserve this original task marker in the report context';
    ctx.injectedReports = [{ reference: 'requirements.md', scope: 'parent-run-readonly', content: 'REQ-A\noriginal upstream body' }];
    ctx.onProviderAttempt = vi.fn();
    const failedUsage = { inputTokens: 3, outputTokens: 1, totalTokens: 4, usageMissing: false };
    const successfulUsage = { inputTokens: 5, outputTokens: 2, totalTokens: 7, usageMissing: false };
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'done',
        content: '   ',
        timestamp: new Date('2026-02-11T00:00:00Z'),
        sessionId: 'session-resume-2',
        providerUsage: failedUsage,
      },
      {
        persona: 'coder',
        status: 'done',
        content: '# Report\nRecovered output',
        timestamp: new Date('2026-02-11T00:00:01Z'),
        sessionId: 'session-fresh-1',
        providerUsage: successfulUsage,
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    const reportPath = join(reportDir, '02-coder.md');
    expect(readFileSync(reportPath, 'utf-8')).toContain('Recovered output');
    expect(runAgentMock).toHaveBeenCalledTimes(2);
    expect(runAgentMock.mock.calls[0]?.[1]).toContain(ctx.task);
    expect(runAgentMock.mock.calls[1]?.[1]).toContain(ctx.task);
    for (const call of runAgentMock.mock.calls) {
      expect(call[1]).toContain('Implemented feature X');
      const reports = call[1].split('\n').filter((line) => line.startsWith('{"reference":')).map((line) => JSON.parse(line));
      expect(reports).toEqual(ctx.injectedReports);
    }
    expect(ctx.onProviderAttempt).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ provider: 'opencode' }),
      false,
      failedUsage,
    );
    expect(ctx.onProviderAttempt).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ provider: 'opencode' }),
      true,
      successfulUsage,
    );

    const secondCallOptions = runAgentMock.mock.calls[1]?.[2] as { sessionId?: string };
    expect(secondCallOptions.sessionId).toBeUndefined();
  });

  it('should retry with a new session when the resumed report context is compacted', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-context-compaction.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    ctx.onProviderAttempt = vi.fn();
    queueRunAgentAttempts([
      {
        streamEvents: [{
          type: 'context_compacted',
          data: { sessionId: 'session-resume-2' },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nCompacted output must not be accepted',
          timestamp: new Date('2026-02-11T00:00:02Z'),
          sessionId: 'session-resume-2',
        },
      },
      {
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nRecovered after compaction',
          timestamp: new Date('2026-02-11T00:00:03Z'),
          sessionId: 'session-fresh-1',
        },
      },
    ]);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(readFileSync(join(reportDir, '03-context-compaction.md'), 'utf-8')).toBe(
      '# Report\nRecovered after compaction',
    );
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runAgent).mock.calls[0]?.[2]?.sessionId).toBe('session-resume-1');
    expect(vi.mocked(runAgent).mock.calls[1]?.[2]?.sessionId).toBeUndefined();
    expect(ctx.onProviderAttempt).toHaveBeenNthCalledWith(1, expect.anything(), false, undefined);
    expect(ctx.onProviderAttempt).toHaveBeenNthCalledWith(2, expect.anything(), true, undefined);
    expect(infoSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: 'context_compacted' }),
    );
  });

  it('should accept deterministically validated report output after compaction', async () => {
    const sessionId = 'session-report';
    const report = '# Report\nThe requested result.';
    const ctx = createContext(join(tmpRoot, 'reports'), 'Implemented feature X', sessionId);
    queueRunAgentAttempts([{
      streamEvents: [{ type: 'context_compacted', data: { sessionId } }],
      response: { persona: 'coder', status: 'done', content: report, timestamp: new Date(), sessionId },
    }]);

    const result = await generateReportPhase(createStep('compacted-report.md'), 1, ctx, {
      validateReportContent: (content) => ({ valid: content === report }),
    });

    expect(result).toMatchObject({ reports: [{ reportContent: report }] });
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
  });

  it('should accept a report when a compaction event belongs to another session', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-other-session-compaction.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    queueRunAgentAttempts([{
      streamEvents: [{
        type: 'context_compacted',
        data: { sessionId: 'another-session' },
      }],
      response: {
        persona: 'coder',
        status: 'done',
        content: '# Report\nUnaffected output',
        timestamp: new Date('2026-02-11T00:00:04Z'),
        sessionId: 'session-resume-2',
      },
    }]);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(readFileSync(join(reportDir, '03-other-session-compaction.md'), 'utf-8')).toBe(
      '# Report\nUnaffected output',
    );
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
  });

  it('should fall back when the new-session retry context is also compacted', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-retry-context-compaction.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    queueRunAgentAttempts([
      {
        streamEvents: [{ type: 'context_compacted', data: {} }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nFirst compacted output',
          timestamp: new Date('2026-02-11T00:00:05Z'),
          sessionId: 'session-resume-2',
        },
      },
      {
        streamEvents: [{
          type: 'context_compacted',
          data: { sessionId: 'session-fresh-1' },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nRetry compacted output',
          timestamp: new Date('2026-02-11T00:00:06Z'),
          sessionId: 'session-fresh-1',
        },
      },
      {
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nRecovered by fallback',
          timestamp: new Date('2026-02-11T00:00:07Z'),
          sessionId: 'session-fallback-1',
        },
      },
    ]);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(readFileSync(join(reportDir, '03-retry-context-compaction.md'), 'utf-8')).toBe(
      '# Report\nRecovered by fallback',
    );
    const calls = vi.mocked(runAgent).mock.calls;
    expect(calls).toHaveLength(3);
    expect(calls.map(([, , options]) => options.sessionId)).toEqual([
      'session-resume-1',
      undefined,
      undefined,
    ]);
    expect(calls[2]?.[2]?.resolvedProvider).toBe('claude');
  });

  it('should classify compaction as requiring fresh Phase 1 recovery in single-attempt mode', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-compaction-recovery.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    queueRunAgentAttempts([{
      streamEvents: [{
        type: 'context_compacted',
        data: { sessionId: 'session-resume-2' },
      }],
      response: {
        persona: 'coder',
        status: 'done',
        content: '# Report\nCompacted output',
        timestamp: new Date('2026-02-11T00:00:08Z'),
        sessionId: 'session-resume-2',
      },
    }]);

    // When
    const error = await generateReportPhase(step, 1, ctx, { retryMode: 'single-attempt' })
      .catch((caught: unknown) => caught);

    // Then
    expect(error).toBeInstanceOf(ReportPhaseGenerationError);
    expect(error).toMatchObject({
      failureReason: 'context_compacted',
      recovery: {
        requiresFreshPhase1: true,
        failureReasons: ['context_compacted'],
      },
    });
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
  });

  it('should fail fast on a provider stream parse error without report retry or fallback', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('02-coder.md');
    const ctx = createContext(reportDir, 'Implemented feature X');
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'error',
      content: '',
      error: 'Failed to parse item: invalid stdout line',
      failureCategory: 'provider_stream_parse_error',
      timestamp: new Date('2026-02-11T00:00:00Z'),
    }]);

    await expect(generateReportPhase(step, 1, ctx)).rejects.toMatchObject({
      failureCategory: 'provider_stream_parse_error',
    });
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
  });

  it.each([
    ['a rate-limited response', { status: 'rate_limited', errorKind: 'rate_limit' }],
    ['a rate limit reported with status error', { status: 'error', errorKind: 'rate_limit' }],
    ['a provider stream parse error', { status: 'error', failureCategory: 'provider_stream_parse_error' }],
    ['a changed credential binding', { status: 'error', failureCategory: 'credential_binding_changed' }],
    ['an unsupported session continuation', { status: 'error', failureCategory: 'session_continuation_unsupported' }],
  ] as const)('keeps credentials and response content out of the event and span for %s', async (_name, fields) => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('02-coder.md');
    const ctx = createContext(reportDir, 'Implemented feature X');
    const phaseComplete = vi.fn();
    ctx.onPhaseComplete = phaseComplete;
    const rawError = 'upstream refused api_key=LEAKED1 Authorization: Bearer LEAKED2TOKEN99';
    queueRunAgentResponses([{
      persona: 'coder',
      content: 'BODY_MARKER',
      error: rawError,
      timestamp: new Date('2026-11-25T00:00:00Z'),
      ...fields,
    }]);

    // The caller still receives the provider's own error text.
    if ('errorKind' in fields) {
      const result = await runReportPhase(step, 1, ctx);
      expect(result).toMatchObject({ rateLimited: true, response: { error: rawError } });
    } else {
      await expect(generateReportPhase(step, 1, ctx)).rejects.toThrow(rawError);
    }

    expect(phaseComplete).toHaveBeenCalledOnce();
    expect(phaseComplete.mock.calls[0]?.[3]).toBe('');
    expect(phaseComplete.mock.calls[0]?.[5]).toContain('upstream refused api_key=[REDACTED] Authorization: Bearer [REDACTED]');
    expect(capturedOutcomes.at(-1)).toMatchObject({ content: '' });
    const observed = JSON.stringify([phaseComplete.mock.calls, capturedOutcomes.at(-1)]);
    for (const secret of ['LEAKED1', 'LEAKED2TOKEN99', 'BODY_MARKER']) {
      expect(observed).not.toContain(secret);
    }
  });

  it.each(['session_continuation_unsupported', 'credential_binding_changed'] as const)('does not retry %s or replace the saved session', async (failureCategory) => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('02-coder.md');
    const sessionId = 'persisted-report-session';
    const diagnostic = 'DeepSeek Harness cannot continue this session after runtime replacement or teardown; start a new TAKT session or run.';
    const ctx = createContext(reportDir, 'Implemented feature X', sessionId);
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'error',
      content: diagnostic,
      error: diagnostic,
      failureCategory,
      sessionId,
      timestamp: new Date('2026-02-11T00:00:00Z'),
    }]);

    await expect(generateReportPhase(step, 1, ctx)).rejects.toMatchObject({
      failureCategory,
      failureMessage: diagnostic,
      message: expect.stringContaining(diagnostic),
    });
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
    expect(vi.mocked(runAgent).mock.calls[0]?.[2]?.sessionId).toBe(sessionId);
  });

  it('returns a Kiro session verification failure without a fresh report attempt or session update', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const sessionId = 'persisted-report-session';
    const diagnostic = 'Kiro session lookup failed.';
    const ctx = createContext(reportDir, 'Implemented feature X', sessionId, { primaryProvider: 'kiro' });
    const updatePersonaSession = vi.spyOn(ctx, 'updatePersonaSession');
    const buildFreshOptions = vi.spyOn(ctx, 'buildNewSessionReportOptions');
    const buildFallbackOptions = vi.spyOn(ctx, 'buildFallbackReportOptions');
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'error',
      content: diagnostic,
      error: diagnostic,
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED,
      sessionId,
      timestamp: new Date(),
    }, {
      persona: 'coder',
      status: 'done',
      content: '# Unexpected fresh report',
      sessionId: 'fresh-report-session',
      timestamp: new Date(),
    }]);

    await expect(generateReportPhase(createStep('02-coder.md'), 1, ctx)).rejects.toMatchObject({
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED,
      failureMessage: diagnostic,
      recovery: { requiresFreshPhase1: false },
    });

    expect(runAgent).toHaveBeenCalledExactlyOnceWith('coder', expect.any(String), expect.objectContaining({
      resolvedProvider: 'kiro',
      sessionId,
    }));
    expect(buildFreshOptions).not.toHaveBeenCalled();
    expect(buildFallbackOptions).not.toHaveBeenCalled();
    expect(updatePersonaSession).not.toHaveBeenCalled();
    expect(ctx.getSessionId('coder')).toBe(sessionId);
  });

  it('deterministic validatorが不正reportをfresh sessionで全文再生成する', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('freeform-review.md');
    const phase1Result = 'Authoritative Phase 1 result';
    const ctx = createContext(reportDir, phase1Result, 'phase1-session');
    ctx.iteration = 7;
    ctx.onPhaseStart = vi.fn();
    ctx.onPhaseComplete = vi.fn();
    ctx.onProviderAttempt = vi.fn();
    queueRunAgentResponses([
      {
        persona: 'reviewer',
        status: 'done',
        content: 'REJECTED_REPORT_BODY',
        sessionId: 'invalid-report-session',
        timestamp: new Date('2026-02-11T00:00:10Z'),
      },
      {
        persona: 'reviewer',
        status: 'done',
        content: 'VALID_REPORT_BODY',
        sessionId: 'valid-report-session',
        timestamp: new Date('2026-02-11T00:00:11Z'),
      },
    ]);

    const result = await generateReportPhase(step, 1, ctx, {
      validateReportContent: (content) => (
        content === 'VALID_REPORT_BODY'
          ? { valid: true }
          : { valid: false }
      ),
    });

    expect('reports' in result && result.reports[0]?.reportContent)
      .toBe('VALID_REPORT_BODY');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    const retryPrompt = vi.mocked(runAgent).mock.calls[1]?.[1] as string;
    expect(retryPrompt).toContain(phase1Result);
    expect(retryPrompt).not.toContain('REJECTED_REPORT_BODY');
    expect(ctx.onProviderAttempt).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      false,
      undefined,
    );
    expect(ctx.onProviderAttempt).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      true,
      undefined,
    );
    expect(vi.mocked(ctx.onPhaseComplete!).mock.calls[0]).toEqual([
      step,
      2,
      'report',
      '',
      'error',
      'Report output failed deterministic validation',
      'implement:7:2:1',
      7,
    ]);
    expect(vi.mocked(ctx.onPhaseStart!).mock.calls.map((call) => call[5]))
      .toEqual(['implement:7:2:1', 'implement:7:2:2']);
  });

  it('provider response後のvalidator例外でもusageを失敗attemptへ一度だけ記録する', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('freeform-review.md');
    const ctx = createContext(reportDir, 'Authoritative Phase 1 result');
    const usage = {
      inputTokens: 19,
      outputTokens: 5,
      totalTokens: 24,
      usageMissing: false,
    };
    ctx.observabilityEnabled = true;
    ctx.onProviderAttempt = vi.fn();
    queueRunAgentResponses([{
      persona: 'reviewer',
      status: 'done',
      content: 'Report body',
      providerUsage: usage,
      timestamp: new Date('2026-02-11T00:00:12Z'),
    }]);

    await expect(generateReportPhase(step, 1, ctx, {
      validateReportContent: () => {
        throw new Error('validator crashed');
      },
    })).rejects.toThrow('validator crashed');

    expect(ctx.onProviderAttempt).toHaveBeenCalledOnce();
    expect(ctx.onProviderAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'opencode' }),
      false,
      usage,
    );
  });

  it('provider response取得前の例外はundefined usageで失敗attemptを一度だけ記録する', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('freeform-review.md');
    const ctx = createContext(reportDir, 'Authoritative Phase 1 result');
    ctx.onProviderAttempt = vi.fn();
    vi.mocked(runAgent).mockRejectedValueOnce(new Error('provider crashed'));

    await expect(generateReportPhase(step, 1, ctx))
      .rejects.toThrow('provider crashed');

    expect(ctx.onProviderAttempt).toHaveBeenCalledOnce();
    expect(ctx.onProviderAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'opencode' }),
      false,
      undefined,
    );
  });

  it('fresh reportも不正なら設定済みfallbackを一度だけ使う', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('freeform-review.md');
    const ctx = createContext(
      reportDir,
      'Authoritative Phase 1 result',
      'phase1-session',
      { primaryProvider: 'opencode', fallbackProvider: 'claude' },
    );
    ctx.iteration = 8;
    ctx.onPhaseStart = vi.fn();
    ctx.onProviderAttempt = vi.fn();
    queueRunAgentResponses([
      {
        persona: 'reviewer',
        status: 'done',
        content: 'INVALID_ONE',
        timestamp: new Date('2026-02-11T00:00:20Z'),
      },
      {
        persona: 'reviewer',
        status: 'done',
        content: 'INVALID_TWO',
        timestamp: new Date('2026-02-11T00:00:21Z'),
      },
      {
        persona: 'reviewer',
        status: 'done',
        content: 'VALID_FALLBACK',
        timestamp: new Date('2026-02-11T00:00:22Z'),
      },
    ]);

    const result = await generateReportPhase(step, 1, ctx, {
      validateReportContent: (content) => (
        content === 'VALID_FALLBACK'
          ? { valid: true }
          : { valid: false }
      ),
    });

    expect('reports' in result && result.reports[0]?.reportContent)
      .toBe('VALID_FALLBACK');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
    expect(vi.mocked(runAgent).mock.calls[2]?.[2]?.resolvedProvider).toBe('claude');
    expect(ctx.onProviderAttempt).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ provider: 'claude' }),
      true,
      undefined,
    );
    expect(vi.mocked(ctx.onPhaseStart!).mock.calls.map((call) => call[5]))
      .toEqual(['implement:8:2:1', 'implement:8:2:2', 'implement:8:2:3']);
  });

  it('single-attempt modeはvalidator失敗後に追加report retryを行わない', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('freeform-review.md');
    const ctx = createContext(reportDir, 'Fresh Phase 1 result', 'fresh-phase1-session');
    ctx.iteration = 9;
    const sequences = [4];
    queueRunAgentResponses([{
      persona: 'reviewer',
      status: 'done',
      content: 'INVALID_FINAL',
      timestamp: new Date('2026-02-11T00:00:30Z'),
    }]);

    const error = await generateReportPhase(step, 1, ctx, {
      validateReportContent: () => ({ valid: false }),
      retryMode: 'single-attempt',
      nextPhaseSequence: () => sequences.shift()!,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ReportPhaseGenerationError);
    expect((error as ReportPhaseGenerationError).failureReason).toBe('invalid_output');
    expect((error as ReportPhaseGenerationError).recovery).toEqual({
      requiresFreshPhase1: true,
      failureReasons: ['invalid_output'],
    });
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
  });

  it('先行invalidの回復要否を最終fallback provider errorでも保持する', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('freeform-review.md');
    const ctx = createContext(
      reportDir,
      'Authoritative Phase 1 result',
      'phase1-session',
      { primaryProvider: 'opencode', fallbackProvider: 'claude' },
    );
    queueRunAgentResponses([
      {
        persona: 'reviewer',
        status: 'done',
        content: 'INVALID_ONE',
        timestamp: new Date('2026-02-11T00:00:40Z'),
      },
      {
        persona: 'reviewer',
        status: 'done',
        content: 'INVALID_TWO',
        timestamp: new Date('2026-02-11T00:00:41Z'),
      },
      {
        persona: 'reviewer',
        status: 'error',
        content: '',
        error: 'fallback transport failed',
        timestamp: new Date('2026-02-11T00:00:42Z'),
      },
    ]);

    const error = await generateReportPhase(step, 1, ctx, {
      validateReportContent: () => ({ valid: false }),
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ReportPhaseGenerationError);
    expect(error).toMatchObject({
      failureReason: 'provider_error',
      recovery: {
        requiresFreshPhase1: true,
        failureReasons: ['invalid_output', 'provider_error'],
      },
    });
  });

  it('pure provider error列だけならfresh Phase 1回復を要求しない', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('freeform-review.md');
    const ctx = createContext(
      reportDir,
      'Authoritative Phase 1 result',
      'phase1-session',
      { primaryProvider: 'opencode', fallbackProvider: 'claude' },
    );
    queueRunAgentResponses([
      {
        persona: 'reviewer',
        status: 'error',
        content: '',
        error: 'primary transport failed',
        timestamp: new Date('2026-02-11T00:00:50Z'),
      },
      {
        persona: 'reviewer',
        status: 'error',
        content: '',
        error: 'retry transport failed',
        timestamp: new Date('2026-02-11T00:00:51Z'),
      },
      {
        persona: 'reviewer',
        status: 'error',
        content: '',
        error: 'fallback transport failed',
        timestamp: new Date('2026-02-11T00:00:52Z'),
      },
    ]);

    const error = await generateReportPhase(step, 1, ctx, {
      validateReportContent: () => ({ valid: true }),
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ReportPhaseGenerationError);
    expect(error).toMatchObject({
      failureReason: 'provider_error',
      recovery: {
        requiresFreshPhase1: false,
        failureReasons: ['provider_error'],
      },
    });
  });

  it('先行tool callの回復要否を後続provider errorでも保持する', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('freeform-review.md');
    const ctx = createContext(
      reportDir,
      'Authoritative Phase 1 result',
      'phase1-session',
      { primaryProvider: 'opencode', fallbackProvider: 'claude' },
    );
    queueRunAgentAttempts([
      {
        streamEvents: [{
          type: 'tool_use',
          data: { tool: 'run', input: {}, id: 'tool-run-recovery' },
        }],
        response: {
          persona: 'reviewer',
          status: 'done',
          content: 'discarded',
          timestamp: new Date('2026-02-11T00:01:00Z'),
        },
      },
      {
        response: {
          persona: 'reviewer',
          status: 'error',
          content: '',
          error: 'retry transport failed',
          timestamp: new Date('2026-02-11T00:01:01Z'),
        },
      },
      {
        response: {
          persona: 'reviewer',
          status: 'error',
          content: '',
          error: 'fallback transport failed',
          timestamp: new Date('2026-02-11T00:01:02Z'),
        },
      },
    ]);

    const error = await generateReportPhase(step, 1, ctx)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ReportPhaseGenerationError);
    expect(error).toMatchObject({
      failureReason: 'provider_error',
      recovery: {
        requiresFreshPhase1: true,
        failureReasons: ['tool_call', 'provider_error'],
      },
    });
  });

  it('should start report phase with a new session when no existing session is available', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('01-team-leader.md');
    const ctx = createContext(reportDir, 'Aggregated team leader output', undefined);
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'done',
      content: '# Report\nFresh session output',
      timestamp: new Date('2026-02-11T00:00:30Z'),
      sessionId: 'session-fresh-1',
    }]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    const reportPath = join(reportDir, '01-team-leader.md');
    expect(readFileSync(reportPath, 'utf-8')).toContain('Fresh session output');
    expect(runAgentMock).toHaveBeenCalledTimes(1);

    const firstCallOptions = runAgentMock.mock.calls[0]?.[2] as { sessionId?: string };
    expect(firstCallOptions.sessionId).toBeUndefined();
  });

  it('does not persist a newly created report session under the Phase 1 session key', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const ctx = createContext(reportDir, 'Phase 1 result', 'phase1-session', { primaryProvider: 'deepseek-harness' });
    ctx.buildResumeOptions = () => ({
      cwd: reportDir,
      executionPhase: 2,
      resolvedProvider: 'deepseek-harness',
      permissionMode: 'readonly',
    });
    const updatePersonaSession = vi.spyOn(ctx, 'updatePersonaSession');
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'done',
      content: '# Report\nDeepSeek read-only report',
      timestamp: new Date('2026-02-11T00:00:32Z'),
      sessionId: 'report-created-session',
    }]);

    await runReportPhase(createStep('05-deepseek.md'), 1, ctx);

    expect(updatePersonaSession).not.toHaveBeenCalled();
    expect(ctx.getSessionId('coder')).toBe('phase1-session');
  });

  it('runs the DeepSeek report phase read-only in a new session when the Phase 1 permission cannot be resumed', async () => {
    // Given: OptionsBuilder.buildResumeOptions omits sessionId and allowedTools
    // for deepseek-harness when the Phase 1 session used another permission.
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('04-deepseek.md');
    const ctx = createContext(reportDir, 'Phase 1 result', 'phase1-session');
    ctx.buildResumeOptions = () => ({
      cwd: reportDir,
      executionPhase: 2,
      resolvedProvider: 'deepseek-harness',
      permissionMode: 'readonly',
    });
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'done',
      content: '# Report\nDeepSeek read-only report',
      timestamp: new Date('2026-02-11T00:00:31Z'),
      sessionId: 'deepseek-report-session',
    }]);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(readFileSync(join(reportDir, '04-deepseek.md'), 'utf-8')).toContain('DeepSeek read-only report');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);
    const options = vi.mocked(runAgent).mock.calls[0]?.[2] as { sessionId?: string; allowedTools?: string[]; permissionMode?: string };
    expect(options.sessionId).toBeUndefined();
    expect(options.allowedTools).toBeUndefined();
    expect(options.permissionMode).toBe('readonly');
  });

  it.each([
    { tool: 'read', allowed: true },
    { tool: 'write', allowed: false },
    { tool: 'bash', allowed: false },
  ])('DeepSeek report phase event check handles $tool events (allowed=$allowed)', async ({ tool, allowed }) => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const fileName = `06-deepseek-${tool}.md`;
    const ctx = createContext(reportDir, 'Phase 1 result', 'phase1-session', { primaryProvider: 'deepseek-harness' });
    const readonlyOptions = {
      cwd: reportDir,
      executionPhase: 2 as const,
      resolvedProvider: 'deepseek-harness' as const,
      permissionMode: 'readonly' as const,
    };
    ctx.buildResumeOptions = () => readonlyOptions;
    ctx.buildNewSessionReportOptions = () => readonlyOptions;
    const onStream = vi.fn();
    ctx.onStream = onStream;
    const toolAttempt = {
      streamEvents: [{
        type: 'tool_use' as const,
        data: { tool, input: {}, id: `tool-${tool}-1` },
      }],
      response: {
        persona: 'coder',
        status: 'done' as const,
        content: `# Report\nFirst attempt ${tool}`,
        timestamp: new Date('2026-02-11T00:00:40Z'),
        sessionId: 'report-first',
      },
    };
    const retryAttempt = {
      response: {
        persona: 'coder',
        status: 'done' as const,
        content: `# Report\nRecovered from ${tool}`,
        timestamp: new Date('2026-02-11T00:00:41Z'),
        sessionId: 'report-retry',
      },
    };
    queueRunAgentAttempts(allowed ? [toolAttempt] : [toolAttempt, retryAttempt]);

    await runReportPhase(createStep(fileName), 1, ctx);

    const report = readFileSync(join(reportDir, fileName), 'utf-8');
    if (allowed) {
      expect(report).toContain(`First attempt ${tool}`);
      expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);
      expect(onStream).toHaveBeenCalledWith(expect.objectContaining({
        type: 'tool_use',
        data: expect.objectContaining({ tool }),
      }));
    } else {
      expect(report).toContain(`Recovered from ${tool}`);
      expect(report).not.toContain(`First attempt ${tool}`);
      expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
      expect(onStream).not.toHaveBeenCalled();
    }
  });

  it('keeps the Phase 1 session when a DeepSeek fresh report retry succeeds', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const ctx = createContext(reportDir, 'Phase 1 result', 'phase1-session', { primaryProvider: 'deepseek-harness' });
    const readonlyOptions = {
      cwd: reportDir,
      executionPhase: 2 as const,
      resolvedProvider: 'deepseek-harness' as const,
      permissionMode: 'readonly' as const,
    };
    ctx.buildResumeOptions = () => readonlyOptions;
    ctx.buildNewSessionReportOptions = () => readonlyOptions;
    const updatePersonaSession = vi.spyOn(ctx, 'updatePersonaSession');
    queueRunAgentAttempts([
      {
        streamEvents: [{ type: 'tool_use', data: { tool: 'run', input: {}, id: 'tool-run-1' } }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nFirst attempt with tool call',
          timestamp: new Date('2026-02-11T00:00:42Z'),
          sessionId: 'report-first',
        },
      },
      {
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nDeepSeek retry report',
          timestamp: new Date('2026-02-11T00:00:43Z'),
          sessionId: 'report-retry',
        },
      },
    ]);

    await runReportPhase(createStep('06-deepseek-retry.md'), 1, ctx);

    expect(updatePersonaSession).not.toHaveBeenCalled();
    expect(ctx.getSessionId('coder')).toBe('phase1-session');
    expect(readFileSync(join(reportDir, '06-deepseek-retry.md'), 'utf-8')).toContain('DeepSeek retry report');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    for (const [, , options] of vi.mocked(runAgent).mock.calls) {
      expect(options).toMatchObject({
        executionPhase: 2,
        resolvedProvider: 'deepseek-harness',
        permissionMode: 'readonly',
      });
      expect(options.sessionId).toBeUndefined();
    }
  });

  it.each([
    { state: 'missing', sessionId: undefined, discarded: false },
    { state: 'discarded', sessionId: 'phase1-session', discarded: true },
  ])('does not retry an isolated report with a $state Phase 1 session', async ({ sessionId, discarded }) => {
    const reportDir = join(tmpRoot, 'reports');
    const fileName = 'deepseek-tool-call.md';
    const ctx = createContext(reportDir, 'Phase 1 result', sessionId, { primaryProvider: 'deepseek-harness' });
    ctx.isSessionDiscarded = (key, id) => discarded && key === 'coder' && id === sessionId;
    ctx.buildNewSessionReportOptions = () => ({
      cwd: reportDir,
      executionPhase: 2,
      resolvedProvider: 'deepseek-harness',
      permissionMode: 'readonly',
    });
    queueRunAgentAttempts([{
      streamEvents: [{ type: 'tool_use', data: { tool: 'write', input: {}, id: 'tool-write-1' } }],
      response: {
        persona: 'coder',
        status: 'done',
        content: 'Rejected report',
        timestamp: new Date(),
        sessionId: 'report-first',
      },
    }]);

    await expect(runReportPhase(createStep(fileName), 1, ctx)).rejects.toMatchObject({ failureReason: 'tool_call' });
    expect(runAgent).toHaveBeenCalledOnce();
    expect(vi.mocked(runAgent).mock.calls[0]?.[2].sessionId).toBeUndefined();
    expect(existsSync(join(reportDir, fileName))).toBe(false);
  });

  it.each([
    { failureReason: 'provider_error', result: { status: 'error', error: 'Provider timed out', content: '' } },
    { failureReason: 'empty_output', result: { status: 'done', content: '  ' } },
  ] as const)('retries a separated DeepSeek report after $failureReason only with a valid Phase 1 session', async ({ failureReason, result }) => {
    for (const savedSession of ['valid', 'missing', 'discarded'] as const) {
      const reportDir = join(tmpRoot, savedSession);
      const fileName = 'deepseek-retry.md';
      const phase1Session = savedSession === 'missing' ? undefined : 'phase1-session';
      const ctx = createContext(reportDir, 'Phase 1 result', phase1Session, { primaryProvider: 'deepseek-harness' });
      const readonlyOptions = {
        cwd: reportDir,
        executionPhase: 2 as const,
        resolvedProvider: 'deepseek-harness' as const,
        permissionMode: 'readonly' as const,
      };
      ctx.buildResumeOptions = () => readonlyOptions;
      ctx.buildNewSessionReportOptions = () => readonlyOptions;
      ctx.isSessionDiscarded = (key, id) => savedSession === 'discarded' && key === 'coder' && id === phase1Session;
      const updatePersonaSession = vi.spyOn(ctx, 'updatePersonaSession');
      vi.mocked(runAgent).mockReset();
      const firstResponse = { persona: 'coder', timestamp: new Date(), ...result };
      const recovered = '# Report\nRecovered in a new session';
      const report = runReportPhase.bind(undefined, createStep(fileName), 1, ctx);
      if (savedSession === 'valid') {
        queueRunAgentResponses([firstResponse, {
          persona: 'coder', status: 'done', content: recovered, timestamp: new Date(), sessionId: 'report-retry',
        }]);
        await report();
        expect(runAgent).toHaveBeenCalledTimes(2);
        expect(readFileSync(join(reportDir, fileName), 'utf8')).toBe(recovered);
      } else {
        queueRunAgentResponses([firstResponse]);
        await expect(report()).rejects.toMatchObject({ failureReason });
        expect(runAgent).toHaveBeenCalledOnce();
        expect(existsSync(join(reportDir, fileName))).toBe(false);
      }
      for (const [, , options] of vi.mocked(runAgent).mock.calls) {
        expect(options).toMatchObject(readonlyOptions);
        expect(options.sessionId).toBeUndefined();
      }
      expect(updatePersonaSession).not.toHaveBeenCalled();
      expect(ctx.getSessionId('coder')).toBe(phase1Session);
    }
  });

  it('fails a DeepSeek primary report after two rejected read-only attempts and keeps the Phase 1 session', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const fileName = '06-deepseek-rejected.md';
    const ctx = createContext(reportDir, 'Phase 1 result', 'phase1-session', {
      primaryProvider: 'deepseek-harness',
      fallbackProvider: 'claude',
    });
    const readonlyOptions = {
      cwd: reportDir,
      executionPhase: 2 as const,
      resolvedProvider: 'deepseek-harness' as const,
      permissionMode: 'readonly' as const,
    };
    ctx.buildResumeOptions = () => readonlyOptions;
    ctx.buildNewSessionReportOptions = () => readonlyOptions;
    const updatePersonaSession = vi.spyOn(ctx, 'updatePersonaSession');
    queueRunAgentAttempts([
      {
        streamEvents: [{ type: 'tool_use', data: { tool: 'run', input: {}, id: 'tool-run-1' } }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nFirst attempt',
          timestamp: new Date('2026-02-11T00:00:44Z'),
          sessionId: 'report-first',
        },
      },
      {
        streamEvents: [{ type: 'tool_use', data: { tool: 'run', input: {}, id: 'tool-run-2' } }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nRetry attempt',
          timestamp: new Date('2026-02-11T00:00:45Z'),
          sessionId: 'report-retry',
        },
      },
    ]);

    const failure = await runReportPhase(createStep(fileName), 1, ctx).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ReportPhaseGenerationError);
    expect(failure).toMatchObject({ failureReason: 'tool_call' });
    expect(runAgent).toHaveBeenCalledTimes(2);
    for (const [, , options] of vi.mocked(runAgent).mock.calls) {
      expect(options).toMatchObject(readonlyOptions);
      expect(options.sessionId).toBeUndefined();
    }
    expect(ctx.getSessionId('coder')).toBe('phase1-session');
    expect(updatePersonaSession).not.toHaveBeenCalled();
    expect(existsSync(join(reportDir, fileName))).toBe(false);
  });

  it('should retry with new session when first attempt status is error', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-review.md');
    const ctx = createContext(reportDir);
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'error',
        content: 'Tool use is not allowed in this phase',
        timestamp: new Date('2026-02-11T00:01:00Z'),
        error: 'Tool use is not allowed in this phase',
      },
      {
        persona: 'coder',
        status: 'done',
        content: 'Recovered report',
        timestamp: new Date('2026-02-11T00:01:01Z'),
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    const reportPath = join(reportDir, '03-review.md');
    expect(readFileSync(reportPath, 'utf-8')).toBe('Recovered report');
    expect(runAgentMock).toHaveBeenCalledTimes(2);
  });

  it('should retry with new session when qwen3-coder-next emits a run tool call during report phase', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-opencode.md');
    const onStream = vi.fn();
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    ctx.onStream = onStream;
    queueRunAgentAttempts([
      {
        streamEvents: [{
          type: 'tool_use',
          data: { tool: 'run', input: { command: 'echo report' }, id: 'tool-run-1' },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nThis content must not be written',
          timestamp: new Date('2026-02-11T00:01:10Z'),
          sessionId: 'session-resume-2',
        },
      },
      {
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nRecovered without tools',
          timestamp: new Date('2026-02-11T00:01:11Z'),
          sessionId: 'session-fresh-1',
        },
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(readFileSync(join(reportDir, '03-opencode.md'), 'utf-8')).toContain('Recovered without tools');
    expect(runAgentMock).toHaveBeenCalledTimes(2);
    expect(onStream).not.toHaveBeenCalled();

    const retryOptions = runAgentMock.mock.calls[1]?.[2] as { sessionId?: string };
    expect(retryOptions.sessionId).toBeUndefined();
  });

  it('should clear the old resume session when a new-session retry succeeds without returning a sessionId', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step: WorkflowStep = {
      ...createStep('03-retry-clear-first.md'),
      outputContracts: [{ name: '03-retry-clear-first.md', format: 'markdown' }, { name: '03-retry-clear-second.md', format: 'markdown' }],
    };
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    const sessionUpdates: Array<{ key: string; sessionId: string | undefined }> = [];
    const freshAttempts: string[] = [];
    let savedSessionId: string | undefined = 'session-resume-1';
    const originalBuildNewSessionReportOptions = ctx.buildNewSessionReportOptions;
    ctx.updatePersonaSession = (key, sessionId) => {
      sessionUpdates.push({ key, sessionId });
      savedSessionId = sessionId;
    };
    ctx.getSessionId = () => savedSessionId;
    ctx.buildNewSessionReportOptions = (currentStep, overrides) => {
      freshAttempts.push(currentStep.name);
      return originalBuildNewSessionReportOptions(currentStep, overrides);
    };
    queueRunAgentAttempts([
      {
        streamEvents: [{
          type: 'tool_use',
          data: { tool: 'run', input: {}, id: 'tool-run-1' },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nFirst attempt with tool call',
          timestamp: new Date('2026-02-11T00:01:20Z'),
          sessionId: 'session-resume-2',
        },
      },
      {
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nRetry report without session id',
          timestamp: new Date('2026-02-11T00:01:21Z'),
        },
      },
      {
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nSecond report from fresh session',
          timestamp: new Date('2026-02-11T00:01:22Z'),
        },
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    await runReportPhase(step, 1, ctx);

    // Then: a non-DSH fresh retry clears the stale resumed session.
    expect(sessionUpdates).toEqual([
      { key: 'coder', sessionId: undefined },
      { key: 'coder', sessionId: undefined },
    ]);
    expect(savedSessionId).toBeUndefined();
    expect(freshAttempts).toEqual(['implement', 'implement']);
    expect(readFileSync(join(reportDir, '03-retry-clear-first.md'), 'utf-8')).toContain('Retry report without session id');
    expect(readFileSync(join(reportDir, '03-retry-clear-second.md'), 'utf-8')).toContain('Second report from fresh session');

    const secondFileOptions = runAgentMock.mock.calls[2]?.[2] as { sessionId?: string };
    expect(secondFileOptions.sessionId).toBeUndefined();
  });

  it('should fall back to Claude when report phase retry also emits a tool call', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-opencode-loop.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    const sessionUpdates: Array<{ key: string; sessionId: string | undefined }> = [];
    ctx.updatePersonaSession = (key, sessionId) => {
      sessionUpdates.push({ key, sessionId });
    };
    queueRunAgentAttempts([
      {
        streamEvents: [{
          type: 'tool_use',
          data: { tool: 'run', input: {}, id: 'tool-run-1' },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nFirst loop output',
          timestamp: new Date('2026-02-11T00:01:20Z'),
        },
      },
      {
        streamEvents: [{
          type: 'tool_use',
          data: { tool: 'run', input: {}, id: 'tool-run-2' },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nRetry loop output',
          timestamp: new Date('2026-02-11T00:01:21Z'),
        },
      },
      {
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nRecovered by Claude fallback',
          timestamp: new Date('2026-02-11T00:01:22Z'),
          sessionId: 'claude-fallback-session',
        },
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    const result = await runReportPhase(step, 1, ctx);

    // Then
    expect(result).toBeUndefined();
    expect(readFileSync(join(reportDir, '03-opencode-loop.md'), 'utf-8')).toContain('Recovered by Claude fallback');
    expect(runAgentMock).toHaveBeenCalledTimes(3);
    expect(sessionUpdates).toEqual([
      { key: '["coder","claude-sdk"]', sessionId: 'claude-fallback-session' },
    ]);

    const fallbackInstruction = runAgentMock.mock.calls[2]?.[1] as string;
    expect(fallbackInstruction).toContain('Implemented feature X');

    const fallbackOptions = runAgentMock.mock.calls[2]?.[2] as {
      allowedTools?: string[];
      maxTurns?: number;
      permissionMode?: string;
      resolvedProvider?: string;
      resolvedModel?: string;
      sessionId?: string;
    };
    expect(fallbackOptions).toMatchObject({
      allowedTools: ['Read', 'Glob', 'Grep'],
      maxTurns: 3,
      permissionMode: 'readonly',
      resolvedProvider: 'claude',
      sessionId: undefined,
    });
    expect(fallbackOptions.resolvedModel).toBeUndefined();
  });

  it('should reject the provider-native StructuredOutput tool in phase 2', async () => {
    // Given: report phase は構造化出力を要求しないので StructuredOutput は汚染セッション由来の違反
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('plain-report-structured-tool.md');
    const ctx = createContext(reportDir, undefined, 'plain-structured-tool-session');
    queueRunAgentAttempts([{
      streamEvents: [{
        type: 'tool_use',
        data: { tool: 'StructuredOutput', input: {}, id: 'structured-output-stale' },
      }],
      response: {
        persona: 'coder',
        status: 'done',
        content: '# Report\nMust not be accepted',
        timestamp: new Date('2026-02-11T00:02:02Z'),
      },
    }]);

    // When
    const error = await generateReportPhase(step, 1, ctx)
      .catch((caught: unknown) => caught);

    // Then
    expect(error).toBeInstanceOf(ReportPhaseGenerationError);
    expect(error).toMatchObject({ failureReason: 'tool_call' });
  });

  it.each(['claude-fallback-session', undefined])('should resume the next report file with the primary session after a fallback report returns ID %s', async (fallbackSessionId) => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step: WorkflowStep = {
      ...createStep('03-first.md'),
      outputContracts: [{ name: '03-first.md', format: 'markdown' }, { name: '03-second.md', format: 'markdown' }],
    };
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    ctx.injectedReports = [{
      reference: 'requirements.md',
      scope: 'resume-snapshot-readonly',
      content: 'REQ-A\nOriginal requirements before fallback',
    }];
    const expectedReports = structuredClone(ctx.injectedReports);
    const sessionUpdates: Array<{ key: string; sessionId: string | undefined }> = [];
    ctx.updatePersonaSession = (key, sessionId) => {
      sessionUpdates.push({ key, sessionId });
    };
    queueRunAgentAttempts([
      {
        streamEvents: [{
          type: 'tool_use',
          data: { tool: 'run', input: {}, id: 'tool-run-1' },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nFirst attempt must not be written',
          timestamp: new Date('2026-02-11T00:01:22Z'),
        },
      },
      {
        streamEvents: [{
          type: 'tool_use',
          data: { tool: 'run', input: {}, id: 'tool-run-2' },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nRetry attempt must not be written',
          timestamp: new Date('2026-02-11T00:01:23Z'),
        },
      },
      {
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nRecovered by Claude fallback',
          timestamp: new Date('2026-02-11T00:01:24Z'),
          sessionId: fallbackSessionId,
        },
      },
      {
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nSecond file from primary session',
          timestamp: new Date('2026-02-11T00:01:25Z'),
          sessionId: 'opencode-session-after-second-file',
        },
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(readFileSync(join(reportDir, '03-first.md'), 'utf-8')).toContain('Recovered by Claude fallback');
    expect(readFileSync(join(reportDir, '03-second.md'), 'utf-8')).toContain('Second file from primary session');
    expect(runAgentMock).toHaveBeenCalledTimes(4);
    for (const [, instruction] of runAgentMock.mock.calls) {
      expect(instruction).toContain('Implemented feature X');
      const reports = instruction.split('\n').filter((line) => line.startsWith('{"reference":')).map((line) => JSON.parse(line));
      expect(reports).toEqual(expectedReports);
    }
    expect(sessionUpdates).toEqual([
      ...(fallbackSessionId === undefined ? [] : [{ key: '["coder","claude-sdk"]', sessionId: fallbackSessionId }]),
      { key: 'coder', sessionId: 'opencode-session-after-second-file' },
    ]);

    const fallbackOptions = runAgentMock.mock.calls[2]?.[2] as { resolvedProvider?: string; sessionId?: string };
    expect(fallbackOptions.resolvedProvider).toBe('claude');
    expect(fallbackOptions.sessionId).toBeUndefined();

    const secondFileOptions = runAgentMock.mock.calls[3]?.[2] as { resolvedProvider?: string; sessionId?: string };
    expect(secondFileOptions.resolvedProvider).toBe('opencode');
    expect(secondFileOptions.sessionId).toBe('session-resume-1');
  });

  it('should report the redacted provider error on phase complete and in the retry log', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-provider-error-summary.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    const phaseComplete = vi.fn();
    ctx.onPhaseComplete = phaseComplete;
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'error',
        content: 'RESPONSE_BODY_MARKER partial report text',
        timestamp: new Date('2026-11-25T00:00:00Z'),
        error: [
          'connect ECONNREFUSED 10.0.0.5:8000',
          'Authorization: Bearer header-credential-1',
          'api_key=key-credential-2 sk-abcdefgh12345678',
        ].join('\n'),
        failureCategory: 'provider_error',
      },
      {
        persona: 'coder',
        status: 'done',
        content: '# Report\nRecovered on retry',
        timestamp: new Date('2026-11-25T00:00:01Z'),
      },
    ]);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    const eventError = phaseComplete.mock.calls[0]?.[5] as string;
    expect(eventError).toBe(
      'Report phase provider returned status "error" (provider_error): '
      + 'connect ECONNREFUSED 10.0.0.5:8000 Authorization: Bearer [REDACTED] api_key=[REDACTED] [REDACTED]',
    );
    expect(phaseComplete.mock.calls[0]?.[3]).toBe('');
    expect(phaseComplete.mock.calls[0]?.[4]).toBe('error');
    expect(infoSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: 'provider_error', detail: eventError }),
    );
    const observed = JSON.stringify([phaseComplete.mock.calls, infoSpy.mock.calls]);
    for (const secret of ['header-credential-1', 'key-credential-2', 'sk-abcdefgh12345678', 'RESPONSE_BODY_MARKER']) {
      expect(observed).not.toContain(secret);
    }
  });

  it.each([
    ['an Authorization header credential', 'upstream rejected Authorization: Bearer HEADERSECRET99',
      'upstream rejected Authorization: Bearer [REDACTED]'],
    ['a bare Bearer credential', 'upstream rejected Bearer example-auth1 while connecting', 'upstream rejected Bearer [REDACTED] while connecting'],
    ['a bare Basic credential', 'upstream rejected Basic dGVzdDpmaXh0dXJl while connecting', 'upstream rejected Basic [REDACTED] while connecting'],
    ['a known API token', 'upstream rejected sk-abcdefgh12345678', 'upstream rejected [REDACTED]'],
    ['a long token-like string', 'denied for wJalrXUtnFEMI0K7MDENGbPxRfiCYEXAMPLEKEY99 today', 'denied for [REDACTED] today'],
    [
      'a long Base64-like string containing a slash',
      'upstream rejected Ab1Cd2Ef3Gh4Ij5K/Lm6No7Pq8Rs9Tu0Vw1Xy2Za3B4=. Connection failed',
      'upstream rejected [REDACTED]. Connection failed',
    ],
    [
      'a long unpadded Base64-like string starting with a slash',
      'upstream rejected /Aa1Bb2Cc3Dd4Ee5/Ff6Gg7Hh8Ii9Jj0 while connecting',
      'upstream rejected [REDACTED] while connecting',
    ],
    [
      'a long Base64-like string containing a home directory prefix',
      'upstream rejected Aa1Bb2Cc3Dd4Ee5/home/Ff6Gg7Hh8Ii9Jj0= while connecting',
      'upstream rejected [REDACTED] while connecting',
    ],
    ['a macOS home directory user name', 'ENOENT: open /Users/alice/.takt/config.yaml', 'ENOENT: open /Users/<user>/.takt/config.yaml'],
    ['a Linux home directory user name', 'ENOENT: open /home/bob/.takt/config.yaml', 'ENOENT: open /home/<user>/.takt/config.yaml'],
    ['a Windows home directory user name', 'ENOENT: open C:\\Users\\carol\\.takt\\config.yaml', 'ENOENT: open C:\\Users\\<user>\\.takt\\config.yaml'],
  ])('should keep %s out of the provider error summary', async (_name, error, redacted) => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-provider-error-secret.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    const phaseComplete = vi.fn();
    ctx.onPhaseComplete = phaseComplete;
    ctx.observabilityEnabled = true;
    const firstSpan = capturedOutcomes.length;
    queueRunAgentResponses([
      { persona: 'coder', status: 'error', content: '', timestamp: new Date('2026-11-25T00:00:00Z'), error },
      { persona: 'coder', status: 'done', content: '# Report\nRecovered on retry', timestamp: new Date('2026-11-25T00:00:01Z') },
    ]);

    await runReportPhase(step, 1, ctx);

    const eventError = phaseComplete.mock.calls[0]?.[5] as string;
    expect(eventError).toBe(`Report phase provider returned status "error": ${redacted}`);
    const detail = infoSpy.mock.calls.find(([, data]) => data?.reason === 'provider_error')?.[1]?.detail;
    expect(detail).toBe(eventError);
    expect(capturedOutcomes[firstSpan]).toMatchObject({ status: 'error', content: '', error: eventError });
  });

  it.each([
    ['/Users/alice/.takt/config.yaml', '/Users/<user>/.takt/config.yaml'],
    ['/Users/Example Person/.takt/config.yaml', '/Users/<user>/.takt/config.yaml'],
    ['/home/Example Person/.takt/config.yaml', '/home/<user>/.takt/config.yaml'],
    ['C:\\\\Users\\\\Example Person\\\\.takt\\\\config.yaml', 'C:\\\\Users\\\\<user>\\\\.takt\\\\config.yaml'],
    ['/Users/Example Person', '/Users/<user>'],
    [
      '/Users/Example Person request_id=0f8fad5b-d9cb-469f-a165-70867728950e api_key=fixture-value',
      '/Users/<user> request_id=0f8fad5b-d9cb-469f-a165-70867728950e api_key=[REDACTED]',
    ],
    [
      '/home/Example Person request_id: 0f8fad5b-d9cb-469f-a165-70867728950e api_key: fixture-value',
      '/home/<user> request_id: 0f8fad5b-d9cb-469f-a165-70867728950e api_key: [REDACTED]',
    ],
    ['/home/Example Person\r\nPermission denied', '/home/<user> Permission denied'],
    ['C:\\Users\\Example Person', 'C:\\Users\\<user>'],
    ['"/Users/Example Person" Permission denied', '"/Users/<user>" Permission denied'],
    ['"/Users/Example Person label=fixture/config.yaml"', '"/Users/<user>/config.yaml"'],
    ['file:///home/Example Person/config.yaml', 'file:///home/<user>/config.yaml'],
    [
      '/Users/Example Person/workspaces/services/reports/worker3/config while reading /var/lib/takt/projects/worker3/config.yaml',
      '/Users/<user>/workspaces/services/reports/worker3/config while reading /var/lib/takt/projects/worker3/config.yaml',
    ],
  ])('should redact a home directory user name and retain the path suffix and next line in %s', async (path, redactedPath) => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-provider-error-path.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    const phaseComplete = vi.fn();
    ctx.onPhaseComplete = phaseComplete;
    ctx.observabilityEnabled = true;
    const firstSpan = capturedOutcomes.length;
    queueRunAgentResponses([
      {
        persona: 'coder', status: 'error', content: '', timestamp: new Date('2026-11-25T00:00:00Z'),
        error: `ENOENT: open ${path}`,
      },
      { persona: 'coder', status: 'done', content: '# Report\nRecovered on retry', timestamp: new Date('2026-11-25T00:00:01Z') },
    ]);

    await runReportPhase(step, 1, ctx);

    const eventError = `Report phase provider returned status "error": ENOENT: open ${redactedPath}`;
    expect(phaseComplete.mock.calls[0]?.[5]).toBe(eventError);
    expect(infoSpy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ detail: eventError }));
    expect(capturedOutcomes[firstSpan]).toMatchObject({ status: 'error', content: '', error: eventError });
  });

  it('should keep diagnostic UUIDs and mask UUIDs assigned to sensitive keys', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-provider-error-identifiers.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    const phaseComplete = vi.fn();
    ctx.onPhaseComplete = phaseComplete;
    const requestId = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const authId = '4ef124bb-8aed-4c97-bccd-910559fabcde';
    queueRunAgentResponses([
      {
        persona: 'coder', status: 'error', content: '', timestamp: new Date('2026-11-25T00:00:00Z'),
        error: `upstream timeout request ${requestId} request_id=${requestId} api_key=${authId}`
          + ' at commit 7868714bb04d20e71c498fb5653a45e523880935',
      },
      { persona: 'coder', status: 'done', content: '# Report\nRecovered on retry', timestamp: new Date('2026-11-25T00:00:01Z') },
    ]);

    await runReportPhase(step, 1, ctx);

    expect(phaseComplete.mock.calls[0]?.[5]).toBe(
      `Report phase provider returned status "error": upstream timeout request ${requestId} request_id=${requestId}`
      + ' api_key=[REDACTED] at commit [REDACTED]',
    );
  });

  it('should bound a long provider error on phase complete', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-provider-error-bounded.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    const phaseComplete = vi.fn();
    ctx.onPhaseComplete = phaseComplete;
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'error',
        content: '',
        timestamp: new Date('2026-11-25T00:00:00Z'),
        error: `upstream timeout ${'x'.repeat(5000)}`,
      },
      {
        persona: 'coder',
        status: 'done',
        content: '# Report\nRecovered on retry',
        timestamp: new Date('2026-11-25T00:00:01Z'),
      },
    ]);

    await runReportPhase(step, 1, ctx);

    const eventError = phaseComplete.mock.calls[0]?.[5] as string;
    expect(eventError.startsWith('Report phase provider returned status "error": upstream timeout xxx')).toBe(true);
    expect(eventError.endsWith('…')).toBe(true);
    expect(eventError).toHaveLength(300);
  });

  it.each([
    ['undefined', undefined],
    ['empty', ''],
    ['whitespace-only', '  \n\t  '],
  ])('should keep the status-only message when the provider error text is %s', async (_label, error) => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-provider-error-no-text.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    const phaseComplete = vi.fn();
    ctx.onPhaseComplete = phaseComplete;
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'error',
        content: 'RESPONSE_BODY_MARKER only content',
        ...(error === undefined ? {} : { error }),
        timestamp: new Date('2026-11-25T00:00:00Z'),
      },
      {
        persona: 'coder',
        status: 'done',
        content: '# Report\nRecovered on retry',
        timestamp: new Date('2026-11-25T00:00:01Z'),
      },
    ]);

    await runReportPhase(step, 1, ctx);

    expect(phaseComplete.mock.calls[0]?.[5]).toBe('Report phase provider returned status "error"');
  });

  it('should keep credentials and response content out of retry logs when fallback succeeds', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-redacted-fallback-log.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    const phaseComplete = vi.fn();
    ctx.onPhaseComplete = phaseComplete;
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'done',
        content: '   ',
        timestamp: new Date('2026-02-11T00:01:23Z'),
      },
      {
        persona: 'coder',
        status: 'error',
        content: 'SECRET_TOKEN=abc123 from retry content',
        timestamp: new Date('2026-02-11T00:01:24Z'),
        error: 'SECRET_TOKEN=abc123 from retry error',
      },
      {
        persona: 'coder',
        status: 'done',
        content: '# Report\nRecovered by fallback',
        timestamp: new Date('2026-02-11T00:01:25Z'),
      },
    ]);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    const infoPayload = JSON.stringify(infoSpy.mock.calls);
    expect(infoPayload).not.toContain('abc123');
    expect(infoPayload).not.toContain('retry content');
    const phaseCompletePayload = JSON.stringify(phaseComplete.mock.calls);
    expect(phaseCompletePayload).not.toContain('abc123');
    expect(phaseCompletePayload).not.toContain('retry content');
    expect(phaseComplete).toHaveBeenNthCalledWith(
      2,
      step,
      2,
      'report',
      '',
      'error',
      'Report phase provider returned status "error": SECRET_TOKEN=[REDACTED] from retry error',
      undefined,
      undefined,
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: 'empty_output' }),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: 'provider_error' }),
    );
  });

  it('should throw the fallback error when Claude fallback also fails', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-fallback-failed.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'done',
        content: '   ',
        timestamp: new Date('2026-02-11T00:01:23Z'),
      },
      {
        persona: 'coder',
        status: 'error',
        content: 'Tool use is not allowed in this phase',
        timestamp: new Date('2026-02-11T00:01:24Z'),
        error: 'Tool use is not allowed in this phase',
      },
      {
        persona: 'coder',
        status: 'done',
        content: '\n\n',
        timestamp: new Date('2026-02-11T00:01:25Z'),
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When / Then
    await expect(runReportPhase(step, 1, ctx)).rejects.toThrow(
      'Report phase failed for 03-fallback-failed.md: Report output is empty',
    );
    expect(runAgentMock).toHaveBeenCalledTimes(3);
    expect(existsSync(join(reportDir, '03-fallback-failed.md'))).toBe(false);
  });

  it('should return blocked when Claude fallback is blocked', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-fallback-blocked.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    const sessionUpdates: Array<{ key: string; sessionId: string | undefined }> = [];
    ctx.updatePersonaSession = (key, sessionId) => {
      sessionUpdates.push({ key, sessionId });
    };
    const blockedResponse: AgentResponse = {
      persona: 'coder',
      status: 'blocked',
      content: 'Need permission',
      timestamp: new Date('2026-02-11T00:01:26Z'),
    };
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'done',
        content: '   ',
        timestamp: new Date('2026-02-11T00:01:23Z'),
      },
      {
        persona: 'coder',
        status: 'error',
        content: 'Tool use is not allowed in this phase',
        timestamp: new Date('2026-02-11T00:01:24Z'),
        error: 'Tool use is not allowed in this phase',
      },
      blockedResponse,
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    const result = await runReportPhase(step, 1, ctx);

    // Then
    expect(result).toEqual({
      blocked: true,
      response: blockedResponse,
      providerInfo: {
        provider: 'claude',
        model: undefined,
      },
    });
    expect(runAgentMock).toHaveBeenCalledTimes(3);
    expect(existsSync(join(reportDir, '03-fallback-blocked.md'))).toBe(false);
    expect(sessionUpdates).toEqual([]);
    expect(runAgentMock.mock.calls[2]?.[2]).toEqual(expect.objectContaining({
      resolvedProvider: 'claude',
      permissionMode: 'readonly',
      allowedTools: ['Read', 'Glob', 'Grep'],
      sessionId: undefined,
    }));
  });

  it('should return rate_limited when Claude fallback is rate limited', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-fallback-rate-limited.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    const sessionUpdates: Array<{ key: string; sessionId: string | undefined }> = [];
    ctx.updatePersonaSession = (key, sessionId) => {
      sessionUpdates.push({ key, sessionId });
    };
    const rateLimitedResponse: AgentResponse = {
      persona: 'coder',
      status: 'rate_limited',
      content: '',
      timestamp: new Date('2026-02-11T00:01:29Z'),
      error: RATE_LIMIT_MESSAGE,
      errorKind: 'rate_limit',
    };
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'done',
        content: '   ',
        timestamp: new Date('2026-02-11T00:01:27Z'),
      },
      {
        persona: 'coder',
        status: 'error',
        content: 'Tool use is not allowed in this phase',
        timestamp: new Date('2026-02-11T00:01:28Z'),
        error: 'Tool use is not allowed in this phase',
      },
      rateLimitedResponse,
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    const result = await runReportPhase(step, 1, ctx);

    // Then
    expect(result).toEqual({
      rateLimited: true,
      response: rateLimitedResponse,
      providerInfo: {
        provider: 'claude',
        model: undefined,
      },
    });
    expect(runAgentMock).toHaveBeenCalledTimes(3);
    expect(existsSync(join(reportDir, '03-fallback-rate-limited.md'))).toBe(false);
    expect(sessionUpdates).toEqual([]);
    expect(runAgentMock.mock.calls[2]?.[2]).toEqual(expect.objectContaining({
      resolvedProvider: 'claude',
      permissionMode: 'readonly',
      allowedTools: ['Read', 'Glob', 'Grep'],
      sessionId: undefined,
    }));
  });

  it('should fail report phase attempt when provider emits an unavailable tool result', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-unavailable-tool.md');
    const ctx = createContext(reportDir, 'Implemented feature X', undefined);
    const onStream = vi.fn();
    ctx.onStream = onStream;
    const rawToolResult = "Model tried to call unavailable tool 'invalid'. Available tools: glob, grep, read.";
    queueRunAgentAttempts([
      {
        streamEvents: [{
          type: 'tool_result',
          data: {
            content: rawToolResult,
            isError: true,
          },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nShould not be written',
          timestamp: new Date('2026-02-11T00:01:30Z'),
        },
      },
      {
        streamEvents: [{
          type: 'tool_result',
          data: {
            content: rawToolResult,
            isError: true,
          },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nFallback should not be written',
          timestamp: new Date('2026-02-11T00:01:31Z'),
        },
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    let thrownError: unknown;
    try {
      await runReportPhase(step, 1, ctx);
    } catch (error) {
      thrownError = error;
    }

    // Then
    expect(thrownError).toBeInstanceOf(Error);
    const errorMessage = (thrownError as Error).message;
    expect(errorMessage).toBe('Report phase failed for 03-unavailable-tool.md: Report phase received an unmatched tool result.');
    expect(errorMessage).not.toContain(rawToolResult);
    expect(onStream).not.toHaveBeenCalled();
    expect(runAgentMock).toHaveBeenCalledTimes(2);
    expect(existsSync(join(reportDir, '03-unavailable-tool.md'))).toBe(false);
  });

  it('should not forward forbidden report phase tool results to run-agent stream callback', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-stream-callback-tool-result.md');
    const ctx = createContext(reportDir, 'Implemented feature X', undefined);
    const runAgentStream = vi.fn();
    const originalBuildNewSessionReportOptions = ctx.buildNewSessionReportOptions;
    ctx.buildNewSessionReportOptions = (currentStep, overrides) => ({
      ...originalBuildNewSessionReportOptions(currentStep, overrides),
      onStream: runAgentStream,
    });
    const rawToolResult = 'SECRET_TOKEN=abc123 from forbidden tool result';
    queueRunAgentAttempts([
      {
        streamEvents: [{
          type: 'tool_result',
          data: {
            content: rawToolResult,
            isError: true,
          },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nShould not be written',
          timestamp: new Date('2026-02-11T00:01:32Z'),
        },
      },
      {
        streamEvents: [{
          type: 'tool_result',
          data: {
            content: rawToolResult,
            isError: true,
          },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nFallback should not be written',
          timestamp: new Date('2026-02-11T00:01:33Z'),
        },
      },
    ]);

    // When / Then
    await expect(runReportPhase(step, 1, ctx)).rejects.toThrow(
      'Report phase failed for 03-stream-callback-tool-result.md: Report phase received an unmatched tool result.',
    );
    expect(runAgentStream).not.toHaveBeenCalled();
    expect(existsSync(join(reportDir, '03-stream-callback-tool-result.md'))).toBe(false);
  });

  it('should keep raw response content out of phase complete when provider catches forbidden stream errors', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-caught-tool-result.md');
    const ctx = createContext(reportDir, 'Implemented feature X', undefined);
    const onStream = vi.fn();
    const onPhaseComplete = vi.fn();
    const sanitizeObservabilityText = vi.fn((text: string) => text);
    ctx.onStream = onStream;
    ctx.onPhaseComplete = onPhaseComplete;
    ctx.observabilityEnabled = true;
    ctx.workflowName = 'test-workflow';
    ctx.iteration = 1;
    ctx.sanitizeObservabilityText = sanitizeObservabilityText;
    const rawToolResult = 'SECRET_TOKEN=abc123 from forbidden tool result';
    const rawResponseContent = '# Report\nSECRET_TOKEN=abc123 from caught provider response';
    const caughtErrors: string[] = [];
    vi.mocked(runAgent).mockImplementationOnce(async (persona, task, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: task,
      });
      for (const event of [
        {
          type: 'tool_result',
          data: {
            content: rawToolResult,
            isError: true,
          },
        },
        {
          type: 'text',
          data: {
            text: rawResponseContent,
          },
        },
      ] satisfies StreamEvent[]) {
        try {
          options?.onStream?.(event);
        } catch (error) {
          caughtErrors.push(error instanceof Error ? error.message : String(error));
        }
      }
      return {
        persona: 'coder',
        status: 'done',
        content: rawResponseContent,
        timestamp: new Date('2026-02-11T00:01:33Z'),
      };
    });
    vi.mocked(runAgent).mockImplementationOnce(async (persona, task, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: task,
      });
      options?.onStream?.({
        type: 'tool_result',
        data: {
          content: rawToolResult,
          isError: true,
        },
      });
      return {
        persona: 'coder',
        status: 'done',
        content: rawResponseContent,
        timestamp: new Date('2026-02-11T00:01:34Z'),
      };
    });

    // When / Then
    await expect(runReportPhase(step, 1, ctx)).rejects.toThrow(
      'Report phase failed for 03-caught-tool-result.md: Report phase received an unmatched tool result.',
    );
    expect(caughtErrors).toEqual([
      'Report phase received an unmatched tool result.',
      'Report phase received an unmatched tool result.',
    ]);
    expect(onStream).not.toHaveBeenCalled();
    expect(onPhaseComplete).toHaveBeenCalledWith(
      step,
      2,
      'report',
      '',
      'error',
      'Report phase received an unmatched tool result.',
      'implement:1:2:1',
      1,
    );
    expect(onPhaseComplete).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.stringContaining('SECRET_TOKEN'),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(sanitizeObservabilityText).not.toHaveBeenCalledWith(rawToolResult);
    expect(sanitizeObservabilityText).not.toHaveBeenCalledWith(rawResponseContent);
    expect(existsSync(join(reportDir, '03-caught-tool-result.md'))).toBe(false);
  });

  it('should retry with new session when resumed report phase emits an invalid tool result', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-invalid-tool-retry.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    queueRunAgentAttempts([
      {
        streamEvents: [{
          type: 'tool_result',
          data: {
            content: "Model tried to call invalid tool 'run'. Available tools: glob, grep, read.",
            isError: true,
          },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nThis content must not be written',
          timestamp: new Date('2026-02-11T00:01:35Z'),
          sessionId: 'session-resume-2',
        },
      },
      {
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nRecovered after invalid tool result',
          timestamp: new Date('2026-02-11T00:01:36Z'),
          sessionId: 'session-fresh-1',
        },
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(readFileSync(join(reportDir, '03-invalid-tool-retry.md'), 'utf-8')).toBe(
      '# Report\nRecovered after invalid tool result',
    );
    expect(runAgentMock).toHaveBeenCalledTimes(2);

    const firstAttemptOptions = runAgentMock.mock.calls[0]?.[2] as { sessionId?: string };
    expect(firstAttemptOptions.sessionId).toBe('session-resume-1');

    const retryOptions = runAgentMock.mock.calls[1]?.[2] as { sessionId?: string };
    expect(retryOptions.sessionId).toBeUndefined();
  });

  it('should retry with new session when resumed report phase emits an unavailable tool result', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('03-unavailable-tool-retry.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1');
    queueRunAgentAttempts([
      {
        streamEvents: [{
          type: 'tool_result',
          data: {
            content: "Model tried to call unavailable tool 'invalid'. Available tools: glob, grep, read.",
            isError: true,
          },
        }],
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nThis content must not be written',
          timestamp: new Date('2026-02-11T00:01:40Z'),
          sessionId: 'session-resume-2',
        },
      },
      {
        response: {
          persona: 'coder',
          status: 'done',
          content: '# Report\nRecovered after unavailable tool result',
          timestamp: new Date('2026-02-11T00:01:41Z'),
          sessionId: 'session-fresh-1',
        },
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(readFileSync(join(reportDir, '03-unavailable-tool-retry.md'), 'utf-8')).toBe(
      '# Report\nRecovered after unavailable tool result',
    );
    expect(runAgentMock).toHaveBeenCalledTimes(2);

    const firstAttemptOptions = runAgentMock.mock.calls[0]?.[2] as { sessionId?: string };
    expect(firstAttemptOptions.sessionId).toBe('session-resume-1');

    const retryOptions = runAgentMock.mock.calls[1]?.[2] as { sessionId?: string };
    expect(retryOptions.sessionId).toBeUndefined();
  });

  it('should fall back to Claude when both primary report attempts return empty output', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('04-qa.md');
    const ctx = createContext(reportDir);
    ctx.injectedReports = [{ reference: 'requirements.md', scope: 'step', content: 'ORIGINAL-FALLBACK-INPUT' }];
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'done',
        content: ' ',
        timestamp: new Date('2026-02-11T00:02:00Z'),
      },
      {
        persona: 'coder',
        status: 'done',
        content: '\n\n',
        timestamp: new Date('2026-02-11T00:02:01Z'),
      },
      {
        persona: 'coder',
        status: 'done',
        content: 'Recovered report from fallback',
        timestamp: new Date('2026-02-11T00:02:02Z'),
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    const result = await runReportPhase(step, 1, ctx);

    // Then
    expect(result).toBeUndefined();
    expect(readFileSync(join(reportDir, '04-qa.md'), 'utf-8')).toBe('Recovered report from fallback');
    expect(runAgentMock).toHaveBeenCalledTimes(3);
    const fallbackOptions = runAgentMock.mock.calls[2]?.[2];
    for (const call of runAgentMock.mock.calls) {
      const records = call[1].split('\n').filter((line) => line.startsWith('{"reference":')).map((line) => JSON.parse(line));
      expect(records).toEqual(ctx.injectedReports);
    }
    expect(fallbackOptions).toEqual(expect.objectContaining({
      resolvedProvider: 'claude',
      allowedTools: ['Read', 'Glob', 'Grep'],
      sessionId: undefined,
    }));
  });

  it('should not fall back when the retry provider is not OpenCode', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('04-non-opencode.md');
    const ctx = createContext(reportDir, 'Sensitive Phase 1 output', 'session-resume-1', {
      primaryProvider: 'codex',
      fallbackProvider: 'claude',
    });
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'done',
        content: ' ',
        timestamp: new Date('2026-02-11T00:02:03Z'),
      },
      {
        persona: 'coder',
        status: 'done',
        content: '\n\n',
        timestamp: new Date('2026-02-11T00:02:04Z'),
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When / Then
    await expect(runReportPhase(step, 1, ctx)).rejects.toThrow(
      'Report phase failed for 04-non-opencode.md: Report output is empty',
    );
    expect(runAgentMock).toHaveBeenCalledTimes(2);
    expect(existsSync(join(reportDir, '04-non-opencode.md'))).toBe(false);
  });

  it('should not fall back when the fallback provider matches OpenCode primary provider', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('04-same-provider.md');
    const ctx = createContext(reportDir, 'Implemented feature X', 'session-resume-1', {
      primaryProvider: 'opencode',
      fallbackProvider: 'opencode',
    });
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'done',
        content: ' ',
        timestamp: new Date('2026-02-11T00:02:05Z'),
      },
      {
        persona: 'coder',
        status: 'done',
        content: '\n\n',
        timestamp: new Date('2026-02-11T00:02:06Z'),
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When / Then
    await expect(runReportPhase(step, 1, ctx)).rejects.toThrow(
      'Report phase failed for 04-same-provider.md: Report output is empty',
    );
    expect(runAgentMock).toHaveBeenCalledTimes(2);
    expect(existsSync(join(reportDir, '04-same-provider.md'))).toBe(false);
  });

  it('should fail immediately without retry when resumed session errors and lastResponse is unavailable', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('04-qa.md');
    const ctx = createContext(reportDir, undefined, 'session-resume-1');
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'error',
      content: 'Tool use is not allowed in this phase',
      timestamp: new Date('2026-02-11T00:02:30Z'),
      error: 'Tool use is not allowed in this phase',
    }]);
    const runAgentMock = vi.mocked(runAgent);

    // When / Then
    await expect(runReportPhase(step, 1, ctx)).rejects.toThrow(
      'Report phase failed for 04-qa.md: Tool use is not allowed in this phase',
    );
    expect(runAgentMock).toHaveBeenCalledTimes(1);
  });

  it('should return rate_limited without retry when resumed session hits the rate limit', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('04-qa.md');
    const ctx = createContext(reportDir, 'Aggregated reviewer output', 'session-resume-1');
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'error',
      content: RATE_LIMIT_MESSAGE,
      timestamp: new Date('2026-02-11T00:02:32Z'),
      error: RATE_LIMIT_MESSAGE,
      errorKind: 'rate_limit',
    }]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    const result = await runReportPhase(step, 1, ctx);

    // Then
    expect(result).toMatchObject({
      rateLimited: true,
      response: {
        status: 'rate_limited',
        content: '',
        error: RATE_LIMIT_MESSAGE,
        errorKind: 'rate_limit',
      },
    });
    expect(runAgentMock).toHaveBeenCalledTimes(1);

    const firstCallOptions = runAgentMock.mock.calls[0]?.[2] as { sessionId?: string };
    expect(firstCallOptions.sessionId).toBe('session-resume-1');
  });

  it('should preserve provider-specific error text when rate limit is classified', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('04-qa.md');
    const ctx = createContext(reportDir, 'Aggregated reviewer output', 'session-resume-1');
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'error',
      content: 'Claude Code process exited with code 1',
      timestamp: new Date('2026-02-11T00:02:33Z'),
      error: 'Claude Code process exited with code 1',
      errorKind: 'rate_limit',
    }]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    const result = await runReportPhase(step, 1, ctx);

    // Then
    expect(result).toMatchObject({
      rateLimited: true,
      response: {
        status: 'rate_limited',
        content: '',
        error: 'Claude Code process exited with code 1',
        errorKind: 'rate_limit',
      },
    });
    expect(runAgentMock).toHaveBeenCalledTimes(1);
  });

  it('should fail immediately without retry when resumed session returns empty output and lastResponse is unavailable', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('04-qa.md');
    const ctx = createContext(reportDir, undefined, 'session-resume-1');
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'done',
      content: '   ',
      timestamp: new Date('2026-02-11T00:02:35Z'),
    }]);
    const runAgentMock = vi.mocked(runAgent);

    // When / Then
    await expect(runReportPhase(step, 1, ctx)).rejects.toThrow(
      'Report phase failed for 04-qa.md: Report output is empty',
    );
    expect(runAgentMock).toHaveBeenCalledTimes(1);
  });

  it('should throw when no existing session and no lastResponse are available', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('04-qa.md');
    const ctx = createContext(reportDir, undefined, undefined);
    const runAgentMock = vi.mocked(runAgent);

    // When / Then
    await expect(runReportPhase(step, 1, ctx)).rejects.toThrow(
      'Report phase requires a session to resume, but no sessionId found for persona "coder" in step "implement"',
    );
    expect(runAgentMock).not.toHaveBeenCalled();
  });

  it('should fall back to Claude when no-session first attempt returns empty output', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('04-qa.md');
    const ctx = createContext(reportDir, 'Aggregated team leader output', undefined);
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'done',
      content: '   ',
      timestamp: new Date('2026-02-11T00:02:45Z'),
    }, {
      persona: 'coder',
      status: 'done',
      content: 'Recovered report without resumed session',
      timestamp: new Date('2026-02-11T00:02:46Z'),
    }]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(runAgentMock).toHaveBeenCalledTimes(2);
    expect(readFileSync(join(reportDir, '04-qa.md'), 'utf-8')).toBe('Recovered report without resumed session');
    const fallbackOptions = runAgentMock.mock.calls[1]?.[2];
    expect(fallbackOptions).toEqual(expect.objectContaining({
      resolvedProvider: 'claude',
      permissionMode: 'readonly',
      allowedTools: ['Read', 'Glob', 'Grep'],
      sessionId: undefined,
    }));
  });

  it('should throw fallback error when no-session first attempt and fallback both fail', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('04-qa.md');
    const ctx = createContext(reportDir, 'Aggregated team leader output', undefined);
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'error',
      content: 'Tool use is not allowed in this phase',
      timestamp: new Date('2026-02-11T00:02:50Z'),
      error: 'Tool use is not allowed in this phase',
    }, {
      persona: 'coder',
      status: 'done',
      content: ' ',
      timestamp: new Date('2026-02-11T00:02:51Z'),
    }]);
    const runAgentMock = vi.mocked(runAgent);

    // When / Then
    await expect(runReportPhase(step, 1, ctx)).rejects.toThrow(
      'Report phase failed for 04-qa.md: Report output is empty',
    );
    expect(runAgentMock).toHaveBeenCalledTimes(2);
    expect(existsSync(join(reportDir, '04-qa.md'))).toBe(false);
  });

  it('should not retry when first attempt succeeds', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('05-ok.md');
    const ctx = createContext(reportDir);
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'done',
      content: 'Single-pass success',
      timestamp: new Date('2026-02-11T00:03:00Z'),
      sessionId: 'session-resume-2',
    }]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(runAgentMock).toHaveBeenCalledTimes(1);
    const reportPath = join(reportDir, '05-ok.md');
    expect(readFileSync(reportPath, 'utf-8')).toBe('Single-pass success');
  });

  it('should resume the next report file with the session returned by the first new-session report', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step: WorkflowStep = {
      name: 'implement',
      persona: 'coder',
      personaDisplayName: 'Coder',
      instruction: 'Implement task',
      passPreviousResponse: false,
      outputContracts: [{ name: 'first.md', format: 'markdown' }, { name: 'second.md', format: 'markdown' }],
    };
    const resumedSessionIds: string[] = [];
    const ctx = createContext(reportDir, 'Aggregated output from team leader', undefined);
    const originalBuildResumeOptions = ctx.buildResumeOptions;
    ctx.buildResumeOptions = (currentStep, sessionId, overrides) => {
      resumedSessionIds.push(sessionId);
      return originalBuildResumeOptions(currentStep, sessionId, overrides);
    };
    queueRunAgentResponses([
      {
        persona: 'coder',
        status: 'done',
        content: 'first report',
        timestamp: new Date('2026-02-11T00:03:30Z'),
        sessionId: 'session-fresh-1',
      },
      {
        persona: 'coder',
        status: 'done',
        content: 'second report',
        timestamp: new Date('2026-02-11T00:03:31Z'),
        sessionId: 'session-fresh-2',
      },
    ]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(resumedSessionIds).toEqual(['session-fresh-1']);
    expect(readFileSync(join(reportDir, 'first.md'), 'utf-8')).toBe('first report');
    expect(readFileSync(join(reportDir, 'second.md'), 'utf-8')).toBe('second report');

    const secondCallOptions = runAgentMock.mock.calls[1]?.[2] as { sessionId?: string };
    expect(secondCallOptions.sessionId).toBe('session-fresh-1');
  });

  it('should return blocked result without retry', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('06-blocked.md');
    const ctx = createContext(reportDir);
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'blocked',
      content: 'Need permission',
      timestamp: new Date('2026-02-11T00:04:00Z'),
    }]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    const result = await runReportPhase(step, 1, ctx);

    // Then
    expect(result).toEqual({
      blocked: true,
      providerInfo: {
        provider: 'opencode',
        model: undefined,
      },
      response: {
        persona: 'coder',
        status: 'blocked',
        content: 'Need permission',
        timestamp: new Date('2026-02-11T00:04:00Z'),
      },
    });
    expect(runAgentMock).toHaveBeenCalledTimes(1);
  });

  it('should return rate_limited result without retry', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('07-rate-limited.md');
    const ctx = createContext(reportDir);
    const response: AgentResponse = {
      persona: 'coder',
      status: 'rate_limited',
      content: '',
      timestamp: new Date('2026-02-11T00:05:00Z'),
      error: RATE_LIMIT_MESSAGE,
      errorKind: 'rate_limit',
      rateLimitInfo: {
        provider: 'claude',
        detectedAt: new Date('2026-02-11T00:05:00Z'),
        source: 'sdk_error',
      },
    };
    queueRunAgentResponses([response]);
    const runAgentMock = vi.mocked(runAgent);

    // When
    const result = await runReportPhase(step, 1, ctx);

    // Then
    expect(result).toEqual({
      rateLimited: true,
      providerInfo: {
        provider: 'opencode',
        model: undefined,
      },
      response,
    });
    expect(runAgentMock).toHaveBeenCalledTimes(1);
  });

  it('should use the runtime-aware session key supplied by the engine context', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('08-provider-aware.md');
    const sessions = new Map<string, string>([
      ['coder', 'claude-session'],
      ['coder:codex', 'codex-session'],
    ]);
    const updates: Array<{ key: string; sessionId: string | undefined }> = [];
    const resumedSessionIds: string[] = [];
    const ctx: ReportPhaseRunnerContext = {
      workflowName: 'test-workflow',
      cwd: reportDir,
      reportDir,
      language: 'en',
      lastResponse: 'Fallback Phase 1 result',
      resolveSessionKey: () => 'coder:codex',
      getSessionId: (key) => sessions.get(key),
      buildResumeOptions: (_step, sessionId, overrides) => {
        resumedSessionIds.push(sessionId);
        return {
          cwd: reportDir,
          sessionId,
          allowedTools: ['Read', 'Glob', 'Grep'],
          maxTurns: overrides.maxTurns,
        };
      },
      buildNewSessionReportOptions: (_step, overrides) => ({
        cwd: reportDir,
        allowedTools: ['Read', 'Glob', 'Grep'],
        maxTurns: overrides.maxTurns,
      }),
      buildFallbackReportOptions: (_step, _failedPrimaryOptions, overrides) => ({
        cwd: reportDir,
        permissionMode: 'readonly',
        resolvedProvider: 'claude',
        sessionId: undefined,
        allowedTools: ['Read', 'Glob', 'Grep'],
        maxTurns: overrides.maxTurns,
      }),
      updatePersonaSession: (key, sessionId) => {
        updates.push({ key, sessionId });
        if (sessionId) {
          sessions.set(key, sessionId);
        }
      },
      resolveReportFallbackProviderModel: () => ({
        provider: 'claude',
        model: undefined,
      }),
      resolveStepProviderModel: (_step) => ({
        provider: 'opencode',
        model: undefined,
      }),
    };
    queueRunAgentResponses([{
      persona: 'coder',
      status: 'done',
      content: 'fallback provider report',
      timestamp: new Date('2026-02-11T00:05:30Z'),
      sessionId: 'codex-report-session',
    }]);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(resumedSessionIds).toEqual(['codex-session']);
    expect(updates).toEqual([{ key: 'coder:codex', sessionId: 'codex-report-session' }]);
    expect(sessions.get('coder')).toBe('claude-session');
    expect(readFileSync(join(reportDir, '08-provider-aware.md'), 'utf-8')).toBe('fallback provider report');
  });
});

describe('runReportPhase provider info', () => {
  let tmpRoot: string;

  function createProviderInfoStep(fileName: string): WorkflowStep {
    return {
      name: 'review',
      persona: 'reviewer',
      personaDisplayName: 'Reviewer',
      instruction: 'Review task',
      passPreviousResponse: false,
      outputContracts: [{ name: fileName, format: 'markdown' }],
    };
  }

  function createProviderInfoContext(reportDir: string): ReportPhaseRunnerContext {
    return {
      cwd: reportDir,
      reportDir,
      workflowName: 'test-workflow',
      observabilityEnabled: true,
      lastResponse: 'Phase 1 output',
      resolveSessionKey: (step) => step.persona ?? step.name,
      getSessionId: () => 'session-resume-1',
      buildResumeOptions: (_step, sessionId, overrides) => ({
        cwd: reportDir,
        resolvedProvider: 'opencode',
        resolvedModel: 'qwen3-coder-next',
        sessionId,
        maxTurns: overrides.maxTurns,
      }),
      buildNewSessionReportOptions: (_step, overrides) => ({
        cwd: reportDir,
        resolvedProvider: 'opencode',
        resolvedModel: 'qwen3-coder-next',
        allowedTools: ['Read', 'Glob', 'Grep'],
        maxTurns: overrides.maxTurns,
      }),
      buildFallbackReportOptions: (_step, _failedPrimaryOptions, overrides) => ({
        cwd: reportDir,
        resolvedProvider: 'codex',
        resolvedModel: 'gpt-5.1-mini',
        allowedTools: ['Read', 'Glob', 'Grep'],
        maxTurns: overrides.maxTurns,
      }),
      resolveReportFallbackProviderModel: () => ({
        provider: 'codex',
        model: 'gpt-5.1-mini',
      }),
      updatePersonaSession: () => {},
      resolveStepProviderModel: () => ({
        provider: 'opencode',
        model: 'qwen3-coder-next',
        providerSource: 'step',
        modelSource: 'step',
      }),
    };
  }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'takt-report-provider-info-'));
    capturedProviderInfo.length = 0;
    capturedOutcomes.length = 0;
    vi.resetAllMocks();
  });

  afterEach(() => {
    if (existsSync(tmpRoot)) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('preserves provider and model source attributes for normal report attempts', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createProviderInfoStep('review.md');
    const ctx = createProviderInfoContext(reportDir);
    queueRunAgentResponses([{
      persona: 'reviewer',
      status: 'done',
      content: '# Report\nOK',
      timestamp: new Date('2026-06-28T00:00:00Z'),
      sessionId: 'session-resume-2',
    }]);

    await runReportPhase(step, 1, ctx);

    expect(readFileSync(join(reportDir, 'review.md'), 'utf-8')).toContain('OK');
    expect(capturedProviderInfo[0]).toEqual({
      provider: 'opencode',
      model: 'qwen3-coder-next',
      providerSource: 'step',
      modelSource: 'step',
    });
  });

  it('records the configured fallback provider for fallback attempts', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createProviderInfoStep('fallback.md');
    const ctx = createProviderInfoContext(reportDir);
    queueRunAgentResponses([
      {
        persona: 'reviewer',
        status: 'done',
        content: ' ',
        timestamp: new Date('2026-06-28T00:00:00Z'),
      },
      {
        persona: 'reviewer',
        status: 'done',
        content: '\n',
        timestamp: new Date('2026-06-28T00:00:01Z'),
      },
      {
        persona: 'reviewer',
        status: 'done',
        content: '# Report\nFallback OK',
        timestamp: new Date('2026-06-28T00:00:02Z'),
      },
    ]);

    await runReportPhase(step, 1, ctx);

    expect(readFileSync(join(reportDir, 'fallback.md'), 'utf-8')).toContain('Fallback OK');
    expect(capturedProviderInfo[2]).toEqual({
      provider: 'codex',
      model: 'gpt-5.1-mini',
    });
  });

  it('records empty report output as an error outcome before fallback succeeds', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createProviderInfoStep('fallback-empty-outcome.md');
    const ctx = createProviderInfoContext(reportDir);
    queueRunAgentResponses([
      {
        persona: 'reviewer',
        status: 'done',
        content: '',
        timestamp: new Date('2026-06-28T00:00:00Z'),
      },
      {
        persona: 'reviewer',
        status: 'done',
        content: '# Report\nFallback OK',
        timestamp: new Date('2026-06-28T00:00:01Z'),
      },
    ]);

    await runReportPhase(step, 1, ctx);

    expect(readFileSync(join(reportDir, 'fallback-empty-outcome.md'), 'utf-8'))
      .toContain('Fallback OK');
    expect(capturedOutcomes[0]).toMatchObject({
      status: 'error',
      content: '',
      error: 'Report output is empty',
    });
  });

  it('attaches only the redacted provider error to observability outcomes before fallback succeeds', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createProviderInfoStep('fallback-redacted.md');
    const ctx = createProviderInfoContext(reportDir);
    queueRunAgentResponses([
      {
        persona: 'reviewer',
        status: 'done',
        content: ' ',
        timestamp: new Date('2026-06-28T00:00:00Z'),
      },
      {
        persona: 'reviewer',
        status: 'error',
        content: 'SECRET_TOKEN=retry-content',
        error: 'SECRET_TOKEN=retry-error',
        timestamp: new Date('2026-06-28T00:00:01Z'),
      },
      {
        persona: 'reviewer',
        status: 'done',
        content: '# Report\nFallback OK',
        timestamp: new Date('2026-06-28T00:00:02Z'),
      },
    ]);

    await runReportPhase(step, 1, ctx);

    expect(readFileSync(join(reportDir, 'fallback-redacted.md'), 'utf-8'))
      .toContain('Fallback OK');
    expect(JSON.stringify(capturedOutcomes)).not.toContain('retry-content');
    expect(JSON.stringify(capturedOutcomes)).not.toContain('retry-error');
    expect(capturedOutcomes[1]).toMatchObject({
      status: 'error',
      content: '',
      error: 'Report phase provider returned status "error": SECRET_TOKEN=[REDACTED]',
    });
  });

  it('keeps normal report source attributes when the step provider matches the configured fallback provider', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createProviderInfoStep('same-provider.md');
    const ctx = createProviderInfoContext(reportDir);
    ctx.buildResumeOptions = (_step, sessionId, overrides) => ({
      cwd: reportDir,
      resolvedProvider: 'claude',
      resolvedModel: 'claude-opus-4',
      sessionId,
      maxTurns: overrides.maxTurns,
    });
    ctx.resolveStepProviderModel = () => ({
      provider: 'claude',
      model: 'claude-opus-4',
      providerSource: 'step',
      modelSource: 'step',
    });
    queueRunAgentResponses([{
      persona: 'reviewer',
      status: 'done',
      content: '# Report\nSame provider OK',
      timestamp: new Date('2026-06-28T00:00:00Z'),
    }]);

    await runReportPhase(step, 1, ctx);

    expect(readFileSync(join(reportDir, 'same-provider.md'), 'utf-8'))
      .toContain('Same provider OK');
    expect(capturedProviderInfo[0]).toEqual({
      provider: 'claude',
      model: 'claude-opus-4',
      providerSource: 'step',
      modelSource: 'step',
    });
  });
});
