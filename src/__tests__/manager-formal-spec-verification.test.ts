import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createManagerTurnExecutor } from '../features/manager/turnExecutor.js';
import { makeProvider } from './test-helpers.js';
import type { Provider, ProviderAgent } from '../infra/providers/types.js';
import type { FormalSpecVerificationResult } from '../features/interactive/formalSpecVerification.js';
import { runFormalSpecVerification, cleanupFormalSpecVerificationArtifacts } from '../features/interactive/formalSpecVerification.js';
import { loadTemplate } from '../shared/prompts/index.js';
import { withExecutionEnvironment } from '../shared/utils/execution-env.js';
import { PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME } from '../shared/types/provider.js';
import { MAX_CONVERSATION_TEXT_BYTES } from '../shared/types/conversation-activity.js';
import { getLabel } from '../shared/i18n/index.js';

vi.mock('../features/interactive/formalSpecVerification.js', () => ({
  runFormalSpecVerification: vi.fn(), cleanupFormalSpecVerificationArtifacts: vi.fn(),
}));
const verification: FormalSpecVerificationResult = { verdict: 'passed', verificationStarted: true,
  quint: { status: 'passed' }, alloy: { status: 'passed' },
  artifacts: { runDirectory: '/repo/.takt/runs/verify-test', specifications: { quint: '/repo/spec.qnt' }, logs: {} } };
const success = { persona: 'manager', status: 'done' as const, timestamp: new Date() };
function fixture(mode = true) {
  const call = vi.fn<ProviderAgent['call']>();
  const setup = vi.fn<Provider['setup']>(() => ({ call }));
  const executor = createManagerTurnExecutor('/repo', { ctx: { provider: makeProvider({ setup,
    nativeStructuredOutputToolName: PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME }), providerType: 'mock', model: undefined, lang: 'ja' },
    strategy: { systemPrompt: 'manager system prompt' } });
  const input = { prompt: '/verify', sessionId: 'same-conversation', assignment: { kind: 'repository' as const, repositoryDirectory: '/repo' },
    abortSignal: new AbortController().signal, verify: { repositoryDirectory: '/repo', mode, comments: false, modelCheckTimeoutSeconds: 42 },
    recovery: { context: '{"pending":{"specifications":{"quint":"module csv {}"}}}', invalidateSession: vi.fn() } };
  return { call, setup, executor, input };
}
beforeEach(() => { vi.clearAllMocks(); vi.mocked(runFormalSpecVerification).mockResolvedValue(verification); });
afterEach(() => { vi.restoreAllMocks(); });
it('redacts assigned credentials before verification artifacts, streamed tools and the returned message', async () => {
  const f = fixture(); const onToolEvent = vi.fn();
  f.call.mockImplementation(async (_prompt, options) => {
    options.onStream!({ type: 'tool_result', data: { content: 'fixture-verification-value', isError: false } });
    return { ...success, content: 'generated specification',
      structuredOutput: { message: 'verified fixture-verification-value', summary: null } };
  });
  const result = await withExecutionEnvironment({ GH_TOKEN: 'fixture-verification-value' },
    () => f.executor.execute({ ...f.input, onToolEvent }));
  expect(runFormalSpecVerification).toHaveBeenCalledWith('generated specification', '/repo', expect.any(Object));
  expect(result.message).toBe('verified [REDACTED]');
  expect(onToolEvent).toHaveBeenCalledTimes(2);
  expect(onToolEvent.mock.calls.filter(([event]) => event.type === 'tool_result')
    .map(([event]) => event.type === 'tool_result' ? event.data.content : undefined)).toEqual(['[REDACTED]', '[REDACTED]']);
});

