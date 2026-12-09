import { isAbsolute } from 'node:path';
import { z } from 'zod/v4';
import { GoalSummarySchema } from '../goals/schema.js';
import { conversationId } from './identity.js';
import { PROVIDER_TYPES } from '../../shared/types/provider.js';

const nonempty = z.string().min(1);
const repository = nonempty.refine(isAbsolute);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
// 連続投稿を受け止めつつ、逐次ターンの滞留と保存ごとの検証・書き直し量を制限する。
export const MAX_PENDING_MESSAGES = 32;
// 1件の長さは無制限なので、本文・付随情報・JSONのエスケープを含む保存量も制限する。
export const MAX_PENDING_MESSAGES_BYTES = 1024 * 1024;
export const ConversationIdSchema = z.string().regex(/^(manager|director)-[a-f0-9]{64}$/);
export const ManagerConversationAssignmentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('repository'), repositoryDirectory: repository }).strict(),
  z.object({ kind: z.literal('workspace'), workspaceId: z.uuid() }).strict(),
]);
export const ConversationAssignmentSchema = z.union([
  ManagerConversationAssignmentSchema, z.object({ kind: z.literal('daemon') }).strict(),
]);
export const ConversationActorSchema = z.object({ namespace: nonempty, id: nonempty }).strict();
export const DirectorMessageOriginSchema = z.enum(['director', 'human']);
export type DirectorMessageOrigin = z.infer<typeof DirectorMessageOriginSchema>;
const directorConversationId = ConversationIdSchema.refine((id) => id === conversationId({ kind: 'daemon' }));
export const ConversationAgentOverridesSchema = z.object({
  provider: z.enum(PROVIDER_TYPES).optional(), model: nonempty.optional(),
}).strict();
const PendingMessageSchema = z.object({
  operationId: z.uuid(), text: nonempty,
  speaker: ConversationActorSchema,
  directorConversationId: directorConversationId.optional(),
  agentOverrides: ConversationAgentOverridesSchema.optional(),
}).strict().refine((message) => (message.speaker.namespace === 'agent' && message.speaker.id === 'director')
  === (message.directorConversationId !== undefined), { message: 'Director message requires its source and speaker' });
export const PendingMessagesSchema = z.array(PendingMessageSchema).max(MAX_PENDING_MESSAGES)
  .refine((messages) => Buffer.byteLength(JSON.stringify(messages), 'utf8') <= MAX_PENDING_MESSAGES_BYTES,
    { message: 'Pending messages exceed storage capacity' });

