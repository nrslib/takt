import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkGhCli, commentOnIssue, fetchIssue, listOpenIssues } from '../infra/github/issue.js';
import { withGithubAccount } from '../infra/github/account.js';
import { withManagerGithubAccount } from '../features/manager/githubAccount.js';
import { parseRemoteRepositoryUrl } from '../infra/git/detect.js';
import { AsyncCommand } from '../infra/daemon/command.js';
import { GitHubProvider } from '../infra/github/GitHubProvider.js';

const execFileSync = vi.hoisted(() => vi.fn());
const mockLogError = vi.hoisted(() => vi.fn());
const accountReads = vi.hoisted(() => ({ read: vi.fn() }));

vi.mock('node:child_process', () => ({
  execFileSync: (...args: unknown[]) => execFileSync(...args),
}));
vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), error: mockLogError }),
  getErrorMessage: (error: unknown) => String(error),
}));
vi.mock('../infra/config/global/managerGithubAccountsSync.js', () => ({
  readManagerGithubAccountsSync: (...args: unknown[]) => accountReads.read(...args),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('fetches the same issue with each current assigned account instead of the parent authentication', async () => {
  vi.stubEnv('GH_TOKEN', 'fixture-issue-parent');
  vi.stubEnv('GITHUB_TOKEN', 'fixture-issue-parent-alias');
  execFileSync.mockReset();
  const issue = { number: 42, title: 'Assigned issue', body: 'Body', labels: [], comments: [] };
  const environments: NodeJS.ProcessEnv[] = [];
  execFileSync.mockImplementation((_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    if (args[0] === 'auth' && args[1] === 'token') {
      expect(options.env.GH_TOKEN).toBeUndefined(); expect(options.env.GITHUB_TOKEN).toBeUndefined();
      return `fixture-issue-${args.at(-1)}\n`;
    }
    expect(args).toEqual(['issue', 'view', '42', '--json', 'number,title,body,labels,comments']);
    environments.push(options.env);
    return JSON.stringify(issue);
  });
  let account = 'account-a';
  await withGithubAccount(() => account, async () => {
    expect(fetchIssue(42, '/project')).toEqual(issue);
    account = 'account-b';
    expect(fetchIssue(42, '/project')).toEqual(issue);
  });
  expect(environments.map(env => [env.GH_TOKEN, env.GITHUB_TOKEN])).toEqual([
    ['fixture-issue-account-a', 'fixture-issue-account-a'], ['fixture-issue-account-b', 'fixture-issue-account-b'],
  ]);
  expect(process.env.GH_TOKEN).toBe('fixture-issue-parent');
  expect(process.env.GITHUB_TOKEN).toBe('fixture-issue-parent-alias');
});

it('propagates manager configuration errors instead of reporting gh as unavailable', async () => {
  const managerId = `manager-${'a'.repeat(64)}`;
  const configurationError = new Error('manager configuration became unreadable');
  accountReads.read.mockReset()
    .mockReturnValueOnce({ [managerId]: 'account-a' })
    .mockImplementationOnce(() => { throw configurationError; });
  execFileSync.mockReset();
  execFileSync.mockReturnValue('assigned-token');
  await withManagerGithubAccount('/config', managerId, async () => {
    expect(() => checkGhCli('/project')).toThrow(configurationError.message);
  });
  expect(accountReads.read).toHaveBeenCalledTimes(2);
  expect(execFileSync).toHaveBeenCalledOnce();
});

function githubIssueApiResponse(body: object) {
  return { code: 0, signal: null, stdout: Buffer.from(JSON.stringify(body)), stderr: Buffer.alloc(0), truncated: false };
}

it.each([
  { host: undefined, key: 'GH_ENTERPRISE_TOKEN', allowed: false },
  { host: 'other.example.test', key: 'GITHUB_ENTERPRISE_TOKEN', allowed: false },
  { host: 'https://GHE.example.test:443', key: 'GH_ENTERPRISE_TOKEN', allowed: true },
])('checks GH_HOST before using $key for an Issue API request ($host)', async ({ host, key, allowed }) => {
  vi.stubEnv('GH_HOST', host);
  vi.stubEnv(key, 'fixture-enterprise-token');
  const url = 'https://ghe.example.test/owner/target';
  const run = vi.spyOn(AsyncCommand.prototype, 'run')
    .mockResolvedValueOnce(githubIssueApiResponse({ data: { repository: { id: 'R_target', nameWithOwner: 'owner/target', url, hasIssuesEnabled: true } } }))
    .mockResolvedValueOnce(githubIssueApiResponse({ data: { createIssue: { issue: { number: 41, url: `${url}/issues/41`, repository: { id: 'R_target' } } } } }));
  const repository = parseRemoteRepositoryUrl('https://ghe.example.test:443/owner/target')!;
  const preparation = new GitHubProvider().prepareTrackingIssue(repository, '/checkout', new AbortController().signal);
  if (!allowed) {
    await expect(preparation).rejects.toThrow('tracking Issue host');
    expect(run).not.toHaveBeenCalled();
    return;
  }
  const issue = await (await preparation).create({ title: 'Approved objective', body: 'Approved criteria' });
  expect(issue.url).toBe(`${url}/issues/41`);
  expect(run).toHaveBeenCalledTimes(2);
  for (const [request] of run.mock.calls) {
    expect(request.args).toContain('ghe.example.test');
    expect(request.env?.[key]).toBe('fixture-enterprise-token');
  }
});

it.each(['ghe.example.test:8443', '[2001:db8::1]'])('rejects an Issue host unsupported by gh before spawning it (%s)', async (host) => {
  vi.stubEnv('GH_HOST', host);
  vi.stubEnv('GH_ENTERPRISE_TOKEN', 'fixture-enterprise-token');
  const url = `https://${host}/owner/target`;
  const run = vi.spyOn(AsyncCommand.prototype, 'run').mockResolvedValue(githubIssueApiResponse({ data: { repository: {
    id: 'R_target', nameWithOwner: 'owner/target', url, hasIssuesEnabled: true,
  } } }));
  await expect(new GitHubProvider().prepareTrackingIssue(parseRemoteRepositoryUrl(url)!, '/checkout', new AbortController().signal))
    .rejects.toThrow('GitHub CLI');
  expect(run).not.toHaveBeenCalled();
});

it('pins Issue creation to the exact repository ID under the assigned account', async () => {
  execFileSync.mockReset();
  execFileSync.mockReturnValue('fixture-issue-account-a\n');
  const run = vi.spyOn(AsyncCommand.prototype, 'run')
    .mockResolvedValueOnce(githubIssueApiResponse({ data: { repository: { id: 'R_target', nameWithOwner: 'owner/target',
      url: 'https://github.com/owner/target', hasIssuesEnabled: true } } }))
    .mockResolvedValueOnce(githubIssueApiResponse({ data: { createIssue: { issue: { number: 41,
      url: 'https://github.com/owner/renamed/issues/41', repository: { id: 'R_target' } } } } }));
  const signal = new AbortController().signal;
  await withGithubAccount('account-a', async () => {
    const remote = parseRemoteRepositoryUrl('ssh://git@ssh.github.com:443/owner/target.git')!;
    const prepared = await new GitHubProvider().prepareTrackingIssue(remote, '/checkout', signal);
    expect(await prepared.create({ title: 'Approved objective', body: 'Approved criteria' })).toEqual({
      number: 41, url: 'https://github.com/owner/renamed/issues/41',
    });
  });
  expect(run).toHaveBeenCalledTimes(2);
  for (const [command, options] of run.mock.calls) {
    expect(command).toMatchObject({ executable: 'gh', cwd: '/checkout',
      args: ['api', 'graphql', '--hostname', 'github.com', '--method', 'POST', '--input', '-'],
      env: { GH_TOKEN: 'fixture-issue-account-a' } });
    expect(options).toEqual({ signal, timeoutMs: 30_000 });
  }
  expect(JSON.parse(run.mock.calls[0]![0].input!)).toMatchObject({ query: expect.stringContaining('followRenames: false'),
    variables: { owner: 'owner', name: 'target' } });
  expect(JSON.parse(run.mock.calls[1]![0].input!)).toMatchObject({ query: expect.stringContaining('createIssue'),
    variables: { input: { repositoryId: 'R_target', title: 'Approved objective', body: 'Approved criteria' } } });
  expect(execFileSync.mock.calls.every(([, args]) => args[0] === 'auth' && args[1] === 'token')).toBe(true);
});

it('refuses a redirected GitHub repository before performing an Issue mutation', async () => {
  const run = vi.spyOn(AsyncCommand.prototype, 'run')
    .mockResolvedValueOnce(githubIssueApiResponse({ data: { repository: { id: 'R_target', nameWithOwner: 'owner/renamed',
      url: 'https://github.com/owner/renamed', hasIssuesEnabled: true } } }));
  await expect(new GitHubProvider().prepareTrackingIssue(parseRemoteRepositoryUrl('git@github.com:owner/target.git')!,
    '/checkout', new AbortController().signal)).rejects.toThrow('could not be verified');
  expect(run).toHaveBeenCalledOnce();
});

function apiResponse(body: unknown, next?: string): string {
  const link = next ? `\nlink: <https://api.github.com${next}>; rel="next"` : '';
  return `HTTP/2 200 OK\ncontent-type: application/json${link}\n\n${JSON.stringify(body)}`;
}

describe('listOpenIssues GitHub boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    execFileSync.mockReset();
  });

  it('paginates open issues, excludes pull requests, and maps labels', () => {
    execFileSync
      .mockReturnValueOnce(JSON.stringify({ nameWithOwner: 'org/repo' }))
      .mockReturnValueOnce(apiResponse([
        { number: 1, title: 'first', labels: [{ name: 'bug' }], updated_at: '2026-04-20T00:00:00Z' },
        {
          number: 2,
          title: 'pull request',
          labels: [{ name: 'bug' }],
          updated_at: '2026-04-20T00:01:00Z',
          pull_request: { url: 'https://api.github.com/repos/org/repo/pulls/2' },
        },
      ], '/repos/org/repo/issues?state=open&per_page=100&page=2'))
      .mockReturnValueOnce(apiResponse([
        { number: 3, title: 'second', labels: [], updated_at: '2026-04-21T00:00:00Z' },
      ]));

    expect(listOpenIssues('/project')).toEqual([
      { number: 1, title: 'first', labels: ['bug'], updated_at: '2026-04-20T00:00:00Z' },
      { number: 3, title: 'second', labels: [], updated_at: '2026-04-21T00:00:00Z' },
    ]);
    expect(execFileSync).toHaveBeenCalledTimes(3);
  });

  it('rejects an unbounded pagination chain', () => {
    let page = 1;
    execFileSync
      .mockReturnValueOnce(JSON.stringify({ nameWithOwner: 'org/repo' }))
      .mockImplementation(() => apiResponse([
        { number: page, title: `issue-${page}`, labels: [], updated_at: '2026-04-20T00:00:00Z' },
      ], `/repos/org/repo/issues?state=open&per_page=100&page=${++page}`));

    expect(() => listOpenIssues('/project')).toThrow();
    expect(execFileSync.mock.calls.length).toBeGreaterThan(100);
  });
});

