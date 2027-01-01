import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkflowEngine } from '../core/workflow/index.js';
import { buildSessionKey } from '../core/workflow/session-key.js';
import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { LiveInterventionFileStore } from '../infra/workflow/live-intervention-store.js';
import { DebugLogger } from '../shared/utils/debug.js';

const { query } = vi.hoisted(() => ({
  query: vi.fn<(request: { prompt: string; options: Options }) => ReturnType<typeof sdkQuery>>(),
}));
vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
  ...await original<typeof import('@anthropic-ai/claude-agent-sdk')>(), query,
}));

const oldSession = '00000000-0000-4000-8000-000000000099';
const newSession = '00000000-0000-4000-8000-000000000100';
const missingSession = `No conversation found with session ID: ${oldSession}`;
const processExit = 'Claude Code process exited with code 1';
const siblingInstruction = 'Inspect the independent sibling boundary.';

function sdkQuery(
  messages: ReadonlyArray<Record<string, unknown>>,
  error?: Error,
  beforeMessages?: () => Promise<unknown>,
) {
  return {
    interrupt: async () => {},
    async *[Symbol.asyncIterator]() {
      await beforeMessages?.();
      yield* messages;
      if (error !== undefined) throw error;
    },
  };
}

function refusal(options: Options, messages: ReadonlyArray<Record<string, unknown>> = []) {
  options.stderr?.(`${missingSession}\n`);
  return sdkQuery(messages, new Error(processExit));
}

function completed(result: string, sessionId: string) {
  return sdkQuery([{ type: 'result', subtype: 'success', result, session_id: sessionId }]);
}

function throttled() {
  return sdkQuery([{
    type: 'result', subtype: 'error_during_execution', is_error: true,
    errors: ['HTTP 429: Too Many Requests'],
  }]);
}

function structured(output: Record<string, unknown>, sessionId?: string, beforeMessages?: () => Promise<unknown>) {
  return sdkQuery([{
    type: 'result', subtype: 'success', structured_output: output,
    ...(sessionId === undefined ? {} : { session_id: sessionId }),
  }], undefined, beforeMessages);
}

const firstPart = { id: 'first-part', title: 'First part', instruction: 'Review the initial boundary.' };
const secondPart = { id: 'second-part', title: 'Second part', instruction: 'Review the remaining boundary.' };
const addPart = { done: false, reasoning: 'Review the remaining boundary', cancelPartIds: [], parts: [secondPart] };
const finishPlanning = { done: true, reasoning: 'Review finished', cancelPartIds: [], parts: [] };

function expectRecoveryHandoff(prompt: string, toolObservation: RegExp) {
  expect(prompt).toMatch(/failure reason:[^\n]*exited with code 1\nstderr: No conversation found with session ID:/i);
  expect(prompt).not.toContain(oldSession);
  expect(prompt).toMatch(toolObservation);
  expect(prompt).toMatch(/progress notes[^\n]*absent/i);
  expect(prompt).toMatch(/check the current state/i);
}

