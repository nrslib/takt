import { afterEach, expect, it, vi } from 'vitest';
import { execFile, execFileSync, type ChildProcess, type ExecFileException } from 'node:child_process';
import { githubAccountEnvironment, withGithubAccount } from '../infra/github/account.js';
import { GithubAccountUnavailableError } from '../infra/github/account-context.js';
import { buildChildProcessEnv } from '../shared/utils/child-process-env.js';
import { executionEnvironmentIdentity, withExecutionEnvironment } from '../shared/utils/execution-env.js';
import { getExecutionSecrets, redactExecutionValue } from '../shared/utils/execution-secrets.js';
import { sanitizeSensitiveText } from '../shared/utils/sensitiveText.js';
import { withManagerGithubAccount, withManagerGithubAccountAsync } from '../features/manager/githubAccount.js';
import { configureSafeGitEnvironment, createGitEnvironment } from '../infra/task/git-environment-settings.js';
import { buildCodexSessionConfig } from '../infra/codex/session-config.js';
import { withGithubAccountAsync } from '../infra/github/account-async.js';
import { withManagerGithubAccount as withDaemonManagerGithubAccount } from '../features/daemon/githubAccount.js';
import { readManagerGithubAccounts } from '../infra/config/global/managerGithubAccounts.js';
import { readManagerGithubAccountsSync } from '../infra/config/global/managerGithubAccountsSync.js';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn(), execFile: vi.fn() }));
vi.mock('../infra/config/global/managerGithubAccounts.js', () => ({ readManagerGithubAccounts: vi.fn() }));
vi.mock('../infra/config/global/managerGithubAccountsSync.js', () => ({ readManagerGithubAccountsSync: vi.fn() }));
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); });

it('retrieves the explicit keyring account without inherited tokens and keeps the parent unchanged', () => {
  vi.stubEnv('GH_TOKEN', 'ambient-value'); vi.stubEnv('GITHUB_TOKEN', 'other-value');
  vi.mocked(execFileSync).mockReturnValue('selected-value\n');
  expect(githubAccountEnvironment('account-a')).toMatchObject({ GH_TOKEN: 'selected-value', GITHUB_TOKEN: 'selected-value' });
  expect(execFileSync).toHaveBeenCalledWith('gh', ['auth', 'token', '--hostname', 'github.com', '--user', 'account-a'],
    expect.objectContaining({ env: expect.not.objectContaining({ GH_TOKEN: expect.anything() }) }));
  expect(vi.mocked(execFileSync).mock.calls[0]![2]?.env).not.toHaveProperty('GITHUB_TOKEN');
  expect(process.env.GH_TOKEN).toBe('ambient-value');
});

it.each(['nonzero', 'empty', 'spawn'] as const)('stops without fallback or secret error details after %s lookup failure', async (mode) => {
  const action = vi.fn(async () => 'unexpected');
  if (mode === 'empty') vi.mocked(execFileSync).mockReturnValue(' \n');
  else vi.mocked(execFileSync).mockImplementation(() => { throw Object.assign(new Error('raw-fixture-secret'), {
    status: mode === 'nonzero' ? 1 : null, code: mode === 'spawn' ? 'ENOENT' : undefined,
    stdout: 'raw-fixture-secret', stderr: 'raw-fixture-secret',
  }); });
  const error = await withGithubAccount('account-a', action).catch((value: unknown) => value);
  expect(error).toBeInstanceOf(GithubAccountUnavailableError);
  expect(String(error)).toContain('account-a'); expect(String(error)).toContain('gh auth login');
  expect(String(error)).not.toContain('raw-fixture-secret'); expect(error).not.toHaveProperty('cause');
  expect(action).not.toHaveBeenCalled(); expect(execFileSync).toHaveBeenCalledTimes(1);
});

it('keeps credentials out of provider events and errors while separating reusable process identities', async () => {
  vi.mocked(execFileSync).mockReturnValue('fixture-scope-secret');
  const outside = executionEnvironmentIdentity();
  await withGithubAccount('account-a', async () => {
    expect(buildChildProcessEnv().GH_TOKEN).toBe('fixture-scope-secret');
    expect(executionEnvironmentIdentity()).not.toBe(outside);
    expect(getExecutionSecrets()).toContain('fixture-scope-secret');
    expect(redactExecutionValue({ data: { output: 'fixture-scope-secret' } })).toEqual({ data: { output: '[REDACTED]' } });
    expect(sanitizeSensitiveText('prefix fixture-scope-secret suffix')).toBe('prefix [REDACTED] suffix');
    await expect(withGithubAccount('account-a', async () => { throw new Error('fixture-scope-secret'); }))
      .rejects.toThrow('[REDACTED]');
  });
  expect(getExecutionSecrets()).not.toContain('fixture-scope-secret'); expect(executionEnvironmentIdentity()).toBe(outside);
});

