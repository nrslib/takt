import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveMachineCheckExecutable } from '../core/workflow/machine-checks/executable.js';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  accessSync: vi.fn(),
  realpathSync: Object.assign(vi.fn(), { native: vi.fn() }),
  statSync: vi.fn(() => ({ isFile: () => true })),
}));

vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:path')>();
  return { ...actual.win32, default: actual.win32, win32: actual.win32, posix: actual.posix };
});

describe('Windows machine check executable resolution', () => {
  const projectRoot = String.raw`C:\project`;
  const cwd = String.raw`C:\work`;
  const env = { PATH: String.raw`C:\tools`, PATHEXT: '.EXE' };
  const canonical = String.raw`E:\canonical\tool.exe`;

  beforeEach(() => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.mocked(realpathSync).mockReturnValue(canonical);
    vi.mocked(realpathSync.native).mockReturnValue(canonical);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it.each([
    ['C:tool.exe', String.raw`C:\project\tool.exe`],
    ['D:tool.exe', String.raw`C:\project\tool.exe`],
    [String.raw`D:bin\tool.exe`, String.raw`C:\project\bin\tool.exe`],
    [String.raw`D:\bin\tool.exe`, String.raw`D:\bin\tool.exe`],
  ])('resolves explicit path %s to %s before canonicalizing it', (executable, candidate) => {
    expect(resolveMachineCheckExecutable(executable, projectRoot, cwd, env)).toBe(canonical);

    expect(realpathSync).toHaveBeenCalledExactlyOnceWith(candidate);
    expect(realpathSync.native).not.toHaveBeenCalled();
    expect(statSync).toHaveBeenCalledExactlyOnceWith(canonical);
    expect(accessSync).toHaveBeenCalledExactlyOnceWith(canonical, constants.F_OK);
  });

  it('looks up a bare executable name on PATH', () => {
    expect(resolveMachineCheckExecutable('tool', projectRoot, cwd, env)).toBe(canonical);

    expect(realpathSync.native).toHaveBeenCalledExactlyOnceWith(String.raw`C:\tools\tool.exe`);
  });
});
