import { isAbsolute } from 'node:path';
import { z } from 'zod/v4';
import { GoalSummarySchema, GoalRevisionProposalSchema } from '../goals/schema.js';
import { RegistrationIssueSchema } from '../goals/registration-issue-schema.js';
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
  goalRevision: GoalRevisionProposalSchema.optional(),
  proposalId: z.uuid(),
  revision: revision.refine((value) => value > 0),
  managerId: z.string().regex(/^manager-[a-f0-9]{64}$/).optional(),
  repositoryDirectory: repository, summary: GoalSummarySchema,
}).strict();
export const ProposalReferenceSchema = PendingSummarySchema.pick({ proposalId: true, revision: true });
export const ApprovalSchema = z.union([z.object({
  proposalId: z.uuid(),
  revision: revision.refine((value) => value > 0), goalId: z.uuid(),
  managerId: z.string().regex(/^manager-[a-f0-9]{64}$/).optional(),
  repositoryDirectory: repository, state: z.enum(['reserved', 'registered']),
  registrationIssue: RegistrationIssueSchema.optional(),
}).strict(), z.object({
  proposalId: z.uuid(),
  state: z.literal('handed_off'), revision: revision.refine((value) => value > 0),
  operationId: nonempty, managerId: z.string().regex(/^manager-[a-f0-9]{64}$/),
  repositoryDirectory: repository,
}).strict(), z.object({
  state: z.literal('dismissed'), proposalId: z.uuid(), revision: revision.refine((value) => value > 0),
  repositoryDirectory: repository, managerId: z.string().regex(/^manager-[a-f0-9]{64}$/).optional(),
}).strict(), z.object({
  state: z.literal('revised'), proposalId: z.uuid(), revision: revision.refine((value) => value > 0),
  goalId: z.uuid(), managerId: z.string().regex(/^manager-[a-f0-9]{64}$/), repositoryDirectory: repository,
}).strict()]);
export const ProposalsSchema = z.array(PendingSummarySchema).refine(
  (values) => new Set(values.map((value) => value.proposalId)).size === values.length,
  { message: 'Duplicate proposal ID' });
export const RegistrationRecoverySchema = PendingSummarySchema.omit({ proposalId: true }).extend({ goalId: z.uuid() }).strict();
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
  schemaVersion: z.literal(2), id: ConversationIdSchema, agent: nonempty,
  assignment: ConversationAssignmentSchema,
  counterpart: ConversationActorSchema, lastSpeaker: ConversationActorSchema.nullable(),
  provider: nonempty, model: z.string().nullable(), sessionId: nonempty.nullable(),
  contextKey: nonempty.max(128).optional(),
  agentOverrides: ConversationAgentOverridesSchema.optional(),
  interruptedMessage: z.string().nullable().optional(),
  interruptedImageAttachmentIds: z.array(z.uuid()).optional(),
  sessionImageAttachmentIds: z.array(z.uuid()).optional(),
  bindings: z.array(PortBindingSchema), revision,
  proposals: ProposalsSchema, approvals: z.array(ApprovalSchema),
  registrationRecovery: RegistrationRecoverySchema.optional(),
  running: RunningOperationSchema.nullable(),
  // #1948 の保存済みキューを引き継ぐため、永続化フィールド名を維持する。
  // 上限導入前の既受付分も復元して処理するため、容量制限は新規受付に適用する。
  directorMessages: z.array(PendingMessageSchema).optional(),
}).strict().superRefine((record, ctx) => {
  const issue = (path: string, message: string): void => { ctx.addIssue({ code: 'custom', path: [path], message }); };
  if (record.agent !== (record.assignment.kind === 'daemon' ? 'director' : 'manager')) issue('agent', 'Agent does not match assignment');
  if (record.assignment.kind === 'daemon') {
    if ([...record.proposals, ...record.approvals].some((value) => value.managerId === undefined)) issue('proposals', 'Director proposal requires its manager');
    if (record.running !== null && !['message', 'approve_summary', 'dismiss_summary', 'verify_summary_quint', 'answer_question'].includes(record.running.kind)) {
      issue('running', 'Director cannot hold manager goal operations');
    }
  }
  if (record.id !== conversationId(record.assignment)) issue('id', 'Conversation identity does not match assignment');
  if (record.registrationRecovery !== undefined) {
    const recovery = record.registrationRecovery;
    if (record.agent !== 'manager' || record.proposals.length !== 0 || record.approvals.some((value) => value.state === 'reserved')
      || recovery.revision !== record.revision
      || record.assignment.kind === 'repository' && recovery.repositoryDirectory !== record.assignment.repositoryDirectory) {
      issue('registrationRecovery', 'Registration recovery requires an exclusive manager reservation');
    }
  }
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
  if (record.agent === 'manager' && !hasCurrentManagerProposalRevisions(record.proposals, record.revision)) {
    issue('proposals', 'Manager proposal revisions must be unique and cannot exceed the conversation revision');
  }
  if (record.assignment.kind === 'repository') {
    const directory = record.assignment.repositoryDirectory;
    if ([...record.proposals, ...record.approvals].some((value) => value.repositoryDirectory !== directory)) issue('proposals', 'Repository does not match assignment');
  }
  const processed = new Set<string>();
  for (const approval of record.approvals) {
    if (processed.has(approval.proposalId)) issue('approvals', 'Duplicate processed proposal');
    processed.add(approval.proposalId);
    const proposal = record.proposals.find((value) => value.proposalId === approval.proposalId);
    if (approval.state === 'reserved') {
      if (proposal === undefined || approval.revision !== proposal.revision
        || approval.managerId !== proposal.managerId || approval.repositoryDirectory !== proposal.repositoryDirectory) issue('approvals', 'Reservation requires its original pending proposal');
    } else {
      if (proposal !== undefined) issue('approvals', 'Terminal proposal cannot be pending');
      if (approval.state === 'registered' && (approval.registrationIssue?.state === 'pending' || approval.registrationIssue?.state === 'started')) {
        issue('approvals', 'Registered goals require a result for the approved tracking Issue');
      }
      if (record.agent === 'manager' && approval.revision >= record.revision) issue('approvals', 'Registered receipt must precede current revision');
    }
  }
});

