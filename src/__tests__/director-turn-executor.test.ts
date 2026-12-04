import { afterEach, expect, it, vi } from 'vitest';
import { createDirectorTurnExecutor } from '../features/director/turnExecutor.js';
import { DIRECTOR_TOOL_ALLOWLIST, DIRECTOR_MCP_SERVER_NAME } from '../features/director/mcp.js';
import type { ProviderAgent, ProviderType } from '../infra/providers/types.js';
import type { ManagerTurnInput } from '../features/manager/turnExecutor.js';
import { makeProvider } from './test-helpers.js';
import * as adapters from '../infra/providers/mcp/index.js';
import { buildSdkOptions } from '../infra/claude/options-builder.js';
import { withProgressNotesGuidance } from '../shared/prompts/progress-notes.js';
import { validateStructuredOutputAgainstSchema } from '../core/workflow/engine/structured-output-schema-validator.js';

afterEach(() => vi.restoreAllMocks());
const success = { persona: 'director', status: 'done' as const, content: 'reply', timestamp: new Date(), sessionId: 'next-session' };
function fixture(providerType: ProviderType = 'mock', supportsNativeImageInput = false) {
  const call = vi.fn<ProviderAgent['call']>().mockResolvedValue(success);
  const dispose = vi.fn(async () => {});
  const prepare = vi.fn(async () => ({ dispose }));
  vi.spyOn(adapters, 'createMcpAdapter').mockReturnValue({ validate: vi.fn(), prepare, classifyFailure: () => ({ category: 'provider_error' }) });
  const setup = vi.fn(() => ({ call }));
  const executor = createDirectorTurnExecutor({ cwd: '/config', systemPrompt: 'director prompt',
    ctx: { provider: makeProvider({ setup, supportsNativeImageInput }), providerType, model: 'model', lang: 'ja' } },
  { type: 'http', url: 'http://127.0.0.1:12345/', headers: { authorization: 'test-only' } });
  const invalidateSession = vi.fn(async () => {});
  const input: ManagerTurnInput = { prompt: 'message', sessionId: 'prior-session',
    assignment: undefined, abortSignal: new AbortController().signal,
    recovery: { context: '', invalidateSession } };
  return { call, dispose, prepare, setup, executor, input, invalidateSession };
}

const image = { placeholder: '[Image #1]', path: '/private/director/attachments/image-1.png' };

it.each(['claude', 'claude-sdk', 'mock'] as const)('passes native images unchanged to %s without expanding the prompt', async (provider) => {
  const f = fixture(provider, true);
  await f.executor.execute({ ...f.input, prompt: 'Inspect [Image #1]', imageAttachments: [image] });

  expect(f.call).toHaveBeenCalledOnce();
  expect(f.call.mock.calls[0]![0]).toBe('Inspect [Image #1]');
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

it.each([false, true])('keeps a text-only prompt and omits image options (native: %s)', async (native) => {
  const f = fixture('mock', native);
  await f.executor.execute(f.input);
  expect(f.call.mock.calls[0]![0]).toBe(f.input.prompt);
  expect(f.call.mock.calls[0]![1].imageAttachments).toBeUndefined();
});

it.each([false, true].flatMap((native) => ['overflow', 'rejected resume'].map((failure) => ({ native, failure }))))(
  'preserves images and readonly restrictions on $failure retry (native: $native)', async ({ native, failure }) => {
    const f = fixture('mock', native);
    if (failure === 'overflow') f.call.mockRejectedValueOnce(new Error('prompt is too long'));
    else f.call.mockResolvedValueOnce({ ...success, status: 'error', failureCategory: 'session_continuation_unsupported' });

    await f.executor.execute({ ...f.input, prompt: 'Inspect [Image #1]', imageAttachments: [image] });

    expect(f.call).toHaveBeenCalledTimes(2);
    for (const [prompt, options] of f.call.mock.calls) {
      expect(prompt).toContain(native ? '[Image #1]' : image.path);
      expect(options.imageAttachments).toEqual(native ? [image] : undefined);
      expect(options.permissionMode).toBe('readonly');
      expect(options.strictToolAllowlist).toEqual(DIRECTOR_TOOL_ALLOWLIST);
      expect(options.allowedTools).toBeUndefined();
      expect(options.allowReadonlyFileRead).toBeUndefined();
    }
    expect(f.call.mock.calls[1]![1].sessionId).toBeUndefined();
    expect(f.invalidateSession).toHaveBeenCalledOnce();
  },
);

it.each(['structuredOutput', 'content'] as const)('returns the selected manager and complete proposal from %s', async (source) => {
  const f = fixture();
  const summary = { managerId: `manager-${'b'.repeat(64)}`, repositoryDirectory: '/blog',
    objective: '記事一覧を追加する', outOfScope: ['記事の編集'], acceptanceCriteria: ['公開記事を一覧できる'], constraints: [] };
  const output = { message: 'ブログの担当に任せます', summary: { ...summary, replacesRevision: null } };
  f.call.mockResolvedValueOnce({ ...success, ...(source === 'content'
    ? { content: JSON.stringify(output) } : { structuredOutput: output }) });

  expect(await f.executor.execute(f.input)).toMatchObject({ message: output.message, summary });
  expect(() => validateStructuredOutputAgainstSchema(output, f.call.mock.calls[0]![1].outputSchema!)).not.toThrow();
  expect(f.dispose).toHaveBeenCalledOnce();
});

it('returns the candidate question without a proposal when the manager is undecided', async () => {
  const f = fixture();
  const output = { message: 'ブログ A とブログ B のどちらに任せますか？', summary: null };
  f.call.mockResolvedValueOnce({ ...success, content: JSON.stringify(output) });
  expect(await f.executor.execute(f.input)).toMatchObject(output);
});

it.each(['The manager started work.', ''])('passes the event response %j through the provider and parser', async (message) => {
  const f = fixture();
  const output = { message, summary: null };
  const proposal = { managerId: `manager-${'b'.repeat(64)}`, repositoryDirectory: '/blog',
    objective: 'Publish articles', outOfScope: [], acceptanceCriteria: ['List articles'], constraints: [], replacesRevision: null };
  f.call.mockResolvedValueOnce({ ...success, structuredOutput: output });

  expect(await f.executor.execute({ ...f.input, eventTurn: true })).toMatchObject(output);
  const schema = f.call.mock.calls[0]![1].outputSchema!;
  expect(() => validateStructuredOutputAgainstSchema(output, schema)).not.toThrow();
  expect(() => validateStructuredOutputAgainstSchema({ ...output, summary: proposal }, schema)).toThrow();
});

it('rejects a registration proposal without its selected manager', async () => {
  const f = fixture();
  f.call.mockResolvedValueOnce({ ...success, structuredOutput: { message: '登録案', summary: {
    repositoryDirectory: '/blog', objective: '記事一覧', outOfScope: [], acceptanceCriteria: ['一覧できる'], constraints: [],
  } } });
  await expect(f.executor.execute(f.input)).rejects.toThrow();
  expect(f.dispose).toHaveBeenCalledOnce();
});

it('exposes only the dedicated MCP set and preserves readonly restrictions on overflow retry', async () => {
  const f = fixture();
  f.call.mockRejectedValueOnce(new Error('prompt is too long'));
  expect(await f.executor.execute(f.input)).toMatchObject({ message: 'reply', summary: null, sessionId: 'next-session' });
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