describe('Claude SDK Phase 1 session recovery', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'takt-claude-resume-'));
    invalidateGlobalConfigCache();
    query.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    invalidateGlobalConfigCache();
    rmSync(cwd, { recursive: true, force: true });
  });

  function createEngine(mode: 'normal' | 'parallel', provider: 'claude-sdk' | 'claude' = 'claude-sdk') {
    const review = {
      name: 'review', session: 'continue' as const, edit: true, instruction: 'Review the current change.',
      rules: [{ condition: 'when(true)', next: 'COMPLETE' }],
    };
    const workflow = normalizeWorkflowConfig({
      name: 'claude-resume', max_steps: 1, initial_step: mode === 'normal' ? review.name : 'reviewers',
      steps: mode === 'normal' ? [review] : [{
        name: 'reviewers', parallel: [review, {
          name: 'sibling', edit: true, instruction: siblingInstruction, rules: review.rules,
        }], rules: review.rules,
      }],
    }, cwd);
    const model = 'sonnet';
    const sessionKey = buildSessionKey({
      name: review.name, personaDisplayName: review.name, instruction: review.instruction,
    }, { provider, model });
    const onSessionUpdate = vi.fn();
    const engine = new WorkflowEngine(workflow, cwd, 'Review', {
      projectCwd: cwd, provider, model, language: 'en', reportDirName: 'claude-resume',
      initialSessions: { [sessionKey]: oldSession }, onSessionUpdate,
    });
    return { engine, onSessionUpdate, sessionKey };
  }

  function createTeamLeaderEngine() {
    const workflow = normalizeWorkflowConfig({
      name: 'claude-team-leader-resume', initial_step: 'review', max_steps: 1,
      steps: [{
        name: 'review', edit: false, instruction: 'Review the assigned task.',
        team_leader: {
          persona: '# Team Leader\nDecompose the review.',
          part_persona: '# Reviewer\nReview the assigned boundary.',
          max_concurrency: 1, timeout_ms: 10_000,
        },
        rules: [{ condition: 'when(true)', next: 'COMPLETE' }],
      }],
    }, cwd);
    const reportDirName = 'claude-team-leader-resume';
    const liveIntervention = new LiveInterventionFileStore(cwd, reportDirName);
    const engine = new WorkflowEngine(workflow, cwd, 'Review', {
      projectCwd: cwd, provider: 'claude-sdk', model: 'sonnet', language: 'en', reportDirName, liveIntervention,
    });
    const aborted = vi.fn();
    engine.on('workflow:abort', aborted);
    return { engine, liveIntervention, aborted };
  }

  it.each([
    { mode: 'normal', provider: 'claude-sdk' },
    { mode: 'parallel', provider: 'claude' },
  ] as const)('discards a refused $provider session and sends the handoff from a $mode step', async ({ mode, provider }) => {
    const { engine, onSessionUpdate, sessionKey } = createEngine(mode, provider);
    const siblingSession = 'sibling-session';
    const sessionAtFreshSend = vi.fn();
    query.mockImplementation(({ prompt, options }) => {
      if (prompt.includes(siblingInstruction)) return completed('Sibling approved', siblingSession);
      if (options.resume === oldSession) return refusal(options);
      sessionAtFreshSend(engine.getState().personaSessions.get(sessionKey), onSessionUpdate.mock.calls.slice());
      return completed('Recovered review', newSession);
    });

    const state = await engine.run();

    const review = query.mock.calls.filter(([{ prompt }]) => !prompt.includes(siblingInstruction));
    const sibling = query.mock.calls.filter(([{ prompt }]) => prompt.includes(siblingInstruction));
    expect(review.map(([{ options }]) => options.resume)).toEqual([oldSession, undefined]);
    expect(sessionAtFreshSend).toHaveBeenCalledExactlyOnceWith(
      undefined, expect.arrayContaining([[sessionKey, undefined]]),
    );
    const retryPrompt = review[1]![0].prompt;
    expectRecoveryHandoff(retryPrompt, /no tool events observed/i);
    expect(state.status).toBe('completed');
    expect(state.stepOutputs.get('review')).toMatchObject({ status: 'done', content: 'Recovered review' });
    expect(state.personaSessions.get(sessionKey)).toBe(newSession);
    expect(sibling).toHaveLength(mode === 'parallel' ? 1 : 0);
    if (mode === 'parallel') {
      expect(state.stepOutputs.get('sibling')).toMatchObject({ status: 'done', content: 'Sibling approved' });
    }
  });

  it.each([
    { mode: 'normal', reads: 0 },
    { mode: 'normal', reads: 2 },
    { mode: 'parallel', reads: 0 },
    { mode: 'parallel', reads: 2 },
  ] as const)('hands off a resumed SDK process exit from a $mode step after $reads Read calls', async ({ mode, reads }) => {
    const { engine, onSessionUpdate, sessionKey } = createEngine(mode);
    const sessionAtFreshSend = vi.fn();
    const messages = Array.from({ length: reads }, (_, index) => ({
      type: 'assistant', message: { content: [{
        type: 'tool_use', id: `read-${index}`, name: 'Read', input: { file_path: './boundary.ts' },
      }] },
    }));
    query.mockImplementation(({ prompt, options }) => {
      if (prompt.includes(siblingInstruction)) return completed('Sibling approved', 'sibling-session');
      if (options.resume === oldSession) return sdkQuery(messages, new Error(processExit));
      sessionAtFreshSend(engine.getState().personaSessions.get(sessionKey));
      return completed('Recovered review', newSession);
    });

    const state = await engine.run();

    const review = query.mock.calls.filter(([{ prompt }]) => !prompt.includes(siblingInstruction));
    expect.soft(review.map(([{ options }]) => options.resume)).toEqual([oldSession, undefined]);
    expect.soft(sessionAtFreshSend).toHaveBeenCalledExactlyOnceWith(undefined);
    expect.soft(onSessionUpdate).toHaveBeenCalledWith(sessionKey, undefined);
    expect.soft(state.status).toBe('completed');
    expect.soft(state.stepOutputs.get('review')).toMatchObject({ status: 'done', content: 'Recovered review' });
    expect.soft(state.personaSessions.get(sessionKey)).toBe(newSession);
    if (mode === 'parallel') {
      expect.soft(query.mock.calls.filter(([{ prompt }]) => prompt.includes(siblingInstruction))).toHaveLength(1);
      expect.soft(state.stepOutputs.get('sibling')).toMatchObject({ status: 'done', content: 'Sibling approved' });
    }
    const retry = review[1]?.[0];
    expect(retry).toBeDefined();
    expect(retry?.prompt).toContain(processExit);
    expect(retry?.prompt).toMatch(/\bnotes\b[^\n]*\babsent\b/i);
    if (reads === 2) expect(retry?.prompt).toMatch(/^Read\b[^\n]*\btool_use:\s*2\b/m);
  });

  it('keeps a successful result that contains the SDK process exit message', async () => {
    const { engine } = createEngine('normal');
    query.mockImplementation(() => completed(processExit, oldSession));

    const state = await engine.run();

    expect(query.mock.calls.map(([{ options }]) => options.resume)).toEqual([oldSession]);
    expect(state.status).toBe('completed');
    expect(state.stepOutputs.get('review')).toMatchObject({ status: 'done', content: processExit });
  });

  it('records the failed handoff and stops after one fresh send even on a transient 429', async () => {
    const { engine, onSessionUpdate, sessionKey } = createEngine('normal');
    const writeLog = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
    query.mockImplementationOnce(({ options }) => refusal(options)).mockImplementation(throttled);

    const state = await engine.run();

    expect(query.mock.calls.map(([{ options }]) => options.resume)).toEqual([oldSession, undefined]);
    expect(onSessionUpdate).toHaveBeenCalledExactlyOnceWith(sessionKey, undefined);
    expect(state.personaSessions.has(sessionKey)).toBe(false);
    expect(state.status).toBe('aborted');
    expect(state.stepOutputs.get('review')).toMatchObject({ status: 'error', error: expect.stringContaining('429') });
    expect(writeLog).toHaveBeenCalledWith(
      'INFO', 'phase1-recovery', 'Retrying Phase 1 in a fresh session',
      expect.objectContaining({ reason: 'resume_refusal_fresh', attempt: 2 }),
    );
    expect(writeLog).toHaveBeenCalledWith(
      'WARN', 'phase1-recovery', 'Phase 1 resume recovery failed to transfer the previous attempt',
      expect.objectContaining({ attempt: 2, failureReason: 'rate_limited' }),
    );
  });

  it('keeps ordinary Phase 1 SDK retries for a transient 429', async () => {
    const { engine } = createEngine('normal');
    query.mockImplementationOnce(throttled).mockImplementationOnce(() => completed('Review complete', oldSession));

    const state = await engine.run();

    expect(query.mock.calls.map(([{ options }]) => options.resume)).toEqual([oldSession, oldSession]);
    expect(query.mock.calls[1]?.[0].prompt).toBe(query.mock.calls[0]?.[0].prompt);
    expect(state.status).toBe('completed');
    expect(state.stepOutputs.get('review')).toMatchObject({ status: 'done', content: 'Review complete' });
  });

  it.each(['explicit refusal', 'SDK process exit'] as const)('recovers leader feedback after %s and uses the new session', async (failure) => {
    const { engine, aborted } = createTeamLeaderEngine();
    const exitWithStderr = `${processExit}. stderr: subprocess closed unexpectedly`;
    query
      .mockImplementationOnce(() => structured({ parts: [firstPart] }, oldSession))
      .mockImplementationOnce(() => completed('Initial boundary approved', 'first-worker'))
      .mockImplementationOnce(({ options }) => failure === 'explicit refusal'
        ? refusal(options)
        : sdkQuery([], new Error(exitWithStderr)))
      .mockImplementationOnce(() => structured(addPart, newSession))
      .mockImplementationOnce(() => completed('Remaining boundary approved', 'second-worker'))
      .mockImplementationOnce(() => structured(finishPlanning, newSession));

    const state = await engine.run();

    expect(query.mock.calls.map(([{ options }]) => options.resume), aborted.mock.calls[0]?.[1]).toEqual([
      undefined, undefined, oldSession, undefined, undefined, newSession,
    ]);
    const retryPrompt = query.mock.calls[3]![0].prompt;
    if (failure === 'explicit refusal') {
      expectRecoveryHandoff(retryPrompt, /no tool events observed/i);
    } else {
      expect(retryPrompt).toContain(processExit);
      expect(retryPrompt).toMatch(/\bnotes\b[^\n]*\babsent\b/i);
    }
    expect(retryPrompt).toContain('Initial boundary approved');
    expect(query.mock.calls[5]![0].prompt).toContain('Remaining boundary approved');
    expect(state.status).toBe('completed');
  });

  it('recovers a live feedback follow-up with observed tools and never restores the refused ID', async () => {
    const { engine, liveIntervention, aborted } = createTeamLeaderEngine();
    const instruction = 'Also check the boundary specified in the follow-up.';
    query
      .mockImplementationOnce(() => structured({ parts: [firstPart] }, oldSession))
      .mockImplementationOnce(() => completed('Initial boundary approved', 'first-worker'))
      .mockImplementationOnce(() => structured(addPart, oldSession, () => liveIntervention.issue(instruction)))
      .mockImplementationOnce(({ options }) => refusal(options, [{
        type: 'assistant', message: { content: [{
          type: 'tool_use', id: 'read-boundary', name: 'Read', input: { file_path: './boundary.ts' },
        }] },
      }]))
      .mockImplementationOnce(() => structured(finishPlanning))
      .mockImplementationOnce(() => completed('Remaining boundary approved', 'second-worker'))
      .mockImplementationOnce(() => structured(finishPlanning, newSession));

    const state = await engine.run();

    expect(query.mock.calls.map(([{ options }]) => options.resume), aborted.mock.calls[0]?.[1]).toEqual([
      undefined, undefined, oldSession, oldSession, undefined, undefined, undefined,
    ]);
    const retryPrompt = query.mock.calls[4]![0].prompt;
    expectRecoveryHandoff(retryPrompt, /Read[^\n]*\b1\b/);
    expect(retryPrompt).toContain(instruction);
    expect(retryPrompt).toContain('Initial boundary approved');
    expect(retryPrompt).toContain('Do not reuse existing IDs: first-part, second-part');
    expect(retryPrompt).toContain('via cancelPartIds: second-part');
    expect(query.mock.calls[5]![0].prompt).toContain(secondPart.instruction);
    expect(query.mock.calls[6]![0].prompt).toContain('Remaining boundary approved');
    expect(liveIntervention.read()).toMatchObject({ pending: 0, deliveredSameSession: 1, deliveredNextStep: 0 });
    expect(state.status).toBe('completed');
  });

  it.each([
    { failure: '429', freshResponse: throttled },
    { failure: 'a schema violation', freshResponse: () => structured({ ...finishPlanning, surplus: true }) },
    { failure: 'an invalid cancellation', freshResponse: () => structured({ ...finishPlanning, cancelPartIds: [firstPart.id] }) },
  ])('stops leader planning when the fresh send fails with $failure', async ({ freshResponse }) => {
    const { engine, aborted } = createTeamLeaderEngine();
    const writeLog = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
    query
      .mockImplementationOnce(() => structured({ parts: [firstPart] }, oldSession))
      .mockImplementationOnce(() => completed('Initial boundary approved', 'first-worker'))
      .mockImplementationOnce(({ options }) => refusal(options))
      .mockImplementation(freshResponse);

    const state = await engine.run();

    expect(query.mock.calls.map(([{ options }]) => options.resume), aborted.mock.calls[0]?.[1])
      .toEqual([undefined, undefined, oldSession, undefined]);
    expectRecoveryHandoff(query.mock.calls[3]![0].prompt, /no tool events observed/i);
    expect(writeLog).toHaveBeenCalledWith(
      'WARN', 'phase1-recovery', 'Phase 1 resume recovery failed to transfer the previous attempt',
      expect.objectContaining({ attempt: 2 }),
    );
    expect(state.status).toBe('aborted');
    expect(aborted).toHaveBeenCalledExactlyOnceWith(
      state,
      expect.stringContaining('Phase 1 fresh retry after session refusal failed'),
      'runtime_error',
      expect.objectContaining({ step: 'review' }),
    );
  });
});
