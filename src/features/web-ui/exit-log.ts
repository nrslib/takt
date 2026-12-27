import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getSystemErrorMap, types } from 'node:util';
import { getGlobalLogsDir } from '../../infra/config/paths.js';

export type WebUiExitEvent =
  | { readonly reason: 'stop-request' }
  | { readonly reason: 'signal'; readonly signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP' }
  | { readonly reason: NodeJS.UncaughtExceptionOrigin; readonly error: unknown };

const exceptionTypes = new Map<object, string>([
  [Error.prototype, 'Error'],
  [AggregateError.prototype, 'AggregateError'],
  [EvalError.prototype, 'EvalError'],
  [RangeError.prototype, 'RangeError'],
  [ReferenceError.prototype, 'ReferenceError'],
  [SyntaxError.prototype, 'SyntaxError'],
  [TypeError.prototype, 'TypeError'],
  [URIError.prototype, 'URIError'],
]);

const systemErrorCodes = new Set(Array.from(getSystemErrorMap().values(), ([code]) => code));

function getExceptionDetails(error: unknown) {
  // A proxy can trap descriptor or prototype lookups. Neither lookup is needed for non-errors.
  if (!types.isNativeError(error)) return {};

  const code = Object.getOwnPropertyDescriptor(error, 'code');
  const value: unknown = code !== undefined && Object.hasOwn(code, 'value') ? code.value : undefined;
  return {
    exceptionType: exceptionTypes.get(Object.getPrototypeOf(error)),
    errorCode: typeof value === 'string' && systemErrorCodes.has(value) ? value : undefined,
  };
}

export function createWebUiExitLogger(configDirectory: string): (event: WebUiExitEvent) => void {
  const directory = getGlobalLogsDir(configDirectory);
  const path = join(directory, 'web-ui-exit.jsonl');
  const flags = constants.O_RDWR | constants.O_APPEND | constants.O_CREAT
    | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);

  return (event) => {
    // A fatal exception may end the process before asynchronous writes complete.
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const descriptor = openSync(path, flags, 0o600);
      try {
        const stats = fstatSync(descriptor);
        if (!stats.isFile()) return;
        const lastByte = Buffer.alloc(1);
        // Keep even an interrupted record intact while separating the next one.
        const needsNewline = stats.size > 0
          && readSync(descriptor, lastByte, 0, 1, stats.size - 1) === 1
          && lastByte[0] !== 0x0a;
        const record = {
          timestamp: new Date().toISOString(),
          pid: process.pid,
          reason: event.reason,
          ...(event.reason === 'signal' ? { signal: event.signal } : {}),
          ...('error' in event ? getExceptionDetails(event.error) : {}),
        };
        writeFileSync(descriptor, `${needsNewline ? '\n' : ''}${JSON.stringify(record)}\n`);
      } finally {
        closeSync(descriptor);
      }
    } catch {
      // An unavailable diagnostic file must not interrupt shutdown.
    }
  };
}
