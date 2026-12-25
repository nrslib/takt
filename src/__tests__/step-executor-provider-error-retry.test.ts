import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentResponse, WorkflowConfig, WorkflowState } from '../core/models/index.js';
import { buildRunPaths, type RunPaths } from '../core/workflow/run/run-paths.js';
import { StepExecutor, type StepExecutorDeps } from '../core/workflow/engine/StepExecutor.js';
import { createStructuredOutputNormalizerRegistry } from '../core/workflow/engine/structured-output-normalizer.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { loadPersonaSessions, savePersonaSessions, updatePersonaSession } from '../infra/config/index.js';
import { normalizeRule } from '../infra/config/loaders/workflowRuleNormalizer.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';
import { DebugLogger } from '../shared/utils/debug.js';
import { parseNdjsonRecordWithPath } from '../infra/fs/index.js';
import { SessionLogger } from '../features/tasks/execute/sessionLogger.js';
import { makeStep } from './test-helpers.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

vi.mock('../agents/structured-caller/transport.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agents/structured-caller/transport.js')>(),
  executeStructuredTextAgent: vi.fn(),
}));

import { runAgent } from '../agents/runner.js';
import { executeStructuredTextAgent, StructuredAgentResponseError } from '../agents/structured-caller/transport.js';

const PARSE_ERROR_MESSAGE = 'provider stream parse error: Failed to parse item: invalid stdout line';

function makeState(): WorkflowState {
  return {
    workflowName: 'test-workflow',
    currentStep: 'review',
    iteration: 1,
    stepOutputs: new Map(),
    structuredOutputs: new Map(),
    systemContexts: new Map(),
    effectResults: new Map(),
    userInputs: [],
    personaSessions: new Map(),
    stepIterations: new Map(),
    restoredStepIterationNames: new Set(),
    dynamicParallelSelections: new Map(),
    dynamicFacetSelections: new Map(),
    status: 'running',
  };
}

function makeParseErrorResponse(): AgentResponse {
  return {
    persona: 'reviewer',
    status: 'error',
    content: '',
    error: PARSE_ERROR_MESSAGE,
    failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR,
    timestamp: new Date('2026-09-17T00:00:00.000Z'),
  };
}

function queueAgentResponse(response: AgentResponse): void {
  vi.mocked(runAgent).mockImplementationOnce(async (_persona, instruction, options) => {
    options.onPromptResolved?.({
      systemPrompt: 'system prompt',
      userInstruction: instruction,
    });
    return response;
  });
}

function makeNormalDeps(cwd: string, runPaths: RunPaths): StepExecutorDeps {
  return {
    optionsBuilder: {
      buildProgressNotesRequest: vi.fn(),
      buildAgentOptions: vi.fn().mockReturnValue({
        cwd,
        projectCwd: cwd,
        resolvedProvider: 'opencode',
        resolvedModel: 'opencode/big-pickle',
        sessionId: 'session-1',
      }),
      buildPhaseRunnerContext: vi.fn().mockReturnValue({ childProcessEnv: undefined }),
      resolveStepProviderModel: vi.fn().mockReturnValue({
        provider: 'opencode',
        model: 'opencode/big-pickle',
      }),
    } as unknown as StepExecutorDeps['optionsBuilder'],
    getCwd: () => cwd,
    getProjectCwd: () => cwd,
    getReportDir: () => '.takt/runs/test-run/reports',
    getRunPaths: () => runPaths,
    getFailureDir: () => join(runPaths.runRootAbs, 'failures'),
    getLanguage: () => undefined,
    getInteractive: () => false,
    getWorkflowSteps: () => [{ name: 'review' }],
    getWorkflowName: () => 'test-workflow',
    getTask: () => 'task',
    getWorkflowRules: () => undefined,
    getInheritedReportInputs: () => undefined,
    resolveDeclaredReportInputs: () => undefined,
    getRetryNote: () => undefined,
    getReviewScope: () => ({ kind: 'not_a_git_repository' } as const),
    structuredOutputNormalizers: createStructuredOutputNormalizerRegistry([]),
    emitEvent: vi.fn(),
    recordSynthesizedAgentUsage: vi.fn(),
    getRunId: () => 'test-run',
    getRunPathNamespace: () => [],
    companionEnabled: false,
    companionReviewMode: 'completion',
    executionProvider: 'opencode',
    executionModel: 'opencode/big-pickle',
  };
}