it('does not verify a generated specification after secret redaction changes its contents', async () => {
  const f = fixture();
  const secret = 'fixture-generated-spec-secret';
  f.call.mockResolvedValue({ ...success, content: `module ${secret} {}`, sessionId: 'generated-session' });

  const result = await withExecutionEnvironment({ GH_TOKEN: secret }, () => f.executor.execute(f.input));

  expect(runFormalSpecVerification).not.toHaveBeenCalled();
  expect(result.message).toContain(getLabel('manager.verifySensitiveSpecRejected', 'ja'));
  expect(result.message).toContain('[REDACTED]');
  expect(result.message).not.toContain(secret);
});
it('redacts secrets that appear after parsing an escaped interpretation response', async () => {
  const f = fixture();
  const secret = 'fixture-verification-secret';
  f.call.mockResolvedValueOnce({ ...success, content: '```quint\nmodule csv {}\n```', sessionId: 'generated' });
  f.call.mockResolvedValueOnce({ ...success, structuredOutput: undefined,
    content: '{"message":"fixture\\u002dverification\\u002dsecret","summary":null}', sessionId: 'interpreted' });

  const result = await withExecutionEnvironment({ GH_TOKEN: secret }, () => f.executor.execute(f.input));

  expect(result.message).toBe('[REDACTED]');
  expect(result.message).not.toContain(secret);
});
it('carries workspace access through both OpenCode verification calls while retaining read-only tools', async () => {
  const call = vi.fn<ProviderAgent['call']>()
    .mockResolvedValueOnce({ ...success, content: 'generated specification', sessionId: 'generated' })
    .mockResolvedValueOnce({ ...success, content: '', structuredOutput: { message: 'verified', summary: null } });
  const executor = createManagerTurnExecutor('/repo', {
    ctx: { provider: makeProvider({ setup: () => ({ call }) }), providerType: 'opencode', model: 'probe/model', lang: 'ja' },
    strategy: { systemPrompt: 'manager' },
  });
  const openCodeWorkspaceAccess = { ownerId: 'workspace-conversation', directories: ['/repo', '/repo-b', '/repo-c'] };
  const input = { ...fixture().input, openCodeWorkspaceAccess };

  expect(await executor.execute(input)).toMatchObject({ message: 'verified' });

  expect(call).toHaveBeenCalledTimes(2);
  for (const [, options] of call.mock.calls) expect(options).toMatchObject({
    openCodeWorkspaceAccess, permissionMode: 'readonly', internalAgentIsolation: 'strict-readonly',
  });
  expect(call.mock.calls[1]![1]).toMatchObject({ allowedTools: ['Read'], allowReadonlyFileRead: true });
});
it('forwards generation and interpretation tools with distinct call identities while retaining readonly permissions', async () => {
  const f = fixture();
  const onToolEvent = vi.fn();
  f.call.mockImplementation(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'same', tool: 'Read', input: { file_path: 'spec.qnt' } } });
    options.onStream!({ type: 'tool_result', data: { id: 'same', content: 'spec-result', isError: false } });
    return { ...success, content: 'generated specification', structuredOutput: { message: 'verified', summary: null } };
  });
  await f.executor.execute({ ...f.input, onToolEvent });
  expect(f.call).toHaveBeenCalledTimes(2);
  const events = onToolEvent.mock.calls.map(([event]) => event);
  expect(events.map((event) => event.type)).toEqual(['tool_use', 'tool_result', 'tool_use', 'tool_result']);
  expect(events[0].toolActivity.callId).toBe(events[1].toolActivity.callId);
  expect(events[2].toolActivity.callId).toBe(events[3].toolActivity.callId);
  expect(events[0].toolActivity.callId).not.toBe(events[2].toolActivity.callId);
  for (const [, options] of f.call.mock.calls) expect(options).toMatchObject({
    permissionMode: 'readonly', internalAgentIsolation: 'strict-readonly',
  });
});
it.each(['provided-id', ''])('identifies ID-less verify outputs and results in generation and interpretation (start ID=%j)', async (startId) => {
  const f = fixture();
  const onToolEvent = vi.fn();
  f.call.mockImplementation(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: startId, tool: 'Read', input: { file_path: 'spec.qnt' } } });
    options.onStream!({ type: 'tool_output', data: { tool: 'Read', output: 'reading specification' } });
    options.onStream!({ type: 'tool_result', data: { content: 'spec-result', isError: false } });
    return { ...success, content: 'generated specification', structuredOutput: { message: 'verified', summary: null } };
  });
  expect(await f.executor.execute({ ...f.input, onToolEvent })).toMatchObject({ message: 'verified' });
  const events = onToolEvent.mock.calls.map(([event]) => event);
  expect(events.map((event) => event.type)).toEqual(['tool_use', 'tool_output', 'tool_result', 'tool_use', 'tool_output', 'tool_result']);
  for (const offset of [0, 3]) {
    const id = events[offset].data.id;
    expect(id).toEqual(expect.any(String));
    expect(id).not.toBe('');
    if (startId !== '') expect(id).toBe(startId);
    expect(events[offset + 1].data.id).toBe(id);
    expect(events[offset + 2].data.id).toBe(id);
    expect(events[offset].toolActivity.callId).toBe(events[offset + 2].toolActivity.callId);
  }
  expect(events[0].toolActivity.callId).not.toBe(events[3].toolActivity.callId);
  for (const [, options] of f.call.mock.calls) expect(options).toMatchObject({
    permissionMode: 'readonly', internalAgentIsolation: 'strict-readonly',
  });
});
it.each([
  { ending: 'done', cancelled: false }, { ending: 'throw', cancelled: false }, { ending: 'error', cancelled: false },
  { ending: 'done', cancelled: true }, { ending: 'throw', cancelled: true }, { ending: 'error', cancelled: true },
] as const)('flushes generation text before settling after $ending unless cancelled=$cancelled', async ({ ending, cancelled }) => {
  const f = fixture();
  const controller = new AbortController();
  const events: string[] = [];
  const failure = new Error('generation failed');
  const text = 'a'.repeat(16378) + ' sk-abcdefghijk\n末尾';
  const expected = 'a'.repeat(16378) + ' [REDACTED]\n末尾';
  f.call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text } });
    if (cancelled) controller.abort();
    if (ending === 'throw') throw failure;
    return { ...success, status: ending === 'error' ? 'error' : 'done', content: 'generated specification',
      ...(ending === 'error' ? { error: failure.message } : {}) };
  });
  f.call.mockResolvedValueOnce({ ...success, content: '', structuredOutput: { message: '検証結果', summary: null } });
  const execution = f.executor.execute({ ...f.input, abortSignal: controller.signal,
    onText: (message) => events.push(message) }).finally(() => { events.push('settled'); });
  if (ending === 'done' && !cancelled) await execution;
  else if (ending === 'throw') await expect(execution).rejects.toBe(failure);
  else await expect(execution).rejects.toThrow();
  expect(events.at(-1)).toBe('settled');
  expect(events.slice(0, -1).join('')).toBe(cancelled ? '' : expected);
  for (const chunk of events.slice(0, -1)) expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(MAX_CONVERSATION_TEXT_BYTES);
  expect(f.call).toHaveBeenCalledTimes(ending === 'done' && !cancelled ? 2 : 1);
  if (ending === 'done' && !cancelled) {
    expect(runFormalSpecVerification).toHaveBeenCalledOnce();
    expect(cleanupFormalSpecVerificationArtifacts).toHaveBeenCalledOnce();
  } else {
    expect(runFormalSpecVerification).not.toHaveBeenCalled();
    expect(cleanupFormalSpecVerificationArtifacts).not.toHaveBeenCalled();
  }
});
it('flushes generation and interpretation text separately and suppresses interpretation text after cancellation', async () => {
  const f = fixture();
  const onText = vi.fn<(message: string) => void>();
  const controller = new AbortController();
  f.call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: '仕様を作成します。' } });
    return { ...success, content: '```quint\nmodule csv {}\n```' };
  });
  f.call.mockImplementationOnce(async (_prompt, options) => {
    expect(onText).toHaveBeenCalledExactlyOnceWith('仕様を作成します。');
    options.onStream!({ type: 'text', data: { text: '解釈中の未確定本文' } });
    controller.abort();
    return { ...success, content: '', structuredOutput: { message: 'result', summary: null } };
  });
  await f.executor.execute({ ...f.input, onText, abortSignal: controller.signal });
  expect(onText).toHaveBeenCalledExactlyOnceWith('仕様を作成します。');
  expect(cleanupFormalSpecVerificationArtifacts).toHaveBeenCalledExactlyOnceWith(verification);
});
it.each([false, true])('publishes only normal-tool interpretation text and suppresses final-output text (withTool=%s)', async (withTool) => {
  const f = fixture();
  const messages: string[] = [];
  const structuredOutput = { message: '検証結果', summary: null };
  const text = 'a'.repeat(16378) + ' sk-abcdefghijk\n' + 'あ'.repeat(6000) + '後続';
  const expected = 'a'.repeat(16378) + ' [REDACTED]\n' + 'あ'.repeat(6000) + '後続';
  f.call.mockImplementationOnce(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: '仕様を作成します。' } });
    return { ...success, content: 'generated specification' };
  });
  f.call.mockImplementationOnce(async (_prompt, options) => {
    expect(messages).toEqual(['仕様を作成します。']);
    options.onStream!({ type: 'text', data: { text } });
    if (withTool) {
      options.onStream!({ type: 'tool_use', data: { id: 'read', tool: 'Read', input: {} } });
      expect(messages.slice(1).join('')).toBe(expected);
      options.onStream!({ type: 'tool_result', data: { id: 'read', content: '', isError: false } });
    }
    options.onStream!({ type: 'text', data: { text: '解釈しました。'.repeat(6000) } });
    options.onStream!({ type: 'text', data: { text: JSON.stringify(structuredOutput) } });
    options.onStream!({ type: 'tool_use', data: { id: 'final', tool: 'StructuredOutput', input: structuredOutput } });
    return { ...success, content: '', structuredOutput };
  });
  const result = await f.executor.execute({ ...f.input, onText: (text) => messages.push(text) });
  expect(messages.join('')).toBe('仕様を作成します。' + (withTool ? expected : ''));
  for (const chunk of messages) expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(MAX_CONVERSATION_TEXT_BYTES);
  expect(result).toMatchObject({ message: '検証結果', summary: null, assignment: f.input.assignment });
  expect(runFormalSpecVerification).toHaveBeenCalledExactlyOnceWith('generated specification', '/repo', {
    abortSignal: f.input.abortSignal, modelCheckTimeoutSeconds: 42,
  });
  expect(cleanupFormalSpecVerificationArtifacts).toHaveBeenCalledExactlyOnceWith(verification);
});
it('uses the interactive checker and returns its result to the same read-only manager session', async () => {
  const f = fixture();
  f.call.mockResolvedValueOnce({ ...success, content: '```quint\nmodule csv {}\n```\n```alloy\nsig CSV {}\n```', sessionId: 'generated' });
  f.call.mockResolvedValueOnce({ ...success, content: '', structuredOutput: { message: '検証を通過しました。', summary: null }, sessionId: 'interpreted' });
  expect(await f.executor.execute(f.input)).toMatchObject({ message: '検証を通過しました。', summary: null, sessionId: 'interpreted' });
  expect(runFormalSpecVerification).toHaveBeenCalledExactlyOnceWith('```quint\nmodule csv {}\n```\n```alloy\nsig CSV {}\n```', '/repo', {
    abortSignal: f.input.abortSignal, modelCheckTimeoutSeconds: 42,
  });
  expect(f.call.mock.calls[0]?.[0]).toContain(f.input.recovery.context);
  expect(f.call.mock.calls[0]?.[1]).toMatchObject({ sessionId: 'same-conversation', internalAgentIsolation: 'strict-readonly' });
  expect(f.call.mock.calls[1]?.[0]).toContain('"verdict": "passed"');
  expect(f.call.mock.calls[1]?.[1]).toMatchObject({ sessionId: 'generated', permissionMode: 'readonly', readonlyFileReadPaths: ['/repo/spec.qnt'] });
  for (const [, options] of f.call.mock.calls) expect(options).not.toHaveProperty('mcpServers');
  expect(cleanupFormalSpecVerificationArtifacts).toHaveBeenCalledExactlyOnceWith(verification);
});
it('returns the interactive unavailable message without calling providers or checkers when disabled', async () => {
  const f = fixture(false);
  expect(await f.executor.execute(f.input)).toMatchObject({ message: '/verify は形式仕様モードでのみ使用できます。', sessionId: 'same-conversation' });
  expect(f.call).not.toHaveBeenCalled(); expect(runFormalSpecVerification).not.toHaveBeenCalled();
});
it('does not verify a normal proposal automatically', async () => {
  const f = fixture(); const { verify: _verify, ...input } = f.input;
  f.call.mockResolvedValueOnce({ ...success, content: '', structuredOutput: { message: '登録案です。', summary: null } });
  await f.executor.execute(input);
  expect(runFormalSpecVerification).not.toHaveBeenCalled();
});
it('cleans successful artifacts even when interpretation fails', async () => {
  const f = fixture();
  f.call.mockResolvedValueOnce({ ...success, content: '```quint\nmodule csv {}\n```' });
  f.call.mockRejectedValueOnce(new Error('interpretation failed'));
  const result = await f.executor.execute(f.input);
  expect(result.message).toContain('interpretation failed');
  expect(result.message).toContain('"verdict": "passed"');
  expect(cleanupFormalSpecVerificationArtifacts).toHaveBeenCalledExactlyOnceWith(verification);
});
it('returns checker startup diagnostics without asking the manager to interpret an unstarted verification', async () => {
  const f = fixture();
  vi.mocked(runFormalSpecVerification).mockResolvedValue({ ...verification, verdict: 'error', verificationStarted: false, artifacts: undefined, message: 'No specification blocks' });
  f.call.mockResolvedValueOnce({ ...success, content: 'No formal model', sessionId: 'generated' });
  expect(await f.executor.execute(f.input)).toMatchObject({ message: 'No formal model\n\nNo specification blocks', sessionId: 'generated' });
  expect(f.call).toHaveBeenCalledTimes(1);
});
it('reports retained artifacts for a counterexample', async () => {
  const f = fixture();
  vi.mocked(runFormalSpecVerification).mockResolvedValue({ ...verification, verdict: 'failed', artifactRetention: { status: 'passed' } });
  f.call.mockResolvedValueOnce({ ...success, content: '```quint\nmodule csv {}\n```' });
  f.call.mockResolvedValueOnce({ ...success, content: '', structuredOutput: { message: '反例が見つかりました。', summary: null } });
  expect((await f.executor.execute(f.input)).message).toContain('検証の仕様とログを保持しました: /repo/.takt/runs/verify-test');
});
it('does not start checkers after cancellation during generation', async () => {
  const f = fixture(); const controller = new AbortController();
  f.call.mockImplementationOnce(async () => { controller.abort(); return { ...success, content: '```quint\nmodule csv {}\n```' }; });
  await expect(f.executor.execute({ ...f.input, abortSignal: controller.signal })).rejects.toThrow();
  expect(runFormalSpecVerification).not.toHaveBeenCalled();
});


