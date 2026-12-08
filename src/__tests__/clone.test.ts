import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

const {
  mockLogInfo,
  mockLogDebug,
  mockLogError,
  mockRandomBytes,
  mockSyncProjectLocalTaktForRetry,
} = vi.hoisted(() => ({
  mockLogInfo: vi.fn(),
  mockLogDebug: vi.fn(),
  mockLogError: vi.fn(),
  mockRandomBytes: vi.fn(),
  mockSyncProjectLocalTaktForRetry: vi.fn(),
}));

vi.mock('node:crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:crypto')>()),
  randomBytes: mockRandomBytes,
}));

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('node:fs', () => {
  const createRealpathSyncMock = () => {
    const mockFn = vi.fn((value: string) => value);
    return Object.assign(mockFn, {
      native: (value: string) => mockFn(value),
    });
  };
  return {
    default: {
      mkdirSync: vi.fn(),
      mkdtempSync: vi.fn(),
      writeFileSync: vi.fn(),
      chmodSync: vi.fn(),
      renameSync: vi.fn(),
      linkSync: vi.fn(),
      lstatSync: vi.fn(),
      readFileSync: vi.fn(),
      statSync: vi.fn(() => ({ isFile: () => false })),
      realpathSync: createRealpathSyncMock(),
      existsSync: vi.fn(),
      rmSync: vi.fn(),
      readdirSync: vi.fn(),
      unlinkSync: vi.fn(),
      accessSync: vi.fn(),
      constants: { W_OK: 2 },
    },
    mkdirSync: vi.fn(),
    mkdtempSync: vi.fn(),
    writeFileSync: vi.fn(),
    chmodSync: vi.fn(),
    renameSync: vi.fn(),
    linkSync: vi.fn(),
    lstatSync: vi.fn(),
    readFileSync: vi.fn(),
    statSync: vi.fn(() => ({ isFile: () => false })),
    realpathSync: createRealpathSyncMock(),
    existsSync: vi.fn(),
    rmSync: vi.fn(),
    readdirSync: vi.fn(),
    unlinkSync: vi.fn(),
    accessSync: vi.fn(),
    constants: { W_OK: 2 },
  };
});

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: () => ({
    info: mockLogInfo,
    debug: mockLogDebug,
    error: mockLogError,
  }),
}));

vi.mock('../infra/config/global/globalConfig.js', () => ({
  loadGlobalConfig: vi.fn(() => ({})),
  getBuiltinWorkflowsEnabled: vi.fn().mockReturnValue(true),
}));

vi.mock('../infra/config/index.js', () => ({
  loadProjectConfig: vi.fn(() => ({})),
  resolveConfigValue: vi.fn(() => undefined),
}));

vi.mock('../infra/task/projectLocalTaktSync.js', () => ({
  syncProjectLocalTaktForRetry: mockSyncProjectLocalTaktForRetry,
}));

import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadProjectConfig, resolveConfigValue } from '../infra/config/index.js';
import {
  CloneManager,
  createSharedClone,
  createSharedCloneAbortable,
  createTempCloneForBranch,
  cleanupOrphanedClone,
} from '../infra/task/clone.js';
import {
  cloneAndIsolate,
  cloneAndIsolateAbortable,
  fetchRemoteBranchIntoIsolatedClone,
  fetchRemoteBranchIntoIsolatedCloneAbortable,
} from '../infra/task/clone-exec.js';

const mockExecFileSync = vi.mocked(execFileSync);
const mockSpawn = vi.mocked(spawn);
const mockLoadProjectConfig = vi.mocked(loadProjectConfig);
const mockResolveConfigValue = vi.mocked(resolveConfigValue);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(fs.lstatSync).mockImplementation(() => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  });
  vi.mocked(fs.readdirSync).mockImplementation(() => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  });
  let randomByteValue = 1;
  mockRandomBytes.mockImplementation((size: number) => {
    const value = Buffer.alloc(size, randomByteValue);
    randomByteValue += 1;
    return value;
  });
  vi.mocked(fs.statSync).mockImplementation(() => ({ isFile: () => false }) as unknown as fs.Stats);
  vi.mocked(fs.realpathSync).mockImplementation((value: fs.PathLike) => String(value));
  mockExecFileSync.mockImplementation((_cmd, args) => {
    const argsArr = args as string[];
    if (argsArr[0] === 'show-ref' || (argsArr[0] === 'config' && argsArr[1] === '--local')) {
      throw new Error('not found');
    }
    if (argsArr[0] === 'symbolic-ref') {
      return Buffer.from('refs/remotes/origin/main\n');
    }
    if (argsArr[0] === 'rev-parse' && argsArr[1] === 'HEAD') {
      return '0123456789012345678901234567890123456789\n';
    }
    return Buffer.from('');
  });
  mockLoadProjectConfig.mockReturnValue({});
  mockResolveConfigValue.mockReturnValue(undefined);
});

function isCloneCommand(args: string[]): boolean {
  const commandIndex = args[0] === '-c' ? 2 : 0;
  return args[commandIndex] === 'clone';
}

function mockGitSpawn(
  resolveExitCode: (args: string[]) => number,
): void {
  mockSpawn.mockImplementation((_cmd, args) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      pid: number;
      kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 12345;
    child.kill = vi.fn();

    setImmediate(() => {
      child.emit('close', resolveExitCode(args as string[]));
    });

    return child as never;
  });
}

it.each(['sync', 'abortable'] as const)('disables commit-graph reads for the reference clone process (%s)', async (mode) => {
  mockGitSpawn(() => 0);

  if (mode === 'sync') {
    cloneAndIsolate('/project', '/clones/graph', 'main');
  } else {
    await cloneAndIsolateAbortable('/project', '/clones/graph', 'main');
  }

  const calls = mode === 'sync' ? mockExecFileSync.mock.calls : mockSpawn.mock.calls;
  const cloneCall = calls.find((call) => isCloneCommand(call[1] as string[]));
  expect(cloneCall?.[1]).toEqual([
    '-c', 'core.commitGraph=false', 'clone', '--reference', '/project', '--dissociate',
    '--no-local', '--branch', 'main', '/project', '/clones/graph',
  ]);
});

describe.each(['sync', 'abortable'] as const)('generated metadata publication retry (%s)', (mode) => {
  const branch = 'takt/1465/fix-login-bug';
  const options = { worktree: '/clones/new', issueNumber: 1465, taskSlug: 'fix-login-bug', baseBranch: 'main' };
  const create = () => mode === 'sync'
    ? createSharedClone('/project', options)
    : createSharedCloneAbortable('/project', options);

  beforeEach(() => {
    const git = mockExecFileSync.getMockImplementation()!;
    mockExecFileSync.mockImplementation((...args) => {
      const command = args[1] as string[];
      if (command[0] === 'show-ref' && command[3] === 'refs/heads/main') return Buffer.from('');
      return git(...args);
    });
    mockGitSpawn((args) => args[0] === 'show-ref' && String(args[3]).startsWith('refs/remotes/origin/') ? 1 : 0);
  });

  function conflictOnFirstPublication(): void {
    let occupied = false;
    vi.mocked(fs.linkSync).mockImplementationOnce(() => {
      occupied = true;
      throw Object.assign(new Error('owner exists'), { code: 'EEXIST' });
    });
    vi.mocked(fs.lstatSync).mockImplementation((target) => {
      if (occupied && String(target).endsWith('takt--1465--fix-login-bug.json')) return {} as fs.Stats;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
  }

  it('renames only the new clone branch and returns the published name after a save conflict', async () => {
    conflictOnFirstPublication();

    const result = await create();

    expect(result).toMatchObject({ path: options.worktree, branch: `${branch}-2` });
    expect(fs.linkSync).toHaveBeenCalledTimes(2);
    const renameArgs = ['branch', '-m', branch, `${branch}-2`];
    if (mode === 'sync') {
      expect(execFileSync).toHaveBeenCalledWith('git', renameArgs, expect.objectContaining({ cwd: options.worktree }));
    } else {
      expect(spawn).toHaveBeenCalledWith('git', renameArgs, expect.objectContaining({ cwd: options.worktree }));
    }
    expect(fs.unlinkSync).not.toHaveBeenCalledWith(expect.stringMatching(/\.json$/));
  });

  it('propagates a branch rename failure instead of retrying publication', async () => {
    conflictOnFirstPublication();
    if (mode === 'sync') {
      const git = mockExecFileSync.getMockImplementation()!;
      mockExecFileSync.mockImplementation((...args) => {
        if ((args[1] as string[])[0] === 'branch' && (args[1] as string[])[1] === '-m') throw new Error('rename failed');
        return git(...args);
      });
    } else {
      mockGitSpawn((args) => args[0] === 'branch' && args[1] === '-m' ? 1
        : args[0] === 'show-ref' && String(args[3]).startsWith('refs/remotes/origin/') ? 1 : 0);
    }

    await expect(Promise.resolve().then(create)).rejects.toThrow();
    expect(fs.linkSync).toHaveBeenCalledTimes(1);
    expect(fs.rmSync).toHaveBeenCalledWith(options.worktree, expect.objectContaining({ recursive: true, force: true }));
    expect(fs.unlinkSync).not.toHaveBeenCalledWith(expect.stringMatching(/\.json$/));
  });

  it('propagates publication I/O failures without choosing another branch', async () => {
    const failure = Object.assign(new Error('denied'), { code: 'EACCES' });
    vi.mocked(fs.linkSync).mockImplementation(() => { throw failure; });

    await expect(Promise.resolve().then(create)).rejects.toBe(failure);
    expect(fs.linkSync).toHaveBeenCalledTimes(1);
    expect(fs.rmSync).toHaveBeenCalledWith(options.worktree, expect.objectContaining({ recursive: true, force: true }));
    const commands = mode === 'sync' ? mockExecFileSync.mock.calls : mockSpawn.mock.calls;
    expect(commands.map((call) => call[1])).not.toContainEqual(expect.arrayContaining(['branch', '-m']));
  });

  if (mode === 'abortable') {
    it('cancels the rename with the supplied signal without republishing metadata', async () => {
      const controller = new AbortController();
      conflictOnFirstPublication();
      mockGitSpawn((args) => {
        if (args[0] === 'branch' && args[1] === '-m') controller.abort();
        return args[0] === 'show-ref' && String(args[3]).startsWith('refs/remotes/origin/') ? 1 : 0;
      });

      await expect(createSharedCloneAbortable('/project', options, controller.signal))
        .rejects.toThrow('Task execution aborted');
      expect(fs.linkSync).toHaveBeenCalledTimes(1);
      expect(mockSpawn.mock.calls.map((call) => call[1])).toContainEqual(['branch', '-m', branch, `${branch}-2`]);
      expect(fs.rmSync).toHaveBeenCalledWith(options.worktree, expect.objectContaining({ recursive: true, force: true }));
    });
  }
});

it('does not publish generated metadata after cancellation during project configuration synchronization', async () => {
  const controller = new AbortController();
  mockGitSpawn((args) => args[0] === 'show-ref' && String(args[3]).startsWith('refs/remotes/origin/') ? 1 : 0);
  mockSyncProjectLocalTaktForRetry.mockImplementationOnce(() => controller.abort());

  await expect(createSharedCloneAbortable('/project', {
    worktree: '/clones/new', issueNumber: 1465, taskSlug: 'fix-login-bug', baseBranch: 'main',
  }, controller.signal)).rejects.toThrow('Task execution aborted');

  expect(fs.linkSync).not.toHaveBeenCalled();
  expect(fs.rmSync).toHaveBeenCalledWith('/clones/new', expect.objectContaining({ recursive: true, force: true }));
});

it('does not rename or republish a generated branch after cancellation at the publication conflict', async () => {
  const controller = new AbortController();
  mockGitSpawn((args) => args[0] === 'show-ref' && String(args[3]).startsWith('refs/remotes/origin/') ? 1 : 0);
  vi.mocked(fs.linkSync).mockImplementationOnce(() => {
    controller.abort();
    throw Object.assign(new Error('owner exists'), { code: 'EEXIST' });
  });

  await expect(createSharedCloneAbortable('/project', {
    worktree: '/clones/new', issueNumber: 1465, taskSlug: 'fix-login-bug', baseBranch: 'main',
  }, controller.signal)).rejects.toThrow('Task execution aborted');

  expect(fs.linkSync).toHaveBeenCalledTimes(1);
  expect(mockSpawn.mock.calls.map((call) => call[1])).not.toContainEqual(expect.arrayContaining(['branch', '-m']));
  expect(fs.rmSync).toHaveBeenCalledWith('/clones/new', expect.objectContaining({ recursive: true, force: true }));
});

it.each(['sync', 'abortable'] as const)('keeps an explicit-branch clone outside generated cleanup (%s)', async (mode) => {
  const failure = new Error('metadata save failed');
  const git = mockExecFileSync.getMockImplementation()!;
  mockExecFileSync.mockImplementation((...args) => {
    const command = args[1] as string[];
    if (command[0] === 'show-ref' && command[3] === 'refs/heads/main') return Buffer.from('');
    return git(...args);
  });
  mockGitSpawn((args) => args[0] === 'show-ref' && String(args[3]).startsWith('refs/remotes/origin/') ? 1 : 0);
  vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw failure; });

  await expect(Promise.resolve().then(() => mode === 'sync'
    ? createSharedClone('/project', { worktree: '/clones/explicit', taskSlug: 'explicit', branch: 'feature/explicit', baseBranch: 'main' })
    : createSharedCloneAbortable('/project', { worktree: '/clones/explicit', taskSlug: 'explicit', branch: 'feature/explicit', baseBranch: 'main' })))
    .rejects.toBe(failure);

  expect(fs.rmSync).not.toHaveBeenCalledWith('/clones/explicit', expect.anything());
});

