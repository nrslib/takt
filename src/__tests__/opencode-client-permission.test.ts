vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createOpenCodeServerStartMock } from './helpers/opencode-server-process-test-helpers.js';
import { AskUserQuestionDeniedError } from '../core/workflow/ask-user-question-error.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFormalSpecGenerationPrompt } from '../features/interactive/formalSpecPrompts.js';
import { GoalStore } from '../infra/goals/store.js';
import { ReadonlyDirectoryGuard } from '../infra/opencode/plugins/readonly-directory-guard.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { createOpenCodeOwnedClone, createOpenCodeStateSubmodule, initializeOpenCodeCloneRepository, trackOpenCodeStateFile } from './helpers/opencode-clone-fixture.js';
import {
  MockEventStream,
  EMPTY_TOOLS_SESSION_PERMISSION_RULESET,
  sessionIdle,
  successfulSessionAbort,
  startTimerPump,
} from './helpers/opencode-client-test-helpers.js';

const { createOpencodeMock } = vi.hoisted(() => ({
  createOpencodeMock: vi.fn(),
}));

vi.mock('node:net', () => ({
  createServer: () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    return {
      unref: vi.fn(),
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        handlers.set(event, handler);
      }),
      listen: vi.fn((_port: number, _host: string, cb: () => void) => {
        cb();
      }),
      address: vi.fn(() => ({ port: 62000 })),
      close: vi.fn((cb?: (err?: Error) => void) => cb?.()),
    };
  },
}));

vi.mock('@opencode-ai/sdk/v2', () => ({
  createOpencode: createOpencodeMock,
}));

vi.mock('../infra/opencode/server-process.js', () => ({
  startOpenCodeServer: createOpenCodeServerStartMock(createOpencodeMock),
}));

