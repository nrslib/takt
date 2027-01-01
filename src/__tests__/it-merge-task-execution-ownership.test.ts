import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BuiltinProjectRuntime } from '../features/workerPool/builtinProjectRuntime.js';
import * as taskExecution from '../features/tasks/execute/taskExecution.js';
import * as reportSnapshot from '../core/workflow/run/resume-report-snapshot.js';
import { executePersistedPrMergeTask, executePrWorkflow, resolveMergeSettings } from '../features/merge/index.js';
import * as mergeIdentity from '../features/merge/pr-merge-identity.js';
import { GoalAbortMonitor } from '../features/tasks/execute/goalAbortMonitor.js';
import { TaskRunner } from '../infra/task/runner.js';
import { TaskStore } from '../infra/task/store.js';
import { TaskExecutionSupersededError } from '../infra/task/taskExecutionOwnership.js';
import { GoalStore } from '../infra/goals/store.js';
import { GitHubProvider } from '../infra/github/GitHubProvider.js';
import { MockProvider } from '../infra/providers/mock.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';
import { getProjectExecutionOwner } from '../infra/task/project-execution-lock.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { deferred } from './helpers/controlledDaemon.js';

afterEach(() => { vi.restoreAllMocks(); invalidateGlobalConfigCache(); });