function serializedCloneLogs(): string {
  return JSON.stringify({
    info: mockLogInfo.mock.calls,
    debug: mockLogDebug.mock.calls,
    error: mockLogError.mock.calls,
  });
}

describe('worktree reference resolution', () => {
  const linkedWorktreePath = path.resolve('workspace', 'linked');
  const mainRepoPath = path.resolve('workspace', 'main');

  function setupWorktreeCloneCapture(): string[][] {
    const cloneCalls: string[][] = [];

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === 'refs/remotes/origin/HEAD') {
        return 'refs/remotes/origin/main\n';
      }
      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref' && argsArr[2] === 'HEAD') {
        return 'main\n';
      }
      if (argsArr[0] === 'fetch') return Buffer.from('');
      if (isCloneCommand(argsArr)) {
        if (argsArr.includes('--reference')) {
          throw new Error('fatal: reference repository is a linked checkout and is not supported yet');
        }
        cloneCalls.push([...argsArr]);
        return Buffer.from('');
      }
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'show-ref') {
        throw new Error('branch not found');
      }
      if (argsArr[0] === 'checkout') return Buffer.from('');

      return Buffer.from('');
    });

    return cloneCalls;
  }

  it('should let git resolve a relative worktree gitdir without exposing the main repo path', () => {
    const cloneCalls = setupWorktreeCloneCapture();
    vi.mocked(fs.statSync).mockReturnValue({ isFile: () => true } as unknown as fs.Stats);

    createSharedClone(linkedWorktreePath, {
      worktree: '/tmp/clone-dest',
      taskSlug: 'relative-gitdir',
    });

    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]?.[0]).toBe('clone');
    expect(cloneCalls[0]).not.toContain('--reference');
    expect(cloneCalls[0]).not.toContain('--dissociate');
    expect(cloneCalls[0]).toContain('--no-local');
    expect(cloneCalls[0]).toContain(linkedWorktreePath);
    expect(serializedCloneLogs()).not.toContain(mainRepoPath);
  });

  it('should use the same git-owned worktree resolution for abortable clone without exposing the main repo path', async () => {
    const cloneCalls: string[][] = [];

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === 'refs/remotes/origin/HEAD') {
        return 'refs/remotes/origin/main\n';
      }
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }

      return Buffer.from('');
    });
    vi.mocked(fs.statSync).mockReturnValue({ isFile: () => true } as unknown as fs.Stats);
    mockSpawn.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        pid: number;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 12345;
      child.kill = vi.fn();

      if (isCloneCommand(argsArr)) {
        if (argsArr.includes('--reference')) {
          child.stderr.emit('data', 'fatal: reference repository is a linked checkout and is not supported yet');
          setImmediate(() => {
            child.emit('close', 1);
          });
          return child as never;
        }
        cloneCalls.push([...argsArr]);
      }

      setImmediate(() => {
        const exitCode = argsArr[0] === 'show-ref' ? 1 : 0;
        child.emit('close', exitCode);
      });

      return child as never;
    });

    await createSharedCloneAbortable(linkedWorktreePath, {
      worktree: '/tmp/abortable-clone-dest',
      taskSlug: 'relative-gitdir-abortable',
    });

    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]?.[0]).toBe('clone');
    expect(cloneCalls[0]).not.toContain('--reference');
    expect(cloneCalls[0]).not.toContain('--dissociate');
    expect(cloneCalls[0]).toContain('--no-local');
    expect(cloneCalls[0]).toContain(linkedWorktreePath);
    expect(serializedCloneLogs()).not.toContain(mainRepoPath);
  });
});

describe('cloneAndIsolate git config propagation', () => {
  /**
   * Helper: set up mockExecFileSync to simulate git commands.
   * Returns a record of git config --set calls on the clone.
   */
  function setupMock(localConfigs: Record<string, string>) {
    const configSetCalls: { key: string; value: string }[] = [];

    mockExecFileSync.mockImplementation((cmd, args, opts) => {
      const argsArr = args as string[];
      const options = opts as { cwd?: string };

      // git rev-parse --abbrev-ref HEAD (resolveBaseBranch: getCurrentBranch)
      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref' && argsArr[2] === 'HEAD') {
        return 'main\n';
      }

      // git clone
      if (isCloneCommand(argsArr)) {
        return Buffer.from('');
      }

      // git remote remove origin
      if (argsArr[0] === 'remote' && argsArr[1] === 'remove') {
        return Buffer.from('');
      }

      // git config --local <key> (reading from source repo)
      if (argsArr[0] === 'config' && argsArr[1] === '--local') {
        const key = argsArr[2]!;
        if (key in localConfigs) {
          return Buffer.from(localConfigs[key] + '\n');
        }
        throw new Error(`key ${key} not set`);
      }

      // git config --get core.sshCommand (reading the effective SSH command)
      if (argsArr[0] === 'config' && argsArr[1] === '--get') {
        throw Object.assign(new Error('key not set'), { status: 1 });
      }

      // git config <key> <value> (writing to clone)
      if (argsArr[0] === 'config' && argsArr.length === 3 && argsArr[1] !== '--local') {
        configSetCalls.push({ key: argsArr[1]!, value: argsArr[2]! });
        return Buffer.from('');
      }

      // git show-ref --verify --quiet (branchExists check)
      if (argsArr[0] === 'show-ref') {
        throw new Error('branch not found');
      }

      // git checkout -b (new branch)
      if (argsArr[0] === 'checkout') {
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    return configSetCalls;
  }

  it('should propagate user.name and user.email from source repo to clone', () => {
    const configSetCalls = setupMock({
      'user.name': 'Test User',
      'user.email': 'test@example.com',
    });

    createSharedClone('/project', {
      worktree: '/tmp/clone-dest',
      taskSlug: 'test-task',
    });

    expect(configSetCalls).toContainEqual({ key: 'user.name', value: 'Test User' });
    expect(configSetCalls).toContainEqual({ key: 'user.email', value: 'test@example.com' });
  });

  it('should skip config propagation when source repo has no local user config', () => {
    const configSetCalls = setupMock({});

    createSharedClone('/project', {
      worktree: '/tmp/clone-dest',
      taskSlug: 'test-task',
    });

    expect(configSetCalls).toHaveLength(0);
  });

  it('should propagate only user.name when user.email is not set', () => {
    const configSetCalls = setupMock({
      'user.name': 'Test User',
    });

    createSharedClone('/project', {
      worktree: '/tmp/clone-dest',
      taskSlug: 'test-task',
    });

    expect(configSetCalls).toEqual([{ key: 'user.name', value: 'Test User' }]);
  });

  it('should propagate git config when using createTempCloneForBranch', () => {
    const configSetCalls = setupMock({
      'user.name': 'Temp User',
      'user.email': 'temp@example.com',
    });

    // Adjust mock to allow checkout of existing branch
    const originalImpl = mockExecFileSync.getMockImplementation()!;
    mockExecFileSync.mockImplementation((cmd, args, opts) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'checkout' && argsArr[1] === 'existing-branch') {
        return Buffer.from('');
      }
      return originalImpl(cmd, args, opts);
    });

    createTempCloneForBranch('/project', 'existing-branch');

    expect(configSetCalls).toContainEqual({ key: 'user.name', value: 'Temp User' });
    expect(configSetCalls).toContainEqual({ key: 'user.email', value: 'temp@example.com' });
  });
});

