import { accessSync, realpathSync, statSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findMachineCheckExecutable, type resolveMachineCheckExecutable } from '../core/workflow/machine-checks/executable.js';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  accessSync: vi.fn(),
  realpathSync: Object.assign(vi.fn(), { native: vi.fn() }),
  statSync: vi.fn(() => ({ isFile: () => true })),
}));

vi.mock('../shared/utils/bounded-command-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/utils/bounded-command-runner.js')>()),
  runBoundedCommand: vi.fn(),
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
  const uncExecutable = String.raw`\\server\share\tool.exe`;
  let resolveExecutable: typeof resolveMachineCheckExecutable;
  let runCommandMachineCheck: typeof import('../core/workflow/machine-checks/command.js').runCommandMachineCheck;
  let runBoundedCommand: typeof import('../shared/utils/bounded-command-runner.js').runBoundedCommand;

  beforeAll(async () => {
    vi.resetModules();
    vi.doMock('node:path', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:path')>();
      return { ...actual.win32, default: actual.win32, win32: actual.win32, posix: actual.posix };
    });
    ({ resolveMachineCheckExecutable: resolveExecutable } = await import('../core/workflow/machine-checks/executable.js'));
    ({ runCommandMachineCheck } = await import('../core/workflow/machine-checks/command.js'));
    ({ runBoundedCommand } = await import('../shared/utils/bounded-command-runner.js'));
  });

  afterAll(() => vi.doUnmock('node:path'));

  beforeEach(() => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  });

  function mockCanonicalPath(expected: string, canonicalPath = canonical): void {
    const canonicalize = (candidate: unknown) => {
      if (candidate === expected) return canonicalPath;
      throw Object.assign(new Error(`No such file: ${String(candidate)}`), { code: 'ENOENT' });
    };
    vi.mocked(realpathSync).mockImplementation(canonicalize);
    vi.mocked(realpathSync.native).mockImplementation(canonicalize);
  }

  it.each([
    ['C:tool.exe', String.raw`C:\project\tool.exe`],
    ['D:tool.exe', String.raw`C:\project\tool.exe`],
    ['D:tool.COM', String.raw`C:\project\tool.COM`, String.raw`E:\canonical\tool.COM`],
    [String.raw`D:bin\tool.exe`, String.raw`C:\project\bin\tool.exe`],
    [String.raw`D:\bin\tool.exe`, String.raw`D:\bin\tool.exe`],
    [uncExecutable, uncExecutable],
    [String.raw`\\server\share\tool.EXE`, String.raw`\\server\share\tool.EXE`],
  ])('resolves explicit path %s to %s before canonicalizing it', (executable, candidate, canonicalPath = canonical) => {
    mockCanonicalPath(candidate, canonicalPath);

    expect(resolveExecutable(executable, projectRoot, cwd, env)).toBe(canonicalPath);
  });

  it('rejects a drive-relative executable when its canonical target is not a regular file', () => {
    mockCanonicalPath(String.raw`C:\project\tool.exe`);
    vi.mocked(statSync, { partial: true }).mockImplementation((path) => ({
      isFile: () => path !== canonical,
    }));

    expect(() => resolveExecutable('D:tool.exe', projectRoot, cwd, env)).toThrow(/not a regular file/);
  });

  it('rejects a drive-relative executable when access to its canonical target is denied', () => {
    mockCanonicalPath(String.raw`C:\project\tool.exe`);
    vi.mocked(accessSync).mockImplementation((candidate) => {
      if (candidate === canonical) throw Object.assign(new Error('Access denied'), { code: 'EACCES' });
    });

    expect(() => resolveExecutable('D:tool.exe', projectRoot, cwd, env))
      .toThrow(expect.objectContaining({ code: 'EACCES' }));
  });

  it.each([
    ['tool.exe', 'tool.exe', '.COM'],
    ['tool.com', 'tool.com', '.EXE'],
    ['tool.EXE', 'tool.EXE', '.COM'],
    ['tool.COM', 'tool.COM', '.EXE'],
    ['tool', 'tool.exe', '.EXE'],
    ['tool', 'tool.com', '.COM'],
    ['python3.12', 'python3.12.exe', '.COM;.EXE'],
    ['python3.12', 'python3.12.COM', '.EXE;.COM'],
  ])('looks up %s on PATH as %s with PATHEXT=%s', (tool, fileName, pathExt) => {
    const candidate = String.raw`C:\tools` + '\\' + fileName;
    const canonicalPath = String.raw`E:\canonical` + '\\' + fileName;
    mockCanonicalPath(candidate, canonicalPath);
    vi.mocked(statSync, { partial: true }).mockImplementation((path) => ({ isFile: () => path === candidate }));

    expect(resolveExecutable(tool, projectRoot, cwd, { ...env, PATHEXT: pathExt })).toBe(canonicalPath);
  });

  it.each([
    ['tool.exe', 'tool.com'],
    ['tool.com', 'tool.exe'],
    ['tool.EXE', 'tool.COM'],
    ['tool.COM', 'tool.EXE'],
  ])(
    'rejects missing %s on PATH even when %s exists',
    (tool, alternate) => {
      const candidate = String.raw`C:\tools` + '\\' + alternate;
      mockCanonicalPath(candidate);
      vi.mocked(statSync, { partial: true }).mockImplementation((path) => ({ isFile: () => path === candidate }));

      expect(() => resolveExecutable(tool, projectRoot, cwd, { ...env, PATHEXT: '.EXE;.COM' }))
        .toThrow(/unavailable on PATH/);
    },
  );

  it.each(['tool.cmd', 'tool.bat'])('rejects unsupported PATH executable %s', (tool) => {
    const candidate = String.raw`C:\tools` + '\\' + tool;
    vi.mocked(statSync, { partial: true }).mockImplementation((path) => ({ isFile: () => path === candidate }));

    expect(() => resolveExecutable(tool, projectRoot, cwd, { ...env, PATHEXT: '.EXE;.COM;.CMD;.BAT' }))
      .toThrow(/unavailable on PATH/);
  });

  it.each(['check.cmd', 'check.BAT'])('does not append a binary extension to %s on PATH', (tool) => {
    const candidate = String.raw`C:\tools` + '\\' + tool + '.exe';
    mockCanonicalPath(candidate);
    vi.mocked(statSync, { partial: true }).mockImplementation((path) => ({ isFile: () => path === candidate }));

    expect(() => resolveExecutable(tool, projectRoot, cwd, { ...env, PATHEXT: '.CMD;.EXE' }))
      .toThrow(/unavailable on PATH/);
  });

  it.each([
    [uncExecutable, uncExecutable],
    [`"${uncExecutable}"`, uncExecutable],
    [`'${uncExecutable}'`, uncExecutable],
    [String.raw`"C:\Program Files\tool.exe"`, String.raw`C:\Program Files\tool.exe`],
  ])('passes executable %s and parsed arguments to the command runner', async (token, executable) => {
    mockCanonicalPath(executable);
    vi.mocked(statSync, { partial: true }).mockImplementation((path) => {
      if (path === canonical) return { isFile: () => true, isDirectory: () => false };
      if (path === projectRoot) return { isFile: () => false, isDirectory: () => true };
      throw Object.assign(new Error(`No such file: ${String(path)}`), { code: 'ENOENT' });
    });
    vi.mocked(runBoundedCommand).mockResolvedValue({
      exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false, outputLimitExceeded: false,
    });
    const command = String.raw`${token} "two words" C:\work\ next \\server\share\ "\\server\shared folder\\" "a\"b" 'C:\with space\'`
      + ' C:\\end\\';

    const result = await runCommandMachineCheck({
      executor: { type: 'command', command },
      repositoryRoot: projectRoot,
      projectRoot,
      inputPath: String.raw`C:\project\input.json`,
    });

    expect(result, result.reason).toMatchObject({ status: 'PASS', exitCode: 0 });
    expect(runBoundedCommand).toHaveBeenCalledOnce();
    const { command: executablePath, argv0, args } = vi.mocked(runBoundedCommand).mock.calls[0]![0];
    expect({ executablePath, argv0, args }).toEqual({
      executablePath: canonical,
      argv0: executable,
      args: ['two words', 'C:\\work\\', 'next', '\\\\server\\share\\', '\\\\server\\shared folder\\', 'a"b', 'C:\\with space\\', 'C:\\end\\'],
    });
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
