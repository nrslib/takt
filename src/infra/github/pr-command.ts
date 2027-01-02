import { execFile } from 'node:child_process';
import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';
import { PR_STATUS_TIMEOUT_MS, PrStatusTimeoutError,
  type PrStatusFetchOptions } from '../../core/workflow/system/pr-execution-context.js';

interface PrCommandOptions extends PrStatusFetchOptions {
  readonly includeStdoutOnNonzeroExit?: true;
}

export async function runPrCommand(
  args: string[], cwd: string, options?: PrCommandOptions, maxBuffer = 1024 * 1024,
): Promise<string> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    let terminationError: unknown;
    const child = execFile('gh', args, { cwd, env: buildChildProcessEnv(), encoding: 'utf-8', maxBuffer }, (error, stdout, stderr) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (terminationError !== undefined) {
        reject(terminationError);
      } else if (error !== null) {
        const failedOutput = options?.includeStdoutOnNonzeroExit === true && typeof error.code === 'number'
          && error.signal === null ? { stdout } : {};
        reject(Object.assign(error, { stderr }, failedOutput));
      } else {
        resolve(stdout);
      }
    });
    // Wait for exit through the callback, including on cancellation.
    const terminate = (error: unknown) => {
      if (terminationError !== undefined) return;
      terminationError = error;
      child.kill('SIGKILL');
    };
    const abort = () => terminate(signal!.reason);
    const timer = setTimeout(() => terminate(new PrStatusTimeoutError()), options?.timeoutMs ?? PR_STATUS_TIMEOUT_MS);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