it('adds the progress notes guidance to the manager, generator and interpreter prompts without replacing them', async () => {
  const f = fixture();
  f.call.mockResolvedValueOnce({ ...success, content: '```quint\nmodule csv {}\n```' });
  f.call.mockResolvedValueOnce({ ...success, content: '', structuredOutput: { message: '検証結果', summary: null } });

  await f.executor.execute(f.input);

  const guidance = loadTemplate('progress_notes', 'ja');
  const [manager, generator, interpreter] = f.setup.mock.calls.map(([agentSetup]) => agentSetup.systemPrompt!);
  expect(f.setup).toHaveBeenCalledTimes(3);
  expect(manager).toBe(`${guidance}\n\nmanager system prompt`);
  expect(generator!.startsWith(`${guidance}\n\n`)).toBe(true);
  expect(generator!.split(guidance)).toHaveLength(2);
  expect(interpreter!.startsWith(`${guidance}\n\nmanager system prompt\n\n`)).toBe(true);
});

it('changes the manager generation instructions when only comments are toggled', async () => {
  async function generationPrompt(comments: boolean) {
    const f = fixture();
    f.input.verify.comments = comments;
    f.call.mockResolvedValueOnce({ ...success, content: '```quint\nmodule csv {}\n```' });
    f.call.mockResolvedValueOnce({ ...success, content: '', structuredOutput: { message: '検証結果', summary: null } });
    await f.executor.execute(f.input);
    const prompt = f.setup.mock.calls[1]![0].systemPrompt!;
    expect(prompt).toContain(loadTemplate('manager/instructions/formal_spec', 'ja', {
      formalSpecComments: comments, formalSpecVerifierConstraints: '', verificationRepository: JSON.stringify('/repo'),
    }));
    return prompt;
  }

  const withComments = await generationPrompt(true);
  const withoutComments = await generationPrompt(false);
  expect(withComments).not.toBe(withoutComments);
});

