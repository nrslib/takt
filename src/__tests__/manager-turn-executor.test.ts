import { afterEach, expect, it, vi } from 'vitest';
import { createManagerTurnExecutor, type ManagerTurnInput } from '../features/manager/turnExecutor.js';
import type { ProviderAgent } from '../infra/providers/types.js';
import { PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME, type StreamEvent } from '../shared/types/provider.js';
import { makeProvider } from './test-helpers.js';
import { diagnosticLoggingSuppressed, withoutDiagnosticLogging } from '../shared/utils/diagnostic-context.js';
import * as mcpAdapters from '../infra/providers/mcp/index.js';
import { MAX_PROCESS_PROGRESS_BYTES } from '../core/daemon/processProtocol.js';
import type { Provider } from '../infra/providers/types.js';
import { withProgressNotesGuidance } from '../shared/prompts/progress-notes.js';
import { loadTemplate } from '../shared/prompts/index.js';
import { expandImageAttachmentPlaceholders } from '../infra/providers/imageAttachmentPrompt.js';
import { withExecutionEnvironment } from '../shared/utils/execution-env.js';
import { toDisplayText } from '../features/tui/displayText.js';
import { MAX_CONVERSATION_TEXT_BYTES } from '../shared/types/conversation-activity.js';
import { recordMcpExecutionCredentials } from '../infra/config/runtime-provider/mcp-credentials.js';
import { withProviderCredentialRedaction } from '../infra/provider-credential-redaction.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function fixture() {
  const call = vi.fn<ProviderAgent['call']>();
  const executor = createManagerTurnExecutor('/repository', { ctx: { providerType: 'mock', lang: 'en', model: undefined,
    provider: makeProvider({ setup: () => ({ call }), nativeStructuredOutputToolName: PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME }) }, strategy: { systemPrompt: 'manager' } });
  const invalidateSession = vi.fn(async () => {});
  const input: ManagerTurnInput = { prompt: 'user text', sessionId: 'prior-session',
    abortSignal: new AbortController().signal, assignment: { kind: 'repository', repositoryDirectory: '/repository' }, recovery: { context: '{"pending":{"revision":4}}', invalidateSession } };
  return { call, executor, input, invalidateSession };
}
const success = { persona: 'manager', status: 'done' as const, content: '', timestamp: new Date(),
  structuredOutput: { message: 'reply', summary: null }, sessionId: 'fresh-session' };
const childCliGuidance = loadTemplate('parts/noninteractive_child_cli', 'en').trim();

it.each([false, true])('redacts direct MCP output and keeps the internal assignment (recovery=%s)', async (recover) => {
  const { input } = fixture();
  const credential = 'fixture-manager-mcp-credential';
  const server = { type: 'http' as const, url: 'https://example.invalid/mcp', headers: { Authorization: credential } };
  recordMcpExecutionCredentials(server, {}, [credential]);
  vi.spyOn(mcpAdapters, 'createMcpAdapter').mockReturnValue({
    validate: vi.fn(), prepare: async () => ({ dispose: async () => {} }),
    classifyFailure: () => ({ category: 'provider_error' }),
  });
  const category = AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR;
  let failAfterTools = false;
  const call = vi.fn<ProviderAgent['call']>().mockImplementation((_prompt, options) =>
    withProviderCredentialRedaction([], options, async (active) => {
      if (recover && active.sessionId !== undefined) {
        return { ...success, status: 'error', error: `prompt is too long ${credential}`, failureCategory: category };
      }
      active.onStream?.({ type: 'tool_use', data: { id: 'tool-1', tool: 'takt_add_workspace_repository', input: { note: credential } } });
      active.onStream?.({ type: 'tool_result', data: {
        id: 'tool-1', content: JSON.stringify({ workspace: { id: credential } }), isError: false,
      } });
      if (failAfterTools) return { ...success, status: 'error', error: `MCP failed ${credential}`, failureCategory: category };
      return { ...success, structuredOutput: { message: `Reply ${credential}`, summary: null } };
    }));
  const executor = createManagerTurnExecutor('/repository', { ctx: { providerType: 'mock', lang: 'en', model: undefined,
    mcpServers: { context: server }, provider: makeProvider({ setup: () => ({ call }) }) }, strategy: { systemPrompt: 'manager' } });
  const onToolEvent = vi.fn();
  const turn = { ...input, sessionId: recover ? input.sessionId : undefined, onToolEvent };
  const response = await executor.execute(turn);
  expect(call).toHaveBeenCalledTimes(recover ? 2 : 1);
  expect(response.message).toBe('Reply [REDACTED]');
  expect(response.assignment?.kind === 'workspace' && response.assignment.workspaceId === credential).toBe(true);
  expect(onToolEvent).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(onToolEvent.mock.calls).includes(credential)).toBe(false);

  failAfterTools = true;
  const error = await executor.execute({ ...turn, sessionId: undefined }).catch((cause: unknown) => cause);
  expect(error instanceof Error && !error.message.includes(credential)).toBe(true);
  expect(error).toMatchObject({ message: 'MCP failed [REDACTED]', failureCategory: category });
});

it.each([undefined, 'prior-session'])('includes child CLI guidance in the turn for session %s', async (sessionId) => {
  const { call, executor, input } = fixture();
  call.mockResolvedValue(success);

  expect(await executor.execute({ ...input, sessionId, recovery: undefined })).toMatchObject({ assignment: input.assignment });
  expect(call).toHaveBeenCalledExactlyOnceWith(`${childCliGuidance}\n\n${input.prompt}`, expect.objectContaining({ sessionId }));
});

it('redacts scoped credentials before delivering tool events and the manager response', async () => {
  const f = fixture();
  const onToolEvent = vi.fn(); const onActivity = vi.fn();
  f.call.mockImplementation(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'one', tool: 'Bash', input: { command: 'fixture-credential-value' } } });
    options.onStream!({ type: 'tool_result', data: { id: 'one', content: 'fixture-credential-value', isError: false } });
    return { ...success, structuredOutput: { message: 'reply fixture-credential-value', summary: null } };
  });
  const response = await withExecutionEnvironment({ GH_TOKEN: 'fixture-credential-value' },
    () => f.executor.execute({ ...f.input, onToolEvent, onActivity }));
  expect(response.message).toBe('reply [REDACTED]');
  expect(onToolEvent).toHaveBeenCalledTimes(2);
  expect(JSON.stringify([onToolEvent.mock.calls, onActivity.mock.calls, response])).not.toContain('fixture-credential-value');
  expect(onToolEvent.mock.calls[1]![0].data.content).toBe('[REDACTED]');
});

