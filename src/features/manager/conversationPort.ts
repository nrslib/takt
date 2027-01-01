import type { HistoryPageStatus, WebConversationHistory } from '../../shared/conversations/history.js';
import type { ManagerImageAttachmentReference } from '../../shared/types/image-attachments.js';
import type { Goal, GoalAnswerInput, GoalQuestion, ManagerGoalSummary } from '../../infra/goals/schema.js';
import type { InquiryOwner } from '../../infra/goals/standalone-inquiries.js';
import type { ConversationActor, ConversationAssignment, ConversationRecord, PortBinding } from '../../infra/conversations/schema.js';
import type { AssistantCliOverrides } from '../../core/config/provider-resolution.js';
import type { TrackSlackPost } from '../../core/daemon/ports.js';
import type { ManagerAssignment } from './startupResolution.js';
import type { EpicSnapshot } from '../../infra/epics/projection.js';
import type { ManagerDisplayEvent } from './savedEvents.js';
import type { ConversationActivity, ConversationText } from '../../shared/types/conversation-activity.js';
import type { ToolActivityTurnState, ToolActivityEntry } from '../../shared/tool-activity/types.js';
import type { ResponseToolPreview } from '../../shared/tool-activity/response-preview.js';
import type { DirectorNoticeAttribution } from '../director/notificationDisplay.js';
import type { GoalProposalRequest } from '../../shared/types/goal-proposal-request.js';

export type ConversationDisplayAssignment = ManagerAssignment | { readonly kind: 'daemon'; readonly repositoryDirectories: readonly string[] };

export type ConversationModelOverrides = { agent?: AssistantCliOverrides; provider?: string; model?: string };

export type ProposalReference = { proposalId: string; revision: number };
type DirectorGoalTarget = { managerId: string; repositoryDirectory: string; goalId: string };

export type ConversationCommand =
  | { kind: 'message'; text: string; display?: boolean; requestProposal?: boolean; requestProposalBatch?: true;
      goalProposalRequest?: GoalProposalRequest; inheritAgentOverrides?: true; imageAttachmentIds?: string[];
      proposalReference?: ProposalReference; goalRevisionTarget?: DirectorGoalTarget }
  | { kind: 'approve_summary'; proposalId: string; revision: number; conversationId: string; requirePending?: boolean; createIssue?: boolean }
  | { kind: 'verify_summary_quint'; proposalId: string; revision: number; conversationId: string; inheritAgentOverrides?: true }
  | { kind: 'dismiss_summary'; proposalId: string; revision: number; conversationId: string }
  | { kind: 'propose_summary'; conversationId: string; repositoryDirectory?: string; summary: ManagerGoalSummary }
  | { kind: 'answer_question'; target: QuestionTarget; questionId: string; answer: GoalAnswerInput;
      source?: 'tui' | 'slack' }
  | { kind: 'pause_goal' | 'resume_goal'; goalId: string; repositoryDirectory?: string }
  | { kind: 'abort_goal'; goalId: string }
  | { kind: 'delete_goal'; goalId: string; repositoryDirectory?: string }
  | { kind: 'delete_director_goal'; target: DirectorGoalTarget; confirmation?: string }
  | { kind: 'abort_turn'; operationId: string; generation?: number };
export type QuestionTarget = { goalId: string; repositoryDirectory: string } | { goalId: null; owner: InquiryOwner };
export interface ConversationState {
  conversationId: string;
  assignment: ConversationAssignment;
  revision: number;
  proposals: ConversationRecord['proposals'];
  approvals: ConversationRecord['approvals'];
  running: { operationId: string; kind: string; generation?: number; startedAt?: number;
    verification?: { proposalId: string; revision: number } } | null;
  interrupted: boolean;
  queuedMessageCount?: number;
  legacyProposalProtocol?: true;
}
export type ConversationDisplayGoal = Pick<Goal, 'id' | 'title' | 'objective' | 'status' | 'executionStatus'> & {
  repositoryDirectory: string;
  awaitingHumanMerge: boolean;
};

