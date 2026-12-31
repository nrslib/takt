import { getMcpFileHeaderCredentials, mcpExecutionCredentials } from '../../config/runtime-provider/mcp-credentials.js';
/**
 * OpenCode SDK MCP adapter (issue #1137).
 *
 * Converts resolved servers into the OpenCode SDK `server` config (local for
 * stdio, remote for http). Different server sets yield different `identity`
 * values so the shared server pool does not mix them (order.md:191-195).
 */

import { createHmac, randomBytes } from 'node:crypto';
import { getMcpHeaderEnvRefs } from '../../config/runtime-provider/mcp-header-env.js';
import { planMcpRelay, setMcpRelayPlans, type McpRelayPlan } from '../../opencode/mcp-relay.js';
import { filterMcpHeaderEnvServers } from './header-env.js';
import type {
  ProviderMcpAdapter,
  ProviderMcpContext,
  PreparedProviderMcp,
  ResolvedMcpServers,
  McpServerConfig,
  ProviderMcpValidationContext,
} from './types.js';
import { isStdioServer } from './types.js';
import { validateTransports, noopDispose, classifyMcpFailure } from './adapter.js';

const poolIdentityKey = randomBytes(32);

export function createOpenCodeMcpAdapter(): ProviderMcpAdapter {
  return {
    validate(servers, context) {
      planFileHeaderRelays(servers, context);
    },
    async prepare(
      servers: ResolvedMcpServers,
      context: ProviderMcpContext,
    ): Promise<PreparedProviderMcp> {
      servers = filterMcpHeaderEnvServers('opencode', servers, true);
      if (!servers.enabled || Object.keys(servers.servers).length === 0) {
        return { dispose: noopDispose };
      }
      const relays = planFileHeaderRelays(servers, context);
      const relayedNames = new Set(relays.map(({ name }) => name));
      const directServers = Object.fromEntries(Object.entries(servers.servers).filter(([name]) => !relayedNames.has(name)));
      const serverConfig = Object.fromEntries(Object.entries(directServers)
        .map(([name, server]) => [name, toOpenCodeServer(server)] as const));
      const { nativeEnv } = mcpExecutionCredentials(directServers);
      const prepared: PreparedProviderMcp = {
        dispose: noopDispose,
        serverConfig,
        ...(Object.keys(nativeEnv).length === 0 ? {} : { env: nativeEnv }),
        identity: fingerprintOpenCodeConnection(servers.identity, serverConfig, nativeEnv, relays),
      };
      setMcpRelayPlans(prepared, relays);
      return prepared;
    },
    classifyFailure(error) {
      return classifyMcpFailure(error);
    },
  };
}

function fingerprintOpenCodeConnection(identity: string,
  servers: Record<string, ReturnType<typeof toOpenCodeServer>>,
  nativeEnv: Record<string, string>,
  relays: readonly McpRelayPlan[],
): string {
  const sortedEntries = (fields: Record<string, string> = {}) =>
    Object.keys(fields).sort().map((name) => [name, fields[name]]);
  const connections = Object.keys(servers).sort().map((name) => {
    const server = servers[name]!;
    return server.type === 'local'
      ? [name, server.type, server.command, sortedEntries(server.environment)]
      : [name, server.type, server.url, sortedEntries(server.headers)];
  });
  const relayCredentials = relays.map(({ name, destination, credentialValues }) => [name, destination.href, credentialValues]);
  return createHmac('sha256', poolIdentityKey)
    .update(JSON.stringify([identity, connections, sortedEntries(nativeEnv), relayCredentials])).digest('hex');
}

function planFileHeaderRelays(servers: ResolvedMcpServers, context: ProviderMcpValidationContext | undefined): McpRelayPlan[] {
  validateTransports('opencode', servers, context);
  const plans: McpRelayPlan[] = [];
  for (const [name, server] of Object.entries(servers.servers)) {
    if (!servers.enabled || isStdioServer(server)) continue;
    const credentials = getMcpFileHeaderCredentials(server);
    if (credentials === undefined) continue;
    const refs = getMcpHeaderEnvRefs(server);
    const headers = Object.fromEntries(Object.entries(server.headers ?? {}).map(([header, value]) => [
      header,
      Object.hasOwn(refs, header)
        ? refs[header]!.map((part) => typeof part !== 'string' && Object.hasOwn(credentials.nativeEnv, part.env)
          ? credentials.nativeEnv[part.env]!
          : part)
        : [value],
    ] as const));
    plans.push(planMcpRelay(name, server.url, headers, credentials.values));
  }
  return plans;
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
