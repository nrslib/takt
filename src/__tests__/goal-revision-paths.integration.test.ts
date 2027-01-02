import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { DaemonPersistedFiles } from '../infra/daemon/persistedFiles.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { installDaemonErrorLog } from '../infra/daemon/diagnostics.js';
import { withRepositoryAssignmentLocks } from '../infra/conversations/assignmentLock.js';
import * as privateFiles from '../infra/daemon/privateFile.js';
import { GoalStore } from '../infra/goals/store.js';
import { goalAgreement } from '../infra/goals/revision.js';
import { prepareGoalRevision } from '../features/director/goalRevision.js';
import { conversationId } from '../infra/conversations/identity.js';
import { goalRecord } from './helpers/goal-fixtures.js';

let root: string;
let repository: string;
let other: string;
let files: DaemonPersistedFiles;
const goal = goalRecord();
const goalFile = (directory: string) => join(directory, '.takt', 'goals', goal.id, 'goal.json');
beforeEach(async () => {
  root = join(getGlobalConfigDir(), randomUUID());
  repository = join(root, 'repository');
  other = join(root, 'other');
  await mkdir(repository, { recursive: true });
  await mkdir(other);
  await new GoalStore(repository).create(goal);
  await new GoalStore(other).create({ ...goal, objective: 'Other repository agreement' });
  files = new DaemonPersistedFiles(getGlobalConfigDir());
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

function revision() {
  return { proposalId: randomUUID(), proposalRevision: 1,
    directorConversationId: conversationId({ kind: 'daemon' }),
    managerId: conversationId({ kind: 'repository', repositoryDirectory: repository }),
    approvedAt: '2026-12-09T00:00:00.000Z',
    goalRevision: { goalId: goal.id, baseVersion: 1, previous: goalAgreement(goal), reason: 'New agreement' },
    agreement: { ...goalAgreement(goal), objective: 'Revised agreement' } };
}
function prepare() {
  return prepareGoalRevision(getGlobalConfigDir(), { kind: 'repository', repositoryDirectory: repository,
    repositoryDirectories: [repository] }, repository, goal.id, 'New agreement');
}
async function replaceParent(component: '.takt' | 'goals' | 'goal') {
  const parts = component === '.takt' ? ['.takt'] : component === 'goals' ? ['.takt', 'goals'] : ['.takt', 'goals', goal.id];
  const path = join(repository, ...parts);
  await rename(path, join(root, `original-${component}`));
  await symlink(join(other, ...parts), path, 'dir');
}

it('reads, revises and records publication on a normal path and preserves missing-goal results', async () => {
  expect(await prepare()).toMatchObject({ goalId: goal.id, baseVersion: 1, previous: goalAgreement(goal) });
  expect(await files.reviseGoal(repository, revision(), new AbortController().signal)).toMatchObject({ acceptanceCriteriaVersion: 2 });
  expect((await files.markGoalRevisionPublished(repository, goal.id, 2)).definitionHistory![0]!.notificationPending).toBeUndefined();
  const missing = randomUUID();
  expect(await files.readGoal(repository, missing)).toBeUndefined();
  await expect(files.markGoalRevisionPublished(repository, missing, 2)).rejects.toHaveProperty('code', 'ENOENT');
});

it.each(['assignment', 'agreement'] as const)('counts the goal revision write in the %s lock trial', async (boundary) => {
  const signal = new AbortController().signal;
  const input = revision();
  const messages: string[] = [];
  const restore = installDaemonErrorLog(async () => {}, async (message) => { messages.push(message); });
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const acquire = FileAsyncLock.prototype.acquire;
  vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(async function (this: FileAsyncLock, path, options) {
    const release = await acquire.call(this, path, options);
    if (boundary === 'agreement' ? path.endsWith(`goal-agreement-${goal.id}.lock`) : path.includes('/assignment-locks/')) now += 4_000;
    return release;
  });
  const original = privateFiles.writePrivateFile;
  const write = vi.spyOn(privateFiles, 'writePrivateFile').mockImplementation(async (path, ...args) => {
    if (path === goalFile(repository)) now += 2_000;
    await original(path, ...args);
  });
  const approve = () => withRepositoryAssignmentLocks(getGlobalConfigDir(), [repository], signal, (measureWrite) =>
    files.reviseGoal(repository, input, signal, measureWrite), { daemonSave: true });
  try {
    const first = await approve();
    expect(first.acceptanceCriteriaVersion).toBe(2);
    expect(first.definitionHistory).toHaveLength(1);
    expect(await approve()).toEqual(first);
    expect(await new GoalStore(repository).get(goal.id)).toEqual(first);
    expect(write.mock.calls.filter(([path]) => path === goalFile(repository))).toHaveLength(1);
    expect(messages).toEqual([`Daemon storage ${boundary === 'agreement' ? 'goal-agreement' : 'file-locks'} attempt=1 outcome=saved lockWaitMs=4000 writeMs=2000`]);
  } finally { restore(); }
});

it.each(['.takt', 'goals', 'goal'] as const)('rejects a %s symlink before reading or locking and leaves the other repository unchanged', async component => {
  const before = await readFile(goalFile(other));
  await replaceParent(component);
  const acquire = vi.spyOn(FileAsyncLock.prototype, 'acquire');
  await expect(prepare()).rejects.toThrow();
  await expect(files.reviseGoal(repository, revision(), new AbortController().signal)).rejects.toThrow();
  await expect(files.markGoalRevisionPublished(repository, goal.id, 2)).rejects.toThrow();
  expect(acquire).not.toHaveBeenCalled();
  expect((await readFile(goalFile(other))).equals(before)).toBe(true);
  expect(await readdir(join(other, '.takt'))).toEqual(['goals']);
});

it('rejects a parent replaced between proposal creation and approval', async () => {
  const proposal = await prepare();
  const before = await readFile(goalFile(other));
  await replaceParent('goals');
  await expect(files.reviseGoal(repository, { ...revision(), goalRevision: proposal }, new AbortController().signal)).rejects.toThrow();
  expect((await readFile(goalFile(other))).equals(before)).toBe(true);
});

it.each(['agreement', 'storage'] as const)('checks the goal path again after acquiring the %s lock', async boundary => {
  const before = await readFile(goalFile(other));
  const acquire = FileAsyncLock.prototype.acquire;
  vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(async function(this: FileAsyncLock, ...args) {
    const release = await acquire.apply(this, args);
    const path = args[0];
    if (boundary === 'agreement' ? path.includes('goal-agreement-') : path.endsWith('goal-execution.lock')) {
      await replaceParent('goals');
    }
    return release;
  });
  await expect(files.reviseGoal(repository, revision(), new AbortController().signal)).rejects.toThrow();
  expect((await readFile(goalFile(other))).equals(before)).toBe(true);
});

it('checks the path before writing after a successful read', async () => {
  const before = await readFile(goalFile(other));
  const read = privateFiles.readEntirePrivateFile;
  vi.spyOn(privateFiles, 'readEntirePrivateFile').mockImplementationOnce(async path => {
    const content = await read(path);
    await replaceParent('goals');
    return content;
  });
  await expect(files.reviseGoal(repository, revision(), new AbortController().signal)).rejects.toThrow();
  expect((await readFile(goalFile(other))).equals(before)).toBe(true);
});

it.each(['symlink', 'directory'] as const)('rejects a non-regular goal file (%s)', async kind => {
  const before = await readFile(goalFile(other));
  await rm(goalFile(repository));
  if (kind === 'symlink') await symlink(goalFile(other), goalFile(repository));
  else await mkdir(goalFile(repository));
  await expect(files.readGoal(repository, goal.id)).rejects.toThrow();
  await expect(files.reviseGoal(repository, revision(), new AbortController().signal)).rejects.toThrow();
  expect((await readFile(goalFile(other))).equals(before)).toBe(true);
});

it('rejects an unsafe agreement lock target without changing either record', async () => {
  const before = await readFile(goalFile(repository));
  const outside = await readFile(goalFile(other));
  await symlink(goalFile(other), join(repository, '.takt', `goal-agreement-${goal.id}.lock`));
  await expect(files.reviseGoal(repository, revision(), new AbortController().signal)).rejects.toThrow();
  expect((await readFile(goalFile(repository))).equals(before)).toBe(true);
  expect((await readFile(goalFile(other))).equals(outside)).toBe(true);
});

it('rejects a non-directory ancestor', async () => {
  await rm(join(repository, '.takt', 'goals'), { recursive: true });
  await writeFile(join(repository, '.takt', 'goals'), 'not a directory');
  await expect(files.readGoal(repository, goal.id)).rejects.toThrow();
});
