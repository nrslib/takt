import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { GoalStore } from '../infra/goals/store.js';
import { completeGoal } from '../infra/goals/integration.js';
import { deleteFinishedGoal } from '../infra/goals/deletion.js';
import { isGoalContentIncluded } from '../infra/goals/git-command.js';
import { DaemonPersistedFiles } from '../infra/daemon/persistedFiles.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { goalAgreement } from '../infra/goals/revision.js';
import { conversationId } from '../infra/conversations/identity.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { deferred } from './helpers/daemon-turn.js';

const external = vi.hoisted(() => ({ sha: vi.fn(), refSha: vi.fn(), command: vi.fn(), find: vi.fn(), create: vi.fn() }));
vi.mock('../infra/goals/branch-sync.js', () => ({ synchronizeGoalBranch: vi.fn(async () => {}) }));
vi.mock('../infra/goals/git-command.js', async original => ({ ...await original<typeof import('../infra/goals/git-command.js')>(),
  resolveGoalBranchSha: external.sha, readGoalRefShaSync: external.refSha, fetchGoalIntegrationBranchSha: vi.fn(async () => 'b'.repeat(40)),
  goalGitText: vi.fn(async () => ''),
  isGoalContentIncluded: vi.fn(async () => false), runGoalGit: vi.fn(async () => '') }));
vi.mock('../infra/goals/diff-summary.js', () => ({ GOAL_DIFF_MAX_FILES: 50, readGoalDiffSummary: vi.fn(async () => ({
  filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false,
})) }));
vi.mock('../infra/goals/merge-git.js', () => ({ targetWorktrees: vi.fn(async () => []) }));
vi.mock('../infra/config/resolveConfigValue.js', () => ({ resolveConfigValue: () => 'github' }));
vi.mock('../infra/github/pr-command.js', () => ({ runPrCommand: external.command }));
vi.mock('../infra/github/GitHubProvider.js', () => ({ GitHubProvider: class {
  findExistingPr = external.find;
  fetchPrDetails = vi.fn(async () => ({ number: pr.number, prUrl: pr.url, headSha: sha,
    sameRepository: true, headBranch: goalRecord().branch, baseBranch: 'main' }));
  createPullRequest = external.create;
} }));

