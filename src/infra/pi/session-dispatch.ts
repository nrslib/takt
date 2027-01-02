import { AsyncLocalStorage } from 'node:async_hooks';
import { SessionDiscardedBeforeDispatch, type SessionDispatchGuard } from '../../shared/types/session-dispatch.js';

class PiSessionDispatch {
  sent = false;
  discarded?: SessionDiscardedBeforeDispatch;

  constructor(private readonly guard: SessionDispatchGuard, private readonly sessionId: string | undefined) {}

  validate(): void {
    if (this.discarded !== undefined) throw this.discarded;
    try {
      this.guard.validate(this.sessionId);
    } catch (error) {
      if (error instanceof SessionDiscardedBeforeDispatch) this.discarded = error;
      throw error;
    }
  }

  markDispatched(): void {
    this.sent = true;
    this.guard.markDispatched();
  }

  forCacheRefresh(): PiSessionDispatch {
    return new PiSessionDispatch({
      validate: (sessionId) => this.guard.validate(sessionId),
      markDispatched: () => {},
    }, this.sessionId);
  }
}

const dispatches = new AsyncLocalStorage<PiSessionDispatch>();
const guardedFetches = new WeakMap<typeof globalThis.fetch, typeof globalThis.fetch>();

/** Imported by the managed Pi transport at the actual send. */
export function currentPiSessionDispatch(): Pick<PiSessionDispatch, 'validate' | 'markDispatched' | 'discarded'> | undefined {
  return dispatches.getStore();
}

export function isPiSessionDiscarded(error: unknown): boolean {
  const discarded = dispatches.getStore()?.discarded;
  if (discarded === undefined) return false;
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (error === discarded) return true;
    seen.add(error);
    error = error.cause;
  }
  return false;
}

export function wrapPiDispatchFetch(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  const cached = guardedFetches.get(fetch);
  if (cached !== undefined) return cached;
  // Pi can cache HTTP clients by fetch identity. Read the dispatch state at
  // send time so a cached client never retains a previous call's guard.
  const guarded: typeof globalThis.fetch = (...args) => {
    const dispatch = currentPiSessionDispatch();
    dispatch?.validate();
    const response = fetch(...args);
    dispatch?.markDispatched();
    return response;
  };
  guardedFetches.set(fetch, guarded);
  return guarded;
}

/** Legacy GenAI sends authentication requests separately from model generation. */
export function fetchPiGoogleGeneration(fetch: typeof globalThis.fetch, url: string, init: RequestInit): Promise<Response> {
  const generation = new URL(url).pathname.endsWith(':streamGenerateContent');
  return (generation ? wrapPiDispatchFetch(fetch) : fetch)(url, init);
}

export function runPiCacheRefresh<T>(run: () => Promise<T>): Promise<T> {
  const dispatch = dispatches.getStore();
  return dispatch === undefined ? run() : dispatches.run(dispatch.forCacheRefresh(), run);
}

export async function runWithPiSessionDispatch<T>(
  guard: SessionDispatchGuard | undefined,
  sessionId: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (guard === undefined) return run();
  const dispatch = new PiSessionDispatch(guard, sessionId);
  return dispatches.run(dispatch, async () => run()).finally(() => {
    // The SDK reports this exception as a stream error. Recover only when it did
    // not send a request, so a completed attempt is never replayed.
    if (!dispatch.sent && dispatch.discarded !== undefined) throw dispatch.discarded;
  });
}
