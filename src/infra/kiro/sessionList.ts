import { isAbsolute, resolve } from 'node:path';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';
import { toRecord } from '../structured-cli-output.js';
import { execKiro } from './process.js';
import type { KiroCallOptions } from './types.js';

const log = createLogger('kiro-session-list');

const LIST_SESSIONS_TIMEOUT_MS = 10_000;

export class KiroSessionVerificationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'KiroSessionVerificationError';
  }
}

/** V3 sessions are reported as `sess_<id>`; bare-UUID IDs belong to the V2 store. */
export const KIRO_V3_SESSION_ID_PATTERN = /^sess_[A-Za-z0-9._:-]+$/;

export const KIRO_V2_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isKiroV3SessionId(sessionId: string): boolean {
  return KIRO_V3_SESSION_ID_PATTERN.test(sessionId);
}

export function isKiroV2SessionId(sessionId: string): boolean {
  return KIRO_V2_SESSION_ID_PATTERN.test(sessionId);
}

export interface KiroListedSession {
  sessionId: string;
  /** Session store the entry lives in; V3 sessions report `source: "v3"`. */
  source?: string;
  /** Workspace the envelope belongs to; absent when the CLI omits it. */
  cwd?: string;
}

/**
 * Parses `kiro-cli chat --list-sessions --format json` stdout. The command emits
 * one envelope `{ cwd, sessions, complete }` per workspace; each session keeps
 * its envelope's cwd so callers can scope entries to their own workspace.
 */
function parseKiroSessionList(output: string): KiroListedSession[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const sessions: KiroListedSession[] = [];
  for (const envelope of parsed) {
    const env = toRecord(envelope);
    const list = env?.sessions;
    if (!Array.isArray(list)) {
      return undefined;
    }
    const envelopeCwd = env?.cwd;
    for (const entry of list) {
      const session = toRecord(entry);
      const sessionId = session?.sessionId;
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return undefined;
      }
      const source = session?.source;
      sessions.push({
        sessionId,
        source: typeof source === 'string' ? source : undefined,
        cwd: typeof envelopeCwd === 'string' && envelopeCwd.length > 0 ? envelopeCwd : undefined,
      });
    }
  }
  return sessions;
}

/** Sessions that Kiro explicitly attributes to the current workspace. */
function filterKiroSessionsByCwd(
  sessions: KiroListedSession[],
  cwd: string,
): KiroListedSession[] {
  const target = resolve(cwd);
  return sessions.filter(
    (session) => session.cwd !== undefined && isAbsolute(session.cwd) && resolve(session.cwd) === target,
  );
}

async function readKiroSessions(options: KiroCallOptions): Promise<{ cwd: string; sessions: KiroListedSession[] }> {
  if (options.abortSignal?.aborted) {
    throw new Error('Kiro session lookup aborted');
  }

  const controller = new AbortController();
  const timeoutError = new Error('kiro-cli session listing timed out.');
  const timer = setTimeout(() => controller.abort(timeoutError), LIST_SESSIONS_TIMEOUT_MS);
  timer.unref?.();

  const parentAbortHandler = (): void => controller.abort();
  options.abortSignal?.addEventListener('abort', parentAbortHandler, { once: true });

  try {
    const { cwd, stdout } = await execKiro(['chat', '--list-sessions', '--format', 'json'], {
      ...options,
      abortSignal: controller.signal,
    });
    // Only this workspace's sessions may be resumed; a foreign `sess_*` would
    // restart in a different project under --resume-id.
    const sessions = parseKiroSessionList(stdout);
    if (sessions === undefined) {
      throw new Error('kiro-cli returned an invalid session list.');
    }
    return { cwd, sessions: filterKiroSessionsByCwd(sessions, cwd) };
  } catch (error) {
    throw controller.signal.reason === timeoutError ? timeoutError : error;
  } finally {
    clearTimeout(timer);
    options.abortSignal?.removeEventListener('abort', parentAbortHandler);
  }
}

/** Returns undefined if the session listing failed, leaving existence unknown. */
export async function listKiroSessions(options: KiroCallOptions): Promise<KiroListedSession[] | undefined> {
  try {
    return (await readKiroSessions(options)).sessions;
  } catch (rawError) {
    log.debug('kiro-cli --list-sessions failed', { error: getErrorMessage(rawError) });
    return undefined;
  }
}

export async function requireKiroSessionInWorkspace(options: KiroCallOptions, sessionId: string): Promise<string> {
  const { cwd, sessions } = await readKiroSessions(options).catch((cause: unknown) => {
    throw new KiroSessionVerificationError('Kiro session lookup failed. Retry the turn.', { cause });
  });
  // --resume-id can select a session from another workspace.
  if (!sessions.some((session) => session.sessionId === sessionId && session.source === 'v3')) {
    throw new KiroSessionVerificationError('Cannot resume this Kiro session because it could not be verified in the current workspace. Start a new session.');
  }
  return cwd;
}
