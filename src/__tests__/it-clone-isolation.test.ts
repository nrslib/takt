import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSharedClone, createSharedCloneAbortable } from '../infra/task/clone.js';
import { fetchCommitIntoIsolatedClone, fetchCommitIntoIsolatedCloneAbortable } from '../infra/task/clone-exec.js';
import { materializePullRequestBase } from '../infra/task/git.js';
import * as cloneMeta from '../infra/task/clone-meta.js';
import { toCloneBaseRef } from '../shared/utils/gitBranchValidation.js';
import { createTaskReviewScopeResolver, renderTaskReviewScope, resolveReviewScopeBaseRange } from '../core/workflow/review-scope.js';
import { MachineCheckRegistry } from '../infra/config/loaders/machineCheckDefinitionLoader.js';
import { MachineCheckAttemptTracker } from '../core/workflow/machine-checks/attempts.js';
import { runMachineChecks } from '../core/workflow/machine-checks/runner.js';
import type { MachineCheckEvidence } from '../core/models/machine-check-types.js';
import { resolveReusedWorktreeExecution } from '../features/tasks/execute/reusedWorktree.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe('shared clone task review scope', () => {
  beforeEach(() => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', os.devNull);
    vi.stubEnv('GIT_CONFIG_SYSTEM', os.devNull);
    vi.stubEnv('GIT_AUTHOR_NAME', 'TAKT Test');
    vi.stubEnv('GIT_AUTHOR_EMAIL', 'takt@example.invalid');
    vi.stubEnv('GIT_COMMITTER_NAME', 'TAKT Test');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'takt@example.invalid');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function git(cwd: string, ...args: string[]): string {
    return runGit(cwd, args).toString().trim();
  }

  function commit(cwd: string, message: string): string {
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '--quiet', '-m', message);
    return git(cwd, 'rev-parse', 'HEAD');
  }

  function createGoalFixture() {
    const root = createTempDir();
    const source = createSourceRepo(root);
    git(source, 'branch', '-M', 'main');
    const goal = path.join(root, 'goal-worktree');
    git(source, 'worktree', 'add', '--quiet', '-b', 'goal/demo', goal);
    fs.writeFileSync(path.join(goal, '.gitignore'), '.takt/\n');
    fs.writeFileSync(path.join(goal, 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(goal, 'b.ts'), 'export const b = 1;\n');
    const baseCommit = commit(goal, 'goal starting point');
    const clonePath = path.join(root, 'takt-worktrees', 'task');
    return { root, source, goal, baseCommit, clonePath };
  }

  async function createTaskClone(fixture: ReturnType<typeof createGoalFixture>, mode: 'sync' | 'abortable') {
    const options = { worktree: fixture.clonePath, baseBranch: 'goal/demo', taskSlug: 'task-a' };
    return mode === 'sync'
      ? createSharedClone(fixture.goal, options)
      : createSharedCloneAbortable(fixture.goal, options);
  }

  function resolver(cwd: string) {
    return createTaskReviewScopeResolver({ getCwd: () => cwd, getPrContext: () => undefined });
  }

  async function inspect(cwd: string, runName: string, getReviewScope = resolver(cwd)) {
    const check = new MachineCheckRegistry({ projectRoot: cwd, customCommandsAllowed: false }).resolve({
      uses: 'ai-antipattern/redundant-optional-call',
    });
    const attempts = new MachineCheckAttemptTracker();
    const history: MachineCheckEvidence[] = [];
    const runRoot = path.join(cwd, '.takt', 'runs', runName);
    await runMachineChecks({
      machineChecks: [check], projectRoot: cwd, runRoot,
      entry: attempts.beginStep('implement', 'implement'),
      attempts, evidenceHistory: history, getReviewScope,
    });
    expect(history).toHaveLength(1);
    const evidence = history[0]!;
    const summary = JSON.parse(fs.readFileSync(path.join(runRoot, 'machine-checks', 'summary.json'), 'utf8')) as {
      attempts: Array<{ status: string; result: string; input?: string }>;
    };
    expect(summary.attempts).toHaveLength(1);
    expect(summary.attempts[0]!.status).toBe(evidence.status);
    const result = JSON.parse(fs.readFileSync(path.join(cwd, summary.attempts[0]!.result), 'utf8')) as {
      status: string; findings: Array<{ path: string }>;
    };
    expect(result.status).toBe(evidence.status);
    return { evidence, result };
  }

  it.each(['sync', 'abortable'] as const)('saves the actual goal worktree start under the final task branch and resolves it (%s)', async (mode) => {
    const fixture = createGoalFixture();
    const clone = await createTaskClone(fixture, mode);
    fs.writeFileSync(path.join(clone.path, 'a.ts'), 'export const a = 2;\n');

    expect(git(clone.path, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).toBe(
      ['goal/demo', clone.branch].sort().join('\n'),
    );
    expect(git(clone.path, 'rev-parse', toCloneBaseRef(clone.branch))).toBe(fixture.baseCommit);
    expect(resolveReviewScopeBaseRange(clone.path)).toEqual({ kind: 'branch_base', baseCommit: fixture.baseCommit });
    const scope = resolver(clone.path)();
    expect(scope).toMatchObject({ kind: 'collected', paths: ['a.ts'] });
    const text = renderTaskReviewScope(scope, 'ja');
    expect(text).toContain('- a.ts');
    expect(text).toContain(fixture.baseCommit.slice(0, 12));
    expect(text).not.toContain('base コミットを特定できなかった');
  });

  it.each(['sync', 'abortable'] as const)('saves a remote-only base commit rather than source HEAD (%s)', async (mode) => {
    const fixture = createGoalFixture();
    git(fixture.source, 'update-ref', 'refs/remotes/origin/remote-goal', fixture.baseCommit);
    const options = { worktree: fixture.clonePath, baseBranch: 'remote-goal', taskSlug: 'remote-task' };
    const clone = mode === 'sync'
      ? createSharedClone(fixture.source, options)
      : await createSharedCloneAbortable(fixture.source, options);

    expect(git(fixture.source, 'rev-parse', 'HEAD')).not.toBe(fixture.baseCommit);
    expect(git(clone.path, 'rev-parse', 'HEAD')).toBe(fixture.baseCommit);
    expect(git(clone.path, 'rev-parse', toCloneBaseRef(clone.branch))).toBe(fixture.baseCommit);
    expect(resolveReviewScopeBaseRange(clone.path)).toEqual({ kind: 'branch_base', baseCommit: fixture.baseCommit });
  });

  it.each(['sync', 'abortable'] as const)('uses the branch renamed after a metadata reservation conflict (%s)', async (mode) => {
    const fixture = createGoalFixture();
    const save = cloneMeta.saveGeneratedCloneMeta;
    let originalBranch: string | undefined;
    vi.spyOn(cloneMeta, 'saveGeneratedCloneMeta').mockImplementationOnce((project, branch, _clonePath, directory) => {
      originalBranch = branch;
      save(project, branch, path.join(fixture.root, 'competing-clone'), directory);
      return false;
    });
    const clone = await createTaskClone(fixture, mode);

    expect(clone.branch).not.toBe(originalBranch);
    expect(git(clone.path, 'rev-parse', toCloneBaseRef(clone.branch))).toBe(fixture.baseCommit);
    expect(resolveReviewScopeBaseRange(clone.path)).toEqual({ kind: 'branch_base', baseCommit: fixture.baseCommit });
  });

  it.each([
    { source: 'if (format) run({ format }); else run();\n', status: 'FAIL' },
    { source: 'run({ format });\n', status: 'PASS' },
  ])('inspects uncommitted changes in a real goal clone and persists $status', async ({ source, status }) => {
    const fixture = createGoalFixture();
    const clone = await createTaskClone(fixture, 'abortable');
    fs.writeFileSync(path.join(clone.path, 'a.ts'), source);

    const { evidence, result } = await inspect(clone.path, 'after-implement');

    expect(evidence.status).toBe(status);
    expect(result.findings.map(({ path }) => path)).toEqual(status === 'FAIL' ? ['a.ts'] : []);
  });

  it.each(['sync', 'abortable'] as const)('fails creation and removes its clone and metadata when the base cannot be saved (%s)', async (mode) => {
    const fixture = createGoalFixture();
    const save = cloneMeta.saveGeneratedCloneMeta;
    const publication = vi.spyOn(cloneMeta, 'saveGeneratedCloneMeta').mockImplementation((project, branch, clonePath, directory) => {
      const saved = save(project, branch, clonePath, directory);
      git(clonePath, 'update-ref', 'refs/takt/base', fixture.baseCommit);
      return saved;
    });

    await expect(createTaskClone(fixture, mode)).rejects.toThrow();

    expect(publication).toHaveBeenCalledOnce();
    const [project, branch, , directory] = publication.mock.calls[0]!;
    expect(fs.existsSync(fixture.clonePath)).toBe(false);
    expect(fs.existsSync(cloneMeta.getCloneMetaPath(project, branch, directory))).toBe(false);
  });

  it('keeps the original base through task commits, goal advancement and reuse of the same clone', async () => {
    const fixture = createGoalFixture();
    const clone = await createTaskClone(fixture, 'abortable');
    const resolve = resolver(clone.path);
    expect.soft(resolve()).toMatchObject({ paths: [], source: { baseRange: { kind: 'branch_base', baseCommit: fixture.baseCommit } } });

    fs.writeFileSync(path.join(clone.path, 'a.ts'), 'if (format) run({ format }); else run();\n');
    commit(clone.path, 'task A');
    fs.writeFileSync(path.join(clone.path, 'b.ts'), 'export const b = 2;\n');
    fs.writeFileSync(path.join(fixture.goal, 'c.ts'), 'export const otherTask = 1;\n');
    const advancedGoal = commit(fixture.goal, 'another task C');
    git(clone.path, 'fetch', '--no-write-fetch-head', fixture.goal, `${advancedGoal}:refs/heads/goal/demo`);

    expect.soft(resolve()).toMatchObject({ paths: ['a.ts', 'b.ts'], source: { baseRange: { kind: 'branch_base', baseCommit: fixture.baseCommit } } });
    const reused = resolveReusedWorktreeExecution(fixture.goal, {
      name: 'task-a', content: 'resume task', filePath: path.join(fixture.goal, '.takt', 'tasks.yaml'),
      createdAt: '2026-12-07T00:00:00.000Z', status: 'failed', worktreePath: clone.path, data: null,
    });
    expect(reused?.execCwd).toBe(clone.path);
    expect.soft(git(clone.path, 'for-each-ref', '--format=%(objectname)', toCloneBaseRef(clone.branch))).toBe(fixture.baseCommit);
    const resumedResolver = resolver(reused!.execCwd);
    expect(resumedResolver()).toMatchObject({ paths: ['a.ts', 'b.ts'], source: { baseRange: { kind: 'branch_base', baseCommit: fixture.baseCommit } } });
    const { evidence } = await inspect(clone.path, 'after-resume', resumedResolver);
    expect(evidence.status).toBe('FAIL');
    expect(evidence.findings.map(({ path }) => path)).toEqual(['a.ts']);
  });

  it('checks tracked and new files in an unmarked clone only while HEAD matches the branch creation record', async () => {
    const fixture = createGoalFixture();
    const clone = await createTaskClone(fixture, 'abortable');
    git(clone.path, 'update-ref', '-d', toCloneBaseRef(clone.branch));
    expect(git(clone.path, 'reflog', 'show', '--format=%H %gs', clone.branch)).toBe(
      `${fixture.baseCommit} branch: Created from HEAD`,
    );
    fs.writeFileSync(path.join(clone.path, 'a.ts'), 'if (format) run({ format }); else run();\n');
    fs.writeFileSync(path.join(clone.path, 'new.ts'), 'if (name) run({ name }); else run();\n');
    expect.soft(resolver(clone.path)()).toMatchObject({ paths: ['a.ts', 'new.ts'], source: { baseRange: { kind: 'branch_base', baseCommit: fixture.baseCommit } } });

    const { evidence } = await inspect(clone.path, 'legacy-uncommitted');
    expect(evidence.status).toBe('FAIL');
    expect(evidence.findings.map(({ path }) => path).sort()).toEqual(['a.ts', 'new.ts']);
  });

  it.each(['missing', 'clone', 'commit', 'other task', 'advanced HEAD'] as const)('keeps ERROR when an unmarked clone has only %s evidence', async (record) => {
    const fixture = createGoalFixture();
    const clone = await createTaskClone(fixture, 'abortable');
    // 古い作成元ブランチ名の印も消し、基点のない既存 clone を再現する。
    for (const ref of git(clone.path, 'for-each-ref', '--format=%(refname)', 'refs/takt/base').split('\n').filter(Boolean)) {
      git(clone.path, 'update-ref', '-d', ref);
    }
    fs.writeFileSync(path.join(clone.path, 'a.ts'), 'if (format) run({ format }); else run();\n');
    const taskCommit = commit(clone.path, 'branch: Created from HEAD');
    fs.rmSync(path.join(clone.path, '.git', 'logs'), { recursive: true, force: true });
    if (record === 'clone' || record === 'commit') {
      const message = record === 'clone' ? 'clone: from source' : 'commit: branch: Created from HEAD';
      git(clone.path, 'update-ref', `refs/heads/${clone.branch}`, fixture.baseCommit);
      fs.rmSync(path.join(clone.path, '.git', 'logs'), { recursive: true, force: true });
      git(clone.path, 'update-ref', '--create-reflog', '-m', message, `refs/heads/${clone.branch}`, taskCommit);
      expect(git(clone.path, 'reflog', 'show', '--format=%H %gs', clone.branch)).toBe(`${taskCommit} ${message}`);
    }
    if (record === 'advanced HEAD') {
      git(clone.path, 'update-ref', '--create-reflog', '-m', 'branch: Created from HEAD', `refs/heads/${clone.branch}`, fixture.baseCommit);
      git(clone.path, 'update-ref', '-m', 'commit: task change', `refs/heads/${clone.branch}`, taskCommit);
      git(clone.path, 'reflog', 'delete', '--rewrite', `${clone.branch}@{0}`);
      expect(git(clone.path, 'rev-parse', 'HEAD')).toBe(taskCommit);
      expect(git(clone.path, 'reflog', 'show', '--format=%H %gs', clone.branch)).toBe(`${fixture.baseCommit} branch: Created from HEAD`);
    }
    if (record === 'other task') {
      git(clone.path, 'update-ref', toCloneBaseRef('takt/other-task'), fixture.baseCommit);
    }
    expect(resolveReviewScopeBaseRange(clone.path)).toMatchObject({ kind: 'unresolved' });
    const { evidence } = await inspect(clone.path, `unsafe-${record.replaceAll(' ', '-')}`);
    expect(evidence.status).toBe('ERROR');
    expect(evidence.reason).toContain('review base is unresolved');
    expect(evidence.findings).toEqual([]);
  });
});