it('does not inherit an enclosing manager scope for an unassigned manager', async () => {
  vi.stubEnv('GH_TOKEN', 'ambient-value');
  await withExecutionEnvironment({ GH_TOKEN: 'other-manager-value' }, async () => {
    await withGithubAccount(undefined, async () => expect(buildChildProcessEnv().GH_TOKEN).toBe('ambient-value'));
    expect(buildChildProcessEnv().GH_TOKEN).toBe('other-manager-value');
  });
  expect(execFileSync).not.toHaveBeenCalled();
});

it('adds GitHub URL rewrites only for an explicitly assigned account', async () => {
  vi.stubEnv('GH_TOKEN', 'ambient-value');
  vi.mocked(execFileSync).mockReturnValue('selected-value');

  const unassigned = await withGithubAccount(undefined, async () => configureSafeGitEnvironment(createGitEnvironment(false), {
    allowGitHooks: true, filterNames: [], review: false,
  }));
  const assigned = await withGithubAccount('account-a', async () => configureSafeGitEnvironment(createGitEnvironment(false), {
    allowGitHooks: true, filterNames: [], review: false,
  }));

  expect(unassigned.GH_TOKEN).toBe('ambient-value');
  expect(unassigned.GIT_CONFIG_COUNT).toBeUndefined();
  expect(assigned.GH_TOKEN).toBe('selected-value');
  expect(assigned.GIT_CONFIG_COUNT).toBe('9');
  expect(assigned.GIT_CONFIG_KEY_2).toBe('url.https://github.com/.insteadOf');
  expect(assigned.GIT_CONFIG_VALUE_2).toBe('git@github.com:');
});

it('preserves the original failure for an unassigned manager', async () => {
  const error = new TypeError('existing operation failure', { cause: new Error('existing cause') });
  await expect(withGithubAccount(undefined, async () => { throw error; })).rejects.toBe(error);
  expect(execFileSync).not.toHaveBeenCalled();
});

it('passes assigned credentials to Codex shells without putting token values in provider configuration', () => {
  vi.stubEnv('OPENAI_API_KEY', 'provider-fixture-value');
  withExecutionEnvironment({ GH_TOKEN: 'github-fixture-value', GITHUB_TOKEN: 'github-fixture-value',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: '!gh auth git-credential' }, () => {
    const result = buildCodexSessionConfig({ cwd: '/repo', permissionMode: 'full' });
    expect(result.env.GH_TOKEN).toBe('github-fixture-value');
    expect(result.config.shell_environment_policy).toMatchObject({ inherit: 'all', ignore_default_excludes: true,
      exclude: expect.arrayContaining(['OPENAI_API_KEY']) });
    const policy = result.config.shell_environment_policy as { exclude: string[] };
    expect(policy.exclude).not.toContain('GH_TOKEN'); expect(policy.exclude).not.toContain('GIT_CONFIG_KEY_0');
    expect(JSON.stringify(result.config)).not.toContain('github-fixture-value');
    expect(JSON.stringify(result.configOverrides)).not.toContain('github-fixture-value');
  });
});

it('resolves the manager assignment for each operation and propagates unreadable configuration', async () => {
  const id = `manager-${'a'.repeat(64)}`;
  vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _options: unknown,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void) => {
    callback(null, `${args.at(-1)}-value`, ''); return {} as ChildProcess;
  }) as typeof execFile);
  const values: Array<string | undefined> = [];
  for (const account of ['account-a', 'account-b', undefined]) {
    vi.mocked(readManagerGithubAccounts).mockResolvedValue(account === undefined ? {} : { [id]: account });
    values.push(await withManagerGithubAccountAsync('/config', id, async () => buildChildProcessEnv().GH_TOKEN, new AbortController().signal));
  }
  expect(values).toEqual(['account-a-value', 'account-b-value', process.env.GH_TOKEN]);
  expect(execFile).toHaveBeenCalledTimes(2);
  const action = vi.fn(async () => {});
  vi.mocked(readManagerGithubAccounts).mockRejectedValue(new Error('unreadable'));
  await expect(withManagerGithubAccountAsync('/config', id, action, new AbortController().signal)).rejects.toThrow('unreadable');
  expect(action).not.toHaveBeenCalled();
});

it('reads manager assignment before running a GitHub scope', async () => {
  const id = `manager-${'c'.repeat(64)}`;
  vi.mocked(execFileSync).mockReturnValue('account-a-token\n');
  vi.mocked(readManagerGithubAccountsSync).mockReturnValue({ [id]: 'account-a' });

  const token = await withManagerGithubAccount('/config', id, async () => buildChildProcessEnv().GH_TOKEN);

  expect(readManagerGithubAccountsSync).toHaveBeenCalledWith('/config');
  expect(token).toBe('account-a-token');
});

