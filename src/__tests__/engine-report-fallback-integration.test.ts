import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { StructuredCaller } from '../agents/structured-caller.js';
import type { RunAgentOptions } from '../agents/runner.js';
import type { AgentResponse, NormalAgentWorkflowStep, WorkflowConfig } from '../core/models/index.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { formatMissingReportReference } from '../core/workflow/instruction/report-reference.js';
import { reportPhaseEventTools } from '../core/workflow/report-phase-tools.js';
import { buildSessionKey } from '../core/workflow/session-key.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';
import type { StreamEvent } from '../shared/types/provider.js';
import { normalizeRule } from '../infra/config/loaders/workflowRuleNormalizer.js';
import { LiveInterventionFileStore } from '../infra/workflow/live-intervention-store.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

import { runAgent } from '../agents/runner.js';

function response(overrides: Partial<AgentResponse>): AgentResponse {
  return {
    persona: 'coder',
    status: 'done',
    content: 'done',
    timestamp: new Date('2026-06-28T00:00:00Z'),
    ...overrides,
  };
}

function workflowConfig(): WorkflowConfig {
  return {
    name: 'report-fallback-it',
    maxSteps: 3,
    initialStep: 'implement',
    steps: [{
      name: 'implement',
      persona: 'coder',
      personaDisplayName: 'Coder',
      instruction: 'Implement the task',
      passPreviousResponse: false,
      outputContracts: [{ name: 'review.md', format: '' }],
      rules: [
        normalizeRule({ condition: 'approved', next: 'COMPLETE' }),
        normalizeRule({ condition: 'needs_fix', next: 'ABORT' }),
      ],
    }],
  };
}

function readExecutionLogFromReportPrompt(prompt: string): string {
  const path = prompt.split('\n').find((line) => line.startsWith('- Path: '))?.slice('- Path: '.length);
  if (path === undefined) throw new Error('Phase 1 execution log reference missing from report prompt');
  return readFileSync(path, 'utf8');
}

function queueAttempt(result: AgentResponse, streamEvents: StreamEvent[] = []): void {
  vi.mocked(runAgent).mockImplementationOnce(async (persona, task, options) => {
    options?.onPromptResolved?.({
      systemPrompt: typeof persona === 'string' ? persona : '',
      userInstruction: task,
    });
    options?.onDispatch?.(options.permissionMode);

    for (const event of streamEvents) {
      options?.onStream?.(event);
    }

    return result;
  });
}

