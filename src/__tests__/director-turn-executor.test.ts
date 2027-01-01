import { afterEach, expect, it, vi } from 'vitest';
import { createDirectorTurnExecutor } from '../features/director/turnExecutor.js';
import { DIRECTOR_TOOL_ALLOWLIST, DIRECTOR_MCP_SERVER_NAME } from '../features/director/mcp.js';
import type { ProviderAgent, ProviderType } from '../infra/providers/types.js';
import type { ManagerTurnInput } from '../features/manager/turnExecutor.js';
import { makeProvider } from './test-helpers.js';
import * as adapters from '../infra/providers/mcp/index.js';
import { buildSdkOptions } from '../infra/claude/options-builder.js';
import { withProgressNotesGuidance } from '../shared/prompts/progress-notes.js';
import { loadTemplate } from '../shared/prompts/index.js';
import { validateStructuredOutputAgainstSchema } from '../core/workflow/engine/structured-output-schema-validator.js';
import { PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME, type StreamEvent } from '../shared/types/provider.js';
import { MAX_CONVERSATION_TEXT_BYTES } from '../shared/types/conversation-activity.js';

afterEach(() => vi.restoreAllMocks());
const success = { persona: 'director', status: 'done' as const, content: 'reply', timestamp: new Date(), sessionId: 'next-session' };
const childCliGuidance = loadTemplate('parts/noninteractive_child_cli', 'ja').trim();
function fixture(providerType: ProviderType = 'mock', supportsNativeImageInput = false) {
  const call = vi.fn<ProviderAgent['call']>().mockResolvedValue(success);
  const dispose = vi.fn(async () => {});
  const prepare = vi.fn(async () => ({ dispose }));
  vi.spyOn(adapters, 'createMcpAdapter').mockReturnValue({ validate: vi.fn(), prepare, classifyFailure: () => ({ category: 'provider_error' }) });
  const setup = vi.fn(() => ({ call }));
  const executor = createDirectorTurnExecutor({ cwd: '/config', systemPrompt: 'director prompt',
    ctx: { provider: makeProvider({ setup, supportsNativeImageInput,
      nativeStructuredOutputToolName: PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME }), providerType, model: 'model', lang: 'ja' } },
  { type: 'http', url: 'http://127.0.0.1:12345/', headers: { authorization: 'test-only' } });
  const invalidateSession = vi.fn(async () => {});
  const input: ManagerTurnInput = { prompt: 'message', sessionId: 'prior-session',
    assignment: undefined, abortSignal: new AbortController().signal,
    recovery: { context: '', invalidateSession } };
  return { call, dispose, prepare, setup, executor, input, invalidateSession };
}

it('suppresses text before the final output tool even when the final reply differs', async () => {
  const f = fixture();
  const onText = vi.fn();
  const onToolEvent = vi.fn();
  const finalTool = { type: 'tool_use', data: { id: 'final', tool: 'StructuredOutput', input: { proposalAction: null, message: '確定した返答C', summary: null } } } as const;
  f.call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: '返答案B' } });
    expect(onText).not.toHaveBeenCalled();
    options.onStream!(finalTool);
    expect(onText).not.toHaveBeenCalled();
    return { ...success, structuredOutput: finalTool.data.input };
  });

  expect(await f.executor.execute({ ...f.input, onText, onToolEvent })).toMatchObject({ message: '確定した返答C' });
  expect(onText).not.toHaveBeenCalled();
  expect(onToolEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(finalTool));
});

it.each([
  { text: '調査A', tool: 'Read', input: {} },
  { text: 'StructuredOutput の仕様を調べます', tool: 'Read', input: {} },
  { text: '名前を検索します', tool: 'Bash', input: { description: 'StructuredOutput を検索' } },
  { text: '別のツールを調べます', tool: 'mcp__example__StructuredOutput', input: {} },
])('keeps progress before $tool and suppresses only the following final-output text ($text)', async ({ text, tool, input }) => {
  const f = fixture();
  const notifications: string[] = [];
  f.call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text } });
    options.onStream!({ type: 'tool_use', data: { id: 'work', tool, input } });
    options.onStream!({ type: 'tool_result', data: { id: 'work', content: 'StructuredOutput', isError: false } });
    options.onStream!({ type: 'text', data: { text: '返答案B' } });
    options.onStream!({ type: 'tool_use', data: { id: 'final', tool: 'StructuredOutput', input: {} } });
    return { ...success, structuredOutput: { proposalAction: null, message: '確定C', summary: null } };
  });

  const result = await f.executor.execute({ ...f.input,
    onText: (message) => notifications.push(`text:${message}`),
    onToolEvent: (event) => notifications.push(event.type),
    onActivity: (activity) => { if (activity.kind === 'tool') notifications.push(`activity:${activity.tool}`); },
  });
  expect(result.message).toBe('確定C');
  expect(notifications).toEqual([`text:${text}`, 'tool_use', `activity:${tool}`, 'tool_result', 'tool_use', 'activity:StructuredOutput']);
});

