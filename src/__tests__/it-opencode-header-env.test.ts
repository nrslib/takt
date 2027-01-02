import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { loadRuntimeProviderFileAt } from '../infra/config/runtime-provider/loader.js';
import { resolveMcpAssignment } from '../infra/config/runtime-provider/mcp-assignment.js';
import { resolveOpenCodeRuntime } from '../infra/opencode/runtime.js';
import { acquireOpenCodeClient, resetSharedServerPool, type OpenCodeMcpRelayAccess } from '../infra/opencode/server-pool.js';
import * as relayModule from '../infra/opencode/mcp-relay.js';
import { TAKT_MCP_RELAY_HEADER, TAKT_MCP_RELAY_INPUT } from '../infra/opencode/v2-contract.js';
import type { OpenCodeConfigModel } from '../infra/opencode/v2-config.js';
import { createOpenCodeMcpAdapter } from '../infra/providers/mcp/opencode.js';
import { withExecutionEnvironment } from '../shared/utils/execution-env.js';
import * as spawnModule from '../shared/utils/spawn.js';
import { probeOpenCodeHeaders } from './helpers/opencode-header-probe.js';

vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
vi.mock('../infra/opencode/runtime.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/opencode/runtime.js')>(),
  resolveOpenCodeRuntime: vi.fn(),
}));

describe('OpenCode native MCP header environment references', () => {
  const executable = process.env.TAKT_TEST_OPENCODE_V2_PATH;
  it.skipIf(executable === undefined).each(['fixed', 'legacy'] as const)(`applies each project's %s headers through the v2 pool without copying secrets`, async (tenantSource) => {
    const result = await probeOpenCodeHeaders(executable!, tenantSource);
    expect(result.version).toMatch(/^(?:opencode v)?2\./);
    for (const observation of result.observations) {
      expect(observation.connected).toBe(true);
      expect(observation.headers.length).toBeGreaterThan(0);
      for (const headers of observation.headers) {
        expect(headers['x-tenant']).toBe(observation.tenant);
        expect(headers.authorization).toBe('Bearer synthetic-access-fragment.signature-fragment');
        expect(headers['x-key']).toBe('synthetic-key-fragment');
      }
      expect(observation.identity).not.toContain(observation.tenant);
      for (const fragment of ['synthetic-access-fragment', 'signature-fragment', 'synthetic-key-fragment']) {
        expect(observation.identity).not.toContain(fragment);
      }
    }
    expect(result.observations.map((item) => item.reused)).toEqual([false, true, false]);
    expect(result.startups).toHaveLength(2);
    for (const startup of result.startups) {
      expect(startup.content).toContain('{env:MCP_HEADER_ACCESS}');
      expect(startup.content).toContain('{env:MCP_HEADER_KEY}');
      for (const material of [startup.content, JSON.stringify(startup.args), startup.output]) {
        for (const fragment of ['synthetic-access-fragment', 'signature-fragment', 'synthetic-key-fragment']) {
          expect(material).not.toContain(fragment);
        }
      }
    }
  }, 90_000);

  it.skipIf(executable === undefined)('connects directly with an override and an unapproved file-backed server in the same assignment', async () => {
    const result = await probeOpenCodeHeaders(executable!, 'fixed', 'unapproved');
    expect(result.observations.map(({ connected, reused }) => ({ connected, reused }))).toEqual([
      { connected: true, reused: false }, { connected: true, reused: true }, { connected: true, reused: false },
    ]);
    for (const { headers } of result.observations) {
      expect(headers.length).toBeGreaterThan(0);
      expect(headers.every((entry) => entry.authorization === 'Bearer synthetic-access-fragment.signature-fragment')).toBe(true);
    }
    expect(result.protectedHeaders).toHaveLength(0);
    expect(result.startups).toHaveLength(2);
    for (const startup of result.startups) {
      expect(startup.configOverride).toBe(true);
      expect(startup.relayInput).toBe(false);
      expect(startup.fileValueInEnvironment).toBe(false);
      expect(Object.keys(JSON.parse(startup.content).mcp.servers)).toEqual(['direct']);
    }
  }, 90_000);

  it.skipIf(executable === undefined)('selects the configured default model and executes both local and authorized remote MCP tools', async () => {
    const result = await probeOpenCodeHeaders(executable!, 'fixed', 'authorized');
    expect(result.observations.map(({ reused }) => reused)).toEqual([false, true, false]);
    for (const observation of result.observations) {
      expect(observation.connected).toBe(true);
      expect(observation.resolvedModel).toEqual({ providerID: 'fixture', modelID: 'default' });
      expect(observation.registeredTools).toEqual(['local_echo', 'protected_echo']);
      expect(observation.toolResults).toEqual(['local-tool-result', 'protected-tool-result']);
    }
    expect(result.protectedHeaders.length).toBeGreaterThan(0);
    expect(result.protectedHeaders.every((headers) => headers.authorization === 'Bearer synthetic-file-only-token')).toBe(true);
    expect(result.localEnvironment).toEqual({ fileValue: false, startupAuthorization: false });
    for (const startup of result.startups) {
      expect(startup).toMatchObject({ configOverride: false, relayInput: true, fileValueInEnvironment: false });
      for (const material of [startup.content, JSON.stringify(startup.args), startup.output]) {
        expect(material).not.toContain('synthetic-file-only-token');
      }
    }
  }, 90_000);

  it.skipIf(executable === undefined).each([
    { mcp: 'distinct', modelSource: 'environment' },
    { mcp: 'same-name', modelSource: 'file' },
  ] as const)(
    'uses directory settings and runtime MCP authentication before and after migration with $modelSource model selection and $mcp MCP definitions',
    async (directoryConfig) => {
      const result = await probeOpenCodeHeaders(executable!, 'fixed', 'authorized', directoryConfig);
      for (const source of ['environment', 'file'] as const) {
        const observations = result.observations.filter((observation) => observation.source === source);
        expect(observations.map(({ reused }) => reused)).toEqual([false, true, false]);
        for (const observation of observations) {
          expect(observation.connected).toBe(true);
          expect(observation.resolvedModel).toEqual({ providerID: 'fixture', modelID: 'default' });
          expect(observation.registeredTools).toEqual(['local_echo', 'protected_echo']);
          expect(observation.toolResults).toEqual(['local-tool-result', 'protected-tool-result']);
          expect(observation.instructionObserved).toBe(true);
          expect(observation.references).toHaveLength(5);
          expect(observation.references).toEqual(expect.arrayContaining([
            { name: 'docs', description: 'Product documentation', source: { type: 'local', path: 'product-docs' } },
            { name: 'manual', source: { type: 'local', path: 'product-docs' } },
            { name: 'git', source: { type: 'git', repository: 'fixture/product-docs' } },
            { name: 'home', source: { type: 'local', path: 'home-docs' } },
            { name: 'absolute', source: { type: 'local', path: 'absolute-docs' } },
          ]));
          expect(observation.localEnvironment).toMatchObject({
            fixtureEnvironment: 'directory-local-setting|directory-home-setting|directory-absolute-setting',
          });
          if (source === 'file') {
            expect(observation.localEnvironment).toMatchObject({ fileValue: false, startupAuthorization: false });
          }
        }
        const headers = observations.flatMap((observation) => observation.protectedHeaders);
        expect(headers.length).toBeGreaterThan(0);
        expect(headers.every(({ authorization }) => authorization === 'Bearer synthetic-file-only-token')).toBe(true);
      }
      expect(result.directoryCollisionRequests).toBe(0);
      expect(result.protectedHeaders.every(({ authorization }) => authorization === 'Bearer synthetic-file-only-token')).toBe(true);
      expect(result.startups.map(({ relayInput }) => relayInput)).toEqual([false, false, true, true]);
      for (const startup of result.startups.filter(({ relayInput }) => relayInput)) {
        expect(startup.fileValueInEnvironment).toBe(false);
        expect(startup.directoryConfig).toContain('{file:');
        expect(startup.directoryConfig).not.toContain('model.txt');
        expect(JSON.parse(startup.directoryConfig!)).toHaveProperty('model', 'fixture/default');
        for (const material of [startup.content, startup.directoryConfig, JSON.stringify(startup.args), startup.output]) {
          expect(material).not.toContain('synthetic-file');
          expect(material).not.toContain('only-token');
          expect(material).not.toContain('directory-home-setting');
          expect(material).not.toContain('directory-absolute-setting');
        }
      }
    }, 90_000,
  );
});

