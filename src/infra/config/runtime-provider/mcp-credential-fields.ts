import { isSensitiveKeyName } from '../../../shared/utils/sensitiveText.js';

const MCP_FLAG_NAME_PATTERN = /^--?[A-Za-z0-9][A-Za-z0-9_-]*$/u;
const MCP_CREDENTIAL_FLAG_NAMES = new Set([
  'access-key',
  'access-token',
  'api-key',
  'apikey',
  'auth',
  'authorization',
  'bearer',
  'credential',
  'credentials',
  'cookie',
  'cookies',
  'header',
  'headers',
  'key',
  'password',
  'passphrase',
  'pass-phrase',
  'private-key',
  'proxy-authorization',
  'refresh-token',
  'secret',
  'session-id',
  'set-cookie',
  'token',
  'user',
  'proxy-user',
]);
const MCP_CREDENTIAL_FLAG_SUFFIXES = [
  '-apikey',
  '-auth',
  '-authorization',
  '-bearer',
  '-cookie',
  '-cookies',
  '-credential',
  '-credentials',
  '-header',
  '-headers',
  '-key',
  '-pass-phrase',
  '-passphrase',
  '-password',
  '-secret',
  '-session-id',
  '-token',
] as const;
const MCP_CREDENTIAL_KEY_NAMES = new Set([
  'auth',
  'authorization',
  'bearer',
  'credential',
  'credentials',
  'cookie',
  'cookies',
  'header',
  'headers',
  'key',
  'password',
  'passphrase',
  'pass-phrase',
  'secret',
  'session-id',
  'set-cookie',
  'token',
]);
const MCP_CREDENTIAL_KEY_SUFFIXES = [
  '-apikey',
  '-api-key',
  '-auth',
  '-auth-header',
  '-authorization',
  '-authorization-header',
  '-bearer',
  '-cookie',
  '-cookies',
  '-credential',
  '-credentials',
  '-key',
  '-pass-phrase',
  '-passphrase',
  '-password',
  '-secret',
  '-session-id',
  '-token',
] as const;

function normalizeMcpFlagName(flag: string): string {
  return flag.replace(/^-+/u, '').replaceAll('_', '-').toLowerCase();
}

