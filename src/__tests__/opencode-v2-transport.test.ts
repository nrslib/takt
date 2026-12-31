vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { V2Event } from '@opencode/client';
import { createV2Transport } from '../infra/opencode/v2-transport.js';
import { v2EventTranslator } from '../infra/opencode/v2-events.js';
import { buildV2ServerConfig } from '../infra/opencode/v2-config.js';
import { createStreamTrackingState, handlePartUpdated, type OpenCodeMessagePartUpdatedEvent } from '../infra/opencode/OpenCodeStreamHandler.js';
import { createProviderEventLogger } from '../core/logging/providerEventLogger.js';
import type { ProviderEventLogRecord } from '../core/logging/providerEvent.js';
import plugin from '../infra/opencode/plugins/v2-session/index.js';
import { GoalStore } from '../infra/goals/store.js';
import { readWatchTasks, type WatchTask } from '../infra/task/taskStateReader.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { getCloneMetaPath, saveCloneMeta } from '../infra/task/clone-meta.js';
import { deferred } from './helpers/opencode-client-test-helpers.js';

const { api } = vi.hoisted(() => ({ api: {
  session: { create: vi.fn(), remove: vi.fn(), get: vi.fn(), update: vi.fn(), switchAgent: vi.fn(), switchModel: vi.fn(), prompt: vi.fn(), interrupt: vi.fn(), wait: vi.fn(), compact: vi.fn() },
  agent: { list: vi.fn() }, model: { default: vi.fn() },
  location: { get: vi.fn() },
  plugin: { list: vi.fn() }, event: { subscribe: vi.fn() }, message: { list: vi.fn() }, permission: { reply: vi.fn() },
  rpc: { call: vi.fn() }, mcp: { list: vi.fn() },
} }));
vi.mock('@opencode/client', () => ({ OpenCode: { make: () => api } }));
const prompt = {
  sessionID: 's1', directory: '/work', agent: 'takt-review', system: 'review persona',
  model: { providerID: 'probe', modelID: 'probe' }, parts: [{ type: 'text' as const, text: 'review' }],
  tools: { read: true, write: false, bash: false, task: false },
};
const temporaryDirectories: string[] = [];

function createExternalContextDirectory() {
  const root = mkdtempSync(join(tmpdir(), 'takt-opencode-v2-context-'));
  temporaryDirectories.push(root);
  const realRunDirectory = join(root, 'real-run');
  const linkedRunDirectory = join(root, 'run-link');
  const realContextDirectory = join(realRunDirectory, 'context');
  mkdirSync(realContextDirectory, { recursive: true });
  symlinkSync(realRunDirectory, linkedRunDirectory, 'dir');
  return {
    contextDirectory: join(linkedRunDirectory, 'context'),
    canonicalContextDirectory: realpathSync(realContextDirectory),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
  temporaryDirectories.length = 0;
});

beforeEach(() => {
  vi.clearAllMocks();
  api.plugin.list.mockResolvedValue({ data: [{ id: 'takt.session', state: { status: 'active' } }] });
  api.session.get.mockResolvedValue({ id: 's1', location: { directory: '/work' }, metadata: { preserved: 1 } });
  api.agent.list.mockResolvedValue({ data: [{ id: 'takt', name: 'takt' }] });
  api.model.default.mockResolvedValue({ location: { directory: '/work' }, data: { providerID: 'probe', id: 'runtime-default' } });
  api.mcp.list.mockResolvedValue({ data: [] });
});

