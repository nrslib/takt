import { describe, expect, it, vi } from 'vitest';
import type { AgentResponse, WorkflowState } from '../core/models/types.js';
import {
  discardPersonaSession,
  invalidateExpectedPersonaSession,
  invalidatePersonaSessionIfExpected,
  withoutExpectedPersonaSession,
} from '../core/workflow/engine/session-invalidation.js';

function makeState(sessionId?: string): WorkflowState {
  return {
    workflowName: 'test',
    currentStep: 'review',
    iteration: 1,
    stepOutputs: new Map(),
    structuredOutputs: new Map(),
    systemContexts: new Map(),
    effectResults: new Map(),
    userInputs: [],
    personaSessions: new Map(sessionId === undefined ? [] : [['coder:opencode', sessionId]]),
    stepIterations: new Map(),
    restoredStepIterationNames: new Set(),
    dynamicParallelSelections: new Map(),
    dynamicFacetSelections: new Map(),
    status: 'running',
  };
}

function makeResponse(sessionId?: string): AgentResponse {
  return {
    persona: 'coder',
    status: 'done',
    content: 'done',
    timestamp: new Date(),
    ...(sessionId === undefined ? {} : { sessionId }),
  };
}

describe('discardPersonaSession', () => {
  it.each([
    { current: 'old-session', discarded: 'old-session', notified: true, cleared: true },
    { current: 'newer-session', discarded: 'old-session', notified: true, cleared: false },
    { current: 'newer-session', discarded: undefined, notified: false, cleared: false },
    { current: 'new', discarded: 'new', notified: false, cleared: false },
  ])('reports the discarded ID without clearing a different current value ($current, $discarded)', ({
    current, discarded, notified, cleared,
  }) => {
    const state = makeState(current);
    const update = vi.fn();
    const onSessionDiscard = vi.fn();

    discardPersonaSession(state, 'coder:opencode', discarded, update, onSessionDiscard);

    expect(onSessionDiscard.mock.calls).toEqual(notified ? [['coder:opencode', discarded]] : []);
    expect(update.mock.calls).toEqual(cleared ? [['coder:opencode', undefined]] : []);
  });
});

describe('invalidateExpectedPersonaSession', () => {
  it.each([
    ['reused session', makeState('session-old'), makeResponse('session-old'), 'session-old'],
    ['new response session', makeState('session-new'), makeResponse('session-new'), undefined],
    ['response without session id', makeState('session-old'), makeResponse(), 'session-old'],
  ])('deletes the matching mapping for %s', (_name, state, response, requestSessionId) => {
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) state.personaSessions.delete(key);
    });

    invalidateExpectedPersonaSession(state, 'coder:opencode', response, requestSessionId, updatePersonaSession);

    expect(updatePersonaSession).toHaveBeenCalledWith('coder:opencode', undefined);
    expect(state.personaSessions.has('coder:opencode')).toBe(false);
  });

  it('keeps a mapping updated by a parallel sibling', () => {
    const state = makeState('session-newer');
    const updatePersonaSession = vi.fn();

    invalidateExpectedPersonaSession(state, 'coder:opencode', makeResponse('session-old'), 'session-old', updatePersonaSession);

    expect(updatePersonaSession).not.toHaveBeenCalled();
    expect(state.personaSessions.get('coder:opencode')).toBe('session-newer');
  });

  it('does not use the new-session sentinel as an expected session id', () => {
    const state = makeState('new');
    const updatePersonaSession = vi.fn();

    invalidateExpectedPersonaSession(state, 'coder:opencode', makeResponse(), 'new', updatePersonaSession);

    expect(updatePersonaSession).not.toHaveBeenCalled();
  });

  it('clears only the compacted session when a parallel sibling has not replaced it', () => {
    const state = makeState('session-old');
    const updatePersonaSession = vi.fn((key: string, sessionId: string | undefined) => {
      if (sessionId === undefined) state.personaSessions.delete(key);
    });

    invalidatePersonaSessionIfExpected(state, 'coder:opencode', 'session-old', updatePersonaSession);

    expect(updatePersonaSession).toHaveBeenCalledWith('coder:opencode', undefined);
    expect(state.personaSessions.has('coder:opencode')).toBe(false);
  });

  it('keeps a newer parallel sibling session during compact failure invalidation', () => {
    const state = makeState('session-newer');
    const updatePersonaSession = vi.fn();

    invalidatePersonaSessionIfExpected(state, 'coder:opencode', 'session-old', updatePersonaSession);

    expect(updatePersonaSession).not.toHaveBeenCalled();
    expect(state.personaSessions.get('coder:opencode')).toBe('session-newer');
  });
});

describe('withoutExpectedPersonaSession', () => {
  it.each([
    { stored: 'old-session', expected: 'old-session', remaining: undefined },
    { stored: 'newer-session', expected: 'old-session', remaining: 'newer-session' },
    { stored: 'old-session', expected: undefined, remaining: 'old-session' },
    { stored: 'new', expected: 'new', remaining: 'new' },
  ])('excludes only the matching real session ($stored, $expected)', ({ stored, expected, remaining }) => {
    const sessions = new Map([['reviewer', stored], ['sibling', 'sibling-session']]);
    const restored = withoutExpectedPersonaSession(sessions, 'reviewer', expected);
    expect(restored.get('reviewer')).toBe(remaining);
    expect(restored.get('sibling')).toBe('sibling-session');
    expect(sessions.get('reviewer')).toBe(stored);
  });
});
