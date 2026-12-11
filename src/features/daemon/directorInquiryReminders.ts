import { createHash } from 'node:crypto';
import type { DirectorInquiryReminderEvent } from '../../core/daemon/events.js';
import type { InquiryNotice } from '../../core/daemon/messages.js';
import type { DaemonIngress } from '../../core/daemon/ports.js';
import { conversationId } from '../../infra/conversations/identity.js';
import type { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import type { FileEventStore } from '../../infra/daemon/eventStore.js';
import type { WatchRecordStore } from './watchers/observations.js';

const director = conversationId({ kind: 'daemon' });

export class DirectorInquiryReminders {
  constructor(private readonly records: WatchRecordStore,
    private readonly events: Pick<FileEventStore, 'directorInquiryReminderStatus'>,
    private readonly ingress: Pick<DaemonIngress, 'accept'>,
    private readonly managers: Pick<DirectorManagerStateStore, 'isFired'>,
    private readonly now: () => number = Date.now) {}

  async observe({ conversationId: managerId, target, question }: InquiryNotice): Promise<void> {
    if (question.status !== 'pending' || question.recipient !== 'human') return;
    const event: DirectorInquiryReminderEvent = { kind: 'director_inquiry_reminder', managerId, questionId: question.id,
      ...(target.goalId === null ? {} : { goal: { repositoryDirectory: target.repositoryDirectory, goalId: target.goalId } }) };
    const scope = event.goal === undefined ? [director, event]
      : [director, 'goal', event.goal.repositoryDirectory, event.goal.goalId, question.id];
    const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    let record = await this.records.read(key);
    if (record?.active === false) return;
    const now = this.now();
    if (record?.accepted) {
      if (record.input === null) throw new Error('Missing Director inquiry reminder event');
      const status = await this.events.directorInquiryReminderStatus(record.input.eventId);
      if (status === 'pending') return;
      if (status === 'delivered') {
        await this.records.write(key, { ...record, active: false });
        return;
      }
      const delay = Math.min(5_000 * 2 ** record.episode, 60_000);
      if (now < Date.parse(record.input.occurredAt) + delay) return;
    }
    if (await this.managers.isFired(managerId)) return;
    if (record === undefined || record.accepted) {
      const episode = (record?.episode ?? 0) + 1;
      const id = 'inquiry-reminder-' + key + '-' + episode;
      record = { episode, active: true, accepted: false, input: {
        eventId: id, requestId: id, conversationId: director, source: 'watcher', occurredAt: new Date(now).toISOString(), event,
      } };
      await this.records.write(key, record);
    }
    if (record.input === null) throw new Error('Missing Director inquiry reminder event');
    const accepted = await this.ingress.accept(record.input);
    if (accepted.kind === 'rejected') throw new Error('Director inquiry reminder admission rejected: ' + accepted.reason);
    await this.records.write(key, { ...record, accepted: true });
  }
}