function createTempDir(): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-clone-isolation-'));
  tempDirs.push(tempDir);
  return tempDir;
}

function runGit(cwd: string, args: string[]): Buffer {
  return execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function createSourceRepo(tempDir: string): string {
  const repoDir = path.join(tempDir, 'source-main-repository');
  fs.mkdirSync(repoDir);
  runGit(repoDir, ['init', '--quiet']);
  runGit(repoDir, ['config', 'user.email', 'takt@example.com']);
  runGit(repoDir, ['config', 'user.name', 'TAKT Test']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'initial\n');
  runGit(repoDir, ['add', 'README.md']);
  runGit(repoDir, ['commit', '--quiet', '-m', 'initial']);
  return repoDir;
}

function rewriteGitFileToRelativeGitdir(worktreeDir: string): void {
  const gitFile = path.join(worktreeDir, '.git');
  const prefix = 'gitdir: ';
  const content = fs.readFileSync(gitFile, 'utf-8').trim();
  if (!content.startsWith(prefix)) {
    throw new Error(`Unexpected linked worktree .git file: ${content}`);
  }

  const gitdir = content.slice(prefix.length);
  const absoluteGitdir = path.isAbsolute(gitdir)
    ? gitdir
    : path.resolve(worktreeDir, gitdir);
  fs.writeFileSync(
    gitFile,
    `${prefix}${path.relative(fs.realpathSync(worktreeDir), fs.realpathSync(absoluteGitdir))}\n`,
  );
}

function filesContaining(rootDir: string, needle: string): string[] {
  const matches: string[] = [];
  const needleBuffer = Buffer.from(needle);

  function scan(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scan(entryPath);
        continue;
      }
      if (entry.isFile() && fs.readFileSync(entryPath).includes(needleBuffer)) {
        matches.push(path.relative(rootDir, entryPath));
      }
    }
  }

  scan(rootDir);
  return matches.sort();
}