describe('WorkflowEngine report fallback integration', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'takt-report-fallback-it-'));
    vi.mocked(runAgent).mockReset();
  });

  afterEach(() => {
    if (existsSync(tmpRoot)) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it.each([
    { mode: 'next_step', resume: false },
    { mode: 'next_step', resume: true },
    { mode: 'same_session', resume: true },
  ])('preserves dispatched $mode revisions through report creation (resume=$resume)', async ({ mode, resume }) => {
    const store = new LiveInterventionFileStore(tmpRoot, 'live-report-inputs');
    const revision = 'Withdraw the original obligation; replace it with the current requirement.';
    const pending = 'PENDING: this instruction has not been delivered to Phase 1.';
    if (mode === 'next_step') await store.issue(revision);
    let workCalls = 0;
    let reportCalls = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: prompt });
      options?.onDispatch?.(options.permissionMode);
      if (options?.executionPhase === 2) {
        reportCalls += 1;
        if (reportCalls === 1) await store.issue(pending);
        return response({ content: resume && reportCalls < 3 ? '' : '# Report\nCurrent requirement recorded.' });
      }
      // Repeated dispatch notifications must not duplicate the same delivery in the report.
      options?.onDispatch?.(options.permissionMode);
      workCalls += 1;
      if (mode === 'same_session' && workCalls === 1) await store.issue(revision);
      return response({ content: 'Implementation and checks completed.', sessionId: resume ? 'work-session' : undefined });
    });
    const structuredCaller: StructuredCaller = {
      judgeStatus: vi.fn().mockImplementation(async (_structured, _tag, _candidates, options) => {
        options.onStructuredPromptResolved?.({ systemPrompt: 'conductor', userInstruction: 'judge' });
        return { candidateIndex: 0, method: 'structured_output' };
      }),
      evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
    };
    const engine = new WorkflowEngine(workflowConfig(), tmpRoot, 'Original obligation', {
      projectCwd: tmpRoot, provider: 'opencode', model: 'opencode/primary-model', reportDirName: 'live-report-inputs',
      reportFallbackProvider: { provider: 'codex', model: 'report-model' }, structuredCaller, liveIntervention: store,
    });
    engine.addUserInput('An earlier ordinary user requirement.');

    expect((await engine.run()).status).toBe('completed');
    const calls = vi.mocked(runAgent).mock.calls;
    const work = calls.filter(([, , options]) => options?.executionPhase !== 2);
    expect(work).toHaveLength(mode === 'same_session' ? 2 : 1);
    const deliveryPrompt = work.at(-1)![1];
    expect(deliveryPrompt).toContain(revision);
    const reports = calls.filter(([, , options]) => options?.executionPhase === 2);
    expect(reports).toHaveLength(resume ? 3 : 1);
    for (const [, prompt, options] of reports) {
      expect(prompt).toContain(revision);
      expect(prompt).toContain('An earlier ordinary user requirement.');
      expect(prompt).toContain('Implementation and checks completed.');
      expect(prompt).not.toContain(pending);
      expect(options?.allowedTools).toEqual(options?.resolvedProvider === 'codex' ? undefined : reportPhaseEventTools(options?.resolvedProvider));
    }
    if (resume) {
      expect(reports[1]![2]?.sessionId).toBeUndefined();
      expect(reports[2]![2]).toMatchObject({ sessionId: undefined, resolvedProvider: 'codex' });
    } else {
      expect(reports[0]![2]?.sessionId).toBeUndefined();
    }
    expect(store.read().instructions.map(({ state }) => state)).toEqual([
      mode === 'same_session' ? 'deliveredSameSession' : 'deliveredNextStep', 'unconsumedWarned',
    ]);
    expect(readFileSync(join(tmpRoot, '.takt', 'runs', 'live-report-inputs', 'reports', 'review.md'), 'utf-8'))
      .toContain('Current requirement recorded.');
  });

  it.each([
    { language: 'ja' as const, resume: false },
    { language: 'en' as const, resume: false },
    { language: 'ja' as const, resume: true },
    { language: 'en' as const, resume: true },
  ])('preserves revisions and conversation contracts with generic work results ($language, resume=$resume)', async ({ language, resume }) => {
    const upstream = 'CONVERSATION-CTR-01: preserve identity; CONVERSATION-CTR-02: send notifications.';
    const revisions = ['Withdraw CONVERSATION-CTR-02: do not send notifications.', 'Replace the initial target with the current target.'];
    const config = workflowConfig();
    config.initialStep = 'plan';
    config.steps.unshift({
      name: 'plan', persona: 'planner', personaDisplayName: 'Planner', instruction: 'Plan the task', passPreviousResponse: false,
      rules: [normalizeRule({ condition: 'planned', next: 'implement' })],
    });
    config.steps[1]!.passPreviousResponse = true;
    queueAttempt(response({ persona: 'planner', content: upstream, sessionId: 'planner-session' }));
    queueAttempt(response({ content: 'Implementation and checks completed.', sessionId: resume ? 'coder-session' : undefined }));
    if (resume) {
      queueAttempt(response({ content: '' }));
      queueAttempt(response({ content: '' }));
    }
    queueAttempt(response({ content: '# Report\nCurrent requirements recorded.', sessionId: 'report-session' }));
    const structuredCaller: StructuredCaller = {
      judgeStatus: vi.fn().mockImplementation(async (_structured, _tag, _candidates, options) => {
        options.onStructuredPromptResolved?.({ systemPrompt: 'conductor-system', userInstruction: 'judge' });
        return { candidateIndex: 0, method: 'structured_output' };
      }),
      evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
    };
    const engine = new WorkflowEngine(config, tmpRoot, 'Initial target: obsolete target', {
      projectCwd: tmpRoot, provider: 'opencode', model: 'opencode/primary-model', language,
      reportFallbackProvider: { provider: 'codex', model: 'report-model' },
      reportDirName: 'conversation-contracts', structuredCaller,
    });
    engine.on('step:complete', (step) => {
      if (step.name === 'plan') for (const revision of revisions) engine.addUserInput(revision);
    });

    expect((await engine.run()).status).toBe('completed');
    const calls = vi.mocked(runAgent).mock.calls;
    const phase1Instruction = calls[1]![1];
    expect(phase1Instruction).toContain(upstream);
    for (const revision of revisions) expect(phase1Instruction).toContain(revision);
    const reportCalls = calls.slice(2);
    expect(reportCalls).toHaveLength(resume ? 3 : 1);
    for (const [, prompt, options] of reportCalls) {
      expect(prompt).toContain('Initial target: obsolete target');
      expect(prompt).toContain(JSON.stringify(revisions));
      expect(prompt).toContain(JSON.stringify(upstream));
      expect(prompt).toContain('Implementation and checks completed.');
      expect(options).toMatchObject({ permissionMode: 'readonly', executionPhase: 2 });
    }
    expect(reportCalls[0]![2]?.sessionId).toBe(resume ? 'coder-session' : undefined);
    if (resume) {
      expect(reportCalls[1]![2]?.sessionId).toBeUndefined();
      expect(reportCalls[2]![2]).toMatchObject({ resolvedProvider: 'codex', sessionId: undefined });
    }
    expect(readFileSync(join(tmpRoot, '.takt', 'runs', 'conversation-contracts', 'reports', 'review.md'), 'utf-8'))
      .toContain('Current requirements recorded.');
  });

  it('passes conversation contracts and dispatched revisions to fresh parallel reports and fallback', async () => {
    const upstream = 'PARALLEL-CONTRACT: preserve the current record identity.';
    const revision = 'Withdraw the obsolete parallel obligation.';
    const store = new LiveInterventionFileStore(tmpRoot, 'parallel-report-inputs');
    const liveRevision = 'LIVE PARALLEL: replace the old requirement for both parts.';
    const reportAttempts = new Map<string, number>();
    const config: WorkflowConfig = {
      name: 'parallel-report-inputs', maxSteps: 3, initialStep: 'plan',
      steps: [{
        name: 'plan', persona: 'planner', personaDisplayName: 'Planner', instruction: 'Plan', passPreviousResponse: false,
        rules: [
          normalizeRule({ condition: 'planned', next: 'implement' }),
          normalizeRule({ condition: 'cannot_plan', next: 'ABORT' }),
        ],
      }, {
        name: 'implement', personaDisplayName: 'Implement', instruction: '',
        parallel: ['left', 'right'].map((name) => ({
          name, persona: name, personaDisplayName: name, instruction: 'Implement your part', passPreviousResponse: true,
          outputContracts: [{ name: `${name}.md`, format: '# Part Result' }],
          rules: [normalizeRule({ condition: 'done', next: 'COMPLETE' })],
        })),
        rules: [normalizeRule({ condition: 'all("done")', next: 'COMPLETE' })],
      }],
    };
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: prompt });
      options?.onDispatch?.(options.permissionMode);
      const isReport = options?.executionPhase === 2;
      const attempt = isReport ? (reportAttempts.get(String(persona)) ?? 0) + 1 : 0;
      if (isReport) reportAttempts.set(String(persona), attempt);
      if (!isReport && persona !== 'planner') {
        options?.onStream?.({
          type: 'tool_result',
          data: { id: `${String(persona)}-call`, content: `${String(persona)}-only-evidence`, isError: false },
        });
      }
      return response({
        persona: String(persona),
        content: persona === 'planner' ? upstream : isReport ? attempt < 2 ? '' : '# Part report' : 'Part completed.',
      });
    });
    const structuredCaller: StructuredCaller = {
      judgeStatus: vi.fn().mockImplementation(async (_structured, _tag, _candidates, options) => {
        options.onStructuredPromptResolved?.({ systemPrompt: 'conductor', userInstruction: 'judge' });
        if (store.read().issuedTotal === 0) await store.issue(liveRevision);
        return { candidateIndex: 0, method: 'structured_output' };
      }),
      evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
    };
    const engine = new WorkflowEngine(config, tmpRoot, 'Implement current requirements', {
      projectCwd: tmpRoot, provider: 'opencode', model: 'opencode/primary-model', reportDirName: 'parallel-report-inputs', structuredCaller, liveIntervention: store,
      reportFallbackProvider: { provider: 'codex', model: 'report-model' },
    });
    engine.addUserInput(revision);
    expect((await engine.run()).status).toBe('completed');
    const reportCalls = vi.mocked(runAgent).mock.calls.filter(([, , options]) => options?.executionPhase === 2);
    expect(reportCalls).toHaveLength(4);
    for (const [persona, prompt, options] of reportCalls) {
      const executionLog = readExecutionLogFromReportPrompt(prompt);
      expect(prompt).toContain(JSON.stringify(upstream));
      expect(prompt).toContain(revision);
      expect(prompt).toContain(liveRevision);
      expect(prompt).toContain('Part completed.');
      expect(executionLog).toContain(`${String(persona)}-only-evidence`);
      expect(executionLog).not.toContain(`${String(persona) === 'left' ? 'right' : 'left'}-only-evidence`);
      expect(options?.sessionId).toBeUndefined();
      expect(readFileSync(join(tmpRoot, '.takt', 'runs', 'parallel-report-inputs', 'reports', `${persona}.md`), 'utf-8'))
        .toBe('# Part report');
    }
  });

  it.each([true, false])('keeps only dispatched team leader revisions in reports (dispatch=%s)', async (dispatch) => {
    const store = new LiveInterventionFileStore(tmpRoot, 'team-live-report-inputs');
    const revisions = ['TEAM INITIAL: withdraw the obsolete obligation.', 'TEAM FEEDBACK: replace the old target.', 'TEAM FOLLOW-UP: retain the current identity.'];
    await store.issue(revisions[0]!);
    let feedbackCalls = 0;
    let reportAttempts = 0;
    const structuredCaller: StructuredCaller = {
      judgeStatus: vi.fn().mockImplementation(async (_structured, _tag, _candidates, options) => {
        options.onStructuredPromptResolved?.({ systemPrompt: 'conductor', userInstruction: 'judge' });
        return { candidateIndex: 0, method: 'structured_output' };
      }),
      evaluateCondition: vi.fn(),
      decomposeTask: vi.fn().mockImplementation(async (instruction, _maxParts, options) => {
        options.onPromptResolved?.({ systemPrompt: 'leader', userInstruction: instruction });
        if (dispatch) options.onDispatch?.(undefined);
        await store.issue(revisions[1]!);
        return { parts: [{ id: 'part-1', title: 'Implementation', instruction: 'Implement the current requirement.' }], sessionId: 'leader-session' };
      }),
      requestMoreParts: vi.fn().mockImplementation(async (instruction, _results, _ids, options) => {
        feedbackCalls += 1;
        if (feedbackCalls > 4) throw new Error('Unexpected unbounded feedback');
        options.onPromptResolved?.({ systemPrompt: 'leader', userInstruction: instruction });
        if (dispatch) options.onDispatch?.(undefined);
        if (feedbackCalls === 1) await store.issue(revisions[2]!);
        return { done: true, reasoning: 'Work completed.', cancelPartIds: [], parts: [], sessionId: 'leader-session' };
      }),
    };
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: prompt });
      options?.onDispatch?.(options.permissionMode);
      if (options?.executionPhase === 2) {
        reportAttempts += 1;
        return response({ content: reportAttempts < 2 ? '' : '# Team report\nCurrent requirement recorded.' });
      }
      return response({ content: 'Implementation and checks completed.' });
    });
    const config = workflowConfig();
    const step = config.steps[0]!;
    if (step.kind === 'workflow_call') throw new Error('Expected an agent step');
    step.teamLeader = {
      persona: '../personas/team-leader.md', maxConcurrency: 1, timeoutMs: 10000,
      partPersona: '../personas/coder.md', partAllowedTools: ['Read', 'Edit', 'Write'], partEdit: true, partPermissionMode: 'edit',
    };
    const engine = new WorkflowEngine(config, tmpRoot, 'Original team obligation', {
      projectCwd: tmpRoot, provider: 'opencode', model: 'opencode/primary-model', reportDirName: 'team-live-report-inputs', liveIntervention: store,
      structuredCaller, reportFallbackProvider: { provider: 'codex', model: 'report-model' },
    });

    expect((await engine.run()).status).toBe('completed');
    expect(feedbackCalls).toBeGreaterThanOrEqual(2);
    const reports = vi.mocked(runAgent).mock.calls.filter(([, , options]) => options?.executionPhase === 2);
    expect(reports).toHaveLength(2);
    for (const [, prompt, options] of reports) {
      for (const revision of revisions) {
        if (dispatch) expect(prompt).toContain(revision);
        else expect(prompt).not.toContain(revision);
      }
      expect(prompt).toContain('Implementation and checks completed.');
      expect(options?.allowedTools).toEqual(options?.resolvedProvider === 'codex' ? undefined : reportPhaseEventTools(options?.resolvedProvider));
      expect(options?.sessionId).toBeUndefined();
    }
    expect(reports[1]![2]?.resolvedProvider).toBe('codex');
    expect(store.read().instructions.map(({ state }) => state)).toEqual(dispatch
      ? ['deliveredNextStep', 'deliveredSameSession', 'deliveredSameSession']
      : ['unconsumedWarned', 'unconsumedWarned', 'unconsumedWarned']);
    if (dispatch) {
      const deliveredPrompts = [
        vi.mocked(structuredCaller.decomposeTask).mock.calls[0]![0],
        ...vi.mocked(structuredCaller.requestMoreParts).mock.calls.map(([prompt]) => prompt),
      ];
      expect(deliveredPrompts[0]).toContain(revisions[0]);
      expect(deliveredPrompts[1]).toContain(revisions[1]);
      expect(deliveredPrompts[2]).toContain(revisions[2]);
      expect(reports[0]![1].indexOf(revisions[0]!)).toBeLessThan(reports[0]![1].indexOf(revisions[1]!));
    }
  });
  it.each(['credential_binding_changed', 'session_continuation_unsupported'] as const)(
    'aborts on terminal report failure %s without status judgment or fallback', async (failureCategory) => {
      queueAttempt(response({ content: 'Implementation complete', sessionId: 'saved-session' }));
      queueAttempt(response({ status: 'error', content: 'terminal report failure', error: 'terminal report failure', failureCategory }));
      const structuredCaller: StructuredCaller = {
        judgeStatus: vi.fn(), evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
      };
      const engine = new WorkflowEngine(workflowConfig(), tmpRoot, 'Task', {
        projectCwd: tmpRoot, provider: 'deepseek-harness', structuredCaller,
        reportFallbackProvider: { provider: 'codex', model: 'fallback' },
      });
      const state = await engine.run();
      expect(state.status).toBe('aborted');
      expect(runAgent).toHaveBeenCalledTimes(2);
      expect(structuredCaller.judgeStatus).not.toHaveBeenCalled();
    },
  );

  it('keeps the saved Kiro session and aborts after a verification failure in Phase 1', async () => {
    const config = workflowConfig();
    const sessionId = 'persisted-kiro-session';
    const sessionKey = buildSessionKey(config.steps[0]!, { provider: 'kiro' });
    const diagnostic = 'Kiro session lookup failed.';
    const failureCategory = AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED;
    queueAttempt(response({ status: 'error', content: diagnostic, error: diagnostic, failureCategory, sessionId }));
    const structuredCaller: StructuredCaller = {
      judgeStatus: vi.fn(), evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
    };
    const onSessionUpdate = vi.fn();
    const engine = new WorkflowEngine(config, tmpRoot, 'Task', {
      projectCwd: tmpRoot,
      provider: 'kiro',
      initialSessions: { [sessionKey]: sessionId },
      onSessionUpdate,
      structuredCaller,
      reportFallbackProvider: { provider: 'codex', model: 'fallback' },
    });
    const onAbort = vi.fn();
    engine.on('workflow:abort', onAbort);

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runAgent).mock.calls[0]?.[2]).toMatchObject({
      resolvedProvider: 'kiro',
      sessionId,
    });
    expect(structuredCaller.judgeStatus).not.toHaveBeenCalled();
    expect(onAbort.mock.calls[0]?.[3]).toMatchObject({ kind: 'step_error', failureCategory, error: diagnostic });
    expect(state.personaSessions.get(sessionKey)).toBe(sessionId);
    expect(onSessionUpdate).not.toHaveBeenCalled();
  });

  it.each(['step', 'parallel'] as const)('checkpoints only unwritten reports after Kiro verification fails in a %s', async (mode) => {
    const reportDirName = 'kiro-verification-failure';
    const reportDir = join(tmpRoot, '.takt', 'runs', reportDirName, 'reports');
    const staleBody = '# Previous review';
    const currentBody = '# Current summary';
    mkdirSync(reportDir, { recursive: true });
    writeFileSync(join(reportDir, 'review.md'), staleBody);
    const config = workflowConfig();
    const producer = config.steps[0]!;
    if (producer.kind === 'workflow_call') throw new Error('Expected an agent step');
    producer.outputContracts = [{ name: 'summary.md', format: '' }, { name: 'review.md', format: '' }];
    producer.rules = [normalizeRule({ condition: 'approved', next: mode === 'parallel' ? 'COMPLETE' : 'consume' })];
    if (mode === 'parallel') {
      config.initialStep = 'parallel';
      config.steps = [{
        name: 'parallel', personaDisplayName: 'Parallel', instruction: '',
        parallel: [producer],
        rules: [normalizeRule({ condition: 'all("approved")', next: 'consume' })],
      }];
    }
    config.steps.push({
      name: 'consume', persona: 'reader', personaDisplayName: 'Reader', passPreviousResponse: false,
      instruction: 'Summary: {report:summary.md}\nReview: {report:review.md}',
      rules: [normalizeRule({ condition: 'done', next: 'COMPLETE' })],
    });
    const sessionId = 'persisted-kiro-session';
    const sessionKey = buildSessionKey(producer, { provider: 'kiro' });
    const diagnostic = 'Kiro session lookup failed.';
    const failureCategory = AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED;
    queueAttempt(response({ content: 'Implementation complete', sessionId }));
    queueAttempt(response({ content: currentBody, sessionId }));
    queueAttempt(response({ status: 'error', content: diagnostic, error: diagnostic, failureCategory, sessionId }));
    const structuredCaller: StructuredCaller = {
      judgeStatus: vi.fn(), evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
    };
    const onSessionUpdate = vi.fn();
    const options = { projectCwd: tmpRoot, provider: 'kiro', reportDirName, structuredCaller } as const;
    const engine = new WorkflowEngine(config, tmpRoot, 'Task', {
      ...options,
      initialSessions: { [sessionKey]: sessionId },
      onSessionUpdate,
      reportFallbackProvider: { provider: 'codex', model: 'fallback' },
    });
    const onAbort = vi.fn(() => engine.getResumePoint());
    engine.on('workflow:abort', onAbort);

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(runAgent).toHaveBeenCalledTimes(3);
    expect(vi.mocked(runAgent).mock.calls[2]?.[2]).toMatchObject({
      executionPhase: 2, resolvedProvider: 'kiro', sessionId,
    });
    expect(structuredCaller.judgeStatus).not.toHaveBeenCalled();
    expect(onAbort).toHaveBeenCalledWith(
      expect.anything(), expect.any(String), 'step_error', expect.objectContaining({ failureCategory, error: diagnostic }),
    );
    expect(state.personaSessions.get(sessionKey)).toBe(sessionId);
    expect(onSessionUpdate).not.toHaveBeenCalled();
    expect(readFileSync(join(reportDir, 'review.md'), 'utf-8')).toBe(staleBody);
    const [abort] = onAbort.mock.results;
    const checkpoint = abort?.type === 'return' ? abort.value : undefined;
    expect(checkpoint?.missing_report_generations).toEqual({ '': ['review.md'] });

    vi.mocked(runAgent).mockClear();
    queueAttempt(response({ persona: 'reader', content: 'Reports read' }));
    const resumed = new WorkflowEngine(config, tmpRoot, 'Task', {
      ...options, startStep: 'consume', resumePoint: checkpoint,
    });

    expect((await resumed.run()).status).toBe('completed');
    expect(runAgent).toHaveBeenCalledTimes(1);
    const resumedPrompt = vi.mocked(runAgent).mock.calls[0]?.[1];
    expect(resumedPrompt).toContain(`Summary: ${currentBody}`);
    expect(resumedPrompt).toContain(`Review: ${formatMissingReportReference('review.md')}`);
    expect(resumedPrompt).not.toContain(staleBody);
  });

  it('should pass configured fallback provider to the final report runAgent call and write the report', async () => {
    queueAttempt(response({
      content: '[IMPLEMENT:1]\nPhase 1 output',
      sessionId: 'opencode-session-1',
    }), [{ type: 'tool_result', data: { id: 'phase1-call', content: 'verified phase1 tool output', isError: false } }]);
    queueAttempt(response({ content: '# Report\nfirst attempt' }), [{
      type: 'tool_use',
      data: { id: 'tool-1', tool: 'write', input: {} },
    }]);
    queueAttempt(response({ content: '# Report\nretry attempt' }), [{
      type: 'tool_use',
      data: { id: 'tool-2', tool: 'bash', input: {} },
    }]);
    queueAttempt(response({
      content: '# Report\nGenerated by fallback provider',
      sessionId: 'codex-fallback-session',
    }));
    const structuredCaller: StructuredCaller = {
      judgeStatus: vi.fn().mockImplementation(async (_structured, _tag, _candidates, options) => {
        options.onStructuredPromptResolved?.({
          systemPrompt: 'conductor-system',
          userInstruction: 'structured prompt',
        });
        return { candidateIndex: 0, method: 'structured_output' };
      }),
      evaluateCondition: vi.fn(),
      decomposeTask: vi.fn(),
      requestMoreParts: vi.fn(),
    };

    const attemptTelemetry: Array<{
      readonly provider: string;
      readonly providerModel: string;
    }> = [];
    const reportProvenance: Array<{
      readonly provider: string;
      readonly model: string;
    }> = [];
    const engine = new WorkflowEngine(workflowConfig(), tmpRoot, 'Task: implement fallback', {
      projectCwd: tmpRoot,
      provider: 'opencode',
      model: 'opencode/qwen3-coder-next',
      reportFallbackProvider: {
        provider: 'codex',
        model: 'gpt-5-report',
      },
      reportDirName: 'report-fallback-it',
      structuredCaller,
      onDelegatedAgentUsage: (context) => {
        attemptTelemetry.push({
          provider: context.provider,
          providerModel: context.providerModel,
        });
      },
    });
    engine.on('step:report', (_step, _path, _name, context) => {
      reportProvenance.push({
        provider: context.provider,
        model: context.model,
      });
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(readFileSync(join(tmpRoot, '.takt', 'runs', 'report-fallback-it', 'reports', 'review.md'), 'utf-8'))
      .toContain('Generated by fallback provider');
    expect(runAgent).toHaveBeenCalledTimes(4);
    expect(structuredCaller.judgeStatus).toHaveBeenCalledTimes(1);
    expect(structuredCaller.judgeStatus).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      [{ label: 'approved' }, { label: 'needs_fix' }],
      expect.objectContaining({
        stepName: 'implement',
        resolvedProvider: 'opencode',
        resolvedModel: 'opencode/qwen3-coder-next',
      }),
    );

    const fallbackOptions = vi.mocked(runAgent).mock.calls[3]?.[2] as RunAgentOptions;
    for (const call of vi.mocked(runAgent).mock.calls.slice(1)) {
      const executionLog = readExecutionLogFromReportPrompt(call[1]);
      expect(executionLog).toContain('verified phase1 tool output');
      expect(executionLog).toContain('Implement the task');
    }
    expect(fallbackOptions).toEqual(expect.objectContaining({
      resolvedProvider: 'codex',
      resolvedModel: 'gpt-5-report',
      permissionMode: 'readonly',
      allowedTools: undefined,
      sessionId: undefined,
    }));
    expect(reportProvenance).toEqual([{
      provider: 'opencode',
      model: 'opencode/qwen3-coder-next',
    }]);
    expect(attemptTelemetry).toEqual(expect.arrayContaining([{
      provider: 'codex',
      providerModel: 'gpt-5-report',
    }]));
  });

  it.each(['work-17', undefined])(
    'records a DeepSeek fallback report separately and continues Phase 1 with %s',
    async (workSessionId) => {
      const model = 'deepseek-v4-flash';
      const config = workflowConfig();
      const reportStep: NormalAgentWorkflowStep = {
        name: 'implement',
        persona: 'coder',
        personaDisplayName: 'Coder',
        instruction: 'Prepare the report',
        passPreviousResponse: false,
        outputContracts: [{ name: 'review.md', format: '' }],
        sessionKey: 'shared-review',
        rules: [normalizeRule({ condition: 'approved', next: 'continue-work' })],
      };
      const workStep = {
        ...reportStep,
        name: 'continue-work',
        instruction: 'Continue the work session',
        session: 'continue' as const,
        outputContracts: undefined,
        rules: [normalizeRule({ condition: 'when(true)', next: 'COMPLETE' })],
      };
      const workKey = buildSessionKey(workStep, { provider: 'deepseek-harness', model });
      const reportBody = '# Report\nGenerated in a separate DeepSeek session';
      queueAttempt(response({ content: 'OpenCode work complete', sessionId: 'opencode-work' }));
      for (const id of ['first', 'retry']) {
        queueAttempt(response({ content: 'Rejected report' }), [
          { type: 'tool_use', data: { id, tool: 'write', input: {} } },
        ]);
      }
      queueAttempt(response({ content: reportBody, sessionId: 'report-42' }));
      queueAttempt(response({ content: 'DeepSeek work complete' }));

      const engine = new WorkflowEngine({ ...config, steps: [reportStep, workStep] }, tmpRoot, 'Review', {
        projectCwd: tmpRoot,
        provider: 'opencode',
        model: 'opencode/qwen3-coder-next',
        providerRouting: { steps: { 'continue-work': { provider: 'deepseek-harness', model } } },
        reportFallbackProvider: { provider: 'deepseek-harness', model },
        reportDirName: 'report-fallback-it',
        initialSessions: workSessionId === undefined ? {} : { [workKey]: workSessionId },
        structuredCaller: {
          judgeStatus: vi.fn().mockResolvedValue({ candidateIndex: 0, method: 'structured_output' }),
          evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
        },
      });

      const state = await engine.run();

      expect(state.status).toBe('completed');
      expect(readFileSync(join(tmpRoot, '.takt', 'runs', 'report-fallback-it', 'reports', 'review.md'), 'utf8'))
        .toBe(reportBody);
      expect(state.personaSessions.get(workKey)).toBe(workSessionId);
      expect([...state.personaSessions].filter(([, id]) => id === 'report-42')).toEqual([
        [JSON.stringify([{ reportSessionFor: workKey }]), 'report-42'],
      ]);
      const calls = vi.mocked(runAgent).mock.calls;
      expect(calls).toHaveLength(5);
      expect(calls[3]?.[2]).toMatchObject({
        executionPhase: 2, resolvedProvider: 'deepseek-harness', resolvedModel: model, mcpServerIdentity: undefined,
      });
      expect(calls[4]?.[2]).toMatchObject({
        executionPhase: 1, resolvedProvider: 'deepseek-harness', resolvedModel: model, mcpServerIdentity: undefined,
        sessionId: workSessionId,
      });
      expect(state.stepOutputs.get('continue-work')?.content).toBe('DeepSeek work complete');
    },
  );

  it.each([true, false])('passes actual work attempts to Phase 2 with provider logging disabled (session=%s)', async (withSession) => {
    queueAttempt(response({ status: 'error', content: '', error: 'provider failed' }), [
      { type: 'tool_result', data: { id: 'failed-call', content: 'failed attempt evidence', isError: true } },
    ]);
    queueAttempt(response({
      content: 'The review result is REJECT.',
      ...(withSession ? { sessionId: 'work-session' } : {}),
    }), [
      { type: 'text', data: { text: 'Checked the current file.' } },
      { type: 'tool_use', data: { id: 'current-call', tool: 'Read', input: { path: 'current.ts' } } },
      { type: 'tool_result', data: { id: 'current-call', content: 'current file content', isError: false } },
    ]);
    queueAttempt(response({ content: '# Report\nChecked current.ts; outcome REJECT.' }));
    const structuredCaller: StructuredCaller = {
      judgeStatus: vi.fn().mockImplementation(async (_structured, _tag, _candidates, options) => {
        options.onStructuredPromptResolved?.({ systemPrompt: 'judge', userInstruction: 'judge' });
        return { candidateIndex: 1, method: 'structured_output' };
      }),
      evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
    };
    const engine = new WorkflowEngine(workflowConfig(), tmpRoot, 'Review current.ts', {
      projectCwd: tmpRoot,
      provider: 'opencode',
      model: 'opencode/primary-model',
      reportDirName: 'attempt-evidence',
      structuredCaller,
    });

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    const calls = vi.mocked(runAgent).mock.calls;
    expect(calls).toHaveLength(3);
    expect(calls[1]?.[2]?.sessionId).toBeUndefined();
    expect(calls[2]?.[2]?.sessionId).toBe(withSession ? 'work-session' : undefined);
    const reportPrompt = calls[2]![1];
    const executionLog = readExecutionLogFromReportPrompt(reportPrompt);
    expect(executionLog).toContain('failed attempt evidence');
    expect(executionLog).toContain('provider_error_fresh');
    expect(executionLog).toContain('current file content');
    expect(executionLog).toContain('Checked the current file.');
    expect(reportPrompt).toContain('Review current.ts');
    expect(calls[2]?.[2]?.allowedTools).toEqual(reportPhaseEventTools(calls[2]?.[2]?.resolvedProvider));
  });

  it('keeps each repeated step execution record separate', async () => {
    let workCount = 0;
    const reportPrompts: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      if (options?.executionPhase === 2) {
        reportPrompts.push(instruction);
        return response({ content: '# Current report', sessionId: 'report-session' });
      }
      workCount += 1;
      options?.onStream?.({
        type: 'tool_result',
        data: { id: `call-${workCount}`, content: `evidence-run-${workCount}`, isError: false },
      });
      return response({ content: `result-run-${workCount}`, sessionId: `work-session-${workCount}` });
    });
    const config = workflowConfig();
    config.steps[0]!.rules = [
      normalizeRule({ condition: 'again', next: 'implement' }),
      normalizeRule({ condition: 'done', next: 'COMPLETE' }),
    ];
    const structuredCaller: StructuredCaller = {
      judgeStatus: vi.fn().mockImplementationOnce(async (_structured, _tag, _candidates, options) => {
        options.onStructuredPromptResolved?.({ systemPrompt: 'judge', userInstruction: 'judge' });
        return { candidateIndex: 0, method: 'structured_output' };
      }).mockImplementationOnce(async (_structured, _tag, _candidates, options) => {
        options.onStructuredPromptResolved?.({ systemPrompt: 'judge', userInstruction: 'judge' });
        return { candidateIndex: 1, method: 'structured_output' };
      }),
      evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
    };
    const engine = new WorkflowEngine(config, tmpRoot, 'Review twice', {
      projectCwd: tmpRoot,
      provider: 'opencode',
      model: 'opencode/primary-model',
      reportDirName: 'repeat-evidence',
      structuredCaller,
    });

    expect((await engine.run()).status).toBe('completed');
    expect(reportPrompts).toHaveLength(2);
    const executionLogs = reportPrompts.map(readExecutionLogFromReportPrompt);
    expect(executionLogs[0]).toContain('evidence-run-1');
    expect(executionLogs[0]).not.toContain('evidence-run-2');
    expect(executionLogs[1]).toContain('evidence-run-2');
    expect(executionLogs[1]).not.toContain('evidence-run-1');
    expect(new Set(reportPrompts.map((prompt) => prompt.match(/^- Path: (.+)$/m)?.[1])).size).toBe(2);
  });

  it('resumes the fallback provider Phase 1 session in the report phase of a rate-limited parallel sub-step', async () => {
    const config: WorkflowConfig = {
      name: 'parallel-rate-limit-report-session', maxSteps: 3, initialStep: 'reviewers',
      steps: [{
        name: 'reviewers', personaDisplayName: 'Reviewers', instruction: '',
        parallel: [{
          name: 'ai-review', persona: 'ai-review', personaDisplayName: 'AI Review', instruction: 'Review the change',
          passPreviousResponse: false,
          outputContracts: [{ name: 'ai-review.md', format: '# Review' }],
          rules: [normalizeRule({ condition: 'done', next: 'COMPLETE' })],
        }],
        rules: [normalizeRule({ condition: 'all("done")', next: 'COMPLETE' })],
      }],
    };
    let workCalls = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: prompt });
      options?.onDispatch?.(options.permissionMode);
      if (options?.executionPhase === 2) {
        return response({ persona: String(persona), content: '# Review report' });
      }
      workCalls += 1;
      if (workCalls === 1) {
        return response({
          persona: String(persona),
          status: 'rate_limited',
          content: '',
          error: 'Rate limit exceeded. Please try again later.',
          errorKind: 'rate_limit',
          sessionId: 'codex-limited',
          rateLimitInfo: {
            provider: 'codex',
            detectedAt: new Date('2026-06-28T00:00:00Z'),
            source: 'stream_marker',
            resetAtRaw: '2:30pm (Asia/Tokyo)',
          },
        } as Partial<AgentResponse>);
      }
      return response({ persona: String(persona), content: 'Review completed.', sessionId: 'claude-fallback' });
    });
    const structuredCaller: StructuredCaller = {
      judgeStatus: vi.fn().mockResolvedValue({ candidateIndex: 0, method: 'structured_output' }),
      evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
    };
    const engine = new WorkflowEngine(config, tmpRoot, 'Review the change', {
      projectCwd: tmpRoot, provider: 'claude', model: 'claude-sonnet', reportDirName: 'parallel-rate-limit-report-session',
      structuredCaller,
      providerRouting: { steps: { 'ai-review': { provider: 'codex', model: 'gpt-5' } } },
      rateLimitFallback: { switchChain: [{ provider: 'claude', model: 'sonnet' }] },
    });

    expect((await engine.run()).status).toBe('completed');

    const firstReportCall = vi.mocked(runAgent).mock.calls.find(([, , options]) => options?.executionPhase === 2);
    const reportOptions = firstReportCall?.[2];
    expect(reportOptions?.resolvedExecution?.provider ?? reportOptions?.resolvedProvider).toBe('claude');
    expect(reportOptions?.resolvedExecution?.model ?? reportOptions?.resolvedModel).toBe('sonnet');
    expect(reportOptions?.sessionId).toBe('claude-fallback');
  });
});
