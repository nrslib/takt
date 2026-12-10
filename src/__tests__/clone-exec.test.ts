import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { withExecutionEnvironment } from '../shared/utils/execution-env.js';
import * as childProcess from 'node:child_process';
import * as managerAccounts from '../infra/config/global/managerGithubAccountsSync.js';
import { withManagerGithubAccount } from '../features/manager/githubAccount.js';
import {
  fetchCommitIntoIsolatedClone,
  fetchCommitIntoIsolatedCloneAbortable,
  isShallowReferenceError,
  runGitCommandAbortable,
} from '../infra/task/clone-exec.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn() };
});

class FakeChildProcess extends EventEmitter {
  readonly pid = 4321;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => true);
}

function splitAtFirstByteOfUtf8Character(text: string, character: string): [Buffer, Buffer] {
  const bytes = Buffer.from(text, 'utf8');
  const index = bytes.indexOf(Buffer.from(character, 'utf8'));
  if (index < 0) {
    throw new Error(`test fixture does not contain ${character}`);
  }
  return [bytes.subarray(0, index + 1), bytes.subarray(index + 1)];
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each(['sync', 'async'].flatMap((mode) => [false, true].map((remove) => ({ mode, remove }))))(
  'keeps one credential snapshot per Git operation ($mode, remove during construction=$remove)', async ({ mode, remove }) => {
    vi.stubEnv('GH_TOKEN', 'fixture-base-value');
    vi.stubEnv('GITHUB_TOKEN', 'fixture-other-base-value');
    const id = `manager-${'a'.repeat(64)}`;
    let assigned = true;
    let removeAfterRead = false;
    vi.spyOn(managerAccounts, 'readManagerGithubAccountsSync').mockImplementation(() => {
      const accounts = assigned ? { [id]: 'account-a' } : {};
      if (removeAfterRead) { assigned = false; removeAfterRead = false; }
      return accounts;
    });
    const environments: NodeJS.ProcessEnv[] = [];
    vi.spyOn(childProcess, 'execFileSync').mockImplementation((command, _args, options) => {
      if (command === 'gh') return 'fixture-account-a-value';
      environments.push((options as { env: NodeJS.ProcessEnv }).env);
      return Buffer.from('');
    });
    vi.mocked(spawn).mockImplementation((_command, _args, options) => {
      const child = new FakeChildProcess();
      environments.push(options!.env!);
      queueMicrotask(() => child.emit('close', 0));
      return child as unknown as ReturnType<typeof spawn>;
    });
    const fetch = async () => {
      if (mode === 'sync') fetchCommitIntoIsolatedClone('/project', '/clone', 'abc123');
      else await fetchCommitIntoIsolatedCloneAbortable('/project', '/clone', 'abc123');
    };
    await withManagerGithubAccount('/config', id, async () => {
      removeAfterRead = remove;
      await fetch();
      await fetch();
    });
    expect(environments).toHaveLength(2);
    for (const [index, env] of environments.entries()) {
      const selected = index === 0 || !remove;
      expect(env.GH_TOKEN).toBe(selected ? 'fixture-account-a-value' : 'fixture-base-value');
      expect(env.GITHUB_TOKEN).toBe(selected ? 'fixture-account-a-value' : 'fixture-other-base-value');
      expect(env.LC_ALL).toBe('C');
      const entries = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, offset) =>
        [env[`GIT_CONFIG_KEY_${offset}`], env[`GIT_CONFIG_VALUE_${offset}`]]);
      expect(entries[0]).toEqual(['core.logAllRefUpdates', 'false']);
      if (selected) {
        expect(entries).toHaveLength(10);
        expect(entries.slice(1, 3)).toEqual([
          ['credential.https://github.com.helper', ''],
          ['credential.https://github.com.helper', '!gh auth git-credential'],
        ]);
        expect(entries.slice(3).map(([key]) => key)).toEqual(Array(7).fill('url.https://github.com/.insteadOf'));
        expect(entries.slice(3).map(([, value]) => value)).toEqual([
          'git@github.com:', 'ssh://git@github.com/', 'ssh://git@github.com:22/', 'ssh://git@github.com:443/',
          'ssh://git@ssh.github.com:443/', 'git+ssh://git@github.com/', 'ssh+git://git@github.com/',
        ]);
      } else expect(entries).toEqual([['core.logAllRefUpdates', 'false']]);
    }
  },
);