function createPullRequestRepoFixture() {
  const tempDir = createTempDir();
  const remoteRepo = path.join(tempDir, 'origin.git');
  const projectRepo = path.join(tempDir, 'project');
  const updaterRepo = path.join(tempDir, 'base-updater');
  const clonePath = path.join(tempDir, 'pr-clone');
  const baseBranch = 'release/custom';
  const headBranch = 'feature/pr-head';

  runGit(tempDir, ['init', '--bare', '--quiet', remoteRepo]);
  runGit(tempDir, ['clone', '--quiet', remoteRepo, projectRepo]);
  runGit(projectRepo, ['config', 'user.email', 'takt@example.com']);
  runGit(projectRepo, ['config', 'user.name', 'TAKT Test']);
  runGit(projectRepo, ['switch', '--quiet', '-c', 'main']);
  fs.writeFileSync(path.join(projectRepo, 'README.md'), 'initial\n');
  runGit(projectRepo, ['add', 'README.md']);
  runGit(projectRepo, ['commit', '--quiet', '-m', 'initial']);
  runGit(projectRepo, ['push', '--quiet', '-u', 'origin', 'main']);

  runGit(projectRepo, ['switch', '--quiet', '-c', baseBranch]);
  fs.writeFileSync(path.join(projectRepo, 'base.txt'), 'base v1\n');
  runGit(projectRepo, ['add', 'base.txt']);
  runGit(projectRepo, ['commit', '--quiet', '-m', 'base v1']);
  runGit(projectRepo, ['push', '--quiet', '-u', 'origin', baseBranch]);
  const staleLocalBase = runGit(projectRepo, ['rev-parse', `refs/heads/${baseBranch}`]).toString().trim();

  runGit(projectRepo, ['switch', '--quiet', '-c', headBranch]);
  fs.writeFileSync(path.join(projectRepo, 'head.txt'), 'head\n');
  runGit(projectRepo, ['add', 'head.txt']);
  runGit(projectRepo, ['commit', '--quiet', '-m', 'head']);
  runGit(projectRepo, ['push', '--quiet', '-u', 'origin', headBranch]);
  const expectedHead = runGit(projectRepo, ['rev-parse', `refs/heads/${headBranch}`]).toString().trim();
  runGit(projectRepo, ['switch', '--quiet', 'main']);

  runGit(tempDir, ['clone', '--quiet', remoteRepo, updaterRepo]);
  runGit(updaterRepo, ['config', 'user.email', 'takt@example.com']);
  runGit(updaterRepo, ['config', 'user.name', 'TAKT Test']);
  runGit(updaterRepo, ['switch', '--quiet', baseBranch]);
  fs.writeFileSync(path.join(updaterRepo, 'base.txt'), 'base v2\n');
  runGit(updaterRepo, ['commit', '--quiet', '-am', 'base v2']);
  runGit(updaterRepo, ['push', '--quiet', 'origin', baseBranch]);
  const expectedBase = runGit(updaterRepo, ['rev-parse', 'HEAD']).toString().trim();
  expect(staleLocalBase).not.toBe(expectedBase);
  runGit(projectRepo, ['branch', '-D', baseBranch]);
  runGit(projectRepo, ['update-ref', '-d', `refs/remotes/origin/${baseBranch}`]);

  return {
    projectRepo,
    updaterRepo,
    clonePath,
    baseBranch,
    headBranch,
    expectedBase,
    expectedHead,
  };
}