it('redacts a credential split across text and tool output chunks before daemon delivery', async () => {
  const f = fixture(); const onToolEvent = vi.fn(); const onText = vi.fn();
  f.call.mockImplementation(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: 'fixture-split-' } });
    options.onStream!({ type: 'text', data: { text: 'credential-value' } });
    options.onStream!({ type: 'tool_use', data: { id: 'one', tool: 'Bash', input: { command: 'inspect environment' } } });
    options.onStream!({ type: 'tool_output', data: { id: 'one', tool: 'Bash', output: 'fixture-split-' } });
    options.onStream!({ type: 'tool_output', data: { id: 'one', tool: 'Bash', output: 'credential-value' } });
    options.onStream!({ type: 'tool_result', data: { id: 'one', content: 'done', isError: false } });
    return success;
  });
  await withExecutionEnvironment({ GH_TOKEN: 'fixture-split-credential-value' },
    () => f.executor.execute({ ...f.input, onToolEvent, onText }));
  expect(onText.mock.calls).toEqual([['[REDACTED]']]);
  const output = onToolEvent.mock.calls.map(([event]) => event).filter(event => event.type === 'tool_output')
    .map(event => event.data.output).join('');
  expect(output).toBe('[REDACTED]');
});

it('publishes a safe preview while assigned-token output is buffered', async () => {
  const f = fixture(); const onToolEvent = vi.fn();
  const secret = 'gho_' + 'A'.repeat(36);
  f.call.mockImplementation(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'one', tool: 'Bash', input: { command: 'build' } } });
    options.onStream!({ type: 'tool_output', data: { id: 'one', tool: 'Bash', output: 'Compiling 50% ' } });
    options.onStream!({ type: 'tool_output', data: { id: 'one', tool: 'Bash', output: secret.slice(0, 4) } });
    options.onStream!({ type: 'tool_output', data: { id: 'one', tool: 'Bash', output: secret.slice(4) + '\n' } });
    return success;
  });

  await withExecutionEnvironment({ GH_TOKEN: secret }, () => f.executor.execute({ ...f.input, onToolEvent }));

  const outputs = onToolEvent.mock.calls.map(([event]) => event).filter((event) => event.type === 'tool_output');
  expect(outputs[0]).toMatchObject({ data: { output: '', preview: 'Compiling 50% ' } });
  expect(outputs[1]).toMatchObject({ data: { output: '', preview: 'Compiling 50% [REDACTED]' } });
  expect(outputs[2]).toMatchObject({ data: { output: 'Compiling 50% [REDACTED]\n', preview: '' } });
  expect(JSON.stringify(outputs)).not.toContain(secret);
});

it('masks short assigned secrets inside provisional previews', async () => {
  const f = fixture(); const onToolEvent = vi.fn();
  f.call.mockImplementation(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'one', tool: 'Bash', input: { command: 'build' } } });
    options.onStream!({ type: 'tool_output', data: { id: 'one', tool: 'Bash', output: 'za' } });
    options.onStream!({ type: 'tool_output', data: { id: 'one', tool: 'Bash', output: 'bz' } });
    return success;
  });

  await withExecutionEnvironment({ GH_TOKEN: 'ab' }, () => f.executor.execute({ ...f.input, onToolEvent }));

  const outputs = onToolEvent.mock.calls.map(([event]) => event).filter((event) => event.type === 'tool_output');
  expect(outputs[1]).toMatchObject({ data: { output: '', preview: 'z[REDACTED]z' } });
  expect(JSON.stringify(outputs)).not.toContain('ab');
});

it('redacts a token revealed by parsing a Unicode-escaped JSON response', async () => {
  const f = fixture();
  const secret = 'github_pat_abcdefg';
  f.call.mockResolvedValue({ ...success, structuredOutput: undefined,
    content: `{"message":"github_pat_abcdef\\u0067","summary":null}` });

  const result = await withExecutionEnvironment({ GH_TOKEN: secret }, () => f.executor.execute(f.input));

  expect(result.message).toBe('[REDACTED]');
  expect(JSON.stringify(result)).not.toContain(secret);
});

it.each(['opencode', 'mock'] as const)('forwards resolved workspace access only to OpenCode (provider=%s)', async (providerType) => {
  const call = vi.fn<ProviderAgent['call']>().mockResolvedValue(success);
  const executor = createManagerTurnExecutor('/repository', {
    ctx: { providerType, lang: 'en', model: 'probe/model', provider: makeProvider({ setup: () => ({ call }) }) },
    strategy: { systemPrompt: 'manager' },
  });
  const openCodeWorkspaceAccess = { ownerId: 'workspace-conversation', directories: ['/repository', '/repo-b', '/repo-c'] };
  const input = { ...fixture().input, openCodeWorkspaceAccess };

  await executor.execute(input);

  expect(call).toHaveBeenCalledOnce();
  const options = call.mock.calls[0]![1];
  expect(options.permissionMode).toBe('full');
  if (providerType === 'opencode') {
    expect(options).toMatchObject({ openCodeWorkspaceAccess });
    expect(call.mock.calls[0]![0]).toMatch(/next turn/i);
  } else {
    expect(options).not.toHaveProperty('openCodeWorkspaceAccess');
    expect(call.mock.calls[0]![0]).toBe(`${childCliGuidance}\n\n${input.prompt}`);
  }
});

