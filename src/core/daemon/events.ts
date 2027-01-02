import { z } from 'zod/v4';
import type { ManagerResultEvent } from './managerResult.js';
import type { GoalRevisionEvent } from './goalRevision.js';
import type { ApprovedDirectorGoal } from './goalRegistration.js';
import type { WaitCommandCompleted } from './waitCommand.js';
import type { EpicEvent } from './epicEvent.js';
import type { ConversationActor, DirectorMessageOrigin } from '../../infra/conversations/schema.js';
import type { GoalExecutionOrigin, GoalQuestion, GoalTaskResult } from '../../infra/goals/schema.js';
import type { ConversationCommand } from '../../features/manager/conversationPort.js';
import type { AssistantCliOverrides } from '../config/provider-resolution.js';

/** F が入力を検証して作り、D が会話操作として使う。 */
export type HumanCommand = Exclude<ConversationCommand, { kind: 'abort_turn' | 'answer_question' }>;

/** C/E が実行結果から作り、C/D が同じ実行の照合に使う。 */
export interface TaskRef {
  repositoryDirectory: string;
  goalId: string;
  taskName: string;
  runSlug?: string;
  executionId?: string;
}

const observationId = z.string().min(1).max(128);
export const DirectorStateObservationSchema = z.object({
  kind: z.literal('director_state_changed'), targetId: observationId, generation: observationId, observedAt: z.iso.datetime(),
  managerConversationId: observationId, repositoryDirectory: z.string(), goalId: observationId.nullable(), state: z.string(),
}).strict();

export const DirectorInquiryReminderEventSchema = z.object({
  kind: z.literal('director_inquiry_reminder'), managerId: observationId, questionId: z.uuid(),
  goal: z.object({ repositoryDirectory: z.string(), goalId: z.uuid() }).strict().optional(),
}).strict();

export type DirectorInquiryReminderEvent = z.infer<typeof DirectorInquiryReminderEventSchema>;

/** E が証拠から作り、C/D が状態を再確認して扱う。unknown を死亡とみなさない。 */
export type WatchObservation = {
  targetId: string;
  generation: string;
  observedAt: string;
} & (
  | { kind: 'run_process_lost'; task: TaskRef; pid: number; startTime: string | null }
  | { kind: 'pr_changed'; repositoryDirectory: string; goalId: string; url: string; state: 'MERGED' | 'CLOSED' }
  | { kind: 'pr_conflicting'; repositoryDirectory: string; goalId: string; url: string }
  | { kind: 'pr_mismatch'; repositoryDirectory: string; goalId: string; url: string; reason: string }
  | { kind: 'run_launch_stalled'; repositoryDirectory: string }
  | { kind: 'watch_failed'; reason: string }
  | z.infer<typeof DirectorStateObservationSchema>
);

/** F/C/E が作り、A が優先度を決め、D が同じ会話の文脈で処理する。 */
export type TurnEvent =
  | GoalRevisionEvent
  | EpicEvent
  | WaitCommandCompleted
  | ManagerResultEvent
  // 接続ごとの指定を発言に固定する。session の provider/model は上書き指定の代用にしない。
  | { kind: 'human_command'; command: HumanCommand; speaker: ConversationActor; agentOverrides?: AssistantCliOverrides }
  | { kind: 'inquiry_answer'; command: Extract<ConversationCommand, { kind: 'answer_question' }> }
  | { kind: 'task_completed' | 'task_failed'; task: TaskRef; result: GoalTaskResult }
  | { kind: 'director_message'; directorConversationId: string; text: string; origin?: DirectorMessageOrigin; humanInstructionAt?: string; repositoryDirectory?: string; imageAttachmentIds?: string[]; registration?: ApprovedDirectorGoal; inquiryAnswer?: { questionId: string; question?: string; answer: NonNullable<GoalQuestion['answer']> } }
  | { kind: 'goal_pr_failed'; repositoryDirectory: string; goalId: string; expectedSha: string; reason: string }
  | { kind: 'goal_registered'; repositoryDirectory: string; goalId: string }
  | { kind: 'goal_resumed'; repositoryDirectory: string; goalId: string; origin?: GoalExecutionOrigin }
  | { kind: 'inquiry_answered'; repositoryDirectory: string; goalId: string; questionId: string; answer: NonNullable<GoalQuestion['answer']> }
  | { kind: 'watch_observation'; observation: WatchObservation }
  | DirectorInquiryReminderEvent
  | { kind: 'patrol'; repositoryDirectory?: string; goalIds: string[]; workspaceId?: string; epicIds?: string[] };

export function eventGoalReference(event: TurnEvent): { repositoryDirectory: string; goalId?: string | null } | undefined {
  switch (event.kind) {
    case 'task_completed': case 'task_failed': return event.task;
    case 'goal_pr_failed': case 'goal_registered': case 'goal_resumed': case 'inquiry_answered': case 'goal_revised': return event;
    case 'wait_command_completed': return { repositoryDirectory: event.repositoryDirectory };
    case 'director_message': case 'patrol': return event.repositoryDirectory === undefined ? undefined : { repositoryDirectory: event.repositoryDirectory };
    case 'watch_observation': {
      const observation = event.observation;
      switch (observation.kind) {
        case 'run_process_lost': return observation.task;
        case 'watch_failed': case 'director_state_changed': return undefined;
        default: return observation;
      }
    }
    default: return undefined;
  }
}

/** F が作り、A がキューを経由せず現在の実行だけへ配送する。 */
export type ControlEvent =
  | { kind: 'interrupt'; conversationId: string; operationId: string; generation: number }
  | { kind: 'stop' };

/** F/C/E が作り、A/B が受付と重複排除に使う。受け箱の eventId はファイル再読込でも固定。 */
export interface EventInput {
  eventId: string;
  requestId: string;
  conversationId: string;
  source: 'tui' | 'slack' | 'run' | 'director' | 'watcher' | 'daemon';
  occurredAt: string;
  proposalImages?: string[];
  event: TurnEvent;
}

/** A が最初の await 前に採番し、B が保存、C/D が実行する。sequence は daemon 全体で単調増加。 */
export interface AcceptedEvent extends EventInput {
  operationId: string;
  acceptedSequence: number;
  lane: 'human' | 'other';
}

/** A が永続化後に作り、F/C/E が業務上の受付確認に使う。 */
export type Admission =
  | { kind: 'accepted'; eventId: string; operationId: string; acceptedSequence: number; queuedMessageCount?: number; terminalReplay?: true }
  | { kind: 'rejected'; reason: 'capacity' | 'storage' | 'stopping' | 'request_conflict' | 'verification_pending' | 'conversation_busy' };

/** A が作り、F が中断対象の一致と停止完了を表示する。 */
export type ControlReceipt = { kind: 'interrupted' | 'ignored' | 'stopped' };