function createPullRequestClone(fixture: ReturnType<typeof createPullRequestRepoFixture>) {
  return createSharedClone(fixture.projectRepo, {
    worktree: fixture.clonePath,
    taskSlug: 'pr-custom-base',
    branch: fixture.headBranch,
    baseBranch: fixture.baseBranch,
    pullRequestBaseBranch: fixture.baseBranch,
  });
}

function forceRewriteBase(
  updaterRepo: string,
  baseBranch: string,
  content: string,
): string {
  runGit(updaterRepo, ['switch', '--quiet', '-C', baseBranch, 'origin/main']);
  fs.writeFileSync(path.join(updaterRepo, 'base.txt'), `${content}\n`);
  runGit(updaterRepo, ['add', 'base.txt']);
  runGit(updaterRepo, ['commit', '--quiet', '-m', content]);
  runGit(updaterRepo, ['push', '--quiet', '--force', 'origin', baseBranch]);
  return runGit(updaterRepo, ['rev-parse', 'HEAD']).toString().trim();
}

describe('shared clone generated metadata isolation', () => {
  it.each(['sync', 'abortable'] as const)('clones a source with a commit-graph and operates independently afterward (%s)', async (mode) => {
    const tempDir = createTempDir();
    const sourceRepo = createSourceRepo(tempDir);
    const clonePath = path.join(tempDir, 'graph-clone');
    runGit(sourceRepo, ['branch', '-M', 'main']);
    runGit(sourceRepo, ['commit-graph', 'write', '--reachable']);
    runGit(sourceRepo, ['commit-graph', 'verify']);
    const sourceGraph = path.join(sourceRepo, '.git', 'objects', 'info', 'commit-graph');
    const graphBefore = fs.readFileSync(sourceGraph);
    const options = { worktree: clonePath, taskSlug: 'graph-isolation', baseBranch: 'main' };

    const result = mode === 'sync'
      ? createSharedClone(sourceRepo, options)
      : await createSharedCloneAbortable(sourceRepo, options);

    expect(fs.readFileSync(path.join(result.path, 'README.md'), 'utf8')).toBe('initial\n');
    expect(fs.readFileSync(sourceGraph)).toEqual(graphBefore);
    expect(fs.existsSync(path.join(result.path, '.git', 'objects', 'info', 'alternates'))).toBe(false);
    expect(runGit(result.path, ['config', '--local', '--get-regexp', '^core\\.']).toString())
      .not.toMatch(/core\.commitgraph/i);

    fs.writeFileSync(path.join(sourceRepo, 'fetched.txt'), 'after clone\n');
    runGit(sourceRepo, ['add', 'fetched.txt']);
    const tree = runGit(sourceRepo, ['write-tree']).toString().trim();
    const nextHead = runGit(sourceRepo, ['commit-tree', tree, '-p', 'HEAD', '-m', 'after clone']).toString().trim();
    runGit(sourceRepo, ['update-ref', 'refs/remotes/origin/main', nextHead]);
    runGit(sourceRepo, ['commit-graph', 'write', '--reachable']);
    if (mode === 'sync') {
      fetchCommitIntoIsolatedClone(sourceRepo, result.path, nextHead);
    } else {
      await fetchCommitIntoIsolatedCloneAbortable(sourceRepo, result.path, nextHead);
    }
    fs.renameSync(sourceRepo, path.join(tempDir, 'moved-source'));

    runGit(result.path, ['checkout', 'main']);
    runGit(result.path, ['merge', '--ff-only', nextHead]);
    expect(runGit(result.path, ['rev-parse', 'HEAD']).toString().trim()).toBe(nextHead);
    expect(fs.readFileSync(path.join(result.path, 'fetched.txt'), 'utf8')).toBe('after clone\n');
    runGit(result.path, ['fsck', '--no-dangling']);
  });

  it('materializes the latest custom PR base and remote head into exact isolated refs', () => {
    const fixture = createPullRequestRepoFixture();
    const result = createPullRequestClone(fixture);

    expect(result).toMatchObject({
      path: fixture.clonePath,
      branch: fixture.headBranch,
      pullRequestBaseRef: `refs/takt/pr-base/${fixture.baseBranch}`,
      pullRequestHeadRef: `refs/heads/${fixture.headBranch}`,
    });
    expect(runGit(fixture.clonePath, ['rev-parse', result.pullRequestBaseRef!]).toString().trim()).toBe(fixture.expectedBase);
    expect(runGit(fixture.clonePath, ['rev-parse', result.pullRequestHeadRef!]).toString().trim()).toBe(fixture.expectedHead);
    expect(() => runGit(
      fixture.clonePath,
      ['diff', '--stat', `${result.pullRequestBaseRef}...${result.pullRequestHeadRef}`],
    )).not.toThrow();
  });

  it('force-updates an existing PR base ref across repositories', () => {
    const fixture = createPullRequestRepoFixture();
    const result = createPullRequestClone(fixture);
    const rewrittenBase = forceRewriteBase(
      fixture.updaterRepo,
      fixture.baseBranch,
      'rewrite base',
    );

    expect(materializePullRequestBase(
      fixture.projectRepo,
      fixture.clonePath,
      fixture.baseBranch,
    )).toBe(`refs/takt/pr-base/${fixture.baseBranch}`);
    expect(runGit(
      fixture.projectRepo,
      ['rev-parse', `refs/remotes/origin/${fixture.baseBranch}`],
    ).toString().trim()).toBe(rewrittenBase);
    expect(runGit(
      fixture.clonePath,
      ['rev-parse', result.pullRequestBaseRef!],
    ).toString().trim()).toBe(rewrittenBase);
  }, 120_000);

  it('force-updates existing remote-tracking and PR base refs in the same repository', () => {
    const fixture = createPullRequestRepoFixture();
    createPullRequestClone(fixture);
    expect(materializePullRequestBase(
      fixture.projectRepo,
      fixture.projectRepo,
      fixture.baseBranch,
    )).toBe(`refs/takt/pr-base/${fixture.baseBranch}`);
    const rewrittenBase = forceRewriteBase(
      fixture.updaterRepo,
      fixture.baseBranch,
      'rewrite base again',
    );

    expect(materializePullRequestBase(
      fixture.projectRepo,
      fixture.projectRepo,
      fixture.baseBranch,
    )).toBe(`refs/takt/pr-base/${fixture.baseBranch}`);
    expect(runGit(
      fixture.projectRepo,
      ['rev-parse', `refs/remotes/origin/${fixture.baseBranch}`],
    ).toString().trim()).toBe(rewrittenBase);
    expect(
      runGit(
        fixture.projectRepo,
        ['rev-parse', `refs/takt/pr-base/${fixture.baseBranch}`],
      ).toString().trim(),
    ).toBe(rewrittenBase);
  }, 120_000);

  it('does not leave the source repo path in clone .git metadata for local branch clones', () => {
    const tempDir = createTempDir();
    const sourceRepo = createSourceRepo(tempDir);
    const clonePath = path.join(tempDir, 'local-branch-clone');

    runGit(sourceRepo, ['branch', 'feature/local-only']);

    createSharedClone(sourceRepo, {
      worktree: clonePath,
      taskSlug: 'local-isolation',
      branch: 'feature/local-only',
    });

    expect(filesContaining(path.join(clonePath, '.git'), sourceRepo)).toEqual([]);
  });

  it('does not leave the source repo path in clone .git metadata for remote tracking branch fetches', () => {
    const tempDir = createTempDir();
    const sourceRepo = createSourceRepo(tempDir);
    const clonePath = path.join(tempDir, 'remote-branch-clone');
    const branch = 'feature/remote-only';

    runGit(sourceRepo, ['update-ref', `refs/remotes/origin/${branch}`, 'HEAD']);

    createSharedClone(sourceRepo, {
      worktree: clonePath,
      taskSlug: 'remote-isolation',
      branch,
    });

    expect(filesContaining(path.join(clonePath, '.git'), sourceRepo)).toEqual([]);
    expect(fs.existsSync(path.join(clonePath, '.git', 'FETCH_HEAD'))).toBe(false);
  });

  it('clones a real linked worktree with a relative gitdir without exposing source paths in clone metadata', () => {
    const tempDir = createTempDir();
    const sourceRepo = createSourceRepo(tempDir);
    const linkedWorktree = path.join(tempDir, 'linked-worktree');
    const clonePath = path.join(tempDir, 'linked-worktree-clone');
    const branch = 'feature/linked-worktree-source';

    runGit(sourceRepo, ['worktree', 'add', '--quiet', '-b', branch, linkedWorktree, 'HEAD']);
    rewriteGitFileToRelativeGitdir(linkedWorktree);

    expect(process.cwd()).not.toBe(sourceRepo);
    expect(process.cwd()).not.toBe(path.dirname(linkedWorktree));
    createSharedClone(linkedWorktree, {
      worktree: clonePath,
      taskSlug: 'linked-worktree-isolation',
      branch,
    });

    const cloneGitDir = path.join(clonePath, '.git');
    expect(filesContaining(cloneGitDir, sourceRepo)).toEqual([]);
    expect(filesContaining(cloneGitDir, linkedWorktree)).toEqual([]);
    expect(filesContaining(cloneGitDir, tempDir)).toEqual([]);
    expect(fs.existsSync(path.join(cloneGitDir, 'FETCH_HEAD'))).toBe(false);
  });
});
