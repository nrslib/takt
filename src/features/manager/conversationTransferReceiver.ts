import { z } from 'zod/v4';
import { EpicSnapshotSchema } from '../../infra/epics/projection.js';
import { ConversationActivitySchema, ConversationTextSchema } from '../../shared/types/conversation-activity.js';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { parseGitHubPullRequestTarget } from '../../infra/github/pull-request-target.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { ApprovalSchema, ConversationAgentOverridesSchema, ConversationAssignmentSchema, ManagerConversationAssignmentSchema,
  ConversationIdSchema, PendingSummarySchema, ProposalReferenceSchema, RunningOperationSchema, hasCurrentManagerProposalRevisions }
  from '../../infra/conversations/schema.js';
import { GoalQuestionSchema, GoalRecordObjectSchema, GoalSchema } from '../../infra/goals/schema.js';
import { TrackingIssueAttemptSchema } from '../../infra/goals/registration-issue-schema.js';
import type { ConversationState, OutputVersion, PortOutput, SnapshotValue, SnapshotMode } from './conversationPort.js';
import { directorManagerItemKey, snapshotItemKey } from './snapshotChanges.js';
import { MAX_RESPONSE_TOOL_PREVIEWS, ResponseToolPreviewSchema } from '../../shared/tool-activity/response-preview.js';
import { ToolActivityTurnStateSchema, ManagerToolActivityEntrySchema } from '../../shared/tool-activity/schema.js';
import type { ConversationDisplayAssignment } from './conversationPort.js';
import { DirectorNoticeAttributionSchema } from '../director/notificationDisplay.js';
import { GoalProposalRequestSchema } from '../../shared/types/goal-proposal-request.js';
import { ProposalImagesSchema } from '../../shared/types/image-attachments.js';

const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const repository = z.string().refine(isAbsolute);
const version = { revision: sequence, stateSequence: sequence, operationId: z.uuid().nullable() };
const mode = z.enum(['initial', 'delta']);
export const ConversationReadMetadataSchema = z.object({ ...version, transferId: z.uuid(), conversationId: ConversationIdSchema, mode }).strict();
export type ConversationReadMetadata = z.infer<typeof ConversationReadMetadataSchema>;
const stateFields = z.object({ conversationId: ConversationIdSchema, assignment: ConversationAssignmentSchema,
  revision: sequence, proposals: z.array(PendingSummarySchema), approvals: z.array(ApprovalSchema),
  running: RunningOperationSchema.omit({ owner: true }).extend({ kind: z.string().min(1),
    generation: sequence.optional(), startedAt: sequence.optional(),
    verification: PendingSummarySchema.pick({ proposalId: true, revision: true }).optional(),
  }).nullable(), interrupted: z.boolean(),
  queuedMessageCount: sequence.optional() }).strict();
const stateSchema = stateFields.superRefine((state, ctx) => {
    if (state.assignment.kind === 'daemon' && [...state.proposals, ...state.approvals].some((value) => value.managerId === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'Director proposal requires its manager' });
    }
    if (conversationId(state.assignment) !== state.conversationId || state.assignment.kind !== 'daemon' && !hasCurrentManagerProposalRevisions(state.proposals, state.revision)) {
      ctx.addIssue({ code: 'custom', message: 'Inconsistent conversation state' });
    }
    const assignment = state.assignment;
    if (assignment.kind === 'repository' && [...state.proposals, ...state.approvals].some((value) =>
      value.repositoryDirectory !== assignment.repositoryDirectory)) {
      ctx.addIssue({ code: 'custom', message: 'Inconsistent repository state' });
    }
  });
