import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrHeadObservationMismatchError, PrStatusTimeoutError } from '../core/workflow/system/pr-execution-context.js';
import { withGithubAccount } from '../infra/github/account.js';
import { parseGitHubPullRequestTarget } from '../infra/github/pull-request-target.js';
import {
  closePr,
  createPullRequest,
  fetchPrReviewComments,
  fetchCodeRabbitReviewStatus,
  fetchCodeRabbitReviewThreads,
  hasCodeRabbitReviewThreads,
  fetchCacciaPullRequestDetails,
  fetchPrDetails,
  fetchCacciaPullRequestHeadSha,
  findExistingPr,
  listOpenPrs,
  mergePr,
  resolveReviewThread,
  requestCodeRabbitReview,
} from '../infra/github/pr.js';

const execFileSync = vi.hoisted(() => vi.fn());
const execFile = vi.hoisted(() => vi.fn());
const asyncCommandResponses = vi.hoisted(() => [] as Array<string | Error>);
const checkGhCli = vi.hoisted(() => vi.fn(() => ({ available: true })));

vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => execFile(...args),
  execFileSync: (...args: unknown[]) => execFileSync(...args),
}));
vi.mock('../infra/github/issue.js', () => ({ checkGhCli }));
vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  getErrorMessage: (error: unknown) => String(error),
}));

function queueAsyncGhResponses(...responses: Array<unknown | Error>): void {
  asyncCommandResponses.push(...responses.map((response) => (
    response instanceof Error ? response : JSON.stringify(response)
  )));
}

function queueCodeRabbitStatusResponses(
  statuses: Array<{ context: string; state: string; description?: string; updated_at?: string }>,
  commentBody?: string,
  reviewedSha?: string,
  commentUpdatedAt?: string,
  headSha = 'head-7',
  reviewSubmittedAt = '2026-09-25T18:00:00Z',
): void {
  queueAsyncGhResponses(
    { url: 'https://github.com/org/repo/pull/7', headRefOid: headSha },
    { data: { repository: { pullRequest: { reviews: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: reviewedSha === undefined ? [] : [{
        author: { login: 'coderabbitai' }, state: 'COMMENTED',
        submittedAt: reviewSubmittedAt, commit: { oid: reviewedSha },
      }],
    } } } } },
    { data: { repository: { pullRequest: { reviewThreads: {
      pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
    } } } } },
    { data: { repository: { pullRequest: { comments: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: commentBody === undefined ? [] : [{ author: { login: 'coderabbitai' }, body: commentBody,
        ...(commentUpdatedAt === undefined ? {} : { updatedAt: commentUpdatedAt }) }],
    } } } } },
    { statuses },
  );
}

function queueCodeRabbitStatusPages(
  pages: Array<{
    statuses: Array<{ context: string; state: string }>;
    total_count?: number;
  }>,
): void {
  queueAsyncGhResponses(
    { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
    { data: { repository: { pullRequest: { reviews: {
      pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
    } } } } },
    { data: { repository: { pullRequest: { reviewThreads: {
      pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
    } } } } },
    { data: { repository: { pullRequest: { comments: {
      pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
    } } } } },
    ...pages,
  );
}

function queueCacciaPullRequestDetails(
  headRepositorySshUrl: string,
  originUrl: string | Error,
  pushUrlOutput: string | Error,
  metadata = { title: 'Address review findings', body: 'Preserve the purpose of this PR.' },
): void {
  queueAsyncGhResponses(
    { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
    {
      data: {
        repository: {
          pullRequest: {
            number: 7,
            ...metadata,
            headRefName: 'fix/review-thread',
            baseRefName: 'release',
            headRefOid: 'head-7',
            headRepository: { sshUrl: headRepositorySshUrl },
          },
        },
      },
    },
  );
  asyncCommandResponses.push(originUrl, pushUrlOutput);
}

describe('GitHub open PR pagination', () => {
  beforeEach(() => {
    execFileSync.mockReset();
  });

  function endpoint(page: number) {
    return `/repos/org/repo/pulls?state=open&per_page=100&page=${page}`;
  }

  function pages(count: number, nextPage: (page: number) => number | undefined = (page) => page < count ? page + 1 : undefined) {
    execFileSync.mockImplementation((_command: string, args: string[]) => {
      if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'org/repo' });
      const page = Number(new URL(args[2]!, 'https://api.github.com/').searchParams.get('page'));
      const next = nextPage(page);
      const link = next === undefined ? '' : `\r\nLink: <https://api.github.com${endpoint(next)}>; rel="next"`;
      return `HTTP/2 200 OK${link}\r\n\r\n${JSON.stringify([{
        number: page, state: 'open', user: { login: 'alice' }, body: null, labels: [{ name: 'ready' }], draft: false,
        base: { ref: 'main', repo: { full_name: 'org/repo' } },
        head: { ref: `feature/${page}`, repo: { full_name: 'org/repo' } }, updated_at: '2026-10-08T00:00:00Z',
      }])}`;
    });
  }

  it.each([100, 101, 102])('全ページ指定なら%sページの終端まで取得しPR項目を返す', (count) => {
    pages(count);
    const result = Array.from(listOpenPrs('/project', { allPages: true }));
    expect(result.map((pr) => pr.number)).toEqual(Array.from({ length: count }, (_, index) => index + 1));
    expect(result.at(-1)).toMatchObject({ number: count, author: 'alice', labels: ['ready'],
      base_branch: 'main', head_branch: `feature/${count}`, same_repository: true, draft: false, managed_by_takt: false });
    expect(execFileSync).toHaveBeenCalledTimes(count + 1);
  });

  it('通常一覧は100ページ目が終端なら成功する', () => {
    pages(100);
    expect(listOpenPrs('/project')).toHaveLength(100);
    expect(execFileSync).toHaveBeenCalledTimes(101);
  });

  it.each([undefined, { allPages: false }])('全ページ指定%jなら100ページ目のnextで既存上限エラーになる', (options) => {
    pages(101);
    expect(() => listOpenPrs('/project', options)).toThrow();
    expect(execFileSync).toHaveBeenCalledTimes(101);
  });

  it.each([1, 2, 102])('%sページの循環を再取得前に拒否する', (count) => {
    pages(count, (page) => page < count ? page + 1 : 1);
    expect(() => Array.from(listOpenPrs('/project', { allPages: true }))).toThrow();
    expect(execFileSync).toHaveBeenCalledTimes(count + 1);
  });

  it('一括一覧は消費されるまでページを取得せず次ページも先読みしない', () => {
    pages(3);
    const iterator = listOpenPrs('/project', { allPages: true })[Symbol.iterator]();
    expect(execFileSync).toHaveBeenCalledTimes(1);
    expect(iterator.next().value).toMatchObject({ number: 1 });
    expect(execFileSync).toHaveBeenCalledTimes(2);
    expect(iterator.next().value).toMatchObject({ number: 2 });
    expect(execFileSync).toHaveBeenCalledTimes(3);
    iterator.return?.();
    expect(execFileSync).toHaveBeenCalledTimes(3);
  });

  it('空一覧は一括でも通常でも空の結果として終端になる', () => {
    execFileSync.mockImplementation((_command: string, args: string[]) => args[0] === 'repo'
      ? JSON.stringify({ nameWithOwner: 'org/repo' }) : 'HTTP/2 200 OK\n\n[]');
    expect(Array.from(listOpenPrs('/project', { allPages: true }))).toEqual([]);
    expect(listOpenPrs('/project')).toEqual([]);
  });

  it('一括取得のnextに数値ページがなければ再取得前に拒否する', () => {
    pages(1, () => 2);
    const response = execFileSync.getMockImplementation()!;
    execFileSync.mockImplementation((command: string, args: string[]) => {
      const raw = response(command, args) as string;
      return raw.replace('page=2', 'page=invalid');
    });
    expect(() => Array.from(listOpenPrs('/project', { allPages: true }))).toThrow();
    expect(execFileSync).toHaveBeenCalledTimes(2);
  });
});

