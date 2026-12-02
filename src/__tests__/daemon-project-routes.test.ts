import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readDaemonProjectRoutes } from '../features/daemon/projects.js';
import { iterateWatchEntries, listWatchEntries, MAX_WATCH_ENTRIES } from '../features/daemon/watchers/files.js';

const io = vi.hoisted(() => ({ open: vi.fn(), opendir: vi.fn(), lstat: vi.fn(), realpath: vi.fn(), access: vi.fn(), stat: vi.fn() }));
vi.mock('node:fs/promises', () => io);

const projects = '/config/projects';
const workspaces = '/config/workspaces';
const workspaceId = '550e8400-e29b-41d4-a716-446655440000';
const stateId = '650e8400-e29b-41d4-a716-446655440000';
const entries = new Map<string, Dirent[]>();
const contents = new Map<string, string>();
const consumed: string[] = [];
const closed: string[] = [];
const unavailable = new Set<string>();
const location = (directory: string) => createHash('sha256').update(directory).digest('hex');
const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
function entry(name: string, directory = false): Dirent {
  return { name, isFile: () => !directory, isDirectory: () => directory } as Dirent;
}
function addProject(directory: string, managerUsed?: boolean) {
  const name = `${location(directory)}.json`;
  entries.get(projects)!.push(entry(name));
  contents.set(join(projects, name), JSON.stringify({ version: 2, locationId: location(directory), stateId,
    canonicalDirectory: directory, ...(managerUsed === undefined ? {} : { managerUsed }) }));
  return join(projects, name);
}
function addWorkspace(directories: string[], id = workspaceId) {
  entries.get(workspaces)!.push(entry(id, true));
  contents.set(join(workspaces, id, 'workspace.json'), JSON.stringify({ id, name: 'workspace', repositoryDirectories: directories }));
}
beforeEach(() => {
  vi.resetAllMocks(); entries.clear(); contents.clear(); consumed.length = 0; closed.length = 0; unavailable.clear();
  entries.set(projects, []); entries.set(workspaces, []);
  io.opendir.mockImplementation(async (path: string) => ({
    async *[Symbol.asyncIterator]() {
      try {
        for (const value of entries.get(path) ?? []) { consumed.push(join(path, value.name)); yield value; }
      } finally { closed.push(path); }
    },
  }));
  io.open.mockImplementation(async (path: string) => {
    const text = contents.get(path);
    if (text === undefined) throw missing();
    const source = Buffer.from(text);
    let cursor = 0;
    return { stat: async () => ({ isFile: () => true, size: source.length }), close: vi.fn(),
      read: async (buffer: Buffer, offset: number, length: number, position: number | null) => {
        const start = position ?? cursor;
        const bytesRead = source.copy(buffer, offset, start, start + length);
        cursor = start + bytesRead;
        return { bytesRead, buffer };
      } };
  });
  io.realpath.mockImplementation(async (path: string) => { if (unavailable.has(path)) throw missing(); return path; });
  io.access.mockResolvedValue(undefined);
  io.stat.mockResolvedValue({ isDirectory: () => true });
  io.lstat.mockImplementation(async (path: string) => {
    const name = path.slice(projects.length + 1);
    const value = entries.get(projects)!.find(item => item.name === name);
    if (value === undefined) throw missing();
    return { isFile: () => value.isFile() };
  });
});