function legacyProposalId(id: string, revision: number): string {
  const hash = createHash('sha256').update(JSON.stringify(['legacy-proposal', id, revision])).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

const legacyStateSchema = stateFields.omit({ proposals: true, approvals: true }).extend({
  pending: PendingSummarySchema.omit({ proposalId: true }).nullable(),
  approval: z.union([ApprovalSchema.options[0].omit({ proposalId: true }), ApprovalSchema.options[1].omit({ proposalId: true })]).nullable(),
}).refine(({ pending, revision }) => pending === null || pending.revision === revision, 'Inconsistent legacy proposal revision')
  .transform(({ pending, approval, ...state }): z.input<typeof stateSchema> => ({
    ...state,
    proposals: pending === null ? [] : [{ ...pending, proposalId: legacyProposalId(state.conversationId, pending.revision) }],
    approvals: approval === null ? [] : [{ ...approval, proposalId: legacyProposalId(state.conversationId, approval.revision) }],
  })).pipe(stateSchema).transform((state) => ({ ...state, legacyProposalProtocol: true as const }));
const dashboardStateSchema = z.union([stateSchema, legacyStateSchema]);

const targetSchema = z.union([
  z.object({ goalId: z.uuid(), repositoryDirectory: repository }).strict(),
  z.object({ goalId: z.null(), owner: ManagerConversationAssignmentSchema }).strict(),
]);
const inquirySchema = z.object({ target: targetSchema, question: GoalQuestionSchema.refine((question) =>
  question.recipient === 'human' && question.status === 'pending'), objective: z.string().optional() }).strict()
  .refine((inquiry) => inquiry.target.goalId === null || inquiry.objective !== undefined,
    { message: 'Missing inquiry objective' });
const noticeSchema = z.object({ id: z.string().min(1), message: z.string(), directorNotice: DirectorNoticeAttributionSchema.optional() }).strict();
const displayManagerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('repository'), repositoryDirectory: repository, repositoryDirectories: z.array(repository) }).strict(),
  z.object({ kind: z.literal('workspace'), workspaceId: z.uuid(), name: z.string(), repositoryDirectories: z.array(repository) }).strict(),
]);
const displayGoalSchema = GoalRecordObjectSchema.pick({ id: true, title: true, objective: true, status: true, executionStatus: true })
  .extend({ repositoryDirectory: repository, awaitingHumanMerge: z.boolean() }).strict();
