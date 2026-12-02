import type { Dirent, Stats } from 'node:fs';
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listSkillNames, loadSkill, SkillReadError } from '../features/tui/skillFiles.js';

const readDirectoryEntries = readdir as (path: string, options: { withFileTypes: true }) => Promise<Dirent[]>;

vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()), homedir: () => '/isolated-home',
}));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  lstat: vi.fn(), stat: vi.fn(), realpath: vi.fn(), readFile: vi.fn(), readdir: vi.fn(),
}));

function fileStat(kind: 'directory' | 'file'): Stats {
  return { isDirectory: () => kind === 'directory', isFile: () => kind === 'file' } as Stats;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(lstat).mockResolvedValue(fileStat('directory'));
  vi.mocked(realpath).mockImplementation(async (path) => String(path));
  vi.mocked(stat).mockImplementation(async (path) => fileStat(String(path).endsWith('SKILL.md') ? 'file' : 'directory'));
  vi.mocked(readFile).mockResolvedValue('SKILL_BODY');
  vi.mocked(readdir).mockResolvedValue([]);
});

describe('fixed skill files', () => {
  it('loads only the first codex candidate when both exist', async () => {
    expect(await loadSkill('codex', 'review')).toEqual({
      directory: '/isolated-home/.agents/skills/review', content: 'SKILL_BODY',
    });
    expect(readFile).toHaveBeenCalledExactlyOnceWith('/isolated-home/.agents/skills/review/SKILL.md', 'utf8');
  });

  it('uses the second codex root when the first root is absent', async () => {
    vi.mocked(lstat).mockImplementation(async (path) => {
      if (String(path) === '/isolated-home/.agents/skills') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return fileStat('directory');
    });
    expect((await loadSkill('codex', 'review')).directory).toBe('/isolated-home/.codex/skills/review');
  });

  it('preserves both attempted paths and the cause when the first codex read fails', async () => {
    const cause = Object.assign(new Error('denied'), { code: 'EACCES' });
    vi.mocked(readFile).mockRejectedValue(cause);
    await expect(loadSkill('codex', 'review')).rejects.toMatchObject({
      name: 'SkillReadError', cause,
      paths: ['/isolated-home/.agents/skills/review/SKILL.md', '/isolated-home/.codex/skills/review/SKILL.md'],
    });
    expect(readFile).toHaveBeenCalledOnce();
  });

  it('refuses an outside root before reading contents', async () => {
    vi.mocked(realpath).mockImplementation(async (path) => String(path) === '/isolated-home/.claude/skills' ? '/outside' : String(path));
    await expect(loadSkill('claude', 'review')).rejects.toBeInstanceOf(SkillReadError);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('refuses an invalid name before looking at the filesystem', async () => {
    await expect(loadSkill('claude', '../secret')).rejects.toBeInstanceOf(SkillReadError);
    expect(lstat).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('lists valid names without reading their bodies and deduplicates both codex roots', async () => {
    const entry = (name: string) => ({ name, isDirectory: () => true, isSymbolicLink: () => false }) as Dirent;
    vi.mocked(readDirectoryEntries).mockResolvedValue([entry('review'), entry('release'), entry('invalid..name')]);
    expect(await listSkillNames('codex')).toEqual(['release', 'review']);
    expect(readdir).toHaveBeenCalledTimes(2);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('offers no candidates when a root is absent or cannot be listed', async () => {
    vi.mocked(lstat).mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    expect(await listSkillNames('opencode')).toEqual([]);
    vi.mocked(lstat).mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    expect(await listSkillNames('opencode')).toEqual([]);
  });
});
