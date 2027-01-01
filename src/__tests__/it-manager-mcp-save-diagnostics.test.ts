import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MANAGER_ASSIGNMENT_ENV } from '../features/manager/assignment.js';
import { createWorkspace, readWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { conversationId } from '../infra/conversations/identity.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { EpicStore } from '../infra/epics/store.js';
import { epicDefinition, epicRecord, epicWorkspaceId } from './helpers/epic-fixtures.js';

const entrypoint = fileURLToPath(new URL('../app/mcp/index.ts', import.meta.url));
const preload = new URL('./helpers/manager-mcp-save-probe.ts', import.meta.url).href;
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;
const reason = 'private reason for this test';
const objective = 'private Epic objective for this test';
const slowSave = 'Daemon storage exclusive attempt=1 outcome=saved lockWaitMs=4000 writeMs=2000';

describe('standalone Manager MCP save diagnostics', () => {
  let root: string;
  let config: string;
  let repositoryA: string;
  let repositoryB: string;
  let epics: EpicStore;
  let logs: string;
  let publications: string;
  let releaseRequest: string;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-manager-mcp-save-')));
    config = join(root, 'config');
    repositoryA = join(root, 'repo-a');
    repositoryB = join(root, 'repo-b');
    for (const cwd of [repositoryA, repositoryB]) {
      mkdirSync(cwd);
      execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
    }
    await createWorkspace({ globalConfigDirectory: config, id: epicWorkspaceId, name: 'Test workspace',
      repositoryDirectories: [repositoryA, repositoryB] });
    epics = new EpicStore(config, epicWorkspaceId);
    logs = join(config, 'daemon-logs');
    publications = join(root, 'workspace-publications');
    releaseRequest = join(root, 'release-assignment-lock');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function readDiagnostics(): string[] {
    if (!existsSync(logs)) return [];
    return readdirSync(logs).filter((file) => file.endsWith('.json')).map((file) => {
      const raw = readFileSync(join(logs, file), 'utf8');
      expect(raw).not.toContain(reason);
      expect(raw).not.toContain(objective);
      const record = JSON.parse(raw) as { message: string; level: string };
      expect(record.level).toBe('info');
      return record.message;
    }).sort();
  }

  async function call<T>(name: string, args: Record<string, unknown>, options: {
    waitMs: number; assignmentLock?: string; failDiagnostic?: true; closeDuringSave?: true;
  }): Promise<{ result: T; stderr: string }> {
    const saveAwaitingEof = options.closeDuringSave ? join(root, 'save-awaiting-eof') : undefined;
    const child = spawn(process.execPath, ['--import', tsx, '--import', preload,
      entrypoint, '--tool-set', 'manager'], {
      cwd: repositoryA, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...getDefaultEnvironment(), TAKT_CONFIG_DIR: config,
        [MANAGER_ASSIGNMENT_ENV]: JSON.stringify({ kind: 'workspace', workspaceId: epicWorkspaceId }),
        TAKT_TEST_WORKSPACE_FILE: join(config, 'workspaces', epicWorkspaceId, 'workspace.json'),
        TAKT_TEST_LOG_DIRECTORY: logs, TAKT_TEST_EPIC_LOCK_WAIT_MS: String(options.waitMs),
        TAKT_TEST_WORKSPACE_PUBLICATIONS: publications, TAKT_TEST_CONTENDED_ASSIGNMENT_LOCK: options.assignmentLock,
        TAKT_TEST_ASSIGNMENT_RELEASE_REQUEST: releaseRequest,
        TAKT_TEST_FAIL_DIAGNOSTIC: options.failDiagnostic ? '1' : undefined,
        TAKT_TEST_SAVE_AWAITING_EOF: saveAwaitingEof,
      },
    });
    const closed = once(child, 'close');
    void closed.catch(() => {});
    const transport = new StdioServerTransport(child.stdout, child.stdin);
    const client = new Client({ name: 'manager-save-diagnostics-test', version: '1' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('close', () => { void transport.close(); });
    const requestOptions = { timeout: 15_000 };
    try {
      await client.connect(transport, requestOptions);
      const pending = client.callTool({ name, arguments: args }, undefined, requestOptions);
      if (saveAwaitingEof !== undefined) {
        const ready = vi.waitFor(() => expect(existsSync(saveAwaitingEof)).toBe(true), { timeout: 10_000 });
        await Promise.race([pending, ready]);
        expect(existsSync(saveAwaitingEof)).toBe(true);
        child.stdin.end();
      }
      const reply = await pending;
      expect(reply.isError, JSON.stringify(reply.content)).toBeUndefined();
      if (saveAwaitingEof === undefined) child.stdin.end();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const status = await Promise.race([closed, new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Manager MCP did not exit after EOF: ${stderr}`)), 5_000);
        })]);
        expect(status, stderr).toEqual([0, null]);
      } finally { clearTimeout(timer); }
      for (const frame of stdout.trim().split('\n')) JSONRPCMessageSchema.parse(JSON.parse(frame));
      const [content] = reply.content as { type: string; text: string }[];
      expect(content?.type).toBe('text');
      return { result: JSON.parse(content!.text) as T, stderr };
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
      await client.close();
    }
  }

  it.each([3_000, 4_000])('reports Epic creation after %i ms of lock wait according to the threshold', async (waitMs) => {
    const { result } = await call<{ epic: { id: string } }>('takt_create_epic',
      { cwd: repositoryA, ...epicDefinition(), objective, reason }, { waitMs });
    const saved = await epics.list();
    expect(saved.totalCount).toBe(1);
    expect(saved.epics[0]).toMatchObject({ id: result.epic.id, revision: 1, objective });
    expect(result.epic).toEqual(saved.epics[0]);
    expect(readDiagnostics()).toEqual(waitMs === 4_000 ? [slowSave] : []);
  });

  it.each([3_000, 4_000])('reports Epic updates after %i ms of lock wait according to the threshold', async (waitMs) => {
    const original = await epics.create(epicRecord());
    const { result } = await call<{ epic: { id: string; revision: number } }>('takt_update_epic_definition',
      { cwd: repositoryA, epicId: original.id, changes: { objective }, reason }, { waitMs });
    const saved = await epics.get(original.id);
    expect(saved).toMatchObject({ id: original.id, revision: 2, objective });
    expect(result.epic).toEqual(saved);
    expect(readDiagnostics()).toEqual(waitMs === 4_000 ? [slowSave] : []);
  });

  async function removeRepository(options: Parameters<typeof call>[2]) {
    const { result, stderr } = await call<{ workspace: { id: string; repositoryDirectories: string[] } }>(
      'takt_remove_workspace_repository', { repositoryDirectory: repositoryB }, options);
    const expected = { id: epicWorkspaceId, repositoryDirectories: [repositoryA] };
    expect(result.workspace).toMatchObject(expected);
    expect(await readWorkspace(config, epicWorkspaceId)).toMatchObject(expected);
    expect(readFileSync(publications, 'utf8')).toBe('published\n');
    return stderr;
  }

  it.each([3_000, 4_000])('reports repository removal after %i ms of outer lock wait according to the threshold', async (waitMs) => {
    await removeRepository({ waitMs });
    expect(readDiagnostics()).toEqual(waitMs === 4_000 ? [slowSave] : []);
  });

  it.each([false, true])('publishes removal once and reports assignment lock retries when contended=%s', async (contended) => {
    const assignmentLock = join(config, 'conversations', 'assignment-locks',
      `${conversationId({ kind: 'repository', repositoryDirectory: repositoryB })}.lock`);
    const release = contended ? await new FileAsyncLock().acquire(assignmentLock,
      { signal: new AbortController().signal, timeoutMs: 5_000 }) : undefined;
    const removing = removeRepository({ waitMs: 0, assignmentLock: contended ? assignmentLock : undefined });
    let releaseResult: Promise<void> | undefined;
    try {
      if (release !== undefined) {
        const requested = vi.waitFor(() => expect(existsSync(releaseRequest)).toBe(true), { timeout: 10_000 });
        await Promise.race([requested, removing]);
        expect(existsSync(releaseRequest)).toBe(true);
        releaseResult = release();
        await releaseResult;
      }
      await removing;
      expect(readDiagnostics()).toEqual(contended ? [
        'Daemon storage file-locks attempt=1 outcome=retry lockWaitMs=30000 writeMs=0',
        'Daemon storage file-locks attempt=2 outcome=saved lockWaitMs=0 writeMs=2000',
      ] : []);
    } finally {
      await (releaseResult ?? release?.());
      await Promise.allSettled([removing]);
    }
  });

  it('reports a diagnostic publication failure on stderr and preserves the MCP response and save', async () => {
    const stderr = await removeRepository({ waitMs: 4_000, failDiagnostic: true });
    expect(stderr).toContain('Injected diagnostic publication failure');
    expect(stderr).toContain('Cannot flush daemon storage diagnostics');
    expect(readDiagnostics()).toEqual([]);
  });

  it('drains diagnostics for a save still in progress at EOF', async () => {
    await removeRepository({ waitMs: 4_000, closeDuringSave: true });
    expect(readDiagnostics()).toEqual([slowSave]);
  });
});