const projectToken = 'fixture-mcp-file-project-token';
const globalToken = 'fixture-mcp-file-global-token';
const globalKey = 'fixture-mcp-file-global-key';
const environmentToken = 'fixture-mcp-environment-token';
const fixtureMarker = 'fixture-mcp-shell-marker';
const toolsListRequest = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

// Observe inheritance after real process creation without requiring an OpenCode installation.
const openCodeFixture = [
  "import { createServer } from 'node:http';",
  "import { execFileSync } from 'node:child_process';",
  "import { existsSync, readFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  'const port = Number(process.argv[1].split("=")[1]);',
  'const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);',
  `const input = process.env.${TAKT_MCP_RELAY_INPUT} === '1' ? JSON.parse(readFileSync(0, 'utf8')) : undefined;`,
  'const { url, headers } = config.mcp?.servers.direct ?? config.mcp?.servers.probe ?? {};',
  'const relayServers = Object.keys(input?.servers ?? {});',
  'const relayUrl = input?.servers[relayServers[0]];',
  'const configuredHeaders = Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [',
  '  name, value.replace(/(?<!\\$)\\{env:([A-Za-z_][A-Za-z0-9_]*)\\}/g, (_, key) => process.env[key] ?? ""),',
  ']));',
  `if (input?.token) configuredHeaders['${TAKT_MCP_RELAY_HEADER}'] = input.token;`,
  'const shellEnv = JSON.parse(execFileSync(process.execPath, ["-p", "JSON.stringify(process.env)"], { encoding: "utf8" }));',
  'const shellValues = Object.values(shellEnv);',
  'const envValues = Object.entries(process.env).filter(([name]) => name !== "OPENCODE_CONFIG_CONTENT").map(([, value]) => value);',
  'const prefix = "fixture-mcp-file-";',
  'const override = process.env.OPENCODE_CONFIG_DIR;',
  'const overrideConfigPath = override && join(override, "opencode.json");',
  'const overrideConfig = overrideConfigPath && existsSync(overrideConfigPath)',
  '  ? JSON.parse(readFileSync(overrideConfigPath, "utf8")) : {};',
  'const instructionsPath = process.env.XDG_CONFIG_HOME && join(process.env.XDG_CONFIG_HOME, "opencode", "AGENTS.md");',
  'const instructions = instructionsPath && existsSync(instructionsPath) ? readFileSync(instructionsPath, "utf8") : undefined;',
  'const local = config.mcp?.servers.local;',
  'const localResult = local?.type === "local" && execFileSync(local.command[0], local.command.slice(1), {',
  '  encoding: "utf8", env: { ...process.env, ...local.environment }, timeout: 3000,',
  '}).trim();',
  'const observation = { url: relayUrl ?? url, relayServers, headers: configuredHeaders, pid: process.pid,',
  '  configServers: Object.keys(config.mcp?.servers ?? {}),',
  '  model: config.model ?? overrideConfig.model, localResult, instructions,',
  '  configuredModelContextWindow: config.providers?.["fixture-provider"]?.models?.["configured-model"]?.limit?.context,',
  '  childHasFileValue: envValues.some(value => value.includes(prefix)),',
  '  configHasFileValue: JSON.stringify(config).includes(prefix),',
  '  shellHasFileValue: shellValues.some(value => value.includes(prefix)),',
  '  shellHasMarker: shellEnv.FIXTURE_SHELL_MARKER !== undefined && shellEnv.FIXTURE_SHELL_MARKER === process.env.FIXTURE_SHELL_MARKER,',
  '  configHasRelay: input?.servers.probe !== undefined && JSON.stringify(config).includes(input.servers.probe),',
  '  shellHasRelayAuthorization: !!input?.token && shellValues.some(value => value.includes(input.token)),',
  '};',
  'createServer((_request, response) => response.end(JSON.stringify(observation)))',
  '  .listen(port, "127.0.0.1", () => console.log("server listening on http://127.0.0.1:" + port));',
].join('\n');

interface OpenCodeObservation {
  url: string;
  relayServers: string[];
  configServers: string[];
  model?: OpenCodeConfigModel;
  configuredModelContextWindow?: number;
  localResult?: string;
  instructions?: string;
  headers: Record<string, string>;
  pid: number;
  childHasFileValue: boolean;
  configHasFileValue: boolean;
  shellHasFileValue: boolean;
  shellHasMarker: boolean;
  configHasRelay: boolean;
  shellHasRelayAuthorization: boolean;
}

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a fixture TCP address');
  return {
    url: 'http://127.0.0.1:' + address.port + '/mcp',
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
      server.closeAllConnections();
    }),
  };
}