const directorDisplayGoalSchema = displayGoalSchema.extend({ acceptanceCriteriaVersion: GoalRecordObjectSchema.shape.acceptanceCriteriaVersion.optional() });
const preparedPrSchema = z.object({ number: z.number().int().safe().positive(), url: z.url(),
  head: z.string().regex(/^[a-f0-9]{40}$/iu) }).strict().refine((pr) => {
  try { return parseGitHubPullRequestTarget(pr.url).number === pr.number; }
  catch { return false; }
});
const displayAssignmentSchema = z.union([
  z.object({ kind: z.literal('daemon'), repositoryDirectories: z.array(repository).length(0) }).strict(),
  ...displayManagerSchema.options,
]);
const operationResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('goal_handed_off'), revision: z.number().int().nonnegative(), managerId: z.string(), operationId: z.string(), message: z.string() }).strict(),
  z.object({ kind: z.literal('reply'), message: z.string() }).strict(),
  z.object({ kind: z.literal('notice'), message: z.string() }).strict(),
  z.object({ kind: z.literal('proposal_created'), proposal: PendingSummarySchema.pick({ revision: true, repositoryDirectory: true }), message: z.string() }).strict(),
  z.object({ kind: z.literal('goal_registered'), goal: GoalSchema, skippedTrackingIssue: TrackingIssueAttemptSchema.optional() }).strict(),
  z.object({ kind: z.literal('answer_saved'), answerSaved: z.boolean(), message: z.string() }).strict(),
  z.object({ kind: z.literal('error'), code: z.string(), message: z.string(), answerSaved: z.boolean().optional() }).strict(),
]);
const savedOperationId = z.string().min(1).max(128);
const snapshotItemFor = (state: z.ZodType<ConversationState>) => z.discriminatedUnion('kind', [
  EpicSnapshotSchema,
  z.object({ kind: z.literal('tool_history'), history: ToolActivityTurnStateSchema, acceptedSequence: sequence.optional() }).strict(),
  z.object({ kind: z.literal('user_message'), operationId: savedOperationId, message: z.string(), acceptedSequence: sequence, pending: z.boolean(),
    goalProposalRequest: GoalProposalRequestSchema.optional(), proposalImages: ProposalImagesSchema.optional() }).strict(),
  z.object({ kind: z.literal('turn_result'), operationId: savedOperationId, acceptedSequence: sequence, result: operationResultSchema,
    directorReport: z.object({ body: z.string(), context: z.string() }).strict().optional() }).strict(),
  z.object({ kind: z.literal('web_history'), interruptibleOperationId: savedOperationId.optional(),
    notificationStatus: z.enum(['preparing', 'unavailable']).optional(),
    page: z.object({ status: z.enum(['preparing', 'unavailable', 'ready']),
      clearedThrough: sequence.optional(), hasOlder: z.boolean() }).strict().optional(),
    responseTools: z.object({ operationId: savedOperationId, generation: sequence,
      tools: z.array(ResponseToolPreviewSchema).max(MAX_RESPONSE_TOOL_PREVIEWS) }).strict().optional() }).strict(),
  z.object({ kind: z.literal('state'), state }).strict(),
  z.object({ kind: z.literal('assignment'), assignment: displayAssignmentSchema,
    modelOverrides: z.object({ agent: ConversationAgentOverridesSchema.optional(), provider: z.string().optional(), model: z.string().optional() }).strict().optional() }).strict(),
  z.object({ kind: z.literal('goal'), goal: displayGoalSchema }).strict(),
  z.object({ kind: z.literal('director_manager'), manager: displayManagerSchema }).strict(),
  z.object({ kind: z.literal('director_goal'), goal: directorDisplayGoalSchema, managerId: z.string().regex(/^manager-[a-f0-9]{64}$/u),
    needsAttention: z.boolean().optional(), preparedPr: preparedPrSchema.optional() }).strict().refine(({ goal, preparedPr }) =>
    preparedPr === undefined || goal.status === 'awaiting_merge' && goal.executionStatus === 'active'),
  z.object({ kind: z.literal('inquiry'), inquiry: inquirySchema }).strict(),
  z.object({ kind: z.literal('display_event'), event: z.object({ id: z.string(), message: z.string() }).strict(),
    directorNotificationRecordedAt: z.iso.datetime().optional(), directorNotice: DirectorNoticeAttributionSchema.optional() }).strict(),
  z.object({ kind: z.literal('remove'), key: z.string().min(1) }).strict(),
]);
const outputItemFor = (state: z.ZodType<ConversationState>) => z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tool_started'), entry: ManagerToolActivityEntrySchema }).strict(),
  z.object({ kind: z.literal('tool_output'), key: z.string().min(1), text: z.string(), tail: z.string().optional() }).strict(),
  z.object({ kind: z.literal('tool_completed'), entry: ManagerToolActivityEntrySchema }).strict(),
  ConversationTextSchema.extend({ operationId: z.uuid(), generation: sequence }).strict(),
  z.object({ kind: z.literal('activity'), operationId: z.uuid(), generation: sequence,
    activity: ConversationActivitySchema }).strict(),
  z.object({ kind: z.literal('user_message'), operationId: z.uuid(), message: z.string(), goalProposalRequest: GoalProposalRequestSchema.optional(), proposalImages: ProposalImagesSchema.optional() }).strict(),
  z.object({ kind: z.literal('notice'), ...noticeSchema.shape }).strict(),
  ...(['reply', 'progress'] as const).map((kind) => z.object({ kind: z.literal(kind), operationId: z.uuid(), message: z.string() }).strict()),
  ...(['pending', 'running'] as const).map((kind) => z.object({ kind: z.literal(kind), state }).strict()),
  z.object({ kind: z.literal('inquiry'), target: targetSchema, question: inquirySchema.shape.question }).strict(),
  z.object({ kind: z.literal('result'), operationId: z.uuid(), result: operationResultSchema,
    reopenProposal: ProposalReferenceSchema.optional() }).strict(),
]);
const snapshotItemSchema = snapshotItemFor(stateSchema);
const dashboardSnapshotItemSchema = snapshotItemFor(dashboardStateSchema);
const outputItemSchema = outputItemFor(stateSchema);
const dashboardOutputItemSchema = outputItemFor(dashboardStateSchema);