export const PortBindingSchema = z.object({
  port: nonempty, key: nonempty, counterpart: ConversationActorSchema,
}).strict();
export const PendingSummarySchema = z.object({
  revision: revision.refine((value) => value > 0),
  managerId: z.string().regex(/^manager-[a-f0-9]{64}$/).optional(),
  repositoryDirectory: repository, summary: GoalSummarySchema,
}).strict();
export const ApprovalSchema = z.union([z.object({
  revision: revision.refine((value) => value > 0), goalId: z.uuid(),
  managerId: z.string().regex(/^manager-[a-f0-9]{64}$/).optional(),
  repositoryDirectory: repository, state: z.enum(['reserved', 'registered']),
}).strict(), z.object({
  state: z.literal('handed_off'), revision: revision.refine((value) => value > 0),
  operationId: nonempty, managerId: z.string().regex(/^manager-[a-f0-9]{64}$/),
  repositoryDirectory: repository,
}).strict()]);
export const RunningOperationSchema = z.object({
  operationId: z.uuid(),
  directorConversationId: directorConversationId.optional(),
  kind: z.enum(['message', 'approve_summary', 'dismiss_summary', 'verify_summary_quint', 'answer_question', 'pause_goal', 'resume_goal', 'abort_goal', 'delete_goal']),
  owner: z.object({
    pid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    identity: z.object({ startTime: nonempty }).strict(),
  }).strict(),
}).strict();
export const ConversationRecordSchema = z.object({
  schemaVersion: z.literal(1), id: ConversationIdSchema, agent: nonempty,
  assignment: ConversationAssignmentSchema,
  counterpart: ConversationActorSchema, lastSpeaker: ConversationActorSchema.nullable(),
  provider: nonempty, model: z.string().nullable(), sessionId: nonempty.nullable(),
  contextKey: nonempty.max(128).optional(),
  agentOverrides: ConversationAgentOverridesSchema.optional(),
  interruptedMessage: z.string().nullable().optional(),
  interruptedImageAttachmentIds: z.array(z.uuid()).optional(),
  sessionImageAttachmentIds: z.array(z.uuid()).optional(),
  bindings: z.array(PortBindingSchema), revision,
  pending: PendingSummarySchema.nullable(), approval: ApprovalSchema.nullable(),
  running: RunningOperationSchema.nullable(),
  // #1948 の保存済みキューを引き継ぐため、永続化フィールド名を維持する。
  // 上限導入前の既受付分も復元して処理するため、容量制限は新規受付に適用する。
  directorMessages: z.array(PendingMessageSchema).optional(),
}).strict().superRefine((record, ctx) => {
  const issue = (path: string, message: string): void => { ctx.addIssue({ code: 'custom', path: [path], message }); };
  if (record.agent !== (record.assignment.kind === 'daemon' ? 'director' : 'manager')) issue('agent', 'Agent does not match assignment');
  if (record.assignment.kind === 'daemon') {
    for (const field of ['pending', 'approval'] as const) {
      if (record[field] !== null && record[field].managerId === undefined) issue(field, 'Director proposal requires its manager');
    }
    if (record.running !== null && !['message', 'approve_summary', 'dismiss_summary', 'verify_summary_quint', 'answer_question'].includes(record.running.kind)) {
      issue('running', 'Director cannot hold manager goal operations');
    }
  }
  if (record.id !== conversationId(record.assignment)) issue('id', 'Conversation identity does not match assignment');
  if (record.assignment.kind === 'daemon' && (record.directorMessages?.some((message) => message.directorConversationId !== undefined)
    || record.running?.directorConversationId !== undefined)) {
    issue('directorMessages', 'Director messages require a manager conversation');
  }
  if (record.running?.directorConversationId !== undefined && (record.running.kind !== 'message'
    || record.lastSpeaker?.namespace !== 'agent' || record.lastSpeaker.id !== 'director')) issue('running', 'Director operation requires its speaker');
  const ids = new Set(record.running === null ? [] : [record.running.operationId]);
  for (const message of record.directorMessages ?? []) {
    if (ids.has(message.operationId)) issue('directorMessages', 'Duplicate director operation ID');
    ids.add(message.operationId);
  }
  if (record.pending !== null && record.pending.revision !== record.revision) issue('pending', 'Pending revision does not match conversation');
  if (record.assignment.kind === 'repository') {
    for (const field of ['pending', 'approval'] as const) {
      const value = record[field];
      if (value !== null && value.repositoryDirectory !== record.assignment.repositoryDirectory) issue(field, 'Repository does not match assignment');
    }
  }
  if (record.approval !== null) {
    if (record.approval.state === 'reserved') {
      if (record.pending === null || record.approval.revision !== record.pending.revision
        || record.approval.managerId !== record.pending.managerId
        || record.approval.repositoryDirectory !== record.pending.repositoryDirectory) issue('approval', 'Reservation requires its original pending proposal');
    } else if (record.approval.revision >= record.revision) issue('approval', 'Registered receipt must precede current revision');
  }
});

export type ConversationAssignment = z.infer<typeof ConversationAssignmentSchema>;
export type ConversationActor = z.infer<typeof ConversationActorSchema>;
export type PortBinding = z.infer<typeof PortBindingSchema>;
export type PendingSummary = z.infer<typeof PendingSummarySchema>;
export type ConversationRecord = z.infer<typeof ConversationRecordSchema>;
