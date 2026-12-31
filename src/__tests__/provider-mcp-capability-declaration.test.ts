import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProvider, ProviderRegistry } from '../infra/providers/index.js';
import { providerSupportsMcpServers } from '../infra/providers/provider-capabilities.js';
import { makeProvider } from './test-helpers.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Provider MCP capability declaration', () => {
  it.each(['claude-sdk', 'codex', 'opencode', 'cursor', 'mock', 'copilot'] as const)(
    '%s declares stdio and HTTP support for runtime MCP assignment',
    (name) => {
      const transports = getProvider(name).supportedMcpTransports;
      expect(transports).toContain('stdio');
      expect(transports).toContain('http');
      expect(providerSupportsMcpServers(name)).toBe(true);
    },
  );

  it('declares SSE support for Claude SDK and excludes it for Codex and Cursor', () => {
    expect(getProvider('claude-sdk').supportedMcpTransports).toContain('sse');
    expect(getProvider('codex').supportedMcpTransports).not.toContain('sse');
    expect(getProvider('cursor').supportedMcpTransports).not.toContain('sse');
  });

  it('disables runtime assignment for Kiro because its CLI has no runtime MCP config flag', () => {
    expect(getProvider('kiro').supportedMcpTransports).toEqual(new Set());
    expect(providerSupportsMcpServers('kiro')).toBe(false);
  });

  it('disables MCP when a normally supported provider declares no transports', () => {
    vi.spyOn(ProviderRegistry.getInstance(), 'get').mockReturnValue(makeProvider({ supportedMcpTransports: new Set() }));
    expect(providerSupportsMcpServers('mock')).toBe(false);
  });
});