describe('commentOnIssue GitHub boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    execFileSync.mockReset();
  });

  it('gh issue comment にIssue番号・短い本文・cwdを渡して新規コメントを投稿する', () => {
    const body = 'Created an execution issue: #999 (https://example.com/issues/999)';
    execFileSync.mockReturnValue('');

    const firstResult = commentOnIssue(999, body, '/project');
    const secondResult = commentOnIssue(999, body, '/project');

    expect(firstResult).toEqual({ success: true });
    expect(secondResult).toEqual({ success: true });
    const commentCalls = execFileSync.mock.calls.filter(([command, args]) =>
      command === 'gh' && Array.isArray(args) && args[0] === 'issue' && args[1] === 'comment');
    expect(commentCalls).toHaveLength(2);
    for (const call of commentCalls) {
      expect(call[1]).toEqual(['issue', 'comment', '999', '--body-file', '-']);
      expect(call[2]).toEqual(expect.objectContaining({ cwd: '/project', input: body }));
      expect(JSON.stringify(call[1])).not.toContain(body);
    }
  });

  it('コメント投稿コマンドの失敗理由を返し、再試行しない', () => {
    const body = 'secret task instructions';
    const error = Object.assign(new Error(`Command failed: ${body}`), {
      stderr: 'permission denied',
    });
    execFileSync
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw error; });

    const result = commentOnIssue(999, body, '/project');

    expect(result).toMatchObject({
      success: false,
      error: 'permission denied',
    });
    if (result.success !== false) {
      throw new Error('Expected commentOnIssue to return a failure result');
    }
    expect(result.error).not.toContain(body);
    expect(JSON.stringify(mockLogError.mock.calls)).not.toContain(body);
    const commentCalls = execFileSync.mock.calls.filter(([command, args]) =>
      command === 'gh' && Array.isArray(args) && args[0] === 'issue' && args[1] === 'comment');
    expect(commentCalls).toHaveLength(1);
    expect(JSON.stringify(commentCalls[0]?.[1])).not.toContain(body);
  });

  it.each([
    { label: '完全一致', stderr: (body: string) => `permission denied: ${body}` },
    { label: 'JSONエスケープ', stderr: (body: string) => `permission denied: ${JSON.stringify(body)}` },
    { label: '部分引用', stderr: (body: string) => `permission denied: "${body.slice(0, 18)}..."` },
    { label: '切り詰めた本文', stderr: (body: string) => `permission denied: ${body.slice(0, -8)}` },
  ])('stderrに$labelの本文が含まれる場合は本文を返さない', ({ stderr }) => {
    const body = 'secret task "instructions"\nwith private details';
    const error = Object.assign(new Error('command failed'), { stderr: stderr(body) });
    execFileSync
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw error; });

    const result = commentOnIssue(999, body, '/project');

    expect(result).toEqual({ success: false, error: 'permission denied' });
    expect(mockLogError).toHaveBeenCalledWith('Issue comment failed', {
      issueNumber: 999,
      error: 'permission denied',
    });
  });

  it.each([
    { label: '本文を含む認証ステータス', body: 'ordinary task text', stderr: 'HTTP 401: ordinary task text', expected: 'authentication failed' },
    { label: '404', body: 'private note', stderr: 'HTTP 404: issue not found', expected: 'issue not found' },
    { label: '改行を含むネットワーク', body: 'private note', stderr: 'connection\nrefused: github.com', expected: 'network error' },
    { label: 'rate limit', body: 'private note', stderr: 'HTTP 403: API rate limit exceeded', expected: 'rate limit exceeded' },
    { label: '単独のrate limit言及', body: 'private note', stderr: 'permission denied: Documented rate limit fallback behavior for issue 429.', expected: 'permission denied' },
    { label: 'helper対象外の429形式', body: 'private note', stderr: 'permission denied: status: 429', expected: 'permission denied' },
    { label: 'リモートサービス', body: 'private note', stderr: 'HTTP 503: Service Unavailable', expected: 'remote service error' },
    { label: '裸の401を含むIssue解決エラー', body: 'private note', stderr: 'Could not resolve to an Issue with the number of 401.', expected: 'issue not found' },
    { label: '8文字未満の部分引用', body: 'XissueY', stderr: 'not found: issue', expected: 'issue not found' },
    { label: 'フォールバック文字列との衝突', body: 'XIssue comment command failedY', stderr: 'unexpected: Issue comment command failed', expected: 'Issue comment command failed' },
    { label: '非英語メッセージ', body: 'private note', stderr: '認証が必要です', expected: 'Issue comment command failed' },
    { label: '未知のエラー', body: 'private note', stderr: 'unexpected: private note details', expected: 'Issue comment command failed' },
    { label: 'stderr上限超過', body: 'private note', stderr: `${'x'.repeat(20_000)} HTTP 401`, expected: 'Issue comment command failed' },
  ])('stderrの$labelを固定理由へ分類し、stderrや本文を返さない', ({ body, stderr, expected }) => {
    const error = Object.assign(new Error('command failed'), { stderr });
    execFileSync
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw error; });

    const result = commentOnIssue(999, body, '/project');

    expect(result).toEqual({ success: false, error: expected });
    expect(mockLogError).toHaveBeenCalledWith('Issue comment failed', {
      issueNumber: 999,
      error: expected,
    });
    expect(JSON.stringify(result)).not.toContain(body);
    expect(JSON.stringify(mockLogError.mock.calls)).not.toContain(body);
  });

  it.each([
    new Error('missing stderr'),
    Object.assign(new Error('non-string stderr'), { stderr: 123 }),
    Object.assign(new Error('blank stderr'), { stderr: '  \n  ' }),
  ])('stderrが利用できない場合は固定の失敗理由を返す', (error) => {
    execFileSync.mockImplementation((command: unknown, args: unknown[]) => {
      if (command === 'gh' && args[0] === 'issue') {
        throw error;
      }
      return '';
    });

    expect(commentOnIssue(999, 'comment', '/project')).toEqual({
      success: false,
      error: 'Issue comment command failed',
    });
  });

  it('本文が空の場合も許可済みの失敗理由を返す', () => {
    const error = Object.assign(new Error('command failed'), { stderr: ' permission denied \n' });
    execFileSync
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw error; });

    expect(commentOnIssue(999, '', '/project')).toEqual({
      success: false,
      error: 'permission denied',
    });
  });

  it('gh CLIが利用できない場合はコメントを投稿しない', () => {
    execFileSync
      .mockImplementationOnce(() => { throw new Error('not authenticated'); })
      .mockReturnValueOnce('gh version 2');

    const result = commentOnIssue(999, 'comment', '/project');

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('not authenticated') });
    const commentCalls = execFileSync.mock.calls.filter(([command, args]) =>
      command === 'gh' && Array.isArray(args) && args[0] === 'issue' && args[1] === 'comment');
    expect(commentCalls).toHaveLength(0);
  });
});
