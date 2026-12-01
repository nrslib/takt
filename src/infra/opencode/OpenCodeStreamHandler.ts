/**
 * OpenCode stream event handling.
 *
 * Converts OpenCode SDK SSE events into the unified StreamCallback format
 * used throughout the takt codebase.
 */

import type { StreamCallback } from '../../shared/types/provider.js';
import {
  createBoundedSensitiveValues,
  type BoundedSensitiveValues,
  sanitizeSensitiveTextWithKnownValues,
  sanitizeSensitiveValue,
  sanitizeSensitiveValueWithKnownValues,
} from '../../shared/utils/sensitiveText.js';
import { maskSensitiveTextChunks, SensitiveTextStreamBuffer, type SensitiveTextCommit } from '../../shared/utils/sensitive-stream.js';
import {
  maskOpenCodeToolContentInText,
  sanitizeOpenCodeToolInput,
} from './tool-input-sanitizer.js';

/** Subset of OpenCode Part types relevant for stream handling */
export interface OpenCodeTextPart {
  id: string;
  sessionID: string;
  type: 'text';
  text: string;
}

export interface OpenCodeReasoningPart {
  id: string;
  sessionID: string;
  type: 'reasoning';
  text: string;
}

export interface OpenCodeToolPart {
  id: string;
  sessionID: string;
  type: 'tool';
  callID: string;
  tool: string;
  state: OpenCodeToolState;
}

export type OpenCodeToolState =
  | { status: 'pending'; input: Record<string, unknown> }
  | { status: 'running'; input: Record<string, unknown>; title?: string }
  | {
    status: 'completed';
    input: Record<string, unknown>;
    output: string;
    title: string;
    metadata?: Record<string, unknown>;
  }
  | { status: 'error'; input: Record<string, unknown>; error: string };

export type OpenCodePart = OpenCodeTextPart | OpenCodeReasoningPart | OpenCodeToolPart | { id: string; type: string; sessionID?: string };

export type OpenCodeStreamTrackingLimitReason =
  | 'event_count'
  | 'tracked_id_count'
  | 'text_bytes'
  | 'reasoning_bytes';

/** OpenCode SSE event types relevant for stream handling */
export interface OpenCodeMessagePartUpdatedEvent {
  type: 'message.part.updated';
  properties: { part: OpenCodePart; delta?: string };
}

export interface OpenCodeSessionIdleEvent {
  type: 'session.idle';
  properties: { sessionID: string };
}

export interface OpenCodeSessionStatusEvent {
  type: 'session.status';
  properties: {
    sessionID: string;
    status: { type: 'idle' | 'busy' | 'retry'; attempt?: number; message?: string; next?: number };
  };
}

export interface OpenCodeSessionErrorEvent {
  type: 'session.error';
  properties: {
    sessionID?: string;
    error?: { name: string; data: { message: string } };
  };
}

export interface OpenCodeMessageUpdatedEvent {
  type: 'message.updated';
  properties: {
    info: {
      sessionID: string;
      role: 'assistant' | 'user';
      time?: { created?: number; completed?: number };
      error?: unknown;
    };
  };
}

export interface OpenCodeMessageCompletedEvent {
  type: 'message.completed';
  properties: {
    info: {
      sessionID: string;
      role: 'assistant' | 'user';
      error?: unknown;
    };
  };
}

export interface OpenCodeMessageFailedEvent {
  type: 'message.failed';
  properties: {
    info: {
      sessionID: string;
      role: 'assistant' | 'user';
      error?: unknown;
    };
  };
}

export interface OpenCodePermissionAskedEvent {
  type: 'permission.asked';
  properties: {
    id: string;
    sessionID: string;
    permission: string;
    patterns: string[];
    metadata: Record<string, unknown>;
    always: string[];
  };
}

export interface OpenCodeQuestionAskedEvent {
  type: 'question.asked';
  properties: {
    id: string;
    sessionID: string;
    questions: Array<{
      question: string;
      header: string;
      options: Array<{
        label: string;
        description: string;
      }>;
      multiple?: boolean;
    }>;
  };
}

export type OpenCodeStreamEvent =
  | OpenCodeMessagePartUpdatedEvent
  | OpenCodeMessageUpdatedEvent
  | OpenCodeMessageCompletedEvent
  | OpenCodeMessageFailedEvent
  | OpenCodeSessionStatusEvent
  | OpenCodeSessionIdleEvent
  | OpenCodeSessionErrorEvent
  | OpenCodePermissionAskedEvent
  | OpenCodeQuestionAskedEvent
  | { type: string; properties: Record<string, unknown> };

