import type { ConversationHistoryCursor, HistoryPageStatus } from '../../shared/conversations/history.js';
import type { ConversationModel } from '../../shared/types/conversation-model.js';
import type { ResolvedWorkflowDraftStep } from './workflow-draft-step.js';
import { DIRECTOR_IMAGE_BASE64_LIMIT, DIRECTOR_IMAGE_COUNT_LIMIT, DIRECTOR_TEXT_LIMIT } from '../../shared/types/director-command-limits.js';
import { z } from 'zod/v4';
import { preparedNoticeId, type MessageAttachment } from '../../shared/conversations/message-attachment.js';
import type { InspectedWorker } from '../../core/worker-pool/inspection.js';
import type { ResponseToolPreview } from '../../shared/tool-activity/response-preview.js';
import { GoalProposalModeSchema, type GoalProposalRequest } from '../../shared/types/goal-proposal-request.js';

export const DIRECTOR_ID = 'director';

export const opaqueId = z.string().regex(/^[a-f0-9]{64}$/u);
const managerDestination = z.string().regex(/^manager-[a-f0-9]{64}$/u);
export const destination = z.union([z.literal(DIRECTOR_ID), managerDestination]);
export const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const text = z.string().trim().min(1).max(DIRECTOR_TEXT_LIMIT);
const clientOperationId = z.uuid().optional();
const proposalReference = z.object({ proposalId: z.uuid(), revision }).strict().optional();
const proposalDecision = z.object({ kind: z.literal('proposal'), target: destination, proposalId: z.uuid(), revision, clientOperationId }).strict();

const messageCommand = z.object({
  kind: z.literal('message'), target: destination, goal: opaqueId.optional(), preparedNotice: preparedNoticeId.optional(),
  proposalReference, text, clientOperationId,
}).strict();

function validMessageReference({ target, goal, proposalReference, preparedNotice }: z.output<typeof messageCommand>): boolean {
  if (preparedNotice !== undefined) return target === DIRECTOR_ID && goal === undefined && proposalReference === undefined;
  return proposalReference === undefined || goal === undefined;
}

export const directorImageRequest = z.object({
  command: z.unknown(),
  images: z.array(z.string().min(1).max(DIRECTOR_IMAGE_BASE64_LIMIT)).min(1).max(DIRECTOR_IMAGE_COUNT_LIMIT),
}).strict();
export const directorImageCommand = messageCommand.extend({ text: z.string().trim().max(DIRECTOR_TEXT_LIMIT) }).refine(validMessageReference);

const createProposalCommand = z.object({ kind: z.literal('create-proposal'), target: destination.optional(),
  mode: GoalProposalModeSchema, comment: text.optional(), clientOperationId, goal: opaqueId.optional(), proposalReference }).strict();