it.each([false, true])('passes scoped credentials to Git without losing isolated settings (isolated: %s)', async (isolated) => {
  const child = new FakeChildProcess();
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  await withExecutionEnvironment({ GH_TOKEN: 'fixture-selected-value', GITHUB_TOKEN: 'fixture-selected-value' }, async () => {
    const pending = isolated ? fetchCommitIntoIsolatedCloneAbortable('/project', '/clone', 'abc123')
      : runGitCommandAbortable('/project', ['fetch', 'origin']);
    child.emit('close', 0);
    await pending;
    const env = vi.mocked(spawn).mock.lastCall?.[2]?.env;
    expect(env).toMatchObject({ GH_TOKEN: 'fixture-selected-value', GITHUB_TOKEN: 'fixture-selected-value' });
    if (isolated) expect(env).toMatchObject({ LC_ALL: 'C', GIT_CONFIG_COUNT: '10',
      GIT_CONFIG_KEY_0: 'core.logAllRefUpdates', GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_1: '',
      GIT_CONFIG_KEY_2: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_2: '!gh auth git-credential',
      GIT_CONFIG_KEY_3: 'url.https://github.com/.insteadOf', GIT_CONFIG_VALUE_3: 'git@github.com:',
      GIT_CONFIG_KEY_4: 'url.https://github.com/.insteadOf', GIT_CONFIG_VALUE_4: 'ssh://git@github.com/',
      GIT_CONFIG_KEY_5: 'url.https://github.com/.insteadOf', GIT_CONFIG_VALUE_5: 'ssh://git@github.com:22/',
      GIT_CONFIG_KEY_6: 'url.https://github.com/.insteadOf', GIT_CONFIG_VALUE_6: 'ssh://git@github.com:443/',
      GIT_CONFIG_KEY_7: 'url.https://github.com/.insteadOf', GIT_CONFIG_VALUE_7: 'ssh://git@ssh.github.com:443/',
      GIT_CONFIG_KEY_8: 'url.https://github.com/.insteadOf', GIT_CONFIG_VALUE_8: 'git+ssh://git@github.com/',
      GIT_CONFIG_KEY_9: 'url.https://github.com/.insteadOf', GIT_CONFIG_VALUE_9: 'ssh+git://git@github.com/' });
  });
});

it('runs isolated Git commands with the C locale so that stderr stays in English', async () => {
  vi.stubEnv('LC_ALL', 'de_DE.UTF-8');
  const child = new FakeChildProcess();
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const pending = fetchCommitIntoIsolatedCloneAbortable('/project', '/clone', 'abc123');
  child.emit('close', 0);
  await pending;
  expect(spawn).toHaveBeenCalledWith(
    'git',
    expect.any(Array),
    expect.objectContaining({ env: expect.objectContaining({ LC_ALL: 'C' }) }),
  );
});

it('imports the selected commit without writing a source-branch base ref', () => {
  const execute = vi.spyOn(childProcess, 'execFileSync');
  execute.mockReturnValue(Buffer.from(''));
  fetchCommitIntoIsolatedClone('/project', '/clone', 'abc123');
  expect(execute).toHaveBeenCalledWith('git', ['fetch', '--no-write-fetch-head', '/project', 'abc123'], expect.objectContaining({ cwd: '/clone' }));
});

it('propagates a failed synchronous commit import', () => {
  vi.spyOn(childProcess, 'execFileSync').mockImplementation(() => { throw new Error('fetch failed'); });
  expect(() => fetchCommitIntoIsolatedClone('/project', '/clone', 'abc123')).toThrow();
});

it('imports the selected commit asynchronously without changing a base ref', async () => {
  const child = new FakeChildProcess();
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const pending = fetchCommitIntoIsolatedCloneAbortable('/project', '/clone', 'abc123');
  child.emit('close', 0);
  await pending;
  expect(spawn).toHaveBeenCalledWith('git', ['fetch', '--no-write-fetch-head', '/project', 'abc123'], expect.objectContaining({ cwd: '/clone' }));
});

it('propagates a failed asynchronous commit import', async () => {
  const child = new FakeChildProcess();
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const pending = fetchCommitIntoIsolatedCloneAbortable('/project', '/clone', 'abc123');
  child.emit('close', 1);
  await expect(pending).rejects.toThrow();
});

