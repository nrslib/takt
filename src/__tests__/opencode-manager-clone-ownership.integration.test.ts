import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import { GoalStore } from '../infra/goals/store.js';
import { TaskRunner } from '../infra/task/runner.js';
import { getCloneMetaPath } from '../infra/task/clone-meta.js';
import { resolveOpenCodeManagerCloneDirectories } from '../infra/opencode/manager-clone-directories.js';
import { isOpenCodeManagerReadAllowed, resolveOpenCodeManagerAccess } from '../infra/opencode/manager-access.js';
import { CloneManager } from '../infra/task/clone.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { createOpenCodeOwnedClone, initializeOpenCodeCloneRepository } from './helpers/opencode-clone-fixture.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(placement: 'external' | 'fallback' | 'custom' = 'external') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-clone-ownership-')));
  roots.push(root);
  const repository = join(root, 'repository');
  mkdirSync(repository);
  let clone;
  if (placement === 'fallback') {
    initializeOpenCodeCloneRepository(repository);
    const baseBranch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim();
    chmodSync(root, 0o555);
    try {
      clone = new CloneManager().createSharedClone(repository, {
        worktree: true, taskSlug: 'nested', branch: 'takt/fixture-owned', baseBranch, skipProjectLocalTaktSync: true,
      });
    } finally {
      chmodSync(root, 0o755);
    }
  } else clone = createOpenCodeOwnedClone(repository, join(placement === 'custom' ? repository : root, 'clone'));
  await new GoalStore(repository).create(goalRecord());
  const runner = new TaskRunner(repository);
  const task = runner.addTask('Inspect owned clone', { worktree: true, goal_id: goalId });
  runner.claimNextTasks(1);
  const running = runner.updateRunningTaskExecution(task.name, { runSlug: 'run', worktreePath: clone.path, branch: clone.branch });
  return { root, repository, clone, metadataPath: getCloneMetaPath(repository, clone.branch), runner, running };
}

async function expectCloneAccessRevokedAfterFinishedGoalTaskDeletion(placement: 'fallback' | 'custom') {
  const f = await fixture(placement);
  if (placement === 'fallback') expect(dirname(f.clone.path)).toBe(join(f.repository, '.takt', 'worktrees'));
  const report = join(f.clone.path, '.takt', 'runs', 'run', 'reports', 'report.md');
  mkdirSync(dirname(report), { recursive: true });
  writeFileSync(report, 'REPORT');
  expect(isOpenCodeManagerReadAllowed(report, await resolveOpenCodeManagerAccess([f.repository]))).toBe(true);
  f.runner.completeTask({ task: f.running, success: true, response: 'done', executionLog: [],
    startedAt: '2026-11-29T00:00:00Z', completedAt: '2026-11-29T00:01:00Z', branch: f.clone.branch, worktreePath: f.clone.path });
  f.runner.deleteFinishedGoalTasks(goalId);
  expect(existsSync(f.clone.path)).toBe(true);
  expect(existsSync(f.metadataPath)).toBe(true);
  expect(new GoalStore(f.repository).find(goalId)?.id).toBe(goalId);
  expect(isOpenCodeManagerReadAllowed(report, await resolveOpenCodeManagerAccess([f.repository]))).toBe(false);
  expect(readFileSync(report, 'utf8')).toBe('REPORT');
}

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'keeps a fallback clone protected after finished goal task deletion',
  async () => expectCloneAccessRevokedAfterFinishedGoalTaskDeletion('fallback'),
);

it('keeps a custom clone protected after finished goal task deletion', async () => {
  await expectCloneAccessRevokedAfterFinishedGoalTaskDeletion('custom');
});

it('authorizes a clone produced by CloneManager with the saved task execution', async () => {
  const f = await fixture();
  expect(await resolveOpenCodeManagerCloneDirectories([f.repository])).toEqual([f.clone.path]);
});

it.each(['branch', 'clonePath'])('rejects local ownership metadata with a mismatched %s', async (field) => {
  const f = await fixture();
  const metadata = JSON.parse(readFileSync(f.metadataPath, 'utf8'));
  const unrelated = join(f.root, 'unrelated');
  mkdirSync(unrelated);
  metadata[field] = field === 'branch' ? 'takt/other' : unrelated;
  writeFileSync(f.metadataPath, JSON.stringify(metadata));
  expect(await resolveOpenCodeManagerCloneDirectories([f.repository])).toEqual([]);
});
