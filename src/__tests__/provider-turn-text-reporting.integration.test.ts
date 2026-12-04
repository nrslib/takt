import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ThreadEvent } from '@openai/codex-sdk';
import type { AgentResponse } from '../core/models/index.js';
import { createManagerTurnExecutor } from '../features/manager/turnExecutor.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { ClaudeProvider } from '../infra/providers/claude.js';
import { ClaudeHeadlessProvider } from '../infra/providers/claude-headless.js';
import { ClaudeTerminalProvider } from '../infra/providers/claude-terminal.js';
import { CodexProvider } from '../infra/providers/codex.js';
import { callClaudeCustom } from '../infra/claude/client.js';
import { callClaudeHeadless } from '../infra/claude-headless/client.js';
import { callClaudeTerminal } from '../infra/claude-terminal/client.js';
import type { Provider, ProviderType } from '../infra/providers/types.js';
import type { StreamCallback } from '../shared/types/provider.js';
import { createTurnProcessRuntime } from '../features/daemonTurn/processRuntime.js';
import { TURN_PROTOCOL_VERSION, type TurnProcessMessage } from '../core/daemon/processProtocol.js';
import { MAX_CONVERSATION_TEXT_BYTES } from '../shared/types/conversation-activity.js';
import { deferred, turnStart } from './helpers/daemon-turn.js';

const sdk = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
vi.mock('@openai/codex-sdk', () => ({ Codex: class {
  startThread() { return { runStreamed: sdk.run }; }
} }));
vi.mock('../infra/claude/client.js', () => ({ callClaude: vi.fn(), callClaudeCustom: vi.fn() }));
vi.mock('../infra/claude-headless/client.js', () => ({ callClaudeHeadless: vi.fn() }));
vi.mock('../infra/claude-terminal/client.js', () => ({ callClaudeTerminal: vi.fn() }));

const reply = { message: '確定C', summary: null };
let cwd: string;
beforeEach(() => {
  vi.clearAllMocks();
  sdk.run.mockReset();
  cwd = join(getGlobalConfigDir(), 'provider-turn-text');
  mkdirSync(cwd, { recursive: true });
});

function executor(provider: Provider, providerType: ProviderType) {
  return createManagerTurnExecutor(cwd, {
    ctx: { provider, providerType, lang: 'ja', model: undefined,
      ...(providerType === 'codex' ? { mcpServers: { example: { command: 'test-only-mcp' } } } : {}) },
    strategy: { systemPrompt: 'manager' },
  });
}

const input = () => ({ prompt: '調べてください', sessionId: undefined,
  assignment: undefined, abortSignal: new AbortController().signal });

it.each([true, false])('keeps Codex progress before a same-name MCP tool and preserves its final reply (withTool=%s)', async (withTool) => {
  const text = '設定を確認します';
  const tool = { type: 'mcp_tool_call' as const, server: 'example', tool: 'StructuredOutput', arguments: {}, id: 'mcp-1' };
  const events: ThreadEvent[] = [
    { type: 'thread.started', thread_id: 'thread-1' },
    { type: 'item.completed', item: { id: 'progress', type: 'agent_message', text } },
    ...(withTool ? [
      { type: 'item.started' as const, item: { ...tool, status: 'in_progress' as const } },
      { type: 'item.completed' as const, item: { ...tool, status: 'completed' as const,
        result: { content: [], structured_content: {} } } },
    ] : []),
    { type: 'item.completed', item: { id: 'reply', type: 'agent_message', text: JSON.stringify(reply) } },
    { type: 'turn.completed', usage: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0,
      output_tokens: 0, reasoning_output_tokens: 0 } },
  ];
  sdk.run.mockResolvedValue({ events: (async function* () { yield* events; })() });
  const notifications: string[] = [];
  const result = await executor(new CodexProvider(), 'codex').execute({ ...input(),
    onText: (message) => notifications.push(`text:${message}`),
    onToolEvent: (event) => notifications.push(event.type),
    onActivity: (activity) => { if (activity.kind === 'tool') notifications.push(`activity:${activity.tool}`); },
  });

  expect(result).toMatchObject({ message: reply.message, summary: null });
  expect(sdk.run).toHaveBeenCalledOnce();
  expect(notifications).toEqual(withTool
    ? [`text:${text}`, 'tool_use', 'activity:StructuredOutput', 'tool_result'] : []);
});

