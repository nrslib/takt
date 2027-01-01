import { managerResultOperationId, type DaemonNotifications } from '../../infra/daemon/notifications.js';
import { directorReportFromNotice, type DirectorReport, type DirectorNoticeAttribution } from '../director/notificationDisplay.js';
import type { ConversationClientSnapshot } from '../manager/conversationIpcClient.js';

export async function readDirectorReports(snapshot: ConversationClientSnapshot, notifications: Pick<DaemonNotifications, 'read'>): Promise<ReadonlyMap<string, DirectorReport>> {
  const candidates = new Map<string, { message: string; attribution: DirectorNoticeAttribution | undefined }>();
  const turns = new Set<string>();
  for (const item of snapshot.items) {
    if (item.kind === 'turn_result') turns.add(item.operationId);
    if (item.kind !== 'display_event' || item.directorNotificationRecordedAt === undefined
      || !managerResultOperationId(item.event.id)) continue;
    if (item.directorNotice !== undefined && item.directorNotice.author !== 'director') continue;
    candidates.set(item.event.id, { message: item.event.message, attribution: item.directorNotice });
  }

  const reports = new Map<string, DirectorReport>();
  if (turns.size === 0) return reports;
  for (const [id, candidate] of candidates) {
    const notice = await notifications.read(id);
    if (notice === undefined) continue;
    const { turnOperationId } = notice;
    if (candidate.message !== notice.message || turnOperationId === undefined || !turns.has(turnOperationId)) continue;
    const report = directorReportFromNotice(notice, candidate.attribution);
    if (report !== undefined) reports.set(turnOperationId, report);
  }
  return reports;
}