/** Volume/memory limits applied to a single attempt's stream tracking. */
export interface OpenCodeStreamLimits {
  /** 可視テキスト累計バイト上限。 */
  textByteLimit: number;
  /** reasoning 累計バイト上限。 */
  reasoningByteLimit: number;
  /** 追跡する part/tool ID 数の上限（メモリ有界化）。 */
  idLimit: number;
}

/** Tracking state for stream offsets during a single OpenCode session */
export interface StreamTrackingState {
  textOffsets: Map<string, number>;
  thinkingOffsets: Map<string, number>;
  responseBuffer: SensitiveTextStreamBuffer;
  pendingResponseChunks: Array<{ kind: 'text' | 'thinking'; partId: string; text: string }>;
  partTypes: Map<string, string>;
  startedTools: Set<string>;
  sensitiveSources: BoundedSensitiveValues;
  eventCount: number;
  textBytes: number;
  reasoningBytes: number;
  trackedIds: Set<string>;
  limits: OpenCodeStreamLimits;
  trackingLimitReason?: OpenCodeStreamTrackingLimitReason;
  exhausted: boolean;
}

// このガードが守るのは「コンテンツを伴わないイベント洪水」だけ。コンテンツを伴う
// 暴走は text/reasoning の容量上限が受け持つ。よって上限は、容量上限より先に
// binding しない位置に置く — さもないと実測を根拠に決めた容量上限の手前で
// このガードが割り込み、主従が逆転する。
//
// 実測（ollama-cloud/deepseek-v4-flash、レビュー1本あたり reasoning 約10万字）:
// 成功したレビューでもイベント数が 8,816 / 9,662 に達した（旧上限 10,000 を誤爆）。
// 約11文字あたり1イベントの比率から、reasoning 上限 4MiB 相当の生成は
// 13万〜36万イベントに達しうる。
//
// イベント洪水は毎秒数千の規模なので、この値でも数分以内に検出できる。一方、
// 正常な生成はトークン生成速度に律速されるため到達しない。ガードは整数カウンタ
// だけを保持するので、上限を上げてもメモリコストは増えない。
export const OPENCODE_STREAM_EVENT_LIMIT = 500_000;
export const OPENCODE_STREAM_ID_LIMIT = 8_192;
// 健全な implement 実行の実測は text 65.5KB / reasoning 28.4KB（13分・3.5分）。
// この上限は劣化検出器ではなく「どう考えても異常な量」を止めるバックストップ
// なので、実測から1桁以上離した値に置く。誤爆した旧値 64KiB の反省を維持する
// こと — 正常系の実測と同じ桁に上限を置いてはならない。
export const OPENCODE_STREAM_TEXT_BYTE_LIMIT = 1024 * 1024;
export const OPENCODE_STREAM_REASONING_BYTE_LIMIT = 4 * 1024 * 1024;
export const OPENCODE_STREAM_TRACKING_LIMIT_MESSAGE = 'OpenCode stream tracking limit exceeded';

function resolveLimitEnvInt(name: string, fallback: number): number {
  const fromEnv = Number(process.env[name]);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? Math.floor(fromEnv) : fallback;
}

/**
 * 呼び出し時に評価する。優先順位は既存 provider_options 機構と同じで
 * env > config（env は実験・テスト用の一時上書き、運用調整は config/persona）。
 * 容量上限は profile では切れない（有界資源層）。
 */
export function resolveOpenCodeStreamLimits(
  guards?: { textByteLimit?: number; reasoningByteLimit?: number },
): OpenCodeStreamLimits {
  return {
    textByteLimit: resolveLimitEnvInt(
      'TAKT_OPENCODE_STREAM_TEXT_BYTE_LIMIT',
      guards?.textByteLimit ?? OPENCODE_STREAM_TEXT_BYTE_LIMIT,
    ),
    reasoningByteLimit: resolveLimitEnvInt(
      'TAKT_OPENCODE_STREAM_REASONING_BYTE_LIMIT',
      guards?.reasoningByteLimit ?? OPENCODE_STREAM_REASONING_BYTE_LIMIT,
    ),
    idLimit: resolveLimitEnvInt('TAKT_OPENCODE_STREAM_ID_LIMIT', OPENCODE_STREAM_ID_LIMIT),
  };
}