describe('branch and worktree path formatting with issue numbers', () => {
  function setupMockForPathTest() {
    mockExecFileSync.mockImplementation((cmd, args) => {
      const argsArr = args as string[];

      // git rev-parse --abbrev-ref HEAD (resolveBaseBranch: getCurrentBranch)
      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref' && argsArr[2] === 'HEAD') {
        return 'main\n';
      }

      // git clone
      if (isCloneCommand(argsArr)) {
        const clonePath = argsArr[argsArr.length - 1];
        return Buffer.from(`Cloning into '${clonePath}'...`);
      }

      // git remote remove origin
      if (argsArr[0] === 'remote' && argsArr[1] === 'remove') {
        return Buffer.from('');
      }

      // git config
      if (argsArr[0] === 'config') {
        return Buffer.from('');
      }

      // git show-ref --verify --quiet (branchExists check)
      if (argsArr[0] === 'show-ref') {
        throw new Error('branch not found');
      }

      // git checkout -b (new branch)
      if (argsArr[0] === 'checkout' && argsArr[1] === '-b') {
        const branchName = argsArr[2];
        return Buffer.from(`Switched to a new branch '${branchName}'`);
      }

      return Buffer.from('');
    });
  }

  it('should format branch as takt/{issue}/{slug} when issue number is provided', () => {
    setupMockForPathTest();

    const result = createSharedClone('/project', {
      worktree: true,
      taskSlug: 'fix-login-timeout',
      issueNumber: 99,
    });

    expect(result.branch).toBe('takt/99/fix-login-timeout');
  });

  it('should format branch as takt/{timestamp}-{slug} when no issue number', () => {
    setupMockForPathTest();

    const result = createSharedClone('/project', {
      worktree: true,
      taskSlug: 'regular-task',
    });

    expect(result.branch).toMatch(/^takt\/\d{8}T\d{4}-regular-task$/);
  });

  it('should format worktree path as readable filesystem-safe stem with a unique suffix when issue number is provided', () => {
    setupMockForPathTest();

    const result = createSharedClone('/project', {
      worktree: true,
      taskSlug: 'fix-bug',
      issueNumber: 99,
    });

    expect(result.path).toMatch(/\/\d{8}T\d{4}-99-fix-bug-[a-f0-9]{16}$/);
    expect(path.basename(result.path)).toMatch(/^[a-zA-Z0-9-]+$/);
  });

  it('should format worktree path as readable filesystem-safe stem with a unique suffix when no issue number', () => {
    setupMockForPathTest();

    const result = createSharedClone('/project', {
      worktree: true,
      taskSlug: 'regular-task',
    });

    expect(result.path).toMatch(/\/\d{8}T\d{4}-regular-task-[a-f0-9]{16}$/);
    expect(path.basename(result.path)).toMatch(/^[a-zA-Z0-9-]+$/);
  });

  it('should use custom branch when provided, ignoring issue number', () => {
    setupMockForPathTest();

    const result = createSharedClone('/project', {
      worktree: true,
      taskSlug: 'task',
      issueNumber: 99,
      branch: 'custom-branch-name',
    });

    expect(result.branch).toBe('custom-branch-name');
  });

  it('should use custom worktree path when provided, ignoring issue formatting', () => {
    setupMockForPathTest();

    const result = createSharedClone('/project', {
      worktree: '/custom/path/to/worktree',
      taskSlug: 'task',
      issueNumber: 99,
    });

    expect(result.path).toBe('/custom/path/to/worktree');
  });

  it('should append a unique suffix to the timestamp-only path when issue number is provided but slug is empty', () => {
    setupMockForPathTest();

    const result = createSharedClone('/project', {
      worktree: true,
      taskSlug: '', // empty slug
      issueNumber: 99,
    });

    expect(result.branch).toMatch(/^takt\/\d{8}T\d{4}$/);
    expect(result.path).toMatch(/\/\d{8}T\d{4}-[a-f0-9]{16}$/);
  });

  it.each([
    ['whitespace', 'fix review comments', undefined, 'fix-review-comments'],
    ['path separators', '../../../escape', 99, 'escape'],
    ['dot segments', '..', undefined, undefined],
  ])('should keep the clone path inside its base directory when the task slug contains %s', (
    _description,
    taskSlug,
    issueNumber,
    normalizedSlug,
  ) => {
    setupMockForPathTest();

    const result = createSharedClone('/project', {
      worktree: true,
      taskSlug,
      branch: 'path-test',
      ...(issueNumber === undefined ? {} : { issueNumber }),
    });

    const cloneBaseDir = '/takt-worktrees';
    expect(path.relative(cloneBaseDir, result.path)).not.toMatch(/^\.\.(?:\/|$)/);
    expect(path.basename(result.path)).toMatch(/^[a-zA-Z0-9-]+$/);
    if (normalizedSlug === undefined) {
      expect(path.basename(result.path)).not.toContain('..');
    } else {
      expect(path.basename(result.path)).toContain(normalizedSlug);
    }
  });
});

describe('resolveBaseBranch', () => {
  it('should prefetch an explicitly specified branch before clone when auto_fetch is disabled', () => {
    const fetchCalls: string[][] = [];

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'fetch') {
        fetchCalls.push(argsArr);
        return Buffer.from('');
      }
      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref') {
        return 'main\n';
      }
      if (isCloneCommand(argsArr)) return Buffer.from('');
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'show-ref') {
        throw new Error('branch not found');
      }
      if (argsArr[0] === 'checkout') return Buffer.from('');
      return Buffer.from('');
    });

    createSharedClone('/project', {
      worktree: true,
      taskSlug: 'test-no-fetch',
      branch: 'feature/test-no-fetch',
    });

    expect(fetchCalls.length).toBeGreaterThanOrEqual(1);
    expect(fetchCalls[0]!.slice(0, 3)).toEqual(['fetch', '--force', 'origin']);
    expect(fetchCalls[0]![3]).toBe('refs/heads/feature/test-no-fetch:refs/remotes/origin/feature/test-no-fetch');
  });

  it('should use remote default branch as base when no base_branch config', () => {
    const cloneCalls: string[][] = [];

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === 'refs/remotes/origin/HEAD') {
        return 'refs/remotes/origin/develop\n';
      }
      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref') {
        return 'feature-branch\n';
      }
      if (isCloneCommand(argsArr)) {
        cloneCalls.push(argsArr);
        return Buffer.from('');
      }
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'show-ref') {
        throw new Error('branch not found');
      }
      if (argsArr[0] === 'checkout') return Buffer.from('');
      return Buffer.from('');
    });

    createSharedClone('/project', {
      worktree: true,
      taskSlug: 'use-default-branch',
    });

    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]).toContain('--branch');
    expect(cloneCalls[0]).toContain('develop');
  });

  it('should use explicit baseBranch from options when provided', () => {
    const cloneCalls: string[][] = [];

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref') {
        return 'main\n';
      }
      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === 'refs/remotes/origin/HEAD') {
        return 'refs/remotes/origin/develop\n';
      }
      if (isCloneCommand(argsArr)) {
        cloneCalls.push(argsArr);
        return Buffer.from('');
      }
      if (argsArr[0] === 'remote') {
        return Buffer.from('');
      }
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') {
          throw new Error('not set');
        }
        return Buffer.from('');
      }
      if (argsArr[0] === 'show-ref') {
        const ref = argsArr[3]; // show-ref --verify --quiet <ref>
        if (ref === 'refs/heads/release/main' || ref === 'refs/remotes/origin/release/main') {
          return Buffer.from('');
        }
        throw new Error('branch not found');
      }
      if (argsArr[0] === 'checkout') {
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    createSharedClone('/project', ({
      worktree: true,
      taskSlug: 'explicit-base-branch',
      baseBranch: 'release/main',
    } as unknown) as { worktree: true; taskSlug: string; baseBranch: string });

    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]).toContain('--branch');
    expect(cloneCalls[0]).toContain('release/main');
  });

  it('should throw when explicit baseBranch is whitespace', () => {
    expect(() => createSharedClone('/project', {
      worktree: true,
      taskSlug: 'whitespace-base-branch',
      baseBranch: '   ',
    })).toThrow('Base branch override must not be empty.');
  });

  it('should throw when explicit baseBranch is invalid ref', () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'show-ref') {
        throw new Error('branch not found');
      }
      if (argsArr[0] === 'check-ref-format') {
        throw new Error('invalid ref');
      }
      return Buffer.from('');
    });

    expect(() => createSharedClone('/project', {
      worktree: true,
      taskSlug: 'invalid-base-branch',
      baseBranch: 'invalid..name',
    })).toThrow('Invalid base branch: invalid..name');
  });

  it('should throw when explicit baseBranch does not exist locally or on origin', () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'show-ref') {
        throw new Error('branch not found');
      }

      return Buffer.from('');
    });

    expect(() => createSharedClone('/project', {
      worktree: true,
      taskSlug: 'missing-base-branch',
      baseBranch: 'missing/branch',
    })).toThrow('Base branch does not exist: missing/branch');
  });

  it('should continue explicitly specified branch creation when fetch fails (network error)', () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'fetch') {
        throw new Error('Could not resolve host: github.com');
      }
      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref') {
        return 'main\n';
      }
      if (isCloneCommand(argsArr)) return Buffer.from('');
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'show-ref') throw new Error('branch not found');
      if (argsArr[0] === 'checkout') return Buffer.from('');
      return Buffer.from('');
    });

    const result = createSharedClone('/project', {
      worktree: true,
      taskSlug: 'offline-task',
      branch: 'feature/offline-task',
    });

    expect(result.branch).toMatch(/offline-task$/);
  });

  it('should also resolve base branch before createTempCloneForBranch', () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref') {
        return 'main\n';
      }
      if (isCloneCommand(argsArr)) return Buffer.from('');
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      return Buffer.from('');
    });

    const result = createTempCloneForBranch('/project', 'existing-branch');
    expect(result.branch).toBe('existing-branch');
  });
});

describe('clone submodule arguments', () => {
  function setupCloneArgsCapture(): string[][] {
    const cloneCalls: string[][] = [];

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref' && argsArr[2] === 'HEAD') {
        return 'main\n';
      }
      if (isCloneCommand(argsArr)) {
        cloneCalls.push(argsArr);
        return Buffer.from('');
      }
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'show-ref') {
        throw new Error('branch not found');
      }
      if (argsArr[0] === 'checkout') return Buffer.from('');

      return Buffer.from('');
    });

    return cloneCalls;
  }

  it('should append recurse flag when submodules is all', () => {
    mockLoadProjectConfig.mockReturnValue({ submodules: 'all' });
    const cloneCalls = setupCloneArgsCapture();

    createSharedClone('/project', {
      worktree: true,
      taskSlug: 'submodule-all',
    });

    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]).toContain('--recurse-submodules');
  });

  it('should append path-scoped recurse flags when submodules is explicit list', () => {
    mockLoadProjectConfig.mockReturnValue({ submodules: ['path/a', 'path/b'] });
    const cloneCalls = setupCloneArgsCapture();

    createSharedClone('/project', {
      worktree: true,
      taskSlug: 'submodule-path-list',
    });

    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]).toContain('--recurse-submodules=path/a');
    expect(cloneCalls[0]).toContain('--recurse-submodules=path/b');
    const creatingLog = mockLogInfo.mock.calls.find((call) =>
      typeof call[0] === 'string' && call[0].includes('Creating shared clone')
    );
    expect(creatingLog?.[0]).toContain('targets: path/a, path/b');
  });

  it('should append recurse flag when withSubmodules is true and submodules is unset', () => {
    mockLoadProjectConfig.mockReturnValue({ withSubmodules: true });
    const cloneCalls = setupCloneArgsCapture();

    createSharedClone('/project', {
      worktree: true,
      taskSlug: 'with-submodules-fallback',
    });

    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]).toContain('--recurse-submodules');
    const creatingLog = mockLogInfo.mock.calls.find((call) =>
      typeof call[0] === 'string' && call[0].includes('Creating shared clone')
    );
    expect(creatingLog?.[0]).toContain('with submodule');
    expect(creatingLog?.[0]).toContain('targets: all');
  });

  it('should keep existing clone args when submodule acquisition is disabled', () => {
    mockLoadProjectConfig.mockReturnValue({ withSubmodules: false });
    const cloneCalls = setupCloneArgsCapture();

    createSharedClone('/project', {
      worktree: true,
      taskSlug: 'without-submodules',
    });

    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]!.some((arg) => arg.startsWith('--recurse-submodules'))).toBe(false);
    const creatingLog = mockLogInfo.mock.calls.find((call) =>
      typeof call[0] === 'string' && call[0].includes('Creating shared clone')
    );
    expect(creatingLog?.[0]).toContain('without submodule');
    expect(creatingLog?.[0]).toContain('targets: none');
  });
});

