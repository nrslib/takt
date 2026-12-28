import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeIsolatedStructuredInternalAgent } from '../agents/agent-usecases.js';
import { executePipeline } from '../features/pipeline/execute.js';
import { postExecutionFlow } from '../features/tasks/execute/postExecution.js';
import { executeTaskAndCompleteWithDetails } from '../features/tasks/execute/taskExecution.js';
import { runWorkflowExecution } from '../features/tasks/execute/workflowExecutionApi.js';
import { invalidateAllResolvedConfigCache, invalidateGlobalConfigCache } from '../infra/config/index.js';
import { initGitProvider } from '../infra/git/index.js';
import { GoalStore } from '../infra/goals/store.js';
import { runPrCommand } from '../infra/github/pr-command.js';
import { resetScenario, setMockScenario } from '../infra/mock/index.js';
import { beginRunSummary, createWorkflowPrSummary, saveCompletedArtifactRunSummary, saveCompletedRunSummary, saveIntegratedGoalSummary, savePublishedPrSummary } from '../infra/pr-summary/service.js';
import { listSummaryPages, readSummaryMetadata, readSummaryPage, summaryKey } from '../infra/pr-summary/store.js';
import { inspectSummaryPr, summaryPrTarget, updatePublicSummary } from '../infra/pr-summary/target.js';
import { TaskRunner } from '../infra/task/runner.js';
import * as conflictResolver from '../infra/service/runSyncConflictResolver.js';
import * as syncGit from '../infra/workflow/system/system-effect-git-helpers.js';
import { initDebugLogger, resetDebugLogger } from '../shared/utils/debug.js';
import { deferred } from './helpers/daemon-turn.js';
import { syncWithRootEffect } from '../infra/workflow/system/system-sync-effects.js';
import { GitHubProvider } from '../infra/github/GitHubProvider.js';
import { observeSummaryGitTrace } from './helpers/summary-git-trace.js';

vi.mock('../agents/agent-usecases.js', async (original) => ({
  ...await original<typeof import('../agents/agent-usecases.js')>(),
  executeIsolatedStructuredInternalAgent: vi.fn(),
}));
vi.mock('../infra/github/pr-command.js', () => ({ runPrCommand: vi.fn() }));

const url = 'https://github.com/example/summary-fixture/pull/3';
const start = '<!-- takt:pr-summary:start -->';
const original = 'Preserve the original PR body.';
const modelResult = {
  persona: 'pr-summary', status: 'done' as const, timestamp: new Date(), content: '',
  structuredOutput: { review: 'Check the recorded verification result.' },
};