export function createStreamTrackingState(
  limits?: OpenCodeStreamLimits,
  sensitiveSources?: BoundedSensitiveValues,
): StreamTrackingState {
  return {
    textOffsets: new Map<string, number>(),
    thinkingOffsets: new Map<string, number>(),
    responseBuffer: new SensitiveTextStreamBuffer(),
    pendingResponseChunks: [],
    partTypes: new Map<string, string>(),
    startedTools: new Set<string>(),
    sensitiveSources: sensitiveSources ?? createBoundedSensitiveValues(),
    eventCount: 0,
    textBytes: 0,
    reasoningBytes: 0,
    trackedIds: new Set<string>(),
    limits: limits ?? resolveOpenCodeStreamLimits(),
    trackingLimitReason: undefined,
    exhausted: false,
  };
}

export function trackOpenCodeTextBytes(state: StreamTrackingState, text: string): boolean {
  if (state.exhausted) {
    return false;
  }
  const nextTextBytes = state.textBytes + Buffer.byteLength(text, 'utf8');
  if (nextTextBytes > state.limits.textByteLimit) {
    exhaustStreamTrackingState(state, 'text_bytes');
    return false;
  }
  state.textBytes = nextTextBytes;
  return true;
}

export function trackOpenCodeReasoningBytes(state: StreamTrackingState, text: string): boolean {
  if (state.exhausted) {
    return false;
  }
  const nextReasoningBytes = state.reasoningBytes + Buffer.byteLength(text, 'utf8');
  if (nextReasoningBytes > state.limits.reasoningByteLimit) {
    exhaustStreamTrackingState(state, 'reasoning_bytes');
    return false;
  }
  state.reasoningBytes = nextReasoningBytes;
  return true;
}

function exhaustStreamTrackingState(
  state: StreamTrackingState,
  reason?: OpenCodeStreamTrackingLimitReason,
): void {
  if (reason !== undefined && state.trackingLimitReason === undefined) {
    state.trackingLimitReason = reason;
  }
  state.textOffsets.clear();
  state.thinkingOffsets.clear();
  state.responseBuffer = new SensitiveTextStreamBuffer();
  state.pendingResponseChunks = [];
  state.partTypes.clear();
  state.startedTools.clear();
  state.trackedIds.clear();
  state.exhausted = true;
}

function trackStreamId(state: StreamTrackingState, id: string): boolean {
  if (state.exhausted) {
    return false;
  }
  if (state.trackedIds.has(id)) {
    return true;
  }
  if (state.trackedIds.size >= state.limits.idLimit) {
    exhaustStreamTrackingState(state, 'tracked_id_count');
    return false;
  }
  state.trackedIds.add(id);
  return true;
}

function rememberPartType(state: StreamTrackingState, part: OpenCodePart): void {
  const partId = part.type === 'tool'
    ? ((part as OpenCodeToolPart).callID || part.id)
    : part.id;
  state.partTypes.set(partId, part.type);
}

export function describeOpenCodeStreamTrackingLimitFailure(
  reason: OpenCodeStreamTrackingLimitReason | undefined,
): string {
  return reason === undefined
    ? OPENCODE_STREAM_TRACKING_LIMIT_MESSAGE
    : `${OPENCODE_STREAM_TRACKING_LIMIT_MESSAGE}: ${reason}`;
}

export function trackOpenCodeStreamEvent(
  state: StreamTrackingState,
  event: OpenCodeStreamEvent,
): boolean {
  if (state.exhausted) {
    return false;
  }
  if (event.type !== 'message.part.delta' && event.type !== 'message.part.updated') {
    state.eventCount += 1;
    if (state.eventCount > OPENCODE_STREAM_EVENT_LIMIT) {
      exhaustStreamTrackingState(state, 'event_count');
      return false;
    }
  }
  if (event.type === 'message.part.updated') {
    const part = event.properties['part'] as OpenCodePart;
    const partId = part.type === 'tool'
      ? ((part as OpenCodeToolPart).callID || part.id)
      : part.id;
    if (!trackStreamId(state, partId)) {
      return false;
    }
    rememberPartType(state, part);
    return true;
  }
  if (event.type === 'message.part.delta') {
    const partId = event.properties['partID'];
    return typeof partId !== 'string' || trackStreamId(state, partId);
  }
  return true;
}

