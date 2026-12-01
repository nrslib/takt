/**
 * Codex stream event handling.
 *
 * Converts Codex SDK events into the unified StreamCallback format
 * used throughout the takt codebase.
 */

import type { AgentFailureCategory } from '../../shared/types/agent-failure.js';
import type { StreamCallback, StreamToolUseEventData } from '../../shared/types/provider.js';

export type CodexEvent = {
  type: string;
  [key: string]: unknown;
};

export type CodexItem = {
  id?: string;
  type: string;
  [key: string]: unknown;
};

const CODEX_TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  'command_execution',
  'mcp_tool_call',
  'web_search',
  'file_change',
]);

export function isCodexToolItem(item: CodexItem): boolean {
  return CODEX_TOOL_ITEM_TYPES.has(item.type);
}

/** Tracking state for stream offsets during a single Codex thread run */
export interface StreamTrackingState {
  startedItems: Set<string>;
  outputOffsets: Map<string, number>;
  textOffsets: Map<string, number>;
  thinkingOffsets: Map<string, number>;
  anonymousItemIds: Map<string, string>;
  observedToolUse: boolean;
  activeTool?: StreamToolUseEventData;
}

export function createStreamTrackingState(): StreamTrackingState {
  return {
    startedItems: new Set<string>(),
    outputOffsets: new Map<string, number>(),
    textOffsets: new Map<string, number>(),
    thinkingOffsets: new Map<string, number>(),
    anonymousItemIds: new Map<string, string>(),
    observedToolUse: false,
  };
}

// ---- Stream emission helpers ----

export function extractThreadId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const id = record.id ?? record.thread_id ?? record.threadId;
  return typeof id === 'string' ? id : undefined;
}

export function emitInit(
  onStream: StreamCallback | undefined,
  model: string | undefined,
  sessionId: string | undefined,
): void {
  if (!onStream) return;
  onStream({
    type: 'init',
    data: {
      model: model || 'codex',
      sessionId: sessionId || 'unknown',
    },
  });
}

export function emitText(onStream: StreamCallback | undefined, text: string): void {
  if (!onStream || !text) return;
  onStream({ type: 'text', data: { text } });
}

export function emitThinking(onStream: StreamCallback | undefined, thinking: string): void {
  if (!onStream || !thinking) return;
  onStream({ type: 'thinking', data: { thinking } });
}

export function emitToolUse(
  onStream: StreamCallback | undefined,
  tool: string,
  input: Record<string, unknown>,
  id: string,
): void {
  if (!onStream) return;
  onStream({ type: 'tool_use', data: { tool, input, id } });
}

function recordToolUse(
  state: StreamTrackingState,
  tool: string,
  input: Record<string, unknown>,
  id: string,
): void {
  state.observedToolUse = true;
  state.activeTool = { tool, input, id };
}

function clearActiveTool(state: StreamTrackingState, id: string): void {
  if (state.activeTool?.id === id) {
    state.activeTool = undefined;
  }
}

function resolveCodexItemId(item: CodexItem, state: StreamTrackingState): string {
  if (item.id) {
    return item.id;
  }

  const existingId = state.anonymousItemIds.get(item.type);
  if (existingId) {
    return existingId;
  }

  const id = `item_${Math.random().toString(36).slice(2, 10)}`;
  state.anonymousItemIds.set(item.type, id);
  return id;
}

function releaseAnonymousItemId(item: CodexItem, state: StreamTrackingState, id: string): void {
  if (item.id) {
    return;
  }

  if (state.anonymousItemIds.get(item.type) === id) {
    state.anonymousItemIds.delete(item.type);
  }
}

export function emitToolResult(
  onStream: StreamCallback | undefined,
  content: string,
  isError: boolean,
  id: string,
  fileChangeApplied = false,
): void {
  if (!onStream) return;
  onStream({
    type: 'tool_result',
    data: { id, content, isError, ...(fileChangeApplied ? { fileChangeApplied: true } : {}) },
  });
}

