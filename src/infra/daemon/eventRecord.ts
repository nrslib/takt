import { ManagerResultEventSchema } from '../../core/daemon/managerResult.js';
import { ApprovedDirectorGoalSchema, DirectorRegistrationProgressSchema } from '../../core/daemon/goalRegistration.js';
import { WaitCommandCompletedSchema } from '../../core/daemon/waitCommand.js';
import { EpicEventSchema, PatrolEventSchema } from '../../core/daemon/epicEvent.js';
import { z } from 'zod/v4';
import { GoalRevisionEventSchema } from '../../core/daemon/goalRevision.js';
import { ApprovalSchema, RegistrationRecoverySchema, DirectorMessageOriginSchema, ConversationActorSchema, ConversationAgentOverridesSchema, PendingSummarySchema, ProposalReferenceSchema } from '../conversations/schema.js';
import { GoalAnswerSchema, GoalExecutionOriginSchema, GoalSchema, GoalTaskResultSchema } from '../goals/schema.js';
import { ConversationCommandSchema } from '../../features/manager/conversationCommands.js';
import { DirectorInquiryReminderEventSchema, DirectorStateObservationSchema, type AcceptedEvent, type EventInput } from '../../core/daemon/events.js';
import type { ConversationChange, TurnIdentity, TurnResult } from '../../core/daemon/messages.js';
import { conversationId } from '../conversations/identity.js';
import { TrackingIssueAttemptSchema } from '../goals/registration-issue-schema.js';
import { ProposalImagesSchema } from '../../shared/types/image-attachments.js';

const id = z.string().min(1).max(128);
const sequence = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const task = z.object({ repositoryDirectory: z.string(), goalId: id, taskName: z.string(), runSlug: id.optional(), executionId: id.optional() }).strict();
const observed = { targetId: id, generation: id, observedAt: z.iso.datetime() };
const repositoryGoal = { repositoryDirectory: z.string(), goalId: id };
// 廃止した観測は保存データの読み飛ばしにだけ使い、新規受付には戻さない。
const retiredWatchEvent = z.object({
  event: z.object({ kind: z.literal('watch_observation'), observation: z.object({
    kind: z.enum(['run_too_long', 'run_step_repeated', 'run_log_stalled', 'inquiry_stalled', 'goal_stalled', 'goal_pr_retry']),
  }) }),
});
export function isRetiredWatchEvent(input: unknown): boolean {
  return retiredWatchEvent.safeParse(input).success;
}
const observation = z.discriminatedUnion('kind', [
  z.object({ ...observed, kind: z.literal('run_process_lost'), task, pid: z.number().int().positive(), startTime: id.nullable() }).strict(),
  z.object({ ...observed, kind: z.literal('pr_changed'), ...repositoryGoal, url: z.string(), state: z.enum(['MERGED', 'CLOSED']) }).strict(),
  z.object({ ...observed, kind: z.literal('pr_conflicting'), ...repositoryGoal, url: z.string() }).strict(),
  z.object({ ...observed, kind: z.literal('pr_mismatch'), ...repositoryGoal, url: z.string(), reason: z.string() }).strict(),
  z.object({ ...observed, kind: z.literal('run_launch_stalled'), repositoryDirectory: z.string() }).strict(),
  z.object({ ...observed, kind: z.literal('watch_failed'), reason: z.string() }).strict(),
  DirectorStateObservationSchema,
]);
const inquiryAnswer = z.object({ questionId: id, question: z.string().optional(), answer: GoalAnswerSchema }).strict();
const event = z.discriminatedUnion('kind', [
  GoalRevisionEventSchema,
  EpicEventSchema,
  WaitCommandCompletedSchema,
  ManagerResultEventSchema,
  DirectorInquiryReminderEventSchema,
  z.object({ kind: z.literal('inquiry_answered'), ...repositoryGoal, goalId: id, questionId: id, answer: GoalAnswerSchema }).strict(),
  z.object({ kind: z.literal('human_command'), command: ConversationCommandSchema.refine((command) => command.kind !== 'abort_turn' && command.kind !== 'answer_question'),
    speaker: ConversationActorSchema, agentOverrides: ConversationAgentOverridesSchema.optional() }).strict(),
  z.object({ kind: z.literal('inquiry_answer'), command: ConversationCommandSchema.refine((command) => command.kind === 'answer_question') }).strict(),
  z.object({ kind: z.enum(['task_completed', 'task_failed']), task, result: GoalTaskResultSchema }).strict(),
  z.object({ kind: z.literal('director_message'), directorConversationId: id, text: z.string(), origin: DirectorMessageOriginSchema.optional(), humanInstructionAt: z.iso.datetime().optional(), repositoryDirectory: z.string().optional(), imageAttachmentIds: z.array(z.uuid()).optional(), registration: ApprovedDirectorGoalSchema.optional(), inquiryAnswer: inquiryAnswer.optional() }).strict(),
  z.object({ kind: z.literal('goal_pr_failed'), ...repositoryGoal, expectedSha: z.string(), reason: z.string() }).strict(),
  z.object({ kind: z.literal('goal_registered'), repositoryDirectory: z.string(), goalId: id }).strict(),
  z.object({ kind: z.literal('goal_resumed'), repositoryDirectory: z.string(), goalId: id, origin: GoalExecutionOriginSchema.optional() }).strict(),
  z.object({ kind: z.literal('watch_observation'), observation }).strict(),
  PatrolEventSchema,
]);
export const EventInputSchema = z.object({
  eventId: id, requestId: id, conversationId: id, source: z.enum(['tui', 'slack', 'run', 'director', 'watcher', 'daemon']),
  occurredAt: z.iso.datetime(), proposalImages: ProposalImagesSchema.optional(), event,
}).strict() satisfies z.ZodType<EventInput>;
export const AcceptedEventSchema = EventInputSchema.extend({ operationId: id, acceptedSequence: sequence, lane: z.enum(['human', 'other']) })
  .strict().refine((value) => (value.lane === 'human') === ['human_command', 'inquiry_answer'].includes(value.event.kind)) as z.ZodType<AcceptedEvent>;
