import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod/v4';
import type { EventInput } from './events.js';

const prefix = 'director-web:';
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
export const WebOperationSchema = z.object({ id: z.uuid(), fingerprint }).strict();
export class WebOperationConflictError extends Error {}

export type WebOperation = z.infer<typeof WebOperationSchema>;

export function webOperationRequestId(operation: WebOperation): string {
  return `${prefix}${operation.id.toLowerCase()}:${operation.fingerprint}`;
}

export function isWebOperationRequestId(requestId: string): boolean {
  return requestId.startsWith(prefix);
}

export function webOperationKey(id: string): string {
  return `${prefix}${id.toLowerCase()}`;
}

export function webOperationEventId(id: string): string {
  const bytes = createHash('sha256').update(webOperationKey(id)).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function webOperationEventIdFromRequest(requestId: string): string | undefined {
  if (!isWebOperationRequestId(requestId)) return undefined;
  const id = requestId.slice(prefix.length, requestId.lastIndexOf(':'));
  return webOperationEventId(WebOperationSchema.shape.id.parse(id));
}

export function eventRequestKey({ conversationId, requestId }: Pick<EventInput, 'conversationId' | 'requestId'>): string {
  // A goal may change Manager after submission. Its Web operation must still have one identity.
  return isWebOperationRequestId(requestId)
    ? requestId.slice(0, requestId.lastIndexOf(':'))
    : JSON.stringify([conversationId, requestId]);
}

export function conflictsWithWebOperation(stored: EventInput, input: EventInput): boolean {
  return (isWebOperationRequestId(stored.requestId) || isWebOperationRequestId(input.requestId))
    && (stored.requestId !== input.requestId || stored.conversationId !== input.conversationId
      || stored.source !== input.source || !isDeepStrictEqual(stored.event, input.event));
}
