import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { deferred } from './helpers/daemon-turn.js';
import { observeSteps } from '../core/workflow/step-completion.js';
import { ParallelLogger } from '../core/workflow/engine/parallel-logger.js';
import type { StreamCallback } from '../shared/types/provider.js';
import {
  MAX_EXPLICIT_PARALLEL_ERROR_RETRIES,
  ParallelRunner,
  type ParallelRunnerDeps,
} from '../core/workflow/engine/ParallelRunner.js';
import type {
  AgentResponse,
  AgentWorkflowStep,
  MachineCheckEvidence,
  ResolvedMachineCheck,
  WorkflowState,
  WorkflowStep,
} from '../core/models/index.js';
import {
  createWorkflowStepAbortSignalContext,
  createWorkflowStepDeadline,
  type WorkflowStepExecutionDeadlineContext,
} from '../core/workflow/engine/step-deadline.js';
import type { WorkflowCallRunner } from '../core/workflow/engine/WorkflowCallRunner.js';
import { reviewerOperationOrigin } from '../core/workflow/engine/fallback-operation.js';
import { decrementStepIteration } from '../core/workflow/engine/state-manager.js';
import type { RuntimeStepResolution, StepRunResult } from '../core/workflow/types.js';
import type { LiveInterventionChannel } from '../core/workflow/live-intervention/types.js';
import { MachineCheckAttemptTracker } from '../core/workflow/machine-checks/attempts.js';
import { runQualityGates as runRealQualityGates } from '../core/workflow/quality-gates/qualityGateRunner.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { makeRule, makeStep, makeWorkflowResumePointEntry } from './test-helpers.js';
import { collectMetricPoints, metricPoint } from './observability-metrics-test-helpers.js';
import {
  createProviderStreamParseError,
  MAX_AGENT_FAILURE_MESSAGE_BYTES,
} from '../shared/types/agent-failure.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

vi.mock('../core/workflow/evaluation/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/workflow/evaluation/index.js')>();
  const { MockRuleEvaluator } = await import('./rule-evaluator-test-double.js');
  return {
    ...actual,
    RuleEvaluator: MockRuleEvaluator,
  };
});

vi.mock('../core/workflow/phase-runner.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../core/workflow/phase-runner.js')>(),
  runReportPhase: vi.fn().mockResolvedValue(undefined),
  runStatusJudgmentPhase: vi.fn().mockResolvedValue({ label: '', method: 'auto_select' }),
}));

import { runAgent } from '../agents/runner.js';
import { runReportPhase, runStatusJudgmentPhase, ReportPhaseGenerationError } from '../core/workflow/phase-runner.js';
import { mockRuleEvaluation } from './rule-evaluator-test-double.js';

function makeState(): WorkflowState {
  return {
    workflowName: 'test-workflow',
    currentStep: 'reviewers',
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

function makeAgentResponse(overrides: Partial<AgentResponse>): AgentResponse {
  return {
    persona: 'test-agent',
    status: 'done',
    content: '[STEP:1] approved',
    timestamp: new Date('2026-05-29T00:00:00.000Z'),
    ...overrides,
  };
}

function makeReviewStep(name: string): WorkflowStep {
  return makeStep({
    name,
    persona: name,
    instruction: `Run ${name}`,
    rules: [
      makeRule('approved', 'COMPLETE'),
      makeRule('needs_fix', 'fix'),
    ],
  });
}

function makeRequiredMachineCheck(): ResolvedMachineCheck {
  return {
    uses: 'ai-antipattern/redundant-optional-call',
    enforcement: 'required',
    maxAttempts: 1,
    onExhausted: 'abort',
    definition: {
      name: 'ai-antipattern/redundant-optional-call',
      source: 'builtin',
      sourcePath: 'builtins/checks/ai-antipattern/redundant-optional-call.yaml',
      executor: { type: 'builtin', check: 'redundant_optional_call' },
      applicability: {},
      defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 1, onExhausted: 'abort' },
    },
  };
}

function makeParallelStep(): WorkflowStep {
  return makeStep({
    name: 'reviewers',
    instruction: 'Run parallel reviewers',
    parallel: [
      makeReviewStep('ai-antipattern-review-2nd'),
      makeReviewStep('security-review'),
    ],
    rules: [
      makeRule('all("approved")', 'COMPLETE'),
      makeRule('any("needs_fix")', 'fix'),
    ],
  });
}

function makeErrorAwareParallelStep(): WorkflowStep {
  const step = makeParallelStep();
  step.rules = [
    makeRule('any("error")', 'reviewers'),
    ...(step.rules ?? []),
  ];
  return step;
}

function makeParallelStepInOrder(reversed: boolean): WorkflowStep {
  const aiReview = makeReviewStep('ai-antipattern-review-2nd');
  const securityReview = makeReviewStep('security-review');
  return makeStep({
    name: 'reviewers',
    instruction: 'Run parallel reviewers',
    parallel: reversed
      ? [securityReview, aiReview]
      : [aiReview, securityReview],
    rules: [
      makeRule('all("approved")', 'COMPLETE'),
      makeRule('any("needs_fix")', 'fix'),
    ],
  });
}

const AI_PROVIDER_INFO = { provider: 'claude' as const, model: 'ai-model' };
const SECURITY_PROVIDER_INFO = { provider: 'mock' as const, model: 'security-model' };

function configureDistinctProviderInfo(deps: ParallelRunnerDeps): void {
  const resolve = (step: WorkflowStep) => {
    if (step.name === 'ai-antipattern-review-2nd') return AI_PROVIDER_INFO;
    if (step.name === 'security-review') return SECURITY_PROVIDER_INFO;
    return { provider: 'claude' as const, model: 'parent-model' };
  };
  vi.mocked(deps.optionsBuilder.resolveStepProviderModelBeforeAutoRouting).mockImplementation(resolve);
  vi.mocked(deps.optionsBuilder.resolveStepProviderModel).mockImplementation(resolve);
}

function mockResponsesByPersona(responses: Readonly<Record<string, AgentResponse>>): void {
  vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
    options.onPromptResolved?.({
      systemPrompt: 'system prompt',
      userInstruction: instruction,
    });
    const response = responses[persona ?? ''];
    if (response === undefined) {
      throw new Error(`Missing response fixture for persona: ${persona ?? 'undefined'}`);
    }
    return response;
  });
}

function makeRunner(options: {
  projectDir?: string;
  observabilityEnabled?: boolean;
  observabilityRunId?: string;
  runQualityGates?: ParallelRunnerDeps['runQualityGates'];
} = {}): { runner: ParallelRunner; deps: ParallelRunnerDeps; reportDir: string } {
  const projectDir = options.projectDir ?? '/tmp/project';
  const reportDir = join(projectDir, '.takt', 'runs', 'test', 'reports');
  const deps: ParallelRunnerDeps = {
    optionsBuilder: {
      buildProgressNotesRequest: vi.fn(),
      buildAgentOptions: vi.fn().mockReturnValue({}),
      buildPhaseRunnerContext: vi.fn().mockReturnValue({ reportDir }),
      buildProviderStream: vi.fn((_step: WorkflowStep, _provider: unknown, _model: unknown, onStream: StreamCallback) => onStream),
      resolveStepProviderModelBeforeAutoRouting: vi.fn().mockReturnValue({ provider: 'claude', model: 'claude-sonnet' }),
      resolveStepProviderModel: vi.fn().mockReturnValue({ provider: 'claude', model: 'claude-sonnet' }),
    } as unknown as ParallelRunnerDeps['optionsBuilder'],
    stepExecutor: {
      prepareDynamicFacetStep: vi.fn(async (step: AgentWorkflowStep) => step),
      prepareInstruction: vi.fn((step: WorkflowStep) => ({ text: `instruction:${step.name}`, injectedReports: [] })),
      emitStepReports: vi.fn(),
      recordMissingReportGenerations: vi.fn<ParallelRunnerDeps['stepExecutor']['recordMissingReportGenerations']>(),
      savePhase1ExecutionLog: vi.fn(async (_executionLog, stepName: string, stepIteration: number) => ({
        path: `${projectDir}/.takt/runs/test/logs/phase1-execution/security-review.json`,
        byteSize: 2,
        stepName,
        stepIteration,
      })),
      persistPreviousResponseSnapshot: vi.fn(),
      completeReviewerResponse: vi.fn(async ({ initialResponse }) => ({
        response: initialResponse,
        reviewerSessionId: initialResponse.sessionId,
      })),
    } as unknown as ParallelRunnerDeps['stepExecutor'],
    engineOptions: {
      projectCwd: projectDir,
    },
    getCwd: () => projectDir,
    dynamicParallelSelector: {
      selectParticipants: vi.fn(),
    } as unknown as ParallelRunnerDeps['dynamicParallelSelector'],
    getWorkflowName: () => 'test-workflow',
    getTask: () => 'test task',
    getInteractive: () => false,
    observabilityEnabled: options.observabilityEnabled ?? false,
    observabilityRunId: options.observabilityRunId,
    emitEvent: vi.fn(),
    claimStepOccurrence: vi.fn().mockReturnValue(0),
    getRunId: () => 'run-1',
    runQualityGates: options.runQualityGates ?? vi.fn().mockResolvedValue({ ok: true }),
    updateMaxSteps: vi.fn(),
    setActiveResumePoint: vi.fn(),
  };
  return { runner: new ParallelRunner(deps), deps, reportDir };
}

function queueAgentResponse(response: AgentResponse | Promise<AgentResponse>): void {
  vi.mocked(runAgent).mockImplementationOnce(async (_persona, instruction, options) => {
    options.onPromptResolved?.({
      systemPrompt: 'system prompt',
      userInstruction: instruction,
    });
    return response;
  });
}

function queueAgentRejection(error: Error): void {
  vi.mocked(runAgent).mockImplementationOnce(async (_persona, instruction, options) => {
    options.onPromptResolved?.({
      systemPrompt: 'system prompt',
      userInstruction: instruction,
    });
    throw error;
  });
}

const RATE_LIMITED_REVIEW = 'ai-antipattern-review-2nd';
const CONCLUDED_REVIEW = 'security-review';

/** The first call of the rate-limited reviewer hits the limit. Every other call approves. */
function mockRateLimitOnFirstReviewCall(): void {
  const callsByPersona = new Map<string, number>();
  vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
    options.onPromptResolved?.({
      systemPrompt: 'system prompt',
      userInstruction: instruction,
    });
    const name = String(persona);
    const call = (callsByPersona.get(name) ?? 0) + 1;
    callsByPersona.set(name, call);
    if (name === RATE_LIMITED_REVIEW && call === 1) {
      return makeAgentResponse({
        persona: name,
        status: 'rate_limited',
        content: '',
        error: 'Rate limit exceeded. Please try again later.',
        errorKind: 'rate_limit',
        rateLimitInfo: {
          provider: 'claude',
          detectedAt: new Date('2026-05-29T00:00:00.000Z'),
          source: 'stream_marker',
        },
      });
    }
    return makeAgentResponse({ persona: name, content: `[STEP:1] approved on call ${call}` });
  });
}

