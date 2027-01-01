import type { IoOptions } from '../../core/daemon/io.js';

export function ioScope(options: IoOptions): { signal: AbortSignal; deadline: DOMException; close(): void } {
  options.signal.throwIfAborted();
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0) throw new Error('Invalid I/O timeout');
  const timeout = new AbortController();
  const deadline = new DOMException('I/O deadline exceeded', 'TimeoutError');
  const timer = setTimeout(() => timeout.abort(deadline), options.timeoutMs);
  return { signal: AbortSignal.any([options.signal, timeout.signal]), deadline, close: () => clearTimeout(timer) };
}

export class DaemonStorageDeadlineError extends DOMException {
  constructor(deadline: DOMException) { super(deadline.message, deadline.name); }
}

/** The caller can retry the directory sync without publishing the file again. */
export class PublishedFileSyncError extends Error {
  constructor(cause: unknown) { super('Published file directory sync failed', { cause }); }
}

/** An EIO from a read outside the storage layer's save retry boundary. */
export class DaemonSettlementReadError extends Error {
  readonly code = 'EIO';
  constructor(cause: Error) { super(cause.message, { cause }); }
}

export async function readForSettlement<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EIO') throw new DaemonSettlementReadError(error);
    throw error;
  }
}

export function isDaemonStorageDeadlineExhausted(error: unknown): boolean {
  return error instanceof DaemonStorageDeadlineError
    || error instanceof AggregateError && error.errors.some(isDaemonStorageDeadlineExhausted);
}
