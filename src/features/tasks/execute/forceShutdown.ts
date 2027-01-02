import { stopSummaryCaptures } from '../../../infra/pr-summary/capture.js';
import { stopSummaryPublications } from '../../../infra/pr-summary/publication-lifecycle.js';
import { EXIT_SIGINT } from '../../../shared/exitCodes.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import { prepareSharedServerPoolForForcedShutdown } from '../../../infra/opencode/server-pool.js';

const log = createLogger('force-shutdown');
let forceExitPromise: Promise<void> | undefined;

export function forceExitAfterOpenCodeCleanup(): Promise<void> {
  if (forceExitPromise !== undefined) return forceExitPromise;

  forceExitPromise = (async () => {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const captureCleanup = stopSummaryCaptures();
    const publicationCleanup = stopSummaryPublications();
    try {
      const results = await Promise.allSettled([captureCleanup, publicationCleanup, Promise.race([
        prepareSharedServerPoolForForcedShutdown(),
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error('Forced cleanup exceeded 5000ms')), 5_000);
        }),
      ])]);
      const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason as unknown] : []);
      if (errors.length > 0) throw new AggregateError(errors, 'Forced cleanup did not finish successfully');
    } catch (error: unknown) {
      log.error('Failed to finish cleanup before forced exit', {
        error: sanitizeSensitiveText(getErrorMessage(error)),
      });
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
    }
    process.exit(EXIT_SIGINT);
  })();
  return forceExitPromise;
}
