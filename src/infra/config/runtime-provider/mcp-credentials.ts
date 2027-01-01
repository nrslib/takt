import type { McpServerConfig } from '../../../core/models/workflow-provider-options.js';
import { warnLegacyCredentials } from '../credentials.js';
import { isMcpCredentialKey, mcpCredentialArguments, mcpUrlCredentials } from './mcp-credential-fields.js';

const executionCredentials = new WeakMap<McpServerConfig, {
  nativeEnv: Record<string, string>;
  values: readonly string[];
  hasFileHeader: boolean;
}>();
const AUTHORIZATION_HEADER = /^(?:proxy-)?authorization$/iu;

export function recordMcpExecutionCredentials(
  server: McpServerConfig,
  credentials: { nativeEnv: Record<string, string>; values: readonly string[]; hasFileHeader: boolean },
): void {
  if (credentials.values.length > 0) executionCredentials.set(server, credentials);
}

export function getMcpFileHeaderCredentials(server: McpServerConfig): {
  nativeEnv: Readonly<Record<string, string>>;
  values: readonly string[];
} | undefined {
  const credentials = executionCredentials.get(server);
  return credentials?.hasFileHeader ? credentials : undefined;
}

export function mcpExecutionCredentials(servers: Record<string, McpServerConfig>): {
  nativeEnv: Record<string, string>;
  values: string[];
} {
  const nativeEnv: Record<string, string> = Object.create(null) as Record<string, string>;
  const values: string[] = [];
  for (const server of Object.values(servers)) {
    const entry = executionCredentials.get(server);
    if (entry === undefined) continue;
    values.push(...entry.values);
    for (const [name, value] of Object.entries(entry.nativeEnv)) {
      if (Object.hasOwn(nativeEnv, name) && nativeEnv[name] !== value) {
        throw new Error(`MCP servers use distinct credentials for native reference "${name}". Use a separate reference name for each server.`);
      }
      nativeEnv[name] = value;
    }
  }
  return { nativeEnv, values };
}

function containsLiteral(value: string, authorization = false): boolean {
  if (value.trim() === '') return false;
  const parts = value.split(/\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}/u);
  if (parts.length === 1) return true;
  if (authorization && /^[!#$%&'*+.^_`|~A-Za-z0-9-]+[ \t]+$/u.test(parts[0]!)) parts.shift();
  return parts.some((part) => !/^[ \t:]*$/u.test(part));
}

export function warnLegacyRuntimeCredentials(path: string, servers: Record<string, McpServerConfig>): void {
  const keys: string[] = [];
  for (const [name, server] of Object.entries(servers)) {
    const prefix = `mcp.servers.${name}`;
    if ('command' in server) {
      for (const [key, value] of Object.entries(server.env ?? {})) {
        if (isMcpCredentialKey(key) && containsLiteral(value)) keys.push(`${prefix}.env.${key}`);
      }
      for (const [index, { value, isHeader }] of mcpCredentialArguments(server.args ?? [])) {
        const header = isHeader ? /^([!#$%&'*+.^_`|~A-Za-z0-9-]+):/u.exec(value) : null;
        if (header !== null && !isMcpCredentialKey(header[1]!)) continue;
        const credential = header === null ? value : value.slice(header[0].length).trimStart();
        if (containsLiteral(credential, header !== null && AUTHORIZATION_HEADER.test(header[1]!))) {
          keys.push(`${prefix}.args[${index}]`);
        }
      }
      continue;
    }
    for (const [key, value] of Object.entries(server.headers ?? {})) {
      if (isMcpCredentialKey(key) && containsLiteral(value, AUTHORIZATION_HEADER.test(key))) {
        keys.push(`${prefix}.headers.${key}`);
      }
    }
    for (const { start, end, key } of mcpUrlCredentials(server.url, 'warning')) {
      if (containsLiteral(server.url.slice(start, end))) keys.push(`${prefix}.url.${key}`);
    }
  }
  warnLegacyCredentials(path, keys);
}