const transferSchema = z.object({ protocolVersion: z.literal(1), type: z.literal('event'), conversationId: ConversationIdSchema,
  output: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('transfer_start'), transferId: z.uuid(), purpose: z.enum(['snapshot', 'output']), mode: mode.optional(), ...version }).strict(),
    z.object({ kind: z.literal('transfer_data'), transferId: z.uuid(), itemIndex: sequence, fragmentIndex: sequence,
      finalFragment: z.boolean(), data: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/) }).strict(),
    z.object({ kind: z.literal('transfer_end'), transferId: z.uuid(), itemCount: sequence }).strict(),
    z.object({ kind: z.literal('transfer_error'), transferId: z.uuid(), code: z.string() }).strict(),
  ]) }).strict();
type TransferMetadata = OutputVersion & { transferId: string; conversationId: string; mode?: SnapshotMode };
type InventoryManager = Extract<SnapshotValue, { kind: 'director_manager' }>['manager'];
type Transfer = { metadata: TransferMetadata; purpose: 'snapshot' | 'output'; itemIndex: number;
  fragmentIndex: number; parts: Buffer[]; length: number; assignment?: ConversationDisplayAssignment; seen: Set<string>; managers: Map<string, InventoryManager> };

export interface ConversationTransferObserver {
  state(state: ConversationState, version: OutputVersion): void;
  item(item: Exclude<SnapshotValue, { kind: 'state' }>, transferId: string, version: OutputVersion): void;
  remove(key: string, transferId: string, version: OutputVersion): void;
  output(output: Exclude<PortOutput, { kind: 'snapshot' }>, version: OutputVersion): void;
  read(status: 'reading' | 'complete' | 'incomplete', transferId: string, mode: SnapshotMode, version: OutputVersion): void;
}

function validateReadMetadata(actual: ConversationReadMetadata, expected: ConversationReadMetadata): void {
  for (const key of ['revision', 'stateSequence', 'operationId', 'mode'] as const) {
    if (actual[key] !== expected[key]) throw new Error('Read metadata mismatch');
  }
}

export class ConversationTransferReceiver {
  private transfers = new Map<string, Transfer>();
  private awaitingStart = false;
  private snapshot: ConversationReadMetadata | undefined;
  private revision = -1;
  private sequence = -1;
  private completed: { assignment?: ConversationDisplayAssignment; managers: Map<string, InventoryManager> } | undefined;

  constructor(private readonly conversationId: string, private readonly observer: ConversationTransferObserver,
    private readonly acceptLegacyProposals = false) {}

  expectRead(metadata: ConversationReadMetadata): void {
    if (metadata.conversationId !== this.conversationId) throw new Error('Unexpected conversation');
    if (this.snapshot?.transferId === metadata.transferId) {
      validateReadMetadata(metadata, this.snapshot);
      return;
    }
    if (this.snapshot !== undefined) this.transfers.delete(this.snapshot.transferId);
    this.awaitingStart = true;
    this.snapshot = metadata;
    this.observer.read('reading', metadata.transferId, metadata.mode, metadata);
  }

  disconnect(): void {
    this.transfers.clear();
    this.awaitingStart = false;
    if (this.snapshot !== undefined) this.observer.read('incomplete', this.snapshot.transferId, this.snapshot.mode, this.snapshot);
  }

  authenticated(): void {
    this.disconnect();
    this.sequence = -1;
    this.snapshot = undefined;
    this.completed = undefined;
  }

