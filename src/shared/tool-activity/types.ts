import type { StreamCallContext, StreamEvent } from '../types/provider.js';

export type ToolActivityEvent = Extract<StreamEvent, { type: 'tool_use' | 'tool_result' | 'tool_output' }>;
export type IdentifiedToolActivityEvent = ToolActivityEvent & { data: { id: string }; toolActivity: StreamCallContext };

export interface ToolActivityTurnState {
  operationId: string;
  generation: number;
  finished: boolean;
  history: { entries: ToolActivityEntry[] };
}

export type ToolActivityStatus = 'running' | 'success' | 'failure';

export interface ToolActivityEntry {
  key: string;
  context?: StreamCallContext;
  toolId?: string;
  tool: string;
  input: Record<string, unknown>;
  output: string;
  result?: string;
  status: ToolActivityStatus;
  association: 'matched' | 'unmatched';
  startedAt?: number;
  completedAt?: number;
  startSequence?: number;
  completionSequence?: number;
  transcriptSummaryOnly?: true;
}

export interface ToolActivityPage {
  text: string;
  nextOffset: number;
  hasMore: boolean;
  truncated: boolean;
}

export interface ToolActivityProjection {
  key: string;
  tool: string;
  action: string;
  input: string;
  status: ToolActivityStatus;
  startedAt?: number;
  completedAt?: number;
  startSequence?: number;
  completionSequence?: number;
  durationMs?: number;
  transcriptSummaryOnly?: true;
  result: ToolActivityPage;
}

export interface ToolActivityGroup {
  summary: string;
  entries: ToolActivityProjection[];
}

export type ToolActivityDisplayMode = 'compact' | 'expanded' | 'silent';