const retiredAcceptedEvent = EventInputSchema.omit({ event: true }).extend({
  operationId: id, acceptedSequence: sequence, lane: z.literal('other'),
  event: retiredWatchEvent.shape.event.extend({ observation: retiredWatchEvent.shape.event.shape.observation.extend(observed).passthrough() }).strict(),
}).strict();
const legacyStandaloneAnswerEvent = z.union([
  z.object({ kind: z.literal('workspace_inquiry_answered'), questionId: id, answer: GoalAnswerSchema }).strict(),
  z.object({ kind: z.literal('inquiry_answered'), ...repositoryGoal, goalId: z.null(), questionId: id, answer: GoalAnswerSchema }).strict(),
]);
const legacyStandaloneAnswer = z.object({
  eventId: id, requestId: id, conversationId: id,
  source: z.enum(['tui', 'slack', 'run', 'director', 'watcher', 'daemon']), occurredAt: z.iso.datetime(),
  event: legacyStandaloneAnswerEvent, operationId: id, acceptedSequence: sequence, lane: z.literal('other'),
}).strict().transform(({ eventId, requestId, conversationId: target, source, occurredAt, event: saved, operationId, acceptedSequence }) => ({
  eventId, requestId, conversationId: target, source, occurredAt, operationId, acceptedSequence, lane: 'other' as const,
  event: { kind: 'director_message' as const, directorConversationId: conversationId({ kind: 'daemon' }),
    text: 'A person answered a standalone inquiry.',
    inquiryAnswer: { questionId: saved.questionId, answer: saved.answer } },
}));
// 旧イベントは不透明な保存値として扱い、索引と結果の確定にだけ渡す。新規受付・ターン実行には使わない。
const retiredProposalEvent = EventInputSchema.omit({ event: true }).extend({
  operationId: id, acceptedSequence: sequence, lane: z.enum(['human', 'other']),
  event: z.union([
    z.object({ kind: z.literal('human_command'), speaker: ConversationActorSchema,
      agentOverrides: ConversationAgentOverridesSchema.optional(), command: z.object({
        kind: z.enum(['approve_summary', 'dismiss_summary']), revision: z.number().int().nonnegative(),
        conversationId: id.optional(), requirePending: z.boolean().optional(),
      }).strict() }).strict(),
    z.object({ kind: z.literal('director_message'), directorConversationId: id, text: z.string(),
      origin: DirectorMessageOriginSchema.optional(), repositoryDirectory: z.string().optional(),
      registration: ApprovedDirectorGoalSchema.omit({ proposalId: true }),
    }).strict(),
  ]),
}).strict();
export function isRetiredProposalEvent(input: unknown): boolean { return retiredProposalEvent.safeParse(input).success; }
export function isLegacyDirectorRegistration(input: unknown): boolean {
  const parsed = retiredProposalEvent.safeParse(input);
  return parsed.success && parsed.data.event.kind === 'director_message';
}
const storedAcceptedEvent = z.union([AcceptedEventSchema, legacyStandaloneAnswer, retiredAcceptedEvent, retiredProposalEvent]) as z.ZodType<AcceptedEvent>;
// 保存済みの許可回答だけを正規化し、新しいコマンドの受付スキーマには許可文を戻さない。
const storedAnswer = z.object({
  kind: z.literal('inquiry_answer'),
  command: z.object({ kind: z.literal('answer_question'), permission: z.unknown().optional() }).passthrough(),
}).passthrough().transform(({ command: { permission: _legacyPermission, ...answer }, ...event }) => ({ ...event, command: answer }));
const legacyAnswerPrefix = 'A person answered a standalone inquiry. ';
function storedDirectorAnswer(saved: AcceptedEvent): z.infer<typeof inquiryAnswer> | undefined {
  const { event } = saved;
  if (event.kind !== 'director_message' || event.inquiryAnswer !== undefined || event.origin !== undefined
    || saved.requestId !== saved.eventId
    || event.directorConversationId !== conversationId({ kind: 'daemon' }) || !event.text.startsWith(legacyAnswerPrefix)) return undefined;
  let payload: unknown;
  try { payload = JSON.parse(event.text.slice(legacyAnswerPrefix.length)); }
  catch { return undefined; }
  const answer = inquiryAnswer.safeParse(payload);
  return answer.success ? answer.data : undefined;
}
export function storedStandaloneInboxAnswer(saved: AcceptedEvent): z.infer<typeof inquiryAnswer> | undefined {
  if (saved.source !== 'run' || !/^standalone-answer-[a-f0-9]{64}$/.test(saved.eventId)) return undefined;
  return storedDirectorAnswer(saved);
}
function normalizeStoredWorkspaceAnswer(saved: AcceptedEvent): AcceptedEvent {
  if (saved.source !== 'director' || !saved.eventId.startsWith('workspace-answer-')) return saved;
  const { event } = saved;
  const answer = storedDirectorAnswer(saved);
  if (answer === undefined || event.kind !== 'director_message') return saved;
  // 旧 publish_workspace_inquiry_answer の採番と配送先が一致する保存イベントだけを移行する。
  const questionSuffix = `-${answer.questionId}`;
  if (!saved.eventId.endsWith(questionSuffix)) return saved;
  const workspaceId = z.uuid().safeParse(saved.eventId.slice('workspace-answer-'.length, -questionSuffix.length));
  if (!workspaceId.success || saved.conversationId !== conversationId({ kind: 'workspace', workspaceId: workspaceId.data })
    || saved.occurredAt !== answer.answer.answeredAt) return saved;
  return { ...saved, event: { ...event, inquiryAnswer: answer } };
}
const storedEvent = z.preprocess((input) => {
  if (typeof input !== 'object' || input === null || !('event' in input)) return input;
  const answer = storedAnswer.safeParse(input.event);
  if (answer.success) return { ...input, event: answer.data };
  return input;
}, storedAcceptedEvent).transform(normalizeStoredWorkspaceAnswer);
export const StoredTurnSchema = z.object({ conversationId: id, operationId: id, generation: sequence }).strict() satisfies z.ZodType<TurnIdentity>;
const version = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = z.string();
function hasConversationChange(value: Record<string, unknown>): boolean {
  return value.session !== undefined || value.proposal !== undefined || value.approvals !== undefined
    || value.registrationRecovery !== undefined
    || value.interruptedMessage !== undefined;
}
const conversationChange = z.object({
  operationId: id, expectedVersion: version,
  session: z.object({ provider: id, model: text.nullable(), sessionId: text.nullable(), contextKey: id.optional(), imageAttachmentIds: z.array(z.uuid()).optional(), agentOverrides: ConversationAgentOverridesSchema.optional() }).strict().optional(),
  proposal: z.object({ revision: version, proposals: z.array(PendingSummarySchema) }).strict().optional(),
  approvals: z.array(ApprovalSchema).optional(),
  registrationRecovery: RegistrationRecoverySchema.nullable().optional(),
  interruptedMessage: text.nullable().optional(),
  interruptedImageAttachmentIds: z.array(z.uuid()).optional(),
}).strict();
export const ConversationChangeSchema = conversationChange.refine(hasConversationChange) satisfies z.ZodType<ConversationChange>;
const operationResult = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('goal_handed_off'), revision: version, managerId: id, operationId: id, message: text }).strict(),
  z.object({ kind: z.literal('reply'), message: text }).strict(),
  z.object({ kind: z.literal('notice'), message: text }).strict(),
  z.object({ kind: z.literal('proposal_created'), proposal: PendingSummarySchema.pick({ revision: true, repositoryDirectory: true }), message: text }).strict(),
  z.object({ kind: z.literal('goal_registered'), goal: GoalSchema, skippedTrackingIssue: TrackingIssueAttemptSchema.optional() }).strict(),
  z.object({ kind: z.literal('answer_saved'), answerSaved: z.boolean(), message: text }).strict(),
  z.object({ kind: z.literal('error'), code: id, message: text, answerSaved: z.boolean().optional(), permissionAppended: z.boolean().optional() }).strict()
    .transform(({ permissionAppended: _legacyPermission, ...result }) => result),
]);
const outcome = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('deferred') }).strict(),
  z.object({ kind: z.literal('completed'), result: operationResult, change: ConversationChangeSchema.optional(),
    proposalEvent: z.object({ proposals: z.array(PendingSummarySchema), message: text.min(1), reopenProposal: ProposalReferenceSchema.optional() }).strict().optional() }).strict(),
  z.object({ kind: z.literal('failed'), message: text, change: ConversationChangeSchema.optional() }).strict(),
  z.object({ kind: z.literal('interrupted'), message: text.optional(), change: ConversationChangeSchema.optional() }).strict(),
]);
// 廃止イベントの確定は許すが、書込検証では旧回答の移行を行わない。
const writableEvent = z.union([AcceptedEventSchema, retiredAcceptedEvent, retiredProposalEvent]) as z.ZodType<AcceptedEvent>;
const turnResult = z.object({ ...StoredTurnSchema.shape, event: writableEvent, outcome }).strict();
export const TurnResultSchema: z.ZodType<TurnResult> = turnResult;
const legacyConversationChange = z.object({
  proposal: z.object({ pending: z.unknown() }).passthrough().optional(), approval: z.unknown().optional(),
}).passthrough();
export function normalizeStoredConversationChange(input: unknown): unknown {
  const legacy = legacyConversationChange.safeParse(input);
  if (!legacy.success || !(legacy.data.proposal !== undefined || 'approval' in legacy.data)) return input;
  // 旧案に依存する項目だけを除き、同じターンの session・中断本文は復元する。
  const savedChange: Record<string, unknown> = { ...legacy.data };
  delete savedChange.proposal;
  delete savedChange.approval;
  return !hasConversationChange(savedChange) && conversationChange.safeParse(savedChange).success ? undefined : savedChange;
}
const legacyResultChange = z.object({ outcome: z.object({ change: legacyConversationChange }).passthrough() }).passthrough();
export const StoredResultSchema: z.ZodType<TurnResult> = z.preprocess((input) => {
  const legacy = legacyResultChange.safeParse(input);
  if (!legacy.success) return input;
  const change = normalizeStoredConversationChange(legacy.data.outcome.change);
  const savedOutcome: Record<string, unknown> = { ...legacy.data.outcome, change };
  if (change === undefined) delete savedOutcome.change;
  return { ...legacy.data, outcome: savedOutcome };
}, turnResult.extend({ event: storedEvent }));
const registration = DirectorRegistrationProgressSchema.optional();
const queuedRecord = z.object({ state: z.literal('queued'), event: writableEvent, registration }).strict();
const runningRecord = z.object({ state: z.literal('running'), event: writableEvent, turn: StoredTurnSchema, registration }).strict();
const settledRecord = z.object({ state: z.enum(['settling', 'settled']), event: writableEvent, result: TurnResultSchema, registration }).strict();
export const EventRecordWriteSchema = z.discriminatedUnion('state', [queuedRecord, runningRecord, settledRecord]);
export const EventRecordSchema = z.discriminatedUnion('state', [
  queuedRecord.extend({ event: storedEvent }),
  runningRecord.extend({ event: storedEvent }),
  settledRecord.extend({ event: storedEvent, result: StoredResultSchema }),
]);
export type EventRecord = z.infer<typeof EventRecordSchema>;