const sha = 'a'.repeat(40);
const pr = { number: 42, url: 'https://github.com/example/project/pull/42' };
const policy = { question: true, awaiting_merge: true, completed: true, progress: true, blocked: true, custom: true };
let cwd: string;
let store: GoalStore;
let files: DaemonPersistedFiles;
beforeEach(async () => {
  vi.resetAllMocks();
  cwd = join(getGlobalConfigDir(), randomUUID());
  await mkdir(cwd);
  store = new GoalStore(cwd);
  files = new DaemonPersistedFiles(getGlobalConfigDir());
  external.sha.mockResolvedValue(sha);
  external.create.mockReturnValue({ success: true, url: pr.url });
  external.command.mockResolvedValue(JSON.stringify({ body: 'Previous body' }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(cwd, { recursive: true, force: true }); });

async function revise() {
  const goal = await store.get(goalRecord().id);
  return files.reviseGoal(cwd, { proposalId: randomUUID(), proposalRevision: 1,
    directorConversationId: conversationId({ kind: 'daemon' }),
    managerId: conversationId({ kind: 'repository', repositoryDirectory: cwd }),
    approvedAt: '2026-12-09T00:00:00.000Z',
    goalRevision: { goalId: goal.id, baseVersion: 1, previous: goalAgreement(goal), reason: 'New agreement' },
    agreement: { ...goalAgreement(goal), objective: 'Version two' },
  }, new AbortController().signal);
}
function complete(signal?: AbortSignal) {
  return completeGoal(cwd, goalRecord().id, sha, 'Reviewed version one', 'approve', signal, policy, 'Check manually', 'en');
}
async function setup(kind: 'create' | 'edit' | 'retry') {
  const goal = goalRecord();
  await store.create(kind === 'retry' ? { ...goal, status: 'awaiting_merge', completion: {
    goalBranch: goal.branch, goalSha: sha, targetBranch: 'main', summary: 'Saved evidence', instructions: [],
    humanChecks: 'Check manually', changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
  } } : { ...goal, ...(kind === 'edit' ? { pullRequest: pr } : {}) });
  external.find.mockReturnValue(kind === 'edit' ? pr : undefined);
}

it.each(['create', 'edit', 'retry'] as const)('serializes a revision arriving after the last version check before PR %s', async kind => {
  await setup(kind);
  const checked = deferred<void>();
  const resume = deferred<void>();
  const revisionWaiting = deferred<void>();
  const order: string[] = [];
  let checks = 0;
  external.sha.mockImplementation(async () => {
    if (++checks === (kind === 'edit' ? 4 : 5)) { checked.resolve(); await resume.promise; }
    return sha;
  });
  external.create.mockImplementation(() => { order.push(`pr-v${store.getSync(goalRecord().id).acceptanceCriteriaVersion}`); return { success: true, url: pr.url }; });
  external.command.mockImplementation(async (args: string[]) => {
    if (args[1] === 'edit') order.push(`pr-v${store.getSync(goalRecord().id).acceptanceCriteriaVersion}`);
    return JSON.stringify({ body: 'Previous body' });
  });
  const acquire = FileAsyncLock.prototype.acquire;
  let locks = 0;
  vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(function(this: FileAsyncLock, path, options) {
    if (path === join(cwd, '.takt', `goal-agreement-${goalRecord().id}.lock`) && ++locks === 2) revisionWaiting.resolve();
    return acquire.call(this, path, options);
  });
  const completing = complete();
  await checked.promise;
  const revision = revise().then(saved => { order.push('revision-v2'); return saved; });
  await Promise.race([revision, revisionWaiting.promise]);
  resume.resolve();
  await Promise.all([completing, revision]);
  expect(order).toEqual(['pr-v1', 'revision-v2']);
  expect(await store.get(goalRecord().id)).toMatchObject({ acceptanceCriteriaVersion: 2, status: 'created', pullRequest: pr });
});

it.each(['create', 'edit', 'retry'] as const)('rejects old completion before PR %s when the revision saves first', async kind => {
  await setup(kind);
  const verifying = deferred<void>();
  const resume = deferred<void>();
  external.sha.mockImplementationOnce(async () => { verifying.resolve(); await resume.promise; return sha; });
  const completing = complete();
  const refused = expect(completing).rejects.toThrow(/agreement.*changed/iu);
  await verifying.promise;
  await revise();
  resume.resolve();
  await refused;
  expect(external.create).not.toHaveBeenCalled();
  expect(external.command.mock.calls.filter(([args]) => args[1] === 'edit')).toHaveLength(0);
  expect(await store.get(goalRecord().id)).toMatchObject({ acceptanceCriteriaVersion: 2, status: 'created',
    ...(kind === 'edit' ? { pullRequest: pr } : {}) });
});

it.each(['failure', 'abort'] as const)('releases the PR lock after %s and retains the existing PR', async outcome => {
  await setup('edit');
  const controller = new AbortController();
  external.command.mockImplementation(async (args: string[]) => {
    if (args[1] === 'edit') {
      if (outcome === 'abort') { controller.abort(new Error('Publication aborted')); controller.signal.throwIfAborted(); }
      throw new Error('Edit unavailable');
    }
    return JSON.stringify({ body: 'Previous body' });
  });
  if (outcome === 'abort') await expect(complete(controller.signal)).rejects.toThrow('Publication aborted');
  else expect(await complete(controller.signal)).toHaveProperty('pullRequestBodyError');
  expect((await store.get(goalRecord().id)).pullRequest).toEqual(pr);
  expect(await revise()).toMatchObject({ acceptanceCriteriaVersion: 2, status: 'created', pullRequest: pr });
});

it.each(['after release', 'before release'] as const)('completes and deletes a finished goal when deletion is %s', async timing => {
  await setup('create');
  const targetSha = 'b'.repeat(40);
  external.sha.mockImplementation(async (_cwd, branch) => branch === 'main' ? targetSha : sha);
  external.refSha.mockImplementation((_cwd, ref) => {
    if (ref === 'refs/heads/main') return targetSha;
    if (ref === 'refs/heads/' + goalRecord().branch) return sha;
    throw new Error('Unexpected completion ref: ' + ref);
  });
  vi.mocked(isGoalContentIncluded).mockResolvedValue(true);
  const saved = deferred<void>();
  const resume = deferred<void>();
  const update = GoalStore.prototype.update;
  vi.spyOn(GoalStore.prototype, 'update').mockImplementation(async function(this: GoalStore, ...args) {
    const goal = await update.apply(this, args);
    if (goal.status === 'completed') { saved.resolve(); await resume.promise; }
    return goal;
  });
  const completing = complete();
  try {
    await Promise.race([saved.promise, completing.then(() => { throw new Error('Completion returned before saving the goal'); })]);
    expect((await store.get(goalRecord().id)).status).toBe('completed');
    if (timing === 'before release') await deleteFinishedGoal(cwd, goalRecord().id, getGlobalConfigDir(), undefined);
  } finally { resume.resolve(); }
  await expect(completing).resolves.toMatchObject({ status: 'merged', sha: targetSha });
  if (timing === 'after release') await deleteFinishedGoal(cwd, goalRecord().id, getGlobalConfigDir(), undefined);
  expect(await files.readGoal(cwd, goalRecord().id)).toBeUndefined();
});
