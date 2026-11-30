vi.mock('../../dist/infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { OpenCodeClient } from '../../dist/infra/opencode/client.js';
import { closeOpenCodeServersForExternalDirectories, closeOpenCodeWorkspaceServers, resetSharedServerPool } from '../../dist/infra/opencode/server-pool.js';
import type { StreamEvent } from '../shared/types/provider.js';
import { createWorkspace, readWorkspace } from '../../dist/infra/config/global/workspaceRegistry.js';
import { addManagerRepository } from '../../dist/features/manager/workspaceOperations.js';
import { resolveManagerWorkspaceAccess } from '../../dist/features/manager/workspaceAccess.js';
import { GoalStore } from '../../dist/infra/goals/store.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { createOpenCodeOwnedClone, initializeOpenCodeCloneRepository } from './helpers/opencode-clone-fixture.js';

afterEach(() => { resetSharedServerPool(); vi.unstubAllEnvs(); });

function createProbeModel(scripts: Map<string, { name: string; input: Record<string, unknown> }>) {
  const requests = new Map<string, number>();
  return createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const input = JSON.parse(body) as { messages?: Array<{ role: string; content: unknown }>; tools?: unknown[] };
    const lastUser = input.messages?.filter((message) => message.role === 'user').at(-1);
    const title = input.messages?.some((message) => message.role === 'system' && JSON.stringify(message.content).includes('title generator'));
    const name = title || !input.tools?.length ? undefined : JSON.stringify(lastUser)?.match(/WORKSPACE_CASE:([a-z_]+)/)?.[1];
    const count = (requests.get(name ?? '') ?? 0) + 1;
    requests.set(name ?? '', count);
    const tool = name === undefined || count !== 1 ? undefined : scripts.get(name);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta: unknown, finishReason: string | null = null) => response.write(`data: ${JSON.stringify({
      id: 'workspace-probe', object: 'chat.completion.chunk', model: 'probe',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`);
    if (tool !== undefined) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${name}`, type: 'function', function: { name: tool.name, arguments: '' } }] });
      send({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(tool.input) } }] });
      send({}, 'tool_calls');
    } else {
      send({ role: 'assistant', content: `OK:${name ?? 'auxiliary'}` }); send({}, 'stop');
    }
    response.end('data: [DONE]\n\n');
  });
}

function configureProbe(root: string, generation: 'v1' | 'v2', command: string, port: number): void {
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']) vi.stubEnv(key, root);
  vi.stubEnv('TAKT_OPENCODE_VERSION', generation); vi.stubEnv('TAKT_OPENCODE_PATH', command);
  vi.stubEnv('OPENCODE_CONFIG_PROJECT_DISABLE', '1'); vi.stubEnv('OPENCODE_DISABLE_MODELS_FETCH', '1');
  vi.stubEnv('OPENCODE_DISABLE_AUTOUPDATE', 'true');
  const settings = { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'probe' };
  const config = generation === 'v1'
    ? { provider: { probe: { npm: '@ai-sdk/openai-compatible', name: 'Probe', options: settings,
      models: { probe: { name: 'Probe' } } } } }
    : { providers: { probe: { package: '@opencode/ai/providers/openai-compatible', name: 'Probe', settings,
      models: { probe: { name: 'Probe', limit: { context: 32768, output: 4096 }, capabilities: { tools: true, input: ['text'], output: ['text'] } } } } } };
  mkdirSync(join(root, 'opencode'));
  writeFileSync(join(root, 'opencode', 'opencode.json'), JSON.stringify(config));
}

async function cleanupProbe(actions: readonly (() => void | Promise<void>)[]): Promise<void> {
  const errors: unknown[] = [];
  for (const action of actions) {
    try { await action(); } catch (error) { errors.push(error); }
  }
  if (errors.length > 0) throw new AggregateError(errors, 'OpenCode workspace probe cleanup failed');
}

it.each([0, 1])('attempts every cleanup after action %s fails and reports collected failures', async (failed) => {
  const error = new Error('cleanup failed');
  const actions = [0, 1, 2].map((index) => vi.fn(async () => { if (index === failed) throw error; }));
  await expect(cleanupProbe(actions)).rejects.toMatchObject({ errors: [error] });
  for (const action of actions) expect(action).toHaveBeenCalledOnce();
});

for (const generation of ['v1', 'v2'] as const) {
  const searchExecutable = process.env[generation === 'v1' ? 'TAKT_TEST_OPENCODE_V1_PATH' : 'TAKT_TEST_OPENCODE_V2_PATH'];
  it.skipIf(searchExecutable === undefined)(`rechecks clone search and directory listing access through real OpenCode ${generation}`, async () => {
    const command = resolve(searchExecutable!);
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-opencode-search-live-')));
    const cwd = join(root, 'workspace');
    const repository = join(root, 'second-repository');
    for (const directory of [cwd, repository]) {
      mkdirSync(directory);
      initializeOpenCodeCloneRepository(directory);
    }
    const scripts = new Map<string, { name: string; input: Record<string, unknown> }>();
    const model = createProbeModel(scripts);
    await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
    try {
      const address = model.address();
      if (address === null || typeof address === 'string') throw new Error('Missing probe address');
      configureProbe(root, generation, command, address.port);
      const clone = join(cwd, '.takt', 'worktrees', 'opaque-directory');
      const custom = join(cwd, 'custom-clone');
      createOpenCodeOwnedClone(cwd, clone);
      createOpenCodeOwnedClone(repository, custom);
      const reports = join(clone, '.takt', 'runs', 'run', 'reports');
      const normal = join(cwd, 'src');
      mkdirSync(reports, { recursive: true }); mkdirSync(normal);
      writeFileSync(join(reports, 'report.md'), 'TOKEN');
      writeFileSync(join(custom, 'report.md'), 'TOKEN');
      writeFileSync(join(normal, 'normal.md'), `TOKEN ${clone}`);
      for (const directory of [cwd, repository]) await new GoalStore(directory).create(goalRecord());
      const client = new OpenCodeClient();
      const events: StreamEvent[] = [];
      let sessionId: string | undefined;
      const call = async (name: string, tool: string, input: Record<string, unknown>, denied: boolean) => {
        scripts.set(name, { name: tool, input });
        events.length = 0;
        const result = await client.callCustom('manager', `WORKSPACE_CASE:${name}`, 'Execute the supplied tool and report its result.', {
          cwd, model: 'probe/probe', permissionMode: 'full', callerManagedSession: true, sessionId,
          workspaceAccess: { ownerId: 'search-manager', directories: [cwd, repository] },
          abortSignal: AbortSignal.timeout(30_000), onStream: (event) => events.push(event),
        });
        expect(result.status, JSON.stringify(result)).toBe('done');
        expect(result.sessionId).toBeDefined();
        if (sessionId !== undefined) expect(result.sessionId).toBe(sessionId);
        sessionId = result.sessionId;
        const results = events.filter((event) => event.type === 'tool_result');
        expect(results).toHaveLength(1);
        const output = results[0]!.data;
        expect(output.isError, `${name}: ${output.content}`).toBe(denied);
        if (denied) {
          expect(output.content).toMatch(/denied|permission/i);
          expect(output.content.split('\n').filter((line) => line.includes('report.md') || line.includes('TOKEN'))).toEqual([]);
        }
        return output.content;
      };
      for (const state of ['unassigned', 'assigned', 'removed']) {
        const assigned = state === 'assigned';
        for (const [directory, worktree] of [[cwd, clone], [repository, custom]] as const) {
          writeFileSync(join(directory, '.takt', 'tasks.yaml'), JSON.stringify({ tasks: assigned ? [{
            name: 'inspect', status: 'completed', goal_id: goalId, worktree_path: worktree, branch: 'takt/fixture-owned',
            created_at: '2026-11-29T00:00:00Z', started_at: null, completed_at: null,
          }] : [] }));
        }
        for (const [layout, directory] of [['standard', reports], ['custom', custom]] as const) {
          const grep = await call(`grep_${layout}_${state}`, 'grep', { path: directory, pattern: 'TOKEN' }, !assigned);
          const glob = await call(`glob_${layout}_${state}`, 'glob', { path: directory, pattern: '**/*.md' }, !assigned);
          const listing = await call(`list_${layout}_${state}`, generation === 'v1' ? 'list' : 'read', { path: directory }, !assigned);
          if (assigned) {
            expect(grep).toContain('TOKEN');
            expect(glob).toContain(join(directory, 'report.md'));
            expect(listing.split('\n')).toContain('report.md');
          }
        }
        for (const tool of ['grep', 'glob']) {
          const pattern = tool === 'grep' ? 'TOKEN' : '**/*.md';
          const defaultResult = await call(`${tool}_default_${state}`, tool, { pattern }, !assigned);
          const parentResult = await call(`${tool}_parent_${state}`, tool, { path: cwd, pattern }, !assigned);
          if (assigned) {
            expect(defaultResult).toContain('normal.md');
            expect(parentResult).toContain('normal.md');
          }
          const output = await call(`${tool}_normal_${state}`, tool, { path: normal, pattern: tool === 'grep' ? clone : '*.md' }, false);
          expect(output).toContain('normal.md');
        }
        const listing = await call(`list_default_${state}`, generation === 'v1' ? 'list' : 'read', generation === 'v1' ? {} : { path: cwd }, false);
        expect(listing).toContain('src/');
      }
    } finally {
      await cleanupProbe([
        () => closeOpenCodeWorkspaceServers('search-manager'),
        () => new Promise<void>((done, fail) => model.close((error) => error === undefined ? done() : fail(error))),
        () => rmSync(root, { recursive: true, force: true }),
      ]);
    }
  }, 120_000);

  for (const variant of ['ordinary', 'asterisk', 'question'] as const) {
    const executable = process.env[generation === 'v1' ? 'TAKT_TEST_OPENCODE_V1_PATH' : 'TAKT_TEST_OPENCODE_V2_PATH'];
    it.skipIf(executable === undefined)(`reads and writes registered repositories and denies other directories through real OpenCode ${generation} (${variant})`, async () => {
      const command = resolve(executable!);
      const version = execFileSync(command, ['--version'], { encoding: 'utf8', timeout: 10_000 }).trim();
      expect(version).toMatch(generation === 'v1' ? /^1\./ : /^(?:opencode v)?2\./);
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-opencode-workspace-live-')));
      const cwd = join(root, 'a');
      const contextDirectory = join(root, 'external-context');
      const repository = join(root, variant === 'ordinary' ? 'b' : variant === 'asterisk' ? 'api*' : 'api?');
      const added = join(root, variant === 'ordinary' ? 'c' : variant === 'asterisk' ? 'next*' : 'next?');
      const unregistered = join(root, variant === 'ordinary' ? 'b-other' : variant === 'asterisk' ? 'api?' : 'apix');
      for (const directory of [cwd, repository, added, unregistered]) {
        mkdirSync(directory); writeFileSync(join(directory, 'target.txt'), `ORIGINAL:${directory}`);
        execFileSync('git', ['init', '-b', 'main', directory], { stdio: 'pipe' });
        initializeOpenCodeCloneRepository(directory);
      }
      const scripts = new Map<string, { name: string; input: Record<string, unknown> }>();
      const model = createProbeModel(scripts);
      await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
      try {
        const address = model.address();
        if (address === null || typeof address === 'string') throw new Error('Missing probe address');
        configureProbe(root, generation, command, address.port);
        const client = new OpenCodeClient();
        const workspace = await createWorkspace({ globalConfigDirectory: root, name: 'live', repositoryDirectories: [cwd, repository] });
        const registeredDirectories = async () => {
          const current = await readWorkspace(root, workspace.id);
          if (current === undefined) throw new Error('Workspace disappeared');
          return resolveManagerWorkspaceAccess('live-manager', current.repositoryDirectories).access.directories;
        };
        const events: StreamEvent[] = [];
        let sessionId: string | undefined;
        const call = async (name: string, tool: 'read' | 'write', directory: string, directories: readonly string[], denied = false) => {
          const path = join(directory, 'target.txt');
          scripts.set(name, { name: tool, input: {
            [generation === 'v1' ? 'filePath' : 'path']: path,
            ...(tool === 'write' ? { content: `WRITTEN:${name}` } : {}),
          } });
          events.length = 0;
          const activeSession = sessionId;
          const result = await client.callCustom('manager', `WORKSPACE_CASE:${name}`, 'Execute the supplied tool and report its result.', {
            cwd, model: 'probe/probe', permissionMode: 'full', callerManagedSession: true,
            sessionId: activeSession, workspaceAccess: { ownerId: 'live-manager', directories },
            abortSignal: AbortSignal.timeout(30_000), onStream: (event) => events.push(event),
          });
          expect(result.status, JSON.stringify(result)).toBe('done');
          expect(result.sessionId).toBeDefined();
          if (activeSession !== undefined) expect(result.sessionId).toBe(activeSession);
          sessionId = result.sessionId;
          const permissions = events.filter((event) => event.type === 'permission_asked');
          if (generation === 'v2') expect(permissions).toEqual([]);
          else {
            const child = relative(cwd, directory);
            const external = child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child);
            if (tool === 'read' && !external) expect(permissions).toEqual([]);
            if (!denied && external && (tool === 'read' || tool === 'write')) {
              expect(permissions.some((event) => event.type === 'permission_asked' && event.data.permission === 'external_directory')).toBe(true);
            }
            for (const event of permissions) {
              if (event.type === 'permission_asked' && event.data.permission === 'external_directory') {
                expect(event.data.reply).toBe(denied || directory === unregistered || name === 'added_same_turn' ? 'reject' : 'once');
              }
            }
          }
          const results = events.filter((event) => event.type === 'tool_result');
          expect(results).toHaveLength(1);
          return results[0]!;
        };
        const check = (event: StreamEvent, denied: boolean) => {
          expect(event.type).toBe('tool_result');
          if (event.type !== 'tool_result') throw new Error('Expected tool result');
          expect(event.data.isError, event.data.content).toBe(denied);
          if (denied) expect(event.data.content).toMatch(/external_directory|permission|denied|read-only/i);
          return event.data.content;
        };
        const initial = await registeredDirectories();
        expect(check(await call('read_registered', 'read', repository, initial), false)).toContain(`ORIGINAL:${repository}`);
        check(await call('write_registered', 'write', repository, initial), false);
        expect(readFileSync(join(repository, 'target.txt'), 'utf8')).toBe('WRITTEN:write_registered');
        expect(check(await call('read_written', 'read', repository, initial), false)).toContain('WRITTEN:write_registered');
        const newDirectory = join(repository, 'new', 'nested');
        check(await call('write_new', 'write', newDirectory, initial), false);
        expect(readFileSync(join(newDirectory, 'target.txt'), 'utf8')).toBe('WRITTEN:write_new');
        check(await call('read_unregistered', 'read', unregistered, initial), true);
        const clone = join(variant === 'ordinary' ? cwd : repository, '.takt', 'worktrees', 'opaque-directory');
        createOpenCodeOwnedClone(repository, clone);
        const reports = join(clone, '.takt', 'runs', 'run', 'reports');
        mkdirSync(reports, { recursive: true });
        writeFileSync(join(reports, 'target.txt'), 'CLONE_REPORT');
        check(await call('read_unassigned_clone', 'read', reports, initial, true), true);
        check(await call('write_unassigned_clone', 'write', reports, initial, true), true);
        expect(readFileSync(join(reports, 'target.txt'), 'utf8')).toBe('CLONE_REPORT');
        await new GoalStore(repository).create(goalRecord());
        const tasksFile = join(repository, '.takt', 'tasks.yaml');
        writeFileSync(tasksFile, JSON.stringify({ tasks: [{
          name: 'inspect', status: 'completed', goal_id: goalId, worktree_path: clone, branch: 'takt/fixture-owned',
          created_at: '2026-11-29T00:00:00Z', started_at: null, completed_at: null,
        }] }));
        expect(check(await call('read_assigned_clone', 'read', reports, initial), false)).toContain('CLONE_REPORT');
        check(await call('write_assigned_clone', 'write', reports, initial, true), true);
        expect(readFileSync(join(reports, 'target.txt'), 'utf8')).toBe('CLONE_REPORT');
        const newCloneDirectory = join(reports, 'new');
        check(await call('write_new_clone_file', 'write', newCloneDirectory, initial, true), true);
        expect(existsSync(join(newCloneDirectory, 'target.txt'))).toBe(false);
        writeFileSync(tasksFile, JSON.stringify({ tasks: [] }));
        check(await call('read_removed_clone', 'read', reports, initial, true), true);
        check(await call('write_removed_clone', 'write', reports, initial, true), true);
        expect(readFileSync(join(reports, 'target.txt'), 'utf8')).toBe('CLONE_REPORT');
        check(await call('added_same_turn', 'read', added, initial), true);
        await addManagerRepository({ kind: 'workspace', workspaceId: workspace.id, name: workspace.name,
          repositoryDirectories: workspace.repositoryDirectories }, added, root);
        const next = await registeredDirectories();
        expect(check(await call('read_registered_after_add', 'read', repository, next), false)).toContain('WRITTEN:write_registered');
        check(await call('write_registered_after_add', 'write', repository, next), false);
        expect(readFileSync(join(repository, 'target.txt'), 'utf8')).toBe('WRITTEN:write_registered_after_add');
        expect(check(await call('read_added', 'read', added, next), false)).toContain(`ORIGINAL:${added}`);
        check(await call('write_added', 'write', added, next), false);
        expect(readFileSync(join(added, 'target.txt'), 'utf8')).toBe('WRITTEN:write_added');
        check(await call('still_unregistered', 'read', unregistered, next), true);
        expect(readFileSync(join(unregistered, 'target.txt'), 'utf8')).toBe(`ORIGINAL:${unregistered}`);
        if (variant === 'ordinary') {
          mkdirSync(contextDirectory);
          const path = join(contextDirectory, 'target.txt');
          writeFileSync(path, 'CONTEXT');
          let runSession: string | undefined;
          for (const tool of ['read', 'write'] as const) {
            const name = `run_context_${tool}`;
            scripts.set(name, { name: tool, input: { [generation === 'v1' ? 'filePath' : 'path']: path,
              ...(tool === 'write' ? { content: 'MODIFIED_CONTEXT' } : {}) } });
            events.length = 0;
            const result = await client.callCustom('review', `WORKSPACE_CASE:${name}`, 'Execute the supplied tool and report its result.', {
              cwd: clone, model: 'probe/probe', permissionMode: 'full', callerManagedSession: true,
              sessionId: runSession, externalDirectoryAllowlist: [contextDirectory],
              abortSignal: AbortSignal.timeout(30_000), onStream: (event) => events.push(event),
            });
            runSession = result.sessionId;
            const results = events.filter((event) => event.type === 'tool_result');
            expect(result.status).toBe('done');
            expect(results).toHaveLength(1);
            expect(readFileSync(path, 'utf8')).toBe('CONTEXT');
            if (tool === 'read') expect(check(results[0]!, false)).toContain('CONTEXT');
            else check(results[0]!, true);
          }
        }
      } finally {
        await cleanupProbe([
          () => closeOpenCodeWorkspaceServers('live-manager'),
          () => closeOpenCodeServersForExternalDirectories([contextDirectory]),
          () => new Promise<void>((done, fail) => model.close((error) => error === undefined ? done() : fail(error))),
          () => rmSync(root, { recursive: true, force: true }),
        ]);
      }
    }, 120_000);
  }
}
