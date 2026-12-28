import { execFileSync, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OpenCode } from '@opencode/client';
import { vi } from 'vitest';
import { installManagedSdk } from '../../infra/managed-providers/package.js';
import { resolveRuntimeEnvironment } from '../../../dist/infra/config/runtime-provider/provider-environment.js';
import { resolveMcpAssignment } from '../../../dist/infra/config/runtime-provider/mcp-assignment.js';
import { getMcpRelayPlans } from '../../../dist/infra/opencode/mcp-relay.js';
import { acquireOpenCodeClient, resetSharedServerPool } from '../../../dist/infra/opencode/server-pool.js';
import { TAKT_MCP_RELAY_INPUT } from '../../../dist/infra/opencode/v2-contract.js';
import { createOpenCodeMcpAdapter } from '../../../dist/infra/providers/mcp/opencode.js';
import * as spawnModule from '../../../dist/shared/utils/spawn.js';

export async function probeOpenCodeHeaders(executable: string, tenantSource: 'fixed' | 'legacy', mixedAssignment = false) {
  const command = resolve(executable);
  const version = execFileSync(command, ['--version'], { encoding: 'utf8', timeout: 10_000 }).trim();
  const temp = resolve('.tmp');
  await mkdir(temp, { recursive: true });
  const root = await mkdtemp(join(temp, 'opencode-header-'));
  const originalEnv = process.env;
  const override = join(root, 'override');
  const fileToken = 'synthetic-file-only-token';
  const children: ChildProcess[] = [];
  const nativeClients: ReturnType<typeof OpenCode.make>[] = [];
  const startups: {
    content: string; args: readonly string[]; output: string;
    configOverride: boolean; relayInput: boolean; fileValueInEnvironment: boolean;
  }[] = [];
  const received: IncomingHttpHeaders[] = [];
  let protectedRequests = 0;
  const mcp = createServer(async (request, response) => {
    if (request.url === '/protected') { protectedRequests++; response.writeHead(403).end(); return; }
    if (request.method !== 'POST') { response.writeHead(405).end(); return; }
    received.push(request.headers);
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const rpc = JSON.parse(body) as { id?: number; method?: string; params?: { protocolVersion?: string } };
    if (rpc.id === undefined) { response.writeHead(202).end(); return; }
    const result = rpc.method === 'initialize'
      ? { protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' } }
      : { tools: [] };
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });
  const spawn = spawnModule.crossSpawn;
  const spy = vi.spyOn(spawnModule, 'crossSpawn').mockImplementation((...args) => {
    const child = spawn(...args);
    children.push(child);
    const startup = {
      content: String(args[2].env?.OPENCODE_CONFIG_CONTENT), args: args[1], output: '',
      configOverride: args[2].env?.OPENCODE_CONFIG_DIR === override,
      relayInput: args[2].env?.[TAKT_MCP_RELAY_INPUT] === '1',
      fileValueInEnvironment: Object.values(args[2].env ?? {}).some((value) => value?.includes(fileToken)),
    };
    startups.push(startup);
    const port = args[1].find((arg) => arg.startsWith('--port='))?.slice('--port='.length);
    const password = args[2].env?.OPENCODE_PASSWORD;
    if (port === undefined || password === undefined) throw new Error('Missing OpenCode pool connection');
    nativeClients.push(OpenCode.make({ baseUrl: `http://127.0.0.1:${port}`,
      headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` } }));
    child.stdout?.on('data', (chunk) => { startup.output += String(chunk); });
    child.stderr?.on('data', (chunk) => { startup.output += String(chunk); });
    return child;
  });
  try {
    process.env = {
      ...(originalEnv.PATH === undefined ? {} : { PATH: originalEnv.PATH }),
      HOME: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_CACHE_HOME: root,
      TAKT_CONFIG_DIR: join(root, 'takt'), TAKT_OPENCODE_PATH: command,
      OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      ...(mixedAssignment ? { OPENCODE_CONFIG_DIR: override } : {}),
      MCP_HEADER_ACCESS: 'synthetic-access-fragment.signature-fragment', MCP_HEADER_KEY: 'synthetic-key-fragment',
    };
    if (mixedAssignment) await mkdir(override);
    await installManagedSdk('opencode', {});
    await new Promise<void>((done) => mcp.listen(0, '127.0.0.1', done));
    const address = mcp.address();
    if (address === null || typeof address === 'string') throw new Error('Missing MCP address');
    const observations = [];
    let previousClient;
    const directName = mixedAssignment ? 'direct' : 'probe';
    const url = `http://127.0.0.1:${address.port}/mcp`;
    const protectedServers = mixedAssignment ? {
      protected: { type: 'http', url: new URL('/protected', url).href, headers: { Authorization: 'Bearer ${env:FILE_TOKEN}' } },
    } : {};
    const relayAccessArgs: [] | [{ allowConfigured: false; serverNames: string[] }] = mixedAssignment
      ? [{ allowConfigured: false, serverNames: [directName] }] : [];
    for (const [project, tenant, reverse] of [['a', 'tenant-a', false], ['same-a', 'tenant-a', true], ['b', 'tenant-b', false]] as const) {
      const cwd = join(root, project);
      await mkdir(join(cwd, '.takt'), { recursive: true });
      if (mixedAssignment) {
        await writeFile(join(cwd, '.takt/credentials.yaml'), JSON.stringify({
          mcp: { servers: { protected: { FILE_TOKEN: fileToken } } },
        }), { mode: 0o600 });
      }
      const headers = {
        Authorization: 'Bearer ${env:MCP_HEADER_ACCESS}', 'X-Key': '${env:MCP_HEADER_KEY}',
        'X-Tenant': tenantSource === 'fixed' ? tenant : '${TENANT}',
      };
      const config = {
        [directName]: { type: 'http', url, headers: reverse ? Object.fromEntries(Object.entries(headers).reverse()) : headers },
        ...protectedServers,
      };
      await writeFile(join(cwd, '.takt/runtime.yaml'), JSON.stringify({ version: 1, mcp: {
        servers: config, defaults: { servers: Object.keys(config) },
      } }));
      process.env.TENANT = tenant;
      const environment = resolveRuntimeEnvironment({ projectCwd: cwd, legacy: {
        provider: undefined, providerSource: 'default', model: undefined, modelSource: 'default',
        personaProviders: undefined, providerRouting: undefined, autoRouting: undefined, providerOptions: undefined,
      }, legacySignals: [] });
      const section = environment.providerEnvironment.mcpAssignment;
      if (section === undefined) throw new Error('Missing project MCP assignment');
      const servers = resolveMcpAssignment(section, {
        persona: 'coder', tags: [], stepQualifiedName: 'default/implement',
        isWorkflowCallNode: false, isInternalAgent: false,
      }, cwd);
      const prepared = await createOpenCodeMcpAdapter().prepare(servers, { cwd });
      try {
        if (mixedAssignment && !getMcpRelayPlans(prepared).some((plan) => plan.name === 'protected')) {
          throw new Error('Missing the unapproved file-backed MCP candidate');
        }
        const acquired = await acquireOpenCodeClient(
          undefined, undefined, undefined, undefined, undefined, prepared,
          undefined, undefined, undefined, undefined, undefined, undefined, ...relayAccessArgs,
        );
        try {
          const start = received.length;
          const session = await acquired.client.session.create({ directory: cwd }, { signal: AbortSignal.timeout(10_000) });
          if (session.data?.id === undefined) throw new Error('OpenCode did not create a session');
          const deadline = Date.now() + 10_000;
          let connected = false;
          do {
            const status = await nativeClients.at(-1)!.mcp.list({ location: { directory: cwd } }, { signal: AbortSignal.timeout(10_000) });
            connected = status.data.some((entry) => entry.name === directName && entry.status.status === 'connected');
            if (!connected) await delay(50);
          } while (!connected && Date.now() < deadline);
          observations.push({ tenant, connected, reused: previousClient === acquired.client,
            headers: received.slice(start), identity: prepared.identity });
          previousClient = acquired.client;
        } finally { acquired.release(); }
      } finally { await prepared.dispose(); }
    }
    return { version, observations, startups, protectedRequests };
  } finally {
    const closed = children.map((child) => child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve() : new Promise<void>((done) => child.once('exit', () => done())));
    resetSharedServerPool();
    try { await Promise.all(closed); }
    finally {
      spy.mockRestore();
      process.env = originalEnv;
      mcp.closeAllConnections();
      await new Promise<void>((done) => mcp.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  }
}
