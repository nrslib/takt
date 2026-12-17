import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import type { WorkflowEffect, WorkflowSystemInput } from '../core/models/types.js';
import type { PrCiFailure } from '../core/workflow/system/pr-ci.js';
import { PrStatusTimeoutError, type PrStatus } from '../core/workflow/system/pr-execution-context.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { GitLabProvider } from '../infra/gitlab/GitLabProvider.js';
import { fetchPrStatus as fetchGitHubPrStatus } from '../infra/github/pr-status.js';

const ghCommand = vi.hoisted(() => vi.fn());
const gitlabTransport = vi.hoisted(() => ({ enabled: false, command: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const execFile = (file: string, ...args: unknown[]) =>
    file === 'gh' ? ghCommand(file, ...args)
      : gitlabTransport.enabled && (file === 'glab' || file === 'git') ? gitlabTransport.command(file, ...args)
        : Reflect.apply(original.execFile, undefined, [file, ...args]);
  Object.defineProperty(execFile, promisify.custom, { value: Reflect.get(original.execFile, promisify.custom) });
  return { ...original, execFile };
});

let failFirstEvidenceWrite = false;
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, writeFile: async (...args: Parameters<typeof original.writeFile>) => {
    if (failFirstEvidenceWrite && typeof args[0] === 'string' && args[0].includes('job-')) {
      failFirstEvidenceWrite = false;
      await original.writeFile(args[0], String(args[1]).slice(0, 8), args[2]);
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    }
    return original.writeFile(...args);
  } };
});

describe('CI absence from current VCS observations', () => {
  let project: string;
  const head = 'a'.repeat(40);
  const changedHead = 'b'.repeat(40);
  const startedAt = new Date('2026-12-17T00:00:00Z');
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'takt-no-ci-observation-'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(startedAt);
    ghCommand.mockReset();
    gitlabTransport.command.mockReset();
  });
  afterEach(() => {
    gitlabTransport.enabled = false;
    vi.useRealTimers();
    rmSync(project, { recursive: true, force: true });
  });

  function gitlab() {
    let sha = head;
    let mergeStatus = 'mergeable';
    let pipeline: Record<string, unknown> | null = null;
    gitlabTransport.enabled = true;
    gitlabTransport.command.mockImplementation((file, args, _options, callback) => {
      const response = file === 'git' ? 'git@gitlab.example:org/repo.git'
        : args[0] === 'config' ? '' : JSON.stringify({ iid: 123, project_id: 1, source_project_id: 1,
          target_project_id: 1, source_branch: 'feature/pr', target_branch: 'main',
          sha, state: 'opened', detailed_merge_status: mergeStatus, head_pipeline: pipeline });
      queueMicrotask(() => callback(null, response, ''));
      return { kill: vi.fn() };
    });
    const provider = new GitLabProvider();
    return {
      read: (ci?: 'auto' | 'wait' | 'skip') => provider.fetchPrStatus(123, project, { signal: undefined, ...{ ci } }),
      setHead: (value: string) => { sha = value; },
      setMergeStatus: (value: string) => { mergeStatus = value; },
      setPipeline: (value: Record<string, unknown>) => { pipeline = value; },
    };
  }

  it('GitLabでは同一headのマージ可能状態を3分観測して対象なしにする', async () => {
    const h = gitlab();
    expect((await h.read()).ci).not.toMatchObject({ none: true });
    vi.setSystemTime(startedAt.getTime() + 179_999);
    expect((await h.read()).ci).not.toMatchObject({ none: true });
    vi.setSystemTime(startedAt.getTime() + 180_000);
    expect((await h.read()).ci).toMatchObject({ none: true, finished: false, passed: false });
    const restoredProvider = new GitLabProvider();
    expect((await restoredProvider.fetchPrStatus(123, project)).ci).toMatchObject({ none: true });
  });

  it('GitLabではheadが変わると3分の観測を取り直す', async () => {
    const h = gitlab();
    await h.read();
    vi.setSystemTime(startedAt.getTime() + 180_000);
    h.setHead(changedHead);
    expect((await h.read()).ci).not.toMatchObject({ none: true });
    vi.setSystemTime(startedAt.getTime() + 360_000);
    expect((await h.read()).ci).toMatchObject({ none: true, passed: false });
  });

  it('GitLabでマージ不能を観測した後はマージ可能状態の継続期間を取り直す', async () => {
    const h = gitlab();
    await h.read();
    vi.setSystemTime(startedAt.getTime() + 180_000);
    h.setMergeStatus('blocked_status');
    expect((await h.read()).ci).not.toMatchObject({ none: true });
    h.setMergeStatus('mergeable');
    expect((await h.read()).ci).not.toMatchObject({ none: true });
    vi.setSystemTime(startedAt.getTime() + 360_000);
    expect((await h.read()).ci).toMatchObject({ none: true });
  });

  it.each(['wait', 'skip'] as const)('GitLabの%s指定でCI待機を上書きする', async (ci) => {
    const h = gitlab();
    await h.read(ci);
    vi.setSystemTime(startedAt.getTime() + 180_000);
    const result = await h.read(ci);
    expect(result.ci).toMatchObject({ finished: false, passed: false });
    expect(result.ci).not.toMatchObject({ none: true });
    if (ci === 'skip') expect(result.ci).toMatchObject({ skipped: true });
    else expect(result.ci).not.toMatchObject({ skipped: true });
  });

  it.each([head, changedHead])('GitLabでpipelineが現れたら対象なしを使い回さない: %s', async (sha) => {
    const h = gitlab();
    await h.read();
    vi.setSystemTime(startedAt.getTime() + 180_000);
    expect((await h.read()).ci).toMatchObject({ none: true });
    h.setPipeline({ sha, project_id: 1, status: 'running', ref: 'feature/pr', source: 'push' });
    const result = await h.read();
    expect(result.ci).not.toMatchObject({ none: true });
    expect(result.ci).toMatchObject({ finished: false, passed: false });
  });

  function github() {
    let sha = head;
    let checks: unknown[] = [];
    let actions: unknown = [];
    ghCommand.mockImplementation((_file, args, _options, callback) => {
      const response = args[0] === 'pr' ? { number: 123, url: 'https://github.com/org/repo/pull/123', headRefOid: sha,
        state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', statusCheckRollup: checks }
        : actions;
      queueMicrotask(() => callback(null, JSON.stringify(response), ''));
      return { kill: vi.fn() };
    });
    return {
      read: () => fetchGitHubPrStatus(123, project),
      setHead: (value: string) => { sha = value; },
      setChecks: (value: unknown[]) => { checks = value; },
      setActions: (value: unknown) => { actions = value; },
    };
  }

  it('GitHubでは3分後も対象headとリポジトリのActions不在を確認する', async () => {
    const h = github();
    expect((await h.read()).ci).not.toMatchObject({ none: true });
    vi.setSystemTime(startedAt.getTime() + 180_000);
    expect((await h.read()).ci).toMatchObject({ none: true, finished: false, passed: false });
    const runCalls = ghCommand.mock.calls.filter(([, args]) => args[0] === 'run' && args[1] === 'list');
    expect(runCalls.length).toBeGreaterThan(0);
    for (const [, args] of runCalls) {
      expect(args).toEqual(expect.arrayContaining(['--commit', head, '--repo', 'github.com/org/repo']));
      expect(args).not.toContain('--status');
      expect(args).not.toContain('--workflow');
    }
  });

  it('GitHubではhead変更後に新headを3分観測する', async () => {
    const h = github();
    await h.read();
    vi.setSystemTime(startedAt.getTime() + 180_000);
    h.setHead(changedHead);
    expect((await h.read()).ci).not.toMatchObject({ none: true });
    vi.setSystemTime(startedAt.getTime() + 360_000);
    expect((await h.read()).ci).toMatchObject({ none: true });
  });

  it('GitHubで後からチェックが現れたら対象なしの結果を破棄する', async () => {
    const h = github();
    await h.read();
    vi.setSystemTime(startedAt.getTime() + 180_000);
    expect((await h.read()).ci).toMatchObject({ none: true });
    h.setChecks([{ __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: null }]);
    expect((await h.read()).ci).toMatchObject({ finished: false, passed: false });
    expect((await h.read()).ci).not.toMatchObject({ none: true });
  });

  it.each([{}, null, [{ databaseId: 1, headSha: changedHead }]])('GitHubでActionsの不在を確認できない応答%jを対象なしにしない', async (actions) => {
    const h = github();
    await h.read();
    vi.setSystemTime(startedAt.getTime() + 180_000);
    h.setActions(actions);
    expect((await h.read()).ci).not.toMatchObject({ none: true });
  });
});