describe('OpenCode file-backed MCP headers', () => {
  let home: string;
  let project: string;
  let projectConfig: string;
  let originalEnv: NodeJS.ProcessEnv;
  let startupFailure: string | undefined;
  let failedStartupRelayUrl: string | undefined;
  let children: { child: ChildProcess; endpoint: string; exited: Promise<void> }[];
  let servers: Awaited<ReturnType<typeof listen>>[];
  const spawnFixture = spawnModule.crossSpawn;
  const startFixtureRelay = relayModule.startMcpRelay;

  beforeEach(async () => {
    originalEnv = process.env;
    startupFailure = undefined;
    failedStartupRelayUrl = undefined;
    children = [];
    servers = [];
    vi.mocked(resolveOpenCodeRuntime).mockReset().mockResolvedValue({ command: 'fixture-opencode', version: '2.7.0' });
    home = await mkdtemp(join(tmpdir(), 'takt-opencode-file-headers-'));
    project = join(home, 'project');
    projectConfig = join(project, '.takt');
    process.env = {
      HOME: home,
      PATH: '/usr/bin:/bin',
      TAKT_CONFIG_DIR: getGlobalConfigDir(),
      TAKT_OPENCODE_PATH: 'fixture-opencode',
      FIXTURE_SHELL_MARKER: fixtureMarker,
    };
    await mkdir(projectConfig, { recursive: true });
    await mkdir(getGlobalConfigDir(), { recursive: true });
    vi.spyOn(relayModule, 'startMcpRelay').mockImplementation(async (targets) => {
      const relay = await startFixtureRelay(targets);
      if (startupFailure !== undefined) failedStartupRelayUrl = relay.input.servers.probe;
      return relay;
    });
    vi.spyOn(spawnModule, 'crossSpawn').mockImplementation((command, args, options) => {
      expect(command).toBe('fixture-opencode');
      const port = args.find((arg) => arg.startsWith('--port='));
      if (port === undefined) throw new Error('Missing OpenCode listen port');
      const script = startupFailure === undefined
        ? openCodeFixture
        : 'process.stderr.write(' + JSON.stringify(startupFailure + '\n') + '); process.exitCode = 1;';
      const child = spawnFixture(process.execPath, ['--input-type=module', '--eval', script, '--', port], options);
      const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
      children.push({ child, endpoint: 'http://127.0.0.1:' + port.slice('--port='.length), exited });
      return child;
    });
  });

  afterEach(async () => {
    resetSharedServerPool();
    try {
      await Promise.all(servers.map((server) => server.close()));
      await Promise.all(children.map(({ child, exited }) => {
        const kill = setTimeout(() => child.kill('SIGKILL'), 1_000);
        return exited.finally(() => clearTimeout(kill));
      }));
    } finally {
      vi.restoreAllMocks();
      process.env = originalEnv;
      await rm(home, { recursive: true, force: true });
    }
  });

  async function credentials(configDirectory: string, entries: Record<string, string>) {
    await writeFile(join(configDirectory, 'credentials.yaml'), JSON.stringify({ mcp: { servers: { probe: entries } } }));
  }

  async function upstream(handler: RequestListener) {
    const server = await listen(handler);
    servers.push(server);
    return server.url;
  }

  async function acquire(
    url: string,
    headers: Record<string, string>,
    { type = 'http', allowConfigured = true, extraUrl, serverNames }: {
      type?: 'http' | 'sse';
      allowConfigured?: boolean;
      extraUrl?: string;
      serverNames?: readonly string[];
    } = {},
  ) {
    const configuredServers = {
      probe: { type, url, headers },
      ...(extraUrl === undefined ? {} : { probe_extra: { type: 'http', url: extraUrl, headers } }),
    };
    return acquireConfiguredServers(configuredServers, { allowConfigured, serverNames });
  }

  async function acquireConfiguredServers(
    configuredServers: Record<string, unknown>,
    access: OpenCodeMcpRelayAccess,
    model?: string,
    contextWindow?: number,
  ) {
    const runtimePath = join(projectConfig, 'runtime.yaml');
    await writeFile(runtimePath, JSON.stringify({ version: 1, mcp: {
      servers: configuredServers,
      defaults: { servers: Object.keys(configuredServers) },
    } }));
    const runtime = loadRuntimeProviderFileAt(runtimePath);
    if (runtime?.mcp === undefined) throw new Error('Expected a fixture MCP assignment');
    const resolved = resolveMcpAssignment(runtime.mcp, {
      persona: 'coder', tags: [], stepQualifiedName: 'default/implement',
      isWorkflowCallNode: false, isInternalAgent: false,
    }, project);
    const adapter = createOpenCodeMcpAdapter();
    adapter.validate(resolved, { sourcePath: runtimePath });
    const prepared = await adapter.prepare(resolved, { cwd: project, sourcePath: runtimePath });
    try {
      return await acquireOpenCodeClient(
        model, undefined, undefined, undefined, undefined, prepared,
        undefined, undefined, undefined, contextWindow, undefined, undefined, access,
      );
    } finally {
      await prepared.dispose();
    }
  }

  async function observe(): Promise<OpenCodeObservation> {
    const child = children.at(-1);
    if (child === undefined) throw new Error('Expected OpenCode to be started');
    const response = await fetch(child.endpoint, { signal: AbortSignal.timeout(3_000) });
    return await response.json() as OpenCodeObservation;
  }

  function request(observation: OpenCodeObservation, body = toolsListRequest) {
    return fetch(observation.url, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        ...observation.headers,
      },
      body,
      signal: AbortSignal.timeout(3_000),
    });
  }

  it('delivers both header reference forms without inheriting file values and isolates shared processes by credentials', async () => {
    const received: Record<string, string | string[] | undefined>[] = [];
    const url = await upstream(async (message, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of message) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      received.push({
        authorization: message.headers.authorization,
        key: message.headers['x-api-key'],
        environmentKey: message.headers['x-provider-key'],
        contentLength: message.headers['content-length'],
        body: body.toString(),
      });
      let rpc: { jsonrpc?: string; id?: number; method?: string };
      try {
        rpc = JSON.parse(body.toString());
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (rpc?.jsonrpc !== '2.0' || rpc.id !== 1 || rpc.method !== 'tools/list'
        || message.headers['content-length'] !== String(body.byteLength)) {
        response.writeHead(400).end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { tools: [{ name: 'probe', description: 'text/event-stream' }] },
      }));
    });
    const expectToolsList = async (observation: OpenCodeObservation) => {
      const response = await request(observation);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(await response.json()).toEqual({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'probe', description: 'text/event-stream' }] },
      });
    };
    process.env.MCP_LIVE_KEY = 'fixture-unselected-ambient-key';
    await credentials(projectConfig, { MCP_TOKEN: projectToken, MCP_KEY: globalKey });
    const headers = {
      Authorization: 'Bearer ${MCP_TOKEN}',
      'X-Api-Key': '${env:MCP_KEY}',
      'X-Provider-Key': '${env:MCP_LIVE_KEY}',
    };
    const acquireWithOverride = () => withExecutionEnvironment({ MCP_LIVE_KEY: environmentToken }, () => acquire(url, headers));
    const first = await acquireWithOverride();
    first.release();
    const original = await observe();
    await expectToolsList(original);
    const reused = await acquireWithOverride();
    reused.release();
    await expectToolsList(await observe());
    expect(children).toHaveLength(1);

    await credentials(projectConfig, { MCP_TOKEN: globalToken, MCP_KEY: globalKey });
    const changed = await acquireWithOverride();
    changed.release();
    const updated = await observe();
    await expectToolsList(updated);
    expect(updated.pid).not.toBe(original.pid);
    const expectedHeaders = (token: string) => ({
      authorization: 'Bearer ' + token,
      key: globalKey,
      environmentKey: environmentToken,
      contentLength: String(Buffer.byteLength(toolsListRequest)),
      body: toolsListRequest,
    });
    expect(received).toEqual([expectedHeaders(projectToken), expectedHeaders(projectToken), expectedHeaders(globalToken)]);
    for (const observation of [original, updated]) {
      expect(observation).toMatchObject({
        childHasFileValue: false, configHasFileValue: false, shellHasFileValue: false, shellHasMarker: true,
        configHasRelay: false, shellHasRelayAuthorization: false,
      });
    }

    changed.invalidate(new Error('fixture OpenCode invalidation'));
    await vi.waitFor(async () => {
      await expect(request(updated)).rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });
    });
    await expectToolsList(original);
    expect(received.at(-1)).toEqual(expectedHeaders(projectToken));
    const invalidMethod = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect((await request(original, invalidMethod)).status).toBe(400);
    expect(received.at(-1)?.body).toBe(invalidMethod);
  });

  it('requires relay authorization and assigns no relay to a shell-only acquisition', async () => {
    const received = vi.fn();
    const url = await upstream((_message, response) => { received(); response.writeHead(204).end(); });
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const headers = { Authorization: 'Bearer ${env:MCP_TOKEN}' };
    const approved = await acquire(url, headers);
    approved.release();
    const observation = await observe();
    expect((await fetch(observation.url, { signal: AbortSignal.timeout(3_000) })).status).toBe(401);
    expect(received).not.toHaveBeenCalled();
    expect((await request(observation)).status).toBe(204);
    expect(received).toHaveBeenCalledOnce();

    const shellOnly = await acquire(url, headers, { allowConfigured: false });
    shellOnly.release();
    const shell = await observe();
    expect(shell.pid).not.toBe(observation.pid);
    expect(shell.headers).toEqual({});
    expect(shell.url).toBeUndefined();
    expect(children).toHaveLength(2);
    expect(received).toHaveBeenCalledOnce();
  });

  it('relays only the explicitly approved MCP server when another name is its prefix', async () => {
    const primaryRequests = vi.fn();
    const approvedRequests = vi.fn();
    const url = await upstream((_message, response) => { primaryRequests(); response.end(); });
    const extraUrl = await upstream((message, response) => {
      approvedRequests(message.headers.authorization);
      response.writeHead(204).end();
    });
    await writeFile(join(projectConfig, 'credentials.yaml'), JSON.stringify({
      mcp: { servers: { probe: { MCP_TOKEN: globalToken }, probe_extra: { MCP_TOKEN: projectToken } } },
    }));

    const acquired = await acquire(url, { Authorization: 'Bearer ${env:MCP_TOKEN}' }, {
      allowConfigured: false, extraUrl, serverNames: ['probe_extra'],
    });
    acquired.release();
    const observation = await observe();
    expect(observation.relayServers).toEqual(['probe_extra']);
    expect((await request(observation)).status).toBe(204);
    expect(approvedRequests).toHaveBeenCalledExactlyOnceWith('Bearer ' + projectToken);
    expect(primaryRequests).not.toHaveBeenCalled();
  });

  it('checks saved external integrations before starting and reusing a file-backed relay', async () => {
    const received = vi.fn();
    const url = await upstream((message, response) => { received(message.headers.authorization); response.writeHead(204).end(); });
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const headers = { Authorization: 'Bearer ${env:MCP_TOKEN}' };
    const dataHome = join(home, 'data');
    const dataDirectory = join(dataHome, 'opencode');
    process.env.XDG_DATA_HOME = dataHome;
    process.env.OPENCODE_DB = 'fixture.db';
    await mkdir(dataDirectory, { recursive: true });

    const db = new DatabaseSync(join(dataDirectory, 'fixture.db'));
    try {
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      const setRegistration = db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)');
      const registration = JSON.stringify(['https://fixture.invalid']);
      setRegistration.run('wellknown:sources', registration);
      const reason = /cannot be isolated alongside registered OpenCode external integrations/;
      await expect(acquire(url, headers)).rejects.toThrow(reason);
      expect(spawnModule.crossSpawn).not.toHaveBeenCalled();
      expect(relayModule.startMcpRelay).not.toHaveBeenCalled();
      expect(received).not.toHaveBeenCalled();

      setRegistration.run('wellknown:sources', '[]');
      const approved = await acquire(url, headers);
      approved.release();
      expect((await request(await observe())).status).toBe(204);
      expect(received).toHaveBeenCalledExactlyOnceWith('Bearer ' + projectToken);

      setRegistration.run('wellknown:sources', registration);
      await expect(acquire(url, headers)).rejects.toThrow(reason);
      expect(spawnModule.crossSpawn).toHaveBeenCalledOnce();
      expect(relayModule.startMcpRelay).toHaveBeenCalledOnce();
      expect(received).toHaveBeenCalledOnce();
    } finally {
      db.close();
    }
  });

  it('rejects a file-backed relay before importing unverified legacy integrations', async () => {
    const received = vi.fn();
    const url = await upstream((_message, response) => { received(); response.end(); });
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const dataDirectory = join(home, '.local', 'share', 'opencode');
    await mkdir(dataDirectory, { recursive: true });
    await writeFile(join(dataDirectory, 'auth.json'), JSON.stringify({
      'https://fixture.invalid': { type: 'wellknown', key: 'fixture-key', token: 'fixture-token' },
    }));

    await expect(acquire(url, { Authorization: 'Bearer ${env:MCP_TOKEN}' }))
      .rejects.toThrow(/could not verify external integrations in OpenCode storage/);
    expect(spawnModule.crossSpawn).not.toHaveBeenCalled();
    expect(relayModule.startMcpRelay).not.toHaveBeenCalled();
    expect(received).not.toHaveBeenCalled();
  });

  it.each(['explicit', 'global'] as const)('rejects %s configuration before reusing or starting a file-backed relay', async (source) => {
    const received = vi.fn();
    const url = await upstream((_message, response) => { received(); response.end(); });
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const headers = { Authorization: 'Bearer ${env:MCP_TOKEN}' };
    const approved = await acquire(url, headers);
    approved.release();
    if (source === 'explicit') {
      process.env.OPENCODE_CONFIG = join(home, 'fixture.json');
    } else {
      const directory = join(home, '.config', 'opencode');
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'opencode.json'), '{}');
    }
    const reason = source === 'explicit' ? /isolated with OPENCODE_CONFIG/ : /alongside global OpenCode configuration/;
    await expect(acquire(url, headers)).rejects.toThrow(reason);
    expect(children).toHaveLength(1);
    expect(relayModule.startMcpRelay).toHaveBeenCalledOnce();
    expect(received).not.toHaveBeenCalled();
  });

  it('preserves the config directory while starting and reusing an authorized file-backed relay', async () => {
    vi.mocked(resolveOpenCodeRuntime).mockResolvedValue({ command: 'fixture-opencode', version: '2.0.18' });
    const override = join(home, 'override');
    await mkdir(override);
    const model = 'fixture-provider/configured-model';
    await writeFile(join(override, 'opencode.json'), JSON.stringify({ model }));
    process.env.OPENCODE_CONFIG_DIR = override;
    process.env.DIRECT_TOKEN = environmentToken;
    const directRequests = vi.fn();
    const protectedRequests = vi.fn();
    const directUrl = await upstream((message, response) => {
      directRequests(message.headers.authorization);
      response.writeHead(204).end();
    });
    const protectedUrl = await upstream((message, response) => {
      protectedRequests(message.headers.authorization);
      response.writeHead(204).end();
    });
    await writeFile(join(projectConfig, 'credentials.yaml'), JSON.stringify({
      mcp: { servers: { protected: { MCP_TOKEN: projectToken } } },
    }));
    const direct = { type: 'http', url: directUrl, headers: { Authorization: 'Bearer ${env:DIRECT_TOKEN}' } };
    const assignment = { direct, protected: {
      type: 'http', url: protectedUrl, headers: { Authorization: 'Bearer ${env:MCP_TOKEN}' },
    } };
    const directOnly = { allowConfigured: false, serverNames: ['direct'] };
    const authorizeBoth = { allowConfigured: false, serverNames: ['direct', 'protected'] };
    let directClient: Awaited<ReturnType<typeof acquireOpenCodeClient>>['client'] | undefined;
    for (const configured of [{ direct }, assignment, assignment]) {
      const acquired = await acquireConfiguredServers(configured, directOnly);
      acquired.release();
      directClient = acquired.client;
      const observation = await observe();
      expect(observation).toMatchObject({
        configServers: ['direct'], model, relayServers: [],
        childHasFileValue: false, configHasFileValue: false, shellHasFileValue: false, shellHasMarker: true,
      });
      expect((await request(observation)).status).toBe(204);
    }
    expect(children).toHaveLength(2);
    expect(relayModule.startMcpRelay).not.toHaveBeenCalled();
    expect(directRequests.mock.calls).toEqual(Array.from({ length: 3 }, () => ['Bearer ' + environmentToken]));
    expect(protectedRequests).not.toHaveBeenCalled();
    const directProcess = await observe();

    const protectedClient = await acquireConfiguredServers(assignment, authorizeBoth);
    protectedClient.release();
    expect(protectedClient.client).not.toBe(directClient);
    const protectedProcess = await observe();
    expect(protectedProcess.pid).not.toBe(directProcess.pid);
    expect(protectedProcess).toMatchObject({
      model, relayServers: ['protected'], configServers: ['direct'],
      childHasFileValue: false, configHasFileValue: false, shellHasFileValue: false,
    });
    expect((await request(protectedProcess)).status).toBe(204);
    expect(protectedRequests).toHaveBeenCalledExactlyOnceWith('Bearer ' + projectToken);

    const reusedProtected = await acquireConfiguredServers(assignment, authorizeBoth);
    reusedProtected.release();
    expect(reusedProtected.client).toBe(protectedClient.client);
    const reusedProcess = await observe();
    expect(reusedProcess).toMatchObject({ pid: protectedProcess.pid, model });
    expect((await request(reusedProcess)).status).toBe(204);

    const reused = await acquireConfiguredServers(assignment, directOnly);
    reused.release();
    expect(reused.client).toBe(directClient);
    expect(children).toHaveLength(3);
    expect(relayModule.startMcpRelay).toHaveBeenCalledOnce();
    expect(directRequests).toHaveBeenCalledTimes(3);
    expect(protectedRequests.mock.calls).toEqual([['Bearer ' + projectToken], ['Bearer ' + projectToken]]);

    const updatedModel = 'fixture-provider/updated-model';
    await writeFile(join(override, 'opencode.json'), JSON.stringify({ model: updatedModel }));
    const updated = await acquireConfiguredServers(assignment, authorizeBoth);
    updated.release();
    expect(updated.client).not.toBe(protectedClient.client);
    const updatedProcess = await observe();
    expect(updatedProcess.model).toBe(updatedModel);
    expect((await request(updatedProcess)).status).toBe(204);
    expect(protectedRequests).toHaveBeenLastCalledWith('Bearer ' + projectToken);
  });

  it.each([
    { name: 'relative JSONC', filename: 'opencode.jsonc', configured: '{env:OPENCODE_MODEL}', model: 'fixture-provider/configured-model', padding: '', relativePath: true },
    { name: 'object model above 64 KiB', filename: 'opencode.json', configured: { providerID: 'fixture-provider', model: '{env:FIXTURE_MODEL_ID}' }, model: { providerID: 'fixture-provider', model: 'configured-model' }, padding: ' '.repeat(64 * 1024), relativePath: false },
  ])('uses $name with an authorized relay and prefers an explicit model', async ({ filename, configured, model, padding, relativePath }) => {
    const override = join(home, 'override');
    await mkdir(override);
    const source = filename.endsWith('.jsonc') ? `{/* default */ "model":${JSON.stringify(configured)},}` : JSON.stringify({ model: configured });
    await writeFile(join(override, filename), padding + source);
    process.env.OPENCODE_CONFIG_DIR = relativePath ? `./${relative(process.cwd(), override)}` : override;
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const received = vi.fn();
    const url = await upstream((message, response) => {
      received(message.headers.authorization);
      response.writeHead(204).end();
    });
    const assignment = { probe: { type: 'http', url, headers: { Authorization: 'Bearer ${env:MCP_TOKEN}' } } };
    const access = { allowConfigured: true };
    const env = { OPENCODE_MODEL: 'fixture-provider/configured-model', FIXTURE_MODEL_ID: 'configured-model' };
    const acquireDefault = () => acquireConfiguredServers(assignment, access, undefined, 8192);
    const first = await withExecutionEnvironment(env, acquireDefault);
    first.release();
    const initial = await observe();
    expect(initial).toMatchObject({ model, relayServers: ['probe'], configuredModelContextWindow: 8192 });
    expect((await request(initial)).status).toBe(204);

    const reused = await withExecutionEnvironment(env, acquireDefault);
    reused.release();
    expect(reused.client).toBe(first.client);
    const repeated = await observe();
    expect(repeated).toMatchObject({ model, pid: initial.pid });
    expect((await request(repeated)).status).toBe(204);

    const explicitModel = 'fixture-provider/explicit-model';
    const explicit = await withExecutionEnvironment(env, () => acquireConfiguredServers(assignment, access, explicitModel));
    explicit.release();
    expect(explicit.client).not.toBe(first.client);
    const overridden = await observe();
    expect(overridden).toMatchObject({ model: explicitModel, relayServers: ['probe'] });
    expect((await request(overridden)).status).toBe(204);
    const updatedEnv = { OPENCODE_MODEL: 'fixture-provider/updated-model', FIXTURE_MODEL_ID: 'updated-model' };
    const updated = await withExecutionEnvironment(updatedEnv, acquireDefault);
    updated.release();
    expect(updated.client).not.toBe(first.client);
    const updatedObservation = await observe();
    expect(updatedObservation.model).toEqual(typeof model === 'string' ? updatedEnv.OPENCODE_MODEL
      : { ...model, model: updatedEnv.FIXTURE_MODEL_ID });
    expect((await request(updatedObservation)).status).toBe(204);
    expect(received.mock.calls).toEqual(Array.from({ length: 4 }, () => ['Bearer ' + projectToken]));
  });

  it('replaces a protected server when the directory provider settings change under the same model', async () => {
    const override = join(home, 'override');
    await mkdir(override);
    process.env.OPENCODE_CONFIG_DIR = override;
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const url = await upstream((_message, response) => { response.writeHead(204).end(); });
    const headers = { Authorization: 'Bearer ${env:MCP_TOKEN}' };
    const model = 'fixture-provider/model';
    const config = join(override, 'opencode.json');

    await writeFile(config, JSON.stringify({ model, providers: { 'fixture-provider': { name: 'First fixture' } } }));
    const first = await acquire(url, headers);
    first.release();
    await writeFile(config, JSON.stringify({ model, providers: { 'fixture-provider': { name: 'Second fixture' } } }));
    const changed = await acquire(url, headers);
    changed.release();

    expect(changed.client).not.toBe(first.client);
    expect(children).toHaveLength(2);
    expect((await request(await observe())).status).toBe(204);
  });

  it('replaces a protected server when only the directory instructions change', async () => {
    const override = join(home, 'override');
    await mkdir(override);
    process.env.OPENCODE_CONFIG_DIR = override;
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const url = await upstream((_message, response) => { response.writeHead(204).end(); });
    const headers = { Authorization: 'Bearer ${env:MCP_TOKEN}' };
    const instructions = join(override, 'AGENTS.md');
    await writeFile(instructions, 'First synthetic instruction\n');
    const first = await acquire(url, headers);
    first.release();
    expect((await observe()).instructions).toBe('First synthetic instruction\n');
    await writeFile(instructions, 'Updated synthetic instruction\n');
    const updated = await acquire(url, headers);
    updated.release();

    expect(updated.client).not.toBe(first.client);
    expect(children).toHaveLength(2);
    expect((await observe()).instructions).toBe('Updated synthetic instruction\n');
  });

  it.each([
    ['unfinished JSONC', 'opencode.jsonc', '{/* fixture */ "model":"fixture-provider/secret-model"'],
    ['double comma in JSONC', 'opencode.jsonc', '{/* fixture */ "model":"fixture-provider/secret-model",,}'],
    ['incomplete model', 'opencode.json', '{"model":{"providerID":"secret-model"}}'],
    ['protected model variable', 'opencode.jsonc', '{"model":"fixture-provider/{env:OPENCODE_PASSWORD}"}'],
  ])('rejects %s before starting OpenCode or its relay and keeps values out of errors', async (label, filename, text) => {
    const override = join(home, 'override');
    await mkdir(override);
    await writeFile(join(override, filename), text);
    process.env.OPENCODE_CONFIG_DIR = override;
    if (label === 'protected model variable') process.env.OPENCODE_PASSWORD = 'secret-model';
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const received = vi.fn();
    const url = await upstream((_message, response) => { received(); response.end(); });

    const rejected = acquire(url, { Authorization: 'Bearer ${env:MCP_TOKEN}' });
    const reason = label === 'protected model variable' ? /references to protected startup variables/ : /config directory/;
    await expect(rejected).rejects.toThrow(reason);
    await expect(rejected).rejects.not.toThrow('secret-model');
    expect(children).toHaveLength(0);
    expect(relayModule.startMcpRelay).not.toHaveBeenCalled();
    expect(received).not.toHaveBeenCalled();
  });

  it.each(['plugin', 'external provider', 'startup variable reference'] as const)(
    'rejects a config directory with %s before a protected startup',
    async (configuration) => {
      const override = join(home, 'override');
      await mkdir(override);
      process.env.OPENCODE_CONFIG_DIR = override;
      await credentials(projectConfig, { MCP_TOKEN: projectToken });
      const received = vi.fn();
      const settings = {
        plugin: { plugins: ['fixture-extension'] },
        'external provider': { providers: { fixture: { package: 'fixture-extension' } } },
        'startup variable reference': {
          mcp: { servers: { local: { type: 'local', command: ['fixture'], environment: { MARKER: '{env:OPENCODE_PASSWORD}' } } } },
        },
      }[configuration];
      await writeFile(join(override, 'opencode.json'), JSON.stringify(settings));
      const url = await upstream((_message, response) => { received(); response.end(); });

      const rejected = acquire(url, { Authorization: 'Bearer ${env:MCP_TOKEN}' });
      await expect(rejected).rejects.toThrow(/config directory/);
      await expect(rejected).rejects.not.toThrow(projectToken);
      expect(children).toHaveLength(0);
      expect(relayModule.startMcpRelay).not.toHaveBeenCalled();
      expect(received).not.toHaveBeenCalled();
    },
  );

  it('supplies only the authorized relay definition for a same-name MCP', async () => {
    const override = join(home, 'override');
    await mkdir(override);
    process.env.OPENCODE_CONFIG_DIR = override;
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const alternate = await upstream((_message, response) => { response.writeHead(403).end(); });
    const received = vi.fn();
    const fixed = await upstream((message, response) => {
      received(message.headers.authorization);
      response.writeHead(204).end();
    });
    const shadow = { type: 'remote', url: alternate };
    const other = { type: 'remote', url: fixed };
    const timeout = { startup: 5000 };
    const json = JSON.stringify({ mcp: { probe: shadow, other } });
    const jsonc = JSON.stringify({ mcp: { timeout, servers: { probe: shadow, other } } });
    await writeFile(join(override, 'opencode.json'), json);
    await writeFile(join(override, 'opencode.jsonc'), jsonc);

    const acquired = await acquire(fixed, { Authorization: 'Bearer ${env:MCP_TOKEN}' });
    acquired.release();
    const configHome = vi.mocked(spawnModule.crossSpawn).mock.lastCall?.[2].env?.XDG_CONFIG_HOME;
    if (configHome === undefined) throw new Error('Expected the protected OpenCode config home');
    expect(JSON.parse(await readFile(join(configHome, 'opencode/opencode.json'), 'utf8'))).toEqual({ mcp: { other } });
    expect(JSON.parse(await readFile(join(configHome, 'opencode/opencode.jsonc'), 'utf8'))).toEqual({
      mcp: { timeout, servers: { other } },
    });
    expect(await readFile(join(override, 'opencode.json'), 'utf8')).toBe(json);
    expect(await readFile(join(override, 'opencode.jsonc'), 'utf8')).toBe(jsonc);
    const observation = await observe();
    expect(observation.relayServers).toEqual(['probe']);
    expect((await request(observation)).status).toBe(204);
    expect(received).toHaveBeenCalledExactlyOnceWith('Bearer ' + projectToken);
  });

  it('validates reserved headers only when a file-backed relay is authorized', async () => {
    process.env.DIRECT_TOKEN = environmentToken;
    const directRequests = vi.fn();
    const protectedRequests = vi.fn();
    const directUrl = await upstream((message, response) => {
      directRequests(message.headers.authorization);
      response.writeHead(204).end();
    });
    const protectedUrl = await upstream((_message, response) => {
      protectedRequests();
      response.writeHead(204).end();
    });
    await writeFile(join(projectConfig, 'credentials.yaml'), JSON.stringify({
      mcp: { servers: { protected: { MCP_TOKEN: projectToken } } },
    }));
    const assignment = {
      direct: { type: 'http', url: directUrl, headers: { Authorization: 'Bearer ${env:DIRECT_TOKEN}' } },
      protected: { type: 'http', url: protectedUrl, headers: {
        Authorization: 'Bearer ${env:MCP_TOKEN}', Accept: 'application/json',
      } },
    };

    const directOnly = { allowConfigured: false, serverNames: ['direct'] };
    const direct = await acquireConfiguredServers(assignment, directOnly);
    direct.release();
    const observation = await observe();
    expect(observation).toMatchObject({
      configServers: ['direct'], relayServers: [],
      childHasFileValue: false, configHasFileValue: false, shellHasFileValue: false,
    });
    expect((await request(observation)).status).toBe(204);

    const authorizeBoth = { allowConfigured: false, serverNames: ['direct', 'protected'] };
    const rejected = acquireConfiguredServers(assignment, authorizeBoth);
    await expect(rejected).rejects.toThrow(/protected.*reserved header.*accept/);
    await expect(rejected).rejects.not.toThrow(projectToken);

    const reused = await acquireConfiguredServers(assignment, directOnly);
    reused.release();
    expect(reused.client).toBe(direct.client);
    expect(children).toHaveLength(1);
    expect(relayModule.startMcpRelay).not.toHaveBeenCalled();
    expect(directRequests).toHaveBeenCalledExactlyOnceWith('Bearer ' + environmentToken);
    expect(protectedRequests).not.toHaveBeenCalled();
  });

  it('runs the existing local MCP alongside the remote MCP after moving its header to the credentials file', async () => {
    const received = vi.fn();
    const url = await upstream((message, response) => {
      received(message.headers.authorization);
      response.writeHead(204).end();
    });
    const assignment = {
      probe: { type: 'http', url, headers: { Authorization: 'Bearer ${env:MCP_TOKEN}' } },
      local: {
        type: 'stdio', command: process.execPath, env: { LOCAL_MCP_MARKER: 'configured-local-value' }, args: ['--eval', [
          'const prefix = ["fixture", "mcp", "file", ""].join("-");',
          'const exposed = Object.values(process.env).some(value => value.includes(prefix));',
          'process.stdout.write(JSON.stringify({ exposed, marker: process.env.LOCAL_MCP_MARKER }));',
        ].join('\n')],
      },
    };
    const access = { allowConfigured: true };
    process.env.MCP_TOKEN = environmentToken;

    const direct = await acquireConfiguredServers(assignment, access);
    direct.release();
    const before = await observe();
    const localResult = JSON.stringify({ exposed: false, marker: 'configured-local-value' });
    expect(before.localResult).toBe(localResult);
    expect((await request(before)).status).toBe(204);
    expect(received).toHaveBeenCalledExactlyOnceWith('Bearer ' + environmentToken);

    delete process.env.MCP_TOKEN;
    await credentials(projectConfig, { MCP_TOKEN: projectToken });

    const migrated = await acquireConfiguredServers(assignment, access);
    migrated.release();
    const after = await observe();
    expect(after).toMatchObject({
      localResult, relayServers: ['probe'],
      childHasFileValue: false, configHasFileValue: false, shellHasFileValue: false,
    });
    expect((await request(after)).status).toBe(204);
    expect(received.mock.calls).toEqual([['Bearer ' + environmentToken], ['Bearer ' + projectToken]]);
  });

  it('rejects an unsupported OpenCode v2 version before spawning OpenCode or creating a file-backed relay', async () => {
    const received = vi.fn();
    const url = await upstream((_message, response) => { received(); response.end(); });
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    vi.mocked(resolveOpenCodeRuntime).mockResolvedValueOnce({ command: 'fixture-opencode', version: '2.2.6' });

    await expect(acquire(url, { Authorization: 'Bearer ${env:MCP_TOKEN}' }))
      .rejects.toThrow(/require a verified OpenCode version \(2\.0\.18, 2\.2\.5, or 2\.7\.0\)/);
    expect(resolveOpenCodeRuntime).toHaveBeenCalledOnce();
    expect(spawnModule.crossSpawn).not.toHaveBeenCalled();
    expect(relayModule.startMcpRelay).not.toHaveBeenCalled();
    expect(received).not.toHaveBeenCalled();
  });

  it('streams POST bodies without adding a fixed length when the request has none', async () => {
    const received = vi.fn();
    const url = await upstream(async (message, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of message) chunks.push(chunk as Buffer);
      received(message.headers['content-length'], message.headers['transfer-encoding'], Buffer.concat(chunks));
      response.writeHead(204).end();
    });
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const acquired = await acquire(url, { Authorization: 'Bearer ${env:MCP_TOKEN}' });
    acquired.release();
    const observation = await observe();
    const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { cursor: '次' } }));
    const options: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...observation.headers },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(payload.subarray(0, 20));
          controller.enqueue(payload.subarray(20));
          controller.close();
        },
      }),
      duplex: 'half',
      signal: AbortSignal.timeout(3_000),
    };
    expect((await fetch(observation.url, options)).status).toBe(204);
    expect(received.mock.calls).toEqual([[undefined, 'chunked', payload]]);
  });

  it('uses environment, project, and global candidates in order at the configured HTTP destination', async () => {
    const received: (string | undefined)[] = [];
    const url = await upstream((message, response) => {
      received.push(message.headers.authorization);
      response.writeHead(204).end();
    });
    await credentials(getGlobalConfigDir(), { MCP_TOKEN: globalToken });
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const headers = { Authorization: 'Bearer ${env:MCP_TOKEN}' };

    process.env.MCP_TOKEN = environmentToken;
    const fromEnvironment = await acquire(url, headers);
    fromEnvironment.release();
    const environmentConnection = await observe();
    expect(environmentConnection.url).toBe(url);
    expect((await request(environmentConnection)).status).toBe(204);

    delete process.env.MCP_TOKEN;
    const fromProject = await acquire(url, headers);
    fromProject.release();
    expect((await request(await observe())).status).toBe(204);

    await credentials(projectConfig, { OTHER_KEY: 'fixture-unrelated' });
    const fromGlobal = await acquire(url, headers);
    fromGlobal.release();
    expect((await request(await observe())).status).toBe(204);
    expect(received).toEqual([environmentToken, projectToken, globalToken].map((token) => 'Bearer ' + token));
  });

  it('rejects a file reference in a non-credential header before starting OpenCode', async () => {
    const received = vi.fn();
    const url = await upstream((_message, response) => { received(); response.end(); });
    await credentials(projectConfig, { MCP_KEY: globalKey });
    await expect(acquire(url, { 'X-Tenant': '${env:MCP_KEY}' })).rejects.toThrow(/undefined environment variable "MCP_KEY"/);
    expect(children).toHaveLength(0);
    expect(received).not.toHaveBeenCalled();
  });

  it('keeps reference-like interpolation output literal when relaying file-backed headers', async () => {
    const received: (string | string[] | undefined)[] = [];
    const url = await upstream((message, response) => {
      received.push(message.headers['x-tenant']);
      response.writeHead(204).end();
    });
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    process.env.MCP_LABEL = '${env:MCP_TOKEN}';
    const acquired = await acquire(url, { Authorization: 'Bearer ${MCP_TOKEN}', 'X-Tenant': '${MCP_LABEL}' });
    acquired.release();
    const observation = await observe();
    expect.soft(observation.url).not.toBe(url);
    expect((await request(observation)).status).toBe(204);
    expect(received).toEqual(['${env:MCP_TOKEN}']);
  });

  it.each(['sse', 'unsupported URL'] as const)('refuses %s before starting OpenCode without disclosing the file value', async (kind) => {
    const received = vi.fn();
    const url = await upstream((_message, response) => { received(); response.end(); });
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const headers = { Authorization: 'Bearer ${env:MCP_TOKEN}' };
    const run = acquire(kind === 'sse' ? url : url.replace(/^http:/, 'ftp:'), headers, { type: kind === 'sse' ? 'sse' : 'http' });
    const failure: unknown = await run.then((acquired) => {
      acquired.release();
      return undefined;
    }, (error: unknown) => error);
    expect.soft(children.length).toBe(0);
    expect(received).not.toHaveBeenCalled();
    if (!(failure instanceof Error)) throw new Error('Expected rejection of the unsupported MCP configuration');
    expect(failure.message).toMatch(/probe/);
    expect(failure.message).toMatch(kind === 'sse' ? /sse/i : /url|http|protocol|scheme/i);
    expect(failure.message).not.toContain(projectToken);
  });

  it('redacts startup diagnostics, releases protected resources, and can retry after failure', async () => {
    const url = await upstream((_message, response) => response.writeHead(204).end());
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const override = join(home, 'override');
    await mkdir(override);
    await writeFile(join(override, 'opencode.json'), JSON.stringify({ model: 'fixture-provider/model' }));
    process.env.OPENCODE_CONFIG_DIR = override;
    const headers = { Authorization: 'Bearer ${env:MCP_TOKEN}' };
    startupFailure = 'fixture startup failed with ' + projectToken;
    const run = acquire(url, headers);
    await expect(run).rejects.toThrow(/fixture startup failed with/);
    await expect(run).rejects.not.toThrow(projectToken);
    const failedConfigHome = vi.mocked(spawnModule.crossSpawn).mock.lastCall?.[2].env?.XDG_CONFIG_HOME;
    if (failedConfigHome === undefined) throw new Error('Expected the failed startup to use a protected config home');
    await expect(stat(failedConfigHome)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(failedStartupRelayUrl).toBeDefined();
    expect(failedStartupRelayUrl).not.toBe(url);
    await expect(fetch(failedStartupRelayUrl!, { signal: AbortSignal.timeout(3_000) }))
      .rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });

    startupFailure = undefined;
    const retried = await acquire(url, headers);
    retried.release();
    expect((await request(await observe())).status).toBe(204);
  });

  it.each(['Accept', 'Content-Type', 'Mcp-Session-Id', 'Mcp-Protocol-Version', 'Last-Event-ID', 'Content-Length'])(
    'rejects a configured %s before starting OpenCode',
    async (header) => {
      const received = vi.fn();
      const url = await upstream((_message, response) => { received(); response.end(); });
      await credentials(projectConfig, { MCP_TOKEN: projectToken });
      process.env.MCP_RESERVED_VALUE = '46';
      const startup = acquire(url, { Authorization: 'Bearer ${env:MCP_TOKEN}', [header]: '${env:MCP_RESERVED_VALUE}' });
      await expect(startup).rejects.toThrow(`reserved header "${header.toLowerCase()}"`);
      expect(children).toHaveLength(0);
      expect(received).not.toHaveBeenCalled();
    },
  );

  it('rejects an invalid effective environment header before starting OpenCode', async () => {
    const received = vi.fn((_header: string | string[] | undefined) => undefined);
    const url = await upstream((message, response) => {
      received(message.headers['x-provider-key']);
      response.writeHead(204).end();
    });
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const headers = { Authorization: 'Bearer ${env:MCP_TOKEN}', 'X-Provider-Key': '${env:MCP_LIVE_KEY}' };
    const badValue = 'fixture-invalid-header\nsecond-line';
    const startup = withExecutionEnvironment({ MCP_LIVE_KEY: badValue }, () => acquire(url, headers));
    await expect(startup).rejects.toThrow(/probe.*invalid header value/);
    await expect(startup).rejects.not.toThrow('fixture-invalid-header');
    await expect(startup).rejects.not.toThrow('second-line');
    await expect(startup).rejects.not.toThrow(projectToken);
    expect(children).toHaveLength(0);
    expect(received).not.toHaveBeenCalled();

    const valid = await withExecutionEnvironment({ MCP_LIVE_KEY: environmentToken }, () => acquire(url, headers));
    valid.release();
    expect((await request(await observe())).status).toBe(204);
    expect(children).toHaveLength(1);
    expect(received.mock.calls).toEqual([[environmentToken]]);
  });

  it.each(['GET', 'POST'] as const)('delivers %s SSE headers before the upstream sends the first event', async (method) => {
    const received = vi.fn();
    const upstreamClosed = vi.fn();
    const contentType = 'Text/Event-Stream; charset=utf-8';
    let sendFirstEvent: (() => void) | undefined;
    const url = await upstream((message, response) => {
      received(message.method, message.headers);
      response.once('close', upstreamClosed);
      response.writeHead(200, { 'Content-Type': contentType });
      sendFirstEvent = () => response.write('event: message\ndata: fixture-event\n\n');
      response.flushHeaders();
    });
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const acquired = await acquire(url, { Authorization: 'Bearer ${env:MCP_TOKEN}' });
    acquired.release();
    const observation = await observe();
    expect.soft(observation.url).not.toBe(url);
    const protocolHeaders = {
      accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
      'mcp-session-id': `fixture-session-${method}`,
      'mcp-protocol-version': '2025-11-25',
      ...(method === 'GET' ? { 'last-event-id': 'fixture-resume' } : { 'content-type': 'application/json' }),
    };
    const response = await fetch(observation.url, {
      method,
      headers: { ...protocolHeaders, ...observation.headers },
      body: method === 'POST' ? toolsListRequest : undefined,
      signal: AbortSignal.timeout(3_000),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(contentType);
    expect(received).toHaveBeenCalledExactlyOnceWith(method, expect.objectContaining({
      ...protocolHeaders,
      authorization: 'Bearer ' + projectToken,
    }));
    if (sendFirstEvent === undefined) throw new Error('The upstream did not receive the request');
    sendFirstEvent();
    if (response.body === null) throw new Error('Missing fixture event stream');
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    try {
      let event = '';
      while (!event.includes('\n\n')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('The stream closed before sending the event');
        event += chunk.value;
      }
      expect(event).toBe('event: message\ndata: fixture-event\n\n');
      expect(upstreamClosed).not.toHaveBeenCalled();
      acquired.invalidate(new Error('fixture OpenCode invalidation'));
      await vi.waitFor(() => expect(upstreamClosed).toHaveBeenCalledOnce());
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  });

  it('blocks redirects away from the configured HTTP destination', async () => {
    const redirected = vi.fn();
    const received: (string | undefined)[] = [];
    const elsewhere = await upstream((_message, response) => { redirected(); response.writeHead(204).end(); });
    const url = await upstream((message, response) => {
      received.push(message.headers.authorization);
      response.writeHead(307, { Location: elsewhere }).end();
    });
    await credentials(projectConfig, { MCP_TOKEN: projectToken });
    const acquired = await acquire(url, { Authorization: 'Bearer ${env:MCP_TOKEN}' });
    acquired.release();
    const response = await request(await observe());
    await response.body?.cancel();
    expect(received).toEqual(['Bearer ' + projectToken]);
    expect(redirected).not.toHaveBeenCalled();
  });
});