export function isMcpCredentialFlag(flag: string): boolean {
  // Only the standard compact credential aliases are protected. Generic
  // short options such as -k, -p, -t, and -A are command-specific. Curl's
  // -uVALUE/-UVALUE forms are intentionally parsed as compact credentials;
  // this makes -url unavoidably ambiguous with -u + "rl".
  if (/^-[^-]/u.test(flag)) return flag === '-H' || flag === '-u' || flag === '-U';
  const normalized = normalizeMcpFlagName(flag);
  return MCP_CREDENTIAL_FLAG_NAMES.has(normalized)
    || MCP_CREDENTIAL_FLAG_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function normalizeMcpKeyName(key: string): string {
  return key.trim().replaceAll('_', '-').toLowerCase();
}

export function isMcpCredentialKey(key: string): boolean {
  const normalized = normalizeMcpKeyName(key);
  return isSensitiveKeyName(normalized)
    || MCP_CREDENTIAL_KEY_NAMES.has(normalized)
    || MCP_CREDENTIAL_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

export function parseMcpFlag(argument: string): { readonly name: string; readonly inlineValue?: string } | undefined {
  if (!argument.startsWith('-') || argument === '-' || argument === '--') return undefined;
  if (argument.startsWith('-H') && argument.length > 2 && argument[2] !== '=' && argument[2] !== ':') {
    return { name: '-H', inlineValue: argument.slice(2) };
  }
  if (argument.startsWith('-u') && argument.length > 2 && argument[2] !== '=' && argument[2] !== ':') {
    return { name: '-u', inlineValue: argument.slice(2) };
  }
  if (argument.startsWith('-U') && argument.length > 2 && argument[2] !== '=' && argument[2] !== ':') {
    return { name: '-U', inlineValue: argument.slice(2) };
  }
  const separatorIndex = argument.search(/[=:]/u);
  const name = separatorIndex === -1 ? argument : argument.slice(0, separatorIndex);
  if (!MCP_FLAG_NAME_PATTERN.test(name)) return undefined;
  return separatorIndex === -1
    ? { name }
    : { name, inlineValue: argument.slice(separatorIndex + 1) };
}

export function isMcpCredentialArgument(argument: string): boolean {
  const flag = parseMcpFlag(argument);
  return flag !== undefined && isMcpCredentialFlag(flag.name);
}

interface McpUrlCredential {
  readonly start: number;
  readonly end: number;
  readonly key: string;
}

type McpUrlCredentialPurpose = 'interpolation' | 'warning' | 'redaction';

function collectMcpUrlCredentials(
  url: string,
  start: number,
  end: number,
  scan: 'field' | 'nested' | 'first-credential',
  credentials: McpUrlCredential[],
): void {
  const pattern = scan === 'field' ? /^([^=]+)=/gu : /(?:^|[?#])([^=?#]+)=/gu;
  let offset = start;
  for (const field of url.slice(start, end).split('&')) {
    for (const match of field.matchAll(pattern)) {
      const key = new URLSearchParams(`${match[1]}=`).keys().next().value;
      if (key !== undefined && isMcpCredentialKey(key)) {
        credentials.push({
          start: offset + match.index + match[0].length,
          // A raw question mark can occur in a credential value.
          end: offset + field.length,
          key,
        });
        if (scan === 'first-credential') break;
      }
    }
    offset += field.length + 1;
  }
}

export function mcpUrlCredentials(url: string, purpose: McpUrlCredentialPurpose): McpUrlCredential[] {
  const credentials: McpUrlCredential[] = [];
  const authority = /^[^/?#]*:\/\/([^/?#]*)/.exec(url)?.[0];
  const schemeEnd = url.indexOf('://') + 3;
  const at = authority?.lastIndexOf('@') ?? -1;
  if (at >= schemeEnd) {
    credentials.push({ start: schemeEnd, end: at, key: 'userinfo' });
  }
  const authorityEnd = authority?.length ?? 0;
  const queryStart = url.indexOf('?', authorityEnd);
  const fragmentStart = url.indexOf('#', authorityEnd);
  const scan = purpose === 'interpolation' ? 'field' : purpose === 'warning' ? 'first-credential' : 'nested';
  if (queryStart !== -1 && (fragmentStart === -1 || queryStart < fragmentStart)) {
    collectMcpUrlCredentials(url, queryStart + 1, fragmentStart === -1 ? url.length : fragmentStart, scan, credentials);
  }
  if (purpose !== 'interpolation' && fragmentStart !== -1) {
    collectMcpUrlCredentials(url, fragmentStart + 1, url.length, scan, credentials);
  }
  return credentials;
}

export interface McpCredentialArgument {
  readonly value: string;
  readonly kind: 'header' | 'cookie' | 'user-password' | 'literal';
}

function credentialArgumentKind(name: string): McpCredentialArgument['kind'] {
  const normalized = normalizeMcpFlagName(name);
  if (name === '-H' || /(?:^|-)headers?$/u.test(normalized)) return 'header';
  if (/(?:^|-)cookies?$/u.test(normalized)) return 'cookie';
  if (name === '-u' || name === '-U' || normalized === 'user' || normalized === 'proxy-user') return 'user-password';
  return 'literal';
}

export function mcpCredentialArguments(args: readonly string[]): Map<number, McpCredentialArgument> {
  const credentials = new Map<number, McpCredentialArgument>();
  for (let index = 0; index < args.length; index++) {
    const flag = parseMcpFlag(args[index]!);
    if (flag === undefined || !isMcpCredentialFlag(flag.name)) continue;
    const kind = credentialArgumentKind(flag.name);
    if (flag.inlineValue !== undefined) {
      credentials.set(index, { value: flag.inlineValue, kind });
      continue;
    }
    const next = args[index + 1];
    if (next !== undefined && !isMcpCredentialArgument(next)) credentials.set(++index, { value: next, kind });
  }
  return credentials;
}
