import { writePhaseReportFixture } from './helpers/phase-report-fixture.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join, resolve } from 'node:path';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';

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

vi.mock('../core/workflow/phase-runner.js', () => ({
  runReportPhase: vi.fn().mockResolvedValue(undefined),
  runStatusJudgmentPhase: vi.fn().mockResolvedValue({ label: 'approved', method: 'auto_select' }),
}));

import { runAgent } from '../agents/runner.js';
import { WorkflowEngine, type WorkflowEngineOptions } from '../core/workflow/index.js';
import { runReportPhase, runStatusJudgmentPhase } from '../core/workflow/phase-runner.js';
import type { AgentResponse, WorkflowConfig } from '../core/models/index.js';
import type { LiveInterventionChannel } from '../core/workflow/live-intervention/types.js';
import { loadPersonaSessions, savePersonaSessions, updatePersonaSession } from '../infra/config/index.js';
import { LiveInterventionFileStore } from '../infra/workflow/live-intervention-store.js';
import { mockRuleEvaluation } from './rule-evaluator-test-double.js';
import {
  cleanupWorkflowEngine,
  createTestTmpDir,
  makeResponse,
  makeRule,
  makeStep,
} from './engine-test-helpers.js';

const REPORT_DIR = 'test-report-dir';

interface LiveWorkflowEngineOptions extends WorkflowEngineOptions {
  readonly liveIntervention: LiveInterventionChannel;
}

function createEngineOptions(
  projectCwd: string,
  liveIntervention: LiveInterventionChannel,
): LiveWorkflowEngineOptions {
  return {
    projectCwd,
    reportDirName: REPORT_DIR,
    provider: 'mock',
    liveIntervention,
  };
}

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

function markProviderDispatch(
  persona: string | undefined,
  instruction: string,
  options: Parameters<typeof runAgent>[2],
): void {
  options.onPromptResolved?.({
    systemPrompt: persona ?? '',
    userInstruction: instruction,
  });
  options.onDispatch?.(options.permissionMode);
}

