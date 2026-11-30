import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { GoalStore } from '../infra/goals/store.js';
import { TaskRunner } from '../infra/task/runner.js';
import { getCloneMetaPath, saveCloneMeta } from '../infra/task/clone-meta.js';
import { isOpenCodeManagerWriteProtected, resolveOpenCodeManagerWriteProtectedPaths } from '../infra/opencode/manager-authorization.js';
import { resolveOpenCodeManagerCloneDirectories } from '../infra/opencode/manager-clone-directories.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { createOpenCodeOwnedClone, createOpenCodeStateSubmodule, trackOpenCodeStateFile } from './helpers/opencode-clone-fixture.js';

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function git(repository: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repository, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-clone-ownership-'))); roots.push(root);
  const repository = join(root, 'repository'); mkdirSync(repository);
  const clone = createOpenCodeOwnedClone(repository, join(root, 'clone'));
  await new GoalStore(repository).create(goalRecord());
  const runner = new TaskRunner(repository);
  const task = runner.addTask('Inspect owned clone', { worktree: true, goal_id: goalId });
  runner.claimNextTasks(1);
  runner.updateRunningTaskExecution(task.name, { runSlug: 'run', worktreePath: clone.path, branch: clone.branch });
  const records = [join(repository, '.takt', 'tasks.yaml'), join(repository, '.takt', 'goals', goalId, 'goal.json'), getCloneMetaPath(repository, clone.branch)];
  return { root, repository, clone, records };
}

it('authorizes a clone produced by CloneManager with the saved task execution', async () => {
  const f = await fixture();
  expect(await resolveOpenCodeManagerCloneDirectories([f.repository])).toEqual([f.clone.path]);
});

it.each([0, 1, 2].flatMap(record => ['index', 'HEAD only'].map(origin => ({ record, origin }))))(
  'rejects record $record from $origin with identical stored bytes', async ({ record, origin }) => {
    const f = await fixture();
    expect(await resolveOpenCodeManagerCloneDirectories([f.repository])).toEqual([f.clone.path]);
    const path = f.records[record]!;
    const content = readFileSync(path);
    trackOpenCodeStateFile(f.repository, path, origin as 'index' | 'HEAD only');
    expect(readFileSync(path)).toEqual(content);
    expect(await resolveOpenCodeManagerCloneDirectories([f.repository])).toEqual([]);
  });

it.each(['branch', 'clonePath'])('rejects local ownership metadata with a mismatched %s', async (field) => {
  const f = await fixture();
  const metadata = JSON.parse(readFileSync(f.records[2]!, 'utf8'));
  const unrelated = join(f.root, 'unrelated'); mkdirSync(unrelated);
  metadata[field] = field === 'branch' ? 'takt/other' : unrelated;
  writeFileSync(f.records[2]!, JSON.stringify(metadata));
  expect(await resolveOpenCodeManagerCloneDirectories([f.repository])).toEqual([]);
});

it.each([0, 1, 2].flatMap(record => (['index', 'HEAD only'] as const).map(origin => ({ record, origin }))))(
  'checks filesystem identity for case variants of record $record from $origin', async ({ record, origin }) => {
    const f = await fixture();
    const path = f.records[record]!;
    const content = readFileSync(path);
    const alias = join(f.repository, relative(f.repository, path).toUpperCase());
    if (!existsSync(alias)) { mkdirSync(dirname(alias), { recursive: true }); writeFileSync(alias, content); }
    const actual = lstatSync(path);
    const other = lstatSync(alias);
    const sameFile = actual.dev === other.dev && actual.ino === other.ino;
    trackOpenCodeStateFile(f.repository, alias, origin);
    expect(readFileSync(path)).toEqual(content);
    expect(await resolveOpenCodeManagerCloneDirectories([f.repository])).toEqual(sameFile ? [] : [f.clone.path]);
  });

it('does not run repository fsmonitor, hooks or filters during authorization', async () => {
  const f = await fixture();
  const marker = join(f.root, 'external-command-ran');
  const script = join(f.root, 'unexpected.sh');
  writeFileSync(script, `#!/bin/sh\nprintf x > '${marker}'\n`, { mode: 0o755 });
  const hooks = join(f.root, 'hooks'); mkdirSync(hooks);
  writeFileSync(join(hooks, 'post-index-change'), readFileSync(script), { mode: 0o755 });
  git(f.repository, ['config', 'core.fsmonitor', script]);
  git(f.repository, ['config', 'core.hooksPath', hooks]);
  git(f.repository, ['config', 'filter.fixture.clean', script]);
  git(f.repository, ['config', 'filter.fixture.smudge', script]);
  writeFileSync(join(f.repository, '.gitattributes'), '* filter=fixture\n');
  expect(await resolveOpenCodeManagerCloneDirectories([f.repository])).toEqual([f.clone.path]);
  expect(existsSync(marker)).toBe(false);
});

