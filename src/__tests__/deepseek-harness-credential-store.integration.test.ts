vi.mock('../infra/managed-providers/preflight.js', () => ({ checkManagedProviders: vi.fn(async () => undefined) }));
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { parse as parseYaml } from 'yaml';
import { decompressSessionFrames } from './helpers/deepseek-session-frames.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDeepSeekTestModules } from './helpers/deepseek-managed-sdk.js';
const managedTestModules = await loadDeepSeekTestModules();
const { DeepSeekHarness } = managedTestModules.sdk;
const realManagedModuleLoads = vi.hoisted(() => vi.fn<(directory: string) => void>());
vi.mock('../infra/deepseek-harness/managed-package.js', async (importOriginal) => {
  const managed = await importOriginal<typeof import('../infra/deepseek-harness/managed-package.js')>();
  return {
    ...managed,
    loadManagedDeepSeekHarnessModules: async () => {
      if (process.env.TAKT_DSH_USE_REAL_MANAGED_LOADER === '1') {
        const modules = await managed.loadManagedDeepSeekHarnessModules();
        realManagedModuleLoads(modules.directory);
        return modules;
      }
      return managedTestModules;
    },
  };
});
import { createAssistantConversationPlan } from '../features/interactive/conversationPlan.js';
import { createConversationSession } from '../features/interactive/conversationSession.js';
import { OptionsBuilder } from '../core/workflow/engine/OptionsBuilder.js';
import { runAgent } from '../agents/runner.js';
import { loadPersonaSessions, resolvePersonaSessionId, updatePersonaSession } from '../infra/config/project/sessionStore.js';
import { getDeepSeekRuntimePaths, hasDeepSeekSessionMarker } from '../infra/deepseek-harness/runtime-state.js';
import {
  getReadyDeepSeekHarnessPackageDirectory,
  installDeepSeekHarness,
} from '../infra/deepseek-harness/managed-package.js';
import type { WorkflowStep } from '../core/models/types.js';
import {
  callDeepSeekHarness,
  closeDeepSeekHarnessProcesses,
} from '../infra/deepseek-harness/index.js';
import { createProviderEventLogger } from '../core/logging/providerEventLogger.js';
import { renderTraceReportFromRecords } from '../features/tasks/execute/traceReport.js';
import type { StreamCallback, StreamEvent } from '../shared/types/provider.js';
import { withProgressNotesGuidance } from '../shared/prompts/progress-notes.js';

const supportedRuntime = (
  (process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64'))
  || (process.platform === 'darwin' && process.arch === 'arm64')
);

const STORE_KEY = 'dummy-store-credential-1487';
const UPDATED_STORE_KEY = 'dummy-updated-credential-1487';
const ENV_KEY = 'dummy-env-credential-1487';
const REQUEST_TIMEOUT_MS = 120_000;
const WATCHER_TIMEOUT_MS = 20_000;
const WATCHER_POLL_INTERVAL_MS = 500;

interface RecordedRequest {
  apiKey: string | undefined;
  toolNames: string[];
  toolResultContainsStoreKey: boolean;
  hasSessionLog: boolean;
  model: unknown;
  system: unknown;
  reasoningEffort: unknown;
  messages: unknown;
}

interface ToolUseIdMismatch {
  index: number;
  expectedSdkToolUseId: string | undefined;
  requestToolUseId: string | undefined;
  requestToolResultId: string | undefined;
}

type MockMode = 'ok' | 'auth-echo' | 'workspace-tools' | 'held-tool' | 'assistant-message-reasoning' | 'assistant-message-text-only';

interface MockEndpoint {
  baseUrl: string;
  requests: RecordedRequest[];
  setMode: (mode: MockMode) => void;
  holdNextResponse: () => { received: Promise<void>; release: () => void };
  close: () => Promise<void>;
}

/** Emit Anthropic-compatible streaming events, optionally requesting a read tool or simulating a provider failure. */
function writeEventStream(
  response: import('node:http').ServerResponse,
  options: { mode: MockMode; readSourcePath?: string; sequence: number; exposeReadTool: boolean },
): void {
  const write = (event: string, data: unknown): void => {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  write('message_start', {
    type: 'message_start',
    message: {
      id: 'credential-store-mock', type: 'message', role: 'assistant', model: 'deepseek-v4-flash',
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 2, output_tokens: 0 },
    },
  });
  const toolActions = [
    { name: 'read', input: { file_path: options.readSourcePath } },
    { name: 'write', input: { file_path: 'generated.ts', content: 'export const value = 1;\n' } },
    { name: 'edit', input: { file_path: 'generated.ts', old_string: 'value = 1', new_string: 'value = 2' } },
    { name: 'bash', input: { command: "printf 'shell-ok' > shell.txt", description: 'Write the bounded shell fixture' } },
  ];
  const action = options.mode === 'held-tool'
    ? { name: 'bash', input: { command: 'node -e "require(\'node:fs\').writeFileSync(\'child.pid\',String(process.pid));setInterval(()=>{},1000)"', description: 'Start the bounded child cleanup fixture' } }
    : options.mode === 'workspace-tools' && options.sequence === 6
      ? toolActions[0]
      : toolActions[options.sequence - 1];
  if (action !== undefined && options.readSourcePath !== undefined && options.exposeReadTool
    && (options.mode === 'workspace-tools' || (options.mode === 'held-tool' && options.sequence === 1))) {
    write('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: `toolu_workspace_${options.sequence}`, name: action.name, input: {} },
    });
    write('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify(action.input),
      },
    });
    write('content_block_stop', { type: 'content_block_stop', index: 0 });
    write('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 2 },
    });
    write('message_stop', { type: 'message_stop' });
    response.end();
    return;
  }
  if (options.mode === 'assistant-message-reasoning') {
    write('content_block_start', {
      type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' },
    });
    write('content_block_delta', {
      type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'local mock reasoning' },
    });
    write('content_block_stop', { type: 'content_block_stop', index: 0 });
    write('content_block_start', {
      type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' },
    });
    write('content_block_delta', {
      type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'confirmed' },
    });
    write('content_block_stop', { type: 'content_block_stop', index: 1 });
  } else {
    write('content_block_start', {
      type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' },
    });
    write('content_block_delta', {
      type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'confirmed' },
    });
    write('content_block_stop', { type: 'content_block_stop', index: 0 });
  }
  write('message_delta', {
    type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 2 },
  });
  write('message_stop', { type: 'message_stop' });
  response.end();
}