it('keeps provider calls in the conversation directory while verifying another repository', async () => {
  const f = fixture();
  vi.mocked(runFormalSpecVerification).mockResolvedValue({ ...verification, artifacts: {
    runDirectory: '/other/.takt/runs/verify-test', specifications: { quint: '/other/spec.qnt' }, logs: {},
  } });
  f.call.mockResolvedValueOnce({ ...success, content: '```quint\nmodule csv {}\n```', sessionId: 'generated' });
  f.call.mockResolvedValueOnce({ ...success, content: '', structuredOutput: { message: '検証結果', summary: null } });
  await f.executor.execute({ ...f.input, verify: { ...f.input.verify, repositoryDirectory: '/other' } });
  expect(f.setup.mock.calls[1]![0].systemPrompt).toContain('"/other"');
  for (const [, options] of f.call.mock.calls) expect(options).toMatchObject({ cwd: '/repo', callerManagedSession: true });
  expect(f.call.mock.calls[1]![1].readonlyFileReadPaths).toEqual(['/other/spec.qnt']);
  expect(runFormalSpecVerification).toHaveBeenCalledWith(expect.any(String), '/other', expect.objectContaining({ modelCheckTimeoutSeconds: 42 }));
});

it.each([
  { verdict: 'failed', failure: 'call' }, { verdict: 'error', failure: 'call' },
  { verdict: 'failed', failure: 'response' }, { verdict: 'error', failure: 'response' },
  { verdict: 'failed', failure: 'parse' }, { verdict: 'error', failure: 'parse' },
] as const)('returns the $verdict checker result and retained artifacts when interpretation fails during $failure', async ({ verdict, failure }) => {
  const f = fixture();
  const result: FormalSpecVerificationResult = { ...verification, verdict,
    quint: { status: verdict, message: verdict === 'failed' ? 'invCSV violated' : 'Quint execution failed' }, artifactRetention: { status: 'passed' } };
  vi.mocked(runFormalSpecVerification).mockResolvedValue(result);
  f.call.mockResolvedValueOnce({ ...success, content: '```quint\nmodule csv {}\n```', sessionId: 'generated' });
  if (failure === 'call') f.call.mockRejectedValueOnce(new Error('interpretation failed'));
  else if (failure === 'response') f.call.mockResolvedValueOnce({ ...success, status: 'error', content: '', error: 'interpretation failed' });
  else f.call.mockResolvedValueOnce({ ...success, content: '', structuredOutput: { message: '', summary: null }, sessionId: 'interpreted' });
  const output = await f.executor.execute(f.input);
  expect(output.summary).toBeNull(); expect(output.assignment).toEqual(f.input.assignment);
  expect(output.sessionId).toBe(failure === 'parse' ? 'interpreted' : 'generated');
  const serialized = output.message.match(/```json\n([\s\S]*?)\n```/);
  expect(serialized).not.toBeNull();
  expect(JSON.parse(serialized![1]!)).toEqual(result);
  expect(output.message).toContain('/repo/.takt/runs/verify-test');
  expect(output.message).toContain('検証の仕様とログを保持しました');
  expect(runFormalSpecVerification).toHaveBeenCalledTimes(1);
  expect(cleanupFormalSpecVerificationArtifacts).toHaveBeenCalledExactlyOnceWith(result);
});