export type SnapshotValue =
  | EpicSnapshot
  | { kind: 'state'; state: ConversationState }
  | { kind: 'tool_history'; history: ToolActivityTurnState; acceptedSequence?: number }
  | { kind: 'user_message'; operationId: string; message: string; acceptedSequence: number; pending: boolean; goalProposalRequest?: GoalProposalRequest; proposalImages?: readonly string[] }
  | { kind: 'turn_result'; operationId: string; acceptedSequence: number; result: OperationResult; directorReport?: { body: string; context: string } }
  | { kind: 'web_history'; interruptibleOperationId?: string; notificationStatus?: Exclude<HistoryPageStatus, 'ready'>;
      page?: { status: HistoryPageStatus; clearedThrough?: number; hasOlder: boolean };
      responseTools?: { operationId: string; generation: number; tools: ResponseToolPreview[] } }
  | { kind: 'assignment'; assignment: ConversationDisplayAssignment; modelOverrides?: ConversationModelOverrides }
  | { kind: 'goal'; goal: ConversationDisplayGoal }
  | { kind: 'director_manager'; manager: ManagerAssignment }
  | { kind: 'director_goal'; goal: ConversationDisplayGoal & { acceptanceCriteriaVersion?: number }; managerId: string;
      needsAttention?: boolean; preparedPr?: { number: number; url: string; head: string } }
  | { kind: 'inquiry'; inquiry: { target: QuestionTarget; question: GoalQuestion; objective?: string } }
  | { kind: 'display_event'; event: ManagerDisplayEvent; directorNotificationRecordedAt?: string; directorNotice?: DirectorNoticeAttribution };
export type SnapshotItem = SnapshotValue | { kind: 'remove'; key: string };
export type SnapshotMode = 'initial' | 'delta';
export interface OutputVersion { revision: number; stateSequence: number; operationId: string | null }
export interface SnapshotRead extends OutputVersion {
  transferId: string;
  conversationId: string;
  mode: SnapshotMode;
  items: AsyncIterable<SnapshotItem>;
  complete(): void;
  cancel(): void;
}
export type Submission = { kind: 'accepted'; operationId: string; eventId?: string; acceptedSequence?: number; queuedMessageCount?: number; terminalReplay?: true }
  | { kind: 'error'; code: string; message: string };
export type OperationResult =
  | { kind: 'goal_handed_off'; revision: number; managerId: string; operationId: string; message: string }
  | { kind: 'reply'; message: string }
  | { kind: 'notice'; message: string }
  | { kind: 'proposal_created'; proposal: { revision: number; repositoryDirectory: string }; message: string }
  | { kind: 'goal_registered'; goal: Goal; skippedTrackingIssue?: import('../../infra/goals/registration-issue-schema.js').TrackingIssueAttempt }
  | { kind: 'answer_saved'; answerSaved: boolean; message: string }
  | { kind: 'error'; code: string; message: string; answerSaved?: boolean };
export type PortOutput =
  | { kind: 'snapshot'; read: SnapshotRead }
  | { kind: 'tool_started'; entry: ToolActivityEntry }
  | { kind: 'tool_completed'; entry: ToolActivityEntry }
  | { kind: 'tool_output'; key: string; text: string; tail?: string }
  | { kind: 'activity'; operationId: string; generation: number; activity: ConversationActivity }
  | (ConversationText & { operationId: string; generation: number })
  | { kind: 'user_message'; operationId: string; message: string; goalProposalRequest?: GoalProposalRequest; proposalImages?: readonly string[] }
  | { kind: 'reply' | 'progress'; operationId: string; message: string }
  | { kind: 'pending' | 'running'; state: ConversationState }
  | { kind: 'notice'; id: string; message: string; directorNotice?: DirectorNoticeAttribution }
  | { kind: 'inquiry'; target: QuestionTarget; question: GoalQuestion }
  | { kind: 'result'; operationId: string; result: OperationResult; reopenProposal?: ProposalReference };
export interface ConversationDelivery {
  deliver(conversationId: string, output: PortOutput, version: OutputVersion, signal?: AbortSignal, trackSlackPost?: TrackSlackPost): Promise<
    { kind: 'delivered' } | { kind: 'unavailable'; reason: string }>;
}
export interface ConversationOpen {
  conversationModel?: true;
  webHistory?: WebConversationHistory;
  conversationId: string;
  assignment: ConversationAssignment;
  binding: PortBinding;
  speaker: ConversationActor;
  agentOverrides?: AssistantCliOverrides;
}
export interface ConversationInput {
  open(input: ConversationOpen, delivery: ConversationDelivery, enqueueSnapshot?: (read: SnapshotRead, attachmentId: string) => void): Promise<{ attachmentId: string; read: SnapshotRead }>;
  submit(input: { attachmentId: string; requestId: string; speaker: ConversationActor; command: ConversationCommand; directorWeb?: true }): Promise<Submission>;
  prepareImage(input: { attachmentId: string; sourcePath: string; handedOff?: true }): Promise<ManagerImageAttachmentReference>;
  snapshot(attachmentId: string, options?: { enqueueSnapshot?: (read: SnapshotRead) => void }): Promise<SnapshotRead>;
  detach(attachmentId: string): void;
}
export interface ConversationIpcInput extends ConversationInput {
  openImageInputDirectory(attachmentId: string): Promise<string>;
}
export interface ConversationPort<Endpoint> {
  resolve(endpoint: Endpoint): Promise<ConversationOpen>;
  delivery: ConversationDelivery;
}