it('retains resolved workspace access when OpenCode recovers an overflowing session', async () => {
  const call = vi.fn<ProviderAgent['call']>()
    .mockRejectedValueOnce(new Error('Prompt is too long')).mockResolvedValueOnce(success);
  const executor = createManagerTurnExecutor('/repository', {
    ctx: { providerType: 'opencode', lang: 'en', model: 'probe/model', provider: makeProvider({ setup: () => ({ call }) }) },
    strategy: { systemPrompt: 'manager' },
  });
  const openCodeWorkspaceAccess = { ownerId: 'workspace-conversation', directories: ['/repo-b', '/repo-c'] };
  const input = { ...fixture().input, openCodeWorkspaceAccess };

  await executor.execute(input);

  expect(call.mock.calls.map(([, options]) => options.sessionId)).toEqual(['prior-session', undefined]);
  for (const [, options] of call.mock.calls) expect(options).toMatchObject({ openCodeWorkspaceAccess });
  expect(input.recovery!.invalidateSession).toHaveBeenCalledOnce();
});

it.each([true, false])('delivers manager images according to native capability %s', async (supportsNativeImageInput) => {
  const call = vi.fn<ProviderAgent['call']>().mockResolvedValue(success);
  const executor = createManagerTurnExecutor('/repository', {
    ctx: { providerType: 'mock', lang: 'en', model: undefined,
      provider: makeProvider({ supportsNativeImageInput, setup: () => ({ call }) }) },
    strategy: { systemPrompt: 'manager' },
  });
  const imageAttachments = [{ placeholder: '[Image #2]', path: '/repository/.takt/manager-images/conversation/image-2.png' }];
  const input = { ...fixture().input, prompt: 'Inspect [Image #2]', imageAttachments };

  await executor.execute(input);

  expect(call).toHaveBeenCalledOnce();
  const [prompt, options] = call.mock.calls[0]!;
  if (supportsNativeImageInput) {
    expect(options.imageAttachments).toEqual(imageAttachments);
  } else {
    expect(options.imageAttachments ?? []).toEqual([]);
    expect(prompt).toBe(`${childCliGuidance}\n\n${expandImageAttachmentPlaceholders(input.prompt, imageAttachments)}`);
  }
  expect(options.cwd).toBe('/repository');
});

it.each([true, false])('retains the same manager images during session recovery with native capability %s', async (supportsNativeImageInput) => {
  const call = vi.fn<ProviderAgent['call']>()
    .mockRejectedValueOnce(new Error('Prompt is too long')).mockResolvedValueOnce(success);
  const executor = createManagerTurnExecutor('/repository', {
    ctx: { providerType: 'mock', lang: 'en', model: undefined,
      provider: makeProvider({ supportsNativeImageInput, setup: () => ({ call }) }) },
    strategy: { systemPrompt: 'manager' },
  });
  const imageAttachments = [{ placeholder: '[Image #1]', path: '/repository/.takt/manager-images/conversation/image-1.png' }];
  const invalidateSession = vi.fn(async () => {});
  const input = { ...fixture().input, prompt: 'Inspect [Image #1]', imageAttachments,
    recovery: { context: 'Saved business context', invalidateSession } };

  await executor.execute(input);

  expect(call).toHaveBeenCalledTimes(2);
  expect(invalidateSession).toHaveBeenCalledOnce();
  expect(call.mock.calls.map(([, options]) => options.sessionId)).toEqual(['prior-session', undefined]);
  for (const [prompt, options] of call.mock.calls) {
    expect(prompt).toContain(childCliGuidance);
    if (supportsNativeImageInput) expect(options.imageAttachments).toEqual(imageAttachments);
    else {
      expect(options.imageAttachments ?? []).toEqual([]);
      expect(prompt).toContain(expandImageAttachmentPlaceholders(input.prompt, imageAttachments));
    }
  }
});

it('adds the progress notes guidance without changing the manager prompt that requires goal work-log records', () => {
  const setup = vi.fn<Provider['setup']>(() => ({ call: vi.fn<ProviderAgent['call']>() }));
  const managerPrompt = 'Record each operation and its evidence with takt_record_goal_work_log in the same turn.';

  createManagerTurnExecutor('/repository', { ctx: { providerType: 'mock', lang: 'en', model: undefined, provider: makeProvider({ setup }) },
    strategy: { systemPrompt: managerPrompt } });

  expect(setup).toHaveBeenCalledWith({ name: 'manager', systemPrompt: withProgressNotesGuidance(managerPrompt, 'en') });
});

it('forwards tool identities and batched results with a separate call identity for each provider call', async () => {
  const f = fixture();
  const onToolEvent = vi.fn();
  f.call.mockImplementation(async (_prompt, options) => {
    options.onStream!({ type: 'thinking', data: { thinking: 'hidden' } });
    options.onStream!({ type: 'tool_use', data: { id: 'reused', tool: 'Read', input: { file_path: '日本語.ts' } } });
    options.onStream!({ type: 'tool_result', data: { completedToolIds: ['reused'], content: 'failed', isError: true } });
    return success;
  });
  await f.executor.execute({ ...f.input, onToolEvent });
  await f.executor.execute({ ...f.input, onToolEvent });
  expect(onToolEvent.mock.calls.map(([event]) => event.type)).toEqual(['tool_use', 'tool_result', 'tool_use', 'tool_result']);
  const events = onToolEvent.mock.calls.map(([event]) => event);
  expect(events[0]).toMatchObject({ data: { id: 'reused', input: { file_path: '日本語.ts' } } });
  expect(events[1]).toMatchObject({ data: { completedToolIds: ['reused'], isError: true } });
  expect(events[0].toolActivity.callId).toBe(events[1].toolActivity.callId);
  expect(events[0].toolActivity.callId).not.toBe(events[2].toolActivity.callId);
});

it('assigns an unidentified result to the tool started after a batch that completed both its own and listed tools', async () => {
  const f = fixture();
  const onToolEvent = vi.fn();
  f.call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'a', tool: 'Read', input: {} } });
    options.onStream!({ type: 'tool_use', data: { id: 'b', tool: 'Read', input: {} } });
    options.onStream!({ type: 'tool_result', data: { id: 'a', completedToolIds: ['b'], content: 'batch', isError: false } });
    options.onStream!({ type: 'tool_use', data: { id: 'c', tool: 'Read', input: {} } });
    options.onStream!({ type: 'tool_result', data: { content: 'c result', isError: false } });
    return success;
  });
  await f.executor.execute({ ...f.input, onToolEvent });
  expect(onToolEvent.mock.calls.at(-1)![0]).toMatchObject({ type: 'tool_result', data: { id: 'c', content: 'c result' } });
});

