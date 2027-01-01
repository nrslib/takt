import { z } from 'zod/v4';

export const CONVERSATION_PAGE_SIZE = 10;

export const ConversationHistoryCursorSchema = z.object({
  sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  reply: z.boolean(),
}).strict();
export type ConversationHistoryCursor = z.infer<typeof ConversationHistoryCursorSchema>;

export const WebConversationHistorySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('state') }).strict(),
  z.object({ kind: z.literal('page'), before: ConversationHistoryCursorSchema.optional() }).strict(),
]);
export type WebConversationHistory = z.infer<typeof WebConversationHistorySchema>;

export type HistoryPageStatus = 'preparing' | 'unavailable' | 'ready';
