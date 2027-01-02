import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { runReportPhase, type ReportPhaseRunnerContext } from '../core/workflow/phase-runner.js';
import { writeReportFile } from '../core/workflow/report-writer.js';
import type { WorkflowStep } from '../core/models/types.js';
import type { RunAgentOptions } from '../agents/runner.js';
import { sanitizeLoopAnalysisReportForPublication } from '../features/tasks/execute/loopAnalysisReportPublication.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

import { runAgent } from '../agents/runner.js';
import type { AgentResponse } from '../core/models/types.js';

function writerHistoryPaths(reportDir: string, fileName: string): string[] {
  const targetPath = join(reportDir, fileName);
  const streamId = createHash('sha256')
    .update(['filesystem-report', resolve(targetPath)].join('\0'))
    .digest('hex');
  const historyDir = join(
    reportDir,
    '.takt-report-internal',
    'history',
    streamId,
    'writer',
  );
  return readdirSync(historyDir).map((name) => join(historyDir, name)).sort();
}

function createStep(fileName: string): WorkflowStep {
  return {
    name: 'reviewers',
    personaDisplayName: 'Reviewers',
    instruction: 'review',
    passPreviousResponse: false,
    outputContracts: [{ name: fileName, format: 'markdown' }],
  };
}

function createContext(
  reportDir: string,
  options: {
    lastResponse?: string;
    initialSessionId?: string | null;
    onBuildResumeOptions?: (overrides: Pick<RunAgentOptions, 'maxTurns'>) => void;
    primaryProvider?: 'claude' | 'codex' | 'opencode' | 'mock';
    fallbackProvider?: 'claude' | 'codex' | 'opencode' | 'mock';
    reportContentSanitizer?: (content: string) => string;
  } = {},
): ReportPhaseRunnerContext {
  const currentLastResponse = options.lastResponse ?? 'Phase 1 result';
  let currentSessionId = options.initialSessionId === undefined
    ? 'session-1'
    : options.initialSessionId ?? undefined;
  const primaryProvider = options.primaryProvider ?? 'opencode';
  const fallbackProvider = options.fallbackProvider ?? 'claude';
  const context: ReportPhaseRunnerContext = {
    cwd: reportDir,
    reportDir,
    workflowName: 'report-history',
    lastResponse: currentLastResponse,
    reportContentSanitizer: options.reportContentSanitizer,
    resolveSessionKey: (step) => step.persona ?? step.name,
    getSessionId: (_persona: string) => currentSessionId,
    buildResumeOptions: (
      _step,
      sessionId,
      overrides,
    ) => {
      options.onBuildResumeOptions?.(overrides);
      return { cwd: reportDir, sessionId, resolvedProvider: primaryProvider, maxTurns: overrides.maxTurns };
    },
    buildNewSessionReportOptions: (
      _step,
      _overrides,
    ) => ({ cwd: reportDir, resolvedProvider: primaryProvider }),
    buildFallbackReportOptions: (
      _step,
      failedPrimaryOptions,
      _overrides,
    ) => {
      if (failedPrimaryOptions.resolvedProvider !== 'opencode' || fallbackProvider === failedPrimaryOptions.resolvedProvider) {
        return undefined;
      }

      return { cwd: reportDir, resolvedProvider: fallbackProvider, allowedTools: [], sessionId: undefined };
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
      model: undefined,
    }),
    resolveStepProviderModel: (_step) => ({
      provider: primaryProvider,
      model: undefined,
    }),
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

describe('runReportPhase report history behavior', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'takt-report-history-'));
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (existsSync(tmpRoot)) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('should overwrite report file and save versioned copy in the same report directory', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('05-architect-review.md');
    const ctx = createContext(reportDir);
    queueRunAgentResponses([
      {
        persona: 'reviewers',
        status: 'done',
        content: 'First review result',
        timestamp: new Date('2026-02-10T06:11:43Z'),
        sessionId: 'session-2',
      },
      {
        persona: 'reviewers',
        status: 'done',
        content: 'Second review result',
        timestamp: new Date('2026-02-10T06:14:37Z'),
        sessionId: 'session-3',
      },
    ]);

    // When
    await runReportPhase(step, 1, ctx);
    await runReportPhase(step, 2, ctx);

    // Then
    const latestPath = join(reportDir, '05-architect-review.md');
    const latestContent = readFileSync(latestPath, 'utf-8');
    expect(latestContent).toBe('Second review result');

    const versionedFiles = writerHistoryPaths(reportDir, '05-architect-review.md');
    expect(versionedFiles).toHaveLength(1);
    expect(basename(versionedFiles[0]!)).toMatch(/^05-architect-review\.md\.\d{8}T\d{6}Z$/);

    const archivedContent = readFileSync(versionedFiles[0]!, 'utf-8');
    expect(archivedContent).toBe('First review result');
  });

  it('should sanitize loop analysis content before saving the report file and its history', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('loop-analysis.md');
    const reportContent = [
      '# Loop analysis',
      'api_key=loop-analysis-secret',
      'credentials=opaque-credential',
      'Runner name: private-runner-7',
      'Contact: jane@example.com',
      'Evidence: C:/Users/jane/project/.takt/runs/run-1/logs/session.jsonl',
      'Windows evidence: C:\\Users\\jane\\project\\.takt\\runs\\run-1\\logs\\session.jsonl',
    ].join('\n');
    const ctx = createContext(reportDir, {
      reportContentSanitizer: sanitizeLoopAnalysisReportForPublication,
    });
    queueRunAgentResponses([{
      persona: 'reviewers',
      status: 'done',
      content: reportContent,
      timestamp: new Date('2026-02-10T06:11:43Z'),
      sessionId: 'session-2',
    }]);

    await runReportPhase(step, 1, ctx);

    const persistedContent = readFileSync(join(reportDir, 'loop-analysis.md'), 'utf-8');
    expect(persistedContent).not.toMatch(
      /loop-analysis-secret|opaque-credential|private-runner-7|jane@example\.com|C:\/Users\/jane|C:\\Users\\jane/,
    );
    expect(persistedContent).toContain('[REDACTED]');
    expect(persistedContent).toContain('[PII]');
    expect(persistedContent).toContain('[path]');
  });

  it('should sanitize an existing report before moving it to loop analysis history', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('loop-analysis.md');
    const priorReport = 'token=prior-secret\nEvidence: C:/Users/jane/private/report.md\nWindows: C:\\Users\\jane\\private\\report.md';
    writeReportFile(reportDir, 'loop-analysis.md', priorReport);
    const ctx = createContext(reportDir, {
      reportContentSanitizer: sanitizeLoopAnalysisReportForPublication,
    });
    queueRunAgentResponses([{
      persona: 'reviewers',
      status: 'done',
      content: '# New loop analysis',
      timestamp: new Date('2026-02-10T06:11:43Z'),
      sessionId: 'session-2',
    }]);

    await runReportPhase(step, 1, ctx);

    const historyFiles = writerHistoryPaths(reportDir, 'loop-analysis.md');
    expect(historyFiles).toHaveLength(1);
    expect(readFileSync(historyFiles[0]!, 'utf-8')).not.toMatch(/prior-secret|C:\/Users\/jane|C:\\Users\\jane/);
  });

  it('should add sequence suffix when history file name collides in the same second', async () => {
    // Given
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-10T06:11:43Z'));

    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('06-qa-review.md');
    const ctx = createContext(reportDir);
    queueRunAgentResponses([
      {
        persona: 'reviewers',
        status: 'done',
        content: 'v1',
        timestamp: new Date('2026-02-10T06:11:43Z'),
        sessionId: 'session-2',
      },
      {
        persona: 'reviewers',
        status: 'done',
        content: 'v2',
        timestamp: new Date('2026-02-10T06:11:43Z'),
        sessionId: 'session-3',
      },
      {
        persona: 'reviewers',
        status: 'done',
        content: 'v3',
        timestamp: new Date('2026-02-10T06:11:43Z'),
        sessionId: 'session-4',
      },
    ]);

    // When
    await runReportPhase(step, 1, ctx);
    await runReportPhase(step, 2, ctx);
    await runReportPhase(step, 3, ctx);

    // Then
    const versionedFiles = writerHistoryPaths(reportDir, '06-qa-review.md')
      .map((path) => basename(path));
    expect(versionedFiles).toEqual([
      '06-qa-review.md.20260210T061143Z',
      '06-qa-review.md.20260210T061143Z.1',
    ]);
  });

  it('should build report resume options with maxTurns override only', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('07-permissions-check.md');
    const capturedOverrides: Array<Pick<RunAgentOptions, 'maxTurns'>> = [];
    const ctx = createContext(reportDir, {
      onBuildResumeOptions: (overrides) => {
        capturedOverrides.push(overrides);
      },
    });
    queueRunAgentResponses([{
      persona: 'reviewers',
      status: 'done',
      content: 'Permission-based report execution',
      timestamp: new Date('2026-02-10T06:21:17Z'),
      sessionId: 'session-2',
    }]);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(capturedOverrides).toEqual([{ maxTurns: 3 }]);
  });

  it('should only build fallback options when the resolved primary provider is opencode', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('07-opencode-fallback-contract.md');
    const ctx = createContext(reportDir, {
      primaryProvider: 'claude',
    });
    const resolvedPrimaryProviders: Array<string | undefined> = [];
    const fallbackPrimaryProviders: Array<string | undefined> = [];
    const originalBuildNewSessionReportOptions = ctx.buildNewSessionReportOptions;
    const originalBuildFallbackReportOptions = ctx.buildFallbackReportOptions;
    ctx.buildNewSessionReportOptions = (currentStep, overrides) => {
      const options = originalBuildNewSessionReportOptions(currentStep, overrides);
      resolvedPrimaryProviders.push(options.resolvedProvider);
      return options;
    };
    ctx.buildFallbackReportOptions = (currentStep, failedPrimaryOptions, overrides) => {
      fallbackPrimaryProviders.push(failedPrimaryOptions.resolvedProvider);
      return originalBuildFallbackReportOptions(currentStep, failedPrimaryOptions, overrides);
    };
    queueRunAgentResponses([
      {
        persona: 'reviewers',
        status: 'error',
        content: 'primary failed',
        timestamp: new Date('2026-02-10T06:22:17Z'),
        error: 'primary failed',
      },
      {
        persona: 'reviewers',
        status: 'error',
        content: 'retry failed',
        timestamp: new Date('2026-02-10T06:22:18Z'),
        error: 'retry failed',
      },
    ]);

    // When / Then
    await expect(runReportPhase(step, 1, ctx)).rejects.toThrow('Report phase failed for 07-opencode-fallback-contract.md');
    expect(resolvedPrimaryProviders).toEqual(['claude']);
    expect(fallbackPrimaryProviders).toEqual(['claude']);
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
  });

  it('should resume the next report file with the updated sessionId returned by the previous report file', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step: WorkflowStep = {
      name: 'reviewers',
      personaDisplayName: 'Reviewers',
      instruction: 'review',
      passPreviousResponse: false,
      outputContracts: [{ name: 'first.md', format: 'markdown' }, { name: 'second.md', format: 'markdown' }],
    };
    const resumedSessionIds: string[] = [];
    const ctx = createContext(reportDir);
    const originalBuildResumeOptions = ctx.buildResumeOptions;
    ctx.buildResumeOptions = (step, sessionId, overrides) => {
      resumedSessionIds.push(sessionId);
      return originalBuildResumeOptions(step, sessionId, overrides);
    };
    queueRunAgentResponses([
      {
        persona: 'reviewers',
        status: 'done',
        content: 'first report',
        timestamp: new Date('2026-02-10T06:21:17Z'),
        sessionId: 'session-2',
      },
      {
        persona: 'reviewers',
        status: 'done',
        content: 'second report',
        timestamp: new Date('2026-02-10T06:22:17Z'),
        sessionId: 'session-3',
      },
    ]);

    // When
    await runReportPhase(step, 1, ctx);

    // Then
    expect(resumedSessionIds).toEqual(['session-1', 'session-2']);
  });

  it('should resume report phase with an opaque claude headless sessionId', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('08-headless-review.md');
    const resumedSessionIds: string[] = [];
    const ctx = createContext(reportDir);
    const originalBuildResumeOptions = ctx.buildResumeOptions;
    ctx.buildResumeOptions = (step, sessionId, overrides) => {
      resumedSessionIds.push(sessionId);
      return originalBuildResumeOptions(step, sessionId, overrides);
    };
    queueRunAgentResponses([
      {
        persona: 'reviewers',
        status: 'done',
        content: 'Headless first report',
        timestamp: new Date('2026-02-10T06:25:17Z'),
        sessionId: 'claude-headless-session-token',
      },
      {
        persona: 'reviewers',
        status: 'done',
        content: 'Headless second report',
        timestamp: new Date('2026-02-10T06:26:17Z'),
        sessionId: 'claude-headless-session-token-2',
      },
    ]);

    // When
    await runReportPhase(step, 1, ctx);
    await runReportPhase(step, 2, ctx);

    // Then
    expect(resumedSessionIds).toEqual(['session-1', 'claude-headless-session-token']);
  });

  it('should archive the previous report when repeated team_leader-style runs start without a root session', async () => {
    // Given
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('09-team-leader-report.md');
    const firstRunContext = createContext(reportDir, {
      lastResponse: 'First aggregated output',
      initialSessionId: null,
    });
    const secondRunContext = createContext(reportDir, {
      lastResponse: 'Second aggregated output',
      initialSessionId: null,
    });
    queueRunAgentResponses([
      {
        persona: 'reviewers',
        status: 'done',
        content: 'First report from new session',
        timestamp: new Date('2026-02-10T06:30:17Z'),
        sessionId: 'team-leader-report-session-1',
      },
      {
        persona: 'reviewers',
        status: 'done',
        content: 'Second report from new session',
        timestamp: new Date('2026-02-10T06:31:17Z'),
        sessionId: 'team-leader-report-session-2',
      },
    ]);

    // When
    await runReportPhase(step, 1, firstRunContext);
    await runReportPhase(step, 2, secondRunContext);

    // Then
    const latestPath = join(reportDir, '09-team-leader-report.md');
    expect(readFileSync(latestPath, 'utf-8')).toBe('Second report from new session');

    const versionedFiles = writerHistoryPaths(reportDir, '09-team-leader-report.md');
    expect(versionedFiles).toHaveLength(1);

    const archivedContent = readFileSync(versionedFiles[0]!, 'utf-8');
    expect(archivedContent).toBe('First report from new session');
  });

  it('uses the saved Phase 1 result to start a full report request when an old session key is unavailable', async () => {
    const reportDir = join(tmpRoot, '.takt', 'runs', 'sample-run', 'reports');
    const step = createStep('review.md');
    const ctx = createContext(reportDir, { lastResponse: 'Saved Phase 1 finding', initialSessionId: null, primaryProvider: 'codex' });
    queueRunAgentResponses([{
      persona: 'reviewers', status: 'done', content: 'Report from new session',
      sessionId: 'new-codex-session', timestamp: new Date(),
    }]);

    await runReportPhase(step, 1, ctx);

    const [, instruction, options] = vi.mocked(runAgent).mock.calls[0]!;
    expect(options?.sessionId).toBeUndefined();
    expect(instruction).toContain('Saved Phase 1 finding');
    expect(instruction).toContain('review.md');
    expect(readFileSync(join(reportDir, 'review.md'), 'utf-8')).toBe('Report from new session');
  });
});