export function emitToolOutput(
  onStream: StreamCallback | undefined,
  tool: string,
  output: string,
  id: string,
): void {
  if (!onStream || !output) return;
  onStream({ type: 'tool_output', data: { id, tool, output } });
}

export function emitResult(
  onStream: StreamCallback | undefined,
  success: boolean,
  result: string,
  sessionId: string | undefined,
  failureCategory?: AgentFailureCategory,
): void {
  if (!onStream) return;
  onStream({
    type: 'result',
    data: {
      result,
      sessionId: sessionId || 'unknown',
      success,
      error: success ? undefined : result || undefined,
      ...(failureCategory ? { failureCategory } : {}),
    },
  });
}

export function formatFileChangeSummary(changes: Array<{ path?: string; kind?: string }>): string {
  if (!changes.length) return '';
  return changes
    .map((change) => {
      const kind = change.kind ? `${change.kind}: ` : '';
      return `${kind}${change.path ?? ''}`.trim();
    })
    .filter(Boolean)
    .join('\n');
}

export function emitCodexItemStart(
  item: CodexItem,
  onStream: StreamCallback | undefined,
  state: StreamTrackingState,
): void {
  emitCodexItemStartWithId(item, onStream, state, resolveCodexItemId(item, state));
}

function emitCodexItemStartWithId(
  item: CodexItem,
  onStream: StreamCallback | undefined,
  state: StreamTrackingState,
  id: string,
): void {
  if (state.startedItems.has(id)) return;

  switch (item.type) {
    case 'command_execution': {
      const command = typeof item.command === 'string' ? item.command : '';
      recordToolUse(state, 'Bash', { command }, id);
      emitToolUse(onStream, 'Bash', { command }, id);
      state.startedItems.add(id);
      break;
    }
    case 'mcp_tool_call': {
      const tool = typeof item.tool === 'string' ? item.tool : 'Tool';
      const args = (item.arguments ?? {}) as Record<string, unknown>;
      recordToolUse(state, tool, args, id);
      emitToolUse(onStream, tool, args, id);
      state.startedItems.add(id);
      break;
    }
    case 'web_search': {
      const query = typeof item.query === 'string' ? item.query : '';
      recordToolUse(state, 'WebSearch', { query }, id);
      emitToolUse(onStream, 'WebSearch', { query }, id);
      state.startedItems.add(id);
      break;
    }
    case 'file_change': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const summary = formatFileChangeSummary(changes as Array<{ path?: string; kind?: string }>);
      recordToolUse(state, 'Edit', { file_path: summary || 'patch' }, id);
      emitToolUse(onStream, 'Edit', { file_path: summary || 'patch' }, id);
      state.startedItems.add(id);
      break;
    }
    default:
      break;
  }
}

