import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentResponse,
  AgentWorkflowStep,
  DynamicParallelPoolSubStep,
  DynamicParallelSubSteps,
  WorkflowState,
  WorkflowStep,
} from '../core/models/index.js';
import { buildRunPaths, type RunPaths } from '../core/workflow/run/run-paths.js';
import { buildSessionKey } from '../core/workflow/session-key.js';
import type { StepExecutorDeps } from '../core/workflow/engine/StepExecutor.js';
import type { ParallelRunnerDeps } from '../core/workflow/engine/ParallelRunner.js';
import type { Provider, ProviderCompactSessionOptions } from '../infra/providers/types.js';
import type { LiveInterventionChannel } from '../core/workflow/live-intervention/types.js';
import { createStructuredOutputNormalizerRegistry } from '../core/workflow/engine/structured-output-normalizer.js';
import { SessionLogger } from '../features/tasks/execute/sessionLogger.js';
import { buildTraceFromRecords, parseJsonl } from '../features/tasks/execute/traceReportParser.js';
import {
  makeRule,
  makeStep,
  makeWorkflowResumePointEntry,
} from './test-helpers.js';

const { compactSessionMock, compactionWarnMock } = vi.hoisted(() => ({
  compactSessionMock: vi.fn<(options: ProviderCompactSessionOptions) => Promise<void>>(),
  compactionWarnMock: vi.fn(),
}));

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

vi.mock('../core/workflow/engine/session-compaction.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/workflow/engine/session-compaction.js')>();
  const provider: Provider = {
    supportsStructuredOutput: false,
    supportsNativeImageInput: false,
    getRuntimeInstructions: () => null,
    keepsAllowedToolWithoutEdit: () => false,
    setup: vi.fn(),
    compactSession: compactSessionMock,
  };
  return {
    ...actual,
    compactSessionBeforePhase1: ((step, options) => (
      actual.compactSessionBeforePhase1(step, options, {
        getProvider: () => provider,
        warn: compactionWarnMock,
      })
    )) satisfies typeof actual.compactSessionBeforePhase1,
  };
});

vi.mock('../core/workflow/phase-runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/workflow/phase-runner.js')>();
  return {
    ...actual,
    runReportPhase: vi.fn(),
    runStatusJudgmentPhase: vi.fn(),
  };
});

import { runAgent } from '../agents/runner.js';
import { StepExecutor } from '../core/workflow/engine/StepExecutor.js';
import { ParallelRunner } from '../core/workflow/engine/ParallelRunner.js';
import {
  runReportPhase,
  runStatusJudgmentPhase,
} from '../core/workflow/phase-runner.js';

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

function makeDoneResponse(overrides: Partial<AgentResponse> = {}): AgentResponse {
  return {
    persona: 'reviewer',
    status: 'done',
    content: 'approved',
    timestamp: new Date('2026-07-07T00:00:00.000Z'),
    sessionId: 'session-1',
    ...overrides,
  };
}

function makeCompactStep(overrides: Partial<WorkflowStep> = {}): WorkflowStep {
  return makeStep({
    name: 'review',
    persona: 'reviewer',
    personaDisplayName: 'reviewer',
    instruction: 'Review',
    provider: 'opencode',
    model: 'opencode/big-pickle',
    session: 'compact',
    ...overrides,
  } as Partial<WorkflowStep>);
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

function makeParallelDeps(
  cwd: string,
  overrides: Partial<ParallelRunnerDeps> = {},
): ParallelRunnerDeps {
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
      buildProviderStream: vi.fn<ParallelRunnerDeps['optionsBuilder']['buildProviderStream']>(
        (_step, _provider, _model, onStream) => onStream,
      ),
      resolveStepProviderModelBeforeAutoRouting: vi.fn().mockReturnValue({ provider: 'opencode', model: 'opencode/big-pickle' }),
      resolveStepProviderModel: vi.fn().mockReturnValue({ provider: 'opencode', model: 'opencode/big-pickle' }),
    } as unknown as ParallelRunnerDeps['optionsBuilder'],
    stepExecutor: {
      prepareDynamicFacetStep: vi.fn(async (step: AgentWorkflowStep) => step),
      prepareInstruction: vi.fn((step: WorkflowStep) => ({ text: `instruction:${step.name}`, injectedReports: [] })),
      emitStepReports: vi.fn(),
      drainReportFiles: vi.fn(),
      persistPreviousResponseSnapshot: vi.fn(),
      normalizeStructuredOutput: vi.fn((_step: WorkflowStep, response: AgentResponse) => response),
      normalizeStructuredOutputWithDiagnostics: vi.fn((_step: WorkflowStep, response: AgentResponse) => ({ response, invalidDetail: undefined })),
    } as unknown as ParallelRunnerDeps['stepExecutor'],
    engineOptions: { projectCwd: cwd },
    getCwd: () => cwd,
    dynamicParallelSelector: {
      selectParticipants: vi.fn(),
    } as unknown as ParallelRunnerDeps['dynamicParallelSelector'],
    getWorkflowName: () => 'test-workflow',
    getTask: () => 'task',
    getInteractive: () => false,
    observabilityEnabled: false,
    emitEvent: vi.fn(),
    claimStepOccurrence: vi.fn().mockReturnValue(1),
    updateMaxSteps: vi.fn(),
    setActiveResumePoint: vi.fn(),
    getRunId: () => 'test-run',
    runQualityGates: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  };
}