describe('project route enumeration', () => {
  it.each(['project', 'workspace'])('processes the first %s before requesting the next entry', async source => {
    let first: string;
    if (source === 'project') { first = addProject('/first', true); addProject('/second', true); }
    else { addWorkspace(['/first']); addWorkspace(['/second'], stateId); first = join(workspaces, workspaceId, 'workspace.json'); }
    const open = io.open.getMockImplementation()!;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    io.open.mockImplementation(async (path: string) => {
      if (path === first) { entered(); await gate; }
      return open(path);
    });
    const reading = readDaemonProjectRoutes('/config');
    await started;
    try { expect(consumed).toEqual([source === 'project' ? first : join(workspaces, workspaceId)]); }
    finally { release(); await reading; }
    expect(closed).toEqual([projects, workspaces]);
  });

  it.each([128, 129])('returns a trailing manager after %i non-manager registrations', async count => {
    for (let index = 0; index < count; index++) addProject(`/unused-${index}`);
    addProject('/manager', true);
    expect(await readDaemonProjectRoutes('/config')).toEqual([{ repositoryDirectory: '/manager', workspaceId: null }]);
    expect(consumed).toHaveLength(count + 1);
  });

  it.each([128, 129])('returns a trailing workspace after %i empty workspaces', async count => {
    for (let index = 0; index < count; index++) addWorkspace([], `750e8400-e29b-41d4-a716-${index.toString().padStart(12, '0')}`);
    addWorkspace(['/manager']);
    expect(await readDaemonProjectRoutes('/config')).toEqual([{ repositoryDirectory: '/manager', workspaceId }]);
    expect(consumed).toHaveLength(count + 1);
  });

  it.each([true, false, undefined])('uses a standalone registration only when managerUsed is true: %s', async mark => {
    addProject('/repo', mark);
    expect(await readDaemonProjectRoutes('/config')).toEqual(mark === true ? [{ repositoryDirectory: '/repo', workspaceId: null }] : []);
  });

  it.each(['missing', 'valid', 'marked', 'invalid-json', 'invalid-schema', 'identity', 'non-file', 'unavailable'])(
    'preserves workspace routing and diagnostics for a %s registration', async variant => {
      const path = variant === 'missing' ? undefined : addProject('/repo', variant === 'marked' ? true : undefined);
      if (variant === 'invalid-json') contents.set(path!, '{');
      if (variant === 'invalid-schema') contents.set(path!, '{}');
      if (variant === 'identity') contents.set(path!, JSON.stringify({ version: 2, locationId: 'a'.repeat(64), stateId, canonicalDirectory: '/repo' }));
      if (variant === 'non-file') entries.set(projects, [entry(`${location('/repo')}.json`, true)]);
      if (variant === 'unavailable') unavailable.add('/repo');
      addWorkspace(['/repo']);
      const errors = vi.fn();
      expect(await readDaemonProjectRoutes('/config', errors)).toEqual(variant === 'unavailable' ? [] : [{ repositoryDirectory: '/repo', workspaceId }]);
      expect(errors).toHaveBeenCalledTimes(variant === 'unavailable' ? 2 : ['invalid-json', 'invalid-schema', 'identity'].includes(variant) ? 1 : 0);
    },
  );

  it('replaces standalone routes with workspace routes without counting them twice', async () => {
    const directories = Array.from({ length: MAX_WATCH_ENTRIES }, (_, index) => `/repo-${index}`);
    for (const directory of directories) addProject(directory, true);
    addWorkspace(directories);
    const routes = await readDaemonProjectRoutes('/config');
    expect(routes).toHaveLength(MAX_WATCH_ENTRIES);
    expect(routes.every(route => route.workspaceId === workspaceId)).toBe(true);
    expect(routes.map(route => route.repositoryDirectory)).toEqual([...directories].sort((a, b) => a.localeCompare(b)));
  });

  it('rejects assignment of the same canonical directory to different workspaces', async () => {
    addWorkspace(['/repo']); addWorkspace(['/repo'], stateId);
    await expect(readDaemonProjectRoutes('/config')).rejects.toThrow();
    expect(closed).toEqual([projects, workspaces]);
  });

  it.each(['project', 'workspace', 'mixed'])('accepts 128 and rejects 129 distinct %s routes', async source => {
    for (const count of [128, 129]) {
      entries.set(projects, []); entries.set(workspaces, []); contents.clear();
      const directories = Array.from({ length: count }, (_, index) => `/repo-${index}`);
      if (source === 'project') for (const directory of directories) addProject(directory, true);
      else if (source === 'workspace') {
        addWorkspace(directories.slice(0, 128));
        if (count === 129) addWorkspace(directories.slice(128), stateId);
      } else { addProject(directories[0]!, true); addWorkspace(directories.slice(1)); }
      const errors = vi.fn();
      const reading = readDaemonProjectRoutes('/config', errors);
      if (count === 128) expect(await reading).toHaveLength(128);
      else await expect(reading).rejects.toThrow();
      expect(errors).not.toHaveBeenCalled();
    }
  });
});

describe('shared watch entry listing', () => {
  it('returns all entries sorted by name regardless of enumeration order', async () => {
    entries.set(projects, [entry('z.json'), entry('a.json'), entry('m.json')]);
    expect((await listWatchEntries(projects)).map(value => value.name)).toEqual(['a.json', 'm.json', 'z.json']);
    expect(io.opendir).toHaveBeenCalledWith(projects, { bufferSize: 16 });
    expect(closed).toEqual([projects]);
  });
  it('treats ENOENT as empty and propagates other open failures', async () => {
    io.opendir.mockRejectedValueOnce(missing());
    expect(await listWatchEntries(projects)).toEqual([]);
    const error = Object.assign(new Error('denied'), { code: 'EACCES' });
    io.opendir.mockRejectedValueOnce(error);
    await expect(listWatchEntries(projects)).rejects.toBe(error);
  });
  it('closes enumeration when its consumer exits early', async () => {
    entries.set(projects, [entry('first'), entry('second')]);
    for await (const _entry of iterateWatchEntries(projects)) break;
    expect(consumed).toEqual([join(projects, 'first')]);
    expect(closed).toEqual([projects]);
  });
  it('propagates an iteration failure and closes enumeration', async () => {
    const error = new Error('iteration failed');
    io.opendir.mockResolvedValueOnce({ async *[Symbol.asyncIterator]() {
      try { yield entry('first'); throw error; } finally { closed.push(projects); }
    } });
    await expect(listWatchEntries(projects)).rejects.toBe(error);
    expect(closed).toEqual([projects]);
  });
});