describe('StepExecutor provider error fresh retry', () => {
  let cwd: string;
  let runPaths: RunPaths;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'step-executor-provider-error-retry-'));
    runPaths = buildRunPaths(cwd, 'test-run');
    mkdirSync(runPaths.contextPreviousResponsesAbs, { recursive: true });
    vi.clearAllMocks();
    vi.mocked(runAgent).mockReset();
    vi.mocked(executeStructuredTextAgent).mockReset();
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('includes recovery information for an internal fresh step that bypasses runAgent', async () => {
    const step = makeStep({ name: 'monitor', instruction: 'Inspect the current task', internalFreshSession: true });
    const prompts: string[] = [];
    vi.mocked(executeStructuredTextAgent).mockImplementation(async (instruction, options) => {
      prompts.push(instruction);
      options.onPromptResolved?.({ systemPrompt: 'system', userInstruction: instruction });
      if (prompts.length === 1) {
        options.onStream?.({ type: 'tool_use', data: { id: 'read-1', tool: 'Read File', input: {} } });
        throw new StructuredAgentResponseError('internal provider failed', {
          persona: 'monitor', status: 'error', content: '', error: 'internal provider failed', timestamp: new Date(0),
        });
      }
      return { persona: 'monitor', status: 'done', content: 'Monitor complete', sessionId: 'unused-session', timestamp: new Date(0) };
    });

    const result = await new StepExecutor(makeNormalDeps(cwd, runPaths))
      .runNormalStep(step, makeState(), 'task', 5, vi.fn());

    expect(runAgent).not.toHaveBeenCalled();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('internal provider failed');
    expect(prompts[1]).toMatch(/Read File[\s\S]*?tool_use[^\d\n]*1/);
    expect(prompts[1]).toMatch(/progress notes[^\n]*(?:absent|unavailable|none|no\b|missing)/i);
    expect(result.response).toMatchObject({ status: 'done', content: 'Monitor complete' });
    expect(result.response.sessionId).toBeUndefined();
  });

  it('retries a normal step once in a fresh session after a provider stream parse error', async () => {
    const step = makeStep({
      name: 'review',
      persona: 'reviewer',
      personaDisplayName: 'reviewer',
      instruction: 'Review',
    });
    const sessionKey = '["reviewer","opencode","opencode/big-pickle"]';
    const state = makeState();
    state.personaSessions.set(sessionKey, 'session-1');
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) state.personaSessions.delete(key);
      else state.personaSessions.set(key, sessionId);
    });
    queueAgentResponse(makeParseErrorResponse());
    queueAgentResponse({
      persona: 'reviewer',
      status: 'done',
      content: 'approved',
      sessionId: 'session-fresh',
      timestamp: new Date('2026-09-17T00:00:00.000Z'),
    });

    const result = await new StepExecutor(makeNormalDeps(cwd, runPaths))
      .runNormalStep(step, state, 'task', 5, updatePersonaSession);

    expect(result.response.status).toBe('done');
    expect(result.response.content).toBe('approved');
    expect(vi.mocked(runAgent).mock.calls.map((call) => call[2].sessionId)).toEqual([
      'session-1',
      undefined,
    ]);
    expect(updatePersonaSession).toHaveBeenNthCalledWith(1, sessionKey, undefined);
    expect(updatePersonaSession).toHaveBeenLastCalledWith(sessionKey, 'session-fresh');
    expect(state.personaSessions.get(sessionKey)).toBe('session-fresh');
  });
});