describe('branchExists remote tracking branch fallback', () => {
  it('should clone default branch and fetch remote ref when only remote tracking branch exists', () => {
    const cloneCalls: string[][] = [];
    const fetchCalls: string[][] = [];
    const checkoutCalls: string[][] = [];

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      // show-ref: local fails, remote succeeds
      if (argsArr[0] === 'show-ref') {
        const ref = argsArr[3];
        if (typeof ref === 'string' && ref.startsWith('refs/remotes/origin/')) {
          return Buffer.from('');
        }
        throw new Error('branch not found');
      }

      if (isCloneCommand(argsArr)) {
        cloneCalls.push(argsArr);
        return Buffer.from('');
      }
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'fetch') {
        fetchCalls.push(argsArr);
        return Buffer.from('');
      }
      if (argsArr[0] === 'checkout') {
        checkoutCalls.push(argsArr);
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    const result = createSharedClone('/project', {
      worktree: '/tmp/clone-remote-branch',
      taskSlug: 'remote-branch-task',
      branch: 'feature/remote-only',
    });

    expect(result.branch).toBe('feature/remote-only');

    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]).not.toContain('--branch');

    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0]).toEqual([
      'fetch',
      '--force',
      'origin',
      'refs/heads/feature/remote-only:refs/remotes/origin/feature/remote-only',
    ]);
    expect(fetchCalls[1]).toContain('refs/remotes/origin/feature/remote-only:refs/heads/feature/remote-only');

    expect(checkoutCalls).toHaveLength(1);
    expect(checkoutCalls[0]).toEqual([
      'checkout',
      '-B',
      'feature/remote-only',
      'refs/heads/feature/remote-only',
    ]);
  });

  it('should detach HEAD before fetch when clone has the target branch checked out', () => {
    const callOrder: string[] = [];

    mockExecFileSync.mockImplementation((_cmd, args, opts) => {
      const argsArr = args as string[];
      const cwd = (opts as { cwd?: string } | undefined)?.cwd;

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === '--quiet') {
        expect(cwd).toBe('/tmp/clone');
        return Buffer.from('feature/checked-out\n');
      }
      if (argsArr[0] === 'checkout' && argsArr[1] === '--detach') {
        expect(cwd).toBe('/tmp/clone');
        callOrder.push('detach');
        return Buffer.from('');
      }
      if (argsArr[0] === 'fetch') {
        callOrder.push('fetch');
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    fetchRemoteBranchIntoIsolatedClone('/project', '/tmp/clone', 'feature/checked-out');

    expect(callOrder).toEqual(['detach', 'fetch']);
  });

  it('should skip detach when clone HEAD is on a different branch', () => {
    const callOrder: string[] = [];

    mockExecFileSync.mockImplementation((_cmd, args, opts) => {
      const argsArr = args as string[];
      const cwd = (opts as { cwd?: string } | undefined)?.cwd;

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === '--quiet') {
        expect(cwd).toBe('/tmp/clone');
        return Buffer.from('main\n');
      }
      if (argsArr[0] === 'checkout' && argsArr[1] === '--detach') {
        callOrder.push('detach');
        return Buffer.from('');
      }
      if (argsArr[0] === 'fetch') {
        callOrder.push('fetch');
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    fetchRemoteBranchIntoIsolatedClone('/project', '/tmp/clone', 'feature/other-branch');

    expect(callOrder).toEqual(['fetch']);
  });

  it('should skip detach when HEAD is already detached (exit 1)', () => {
    const callOrder: string[] = [];

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === '--quiet') {
        const err = new Error('not a symbolic ref');
        (err as Error & { status: number }).status = 1;
        throw err;
      }
      if (argsArr[0] === 'checkout' && argsArr[1] === '--detach') {
        callOrder.push('detach');
        return Buffer.from('');
      }
      if (argsArr[0] === 'fetch') {
        callOrder.push('fetch');
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    fetchRemoteBranchIntoIsolatedClone('/project', '/tmp/clone', 'feature/any');

    expect(callOrder).toEqual(['fetch']);
  });

  it('should propagate symbolic-ref fatal error (exit 128) instead of treating as detached', () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === '--quiet') {
        const err = new Error('fatal: not a git repository');
        (err as Error & { status: number }).status = 128;
        throw err;
      }

      return Buffer.from('');
    });

    expect(() =>
      fetchRemoteBranchIntoIsolatedClone('/project', '/tmp/clone', 'feature/any'),
    ).toThrow('fatal: not a git repository');
  });

  it('should propagate detach failure instead of swallowing it', () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === '--quiet') {
        return Buffer.from('feature/will-fail-detach\n');
      }
      if (argsArr[0] === 'checkout' && argsArr[1] === '--detach') {
        throw new Error('checkout --detach failed');
      }

      return Buffer.from('');
    });

    expect(() =>
      fetchRemoteBranchIntoIsolatedClone('/project', '/tmp/clone', 'feature/will-fail-detach'),
    ).toThrow('checkout --detach failed');
  });

  it('should detach HEAD before fetch in abortable path and reject without detach', async () => {
    const callOrder: string[] = [];
    let detached = false;

    mockExecFileSync.mockImplementation((_cmd, args, opts) => {
      const argsArr = args as string[];
      const cwd = (opts as { cwd?: string } | undefined)?.cwd;

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === '--quiet') {
        expect(cwd).toBe('/tmp/clone');
        return Buffer.from('feature/abortable-checked-out\n');
      }
      if (argsArr[0] === 'checkout' && argsArr[1] === '--detach') {
        expect(cwd).toBe('/tmp/clone');
        callOrder.push('detach');
        detached = true;
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    mockSpawn.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      callOrder.push(`spawn-${argsArr[0]}`);
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        pid: number;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 12345;
      child.kill = vi.fn();

      setImmediate(() => {
        if (argsArr[0] === 'fetch' && !detached) {
          child.stderr.emit('data', 'fatal: refusing to fetch into checked-out branch');
          child.emit('close', 128);
          return;
        }
        child.emit('close', 0);
      });

      return child as never;
    });

    await fetchRemoteBranchIntoIsolatedCloneAbortable('/project', '/tmp/clone', 'feature/abortable-checked-out');

    expect(callOrder).toEqual(['detach', 'spawn-fetch']);
  });

  it('should skip detach in abortable path when HEAD is already detached (exit 1)', async () => {
    const callOrder: string[] = [];

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === '--quiet') {
        const err = new Error('not a symbolic ref');
        (err as Error & { status: number }).status = 1;
        throw err;
      }
      if (argsArr[0] === 'checkout' && argsArr[1] === '--detach') {
        callOrder.push('detach');
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    mockGitSpawn((args) => {
      if (args[0] === 'fetch') {
        callOrder.push('fetch');
      }
      return 0;
    });

    await fetchRemoteBranchIntoIsolatedCloneAbortable('/project', '/tmp/clone', 'feature/any');

    expect(callOrder).toEqual(['fetch']);
  });

  it('should propagate symbolic-ref fatal error in abortable path', async () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === '--quiet') {
        const err = new Error('fatal: not a git repository');
        (err as Error & { status: number }).status = 128;
        throw err;
      }

      return Buffer.from('');
    });

    await expect(
      fetchRemoteBranchIntoIsolatedCloneAbortable('/project', '/tmp/clone', 'feature/any'),
    ).rejects.toThrow('fatal: not a git repository');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('should propagate detach failure in abortable path', async () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === '--quiet') {
        return Buffer.from('feature/will-fail-detach\n');
      }
      if (argsArr[0] === 'checkout' && argsArr[1] === '--detach') {
        throw new Error('checkout --detach failed');
      }

      return Buffer.from('');
    });

    await expect(
      fetchRemoteBranchIntoIsolatedCloneAbortable('/project', '/tmp/clone', 'feature/will-fail-detach'),
    ).rejects.toThrow('checkout --detach failed');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('should not inspect or detach HEAD in abortable path when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      fetchRemoteBranchIntoIsolatedCloneAbortable(
        '/project',
        '/tmp/clone',
        'feature/pre-aborted',
        controller.signal,
      ),
    ).rejects.toThrow('Task execution aborted');

    expect(mockExecFileSync).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('should succeed via createSharedClone when parent HEAD matches the target remote branch', () => {
    const callOrder: string[] = [];
    const branch = 'feature/head-matches-target';

    mockExecFileSync.mockImplementation((_cmd, args, opts) => {
      const argsArr = args as string[];
      const cwd = (opts as { cwd?: string } | undefined)?.cwd;

      if (argsArr[0] === 'show-ref') {
        const ref = argsArr[3];
        if (typeof ref === 'string' && ref.startsWith('refs/remotes/origin/')) {
          return Buffer.from('');
        }
        throw new Error('branch not found');
      }
      if (isCloneCommand(argsArr)) return Buffer.from('');
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'fetch' && argsArr[1] === 'origin') return Buffer.from('');

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === '--quiet' && cwd === `/tmp/clone-head-match`) {
        return Buffer.from(`${branch}\n`);
      }
      if (argsArr[0] === 'checkout' && argsArr[1] === '--detach' && cwd === `/tmp/clone-head-match`) {
        callOrder.push('detach');
        return Buffer.from('');
      }
      if (argsArr[0] === 'fetch' && argsArr.includes('--no-write-fetch-head')) {
        callOrder.push('fetch');
        return Buffer.from('');
      }
      if (argsArr[0] === 'checkout' && argsArr[1] === '-B' && argsArr[2] === branch) {
        callOrder.push('checkout');
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    const result = createSharedClone('/project', {
      worktree: '/tmp/clone-head-match',
      taskSlug: 'head-match-task',
      branch,
    });

    expect(result.branch).toBe(branch);
    expect(callOrder).toEqual(['detach', 'fetch', 'checkout']);
  });

  it('should succeed via createSharedCloneAbortable when parent HEAD matches the target remote branch', async () => {
    const callOrder: string[] = [];
    const branch = 'feature/abortable-head-match';

    mockExecFileSync.mockImplementation((_cmd, args, opts) => {
      const argsArr = args as string[];
      const cwd = (opts as { cwd?: string } | undefined)?.cwd;

      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === '--quiet' && cwd === '/tmp/clone-abortable-head-match') {
        return Buffer.from(`${branch}\n`);
      }
      if (argsArr[0] === 'checkout' && argsArr[1] === '--detach' && cwd === '/tmp/clone-abortable-head-match') {
        callOrder.push('detach');
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    let detached = false;
    mockSpawn.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        pid: number;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 12345;
      child.kill = vi.fn();

      if (argsArr[0] === 'fetch' && argsArr.includes('--no-write-fetch-head')) {
        callOrder.push('fetch');
        detached = callOrder.includes('detach');
      }
      if (argsArr[0] === 'checkout' && argsArr[1] === '-B' && argsArr[2] === branch) {
        callOrder.push('checkout');
      }

      setImmediate(() => {
        if (argsArr[0] === 'show-ref') {
          const ref = String(argsArr[3]);
          if (ref.startsWith('refs/remotes/origin/')) {
            child.emit('close', 0);
          } else {
            child.emit('close', 1);
          }
          return;
        }
        if (argsArr[0] === 'fetch' && argsArr.includes('--no-write-fetch-head') && !detached) {
          child.stderr.emit('data', 'fatal: refusing to fetch into checked-out branch');
          child.emit('close', 128);
          return;
        }
        child.emit('close', 0);
      });

      return child as never;
    });

    const result = await createSharedCloneAbortable('/project', {
      worktree: '/tmp/clone-abortable-head-match',
      taskSlug: 'abortable-head-match-task',
      branch,
    });

    expect(result.branch).toBe(branch);
    expect(callOrder).toEqual(['detach', 'fetch', 'checkout']);
  });

  it('should not detach via createSharedCloneAbortable when aborted before remote branch fetch', async () => {
    const controller = new AbortController();
    const callOrder: string[] = [];
    const branch = 'feature/abort-before-detach';

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'remote') {
        controller.abort();
        return Buffer.from('');
      }
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === '--quiet') {
        callOrder.push('symbolic-ref');
        return Buffer.from(`${branch}\n`);
      }
      if (argsArr[0] === 'checkout' && argsArr[1] === '--detach') {
        callOrder.push('detach');
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    mockGitSpawn((args) => {
      if (args[0] === 'show-ref') {
        const ref = String(args[3]);
        return ref.startsWith('refs/remotes/origin/') ? 0 : 1;
      }
      return 0;
    });

    await expect(
      createSharedCloneAbortable('/project', {
        worktree: '/tmp/clone-abort-before-detach',
        taskSlug: 'abort-before-detach',
        branch,
      }, controller.signal),
    ).rejects.toThrow('Task execution aborted');

    expect(callOrder).toEqual([]);
  });

  it('should sanitize remote branch fetch errors before throwing', () => {
    const hiddenProjectDir = '/hidden/main';
    const branch = 'feature/remote-fetch-failure';

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'fetch' && argsArr.includes('--no-write-fetch-head') && argsArr.includes(hiddenProjectDir)) {
        const error = new Error(`fatal: fetch from ${hiddenProjectDir} failed`);
        (error as Error & { stderr: Buffer }).stderr = Buffer.from(`fatal: ${hiddenProjectDir} is not accessible`);
        throw error;
      }
      if (argsArr[0] === 'fetch') return Buffer.from('');
      if (argsArr[0] === 'show-ref') {
        const ref = argsArr[3];
        if (typeof ref === 'string' && ref.startsWith('refs/remotes/origin/')) {
          return Buffer.from('');
        }
        throw new Error('branch not found');
      }
      if (isCloneCommand(argsArr)) return Buffer.from('');
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    let thrown: Error | undefined;
    try {
      createSharedClone(hiddenProjectDir, {
        worktree: '/tmp/remote-fetch-failure',
        taskSlug: 'remote-fetch-failure',
        branch,
      });
    } catch (err) {
      thrown = err as Error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(thrown?.message).toEqual(expect.stringMatching(/\S/));
    expect(thrown?.message).not.toContain(hiddenProjectDir);
    expect(serializedCloneLogs()).not.toContain(hiddenProjectDir);
  });

  it('should sanitize abortable remote branch fetch errors before throwing', async () => {
    const hiddenProjectDir = '/hidden/main';
    const branch = 'feature/abortable-remote-fetch-failure';

    mockSpawn.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        pid: number;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 12345;
      child.kill = vi.fn();

      setImmediate(() => {
        if (argsArr[0] === 'fetch' && argsArr.includes('--no-write-fetch-head') && argsArr.includes(hiddenProjectDir)) {
          child.stderr.emit('data', `fatal: fetch from ${hiddenProjectDir} failed`);
          child.emit('close', 1);
          return;
        }
        child.emit('close', 0);
      });

      return child as never;
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      return Buffer.from('');
    });

    let thrown: Error | undefined;
    try {
      await createSharedCloneAbortable(hiddenProjectDir, {
        worktree: '/tmp/abortable-remote-fetch-failure',
        taskSlug: 'abortable-remote-fetch-failure',
        branch,
      });
    } catch (err) {
      thrown = err as Error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(thrown?.message).toEqual(expect.stringMatching(/\S/));
    expect(thrown?.message).not.toContain(hiddenProjectDir);
    expect(serializedCloneLogs()).not.toContain(hiddenProjectDir);
  });

  it('should create new branch when neither local nor remote tracking branch exists', () => {
    const cloneCalls: string[][] = [];
    const checkoutCalls: string[][] = [];

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref' && argsArr[2] === 'HEAD') {
        return 'main\n';
      }

      // Both local and remote tracking branch not found
      if (argsArr[0] === 'show-ref') {
        throw new Error('branch not found');
      }

      if (isCloneCommand(argsArr)) {
        cloneCalls.push(argsArr);
        return Buffer.from('');
      }
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'checkout') {
        checkoutCalls.push(argsArr);
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    const result = createSharedClone('/project', {
      worktree: '/tmp/clone-no-branch',
      taskSlug: 'no-branch-task',
      branch: 'feature/brand-new',
    });

    expect(result.branch).toBe('feature/brand-new');

    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]).toContain('--branch');
    expect(cloneCalls[0]).toContain('main');

    expect(checkoutCalls).toHaveLength(1);
    expect(checkoutCalls[0]).toEqual(['checkout', '-b', 'feature/brand-new']);
  });

  it('should prefer remote tracking branch over local when both exist (remote authoritative)', () => {
    const cloneCalls: string[][] = [];
    const fetchCalls: Array<{ cwd: string | undefined; args: string[] }> = [];
    const checkoutCalls: string[][] = [];

    mockExecFileSync.mockImplementation((_cmd, args, opts) => {
      const argsArr = args as string[];
      const cwd = (opts as { cwd?: string } | undefined)?.cwd;

      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref' && argsArr[2] === 'HEAD') {
        return 'main\n';
      }

      if (argsArr[0] === 'fetch') {
        fetchCalls.push({ cwd, args: [...argsArr] });
        return Buffer.from('');
      }

      if (argsArr[0] === 'show-ref') {
        const ref = argsArr[3];
        if (typeof ref === 'string' && ref.startsWith('refs/heads/')) {
          return Buffer.from('');
        }
        if (typeof ref === 'string' && ref.startsWith('refs/remotes/origin/')) {
          return Buffer.from('');
        }
        throw new Error('branch not found');
      }

      if (isCloneCommand(argsArr)) {
        cloneCalls.push([...argsArr]);
        return Buffer.from('');
      }
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'checkout') {
        checkoutCalls.push([...argsArr]);
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    const result = createSharedClone('/project', {
      worktree: '/tmp/clone-remote-wins',
      taskSlug: 'remote-wins-task',
      branch: 'feature/both-local-and-remote',
    });

    expect(result.branch).toBe('feature/both-local-and-remote');
    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]).not.toContain('feature/both-local-and-remote');
    const fetchIntoClone = fetchCalls.filter(
      (f) => f.cwd === '/tmp/clone-remote-wins' && f.args[0] === 'fetch',
    );
    expect(fetchIntoClone.length).toBeGreaterThanOrEqual(1);
    expect(fetchIntoClone[0]!.args.join(' ')).toContain('refs/remotes/origin/feature/both-local-and-remote');
    expect(checkoutCalls.some((c) => c[0] === 'checkout' && c[1] === '-B' && c[2] === 'feature/both-local-and-remote')).toBe(
      true,
    );
  });

  it('should use local branch only when remote tracking branch is missing', () => {
    const cloneCalls: string[][] = [];
    const checkoutCalls: string[][] = [];

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref' && argsArr[2] === 'HEAD') {
        return 'main\n';
      }

      if (argsArr[0] === 'fetch') {
        return Buffer.from('');
      }

      if (argsArr[0] === 'show-ref') {
        const ref = argsArr[3];
        if (typeof ref === 'string' && ref.startsWith('refs/heads/')) {
          return Buffer.from('');
        }
        throw new Error('branch not found');
      }

      if (isCloneCommand(argsArr)) {
        cloneCalls.push([...argsArr]);
        return Buffer.from('');
      }
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'checkout') {
        checkoutCalls.push([...argsArr]);
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    const result = createSharedClone('/project', {
      worktree: '/tmp/clone-local-only',
      taskSlug: 'local-only-task',
      branch: 'feature/local-only',
    });

    expect(result.branch).toBe('feature/local-only');
    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]).toContain('--branch');
    expect(cloneCalls[0]).toContain('feature/local-only');
    expect(checkoutCalls).toHaveLength(0);
  });
});

