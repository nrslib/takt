import { describe, expect, it, vi } from 'vitest';
import { WorkflowCallExecutor } from '../core/workflow/engine/WorkflowCallExecutor.js';
import type { AgentResponse, WorkflowConfig, WorkflowResumePointEntry, WorkflowState, WorkflowCallStep } from '../core/models/index.js';
import type { WorkflowCallChildEngine, WorkflowRunResult, WorkflowSharedRuntimeState } from '../core/workflow/types.js';

function makeResponse(overrides: Partial<AgentResponse> = {}): AgentResponse {
  return {
    persona: 'reviewer',
    status: 'done',
    content: 'done',
    timestamp: new Date(),
    ...overrides,
  };
}

function makeState(workflowName: string, status: WorkflowState['status'], iteration: number): WorkflowState {
  return {
    workflowName,
    currentStep: 'review',
    iteration,
    stepOutputs: new Map(),
    structuredOutputs: new Map(),
    systemContexts: new Map(),
    effectResults: new Map(),
    userInputs: [],
    personaSessions: new Map(),
    stepIterations: new Map([['delegate', 1]]),
    restoredStepIterationNames: new Set(),
    dynamicParallelSelections: new Map(),
    dynamicFacetSelections: new Map(),
    status,
  };
}

function createChildEngine(result: WorkflowRunResult): WorkflowCallChildEngine {
  return {
    on: vi.fn(),
    runWithResult: vi.fn().mockResolvedValue(result),
  };
}

function prepareExecutionRequest(
  executor: WorkflowCallExecutor,
  request: { step: WorkflowCallStep; childWorkflow: WorkflowConfig } & Record<string, unknown>,
  occurrence: number,
  resumeStackPrefix: readonly WorkflowResumePointEntry[],
): Parameters<WorkflowCallExecutor['execute']>[0] {
  const { childWorkflow, ...executeRequest } = request;
  return {
    ...executeRequest,
    preparedExecution: executor.prepare(
      request.step,
      childWorkflow,
      occurrence,
      resumeStackPrefix,
    ),
  } as Parameters<WorkflowCallExecutor['execute']>[0];
}

