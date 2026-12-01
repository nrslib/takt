import { z } from 'zod/v4';
import { conversationId } from '../../infra/conversations/identity.js';
import { FileEventStore } from '../../infra/daemon/eventStore.js';
import { DaemonNotifications, managerResultNotificationId, managerResultOperationId, type DirectorNotificationSubject } from '../../infra/daemon/notifications.js';
import { sliceUtf8, truncateUtf8 } from '../../shared/utils/utf8.js';
import { jsonResult, MCP_TEXT_PAGE_BYTES, pagedResult } from '../mcp/response.js';

const directorId = conversationId({ kind: 'daemon' });
const managerIdSchema = z.string().regex(/^manager-[a-f0-9]{64}$/);
const historyPage = { offset: z.number().int().safe().nonnegative().optional(), limit: z.number().int().min(1).max(50).optional() };
const textPage = {
  id: z.string().min(1).max(128),
  offset: z.number().int().safe().nonnegative().optional().describe('UTF-8 byte offset. Continue with nextOffset.'),
  maxBytes: z.number().int().min(4).max(MCP_TEXT_PAGE_BYTES).optional(),
};
const observedQuestionIds = z.object({ pendingQuestions: z.array(z.object({ id: z.uuid() })) });

export const listDirectorHistorySchema = z.object({
  kind: z.enum(['delegations', 'notifications']),
  ...historyPage,
  managerId: managerIdSchema.optional().describe('Filter the delegation history by manager.'),
  order: z.literal('newest_first').optional().describe('For delegations, return the newest accepted requests first.'),
  managerResultsOnly: z.boolean().optional().describe('For notifications, return only saved manager results.'),
}).strict().refine((input) => input.kind === 'delegations' ? input.managerResultsOnly === undefined : input.managerId === undefined && input.order === undefined,
  'managerId and order apply to delegations and managerResultsOnly applies to notifications');

export const getDirectorHistorySchema = z.object({
  kind: z.enum(['delegation', 'notification']),
  ...textPage,
  field: z.enum(['request', 'reply']).optional().describe('Delegation text to read (default request).'),
}).strict().refine((input) => input.kind === 'delegation' || input.field === undefined, 'field applies only to delegations');

type SavedNotification = NonNullable<Awaited<ReturnType<DaemonNotifications['read']>>>;

function isDirectorNotification(notice: SavedNotification): boolean {
  return notice.conversationId === undefined || notice.conversationId === directorId;
}

function notificationMetadata({ id, recordedAt, message, turnOperationId, subject }: SavedNotification) {
  return {
    id, recordedAt, messageBytes: Buffer.byteLength(message),
    turnOperationId: turnOperationId ?? null, managerResultOperationId: managerResultOperationId(id) ?? null,
    target: subject?.target ?? null,
  };
}

export class DirectorHistory {
  private readonly events: FileEventStore;
  private readonly notifications: DaemonNotifications;

  constructor(directory: string) {
    this.events = new FileEventStore(directory);
    this.notifications = new DaemonNotifications(directory);
  }

  async list(input: z.infer<typeof listDirectorHistorySchema>, signal: AbortSignal) {
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 25;
    if (input.kind === 'delegations') {
      const { entries, totalCount } = await this.events.readDirectorDelegations(offset, limit, input.managerId, signal, input.order);
      return pagedResult('delegations', entries, totalCount, offset);
    }
    const entries = [];
    for await (const notice of this.notifications.iterateHistory()) {
      signal.throwIfAborted();
      if (!isDirectorNotification(notice)) continue;
      const metadata = notificationMetadata(notice);
      if (input.managerResultsOnly === true && metadata.managerResultOperationId === null) continue;
      entries.push({ metadata: { ...metadata, preview: truncateUtf8(notice.message, 384).value }, savedAt: notice.savedAtNanoseconds });
    }
    entries.sort((left, right) => left.savedAt === right.savedAt ? left.metadata.id.localeCompare(right.metadata.id)
      : left.savedAt > right.savedAt ? -1 : 1);
    return pagedResult('notifications', entries.slice(offset, offset + limit).map(({ metadata }) => metadata), entries.length, offset);
  }

  async get(input: z.infer<typeof getDirectorHistorySchema>, signal: AbortSignal) {
    const offset = input.offset ?? 0;
    const maxBytes = input.maxBytes ?? MCP_TEXT_PAGE_BYTES;
    if (input.kind === 'delegation') {
      const entry = await this.events.readDirectorDelegation(input.id, signal);
      if (entry === undefined) throw new Error('No saved director delegation for this operation ID');
      const { request, reply, ...metadata } = entry;
      const field = input.field ?? 'request';
      const text = field === 'request' ? request : reply;
      const notification = field === 'reply' ? await this.notifications.read(managerResultNotificationId(entry.operationId)) : undefined;
      signal.throwIfAborted();
      return jsonResult({ ...metadata, field,
        ...(field === 'reply' ? { notificationId: notification !== undefined && isDirectorNotification(notification) ? notification.id : null } : {}),
        page: text === null ? null : sliceUtf8(text, offset, maxBytes) });
    }
    const notice = await this.notifications.read(input.id);
    signal.throwIfAborted();
    if (notice === undefined || !isDirectorNotification(notice)) throw new Error('No saved director notification for this ID');
    const { target, ...metadata } = notificationMetadata(notice);
    const scope = target === null ? await this.observedTarget(notice.turnOperationId, signal) : null;
    return jsonResult({ ...metadata, target: target ?? scope?.target ?? null,
      targetSource: target !== null ? 'notification' : scope === null ? null : 'watch_observation',
      observedPendingQuestionIds: scope?.questionIds ?? [], page: sliceUtf8(notice.message, offset, maxBytes) });
  }

  private async observedTarget(operationId: string | undefined, signal: AbortSignal) {
    if (operationId === undefined) return null;
    const observation = await this.events.readDirectorObservation(operationId, signal);
    if (observation === undefined || observation.goalId === null) return null;
    const target: NonNullable<DirectorNotificationSubject['target']> = {
      managerId: observation.managerConversationId, cwd: observation.repositoryDirectory, goalId: observation.goalId,
    };
    // Older notices saved no explicit target. The watch event identifies the observed goal and may carry its then-pending questions.
    let state: unknown;
    try { state = JSON.parse(observation.state); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const parsed = observedQuestionIds.safeParse(state);
    return { target, questionIds: parsed.success ? parsed.data.pendingQuestions.map(({ id }) => id) : [] };
  }
}
