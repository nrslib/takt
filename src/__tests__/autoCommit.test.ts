/**
 * Tests for autoCommitAndPush
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoCommitAndPush } from '../infra/task/autoCommit.js';

// Mock child_process.execFileSync
vi.mock('node:child_process', () => ({
  execFile: vi.fn((
    _file: string,
    _args: readonly string[],
    _options: object,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    callback(null, '', '');
  }),
  execFileSync: vi.fn(),
}));

const mockResolveConfigValue = vi.fn<(_projectDir: string, _key: string) => boolean | undefined>(() => undefined);
vi.mock('../infra/config/index.js', () => ({
  resolveConfigValue: (projectDir: string, key: string) => mockResolveConfigValue(projectDir, key),
}));

const { mockLogInfo, mockLogError } = vi.hoisted(() => ({
  mockLogInfo: vi.fn(),
  mockLogError: vi.fn(),
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: () => ({
    info: (...args: unknown[]) => mockLogInfo(...args),
    error: (...args: unknown[]) => mockLogError(...args),
    debug: vi.fn(),
  }),
}));

import { execFile, execFileSync } from 'node:child_process';
const mockExecFile = vi.mocked(execFile);
const mockExecFileSync = vi.mocked(execFileSync);

const stageTaskChanges = [
  'add', '-A', '--',
  ':(top,exclude,glob)[.]takt/quality-gates/logs',
  ':(top,exclude,glob)[.]takt/quality-gates/logs/**',
];

function includesCommand(args: readonly string[], command: string): boolean {
  return args.includes(command);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockExecFile.mockImplementation(((_file: string, _args: readonly string[], _options: object, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    callback(null, '', '');
  }) as typeof execFile);
  mockResolveConfigValue.mockReturnValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('autoCommitAndPush', () => {
  it('should create a commit and push when there are changes', async () => {
    mockExecFile.mockImplementation(((_file: string, _args: readonly string[], _options: object, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      callback(null, 'filter.test.clean\nfilter.test.required\n', '');
    }) as typeof execFile);
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (includesCommand(argsArr, 'diff')) {
        return 'M src/index.ts\n';
      }
      if (includesCommand(argsArr, 'rev-parse')) {
        return argsArr.includes('--short') ? 'abc1234\n' : `${'a'.repeat(40)}\n`;
      }
      if (argsArr.includes('symbolic-ref')) return 'task/my-task\n';
      if (argsArr.includes('cat-file')) return `${'a'.repeat(40)} missing\n`;
      if (includesCommand(argsArr, 'config')) {
        return 'filter.test.clean\nfilter.test.required\n';
      }
      return '';
    });

    const result = await autoCommitAndPush('/tmp/clone', 'my-task', '/project');

    expect(result.success).toBe(true);
    expect(result.commitHash).toBe('abc1234');
    expect(result.publishedHead).toBe('a'.repeat(40));
    expect(result.message).toContain('abc1234');

    const addCall = mockExecFileSync.mock.calls.find(
      call => includesCommand(call[1] as string[], 'add')
    );
    expect(addCall).toBeDefined();
    expect(addCall![0]).toBe('git');
    expect(addCall![1]).toEqual(stageTaskChanges);
    expect(addCall![2]).toEqual(expect.objectContaining({
      cwd: '/tmp/clone',
      env: expect.objectContaining({
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_KEY_1: 'filter.test.clean',
        GIT_CONFIG_VALUE_1: '',
        GIT_CONFIG_KEY_2: 'filter.test.required',
        GIT_CONFIG_VALUE_2: 'false',
      }),
    }));

    // Verify commit was called with correct message and --no-verify
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git',
      ['commit', '--no-verify', '-m', 'takt: my-task'],
      expect.objectContaining({
        cwd: '/tmp/clone',
        env: expect.objectContaining({
          GIT_CONFIG_KEY_0: 'core.hooksPath',
        }),
      })
    );

    // Verify push was called with projectDir directly (no origin remote)
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git',
      ['push', '/project', 'HEAD'],
      expect.objectContaining({ cwd: '/tmp/clone' })
    );
  });

  it('should return success with no commit when there are no changes', async () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (includesCommand(argsArr, 'diff')) {
        return ''; // No changes
      }
      if (argsArr.includes('rev-parse')) return `${'a'.repeat(40)}\n`;
      if (argsArr.includes('symbolic-ref')) return 'task/my-task\n';
      if (argsArr.includes('cat-file')) return 'commit\n';
      if (includesCommand(argsArr, 'config')) {
        return '';
      }
      return '';
    });

    const result = await autoCommitAndPush('/tmp/clone', 'my-task', '/project');

    expect(result.success).toBe(true);
    expect(result.commitHash).toBeUndefined();
    expect(result.publishedHead).toBeUndefined();
    expect(result.localPushFailed).toBeUndefined();
    expect(result.message).toBe('No changes to commit');

    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git',
      stageTaskChanges,
      expect.objectContaining({
        cwd: '/tmp/clone',
        env: expect.objectContaining({
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'core.hooksPath',
        }),
      })
    );

    // Verify commit was NOT called
    expect(
      mockExecFileSync.mock.calls.some(call => includesCommand(call[1] as string[], 'commit'))
    ).toBe(false);

    // Verify push was NOT called
    expect(mockExecFileSync).not.toHaveBeenCalledWith(
      'git',
      ['push', '/project', 'HEAD'],
      expect.anything()
    );
  });

  it('should return failure when git command fails', async () => {
    mockExecFileSync.mockImplementation(() => {
      throw new Error('git error: not a git repository');
    });

    const result = await autoCommitAndPush('/tmp/clone', 'my-task', '/project');

    expect(result.success).toBe(false);
    expect(result.commitHash).toBeUndefined();
    expect(result.message).toContain('Auto-commit failed');
    expect(result.message).toContain('not a git repository');
  });

  it('should keep commitHash when push to projectDir fails after commit creation', async () => {
    // Given: commit creation succeeds, but the local push back to projectDir fails.
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (includesCommand(argsArr, 'diff')) {
        return 'M src/index.ts\n';
      }
      if (includesCommand(argsArr, 'rev-parse')) {
        return 'abc1234\n';
      }
      if (argsArr.includes('symbolic-ref')) return 'task/my-task\n';
      if (argsArr.includes('cat-file')) return 'abc1234 missing\n';
      if (includesCommand(argsArr, 'config')) {
        return '';
      }
      if (includesCommand(argsArr, 'push')) {
        throw new Error('refusing to update checked out branch');
      }
      return '';
    });

    // When: auto-commit runs in clone mode.
    const result = await autoCommitAndPush('/tmp/clone', 'my-task', '/project');

    // Then: the created commit should still be reported so postExecution can continue.
    expect(result.success).toBe(true);
    expect(result.commitHash).toBe('abc1234');
    expect(result.localPushFailed).toBe(true);
    expect(result.publishedHead).toBeUndefined();
    expect(result.message).toContain('abc1234');
    expect(result.message).not.toContain('Auto-commit failed');
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git',
      ['push', '/project', 'HEAD'],
      expect.objectContaining({ cwd: '/tmp/clone' })
    );
    expect(mockLogInfo).toHaveBeenCalledWith(
      expect.any(String),
      {
        projectDir: '/project',
        outcome: 'Push to main repo failed after commit creation.',
        error: 'refusing to update checked out branch',
      }
    );
  });

  it('should not include co-author in commit message', async () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (includesCommand(argsArr, 'diff')) {
        return 'M file.ts\n';
      }
      if (includesCommand(argsArr, 'rev-parse')) {
        return 'def5678\n';
      }
      if (argsArr.includes('symbolic-ref')) return 'task/my-task\n';
      if (argsArr.includes('cat-file')) return 'def5678 missing\n';
      if (includesCommand(argsArr, 'config')) {
        return '';
      }
      return '';
    });

    await autoCommitAndPush('/tmp/clone', 'test-task', '/project');

    // Find the commit call
    const commitCall = mockExecFileSync.mock.calls.find(
      call => includesCommand(call[1] as string[], 'commit')
    );

    expect(commitCall).toBeDefined();
    const args = commitCall![1] as string[];
    const commitMessage = args[args.indexOf('-m') + 1];
    expect(commitMessage).toBe('takt: test-task');
    expect(commitMessage).not.toContain('Co-Authored-By');
  });

  it('should use the correct commit message format', async () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (includesCommand(argsArr, 'diff')) {
        return 'A new-file.ts\n';
      }
      if (includesCommand(argsArr, 'rev-parse')) {
        return 'aaa1111\n';
      }
      if (argsArr.includes('symbolic-ref')) return 'task/my-task\n';
      if (argsArr.includes('cat-file')) return 'aaa1111 missing\n';
      if (includesCommand(argsArr, 'config')) {
        return '';
      }
      return '';
    });

    await autoCommitAndPush('/tmp/clone', '認証機能を追加する', '/project');

    const commitCall = mockExecFileSync.mock.calls.find(
      call => includesCommand(call[1] as string[], 'commit')
    );
    const args = commitCall![1] as string[];
    expect(args[args.indexOf('-m') + 1]).toBe('takt: 認証機能を追加する');
  });

  it('should allow hooks and filters only when explicitly configured while retaining literal path handling', async () => {
    vi.stubEnv('GIT_GLOB_PATHSPECS', '1');
    vi.stubEnv('GIT_NOGLOB_PATHSPECS', '1');
    vi.stubEnv('GIT_ICASE_PATHSPECS', '1');
    mockResolveConfigValue.mockImplementation((_projectDir: string, key: string) => {
      if (key === 'allowGitHooks' || key === 'allowGitFilters') {
        return true;
      }
      return undefined;
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (includesCommand(argsArr, 'diff')) {
        return 'M src/index.ts\n';
      }
      if (includesCommand(argsArr, 'rev-parse')) {
        return 'abc1234\n';
      }
      if (argsArr.includes('symbolic-ref')) return 'task/my-task\n';
      if (argsArr.includes('cat-file')) return 'abc1234 missing\n';
      return '';
    });

    await autoCommitAndPush('/tmp/clone', 'my-task', '/project');

    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git',
      stageTaskChanges,
      expect.objectContaining({
        cwd: '/tmp/clone',
        env: expect.objectContaining({ GIT_LITERAL_PATHSPECS: '0' }),
      })
    );
    const addEnvironment = mockExecFileSync.mock.calls.find(
      call => includesCommand(call[1] as string[], 'add')
    )?.[2]?.env;
    expect(addEnvironment).not.toHaveProperty('GIT_GLOB_PATHSPECS');
    expect(addEnvironment).not.toHaveProperty('GIT_NOGLOB_PATHSPECS');
    expect(addEnvironment).not.toHaveProperty('GIT_ICASE_PATHSPECS');
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git',
      ['commit', '-m', 'takt: my-task'],
      expect.objectContaining({
        cwd: '/tmp/clone',
        env: expect.objectContaining({ GIT_LITERAL_PATHSPECS: '1' }),
      })
    );
    expect(
      mockExecFileSync.mock.calls.some(call => includesCommand(call[1] as string[], 'config'))
    ).toBe(false);
  });

  it('should not pass raw git errors to logger data when auto-commit fails', async () => {
    mockExecFileSync.mockImplementation(() => {
      throw new Error('fatal: could not read Password for https://token@example.com/org/repo from /tmp/project');
    });

    const result = await autoCommitAndPush('/tmp/clone', 'my-task', '/project');

    expect(result.success).toBe(false);
    expect(mockLogError).toHaveBeenCalledWith('Auto-commit failed', {
      outcome: 'Auto-commit failed.',
    });
    expect(mockLogError).not.toHaveBeenCalledWith(
      'Auto-commit failed',
      expect.objectContaining({
        error: expect.anything(),
      })
    );
  });
});