describe('prefetch existing branch on origin before clone (#557)', () => {
  it('should wrap a sync PR base prefetch failure without exposing raw git details', () => {
    let fetchCount = 0;
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'fetch') {
        fetchCount += 1;
        if (fetchCount === 2) {
          throw new Error('fatal: secret repository path');
        }
      }
      return Buffer.from('');
    });

    let caughtError: unknown;
    try {
      createSharedClone('/project', {
        worktree: '/tmp/pr-base-prefetch-failure',
        taskSlug: 'pr-base-prefetch-failure',
        branch: 'feature/pr-head',
        pullRequestBaseBranch: 'release/custom',
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    const message = (caughtError as Error).message;
    expect(message).toMatch(/\S/);
    expect(message).not.toContain('secret repository path');
  });

  it('should wrap an abortable PR base prefetch failure without exposing raw git details', async () => {
    let fetchCount = 0;
    mockSpawn.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        pid: number;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 12345;
      child.kill = vi.fn();

      setImmediate(() => {
        if (argsArr[0] === 'fetch') {
          fetchCount += 1;
          if (fetchCount === 2) {
            child.stderr.emit('data', 'fatal: secret repository path');
            child.emit('close', 1);
            return;
          }
        }
        child.emit('close', 0);
      });
      return child as never;
    });

    let caughtError: unknown;
    try {
      await createSharedCloneAbortable('/project', {
        worktree: '/tmp/pr-base-prefetch-failure',
        taskSlug: 'pr-base-prefetch-failure',
        branch: 'feature/pr-head',
        pullRequestBaseBranch: 'release/custom',
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    const message = (caughtError as Error).message;
    expect(message).toMatch(/\S/);
    expect(message).not.toContain('secret repository path');
  });

  it('should not expose the source path when sync prefetch fails', () => {
    const hiddenProjectDir = '/hidden/main';
    const branch = 'feature/prefetch-failure';

    mockExecFileSync.mockImplementation((_cmd, args, opts) => {
      const argsArr = args as string[];
      const cwd = (opts as { cwd?: string } | undefined)?.cwd;

      if (argsArr[0] === 'fetch' && cwd === hiddenProjectDir && argsArr[2] === 'origin') {
        throw new Error(`fatal: ${hiddenProjectDir} was not found`);
      }
      if (argsArr[0] === 'fetch') return Buffer.from('');
      if (isCloneCommand(argsArr)) return Buffer.from('');
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === 'refs/remotes/origin/HEAD') {
        return 'refs/remotes/origin/main\n';
      }
      if (argsArr[0] === 'show-ref') {
        throw new Error('branch not found');
      }
      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref') {
        return 'main\n';
      }
      if (argsArr[0] === 'checkout') return Buffer.from('');

      return Buffer.from('');
    });

    createSharedClone(hiddenProjectDir, {
      worktree: '/tmp/prefetch-failure',
      taskSlug: 'prefetch-failure',
      branch,
    });

    expect(serializedCloneLogs()).not.toContain(hiddenProjectDir);
  });

  it('should not expose the source path when abortable prefetch fails', async () => {
    const hiddenProjectDir = '/hidden/main';
    const branch = 'feature/abortable-prefetch-failure';

    mockSpawn.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        pid: number;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 12345;
      child.kill = vi.fn();

      setImmediate(() => {
        if (argsArr[0] === 'fetch' && argsArr[2] === 'origin') {
          child.stderr.emit('data', `fatal: ${hiddenProjectDir} was not found`);
          child.emit('close', 1);
          return;
        }
        if (argsArr[0] === 'show-ref' && String(argsArr[3]).startsWith('refs/remotes/origin/')) {
          child.emit('close', 1);
          return;
        }
        if (argsArr[0] === 'show-ref' && String(argsArr[3]).startsWith('refs/heads/')) {
          child.emit('close', 0);
          return;
        }
        child.emit('close', 0);
      });

      return child as never;
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      return Buffer.from('');
    });

    await createSharedCloneAbortable(hiddenProjectDir, {
      worktree: '/tmp/abortable-prefetch-failure',
      taskSlug: 'abortable-prefetch-failure',
      branch,
    });

    expect(serializedCloneLogs()).not.toContain(hiddenProjectDir);
  });

  it('should run fetch on project repo before clone when explicit branch is set (auto_fetch off)', () => {
    const opSequence: string[] = [];

    mockExecFileSync.mockImplementation((_cmd, args, opts) => {
      const argsArr = args as string[];
      const cwd = (opts as { cwd?: string } | undefined)?.cwd;

      if (argsArr[0] === 'fetch' && cwd === '/project') {
        opSequence.push('project-fetch');
        return Buffer.from('');
      }
      if (isCloneCommand(argsArr)) {
        opSequence.push('clone');
        return Buffer.from('');
      }

      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref' && argsArr[2] === 'HEAD') {
        return 'main\n';
      }
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'show-ref') {
        const ref = argsArr[3];
        if (typeof ref === 'string' && ref.startsWith('refs/remotes/origin/')) {
          return Buffer.from('');
        }
        throw new Error('branch not found');
      }
      if (argsArr[0] === 'fetch') {
        opSequence.push('other-fetch');
        return Buffer.from('');
      }
      if (argsArr[0] === 'checkout') {
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    createSharedClone('/project', {
      worktree: '/tmp/prefetch-test',
      taskSlug: 'prefetch-slug',
      branch: 'feature/prefetch-before-clone',
    });

    const projectFetchIdx = opSequence.indexOf('project-fetch');
    const cloneIdx = opSequence.indexOf('clone');
    expect(projectFetchIdx).toBeGreaterThanOrEqual(0);
    expect(cloneIdx).toBeGreaterThanOrEqual(0);
    expect(projectFetchIdx).toBeLessThan(cloneIdx);
  });

  it('should reuse a specified Issue branch after prefetch (auto_fetch off)', () => {
    const opSequence: string[] = [];

    mockExecFileSync.mockImplementation((_cmd, args, opts) => {
      const argsArr = args as string[];
      const cwd = (opts as { cwd?: string } | undefined)?.cwd;

      if (argsArr[0] === 'fetch' && cwd === '/project') {
        opSequence.push(`project-fetch:${argsArr[3]}`);
        return Buffer.from('');
      }
      if (isCloneCommand(argsArr)) {
        opSequence.push('clone');
        return Buffer.from('');
      }

      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref' && argsArr[2] === 'HEAD') {
        return 'main\n';
      }
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config') {
        if (argsArr[1] === '--local') throw new Error('not set');
        return Buffer.from('');
      }
      if (argsArr[0] === 'show-ref') {
        const ref = argsArr[3];
        if (typeof ref === 'string' && ref.startsWith('refs/remotes/origin/')) {
          return Buffer.from('');
        }
        throw new Error('branch not found');
      }
      if (argsArr[0] === 'fetch') {
        opSequence.push('other-fetch');
        return Buffer.from('');
      }
      if (argsArr[0] === 'checkout') {
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    createSharedClone('/project', {
      worktree: '/tmp/implicit-issue-prefetch',
      taskSlug: 'implicit-slug',
      issueNumber: 42,
      branch: 'takt/42/implicit-slug',
    });

    const prefetch = opSequence.find((s) => s.startsWith('project-fetch:'));
    expect(prefetch).toBe(
      'project-fetch:refs/heads/takt/42/implicit-slug:refs/remotes/origin/takt/42/implicit-slug',
    );
    const cloneIdx = opSequence.indexOf('clone');
    const prefetchIdx = opSequence.indexOf(prefetch!);
    expect(prefetchIdx).toBeGreaterThanOrEqual(0);
    expect(cloneIdx).toBeGreaterThanOrEqual(0);
    expect(prefetchIdx).toBeLessThan(cloneIdx);
  });
});