describe('ParallelRunner live intervention integration', () => {
  let projectCwd: string;
  let engine: WorkflowEngine | undefined;

  beforeEach(() => {
    vi.resetAllMocks();
    projectCwd = createTestTmpDir();
    vi.mocked(mockRuleEvaluation).mockReturnValue({ index: 0, method: 'phase3_tag' });
  });

  afterEach(() => {
    if (engine !== undefined) {
      cleanupWorkflowEngine(engine);
      engine = undefined;
    }
    if (existsSync(projectCwd)) {
      rmSync(projectCwd, { recursive: true, force: true });
    }
  });

  it.each((['normal', 'completion', 'continuation'] as const).flatMap((mode) =>
    (['before', 'after'] as const).map((order) => ({ mode, order, siblingSessionId: undefined as string | undefined })),
  ).concat((['normal', 'completion'] as const).flatMap((mode) =>
    (['before', 'after'] as const).map((order) => ({ mode, order, siblingSessionId: 'sibling-new' })),
  ), (['before', 'after'] as const).map((order) => ({ mode: 'completion' as const, order, siblingSessionId: 'old-session' }))))('does not reuse a shared refused session ($mode, $order, $siblingSessionId)', async ({ mode, order, siblingSessionId }) => {
    const key = JSON.stringify(['shared-review', 'mock', 'test']);
    const siblingStarted = createDeferred<void>();
    const siblingSaved = createDeferred<void>();
    const freshSaved = createDeferred<void>();
    const requests: Array<{ step: string; sessionId: string | undefined; instruction: string;
      recovery: Parameters<typeof runAgent>[3] }> = [];
    let siblingCalls = 0;
    let refusingCalls = 0;
    const updates: Array<string | undefined> = [];
    vi.mocked(runStatusJudgmentPhase).mockImplementation(async (step) => {
      if (step.name === 'sibling') siblingSaved.resolve(undefined);
      return { label: 'approved', method: 'auto_select' };
    });
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options, recovery) => {
      markProviderDispatch(persona, instruction, options);
      if (options.internalAgentName === 'review-completion-judge') {
        return makeResponse({ structuredOutput: { complete: true, reason: 'covered', missing_paths: [] } });
      }
      const name = options.workflowMeta!.currentStep;
      requests.push({ step: name, sessionId: options.sessionId, instruction, recovery });
      if (name === 'refusing') {
        if (++refusingCalls === 1) {
          await siblingStarted.promise;
          if (order === 'before') await siblingSaved.promise;
          return makeResponse({ status: 'error', content: '', sessionId: undefined,
            error: 'resume refused', failureCategory: 'session_continuation_unsupported' });
        }
        return makeResponse({ content: 'refusing approved', sessionId: 'fresh-session' });
      }
      if (name === 'sibling') {
        siblingCalls++;
        if (siblingCalls === 1) {
          siblingStarted.resolve(undefined);
          if (order === 'after') await freshSaved.promise;
        }
        return makeResponse({ content: mode === 'continuation' && siblingCalls === 1 ? '' : 'sibling approved',
          sessionId: siblingSessionId });
      }
      return makeResponse({ content: 'after approved', sessionId: 'after-session' });
    });
    const config: WorkflowConfig = {
      name: 'shared-session-refusal', maxSteps: 8, initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        parallel: [makeStep('refusing', { session: 'continue', sessionKey: 'shared-review',
          rules: [makeRule('approved', 'COMPLETE')] }),
        makeStep('sibling', { session: 'continue', sessionKey: 'shared-review',
          ...(mode === 'completion' ? { completionRetry: { minRetry: 1, maxRetry: 1, retryInstruction: 'Recheck' } } : {}),
          rules: [makeRule('approved', 'COMPLETE'), makeRule('rejected', 'ABORT')] })],
        rules: [makeRule('all("approved")', 'after')],
      }), makeStep('after', { session: 'continue', sessionKey: 'shared-review', rules: [makeRule('approved', 'COMPLETE')] })],
    };
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      projectCwd, provider: 'mock', model: 'test', initialSessions: { [key]: 'old-session' },
      onSessionUpdate: (sessionKey, sessionId) => {
        if (sessionKey !== key) return;
        updates.push(sessionId);
        if (sessionId === 'fresh-session') freshSaved.resolve(undefined);
      },
    });
    const state = await engine.run();
    expect(state.status).toBe('completed');
    expect(requests.filter((request) => request.step === 'sibling')[0]?.sessionId).toBe('old-session');
    if (order === 'after') {
      expect(requests.filter((request) => request.step === 'sibling').slice(1).map((request) => request.sessionId)).not.toContain('old-session');
      expect(updates.slice(updates.indexOf('fresh-session') + 1)).not.toContain('old-session');
      if (mode !== 'normal' && siblingSessionId !== 'sibling-new') {
        const continued = requests.filter((request) => request.step === 'sibling')[1]!;
        expect(continued.sessionId).toBeUndefined();
        expect(continued.instruction).toContain('Run sibling');
        expect(continued.recovery).toMatchObject({ failureReason: expect.any(String), tools: [] });
      }
    }
    const after = requests.find((request) => request.step === 'after');
    expect(after?.sessionId).toBe(order === 'after' && siblingSessionId === 'sibling-new' ? 'sibling-new' : 'fresh-session');
    expect(state.stepOutputs.get('reviewers')?.content).toContain('sibling approved');
    expect(state.stepOutputs.get('reviewers')?.content).toContain('refusing approved');
  });

  it.each(['old-session', 'sibling-new'])('filters a discarded child merge ID while preserving a valid update (%s)', async (lateId) => {
    const key = JSON.stringify(['shared-child', 'mock', 'test']);
    const recoveryCompleted = createDeferred<void>();
    const makeChild = (name: string, steps: string[]): WorkflowConfig => ({ name,
      subworkflow: { callable: true }, maxSteps: 8, initialStep: steps[0]!,
      steps: steps.map((step, index) => makeStep(step, { session: 'continue', sessionKey: 'shared-child',
        rules: [makeRule('approved', steps[index + 1] ?? 'COMPLETE')] })),
    });
    const refusing = makeChild('refusing-child', ['refusing-leaf']);
    const late = makeChild('late-child', ['late-first', 'late-final']);
    const afterSessions: Array<string | undefined> = [];
    let refusingCalls = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      const name = options.workflowMeta!.currentStep;
      if (name === 'refusing-leaf') {
        if (++refusingCalls === 1) return makeResponse({ status: 'error', content: '', sessionId: undefined,
          error: 'child resume refused', failureCategory: 'session_continuation_unsupported' });
        recoveryCompleted.resolve(undefined);
        return makeResponse({ content: 'refusing child approved', sessionId: 'fresh-session' });
      }
      if (name === 'late-first') return makeResponse({ content: 'intermediate approved', sessionId: 'intermediate-session' });
      if (name === 'late-final') {
        await recoveryCompleted.promise;
        return makeResponse({ content: 'late child approved', sessionId: lateId });
      }
      afterSessions.push(options.sessionId);
      return makeResponse({ content: 'after approved', sessionId: 'after-session' });
    });
    const config: WorkflowConfig = { name: 'shared-child-merge', initialStep: 'reviewers', maxSteps: 8,
      steps: [makeStep('reviewers', {
        parallel: [refusing, late].map((child) => ({ kind: 'workflow_call' as const, name: child.name,
          personaDisplayName: child.name, instruction: '', call: child.name,
          rules: [makeRule('COMPLETE', 'COMPLETE')] })), rules: [makeRule('all("COMPLETE")', 'after')],
      }), makeStep('after', { session: 'continue', sessionKey: 'shared-child', rules: [makeRule('approved', 'COMPLETE')] })],
    };
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      projectCwd, provider: 'mock', model: 'test', initialSessions: { [key]: 'old-session' },
      workflowCallResolver: ({ step }) => step.call === refusing.name ? refusing : late,
    });
    const state = await engine.run();
    expect(state.status).toBe('completed');
    expect(afterSessions).toEqual([lateId === 'old-session' ? 'fresh-session' : 'sibling-new']);
    expect(state.stepOutputs.get('reviewers')?.content).toContain('late child approved');
    expect(state.stepOutputs.get('reviewers')?.content).toContain('refusing child approved');
  });

  it.each((['initial', 'completion'] as const).flatMap((refusalAt) =>
    [0, 1, 2].flatMap((restarts) => [undefined, 'fresh-session'].map((freshSessionId) => ({
      refusalAt, restarts, freshSessionId,
    }))),
  ))('does not restore a refused session after $restarts restarts ($refusalAt, $freshSessionId)', async ({ refusalAt, restarts, freshSessionId }) => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const sessionKey = JSON.stringify(['../personas/a.md', 'mock', 'test']);
    const siblingKey = JSON.stringify(['unrelated', 'mock', 'test']);
    const recoveryStarted = createDeferred<void>();
    const releaseRecovery = createDeferred<void>();
    const sessions: Array<string | undefined> = [];
    let issuedRestarts = 0;
    const refusalCall = refusalAt === 'initial' ? 1 : 2;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      if (options.internalAgentName === 'review-completion-judge') {
        return makeResponse({ structuredOutput: { complete: true, reason: 'covered', missing_paths: [] } });
      }
      sessions.push(options.sessionId);
      if (sessions.length === refusalCall) {
        return makeResponse({ status: 'error', content: '', error: 'resume refused', sessionId: undefined,
          failureCategory: 'session_continuation_unsupported' });
      }
      if (sessions.length === refusalCall + 1) {
        recoveryStarted.resolve(undefined);
        await releaseRecovery.promise;
      } else if (sessions.length > refusalCall + 1 && issuedRestarts < restarts) {
        issuedRestarts++;
        await store.issue(`restart ${issuedRestarts}`);
      }
      return makeResponse({ content: 'approved', sessionId: sessions.length < refusalCall ? 'old-session' : freshSessionId });
    });
    const config: WorkflowConfig = {
      name: 'parallel-refused-session-rollback', maxSteps: 5, initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        parallel: [makeStep('a', {
          session: 'continue',
          ...(refusalAt === 'completion' ? {
            completionRetry: { minRetry: 1, maxRetry: 1, retryInstruction: 'Recheck the boundary' },
          } : {}),
          rules: [makeRule('approved', 'COMPLETE')],
        })],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store), model: 'test',
      initialSessions: { [sessionKey]: 'old-session', [siblingKey]: 'unrelated-session' },
    });
    const run = engine.run();
    await recoveryStarted.promise;
    if (restarts > 0) {
      issuedRestarts++;
      await store.issue(`restart ${issuedRestarts}`);
    }
    releaseRecovery.resolve(undefined);
    const state = await run;
    expect(state.status).toBe('completed');
    expect(sessions[refusalCall - 1]).toBe('old-session');
    expect(sessions[refusalCall]).toBeUndefined();
    expect(sessions.slice(refusalCall)).not.toContain('old-session');
    expect(issuedRestarts).toBe(restarts);
    expect(state.personaSessions.get(sessionKey)).toBe(freshSessionId);
    expect(state.personaSessions.get(siblingKey)).toBe('unrelated-session');
  });

  it.each([1, 2].flatMap((depth) =>
    (['none', 'before_merge', 'after_merge'] as const).map((restartAt) => ({ depth, restartAt })),
  ))('does not reuse a child refused session after parent restart ($restartAt, depth $depth)', async ({ depth, restartAt }) => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const persona = '../personas/child-review.md';
    const sessionKey = JSON.stringify([persona, 'mock', 'test']);
    const sessions: Array<string | undefined> = [];
    const childConfig: WorkflowConfig = {
      name: 'refusal-child', subworkflow: { callable: true }, maxSteps: 8, initialStep: 'child-review',
      steps: [makeStep('child-review', { session: 'continue', rules: [makeRule('approved', 'COMPLETE')] })],
    };
    const middleConfig: WorkflowConfig = {
      name: 'refusal-middle', subworkflow: { callable: true }, maxSteps: 8, initialStep: 'middle-parallel',
      steps: [makeStep('middle-parallel', {
        parallel: [{ name: 'nested', personaDisplayName: 'nested', instruction: '', kind: 'workflow_call',
          call: childConfig.name, rules: [makeRule('COMPLETE', 'COMPLETE')] }],
        rules: [makeRule('approved', 'COMPLETE')],
      })],
    };
    const config: WorkflowConfig = {
      name: 'child-refusal-parent-rollback', maxSteps: 8, initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        parallel: [{ name: 'delegated', personaDisplayName: 'delegated', instruction: '',
          kind: 'workflow_call', call: depth === 1 ? childConfig.name : middleConfig.name,
          rules: [makeRule('COMPLETE', 'COMPLETE')] }],
        rules: [makeRule('approved', 'after'), makeRule('rejected', 'ABORT')],
      }), makeStep('after', { persona, session: 'continue', rules: [makeRule('approved', 'COMPLETE')] })],
    };
    let parentJudgments = 0;
    vi.mocked(runStatusJudgmentPhase).mockImplementation(async (step) => {
      if (step.name !== 'reviewers') return { label: 'approved', method: 'auto_select' };
      parentJudgments++;
      if (restartAt === 'after_merge' && parentJudgments === 1) await store.issue('restart after merging the child');
      return { label: 'approved', method: 'auto_select' };
    });
    vi.mocked(runAgent).mockImplementation(async (agent, instruction, options) => {
      markProviderDispatch(agent, instruction, options);
      sessions.push(options.sessionId);
      if (sessions.length === 1) return makeResponse({ status: 'error', content: '', error: 'child resume refused', sessionId: undefined,
        failureCategory: 'session_continuation_unsupported' });
      if (restartAt === 'before_merge' && sessions.length === 2) await store.issue('restart before merging the child');
      return makeResponse({ content: 'approved', sessionId: sessions.length === 2 ? 'fresh-session' : 'after-session' });
    });
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store), model: 'test',
      initialSessions: { [sessionKey]: 'old-session' },
      workflowCallResolver: ({ step }) => step.call === childConfig.name ? childConfig : middleConfig,
    });
    const state = await engine.run();
    expect(state.status).toBe('completed');
    expect(parentJudgments).toBe(restartAt === 'after_merge' ? 2 : 1);
    expect(sessions.length).toBeGreaterThanOrEqual(3);
    expect(sessions.slice(0, 2)).toEqual(['old-session', undefined]);
    expect(sessions.slice(2)).not.toContain('old-session');
    if (restartAt === 'none') expect(sessions[2]).toBe('fresh-session');
    expect(state.personaSessions.get(sessionKey)).toBe('after-session');
  });

  it.each([
    { restartBeforeMerge: true },
    { restartBeforeMerge: false },
  ])('persists a child session discard at the execution limit ($restartBeforeMerge)', async ({ restartBeforeMerge }) => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const sessionKey = JSON.stringify(['../personas/child-review.md', 'mock', 'test']);
    const sessionId = 'old-session';
    const child: WorkflowConfig = {
      name: 'refusal-at-limit-child', subworkflow: { callable: true }, maxSteps: 8, initialStep: 'child-review',
      steps: [makeStep('child-review', { session: 'continue', rules: [makeRule('approved', 'COMPLETE')] })],
    };
    const config: WorkflowConfig = {
      name: 'child-refusal-at-limit', maxSteps: 8, initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        parallel: [{ name: 'delegated', personaDisplayName: 'delegated', instruction: '', kind: 'workflow_call',
          call: child.name, rules: [makeRule('COMPLETE', 'COMPLETE')] }],
        rules: [makeRule('all("COMPLETE")', 'COMPLETE')],
      })],
    };
    const engineOptions = {
      projectCwd, provider: 'mock', model: 'test', workflowCallResolver: () => child,
      onSessionUpdate: (key, id) => updatePersonaSession(projectCwd, key, id, 'mock'),
    } satisfies WorkflowEngineOptions;
    const requests: Array<{ sessionId: string | undefined; savedSessions: Record<string, string> }> = [];
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      requests.push({ sessionId: options.sessionId, savedSessions: loadPersonaSessions(projectCwd, 'mock') });
      if (requests.length < 3) return makeResponse({ content: '', sessionId: undefined });
      if (requests.length === 3) {
        if (restartBeforeMerge) await store.issue('restart before merging the child');
        return makeResponse({ status: 'error', content: '', sessionId: undefined,
          error: 'child resume refused', failureCategory: 'session_continuation_unsupported' });
      }
      return makeResponse({ content: 'approved', sessionId: 'fresh-session' });
    });
    savePersonaSessions(projectCwd, { [sessionKey]: sessionId }, 'mock');
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store),
      ...engineOptions,
      initialSessions: loadPersonaSessions(projectCwd, 'mock'),
    });
    const abort = vi.fn();
    engine.once('workflow:abort', abort);

    const state = await engine.run();
    const requestCount = restartBeforeMerge ? 4 : 3;

    expect(requests.map((request) => request.sessionId)).toEqual(
      restartBeforeMerge ? [sessionId, sessionId, sessionId, undefined] : [sessionId, sessionId, sessionId],
    );
    expect(state.status).toBe(restartBeforeMerge ? 'completed' : 'aborted');
    expect(state.personaSessions.get(sessionKey)).toBe(restartBeforeMerge ? 'fresh-session' : undefined);
    if (!restartBeforeMerge) {
      expect(abort).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('child resume refused'),
        'step_error', expect.anything());
    }
    const savedSessions = restartBeforeMerge ? requests[3]!.savedSessions : loadPersonaSessions(projectCwd, 'mock');
    expect(savedSessions).toEqual({});

    const reloadedEngine = new WorkflowEngine(config, projectCwd, 'test task', {
      ...engineOptions, initialSessions: savedSessions, reportDirName: 'reload-refused-child-session',
    });
    try {
      expect((await reloadedEngine.run()).status).toBe('completed');
      expect(requests.slice(requestCount).map((request) => request.sessionId)).toEqual([undefined]);
    } finally {
      cleanupWorkflowEngine(reloadedEngine);
    }
  });

  it('keeps the refused child session discarded when reusing its result during a fallback and live restart', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const persona = '../personas/child-review.md';
    const key = JSON.stringify([persona, 'mock', 'test']);
    const childSessions: Array<string | undefined> = [];
    const afterSessions: Array<string | undefined> = [];
    let siblingCalls = 0;
    let parentJudgments = 0;
    const childCallsAtJudgment: number[] = [];
    const child: WorkflowConfig = {
      name: 'reusable-refusal-child', subworkflow: { callable: true }, maxSteps: 8, initialStep: 'child-review',
      steps: [makeStep('child-review', { session: 'continue', provider: 'mock', model: 'test', rules: [makeRule('approved', 'COMPLETE')] })],
    };
    vi.mocked(runAgent).mockImplementation(async (agent, instruction, options) => {
      markProviderDispatch(agent, instruction, options);
      if (agent === persona) {
        childSessions.push(options.sessionId);
        return childSessions.length === 1
          ? makeResponse({ status: 'error', content: '', sessionId: undefined, error: 'child resume refused',
              failureCategory: 'session_continuation_unsupported' })
          : makeResponse({ content: 'approved', sessionId: 'fresh-session' });
      }
      if (agent === '../personas/after.md') {
        afterSessions.push(options.sessionId);
        return makeResponse({ content: 'approved', sessionId: 'after-session' });
      }
      siblingCalls++;
      return siblingCalls === 1
        ? makeResponse({ status: 'rate_limited', content: '', sessionId: undefined, error: 'Rate limited', errorKind: 'rate_limit' })
        : makeResponse({ content: 'approved', sessionId: 'sibling-session' });
    });
    vi.mocked(runStatusJudgmentPhase).mockImplementation(async () => {
      childCallsAtJudgment.push(childSessions.length);
      if (++parentJudgments === 1) await store.issue('restart after reusing the completed child');
      return { label: 'approved', method: 'auto_select' };
    });
    const config: WorkflowConfig = {
      name: 'reusable-child-parent', maxSteps: 8, initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        concurrency: 1,
        parallel: [{ name: 'delegated', personaDisplayName: 'delegated', instruction: '', kind: 'workflow_call',
          call: child.name, rules: [makeRule('COMPLETE', 'COMPLETE')] },
        makeStep('limited', { provider: 'claude', model: 'sonnet', rules: [makeRule('approved', 'COMPLETE')] })],
        rules: [makeRule('approved', 'after'), makeRule('rejected', 'ABORT')],
      }), makeStep('after', { sessionKey: persona, session: 'continue', provider: 'mock', model: 'test',
        rules: [makeRule('approved', 'COMPLETE')] })],
    };
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store), model: 'test', workflowCallResolver: () => child,
      initialSessions: { [key]: 'old-session' },
      rateLimitFallback: { switchChain: [{ provider: 'codex', model: 'gpt-5' }] },
    });
    const state = await engine.run();
    expect(state.status).toBe('completed');
    expect(childSessions).toEqual(['old-session', undefined, 'fresh-session']);
    expect(childCallsAtJudgment).toEqual([2, 3]);
    expect(siblingCalls).toBe(3);
    expect(parentJudgments).toBe(2);
    expect(afterSessions).toEqual(['fresh-session']);
    expect(state.personaSessions.get(key)).toBe('after-session');
  });

  it('passes previously delivered instructions once to parallel agents and every workflow_call child step', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const content = 'docs は変えない';
    await store.issue(content);
    const childConfig: WorkflowConfig = {
      name: 'history-child', subworkflow: { callable: true }, maxSteps: 4, initialStep: 'adjudicate',
      steps: [
        makeStep('adjudicate', { rules: [makeRule('approved', 'replan')] }),
        makeStep('replan', { rules: [makeRule('approved', 'COMPLETE')] }),
      ],
    };
    const config: WorkflowConfig = {
      name: 'history-parallel-parent', maxSteps: 8, initialStep: 'implement',
      steps: [
        makeStep('implement', { rules: [makeRule('approved', 'reviewers')] }),
        makeStep('reviewers', {
          concurrency: 2,
          parallel: [
            makeStep('agent-review', { rules: [makeRule('approved', 'COMPLETE')] }),
            { name: 'delegated', personaDisplayName: 'delegated', instruction: '', kind: 'workflow_call',
              call: childConfig.name, rules: [makeRule('COMPLETE', 'COMPLETE')] },
          ],
          rules: [makeRule('all("approved")', 'COMPLETE')],
        }),
      ],
    };
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      return makeResponse({ content: 'approved', sessionId: `${persona}-session` });
    });
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store), workflowCallResolver: () => childConfig,
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    const calls = vi.mocked(runAgent).mock.calls;
    expect(calls.map(([persona]) => persona).sort()).toEqual([
      '../personas/implement.md', '../personas/agent-review.md',
      '../personas/adjudicate.md', '../personas/replan.md',
    ].sort());
    const deliveries = readFileSync(store.getFilePath(), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((event) => event.type === 'delivered');
    expect(deliveries).toHaveLength(1);
    expect(store.read()).toMatchObject({ pending: 0, deliveredNextStep: 1 });
    for (const [persona, instruction] of calls) {
      expect.soft(instruction.split(content).length - 1, persona).toBe(1);
    }
  });

  it('waits for the active substep, discards the interrupted trial, and reruns the whole parallel step', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    let resolveFirstTurn!: (response: AgentResponse) => void;
    const firstTurn = new Promise<AgentResponse>((resolve) => {
      resolveFirstTurn = resolve;
    });
    let firstTurnStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstTurnStarted = resolve;
    });
    const abortSignals: (AbortSignal | undefined)[] = [];

    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      abortSignals.push(options.abortSignal);
      const callNumber = vi.mocked(runAgent).mock.calls.length;
      if (callNumber === 1) {
        markProviderDispatch(persona, instruction, options);
        firstTurnStarted();
        return firstTurn;
      }
      markProviderDispatch(persona, instruction, options);
      if (callNumber === 2) {
        return makeResponse({ content: 'a from rerun', sessionId: 'rerun-session' });
      }
      return makeResponse({ content: 'b from rerun', sessionId: 'b-session' });
    });

    const config: WorkflowConfig = {
      name: 'live-intervention-parallel',
      maxSteps: 10,
      initialStep: 'reviewers',
      steps: [{
        ...makeStep('reviewers', {
          concurrency: 1,
          parallel: [
            makeStep('a', { rules: [makeRule('approved', 'COMPLETE')] }),
            makeStep('b', { rules: [makeRule('approved', 'COMPLETE')] }),
          ],
          rules: [makeRule('all("approved")', 'COMPLETE')],
        }),
      }],
    };

    engine = new WorkflowEngine(config, projectCwd, 'test task', createEngineOptions(projectCwd, store));
    const runPromise = engine.run();
    await started;
    await store.issue('parallel rerun instruction', '2026-09-03T00:00:00.000Z');
    resolveFirstTurn(makeResponse({
      content: 'a from interrupted trial',
      sessionId: 'trial-session',
    }));

    const state = await runPromise;
    const calls = vi.mocked(runAgent).mock.calls;
    const rawEvents = readFileSync(store.getFilePath(), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const delivery = rawEvents.find((event) => event.type === 'delivered');

    expect(state.status).toBe('completed');
    expect(calls.map((call) => call[0])).toEqual([
      '../personas/a.md',
      '../personas/a.md',
      '../personas/b.md',
    ]);
    expect(calls[0]?.[2].abortSignal?.aborted).toBe(false);
    expect(calls[1]?.[2].sessionId).not.toBe('trial-session');
    expect(calls[1]?.[1]).toContain('parallel rerun instruction');
    expect(calls[2]?.[1]).toContain('parallel rerun instruction');
    expect(state.stepOutputs.get('a')?.content).toBe('a from rerun');
    expect(state.stepOutputs.get('b')?.content).toBe('b from rerun');
    expect(delivery).toMatchObject({
      type: 'delivered',
      mode: 'next_step',
      target: 'parallel_restart',
      instructionIds: [1],
    });
    expect(store.read()).toMatchObject({
      pending: 0,
      deliveredNextStep: 1,
      instructions: [expect.objectContaining({ state: 'deliveredNextStep' })],
    });
  });

  it('delivers a completed gate failure with a live instruction only to its own sub-step', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const firstInstruction = 'Revise the parallel implementation';
    const secondInstruction = 'Preserve the finished files';
    const guidance = 'Inspect the generated fixture.';
    const privateOutput = 'fixture command output';
    const attempts = join(projectCwd, 'gate-attempts');
    const firstSiblingTurn = createDeferred<void>();
    writeFileSync(join(projectCwd, 'check.mjs'), [
      "import { appendFileSync, existsSync, readFileSync } from 'node:fs';",
      'const attempt = existsSync("gate-attempts") ? readFileSync("gate-attempts", "utf8").trim().split("\\n").length + 1 : 1;',
      'appendFileSync("gate-attempts", String(attempt) + "\\n");',
      'while (attempt <= 2 && !existsSync("release-gate-" + attempt)) await new Promise((resolve) => setTimeout(resolve, 20));',
      `if (attempt === 1) { process.stderr.write(${JSON.stringify(privateOutput)}); process.exitCode = 7; }`,
    ].join('\n'));
    let firstSibling = true;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      if (persona === '../personas/b.md' && firstSibling) {
        firstSibling = false;
        await firstSiblingTurn.promise;
      }
      return makeResponse({ content: 'approved', sessionId: `${persona}-session` });
    });
    const step = makeStep('reviewers', {
      concurrency: 2,
      parallel: [
        makeStep('a', {
          passPreviousResponse: false,
          qualityGates: [{
            type: 'command', runAt: 'before_report', name: 'fixture-check', command: 'node check.mjs', guidance, timeoutMs: 10000,
          }],
          rules: [makeRule('approved', 'COMPLETE')],
        }),
        makeStep('b', { rules: [makeRule('approved', 'COMPLETE')] }),
      ],
      rules: [makeRule('all("approved")', 'COMPLETE')],
    });
    engine = new WorkflowEngine({
      name: 'live-intervention-parallel-gate', maxSteps: 5, initialStep: step.name, steps: [step],
    }, projectCwd, 'test task', createEngineOptions(projectCwd, store));
    const execution = engine.run();

    try {
      await vi.waitFor(() => expect(readFileSync(attempts, 'utf8')).toBe('1\n'));
      await store.issue(firstInstruction);
      firstSiblingTurn.resolve(undefined);
      writeFileSync(join(projectCwd, 'release-gate-1'), 'ready');

      await vi.waitFor(() => expect(readFileSync(attempts, 'utf8')).toBe('1\n2\n'));
      await store.issue(secondInstruction);
      writeFileSync(join(projectCwd, 'release-gate-2'), 'ready');
      const result = await execution;
      expect(result.status).toBe('completed');
      expect(result.stepOutputs.get(step.name)?.parallelBeforeReportGateFailures).toBeUndefined();
      expect(readFileSync(attempts, 'utf8')).toBe('1\n2\n3\n');

      const calls = vi.mocked(runAgent).mock.calls;
      const workerPrompts = calls.filter(([persona]) => persona === '../personas/a.md').map(([, prompt]) => prompt);
      const siblingPrompts = calls.filter(([persona]) => persona === '../personas/b.md').map(([, prompt]) => prompt);
      expect(workerPrompts).toHaveLength(3);
      expect(siblingPrompts).toHaveLength(3);
      const retry = workerPrompts[1]!;
      expect(retry).toContain(firstInstruction);
      expect(retry).toContain('Quality gate failed: fixture-check');
      expect(retry).toContain('Exit code: 7');
      expect(retry).toContain(`Guidance for the failed check:\n\n${JSON.stringify(guidance)}`);
      const logRef = retry.match(/^Output log: (.+)$/m)?.[1];
      expect(logRef).toBeDefined();
      expect(readFileSync(join(projectCwd, logRef!), 'utf8')).toContain(privateOutput);
      expect(retry).not.toContain(privateOutput);
      for (const prompt of siblingPrompts.slice(1)) {
        expect(prompt).toContain(firstInstruction);
        expect(prompt).not.toMatch(/fixture-check|Exit code: 7|Output log:|Inspect the generated fixture/);
      }
      expect(workerPrompts[2]).toContain(secondInstruction);
      expect(workerPrompts[2]).toContain('Quality gate failed: fixture-check');
      expect(workerPrompts[2]).toContain('Exit code: 7');
    } finally {
      firstSiblingTurn.resolve(undefined);
      for (const attempt of [1, 2]) {
        writeFileSync(join(projectCwd, `release-gate-${attempt}`), 'cleanup');
      }
      await execution.catch(() => undefined);
    }
  });

  it('reruns the whole parallel step when the parent status judgment receives an instruction', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    let issued = false;
    vi.mocked(runReportPhase).mockImplementation(async (_step, _iteration, context, onReportWritten) => {
      const reportDir = resolve(projectCwd, context.reportDir);
      mkdirSync(reportDir, { recursive: true });
      writePhaseReportFixture(context, 'review.md', 'review report');
      onReportWritten?.('review.md');
    });
    vi.mocked(runStatusJudgmentPhase).mockImplementation(async (step) => {
      if (step.name === 'reviewers' && !issued) {
        issued = true;
        await store.issue('parent judgment rerun instruction');
      }
      return { label: 'approved', method: 'auto_select' };
    });
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      return makeResponse({
        persona: typeof persona === 'string' ? persona : 'reviewer',
        content: `${typeof persona === 'string' ? persona : 'reviewer'} result`,
        sessionId: `${typeof persona === 'string' ? persona : 'reviewer'}-session`,
      });
    });

    const config: WorkflowConfig = {
      name: 'live-intervention-parent-judgment-restart',
      maxSteps: 10,
      initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        concurrency: 2,
        parallel: [
          makeStep('a', { outputContracts: [{ name: 'review.md', format: 'markdown' }], rules: [makeRule('approved', 'COMPLETE')] }),
          makeStep('b', { rules: [makeRule('approved', 'COMPLETE')] }),
        ],
        rules: [
          makeRule('approved', 'COMPLETE'),
          makeRule('needs-fix', 'ABORT'),
        ],
      })],
    };

    engine = new WorkflowEngine(config, projectCwd, 'test task', createEngineOptions(projectCwd, store));
    const emittedReports = vi.fn();
    engine.on('step:report', emittedReports);
    const state = await engine.run();
    const calls = vi.mocked(runAgent).mock.calls;
    const deliveryEvents = readFileSync(store.getFilePath(), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((event) => event.type === 'delivered');
    const aCalls = calls.filter(([persona]) => persona === '../personas/a.md');
    const bCalls = calls.filter(([persona]) => persona === '../personas/b.md');

    expect(state.status).toBe('completed');
    expect(emittedReports).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runStatusJudgmentPhase)).toHaveBeenCalledTimes(2);
    expect(aCalls).toHaveLength(2);
    expect(bCalls).toHaveLength(2);
    expect(aCalls[0]?.[1]).not.toContain('parent judgment rerun instruction');
    expect(bCalls[0]?.[1]).not.toContain('parent judgment rerun instruction');
    expect(aCalls[1]?.[1]).toContain('parent judgment rerun instruction');
    expect(bCalls[1]?.[1]).toContain('parent judgment rerun instruction');
    expect(deliveryEvents).toEqual([
      expect.objectContaining({
        mode: 'next_step',
        target: 'parallel_restart',
        instructionIds: [1],
      }),
    ]);
    expect(store.read()).toMatchObject({
      pending: 0,
      deliveredNextStep: 1,
      instructions: [expect.objectContaining({ state: 'deliveredNextStep' })],
    });
  });

  it('aborts with an ordinary parent judgment error without creating a restart delivery', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const abort = vi.fn();
    let parentJudgmentCalls = 0;
    vi.mocked(runStatusJudgmentPhase).mockImplementation(async (step) => {
      if (step.name === 'reviewers') {
        parentJudgmentCalls += 1;
        await store.issue('instruction before ordinary parent failure');
        throw new Error('ordinary parent status judgment failure');
      }
      return { label: 'approved', method: 'auto_select' };
    });
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      return makeResponse({
        persona: typeof persona === 'string' ? persona : 'reviewer',
        content: `${typeof persona === 'string' ? persona : 'reviewer'} result`,
        sessionId: `${typeof persona === 'string' ? persona : 'reviewer'}-session`,
      });
    });

    const config: WorkflowConfig = {
      name: 'live-intervention-parent-judgment-error',
      maxSteps: 10,
      initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        concurrency: 2,
        parallel: [
          makeStep('a', { rules: [makeRule('approved', 'COMPLETE')] }),
          makeStep('b', { rules: [makeRule('approved', 'COMPLETE')] }),
        ],
        rules: [
          makeRule('approved', 'COMPLETE'),
          makeRule('needs-fix', 'ABORT'),
        ],
      })],
    };

    engine = new WorkflowEngine(config, projectCwd, 'test task', createEngineOptions(projectCwd, store));
    engine.on('workflow:abort', abort);
    const state = await engine.run();
    const calls = vi.mocked(runAgent).mock.calls;
    const deliveryEvents = readFileSync(store.getFilePath(), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((event) => event.type === 'delivered');
    const aCalls = calls.filter(([persona]) => persona === '../personas/a.md');
    const bCalls = calls.filter(([persona]) => persona === '../personas/b.md');

    expect(state.status).toBe('aborted');
    expect(parentJudgmentCalls).toBe(1);
    expect(aCalls).toHaveLength(1);
    expect(bCalls).toHaveLength(1);
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[1]).toContain(
      'ordinary parent status judgment failure',
    );
    expect(abort.mock.calls[0]?.[2]).toBe('runtime_error');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({
      kind: 'runtime_error',
      step: 'reviewers',
      reason: 'Step execution failed: ordinary parent status judgment failure',
      error: 'ordinary parent status judgment failure',
    });
    expect(deliveryEvents).toHaveLength(0);
    expect(store.read()).toMatchObject({
      pending: 0,
      deliveredNextStep: 0,
      terminalStatus: 'failed',
      unconsumedWarned: 1,
      instructions: [expect.objectContaining({ state: 'unconsumedWarned' })],
    });
  });

  it('does not continue a sub-step after its report phase observes a new instruction', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const reportStarted = createDeferred<void>();
    const reportRelease = createDeferred<void>();
    let reportCalls = 0;
    vi.mocked(runReportPhase).mockImplementation(async () => {
      reportCalls += 1;
      reportStarted.resolve(undefined);
      await reportRelease.promise;
    });

    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      return makeResponse({
        content: `parallel result ${vi.mocked(runAgent).mock.calls.length}`,
        sessionId: `parallel-session-${vi.mocked(runAgent).mock.calls.length}`,
      });
    });

    const config: WorkflowConfig = {
      name: 'live-intervention-parallel-report-boundary',
      maxSteps: 10,
      initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        concurrency: 1,
        parallel: [makeStep('reviewer', {
          outputContracts: [{ name: 'review.md', format: 'markdown' }],
          rules: [makeRule('approved', 'COMPLETE')],
        })],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      })],
    };

    engine = new WorkflowEngine(config, projectCwd, 'test task', createEngineOptions(projectCwd, store));
    const runPromise = engine.run();
    await reportStarted.promise;
    await store.issue('instruction during report phase', '2026-09-03T00:00:00.000Z');
    reportRelease.resolve(undefined);

    const state = await runPromise;

    expect(state.status).toBe('completed');
    expect(reportCalls).toBe(2);
    expect(vi.mocked(mockRuleEvaluation)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runAgent).mock.calls[0]?.[1]).not.toContain('instruction during report phase');
    expect(vi.mocked(runAgent).mock.calls[1]?.[1]).toContain('instruction during report phase');
    expect(state.stepOutputs.get('reviewer')?.content).toBe('parallel result 2');
  });

  it('settles live delivery before the completion judge under lock contention', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const content = 'Inspect the live parallel review boundary';
    await store.issue(content);
    const dispatched = createDeferred<void>();
    const judgeRequirements: string[] = [];
    const lockPath = `${store.getFilePath()}.lock`;
    let lockFd: number | undefined;
    const releaseLock = (): void => {
      if (lockFd === undefined) return;
      closeSync(lockFd);
      lockFd = undefined;
      unlinkSync(lockPath);
    };
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') {
        expect(store.read()).toMatchObject({ pending: 0, deliveredNextStep: 1 });
        const payload = JSON.parse(instruction.slice(instruction.indexOf('{'))) as { review_requirements: string };
        judgeRequirements.push(payload.review_requirements);
        return makeResponse({
          structuredOutput: { complete: true, reason: 'covered', missing_paths: [] },
        });
      }
      lockFd = openSync(lockPath, 'wx');
      markProviderDispatch(persona, instruction, options);
      dispatched.resolve();
      return makeResponse({ content: 'approved', sessionId: 'review-session' });
    });
    const config: WorkflowConfig = {
      name: 'parallel-review-delivery-settlement',
      maxSteps: 1,
      initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        parallel: [makeStep('reviewer', {
          completionRetry: { minRetry: 0, maxRetry: 1, retryInstruction: 'Recheck review gaps.' },
          rules: [makeRule('approved', 'COMPLETE')],
        })],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, projectCwd, 'test task', createEngineOptions(projectCwd, store));
    const runPromise = engine.run();
    try {
      await dispatched.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(store.read()).toMatchObject({ pending: 1, deliveredNextStep: 0 });
      expect(vi.mocked(runAgent).mock.calls.filter(([, , options]) =>
        options.internalAgentName === 'review-completion-judge')).toHaveLength(0);
      releaseLock();

      expect((await runPromise).status).toBe('completed');
      expect(judgeRequirements).toHaveLength(1);
      expect(judgeRequirements[0]!.split(content)).toHaveLength(2);
      expect(store.read()).toMatchObject({ pending: 0, deliveredNextStep: 1 });
    } finally {
      releaseLock();
      await runPromise;
    }
  });

  it('aborts without judging when live delivery persistence fails', async () => {
    const failure = new Error('delivery persistence failed');
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR, async () => {
      throw failure;
    });
    await store.issue('Inspect the live parallel review boundary');
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      return makeResponse({ content: 'approved', sessionId: 'review-session' });
    });
    const config: WorkflowConfig = {
      name: 'parallel-review-delivery-failure',
      maxSteps: 1,
      initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        parallel: [makeStep('reviewer', {
          completionRetry: { minRetry: 0, maxRetry: 1, retryInstruction: 'Recheck review gaps.' },
          rules: [makeRule('approved', 'COMPLETE')],
        })],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      })],
    };
    engine = new WorkflowEngine(config, projectCwd, 'test task', createEngineOptions(projectCwd, store));
    const abort = vi.fn();
    engine.on('workflow:abort', abort);

    expect((await engine.run()).status).toBe('aborted');
    expect(abort.mock.calls[0]?.[3]).toMatchObject({ kind: 'runtime_error', error: failure.message });
    expect(vi.mocked(runAgent).mock.calls.filter(([, , options]) =>
      options.internalAgentName === 'review-completion-judge')).toHaveLength(0);
    expect(store.read()).toMatchObject({ pending: 0, deliveredNextStep: 1, terminalStatus: 'failed' });
  });

  it('settles the current delivery before preparing a restart snapshot under lock contention', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    await store.issue('initial parallel instruction', '2026-09-03T00:00:00.000Z');
    const firstTurn = createDeferred<AgentResponse>();
    let firstTurnStarted!: () => void;
    const firstTurnStartedPromise = new Promise<void>((resolve) => {
      firstTurnStarted = resolve;
    });
    let commitReleased = false;
    let restartPreparedBeforeCommitRelease = false;
    const originalPrepareDelivery = store.prepareDelivery.bind(store);
    vi.spyOn(store, 'prepareDelivery').mockImplementation((context) => {
      if (context.target === 'parallel_restart' && !commitReleased) {
        restartPreparedBeforeCommitRelease = true;
      }
      return originalPrepareDelivery(context);
    });

    const lockPath = `${store.getFilePath()}.lock`;
    let lockFd: number | undefined;
    const releaseLock = (): void => {
      if (lockFd === undefined) {
        return;
      }
      closeSync(lockFd);
      lockFd = undefined;
      if (existsSync(lockPath)) {
        unlinkSync(lockPath);
      }
    };

    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const callNumber = vi.mocked(runAgent).mock.calls.length;
      if (callNumber === 1) {
        await store.issue('parallel follow-up instruction', '2026-09-03T00:00:01.000Z');
        lockFd = openSync(lockPath, 'wx');
        markProviderDispatch(persona, instruction, options);
        firstTurnStarted();
        return firstTurn.promise;
      }
      markProviderDispatch(persona, instruction, options);
      return makeResponse({
        content: callNumber === 2 ? 'a from rerun' : 'b from rerun',
        sessionId: `rerun-session-${callNumber}`,
      });
    });

    const config: WorkflowConfig = {
      name: 'live-intervention-parallel-settlement',
      maxSteps: 10,
      initialStep: 'reviewers',
      steps: [{
        ...makeStep('reviewers', {
          concurrency: 1,
          parallel: [
            makeStep('a', { rules: [makeRule('approved', 'COMPLETE')] }),
            makeStep('b', { rules: [makeRule('approved', 'COMPLETE')] }),
          ],
          rules: [makeRule('all("approved")', 'COMPLETE')],
        }),
      }],
    };

    try {
      engine = new WorkflowEngine(
        config,
        projectCwd,
        'test task',
        createEngineOptions(projectCwd, store),
      );
      const runPromise = engine.run();
      await firstTurnStartedPromise;
      firstTurn.resolve(makeResponse({
        content: 'a from interrupted trial',
        sessionId: 'trial-session',
      }));
      await new Promise<void>((resolve) => setImmediate(resolve));
      commitReleased = true;
      releaseLock();

      const state = await runPromise;
      const calls = vi.mocked(runAgent).mock.calls;
      const rawEvents = readFileSync(store.getFilePath(), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const deliveryEvents = rawEvents.filter((event) => event.type === 'delivered');

      expect(state.status).toBe('completed');
      expect(restartPreparedBeforeCommitRelease).toBe(false);
      expect(calls).toHaveLength(3);
      expect(calls[1]?.[1]).toContain('initial parallel instruction');
      expect(calls[1]?.[1]).toContain('parallel follow-up instruction');
      expect(calls[2]?.[1]).toContain('parallel follow-up instruction');
      expect(deliveryEvents).toEqual([
        expect.objectContaining({
          mode: 'next_step',
          target: 'parallel_step',
          instructionIds: [1],
        }),
        expect.objectContaining({
          mode: 'next_step',
          target: 'parallel_restart',
          instructionIds: [2],
        }),
      ]);
      expect(store.read()).toMatchObject({
        pending: 0,
        deliveredNextStep: 2,
        instructions: [
          expect.objectContaining({ state: 'deliveredNextStep' }),
          expect.objectContaining({ state: 'deliveredNextStep' }),
        ],
      });
    } finally {
      commitReleased = true;
      releaseLock();
    }
  });

  it('waits for late substep dispatches before preparing a restart snapshot', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    await store.issue('initial parallel instruction', '2026-09-03T00:00:00.000Z');
    const firstCallGate = createDeferred<void>();
    let firstCallStarted!: () => void;
    const firstCallStartedPromise = new Promise<void>((resolve) => {
      firstCallStarted = resolve;
    });
    let liveInterventionReadCount = 0;
    let delayedIssue: Promise<number> | undefined;
    const liveIntervention: LiveInterventionChannel = {
      read: () => {
        const state = store.read();
        liveInterventionReadCount += 1;
        if (liveInterventionReadCount === 2) {
          delayedIssue = store.issue('parallel delayed dispatch instruction', '2026-09-03T00:00:01.000Z');
        }
        return state;
      },
      prepareDelivery: (context) => store.prepareDelivery(context),
      commitDelivery: (delivery) => store.commitDelivery(delivery),
      recordTerminal: (status, terminalAt) => store.recordTerminal(status, terminalAt),
    };

    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const callNumber = vi.mocked(runAgent).mock.calls.length;
      if (callNumber === 1) {
        firstCallStarted();
        await firstCallGate.promise;
        markProviderDispatch(persona, instruction, options);
        return makeResponse({
          content: 'a from delayed trial',
          sessionId: 'delayed-trial-session',
        });
      }
      markProviderDispatch(persona, instruction, options);
      return makeResponse({
        content: callNumber === 2 ? 'a from rerun' : 'b from rerun',
        sessionId: `rerun-session-${callNumber}`,
      });
    });

    const config: WorkflowConfig = {
      name: 'live-intervention-parallel-delayed-dispatch',
      maxSteps: 10,
      initialStep: 'reviewers',
      steps: [{
        ...makeStep('reviewers', {
          concurrency: 2,
          parallel: [
            makeStep('a', { rules: [makeRule('approved', 'COMPLETE')] }),
            makeStep('b', { rules: [makeRule('approved', 'COMPLETE')] }),
          ],
          rules: [makeRule('all("approved")', 'COMPLETE')],
        }),
      }],
    };

    engine = new WorkflowEngine(config, projectCwd, 'test task', createEngineOptions(projectCwd, liveIntervention));
    const runPromise = engine.run();
    await firstCallStartedPromise;
    await delayedIssue;
    firstCallGate.resolve(undefined);

    const state = await runPromise;
    const calls = vi.mocked(runAgent).mock.calls;
    const rawEvents = readFileSync(store.getFilePath(), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const deliveryEvents = rawEvents.filter((event) => event.type === 'delivered');

    expect(state.status).toBe('completed');
    expect(calls).toHaveLength(3);
    expect(calls[1]?.[1]).toContain('initial parallel instruction');
    expect(calls[1]?.[1]).toContain('parallel delayed dispatch instruction');
    expect(calls[2]?.[1]).toContain('parallel delayed dispatch instruction');
    expect(deliveryEvents).toEqual([
      expect.objectContaining({
        mode: 'next_step',
        target: 'parallel_step',
        instructionIds: [1],
      }),
      expect.objectContaining({
        mode: 'next_step',
        target: 'parallel_restart',
        instructionIds: [2],
      }),
    ]);
    expect(store.read()).toMatchObject({
      pending: 0,
      deliveredNextStep: 2,
      instructions: [
        expect.objectContaining({ state: 'deliveredNextStep' }),
        expect.objectContaining({ state: 'deliveredNextStep' }),
      ],
    });
  });

  it.each([
    { concurrency: 2, workflowCallsOnly: false },
    { concurrency: 1, workflowCallsOnly: true },
    { concurrency: 2, workflowCallsOnly: true },
  ])('delivers to all parallel children and commits once ($concurrency, workflow calls only: $workflowCallsOnly)', async ({ concurrency, workflowCallsOnly }) => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    await store.issue('parallel workflow_call instruction', '2026-09-03T00:00:00.000Z');

    const childConfig: WorkflowConfig = {
      name: 'live-intervention-child',
      subworkflow: { callable: true },
      maxSteps: 10,
      initialStep: 'child-review',
      steps: [makeStep('child-review', {
        rules: [makeRule('approved', 'COMPLETE')],
      })],
    };
    const delegatedStep = {
      name: 'delegated',
      personaDisplayName: 'delegated',
      instruction: '',
      kind: 'workflow_call' as const,
      call: childConfig.name,
      rules: [makeRule('COMPLETE', 'COMPLETE')],
    };
    const config: WorkflowConfig = {
      name: 'live-intervention-parallel-workflow-call',
      maxSteps: 10,
      initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        concurrency,
        parallel: [
          workflowCallsOnly
            ? { ...delegatedStep, name: 'delegated-first', personaDisplayName: 'delegated-first' }
            : makeStep('agent-review', { rules: [makeRule('approved', 'COMPLETE')] }),
          delegatedStep,
        ],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      })],
    };

    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      return makeResponse({
        persona: typeof persona === 'string' ? persona : 'reviewer',
        content: 'approved',
        sessionId: `${typeof persona === 'string' ? persona : 'reviewer'}-session`,
      });
    });

    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store),
      workflowCallResolver: () => childConfig,
    });
    const workflowCallCompletions: unknown[] = [];
    engine.on('workflow_call:complete', (event) => workflowCallCompletions.push(event));
    const state = await engine.run();
    const rawEvents = readFileSync(store.getFilePath(), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const deliveredEvents = rawEvents.filter((event) => event.type === 'delivered');

    expect(state.status).toBe('completed');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    expect(workflowCallCompletions).toEqual(expect.arrayContaining([
      ...(workflowCallsOnly ? [expect.objectContaining({
        step: 'delegated-first',
        result: { status: 'completed' },
      })] : []),
      expect.objectContaining({
        step: 'delegated',
        result: { status: 'completed' },
      }),
    ]));
    expect(workflowCallCompletions).toHaveLength(workflowCallsOnly ? 2 : 1);
    expect(vi.mocked(runAgent).mock.calls.every(([, instruction]) => (
      instruction.includes('parallel workflow_call instruction')
    ))).toBe(true);
    expect(deliveredEvents).toHaveLength(1);
    expect(deliveredEvents[0]).toMatchObject({
      mode: 'next_step',
      target: 'parallel_step',
      instructionIds: [1],
    });
    expect(store.read()).toMatchObject({
      pending: 0,
      deliveredNextStep: 1,
      instructions: [expect.objectContaining({ state: 'deliveredNextStep' })],
    });
  });

  it('reruns the whole parallel step when a workflow_call receives an instruction while active', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const childTurn = createDeferred<AgentResponse>();
    let childStarted!: () => void;
    const childStartedPromise = new Promise<void>((resolve) => {
      childStarted = resolve;
    });
    let childInvocationCount = 0;
    let siblingInvocationCount = 0;
    const abortSignals: (AbortSignal | undefined)[] = [];

    const childConfig: WorkflowConfig = {
      name: 'live-intervention-deferred-child',
      subworkflow: { callable: true },
      maxSteps: 10,
      initialStep: 'child-review',
      steps: [makeStep('child-review', {
        rules: [makeRule('approved', 'COMPLETE')],
      })],
    };
    const delegatedStep = {
      name: 'delegated',
      personaDisplayName: 'delegated',
      instruction: '',
      kind: 'workflow_call' as const,
      call: childConfig.name,
      rules: [makeRule('COMPLETE', 'COMPLETE')],
    };
    const config: WorkflowConfig = {
      name: 'live-intervention-deferred-parallel-workflow-call',
      maxSteps: 10,
      initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        concurrency: 2,
        parallel: [
          makeStep('agent-review', { rules: [makeRule('approved', 'COMPLETE')] }),
          delegatedStep,
        ],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      })],
    };

    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      abortSignals.push(options.abortSignal);
      markProviderDispatch(persona, instruction, options);
      if (typeof persona === 'string' && persona.includes('child-review')) {
        childInvocationCount += 1;
        if (childInvocationCount === 1) {
          childStarted();
          return childTurn.promise;
        }
        return makeResponse({
          persona: 'child-review',
          content: 'child final result',
          sessionId: 'child-rerun-session',
        });
      }
      siblingInvocationCount += 1;
      return makeResponse({
        persona: 'agent-review',
        content: `sibling result ${siblingInvocationCount}`,
        sessionId: `sibling-session-${siblingInvocationCount}`,
      });
    });

    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store),
      workflowCallResolver: () => childConfig,
    });
    const runPromise = engine.run();
    await childStartedPromise;
    await store.issue('instruction during child workflow_call', '2026-09-03T00:00:00.000Z');
    childTurn.resolve(makeResponse({
      persona: 'child-review',
      content: 'child interrupted trial result',
      sessionId: 'child-trial-session',
    }));

    const state = await runPromise;
    const calls = vi.mocked(runAgent).mock.calls;
    const rawEvents = readFileSync(store.getFilePath(), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const deliveryEvents = rawEvents.filter((event) => event.type === 'delivered');
    const childCalls = calls.filter(([persona]) => (
      typeof persona === 'string' && persona.includes('child-review')
    ));
    const siblingCalls = calls.filter(([persona]) => (
      typeof persona === 'string' && persona.includes('agent-review')
    ));

    expect(state.status).toBe('completed');
    expect(childInvocationCount).toBe(2);
    expect(siblingInvocationCount).toBe(2);
    expect(childCalls).toHaveLength(2);
    expect(siblingCalls).toHaveLength(2);
    expect(childCalls[1]?.[1]).toContain('instruction during child workflow_call');
    expect(siblingCalls[1]?.[1]).toContain('instruction during child workflow_call');
    expect(abortSignals).toHaveLength(4);
    expect(abortSignals.every((signal) => signal === undefined || signal.aborted === false)).toBe(true);
    expect(state.stepOutputs.get('delegated')?.content).toBe('child final result');
    expect(state.stepOutputs.get('delegated')?.content).not.toBe('child interrupted trial result');
    expect(state.stepOutputs.get('agent-review')?.content).toBe('sibling result 2');
    expect(engine?.getResumePoint()?.stack).toEqual([
      expect.objectContaining({
        step: 'reviewers',
        kind: 'parallel',
        occurrence: 1,
      }),
    ]);
    expect(deliveryEvents).toHaveLength(1);
    expect(deliveryEvents[0]).toMatchObject({
      type: 'delivered',
      mode: 'next_step',
      target: 'parallel_restart',
      instructionIds: [1],
    });
    expect(store.read()).toMatchObject({
      pending: 0,
      deliveredNextStep: 1,
      instructions: [expect.objectContaining({ state: 'deliveredNextStep' })],
    });
  });

  it('keeps the parent parallel resume frame without a live intervention', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    let childInvocationCount = 0;
    let siblingInvocationCount = 0;

    const childConfig: WorkflowConfig = {
      name: 'live-intervention-no-issue-child',
      subworkflow: { callable: true },
      maxSteps: 10,
      initialStep: 'child-review',
      steps: [makeStep('child-review', {
        rules: [makeRule('approved', 'COMPLETE')],
      })],
    };
    const delegatedStep = {
      name: 'delegated',
      personaDisplayName: 'delegated',
      instruction: '',
      kind: 'workflow_call' as const,
      call: childConfig.name,
      rules: [makeRule('COMPLETE', 'COMPLETE')],
    };
    const config: WorkflowConfig = {
      name: 'live-intervention-no-issue-parallel-workflow-call',
      maxSteps: 10,
      initialStep: 'reviewers',
      steps: [makeStep('reviewers', {
        concurrency: 2,
        parallel: [
          makeStep('agent-review', { rules: [makeRule('approved', 'COMPLETE')] }),
          delegatedStep,
        ],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      })],
    };

    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      if (typeof persona === 'string' && persona.includes('child-review')) {
        childInvocationCount += 1;
        return makeResponse({
          persona: 'child-review',
          content: 'child result',
          sessionId: 'child-session',
        });
      }
      siblingInvocationCount += 1;
      return makeResponse({
        persona: 'agent-review',
        content: 'sibling result',
        sessionId: 'sibling-session',
      });
    });

    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store),
      workflowCallResolver: () => childConfig,
    });
    const state = await engine.run();
    const rawEvents = readFileSync(store.getFilePath(), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const deliveryEvents = rawEvents.filter((event) => event.type === 'delivered');

    expect(state.status).toBe('completed');
    expect(childInvocationCount).toBe(1);
    expect(siblingInvocationCount).toBe(1);
    expect(deliveryEvents).toHaveLength(0);
    expect(engine?.getResumePoint()?.stack).toEqual([
      expect.objectContaining({
        step: 'reviewers',
        kind: 'parallel',
        occurrence: 1,
      }),
    ]);
    expect(store.read()).toMatchObject({
      pending: 0,
      deliveredNextStep: 0,
      instructions: [],
    });
  });
});