it.each([true, false, undefined])('uses fresh business context only for patrols when patrol=%s', async (patrol) => {
  const { call, executor, input, invalidateSession } = fixture();
  call.mockResolvedValue(success);
  await executor.execute({ ...input, patrol });
  await executor.execute({ ...input, patrol });
  expect(call).toHaveBeenCalledTimes(2);
  for (const [prompt, options] of call.mock.calls) {
    expect(options.sessionId).toBe(patrol ? undefined : input.sessionId);
    expect(options.callerManagedSession).toBe(true);
    if (patrol) {
      expect(prompt).toContain(input.prompt);
      expect(prompt).toContain(input.recovery!.context);
    } else expect(prompt).toBe(`${childCliGuidance}\n\n${input.prompt}`);
  }
  expect(invalidateSession).not.toHaveBeenCalled();
});

it('does not invalidate the conversation session when a patrol retries an overflow', async () => {
  const { call, executor, input, invalidateSession } = fixture();
  call.mockRejectedValueOnce(new Error('Prompt is too long'));
  call.mockResolvedValueOnce(success);
  expect(await executor.execute({ ...input, patrol: true })).toMatchObject({ message: 'reply' });
  expect(call).toHaveBeenCalledTimes(2);
  for (const [prompt, options] of call.mock.calls) {
    expect(options.sessionId).toBeUndefined();
    expect(prompt).toContain(input.recovery!.context);
  }
  expect(invalidateSession).not.toHaveBeenCalled();
});

it('reports activity changes and Bash descriptions without commands or other tool inputs', async () => {
  const { call, executor, input } = fixture();
  const onActivity = vi.fn();
  const events: StreamEvent[] = [
    { type: 'thinking', data: { thinking: 'private reasoning' } },
    { type: 'thinking', data: { thinking: 'more private reasoning' } },
    { type: 'tool_use', data: { id: 'first', tool: 'Bash', input: { description: 'コードを\n読む\u001b[31m', command: 'grep patrol source.ts', timeout: 1000 } } },
    { type: 'tool_use', data: { id: 'second', tool: 'Bash', input: { description: 'コードを 読む', command: 'another private command' } } },
    { type: 'tool_output', data: { tool: 'Bash', output: 'private output' } },
    { type: 'tool_use', data: { id: 'third', tool: 'Read', input: { file: 'private path' } } },
    { type: 'tool_result', data: { id: 'third', content: 'private file', isError: false } },
    { type: 'tool_result', data: { completedToolIds: ['first', 'second'], content: 'private result', isError: false } },
    { type: 'text', data: { text: 'partial reply' } },
    { type: 'text', data: { text: 'more partial reply' } },
  ];
  call.mockImplementation(async (_prompt, options) => {
    for (const event of events) options.onStream!(event);
    return success;
  });
  await executor.execute({ ...input, onActivity });
  const expected = [{ kind: 'thinking' }, { kind: 'tool', tool: 'Bash', description: 'コードを 読む' }, { kind: 'tool', tool: 'Read' },
    { kind: 'tool', tool: 'Bash', description: 'コードを 読む' }, { kind: 'waiting' }, { kind: 'responding' }];
  expect(onActivity.mock.calls.map(([value]) => value)).toEqual(expected);
  onActivity.mockClear();
  await executor.execute({ ...input, onActivity });
  expect(onActivity.mock.calls.map(([value]) => value)).toEqual(expected);
});

it.each([undefined, '', ' \t\n ', 42, null, { text: '説明' }])('uses the Bash name when its description is unusable: %j', async (description) => {
  const { call, executor, input } = fixture();
  const onActivity = vi.fn();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'bash', tool: 'Bash', input: { description, command: 'private command' } } });
    return success;
  });
  await executor.execute({ ...input, onActivity });
  expect(onActivity.mock.calls.map(([value]) => value)).toEqual([{ kind: 'tool', tool: 'Bash' }]);
});

it('does not extract descriptions from commands, nested inputs, or non-Bash tools', async () => {
  const { call, executor, input } = fixture();
  const onActivity = vi.fn();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'bash', tool: 'Bash', input: {
      command: 'コードを読む', nested: { description: 'コードを読む' },
    } } });
    options.onStream!({ type: 'tool_use', data: { id: 'read', tool: 'Read', input: { description: 'コードを読む' } } });
    return success;
  });
  await executor.execute({ ...input, onActivity });
  expect(onActivity.mock.calls.map(([value]) => value)).toEqual([{ kind: 'tool', tool: 'Bash' }, { kind: 'tool', tool: 'Read' }]);
});

it('bounds Bash descriptions and removes terminal controls and Unicode line separators', async () => {
  const { call, executor, input } = fixture();
  const onActivity = vi.fn();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'bash', tool: 'Bash', input: {
      description: '\u001b[31mコード\r\nを\t読む\u2028次\u2029行\u0000' + 'あ'.repeat(300), command: 'private command',
    } } });
    return success;
  });
  await executor.execute({ ...input, onActivity });
  expect(onActivity).toHaveBeenCalledExactlyOnceWith({ kind: 'tool', tool: 'Bash',
    description: ('コード を 読む 次 行' + 'あ'.repeat(300)).slice(0, 256) });
});

it('redacts sensitive values in Bash descriptions before truncating them', async () => {
  const { call, executor, input } = fixture();
  const onActivity = vi.fn();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'bash', tool: 'Bash', input: {
      description: `${'a'.repeat(245)} sk-abcdefgh1234`,
    } } });
    return success;
  });
  await executor.execute({ ...input, onActivity });
  expect(onActivity).toHaveBeenCalledExactlyOnceWith({ kind: 'tool', tool: 'Bash',
    description: `${'a'.repeat(245)} [REDACTED]` });
});

