import { beforeEach, expect, it, vi } from 'vitest';
import {
  isOpenCodeManagerEditAllowed,
  isOpenCodeManagerExternalDirectoryRequestAllowed,
  isOpenCodeManagerReadAllowed,
  isOpenCodeManagerSearchAllowed,
  resolveOpenCodeSearchPath,
  resolveOpenCodeManagerAccess,
} from '../infra/opencode/manager-access.js';

const doubles = vi.hoisted(() => ({ tasks: vi.fn(), metadata: vi.fn(), entries: vi.fn(), owned: vi.fn(), lstat: vi.fn() }));
vi.mock('../infra/task/taskStateReader.js', () => ({ readWatchTasks: doubles.tasks }));
vi.mock('../infra/task/clone-meta.js', () => ({ readClonePathInventory: doubles.metadata }));
vi.mock('../infra/opencode/manager-clone-directories.js', () => ({ resolveOpenCodeManagerCloneDirectories: doubles.owned }));
vi.mock('node:fs', () => ({ lstatSync: doubles.lstat, readdirSync: doubles.entries, realpathSync: (path: string) => path }));

beforeEach(() => {
  vi.resetAllMocks();
  doubles.tasks.mockResolvedValue([]);
  doubles.metadata.mockReturnValue({ paths: [], hasUnknownPath: false });
  doubles.entries.mockReturnValue([]);
  doubles.owned.mockResolvedValue([]);
  doubles.lstat.mockReturnValue({ isDirectory: () => true });
});

it('identifies clones from task paths, retained metadata and the standard layout without granting ownership', async () => {
  doubles.tasks.mockResolvedValue([{ worktree_path: '/repo/task-clone' }]);
  doubles.metadata.mockReturnValue({ paths: ['/repo/custom-clone'], hasUnknownPath: false });
  doubles.entries.mockReturnValue([{ name: 'standard-clone', isDirectory: () => true }]);
  const access = await resolveOpenCodeManagerAccess(['/repo']);
  for (const path of ['/repo/task-clone', '/repo/custom-clone', '/repo/.takt/worktrees/standard-clone']) {
    expect(isOpenCodeManagerReadAllowed(`${path}/report.md`, access)).toBe(false);
  }
  expect(isOpenCodeManagerReadAllowed('/repo/src/main.ts', access)).toBe(true);
});

it('rechecks ownership while retaining a custom clone boundary after task removal', async () => {
  doubles.metadata.mockReturnValue({ paths: ['/repo/custom-clone'], hasUnknownPath: false });
  const path = '/repo/custom-clone/report.md';
  expect(isOpenCodeManagerReadAllowed(path, await resolveOpenCodeManagerAccess(['/repo']))).toBe(false);
  doubles.owned.mockResolvedValue(['/repo/custom-clone']);
  expect(isOpenCodeManagerReadAllowed(path, await resolveOpenCodeManagerAccess(['/repo']))).toBe(true);
  doubles.owned.mockResolvedValue([]);
  expect(isOpenCodeManagerReadAllowed(path, await resolveOpenCodeManagerAccess(['/repo']))).toBe(false);
});

it('limits a clone first observed during ownership resolution to read-only access', async () => {
  doubles.owned.mockResolvedValue(['/repo/new-clone']);
  const access = await resolveOpenCodeManagerAccess(['/repo']);
  const cloneFile = '/repo/new-clone/report.md';

  expect(isOpenCodeManagerReadAllowed(cloneFile, access)).toBe(true);
  expect(isOpenCodeManagerEditAllowed(cloneFile, access)).toBe(false);
  expect(isOpenCodeManagerEditAllowed('/repo/README.md', access)).toBe(true);
});

