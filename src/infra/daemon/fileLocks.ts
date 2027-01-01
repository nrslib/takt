import { FileAsyncLock, type FileLockContentionOptions, type MeasureSaveWrite } from './lock.js';
import type { DiagnosticWriter } from './diagnostics.js';

export interface FileLockOptions extends FileLockContentionOptions {
  daemonSave?: true;
  diagnosticWriter?: DiagnosticWriter;
}

const orderedPaths = (paths: readonly string[]): string[] => [...new Set(paths)].sort();

export function acquireFileLocksForSave(paths: readonly string[], signal: AbortSignal) {
  return new FileAsyncLock().acquireForSave(orderedPaths(paths), { signal, operation: 'file-locks' });
}

async function acquireFileLocks(paths: readonly string[], signal: AbortSignal, options?: FileLockOptions): Promise<() => Promise<void>> {
  const releases: Array<() => Promise<void>> = [];
  const release = async () => {
    const failures: unknown[] = [];
    for (const unlock of [...releases].reverse()) {
      try { await unlock(); } catch (error) { failures.push(error); }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'File lock cleanup failed');
  };
  try {
    for (const path of orderedPaths(paths)) {
      signal.throwIfAborted();
      releases.push(await new FileAsyncLock().acquire(path, { signal, timeoutMs: 5000, ...options }));
    }
    signal.throwIfAborted();
    return release;
  } catch (error) {
    try { await release(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'File lock acquisition and cleanup failed'); }
    throw error;
  }
}

export async function withFileLocks<T>(paths: readonly string[], signal: AbortSignal, action: (measureWrite: MeasureSaveWrite) => Promise<T>,
  options?: FileLockOptions): Promise<T> {
  if (options?.daemonSave === true) {
    return new FileAsyncLock().save(orderedPaths(paths), { ...options, signal, operation: 'file-locks', acquisitionOnly: true }, ({ measureWrite }) => {
      signal.throwIfAborted();
      return action(measureWrite);
    });
  }
  const release = await acquireFileLocks(paths, signal, options);
  const failures: unknown[] = [];
  let value!: T;
  try { signal.throwIfAborted(); value = await action((write) => write()); } catch (error) { failures.push(error); }
  try { await release(); } catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'File lock operation and cleanup failed');
  return value;
}
