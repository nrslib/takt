import { beforeEach, describe, expect, it, vi } from 'vitest';
import plugin from '../infra/opencode/plugins/v2-session/index.js';
import { isOpenCodePathWithinDirectories } from '../infra/opencode/external-directories.js';
import {
  isOpenCodeManagerExternalDirectoryRequestAllowed,
  isOpenCodeManagerReadAllowed,
  isOpenCodeManagerSearchAllowed,
  resolveOpenCodeManagerAccess,
} from '../infra/opencode/manager-access.js';

vi.mock('../infra/opencode/external-directories.js', () => ({
  isOpenCodePathWithinDirectories: vi.fn(() => false),
}));
vi.mock('../infra/opencode/manager-access.js', async (original) => ({
  ...await original<typeof import('../infra/opencode/manager-access.js')>(),
  isOpenCodeManagerExternalDirectoryRequestAllowed: vi.fn(), isOpenCodeManagerReadAllowed: vi.fn(() => true),
  isOpenCodeManagerSearchAllowed: vi.fn(() => true),
  resolveOpenCodeManagerAccess: vi.fn(),
}));
beforeEach(() => {
  vi.mocked(isOpenCodePathWithinDirectories).mockReset().mockReturnValue(false);
  vi.mocked(isOpenCodeManagerExternalDirectoryRequestAllowed).mockReset();
  vi.mocked(isOpenCodeManagerReadAllowed).mockReset().mockReturnValue(true);
  vi.mocked(isOpenCodeManagerSearchAllowed).mockReset().mockReturnValue(true);
  vi.mocked(resolveOpenCodeManagerAccess).mockReset().mockResolvedValue({ cloneDirectories: [], ownedCloneDirectories: [] });
});