describe('OpenCode v2 manager clone permissions', () => {
  async function setupClonePolicy(nested: boolean | 'standard' = false, initiallyCreated = true, repositoryCount: 1 | 2 = 1) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-v2-manager-clones-')));
    temporaryDirectories.push(root);
    const repository = join(root, 'repository');
    const foreignRepository = join(root, 'foreign-repository');
    const clone = nested === 'standard' ? join(repository, '.takt', 'worktrees', 'opaque-directory')
      : join(nested ? repository : root, 'opaque-directory');
    for (const directory of [repository, foreignRepository]) mkdirSync(directory, { recursive: true });
    const registeredRepositories = repositoryCount === 2 ? [foreignRepository, repository] : [repository];
    const logDirectory = join(clone, '.takt', 'runs', 'run', 'logs');
    const reportDirectory = join(clone, '.takt', 'runs', 'run', 'reports');
    function createClone() {
      mkdirSync(logDirectory, { recursive: true });
      mkdirSync(reportDirectory, { recursive: true });
      saveCloneMeta(repository, 'takt/fixture-owned', clone);
    }
    if (initiallyCreated) createClone();
    const store = new GoalStore(repository);
    await store.create(goalRecord());
    const task: WatchTask = {
      name: 'inspect-clone', status: 'completed', goal_id: goalId, worktree_path: clone, branch: 'takt/fixture-owned',
      created_at: '2026-11-29T00:00:00Z', started_at: null, completed_at: null,
    };
    function saveTasks(tasks: readonly WatchTask[], directory = repository) {
      mkdirSync(join(directory, '.takt'), { recursive: true });
      writeFileSync(join(directory, '.takt', 'tasks.yaml'), JSON.stringify({ tasks }));
    }
    saveTasks([]);
    const transport = await createV2Transport('http://localhost', 'password');
    await transport.session.promptAsync({
      ...prompt, directory: '/work', tools: { read: true, edit: true, write: true, grep: true, glob: true, bash: false },
      workspaceAccess: { ownerId: 'manager', directories: registeredRepositories },
    });
    // 実 transport が生成した metadata を同じ session の評価で使う。
    const metadata = api.session.update.mock.calls.at(-1)![0].metadata;
    const hooks = new Map<string, (request: Record<string, unknown>) => void | Promise<void>>();
    const dispose = async () => {};
    const hook = async (name: string, callback: (request: Record<string, unknown>) => void | Promise<void>) => {
      hooks.set(name, callback);
      return { dispose };
    };
    const context = {
      permission: { hook }, session: { hook, get: async () => ({ metadata, location: { directory: repository } }) }, tool: { hook },
      rpc: { register: async () => ({ dispose }) },
    };
    const cleanup = await plugin.setup(context as unknown as Parameters<typeof plugin.setup>[0]);
    async function evaluate(action: string, resources: string[], effect = 'ask') {
      const request = { sessionID: 's1', action, resources, effect };
      await hooks.get('evaluate')!(request);
      return request.effect;
    }
    async function execute(tool: string, input: Record<string, unknown>) {
      await hooks.get('execute.before')!({ sessionID: 's1', tool, input });
    }
    return { root, repository, foreignRepository, clone, logDirectory, reportDirectory, task, store, createClone, saveTasks, evaluate, execute, cleanup, metadata, registeredRepositories };
  }

  it.each(['grep', 'glob'])('rechecks native %s targets and recursive scope instead of treating the pattern as a path', async (tool) => {
    const policy = await setupClonePolicy('standard');
    const normal = join(policy.repository, 'src'); mkdirSync(normal);
    for (const assigned of [false, true, false]) {
      policy.saveTasks(assigned ? [policy.task] : []);
      const call = policy.execute(tool, { path: relative(policy.repository, policy.reportDirectory), pattern: 'TOKEN' });
      if (assigned) await expect(call).resolves.toBeUndefined();
      else await expect(call).rejects.toThrow();
      await expect(policy.execute(tool, { path: normal, pattern: policy.clone })).resolves.toBeUndefined();
      const parent = policy.execute(tool, { pattern: '**/*.md' });
      if (assigned) await expect(parent).resolves.toBeUndefined();
      else await expect(parent).rejects.toThrow();
    }
    expect(await policy.evaluate(tool, [policy.clone], 'deny')).toBe('deny');
    if (typeof policy.cleanup === 'function') await policy.cleanup();
  });

  it.each(['grep', 'glob'])('allows repository %s after a retained custom clone directory is removed', async (tool) => {
    const policy = await setupClonePolicy(true);
    await expect(policy.execute(tool, { pattern: '*.md' })).rejects.toThrow();

    rmSync(policy.clone, { recursive: true });

    expect(existsSync(getCloneMetaPath(policy.repository, policy.task.branch!))).toBe(true);
    await expect(policy.execute(tool, { pattern: '*.md' })).resolves.toBeUndefined();
    expect(await policy.evaluate('edit', [join(policy.clone, 'new.md')], 'allow')).toBe('deny');
  });

  it.each(['', 'child'])('keeps a dangling clone boundary during a repository search (suffix=%s)', async (suffix) => {
    const policy = await setupClonePolicy(true, false);
    symlinkSync(join(policy.root, 'absent'), policy.clone, 'dir');
    saveCloneMeta(policy.repository, policy.task.branch!, join(policy.clone, suffix));

    await expect(policy.execute('grep', { pattern: '*.md' })).rejects.toThrow();
  });

  it('denies external directory and recursive search requests when a clone location is unknown', async () => {
    const policy = await setupClonePolicy(true);
    const metadata = getCloneMetaPath(policy.repository, policy.task.branch!);
    writeFileSync(metadata, '{');

    expect(await policy.evaluate('external_directory', [join(policy.repository, '*')], 'allow')).toBe('deny');
    await expect(policy.execute('grep', { pattern: '*.md' })).rejects.toThrow();
  });

  it('keeps access to ordinary workspace root files when malformed metadata leaves a nested clone unidentified', async () => {
    const policy = await setupClonePolicy(true);
    const workspaceFile = join(policy.repository, 'README.md');
    const retainedFile = join(policy.clone, 'README.md');
    writeFileSync(workspaceFile, 'WORKSPACE');
    writeFileSync(retainedFile, 'REPORT');
    writeFileSync(getCloneMetaPath(policy.repository, policy.task.branch!), '{');

    for (const action of ['read', 'edit']) {
      expect(await policy.evaluate(action, [workspaceFile], 'allow')).toBe('allow');
      expect(await policy.evaluate(action, [retainedFile], 'allow')).toBe('deny');
      expect(await policy.evaluate(action, [join(policy.repository, 'missing.md')], 'allow')).toBe('deny');
    }
  });

  it('preserves read-only access to a verified clone root file when other metadata is malformed', async () => {
    const policy = await setupClonePolicy(true);
    policy.saveTasks([policy.task]);
    const damagedBranch = 'takt/damaged';
    saveCloneMeta(policy.repository, damagedBranch, join(policy.repository, 'damaged'));
    writeFileSync(getCloneMetaPath(policy.repository, damagedBranch), '{');
    const cloneFile = join(policy.clone, 'README.md');
    writeFileSync(cloneFile, 'REPORT');

    expect(await policy.evaluate('read', [cloneFile], 'allow')).toBe('allow');
    expect(await policy.evaluate('edit', [cloneFile], 'allow')).toBe('deny');
  });

  it('allows logs and reports owned only by the second registered repository and revokes them on the same session', async () => {
    const policy = await setupClonePolicy(false, true, 2);
    expect(policy.metadata.takt.workspaceDirectories).toEqual(policy.registeredRepositories);
    expect(await readWatchTasks(policy.foreignRepository)).toEqual([]);
    expect(new GoalStore(policy.foreignRepository).find(goalId)).toBeUndefined();
    policy.saveTasks([policy.task]);
    const resources = [join(policy.logDirectory, '*'), join(policy.reportDirectory, '*')];
    expect(await policy.evaluate('external_directory', resources)).toBe('allow');
    policy.saveTasks([]);
    expect(await policy.evaluate('external_directory', resources, 'allow')).toBe('deny');
    if (typeof policy.cleanup === 'function') await policy.cleanup();
  });
  it('rechecks saved clone ownership after creation and removal on the same session', async () => {
    const policy = await setupClonePolicy(false, false);
    const resources = [join(policy.logDirectory, '*'), join(policy.reportDirectory, '*')];
    expect(await policy.evaluate('external_directory', resources)).toBe('deny');
    policy.createClone();
    policy.saveTasks([policy.task]);
    expect(await readWatchTasks(policy.repository)).toEqual([policy.task]);
    expect(policy.store.find(goalId)?.id).toBe(goalId);
    expect(await policy.evaluate('external_directory', resources)).toBe('allow');
    policy.saveTasks([]);
    expect(await policy.evaluate('external_directory', resources, 'allow')).toBe('deny');
    policy.saveTasks([{ ...policy.task, status: 'failed' }]);
    expect(await policy.evaluate('external_directory', resources)).toBe('allow');
    rmSync(join(policy.repository, '.takt', 'goals', goalId), { recursive: true });
    expect(await policy.evaluate('external_directory', resources, 'allow')).toBe('deny');
    if (typeof policy.cleanup === 'function') await policy.cleanup();
  });
  it.each([true, 'standard'] as const)('denies retained nested clone reads and writes after task removal (layout=%s)', async (layout) => {
    const policy = await setupClonePolicy(layout);
    const existing = join(policy.reportDirectory, 'report.md');
    const created = join(policy.clone, 'new.md');
    writeFileSync(existing, 'REPORT');
    expect(await policy.evaluate('external_directory', [join(policy.reportDirectory, '*')], 'allow')).toBe('deny');
    expect(await policy.evaluate('read', [relative(policy.repository, existing)], 'allow')).toBe('deny');
    policy.saveTasks([policy.task]);
    expect(await policy.evaluate('external_directory', [join(policy.reportDirectory, '*')])).toBe('allow');
    expect(await policy.evaluate('read', [relative(policy.repository, existing)], 'allow')).toBe('allow');
    policy.saveTasks([]);
    expect(existsSync(policy.clone)).toBe(true);
    expect(existsSync(getCloneMetaPath(policy.repository, policy.task.branch!))).toBe(true);
    expect(await policy.evaluate('external_directory', [join(policy.reportDirectory, '*')], 'allow')).toBe('deny');
    expect(await policy.evaluate('read', [relative(policy.repository, existing)], 'allow')).toBe('deny');
    for (const path of [existing, created]) {
      const effect = await policy.evaluate('edit', [relative(policy.repository, path)], 'allow');
      if (effect === 'allow') writeFileSync(path, 'modified');
      expect(effect).toBe('deny');
    }
    expect(readFileSync(existing, 'utf8')).toBe('REPORT');
    expect(existsSync(created)).toBe(false);
    expect(await policy.evaluate('read', ['main.ts'], 'allow')).toBe('allow');
    expect(await policy.evaluate('edit', ['main.ts'], 'allow')).toBe('allow');
    expect(await policy.evaluate('read', ['main.ts'], 'deny')).toBe('deny');
    expect(await policy.evaluate('edit', ['main.ts'], 'deny')).toBe('deny');
  });
  it.each(['foreign repository', 'missing goal', 'missing goal id', 'missing clone path', 'relative clone path', 'file clone path', 'deleted clone'])(
    'denies clone access with %s instead of a valid saved assignment', async (condition) => {
      const policy = await setupClonePolicy();
      let task = policy.task;
      let resources = [join(policy.logDirectory, '*')];
      if (condition === 'foreign repository') {
        await new GoalStore(policy.foreignRepository).create(goalRecord());
        saveCloneMeta(policy.foreignRepository, task.branch!, policy.clone);
        policy.saveTasks([task], policy.foreignRepository);
      } else {
        if (condition === 'missing goal') rmSync(join(policy.repository, '.takt', 'goals', goalId), { recursive: true });
        if (condition === 'missing goal id') { const { goal_id: _goal, ...rest } = task; task = rest; }
        if (condition === 'missing clone path') { const { worktree_path: _path, ...rest } = task; task = rest; }
        if (condition === 'relative clone path') task = { ...task, worktree_path: '../opaque-directory' };
        if (condition === 'file clone path') {
          const file = join(policy.root, 'file');
          writeFileSync(file, 'not a clone');
          task = { ...task, worktree_path: file };
          resources = [join(file, '*')];
        }
        if (condition === 'deleted clone') rmSync(policy.clone, { recursive: true });
        policy.saveTasks([task]);
      }
      expect(await policy.evaluate('external_directory', resources, 'allow')).toBe('deny');
    },
  );

  it.each(['branch', 'clonePath'])('rechecks changed clone metadata %s on the same session', async (field) => {
    const policy = await setupClonePolicy();
    policy.saveTasks([policy.task]);
    const resources = [join(policy.reportDirectory, '*')];
    expect(await policy.evaluate('external_directory', resources)).toBe('allow');
    const unrelated = join(policy.root, 'other-clone');
    mkdirSync(unrelated);
    const metadata = { branch: policy.task.branch!, clonePath: policy.clone,
      [field]: field === 'branch' ? 'takt/other' : unrelated };
    writeFileSync(getCloneMetaPath(policy.repository, policy.task.branch!), JSON.stringify(metadata));
    expect(await policy.evaluate('external_directory', resources, 'allow')).toBe('deny');
    saveCloneMeta(policy.repository, policy.task.branch!, policy.clone);
    expect(await policy.evaluate('external_directory', resources)).toBe('allow');
  });

  it('rejects unrelated names, parent access, symlink escapes and mixed requests beside an owned clone', async () => {
    const policy = await setupClonePolicy();
    policy.saveTasks([policy.task]);
    const unrelated = join(policy.root, 'takt-unowned-clone');
    mkdirSync(unrelated);
    symlinkSync(unrelated, join(policy.clone, 'escape'), 'dir');
    for (const resources of [
      [join(unrelated, '*')], [join(policy.root, '*')], [join(policy.clone, 'escape', '*')],
      [join(policy.logDirectory, '*'), join(unrelated, '*')], [],
    ]) {
      expect(await policy.evaluate('external_directory', resources, 'allow')).toBe('deny');
    }
    expect(await policy.evaluate('external_directory', [join(policy.reportDirectory, '*')])).toBe('allow');
  });

  it.each([false, true])('denies clone edits after read approval while preserving normal workspace edits (nested=%s)', async (nested) => {
    const policy = await setupClonePolicy(nested);
    policy.saveTasks([policy.task]);
    expect(await policy.evaluate('external_directory', [join(policy.reportDirectory, '*')])).toBe('allow');
    const existing = join(policy.reportDirectory, 'report.md');
    const created = join(policy.clone, 'new-file.ts');
    writeFileSync(existing, 'original');
    for (const path of [existing, created]) {
      const effect = await policy.evaluate('edit', [path], 'allow');
      if (effect === 'allow') writeFileSync(path, 'modified');
      expect(effect).toBe('deny');
    }
    expect(readFileSync(existing, 'utf8')).toBe('original');
    expect(existsSync(created)).toBe(false);
    expect(await policy.evaluate('edit', [join(policy.repository, 'main.ts')], 'allow')).toBe('allow');
    expect(await policy.evaluate('edit', [join(policy.repository, 'main.ts')], 'deny')).toBe('deny');
  });

  it.each(['tasks', 'goal'])('does not keep a previous clone approval after saved %s data becomes invalid', async (artifact) => {
    const policy = await setupClonePolicy();
    policy.saveTasks([policy.task]);
    const resources = [join(policy.reportDirectory, '*')];
    expect(await policy.evaluate('external_directory', resources)).toBe('allow');
    const path = artifact === 'tasks' ? join(policy.repository, '.takt', 'tasks.yaml')
      : join(policy.repository, '.takt', 'goals', goalId, 'goal.json');
    writeFileSync(path, '{');
    const [result] = await Promise.allSettled([policy.evaluate('external_directory', resources, 'allow')]);
    if (result.status === 'fulfilled') expect(result.value).toBe('deny');
    else expect(result.reason).toBeInstanceOf(Error);
  });
});

