import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { createServer, request as requestHttp, validateHeaderName, validateHeaderValue } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { request as requestHttps } from 'node:https';
import type { McpHeaderPart } from '../config/runtime-provider/mcp-header-env.js';
import type { PreparedProviderMcp } from '../providers/mcp/types.js';
import { TAKT_MCP_RELAY_HEADER, type OpenCodeMcpRelayInput } from './v2-contract.js';

const host = '127.0.0.1';
const identityKey = randomBytes(32);
const mcpProtocolHeaders = [
  'accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id', 'last-event-id',
];
const reservedHeaders = new Set([
  'host', 'origin', 'content-length', 'connection', 'keep-alive', 'proxy-connection',
  'transfer-encoding', 'te', 'trailer', 'upgrade', 'expect', 'proxy-authenticate', 'proxy-authorization',
  TAKT_MCP_RELAY_HEADER,
  ...mcpProtocolHeaders,
]);
const requestHeaders = [...mcpProtocolHeaders, 'user-agent'];
const responseHeaders = ['content-type', 'content-encoding', 'mcp-protocol-version', 'mcp-session-id', 'retry-after'];

export interface McpRelayPlan {
  name: string;
  destination: URL | null;
  headers: Readonly<Record<string, readonly McpHeaderPart[]>>;
  credentialValues: readonly string[];
}

interface McpRelayTarget {
  name: string;
  destination: URL;
  headers: Readonly<Record<string, string>>;
}

const plansByPreparation = new WeakMap<Partial<PreparedProviderMcp>, readonly McpRelayPlan[]>();

export function setMcpRelayPlans(prepared: PreparedProviderMcp, plans: readonly McpRelayPlan[]): void {
  if (plans.length > 0) plansByPreparation.set(prepared, plans);
}

export function getMcpRelayPlans(prepared: Partial<PreparedProviderMcp> | undefined): readonly McpRelayPlan[] {
  return prepared === undefined ? [] : plansByPreparation.get(prepared) ?? [];
}

export function planMcpRelay(
  name: string,
  url: string,
  headers: McpRelayPlan['headers'],
  credentialValues: readonly string[],
): McpRelayPlan {
  return { name, destination: URL.parse(url), headers, credentialValues };
}

function validateRelayHeaders(name: string, headers: McpRelayPlan['headers']): void {
  const normalized = new Set<string>();
  for (const [header, parts] of Object.entries(headers)) {
    const key = header.toLowerCase();
    if (reservedHeaders.has(key)) {
      throw new Error(`OpenCode MCP server "${name}" has a reserved header "${key}" that cannot be configured for its relay`);
    }
    if (normalized.has(key)) {
      throw new Error(`OpenCode MCP server "${name}" has reserved or duplicate headers that cannot be relayed`);
    }
    normalized.add(key);
    try {
      validateHeaderName(key);
      validateHeaderValue(key, parts.map((part) => typeof part === 'string' ? part : '').join(''));
    } catch {
      throw new Error(`OpenCode MCP server "${name}" has an invalid header that cannot be relayed`);
    }
  }
}

function isLoopbackDestination(destination: URL): boolean {
  const hostname = destination.hostname.replace(/^\[|\]$/gu, '').toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  if (isIP(hostname) === 4) return Number(hostname.split('.', 1)[0]) === 127;
  return isIP(hostname) === 6 && hostname === '::1';
}

function resolveMcpRelay({ name, destination, headers }: McpRelayPlan, env: NodeJS.ProcessEnv): McpRelayTarget {
  if (destination === null || !['http:', 'https:'].includes(destination.protocol)
    || destination.username || destination.password || destination.hash) {
    throw new Error(`OpenCode MCP server "${name}" requires an HTTP(S) URL without user information or a fragment for file-backed headers`);
  }
  if (destination.protocol === 'http:' && !isLoopbackDestination(destination)) {
    throw new Error(`OpenCode MCP server "${name}" requires HTTPS for non-loopback file-backed headers`);
  }
  validateRelayHeaders(name, headers);
  return {
    name,
    destination,
    headers: Object.fromEntries(Object.entries(headers).map(([header, parts]) => {
      const value = parts.map((part) => {
        if (typeof part === 'string') return part;
        const resolved = Object.hasOwn(env, part.env) ? env[part.env] : undefined;
        if (resolved === undefined) {
          throw new Error(`OpenCode MCP server "${name}" requires environment variable "${part.env}" for a relayed header`);
        }
        return resolved;
      }).join('');
      try {
        validateHeaderValue(header, value);
      } catch {
        throw new Error(`OpenCode MCP server "${name}" has an invalid header value that cannot be relayed`);
      }
      return [header.toLowerCase(), value];
    })),
  };
}

