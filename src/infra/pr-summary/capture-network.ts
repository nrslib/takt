import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request, type IncomingMessage } from 'node:http';
import { connect, isIP, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import type { Duplex } from 'node:stream';
import { promisify } from 'node:util';

const systemTools = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin', LANG: 'C' };

export class UnverifiedCaptureConnection extends Error {}

function endpoint(address: string | undefined, port: number | undefined): string {
  if (address === undefined || port === undefined) throw new UnverifiedCaptureConnection();
  const ip = address.replace(/^::ffff:/iu, '');
  return (ip.includes(':') ? '[' + ip + ']' : ip) + ':' + port;
}

async function verifyConnection(socket: Socket, group: number, signal: AbortSignal): Promise<void> {
  const peer = endpoint(socket.remoteAddress, socket.remotePort) + '->' + endpoint(socket.localAddress, socket.localPort);
  const run = promisify(execFile);
  try {
    const { stdout: processes } = await run('ps', ['-axo', 'pid=,pgid='], { signal, env: systemTools });
    const pids = processes.trim().split('\n').map((line) => line.trim().split(/\s+/u))
      .filter(([pid, pgid]) => pid !== undefined && /^\d+$/u.test(pid) && pgid === String(group))
      .map(([pid]) => pid);
    if (pids.length === 0) throw new UnverifiedCaptureConnection();
    const { stdout } = await run('lsof', ['-nP', '-a', '-p', pids.join(','), '-iTCP', '-sTCP:ESTABLISHED', '-Fn'], { signal, env: systemTools });
    if (!stdout.split('\n').includes('n' + peer)) throw new UnverifiedCaptureConnection();
  } catch (error) {
    signal.throwIfAborted();
    throw new UnverifiedCaptureConnection(undefined, { cause: error });
  }
}

function hostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/gu, '');
}

async function connectToApplication(url: URL, group: number, signal: AbortSignal): Promise<Socket> {
  const socket = connect({ host: hostname(url), port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)), signal });
  // Requests attach their own error listeners after verifying the connection.
  socket.on('error', () => {});
  try {
    await once(socket, 'connect', { signal });
    await verifyConnection(socket, group, signal);
    if (socket.destroyed) throw new UnverifiedCaptureConnection();
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function checkApplicationReady(url: URL, group: number, signal: AbortSignal): Promise<boolean> {
  const connection = await connectToApplication(url, group, signal);
  const host = hostname(url);
  const socket = url.protocol === 'https:' ? connectTls({ socket: connection, host,
    servername: isIP(host) === 0 ? host : undefined }) : connection;
  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      request({ hostname: hostname(url), port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search, createConnection: () => socket, signal }, resolve).once('error', reject).end();
    });
    return response.statusCode !== undefined && response.statusCode >= 200 && response.statusCode < 300;
  } finally {
    socket.destroy();
  }
}

export async function createCaptureProxy(applicationGroup: () => number | undefined, urls: readonly URL[], signal: AbortSignal) {
  const origins = new Set(urls.map((url) => url.origin));
  const verifiedOrigins = new Set<string>();
  const sockets = new Set<Duplex>();
  let unverified = false;
  async function upstream(url: URL, downstream: Duplex): Promise<Socket> {
    const group = applicationGroup();
    if (group === undefined || !origins.has(url.origin) || downstream.destroyed) throw new UnverifiedCaptureConnection();
    const socket = await connectToApplication(url, group, signal).catch((error: unknown) => {
      unverified = true;
      throw error;
    });
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    downstream.once('close', () => socket.destroy());
    if (downstream.destroyed) {
      socket.destroy();
      throw new UnverifiedCaptureConnection();
    }
    verifiedOrigins.add(url.origin);
    return socket;
  }

  const server = createServer((incoming, outgoing) => {
    void (async () => {
      const url = new URL(incoming.url ?? '');
      if (url.protocol !== 'http:') throw new UnverifiedCaptureConnection();
      const socket = await upstream(url, incoming.socket);
      const headers = { ...incoming.headers };
      delete headers['proxy-connection'];
      delete headers['proxy-authorization'];
      const forwarded = request(url, { method: incoming.method, headers, createConnection: () => socket }, (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.on('error', () => outgoing.destroy()).pipe(outgoing);
      });
      forwarded.once('error', () => outgoing.destroy());
      incoming.pipe(forwarded);
    })().catch(() => outgoing.writeHead(502).end());
  });
  server.on('connect', (incoming, downstream, head) => {
    void (async () => {
      const authority = incoming.url ?? '';
      const url = new URL('https://' + authority);
      if (authority !== url.hostname + ':' + (url.port || '443')) throw new UnverifiedCaptureConnection();
      const socket = await upstream(url, downstream);
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.write(head);
      downstream.pipe(socket).pipe(downstream);
    })().catch(() => downstream.destroy());
  });
  server.on('upgrade', (incoming, downstream, head) => {
    void (async () => {
      const url = new URL(incoming.url ?? '');
      if (url.protocol === 'ws:') url.protocol = 'http:';
      if (url.protocol !== 'http:') throw new UnverifiedCaptureConnection();
      const socket = await upstream(url, downstream);
      const headers: string[] = [];
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
        const name = incoming.rawHeaders[i]!;
        if (!/^proxy-/iu.test(name)) headers.push(name + ': ' + incoming.rawHeaders[i + 1]!);
      }
      socket.write([`${incoming.method} ${url.pathname}${url.search} HTTP/1.1`, ...headers, '', ''].join('\r\n'));
      socket.write(head);
      downstream.pipe(socket).pipe(downstream);
    })().catch(() => downstream.destroy());
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new UnverifiedCaptureConnection();
    return {
      server: 'http://127.0.0.1:' + address.port,
      assertVerified() { if (unverified || verifiedOrigins.size !== origins.size) throw new UnverifiedCaptureConnection(); },
      async close() {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  } catch (error) {
    server.close();
    throw error;
  }
}