describe('OpenCode v2 transport', () => {
  it('uses the selected agent model before the session or global default', async () => {
    api.agent.list.mockResolvedValue({ data: [{ id: 'takt', name: 'takt', model: { providerID: 'probe', id: 'agent-model', variant: 'high' } }] });
    const transport = await createV2Transport('http://localhost', 'password');

    await expect(transport.resolveModel?.({ directory: '/work', agent: 'takt' })).resolves.toEqual({
      providerID: 'probe', modelID: 'agent-model', variant: 'high',
    });
    expect(api.agent.list).toHaveBeenCalledWith({ location: { directory: '/work' } }, undefined);
    expect(api.session.get).not.toHaveBeenCalled();
    expect(api.model.default).not.toHaveBeenCalled();
  });

  it('keeps the model on a resumed session when the agent has no model override', async () => {
    api.session.get.mockResolvedValue({
      id: 's1', location: { directory: '/work' }, model: { providerID: 'probe', id: 'session-model', variant: 'high' },
    });
    const transport = await createV2Transport('http://localhost', 'password');

    await expect(transport.resolveModel?.({ directory: '/work', sessionID: 's1', agent: 'takt' })).resolves.toEqual({
      providerID: 'probe', modelID: 'session-model', variant: 'high',
    });
    expect(api.model.default).not.toHaveBeenCalled();
  });

  it('uses the model.default data object for a new session', async () => {
    const transport = await createV2Transport('http://localhost', 'password');

    await expect(transport.resolveModel?.({ directory: '/work', agent: 'takt' })).resolves.toEqual({
      providerID: 'probe', modelID: 'runtime-default',
    });
    expect(api.model.default).toHaveBeenCalledWith({ location: { directory: '/work' } }, undefined);
  });

  it('fails when the v2 runtime reports no default model', async () => {
    api.model.default.mockResolvedValue({ location: { directory: '/work' }, data: null });
    await expect((await createV2Transport('http://localhost', 'password')).resolveModel?.({
      directory: '/work',
    })).rejects.toThrow('no default model');
  });

  it('updates system and permissions for each phase on the same session', async () => {
    const transport = await createV2Transport('http://localhost', 'password');
    await transport.session.promptAsync(prompt);
    expect(api.session.update).toHaveBeenLastCalledWith({ sessionID: 's1',
      permissions: [{ action: '*', resource: '*', effect: 'deny' }, { action: 'read', resource: '*', effect: 'allow' }, { action: 'external_directory', resource: '*', effect: 'deny' }],
      metadata: { preserved: 1, takt: { system: 'review persona', tools: { read: true, write: false, shell: false, subagent: false } } },
    }, undefined);
    await transport.session.promptAsync({ ...prompt, system: 'report persona', tools: { write: true } });
    expect(api.session.update).toHaveBeenLastCalledWith(expect.objectContaining({
      permissions: [{ action: '*', resource: '*', effect: 'deny' }, { action: 'edit', resource: '*', effect: 'allow' }, { action: 'external_directory', resource: '*', effect: 'deny' }],
      metadata: { preserved: 1, takt: { system: 'report persona', tools: { write: true } } },
    }), undefined);
    expect(api.session.prompt).toHaveBeenCalledTimes(2);
  });

  it('allows the TAKT context directory while keeping other external paths denied', async () => {
    const { contextDirectory, canonicalContextDirectory } = createExternalContextDirectory();
    const transport = await createV2Transport('http://localhost', 'password');
    await transport.session.promptAsync({
      ...prompt,
      externalDirectoryAllowlist: [contextDirectory],
    });

    const permissions = api.session.update.mock.calls[0]![0].permissions as Array<{
      action: string; resource: string; effect: string;
    }>;
    expect(permissions.slice(-3)).toEqual([
      { action: 'external_directory', resource: '*', effect: 'deny' },
      { action: 'external_directory', resource: join(canonicalContextDirectory, '*'), effect: 'allow' },
      { action: 'edit', resource: join(canonicalContextDirectory, '*'), effect: 'deny' },
    ]);
  });

  it.each([true, false])('allows workspace directories without changing the prompt edit capability (editable=%s)', async (editable) => {
    const context = createExternalContextDirectory();
    const repositoryB = createExternalContextDirectory();
    const repositoryC = createExternalContextDirectory();
    const transport = await createV2Transport('http://localhost', 'password');
    const input = {
      ...prompt, tools: { read: true, write: editable, edit: editable, bash: false },
      externalDirectoryAllowlist: [context.contextDirectory],
      workspaceAccess: { ownerId: 'workspace-conversation', directories: [repositoryB.contextDirectory, repositoryC.contextDirectory] },
    };

    await transport.session.promptAsync(input);

    const permissions = api.session.update.mock.calls[0]![0].permissions as Array<{
      action: string; resource: string; effect: string;
    }>;
    expect(permissions.filter((rule) => rule.action === 'external_directory')).toEqual([
      { action: 'external_directory', resource: '*', effect: 'ask' },
    ]);
    expect(api.session.update.mock.calls[0]![0].metadata.takt).toMatchObject({
      workspaceDirectories: [repositoryB.canonicalContextDirectory, repositoryC.canonicalContextDirectory].sort(),
      contextDirectories: [context.canonicalContextDirectory],
    });
    const editRules = permissions.filter((rule) => rule.action === 'edit');
    expect(editRules).toEqual([
      ...(editable ? [{ action: 'edit', resource: '*', effect: 'allow' }] : []),
      { action: 'edit', resource: join(context.canonicalContextDirectory, '*'), effect: 'deny' },
    ]);
    expect(api.session.prompt).toHaveBeenCalledOnce();
  });

  it('keeps context edits denied when the context is inside a writable workspace repository', async () => {
    const context = createExternalContextDirectory();
    const repository = realpathSync(join(context.canonicalContextDirectory, '..'));
    const input = {
      ...prompt, tools: { read: true, write: true },
      externalDirectoryAllowlist: [context.contextDirectory],
      workspaceAccess: { ownerId: 'workspace-conversation', directories: [repository] },
    };

    await (await createV2Transport('http://localhost', 'password')).session.promptAsync(input);

    const permissions = api.session.update.mock.calls[0]![0].permissions as Array<{
      action: string; resource: string; effect: string;
    }>;
    expect(permissions).toContainEqual({ action: 'external_directory', resource: '*', effect: 'ask' });
    expect(permissions.filter((rule) => rule.action === 'edit')).toEqual([
      { action: 'edit', resource: '*', effect: 'allow' },
      { action: 'edit', resource: join(context.canonicalContextDirectory, '*'), effect: 'deny' },
    ]);
  });

  it('keeps configured read-only references denied for edits in a writable workspace session', async () => {
    const repository = createExternalContextDirectory();
    const reference = createExternalContextDirectory();
    const input = {
      ...prompt,
      tools: { read: true, write: true, edit: true, bash: false },
      workspaceAccess: { ownerId: 'workspace-conversation', directories: [repository.contextDirectory] },
      readonlyDirectories: [reference.contextDirectory],
    };

    await (await createV2Transport('http://localhost', 'password')).session.promptAsync(input);

    const update = api.session.update.mock.calls[0]![0];
    expect(update.permissions).toContainEqual({
      action: 'edit', resource: join(reference.canonicalContextDirectory, '*'), effect: 'deny',
    });
    expect(update.metadata.takt.tools.shell).toBe(false);
    expect(update.permissions).not.toContainEqual({ action: 'shell', resource: '*', effect: 'allow' });
    expect(update.metadata.takt).toMatchObject({
      workspaceDirectories: [repository.canonicalContextDirectory],
      readonlyDirectories: [reference.canonicalContextDirectory],
    });
  });

  it('replaces workspace exceptions on the same v2 session after registration changes', async () => {
    const repositoryB = createExternalContextDirectory();
    const repositoryC = createExternalContextDirectory();
    const transport = await createV2Transport('http://localhost', 'password');
    for (const directories of [[repositoryB.contextDirectory], [repositoryC.contextDirectory]]) {
      const input = { ...prompt, tools: { read: true, write: true }, workspaceAccess: { ownerId: 'workspace-conversation', directories } };
      await transport.session.promptAsync(input);
    }

    expect(api.session.update.mock.calls.map(([input]) => ({ sessionID: input.sessionID,
      external: input.permissions.filter((rule: { action: string }) => rule.action === 'external_directory'),
      directories: input.metadata.takt.workspaceDirectories })))
      .toEqual([repositoryB, repositoryC].map((repository) => ({ sessionID: 's1', external: [
        { action: 'external_directory', resource: '*', effect: 'ask' },
      ], directories: [repository.canonicalContextDirectory] })));
  });

  it('switches to the neutral read agent while carrying interpretation instructions and read-only tools', async () => {
    await (await createV2Transport('http://localhost', '')).session.promptAsync({
      ...prompt, agent: 'takt-read', system: 'Interpret verification results.',
    });
    expect(api.session.switchAgent).toHaveBeenCalledWith({ sessionID: 's1', agent: 'takt-read' }, undefined);
    expect(api.session.update).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { preserved: 1, takt: { system: 'Interpret verification results.', tools: { read: true, write: false, shell: false, subagent: false } } },
    }), undefined);
    expect(api.session.prompt).toHaveBeenCalledOnce();
    const permissions = api.session.update.mock.calls[0]![0].permissions as Array<{ action: string; resource: string; effect: string }>;
    expect(permissions).toContainEqual({ action: '*', resource: '*', effect: 'deny' });
    expect(permissions.filter((rule) => rule.effect === 'allow')).toEqual([
      { action: 'read', resource: '*', effect: 'allow' },
    ]);
    const config = buildV2ServerConfig(undefined, undefined, '/plugin', {});
    expect(config.agents!['takt-read']!.system).toMatch(/caller.*system instructions/i);
    expect(config.agents!['takt-read']!.system).not.toMatch(/code reviewer|review code/i);
  });

  it('keeps native Skill permissions unchanged when the Skill tool is enabled', async () => {
    const transport = await createV2Transport('http://localhost', 'password');
    await transport.session.promptAsync({ ...prompt, tools: { read: true, skill: true, write: false } });
    const rules = api.session.update.mock.calls[0]![0].permissions as Array<{ action: string; resource: string; effect: string }>;
    expect(rules.filter((rule) => rule.action === 'skill' || rule.action === '*')).toEqual([]);
    expect(rules).toContainEqual({ action: 'read', resource: '*', effect: 'allow' });
    expect(api.session.update.mock.calls[0]![0].metadata.takt.tools).toMatchObject({ skill: true });
    expect(api.session.prompt).toHaveBeenCalledWith({ sessionID: 's1', text: 'review' }, undefined);
  });

  it('refuses prompts when the session policy plugin failed to activate', async () => {
    api.plugin.list.mockResolvedValue({ data: [{ id: 'takt.session', state: { status: 'failed' } }] });
    await expect((await createV2Transport('http://localhost', '')).session.promptAsync(prompt)).rejects.toThrow('refusing');
    expect(api.session.prompt).not.toHaveBeenCalled();
    expect(api.session.update).not.toHaveBeenCalled();
  });

  it('waits for cold plugin activation before sending the prompt', async () => {
    api.plugin.list.mockResolvedValueOnce({ data: [] });
    await (await createV2Transport('http://localhost', '')).session.promptAsync(prompt);
    expect(api.plugin.list).toHaveBeenCalledTimes(2);
    expect(api.session.prompt).toHaveBeenCalledOnce();
  });

  it.each(['model resolution', 'prompt'] as const)('invalidates a protected server without removing a session when activation fails during %s', async (operation) => {
    const onInitializationError = vi.fn();
    api.plugin.list.mockResolvedValue({ data: [{ id: 'takt.session', state: { status: 'failed' } }] });
    const transport = await createV2Transport('http://localhost', 'fixture-password', [], onInitializationError);
    const result = operation === 'model resolution' ? transport.resolveModel!({ directory: '/work' })
      : transport.session.promptAsync(prompt);
    await expect(result).rejects.toThrow('relay protection did not initialize');
    expect(onInitializationError).toHaveBeenCalledOnce();
    expect(api.session.remove).not.toHaveBeenCalled();
    expect(api.session.prompt).not.toHaveBeenCalled();
  });

  const mcpApprovals = [
    { label: 'configured servers', input: { ...prompt, allowConfiguredMcpTools: true } },
    { label: 'explicit server', input: { ...prompt, allowedMcpServers: ['probe'] } },
    { label: 'explicit tool', input: { ...prompt, allowedMcpToolServers: ['probe'], tools: { probe_echo: true } } },
  ];

  it.each(mcpApprovals.flatMap(({ label, input }) => ['failed', 'needs_auth'].map((status) => ({ label, input, status }))))(
    'returns $status for $label while the sibling prompt continues', async ({ input, status }) => {
      const onInitializationError = vi.fn();
      api.rpc.call.mockResolvedValueOnce({ output: [] }).mockResolvedValue({ output: [{ id: 'probe_echo', namespace: 'probe' }] });
      api.mcp.list.mockResolvedValueOnce({ data: [{ name: 'probe', status: { status } }] })
        .mockResolvedValueOnce({ data: [{ name: 'probe', status: { status: 'connected' } }] });
      const transport = await createV2Transport('http://localhost', 'fixture-password', ['probe'], onInitializationError);
      const [failed, sibling] = await Promise.allSettled([
        transport.session.promptAsync(input),
        transport.session.promptAsync({ ...input, sessionID: 'sibling' }),
      ]);
      expect(failed).toMatchObject({ status: 'rejected', reason: { name: 'OpenCodeMcpConnectionError', message: `OpenCode v2 MCP server probe is ${status}` } });
      expect(sibling.status).toBe('fulfilled');
      expect(onInitializationError).not.toHaveBeenCalled();
      expect(api.session.prompt).toHaveBeenCalledExactlyOnceWith({ sessionID: 'sibling', text: 'review' }, undefined);
    },
  );

  it('waits for removal of a new protected session when activation is cancelled', async () => {
    const controller = new AbortController();
    const cancelled = new Error('fixture cancellation');
    const removal = deferred();
    const onInitializationError = vi.fn();
    api.session.create.mockResolvedValueOnce({ id: 'created-session' });
    api.plugin.list.mockImplementationOnce((_input, { signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    api.session.remove.mockReturnValueOnce(removal.promise);
    const transport = await createV2Transport('http://localhost', 'fixture-password', [], onInitializationError);
    const created = transport.session.create({ directory: '/work' }, { signal: controller.signal });
    const settled = vi.fn();
    void created.then(settled, settled);
    await vi.waitFor(() => expect(api.plugin.list).toHaveBeenCalledOnce());
    controller.abort(cancelled);

    await vi.waitFor(() => expect(api.session.remove).toHaveBeenCalledOnce());
    const [request, { signal }] = api.session.remove.mock.calls[0]!;
    expect(request).toEqual({ sessionID: 'created-session' });
    expect(signal.aborted).toBe(false);
    expect(settled).not.toHaveBeenCalled();
    removal.resolve();
    await expect(created).rejects.toBe(cancelled);
    expect(api.session.prompt).not.toHaveBeenCalled();
    expect(onInitializationError).not.toHaveBeenCalled();
  });

  it('returns the new protected session only after activation succeeds', async () => {
    const activation = deferred<{ data: Array<{ id: string; state: { status: string } }> }>();
    const onInitializationError = vi.fn();
    api.session.create.mockResolvedValueOnce({ id: 'created-session' });
    api.plugin.list.mockReturnValueOnce(activation.promise);
    const transport = await createV2Transport('http://localhost', 'fixture-password', [], onInitializationError);
    const created = transport.session.create({ directory: '/work' });
    const settled = vi.fn();
    void created.then(settled, settled);
    await vi.waitFor(() => expect(api.plugin.list).toHaveBeenCalledOnce());
    expect(settled).not.toHaveBeenCalled();
    activation.resolve({ data: [{ id: 'takt.session', state: { status: 'active' } }] });
    await expect(created).resolves.toEqual({ data: { id: 'created-session' } });
    expect(api.session.remove).not.toHaveBeenCalled();
    expect(onInitializationError).not.toHaveBeenCalled();
  });

  it('removes the new protected session on initialization failure even without a caller signal', async () => {
    const onInitializationError = vi.fn();
    api.session.create.mockResolvedValueOnce({ id: 'created-session' });
    api.plugin.list.mockResolvedValueOnce({ data: [{ id: 'takt.session', state: { status: 'failed' } }] });
    const transport = await createV2Transport('http://localhost', 'fixture-password', [], onInitializationError);

    await expect(transport.session.create({ directory: '/work' })).rejects.toThrow('relay protection did not initialize');
    expect(api.session.remove).toHaveBeenCalledExactlyOnceWith(
      { sessionID: 'created-session' }, { signal: expect.objectContaining({ aborted: false }) },
    );
    expect(onInitializationError).toHaveBeenCalledOnce();
  });

  it('initializes the protected location before resolving the model', async () => {
    const onInitializationError = vi.fn();
    const transport = await createV2Transport('http://localhost', 'fixture-password', [], onInitializationError);
    await expect(transport.resolveModel?.({ directory: '/work', agent: 'takt' })).resolves.toEqual({
      providerID: 'probe', modelID: 'runtime-default',
    });
    expect(api.location.get).toHaveBeenCalledWith({ location: { directory: '/work' } }, expect.anything());
    expect(api.location.get.mock.invocationCallOrder[0]).toBeLessThan(api.plugin.list.mock.invocationCallOrder[0]!);
    expect(api.plugin.list.mock.invocationCallOrder[0]).toBeLessThan(api.agent.list.mock.invocationCallOrder[0]!);
    expect(onInitializationError).not.toHaveBeenCalled();
  });

  it('adds a narrow external context rule to the v2 server configuration', () => {
    const { contextDirectory, canonicalContextDirectory } = createExternalContextDirectory();
    const config = buildV2ServerConfig(undefined, undefined, '/plugin', {}, false, [contextDirectory]);
    expect(config.permissions).toEqual([
      { action: 'external_directory', resource: '*', effect: 'deny' },
      { action: 'external_directory', resource: join(canonicalContextDirectory, '*'), effect: 'allow' },
      { action: 'edit', resource: join(canonicalContextDirectory, '*'), effect: 'deny' },
    ]);
  });

  it('waits for MCP catalog registration before exposing an allowed tool', async () => {
    api.rpc.call.mockResolvedValueOnce({ output: [] }).mockResolvedValue({ output: [{ id: 'probe_echo', namespace: 'probe' }] });
    await (await createV2Transport('http://localhost', '')).session.promptAsync({ ...prompt, tools: { probe_echo: true } });
    expect(api.rpc.call).toHaveBeenCalledTimes(2);
    expect(api.session.update).toHaveBeenCalledWith(expect.objectContaining({ metadata: {
      preserved: 1, takt: { system: 'review persona', tools: { probe_echo: true } },
    } }), undefined);
  });

  it('exposes configured MCP tools only when discovery is explicitly enabled', async () => {
    api.rpc.call.mockResolvedValue({ output: [{ id: 'probe_echo', namespace: 'probe' }, { id: 'probe_other_tool', namespace: 'probe_other' }] });
    api.mcp.list.mockResolvedValue({ data: [{ name: 'probe', status: { status: 'connected' } }] });
    await (await createV2Transport('http://localhost', '', ['probe'])).session.promptAsync({ ...prompt, allowConfiguredMcpTools: true });
    expect(api.session.update).toHaveBeenCalledWith(expect.objectContaining({ metadata: {
      preserved: 1, takt: { system: 'review persona', tools: { read: true, write: false, shell: false, subagent: false, probe_echo: true } },
    } }), undefined);
  });

  it.each([
    { server: 'backlog__main', similar: 'backlog' },
    { server: 'queue_', similar: 'queue' },
  ])('waits for the registered tools of the approved server $server and enables only its namespace', async ({ server, similar }) => {
    const approved = [{ id: `${server}_get_issue`, namespace: server }, { id: `${server}_add_issue`, namespace: server }];
    const similarTool = { id: `${similar}_get_issue`, namespace: similar };
    api.rpc.call.mockResolvedValueOnce({ output: [similarTool] }).mockResolvedValue({ output: [similarTool, ...approved] });
    await (await createV2Transport('http://localhost', '')).session.promptAsync({ ...prompt, allowedMcpServers: [server] });
    expect(api.rpc.call).toHaveBeenCalledTimes(2);
    const update = api.session.update.mock.calls[0]![0] as { permissions: Array<{ action: string; effect: string }>; metadata: { takt: { tools: Record<string, boolean> } } };
    expect(update.metadata.takt.tools).toMatchObject({ [approved[0]!.id]: true, [approved[1]!.id]: true });
    expect(update.metadata.takt.tools[similarTool.id]).toBeUndefined();
    const allowed = update.permissions.filter((rule) => rule.effect === 'allow').map((rule) => rule.action);
    expect(allowed).toEqual(expect.arrayContaining(approved.map((tool) => tool.id)));
    expect(allowed).not.toContain(similarTool.id);
    expect(api.session.prompt).toHaveBeenCalledOnce();
  });

  it('keeps waiting while an approved server has not registered any tool', async () => {
    vi.useFakeTimers();
    try {
      api.rpc.call.mockResolvedValue({ output: [{ id: 'backlog_get_issue', namespace: 'backlog' }] });
      const sent = (await createV2Transport('http://localhost', '')).session.promptAsync({ ...prompt, allowedMcpServers: ['backlog__main'] });
      const settled = sent.then(() => 'sent', (error: unknown) => String(error));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(api.session.prompt).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(settled).resolves.toMatch(/abort|timeout/i);
      expect(api.session.prompt).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a session from a different directory', async () => {
    api.session.get.mockResolvedValue({ location: { directory: '/other' } });
    await expect((await createV2Transport('http://localhost', '')).session.promptAsync(prompt)).rejects.toThrow('different directory');
    expect(api.session.prompt).not.toHaveBeenCalled();
  });

  it('routes only the selected session and maps successful execution to completion', async () => {
    api.event.subscribe.mockReturnValue((async function* () {
      yield { type: 'server.connected' };
      yield { type: 'session.execution.succeeded', data: { sessionID: 'other' } };
      yield { type: 'session.execution.succeeded', data: { sessionID: 's1' } };
    })());
    const { stream } = await (await createV2Transport('http://localhost', '')).event.subscribe({ directory: '/work', sessionID: 's1' }, {});
    const events = [];
    for await (const event of stream) events.push(event);
    expect(events).toEqual([{ type: 'session.idle', properties: { sessionID: 's1' } }]);
  });

  it.each([
    { name: 'read', tool: 'read', input: { path: '/context/specifications/gherkin.feature' } },
    { name: 'shell', tool: 'bash', input: { command: 'cat /context/specifications/gherkin.feature' } },
  ])('$name の実引数と ID を結果より先に provider ログへ記録する', async ({ name, tool, input }) => {
    const logsDir = mkdtempSync(join(tmpdir(), 'takt-opencode-tool-input-'));
    temporaryDirectories.push(logsDir);
    const logger = createProviderEventLogger({ logsDir, sessionId: 's1', runId: 'run', enabled: true });
    const data = { sessionID: 's1', assistantMessageID: 'm1', id: 'tool-1' };
    const durable = { aggregateID: 's1', seq: 1, version: 1 } as const;
    const source: V2Event[] = [
      { type: 'session.tool.input.started', id: 'e1', created: 1, durable, data: { ...data, name } },
      { type: 'session.tool.input.delta', id: 'e2', created: 2, data: { ...data, delta: JSON.stringify(input).slice(0, 12) } },
      { type: 'session.tool.input.ended', id: 'e3', created: 3, durable: { ...durable, seq: 2 }, data: { ...data, text: JSON.stringify(input) } },
      { type: 'session.tool.called', id: 'e4', created: 4, durable: { ...durable, seq: 3 }, data: { ...data, input, executed: false } },
      { type: 'session.tool.progress', id: 'e5', created: 5, data: { ...data, metadata: { title: '仕様読み取り' } } },
      { type: 'session.tool.success', id: 'e6', created: 6, durable: { ...durable, seq: 4, version: 2 },
        data: { ...data, content: [{ type: 'text', text: '仕様本文' }], executed: false } },
    ];
    api.event.subscribe.mockReturnValue((async function* () {
      yield { type: 'server.connected' };
      yield* source;
    })());
    const state = createStreamTrackingState();
    const { stream } = await (await createV2Transport('http://localhost', '')).event.subscribe({ directory: '/work', sessionID: 's1' }, {});
    for await (const event of stream) {
      const updated = event as OpenCodeMessagePartUpdatedEvent;
      expect(updated.type).toBe('message.part.updated');
      handlePartUpdated(updated.properties.part, updated.properties.delta,
        (output) => logger.logEvent({ provider: 'opencode', providerModel: 'test', step: 'inspect' }, output), state);
    }
    const records = readFileSync(logger.filepath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as ProviderEventLogRecord);
    expect(records.map((record) => record.event_type)).toEqual(['tool_use', 'tool_result']);
    expect(records[0]?.data).toEqual({ tool, id: data.id, input: name === 'read' ? { ...input, filePath: input.path } : input });
    expect(records[1]?.data).toEqual({ id: data.id, content: '仕様本文', isError: false });
  });

  it('waits for interruption before completing abort', async () => {
    const order: string[] = [];
    api.session.interrupt.mockImplementation(async () => { order.push('interrupt'); });
    api.session.wait.mockImplementation(async () => { order.push('wait'); });
    await (await createV2Transport('http://localhost', '')).session.abort({ sessionID: 's1', directory: '/work' }, {});
    expect(order).toEqual(['interrupt', 'wait']);
  });

  it('uses an opaque pagination cursor without resending the order', async () => {
    api.message.list.mockResolvedValueOnce({ data: [], cursor: { next: 'page2' } }).mockResolvedValueOnce({ data: [], cursor: { next: null } });
    await (await createV2Transport('http://localhost', '')).session.messages({ sessionID: 's1', directory: '/work' });
    expect(api.message.list).toHaveBeenNthCalledWith(1, { sessionID: 's1', order: 'asc', limit: 100 }, undefined);
    expect(api.message.list).toHaveBeenNthCalledWith(2, { sessionID: 's1', cursor: 'page2', limit: 100 }, undefined);
  });

  it('drops session state records so the turn ends on the assistant message', async () => {
    const time = { created: 1 };
    api.message.list.mockResolvedValueOnce({ data: [
      { type: 'agent-switched', id: 'm1', time },
      { type: 'model-switched', id: 'm2', time },
      { type: 'system', id: 'm3', text: 'update', time },
      { type: 'user', id: 'm4', time },
      { type: 'assistant', id: 'm5', content: [{ type: 'text', text: 'done' }], time },
      { type: 'location-switched', id: 'm6', time },
      { type: 'idle', id: 'm7', time },
    ], cursor: { next: null } });
    const result = await (await createV2Transport('http://localhost', '')).session.messages({ sessionID: 's1', directory: '/work' });
    expect(result.data?.map((message) => [message.info.id, message.info.role])).toEqual([
      ['m3', 'user'], ['m4', 'user'], ['m5', 'assistant'],
    ]);
  });

  it('carries the session ID and rejection decision on permissions', async () => {
    await (await createV2Transport('http://localhost', '')).permission.reply({ sessionID: 's1', requestID: 'p1', reply: 'reject', directory: '/work' }, {});
    expect(api.permission.reply).toHaveBeenCalledWith({ sessionID: 's1', requestID: 'p1', decision: 'reject' }, {});
  });
});

describe('OpenCode v2 events and configuration', () => {
  it('supplies report instructions without prohibiting formal specification fences', () => {
    const config = buildV2ServerConfig(undefined, undefined, '/plugin', {});
    const reportPrompt = config.agents!['takt-report']!.system;

    expect(reportPrompt).toMatch(/Do NOT enclose the entire response in a code fence unless the caller explicitly requests a fence around the entire response/i);
    expect(reportPrompt).toMatch(/Code blocks within the report are allowed when needed, including quint and alloy specification blocks/i);
    expect(reportPrompt).toMatch(/Follow the requested output format, including code fences when requested/i);
    expect(reportPrompt).not.toMatch(/^\s*-\s*(?!Do NOT\b)(?:wrap|enclose)\b[^\n]*\bentire response\b[^\n]*\bcode fence\b/im);
    expect(reportPrompt).not.toMatch(/do not wrap it in code blocks/i);
    expect(reportPrompt).not.toMatch(/simply write[^\n]*as plain text/i);
  });

  it('omits the pinned model so v2 can resolve its runtime default', () => {
    expect(buildV2ServerConfig(undefined, undefined, '/plugin', {})).not.toHaveProperty('model');
  });

  it('preserves tool errors and successful tool output for the runner guards', () => {
    const translate = v2EventTranslator();
    const data = { sessionID: 's1', assistantMessageID: 'm1', id: 't1', name: 'shell' };
    const event = (type: string, extra = {}) => translate({ type, data: { ...data, ...extra } } as V2Event);
    event('session.tool.input.started');
    event('session.tool.called', { input: { command: 'pwd' } });
    expect(event('session.tool.failed', { error: { message: 'denied' } })).toMatchObject({ properties: { part: { tool: 'bash', state: { status: 'error', error: 'denied', input: { command: 'pwd' } } } } });
    event('session.tool.input.started');
    event('session.tool.called', { input: { command: 'pwd' } });
    expect(event('session.tool.success', { content: [{ type: 'text', text: '/work' }], metadata: {} })).toMatchObject({ properties: { part: { state: { status: 'completed', output: '/work' } } } });
  });

  it.each([
    { tool: 'edit', changes: 1, failed: false, applied: true },
    { tool: 'edit', changes: 0, failed: false, applied: false },
    { tool: 'edit', changes: 1, failed: true, applied: false },
    { tool: 'read', changes: 1, failed: false, applied: false },
    { tool: 'write', changes: 0, failed: false, applied: false },
  ])('signals applied OpenCode edits without forwarding patch metadata ($tool, changes=$changes, failed=$failed)', ({
    tool, changes, failed, applied,
  }) => {
    const translate = v2EventTranslator();
    const state = createStreamTrackingState();
    const onStream = vi.fn();
    const data = { sessionID: 's1', assistantMessageID: 'm1', id: 't1', name: tool };
    const emit = (type: string, extra = {}) => {
      const event = translate({ type, data: { ...data, ...extra } } as V2Event) as OpenCodeMessagePartUpdatedEvent;
      handlePartUpdated(event.properties.part, event.properties.delta, onStream, state);
    };
    emit('session.tool.input.started');
    emit('session.tool.called', { input: { path: 'target.txt' } });
    const content = [{ type: 'text', text: 'Tool completed.' }];
    const metadata = { files: [{ file: 'target.txt', patch: '@@ -1 +1 @@\n-old\n+new', additions: changes, deletions: changes }] };
    if (failed) {
      emit('session.tool.failed', { error: { message: 'Tool failed.' }, metadata });
    } else {
      emit('session.tool.success', { content, metadata: tool === 'write' ? { truncated: false } : metadata });
    }

    expect(onStream).toHaveBeenLastCalledWith({
      type: 'tool_result',
      data: {
        id: 't1', content: failed ? 'Tool failed.' : 'Tool completed.', isError: failed,
        ...(applied ? { fileChangeApplied: true } : {}),
      },
    });
  });

  it.each([
    { type: 'session.compaction.ended', reason: 'auto', notified: true },
    { type: 'session.compaction.ended', reason: 'manual', notified: false },
    { type: 'session.compaction.started', reason: 'auto', notified: false },
    { type: 'session.compaction.failed', reason: 'auto', notified: false },
  ] as const)('translates only completed automatic compaction ($type, $reason)', ({ type, reason, notified }) => {
    const translated = v2EventTranslator()({ id: 'event-1', created: 0, durable: { aggregateID: 'session-1', seq: 1, version: 1 },
      type, data: { sessionID: 'session-1', reason, text: 'summary', error: { type: 'error', message: 'failed summary' } },
    } as V2Event);
    expect(translated).toEqual(notified
      ? { type: 'session.compacted', properties: { sessionID: 'session-1', reason: 'auto' } }
      : undefined);
  });

  it('preserves all MCP OAuth options including the callback port and redirect URI without enabling codemode', () => {
    const config = buildV2ServerConfig('p/m', undefined, '/plugin', {
      remote: {
        type: 'remote', url: 'https://example.test/mcp', enabled: false, timeout: 123,
        oauth: {
          clientId: 'client', clientSecret: 'secret', scope: 'scope',
          callbackPort: 19876, redirectUri: 'http://127.0.0.1:19876/oauth/callback',
        },
      },
    });
    expect(config.mcp?.servers?.remote).toEqual({
      type: 'remote', url: 'https://example.test/mcp', disabled: true, codemode: false, headers: undefined,
      timeout: { startup: 123, catalog: 123, execution: 123 },
      oauth: {
        client_id: 'client', client_secret: 'secret', scope: 'scope',
        callback_port: 19876, redirect_uri: 'http://127.0.0.1:19876/oauth/callback',
      },
    });
  });
});
