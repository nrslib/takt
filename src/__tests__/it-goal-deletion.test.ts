import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspace, removeWorkspaceRepository } from '../infra/config/global/workspaceRegistry.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { FileAsyncLock, type MeasureSaveWrite } from '../infra/daemon/lock.js';
import { installDaemonErrorLog } from '../infra/daemon/diagnostics.js';
import * as privateFiles from '../shared/utils/private-file.js';
import { abortEpic, addEpicMember, createEpic } from '../infra/epics/index.js';
import type { EpicOwner } from '../infra/epics/schema.js';
import { deleteFinishedGoal } from '../infra/goals/deletion.js';
import { readManagerEvents, saveManagerEvent } from '../infra/goals/events.js';
import { GoalStore } from '../infra/goals/store.js';
import type { Goal } from '../infra/goals/schema.js';
import { TaskRunner } from '../infra/task/runner.js';
import { TaskStore } from '../infra/task/store.js';
import { conversationId } from '../infra/conversations/identity.js';
import { createTuiConversationPort } from '../features/manager/tuiConversationPort.js';
import type { ConversationCommand } from '../features/manager/conversationPort.js';
import { CLEAR_COMMAND } from '../features/manager/conversationCommands.js';
import type { ConversationRuntime } from '../features/manager/conversationRuntime.js';
import { removeManagerRepository } from '../features/manager/workspaceOperations.js';
import { conversationDaemon } from './helpers/conversation-daemon.js';
import { epicDefinition } from './helpers/epic-fixtures.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { whileDaemonSaveLockIsHeld } from './helpers/daemon-save-contention.js';

const lockWait = vi.hoisted(() => ({ before: undefined as (() => Promise<void>) | undefined }));
// ロックを待つ間に別の操作が進む順序を、時間に頼らず再現するため、次に取るロックの前に一度だけ処理を挟む。
vi.mock('../infra/epics/lock.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../infra/epics/lock.js')>();
  return {
    ...original,
    withWorkspaceEpicLock: async <T>(configDirectory: string, workspaceId: string,
      action: (measureWrite: MeasureSaveWrite) => Promise<T>): Promise<T> => {
      const before = lockWait.before;
      lockWait.before = undefined;
      if (before !== undefined) await before();
      return original.withWorkspaceEpicLock(configDirectory, workspaceId, action);
    },
  };
});

