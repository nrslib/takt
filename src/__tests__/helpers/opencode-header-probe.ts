import { execFileSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { join, relative, resolve } from 'node:path';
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

const probeTool = { name: 'echo', description: 'Return a fixture result', inputSchema: { type: 'object', properties: {} } };
const fixtureModel = { providerID: 'fixture', model: 'default' };
const expectedTools = ['local_echo', 'protected_echo'];
const expectedResults = ['local-tool-result', 'protected-tool-result'];
const instructionMarker = 'synthetic-directory-instruction-marker';

interface ProbeCompletion {
  messages?: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
}

function respondToProbeCompletion(response: ServerResponse, input: ProbeCompletion): void {
  const results = JSON.stringify(input.messages?.filter(({ role }) => role === 'tool') ?? []);
  const next = expectedResults.findIndex((result) => !results.includes(result));
  const tool = expectedTools[next];
  const offered = input.tools?.map(({ function: definition }) => definition.name) ?? [];
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (delta: object, finish: string | null = null) => response.write(`data: ${JSON.stringify({
    id: 'probe', object: 'chat.completion.chunk', model: fixtureModel.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`);
  if (tool !== undefined && offered.includes(tool)) {
    send({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${tool}`, type: 'function', function: { name: tool, arguments: '{}' } }] });
    send({}, 'tool_calls');
  } else {
    send({ role: 'assistant', content: 'probe-complete' });
    send({}, 'stop');
  }
  response.end('data: [DONE]\n\n');
}

export async function probeOpenCodeHeaders(
  executable: string, tenantSource: 'fixed' | 'legacy', relayMode: 'direct' | 'unapproved' | 'authorized' = 'direct',
  directoryConfig?: { mcp: 'distinct' | 'same-name'; modelSource: 'environment' | 'file' },
) {
  const mixedAssignment = relayMode !== 'direct';
  const authorizeProtected = relayMode === 'authorized';
  const migrateDirectoryCredential = directoryConfig !== undefined;
  const command = resolve(executable);
  const version = execFileSync(command, ['--version'], { encoding: 'utf8', timeout: 10_000 }).trim();
  const temp = resolve('.tmp');
  await mkdir(temp, { recursive: true });
  const root = await mkdtemp(join(temp, 'opencode-header-'));
  const originalEnv = process.env;
  const override = join(root, 'override');
  const directoryOverride = `./${relative(process.cwd(), override)}`;
  const localProbe = join(root, 'local-probe.mjs');
  const localObservation = join(root, 'local-observation.json');
  const fileToken = 'synthetic-file-only-token';
  const children: ChildProcess[] = [];
  const stopOpenCodeServers = async (): Promise<void> => {
    const closed = children.map((child) => child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve() : new Promise<void>((done) => child.once('exit', () => done())));
    resetSharedServerPool();
    await Promise.all(closed);
  };
  const nativeClients: ReturnType<typeof OpenCode.make>[] = [];
  const startups: {
    content: string; args: readonly string[]; output: string; directoryConfig: string | undefined;
    configOverride: boolean; relayInput: boolean; fileValueInEnvironment: boolean;
  }[] = [];
  const received: IncomingHttpHeaders[] = [];
  const protectedHeaders: IncomingHttpHeaders[] = [];
  const completions: ProbeCompletion[] = [];
  let directoryCollisionRequests = 0;
  const mcp = createServer(async (request, response) => {
    if (request.url === '/directory-protected') {
      directoryCollisionRequests++;
      response.writeHead(403).end();
      return;
    }
    if (authorizeProtected && request.url === '/v1/chat/completions' && request.method === 'POST') {
      let body = '';
      for await (const chunk of request) body += String(chunk);
      const input = JSON.parse(body) as ProbeCompletion;
      completions.push(input);
      respondToProbeCompletion(response, input);
      return;
    }
    const protectedRequest = request.url === '/protected';
    if (protectedRequest) {
      protectedHeaders.push(request.headers);
      if (!authorizeProtected || request.headers.authorization !== `Bearer ${fileToken}`) {
        response.writeHead(403).end();
        return;
      }
    }
    if (request.method !== 'POST') { response.writeHead(405).end(); return; }
    if (!protectedRequest) received.push(request.headers);
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const rpc = JSON.parse(body) as { id?: number; method?: string; params?: { protocolVersion?: string } };
    if (rpc.id === undefined) { response.writeHead(202).end(); return; }
    const result = rpc.method === 'initialize'
      ? { protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' } }
      : rpc.method === 'tools/call' && protectedRequest
        ? { content: [{ type: 'text', text: 'protected-tool-result' }] }
        : { tools: protectedRequest ? [probeTool] : [] };
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });
  const spawn = spawnModule.crossSpawn;
  const spy = vi.spyOn(spawnModule, 'crossSpawn').mockImplementation((...args) => {
    const env = args[2].env;
    const relayInput = env?.[TAKT_MCP_RELAY_INPUT] === '1';
    const directoryConfig = migrateDirectoryCredential && relayInput && env?.XDG_CONFIG_HOME !== undefined
      ? readFileSync(join(env.XDG_CONFIG_HOME, 'opencode', 'opencode.jsonc'), 'utf8') : undefined;
    const startup = {
      content: String(env?.OPENCODE_CONFIG_CONTENT), args: args[1], output: '', directoryConfig,
      configOverride: env?.OPENCODE_CONFIG_DIR === process.env.OPENCODE_CONFIG_DIR && mixedAssignment,
      relayInput,
      fileValueInEnvironment: Object.values(env ?? {}).some((value) =>
        value?.includes('synthetic-file') || value?.includes('only-token')),
    };
    startups.push(startup);
    if (authorizeProtected && !migrateDirectoryCredential) {
      const config = JSON.parse(startup.content) as { providers?: Record<string, unknown> };
      const address = mcp.address();
      if (address === null || typeof address === 'string') throw new Error('Missing fixture provider address');
      config.providers = { ...config.providers, [fixtureModel.providerID]: {
        name: 'Fixture',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: 'probe' },
        models: { [fixtureModel.model]: {
          name: 'Fixture', limit: { context: 32768, output: 4096 },
          capabilities: { tools: true, input: ['text'], output: ['text'] },
        } },
      } };
      args[2] = { ...args[2], env: { ...args[2].env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } };
    }
    const child = spawn(...args);
    children.push(child);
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
      ...(mixedAssignment ? { OPENCODE_CONFIG_DIR: migrateDirectoryCredential ? directoryOverride : override } : {}),
      ...(directoryConfig?.modelSource === 'environment' ? { OPENCODE_MODEL: 'fixture/default' } : {}),
      ...(directoryConfig?.modelSource === 'file' ? { FIXTURE_MODEL_PATH: join(override, 'model.txt') } : {}),
      ...(migrateDirectoryCredential ? {
        FIXTURE_LOCAL_PATH: 'local-environment.txt',
        FIXTURE_HOME_PATH: '~/home-environment.txt',
        FIXTURE_ABSOLUTE_PATH: join(root, 'absolute-environment.txt'),
      } : {}),
      MCP_HEADER_ACCESS: 'synthetic-access-fragment.signature-fragment', MCP_HEADER_KEY: 'synthetic-key-fragment',
    };
    if (mixedAssignment) await mkdir(override);
    if (authorizeProtected) {
      if (!migrateDirectoryCredential) {
        await writeFile(join(override, 'opencode.jsonc'), `{/* fixture default */ "model":${JSON.stringify(fixtureModel)},}`);
      }
      await writeFile(localProbe, [
        'import { writeFileSync } from "node:fs";',
        'import { createInterface } from "node:readline";',
        'writeFileSync(process.argv[2], JSON.stringify({',
        '  fileValue: Object.values(process.env).some(value => value.includes("synthetic-file") || value.includes("only-token")),',
        '  fixtureEnvironment: process.env.TAKT_FIXTURE_LOCAL,',
        `  startupAuthorization: Boolean(process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD || process.env.${TAKT_MCP_RELAY_INPUT}),`,
        '}));',
        'for await (const line of createInterface({ input: process.stdin })) {',
        '  const { id, method, params } = JSON.parse(line);',
        '  if (id === undefined) continue;',
        '  const result = method === "initialize"',
        '    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "local-probe", version: "1" } }',
        '    : method === "tools/list" ? { tools: [' + JSON.stringify(probeTool) + '] }',
        '      : { content: [{ type: "text", text: "local-tool-result" }] };',
        '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");',
        '}',
      ].join('\n'));
    }
    await installManagedSdk('opencode', {});
    await new Promise<void>((done) => mcp.listen(0, '127.0.0.1', done));
    const address = mcp.address();
    if (address === null || typeof address === 'string') throw new Error('Missing MCP address');
    if (directoryConfig !== undefined) {
      for (const name of ['product-docs', 'home-docs', 'absolute-docs']) await mkdir(join(root, name));
      await writeFile(join(override, 'local-environment.txt'), 'directory-local-setting');
      await writeFile(join(root, 'home-environment.txt'), 'directory-home-setting');
      await writeFile(join(root, 'absolute-environment.txt'), 'directory-absolute-setting');
      await writeFile(join(override, 'AGENTS.md'), `Use ${instructionMarker} as the fixture marker.\n`);
      if (directoryConfig.modelSource === 'file') await writeFile(join(override, 'model.txt'), ' fixture/default\n');
      await writeFile(join(override, 'opencode.jsonc'), JSON.stringify({
        model: directoryConfig.modelSource === 'file' ? '{file:{env:FIXTURE_MODEL_PATH}}' : '{env:OPENCODE_MODEL}',
        references: {
          docs: { path: '../product-docs', description: 'Product documentation' },
          manual: '../product-docs',
          git: 'fixture/product-docs',
          home: '~/home-docs',
          absolute: join(root, 'absolute-docs'),
        },
        providers: { fixture: {
          name: 'Fixture',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: 'probe' },
          models: { default: {
            name: 'Fixture', limit: { context: 32768, output: 4096 },
            capabilities: { tools: true, input: ['text'], output: ['text'] },
          } },
        } },
        mcp: { servers: {
          local: {
            type: 'local', command: [process.execPath, localProbe, localObservation],
            codemode: false, environment: {
              TAKT_FIXTURE_LOCAL: '{file:{env:FIXTURE_LOCAL_PATH}}|{file:{env:FIXTURE_HOME_PATH}}|{file:{env:FIXTURE_ABSOLUTE_PATH}}',
            },
          },
          ...(directoryConfig.mcp === 'same-name' ? { protected: {
            type: 'remote', url: `http://127.0.0.1:${address.port}/directory-protected`,
            oauth: false, codemode: false,
          } } : {}),
        } },
      }));
    }
    const observations = [];
    let previousClient;
    const directName = mixedAssignment ? 'direct' : 'probe';
    const url = `http://127.0.0.1:${address.port}/mcp`;
    const protectedServers = mixedAssignment ? {
      protected: { type: 'http', url: new URL('/protected', url).href, headers: { Authorization: 'Bearer ${env:FILE_TOKEN}' } },
    } : {};
    const localServers = authorizeProtected && !migrateDirectoryCredential ? {
      local: { type: 'stdio', command: process.execPath, args: [localProbe, localObservation] },
    } : {};
    const requiredServers = authorizeProtected ? [directName, 'protected', 'local'] : [directName];
    const relayAccessArgs: [] | [{ allowConfigured: false; serverNames: string[] }] = mixedAssignment
      ? [{ allowConfigured: false, serverNames: requiredServers }] : [];
    const credentialSources = migrateDirectoryCredential ? ['environment', 'file'] as const : [undefined];
    const projects = [['a', 'tenant-a', false], ['same-a', 'tenant-a', true], ['b', 'tenant-b', false]] as const;
    const attempts = credentialSources.flatMap((source) => projects.map(([project, tenant, reverse]) => ({
      source, project, tenant, reverse,
    })));
    for (const { source, project, tenant, reverse } of attempts) {
      if (source === 'environment') process.env.FILE_TOKEN = fileToken;
      if (source === 'file' && project === 'a') {
        await stopOpenCodeServers();
        await rm(localObservation, { force: true });
        previousClient = undefined;
        delete process.env.FILE_TOKEN;
      }
      const cwd = join(root, project);
      await mkdir(join(cwd, '.takt'), { recursive: true });
      if (mixedAssignment && source !== 'environment') {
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
        ...localServers,
      };
      if (source !== 'file') {
        await writeFile(join(cwd, '.takt/runtime.yaml'), JSON.stringify({ version: 1, mcp: {
          servers: config, defaults: { servers: Object.keys(config) },
        } }));
      }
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
        if (mixedAssignment && source !== 'environment'
          && !getMcpRelayPlans(prepared).some((plan) => plan.name === 'protected')) {
          throw new Error('Missing the file-backed MCP candidate');
        }
        const protectedStart = protectedHeaders.length;
        const acquired = await acquireOpenCodeClient(
          undefined, undefined, undefined, undefined, undefined, prepared,
          undefined, undefined, undefined, undefined, undefined, undefined, ...relayAccessArgs,
        );
        try {
          const start = received.length;
          const session = await acquired.client.session.create({ directory: cwd }, { signal: AbortSignal.timeout(10_000) });
          if (session.data?.id === undefined) throw new Error('OpenCode did not create a session');
          const deadline = Date.now() + 10_000;
          const location = { directory: cwd };
          const client = nativeClients.at(-1)!;
          let connected = false;
          do {
            const status = await client.mcp.list({ location }, { signal: AbortSignal.timeout(10_000) });
            connected = requiredServers.every((name) => status.data.some((entry) => entry.name === name && entry.status.status === 'connected'));
            if (!connected) await delay(50);
          } while (!connected && Date.now() < deadline);
          let resolvedModel;
          let references;
          let instructionObserved;
          let registeredTools: string[] = [];
          let toolResults: string[] = [];
          if (authorizeProtected) {
            const signal = AbortSignal.timeout(20_000);
            resolvedModel = await acquired.client.resolveModel?.({ directory: cwd }, { signal });
            if (resolvedModel === undefined) throw new Error('OpenCode did not resolve a default model');
            if (migrateDirectoryCredential) {
              const result = await client.reference.list({ location }, { signal });
              references = result.data.map(({ name, source, description }) => ({
                name, description,
                source: source.type === 'local' ? { type: source.type, path: relative(root, source.path) }
                  : { type: source.type, repository: source.repository },
              }));
            }
            const completionStart = completions.length;
            await acquired.client.session.promptAsync({
              directory: cwd, sessionID: session.data.id, agent: 'takt', model: resolvedModel,
              parts: [{ type: 'text', text: 'Run both fixture tools' }],
              tools: {}, allowedMcpServers: ['local', 'protected'],
            }, { signal });
            while (true) {
              const sessionCompletions = completions.slice(completionStart);
              const toolRequest = sessionCompletions.find(({ tools }) => tools !== undefined && tools.length > 0);
              registeredTools = toolRequest?.tools?.map(({ function: definition }) => definition.name).sort() ?? [];
              const results = JSON.stringify(sessionCompletions.flatMap(({ messages }) =>
                messages?.filter(({ role }) => role === 'tool').map(({ content }) => content) ?? []));
              toolResults = expectedResults.filter((result) => results.includes(result));
              if (toolResults.length === expectedResults.length || signal.aborted) break;
              await delay(50);
            }
            instructionObserved = completions.slice(completionStart).some(({ messages }) =>
              messages?.some(({ role, content }) => role === 'system' && JSON.stringify(content).includes(instructionMarker)));
          }
          const localEnvironment = migrateDirectoryCredential ? JSON.parse(await readFile(localObservation, 'utf8')) as unknown : undefined;
          observations.push({ tenant, source, connected, reused: previousClient === acquired.client,
            headers: received.slice(start), identity: prepared.identity, resolvedModel, registeredTools, toolResults, references, instructionObserved,
            protectedHeaders: protectedHeaders.slice(protectedStart), localEnvironment,
          });
          previousClient = acquired.client;
        } finally { acquired.release(); }
      } finally { await prepared.dispose(); }
    }
    const localEnvironment = authorizeProtected ? JSON.parse(await readFile(localObservation, 'utf8')) as unknown : undefined;
    return { version, observations, startups, protectedHeaders, localEnvironment, directoryCollisionRequests };
  } finally {
    try { await stopOpenCodeServers(); }
    finally {
      spy.mockRestore();
      process.env = originalEnv;
      mcp.closeAllConnections();
      await new Promise<void>((done) => mcp.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  }
}