describe('OpenCode v2 session policy plugin', () => {
  it.each(['grep', 'glob'])('checks %s input paths before execution and leaves pattern permissions unchanged', async (tool) => {
    const { hooks } = await setup({ manager: { takt: { workspaceDirectories: ['/work'], contextDirectories: [] } }, run: {} });
    const args = { path: 'src', pattern: '/work/clone', limit: '10' };
    const request = { sessionID: 'manager', tool, input: args };
    vi.mocked(isOpenCodeManagerSearchAllowed).mockReturnValueOnce(false);
    await expect(hooks.get('execute.before')!(request)).rejects.toThrow();
    expect(isOpenCodeManagerSearchAllowed).toHaveBeenCalledWith('/work/src', { cloneDirectories: [], ownedCloneDirectories: [] });
    await hooks.get('execute.before')!({ ...request, sessionID: 'run' });
    expect(args.limit).toBe(10);
    expect(isOpenCodeManagerSearchAllowed).toHaveBeenCalledOnce();
    const permission = { sessionID: 'manager', action: tool, resources: ['/work/clone'], effect: 'deny' };
    await hooks.get('evaluate')!(permission);
    expect(permission.effect).toBe('deny');
  });

  it('evaluates the current session workspace policy even after a saved allow and preserves other actions', async () => {
    const policy = { takt: { workspaceDirectories: ['/api*'], contextDirectories: ['/context'] } };
    const { hooks } = await setup({ a: policy, other: {} });
    const request = { sessionID: 'a', action: 'external_directory', resources: ['/api*/*'], effect: 'allow' };
    vi.mocked(isOpenCodeManagerExternalDirectoryRequestAllowed).mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValueOnce(false);
    await hooks.get('evaluate')!(request);
    expect(request.effect).toBe('allow');
    expect(isOpenCodeManagerExternalDirectoryRequestAllowed).toHaveBeenLastCalledWith(['/api*/*'], ['/api*', '/context'], { cloneDirectories: [], ownedCloneDirectories: [] });
    request.resources = ['/api?/*'];
    await hooks.get('evaluate')!(request);
    expect(request.effect).toBe('deny');
    policy.takt.workspaceDirectories = [];
    request.resources = ['/api*/*']; request.effect = 'allow';
    await hooks.get('evaluate')!(request);
    expect(request.effect).toBe('deny');
    expect(isOpenCodeManagerExternalDirectoryRequestAllowed).toHaveBeenLastCalledWith(['/api*/*'], ['/context'], { cloneDirectories: [], ownedCloneDirectories: [] });
    const edit = { ...request, action: 'edit', effect: 'deny' };
    await hooks.get('evaluate')!(edit);
    expect(edit.effect).toBe('deny');
    const other = { ...request, sessionID: 'other', effect: 'ask' };
    await hooks.get('evaluate')!(other);
    expect(other.effect).toBe('ask');

    const previouslyDenied = { ...request, resources: ['/api*/*'], effect: 'deny' };
    vi.mocked(isOpenCodeManagerExternalDirectoryRequestAllowed).mockReturnValueOnce(true);
    await hooks.get('evaluate')!(previouslyDenied);
    expect(previouslyDenied.effect).toBe('deny');
    expect(isOpenCodeManagerExternalDirectoryRequestAllowed).toHaveBeenCalledTimes(3);
  });

  it.each(['/context/file.md', '/readonly/file.md'])('denies edits inside context and readonly directories (%s)', async (path) => {
    const { hooks } = await setup({ manager: { takt: {
      workspaceDirectories: ['/work'], contextDirectories: ['/context'], readonlyDirectories: ['/readonly'],
    } } });
    vi.mocked(isOpenCodePathWithinDirectories).mockReturnValue(true);
    const request = { sessionID: 'manager', action: 'edit', resources: [path], effect: 'allow' };

    await hooks.get('evaluate')!(request);

    expect(request.effect).toBe('deny');
    expect(isOpenCodePathWithinDirectories).toHaveBeenCalledWith(path, ['/context', '/readonly']);
  });

  async function setup(policies: Record<string, unknown>) {
    const hooks = new Map<string, (input: Record<string, unknown>) => Promise<void> | void>();
    const dispose = vi.fn(async () => {});
    const hook = vi.fn(async (name: string, callback: (input: Record<string, unknown>) => Promise<void> | void) => {
      hooks.set(name, callback);
      return { dispose };
    });
    const context = { permission: { hook }, session: { hook, get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({ metadata: policies[sessionID], location: { directory: '/work' } })) }, tool: { hook }, rpc: { register: vi.fn(async () => ({ dispose })) } };
    const cleanup = await plugin.setup(context as unknown as Parameters<typeof plugin.setup>[0]);
    return { hooks, cleanup, dispose };
  }

  it('checks native read paths relative to the session directory while retaining an existing deny', async () => {
    const { hooks } = await setup({ a: { takt: { workspaceDirectories: ['/work'], contextDirectories: [] } } });
    vi.mocked(isOpenCodeManagerReadAllowed).mockReturnValue(false);
    const request = { sessionID: 'a', action: 'read', resources: ['custom-clone/report.md'], effect: 'allow' };
    await hooks.get('evaluate')!(request);
    expect(request.effect).toBe('deny');
    expect(isOpenCodeManagerReadAllowed).toHaveBeenCalledWith('/work/custom-clone/report.md', { cloneDirectories: [], ownedCloneDirectories: [] });
    vi.mocked(isOpenCodeManagerReadAllowed).mockReturnValue(true);
    await hooks.get('evaluate')!(request);
    expect(request.effect).toBe('deny');
    expect(isOpenCodeManagerReadAllowed).toHaveBeenCalledOnce();
  });

  it.each(['/external/clone', '/work/custom-clone', '/work/.takt/worktrees/opaque-directory'])(
    'allows native reads throughout an owned clone without limiting them to run artifacts (%s)', async (clone) => {
      const { hooks } = await setup({ manager: { takt: { workspaceDirectories: ['/work'], contextDirectories: [] } } });
      const access = { cloneDirectories: [clone], ownedCloneDirectories: [clone] };
      vi.mocked(resolveOpenCodeManagerAccess).mockResolvedValue(access);

      for (const path of [clone, `${clone}/src`, `${clone}/src/main.ts`]) {
        const request = { sessionID: 'manager', action: 'read', resources: [path], effect: 'allow' };
        await hooks.get('evaluate')!(request);
        expect(request.effect).toBe('allow');
        expect(isOpenCodeManagerReadAllowed).toHaveBeenCalledWith(path, access);
      }
      const denied = { sessionID: 'manager', action: 'read', resources: [`${clone}/src/main.ts`], effect: 'deny' };
      await hooks.get('evaluate')!(denied);
      expect(denied.effect).toBe('deny');
    },
  );

  it('keeps parallel session instructions and tool visibility isolated', async () => {
    const { hooks } = await setup({ a: { takt: { system: 'persona A', tools: { read: true } } }, b: { takt: { system: 'persona B', tools: { write: true } } } });
    const a = { sessionID: 'a', system: [], tools: { read: {}, write: {}, execute: {} } };
    const b = { sessionID: 'b', system: [], tools: { read: {}, write: {}, execute: {} } };
    await Promise.all([hooks.get('context')!(a), hooks.get('context')!(b)]);
    expect(a).toMatchObject({ system: [{ type: 'text', text: 'persona A' }], tools: { read: {} } });
    expect(Object.keys(a.tools)).toEqual(['read']);
    expect(b).toMatchObject({ system: [{ type: 'text', text: 'persona B' }] });
    expect(Object.keys(b.tools)).toEqual(['write']);
  });

  it.each(['forward', 'reverse'])('exposes exactly read and the five manager MCP tools with %s inventory order', async (order) => {
    const names = ['read', 'takt_takt_create_goal', 'takt_takt_list_goals', 'takt_takt_get_goal', 'takt_takt_list_tasks', 'takt_takt_get_run'];
    const { hooks } = await setup({ manager: { takt: { system: '', tools: Object.fromEntries(names.map((name) => [name, true])) } } });
    const inventory = [...names, 'shell', 'write', 'skill', 'ambient_extra'];
    const orderedInventory = order === 'reverse' ? [...inventory].reverse() : inventory;
    const input = { sessionID: 'manager', system: [], tools: Object.fromEntries(orderedInventory.map((name) => [name, {}])) };
    await hooks.get('context')!(input);
    expect(new Set(Object.keys(input.tools))).toEqual(new Set(names));
  });

  it.each([undefined, {}, { takt: { system: 'persona', tools: null } }])('fails closed when policy is absent or invalid: %j', async (metadata) => {
    const { hooks } = await setup({ a: metadata });
    await expect(hooks.get('context')!({ sessionID: 'a', system: [], tools: { write: {} } })).rejects.toThrow('TAKT session policy');
  });

  it('removes the Skill description on report calls and restores it on the same session', async () => {
    const policy = { takt: { system: 'persona', tools: { read: true, skill: true } } };
    const { hooks } = await setup({ a: policy });
    const contextHook = hooks.get('context')!;
    const skill = { description: '<available_skills><skill>fixture</skill></available_skills>' };
    const first = { sessionID: 'a', system: [], tools: { read: {}, skill } };
    await contextHook(first);
    expect(first.tools.skill).toEqual(skill);
    expect(JSON.stringify(first)).toContain('<available_skills>');

    policy.takt.tools.skill = false;
    const report = { sessionID: 'a', system: [], tools: { read: {}, skill } };
    await contextHook(report);
    expect(report.tools).not.toHaveProperty('skill');
    expect(JSON.stringify(report)).not.toContain('<available_skills>');
    expect(report.tools.read).toEqual({});

    policy.takt.tools.skill = true;
    const resumed = { sessionID: 'a', system: [], tools: { read: {}, skill } };
    await contextHook(resumed);
    expect(resumed.tools.skill).toEqual(skill);
    expect(JSON.stringify(resumed)).toContain('<available_skills>');
  });

  it('coerces only safe numeric tool arguments and disposes registrations', async () => {
    const { hooks, cleanup, dispose } = await setup({});
    const request = { tool: 'read', input: { offset: '1', limit: '10.0', path: '1' } };
    await hooks.get('execute.before')!(request);
    expect(request.input).toEqual({ offset: 1, limit: 10, path: '1' });
    const invalid = { tool: 'read', input: { offset: 'bad', limit: '999999999999999999999' } };
    await hooks.get('execute.before')!(invalid);
    expect(invalid.input).toEqual({ offset: 'bad', limit: '999999999999999999999' });
    if (typeof cleanup !== 'function') throw new Error('Plugin cleanup must be callable');
    await cleanup();
    expect(dispose).toHaveBeenCalledTimes(4);
  });

  it('preserves native system instructions and instruction updates when Skill is enabled', async () => {
    const { hooks } = await setup({ a: { takt: { system: 'persona', tools: { skill: true } } } });
    const system = [{ type: 'text', text: 'Ordinary instructions\n\n<available_skills><skill>fixture</skill></available_skills>' }];
    const messages = [{ role: 'system', content: [{ type: 'text', text: '<system-update>New skills are available: fixture</system-update>' }] }];
    const request = { sessionID: 'a', system: structuredClone(system), messages: structuredClone(messages), tools: { skill: {} } };
    await hooks.get('context')!(request);
    expect(request.system).toEqual([...system, { type: 'text', text: 'persona' }]);
    expect(request.messages).toEqual(messages);
    expect(request.tools).toEqual({ skill: {} });
  });

  it('preserves persona examples, user quotations and loaded Skill results across policy changes', async () => {
    const quoted = '<available_skills><skill>sample</skill></available_skills>';
    const policy = { takt: { system: `Persona example: ${quoted}`, tools: { read: true, skill: true } } };
    const { hooks } = await setup({ a: policy });
    const system = [{ type: 'text', text: `Instructions from: AGENTS.md\nOrdinary instructions\nExample: ${quoted}` }];
    const messages = [
      { role: 'user', content: [{ type: 'text', text: `Quotation: ${quoted}` }] },
      { role: 'tool', content: [{ type: 'tool-result', name: 'skill', id: 'loaded', result: { type: 'text', value: `<skill_content>Loaded instructions: ${quoted}</skill_content>` } }] },
    ];
    for (const enabled of [true, false, true]) {
      policy.takt.tools.skill = enabled;
      const request = { sessionID: 'a', system: structuredClone(system), messages: structuredClone(messages), tools: { read: {}, skill: {} } };
      await hooks.get('context')!(request);
      expect(request.system).toEqual([...system, { type: 'text', text: policy.takt.system }]);
      expect(request.messages).toEqual(messages);
      expect(new Set(Object.keys(request.tools))).toEqual(new Set(enabled ? ['read', 'skill'] : ['read']));
    }
  });
});
