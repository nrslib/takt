import type { ManagerResultEvent } from './managerResult.js';
import type { AcceptedEvent, Admission, ControlEvent, ControlReceipt, EventInput, TurnEvent } from './events.js';
import type { DaemonStateRequest, DaemonStateReply } from './processProtocol.js';
import type { ConversationSnapshot, RuntimeMessage, TurnIdentity, TurnOutcome, TurnResult, TurnStart } from './messages.js';
import type { ConversationHistoryCursor, HistoryPageStatus, WebConversationHistory } from '../../shared/conversations/history.js';
import type { ConversationProgress } from '../../shared/types/conversation-activity.js';
import type { GoalProposalRequest } from '../../shared/types/goal-proposal-request.js';

/** A′ が提供し、D/C/E が受付・制御に使う。invalid な入力の検証は adapter が担う。 */
export interface DaemonIngress {
  accept(input: EventInput): Promise<Admission>;
  control(event: ControlEvent): Promise<ControlReceipt>;
  snapshot(conversationId: string, request?: ConversationSnapshotRequest): Promise<ConversationSnapshot>;
}

export interface ConversationSnapshotRequest {
  toolHistory: boolean;
  webHistory?: WebConversationHistory;
  capture?: (snapshot: ConversationSnapshot) => void;
}

/** A が B に保存させ、再起動時に A が未終了分だけ復元する。running は人の入力を中断し、other を再配信する。 */
export type StoredEvent =
  | { state: 'queued'; event: AcceptedEvent }
  | { state: 'running'; event: AcceptedEvent; turn: TurnIdentity }
  | { state: 'settling'; event: AcceptedEvent; result: TurnResult };

/** B が実装し、A が使う。各更新は atomic・冪等。重複キーは eventId、conversationId/requestId、またはWeb操作ID。 */
export interface EventStore {
  // 発言ごとの agentOverrides を含むイベント全体を保存し、restore/duplicate でも保持する。
  // 失敗時は保存途中のイベントも破棄し、復元で実行しない。
  accept(event: AcceptedEvent): Promise<
    { kind: 'stored' } | { kind: 'duplicate'; event: AcceptedEvent; state: 'queued' | 'running' | 'settling' | 'settled' }
  >;
  markStarted(eventId: string, turn: TurnIdentity): Promise<void>;
  // apply の前に結果を durable にし、再起動時も provider を呼び直さない。
  saveResult(eventId: string, result: TurnResult): Promise<void>;
  // 開始保存に失敗したときは、同じ世代の開始記録が公開済みの場合だけ結果を保存する。
  saveResultIfStarted(eventId: string, result: TurnResult): Promise<boolean>;
  // 開始保存の期限が尽きたターンの失敗結果を、ストレージ復旧後に queued または running から保存する。
  saveResultAfterStartFailure(eventId: string, result: TurnResult): Promise<void>;
  // deferred はターンだけを終え、元イベントを queued に戻す。
  markSettled(eventId: string, result: TurnResult): Promise<void>;
  restore(recordProgress?: EventRestoreProgress): Promise<{ lastAcceptedSequence: number; pending: AsyncIterable<StoredEvent> }>;
}

export type EventRestoreProgress = () => Promise<void>;

/** A のキュー実装を dispatcher が使う。add は保存前の順序予約、confirm は永続化完了。pending は保留以外の未終了分（実行中も含む）。 */
export interface TurnQueues {
  add(event: AcceptedEvent): void;
  confirm(eventId: string): void;
  peekNext(conversationState: (conversationId: string) => 'ready' | 'busy' | 'settlement_failed'): AcceptedEvent | undefined;
  markStarted(eventId: string): void;
  defer(eventId: string): void;
  resumeGoal(target: { repositoryDirectory: string; goalId: string } | { conversationId: string; goalId: string }): void;
  remove(eventId: string): void;
  pending(conversationId: string): readonly AcceptedEvent[];
}

// 確定前の結果は apply が配送するため、読み取りでは settled の結果だけを返す。
export type ConversationTurn = { operationId: string; message?: string; acceptedSequence: number; pending: boolean;
  goalProposalRequest?: GoalProposalRequest; proposalImages?: readonly string[];
  outcome?: TurnOutcome; retainResultAfterClear?: true; suppressProposalNotice?: true };

export type ConversationTurnPage<T> = { status: HistoryPageStatus; entries: readonly T[]; hasOlder: boolean; clearedThrough?: number };

export interface ConversationTurns {
  readTurns(conversationId: string): Promise<readonly ConversationTurn[]>;
  knownClearBoundary?(conversationId: string): number | undefined;
  readTurnPage?<T>(conversationId: string, before: ConversationHistoryCursor | undefined,
    reportedOperations: Pick<ReadonlySet<string>, 'has'>, entries: (turn: ConversationTurn, includeResult: boolean) => Promise<readonly T[]>): Promise<ConversationTurnPage<T>>;
}

/** 開始済みの Slack 投稿を、応答または失敗まで追跡する。 */
export type TrackSlackPost = <T>(response: Promise<T>) => Promise<T>;

/** daemon の保存所有者。apply は turn と change.operationId で冪等にする。 */
export interface ConversationOwner {
  begin(turn: TurnIdentity, event: TurnEvent): Promise<void>;
  inquiry(notice: import('./messages.js').InquiryNotice): Promise<void>;
  apply(result: TurnResult, trackSlackPost?: TrackSlackPost): Promise<void>;
  deliverTurnNotifications?(result: TurnResult, trackSlackPost?: TrackSlackPost): Promise<void>;
  publishSettledResult?(result: TurnResult): Promise<void>;
  progress(turn: TurnIdentity, message: ConversationProgress, signal: AbortSignal): Promise<void>;
  snapshot(conversationId: string, request: ConversationSnapshotRequest): Promise<ConversationSnapshot>;
}

/** C が実装し、A′ が開始・中断を送る。start は待たず、終了は必ず bus.post(turn_finished) で通知する。 */
export interface TurnRunner {
  start(input: TurnStart, signal: AbortSignal): void;
  resultCommitted(turn: TurnIdentity): void;
  interrupt(turn: TurnIdentity): void;
  // IPC の通知だけでなく、所有する実プロセスの終了と全ターンの終了通知まで待つ。
  close(): Promise<void>;
}

/** B/D が実装。対象・世代・期待版・操作 ID を検証し、業務判断は行わない。
 * 保存確定前に signal を再確認し、取消時も副作用と後始末が終了してから Promise を完了する。
 * 取消より先に確定した保存は成功を返してよい。dispatcher は全要求の完了後に結果を反映する。
 */
export interface DaemonStateOwner {
  handle(turn: TurnIdentity, request: DaemonStateRequest, signal: AbortSignal,
    context?: ManagerResultEvent | { kind: 'human_instruction'; occurredAt: string } | {
      kind: 'human_approval'; proposalId: string; revision: number; occurredAt?: string; createIssue?: true
    }): Promise<DaemonStateReply>;
}

/** 進捗・終了と、daemon が所有する限定状態の操作だけを受ける。 */
export interface DaemonBus {
  post(message: RuntimeMessage): Promise<void>;
  request(turn: TurnIdentity, request: DaemonStateRequest, signal: AbortSignal): Promise<DaemonStateReply>;
}

/** 監視・通信の終了確認。ターン子は TurnRunner だけが所有する。 */
export interface DaemonResources {
  close(): Promise<void>;
}

/** A が保存失敗を作り、組立側がログに記録する。 */
export interface DispatchFailure {
  phase: 'accept' | 'start' | 'settle' | 'progress';
  event: AcceptedEvent;
  error: unknown;
}