  receive(value: unknown): void {
    const event = transferSchema.parse(value);
    if (event.conversationId !== this.conversationId) throw new Error('Unexpected conversation');
    const output = event.output;
    if (output.kind === 'transfer_start') {
      if (this.transfers.has(output.transferId)) throw new Error('Repeated transfer start');
      const metadata = { conversationId: event.conversationId, transferId: output.transferId,
        revision: output.revision, stateSequence: output.stateSequence, operationId: output.operationId, mode: output.mode };
      if (output.purpose === 'snapshot') {
        const readMetadata = ConversationReadMetadataSchema.parse(metadata);
        if (readMetadata.mode === 'delta' && this.completed === undefined) throw new Error('Delta before initial snapshot');
        if (this.awaitingStart) {
          if (output.transferId !== this.snapshot!.transferId) return;
          validateReadMetadata(readMetadata, this.snapshot!);
          this.awaitingStart = false;
        } else {
          if (metadata.revision < this.revision || metadata.stateSequence < this.sequence
            || this.snapshot !== undefined && metadata.stateSequence < this.snapshot.stateSequence) return;
          if (this.snapshot !== undefined) this.transfers.delete(this.snapshot.transferId);
          this.snapshot = readMetadata;
          this.observer.read('reading', output.transferId, readMetadata.mode, readMetadata);
        }
      }
      if (output.purpose === 'output' && output.mode !== undefined) throw new Error('Output cannot have snapshot mode');
      if (output.purpose === 'output' && [...this.transfers.values()].some((transfer) => transfer.purpose === 'output')) {
        throw new Error('Overlapping output transfers');
      }
      this.transfers.set(output.transferId, { metadata, purpose: output.purpose, itemIndex: 0, fragmentIndex: 0, parts: [], length: 0,
        seen: new Set(), managers: new Map(output.mode === 'delta' ? this.completed?.managers : undefined),
        assignment: output.mode === 'delta' ? this.completed?.assignment : undefined });
      return;
    }
    const transfer = this.transfers.get(output.transferId);
    if (transfer === undefined) return;
    try {
      if (output.kind === 'transfer_error') {
        this.transfers.delete(output.transferId);
        if (this.snapshot?.transferId === output.transferId) this.observer.read('incomplete', output.transferId, this.snapshot.mode, this.snapshot);
        return;
      }
      if (output.kind === 'transfer_end') {
        if (transfer.fragmentIndex !== 0 || output.itemCount !== transfer.itemIndex
          || (transfer.purpose === 'snapshot' ? transfer.metadata.mode === 'initial' && output.itemCount < 1 : output.itemCount !== 1)) throw new Error('Incomplete transfer');
        this.transfers.delete(output.transferId);
        if (output.transferId === this.snapshot?.transferId) {
          this.completed = { assignment: transfer.assignment, managers: transfer.managers };
          this.observer.read('complete', output.transferId, this.snapshot.mode, this.snapshot);
        }
        return;
      }
      if (output.itemIndex !== transfer.itemIndex || output.fragmentIndex !== transfer.fragmentIndex || output.data.length === 0) {
        throw new Error('Out of order transfer fragment');
      }
      const bytes = Buffer.from(output.data, 'base64');
      if (bytes.toString('base64') !== output.data) throw new Error('Noncanonical base64');
      transfer.parts.push(bytes);
      transfer.length += bytes.length;
      transfer.fragmentIndex++;
      if (!output.finalFragment) return;
      const item: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        .decode(Buffer.concat(transfer.parts, transfer.length)));
      transfer.parts = [];
      transfer.length = 0;
      transfer.fragmentIndex = 0;
      if (transfer.purpose === 'snapshot') {
        const parsed = (this.acceptLegacyProposals ? dashboardSnapshotItemSchema : snapshotItemSchema).parse(item);
        if (transfer.metadata.mode === 'initial' && (transfer.itemIndex === 0) !== (parsed.kind === 'state')) throw new Error('Snapshot must start with state');
        const key = parsed.kind === 'remove' ? parsed.key : snapshotItemKey(parsed);
        if (transfer.seen.has(key)) throw new Error('Repeated snapshot key');
        transfer.seen.add(key);
        if (parsed.kind === 'remove') {
          if (transfer.metadata.mode !== 'delta' || key === 'state' || key === 'assignment') {
            throw new Error('Invalid snapshot removal');
          }
          transfer.managers.delete(key);
          this.observer.remove(key, output.transferId, transfer.metadata);
          transfer.itemIndex++;
          return;
        }
        if (parsed.kind === 'state') this.applyState(parsed.state, transfer.metadata);
        else if (this.snapshot?.transferId === output.transferId) {
          if (parsed.kind === 'assignment') {
            const identity = parsed.assignment.kind === 'daemon' ? { kind: 'daemon' as const } : parsed.assignment.kind === 'workspace'
              ? { kind: 'workspace' as const, workspaceId: parsed.assignment.workspaceId }
              : { kind: 'repository' as const, repositoryDirectory: parsed.assignment.repositoryDirectory };
            if (conversationId(identity) !== this.conversationId) throw new Error('Display assignment mismatch');
            transfer.assignment = parsed.assignment;
          } else if (parsed.kind === 'inquiry' && parsed.inquiry.target.goalId === null) {
            if (conversationId(parsed.inquiry.target.owner) !== this.conversationId) throw new Error('Inquiry owner mismatch');
          }
          if (parsed.kind === 'director_manager' || parsed.kind === 'director_goal') {
            if (transfer.assignment?.kind !== 'daemon') throw new Error('Manager inventory outside director assignment');
            if (parsed.kind === 'director_manager') {
              if (parsed.manager.kind === 'repository' && (parsed.manager.repositoryDirectories.length !== 1
                || parsed.manager.repositoryDirectories[0] !== parsed.manager.repositoryDirectory)) {
                throw new Error('Invalid director repository manager');
              }
              transfer.managers.set(key, parsed.manager);
            } else {
              const owner = transfer.managers.get(directorManagerItemKey(parsed.managerId));
              if (!owner?.repositoryDirectories.includes(parsed.goal.repositoryDirectory)) throw new Error('Goal outside director manager assignment');
            }
          }
          const directory = parsed.kind === 'goal' ? parsed.goal.repositoryDirectory
            : parsed.kind === 'inquiry' && parsed.inquiry.target.goalId !== null ? parsed.inquiry.target.repositoryDirectory : undefined;
          const directorInquiry = transfer.assignment?.kind === 'daemon' && parsed.kind === 'inquiry' && parsed.inquiry.target.goalId !== null;
          if (directory !== undefined && !directorInquiry && (transfer.assignment === undefined || !transfer.assignment.repositoryDirectories.includes(directory))) {
            throw new Error('Display repository outside assignment');
          }
          if (parsed.kind === 'epic' && (transfer.assignment?.kind !== 'workspace' || parsed.epic.workspaceId !== transfer.assignment.workspaceId
            || parsed.memberProgress.some((member) => !transfer.assignment!.repositoryDirectories.includes(member.repositoryDirectory)))) {
            throw new Error('Epic outside workspace assignment');
          }
          this.observer.item(parsed, output.transferId, transfer.metadata);
        }
      } else {
        if (transfer.itemIndex !== 0) throw new Error('Repeated output item');
        const parsed = (this.acceptLegacyProposals ? dashboardOutputItemSchema : outputItemSchema).parse(item);
        if (parsed.kind === 'pending' || parsed.kind === 'running') this.applyState(parsed.state, transfer.metadata);
        else {
          const toolOperation = parsed.kind === 'tool_started' || parsed.kind === 'tool_completed' ? parsed.entry.context?.operationId : undefined;
          if ((parsed.kind === 'tool_started' || parsed.kind === 'tool_completed') && toolOperation !== transfer.metadata.operationId) {
            throw new Error('Tool history operation mismatch');
          }
          if ('operationId' in parsed && parsed.operationId !== transfer.metadata.operationId) throw new Error('Output operation mismatch');
          this.observer.output(parsed, transfer.metadata);
        }
      }
      transfer.itemIndex++;
    } catch (error) {
      this.transfers.delete(output.transferId);
      if (this.snapshot?.transferId === output.transferId) this.observer.read('incomplete', output.transferId, this.snapshot.mode, this.snapshot);
      throw error;
    }
  }

  private applyState(state: ConversationState, metadata: TransferMetadata): void {
    if (state.conversationId !== this.conversationId || state.revision !== metadata.revision
      || state.running !== null && state.running.operationId !== metadata.operationId) throw new Error('State metadata mismatch');
    if (metadata.revision < this.revision || metadata.stateSequence <= this.sequence) return;
    this.revision = metadata.revision;
    this.sequence = metadata.stateSequence;
    this.observer.state(state, metadata);
  }
}
