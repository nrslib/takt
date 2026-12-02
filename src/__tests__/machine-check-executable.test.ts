import { accessSync, realpathSync, statSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findMachineCheckExecutable, type resolveMachineCheckExecutable } from '../core/workflow/machine-checks/executable.js';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  accessSync: vi.fn(),
  realpathSync: Object.assign(vi.fn(), { native: vi.fn() }),
  statSync: vi.fn(() => ({ isFile: () => true })),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('Windows machine check executable resolution', () => {
  const projectRoot = String.raw`C:\project`;
  const cwd = String.raw`C:\work`;
  const env = { PATH: String.raw`C:\tools`, PATHEXT: '.EXE' };
  const canonical = String.raw`E:\canonical\tool.exe`;
  let resolveExecutable: typeof resolveMachineCheckExecutable;

  beforeAll(async () => {
    vi.resetModules();
    vi.doMock('node:path', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:path')>();
      return { ...actual.win32, default: actual.win32, win32: actual.win32, posix: actual.posix };
    });
    ({ resolveMachineCheckExecutable: resolveExecutable } = await import('../core/workflow/machine-checks/executable.js'));
  });

  afterAll(() => vi.doUnmock('node:path'));

  beforeEach(() => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  });

  function mockCanonicalPath(expected: string): void {
    const canonicalize = (candidate: unknown) => {
      if (candidate === expected) return canonical;
      throw Object.assign(new Error(`No such file: ${String(candidate)}`), { code: 'ENOENT' });
    };
    vi.mocked(realpathSync).mockImplementation(canonicalize);
    vi.mocked(realpathSync.native).mockImplementation(canonicalize);
  }

  it.each([
    ['C:tool.exe', String.raw`C:\project\tool.exe`],
    ['D:tool.exe', String.raw`C:\project\tool.exe`],
    [String.raw`D:bin\tool.exe`, String.raw`C:\project\bin\tool.exe`],
    [String.raw`D:\bin\tool.exe`, String.raw`D:\bin\tool.exe`],
  ])('resolves explicit path %s to %s before canonicalizing it', (executable, candidate) => {
    mockCanonicalPath(candidate);

    expect(resolveExecutable(executable, projectRoot, cwd, env)).toBe(canonical);
  });

  it('rejects a drive-relative executable when its canonical target is not a regular file', () => {
    const candidate = String.raw`C:\project\tool.exe`;
    mockCanonicalPath(candidate);
    const isFile = vi.fn(() => false);
    vi.mocked(statSync, { partial: true }).mockImplementation((path) => ({
      isFile: path === canonical ? isFile : () => true,
    }));

    expect(() => resolveExecutable('D:tool.exe', projectRoot, cwd, env)).toThrow();
    expect(realpathSync).toHaveBeenCalledWith(candidate);
    expect(statSync).toHaveBeenCalledWith(canonical);
    expect(isFile).toHaveReturnedWith(false);
  });

  it('rejects a drive-relative executable when access to its canonical target is denied', () => {
    mockCanonicalPath(String.raw`C:\project\tool.exe`);
    vi.mocked(accessSync).mockImplementation((candidate) => {
      if (candidate === canonical) throw Object.assign(new Error('Access denied'), { code: 'EACCES' });
    });

    expect(() => resolveExecutable('D:tool.exe', projectRoot, cwd, env))
      .toThrow(expect.objectContaining({ code: 'EACCES' }));
  });

  it('looks up a bare executable name on PATH', () => {
    mockCanonicalPath(String.raw`C:\tools\tool.exe`);

    expect(resolveExecutable('tool', projectRoot, cwd, env)).toBe(canonical);
  });
});

describe.skipIf(process.platform === 'win32')('POSIX machine check PATH lookup', () => {
  const cwd = '/work';
  const localTool = '/work/local-check';

  beforeEach(() => {
    vi.mocked(accessSync).mockImplementation((candidate) => {
      if (candidate !== localTool) throw Object.assign(new Error('No such file'), { code: 'ENOENT' });
    });
  });

  it.each([':/usr/bin', '/usr/bin:', ''])('searches command cwd for an empty entry in PATH %j', (path) => {
    expect(findMachineCheckExecutable('local-check', path, undefined, cwd)).toBe(localTool);
  });

  it('has no search entries when PATH is unset', () => {
    expect(findMachineCheckExecutable('local-check', undefined, undefined, cwd)).toBeUndefined();
  });
});
