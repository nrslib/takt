/**
 * Tests for postExecution.ts
 *
 * Verifies branching logic: existing PR → comment, no PR → create.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildPrBody as buildActualPrBody, TAKT_MANAGED_PR_MARKER } from '../infra/git/format.js';
import type { Issue } from '../infra/git/index.js';
import { GoalAbortedError } from '../features/tasks/execute/goalAbortMonitor.js';

const {
  mockAutoCommitAndPush,
  mockPushBranch,
  mockFindExistingPr,
  mockCommentOnPr,
  mockCreatePullRequest,
  mockBuildPrBody,
  mockBuildTaktManagedPrOptions,
  mockCreatePullRequestSafely,
  mockStripTaktManagedPrMarker,
  mockReadPrivateFileState,
  mockWritePrivateFile,
  mockRunCaccia,
  mockRunLinkedMergeSafely,
  mockSavePublishedPrSummary,
} =
  vi.hoisted(() => ({
    mockAutoCommitAndPush: vi.fn(),
    mockPushBranch: vi.fn(),
    mockFindExistingPr: vi.fn(),
    mockCommentOnPr: vi.fn(),
    mockCreatePullRequest: vi.fn(),
    mockBuildPrBody: vi.fn<(...args: Parameters<typeof buildActualPrBody>) => string>(() => 'pr-body'),
    mockBuildTaktManagedPrOptions: vi.fn((body: string) => ({
      body: `${body}\n\n<!-- takt:managed -->`,
    })),
    mockCreatePullRequestSafely: vi.fn(),
    mockReadPrivateFileState: vi.fn(),
    mockWritePrivateFile: vi.fn(),
    mockRunCaccia: vi.fn(),
    mockRunLinkedMergeSafely: vi.fn(),
    mockSavePublishedPrSummary: vi.fn(),
    mockStripTaktManagedPrMarker: vi.fn((body: string) => body
      .split('<!-- takt:managed -->')
      .join('')
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd()),
  }));

vi.mock('../infra/pr-summary/service.js', async (original) => ({
  ...await original<typeof import('../infra/pr-summary/service.js')>(),
  savePublishedPrSummary: mockSavePublishedPrSummary,
}));

vi.mock('../shared/utils/private-file.js', () => ({
  readPrivateFileState: (...args: unknown[]) => mockReadPrivateFileState(...args),
  writePrivateFile: (...args: unknown[]) => mockWritePrivateFile(...args),
}));

vi.mock('../features/caccia/index.js', async (original) => ({
  ...await original<typeof import('../features/caccia/index.js')>(),
  runCaccia: (...args: unknown[]) => mockRunCaccia(...args),
}));

vi.mock('../features/merge/index.js', async (original) => ({
  ...await original<typeof import('../features/merge/index.js')>(),
  runLinkedMergeSafely: (...args: unknown[]) => mockRunLinkedMergeSafely(...args),
}));

vi.mock('../infra/config/index.js', async (original) => ({
  ...await original<typeof import('../infra/config/index.js')>(),
  resolveConfigValue: (_cwd: string, key: string) => key === 'caccia' ? { enabled: false } : undefined,
}));

vi.mock('../infra/task/index.js', () => ({
  autoCommitAndPush: (...args: unknown[]) => mockAutoCommitAndPush(...args),
}));

vi.mock('../infra/task/git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../infra/task/git.js')>();
  return {
    ...actual,
    pushBranch: (...args: unknown[]) => mockPushBranch(...args),
  };
});
vi.mock('../infra/git/index.js', () => ({
  getGitProvider: () => ({
    findExistingPr: (...args: unknown[]) => mockFindExistingPr(...args),
    commentOnPr: (...args: unknown[]) => mockCommentOnPr(...args),
    createPullRequest: (...args: unknown[]) => mockCreatePullRequest(...args),
  }),
  buildPrBody: (...args: unknown[]) => Reflect.apply(mockBuildPrBody, undefined, args),
  buildTaktManagedPrOptions: (...args: unknown[]) => mockBuildTaktManagedPrOptions(...args as [string]),
  stripTaktManagedPrMarker: (...args: unknown[]) => mockStripTaktManagedPrMarker(...args as [string]),
  createPullRequestSafely: (...args: unknown[]) => mockCreatePullRequestSafely(...args),
}));

vi.mock('../shared/ui/index.js', () => ({
  info: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import {
  commentLoopAnalysisReportOnPr,
  postExecutionFlow,
  type PostExecutionOptions,
} from '../features/tasks/execute/postExecution.js';
import { error, info, success } from '../shared/ui/index.js';

const MOCK_NFF_DIAGNOSTIC_TAIL =
  'Push rejected (non-fast-forward): remote is ahead; resync or recreate worktree; stale local branch may apply.';

const baseOptions = {
  execCwd: '/clone',
  projectCwd: '/project',
  task: 'Fix the bug',
  branch: 'task/fix-the-bug',
  baseBranch: 'main',
  shouldCreatePr: true,
  draftPr: false,
  workflowIdentifier: 'default',
  workflowHasCaccia: false,
};

const mockInfo = vi.mocked(info);
const mockError = vi.mocked(error);
const mockSuccess = vi.mocked(success);

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('postExecutionFlow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRunCaccia.mockReset();
    mockRunLinkedMergeSafely.mockReset();
    mockAutoCommitAndPush.mockReturnValue({ success: true, commitHash: 'abc123', publishedHead: 'abc123'.padEnd(40, '0') });
    mockPushBranch.mockReturnValue(undefined);
    mockCommentOnPr.mockReturnValue({ success: true });
    mockCreatePullRequest.mockReturnValue({ success: true, url: 'https://github.com/org/repo/pull/1' });
    mockBuildTaktManagedPrOptions.mockImplementation((body: string) => ({
      body: `${body}\n\n<!-- takt:managed -->`,
    }));
    mockCreatePullRequestSafely.mockImplementation((provider, options, cwd) => {
      try {
        return provider.createPullRequest(options, cwd);
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });
  });

  it('既存PRがない場合は createPullRequest を呼ぶ', async () => {
    mockFindExistingPr.mockReturnValue(undefined);

    await postExecutionFlow(baseOptions);

    expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
    const [createOptions, createCwd] = mockCreatePullRequest.mock.calls[0] as [Record<string, unknown>, string];
    expect(createCwd).toBe('/project');
    expect(createOptions).toEqual(expect.objectContaining({
      body: 'pr-body',
    }));
    expect(mockCommentOnPr).not.toHaveBeenCalled();
    expect(mockBuildPrBody).toHaveBeenCalledWith(undefined, expect.any(String), undefined);
    expect(mockBuildTaktManagedPrOptions).not.toHaveBeenCalled();
  });

  it.each([false, true])('stops before publishing when the goal is aborted during commit (createPr=%s)', async (shouldCreatePr) => {
    const goalId = '550e8400-e29b-41d4-a716-446655440000';
    const controller = new AbortController();
    const reason = new GoalAbortedError(goalId);
    const committed = createDeferred();
    mockAutoCommitAndPush.mockImplementationOnce(async () => {
      await committed.promise;
      return { success: true, commitHash: 'abc123', publishedHead: 'abc123'.padEnd(40, '0') };
    });

    const execution = postExecutionFlow({
      ...baseOptions, goalId, shouldCreatePr, shouldPublishBranchToOrigin: true, abortSignal: controller.signal,
    });
    const rejected = expect(execution).rejects.toBe(reason);
    controller.abort(reason);
    committed.resolve();
    await rejected;

    expect(mockAutoCommitAndPush).toHaveBeenCalledExactlyOnceWith('/clone', baseOptions.task, '/project', baseOptions.branch);
    expect(mockPushBranch).not.toHaveBeenCalled();
    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCommentOnPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequestSafely).not.toHaveBeenCalled();
    expect(mockRunCaccia).not.toHaveBeenCalled();
    expect(mockRunLinkedMergeSafely).not.toHaveBeenCalled();
  });

  it.each([false, true])('stops before PR lookup when the goal is aborted during push (existingPr=%s)', async (existing) => {
    const goalId = '550e8400-e29b-41d4-a716-446655440000';
    const controller = new AbortController();
    const reason = new GoalAbortedError(goalId);
    mockFindExistingPr.mockReturnValue(existing ? { number: 1, url: 'https://github.com/org/repo/pull/1' } : undefined);
    mockPushBranch.mockImplementationOnce(() => controller.abort(reason));

    await expect(postExecutionFlow({ ...baseOptions, goalId, abortSignal: controller.signal })).rejects.toBe(reason);

    expect(mockPushBranch).toHaveBeenCalledExactlyOnceWith('/project', baseOptions.branch);
    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCommentOnPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequestSafely).not.toHaveBeenCalled();
  });

  it.each([false, true])('stops before PR mutation when the goal is aborted during lookup (existingPr=%s)', async (existing) => {
    const goalId = '550e8400-e29b-41d4-a716-446655440000';
    const controller = new AbortController();
    const reason = new GoalAbortedError(goalId);
    mockFindExistingPr.mockImplementationOnce(() => {
      controller.abort(reason);
      return existing ? { number: 1, url: 'https://github.com/org/repo/pull/1' } : undefined;
    });

    await expect(postExecutionFlow({ ...baseOptions, goalId, abortSignal: controller.signal })).rejects.toBe(reason);

    expect(mockPushBranch).toHaveBeenCalledExactlyOnceWith('/project', baseOptions.branch);
    expect(mockFindExistingPr).toHaveBeenCalledExactlyOnceWith(baseOptions.branch, '/project');
    expect(mockCommentOnPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequestSafely).not.toHaveBeenCalled();
  });

  it.each([
    { existing: true, goalId: '550e8400-e29b-41d4-a716-446655440000' },
    { existing: false, goalId: '550e8400-e29b-41d4-a716-446655440000' },
    { existing: true, goalId: undefined },
    { existing: false, goalId: undefined },
  ])('preserves linked merge ownership after successful PR handling: %j', async ({ existing, goalId }) => {
    const url = `https://github.com/org/repo/pull/${existing ? 42 : 1}`;
    mockFindExistingPr.mockReturnValue(existing ? { number: 42, url } : undefined);
    mockCreatePullRequest.mockReturnValue({ success: true, url });
    const options = { ...baseOptions, goalId };

    const result = await postExecutionFlow(options);

    expect(result).toEqual({ prUrl: url });
    expect(mockRunCaccia).not.toHaveBeenCalled();
    if (goalId !== undefined) {
      expect(mockRunLinkedMergeSafely).not.toHaveBeenCalled();
    } else {
      expect(mockRunLinkedMergeSafely).toHaveBeenCalledExactlyOnceWith('/project', url, undefined, expect.objectContaining({ outputMode: 'terminal' }), undefined);
    }
  });

  it('local taskの親名だけをlinked mergeへ引き継ぐ', async () => {
    await postExecutionFlow({ ...baseOptions, parentTaskName: 'task-local' });
    expect(mockRunLinkedMergeSafely).toHaveBeenCalledExactlyOnceWith('/project',
      'https://github.com/org/repo/pull/1', undefined,
      expect.objectContaining({ outputMode: 'terminal' }), 'task-local');
  });

  it('orderContent がある場合は buildPrBody に渡して新規PR本文を構築する', async () => {
    mockFindExistingPr.mockReturnValue(undefined);

    await postExecutionFlow({
      ...baseOptions,
      orderContent: '## Task\n\nUse order.md as the PR summary.',
    });

    expect(mockBuildPrBody).toHaveBeenCalledWith(
      undefined,
      expect.any(String),
      '## Task\n\nUse order.md as the PR summary.',
    );
    expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
  });

  it('managedPr: true の場合だけ hidden marker 付きで新規PRを作成する', async () => {
    mockFindExistingPr.mockReturnValue(undefined);
    const options = { ...baseOptions, managedPr: true };

    await postExecutionFlow(options);

    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        body: 'pr-body\n\n<!-- takt:managed -->',
      }),
      '/project',
    );
    expect(mockBuildTaktManagedPrOptions).toHaveBeenCalledWith('pr-body');
  });

  it('managedPr ではない新規PRは issue 本文に marker があっても本文から除去する', async () => {
    mockBuildPrBody.mockImplementation(buildActualPrBody);
    mockFindExistingPr.mockReturnValue(undefined);
    const issues: Issue[] = [{
      number: 12,
      title: 'Issue title',
      body: `Issue body\n\n${TAKT_MANAGED_PR_MARKER}`,
      labels: [],
      comments: [],
    }];

    await postExecutionFlow({ ...baseOptions, issues });

    const [createOptions, createCwd] = mockCreatePullRequest.mock.calls[0] as [Record<string, unknown>, string];
    expect(createCwd).toBe('/project');
    expect(String(createOptions.body)).toContain('Issue body');
    expect(String(createOptions.body)).toContain('Closes #12');
    expect(String(createOptions.body)).not.toContain(TAKT_MANAGED_PR_MARKER);
    expect(mockBuildTaktManagedPrOptions).not.toHaveBeenCalled();
  });

  it('autoCommitAndPush に branch パラメータが渡される', async () => {
    mockFindExistingPr.mockReturnValue(undefined);
    await postExecutionFlow(baseOptions);
    expect(mockAutoCommitAndPush).toHaveBeenCalledWith(
      '/clone',
      'Fix the bug',
      '/project',
      'task/fix-the-bug',
    );
  });

  it('既存PRがある場合は commentOnPr を呼び createPullRequest は呼ばない', async () => {
    mockBuildPrBody.mockImplementation(buildActualPrBody);
    mockFindExistingPr.mockReturnValue({ number: 42, url: 'https://github.com/org/repo/pull/42' });

    await postExecutionFlow(baseOptions);

    const [commentPrNumber, commentBody, commentCwd] = mockCommentOnPr.mock.calls[0] as [number, string, string];
    expect(commentPrNumber).toBe(42);
    expect(commentCwd).toBe('/project');
    expect(commentBody).toBeTruthy();
    expect(commentBody).not.toContain(TAKT_MANAGED_PR_MARKER);
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(mockRunLinkedMergeSafely).toHaveBeenCalledWith(
      '/project',
      'https://github.com/org/repo/pull/42',
      undefined,
      expect.objectContaining({ outputMode: 'terminal' }),
      undefined,
    );
    expect(mockBuildTaktManagedPrOptions).not.toHaveBeenCalled();
  });

  it('既存PR更新でも orderContent を使った Summary をコメント本文に含める', async () => {
    mockBuildPrBody.mockImplementation(buildActualPrBody);
    mockFindExistingPr.mockReturnValue({ number: 42, url: 'https://github.com/org/repo/pull/42' });
    const orderContent = '## Task\n\nUse order.md as the PR summary.';

    await postExecutionFlow({ ...baseOptions, orderContent });

    const [, commentBody] = mockCommentOnPr.mock.calls[0] as [number, string, string];
    expect(commentBody).toContain(orderContent);
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
  });

  it('managedPr: true でも既存PR更新は hidden marker なしのコメントを使う', async () => {
    mockBuildPrBody.mockImplementation(buildActualPrBody);
    mockFindExistingPr.mockReturnValue({ number: 42, url: 'https://github.com/org/repo/pull/42' });

    await postExecutionFlow({ ...baseOptions, managedPr: true });

    const [commentPrNumber, commentBody, commentCwd] = mockCommentOnPr.mock.calls[0] as [number, string, string];
    expect(commentPrNumber).toBe(42);
    expect(commentCwd).toBe('/project');
    expect(commentBody).toBeTruthy();
    expect(commentBody).not.toContain(TAKT_MANAGED_PR_MARKER);
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(mockBuildTaktManagedPrOptions).not.toHaveBeenCalled();
  });

  it('既存PR更新コメントも issue 本文に marker があれば除去する', async () => {
    mockBuildPrBody.mockImplementation(buildActualPrBody);
    mockFindExistingPr.mockReturnValue({ number: 42, url: 'https://github.com/org/repo/pull/42' });
    const issues: Issue[] = [{
      number: 34,
      title: 'Issue title',
      body: `Issue body\n\n${TAKT_MANAGED_PR_MARKER}`,
      labels: [],
      comments: [],
    }];

    await postExecutionFlow({ ...baseOptions, issues });

    const [, commentBody] = mockCommentOnPr.mock.calls[0] as [number, string, string];
    expect(commentBody).toContain('Issue body');
    expect(commentBody).toContain('Closes #34');
    expect(commentBody).not.toContain(TAKT_MANAGED_PR_MARKER);
  });

  it('shouldCreatePr が false の場合は PR 関連処理をスキップする', async () => {
    await postExecutionFlow({ ...baseOptions, shouldCreatePr: false });

    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCommentOnPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
  });

  it.each([undefined, 'abc123'])('公開した HEAD がない場合はコミットの有無によらず後続をスキップする (%s)', async (commitHash) => {
    mockAutoCommitAndPush.mockReturnValue({ success: true, commitHash });

    await postExecutionFlow(baseOptions);

    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(mockPushBranch).not.toHaveBeenCalled();
  });

  it.each([false, true])('エージェントの公開済み HEAD で push と PR 処理へ進む (existingPr=%s)', async (existing) => {
    mockAutoCommitAndPush.mockReturnValue({ success: true, publishedHead: 'a'.repeat(40) });
    mockBuildPrBody.mockReturnValueOnce('pr-body');
    mockFindExistingPr.mockReturnValue(existing ? { number: 42, url: 'https://github.com/org/repo/pull/42' } : undefined);

    const result = await postExecutionFlow(baseOptions);

    expect(mockPushBranch).toHaveBeenCalledExactlyOnceWith('/project', baseOptions.branch);
    expect(result.prUrl).toBe(`https://github.com/org/repo/pull/${existing ? 42 : 1}`);
    if (existing) {
      expect(mockCommentOnPr).toHaveBeenCalledExactlyOnceWith(42, 'pr-body', '/project');
    } else {
      expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
    }
    expect(mockSuccess.mock.calls.map(([message]) => message)).toEqual([
      existing ? 'PR updated with comment: https://github.com/org/repo/pull/42' : 'PR created: https://github.com/org/repo/pull/1',
    ]);
  });

  it('エージェントの公開済み HEAD で PR を作らず origin push できる', async () => {
    mockAutoCommitAndPush.mockReturnValue({ success: true, publishedHead: 'a'.repeat(40) });

    expect(await postExecutionFlow({ ...baseOptions, shouldCreatePr: false, shouldPublishBranchToOrigin: true })).toEqual({});

    expect(mockPushBranch).toHaveBeenCalledExactlyOnceWith('/project', baseOptions.branch);
    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockSuccess).not.toHaveBeenCalled();
  });

  it('エージェントの公開済み HEAD を origin push 失敗時の表示に使う', async () => {
    const publishedHead = 'b'.repeat(40);
    mockAutoCommitAndPush.mockReturnValue({ success: true, publishedHead });
    mockPushBranch.mockImplementationOnce(() => { throw new Error('push rejected'); });

    const result = await postExecutionFlow(baseOptions);

    expect(result.prFailed).toBe(true);
    expect(result.prError?.split('\n').find((line) => line.startsWith('Commit:'))).toBe(`Commit: ${publishedHead}`);
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(mockSuccess).not.toHaveBeenCalled();
  });

  it.each([false, true])('エージェントの base 公開失敗を通常失敗として返す (createPr=%s)', async (shouldCreatePr) => {
    mockAutoCommitAndPush.mockReturnValue({ success: true, localPushFailed: true, message: 'No changes to commit' });

    const result = await postExecutionFlow({ ...baseOptions, shouldCreatePr, shouldPublishBranchToOrigin: true });

    expect(result).toEqual({ taskFailed: true, taskError: 'Push to main repo failed after commit creation.' });
    expect(mockPushBranch).not.toHaveBeenCalled();
    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(mockSuccess).not.toHaveBeenCalled();
  });

  it('branch がない場合は PR 関連処理をスキップする', async () => {
    await postExecutionFlow({ ...baseOptions, branch: undefined });

    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
  });

  it('draftPr: true の場合、createPullRequest に draft: true が渡される', async () => {
    mockFindExistingPr.mockReturnValue(undefined);

    await postExecutionFlow({ ...baseOptions, draftPr: true });

    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ draft: true }),
      '/project',
    );
  });

  it('draftPr: false の場合、createPullRequest に draft: false が渡される', async () => {
    mockFindExistingPr.mockReturnValue(undefined);

    await postExecutionFlow({ ...baseOptions, draftPr: false });

    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ draft: false }),
      '/project',
    );
  });

  it('PR作成失敗時に prFailed: true を返す', async () => {
    mockFindExistingPr.mockReturnValue(undefined);
    mockCreatePullRequest.mockReturnValue({ success: false, error: 'Base ref must be a branch' });

    const result = await postExecutionFlow(baseOptions);

    expect(result.prFailed).toBe(true);
    expect(result.prError).toContain('Base ref must be a branch');
    expect(result.prUrl).toBeUndefined();
  });

  it('outputMode が silent の場合は PR 作成失敗時も通常 UI ログを出力しない', async () => {
    mockFindExistingPr.mockReturnValue(undefined);
    mockCreatePullRequest.mockReturnValue({ success: false, error: 'Base ref must be a branch' });

    const result = await postExecutionFlow({
      ...baseOptions,
      outputMode: 'silent',
    });

    expect(result.prFailed).toBe(true);
    expect(result.prError).toContain('Base ref must be a branch');
    expect(result.prUrl).toBeUndefined();
    expect(mockInfo).not.toHaveBeenCalled();
    expect(mockError).not.toHaveBeenCalled();
    expect(mockSuccess).not.toHaveBeenCalled();
  });

  it('公開した HEAD があれば PR 作成失敗を prFailed として返す', async () => {
    // relay push 済みのケースでは、PR 作成まで継続して失敗理由を返す。
    mockAutoCommitAndPush.mockReturnValue({
      success: true,
      commitHash: 'abc123', publishedHead: 'abc123'.padEnd(40, '0'),
      message: 'Committed locally; relay push succeeded',
    });
    mockFindExistingPr.mockReturnValue(undefined);
    mockCreatePullRequest.mockReturnValue({ success: false, error: 'Base ref must be a branch' });

    const result = await postExecutionFlow(baseOptions);
    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: 'task/fix-the-bug',
        base: 'main',
        draft: false,
        title: 'Fix the bug',
      }),
      '/project',
    );
    expect(result.prFailed).toBe(true);
    expect(result.prError).toContain('Base ref must be a branch');
  });

  it('relay push 失敗時（localPushFailed: true）は shouldCreatePr に関わらず taskFailed: true を返す', async () => {
    mockAutoCommitAndPush.mockReturnValue({
      success: true,
      commitHash: 'abc123',
      localPushFailed: true,
      message: 'Committed: abc123 - takt: Fix the bug',
    });

    const result = await postExecutionFlow(baseOptions);
    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(result.taskFailed).toBe(true);
    expect(result.taskError).toMatch(/\S/u);
    expect(result.prFailed).toBeUndefined();
  });

  it('auto-commit 失敗時は通常失敗を返し、PR 処理へ進まない', async () => {
    mockAutoCommitAndPush.mockReturnValue({
      success: false,
      message: 'Auto-commit failed: fatal: refusing to update checked out branch /tmp/project',
    });

    const result = await postExecutionFlow(baseOptions);

    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(result.prFailed).toBeUndefined();
    expect(result.prError).toBeUndefined();
    expect(result.taskFailed).toBe(true);
    expect(result.taskError).toMatch(/\S/u);
  });

  it('shouldCreatePr が false かつ auto-commit 失敗時は pr_failed を返さない', async () => {
    mockAutoCommitAndPush.mockReturnValue({
      success: false,
      message: 'Auto-commit failed: fatal: refusing to update checked out branch /tmp/project',
    });

    const result = await postExecutionFlow({ ...baseOptions, shouldCreatePr: false });

    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(result.prFailed).toBeUndefined();
    expect(result.prError).toBeUndefined();
    expect(result.taskFailed).toBe(true);
    expect(result.taskError).toMatch(/\S/u);
  });

  it('shouldCreatePr が false かつローカル push 失敗時は completed にせず通常失敗を返す', async () => {
    mockAutoCommitAndPush.mockReturnValue({
      success: true,
      commitHash: 'abc123',
      localPushFailed: true,
      message: 'Committed: abc123 - takt: Fix the bug',
    });

    const result = await postExecutionFlow({ ...baseOptions, shouldCreatePr: false });

    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(result.prFailed).toBeUndefined();
    expect(result.prError).toBeUndefined();
    expect(result.taskFailed).toBe(true);
    expect(result.taskError).toMatch(/\S/u);
  });

  it('auto_pr かつ shouldPublishBranchToOrigin では root branch を origin へ push して PR 作成へ進む', async () => {
    mockAutoCommitAndPush.mockReturnValue({
      success: true,
      commitHash: 'abc123', publishedHead: 'abc123'.padEnd(40, '0'),
      message: 'Committed: abc123 - takt: Fix the bug',
    });
    mockFindExistingPr.mockReturnValue(undefined);

    const summaryRun = { task: baseOptions.task, runDirectory: '/clone/.takt/runs/example',
      reportDirectory: '/clone/.takt/runs/example/reports' };
    const result = await postExecutionFlow({
      ...baseOptions,
      summaryRun,
      shouldPublishBranchToOrigin: true,
    });

    expect(mockPushBranch).toHaveBeenCalledWith('/project', 'task/fix-the-bug');
    expect(mockCreatePullRequest).toHaveBeenCalled();
    expect(mockSavePublishedPrSummary).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/project', executionDirectory: '/clone', head: 'abc123'.padEnd(40, '0'),
      url: 'https://github.com/org/repo/pull/1', headBranch: 'task/fix-the-bug', baseBranch: 'main', run: summaryRun,
    }));
    expect(mockCreatePullRequest.mock.invocationCallOrder[0]).toBeLessThan(mockSavePublishedPrSummary.mock.invocationCallOrder[0]!);
    expect(result.prUrl).toBe('https://github.com/org/repo/pull/1');
    expect(result.prFailed).toBeUndefined();
  });

  it('shouldPublishBranchToOrigin が true のとき root branch を origin へ push して完了できる', async () => {
    mockAutoCommitAndPush.mockReturnValue({
      success: true,
      commitHash: 'abc123', publishedHead: 'abc123'.padEnd(40, '0'),
      message: 'Committed: abc123 - takt: Fix the bug',
    });

    const options: PostExecutionOptions = {
      ...baseOptions,
      shouldCreatePr: false,
      shouldPublishBranchToOrigin: true,
    };

    const result = await postExecutionFlow(options);

    expect(mockPushBranch).toHaveBeenCalledWith('/project', 'task/fix-the-bug');
    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(result.taskFailed).toBeUndefined();
    expect(result.taskError).toBeUndefined();
    expect(result.prFailed).toBeUndefined();
  });

  it('shouldPublishBranchToOrigin が true でローカル push 成功時も root branch を origin へ push する', async () => {
    mockAutoCommitAndPush.mockReturnValue({
      success: true,
      commitHash: 'abc123', publishedHead: 'abc123'.padEnd(40, '0'),
      message: 'Committed: abc123 - takt: Fix the bug',
    });

    const options: PostExecutionOptions = {
      ...baseOptions,
      shouldCreatePr: false,
      shouldPublishBranchToOrigin: true,
    };

    const result = await postExecutionFlow(options);

    expect(mockPushBranch).toHaveBeenCalledWith('/project', 'task/fix-the-bug');
    expect(result.taskFailed).toBeUndefined();
    expect(result.prFailed).toBeUndefined();
  });

  it('shouldPublishBranchToOrigin が true で公開した HEAD がない場合は origin push もしない', async () => {
    mockAutoCommitAndPush.mockReturnValue({ success: true, commitHash: undefined });

    const options: PostExecutionOptions = {
      ...baseOptions,
      shouldCreatePr: false,
      shouldPublishBranchToOrigin: true,
    };

    await postExecutionFlow(options);

    expect(mockPushBranch).not.toHaveBeenCalled();
  });

  it('shouldPublishBranchToOrigin が true のとき origin push が失敗したら prFailed で prError に伝播する', async () => {
    mockAutoCommitAndPush.mockReturnValue({
      success: true,
      commitHash: 'abc123', publishedHead: 'abc123'.padEnd(40, '0'),
      message: 'Committed: abc123 - takt: Fix the bug',
    });
    mockPushBranch.mockImplementation(() => {
      throw new Error('! [rejected] task/fix-the-bug -> task/fix-the-bug (non-fast-forward)');
    });

    const options: PostExecutionOptions = {
      ...baseOptions,
      shouldCreatePr: false,
      shouldPublishBranchToOrigin: true,
    };

    const result = await postExecutionFlow(options);

    expect(mockPushBranch).toHaveBeenCalledWith('/project', 'task/fix-the-bug');
    expect(result.prFailed).toBe(true);
    expect(result.prError).toContain('non-fast-forward');
    expect(result.prError).not.toContain('stale local branch');
    expect(result.taskFailed).toBeUndefined();
  });

  it.each(['normal', 'silent'] as const)('push auth failure preserves the local result and skips PR creation (%s)', async (mode) => {
    mockPushBranch.mockImplementation(() => {
      throw new Error("fatal: could not read Username for 'https://example.test': terminal prompts disabled");
    });

    const result = await postExecutionFlow({
      ...baseOptions,
      ...(mode === 'silent' ? { outputMode: 'silent' as const } : {}),
    });

    expect(result).toEqual({ prFailed: true, prError: expect.any(String) });
    expect(result.prError).toContain(baseOptions.branch);
    expect(result.prError).toContain('abc123');
    expect(result.prError).toContain('origin');
    expect(result.prError).toContain('terminal prompts disabled');
    expect(result.prError).toContain('takt list');
    expect(result.prError).toContain('Create PR');
    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(mockCommentOnPr).not.toHaveBeenCalled();
    if (mode === 'silent') {
      expect(mockError).not.toHaveBeenCalled();
      expect(mockSuccess).not.toHaveBeenCalled();
    } else {
      expect(mockError).toHaveBeenCalledWith(result.prError);
    }
  });

  it('push-only publication failure guides a push retry without requesting PR creation', async () => {
    mockPushBranch.mockImplementation(() => {
      throw new Error('Authentication failed');
    });

    const result = await postExecutionFlow({
      ...baseOptions,
      shouldCreatePr: false,
      shouldPublishBranchToOrigin: true,
    });

    expect(result).toEqual({ prFailed: true, prError: expect.any(String) });
    expect(result.prError).toContain(baseOptions.branch);
    expect(result.prError).toContain('abc123');
    expect(result.prError).toContain('origin');
    expect(result.prError).toContain('git push');
    expect(result.prError).not.toContain('Create PR');
    expect(mockError).toHaveBeenCalledWith(result.prError);
    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
  });

  it('shouldCreatePr が true かつ shouldPublishBranchToOrigin で origin push が失敗したら prFailed を返す', async () => {
    mockAutoCommitAndPush.mockReturnValue({
      success: true,
      commitHash: 'abc123', publishedHead: 'abc123'.padEnd(40, '0'),
      message: 'Committed: abc123 - takt: Fix the bug',
    });
    mockPushBranch.mockImplementation(() => {
      throw new Error('! [rejected] task/fix-the-bug -> task/fix-the-bug (non-fast-forward)');
    });

    const result = await postExecutionFlow({
      ...baseOptions,
      shouldCreatePr: true,
      shouldPublishBranchToOrigin: true,
    });

    expect(mockPushBranch).toHaveBeenCalledWith('/project', 'task/fix-the-bug');
    expect(mockFindExistingPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(result.prFailed).toBe(true);
    expect(result.prError).toContain('non-fast-forward');
    expect(result.prError).not.toContain('stale local branch');
    expect(result.taskFailed).toBeUndefined();
  });

  it('root からの origin push が git 整形済み non-fast-forward エラーのとき prError に診断ヒントまで伝播する', async () => {
    const stderr =
      '! [rejected] task/fix-the-bug -> task/fix-the-bug (non-fast-forward)\n' +
      'hint: Updates were rejected because the tip of your current branch is behind its remote counterpart.\n';
    const base = 'Command failed: git push origin HEAD:refs/heads/task/fix-the-bug';
    const formatted = `${base}\n${stderr.trim()}\n${MOCK_NFF_DIAGNOSTIC_TAIL}`;

    mockAutoCommitAndPush.mockReturnValue({
      success: true,
      commitHash: 'abc123', publishedHead: 'abc123'.padEnd(40, '0'),
      message: 'Committed: abc123 - takt: Fix the bug',
    });
    mockPushBranch.mockImplementation(() => {
      throw new Error(formatted);
    });

    const result = await postExecutionFlow({
      ...baseOptions,
      shouldCreatePr: true,
      shouldPublishBranchToOrigin: true,
    });

    expect(result.prFailed).toBe(true);
    expect(result.prError).toMatch(/non-fast-forward/i);
    expect(result.prError).toContain('stale local branch');
  });

  it('shouldPublishBranchToOrigin が true でもローカル push 失敗時は origin push に進まず taskFailed を返す', async () => {
    mockAutoCommitAndPush.mockReturnValue({
      success: true,
      commitHash: 'abc123',
      localPushFailed: true,
      message: 'Committed: abc123 - takt: Fix the bug',
    });

    const result = await postExecutionFlow({
      ...baseOptions,
      shouldCreatePr: false,
      shouldPublishBranchToOrigin: true,
    });

    expect(mockPushBranch).not.toHaveBeenCalled();
    expect(result.taskFailed).toBe(true);
    expect(result.taskError).toMatch(/\S/u);
  });

  it('createPullRequest が例外を投げた場合も prFailed: true を返す', async () => {
    mockFindExistingPr.mockReturnValue(undefined);
    mockCreatePullRequest.mockImplementation(() => {
      throw new Error('--repo is not supported with GitLab provider. Use cwd context instead.');
    });

    const result = await postExecutionFlow(baseOptions);

    expect(result.prFailed).toBe(true);
    expect(result.prError).toContain('--repo is not supported with GitLab provider. Use cwd context instead.');
    expect(result.prUrl).toBeUndefined();
    expect(mockRunCaccia).not.toHaveBeenCalled();
  });

  it('PRコメント失敗時に prFailed: true を返す', async () => {
    mockFindExistingPr.mockReturnValue({ number: 42, url: 'https://github.com/org/repo/pull/42' });
    mockCommentOnPr.mockReturnValue({ success: false, error: 'Permission denied' });

    const result = await postExecutionFlow(baseOptions);

    expect(result.prFailed).toBe(true);
    expect(result.prError).toMatch(/\S/u);
    expect(result.prUrl).toBeUndefined();
    expect(mockRunCaccia).not.toHaveBeenCalled();
  });

  it('outputMode が silent の場合は PR コメント失敗時も通常 UI ログを出力しない', async () => {
    mockFindExistingPr.mockReturnValue({ number: 42, url: 'https://github.com/org/repo/pull/42' });
    mockCommentOnPr.mockReturnValue({ success: false, error: 'Permission denied' });

    const result = await postExecutionFlow({
      ...baseOptions,
      outputMode: 'silent',
    });

    expect(result.prFailed).toBe(true);
    expect(result.prError).toMatch(/\S/u);
    expect(result.prUrl).toBeUndefined();
    expect(mockInfo).not.toHaveBeenCalled();
    expect(mockError).not.toHaveBeenCalled();
    expect(mockSuccess).not.toHaveBeenCalled();
  });

  it('PRプロバイダーの詳細エラーは UI 用 prError に露出しない', async () => {
    mockFindExistingPr.mockReturnValue({ number: 42, url: 'https://github.com/org/repo/pull/42' });
    mockCommentOnPr.mockReturnValue({
      success: false,
      error: 'fatal: could not read Password for https://token@example.com/org/repo from /tmp/project',
    });

    const result = await postExecutionFlow(baseOptions);

    expect(result.prFailed).toBe(true);
    expect(result.prError).toMatch(/\S/u);
    for (const sensitiveValue of ['token', 'example.com', '/tmp/project', 'Password']) {
      expect(result.prError).not.toContain(sensitiveValue);
    }
  });

  it('PR作成成功時は prFailed を返さない', async () => {
    mockFindExistingPr.mockReturnValue(undefined);
    mockCreatePullRequest.mockReturnValue({ success: true, url: 'https://github.com/org/repo/pull/1' });

    const result = await postExecutionFlow(baseOptions);

    expect(result.prFailed).toBeUndefined();
    expect(result.prUrl).toBe('https://github.com/org/repo/pull/1');
    expect(mockRunLinkedMergeSafely).toHaveBeenCalledWith(
      '/project',
      'https://github.com/org/repo/pull/1',
      undefined,
      expect.objectContaining({ outputMode: 'terminal' }),
      undefined,
    );
  });

  it('passes the task abort signal to linked merge after PR creation', async () => {
    const controller = new AbortController();

    await postExecutionFlow({
      ...baseOptions,
      abortSignal: controller.signal,
    });

    expect(mockRunLinkedMergeSafely).toHaveBeenCalledWith(
      '/project',
      'https://github.com/org/repo/pull/1',
      controller.signal,
      expect.objectContaining({ outputMode: 'terminal' }),
      undefined,
    );
  });

  it.each(['created', 'updated'] as const)('passes the parent display to linked merge after a PR is %s and waits for completion', async (operation) => {
    const url = 'https://github.com/org/repo/pull/42';
    mockFindExistingPr.mockReturnValue(operation === 'updated' ? { number: 42, url } : undefined);
    mockCreatePullRequest.mockReturnValue({ success: true, url });
    const completion = createDeferred();
    const started = createDeferred();
    mockRunLinkedMergeSafely.mockImplementationOnce(() => {
      started.resolve();
      return completion.promise;
    });
    const display = { outputMode: 'terminal' as const, taskPrefix: 'parent-task', taskDisplayLabel: 'parent-display-label', taskColorIndex: 2 };
    const controller = new AbortController();
    const options = { ...baseOptions, ...display, abortSignal: controller.signal };
    let completed = false;
    const pending = postExecutionFlow(options).then((result) => { completed = true; return result; });
    try {
      await started.promise;
      expect(completed).toBe(false);
      expect(mockSuccess).toHaveBeenCalledWith(expect.stringContaining(url));
      expect(mockRunLinkedMergeSafely).toHaveBeenCalledWith('/project', url, controller.signal, expect.objectContaining(display), undefined);
      expect(mockRunCaccia).not.toHaveBeenCalled();
    } finally { completion.resolve(); await pending; }
    expect(await pending).toEqual({ prUrl: url });
    expect(completed).toBe(true);
  });

  it('outputMode が silent の場合は通常 UI ログを出力しない', async () => {
    mockFindExistingPr.mockReturnValue(undefined);
    mockCreatePullRequest.mockReturnValue({ success: true, url: 'https://github.com/org/repo/pull/1' });

    const result = await postExecutionFlow({
      ...baseOptions,
      outputMode: 'silent',
    });

    expect(result.prUrl).toBe('https://github.com/org/repo/pull/1');
    expect(mockInfo).not.toHaveBeenCalled();
    expect(mockError).not.toHaveBeenCalled();
    expect(mockSuccess).not.toHaveBeenCalled();
    expect(mockRunLinkedMergeSafely).toHaveBeenCalledWith(
      '/project', 'https://github.com/org/repo/pull/1', undefined,
      expect.objectContaining({ outputMode: 'silent' }),
      undefined,
    );
  });

  it('issues が渡された場合、PRタイトルにIssue番号プレフィックスが付与される', async () => {
    mockFindExistingPr.mockReturnValue(undefined);

    await postExecutionFlow({
      ...baseOptions,
      task: 'Fix the bug',
      issues: [{ number: 123, title: 'This title should not appear in PR', body: '', labels: [], comments: [] }],
    });

    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ title: '[#123] Fix the bug' }),
      '/project',
    );
  });

  it('issues が空配列の場合、PRタイトルにプレフィックスは付与されない', async () => {
    mockFindExistingPr.mockReturnValue(undefined);

    await postExecutionFlow({
      ...baseOptions,
      issues: [],
    });

    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Fix the bug' }),
      '/project',
    );
  });

  it('issues が undefined の場合、PRタイトルにプレフィックスは付与されない', async () => {
    mockFindExistingPr.mockReturnValue(undefined);

    await postExecutionFlow(baseOptions);

    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Fix the bug' }),
      '/project',
    );
  });

  it('Issueプレフィックス付きタイトルが100文字を超える場合、適切に省略される', async () => {
    mockFindExistingPr.mockReturnValue(undefined);
    const longTask = 'A'.repeat(120);
    const expectedTitle = `[#123] ${'A'.repeat(90)}...`;

    await postExecutionFlow({
      ...baseOptions,
      task: longTask,
      issues: [{ number: 123, title: 'Long issue', body: '', labels: [], comments: [] }],
    });

    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ title: expectedTitle }),
      '/project',
    );
  });
});

describe('commentLoopAnalysisReportOnPr', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCommentOnPr.mockReturnValue({ success: true });
    mockReadPrivateFileState.mockReturnValue({
      state: { path: '/report.md', exists: true },
      content: Buffer.from('# Loop analysis'),
    });
  });

  it('Given the source branch has an existing PR, When the analysis report is published, Then the persisted UTF-8 content and source reference are posted identically', async () => {
    const reportContent = '# Loop analysis\n\n  Preserve spacing exactly.  \n';
    const expectedReport = `${reportContent}source run: source-run\n`;
    mockFindExistingPr.mockReturnValue({
      number: 41,
      url: 'https://github.com/org/repo/pull/41',
    });
    mockReadPrivateFileState.mockReturnValue({
      state: { path: '/report.md', exists: true },
      content: Buffer.from(reportContent),
    });

    await commentLoopAnalysisReportOnPr({
      projectCwd: '/project',
      branch: 'takt/source-run',
      reportPath: '/project/.takt/runs/analysis/reports/loop-analysis.md',
      sourceRunSlug: 'source-run',
    });

    expect(mockFindExistingPr).toHaveBeenCalledWith('takt/source-run', '/project');
    expect(mockReadPrivateFileState).toHaveBeenCalledWith(
      '/project/.takt/runs/analysis/reports/loop-analysis.md',
    );
    expect(mockWritePrivateFile).toHaveBeenCalledWith(
      '/project/.takt/runs/analysis/reports/loop-analysis.md',
      expectedReport,
    );
    expect(mockCommentOnPr).toHaveBeenCalledWith(41, expectedReport, '/project');
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
  });

  it('Given the report ends with a sentence containing the source reference, When it is published, Then a separate source reference line is appended', async () => {
    const reportContent = 'Additional note: source run: source-run';
    const expectedReport = `${reportContent}\nsource run: source-run\n`;
    mockFindExistingPr.mockReturnValue({
      number: 41,
      url: 'https://github.com/org/repo/pull/41',
    });
    mockReadPrivateFileState.mockReturnValue({
      state: { path: '/report.md', exists: true },
      content: Buffer.from(reportContent),
    });

    await commentLoopAnalysisReportOnPr({
      projectCwd: '/project',
      branch: 'takt/source-run',
      reportPath: '/project/.takt/runs/analysis/reports/loop-analysis.md',
      sourceRunSlug: 'source-run',
    });

    expect(mockWritePrivateFile).toHaveBeenCalledWith(
      '/project/.takt/runs/analysis/reports/loop-analysis.md',
      expectedReport,
    );
    expect(mockCommentOnPr).toHaveBeenCalledWith(41, expectedReport, '/project');
  });

  it('Given the report already ends with its source reference line, When it is published again, Then the reference is not duplicated', async () => {
    const reportContent = '# Loop analysis\nsource run: source-run\n';
    mockFindExistingPr.mockReturnValue({
      number: 41,
      url: 'https://github.com/org/repo/pull/41',
    });
    mockReadPrivateFileState.mockReturnValue({
      state: { path: '/report.md', exists: true },
      content: Buffer.from(reportContent),
    });

    await commentLoopAnalysisReportOnPr({
      projectCwd: '/project',
      branch: 'takt/source-run',
      reportPath: '/project/.takt/runs/analysis/reports/loop-analysis.md',
      sourceRunSlug: 'source-run',
    });

    expect(mockWritePrivateFile).not.toHaveBeenCalled();
    expect(mockCommentOnPr).toHaveBeenCalledWith(41, reportContent, '/project');
  });

  it('Given a report contains sensitive or identifying data, When it is published, Then the persisted and posted content is sanitized', async () => {
    const reportContent = [
      '# Loop analysis',
      'api_key=plain-secret',
      'Contact: jane@example.com',
      'Runner name: private-runner-7',
      'Evidence: /Users/jane/project/.takt/runs/run-1/logs/session.jsonl',
      'Absolute at line start: /Users/jane/project/report.md',
      'Absolute in quote: "/Users/jane/project/quoted.md"',
      'Absolute in parentheses: (/Users/jane/project/parenthesized.md)',
      'Absolute in backticks: `/Users/jane/project/backtick.md`',
      'File URL: file:///Users/jane/project/url.md',
      'Windows evidence: C:/Users/jane/project/.takt/runs/run-1/logs/session.jsonl',
      'Windows backslash evidence: C:\\Users\\jane\\project\\.takt\\runs\\run-1\\logs\\session.jsonl',
      'Relative path: reports/subworkflows/**/plan.md',
      'Short glob: */plan.md',
      'Relative source: src/x.ts:12',
      'Host: 192.168.10.4',
    ].join('\n');
    mockFindExistingPr.mockReturnValue({
      number: 41,
      url: 'https://github.com/org/repo/pull/41',
    });
    mockReadPrivateFileState.mockReturnValue({
      state: { path: '/report.md', exists: true },
      content: Buffer.from(reportContent),
    });

    await commentLoopAnalysisReportOnPr({
      projectCwd: '/project',
      branch: 'takt/source-run',
      reportPath: '/project/.takt/runs/analysis/reports/loop-analysis.md',
      sourceRunSlug: 'source-run',
    });

    const published = mockCommentOnPr.mock.calls[0]?.[1];
    if (typeof published !== 'string') {
      throw new Error('Expected the sanitized report to be published');
    }
    expect(published).not.toMatch(/plain-secret|jane@example\.com|private-runner-7|\/Users\/jane|C:\/Users\/jane|C:\\Users\\jane|192\.168\.10\.4/);
    expect(published).toContain('[REDACTED]');
    expect(published).toContain('[PII]');
    expect(published).toContain('[path]');
    expect(published).toContain('reports/subworkflows/**/plan.md');
    expect(published).toContain('*/plan.md');
    expect(published).toContain('src/x.ts:12');
    expect(published).toContain('source run: source-run');
    expect(mockWritePrivateFile).toHaveBeenCalledWith(
      '/project/.takt/runs/analysis/reports/loop-analysis.md',
      published,
    );
  });

  it('Given the source branch has no existing PR, When the analysis report is available, Then no comment or PR creation is attempted', async () => {
    mockFindExistingPr.mockReturnValue(undefined);

    await commentLoopAnalysisReportOnPr({
      projectCwd: '/project',
      branch: 'takt/source-run',
      reportPath: '/project/.takt/runs/analysis/reports/loop-analysis.md',
      sourceRunSlug: 'source-run',
    });

    expect(mockFindExistingPr).toHaveBeenCalledWith('takt/source-run', '/project');
    expect(mockCommentOnPr).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
  });

  it('Given posting the report comment fails, When the analysis result is published, Then the provider error is surfaced', async () => {
    mockFindExistingPr.mockReturnValue({
      number: 41,
      url: 'https://github.com/org/repo/pull/41',
    });
    mockReadPrivateFileState.mockReturnValue({
      state: { path: '/report.md', exists: true },
      content: Buffer.from('# Loop analysis'),
    });
    mockCommentOnPr.mockReturnValue({
      success: false,
      error: 'comment rejected',
    });

    await expect(commentLoopAnalysisReportOnPr({
      projectCwd: '/project',
      branch: 'takt/source-run',
      reportPath: '/project/.takt/runs/analysis/reports/loop-analysis.md',
      sourceRunSlug: 'source-run',
    })).rejects.toThrow('comment rejected');
  });
});