/** Start a credential-store mock that records authorization and supports holding/releasing requests for binding tests. */
async function startMockEndpoint(readSourcePath: string): Promise<MockEndpoint> {
  const requests: RecordedRequest[] = [];
  let mode: MockMode = 'ok';
  let hold: { received: () => void; ready: Promise<void> } | undefined;
  let releaseHeld: (() => void) | undefined;
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    request.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const toolNames = tools.flatMap((tool) => (
        tool !== null && typeof tool === 'object' && 'name' in tool && typeof tool.name === 'string'
          ? [tool.name]
          : []
      ));
      const bodyText = JSON.stringify(body);
      const apiKeyHeader = request.headers['x-api-key'];
      const outputConfig = body.output_config;
      requests.push({
        apiKey: Array.isArray(apiKeyHeader) ? apiKeyHeader[0] : apiKeyHeader,
        toolNames,
        toolResultContainsStoreKey: bodyText.includes(STORE_KEY),
        hasSessionLog: Object.hasOwn(body, 'dsh_session_log'),
        model: body.model,
        system: body.system,
        reasoningEffort: outputConfig !== null && typeof outputConfig === 'object' && 'effort' in outputConfig
          ? outputConfig.effort
          : undefined,
        messages: body.messages,
      });
      const sequence = requests.length;
      const currentHold = hold;
      hold = undefined;
      if (currentHold) {
        currentHold.received();
        await currentHold.ready;
      }
      if (mode === 'auth-echo') {
        response.writeHead(401, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: `rejected ${requests[sequence - 1]?.apiKey}` },
        }));
        return;
      }
      writeEventStream(response, {
        mode,
        ...((mode === 'workspace-tools' || mode === 'held-tool') ? { readSourcePath } : {}),
        sequence,
        exposeReadTool: toolNames.includes('read'),
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('mock endpoint did not bind a TCP port');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    setMode: (next) => {
      mode = next;
    },
    holdNextResponse: () => {
      let received!: () => void;
      let release!: () => void;
      const receipt = new Promise<void>((resolve) => { received = resolve; });
      const ready = new Promise<void>((resolve) => { release = resolve; });
      hold = { received, ready };
      releaseHeld = release;
      return { received: receipt, release };
    },
    close: () => new Promise<void>((resolve) => {
      releaseHeld?.();
      server.close(() => resolve());
    }),
  };
}

describe('DeepSeek Harness persisted session inspection', () => {
  it('scans later concatenated Zstd frames instead of just the session header', () => {
    const data = Buffer.concat([
      zstdCompressSync(Buffer.from('{"type":"session/header"}\n')),
      zstdCompressSync(Buffer.from(JSON.stringify({ message: STORE_KEY }) + '\n')),
    ]);
    expect(decompressSessionFrames(data).includes(STORE_KEY)).toBe(true);
  });

  it('rejects an unreadable frame instead of treating it as secret-free', () => {
    expect(() => decompressSessionFrames(Buffer.from('invalid compressed session'))).toThrow();
  });
});

function collectSecretHits(directory: string, secret: string): string[] {
  const hits: string[] = [];
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(entryPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      let data: Buffer = readFileSync(entryPath);
      if (entryPath.endsWith('.zstd')) {
        data = decompressSessionFrames(data);
      }
      if (data.includes(secret)) {
        hits.push(entryPath);
      }
    }
  };
  visit(directory);
  return hits;
}

function findFinalRequestToolUseIdMismatches(messages: unknown, sdkToolUseIds: readonly string[]): ToolUseIdMismatch[] {
  if (!Array.isArray(messages)) {
    throw new Error('final request does not contain a messages array');
  }
  const blocks: unknown[] = messages.flatMap((message: unknown): unknown[] => {
    if (message === null || typeof message !== 'object' || !('content' in message)) {
      return [];
    }
    return Array.isArray(message.content) ? message.content : [];
  });
  const toolUseIds = blocks.flatMap((block: unknown): string[] => (
    block !== null && typeof block === 'object' && 'type' in block && block.type === 'tool_use'
      && 'id' in block && typeof block.id === 'string'
      ? [block.id]
      : []
  ));
  const toolResultIds = blocks.flatMap((block: unknown): string[] => (
    block !== null && typeof block === 'object' && 'type' in block && block.type === 'tool_result'
      && 'tool_use_id' in block && typeof block.tool_use_id === 'string'
      ? [block.tool_use_id]
      : []
  ));
  const length = Math.max(sdkToolUseIds.length, toolUseIds.length, toolResultIds.length);
  const mismatches: ToolUseIdMismatch[] = [];
  for (let index = 0; index < length; index += 1) {
    const expectedSdkToolUseId = sdkToolUseIds[index];
    const requestToolUseId = toolUseIds[index];
    const requestToolResultId = toolResultIds[index];
    if (requestToolUseId !== expectedSdkToolUseId || requestToolResultId !== expectedSdkToolUseId) {
      mismatches.push({ index, expectedSdkToolUseId, requestToolUseId, requestToolResultId });
    }
  }
  return mismatches;
}