it.each(['final tool only', 'plain text only'] as const)('returns one reply without progress for %s', async (mode) => {
  const f = fixture();
  const onText = vi.fn();
  const events: StreamEvent[] = mode === 'final tool only'
    ? [{ type: 'tool_use', data: { id: 'final', tool: 'StructuredOutput', input: {} } }]
    : [{ type: 'text', data: { text: '本文だけの返答' } }];
  f.call.mockImplementationOnce(async (_prompt, options) => {
    for (const event of events) options.onStream!(event);
    return { ...success, content: '本文だけの返答', ...(mode === 'final tool only'
      ? { structuredOutput: { proposalAction: null, message: '本文だけの返答', summary: null } } : {}) };
  });

  expect(await f.executor.execute({ ...f.input, onText })).toMatchObject({ proposalAction: null, message: '本文だけの返答', summary: null });
  expect(onText).not.toHaveBeenCalled();
  expect(f.call).toHaveBeenCalledOnce();
});

it.each(['Read', 'StructuredOutput'])('keeps the complete long Director text only before %s', async (tool) => {
  const f = fixture();
  const text = 'a'.repeat(MAX_CONVERSATION_TEXT_BYTES) + 'b';
  const messages: string[] = [];
  const order: string[] = [];
  f.call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text } });
    expect(messages).toEqual([]);
    options.onStream!({ type: 'tool_use', data: { id: 'long', tool, input: {} } });
    return { ...success, structuredOutput: { proposalAction: null, message: '確定C', summary: null } };
  });

  const result = await f.executor.execute({ ...f.input,
    onText: (message) => { messages.push(message); order.push('text'); },
    onToolEvent: (event) => order.push(event.type),
  });
  expect(result.message).toBe('確定C');
  expect(messages.join('')).toBe(tool === 'Read' ? text : '');
  expect(order).toEqual(tool === 'Read' ? ['text', 'text', 'tool_use'] : ['tool_use']);
  for (const message of messages) expect(Buffer.byteLength(message)).toBeLessThanOrEqual(MAX_CONVERSATION_TEXT_BYTES);
});

const image = { placeholder: '[Image #1]', path: '/private/director/attachments/image-1.png' };

it.each(['claude', 'claude-sdk', 'mock'] as const)('passes native images unchanged to %s without expanding the prompt', async (provider) => {
  const f = fixture(provider, true);
  await f.executor.execute({ ...f.input, prompt: 'Inspect [Image #1]', imageAttachments: [image] });

  expect(f.call).toHaveBeenCalledOnce();
  expect(f.call.mock.calls[0]![0]).toBe(`${childCliGuidance}\n\nInspect [Image #1]`);
  expect(f.call.mock.calls[0]![1]).toMatchObject({ imageAttachments: [image], permissionMode: 'readonly',
    strictToolAllowlist: DIRECTOR_TOOL_ALLOWLIST });
});

it.each(['opencode', 'mock'] as const)('expands image references into paths for non-native %s', async (provider) => {
  const f = fixture(provider, false);
  await f.executor.execute({ ...f.input, prompt: 'Inspect [Image #1]', imageAttachments: [image] });

  const [prompt, options] = f.call.mock.calls[0]!;
  expect(prompt).toContain(image.path);
  expect(options.imageAttachments).toBeUndefined();
  expect(options.permissionMode).toBe('readonly');
  expect(options.strictToolAllowlist).toEqual(DIRECTOR_TOOL_ALLOWLIST);
  expect(options.allowReadonlyFileRead).toBeUndefined();
});