it.each(['passed', 'failed', 'error'] as const)('returns the completed %s checker result when interpretation is cancelled', async (verdict) => {
  const f = fixture(); const controller = new AbortController();
  const result: FormalSpecVerificationResult = { ...verification, verdict, quint: { status: verdict }, artifactRetention: { status: 'passed' } };
  vi.mocked(runFormalSpecVerification).mockResolvedValue(result);
  f.call.mockResolvedValueOnce({ ...success, content: '```quint\nmodule csv {}\n```' });
  f.call.mockImplementationOnce(async () => {
    controller.abort(); throw new Error('cancelled');
  });
  const output = await f.executor.execute({ ...f.input, abortSignal: controller.signal });
  expect(JSON.parse(output.message.match(/```json\n([\s\S]*?)\n```/)![1]!)).toEqual(result);
  if (verdict !== 'passed') expect(output.message).toContain(result.artifacts!.runDirectory);
  expect(cleanupFormalSpecVerificationArtifacts).toHaveBeenCalledExactlyOnceWith(result);
});

it('recovers a rejected generation session before verifying and interpreting in the fresh session', async () => {
  const f = fixture();
  f.call.mockResolvedValueOnce({ ...success, status: 'error', content: '', error: 'cannot resume', failureCategory: 'session_continuation_unsupported' });
  f.call.mockImplementationOnce(async (prompt, options) => {
    expect(f.input.recovery.invalidateSession).toHaveBeenCalledOnce();
    expect(prompt).toContain(f.input.recovery.context);
    expect(options).toMatchObject({ cwd: '/repo', sessionId: undefined, callerManagedSession: true });
    return { ...success, content: '```quint\nmodule csv {}\n```', sessionId: 'fresh' };
  });
  f.call.mockResolvedValueOnce({ ...success, content: '', structuredOutput: { message: '検証結果', summary: null }, sessionId: 'interpreted' });
  expect(await f.executor.execute(f.input)).toMatchObject({ sessionId: 'interpreted' });
  expect(f.call.mock.calls[0]![1].sessionId).toBe('same-conversation');
  expect(f.call.mock.calls[2]![1].sessionId).toBe('fresh');
  expect(runFormalSpecVerification).toHaveBeenCalledOnce();
  expect(f.call).toHaveBeenCalledTimes(3);
});