export function resolveMcpRelays(plans: readonly McpRelayPlan[], env: NodeJS.ProcessEnv): {
  targets: readonly McpRelayTarget[];
  identity: string;
} {
  const targets = plans.map((plan) => resolveMcpRelay(plan, env));
  const connections = targets.map(({ name, destination, headers }) => [
    name, destination.href, Object.entries(headers).sort(([a], [b]) => a.localeCompare(b)),
  ]).sort(([a], [b]) => String(a).localeCompare(String(b)));
  return { targets, identity: createHmac('sha256', identityKey).update(JSON.stringify(connections)).digest('hex') };
}

function relayRequest(request: IncomingMessage, response: ServerResponse, target: McpRelayTarget): void {
  const send = target.destination.protocol === 'https:' ? requestHttps : requestHttp;
  const headers = Object.fromEntries(requestHeaders.map((name) => [name, request.headers[name]] as const)
    .filter(([, value]) => value !== undefined));
  const contentLength = request.headers['content-length'];
  if (request.method === 'POST' && contentLength !== undefined) {
    headers['content-length'] = contentLength;
  }
  const upstream = send(target.destination, { agent: false, method: request.method, headers: { ...headers, ...target.headers } });
  response.once('close', () => upstream.destroy());
  request.once('error', () => upstream.destroy());
  upstream.once('error', () => {
    if (response.headersSent) response.destroy();
    else response.writeHead(502).end();
  });
  upstream.once('response', (result) => {
    result.once('error', () => response.destroy());
    const status = result.statusCode ?? 502;
    if (status >= 300 && status < 400) {
      response.writeHead(502).end();
      result.destroy();
      return;
    }
    if (status >= 400) {
      // Upstream errors can echo the credentials that were sent.
      response.writeHead(status).end();
      result.destroy();
      return;
    }
    const forwarded = Object.fromEntries(responseHeaders.map((name) => [name, result.headers[name]] as const)
      .filter(([, value]) => value !== undefined));
    response.writeHead(status, forwarded);
    const mediaType = result.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
    if (status >= 200 && status < 300 && mediaType === 'text/event-stream') {
      response.flushHeaders();
    }
    result.pipe(response);
  });
  request.pipe(upstream);
}

export async function startMcpRelay(targets: readonly McpRelayTarget[]): Promise<{
  input: OpenCodeMcpRelayInput;
  close(): Promise<void>;
}> {
  const routes = new Map(targets.map((target) => [`/${randomUUID()}`, target]));
  const token = randomBytes(32).toString('base64url');
  const expectedToken = Buffer.from(token);
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  server.unref();
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('OpenCode MCP relay could not obtain its loopback address');
  }
  const expectedHost = `${host}:${address.port}`;
  server.on('request', (request, response) => {
    if (request.headers.host !== expectedHost
      || (request.headers.origin !== undefined && request.headers.origin !== `http://${expectedHost}`)) {
      response.writeHead(403).end();
      return;
    }
    const authorization = request.headers[TAKT_MCP_RELAY_HEADER];
    const received = typeof authorization === 'string' ? Buffer.from(authorization) : undefined;
    if (received === undefined || received.length !== expectedToken.length || !timingSafeEqual(received, expectedToken)) {
      response.writeHead(401).end();
      return;
    }
    const target = routes.get(request.url ?? '');
    if (target === undefined) {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== 'POST' && request.method !== 'GET' && request.method !== 'DELETE') {
      response.writeHead(405, { Allow: 'POST, GET, DELETE' }).end();
      return;
    }
    relayRequest(request, response, target);
  });
  const servers = Object.fromEntries([...routes].map(([path, { name }]) => [name, `http://${expectedHost}${path}`]));
  return {
    input: { token, servers },
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
      server.closeAllConnections();
    }),
  };
}
