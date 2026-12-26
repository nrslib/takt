import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { DaemonLogger } from './logger.js';

type DiagnosticLevel = 'info' | 'error';
export type DiagnosticWriter = (message: string) => Promise<void>;
let diagnosticLog: Partial<Record<DiagnosticLevel, DiagnosticWriter>> | undefined;

function diagnosticMessage(error: unknown): string {
  if (error instanceof AggregateError) return [error.message, ...error.errors.map(diagnosticMessage)].join('\n');
  return getErrorMessage(error);
}

export function installDaemonErrorLog(error: DiagnosticWriter, info?: DiagnosticWriter): () => void {
  const previous = diagnosticLog;
  diagnosticLog = { error, info };
  return () => { diagnosticLog = previous; };
}

export function openDaemonStorageDiagnostics(configDirectory: string): () => Promise<void> {
  const logger = new DaemonLogger(configDirectory);
  const previous = diagnosticLog;
  diagnosticLog = { ...previous, info: (message) => logger.write('info', message) };
  return async () => {
    diagnosticLog = previous;
    await closeStorageLogger(logger);
  };
}

async function closeStorageLogger(logger: DaemonLogger): Promise<void> {
  try { await logger.close(); }
  catch { process.stderr.write('Cannot flush daemon storage diagnostics\n'); }
}

export async function withDaemonStorageDiagnostics<T>(
  configDirectory: () => string, action: (write: DiagnosticWriter) => Promise<T>,
): Promise<T> {
  const configured = diagnosticLog?.info;
  let logger: DaemonLogger | undefined;
  const write = configured ?? ((message: string) => {
    logger ??= new DaemonLogger(configDirectory());
    return logger.write('info', message);
  });
  const writes: Promise<void>[] = [];
  try {
    return await action((message) => {
      const pending = Promise.resolve().then(() => write(message));
      writes.push(pending);
      return pending;
    });
  } finally {
    // A retry can report while waiting for the lock. Drain writes after the save releases it.
    await Promise.allSettled(writes);
    if (logger !== undefined) await closeStorageLogger(logger);
  }
}

export function reportDaemonError(error: unknown): void {
  const message = sanitizeSensitiveText(diagnosticMessage(error));
  process.stderr.write(`${message}\n`);
  writeDaemonDiagnostic('error', message);
}

export function writeDaemonDiagnostic(level: DiagnosticLevel, message: string, writer?: DiagnosticWriter): void {
  const writing = (writer ?? diagnosticLog?.[level])?.(message);
  if (writing !== undefined) void writing.catch((failure: unknown) => {
    process.stderr.write(`Cannot write daemon diagnostic: ${sanitizeSensitiveText(getErrorMessage(failure))}\n`);
  });
}
