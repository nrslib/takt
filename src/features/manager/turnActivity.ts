import { randomUUID } from 'node:crypto';
import { ConversationActivitySchema, MAX_CONVERSATION_TEXT_BYTES, MAX_TOOL_DESCRIPTION_LENGTH, type ConversationActivity } from '../../shared/types/conversation-activity.js';
import type { StreamEvent } from '../../shared/types/provider.js';
import type { ToolActivityEvent } from '../../shared/tool-activity/types.js';
import type { ManagerTurnInput } from './turnExecutor.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { REDACTED_VALUE } from '../../shared/utils/sensitive-text.js';
import { toDisplayText, toSingleLineText } from '../tui/displayText.js';

const redactedBytes = Buffer.from(REDACTED_VALUE, 'utf8');

export function createToolEventIdentifier(): (event: ToolActivityEvent) => ToolActivityEvent {
  const callId = randomUUID();
  const unidentified = new Map<string, string[]>();
  return (event) => {
    const context = event.toolActivity ?? { callId };
    const pending = unidentified.get(context.callId) ?? [];
    unidentified.set(context.callId, pending);
    const id = event.data.id || (event.type === 'tool_use' ? randomUUID()
      : event.type === 'tool_result' ? event.data.completedToolIds?.[0] ?? pending[0] ?? randomUUID() : pending[0] ?? randomUUID());
    if ((event.type === 'tool_use' || event.type === 'tool_output') && !pending.includes(id)) pending.push(id);
    if (event.type === 'tool_result') {
      const completed = [id, ...(event.data.completedToolIds ?? [])];
      for (const value of completed) { const index = pending.indexOf(value); if (index >= 0) pending.splice(index, 1); }
    }
    return { ...event, data: { ...event.data, id }, toolActivity: context } as ToolActivityEvent;
  };
}

export function createTurnActivityReporter(report: (activity: ConversationActivity) => void,
  reportText: (message: string) => void, nativeStructuredOutputToolName: string | undefined) {
  let current: ConversationActivity | undefined;
  const tools = new Map<string, Extract<ConversationActivity, { kind: 'tool' }>>();
  let text = '';
  const discard = (): void => {
    text = '';
  };
  const flush = (): void => {
    const message = text;
    discard();
    if (message.trim() === '') return;
    const displayed = toDisplayText(sanitizeSensitiveText(message));
    const bytes = Buffer.from(sanitizeSensitiveText(displayed), 'utf8');
    let start = 0;
    while (start < bytes.length) {
      let end = Math.min(start + MAX_CONVERSATION_TEXT_BYTES, bytes.length);
      while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
      const overlapStart = Math.max(start, end - redactedBytes.length + 1);
      const marker = bytes.subarray(overlapStart, end + redactedBytes.length - 1).indexOf(redactedBytes);
      if (marker >= 0) end = overlapStart + marker;
      reportText(bytes.toString('utf8', start, end));
      start = end;
    }
  };
  const finishTextBlock = (tool: string): void => {
    if (tool === nativeStructuredOutputToolName) discard();
    else flush();
  };
  const onStream = (event: StreamEvent): void => {
    let next: ConversationActivity;
    switch (event.type) {
      case 'thinking': next = { kind: 'thinking' }; break;
      case 'text': {
        text += event.data.text;
        next = { kind: 'responding' };
        break;
      }
      case 'tool_use': {
        finishTextBlock(event.data.tool);
        const rawDescription = event.data.tool === 'Bash' ? event.data.input.description : undefined;
        const description = typeof rawDescription === 'string'
          ? sanitizeSensitiveText(toSingleLineText(rawDescription.replace(/[\r\u2028\u2029]/gu, ' ')).replace(/\s+/gu, ' '))
            .slice(0, MAX_TOOL_DESCRIPTION_LENGTH).replace(/[\uD800-\uDBFF]$/u, '') : '';
        const activity = { kind: 'tool' as const, tool: event.data.tool, ...(description === '' ? {} : { description }) };
        const parsed = ConversationActivitySchema.safeParse(activity);
        if (!parsed.success) return;
        tools.delete(event.data.id);
        tools.set(event.data.id, activity);
        next = activity;
        break;
      }
      case 'tool_result': {
        const completed = event.data.completedToolIds
          ?? (event.data.id === undefined ? [...tools.keys()].slice(-1) : [event.data.id]);
        for (const id of completed) tools.delete(id);
        if (current?.kind !== 'tool') return;
        const tool = [...tools.values()].at(-1);
        next = tool === undefined ? { kind: 'waiting' } : tool;
        break;
      }
      default: return;
    }
    if (current?.kind === next.kind && (current.kind !== 'tool' || next.kind !== 'tool'
      || current.tool === next.tool && current.description === next.description)) return;
    current = next;
    report(next);
  };
  return { onStream, flush, discard, finishTextBlock };
}

/** 通常ツールの開始より前の本文、ツールのイベント、activity の順に知らせる。daemon がその activity を、同じツールの入力の値で伏せられるようにする。 */
export function reportTurnStream(raw: StreamEvent, identify: (event: ToolActivityEvent) => ToolActivityEvent,
  reporter: ReturnType<typeof createTurnActivityReporter>, input: Pick<ManagerTurnInput, 'abortSignal' | 'onProviderOutput' | 'onToolEvent'>): StreamEvent {
  const event = raw.type === 'tool_use' || raw.type === 'tool_result' || raw.type === 'tool_output' ? identify(raw) : raw;
  input.onProviderOutput?.();
  if (input.abortSignal.aborted) return event;
  if (event.type === 'tool_use') reporter.finishTextBlock(event.data.tool);
  if (event.type === 'tool_use' || event.type === 'tool_result' || event.type === 'tool_output') input.onToolEvent?.(event);
  reporter.onStream(event);
  return event;
}