it('keeps workspace access while denying unassigned clones and mixed directory requests', () => {
  const access = { cloneDirectories: ['/repo/unassigned', '/repo/owned'], ownedCloneDirectories: ['/repo/owned'] };
  expect(isOpenCodeManagerExternalDirectoryRequestAllowed(['/repo/src/*'], ['/repo'], access)).toBe(true);
  expect(isOpenCodeManagerExternalDirectoryRequestAllowed(['/repo/owned/reports/*'], ['/repo'], access)).toBe(true);
  expect(isOpenCodeManagerExternalDirectoryRequestAllowed(['/repo/unassigned/*'], ['/repo'], access)).toBe(false);
  expect(isOpenCodeManagerExternalDirectoryRequestAllowed(['/repo/owned/*', '/repo/unassigned/*'], ['/repo'], access)).toBe(false);
  expect(isOpenCodeManagerExternalDirectoryRequestAllowed(['/outside/*'], ['/repo'], access)).toBe(false);
  expect(isOpenCodeManagerExternalDirectoryRequestAllowed([], ['/repo'], access)).toBe(false);
});

it('does not let ownership of a parent clone grant access to an unassigned nested clone', () => {
  const access = { cloneDirectories: ['/repo/clone', '/repo/clone/child'], ownedCloneDirectories: ['/repo/clone'] };
  expect(isOpenCodeManagerReadAllowed('/repo/clone/report.md', access)).toBe(true);
  expect(isOpenCodeManagerReadAllowed('/repo/clone/child/report.md', access)).toBe(false);
});

it('denies recursive searches that include an unassigned clone while preserving an allowed subtree', () => {
  const access = { cloneDirectories: ['/repo/clone', '/repo/clone/child'], ownedCloneDirectories: ['/repo/clone'] };
  expect(isOpenCodeManagerSearchAllowed('/repo', access)).toBe(false);
  expect(isOpenCodeManagerSearchAllowed('/repo/clone', access)).toBe(false);
  expect(isOpenCodeManagerSearchAllowed('/repo/clone/child', access)).toBe(false);
  expect(isOpenCodeManagerSearchAllowed('/repo/src', access)).toBe(true);
  expect(isOpenCodeManagerSearchAllowed('/repo/clone/reports', access)).toBe(true);
  access.ownedCloneDirectories.push('/repo/clone/child');
  expect(isOpenCodeManagerSearchAllowed('/repo', access)).toBe(true);
});

it('does not allow recursive search when it cannot check whether an unassigned clone exists', () => {
  const access = { cloneDirectories: ['/repo/clone'], ownedCloneDirectories: [] };
  const error = Object.assign(new Error('unavailable clone path'), { code: 'EACCES' });
  doubles.lstat.mockImplementation(() => { throw error; });
  expect(() => isOpenCodeManagerSearchAllowed('/repo', access)).toThrow(error);
});

it('resolves omitted and relative search paths from the session directory', () => {
  expect(resolveOpenCodeSearchPath('/repo', undefined)).toBe('/repo');
  expect(resolveOpenCodeSearchPath('/repo', 'src')).toBe('/repo/src');
  expect(resolveOpenCodeSearchPath('/repo', '/outside')).toBe('/outside');
  expect(() => resolveOpenCodeSearchPath('/repo', {})).toThrow();
});

it.each(['tasks', 'metadata', 'directory'] as const)('propagates %s errors instead of granting workspace access', async (source) => {
  const error = Object.assign(new Error('cannot read clone boundaries'), { code: 'EACCES' });
  if (source === 'tasks') doubles.tasks.mockRejectedValue(error);
  else if (source === 'metadata') doubles.metadata.mockImplementation(() => { throw error; });
  else doubles.entries.mockImplementation(() => { throw error; });
  await expect(resolveOpenCodeManagerAccess(['/repo'])).rejects.toBe(error);
});

it('allows an empty workspace before any clone is created', async () => {
  doubles.entries.mockImplementation(() => { throw Object.assign(new Error('absent'), { code: 'ENOENT' }); });
  const access = await resolveOpenCodeManagerAccess(['/repo']);
  expect(access.cloneDirectories).toEqual([]);
  expect(isOpenCodeManagerReadAllowed('/repo/main.ts', access)).toBe(true);
});