function makeNormalDeps(
  cwd: string,
  runPaths: RunPaths,
  overrides: Partial<StepExecutorDeps> = {},
): StepExecutorDeps {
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
    ...overrides,
  };
}

describe('session compaction Phase 1 wiring', () => {
  let cwd: string;
  let runPaths: RunPaths;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'session-compaction-wiring-'));
    runPaths = buildRunPaths(cwd, 'test-run');
    mkdirSync(runPaths.contextPreviousResponsesAbs, { recursive: true });
    vi.clearAllMocks();
    vi.mocked(runAgent).mockReset();
    compactSessionMock.mockReset().mockResolvedValue(undefined);
    vi.mocked(runReportPhase).mockResolvedValue(undefined);
    vi.mocked(runStatusJudgmentPhase).mockResolvedValue({
      label: 'approved',
      method: 'phase3_tag',
    });
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('Given a normal compact step When Phase 1 runs Then compaction happens before the agent call', async () => {
    const step = makeCompactStep();
    const deps = makeNormalDeps(cwd, runPaths, {
      onPhaseStart: vi.fn(),
      onPhaseComplete: vi.fn(),
      onJudgeStage: vi.fn(),
    });
    queueAgentResponse(makeDoneResponse());

    await new StepExecutor(deps).runNormalStep(step, makeState(), 'task', 5, vi.fn());

    expect(compactSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      cwd, sessionId: 'session-1', model: 'opencode/big-pickle',
    }));
    expect(compactSessionMock.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(runAgent).mock.invocationCallOrder[0]!,
    );
    expect(vi.mocked(runAgent).mock.calls[0]![2].sessionId).toBe('session-1');
  });

  it('Given normal compaction failure When Phase 1 starts Then it drops the failed session and does not execute the agent', async () => {
    const step = makeCompactStep();
    const deps = makeNormalDeps(cwd, runPaths);
    const state = makeState();
    state.personaSessions.set(
      '["reviewer","opencode","opencode/big-pickle"]',
      'session-1',
    );
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) state.personaSessions.delete(key);
      else state.personaSessions.set(key, sessionId);
    });
    compactSessionMock.mockImplementationOnce(async () => {
      throw new Error('compaction failed');
    });

    await expect(new StepExecutor(deps).runNormalStep(
      step, state, 'task', 5, updatePersonaSession,
    )).rejects.toThrow('compaction failed');

    expect(compactSessionMock).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-1' }));
    expect(runAgent).not.toHaveBeenCalled();
    expect(updatePersonaSession).toHaveBeenCalledWith('["reviewer","opencode","opencode/big-pickle"]', undefined);
    expect(state.personaSessions.has('["reviewer","opencode","opencode/big-pickle"]')).toBe(false);
  });



  it('Given report and status phases run When a compact normal step executes Then compaction is still Phase 1 only', async () => {
    const step = makeCompactStep({
      outputContracts: [{ name: 'review.md', format: 'markdown' }],
      rules: [
        makeRule('approved', 'COMPLETE'),
        makeRule('needs_fix', 'ABORT'),
      ],
    });
    const deps = makeNormalDeps(cwd, runPaths, {
      getCurrentWorkflowStack: () => [
        makeWorkflowResumePointEntry({ step: 'review' }),
      ],
      onPhaseStart: vi.fn(),
      onPhaseComplete: vi.fn(),
      onJudgeStage: vi.fn(),
    });
    queueAgentResponse(makeDoneResponse());

    await new StepExecutor(deps).runNormalStep(step, makeState(), 'task', 5, vi.fn());

    expect(runReportPhase).toHaveBeenCalledOnce();
    expect(runStatusJudgmentPhase).toHaveBeenCalledOnce();
    expect(compactSessionMock).toHaveBeenCalledOnce();
    expect(compactSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      cwd, sessionId: 'session-1', model: 'opencode/big-pickle',
    }));
  });

  it('Given a compact parallel sub-step When Phase 1 runs Then compaction happens before the sub-agent call', async () => {
    const subStep = makeCompactStep({ name: 'api-review' });
    const parentStep = makeStep({
      name: 'reviewers',
      instruction: 'Run reviewers',
      parallel: [subStep],
    });
    const deps = makeParallelDeps(cwd);
    queueAgentResponse(makeDoneResponse());

    await new ParallelRunner(deps).runParallelStep(parentStep, makeState(), 'task', 5, vi.fn());

    expect(compactSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      cwd, sessionId: 'session-1', model: 'opencode/big-pickle',
    }));
    expect(compactSessionMock.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(runAgent).mock.invocationCallOrder[0]!,
    );
    expect(vi.mocked(runAgent).mock.calls[0]![2].sessionId).toBe('session-1');
  });

  it.each([
    { entry: 'normal', discardedId: 'session-1' },
    { entry: 'normal', discardedId: 'other-session' },
    { entry: 'parallel', discardedId: 'session-1' },
    { entry: 'parallel', discardedId: 'other-session' },
  ])('uses the parent discard record after $entry compaction preparation ($discardedId)', async ({ entry, discardedId }) => {
    const step = makeCompactStep();
    const key = buildSessionKey(step, { provider: 'opencode', model: 'opencode/big-pickle' });
    const discarded = new Set<string>();
    const isSessionDiscarded = (sessionKey: string, sessionId: string) => sessionKey === key && discarded.has(sessionId);
    const compactSent = vi.fn();
    compactSessionMock.mockImplementationOnce(async (options) => {
      await Promise.resolve();
      discarded.add(discardedId);
      options.validateSessionForDispatch?.(options.sessionId);
      compactSent(options.sessionId);
    });
    queueAgentResponse(makeDoneResponse());
    if (entry === 'normal') {
      await new StepExecutor(makeNormalDeps(cwd, runPaths, { isSessionDiscarded }))
        .runNormalStep(step, makeState(), 'task', 5, vi.fn());
    } else {
      const parent = makeStep({ name: 'reviewers', parallel: [step] });
      await new ParallelRunner(makeParallelDeps(cwd, { isSessionDiscarded }))
        .runParallelStep(parent, makeState(), 'task', 5, vi.fn());
    }
    const fresh = discardedId === 'session-1';
    expect(compactSent.mock.calls).toEqual(fresh ? [] : [['session-1']]);
    expect(runAgent).toHaveBeenCalledOnce();
    const [, instruction, options, recovery] = vi.mocked(runAgent).mock.calls[0]!;
    expect(instruction.length).toBeGreaterThan(0);
    expect(options.sessionId).toBe(fresh ? undefined : 'session-1');
    expect(recovery?.failureReason).toBe(fresh ? 'The previous session was discarded.' : undefined);
    expect(compactionWarnMock).not.toHaveBeenCalled();
  });

  it.each(['normal', 'parallel'] as const)('replays a discarded %s Phase 1 with a distinct logged execution', async (entry) => {
    const step = makeCompactStep();
    const key = buildSessionKey(step, { provider: 'opencode', model: 'opencode/big-pickle' });
    const logsPath = join(cwd, 'session.jsonl');
    const promptsPath = join(cwd, 'prompts.jsonl');
    const logger = new SessionLogger(logsPath, true, promptsPath);
    const onPhaseStart: NonNullable<StepExecutorDeps['onPhaseStart']> = (
      step, phase, name, instruction, prompt, id, iteration,
    ) => logger.onPhaseStart(step, phase, name, instruction, prompt, undefined, id, iteration);
    const onPhaseComplete: NonNullable<StepExecutorDeps['onPhaseComplete']> = (
      step, phase, name, content, status, error, id, iteration,
    ) => logger.onPhaseComplete(step, phase, name, content, status, error, undefined, id, iteration);
    let discarded = false;
    const isSessionDiscarded = (sessionKey: string, id: string) => (
      discarded && sessionKey === key && id === 'session-1'
    );
    const send = vi.fn();
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options, recovery) => {
      options.onPromptResolved?.({ systemPrompt: 'system', userInstruction: instruction });
      if (persona === 'reviewer') {
        if (options.sessionId === 'session-1') {
          await Promise.resolve();
          discarded = true;
          options.validateSessionForDispatch?.(options.sessionId);
        }
        send(options.sessionId, instruction, recovery);
        return makeDoneResponse({ content: 'recovered review', sessionId: 'fresh' });
      }
      return makeDoneResponse({ content: 'independent review', sessionId: 'independent' });
    });
    const hooks = { onPhaseStart, onPhaseComplete, isSessionDiscarded };
    const state = makeState();
    if (entry === 'normal') {
      const result = await new StepExecutor(makeNormalDeps(cwd, runPaths, hooks))
        .runNormalStep(step, state, 'task', 5, vi.fn());
      expect(result.response.content).toBe('recovered review');
    } else {
      const other = makeStep({ name: 'independent', persona: 'independent', instruction: 'Independent review' });
      const parent = makeStep({ name: 'reviewers', parallel: [step, other] });
      const result = await new ParallelRunner(makeParallelDeps(cwd, hooks))
        .runParallelStep(parent, state, 'task', 5, vi.fn());
      expect(result.response.content).toContain('recovered review');
      expect(result.response.content).toContain('independent review');
      expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === 'independent')).toHaveLength(1);
    }

    const oldCall = vi.mocked(runAgent).mock.calls.find(([persona]) => persona === 'reviewer');
    expect(oldCall?.[2].sessionId).toBe('session-1');
    expect(send).toHaveBeenCalledExactlyOnceWith(undefined, oldCall?.[1], {
      failureReason: 'The previous session was discarded.',
      tools: [],
    });
    const records = parseJsonl<ReturnType<SessionLogger['getNdjsonRecords']>[number]>(logsPath);
    const prompts = parseJsonl<Parameters<typeof buildTraceFromRecords>[1][number]>(promptsPath);
    const review = buildTraceFromRecords(records, prompts, new Date().toISOString())
      .steps.find(({ step: name }) => name === step.name);
    const phases = review?.phases.filter(({ phase }) => phase === 1);
    expect(phases?.map(({ status }) => status)).toEqual(['cancelled', 'done']);
    const reviewPrompts = prompts.filter(({ step: name, phase }) => name === step.name && phase === 1);
    expect(reviewPrompts).toHaveLength(2);
    expect(reviewPrompts[0]?.phaseExecutionId).not.toBe(reviewPrompts[1]?.phaseExecutionId);
  });

  it.each([false, true])('Given parallel compaction failure with streaming=%s When Phase 1 starts Then it drops the failed session and does not execute the agent', async (streaming) => {
    const subStep = makeCompactStep({ name: 'api-review' });
    const parentStep = makeStep({ name: 'reviewers', instruction: 'Run reviewers', parallel: [subStep] });
    const deps = makeParallelDeps(cwd, {
      engineOptions: { projectCwd: cwd, ...(streaming ? { onStream: vi.fn() } : {}) },
    });
    const state = makeState();
    state.personaSessions.set(
      '["reviewer","opencode","opencode/big-pickle"]',
      'session-1',
    );
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) state.personaSessions.delete(key);
      else state.personaSessions.set(key, sessionId);
    });
    compactSessionMock.mockImplementationOnce(async () => {
      throw new Error('compaction failed');
    });

    const result = await new ParallelRunner(deps).runParallelStep(parentStep, state, 'task', 5, updatePersonaSession);

    expect(compactSessionMock).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-1' }));
    expect(runAgent).not.toHaveBeenCalled();
    expect(updatePersonaSession).toHaveBeenCalledWith('["reviewer","opencode","opencode/big-pickle"]', undefined);
    expect(state.personaSessions.has('["reviewer","opencode","opencode/big-pickle"]')).toBe(false);
    expect(state.stepOutputs.get('api-review')).toMatchObject({ status: 'error', error: 'compaction failed' });
    expect(result.response.status).toBe('error');
  });

  it('does not save a parallel session after another sub-step invalidates the shared key', async () => {
    const sharedKey = 'shared-reviewer-session';
    const sessionKey = '["shared-reviewer-session","opencode","opencode/big-pickle"]';
    const parentStep = makeStep({
      name: 'reviewers',
      parallel: [
        makeCompactStep({ name: 'api-review', sessionKey: sharedKey }),
        makeCompactStep({ name: 'security-review', sessionKey: sharedKey }),
      ],
    });
    const state = makeState();
    state.personaSessions.set(sessionKey, 'session-1');
    let resolveInvalidation!: () => void;
    const invalidation = new Promise<void>((resolve) => {
      resolveInvalidation = resolve;
    });
    let resolveAgentStarted!: () => void;
    const agentStarted = new Promise<void>((resolve) => {
      resolveAgentStarted = resolve;
    });
    let releaseAgent!: () => void;
    const agentRelease = new Promise<void>((resolve) => {
      releaseAgent = resolve;
    });
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) {
        state.personaSessions.delete(key);
        resolveInvalidation();
      } else {
        state.personaSessions.set(key, sessionId);
      }
    });
    compactSessionMock
      .mockImplementationOnce(async () => {
        throw new Error('compaction failed');
      })
      .mockResolvedValueOnce(undefined);
    vi.mocked(runAgent).mockImplementationOnce(async (_persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: 'system prompt', userInstruction: instruction });
      resolveAgentStarted();
      await agentRelease;
      return makeDoneResponse({ sessionId: 'session-created-after-invalidation' });
    });

    const runPromise = new ParallelRunner(makeParallelDeps(cwd)).runParallelStep(
      parentStep,
      state,
      'task',
      5,
      updatePersonaSession,
    );

    await agentStarted;
    await invalidation;
    releaseAgent();
    await runPromise;

    expect(runAgent).toHaveBeenCalledOnce();
    expect(updatePersonaSession).toHaveBeenCalledWith(sessionKey, undefined);
    expect(updatePersonaSession).not.toHaveBeenCalledWith(sessionKey, 'session-created-after-invalidation');
    expect(state.personaSessions.has(sessionKey)).toBe(false);
  });

  it('reapplies a compaction invalidation after a live restart changes dynamic participants', async () => {
    const state = makeState();
    const failedSubStep = makeCompactStep({
      name: 'failed-review',
      description: 'Review using the existing session before the retry.',
      sessionKey: 'shared-reviewer-session',
    }) as DynamicParallelPoolSubStep;
    const replacementSubStep = makeCompactStep({
      name: 'replacement-review',
      description: 'Review after the participant selection changes.',
      sessionKey: 'shared-reviewer-session',
    }) as DynamicParallelPoolSubStep;
    const parentStep = makeStep({
      name: 'reviewers',
      parallel: {
        kind: 'dynamic',
        fixed: [],
        pool: [failedSubStep, replacementSubStep],
        selection: { mode: 'replace' },
      } satisfies DynamicParallelSubSteps,
    });
    const sessionKey = buildSessionKey(failedSubStep, {
      provider: 'opencode',
      model: 'opencode/big-pickle',
    });
    state.personaSessions.set(sessionKey, 'session-1');
    const selectedParticipants: AgentWorkflowStep[][] = [[failedSubStep], [replacementSubStep]];
    let pending = false;
    const liveIntervention: LiveInterventionChannel = {
      read: () => ({
        instructions: pending
          ? [{
              instructionId: 1,
              issuedAt: '2026-10-04T00:00:00.000Z',
              content: 'restart instruction',
              state: 'pending',
            }]
          : [],
        pending: pending ? 1 : 0,
        issuedTotal: pending ? 1 : 0,
        deliveredSameSession: 0,
        deliveredNextStep: 0,
        unconsumedWarned: 0,
        warned: false,
      }),
      prepareDelivery: vi.fn(async (context) => ({
        instructionIds: [1],
        prompt: 'restart instruction',
        context,
      })),
      commitDelivery: vi.fn(async () => {}),
      recordTerminal: vi.fn(async () => 0),
    };
    const deps = makeParallelDeps(cwd, {
      engineOptions: { projectCwd: cwd, liveIntervention },
    });
    vi.mocked(deps.dynamicParallelSelector.selectParticipants).mockImplementation(async () => (
      selectedParticipants.shift() ?? []
    ));
    vi.mocked(deps.optionsBuilder.buildAgentOptions).mockImplementation((subStep: WorkflowStep) => ({
      cwd,
      projectCwd: cwd,
      resolvedProvider: 'opencode',
      resolvedModel: 'opencode/big-pickle',
      sessionId: state.personaSessions.get(buildSessionKey(subStep, {
        provider: 'opencode',
        model: 'opencode/big-pickle',
      })),
    }));
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) state.personaSessions.delete(key);
      else state.personaSessions.set(key, sessionId);
    });
    compactSessionMock.mockImplementationOnce(async () => {
      pending = true;
      throw new Error('compaction failed');
    });
    queueAgentResponse(makeDoneResponse({ sessionId: 'replacement-session' }));

    await new ParallelRunner(deps).runParallelStep(
      parentStep,
      state,
      'task',
      5,
      updatePersonaSession,
    );

    expect(deps.dynamicParallelSelector.selectParticipants).toHaveBeenCalledTimes(2);
    expect(runAgent).toHaveBeenCalledOnce();
    expect(vi.mocked(runAgent).mock.calls[0]?.[2].sessionId).toBeUndefined();
    expect(vi.mocked(runAgent).mock.calls[0]?.[1]).toContain('restart instruction');
    expect(updatePersonaSession).toHaveBeenCalledWith(sessionKey, undefined);
    expect(state.personaSessions.get(sessionKey)).toBe('replacement-session');
  });

  it('Given Phase 1 without a resumed session returns a provider error When a parallel sub-step runs Then it retries once in a fresh session', async () => {
    const subStep = makeCompactStep({ name: 'api-review' });
    const parentStep = makeStep({ name: 'reviewers', instruction: 'Run reviewers', parallel: [subStep] });
    const state = makeState();
    const deps = makeParallelDeps(cwd);
    vi.mocked(deps.optionsBuilder.buildAgentOptions).mockReturnValue({ cwd, projectCwd: cwd, resolvedProvider: 'opencode', sessionId: undefined });
    let sideEffectCount = 0;
    vi.mocked(runAgent).mockImplementation(async (_persona, instruction, options) => {
      sideEffectCount++;
      options.onPromptResolved?.({ systemPrompt: 'system prompt', userInstruction: instruction });
      return {
        persona: 'reviewer',
        status: 'error',
        content: 'provider failed after write',
        error: 'provider failed after write',
        timestamp: new Date(),
      };
    });

    await new ParallelRunner(deps).runParallelStep(parentStep, state, 'task', 5, vi.fn());

    expect(sideEffectCount).toBe(2);
    expect(vi.mocked(runAgent).mock.calls.map(([, , options]) => options.sessionId))
      .toEqual([undefined, undefined]);
  });

  it.each(['normal', 'parallel'] as const)('Given external abort during %s compaction When preparation stops Then Phase 1 does not run and the existing session is retained', async (runner) => {
    const abortController = new AbortController();
    const error = new Error('OpenCode execution aborted');
    const state = makeState();
    const sessionKey = '["reviewer","opencode","opencode/big-pickle"]';
    state.personaSessions.set(sessionKey, 'session-1');
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) state.personaSessions.delete(key);
      else state.personaSessions.set(key, sessionId);
    });
    compactSessionMock.mockImplementationOnce(async () => {
      abortController.abort();
      throw error;
    });
    const options = {
      cwd,
      projectCwd: cwd,
      resolvedProvider: 'opencode' as const,
      resolvedModel: 'opencode/big-pickle',
      sessionId: 'session-1',
      abortSignal: abortController.signal,
    };

    if (runner === 'normal') {
      const deps = makeNormalDeps(cwd, runPaths);
      vi.mocked(deps.optionsBuilder.buildAgentOptions).mockReturnValue(options);
      await expect(new StepExecutor(deps).runNormalStep(
        makeCompactStep(), state, 'task', 5, updatePersonaSession,
      )).rejects.toBe(error);
    } else {
      const deps = makeParallelDeps(cwd);
      vi.mocked(deps.optionsBuilder.buildAgentOptions).mockReturnValue(options);
      const parentStep = makeStep({
        name: 'reviewers',
        parallel: [makeCompactStep({ name: 'api-review' })],
      });
      const result = await new ParallelRunner(deps).runParallelStep(
        parentStep, state, 'task', 5, updatePersonaSession,
      );
      expect(result.response.status).toBe('error');
      expect(state.stepOutputs.get('api-review')).toMatchObject({ status: 'error', error: error.message });
    }

    expect(compactSessionMock).toHaveBeenCalledOnce();
    const [compactionOptions] = compactSessionMock.mock.calls[0]!;
    expect(compactionOptions.sessionId).toBe('session-1');
    expect(compactionOptions.abortSignal).toBe(abortController.signal);
    expect(runAgent).not.toHaveBeenCalled();
    expect(compactionWarnMock).not.toHaveBeenCalled();
    expect(updatePersonaSession).not.toHaveBeenCalled();
    expect(state.personaSessions.get(sessionKey)).toBe('session-1');
  });

  it('Given parallel Phase 1 starts without a resumed session When empty continuation hits a provider error Then it repeats the continuation in the same session', async () => {
    const subStep = makeCompactStep({ name: 'api-review' });
    const parentStep = makeStep({ name: 'reviewers', instruction: 'Run reviewers', parallel: [subStep] });
    const deps = makeParallelDeps(cwd);
    vi.mocked(deps.optionsBuilder.buildAgentOptions).mockReturnValue({ cwd, projectCwd: cwd, resolvedProvider: 'opencode', sessionId: undefined });
    queueAgentResponse(makeDoneResponse({ content: '', sessionId: 'session-fresh' }));
    queueAgentResponse({
      persona: 'reviewer',
      status: 'error',
      content: 'provider failed',
      error: 'provider failed',
      timestamp: new Date(),
      sessionId: 'session-fresh',
    });
    queueAgentResponse({
      persona: 'reviewer',
      status: 'error',
      content: 'provider failed',
      error: 'provider failed',
      timestamp: new Date(),
    });
    const state = makeState();

    const result = await new ParallelRunner(
      deps,
    ).runParallelStep(parentStep, state, 'task', 5, vi.fn());

    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
    expect(vi.mocked(runAgent).mock.calls.map(([, , options]) => options.sessionId))
      .toEqual([undefined, 'session-fresh', 'session-fresh']);
    expect(state.stepOutputs.get('api-review')).toMatchObject({
      status: 'error',
      error: 'provider failed',
    });
    expect(result.response.status).toBe('error');
  });

  it('Given reused-session Phase 1 returns a provider error When a parallel sub-step runs Then the existing one-time fresh recovery still executes', async () => {
    const subStep = makeCompactStep({ name: 'api-review' });
    const parentStep = makeStep({ name: 'reviewers', instruction: 'Run reviewers', parallel: [subStep] });
    queueAgentResponse({
      persona: 'reviewer',
      status: 'error',
      content: 'provider failed',
      error: 'provider failed',
      timestamp: new Date(),
      sessionId: 'session-1',
    });
    queueAgentResponse(makeDoneResponse({ sessionId: 'session-recovered' }));

    await new ParallelRunner(makeParallelDeps(cwd)).runParallelStep(parentStep, makeState(), 'task', 5, vi.fn());

    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runAgent).mock.calls.map(([, , options]) => options.sessionId)).toEqual(['session-1', undefined]);
  });

  it('Given normal Phase 1 stays empty When recovery runs Then it repeats the same session with truthful phase records', async () => {
    const step = makeCompactStep();
    const state = makeState();
    const sessionKey = '["reviewer","opencode","opencode/big-pickle"]';
    state.personaSessions.set(sessionKey, 'session-1');
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) state.personaSessions.delete(key);
      else state.personaSessions.set(key, sessionId);
    });
    const onPhaseStart = vi.fn();
    const onPhaseComplete = vi.fn();
    const recordSynthesizedAgentUsage = vi.fn();
    queueAgentResponse(makeDoneResponse({ content: '  ', sessionId: 'session-1' }));
    queueAgentResponse(makeDoneResponse({ content: '', sessionId: 'session-1' }));
    queueAgentResponse(makeDoneResponse({ content: 'approved after continuation', sessionId: 'session-1' }));

    const result = await new StepExecutor(makeNormalDeps(cwd, runPaths, {
      onPhaseStart,
      onPhaseComplete,
      recordSynthesizedAgentUsage,
    })).runNormalStep(step, state, 'task', 5, updatePersonaSession);

    const calls = vi.mocked(runAgent).mock.calls;
    expect(calls).toHaveLength(3);
    expect(calls.map(([, , options]) => options.sessionId)).toEqual([
      'session-1',
      'session-1',
      'session-1',
    ]);
    expect(calls[2]![1]).toBe(calls[0]![1]);
    expect(onPhaseStart.mock.calls.map((call) => call[5])).toEqual([
      'review:1:1:1',
      'review:1:1:2',
      'review:1:1:3',
    ]);
    expect(onPhaseComplete.mock.calls.map((call) => call[6])).toEqual([
      'review:1:1:1',
      'review:1:1:2',
      'review:1:1:3',
    ]);
    expect(recordSynthesizedAgentUsage).toHaveBeenCalledTimes(2);
    expect(recordSynthesizedAgentUsage.mock.calls.map((call) => call[2])).toEqual([true, true]);
    expect(updatePersonaSession).toHaveBeenCalledWith(sessionKey, 'session-1');
    expect(state.personaSessions.get(sessionKey)).toBe('session-1');
    expect(result.response.content).toBe('approved after continuation');
  });

  it('Given parallel Phase 1 stays empty When recovery runs Then it repeats the same continuation session', async () => {
    const subStep = makeCompactStep({ name: 'api-review' });
    const parentStep = makeStep({
      name: 'reviewers',
      instruction: 'Run reviewers',
      parallel: [subStep],
    });
    const state = makeState();
    const sessionKey = '["reviewer","opencode","opencode/big-pickle"]';
    state.personaSessions.set(sessionKey, 'session-1');
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) state.personaSessions.delete(key);
      else state.personaSessions.set(key, sessionId);
    });
    const onPhaseStart = vi.fn();
    const onPhaseComplete = vi.fn();
    const delegatedUsage = vi.fn();
    queueAgentResponse(makeDoneResponse({ content: '', sessionId: 'session-1' }));
    queueAgentResponse(makeDoneResponse({ content: ' \n', sessionId: 'session-1' }));
    queueAgentResponse(makeDoneResponse({ content: 'approved after continuation', sessionId: 'session-1' }));

    const result = await new ParallelRunner(makeParallelDeps(cwd, {
      onPhaseStart,
      onPhaseComplete,
      engineOptions: {
        projectCwd: cwd,
        onDelegatedAgentUsage: delegatedUsage,
      },
    })).runParallelStep(parentStep, state, 'task', 5, updatePersonaSession);

    const calls = vi.mocked(runAgent).mock.calls;
    expect(calls).toHaveLength(3);
    expect(calls.map(([, , options]) => options.sessionId)).toEqual([
      'session-1',
      'session-1',
      'session-1',
    ]);
    expect(calls[2]![1]).toBe(calls[0]![1]);
    expect(onPhaseStart.mock.calls.map((call) => call[5])).toEqual([
      'api-review:1:1:1',
      'api-review:1:1:2',
      'api-review:1:1:3',
    ]);
    expect(onPhaseComplete.mock.calls.map((call) => call[6])).toEqual([
      'api-review:1:1:1',
      'api-review:1:1:2',
      'api-review:1:1:3',
    ]);
    expect(delegatedUsage).toHaveBeenCalledTimes(3);
    expect(delegatedUsage.mock.calls.map((call) => call[1].success)).toEqual([true, true, true]);
    expect(state.personaSessions.get(sessionKey)).toBe('session-1');
    expect(state.stepOutputs.get('api-review')?.content).toBe('approved after continuation');
    expect(result.response.status).toBe('done');
  });

  it('Given provider recovery consumes one attempt When the next outputs are empty Then parallel Phase 1 stops at three executions', async () => {
    const subStep = makeCompactStep({ name: 'api-review' });
    const parentStep = makeStep({
      name: 'reviewers',
      instruction: 'Run reviewers',
      parallel: [subStep],
    });
    const state = makeState();
    const sessionKey = '["reviewer","opencode","opencode/big-pickle"]';
    state.personaSessions.set(sessionKey, 'session-1');
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) state.personaSessions.delete(key);
      else state.personaSessions.set(key, sessionId);
    });
    const onPhaseStart = vi.fn();
    const onPhaseComplete = vi.fn();
    queueAgentResponse({
      persona: 'reviewer',
      status: 'error',
      content: 'provider failed',
      error: 'provider failed',
      timestamp: new Date(),
      sessionId: 'session-1',
    });
    queueAgentResponse(makeDoneResponse({ content: '', sessionId: 'session-provider-fresh' }));
    queueAgentResponse(makeDoneResponse({ content: ' ', sessionId: 'session-provider-fresh' }));

    const result = await new ParallelRunner(makeParallelDeps(cwd, {
      onPhaseStart,
      onPhaseComplete,
    })).runParallelStep(parentStep, state, 'task', 5, updatePersonaSession);

    const calls = vi.mocked(runAgent).mock.calls;
    expect(calls).toHaveLength(3);
    expect(calls.map(([, , options]) => options.sessionId)).toEqual([
      'session-1',
      undefined,
      'session-provider-fresh',
    ]);
    expect(calls[1]![1]).toBe(calls[0]![1]);
    expect(onPhaseStart.mock.calls.map((call) => call[5])).toEqual([
      'api-review:1:1:1',
      'api-review:1:1:2',
      'api-review:1:1:3',
    ]);
    expect(onPhaseComplete.mock.calls.map((call) => [call[4], call[6]])).toEqual([
      ['error', 'api-review:1:1:1'],
      ['done', 'api-review:1:1:2'],
      ['error', 'api-review:1:1:3'],
    ]);
    expect(state.stepOutputs.get('api-review')).toMatchObject({
      status: 'error',
      error: 'Phase 1 returned empty output',
    });
    expect(state.personaSessions.has(sessionKey)).toBe(false);
    expect(result.response.status).toBe('error');
  });

  it('Given all normal empty recoveries fail When Phase 1 stops Then it discards the final continuation session', async () => {
    const step = makeCompactStep();
    const state = makeState();
    const sessionKey = '["reviewer","opencode","opencode/big-pickle"]';
    state.personaSessions.set(sessionKey, 'session-1');
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) state.personaSessions.delete(key);
      else state.personaSessions.set(key, sessionId);
    });
    queueAgentResponse(makeDoneResponse({ content: '', sessionId: 'session-1' }));
    queueAgentResponse(makeDoneResponse({ content: ' ', sessionId: 'session-1' }));
    queueAgentResponse(makeDoneResponse({ content: '\n', sessionId: 'session-1' }));
    const onPhaseComplete = vi.fn();

    const result = await new StepExecutor(
      makeNormalDeps(cwd, runPaths, { onPhaseComplete }),
    ).runNormalStep(step, state, 'task', 5, updatePersonaSession);

    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
    expect(result.response).toMatchObject({
      status: 'error',
      error: 'Phase 1 returned empty output',
    });
    expect(result.response.sessionId).toBeUndefined();
    expect(state.personaSessions.has(sessionKey)).toBe(false);
    expect(updatePersonaSession.mock.calls.at(-1)).toEqual([sessionKey, undefined]);
    expect(onPhaseComplete.mock.calls.map((call) => [call[4], call[6]])).toEqual([
      ['done', 'review:1:1:1'],
      ['done', 'review:1:1:2'],
      ['error', 'review:1:1:3'],
    ]);
  });
});