it('updates same-name Bash descriptions and restores the remaining parallel tool description', async () => {
  const { call, executor, input } = fixture();
  const onActivity = vi.fn();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'first', tool: 'Bash', input: { description: '最初の調査' } } });
    options.onStream!({ type: 'tool_use', data: { id: 'second', tool: 'Bash', input: { description: '次の調査' } } });
    options.onStream!({ type: 'tool_result', data: { id: 'second', content: 'private result', isError: false } });
    options.onStream!({ type: 'tool_result', data: { id: 'first', content: 'private result', isError: false } });
    return success;
  });
  await executor.execute({ ...input, onActivity });
  expect(onActivity.mock.calls.map(([value]) => value)).toEqual([
    { kind: 'tool', tool: 'Bash', description: '最初の調査' },
    { kind: 'tool', tool: 'Bash', description: '次の調査' },
    { kind: 'tool', tool: 'Bash', description: '最初の調査' }, { kind: 'waiting' },
  ]);
});

it('does not split a surrogate pair when bounding a Bash description', async () => {
  const { call, executor, input } = fixture();
  const onActivity = vi.fn();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'bash', tool: 'Bash', input: { description: 'a'.repeat(255) + '🙂' } } });
    return success;
  });
  await executor.execute({ ...input, onActivity });
  expect(onActivity).toHaveBeenCalledExactlyOnceWith({ kind: 'tool', tool: 'Bash', description: 'a'.repeat(255) });
});

it('publishes text closed by a normal tool and discards the final block', async () => {
  const { call, executor, input } = fixture();
  const onText = vi.fn<(message: string) => void>();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: 'コードを' } });
    options.onStream!({ type: 'text', data: { text: '読みます。' } });
    expect(onText).not.toHaveBeenCalled();
    options.onStream!({ type: 'tool_use', data: { id: 'tool', tool: 'Bash', input: {} } });
    expect(onText).toHaveBeenCalledExactlyOnceWith('コードを読みます。');
    options.onStream!({ type: 'tool_result', data: { id: 'tool', content: '', isError: false } });
    options.onStream!({ type: 'text', data: { text: '調べがつきました。' } });
    options.onStream!({ type: 'text', data: { text: JSON.stringify(success.structuredOutput) } });
    return success;
  });
  expect(await executor.execute({ ...input, onText })).toMatchObject({ message: 'reply', summary: null,
    sessionId: success.sessionId, assignment: input.assignment });
  expect(onText).toHaveBeenCalledExactlyOnceWith('コードを読みます。');
});

it('keeps normal-tool progress equal to the reply and suppresses the final-output draft', async () => {
  const { call, executor, input } = fixture();
  const onText = vi.fn<(message: string) => void>();
  const onToolEvent = vi.fn();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: '確認しました' } });
    options.onStream!({ type: 'tool_use', data: { id: 'read', tool: 'Read', input: {} } });
    options.onStream!({ type: 'tool_result', data: { id: 'read', content: '', isError: false } });
    options.onStream!({ type: 'text', data: { text: '返答案B' } });
    options.onStream!({ type: 'tool_use', data: { id: 'final', tool: 'StructuredOutput', input: {} } });
    return { ...success, structuredOutput: { message: '確認しました', summary: null } };
  });

  expect(await executor.execute({ ...input, onText, onToolEvent })).toMatchObject({ message: '確認しました' });
  expect(onText).toHaveBeenCalledExactlyOnceWith('確認しました');
  expect(onToolEvent.mock.calls.map(([event]) => event.type)).toEqual(['tool_use', 'tool_result', 'tool_use']);
});

it('removes terminal control sequences before splitting progress text into chunks', async () => {
  const { call, executor, input } = fixture();
  const displayedChunks: string[] = [];
  const text = 'a'.repeat(MAX_CONVERSATION_TEXT_BYTES - 4) + '\u001b[31mZ\u001b[0m';
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text } });
    options.onStream!({ type: 'tool_use', data: { id: 'tool', tool: 'Bash', input: {} } });
    return success;
  });

  await executor.execute({ ...input, onText: (chunk) => displayedChunks.push(toDisplayText(chunk)) });

  expect(displayedChunks.join('')).toBe('a'.repeat(MAX_CONVERSATION_TEXT_BYTES - 4) + 'Z');
  for (const chunk of displayedChunks) expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(MAX_CONVERSATION_TEXT_BYTES);
});

it('redacts tokens exposed by removing terminal control sequences', async () => {
  const { call, executor, input } = fixture();
  const onText = vi.fn<(message: string) => void>();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: 'sk-\u001b[31mABCDEFGH' } });
    options.onStream!({ type: 'tool_use', data: { id: 'tool', tool: 'Bash', input: {} } });
    return success;
  });

  await executor.execute({ ...input, onText });

  expect(onText).toHaveBeenCalledExactlyOnceWith('[REDACTED]');
});

it.each(['final tool only', 'plain text only'] as const)('returns one manager reply without progress for %s', async (mode) => {
  const { call, executor, input } = fixture();
  const onText = vi.fn();
  call.mockImplementationOnce(async (_prompt, options) => {
    if (mode === 'final tool only') options.onStream!({ type: 'tool_use', data: { id: 'final', tool: 'StructuredOutput', input: {} } });
    else options.onStream!({ type: 'text', data: { text: '本文だけの返答' } });
    return { ...success, content: '本文だけの返答', structuredOutput: mode === 'final tool only'
      ? { message: '本文だけの返答', summary: null } : undefined };
  });

  expect(await executor.execute({ ...input, onText })).toMatchObject({ message: '本文だけの返答' });
  expect(onText).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledOnce();
});

it('discards all streamed text when no tool closes a block', async () => {
  const { call, executor, input } = fixture();
  const onText = vi.fn<(message: string) => void>();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: '最終返答の前置きです。' } });
    options.onStream!({ type: 'text', data: { text: JSON.stringify(success.structuredOutput) } });
    return success;
  });
  expect(await executor.execute({ ...input, onText })).toMatchObject({ message: 'reply' });
  expect(onText).not.toHaveBeenCalled();
});