describe('GitHub PR command boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    asyncCommandResponses.splice(0);
    execFile.mockReset();
    execFileSync.mockReset();
    execFile.mockImplementation((
      _command: string,
      _args: string[],
      rawOptions: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const response = asyncCommandResponses.shift();
      const options = rawOptions as { maxBuffer?: number };
      queueMicrotask(() => {
        if (response instanceof Error) {
          callback(response, '', '');
        } else {
          const stdout = response ?? '';
          const maxBuffer = options.maxBuffer ?? 1024 * 1024;
          if (Buffer.byteLength(stdout, 'utf8') > maxBuffer) {
            callback(Object.assign(new Error('stdout maxBuffer length exceeded'), {
              code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            }), '', '');
          } else {
            callback(null, stdout, '');
          }
        }
      });
      return {};
    });
    checkGhCli.mockReturnValue({ available: true });
  });

  it.each(['github.com', 'ghe.example.test'])('keeps the explicit %s target for review pagination, replies and commit status', async (hostname) => {
    const target = parseGitHubPullRequestTarget(`https://${hostname}/acme/target/pull/123`);
    const page = (nodes: unknown[], next?: string) => ({ pageInfo: { hasNextPage: next !== undefined, endCursor: next ?? null }, nodes });
    const pull = (value: unknown) => ({ data: { repository: { pullRequest: value } } });
    queueAsyncGhResponses(
      { url: target.url, headRefOid: 'head-target' },
      pull({ reviews: page([], 'review-page-2') }), pull({ reviews: page([]) }),
      pull({ reviewThreads: page([{ id: 'thread', comments: page([{ author: { login: 'reviewer' } }], 'reply-1') }], 'thread-page-2') }),
      { data: { node: { comments: page([{ author: { login: 'reviewer' }, body: 'Reply' }], 'reply-2') } } },
      { data: { node: { comments: page([{ author: { login: 'coderabbitai' }, body: 'Reviewed' }]) } } },
      pull({ reviewThreads: page([]) }),
      pull({ comments: page([], 'comment-page-2') }), pull({ comments: page([]) }),
      { statuses: [{ context: 'other', state: 'success' }], total_count: 2 },
      { statuses: [{ context: 'CodeRabbit', state: 'success', description: 'Review completed' }], total_count: 2 },
    );
    await expect(fetchCodeRabbitReviewStatus(123, '/source', undefined, undefined, target)).resolves.toMatchObject({
      headSha: 'head-target', reviewedHeadShas: ['head-target'], hasCodeRabbitThreadReplyActivity: true,
    });
    queueAsyncGhResponses(
      { url: target.url, headRefOid: 'head-target' },
      pull({ headRefOid: 'head-target', reviewThreads: page([{ id: 'thread-target', isResolved: false, isOutdated: false,
        comments: page([{ author: { login: 'coderabbitai' }, body: 'Fix', path: 'app.ts', line: 1, url: target.url }], 'starter') }], 'threads-2') }),
      { data: { node: { comments: page([{ author: { login: 'user' }, body: 'Reply one' }], 'replies-2') } } },
      { data: { node: { comments: page([{ author: { login: 'user' }, body: 'Reply two' }]) } } },
      pull({ headRefOid: 'head-target', reviewThreads: page([]) }),
    );
    await expect(fetchCodeRabbitReviewThreads(123, '/source', 'head-target', undefined, target)).resolves.toMatchObject([
      { id: 'thread-target', replies: [{ body: 'Reply one' }, { body: 'Reply two' }] },
    ]);
    for (const [, args] of execFile.mock.calls) {
      const command = args as string[];
      if (command[0] === 'pr') expect(command[2]).toBe(target.url);
      else {
        expect(command.slice(-2)).toEqual(['--hostname', hostname]);
        if (command.some((arg) => arg.startsWith('owner='))) {
          expect(command).toContain('owner=acme'); expect(command).toContain('repo=target');
          expect(command).toContain('number=123');
        }
      }
    }
    expect(execFile.mock.calls.some(([, args]) => (args as string[])[1]?.includes('repos/acme/target/commits/head-target/status'))).toBe(true);
    expect(asyncCommandResponses).toHaveLength(0);
  });

  it('uses the explicit URL for review requests and HEAD checks and the host for Resolve', async () => {
    const target = parseGitHubPullRequestTarget('https://ghe.example.test/acme/target/pull/123');
    queueAsyncGhResponses({}, { url: target.url, headRefOid: 'target-head' },
      { data: { resolveReviewThread: { thread: { id: 'target-thread', isResolved: true } } } });
    expect(await requestCodeRabbitReview(123, '/source', Date.now() + 1000, undefined, target)).toBe(true);
    expect(await fetchCacciaPullRequestHeadSha(123, '/source', undefined, undefined, target)).toBe('target-head');
    await resolveReviewThread('target-thread', '/source', undefined, target);
    expect(execFile.mock.calls[0]?.[1]).toEqual(['pr', 'comment', target.url, '--body', '@coderabbitai review']);
    expect(execFile.mock.calls[1]?.[1]).toEqual(['pr', 'view', target.url, '--json', 'url,headRefOid']);
    expect(execFile.mock.calls[2]?.[1]).toEqual(expect.arrayContaining(['threadId=target-thread', '--hostname', target.hostname]));
  });

  it.each([
    ['https://github.com/acme/source.git', 'git@github.com:acme/source.git\nssh://git@github.com:443/acme/source.git', 'github.com',
      'https://github.com/acme/target.git', ['git@github.com:acme/target.git', 'ssh://git@github.com:443/acme/target.git']],
    ['https://account@github.com/acme/source.git', 'https://account@github.com/acme/source.git', 'ghe.example.test',
      'git@ghe.example.test:acme/target.git', ['git@ghe.example.test:acme/target.git']],
  ] as const)('uses the published head repository without copying cross-host credentials (%s, %s, %s)', async (origin, push, hostname, fetchUrl, pushUrls) => {
    const target = parseGitHubPullRequestTarget(`https://${hostname}/acme/target/pull/123`);
    queueAsyncGhResponses({ url: target.url, headRefOid: 'target-head' }, pullHead());
    asyncCommandResponses.push(origin, push);
    function pullHead() { return { data: { repository: { pullRequest: { number: 123, title: 'Target PR', body: '', headRefName: 'feature/target', headRefOid: 'target-head',
      headRepository: { sshUrl: `git@${hostname}:acme/target.git` } } } } }; }
    await expect(fetchCacciaPullRequestDetails(123, '/source', undefined, target)).resolves.toMatchObject({
      headRepositoryUrl: fetchUrl, headRepositoryPushUrls: pushUrls,
    });
  });

  it('finds an open PR and treats CLI failure as no match', () => {
    execFileSync.mockReturnValueOnce(JSON.stringify([{ number: 42, url: 'https://example.test/pr/42' }]));
    expect(findExistingPr('feature/branch', '/project')).toEqual({
      number: 42,
      url: 'https://example.test/pr/42',
    });

    execFileSync.mockImplementationOnce(() => { throw new Error('lookup failed'); });
    expect(findExistingPr('feature/branch', '/project')).toBeUndefined();
  });

  it('passes PR options and returns the created URL', () => {
    const title = 'dynamic title';
    const body = 'dynamic body';
    const branch = 'feature/dynamic';
    execFileSync.mockReturnValue('https://example.test/pr/7\n');

    const result = createPullRequest({
      title,
      body,
      branch,
      base: 'main',
      repo: 'org/repo',
      draft: true,
      labels: ['automation'],
    }, '/project');

    expect(result).toEqual({ success: true, url: 'https://example.test/pr/7' });
    const args = execFileSync.mock.calls[0]?.[1] as string[];
    expect(args).toEqual(expect.arrayContaining([
      '--title', title,
      '--body', body,
      '--head', branch,
      '--base', 'main',
      '--repo', 'org/repo',
      '--draft',
      '--label', 'automation',
    ]));
  });

  it.each([true, false])('preserves or deletes the PR branch according to deleteBranch=%s', (deleteBranch) => {
    execFileSync.mockReturnValue('');
    expect(mergePr(7, '/project', 'squash', 'a'.repeat(40), undefined, { deleteBranch })).toEqual({ success: true });
    const args = execFileSync.mock.calls[0]![1] as string[];
    expect(args.includes('--delete-branch')).toBe(deleteBranch);
    expect(args).toEqual(expect.arrayContaining(['--match-head-commit', 'a'.repeat(40), '--squash']));
  });

  it('returns a failure result when merge or close cannot be executed', () => {
    execFileSync.mockImplementation(() => { throw new Error('remote operation failed'); });

    expect(mergePr(7, '/project')).toMatchObject({
      success: false,
      error: expect.stringContaining('remote operation failed'),
    });
    expect(closePr(7, '/project')).toMatchObject({
      success: false,
      error: expect.stringContaining('remote operation failed'),
    });
  });

  it('maps PR review metadata and thread comments across the provider boundary', () => {
    execFileSync
      .mockReturnValueOnce(JSON.stringify({
        number: 7,
        title: 'review target',
        body: 'description',
        url: 'https://github.com/org/repo/pull/7',
        headRefName: 'feature/review',
        baseRefName: 'main',
        comments: [{ author: { login: 'commenter' }, body: 'general comment' }],
        reviews: [{ author: { login: 'reviewer' }, body: 'review body' }],
        files: [{ path: 'src/changed.ts' }],
      }))
      .mockReturnValueOnce(JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{
                  id: 'thread-1',
                  isResolved: false,
                  isOutdated: false,
                  resolvedBy: null,
                  comments: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{
                      path: 'src/changed.ts',
                      line: null,
                      originalLine: 11,
                      body: 'thread comment',
                      url: 'https://example.test/comment/1',
                      author: null,
                    }],
                  },
                }],
              },
            },
          },
        },
      }));

    const result = fetchPrReviewComments(7, '/project');
    expect(result).toMatchObject({
      number: 7,
      headRefName: 'feature/review',
      baseRefName: 'main',
      files: ['src/changed.ts'],
    });
    expect(result.comments).toEqual([{ author: 'commenter', body: 'general comment' }]);
    expect(result.reviews).toEqual(expect.arrayContaining([
      { author: 'reviewer', body: 'review body' },
      expect.objectContaining({
        author: expect.any(String),
        body: 'thread comment',
        path: 'src/changed.ts',
        line: 11,
        threadState: 'active',
      }),
    ]));
  });

  it.each(['github.com', 'ghe.example.test'])('keeps the %s merge review context target through thread and reply pages', (hostname) => {
    const target = parseGitHubPullRequestTarget(`https://${hostname}/acme/target/pull/123`);
    const page = (nodes: unknown[], cursor: string | null = null) => ({
      nodes, pageInfo: { hasNextPage: cursor !== null, endCursor: cursor },
    });
    const comment = (body: string) => ({ author: { login: 'reviewer' }, body, path: 'README.md',
      line: 1, originalLine: null, url: target.url + '#comment' });
    execFileSync.mockReturnValueOnce(JSON.stringify({ number: 123, title: 'Target', body: 'Review', url: target.url,
      headRefName: 'feature/pr', baseRefName: 'main', comments: [], reviews: [], files: [] }))
      .mockReturnValueOnce(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: page([
        { id: 'thread-target', isResolved: false, isOutdated: false, resolvedBy: null,
          comments: page([comment('first')], 'replies') },
      ], 'threads') } } } }))
      .mockReturnValueOnce(JSON.stringify({ data: { node: { comments: page([comment('reply')]) } } }))
      .mockReturnValueOnce(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: page([]) } } } }));
    expect(fetchPrReviewComments(123, '/source', target).reviews.map((review) => review.body)).toEqual(['first', 'reply']);
    expect(execFileSync.mock.calls[0]?.[1]).toEqual(['pr', 'view', target.url, '--json',
      'number,title,body,url,headRefName,baseRefName,comments,reviews,files']);
    expect(execFileSync.mock.calls).toHaveLength(4);
    for (const [, args] of execFileSync.mock.calls.slice(1)) expect((args as string[]).slice(-2)).toEqual(['--hostname', hostname]);
  });

  describe('CodeRabbit review thread presence', () => {
    const headSha = 'a'.repeat(40);
    const otherHeadSha = 'b'.repeat(40);
    const locator = { url: 'https://github.com/org/repo/pull/7', headRefOid: headSha };
    function thread(login: string | null, isResolved = false) {
      return { id: 'thread-7', isResolved,
        comments: { nodes: [{ author: login === null ? null : { login } }] } };
    }
    function page(nodes: Array<ReturnType<typeof thread> & { isOutdated?: boolean }>, hasNextPage = false, endCursor: string | null = null, headRefOid = headSha) {
      return { data: { repository: { pullRequest: { headRefOid,
        reviewThreads: { nodes, pageInfo: { hasNextPage, endCursor } } } } } };
    }

    it('stops at the first unresolved CodeRabbit starter without fetching later pages or replies', async () => {
      const signal = new AbortController().signal;
      queueAsyncGhResponses(locator, page([thread('CodeRabbitAI')], true, 'later-page'));

      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha, signal)).resolves.toBe(true);

      expect(execFile).toHaveBeenCalledTimes(2);
      for (const [, , options] of execFile.mock.calls) expect(options).toMatchObject({ cwd: '/source', signal });
      const args = execFile.mock.calls[1]![1] as string[];
      expect(args).toEqual(expect.arrayContaining(['owner=org', 'repo=repo', 'number=7']));
      const query = args.find((arg) => arg.startsWith('query='))!;
      expect(query).toMatch(/comments\(first:1\)/u);
      for (const field of ['body', 'path', 'line', 'originalLine', 'url', 'resolvedBy']) {
        expect(query).not.toMatch(new RegExp(`\\b${field}\\b`, 'u'));
      }
      expect(args.some((arg) => arg.startsWith('threadId=') || arg.startsWith('endCursor='))).toBe(false);
    });

    it('keeps outdated unresolved CodeRabbit starters eligible', async () => {
      queueAsyncGhResponses(locator, page([{ ...thread('coderabbitai'), isOutdated: true }]));
      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha)).resolves.toBe(true);
    });

    it.each([
      ['no threads', []],
      ['resolved CodeRabbit starter', [thread('coderabbitai', true)]],
      ['deleted starter author', [thread(null)]],
      ['CodeRabbit reply to a human starter', [{ ...thread('reviewer'), comments: {
        ...thread('reviewer').comments, pageInfo: { hasNextPage: true, endCursor: 'coderabbit-reply' },
      } }]],
    ])('returns false for %s without fetching replies', async (_label, nodes) => {
      queueAsyncGhResponses(locator, page(nodes));
      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha)).resolves.toBe(false);
      expect(execFile).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])('checks later pages before returning presence=%s', async (resolved) => {
      queueAsyncGhResponses(locator, page([thread('reviewer')], true, 'next-page'), page([thread('coderabbitai', resolved)]));
      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha)).resolves.toBe(!resolved);
      expect(execFile).toHaveBeenCalledTimes(3);
      expect(execFile.mock.calls[2]![1]).toContain('endCursor=next-page');
    });

    it.each(['github.com', 'ghe.example.test'])('uses the published target on %s', async (hostname) => {
      const target = parseGitHubPullRequestTarget(`https://${hostname}/acme/target/pull/123`);
      queueAsyncGhResponses({ url: target.url, headRefOid: headSha }, page([], true, 'next-page'), page([thread('coderabbitai')]));
      await expect(hasCodeRabbitReviewThreads(123, '/source', headSha, undefined, target)).resolves.toBe(true);
      expect(execFile.mock.calls[0]![1]).toEqual(['pr', 'view', target.url, '--json', 'url,headRefOid']);
      for (const [, args] of execFile.mock.calls.slice(1)) {
        expect(args).toEqual(expect.arrayContaining(['owner=acme', 'repo=target', 'number=123']));
        expect((args as string[]).slice(-2)).toEqual(['--hostname', hostname]);
      }
    });

    it('rejects a locator for a different published target', async () => {
      const target = parseGitHubPullRequestTarget('https://github.com/acme/target/pull/7');
      queueAsyncGhResponses(locator);
      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha, undefined, target)).rejects.toThrow();
      expect(execFile).toHaveBeenCalledOnce();
    });

    it('rejects a changed locator head before querying threads', async () => {
      queueAsyncGhResponses({ ...locator, headRefOid: otherHeadSha });
      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha)).rejects.toBeInstanceOf(PrHeadObservationMismatchError);
      expect(execFile).toHaveBeenCalledOnce();
    });

    it.each([false, true])('rejects a changed page head before accepting a match (later page=%s)', async (later) => {
      queueAsyncGhResponses(locator, ...(later ? [page([], true, 'next-page')] : []),
        page([thread('coderabbitai')], false, null, otherHeadSha));
      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha)).rejects.toMatchObject({
        name: 'PrHeadObservationMismatchError', firstHeadSha: headSha, lastHeadSha: otherHeadSha,
      });
    });

    it.each(['locator', 'later page'] as const)('bounds the %s when a presence deadline is supplied', async (stage) => {
      const timeout = Object.assign(new Error('gh timed out'), { killed: true, signal: 'SIGKILL' });
      if (stage === 'locator') queueAsyncGhResponses(timeout);
      else queueAsyncGhResponses(locator, page([], true, 'next-page'), timeout);
      const deadline = Date.now() + 15_000;
      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha, undefined, undefined, deadline))
        .rejects.toBeInstanceOf(PrStatusTimeoutError);
      expect(execFile).toHaveBeenCalledTimes(stage === 'locator' ? 1 : 3);
      for (const [, , options] of execFile.mock.calls) {
        expect(options).toMatchObject({ killSignal: 'SIGKILL', timeout: expect.any(Number) });
        expect(options.timeout).toBeGreaterThan(0);
        expect(options.timeout).toBeLessThanOrEqual(15_000);
      }
    });

    it('uses the remaining shared deadline for each presence command', async () => {
      queueAsyncGhResponses(locator, page([], true, 'next-page'), page([]));
      const now = vi.spyOn(Date, 'now').mockReturnValueOnce(100).mockReturnValueOnce(100)
        .mockReturnValueOnce(140).mockReturnValueOnce(140).mockReturnValueOnce(180).mockReturnValueOnce(180);
      try {
        await expect(hasCodeRabbitReviewThreads(7, '/source', headSha, undefined, undefined, 200)).resolves.toBe(false);
      } finally {
        now.mockRestore();
      }
      expect(execFile.mock.calls.map(([, , options]) => options.timeout)).toEqual([100, 60, 20]);
    });

    it('preserves the caller abort reason when a bounded CLI request rejects', async () => {
      const controller = new AbortController();
      const reason = new Error('Workflow cancelled');
      execFile.mockImplementationOnce((_file, _args, _options, callback) => {
        controller.abort(reason);
        callback(new DOMException('The operation was aborted', 'AbortError'), '');
      });
      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha, controller.signal, undefined, Date.now() + 15_000))
        .rejects.toBe(reason);
    });

    it.each([
      new Error('GitHub query failed'),
      new DOMException('The operation was aborted', 'AbortError'),
    ])('propagates command failures: %s', async (failure) => {
      queueAsyncGhResponses(locator, failure);
      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha)).rejects.toBe(failure);
    });

    it('rejects GraphQL errors rather than reporting no threads', async () => {
      queueAsyncGhResponses(locator, { errors: [{ message: 'Forbidden' }] });
      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha)).rejects.toThrow();
    });

    it('keeps malformed GitHub data distinct from an observed head change', async () => {
      queueAsyncGhResponses(locator, page([], false, null, 'invalid-sha'));
      const result = hasCodeRabbitReviewThreads(7, '/source', headSha);
      await expect(result).rejects.toThrow();
      await expect(result).rejects.not.toBeInstanceOf(PrHeadObservationMismatchError);
    });

    it('rejects a missing starter on an unresolved thread', async () => {
      queueAsyncGhResponses(locator, page([{ id: 'missing-starter', isResolved: false, comments: { nodes: [] } }]));
      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha)).rejects.toThrow();
    });

    it('rejects a missing cursor when more pages are required', async () => {
      queueAsyncGhResponses(locator, page([], true));
      await expect(hasCodeRabbitReviewThreads(7, '/source', headSha)).rejects.toThrow();
      expect(execFile).toHaveBeenCalledTimes(2);
    });

    it.each(['match', 'last-page', 'more-pages'] as const)('handles page 100 with %s', async (boundary) => {
      queueAsyncGhResponses(locator,
        ...Array.from({ length: 99 }, (_, index) => page([], true, `page-${index + 2}`)),
        page(boundary === 'match' ? [thread('coderabbitai')] : [], boundary !== 'last-page', 'page-101'));
      const result = hasCodeRabbitReviewThreads(7, '/source', headSha);
      if (boundary === 'more-pages') await expect(result).rejects.toThrow();
      else await expect(result).resolves.toBe(boundary === 'match');
      expect(execFile).toHaveBeenCalledTimes(101);
      expect(execFile.mock.calls[100]![1]).toContain('endCursor=page-100');
    });
  });

  it('returns only unresolved CodeRabbit threads, using the first comment and all thread pages asynchronously', async () => {
    const abortController = new AbortController();
    queueAsyncGhResponses(
      {
        url: 'https://github.com/org/repo/pull/7',
        headRefOid: 'head-7',
      },
      {
        data: {
          repository: {
            pullRequest: {
              headRefOid: 'head-7',
              reviewThreads: {
                pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                nodes: [
                  {
                    id: 'human-thread',
                    isResolved: false,
                    isOutdated: false,
                    resolvedBy: null,
                    comments: {
                      pageInfo: { hasNextPage: true, endCursor: 'reply-cursor' },
                      nodes: [{
                        path: 'src/a.ts',
                        line: 4,
                        originalLine: 4,
                        body: 'human started this thread',
                        url: 'https://example.test/comment/1',
                        author: { login: 'reviewer' },
                      }],
                    },
                  },
                  {
                    id: 'resolved-bot-thread',
                    isResolved: true,
                    isOutdated: false,
                    resolvedBy: { login: 'maintainer' },
                    comments: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [{
                        path: 'src/a.ts',
                        line: 8,
                        originalLine: 8,
                        body: 'already resolved',
                        url: 'https://example.test/comment/3',
                        author: { login: 'coderabbitai' },
                      }],
                    },
                  },
                  {
                    id: 'deleted-author-thread',
                    isResolved: false,
                    isOutdated: false,
                    resolvedBy: null,
                    comments: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [{
                        path: 'src/a.ts',
                        line: 10,
                        originalLine: 10,
                        body: 'comment from a deleted author',
                        url: 'https://example.test/comment/5',
                        author: null,
                      }],
                    },
                  },
                ],
              },
            },
          },
        },
      },
      {
        data: {
          repository: {
            pullRequest: {
              headRefOid: 'head-7',
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{
                  id: 'outdated-bot-thread',
                  isResolved: false,
                  isOutdated: true,
                  resolvedBy: null,
                  comments: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{
                      path: 'src/b.ts',
                      line: null,
                      originalLine: 12,
                      body: 'unresolved outdated CodeRabbit finding',
                      url: 'https://example.test/comment/4',
                      author: { login: 'coderabbitai' },
                    }],
                  },
                }],
              },
            },
          },
        },
      },
    );

    const result = await fetchCodeRabbitReviewThreads(7, '/project', 'head-7', abortController.signal);

    expect(result.map((thread) => thread.id)).toEqual(['outdated-bot-thread']);
    expect(result[0]?.replies).toEqual([]);
    expect(execFile).toHaveBeenCalledTimes(3);
    expect(execFileSync).not.toHaveBeenCalled();
    for (const [, args, options] of execFile.mock.calls) {
      expect(options).toMatchObject({ signal: abortController.signal });
      const query = (args as string[]).find((arg) => arg.startsWith('query='));
      if (query?.includes('reviewThreads')) {
        expect(query).toContain('comments(first:1)');
        expect(options).toMatchObject({ maxBuffer: 64 * 1024 * 1024 });
      }
    }
  });

  it('fetches every CodeRabbit thread reply asynchronously and includes reply authors and bodies', async () => {
    const abortController = new AbortController();
    queueAsyncGhResponses(
      {
        url: 'https://github.com/org/repo/pull/7',
        headRefOid: 'head-7',
      },
      {
        data: {
          repository: {
            pullRequest: {
              headRefOid: 'head-7',
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{
                  id: 'bot-thread',
                  isResolved: false,
                  isOutdated: false,
                  resolvedBy: null,
                  comments: {
                    pageInfo: { hasNextPage: true, endCursor: 'starter-cursor' },
                    nodes: [{
                      path: 'src/a.ts',
                      line: 4,
                      originalLine: 4,
                      body: 'finding',
                      url: 'https://example.test/comment/1',
                      author: { login: 'coderabbitai' },
                    }],
                  },
                }],
              },
            },
          },
        },
      },
      {
        data: {
          node: {
            comments: {
              pageInfo: { hasNextPage: true, endCursor: 'reply-cursor-1' },
              nodes: [{ body: 'Please retain compatibility with v1.', author: { login: 'maintainer' } }],
            },
          },
        },
      },
      {
        data: {
          node: {
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ body: 'Thanks, I will update the finding.', author: { login: 'coderabbitai' } }],
            },
          },
        },
      },
    );

    const result = await fetchCodeRabbitReviewThreads(7, '/project', 'head-7', abortController.signal);

    expect(result).toEqual([expect.objectContaining({
      id: 'bot-thread',
      replies: [
        { author: 'maintainer', body: 'Please retain compatibility with v1.' },
        { author: 'coderabbitai', body: 'Thanks, I will update the finding.' },
      ],
    })]);
    expect(execFile).toHaveBeenCalledTimes(4);
    expect(execFileSync).not.toHaveBeenCalled();
    for (const [, args, options] of execFile.mock.calls.slice(2)) {
      expect(options).toMatchObject({ signal: abortController.signal, maxBuffer: 64 * 1024 * 1024 });
      const query = (args as string[]).find((arg) => arg.startsWith('query='));
      expect(query).toContain('comments(first:100, after:$commentsEndCursor)');
      expect(query).toContain('body');
      expect(query).toContain('author { login }');
    }
    expect(execFile.mock.calls[2]?.[1]).toContain('threadId=bot-thread');
    expect(execFile.mock.calls[2]?.[1]).toContain('commentsEndCursor=starter-cursor');
    expect(execFile.mock.calls[3]?.[1]).toContain('commentsEndCursor=reply-cursor-1');
  });

  it('aborts while asynchronously fetching CodeRabbit thread replies', async () => {
    const abortController = new AbortController();
    const abortError = Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
      code: 'ABORT_ERR',
    });
    queueAsyncGhResponses(
      {
        url: 'https://github.com/org/repo/pull/7',
        headRefOid: 'head-7',
      },
      {
        data: {
          repository: {
            pullRequest: {
              headRefOid: 'head-7',
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{
                  id: 'bot-thread',
                  isResolved: false,
                  isOutdated: false,
                  resolvedBy: null,
                  comments: {
                    pageInfo: { hasNextPage: true, endCursor: 'starter-cursor' },
                    nodes: [{
                      path: 'src/a.ts',
                      line: 4,
                      originalLine: 4,
                      body: 'finding',
                      url: 'https://example.test/comment/1',
                      author: { login: 'coderabbitai' },
                    }],
                  },
                }],
              },
            },
          },
        },
      },
    );
    execFile.mockImplementation((
      _command: string,
      args: string[],
      rawOptions: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const options = rawOptions as { signal?: AbortSignal };
      if (args.includes('commentsEndCursor=starter-cursor')) {
        options.signal?.addEventListener('abort', () => callback(abortError, '', ''), { once: true });
        queueMicrotask(() => abortController.abort());
      } else {
        const response = asyncCommandResponses.shift();
        queueMicrotask(() => {
          if (response instanceof Error) {
            callback(response, '', '');
          } else {
            callback(null, response ?? '', '');
          }
        });
      }
      return {};
    });

    await expect(fetchCodeRabbitReviewThreads(7, '/project', 'head-7', abortController.signal))
      .rejects.toBe(abortError);

    expect(execFile).toHaveBeenCalledTimes(3);
    expect(execFile.mock.calls[2]?.[2]).toMatchObject({ signal: abortController.signal });
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('fails instead of silently truncating replies beyond the pagination cap', async () => {
    queueAsyncGhResponses(
      {
        url: 'https://github.com/org/repo/pull/7',
        headRefOid: 'head-7',
      },
      {
        data: {
          repository: {
            pullRequest: {
              headRefOid: 'head-7',
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{
                  id: 'bot-thread',
                  isResolved: false,
                  isOutdated: false,
                  resolvedBy: null,
                  comments: {
                    pageInfo: { hasNextPage: true, endCursor: 'starter-cursor' },
                    nodes: [{
                      path: 'src/a.ts',
                      line: 4,
                      originalLine: 4,
                      body: 'finding',
                      url: 'https://example.test/comment/1',
                      author: { login: 'coderabbitai' },
                    }],
                  },
                }],
              },
            },
          },
        },
      },
      ...Array.from({ length: 100 }, (_, index) => ({
        data: {
          node: {
            comments: {
              pageInfo: { hasNextPage: true, endCursor: `reply-cursor-${index + 1}` },
              nodes: [],
            },
          },
        },
      })),
    );

    await expect(fetchCodeRabbitReviewThreads(7, '/project', 'head-7'))
      .rejects.toThrow('Pagination limit exceeded while fetching replies for review thread bot-thread in pull request #7');
    expect(execFile).toHaveBeenCalledTimes(102);
  });

  it('aborts CodeRabbit thread retrieval while its asynchronous GitHub query is pending', async () => {
    const abortController = new AbortController();
    const abortError = Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
      code: 'ABORT_ERR',
    });
    queueAsyncGhResponses({
      url: 'https://github.com/org/repo/pull/7',
      headRefOid: 'head-7',
    });
    let callCount = 0;
    execFile.mockImplementation((
      _command: string,
      _args: string[],
      rawOptions: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      callCount += 1;
      const options = rawOptions as { signal?: AbortSignal };
      if (callCount === 1) {
        const response = asyncCommandResponses.shift();
        queueMicrotask(() => {
          if (response instanceof Error) {
            callback(response, '', '');
          } else {
            callback(null, response ?? '', '');
          }
        });
      } else {
        options.signal?.addEventListener('abort', () => callback(abortError, '', ''), { once: true });
        queueMicrotask(() => abortController.abort());
      }
      return {};
    });

    await expect(fetchCodeRabbitReviewThreads(7, '/project', 'head-7', abortController.signal)).rejects.toBe(abortError);

    expect(execFile).toHaveBeenCalledTimes(2);
    expect(execFile.mock.calls[1]?.[2]).toMatchObject({ signal: abortController.signal });
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('surfaces GitHub GraphQL errors while fetching CodeRabbit threads', async () => {
    queueAsyncGhResponses(
      {
        url: 'https://github.com/org/repo/pull/7',
        headRefOid: 'head-7',
      },
      { errors: [{ message: 'review thread access denied' }] },
    );

    await expect(fetchCodeRabbitReviewThreads(7, '/project', 'head-7'))
      .rejects.toThrow(/review thread access denied/u);
  });

  it('rejects thread retrieval when the locator head differs from the reviewed head', async () => {
    queueAsyncGhResponses({
      url: 'https://github.com/org/repo/pull/7',
      headRefOid: 'head-8',
    });

    await expect(fetchCodeRabbitReviewThreads(7, '/project', 'head-7'))
      .rejects.toThrow('Pull request #7 head changed before reading review threads');
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('rejects thread data when the PR head changes after locator retrieval', async () => {
    queueAsyncGhResponses(
      {
        url: 'https://github.com/org/repo/pull/7',
        headRefOid: 'head-7',
      },
      {
        data: {
          repository: {
            pullRequest: {
              headRefOid: 'head-8',
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        },
      },
    );

    await expect(fetchCodeRabbitReviewThreads(7, '/project', 'head-7'))
      .rejects.toThrow('Pull request #7 head changed while reading review threads');
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('fails instead of treating an unresolved thread without a starter comment as resolved', async () => {
    queueAsyncGhResponses(
      {
        url: 'https://github.com/org/repo/pull/7',
        headRefOid: 'head-7',
      },
      {
        data: {
          repository: {
            pullRequest: {
              headRefOid: 'head-7',
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{
                  id: 'empty-thread',
                  isResolved: false,
                  isOutdated: false,
                  resolvedBy: null,
                  comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                }],
              },
            },
          },
        },
      },
    );

    await expect(fetchCodeRabbitReviewThreads(7, '/project', 'head-7'))
      .rejects.toThrow('Missing starter comment for review thread empty-thread in pull request #7');
  });

  it('resolves the requested review thread asynchronously without posting a PR comment', async () => {
    const abortController = new AbortController();
    queueAsyncGhResponses({
      data: { resolveReviewThread: { thread: { id: 'thread-42', isResolved: true } } },
    });

    await resolveReviewThread('thread-42', '/project', abortController.signal);

    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFileSync).not.toHaveBeenCalled();
    const [binary, args, options] = execFile.mock.calls[0] as [string, string[], { signal?: AbortSignal }];
    expect(binary).toBe('gh');
    expect(options.signal).toBe(abortController.signal);
    expect(args.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(args).toContain('threadId=thread-42');
    const mutation = args.find((arg) => arg.startsWith('query='));
    expect(mutation).toContain('resolveReviewThread');
    expect(mutation).not.toContain('addPullRequestReviewComment');
  });

  it('surfaces errors from the review thread Resolve mutation', async () => {
    queueAsyncGhResponses({ errors: [{ message: 'thread resolve denied' }] });

    await expect(resolveReviewThread('thread-42', '/project')).rejects.toThrow(/thread resolve denied/u);
  });

  it('recognizes an explicitly completed exact-head status alongside a previous review', async () => {
    const carryForwardMarker = '<!-- final_review_risk_coverage:{"sourceCommitId":"previous-head","coveredCommitId":"head-7","kind":"no_op_rewrite_carry_forward"} -->';
    queueCodeRabbitStatusResponses([
      { context: 'CodeRabbit', state: 'success', description: 'Review completed' },
      { context: 'other-check', state: 'failure' },
    ], carryForwardMarker, 'previous-head');

    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7',
      hasCodeRabbitPost: true,
      reviewedHeadShas: ['previous-head', 'head-7'],
    });
    expect(execFile).toHaveBeenLastCalledWith(
      'gh', ['api', 'repos/org/repo/commits/head-7/status?per_page=100&page=1'],
      expect.objectContaining({ cwd: '/project', encoding: 'utf-8', env: expect.any(Object) }), expect.any(Function),
    );
  });

  it.each([null, { login: 'reviewer' }])(
    'classifies review author %j independently of a null commit and end cursor', async (author) => {
      queueAsyncGhResponses(
        { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
        { data: { repository: { pullRequest: { reviews: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ author, state: 'COMMENTED', submittedAt: '2026-10-13T00:00:00Z', commit: null }],
        } } } } },
        { data: { repository: { pullRequest: { reviewThreads: {
          pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
        } } } } },
        { data: { repository: { pullRequest: { comments: {
          pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
        } } } } },
        { statuses: [] },
      );

      await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
        headSha: 'head-7', hasCodeRabbitPost: false, reviewedHeadShas: [],
        ...(author === null ? { hasUnknownCodeRabbitPostActivity: true } : {}),
      });
    },
  );

  it.each([null, { login: 'reviewer' }])(
    'classifies issue comment author %j independently of body text and a null end cursor', async (author) => {
      queueAsyncGhResponses(
        { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
        { data: { repository: { pullRequest: { reviews: {
          pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
        } } } } },
        { data: { repository: { pullRequest: { reviewThreads: {
          pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
        } } } } },
        { data: { repository: { pullRequest: { comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ author, body: 'author: null; coderabbitai', updatedAt: '2026-10-13T00:00:00Z' }],
        } } } } },
        { statuses: [] },
      );

      await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
        headSha: 'head-7', hasCodeRabbitPost: false, reviewedHeadShas: [],
        ...(author === null ? { hasUnknownCodeRabbitPostActivity: true } : {}),
      });
    },
  );

  it.each(['reviews', 'comments'] as const)(
    'preserves unknown post activity across %s pages', async (connection) => {
      for (const unknownPage of [0, 1]) {
        const pages = [0, 1].map((page) => ({ data: { repository: { pullRequest: {
          [connection]: {
            pageInfo: { hasNextPage: page === 0, endCursor: page === 0 ? 'next-page' : null },
            nodes: [{
              author: page === unknownPage ? null : { login: 'reviewer' },
              ...(connection === 'reviews'
                ? { state: 'DISMISSED', submittedAt: null, commit: { oid: 'previous-head' } }
                : { body: 'author: null; coderabbitai', updatedAt: '2026-10-13T00:00:00Z' }),
            }],
          },
        } } } }));
        queueAsyncGhResponses(
          { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
          ...(connection === 'reviews' ? pages : [{ data: { repository: { pullRequest: { reviews: {
            pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
          } } } } }]),
          { data: { repository: { pullRequest: { reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
          } } } } },
          ...(connection === 'comments' ? pages : [{ data: { repository: { pullRequest: { comments: {
            pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
          } } } } }]),
          { statuses: [] },
        );

        await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
          headSha: 'head-7', hasCodeRabbitPost: false, reviewedHeadShas: [],
          hasUnknownCodeRabbitPostActivity: true,
        });
      }
    },
  );

  it.each(['head-7', 'previous-head'])(
    'keeps known CodeRabbit review coverage for %s alongside unknown posts', async (reviewedHead) => {
      queueAsyncGhResponses(
        { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
        { data: { repository: { pullRequest: { reviews: {
          pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
            { author: null, state: 'COMMENTED', submittedAt: '2026-10-13T00:00:00Z', commit: null },
            { author: { login: 'coderabbitai' }, state: 'COMMENTED',
              submittedAt: '2026-10-13T00:00:00Z', commit: { oid: reviewedHead } },
          ],
        } } } } },
        { data: { repository: { pullRequest: { reviewThreads: {
          pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
        } } } } },
        { data: { repository: { pullRequest: { comments: {
          pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
        } } } } },
        { statuses: [] },
      );

      await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
        headSha: 'head-7', hasCodeRabbitPost: true, reviewedHeadShas: [reviewedHead],
        hasUnknownCodeRabbitPostActivity: true,
      });
    },
  );

  it('detects a CodeRabbit reply on a later page of a human-started thread without marking the head reviewed', async () => {
    const abortController = new AbortController();
    queueAsyncGhResponses(
      { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
      { data: { repository: { pullRequest: { reviews: {
        pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
      } } } } },
      { data: { repository: { pullRequest: { reviewThreads: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{
          id: 'human-thread',
          comments: {
            pageInfo: { hasNextPage: true, endCursor: 'starter-cursor' },
            nodes: [{ author: { login: 'reviewer' } }],
          },
        }],
      } } } } },
      { data: { node: { comments: {
        pageInfo: { hasNextPage: true, endCursor: 'reply-cursor' },
        nodes: [{ body: 'human reply', author: { login: 'reviewer' } }],
      } } } },
      { data: { node: { comments: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ body: 'CodeRabbit reply', author: { login: 'coderabbitai' } }],
      } } } },
      { data: { repository: { pullRequest: { comments: {
        pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
      } } } } },
      { statuses: [] },
    );
    await expect(fetchCodeRabbitReviewStatus(7, '/project', Date.now() + 10_000, abortController.signal))
      .resolves.toEqual({
        headSha: 'head-7', hasCodeRabbitPost: false,
        hasCodeRabbitThreadReplyActivity: true, reviewedHeadShas: [],
      });
    const replyCalls = execFile.mock.calls.filter(([, args]) =>
      (args as string[]).some((arg) => arg.startsWith('commentsEndCursor=')));
    expect(replyCalls.map(([, args]) => (args as string[]).find((arg) => arg.startsWith('commentsEndCursor='))))
      .toEqual(['commentsEndCursor=starter-cursor', 'commentsEndCursor=reply-cursor']);
    for (const [, , options] of replyCalls) {
      expect(options).toMatchObject({ signal: abortController.signal, killSignal: 'SIGKILL' });
      expect(options.timeout).toBeGreaterThan(0);
    }
  });

  it('returns unknown CodeRabbit thread activity when the first-comment connection is empty', async () => {
    queueAsyncGhResponses(
      { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
      { data: { repository: { pullRequest: { reviews: {
        pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
      } } } } },
      { data: { repository: { pullRequest: { reviewThreads: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{
          id: 'empty-comments-thread',
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [],
          },
        }],
      } } } } },
      { data: { repository: { pullRequest: { comments: {
        pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
      } } } } },
      { statuses: [] },
    );

    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7', hasCodeRabbitPost: false,
      hasUnknownCodeRabbitThreadActivity: true, reviewedHeadShas: [],
    });
  });

  it.each([null, { login: 'reviewer' }])(
    'classifies starter author %j without treating a null end cursor as unknown activity', async (author) => {
      queueAsyncGhResponses(
        { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
        { data: { repository: { pullRequest: { reviews: {
          pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
        } } } } },
        { data: { repository: { pullRequest: { reviewThreads: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [author, { login: 'reviewer' }].map((starterAuthor, index) => ({
            id: `thread-${index}`,
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ author: starterAuthor }],
            },
          })),
        } } } } },
        { data: { repository: { pullRequest: { comments: {
          pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
        } } } } },
        { statuses: [] },
      );

      await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
        headSha: 'head-7', hasCodeRabbitPost: false, reviewedHeadShas: [],
        ...(author === null ? { hasUnknownCodeRabbitThreadActivity: true } : {}),
      });
    },
  );

  it.each([
    { unknownPage: -1, hasBotReply: false },
    { unknownPage: 0, hasBotReply: false },
    { unknownPage: 1, hasBotReply: false },
    { unknownPage: 0, hasBotReply: true },
    { unknownPage: 1, hasBotReply: true },
  ])('aggregates unknown reply activity across pages: %j', async ({ unknownPage, hasBotReply }) => {
    queueAsyncGhResponses(
      { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
      { data: { repository: { pullRequest: { reviews: {
        pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
      } } } } },
      { data: { repository: { pullRequest: { reviewThreads: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{
          id: 'human-thread',
          comments: {
            pageInfo: { hasNextPage: true, endCursor: 'starter-cursor' },
            nodes: [{ author: { login: 'reviewer' } }],
          },
        }, {
          id: 'later-known-thread',
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ author: { login: 'reviewer' } }],
          },
        }],
      } } } } },
      ...[0, 1].map((page) => ({ data: { node: { comments: {
        pageInfo: { hasNextPage: page === 0, endCursor: page === 0 ? 'reply-cursor' : null },
        nodes: [{ body: 'reply', author: page === unknownPage ? null : { login: 'reviewer' } },
          ...(page === 1 && hasBotReply ? [{ body: 'bot reply', author: { login: 'coderabbitai' } }] : [])],
      } } } })),
      { data: { repository: { pullRequest: { comments: {
        pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
      } } } } },
      { statuses: [] },
    );

    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7', hasCodeRabbitPost: false, reviewedHeadShas: [],
      ...(unknownPage >= 0 ? { hasUnknownCodeRabbitThreadActivity: true } : {}),
      ...(hasBotReply ? { hasCodeRabbitThreadReplyActivity: true } : {}),
    });
  });

  it('detects CodeRabbit replies even when the starter author is unknown', async () => {
    queueAsyncGhResponses(
      { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
      { data: { repository: { pullRequest: { reviews: {
        pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
      } } } } },
      { data: { repository: { pullRequest: { reviewThreads: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ id: 'unknown-starter', comments: {
          pageInfo: { hasNextPage: true, endCursor: 'starter-cursor' }, nodes: [{ author: null }],
        } }],
      } } } } },
      { data: { node: { comments: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ body: 'bot reply', author: { login: 'coderabbitai' } }],
      } } } },
      { data: { repository: { pullRequest: { comments: {
        pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
      } } } } },
      { statuses: [] },
    );
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7', hasCodeRabbitPost: false, reviewedHeadShas: [],
      hasUnknownCodeRabbitThreadActivity: true, hasCodeRabbitThreadReplyActivity: true,
    });
  });

  it('does not treat an incomplete human-started thread as no CodeRabbit activity', async () => {
    const initial = [
      { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
      { data: { repository: { pullRequest: { reviews: {
        pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
      } } } } },
      { data: { repository: { pullRequest: { reviewThreads: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{
          id: 'human-thread',
          comments: {
            pageInfo: { hasNextPage: true, endCursor: 'starter-cursor' },
            nodes: [{ author: { login: 'reviewer' } }],
          },
        }],
      } } } } },
    ];
    queueAsyncGhResponses(...initial, { data: { node: { comments: {
      pageInfo: { hasNextPage: false, endCursor: null },
    } } } });
    await expect(fetchCodeRabbitReviewStatus(7, '/project'))
      .rejects.toThrow('Invalid comments for review thread human-thread');

    queueAsyncGhResponses(...initial, Object.assign(new Error('gh timed out'), { code: 'ETIMEDOUT' }));
    await expect(fetchCodeRabbitReviewStatus(7, '/project', Date.now() + 10_000))
      .resolves.toBeUndefined();
  });

  it('bounds later comment pages before concluding that a human-started thread has no bot reply', async () => {
    queueAsyncGhResponses(
      { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
      { data: { repository: { pullRequest: { reviews: {
        pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
      } } } } },
      { data: { repository: { pullRequest: { reviewThreads: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{
          id: 'human-thread',
          comments: {
            pageInfo: { hasNextPage: true, endCursor: 'starter-cursor' },
            nodes: [{ author: { login: 'reviewer' } }],
          },
        }],
      } } } } },
      ...Array.from({ length: 100 }, () => ({ data: { node: { comments: {
        pageInfo: { hasNextPage: true, endCursor: 'next-cursor' },
        nodes: [{ body: 'human reply', author: { login: 'reviewer' } }],
      } } } })),
    );
    await expect(fetchCodeRabbitReviewStatus(7, '/project'))
      .rejects.toThrow('Pagination limit exceeded while fetching replies for review thread human-thread');
  });

  it.each([101, undefined])('reads a later combined-status page without claiming review coverage (total_count=%s)', async (totalCount) => {
    const firstPageStatuses = Array.from({ length: 100 }, (_, index) => ({
      context: `check-${index}`,
      state: 'success',
    }));
    const abortController = new AbortController();
    queueCodeRabbitStatusPages([
      { statuses: firstPageStatuses, total_count: totalCount },
      { statuses: [{ context: 'CodeRabbit', state: 'success' }], total_count: totalCount },
    ]);
    let now = 10_000;
    let clockReads = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      const currentTime = now;
      if (++clockReads % 2 === 0) now += 100;
      return currentTime;
    });

    try {
      await expect(fetchCodeRabbitReviewStatus(7, '/project', 11_000, abortController.signal))
        .resolves.toEqual({
          headSha: 'head-7',
          hasCodeRabbitPost: false,
          reviewedHeadShas: [],
        });

      const statusCalls = execFile.mock.calls.filter(([, args]) =>
        (args as string[])[1]?.startsWith('repos/org/repo/commits/head-7/status'),
      );
      expect(statusCalls).toHaveLength(2);
      expect(statusCalls[0]?.[1]).toEqual([
        'api', 'repos/org/repo/commits/head-7/status?per_page=100&page=1',
      ]);
      expect(statusCalls[1]?.[1]).toEqual([
        'api', 'repos/org/repo/commits/head-7/status?per_page=100&page=2',
      ]);
      expect(statusCalls.map(([, , options]) => options.timeout)).toEqual([600, 500]);
      for (const [, , options] of statusCalls) {
        expect(options).toMatchObject({
          signal: abortController.signal,
          killSignal: 'SIGKILL',
        });
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('stops after the final full combined-status page without CodeRabbit success', async () => {
    queueCodeRabbitStatusPages([{
      statuses: Array.from({ length: 100 }, (_, index) => ({ context: `check-${index}`, state: 'success' })),
      total_count: 100,
    }]);
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7', hasCodeRabbitPost: false, reviewedHeadShas: [],
    });
    expect(execFile).toHaveBeenCalledTimes(5);
  });

  it('returns no partial review coverage when a later combined-status page times out', async () => {
    queueCodeRabbitStatusResponses(
      Array.from({ length: 100 }, (_, index) => ({ context: `check-${index}`, state: 'success' })),
      undefined,
      'head-7',
    );
    queueAsyncGhResponses(Object.assign(new Error('gh timed out'), { code: 'ETIMEDOUT' }));
    await expect(fetchCodeRabbitReviewStatus(7, '/project', Date.now() + 1_000)).resolves.toBeUndefined();
    expect(execFile).toHaveBeenCalledTimes(6);
    expect(execFile.mock.calls[5]?.[1]).toEqual([
      'api', 'repos/org/repo/commits/head-7/status?per_page=100&page=2',
    ]);
  });

  it('bounds combined-status pagination when every page remains full', async () => {
    const statuses = Array.from({ length: 100 }, (_, index) => ({ context: `check-${index}`, state: 'success' }));
    queueCodeRabbitStatusPages(Array.from({ length: 100 }, () => ({ statuses, total_count: 10_001 })));
    await expect(fetchCodeRabbitReviewStatus(7, '/project'))
      .rejects.toThrow(/Pagination limit exceeded.*commit statuses.*100 pages/u);
    expect(execFile).toHaveBeenCalledTimes(104);
  });

  it('does not treat a successful CodeRabbit status without a review as coverage', async () => {
    queueCodeRabbitStatusResponses([{ context: 'CodeRabbit', state: 'success' }]);
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7', hasCodeRabbitPost: false, reviewedHeadShas: [],
    });
  });

  it('recognizes an explicit Review completed status without a review post', async () => {
    queueCodeRabbitStatusResponses([{ context: 'CodeRabbit', state: 'success', description: 'Review completed' }]);
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7', hasCodeRabbitPost: false, reviewedHeadShas: ['head-7'],
    });
  });

  it('does not treat a successful Review rate limited check as review coverage', async () => {
    queueCodeRabbitStatusResponses([{ context: 'CodeRabbit', state: 'success', description: 'Review rate limited' }]);
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7', hasCodeRabbitPost: false, reviewedHeadShas: [], reviewRateLimit: {},
    });
  });

  it('does not treat a successful Review skipped check as review coverage', async () => {
    queueCodeRabbitStatusResponses([{ context: 'CodeRabbit', state: 'success', description: 'Review skipped' }]);
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7', hasCodeRabbitPost: false, reviewedHeadShas: [], reviewSkipped: true,
    });
  });

  it('does not apply an older Review skipped status after a newer exact-head review', async () => {
    queueCodeRabbitStatusResponses([
      { context: 'CodeRabbit', state: 'success', description: 'Review skipped',
        updated_at: '2026-10-12T00:00:00Z' },
    ], undefined, 'head-7', undefined, 'head-7', '2026-10-12T00:07:00Z');
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7', hasCodeRabbitPost: true, reviewedHeadShas: ['head-7'],
    });
  });

  it.each([
    ['Rate limit exceeded', 'Please wait **59 minutes and 3 seconds** before requesting another review.', 3_543_000],
    ['Review limit reached', '**Next review available in:** **43 minutes**', 2_580_000],
  ])('detects a current-head review rate limit: %s', async (title, duration, delayMs) => {
    const headSha = 'a'.repeat(40);
    const observedAt = '2026-10-12T00:00:00Z';
    const block = `<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n> [!WARNING]\n> ## ${title}\n> ${duration}\n> Reviewing files between ${'b'.repeat(40)} and ${headSha}.\n<!-- end of auto-generated comment: rate limited by coderabbit.ai -->`;
    queueAsyncGhResponses(
      { url: 'https://github.com/org/repo/pull/7', headRefOid: headSha },
      { data: { repository: { pullRequest: { reviews: { pageInfo: { hasNextPage: false }, nodes: [] } } } } },
      { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } },
      { data: { repository: { pullRequest: { comments: { pageInfo: { hasNextPage: false }, nodes: [
        { author: { login: 'coderabbitai' }, body: block, updatedAt: observedAt },
      ] } } } } },
      { statuses: [{ context: 'CodeRabbit', state: 'success', description: 'Review rate limited' }] },
    );
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha, hasCodeRabbitPost: true, reviewedHeadShas: [],
      reviewRateLimit: { retryAt: Date.parse(observedAt) + delayMs },
    });
  });

  it('ignores a rate-limit notice for another head when the head review completed', async () => {
    const oldHead = 'a'.repeat(40);
    const body = `<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n> ## Review limit reached\n> **Next review available in:** **43 minutes**\n> between ${'b'.repeat(40)} and ${oldHead}\n<!-- end of auto-generated comment: rate limited by coderabbit.ai -->`;
    queueCodeRabbitStatusResponses([{ context: 'CodeRabbit', state: 'success', description: 'Review completed',
      updated_at: '2026-10-12T01:00:00Z' }],
      body, undefined, '2026-10-12T00:00:00Z');
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7', hasCodeRabbitPost: true, reviewedHeadShas: ['head-7'],
    });
  });

  it('prefers an explicitly completed status over an earlier current-head rate limit', async () => {
    const headSha = 'a'.repeat(40);
    const body = `<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n> ## Review limit reached\n> **Next review available in:** **43 minutes**\n> between ${'b'.repeat(40)} and ${headSha}\n<!-- end of auto-generated comment: rate limited by coderabbit.ai -->`;
    queueCodeRabbitStatusResponses([
      { context: 'CodeRabbit', state: 'success', description: 'Review complete', updated_at: '2026-10-12T01:00:00Z' },
    ], body, undefined, '2026-10-12T00:00:00Z', headSha);
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha, hasCodeRabbitPost: true, reviewedHeadShas: [headSha],
    });
  });

  it('does not let a later unknown success status dismiss a current-head rate limit', async () => {
    const headSha = 'a'.repeat(40);
    const observedAt = '2026-10-12T00:00:00Z';
    const body = `<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n> ## Review limit reached\n> **Next review available in:** **43 minutes**\n> between ${'b'.repeat(40)} and ${headSha}\n<!-- end of auto-generated comment: rate limited by coderabbit.ai -->`;
    queueCodeRabbitStatusResponses([
      { context: 'CodeRabbit', state: 'success', updated_at: '2026-10-12T01:00:00Z' },
    ], body, undefined, observedAt, headSha);
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha, hasCodeRabbitPost: true, reviewedHeadShas: [],
      reviewRateLimit: { retryAt: Date.parse(observedAt) + 2_580_000 },
    });
  });

  it.each([
    ['2026-10-12T01:00:00Z', '2026-10-12T00:00:00Z', { reviewSkipped: true }],
    ['2026-10-12T00:00:00Z', '2026-10-12T01:00:00Z',
      { reviewRateLimit: { retryAt: Date.parse('2026-10-12T01:00:00Z') + 2_580_000 } }],
  ] as const)('uses the newer current-head signal when Review skipped is at %s and the limit is at %s',
    async (skippedAt, observedAt, expectedSignal) => {
      const headSha = 'a'.repeat(40);
      const body = `<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n> ## Review limit reached\n> **Next review available in:** **43 minutes**\n> between ${'b'.repeat(40)} and ${headSha}\n<!-- end of auto-generated comment: rate limited by coderabbit.ai -->`;
      queueCodeRabbitStatusResponses([
        { context: 'CodeRabbit', state: 'success', description: 'Review skipped', updated_at: skippedAt },
      ], body, undefined, observedAt, headSha);
      await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
        headSha, hasCodeRabbitPost: true, reviewedHeadShas: [], ...expectedSignal,
      });
    });

  it('moves from a rate-limited status to coverage only after a newer exact-head review', async () => {
    const headSha = 'a'.repeat(40);
    const noticeAt = '2026-10-12T00:00:00Z';
    const body = `<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n> ## Review limit reached\n> **Next review available in:** **43 minutes**\n> between ${'b'.repeat(40)} and ${headSha}\n<!-- end of auto-generated comment: rate limited by coderabbit.ai -->`;
    queueCodeRabbitStatusResponses([
      { context: 'CodeRabbit', state: 'success', description: 'Review rate limited', updated_at: '2026-10-12T00:03:00Z' },
    ], body, undefined, noticeAt, headSha);
    queueCodeRabbitStatusResponses([
      { context: 'CodeRabbit', state: 'success', description: 'Review complete', updated_at: '2026-10-12T00:07:00Z' },
    ], body, headSha, noticeAt, headSha, '2026-10-12T00:07:00Z');

    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha, hasCodeRabbitPost: true, reviewedHeadShas: [],
      reviewRateLimit: { retryAt: Date.parse(noticeAt) + 2_580_000 },
    });
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha, hasCodeRabbitPost: true, reviewedHeadShas: [headSha],
    });
  });

  it('does not reuse an old notice retry time for a new rate-limited status', async () => {
    const headSha = 'a'.repeat(40);
    const body = `<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n> ## Review limit reached\n> **Next review available in:** **43 minutes**\n> between ${'b'.repeat(40)} and ${headSha}\n<!-- end of auto-generated comment: rate limited by coderabbit.ai -->`;
    queueCodeRabbitStatusResponses([
      { context: 'CodeRabbit', state: 'success', description: 'Review rate limited',
        updated_at: '2026-10-12T01:00:00Z' },
    ], body, headSha, '2026-10-12T00:00:00Z', headSha, '2026-10-12T00:30:00Z');
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha, hasCodeRabbitPost: true, reviewedHeadShas: [headSha], reviewRateLimit: {},
    });
  });

  it('does not classify a chat limit or remaining-capacity notice as a review limit', async () => {
    const headSha = 'a'.repeat(40);
    queueCodeRabbitStatusResponses([], `Chat rate limit reached. Reviews remaining: 0. between ${'b'.repeat(40)} and ${headSha}`,
      undefined, '2026-10-12T00:00:00Z', headSha);
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha, hasCodeRabbitPost: true, reviewedHeadShas: [],
    });
  });

  it('posts one explicit review request through gh with the review deadline', async () => {
    queueAsyncGhResponses('');
    const signal = new AbortController().signal;
    await expect(requestCodeRabbitReview(7, '/project', Date.now() + 10_000, signal)).resolves.toBe(true);
    expect(execFile.mock.calls[0]?.[1]).toEqual(['pr', 'comment', '7', '--body', '@coderabbitai review']);
    expect(execFile.mock.calls[0]?.[2]).toMatchObject({ cwd: '/project', signal });
  });

  it('propagates an authentication error while requesting a CodeRabbit review', async () => {
    queueAsyncGhResponses(new Error('authentication denied'));
    await expect(requestCodeRabbitReview(7, '/project', Date.now() + 10_000))
      .rejects.toThrow('authentication denied');
  });

  it.each(['pending', 'failure', 'error'])(
    'keeps waiting when the exact-head CodeRabbit commit status is %s', async (state) => {
      queueCodeRabbitStatusResponses([{ context: 'CodeRabbit', state }]);
      await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
        headSha: 'head-7', hasCodeRabbitPost: false, reviewedHeadShas: [],
      });
    },
  );

  it.each([
    { statuses: [] },
    { statuses: [{ context: 'other-check', state: 'success' }] },
  ])('does not widen carry-forward marker coverage without CodeRabbit success (%j)', async ({ statuses }) => {
    const carryForwardMarker = '<!-- final_review_risk_coverage:{"sourceCommitId":"previous-head","coveredCommitId":"head-7","kind":"no_op_rewrite_carry_forward"} -->';
    queueCodeRabbitStatusResponses(statuses, carryForwardMarker);
    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7', hasCodeRabbitPost: true, reviewedHeadShas: [],
    });
  });

  it('returns no partial review coverage when the commit status request times out', async () => {
    queueCodeRabbitStatusResponses([], undefined, 'head-7');
    asyncCommandResponses[4] = Object.assign(new Error('gh timed out'), { code: 'ETIMEDOUT' });
    await expect(fetchCodeRabbitReviewStatus(7, '/project', Date.now() + 1_000))
      .resolves.toBeUndefined();
  });

  it('propagates non-timeout errors from the commit status request', async () => {
    queueCodeRabbitStatusResponses([]);
    const error = new Error('commit status request failed');
    asyncCommandResponses[4] = error;
    await expect(fetchCodeRabbitReviewStatus(7, '/project', Date.now() + 1_000))
      .rejects.toBe(error);
  });

  it('reports CodeRabbit review completion only for the exact reviewed commit SHA', async () => {
    queueAsyncGhResponses(
      {
        url: 'https://github.com/org/repo/pull/7',
        headRefOid: 'head-7',
      },
      {
        data: {
          repository: {
            pullRequest: {
              reviews: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{
                  author: { login: 'coderabbitai' },
                  state: 'COMMENTED',
                  submittedAt: '2026-09-25T18:00:00Z',
                  commit: { oid: 'head-7' },
                }],
              },
            },
          },
        },
      },
      {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{
                  id: 'bot-thread',
                  comments: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{ author: { login: 'coderabbitai' } }],
                  },
                }],
              },
            },
          },
        },
      },
      {
        data: {
          repository: {
            pullRequest: {
              comments: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        },
      },
      { statuses: [] },
    );

    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7',
      hasCodeRabbitPost: true,
      reviewedHeadShas: ['head-7'],
    });
    for (const [, , options] of execFile.mock.calls) {
      expect(options).not.toHaveProperty('timeout');
      expect(options).not.toHaveProperty('killSignal');
      expect(options).not.toHaveProperty('signal');
    }
  });

  it('uses the remaining absolute deadline for every status page and kills timed out gh processes', async () => {
    let now = 10_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const timeSpentByCall = [100, 200, 100, 250, 100, 0];
    let callNumber = 0;
    execFile.mockImplementation((
      _command: string,
      rawArgs: unknown,
      rawOptions: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const args = rawArgs as string[];
      const options = rawOptions as { timeout?: number; killSignal?: string };
      const callIndex = callNumber;
      callNumber += 1;
      const query = args.find((arg) => arg.startsWith('query='));
      const cursor = args.find((arg) => arg.startsWith('endCursor='));
      let response: unknown;

      if (callIndex === 0) {
        response = { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' };
      } else if (args[0] === 'api' && args[1]?.startsWith('repos/org/repo/commits/head-7/status')) {
        response = { statuses: [] };
      } else if (query?.includes('reviewThreads')) {
        response = {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: cursor === undefined
                    ? { hasNextPage: true, endCursor: 'thread-cursor' }
                    : { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            },
          },
        };
      } else if (query?.includes('comments(first:100')) {
        response = {
          data: {
            repository: {
              pullRequest: {
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            },
          },
        };
      } else {
        response = {
          data: {
            repository: {
              pullRequest: {
                reviews: {
                  pageInfo: cursor === undefined
                    ? { hasNextPage: true, endCursor: 'review-cursor' }
                    : { hasNextPage: false, endCursor: null },
                  nodes: cursor === undefined
                    ? [{
                        author: { login: 'coderabbitai' },
                        state: 'COMMENTED',
                        submittedAt: '2026-09-25T18:00:00Z',
                        commit: { oid: 'head-7' },
                      }]
                    : [],
                },
              },
            },
          },
        };
      }

      now += timeSpentByCall[callIndex] ?? 0;
      callback(null, JSON.stringify(response), '');
      return {};
    });

    try {
      await expect(fetchCodeRabbitReviewStatus(7, '/project', 11_000)).resolves.toEqual({
        headSha: 'head-7',
        hasCodeRabbitPost: true,
        reviewedHeadShas: ['head-7'],
      });
      const options = execFile.mock.calls.map(([, , rawOptions]) =>
        rawOptions as { timeout?: number; killSignal?: string },
      );
      expect(options.map(({ timeout }) => timeout)).toEqual([1_000, 900, 700, 600, 350, 250, 250]);
      expect(options.map(({ killSignal }) => killSignal)).toEqual(Array(7).fill('SIGKILL'));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('returns no partial status when a later page reaches the deadline', async () => {
    queueAsyncGhResponses(
      {
        url: 'https://github.com/org/repo/pull/7',
        headRefOid: 'head-7',
      },
      {
        data: {
          repository: {
            pullRequest: {
              reviews: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{
                  author: { login: 'coderabbitai' },
                  state: 'COMMENTED',
                  submittedAt: '2026-09-25T18:00:00Z',
                  commit: { oid: 'head-7' },
                }],
              },
            },
          },
        },
      },
      Object.assign(new Error('spawn gh process timed out'), { killed: true, signal: 'SIGKILL' }),
    );

    await expect(fetchCodeRabbitReviewStatus(7, '/project', Date.now() + 1_000)).resolves.toBeUndefined();
    expect(execFile).toHaveBeenCalledTimes(3);
    expect(execFile.mock.calls[2]?.[2]).toMatchObject({
      killSignal: 'SIGKILL',
      timeout: expect.any(Number),
    });
  });

  it('does not convert GraphQL failures into a missing review status', async () => {
    queueAsyncGhResponses(
      {
        url: 'https://github.com/org/repo/pull/7',
        headRefOid: 'head-7',
      },
      { errors: [{ message: 'GraphQL authentication failed' }] },
    );

    await expect(fetchCodeRabbitReviewStatus(7, '/project', Date.now() + 1_000))
      .rejects.toThrow('GraphQL authentication failed');
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('uses CodeRabbit issue-comment coverage when a review event is absent and the comment page exceeds the default output limit', async () => {
    const coverageMarker = '<!-- final_review_risk_coverage:{"sourceCommitId":"head-7","coveredCommitId":"head-7","kind":"reviewed"} -->';
    const comments = Array.from({ length: 100 }, (_, index) => ({
      author: { login: index === 99 ? 'coderabbitai' : 'reviewer' },
      body: `${'x'.repeat(11_847 - (index === 99 ? coverageMarker.length : 0))}${index === 99 ? coverageMarker : ''}`,
    }));
    const commentsResponse = {
      data: {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: comments,
            },
          },
        },
      },
    };
    expect(Buffer.byteLength(JSON.stringify(commentsResponse), 'utf8')).toBeGreaterThan(1024 * 1024);

    queueAsyncGhResponses(
      {
        url: 'https://github.com/org/repo/pull/7',
        headRefOid: 'head-7',
      },
      {
        data: {
          repository: {
            pullRequest: {
              reviews: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        },
      },
      {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        },
      },
      commentsResponse,
      { statuses: [] },
    );

    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7',
      hasCodeRabbitPost: true,
      reviewedHeadShas: ['head-7'],
    });
    const commentsCall = execFile.mock.calls.find(([, args]) =>
      (args as string[]).some((arg) => arg.includes('comments(first:100')),
    );
    expect(commentsCall?.[2]).toMatchObject({ maxBuffer: 64 * 1024 * 1024 });
  });

  it('passes an abort signal to each asynchronous gh request', async () => {
    const abortController = new AbortController();
    queueAsyncGhResponses(
      { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-7' },
      { data: { repository: { pullRequest: { reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } },
      { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } },
      { data: { repository: { pullRequest: { comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } },
      { statuses: [] },
    );

    await fetchCodeRabbitReviewStatus(7, '/project', Date.now() + 1_000, abortController.signal);

    expect(execFile.mock.calls).toHaveLength(5);
    for (const [, , options] of execFile.mock.calls) {
      expect(options).toMatchObject({ signal: abortController.signal });
    }
  });

  it('does not start status retrieval after the absolute deadline', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(11_000);
    try {
      await expect(fetchCodeRabbitReviewStatus(7, '/project', 11_000)).resolves.toBeUndefined();
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not start gh when assigned-token lookup consumes the review deadline', async () => {
    let now = 1_000;
    let account: string | undefined;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    execFileSync.mockImplementation((_command: string, _args: string[]) => {
      now = 2_000;
      return 'assigned-token';
    });
    try {
      await expect(withGithubAccount(() => account, async () => {
        account = 'account-a';
        return requestCodeRabbitReview(7, '/project', 1_500);
      })).resolves.toBe(false);
      expect(execFileSync).toHaveBeenCalledWith('gh', ['auth', 'token', '--hostname', 'github.com', '--user', 'account-a'],
        expect.any(Object));
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('returns the fork branch and exact PR head used to create an isolated clone asynchronously', async () => {
    const abortController = new AbortController();
    queueCacciaPullRequestDetails(
      'git@github.com:contributor/repo.git', 'https://github.com/org/repo.git\n', 'git@github.com:org/repo.git\n',
    );

    await expect(fetchCacciaPullRequestDetails(7, '/project', abortController.signal)).resolves.toEqual({
      number: 7,
      prUrl: 'https://github.com/org/repo/pull/7',
      title: 'Address review findings',
      body: 'Preserve the purpose of this PR.',
      headBranch: 'fix/review-thread',
      baseBranch: 'release',
      headSha: 'head-7',
      headRepositoryUrl: 'https://github.com/contributor/repo.git',
      headRepositoryPushUrls: ['git@github.com:contributor/repo.git'],
    });
    expect(execFile).toHaveBeenCalledTimes(4);
    expect(execFile.mock.calls[2]).toMatchObject([
      'git', ['remote', 'get-url', 'origin'], { cwd: '/project', signal: abortController.signal }, expect.any(Function),
    ]);
    expect(execFile.mock.calls[3]).toMatchObject([
      'git', ['remote', 'get-url', '--push', '--all', 'origin'],
      { cwd: '/project', signal: abortController.signal }, expect.any(Function),
    ]);
    expect(execFileSync).not.toHaveBeenCalled();
    for (const [, , options] of execFile.mock.calls) {
      expect(options).toMatchObject({ signal: abortController.signal });
    }
  });

  it('取得したforkのhead metadataとbase branchをmerge実行へ返す', async () => {
    queueCacciaPullRequestDetails('git@github.com:contributor/repo.git', 'https://github.com/org/repo.git', 'git@github.com:org/repo.git');
    queueAsyncGhResponses({ baseRefName: 'release', isCrossRepository: true });
    await expect(fetchPrDetails(7, '/project')).resolves.toMatchObject({
      number: 7, baseBranch: 'release', headBranch: 'fix/review-thread', headSha: 'head-7',
      sameRepository: false,
      headRepositoryUrl: 'https://github.com/contributor/repo.git',
      headRepositoryPushUrls: ['git@github.com:contributor/repo.git'],
    });
  });

  it('取得中のhead不整合を両方の観測SHAを持つ専用エラーで返す', async () => {
    queueAsyncGhResponses(
      { url: 'https://github.com/org/repo/pull/7', headRefOid: 'head-a' },
      { data: { repository: { pullRequest: {
        number: 7, headRefName: 'feature', headRefOid: 'head-b', headRepository: { sshUrl: 'git@github.com:org/repo.git' },
      } } } },
    );

    await expect(fetchPrDetails(7, '/project')).rejects.toMatchObject({
      constructor: PrHeadObservationMismatchError, firstHeadSha: 'head-a', lastHeadSha: 'head-b',
    });
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('base branchが欠損するmerge metadataを拒否する', async () => {
    queueCacciaPullRequestDetails('git@github.com:contributor/repo.git', 'https://github.com/org/repo.git', 'git@github.com:org/repo.git');
    queueAsyncGhResponses({});
    await expect(fetchPrDetails(7, '/project')).rejects.toThrow('Missing PR base branch');
  });

  it('同一repositoryのPRを検査省略のmetadataとして返す', async () => {
    queueCacciaPullRequestDetails('git@github.com:org/repo.git', 'https://github.com/org/repo.git', 'git@github.com:org/repo.git');
    queueAsyncGhResponses({ baseRefName: 'main', isCrossRepository: false });
    await expect(fetchPrDetails(7, '/project')).resolves.toMatchObject({ sameRepository: true });
  });

  it('repositoryの判定値が欠損したmetadataを拒否する', async () => {
    queueCacciaPullRequestDetails('git@github.com:org/repo.git', 'https://github.com/org/repo.git', 'git@github.com:org/repo.git');
    queueAsyncGhResponses({ baseRefName: 'main' });
    await expect(fetchPrDetails(7, '/project')).rejects.toThrow();
  });

  it.each(['Remove directory fingerprint checks.\nKeep the removed mechanism out.', ''])(
    'returns the title and body from the same PR head lookup, including body %j', async (body) => {
      const title = 'Remove directory fingerprint checks';
      queueCacciaPullRequestDetails('git@github.com:org/repo.git',
        'https://github.com/org/repo.git', 'git@github.com:org/repo.git', { title, body });

      await expect(fetchCacciaPullRequestDetails(7, '/project')).resolves.toMatchObject({
        number: 7, headSha: 'head-7', title, body,
      });

      const graphqlArgs = execFile.mock.calls[1]![1] as string[];
      const query = graphqlArgs.find((arg) => arg.startsWith('query='))!;
      expect(query).toMatch(/\btitle\b/u);
      expect(query).toMatch(/\bbody\b/u);
      expect(execFile).toHaveBeenCalledTimes(4);
    },
  );

  it.each([
    ['https://github.com/org/repo.git', 'org/repo', 'https://github.com/org/repo.git'],
    ['https://github.com/org/repo', 'org/repo', 'https://github.com/org/repo'],
    ['https://github.com/ORG/REPO.git/', 'org/repo', 'https://github.com/ORG/REPO.git/'],
    ['git@github.com:org/repo.git', 'org/repo', 'git@github.com:org/repo.git'],
    ['ssh://git@github.com:443/org/repo.git', 'org/repo', 'ssh://git@github.com:443/org/repo.git'],
    ['https://github.com/org/repo.git', 'contributor/fork', 'https://github.com/contributor/fork.git'],
    ['https://account@github.com/org/repo.git', 'contributor/fork', 'https://account@github.com/contributor/fork.git'],
    ['git@github.com:org/repo.git', 'contributor/fork', 'git@github.com:contributor/fork.git'],
    ['ssh://git@github.com:443/org/repo.git', 'contributor/fork', 'ssh://git@github.com:443/contributor/fork.git'],
    ['https://github.com/contributor/fork.git', 'contributor/fork', 'https://github.com/contributor/fork.git'],
  ])('preserves the origin transport %s for PR head %s', async (originUrl, headRepository, expectedUrl) => {
    queueCacciaPullRequestDetails(`git@github.com:${headRepository}.git`, originUrl, originUrl);

    const details = await fetchCacciaPullRequestDetails(7, '/project');

    expect(details).toMatchObject({
      headRepositoryUrl: expectedUrl,
      headRepositoryPushUrls: [expectedUrl],
      headBranch: 'fix/review-thread',
      headSha: 'head-7',
    });
    expect(execFile.mock.calls.map(([command, args]) => [command, args[0]])).toEqual([
      ['gh', 'pr'], ['gh', 'api'], ['git', 'remote'], ['git', 'remote'],
    ]);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it.each([
    ['org/repo', 'https://github.com/org/repo.git', 'git@github.com:org/repo.git',
      'https://github.com/org/repo.git', ['git@github.com:org/repo.git']],
    ['contributor/fork', 'https://github.com/org/repo.git', 'git@github.com:org/repo.git',
      'https://github.com/contributor/fork.git', ['git@github.com:contributor/fork.git']],
    ['contributor/fork', 'git@github.com:org/repo.git', 'https://github.com/org/repo.git',
      'git@github.com:contributor/fork.git', ['https://github.com/contributor/fork.git']],
    ['contributor/fork', 'https://github.com/org/repo.git',
      'git@github.com:org/repo.git\nssh://git@github.com:443/org/repo.git\n',
      'https://github.com/contributor/fork.git',
      ['git@github.com:contributor/fork.git', 'ssh://git@github.com:443/contributor/fork.git']],
    ['contributor/fork', 'https://github.com/org/repo.git',
      'https://github.com/contributor/fork.git\r\ngit@github.com:org/repo.git\r\n',
      'https://github.com/contributor/fork.git',
      ['https://github.com/contributor/fork.git', 'git@github.com:contributor/fork.git']],
  ] as const)('resolves fetch and every configured push URL independently for %s with %s and %s', async (
    headRepository, originUrl, pushUrlOutput, expectedFetchUrl, expectedPushUrls,
  ) => {
    queueCacciaPullRequestDetails(`git@github.com:${headRepository}.git`, originUrl, pushUrlOutput);

    await expect(fetchCacciaPullRequestDetails(7, '/project')).resolves.toMatchObject({
      headRepositoryUrl: expectedFetchUrl,
      headRepositoryPushUrls: expectedPushUrls,
    });
    expect(execFile.mock.calls[3]?.[1]).toEqual(['remote', 'get-url', '--push', '--all', 'origin']);
  });

  it.each([
    '',
    'https://github.com/other/unrelated.git',
    'git@example.test:org/repo.git',
    'file:///tmp/org/repo.git',
    'https://github.com/org/repo.git?target=other',
    'git@github.com:org/repo.git\nhttps://github.com/other/unrelated.git',
    'git@github.com:org/repo.git\n\nhttps://github.com/org/repo.git',
  ])('rejects invalid or unrelated push targets %s without returning clone metadata', async (pushUrlOutput) => {
    queueCacciaPullRequestDetails('git@github.com:contributor/fork.git', 'https://github.com/org/repo.git', pushUrlOutput);

    await expect(fetchCacciaPullRequestDetails(7, '/project')).rejects.toThrow();
    expect(execFile).toHaveBeenCalledTimes(4);
  });

  it('propagates failure to read push URLs without using the fetch URL for push', async () => {
    const failure = new Error('push URLs unavailable');
    queueCacciaPullRequestDetails('git@github.com:contributor/fork.git', 'https://github.com/org/repo.git', failure);

    await expect(fetchCacciaPullRequestDetails(7, '/project')).rejects.toBe(failure);
    expect(execFile).toHaveBeenCalledTimes(4);
  });

  it.each([
    'https://github.com/other/unrelated.git',
    'https://gitlab.com/org/repo.git',
    'https://github.com.example.test/org/repo.git',
    'git@example.test:org/repo.git',
    'file:///tmp/org/repo.git',
    '/tmp/org/repo.git',
    'http://github.com/org/repo.git',
    'https://github.com/org/repo.git?target=other',
    'https://github.com/org/repo.git#other',
    'https://github.com/org/nested/repo.git',
    'https://github.com/org/repo.git\nhttps://github.com/other/repo.git',
    '',
  ])('rejects an unrelated or invalid origin %s before returning a push target', async (originUrl) => {
    queueCacciaPullRequestDetails('git@github.com:contributor/fork.git', originUrl, originUrl);

    await expect(fetchCacciaPullRequestDetails(7, '/project')).rejects.toThrow();

    expect(execFile).toHaveBeenCalledTimes(3);
  });

  it.each([
    'https://github.com/contributor/fork.git',
    'git@example.test:contributor/fork.git',
    'git@github.com:contributor/nested/fork.git',
    'git@github.com:contributor/..git',
    'git@github.com:contributor/../fork.git',
  ])('rejects invalid head metadata %s before returning a push target', async (headRepositorySshUrl) => {
    queueCacciaPullRequestDetails(headRepositorySshUrl, 'https://github.com/org/repo.git', 'https://github.com/org/repo.git');

    await expect(fetchCacciaPullRequestDetails(7, '/project')).rejects.toThrow();
  });

  it('propagates failure to read the configured origin without selecting another transport', async () => {
    const failure = new Error('origin unavailable');
    queueCacciaPullRequestDetails('git@github.com:contributor/fork.git', failure, 'https://github.com/org/repo.git');

    await expect(fetchCacciaPullRequestDetails(7, '/project')).rejects.toBe(failure);
    expect(execFile).toHaveBeenCalledTimes(3);
  });

  it('reads the current Caccia PR head with an abortable, bounded locator request', async () => {
    const abortController = new AbortController();
    const deadlineAt = Date.now() + 30_000;
    queueAsyncGhResponses({
      url: 'https://github.com/org/repo/pull/7',
      headRefOid: 'head-7',
    });

    await expect(fetchCacciaPullRequestHeadSha(7, '/project', abortController.signal, deadlineAt))
      .resolves.toBe('head-7');

    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[0]?.[1]).toEqual(['pr', 'view', '7', '--json', 'url,headRefOid']);
    expect(execFile.mock.calls[0]?.[2]).toMatchObject({
      signal: abortController.signal,
      killSignal: 'SIGKILL',
      timeout: expect.any(Number),
    });
    expect(execFile.mock.calls[0]?.[2].timeout).toBeGreaterThan(0);
    expect(execFile.mock.calls[0]?.[2].timeout).toBeLessThanOrEqual(30_000);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('does not treat a dismissed CodeRabbit review as a completed review', async () => {
    queueAsyncGhResponses(
      {
        url: 'https://github.com/org/repo/pull/7',
        headRefOid: 'head-7',
      },
      {
        data: {
          repository: {
            pullRequest: {
              reviews: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{
                  author: { login: 'coderabbitai' },
                  state: 'DISMISSED',
                  submittedAt: '2026-09-25T18:00:00Z',
                  commit: { oid: 'head-7' },
                }],
              },
            },
          },
        },
      },
      {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        },
      },
      {
        data: {
          repository: {
            pullRequest: {
              comments: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        },
      },
      { statuses: [] },
    );

    await expect(fetchCodeRabbitReviewStatus(7, '/project')).resolves.toEqual({
      headSha: 'head-7',
      hasCodeRabbitPost: false,
      hasCodeRabbitReviewActivity: true,
      reviewedHeadShas: [],
    });
  });
});