it('preserves cancellation during a commit import', async () => {
  const child = new FakeChildProcess();
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  vi.spyOn(process, 'kill').mockReturnValue(true);
  const controller = new AbortController();
  const pending = fetchCommitIntoIsolatedCloneAbortable('/project', '/clone', 'abc123', controller.signal);
  const rejection = expect(pending).rejects.toThrow('Task execution aborted');
  controller.abort();
  child.emit('close', null, 'SIGTERM');
  await rejection;
});

it('terminates a Git process group when its command timeout expires', async () => {
  vi.useFakeTimers();
  const child = new FakeChildProcess();
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const killProcessGroup = vi.spyOn(process, 'kill').mockReturnValue(true);
  const timeoutMs = 25;
  const pending = runGitCommandAbortable('/project', ['ls-remote'], undefined, {}, timeoutMs);
  const rejection = expect(pending).rejects.toThrow(`git ls-remote timed out after ${timeoutMs} ms`);

  await vi.advanceTimersByTimeAsync(timeoutMs);
  await rejection;
  expect(killProcessGroup).toHaveBeenCalledWith(-child.pid, 'SIGTERM');

  await vi.advanceTimersByTimeAsync(500);
  expect(killProcessGroup).toHaveBeenCalledWith(-child.pid, 'SIGKILL');
  child.emit('close', null, 'SIGKILL');
});

it('preserves the exit status of a failed Git command', async () => {
  const child = new FakeChildProcess();
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const pending = runGitCommandAbortable('/project', ['merge-base', '--is-ancestor', 'a', 'b']);
  child.emit('close', 1);
  await expect(pending).rejects.toMatchObject({ status: 1 });
});

it('preserves multibyte stdout and stderr characters split across chunk boundaries', async () => {
  const child = new FakeChildProcess();
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const pending = runGitCommandAbortable('/project', ['status']);
  const stdout = 'stdout: ファイルを書く\n';
  const stderr = 'stderr: 出力を書く\n';
  const [stdoutFirst, stdoutSecond] = splitAtFirstByteOfUtf8Character(stdout, '書');
  const [stderrFirst, stderrSecond] = splitAtFirstByteOfUtf8Character(stderr, '書');

  child.stdout.emit('data', stdoutFirst);
  child.stderr.emit('data', stderrFirst);
  child.stdout.emit('data', stdoutSecond);
  child.stderr.emit('data', stderrSecond);
  child.emit('close', 0);

  await expect(pending).resolves.toEqual({ stdout, stderr });
});

it('includes multibyte stderr characters split across chunk boundaries in the failure message', async () => {
  const child = new FakeChildProcess();
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const pending = runGitCommandAbortable('/project', ['status']);
  const stderr = 'fatal: 出力を書く\n';
  const [stderrFirst, stderrSecond] = splitAtFirstByteOfUtf8Character(stderr, '書');

  child.stderr.emit('data', stderrFirst);
  child.stderr.emit('data', stderrSecond);
  child.emit('close', 1);

  await expect(pending).rejects.toThrow(/^fatal: 出力を書く$/);
});

it.each([
  ['the unquoted wording', 'fatal: reference repository is shallow'],
  ['the quoted path wording', "fatal: reference repository '/work/project' is shallow"],
  ['a path with spaces and quotes', `fatal: reference repository '/work/my "project's" dir' is shallow\n`],
  ['a reference path that contains a newline', "fatal: reference repository '/work/my\nproject' is shallow\n"],
])('detects a shallow reference repository from %s', (_label, stderr) => {
  expect(isShallowReferenceError(stderr)).toBe(true);
});

it.each([
  ['an unrelated clone failure', "fatal: repository '/work/project' does not exist"],
  ['an empty message', ''],
  ['a shallow source repository', 'fatal: source repository is shallow, reject to clone.'],
  ['a path that merely mentions shallow', "fatal: reference repository '/work/project' is missing; is shallow"],
  ['a destination path that embeds the shallow wording', "fatal: destination path '/work/reference repository 'p' is shallow' already exists and is not an empty directory."],
  ['a destination path with a newline before the shallow wording', "fatal: destination path '/tmp/before\nreference repository 'p' is shallow\nafter' already exists and is not an empty directory."],
  ['the shallow wording without the fatal prefix', "reference repository '/work/project' is shallow"],
])('does not treat %s as a shallow reference error', (_label, stderr) => {
  expect(isShallowReferenceError(stderr)).toBe(false);
});