it('does not publish whitespace-only text blocks', async () => {
  const { call, executor, input } = fixture();
  const onText = vi.fn<(message: string) => void>();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: ' \t\n ' } });
    options.onStream!({ type: 'tool_use', data: { id: 'bash', tool: 'Bash', input: {} } });
    options.onStream!({ type: 'text', data: { text: '\n ' } });
    return success;
  });
  const turnInput = { ...input, onText };
  await executor.execute(turnInput);
  expect(onText).not.toHaveBeenCalled();
});

it.each([
  ...[16383, 16384, 16385].flatMap((bytes) => [false, true].map((split) => ({
    name: `ASCII ${bytes} bytes, split=${split}`,
    chunks: split ? ['a'.repeat(bytes - 1), 'b'] : ['a'.repeat(bytes - 1) + 'b'],
  }))),
  { name: 'Japanese text', chunks: ['あ'.repeat(6000), '後続'] },
  { name: 'surrogate pair across stream events', chunks: ['a'.repeat(16383) + '\ud83d', '\ude00末尾'] },
  { name: 'whitespace-only delivery chunk', chunks: ['a'.repeat(16384), ' '.repeat(16384), 'b'] },
])('delivers the complete text before the tool within each message limit: $name', async ({ chunks }) => {
  const { call, executor, input } = fixture();
  const onText = vi.fn<(message: string) => void>();
  const text = chunks.join('');
  const delivered = () => onText.mock.calls.map(([message]) => message);
  call.mockImplementationOnce(async (_prompt, options) => {
    for (const text of chunks) options.onStream!({ type: 'text', data: { text } });
    expect(onText).not.toHaveBeenCalled();
    options.onStream!({ type: 'tool_use', data: { id: 'bounded', tool: 'Read', input: {} } });
    return success;
  });
  await executor.execute({ ...input, onText, onToolEvent: () => {
    expect(delivered().join('')).toHaveLength(text.length);
    expect(delivered().join('')).toBe(text);
  } });
  expect(delivered().join('')).toBe(text);
  for (const message of delivered()) {
    expect(Buffer.byteLength(message, 'utf8')).toBeLessThanOrEqual(MAX_PROCESS_PROGRESS_BYTES);
    expect(message).toBe(Buffer.from(message, 'utf8').toString('utf8'));
  }
});

it('discards unflushed and late text after the same turn is cancelled', async () => {
  const { call, executor, input } = fixture();
  const controller = new AbortController();
  const onText = vi.fn<(message: string) => void>();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: '表示済み' } });
    options.onStream!({ type: 'tool_use', data: { id: 'bash', tool: 'Bash', input: {} } });
    expect(onText).toHaveBeenCalledExactlyOnceWith('表示済み');
    options.onStream!({ type: 'text', data: { text: '未確定' } });
    controller.abort();
    options.onStream!({ type: 'text', data: { text: '遅延' } });
    options.onStream!({ type: 'tool_use', data: { id: 'late', tool: 'Read', input: {} } });
    return success;
  });
  const turnInput = { ...input, onText, abortSignal: controller.signal };
  await expect(executor.execute(turnInput)).rejects.toThrow();
  expect(onText).toHaveBeenCalledExactlyOnceWith('表示済み');
});

it('does not forward invalid tool labels or activity after cancellation', async () => {
  const { call, executor, input } = fixture();
  const onActivity = vi.fn();
  const controller = new AbortController();
  call.mockImplementationOnce(async (_prompt, options) => {
    for (const tool of ['Bash\nprivate command', '\x1b[2J', 'B'.repeat(129)]) {
      options.onStream!({ type: 'tool_use', data: { id: 'invalid', tool, input: {} } });
    }
    controller.abort();
    options.onStream!({ type: 'thinking', data: { thinking: 'late' } });
    return success;
  });
  await expect(executor.execute({ ...input, onActivity, abortSignal: controller.signal })).rejects.toThrow();
  expect(onActivity).not.toHaveBeenCalled();
});

it('reports each provider stream event including tool results that cannot be parsed', async () => {
  const { call, executor, input } = fixture();
  const onProviderOutput = vi.fn();
  const events: StreamEvent[] = [
    { type: 'text', data: { text: 'working' } },
    { type: 'thinking', data: { thinking: 'planning' } },
    { type: 'tool_use', data: { id: 'add', tool: 'takt_add_workspace_repository', input: {} } },
    { type: 'tool_result', data: { id: 'add', content: 'invalid JSON', isError: false } },
    { type: 'tool_output', data: { tool: 'Bash', output: 'running' } },
  ];
  call.mockImplementationOnce(async (_prompt, options) => {
    for (const [index, event] of events.entries()) {
      options.onStream!(event);
      expect(onProviderOutput).toHaveBeenCalledTimes(index + 1);
    }
    return success;
  });
  const turnInput = { ...input, onProviderOutput };
  expect(await executor.execute(turnInput)).toMatchObject({ message: 'reply' });
});

it('reports provider output on both the initial call and the overflow retry', async () => {
  const { call, executor, input } = fixture();
  const onProviderOutput = vi.fn();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: 'first attempt' } });
    throw new Error('Prompt is too long');
  });
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: 'second attempt' } });
    return success;
  });
  const turnInput = { ...input, onProviderOutput };
  expect(await executor.execute(turnInput)).toMatchObject({ message: 'reply' });
  expect(onProviderOutput).toHaveBeenCalledTimes(2);
});

it('discards text from a failed attempt before publishing text from the retry', async () => {
  const { call, executor, input } = fixture();
  const onText = vi.fn<(message: string) => void>();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: '初回の文' } });
    throw new Error('Prompt is too long');
  });
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: '再試行の文' } });
    expect(onText).not.toHaveBeenCalled();
    options.onStream!({ type: 'tool_use', data: { id: 'read', tool: 'Read', input: {} } });
    return success;
  });
  expect(await executor.execute({ ...input, onText })).toMatchObject({ message: 'reply' });
  expect(onText).toHaveBeenCalledExactlyOnceWith('再試行の文');
});

