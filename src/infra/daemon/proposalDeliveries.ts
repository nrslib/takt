import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { FileAsyncLock } from './lock.js';
import { readEntirePrivateFile, writePrivateFile } from './privateFile.js';

const delivery = z.object({ key: z.string(), digest: z.string(), state: z.enum(['sending', 'completed', 'rejected']),
  timestamp: z.string().optional(), retryAt: z.number().finite().nonnegative().optional() }).strict();

export class ProposalDeliveries {
  private readonly directory: string;
  private readonly lock = new FileAsyncLock();
  constructor(configDirectory: string) { this.directory = join(configDirectory, 'proposal-deliveries'); }

  async begin(key: string, content: string): Promise<'started' | 'completed' | 'uncertain' | 'deferred'> {
    const digest = createHash('sha256').update(content).digest('hex');
    const path = this.path(key);
    return this.lock.exclusive(`${path}.lock`, async () => {
      const raw = await readEntirePrivateFile(path);
      if (raw !== undefined) {
        const saved = delivery.parse(JSON.parse(raw.toString('utf8')) as unknown);
        if (saved.key !== key || saved.digest !== digest) throw new Error('Proposal delivery identity reused');
        if (saved.state === 'completed') return 'completed';
        if (saved.state === 'sending') return 'uncertain';
        if (saved.retryAt !== undefined && Date.now() < saved.retryAt) return 'deferred';
      }
      await writePrivateFile(path, JSON.stringify({ key, digest, state: 'sending' }));
      return 'started';
    }, { signal: new AbortController().signal, timeoutMs: 5000 });
  }

  async reject(key: string, rejection: { retryAt?: number }): Promise<void> {
    const path = this.path(key);
    await this.lock.exclusive(`${path}.lock`, async () => {
      const raw = await readEntirePrivateFile(path);
      if (raw === undefined) throw new Error('Proposal delivery was not started');
      const saved = delivery.parse(JSON.parse(raw.toString('utf8')) as unknown);
      if (saved.key !== key || saved.state !== 'sending') throw new Error('Proposal delivery is not sending');
      await writePrivateFile(path, JSON.stringify(delivery.parse({ ...saved, state: 'rejected', ...rejection })));
    }, { signal: new AbortController().signal, timeoutMs: 5000 });
  }

  async complete(key: string, timestamp: string): Promise<void> {
    const path = this.path(key);
    await this.lock.exclusive(`${path}.lock`, async () => {
      const raw = await readEntirePrivateFile(path);
      if (raw === undefined) throw new Error('Proposal delivery was not started');
      const saved = delivery.parse(JSON.parse(raw.toString('utf8')) as unknown);
      if (saved.key !== key) throw new Error('Proposal delivery identity mismatch');
      await writePrivateFile(path, JSON.stringify({ ...saved, state: 'completed', timestamp }));
    }, { signal: new AbortController().signal, timeoutMs: 5000 });
  }

  private path(key: string): string {
    return join(this.directory, `${createHash('sha256').update(key).digest('hex')}.json`);
  }
}