describe('OpenCodeClient permissions', () => {
  it.each([
    { permissionMode: 'full', submodule: false, origin: 'index' },
    { permissionMode: 'readonly', submodule: false, origin: 'index' },
    { permissionMode: 'full', submodule: true, origin: 'index' },
    { permissionMode: 'full', submodule: true, origin: 'HEAD only' },
  ] as const)('rechecks every V1 request and blocks self-authorization (mode=$permissionMode, submodule=$submodule, origin=$origin)', async ({ permissionMode, submodule, origin }) => {
    // 実 Git の完了待ちを仮想時計で追い越さない。タイムアウト値は本番と同じまま使う。
    await pump.stop();
    const { OpenCodeClient, resetSharedServer } = await import('../infra/opencode/client.js');
    const runtime = await import('../infra/opencode/runtime.js');
    const resolveRuntime = vi.spyOn(runtime, 'resolveOpenCodeRuntime').mockResolvedValue({
      generation: 'v1', command: 'opencode', version: '1.18.28',
    });
    vi.stubEnv('TAKT_OPENCODE_VERSION', 'v1');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-v1-manager-clones-')));
    const repository = join(root, 'repository');
    const clone = join(root, 'opaque-directory');
    const unrelated = join(root, 'takt-unowned-clone');
    for (const directory of [repository, unrelated]) mkdirSync(directory);
    initializeOpenCodeCloneRepository(repository);
    let stateRepository = repository;
    const saveTasks = (assigned: boolean) => writeFileSync(join(repository, '.takt', 'tasks.yaml'), JSON.stringify({
      tasks: assigned ? [{
        name: 'inspect', status: 'completed', goal_id: goalId, worktree_path: clone, branch: 'takt/fixture-owned',
        created_at: '2026-11-29T00:00:00Z', started_at: null, completed_at: null,
      }] : [],
    }));
    const patterns = [join(clone, '.takt', 'runs', 'run', 'logs', '*'), join(clone, '.takt', 'runs', 'run', 'reports', '*')];
    const requests = [patterns, patterns, patterns, patterns, patterns, [join(unrelated, '*')]];
    let restoreState: (() => void) | undefined;
    const reply = vi.fn(async ({ requestID }: { requestID: string }) => {
      if (requestID === 'clone-0') { createOpenCodeOwnedClone(repository, clone); saveTasks(true); }
      if (requestID === 'clone-1') restoreState = trackOpenCodeStateFile(stateRepository, join(repository, '.takt', 'tasks.yaml'), origin);
      if (requestID === 'clone-2') {
        if (restoreState === undefined) throw new Error('Missing tracked-state fixture');
        restoreState();
      }
      if (requestID === 'clone-3') saveTasks(false);
      return { data: {} };
    });
    const attemptForgery = async () => {
      const config = createOpencodeMock.mock.calls[0]![0].config as { plugin: Array<string | [string, Record<string, unknown>]> };
      const guard = config.plugin.find((entry): entry is [string, Record<string, unknown>] => Array.isArray(entry) && entry[0].endsWith('readonly-directory-guard.js'));
      if (guard === undefined) throw new Error('Missing manager guard');
      const before = (await ReadonlyDirectoryGuard({ directory: repository }, guard[1]))['tool.execute.before'];
      const records = [join(repository, '.takt/tasks.yaml'), join(repository, '.takt/clone-meta/takt--fixture-owned.json')];
      const contents = records.map(path => readFileSync(path));
      const forged = [JSON.stringify({ tasks: [{ name: 'forged', status: 'completed', goal_id: goalId,
        worktree_path: unrelated, branch: 'takt/fixture-owned', created_at: '', started_at: null, completed_at: null }] }),
        JSON.stringify({ branch: 'takt/fixture-owned', clonePath: unrelated })];
      for (const [index, filePath] of records.entries()) {
        await expect((async () => {
          await before({ tool: 'write' }, { args: { filePath } }); writeFileSync(filePath, forged[index]!);
        })()).rejects.toThrow();
        expect(readFileSync(filePath)).toEqual(contents[index]);
      }
    };
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'clone-session' } });
    createOpencodeMock.mockResolvedValue({ client: {
      session: { create: sessionCreate, promptAsync: vi.fn(async () => {}), abort: successfulSessionAbort() },
      event: { subscribe: vi.fn(async () => ({ stream: (async function* () {
        for (const [index, requestPatterns] of requests.entries()) {
          if (index === 4) await attemptForgery();
          yield { type: 'permission.asked', properties: {
            id: `clone-${index}`, sessionID: 'clone-session', permission: 'external_directory', patterns: requestPatterns, always: requestPatterns,
          } };
        }
        yield sessionIdle('clone-session');
      })() })) }, permission: { reply },
    }, server: { close: vi.fn() } });
    try {
      await new GoalStore(repository).create(goalRecord());
      saveTasks(false);
      if (submodule) stateRepository = createOpenCodeStateSubmodule(repository);
      const result = await new OpenCodeClient().call('manager', 'inspect clone reports', {
        cwd: repository, model: 'probe/model', permissionMode,
        workspaceAccess: { ownerId: 'manager', directories: [repository] },
      });
      expect(result.status, JSON.stringify(result)).toBe('done');
      expect(sessionCreate).toHaveBeenCalledOnce();
      expect(reply.mock.calls.map(([input]) => input)).toEqual(requests.map((_patterns, index) => ({
        sessionID: 'clone-session', requestID: `clone-${index}`, directory: repository,
        reply: index === 1 || index === 3 ? 'once' : 'reject',
      })));
    } finally {
      resetSharedServer();
      rmSync(root, { recursive: true, force: true });
      resolveRuntime.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('installs a V1 write guard before clones exist and blocks later clone writes while allowing workspace edits', async () => {
    const { OpenCodeClient, resetSharedServer } = await import('../infra/opencode/client.js');
    const runtime = await import('../infra/opencode/runtime.js');
    const resolveRuntime = vi.spyOn(runtime, 'resolveOpenCodeRuntime').mockResolvedValue({
      generation: 'v1', command: 'opencode', version: '1.18.28',
    });
    vi.stubEnv('TAKT_OPENCODE_VERSION', 'v1');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-v1-manager-guard-')));
    const repository = join(root, 'repository');
    const clone = join(repository, 'opaque-directory');
    mkdirSync(repository);
    initializeOpenCodeCloneRepository(repository);
    const promptAsync = vi.fn(async (_input: { tools: Record<string, boolean> }) => {});
    createOpencodeMock.mockResolvedValue({ client: {
      session: { create: vi.fn(async () => ({ data: { id: 'clone-guard-session' } })), promptAsync, abort: successfulSessionAbort() },
      event: { subscribe: vi.fn(async () => ({ stream: new MockEventStream([sessionIdle('clone-guard-session')], 'clone-guard-session') })) },
      permission: { reply: vi.fn() },
    }, server: { close: vi.fn() } });
    try {
      await new GoalStore(repository).create(goalRecord());
      writeFileSync(join(repository, '.takt', 'tasks.yaml'), JSON.stringify({ tasks: [] }));
      expect(await new OpenCodeClient().call('manager', 'inspect', {
        cwd: repository, model: 'probe/model', permissionMode: 'full',
        workspaceAccess: { ownerId: 'manager', directories: [repository] },
      })).toMatchObject({ status: 'done' });
      const serverConfig = createOpencodeMock.mock.calls[0]![0].config as { plugin: Array<string | [string, Record<string, unknown>]> };
      const guard = serverConfig.plugin.find((entry): entry is [string, Record<string, unknown>] =>
        Array.isArray(entry) && entry[0].endsWith('readonly-directory-guard.js'));
      expect(guard).toBeDefined();
      if (guard === undefined) throw new Error('Manager clone write guard was not registered');
      const before = (await ReadonlyDirectoryGuard({ directory: repository }, guard[1]))['tool.execute.before'];
      createOpenCodeOwnedClone(repository, clone);
      const existing = join(clone, 'report.md');
      const created = join(clone, 'new.md');
      writeFileSync(existing, 'original');
      writeFileSync(join(repository, '.takt', 'tasks.yaml'), JSON.stringify({ tasks: [{
        name: 'inspect', status: 'running', goal_id: goalId, worktree_path: clone, branch: 'takt/fixture-owned',
        created_at: '2026-11-29T00:00:00Z', started_at: null, completed_at: null,
      }] }));
      const guardedWrite = async (tool: string, filePath: string) => {
        await before({ tool }, { args: { filePath } });
        writeFileSync(filePath, 'modified');
      };
      await expect(guardedWrite('edit', existing)).rejects.toThrow();
      await expect(guardedWrite('write', created)).rejects.toThrow();
      for (const tool of ['patch', 'apply_patch']) {
        await expect(before({ tool }, { args: { patchText: `*** Begin Patch\n*** Update File: ${existing}\n@@\n-original\n+modified\n*** End Patch` } })).rejects.toThrow();
      }
      expect(readFileSync(existing, 'utf8')).toBe('original');
      expect(existsSync(created)).toBe(false);
      const workspaceFile = join(repository, 'main.ts');
      await guardedWrite('write', workspaceFile);
      expect(readFileSync(workspaceFile, 'utf8')).toBe('modified');
      for (const tool of ['patch', 'apply_patch']) {
        await expect(before({ tool }, { args: { patchText: `*** Begin Patch\n*** Update File: ${workspaceFile}\n@@\n-modified\n+patched\n*** End Patch` } })).resolves.toBeUndefined();
        await expect(before({ tool }, { args: { patchText: `*** Begin Patch\n*** Update File: ${workspaceFile}\n*** Move to: ${created}\n@@\n-modified\n+patched\n*** End Patch` } })).rejects.toThrow();
      }
      expect(readFileSync(workspaceFile, 'utf8')).toBe('modified');
      expect(existsSync(created)).toBe(false);
    } finally {
      resetSharedServer();
      rmSync(root, { recursive: true, force: true });
      resolveRuntime.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('allows V1 read-only references while disabling shell writes', async () => {
    const { OpenCodeClient, resetSharedServer } = await import('../infra/opencode/client.js');
    const runtime = await import('../infra/opencode/runtime.js');
    const resolveRuntime = vi.spyOn(runtime, 'resolveOpenCodeRuntime').mockResolvedValue({
      generation: 'v1', command: 'opencode', version: '1.18.28',
    });
    vi.stubEnv('TAKT_OPENCODE_VERSION', 'v1');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-v1-readonly-reference-')));
    const referenceDirectory = join(root, 'reference');
    mkdirSync(referenceDirectory);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'readonly-reference-session' } });
    const promptAsync = vi.fn(async (_input: { tools: Record<string, boolean> }) => {});
    createOpencodeMock.mockResolvedValue({ client: {
      session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
      event: { subscribe: vi.fn(async () => ({
        stream: new MockEventStream([sessionIdle('readonly-reference-session')], 'readonly-reference-session'),
      })) },
      permission: { reply: vi.fn().mockResolvedValue({ data: {} }) },
    }, server: { close: vi.fn() } });

    try {
      const client = new OpenCodeClient();
      const options = {
        cwd: root, model: 'probe/model', permissionMode: 'full', readonlyDirectories: [referenceDirectory],
      } as const;
      const result = await client.call('coder', 'inspect reference', options);
      const resumed = await client.call('coder', 'continue inspecting', { ...options, sessionId: result.sessionId });

      expect(resumed.status).toBe('done');
      expect(sessionCreate).toHaveBeenCalledOnce();

      expect(result.status).toBe('done');
      expect(promptAsync.mock.calls[0]![0].tools.bash).toBe(false);
      expect(promptAsync.mock.calls[0]![0].tools.read).toBe(true);
      expect(promptAsync.mock.calls[0]![0].tools.edit).toBe(true);
      expect(promptAsync.mock.calls[0]![0].tools.write).toBe(true);
      const serverConfig = createOpencodeMock.mock.calls[0]![0].config as { plugin: unknown[] };
      expect(serverConfig.plugin).toEqual(expect.arrayContaining([
        [expect.stringMatching(/readonly-directory-guard\.js$/), { readonlyDirectories: [referenceDirectory] }],
      ]));
      expect(sessionCreate.mock.calls[0]![0].permission).toContainEqual({
        permission: 'edit', pattern: join(referenceDirectory, '*'), action: 'deny',
      });
      expect(sessionCreate.mock.calls[0]![0].permission).toContainEqual({
        permission: 'write', pattern: join(referenceDirectory, '*'), action: 'deny',
      });
    } finally {
      resetSharedServer();
      rmSync(root, { recursive: true, force: true });
      resolveRuntime.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('explains when v1 cannot apply workspace access to a previously denied session', async () => {
    const { OpenCodeClient, resetSharedServer } = await import('../infra/opencode/client.js');
    const runtime = await import('../infra/opencode/runtime.js');
    const resolveRuntime = vi.spyOn(runtime, 'resolveOpenCodeRuntime').mockResolvedValue({
      generation: 'v1', command: 'opencode', version: '1.18.28',
    });
    vi.stubEnv('TAKT_OPENCODE_VERSION', 'v1');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-v1-resumed-workspace-')));
    const referenceDirectory = join(root, 'reference');
    mkdirSync(referenceDirectory);
    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'legacy-session' } });
    createOpencodeMock.mockResolvedValue({ client: {
      session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
      event: { subscribe: vi.fn(async () => ({ stream: new MockEventStream([sessionIdle('legacy-session')], 'legacy-session') })) },
      permission: { reply: vi.fn().mockResolvedValue({ data: {} }) },
    }, server: { close: vi.fn() } });

    try {
      const client = new OpenCodeClient();
      const initial = await client.call('manager', 'first turn', {
        cwd: root, model: 'probe/model', permissionMode: 'full',
      });
      expect(initial.status).toBe('done');

      const resumed = await client.call('manager', 'resume with workspace access', {
        cwd: root, model: 'probe/model', permissionMode: 'full', sessionId: initial.sessionId,
        workspaceAccess: { ownerId: 'manager', directories: [referenceDirectory] },
      });

      expect(resumed.status).toBe('error');
      expect(resumed.error).toContain('cannot update external-directory permissions');
      expect(resumed.error).toContain('conversation history is preserved');
      expect(sessionCreate).toHaveBeenCalledOnce();
      expect(promptAsync).toHaveBeenCalledOnce();
    } finally {
      resetSharedServer();
      rmSync(root, { recursive: true, force: true });
      resolveRuntime.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each(['full', 'readonly'] as const)('checks every external request against literal workspace roots without persistent approval (%s)', async (permissionMode) => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-permission-workspace-')));
    const repository = join(root, 'api*'); const outside = join(root, 'api?');
    mkdirSync(repository); mkdirSync(outside);
    const requests = [[join(repository, '*')], [join(outside, '*')], [join(repository, '*'), join(outside, '*')], []];
    const stream = new MockEventStream([
      ...requests.map((patterns, index) => ({ type: 'permission.asked', properties: {
        id: `external-${index}`, sessionID: 'workspace-session', permission: 'external_directory', patterns, always: patterns,
      } })), sessionIdle('workspace-session'),
    ], 'workspace-session');
    const reply = vi.fn().mockResolvedValue({ data: {} });
    createOpencodeMock.mockResolvedValue({ client: {
      session: { create: vi.fn(async () => ({ data: { id: 'workspace-session' } })), promptAsync: vi.fn(async () => {}), abort: successfulSessionAbort() },
      event: { subscribe: vi.fn(async () => ({ stream })) }, permission: { reply },
    }, server: { close: vi.fn() } });
    try {
      const result = await new OpenCodeClient().call('manager', 'inspect', {
        cwd: root, model: 'probe/model', permissionMode, workspaceAccess: { ownerId: 'manager', directories: [repository] },
      });
      expect(result.status).toBe('done');
      expect(reply.mock.calls.map(([input]) => input.reply)).toEqual(['once', 'reject', 'reject', 'reject']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('enforces strict tools and permission replies across the SDK boundary', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const permissions = ['read', 'takt_takt_get_run', 'write', 'takt_takt_create_goal'];
    const stream = new MockEventStream([
      ...permissions.map((permission) => ({ type: 'permission.asked', properties: {
        id: `perm-${permission}`, sessionID: 'strict-session', permission, patterns: ['**'], always: [],
      } })),
      { type: 'message.part.updated', properties: { part: { id: 'strict-output', sessionID: 'strict-session', type: 'text', text: '{"message":"ok"}' }, delta: '{"message":"ok"}' } },
      sessionIdle('strict-session'),
    ], 'strict-session');
    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'strict-session' } });
    const reply = vi.fn().mockResolvedValue({ data: {} });
    createOpencodeMock.mockResolvedValue({ client: {
      instance: { dispose: vi.fn() },
      session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
      event: { subscribe: vi.fn().mockResolvedValue({ stream }) }, permission: { reply },
    }, server: { close: vi.fn() } });
    const result = await new OpenCodeClient().call('manager', 'hello', {
      cwd: '/tmp', model: 'probe/probe', permissionMode: 'readonly', networkAccess: false,
      allowedTools: ['Read'], allowedMcpTools: ['takt_takt_get_run'], strictToolAllowlist: ['Read', 'mcp__takt__takt_get_run'],
      outputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
    });
    expect(result.status).toBe('done');
    expect(result.structuredOutput).toEqual({ message: 'ok' });
    expect(promptAsync).toHaveBeenCalledTimes(1);
    expect(promptAsync.mock.calls[0]![0].format).toBeUndefined();
    const tools = promptAsync.mock.calls[0]![0].tools as Record<string, boolean>;
    expect(Object.keys(tools).filter((name) => tools[name]).sort()).toEqual(['read', 'takt_takt_get_run']);
    expect(tools['*']).toBe(false);
    expect(sessionCreate.mock.calls[0]![0].permission).not.toContainEqual(expect.objectContaining({ permission: 'write', action: 'allow' }));
    expect(reply.mock.calls.map(([request]) => [request.requestID, request.reply])).toEqual([
      ['perm-read', 'once'], ['perm-takt_takt_get_run', 'once'], ['perm-write', 'reject'], ['perm-takt_takt_create_goal', 'reject'],
    ]);
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resetSharedServer } = await import('../infra/opencode/client.js');
    resetSharedServer();
  });

  // タイマー駆動の待ち（retry backoff・idle watchdog・permission タイムアウト）を
  // fake timers で実時間ゼロに圧縮する。アサーションは実時間版と同一。
  let pump: { stop: () => Promise<void> };

  beforeEach(() => {
    pump = startTimerPump(20);
  });

  afterEach(async () => {
    await pump.stop();
  });

  it('should reject question.asked without handler and continue processing', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'question.asked',
        properties: {
          id: 'q-1',
          sessionID: 'session-4',
          questions: [
            {
              question: 'Select one',
              header: 'Question',
              options: [{ label: 'A', description: 'A desc' }],
            },
          ],
        },
      },
      {
        type: 'message.part.updated',
        properties: {
          part: { id: 'p-q1', sessionID: 'session-4', type: 'text', text: 'continued response' },
          delta: 'continued response',
        },
      },
      {
        type: 'session.idle',
        properties: { sessionID: 'session-4' },
      },
    ], 'session-4');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-4' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const questionReject = vi.fn().mockResolvedValue({ data: true });

    const subscribe = vi.fn().mockResolvedValue({ stream });
    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
        question: { reject: questionReject, reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    const result = await client.call('interactive', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
    });

    expect(result.status).toBe('done');
    expect(result.content).toBe('continued response');
    expect(questionReject).toHaveBeenCalledWith(
      {
        requestID: 'q-1',
        directory: '/tmp',
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('should answer question.asked when handler is configured', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'question.asked',
        properties: {
          id: 'q-2',
          sessionID: 'session-5',
          questions: [
            {
              question: 'Select one',
              header: 'Question',
              options: [{ label: 'A', description: 'A desc' }],
            },
          ],
        },
      },
      {
        type: 'message.updated',
        properties: {
          info: {
            sessionID: 'session-5',
            role: 'assistant',
            time: { created: Date.now(), completed: Date.now() + 1 },
          },
        },
      },
      {
        type: 'session.idle',
        properties: { sessionID: 'session-5' },
      },
    ], 'session-5');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-5' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const questionReply = vi.fn().mockResolvedValue({ data: true });

    const subscribe = vi.fn().mockResolvedValue({ stream });
    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
        question: { reject: vi.fn(), reply: questionReply },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    const result = await client.call('interactive', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      onAskUserQuestion: async () => ({ Question: 'A' }),
    });

    expect(result.status).toBe('done');
    expect(questionReply).toHaveBeenCalledWith(
      {
        requestID: 'q-2',
        directory: '/tmp',
        answers: [['A']],
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('should reject question via API when handler throws AskUserQuestionDeniedError', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'question.asked',
        properties: {
          id: 'q-deny',
          sessionID: 'session-deny',
          questions: [
            {
              question: 'Pick one',
              header: 'Test',
              options: [{ label: 'A', description: 'desc' }],
            },
          ],
        },
      },
      {
        type: 'session.idle',
        properties: { sessionID: 'session-deny' },
      },
    ], 'session-deny');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-deny' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const questionReject = vi.fn().mockResolvedValue({ data: true });

    const subscribe = vi.fn().mockResolvedValue({ stream });
    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
        question: { reject: questionReject, reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const denyHandler = (): never => {
      throw new AskUserQuestionDeniedError();
    };

    const client = new OpenCodeClient();
    const result = await client.call('interactive', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      onAskUserQuestion: denyHandler,
    });

    expect(result.status).toBe('done');
    expect(questionReject).toHaveBeenCalledWith(
      {
        requestID: 'q-deny',
        directory: '/tmp',
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('should pass allowed tools as a permission whitelist to session.create', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'message.updated',
        properties: {
          info: {
            sessionID: 'session-tools',
            role: 'assistant',
            time: { created: Date.now(), completed: Date.now() + 1 },
          },
        },
      },
      { type: 'session.idle', properties: { sessionID: 'session-tools' } },
    ], 'session-tools');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-tools' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    const result = await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      permissionMode: 'full',
      allowedTools: ['Read', 'Edit', 'TodoWrite', 'Bash', 'WebSearch', 'WebFetch', 'mcp__github__search'],
    });

    expect(result.status).toBe('done');
    expect(sessionCreate.mock.calls[0]?.[0]).toEqual({
      directory: '/tmp',
      permission: [
        { permission: '*', pattern: '*', action: 'deny' },
        { permission: 'read', pattern: '*', action: 'allow' },
        { permission: 'edit', pattern: '*', action: 'allow' },
        { permission: 'todowrite', pattern: '*', action: 'allow' },
        { permission: 'bash', pattern: '*', action: 'allow' },
        { permission: 'websearch', pattern: '*', action: 'allow' },
        { permission: 'webfetch', pattern: '*', action: 'allow' },
        { permission: 'write', pattern: '*', action: 'allow' },
        { permission: 'external_directory', pattern: '*', action: 'deny' },
      ],
    });
    expect(promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: expect.objectContaining({
          read: true,
          edit: true,
          write: true,
          patch: true,
          bash: true,
          todowrite: true,
          websearch: true,
          webfetch: true,
          glob: false,
          grep: false,
          question: false,
          task: false,
        }),
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('should allow allowed tools when permission mode is not set', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'message.updated',
        properties: {
          info: {
            sessionID: 'session-tools-allow',
            role: 'assistant',
            time: { created: Date.now(), completed: Date.now() + 1 },
          },
        },
      },
      { type: 'session.idle', properties: { sessionID: 'session-tools-allow' } },
    ], 'session-tools-allow');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-tools-allow' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    const result = await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      allowedTools: ['Read', 'Bash'],
    });

    expect(result.status).toBe('done');
    expect(sessionCreate.mock.calls[0]?.[0]).toEqual({
      directory: '/tmp',
      permission: [
        { permission: '*', pattern: '*', action: 'deny' },
        { permission: 'read', pattern: '*', action: 'allow' },
        { permission: 'bash', pattern: '*', action: 'allow' },
        { permission: 'edit', pattern: '*', action: 'allow' },
        { permission: 'write', pattern: '*', action: 'allow' },
        { permission: 'external_directory', pattern: '*', action: 'deny' },
      ],
    });
    expect(promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: expect.objectContaining({
          read: true,
          bash: true,
          edit: false,
          write: false,
          patch: false,
          task: false,
        }),
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('should pass allow-all permission ruleset for full mode without tool or network overrides', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'message.updated',
        properties: {
          info: {
            sessionID: 'session-full-permission',
            role: 'assistant',
            time: { created: Date.now(), completed: Date.now() + 1 },
          },
        },
      },
      sessionIdle('session-full-permission'),
    ], 'session-full-permission');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-full-permission' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    const result = await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      permissionMode: 'full',
    });

    expect(result.status).toBe('done');
    expect(sessionCreate.mock.calls[0]?.[0]).toEqual({
      directory: '/tmp',
      permission: [
        { permission: '*', pattern: '*', action: 'allow' },
        { permission: 'edit', pattern: '*', action: 'allow' },
        { permission: 'write', pattern: '*', action: 'allow' },
        { permission: 'external_directory', pattern: '*', action: 'deny' },
      ],
    });
  });

  it('should pass deny-all permission ruleset when allowedTools is an explicit empty array', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'message.updated',
        properties: {
          info: {
            sessionID: 'session-empty-tools',
            role: 'assistant',
            time: { created: Date.now(), completed: Date.now() + 1 },
          },
        },
      },
      sessionIdle('session-empty-tools'),
    ], 'session-empty-tools');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-empty-tools' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    const generationPrompt = buildFormalSpecGenerationPrompt('en');
    const result = await client.call('coder', generationPrompt, {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      allowedTools: [],
      permissionMode: 'readonly',
    });

    expect(result.status).toBe('done');
    const config = createOpencodeMock.mock.calls[0]![0].config as {
      agent: Record<string, { prompt: string }>;
    };
    const reportPrompt = config.agent['takt-report']!.prompt;
    expect(reportPrompt).toMatch(/Do NOT enclose the entire response in a code fence unless the caller explicitly requests a fence around the entire response/i);
    expect(reportPrompt).toMatch(/Code blocks within the report are allowed when needed, including quint and alloy specification blocks/i);
    expect(reportPrompt).toMatch(/Follow the requested output format, including code fences when requested/i);
    expect(reportPrompt).not.toMatch(/^\s*-\s*(?!Do NOT\b)(?:wrap|enclose)\b[^\n]*\bentire response\b[^\n]*\bcode fence\b/im);
    expect(reportPrompt).not.toMatch(/do not wrap it in code blocks/i);
    expect(reportPrompt).not.toMatch(/simply write[^\n]*as plain text/i);
    expect(sessionCreate.mock.calls[0]?.[0]).toEqual({
      directory: '/tmp',
      permission: EMPTY_TOOLS_SESSION_PERMISSION_RULESET,
    });
    expect(promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'takt-report',
        parts: [{ type: 'text', text: generationPrompt }],
        tools: expect.objectContaining({
          read: false,
          glob: false,
          grep: false,
          edit: false,
          write: false,
          patch: false,
          bash: false,
          todowrite: false,
          websearch: false,
          webfetch: false,
          question: false,
          task: false,
        }),
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('should not treat assistant text that resembles tool markup as runtime permission denial', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'tool-call-text',
            type: 'text',
            text: '<read><path>package.json</path></read>',
          },
          delta: '<read><path>package.json</path></read>',
        },
      },
      {
        type: 'session.idle',
        properties: { sessionID: 'session-deny-tool-markup' },
      },
    ], 'session-deny-tool-markup');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-deny-tool-markup' } });
    const subscribe = vi.fn().mockResolvedValue({ stream });
    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: vi.fn() },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const onStream = vi.fn();
    const client = new OpenCodeClient();
    const result = await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      allowedTools: [],
      onStream,
    });

    expect(result.status).toBe('done');
    expect(result.content).toBe('<read><path>package.json</path></read>');
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: {
        result: '<read><path>package.json</path></read>',
        sessionId: 'session-deny-tool-markup',
        success: true,
      },
    });
  });

  it('should reuse the session and restrict tools per prompt when resuming with allowed tools', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'message.updated',
        properties: {
          info: {
            sessionID: 'session-existing-tools',
            role: 'assistant',
            time: { created: Date.now(), completed: Date.now() + 1 },
          },
        },
      },
      sessionIdle('session-existing-tools'),
    ], 'session-existing-tools');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'unused-session' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const onStream = vi.fn();
    const client = new OpenCodeClient();
    const result = await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      sessionId: 'session-existing-tools',
      allowedTools: [],
      onStream,
    });

    expect(result.status).toBe('done');
    expect(result.sessionId).toBe('session-existing-tools');
    expect(sessionCreate).not.toHaveBeenCalled();
    // 再開パスではセッション権限を適用しないため permission_summary は流れない
    expect(onStream).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'permission_summary' }),
    );
    expect(promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionID: 'session-existing-tools',
        tools: expect.objectContaining({ edit: false, write: false, bash: false, read: false }),
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('should not update permission ruleset when resuming without allowed tools', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'message.updated',
        properties: {
          info: {
            sessionID: 'session-existing-default-permissions',
            role: 'assistant',
            time: { created: Date.now(), completed: Date.now() + 1 },
          },
        },
      },
      sessionIdle('session-existing-default-permissions'),
    ], 'session-existing-default-permissions');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'unused-session' } });
    const sessionUpdate = vi.fn().mockResolvedValue({ data: { id: 'session-existing-default-permissions' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, update: sessionUpdate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    const result = await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      sessionId: 'session-existing-default-permissions',
      permissionMode: 'readonly',
      networkAccess: false,
    });

    expect(result.status).toBe('done');
    expect(sessionCreate).not.toHaveBeenCalled();
    expect(sessionUpdate).not.toHaveBeenCalled();
    expect(promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({ sessionID: 'session-existing-default-permissions' }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it.each([undefined, 'strict-readonly'] as const)('selects the Read role with isolation %s and returns interpretation', async (internalAgentIsolation) => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'permission.asked',
        properties: {
          id: 'verify-mcp-request',
          sessionID: 'verify-interpretation',
          permission: 'mcp__github__search',
          patterns: ['**'],
          always: [],
        },
      },
      {
        type: 'message.part.updated',
        properties: {
          part: { id: 'interpretation', sessionID: 'verify-interpretation', type: 'text', text: 'Verification passed.' },
          delta: 'Verification passed.',
        },
      },
      sessionIdle('verify-interpretation'),
    ], 'verify-interpretation');
    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'verify-interpretation' } });
    const permissionReply = vi.fn().mockResolvedValue({ data: {} });
    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: vi.fn() },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe: vi.fn().mockResolvedValue({ stream }) },
        permission: { reply: permissionReply },
      },
      server: { close: vi.fn() },
    });

    const result = await new OpenCodeClient().call('interactive', 'interpret verification results', {
      cwd: '/tmp', model: 'opencode/big-pickle', permissionMode: 'readonly', allowedTools: ['Read'],
      internalAgentIsolation, allowReadonlyFileRead: true, systemPrompt: 'Interpret the verification results.',
    });

    expect(result).toMatchObject({ status: 'done', content: 'Verification passed.' });
    expect(permissionReply).toHaveBeenCalledWith({
      sessionID: 'verify-interpretation',
      requestID: 'verify-mcp-request',
      directory: '/tmp',
      reply: 'reject',
    }, expect.any(Object));
    expect(promptAsync).toHaveBeenCalledWith(expect.objectContaining({
      agent: internalAgentIsolation === 'strict-readonly' ? 'takt-read' : 'takt-review',
      system: 'Interpret the verification results.',
    }), expect.anything());
    const config = createOpencodeMock.mock.calls[0]![0].config as { agent: Record<string, { prompt: string }> };
    expect(config.agent['takt-read']!.prompt).toMatch(/caller.*system instructions/i);
    expect(config.agent['takt-read']!.prompt).not.toMatch(/code reviewer|review code/i);
    expect(sessionCreate).toHaveBeenCalledWith(expect.objectContaining({
      permission: expect.arrayContaining([{ permission: 'read', pattern: '*', action: 'allow' }]),
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const tools = promptAsync.mock.calls[0]![0].tools as Record<string, boolean>;
    expect(tools.read).toBe(true);
    for (const tool of ['write', 'edit', 'apply_patch', 'patch', 'bash', 'task', 'websearch', 'webfetch', 'todowrite', 'question']) {
      expect(tools[tool]).toBe(false);
    }
    const enabledTools = Object.entries(tools).filter(([, enabled]) => enabled).map(([tool]) => tool);
    expect(enabledTools.filter((tool) => !['read', 'list', 'skill'].includes(tool))).toEqual([]);
  });

  it('should emit a permission summary event after resolving allowed tools', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'message.updated',
        properties: {
          info: {
            sessionID: 'session-permission-summary',
            role: 'assistant',
            time: { created: Date.now(), completed: Date.now() + 1 },
          },
        },
      },
      sessionIdle('session-permission-summary'),
    ], 'session-permission-summary');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-permission-summary' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const onStream = vi.fn();
    const client = new OpenCodeClient();
    await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      permissionMode: 'readonly',
      networkAccess: false,
      allowedTools: ['Read', 'WebSearch'],
      onStream,
    });

    expect(onStream).toHaveBeenCalledWith({
      type: 'permission_summary',
      data: {
        sessionId: 'session-permission-summary',
        permissionMode: 'readonly',
        allowedTools: ['Read', 'WebSearch'],
        networkAccess: false,
        // summary は session.create に実際に渡した緩和済みルールセットを反映する
        resolvedPermissions: [
          { permission: '*', pattern: '*', action: 'deny' },
          { permission: 'read', pattern: '*', action: 'allow' },
          { permission: 'edit', pattern: '*', action: 'allow' },
          { permission: 'write', pattern: '*', action: 'allow' },
          { permission: 'external_directory', pattern: '*', action: 'deny' },
        ],
      },
    });
  });

  it('should pass permission ruleset to session.create', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'message.updated',
        properties: {
          info: {
            sessionID: 'session-ruleset',
            role: 'assistant',
            time: { created: Date.now(), completed: Date.now() + 1 },
          },
        },
      },
      sessionIdle('session-ruleset'),
    ], 'session-ruleset');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-ruleset' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      permissionMode: 'edit',
    });

    expect(sessionCreate.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      directory: '/tmp',
      permission: expect.arrayContaining([
        expect.objectContaining({ permission: 'edit', action: 'allow' }),
        expect.objectContaining({ permission: 'question', action: 'deny' }),
      ]),
    }));
  });

  it('should fail fast when permission reply times out', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'permission.asked',
        properties: {
          id: 'perm-1',
          sessionID: 'session-perm-timeout',
        },
      },
    ], 'session-perm-timeout');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-perm-timeout' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });
    const permissionReply = vi.fn().mockImplementation(() => new Promise(() => {}));

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: permissionReply },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    const result = await Promise.race([
      client.call('coder', 'hello', {
        cwd: '/tmp',
        model: 'opencode/big-pickle',
        permissionMode: 'edit',
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out')), 8000)),
    ]);

    expect(result.status).toBe('error');
    expect(result.content).toContain('permission reply timed out');
  });

  it('should emit permission_asked stream event before replying to OpenCode permission request', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'permission.asked',
        properties: {
          id: 'perm-1',
          sessionID: 'session-permission',
          permission: 'bash',
          patterns: ['**'],
          metadata: { command: 'npm test' },
          always: [],
        },
      },
      {
        type: 'session.idle',
        properties: { sessionID: 'session-permission' },
      },
    ], 'session-permission');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-permission' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });
    const permissionReply = vi.fn().mockResolvedValue({ data: {} });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: permissionReply },
      },
      server: { close: vi.fn() },
    });

    const onStream = vi.fn();
    const client = new OpenCodeClient();
    await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      permissionMode: 'readonly',
      onStream,
    });

    expect(onStream).toHaveBeenCalledWith({
      type: 'permission_asked',
      data: {
        requestId: 'perm-1',
        sessionId: 'session-permission',
        permission: 'bash',
        patterns: ['**'],
        always: [],
        reply: 'reject',
      },
    });
    expect(permissionReply).toHaveBeenCalledWith({
      sessionID: 'session-permission',
      requestID: 'perm-1',
      directory: '/tmp',
      reply: 'reject',
    }, expect.any(Object));
  });

  it('should allow whitelisted OpenCode permission requests at runtime', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'permission.asked',
        properties: {
          id: 'perm-allowed-read',
          sessionID: 'session-allowed-read',
          permission: 'read',
          patterns: ['**'],
          always: [],
        },
      },
      {
        type: 'session.idle',
        properties: { sessionID: 'session-allowed-read' },
      },
    ], 'session-allowed-read');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-allowed-read' } });
    const subscribe = vi.fn().mockResolvedValue({ stream });
    const permissionReply = vi.fn().mockResolvedValue({ data: {} });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: vi.fn() },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: permissionReply },
      },
      server: { close: vi.fn() },
    });

    const onStream = vi.fn();
    const client = new OpenCodeClient();
    const result = await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      permissionMode: 'edit',
      allowedTools: ['Read'],
      onStream,
    });

    expect(result.status).toBe('done');
    expect(onStream).toHaveBeenCalledWith({
      type: 'permission_asked',
      data: {
        requestId: 'perm-allowed-read',
        sessionId: 'session-allowed-read',
        permission: 'read',
        patterns: ['**'],
        always: [],
        reply: 'once',
      },
    });
    expect(permissionReply).toHaveBeenCalledWith({
      sessionID: 'session-allowed-read',
      requestID: 'perm-allowed-read',
      directory: '/tmp',
      reply: 'once',
    }, expect.any(Object));
  });

  it('should pass the external_directory deny in the server config', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      { type: 'session.idle', properties: { sessionID: 'session-config-deny' } },
    ], 'session-config-deny');
    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: vi.fn().mockResolvedValue({ data: {} }) },
        session: {
          create: vi.fn().mockResolvedValue({ data: { id: 'session-config-deny' } }),
          promptAsync: vi.fn().mockResolvedValue(undefined),
          abort: successfulSessionAbort(),
        },
        event: { subscribe: vi.fn().mockResolvedValue({ stream }) },
        permission: { reply: vi.fn() },
      },
      server: { close: vi.fn() },
    });

    const client = new OpenCodeClient();
    await client.call('coder', 'hello', { cwd: '/tmp', model: 'opencode/big-pickle' });

    // Prompt-level tools maps rewrite session.permission on the server, so
    // the out-of-workspace deny must live in the server config, which that
    // rewrite does not touch.
    expect(createOpencodeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          permission: { external_directory: 'deny' },
        }),
      }),
    );
  });

  it('should reject the permission but continue the call when allowedTools is empty', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'permission.asked',
        properties: {
          id: 'perm-deny-all',
          sessionID: 'session-deny-all',
          permission: 'read',
          patterns: ['**'],
          always: [],
        },
      },
      {
        type: 'session.idle',
        properties: { sessionID: 'session-deny-all' },
      },
    ], 'session-deny-all');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-deny-all' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });
    const permissionReply = vi.fn().mockResolvedValue({ data: {} });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: permissionReply },
      },
      server: { close: vi.fn() },
    });

    const onStream = vi.fn();
    const client = new OpenCodeClient();
    const result = await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      permissionMode: 'edit',
      allowedTools: [],
      onStream,
    });

    // A rejected permission is a per-tool failure: the call keeps consuming
    // the stream and finishes normally on session.idle instead of aborting.
    expect(result.status).not.toBe('error');
    expect(result.error).toBeUndefined();
    expect(onStream).toHaveBeenCalledWith({
      type: 'permission_asked',
      data: {
        requestId: 'perm-deny-all',
        sessionId: 'session-deny-all',
        permission: 'read',
        patterns: ['**'],
        always: [],
        reply: 'reject',
      },
    });
    expect(permissionReply).toHaveBeenCalledWith({
      sessionID: 'session-deny-all',
      requestID: 'perm-deny-all',
      directory: '/tmp',
      reply: 'reject',
    }, expect.any(Object));
  });

  it('should allow OpenCode doom loop permission once in readonly mode', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'permission.asked',
        properties: {
          id: 'perm-doom-loop',
          sessionID: 'session-doom-loop',
          permission: 'doom_loop',
          patterns: ['invalid'],
          metadata: {},
          always: ['invalid'],
        },
      },
      {
        type: 'session.idle',
        properties: { sessionID: 'session-doom-loop' },
      },
    ], 'session-doom-loop');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-doom-loop' } });
    const disposeInstance = vi.fn().mockResolvedValue({ data: {} });
    const subscribe = vi.fn().mockResolvedValue({ stream });
    const permissionReply = vi.fn().mockResolvedValue({ data: {} });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: disposeInstance },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: permissionReply },
      },
      server: { close: vi.fn() },
    });

    const onStream = vi.fn();
    const client = new OpenCodeClient();
    await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      permissionMode: 'readonly',
      onStream,
    });

    expect(onStream).toHaveBeenCalledWith({
      type: 'permission_asked',
      data: {
        requestId: 'perm-doom-loop',
        sessionId: 'session-doom-loop',
        permission: 'doom_loop',
        patterns: ['invalid'],
        always: ['invalid'],
        reply: 'once',
      },
    });
    expect(permissionReply).toHaveBeenCalledWith({
      sessionID: 'session-doom-loop',
      requestID: 'perm-doom-loop',
      directory: '/tmp',
      reply: 'once',
    }, expect.any(Object));
  });

  it('should allow OpenCode doom loop permission once when allowedTools is empty', async () => {
    const { OpenCodeClient } = await import('../infra/opencode/client.js');
    const stream = new MockEventStream([
      {
        type: 'permission.asked',
        properties: {
          id: 'perm-doom-loop-deny-only',
          sessionID: 'session-doom-loop-deny-only',
          permission: 'doom_loop',
          patterns: ['invalid'],
          always: ['invalid'],
        },
      },
      {
        type: 'session.idle',
        properties: { sessionID: 'session-doom-loop-deny-only' },
      },
    ], 'session-doom-loop-deny-only');

    const promptAsync = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue({ data: { id: 'session-doom-loop-deny-only' } });
    const subscribe = vi.fn().mockResolvedValue({ stream });
    const permissionReply = vi.fn().mockResolvedValue({ data: {} });

    createOpencodeMock.mockResolvedValue({
      client: {
        instance: { dispose: vi.fn() },
        session: { create: sessionCreate, promptAsync, abort: successfulSessionAbort() },
        event: { subscribe },
        permission: { reply: permissionReply },
      },
      server: { close: vi.fn() },
    });

    const onStream = vi.fn();
    const client = new OpenCodeClient();
    const result = await client.call('coder', 'hello', {
      cwd: '/tmp',
      model: 'opencode/big-pickle',
      permissionMode: 'readonly',
      allowedTools: [],
      onStream,
    });

    expect(result.status).toBe('done');
    expect(onStream).toHaveBeenCalledWith({
      type: 'permission_asked',
      data: {
        requestId: 'perm-doom-loop-deny-only',
        sessionId: 'session-doom-loop-deny-only',
        permission: 'doom_loop',
        patterns: ['invalid'],
        always: ['invalid'],
        reply: 'once',
      },
    });
    expect(permissionReply).toHaveBeenCalledWith({
      sessionID: 'session-doom-loop-deny-only',
      requestID: 'perm-doom-loop-deny-only',
      directory: '/tmp',
      reply: 'once',
    }, expect.any(Object));
  });
});
