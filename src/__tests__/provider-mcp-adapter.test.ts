import { describe, expect, it, vi } from 'vitest';
import { interpolateMcpEnv } from '../infra/config/runtime-provider/mcp-schema.js';
import { getMcpRelayPlans, planMcpRelay, resolveMcpRelays } from '../infra/opencode/mcp-relay.js';
import { getCodexHeaderEnvRef } from '../infra/providers/mcp/header-env.js';
// New modules under test (implemented in the following `implement` step).
import {
  createMcpAdapter,
  type ResolvedMcpServers,
  type ProviderMcpContext,
} from '../infra/providers/mcp/index.js';

/**
 * Contracts covered (see plan.md 完了契約):
 * - `MCP-ADAPTER-SPLIT` (要件22,23,24,27)
 *   - `McpAssignmentPolicy` と `ProviderMcpAdapter` を分離する
 *   - workflow engine は provider 固有の MCP 設定形式を認識しない
 *   - provider adapter は target の解決規則を認識しない
 *   - adapter が一時ファイル/引数/SDK option/cleanup を所有する
 *
 * 反例:
 *   - engine 側で provider 名で分岐して MCP 設定を構築する
 *   - adapter が target selector を読む
 *
 * 証拠:
 *   - engine 側コード（OptionsBuilder, engine-provider-options）に provider 固定 MCP 形式名が出現しない
 *   - adapter 単体テストが target context なしで動く
 */

function resolvedServers(): ResolvedMcpServers {
  return {
    enabled: true,
    servers: {
      common: { type: 'stdio', command: 'common-srv' },
      github: { type: 'http', url: 'https://example.com/mcp' },
    },
    serverNames: ['common', 'github'],
    identity: 'common:stdio,github:http',
  };
}

