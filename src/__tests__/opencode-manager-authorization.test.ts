import { beforeEach, expect, it, vi } from 'vitest';
import { areOpenCodeManagerAuthorizationRecordsLocal, isOpenCodeManagerWriteProtected,
  openCodeManagerAuthorizationRecords, resolveOpenCodeManagerWriteProtectedPaths } from '../infra/opencode/manager-authorization.js';
import type { WatchTask } from '../infra/task/taskStateReader.js';
const doubles = vi.hoisted(() => ({ git: vi.fn(), env: vi.fn(), stat: vi.fn(), tasks: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: doubles.git }));
vi.mock('node:fs', () => ({ realpathSync: (path: string) => path }));
vi.mock('../infra/opencode/authorization-paths.js', () => ({
  isDarwinAuthorizationPathProtected: async (path: string, roots: readonly string[]) =>
    roots.some(root => path === root || path.startsWith(root + '/')),
}));
vi.mock('../infra/task/git-environment.js', () => ({ buildSafeGitEnvironment: doubles.env }));
vi.mock('../infra/task/clone-meta.js', () => ({ getCloneMetaPath: () => '/repo/.takt/clone-meta/takt--owned.json' }));
vi.mock('../infra/task/taskStateReader.js', () => ({ TASKS_FILE_NAME: 'tasks.yaml', readWatchTasks: doubles.tasks }));
vi.mock('../shared/utils/private-path-identity.js', async original => ({
  ...await original<typeof import('../shared/utils/private-path-identity.js')>(), lstatOrUndefined: doubles.stat,
}));
const task: WatchTask = { name: 'inspect', status: 'completed', goal_id: '550e8400-e29b-41d4-a716-446655440000',
  branch: 'takt/owned', worktree_path: '/clone', created_at: '', started_at: null, completed_at: null };