describe('publication of a non-goal PR result summary', () => {
  let cwd: string;
  let base: string;
  let first: string;
  let second: string;
  let remoteHead: string;
  let body: string;
  let rejectEdit: boolean;

  function git(args: string[], input?: string): string {
    return execFileSync('git', args, {
      cwd, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' },
    }).trim();
  }

  async function publish(head: string, previousHead?: string) {
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head, previousHead, headBranch: 'feature',
      baseBranch: 'main', run: { task: 'Verify the updated files' } });
  }

  async function savedPage() {
    const pages = await listSummaryPages(cwd);
    expect(pages).toHaveLength(1);
    const key = pages[0]!.key;
    return { key, html: await readFile(join(cwd, '.takt', 'summaries', `${key}.html`), 'utf8') };
  }

  it.runIf(process.platform !== 'win32').each(['SYSTEM', 'GLOBAL'] as const)(
    'suppresses %s Git tracing while reading a local base and saving the summary', async (scope) => {
      const observed = observeSummaryGitTrace(cwd, cwd, scope);

      await publish(first);

      expect((await savedPage()).html).toContain(first);
      expect(body).toContain(start);
      const operations = observed();
      expect(operations).toEqual(expect.arrayContaining(['config', 'cat-file', 'merge-base', 'diff', 'ls-files', 'check-ignore']));
      expect(operations).not.toContain('fetch');
    },
  );

  it.runIf(process.platform !== 'win32')('suppresses Git tracing when saving a run without a PR', async () => {
    await writeFile(join(cwd, 'run-result.txt'), 'Run result\n');
    const observed = observeSummaryGitTrace(join(cwd, '.git'), cwd, 'GLOBAL');
    const runBase = await beginRunSummary(cwd, cwd);
    expect(runBase).toEqual({ kind: 'commit', sha: base });

    await saveCompletedRunSummary({ cwd, executionDirectory: cwd, base: runBase!, runId: 'local-run', task: 'Verify the run result' });

    expect((await savedPage()).html).toContain('run-result.txt');
    expect(runPrCommand).not.toHaveBeenCalled();
    expect(observed()).toEqual(expect.arrayContaining(['rev-parse', 'diff', 'ls-files', 'check-ignore']));
  });

  beforeEach(async () => {
    cwd = await realpath(await mkdtemp(join(tmpdir(), 'takt-summary-publication-')));
    await mkdir(join(cwd, '.takt'));
    await writeFile(join(cwd, '.takt', 'config.yaml'), 'provider: mock\n');
    vi.stubEnv('TAKT_CONFIG_DIR', join(cwd, '.takt', 'user'));
    vi.stubEnv('TAKT_PROVIDER', 'mock');
    invalidateAllResolvedConfigCache();
    invalidateGlobalConfigCache();

    git(['init', '-q', '-b', 'main']);
    git(['remote', 'add', 'origin', 'https://github.com/example/summary-fixture.git']);
    const empty = git(['mktree'], '');
    base = git(['commit-tree', empty, '-m', 'Base']);
    const firstBlob = git(['hash-object', '-w', '--stdin'], 'earlier result\n');
    const secondBlob = git(['hash-object', '-w', '--stdin'], 'later result\n');
    const firstTree = git(['mktree'], `100644 blob ${firstBlob}\tearlier.txt\n`);
    const secondTree = git(['mktree'], `100644 blob ${firstBlob}\tearlier.txt\n100644 blob ${secondBlob}\tlater.txt\n`);
    first = git(['commit-tree', firstTree, '-p', base, '-m', 'First change']);
    second = git(['commit-tree', secondTree, '-p', first, '-m', 'Second change']);
    git(['update-ref', 'refs/heads/main', base]);
    git(['update-ref', 'refs/heads/feature', second]);

    remoteHead = first;
    body = original;
    rejectEdit = false;
    vi.mocked(executeIsolatedStructuredInternalAgent).mockResolvedValue(modelResult);
    vi.mocked(runPrCommand).mockImplementation(async (args) => {
      expect(args[2]).toBe(url);
      if (args[1] === 'edit') {
        if (rejectEdit) throw new Error(`Host rejected the new description: ${args[4]}`);
        body = args[4]!;
        return '';
      }
      if (args[4] === 'body') return JSON.stringify({ body });
      return JSON.stringify({ url, headRefOid: remoteHead, headRefName: 'feature', baseRefOid: base, baseRefName: 'main' });
    });
  });

  afterEach(async () => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    invalidateAllResolvedConfigCache();
    invalidateGlobalConfigCache();
    await rm(cwd, { recursive: true, force: true });
  });

  it.each(['unborn', 'first commit', 'disabled', 'broken HEAD', 'failed', 'stopped'] as const)(
    'preserves the local queued task outcome and saves the eligible run summary (%s)', async (state) => {
      const project = join(cwd, 'standalone');
      const projectGit = (args: string[], input?: string) => git(['-C', project, ...args], input);
      await mkdir(join(project, '.takt'), { recursive: true });
      projectGit(['init', '-q', '-b', 'main']);
      await writeFile(join(project, '.takt', '.gitignore'), '*\n');
      await writeFile(join(project, '.takt', 'config.yaml'), 'provider: mock\n'
        + (state === 'disabled' ? 'pr_summary:\n  enabled: false\n' : ''));
      await writeFile(join(project, '.gitignore'), 'ignored.txt\n');
      if (state === 'broken HEAD') await writeFile(join(project, '.git', 'refs', 'heads', 'main'), `${'9'.repeat(40)}\n`);
      const runner = new TaskRunner(project);
      const task = runner.addTask('Save the local result', { workflow: 'default', worktree: false, auto_pr: false });
      const claim = runner.claimTask(task.name, 'builtin');
      if (claim.kind !== 'claimed') throw new Error('Expected a claimed task');
      const logFile = join(project, '.takt', 'summary-debug.log');
      const workflowFailureReason = 'Workflow failed after writing the report';
      let head: string | undefined;
      resetDebugLogger();
      initDebugLogger({ enabled: true, logFile });
      const result = await executeTaskAndCompleteWithDetails(claim.task, runner, project, async (request) => {
        expect(request.cwd).toBe(project);
        const runDirectory = join(project, '.takt', 'runs', request.reportDirName!);
        const reportDirectory = join(runDirectory, 'reports');
        const staged = 'Staged proof for the initial run';
        await writeFile(join(project, 'report.txt'), `${staged}\nUnstaged continuation\n`);
        const blob = projectGit(['hash-object', '-w', '--stdin'], `${staged}\n`);
        projectGit(['update-index', '--add', '--cacheinfo', '100644', blob, 'report.txt']);
        if (state === 'first commit') {
          head = projectGit(['commit-tree', projectGit(['write-tree']), '-m', 'First result']);
          projectGit(['update-ref', 'refs/heads/main', head]);
        }
        await writeFile(join(project, 'notes.txt'), 'Untracked proof\n');
        await writeFile(join(project, 'ignored.txt'), 'Ignored proof\n');
        await mkdir(reportDirectory, { recursive: true });
        await writeFile(join(reportDirectory, 'summary.md'), '## 要件充足\n- Save the local result：充足。\n');
        if (state === 'failed') return { success: false, reason: workflowFailureReason, runDirectory, reportDirectory };
        if (state === 'stopped') runner.requestTaskStop(undefined, claim.task.name, claim.task.executionId!);
        return { success: true, runDirectory, reportDirectory };
      }, undefined, { outputMode: 'silent' }).finally(resetDebugLogger);

      const saved = runner.listTaskStateItems().find(({ name }) => name === task.name);
      if (saved?.runSlug === undefined) throw new Error('Expected the saved task to identify its run');
      const key = summaryKey('run', saved.runSlug);
      if (state === 'failed' || state === 'stopped') {
        const expectedReason = state === 'failed' ? workflowFailureReason : expect.stringContaining('stopped by manager');
        expect(result).toMatchObject({ success: false, failureReason: expectedReason });
        expect(saved).toMatchObject({ status: 'failed', failure: { error: result.failureReason } });
        if (state === 'stopped') {
          expect(result).toMatchObject({ runSlug: saved.runSlug,
            completion: { success: false, interrupted: true, workflowResult: 'aborted', failureReason: result.failureReason } });
          expect(saved.completion).toEqual(result.completion);
        }
        await expect(lstat(join(project, '.takt', 'summaries', `${key}.html`))).rejects.toMatchObject({ code: 'ENOENT' });
        return;
      }

      expect(result.success).toBe(true);
      expect(saved.status).toBe('completed');
      const pages = await listSummaryPages(project);
      if (state === 'disabled' || state === 'broken HEAD') {
        expect(pages).toEqual([]);
        if (state === 'broken HEAD') expect(await readFile(logFile, 'utf8')).toContain('resolve-run-base');
      } else {
        expect(pages.map((page) => page.key)).toEqual([key]);
        const html = (await readSummaryPage(project, key))?.toString('utf8');
        for (const text of ['report.txt', 'Staged proof for the initial run', 'Unstaged continuation', 'Untracked proof',
          head ?? 'Commit unavailable']) expect(html).toContain(text);
        expect(html).not.toContain('Ignored proof');
      }
    },
  );

  async function publishArtifact(artifactName: string): Promise<string> {
    const runPath = `.takt/make/${artifactName}/.takt/runs/run-1`;
    const artifactRoot = join(cwd, '.takt', 'make', artifactName);
    const runDirectory = join(cwd, runPath);
    const reportDirectory = join(runDirectory, 'reports');
    await mkdir(join(artifactRoot, 'workflows'), { recursive: true });
    await mkdir(reportDirectory, { recursive: true });
    await writeFile(join(artifactRoot, 'workflows', 'review.yaml'), `name: ${artifactName}\n`);
    await writeFile(join(artifactRoot, 'workflows', 'unchanged.yaml'), 'name: unchanged\n');
    await writeFile(join(artifactRoot, 'workflows', 'added.yaml'), 'name: added\n');
    await writeFile(join(runDirectory, 'internal-only.yaml'), 'name: internal-only\n');
    await writeFile(join(reportDirectory, 'workflow-maker-doctor.md'), '## Validation\n\n- Result: PASS\n');
    await writeFile(join(reportDirectory, 'workflow-maker-review.md'), '## 判定\n\napproved\n');
    await symlink(join(runDirectory, 'internal-only.yaml'), join(artifactRoot, 'workflows', 'linked.yaml'));
    await saveCompletedArtifactRunSummary({ cwd, artifactRoot, runDirectory, reportDirectory, task: 'Review an artifact',
      baseline: [
        { relativePath: join('workflows', 'review.yaml'), content: 'name: previous\n' },
        { relativePath: join('workflows', 'unchanged.yaml'), content: 'name: unchanged\n' },
        { relativePath: join('workflows', 'removed.yaml'), content: 'name: removed\n' },
      ] });
    return summaryKey('run', runPath);
  }

  it('keeps each artifact run with the same run name and includes only changed regular files', async () => {
    const firstKey = await publishArtifact('artifact-a');
    const firstPath = join(cwd, '.takt', 'summaries', `${firstKey}.html`);
    const firstHtml = await readFile(firstPath, 'utf8');
    for (const text of [base, 'workflows/review.yaml', '+name: artifact-a', 'workflows/added.yaml', '+name: added',
      'workflows/removed.yaml', '-name: removed', 'workflow-maker-doctor.md — PASS', 'workflow-maker-review.md — approved']) {
      expect(firstHtml).toContain(text);
    }
    for (const text of ['internal-only', 'workflows/unchanged.yaml', 'workflows/linked.yaml']) expect(firstHtml).not.toContain(text);
    git(['symbolic-ref', 'HEAD', 'refs/heads/unborn']);
    const secondKey = await publishArtifact('artifact-b');
    expect(secondKey).not.toBe(firstKey);
    expect((await listSummaryPages(cwd)).map(({ key }) => key).sort()).toEqual([firstKey, secondKey].sort());
    expect(await readSummaryMetadata(cwd, secondKey)).toEqual({ title: 'Review an artifact' });
    const secondHtml = (await readSummaryPage(cwd, secondKey))?.toString('utf8');
    expect(secondHtml).toContain('Commit unavailable');
    expect(secondHtml).toContain('+name: artifact-b');
    expect(secondHtml).not.toContain('+name: artifact-a');
    expect(await readFile(firstPath, 'utf8')).toBe(firstHtml);
  });

  it.each(['disabled', 'blocked'])('isolates %s artifact summary storage from execution', async (mode) => {
    const storage = join(cwd, '.takt', 'summaries');
    if (mode === 'disabled') {
      await writeFile(join(cwd, '.takt', 'config.yaml'), 'provider: mock\npr_summary:\n  enabled: false\n');
      invalidateAllResolvedConfigCache();
      expect(await beginRunSummary(cwd, cwd)).toBeUndefined();
    } else {
      await writeFile(storage, 'blocked');
    }
    const key = await publishArtifact('artifact-a');
    await expect(readFile(join(storage, `${key}.html`), 'utf8')).rejects.toMatchObject({ code: mode === 'disabled' ? 'ENOENT' : 'ENOTDIR' });
    if (mode === 'blocked') expect(await readFile(storage, 'utf8')).toBe('blocked');
  });

  it('skips the artifact summary when its report directory resolves to another run', async () => {
    const artifactRoot = join(cwd, '.takt', 'make', 'artifact-a');
    const runDirectory = join(artifactRoot, '.takt', 'runs', 'run-1');
    const otherReports = join(cwd, '.takt', 'runs', 'another-run', 'reports');
    await mkdir(runDirectory, { recursive: true });
    await mkdir(otherReports, { recursive: true });
    const reportDirectory = join(runDirectory, 'reports');
    await symlink(otherReports, reportDirectory, 'dir');

    await saveCompletedArtifactRunSummary({ cwd, artifactRoot, runDirectory, reportDirectory,
      baseline: [], task: 'Review the current artifact' });

    expect(await listSummaryPages(cwd)).toEqual([]);
    expect(executeIsolatedStructuredInternalAgent).not.toHaveBeenCalled();
  });

  it.each(['includes pending head', 'excludes pending head'] as const)(
    'clears only the local goal summary covered by a publication that %s', async (history) => {
      git(['remote', 'set-url', 'origin', cwd]);
      const goal = await new GoalStore(cwd).create({
        id: 'a47dbc7d-2e9d-47c8-b825-725ffca8811d', objective: 'Review the local goal result',
        acceptanceCriteria: ['Check the goal requirement'], outOfScope: [], constraints: [], workLog: [],
        creationOrigin: 'manager', questionRoute: 'human', mode: 'local', status: 'created', executionStatus: 'active',
        acceptanceCriteriaVersion: 1, branch: 'feature', startBranch: 'main', integrationBranch: 'main',
        pullRequest: { number: 3, url },
      });
      const pending = history === 'includes pending head'
        ? first : git(['commit-tree', `${second}^{tree}`, '-p', base, '-m', 'Unpublished branch']);
      git(['update-ref', 'refs/heads/feature', pending]);
      const observed = process.platform === 'win32' ? undefined : observeSummaryGitTrace(cwd, cwd, 'SYSTEM');
      await saveIntegratedGoalSummary(cwd, goal, base, pending);
      const goalKey = summaryKey('goal', goal.id);
      const pendingPage = await readSummaryPage(cwd, goalKey);
      expect(pendingPage?.toString()).toContain(pending);
      remoteHead = second;
      await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: second,
        selection: { repo: 'github.com/example/summary-fixture' } });
      expect((await readSummaryPage(cwd, summaryKey('pr', url)))?.toString()).toContain(second);
      expect(await readSummaryPage(cwd, goalKey)).toEqual(history === 'includes pending head' ? undefined : pendingPage);
      expect(await readSummaryMetadata(cwd, goalKey)).toEqual(history === 'includes pending head'
        ? undefined : expect.objectContaining({ head: pending }));
      if (observed !== undefined) expect(observed()).toEqual(expect.arrayContaining(['remote', 'ls-remote', 'fetch', 'rev-parse', 'merge-base']));
    },
  );

  it('keeps the full diff and the original PR body when publishing is turned off after an advance', async () => {
    await publish(first);
    expect(body).toContain(start);
    const before = await savedPage();
    expect(before.html).toContain('earlier.txt');

    await writeFile(join(cwd, '.takt', 'config.yaml'), 'provider: mock\npr_summary:\n  publish: none\n');
    invalidateAllResolvedConfigCache();
    remoteHead = second;
    await publish(second, first);

    const after = await savedPage();
    expect(after.key).toBe(before.key);
    expect(after.html).toContain(second);
    expect(after.html).toContain('earlier.txt');
    expect(after.html).toContain('later.txt');
    expect(body.trim()).toBe(original);
  });

  it.each(['different pr', 'different branch', 'different head', 'local update', 'deadline'] as const)(
    'keeps the published summary when the previous head cannot be retried: %s',
    async (condition) => {
      await publish(first);
      const before = await savedPage();
      const beforeBody = body;
      const deadline = new AbortController();
      const expire = vi.spyOn(AbortSignal, 'timeout');
      if (condition === 'deadline') expire.mockReturnValueOnce(deadline.signal);
      const observations: number[] = [];
      vi.mocked(runPrCommand).mockImplementation(async (args) => {
        expect(args[1]).toBe('view');
        expect(args[2]).toBe(url);
        observations.push(performance.now());
        if (condition === 'deadline' && observations.length === 2) deadline.abort(new DOMException('Test deadline', 'TimeoutError'));
        return JSON.stringify({ url: condition === 'different pr' ? url.replace(/3$/, '4') : url,
          headRefOid: condition === 'different head' ? base : first,
          headRefName: condition === 'different branch' ? 'other' : 'feature', baseRefOid: base, baseRefName: 'main' });
      });
      try {
        await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: second, previousHead: first,
          headBranch: 'feature', baseBranch: 'main',
          ...(condition === 'local update' ? {} : { waitForPreviousHead: true }) });
      } finally {
        expire.mockRestore();
      }
      expect(observations).toHaveLength(condition === 'deadline' ? 2 : 1);
      if (condition === 'deadline') expect(observations[1]! - observations[0]!).toBeGreaterThanOrEqual(200);
      expect(await savedPage()).toEqual(before);
      expect(body).toBe(beforeBody);
    },
  );

  it.each(['changed report', 'identical report', 'head advanced', 'other run', 'aborted', 'local only', 'goal PR',
    'goal PR with preferred run', 'tracking disabled', 'retained diff', 'base advanced without head'] as const)(
    'refreshes the workflow summary only when it still owns the published head: %s',
    async (condition) => {
      if (condition === 'local only') {
        await writeFile(join(cwd, '.takt', 'config.yaml'), 'provider: mock\npr_summary:\n  publish: none\n');
      }
      const goalPr = condition === 'goal PR' || condition === 'goal PR with preferred run';
      if (goalPr) {
        await new GoalStore(cwd).create({
          id: 'a47dbc7d-2e9d-47c8-b825-725ffca8811d', objective: 'Review the goal agreement',
          acceptanceCriteria: ['Check the goal requirement'], outOfScope: [], constraints: [], workLog: [],
          creationOrigin: 'manager', questionRoute: 'human', mode: 'local', status: 'created', executionStatus: 'active',
          acceptanceCriteriaVersion: 1, branch: 'feature', startBranch: 'main', integrationBranch: 'main',
          pullRequest: { number: 3, url },
        });
      }
      const runDirectory = join(cwd, '.takt', 'runs', 'workflow-review');
      const reportDirectory = join(runDirectory, 'reports');
      await mkdir(reportDirectory, { recursive: true });
      const reportPath = join(reportDirectory, 'summary.md');
      const originalReport = '## 要件充足\n- Review the workflow change：未確認。Initial observation';
      await writeFile(reportPath, originalReport);
      const summary = createWorkflowPrSummary({ task: 'Review the current workflow', runDirectory, reportDirectory },
        condition !== 'tracking disabled');
      remoteHead = second;
      const useSnapshot = condition === 'retained diff' || condition === 'base advanced without head';
      const retainedExecutionDirectory = join(cwd, '.takt', 'parent.git');
      if (useSnapshot) git(['init', '--bare', retainedExecutionDirectory]);
      const publication = { cwd, executionDirectory: cwd, url, head: second, previousHead: first };
      if (condition === 'goal PR with preferred run') {
        await savePublishedPrSummary({ ...publication,
          preferredRun: { task: 'Review the current workflow', runDirectory, reportDirectory } });
      } else {
        await summary.publish({ ...publication,
          ...(useSnapshot ? { retainedExecutionDirectory, captureDiff: true as const } : {}) });
      }
      const atPush = await savedPage();
      expect(atPush.html).toContain(second);
      if (goalPr) {
        expect(atPush.html).toContain('Review the goal agreement');
        expect(atPush.html).toContain('Check the goal requirement');
        expect(atPush.html).not.toContain('Review the current workflow');
        expect(atPush.html).not.toContain('Initial observation');
      } else {
        expect(atPush.html).toContain('Review the current workflow');
        expect(atPush.html).toContain('Initial observation');
      }
      if (condition === 'other run') {
        await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: second,
          run: { task: 'Result of another run' } });
        expect((await savedPage()).html).toContain('Result of another run');
      }
      const before = await savedPage();
      const beforeBody = body;
      if (condition === 'base advanced without head') base = first;
      vi.mocked(runPrCommand).mockClear();
      const abort = new AbortController();
      if (condition === 'aborted' || condition === 'head advanced') {
        vi.mocked(executeIsolatedStructuredInternalAgent).mockImplementationOnce(async () => {
          if (condition === 'aborted') abort.abort();
          else remoteHead = base;
          return modelResult;
        });
      }
      const evidence = 'Evidence from the completed workflow';
      await writeFile(reportPath, condition === 'identical report' ? originalReport
        : `## 要件充足\n- Review the workflow change：充足。${evidence}`);
      await summary.finish(abort.signal);

      const edits = vi.mocked(runPrCommand).mock.calls.filter(([args]) => args[1] === 'edit');
      if (condition === 'changed report' || condition === 'local only' || condition === 'retained diff') {
        const after = await savedPage();
        expect(after.key).toBe(before.key);
        expect(after.html).toContain(second);
        expect(after.html).toContain(`充足 · ${evidence}`);
        expect(after.html).toContain('later.txt');
        expect(body).toContain(original);
        if (condition === 'local only') {
          expect(body).toBe(original);
          expect(edits).toHaveLength(0);
        } else {
          expect(body).toContain(`充足 · ${evidence}`);
          expect(edits).toHaveLength(1);
        }
      } else {
        expect(await savedPage()).toEqual(before);
        expect(body).toBe(beforeBody);
        expect(edits).toHaveLength(0);
        if (condition === 'head advanced') expect(remoteHead).toBe(base);
        if (condition === 'aborted') expect(abort.signal.aborted).toBe(true);
        if (condition === 'identical report' || goalPr || condition === 'tracking disabled') {
          expect(runPrCommand).not.toHaveBeenCalled();
        }
      }
    },
  );

  it('uses the saved task instruction and the latest requirements report in a non-goal summary', async () => {
    const runDirectory = join(cwd, '.takt', 'runs', 'verification');
    const reportDirectory = join(runDirectory, 'reports');
    const taskDirectory = join(runDirectory, 'context', 'task');
    await mkdir(taskDirectory, { recursive: true });
    await writeFile(join(taskDirectory, 'order.md'), 'Verify the two changed files');
    for (const [iteration, evidence] of [
      ['iteration-1', 'Superseded requirement evidence'],
      ['iteration-2', 'Current requirement evidence'],
    ] as const) {
      const directory = join(reportDirectory, iteration);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'summary.md'), [
        '## 要件充足', '',
        `- Check the changed files：充足。${evidence}`,
        '## レビュー履歴', '- Other requirement：充足。Review history alone',
        ...(iteration === 'iteration-2' ? [
          '## 品質ゲート', '| 種別 | 結果 | 証拠 |', '| --- | --- | --- |',
          '| 単体 | いずれも終了コード0。単体12件成功 | `npm test` |',
        ] : []),
      ].join('\n'));
    }

    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: first,
      run: { task: 'Fallback task', runDirectory, reportDirectory } });

    const { html } = await savedPage();
    expect(html).toContain('Verify the two changed files');
    expect(html).toContain('充足 · Current requirement evidence · iteration-2/summary.md');
    expect(html).toContain('Check the recorded verification result.');
    expect(html).not.toContain('Superseded requirement evidence');
    expect(body).toContain('充足 · Current requirement evidence · iteration-2/summary.md');
    expect(html).toContain('iteration-2/summary.md: `npm test` — いずれも終了コード0。単体12件成功');
    expect(html).not.toContain('No test result evidence recorded');

    remoteHead = second;
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: second, previousHead: first });
    expect((await savedPage()).html).toContain('Current requirement evidence');

    const nextRun = join(cwd, '.takt', 'runs', 'next-verification');
    await mkdir(join(nextRun, 'reports'), { recursive: true });
    await writeFile(join(nextRun, 'reports', 'summary.md'), '## Requirement Fulfillment\n- Verify the diff — Failed — New run evidence');
    await writeFile(join(nextRun, 'reports', 'plan.md'), '## 検証計画\n| 作業 | 期待結果 |\n| --- | --- |\n| npm test | 終了コード0。単体12件成功 |');
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: second,
      run: { task: 'Updated task', runDirectory: nextRun, reportDirectory: join(nextRun, 'reports') } });
    expect((await savedPage()).html).toContain('New run evidence');
    expect((await savedPage()).html).not.toContain('Current requirement evidence');
    expect((await savedPage()).html).toContain('No test result evidence recorded');
    expect(body).toContain('New run evidence');
  });

  it('waits for GitLab diff references on the configured HTTP endpoint and preserves its description', async () => {
    const origin = 'http://gitlab.example.test:8080';
    const mrUrl = `${origin}/deployment/example/project/-/merge_requests/3`;
    git(['remote', 'set-url', 'origin', `${origin}/deployment/example/project.git`]);
    await writeFile(join(cwd, '.takt', 'config.yaml'), 'provider: mock\nvcs_provider: gitlab\n');
    const response = JSON.stringify({ web_url: mrUrl, iid: 3, source_branch: 'feature', target_branch: 'main',
      sha: first, diff_refs: { start_sha: base, head_sha: first }, description: original });
    const pending = JSON.stringify({ ...JSON.parse(response), diff_refs: {} });
    const wrongIid = JSON.stringify({ ...JSON.parse(pending), iid: 4 });
    const glab = join(cwd, 'glab');
    await writeFile(glab, [
      '#!/bin/sh',
      'if [ "$1" = config ]; then printf "%s" deployment; exit; fi',
      '[ "$1" = api ] && [ "$3" = gitlab.example.test:8080 ] && [ "$4" = projects/example%2Fproject/merge_requests/3 ] || exit 1',
      'printf "%s %s\\n" "${6:-GET}" "$4" >> .takt/mr-requests',
      `if [ "$TAKT_TEST_WRONG_IID" = yes ]; then printf '%s' '${wrongIid}'; exit; fi`,
      `if [ "$TAKT_TEST_PENDING_MR" = yes ]; then printf '%s' '${pending}'; exit; fi`,
      `if [ ! -f .takt/mr-requested ]; then touch .takt/mr-requested; printf '%s' '${pending}'; exit; fi`,
      'if [ "$6" = PUT ] && [ "$7" = --raw-field ]; then printf "%s" "$8" > .takt/mr-description; fi',
      'if [ -n "$TAKT_TEST_MR_RESPONSE" ]; then printf "%s" "$TAKT_TEST_MR_RESPONSE"; exit; fi',
      `printf '%s' '${response}'`,
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', `${cwd}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('GITLAB_TOKEN', 'fixture-token');
    vi.stubEnv('GITLAB_HOST', 'https://gitlab.example.test:8080');

    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url: mrUrl, head: first });
    expect(await listSummaryPages(cwd)).toEqual([]);
    await expect(readFile(join(cwd, '.takt', 'mr-requested'))).rejects.toMatchObject({ code: 'ENOENT' });

    vi.stubEnv('GITLAB_HOST', origin);
    vi.stubEnv('TAKT_TEST_WRONG_IID', 'yes');
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url: mrUrl, head: first,
      signal: AbortSignal.timeout(1500), selection: { number: 3 } });
    expect((await readFile(join(cwd, '.takt', 'mr-requests'), 'utf8')).trim().split('\n')).toHaveLength(1);
    expect(await listSummaryPages(cwd)).toEqual([]);
    vi.stubEnv('TAKT_TEST_WRONG_IID', undefined);
    vi.stubEnv('TAKT_TEST_PENDING_MR', 'yes');
    const controller = new AbortController();
    const pendingSummary = savePublishedPrSummary({ cwd, executionDirectory: cwd, url: mrUrl, head: first,
      signal: controller.signal, selection: { number: 3 } });
    try {
      await vi.waitFor(async () => {
        const requests = await readFile(join(cwd, '.takt', 'mr-requests'), 'utf8');
        expect(requests.trim().split('\n').length).toBeGreaterThanOrEqual(3);
      });
    } finally {
      controller.abort();
      await pendingSummary;
    }
    expect(await listSummaryPages(cwd)).toEqual([]);
    await expect(readFile(join(cwd, '.takt', 'mr-description'))).rejects.toMatchObject({ code: 'ENOENT' });
    vi.stubEnv('TAKT_TEST_PENDING_MR', undefined);
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url: mrUrl, head: first,
      run: { task: 'Review the merge request' } });

    const description = await readFile(join(cwd, '.takt', 'mr-description'), 'utf8');
    expect(description).toContain(`description=${original}`);
    expect(description).toContain(start);
    expect((await savedPage()).html).toContain('earlier.txt');
    expect(runPrCommand).not.toHaveBeenCalled();

    const target = summaryPrTarget(mrUrl);
    const signal = new AbortController().signal;
    const observed = await inspectSummaryPr(cwd, target, signal);
    const mrDescription = description.slice('description='.length);
    const publishedText = mrDescription.split(`${start}\n`)[1]!.split('\n<!-- takt:pr-summary:end -->')[0]!;
    const requests = join(cwd, '.takt', 'mr-requests');
    await writeFile(requests, '');
    vi.stubEnv('TAKT_TEST_MR_RESPONSE', JSON.stringify({ ...JSON.parse(response), description: mrDescription }));
    const before = await savedPage();

    await updatePublicSummary(cwd, target, observed, publishedText, signal);
    expect((await readFile(requests, 'utf8')).match(/^GET /gmu)).toHaveLength(1);

    vi.stubEnv('TAKT_TEST_MR_RESPONSE', JSON.stringify({ ...JSON.parse(response), description: mrDescription,
      sha: second, diff_refs: { start_sha: base, head_sha: second } }));
    await expect(updatePublicSummary(cwd, target, observed, 'Revised summary', signal)).rejects.toThrow();
    expect((await readFile(requests, 'utf8')).trim().split('\n').map((request) => request.split(' ')[0]))
      .toEqual(['GET', 'GET', 'GET']);
    expect(await readFile(join(cwd, '.takt', 'mr-description'), 'utf8')).toBe(description);
    expect(await savedPage()).toEqual(before);
  });

  it.each([
    'https://other.example.test/example/summary-fixture/pull/3',
    'https://github.com/example/other/pull/3',
    'https://github.com/example/summary-fixture/pull/4',
    'https://github.com/example/summary-fixture/-/merge_requests/3',
  ])('rejects a mismatched response URL before a summary lookup: %s', async (responseUrl) => {
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url: responseUrl, head: first, selection: { number: 3 } });
    expect(runPrCommand).not.toHaveBeenCalled();
    expect(await listSummaryPages(cwd)).toEqual([]);
  });

  it.each([true, false])('limits saved evidence to the authorized run (tracked metadata: %s)', async (tracked) => {
    await publish(first);
    const { key } = await savedPage();
    const metadata = `.takt/summaries/${key}.json`;
    const foreignRun = join(cwd, 'unrelated', 'run');
    const reportDirectory = join(foreignRun, 'reports');
    await mkdir(reportDirectory, { recursive: true });
    await writeFile(join(reportDirectory, 'summary.md'), '## Requirement Fulfillment\n- Fixture task — Fulfilled — Unrelated report');
    const recorded = { title: 'Unrelated task', head: first, published: true, runDirectory: foreignRun, reportDirectory };
    await writeFile(join(cwd, metadata), JSON.stringify(recorded));
    if (tracked) {
      const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify(recorded));
      git(['update-index', '--add', '--cacheinfo', `100644,${blob},${metadata}`]);
    }
    const observed = process.platform === 'win32' ? undefined : observeSummaryGitTrace(cwd, cwd, 'GLOBAL');
    const previousBody = body;
    vi.mocked(executeIsolatedStructuredInternalAgent).mockClear();
    remoteHead = second;
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: second, previousHead: first });
    if (tracked) {
      expect(executeIsolatedStructuredInternalAgent).not.toHaveBeenCalled();
      expect(body).toBe(previousBody);
    } else expect(executeIsolatedStructuredInternalAgent).toHaveBeenCalledOnce();
    expect(body).not.toContain('Unrelated report');
    const { html } = await savedPage();
    expect(html).toContain(tracked ? first : second);
    expect(html).not.toContain('Unrelated report');
    if (observed !== undefined) expect(observed()).toContain('check-ignore');
  });

  it('leaves the previous metadata and PR body intact when HTML cannot be written and retries the same head', async () => {
    await publish(first);
    const key = summaryKey('pr', url);
    const path = join(cwd, '.takt', 'summaries', `${key}.html`);
    const backup = `${path}.backup`;
    const before = await savedPage();
    const previousBody = body;
    await rename(path, backup);
    await mkdir(path);
    remoteHead = second;
    await publish(second, first);
    expect(await readSummaryMetadata(cwd, key)).toMatchObject({ head: first, published: true });
    expect(await readFile(backup, 'utf8')).toBe(before.html);
    expect(body).toBe(previousBody);

    await rm(path, { recursive: true });
    await rename(backup, path);
    body = original;
    await publish(second, first);
    expect((await savedPage()).html).toContain(second);
    expect(await readSummaryMetadata(cwd, key)).toMatchObject({ head: second, published: true });
    expect(body).toContain(start);
  });

  it.each(['advanced', 'advanced without report', 'no conflict', 'conflict resolved', 'conflict unresolved', 'unchanged', 'rejected'] as const)('publishes only a successful sync which advances the remote: %s', async (outcome) => {
    const conflicted = outcome === 'conflict resolved' || outcome === 'conflict unresolved';
    const advanced = outcome === 'advanced' || outcome === 'advanced without report' || outcome === 'no conflict' || outcome === 'conflict resolved';
    const withReport = outcome === 'advanced' || outcome === 'conflict resolved';
    const remote = join(cwd, '.takt', 'origin.git');
    git(['init', '--bare', remote]);
    git(['remote', 'set-url', 'origin', remote]);
    vi.stubEnv('GH_REPO', 'github.com/example/summary-fixture');
    git(['update-ref', 'refs/heads/feature', first]);
    git(['push', 'origin', 'feature']);
    await publish(first);
    const oldPage = await savedPage();
    let syncedBase = second;
    if (conflicted) {
      git(['config', 'user.name', 'Fixture']);
      git(['config', 'user.email', 'fixture@example.test']);
      const blob = git(['hash-object', '-w', '--stdin'], 'base-side change\n');
      const tree = git(['mktree'], `100644 blob ${blob}\tearlier.txt\n`);
      syncedBase = git(['commit-tree', tree, '-p', base, '-m', 'Conflicting base']);
    }
    if (outcome !== 'unchanged') git(['update-ref', 'refs/heads/main', syncedBase]);
    git(['push', 'origin', 'main']);
    if (outcome === 'rejected') {
      const hooks = join(remote, 'hooks');
      await mkdir(hooks, { recursive: true });
      git(['--git-dir', remote, 'config', 'core.hooksPath', hooks]);
      await writeFile(join(hooks, 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    }
    const provider = new GitHubProvider();
    vi.spyOn(provider, 'checkCliStatus').mockReturnValue({ available: true });
    vi.spyOn(provider, 'fetchPrReviewComments').mockReturnValue({
      number: 3, title: 'Sync result', body: original, url, headRefName: 'feature', baseRefName: 'main',
      comments: [], reviews: [], files: [],
    });
    body = original;
    vi.mocked(runPrCommand).mockClear();
    let firstDetails = true;
    vi.mocked(runPrCommand).mockImplementation(async (args) => {
      if (args[1] === 'edit') { body = args[4]!; return ''; }
      if (args[4] === 'body') return JSON.stringify({ body });
      const observedHead = firstDetails ? first : git(['--git-dir', remote, 'rev-parse', 'feature']);
      firstDetails = false;
      return JSON.stringify({ url, headRefOid: observedHead,
        headRefName: 'feature', baseRefOid: git(['--git-dir', remote, 'rev-parse', 'main']), baseRefName: 'main' });
    });

    const task = 'Sync the PR for the current review';
    const evidence = 'Verified the synchronized branch after the push';
    const resolution = 'merged by the conflict resolver';
    const trace = process.platform === 'win32' ? undefined : observeSummaryGitTrace(join(cwd, '.git'), cwd,
      outcome === 'advanced' || outcome === 'conflict resolved' ? 'SYSTEM' : 'GLOBAL',
      ['rev-parse', '--verify', 'refs/remotes/origin/feature']);
    let result;
    if (advanced || conflicted) {
      const workflowIdentifier = join(cwd, '.takt', 'sync-review.yaml');
      const effect = conflicted || outcome === 'no conflict' ? 'resolve_conflicts_with_ai' : 'sync_with_root';
      await writeFile(workflowIdentifier, [
        'name: sync-review', 'max_steps: infinite', 'initial_step: sync', 'steps:', '  - name: sync', '    kind: system',
        '    effects:', `      - type: ${effect}`, '        pr: 3', '    rules:',
        `      - condition: when(effect.sync.${effect}.success == true)`, '        next: verify',
        '      - condition: when(true)', '        next: ABORT', '  - name: verify', '    persona: coder',
        '    edit: false', '    instruction: Verify the synchronized branch',
        ...(withReport ? ['    output_contracts:', '      report:', '        - name: summary.md', '          format: "# Result"'] : []),
        '    rules:', '      - condition: when(true)', '        next: COMPLETE',
      ].join('\n'));
      const resolver = vi.spyOn(conflictResolver, 'runSyncConflictResolver');
      const mergeBaseBranch = syncGit.mergeBaseBranch;
      const merge = vi.spyOn(syncGit, 'mergeBaseBranch');
      if (conflicted) {
        merge.mockImplementation((...args) => {
          try {
            mergeBaseBranch(...args);
          } catch (error) {
            // Exercise conflict handling with the stderr diagnostic it consumes and Git's real unmerged index.
            if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string'
              && /CONFLICT/u.test(error.stdout)) {
              Object.assign(error, { stderr: error.stdout });
            }
            throw error;
          }
        });
      }
      setMockScenario([
        ...(outcome === 'conflict resolved' ? [{ persona: 'conflict-resolver', status: 'done' as const, content: 'Resolved.',
          fileWrites: [{ path: 'earlier.txt', content: `${resolution}\n` }] }] : []),
        ...(outcome === 'conflict unresolved' ? [{ persona: 'conflict-resolver', status: 'error' as const,
          content: 'The conflict remains unresolved.' }] : []),
        ...(advanced ? [{ status: 'done' as const, content: 'Verified.' }] : []),
        ...(withReport ? [{ status: 'done' as const, content: `## 要件充足\n- Sync the branch：充足。${evidence}` }] : []),
      ]);
      try {
        result = await runWorkflowExecution({
          cwd, projectCwd: cwd, task, workflowIdentifier, outputMode: 'silent',
          runPathsDirectory: join(cwd, '.takt', 'runs'),
        }, { gitProvider: provider });
        if (conflicted) {
          expect(resolver, JSON.stringify(result)).toHaveBeenCalledOnce();
          await expect(lstat(resolver.mock.calls[0]![0].cwd)).rejects.toMatchObject({ code: 'ENOENT' });
        }
      } finally {
        merge.mockRestore();
        resolver.mockRestore();
        resetScenario();
      }
    } else {
      result = await syncWithRootEffect({ cwd, projectCwd: cwd, task, gitProvider: provider }, { pr: 3 });
    }

    if (trace !== undefined) expect(trace()).toEqual(outcome === 'conflict unresolved' ? [] : ['rev-parse']);
    expect(result.success, JSON.stringify(result)).toBe(outcome !== 'rejected' && outcome !== 'conflict unresolved');
    const head = git(['--git-dir', remote, 'rev-parse', 'feature']);
    if (advanced) {
      if (conflicted) {
        expect(git(['rev-parse', `${head}^1`])).toBe(first);
        expect(git(['rev-parse', `${head}^2`])).toBe(syncedBase);
      } else {
        expect(head).toBe(second);
      }
      expect(git(['rev-parse', 'refs/heads/feature'])).toBe(head);
      const { html, key } = await savedPage();
      expect(key).toBe(oldPage.key);
      expect(html).toContain(head);
      expect(html).toContain(task);
      if (conflicted) expect(html).toContain(`+${resolution}`);
      expect(body).toContain(original);
      expect(body).toContain(start);
      expect(html.includes(evidence)).toBe(withReport);
      expect(body.includes(evidence)).toBe(withReport);
      const edits = vi.mocked(runPrCommand).mock.calls.filter(([args]) => args[1] === 'edit');
      expect(edits).toHaveLength(withReport ? 2 : 1);
      expect(edits[0]?.[0][4]).toContain('No acceptance results recorded.');
      expect(edits[0]?.[0][4]).not.toContain(evidence);
    } else {
      expect(head).toBe(first);
      expect(await savedPage()).toEqual(oldPage);
      expect(runPrCommand).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['pipeline', 'goal PR'], ['pipeline', 'same number in another repository'], ['pipeline', 'no goal'],
    ['PR review task', 'goal PR'], ['PR review task', 'another PR in the same repository'],
  ] as const)(
    'publishes the selected evidence after the %s push (%s)', async (entry, association) => {
      const remote = join(cwd, '.takt', 'publication-origin.git');
      git(['init', '--bare', remote]);
      git(['remote', 'set-url', 'origin', remote]);
      git(['update-ref', 'refs/heads/feature', first]);
      git(['push', 'origin', 'main', 'feature']);
      git(['config', 'user.name', 'Fixture']);
      git(['config', 'user.email', 'fixture@example.test']);
      vi.stubEnv('GH_REPO', 'github.com/example/summary-fixture');
      await writeFile(join(cwd, '.takt', '.gitignore'), '*\n');
      await writeFile(join(cwd, '.takt', 'config.yaml'), 'provider: mock\nvcs_provider: github\n');
      const goalCriterion = 'The goal result is visible';
      const integratedEvidence = 'Observed the integrated goal result';
      if (association !== 'no goal') {
        const goalPrUrl = association === 'same number in another repository' ? url.replace('/summary-fixture/', '/other/')
          : association === 'another PR in the same repository' ? url.replace('/pull/3', '/pull/4') : url;
        const goal = await new GoalStore(cwd).create({
          id: 'a47dbc7d-2e9d-47c8-b825-725ffca8811d', objective: 'Review the goal agreement',
          acceptanceCriteria: [goalCriterion], outOfScope: [], constraints: [], workLog: [],
          creationOrigin: 'manager', questionRoute: 'human', mode: 'local', status: 'created', executionStatus: 'active',
          acceptanceCriteriaVersion: 1, branch: 'feature', startBranch: 'main', integrationBranch: 'main',
          pullRequest: { number: association === 'another PR in the same repository' ? 4 : 3, url: goalPrUrl },
        });
        const runner = new TaskRunner(cwd);
        const queued = runner.addTask('Record goal result', { workflow: 'default', worktree: false,
          goal_id: goal.id, goal_purpose: 'Verify the goal result' });
        const claim = runner.claimTask(queued.name, 'builtin');
        if (claim.kind !== 'claimed') throw new Error('Expected a claimed goal task');
        const runSlug = 'integrated-result';
        const branch = 'goal-result';
        const task = runner.updateRunningTaskExecution(queued.name, { runSlug, branch });
        const time = new Date().toISOString();
        runner.completeTask({ task, success: true, branch, completion: { success: true, interrupted: false, branch, sha: first },
          response: '', executionLog: [], startedAt: time, completedAt: time });
        const reports = join(cwd, '.takt', 'runs', runSlug, 'reports');
        await mkdir(reports, { recursive: true });
        await writeFile(join(reports, 'summary.md'), `## 要件充足\n- ${goalCriterion}：充足。${integratedEvidence}`);
      }
      initGitProvider(cwd);
      const change = 'Checked in the current run';
      const runEvidence = 'Observed the current run evidence';
      const runReport = `## 要件充足\n- Record the current change：充足。${runEvidence}`;
      let delayed = false;
      vi.mocked(runPrCommand).mockImplementation(async (args) => {
        if (args[1] === 'edit') { body = args[4]!; return ''; }
        if (args[4] === 'body') return JSON.stringify({ body });
        const pushed = git(['--git-dir', remote, 'rev-parse', 'feature']);
        const headRefOid = pushed === first || !delayed ? first : pushed;
        delayed ||= pushed !== first;
        return JSON.stringify({ url, headRefOid, headRefName: 'feature', baseRefOid: base, baseRefName: 'main' });
      });
      if (entry === 'pipeline') {
        const workflow = join(cwd, '.takt', 'verify-pipeline.yaml');
        await writeFile(workflow, [
          'name: verify-pipeline', 'initial_step: verify', 'steps:', '  - name: verify', '    persona: coder',
          '    instruction: Apply the fixture change', '    output_contracts:', '      report:',
          '        - name: summary.md', '          format: "# Result"', '    rules:', '      - condition: when(true)', '        next: COMPLETE',
        ].join('\n'));
        const cli = vi.spyOn(GitHubProvider.prototype, 'checkCliStatus').mockReturnValue({ available: true });
        const review = vi.spyOn(GitHubProvider.prototype, 'fetchPrReviewComments').mockReturnValue({
          number: 3, title: 'Verify the existing PR', body: original, url, headRefName: 'feature', baseRefName: 'main',
          comments: [], reviews: [], files: [],
        });
        setMockScenario([
          { persona: 'coder', status: 'done', content: 'Applied.', fileWrites: [{ path: 'proof.txt', content: `${change}\n` }] },
          { status: 'done', content: runReport },
        ]);
        try {
          expect(await executePipeline({ cwd, workflow, prNumber: 3, autoPr: false, provider: 'mock' })).toBe(0);
        } finally {
          cli.mockRestore();
          review.mockRestore();
          resetScenario();
        }
      } else {
        const checkout = join(cwd, '.takt', 'review-checkout');
        git(['clone', '--branch', 'feature', cwd, checkout]);
        git(['-C', checkout, 'config', 'user.name', 'Fixture']);
        git(['-C', checkout, 'config', 'user.email', 'fixture@example.test']);
        await writeFile(join(checkout, 'proof.txt'), `${change}\n`);
        const runDirectory = join(cwd, '.takt', 'runs', 'review-result');
        const reportDirectory = join(runDirectory, 'reports');
        await mkdir(reportDirectory, { recursive: true });
        await writeFile(join(reportDirectory, 'summary.md'), runReport);
        const gitProvider = new GitHubProvider();
        vi.spyOn(gitProvider, 'fetchPrDetails').mockResolvedValue({
          number: 3, prUrl: url, headBranch: 'feature', headSha: first, baseBranch: 'main', sameRepository: true,
          headRepositoryUrl: remote, headRepositoryPushUrls: [remote],
        });
        const task = 'Apply the pull request review';
        expect(await postExecutionFlow({
          execCwd: checkout, projectCwd: cwd, task, branch: 'feature', baseBranch: 'main', gitProvider,
          shouldCreatePr: false, shouldPublishBranchToOrigin: true, draftPr: false, outputMode: 'silent',
          prContext: { source: 'pr_review', prNumber: 3, headBranch: 'feature', baseBranch: 'main', baseBranchSource: 'pull_request' },
          summaryRun: { task, runDirectory, reportDirectory },
        })).toEqual({});
      }
      const pushed = git(['--git-dir', remote, 'rev-parse', 'feature']);
      expect(pushed).not.toBe(first);
      expect(delayed).toBe(true);
      const { key, html } = await savedPage();
      expect(html).toContain(pushed);
      expect(html).toContain(`+${change}`);
      expect(body).toContain(start);
      for (const output of [html, body]) {
        if (association === 'goal PR') {
          expect(output).toContain(goalCriterion);
          expect(output).toContain(integratedEvidence);
          expect(output).not.toContain(runEvidence);
        } else {
          expect(output).toContain(runEvidence);
          expect(output).not.toContain(integratedEvidence);
        }
      }
      if (association === 'goal PR') expect(await readSummaryMetadata(cwd, key)).not.toHaveProperty('runDirectory');
    },
  );

  it('rejects a generated result for an older head when two publications overlap', async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    vi.mocked(executeIsolatedStructuredInternalAgent).mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return { ...modelResult, structuredOutput: { review: 'Older review' } };
    });
    const pending = publish(first);
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error('The first summary never reached the provider'); })]);
      remoteHead = second;
      await publish(second, first);
    } finally {
      release.resolve();
      await pending;
    }
    const page = await savedPage();
    expect(page.html).toContain(second);
    expect(page.html).not.toContain('Older review');
    expect(vi.mocked(runPrCommand).mock.calls.filter(([args]) => args[1] === 'edit')).toHaveLength(1);
  });

  it('keeps local HTML and logs a PR edit failure without the submitted body', async () => {
    const bodyMarker = 'FixturePrivateDescriptionOsprey';
    const previousBody = `${original}\n\n${bodyMarker}`;
    body = previousBody;
    const logFile = join(cwd, '.takt', 'summary-publication.log');
    vi.mocked(executeIsolatedStructuredInternalAgent).mockRejectedValueOnce(new Error('Provider unavailable'));
    rejectEdit = true;

    resetDebugLogger();
    try {
      initDebugLogger({ enabled: true, logFile });
      await expect(publish(first)).resolves.toBeUndefined();
    } finally {
      resetDebugLogger();
    }

    const { html } = await savedPage();
    expect(html).toContain(first);
    expect(html).toContain('earlier.txt');
    expect(html).toContain('AI review unavailable');
    const edits = vi.mocked(runPrCommand).mock.calls.map(([args]) => args).filter((args) => args[1] === 'edit');
    expect(edits).toEqual([['pr', 'edit', url, '--body', expect.stringContaining(bodyMarker)]]);
    expect(body).toBe(previousBody);

    const persisted = await readFile(logFile, 'utf8');
    const warning = persisted.match(/\[WARN\] \[pr-summary\][^\n]*\n(\{[\s\S]*?\n\})/u);
    expect(warning).not.toBeNull();
    expect(JSON.parse(warning![1]!)).toEqual({ operation: 'save-pr', kind: 'Error' });
    expect(persisted).not.toContain(bodyMarker);
  });
});
