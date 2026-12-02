import { basename } from 'node:path';
import { z } from 'zod/v4';
import { managerResultOperationId, type DirectorNotificationSubject } from '../../infra/daemon/notifications.js';

type NotificationTarget = NonNullable<DirectorNotificationSubject['target']>;

export const DirectorNoticeAttributionSchema = z.union([
  z.object({ author: z.literal('system') }).strict(),
  z.object({ author: z.enum(['director', 'manager']), context: z.string(), prefixLength: z.number().int().positive() }).strict(),
  z.object({ author: z.enum(['director', 'manager']) }).strict(),
]);

export type DirectorNoticeAttribution = z.infer<typeof DirectorNoticeAttributionSchema>;

export function directorNotificationTargetPrefix(target: NotificationTarget): string {
  return 'goalId' in target ? `${target.cwd} (${target.goalId}): ` : `${target.managerId} (${target.inquiryId}): `;
}

export function directorNoticeAttribution(notice: {
  id: string; message: string; conversationId?: string; turnOperationId?: string; subject?: DirectorNotificationSubject;
}): DirectorNoticeAttribution {
  const target = notice.subject?.target;
  if (target !== undefined) {
    const prefix = directorNotificationTargetPrefix(target);
    if (notice.message.startsWith(prefix)) {
      return { author: 'director', context: 'goalId' in target ? basename(target.cwd) : target.inquiryId.slice(0, 8), prefixLength: prefix.length };
    }
  }
  const operationId = managerResultOperationId(notice.id);
  if (operationId !== undefined && notice.turnOperationId === undefined) {
    const separator = ` (${operationId}): `;
    const sourceEnd = notice.message.indexOf(separator);
    const manager = /^manager-([a-f0-9]{64})$/u.exec(notice.message.slice(0, sourceEnd));
    if (sourceEnd >= 0 && manager !== null) {
      return { author: 'manager', context: manager[1]!.slice(0, 8), prefixLength: sourceEnd + separator.length };
    }
    return { author: 'manager' };
  }
  return notice.turnOperationId === undefined && notice.conversationId !== undefined ? { author: 'system' } : { author: 'director' };
}
