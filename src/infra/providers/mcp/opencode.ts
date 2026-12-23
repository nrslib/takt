import { mcpExecutionCredentials } from '../../config/runtime-provider/mcp-credentials.js';
/**
 * OpenCode SDK MCP adapter (issue #1137).
 *
 * Converts resolved servers into the OpenCode SDK `server` config (local for
 * stdio, remote for http). Different server sets yield different `identity`
 * values so the shared server pool does not mix them (order.md:191-195).
 */

import { createHmac, randomBytes } from 'node:crypto';
import { filterMcpHeaderEnvServers } from './header-env.js';
import type {
  ProviderMcpAdapter,
  ProviderMcpContext,
  PreparedProviderMcp,
  ResolvedMcpServers,
  McpServerConfig,
} from './types.js';
import { isStdioServer } from './types.js';
import { getMcpHeaderEnvRefs } from '../../config/runtime-provider/mcp-header-env.js';
import { validateTransports, noopDispose, classifyMcpFailure } from './adapter.js';

const poolIdentityKey = randomBytes(32);

export function createOpenCodeMcpAdapter(): ProviderMcpAdapter {
  return {
    validate(servers, context) {
      validateTransports('opencode', servers, context);
    },
    async prepare(
      servers: ResolvedMcpServers,
      _context: ProviderMcpContext,
    ): Promise<PreparedProviderMcp> {
      servers = filterMcpHeaderEnvServers('opencode', servers, true);
      if (!servers.enabled || Object.keys(servers.servers).length === 0) {
        return { dispose: noopDispose };
      }
      const serverConfig = toOpenCodeServerConfig(servers.servers);
      const { nativeEnv } = mcpExecutionCredentials(servers.servers);
      return {
        dispose: noopDispose,
        serverConfig,
        ...(Object.keys(nativeEnv).length === 0 ? {} : { env: nativeEnv }),
        identity: fingerprintOpenCodeConnection(servers.identity, serverConfig, nativeEnv),
      };
    },
    classifyFailure(error) {
      return classifyMcpFailure(error);
    },
  };
}

function fingerprintOpenCodeConnection(identity: string,
  servers: Record<string, ReturnType<typeof toOpenCodeServer>>,
  nativeEnv: Record<string, string>,
): string {
  const sortedEntries = (fields: Record<string, string> = {}) =>
    Object.keys(fields).sort().map((name) => [name, fields[name]]);
  const connections = Object.keys(servers).sort().map((name) => {
    const server = servers[name]!;
    return server.type === 'local'
      ? [name, server.type, server.command, sortedEntries(server.environment)]
      : [name, server.type, server.url, sortedEntries(server.headers)];
  });
  return createHmac('sha256', poolIdentityKey).update(JSON.stringify([identity, connections, sortedEntries(nativeEnv)])).digest('hex');
}

function toOpenCodeServerConfig(
  servers: Record<string, ResolvedMcpServers['servers'][string]>,
): Record<string, ReturnType<typeof toOpenCodeServer>> {
  const result: Record<string, ReturnType<typeof toOpenCodeServer>> = {};
  for (const [name, server] of Object.entries(servers)) {
    result[name] = toOpenCodeServer(server);
  }
  return result;
}

function toOpenCodeServer(server: McpServerConfig) {
  if (isStdioServer(server)) {
    return {
      type: 'local' as const,
      command: [server.command, ...(server.args ?? [])],
      ...(server.env !== undefined ? { environment: server.env } : {}),
    };
  }
  const headers = { ...server.headers };
  for (const [name, parts] of Object.entries(getMcpHeaderEnvRefs(server))) {
    headers[name] = parts.map((part) => typeof part === 'string' ? part : `{env:${part.env}}`).join('');
  }
  return {
    type: 'remote' as const,
    url: server.url,
    ...(server.headers !== undefined ? { headers } : {}),
  };
}
