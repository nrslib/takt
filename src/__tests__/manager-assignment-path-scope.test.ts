import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagerAssignment } from '../features/manager/startupResolution.js';

const { realpathMock, resolveGitRepositoryDirectoryMock } = vi.hoisted(() => ({
  realpathMock: vi.fn<(targetPath: string) => Promise<string>>(),
  resolveGitRepositoryDirectoryMock: vi.fn<(cwd: string) => Promise<string>>(),
}));

vi.mock('node:fs/promises', () => ({
  realpath: realpathMock,
}));

vi.mock('../infra/task/repositoryDirectory.js', () => ({
  resolveGitRepositoryDirectory: resolveGitRepositoryDirectoryMock,
}));

import { resolveAssignedProjectRoot } from '../features/manager/assignment.js';

function createEnoentError(targetPath: string): NodeJS.ErrnoException {
  const error = new Error(`ENOENT: no such file or directory, realpath '${targetPath}'`) as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  return error;
}

describe('resolveAssignedProjectRoot canonical path matching', () => {
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');

  beforeEach(() => {
    realpathMock.mockReset();
    resolveGitRepositoryDirectoryMock.mockReset();
  });

  afterEach(() => {
    if (originalPlatformDescriptor !== undefined) {
      Object.defineProperty(process, 'platform', originalPlatformDescriptor);
    }
  });

  function setProcessPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', {
      value: platform,
      configurable: true,
    });
  }

  it('matches assigned repository when only drive letter case differs on Windows without redundant realpath', async () => {
    setProcessPlatform('win32');
    resolveGitRepositoryDirectoryMock.mockResolvedValue('C:\\cs\\Repo');
    realpathMock.mockRejectedValue(createEnoentError('unexpected'));

    const assignment: ManagerAssignment = {
      kind: 'workspace',
      workspaceId: 'ws-1',
      name: 'ws',
      repositoryDirectories: ['c:\\cs\\Repo'],
    };

    const resolved = await resolveAssignedProjectRoot('C:\\cs\\Repo\\sub', assignment);

    expect(resolved).toBe('C:\\cs\\Repo');
    expect(realpathMock).not.toHaveBeenCalled();
  });

  it('falls back to realpath and matches extended-length prefix via isSameCanonicalPath on Windows', async () => {
    setProcessPlatform('win32');
    resolveGitRepositoryDirectoryMock.mockResolvedValue('C:\\cs\\Repo');
    realpathMock.mockImplementation(async (directory) => {
      if (directory === 'C:\\cs\\missing') throw createEnoentError(directory);
      if (directory === 'C:\\cs\\link-repo') return '\\\\?\\C:\\cs\\Repo';
      throw createEnoentError(directory);
    });

    const assignment: ManagerAssignment = {
      kind: 'workspace',
      workspaceId: 'ws-1',
      name: 'ws',
      repositoryDirectories: ['C:\\cs\\missing', 'C:\\cs\\link-repo'],
    };

    const resolved = await resolveAssignedProjectRoot('C:\\cs\\Repo', assignment);

    expect(resolved).toBe('C:\\cs\\Repo');
    expect(realpathMock).toHaveBeenCalledTimes(2);
  });

  it('rejects NTFS case-sensitive distinct directory even when assigned directory differs only in case', async () => {
    setProcessPlatform('win32');
    resolveGitRepositoryDirectoryMock.mockResolvedValue('C:\\cs\\repo');
    realpathMock.mockResolvedValue('C:\\cs\\Repo');

    const assignment: ManagerAssignment = {
      kind: 'repository',
      repositoryDirectory: 'C:\\cs\\Repo',
      repositoryDirectories: ['C:\\cs\\Repo'],
    };

    await expect(resolveAssignedProjectRoot('C:\\cs\\repo', assignment))
      .rejects.toThrow(/Git repository is not assigned to this manager/);
  });
});
