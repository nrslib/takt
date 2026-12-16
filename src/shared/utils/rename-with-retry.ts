import { rename } from 'node:fs/promises';
import { delay } from './delay.js';

const WINDOWS_RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200, 400] as const;
const WINDOWS_TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function isWindowsTransientRenameError(error: unknown): boolean {
  if (process.platform !== 'win32') return false;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && WINDOWS_TRANSIENT_RENAME_CODES.has(code);
}

/**
 * Publication guard: re-checks the target file and revision before each
 * publish attempt.
 */
export type PublicationGuard = () => Promise<void>;

/**
 * Rename a file or directory, retrying briefly on Windows when another
 * process momentarily holds the destination open (EPERM/EACCES/EBUSY).
 * `beforeAttempt` runs before every attempt, so a publication guard is
 * re-checked after each backoff instead of only once.
 */
export async function renameWithRetry(from: string, to: string, signal?: AbortSignal,
  beforeAttempt?: PublicationGuard): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    await beforeAttempt?.();
    signal?.throwIfAborted();
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const retryDelay = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt];
      if (!isWindowsTransientRenameError(error) || retryDelay === undefined) throw error;
      await delay(retryDelay);
    }
  }
}
