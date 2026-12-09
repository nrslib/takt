import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, webcrypto } from 'node:crypto';
import type { PrivateDirectoryReadSnapshot } from '../shared/utils/private-file.js';
import { DebugLogger } from '../shared/utils/debug.js';
import { buildResumeReportConsumerKey } from '../core/workflow/run/resume-report-consumer.js';
import { makeWorkflowResumePointEntry } from './test-helpers.js';

type Entry = { stat: Stats; content?: Buffer };

const io = vi.hoisted(() => ({
  entries: new Map<string, Entry>(),
  read: vi.fn(),
  publish: vi.fn(),
  remove: vi.fn(),
  create: vi.fn(),
  failReadPath: undefined as string | undefined,
  failReaddirPath: undefined as string | undefined,
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  lstatSync: (path: string) => {
    const entry = io.entries.get(path);
    if (!entry) throw Object.assign(new Error(`missing: ${path}`), { code: 'ENOENT' });
    return entry.stat;
  },
  readdirSync: (path: string) => {
    if (path === io.failReaddirPath) throw Object.assign(new Error(`EACCES: ${path}`), { code: 'EACCES' });
    return [...io.entries.keys()].filter((entry) => entry !== path && dirname(entry) === path)
      .map((entry) => entry.slice(path.length + 1)).sort();
  },
}));

vi.mock('../shared/utils/private-file.js', () => ({
  readRegularFileNoFollow: io.read,
}));

vi.mock('node:fs/promises', () => ({
  lstat: async (path: string) => {
    const entry = io.entries.get(path);
    if (!entry) throw Object.assign(new Error(`missing: ${path}`), { code: 'ENOENT' });
    return entry.stat;
  },
  readdir: async (path: string) => {
    if (path === io.failReaddirPath) throw Object.assign(new Error(`EACCES: ${path}`), { code: 'EACCES' });
    return [...io.entries.keys()].filter((entry) => entry !== path && dirname(entry) === path)
      .map((entry) => entry.slice(path.length + 1)).sort();
  },
  mkdtemp: async (prefix: string) => io.create(prefix),
}));

vi.mock('../shared/utils/private-file-async.js', () => ({
  lstatOrUndefinedAsync: async (path: string) => io.entries.get(path)?.stat,
  capturePrivateDirectoryReadSnapshotAsync: async (path: string): Promise<PrivateDirectoryReadSnapshot> => ({
    path, stat: io.entries.get(path)!.stat,
  }),
  assertPrivateDirectoryReadSnapshotAsync: async () => {},
  readRegularFileNoFollowAsync: async (path: string) => io.read(path),
  ensurePrivateDirectoryAsync: async (path: string) => addDirectory(path),
  writePrivateFileWithModeAsync: async (path: string, content: string | Buffer, mode: number) => {
    io.entries.set(path, { stat: stat(0o100000 | mode), content: Buffer.from(content) });
  },
  publishPrivateDirectoryAsync: async (...args: unknown[]) => io.publish(...args),
  removePrivateDirectoryAsync: async (...args: unknown[]) => io.remove(...args),
}));

import {
  cleanupResumeReportSnapshots,
  inheritResumeReportSnapshot,
  readResumeReportSnapshotManifest,
  RESUME_ARTIFACTS_FILE_NAME,
  ResumeReportSnapshotSourceError,
} from '../core/workflow/run/resume-report-snapshot.js';
import * as snapshotIo from '../shared/utils/private-file-async.js';

const cwd = '/snapshot-project';
const sourceReports = join(cwd, '.takt/runs/source-run/reports');
const targetReports = join(cwd, '.takt/runs/target-run/reports');
const options = { cwd, sourceRunSlug: 'source-run', targetRunSlug: 'target-run' };

function stat(mode: number): Stats {
  const kind = mode & 0o170000;
  return {
    mode, dev: 1, ino: 1,
    isFile: () => kind === 0o100000,
    isDirectory: () => kind === 0o40000,
    isSymbolicLink: () => kind === 0o120000,
  } as Stats;
}

