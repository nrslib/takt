import type { PreparedStepInstruction } from '../core/workflow/instruction/prepared-instruction.js';
import { describe, expect, it, vi } from 'vitest';
import type { AgentResponse, LoopMonitorConfig, WorkflowConfig, WorkflowState, WorkflowStep } from '../core/models/index.js';
import { parseWorkflowRuleCondition } from '../core/models/workflow-rule-condition.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { runWorkflowToCompletion } from '../core/workflow/engine/WorkflowRunLoop.js';
import { makeResponse, makeRule, makeStep } from './engine-test-helpers.js';
import { createWorkflowRunLoopTestContract } from './test-helpers.js';

type LoopDeps = Parameters<typeof runWorkflowToCompletion>[0];

const monitor: LoopMonitorConfig = {
  cycle: ['fix', 'reviewers'],
  threshold: 1,
  judge: { rules: [{ condition: parseWorkflowRuleCondition('stalled'), next: 'ABORT' }] },
};

function makeDeps(nextStep: string) {
  const step = makeStep('reviewers', { rules: [makeRule('done', nextStep)] });
  const config: WorkflowConfig = {
    name: 'cycle-order',
    maxSteps: 2,
    initialStep: step.name,
    steps: [step],
  };
  const state: WorkflowState = createInitialState(config, { projectCwd: '/worktree' });
  const response: AgentResponse = makeResponse({ persona: step.name, status: 'done', content: 'done' });
  const commitTransition = vi.fn();
  return {
    state,
    options: { projectCwd: '/worktree' },
    getWorkflowName: () => config.name,
    getCwd: () => '/worktree',
    getMachineCheckRetryEntry: () => undefined,
    setMachineCheckRetryEntry: vi.fn(),
    getMaxSteps: () => config.maxSteps,
    getReportDir: () => '/worktree/.takt/runs/test/reports',
    abortRequested: () => false,
    getStep: () => step,
    applyRuntimeEnvironment: vi.fn(),
    loopDetectorCheck: () => ({ count: 1, isLoop: false }),
    cycleDetectorRecordAndCheck: vi.fn(() => ({ triggered: true, cycleCount: 1, monitor })),
    resolveDoneTransition: vi.fn(() => ({ nextStep, commandGates: 'required' as const })),
    runLoopMonitorJudge: vi.fn(async () => 'ABORT'),
    runStep: vi.fn<LoopDeps['runStep']>(async (_step: WorkflowStep, { text: instruction }: PreparedStepInstruction = { text: '', injectedReports: [], reviewScope: { kind: 'not_a_git_repository' } }) => ({
      response,
      instruction,
      commitTransition,
    })),
    runQualityGates: vi.fn(async () => ({ ok: true as const })),
    persistPreviousResponseSnapshot: vi.fn(),
    prepareInstruction: vi.fn<LoopDeps['prepareInstruction']>(() => ({ text: 'instruction', injectedReports: [], reviewScope: { kind: 'not_a_git_repository' } })),
    buildPhase1Instruction: vi.fn((_step: WorkflowStep, instruction: string) => instruction),
    prepareNormalStepExecution: vi.fn(async () => undefined),
    resolveStepProviderModel: vi.fn(() => ({ provider: undefined, model: undefined })),
    resolveStepProviderModelBeforeAutoRouting: vi.fn<LoopDeps['resolveStepProviderModelBeforeAutoRouting']>(() => ({ provider: undefined, model: undefined })),
    resolveRuntimeForStep: vi.fn(),
    addUserInput: vi.fn(),
    emit: vi.fn(),
    updateMaxSteps: vi.fn(),
    commitTransition,
    ...createWorkflowRunLoopTestContract(config, state, 'test task'),
  };
}

describe('WorkflowRunLoop loop monitor ordering', () => {
  it('does not let a loop monitor override a natural COMPLETE transition', async () => {
    const deps = makeDeps('COMPLETE');

    const result = await runWorkflowToCompletion(deps);

    expect(result.state.status).toBe('completed');
    expect(deps.cycleDetectorRecordAndCheck).not.toHaveBeenCalled();
    expect(deps.runLoopMonitorJudge).not.toHaveBeenCalled();
  });

  it('does not let a loop monitor override a natural ABORT transition', async () => {
    const deps = makeDeps('ABORT');

    const result = await runWorkflowToCompletion(deps);

    expect(result.abort?.kind).toBe('step_transition');
    expect(deps.commitTransition).toHaveBeenCalledWith({
      kind: 'next_step',
      nextStep: 'ABORT',
    });
    expect(deps.cycleDetectorRecordAndCheck).not.toHaveBeenCalled();
    expect(deps.runLoopMonitorJudge).not.toHaveBeenCalled();
  });

  it('commits a natural COMPLETE transition after terminal handling', async () => {
    const deps = makeDeps('COMPLETE');

    const result = await runWorkflowToCompletion(deps);

    expect(result.state.status).toBe('completed');
    expect(deps.commitTransition).toHaveBeenCalledWith({
      kind: 'next_step',
      nextStep: 'COMPLETE',
    });
  });

  it('commits a monitored COMPLETE transition after the monitor overrides a non-terminal transition', async () => {
    const deps = makeDeps('reviewers');
    deps.runLoopMonitorJudge.mockResolvedValue('COMPLETE');

    const result = await runWorkflowToCompletion(deps);

    expect(result.state.status).toBe('completed');
    expect(deps.runLoopMonitorJudge).toHaveBeenCalledOnce();
    expect(deps.commitTransition).toHaveBeenCalledWith({
      kind: 'next_step',
      nextStep: 'COMPLETE',
    });
  });
});
