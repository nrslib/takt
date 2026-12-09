import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BuiltinProjectRuntime } from '../features/workerPool/builtinProjectRuntime.js';
import * as resolver from '../features/tasks/execute/resolveTask.js';
import * as taskExecution from '../features/tasks/execute/taskExecution.js';
import * as reportSnapshot from '../core/workflow/run/resume-report-snapshot.js';
import { TaskRunner } from '../infra/task/runner.js';
import { TaskStore } from '../infra/task/store.js';
import { TaskExecutionSupersededError } from '../infra/task/taskExecutionOwnership.js';
import { GoalStore } from '../infra/goals/store.js';
import { MockProvider } from '../infra/providers/mock.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';
import { getProjectExecutionOwner } from '../infra/task/project-execution-lock.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { deferred } from './helpers/controlledDaemon.js';

afterEach(() => { vi.restoreAllMocks(); invalidateGlobalConfigCache(); });

it.each([false, true])('keeps execution ownership after the real clone callback has saved its path (retry=%s)', async (retry) => {
  const directory = getGlobalConfigDir();
  const project = mkdtempSync(join(directory, 'task-ownership-'));
  const runner = new TaskRunner(project);
  const store = new TaskStore(project);
  const finished = vi.fn();
  const fatal = vi.fn();
  const releaseResolver = deferred<void>();
  const releaseProvider = deferred<void>();
  let siblingReleased = false;
  let siblingProgress = 0;
  let providerCalls = 0;
  let paused = false;
  let runtime: BuiltinProjectRuntime | undefined;
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    git('init', '--quiet', '--initial-branch=main');
    const tree = execFileSync('git', ['hash-object', '-t', 'tree', '-w', '--stdin'], { cwd: project, input: '', encoding: 'utf8' }).trim();
    const head = git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', tree, '-m', 'fixture');
    git('update-ref', 'refs/heads/main', head);
    writeFileSync(join(directory, 'config.yaml'), `provider: mock\nworktree_dir: ${JSON.stringify(join(project, 'clones'))}\n`);
    invalidateGlobalConfigCache();
    mkdirSync(join(project, '.takt/workflows'), { recursive: true });
    writeFileSync(join(project, '.takt/config.yaml'), 'provider: mock\nlanguage: en\nconcurrency: 3\n');
    writeFileSync(join(project, '.takt/workflows/ownership.yaml'), [
      'name: ownership', 'initial_step: work', 'steps:', '  - name: work', '    persona: coder',
      '    instruction: "{task}"', '    rules:', '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'));
    const goal = await new GoalStore(project).create(goalRecord());
    git('update-ref', `refs/heads/${goal.branch}`, head);
    const task = runner.addTask('owned clone work', { workflow: 'ownership', worktree: true,
      slug: 'owned-clone', goal_id: goal.id, base_branch: goal.branch });
    const sibling = runner.addTask('sibling ownership work', { workflow: 'ownership', worktree: false, goal_id: goal.id });
    const resolve = resolver.resolveTaskExecution;
    vi.spyOn(resolver, 'resolveTaskExecution').mockImplementation(async (...args) => {
      const result = await resolve(...args);
      if (args[0].name === task.name && !paused) {
        paused = true;
        await releaseResolver.promise;
      }
      return result;
    });
    vi.spyOn(MockProvider.prototype, 'setup').mockImplementation((config) => ({ call: async (prompt) => {
      if (prompt.includes('sibling ownership work')) {
        while (!siblingReleased) {
          siblingProgress++;
          await new Promise<void>((done) => setTimeout(done, 10));
        }
      } else {
        providerCalls++;
        await releaseProvider.promise;
      }
      return { persona: config.name, status: 'done', content: 'completed', timestamp: new Date() };
    } }));
    const rejected: { name: string; id: string | undefined; error: unknown }[] = [];
    const update = TaskRunner.prototype.updateRunningTaskExecution;
    vi.spyOn(TaskRunner.prototype, 'updateRunningTaskExecution').mockImplementation(function (this: TaskRunner, name, execution) {
      try { return update.call(this, name, execution); }
      catch (error) { rejected.push({ name, id: execution.executionId, error }); throw error; }
    });
    runtime = new BuiltinProjectRuntime(project, finished, fatal);
    expect(await runtime.start(sibling.name, 'builtin')).toEqual({ kind: 'started' });
    await vi.waitFor(() => expect(siblingProgress).toBeGreaterThan(1), { timeout: 30_000 });
    expect(await runtime.start(task.name, 'builtin')).toEqual({ kind: 'started' });
    await vi.waitFor(() => expect(paused).toBe(true), { timeout: 30_000 });
    const old = store.read().tasks.find((item) => item.name === task.name)!;
    expect(old.execution_id).toBeDefined();
    expect(old.worktree_path).toBeDefined();
    expect(existsSync(old.worktree_path!)).toBe(true);
    expect(old.branch).toBeDefined();
    expect(old.task_dir).toBeDefined();
    if (retry) {
      runner.forceFailRunningTask(task.name, { error: 'retry after clone path publication' });
      runner.requeueTask(task.name, ['failed'], { sourceRunSlug: null });
      expect(await runtime.start(task.name, 'builtin')).toEqual({ kind: 'started' });
      await vi.waitFor(() => expect(providerCalls).toBe(1), { timeout: 30_000 });
    }
    const current = store.read().tasks.find((item) => item.name === task.name)!;
    expect(current.execution_id === old.execution_id).toBe(!retry);
    expect(current).toMatchObject({ worktree_path: old.worktree_path, branch: old.branch, task_dir: old.task_dir });
    const before = siblingProgress;
    releaseResolver.resolve();
    if (retry) {
      await vi.waitFor(() => expect(rejected).toContainEqual({ name: task.name, id: old.execution_id,
        error: expect.any(TaskExecutionSupersededError) }));
      expect(store.read().tasks.find((item) => item.name === task.name)).toEqual(current);
      expect(finished).not.toHaveBeenCalledWith(task.name);
      expect(providerCalls).toBe(1);
    } else {
      await vi.waitFor(() => expect(providerCalls).toBe(1), { timeout: 30_000 });
      expect(rejected).toEqual([]);
    }
    await vi.waitFor(() => expect(siblingProgress).toBeGreaterThan(before));
    expect(await runtime.inspect()).toMatchObject({ available: true });
    expect(getProjectExecutionOwner(project)?.pid).toBe(process.pid);
    expect(fatal).not.toHaveBeenCalled();
    releaseProvider.resolve();
    await vi.waitFor(() => expect(store.read().tasks.find((item) => item.name === task.name)?.status)
      .toBe('completed'), { timeout: 30_000 });
    const completed = store.read().tasks.find((item) => item.name === task.name)!;
    expect(completed).toMatchObject({ execution_id: current.execution_id, worktree_path: current.worktree_path,
      branch: current.branch, task_dir: current.task_dir });
    if (retry) expect(completed.run_slug).toBe(current.run_slug);
    siblingReleased = true;
    await vi.waitFor(() => expect(store.read().tasks.find((item) => item.name === sibling.name)?.status)
      .toBe('completed'), { timeout: 30_000 });
    await vi.waitFor(() => expect(finished.mock.calls.filter(([name]) => name === task.name)).toHaveLength(1));
    expect(fatal).not.toHaveBeenCalled();
    console.info('Runtime ownership verified', JSON.stringify({ retry, pid: process.pid,
      oldId: old.execution_id, currentId: completed.execution_id, run: completed.run_slug,
      clone: completed.worktree_path, rejections: rejected.length, siblingProgress }));
  } finally {
    releaseResolver.resolve(); releaseProvider.resolve(); siblingReleased = true;
    try { await runtime?.close(); }
    finally { await rm(project, { recursive: true, force: true }); }
  }
}, 120_000);

