import type { ConversationActivity } from '../../shared/types/conversation-activity.js';
import { PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME } from '../../shared/types/provider.js';
import { previewResponseTool, selectRecentResponseTools } from '../../shared/tool-activity/response-preview.js';
import type { ConversationClientSnapshot } from '../manager/conversationIpcClient.js';
import type { ResponseProgress } from './director-api.js';
import { dashboardId } from './director-view-data.js';

function activityLabel(activity: ConversationActivity | undefined): string | undefined {
  switch (activity?.kind) {
    case 'thinking': return '内容を検討中';
    case 'responding': return '返答を作成中';
    case 'tool': return activity.tool === PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME ? '返答を作成中' : 'ツールを実行中';
    default: return undefined;
  }
}

export function responseProgress(snapshot: ConversationClientSnapshot & { activity?: ConversationActivity }): ResponseProgress | undefined {
  const running = snapshot.state?.running;
  if (snapshot.connection !== 'connected' || snapshot.readStatus !== 'complete' || running?.generation === undefined) return undefined;

  const projected = snapshot.items.find((item) => item.kind === 'web_history')?.responseTools;
  const activeHistory = snapshot.items.find((item) => item.kind === 'tool_history' && !item.history.finished
    && item.history.operationId === running.operationId && item.history.generation === running.generation);
  const legacy = activeHistory?.kind === 'tool_history'
    ? selectRecentResponseTools(activeHistory.history.history.entries).map(previewResponseTool) : [];
  const previews = projected?.operationId === running.operationId && projected.generation === running.generation ? projected.tools : legacy;
  const tools = previews.map(({ key, ...tool }) => ({ ...tool, id: dashboardId(key) }));
  const label = activityLabel(snapshot.activity);
  return label === undefined && tools.length === 0 ? undefined : { label, tools };
}