describe('ProviderMcpAdapter interface boundary (MCP-ADAPTER-SPLIT)', () => {
  it.each([
    ['https://remote.example/mcp', true],
    ['http://localhost/mcp', true],
    ['http://127.0.0.9/mcp', true],
    ['http://[::1]/mcp', true],
    ['http://remote.example/mcp', false],
  ] as const)('allows file-backed relay destination %s only when it is loopback or HTTPS', (url, allowed) => {
    const plan = planMcpRelay('remote', url, { Authorization: [{ env: 'MCP_TOKEN' }] }, []);
    const resolve = () => resolveMcpRelays([plan], { MCP_TOKEN: 'synthetic-file-token' });

    if (allowed) expect(resolve).not.toThrow();
    else expect(resolve).toThrow(/requires HTTPS for non-loopback file-backed headers/);
  });

  it.each<{ headers: Record<string, string>; reason: RegExp }>([
    { headers: { Authorization: 'Bearer ${TOKEN}', Host: 'fixture.local' }, reason: /reserved/ },
    { headers: { Authorization: 'Bearer ${TOKEN}', authorization: 'Bearer other' }, reason: /duplicate/ },
  ])('rejects unsafe file-backed OpenCode headers when resolving a selected relay', async ({ headers, reason }) => {
    const server = interpolateMcpEnv({
      type: 'http', url: 'https://example.test/mcp', headers,
    }, {}, { serverName: 'fixture', resolve: () => 'synthetic-file-value' });
    const servers: ResolvedMcpServers = {
      enabled: true, servers: { fixture: server }, serverNames: ['fixture'], identity: 'fixture',
    };
    const adapter = createMcpAdapter('opencode');
    adapter.validate(servers);
    const prepared = await adapter.prepare(servers, { cwd: '/tmp/test' });
    expect(() => resolveMcpRelays(getMcpRelayPlans(prepared), {})).toThrow(reason);
  });

  it('keeps a shared runtime definition available to a supported step after another provider excludes it', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const server = interpolateMcpEnv({ type: 'http', url: 'http://localhost/mcp', headers: {
      Authorization: 'Bearer ${env:ACCESS}',
    } }, { ACCESS: 'synthetic-secret' });
    const servers: ResolvedMcpServers = { enabled: true, servers: { remote: server }, serverNames: ['remote'], identity: 'remote' };
    const excluded = await createMcpAdapter('claude-sdk').prepare(servers, { cwd: '/tmp/test' });
    const supported = await createMcpAdapter('codex').prepare(servers, { cwd: '/tmp/test' });
    try {
      expect(excluded.sdkOptions?.mcpServers).toEqual({});
      expect(supported.config?.mcp_servers?.remote).toEqual({ url: 'http://localhost/mcp', bearer_token_env_var: 'ACCESS' });
      expect(servers.serverNames).toEqual(['remote']);
    } finally {
      await excluded.dispose(); await supported.dispose(); output.mockRestore(); warning.mockRestore();
    }
  });

  it.each([
    ['fixed', 'header-value'],
    ['legacy ${VAR}', '${MCP_HEADER_VALUE}'],
  ])('keeps Codex HTTP servers with case-variant duplicate headers for %s values', async (_description, headerValue) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const server = interpolateMcpEnv({ type: 'http', url: 'http://localhost/mcp', headers: {
      'X-Api-Key': headerValue,
      'x-api-key': headerValue,
    } }, { MCP_HEADER_VALUE: 'header-value' });
    const servers: ResolvedMcpServers = { enabled: true, servers: { remote: server }, serverNames: ['remote'], identity: 'remote' };
    const prepared = await createMcpAdapter('codex').prepare(servers, { cwd: '/tmp/test' });
    try {
      expect(prepared.excludedServerNames).toBeUndefined();
      expect(prepared.config?.mcp_servers?.remote).toEqual({
        url: 'http://localhost/mcp',
        http_headers: { 'X-Api-Key': 'header-value', 'x-api-key': 'header-value' },
      });
      expect(warning).not.toHaveBeenCalled();
    } finally {
      await prepared.dispose();
      warning.mockRestore();
    }
  });

  it('recognizes only complete variable and bearer values representable by native Codex settings', () => {
    expect(getCodexHeaderEnvRef(['', { env: 'ACCESS' }, ''])).toEqual({ name: 'ACCESS', bearer: false });
    expect(getCodexHeaderEnvRef(['Bearer ', { env: 'ACCESS' }, ''])).toEqual({ name: 'ACCESS', bearer: true });
    expect(getCodexHeaderEnvRef(['Token ', { env: 'ACCESS' }, ''])).toBeUndefined();
    expect(getCodexHeaderEnvRef(['', { env: 'ACCESS' }, '-suffix'])).toBeUndefined();
    expect(getCodexHeaderEnvRef(['', { env: 'ACCESS' }, { env: 'OTHER' }, ''])).toBeUndefined();
  });

  it.each(['claude-sdk', 'claude'] as const)('Given an adapter created for %s, When called with resolved servers and a minimal context, Then it does not require target selector context', async (provider) => {
    // Adapter unit test must work without target context — adapter does not know target selectors.
    const adapter = createMcpAdapter(provider);
    const servers = resolvedServers();
    expect(() => adapter.validate(servers)).not.toThrow();
    const prepared = await adapter.prepare(servers, {
      cwd: '/tmp/test',
      abortSignal: new AbortController().signal,
    });
    expect(prepared.sdkOptions?.strictMcpConfig).toBe(true);
    expect(prepared.sdkOptions?.mcpServers).toBeDefined();
    await prepared.dispose();
  });

  it('Given an adapter, When validated with an empty server set, Then it treats it as MCP-disabled and does not throw', () => {
    const adapter = createMcpAdapter('claude');
    const empty: ResolvedMcpServers = { enabled: false, servers: {}, serverNames: [], identity: '' };
    expect(() => adapter.validate(empty)).not.toThrow();
  });

  it('Given an adapter, When prepared with a minimal context, Then it returns a PreparedProviderMcp with a dispose function', async () => {
    const adapter = createMcpAdapter('claude');
    const context: ProviderMcpContext = {
      cwd: '/tmp/test',
      abortSignal: new AbortController().signal,
    };
    const prepared = await adapter.prepare(resolvedServers(), context);
    expect(typeof prepared.dispose).toBe('function');
    await prepared.dispose();
  });

  it('Given adapters for different providers, When validated with the same servers, Then each adapter validates independently (no shared target state)', () => {
    const servers = resolvedServers();
    const claude = createMcpAdapter('claude');
    const codex = createMcpAdapter('codex');
    // Both must validate the same resolved server set independently.
    expect(() => claude.validate(servers)).not.toThrow();
    const sseServers: ResolvedMcpServers = {
      enabled: true,
      servers: { events: { type: 'sse', url: 'http://events/sse' } },
      serverNames: ['events'],
      identity: 'events:sse',
    };
    expect(() => codex.validate(sseServers)).toThrow(/codex.*sse/i);
  });
});