it.each([
  { retry: false, cleaned: ['target-b'] }, { retry: true, cleaned: ['target-b'] },
  { retry: false, cleaned: [] }, { retry: true, cleaned: [] },
])('checks ownership before ordinary report inheritance (retry=$retry, cleaned=$cleaned)', async ({ retry, cleaned }) => {
  const directory = getGlobalConfigDir();
  const project = mkdtempSync(join(directory, 'cleanup-ownership-'));
  const runner = new TaskRunner(project);
  const store = new TaskStore(project);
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
    const git = (...args: string[]) => execFileSync('git', args,
      { cwd: project, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    git('init', '--quiet', '--initial-branch=main');
    const tree = execFileSync('git', ['hash-object', '-t', 'tree', '-w', '--stdin'],
      { cwd: project, input: '', encoding: 'utf8' }).trim();
    const head = git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', tree, '-m', 'fixture');
    git('update-ref', 'refs/heads/main', head);
    mkdirSync(join(project, '.takt/workflows'), { recursive: true });
    writeFileSync(join(project, '.takt/config.yaml'), 'provider: mock\nlanguage: en\nconcurrency: 3\n');
    writeFileSync(join(project, '.takt/workflows/cleanup-ownership.yaml'), [
      'name: cleanup-ownership', 'initial_step: work', 'steps:', '  - name: work', '    persona: coder',
      '    instruction: "{task}"', '    rules:', '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'));
    const goal = await new GoalStore(project).create(goalRecord());
    git('update-ref', `refs/heads/${goal.branch}`, head);
    const task = runner.addTask('ordinary cleanup work',
      { workflow: 'cleanup-ownership', worktree: false, goal_id: goal.id });
    const sibling = runner.addTask('sibling cleanup work',
      { workflow: 'cleanup-ownership', worktree: false, goal_id: goal.id });
    const readTask = () => store.read().tasks.find((item) => item.name === task.name)!;
    const seed = runner.claimTask(task.name, 'builtin');
    if (seed.kind !== 'claimed') throw new Error('Initial claim failed');
    runner.updateRunningTaskExecution(task.name, { executionId: seed.task.executionId, runSlug: 'target-b' });
    runner.forceFailRunningTask(task.name, { error: 'interrupted inheritance' });
    mkdirSync(join(project, '.takt/runs/source-run/reports'), { recursive: true });
    writeFileSync(join(project, '.takt/runs/source-run/reports/parent.md'), 'parent report');
    runner.requeueTask(task.name, ['failed'], { sourceRunSlug: 'source-run' });
    const inherit = vi.spyOn(reportSnapshot, 'inheritResumeReportSnapshot');
    vi.spyOn(reportSnapshot, 'cleanupResumeReportSnapshots').mockImplementation(async (options) => {
      expect(options.runSlugs).toContain('target-b');
      if (++cleanupCalls === 1) await releaseOld.promise;
      else await releaseNew.promise;
      return cleaned;
    });
    vi.spyOn(MockProvider.prototype, 'setup').mockImplementation((config) => ({ call: async (prompt, options) => {
      if (prompt.includes('sibling cleanup work')) {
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
      runner.forceFailRunningTask(task.name, { error: 'retry during cleanup' });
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
    console.info('Ordinary cleanup ownership verified', { retry, cleaned, pid: process.pid,
      oldId: old.execution_id, currentId: current.execution_id, inheritedRuns: inherit.mock.calls.map(([options]) => options.targetRunSlug) });
  } finally {
    releaseOld.resolve(); releaseNew.resolve(); advanceSibling.resolve(); releaseSibling.resolve();
    try { await runtime?.close(); }
    finally { await rm(project, { recursive: true, force: true }); }
  }
}, 120_000);
