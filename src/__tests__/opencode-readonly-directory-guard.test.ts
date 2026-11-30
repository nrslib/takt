import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReadonlyDirectoryGuard } from '../infra/opencode/plugins/readonly-directory-guard.js';
import { GoalStore } from '../infra/goals/store.js';
import { saveCloneMeta } from '../infra/task/clone-meta.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';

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
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('OpenCode v1 read-only directory guard', () => {
  it.each(['grep', 'glob', 'list'])('rechecks %s clone access on the same guard and keeps ordinary searches allowed', async (tool) => {
    const { workspace } = createDirectories();
    const clone = join(workspace, '.takt', 'worktrees', 'clone');
    const normal = join(workspace, 'src');
    mkdirSync(clone, { recursive: true }); mkdirSync(normal);
    saveCloneMeta(workspace, 'takt/search', clone);
    await new GoalStore(workspace).create(goalRecord());
    const task = { name: 'inspect', status: 'completed', goal_id: goalId, worktree_path: clone, branch: 'takt/search',
      created_at: '2026-11-29T00:00:00Z', started_at: null, completed_at: null };
    const before = (await ReadonlyDirectoryGuard({ directory: workspace }, {
      readonlyDirectories: [], workspaceDirectories: [workspace],
    }))['tool.execute.before'];
    for (const assigned of [false, true, false]) {
      writeFileSync(join(workspace, '.takt', 'tasks.yaml'), JSON.stringify({ tasks: assigned ? [task] : [] }));
      const call = before({ tool }, { args: { path: tool === 'list' ? '  ' + clone + '  ' : clone, pattern: 'TOKEN' } });
      if (assigned) await expect(call).resolves.toBeUndefined();
      else await expect(call).rejects.toThrow();
      await expect(before({ tool }, { args: { path: normal, pattern: clone } })).resolves.toBeUndefined();
      const parent = before({ tool }, { args: { pattern: '**/*.md' } });
      if (assigned || tool === 'list') await expect(parent).resolves.toBeUndefined();
      else await expect(parent).rejects.toThrow();
    }
  });

  it('keeps manager search restrictions out of ordinary runs with read-only references', async () => {
    const { workspace, reference } = createDirectories();
    const before = (await ReadonlyDirectoryGuard({ directory: workspace }, { readonlyDirectories: [reference] }))['tool.execute.before'];
    for (const tool of ['grep', 'glob', 'list']) {
      await expect(before({ tool }, { args: { path: reference, pattern: 'TOKEN' } })).resolves.toBeUndefined();
    }
  });

  it.each(['edit', 'write'] as const)('blocks %s requests for absolute and relative reference paths', async (tool) => {
    const { workspace, reference } = createDirectories();
    const before = (await ReadonlyDirectoryGuard(
      { directory: workspace }, { readonlyDirectories: [reference] },
    ))['tool.execute.before'];

    for (const filePath of [join(reference, 'api.ts'), '../reference/api.ts', 'reference-link/api.ts']) {
      await expect(before({ tool }, { args: { filePath } })).rejects.toThrow();
    }
  });

  it('allows ordinary workspace edits beside read-only references', async () => {
    const { workspace, reference } = createDirectories();
    const before = (await ReadonlyDirectoryGuard(
      { directory: workspace }, { readonlyDirectories: [reference] },
    ))['tool.execute.before'];

    await expect(before({ tool: 'edit' }, { args: { filePath: join(workspace, 'main.ts') } }))
      .resolves.toBeUndefined();
    await expect(before({ tool: 'write' }, { args: { filePath: 'main.ts' } }))
      .resolves.toBeUndefined();
  });

  it.each(['patch', 'apply_patch'])('rejects %s before a valid workspace-only patch writes with read-only references', async (tool) => {
    const { workspace, reference } = createDirectories();
    const before = (await ReadonlyDirectoryGuard(
      { directory: workspace }, { readonlyDirectories: [reference] },
    ))['tool.execute.before'];
    const main = join(workspace, 'main.txt');
    const apply = async () => {
      await before({ tool }, { args: { patchText: '*** Begin Patch\n*** Add File: main.txt\n+ok\n*** End Patch' } });
      writeFileSync(main, 'ok');
    };

    await expect(apply()).rejects.toThrow(/write protection/i);
    expect(existsSync(main)).toBe(false);
    expect(readFileSync(join(reference, 'api.ts'), 'utf8')).toBe('export const api = true;');
  });

  it.each(['patch', 'apply_patch'].flatMap((tool) => [false, true].map((readonly) => ({ tool, readonly }))))(
    'explains write protection for $tool with a clone and read-only references=$readonly', async ({ tool, readonly }) => {
      const { workspace, reference } = createDirectories();
      mkdirSync(join(workspace, '.takt', 'worktrees', 'clone'), { recursive: true });
      writeFileSync(join(workspace, '.takt', 'tasks.yaml'), JSON.stringify({ tasks: [] }));
      const before = (await ReadonlyDirectoryGuard(
        { directory: workspace }, { readonlyDirectories: readonly ? [reference] : [], workspaceDirectories: [workspace] },
      ))['tool.execute.before'];
      const main = join(workspace, 'main.txt');
      const apply = async () => {
        await before({ tool }, { args: { patchText: '*** Begin Patch\n*** Add File: main.txt\n+ok\n*** End Patch' } });
        writeFileSync(main, 'ok');
      };

      await expect(apply()).rejects.toThrow(/write protection/i);
      expect(existsSync(main)).toBe(false);
      expect(readFileSync(join(reference, 'api.ts'), 'utf8')).toBe('export const api = true;');
    },
  );

  it.each(['patch', 'apply_patch'])('allows %s when the manager has no read-only references or clone boundaries', async (tool) => {
    const { workspace } = createDirectories();
    const before = (await ReadonlyDirectoryGuard(
      { directory: workspace }, { readonlyDirectories: [], workspaceDirectories: [workspace] },
    ))['tool.execute.before'];

    await expect(before({ tool }, { args: { patchText: '*** Begin Patch\n*** Add File: main.txt\n+ok\n*** End Patch' } }))
      .resolves.toBeUndefined();
  });
});