describe('PR status system input target ownership', () => {
  const fetchPrStatus = vi.fn();
  const findExistingPr = vi.fn();
  const headSha = 'a'.repeat(40);
  const changedHeadSha = 'b'.repeat(40);
  beforeEach(() => {
    vi.resetAllMocks();
    findExistingPr.mockReturnValue({ number: 999, url: 'https://github.com/org/repo/pull/999' });
    fetchPrStatus.mockResolvedValue({ number: 123, headSha: 'a'.repeat(40), ci: { finished: false, passed: false },
      mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN', reviewDecision: 'REVIEW_REQUIRED', merged: false });
  });

  function services(withContext: boolean, ci?: 'auto' | 'wait' | 'skip') {
    const gitProvider = {
      checkCliStatus: () => ({ available: true as const }),
      fetchIssue: vi.fn(), createIssue: vi.fn(), closeIssue: vi.fn(), fetchPrReviewComments: vi.fn(),
      listOpenIssues: vi.fn(), listOpenPrs: vi.fn(), findExistingPr, commentOnPr: vi.fn(), closePr: vi.fn(), mergePr: vi.fn(),
      fetchPrStatus,
    };
    return createDefaultSystemStepServices({ cwd: '/clone', projectCwd: '/project', task: 'Review PR 123', gitProvider,
      ...(withContext ? { prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main',
        ...(ci === undefined ? {} : { ci }),
        headSha: 'a'.repeat(40), headRepositoryUrl: 'https://github.com/author/repo.git',
        headRepositoryPushUrls: ['https://github.com/author/repo.git'] } } : {}),
    });
  }

  function resolve(service: ReturnType<typeof services>) {
    return Reflect.apply(service.resolveSystemInput, service, [{ type: 'pr_status', source: 'current_pr', as: 'status' }]);
  }

  it('実行contextのPR番号を元リポジトリで取得しbranchの別PRへ置き換えない', async () => {
    expect(await resolve(services(true))).toMatchObject({ number: 123, ciMode: 'auto', ci: { finished: false, passed: false } });
    expect(fetchPrStatus).toHaveBeenCalledWith(123, '/project', { ci: 'auto', signal: undefined });
    expect(findExistingPr).not.toHaveBeenCalled();
  });

  it('同じサービスで新headのCI実行中から成功まで最新状態を返す', async () => {
    const service = services(true);
    const headSha = 'b'.repeat(40);
    fetchPrStatus.mockResolvedValueOnce({ number: 123, headSha, ci: { finished: false, passed: false } })
      .mockResolvedValueOnce({ number: 123, headSha, ci: { finished: true, passed: true } });
    expect(await resolve(service)).toMatchObject({ headSha, ci: { finished: false, passed: false } });
    expect(await resolve(service)).toMatchObject({ headSha, ci: { finished: true, passed: true } });
    expect(fetchPrStatus).toHaveBeenCalledTimes(2);
  });

  it('PR実行contextがなければ暗黙のPR検索や成功値で補完しない', () => {
    expect(() => resolve(services(false))).toThrow();
    expect(fetchPrStatus).not.toHaveBeenCalled();
    expect(findExistingPr).not.toHaveBeenCalled();
  });

  it('取得例外をCI成功に変換しない', async () => {
    fetchPrStatus.mockRejectedValue(new Error('status unavailable'));
    await expect(resolve(services(true))).rejects.toThrow();
    expect(fetchPrStatus).toHaveBeenCalledWith(123, '/project', { ci: 'auto', signal: undefined });
  });

  it('取得期限とsignalをProviderへ渡す', async () => {
    const service = services(true);
    const prStatusFetchOptions = { timeoutMs: 100, signal: new AbortController().signal };
    await service.resolveSystemInput({ type: 'pr_status', source: 'current_pr', as: 'status' }, undefined, 'wait', {
      cache: new Map(), resolvedBindings: new Map(), prStatusFetchOptions,
    });
    expect(fetchPrStatus).toHaveBeenCalledWith(123, '/project', { ...prStatusFetchOptions, ci: 'auto' });
  });

  function resolveCacciaStatus() {
    const config = normalizeWorkflowConfig({ name: 'check', initial_step: 'wait', steps: [
      { name: 'wait', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
    ] }, '/project');
    const state = createInitialState(config, { provider: 'mock', projectCwd: '/project' });
    state.effectResults.set('caccia', { caccia: { headSha, outcome: 'skipped', skipReason: 'no_review_threads' } });
    return services(true).resolveSystemInput({
      type: 'pr_status', source: 'current_pr', as: 'status', recheck_caccia_from: 'caccia',
    }, state, 'wait', {
      cache: new Map(), resolvedBindings: new Map(),
      prStatusFetchOptions: { timeoutMs: 1000, signal: new AbortController().signal },
    });
  }

  const passedStatus: PrStatus = { number: 123, headSha, ci: { finished: true, passed: true },
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: false };

  it.each(['auto', 'wait', 'skip'] as const)('解決済みCIモード%sをprovider取得とsystem inputへ渡す', async (ci) => {
    expect(await resolve(services(true, ci))).toMatchObject({ ciMode: ci });
    expect(fetchPrStatus).toHaveBeenCalledWith(123, '/project', expect.objectContaining({ ci }));
  });

  it.each([
    { ci: { finished: false, passed: false, none: true }, ciWaitFinished: true, ciAccepted: true },
    { ci: { finished: false, passed: false, skipped: true }, ciWaitFinished: true, ciAccepted: true },
    { ci: { finished: true, passed: false }, ciWaitFinished: true, ciAccepted: false },
    { ci: { finished: false, passed: false }, ciWaitFinished: false, ciAccepted: false },
    { ci: { finished: true, passed: true }, ciWaitFinished: true, ciAccepted: true },
  ])('CIの事実を維持したまま待機と受入を導出する: $ci', async ({ ci, ciWaitFinished, ciAccepted }) => {
    fetchPrStatus.mockResolvedValue({ ...passedStatus, ci });
    expect(await resolve(services(true))).toMatchObject({ ci, ciWaitFinished, ciAccepted });
  });

  function replyToGh(args: string[], output: unknown) {
    ghCommand.mockImplementationOnce((_file, actualArgs, _options, callback) => {
      expect(actualArgs.slice(0, args.length)).toEqual(args);
      callback(null, JSON.stringify(output));
    });
  }

  function replyWithChangedReviewHead() {
    replyToGh(['pr', 'view', '123'], { url: 'https://github.com/org/repo/pull/123', headRefOid: headSha });
    replyToGh(['api', 'graphql'], { data: { repository: { pullRequest: { headRefOid: changedHeadSha,
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    } } } });
  }

  it.each(['none', 'skipped'] as const)('CIが%sでも同じheadのCodeRabbitスレッドを再確認する', async (kind) => {
    fetchPrStatus.mockResolvedValue({ ...passedStatus, ci: { finished: false, passed: false, [kind]: true } });
    replyToGh(['pr', 'view', '123'], { url: 'https://github.com/org/repo/pull/123', headRefOid: headSha });
    replyToGh(['api', 'graphql'], { data: { repository: { pullRequest: { headRefOid: headSha,
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    } } } });
    expect(await resolveCacciaStatus()).toMatchObject({ ciAccepted: true, hasLateCodeRabbitReviewThreads: false });
    expect(ghCommand).toHaveBeenCalledTimes(2);
  });

  it('スレッドの取得中にheadが変わると新headのCI状態を返す', async () => {
    const refreshedStatus = { ...passedStatus, headSha: changedHeadSha, ci: { finished: false, passed: false } };
    fetchPrStatus.mockResolvedValueOnce(passedStatus).mockResolvedValueOnce(refreshedStatus);
    replyWithChangedReviewHead();

    await expect(resolveCacciaStatus()).resolves.toMatchObject({ ...refreshedStatus, hasLateCodeRabbitReviewThreads: false });
    expect(fetchPrStatus).toHaveBeenCalledTimes(2);
    expect(fetchPrStatus.mock.calls[1]?.[2]).toMatchObject({ signal: fetchPrStatus.mock.calls[0]?.[2].signal });
    expect(fetchPrStatus.mock.calls[1]?.[2].timeoutMs).toBeGreaterThan(0);
    expect(fetchPrStatus.mock.calls[1]?.[2].timeoutMs).toBeLessThanOrEqual(1000);
  });

  it('スレッド照会でheadが変わりPR状態に旧headが残る間はCI待機を再試行する', async () => {
    fetchPrStatus.mockResolvedValue(passedStatus);
    replyWithChangedReviewHead();

    await expect(resolveCacciaStatus()).rejects.toBeInstanceOf(PrStatusTimeoutError);
    expect(fetchPrStatus).toHaveBeenCalledTimes(2);
  });

  it('スレッド照会のCLIが期限切れになるとCI待機を再試行する', async () => {
    fetchPrStatus.mockResolvedValue(passedStatus);
    ghCommand.mockImplementationOnce((_file, _args, _options, callback) => {
      callback(Object.assign(new Error('gh timed out'), { killed: true, signal: 'SIGKILL' }), '');
    });

    await expect(resolveCacciaStatus()).rejects.toBeInstanceOf(PrStatusTimeoutError);
    expect(fetchPrStatus).toHaveBeenCalledOnce();
  });
});

describe('CI failure system input and rerun effect', () => {
  let runDirectory: string;
  beforeEach(() => { runDirectory = mkdtempSync(join(tmpdir(), 'takt-ci-status-')); });
  afterEach(() => { rmSync(runDirectory, { recursive: true, force: true }); });
  const headSha = 'b'.repeat(40);
  const failure = (): PrCiFailure => ({ number: 123, headSha, complete: true, checks: [
    { name: 'unit', run: { id: 10, attempt: 1, headSha, url: 'https://github.com/org/repo/actions/runs/10' },
      jobs: [{ id: 20, name: 'unit', url: 'https://github.com/org/repo/actions/runs/10/job/20',
        log: 'math.test.ts > adds\nexpected 2 to equal 3' }] },
  ], unavailable: [] });
  const input: WorkflowSystemInput = { type: 'pr_ci_failure', source: 'current_pr', as: 'failure',
    head_sha: '{context:wait_ci.status.headSha}' };
  const effect: WorkflowEffect = { type: 'rerun_ci', pr: 123,
    failure: '{context:collect_ci_failure.failure}' };

  function fixture(supported = true, runRootAbs?: string, cloneCwd = join(runDirectory, 'clone')) {
    mkdirSync(cloneCwd, { recursive: true });
    const fetchPrStatus = vi.fn(async () => ({ number: 123, headSha, ci: { finished: true, passed: false },
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: false }));
    const fetchPrCiFailure = vi.fn(async () => failure());
    const rerunPrCi = vi.fn(async () => ({ success: true, failed: false, number: 123, headSha,
      runs: [{ id: 10, attempt: 1 }] }));
    const gitProvider = { checkCliStatus: vi.fn(), fetchIssue: vi.fn(), createIssue: vi.fn(), closeIssue: vi.fn(),
      fetchPrReviewComments: vi.fn(), listOpenIssues: vi.fn(), listOpenPrs: vi.fn(), findExistingPr: vi.fn(),
      commentOnPr: vi.fn(), closePr: vi.fn(), mergePr: vi.fn(),
      fetchPrStatus, ...(supported ? { fetchPrCiFailure, rerunPrCi } : {}),
    };
    const service = createDefaultSystemStepServices({ cwd: cloneCwd, projectCwd: '/project', task: 'Review PR', gitProvider,
      runPaths: { ...buildRunPaths(runDirectory, 'run'),
        ...(runRootAbs === undefined ? {} : { runRootAbs }) },
      prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha: 'a'.repeat(40),
        headRepositoryUrl: '/remote', headRepositoryPushUrls: ['/remote'] },
    });
    const config = normalizeWorkflowConfig({ name: 'ci-recovery', initial_step: 'wait_ci', steps: [
      { name: 'wait_ci', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
    ] }, '/project');
    const state = createInitialState(config, { provider: 'mock', projectCwd: '/project' });
    state.systemContexts.set('wait_ci', { status: { number: 123, headSha, ci: { finished: true, passed: false } } });
    state.systemContexts.set('collect_ci_failure', { failure: failure() });
    state.structuredOutputs.set('investigate_ci', { verdict: 'external', summary: 'Runner outage confirmed' });
    return { service, state, fetchPrStatus, fetchPrCiFailure, rerunPrCi };
  }

  it('再実行前は通常pollingを保ち実行後は保存したPR・HEAD・旧attemptを状態取得へ渡す', async () => {
    const h = fixture();
    const statusInput: WorkflowSystemInput = { type: 'pr_status', source: 'current_pr', as: 'status',
      rerun_from: '{effect:rerun_ci.rerun_ci.rerun}' };
    expect(await h.service.resolveSystemInput(statusInput, h.state)).toMatchObject({ rerunHeadChanged: false, rerunHeadChangeReason: '' });
    expect(h.fetchPrStatus).toHaveBeenLastCalledWith(123, '/project', { ci: 'auto', signal: undefined });
    const rerun = { number: 123, headSha, runs: [{ id: 10, attempt: 1 }] };
    h.state.effectResults.set('rerun_ci', { rerun_ci: { success: true, rerun } });
    await h.service.resolveSystemInput(statusInput, h.state);
    expect(h.fetchPrStatus).toHaveBeenLastCalledWith(123, '/project', { ci: 'auto', signal: undefined, rerun });
  });

  it('再実行が失敗して結果にrerunがない場合も現在のPR状態を取得する', async () => {
    const h = fixture();
    h.state.effectResults.set('rerun_ci', { rerun_ci: { success: false, failed: true, headChanged: true } });
    const statusInput: WorkflowSystemInput = { type: 'pr_status', source: 'current_pr', as: 'status',
      rerun_from: '{effect:rerun_ci.rerun_ci.rerun}' };

    expect(await h.service.resolveSystemInput(statusInput, h.state)).toMatchObject({ number: 123, headSha });
    expect(h.fetchPrStatus).toHaveBeenCalledWith(123, '/project', { ci: 'auto', signal: undefined });
  });

  it('停止コメント用の参照情報にログ全文を複製せず再実行エラーは調査へ渡す', async () => {
    const h = fixture();
    h.state.stepIterations.set('rerun_ci', 1);
    h.state.effectResults.set('rerun_ci', { rerun_ci: { success: false, error: 'HTTP 403: rerun denied' } });
    const result = await h.service.resolveSystemInput(input, h.state);
    expect(result).toMatchObject({ checks: failure().checks, rerunCount: 1, recoveryError: 'HTTP 403: rerun denied' });
    const details = JSON.parse((result as { details: string }).details);
    expect(details).toMatchObject({ checks: [{ name: 'unit', jobs: [{ id: 20, url: expect.any(String) }] }],
      recoveryError: 'HTTP 403: rerun denied' });
    expect(Object.hasOwn(details.checks[0].jobs[0], 'log')).toBe(false);
  });

  it('保存した索引とjobログを再取得後も同じrunから参照できる', async () => {
    const h = fixture();
    const first = await h.service.resolveSystemInput(input, h.state) as { promptEvidence: string };
    const indexPath = /^Evidence index: (.+)$/m.exec(first.promptEvidence)?.[1];
    expect(indexPath).toBeDefined();
    const index = JSON.parse(readFileSync(indexPath!, 'utf8')) as {
      checks: Array<{ jobs: Array<{ logPath: string }> }>;
    };
    expect(readFileSync(index.checks[0]!.jobs[0]!.logPath, 'utf8')).toContain('math.test.ts > adds');
    const restored = JSON.parse(JSON.stringify(first)) as { promptEvidence: string };
    expect(readFileSync(/^Evidence index: (.+)$/m.exec(restored.promptEvidence)![1]!, 'utf8')).toBe(
      readFileSync(indexPath!, 'utf8'));

    const resumed = await fixture().service.resolveSystemInput(input, h.state) as { promptEvidence: string };
    expect(/^Evidence index: (.+)$/m.exec(resumed.promptEvidence)?.[1]).toBe(indexPath);
    expect(readdirSync(join(runDirectory, '.takt', 'runs', 'run', 'ci-evidence'))
      .filter((name) => name.endsWith('.log'))).toHaveLength(1);
  });

  it('別Gitリポジトリの原本とnested workspaceの表示viewをgit add -Aから保護する', async () => {
    const projectRoot = join(runDirectory, 'project');
    const cloneRoot = join(runDirectory, 'clone');
    mkdirSync(projectRoot);
    mkdirSync(cloneRoot);
    for (const root of [projectRoot, cloneRoot]) execFileSync('git', ['init', '-q'], { cwd: root });
    const runRootAbs = join(projectRoot, '.takt', 'runs', 'run');
    const cloneCwd = join(cloneRoot, 'nested [draft]');
    const h = fixture(true, runRootAbs, cloneCwd);

    const result = await h.service.resolveSystemInput(input, h.state) as { complete: boolean; promptEvidence: string };
    expect(result.complete).toBe(true);
    const canonicalDirectory = join(runRootAbs, 'ci-evidence');
    const viewDirectory = join(cloneCwd, '.takt', 'runs', 'run', 'ci-evidence');
    for (const directory of [canonicalDirectory, viewDirectory]) {
      expect(readdirSync(directory).filter((name) => name.endsWith('.json') || name.endsWith('.log'))).toHaveLength(2);
    }
    expect(result.promptEvidence).toContain(viewDirectory);
    for (const [root, directory] of [[projectRoot, canonicalDirectory], [cloneRoot, viewDirectory]] as const) {
      execFileSync('git', ['add', '-A'], { cwd: root });
      const staged = execFileSync('git', ['diff', '--cached', '--name-only', '-z'], { cwd: root, encoding: 'utf8' })
        .split('\0').filter(Boolean);
      const evidencePrefix = `${relative(root, directory).split(sep).join('/')}/`;
      expect(staged.filter((file) => file.startsWith(evidencePrefix))).toEqual([]);
    }
  });

  it.each(['canonical', 'view'] as const)('%sのGit ignoreを拒否されたら両方の保存先に証拠本文を残さない', async (rejected) => {
    const projectRoot = join(runDirectory, 'project');
    const cloneRoot = join(runDirectory, 'clone');
    mkdirSync(projectRoot);
    mkdirSync(cloneRoot);
    for (const root of [projectRoot, cloneRoot]) execFileSync('git', ['init', '-q'], { cwd: root });
    const runRootAbs = join(projectRoot, '.takt', 'runs', 'run');
    const rejectedRoot = rejected === 'canonical' ? projectRoot : cloneRoot;
    writeFileSync(join(rejectedRoot, '.gitignore'), [
      '!/.takt/', '!/.takt/runs/', '!/.takt/runs/run/', '!/.takt/runs/run/ci-evidence/', '',
    ].join('\n'));
    const h = fixture(true, runRootAbs);

    const result = await h.service.resolveSystemInput(input, h.state);
    expect(result).toMatchObject({ complete: false,
      unavailable: expect.arrayContaining([expect.objectContaining({ name: 'CI evidence storage' })]) });
    const canonicalDirectory = join(runRootAbs, 'ci-evidence');
    const viewDirectory = join(cloneRoot, '.takt', 'runs', 'run', 'ci-evidence');
    for (const directory of [canonicalDirectory, viewDirectory]) {
      expect(readdirSync(directory)).toEqual([]);
    }
  });

  it('jobログの書込が途中で失敗しても不完全な最終ファイルを公開せず同じrunで再試行できる', async () => {
    const h = fixture();
    failFirstEvidenceWrite = true;
    try {
      const first = await h.service.resolveSystemInput(input, h.state);
      expect(first).toMatchObject({ complete: false,
        unavailable: expect.arrayContaining([expect.objectContaining({ name: 'CI evidence storage' })]) });
      const canonicalDirectory = join(runDirectory, '.takt', 'runs', 'run', 'ci-evidence');
      expect(readdirSync(canonicalDirectory)).toEqual([]);
    } finally {
      failFirstEvidenceWrite = false;
    }
    const resumed = await h.service.resolveSystemInput(input, h.state) as { complete: boolean; promptEvidence: string };
    expect(resumed.complete).toBe(true);
    const manifestPath = /^Evidence index: (.+)$/m.exec(resumed.promptEvidence)![1]!;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      checks: Array<{ jobs: Array<{ logPath: string }> }>;
    };
    expect(readFileSync(manifest.checks[0]!.jobs[0]!.logPath, 'utf8')).toBe(failure().checks[0]!.jobs[0]!.log);
  });

  it('索引を保存できなければ不完全な証拠として再実行を拒否する', async () => {
    const blocked = join(runDirectory, 'blocked');
    writeFileSync(blocked, 'file');
    const h = fixture(true, blocked);
    const result = await h.service.resolveSystemInput(input, h.state);
    expect(result).toMatchObject({ complete: false,
      unavailable: expect.arrayContaining([expect.objectContaining({ name: 'CI evidence storage' })]) });
    h.state.systemContexts.set('collect_ci_failure', { failure: result });
    expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: result }, h.state))
      .toMatchObject({ success: false });
    expect(h.rerunPrCi).not.toHaveBeenCalled();
  });

  it('clone側の表示viewを作れなければ原本への保存前に再実行を拒否する', async () => {
    const h = fixture();
    writeFileSync(join(runDirectory, 'clone', '.takt'), 'blocked');
    const result = await h.service.resolveSystemInput(input, h.state);
    expect(result).toMatchObject({ complete: false,
      unavailable: expect.arrayContaining([expect.objectContaining({ name: 'CI evidence storage' })]) });
    expect(readdirSync(join(runDirectory, '.takt', 'runs', 'run', 'ci-evidence'))
      .filter((name) => name.endsWith('.log'))).toHaveLength(0);
    h.state.systemContexts.set('collect_ci_failure', { failure: result });
    expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: result }, h.state))
      .toMatchObject({ success: false });
    expect(h.rerunPrCi).not.toHaveBeenCalled();
  });

  it('clone側の既存logがsymlinkなら外部の証拠を参照せず不完全とする', async () => {
    const h = fixture();
    const first = await h.service.resolveSystemInput(input, h.state) as { promptEvidence: string };
    const indexPath = /^Evidence index: (.+)$/m.exec(first.promptEvidence)![1]!;
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      checks: Array<{ jobs: Array<{ logPath: string }> }>;
    };
    const viewLog = index.checks[0]!.jobs[0]!.logPath;
    const canonicalDirectory = join(runDirectory, '.takt', 'runs', 'run', 'ci-evidence');
    const canonicalLog = join(canonicalDirectory,
      readdirSync(canonicalDirectory).find((name) => name.endsWith('.log'))!);
    unlinkSync(viewLog);
    symlinkSync(canonicalLog, viewLog, 'file');

    const result = await h.service.resolveSystemInput(input, h.state);
    expect(result).toMatchObject({ complete: false,
      unavailable: expect.arrayContaining([expect.objectContaining({ name: 'CI evidence storage' })]) });
  });

  it('取得した失敗jobにログが欠ける場合は索引に理由を残しcompleteをfalseにする', async () => {
    const h = fixture();
    h.fetchPrCiFailure.mockResolvedValue({ ...failure(), checks: [{ ...failure().checks[0]!,
      jobs: [{ id: 20, name: 'unit', url: 'https://github.com/org/repo/actions/runs/10/job/20', log: '' }] }] });
    const result = await h.service.resolveSystemInput(input, h.state) as {
      complete: boolean; promptEvidence: string;
    };
    expect(result.complete).toBe(false);
    const indexPath = /^Evidence index: (.+)$/m.exec(result.promptEvidence)?.[1];
    const index = JSON.parse(readFileSync(indexPath!, 'utf8')) as {
      unavailable: Array<{ reason: string }>; checks: Array<{ jobs: Array<{ logPath: string | null }> }>;
    };
    expect(index.unavailable).toHaveLength(1);
    expect(index.checks[0]!.jobs[0]!.logPath).toBeNull();
  });

  describe('兄弟失敗取消と外部の失敗チェックを含む証拠', () => {
    const run = failure().checks[0]!.run;
    const cancelledBySiblingJob = { id: 22, name: 'e2e', url: `${run.url}/job/22`, cancelledBySibling: true };
    const external = [{ name: 'third-party', url: 'https://ci.example.test/builds/1' }];
    const mixedWithFailFast = (): PrCiFailure => ({ ...failure(),
      checks: [...failure().checks, { name: 'e2e', run, jobs: [cancelledBySiblingJob] }] });

    it('外部の失敗チェックを不足証拠にせず、索引・調査prompt・停止コメント用の情報へ区別して渡す', async () => {
      const h = fixture();
      h.fetchPrCiFailure.mockResolvedValue({ ...failure(), external });

      const result = await h.service.resolveSystemInput(input, h.state) as PrCiFailure & {
        promptEvidence: string; details: string;
      };
      expect(result).toMatchObject({ complete: true, unavailable: [], external });
      const [summary, ...notes] = result.promptEvidence.split('\n').slice(0, -1);
      for (const count of ['complete=true', 'unique job logs=1', 'external checks=1', 'unavailable=0']) {
        expect(summary).toContain(count);
      }
      // The index marks these with `external`; the prompt must say what the field means.
      expect(notes.some((note) => note.includes('external'))).toBe(true);
      const index = JSON.parse(readFileSync(/^Evidence index: (.+)$/m.exec(result.promptEvidence)![1]!, 'utf8')) as {
        complete: boolean; external: typeof external; unavailable: unknown[];
      };
      expect(index).toMatchObject({ complete: true, external, unavailable: [] });
      expect(JSON.parse(result.details)).toMatchObject({ external, unavailable: [] });
    });

    it('兄弟失敗取消と外部の失敗チェックがない証拠のpromptには区別の注記を足さない', async () => {
      const h = fixture();
      const result = await h.service.resolveSystemInput(input, h.state) as { promptEvidence: string };
      expect(result.promptEvidence).toContain('cancelled by sibling jobs=0');
      expect(result.promptEvidence).toContain('external checks=0');
      expect(result.promptEvidence).not.toContain('cancelledBySibling');
      expect(result.promptEvidence.split('\n')).toHaveLength(2);
    });

    it('外部要因と判断された証拠は、外部の失敗チェックが混ざっていても再実行できる', async () => {
      const h = fixture();
      h.fetchPrCiFailure.mockResolvedValue({ ...failure(), external });
      const collected = await h.service.resolveSystemInput(input, h.state) as PrCiFailure;
      h.state.systemContexts.set('collect_ci_failure', { failure: collected });
      h.state.currentStep = 'rerun_ci';

      expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: collected }, h.state))
        .toMatchObject({ success: true });
      expect(h.rerunPrCi).toHaveBeenCalledOnce();
    });

    it('兄弟jobの失敗で取り消されたjobを不足証拠にせず索引と調査promptへ区別して渡し再実行も許可する', async () => {
      const h = fixture();
      h.fetchPrCiFailure.mockResolvedValue(mixedWithFailFast());

      const result = await h.service.resolveSystemInput(input, h.state) as PrCiFailure & {
        promptEvidence: string; details: string;
      };
      expect(result).toMatchObject({ complete: true, unavailable: [] });
      const [summary, ...notes] = result.promptEvidence.split('\n').slice(0, -1);
      for (const count of ['complete=true', 'unique job logs=1', 'cancelled by sibling jobs=1', 'unavailable=0']) {
        expect(summary).toContain(count);
      }
      expect(notes.some((note) => note.includes('cancelledBySibling'))).toBe(true);
      const index = JSON.parse(readFileSync(/^Evidence index: (.+)$/m.exec(result.promptEvidence)![1]!, 'utf8')) as {
        complete: boolean; unavailable: unknown[];
        checks: Array<{ jobs: Array<{ id: number; logPath: string | null; cancelledBySibling?: boolean }> }>;
      };
      expect(index).toMatchObject({ complete: true, unavailable: [] });
      expect(index.checks.map(({ jobs }) => jobs)).toEqual([
        [{ id: 20, name: 'unit', url: `${run.url}/job/20`, logPath: expect.any(String) }],
        [{ id: 22, name: 'e2e', url: `${run.url}/job/22`, logPath: null, cancelledBySibling: true }],
      ]);
      expect(JSON.parse(result.details)).toMatchObject({ unavailable: [],
        checks: [{ jobs: [{ id: 20 }] }, { jobs: [{ id: 22, cancelledBySibling: true }] }] });

      h.state.systemContexts.set('wait_ci', { status: { headSha } });
      h.state.systemContexts.set('collect_ci_failure', { failure: result });
      h.state.structuredOutputs.set('investigate_ci', { verdict: 'external', summary: 'Transient runner failure' });
      h.state.currentStep = 'rerun_ci';
      expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: result }, h.state))
        .toMatchObject({ success: true });
      expect(h.rerunPrCi).toHaveBeenCalledOnce();
    });

    it('同じrunに兄弟失敗ログがないcancelledBySiblingだけの証拠は不完全のまま再実行しない', async () => {
      const h = fixture();
      const orphanCancelled: PrCiFailure = { ...failure(), checks: [{ name: 'e2e', run, jobs: [cancelledBySiblingJob] }] };
      h.fetchPrCiFailure.mockResolvedValue(orphanCancelled);

      const collected = await h.service.resolveSystemInput(input, h.state) as PrCiFailure;
      expect(collected).toMatchObject({ complete: false,
        unavailable: [{ name: 'e2e', url: `${run.url}/job/22`, reason: expect.any(String) }] });
      h.state.systemContexts.set('wait_ci', { status: { headSha } });
      h.state.structuredOutputs.set('investigate_ci', { verdict: 'external', summary: 'Runner outage' });
      h.state.currentStep = 'rerun_ci';

      for (const evidence of [collected, orphanCancelled]) {
        expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: evidence }, h.state))
          .toMatchObject({ success: false });
      }
      expect(h.rerunPrCi).not.toHaveBeenCalled();
    });
  });

  it('jobのない複数checkを原本とclone側で同じ不足証拠として保持し再保存しても増やさない', async () => {
    const h = fixture();
    const run = failure().checks[0]!.run;
    h.fetchPrCiFailure.mockResolvedValue({ ...failure(), checks: [
      { name: 'unit', run, jobs: [] },
      { name: 'lint', run, jobs: [] },
    ] });

    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await h.service.resolveSystemInput(input, h.state) as {
        complete: boolean; unavailable: Array<{ name: string; url?: string; reason: string }>;
        checks: Array<{ name: string }>; promptEvidence: string;
      };
      const viewPath = /^Evidence index: (.+)$/m.exec(result.promptEvidence)?.[1];
      expect(viewPath).toBeDefined();
      const view = JSON.parse(readFileSync(viewPath!, 'utf8')) as typeof result;
      const canonicalDirectory = join(runDirectory, '.takt', 'runs', 'run', 'ci-evidence');
      const canonicalPath = join(canonicalDirectory,
        readdirSync(canonicalDirectory).find((name) => name.endsWith('.json'))!);
      const canonical = JSON.parse(readFileSync(canonicalPath, 'utf8')) as typeof result;
      expect(result.complete).toBe(false);
      expect(result.unavailable).toEqual([
        { name: 'unit', url: run.url, reason: 'Failed check has no job evidence' },
        { name: 'lint', url: run.url, reason: 'Failed check has no job evidence' },
      ]);
      expect(canonical.unavailable).toEqual(result.unavailable);
      expect(view.unavailable).toEqual(result.unavailable);
      expect(view.checks).toHaveLength(2);
      h.state.systemContexts.set('collect_ci_failure', { failure: result });
      expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: result }, h.state))
        .toMatchObject({ success: false });
      expect(h.rerunPrCi).not.toHaveBeenCalled();
    }
  });

  it('同じjob URLの取得失敗理由をcheckごとに原本とclone側へ一度だけ保存する', async () => {
    const h = fixture();
    const original = failure();
    const run = original.checks[0]!.run;
    const { log: _log, ...job } = original.checks[0]!.jobs[0]!;
    const unavailable = [
      { name: 'unit', url: job.url, reason: 'HTTP 403: cannot read log' },
      { name: 'lint', url: job.url, reason: 'HTTP 404: log unavailable' },
    ];
    h.fetchPrCiFailure.mockResolvedValue({ ...original, complete: false, checks: [
      { name: 'unit', run, jobs: [job] },
      { name: 'lint', run, jobs: [job] },
    ], unavailable });

    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await h.service.resolveSystemInput(input, h.state) as {
        complete: boolean; unavailable: typeof unavailable; promptEvidence: string;
      };
      const viewPath = /^Evidence index: (.+)$/m.exec(result.promptEvidence)?.[1];
      expect(viewPath).toBeDefined();
      const view = JSON.parse(readFileSync(viewPath!, 'utf8')) as {
        unavailable: typeof unavailable; checks: Array<{ jobs: Array<{ logPath: string | null }> }>;
      };
      const canonicalDirectory = join(runDirectory, '.takt', 'runs', 'run', 'ci-evidence');
      const manifests = readdirSync(canonicalDirectory).filter((name) => name.endsWith('.json'));
      expect(manifests).toHaveLength(1);
      const canonical = JSON.parse(readFileSync(join(canonicalDirectory, manifests[0]!), 'utf8')) as typeof view;
      expect(result.complete).toBe(false);
      expect(result.unavailable).toEqual(unavailable);
      expect(canonical.unavailable).toEqual(unavailable);
      expect(view.unavailable).toEqual(unavailable);
      expect(view.checks).toHaveLength(2);
      expect(view.checks.flatMap(({ jobs }) => jobs.map(({ logPath }) => logPath))).toEqual([null, null]);
    }
  });

  it('証拠保存前のキャンセルを証拠不足へ変換しない', async () => {
    const h = fixture();
    const controller = new AbortController();
    controller.abort();
    await expect(h.service.resolveSystemInput(input, h.state, 'collect_ci_failure', {
      cache: new Map(), resolvedBindings: new Map(), prStatusFetchOptions: { signal: controller.signal },
    })).rejects.toBe(controller.signal.reason);
    expect(readdirSync(runDirectory)).toEqual(['clone']);
  });

  it('再実行後の失敗調査にも旧attemptの識別情報を渡して最新の失敗を取得する', async () => {
    const h = fixture();
    const rerun = { number: 123, headSha, runs: [{ id: 10, attempt: 1 }] };
    h.state.effectResults.set('rerun_ci', { rerun_ci: { success: true, rerun } });
    await h.service.resolveSystemInput(input, h.state);
    expect(h.fetchPrCiFailure).toHaveBeenCalledWith(123, headSha, '/project', { signal: undefined, rerun });
  });

  it('Cacciaが新HEADを返した後は古い再実行情報をpollingと失敗証拠へ渡さず使用済み予算は保持する', async () => {
    const h = fixture();
    const statusInput: WorkflowSystemInput = { type: 'pr_status', source: 'current_pr', as: 'status',
      rerun_from: '{effect:rerun_ci.rerun_ci.rerun}' };
    const rerun = { number: 123, headSha, runs: [{ id: 10, attempt: 1 }] };
    h.state.effectResults.set('caccia', { caccia: { success: true, headSha } });
    h.state.effectResults.set('rerun_ci', { rerun_ci: { success: true, rerun } });
    await h.service.resolveSystemInput(statusInput, h.state);
    expect(h.fetchPrStatus).toHaveBeenLastCalledWith(123, '/project', { ci: 'auto', signal: undefined, rerun });

    const newHead = 'c'.repeat(40);
    h.state.effectResults.set('caccia', { caccia: { success: true, headSha: newHead } });
    h.state.stepIterations.set('push_ci_fix', 2);
    h.fetchPrStatus.mockResolvedValue({ number: 123, headSha: newHead, ci: { finished: true, passed: false },
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: false });
    const latestFailure = { ...failure(), headSha: newHead,
      checks: [{ ...failure().checks[0]!, run: { ...failure().checks[0]!.run, headSha: newHead, id: 11 } }] };
    h.fetchPrCiFailure.mockResolvedValue(latestFailure);
    await h.service.resolveSystemInput(statusInput, h.state);
    expect(h.fetchPrStatus).toHaveBeenLastCalledWith(123, '/project', { ci: 'auto', signal: undefined });
    h.state.systemContexts.set('wait_ci', { status: { headSha: newHead, ci: { finished: true, passed: false } } });
    const latestInput: WorkflowSystemInput = { ...input, head_sha: '{effect:caccia.caccia.headSha}' };
    expect(await h.service.resolveSystemInput(latestInput, h.state)).toMatchObject({ headSha: newHead,
      checks: latestFailure.checks, fixRounds: 2, rerunCount: 1 });
    expect(h.fetchPrCiFailure).toHaveBeenLastCalledWith(123, newHead, '/project', { signal: undefined });
    expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: latestFailure }, h.state))
      .toMatchObject({ success: false });
    expect(h.rerunPrCi).not.toHaveBeenCalled();
  });

  it('別名ステップの再実行結果も回数とエラーに反映する', async () => {
    const h = fixture();
    h.state.effectResults.set('retry_ci', { rerun_ci: { success: false, error: 'HTTP 403: rerun denied' } });
    expect(await h.service.resolveSystemInput(input, h.state)).toMatchObject({
      rerunCount: 1, recoveryError: 'HTTP 403: rerun denied',
    });
  });

  it('初期contextのHEADを使わず失敗した最新HEADと対象PRをProviderへ渡す', async () => {
    const h = fixture();
    const result = await h.service.resolveSystemInput(input, h.state, 'collect_ci_failure');
    expect(result).toMatchObject(failure());
    expect(h.fetchPrCiFailure).toHaveBeenCalledWith(123, headSha, '/project', expect.anything());
  });

  it('初回pushとCacciaを修正予算に数えずHEAD更新後も回復pushの2周を保持する', async () => {
    const h = fixture();
    h.state.stepIterations.set('push', 1);
    h.state.stepIterations.set('caccia', 3);
    h.state.stepIterations.set('push_ci_fix', 2);
    expect(await h.service.resolveSystemInput(input, h.state, 'collect_ci_failure'))
      .toMatchObject({ fixRounds: 2, rerunCount: 0 });
  });

  it('未対応Providerを具体的な証拠不足として返す', async () => {
    const h = fixture(false);
    expect(await h.service.resolveSystemInput(input, h.state, 'collect_ci_failure'))
      .toMatchObject({ complete: false, unavailable: expect.arrayContaining([expect.objectContaining({ reason: expect.any(String) })]) });
  });

  it('外部要因判断なら修正2周後も失敗runの再実行を受け付ける', async () => {
    const h = fixture();
    h.state.stepIterations.set('push_ci_fix', 2);
    h.state.stepIterations.set('rerun_ci', 1);
    expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: failure() }, h.state))
      .toMatchObject({ success: true, rerun: { number: 123, headSha, runs: [{ id: 10, attempt: 1 }] } });
    expect(h.rerunPrCi).toHaveBeenCalledOnce();
  });

  it('別名ステップで再実行済みなら新しいattemptの証拠でも二度目を拒否する', async () => {
    const h = fixture();
    h.state.currentStep = 'retry_ci_again';
    h.state.stepIterations.set('retry_ci_again', 1);
    h.state.effectResults.set('retry_ci', { rerun_ci: { success: true,
      rerun: { number: 123, headSha, runs: [{ id: 10, attempt: 1 }] } } });
    const latestFailure = failure();
    latestFailure.checks[0]!.run.attempt = 2;
    expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: latestFailure }, h.state))
      .toMatchObject({ success: false, error: 'CI rerun budget is exhausted' });
    expect(h.rerunPrCi).not.toHaveBeenCalled();
    expect(h.fetchPrStatus).not.toHaveBeenCalled();
  });

  it('別名ステップの二周目は保存結果がなくても再実行しない', async () => {
    const h = fixture();
    h.state.currentStep = 'retry_ci';
    h.state.stepIterations.set('retry_ci', 2);
    expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: failure() }, h.state))
      .toMatchObject({ success: false, error: 'CI rerun budget is exhausted' });
    expect(h.rerunPrCi).not.toHaveBeenCalled();
  });

  it('現在HEADが変わっていれば再実行前に拒否する', async () => {
    const h = fixture();
    h.fetchPrStatus.mockResolvedValueOnce({ number: 123, headSha: 'c'.repeat(40), ci: { finished: true, passed: true },
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', merged: false });
    expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: failure() }, h.state))
      .toMatchObject({ success: false, headChanged: true });
    expect(h.rerunPrCi).not.toHaveBeenCalled();
    expect(h.fetchPrStatus).toHaveBeenCalledWith(123, '/project', { signal: undefined });
  });

  it('現在HEADの取得失敗を一致扱いにせず再実行を拒否する', async () => {
    const h = fixture();
    h.fetchPrStatus.mockRejectedValueOnce(new Error('HTTP 403'));
    expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: failure() }, h.state))
      .toMatchObject({ success: false, error: 'HTTP 403' });
    expect(h.rerunPrCi).not.toHaveBeenCalled();
  });

  it.each(['defect', 'insufficient_evidence'])('判断が%sなら再実行を拒否する', async (verdict) => {
    const h = fixture();
    h.state.structuredOutputs.set('investigate_ci', { verdict, summary: 'Not an external outage' });
    expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: 123, failure: failure() }, h.state))
      .toMatchObject({ success: false });
    expect(h.rerunPrCi).not.toHaveBeenCalled();
  });

  it.each(['wrong-pr', 'incomplete-evidence', 'already-rerun', 'partial-rerun'])('%sではCI再実行を開始しない', async (condition) => {
    const h = fixture();
    const evidence = failure();
    if (condition === 'incomplete-evidence') evidence.complete = false;
    if (condition === 'already-rerun' || condition === 'partial-rerun') {
      h.state.stepIterations.set('rerun_ci', 2);
      h.state.effectResults.set('rerun_ci', { rerun_ci: { success: condition === 'already-rerun',
        rerun: { number: 123, headSha, runs: [{ id: 10, attempt: 1 }] } } });
    }
    expect(await h.service.executeEffect(effect, { type: 'rerun_ci', pr: condition === 'wrong-pr' ? 999 : 123,
      failure: evidence }, h.state)).toMatchObject({ success: false });
    expect(h.rerunPrCi).not.toHaveBeenCalled();
  });
});
