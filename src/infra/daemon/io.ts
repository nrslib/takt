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

export function isDaemonStorageDeadlineExhausted(error: unknown): boolean {
  return error instanceof DaemonStorageDeadlineError
    || error instanceof AggregateError && error.errors.some(isDaemonStorageDeadlineExhausted);
}