it('does not reuse a rejected generation session when the fresh response has no session ID', async () => {
  const f = fixture();
  f.call.mockResolvedValueOnce({ ...success, status: 'error', content: '', failureCategory: 'session_continuation_unsupported' });
  f.call.mockResolvedValueOnce({ ...success, content: '```quint\nmodule csv {}\n```' });
  f.call.mockResolvedValueOnce({ ...success, content: '', structuredOutput: { message: '検証結果', summary: null } });
  expect((await f.executor.execute(f.input)).sessionId).toBeUndefined();
  expect(f.call.mock.calls[2]![1].sessionId).toBeUndefined();
});

it.each(['generic', 'second-rejection', 'tool-use', 'cancelled'] as const)('does not replay specification generation after %s', async (failure) => {
  const f = fixture();
  const controller = new AbortController();
  f.call.mockImplementationOnce(async (_prompt, options) => {
    if (failure === 'cancelled') controller.abort();
    if (failure === 'tool-use') options.onStream?.({ type: 'tool_use', data: { id: 'read', tool: 'Read', input: {} } });
    return { ...success, status: 'error', content: '',
      ...(failure === 'generic' ? {} : { failureCategory: 'session_continuation_unsupported' as const }) };
  });
  f.call.mockResolvedValueOnce({ ...success, status: 'error', content: '', failureCategory: 'session_continuation_unsupported' });
  await expect(f.executor.execute({ ...f.input, abortSignal: controller.signal })).rejects.toThrow();
  expect(f.call).toHaveBeenCalledTimes(failure === 'second-rejection' ? 2 : 1);
  expect(runFormalSpecVerification).not.toHaveBeenCalled();
});
