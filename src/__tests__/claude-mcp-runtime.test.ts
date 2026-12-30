import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createMcpAdapter, type ResolvedMcpServers, type ProviderMcpContext } from '../infra/providers/mcp/index.js';
import { interpolateMcpEnv } from '../infra/config/runtime-provider/mcp-schema.js';

function resolvedServers(): ResolvedMcpServers {
  return {
    enabled: true,
    servers: {
      'common-tools': { type: 'stdio', command: 'srv', args: ['--flag'], env: { K: 'v' } },
      github: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } },
    },
    serverNames: ['common-tools', 'github'],
    identity: 'common-tools:stdio,github:http',
  };
}

function baseContext(overrides: Partial<ProviderMcpContext> = {}): ProviderMcpContext {
  return {
    cwd: '/tmp/test',
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

describe('Claude Agent SDK adapter (MCP-CLAUDE-SDK)', () => {
  it('passes stdio and HTTP configuration to the SDK in strict mode', async () => {
    const servers = resolvedServers();
    const prepared = await createMcpAdapter('claude-sdk').prepare(servers, baseContext());
    expect(prepared.sdkOptions).toEqual({ strictMcpConfig: true, mcpServers: servers.servers });
    await prepared.dispose();
  });

  it('Given the claude-sdk adapter, When prepared with empty servers, Then mcpServers is undefined but strictMcpConfig stays true (order.md:152,160)', async () => {
    const adapter = createMcpAdapter('claude-sdk');
    const empty: ResolvedMcpServers = { enabled: false, servers: {}, serverNames: [], identity: '' };
    const prepared = await adapter.prepare(empty, baseContext());
    const { sdkOptions } = prepared;
    expect(sdkOptions?.mcpServers).toBeUndefined();
    expect(sdkOptions?.strictMcpConfig).toBe(true);
    await prepared.dispose();
  });

  it('Given the claude-sdk adapter, When prepared with an sse server, Then it is converted to SDK format', async () => {
    const adapter = createMcpAdapter('claude-sdk');
    const sseServers: ResolvedMcpServers = {
      enabled: true,
      servers: { events: { type: 'sse', url: 'http://x/sse' } },
      serverNames: ['events'],
      identity: 'events:sse',
    };
    const prepared = await adapter.prepare(sseServers, baseContext());
    expect(prepared.sdkOptions?.mcpServers).toEqual(sseServers.servers);
    await prepared.dispose();
  });
});

describe.each(['claude-headless', 'claude-terminal'] as const)('%s CLI adapter', (provider) => {
  it('uses a temporary config in strict mode and removes it on dispose', async () => {
    const prepared = await createMcpAdapter(provider).prepare(resolvedServers(), baseContext());
    const index = prepared.args?.indexOf('--mcp-config') ?? -1;
    const path = index >= 0 ? prepared.args?.[index + 1] : undefined;
    try {
      expect(prepared.args).toContain('--strict-mcp-config');
      if (!path) throw new Error('Expected a Claude MCP config path');
      expect(existsSync(path)).toBe(true);
    } finally {
      await prepared.dispose();
    }
    expect(existsSync(path)).toBe(false);
  });

  it('retains strict mode without a config file when no servers are assigned', async () => {
    const empty: ResolvedMcpServers = { enabled: false, servers: {}, serverNames: [], identity: '' };
    const prepared = await createMcpAdapter(provider).prepare(empty, baseContext());
    expect(prepared.args).toContain('--strict-mcp-config');
    expect(prepared.args).not.toContain('--mcp-config');
    await prepared.dispose();
  });
});

describe('Claude headless CLI adapter', () => {
  it('Given a resolved server carrying log-safe-source metadata, When prepared, Then the temp config contains only the public server fields', async () => {
    const adapter = createMcpAdapter('claude-headless');
    const interpolated = interpolateMcpEnv(
      { type: 'stdio', command: '${MCP_TEST_CMD}' },
      { MCP_TEST_CMD: 'srv' } as NodeJS.ProcessEnv,
    );
    const servers: ResolvedMcpServers = {
      enabled: true,
      servers: { 'common-tools': interpolated },
      serverNames: ['common-tools'],
      identity: 'common-tools:stdio',
    };
    const prepared = await adapter.prepare(servers, baseContext());
    try {
      const path = (prepared as { path?: string }).path;
      if (path === undefined) {
        throw new Error('Expected a Claude MCP config path');
      }
      const raw = readFileSync(path, 'utf-8');
      expect(raw).not.toContain('__taktMcpSafeSource');
      const payload = JSON.parse(raw) as { mcpServers: Record<string, Record<string, unknown>> };
      expect(payload.mcpServers['common-tools']).toEqual({ type: 'stdio', command: 'srv' });
    } finally {
      await prepared.dispose();
    }
  });
});
