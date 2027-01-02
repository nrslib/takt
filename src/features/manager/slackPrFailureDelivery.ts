import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { FileAsyncLock } from '../../infra/daemon/lock.js';
import { PrivateFileCapacityError, readPrivateFile, writePrivateFile } from '../../infra/daemon/privateFile.js';
import { sendSlackNotification, sendSlackNotificationWithStatus } from '../../shared/utils/slackWebhook.js';
import { createLogger } from '../../shared/utils/debug.js';
import { getErrorMessage } from '../../shared/utils/error.js';

const receiptSchema = z.object({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/u).nullable() }).strict();
const lock = new FileAsyncLock();
const log = createLogger('manager-slack-pr-failure');

async function readReceipt(path: string): Promise<string | null | undefined> {
  let content: Buffer | undefined;
  try { content = await readPrivateFile(path, 4096); }
  catch (error) {
    if (error instanceof PrivateFileCapacityError) return undefined;
    throw error;
  }
  if (content === undefined) return null;
  try {
    const receipt = receiptSchema.safeParse(JSON.parse(content.toString('utf8')) as unknown);
    return receipt.success ? receipt.data.fingerprint : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export async function deliverSlackPrState(cwd: string, goalId: string, webhookUrl: string,
  failure: { fingerprint: string; message: string } | null, signal: AbortSignal = new AbortController().signal): Promise<void> {
  const key = createHash('sha256').update(JSON.stringify([goalId, webhookUrl])).digest('hex');
  const path = join(cwd, '.takt', 'manager-slack', `${key}.json`);
  let attempted = false;
  try {
    await lock.exclusiveWithAcquisitionTimeout(`${path}.lock`, async (measureWrite) => {
      const last = await readReceipt(path);
      signal.throwIfAborted();
      const saveReceipt = (fingerprint: string | null) => {
        const content = JSON.stringify({ fingerprint });
        return measureWrite(() => writePrivateFile(path, content));
      };
      if (last === undefined) log.error('Repairing invalid Slack PR failure receipt', { goalId });
      if (failure === null) {
        if (last !== null) await saveReceipt(null);
        return;
      }
      if (last === failure.fingerprint) return;
      // Invalidate the previous failure before a different one is attempted, even if Slack is unavailable.
      if (last !== null) await saveReceipt(null);
      attempted = true;
      if (await sendSlackNotificationWithStatus(webhookUrl, failure.message, signal)) {
        await saveReceipt(failure.fingerprint);
      }
    }, { signal, timeoutMs: 12_000 });
  } catch (error) {
    if (signal.aborted) return;
    log.error('Could not record Slack PR failure delivery', { goalId, error: getErrorMessage(error) });
    if (!attempted && failure !== null) await sendSlackNotification(webhookUrl, failure.message, signal);
  }
}