describe('autoFetch: true — fetch, rev-parse origin/<branch>, reset --hard', () => {
  it('should run git fetch, resolve origin/<branch> commit hash, and reset --hard in the clone', () => {
    mockResolveConfigValue.mockImplementation((_projectDir, key) => {
      if (key === 'autoFetch') {
        return true;
      }
      return undefined;
    });

    const fetchCalls: string[][] = [];
    const revParseOriginCalls: string[][] = [];
    const resetCalls: string[][] = [];

    mockExecFileSync.mockImplementation((_cmd, args, opts) => {
      const argsArr = args as string[];
      const options = opts as { encoding?: string } | undefined;

      // getCurrentBranch: git rev-parse --abbrev-ref HEAD (encoding: 'utf-8')
      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref') {
        return 'main';
      }

      // git fetch origin
      if (argsArr[0] === 'fetch') {
        fetchCalls.push(argsArr);
        return Buffer.from('');
      }

      // git rev-parse origin/<branch> (encoding: 'utf-8') — returns fetched commit hash
      if (
        argsArr[0] === 'rev-parse'
        && typeof argsArr[1] === 'string'
        && argsArr[1].startsWith('refs/remotes/origin/')
      ) {
        revParseOriginCalls.push(argsArr);
        return options?.encoding ? 'abc123def456' : Buffer.from('abc123def456\n');
      }

      // git reset --hard <commit>
      if (argsArr[0] === 'reset' && argsArr[1] === '--hard') {
        resetCalls.push(argsArr);
        return Buffer.from('');
      }

      // git clone
      if (isCloneCommand(argsArr)) return Buffer.from('');

      // git remote remove origin
      if (argsArr[0] === 'remote') return Buffer.from('');

      // git config --local (reading from source repo — nothing set)
      if (argsArr[0] === 'config' && argsArr[1] === '--local') throw new Error('not set');

      // git config <key> <value> (writing to clone)
      if (argsArr[0] === 'config') return Buffer.from('');

      // git show-ref --verify --quiet (branchExists) — branch not found, triggers new branch creation
      if (argsArr[0] === 'show-ref') throw new Error('branch not found');

      // git checkout -b
      if (argsArr[0] === 'checkout') return Buffer.from('');

      return Buffer.from('');
    });

    createSharedClone('/project-autofetch-test', {
      worktree: true,
      taskSlug: 'autofetch-task',
      branch: 'feature/autofetch-task',
    });

    expect(fetchCalls).toHaveLength(3);
    expect(fetchCalls[0]!.slice(0, 3)).toEqual(['fetch', '--force', 'origin']);
    expect(fetchCalls[0]![3]).toBe('refs/heads/feature/autofetch-task:refs/remotes/origin/feature/autofetch-task');
    expect(fetchCalls[1]).toEqual(['fetch', 'origin']);
    expect(fetchCalls[2]).toEqual([
      'fetch',
      '--no-write-fetch-head',
      '/project-autofetch-test',
      'abc123def456',
    ]);

    expect(revParseOriginCalls).toHaveLength(1);
    expect(revParseOriginCalls[0]).toEqual(['rev-parse', 'refs/remotes/origin/main']);

    expect(resetCalls).toHaveLength(1);
    expect(resetCalls[0]).toEqual(['reset', '--hard', 'abc123def456']);
  });
});