let tracked: 'none' | 'index' | 'HEAD';
let nested: boolean;
beforeEach(() => {
  vi.resetAllMocks(); tracked = 'none'; nested = false;
  doubles.env.mockResolvedValue({}); doubles.tasks.mockResolvedValue([task]);
  const identities = new Map<string, number>();
  doubles.stat.mockImplementation((path: string) => {
    const key = path.toLowerCase();
    if (!identities.has(key)) identities.set(key, identities.size + 1);
    const directory = !path.endsWith('.yaml') && !path.endsWith('.json');
    return { dev: 1, ino: identities.get(key), isDirectory: () => directory, isFile: () => !directory };
  });
  doubles.git.mockImplementation((_command: string, args: string[], _options: unknown,
    callback: (error: Error | null, stdout: string) => void) => {
    const cwd = args[args.indexOf('-C') + 1]!;
    const child = nested && cwd.startsWith('/repo/.takt');
    let output = '';
    if (args.includes('--show-toplevel')) output = child ? '/repo/.takt\n' : '/repo\n';
    else if (args.includes('--absolute-git-dir')) output = child ? '/git/modules/takt\n' : '/git/worktrees/repo\n';
    else if (args.includes('--git-common-dir')) output = child ? '/git/modules/takt\n' : '/git/common\n';
    else if (args.includes('ls-files') && tracked === 'index') output = child ? 'tasks.yaml\0' : '.takt/tasks.yaml\0';
    else if (args.includes('ls-tree')) {
      if (!args.includes('-r')) output = '.takt\0';
      else if (tracked === 'HEAD') output = child ? 'tasks.yaml\0' : '.takt/tasks.yaml\0';
    }
    callback(null, output);
  });
});
it('shares the exact record paths used to authorize a task', () => {
  expect(openCodeManagerAuthorizationRecords('/repo', task)).toEqual(['/repo/.takt/tasks.yaml',
    '/repo/.takt/goals/' + task.goal_id + '/goal.json', '/repo/.takt/clone-meta/takt--owned.json']);
});
it.each([undefined, '../escape', 'HEAD'])('does not create authorization inputs for invalid branch %s', branch => {
  expect(openCodeManagerAuthorizationRecords('/repo', { ...task, branch })).toEqual([]);
});
it('requires regular local records and safe Git commands in the assigned repository', async () => {
  expect(await areOpenCodeManagerAuthorizationRecordsLocal('/repo', openCodeManagerAuthorizationRecords('/repo', task))).toBe(true);
  expect(doubles.env).toHaveBeenCalledWith('/repo', { allowGitHooks: false, allowGitFilters: false });
  for (const [, args, options] of doubles.git.mock.calls) {
    expect(args).toEqual(expect.arrayContaining(['--no-lazy-fetch', '-c', 'core.fsmonitor=false']));
    expect(options.env).toMatchObject({ GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' });
  }
});
it.each(['index', 'HEAD'] as const)('rejects records tracked in %s by the parent or submodule', async origin => {
  tracked = origin;
  expect(await areOpenCodeManagerAuthorizationRecordsLocal('/repo', openCodeManagerAuthorizationRecords('/repo', task))).toBe(false);
  nested = true;
  expect(await areOpenCodeManagerAuthorizationRecordsLocal('/repo', openCodeManagerAuthorizationRecords('/repo', task))).toBe(false);
});
it('rejects missing files and an absent assigned Git repository', async () => {
  const stat = doubles.stat.getMockImplementation()!;
  doubles.stat.mockImplementation((path: string) => path.endsWith('goal.json') ? undefined : stat(path));
  expect(await areOpenCodeManagerAuthorizationRecordsLocal('/repo', openCodeManagerAuthorizationRecords('/repo', task))).toBe(false);
  doubles.stat.mockImplementation((path: string) => path === '/repo/.git' ? undefined : stat(path));
  expect(await areOpenCodeManagerAuthorizationRecordsLocal('/repo', openCodeManagerAuthorizationRecords('/repo', task))).toBe(false);
});
it('does not accept parent repository discovery or an owner outside the assignment', async () => {
  doubles.git.mockImplementationOnce((_cmd: string, _args: string[], _options: unknown, done: (error: Error | null, out: string) => void) => done(null, '/parent\n'));
  expect(await areOpenCodeManagerAuthorizationRecordsLocal('/repo', openCodeManagerAuthorizationRecords('/repo', task))).toBe(false);
  doubles.git.mockImplementationOnce((_cmd: string, _args: string[], _options: unknown, done: (error: Error | null, out: string) => void) => done(null, '/repo\n'))
    .mockImplementationOnce((_cmd: string, _args: string[], _options: unknown, done: (error: Error | null, out: string) => void) => done(null, '/outside\n'));
  await expect(areOpenCodeManagerAuthorizationRecordsLocal('/repo', openCodeManagerAuthorizationRecords('/repo', task))).rejects.toThrow();
});
it('protects present and future authorization records and physical Git control paths without granting read access', async () => {
  nested = true;
  const roots = await resolveOpenCodeManagerWriteProtectedPaths(['/repo']);
  for (const path of ['/repo/.takt/tasks.yaml', '/repo/.takt/goals/new/goal.json',
    '/repo/.takt/clone-meta/new.json', '/repo/.git', '/git/worktrees/repo/index', '/git/common/config',
    '/repo/.takt/.git', '/git/modules/takt/index']) expect(await isOpenCodeManagerWriteProtected(path, roots)).toBe(true);
  expect(await isOpenCodeManagerWriteProtected('/repo/main.ts', roots)).toBe(false);
  expect(await isOpenCodeManagerWriteProtected('/repo/.takt/tasks.yaml-other', roots)).toBe(false);
});
it('propagates Git failures rather than approving a stale record', async () => {
  const error = new Error('Git unavailable');
  doubles.git.mockImplementationOnce((_cmd: string, _args: string[], _options: unknown, done: (error: Error | null, out: string) => void) => done(error, ''));
  await expect(areOpenCodeManagerAuthorizationRecordsLocal('/repo', openCodeManagerAuthorizationRecords('/repo', task))).rejects.toBe(error);
});