it.each([[false, undefined], [true, 'prior-session']] as const)(
  'adds child CLI guidance to a text-only prompt (native: %s, session: %s)', async (native, sessionId) => {
    const f = fixture('mock', native);
    await f.executor.execute({ ...f.input, sessionId });
    expect(f.call).toHaveBeenCalledExactlyOnceWith(`${childCliGuidance}\n\n${f.input.prompt}`,
      expect.objectContaining({ sessionId }));
    expect(f.call.mock.calls[0]![1].imageAttachments).toBeUndefined();
  },
);

it.each([false, true].flatMap((native) => ['overflow', 'rejected resume'].map((failure) => ({ native, failure }))))(
  'preserves images and readonly restrictions on $failure retry (native: $native)', async ({ native, failure }) => {
    const f = fixture('mock', native);
    if (failure === 'overflow') f.call.mockRejectedValueOnce(new Error('prompt is too long'));
    else f.call.mockResolvedValueOnce({ ...success, status: 'error', failureCategory: 'session_continuation_unsupported' });

    await f.executor.execute({ ...f.input, prompt: 'Inspect [Image #1]', imageAttachments: [image] });

    expect(f.call).toHaveBeenCalledTimes(2);
    for (const [prompt, options] of f.call.mock.calls) {
      expect(prompt).toContain(childCliGuidance);
      expect(prompt).toContain(native ? '[Image #1]' : image.path);
      expect(options.imageAttachments).toEqual(native ? [image] : undefined);
      expect(options.permissionMode).toBe('readonly');
      expect(options.strictToolAllowlist).toEqual(DIRECTOR_TOOL_ALLOWLIST);
      expect(options.allowedTools).toBeUndefined();
      expect(options.allowReadonlyFileRead).toBeUndefined();
    }
    expect(f.call.mock.calls[0]![1].sessionId).toBe(f.input.sessionId);
    expect(f.call.mock.calls[1]![1].sessionId).toBeUndefined();
    expect(f.invalidateSession).toHaveBeenCalledOnce();
  },
);

it.each(['structuredOutput', 'content'] as const)('returns the selected manager and complete proposal from %s', async (source) => {
  const f = fixture();
  const summary = { managerId: `manager-${'b'.repeat(64)}`, repositoryDirectory: '/blog',
    objective: '記事一覧を追加する', compatibility: '既存の記事URLを維持する', outOfScope: ['記事の編集'], acceptanceCriteria: ['公開記事を一覧できる'], constraints: [] };
  const output = { message: 'ブログの担当に任せます', summary, proposalAction: { kind: 'create' } };
  f.call.mockResolvedValueOnce({ ...success, ...(source === 'content'
    ? { content: JSON.stringify(output) } : { structuredOutput: output }) });

  expect(await f.executor.execute(f.input)).toMatchObject({ proposalAction: { kind: 'create' }, message: output.message, summary });
  expect(() => validateStructuredOutputAgainstSchema(output, f.call.mock.calls[0]![1].outputSchema!)).not.toThrow();
  expect(f.dispose).toHaveBeenCalledOnce();
});

it('returns the candidate question without a proposal when the manager is undecided', async () => {
  const f = fixture();
  const output = { message: 'ブログ A とブログ B のどちらに任せますか？', summary: null, proposalAction: null };
  f.call.mockResolvedValueOnce({ ...success, content: JSON.stringify(output) });
  expect(await f.executor.execute(f.input)).toMatchObject(output);
});

it.each(['The manager started work.', ''])('passes the event response %j through the provider and parser', async (message) => {
  const f = fixture();
  const output = { message, summary: null, proposalAction: null };
  const proposal = { managerId: `manager-${'b'.repeat(64)}`, repositoryDirectory: '/blog',
    objective: 'Publish articles', compatibility: 'Keep article URLs', outOfScope: [], acceptanceCriteria: ['List articles'], constraints: [] };
  f.call.mockResolvedValueOnce({ ...success, structuredOutput: output });

  expect(await f.executor.execute({ ...f.input, eventTurn: true })).toMatchObject(output);
  const schema = f.call.mock.calls[0]![1].outputSchema!;
  expect(() => validateStructuredOutputAgainstSchema(output, schema)).not.toThrow();
  expect(() => validateStructuredOutputAgainstSchema({ ...output, summary: proposal }, schema)).toThrow();
});

