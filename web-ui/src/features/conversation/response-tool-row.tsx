import type { ResponseToolActivity } from '../../../../src/features/web-ui/director-api.js';

const STATUS_LABEL: Record<ResponseToolActivity['status'], string> = {
  running: '実行中',
  success: '成功',
  failure: '失敗',
};

export function ResponseToolRow({ tool }: { tool: ResponseToolActivity }) {
  const { tool: name, operation, status, durationMs, preview } = tool;
  return <li className="conversation-tool" data-status={status}>
    <strong className="conversation-tool-name" title={name}>{name}</strong>
    {operation !== undefined && <span className="conversation-tool-operation" title={operation}>{operation}</span>}
    <span className="conversation-tool-status">{STATUS_LABEL[status]}</span>
    {durationMs !== undefined && <span className="conversation-tool-duration">{durationMs} ms</span>}
    {preview !== undefined && <span className="conversation-tool-preview" title={preview}>{preview}</span>}
  </li>;
}