const otherGoalId = '550e8400-e29b-41d4-a716-446655440001';
const startedAt = '2026-11-18T00:00:00.000Z';
const completedAt = '2026-11-18T00:10:00.000Z';
const completion = {
  goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', targetSha: 'b'.repeat(40),
  summary: 'Integrated', instructions: ['Verified merge'],
  changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function globalConfigDirectory(): string {
  const directory = process.env.TAKT_CONFIG_DIR;
  if (directory === undefined) throw new Error('Isolated test configuration is required');
  return directory;
}

describe('deleteFinishedGoal', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'takt-goal-deletion-')));
    git(cwd, 'init', '--initial-branch=main');
    git(cwd, '-c', 'user.name=TAKT Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init');
    git(cwd, 'branch', goalRecord().branch);
    git(cwd, 'branch', 'integration/goal');
  });

  afterEach(() => {
    lockWait.before = undefined;
    rmSync(cwd, { recursive: true, force: true });
  });

  function addGoalTask(name: string, goal: string, status: 'pending' | 'running' | 'completed' | 'failed'): void {
    new TaskRunner(cwd).addTask(`${name} content`, { slug: name, goal_id: goal });
    if (status === 'pending') return;
    new TaskStore(cwd).update((current) => ({ tasks: current.tasks.map((task) => task.name !== name ? task : {
      ...task, status, started_at: startedAt,
      ...(status === 'running' ? { owner_pid: process.pid } : { completed_at: completedAt }),
      ...(status === 'failed' ? { failure: { error: 'Task failed' } } : {}),
    }) }));
  }

  function deletedGoalsDirectory(): string {
    return join(cwd, '.takt', 'tmp', 'deleted-goals');
  }

  function taskNames(): string[] {
    return new TaskStore(cwd).read().tasks.map((task) => task.name);
  }

  describe('Director goal deletion', () => {
    let directory: string;
    let workspaceId: string;
    let otherRepository: string;
    let target: Extract<ConversationCommand, { kind: 'delete_director_goal' }>['target'];

    beforeEach(async () => {
      directory = join(cwd, 'director-config');
      otherRepository = join(cwd, 'other-repository');
      mkdirSync(otherRepository);
      git(otherRepository, 'init', '--initial-branch=main');
      const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'Director deletion',
        repositoryDirectories: [cwd, otherRepository] });
      workspaceId = workspace.id;
      target = { managerId: conversationId({ kind: 'workspace', workspaceId }), repositoryDirectory: cwd, goalId };
      await new GoalStore(cwd).create({ ...goalRecord(), status: 'completed', completion });
    });

    async function submitDeletion({ clearConversation = false }: { clearConversation?: boolean } = {}) {
      const resolve = vi.fn<ConversationRuntime['resolve']>(async () => { throw new Error('Deletion must not call a provider'); });
      const daemon = await conversationDaemon(directory, { resolve, async close() {} });
      const delivery = { async deliver() { return { kind: 'delivered' as const }; } };
      try {
        const selected = await createTuiConversationPort(directory, delivery).resolve({ kind: 'daemon' });
        const { attachmentId, read } = await daemon.input.open(selected, delivery);
        read.cancel();
        const receipt = await daemon.input.submit({ attachmentId, requestId: randomUUID(), speaker: selected.speaker,
          command: { kind: 'delete_director_goal', target } });
        if (receipt.kind !== 'accepted') throw new Error(receipt.message);
        await daemon.settled();
        let currentAttachment = attachmentId;
        let clearOperationId: string | undefined;
        if (clearConversation) {
          daemon.input.detach(currentAttachment);
          const reopened = await daemon.input.open(selected, delivery);
          currentAttachment = reopened.attachmentId;
          reopened.read.cancel();
          const clear = await daemon.input.submit({ attachmentId: currentAttachment, requestId: randomUUID(), speaker: selected.speaker,
            command: { kind: 'message', text: CLEAR_COMMAND } });
          if (clear.kind !== 'accepted') throw new Error(clear.message);
          clearOperationId = clear.operationId;
          await daemon.settled();
        }
        const snapshot = await daemon.input.snapshot(currentAttachment);
        const items = [];
        for await (const item of snapshot.items) items.push(item);
        snapshot.complete();
        expect(resolve).not.toHaveBeenCalled();
        if (clearOperationId !== undefined) expect(items).toContainEqual(expect.objectContaining({
          kind: 'turn_result', operationId: clearOperationId, result: expect.objectContaining({ kind: 'notice' }),
        }));
        return items.find((item) => item.kind === 'turn_result' && item.operationId === receipt.operationId);
      } finally { await daemon.close(); }
    }

    it('deletes only the selected repository when two workspace goals share an ID', async () => {
      const other = { ...goalRecord(), executionStatus: 'aborted' as const };
      await new GoalStore(otherRepository).create(other);

      expect(await submitDeletion()).toMatchObject({ kind: 'turn_result', result: { kind: 'notice' } });

      expect(new GoalStore(cwd).find(goalId)).toBeUndefined();
      expect(await new GoalStore(otherRepository).get(goalId)).toEqual(other);
    });

    it('restores the saved deletion result after the Director clears the conversation', async () => {
      expect(await submitDeletion({ clearConversation: true }))
        .toMatchObject({ kind: 'turn_result', result: { kind: 'notice' } });
    });

    it.each([
      ['manager-locks', 4_000], ['assignment-locks', 4_000], ['epics.lock', 4_000],
      ['manager-locks', 31_000], ['assignment-locks', 31_000],
    ] as const)('measures one Director deletion write with %s held for %i ms', async (lock, durationMs) => {
      addGoalTask('selected-goal-task', goalId, 'completed');
      addGoalTask('other-goal-task', otherGoalId, 'pending');
      if (lock === 'manager-locks' && durationMs === 4_000) {
        await removeWorkspaceRepository(directory, workspaceId, cwd);
        await registerProject({ globalConfigDirectory: directory, projectDirectory: cwd, command: 'manager', managerUsed: true });
        target.managerId = conversationId({ kind: 'repository', repositoryDirectory: cwd });
      }
      const repositoryId = conversationId({ kind: 'repository', repositoryDirectory: cwd });
      const lockPath = lock === 'epics.lock' ? join(directory, 'workspaces', workspaceId, lock)
        : join(directory, 'conversations', lock, `${lock === 'manager-locks' ? target.managerId : repositoryId}.lock`);
      const tasksFile = new TaskStore(cwd).getTasksFilePath();
      const messages: string[] = [];
      const restore = installDaemonErrorLog(async () => {}, async (message) => { messages.push(message); });
      const original = privateFiles.writePrivateFileWithMode;
      const writes = vi.spyOn(privateFiles, 'writePrivateFileWithMode').mockImplementation((path, ...args) => {
        if (path === tasksFile) vi.advanceTimersByTime(2_000);
        original(path, ...args);
      });
      try {
        const { result, times } = await whileDaemonSaveLockIsHeld(lockPath, durationMs, submitDeletion);
        expect(result).toMatchObject({ kind: 'turn_result', result: { kind: 'notice' } });
        expect(times).toEqual(durationMs === 31_000 ? [0, 31_000] : [0]);
        expect(writes.mock.calls.filter(([path]) => path === tasksFile)).toHaveLength(1);
        expect(taskNames()).toEqual(['other-goal-task']);
        expect(new GoalStore(cwd).find(goalId)).toBeUndefined();
        const operation = lock === 'epics.lock' ? 'exclusive' : 'file-locks';
        expect(messages.filter((message) => message.startsWith(`Daemon storage ${operation} `))).toEqual(durationMs === 31_000 ? [
          'Daemon storage file-locks attempt=1 outcome=retry lockWaitMs=30000 writeMs=0',
          'Daemon storage file-locks attempt=2 outcome=saved lockWaitMs=0 writeMs=2000',
        ] : [`Daemon storage ${operation} attempt=1 outcome=saved lockWaitMs=4000 writeMs=2000`]);
      } finally { writes.mockRestore(); restore(); }
    });

    it('keeps the task file and goal when a pending task blocks Director deletion', async () => {
      addGoalTask('selected-goal-pending-task', goalId, 'pending');
      const path = new TaskStore(cwd).getTasksFilePath();
      const before = readFileSync(path);
      const writes = vi.spyOn(privateFiles, 'writePrivateFileWithMode');
      try {
        expect(await submitDeletion()).toMatchObject({ kind: 'turn_result', result: { kind: 'error' } });
        expect(readFileSync(path)).toEqual(before);
        expect(writes.mock.calls.filter(([file]) => file === path)).toHaveLength(0);
        expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ id: goalId, status: 'completed' });
      } finally { writes.mockRestore(); }
    });

    it('rejects a Director deletion if the repository changes workspace before the Epic lock is acquired', async () => {
      addGoalTask('selected-goal-task', goalId, 'completed');
      const path = new TaskStore(cwd).getTasksFilePath();
      const before = readFileSync(path);
      lockWait.before = async () => {
        await removeManagerRepository({ kind: 'workspace', workspaceId, name: 'Director deletion',
          repositoryDirectories: [cwd, otherRepository] }, cwd, directory);
        await createWorkspace({ globalConfigDirectory: directory, name: 'New assignment', repositoryDirectories: [cwd] });
      };

      expect(await submitDeletion()).toMatchObject({ kind: 'turn_result', result: { kind: 'error', code: 'invalid_assignment' } });
      expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ id: goalId, status: 'completed' });
      expect(readFileSync(path)).toEqual(before);
    });

    it('reports the referencing Epic and preserves the selected goal', async () => {
      const owner = { globalConfigDirectory: directory, workspaceId };
      const epicId = (await createEpic({ ...owner, ...epicDefinition(), reason: 'Verify the workspace release' })).id;
      await addEpicMember({ ...owner, epicId, member: { repositoryDirectory: cwd, goalId }, reason: 'Part of the release' });

      expect(await submitDeletion()).toMatchObject({ kind: 'turn_result',
        result: { kind: 'error', message: expect.stringContaining(epicId) } });
      expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ id: goalId, status: 'completed' });
    });
  });

  it.each<{ name: string; goal: Goal }>([
    { name: 'completed', goal: { ...goalRecord(), status: 'completed', integrationBranch: 'integration/goal', completion } },
    { name: 'aborted', goal: { ...goalRecord(), executionStatus: 'aborted', integrationBranch: 'integration/goal' } },
  ])('removes the $name goal record and its task records while keeping branches and runs', async ({ goal }) => {
    await new GoalStore(cwd).create(goal);
    addGoalTask('goal-completed-task', goalId, 'completed');
    addGoalTask('goal-failed-task', goalId, 'failed');
    addGoalTask('other-goal-task', otherGoalId, 'pending');
    const runDirectory = join(cwd, '.takt', 'runs', 'goal-run');
    mkdirSync(runDirectory, { recursive: true });
    writeFileSync(join(runDirectory, 'meta.json'), '{}');

    await deleteFinishedGoal(cwd, goalId, globalConfigDirectory(), undefined);

    expect(existsSync(join(cwd, '.takt', 'goals', goalId))).toBe(false);
    expect(new GoalStore(cwd).find(goalId)).toBeUndefined();
    expect(readdirSync(deletedGoalsDirectory())).toEqual([]);
    expect(taskNames()).toEqual(['other-goal-task']);
    expect(git(cwd, 'branch', '--list', goal.branch, 'integration/goal', '--format=%(refname:short)').split('\n').sort())
      .toEqual(['integration/goal', goal.branch].sort());
    expect(existsSync(join(runDirectory, 'meta.json'))).toBe(true);
  });

  it.each<Goal>([
    goalRecord(),
    { ...goalRecord(), executionStatus: 'paused' },
    { ...goalRecord(), status: 'awaiting_merge', completion },
  ])('refuses an unfinished goal ($status/$executionStatus) and keeps its records', async (goal) => {
    await new GoalStore(cwd).create(goal);
    addGoalTask('goal-completed-task', goalId, 'completed');
    const tasksBefore = new TaskStore(cwd).read();

    await expect(deleteFinishedGoal(cwd, goalId, globalConfigDirectory(), undefined)).rejects.toThrow('Only a completed or aborted goal can be deleted');

    expect(await new GoalStore(cwd).get(goalId)).toEqual(goal);
    expect(new TaskStore(cwd).read()).toEqual(tasksBefore);
  });

  it.each(['pending', 'running'] as const)('refuses a finished goal that still has a %s task and keeps every record', async (status) => {
    const goal: Goal = { ...goalRecord(), executionStatus: 'aborted' };
    await new GoalStore(cwd).create(goal);
    addGoalTask('goal-completed-task', goalId, 'completed');
    addGoalTask('goal-unfinished-task', goalId, status);
    const tasksBefore = new TaskStore(cwd).read();

    await expect(deleteFinishedGoal(cwd, goalId, globalConfigDirectory(), undefined)).rejects.toThrow('Goal has pending or running tasks: goal-unfinished-task');

    expect(await new GoalStore(cwd).get(goalId)).toEqual(goal);
    expect(new TaskStore(cwd).read()).toEqual(tasksBefore);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps the deleted goal out of listings when its moved files cannot be removed',
    async () => {
      await new GoalStore(cwd).create({ ...goalRecord(), status: 'completed', completion });
      await new GoalStore(cwd).create({ ...goalRecord(), id: otherGoalId });
      const undeletable = join(cwd, '.takt', 'goals', goalId, 'undeletable');
      mkdirSync(undeletable);
      writeFileSync(join(undeletable, 'file'), '');
      chmodSync(undeletable, 0o500);
      try {
        await expect(deleteFinishedGoal(cwd, goalId, globalConfigDirectory(), undefined)).rejects.toThrow(goalId);

        expect(existsSync(join(cwd, '.takt', 'goals', goalId))).toBe(false);
        expect(new GoalStore(cwd).find(goalId)).toBeUndefined();
        const listed = await new GoalStore(cwd).list();
        expect(listed.errors).toEqual([]);
        expect(listed.goals.map((goal) => goal.id)).toEqual([otherGoalId]);
      } finally {
        for (const removed of readdirSync(deletedGoalsDirectory())) chmodSync(join(deletedGoalsDirectory(), removed, 'undeletable'), 0o700);
      }
    },
  );

  it('removes saved manager events for the deleted goal and keeps events for other goals', async () => {
    await new GoalStore(cwd).create({ ...goalRecord(), status: 'completed', completion });
    await new GoalStore(cwd).create({ ...goalRecord(), id: otherGoalId });
    saveManagerEvent(cwd, { kind: 'registered', goalId });
    saveManagerEvent(cwd, { kind: 'resumed', goalId });
    saveManagerEvent(cwd, { kind: 'registered', goalId: otherGoalId });

    await deleteFinishedGoal(cwd, goalId, globalConfigDirectory(), undefined);

    expect(readManagerEvents(cwd).map(({ event }) => event.goalId)).toEqual([otherGoalId]);
  });

  it('keeps the clone directory of a failed task after removing its record', async () => {
    await new GoalStore(cwd).create({ ...goalRecord(), executionStatus: 'aborted' });
    addGoalTask('goal-failed-task', goalId, 'failed');
    const cloneDirectory = join(cwd, 'clones', 'goal-failed-task');
    mkdirSync(cloneDirectory, { recursive: true });
    writeFileSync(join(cloneDirectory, 'unpushed.txt'), 'work in progress');
    new TaskStore(cwd).update((current) => ({ tasks: current.tasks.map((task) => ({ ...task, worktree_path: cloneDirectory })) }));

    await deleteFinishedGoal(cwd, goalId, globalConfigDirectory(), undefined);

    expect(taskNames()).toEqual([]);
    expect(existsSync(join(cloneDirectory, 'unpushed.txt'))).toBe(true);
  });

  describe('in a workspace', () => {
    let owner: EpicOwner;

    beforeEach(async () => {
      const workspace = await createWorkspace({ globalConfigDirectory: globalConfigDirectory(), name: 'goal deletion', repositoryDirectories: [cwd] });
      owner = { globalConfigDirectory: globalConfigDirectory(), workspaceId: workspace.id };
    });

    it.each(['active', 'aborted'] as const)('refuses a finished goal that an %s Epic references and keeps its records', async (epicStatus) => {
      const goal: Goal = { ...goalRecord(), status: 'completed', completion };
      await new GoalStore(cwd).create(goal);
      addGoalTask('goal-completed-task', goalId, 'completed');
      const epicId = (await createEpic({ ...owner, ...epicDefinition(), reason: 'Check the integration' })).id;
      await addEpicMember({ ...owner, epicId, member: { repositoryDirectory: cwd, goalId }, reason: 'Integrated goal' });
      if (epicStatus === 'aborted') await abortEpic({ ...owner, epicId, reason: 'No longer needed' });
      const tasksBefore = new TaskStore(cwd).read();

      await expect(deleteFinishedGoal(cwd, goalId, owner.globalConfigDirectory, owner.workspaceId)).rejects.toThrow(epicId);

      expect(await new GoalStore(cwd).get(goalId)).toEqual(goal);
      expect(new TaskStore(cwd).read()).toEqual(tasksBefore);
    });

    it('refuses from the repository manager when an Epic of the workspace the repository left references the goal', async () => {
      const goal: Goal = { ...goalRecord(), status: 'completed', completion };
      await new GoalStore(cwd).create(goal);
      const epicId = (await createEpic({ ...owner, ...epicDefinition(), reason: 'Check the integration' })).id;
      await addEpicMember({ ...owner, epicId, member: { repositoryDirectory: cwd, goalId }, reason: 'Integrated goal' });
      await abortEpic({ ...owner, epicId, reason: 'No longer needed' });
      await removeWorkspaceRepository(owner.globalConfigDirectory, owner.workspaceId, cwd);

      await expect(deleteFinishedGoal(cwd, goalId, owner.globalConfigDirectory, undefined)).rejects.toThrow(epicId);

      expect(await new GoalStore(cwd).get(goalId)).toEqual(goal);
    });

    it('refuses when the repository moves to another workspace whose Epic adds the goal while the deletion waits for the lock', async () => {
      const goal: Goal = { ...goalRecord(), status: 'completed', completion };
      await new GoalStore(cwd).create(goal);
      addGoalTask('goal-completed-task', goalId, 'completed');
      const tasksBefore = new TaskStore(cwd).read();
      let otherEpicId: string | undefined;
      lockWait.before = async () => {
        await removeWorkspaceRepository(owner.globalConfigDirectory, owner.workspaceId, cwd);
        const other = await createWorkspace({ globalConfigDirectory: owner.globalConfigDirectory, name: 'other workspace', repositoryDirectories: [cwd] });
        const otherOwner = { globalConfigDirectory: owner.globalConfigDirectory, workspaceId: other.id };
        otherEpicId = (await createEpic({ ...otherOwner, ...epicDefinition(), reason: 'Check the integration' })).id;
        await addEpicMember({ ...otherOwner, epicId: otherEpicId, member: { repositoryDirectory: cwd, goalId }, reason: 'Integrated goal' });
      };

      const deletion = deleteFinishedGoal(cwd, goalId, owner.globalConfigDirectory, owner.workspaceId);
      await deletion.catch(() => undefined);

      expect(otherEpicId).toBeDefined();
      await expect(deletion).rejects.toThrow(otherEpicId!);
      expect(await new GoalStore(cwd).get(goalId)).toEqual(goal);
      expect(new TaskStore(cwd).read()).toEqual(tasksBefore);
    });

    it('deletes a finished goal that no workspace Epic references', async () => {
      await new GoalStore(cwd).create({ ...goalRecord(), status: 'completed', completion });
      await createEpic({ ...owner, ...epicDefinition(), reason: 'Unrelated Epic' });

      await deleteFinishedGoal(cwd, goalId, owner.globalConfigDirectory, owner.workspaceId);

      expect(new GoalStore(cwd).find(goalId)).toBeUndefined();
    });
  });
});