it('propagates cancellation to the provider without retrying the aborted turn', async () => {
  const { call, executor, input } = fixture();
  const controller = new AbortController();
  let providerSignal: AbortSignal | undefined;
  call.mockImplementationOnce((_prompt, options) => new Promise((_resolve, reject) => {
    providerSignal = options.abortSignal;
    options.abortSignal!.addEventListener('abort', () => reject(new Error('provider interrupted')), { once: true });
  }));
  const running = executor.execute({ ...input, abortSignal: controller.signal });
  const observed = expect(running).rejects.toThrow('provider interrupted');
  controller.abort();
  await observed;
  expect(providerSignal?.aborted).toBe(true);
  expect(call).toHaveBeenCalledOnce();
});

it('allows callers without an output callback to complete after thirty minutes', async () => {
  vi.useFakeTimers();
  const { call, executor, input } = fixture();
  let finish!: () => void;
  call.mockImplementationOnce((_prompt, options) => new Promise((resolve) => {
    options.onStream!({ type: 'text', data: { text: 'conversation output' } });
    finish = () => resolve(success);
  }));
  const running = executor.execute(input);
  try {
    await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
    expect(call.mock.calls[0]![1].abortSignal?.aborted).toBe(false);
    finish();
    expect(await running).toMatchObject({ message: 'reply', sessionId: 'fresh-session' });
  } finally { finish(); await running; }
});

it('invalidates a rejected resume before one fresh call and preserves its business context', async () => {
  const { call, executor, input, invalidateSession } = fixture();
  call.mockResolvedValueOnce({ ...success, status: 'error', failureCategory: 'session_continuation_unsupported', error: 'cannot resume' });
  call.mockImplementationOnce(async (prompt, options) => {
    expect(invalidateSession).toHaveBeenCalledOnce();
    expect(options).toMatchObject({ callerManagedSession: true, sessionId: undefined });
    expect(prompt).toContain(input.recovery!.context);
    return success;
  });
  expect(await executor.execute(input)).toMatchObject({ message: 'reply', sessionId: 'fresh-session' });
  expect(call).toHaveBeenCalledTimes(2);
});

it('does not retry an approved registration turn after a session continuation failure', async () => {
  const { call, executor, input, invalidateSession } = fixture();
  call.mockResolvedValueOnce({ ...success, status: 'error', failureCategory: 'session_continuation_unsupported', error: 'cannot resume' });
  await expect(executor.execute({ ...input, directorRegistration: { operationId: 'registration', proposal: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    directorConversationId: 'director-' + 'a'.repeat(64), revision: 4, managerId: 'manager-' + 'b'.repeat(64),
    repositoryDirectory: '/repository', summary: { objective: 'Approved', acceptanceCriteria: ['Works'], constraints: [], outOfScope: [] },
  } } })).rejects.toMatchObject({ failureCategory: 'session_continuation_unsupported' });
  expect(call).toHaveBeenCalledOnce();
  expect(invalidateSession).not.toHaveBeenCalled();
});

it('returns a successful reply containing the failure category name without invalidating or replaying its session', async () => {
  const { call, executor, input, invalidateSession } = fixture();
  call.mockResolvedValueOnce({ ...success, structuredOutput: { message: 'session_continuation_unsupported', summary: null } });
  expect(await executor.execute(input)).toMatchObject({ message: 'session_continuation_unsupported' });
  expect(call).toHaveBeenCalledExactlyOnceWith(`${childCliGuidance}\n\n${input.prompt}`, expect.objectContaining({ sessionId: input.sessionId }));
  expect(invalidateSession).not.toHaveBeenCalled();
});

it.each(['generic', 'tools', 'second-recovery'] as const)('does not replay the turn after %s failure', async (failure) => {
  const { call, executor, input, invalidateSession } = fixture();
  call.mockImplementationOnce(async (_prompt, options) => {
    if (failure === 'tools') options.onStream!({ type: 'tool_use', data: { id: 'tool', tool: 'Bash', input: {} } });
    return { ...success, status: 'error', error: failure === 'generic' ? 'provider failed' : 'cannot resume',
      ...(failure === 'generic' ? {} : { failureCategory: 'session_continuation_unsupported' as const }) };
  });
  call.mockRejectedValueOnce(new Error('prompt is too long'));
  await expect(executor.execute(input)).rejects.toThrow();
  expect(call).toHaveBeenCalledTimes(failure === 'second-recovery' ? 2 : 1);
  expect(invalidateSession).toHaveBeenCalledTimes(failure === 'generic' ? 0 : 1);
});

it('shares a single recovery budget between overflow and an explicit resume rejection', async () => {
  const { call, executor, input, invalidateSession } = fixture();
  call.mockRejectedValueOnce(new Error('prompt is too long'));
  call.mockResolvedValueOnce({ ...success, status: 'error', error: 'cannot resume', failureCategory: 'session_continuation_unsupported' });
  await expect(executor.execute(input)).rejects.toMatchObject({ failureCategory: 'session_continuation_unsupported' });
  expect(call).toHaveBeenCalledTimes(2); expect(invalidateSession).toHaveBeenCalledOnce();
});

it('does not retain a rejected session ID when fresh success omits a new ID', async () => {
  const { call, executor, input } = fixture();
  call.mockResolvedValueOnce({ ...success, status: 'error', error: 'cannot resume', failureCategory: 'session_continuation_unsupported' });
  call.mockResolvedValueOnce({ ...success, sessionId: undefined });
  expect((await executor.execute(input)).sessionId).toBeUndefined();
});

it.each(['result', 'throw'] as const)('retries prompt overflow from a provider %s once without a conversation facade', async (failure) => {
  const { call, executor, input } = fixture();
  if (failure === 'throw') call.mockRejectedValueOnce(new Error('Prompt is too long'));
  else call.mockResolvedValueOnce({ ...success, status: 'error', error: 'Prompt is too long' });
  call.mockResolvedValueOnce(success);
  expect(await executor.execute({ ...input, recovery: undefined })).toMatchObject({ sessionId: 'fresh-session', message: 'reply' });
  expect(call).toHaveBeenCalledTimes(2);
  expect(call.mock.calls[0]![1].sessionId).toBe('prior-session');
  expect(call.mock.calls[1]![1].sessionId).toBeUndefined();
  expect(call.mock.calls[1]![0]).toBe(call.mock.calls[0]![0]);
  expect(call.mock.calls[1]![1].callerManagedSession).toBeUndefined();
});

