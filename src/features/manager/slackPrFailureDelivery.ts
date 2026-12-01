import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { FileAsyncLock } from '../../infra/daemon/lock.js';
import { readPrivateFile, writePrivateFile } from '../../infra/daemon/privateFile.js';
import { sendSlackNotification } from '../../shared/utils/slackWebhook.js';
import { createLogger } from '../../shared/utils/debug.js';
import { getErrorMessage } from '../../shared/utils/error.js';

const receiptSchema = z.object({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/u).nullable() }).strict();
const lock = new FileAsyncLock();
const log = createLogger('manager-slack-pr-failure');

export async function deliverSlackPrState(cwd: string, goalId: string, webhookUrl: string,
  failure: { fingerprint: string; message: string } | null): Promise<void> {
  const key = createHash('sha256').update(JSON.stringify([goalId, webhookUrl])).digest('hex');
  const path = join(cwd, '.takt', 'manager-slack', `${key}.json`);
  let attempted = false;
  try {
    await lock.exclusiveWithAcquisitionTimeout(`${path}.lock`, async () => {
      const content = await readPrivateFile(path, 4096);
      const last = content === undefined ? null : receiptSchema.parse(JSON.parse(content.toString('utf8')) as unknown).fingerprint;
      if (failure === null) {
        if (last !== null) await writePrivateFile(path, JSON.stringify({ fingerprint: null }));
        return;
      }
      if (last === failure.fingerprint) return;
      // Invalidate the previous failure before a different one is attempted, even if Slack is unavailable.
      if (last !== null) await writePrivateFile(path, JSON.stringify({ fingerprint: null }));
      attempted = true;
      if (await sendSlackNotification(webhookUrl, failure.message)) {
        await writePrivateFile(path, JSON.stringify({ fingerprint: failure.fingerprint }));
      }
    }, { signal: new AbortController().signal, timeoutMs: 12_000 });
  } catch (error) {
    log.error('Could not record Slack PR failure delivery', { goalId, error: getErrorMessage(error) });
    if (!attempted && failure !== null) await sendSlackNotification(webhookUrl, failure.message);
  }
}
