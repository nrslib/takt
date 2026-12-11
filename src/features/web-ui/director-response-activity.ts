import type { ConversationActivity } from '../../shared/types/conversation-activity.js';
import type { ToolActivityEntry } from '../../shared/tool-activity/types.js';
import type { ConversationClientSnapshot } from '../manager/conversationIpcClient.js';
import type { ResponseActivity } from './director-api.js';

const RECENT_EVENTS = 2;

type ToolProgress = ResponseActivity['events'][number] & { sequence: number };

function toolLabels(tool: string): { action: string; completion?: string } {
  switch (tool.replace(/^mcp__takt_director__|^takt_director_(?=takt_)/u, '')) {
    case 'takt_list_goals':
    case 'takt_get_goal':
    case 'takt_list_goal_activity': return { action: 'ゴールの状況を確認' };
    case 'takt_list_manager_inquiries':
    case 'takt_list_goal_questions':
    case 'takt_get_goal_question': return { action: '問合せを確認' };
    case 'takt_list_managers': return { action: '担当Managerを確認' };
    case 'takt_tell_manager': return { action: '担当Managerに依頼', completion: '担当Managerへの依頼の受付結果が返りました' };
    case 'takt_list_director_history':
    case 'takt_get_director_history': return { action: 'これまでのやり取りを確認' };
    case 'takt_get_github_item': return { action: 'GitHubの状況を確認', completion: 'GitHubの確認処理が終了' };
    case 'takt_notify_human': return { action: 'お知らせを処理', completion: 'お知らせの処理が終了' };
    case 'StructuredOutput': return { action: '返答を作成' };
    default: return { action: '処理を実行', completion: '処理が終了' };
  }
}

function activityLabel(activity: ConversationActivity | undefined): string | undefined {
  switch (activity?.kind) {
    case 'thinking': return '内容を検討中';
    case 'responding': return '返答を作成中';
    case 'tool': return `${toolLabels(activity.tool).action}中`;
    default: return undefined;
  }
}

function toolEvents(entry: ToolActivityEntry): ToolProgress[] {
  const { action, completion } = toolLabels(entry.tool);
  const start = entry.startSequence === undefined || entry.startedAt === undefined
    ? [] : [{ at: entry.startedAt, label: `${action}中`, sequence: entry.startSequence }];
  if (entry.status === 'running' || entry.completionSequence === undefined || entry.completedAt === undefined) return start;
  return [...start, {
    at: entry.completedAt,
    label: entry.status === 'failure' ? `${action}（エラー）` : completion ?? `${action}しました`,
    sequence: entry.completionSequence,
  }];
}

export function responseActivity(snapshot: ConversationClientSnapshot & { activity?: ConversationActivity }): ResponseActivity | undefined {
  const running = snapshot.state?.running;
  if (snapshot.connection !== 'connected' || snapshot.readStatus !== 'complete' || running?.generation === undefined) return undefined;

  const recentToolHistory = snapshot.items.find((item) => item.kind === 'tool_history' && !item.history.finished
    && item.history.operationId === running.operationId && item.history.generation === running.generation);
  // The active snapshot keeps completed tools between polls, including tools that start and finish in one interval.
  const events = recentToolHistory?.kind === 'tool_history'
    ? recentToolHistory.history.history.entries.flatMap(toolEvents).sort((a, b) => a.sequence - b.sequence).slice(-RECENT_EVENTS)
      .map(({ at, label }) => ({ at, label }))
    : [];
  const label = activityLabel(snapshot.activity);
  return label === undefined && events.length === 0 ? undefined : { label, events };
}