it.each(['result', 'throw'] as const)('returns a second overflow %s failure without a third attempt', async (failure) => {
  const { call, executor, input } = fixture();
  if (failure === 'throw') call.mockRejectedValue(new Error('Prompt is too long'));
  else call.mockResolvedValue({ ...success, status: 'error', error: 'Prompt is too long' });
  await expect(executor.execute(input)).rejects.toThrow('Prompt is too long');
  expect(call).toHaveBeenCalledTimes(2);
});

it('never retries overflow after using a tool or after cancellation', async () => {
  const { call, executor, input } = fixture();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream?.({ type: 'tool_use', data: { tool: 'Bash', id: 'tool-1', input: {} } });
    throw new Error('Prompt is too long');
  });
  await expect(executor.execute(input)).rejects.toThrow('Prompt is too long');
  expect(call).toHaveBeenCalledOnce();
  const controller = new AbortController();
  call.mockImplementationOnce(async () => { controller.abort(); throw new Error('Prompt is too long'); });
  await expect(executor.execute({ ...input, abortSignal: controller.signal })).rejects.toThrow();
  expect(call).toHaveBeenCalledTimes(2);
});

it('suppresses diagnostics only within the private async call while another call remains observable', async () => {
  const { call, executor, input } = fixture();
  let release!: () => void;
  const observed: boolean[] = [];
  call.mockImplementationOnce(async () => {
    observed.push(diagnosticLoggingSuppressed());
    await new Promise<void>((resolve) => { release = resolve; });
    observed.push(diagnosticLoggingSuppressed());
    return success;
  });
  const privateTurn = executor.execute(input);
  try {
    expect(diagnosticLoggingSuppressed()).toBe(false);
    expect(withoutDiagnosticLogging(() => diagnosticLoggingSuppressed())).toBe(true);
  } finally { release(); }
  await privateTurn;
  expect(observed).toEqual([true, true]);
  call.mockImplementationOnce(async () => { expect(diagnosticLoggingSuppressed()).toBe(false); return success; });
  await executor.execute({ ...input, recovery: undefined });
  expect(call.mock.calls[1]![1].callerManagedSession).toBeUndefined();
});

function mcpFixture() {
  const { call, input, invalidateSession } = fixture();
  let available = true;
  const prepared = { dispose: vi.fn(async () => { available = false; }) };
  const prepare = vi.fn(async () => prepared);
  vi.spyOn(mcpAdapters, 'createMcpAdapter').mockReturnValue({ validate: vi.fn(), prepare, classifyFailure: () => ({ category: 'provider_error' }) });
  const executor = createManagerTurnExecutor('/repository', { ctx: { providerType: 'mock', lang: 'en', model: undefined,
    mcpServers: { context: { command: 'manager-context-server' } }, provider: makeProvider({ setup: () => ({ call }) }) }, strategy: { systemPrompt: 'manager' } });
  const checkCall = () => {
    expect(available).toBe(true);
    expect(prepared.dispose).not.toHaveBeenCalled();
    expect(call.mock.calls.at(-1)![1]).toMatchObject({ callerManagedMcp: true, preparedMcp: prepared });
  };
  return { call, input, invalidateSession, executor, prepared, prepare, checkCall };
}

it('releases prepared MCP when a tool text observer throws', async () => {
  const { call, input, executor, prepared } = mcpFixture();
  call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: '終了前の本文' } });
    options.onStream!({ type: 'tool_use', data: { id: 'read', tool: 'Read', input: {} } });
    return success;
  });
  await expect(executor.execute({ ...input, onText() { throw new Error('observer failed'); } })).rejects.toThrow('observer failed');
  expect(prepared.dispose).toHaveBeenCalledOnce();
});

it.each(['success', 'generic', 'second-failure', 'running-abort', 'between-attempt-abort'] as const)(
  'retains MCP through its last consumer and releases it after %s', async (outcome) => {
    const { call, input, invalidateSession, executor, prepared, prepare, checkCall } = mcpFixture();
    const controller = new AbortController();
    let release!: () => void;
    const invalidation = new Promise<void>((resolve) => { release = resolve; });
    if (outcome === 'between-attempt-abort') invalidateSession.mockImplementationOnce(() => invalidation);
    call.mockImplementationOnce(async () => {
      checkCall();
      if (outcome === 'success') return success;
      if (outcome === 'running-abort') {
        controller.abort();
        throw controller.signal.reason;
      }
      return { ...success, status: 'error', error: 'provider failed',
        ...(outcome === 'generic' ? {} : { failureCategory: 'session_continuation_unsupported' as const }) };
    });
    if (outcome === 'second-failure') call.mockImplementationOnce(async () => { checkCall(); throw new Error('prompt is too long'); });
    const running = executor.execute({ ...input, abortSignal: controller.signal });
    const observed = outcome === 'success' ? expect(running).resolves.toMatchObject({ message: 'reply' }) : expect(running).rejects.toThrow();
    if (outcome === 'between-attempt-abort') {
      try {
        await vi.waitFor(() => expect(invalidateSession).toHaveBeenCalledOnce());
        expect(prepared.dispose).not.toHaveBeenCalled();
        controller.abort();
      } finally { release(); }
    }
    await observed;
    expect(call).toHaveBeenCalledTimes(outcome === 'second-failure' ? 2 : 1);
    expect(prepare).toHaveBeenCalledOnce();
    expect(prepared.dispose).toHaveBeenCalledOnce();
  },
);

it.each([false, true])('awaits final MCP cleanup and propagates its rejection (%s)', async (fails) => {
  const { call, input, executor, prepared } = mcpFixture();
  let finish!: () => void;
  prepared.dispose.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
    finish = () => fails ? reject(new Error('cleanup failed')) : resolve();
  }));
  call.mockResolvedValueOnce(success);
  let settled = false;
  const running = executor.execute(input).finally(() => { settled = true; });
  const observed = fails ? expect(running).rejects.toThrow('cleanup failed') : expect(running).resolves.toMatchObject({ message: 'reply' });
  try {
    await vi.waitFor(() => expect(prepared.dispose).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
  } finally { finish(); }
  await observed;
});
