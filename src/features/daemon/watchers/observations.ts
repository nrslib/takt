import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import type { EventInput, WatchObservation } from '../../../core/daemon/events.js';
import type { DaemonIngress } from '../../../core/daemon/ports.js';

const directorInquiryState = z.object({
  pendingInquiries: z.array(z.uuid()).optional(),
  pendingQuestions: z.array(z.object({ id: z.uuid() })).optional(),
});

function readDirectorInquiryState(state: string) {
  return directorInquiryState.parse(JSON.parse(state));
}

export interface WatchRecord {
  episode: number;
  active: boolean;
  input: EventInput | null;
  accepted: boolean;
  previouslyHumanInquiryIds?: string[];
}

/** B の非同期保存へ接続する。write は原子的・永続的に完了し、read は最後の write を返す。 */
export interface WatchRecordStore {
  read(key: string): Promise<WatchRecord | undefined>;
  write(key: string, record: WatchRecord): Promise<void>;
}

export interface WatchTarget {
  targetId: string;
  generation: string;
  conversationId: string;
}

export function watchKey(target: WatchTarget, kind: WatchObservation['kind']): string {
  const identity = [target.conversationId, target.targetId, target.generation, kind];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

/** 同じキーへの呼出しは観測ループが直列化する。受付前に入力自体を保存し、応答喪失でも同じ ID を再送する。 */
export class WatchObservations {
  constructor(
    private readonly records: WatchRecordStore,
    private readonly ingress: Pick<DaemonIngress, 'accept'>,
    private readonly now: () => number,
  ) {}

  async normal(target: WatchTarget, kind: WatchObservation['kind']): Promise<void> {
    const key = watchKey(target, kind);
    const record = await this.records.read(key);
    if (record?.active) await this.records.write(key, { episode: record.episode, active: false, input: null, accepted: false });
  }

  async abnormal(target: WatchTarget, observation: WatchObservation): Promise<void> {
    const key = watchKey(target, observation.kind);
    let record = await this.records.read(key);
    const previous = record?.input?.event;
    const prChanged = observation.kind === 'pr_changed' && previous?.kind === 'watch_observation'
      && previous.observation.kind === 'pr_changed' && previous.observation.state !== observation.state;
    const failureReasonChanged = observation.kind === 'watch_failed' && previous?.kind === 'watch_observation'
      && previous.observation.kind === 'watch_failed' && previous.observation.reason !== observation.reason;
    if (!record?.active || prChanged || failureReasonChanged) {
      const episode = record === undefined ? 1 : record.episode + 1;
      const id = `watch-${key}-${episode}`;
      record = { ...record, episode, active: true, accepted: false, input: {
        eventId: id, requestId: id, conversationId: target.conversationId, source: 'watcher',
        occurredAt: observation.observedAt, event: { kind: 'watch_observation', observation },
      } };
      await this.records.write(key, record);
    }
    if (record.accepted) return;
    if (record.input === null) throw new Error('Active watch record has no event');
    const admission = await this.ingress.accept(record.input);
    if (admission.kind === 'rejected') throw new Error(`Watch admission rejected: ${admission.reason}`);
    await this.records.write(key, { ...record, accepted: true });
  }

  /** settled が真の対象（完了・中止したゴール）は、初めて見たときは知らせず、状態だけ記録する。 */
  async changed(target: WatchTarget, observation: Extract<WatchObservation, { kind: 'director_state_changed' }>, settled = false): Promise<void> {
    const key = createHash('sha256').update(JSON.stringify([target.conversationId, target.targetId, observation.kind])).digest('hex');
    let record = await this.records.read(key);
    if (record !== undefined && !record.accepted) record = await this.acceptChange(key, record);
    const previous = record?.input?.event;
    const previousObservation = previous?.kind === 'watch_observation' && previous.observation.kind === 'director_state_changed'
      ? previous.observation : undefined;
    if (previousObservation?.generation !== observation.generation) {
      const current = readDirectorInquiryState(observation.state);
      const previousHuman = previousObservation === undefined ? undefined : readDirectorInquiryState(previousObservation.state).pendingInquiries;
      const observedHuman = new Set([...(previousHuman ?? []), ...(record?.previouslyHumanInquiryIds ?? [])]);
      const currentHuman = new Set(current.pendingInquiries);
      const newHumanInquiryIds = [...currentHuman].filter((id) => !observedHuman.has(id));
      // A route change can move a still-pending question to Director and back to the human.
      const previouslyHumanInquiryIds = current.pendingQuestions?.map(({ id }) => id)
        .filter((id) => observedHuman.has(id) && !currentHuman.has(id));
      const episode = (record?.episode ?? 0) + 1;
      const id = 'watch-' + key + '-' + episode;
      const quiet = record === undefined && settled;
      record = { episode, active: !quiet, accepted: quiet,
        ...(previouslyHumanInquiryIds?.length ? { previouslyHumanInquiryIds } : {}), input: {
        eventId: id, requestId: id, conversationId: target.conversationId, source: 'watcher',
        occurredAt: observation.observedAt, event: { kind: 'watch_observation', observation: {
          ...observation, ...(newHumanInquiryIds.length === 0 ? {} : { newHumanInquiryIds }),
        } },
      } };
      await this.records.write(key, record);
    }
    if (record === undefined) throw new Error('Missing state change event');
    if (!record.accepted) await this.acceptChange(key, record);
  }

  private async acceptChange(key: string, record: WatchRecord): Promise<WatchRecord> {
    if (record.input === null) throw new Error('Missing state change event');
    const admission = await this.ingress.accept(record.input);
    if (admission.kind === 'rejected') throw new Error('State change admission rejected: ' + admission.reason);
    const accepted = { ...record, accepted: true };
    await this.records.write(key, accepted);
    return accepted;
  }

  evidence(target: WatchTarget): { targetId: string; generation: string; observedAt: string } {
    return { targetId: target.targetId, generation: target.generation, observedAt: new Date(this.now()).toISOString() };
  }
}