it('rereads manager assignment changes within the same scope', async () => {
  vi.stubEnv('GH_TOKEN', 'ambient-token');
  const id = `manager-${'d'.repeat(64)}`;
  const accounts: Record<string, string> = { [id]: 'account-a' };
  vi.mocked(readManagerGithubAccountsSync).mockImplementation(() => ({ ...accounts }));
  vi.mocked(execFileSync).mockImplementation((_file, args) => `${args?.at(-1)}-token\n`);

  const tokens = await withManagerGithubAccount('/config', id, async () => {
    const initial = buildChildProcessEnv().GH_TOKEN;
    accounts[id] = 'account-b';
    const changed = buildChildProcessEnv().GH_TOKEN;
    delete accounts[id];
    const removed = buildChildProcessEnv().GH_TOKEN;
    return [initial, changed, removed];
  });

  expect(tokens).toEqual(['account-a-token', 'account-b-token', 'ambient-token']);
});

it('passes the manager turn signal to assigned token retrieval', async () => {
  const id = `manager-${'b'.repeat(64)}`;
  const controller = new AbortController();
  const abortReason = new Error('turn cancelled');
  vi.mocked(readManagerGithubAccounts).mockResolvedValue({ [id]: 'account-a' });
  vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], options: { signal?: AbortSignal },
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void) => {
    expect(options.signal).toBe(controller.signal);
    controller.abort(abortReason);
    callback(new Error('untrusted-private-value'), '', 'untrusted-private-value');
    return {} as ChildProcess;
  }) as typeof execFile);
  const action = vi.fn(async () => {});

  await expect(withManagerGithubAccountAsync('/config', id, action, controller.signal)).rejects.toBe(abortReason);
  expect(action).not.toHaveBeenCalled();
  expect(execFileSync).not.toHaveBeenCalled();
});

it('stops before spawning gh if the assigned account lookup has no remaining IPC budget', async () => {
  const id = `manager-${'e'.repeat(64)}`;
  vi.mocked(readManagerGithubAccounts).mockResolvedValue({ [id]: 'account-a' });
  const action = vi.fn(async () => {});
  const error = await withManagerGithubAccountAsync('/config', id, action, new AbortController().signal, Date.now() - 1)
    .catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(GithubAccountUnavailableError);
  expect(error).toMatchObject({ message: expect.stringContaining('account-a') });
  expect(execFile).not.toHaveBeenCalled();
  expect(action).not.toHaveBeenCalled();
});

it('keeps Codex MCP header credentials excluded while assigned GitHub credentials reach shells', () => {
  withExecutionEnvironment({ GH_TOKEN: 'assigned-github-value', GITHUB_TOKEN: 'assigned-github-value' }, () => {
    const result = buildCodexSessionConfig({ cwd: '/repo', permissionMode: 'full',
      childProcessEnv: { GH_TOKEN: 'existing-mcp-value', TAKT_MANAGER_MCP_GH_TOKEN: 'other-mcp-value' },
      preparedMcp: { dispose: async () => {}, config: {
        mcp_servers: { github: { url: 'https://example.test/mcp', bearer_token_env_var: 'GH_TOKEN',
          env_http_headers: { 'X-Token': 'GH_TOKEN', 'X-Other': 'TAKT_MANAGER_MCP_GH_TOKEN' } } },
        shell_environment_policy: { filters: { GH_TOKEN: 'exclude', TAKT_MANAGER_MCP_GH_TOKEN: 'exclude' } },
      } },
    });
    expect(result.env.GH_TOKEN).toBe('assigned-github-value');
    expect(result.env.TAKT_MANAGER_MCP_GH_TOKEN_1).toBe('existing-mcp-value');
    expect(result.env.TAKT_MANAGER_MCP_GH_TOKEN).toBe('other-mcp-value');
    expect(result.config.mcp_servers).toMatchObject({ github: { bearer_token_env_var: 'TAKT_MANAGER_MCP_GH_TOKEN_1',
      env_http_headers: { 'X-Token': 'TAKT_MANAGER_MCP_GH_TOKEN_1', 'X-Other': 'TAKT_MANAGER_MCP_GH_TOKEN' } } });
    const policy = result.config.shell_environment_policy as { exclude: string[] };
    expect(policy.exclude).not.toContain('GH_TOKEN');
    expect(policy.exclude).toContain('TAKT_MANAGER_MCP_GH_TOKEN');
    expect(policy.exclude).toContain('TAKT_MANAGER_MCP_GH_TOKEN_1');
    expect(JSON.stringify(result.config)).not.toContain('assigned-github-value');
    expect(JSON.stringify(result.config)).not.toContain('existing-mcp-value');
  });
});