it.each([
  { retry: false, cleaned: ['target-b'] }, { retry: true, cleaned: ['target-b'] },
  { retry: false, cleaned: [] }, { retry: true, cleaned: [] },
])('checks ownership before merge report inheritance (retry=$retry, cleaned=$cleaned)', async ({ retry, cleaned }) => {
  const { project, runner, store, mergeInput, sibling, details } = await createFixture('success');
  const task = await runner.enqueuePrMergeTask(mergeInput);
  const readTask = () => store.read().tasks.find((item) => item.name === task.name)!;
  const releaseOld = deferred<void>();
  const releaseNew = deferred<void>();
  const siblingStarted = deferred<void>();
  const advanceSibling = deferred<void>();
  const siblingAdvanced = deferred<void>();
  const releaseSibling = deferred<void>();
  const finished = vi.fn();
  const fatal = vi.fn();
  const attempts: { id: string | undefined; error?: unknown }[] = [];
  let cleanupCalls = 0;
  let providerCalls = 0;
  let runtime: BuiltinProjectRuntime | undefined;
  try {
    const seed = runner.claimTask(task.name, 'builtin');
    if (seed.kind !== 'claimed') throw new Error('Initial merge claim failed');
    runner.updateRunningTaskExecution(task.name, { executionId: seed.task.executionId, runSlug: 'target-b' });
    runner.forceFailRunningTask(task.name, { error: 'interrupted inheritance' });
    mkdirSync(join(project, '.takt/runs/source-run/reports'), { recursive: true });
    writeFileSync(join(project, '.takt/runs/source-run/reports/parent.md'), 'parent report');
    runner.requeueTask(task.name, ['failed'], { sourceRunSlug: 'source-run' });
    vi.spyOn(GitHubProvider.prototype, 'fetchPrStatus').mockResolvedValue({
      number: details.number, merged: false, headSha: details.headSha,
      ci: { finished: true, passed: true }, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
    });
    const inherit = vi.spyOn(reportSnapshot, 'inheritResumeReportSnapshot');
    vi.spyOn(reportSnapshot, 'cleanupResumeReportSnapshots').mockImplementation(async (options) => {
      expect(options.runSlugs).toContain('target-b');
      if (++cleanupCalls === 1) await releaseOld.promise;
      else await releaseNew.promise;
      return cleaned;
    });
    vi.spyOn(MockProvider.prototype, 'setup').mockImplementation((config) => ({ call: async (prompt, options) => {
      if (prompt.includes('sibling merge ownership work')) {
        siblingStarted.resolve();
        await advanceSibling.promise;
        options.abortSignal?.throwIfAborted();
        siblingAdvanced.resolve();
        await releaseSibling.promise;
      } else providerCalls++;
      options.abortSignal?.throwIfAborted();
      return { persona: config.name, status: 'done', content: 'completed', timestamp: new Date() };
    } }));
    const execute = taskExecution.executeTaskAndCompleteWithDetails;
    vi.spyOn(taskExecution, 'executeTaskAndCompleteWithDetails').mockImplementation(async (...args) => {
      try {
        const result = await execute(...args);
        if (args[0].name === task.name) attempts.push({ id: args[0].executionId });
        return result;
      } catch (error) {
        if (args[0].name === task.name) attempts.push({ id: args[0].executionId, error });
        throw error;
      }
    });
    runtime = new BuiltinProjectRuntime(project, finished, fatal);
    expect(await runtime.start(sibling.name, 'builtin')).toEqual({ kind: 'started' });
    await siblingStarted.promise;
    expect(await runtime.start(task.name, 'builtin')).toEqual({ kind: 'started' });
    await vi.waitFor(() => expect(cleanupCalls).toBe(1), { timeout: 30_000 });
    const old = readTask();
    expect(old.report_cleanup_run_slugs).toContain('target-b');
    expect(inherit).not.toHaveBeenCalled();
    expect(providerCalls).toBe(0);
    if (retry) {
      runner.forceFailRunningTask(task.name, { error: 'retry during merge cleanup' });
      runner.requeueTask(task.name, ['failed'], { sourceRunSlug: 'source-run' });
      expect(await runtime.start(task.name, 'builtin')).toEqual({ kind: 'started' });
      await vi.waitFor(() => expect(cleanupCalls).toBe(2), { timeout: 30_000 });
    }
    const current = readTask();
    expect(current.execution_id === old.execution_id).toBe(!retry);
    releaseOld.resolve();
    await vi.waitFor(() => expect(attempts.some(({ id }) => id === old.execution_id)).toBe(true), { timeout: 30_000 });
    if (retry) {
      expect(inherit.mock.calls.filter(([options]) => options.targetRunSlug === old.run_slug)).toEqual([]);
      expect(providerCalls).toBe(0);
      expect(attempts.find(({ id }) => id === old.execution_id)?.error).toBeInstanceOf(TaskExecutionSupersededError);
      expect(readTask()).toEqual(current);
      expect(finished).not.toHaveBeenCalledWith(task.name);
    } else {
      expect(attempts.find(({ id }) => id === old.execution_id)?.error).toBeUndefined();
      expect(inherit).toHaveBeenCalledOnce();
      expect(providerCalls).toBe(1);
    }
    advanceSibling.resolve();
    await siblingAdvanced.promise;
    expect(store.read().tasks.find((item) => item.name === sibling.name)?.status).toBe('running');
    expect(await runtime.inspect()).toMatchObject({ available: true });
    expect(getProjectExecutionOwner(project)?.pid).toBe(process.pid);
    expect(fatal).not.toHaveBeenCalled();
    releaseNew.resolve();
    await vi.waitFor(() => expect(readTask().status).toBe('completed'), { timeout: 30_000 });
    expect(readTask().execution_id).toBe(current.execution_id);
    const remaining = current.report_cleanup_run_slugs!.filter((slug) => !cleaned.includes(slug));
    expect(readTask().report_cleanup_run_slugs).toEqual(remaining.length ? remaining : undefined);
    expect(inherit.mock.calls.map(([options]) => options.targetRunSlug)).toEqual([current.run_slug]);
    expect(readFileSync(join(project, '.takt/runs', current.run_slug!, 'reports/parent.md'), 'utf8')).toBe('parent report');
    expect(readFileSync(join(project, '.takt/runs/source-run/reports/parent.md'), 'utf8')).toBe('parent report');
    expect(providerCalls).toBe(1);
    releaseSibling.resolve();
    await vi.waitFor(() => expect(store.read().tasks.find((item) => item.name === sibling.name)?.status).toBe('completed'),
      { timeout: 30_000 });
    await vi.waitFor(() => expect(finished.mock.calls.filter(([name]) => name === task.name)).toHaveLength(1));
    expect(fatal).not.toHaveBeenCalled();
    console.info('Merge cleanup ownership verified', { retry, cleaned, pid: process.pid,
      oldId: old.execution_id, currentId: current.execution_id, inheritedRuns: inherit.mock.calls.map(([options]) => options.targetRunSlug) });
  } finally {
    releaseOld.resolve(); releaseNew.resolve(); advanceSibling.resolve(); releaseSibling.resolve();
    try { await runtime?.close(); }
    finally { await rm(project, { recursive: true, force: true }); }
  }
}, 120_000);

