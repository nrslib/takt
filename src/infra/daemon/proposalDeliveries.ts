import { createHash } from 'node:crypto';
import { opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { FileAsyncLock, type DaemonSaveAttempt } from './lock.js';
import { ensurePrivateDirectory, readEntirePrivateFile, writePrivateFile } from './privateFile.js';

const delivery = z.object({ key: z.string(), digest: z.string(), state: z.enum(['sending', 'completed', 'rejected']),
  timestamp: z.string().optional(), retryAt: z.number().finite().nonnegative().optional(), target: z.string().optional(), content: z.string().optional() }).strict();
const proposalBatch = z.object({ eventId: z.string(), target: z.string(), groups: z.array(z.array(z.string())) }).strict();
type SavedDelivery = z.infer<typeof delivery>;
interface LegacyDeliveryReference { key: string; path: string; target: string }

export type ProposalDeliveryStart =
  | { state: 'started'; key: string; target: string; content: string }
  | { state: 'completed' }
  | { state: 'uncertain' }
  | { state: 'unreplayable' }
  | { state: 'deferred'; retryAt: number };

export class ProposalDeliveries {
  private readonly directory: string;
  private readonly batchDirectory: string;
  private readonly lock = new FileAsyncLock();
  private legacyIndex: Promise<Map<string, LegacyDeliveryReference[]>> | undefined;
  constructor(configDirectory: string) {
    this.directory = join(configDirectory, 'proposal-deliveries');
    this.batchDirectory = join(configDirectory, 'proposal-delivery-batches');
  }

  async prepareEvent(eventId: string, target: string, groups: string[][]): Promise<z.infer<typeof proposalBatch>> {
    const path = join(this.batchDirectory, `${createHash('sha256').update(eventId).digest('hex')}.json`);
    return this.lock.save([`${path}.lock`], { signal: new AbortController().signal, operation: 'proposal-batch' }, async (attempt) => {
      const raw = await readEntirePrivateFile(path);
      if (raw !== undefined) {
        const saved = proposalBatch.parse(JSON.parse(raw.toString('utf8')) as unknown);
        if (saved.eventId !== eventId) throw new Error('Proposal notification identity mismatch');
        return saved;
      }
      const saved = proposalBatch.parse({ eventId, target, groups });
      await attempt.write((signal) => writePrivateFile(path, JSON.stringify(saved), signal));
      return saved;
    });
  }

  async begin(key: string, content: string, target: string): Promise<ProposalDeliveryStart> {
    const digest = createHash('sha256').update(content).digest('hex');
    const path = this.path(key);
    return this.lock.save([`${path}.lock`], { signal: new AbortController().signal, operation: 'proposal-start' }, async (attempt) => {
      const raw = await readEntirePrivateFile(path);
      if (raw !== undefined) {
        const saved = delivery.parse(JSON.parse(raw.toString('utf8')) as unknown);
        if (saved.key !== key) throw new Error('Proposal delivery identity mismatch');
        return this.resume(saved, path, content, digest, attempt);
      }
      const legacy = await this.findLegacy(key);
      if (legacy !== undefined) return this.resume(legacy.saved, legacy.path, content, digest, attempt, legacy.target);
      await attempt.write((signal) => writePrivateFile(path, JSON.stringify({ key, digest, state: 'sending', target, content }), signal));
      return { state: 'started', key, target, content };
    });
  }

  private async resume(saved: SavedDelivery, path: string, content: string, digest: string, attempt: DaemonSaveAttempt,
    legacyTarget?: string): Promise<ProposalDeliveryStart> {
    if (saved.state === 'completed') return { state: 'completed' };
    if (saved.state === 'sending') return { state: 'uncertain' };
    if (saved.retryAt !== undefined && Date.now() < saved.retryAt) return { state: 'deferred', retryAt: saved.retryAt };
    const originalTarget = saved.target ?? legacyTarget;
    const originalContent = saved.content ?? (saved.digest === digest ? content : undefined);
    if (originalTarget === undefined || originalContent === undefined) return { state: 'unreplayable' };
    const record: SavedDelivery = { key: saved.key, digest: saved.digest, state: 'sending', target: originalTarget, content: originalContent };
    await attempt.write((signal) => writePrivateFile(path, JSON.stringify(record), signal));
    return { state: 'started', key: saved.key, target: originalTarget, content: originalContent };
  }

  private async findLegacy(key: string): Promise<{ saved: SavedDelivery; path: string; target: string } | undefined> {
    let identity: unknown;
    try { identity = JSON.parse(key) as unknown; } catch { return undefined; }
    if (!Array.isArray(identity) || identity.length !== 2 || typeof identity[0] !== 'string' || !Number.isSafeInteger(identity[1])) return undefined;
    const indexPromise = this.legacyIndex ?? (this.legacyIndex = this.readLegacyIndex());
    let index: Map<string, LegacyDeliveryReference[]>;
    try { index = await indexPromise; } catch (error) {
      if (this.legacyIndex === indexPromise) this.legacyIndex = undefined;
      throw error;
    }
    const references = index.get(JSON.stringify(identity)) ?? [];
    const candidates: Array<{ saved: SavedDelivery; path: string; target: string }> = [];
    for (const reference of references) {
      const raw = await readEntirePrivateFile(reference.path);
      if (raw === undefined) continue;
      const saved = delivery.parse(JSON.parse(raw.toString('utf8')) as unknown);
      if (saved.key === reference.key) candidates.push({ saved, path: reference.path, target: reference.target });
    }
    return candidates.find(({ saved }) => saved.state === 'completed')
      ?? candidates.find(({ saved }) => saved.state === 'sending')
      ?? candidates[0];
  }

  private async readLegacyIndex(): Promise<Map<string, LegacyDeliveryReference[]>> {
    await ensurePrivateDirectory(this.directory);
    const index = new Map<string, LegacyDeliveryReference[]>();
    for await (const entry of await opendir(this.directory)) {
      if (!entry.name.endsWith('.json')) continue;
      const path = join(this.directory, entry.name);
      const raw = await readEntirePrivateFile(path);
      if (raw === undefined) continue;
      let saved: SavedDelivery;
      try { saved = delivery.parse(JSON.parse(raw.toString('utf8')) as unknown); } catch { continue; }
      let identity: unknown;
      try { identity = JSON.parse(saved.key) as unknown; } catch { continue; }
      if (!Array.isArray(identity) || identity.length !== 3 || typeof identity[0] !== 'string'
        || typeof identity[1] !== 'string' || !Number.isSafeInteger(identity[2])) continue;
      const eventFragment = JSON.stringify([identity[0], identity[2]]);
      const references = index.get(eventFragment) ?? [];
      references.push({ key: saved.key, path, target: identity[1] });
      index.set(eventFragment, references);
    }
    return index;
  }

  async reject(key: string, rejection: { retryAt?: number }): Promise<void> {
    const path = this.path(key);
    await this.lock.save([`${path}.lock`], { signal: new AbortController().signal, operation: 'proposal-reject' }, async (attempt) => {
      const raw = await readEntirePrivateFile(path);
      if (raw === undefined) throw new Error('Proposal delivery was not started');
      const saved = delivery.parse(JSON.parse(raw.toString('utf8')) as unknown);
      if (saved.key !== key || saved.state !== 'sending') throw new Error('Proposal delivery is not sending');
      await attempt.write((signal) => writePrivateFile(path, JSON.stringify(delivery.parse({ ...saved, state: 'rejected', ...rejection })), signal));
    });
  }

  async complete(key: string, timestamp: string): Promise<void> {
    const path = this.path(key);
    await this.lock.save([`${path}.lock`], { signal: new AbortController().signal, operation: 'proposal-complete' }, async (attempt) => {
      const raw = await readEntirePrivateFile(path);
      if (raw === undefined) throw new Error('Proposal delivery was not started');
      const saved = delivery.parse(JSON.parse(raw.toString('utf8')) as unknown);
      if (saved.key !== key) throw new Error('Proposal delivery identity mismatch');
      await attempt.write((signal) => writePrivateFile(path, JSON.stringify({ ...saved, state: 'completed', timestamp }), signal));
    });
  }

  private path(key: string): string {
    return join(this.directory, `${createHash('sha256').update(key).digest('hex')}.json`);
  }
}