it.each(['success', 'nonzero', 'empty', 'spawn'] as const)('retrieves daemon credentials asynchronously without fallback (%s)', async (mode) => {
  vi.stubEnv('GH_TOKEN', 'ambient-value'); vi.stubEnv('GITHUB_TOKEN', 'other-ambient-value');
  vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: unknown,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void) => {
    if (mode === 'spawn') throw new Error('untrusted-private-value');
    callback(mode === 'nonzero' ? new Error('untrusted-private-value') : null,
      mode === 'empty' ? ' \n' : 'fixture-async-value', 'untrusted-private-value');
    return {} as ChildProcess;
  }) as typeof execFile);
  const action = vi.fn(async () => buildChildProcessEnv().GH_TOKEN);
  if (mode === 'success') expect(await withGithubAccountAsync('account-a', action, new AbortController().signal)).toBe('fixture-async-value');
  else {
    const error = await withGithubAccountAsync('account-a', action, new AbortController().signal).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(GithubAccountUnavailableError);
    expect(String(error)).toContain('account-a'); expect(String(error)).toContain('gh auth login');
    expect(String(error)).not.toContain('untrusted-private-value'); expect(error).not.toHaveProperty('cause');
    expect(action).not.toHaveBeenCalled();
  }
  expect(execFile).toHaveBeenCalledExactlyOnceWith('gh', ['auth', 'token', '--hostname', 'github.com', '--user', 'account-a'],
    expect.objectContaining({ env: expect.not.objectContaining({ GH_TOKEN: expect.anything() }) }), expect.any(Function));
  expect(vi.mocked(execFile).mock.calls[0]![2]?.env).not.toHaveProperty('GITHUB_TOKEN');
  expect(execFileSync).not.toHaveBeenCalled(); expect(process.env.GH_TOKEN).toBe('ambient-value');
});

it('rereads daemon assignments for subsequent operations and propagates configuration failures', async () => {
  const id = `manager-${'a'.repeat(64)}`;
  vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _options: unknown,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void) => {
    callback(null, `${args.at(-1)}-value`, ''); return {} as ChildProcess;
  }) as typeof execFile);
  const values = [];
  for (const account of ['account-a', 'account-b', undefined]) {
    vi.mocked(readManagerGithubAccounts).mockResolvedValue(account === undefined ? {} : { [id]: account });
    values.push(await withDaemonManagerGithubAccount('/config', id, async () => buildChildProcessEnv().GH_TOKEN, new AbortController().signal));
  }
  expect(values).toEqual(['account-a-value', 'account-b-value', process.env.GH_TOKEN]);
  expect(execFile).toHaveBeenCalledTimes(2); expect(execFileSync).not.toHaveBeenCalled();
  vi.mocked(readManagerGithubAccounts).mockRejectedValue(new Error('configuration unreadable'));
  const action = vi.fn(async () => {});
  await expect(withDaemonManagerGithubAccount('/config', id, action, new AbortController().signal)).rejects.toThrow('configuration unreadable');
  expect(action).not.toHaveBeenCalled();
});

it('isolates overlapping asynchronous daemon operations without changing parent authentication', async () => {
  vi.stubEnv('GH_TOKEN', 'ambient-value');
  vi.mocked(execFile).mockImplementation(((_file: string, args: string[], _options: unknown,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void) => {
    callback(null, `${args.at(-1)}-value`, ''); return {} as ChildProcess;
  }) as typeof execFile);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered = false;
  const a = withGithubAccountAsync('account-a', async () => {
    entered = true; await gate; expect(buildChildProcessEnv().GH_TOKEN).toBe('account-a-value');
  }, new AbortController().signal);
  try {
    await withGithubAccountAsync('account-b', async () => {
      expect(entered).toBe(true); expect(buildChildProcessEnv().GH_TOKEN).toBe('account-b-value');
    }, new AbortController().signal);
  } finally { release(); await a; }
  expect(process.env.GH_TOKEN).toBe('ambient-value'); expect(execFileSync).not.toHaveBeenCalled();
});

it.each(['before', 'during'] as const)('preserves cancellation %s asynchronous account retrieval and never starts the operation', async (stage) => {
  const controller = new AbortController();
  if (stage === 'before') controller.abort();
  vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], options: { signal?: AbortSignal },
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void) => {
    expect(options.signal).toBe(controller.signal);
    controller.abort(); callback(new Error('untrusted-private-value'), '', 'untrusted-private-value');
    return {} as ChildProcess;
  }) as typeof execFile);
  const action = vi.fn(async () => {});
  await expect(withGithubAccountAsync('account-a', action, controller.signal)).rejects.toBe(controller.signal.reason);
  expect(action).not.toHaveBeenCalled(); expect(execFileSync).not.toHaveBeenCalled();
  expect(execFile).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
});