export const directorCommand = z.discriminatedUnion('kind', [
  messageCommand.refine(validMessageReference),
  createProposalCommand.refine(({ mode, goal, proposalReference }) => {
    if (goal !== undefined) return mode === 'single' && proposalReference === undefined;
    return proposalReference === undefined || mode === 'single';
  }),
  z.object({ kind: z.literal('inquiry'), inquiry: opaqueId, text: text.optional(), report: z.enum(['completed', 'unable']).optional(), clientOperationId }).strict(),
  z.object({ kind: z.literal('goal-execution'), goal: opaqueId, action: z.enum(['pause', 'resume']), clientOperationId }).strict(),
  z.object({ kind: z.literal('delete-goal'), goal: opaqueId, confirmation: opaqueId, clientOperationId }).strict(),
  z.object({ kind: z.literal('interrupt-response'), target: destination, operationId: z.uuid(),
    generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict(),
  z.object({ kind: z.literal('verify-proposal-quint'), target: destination, proposalId: z.uuid(), revision, clientOperationId }).strict(),
  z.discriminatedUnion('approve', [
    proposalDecision.extend({ approve: z.literal(true), createIssue: z.boolean().optional() }),
    proposalDecision.extend({ approve: z.literal(false) }),
  ]),
]);

export type DirectorCommand = z.input<typeof directorCommand>;
export type OperationReceipt = { operationId: string; eventId: string; status: 'pending'; target: string };
export type CommandReceipt = { operationId: string; status?: never } | OperationReceipt;
export type AcceptanceResult = { status: 'unconfirmed' } | { status: 'accepted'; receipt: CommandReceipt };
export type DirectorOperationResult = {
  status: 'pending' | 'saved' | 'failed' | 'completed' | 'unconfirmed';
  message?: string;
};

type NamedItem = { id: string; name: string };
export type BoardRun = { taskId: string; workerName: string };
export type BoardTask = { id: string; name: string; workflow?: string; currentStep?: string; run?: BoardRun };
export type BoardActivity =
  | { status: 'running' | 'finishing' | 'queued'; tasks: readonly BoardTask[] }
  | { status: 'waiting' | 'unavailable' };
export type DisplaySpecifications = { gherkin?: string; quint?: string; alloy?: string };
type GoalReference = { url: string; number: number };
export type SavedGoalDetails = {
  hasSummary?: boolean;
  specifications?: DisplaySpecifications;
  pullRequest?: GoalReference;
  trackingIssue?: GoalReference;
};
export type GoalAttention = 'answer' | 'paused' | 'failed';
export type Goal = {
  id: string;
  goalId: string;
  managerId: string;
  repository: string;
  repositoryId: string;
  title?: string;
  objective: string;
  acceptanceCriteriaVersion?: number;
  lane: 'work' | 'merge' | 'done';
  attentionReasons?: readonly GoalAttention[];
  executionStatus: 'active' | 'paused' | 'aborted';
  deletionVersion?: string;
  preparedPrNumber?: number;
  activity?: BoardActivity;
};
export type Inquiry = {
  id: string;
  kind: 'question' | 'operation';
  body: string;
  goal?: string;
  source?: string;
  objective?: string;
  options?: readonly string[];
  recommendation?: string;
  operation?: { toolName: string; args: string };
};
export type Inventory = {
  managers: readonly (NamedItem & { repositories: readonly NamedItem[] })[];
  goals: readonly Goal[];
  inquiries: readonly Inquiry[];
  running: boolean;
  incomplete: boolean;
};

export type HistoryEntry = { id: string; sequence: number; role: 'user' | 'assistant'; text: string; speech?: true;
  operationNotice?: true; attachment?: MessageAttachment; goalProposalRequest?: GoalProposalRequest; proposalImages?: readonly string[] };
export type HistoryCursor = ConversationHistoryCursor;
export type Proposal = {
  proposalId: string;
  revision: number;
  repository: string;
  title: string;
  objective: string;
  acceptanceCriteria: readonly string[];
  compatibility?: string;
  constraints: readonly string[];
  outOfScope: readonly string[];
  specifications?: DisplaySpecifications;
  quintVerified?: true;
  goalRevisionDetails?: string;
};
export type ProposalSummary = Pick<Proposal, 'proposalId' | 'revision' | 'repository' | 'title'>;
export type ManagerProposals = {
  proposals: readonly (ProposalSummary & { target: string })[];
  incomplete: boolean;
};
export type BoardProposal = ProposalSummary & {
  managerId?: string;
  repositoryId: string;
};
export type PreparedNotice = {
  id: string;
  recordedAt: string;
  heading: string;
  detail: string;
  pullRequest?: { url: string; number: number };
};
export type RunningResponse = { operationId: string; generation: number };
export type ResponseToolActivity = Omit<ResponseToolPreview, 'key'> & { id: string };
export type ResponseProgress = {
  label?: string;
  tools: readonly ResponseToolActivity[];
};
export type ConversationPage = {
  conversationModel?: ConversationModel | 'loading';
  preparedNotices?: readonly PreparedNotice[];
  messages: readonly HistoryEntry[];
  next: HistoryCursor | null;
  clearedThrough?: number;
  historyStatus?: Exclude<HistoryPageStatus, 'ready'>;
  running: boolean;
  incomplete: boolean;
  queuedMessages?: number;
  runningResponse?: RunningResponse;
  responseProgress?: ResponseProgress;
  quintProposalVerification?: true;
  proposalIssueChoice?: true;
  proposalDiscussion?: true;
  proposalDecisionsUnavailable?: true;
  proposalListIncomplete?: true;
  verifyingProposal?: { proposalId: string; revision: number };
  proposals: readonly Proposal[];
};
export type DashboardState = {
  webOperationIds?: true;
  goalExecutionUnavailable?: true;
  directorGoalDeletion?: true;
  inventory: Inventory;
  managerProposals?: ManagerProposals;
  boardProposals?: readonly BoardProposal[];
  conversation?: ConversationPage;
  preparedNotices?: readonly PreparedNotice[];
};

type WorkerTask = NamedItem & {
  managerId?: string;
  repository: string;
  status: 'running' | 'reserved' | 'incomplete' | 'unobserved';
};
export type WorkerLastTask = NamedItem & {
  repository: string;
  status: 'completed' | 'failed' | 'exceeded' | 'pr_failed';
  completedAt: string;
};
export type Worker = Pick<InspectedWorker, 'kind' | 'status' | 'name'> & {
  tasks: readonly WorkerTask[];
  historyIncomplete?: true;
  lastTask?: WorkerLastTask;
};
export type WorkerListing = { workers: readonly Worker[]; availability?: 'unsupported' };
export type LogSubject = { agent: string } | { task: string };
export type AgentLogEvent = { type: string; message: string; timestamp?: string; status?: string; step?: string; phase?: number;
  goalProposalMode?: GoalProposalRequest['mode'] };
export type AgentLog = {
  status: 'available' | 'empty' | 'incomplete' | 'unavailable';
  events?: readonly AgentLogEvent[];
  run?: { workflow: string; currentStep?: string; phase?: number };
};

export type WorkerWorkflow = {
  name: string;
  initialStep: string;
  currentStep?: number;
  steps: readonly (ResolvedWorkflowDraftStep & { readonly title: string })[];
};