it('uses the assigned repository index instead of a caller-selected empty index', async () => {
  const f = await fixture();
  trackOpenCodeStateFile(f.repository, f.records[0]!, 'index');
  const alternate = join(f.root, 'empty-index');
  execFileSync('git', ['read-tree', '--empty'], { cwd: f.repository,
    env: { ...process.env, GIT_INDEX_FILE: alternate }, stdio: 'pipe' });
  vi.stubEnv('GIT_INDEX_FILE', alternate);
  expect(await resolveOpenCodeManagerCloneDirectories([f.repository])).toEqual([]);
});

it('rejects a symlink in place of local ownership metadata', async () => {
  const f = await fixture();
  const other = join(f.root, 'other-metadata.json');
  writeFileSync(other, readFileSync(f.records[2]!));
  rmSync(f.records[2]!);
  symlinkSync(other, f.records[2]!);
  expect(await resolveOpenCodeManagerCloneDirectories([f.repository])).toEqual([]);
});

it.each([0, 1, 2].flatMap(record => (['index', 'HEAD only'] as const).map(origin => ({ record, origin })) ))(
  'rejects submodule record $record tracked by $origin without changing its contents', async ({ record, origin }) => {
    const f = await fixture();
    const child = createOpenCodeStateSubmodule(f.repository);
    expect(git(f.repository, ['ls-files', '--stage', '--', '.takt'])).toMatch(/^160000 /);
    expect(await resolveOpenCodeManagerCloneDirectories([f.repository])).toEqual([f.clone.path]);
    const file = f.records[record]!;
    const content = readFileSync(file);
    trackOpenCodeStateFile(child, file, origin);
    expect(readFileSync(file)).toEqual(content);
    expect(await resolveOpenCodeManagerCloneDirectories([f.repository])).toEqual([]);
  });

it('protects authorization records, symlink aliases and submodule Git state before any clone is assigned', async () => {
  const f = await fixture();
  createOpenCodeStateSubmodule(f.repository);
  writeFileSync(f.records[0]!, JSON.stringify({ tasks: [] }));
  const alias = join(f.repository, 'state-link'); symlinkSync(join(f.repository, '.takt'), alias, 'dir');
  const paths = await resolveOpenCodeManagerWriteProtectedPaths([f.repository]);
  for (const path of [...f.records, join(alias, 'tasks.yaml'), join(f.repository, '.takt/goals/new/goal.json'),
    join(f.repository, '.takt/clone-meta/new.json'), join(f.repository, '.takt/.git'), join(f.repository, '.git/modules/takt/index')]) {
    expect(await isOpenCodeManagerWriteProtected(path, paths)).toBe(true);
  }
  expect(await isOpenCodeManagerWriteProtected(join(f.repository, 'main.ts'), paths)).toBe(false);
});

it('protects the gitfile, external Git directory and common directory of a linked worktree', async () => {
  const f = await fixture();
  const workspace = join(f.root, 'linked');
  git(f.repository, ['worktree', 'add', '-b', 'linked', workspace, 'HEAD']);
  await new GoalStore(workspace).create(goalRecord());
  saveCloneMeta(workspace, f.clone.branch, f.clone.path);
  const runner = new TaskRunner(workspace);
  const task = runner.addTask('linked', { worktree: true, goal_id: goalId }); runner.claimNextTasks(1);
  runner.updateRunningTaskExecution(task.name, { runSlug: 'run', worktreePath: f.clone.path, branch: f.clone.branch });
  const paths = await resolveOpenCodeManagerWriteProtectedPaths([workspace]);
  const directory = git(workspace, ['rev-parse', '--absolute-git-dir']);
  const common = git(workspace, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  for (const path of [join(workspace, '.git'), join(directory, 'index'), join(common, 'config')]) {
    expect(await isOpenCodeManagerWriteProtected(path, paths)).toBe(true);
  }
  expect(await resolveOpenCodeManagerCloneDirectories([workspace])).toEqual([f.clone.path]);
});

it('keeps normal edits available before the first Git commit', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-unborn-authorization-'))); roots.push(root);
  git(root, ['init', '--quiet']);
  const paths = await resolveOpenCodeManagerWriteProtectedPaths([root]);
  expect(await isOpenCodeManagerWriteProtected(join(root, 'main.ts'), paths)).toBe(false);
  expect(await isOpenCodeManagerWriteProtected(join(root, '.takt/tasks.yaml'), paths)).toBe(true);
});
