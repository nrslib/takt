import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpSectionSchema } from '../infra/config/runtime-provider/mcp-schema.js';
import { resolveMcpAssignment } from '../infra/config/runtime-provider/mcp-assignment.js';
import { createOpenCodeMcpAdapter } from '../infra/providers/mcp/opencode.js';
import { acquireOpenCodeClient, resetSharedServerPool } from '../infra/opencode/server-pool.js';
import { readOpenCodeModelContextWindow } from '../infra/opencode/model-context-window.js';
import { startOpenCodeServer } from '../infra/opencode/server-process.js';
import type { ManagedOpenCodeTransport } from '../infra/opencode/transport.js';
import { withExecutionEnvironment } from '../shared/utils/execution-env.js';
import { buildChildProcessEnv } from '../shared/utils/child-process-env.js';
import { DebugLogger } from '../shared/utils/debug.js';

const temporaryDirectories: string[] = [];

vi.mock('../infra/opencode/runtime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../infra/opencode/runtime.js')>();
  return {
    ...actual,
    resolveOpenCodeRuntime: vi.fn(async () => ({
      ...actual.openCodeRuntimeSelection(),
      version: '2.0.0',
    })),
  };
});

vi.mock('../infra/opencode/server-process.js', () => ({ startOpenCodeServer: vi.fn() }));

function transport(): ManagedOpenCodeTransport {
  return {
    sdkState: { directory: '/test/managed/opencode', stale: false },
    session: {
      create: vi.fn(), get: vi.fn(), messages: vi.fn(), promptAsync: vi.fn(),
      abort: vi.fn(), summarize: vi.fn(),
    },
    event: { subscribe: vi.fn() },
    permission: { reply: vi.fn() },
    question: { reply: vi.fn(), reject: vi.fn() },
  };
}

async function prepareServer(server: Record<string, unknown>) {
  const section = McpSectionSchema.parse({
    servers: { datadog: server },
    defaults: { servers: ['datadog'] },
  });
  const servers = resolveMcpAssignment(section, {
    persona: 'coder', tags: [], stepQualifiedName: 'default/implement',
    isWorkflowCallNode: false, isInternalAgent: false,
  });
  return createOpenCodeMcpAdapter().prepare(servers, {
    cwd: '/test/project', abortSignal: new AbortController().signal,
  });
}

function prepare(headers: Record<string, string>) {
  return prepareServer({ type: 'http', url: 'https://example.com/mcp', headers });
}

