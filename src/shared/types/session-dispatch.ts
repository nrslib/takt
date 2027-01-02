/** A workflow discarded the session before the provider could send the request. */
export class SessionDiscardedBeforeDispatch extends Error {
  constructor(readonly sessionId: string) {
    super('The previous session was discarded before dispatch.');
    this.name = 'SessionDiscardedBeforeDispatch';
  }
}

export interface SessionDispatchGuard {
  validate(sessionId: string | undefined): void;
  markDispatched(): void;
}