describe.skipIf(!supportedRuntime)('DeepSeek Harness credential store integration', () => {
  let root: string;
  let workspace: string;
  let sourceHome: string;
  let dshHome: string;
  let storePath: string;
  let settingsPath: string;
  let endpoint: MockEndpoint;

  async function writeStore(content: string): Promise<void> {
    await writeFile(storePath, content, 'utf8');
    await chmod(storePath, 0o600);
  }

  async function writeSettings(baseUrl: string, reference = 'DEEPSEEK_API_KEY'): Promise<void> {
    await writeFile(settingsPath, [
      'llm-deepseek:',
      `  apiKeyEnv: ${reference}`,
      `  baseURL: ${baseUrl}`,
      '',
    ].join('\n'), 'utf8');
  }

  function expectNoManagedCredentialCopy(): void {
    const managedHome = getDeepSeekRuntimePaths().dshHome;
    expect(existsSync(path.join(managedHome, '.credentials.yaml'))).toBe(false);
  }

  /** Call the provider with fixture defaults and optional session/environment overrides without contacting a real service. */
  async function runTurn(options: {
    prompt?: string;
    sessionId?: string;
    model?: string;
    childProcessEnv?: Readonly<Record<string, string>>;
    onStream?: StreamCallback;
    abortSignal?: AbortSignal;
  } = {}): Promise<Awaited<ReturnType<typeof callDeepSeekHarness>>> {
    return callDeepSeekHarness('live-smoke', options.prompt ?? 'Return ok.', {
      cwd: workspace,
      ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
      ...(options.onStream === undefined ? {} : { onStream: options.onStream }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(options.childProcessEnv === undefined ? {} : { childProcessEnv: options.childProcessEnv }),
      ...(options.model === undefined ? {} : { model: options.model }),
      providerOptions: { baseUrl: endpoint.baseUrl, requestTimeoutMs: REQUEST_TIMEOUT_MS },
    });
  }

  beforeEach(async () => {
    realManagedModuleLoads.mockClear();
    root = await mkdtemp(path.join(os.tmpdir(), 'takt-deepseek-credential-store-'));
    workspace = path.join(root, 'workspace');
    sourceHome = path.join(root, 'source-home');
    const managedRoot = path.join(root, 'config', 'deepseek-harness');
    dshHome = path.join(managedRoot, 'dsh-home');
    storePath = path.join(sourceHome, '.credentials.yaml');
    settingsPath = path.join(sourceHome, 'settings.yaml');
    await mkdir(workspace, { recursive: true });
    await mkdir(sourceHome, { recursive: true });
    await mkdir(dshHome, { recursive: true });
    endpoint = await startMockEndpoint(path.join(workspace, 'source.ts'));
    await writeFile(path.join(workspace, 'source.ts'), 'export const source = true;\n');
    await writeStore(`version: 1\nrefs:\n  DEEPSEEK_API_KEY: ${STORE_KEY}\n`);
    await writeSettings(endpoint.baseUrl);
    vi.stubEnv('TAKT_CONFIG_DIR', path.join(root, 'config'));
    vi.stubEnv('DSH_HOME', sourceHome);
    vi.stubEnv('DEEPSEEK_API_KEY', undefined);
    vi.stubEnv('DEEPSEEK_BASE_URL', undefined);
  });

  afterEach(async () => {
    await closeDeepSeekHarnessProcesses();
    await endpoint?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it('resolves the credential from the source store without reading or changing it', async () => {
    const storeBefore = await readFile(storePath);
    const modeBefore = (await stat(storePath)).mode & 0o777;

    const response = await runTurn();

    const sourceStoreCredentialMatched = endpoint.requests[0]?.apiKey?.includes(STORE_KEY) === true;
    expect(sourceStoreCredentialMatched).toBe(true);
    expect(response.status).toBe('done');
    expect(endpoint.requests).toHaveLength(1);
    expect(response.content).not.toContain(STORE_KEY);
    expect(await readFile(storePath)).toEqual(storeBefore);
    expect((await stat(storePath)).mode & 0o777).toBe(modeBefore);
    expect(existsSync(path.join(dshHome, 'sessions'))).toBe(false);
    expect(existsSync(path.join(dshHome, '.credentials.yaml'))).toBe(false);
  });

  it('reports a final request tool-result ID mismatch against the SDK tool-use ID', () => {
    expect(findFinalRequestToolUseIdMismatches([
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_01' },
          { type: 'tool_result', tool_use_id: 'call_02' },
        ],
      },
    ], ['call_01'])).toEqual([{
      index: 0,
      expectedSdkToolUseId: 'call_01',
      requestToolUseId: 'call_01',
      requestToolResultId: 'call_02',
    }]);
  });

  it.each([false, true])('detects a managed credential copy with redirected config=%s', async (redirected) => {
    const configDir = path.join(root, redirected ? 'redirected-config' : 'config');
    vi.stubEnv('TAKT_CONFIG_DIR', configDir);
    const destination = path.join(configDir, 'deepseek-harness', 'dsh-home');
    await mkdir(destination, { recursive: true });
    expectNoManagedCredentialCopy();
    await writeFile(path.join(destination, '.credentials.yaml'), 'synthetic copied credential fixture');
    expect(() => expectNoManagedCredentialCopy()).toThrow();
  });

  it('executes standard tools and streaming across multiple turns through the installed managed SDK without copying credentials', { timeout: 240_000 }, async () => {
    await installDeepSeekHarness({ npmTimeoutMs: 120_000 });
    const managedDirectory = await getReadyDeepSeekHarnessPackageDirectory();
    expect(managedDirectory.startsWith(`${path.join(root, 'config', 'deepseek-harness')}${path.sep}`)).toBe(true);
    vi.stubEnv('TAKT_DSH_USE_REAL_MANAGED_LOADER', '1');
    endpoint.setMode('workspace-tools');
    const events: StreamEvent[] = [];
    const storeBefore = await readFile(storePath);

    vi.stubEnv('DEEPSEEK_BASE_URL', endpoint.baseUrl);
    const plan = createAssistantConversationPlan(workspace, {
      assistantMode: 'assistant', formalSpec: false, formalSpecComments: false, modelCheckTimeoutSeconds: 30,
      provider: 'deepseek-harness', model: 'deepseek-v4-flash', effort: 'low',
    });
    const session = createConversationSession({
      cwd: workspace, ctx: plan.ctx, strategy: plan.strategy, formalSpec: false,
      modelCheckTimeoutSeconds: 30, outputMode: 'silent', persistSession: false,
      onStream: (event) => events.push(event),
    });
    const response = await session.handleUserMessage({ text: 'Read, write, edit and run the workspace fixture.' });

    expect(realManagedModuleLoads).toHaveBeenCalled();
    expect(realManagedModuleLoads.mock.calls.every(([directory]) => directory === managedDirectory)).toBe(true);
    expect(response.kind).toBe('assistant_response');
    const toolNames = endpoint.requests[0]?.toolNames ?? [];
    expect(toolNames).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash', 'glob', 'grep', 'subagent', 'workflow']));
    expect(endpoint.requests).toHaveLength(5);
    expect(JSON.stringify(endpoint.requests[0]?.messages)).toContain('Read, write, edit and run the workspace fixture.');
    const toolUses = events.filter((event) => event.type === 'tool_use');
    const toolResults = events.filter((event) => event.type === 'tool_result');
    expect(toolUses.map((event) => event.data.tool)).toEqual(['read', 'write', 'edit', 'bash']);
    expect(toolResults.map((event) => event.data.id)).toEqual(toolUses.map((event) => event.data.id));
    const streamToolUseIds = toolUses.map((event) => event.data.id);
    expect(findFinalRequestToolUseIdMismatches(endpoint.requests.at(-1)?.messages, streamToolUseIds)).toEqual([]);
    for (const result of toolResults) {
      const tool = toolUses.find((event) => event.data.id === result.data.id);
      const safeContent = result.data.content
        .replaceAll(STORE_KEY, '[redacted]')
        .replaceAll(UPDATED_STORE_KEY, '[redacted]')
        .replaceAll(ENV_KEY, '[redacted]');
      expect(result.data.isError, `tool result for ${tool?.data.tool} reported an error: ${safeContent}`).toBe(false);
    }
    expect(await readFile(path.join(workspace, 'generated.ts'), 'utf8')).toBe('export const value = 2;\n');
    expect(await readFile(path.join(workspace, 'shell.txt'), 'utf8')).toBe('shell-ok');
    expect(JSON.stringify(response)).not.toContain(STORE_KEY);
    expect(await readFile(storePath)).toEqual(storeBefore);
    expectNoManagedCredentialCopy();

    const liveId = session.getSessionId();
    plan.strategy.permissionMode = 'readonly';
    const refusal = await session.handleUserMessage({ text: 'Reject this unsupported permission request.' });
    expect(refusal.kind).toBe('error');
    expect(endpoint.requests).toHaveLength(5);
    expect(session.getSessionId()).toBe(liveId);
    plan.strategy.permissionMode = undefined;
    const normalTurn = await session.handleUserMessage({ text: 'Continue with native tools.' });
    expect(normalTurn.kind).toBe('assistant_response');
    expect(session.getSessionId()).toBe(liveId);
    expect(endpoint.requests).toHaveLength(7);
    expect(endpoint.requests[5]?.toolNames).toContain('read');
    expect(endpoint.requests.map((request) => request.model)).toEqual(Array(7).fill('deepseek-v4-flash'));
    expect(endpoint.requests.map((request) => request.reasoningEffort)).toEqual(Array(7).fill('low'));
    // 0.3.0-alpha.1 system-prompt assembly trims each section's text before sending it to the endpoint.
    expect(endpoint.requests.map((request) => request.system))
      .toEqual(Array(7).fill(withProgressNotesGuidance(plan.strategy.systemPrompt, 'en').trim()));
    expect(endpoint.requests.every((request) => request.apiKey?.includes(STORE_KEY))).toBe(true);
    expect(endpoint.requests.every((request) => !request.toolResultContainsStoreKey)).toBe(true);
    expect(endpoint.requests.every((request) => !request.hasSessionLog)).toBe(true);
    expect(JSON.stringify(endpoint.requests[6]?.messages)).toContain('Continue with native tools.');
    expect(JSON.stringify(endpoint.requests[6]?.messages)).toContain('export const source = true;');
    expect(events.filter((event) => event.type === 'tool_use')).toHaveLength(5);
    expect(events.filter((event) => event.type === 'tool_result')).toHaveLength(5);
    expect(await readFile(storePath)).toEqual(storeBefore);
    expectNoManagedCredentialCopy();
  });

  it('refuses all report routes through the real agent dispatcher without starting the SDK or contacting the endpoint', async () => {
    const step: WorkflowStep = {
      name: 'report', personaDisplayName: 'Reporter', instruction: 'report', passPreviousResponse: false,
      engineSynthesized: true, provider: 'deepseek-harness', model: 'deepseek-v4-flash',
    };
    const builder = new OptionsBuilder(
      { projectCwd: workspace, provider: 'deepseek-harness', reportFallbackProvider: { provider: 'deepseek-harness', model: 'deepseek-v4-flash' } },
      () => workspace, () => workspace, () => undefined, () => path.join(root, 'reports'),
      () => 'en', () => 'default',
      () => undefined,
      () => 'task',
      () => ({ kind: 'not_a_git_repository' as const }),
    );
    const fallback = builder.buildFallbackReportOptions(step, { cwd: workspace, resolvedProvider: 'opencode' }, {});
    expect(fallback).toBeDefined();
    const start = vi.spyOn(DeepSeekHarness.prototype, 'start');
    for (const options of [
      builder.buildResumeOptions(step, 'old-session', {}),
      builder.buildNewSessionReportOptions(step, {}),
      fallback!,
    ]) {
      const response = await runAgent(undefined, 'Write a tool-free report.', options);
      expect(response.status).toBe('error');
      expect(response.content).toContain('cannot honor allowedTools');
    }
    expect(start).not.toHaveBeenCalled();
    expect(endpoint.requests).toHaveLength(0);
    expect(existsSync(path.join(workspace, 'generated.ts'))).toBe(false);
  });

  it('starts a new interactive SDK session after teardown refusal without restoring or replaying history', async () => {
    vi.stubEnv('DEEPSEEK_BASE_URL', endpoint.baseUrl);
    const plan = createAssistantConversationPlan(workspace, {
      assistantMode: 'assistant', formalSpec: false, formalSpecComments: false,
      modelCheckTimeoutSeconds: 30, provider: 'deepseek-harness', model: 'deepseek-v4-flash',
    });
    const session = createConversationSession({
      cwd: workspace, ctx: plan.ctx, strategy: plan.strategy, formalSpec: false,
      modelCheckTimeoutSeconds: 30, outputMode: 'silent',
    });
    const first = await session.handleUserMessage({ text: 'UNIQUE_OLD_SESSION_HISTORY_SENTINEL' });
    expect(first.kind).toBe('assistant_response');
    const oldId = session.getSessionId();
    expect(oldId).toEqual(expect.any(String));
    expect(resolvePersonaSessionId(loadPersonaSessions(workspace, 'deepseek-harness'), 'interactive', 'deepseek-harness')).toBe(oldId);
    await closeDeepSeekHarnessProcesses();

    const refused = await session.handleUserMessage({ text: 'Do not restore a dead SDK session.' });
    expect(refused).toMatchObject({ kind: 'error', message: expect.stringContaining('next turn will start a new SDK session') });
    expect(session.getSessionId()).toBeUndefined();
    expect(resolvePersonaSessionId(loadPersonaSessions(workspace, 'deepseek-harness'), 'interactive', 'deepseek-harness')).toBeUndefined();
    expect(endpoint.requests).toHaveLength(1);

    const next = await session.handleUserMessage({ text: 'EXPLICIT_NEXT_TURN_FRESH_SESSION' });
    expect(next.kind).toBe('assistant_response');
    expect(session.getSessionId()).toEqual(expect.any(String));
    expect(session.getSessionId()).not.toBe(oldId);
    expect(endpoint.requests).toHaveLength(2);
    expect(JSON.stringify(endpoint.requests[1]?.messages)).toContain('EXPLICIT_NEXT_TURN_FRESH_SESSION');
    expect(JSON.stringify(endpoint.requests[1]?.messages)).not.toContain('UNIQUE_OLD_SESSION_HISTORY_SENTINEL');
  });

  it('refuses an unregistered saved ID before SDK startup and creates a fresh ID only on the next user turn', async () => {
    vi.stubEnv('DEEPSEEK_BASE_URL', endpoint.baseUrl);
    const oldId = 'saved-unregistered-sdk-session';
    updatePersonaSession(workspace, 'interactive', oldId, 'deepseek-harness');
    expect(await hasDeepSeekSessionMarker(oldId)).toBe(false);
    const plan = createAssistantConversationPlan(workspace, {
      assistantMode: 'assistant', formalSpec: false, formalSpecComments: false,
      modelCheckTimeoutSeconds: 30, provider: 'deepseek-harness', model: 'deepseek-v4-flash',
    });
    const session = createConversationSession({
      cwd: workspace, ctx: { ...plan.ctx, sessionId: oldId }, strategy: plan.strategy,
      formalSpec: false, modelCheckTimeoutSeconds: 30, outputMode: 'silent',
    });
    const start = vi.spyOn(DeepSeekHarness.prototype, 'start');
    const refused = await session.handleUserMessage({ text: 'UNREGISTERED_CONTINUATION_MUST_NOT_RUN' });
    expect(refused).toMatchObject({ kind: 'error', message: expect.stringContaining('next turn will start a new SDK session') });
    expect(start).not.toHaveBeenCalled();
    expect(endpoint.requests).toHaveLength(0);
    expect(session.getSessionId()).toBeUndefined();
    expect(resolvePersonaSessionId(loadPersonaSessions(workspace, 'deepseek-harness'), 'interactive', 'deepseek-harness')).toBeUndefined();
    expect(await hasDeepSeekSessionMarker(oldId)).toBe(false);
    const next = await session.handleUserMessage({ text: 'NEXT_USER_TURN_STARTS_WITH_NO_ID' });
    expect(next.kind).toBe('assistant_response');
    expect(new Set(start.mock.contexts).size).toBe(1);
    expect(session.getSessionId()).toEqual(expect.any(String));
    expect(session.getSessionId()).not.toBe(oldId);
    expect(endpoint.requests).toHaveLength(1);
    expect(JSON.stringify(endpoint.requests[0]?.messages)).not.toContain('UNREGISTERED_CONTINUATION_MUST_NOT_RUN');
  });

  it('keeps credential-binding refusal out of interactive fresh-session recovery on repeated turns', async () => {
    vi.stubEnv('DEEPSEEK_BASE_URL', endpoint.baseUrl);
    const plan = createAssistantConversationPlan(workspace, {
      assistantMode: 'assistant', formalSpec: false, formalSpecComments: false,
      modelCheckTimeoutSeconds: 30, provider: 'deepseek-harness', model: 'deepseek-v4-flash',
    });
    const session = createConversationSession({
      cwd: workspace, ctx: plan.ctx, strategy: plan.strategy, formalSpec: false,
      modelCheckTimeoutSeconds: 30, outputMode: 'silent',
    });
    const start = vi.spyOn(DeepSeekHarness.prototype, 'start');
    expect((await session.handleUserMessage({ text: 'Start with the original binding.' })).kind).toBe('assistant_response');
    const startCalls = start.mock.calls.length;
    expect(startCalls).toBeGreaterThan(0);
    const originalId = session.getSessionId();
    const changedKey = 'dummy-changed-binding-credential';
    await writeStore(`version: 1\nrefs:\n  DEEPSEEK_API_KEY: ${STORE_KEY}\n  CUSTOM_DSH_KEY: ${changedKey}\n`);
    await writeSettings(endpoint.baseUrl, 'CUSTOM_DSH_KEY');
    for (const text of ['Reject the new binding.', 'Still refuse; do not start a fresh session.']) {
      const refused = await session.handleUserMessage({ text });
      expect(refused).toMatchObject({ kind: 'error', message: expect.stringContaining('start a new run or session') });
      expect(JSON.stringify(refused)).not.toContain('next turn will start a new SDK session');
      expect(JSON.stringify(refused)).not.toContain(changedKey);
      expect(session.getSessionId()).toBe(originalId);
      expect(resolvePersonaSessionId(loadPersonaSessions(workspace, 'deepseek-harness'), 'interactive', 'deepseek-harness')).toBe(originalId);
      expect(endpoint.requests).toHaveLength(1);
      expect(start).toHaveBeenCalledTimes(startCalls);
    }
    await writeSettings(endpoint.baseUrl);
    expect((await session.handleUserMessage({ text: 'Use the original binding again.' })).kind).toBe('assistant_response');
    expect(session.getSessionId()).toBe(originalId);
    expect(endpoint.requests).toHaveLength(2);
    expect(new Set(start.mock.contexts).size).toBe(1);
  });

  it('terminates a real coding-tool child on abort before allowing another runtime', async () => {
    endpoint.setMode('held-tool');
    const controller = new AbortController();
    const events: StreamEvent[] = [];
    const turn = runTurn({ abortSignal: controller.signal, onStream: (event) => events.push(event) });
    let childPid: number | undefined;
    const childPidPath = path.join(workspace, 'child.pid');
    const childStart = vi.waitFor(async () => {
      childPid = Number(await readFile(childPidPath, 'utf8'));
      expect(childPid).toBeGreaterThan(0);
    }, { timeout: 10_000, interval: 50 }).then(
      () => ({ type: 'child' as const }),
      (error: unknown) => ({ type: 'timeout' as const, error }),
    );
    try {
      const outcome = await Promise.race([
        childStart,
        vi.waitFor(() => {
          const bashToolUse = events.find((event): event is Extract<StreamEvent, { type: 'tool_use' }> => (
            event.type === 'tool_use' && event.data.tool === 'bash'
          ));
          const bashToolResult = bashToolUse === undefined
            ? undefined
            : events.find((event): event is Extract<StreamEvent, { type: 'tool_result' }> => (
              event.type === 'tool_result' && event.data.id === bashToolUse.data.id
            ));
          expect(bashToolResult).toBeDefined();
          return bashToolResult;
        }, { timeout: 10_000, interval: 50 }).then((result) => ({ type: 'tool-result' as const, result })),
      ]);
      if (outcome.type === 'tool-result') {
        const safeResult = JSON.stringify(outcome.result?.data)
          .replaceAll(STORE_KEY, '[redacted]')
          .replaceAll(UPDATED_STORE_KEY, '[redacted]')
          .replaceAll(ENV_KEY, '[redacted]');
        expect(outcome.result?.data.isError, `held bash tool result arrived before child.pid: ${safeResult}`).toBe(false);
        const markerOutcome = await childStart;
        expect(markerOutcome.type).toBe('child');
      } else if (outcome.type === 'timeout') {
        throw outcome.error;
      } else {
        expect(outcome.type, 'the held bash tool returned before creating child.pid').toBe('child');
      }
      controller.abort();
      expect((await turn).status).not.toBe('done');
      // SDK shutdown proves process exit; it does not promise a final tool-result notification.
      await vi.waitFor(() => {
        expect(() => process.kill(childPid!, 0)).toThrow();
      }, { timeout: 5_000, interval: 50 });
      endpoint.setMode('ok');
      expect((await runTurn()).status).toBe('done');
    } finally {
      controller.abort();
      await turn;
      if (childPid !== undefined) {
        try { process.kill(childPid, 'SIGKILL'); } catch { /* Child already exited. */ }
      }
    }
  });

  it('maps real SDK assistant/message reasoning to thinking and text-only content to text', async () => {
    endpoint.setMode('assistant-message-reasoning');
    const reasoningEvents: StreamEvent[] = [];
    const reasoning = await runTurn({ onStream: (event) => reasoningEvents.push(event) });

    expect(reasoning.status).toBe('done');
    expect(reasoningEvents.some((event) => event.type === 'thinking' && event.data.thinking === 'local mock reasoning'))
      .toBe(true);
    expect(reasoningEvents.some((event) => event.type === 'text' && event.data.text === 'confirmed')).toBe(true);

    endpoint.setMode('assistant-message-text-only');
    const textEvents: StreamEvent[] = [];
    const textOnly = await runTurn({ sessionId: reasoning.sessionId!, onStream: (event) => textEvents.push(event) });

    expect(textOnly.status).toBe('done');
    expect(textEvents.some((event) => event.type === 'text' && event.data.text === 'confirmed')).toBe(true);
    expect(textEvents.some((event) => event.type === 'thinking')).toBe(false);
  });

  it('prefers a same-reference launch environment value over the store', async () => {
    const response = await runTurn({ childProcessEnv: { DEEPSEEK_API_KEY: ENV_KEY } });

    expect(response.status).toBe('done');
    expect(endpoint.requests.at(-1)?.apiKey).toContain(ENV_KEY);
    expect(endpoint.requests.at(-1)?.apiKey).not.toContain(STORE_KEY);
  });

  it('keeps other saved references and plugin records available with an explicit launch credential', async () => {
    const otherKey = 'dummy-other-credential-1487';
    const recordKey = 'dummy-plugin-record-1487';
    const marker = path.join(root, 'credential-observation.json');
    const packageDirectory = path.join(root, 'credential-observer-plugin');
    await writeStore([
      'version: 1',
      'refs:',
      `  DEEPSEEK_API_KEY: ${STORE_KEY}`,
      `  OTHER_PLUGIN_KEY: ${otherKey}`,
      'records:',
      '  observer-plugin/default:',
      '    kind: api-key',
      `    key: ${recordKey}`,
      '',
    ].join('\n'));
    const sourceBefore = await readFile(storePath);
    await mkdir(packageDirectory);
    await writeFile(path.join(packageDirectory, 'package.json'), JSON.stringify({
      name: 'local-credential-observer-plugin',
      version: '1.0.0',
      type: 'module',
      main: './index.js',
    }));
    await writeFile(path.join(packageDirectory, 'index.js'), [
      "import { writeFileSync } from 'node:fs';",
      "export const inject = ['credentials'];",
      'export async function apply(ctx, config) {',
      "  const credentials = ctx.get('credentials');",
      "  const other = await credentials.resolve('OTHER_PLUGIN_KEY');",
      "  const record = await credentials.readRecord('observer-plugin/default');",
      '  const records = await credentials.listRecords();',
      '  const patchIndex = process.argv.indexOf(\'--patch\');',
      '  writeFileSync(config.marker, JSON.stringify({',
      '    other, record, records, patchPath: process.argv[patchIndex + 1],',
      '  }), { mode: 0o600 });',
      '}',
    ].join('\n'));

    const response = await callDeepSeekHarness('live-smoke', 'Return ok.', {
      cwd: workspace,
      childProcessEnv: { DEEPSEEK_API_KEY: ENV_KEY },
      providerOptions: {
        baseUrl: endpoint.baseUrl,
        requestTimeoutMs: REQUEST_TIMEOUT_MS,
        plugins: [{ source: `npm:file:${packageDirectory}`, id: 'credential-observer', config: { marker } }],
      },
    });

    expect(response.status).toBe('done');
    expect(endpoint.requests.at(-1)?.apiKey).toBe(ENV_KEY);
    const observation = JSON.parse(await readFile(marker, 'utf8')) as {
      other: { value: string; source: string };
      record: { kind: string; key: string };
      records: Array<{ key: string; kind: string }>;
      patchPath: string;
    };
    expect(observation.other).toEqual({ value: otherKey, source: 'file' });
    expect(observation.record).toEqual({ kind: 'api-key', key: recordKey });
    expect(observation.records).toContainEqual({ key: 'observer-plugin/default', kind: 'api-key' });
    const patchText = await readFile(observation.patchPath, 'utf8');
    const patch = parseYaml(patchText) as Array<{ id?: string; config?: { path?: string; apiKeyEnv?: string } }>;
    expect(patch[0]).toEqual({ id: 'credentials', config: { path: storePath } });
    expect(patch[1]?.config?.apiKeyEnv).toMatch(/^TAKT_DSH_EXPLICIT_[0-9A-F]{32}$/);
    expect(patchText).not.toContain(ENV_KEY);
    expect(existsSync(path.join(path.dirname(observation.patchPath), 'environment-credentials.yaml'))).toBe(false);
    expect((await stat(observation.patchPath)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(observation.patchPath))).mode & 0o777).toBe(0o700);
    expect(await readFile(storePath)).toEqual(sourceBefore);
    expectNoManagedCredentialCopy();
    await closeDeepSeekHarnessProcesses();
    expect(existsSync(path.dirname(observation.patchPath))).toBe(false);
  });

  it.each([false, true])('refuses a credential source mode switch in a live session (explicit first=%s)', async (explicitFirst) => {
    vi.stubEnv('DEEPSEEK_API_KEY', ENV_KEY);
    const storeBefore = await readFile(storePath);
    const environmentFor = (explicit: boolean): Readonly<Record<string, string>> => (
      explicit ? { DEEPSEEK_API_KEY: ENV_KEY } : {}
    );
    const first = await runTurn({ childProcessEnv: environmentFor(explicitFirst) });
    expect(first.status).toBe('done');
    expect(endpoint.requests.at(-1)?.apiKey).toContain(explicitFirst ? ENV_KEY : STORE_KEY);
    expect(endpoint.requests).toHaveLength(1);

    const changed = await runTurn({
      sessionId: first.sessionId!,
      childProcessEnv: environmentFor(!explicitFirst),
    });
    expect(changed.status).toBe('error');
    expect(changed.content).toContain('changed during this session: start a new run or session');
    expect(endpoint.requests).toHaveLength(1);
    expect(changed.content).not.toContain(ENV_KEY);
    expect(changed.content).not.toContain(STORE_KEY);

    const fresh = await runTurn({ childProcessEnv: environmentFor(!explicitFirst) });
    expect(fresh.status).toBe('done');
    expect(endpoint.requests).toHaveLength(2);
    expect(endpoint.requests.at(-1)?.apiKey).toContain(explicitFirst ? STORE_KEY : ENV_KEY);
    expect(await readFile(storePath)).toEqual(storeBefore);
  });

  it('does not substitute a different reference for the selected reference', async () => {
    await writeSettings(endpoint.baseUrl, 'CUSTOM_DSH_KEY');
    const response = await runTurn({ childProcessEnv: { DEEPSEEK_API_KEY: ENV_KEY } });

    expect(response.status).toBe('error');
    expect(endpoint.requests).toHaveLength(0);
    expect(response.content).not.toContain(STORE_KEY);
    expect(response.content).not.toContain(ENV_KEY);
    await expect(readFile(storePath, 'utf8')).resolves.toContain(STORE_KEY);
  });

  it('reflects a store update on a later turn of the same session', async () => {
    const first = await runTurn({ prompt: 'First turn.' });
    expect(first.status).toBe('done');
    expect(endpoint.requests.at(-1)?.apiKey).toContain(STORE_KEY);

    await writeStore(`version: 1\nrefs:\n  DEEPSEEK_API_KEY: ${UPDATED_STORE_KEY}\n`);

    let attempts = 0;
    await vi.waitFor(async () => {
      attempts += 1;
      const turn = await runTurn({ sessionId: first.sessionId!, prompt: `Reload check ${attempts}.` });
      expect(turn.status).toBe('done');
      expect(endpoint.requests.at(-1)?.apiKey).toContain(UPDATED_STORE_KEY);
    }, { timeout: WATCHER_TIMEOUT_MS, interval: WATCHER_POLL_INTERVAL_MS });
  });

  it('refuses a changed credential binding for an active session without another request', async () => {
    const first = await runTurn({ prompt: 'Start with the original binding.' });
    expect(first.status).toBe('done');
    const sessionId = first.sessionId!;
    expect(endpoint.requests).toHaveLength(1);

    await writeSettings(endpoint.baseUrl, 'CUSTOM_DSH_KEY');
    const changed = await runTurn({
      sessionId,
      prompt: 'Do not run with the new binding in the old session.',
      childProcessEnv: { CUSTOM_DSH_KEY: 'dummy-changed-binding-credential' },
    });

    expect(changed).toMatchObject({
      status: 'error',
      sessionId,
      failureCategory: 'credential_binding_changed',
    });
    expect(changed.content).toContain('changed during this session');
    expect(endpoint.requests).toHaveLength(1);
  });

  it('fails a later turn after the store entry is deleted without sending another request', async () => {
    const first = await runTurn({ prompt: 'First turn.' });
    expect(first.status).toBe('done');

    await rm(storePath);

    let turnsAfterDeletion = 0;
    let requestsBeforeFailure: number | undefined;
    let failed: Awaited<ReturnType<typeof callDeepSeekHarness>> | undefined;
    await vi.waitFor(async () => {
      turnsAfterDeletion += 1;
      const requestsBeforeTurn = endpoint.requests.length;
      const turn = await runTurn({ sessionId: first.sessionId!, prompt: `After deletion ${turnsAfterDeletion}.` });
      if (turn.status !== 'done') {
        failed = turn;
        requestsBeforeFailure = requestsBeforeTurn;
      }
      expect(failed).toBeDefined();
    }, { timeout: WATCHER_TIMEOUT_MS, interval: WATCHER_POLL_INTERVAL_MS });

    expect(failed?.content).not.toContain(STORE_KEY);
    // The official runtime may complete one more turn from its last-good credential while its
    // watcher observes the deletion; the turn that fails must not send another request.
    expect(endpoint.requests.length).toBe(requestsBeforeFailure);
  });

  it('reports a malformed store without echoing the document or its path', async () => {
    await writeStore('version: 1\nrefs: [broken\n');
    const response = await runTurn();

    expect(response.status).toBe('error');
    expect(endpoint.requests).toHaveLength(0);
    expect(response.content).not.toContain('broken');
    expect(response.content).not.toContain(storePath);
    expect(response.content).toContain('DSH_HOME');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'fails closed for an unreadable store without changing permissions or sending a request', async () => {
      const before = await readFile(storePath);
      await chmod(storePath, 0o000);
      try {
        const response = await runTurn();
        expect(response.status).toBe('error');
        expect(endpoint.requests).toHaveLength(0);
        expect(response.content).not.toContain(STORE_KEY);
        expect(response.content).not.toContain(storePath);
        expect((await stat(storePath)).mode & 0o777).toBe(0);
      } finally {
        await chmod(storePath, 0o600);
      }
      expect(await readFile(storePath)).toEqual(before);
    },
  );

  it('keeps an in-flight request on its initial credential and reloads for later turns', async () => {
    const held = endpoint.holdNextResponse();
    const pending = runTurn();
    try {
      await Promise.race([
        held.received,
        pending.then(() => { throw new Error('Turn ended before reaching mock endpoint'); }),
      ]);
      await writeStore(`version: 1\nrefs:\n  DEEPSEEK_API_KEY: ${UPDATED_STORE_KEY}\n`);
      expect(endpoint.requests).toHaveLength(1);
      expect(endpoint.requests[0]?.apiKey).toContain(STORE_KEY);
    } finally {
      held.release();
    }
    const first = await pending;
    expect(first.status).toBe('done');
    expect(endpoint.requests).toHaveLength(1);
    await vi.waitFor(async () => {
      expect((await runTurn({ sessionId: first.sessionId! })).status).toBe('done');
      expect(endpoint.requests.at(-1)?.apiKey).toContain(UPDATED_STORE_KEY);
    }, { timeout: WATCHER_TIMEOUT_MS, interval: WATCHER_POLL_INTERVAL_MS });
  });

  it('observes malformed live reload independently from deletion and recovers after repair', async () => {
    const first = await runTurn();
    expect(first.status).toBe('done');
    await writeStore('version: 1\nrefs: [broken\n');
    // Wait past the official watcher's debounce, then observe its last-good policy.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const afterCorruption = await runTurn({ sessionId: first.sessionId! });
    expect(afterCorruption.status).toBe('done');
    expect(endpoint.requests.at(-1)?.apiKey).toContain(STORE_KEY);
    await writeStore(`version: 1\nrefs:\n  DEEPSEEK_API_KEY: ${UPDATED_STORE_KEY}\n`);
    await vi.waitFor(async () => {
      expect((await runTurn({ sessionId: first.sessionId! })).status).toBe('done');
      expect(endpoint.requests.at(-1)?.apiKey).toContain(UPDATED_STORE_KEY);
    }, { timeout: WATCHER_TIMEOUT_MS, interval: WATCHER_POLL_INTERVAL_MS });
  });

  it.each([false, true])('keeps an echoed dummy credential out of TAKT output, session-log uploads and the runtime session store (explicit=%s)', async (explicit) => {
    endpoint.setMode('auth-echo');
    const credential = explicit ? ENV_KEY : STORE_KEY;
    await mkdir(path.join(root, 'reports'));
    const logger = createProviderEventLogger({
      logsDir: path.join(root, 'reports'), sessionId: 'credential-echo', runId: 'credential-echo', enabled: true,
    });
    const events: unknown[] = [];
    const response = await runTurn({
      prompt: 'Trigger the mocked auth rejection.',
      ...(explicit ? { childProcessEnv: { DEEPSEEK_API_KEY: ENV_KEY } } : {}),
      onStream: (event) => {
        events.push(event);
        logger.logEvent({ provider: 'deepseek-harness', providerModel: 'deepseek-v4-flash', step: 'smoke' }, event);
      },
    });

    await closeDeepSeekHarnessProcesses();

    expect(endpoint.requests).toHaveLength(1);
    expect(endpoint.requests[0]?.apiKey).toBe(credential);
    expect(response.status).toBe('error');
    expect(response.content).not.toContain(credential);
    expect(response.content).toMatch(/credential|auth/iu);
    expect(endpoint.requests[0]?.hasSessionLog).toBe(false);
    expect(JSON.stringify(events)).not.toContain(credential);
    expect(await readFile(logger.filepath, 'utf8')).not.toContain(credential);

    const timestamp = '2026-09-24T12:00:00.000Z';
    const report = renderTraceReportFromRecords({
      tracePath: path.join(root, 'reports', 'trace.md'), workflowName: 'smoke', task: 'Credential echo probe',
      runSlug: 'credential-echo', status: 'failed', iterations: 1, endTime: timestamp,
    }, [{
      type: 'step_complete', step: 'smoke', persona: 'worker', iteration: 1,
      status: response.status, content: response.content, instruction: 'Trigger the mocked auth rejection.', timestamp,
    }], [], 'full');
    expect(report).toContain(response.content);
    expect(report).not.toContain(credential);

    const leakedIntoRuntimeStore = collectSecretHits(dshHome, credential);
    expect(
      leakedIntoRuntimeStore,
      'the pinned DeepSeek Harness runtime persisted the echoed dummy credential into its session store',
    ).toEqual([]);
  });
});