describe('shallow clone fallback', () => {
  const hiddenMainRepoPath = path.resolve('workspace', 'main');
  const linkedWorktreePath = path.resolve('workspace', 'linked');

  function setupShallowCloneMock(options: {
    shallowError: boolean;
    otherError?: string;
    shallowMessage?: string;
  }): { cloneCalls: string[][] } {
    const cloneCalls: string[][] = [];

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];

      // git rev-parse --abbrev-ref HEAD
      if (argsArr[0] === 'rev-parse' && argsArr[1] === '--abbrev-ref' && argsArr[2] === 'HEAD') {
        return 'main\n';
      }

      if (argsArr[0] === 'symbolic-ref' && argsArr[1] === 'refs/remotes/origin/HEAD') {
        return 'refs/remotes/origin/main\n';
      }

      // git clone
      if (isCloneCommand(argsArr)) {
        cloneCalls.push([...argsArr]);
        const hasReference = argsArr.includes('--reference');

        if (hasReference && options.shallowError) {
          const err = new Error('clone failed');
          (err as unknown as { stderr: Buffer }).stderr = Buffer.from(options.shallowMessage ?? `fatal: reference repository '${hiddenMainRepoPath}' is shallow`);
          throw err;
        }

        if (hasReference && options.otherError) {
          const err = new Error('clone failed');
          (err as unknown as { stderr: Buffer }).stderr = Buffer.from(options.otherError);
          throw err;
        }

        return Buffer.from('');
      }

      // git remote remove origin
      if (argsArr[0] === 'remote' && argsArr[1] === 'remove') {
        return Buffer.from('');
      }

      // git config --local (reading from source repo)
      if (argsArr[0] === 'config' && argsArr[1] === '--local') {
        throw new Error('not set');
      }

      // git config <key> <value> (writing to clone)
      if (argsArr[0] === 'config') {
        return Buffer.from('');
      }

      // git show-ref --verify --quiet (branchExists)
      if (argsArr[0] === 'show-ref') {
        throw new Error('branch not found');
      }

      // git checkout -b
      if (argsArr[0] === 'checkout') {
        return Buffer.from('');
      }

      return Buffer.from('');
    });

    return { cloneCalls };
  }

  function setupAbortableShallowCloneMock(shallowMessage?: string): { cloneCalls: string[][] } {
    const cloneCalls: string[][] = [];

    mockSpawn.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        pid: number;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 12345;
      child.kill = vi.fn();

      if (isCloneCommand(argsArr)) {
        cloneCalls.push([...argsArr]);
      }

      setImmediate(() => {
        if (argsArr[0] === 'fetch') {
          child.emit('close', 1);
          return;
        }
        if (argsArr[0] === 'show-ref' && String(argsArr[3]).startsWith('refs/remotes/origin/')) {
          child.emit('close', 1);
          return;
        }
        if (argsArr[0] === 'show-ref' && String(argsArr[3]).startsWith('refs/heads/')) {
          child.emit('close', 0);
          return;
        }
        if (isCloneCommand(argsArr) && argsArr.includes('--reference')) {
          child.stderr.emit('data', shallowMessage ?? `fatal: reference repository '${hiddenMainRepoPath}' is shallow`);
          child.emit('close', 1);
          return;
        }

        child.emit('close', 0);
      });

      return child as never;
    });

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config' && argsArr[1] === '--local') throw new Error('not set');
      if (argsArr[0] === 'config') return Buffer.from('');
      return Buffer.from('');
    });

    return { cloneCalls };
  }

  function setupAbortableCloneFailureMock(stderr: string): { cloneCalls: string[][] } {
    const cloneCalls: string[][] = [];

    mockSpawn.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        pid: number;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 12345;
      child.kill = vi.fn();

      if (isCloneCommand(argsArr)) {
        cloneCalls.push([...argsArr]);
      }

      setImmediate(() => {
        if (argsArr[0] === 'fetch') {
          child.emit('close', 1);
          return;
        }
        if (argsArr[0] === 'show-ref' && String(argsArr[3]).startsWith('refs/remotes/origin/')) {
          child.emit('close', 1);
          return;
        }
        if (argsArr[0] === 'show-ref' && String(argsArr[3]).startsWith('refs/heads/')) {
          child.emit('close', 0);
          return;
        }
        if (isCloneCommand(argsArr)) {
          child.stderr.emit('data', stderr);
          child.emit('close', 1);
          return;
        }

        child.emit('close', 0);
      });

      return child as never;
    });

    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config' && argsArr[1] === '--local') throw new Error('not set');
      if (argsArr[0] === 'config') return Buffer.from('');
      return Buffer.from('');
    });

    return { cloneCalls };
  }

  it('should fall back to clone without --reference when reference repository is shallow', () => {
    const { cloneCalls } = setupShallowCloneMock({ shallowError: true });

    createSharedClone(linkedWorktreePath, {
      worktree: '/tmp/shallow-test',
      taskSlug: 'shallow-fallback',
    });

    // Two clone attempts: first with --reference, then without
    expect(cloneCalls).toHaveLength(2);
    expect(cloneCalls[0]?.slice(0, 3)).toEqual(['-c', 'core.commitGraph=false', 'clone']);
    expect(cloneCalls[1]?.[0]).toBe('clone');

    // First attempt includes --reference and --dissociate
    expect(cloneCalls[0]).toContain('--reference');
    expect(cloneCalls[0]).toContain('--dissociate');
    expect(cloneCalls[0]).toContain('--no-local');

    // Second attempt (fallback) does not include --reference or --dissociate
    expect(cloneCalls[1]).not.toContain('--reference');
    expect(cloneCalls[1]).not.toContain('--dissociate');
    expect(cloneCalls[1]).toContain('--no-local');

    // Both attempts target the same clone path
    expect(cloneCalls[0]?.at(-1)).toBe('/tmp/shallow-test');
    expect(cloneCalls[1]?.at(-1)).toBe('/tmp/shallow-test');

    expect(serializedCloneLogs()).not.toContain(hiddenMainRepoPath);
  });

  it('should not expose the main repo path when abortable clone falls back from shallow reference', async () => {
    const { cloneCalls } = setupAbortableShallowCloneMock();

    await createSharedCloneAbortable(linkedWorktreePath, {
      worktree: '/tmp/abortable-shallow-test',
      taskSlug: 'shallow-fallback',
      branch: 'feature/local-branch',
    });

    expect(cloneCalls).toHaveLength(2);
    expect(cloneCalls[0]?.slice(0, 3)).toEqual(['-c', 'core.commitGraph=false', 'clone']);
    expect(cloneCalls[1]?.[0]).toBe('clone');
    expect(cloneCalls[0]).toContain('--reference');
    expect(cloneCalls[0]).toContain('--dissociate');
    expect(cloneCalls[0]).toContain('--no-local');
    expect(cloneCalls[1]).not.toContain('--reference');
    expect(cloneCalls[1]).not.toContain('--dissociate');
    expect(cloneCalls[1]).toContain('--no-local');
    expect(serializedCloneLogs()).not.toContain(hiddenMainRepoPath);
  });

  const newlineReferenceError = "fatal: reference repository '/work/my\nproject' is shallow\n";

  it('should fall back when the shallow reference path contains a newline', () => {
    const { cloneCalls } = setupShallowCloneMock({ shallowError: true, shallowMessage: newlineReferenceError });

    createSharedClone(linkedWorktreePath, { worktree: '/tmp/newline-reference', taskSlug: 'newline-reference' });

    expect(cloneCalls).toHaveLength(2);
    expect(cloneCalls[1]).not.toContain('--reference');
  });

  it('should fall back in the abortable clone when the shallow reference path contains a newline', async () => {
    const { cloneCalls } = setupAbortableShallowCloneMock(newlineReferenceError);

    await createSharedCloneAbortable(linkedWorktreePath, {
      worktree: '/tmp/newline-reference-abortable',
      taskSlug: 'newline-reference',
      branch: 'feature/local-branch',
    });

    expect(cloneCalls).toHaveLength(2);
    expect(cloneCalls[1]).not.toContain('--reference');
  });

  // A destination path may contain newlines, which can put a shallow-looking line in the middle of
  // git's "destination path ... already exists" error. That error must neither retry nor delete.
  const destinationExistsError = "fatal: destination path '/tmp/before\nfatal: reference repository 'p' is shallow\nafter' already exists and is not an empty directory.";

  it('should not retry or delete an existing destination whose path mimics the shallow error', () => {
    vi.mocked(fs.readdirSync).mockReturnValue(['existing'] as never);
    const { cloneCalls } = setupShallowCloneMock({ shallowError: false, otherError: destinationExistsError });

    expect(() => createSharedClone(hiddenMainRepoPath, {
      worktree: '/tmp/existing-destination',
      taskSlug: 'existing-destination',
    })).toThrow('Git clone failed');

    expect(cloneCalls).toHaveLength(1);
    expect(fs.rmSync).not.toHaveBeenCalled();
  });

  it('should not retry or delete an existing destination in the abortable clone either', async () => {
    vi.mocked(fs.readdirSync).mockReturnValue(['existing'] as never);
    const { cloneCalls } = setupAbortableCloneFailureMock(destinationExistsError);

    await expect(createSharedCloneAbortable(hiddenMainRepoPath, {
      worktree: '/tmp/existing-destination-abortable',
      taskSlug: 'existing-destination',
    })).rejects.toThrow('Git clone failed');

    expect(cloneCalls).toHaveLength(1);
    expect(fs.rmSync).not.toHaveBeenCalled();
  });

  it.each([
    ['an existing regular file (ENOTDIR)', 'ENOTDIR'],
    ['an unreadable directory (EACCES)', 'EACCES'],
  ])('should not retry or delete a destination that cannot be listed: %s', async (_label, code) => {
    vi.mocked(fs.readdirSync).mockImplementation(() => {
      throw Object.assign(new Error('cannot list'), { code });
    });
    const { cloneCalls } = setupShallowCloneMock({ shallowError: false, otherError: destinationExistsError });

    expect(() => createSharedClone(hiddenMainRepoPath, {
      worktree: '/tmp/existing-file-destination',
      taskSlug: 'existing-file',
    })).toThrow('Git clone failed');
    expect(cloneCalls).toHaveLength(1);
    expect(fs.rmSync).not.toHaveBeenCalled();

    const abortable = setupAbortableCloneFailureMock(destinationExistsError);
    await expect(createSharedCloneAbortable(hiddenMainRepoPath, {
      worktree: '/tmp/existing-file-destination-abortable',
      taskSlug: 'existing-file',
    })).rejects.toThrow('Git clone failed');
    expect(abortable.cloneCalls).toHaveLength(1);
    expect(fs.rmSync).not.toHaveBeenCalled();
  });

  it('should sanitize non-shallow clone errors before throwing', () => {
    const hiddenClonePath = '/tmp/sanitized-sync-clone';
    const { cloneCalls } = setupShallowCloneMock({
      shallowError: false,
      otherError: `fatal: failed to copy file to '${hiddenClonePath}/.git/objects/ab/cd' from ${hiddenMainRepoPath}: No such file or directory`,
    });

    let thrown: Error | undefined;
    try {
      createSharedClone(hiddenMainRepoPath, {
        worktree: hiddenClonePath,
        taskSlug: 'other-error',
      });
    } catch (err) {
      thrown = err as Error;
    }

    expect(cloneCalls).toHaveLength(1);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown?.message).toBe('Git clone failed');
    expect(thrown?.message).not.toContain(hiddenMainRepoPath);
    expect(thrown?.message).not.toContain(hiddenClonePath);
    expect(serializedCloneLogs()).not.toContain(hiddenMainRepoPath);
    expect(JSON.stringify(mockLogError.mock.calls)).not.toContain(hiddenClonePath);
    expect(mockLogError).toHaveBeenCalledWith('Git clone failed', {
      attempt: 'reference', reason: 'object-copy-failed',
    });
  });

  it('should sanitize abortable non-shallow clone errors before throwing', async () => {
    const hiddenClonePath = '/tmp/sanitized-abortable-clone';
    const { cloneCalls } = setupAbortableCloneFailureMock(
      `fatal: repository '${hiddenMainRepoPath}' does not exist while cloning ${hiddenClonePath}`,
    );

    let thrown: Error | undefined;
    try {
      await createSharedCloneAbortable(hiddenMainRepoPath, {
        worktree: hiddenClonePath,
        taskSlug: 'other-error',
        branch: 'feature/local-branch',
      });
    } catch (err) {
      thrown = err as Error;
    }

    expect(cloneCalls).toHaveLength(1);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown?.message).toBe('Git clone failed');
    expect(thrown?.message).not.toContain(hiddenMainRepoPath);
    expect(thrown?.message).not.toContain(hiddenClonePath);
    expect(serializedCloneLogs()).not.toContain(hiddenMainRepoPath);
    expect(JSON.stringify(mockLogError.mock.calls)).not.toContain(hiddenClonePath);
    expect(mockLogError).toHaveBeenCalledWith('Git clone failed', {
      attempt: 'reference', reason: 'other',
    });
  });

  it('should not fall back on non-shallow clone errors', () => {
    setupShallowCloneMock({
      shallowError: false,
      otherError: 'fatal: repository does not exist',
    });

    expect(() => {
      createSharedClone('/project', {
        worktree: '/tmp/other-error-test',
        taskSlug: 'other-error',
      });
    }).toThrow('Git clone failed');
  });

  it('should attempt --reference --dissociate clone first', () => {
    const { cloneCalls } = setupShallowCloneMock({ shallowError: false });

    createSharedClone('/project', {
      worktree: '/tmp/reference-first-test',
      taskSlug: 'reference-first',
    });

    // Only one clone call (successful on first attempt)
    expect(cloneCalls).toHaveLength(1);

    // First (and only) attempt includes --reference and --dissociate
    expect(cloneCalls[0]).toContain('--reference');
    expect(cloneCalls[0]).toContain('--dissociate');
    expect(cloneCalls[0]).toContain('--no-local');
  });
});

describe('cleanupOrphanedClone path traversal protection', () => {
  // projectDir = '/project' → resolveCloneBaseDir → path.join('/project', '..', 'takt-worktrees') = '/takt-worktrees'
  const PROJECT_DIR = '/project';
  const BRANCH = 'my-branch';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should refuse to remove clone path outside clone base directory', () => {
    // clonePath points above the clone base directory (path traversal attempt)
    vi.mocked(fs.readFileSync).mockReturnValueOnce(
      JSON.stringify({ clonePath: '/etc/malicious' })
    );
    vi.mocked(fs.existsSync).mockReturnValueOnce(true);

    cleanupOrphanedClone(PROJECT_DIR, BRANCH);

    expect(mockLogError).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ branch: BRANCH })
    );
    expect(vi.mocked(fs.rmSync)).not.toHaveBeenCalled();
  });

  it('should remove clone when path is within clone base directory', () => {
    // resolveCloneBaseDir('/project') = path.resolve('/project/../takt-worktrees') = '/takt-worktrees'
    const validClonePath = '/takt-worktrees/20260101T0000-my-task';
    vi.mocked(fs.readFileSync).mockReturnValueOnce(
      JSON.stringify({ clonePath: validClonePath })
    );
    vi.mocked(fs.existsSync)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true);

    cleanupOrphanedClone(PROJECT_DIR, BRANCH);

    expect(mockLogError).not.toHaveBeenCalled();
    expect(vi.mocked(fs.rmSync)).toHaveBeenCalledWith(
      validClonePath,
      expect.objectContaining({ recursive: true })
    );
  });

  it('should refuse to remove a symlinked clone whose real path escapes the clone base directory', () => {
    const symlinkClonePath = '/takt-worktrees/linked-clone';
    vi.mocked(fs.readFileSync).mockReturnValueOnce(
      JSON.stringify({ clonePath: symlinkClonePath })
    );
    vi.mocked(fs.existsSync)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true);
    vi.mocked(fs.realpathSync).mockImplementation((value: fs.PathLike) => {
      if (value === symlinkClonePath) {
        return '/outside/escaped-clone';
      }
      return String(value);
    });

    cleanupOrphanedClone(PROJECT_DIR, BRANCH);

    expect(mockLogError).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ branch: BRANCH, clonePath: symlinkClonePath })
    );
    expect(vi.mocked(fs.rmSync)).not.toHaveBeenCalled();
  });
});

