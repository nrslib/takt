import { z } from 'zod/v4';

export const preparedNoticeId = z.string().regex(/^prepared-pr-[a-f0-9]{64}$/u);
const opaqueGoalId = z.string().regex(/^[a-f0-9]{64}$/u);
const title = z.string().min(1).max(160);
const attachmentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('goal'), id: opaqueGoalId, title }).strict(),
  z.object({ kind: z.literal('proposal'), id: z.uuid(), title, revision: z.number().int().positive().safe() }).strict(),
  z.object({ kind: z.literal('notice'), id: preparedNoticeId, title }).strict(),
]);
export type MessageAttachment = z.infer<typeof attachmentSchema>;

const ATTACHMENT_PREFIX = 'TAKT conversation attachment: ';
const LITERAL_PREFIX = `${ATTACHMENT_PREFIX}null\n\n\n`;
export const GOAL_DISCUSSION = 'ゴールに関する相談です。対象のゴールを参照して回答してください。';
const legacyGoalSchema = z.object({ goalId: z.string().min(1), repositoryDirectory: z.string().min(1),
  managerId: z.string().regex(/^manager-[a-f0-9]{64}$/u) }).strict();
export type LegacyGoalReference = z.infer<typeof legacyGoalSchema>;

function parseLine(line: string): unknown {
  try { return JSON.parse(line); }
  catch { return undefined; }
}

export function messageWithAttachment(text: string, attachment: MessageAttachment, context: Readonly<Record<string, string>>): string {
  return `${ATTACHMENT_PREFIX}${JSON.stringify(attachmentSchema.parse(attachment))}\n${JSON.stringify(context)}\n\n${text}`;
}

export function plainConversationMessage(text: string): string {
  return text.startsWith(ATTACHMENT_PREFIX) || text.startsWith(`${GOAL_DISCUSSION}\n`)
    ? `${LITERAL_PREFIX}${text}` : text;
}

export function literalConversationMessage(message: string): string {
  return message.startsWith(LITERAL_PREFIX) ? message.slice(LITERAL_PREFIX.length) : message;
}

export function displayedConversationMessage(message: string): {
  text: string; attachment?: MessageAttachment; legacyGoal?: LegacyGoalReference;
} {
  const firstEnd = message.indexOf('\n');
  if (firstEnd < 0) return { text: message };
  const first = message.slice(0, firstEnd);
  if (first !== GOAL_DISCUSSION && !first.startsWith(ATTACHMENT_PREFIX)) return { text: message };
  const secondEnd = message.indexOf('\n', firstEnd + 1);
  if (secondEnd < 0 || message[secondEnd + 1] !== '\n') return { text: message };
  const text = message.slice(secondEnd + 2);
  if (first === GOAL_DISCUSSION) {
    const goal = legacyGoalSchema.safeParse(parseLine(message.slice(firstEnd + 1, secondEnd)));
    return goal.success ? { text, legacyGoal: goal.data } : { text: message };
  }
  const attachment = attachmentSchema.nullable().safeParse(parseLine(first.slice(ATTACHMENT_PREFIX.length)));
  return attachment.success ? { text, ...(attachment.data === null ? {} : { attachment: attachment.data }) } : { text: message };
}
