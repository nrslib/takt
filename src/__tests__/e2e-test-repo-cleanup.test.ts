import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestRepo } from '../../e2e/helpers/test-repo.js';

const { execute, remove } = vi.hoisted(() => ({ execute: vi.fn<(file: string, args: string[], options?: unknown) => string>(), remove: vi.fn() }));
vi.mock('node:child_process', () => ({ execFileSync: execute }));
vi.mock('node:fs', () => ({
  mkdtempSync: vi.fn(() => '/test/isolated-repository'),
  writeFileSync: vi.fn(),
  rmSync: remove,
}));

describe('E2E repository cleanup', () => {
  const ownedBranch = 'e2e-pipeline-owned';

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('TAKT_E2E_PROVIDER', 'codex');
    execute.mockImplementation((file: string, args: string[]) => {
      if (file === 'gh' && args[0] === 'api') return 'test-owner\n';
      if (file === 'git' && args[0] === 'branch') return 'main\n';
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') {
        // A repository-wide query would also return an unrelated test's PR.
        return args.includes('--head') ? '101\n' : '101\n999\n';
      }
      return '';
    });
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  it('does not close any PR when no test-owned branch was supplied or created', () => {
    const repository = createTestRepo({ skipBranch: true });
    execute.mockClear();
    repository.cleanup();

    const remoteMutations = execute.mock.calls.filter(([file, args]) =>
      (file === 'gh' && args[0] === 'pr' && args[1] === 'close')
      || (file === 'git' && args[0] === 'push'));
    expect(remoteMutations).toEqual([]);
    expect(remove).toHaveBeenCalledWith(repository.path, expect.objectContaining({ recursive: true }));
  });

  it('cleans only the branch reserved for the pipeline and its PR', () => {
    const repository = createTestRepo({ skipBranch: true, branch: ownedBranch });
    expect(execute.mock.calls.some(([file, args]) => file === 'git' && args[0] === 'checkout')).toBe(false);
    execute.mockClear();
    repository.cleanup();

    expect(execute).toHaveBeenCalledWith('gh', [
      'pr', 'list', '--head', ownedBranch, '--repo', repository.repoName, '--json', 'number', '--jq', '.[].number',
    ], expect.any(Object));
    expect(execute).toHaveBeenCalledWith('gh', [
      'pr', 'close', '101', '--repo', repository.repoName, '--delete-branch',
    ], expect.any(Object));
    expect(execute.mock.calls.some(([file, args]) => file === 'gh' && args.includes('999'))).toBe(false);
    expect(execute).toHaveBeenCalledWith('git', ['push', 'origin', '--delete', ownedBranch], expect.any(Object));
  });

  it('still removes the local repository if remote cleanup fails', () => {
    const repository = createTestRepo({ skipBranch: true, branch: ownedBranch });
    execute.mockImplementation(() => { throw new Error('remote unavailable'); });

    expect(() => repository.cleanup()).not.toThrow();
    expect(remove).toHaveBeenCalledWith(repository.path, expect.objectContaining({ recursive: true }));
  });
});
