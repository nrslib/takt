import type { ConversationAssignment, ConversationRecord } from '../../infra/conversations/schema.js';
import type { OperationResult, ProposalReference, SnapshotRead, SnapshotItem, QuestionTarget } from '../../features/manager/conversationPort.js';
import type { GoalQuestion } from '../../infra/goals/schema.js';
import type { ManagerDelegationRef } from './managerResult.js';
import type { AcceptedEvent, TurnEvent } from './events.js';
import type { AssistantCliOverrides } from '../config/provider-resolution.js';
import type { ConversationProgress } from '../../shared/types/conversation-activity.js';

export interface TurnIdentity {
  conversationId: string;
  operationId: string;
  generation: number;
}

export interface ConversationSession {
  imageAttachmentIds?: string[];
  provider: string;
  model: string | null;
  sessionId: string | null;
  contextKey?: string;
  agentOverrides?: AssistantCliOverrides;
}

/** version は条件付き保存の版。提案の revision とは独立して増える。 */
export interface ConversationTurnState {
  version: number;
  assignment: ConversationAssignment;
  session: ConversationSession;
  revision: number;
  proposals: ConversationRecord['proposals'];
  approvals: ConversationRecord['approvals'];
  registrationRecovery?: ConversationRecord['registrationRecovery'];
  interruptedMessage?: string | null;
  interruptedImageAttachmentIds?: string[];
}

/** 同じ operationId の再反映は、版の検証より先に保存済みの結果を返す。 */
export interface ConversationChange {
  operationId: string;
  expectedVersion: number;
  session?: ConversationSession;
  proposal?: { revision: number; proposals: ConversationRecord['proposals'] };
  approvals?: ConversationRecord['approvals'];
  registrationRecovery?: ConversationRecord['registrationRecovery'] | null;
  interruptedMessage?: string | null;
  interruptedImageAttachmentIds?: string[];
}

export interface TurnStart {
  // C は event.event の発言ごとの agentOverrides を準備・設定解決へ渡す。
  event: AcceptedEvent;
  turn: TurnIdentity;
  state: ConversationTurnState;
  managerResultCandidates?: ManagerDelegationRef[];
}

export type TurnOutcome =
  | { kind: 'deferred'; change?: never }
  | { kind: 'completed'; result: OperationResult; change?: ConversationChange;
      proposalEvent?: { proposals: ConversationRecord['proposals']; message: string; reopenProposal?: ProposalReference } }
  | { kind: 'failed'; message: string; change?: ConversationChange }
  // 現ターンの中断処理で確定した session 更新・承認予約の解除等。中断後も反映する。
  // 中断済みターンの completed/failed の change と、別ターン・世代の通知は反映しない。
  | { kind: 'interrupted'; message?: string; change?: ConversationChange };

/** saveResult → apply → markSettled。復元時もこの値だけを再反映する。 */
export interface TurnResult extends TurnIdentity {
  event: AcceptedEvent;
  outcome: TurnOutcome;
}

export type RuntimeMessage =
  | { kind: 'turn_progress'; turn: TurnIdentity; message: ConversationProgress }
  | { kind: 'turn_finished'; turn: TurnIdentity; outcome: TurnOutcome };

export interface InquiryNotice {
  conversationId: string;
  target: QuestionTarget;
  question: GoalQuestion;
}

/** items は遅延生成する。ターン開始の読取は turnState を取得して cancel する。 */
export interface ConversationSnapshot extends SnapshotRead {
  items: AsyncIterable<SnapshotItem & { recordedAt?: string }>;
  queuedMessageCount?: number;
  generation: number | null;
  turnState: ConversationTurnState;
}

export function usesProposalResultForTranscript(outcome: TurnOutcome): boolean {
  return outcome.kind === 'completed' && outcome.proposalEvent !== undefined
    && (outcome.result.kind === 'goal_handed_off' || outcome.result.kind === 'notice'
      || (outcome.result.kind === 'reply' && outcome.proposalEvent.proposals.length === 0))
    && outcome.result.message === outcome.proposalEvent.message;
}

export function conversationMessage(event: TurnEvent): string | undefined {
  return event.kind === 'human_command' && event.command.kind === 'message' && event.command.display !== false
    ? event.command.text : undefined;
}

export function operationResultOf(outcome: Exclude<TurnOutcome, { kind: 'deferred' }>): OperationResult {
  return outcome.kind === 'completed' ? outcome.result : { kind: 'error', code: outcome.kind, message: outcome.message ?? 'Turn interrupted' };
}

export function transcriptResultOf(outcome: Exclude<TurnOutcome, { kind: 'deferred' }>): OperationResult {
  const result = operationResultOf(outcome);
  if (outcome.kind === 'completed' && outcome.proposalEvent !== undefined && 'message' in result
    && result.message === outcome.proposalEvent.message && !usesProposalResultForTranscript(outcome)) return { ...result, message: '' };
  return result;
}
