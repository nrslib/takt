import type { McpServerConfig } from '../../../core/models/workflow-provider-options.js';
import { addSensitiveValue, maskKnownSensitiveValues, userPasswordComponent } from '../../../shared/utils/sensitive-text.js';
import { warnLegacyCredentials } from '../credentials.js';
import { isMcpCredentialKey, mcpCredentialArguments, mcpUrlCredentials, type McpCredentialArgument } from './mcp-credential-fields.js';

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

export function hasMcpCredentialLiteral(value: string, header?: string): boolean {
  return containsLiteral(value, header !== undefined && AUTHORIZATION_HEADER.test(header));
}

export function mcpCredentialArgumentLiterals({ value, kind }: McpCredentialArgument): { value: string; key?: string }[] {
  const header = kind === 'header' ? /^([!#$%&'*+.^_`|~A-Za-z0-9-]+):/u.exec(value) : null;
  if (header === null) {
    if (!containsLiteral(value)) return [];
    if (kind === 'cookie') return [{ value, key: 'Cookie' }];
    const password = kind === 'user-password' ? userPasswordComponent(value) : undefined;
    return password !== undefined && containsLiteral(password) ? [{ value }, { value: password }] : [{ value }];
  }
  const key = header[1]!;
  const literal = value.slice(header[0].length).trimStart();
  return isMcpCredentialKey(key) && hasMcpCredentialLiteral(literal, key) ? [{ value: literal, key }] : [];
}

export function warnLegacyRuntimeCredentials(path: string, servers: Record<string, McpServerConfig>): void {
  const keys: string[] = [];
  const values = new Set<string>();
  function record(key: string, value: string): void {
    keys.push(key);
    addSensitiveValue(values, value);
  }
  for (const [name, server] of Object.entries(servers)) {
    const prefix = `mcp.servers.${name}`;
    if ('command' in server) {
      for (const [key, value] of Object.entries(server.env ?? {})) {
        if (isMcpCredentialKey(key) && containsLiteral(value)) record(`${prefix}.env.${key}`, value);
      }
      for (const [index, argument] of mcpCredentialArguments(server.args ?? [])) {
        const literals = mcpCredentialArgumentLiterals(argument);
        if (literals.length === 0) continue;
        keys.push(`${prefix}.args[${index}]`);
        for (const { value, key } of literals) addSensitiveValue(values, value, key);
      }
      continue;
    }
    for (const [key, value] of Object.entries(server.headers ?? {})) {
      if (isMcpCredentialKey(key) && hasMcpCredentialLiteral(value, key)) {
        record(`${prefix}.headers.${key}`, value);
      }
    }
    for (const { start, end, key } of mcpUrlCredentials(server.url, 'warning')) {
      const value = server.url.slice(start, end);
      if (containsLiteral(value)) record(`${prefix}.url.${key}`, value);
    }
  }
  // A YAML alias can reuse a credential as a server name or map key.
  warnLegacyCredentials(path, keys.map((key) => maskKnownSensitiveValues(key, values)));
}
