/**
 * Tests for gitlab/issue module
 *
 * Tests checkGlabCli, fetchIssue, and createIssue via execFileSync mocking.
 * Mirrors the testing pattern from github-pr.test.ts.
 *
 * AI-AP-002: fetchIssue now fetches notes via separate `glab api` call
 * with pagination, instead of relying on `glab issue view` JSON output.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockExecFileSync, mockLogError } = vi.hoisted(() => ({
  mockExecFileSync: vi.fn(),
  mockLogError: vi.fn(),
}));
vi.mock('node:child_process', () => ({
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    error: mockLogError,
  }),
  getErrorMessage: (e: unknown) => String(e),
}));

import { closeIssue, commentOnIssue, fetchIssue, listOpenIssues, createIssue } from '../infra/gitlab/issue.js';
import { AsyncCommand } from '../infra/daemon/command.js';
import { GitLabProvider } from '../infra/gitlab/GitLabProvider.js';
import { parseRemoteRepositoryUrl } from '../infra/git/detect.js';

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function gitlabIssueApiResponse(body: object) {
  return { code: 0, signal: null, stdout: Buffer.from(JSON.stringify(body)), stderr: Buffer.alloc(0), truncated: false };
}

it.each([undefined, 'https://other.example.test:8443', 'https://gitlab.example.test:8443'])('checks the GitLab token host %s before an Issue API request', async (configuredHost) => {
  vi.stubEnv('GITLAB_HOST', undefined);
  vi.stubEnv('GL_HOST', undefined);
  vi.stubEnv('GITLAB_URI', configuredHost);
  vi.stubEnv('GITLAB_TOKEN', 'fixture-gitlab-token');
  const host = 'gitlab.example.test:8443';
  const url = `https://${host}/group/sub/target`;
  const run = vi.spyOn(AsyncCommand.prototype, 'run').mockResolvedValueOnce(gitlabIssueApiResponse({ id: 21,
    path_with_namespace: 'group/sub/target', web_url: url, issues_enabled: true }));
  const preparation = new GitLabProvider().prepareTrackingIssue(parseRemoteRepositoryUrl(url)!, '/checkout', new AbortController().signal);
  if (configuredHost !== `https://${host}`) {
    await expect(preparation).rejects.toThrow('tracking Issue host');
    expect(run).not.toHaveBeenCalled();
    return;
  }
  await expect(preparation).resolves.toMatchObject({ create: expect.any(Function) });
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[0].args).toContain(host);
  expect(run.mock.calls[0]?.[0].env?.GITLAB_TOKEN).toBe('fixture-gitlab-token');
});

it('uses a verified GitLab project ID to create the tracking Issue', async () => {
  const run = vi.spyOn(AsyncCommand.prototype, 'run')
    .mockResolvedValueOnce(gitlabIssueApiResponse({ id: 21, path_with_namespace: 'group/sub/target',
      web_url: 'https://gitlab.com/group/sub/target', issues_enabled: true }))
    .mockResolvedValueOnce(gitlabIssueApiResponse({ project_id: 21, iid: 42, web_url: 'https://gitlab.com/group/sub/target/-/issues/42' }));
  const prepared = await new GitLabProvider().prepareTrackingIssue(parseRemoteRepositoryUrl('git@gitlab.com:group/sub/target.git')!,
    '/checkout', new AbortController().signal);
  expect(await prepared.create({ title: 'Approved objective', body: 'Approved criteria\n/close' })).toEqual({
    number: 42, url: 'https://gitlab.com/group/sub/target/-/issues/42',
  });
  expect(run.mock.calls.map(([request]) => request.args)).toEqual([
    ['api', 'projects/group%2Fsub%2Ftarget', '--hostname', 'gitlab.com'],
    ['api', 'projects/21/issues', '--hostname', 'gitlab.com', '--method', 'POST', '--input', '-',
      '--header', 'Content-Type: application/json'],
  ]);
  expect(JSON.parse(run.mock.calls[1]![0].input!)).toEqual({ title: 'Approved objective', description: 'Approved criteria\n\\/close' });
});

it('rejects a moved GitLab project before issuing a create request', async () => {
  const run = vi.spyOn(AsyncCommand.prototype, 'run')
    .mockResolvedValueOnce(gitlabIssueApiResponse({ id: 21, path_with_namespace: 'group/sub/renamed',
      web_url: 'https://gitlab.com/group/sub/renamed', issues_enabled: true }));
  await expect(new GitLabProvider().prepareTrackingIssue(parseRemoteRepositoryUrl('git@gitlab.com:group/sub/target.git')!,
    '/checkout', new AbortController().signal)).rejects.toThrow('could not be verified');
  expect(run).toHaveBeenCalledOnce();
});

function withGlabApiResponse(body: unknown, nextPath?: string): string {
  const headers = [
    'HTTP/2 200 OK',
    'content-type: application/json',
    ...(nextPath ? [`link: <https://gitlab.example.com/api/v4/${nextPath}>; rel="next"`] : []),
  ];
  return `${headers.join('\n')}\n\n${JSON.stringify(body)}`;
}

function getApiPath(call: unknown[]): string {
  const args = call[1] as string[];
  return args[2] as string;
}

function getMockCall(index: number): unknown[] {
  const call = mockExecFileSync.mock.calls[index];
  if (call === undefined) {
    throw new Error(`Expected mock call at index ${index}`);
  }
  return call;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('fetchIssue', () => {
  it('glab issue view と glab api notes を統合して Issue 型にマッピングする', () => {
    // Given: glab issue view returns issue metadata (without notes)
    const glabIssueResponse = {
      iid: 42,
      title: 'Test issue',
      description: 'Issue body text',
      labels: ['bug', 'urgent'],
    };
    // glab api returns notes separately
    const notesResponse = [
      { author: { username: 'user1' }, body: 'I can reproduce this.', system: false },
      { author: { username: 'user2' }, body: 'Fixed in MR !7.', system: false },
    ];
    mockExecFileSync
      .mockReturnValueOnce(JSON.stringify(glabIssueResponse)) // glab issue view
      .mockReturnValueOnce(JSON.stringify(notesResponse)); // glab api notes

    // When
    const result = fetchIssue(42, '/project');

    // Then
    expect(result).toEqual({
      number: 42,
      title: 'Test issue',
      body: 'Issue body text',
      labels: ['bug', 'urgent'],
      comments: [
        { author: 'user1', body: 'I can reproduce this.' },
        { author: 'user2', body: 'Fixed in MR !7.' },
      ],
    });
  });

  it('glab issue view を正しい引数で呼び出す', () => {
    // Given
    const glabIssueResponse = {
      iid: 10,
      title: 'Title',
      description: '',
      labels: [],
    };
    mockExecFileSync
      .mockReturnValueOnce(JSON.stringify(glabIssueResponse))
      .mockReturnValueOnce(JSON.stringify([])); // empty notes

    // When
    fetchIssue(10, '/project');

    // Then
    const call = getMockCall(0);
    expect(call[0]).toBe('glab');
    expect(call[1]).toContain('issue');
    expect(call[1]).toContain('view');
    expect(call[1]).toContain('10');
  });

  it('glab api で notes エンドポイントを呼び出す', () => {
    // Given
    const glabIssueResponse = {
      iid: 10,
      title: 'Title',
      description: '',
      labels: [],
    };
    mockExecFileSync
      .mockReturnValueOnce(JSON.stringify(glabIssueResponse))
      .mockReturnValueOnce(JSON.stringify([]));

    // When
    fetchIssue(10, '/project');

    // Then: second call should be glab api for notes
    const notesCall = getMockCall(1);
    expect(notesCall[0]).toBe('glab');
    const notesArgs = notesCall[1];
    if (!Array.isArray(notesArgs)) {
      throw new Error('Expected glab notes call arguments');
    }
    expect(notesArgs[0]).toBe('api');
    const apiPath = getApiPath(notesCall);
    expect(apiPath).toContain('issues/10/notes');
    expect(apiPath).toContain('per_page=100');
  });

  it('description が null の場合は空文字にマッピングする', () => {
    // Given
    const glabIssueResponse = {
      iid: 5,
      title: 'No body',
      description: null,
      labels: [],
    };
    mockExecFileSync
      .mockReturnValueOnce(JSON.stringify(glabIssueResponse))
      .mockReturnValueOnce(JSON.stringify([]));

    // When
    const result = fetchIssue(5, '/project');

    // Then
    expect(result.body).toBe('');
  });

  it('system ノートはスキップする', () => {
    // Given
    const glabIssueResponse = {
      iid: 7,
      title: 'Issue with system notes',
      description: 'Body',
      labels: [],
    };
    const notesResponse = [
      { author: { username: 'bot' }, body: 'changed the description', system: true },
      { author: { username: 'user1' }, body: 'Actual comment', system: false },
      { author: { username: 'bot' }, body: 'added label ~bug', system: true },
    ];
    mockExecFileSync
      .mockReturnValueOnce(JSON.stringify(glabIssueResponse))
      .mockReturnValueOnce(JSON.stringify(notesResponse));

    // When
    const result = fetchIssue(7, '/project');

    // Then
    expect(result.comments).toEqual([
      { author: 'user1', body: 'Actual comment' },
    ]);
  });

  it('glab CLI がエラーの場合は例外を投げる', () => {
    // Given
    mockExecFileSync.mockImplementation(() => { throw new Error('glab: issue not found'); });

    // When / Then
    expect(() => fetchIssue(999, '/project')).toThrow();
  });

  it('glab issue view が不正な JSON を返した場合は明確なエラーメッセージをスローする', () => {
    // Given
    mockExecFileSync.mockReturnValue('<html>500 Internal Server Error</html>');

    // When / Then
    expect(() => fetchIssue(42, '/project')).toThrow('glab returned invalid JSON');
  });

  it('notes API が不正な JSON を返した場合は明確なエラーメッセージをスローする', () => {
    // Given
    const glabIssueResponse = {
      iid: 42,
      title: 'Title',
      description: '',
      labels: [],
    };
    mockExecFileSync
      .mockReturnValueOnce(JSON.stringify(glabIssueResponse))
      .mockReturnValueOnce('invalid json');

    // When / Then
    expect(() => fetchIssue(42, '/project')).toThrow('glab returned invalid JSON');
  });

  it('notes が空の場合は空配列を返す', () => {
    // Given
    const glabIssueResponse = {
      iid: 3,
      title: 'No comments',
      description: 'Body',
      labels: [],
    };
    mockExecFileSync
      .mockReturnValueOnce(JSON.stringify(glabIssueResponse))
      .mockReturnValueOnce(JSON.stringify([]));

    // When
    const result = fetchIssue(3, '/project');

    // Then
    expect(result.comments).toEqual([]);
  });

  it('notes が100件ちょうどの場合は次ページを取得する（ページネーション）', () => {
    // Given
    const glabIssueResponse = {
      iid: 50,
      title: 'Many notes',
      description: 'Body',
      labels: [],
    };
    const firstPageNotes = Array.from({ length: 100 }, (_, i) => ({
      author: { username: `user${i}` },
      body: `Note ${i + 1}`,
      system: false,
    }));
    const secondPageNotes = [
      { author: { username: 'user100' }, body: 'Note 101', system: false },
    ];
    mockExecFileSync
      .mockReturnValueOnce(JSON.stringify(glabIssueResponse))
      .mockReturnValueOnce(withGlabApiResponse(
        firstPageNotes,
        'projects/1/issues/50/notes?per_page=100&page=2',
      ))
      .mockReturnValueOnce(withGlabApiResponse(secondPageNotes));

    // When
    const result = fetchIssue(50, '/project');

    // Then
    expect(result.comments).toHaveLength(101);
    expect(result.comments[0]).toEqual({ author: 'user0', body: 'Note 1' });
    expect(result.comments[100]).toEqual({ author: 'user100', body: 'Note 101' });
  });

  it('notes のページネーションで page パラメータが正しく増加する', () => {
    // Given
    const glabIssueResponse = {
      iid: 50,
      title: 'Paginated',
      description: '',
      labels: [],
    };
    const firstPage = Array.from({ length: 100 }, (_, i) => ({
      author: { username: 'user' },
      body: `Note ${i}`,
      system: false,
    }));
    const secondPage = [
      { author: { username: 'user' }, body: 'Last note', system: false },
    ];
    mockExecFileSync
      .mockReturnValueOnce(JSON.stringify(glabIssueResponse))
      .mockReturnValueOnce(withGlabApiResponse(
        firstPage,
        'projects/1/issues/50/notes?per_page=100&page=2',
      ))
      .mockReturnValueOnce(withGlabApiResponse(secondPage));

    // When
    fetchIssue(50, '/project');

    // Then: verify page=1 and page=2
    const notesCall1 = getMockCall(1);
    const apiPath1 = getApiPath(notesCall1);
    expect(apiPath1).toContain('page=1');

    const notesCall2 = getMockCall(2);
    const apiPath2 = getApiPath(notesCall2);
    expect(apiPath2).toContain('page=2');
  });

  it('notes が100件未満の場合は追加ページを取得しない', () => {
    // Given
    const glabIssueResponse = {
      iid: 51,
      title: 'Few notes',
      description: '',
      labels: [],
    };
    const notes = Array.from({ length: 50 }, (_, i) => ({
      author: { username: 'user' },
      body: `Note ${i}`,
      system: false,
    }));
    mockExecFileSync
      .mockReturnValueOnce(JSON.stringify(glabIssueResponse))
      .mockReturnValueOnce(JSON.stringify(notes));

    // When
    fetchIssue(51, '/project');

    // Then: only 2 calls (issue view + 1 page of notes)
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
  });

  it('cwd を glab issue view の execFileSync に渡す', () => {
    // Given
    const glabIssueResponse = {
      iid: 10,
      title: 'Title',
      description: '',
      labels: [],
    };
    mockExecFileSync
      .mockReturnValueOnce(JSON.stringify(glabIssueResponse))
      .mockReturnValueOnce(JSON.stringify([]));

    // When
    fetchIssue(10, '/worktree/clone');

    // Then: glab issue view に cwd が渡される
    const issueViewCall = getMockCall(0);
    expect(issueViewCall[2]).toHaveProperty('cwd', '/worktree/clone');
  });

  it('cwd を fetchAllPages（notes 取得）にも伝搬する', () => {
    // Given
    const glabIssueResponse = {
      iid: 10,
      title: 'Title',
      description: '',
      labels: [],
    };
    mockExecFileSync
      .mockReturnValueOnce(JSON.stringify(glabIssueResponse))
      .mockReturnValueOnce(JSON.stringify([]));

    // When
    fetchIssue(10, '/worktree/clone');

    // Then: glab api（notes）にも cwd が渡される
    const notesCall = getMockCall(1);
    expect(notesCall[2]).toHaveProperty('cwd', '/worktree/clone');
  });
});

describe('listOpenIssues', () => {
  it('open issue list エンドポイントを複数ページ取得し iid と updated_at をマッピングする', () => {
    mockExecFileSync
      .mockReturnValueOnce(withGlabApiResponse(
        [
          { iid: 586, title: 'Repo issue', labels: ['takt-managed'], updated_at: '2026-04-20T12:00:00Z' },
          { iid: 587, title: 'Second issue', labels: ['bug'], updated_at: '2026-04-21T08:00:00Z' },
        ],
        'projects/1/issues?state=opened&per_page=100&page=2',
      ))
      .mockReturnValueOnce(withGlabApiResponse([
        { iid: 588, title: 'Last issue', labels: ['automation'], updated_at: '2026-04-22T09:30:00Z' },
      ]));

    const result = listOpenIssues('/project');

    expect(mockExecFileSync).toHaveBeenNthCalledWith(
      1,
      'glab',
      ['api', '--include', 'projects/:id/issues?state=opened&per_page=100&page=1'],
      expect.objectContaining({ cwd: '/project', encoding: 'utf-8' }),
    );
    expect(mockExecFileSync).toHaveBeenNthCalledWith(
      2,
      'glab',
      ['api', '--include', 'projects/1/issues?state=opened&per_page=100&page=2'],
      expect.objectContaining({ cwd: '/project', encoding: 'utf-8' }),
    );
    expect(result).toEqual([
      { number: 586, title: 'Repo issue', labels: ['takt-managed'], updated_at: '2026-04-20T12:00:00Z' },
      { number: 587, title: 'Second issue', labels: ['bug'], updated_at: '2026-04-21T08:00:00Z' },
      { number: 588, title: 'Last issue', labels: ['automation'], updated_at: '2026-04-22T09:30:00Z' },
    ]);
  });

  it('open issue が1ページ未満なら追加ページを取得しない', () => {
    mockExecFileSync.mockReturnValueOnce(withGlabApiResponse([
      { iid: 586, title: 'Repo issue', labels: ['takt-managed'], updated_at: '2026-04-20T12:00:00Z' },
    ]));

    const result = listOpenIssues('/project');

    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    expect(result).toEqual([
      { number: 586, title: 'Repo issue', labels: ['takt-managed'], updated_at: '2026-04-20T12:00:00Z' },
    ]);
  });
});

describe('createIssue', () => {
  it('成功時は success: true と URL を返す', () => {
    // Given: getRemoteHostname (git remote), checkGlabCli (glab auth), then createIssue
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n') // git remote get-url origin
      .mockReturnValueOnce('') // glab auth status
      .mockReturnValueOnce('https://gitlab.com/org/repo/-/issues/1\n');

    // When
    const result = createIssue({ title: 'New issue', body: 'Description' }, '/my/project');

    // Then
    expect(result).toEqual({
      success: true,
      issueNumber: 1,
      url: 'https://gitlab.com/org/repo/-/issues/1',
    });
  });

  it('--description オプションで body を渡す（--body ではない）', () => {
    // Given
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n') // git remote get-url origin
      .mockReturnValueOnce('') // glab auth status
      .mockReturnValueOnce('https://gitlab.com/org/repo/-/issues/2\n');

    // When
    createIssue({ title: 'Title', body: 'Body text' }, '/my/project');

    // Then
    const createCall = getMockCall(2);
    expect(createCall[1]).toContain('--description');
    expect(createCall[1]).not.toContain('--body');
  });

  it('ラベル付きの場合 --label オプションを使う', () => {
    // Given
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n') // git remote get-url origin
      .mockReturnValueOnce('') // glab auth status
      .mockReturnValueOnce('https://gitlab.com/org/repo/-/issues/3\n');

    // When
    createIssue({ title: 'Bug', body: 'Details', labels: ['bug', 'urgent'] }, '/my/project');

    // Then
    const createCall = getMockCall(2);
    expect(createCall[1]).toContain('--label');
  });

  it('glab CLI が利用不可の場合は success: false を返す', () => {
    // Given
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n') // git remote get-url origin
      .mockImplementationOnce(() => { throw new Error('not logged in'); })
      .mockImplementationOnce(() => { throw new Error('command not found'); });

    // When
    const result = createIssue({ title: 'Title', body: 'Body' }, '/my/project');

    // Then
    expect(result.success).toBe(false);
    if (result.success !== false) {
      throw new Error('Expected createIssue to return a failure result');
    }
    expect(result.error).toBeDefined();
  });

  it('glab issue create が失敗した場合は success: false を返す', () => {
    // Given
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n') // git remote get-url origin
      .mockReturnValueOnce('') // glab auth status
      .mockImplementationOnce(() => { throw new Error('API error'); });

    // When
    const result = createIssue({ title: 'Title', body: 'Body' }, '/my/project');

    // Then
    expect(result.success).toBe(false);
    if (result.success !== false) {
      throw new Error('Expected createIssue to return a failure result');
    }
    expect(result.error).toBeDefined();
  });

  it('glab issue create が数値で終わらない URL を返した場合は success: false を返す', () => {
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
      .mockReturnValueOnce('')
      .mockReturnValueOnce('https://gitlab.com/org/repo/-/issues/not-a-number\n');

    const result = createIssue({ title: 'Title', body: 'Body' }, '/my/project');

    expect(result).toEqual({
      success: false,
      issueCreated: true,
      url: 'https://gitlab.com/org/repo/-/issues/not-a-number',
      error: 'Failed to extract issue number from created issue URL',
    });
    expect(mockLogError).toHaveBeenCalledWith(
      expect.any(String),
      {
        error: 'Error: Issue URL must end with a positive issue number',
        url: 'https://gitlab.com/org/repo/-/issues/not-a-number',
      },
    );
  });

  it('glab issue create が trailing slash 付き URL を返した場合は success: false を返す', () => {
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
      .mockReturnValueOnce('')
      .mockReturnValueOnce('https://gitlab.com/org/repo/-/issues/42/\n');

    const result = createIssue({ title: 'Title', body: 'Body' }, '/my/project');

    expect(result).toEqual({
      success: false,
      issueCreated: true,
      url: 'https://gitlab.com/org/repo/-/issues/42/',
      error: 'Failed to extract issue number from created issue URL',
    });
  });

  it('cwd を checkGlabCli に転送する', () => {
    // Given
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n') // git remote get-url origin
      .mockReturnValueOnce('') // glab auth status
      .mockReturnValueOnce('https://gitlab.com/org/repo/-/issues/5\n');

    // When
    createIssue({ title: 'Test', body: 'Body' }, '/specific/dir');

    // Then: first call is getRemoteHostname which receives cwd via execFileSync options
    const remoteCall = getMockCall(0);
    expect(remoteCall[2]).toHaveProperty('cwd', '/specific/dir');

    // Then: third call is glab issue create which also receives cwd
    const createCall = getMockCall(2);
    expect(createCall[2]).toHaveProperty('cwd', '/specific/dir');
  });
});

describe('closeIssue', () => {
  it('成功時は issue note を追加してから issue close を実行する', () => {
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
      .mockReturnValueOnce('')
      .mockReturnValueOnce('')
      .mockReturnValueOnce('');

    const result = closeIssue(938, 'Compensation comment', '/my/project');

    expect(result).toEqual({ success: true, commentCreated: true });
    expect(mockExecFileSync).toHaveBeenNthCalledWith(
      3,
      'glab',
      ['issue', 'note', '938', '--message', 'Compensation comment'],
      expect.objectContaining({ cwd: '/my/project' }),
    );
    expect(mockExecFileSync).toHaveBeenNthCalledWith(
      4,
      'glab',
      ['issue', 'close', '938'],
      expect.objectContaining({ cwd: '/my/project' }),
    );
  });

  it('glab CLI が利用不可の場合は issue note と close を実行しない', () => {
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
      .mockImplementationOnce(() => { throw new Error('not logged in'); })
      .mockImplementationOnce(() => { throw new Error('command not found'); });

    const result = closeIssue(938, 'Compensation comment', '/my/project');

    expect(result.success).toBe(false);
    if (result.success !== false) {
      throw new Error('Expected closeIssue to return a failure result');
    }
    expect(result.error).toBeDefined();
    expect(mockExecFileSync).toHaveBeenCalledTimes(3);
  });

  it('glab issue note が失敗した場合は success: false を返す', () => {
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw new Error('note failed'); });

    const result = closeIssue(938, 'Compensation comment', '/my/project');

    expect(result.success).toBe(false);
    if (result.success !== false) {
      throw new Error('Expected closeIssue to return a failure result');
    }
    expect(result.commentCreated).toBe(false);
    expect(result.error).toBeDefined();
    expect(mockExecFileSync).toHaveBeenCalledTimes(3);
  });

  it('glab issue close が失敗した場合は note 作成済みの partial result を返す', () => {
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
      .mockReturnValueOnce('')
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw new Error('close failed'); });

    const result = closeIssue(938, 'Compensation comment', '/my/project');

    expect(result.success).toBe(false);
    if (result.success !== false) {
      throw new Error('Expected closeIssue to return a failure result');
    }
    expect(result.commentCreated).toBe(true);
    expect(result.error).toBeDefined();
    expect(mockExecFileSync).toHaveBeenCalledTimes(4);
  });

  it('cwd を checkGlabCli と issue note / close に伝搬する', () => {
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
      .mockReturnValueOnce('')
      .mockReturnValueOnce('')
      .mockReturnValueOnce('');

    closeIssue(938, 'Compensation comment', '/specific/dir');

    for (const call of mockExecFileSync.mock.calls) {
      expect(call[2]).toHaveProperty('cwd', '/specific/dir');
    }
  });
});

describe('commentOnIssue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFileSync.mockReset();
  });

  it('glab api にIssue IID・短い本文・cwdを渡して新規コメントを投稿する', () => {
    const body = 'Created an execution issue: #999 (https://example.com/issues/999)';
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
      .mockReturnValueOnce('')
      .mockReturnValueOnce('')
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
      .mockReturnValueOnce('')
      .mockReturnValueOnce('');

    const firstResult = commentOnIssue(999, body, '/project');
    const secondResult = commentOnIssue(999, body, '/project');

    expect(firstResult).toEqual({ success: true });
    expect(secondResult).toEqual({ success: true });
    const commentCalls = mockExecFileSync.mock.calls.filter(([command, args]) =>
      command === 'glab' && Array.isArray(args) && args[0] === 'api' && args[1] === 'projects/:id/issues/999/notes');
    expect(commentCalls).toHaveLength(2);
    for (const call of commentCalls) {
      expect(call[1]).toEqual([
        'api',
        'projects/:id/issues/999/notes',
        '--method',
        'POST',
        '--field',
        'body=@-',
      ]);
      expect(call[2]).toEqual(expect.objectContaining({ cwd: '/project', input: body }));
      expect(JSON.stringify(call[1])).not.toContain(body);
    }
  });

  it('コメント投稿コマンドの失敗理由を返し、再試行しない', () => {
    const body = 'secret task instructions';
    const error = Object.assign(new Error(`Command failed: ${body}`), {
      stderr: 'permission denied',
    });
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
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
    const commentCalls = mockExecFileSync.mock.calls.filter(([command, args]) =>
      command === 'glab' && Array.isArray(args) && args[0] === 'api' && args[1] === 'projects/:id/issues/999/notes');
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
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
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
    { label: '改行を含むネットワーク', body: 'private note', stderr: 'connection\nrefused: gitlab.com', expected: 'network error' },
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
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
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
    mockExecFileSync.mockImplementation((command: unknown, args: unknown[]) => {
      if (command === 'git') {
        return 'https://gitlab.com/org/repo.git\n';
      }
      if (command === 'glab' && args[0] === 'api') {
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
    mockExecFileSync.mockImplementation((command: unknown, args: unknown[]) => {
      if (command === 'git') {
        return 'https://gitlab.com/org/repo.git\n';
      }
      if (command === 'glab' && args[0] === 'api') {
        throw error;
      }
      return '';
    });

    expect(commentOnIssue(999, '', '/project')).toEqual({
      success: false,
      error: 'permission denied',
    });
  });

  it('glab CLIが利用できない場合はコメントを投稿しない', () => {
    mockExecFileSync
      .mockReturnValueOnce('https://gitlab.com/org/repo.git\n')
      .mockImplementationOnce(() => { throw new Error('not authenticated'); })
      .mockReturnValueOnce('glab version 1');

    const result = commentOnIssue(999, 'comment', '/project');

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('not authenticated') });
    const commentCalls = mockExecFileSync.mock.calls.filter(([command, args]) =>
      command === 'glab' && Array.isArray(args) && args[0] === 'api' && args[1] === 'projects/:id/issues/999/notes');
    expect(commentCalls).toHaveLength(0);
  });
});
