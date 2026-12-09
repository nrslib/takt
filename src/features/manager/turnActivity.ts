import { randomUUID } from 'node:crypto';
import { ConversationActivitySchema, MAX_CONVERSATION_TEXT_BYTES, MAX_TOOL_DESCRIPTION_LENGTH, type ConversationActivity } from '../../shared/types/conversation-activity.js';
import type { StreamEvent } from '../../shared/types/provider.js';
import type { ToolActivityEvent } from '../../shared/tool-activity/types.js';
import type { ManagerTurnInput } from './turnExecutor.js';
import { createSensitiveTextStreamRedactor, sanitizeSensitiveText, type SensitiveTextStreamRedactor } from '../../shared/utils/sensitiveText.js';
import { getExecutionSecrets, redactExecutionSecrets, redactExecutionValue } from '../../shared/utils/execution-secrets.js';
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
  const outputs = new Map<string, { event: Extract<ToolActivityEvent, { type: 'tool_output' }>; redactor: SensitiveTextStreamRedactor }>();
  let text = '';
  const discard = (): void => {
    text = '';
  };
  const flush = (): void => {
    const message = text;
    discard();
    if (message.trim() === '') return;
    const displayed = toDisplayText(sanitizeSensitiveText(redactExecutionSecrets(message)));
    const bytes = Buffer.from(sanitizeSensitiveText(redactExecutionSecrets(displayed)), 'utf8');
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
  const redactOutput = (event: Extract<ToolActivityEvent, { type: 'tool_output' }>) => {
    const secrets = getExecutionSecrets();
    if (secrets.length === 0) return event;
    const key = JSON.stringify([event.toolActivity?.callId, event.data.id]);
    let output = outputs.get(key);
    if (output === undefined) {
      output = { event, redactor: createSensitiveTextStreamRedactor() };
      outputs.set(key, output);
    }
    const safeOutput = output.redactor.write(event.data.output, { token: secrets }, secrets);
    return { ...event, data: { ...event.data, output: safeOutput, preview: output.redactor.preview({ token: secrets }, secrets) } };
  };
  const finishOutputs = (event: Extract<ToolActivityEvent, { type: 'tool_result' }>) => {
    const ids = new Set([...(event.data.completedToolIds ?? []), ...(event.data.id === undefined ? [] : [event.data.id])]);
    const finished: Array<Extract<ToolActivityEvent, { type: 'tool_output' }>> = [];
    const secrets = getExecutionSecrets();
    for (const [key, output] of outputs) {
      if (output.event.toolActivity?.callId !== event.toolActivity?.callId || !ids.has(output.event.data.id!)) continue;
      const tail = output.redactor.flush({ token: secrets }, secrets);
      if (tail !== '') finished.push({ ...output.event, data: { ...output.event.data, output: tail } });
      outputs.delete(key);
    }
    return finished;
  };
  return { onStream, flush, redactOutput, finishOutputs, finishTextBlock, discard() { discard(); outputs.clear(); } };
}

/** 通常ツールの開始より前の本文、ツールのイベント、activity の順に知らせる。daemon がその activity を、同じツールの入力の値で伏せられるようにする。 */
export function reportTurnStream(raw: StreamEvent, identify: (event: ToolActivityEvent) => ToolActivityEvent,
  reporter: ReturnType<typeof createTurnActivityReporter>, input: Pick<ManagerTurnInput, 'abortSignal' | 'onProviderOutput' | 'onToolEvent'>): StreamEvent {
  const safe = redactExecutionValue(raw);
  let event = safe.type === 'tool_use' || safe.type === 'tool_result' || safe.type === 'tool_output' ? identify(safe) : safe;
  input.onProviderOutput?.();
  if (input.abortSignal.aborted) return event;
  if (event.type === 'tool_use') reporter.finishTextBlock(event.data.tool);
  if (event.type === 'tool_output') event = reporter.redactOutput(event);
  if (event.type === 'tool_result') for (const output of reporter.finishOutputs(event)) input.onToolEvent?.(output);
  if (event.type === 'tool_use' || event.type === 'tool_result' || event.type === 'tool_output') input.onToolEvent?.(event);
  reporter.onStream(event);
  return event;
}
