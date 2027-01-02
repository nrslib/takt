import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SystemStepServicesOptions } from '../core/workflow/system/system-step-services.js';
import type { WorkflowState } from '../core/models/types.js';
import type { StatusJudgmentPhaseContext } from '../core/workflow/phase-runner.js';
import { makeRule, makeStep } from './test-helpers.js';

const mockRunStatusJudgmentPhase = vi.hoisted(() => vi.fn());

vi.mock('../core/workflow/phase-runner.js', () => ({
  runStatusJudgmentPhase: mockRunStatusJudgmentPhase,
}));

import { SystemStepExecutor } from '../core/workflow/engine/SystemStepExecutor.js';

function createState(): WorkflowState {
  return {
    workflowName: 'system-step-rule-resolution',
    currentStep: 'route',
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

describe('SystemStepExecutor rule resolution', () => {
  const getStatusJudgmentContext = vi.fn((): StatusJudgmentPhaseContext => {
    throw new Error('provider resolution must not run');
  });
  const executor = new SystemStepExecutor({
    task: 'route system workflow',
    projectCwd: '/project',
    getCwd: () => '/project',
    getRuleContext: () => ({ interactive: false }),
    getStatusJudgmentContext,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockRunStatusJudgmentPhase.mockResolvedValue({ label: 'approved', method: 'auto_select' });
  });

  it.each([
    ['machine-only rules', [makeRule('when(true)', 'COMPLETE')]],
    ['a preceding matching machine rule', [
      makeRule('when(true)', 'COMPLETE'),
      makeRule('approved', 'COMPLETE'),
    ]],
  ])('should not resolve a provider context for %s', async (_case, rules) => {
    const response = await executor.run(makeStep({ name: 'route', rules }), createState());

    expect(response).toMatchObject({ matchedRuleIndex: 0, matchedRuleMethod: 'auto_select' });
    expect(getStatusJudgmentContext).not.toHaveBeenCalled();
    expect(mockRunStatusJudgmentPhase).not.toHaveBeenCalled();
  });

  it('should auto-select a single semantic candidate when provider resolution would fail', async () => {
    const step = makeStep({ name: 'route', rules: [makeRule('approved', 'COMPLETE')] });

    const response = await executor.run(step, createState());

    expect(response).toMatchObject({ matchedRuleIndex: 0, matchedRuleMethod: 'auto_select' });
    expect(getStatusJudgmentContext).not.toHaveBeenCalled();
    expect(mockRunStatusJudgmentPhase).not.toHaveBeenCalled();
  });

  it('should use getCwd for system input services', async () => {
    const getCwd = vi.fn(() => '/execution');
    const resolveSystemInput = vi.fn(() => ({ exists: true }));
    const systemStepServicesFactory = vi.fn(() => ({
      resolveSystemInput,
      executeEffect: vi.fn(),
    }));
    const inputExecutor = new SystemStepExecutor({
      task: 'resolve system input',
      projectCwd: '/project',
      getCwd,
      getRuleContext: () => ({ interactive: false }),
      getStatusJudgmentContext,
      systemStepServicesFactory,
    });
    const step = makeStep({
      name: 'route',
      kind: 'system',
      systemInputs: [{ type: 'task_context', source: 'current_task', as: 'task' }],
      rules: [makeRule('when(true)', 'COMPLETE')],
    });
    const state = createState();

    await inputExecutor.run(step, state);

    expect(getCwd).toHaveBeenCalledOnce();
    expect(systemStepServicesFactory).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/execution',
      projectCwd: '/project',
    }));
    expect(resolveSystemInput).toHaveBeenCalledOnce();
    expect(state.systemContexts.get('route')).toEqual({ task: { exists: true } });
  });

  it('should store __proto__ system input aliases as own bindings without changing the context prototype', async () => {
    const resolvedInput = { exists: true };
    const aliasExecutor = new SystemStepExecutor({
      task: 'resolve system input alias',
      projectCwd: '/project',
      getCwd: () => '/project',
      getRuleContext: () => ({ interactive: false }),
      getStatusJudgmentContext,
      systemStepServicesFactory: () => ({
        resolveSystemInput: () => resolvedInput,
        executeEffect: vi.fn(),
      }),
    });
    const step = makeStep({
      name: 'route',
      kind: 'system',
      systemInputs: [{ type: 'task_context', source: 'current_task', as: '__proto__' }],
      rules: [makeRule('when(true)', 'COMPLETE')],
    });
    const state = createState();

    await aliasExecutor.run(step, state);

    const context = state.systemContexts.get('route');
    expect(context).toBeDefined();
    expect(Object.getPrototypeOf(context)).toBeNull();
    expect(Object.hasOwn(context!, '__proto__')).toBe(true);
    expect(context!['__proto__']).toBe(resolvedInput);
  });

  it('should use getCwd for effect services', async () => {
    const getCwd = vi.fn(() => '/execution');
    const systemStepServicesFactory = vi.fn(() => ({
      resolveSystemInput: vi.fn(),
      executeEffect: vi.fn().mockResolvedValue({ merged: true }),
    }));
    const effectExecutor = new SystemStepExecutor({
      task: 'run system effect',
      projectCwd: '/project',
      getCwd,
      getRuleContext: () => ({ interactive: false }),
      getStatusJudgmentContext,
      systemStepServicesFactory,
    });
    const step = makeStep({
      name: 'route',
      kind: 'system',
      effects: [{ type: 'merge_pr', pr: 42 }],
      rules: [makeRule('when(true)', 'COMPLETE')],
    });

    await effectExecutor.run(step, createState());

    expect(getCwd).toHaveBeenCalledOnce();
    expect(systemStepServicesFactory).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/execution',
      projectCwd: '/project',
    }));
  });

  it('binds each concurrent effect to its own workflow status input and completion rule', async () => {
    const systemStepServicesFactory = vi.fn((_options: SystemStepServicesOptions) => ({
      resolveSystemInput: vi.fn(), executeEffect: vi.fn().mockResolvedValue({ success: true }),
    }));
    const status = makeStep({ name: 'checks', kind: 'system',
      systemInputs: [{ type: 'pr_status', source: 'current_pr', as: 'status', recheck_caccia_from: 'caccia' }] });
    await Promise.all(['prepared', 'warning'].map(name => {
      const child = new SystemStepExecutor({
        task: '', projectCwd: '/project', getCwd: () => '/execution',
        getRuleContext: () => ({}), getStatusJudgmentContext, systemStepServicesFactory,
        workflowSteps: name === 'prepared' ? [status] : [],
      });
      return child.run(makeStep({
        name, kind: 'system', effects: [{ type: 'comment_pr', pr: 42, body: name }],
        rules: [makeRule('when(true)', name === 'prepared' ? 'COMPLETE' : 'ABORT')],
      }), createState());
    }));
    for (const [options] of systemStepServicesFactory.mock.calls) {
      const prepared = 'stepName' in options && options.stepName === 'prepared';
      expect(options.workflowSteps).toEqual(prepared ? [status] : []);
      expect(options.isPreparationComment?.()).toBe(prepared);
    }
  });

  it('keeps the last PR status step last after a CI retry', async () => {
    const state = createState();
    state.systemContexts.set('wait_ci', {});
    state.systemContexts.set('refresh_ci', {});
    const child = new SystemStepExecutor({
      task: '', projectCwd: '/project', getCwd: () => '/execution',
      getRuleContext: () => ({}), getStatusJudgmentContext,
      systemStepServicesFactory: () => ({
        resolveSystemInput: vi.fn().mockResolvedValue({ headSha: 'updated' }), executeEffect: vi.fn(),
      }),
    });
    await child.run(makeStep({
      name: 'wait_ci', kind: 'system', rules: [makeRule('when(true)', 'COMPLETE')],
      systemInputs: [{ type: 'pr_status', source: 'current_pr', as: 'status', recheck_caccia_from: 'caccia' }],
    }), state);
    expect([...state.systemContexts.keys()]).toEqual(['refresh_ci', 'wait_ci']);
  });

  it.each([true, false])('checks the comment success route against the structured verdict %s', async approved => {
    const state = createState();
    state.structuredOutputs.set('judge', { approved });
    const check = vi.fn();
    const child = new SystemStepExecutor({
      task: '', projectCwd: '/project', getCwd: () => '/execution',
      getRuleContext: () => ({}), getStatusJudgmentContext,
      systemStepServicesFactory: options => ({
        resolveSystemInput: vi.fn(),
        async executeEffect() {
          check(options.isPreparationComment?.());
          expect(state.effectResults.has('route')).toBe(false);
          return { success: true };
        },
      }),
    });
    await child.run(makeStep({
      name: 'route', kind: 'system', effects: [{ type: 'comment_pr', pr: 42, body: 'Review result' }],
      rules: [makeRule('when(effect.route.comment_pr.success == true && structured.judge.approved == true)', 'COMPLETE'),
        makeRule('when(true)', 'ABORT')],
    }), state);
    expect(check).toHaveBeenCalledWith(approved);
  });

  it.each(['approved', 'rejected'])('uses temporary command aliases for the %s preparation route', async status => {
    const state = createState();
    const check = vi.fn();
    const child = new SystemStepExecutor({
      task: '', projectCwd: '/project', getCwd: () => '/execution',
      getRuleContext: () => ({}), getStatusJudgmentContext,
      systemStepServicesFactory: options => ({
        resolveSystemInput: () => ({ json: { status } }),
        async executeEffect(_effect, _payload, current) {
          check(options.isPreparationComment?.());
          expect(current.systemContexts.has('approval')).toBe(false);
          return { success: true };
        },
      }),
    });
    const result = await child.run(makeStep({
      name: 'route', kind: 'system',
      systemInputs: [{ type: 'command', as: 'approval', command: 'fixed', timeout_ms: 1, output: 'json' }],
      effects: [{ type: 'comment_pr', pr: 42, body: 'Verdict' }],
      rules: [makeRule('when(context.approval.json.status == "approved")', 'COMPLETE'),
        makeRule('when(true)', 'ABORT')],
    }), state);
    expect(check).toHaveBeenCalledWith(status === 'approved');
    expect(result.matchedRuleIndex).toBe(status === 'approved' ? 0 : 1);
    expect(state.systemContexts.has('approval')).toBe(false);
    expect(state.systemContexts.get('route')).toEqual({ approval: { json: { status } } });
  });

  it('evaluates current command bindings without persisting short aliases', async () => {
    const inputExecutor = new SystemStepExecutor({
      task: '', projectCwd: '/project', getCwd: () => '/execution',
      getContextDirectory: () => '/central/run/context',
      getRuleContext: () => ({}), getStatusJudgmentContext,
      systemStepServicesFactory: (options) => {
        expect(options.contextDirectory).toBe('/central/run/context');
        return {
          resolveSystemInput: () => ({ exit_code: 0, json: { ready: true } }),
          executeEffect: vi.fn(),
        };
      },
    });
    const step = makeStep({
      name: 'check', kind: 'system',
      systemInputs: [{ type: 'command', as: 'approval', command: 'fixed', timeout_ms: 1 }],
      wait: { until: 'when(context.approval.json.ready == true)', intervalMs: 1, maxRetries: 0, onTimeout: 'ABORT' },
      rules: [makeRule('when(context.approval.exit_code == 0 && context.check.approval.json.ready == true)', 'COMPLETE')],
    });
    const state = createState();
    const response = await inputExecutor.run(step, state);
    expect(response.matchedRuleIndex).toBe(0);
    expect(response.systemWaitTimeout).toBeUndefined();
    expect(state.systemContexts.has('approval')).toBe(false);
    expect(state.systemContexts.get('check')).toEqual({ approval: { exit_code: 0, json: { ready: true } } });
  });

  it('keeps a preexisting step scope when a command binding has the same name', async () => {
    const state = createState();
    state.systemContexts.set('approval', { status: 'existing' });
    const inputExecutor = new SystemStepExecutor({
      task: '', projectCwd: '/project', getCwd: () => '/execution',
      getRuleContext: () => ({}), getStatusJudgmentContext,
      systemStepServicesFactory: () => ({
        resolveSystemInput: () => ({ status: 'command' }), executeEffect: vi.fn(),
      }),
    });
    const response = await inputExecutor.run(makeStep({
      name: 'check', kind: 'system',
      systemInputs: [{ type: 'command', as: 'approval', command: 'fixed', timeout_ms: 1 }],
      rules: [makeRule('when(context.approval.status == "existing" && context.check.approval.status == "command")', 'COMPLETE')],
    }), state);
    expect(response.matchedRuleIndex).toBe(0);
    expect(state.systemContexts.get('approval')).toEqual({ status: 'existing' });
    expect(state.systemContexts.get('check')?.approval).toEqual({ status: 'command' });
  });

  it('recreates cleanup abort state for reuse but keeps explicit cancellation permanent', async () => {
    const signals: AbortSignal[] = [];
    const executeEffect = vi.fn().mockResolvedValue({ merged: true });
    const reusableExecutor = new SystemStepExecutor({
      task: 'reuse system step executor',
      projectCwd: '/project',
      getCwd: () => '/project',
      getRuleContext: () => ({ interactive: false }),
      getStatusJudgmentContext,
      systemStepServicesFactory: ({ abortSignal }) => {
        signals.push(abortSignal!);
        return { resolveSystemInput: vi.fn(), executeEffect };
      },
    });
    const step = makeStep({
      name: 'route',
      kind: 'system',
      effects: [{ type: 'merge_pr', pr: 42 }],
      rules: [makeRule('when(true)', 'COMPLETE')],
    });

    await reusableExecutor.run(step, createState());
    reusableExecutor.cleanup();
    expect(signals[0]?.aborted).toBe(true);

    await reusableExecutor.run(step, createState());
    expect(signals[1]?.aborted).toBe(false);
    expect(signals[1]).not.toBe(signals[0]);

    reusableExecutor.cancel();
    reusableExecutor.cleanup();
    const cancelled = await reusableExecutor.run(step, createState());
    expect(cancelled.status).toBe('blocked');
    expect(executeEffect).toHaveBeenCalledTimes(2);
  });
});
