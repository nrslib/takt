import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as childProcess from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReadonlyDirectoryGuard } from '../infra/opencode/plugins/readonly-directory-guard.js';

vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});
beforeEach(async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  vi.mocked(childProcess.execFile).mockImplementation(actual.execFile);
});

const temporaryDirectories: string[] = [];

function createDirectories(): { workspace: string; reference: string } {
  const root = mkdtempSync(join(tmpdir(), 'takt-opencode-readonly-guard-'));
  temporaryDirectories.push(root);
  const workspace = join(root, 'workspace');
  const reference = join(root, 'reference');
  mkdirSync(workspace);
  mkdirSync(reference);
  writeFileSync(join(reference, 'api.ts'), 'export const api = true;');
  symlinkSync(reference, join(workspace, 'reference-link'), 'dir');
  return { workspace, reference };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('OpenCode v1 read-only directory guard', () => {
  async function managerGuard() {
    const { workspace } = createDirectories();
    const state = join(workspace, '.takt');
    mkdirSync(join(state, 'goals'), { recursive: true }); mkdirSync(join(state, 'clone-meta'));
    const tasks = join(state, 'tasks.yaml'); writeFileSync(tasks, JSON.stringify({ tasks: [] }));
    symlinkSync(state, join(workspace, 'state-link'), 'dir');
    const before = (await ReadonlyDirectoryGuard({ directory: workspace }, {
      workspaceDirectories: [workspace], readonlyDirectories: [],
    }))['tool.execute.before'];
    return { workspace, state, tasks, before };
  }

  it.each(['edit', 'write', 'patch', 'apply_patch'])('allows distinct case-sensitive names through %s and still protects authorization and Git paths', async tool => {
    const f = await managerGuard();
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
    const native = realpathSync.native;
    const ordinary = join(f.workspace, 'ordinary-state'); mkdirSync(join(ordinary, 'goals'), { recursive: true });
    const ordinaryGit = join(f.workspace, 'ordinary-git'); mkdirSync(ordinaryGit);
    const normal = join(ordinary, 'goals/note.md'), normalGit = join(ordinaryGit, 'config');
    writeFileSync(normal, 'before'); writeFileSync(normalGit, 'before');
    const record = join(f.state, 'goals/note.md'); writeFileSync(record, 'protected');
    vi.spyOn(realpathSync, 'native').mockImplementation(value => native(String(value)
      .replace(join(f.workspace, '.TAKT'), ordinary).replace(join(f.workspace, '.GIT'), ordinaryGit)));
    const args = (target: string) => tool === 'patch' || tool === 'apply_patch'
      ? { patchText: `*** Begin Patch\n*** Add File: ${target}\n+after\n*** End Patch` } : { filePath: target };
    for (const [target, physical] of [['.TAKT/goals/note.md', normal], ['.GIT/config', normalGit]]) {
      await f.before({ tool }, { args: args(target!) }); writeFileSync(physical!, 'after');
      expect(readFileSync(physical!, 'utf8')).toBe('after');
    }
    for (const target of ['.takt/goals/note.md', '.git/config']) {
      await expect(f.before({ tool }, { args: args(target) })).rejects.toThrow();
    }
    expect(readFileSync(record, 'utf8')).toBe('protected');
  });

  it('waits for a required volume lookup and rejects a mixed patch before any write on failure', async () => {
    const f = await managerGuard(); rmSync(f.tasks);
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
    const error = new Error('Volume lookup failed');
    vi.mocked(childProcess.execFile).mockImplementation(((...args: unknown[]) => {
      const callback = args[3] as (error: Error, stdout: string, stderr: string) => void;
      queueMicrotask(() => callback(error, '', ''));
      return new childProcess.ChildProcess();
    }) as typeof childProcess.execFile);
    await f.before({ tool: 'write' }, { args: { filePath: 'main.ts' } });
    const main = join(f.workspace, 'main.txt');
    const patchText = '*** Begin Patch\n*** Add File: main.txt\n+ok\n*** Add File: .takt/TASKS.YAML\n+forged\n*** End Patch';
    await expect((async () => {
      await f.before({ tool: 'apply_patch' }, { args: { patchText } }); writeFileSync(main, 'written');
    })()).rejects.toBe(error);
    expect(existsSync(main)).toBe(false); expect(existsSync(f.tasks)).toBe(false);
  });

  it.each(['edit', 'write', 'patch', 'apply_patch'])('blocks %s on existing and future authorization records while keeping ordinary edits', async tool => {
    const f = await managerGuard();
    const original = readFileSync(f.tasks);
    for (const target of ['.takt/tasks.yaml', '.takt/goals/new/goal.json', '.takt/clone-meta/new.json', '.git',
      'state-link/clone-meta/new.json']) {
      const args = tool === 'patch' || tool === 'apply_patch'
        ? { patchText: `*** Begin Patch\n*** Add File: ${target}\n+forged\n*** End Patch` } : { filePath: target };
      await expect(f.before({ tool }, { args })).rejects.toThrow();
    }
    expect(readFileSync(f.tasks)).toEqual(original);
    expect(existsSync(join(f.state, 'goals/new/goal.json'))).toBe(false);
    expect(existsSync(join(f.state, 'clone-meta/new.json'))).toBe(false);
    const args = tool === 'patch' || tool === 'apply_patch'
      ? { patchText: '*** Begin Patch\n*** Add File: main.ts\n+ok\n*** End Patch' } : { filePath: 'main.ts' };
    await f.before({ tool }, { args }); writeFileSync(join(f.workspace, 'main.ts'), 'ok');
    expect(readFileSync(join(f.workspace, 'main.ts'), 'utf8')).toBe('ok');
  });

  it.each(['patch', 'apply_patch'])('rejects mixed %s before all writes and checks moves to authorization records', async tool => {
    const f = await managerGuard(); const original = readFileSync(f.tasks); const main = join(f.workspace, 'main.txt');
    const patchText = '*** Begin Patch\n*** Add File: main.txt\n+ok\n*** Update File: .takt/tasks.yaml\n@@\n-old\n+forged\n*** End Patch';
    await expect((async () => { await f.before({ tool }, { args: { patchText } }); writeFileSync(main, 'ok'); })()).rejects.toThrow();
    expect(existsSync(main)).toBe(false); expect(readFileSync(f.tasks)).toEqual(original);
    for (const [source, destination] of [['main.txt', '.takt/clone-meta/new.json'], ['.takt/tasks.yaml', 'main.txt']]) {
      await expect(f.before({ tool }, { args: {
        patchText: `*** Begin Patch\n*** Update File: ${source}\n*** Move to: ${destination}\n@@\n-old\n+new\n*** End Patch`,
      } })).rejects.toThrow();
    }
  });

  it.each(['patch', 'apply_patch'])('allows %s containing an authorization filename only in added content', async tool => {
    const f = await managerGuard(); const original = readFileSync(f.tasks);
    const patchText = '*** Begin Patch\n*** Add File: main.txt\n+ok\n+*** Update File: .takt/tasks.yaml\n*** End Patch';
    await f.before({ tool }, { args: { patchText } });
    writeFileSync(join(f.workspace, 'main.txt'), 'ok\n*** Update File: .takt/tasks.yaml\n');
    expect(readFileSync(join(f.workspace, 'main.txt'), 'utf8')).toContain('*** Update File: .takt/tasks.yaml');
    expect(readFileSync(f.tasks)).toEqual(original);
  });

  it.each(['edit', 'write'] as const)('blocks %s requests for absolute and relative reference paths', async (tool) => {
    const { workspace, reference } = createDirectories();
    const plugin = await ReadonlyDirectoryGuard(
      { directory: workspace },
      { readonlyDirectories: [reference] },
    );
    const before = plugin['tool.execute.before'];

    await expect(before({ tool }, { args: { filePath: join(reference, 'api.ts') } }))
      .rejects.toThrow('cannot modify a read-only directory');
    await expect(before({ tool }, { args: { filePath: '../reference/api.ts' } }))
      .rejects.toThrow('cannot modify a read-only directory');
    await expect(before({ tool }, { args: { filePath: 'reference-link/api.ts' } }))
      .rejects.toThrow('cannot modify a read-only directory');
  });

  it('allows workspace edits and valid patches while rejecting incomplete patch input', async () => {
    const { workspace, reference } = createDirectories();
    const plugin = await ReadonlyDirectoryGuard(
      { directory: workspace },
      { readonlyDirectories: [reference] },
    );
    const before = plugin['tool.execute.before'];

    await expect(before({ tool: 'edit' }, { args: { filePath: join(workspace, 'main.ts') } }))
      .resolves.toBeUndefined();
    await expect(before({ tool: 'write' }, { args: { filePath: 'main.ts' } }))
      .resolves.toBeUndefined();
    await expect(before({ tool: 'apply_patch' }, { args: { patchText: 'patch' } }))
      .rejects.toThrow();
    await expect(before({ tool: 'patch' }, { args: { patchText: 'patch' } }))
      .rejects.toThrow();
    for (const tool of ['patch', 'apply_patch']) {
      await expect(before({ tool }, { args: { patchText: '*** Begin Patch\n*** Add File: main.ts\n+ok\n*** End Patch' } }))
        .resolves.toBeUndefined();
    }
  });

  it.each(['patch', 'apply_patch'])('rejects every %s target before a mixed patch can write any file', async (tool) => {
    const { workspace, reference } = createDirectories();
    const before = (await ReadonlyDirectoryGuard({ directory: workspace }, { readonlyDirectories: [reference] }))['tool.execute.before'];
    const main = join(workspace, 'main.txt');
    const secret = join(reference, 'api.ts');
    const patchText = `*** Begin Patch\n*** Add File: ${main}\n+ok\n*** Delete File: ${secret}\n*** End Patch`;
    const apply = async () => {
      await before({ tool }, { args: { patchText } });
      writeFileSync(main, 'ok');
      rmSync(secret);
    };
    await expect(apply()).rejects.toThrow();
    expect(existsSync(main)).toBe(false);
    expect(readFileSync(secret, 'utf8')).toBe('export const api = true;');
  });

  it.each(['patch', 'apply_patch'])('allows %s when a readonly-looking header is added file content', async (tool) => {
    const { workspace, reference } = createDirectories();
    const before = (await ReadonlyDirectoryGuard({ directory: workspace }, { readonlyDirectories: [reference] }))['tool.execute.before'];
    const main = join(workspace, 'main.txt');
    const secret = join(reference, 'api.ts');
    const content = `ok\n*** Delete File: ${secret}\n`;
    await before({ tool }, { args: { patchText: `*** Begin Patch\n*** Add File: ${main}\n+ok\n+*** Delete File: ${secret}\n*** End Patch` } });
    writeFileSync(main, content);
    expect(readFileSync(main, 'utf8')).toBe(content);
    expect(readFileSync(secret, 'utf8')).toBe('export const api = true;');
  });

  it.each(['patch', 'apply_patch'].flatMap(tool => ['Add', 'Update', 'Delete'].map(operation => ({ tool, operation }))))(
    'checks absolute, relative and symlink targets for $tool $operation', async ({ tool, operation }) => {
      const { workspace, reference } = createDirectories();
      const before = (await ReadonlyDirectoryGuard({ directory: workspace }, { readonlyDirectories: [reference] }))['tool.execute.before'];
      const body = operation === 'Add' ? '+new' : operation === 'Update' ? '@@\n-old\n+new' : '';
      for (const target of [join(reference, 'api.ts'), '../reference/api.ts', 'reference-link/api.ts']) {
        await expect(before({ tool }, { args: { patchText: `*** Begin Patch\n*** ${operation} File: ${target}\n${body}\n*** End Patch` } })).rejects.toThrow();
      }
      expect(readFileSync(join(reference, 'api.ts'), 'utf8')).toBe('export const api = true;');
      await expect(before({ tool }, { args: { patchText: `*** Begin Patch\n*** ${operation} File: main.ts\n${body}\n*** End Patch` } })).resolves.toBeUndefined();
    });

  it.each(['patch', 'apply_patch'])('checks both %s move endpoints and supports missing workspace destinations', async (tool) => {
    const { workspace, reference } = createDirectories();
    const before = (await ReadonlyDirectoryGuard({ directory: workspace }, { readonlyDirectories: [reference] }))['tool.execute.before'];
    for (const [source, destination] of [['main.ts', '../reference/new.ts'], ['../reference/api.ts', 'moved.ts']]) {
      await expect(before({ tool }, { args: { patchText: `*** Begin Patch\n*** Update File: ${source}\n*** Move to: ${destination}\n@@\n-old\n+new\n*** End Patch` } })).rejects.toThrow();
    }
    await expect(before({ tool }, { args: { patchText: 'cat <<PATCH\n*** Begin Patch\n*** Update File: main.ts\n*** Move to: new/nested.ts\n@@\n-old\n+new\n*** End Patch\nPATCH' } })).resolves.toBeUndefined();
    expect(existsSync(join(reference, 'new.ts'))).toBe(false);
    expect(readFileSync(join(reference, 'api.ts'), 'utf8')).toBe('export const api = true;');
  });
});