describe('WorkflowEngine provider error fresh retry', () => {
  let projectCwd: string;

  beforeEach(() => {
    projectCwd = mkdtempSync(join(tmpdir(), 'engine-provider-error-retry-'));
    vi.clearAllMocks();
    vi.mocked(runAgent).mockReset();
  });

  afterEach(() => {
    rmSync(projectCwd, { recursive: true, force: true });
  });

  it('does not persist or reuse a session refused at the Phase 1 execution limit', async () => {
    const step = makeStep({
      name: 'review', persona: 'reviewer', provider: 'mock', model: 'test', session: 'continue',
      instruction: 'Review', rules: [normalizeRule({ condition: 'when(true)', next: 'COMPLETE' })],
    });
    const sessionKey = '["reviewer","mock","test"]';
    const sessionId = 'persisted-session';
    const config: WorkflowConfig = { name: 'refusal-at-limit', initialStep: 'review', maxSteps: 1, steps: [step] };
    const createEngine = (reportDirName: string) => new WorkflowEngine(config, projectCwd, 'Review', {
      projectCwd,
      provider: 'mock',
      model: 'test',
      initialSessions: loadPersonaSessions(projectCwd, 'mock'),
      onSessionUpdate: (key, id) => updatePersonaSession(projectCwd, key, id, 'mock'),
      reportDirName,
    });
    savePersonaSessions(projectCwd, { [sessionKey]: sessionId }, 'mock');
    const engine = createEngine('refusal-at-limit');
    const abort = vi.fn();
    engine.once('workflow:abort', abort);
    const approved: AgentResponse = { persona: 'reviewer', status: 'done', content: 'approved', timestamp: new Date(0) };
    queueAgentResponse({ ...approved, content: '' });
    queueAgentResponse({ ...approved, content: '' });
    queueAgentResponse({
      ...makeParseErrorResponse(),
      error: 'resume refused',
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
    });

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(abort).toHaveBeenCalledWith(expect.anything(), expect.any(String), 'step_error', expect.anything());
    expect(vi.mocked(runAgent).mock.calls.map((call) => call[2].sessionId)).toEqual([sessionId, sessionId, sessionId]);
    expect(state.stepOutputs.get('review')).toMatchObject({ status: 'error' });
    expect(state.stepOutputs.get('review')).not.toHaveProperty('sessionId');
    expect(state.personaSessions.has(sessionKey)).toBe(false);
    expect(loadPersonaSessions(projectCwd, 'mock')).toEqual({});

    queueAgentResponse(approved);
    const nextState = await createEngine('after-refusal-at-limit').run();

    expect(vi.mocked(runAgent).mock.calls.slice(3).map((call) => call[2].sessionId)).toEqual([undefined]);
    expect(nextState.status).toBe('completed');
  });

  it.each(['session-fresh', undefined])('continues the workflow after resume refusal with fresh session id %s', async (freshSessionId) => {
    const step = makeStep({
      name: 'review', persona: 'reviewer', provider: 'mock', model: 'test', session: 'continue',
      instruction: 'Review the task', rules: [normalizeRule({ condition: 'when(true)', next: 'COMPLETE' })],
    });
    const sessionKey = '["reviewer","mock","test"]';
    const config: WorkflowConfig = { name: 'resume-refusal', initialStep: 'review', maxSteps: 1, steps: [step] };
    const engine = new WorkflowEngine(config, projectCwd, 'Review', {
      projectCwd, provider: 'mock', model: 'test', initialSessions: { [sessionKey]: 'persisted-session' },
      reportDirName: 'resume-refusal',
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    queueAgentResponse({ ...makeParseErrorResponse(), error: 'resume refused',
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED });
    vi.mocked(runAgent).mockImplementationOnce(async (_persona, instruction, options) => {
      expect(engine.getState().personaSessions.has(sessionKey)).toBe(false);
      options.onPromptResolved?.({ systemPrompt: 'system', userInstruction: instruction });
      return { persona: 'reviewer', status: 'done', content: 'approved',
        sessionId: freshSessionId, timestamp: new Date(0) };
    });

    try {
      const state = await engine.run();

      expect(state.status).toBe('completed');
      expect(abort).not.toHaveBeenCalled();
      expect(vi.mocked(runAgent).mock.calls.map((call) => call[2].sessionId))
        .toEqual(['persisted-session', undefined]);
      expect(state.personaSessions.get(sessionKey)).toBe(freshSessionId);
      expect(state.stepOutputs.get('review')).toMatchObject({ status: 'done', content: 'approved' });
    } finally { engine.removeAllListeners(); }
  });

  it('aborts with an error when the one fresh retry after resume refusal fails', async () => {
    const step = makeStep({
      name: 'review', persona: 'reviewer', provider: 'mock', model: 'test', session: 'continue', instruction: 'Review',
      rules: [normalizeRule({ condition: 'when(true)', next: 'COMPLETE' })],
    });
    const sessionKey = '["reviewer","mock","test"]';
    const engine = new WorkflowEngine({ name: 'resume-refusal', initialStep: 'review', maxSteps: 1, steps: [step] },
      projectCwd, 'Review', { projectCwd, provider: 'mock', model: 'test', reportDirName: 'refusal-failure',
        initialSessions: { [sessionKey]: 'persisted-session' } });
    queueAgentResponse({ ...makeParseErrorResponse(), error: 'resume refused',
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED });
    queueAgentResponse(makeParseErrorResponse());
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    const writeLog = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
    const sessionLogPath = join(projectCwd, 'session.jsonl');
    const sessionLogger = new SessionLogger(sessionLogPath, false);
    engine.on('phase:start', (step, phase, name, instruction, prompt, id, iteration, stack) => {
      sessionLogger.onPhaseStart(step, phase, name, instruction, prompt, stack, id, iteration);
    });
    engine.on('phase:complete', (step, phase, name, content, status, error, id, iteration, stack) => {
      sessionLogger.onPhaseComplete(step, phase, name, content, status, error, stack, id, iteration);
    });

    try {
      const state = await engine.run();

      expect(state.status).toBe('aborted');
      expect(abort).toHaveBeenCalledWith(expect.anything(), expect.any(String), 'step_error', expect.anything());
      expect(runAgent).toHaveBeenCalledTimes(2);
      expect(state.personaSessions.has(sessionKey)).toBe(false);
      expect(state.stepOutputs.get('review')?.status).toBe('error');
      expect(writeLog).toHaveBeenCalledWith('INFO', 'phase1-recovery', expect.any(String), expect.objectContaining({
        step: 'review', attempt: 2, reason: 'resume_refusal_fresh',
        failureReason: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
      }));
      expect(writeLog).toHaveBeenCalledWith('WARN', 'phase1-recovery', expect.any(String), expect.objectContaining({
        step: 'review', attempt: 2, failureReason: AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR,
      }));
      const savedRecords = readFileSync(sessionLogPath, 'utf8').trim().split('\n')
        .map((line) => parseNdjsonRecordWithPath(line, sessionLogPath));
      const starts = savedRecords.filter((record) => record.type === 'phase_start');
      const completions = savedRecords.filter((record) => record.type === 'phase_complete');
      expect(starts.map(({ step, phaseExecutionId }) => ({ step, phaseExecutionId }))).toEqual([
        { step: 'review', phaseExecutionId: 'review:1:1:1' },
        { step: 'review', phaseExecutionId: 'review:1:1:2' },
      ]);
      expect(completions.map(({ phaseExecutionId, status, error }) => ({ phaseExecutionId, status, error }))).toEqual([
        { phaseExecutionId: 'review:1:1:1', status: 'error', error: 'resume refused' },
        { phaseExecutionId: 'review:1:1:2', status: 'error', error: PARSE_ERROR_MESSAGE },
      ]);
    } finally { engine.removeAllListeners(); writeLog.mockRestore(); }
  });

  it('aborts as step_error when a normal step fails with a parse error twice in a row', async () => {
    const config: WorkflowConfig = {
      name: 'provider-error-retry',
      description: 'provider error fresh retry test',
      initialStep: 'work',
      maxSteps: 1,
      steps: [{
        name: 'work',
        persona: 'coder',
        personaDisplayName: 'Coder',
        instruction: 'Execute the task',
        provider: 'mock',
        rules: [normalizeRule({ condition: 'done', next: 'COMPLETE' })],
      }],
    };
    const engine = new WorkflowEngine(
      config,
      projectCwd,
      'Trigger a provider parse failure',
      {
        projectCwd,
        provider: 'mock',
        reportDirName: 'provider-error-retry',
      },
    );
    let abortKind: string | undefined;
    engine.on('workflow:abort', (_state, _reason, kind) => {
      abortKind = kind;
    });
    queueAgentResponse(makeParseErrorResponse());
    queueAgentResponse(makeParseErrorResponse());

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(abortKind).toBe('step_error');
    expect(vi.mocked(runAgent).mock.calls.map((call) => call[2].sessionId)).toEqual([
      undefined,
      undefined,
    ]);
  });
});
