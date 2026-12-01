import { beforeEach, expect, it, vi } from 'vitest';
import { resolveManagerRepositories } from '../features/director/managerRepositories.js';

const git = vi.hoisted(() => vi.fn());
vi.mock('../infra/task/gitRepositoryDirectory.js', () => ({ resolveGitRepositoryDirectory: git }));
const signal = () => new AbortController().signal;
beforeEach(() => {
  vi.resetAllMocks();
  git.mockImplementation(async (path: string) => path);
});

it('resolves every explicit repository in input order', async () => {
  git.mockImplementation(async (path: string) => path.replace('/alias/', '/canonical/'));
  expect(await resolveManagerRepositories(['/alias/b', '/alias/a'], signal())).toEqual(['/canonical/b', '/canonical/a']);
  expect(git.mock.calls).toEqual([['/alias/b'], ['/alias/a']]);
});

it('rejects an empty repository request', async () => {
  await expect(resolveManagerRepositories([], signal())).rejects.toThrow();
  expect(git).not.toHaveBeenCalled();
});

it('accepts 128 explicit repositories in input order', async () => {
  const directories = Array.from({ length: 128 }, (_, index) => `/repo-${index}`);
  await expect(resolveManagerRepositories(directories, signal())).resolves.toEqual(directories);
});

it('rejects 129 valid repositories after validation', async () => {
  const directories = Array.from({ length: 129 }, (_, index) => `/repo-${index}`);
  await expect(resolveManagerRepositories(directories, signal())).rejects.toThrow(/128/);
  expect(git.mock.calls).toEqual(directories.map(directory => [directory]));
});

it.each([128, 129, 130])('diagnoses a trailing relative path in a %i-path request', async count => {
  const directories = Array.from({ length: count - 1 }, (_, index) => `/repo-${index}`);
  await expect(resolveManagerRepositories([...directories, 'relative-repo'], signal())).rejects.toMatchObject({
    errors: [{ repositoryDirectory: 'relative-repo', reason: expect.stringMatching(/absolute/i) }],
  });
  expect(git.mock.calls).toEqual(directories.map(directory => [directory]));
});

it.each([128, 129, 130])('reports every invalid path in a %i-path request', async count => {
  const directories = Array.from({ length: count - 4 }, (_, index) => `/repo-${index}`);
  git.mockImplementation(async (path: string) => {
    if (path === '/missing') throw new Error('ENOENT');
    if (path === '/not-git') throw new Error('not a Git repository');
    return path;
  });
  await expect(resolveManagerRepositories([...directories, 'relative-repo', '/missing', '/not-git', directories[0]!], signal()))
    .rejects.toMatchObject({ errors: [
      { repositoryDirectory: 'relative-repo', reason: expect.stringMatching(/absolute/i) },
      { repositoryDirectory: '/missing', reason: expect.stringMatching(/ENOENT/) },
      { repositoryDirectory: '/not-git', reason: expect.stringMatching(/Git/i) },
      { repositoryDirectory: directories[0], reason: expect.stringMatching(/duplicate/i) },
    ] });
});

it('reports every invalid input path before returning any repositories', async () => {
  git.mockImplementation(async (path: string) => {
    if (path === '/missing') throw new Error('ENOENT');
    if (path === '/not-git') throw new Error('not a Git repository');
    return path;
  });
  const result = resolveManagerRepositories(['/valid', 'relative', '/missing', '/not-git'], signal());
  await expect(result).rejects.toMatchObject({ message: expect.stringContaining('relative') });
  await expect(result).rejects.toMatchObject({ message: expect.stringContaining('/missing') });
  await expect(result).rejects.toMatchObject({ message: expect.stringContaining('/not-git') });
  expect(git.mock.calls).toEqual([['/valid'], ['/missing'], ['/not-git']]);
});

it.each(['/repo', '/repo/src', '/alias'])('rejects a duplicate Git root supplied as %s', async path => {
  git.mockResolvedValue('/repo');
  await expect(resolveManagerRepositories(['/repo', path], signal())).rejects.toMatchObject({ message: expect.stringContaining(path) });
  await expect(resolveManagerRepositories(['/repo', path], signal())).rejects.toThrow(/duplicat/i);
});

it('propagates cancellation without turning it into a repository validation error', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled');
  git.mockImplementation(async () => { controller.abort(reason); return '/repo'; });
  await expect(resolveManagerRepositories(['/repo', '/other'], controller.signal)).rejects.toBe(reason);
  expect(git).toHaveBeenCalledExactlyOnceWith('/repo');
});