function agentCallCount(persona: string): number {
  return vi.mocked(runAgent).mock.calls.filter(([calledPersona]) => calledPersona === persona).length;
}

function makeRateLimitFallbackRuntime(originalIteration: number): RuntimeStepResolution {
  return {
    fallback: {
      reason: 'rate_limited',
      reasonDetail: 'Rate limit exceeded. Please try again later.',
      originalIteration,
      previousProvider: 'claude',
      previousModel: 'claude-sonnet',
      currentProvider: 'codex',
      currentModel: 'gpt-5',
      stepName: 'reviewers',
      reportDir: 'test-report-dir',
      origin: reviewerOperationOrigin(RATE_LIMITED_REVIEW),
    },
  };
}

/** The run loop gives back the step iterations of a rate-limited attempt before it retries the step. */
function giveBackConsumedStepIterations(state: WorkflowState, step: WorkflowStep, result: StepRunResult): void {
  for (const stepName of new Set(result.consumedStepIterations ?? [step.name])) {
    decrementStepIteration(state, stepName);
  }
}

describe('ParallelRunner terminal sub-step statuses', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { currentSessionId: undefined, expectedSessionId: 'fresh-session' },
    { currentSessionId: 'concurrent-session', expectedSessionId: 'concurrent-session' },
  ])('handles recovered workflow_call sessions after a sibling removes its expected session ($currentSessionId)', async ({
    currentSessionId,
    expectedSessionId,
  }) => {
    const { deps } = makeRunner();
    const state = makeState();
    const sessionKey = 'shared-reviewer-session';
    state.personaSessions.set(sessionKey, 'old-session');
    const workflowCallStep = makeStep({
      kind: 'workflow_call',
      name: 'delegate',
      call: 'child',
      rules: [makeRule('COMPLETE', 'COMPLETE')],
    });
    const step = makeStep({
      name: 'reviewers',
      instruction: 'Run delegated review',
      parallel: [workflowCallStep],
      rules: [makeRule('all("COMPLETE")', 'COMPLETE')],
    });
    const workflowCallRunner = {
      activateInvocation: vi.fn<WorkflowCallRunner['activateInvocation']>((call, _iteration, occurrence, resumeStackPrefix) => ({
        stepName: call.name, occurrence, resumeStackPrefix, fail: vi.fn(), cancel: vi.fn(),
      })),
      resolveRuntime: vi.fn<WorkflowCallRunner['resolveRuntime']>(),
      runIsolated: vi.fn<WorkflowCallRunner['runIsolated']>().mockImplementation(async () => {
        if (currentSessionId === undefined) state.personaSessions.delete(sessionKey);
        else state.personaSessions.set(sessionKey, currentSessionId);
        return {
          result: { response: makeAgentResponse({ persona: 'child' }), instruction: '' },
          sessionUpdates: new Map([[sessionKey, {
            expectedSessionId: 'old-session',
            sessionId: 'fresh-session',
            removedSessionIds: ['old-session'],
          }]]),
          sessionDiscards: [],
          stateSync: { iteration: state.iteration },
        };
      }),
    };
    const runner = new ParallelRunner({
      ...deps,
      getCurrentWorkflowStack: () => [makeWorkflowResumePointEntry({ step: step.name, kind: 'parallel' })],
      getWorkflowCallRunner: () => workflowCallRunner as unknown as WorkflowCallRunner,
    });
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) state.personaSessions.delete(key);
      else state.personaSessions.set(key, sessionId);
    });
    vi.mocked(mockRuleEvaluation).mockImplementation((evaluatedStep) => (
      evaluatedStep.name === step.name ? { index: 0, method: 'aggregate' } : undefined
    ));

    const result = await runner.runParallelStep(step, state, 'Run delegated review', 5, updatePersonaSession);

    expect(result.response.status).toBe('done');
    expect(state.personaSessions.get(sessionKey)).toBe(expectedSessionId);
    if (currentSessionId === undefined) {
      expect(updatePersonaSession).toHaveBeenCalledWith(sessionKey, 'fresh-session');
    } else {
      expect(updatePersonaSession).not.toHaveBeenCalledWith(sessionKey, 'fresh-session');
    }
  });

  it('publishes each direct branch result independently of the merged output', async () => {
    const { runner, deps } = makeRunner();
    const engine = new EventEmitter();
    const accept = vi.fn();
    observeSteps(engine, accept);
    vi.mocked(deps.emitEvent).mockImplementation((event, ...args) => { engine.emit(event, ...args); });
    queueAgentResponse(makeAgentResponse({ content: 'a'.repeat(9000) }));
    const second = deferred<AgentResponse>();
    queueAgentResponse(second.promise);
    const running = runner.runParallelStep(makeParallelStep(), makeState(), 'task', 5, vi.fn());
    try {
      await vi.waitFor(() => expect(accept).toHaveBeenCalledOnce());
      expect(accept).toHaveBeenCalledWith(expect.objectContaining({ truncated: true, content: 'a'.repeat(8192) }));
    } finally {
      second.resolve(makeAgentResponse({ content: 'second result' }));
      await running;
    }
    expect(accept).toHaveBeenCalledTimes(2);
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({ truncated: false, content: 'second result' }));
  });

  it.each([false, true])('releases each sub-step display after execution (provider throws=%s)', async (throws) => {
    const { runner, deps } = makeRunner();
    deps.engineOptions.onStream = vi.fn();
    const flush = vi.spyOn(ParallelLogger.prototype, 'flushSubStep');
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    if (throws) queueAgentRejection(new Error('provider rejected'));
    else queueAgentResponse(makeAgentResponse({}));
    queueAgentResponse(makeAgentResponse({}));

    await runner.runParallelStep(makeParallelStep(), makeState(), 'task', 5, vi.fn());

    expect(flush.mock.calls.map(([name]) => name).sort()).toEqual(['ai-antipattern-review-2nd', 'security-review']);
    write.mockRestore();
  });
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(mockRuleEvaluation).mockImplementation((step) => {
      return step.name === 'security-review'
        ? { index: 0, method: 'phase3_tag' }
        : undefined;
    });
  });

  it.each([
    { features: 'machine check', abortSource: 'sub-step deadline' },
    { features: 'workflow_call', abortSource: 'sub-step deadline' },
    { features: 'machine check', abortSource: 'workflow signal' },
  ])('aborts a running provider with the $abortSource in a parallel with a $features', async ({
    features,
    abortSource,
  }) => {
    const timeoutMs = 60_000;
    const providerInfo = {
      provider: 'opencode' as const,
      model: 'opencode/test-model',
      providerOptions: { opencode: { guards: { callTimeoutMs: timeoutMs } } },
    };
    const { deps } = makeRunner();
    const workflow = new AbortController();
    const subStepSignalContext = createWorkflowStepAbortSignalContext(workflow.signal);
    const deadlines = new Map<string, ReturnType<typeof createWorkflowStepDeadline>>();
    const deadlineContext: WorkflowStepExecutionDeadlineContext = {
      begin: (key, { provider, providerOptions }) => {
        const deadline = createWorkflowStepDeadline(provider, providerOptions, undefined);
        deadlines.set(key, deadline);
        return deadline;
      },
      finish: (key) => {
        deadlines.get(key)?.dispose();
        deadlines.delete(key);
      },
      runWith: subStepSignalContext.runWith,
    };
    vi.mocked(deps.optionsBuilder.resolveStepProviderModel).mockReturnValue(providerInfo);
    vi.mocked(deps.optionsBuilder.resolveStepProviderModelBeforeAutoRouting).mockReturnValue(providerInfo);
    vi.mocked(deps.optionsBuilder.buildAgentOptions).mockImplementation(() => ({
      cwd: deps.getCwd(),
      resolvedProvider: providerInfo.provider,
      resolvedModel: providerInfo.model,
      resolvedProviderOptions: providerInfo.providerOptions,
      abortSignal: subStepSignalContext.getAbortSignal(),
    }));
    const step = makeParallelStep();
    const worker = makeReviewStep('worker');
    const state = makeState();
    state.stepIterations.set(step.name, 1);
    const resumeStack = [makeWorkflowResumePointEntry({ step: step.name, kind: 'parallel' })];
    const workflowCallRunner = {
      activateInvocation: vi.fn<WorkflowCallRunner['activateInvocation']>((call, _iteration, occurrence, resumeStackPrefix) => ({
        stepName: call.name, occurrence, resumeStackPrefix, fail: vi.fn(), cancel: vi.fn(),
      })),
      resolveRuntime: vi.fn<WorkflowCallRunner['resolveRuntime']>(),
      runIsolated: vi.fn<WorkflowCallRunner['runIsolated']>().mockResolvedValue({
        result: { response: makeAgentResponse({ persona: 'child' }), instruction: '' },
        sessionUpdates: new Map(),
        sessionDiscards: [],
        stateSync: { iteration: state.iteration },
      }),
    };
    if (features === 'machine check') {
      worker.machineChecks = [makeRequiredMachineCheck()];
      step.parallel = [worker];
    } else {
      step.parallel = [worker, makeStep({ kind: 'workflow_call', name: 'delegate', call: 'child' })];
    }
    const runner = new ParallelRunner({
      ...deps,
      engineOptions: { ...deps.engineOptions, abortSignal: workflow.signal },
      getAbortSignal: abortSource === 'workflow signal'
        ? subStepSignalContext.getAbortSignal
        : () => workflow.signal,
      getCurrentWorkflowStack: () => resumeStack,
      getWorkflowCallRunner: () => workflowCallRunner as unknown as WorkflowCallRunner,
    });
    const cleanup = new AbortController();
    const onProviderAbort = vi.fn();
    vi.mocked(runAgent).mockImplementation(async (_persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: 'system prompt', userInstruction: instruction });
      const signal = options.abortSignal;
      if (signal === undefined) throw new Error('The provider must receive an abort signal');
      signal.throwIfAborted();
      await once(signal, 'abort', { signal: cleanup.signal });
      onProviderAbort(signal.reason);
      return makeAgentResponse({ status: 'error' });
    });

    vi.useFakeTimers();
    const execution = runner.runParallelStep(step, state, 'task', 5, vi.fn(), undefined, 1, deadlineContext);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(runAgent).toHaveBeenCalledOnce();
      const deadlineSignal = vi.mocked(deps.optionsBuilder.buildAgentOptions).mock.results[0]?.value.abortSignal;
      expect(deadlineSignal?.aborted).toBe(false);
      expect(onProviderAbort).not.toHaveBeenCalled();

      if (abortSource === 'workflow signal') {
        workflow.abort(new Error('workflow cancelled'));
        await vi.advanceTimersByTimeAsync(0);
        expect(onProviderAbort).toHaveBeenCalledExactlyOnceWith(workflow.signal.reason);
        expect(deadlineSignal?.aborted).toBe(false);
      } else {
        await vi.advanceTimersByTimeAsync(timeoutMs);
        expect(deadlineSignal?.aborted).toBe(true);
        expect(workflow.signal.aborted).toBe(false);
        expect(onProviderAbort).toHaveBeenCalledExactlyOnceWith(deadlineSignal?.reason);
      }

      expect((await execution).response.status).toBe('error');
      expect(deadlines.size).toBe(0);
    } finally {
      cleanup.abort();
      try {
        await execution;
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it.each(['distinct', 'shared'] as const)('expires only the checked step deadline with %s providers', async (providers) => {
    const { deps } = makeRunner();
    if (providers === 'distinct') configureDistinctProviderInfo(deps);
    const checked = makeReviewStep('ai-antipattern-review-2nd');
    checked.machineChecks = [makeRequiredMachineCheck()];
    const sibling = makeReviewStep('security-review');
    const step = makeStep({ name: 'reviewers', parallel: [checked, sibling] });
    const state = makeState();
    const workflow = new AbortController();
    const checkedTimeoutMs = 60_000;
    const signalContext = createWorkflowStepAbortSignalContext(workflow.signal);
    const activeDeadlines = new Map<string, ReturnType<typeof createWorkflowStepDeadline>>();
    const begin = vi.fn<WorkflowStepExecutionDeadlineContext['begin']>((key, { provider, providerOptions }) => {
      const options = key === `parallel:${checked.name}`
        ? { claude: { guards: { callTimeoutMs: checkedTimeoutMs } } }
        : providerOptions;
      const deadline = createWorkflowStepDeadline(provider, options, workflow.signal);
      activeDeadlines.set(key, deadline);
      return deadline;
    });
    const deadlineContext: WorkflowStepExecutionDeadlineContext = {
      begin,
      finish: (key) => {
        activeDeadlines.get(key)?.dispose();
        activeDeadlines.delete(key);
      },
      runWith: signalContext.runWith,
    };
    vi.mocked(deps.optionsBuilder.buildAgentOptions).mockImplementation(() => ({
      cwd: deps.getCwd(),
      abortSignal: signalContext.getAbortSignal(),
    }));
    const runner = new ParallelRunner({ ...deps, getAbortSignal: signalContext.getAbortSignal });
    const providerAborted = vi.fn();
    const siblingEvents = new EventEmitter();
    const cleanup = new AbortController();
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: 'system prompt', userInstruction: instruction });
      const signal = options.abortSignal;
      if (signal === undefined) throw new Error('The provider must receive an abort signal');
      signal.throwIfAborted();
      const aborted = once(signal, 'abort', { signal: cleanup.signal }).then(() => {
        providerAborted(persona, signal.reason);
        return makeAgentResponse({ persona, status: 'error', failureCategory: 'external_abort' });
      });
      return persona === sibling.persona
        ? Promise.race([
          aborted,
          once(siblingEvents, 'finish', { signal: cleanup.signal }).then(() => makeAgentResponse({ persona })),
        ])
        : aborted;
    });

    vi.useFakeTimers();
    const execution = runner.runParallelStep(step, state, 'task', 5, vi.fn(), undefined, 1, deadlineContext);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(runAgent).toHaveBeenCalledTimes(2);
      expect(begin).toHaveBeenCalledWith(`parallel:${checked.name}`, expect.objectContaining({ provider: 'claude' }));
      expect(begin).toHaveBeenCalledWith(`parallel:${sibling.name}`, expect.objectContaining({
        provider: providers === 'shared' ? 'claude' : SECURITY_PROVIDER_INFO.provider,
      }));
      const calls = vi.mocked(runAgent).mock.calls;
      const checkedSignal = calls.find(([persona]) => persona === checked.persona)?.[2].abortSignal;
      const siblingSignal = calls.find(([persona]) => persona === sibling.persona)?.[2].abortSignal;
      expect(checkedSignal?.aborted).toBe(false);
      expect(siblingSignal?.aborted).toBe(false);
      expect(providerAborted).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(checkedTimeoutMs);

      expect(checkedSignal?.aborted).toBe(true);
      expect(providerAborted).toHaveBeenCalledExactlyOnceWith(checked.persona, checkedSignal?.reason);
      expect(siblingSignal?.aborted).toBe(false);
      expect(workflow.signal.aborted).toBe(false);
      siblingEvents.emit('finish');
      await execution;
      expect(state.stepOutputs.get(sibling.name)?.status).toBe('done');
      expect(activeDeadlines.size).toBe(0);
    } finally {
      cleanup.abort();
      try {
        await execution;
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('cancels the running sibling and never starts the queued sibling after check exhaustion', async ({ onTestFinished }) => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-parallel-machine-check-'));
    const cleanup = new AbortController();
    let execution: ReturnType<ParallelRunner['runParallelStep']> | undefined;
    onTestFinished(async () => {
      cleanup.abort();
      try {
        await execution;
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    const changedFile = 'changed.ts';
    writeFileSync(join(projectDir, changedFile), 'if (format) run({ format }); else run();\n');
    const check = makeRequiredMachineCheck();
    const checked = makeReviewStep('checked');
    checked.machineChecks = [check];
    const sibling = makeReviewStep('sibling');
    const queued = makeReviewStep('queued');
    const step = makeStep({ name: 'reviewers', concurrency: 2, parallel: [checked, sibling, queued] });
    const state = makeState();
    const workflow = new AbortController();
    const subStepDeadline = new AbortController();
    const machineCheckAttempts = new MachineCheckAttemptTracker();
    const machineCheckEvidence: MachineCheckEvidence[] = [];
    const runPaths = buildRunPaths(projectDir, 'run-1');
    const { deps } = makeRunner({ projectDir });
    vi.mocked(deps.optionsBuilder.buildAgentOptions).mockReturnValue({
      cwd: projectDir,
      abortSignal: subStepDeadline.signal,
    });
    const runner = new ParallelRunner({
      ...deps,
      engineOptions: { ...deps.engineOptions, abortSignal: workflow.signal },
      getRunPaths: () => runPaths,
      getCurrentWorkflowStack: () => [{
        workflow: 'test', workflow_ref: 'test', step: step.name, kind: 'parallel', occurrence: 1,
      }],
      getReviewScope: () => ({
        kind: 'collected',
        repositoryRoot: projectDir,
        paths: [changedFile],
        source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
      }),
      machineCheckAttempts,
      machineCheckEvidence,
    });
    const siblingEvents = new EventEmitter();
    const siblingStarted = once(siblingEvents, 'started', { signal: cleanup.signal });
    const onSiblingAbort = vi.fn();
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: 'system prompt', userInstruction: instruction });
      if (persona === checked.persona) {
        await siblingStarted;
        return makeAgentResponse({ persona });
      }
      if (persona !== sibling.persona) throw new Error(`Unexpected provider persona: ${persona}`);
      const signal = options.abortSignal;
      if (signal === undefined) throw new Error('The sibling provider must receive an abort signal');
      signal.throwIfAborted();
      const aborted = once(signal, 'abort', { signal: cleanup.signal });
      const captureEvidence = () => onSiblingAbort([...machineCheckEvidence]);
      signal.addEventListener('abort', captureEvidence, { once: true });
      siblingEvents.emit('started');
      try {
        await aborted;
      } finally {
        signal.removeEventListener('abort', captureEvidence);
      }
      return makeAgentResponse({
        persona,
        status: 'error',
        content: '',
        error: 'Provider cancelled',
        failureCategory: 'external_abort',
      });
    });

    execution = runner.runParallelStep(
      step, state, 'task', 5, vi.fn(), undefined, undefined, undefined,
      machineCheckAttempts.beginStep(step.name, step.name),
    );
    const [result] = await Promise.all([execution, siblingStarted]);

    expect(vi.mocked(runAgent).mock.calls.map(([persona]) => persona).sort()).toEqual([checked.persona, sibling.persona].sort());
    expect(onSiblingAbort).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([
      expect.objectContaining({ stepName: checked.name, status: 'FAIL', exhausted: true }),
    ]));
    expect(workflow.signal.aborted).toBe(false);
    expect(subStepDeadline.signal.aborted).toBe(false);
    expect(state.stepOutputs.get(sibling.name)?.status).toBe('error');
    expect(result.response).toMatchObject({
      status: 'error',
      machineCheckAbort: true,
      machineCheckEvidence: {
        uses: check.uses,
        stepName: checked.name,
        status: 'FAIL',
        attempt: 1,
        maxAttempts: 1,
        exhausted: true,
      },
    });
  });

  it('records an error for the sibling waiting for the only slot after required check exhaustion', async ({ onTestFinished }) => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-parallel-machine-check-'));
    onTestFinished(() => rmSync(projectDir, { recursive: true, force: true }));

    const changedFile = 'changed.ts';
    writeFileSync(join(projectDir, changedFile), 'if (format) run({ format }); else run();\n');
    const checked = makeReviewStep('checked');
    checked.machineChecks = [makeRequiredMachineCheck()];
    const sibling = makeReviewStep('sibling');
    const step = makeStep({ name: 'reviewers', concurrency: 1, parallel: [checked, sibling] });
    const state = makeState();
    const machineCheckAttempts = new MachineCheckAttemptTracker();
    const runPaths = buildRunPaths(projectDir, 'run-1');
    const { deps } = makeRunner({ projectDir });
    const runner = new ParallelRunner({
      ...deps,
      getRunPaths: () => runPaths,
      getCurrentWorkflowStack: () => [{
        workflow: 'test', workflow_ref: 'test', step: step.name, kind: 'parallel', occurrence: 1,
      }],
      getReviewScope: () => ({
        kind: 'collected',
        repositoryRoot: projectDir,
        paths: [changedFile],
        source: { kind: 'working_tree', baseRange: { kind: 'base_branch_head' } },
      }),
      machineCheckAttempts,
      machineCheckEvidence: [],
    });
    mockResponsesByPersona({
      [checked.name]: makeAgentResponse({ persona: checked.name }),
      [sibling.name]: makeAgentResponse({ persona: sibling.name }),
    });

    const result = await runner.runParallelStep(
      step, state, 'task', 5, vi.fn(), undefined, undefined, undefined,
      machineCheckAttempts.beginStep(step.name, step.name),
    );

    expect(vi.mocked(runAgent).mock.calls.map(([persona]) => persona)).toEqual([checked.name]);
    expect(state.stepOutputs.get(sibling.name)?.status).toBe('error');
    expect(result.response).toMatchObject({
      status: 'error',
      machineCheckAbort: true,
      machineCheckEvidence: { stepName: checked.name, status: 'FAIL', exhausted: true },
    });
  });

  it.each([
    { failureCategory: 'credential_binding_changed', recordsMissingReports: false },
    { failureCategory: 'session_continuation_unsupported', recordsMissingReports: false },
    { failureCategory: 'session_verification_failed', recordsMissingReports: true },
  ] as const)(
    'preserves terminal report failure $failureCategory in the parent without retry or judgment', async ({
      failureCategory, recordsMissingReports,
    }) => {
      const { runner, deps, reportDir } = makeRunner();
      const step = makeErrorAwareParallelStep();
      const reportChild = makeReviewStep('ai-antipattern-review-2nd');
      const reportName = 'review.md';
      reportChild.outputContracts = [{ name: reportName, format: 'markdown' }];
      step.parallel = [reportChild, makeReviewStep('security-review')];
      const recordMissingReports = vi.mocked(deps.stepExecutor.recordMissingReportGenerations);
      recordMissingReports.mockReturnValue([reportName]);
      queueAgentResponse(makeAgentResponse({ sessionId: 'first-session' }));
      queueAgentResponse(makeAgentResponse({ sessionId: 'second-session' }));
      vi.mocked(runReportPhase).mockRejectedValueOnce(new ReportPhaseGenerationError(
        'terminal report failure', 'provider_error',
        { requiresFreshPhase1: false, failureReasons: [] }, failureCategory, 'terminal report failure',
      ));
      const result = await runner.runParallelStep(step, makeState(), 'task', 5, vi.fn());
      expect(result.response).toMatchObject({ status: 'error', failureCategory });
      expect(result.workflowCallFailure).toMatchObject({ failureCategory });
      expect(recordMissingReports.mock.calls).toStrictEqual(
        recordsMissingReports ? [[reportChild, reportDir, new Set()]] : [],
      );
      expect(runAgent).toHaveBeenCalledTimes(2);
      // The report-failing child must not reach Phase 3; the other child may.
      expect(vi.mocked(runStatusJudgmentPhase).mock.calls.every(([child]) => child.name !== reportChild.name)).toBe(true);
    },
  );

  it('keeps configured provider/model preflight for agent sub-steps', async () => {
    const { runner, deps } = makeRunner();
    const failure = new Error('configured provider preflight failed');
    const resolveBeforeAutoRouting = vi.mocked(
      deps.optionsBuilder.resolveStepProviderModelBeforeAutoRouting,
    );
    resolveBeforeAutoRouting.mockImplementation((step) => {
      if (step.name === 'security-review') {
        throw failure;
      }
      return { provider: 'claude', model: 'claude-sonnet' };
    });

    await expect(
      runner.runParallelStep(makeParallelStep(), makeState(), 'test task', 5, vi.fn()),
    ).rejects.toBe(failure);

    expect(resolveBeforeAutoRouting.mock.calls.map(([step]) => step.name)).toEqual([
      'ai-antipattern-review-2nd',
      'security-review',
    ]);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it('keeps final provider/model preflight for agent sub-steps', async () => {
    const { runner, deps } = makeRunner();
    const failure = new Error('final provider preflight failed');
    const resolveProviderModel = vi.mocked(deps.optionsBuilder.resolveStepProviderModel);
    resolveProviderModel.mockImplementation((step) => {
      if (step.name === 'security-review') {
        throw failure;
      }
      return { provider: 'claude', model: 'claude-sonnet' };
    });

    await expect(
      runner.runParallelStep(makeParallelStep(), makeState(), 'test task', 5, vi.fn()),
    ).rejects.toBe(failure);

    expect(resolveProviderModel.mock.calls.map(([step]) => step.name)).toEqual([
      'reviewers',
      'ai-antipattern-review-2nd',
      'security-review',
    ]);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it('returns parent error when one sub-step returns error and another approves', async () => {
    const { runner } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'error',
      content: 'Reconnecting... 2/5',
      error: 'timeout waiting for child process to exit',
      failureCategory: 'provider_error',
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[SECURITY-REVIEW:1] approved',
    }));
    // error 席は新セッションで1回再試行される。terminal のままにするため
    // 再試行分も同じエラーを返す
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'error',
      content: 'Reconnecting... 2/5',
      error: 'timeout waiting for child process to exit',
      failureCategory: 'provider_error',
    }));

    const result = await runner.runParallelStep(step, state, 'test task', 5, vi.fn());

    expect(result.response.status).toBe('error');
    expect(result.response.persona).toBe('reviewers');
    expect(result.response.error).toContain('timeout waiting for child process to exit');
    expect(result.response.failureCategory).toBe('provider_error');
    expect(result.response.content).toBeTruthy();
    expect(state.stepOutputs.get('reviewers')).toBe(result.response);
    expect(state.lastOutput).toBe(result.response);
  });

  it('parse error で落ちた sub-step だけを新規セッションで再実行し、他の sub-step を再実行せず集約ルールを評価する', async () => {
    const { runner, deps } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    const staleSessionId = 'stale-session';
    const subSessionKey = '["ai-antipattern-review-2nd","claude-sdk","claude-sonnet"]';
    state.personaSessions.set(subSessionKey, staleSessionId);
    vi.mocked(deps.optionsBuilder.buildAgentOptions).mockImplementation(((stepOptions: WorkflowStep) => (
      stepOptions.name === 'ai-antipattern-review-2nd' ? { sessionId: staleSessionId } : {}
    )) as never);
    vi.mocked(mockRuleEvaluation).mockImplementation((evaluatedStep) => {
      if (evaluatedStep.name === 'reviewers') return { index: 0, method: 'phase3_tag' };
      if (evaluatedStep.name === 'security-review') return { index: 0, method: 'phase3_tag' };
      return undefined;
    });
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'error',
      content: '',
      error: 'provider stream parse error: Failed to parse item: invalid stdout line',
      failureCategory: 'provider_stream_parse_error',
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[SECURITY-REVIEW:1] approved',
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      content: '[AI-ANTIPATTERN-REVIEW:1] approved',
      sessionId: 'fresh-session',
    }));

    const updateSession = vi.fn();
    const result = await runner.runParallelStep(step, state, 'test task', 5, updateSession);

    expect(result.response.status).toBe('done');
    expect(result.response.matchedRuleIndex).toBe(0);
    expect(runAgent).toHaveBeenCalledTimes(3);
    const retriedCall = vi.mocked(runAgent).mock.calls[2];
    expect(retriedCall?.[0]).toBe('ai-antipattern-review-2nd');
    expect(retriedCall?.[2].sessionId).toBeUndefined();
    expect(updateSession).toHaveBeenCalledWith(subSessionKey, undefined);
    expect(updateSession).toHaveBeenLastCalledWith(subSessionKey, 'fresh-session');
  });

  it('recovers only the failed reviewer among five reviewers and preserves the four successful outputs', async () => {
    const { runner } = makeRunner();
    const names = ['coding-review', 'security-review', 'architecture-review', 'testing-review', 'ai-antipattern-review'];
    const step = makeStep({
      name: 'reviewers', instruction: 'Review', parallel: names.map(makeReviewStep),
      rules: [makeRule('all("approved")', 'COMPLETE')],
    });
    const state = makeState();
    const successfulResponses = new Map(names.map((name) => [name, makeAgentResponse({
      persona: name, content: `approved: ${name}`, sessionId: `session-${name}`,
    })]));
    const calls = new Map<string, number>();
    vi.mocked(mockRuleEvaluation).mockReturnValue({ index: 0, method: 'phase3_tag' });
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: 'system', userInstruction: instruction });
      const name = persona!;
      const count = (calls.get(name) ?? 0) + 1;
      calls.set(name, count);
      if (name === 'coding-review' && count === 1) {
        return makeAgentResponse({ persona: name, status: 'error', content: '',
          error: 'provider stream parse error', failureCategory: 'provider_stream_parse_error' });
      }
      return successfulResponses.get(name)!;
    });

    const result = await runner.runParallelStep(step, state, 'Review', 5, vi.fn());

    expect(result.response.status).toBe('done');
    expect(result.response.matchedRuleIndex).toBe(0);
    expect(Object.fromEntries(calls)).toEqual(Object.fromEntries(names.map((name) => [name, name === 'coding-review' ? 2 : 1])));
    const retryCall = vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === 'coding-review')[1]!;
    expect(retryCall[2].sessionId).toBeUndefined();
    for (const name of names) {
      expect(state.stepOutputs.get(name)).toMatchObject(successfulResponses.get(name)!);
      expect(result.response.content).toContain(`approved: ${name}`);
    }
  });

  it('propagates the sum of child retry counts to the aggregated response', async () => {
    const { runner } = makeRunner();
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      content: '[AI-ANTIPATTERN-REVIEW:1] approved',
      retryCount: 2,
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[SECURITY-REVIEW:1] approved',
      retryCount: 1,
    }));

    const result = await runner.runParallelStep(makeParallelStep(), makeState(), 'test task', 5, vi.fn());

    expect(result.response.status).toBe('done');
    expect(result.response.retryCount).toBe(3);
  });

  it('明示した any("error") で part timeout を集約し、親を done として再試行ルールへ渡す', async () => {
    const { runner } = makeRunner();
    const step = makeErrorAwareParallelStep();
    const state = makeState();
    vi.mocked(mockRuleEvaluation).mockImplementation((evaluatedStep) => {
      if (evaluatedStep.name === 'reviewers') return { index: 0, method: 'phase3_tag' };
      if (evaluatedStep.name === 'security-review') return { index: 0, method: 'phase3_tag' };
      return undefined;
    });
    const timeout = makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'error',
      content: '',
      error: 'Part timeout after 100ms',
      failureCategory: 'part_timeout',
    });
    queueAgentResponse(timeout);
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[SECURITY-REVIEW:1] approved',
    }));
    queueAgentResponse(timeout);

    const result = await runner.runParallelStep(step, state, 'test task', 5, vi.fn());

    expect(result.response.status).toBe('done');
    expect(result.response.matchedRuleIndex).toBe(0);
    expect(result.response.content).toBeTruthy();
    expect(result.workflowCallFailure).toMatchObject({
      kind: 'step_error',
      failureCategory: 'part_timeout',
    });
  });

  it.each(['provider_stream_parse_error', 'rate_limited'] as const)(
    '%s の早期終端後は明示的 error 再試行を新しい1回目から数える',
    async (terminalKind) => {
      const { runner } = makeRunner();
      const step = makeErrorAwareParallelStep();
      vi.mocked(mockRuleEvaluation).mockImplementation((evaluatedStep) => {
        if (evaluatedStep.name === 'reviewers') return { index: 0, method: 'phase3_tag' };
        if (evaluatedStep.name === 'security-review') return { index: 0, method: 'phase3_tag' };
        return undefined;
      });
      const explicitError = makeAgentResponse({
        persona: 'ai-antipattern-review-2nd',
        status: 'error',
        content: '',
        error: 'Part timeout after 100ms',
        failureCategory: 'part_timeout',
      });
      const approved = makeAgentResponse({
        persona: 'security-review',
        content: '[SECURITY-REVIEW:1] approved',
      });
      const runExplicitError = async () => {
        queueAgentResponse(explicitError);
        queueAgentResponse(approved);
        queueAgentResponse(explicitError);
        return runner.runParallelStep(step, makeState(), 'test task', 5, vi.fn());
      };

      expect((await runExplicitError()).response.status).toBe('done');

      if (terminalKind === 'provider_stream_parse_error') {
        queueAgentRejection(createProviderStreamParseError('invalid provider stream'));
      } else {
        queueAgentResponse(makeAgentResponse({
          persona: 'ai-antipattern-review-2nd',
          status: 'rate_limited',
          content: '',
          error: 'Rate limit exceeded.',
          errorKind: 'rate_limit',
        }));
      }
      queueAgentResponse(approved);

      const terminalResult = await runner.runParallelStep(
        step,
        makeState(),
        'test task',
        5,
        vi.fn(),
      );
      expect(terminalResult.response.status).toBe(
        terminalKind === 'provider_stream_parse_error' ? 'error' : 'rate_limited',
      );

      for (let attempt = 0; attempt < MAX_EXPLICIT_PARALLEL_ERROR_RETRIES; attempt++) {
        expect((await runExplicitError()).response.status).toBe('done');
      }

      const exceeded = await runExplicitError();
      expect(exceeded.response.status).toBe('error');
      expect(exceeded.workflowCallFailure?.reason).toContain(
        `explicit error retry limit (${MAX_EXPLICIT_PARALLEL_ERROR_RETRIES})`,
      );
    },
  );

  it('明示的 error 集約へ保存する詳細を機密除去後の UTF-8 byte 上限に収める', async () => {
    const { runner } = makeRunner();
    const step = makeErrorAwareParallelStep();
    const state = makeState();
    vi.mocked(mockRuleEvaluation).mockImplementation((evaluatedStep) => {
      if (evaluatedStep.name === 'reviewers') return { index: 0, method: 'phase3_tag' };
      if (evaluatedStep.name === 'security-review') return { index: 0, method: 'phase3_tag' };
      return undefined;
    });
    const oversizedError = `api_key=top-secret ${'界'.repeat(MAX_AGENT_FAILURE_MESSAGE_BYTES)}`;
    const errorResponse = makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'error',
      content: '',
      error: oversizedError,
      failureCategory: 'provider_error',
    });
    queueAgentResponse(errorResponse);
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[SECURITY-REVIEW:1] approved',
    }));
    queueAgentResponse(errorResponse);

    const result = await runner.runParallelStep(step, state, 'test task', 5, vi.fn());
    const detail = result.response.content
      .split('detail: ')[1]
      ?.split('\n\n---\n\n')[0];

    expect(result.response.status).toBe('done');
    expect(detail).toBeDefined();
    expect(Buffer.byteLength(detail ?? '', 'utf8')).toBeLessThanOrEqual(
      MAX_AGENT_FAILURE_MESSAGE_BYTES,
    );
    expect(detail).toContain('[TRUNCATED:');
    expect(detail).toContain('api_key=[REDACTED]');
    expect(detail).not.toContain('top-secret');
    expect(state.stepOutputs.get('reviewers')).toBe(result.response);
    expect(state.lastOutput).toBe(result.response);
  });

  it('passes engine childProcessEnv to parallel sub-step quality gates', async () => {
    const { runner, deps } = makeRunner();
    const childProcessEnv = { TAKT_OBSERVABILITY: '{"enabled":true}' };
    deps.engineOptions.childProcessEnv = childProcessEnv;
    const step = makeParallelStep();
    const state = makeState();
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      content: '[STEP:1] approved',
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[STEP:1] approved',
    }));

    await runner.runParallelStep(step, state, 'test task', 5, vi.fn());

    expect(deps.runQualityGates).toHaveBeenCalledWith(expect.objectContaining({
      childProcessEnv,
      step: expect.objectContaining({ name: 'ai-antipattern-review-2nd' }),
    }));
    expect(deps.runQualityGates).toHaveBeenCalledWith(expect.objectContaining({
      childProcessEnv,
      step: expect.objectContaining({ name: 'security-review' }),
    }));
    expect(deps.stepExecutor.completeReviewerResponse).not.toHaveBeenCalled();
  });

  it('preserves the OptionsBuilder abort signal for providers and command gates in an ordinary parallel', async () => {
    const { runner, deps } = makeRunner();
    const workflowSignal = new AbortController().signal;
    deps.engineOptions.abortSignal = workflowSignal;
    const step = makeParallelStep();
    if (!Array.isArray(step.parallel)) {
      throw new Error('parallel sub-steps are required for this test');
    }
    const subStepSignals = new Map<string, AbortSignal>();
    for (const subStep of step.parallel) {
      subStepSignals.set(subStep.name, new AbortController().signal);
      subStep.qualityGates = [{ type: 'command', name: 'verify', command: 'node --version' }];
    }
    vi.mocked(deps.optionsBuilder.buildAgentOptions).mockImplementation((subStep) => ({
      cwd: deps.getCwd(),
      abortSignal: subStepSignals.get(subStep.name),
    }));
    queueAgentResponse(makeAgentResponse({ persona: 'ai-antipattern-review-2nd' }));
    queueAgentResponse(makeAgentResponse({ persona: 'security-review' }));

    await runner.runParallelStep(step, makeState(), 'test task', 5, vi.fn());

    expect(runAgent).toHaveBeenCalledTimes(2);
    expect(deps.runQualityGates).toHaveBeenCalledTimes(2);
    for (const [name, signal] of subStepSignals) {
      const providerCall = vi.mocked(runAgent).mock.calls.find(([, instruction]) => instruction === `instruction:${name}`);
      const gateCall = vi.mocked(deps.runQualityGates).mock.calls.find(([options]) => options.step.name === name);
      expect(providerCall?.[2].abortSignal, name).toBe(signal);
      expect(gateCall?.[0].signal, name).toBe(signal);
    }
  });

  it('records command quality gate metrics from parallel sub-steps when observability is enabled', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-parallel-quality-gate-metrics-'));
    try {
      const { runner } = makeRunner({
        projectDir,
        observabilityEnabled: true,
        observabilityRunId: 'run-1',
        runQualityGates: runRealQualityGates,
      });
      const step = makeParallelStep();
      if (!Array.isArray(step.parallel)) {
        throw new Error('parallel sub-steps are required for this test');
      }
      for (const subStep of step.parallel) {
        subStep.qualityGates = [
          {
            type: 'command',
            name: `${subStep.name}-gate`,
            command: 'node -e "process.exit(0)"',
          },
        ];
      }
      const state = makeState();
      queueAgentResponse(makeAgentResponse({
        persona: 'ai-antipattern-review-2nd',
        content: '[STEP:1] approved',
      }));
      queueAgentResponse(makeAgentResponse({
        persona: 'security-review',
        content: '[STEP:1] approved',
      }));

      const points = await collectMetricPoints(async () => {
        await runner.runParallelStep(step, state, 'test task', 5, vi.fn());
      });

      expect(metricPoint(points, 'takt.quality_gate.results', {
        'takt.run.id': 'run-1',
        'takt.workflow.name': 'test-workflow',
        'takt.step.name': 'ai-antipattern-review-2nd',
        'takt.quality_gate.name': 'ai-antipattern-review-2nd-gate',
        'takt.quality_gate.result': 'pass',
      })?.value).toBe(1);
      expect(metricPoint(points, 'takt.quality_gate.results', {
        'takt.run.id': 'run-1',
        'takt.workflow.name': 'test-workflow',
        'takt.step.name': 'security-review',
        'takt.quality_gate.name': 'security-review-gate',
        'takt.quality_gate.result': 'pass',
      })?.value).toBe(1);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('records command quality gate pass and fail results from parallel sub-steps when observability is enabled', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-parallel-quality-gate-fail-metrics-'));
    try {
      const { runner } = makeRunner({
        projectDir,
        observabilityEnabled: true,
        observabilityRunId: 'run-1',
        runQualityGates: runRealQualityGates,
      });
      const step = makeParallelStep();
      if (!Array.isArray(step.parallel)) {
        throw new Error('parallel sub-steps are required for this test');
      }
      for (const subStep of step.parallel) {
        subStep.qualityGates = [
          {
            type: 'command',
            name: `${subStep.name}-gate`,
            command: subStep.name === 'ai-antipattern-review-2nd'
              ? 'node -e "process.exit(1)"'
              : 'node -e "process.exit(0)"',
          },
        ];
      }
      const state = makeState();
      queueAgentResponse(makeAgentResponse({
        persona: 'ai-antipattern-review-2nd',
        content: '[STEP:1] approved',
      }));
      queueAgentResponse(makeAgentResponse({
        persona: 'security-review',
        content: '[STEP:1] approved',
      }));

      const points = await collectMetricPoints(async () => {
        await runner.runParallelStep(step, state, 'test task', 5, vi.fn());
      });

      expect(metricPoint(points, 'takt.quality_gate.results', {
        'takt.run.id': 'run-1',
        'takt.workflow.name': 'test-workflow',
        'takt.step.name': 'ai-antipattern-review-2nd',
        'takt.quality_gate.name': 'ai-antipattern-review-2nd-gate',
        'takt.quality_gate.result': 'fail',
      })?.value).toBe(1);
      expect(metricPoint(points, 'takt.quality_gate.results', {
        'takt.run.id': 'run-1',
        'takt.workflow.name': 'test-workflow',
        'takt.step.name': 'security-review',
        'takt.quality_gate.name': 'security-review-gate',
        'takt.quality_gate.result': 'pass',
      })?.value).toBe(1);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('returns parent error with rejected promise detail', async () => {
    const { runner } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    queueAgentRejection(new Error('Session resume failed'));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[SECURITY-REVIEW:1] approved',
    }));

    const result = await runner.runParallelStep(step, state, 'test task', 5, vi.fn());

    expect(result.response.status).toBe('error');
    expect(result.response.error).toContain('Session resume failed');
    expect(result.response.content).toBeTruthy();
    expect(state.stepOutputs.get('ai-antipattern-review-2nd')?.error).toBe('Session resume failed');
  });

  it('returns parent blocked when one sub-step blocks and no sub-step errors', async () => {
    const { runner, deps } = makeRunner();
    vi.mocked(deps.stepExecutor.persistPreviousResponseSnapshot).mockImplementation(
      (targetState, stepName, stepIteration, content) => {
        targetState.previousResponseSourcePath = `.takt/runs/test/context/previous_responses/${stepName}.${stepIteration}.snapshot.md`;
        expect(content).toContain('Need user input before review can continue');
      },
    );
    const step = makeParallelStep();
    const state = makeState();
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'blocked',
      content: 'Need user input before review can continue',
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[SECURITY-REVIEW:1] approved',
    }));

    const result = await runner.runParallelStep(step, state, 'test task', 5, vi.fn());

    expect(result.response.status).toBe('blocked');
    expect(result.response.persona).toBe('reviewers');
    expect(result.response.content).toBeTruthy();
    expect(state.stepOutputs.get('reviewers')).toBe(result.response);
    expect(state.lastOutput).toBe(result.response);
    expect(deps.stepExecutor.persistPreviousResponseSnapshot).toHaveBeenCalledWith(
      state,
      'reviewers',
      1,
      result.response.content,
    );
    expect(state.previousResponseSourcePath).toBe('.takt/runs/test/context/previous_responses/reviewers.1.snapshot.md');
  });

  it('returns parent rate_limited with sub-step diagnostics and rate limit metadata', async () => {
    const { runner } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    const rateLimitInfo = {
      provider: 'claude' as const,
      detectedAt: new Date('2026-05-29T00:00:00.000Z'),
      source: 'stream_marker' as const,
      resetAtRaw: '2:30pm (Asia/Tokyo)',
    };
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'rate_limited',
      content: '',
      error: 'Rate limit exceeded. Please try again later.',
      errorKind: 'rate_limit',
      rateLimitInfo,
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[SECURITY-REVIEW:1] approved',
    }));

    const result = await runner.runParallelStep(step, state, 'test task', 5, vi.fn());

    expect(result.response.status).toBe('rate_limited');
    expect(result.response.persona).toBe('reviewers');
    expect(result.response.errorKind).toBe('rate_limit');
    expect(result.response.rateLimitInfo).toBe(rateLimitInfo);
    expect(result.providerInfo?.provider).toBe('claude');
    expect(result.response.error).toBe('Rate limit exceeded. Please try again later.');
    expect(state.stepOutputs.get('reviewers')).toBe(result.response);
    expect(state.lastOutput).toBe(result.response);
    expect(state.previousResponseSourcePath).toBeUndefined();
  });

  it('keeps every terminal sub-step in parent rate_limited diagnostics', async () => {
    const { runner } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    const rateLimitInfo = {
      provider: 'claude' as const,
      detectedAt: new Date('2026-05-29T00:00:00.000Z'),
      source: 'stream_marker' as const,
    };
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'rate_limited',
      content: '',
      error: 'Rate limit exceeded for ai reviewer.',
      errorKind: 'rate_limit',
      rateLimitInfo,
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      status: 'error',
      content: '',
      error: 'Security reviewer failed after retry.',
      failureCategory: 'provider_error',
    }));
    // 再試行分も同じエラー（terminal 維持）
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      status: 'error',
      content: '',
      error: 'Security reviewer failed after retry.',
      failureCategory: 'provider_error',
    }));


    const result = await runner.runParallelStep(step, state, 'test task', 5, vi.fn());

    expect(result.response.status).toBe('rate_limited');
    expect(result.response.content).toBeTruthy();
    expect(result.response.error).toBe('Rate limit exceeded for ai reviewer.');
    expect(result.response.failureCategory).toBeUndefined();
    expect(result.response.errorKind).toBe('rate_limit');
    expect(result.response.rateLimitInfo).toBe(rateLimitInfo);
    expect(result.workflowCallFailure).toBeUndefined();
  });

  it('uses one categorized error as the parent response and workflow failure source', async () => {
    const { runner } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'error',
      content: '',
      error: 'First generic failure.',
      errorKind: 'rate_limit',
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      status: 'error',
      content: '',
      error: 'Later provider failure.',
      failureCategory: 'provider_error',
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      status: 'error',
      content: '',
      error: 'Later provider failure.',
      failureCategory: 'provider_error',
    }));

    const result = await runner.runParallelStep(step, state, 'test task', 5, vi.fn());

    expect(result.response).toMatchObject({
      status: 'error',
      error: 'Later provider failure.',
      failureCategory: 'provider_error',
    });
    expect(result.response.content).toContain('First generic failure.');
    expect(result.response.content).toContain('Later provider failure.');
    expect(result.workflowCallFailure).toMatchObject({
      kind: 'step_error',
      step: 'security-review',
      reason: 'Later provider failure.',
      error: 'Later provider failure.',
      failureCategory: 'provider_error',
    });
  });

  it.each([false, true])(
    'keeps categorized error lineage when generic and provider failures are reversed (reversed=%s)',
    async (reversed) => {
      const { runner, deps } = makeRunner();
      configureDistinctProviderInfo(deps);
      mockResponsesByPersona({
        'ai-antipattern-review-2nd': makeAgentResponse({
          persona: 'ai-antipattern-review-2nd',
          status: 'error',
          content: '',
          error: 'Generic AI failure.',
          errorKind: 'rate_limit',
        }),
        'security-review': makeAgentResponse({
          persona: 'security-review',
          status: 'error',
          content: '',
          error: 'Categorized security failure.',
          failureCategory: 'provider_error',
        }),
      });

      const result = await runner.runParallelStep(
        makeParallelStepInOrder(reversed),
        makeState(),
        'test task',
        5,
        vi.fn(),
      );

      expect(result.response).toMatchObject({
        status: 'error',
        error: 'Categorized security failure.',
        failureCategory: 'provider_error',
      });
      expect(result.providerInfo).toEqual(SECURITY_PROVIDER_INFO);
      expect(result.workflowCallFailure).toMatchObject({
        step: 'security-review',
        reason: 'Categorized security failure.',
        error: 'Categorized security failure.',
        failureCategory: 'provider_error',
      });
      expect(result.terminalOperation).toBeUndefined();
      expect(result.response.content).toContain('Generic AI failure.');
      expect(result.response.content).toContain('Categorized security failure.');
    },
  );

  it.each([false, true])(
    'projects every provider-error primary field without generic sibling mixing (reversed=%s)',
    async (reversed) => {
      const { runner, deps } = makeRunner();
      configureDistinctProviderInfo(deps);
      const genericRateLimitInfo = {
        provider: 'claude' as const,
        detectedAt: new Date('2026-05-29T00:00:01.000Z'),
        source: 'error_text' as const,
      };
      mockResponsesByPersona({
        'ai-antipattern-review-2nd': makeAgentResponse({
          persona: 'ai-antipattern-review-2nd',
          status: 'error',
          content: '',
          error: 'Generic source error.',
          errorKind: 'rate_limit',
          rateLimitInfo: genericRateLimitInfo,
        }),
        'security-review': makeAgentResponse({
          persona: 'security-review',
          status: 'error',
          content: '',
          error: 'Provider source error.',
          failureCategory: 'provider_error',
        }),
      });

      const result = await runner.runParallelStep(
        makeParallelStepInOrder(reversed),
        makeState(),
        'test task',
        5,
        vi.fn(),
      );

      expect(result.response).toMatchObject({
        status: 'error',
        error: 'Provider source error.',
        failureCategory: 'provider_error',
      });
      expect(result.response.errorKind).toBeUndefined();
      expect(result.response.rateLimitInfo).toBeUndefined();
      expect(result.providerInfo).toEqual(SECURITY_PROVIDER_INFO);
      expect(result.workflowCallFailure).toMatchObject({
        step: 'security-review',
        reason: 'Provider source error.',
        error: 'Provider source error.',
        failureCategory: 'provider_error',
      });
      expect(result.terminalOperation).toEqual(undefined);
      expect(result.response.error).not.toContain('Generic source');
      expect(result.response.content).toContain('Generic source error.');
    },
  );

  it.each([false, true])(
    'projects every first generic primary field for equal-priority errors (reversed=%s)',
    async (reversed) => {
      const { runner, deps } = makeRunner();
      configureDistinctProviderInfo(deps);
      const securityRateLimitInfo = {
        provider: 'mock' as const,
        detectedAt: new Date('2026-05-29T00:00:02.000Z'),
        source: 'error_text' as const,
      };
      mockResponsesByPersona({
        'ai-antipattern-review-2nd': makeAgentResponse({
          persona: 'ai-antipattern-review-2nd',
          status: 'error',
          content: '',
          error: 'Generic source error.',
        }),
        'security-review': makeAgentResponse({
          persona: 'security-review',
          status: 'error',
          content: '',
          error: 'Provider seat generic error.',
          errorKind: 'rate_limit',
          rateLimitInfo: securityRateLimitInfo,
        }),
      });

      const result = await runner.runParallelStep(
        makeParallelStepInOrder(reversed),
        makeState(),
        'test task',
        5,
        vi.fn(),
      );
      const primaryStep = reversed ? 'security-review' : 'ai-antipattern-review-2nd';
      const primaryError = reversed ? 'Provider seat generic error.' : 'Generic source error.';
      const primaryProviderInfo = reversed ? SECURITY_PROVIDER_INFO : AI_PROVIDER_INFO;
      const secondaryError = reversed ? 'Generic source error.' : 'Provider seat generic error.';

      expect(result.response).toMatchObject({
        status: 'error',
        error: primaryError,
      });
      expect(result.response.failureCategory).toBeUndefined();
      expect(result.response.errorKind).toBeUndefined();
      expect(result.response.rateLimitInfo).toBeUndefined();
      expect(result.providerInfo).toEqual(primaryProviderInfo);
      expect(result.workflowCallFailure).toMatchObject({
        step: primaryStep,
        reason: primaryError,
        error: primaryError,
      });
      expect(result.workflowCallFailure?.failureCategory).toBeUndefined();
      expect(result.terminalOperation).toEqual(undefined);
      expect(result.response.error).not.toBe(secondaryError);
      expect(result.response.content).toContain(secondaryError);
    },
  );

  it.each([false, true])(
    'keeps one rejected primary as response and workflow failure source (reversed=%s)',
    async (reversed) => {
      const { runner } = makeRunner();
      vi.mocked(runAgent).mockImplementation(async (persona) => {
        throw new Error(`${persona ?? 'unknown'} rejected`);
      });
      const primaryStep = reversed ? 'security-review' : 'ai-antipattern-review-2nd';
      const secondaryStep = reversed ? 'ai-antipattern-review-2nd' : 'security-review';

      const result = await runner.runParallelStep(
        makeParallelStepInOrder(reversed),
        makeState(),
        'test task',
        5,
        vi.fn(),
      );

      expect(result.response).toMatchObject({
        status: 'error',
        error: `${primaryStep} rejected`,
      });
      expect(result.workflowCallFailure).toMatchObject({
        step: primaryStep,
        reason: `${primaryStep} rejected`,
        error: `${primaryStep} rejected`,
      });
      expect(result.response.content).toContain(`${primaryStep} rejected`);
      expect(result.response.content).toContain(`${secondaryStep} rejected`);
      expect(result.response.error).not.toContain(secondaryStep);
    },
  );

  it.each([false, true])(
    'keeps rate-limit lineage when rate and provider failures are reversed (reversed=%s)',
    async (reversed) => {
      const { runner, deps } = makeRunner();
      configureDistinctProviderInfo(deps);
      const rateLimitInfo = {
        provider: 'claude' as const,
        detectedAt: new Date('2026-05-29T00:00:00.000Z'),
        source: 'stream_marker' as const,
      };
      mockResponsesByPersona({
        'ai-antipattern-review-2nd': makeAgentResponse({
          persona: 'ai-antipattern-review-2nd',
          status: 'rate_limited',
          content: '',
          error: 'AI rate limit.',
          errorKind: 'rate_limit',
          rateLimitInfo,
        }),
        'security-review': makeAgentResponse({
          persona: 'security-review',
          status: 'error',
          content: '',
          error: 'Security provider failure.',
          failureCategory: 'provider_error',
        }),
      });

      const result = await runner.runParallelStep(
        makeParallelStepInOrder(reversed),
        makeState(),
        'test task',
        5,
        vi.fn(),
      );

      expect(result.response).toMatchObject({
        status: 'rate_limited',
        error: 'AI rate limit.',
        errorKind: 'rate_limit',
        rateLimitInfo,
      });
      expect(result.response.failureCategory).toBeUndefined();
      expect(result.providerInfo).toEqual(AI_PROVIDER_INFO);
      expect(result.workflowCallFailure).toBeUndefined();
      expect(result.terminalOperation).toEqual({
        origin: { stage: 'reviewer', reviewerStepName: 'ai-antipattern-review-2nd' },
        providerInfo: AI_PROVIDER_INFO,
      });
      expect(result.response.content).toContain('Security provider failure.');
    },
  );

  it.each([false, true])(
    'keeps error lineage and excludes blocked terminal metadata when siblings are reversed (reversed=%s)',
    async (reversed) => {
      const { runner, deps } = makeRunner();
      configureDistinctProviderInfo(deps);
      mockResponsesByPersona({
        'ai-antipattern-review-2nd': makeAgentResponse({
          persona: 'ai-antipattern-review-2nd',
          status: 'error',
          content: '',
          error: 'Selected generic error.',
          errorKind: 'rate_limit',
        }),
        'security-review': makeAgentResponse({
          persona: 'security-review',
          status: 'blocked',
          content: 'Blocked security review.',
        }),
      });

      const result = await runner.runParallelStep(
        makeParallelStepInOrder(reversed),
        makeState(),
        'test task',
        5,
        vi.fn(),
      );

      expect(result.response).toMatchObject({
        status: 'error',
        error: 'Selected generic error.',
      });
      expect(result.response.failureCategory).toBeUndefined();
      expect(result.response.errorKind).toBeUndefined();
      expect(result.providerInfo).toEqual(AI_PROVIDER_INFO);
      expect(result.workflowCallFailure).toMatchObject({
        step: 'ai-antipattern-review-2nd',
        reason: 'Selected generic error.',
        error: 'Selected generic error.',
      });
      expect(result.terminalOperation).toBeUndefined();
      expect(result.response.content).toContain('Blocked security review.');
    },
  );

  it.each([false, true])(
    'keeps the selected rate terminal operation when a blocked sibling is reversed (reversed=%s)',
    async (reversed) => {
      const { runner, deps } = makeRunner();
      configureDistinctProviderInfo(deps);
      mockResponsesByPersona({
        'ai-antipattern-review-2nd': makeAgentResponse({
          persona: 'ai-antipattern-review-2nd',
          status: 'rate_limited',
          content: '',
          error: 'Selected rate terminal.',
          errorKind: 'rate_limit',
        }),
        'security-review': makeAgentResponse({
          persona: 'security-review',
          status: 'blocked',
          content: 'Unselected blocked terminal.',
        }),
      });

      const result = await runner.runParallelStep(
        makeParallelStepInOrder(reversed),
        makeState(),
        'test task',
        5,
        vi.fn(),
      );

      expect(result.response).toMatchObject({
        status: 'rate_limited',
        error: 'Selected rate terminal.',
        errorKind: 'rate_limit',
      });
      expect(result.providerInfo).toEqual(AI_PROVIDER_INFO);
      expect(result.workflowCallFailure).toBeUndefined();
      expect(result.terminalOperation).toEqual({
        origin: { stage: 'reviewer', reviewerStepName: 'ai-antipattern-review-2nd' },
        providerInfo: AI_PROVIDER_INFO,
      });
      expect(result.terminalOperation).not.toEqual({
        origin: { stage: 'reviewer', reviewerStepName: 'security-review' },
        providerInfo: SECURITY_PROVIDER_INFO,
      });
      expect(result.response.content).toContain('Unselected blocked terminal.');
    },
  );

  it('uses a later parse failure for both parent response and step_error over an earlier categorized rate limit', async () => {
    const { runner } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'rate_limited',
      content: '',
      error: 'Rate limit exceeded for ai reviewer.',
      errorKind: 'rate_limit',
      failureCategory: 'provider_error',
      rateLimitInfo: {
        provider: 'claude',
        detectedAt: new Date('2026-05-29T00:00:00.000Z'),
        source: 'stream_marker',
      },
    }));
    queueAgentRejection(createProviderStreamParseError('Failed to parse item: invalid stdout line'));

    const result = await runner.runParallelStep(step, state, 'test task', 5, vi.fn());

    expect(result.response.status).toBe('error');
    expect(result.response.failureCategory).toBe('provider_stream_parse_error');
    expect(result.response.error).toBe(
      'provider stream parse error: Failed to parse item: invalid stdout line',
    );
    expect(result.response.errorKind).toBeUndefined();
    expect(result.response.rateLimitInfo).toBeUndefined();
    expect(result.workflowCallFailure).toMatchObject({
      kind: 'step_error',
      step: 'security-review',
      reason: 'provider stream parse error: Failed to parse item: invalid stdout line',
      error: 'provider stream parse error: Failed to parse item: invalid stdout line',
      failureCategory: 'provider_stream_parse_error',
    });
  });

  it('purges the stale persona session when the fresh retry returns no session id', async () => {
    const { runner, deps } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    const staleSessionId = 'stale-session';
    state.personaSessions.set(
      '["ai-antipattern-review-2nd","claude-sdk","claude-sonnet"]',
      staleSessionId,
    );
    vi.mocked(deps.optionsBuilder.buildAgentOptions).mockReturnValue({ sessionId: staleSessionId } as never);
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'error',
      content: '',
      error: 'assistant message cycle budget exceeded',
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[SECURITY-REVIEW:1] approved',
    }));
    // 再試行は成功するが sessionId を返さない
    queueAgentResponse({
      ...makeAgentResponse({
        persona: 'ai-antipattern-review-2nd',
        content: '[AI-ANTIPATTERN-REVIEW-2ND:1] approved',
      }),
      sessionId: undefined,
    });

    const updateSession = vi.fn();
    const result = await runner.runParallelStep(step, state, 'test task', 5, updateSession);

    expect(result.response.status).toBe('done');
    // 劣化していた旧セッションが resume 対象に残らない（undefined で削除）
    expect(updateSession).toHaveBeenCalledWith(expect.stringContaining('ai-antipattern-review-2nd'), undefined);
  });

  it('does not retry a sub-step whose error is a rate limit', async () => {
    const { runner } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'error',
      content: '',
      error: '429 too many requests',
      errorKind: 'rate_limit',
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[SECURITY-REVIEW:1] approved',
    }));

    const result = await runner.runParallelStep(step, state, 'test task', 5, vi.fn());

    // rate limit は新セッション再試行の対象外（既存の rate_limited 経路に委ねる）
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    expect(result.response.status).toBe('error');
  });

  it('redacts sensitive sub-step error details from parent diagnostics', async () => {
    const { runner } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'error',
      content: '',
      error: 'Provider failed with api_key=top-secret and Authorization: Bearer sk-secret123456',
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[SECURITY-REVIEW:1] approved',
    }));
    // 再試行分も同じエラー（terminal 維持）
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'error',
      content: '',
      error: 'Provider failed with api_key=top-secret and Authorization: Bearer sk-secret123456',
    }));

    const result = await runner.runParallelStep(step, state, 'test task', 5, vi.fn());

    expect(result.response.status).toBe('error');
    expect(result.response.content).toContain('api_key=[REDACTED]');
    expect(result.response.content).toContain('Authorization: Bearer [REDACTED]');
    expect(result.response.content).not.toContain('top-secret');
    expect(result.response.content).not.toContain('sk-secret123456');
    expect(result.response.error).toBe(
      'Provider failed with api_key=[REDACTED] and Authorization: Bearer [REDACTED]',
    );
  });

  it('re-bounds masked parent failures while retaining the marker, path, and category', async () => {
    const { runner } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    const marker = '[TRUNCATED: 12000 bytes, full text: /tmp/failure.txt]';
    const secretAssignment = 'api_key=x';
    const error = `${secretAssignment}${'x'.repeat(
      MAX_AGENT_FAILURE_MESSAGE_BYTES - Buffer.byteLength(`${secretAssignment}${marker}`, 'utf8'),
    )}${marker}`;
    expect(Buffer.byteLength(error, 'utf8')).toBe(MAX_AGENT_FAILURE_MESSAGE_BYTES);

    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'error',
      content: '',
      error,
      failureCategory: 'provider_error',
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'security-review',
      content: '[SECURITY-REVIEW:1] approved',
    }));
    queueAgentResponse(makeAgentResponse({
      persona: 'ai-antipattern-review-2nd',
      status: 'error',
      content: '',
      error,
      failureCategory: 'provider_error',
    }));

    const result = await runner.runParallelStep(step, state, 'test task', 5, vi.fn());
    const workflowCallFailure = result.workflowCallFailure;
    const parentFailureValues = [
      result.response.error,
      workflowCallFailure?.reason,
      workflowCallFailure?.error,
      state.stepOutputs.get('reviewers')?.error,
    ];

    expect(result.response.status).toBe('error');
    expect(result.response.failureCategory).toBe('provider_error');
    expect(result.response.content).toContain(marker);
    expect(workflowCallFailure?.kind).toBe('step_error');
    for (const value of parentFailureValues) {
      expect(value).toBeDefined();
      expect(Buffer.byteLength(value ?? '', 'utf8')).toBeLessThanOrEqual(
        MAX_AGENT_FAILURE_MESSAGE_BYTES,
      );
      expect(value).toContain(marker);
      expect(value).not.toContain(secretAssignment);
      expect(value).toContain('api_key=[REDACTED]');
    }
  });

  it('同じ周回・同じ試行の fallback では、結論済みの sub-step を実行せず1回目の結果で集約する', async () => {
    // Given: 1回目の試行で片方が rate_limited、もう片方が done
    const { runner } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    vi.mocked(mockRuleEvaluation).mockReturnValue({ index: 0, method: 'phase3_tag' });
    mockRateLimitOnFirstReviewCall();
    const rateLimited = await runner.runParallelStep(step, state, 'test task', 5, vi.fn(), undefined, 1);
    expect(rateLimited.response.status).toBe('rate_limited');
    giveBackConsumedStepIterations(state, step, rateLimited);

    // When: 同じ周回（stepIteration）・同じ試行（iteration）の fallback でやり直す
    const retried = await runner.runParallelStep(
      step, state, 'test task', 5, vi.fn(), makeRateLimitFallbackRuntime(state.iteration), 1,
    );

    // Then
    expect(agentCallCount(RATE_LIMITED_REVIEW)).toBe(2);
    expect(agentCallCount(CONCLUDED_REVIEW)).toBe(1);
    expect(retried.response.status).toBe('done');
    expect(retried.response.matchedRuleIndex).toBe(0);
    expect(retried.response.content).toMatch(
      new RegExp(`## ${RATE_LIMITED_REVIEW}\\n\\[STEP:1\\] approved on call 2[\\s\\S]*## ${CONCLUDED_REVIEW}\\n\\[STEP:1\\] approved on call 1`),
    );
    expect(state.stepOutputs.get(CONCLUDED_REVIEW)?.content).toBe('[STEP:1] approved on call 1');
  });

  it('live intervention の指示が届いている fallback では、結論済みだった sub-step も指示つきで実行し直す', async () => {
    // Given: 1回目の試行で片方が rate_limited、もう片方が done。やり直しの前に指示が1件届いている
    const { runner, deps } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    vi.mocked(mockRuleEvaluation).mockReturnValue({ index: 0, method: 'phase3_tag' });
    mockRateLimitOnFirstReviewCall();
    const rateLimited = await runner.runParallelStep(step, state, 'test task', 5, vi.fn(), undefined, 1);
    expect(rateLimited.response.status).toBe('rate_limited');
    giveBackConsumedStepIterations(state, step, rateLimited);
    const livePrompt = 'LIVE INSTRUCTION: also check X';
    const liveIntervention: LiveInterventionChannel = {
      read: () => ({
        instructions: [{
          instructionId: 1,
          issuedAt: '2026-05-29T00:00:01.000Z',
          content: 'also check X',
          state: 'pending',
        }],
        pending: 1,
        issuedTotal: 1,
        deliveredSameSession: 0,
        deliveredNextStep: 0,
        unconsumedWarned: 0,
        warned: false,
      }),
      prepareDelivery: async (context) => ({ instructionIds: [1], prompt: livePrompt, context }),
      commitDelivery: async () => undefined,
      recordTerminal: async () => 0,
    };
    (deps.engineOptions as { liveIntervention?: LiveInterventionChannel }).liveIntervention = liveIntervention;

    // When: 同じ周回・同じ試行の fallback でやり直す
    const retried = await runner.runParallelStep(
      step, state, 'test task', 5, vi.fn(), makeRateLimitFallbackRuntime(state.iteration), 1,
    );

    // Then
    expect(agentCallCount(RATE_LIMITED_REVIEW)).toBe(2);
    expect(agentCallCount(CONCLUDED_REVIEW)).toBe(2);
    const concludedInstructions = vi.mocked(runAgent).mock.calls
      .filter(([persona]) => persona === CONCLUDED_REVIEW)
      .map(([, instruction]) => String(instruction));
    expect(concludedInstructions[0]).not.toContain(livePrompt);
    expect(concludedInstructions[1]).toContain(livePrompt);
    expect(retried.response.status).toBe('done');
    expect(state.stepOutputs.get(CONCLUDED_REVIEW)?.content).toBe('[STEP:1] approved on call 2');
  });

  it('結論を再利用した fallback の途中で live intervention の指示が届いたら、やり直しで結論済みだった sub-step も指示つきで実行する', async () => {
    // Given: 1回目の試行で片方が rate_limited、もう片方が done。fallback の開始時点では指示が届いていない
    const { runner, deps } = makeRunner();
    deps.stepExecutor.drainReportFiles = vi.fn(() => []);
    const step = makeParallelStep();
    const state = makeState();
    vi.mocked(mockRuleEvaluation).mockReturnValue({ index: 0, method: 'phase3_tag' });
    mockRateLimitOnFirstReviewCall();
    const rateLimited = await runner.runParallelStep(step, state, 'test task', 5, vi.fn(), undefined, 1);
    expect(rateLimited.response.status).toBe('rate_limited');
    giveBackConsumedStepIterations(state, step, rateLimited);
    const livePrompt = 'LIVE INSTRUCTION: also check X';
    // fallback で rate_limited だった sub-step が Phase 1 を終えた時点から、指示が1件届いている
    const isInstructionIssued = (): boolean => agentCallCount(RATE_LIMITED_REVIEW) >= 2;
    const liveIntervention: LiveInterventionChannel = {
      read: () => {
        const issued = isInstructionIssued();
        return {
          instructions: issued
            ? [{
                instructionId: 1,
                issuedAt: '2026-05-29T00:00:01.000Z',
                content: 'also check X',
                state: 'pending',
              }]
            : [],
          pending: issued ? 1 : 0,
          issuedTotal: issued ? 1 : 0,
          deliveredSameSession: 0,
          deliveredNextStep: 0,
          unconsumedWarned: 0,
          warned: false,
        };
      },
      prepareDelivery: async (context) => ({ instructionIds: [1], prompt: livePrompt, context }),
      commitDelivery: async () => undefined,
      recordTerminal: async () => 0,
    };
    (deps.engineOptions as { liveIntervention?: LiveInterventionChannel }).liveIntervention = liveIntervention;

    // When: 同じ周回・同じ試行の fallback でやり直す
    const retried = await runner.runParallelStep(
      step, state, 'test task', 5, vi.fn(), makeRateLimitFallbackRuntime(state.iteration), 1,
    );

    // Then: 指示なしの試行では結論を再利用し、指示が届いた後のやり直しでは両方の sub-step を指示つきで実行する
    const instructionsOf = (persona: string): string[] => vi.mocked(runAgent).mock.calls
      .filter(([calledPersona]) => calledPersona === persona)
      .map(([, instruction]) => String(instruction));
    const rateLimitedInstructions = instructionsOf(RATE_LIMITED_REVIEW);
    expect(rateLimitedInstructions).toHaveLength(3);
    expect(rateLimitedInstructions[1]).not.toContain(livePrompt);
    expect(rateLimitedInstructions[2]).toContain(livePrompt);
    const concludedInstructions = instructionsOf(CONCLUDED_REVIEW);
    expect(concludedInstructions).toHaveLength(2);
    expect(concludedInstructions[0]).not.toContain(livePrompt);
    expect(concludedInstructions[1]).toContain(livePrompt);
    expect(retried.response.status).toBe('done');
    expect(retried.response.content).toMatch(
      new RegExp(`## ${RATE_LIMITED_REVIEW}\\n\\[STEP:1\\] approved on call 3[\\s\\S]*## ${CONCLUDED_REVIEW}\\n\\[STEP:1\\] approved on call 2`),
    );
    expect(state.stepOutputs.get(CONCLUDED_REVIEW)?.content).toBe('[STEP:1] approved on call 2');
  });

  it.each([
    {
      difference: 'fallback がない',
      retryStepIteration: 1,
      buildRuntime: (_iteration: number): RuntimeStepResolution | undefined => undefined,
    },
    {
      difference: '周回（親の step iteration）が違う',
      retryStepIteration: 2,
      buildRuntime: (iteration: number): RuntimeStepResolution | undefined => makeRateLimitFallbackRuntime(iteration),
    },
    {
      difference: '試行（fallback の originalIteration）が違う',
      retryStepIteration: 1,
      buildRuntime: (iteration: number): RuntimeStepResolution | undefined => makeRateLimitFallbackRuntime(iteration + 1),
    },
  ])('$difference 再実行では、結論済みだった sub-step も実行し直す', async ({ retryStepIteration, buildRuntime }) => {
    // Given: 1回目の試行で片方が rate_limited、もう片方が done
    const { runner } = makeRunner();
    const step = makeParallelStep();
    const state = makeState();
    vi.mocked(mockRuleEvaluation).mockReturnValue({ index: 0, method: 'phase3_tag' });
    mockRateLimitOnFirstReviewCall();
    const rateLimited = await runner.runParallelStep(step, state, 'test task', 5, vi.fn(), undefined, 1);
    expect(rateLimited.response.status).toBe('rate_limited');
    giveBackConsumedStepIterations(state, step, rateLimited);

    // When
    const rerun = await runner.runParallelStep(
      step, state, 'test task', 5, vi.fn(), buildRuntime(state.iteration), retryStepIteration,
    );

    // Then
    expect(agentCallCount(RATE_LIMITED_REVIEW)).toBe(2);
    expect(agentCallCount(CONCLUDED_REVIEW)).toBe(2);
    expect(rerun.response.status).toBe('done');
    expect(rerun.response.content).toContain(`## ${CONCLUDED_REVIEW}\n[STEP:1] approved on call 2`);
    expect(state.stepOutputs.get(CONCLUDED_REVIEW)?.content).toBe('[STEP:1] approved on call 2');
  });
});