describe('resolveCloneBaseDir parent-not-writable fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should fall back to .takt/worktrees when parent dir is not writable', () => {
    // Simulate /workspaces/ being read-only (devcontainer scenario)
    vi.mocked(fs.accessSync).mockImplementation(() => {
      throw new Error('EACCES: permission denied');
    });

    const manager = new CloneManager();
    vi.mocked(execFileSync).mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'show-ref') throw new Error('not found');
      if (argsArr[0] === 'symbolic-ref') return Buffer.from('refs/remotes/origin/main\n');
      if (isCloneCommand(argsArr)) return Buffer.from('');
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config' && argsArr[1] === '--local') throw new Error('not set');
      if (argsArr[0] === 'config') return Buffer.from('');
      if (argsArr[0] === 'checkout') return Buffer.from('');
      return Buffer.from('');
    });

    const result = manager.createSharedClone('/workspaces/hello-world', {
      worktree: true,
      taskSlug: 'test-task',
    });

    expect(result.path).toContain(path.join('/workspaces/hello-world', '.takt', 'worktrees'));
    expect(mockLogInfo).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ fallback: expect.stringContaining('.takt/worktrees') }),
    );
  });

  it('should use default ../takt-worktrees when parent dir is writable', () => {
    // accessSync does not throw = writable
    vi.mocked(fs.accessSync).mockImplementation(() => undefined);

    const manager = new CloneManager();
    vi.mocked(execFileSync).mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'show-ref') throw new Error('not found');
      if (argsArr[0] === 'symbolic-ref') return Buffer.from('refs/remotes/origin/main\n');
      if (isCloneCommand(argsArr)) return Buffer.from('');
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config' && argsArr[1] === '--local') throw new Error('not set');
      if (argsArr[0] === 'config') return Buffer.from('');
      if (argsArr[0] === 'checkout') return Buffer.from('');
      return Buffer.from('');
    });

    const result = manager.createSharedClone('/workspaces/hello-world', {
      worktree: true,
      taskSlug: 'test-task',
    });

    expect(result.path).toContain('takt-worktrees');
    expect(result.path).not.toContain('.takt/worktrees');
  });
});

describe('auto clone path allocation', () => {
  it('should sync project-local quality gate assets after creating a shared clone', () => {
    vi.mocked(fs.accessSync).mockImplementation(() => undefined);
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'fetch') throw new Error('missing remote branch');
      if (argsArr[0] === 'show-ref') throw new Error('missing local branch');
      if (argsArr[0] === 'symbolic-ref') return Buffer.from('refs/remotes/origin/main\n');
      if (isCloneCommand(argsArr)) return Buffer.from('');
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config' && argsArr[1] === '--local') throw new Error('not set');
      if (argsArr[0] === 'config') return Buffer.from('');
      if (argsArr[0] === 'checkout') return Buffer.from('');
      return Buffer.from('');
    });

    const result = new CloneManager().createSharedClone('/project', {
      worktree: '/tmp/takt-command-gate-clone',
      taskSlug: 'command-gate',
    });

    expect(result.path).toBe('/tmp/takt-command-gate-clone');
    expect(mockSyncProjectLocalTaktForRetry).toHaveBeenCalledWith('/project', '/tmp/takt-command-gate-clone');
  });

  it('should sync project-local quality gate assets after creating an abortable shared clone', async () => {
    vi.mocked(fs.accessSync).mockImplementation(() => undefined);
    mockGitSpawn((args) => {
      if (args[0] === 'fetch') return 1;
      if (args[0] === 'show-ref' && String(args[3]).startsWith('refs/remotes/origin/')) return 1;
      if (args[0] === 'show-ref' && String(args[3]).startsWith('refs/heads/')) return 0;
      return 0;
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config' && argsArr[1] === '--local') throw new Error('not set');
      if (argsArr[0] === 'config') return Buffer.from('');
      return Buffer.from('');
    });

    const result = await new CloneManager().createSharedCloneAbortable('/project', {
      worktree: '/tmp/takt-command-gate-abortable-clone',
      taskSlug: 'command-gate',
      branch: 'feature/local-command-gate',
    });

    expect(result.path).toBe('/tmp/takt-command-gate-abortable-clone');
    expect(mockSyncProjectLocalTaktForRetry).toHaveBeenCalledWith(
      '/project',
      '/tmp/takt-command-gate-abortable-clone',
    );
  });

  it('should sync project-local quality gate assets after creating a temp clone', () => {
    vi.mocked(fs.accessSync).mockImplementation(() => undefined);
    mockResolveConfigValue.mockImplementation((_projectDir, key) => (
      key === 'worktreeDir' ? '/tmp/takt-worktrees' : undefined
    ));
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'symbolic-ref') return Buffer.from('refs/remotes/origin/main\n');
      if (isCloneCommand(argsArr)) return Buffer.from('');
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config' && argsArr[1] === '--local') throw new Error('not set');
      if (argsArr[0] === 'config') return Buffer.from('');
      return Buffer.from('');
    });

    const result = new CloneManager().createTempCloneForBranch('/project', 'feature/temp-command-gate');

    expect(result.path).toMatch(/^\/tmp\/takt-worktrees\/tmp-\d{8}T\d{4}-[a-f0-9]{16}$/);
    expect(mockSyncProjectLocalTaktForRetry).toHaveBeenCalledWith('/project', result.path);
  });

  it('should generate distinct temp clone paths in the same minute', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.123Z'));
    mockResolveConfigValue.mockImplementation((_projectDir, key) => (
      key === 'worktreeDir' ? '/tmp/takt-worktrees' : undefined
    ));
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'symbolic-ref') return Buffer.from('refs/remotes/origin/main\n');
      if (isCloneCommand(argsArr)) return Buffer.from('');
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config' && argsArr[1] === '--local') throw new Error('not set');
      if (argsArr[0] === 'config') return Buffer.from('');
      return Buffer.from('');
    });

    try {
      const first = new CloneManager().createTempCloneForBranch('/project', 'feature/first');
      const second = new CloneManager().createTempCloneForBranch('/project', 'feature/second');

      expect(first.path).toMatch(/^\/tmp\/takt-worktrees\/tmp-20260101T0000-[a-f0-9]{16}$/);
      expect(second.path).toMatch(/^\/tmp\/takt-worktrees\/tmp-20260101T0000-[a-f0-9]{16}$/);
      expect(first.path).not.toBe(second.path);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should generate distinct paths for synchronous clones with the same slug in the same minute', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.123Z'));
    mockResolveConfigValue.mockImplementation((_projectDir, key) => (
      key === 'worktreeDir' ? '/tmp/takt-worktrees' : undefined
    ));
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'show-ref') throw new Error('not found');
      if (argsArr[0] === 'symbolic-ref') return Buffer.from('refs/remotes/origin/main\n');
      if (isCloneCommand(argsArr)) return Buffer.from('');
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config' && argsArr[1] === '--local') throw new Error('not set');
      if (argsArr[0] === 'config') return Buffer.from('');
      if (argsArr[0] === 'checkout') return Buffer.from('');
      return Buffer.from('');
    });

    try {
      const first = new CloneManager().createSharedClone('/project', {
        worktree: true,
        taskSlug: 'fix-review-comments',
        branch: 'takt/827/add-trace-task-metadata',
      });
      const second = new CloneManager().createSharedClone('/project', {
        worktree: true,
        taskSlug: 'fix-review-comments',
        branch: 'takt/816/implement-review-flow',
      });

      expect(first.path).toMatch(/^\/tmp\/takt-worktrees\/20260101T0000-fix-review-comments-[a-f0-9]{16}$/);
      expect(second.path).toMatch(/^\/tmp\/takt-worktrees\/20260101T0000-fix-review-comments-[a-f0-9]{16}$/);
      expect(first.path).not.toBe(second.path);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should persist each abortable clone under its own generated path when same-slug tasks start in the same minute', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.123Z'));
    mockResolveConfigValue.mockImplementation((_projectDir, key) => (
      key === 'worktreeDir' ? '/tmp/takt-worktrees' : undefined
    ));
    mockGitSpawn((args) => {
      if (args[0] === 'fetch') return 1;
      if (args[0] === 'show-ref' && String(args[3]).startsWith('refs/remotes/origin/')) return 1;
      if (args[0] === 'show-ref' && String(args[3]).startsWith('refs/heads/')) return 0;
      return 0;
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'remote') return Buffer.from('');
      if (argsArr[0] === 'config' && argsArr[1] === '--local') throw new Error('not set');
      if (argsArr[0] === 'config') return Buffer.from('');
      return Buffer.from('');
    });

    try {
      const clonePromises = Promise.all([
        new CloneManager().createSharedCloneAbortable('/project', {
          worktree: true,
          taskSlug: 'fix-review-comments',
          branch: 'takt/827/add-trace-task-metadata',
        }),
        new CloneManager().createSharedCloneAbortable('/project', {
          worktree: true,
          taskSlug: 'fix-review-comments',
          branch: 'takt/816/implement-review-flow',
        }),
      ]);
      await vi.runAllTimersAsync();
      const [first, second] = await clonePromises;

      expect(first.path).toMatch(/^\/tmp\/takt-worktrees\/20260101T0000-fix-review-comments-[a-f0-9]{16}$/);
      expect(second.path).toMatch(/^\/tmp\/takt-worktrees\/20260101T0000-fix-review-comments-[a-f0-9]{16}$/);
      expect(first.path).not.toBe(second.path);

      const metadataByBranch = new Map<string, { filePath: string; clonePath: string }>(
        vi.mocked(fs.writeFileSync).mock.calls
          .filter(([filePath]) => String(filePath).includes('/.takt/clone-meta/'))
          .map(([temporaryPath, content]) => {
            const metadata = JSON.parse(String(content)) as { branch: string; clonePath: string };
            const renameCall = vi.mocked(fs.renameSync).mock.calls.find(
              ([source]) => String(source) === String(temporaryPath),
            );
            expect(renameCall).toBeDefined();
            return [metadata.branch, {
              filePath: String(renameCall?.[1]),
              clonePath: metadata.clonePath,
            }];
          }),
      );

      expect(vi.mocked(fs.renameSync)).toHaveBeenCalledTimes(2);

      expect(metadataByBranch.get(first.branch)).toEqual({
        filePath: '/project/.takt/clone-meta/takt--827--add-trace-task-metadata.json',
        clonePath: first.path,
      });
      expect(metadataByBranch.get(second.branch)).toEqual({
        filePath: '/project/.takt/clone-meta/takt--816--implement-review-flow.json',
        clonePath: second.path,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