it.each([
  { providerType: 'claude-sdk' as const, provider: () => new ClaudeProvider() },
  { providerType: 'claude-headless' as const, provider: () => new ClaudeHeadlessProvider() },
  { providerType: 'claude-terminal' as const, provider: () => new ClaudeTerminalProvider() },
])('uses the $providerType final-output declaration without dropping ordinary progress', async ({ providerType, provider }) => {
  for (const tool of ['StructuredOutput', 'Read']) {
    const onText = vi.fn();
    const onToolEvent = vi.fn();
    const respond = async (options: { onStream?: StreamCallback }): Promise<AgentResponse> => {
      options.onStream!({ type: 'text', data: { text: '返答案B' } });
      options.onStream!({ type: 'tool_use', data: { id: 'tool-1', tool, input: {} } });
      if (tool === 'StructuredOutput') expect(onText).not.toHaveBeenCalled();
      return { persona: 'manager', status: 'done', content: '', timestamp: new Date(), structuredOutput: reply };
    };
    vi.mocked(callClaudeCustom).mockImplementation((_name, _prompt, _system, options) => respond(options));
    vi.mocked(callClaudeHeadless).mockImplementation((_name, _prompt, options) => respond(options));
    vi.mocked(callClaudeTerminal).mockImplementation((_name, _prompt, options) => respond(options));

    const result = await executor(provider(), providerType).execute({ ...input(), onText, onToolEvent });

    expect(result).toMatchObject({ message: reply.message, summary: null });
    expect(onText.mock.calls).toEqual(tool === 'StructuredOutput' ? [] : [['返答案B']]);
    expect(onToolEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'tool_use', data: { id: 'tool-1', tool, input: {} },
    }));
  }
});

it('delivers every reporter chunk through processRuntime before the tool and final result', async () => {
  const text = 'a'.repeat(16378) + ' sk-abcdefghijk\n' + 'あ'.repeat(6000) + '末尾b';
  const expected = 'a'.repeat(16378) + ' [REDACTED]\n' + 'あ'.repeat(6000) + '末尾b';
  vi.mocked(callClaudeCustom).mockImplementation(async (_name, _prompt, _system, options) => {
    options.onStream!({ type: 'text', data: { text } });
    options.onStream!({ type: 'tool_use', data: { id: 'read', tool: 'Read', input: {} } });
    options.onStream!({ type: 'text', data: { text: text + '非表示' } });
    options.onStream!({ type: 'tool_use', data: { id: 'final', tool: 'StructuredOutput', input: reply } });
    return { persona: 'manager', status: 'done', content: '', timestamp: new Date(), structuredOutput: reply };
  });
  const manager = executor(new ClaudeProvider(), 'claude-sdk');
  const messages: TurnProcessMessage[] = [];
  const finished = deferred<void>();
  const onFatal = vi.fn();
  const runtime = createTurnProcessRuntime({ onFatal,
    createBusiness: () => ({ close: async () => {}, async execute(_start, io) {
      const result = await manager.execute({ ...input(), abortSignal: io.signal,
        onText: (message) => { void io.progress({ kind: 'turn_text', message }); },
        onActivity: (activity) => { void io.progress(activity); },
      });
      return { kind: 'completed', result: { kind: 'reply', message: result.message } };
    } }),
    transport: { async send(message) { messages.push(message); if (message.kind === 'turn_finished') finished.resolve(); } },
  });
  const start = turnStart();
  const envelope = { protocolVersion: TURN_PROTOCOL_VERSION, launchId: 'text-reporting' };
  try {
    await runtime.receive({ ...envelope, kind: 'initialize', conversationId: start.turn.conversationId,
      assignment: start.state.assignment, configDirectory: cwd });
    await runtime.receive({ ...envelope, kind: 'start_turn', input: start });
    await finished.promise;
    const chunks = messages.flatMap((message) => message.kind === 'turn_progress' && typeof message.message !== 'string'
      && message.message.kind === 'turn_text' ? [message.message.message] : []);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(expected);
    expect(chunks.filter((chunk) => chunk.includes('[REDACTED]'))).toHaveLength(1);
    for (const chunk of chunks) expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(MAX_CONVERSATION_TEXT_BYTES);
    const toolIndex = messages.findIndex((message) => message.kind === 'turn_progress'
      && typeof message.message !== 'string' && message.message.kind === 'tool');
    for (const [index, message] of messages.entries()) {
      if (message.kind === 'turn_progress' && typeof message.message !== 'string' && message.message.kind === 'turn_text')
        expect(index).toBeLessThan(toolIndex);
    }
    expect(messages.at(-1)).toMatchObject({ kind: 'turn_finished', outcome: { kind: 'completed', result: { message: reply.message } } });
    expect(onFatal).not.toHaveBeenCalled();
  } finally { await runtime.disconnect(); }
});