async function createFixture(outcome: 'success' | 'failure' | 'exception') {
  const directory = getGlobalConfigDir();
  const project = mkdtempSync(join(directory, 'merge-ownership-'));
  const git = (...args: string[]) => execFileSync('git', args,
    { cwd: project, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  git('init', '--quiet', '--initial-branch=main');
  const tree = execFileSync('git', ['hash-object', '-t', 'tree', '-w', '--stdin'],
    { cwd: project, input: '', encoding: 'utf8' }).trim();
  const head = git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', tree, '-m', 'fixture');
  git('update-ref', 'refs/heads/main', head);
  git('update-ref', 'refs/heads/feature/pr', head);
  writeFileSync(join(directory, 'config.yaml'), `provider: mock\nworktree_dir: ${JSON.stringify(join(project, 'clones'))}\n`);
  invalidateGlobalConfigCache();
  mkdirSync(join(project, '.takt/workflows'), { recursive: true });
  writeFileSync(join(project, '.takt/config.yaml'), 'provider: mock\nlanguage: en\nconcurrency: 3\n');
  for (const name of ['merge-ownership', 'sibling-ownership']) {
    writeFileSync(join(project, `.takt/workflows/${name}.yaml`), [
      `name: ${name}`, 'initial_step: work', 'steps:', '  - name: work', '    persona: coder',
      '    instruction: "{task}"', '    rules:', '      - condition: when(true)',
      `        next: ${name === 'merge-ownership' && outcome === 'failure' ? 'ABORT' : 'COMPLETE'}`,
    ].join('\n'));
  }
  const prUrl = 'https://github.com/org/repo/pull/123';
  const goals = new GoalStore(project);
  const goal = await goals.create({ ...goalRecord(), branch: 'feature/pr', status: 'awaiting_merge',
    pullRequest: { number: 123, url: prUrl },
    completion: { goalBranch: 'feature/pr', goalSha: head, targetBranch: 'main', summary: 'verified',
      instructions: [], humanChecks: 'Read the result', changeSummary: { filesChanged: 0, additions: 0,
        deletions: 0, files: [], truncated: false, totalsTruncated: false } } });
  const siblingGoal = await goals.create({ ...goalRecord(), id: '550e8400-e29b-41d4-a716-446655440001' });
  git('update-ref', `refs/heads/${siblingGoal.branch}`, head);
  const runner = new TaskRunner(project);
  const worktreePath = join(project, 'clones/merge');
  const mergeInput = { goalId: goal.id, prUrl, prNumber: 123,
    headBranch: goal.branch, baseBranch: 'main', headSha: head,
    headRepositoryUrl: project, headRepositoryPushUrls: [project], until: 'prepare' as const,
    workflow: 'merge-ownership', method: 'squash' as const, worktreePath, threatCheckMaxDiffBytes: 100_000 };
  const sibling = runner.addTask('sibling merge ownership work',
    { workflow: 'sibling-ownership', worktree: false, goal_id: siblingGoal.id });
  const details = { number: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha: head,
    headRepositoryUrl: project, headRepositoryPushUrls: [project], sameRepository: true };
  vi.spyOn(mergeIdentity, 'resolvePrMergeBaseRepositoryUrl').mockResolvedValue(project);
  const detailsSpy = vi.spyOn(GitHubProvider.prototype, 'fetchPrDetails').mockResolvedValue(details);
  vi.spyOn(GitHubProvider.prototype, 'checkCliStatus').mockReturnValue({ available: true });
  return { project, runner, store: new TaskStore(project), mergeInput, sibling, worktreePath, details, detailsSpy };
}

it('rejects an old merge before its intermediate update without changing the current claim', async () => {
  const { project, runner, store, mergeInput, detailsSpy } = await createFixture('success');
  const task = await runner.enqueuePrMergeTask(mergeInput);
  try {
    expect(task.executionId).toBeUndefined();
    const claimed = runner.claimTask(task.name, 'builtin');
    if (claimed.kind !== 'claimed') throw new Error('Merge claim failed');
    const old = claimed.task;
    expect(old.name).toBe(task.name);
    runner.forceFailRunningTask(task.name, { error: 'retry before merge update' });
    runner.requeueTask(task.name, ['failed'], { sourceRunSlug: null });
    const claim = runner.claimTask(task.name, 'builtin');
    expect(claim.kind).toBe('claimed');
    const current = store.read().tasks.find((item) => item.name === task.name)!;
    expect(current.execution_id).not.toBe(old.executionId);
    await expect(executePersistedPrMergeTask(old, runner, project)).rejects.toBeInstanceOf(TaskExecutionSupersededError);
    expect(store.read().tasks.find((item) => item.name === task.name)).toEqual(current);
    expect(detailsSpy).not.toHaveBeenCalled();
  } finally { await rm(project, { recursive: true, force: true }); }
});

it.each([
  { outcome: 'success', retry: false }, { outcome: 'success', retry: true },
  { outcome: 'failure', retry: false }, { outcome: 'failure', retry: true },
  { outcome: 'exception', retry: false }, { outcome: 'exception', retry: true },
] as const)('preserves merge ownership and runtime progress ($outcome, retry=$retry)', async ({ outcome, retry }) => {
  const { project, runner, store, mergeInput, sibling, worktreePath, details, detailsSpy } = await createFixture(outcome);
  const task = await runner.enqueuePrMergeTask(mergeInput);
  const releaseOld = deferred<void>();
  const releaseNew = deferred<void>();
  const siblingStarted = deferred<void>();
  const advanceSibling = deferred<void>();
  const siblingAdvanced = deferred<void>();
  const releaseSibling = deferred<void>();
  const finished = vi.fn();
  const fatal = vi.fn();
  const stop = vi.spyOn(GoalAbortMonitor.prototype, 'stop');
  const attempts: { id: string | undefined; error?: unknown; result?: taskExecution.TaskCompletionResult }[] = [];
  const rejected: { operation: string; id: string | undefined; error: unknown }[] = [];
  let statusCalls = 0;
  let detailsCalls = 0;
  let runtime: BuiltinProjectRuntime | undefined;
  const readTask = () => store.read().tasks.find((item) => item.name === task.name)!;
  try {
    detailsSpy.mockImplementation(async () => {
      if (++detailsCalls === 2) await releaseNew.promise;
      return details;
    });
    vi.spyOn(GitHubProvider.prototype, 'fetchPrStatus').mockImplementation(async () => {
      if (++statusCalls === 1) {
        await releaseOld.promise;
        if (outcome === 'exception') throw new Error('PR status unavailable');
      }
      return { number: details.number, merged: false, headSha: details.headSha,
        ci: { finished: true, passed: true }, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED' };
    });
    vi.spyOn(MockProvider.prototype, 'setup').mockImplementation((config) => ({ call: async (prompt, options) => {
      if (prompt.includes('sibling merge ownership work')) {
        siblingStarted.resolve();
        await advanceSibling.promise;
        options.abortSignal?.throwIfAborted();
        siblingAdvanced.resolve();
        await releaseSibling.promise;
      }
      options.abortSignal?.throwIfAborted();
      return { persona: config.name, status: 'done', content: 'completed', timestamp: new Date() };
    } }));
    const execute = taskExecution.executeTaskAndCompleteWithDetails;
    vi.spyOn(taskExecution, 'executeTaskAndCompleteWithDetails').mockImplementation(async (...args) => {
      try {
        const result = await execute(...args);
        if (args[0].name === task.name) attempts.push({ id: args[0].executionId, result });
        return result;
      } catch (error) {
        if (args[0].name === task.name) attempts.push({ id: args[0].executionId, error });
        throw error;
      }
    });
    for (const operation of ['completeTask', 'failTask'] as const) {
      const save = TaskRunner.prototype[operation];
      vi.spyOn(TaskRunner.prototype, operation).mockImplementation(function (this: TaskRunner, result) {
        try { return save.call(this, result); }
        catch (error) { rejected.push({ operation, id: result.task.executionId, error }); throw error; }
      });
    }
    runtime = new BuiltinProjectRuntime(project, finished, fatal);
    expect(await runtime.start(sibling.name, 'builtin')).toEqual({ kind: 'started' });
    await siblingStarted.promise;
    expect(await runtime.start(task.name, 'builtin')).toEqual({ kind: 'started' });
    await vi.waitFor(() => expect(statusCalls).toBe(1), { timeout: 30_000 });
    const old = readTask();
    expect(old.merge_clone_prepared).toBe(true);
    expect(old.worktree_path).toBe(worktreePath);
    expect(existsSync(worktreePath)).toBe(true);
    expect(old.run_slug).toBeDefined();
    if (retry) {
      runner.forceFailRunningTask(task.name, { error: 'retry before merge terminal save' });
      runner.requeueTask(task.name, ['failed'], { sourceRunSlug: null });
      expect(await runtime.start(task.name, 'builtin')).toEqual({ kind: 'started' });
      await vi.waitFor(() => expect(detailsCalls).toBe(2), { timeout: 30_000 });
    }
    const current = readTask();
    expect(current.execution_id === old.execution_id).toBe(!retry);
    expect(current.completion).toBeUndefined();
    releaseOld.resolve();
    await vi.waitFor(() => expect(attempts.some((attempt) => attempt.id === old.execution_id)).toBe(true), { timeout: 30_000 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const oldAttempt = attempts.find((attempt) => attempt.id === old.execution_id)!;
    if (retry) {
      console.info('Merge retry observation', JSON.stringify({ outcome, pid: process.pid,
        oldId: old.execution_id, currentId: current.execution_id,
        recordUnchanged: JSON.stringify(readTask()) === JSON.stringify(current),
        propagated: oldAttempt.error instanceof TaskExecutionSupersededError,
        fatalCalls: fatal.mock.calls.map(([error]) => error instanceof Error ? error.message : String(error)),
        rejected: rejected.map(({ operation }) => operation) }));
      expect(readTask()).toEqual(current);
      expect(rejected).toContainEqual({ operation: outcome === 'success' ? 'completeTask' : 'failTask',
        id: old.execution_id, error: expect.any(TaskExecutionSupersededError) });
      expect(fatal).not.toHaveBeenCalled();
      expect(oldAttempt.error).toBeInstanceOf(TaskExecutionSupersededError);
      expect(oldAttempt.result).toBeUndefined();
      expect(finished).not.toHaveBeenCalledWith(task.name);
    } else {
      expect(oldAttempt.error).toBeUndefined();
      expect(oldAttempt.result).toMatchObject({ success: outcome === 'success',
        completion: { success: outcome === 'success', mergeOutcome: outcome === 'success' ? 'prepared' : 'unresolved' } });
      if (outcome === 'exception') expect(readTask().completion?.failureReason).toContain('PR status unavailable');
      expect(rejected).toEqual([]);
    }
    expect(fatal).not.toHaveBeenCalled();
    expect(await runtime.inspect()).toMatchObject({ available: true });
    expect(getProjectExecutionOwner(project)?.pid).toBe(process.pid);
    advanceSibling.resolve();
    await siblingAdvanced.promise;
    expect(store.read().tasks.find((item) => item.name === sibling.name)?.status).toBe('running');
    expect(finished).not.toHaveBeenCalledWith(sibling.name);
    releaseNew.resolve();
    await vi.waitFor(() => expect(readTask().status).toBe(outcome === 'failure' || outcome === 'exception' && !retry
      ? 'failed' : 'completed'), { timeout: 30_000 });
    expect(readTask().execution_id).toBe(current.execution_id);
    if (retry) expect(readTask().run_slug).toBe(current.run_slug);
    releaseSibling.resolve();
    await vi.waitFor(() => expect(store.read().tasks.find((item) => item.name === sibling.name)?.status).toBe('completed'), { timeout: 30_000 });
    await vi.waitFor(() => {
      expect(finished.mock.calls.filter(([name]) => name === task.name)).toHaveLength(1);
      expect(finished.mock.calls.filter(([name]) => name === sibling.name)).toHaveLength(1);
      expect(stop).toHaveBeenCalledTimes(retry ? 3 : 2);
    });
    expect(fatal).not.toHaveBeenCalled();
    console.info('Merge ownership verified', JSON.stringify({ outcome, retry, pid: process.pid,
      oldId: old.execution_id, currentId: current.execution_id, rejected: rejected.map(({ operation }) => operation) }));
  } finally {
    releaseOld.resolve(); releaseNew.resolve(); advanceSibling.resolve(); releaseSibling.resolve();
    try { await runtime?.close(); }
    finally { await rm(project, { recursive: true, force: true }); }
  }
}, 120_000);

it.each([
  { outcome: 'success', retry: false }, { outcome: 'success', retry: true },
  { outcome: 'failure', retry: false }, { outcome: 'failure', retry: true },
  { outcome: 'exception', retry: false }, { outcome: 'exception', retry: true },
] as const)('preserves directly started merge ownership ($outcome, retry=$retry)', async ({ outcome, retry }) => {
  const { project, runner, store, sibling, details, detailsSpy } = await createFixture(outcome);
  const releaseOld = deferred<void>();
  const releaseNew = deferred<void>();
  const oldReady = deferred<void>();
  const newReady = deferred<void>();
  const siblingStarted = deferred<void>();
  const advanceSibling = deferred<void>();
  const siblingAdvanced = deferred<void>();
  const releaseSibling = deferred<void>();
  const fatal = vi.fn();
  const finished = vi.fn();
  const stop = vi.spyOn(GoalAbortMonitor.prototype, 'stop');
  let statusCalls = 0;
  let detailsCalls = 0;
  let runtime: BuiltinProjectRuntime | undefined;
  let pendingOld: Promise<unknown> | undefined;
  let pendingNew: Promise<unknown> | undefined;
  const start = vi.spyOn(TaskRunner.prototype, 'startPrMergeTask');
  try {
    detailsSpy.mockImplementation(async () => {
      if (++detailsCalls === 3) { newReady.resolve(); await releaseNew.promise; }
      return details;
    });
    vi.spyOn(GitHubProvider.prototype, 'fetchPrStatus').mockImplementation(async () => {
      if (++statusCalls === 1) {
        oldReady.resolve();
        await releaseOld.promise;
        if (outcome === 'exception') throw new Error('PR status unavailable');
      }
      return { number: 123, merged: false, headSha: details.headSha, ci: { finished: true, passed: true },
        mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED' };
    });
    vi.spyOn(MockProvider.prototype, 'setup').mockImplementation((config) => ({ call: async (prompt, options) => {
      if (prompt.includes('sibling merge ownership work')) {
        siblingStarted.resolve();
        await advanceSibling.promise;
        options.abortSignal?.throwIfAborted();
        siblingAdvanced.resolve();
        await releaseSibling.promise;
      }
      options.abortSignal?.throwIfAborted();
      return { persona: config.name, status: 'done', content: 'completed', timestamp: new Date() };
    } }));
    runtime = new BuiltinProjectRuntime(project, finished, fatal);
    expect(await runtime.start(sibling.name, 'builtin')).toEqual({ kind: 'started' });
    await siblingStarted.promise;
    const running = executePrWorkflow({ projectCwd: project, prNumber: 123,
      pullRequest: { hostname: 'github.com', owner: 'org', repo: 'repo', number: 123, url: 'https://github.com/org/repo/pull/123' },
      until: 'prepare', workflow: 'merge-ownership', settings: resolveMergeSettings({}), display: { outputMode: 'silent' } });
    const settled = running.then((result) => ({ result }), (error: unknown) => ({ error }));
    pendingOld = settled;
    await oldReady.promise;
    const old = store.read().tasks.find((task) => task.merge_task)!;
    const readTask = () => store.read().tasks.find((task) => task.name === old.name)!;
    expect(old.goal_id).toBeUndefined();
    expect(start.mock.results[0]?.value.executionId).toBe(old.execution_id);
    expect(old.merge_clone_prepared).toBe(true);
    expect(existsSync(old.worktree_path!)).toBe(true);
    if (retry) {
      runner.forceFailRunningTask(old.name, { error: 'retry direct merge' });
      runner.requeueTask(old.name, ['failed'], { sourceRunSlug: null });
      const claim = runner.claimTask(old.name, 'builtin');
      if (claim.kind !== 'claimed') throw new Error('Retry claim failed');
      pendingNew = taskExecution.executeTaskAndCompleteWithDetails(claim.task, runner, project,
        async () => { throw new Error('Merge must use its persisted execution path'); });
      const newOutcome = pendingNew.then(
        () => ({ kind: 'settled' as const }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      );
      const startup = await Promise.race([
        newReady.promise.then(() => ({ kind: 'ready' as const })),
        newOutcome,
      ]);
      if (startup.kind === 'rejected') throw startup.error;
      if (startup.kind === 'settled') throw new Error('New merge execution settled before fetching PR details');
    }
    const current = readTask();
    releaseOld.resolve();
    const observed = await settled;
    console.info('Direct merge observation', JSON.stringify({ outcome, retry, oldId: old.execution_id,
      currentId: current.execution_id, recordUnchanged: JSON.stringify(current) === JSON.stringify(readTask()),
      error: 'error' in observed && observed.error instanceof Error ? observed.error.name : undefined }));
    if (retry) {
      expect(readTask()).toEqual(current);
      expect(observed).toEqual({ error: expect.any(TaskExecutionSupersededError) });
      expect(existsSync(old.worktree_path!)).toBe(true);
      expect(current.execution_id).not.toBe(old.execution_id);
    } else if (outcome === 'exception') {
      expect(observed).toEqual({ error: expect.any(Error) });
      expect(readTask()).toMatchObject({ status: 'failed', completion: { success: false } });
      expect(readTask().completion?.failureReason).toContain('PR status unavailable');
    } else {
      expect(observed).toMatchObject({ result: { success: outcome === 'success',
        completion: { success: outcome === 'success' } } });
      expect(readTask()).toMatchObject({ status: outcome === 'success' ? 'completed' : 'failed',
        completion: { success: outcome === 'success' } });
    }
    expect(old.execution_id).toBeDefined();
    advanceSibling.resolve();
    await siblingAdvanced.promise;
    expect(await runtime.inspect()).toMatchObject({ available: true });
    expect(fatal).not.toHaveBeenCalled();
    releaseNew.resolve();
    if (pendingNew) {
      await expect(pendingNew).resolves.toMatchObject({ success: outcome !== 'failure' });
      expect(readTask().execution_id).toBe(current.execution_id);
      expect(readTask().status).toBe(outcome === 'failure' ? 'failed' : 'completed');
    }
    releaseSibling.resolve();
    await vi.waitFor(() => expect(store.read().tasks.find((task) => task.name === sibling.name)?.status).toBe('completed'));
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(retry ? 3 : 2));
    expect(fatal).not.toHaveBeenCalled();
  } finally {
    releaseOld.resolve(); releaseNew.resolve(); advanceSibling.resolve(); releaseSibling.resolve();
    await Promise.allSettled([pendingOld, pendingNew]);
    try { await runtime?.close(); }
    finally { await rm(project, { recursive: true, force: true }); }
  }
}, 120_000);
