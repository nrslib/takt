import { writePhaseReportFixture } from './helpers/phase-report-fixture.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dirname, join, resolve } from 'node:path';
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
import { runWithPiSessionDispatch, wrapPiDispatchFetch } from '../infra/pi/session-dispatch.js';
import { WorkflowEngine, type WorkflowEngineOptions } from '../core/workflow/index.js';
import { runReportPhase, runStatusJudgmentPhase } from '../core/workflow/phase-runner.js';
import { runReportPhase as runActualReportPhase } from '../core/workflow/report-phase-runner.js';
import type { AgentResponse, WorkflowConfig } from '../core/models/index.js';
import type { LiveInterventionChannel } from '../core/workflow/live-intervention/types.js';
import { loadPersonaSessions, savePersonaSessions, updatePersonaSession } from '../infra/config/index.js';
import { LiveInterventionFileStore } from '../infra/workflow/live-intervention-store.js';
import { createPartTimeoutReason } from '../shared/types/agent-failure.js';
import { resolveProviderCallTimeoutMs } from '../shared/types/provider-deadline.js';
import { DebugLogger } from '../shared/utils/debug.js';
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

async function dispatchPiFixture(
  options: Parameters<typeof runAgent>[2],
  send: typeof fetch,
): Promise<void> {
  const validate = options.validateSessionForDispatch;
  await runWithPiSessionDispatch(validate === undefined ? undefined : {
    validate,
    markDispatched: () => options.onDispatch?.(options.permissionMode),
  }, options.sessionId, async () => {
    await wrapPiDispatchFetch(send)('https://fixture.invalid/messages', {
      method: 'POST', body: JSON.stringify({ sessionId: options.sessionId, permissionMode: options.permissionMode }),
    });
    if (validate === undefined) options.onDispatch?.(options.permissionMode);
  });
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

  it.each([
    { route: 'agent', refuse: true, replacement: undefined },
    { route: 'agent', refuse: false, replacement: undefined },
    { route: 'parallel-agent', refuse: true, replacement: undefined },
    { route: 'call', refuse: true, replacement: undefined },
    { route: 'parallel-call', refuse: true, replacement: undefined },
    { route: 'parallel-call', refuse: true, replacement: 'valid' },
  ])('checks the shared session after both children start ($route, refused: $refuse, $replacement)', async ({
    route, refuse, replacement,
  }) => {
    const key = JSON.stringify(['shared-review', 'mock', 'test']);
    const waitingStarted = createDeferred<void>();
    const firstRetried = createDeferred<void>();
    const review = (name: string) => makeStep(name, {
      session: 'continue', sessionKey: 'shared-review', rules: [makeRule('approved', 'COMPLETE')],
    });
    const nested: WorkflowConfig = {
      name: 'nested-review', subworkflow: { callable: true }, maxSteps: 10,
      initialStep: 'later-review', steps: [review('later-review')],
    };
    const call = (name: string, workflow: WorkflowConfig) => ({
      name, personaDisplayName: name, instruction: '', kind: 'workflow_call' as const,
      call: workflow.name, rules: [makeRule('COMPLETE', 'COMPLETE')],
    });
    const first: WorkflowConfig = {
      name: 'first-child', subworkflow: { callable: true }, maxSteps: 10,
      initialStep: 'first-review', steps: [review('first-review')],
    };
    const latestReview = review('later-review');
    const later = route === 'agent' ? latestReview : route === 'call' ? call('later-review', nested)
      : makeStep('later-review', {
        parallel: [route === 'parallel-agent' ? latestReview : call('nested', nested)],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      });
    const waiting: WorkflowConfig = {
      name: 'waiting-child', subworkflow: { callable: true }, maxSteps: 10, initialStep: 'waiting',
      steps: [
        makeStep('waiting', { rules: [makeRule('approved', replacement === undefined ? later.name : 'replace')] }),
        ...(replacement === undefined ? [] : [{ ...review('replace'), rules: [makeRule('approved', later.name)] }]),
        later,
      ],
    };
    const config: WorkflowConfig = {
      name: 'active-parallel-children', maxSteps: 15, initialStep: 'reviews',
      steps: [makeStep('reviews', {
        concurrency: 2, parallel: [call('first', first), call('waiting', waiting)],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      })],
    };
    const firstRequests: Array<string | undefined> = [];
    const laterRequests: Array<string | undefined> = [];
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      if (persona === '../personas/first-review.md') {
        firstRequests.push(options.sessionId);
        await waitingStarted.promise;
        if (refuse && firstRequests.length === 1) {
          return makeResponse({ status: 'error', content: '', sessionId: undefined, error: 'Resume refused',
            failureCategory: 'session_continuation_unsupported' });
        }
        firstRetried.resolve(undefined);
        return makeResponse({ content: 'approved', sessionId: undefined });
      }
      if (persona === '../personas/waiting.md') {
        waitingStarted.resolve(undefined);
        await firstRetried.promise;
      }
      if (persona === '../personas/replace.md') {
        return makeResponse({ content: 'approved', sessionId: replacement });
      }
      if (persona === '../personas/later-review.md') laterRequests.push(options.sessionId);
      return makeResponse({ content: 'approved', sessionId: undefined });
    });
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      projectCwd, provider: 'mock', model: 'test', initialSessions: { [key]: 'old' },
      workflowCallResolver: ({ step }) => [first, waiting, nested].find((workflow) => workflow.name === step.call)!,
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(firstRequests).toEqual(refuse ? ['old', undefined] : ['old']);
    expect(laterRequests).toEqual([refuse ? replacement : 'old']);
    expect(state.personaSessions.get(key)).toBe(refuse ? replacement : 'old');
  });

  it.each([
    { policy: 'single' as const, completion: false, refuse: true, late: false, candidate: 'old', expected: [undefined] },
    { policy: 'single' as const, completion: false, refuse: true, late: true, candidate: 'old', expected: [undefined] },
    { policy: 'single' as const, completion: false, refuse: false, late: true, candidate: 'old', expected: ['old'] },
    { policy: 'single' as const, completion: true, refuse: true, late: true, candidate: 'old', expected: [undefined] },
    { policy: 'single' as const, completion: true, refuse: true, late: true, candidate: 'valid', expected: ['valid'] },
    { policy: 'loop' as const, completion: false, refuse: true, late: true, candidate: 'old', expected: ['old', undefined] },
  ])('checks the active child session before Companion $policy repair ($completion, $refuse, $late, $candidate)', async ({
    policy, completion, refuse, late, candidate, expected,
  }) => {
    const reviewStarted = createDeferred<void>();
    const refusalHandled = createDeferred<void>();
    const sessionKey = JSON.stringify(['shared-companion', 'mock', 'test']);
    const review = { session: 'continue' as const, sessionKey: 'shared-companion',
      rules: [makeRule('approved', 'COMPLETE')] };
    const first: WorkflowConfig = {
      name: 'refusing-child', subworkflow: { callable: true }, maxSteps: 8, initialStep: 'refuse',
      steps: [makeStep('refuse', review)],
    };
    const waiting: WorkflowConfig = {
      name: 'companion-child', subworkflow: { callable: true }, maxSteps: 8, initialStep: 'review',
      companions: {
        reviewer: { name: 'reviewer', description: 'Review the change.', instruction: 'Review the change.',
          instructionRef: 'reviewer', intervalMs: 60_000 },
      },
      steps: [makeStep('review', {
        ...review, companion: { fixed: ['reviewer'], pool: [] },
        ...(completion ? { completionRetry: { minRetry: 0, maxRetry: 1, retryInstruction: 'Review the consumer.' } } : {}),
      })],
    };
    const config: WorkflowConfig = {
      name: 'companion-child-session-discard', maxSteps: 12, initialStep: 'reviews',
      steps: [makeStep('reviews', {
        concurrency: 2,
        parallel: [first, waiting].map((workflow) => ({
          name: workflow.name, personaDisplayName: workflow.name, instruction: '',
          kind: 'workflow_call' as const, call: workflow.name, rules: [makeRule('COMPLETE', 'COMPLETE')],
        })),
        rules: [makeRule('all("COMPLETE")', 'COMPLETE')],
      })],
    };
    const refusingRequests: Array<string | undefined> = [];
    const repairRequests: Array<string | undefined> = [];
    const preparedRepairs: Array<string | undefined> = [];
    const sendRepair = vi.fn<typeof fetch>(async (_input, init) => {
      repairRequests.push((JSON.parse(String(init?.body)) as { sessionId?: string }).sessionId);
      return new Response();
    });
    const repairInstruction = 'Repair the consumer path.';
    let companionReviews = 0;
    let judgeCalls = 0;
    let diffReads = 0;
    const pauseReview = policy === 'loop' || completion ? 2 : 1;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options, recovery) => {
      if (instruction.includes(repairInstruction) && options.internalAgentName === undefined
        && persona === '../personas/review.md') {
        preparedRepairs.push(options.sessionId);
        if (late && preparedRepairs.length === (policy === 'loop' ? 2 : 1)) {
          expect(options.sessionId).toBe(candidate);
          expect(options.validateSessionForDispatch).toBeTypeOf('function');
          reviewStarted.resolve(undefined);
          await refusalHandled.promise;
        }
        options.onPromptResolved?.({ systemPrompt: persona, userInstruction: instruction });
        await dispatchPiFixture(options, sendRepair);
      } else {
        markProviderDispatch(persona, instruction, options);
      }
      if (options.internalAgentName === 'reviewer') {
        companionReviews++;
        if (!late && companionReviews === pauseReview) {
          reviewStarted.resolve(undefined);
          await refusalHandled.promise;
        }
        const findings = companionReviews <= pauseReview && (!completion || companionReviews > 1)
          ? [{ severity: 'must_fix', file: 'src/changed.ts', line: 1, finding: repairInstruction }] : [];
        return makeResponse({ structuredOutput: { findings, notes: null } });
      }
      if (options.internalAgentName === 'review-completion-judge') {
        const complete = ++judgeCalls > 1;
        return makeResponse({ structuredOutput: {
          complete, reason: complete ? 'covered' : 'missing consumer',
          missing_paths: complete ? [] : [{ path: 'consumer.ts', reason: 'not inspected' }],
        } });
      }
      if (persona === '../personas/refuse.md') {
        refusingRequests.push(options.sessionId);
        await reviewStarted.promise;
        if (refuse && refusingRequests.length === 1) {
          return makeResponse({ status: 'error', content: '', sessionId: undefined, error: 'Resume refused',
            failureCategory: 'session_continuation_unsupported' });
        }
        refusalHandled.resolve(undefined);
        return makeResponse({ content: 'approved', sessionId: undefined });
      }
      if (instruction.includes(repairInstruction)) {
        if (options.sessionId === undefined) {
          expect(recovery?.failureReason).toContain('discarded');
        }
        return makeResponse({ content: 'repair applied', sessionId: options.sessionId });
      }
      return makeResponse({ content: 'reviewed', sessionId: candidate });
    });
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      projectCwd, provider: 'mock', model: 'test', initialSessions: { [sessionKey]: 'old' },
      workflowCallResolver: ({ step }) => step.call === first.name ? first : waiting,
      companionEnabled: true, companionFixPolicy: policy, companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader: {
        readBaselineSha: async () => 'baseline-sha',
        readDiff: async () => {
          const digest = `digest-${++diffReads}`;
          return { status: 'ok', snapshot: {
            digest, changedLines: 1, content: '+changed content', changedFiles: ['src/changed.ts'],
            fileFingerprints: { 'src/changed.ts': digest }, hunkFingerprints: { 'src/changed.ts:1-1': digest },
            omittedBytes: 0, truncated: false,
          } };
        },
      },
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(refusingRequests).toEqual(refuse ? ['old', undefined] : ['old']);
    expect(repairRequests).toEqual(expected);
    if (late && refuse && candidate === 'old') expect(preparedRepairs).toHaveLength(expected.length + 1);
    expect(state.stepOutputs.get('reviews')?.content).toContain('repair applied');
  });

  it.each([
    { refuse: true, late: false, child: false, reportSessionId: undefined, expected: undefined },
    { refuse: false, late: false, child: false, reportSessionId: undefined, expected: 'old' },
    { refuse: true, late: false, child: false, reportSessionId: 'valid', expected: 'valid' },
    { refuse: true, late: true, child: false, reportSessionId: undefined, expected: undefined },
    { refuse: false, late: true, child: false, reportSessionId: undefined, expected: 'old' },
    { refuse: true, late: true, child: false, reportSessionId: 'valid', expected: 'valid' },
    { refuse: true, late: true, child: true, reportSessionId: undefined, expected: undefined },
    { refuse: true, late: true, child: true, reportSessionId: undefined, expected: undefined, piDelivery: true },
  ])('checks each report request for a discarded session ($refuse, late: $late, child: $child, $reportSessionId)', async ({
    refuse, late, child, reportSessionId, expected, piDelivery,
  }) => {
    const provider = piDelivery ? 'pi' : 'mock';
    const key = JSON.stringify(['shared-review', provider, 'test']);
    const deliveryStore = piDelivery ? new LiveInterventionFileStore(projectCwd, REPORT_DIR) : undefined;
    const deliveredInstruction = 'Include the review scope in the report.';
    await deliveryStore?.issue(deliveredInstruction);
    const firstReportStarted = createDeferred<void>();
    const refusalHandled = createDeferred<void>();
    const scopeFile = '01-scope.md';
    const decisionsFile = '02-decisions.md';
    const review = { session: 'continue' as const, sessionKey: 'shared-review',
      rules: [makeRule('approved', 'COMPLETE')] };
    const reporter = makeStep('reporter', {
      ...review, outputContracts: [scopeFile, decisionsFile].map((name) => ({
        name, format: 'markdown' as const, useJudge: false,
      })),
    });
    const childConfig: WorkflowConfig = {
      name: 'reporting-child', subworkflow: { callable: true }, maxSteps: 5,
      initialStep: reporter.name, steps: [reporter],
    };
    const childCall = {
      name: 'reporting-child', instruction: '', personaDisplayName: 'Reporting child',
      kind: 'workflow_call' as const, call: childConfig.name, rules: [makeRule('COMPLETE', 'COMPLETE')],
    };
    const config: WorkflowConfig = {
      name: 'reports-during-discard', maxSteps: 5, initialStep: 'reviews',
      steps: [makeStep('reviews', {
        concurrency: 2, parallel: [child ? childCall : reporter, makeStep('refusing', review)],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      })],
    };
    const reportRequests: Array<string | undefined> = [];
    const sendReport = vi.fn<typeof fetch>(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { sessionId?: string; permissionMode: string };
      expect(request.permissionMode).toBe('readonly');
      reportRequests.push(request.sessionId);
      return new Response();
    });
    const sendWork = vi.fn<typeof fetch>(async () => new Response());
    const preparedReports: Array<string | undefined> = [];
    const refusingRequests: Array<string | undefined> = [];
    vi.mocked(runReportPhase).mockImplementation(runActualReportPhase);
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.executionPhase !== 2) {
        if (deliveryStore === undefined) markProviderDispatch(persona, instruction, options);
        else {
          options.onPromptResolved?.({ systemPrompt: persona ?? '', userInstruction: instruction });
          await dispatchPiFixture(options, sendWork);
        }
      }
      if (persona === '../personas/refusing.md') {
        refusingRequests.push(options.sessionId);
        await firstReportStarted.promise;
        if (refuse && refusingRequests.length === 1) {
          return makeResponse({ status: 'error', content: '', sessionId: undefined, error: 'Resume refused',
            failureCategory: 'session_continuation_unsupported' });
        }
        if (!refuse) refusalHandled.resolve(undefined);
        return makeResponse({ content: 'approved', sessionId: refuse ? 'replacement' : undefined });
      }
      if (options.executionPhase !== 2) {
        return makeResponse({ content: 'approved', sessionId: 'old' });
      }
      preparedReports.push(options.sessionId);
      if (late && preparedReports.length === 2) {
        firstReportStarted.resolve(undefined);
        await refusalHandled.promise;
      }
      options.onPromptResolved?.({ systemPrompt: persona ?? '', userInstruction: instruction });
      await dispatchPiFixture(options, sendReport);
      if (reportRequests.length === 1) {
        if (!late) {
          firstReportStarted.resolve(undefined);
          await refusalHandled.promise;
        }
        return makeResponse({ content: '# Scope', sessionId: reportSessionId });
      }
      return makeResponse({ content: '# Decisions', sessionId: undefined });
    });
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      projectCwd, provider, model: 'test', reportDirName: REPORT_DIR, initialSessions: { [key]: 'old' },
      ...(deliveryStore === undefined ? {} : { liveIntervention: deliveryStore }),
      ...(child ? { workflowCallResolver: () => childConfig } : {}),
      onSessionUpdate: (sessionKey, id) => {
        if (sessionKey === key && id === 'replacement') refusalHandled.resolve(undefined);
      },
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(refusingRequests).toEqual(refuse ? ['old', undefined] : ['old']);
    expect(reportRequests).toEqual(['old', expected]);
    if (late && refuse && reportSessionId === undefined) expect(preparedReports).toEqual(['old', 'old', undefined]);
    expect(state.personaSessions.get(key)).toBe(expected ?? 'replacement');
    const reportDir = join(projectCwd, '.takt', 'runs', REPORT_DIR, 'reports');
    const reportCalls = vi.mocked(runReportPhase).mock.calls.filter(([step]) => step.name === reporter.name);
    expect(reportCalls).toHaveLength(1);
    const publicationDir = reportCalls[0]![2].reportDir;
    if (child) expect(dirname(publicationDir)).toBe(join(reportDir, 'subworkflows'));
    else expect(publicationDir).toBe(reportDir);
    expect(readFileSync(join(publicationDir, scopeFile), 'utf8')).toContain('# Scope');
    expect(readFileSync(join(publicationDir, decisionsFile), 'utf8')).toContain('# Decisions');
    if (deliveryStore !== undefined) {
      expect(deliveryStore.read()).toMatchObject({ pending: 0, deliveredNextStep: 1, deliveredSameSession: 0 });
      const deliveries = readFileSync(deliveryStore.getFilePath(), 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((event) => event.type === 'delivered');
      expect(deliveries).toEqual([expect.objectContaining({ mode: 'next_step', instructionIds: [1] })]);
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
    { nextKind: 'agent', refuse: true },
    { nextKind: 'workflow_call', refuse: true },
    { nextKind: 'workflow_call', refuse: false },
  ])('resolves the waiting $nextKind session before dispatch (refused: $refuse)', async ({ nextKind, refuse }) => {
    const sessionKey = JSON.stringify(['shared-review', 'mock', 'test']);
    const review = (name: string) => makeStep(name, {
      session: 'continue', sessionKey: 'shared-review', rules: [makeRule('approved', 'COMPLETE')],
    });
    const child = (name: string, reviewer: string): WorkflowConfig => ({
      name, subworkflow: { callable: true }, maxSteps: 8, initialStep: reviewer, steps: [review(reviewer)],
    });
    const first = child('first-child', 'first-review');
    const waiting = child('waiting-child', 'waiting-review');
    const call = (name: string, workflow: WorkflowConfig) => ({
      name, personaDisplayName: name, instruction: '', kind: 'workflow_call' as const,
      call: workflow.name, rules: [makeRule('COMPLETE', 'COMPLETE')],
    });
    const config: WorkflowConfig = {
      name: 'queued-parallel-reviews', maxSteps: 12, initialStep: 'reviews',
      steps: [makeStep('reviews', {
        concurrency: 1,
        parallel: [call('first', first), nextKind === 'agent' ? review('waiting-review') : call('waiting', waiting)],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      })],
    };
    const firstRequests: Array<string | undefined> = [];
    const waitingRequests: Array<string | undefined> = [];
    const waitingUpdate = nextKind === 'workflow_call' && refuse ? 'waiting-session' : undefined;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      if (options.workflowMeta?.currentStep === 'first-review') {
        firstRequests.push(options.sessionId);
        if (refuse && firstRequests.length === 1) {
          return makeResponse({ status: 'error', content: '', error: 'Resume refused', sessionId: undefined,
            failureCategory: 'session_continuation_unsupported' });
        }
        return makeResponse({ content: 'approved', sessionId: refuse ? 'replacement' : undefined });
      }
      waitingRequests.push(options.sessionId);
      return makeResponse({ content: 'approved', sessionId: waitingUpdate });
    });
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      projectCwd, provider: 'mock', model: 'test',
      initialSessions: { [sessionKey]: 'old-session' },
      workflowCallResolver: ({ step }) => step.call === first.name ? first : waiting,
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(firstRequests).toEqual(refuse ? ['old-session', undefined] : ['old-session']);
    expect(waitingRequests).toEqual([refuse ? undefined : 'old-session']);
    expect(state.personaSessions.get(sessionKey)).toBe(waitingUpdate ?? (refuse ? 'replacement' : 'old-session'));
  });

  it.each([
    { failure: 'listener', priorSession: 'old-session', expected: undefined },
    { failure: 'rule', priorSession: 'old-session', expected: undefined },
    { failure: 'rule', priorSession: 'valid-parent', expected: 'valid-parent' },
  ])('filters the session on restart before merge after a child $failure error ($priorSession)', async ({
    failure, priorSession, expected,
  }) => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const sessionKey = JSON.stringify(['shared-restart', 'mock', 'test']);
    const refusalStarted = createDeferred<void>();
    const siblingSaved = createDeferred<void>();
    const childCompleted = createDeferred<void>();
    const entryRequests: Array<string | undefined> = [];
    const refusalRequests: Array<string | undefined> = [];
    const completionStatuses: string[] = [];
    const parentSaves: Array<string | undefined> = [];
    let siblingAttempts = 0;
    const child: WorkflowConfig = {
      name: 'restart-child', subworkflow: { callable: true, returns: ['accepted', 'unmatched'] },
      maxSteps: 12, initialStep: 'child-entry',
      steps: [
        makeStep('child-entry', {
          session: 'continue', sessionKey: 'shared-restart', rules: [makeRule('approved', 'child-parallel')],
        }),
        makeStep('child-parallel', {
          concurrency: 2,
          parallel: ['refusing-leaf', 'saving-leaf'].map((name) => makeStep(name, {
            session: 'continue', sessionKey: 'shared-restart',
            rules: [makeRule('approved', 'COMPLETE'), makeRule('rejected', 'ABORT')],
          })),
          rules: [makeRule('all("approved")', 'child-result')],
        }),
        makeStep('child-result', {
          rules: [
            { condition: makeRule('approved', 'COMPLETE').condition, returnValue: 'accepted' },
            { condition: makeRule('rejected', 'COMPLETE').condition, returnValue: 'unmatched' },
          ],
        }),
      ],
    };
    const config: WorkflowConfig = {
      name: 'restart-parent', maxSteps: 20, initialStep: 'parent-parallel',
      steps: [makeStep('parent-parallel', {
        concurrency: 2,
        parallel: [
          { name: 'delegate', personaDisplayName: 'delegate', instruction: '', kind: 'workflow_call',
            call: child.name, rules: [makeRule('accepted', 'COMPLETE')] },
          makeStep('restart-trigger', { rules: [makeRule('approved', 'COMPLETE')] }),
        ],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      })],
    };
    vi.mocked(runStatusJudgmentPhase).mockImplementation(async (step) => {
      if (step.name === 'saving-leaf') siblingSaved.resolve(undefined);
      return { label: 'approved', method: 'auto_select' };
    });
    vi.mocked(mockRuleEvaluation).mockImplementation((step) => ({
      index: step.name === 'child-result' && failure === 'rule' && entryRequests.length === 1 ? 1 : 0,
      method: 'phase3_tag',
    }));
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      switch (options.workflowMeta?.currentStep) {
        case 'child-entry':
          entryRequests.push(options.sessionId);
          return makeResponse({ sessionId: entryRequests.length === 1 ? 'old-session' : undefined });
        case 'refusing-leaf':
          refusalRequests.push(options.sessionId);
          if (refusalRequests.length === 1) {
            refusalStarted.resolve(undefined);
            await siblingSaved.promise;
            return makeResponse({ status: 'error', content: '', error: 'Resume refused', sessionId: undefined,
              failureCategory: 'session_continuation_unsupported' });
          }
          return makeResponse({ sessionId: undefined });
        case 'saving-leaf':
          if (entryRequests.length === 1) {
            await refusalStarted.promise;
            return makeResponse({ sessionId: 'sibling-session' });
          }
          return makeResponse({ sessionId: undefined });
        case 'restart-trigger':
          if (++siblingAttempts === 1) {
            await childCompleted.promise;
            await store.issue('Restart before merging child results');
          }
          return makeResponse({ sessionId: undefined });
        default:
          return makeResponse({ sessionId: undefined });
      }
    });
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store), model: 'test',
      initialSessions: { [sessionKey]: priorSession },
      onSessionUpdate: (key, id) => { if (key === sessionKey) parentSaves.push(id); },
      workflowCallResolver: () => child,
    });
    const terminalError = new Error('completion listener failed');
    engine.on('workflow_call:complete', (event) => {
      if (event.step !== 'delegate') return;
      completionStatuses.push(event.result.status);
      if (completionStatuses.length === 1) {
        childCompleted.resolve(undefined);
        if (failure === 'listener') throw terminalError;
      }
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(completionStatuses).toEqual([failure === 'rule' ? 'failed' : 'completed', 'completed']);
    expect(refusalRequests.slice(0, 2)).toEqual(['old-session', undefined]);
    expect(entryRequests).toEqual([priorSession, expected]);
    expect(parentSaves).toEqual(priorSession === 'old-session' ? [undefined] : []);
    expect(state.personaSessions.get(sessionKey)).toBe(expected);
    expect(store.read().deliveredNextStep).toBe(1);
  }, 20_000);

  it('does not restore a session refused inside a child after its sibling saved a replacement', async () => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const sessionKey = JSON.stringify(['shared-child-review', 'mock', 'test']);
    const refusalStarted = createDeferred<void>();
    const siblingSaved = createDeferred<void>();
    const restartedLeafStarted = createDeferred<void>();
    const refusedRequests: Array<string | undefined> = [];
    const siblingRequests: Array<string | undefined> = [];
    const childContinuationRequests: Array<string | undefined> = [];
    const mergedSessions: Array<string | undefined> = [];
    let sessionBeforeRestart: string | undefined;
    const childConfig: WorkflowConfig = {
      name: 'shared-session-child', subworkflow: { callable: true }, maxSteps: 8, initialStep: 'child-parallel',
      steps: [makeStep('child-parallel', {
        concurrency: 2,
        parallel: ['refusing-leaf', 'sibling-leaf'].map((name) => makeStep(name, {
          session: 'continue', sessionKey: 'shared-child-review',
          rules: [makeRule('approved', 'COMPLETE'), makeRule('rejected', 'ABORT')],
        })),
        rules: [makeRule('all("approved")', 'child-after')],
      }), makeStep('child-after', {
        session: 'continue', sessionKey: 'shared-child-review', rules: [makeRule('approved', 'COMPLETE')],
      })],
    };
    const config: WorkflowConfig = {
      name: 'shared-session-parent', maxSteps: 12, initialStep: 'parent-parallel',
      steps: [makeStep('parent-parallel', {
        parallel: [{ name: 'delegate', personaDisplayName: 'delegate', instruction: '',
          kind: 'workflow_call', call: childConfig.name, rules: [makeRule('COMPLETE', 'COMPLETE')] }],
        rules: [makeRule('approved', 'COMPLETE'), makeRule('rejected', 'ABORT')],
      })],
    };
    let parentJudgments = 0;
    vi.mocked(runStatusJudgmentPhase).mockImplementation(async (step) => {
      if (step.name === 'sibling-leaf') siblingSaved.resolve(undefined);
      if (step.name === 'parent-parallel' && ++parentJudgments === 1) {
        sessionBeforeRestart = mergedSessions.at(-1);
        await store.issue('Restart the parent after merging the child sessions');
      }
      return { label: 'approved', method: 'auto_select' };
    });
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      switch (options.workflowMeta?.currentStep) {
        case 'refusing-leaf':
          refusedRequests.push(options.sessionId);
          if (refusedRequests.length === 1) {
            refusalStarted.resolve(undefined);
            await siblingSaved.promise;
            return makeResponse({ status: 'error', content: '', error: 'Child resume refused', sessionId: undefined,
              failureCategory: 'session_continuation_unsupported' });
          }
          if (refusedRequests.length === 3) restartedLeafStarted.resolve(undefined);
          return makeResponse({ content: 'Refusing leaf approved', sessionId: undefined });
        case 'sibling-leaf':
          siblingRequests.push(options.sessionId);
          await (siblingRequests.length === 1 ? refusalStarted.promise : restartedLeafStarted.promise);
          return makeResponse({ content: 'Sibling approved', sessionId: 'sibling-session' });
        case 'child-after':
          childContinuationRequests.push(options.sessionId);
          return makeResponse({ content: 'Child approved', sessionId: undefined });
        default:
          throw new Error(`Unexpected mock step: ${options.workflowMeta?.currentStep}`);
      }
    });
    engine = new WorkflowEngine(config, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store), model: 'test',
      initialSessions: { [sessionKey]: 'old-session' },
      onSessionUpdate: (key, id) => { if (key === sessionKey) mergedSessions.push(id); },
      workflowCallResolver: () => childConfig,
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(parentJudgments).toBe(2);
    expect(siblingRequests[0]).toBe('old-session');
    expect(childContinuationRequests).toEqual(['sibling-session', 'sibling-session']);
    expect(sessionBeforeRestart).toBe('sibling-session');
    expect(refusedRequests).toEqual(['old-session', undefined, undefined]);
    expect(siblingRequests).toEqual(['old-session', undefined]);
    expect(state.personaSessions.get(sessionKey)).toBe('sibling-session');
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

  it.each([
    { entry: 'initial', trigger: 'refusal', outcome: 'error', pending: true },
    { entry: 'initial', trigger: 'refusal', outcome: 'exception', pending: true },
    { entry: 'completion', trigger: 'refusal', outcome: 'error', pending: true },
    ...(['initial', 'completion'] as const).flatMap((entry) => [
      { entry, trigger: 'provider error', outcome: 'error', pending: true },
      { entry, trigger: 'empty', outcome: 'empty', pending: true },
    ] as const),
    { entry: 'completion', trigger: 'empty', outcome: 'empty', pending: false },
    { entry: 'initial', trigger: 'fresh continuation', outcome: 'refusal', pending: true },
    ...(['initial', 'completion'] as const).flatMap((entry) => [
      { entry, trigger: 'fresh continuation', outcome: 'error', pending: true },
      { entry, trigger: 'fresh continuation', outcome: 'done', pending: true },
    ] as const),
  ])('settles a failed $entry fresh send ($trigger → $outcome, intervention: $pending)', async ({
    entry, trigger, outcome, pending,
  }) => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const siblingCompleted = createDeferred<void>();
    const continuedFreshSession = trigger === 'fresh continuation' ? 'fresh-review' : undefined;
    const oldSession = trigger === 'empty' ? undefined : 'saved-review';
    const refusal = 'Resume refused';
    const freshFailure = 'Fresh review failed';
    const intervention = 'Also review the validation boundary';
    const sessions: Array<string | undefined> = [];
    const rules = [makeRule('approved', 'COMPLETE')];
    const review = makeStep('review', {
      session: 'continue', sessionKey: 'review', rules,
      ...(entry === 'completion' ? {
        completionRetry: { minRetry: 1, maxRetry: continuedFreshSession === undefined ? 1 : 2, retryInstruction: 'Recheck the boundary' },
      } : {}),
    });
    const reviewers = makeStep('reviewers', {
      concurrency: 2,
      parallel: [review, makeStep('sibling', { rules })],
      rules: [makeRule('all("approved")', 'COMPLETE')],
    });
    const failedCall = entry === 'initial' ? 1 : 2;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      if (options.internalAgentName === 'review-completion-judge') {
        return makeResponse({ structuredOutput: { complete: true, reason: 'covered', missing_paths: [] } });
      }
      if (persona === '../personas/sibling.md') {
        return makeResponse({ content: 'Sibling approved', sessionId: 'sibling-session' });
      }
      sessions.push(options.sessionId);
      if (sessions.length === failedCall) {
        if (trigger === 'empty') return makeResponse({ content: '', sessionId: undefined });
        return makeResponse({
          status: 'error', content: '', sessionId: undefined,
          ...(trigger === 'refusal'
            ? { error: refusal, failureCategory: 'session_continuation_unsupported' }
            : { error: 'Initial provider error', failureCategory: 'provider_error' }),
        });
      }
      if (continuedFreshSession !== undefined && sessions.length === failedCall + 1) {
        return makeResponse({ content: '', sessionId: continuedFreshSession });
      }
      if (sessions.length === failedCall + (continuedFreshSession === undefined ? 1 : 2)) {
        await siblingCompleted.promise;
        if (pending) await store.issue(intervention);
        if (outcome === 'done') return makeResponse({ content: 'Recovered review', sessionId: continuedFreshSession });
        if (outcome === 'exception') throw new Error(freshFailure);
        if (outcome === 'refusal') return makeResponse({ status: 'error', content: '', sessionId: undefined,
          error: refusal, failureCategory: 'session_continuation_unsupported' });
        return outcome === 'empty'
          ? makeResponse({ content: '', sessionId: undefined })
          : makeResponse({ status: 'error', content: '', sessionId: undefined, error: freshFailure });
      }
      return makeResponse({ content: 'Review approved', sessionId: oldSession });
    });
    engine = new WorkflowEngine({
      name: 'parallel-resume-recovery', maxSteps: 5, initialStep: reviewers.name, steps: [reviewers],
    }, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store), model: 'test',
      ...(entry === 'initial' && oldSession !== undefined
        ? { initialSessions: { [JSON.stringify(['review', 'mock', 'test'])]: oldSession } }
        : {}),
    });
    engine.on('parallel:step_complete', (step, response) => {
      if (step.name === 'sibling' && response.status === 'done') siblingCompleted.resolve(undefined);
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);

    const state = await engine.run();

    const recoverySessions = entry === 'initial' ? [oldSession, undefined] : [undefined, oldSession, undefined];
    if (continuedFreshSession !== undefined) recoverySessions.push(continuedFreshSession);
    if (outcome === 'done') {
      expect(state.status).toBe('completed');
      expect(sessions.slice(0, recoverySessions.length)).toEqual(recoverySessions);
      expect(store.read()).toMatchObject({ deliveredNextStep: 1, unconsumedWarned: 0 });
      expect(abort).not.toHaveBeenCalled();
      return;
    }
    expect.soft(sessions).toEqual(recoverySessions);
    const siblingCalls = vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === '../personas/sibling.md');
    expect.soft(siblingCalls).toHaveLength(1);
    expect.soft(state.stepOutputs.get('sibling')).toMatchObject({ status: 'done', content: 'Sibling approved' });
    if (!pending && entry === 'completion') {
      expect(state.status).toBe('completed');
      expect(state.stepOutputs.get(review.name)).toMatchObject({ status: 'done', content: 'Review approved' });
      expect(abort).not.toHaveBeenCalled();
      return;
    }
    expect.soft(state.status).toBe('aborted');
    if (pending) {
      expect.soft(store.read()).toMatchObject({
        pending: 0, deliveredNextStep: 0, deliveredSameSession: 0, terminalStatus: 'failed',
        unconsumedWarned: 1,
        instructions: [expect.objectContaining({ content: intervention, state: 'unconsumedWarned' })],
      });
    }
    const failure = state.stepOutputs.get(review.name);
    expect(failure).toMatchObject({ status: 'error', error: expect.any(String) });
    if (outcome === 'refusal') expect(failure?.error).toBe(refusal);
    else expect(failure?.error).not.toBe(refusal);
    if (outcome === 'error') expect(failure?.error).toBe(freshFailure);
    if (outcome === 'empty') expect(failure?.error).toBe('Phase 1 returned empty output');
    expect(state.stepOutputs.get(reviewers.name)).toMatchObject({ status: 'error', error: failure?.error });
    expect(abort).toHaveBeenCalledExactlyOnceWith(
      state, failure?.error, 'step_error', expect.objectContaining({ step: review.name, error: failure?.error }),
    );
  });

  it.each([
    { outcome: 'response', pending: true, resume: true },
    { outcome: 'exception', pending: true, resume: true },
    { outcome: 'before dispatch', pending: true, resume: true },
    { outcome: 'response', pending: false, resume: true },
    { outcome: 'exception', pending: false, resume: true },
    { outcome: 'response', pending: false, resume: false },
  ] as const)('routes an inactivity timeout ($outcome, intervention: $pending, resume: $resume)', async ({
    outcome, pending, resume,
  }) => {
    const { RuleEvaluator } = await vi.importActual<typeof import('../core/workflow/evaluation/index.js')>(
      '../core/workflow/evaluation/index.js',
    );
    mockRuleEvaluation.mockImplementation((step, selection, context) => new RuleEvaluator(step, context).evaluate(selection));
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const siblingCompleted = createDeferred<void>();
    const freshStarted = createDeferred<AbortSignal>();
    const workflowAbort = new AbortController();
    const oldSession = 'saved-review';
    const sessions: Array<string | undefined> = [];
    const timeoutMs = resolveProviderCallTimeoutMs(undefined);
    const timeoutReason = createPartTimeoutReason(timeoutMs);
    const rules = [makeRule('approved', 'COMPLETE')];
    const reviewers = makeStep('reviewers', {
      concurrency: 2,
      parallel: [
        makeStep('review', { session: 'continue', sessionKey: 'review', rules }),
        makeStep('sibling', { rules }),
      ],
      rules: [
        ...(!pending ? [makeRule('any("error")', 'reviewers')] : []),
        makeRule('all("approved")', 'COMPLETE'),
      ],
    });
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (persona === '../personas/sibling.md') {
        markProviderDispatch(persona, instruction, options);
        return makeResponse({ content: 'Sibling approved' });
      }
      sessions.push(options.sessionId);
      if (outcome !== 'before dispatch' || sessions.length !== 2) {
        markProviderDispatch(persona, instruction, options);
      }
      if (resume && options.sessionId === oldSession) {
        return makeResponse({ status: 'error', content: '', error: 'Resume refused',
          failureCategory: 'session_continuation_unsupported' });
      }
      if (sessions.length > (resume ? 2 : 1)) return makeResponse({ content: 'Review approved' });
      const signal = options.abortSignal;
      if (signal === undefined) throw new Error('Expected the sub-step inactivity signal');
      const stopped = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      freshStarted.resolve(signal);
      await stopped;
      if (outcome !== 'response') signal.throwIfAborted();
      return makeResponse({ status: 'error', content: '', error: timeoutReason, failureCategory: 'part_timeout' });
    });
    engine = new WorkflowEngine({
      name: 'parallel-resume-timeout', maxSteps: 5, initialStep: reviewers.name, steps: [reviewers],
    }, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store), model: 'test', abortSignal: workflowAbort.signal,
      ...(resume ? { initialSessions: { [JSON.stringify(['review', 'mock', 'test'])]: oldSession } } : {}),
    });
    engine.on('parallel:step_complete', (step, response) => {
      if (step.name === 'sibling' && response.status === 'done') siblingCompleted.resolve(undefined);
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);

    const writeLog = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
    vi.useFakeTimers();
    try {
      const run = engine.run();
      const [signal] = await Promise.all([freshStarted.promise, siblingCompleted.promise]);
      if (pending) await store.issue('Check the boundary before continuing');
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(timeoutMs);
      const state = await run;

      expect(signal.reason).toEqual(new Error(timeoutReason));
      expect(workflowAbort.signal.aborted).toBe(false);
      const siblingCalls = vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === '../personas/sibling.md');
      if (!resume) {
        expect(state.status).toBe('completed');
        expect(sessions).toHaveLength(2);
        expect(siblingCalls).toHaveLength(2);
        expect(abort).not.toHaveBeenCalled();
        return;
      }
      if (outcome === 'before dispatch') {
        expect(state.status).toBe('completed');
        expect(sessions).toEqual([oldSession, undefined, undefined]);
        expect(siblingCalls).toHaveLength(2);
        expect(store.read()).toMatchObject({ deliveredNextStep: 1, unconsumedWarned: 0 });
        expect(abort).not.toHaveBeenCalled();
        return;
      }
      expect.soft(state.status).toBe('aborted');
      expect.soft(sessions).toEqual([oldSession, undefined]);
      expect.soft(siblingCalls).toHaveLength(1);
      expect.soft(state.stepOutputs.get('sibling')).toMatchObject({ status: 'done', content: 'Sibling approved' });
      expect.soft(store.read()).toMatchObject({
        deliveredNextStep: 0, deliveredSameSession: 0, unconsumedWarned: pending ? 1 : 0,
      });
      expect(writeLog).toHaveBeenCalledWith('WARN', 'phase1-recovery',
        'Phase 1 resume recovery failed to transfer the previous attempt', expect.objectContaining({ attempt: 2 }));
      expect(abort).toHaveBeenCalledExactlyOnceWith(
        state, timeoutReason, 'step_error', expect.objectContaining({ step: 'review', error: timeoutReason, failureCategory: 'part_timeout' }),
      );
    } finally {
      vi.useRealTimers();
      writeLog.mockRestore();
    }
  });

  it.each([
    'none', 'sibling', 'gate', 'parent judgment', 'child', 'child with return', 'child with auto-selected label', 'child with new review',
    'fallback', 'child fallback',
  ] as const)(
    'handles a failed fresh retry after selecting the earlier successful response (%s)', async (interventionAt) => {
      const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
      const selectedSuccess = createDeferred<void>();
      const waitingStarted = createDeferred<void>();
      const releaseWaiting = createDeferred<void>();
      const gateStarted = join(projectCwd, 'gate-started');
      const gateRelease = join(projectCwd, 'gate-release');
      const instruction = 'Check the boundary after the response was selected';
      const error = 'Fresh review failed';
      const hasNewChildReview = interventionAt === 'child with new review';
      const usesChild = interventionAt.startsWith('child');
      const fallback = interventionAt.endsWith('fallback');
      const childReturnsVerdict = interventionAt === 'child with return';
      const childPostprocessRules = childReturnsVerdict
        ? [{ condition: makeRule('when(true)', 'COMPLETE').condition, returnValue: 'approved' }]
        : [makeRule(interventionAt === 'child with auto-selected label' ? 'approved' : 'when(true)', 'COMPLETE')];
      if (usesChild) {
        const { RuleEvaluator } = await vi.importActual<typeof import('../core/workflow/evaluation/index.js')>(
          '../core/workflow/evaluation/index.js',
        );
        mockRuleEvaluation.mockImplementation((step, selection, context) => step.name === 'child-postprocess'
          ? new RuleEvaluator(step, context).evaluate(selection)
          : { index: 0, method: 'phase3_tag' });
      }
      const reviewSessions: Array<string | undefined> = [];
      const rules = [makeRule('approved', 'COMPLETE')];
      const review = makeStep('review', {
        session: 'continue',
        rules,
        completionRetry: { minRetry: 1, maxRetry: 1, retryInstruction: 'Recheck the boundary' },
        ...(interventionAt === 'gate' ? {
          qualityGates: [{
            type: 'command', name: 'selection-gate', runAt: 'before_report',
            command: 'node selection-gate.mjs', guidance: 'Wait for the test to release this gate.',
          }],
        } : {}),
      });
      if (interventionAt === 'gate') {
        writeFileSync(join(projectCwd, 'selection-gate.mjs'), [
          "import { existsSync, writeFileSync } from 'node:fs';",
          "writeFileSync('gate-started', 'ready');",
          "const timer = setInterval(() => { if (existsSync('gate-release')) clearInterval(timer); }, 10);",
        ].join('\n'));
      }
      const child: WorkflowConfig = {
        name: 'completed-child-review', initialStep: 'child-parallel', maxSteps: 10,
        subworkflow: { callable: true },
        steps: [
          makeStep('child-parallel', {
            parallel: [review], rules: [makeRule('all("approved")', hasNewChildReview ? 'new-review' : 'child-postprocess')],
          }),
          ...(hasNewChildReview ? [makeStep('new-review', { rules: [makeRule('approved', 'child-postprocess')] })] : []),
          makeStep('child-postprocess', { kind: 'system', rules: childPostprocessRules }),
        ],
      };
      const childCall = {
        kind: 'workflow_call' as const, name: 'delegate', personaDisplayName: 'delegate', instruction: '',
        call: child.name, rules: [makeRule(childReturnsVerdict ? 'approved' : 'COMPLETE', 'COMPLETE')],
      };
      const reviewers = makeStep('reviewers', {
        concurrency: 3,
        parallel: [usesChild ? childCall : review,
          makeStep('sibling', { rules, ...(fallback ? { provider: 'claude', model: 'sonnet' } : {}) }),
          makeStep('waiting', { rules })],
        rules: interventionAt === 'parent judgment' || fallback
          ? [makeRule('approved', 'COMPLETE'), makeRule('rejected', 'ABORT')]
          : [makeRule('all("approved")', 'COMPLETE')],
      });
      let interventionIssued = false;
      let siblingCalls = 0;
      vi.mocked(runStatusJudgmentPhase).mockImplementation(async (step) => {
        if ((interventionAt === 'parent judgment' || fallback) && step.name === 'reviewers' && !interventionIssued) {
          interventionIssued = true;
          await store.issue(instruction);
        }
        return { label: 'approved', method: 'auto_select' };
      });
      vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
        markProviderDispatch(persona, prompt, options);
        if (options.internalAgentName === 'review-completion-judge') {
          return makeResponse({ structuredOutput: { complete: true, reason: 'covered', missing_paths: [] } });
        }
        if (persona === '../personas/waiting.md') {
          waitingStarted.resolve(undefined);
          await releaseWaiting.promise;
          return makeResponse({ content: 'Waiting sibling approved' });
        }
        if (persona === '../personas/sibling.md') {
          if (fallback && ++siblingCalls === 1) return makeResponse({ status: 'rate_limited', content: '',
            error: 'Rate limited', errorKind: 'rate_limit' });
          return makeResponse({ content: 'Sibling approved' });
        }
        if (persona === '../personas/new-review.md') return makeResponse({ content: 'The independent review approved' });
        reviewSessions.push(options.sessionId);
        if (reviewSessions.length === 2) {
          return makeResponse({ status: 'error', content: '', error: 'Initial provider error', failureCategory: 'provider_error' });
        }
        if (reviewSessions.length === 3) return makeResponse({ status: 'error', content: '', error });
        return makeResponse({ content: 'Earlier review approved', sessionId: 'review-session' });
      });
      engine = new WorkflowEngine({
        name: 'late-intervention-review', maxSteps: 10, initialStep: reviewers.name, steps: [reviewers],
      }, projectCwd, 'test task', {
        ...createEngineOptions(projectCwd, store), model: 'test',
        workflowCallResolver: () => child,
        ...(fallback ? { rateLimitFallback: { switchChain: [{ provider: 'codex', model: 'gpt-5' }] } } : {}),
      });
      const callsCompleted = vi.fn();
      engine.on('workflow_call:complete', callsCompleted);
      engine.on('parallel:step_complete', (step, response) => {
        if (step.name === (usesChild ? 'delegate' : 'review') && response.status === 'done') {
          selectedSuccess.resolve(undefined);
        }
      });
      const abort = vi.fn();
      engine.on('workflow:abort', abort);
      const execution = engine.run();
      try {
        await waitingStarted.promise;
        if (interventionAt === 'gate') {
          await vi.waitFor(() => expect(existsSync(gateStarted)).toBe(true));
          await store.issue(instruction);
          writeFileSync(gateRelease, 'ready');
        } else if (interventionAt === 'sibling' || (usesChild && !fallback)) {
          await selectedSuccess.promise;
          await store.issue(instruction);
        }
        releaseWaiting.resolve(undefined);
        const state = await execution;
        if (hasNewChildReview) {
          expect(reviewSessions.slice(0, 3)).toEqual([undefined, 'review-session', undefined]);
          expect(state.status).toBe('completed');
          expect(store.read()).toMatchObject({ deliveredNextStep: 1, unconsumedWarned: 0 });
          expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === '../personas/new-review.md')).toHaveLength(2);
          expect(callsCompleted).toHaveBeenCalledTimes(2);
          expect(abort).not.toHaveBeenCalled();
          return;
        }
        expect.soft(reviewSessions).toEqual([undefined, 'review-session', undefined]);
        for (const sibling of ['sibling', 'waiting']) {
          expect.soft(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === `../personas/${sibling}.md`))
            .toHaveLength(fallback && sibling === 'sibling' ? 2 : 1);
          expect.soft(state.stepOutputs.get(sibling)?.status).toBe('done');
        }
        if (interventionAt === 'none') {
          expect(state.status).toBe('completed');
          expect(state.stepOutputs.get('review')?.content).toBe('Earlier review approved');
          expect(abort).not.toHaveBeenCalled();
          return;
        }
        if (usesChild) {
          expect(callsCompleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            result: expect.objectContaining({
              status: 'completed', ...(childReturnsVerdict ? { returnValue: 'approved' } : {}),
            }),
          }));
          expect(vi.mocked(runStatusJudgmentPhase)).not.toHaveBeenCalledWith(
            expect.objectContaining({ name: 'child-postprocess' }), expect.anything(),
          );
        }
        expect.soft(state.status).toBe('aborted');
        expect.soft(store.read()).toMatchObject({ deliveredNextStep: 0, deliveredSameSession: 0, unconsumedWarned: 1 });
        expect(abort).toHaveBeenCalledExactlyOnceWith(
          state, error, 'step_error', expect.objectContaining({ step: 'review', error }),
        );
      } finally {
        releaseWaiting.resolve(undefined);
        if (interventionAt === 'gate') writeFileSync(gateRelease, 'cleanup');
        await execution.catch(() => undefined);
      }
    },
  );

  it.each([
    { intermediary: false, handlesAbort: false, freshFailure: true },
    { intermediary: true, handlesAbort: false, freshFailure: true },
    { intermediary: false, handlesAbort: true, freshFailure: true },
    { intermediary: false, handlesAbort: false, freshFailure: false },
  ])('preserves a child fresh-send abort with an outer instruction (intermediary: $intermediary, ABORT rule: $handlesAbort, fresh failure: $freshFailure)', async ({
    intermediary, handlesAbort, freshFailure,
  }) => {
    const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
    const siblingCompleted = createDeferred<void>();
    const oldSession = 'saved-child-review';
    const childFailure = 'Fresh child review failed';
    const sessions: Array<string | undefined> = [];
    const rules = [makeRule('approved', 'COMPLETE')];
    const delegate = (name: string, call: string, handleAbort = false) => ({
      name, personaDisplayName: name, instruction: '', kind: 'workflow_call' as const, call,
      rules: [makeRule('COMPLETE', 'COMPLETE'), ...(handleAbort ? [makeRule('ABORT', 'COMPLETE')] : [])],
    });
    const child: WorkflowConfig = {
      name: 'failed-child', subworkflow: { callable: true }, maxSteps: 10, initialStep: 'child-parallel',
      steps: [makeStep('child-parallel', {
        parallel: [makeStep('child-review', { session: 'continue', sessionKey: 'child-review', rules })],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      })],
    };
    const middle: WorkflowConfig = {
      name: 'middle', subworkflow: { callable: true }, maxSteps: 10, initialStep: 'child-delegate',
      steps: [delegate('child-delegate', child.name)],
    };
    const outer = makeStep('reviewers', {
      concurrency: 2,
      parallel: [delegate('delegated', intermediary ? middle.name : child.name, handlesAbort), makeStep('sibling', { rules })],
      rules: [makeRule('all("approved")', 'COMPLETE')],
    });
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      markProviderDispatch(persona, instruction, options);
      if (persona === '../personas/sibling.md') return makeResponse({ content: 'Sibling approved' });
      sessions.push(options.sessionId);
      if (freshFailure && sessions.length === 1) return makeResponse({ status: 'error', content: '', error: 'Resume refused',
        failureCategory: 'session_continuation_unsupported' });
      if (sessions.length === (freshFailure ? 2 : 1)) {
        await siblingCompleted.promise;
        await store.issue('Check the outer boundary');
        return makeResponse({
          status: 'error', content: '', error: childFailure,
          ...(freshFailure ? {} : { failureCategory: 'session_verification_failed' }),
        });
      }
      return makeResponse({ content: 'Child approved' });
    });
    engine = new WorkflowEngine({
      name: 'outer-parallel-child-recovery', maxSteps: 10, initialStep: outer.name, steps: [outer],
    }, projectCwd, 'test task', {
      ...createEngineOptions(projectCwd, store), model: 'test',
      initialSessions: { [JSON.stringify(['child-review', 'mock', 'test'])]: oldSession },
      workflowCallResolver: ({ step }) => step.call === child.name ? child : middle,
    });
    engine.on('parallel:step_complete', (step, response) => {
      if (step.name === 'sibling' && response.status === 'done') siblingCompleted.resolve(undefined);
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    const state = await engine.run();
    const siblingCalls = vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === '../personas/sibling.md');
    if (freshFailure) expect.soft(sessions.slice(0, 2)).toEqual([oldSession, undefined]);
    expect.soft(state.stepOutputs.get('sibling')).toMatchObject({ status: 'done', content: 'Sibling approved' });
    if (handlesAbort || !freshFailure) {
      expect(state.status).toBe('completed');
      expect(siblingCalls).toHaveLength(2);
      expect(store.read()).toMatchObject({ deliveredNextStep: 1, unconsumedWarned: 0 });
      return;
    }
    expect.soft(sessions).toHaveLength(2);
    expect.soft(siblingCalls).toHaveLength(1);
    expect.soft(state.status).toBe('aborted');
    expect.soft(store.read()).toMatchObject({ deliveredNextStep: 0, deliveredSameSession: 0, unconsumedWarned: 1 });
    expect(abort).toHaveBeenCalledExactlyOnceWith(
      state, childFailure, 'step_error', expect.objectContaining({ step: 'child-review', error: childFailure }),
    );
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

  it.each(['before-start', 'after-start'] as const)(
    'routes a scoped instruction when a parallel child discards the shared session (%s)',
    async (issuedAt) => {
      const store = new LiveInterventionFileStore(projectCwd, REPORT_DIR);
      const liveInstruction = 'Check the shared session result.';
      const session = { session: 'continue' as const, sessionKey: 'shared-review' };
      const key = JSON.stringify([session.sessionKey, 'mock', 'test']);
      const firstStarted = createDeferred<void>();
      const secondStarted = createDeferred<void>();
      const releaseRefusal = createDeferred<void>();
      const firstRetried = createDeferred<void>();
      const first: WorkflowConfig = {
        name: 'first-child', subworkflow: { callable: true }, maxSteps: 8, initialStep: 'first-review',
        steps: [makeStep('first-review', { ...session, rules: [makeRule('approved', 'COMPLETE')] })],
      };
      const second: WorkflowConfig = {
        name: 'second-child', subworkflow: { callable: true }, maxSteps: 8, initialStep: 'second-review',
        steps: [
          makeStep('second-review', { ...session, rules: [makeRule('approved', 'follow-up')] }),
          makeStep('follow-up', { ...session, rules: [makeRule('approved', 'COMPLETE')] }),
        ],
      };
      const config: WorkflowConfig = {
        name: 'parallel-live-shared-session', maxSteps: 12, initialStep: 'reviews',
        steps: [makeStep('reviews', {
          concurrency: 2,
          parallel: [first, second].map(({ name }) => ({
            name, personaDisplayName: name, instruction: '', kind: 'workflow_call' as const,
            call: name, rules: [makeRule('COMPLETE', 'COMPLETE')],
          })),
          rules: [makeRule('all("COMPLETE")', 'COMPLETE')],
        })],
      };
      const requests = new Map<string, Array<{ sessionId: string | undefined; hasInstruction: boolean }>>();
      const transportRequests: Array<string | undefined> = [];
      const send = vi.fn<typeof fetch>(async (_input, init) => {
        transportRequests.push((JSON.parse(String(init?.body)) as { sessionId?: string }).sessionId);
        return new Response();
      });
      vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
        const name = persona ?? '';
        const calls = requests.get(name) ?? [];
        calls.push({ sessionId: options.sessionId, hasInstruction: instruction.includes(liveInstruction) });
        requests.set(name, calls);
        options.onPromptResolved?.({ systemPrompt: persona ?? '', userInstruction: instruction });
        await dispatchPiFixture(options, send);
        if (name === '../personas/first-review.md') {
          if (calls.length === 1) {
            firstStarted.resolve(undefined);
            await releaseRefusal.promise;
            return makeResponse({
              status: 'error', content: '', sessionId: undefined, error: 'Resume refused',
              failureCategory: 'session_continuation_unsupported',
            });
          }
          firstRetried.resolve(undefined);
        }
        if (name === '../personas/second-review.md' && calls.length === 1) {
          secondStarted.resolve(undefined);
          await firstRetried.promise;
        }
        return makeResponse({ content: 'approved', sessionId: options.sessionId });
      });
      if (issuedAt === 'before-start') await store.issue(liveInstruction);
      engine = new WorkflowEngine(config, projectCwd, 'test task', {
        ...createEngineOptions(projectCwd, store), model: 'test', initialSessions: { [key]: 'old' },
        workflowCallResolver: ({ step }) => step.call === first.name ? first : second,
      });
      const run = engine.run();
      await Promise.race([
        Promise.all([firstStarted.promise, secondStarted.promise]),
        run.then(({ status }) => { throw new Error(`Stopped before the two children started: ${status}`); }),
      ]);
      if (issuedAt === 'after-start') {
        await store.issue(liveInstruction);
        expect(store.read().pending).toBe(1);
      }
      releaseRefusal.resolve(undefined);
      const state = await run;
      const deliveries = readFileSync(store.getFilePath(), 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((event) => event.type === 'delivered');

      const beforeStart = issuedAt === 'before-start';
      expect(state.status).toBe('completed');
      expect(requests.get('../personas/first-review.md')?.map(({ sessionId }) => sessionId))
        .toEqual(beforeStart ? ['old', undefined] : ['old', undefined, undefined]);
      expect(requests.get('../personas/second-review.md')).toEqual([
        { sessionId: 'old', hasInstruction: beforeStart },
        ...(beforeStart ? [] : [{ sessionId: undefined, hasInstruction: true }]),
      ]);
      expect(requests.get('../personas/follow-up.md')?.map(({ sessionId }) => sessionId))
        .toEqual(beforeStart ? [undefined] : [undefined, undefined]);
      expect(state.personaSessions.has(key)).toBe(false);
      expect(transportRequests.filter((id) => id === 'old')).toHaveLength(2);
      expect(deliveries).toEqual([expect.objectContaining({
        mode: 'next_step',
        target: beforeStart ? 'parallel_step' : 'parallel_restart',
        instructionIds: [1],
      })]);
      expect(store.read()).toMatchObject({ pending: 0, deliveredNextStep: 1, deliveredSameSession: 0 });
    },
  );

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