function addDirectory(path: string): void {
  if (io.entries.has(path)) return;
  if (dirname(path) !== path) addDirectory(dirname(path));
  io.entries.set(path, { stat: stat(0o40700) });
}

function addFile(relativePath: string, content: string): void {
  const path = join(sourceReports, relativePath);
  addDirectory(dirname(path));
  io.entries.set(path, { stat: stat(0o100600), content: Buffer.from(content) });
}

function addSpecial(relativePath: string, mode: number): void {
  const path = join(sourceReports, relativePath);
  addDirectory(dirname(path));
  io.entries.set(path, { stat: stat(mode) });
}

describe('resume report snapshot with isolated filesystem dependencies', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    io.entries.clear();
    io.failReadPath = undefined;
    io.failReaddirPath = undefined;
    addDirectory(sourceReports);
    io.create.mockImplementation(async (prefix: string) => {
      const path = `${prefix}fixture`;
      addDirectory(path);
      return path;
    });
    io.read.mockImplementation((path: string) => {
      if (path === io.failReadPath) throw Object.assign(new Error(`EACCES: ${path}`), { code: 'EACCES' });
      const entry = io.entries.get(path);
      if (!entry?.stat.isFile() || entry.content === undefined) throw new Error(`not readable: ${path}`);
      return entry.content;
    });
    io.publish.mockImplementation((_parent: string, staging: string, target: string) => {
      for (const [path, entry] of [...io.entries]) {
        if (path === staging || path.startsWith(`${staging}/`)) {
          io.entries.set(target + path.slice(staging.length), entry);
          io.entries.delete(path);
        }
      }
    });
    io.remove.mockImplementation((_parent: string, staging: string) => {
      for (const path of io.entries.keys()) {
        if (path === staging || path.startsWith(`${staging}/`)) io.entries.delete(path);
      }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    io.entries.clear();
  });

  it('removes staging only in the owned retired runs without consulting process liveness', async () => {
    const abandoned = join(dirname(sourceReports), '.reports-inherit-tmp-2147483647-old');
    const live = join(cwd, '.takt/runs/another-task', `.reports-inherit-tmp-${process.ppid}-active`);
    const unrelated = join(dirname(sourceReports), 'context');
    for (const path of [abandoned, live, unrelated]) addDirectory(path);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('Unexpected process inspection'); });

    await cleanupResumeReportSnapshots({ cwd, runSlugs: ['source-run', 'missing-run'] });
    await inheritResumeReportSnapshot(options);

    expect(io.entries.has(abandoned)).toBe(false);
    expect(io.entries.has(live)).toBe(true);
    expect(io.entries.has(unrelated)).toBe(true);
    expect(io.entries.has(targetReports)).toBe(true);
    expect(kill).not.toHaveBeenCalled();
    expect(io.remove).toHaveBeenCalledOnce();
  });

  it('propagates asynchronous cleanup failure without publishing reports', async () => {
    const staging = join(dirname(sourceReports), '.reports-inherit-tmp-2147483647-old');
    addDirectory(staging);
    const failure = Object.assign(new Error('cleanup denied'), { code: 'EACCES' });
    io.remove.mockRejectedValueOnce(failure);

    await expect(cleanupResumeReportSnapshots({ cwd, runSlugs: ['source-run'] })).rejects.toBe(failure);
    expect(io.entries.has(staging)).toBe(true);
    expect(io.remove).toHaveBeenCalledOnce();
    expect(io.publish).not.toHaveBeenCalled();
  });

  it.each(['preparation', 'creation', 'copy', 'publication', 'failure cleanup'] as const)('protects owned staging through %s and reports only completed cleanup', async (boundary) => {
    addFile('plan.md', 'plan');
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const capture = snapshotIo.capturePrivateDirectoryReadSnapshotAsync;
    const prepare = vi.spyOn(snapshotIo, 'capturePrivateDirectoryReadSnapshotAsync');
    const dependency = boundary === 'preparation' ? prepare : boundary === 'creation' ? io.create : boundary === 'copy' ? io.read
      : boundary === 'publication' ? io.publish : io.remove;
    const original = boundary === 'preparation' ? capture : dependency.getMockImplementation()!;
    let entered = false;
    dependency.mockImplementationOnce(async (...args: unknown[]) => {
      const created = boundary === 'creation' ? Reflect.apply(original, undefined, args) : undefined;
      entered = true;
      await waiting;
      return boundary === 'creation' ? created : Reflect.apply(original, undefined, args);
    });
    const failure = new Error('copy rejected');
    if (boundary === 'failure cleanup') io.read.mockRejectedValueOnce(failure);
    const copying = inheritResumeReportSnapshot(options);
    void copying.catch(() => {});
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      const staging = [...io.entries.keys()].find((path) => dirname(path) === dirname(targetReports) && path.includes('.reports-inherit-tmp-'))!;
      if (boundary === 'preparation') expect(staging).toBeUndefined();
      else expect(staging).toBeDefined();
      expect(await cleanupResumeReportSnapshots({ cwd, runSlugs: ['target-run', 'source-run', 'missing-run'] }))
        .toEqual(['source-run', 'missing-run']);
      if (boundary !== 'preparation') expect(io.entries.has(staging)).toBe(true);
      release();
      if (boundary === 'failure cleanup') {
        await expect(copying).rejects.toMatchObject({ cause: failure });
        expect(io.entries.has(targetReports)).toBe(false);
      } else await copying;
      const abandoned = join(dirname(targetReports), '.reports-inherit-tmp-ended');
      addDirectory(abandoned);
      expect(await cleanupResumeReportSnapshots({ cwd, runSlugs: ['target-run'] })).toEqual(['target-run']);
      expect(io.entries.has(abandoned)).toBe(false);
    } finally { release(); await Promise.allSettled([copying]); }
  });

  it('allows a later cleanup after the failed copy cannot remove its own staging', async () => {
    addFile('plan.md', 'plan');
    io.read.mockRejectedValueOnce(new Error('copy failed'));
    const failure = Object.assign(new Error('cleanup denied'), { code: 'EACCES' });
    io.remove.mockRejectedValueOnce(failure);
    await expect(inheritResumeReportSnapshot(options)).rejects.toBe(failure);
    expect([...io.entries.keys()].some((path) => path.includes('.reports-inherit-tmp-'))).toBe(true);
    expect(await cleanupResumeReportSnapshots({ cwd, runSlugs: ['target-run'] })).toEqual(['target-run']);
    expect([...io.entries.keys()].some((path) => path.includes('.reports-inherit-tmp-'))).toBe(false);
    expect(io.entries.has(targetReports)).toBe(false);
  });

  it('yields while cleanup is pending and validates run slugs before filesystem access', async () => {
    const staging = join(dirname(sourceReports), '.reports-inherit-tmp-old');
    addDirectory(staging);
    let release!: () => void;
    io.remove.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    let complete = false;
    const cleaning = cleanupResumeReportSnapshots({ cwd, runSlugs: ['source-run'] }).then(() => { complete = true; });
    try {
      await vi.waitFor(() => expect(io.remove).toHaveBeenCalledOnce());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(complete).toBe(false);
      expect(io.publish).not.toHaveBeenCalled();
    } finally { release(); await cleaning; }
    await expect(cleanupResumeReportSnapshots({ cwd, runSlugs: ['../outside'] })).rejects.toThrow();
  });

  it.each(['read', 'write', 'directory'] as const)('keeps inheritance pending across an asynchronous %s boundary', async (boundary) => {
    addFile('plan.md', 'plan');
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const method = boundary === 'read' ? 'readRegularFileNoFollowAsync'
      : boundary === 'write' ? 'writePrivateFileWithModeAsync' : 'assertPrivateDirectoryReadSnapshotAsync';
    const original = snapshotIo[method];
    let entered = false;
    vi.spyOn(snapshotIo, method).mockImplementationOnce(async (...args: unknown[]) => {
      entered = true;
      await waiting;
      return Reflect.apply(original, snapshotIo, args);
    });
    let settled = false;
    const copying = inheritResumeReportSnapshot(options).finally(() => { settled = true; });
    void copying.catch(() => {});
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(io.publish).not.toHaveBeenCalled();
      release();
      const manifest = await copying;
      expect(manifest.files.map((file) => file.path)).toEqual(['plan.md']);
    } finally {
      release();
      await Promise.allSettled([copying]);
    }
  });

  it('copies all regular files and persists every skipped entry without reading special entries', async () => {
    addFile('plan.md', 'plan');
    addFile('deep/evidence/review.md', 'review');
    addFile('z-last.md', 'last report');
    addSpecial('file-link.md', 0o120777);
    addSpecial('deep/directory-link', 0o120777);
    addSpecial('deep/broken-link', 0o120777);
    addSpecial('deep/evidence/pipe', 0o10600);

    const manifest = await inheritResumeReportSnapshot(options);
    const persisted: unknown = JSON.parse(io.entries.get(join(targetReports, RESUME_ARTIFACTS_FILE_NAME))!.content!.toString());
    const expectedPaths = ['deep/broken-link', 'deep/directory-link', 'deep/evidence/pipe', 'file-link.md'];
    const skipped = expectedPaths.map((path) => expect.objectContaining({ path, reason: expect.any(String) }));

    expect(manifest.files.map((entry) => entry.path)).toEqual(['deep/evidence/review.md', 'plan.md', 'z-last.md']);
    for (const entry of manifest.files) {
      const content = io.entries.get(join(targetReports, entry.path))!.content!;
      expect(content).toEqual(io.entries.get(join(sourceReports, entry.path))!.content);
      expect(entry.size).toBe(content.length);
      expect(entry.sha256).toBe(createHash('sha256').update(content).digest('hex'));
    }
    expect(persisted).toEqual(expect.objectContaining({ skippedEntries: expect.arrayContaining(skipped) }));
    expect(persisted).toHaveProperty('skippedEntries.length', expectedPaths.length);
    expect(readResumeReportSnapshotManifest(cwd, 'target-run')).toEqual(persisted);
    for (const path of expectedPaths) {
      expect(io.entries.has(join(targetReports, path))).toBe(false);
      expect(io.read.mock.calls.some(([readPath]) => readPath === join(sourceReports, path))).toBe(false);
    }
  });

  it.each(['files', 'skipped entries'] as const)('publishes all 150000 %s concentrated in one child directory', async (kind) => {
    const count = 150_000;
    const content = 'inherited report';
    const hash = createHash('sha256').update(content).digest();
    vi.spyOn(webcrypto.subtle, 'digest').mockResolvedValue(Uint8Array.from(hash).buffer);
    for (let index = 0; index < count; index++) {
      const path = `child/report-${String(index).padStart(6, '0')}.md`;
      if (kind === 'files') addFile(path, content);
      else addSpecial(path, 0o120777);
    }
    const began = performance.now();
    const manifest = await inheritResumeReportSnapshot(options);
    const persisted = readResumeReportSnapshotManifest(cwd, 'target-run')!;
    expect(persisted).toEqual(manifest);
    if (kind === 'files') {
      expect(persisted.files).toHaveLength(count);
      expect(persisted.files.every((entry, index) => entry.path === `child/report-${String(index).padStart(6, '0')}.md`
        && entry.size === content.length && entry.sha256 === hash.toString('hex')
        && io.entries.get(join(targetReports, entry.path))?.content?.toString() === content)).toBe(true);
      expect(persisted.skippedEntries).toEqual([]);
    } else {
      expect(persisted.files).toEqual([]);
      expect(persisted.skippedEntries).toHaveLength(count);
      expect(persisted.skippedEntries!.every((entry, index) => entry.path === `child/report-${String(index).padStart(6, '0')}.md`
        && entry.reason === 'symlink' && !io.entries.has(join(targetReports, entry.path)))).toBe(true);
      expect(io.read.mock.calls.map(([path]) => path)).toEqual([join(targetReports, RESUME_ARTIFACTS_FILE_NAME)]);
    }
    expect(io.publish).toHaveBeenCalledOnce();
    console.info('Concentrated report entries verified', JSON.stringify({ kind, count, elapsedMs: Math.round(performance.now() - began) }));
  }, 90_000);

  it('publishes the completed reports and skipped-entry manifest together', async () => {
    addFile('plan.md', 'plan');
    addSpecial('link', 0o120777);
    io.publish.mockImplementation((_parent: string, staging: string, target: string) => {
      expect(target).toBe(targetReports);
      expect(io.entries.has(targetReports)).toBe(false);
      expect(io.entries.get(join(staging, 'plan.md'))?.content?.toString()).toBe('plan');
      const persisted: unknown = JSON.parse(io.entries.get(join(staging, RESUME_ARTIFACTS_FILE_NAME))!.content!.toString());
      expect(persisted).toHaveProperty('skippedEntries', [expect.objectContaining({ path: 'link' })]);
    });

    await inheritResumeReportSnapshot(options);

    expect(io.publish).toHaveBeenCalledTimes(1);
  });

  it('accepts an existing empty reports directory', async () => {
    const manifest = await inheritResumeReportSnapshot(options);
    expect(manifest.files).toEqual([]);
    expect(readResumeReportSnapshotManifest(cwd, 'target-run')).toEqual(manifest);
    expect(io.publish).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['not an array', null],
    ['invalid entry', [null]],
    ['extra field', [{ path: 'link', reason: 'symlink', target: '/outside' }]],
    ['escaping path', [{ path: '../outside', reason: 'symlink' }]],
    ['internal path', [{ path: '.takt-report-internal/link', reason: 'symlink' }]],
    ['unknown reason', [{ path: 'link', reason: 'unreadable' }]],
    ['duplicate path', [{ path: 'link', reason: 'symlink' }, { path: 'link', reason: 'non_regular' }]],
    ['copied path', [{ path: 'plan.md', reason: 'symlink' }]],
  ])('rejects an invalid persisted skipped-entry list: %s', async (_name, skippedEntries) => {
    addFile('plan.md', 'plan');
    const manifest = await inheritResumeReportSnapshot(options);
    const path = join(targetReports, RESUME_ARTIFACTS_FILE_NAME);
    io.entries.set(path, {
      stat: stat(0o100600),
      content: Buffer.from(JSON.stringify({ ...manifest, skippedEntries })),
    });

    expect(() => readResumeReportSnapshotManifest(cwd, 'target-run')).toThrow();
  });

  it.each([1, 2])('reads an existing version %s manifest without skipped entries', (version) => {
    const path = join(targetReports, RESUME_ARTIFACTS_FILE_NAME);
    addDirectory(targetReports);
    io.entries.set(path, {
      stat: stat(0o100600),
      content: Buffer.from(JSON.stringify({
        version, sourceRunSlug: 'source-run', targetRunSlug: 'target-run',
        createdAt: '2026-10-09T00:00:00.000Z', files: [],
      })),
    });

    expect(readResumeReportSnapshotManifest(cwd, 'target-run')).toMatchObject({
      version, sourceRunSlug: 'source-run', targetRunSlug: 'target-run', files: [],
    });
  });

  it('drops only persisted consumers without call instances and retains files, skipped entries and valid mappings', async () => {
    addFile('plan.md', 'plan');
    addSpecial('link', 0o120777);
    const manifest = await inheritResumeReportSnapshot(options);
    const call = makeWorkflowResumePointEntry({ workflow: 'parent', workflow_ref: 'parent', step: 'delegate', kind: 'workflow_call', call_instance: 1 });
    const currentKey = buildResumeReportConsumerKey('child', 'consume', [call]);
    const rootKey = buildResumeReportConsumerKey('parent', 'consume', []);
    const legacyKey = JSON.stringify({ workflow: 'child', step: 'consume', calls: [{ workflow: 'parent', step: 'delegate', kind: 'workflow_call' }] });
    const consumer = (consumerKey: string) => ({ consumerKey, reportDirectories: [''], references: [{ reference: 'plan.md', path: 'plan.md' }] });
    const validConsumers = [consumer(currentKey), consumer(rootKey)];
    const path = join(targetReports, RESUME_ARTIFACTS_FILE_NAME);
    io.entries.set(path, {
      stat: stat(0o100600),
      content: Buffer.from(JSON.stringify({ ...manifest, resumeReportConsumers: [validConsumers[0], consumer(legacyKey), validConsumers[1]] })),
    });
    const warnings = vi.spyOn(DebugLogger.getInstance(), 'writeLog');

    const restored = readResumeReportSnapshotManifest(cwd, 'target-run');

    expect(restored).toEqual({ ...manifest, resumeReportConsumers: validConsumers });
    expect(warnings.mock.calls.filter(([level, component]) => level === 'WARN' && component === 'resume-report-snapshot'))
      .toEqual([[expect.any(String), 'resume-report-snapshot', expect.any(String), { consumerKey: legacyKey }]]);
  });

  it.each(['directory', 'reference'])('still rejects an invalid %s in a legacy consumer', async (invalid) => {
    addFile('plan.md', 'plan');
    const manifest = await inheritResumeReportSnapshot(options);
    const path = join(targetReports, RESUME_ARTIFACTS_FILE_NAME);
    io.entries.set(path, {
      stat: stat(0o100600),
      content: Buffer.from(JSON.stringify({ ...manifest, resumeReportConsumers: [{
        consumerKey: JSON.stringify({ workflow: 'child', step: 'consume', calls: [{ workflow: 'parent', step: 'delegate', kind: 'workflow_call' }] }),
        reportDirectories: invalid === 'directory' ? ['../outside'] : [''],
        references: [{ reference: 'plan.md', path: invalid === 'reference' ? 'missing.md' : 'plan.md' }],
      }] })),
    });

    expect(() => readResumeReportSnapshotManifest(cwd, 'target-run')).toThrow();
  });

  it.each(['source run', 'reports directory', 'directory traversal', 'regular file read'])('rejects unavailable %s without publishing reports', async (failure) => {
    addFile('a-first.md', 'first');
    addFile('z-last.md', 'last');
    if (failure === 'source run') {
      for (const path of io.entries.keys()) {
        if (path.startsWith(join(cwd, '.takt/runs/source-run'))) io.entries.delete(path);
      }
    } else if (failure === 'reports directory') {
      for (const path of io.entries.keys()) {
        if (path.startsWith(sourceReports)) io.entries.delete(path);
      }
    } else if (failure === 'directory traversal') {
      io.failReaddirPath = sourceReports;
    } else {
      io.failReadPath = join(sourceReports, 'z-last.md');
    }

    await expect(inheritResumeReportSnapshot(options)).rejects.toThrow();
    expect(io.publish).not.toHaveBeenCalled();
    expect(io.entries.has(targetReports)).toBe(false);
    expect([...io.entries.keys()].some((path) => path.includes('.reports-inherit-tmp-'))).toBe(false);
  });

  it('does not publish reports when final publication fails', async () => {
    addFile('plan.md', 'plan');
    io.publish.mockImplementation(() => { throw new Error('publication failed'); });
    await expect(inheritResumeReportSnapshot(options)).rejects.toThrow('publication failed');
    expect(io.entries.has(targetReports)).toBe(false);
    expect([...io.entries.keys()].some((path) => path.includes('.reports-inherit-tmp-'))).toBe(false);
  });
});