describe('WorkflowCallExecutor', () => {
  it.each([
    { clear: true, finalSessionId: 'fresh-session', discard: false, removed: ['old-session'] },
    { clear: true, finalSessionId: 'old-session', discard: false, removed: [] },
    { clear: false, finalSessionId: 'fresh-session', discard: false, removed: [] },
    { clear: false, finalSessionId: undefined, discard: true, removed: [] },
    { clear: false, finalSessionId: 'fresh-session', discard: true, removed: [] },
  ])('transfers session discards independently of value updates ($clear, $finalSessionId, $discard)', async ({ clear, finalSessionId, discard, removed }) => {
    const parentConfig = { name: 'parent', initialStep: 'delegate', maxSteps: 10, steps: [] } as WorkflowConfig;
    const childConfig = { name: 'child', initialStep: 'review', maxSteps: 10,
      steps: [{ name: 'review' }] } as WorkflowConfig;
    const step = { name: 'delegate', kind: 'workflow_call', call: 'child',
      personaDisplayName: 'delegate', instruction: '' } as WorkflowCallStep;
    const state = makeState('parent', 'running', 1);
    const inheritedSessionId = finalSessionId === undefined ? 'newer-session' : 'old-session';
    state.personaSessions.set('reviewer', inheritedSessionId);
    const executor = new WorkflowCallExecutor({
      getConfig: () => parentConfig,
      getOptions: () => ({ projectCwd: '/tmp/project', reportDirName: 'run' }),
      getMaxSteps: () => 10, updateMaxSteps: vi.fn(),
      getCwd: () => '/tmp/project', projectCwd: '/tmp/project', task: 'task',
      sharedRuntime: { startedAtMs: Date.now(), maxSteps: 10 }, resumeStackPrefix: [],
      consumeWorkflowCallContinuation: vi.fn(), runPaths: { slug: 'run' } as never,
      resolveWorkflowCall: vi.fn(), emit: vi.fn(), state, setActiveResumePoint: vi.fn(),
      createEngine: (_config, _cwd, _task, options, onSessionDiscard) => ({
        on: vi.fn(),
        runWithResult: async () => {
          if (clear) options.onSessionUpdate?.('reviewer', undefined);
          if (finalSessionId !== undefined) options.onSessionUpdate?.('reviewer', finalSessionId);
          if (discard) {
            expect(onSessionDiscard).toBeDefined();
            onSessionDiscard!('reviewer', 'old-session');
          }
          const childState = makeState('child', 'completed', 2);
          childState.personaSessions.set('reviewer', finalSessionId ?? inheritedSessionId);
          return { state: childState };
        },
      }),
    });
    const result = await executor.execute(prepareExecutionRequest(executor, {
      step, childWorkflow: childConfig, childProviderInfo: { provider: 'mock', model: 'test' },
      parentProviderOptions: undefined, personaProviders: undefined, providerRouting: undefined,
    }, 1, []), { syncParentState: false });
    const update = result.sessionUpdates?.get('reviewer');
    if (finalSessionId === undefined) {
      expect(result.sessionUpdates?.size).toBe(0);
    } else {
      expect(update).toMatchObject({ expectedSessionId: 'old-session', sessionId: finalSessionId });
      expect(update?.removedSessionIds ?? []).toEqual(removed);
    }
    expect(result.sessionDiscards).toEqual(discard ? [{ sessionKey: 'reviewer', sessionId: 'old-session' }] : []);
    expect(state.personaSessions.get('reviewer')).toBe(inheritedSessionId);
  });

  it('child engine の実行オーケストレーションと state 同期を担当する', async () => {
    const parentConfig = {
      name: 'parent',
      initialStep: 'delegate',
      maxSteps: 10,
      steps: [],
    } as WorkflowConfig;
    const childConfig = {
      name: 'child',
      initialStep: 'review',
      maxSteps: 10,
      steps: [{ name: 'review' }],
    } as WorkflowConfig;
    const step = {
      name: 'delegate',
      call: 'child',
      personaDisplayName: 'delegate',
      instruction: '',
    } as WorkflowCallStep;
    const state = makeState(parentConfig.name, 'running', 2);
    state.stepIterations.set('delegate', 3);
    const childState = makeState(childConfig.name, 'completed', 4);
    childState.lastOutput = makeResponse({ content: 'child complete' });
    childState.personaSessions.set('coder', 'session-2');

    const listeners = new Map<string, (...args: unknown[]) => void>();
    const childEngine: WorkflowCallChildEngine = {
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        listeners.set(event, listener);
      }),
      runWithResult: vi.fn().mockResolvedValue({ state: childState }),
    };
    const createEngine = vi.fn().mockReturnValue(childEngine);
    const onSessionDiscard = vi.fn();
    const emit = vi.fn();
    const setActiveResumePoint = vi.fn();
    const sharedRuntime: WorkflowSharedRuntimeState = { startedAtMs: Date.now(), maxSteps: 10 };
    const traceTaskMetadata = {
      taskSummary: 'Review PR #827 trace metadata',
      taskSource: 'pr_review',
      prNumber: 827,
      gitBranch: 'takt/827/add-trace-task-metadata',
      gitBaseBranch: 'main',
      worktreePath: '/tmp/project',
      runDir: '/tmp/project/.takt/runs/run',
    } as const;
    const executor = new WorkflowCallExecutor({
      getConfig: () => parentConfig,
      getOptions: () => ({
        projectCwd: '/tmp/project',
        reportDirName: 'run',
        ciSlot: { release: vi.fn(), acquire: vi.fn(async () => {}) },
        traceTaskMetadata,
      }),
      getMaxSteps: () => 10,
      updateMaxSteps: vi.fn(),
      getCwd: () => '/tmp/project',
      projectCwd: '/tmp/project',
      task: 'task',
      sharedRuntime,
      resumeStackPrefix: [],
      consumeWorkflowCallContinuation: vi.fn(),
      runPaths: {
        slug: 'run',
      } as never,
      resolveWorkflowCall: vi.fn(),
      createEngine,
      onSessionDiscard,
      emit,
      state,
      setActiveResumePoint,
    });
    const recordInvocation = vi.spyOn(
      sharedRuntime.workflowCallInvocationEvidence!.index,
      'record',
    );

    await executor.execute(prepareExecutionRequest(executor, {
      step,
      childWorkflow: childConfig,
      childProviderInfo: { provider: 'mock', model: 'test-model', modelProvider: 'mock' },
      parentProviderOptions: undefined,
      personaProviders: undefined,
    }, 3, []), { syncParentState: true });

    expect(createEngine).toHaveBeenCalledWith(
      childConfig,
      '/tmp/project',
      'task',
      expect.objectContaining({
        provider: 'mock',
        model: 'test-model',
        modelProvider: 'mock',
        reportDirName: 'run',
        runPathNamespace: ['subworkflows', expect.stringContaining('step-delegate')],
        traceTaskMetadata,
      }),
      onSessionDiscard,
    );
    const childOptions = createEngine.mock.calls[0]?.[3];
    expect(childOptions?.ciSlot).toMatchObject({ release: expect.any(Function), acquire: expect.any(Function) });
    expect(childOptions?.sharedRuntime).toBe(sharedRuntime);
    expect(childOptions?.modelProvider).toBe('mock');
    expect(childOptions?.traceTaskMetadata).toBe(traceTaskMetadata);
    expect(recordInvocation).toHaveBeenCalledTimes(1);
    expect(childOptions?.resumeStackPrefix).toEqual([{
      workflow: 'parent',
      workflow_ref: 'parent',
      step: 'delegate',
      kind: 'workflow_call',
      occurrence: 3,
      step_iterations: { delegate: 3 },
      call_instance: 3,
    }]);
    expect(childEngine.on).toHaveBeenCalledWith('step:start', expect.any(Function));
    const childStep = childConfig.steps[0];
    const childProviderInfo = { provider: 'mock', model: 'test-model' };
    const childWorkflowStack = [
      {
        workflow: 'parent',
        workflow_ref: 'parent',
        step: step.name,
        kind: 'workflow_call' as const,
        occurrence: 3,
      },
      {
        workflow: childConfig.name,
        workflow_ref: childConfig.name,
        step: childStep!.name,
        kind: 'agent' as const,
        occurrence: 5,
      },
    ];
    listeners.get('step:start')?.(
      childStep,
      3,
      'child instruction',
      childProviderInfo,
      childConfig.name,
      childStep?.name,
      5,
      childWorkflowStack,
      0,
      1,
    );
    expect(emit).toHaveBeenCalledWith(
      'step:start',
      childStep,
      3,
      'child instruction',
      childProviderInfo,
      childConfig.name,
      step.name,
      5,
      childWorkflowStack,
      0,
      1,
    );
    expect(childEngine.on).toHaveBeenCalledWith('step:complete', expect.any(Function));
    const childResponse = makeResponse({ content: 'relayed response' });
    listeners.get('step:complete')?.(
      childStep,
      childResponse,
      'child instruction',
      childStep?.name,
      childWorkflowStack,
    );
    expect(emit).toHaveBeenCalledWith(
      'step:complete',
      childStep,
      childResponse,
      'child instruction',
      step.name,
      childWorkflowStack,
    );
    for (const eventName of [
      'companion:start',
      'companion:pool_selected',
      'companion:finding',
      'companion:fix_round',
      'companion:complete',
    ] as const) {
      expect(childEngine.on).toHaveBeenCalledWith(eventName, expect.any(Function));
      const payload = { step: 'review', marker: eventName };
      listeners.get(eventName)?.(payload);
      expect(emit).toHaveBeenCalledWith(eventName, payload);
    }
    expect(state.iteration).toBe(4);
    expect(state.personaSessions.get('coder')).toBe('session-2');
    expect(setActiveResumePoint).toHaveBeenCalledWith(step, 4, 3, []);
  });

  it('異なる parallel 親配下の同名 workflow_call に異なる canonical call-site identity を割り当てる', async () => {
    const parentConfig = {
      name: 'parent',
      initialStep: 'parallel-a',
      maxSteps: 10,
      steps: [],
    } as WorkflowConfig;
    const childConfig = {
      name: 'shared-child',
      initialStep: 'review',
      maxSteps: 2,
      steps: [{ name: 'review' }],
    } as WorkflowConfig;
    const step = {
      name: 'delegate',
      kind: 'workflow_call',
      call: 'shared-child',
      personaDisplayName: 'delegate',
      instruction: '',
    } as WorkflowCallStep;
    const parallelA = {
      workflow: 'parent',
      workflow_ref: 'parent',
      step: 'parallel-a',
      kind: 'parallel',
      occurrence: 1,
    } as const;
    const parallelB = {
      workflow: 'parent',
      workflow_ref: 'parent',
      step: 'parallel-b',
      kind: 'parallel',
      occurrence: 1,
    } as const;
    const state = makeState(parentConfig.name, 'running', 1);
    state.stepIterations.set(JSON.stringify({
      ancestors: ['parallel-a'],
      step: 'delegate',
    }), 1);
    state.stepIterations.set(JSON.stringify({
      ancestors: ['parallel-b'],
      step: 'delegate',
    }), 1);
    const createdOptions: Array<Record<string, unknown>> = [];
    const executor = new WorkflowCallExecutor({
      getConfig: () => parentConfig,
      getOptions: () => ({
        projectCwd: '/tmp/project',
        reportDirName: 'run',
        ciSlot: { release: vi.fn(), acquire: vi.fn(async () => {}) },
      }),
      getMaxSteps: () => 10,
      updateMaxSteps: vi.fn(),
      getCwd: () => '/tmp/project',
      projectCwd: '/tmp/project',
      task: 'task',
      sharedRuntime: { startedAtMs: Date.now(), maxSteps: 10 },
      resumeStackPrefix: [],
      consumeWorkflowCallContinuation: vi.fn(),
      runPaths: { slug: 'run' } as never,
      resolveWorkflowCall: vi.fn(),
      createEngine: vi.fn((_config, _cwd, _task, options) => {
        createdOptions.push(options as unknown as Record<string, unknown>);
        return {
          on: vi.fn(),
          runWithResult: vi.fn().mockResolvedValue({
            state: makeState(childConfig.name, 'completed', 1),
          }),
        };
      }),
      emit: vi.fn(),
      state,
      setActiveResumePoint: vi.fn(),
    });
    const request = {
      step,
      childWorkflow: childConfig,
      childProviderInfo: { provider: 'mock', model: 'test-model' },
      parentProviderOptions: undefined,
      personaProviders: undefined,
      providerRouting: undefined,
    };

    await executor.execute(
      prepareExecutionRequest(executor, request, 1, [parallelA]),
      { syncParentState: false },
    );
    await executor.execute(
      prepareExecutionRequest(executor, request, 1, [parallelB]),
      { syncParentState: false },
    );

    const first = createdOptions[0]!;
    const second = createdOptions[1]!;
    expect(first.ciSlot).toBeUndefined();
    expect(second.ciSlot).toBeUndefined();
    expect(first.workflowCallSiteIdentity).not.toEqual(
      second.workflowCallSiteIdentity,
    );
    expect(first.runPathNamespace).not.toEqual(second.runPathNamespace);
  });

  it('should clone provider ladders into the child engine when creating it (issue #1208)', async () => {
    const parentConfig = {
      name: 'parent',
      initialStep: 'delegate',
      maxSteps: 10,
      steps: [],
    } as WorkflowConfig;
    const childConfig = {
      name: 'child',
      initialStep: 'fix',
      maxSteps: 2,
      steps: [{ name: 'fix' }],
    } as WorkflowConfig;
    const step = {
      name: 'delegate',
      kind: 'workflow_call',
      call: 'child',
      personaDisplayName: 'delegate',
      instruction: '',
    } as WorkflowCallStep;
    const state = makeState(parentConfig.name, 'running', 1);
    const providerLadders = {
      steps: { 'child/fix': [{ provider: 'opencode', model: 'ollama-cloud/glm-5.2' }, { provider: 'claude', model: 'opus' }] },
    };
    const createdOptions: Array<Record<string, unknown>> = [];
    const executor = new WorkflowCallExecutor({
      getConfig: () => parentConfig,
      getOptions: () => ({
        projectCwd: '/tmp/project',
        reportDirName: 'run',
      }),
      getMaxSteps: () => 10,
      updateMaxSteps: vi.fn(),
      getCwd: () => '/tmp/project',
      projectCwd: '/tmp/project',
      task: 'task',
      sharedRuntime: { startedAtMs: Date.now(), maxSteps: 10 },
      resumeStackPrefix: [],
      consumeWorkflowCallContinuation: vi.fn(),
      runPaths: { slug: 'run' } as never,
      resolveWorkflowCall: vi.fn(),
      createEngine: vi.fn((_config, _cwd, _task, options) => {
        createdOptions.push(options as unknown as Record<string, unknown>);
        return {
          on: vi.fn(),
          runWithResult: vi.fn().mockResolvedValue({
            state: makeState(childConfig.name, 'completed', 1),
          }),
        };
      }),
      emit: vi.fn(),
      state,
      setActiveResumePoint: vi.fn(),
    });

    await executor.execute(
      prepareExecutionRequest(executor, {
        step,
        childWorkflow: childConfig,
        childProviderInfo: { provider: 'mock', model: 'test-model' },
        parentProviderOptions: undefined,
        personaProviders: undefined,
        providerRouting: undefined,
        providerLadders,
      }, 1, []),
      { syncParentState: false },
    );

    const childOptions = createdOptions[0]!;
    expect(childOptions.providerLadders).toEqual(providerLadders);
    // A silent-no-op regression would drop the ladder; a shared reference would leak parent state.
    expect(childOptions.providerLadders).not.toBe(providerLadders);
    // A shallow copy passes the identity check above while still sharing every stage entry, so the
    // child mutating a stage would rewrite the parent's assignment. Probe the nested value.
    const childLadders = childOptions.providerLadders as typeof providerLadders;
    childLadders.steps['child/fix']![0]!.model = 'mutated-model';
    expect(providerLadders.steps['child/fix']![0]!.model).toBe('ollama-cloud/glm-5.2');
  });

  it('child workflow が abort した理由を呼び出し元へ返す', async () => {
    const parentConfig = {
      name: 'parent',
      initialStep: 'delegate',
      maxSteps: 10,
      steps: [],
    } as WorkflowConfig;
    const childConfig = {
      name: 'child',
      initialStep: 'review',
      maxSteps: 10,
      steps: [{ name: 'review' }],
    } as WorkflowConfig;
    const step = {
      name: 'delegate',
      call: 'child',
      personaDisplayName: 'delegate',
      instruction: '',
    } as WorkflowCallStep;
    const state = makeState(parentConfig.name, 'running', 2);
    const childState = makeState(childConfig.name, 'aborted', 4);
    childState.lastOutput = makeResponse({ content: 'stale child success' });
    childState.personaSessions.set('reviewer', 'child-session');
    const setActiveResumePoint = vi.fn();

    const childEngine = createChildEngine({
      state: childState,
      abort: {
        kind: 'runtime_error',
        reason: 'Step execution failed: child exploded',
        failure: {
          kind: 'runtime_error',
          step: 'reviewers',
          reason: 'Step execution failed: child exploded',
          error: 'child exploded',
        },
      },
    });
    const executor = new WorkflowCallExecutor({
      getConfig: () => parentConfig,
      getOptions: () => ({
        projectCwd: '/tmp/project',
        reportDirName: 'run',
      }),
      getMaxSteps: () => 10,
      updateMaxSteps: vi.fn(),
      getCwd: () => '/tmp/project',
      projectCwd: '/tmp/project',
      task: 'task',
      sharedRuntime: { startedAtMs: Date.now(), maxSteps: 10 },
      resumeStackPrefix: [],
      consumeWorkflowCallContinuation: vi.fn(),
      runPaths: {
        slug: 'run',
      } as never,
      resolveWorkflowCall: vi.fn(),
      createEngine: vi.fn().mockReturnValue(childEngine),
      emit: vi.fn(),
      state,
      setActiveResumePoint,
    });

    const result = await executor.execute(prepareExecutionRequest(executor, {
      step,
      childWorkflow: childConfig,
      childProviderInfo: { provider: 'mock', model: 'test-model' },
      parentProviderOptions: undefined,
      personaProviders: undefined,
    }, 1, []), { syncParentState: true });

    expect(result.status).toBe('aborted');
    expect(result.abortKind).toBe('runtime_error');
    expect(result.abortReason).toBe('Step execution failed: child exploded');
    expect(result.abortFailure).toEqual({
      kind: 'runtime_error',
      step: 'reviewers',
      reason: 'Step execution failed: child exploded',
      error: 'child exploded',
    });
    expect(state.iteration).toBe(4);
    expect(state.personaSessions.get('reviewer')).toBe('child-session');
    expect(setActiveResumePoint).not.toHaveBeenCalled();
  });

  it('共通 workflow types の child engine 契約だけで executor を駆動できる', async () => {
    const parentConfig = {
      name: 'parent',
      initialStep: 'delegate',
      maxSteps: 10,
      steps: [],
    } as WorkflowConfig;
    const childConfig = {
      name: 'child',
      initialStep: 'review',
      maxSteps: 10,
      steps: [{ name: 'review' }],
    } as WorkflowConfig;
    const step = {
      name: 'delegate',
      call: 'child',
      personaDisplayName: 'delegate',
      instruction: '',
    } as WorkflowCallStep;
    const state = makeState(parentConfig.name, 'running', 2);
    const childState = makeState(childConfig.name, 'completed', 3);
    childState.lastOutput = makeResponse({ content: 'child complete' });

    const childEngine = createChildEngine({ state: childState });
    const executor = new WorkflowCallExecutor({
      getConfig: () => parentConfig,
      getOptions: () => ({
        projectCwd: '/tmp/project',
        reportDirName: 'run',
      }),
      getMaxSteps: () => 10,
      updateMaxSteps: vi.fn(),
      getCwd: () => '/tmp/project',
      projectCwd: '/tmp/project',
      task: 'task',
      sharedRuntime: { startedAtMs: Date.now(), maxSteps: 10 },
      resumeStackPrefix: [],
      consumeWorkflowCallContinuation: vi.fn(),
      runPaths: {
        slug: 'run',
      } as never,
      resolveWorkflowCall: vi.fn(),
      createEngine: vi.fn().mockReturnValue(childEngine),
      emit: vi.fn(),
      state,
      setActiveResumePoint: vi.fn(),
    });

    const result = await executor.execute(prepareExecutionRequest(executor, {
      step,
      childWorkflow: childConfig,
      childProviderInfo: { provider: 'mock', model: 'test-model' },
      parentProviderOptions: undefined,
      personaProviders: undefined,
    }, 1, []), { syncParentState: true });

    expect(result.status).toBe('completed');
    expect(childEngine.runWithResult).toHaveBeenCalledTimes(1);
  });

  it('child workflow の論理 return 値を呼び出し元へ引き継ぐ', async () => {
    const parentConfig = {
      name: 'parent',
      initialStep: 'delegate',
      maxSteps: 10,
      steps: [],
    } as WorkflowConfig;
    const childConfig = {
      name: 'child',
      initialStep: 'review',
      maxSteps: 10,
      steps: [{ name: 'review' }],
    } as WorkflowConfig;
    const step = {
      name: 'delegate',
      call: 'child',
      personaDisplayName: 'delegate',
      instruction: '',
    } as WorkflowCallStep;
    const state = makeState(parentConfig.name, 'running', 2);
    const childState = makeState(childConfig.name, 'completed', 3);
    childState.lastOutput = makeResponse({ content: 'child requested retry_plan' });

    const childEngine = createChildEngine({
      state: childState,
      returnValue: 'retry_plan',
    } as WorkflowRunResult);
    const executor = new WorkflowCallExecutor({
      getConfig: () => parentConfig,
      getOptions: () => ({
        projectCwd: '/tmp/project',
        reportDirName: 'run',
      }),
      getMaxSteps: () => 10,
      updateMaxSteps: vi.fn(),
      getCwd: () => '/tmp/project',
      projectCwd: '/tmp/project',
      task: 'task',
      sharedRuntime: { startedAtMs: Date.now(), maxSteps: 10 },
      resumeStackPrefix: [],
      consumeWorkflowCallContinuation: vi.fn(),
      runPaths: {
        slug: 'run',
      } as never,
      resolveWorkflowCall: vi.fn(),
      createEngine: vi.fn().mockReturnValue(childEngine),
      emit: vi.fn(),
      state,
      setActiveResumePoint: vi.fn(),
    });

    const result = await executor.execute(prepareExecutionRequest(executor, {
      step,
      childWorkflow: childConfig,
      childProviderInfo: { provider: 'mock', model: 'test-model' },
      parentProviderOptions: undefined,
      personaProviders: undefined,
    }, 1, []), { syncParentState: true }) as WorkflowState & { returnValue?: string };

    expect(result.status).toBe('completed');
    expect(result.returnValue).toBe('retry_plan');
  });

});