describe('OpenCode MCP pool identity', () => {
  beforeEach(() => {
    vi.stubEnv('TAKT_OPENCODE_PATH', 'opencode-test');
    vi.stubEnv('PROJECT_A_TOKEN', 'synthetic-project-a');
    vi.stubEnv('PROJECT_B_TOKEN', 'synthetic-project-b');
    vi.mocked(startOpenCodeServer).mockImplementation(async () => ({
      client: transport(), close: vi.fn(async () => {}), onError: () => () => {},
    }));
  });

  afterEach(() => {
    resetSharedServerPool();
    for (const directory of temporaryDirectories) {
      rmSync(directory, { recursive: true, force: true });
    }
    temporaryDirectories.length = 0;
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  it('separates shared processes across account changes and removal without serializing credentials', async () => {
    const selected: Array<string | undefined> = [];
    vi.mocked(startOpenCodeServer).mockImplementation(async (options) => {
      selected.push(buildChildProcessEnv().GH_TOKEN);
      expect(JSON.stringify(options.config)).not.toContain('fixture-account-');
      return { client: transport(), close: vi.fn(async () => {}), onError: () => () => {} };
    });
    const acquire = (token?: string) => withExecutionEnvironment(token === undefined ? {} : { GH_TOKEN: token },
      () => acquireOpenCodeClient('opencode/model', undefined, undefined, undefined, 'same-session'));
    const a = await acquire('fixture-account-a'); a.release();
    const b = await acquire('fixture-account-b'); b.release();
    const unassigned = await acquire(); unassigned.release();
    const aAgain = await acquire('fixture-account-a'); aAgain.release();
    expect(b.client).not.toBe(a.client); expect(unassigned.client).not.toBe(b.client);
    expect(unassigned.client).not.toBe(a.client); expect(aAgain.client).toBe(a.client);
    expect(selected).toEqual(['fixture-account-a', 'fixture-account-b', process.env.GH_TOKEN]);
    expect(startOpenCodeServer).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['PROJECT_A_TOKEN', true],
    ['PROJECT_B_TOKEN', false],
  ] as const)('selects %s after releasing A (reuse=%s)', async (reference, reuse) => {
    const preparedA = await prepare({ Authorization: 'Bearer ${env:PROJECT_A_TOKEN}' });
    const preparedB = await prepare({ Authorization: `Bearer \${env:${reference}}` });
    try {
      const a = await acquireOpenCodeClient('opencode/model', undefined, undefined, undefined, undefined, preparedA);
      a.release();
      const b = await acquireOpenCodeClient('opencode/model', undefined, undefined, undefined, undefined, preparedB);
      try {
        expect(b.client === a.client).toBe(reuse);
        expect(startOpenCodeServer).toHaveBeenCalledTimes(reuse ? 1 : 2);
        const startup = vi.mocked(startOpenCodeServer).mock.calls.at(-1)![0];
        const mcp = startup.config.mcp as Record<string, unknown>;
        const servers = mcp.servers as Record<string, unknown>;
        expect(servers.datadog).toMatchObject({
          type: 'remote', url: 'https://example.com/mcp',
          headers: { Authorization: `Bearer {env:${reference}}` },
        });
      } finally { b.release(); }
    } finally {
      await preparedA.dispose();
      await preparedB.dispose();
    }
  });

  it.each([
    ['same headers in reverse order', { 'X-Tenant': 'tenant-a', Authorization: 'Bearer ${env:PROJECT_A_TOKEN}' }, true],
    ['different fixed tenant', { Authorization: 'Bearer ${env:PROJECT_A_TOKEN}', 'X-Tenant': 'tenant-b' }, false],
    ['different reference prefix', { Authorization: 'Token ${env:PROJECT_A_TOKEN}', 'X-Tenant': 'tenant-a' }, false],
    ['different reference position', { Authorization: '${env:PROJECT_A_TOKEN} Bearer', 'X-Tenant': 'tenant-a' }, false],
  ] as const)('applies %s after releasing A', async (_name, headers, reuse) => {
    const preparedA = await prepare({ Authorization: 'Bearer ${env:PROJECT_A_TOKEN}', 'X-Tenant': 'tenant-a' });
    const preparedB = await prepare(headers);
    try {
      const a = await acquireOpenCodeClient('opencode/model', undefined, undefined, undefined, undefined, preparedA);
      a.release();
      const b = await acquireOpenCodeClient('opencode/model', undefined, undefined, undefined, undefined, preparedB);
      try {
        expect(b.client === a.client).toBe(reuse);
        expect(startOpenCodeServer).toHaveBeenCalledTimes(reuse ? 1 : 2);
        const startup = vi.mocked(startOpenCodeServer).mock.calls.at(-1)![0];
        const mcp = startup.config.mcp as Record<string, unknown>;
        const servers = mcp.servers as Record<string, unknown>;
        expect(servers.datadog).toMatchObject(preparedB.serverConfig!.datadog!);
        expect(preparedB.identity).not.toContain('tenant-');
        expect(preparedB.identity).not.toContain('synthetic-project-a');
      } finally { b.release(); }
    } finally { await preparedA.dispose(); await preparedB.dispose(); }
  });

  it('uses a separate shared server for each external context allowlist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'takt-opencode-pool-identity-'));
    temporaryDirectories.push(root);
    const contextA = join(root, 'context-a');
    const contextB = join(root, 'context-b');
    mkdirSync(contextA);
    mkdirSync(contextB);
    const canonicalContextA = realpathSync(contextA);
    const canonicalContextB = realpathSync(contextB);
    const a = await acquireOpenCodeClient(
      'opencode/model', undefined, undefined, undefined, undefined, undefined, false, undefined, [contextA],
    );
    a.release();
    const b = await acquireOpenCodeClient(
      'opencode/model', undefined, undefined, undefined, undefined, undefined, false, undefined, [contextB],
    );

    try {
      expect(b.client).not.toBe(a.client);
      expect(startOpenCodeServer).toHaveBeenCalledTimes(2);
      const firstConfig = vi.mocked(startOpenCodeServer).mock.calls[0]![0].config;
      const secondConfig = vi.mocked(startOpenCodeServer).mock.calls[1]![0].config;
      expect(firstConfig.permissions).toContainEqual({
        action: 'external_directory', resource: join(canonicalContextA, '*'), effect: 'allow',
      });
      expect(secondConfig.permissions).toContainEqual({
        action: 'external_directory', resource: join(canonicalContextB, '*'), effect: 'allow',
      });
    } finally {
      b.release();
    }
  });

  it.each(['argument', 'environment', 'url'] as const)('shares only matching connection settings for an authentication %s', async (field) => {
    const first = 'fixture-connection-a';
    const second = 'fixture-connection-b';
    const debug = vi.spyOn(DebugLogger.prototype, 'writeLog').mockImplementation(() => {});
    const server = (value: string) => {
      switch (field) {
        case 'argument': return { command: 'fixture-command', args: ['--token', value] };
        case 'environment': return { command: 'fixture-command', env: { API_TOKEN: value } };
        case 'url': return { type: 'http', url: `https://example.invalid/mcp?api_key=${value}` };
      }
    };
    const preparedA = await prepareServer(server(first));
    const preparedB = await prepareServer(server(second));
    const sameAsB = await prepareServer(server(second));
    const acquire = (prepared: typeof preparedA) =>
      acquireOpenCodeClient('opencode/model', undefined, undefined, undefined, undefined, prepared);
    try {
      const a = await acquire(preparedA);
      a.release();
      const b = await acquire(preparedB);
      b.release();
      const reused = await acquire(sameAsB);
      reused.release();

      expect(b.client === a.client).toBe(false);
      expect(reused.client === b.client).toBe(true);
      expect(startOpenCodeServer).toHaveBeenCalledTimes(2);
      const startup = vi.mocked(startOpenCodeServer).mock.calls.at(-1)![0];
      const mcp = startup.config.mcp as { servers: Record<string, { command?: string[]; environment?: Record<string, string>; url?: string }> };
      const configured = mcp.servers.datadog!;
      const actual = field === 'argument' ? configured.command?.[2] : field === 'environment'
        ? configured.environment?.API_TOKEN : new URL(configured.url!).searchParams.get('api_key');
      expect(actual === second).toBe(true);
      const publicData = JSON.stringify([preparedA.identity, preparedB.identity, debug.mock.calls]);
      expect(publicData.includes(first) || publicData.includes(second)).toBe(false);
    } finally {
      debug.mockRestore();
      await Promise.all([preparedA.dispose(), preparedB.dispose(), sameAsB.dispose()]);
    }
  });

  it('isolates different context windows while retaining the model and native settings', async () => {
    const a = await acquireOpenCodeClient(
      'opencode/model', undefined, undefined, undefined, 'same-session', undefined, false, undefined, undefined, 300_000,
    );
    a.release();
    const b = await acquireOpenCodeClient(
      'opencode/model', undefined, undefined, undefined, 'same-session', undefined, false, undefined, undefined, 500_000,
    );
    try {
      expect(b.client).not.toBe(a.client);
      expect(startOpenCodeServer).toHaveBeenCalledTimes(2);
      const first = vi.mocked(startOpenCodeServer).mock.calls[0]![0].config;
      const second = vi.mocked(startOpenCodeServer).mock.calls[1]![0].config;
      expect(first).toMatchObject({ model: 'opencode/model', providers: { opencode: { models: { model: { limit: { context: 300_000 } } } } } });
      expect(second).toMatchObject({ model: 'opencode/model', providers: { opencode: { models: { model: { limit: { context: 500_000 } } } } } });
    } finally {
      b.release();
    }
  });

  it('does not start an extra server for auto limits with prepared MCP', async () => {
    const prepared = await prepare({ Authorization: 'Bearer ${env:PROJECT_A_TOKEN}' });
    try {
      expect(await readOpenCodeModelContextWindow({
        cwd: '/test/project', model: 'opencode/model', preparedMcp: prepared,
      })).toBeUndefined();
      expect(startOpenCodeServer).not.toHaveBeenCalled();
      const acquired = await acquireOpenCodeClient(
        'opencode/model', undefined, undefined, undefined, 'same-session', prepared,
      );
      acquired.release();
      expect(startOpenCodeServer).toHaveBeenCalledOnce();
    } finally {
      await prepared.dispose();
    }
  });
});
