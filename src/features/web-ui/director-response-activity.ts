import type { ConversationActivity } from '../../shared/types/conversation-activity.js';
import { PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME } from '../../shared/types/provider.js';
import { projectToolActivity } from '../../shared/tool-activity/presentation.js';
import type { ToolActivityEntry } from '../../shared/tool-activity/types.js';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import type { ConversationClientSnapshot } from '../manager/conversationIpcClient.js';
import type { ResponseProgress, ResponseToolActivity } from './director-api.js';
import { dashboardId } from './director-view-data.js';

const RECENT_TOOLS = 3;
const PREVIEW_BYTES = 240;

function activityLabel(activity: ConversationActivity | undefined): string | undefined {
  switch (activity?.kind) {
    case 'thinking': return '内容を検討中';
    case 'responding': return '返答を作成中';
    case 'tool': return activity.tool === PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME ? '返答を作成中' : 'ツールを実行中';
    default: return undefined;
  }
}

function displayTool(entry: ToolActivityEntry): ResponseToolActivity {
  const { tool, action, input, status, durationMs, result, transcriptSummaryOnly } = projectToolActivity(entry);
  const row: ResponseToolActivity = { id: dashboardId(entry.key), tool, status, durationMs };
  if (transcriptSummaryOnly) return row;
  const operation = input || (action === tool ? undefined : action);
  const line = result.text.split('\n').find((candidate) => candidate.trim() !== '');
  if (line === undefined) return { ...row, operation };
  const preview = truncateUtf8(line, PREVIEW_BYTES).value;
  return { ...row, operation, preview: preview.length < line.length ? `${preview}…` : preview };
}

function latestSequence(entry: ToolActivityEntry): number {
  return entry.completionSequence ?? entry.startSequence ?? 0;
}

function compareRecency(a: ToolActivityEntry, b: ToolActivityEntry): number {
  return latestSequence(a) - latestSequence(b);
}

export function responseProgress(snapshot: ConversationClientSnapshot & { activity?: ConversationActivity }): ResponseProgress | undefined {
  const running = snapshot.state?.running;
  if (snapshot.connection !== 'connected' || snapshot.readStatus !== 'complete' || running?.generation === undefined) return undefined;

  const activeHistory = snapshot.items.find((item) => item.kind === 'tool_history' && !item.history.finished
    && item.history.operationId === running.operationId && item.history.generation === running.generation);
  // 実行中のツールが後から完了したツールに押し出されないようにする。
  const tools = activeHistory?.kind === 'tool_history'
    ? activeHistory.history.history.entries
      .filter(({ tool }) => tool !== PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME)
      .sort((a, b) => Number(a.status === 'running') - Number(b.status === 'running') || compareRecency(a, b))
      .slice(-RECENT_TOOLS)
      .sort(compareRecency)
      .map(displayTool)
    : [];
  const label = activityLabel(snapshot.activity);
  return label === undefined && tools.length === 0 ? undefined : { label, tools };
}
