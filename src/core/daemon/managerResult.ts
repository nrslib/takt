import { z } from 'zod/v4';
import { conversationId } from '../../infra/conversations/identity.js';
import type { AcceptedEvent } from './events.js';

export const ManagerDelegationRefSchema = z.object({
  managerId: z.string().min(1).max(128),
  operationId: z.string().min(1).max(128),
}).strict();
export type ManagerDelegationRef = z.infer<typeof ManagerDelegationRefSchema>;

export const ManagerResultEventSchema = ManagerDelegationRefSchema.extend({
  kind: z.literal('manager_result'),
  outcome: z.enum(['completed', 'failed', 'interrupted']),
});
export type ManagerResultEvent = z.infer<typeof ManagerResultEventSchema>;

const directorId = conversationId({ kind: 'daemon' });
export function isDirectorDelegation(event: AcceptedEvent): event is AcceptedEvent & { event: Extract<AcceptedEvent['event'], { kind: 'director_message' }> } {
  return event.source === 'director' && event.event.kind === 'director_message'
    && event.event.inquiryAnswer === undefined && event.event.directorConversationId === directorId && event.conversationId !== directorId;
}
