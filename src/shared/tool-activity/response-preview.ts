import { z } from 'zod/v4';
import { PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME } from '../types/provider.js';
import { truncateUtf8 } from '../utils/utf8.js';
import { projectToolActivity } from './presentation.js';
import { ManagerToolActivityEntrySchema } from './schema.js';
import type { ToolActivityEntry } from './types.js';

export const MAX_RESPONSE_TOOL_PREVIEWS = 3;
const PREVIEW_BYTES = 240;

export const ResponseToolPreviewSchema = ManagerToolActivityEntrySchema.pick({ key: true, tool: true, status: true }).extend({
  durationMs: z.number().nonnegative().optional(), operation: z.string().optional(), preview: z.string().optional(),
}).strict();
export type ResponseToolPreview = z.infer<typeof ResponseToolPreviewSchema>;

function compareRecency(a: ToolActivityEntry, b: ToolActivityEntry): number {
  return (a.completionSequence ?? a.startSequence ?? 0) - (b.completionSequence ?? b.startSequence ?? 0);
}

export function selectRecentResponseTools(entries: readonly ToolActivityEntry[]): ToolActivityEntry[] {
  // 実行中のツールが後から完了したツールに押し出されないようにする。
  return entries.filter(({ tool }) => tool !== PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME)
    .sort((a, b) => Number(a.status === 'running') - Number(b.status === 'running') || compareRecency(a, b))
    .slice(-MAX_RESPONSE_TOOL_PREVIEWS)
    .sort(compareRecency);
}

export function previewResponseTool(entry: ToolActivityEntry): ResponseToolPreview {
  const { key, tool, action, input, status, durationMs, result, transcriptSummaryOnly } = projectToolActivity(entry);
  const row: ResponseToolPreview = { key, tool, status, durationMs };
  if (transcriptSummaryOnly) return row;
  const operation = input || (action === tool ? undefined : action);
  const line = result.text.split('\n').find((candidate) => candidate.trim() !== '');
  if (line === undefined) return { ...row, operation };
  const preview = truncateUtf8(line, PREVIEW_BYTES).value;
  return { ...row, operation, preview: preview.length < line.length ? `${preview}…` : preview };
}