it('rejects a registration proposal without its selected manager', async () => {
  const f = fixture();
  f.call.mockResolvedValueOnce({ ...success, structuredOutput: { proposalAction: { kind: 'create' }, message: '登録案', summary: {
    repositoryDirectory: '/blog', objective: '記事一覧', compatibility: '既存の記事URLを維持する', outOfScope: [], acceptanceCriteria: ['一覧できる'], constraints: [],
  } } });
  await expect(f.executor.execute(f.input)).rejects.toThrow();
  expect(f.dispose).toHaveBeenCalledOnce();
});

it('exposes only the dedicated MCP set and preserves readonly restrictions on overflow retry', async () => {
  const f = fixture();
  f.call.mockRejectedValueOnce(new Error('prompt is too long'));
  expect(await f.executor.execute(f.input)).toMatchObject({ proposalAction: null, message: 'reply', summary: null, sessionId: 'next-session' });
  expect(f.setup).toHaveBeenCalledWith({ name: 'director', systemPrompt: withProgressNotesGuidance('director prompt', 'ja') });
  expect(f.call).toHaveBeenCalledTimes(2);
  for (const [, options] of f.call.mock.calls) {
    expect(options).toMatchObject({ cwd: '/config', permissionMode: 'readonly', strictToolAllowlist: DIRECTOR_TOOL_ALLOWLIST,
      callerManagedSession: true, callerManagedMcp: true, model: 'model', language: 'ja' });
    expect(Object.keys(options.mcpServers!)).toEqual([DIRECTOR_MCP_SERVER_NAME]);
    expect(options.allowedTools).toBeUndefined();
    expect(options.mcpOnlySideEffects).toBeUndefined();
    expect(options.allowReadonlyFileRead).toBeUndefined();
  }
  expect(f.call.mock.calls[0]![1].sessionId).toBe('prior-session');
  expect(f.call.mock.calls[1]![1].sessionId).toBeUndefined();
  expect(f.invalidateSession).toHaveBeenCalledOnce();
  expect(f.dispose).toHaveBeenCalledOnce();
});

it('clears a rejected saved session before a single fresh call', async () => {
  const f = fixture();
  f.call.mockResolvedValueOnce({ ...success, status: 'error', failureCategory: 'session_continuation_unsupported' });
  f.call.mockResolvedValueOnce({ ...success, sessionId: undefined });
  expect((await f.executor.execute(f.input)).sessionId).toBeUndefined();
  expect(f.invalidateSession).toHaveBeenCalledOnce();
  expect(f.call).toHaveBeenCalledTimes(2);
});

it('removes builtin tools and ambient configuration at the Claude SDK boundary', async () => {
  const options = buildSdkOptions({ cwd: '/config', permissionMode: 'readonly', strictToolAllowlist: DIRECTOR_TOOL_ALLOWLIST });
  expect(options.tools).toEqual([]);
  expect(options.allowedTools).toEqual(DIRECTOR_TOOL_ALLOWLIST);
  expect(options.settingSources).toEqual([]);
  expect(options.skills).toEqual([]);
  expect(options.plugins).toEqual([]);
  expect(options.strictMcpConfig).toBe(true);
  for (const tool of ['Bash', 'Read', 'Write', 'Edit', 'WebFetch', 'Skill', 'mcp__takt_director__takt_get_run', 'mcp__ambient__write']) {
    expect(await options.canUseTool!(tool, {}, { signal: new AbortController().signal, toolUseID: 'test', requestId: 'request' })).toMatchObject({ behavior: 'deny' });
  }
  expect(await options.canUseTool!(DIRECTOR_TOOL_ALLOWLIST[0]!, {}, { signal: new AbortController().signal, toolUseID: 'test', requestId: 'request' })).toMatchObject({ behavior: 'allow' });
});

it.each(['tool', 'generic', 'cancelled'] as const)('never replays a %s failure and disposes prepared MCP', async (condition) => {
  const f = fixture();
  const controller = new AbortController();
  f.call.mockImplementationOnce(async (_prompt, options) => {
    if (condition === 'tool') options.onStream!({ type: 'tool_use', data: { id: 'tool', tool: DIRECTOR_TOOL_ALLOWLIST[0]!, input: {} } });
    if (condition === 'cancelled') controller.abort();
    throw new Error(condition === 'generic' ? 'network failure' : 'prompt is too long');
  });
  await expect(f.executor.execute({ ...f.input, abortSignal: controller.signal })).rejects.toThrow();
  expect(f.call).toHaveBeenCalledOnce();
  expect(f.dispose).toHaveBeenCalledOnce();
});
