vi.mock('../infra/managed-providers/preflight.js', () => ({ checkManagedProviders: vi.fn(async () => undefined) }));
import { describe, expect, it, vi } from 'vitest';
import type { AgentResponse } from '../core/models/types.js';
import type { ProviderAgent } from '../infra/providers/types.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';
import { DeepSeekHarnessProvider } from '../infra/providers/deepseek-harness.js';
import { callAIWithRetry } from '../features/interactive/aiCaller.js';
import { createAssistantConversationPlan, createPersonaConversationPlan } from '../features/interactive/conversationPlan.js';
import { makeProvider, makeSessionContext } from './test-helpers.js';
import { interpolateMcpEnv } from '../infra/config/runtime-provider/mcp-schema.js';
import * as mcpAdapters from '../infra/providers/mcp/index.js';
import { DebugLogger } from '../shared/utils/debug.js';

const deepSeekClientCall = vi.hoisted(() => vi.fn());

vi.mock('../infra/deepseek-harness/index.js', () => ({
  callDeepSeekHarness: deepSeekClientCall,
}));

const SESSION_CONTINUATION_DIAGNOSTIC = 'DeepSeek Harness cannot continue this session after runtime replacement or teardown; start a new TAKT session or run.';

describe('interactive session continuation refusal', () => {
  it.each([false, true])('redacts MCP diagnostics from a direct assistant call (retry=%s)', async (retry) => {
    const secret = 'fixture-assistant-mcp-credential';
    const server = interpolateMcpEnv({
      type: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: '${MCP_TOKEN}' },
    }, {}, { serverName: 'context', resolve: () => secret });
    const adapter = vi.spyOn(mcpAdapters, 'createMcpAdapter').mockReturnValue({
      validate: vi.fn(), prepare: async () => ({ dispose: async () => {} }),
      classifyFailure: () => ({ category: 'provider_error' }),
    });
    const log = vi.spyOn(DebugLogger.prototype, 'writeLog').mockImplementation(() => {});
    const onStream = vi.fn();
    const providerCall = vi.fn<ProviderAgent['call']>().mockImplementation(async (_prompt, options) => {
      options.onStream?.({ type: 'error', data: { message: `MCP diagnostic ${secret}` } });
      if (!retry || options.sessionId === undefined) throw new Error(`MCP failed ${secret}`);
      return { persona: 'assistant', status: 'error', content: '', error: `Stale session ${secret}`, timestamp: new Date() };
    });
    try {
      const result = await callAIWithRetry('Ask', 'system', undefined, '/workspace', makeSessionContext({
        provider: makeProvider({ setup: () => ({ call: providerCall }) }), providerType: 'claude-sdk',
        sessionId: retry ? 'stale-session' : undefined, mcpServers: { context: server },
      }), { outputMode: 'silent', persistSession: false, onStream });
      expect(providerCall).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(onStream).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(result.error).toContain('MCP failed [REDACTED]');
      expect(JSON.stringify([onStream.mock.calls, log.mock.calls, result]).includes(secret)).toBe(false);
    } finally {
      log.mockRestore();
      adapter.mockRestore();
    }
  });

  it('does not retry without the persisted session after a DeepSeek continuation refusal', async () => {
    const refusal: AgentResponse = {
      persona: 'interactive',
      status: 'error',
      content: SESSION_CONTINUATION_DIAGNOSTIC,
      error: SESSION_CONTINUATION_DIAGNOSTIC,
      timestamp: new Date('2026-10-02T00:00:00.000Z'),
    };
    refusal.failureCategory = AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED;
    const providerCall = vi.fn<ProviderAgent['call']>().mockResolvedValue(refusal);
    const provider = makeProvider({ setup: () => ({ call: providerCall }) });

    const result = await callAIWithRetry(
      'continue the saved conversation',
      'system prompt',
      [],
      '/workspace',
      makeSessionContext({
        provider,
        providerType: 'deepseek-harness',
        sessionId: 'persisted-session',
      }),
      { outputMode: 'silent', persistSession: false },
    );

    expect(providerCall).toHaveBeenCalledOnce();
    expect(providerCall.mock.calls[0]?.[1].sessionId).toBe('persisted-session');
    expect(result).toMatchObject({
      sessionId: undefined,
      result: {
        success: false,
        content: expect.stringContaining('next turn will start a new SDK session without the previous history'),
      },
    });
  });

  it('does not auto-retry a failed session call after a tool already ran', async () => {
    // The first attempt executed a tool, so resending the same prompt to a
    // fresh session could repeat the write/command side effects. A failed
    // call with no tool activity may still retry without the session.
    const providerCall = vi.fn<ProviderAgent['call']>().mockImplementation(async (_prompt, callOptions) => {
      callOptions.onStream?.({ type: 'tool_use', data: { id: 'tool-1', tool: 'Write', input: {} } });
      return {
        persona: 'interactive',
        status: 'error',
        content: '',
        error: 'session exploded after the write',
        sessionId: 'stale-session',
        timestamp: new Date(),
      };
    });
    const provider = makeProvider({ setup: () => ({ call: providerCall }) });

    const result = await callAIWithRetry(
      'apply the edit',
      'system prompt',
      [],
      '/workspace',
      makeSessionContext({ provider, providerType: 'kiro', sessionId: 'stale-session' }),
      { outputMode: 'silent', persistSession: false },
    );

    expect(providerCall).toHaveBeenCalledOnce();
    expect(result.result?.success).toBe(false);
  });

  it('does not resend a Kiro prompt after tool activity when the turn ends in a context compaction error', async () => {
    const compactionError = 'kiro-cli compacted the context without returning a response';
    const providerCall = vi.fn<ProviderAgent['call']>().mockImplementation(async (_prompt, callOptions) => {
      callOptions.onStream?.({
        type: 'tool_use',
        data: { id: 'tool-1', tool: 'Write File', input: { path: 'a.ts' }, kind: 'edit' },
      });
      callOptions.onStream?.({
        type: 'tool_result',
        data: { id: 'tool-1', content: 'written', isError: false },
      });
      return {
        persona: 'interactive',
        status: 'error',
        content: '',
        error: compactionError,
        sessionId: 'sess_stale-session',
        timestamp: new Date(),
      };
    });
    const provider = makeProvider({ setup: () => ({ call: providerCall }) });

    const result = await callAIWithRetry(
      'apply the edit',
      'system prompt',
      [],
      '/workspace',
      makeSessionContext({ provider, providerType: 'kiro', sessionId: 'sess_stale-session' }),
      { outputMode: 'silent', persistSession: false },
    );

    expect(providerCall).toHaveBeenCalledOnce();
    expect(providerCall.mock.calls[0]?.[1].sessionId).toBe('sess_stale-session');
    expect(providerCall.mock.calls[0]?.[1].effort).toBeUndefined();
    expect(result.result).toMatchObject({
      success: false,
      content: compactionError,
      sessionId: 'sess_stale-session',
    });
  });

  it('still retries a failed session call that produced no tool activity', async () => {
    const providerCall = vi.fn<ProviderAgent['call']>()
      .mockResolvedValueOnce({
        persona: 'interactive',
        status: 'error',
        content: '',
        error: 'session exploded before doing anything',
        sessionId: 'stale-session',
        timestamp: new Date(),
      })
      .mockResolvedValueOnce({
        persona: 'interactive',
        status: 'done',
        content: 'fresh answer',
        sessionId: 'fresh-session',
        timestamp: new Date(),
      });
    const provider = makeProvider({ setup: () => ({ call: providerCall }) });

    const result = await callAIWithRetry(
      'say hi',
      'system prompt',
      [],
      '/workspace',
      makeSessionContext({ provider, providerType: 'kiro', sessionId: 'stale-session' }),
      { outputMode: 'silent', persistSession: false },
    );

    expect(providerCall).toHaveBeenCalledTimes(2);
    expect(providerCall.mock.calls[1]?.[1].sessionId).toBeUndefined();
    expect(result.result).toMatchObject({ success: true, content: 'fresh answer' });
  });

  it('keeps the Kiro session ID when verification fails before the turn starts', async () => {
    const sessionId = 'sess_existing';
    const message = 'Kiro session lookup failed. Retry the turn.';
    const providerCall = vi.fn<ProviderAgent['call']>().mockResolvedValue({
      persona: 'interactive',
      status: 'error',
      content: message,
      error: message,
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED,
      sessionId,
      timestamp: new Date(),
    });
    const provider = makeProvider({ setup: () => ({ call: providerCall }) });
    const onSessionResumeFailure = vi.fn();

    const result = await callAIWithRetry(
      'continue the conversation', 'system prompt', [], '/workspace',
      makeSessionContext({ provider, providerType: 'kiro', sessionId }),
      { outputMode: 'silent', persistSession: false, onSessionResumeFailure },
    );

    expect(providerCall).toHaveBeenCalledExactlyOnceWith('continue the conversation', expect.objectContaining({ sessionId }));
    expect(onSessionResumeFailure).not.toHaveBeenCalled();
    expect(result).toMatchObject({ sessionId, result: { success: false, content: message, sessionId } });
  });

  it('reports an empty successful provider answer without retrying the original prompt fresh', async () => {
    const providerCall = vi.fn<ProviderAgent['call']>().mockImplementation(async (_prompt, callOptions) => {
      callOptions.onStream?.({ type: 'tool_use', data: { id: 'tool-1', tool: 'Bash', input: {} } });
      return {
        persona: 'interactive',
        status: 'done',
        content: '',
        sessionId: 'session-after-tool',
        timestamp: new Date(),
      };
    });
    const provider = makeProvider({ setup: () => ({ call: providerCall }) });

    const result = await callAIWithRetry(
      'continue the saved conversation',
      'system prompt',
      [],
      '/workspace',
      makeSessionContext({ provider, providerType: 'devin', sessionId: 'session-after-tool' }),
      { outputMode: 'silent', persistSession: false },
    );

    expect(providerCall).toHaveBeenCalledOnce();
    expect(result.result).toMatchObject({
      success: false,
      content: 'The AI returned an empty response',
      sessionId: 'session-after-tool',
    });
  });

  it.each([{ tools: ['Read'] }, { tools: [] }])('passes an explicit interactive allowedTools list $tools to the DeepSeek guard before client startup', async ({ tools }) => {
    vi.clearAllMocks();
    const context = makeSessionContext({
      provider: new DeepSeekHarnessProvider(),
      providerType: 'deepseek-harness',
    });

    const result = await callAIWithRetry(
      'use the interactive tool constraint',
      'system prompt',
      tools,
      '/workspace',
      context,
      { outputMode: 'silent' },
    );

    expect(deepSeekClientCall).not.toHaveBeenCalled();
    expect(result.result).toMatchObject({
      success: false,
      content: expect.stringContaining('cannot honor allowedTools'),
    });
  });

  it('uses native tools through the default assistant plan and public interactive caller', async () => {
    vi.clearAllMocks();
    deepSeekClientCall.mockResolvedValue({
      persona: 'interactive',
      status: 'done',
      content: 'mock DeepSeek response',
      timestamp: new Date('2026-10-02T00:00:00.000Z'),
    });
    const context = makeSessionContext({
      provider: new DeepSeekHarnessProvider(),
      providerType: 'deepseek-harness',
    });
    const plan = createAssistantConversationPlan('/workspace', {
      assistantMode: 'assistant', formalSpec: false, formalSpecComments: false,
      modelCheckTimeoutSeconds: 30, resolvedSessionContext: context,
    });

    const result = await callAIWithRetry(
      'continue without an allowlist',
      plan.strategy.systemPrompt,
      plan.strategy.allowedTools,
      '/workspace',
      plan.ctx,
      { outputMode: 'silent' },
    );

    expect(deepSeekClientCall).toHaveBeenCalledOnce();
    expect(result.result).toMatchObject({ success: true, content: 'mock DeepSeek response' });
  });

  it('passes an explicit per-call DeepSeek permission constraint to the client', async () => {
    vi.clearAllMocks();
    deepSeekClientCall.mockResolvedValue({
      persona: 'interactive', status: 'done', content: 'mock DeepSeek response', timestamp: new Date(),
    });
    const result = await callAIWithRetry('read only', 'system', undefined, '/workspace', makeSessionContext({
      provider: new DeepSeekHarnessProvider(), providerType: 'deepseek-harness',
    }), { outputMode: 'silent', permissionMode: 'readonly' });
    expect(deepSeekClientCall).toHaveBeenCalledOnce();
    expect(deepSeekClientCall.mock.calls[0]?.[2].permissionMode).toBe('read-only');
    expect(result.result?.success).toBe(true);
  });

  it('preserves an explicit empty persona allowlist through plan and caller before SDK startup', async () => {
    vi.clearAllMocks();
    const plan = createPersonaConversationPlan('/workspace', {
      personaContent: 'Coder', personaDisplayName: 'Coder', allowedTools: [],
    }, { modelCheckTimeoutSeconds: 30, resolvedSessionContext: makeSessionContext({
      provider: new DeepSeekHarnessProvider(), providerType: 'deepseek-harness',
    }) });
    const result = await callAIWithRetry('Do not run tools.', plan.strategy.systemPrompt,
      plan.strategy.allowedTools, '/workspace', plan.ctx, { outputMode: 'silent' });
    expect(result.result).toMatchObject({ success: false, content: expect.stringContaining('cannot honor allowedTools') });
    expect(deepSeekClientCall).not.toHaveBeenCalled();
  });

  it('does not retry a DeepSeek allowedTools refusal and can reuse the still-live session on a normal turn', async () => {
    vi.clearAllMocks();
    const context = makeSessionContext({
      provider: new DeepSeekHarnessProvider(), providerType: 'deepseek-harness', sessionId: 'live-session',
    });
    const setup = vi.spyOn(context.provider, 'setup');
    const refusal = await callAIWithRetry('read only', 'system', ['Read'], '/workspace', context,
      { outputMode: 'silent' });
    expect(setup).toHaveBeenCalledOnce();
    expect(refusal.sessionId).toBe('live-session');
    expect(refusal.result?.success).toBe(false);
    expect(deepSeekClientCall).not.toHaveBeenCalled();
    deepSeekClientCall.mockResolvedValue({ persona: 'interactive', status: 'done', content: 'ok',
      sessionId: 'live-session', timestamp: new Date() });
    const next = await callAIWithRetry('normal turn', 'system', undefined, '/workspace',
      { ...context, sessionId: refusal.sessionId }, { outputMode: 'silent', persistSession: false });
    expect(next.result?.success).toBe(true);
    expect(deepSeekClientCall.mock.calls[0]?.[2].sessionId).toBe('live-session');
    setup.mockRestore();
  });
});