// ---- Stream emission helpers ----

export function emitInit(
  onStream: StreamCallback | undefined,
  model: string,
  sessionId: string,
): void {
  if (!onStream) return;
  onStream({
    type: 'init',
    data: {
      model,
      sessionId,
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

function emitCommittedResponse(onStream: StreamCallback | undefined, state: StreamTrackingState, commit: SensitiveTextCommit): void {
  const { committed, pending } = maskSensitiveTextChunks(commit, state.pendingResponseChunks);
  state.pendingResponseChunks = pending;
  for (const chunk of committed) {
    if (chunk.kind === 'text') emitText(onStream, chunk.text);
    else emitThinking(onStream, chunk.text);
  }
}

/** text/thinking の part 境界だけでは確定せず、ツールイベントなどの本文境界で flush する。 */
export function writeSensitiveText(
  state: StreamTrackingState, kind: 'text' | 'thinking', partId: string, text: string, onStream: StreamCallback | undefined,
): void {
  if (text === '') return;
  const previous = state.pendingResponseChunks.at(-1);
  if (previous?.partId === partId && previous.kind === kind) previous.text += text;
  else state.pendingResponseChunks.push({ kind, partId, text });
  emitCommittedResponse(onStream, state, state.responseBuffer.write(text, state.sensitiveSources));
}

export function flushSensitiveTextStreams(onStream: StreamCallback | undefined, state: StreamTrackingState): void {
  emitCommittedResponse(onStream, state, state.responseBuffer.flush(state.sensitiveSources));
  state.sensitiveSources.collect(state.responseBuffer.sensitiveValues);
}

export function emitToolUse(
  onStream: StreamCallback | undefined,
  tool: string,
  input: Record<string, unknown>,
  id: string,
  sensitiveSources: unknown,
): void {
  if (!onStream) return;
  const maskedInput = sanitizeSensitiveValueWithKnownValues(
    sanitizeOpenCodeToolInput(input, tool), sensitiveSources,
  ) as Record<string, unknown>;
  onStream({ type: 'tool_use', data: { tool, input: maskedInput, id } });
}

export function emitToolResult(
  onStream: StreamCallback | undefined,
  content: string,
  isError: boolean,
  sensitiveSources: unknown,
  id: string,
  tool?: string,
  input?: Record<string, unknown>,
  fileChangeApplied = false,
): void {
  if (!onStream) return;
  const contentWithoutToolBody = tool === undefined
    ? content
    : maskOpenCodeToolContentInText(content, tool, input);
  onStream({
    type: 'tool_result',
    data: {
      id,
      content: sanitizeSensitiveTextWithKnownValues(contentWithoutToolBody, sensitiveSources),
      isError,
      ...(fileChangeApplied ? { fileChangeApplied: true } : {}),
    },
  });
}

export function emitPermissionAsked(
  onStream: StreamCallback | undefined,
  data: {
    requestId: string;
    sessionId: string;
    permission: string;
    patterns: string[];
    always: string[];
    reply: string;
  },
): void {
  if (!onStream) return;
  onStream({
    type: 'permission_asked',
    data: {
      ...data,
      permission: sanitizeSensitiveValue(data.permission) as string,
      patterns: sanitizeSensitiveValue(data.patterns) as string[],
      always: sanitizeSensitiveValue(data.always) as string[],
    },
  });
}

export function emitPermissionSummary(
  onStream: StreamCallback | undefined,
  data: {
    sessionId: string;
    permissionMode?: string;
    allowedTools?: readonly string[];
    networkAccess?: boolean;
    resolvedPermissions: Array<{ permission: string; pattern: string; action: string }>;
  },
): void {
  if (!onStream) return;
  onStream({ type: 'permission_summary', data });
}

export function emitResult(
  onStream: StreamCallback | undefined,
  success: boolean,
  result: string,
  sessionId: string,
  sensitiveSources: unknown,
): void {
  if (!onStream) return;
  const sanitizedResult = sanitizeSensitiveTextWithKnownValues(result, sensitiveSources);
  onStream({
    type: 'result',
    data: {
      result: sanitizedResult,
      sessionId,
      success,
      error: success ? undefined : sanitizedResult || undefined,
    },
  });
}

/** Process a message.part.updated event and emit appropriate stream events */
export function handlePartUpdated(
  part: OpenCodePart,
  delta: string | undefined,
  onStream: StreamCallback | undefined,
  state: StreamTrackingState,
): boolean {
  const partId = part.type === 'tool'
    ? (((part as OpenCodeToolPart).callID) || part.id)
    : part.id;
  if (!trackStreamId(state, partId)) {
    return false;
  }
  rememberPartType(state, part);
  switch (part.type) {
    case 'text': {
      if (!onStream) return true;
      const textPart = part as OpenCodeTextPart;
      if (delta) {
        writeSensitiveText(state, 'text', textPart.id, delta, onStream);
        const previous = state.textOffsets.get(textPart.id) ?? 0;
        state.textOffsets.set(textPart.id, previous + delta.length);
      } else {
        const prev = state.textOffsets.get(textPart.id) ?? 0;
        if (textPart.text.length > prev) {
          writeSensitiveText(state, 'text', textPart.id, textPart.text.slice(prev), onStream);
          state.textOffsets.set(textPart.id, textPart.text.length);
        }
      }
      break;
    }
    case 'reasoning': {
      if (!onStream) return true;
      const reasoningPart = part as OpenCodeReasoningPart;
      if (delta) {
        if (!trackOpenCodeReasoningBytes(state, delta)) return false;
        writeSensitiveText(state, 'thinking', reasoningPart.id, delta, onStream);
        const previous = state.thinkingOffsets.get(reasoningPart.id) ?? 0;
        state.thinkingOffsets.set(reasoningPart.id, previous + delta.length);
      } else {
        const prev = state.thinkingOffsets.get(reasoningPart.id) ?? 0;
        if (reasoningPart.text.length > prev) {
          const nextText = reasoningPart.text.slice(prev);
          if (!trackOpenCodeReasoningBytes(state, nextText)) return false;
          writeSensitiveText(state, 'thinking', reasoningPart.id, nextText, onStream);
          state.thinkingOffsets.set(reasoningPart.id, reasoningPart.text.length);
        }
      }
      break;
    }
    case 'tool': {
      const toolPart = part as OpenCodeToolPart;
      return handleToolPartUpdated(toolPart, onStream, state);
    }
    default:
      break;
  }
  return true;
}

function hasAppliedOpenCodeEdit(metadata: Record<string, unknown> | undefined): boolean {
  const files = metadata?.files;
  return Array.isArray(files) && files.some((file: unknown) => {
    if (file === null || typeof file !== 'object') return false;
    // OpenCode v2 edit includes an applied patch and change counts in its success metadata.
    const { patch, additions, deletions } = file as Record<string, unknown>;
    return typeof patch === 'string' && patch.trim() !== ''
      && ((typeof additions === 'number' && additions > 0) || (typeof deletions === 'number' && deletions > 0));
  });
}

function handleToolPartUpdated(
  toolPart: OpenCodeToolPart,
  onStream: StreamCallback | undefined,
  state: StreamTrackingState,
): boolean {
  state.sensitiveSources.collect(toolPart.state.input);
  // pending は入力生成中。v2 の input.started には実引数がなく、後続の running で確定する。
  if (toolPart.state.status === 'pending') return true;

  const toolId = toolPart.callID || toolPart.id;
  const isNewTool = !state.startedTools.has(toolId);
  if (isNewTool) {
    state.startedTools.add(toolId);
  }
  if (!onStream) return true;

  if (isNewTool || toolPart.state.status === 'completed' || toolPart.state.status === 'error') {
    flushSensitiveTextStreams(onStream, state);
  }
  if (isNewTool) {
    emitToolUse(onStream, toolPart.tool, toolPart.state.input, toolId, state.sensitiveSources);
  }

  switch (toolPart.state.status) {
    case 'completed':
      emitToolResult(
        onStream,
        toolPart.state.output,
        false,
        state.sensitiveSources,
        toolId,
        toolPart.tool,
        toolPart.state.input,
        toolPart.tool === 'edit' && hasAppliedOpenCodeEdit(toolPart.state.metadata),
      );
      break;
    case 'error':
      emitToolResult(
        onStream,
        toolPart.state.error,
        true,
        state.sensitiveSources,
        toolId,
        toolPart.tool,
        toolPart.state.input,
      );
      break;
  }
  return true;
}