export function emitCodexItemCompleted(
  item: CodexItem,
  onStream: StreamCallback | undefined,
  state: StreamTrackingState,
): void {
  const id = resolveCodexItemId(item, state);

  switch (item.type) {
    case 'reasoning': {
      const text = typeof item.text === 'string' ? item.text : '';
      if (text) {
        const prev = state.thinkingOffsets.get(id) ?? 0;
        if (text.length > prev) {
          emitThinking(onStream, text.slice(prev) + '\n');
          state.thinkingOffsets.set(id, text.length);
        }
      }
      break;
    }
    case 'agent_message': {
      const text = typeof item.text === 'string' ? item.text : '';
      if (text) {
        const prev = state.textOffsets.get(id) ?? 0;
        if (text.length > prev) {
          emitText(onStream, text.slice(prev));
          state.textOffsets.set(id, text.length);
        }
      }
      break;
    }
    case 'command_execution': {
      if (!state.startedItems.has(id)) {
        emitCodexItemStartWithId(item, onStream, state, id);
      }
      const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
      if (output) {
        const prev = state.outputOffsets.get(id) ?? 0;
        if (output.length > prev) {
          emitToolOutput(onStream, 'Bash', output.slice(prev), id);
          state.outputOffsets.set(id, output.length);
        }
      }
      const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
      const status = typeof item.status === 'string' ? item.status : '';
      const isError = status === 'failed' || (exitCode !== undefined && exitCode !== 0);
      const content = output || (exitCode !== undefined ? `Exit code: ${exitCode}` : '');
      emitToolResult(onStream, content, isError, id);
      clearActiveTool(state, id);
      break;
    }
    case 'mcp_tool_call': {
      if (!state.startedItems.has(id)) {
        emitCodexItemStartWithId(item, onStream, state, id);
      }
      const status = typeof item.status === 'string' ? item.status : '';
      const isError = status === 'failed' || !!item.error;
      const errorMessage =
        item.error && typeof item.error === 'object' && 'message' in item.error
          ? String((item.error as { message?: unknown }).message ?? '')
          : '';
      let content = errorMessage;
      if (!content && item.result && typeof item.result === 'object') {
        try {
          content = JSON.stringify(item.result);
        } catch {
          content = '';
        }
      }
      emitToolResult(onStream, content, isError, id);
      clearActiveTool(state, id);
      break;
    }
    case 'web_search': {
      if (!state.startedItems.has(id)) {
        emitCodexItemStartWithId(item, onStream, state, id);
      }
      emitToolResult(onStream, 'Search completed', false, id);
      clearActiveTool(state, id);
      break;
    }
    case 'file_change': {
      if (!state.startedItems.has(id)) {
        emitCodexItemStartWithId(item, onStream, state, id);
      }
      const status = typeof item.status === 'string' ? item.status : '';
      const isError = status === 'failed';
      const changes = (Array.isArray(item.changes) ? item.changes : []) as Array<{ path?: string; kind?: string }>;
      const summary = formatFileChangeSummary(changes);
      const fileChangeApplied = status === 'completed' && changes.some(({ kind, path }) =>
        (kind === 'add' || kind === 'delete' || kind === 'update') && typeof path === 'string' && path.trim() !== '',
      );
      emitToolResult(onStream, summary || 'Applied patch', isError, id, fileChangeApplied);
      clearActiveTool(state, id);
      break;
    }
    default:
      break;
  }

  releaseAnonymousItemId(item, state, id);
}

export function emitCodexItemUpdate(
  item: CodexItem,
  onStream: StreamCallback | undefined,
  state: StreamTrackingState,
): void {
  const id = resolveCodexItemId(item, state);

  switch (item.type) {
    case 'command_execution': {
      if (!state.startedItems.has(id)) {
        emitCodexItemStartWithId(item, onStream, state, id);
      }
      const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
      if (output) {
        const prev = state.outputOffsets.get(id) ?? 0;
        if (output.length > prev) {
          emitToolOutput(onStream, 'Bash', output.slice(prev), id);
          state.outputOffsets.set(id, output.length);
        }
      }
      break;
    }
    case 'agent_message': {
      const text = typeof item.text === 'string' ? item.text : '';
      if (text) {
        const prev = state.textOffsets.get(id) ?? 0;
        if (text.length > prev) {
          emitText(onStream, text.slice(prev));
          state.textOffsets.set(id, text.length);
        }
      }
      break;
    }
    case 'reasoning': {
      const text = typeof item.text === 'string' ? item.text : '';
      if (text) {
        const prev = state.thinkingOffsets.get(id) ?? 0;
        if (text.length > prev) {
          emitThinking(onStream, text.slice(prev));
          state.thinkingOffsets.set(id, text.length);
        }
      }
      break;
    }
    case 'file_change':
    case 'mcp_tool_call':
    case 'web_search': {
      if (!state.startedItems.has(id)) {
        emitCodexItemStartWithId(item, onStream, state, id);
      }
      break;
    }
    default:
      break;
  }
}
