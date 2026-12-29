import type { AgentResponse, WorkflowState } from '../../models/types.js';

export type SessionDiscardCallback = (sessionKey: string, sessionId: string) => void;
export type SessionDiscardPredicate = (sessionKey: string, sessionId: string) => boolean;

export interface SessionDiscard {
  readonly sessionKey: string;
  readonly sessionId: string;
}

export function isConcreteSessionId(sessionId: string | undefined): sessionId is string {
  return sessionId !== undefined && sessionId !== 'new';
}

export function discardPersonaSession(
  state: WorkflowState,
  sessionKey: string,
  sessionId: string | undefined,
  updatePersonaSession: (sessionKey: string, sessionId: string | undefined) => void,
  onSessionDiscard: SessionDiscardCallback | undefined,
): void {
  if (!isConcreteSessionId(sessionId)) {
    return;
  }
  onSessionDiscard?.(sessionKey, sessionId);
  invalidatePersonaSessionIfExpected(state, sessionKey, sessionId, updatePersonaSession);
}

export function withoutExpectedPersonaSession(
  sessions: ReadonlyMap<string, string>,
  sessionKey: string,
  expectedSessionId: string | undefined,
): Map<string, string> {
  const remainingSessions = new Map(sessions);
  if (
    isConcreteSessionId(expectedSessionId)
    && remainingSessions.get(sessionKey) === expectedSessionId
  ) {
    remainingSessions.delete(sessionKey);
  }
  return remainingSessions;
}

export function invalidateExpectedPersonaSession(
  state: WorkflowState,
  sessionKey: string,
  response: AgentResponse,
  requestSessionId: string | undefined,
  updatePersonaSession: (persona: string, sessionId: string | undefined) => void,
): void {
  const expectedSessionId = response.sessionId ?? requestSessionId;
  invalidatePersonaSessionIfExpected(state, sessionKey, expectedSessionId, updatePersonaSession);
}

export function invalidatePersonaSessionIfExpected(
  state: WorkflowState,
  sessionKey: string,
  expectedSessionId: string | undefined,
  updatePersonaSession: (persona: string, sessionId: string | undefined) => void,
): void {
  if (!isConcreteSessionId(expectedSessionId)) {
    return;
  }
  if (state.personaSessions.get(sessionKey) === expectedSessionId) {
    updatePersonaSession(sessionKey, undefined);
  }
}