export type ConversationAssignment = z.infer<typeof ConversationAssignmentSchema>;
export type ConversationActor = z.infer<typeof ConversationActorSchema>;
export type PortBinding = z.infer<typeof PortBindingSchema>;
export type PendingSummary = z.infer<typeof PendingSummarySchema>;
export type ConversationRecord = z.infer<typeof ConversationRecordSchema>;

export function hasCurrentManagerProposalRevisions(proposals: readonly PendingSummary[], revision: number): boolean {
  return proposals.every((proposal) => proposal.revision <= revision)
    && new Set(proposals.map((proposal) => proposal.revision)).size === proposals.length;
}

const legacyConversation = z.object(ConversationRecordSchema.shape).omit({ proposals: true, approvals: true, registrationRecovery: true }).extend({ schemaVersion: z.literal(1),
  pending: PendingSummarySchema.omit({ proposalId: true }).nullable(),
  approval: z.union([ApprovalSchema.options[0].omit({ proposalId: true }), ApprovalSchema.options[1].omit({ proposalId: true })]).nullable(),
}).strict();

export function parseStoredConversation(input: unknown): ConversationRecord {
  if (typeof input === 'object' && input !== null && 'schemaVersion' in input && input.schemaVersion === 1) {
    const legacy = legacyConversation.parse(input);
    let registrationRecovery: z.infer<typeof RegistrationRecoverySchema> | undefined;
    if (legacy.agent === 'manager' && legacy.approval?.state === 'reserved') {
      const { approval, pending } = legacy;
      if (pending === null || pending.revision !== legacy.revision || approval.revision !== pending.revision
        || approval.repositoryDirectory !== pending.repositoryDirectory || approval.managerId !== pending.managerId) {
        throw new Error('Legacy reservation requires its original pending proposal');
      }
      registrationRecovery = { ...pending, goalId: approval.goalId };
    }
    const record: Record<string, unknown> = { ...legacy };
    delete record.pending;
    delete record.approval;
    return ConversationRecordSchema.parse({ ...record, schemaVersion: 2, proposals: [], approvals: [],
      ...(registrationRecovery === undefined ? {} : { registrationRecovery }) });
  }
  return ConversationRecordSchema.parse(input);
}
