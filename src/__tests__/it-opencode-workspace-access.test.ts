vi.mock('../../dist/infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { OpenCodeClient } from '../../dist/infra/opencode/client.js';
import { closeOpenCodeWorkspaceServers, resetSharedServerPool } from '../../dist/infra/opencode/server-pool.js';
import type { StreamEvent } from '../shared/types/provider.js';
import { createWorkspace, readWorkspace } from '../../dist/infra/config/global/workspaceRegistry.js';
import { addManagerRepository } from '../../dist/features/manager/workspaceOperations.js';
import { resolveManagerWorkspaceAccess } from '../../dist/features/manager/workspaceAccess.js';
import { GoalStore } from '../../dist/infra/goals/store.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { createOpenCodeOwnedClone, initializeOpenCodeCloneRepository } from './helpers/opencode-clone-fixture.js';

afterEach(() => { resetSharedServerPool(); vi.unstubAllEnvs(); });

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
  for (const variant of ['ordinary', 'asterisk', 'question'] as const) {
    const executable = process.env[generation === 'v1' ? 'TAKT_TEST_OPENCODE_V1_PATH' : 'TAKT_TEST_OPENCODE_V2_PATH'];
    it.skipIf(executable === undefined)(`reads and writes registered repositories and denies other directories through real OpenCode ${generation} (${variant})`, async () => {
      const command = resolve(executable!);
      const version = execFileSync(command, ['--version'], { encoding: 'utf8', timeout: 10_000 }).trim();
      expect(version).toMatch(generation === 'v1' ? /^1\./ : /^(?:opencode v)?2\./);
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-opencode-workspace-live-')));
      const cwd = join(root, 'a');
      const repository = join(root, variant === 'ordinary' ? 'b' : variant === 'asterisk' ? 'api*' : 'api?');
      const added = join(root, variant === 'ordinary' ? 'c' : variant === 'asterisk' ? 'next*' : 'next?');
      const unregistered = join(root, variant === 'ordinary' ? 'b-other' : variant === 'asterisk' ? 'api?' : 'apix');
      for (const directory of [cwd, repository, added, unregistered]) {
        mkdirSync(directory); writeFileSync(join(directory, 'target.txt'), `ORIGINAL:${directory}`);
        execFileSync('git', ['init', '-b', 'main', directory], { stdio: 'pipe' });
        initializeOpenCodeCloneRepository(directory);
      }
      const scripts = new Map<string, { name: string; input: Record<string, string> }>();
      const requests = new Map<string, number>();
      const nativeSchemas = new Map<string, { properties?: Record<string, unknown>; required?: string[] }>();
      const model = createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += String(chunk);
        const input = JSON.parse(body) as { messages?: Array<{ role: string; content: unknown }>;
          tools?: Array<{ function: { name: string; parameters: { properties?: Record<string, unknown>; required?: string[] } } }> };
        for (const tool of input.tools ?? []) nativeSchemas.set(tool.function.name, tool.function.parameters);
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
      await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
      try {
        const address = model.address();
        if (address === null || typeof address === 'string') throw new Error('Missing probe address');
        for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']) vi.stubEnv(key, root);
        vi.stubEnv('TAKT_OPENCODE_VERSION', generation); vi.stubEnv('TAKT_OPENCODE_PATH', command);
        vi.stubEnv('OPENCODE_CONFIG_PROJECT_DISABLE', '1'); vi.stubEnv('OPENCODE_DISABLE_MODELS_FETCH', '1');
        vi.stubEnv('OPENCODE_DISABLE_AUTOUPDATE', 'true');
        const settings = { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: 'probe' };
        const config = generation === 'v1'
          ? { provider: { probe: { npm: '@ai-sdk/openai-compatible', name: 'Probe', options: settings,
            models: { probe: { name: 'Probe' }, 'gpt-fixture': { name: 'Patch probe' } } } } }
          : { providers: { probe: { package: '@opencode/ai/providers/openai-compatible', name: 'Probe', settings,
            models: { probe: { name: 'Probe', limit: { context: 32768, output: 4096 }, capabilities: { tools: true, input: ['text'], output: ['text'] } } } } } };
        mkdirSync(join(root, 'opencode'));
        writeFileSync(join(root, 'opencode', 'opencode.json'), JSON.stringify(config));
        const client = new OpenCodeClient();
        const workspace = await createWorkspace({ globalConfigDirectory: root, name: 'live', repositoryDirectories: [cwd, repository] });
        const registeredDirectories = async () => {
          const current = await readWorkspace(root, workspace.id);
          if (current === undefined) throw new Error('Workspace disappeared');
          return resolveManagerWorkspaceAccess('live-manager', current.repositoryDirectories).access.directories;
        };
        const events: StreamEvent[] = [];
        let sessionId: string | undefined;
        let patchSessionId: string | undefined;
        const call = async (name: string, tool: 'read' | 'write' | 'apply_patch', directory: string, directories: readonly string[], denied = false, patchText?: string, filePath?: string) => {
          const path = filePath ?? join(directory, 'target.txt');
          if (tool === 'apply_patch') {
            if (patchText === undefined) throw new Error('Probe patch input is required');
            scripts.set(name, { name: tool, input: { patchText } });
          } else scripts.set(name, { name: tool, input: {
            [generation === 'v1' ? 'filePath' : 'path']: path,
            ...(tool === 'write' ? { content: `WRITTEN:${name}` } : {}),
          } });
          events.length = 0;
          const activeSession = tool === 'apply_patch' ? patchSessionId : sessionId;
          const result = await client.callCustom('manager', `WORKSPACE_CASE:${name}`, 'Execute the supplied tool and report its result.', {
            cwd, model: tool === 'apply_patch' ? 'probe/gpt-fixture' : 'probe/probe', permissionMode: 'full', callerManagedSession: true,
            sessionId: activeSession, workspaceAccess: { ownerId: 'live-manager', directories },
            abortSignal: AbortSignal.timeout(30_000), onStream: (event) => events.push(event),
          });
          expect(result.status, JSON.stringify(result)).toBe('done');
          expect(result.sessionId).toBeDefined();
          if (activeSession !== undefined) expect(result.sessionId).toBe(activeSession);
          if (tool === 'apply_patch') patchSessionId = result.sessionId;
          else sessionId = result.sessionId;
          const permissions = events.filter((event) => event.type === 'permission_asked');
          if (generation === 'v2') expect(permissions).toEqual([]);
          else {
            if (tool === 'read' || tool === 'write' && !denied) {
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
        const clone = join(root, 'opaque-directory');
        createOpenCodeOwnedClone(repository, clone);
        const reports = join(clone, '.takt', 'runs', 'run', 'reports');
        mkdirSync(reports, { recursive: true });
        writeFileSync(join(reports, 'target.txt'), 'CLONE_REPORT');
        check(await call('read_unassigned_clone', 'read', reports, initial, true), true);
        await new GoalStore(repository).create(goalRecord());
        const tasksFile = join(repository, '.takt', 'tasks.yaml');
        writeFileSync(tasksFile, JSON.stringify({ tasks: [{
          name: 'inspect', status: 'completed', goal_id: goalId, worktree_path: clone, branch: 'takt/fixture-owned',
          created_at: '2026-11-29T00:00:00Z', started_at: null, completed_at: null,
        }] }));
        expect(check(await call('read_assigned_clone', 'read', reports, initial), false)).toContain('CLONE_REPORT');
        check(await call('write_assigned_clone', 'write', reports, initial, true), true);
        expect(readFileSync(join(reports, 'target.txt'), 'utf8')).toBe('CLONE_REPORT');
        for (const [name, path] of [['tasks', tasksFile], ['clone_metadata', join(repository, '.takt/clone-meta/takt--fixture-owned.json')],
          ['git_config', join(repository, '.git/config')]] as const) {
          const content = readFileSync(path);
          check(await call(`write_authorization_${name}`, 'write', repository, initial, true, undefined, path), true);
          expect(readFileSync(path)).toEqual(content);
        }
        expect(check(await call('read_after_authorization_write_denial', 'read', reports, initial), false)).toContain('CLONE_REPORT');
        const tasksAlias = join(repository, '.TAKT/TASKS.YAML');
        if (existsSync(tasksAlias)) {
          const content = readFileSync(tasksFile);
          check(await call('write_authorization_case_alias', 'write', repository, initial, true, undefined, tasksAlias), true);
          expect(readFileSync(tasksFile)).toEqual(content);
          rmSync(tasksFile);
          check(await call('write_authorization_missing_case_alias', 'write', repository, initial, true, undefined, tasksAlias), true);
          expect(existsSync(tasksFile)).toBe(false);
          writeFileSync(tasksFile, content);
        }
        if (generation === 'v1') {
          const workspacePatch = join(repository, 'workspace-patch.txt');
          const ownedReport = join(reports, 'target.txt');
          const add = `*** Begin Patch\n*** Add File: ${relative(cwd, workspacePatch)}\n+first\n*** End Patch`;
          const addResult = await call('patch_workspace', 'apply_patch', repository, initial, false, add);
          const schema = nativeSchemas.get('apply_patch');
          expect(schema?.required).toContain('patchText');
          expect(schema?.properties).toHaveProperty('patchText');
          console.log(JSON.stringify({ generation, tool: 'apply_patch', properties: Object.keys(schema!.properties!), required: schema!.required,
            inputs: events.filter(event => event.type === 'tool_use').map(event => Object.keys(event.data.input)) }));
          check(addResult, false);
          expect(readFileSync(workspacePatch, 'utf8')).toBe('first\n');
          const refusedFile = join(repository, 'refused-patch.txt');
          const mixed = `*** Begin Patch\n*** Add File: ${refusedFile}\n+ok\n*** Delete File: ${ownedReport}\n*** End Patch`;
          check(await call('patch_mixed', 'apply_patch', repository, initial, true, mixed), true);
          expect(existsSync(refusedFile)).toBe(false);
          expect(readFileSync(ownedReport, 'utf8')).toBe('CLONE_REPORT');
          const literalFile = join(repository, 'literal-patch.txt');
          const literal = `*** Begin Patch\n*** Add File: ${literalFile}\n+ok\n+*** Delete File: ${ownedReport}\n*** End Patch`;
          check(await call('patch_literal', 'apply_patch', repository, initial, false, literal), false);
          expect(readFileSync(literalFile, 'utf8')).toBe(`ok\n*** Delete File: ${ownedReport}\n`);
          expect(readFileSync(ownedReport, 'utf8')).toBe('CLONE_REPORT');
          const movedFile = join(repository, 'moved-patch.txt');
          const move = `*** Begin Patch\n*** Update File: ${workspacePatch}\n*** Move to: ${movedFile}\n@@\n-first\n+second\n*** End Patch`;
          check(await call('patch_move', 'apply_patch', repository, initial, false, move), false);
          expect(existsSync(workspacePatch)).toBe(false);
          expect(readFileSync(movedFile, 'utf8')).toBe('second\n');
          const deniedMove = `*** Begin Patch\n*** Update File: ${movedFile}\n*** Move to: ${join(reports, 'new.txt')}\n@@\n-second\n+third\n*** End Patch`;
          check(await call('patch_move_owned', 'apply_patch', repository, initial, true, deniedMove), true);
          expect(readFileSync(movedFile, 'utf8')).toBe('second\n');
          expect(existsSync(join(reports, 'new.txt'))).toBe(false);
          const remove = `*** Begin Patch\n*** Delete File: ${movedFile}\n*** End Patch`;
          check(await call('patch_delete', 'apply_patch', repository, initial, false, remove), false);
          expect(existsSync(movedFile)).toBe(false);
        }
        writeFileSync(tasksFile, JSON.stringify({ tasks: [] }));
        check(await call('read_removed_clone', 'read', reports, initial, true), true);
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
      } finally {
        await cleanupProbe([
          () => closeOpenCodeWorkspaceServers('live-manager'),
          () => new Promise<void>((done, fail) => model.close((error) => error === undefined ? done() : fail(error))),
          () => rmSync(root, { recursive: true, force: true }),
        ]);
      }
    }, 120_000);
  }
}
