import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { conversationId } from '../../infra/conversations/identity.js';
import { hasFailedGoalWork, isGoalAwaitingHumanMerge, isGoalFinished } from '../../infra/goals/activity.js';
import { compareInquiries } from '../../infra/goals/inquiry-order.js';
import type { WatchTask } from '../../infra/task/taskStateReader.js';
import type { ConversationClientSnapshot } from '../manager/conversationIpcClient.js';
import { isPendingHumanQuestion } from '../manager/inquiryAnswer.js';
import { snapshotItemKey, type SnapshotDisplayItem } from '../manager/snapshotChanges.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import type { AgentLog, AgentLogEvent, BoardActivity, ConversationPage, Goal, HistoryCursor, HistoryEntry, Inventory } from './director-api.js';

export const HISTORY_PAGE_SIZE = 10;
export type DirectorGoal = Extract<SnapshotDisplayItem, { kind: 'director_goal' }>;
export type DirectorInquiry = Extract<SnapshotDisplayItem, { kind: 'inquiry' }>;
export type BoardGoalObservation = Pick<Goal, 'lane' | 'preparedPrNumber'> & { activity?: BoardActivity };

export function dashboardId(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function directorInventory(snapshot: ConversationClientSnapshot) {
  const managers = snapshot.items.flatMap((item) => item.kind === 'director_manager' ? [item.manager] : []);
  const goals = snapshot.items.filter((item): item is DirectorGoal => item.kind === 'director_goal');
  const inquiries = snapshot.items.filter((item): item is DirectorInquiry =>
    item.kind === 'inquiry' && isPendingHumanQuestion(item.inquiry.question));
  return { managers, goals, inquiries, running: snapshot.state?.running != null, incomplete: snapshot.readStatus === 'incomplete' };
}

function sameGoal(inquiry: DirectorInquiry['inquiry']['target'], goal: DirectorGoal['goal']): boolean {
  return inquiry.goalId === goal.id && inquiry.repositoryDirectory === goal.repositoryDirectory;
}

export function goalLane(item: DirectorGoal, inquiries: readonly DirectorInquiry[], tasks?: readonly WatchTask[]): Goal['lane'] {
  const { goal } = item;
  if (isGoalFinished(goal)) return 'done';
  const requiresAnswer = inquiries.some(({ inquiry }) => sameGoal(inquiry.target, goal));
  const failed = tasks === undefined ? item.needsAttention === true : hasFailedGoalWork(goal, tasks);
  if (requiresAnswer || goal.executionStatus === 'paused' || failed) return 'attention';
  if (tasks === undefined ? goal.awaitingHumanMerge : isGoalAwaitingHumanMerge(goal, tasks)) return 'merge';
  return 'work';
}

export function goalMessage(item: DirectorGoal, text: string): string {
  const { id, repositoryDirectory } = item.goal;
  const reference = { goalId: id, repositoryDirectory, managerId: item.managerId };
  return `ゴールに関する相談です。対象のゴールを参照して回答してください。\n${JSON.stringify(reference)}\n\n${text}`;
}

export function displayInventory({ managers, goals, inquiries, running, incomplete }: ReturnType<typeof directorInventory>,
  board?: ReadonlyMap<DirectorGoal, BoardGoalObservation>): Inventory {
  return {
    running,
    incomplete,
    managers: managers.map((manager) => ({
      id: conversationId(manager),
      name: manager.kind === 'workspace' ? manager.name : basename(manager.repositoryDirectory),
      repositories: manager.repositoryDirectories.map((directory) => ({ id: dashboardId(directory), name: basename(directory) })),
    })),
    goals: goals.map((item) => {
      const observed = board?.get(item);
      const lane = observed?.lane ?? goalLane(item, inquiries);
      const unavailable = board !== undefined && observed === undefined && item.goal.executionStatus === 'active' && lane !== 'done';
      return {
        id: dashboardId(snapshotItemKey(item)),
        goalId: item.goal.id,
        managerId: item.managerId,
        repository: basename(item.goal.repositoryDirectory),
        repositoryId: dashboardId(item.goal.repositoryDirectory),
        objective: item.goal.objective,
        lane,
        executionStatus: item.goal.executionStatus,
        preparedPrNumber: observed === undefined ? item.preparedPr?.number : observed.preparedPrNumber,
        activity: unavailable ? { status: 'unavailable' as const } : observed?.activity,
      };
    }),
    inquiries: [...inquiries].sort(({ inquiry: left }, { inquiry: right }) =>
      compareInquiries({ ...left.target, question: left.question }, { ...right.target, question: right.question }),
    ).map((item) => {
      const { question, objective } = item.inquiry;
      return {
        id: dashboardId(snapshotItemKey(item)),
        kind: question.kind === 'operation_request' ? 'operation' as const : 'question' as const,
        body: question.body,
        objective,
        options: question.options,
        recommendation: question.recommendation,
        operation: question.operation === undefined ? undefined : {
          toolName: question.operation.toolName,
          args: sanitizeSensitiveText(question.operation.args),
        },
      };
    }),
  };
}

function resultText(item: Extract<SnapshotDisplayItem, { kind: 'turn_result' }>): string {
  return item.result.kind === 'goal_registered' ? item.result.goal.objective : item.result.message;
}

const AGENT_LOG_LIMIT = 100;
const AGENT_LOG_NOTICE_RESERVE = 20;

function noticeOrder(left: AgentLogEvent, right: AgentLogEvent): number {
  if (left.timestamp === right.timestamp) return 0;
  if (left.timestamp === undefined) return -1;
  if (right.timestamp === undefined) return 1;
  return Date.parse(left.timestamp) - Date.parse(right.timestamp);
}

export function conversationLog(snapshot: ConversationClientSnapshot): AgentLog & { events: AgentLogEvent[] } {
  const activities: AgentLogEvent[] = [];
  const notices: AgentLogEvent[] = [];
  const addMessage = (type: string, message: string): void => {
    if (message !== '') activities.push({ type, message: sanitizeSensitiveText(message) });
  };
  for (const item of snapshot.items) {
    if (item.kind === 'user_message') addMessage('あなた', item.message);
    else if (item.kind === 'turn_result') addMessage(item.result.kind === 'reply' ? '応答' : '処理結果', resultText(item));
    else if (item.kind === 'display_event' && item.event.message !== '') {
      notices.push({ type: '通知', message: sanitizeSensitiveText(item.event.message),
        timestamp: item.directorNotificationRecordedAt });
    } else if (item.kind === 'tool_history') {
      for (const tool of item.history.history.entries) {
        activities.push({ type: 'ツール', message: sanitizeSensitiveText(tool.tool), status: tool.status,
          timestamp: tool.completedAt === undefined ? undefined : new Date(tool.completedAt).toISOString() });
      }
    }
  }
  const running = snapshot.state?.running;
  if (running != null) {
    activities.push({ type: '応答中', message: '', timestamp: running.startedAt === undefined ? undefined : new Date(running.startedAt).toISOString() });
  }
  const activityCount = Math.min(activities.length, AGENT_LOG_LIMIT - Math.min(notices.length, AGENT_LOG_NOTICE_RESERVE));
  const noticeCount = Math.min(notices.length, AGENT_LOG_LIMIT - activityCount);
  const events = [
    ...notices.sort(noticeOrder).slice(notices.length - noticeCount),
    ...activities.slice(activities.length - activityCount),
  ];
  return {
    status: snapshot.readStatus === 'incomplete' ? 'incomplete' : events.length === 0 ? 'empty' : 'available',
    events,
  };
}

export function conversationPage(snapshot: ConversationClientSnapshot, before: HistoryCursor | undefined): ConversationPage {
  const entries = snapshot.items.flatMap((item): HistoryEntry[] => {
    if (item.kind === 'user_message') {
      return [{ id: item.operationId, sequence: item.acceptedSequence, role: 'user', text: sanitizeSensitiveText(item.message) }];
    }
    if (item.kind !== 'turn_result') return [];
    const text = resultText(item);
    return text === '' ? [] : [{ id: item.operationId, sequence: item.acceptedSequence, role: 'assistant', text: sanitizeSensitiveText(text) }];
  }).filter((item) => before === undefined || item.sequence < before.sequence
    || item.sequence === before.sequence && before.reply && item.role === 'user')
    .sort((a, b) => a.sequence - b.sequence || Number(a.role === 'assistant') - Number(b.role === 'assistant'));
  const messages = entries.slice(-HISTORY_PAGE_SIZE);
  const oldest = messages[0];
  const next = entries.length > HISTORY_PAGE_SIZE && oldest !== undefined
    ? { sequence: oldest.sequence, reply: oldest.role === 'assistant' } : null;
  const pending = snapshot.state?.pending;
  return {
    messages,
    next,
    running: snapshot.state?.running != null,
    incomplete: snapshot.readStatus === 'incomplete',
    proposal: pending == null ? null : { revision: pending.revision, repository: basename(pending.repositoryDirectory),
      objective: pending.summary.objective, acceptanceCriteria: pending.summary.acceptanceCriteria,
      constraints: pending.summary.constraints, outOfScope: pending.summary.outOfScope },
  };
}
