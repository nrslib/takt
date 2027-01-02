import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trace } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentResponse, WorkflowConfig, WorkflowState } from '../core/models/index.js';
import { buildRunPaths, type RunPaths } from '../core/workflow/run/run-paths.js';
import { StepExecutor, type StepExecutorDeps } from '../core/workflow/engine/StepExecutor.js';
import { createStructuredOutputNormalizerRegistry } from '../core/workflow/engine/structured-output-normalizer.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { loadPersonaSessions, savePersonaSessions, updatePersonaSession } from '../infra/config/index.js';
import { LiveInterventionFileStore } from '../infra/workflow/live-intervention-store.js';
import { normalizeRule } from '../infra/config/loaders/workflowRuleNormalizer.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';
import { DebugLogger } from '../shared/utils/debug.js';
import { parseNdjsonRecordWithPath } from '../infra/fs/index.js';
import { SessionLogger } from '../features/tasks/execute/sessionLogger.js';
import { sanitizeTextForStorage } from '../features/tasks/execute/traceReportRedaction.js';
import { SessionLogSpanProcessor } from '../infra/observability/sessionLogSpanProcessor.js';
import { UsageEventsSpanProcessor } from '../infra/observability/usageEventsSpanProcessor.js';
import type { PhaseUsageEventLogRecord } from '../core/logging/phaseUsageEvent.js';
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

  it('keeps a live instruction pending until dispatch after the shared session is discarded', async () => {
    const store = new LiveInterventionFileStore(cwd, 'test-run');
    const sessionId = 'session-1';
    let discarded = false;
    const attempts: Array<string | undefined> = [];
    const sent: Array<string | undefined> = [];
    vi.mocked(runAgent).mockImplementation(async (_persona, instruction, options) => {
      attempts.push(options.sessionId);
      options.onPromptResolved?.({ systemPrompt: 'system', userInstruction: instruction });
      if (attempts.length === 2) discarded = true;
      if (attempts.length > 1) expect(store.read().pending).toBe(1);
      options.validateSessionForDispatch?.(options.sessionId);
      sent.push(options.sessionId);
      options.onDispatch?.(options.permissionMode);
      if (attempts.length === 1) await store.issue('Review the changed result');
      return { persona: 'reviewer', status: 'done', content: 'Review done', timestamp: new Date(), sessionId: options.sessionId };
    });

    const result = await new StepExecutor({ ...makeNormalDeps(cwd, runPaths), liveIntervention: store,
      isSessionDiscarded: (_key, id) => id === sessionId && discarded })
      .runNormalStep(makeStep({ name: 'review', persona: 'reviewer', session: 'continue' }), makeState(), 'task', 1, vi.fn());

    expect(result.response.status).toBe('done');
    expect(attempts).toEqual([sessionId, sessionId, undefined]);
    expect(sent).toEqual([sessionId, undefined]);
    expect(store.read()).toMatchObject({ pending: 0, deliveredSameSession: 1 });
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
  const sessionLogProcessor = new SessionLogSpanProcessor();
  const usageEventsProcessor = new UsageEventsSpanProcessor();
  const traceProvider = new BasicTracerProvider({ spanProcessors: [sessionLogProcessor, usageEventsProcessor] });

  beforeAll(() => {
    expect(trace.setGlobalTracerProvider(traceProvider)).toBe(true);
  });

  afterAll(async () => {
    await traceProvider.shutdown();
    trace.disable();
  });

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

  it('discards the requested session before the next step when the refusal reports a different ID', async () => {
    const step = makeStep({
      name: 'review', persona: 'reviewer', provider: 'mock', model: 'test', session: 'continue',
      instruction: 'Review', rules: [normalizeRule({ condition: 'when(true)', next: 'follow-up' })],
    });
    const followUp = makeStep({
      ...step, name: 'follow-up', instruction: 'Follow up',
      rules: [normalizeRule({ condition: 'when(true)', next: 'COMPLETE' })],
    });
    const sessionKey = '["reviewer","mock","test"]';
    const onSessionUpdate = vi.fn();
    const engine = new WorkflowEngine({
      name: 'resume-refusal', initialStep: step.name, maxSteps: 2, steps: [step, followUp],
    }, projectCwd, 'Review', {
      projectCwd, provider: 'mock', model: 'test', reportDirName: 'refusal-different-id',
      initialSessions: { [sessionKey]: 'persisted-session' }, onSessionUpdate,
    });
    queueAgentResponse({
      ...makeParseErrorResponse(), error: 'resume refused', sessionId: 'response-session',
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
    });
    queueAgentResponse({ persona: 'reviewer', status: 'done', content: 'reviewed', timestamp: new Date(0) });
    queueAgentResponse({ persona: 'reviewer', status: 'done', content: 'followed up', timestamp: new Date(0) });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.stepOutputs.get(followUp.name)).toMatchObject({ status: 'done', content: 'followed up' });
    expect(vi.mocked(runAgent).mock.calls.map(([, , options]) => options.sessionId))
      .toEqual(['persisted-session', undefined, undefined]);
    expect(onSessionUpdate).toHaveBeenCalledExactlyOnceWith(sessionKey, undefined);
    expect(state.personaSessions.has(sessionKey)).toBe(false);
  });

  it.each([
    { format: 'bare JSON', content: '{"accepted":true}', valid: true },
    { format: 'a tilde fence', content: '~~~json\n{"accepted":true}\n~~~', valid: false },
    { format: 'an unlabeled fence', content: '```\n{"accepted":true}\n```', valid: false },
    { format: 'an unclosed JSON fence', content: '```json\n{"accepted":true}', valid: false },
    { format: 'a schema mismatch with a fallback available', content: '{"accepted":42}', valid: false, fallback: true },
    { format: 'a schema mismatch without observability', content: '{"accepted":42}', valid: false, fallback: true, observe: false },
  ])('validates the fresh response after resume refusal when its body uses $format', async ({
    content, valid, fallback, observe = true,
  }) => {
    const step = makeStep({
      name: 'review', persona: 'reviewer', provider: 'kiro', session: 'continue',
      instruction: 'Review', rules: [normalizeRule({ condition: 'when(true)', next: 'COMPLETE' })],
      structuredOutput: {
        schemaRef: 'review-result',
        schema: { type: 'object', properties: { accepted: { type: 'boolean' } }, required: ['accepted'] },
      },
    });
    const normalize = vi.fn((value: Record<string, unknown>) => value);
    const structuredOutputNormalizers = createStructuredOutputNormalizerRegistry([{
      supports: (candidate) => candidate.name === step.name,
      normalize,
      buildFailureFallback: fallback ? ({ response, failureReason, validate }) => {
        if (failureReason !== 'schema_error') return undefined;
        const structuredOutput = { accepted: true };
        validate(structuredOutput);
        return { ...response, status: 'done', structuredOutput };
      } : undefined,
    }]);
    const runId = 'refusal-body-validation';
    const sessionLogPath = join(projectCwd, 'session.jsonl');
    const shadowLogPath = join(projectCwd, 'shadow.jsonl');
    const phaseUsageLogPath = join(projectCwd, 'usage.jsonl');
    const unregisterSessionLog = sessionLogProcessor.register({
      runId, shadowLogPath, sanitizedTask: 'Review', workflowName: 'resume-refusal',
    });
    const unregisterUsageEvents = usageEventsProcessor.register({ runId, sessionId: 'usage-session', phaseUsageLogPath });
    const sessionLogger = new SessionLogger(sessionLogPath, false);
    const engine = new WorkflowEngine({
      name: 'resume-refusal', initialStep: step.name, maxSteps: 1, steps: [step],
    }, projectCwd, 'Review', {
      projectCwd, provider: 'kiro', reportDirName: runId, observabilityRunId: runId,
      observability: { enabled: observe, monitor: false, sessionLogExporter: true, usageEventsPhase: true },
      sanitizeObservabilityText: (text) => sanitizeTextForStorage(text, false),
      initialSessions: { '["reviewer","kiro"]': 'persisted-session' }, structuredOutputNormalizers,
    });
    queueAgentResponse({
      ...makeParseErrorResponse(), error: 'resume refused',
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
    });
    queueAgentResponse({ persona: 'reviewer', status: 'done', content, timestamp: new Date(0) });
    const completed = vi.fn();
    engine.on('phase:complete', completed);
    engine.on('phase:start', (step, phase, name, instruction, prompt, id, iteration, stack) => {
      sessionLogger.onPhaseStart(step, phase, name, instruction, prompt, stack, id, iteration);
    });
    engine.on('phase:complete', (step, phase, name, content, status, error, id, iteration, stack) => {
      sessionLogger.onPhaseComplete(step, phase, name, content, status, error, stack, id, iteration);
    });
    const writeLog = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
    try {
      const state = await engine.run();

      expect(vi.mocked(runAgent).mock.calls.map(([, , options]) => options.sessionId))
        .toEqual(['persisted-session', undefined]);
      expect(writeLog).toHaveBeenCalledWith('INFO', 'phase1-recovery', expect.any(String),
        expect.objectContaining({ step: step.name, attempt: 2, reason: 'resume_refusal_fresh' }));
      expect(completed.mock.calls.filter(([, phase]) => phase === 1).map((args) => args[4]))
        .toEqual(['error', valid ? 'done' : 'error']);
      const retryId = 'review:1:1:2';
      const retryCompletions = (logPath: string) => readFileSync(logPath, 'utf8').trim().split('\n')
        .map((line) => parseNdjsonRecordWithPath(line, logPath))
        .filter((record) => record.type === 'phase_complete')
        .filter((record) => record.phaseExecutionId === retryId)
        .map(({ status, error }) => ({ status, error }));
      const canonical = retryCompletions(sessionLogPath);
      expect(canonical).toEqual([{ status: valid ? 'done' : 'error', error: valid ? undefined : expect.stringMatching(/\S/) }]);
      if (observe) {
        expect(retryCompletions(shadowLogPath)).toEqual(canonical);
        const usage = readFileSync(phaseUsageLogPath, 'utf8').trim().split('\n')
          .map((line) => JSON.parse(line) as PhaseUsageEventLogRecord)
          .filter((record) => record.phase_execution_id === retryId);
        expect(usage.map(({ success }) => success)).toEqual([valid]);
      }
      if (valid) {
        expect(state.status).toBe('completed');
        expect(state.structuredOutputs.get(step.name)).toEqual({ accepted: true });
        expect(normalize).toHaveBeenCalledExactlyOnceWith(
          { accepted: true },
          expect.objectContaining({ step: expect.objectContaining({ name: step.name }) }),
        );
        expect(writeLog).not.toHaveBeenCalledWith('WARN', 'phase1-recovery', expect.any(String), expect.anything());
      } else {
        expect(state.status).toBe('aborted');
        expect(writeLog).toHaveBeenCalledWith('WARN', 'phase1-recovery', expect.any(String),
          expect.objectContaining({ step: step.name, attempt: 2, failureReason: expect.stringMatching(/\S/) }));
        expect(state.stepOutputs.get(step.name)?.status).not.toBe('done');
        expect(state.structuredOutputs.has(step.name)).toBe(false);
      }
    } finally {
      engine.removeAllListeners();
      writeLog.mockRestore();
      unregisterUsageEvents();
      unregisterSessionLog();
    }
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
