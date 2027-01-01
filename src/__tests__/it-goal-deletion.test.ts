import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createElement, useSyncExternalStore } from 'react';
import { Text, useInput } from 'ink';
import { render } from 'ink-testing-library';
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
import { DaemonRouting } from '../features/daemon/routing.js';
import { fireDirectorManager } from '../features/director/managerLifecycle.js';
import { ManagerView } from '../features/manager/ManagerView.js';
import { createTuiConversationPort } from '../features/manager/tuiConversationPort.js';
import type { ConversationCommand, SnapshotRead } from '../features/manager/conversationPort.js';
import type { ConversationClientSnapshot } from '../features/manager/conversationIpcClient.js';
import { orderSnapshotItems, snapshotItemKey } from '../features/manager/snapshotChanges.js';
import { goalDeletionTargetKey, useGoalDeletionBatch } from '../features/manager/useGoalDeletionBatch.js';
import { CLEAR_COMMAND } from '../features/manager/conversationCommands.js';
import type { ConversationRuntime } from '../features/manager/conversationRuntime.js';
import { removeManagerRepository } from '../features/manager/workspaceOperations.js';
import { getLabel } from '../shared/i18n/index.js';
import { conversationDaemon } from './helpers/conversation-daemon.js';
import { epicDefinition } from './helpers/epic-fixtures.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { whileDaemonSaveLockIsHeld } from './helpers/daemon-save-contention.js';
import { deferred } from './helpers/controlledDaemon.js';
import { DOWN, ENTER, GOAL_MENU, ManagerClientDouble, UP, waitFor } from './helpers/manager-tui-fixtures.js';

vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
}));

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

async function readConversationSnapshot(read: SnapshotRead, previous: ConversationClientSnapshot): Promise<ConversationClientSnapshot> {
  const items = new Map(read.mode === 'initial' ? [] : previous.items.map((item) => [snapshotItemKey(item), item] as const));
  let state = previous.state;
  for await (const item of read.items) {
    if (item.kind === 'state') state = item.state;
    else if (item.kind === 'remove') items.delete(item.key);
    else items.set(snapshotItemKey(item), item);
  }
  read.complete();
  return { connection: 'connected', readStatus: 'complete', error: null, state, items: orderSnapshotItems(items) };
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

  it.each([
    { relativeLock: 'tasks.yaml.lock', heldFor: 10_000, exhausted: false },
    { relativeLock: `goals/${goalId}/goal.json.lock`, heldFor: 10_000, exhausted: false },
    { relativeLock: 'tasks.yaml.lock', heldFor: 94_000, exhausted: true },
  ])('handles $heldFor ms of deletion contention on $relativeLock', async ({ relativeLock, heldFor, exhausted }) => {
      await new GoalStore(cwd).create({ ...goalRecord(), status: 'completed', completion });
      addGoalTask('selected-goal-task', goalId, 'completed');
      saveManagerEvent(cwd, { kind: 'registered', goalId });
      const lock = join(cwd, '.takt', relativeLock);
      const tasksFile = new TaskStore(cwd).getTasksFilePath();
      const originalYaml = readFileSync(tasksFile);
      writeFileSync(lock, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 });
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
      const messages: string[] = [];
      const restore = installDaemonErrorLog(async () => {}, async (message) => { messages.push(message); });
      const entered = deferred<void>();
      const link = fs.linkSync;
      const linking = vi.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
        if (target === lock) entered.resolve();
        return link(source, target);
      });
      const blocking = vi.spyOn(Atomics, 'wait').mockImplementation((_array, _index, _value, timeout) => {
        vi.advanceTimersByTime(timeout ?? 0);
        return 'timed-out';
      });
      try {
        const deletion = deleteFinishedGoal(cwd, goalId, globalConfigDirectory(), undefined);
        void deletion.then(() => entered.reject(new Error('Deletion did not acquire the target lock')), entered.reject);
        await entered.promise;
        await vi.advanceTimersByTimeAsync(heldFor);
        expect(new GoalStore(cwd).find(goalId)).toBeDefined();
        expect(readFileSync(tasksFile)).toEqual(originalYaml);
        expect(readManagerEvents(cwd).map(({ event }) => event.goalId)).toEqual([goalId]);
        if (exhausted) {
          await expect(deletion).rejects.toThrow('I/O deadline exceeded');
          expect(messages).toEqual([
            'Daemon storage goal-store-delete attempt=1 outcome=retry lockWaitMs=30000 writeMs=0',
            'Daemon storage goal-store-delete attempt=2 outcome=retry lockWaitMs=30000 writeMs=0',
            'Daemon storage goal-store-delete attempt=3 outcome=exhausted lockWaitMs=30000 writeMs=0',
          ]);
          return;
        }
        rmSync(lock);
        await deletion;
        expect(new GoalStore(cwd).find(goalId)).toBeUndefined();
        expect(taskNames()).toEqual([]);
        expect(readManagerEvents(cwd)).toEqual([]);
        expect(messages).toContainEqual(expect.stringMatching(/goal-store-delete attempt=1 outcome=saved lockWaitMs=10000 writeMs=\d+/u));
      } finally {
        restore();
        linking.mockRestore();
        blocking.mockRestore();
        vi.useRealTimers();
        rmSync(lock, { force: true });
      }
  });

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

    async function submitDeletion({ clearConversation = false, manager = false, specifyRepository = true, repositoryDirectory = cwd }:
      { clearConversation?: boolean; manager?: boolean; specifyRepository?: boolean; repositoryDirectory?: string } = {}) {
      const resolve = vi.fn<ConversationRuntime['resolve']>(async () => { throw new Error('Deletion must not call a provider'); });
      const daemon = await conversationDaemon(directory, { resolve, async close() {} });
      const delivery = { async deliver() { return { kind: 'delivered' as const }; } };
      try {
        const selected = await createTuiConversationPort(directory, delivery).resolve(manager ? { kind: 'workspace', workspaceId } : { kind: 'daemon' });
        const { attachmentId, read } = await daemon.input.open(selected, delivery);
        read.cancel();
        const command = manager
          ? { kind: 'delete_goal' as const, goalId, ...(specifyRepository ? { repositoryDirectory } : {}) }
          : { kind: 'delete_director_goal' as const, target };
        const receipt = await daemon.input.submit({ attachmentId, requestId: randomUUID(), speaker: selected.speaker, command });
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

    it.each([
      { operation: 'single', specifyRepository: false },
      { operation: 'batch', specifyRepository: true },
    ])('rejects the Manager $operation deletion when two assigned repositories contain the same goal ID', async ({ specifyRepository }) => {
      const store = new GoalStore(cwd);
      const before = await store.get(goalId);
      const otherStore = new GoalStore(otherRepository);
      const other = { ...goalRecord(), status: 'completed' as const, completion };
      await otherStore.create(other);

      expect(await submitDeletion({ manager: true, specifyRepository })).toMatchObject({ kind: 'turn_result', result: {
        kind: 'error', message: expect.stringContaining('one assigned repository'),
      } });
      expect(await store.get(goalId)).toEqual(before);
      expect(await otherStore.get(goalId)).toEqual(other);
    });

    it('rejects a Manager deletion if the only matching goal is outside the confirmed repository', async () => {
      const store = new GoalStore(cwd);
      const before = await store.get(goalId);

      expect(await submitDeletion({ manager: true, repositoryDirectory: otherRepository })).toMatchObject({
        kind: 'turn_result', result: { kind: 'error', code: 'invalid_assignment' },
      });
      expect(await store.get(goalId)).toEqual(before);
      expect(new GoalStore(otherRepository).find(goalId)).toBeUndefined();
    });

    it('deletes only records in the repository specified by the Manager command for a unique goal ID', async () => {
      const other = { ...goalRecord(), id: otherGoalId, executionStatus: 'aborted' as const };
      await new GoalStore(otherRepository).create(other);
      addGoalTask('selected-completed-task', goalId, 'completed');
      saveManagerEvent(cwd, { kind: 'registered', goalId });
      const run = join(cwd, '.takt', 'runs', 'selected-run');
      mkdirSync(run, { recursive: true });
      writeFileSync(join(run, 'meta.json'), '{}');

      expect(await submitDeletion({ manager: true })).toMatchObject({ kind: 'turn_result', result: { kind: 'notice' } });

      expect(new GoalStore(cwd).find(goalId)).toBeUndefined();
      expect(await new GoalStore(otherRepository).get(other.id)).toEqual(other);
      expect(taskNames()).toEqual([]);
      expect(readManagerEvents(cwd)).toEqual([]);
      expect(git(cwd, 'branch', '--list', goalRecord().branch, '--format=%(refname:short)')).toBe(goalRecord().branch);
      expect(existsSync(join(run, 'meta.json'))).toBe(true);
    });

    it.each(['pending', 'running'] as const)('preserves the selected Manager goal and records when it has a %s task', async (status) => {
      addGoalTask('unfinished-selected-task', goalId, status);
      const tasks = new TaskStore(cwd).read();

      expect(await submitDeletion({ manager: true })).toMatchObject({ kind: 'turn_result',
        result: { kind: 'error', message: expect.stringContaining('unfinished-selected-task') } });

      expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ id: goalId, status: 'completed' });
      expect(new TaskStore(cwd).read()).toEqual(tasks);
    });

    it('rejects a repository specified by the old Manager after reassignment while waiting for the Epic lock', async () => {
      lockWait.before = async () => {
        await removeManagerRepository({ kind: 'workspace', workspaceId, name: 'Director deletion',
          repositoryDirectories: [cwd, otherRepository] }, cwd, directory);
        await createWorkspace({ globalConfigDirectory: directory, name: 'New Manager', repositoryDirectories: [cwd] });
      };

      expect(await submitDeletion({ manager: true })).toMatchObject({ kind: 'turn_result',
        result: { kind: 'error', code: 'invalid_assignment' } });
      expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ id: goalId, status: 'completed' });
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

    it('clears the result of a Manager single deletion without a repository', async () => {
      expect(await submitDeletion({ manager: true, specifyRepository: false, clearConversation: true })).toBeUndefined();
      expect(new GoalStore(cwd).find(goalId)).toBeUndefined();
    });

    it('deletes completed goals either singly or in a batch from a fired Manager TUI', async () => {
      const store = new GoalStore(cwd);
      const single = await store.get(goalId);
      const batchGoals: Goal[] = [
        { ...single, id: otherGoalId, objective: 'First batch goal', branch: `${single.branch}-first` },
        { ...single, id: '550e8400-e29b-41d4-a716-446655440002', objective: 'Second batch goal', branch: `${single.branch}-second` },
      ];
      for (const goal of batchGoals) {
        git(cwd, 'branch', goal.branch);
        await store.create({ ...goal, completion: { ...completion, goalBranch: goal.branch } });
      }
      const goals = [single, ...batchGoals];
      for (const { id } of goals) {
        addGoalTask(`completed-${id}`, id, 'completed');
        saveManagerEvent(cwd, { kind: 'registered', goalId: id });
        const run = join(cwd, '.takt', 'runs', id);
        mkdirSync(run, { recursive: true });
        writeFileSync(join(run, 'meta.json'), '{}');
      }
      const routing = new DaemonRouting(directory);
      const identity = { kind: 'workspace' as const, workspaceId };
      const assignment = await routing.display(identity);
      if (assignment.kind !== 'workspace') throw new Error('Expected a workspace assignment');
      await fireDirectorManager(routing, target.managerId, new AbortController().signal);

      const resolve = vi.fn<ConversationRuntime['resolve']>(async () => { throw new Error('Deletion must not call a provider'); });
      const daemon = await conversationDaemon(directory, { resolve, async close() {} });
      const delivery = { async deliver() { return { kind: 'delivered' as const }; } };
      let app: ReturnType<typeof render> | undefined;
      try {
        const selected = await createTuiConversationPort(directory, delivery).resolve(identity);
        const { attachmentId, read } = await daemon.input.open(selected, delivery);
        const client = new ManagerClientDouble();
        client.change(await readConversationSnapshot(read, client.getSnapshot()));
        client.submit.mockImplementation(async (command, onAccepted) => {
          const receipt = await daemon.input.submit({ attachmentId, requestId: randomUUID(), speaker: selected.speaker, command });
          if (receipt.kind === 'accepted') onAccepted?.(receipt.operationId, receipt.acceptedSequence);
          return receipt;
        });
        async function deletionResult(commandCount: number) {
          await waitFor(() => expect(client.commands()).toHaveLength(commandCount));
          const operationId = await client.operation();
          await daemon.settled();
          const next = await readConversationSnapshot(await daemon.input.snapshot(attachmentId), client.getSnapshot());
          client.change(next);
          const item = next.items.find((item) => item.kind === 'turn_result' && item.operationId === operationId);
          return item?.kind === 'turn_result' ? item.result : undefined;
        }

        app = render(createElement(ManagerView, { cwd, lang: 'en', client, assignment, initialDiagnostics: [], onExit: vi.fn() }));
        app.stdin.write(GOAL_MENU);
        await waitFor(() => expect(app!.lastFrame()).toContain(batchGoals[0]!.objective));
        app.stdin.write(ENTER);
        await waitFor(() => expect(app!.lastFrame()).toContain(getLabel('manager.goalActions.delete', 'en')));
        app.stdin.write(ENTER);
        await waitFor(() => expect(app!.lastFrame()).toContain(getLabel('manager.deleteConfirmation', 'en')));
        app.stdin.write(UP);
        app.stdin.write(ENTER);
        expect(await deletionResult(1)).toMatchObject({ kind: 'notice' });
        expect(store.find(single.id)).toBeUndefined();
        await waitFor(() => expect(app!.lastFrame()).toContain(getLabel('manager.goalDeleted', 'en', { goalId: single.id })));

        app.stdin.write(GOAL_MENU);
        await waitFor(() => expect(app!.lastFrame()).toContain(batchGoals[1]!.objective));
        app.stdin.write(' ');
        app.stdin.write(DOWN);
        app.stdin.write(' ');
        app.stdin.write('d');
        await waitFor(() => expect(app!.lastFrame()).toContain(getLabel('manager.deleteConfirmation', 'en')));
        app.stdin.write(DOWN);
        app.stdin.write(ENTER);
        const batchResults = [await deletionResult(2), await deletionResult(3)];

        expect(client.commands()).toEqual([
          { kind: 'delete_goal', goalId: single.id },
          ...batchGoals.map(({ id }) => ({ kind: 'delete_goal', goalId: id, repositoryDirectory: cwd })),
        ]);
        expect(batchResults).toEqual(batchGoals.map(({ id }) => expect.objectContaining({
          kind: 'notice', message: expect.stringContaining(id),
        })));
        expect(taskNames()).toEqual([]);
        expect(readManagerEvents(cwd)).toEqual([]);
        for (const { id, branch } of goals) {
          expect(store.find(id)).toBeUndefined();
          expect(git(cwd, 'branch', '--list', branch, '--format=%(refname:short)')).toBe(branch);
          expect(existsSync(join(cwd, '.takt', 'runs', id, 'meta.json'))).toBe(true);
        }
        expect(resolve).not.toHaveBeenCalled();
      } finally {
        app?.unmount();
        await daemon.close();
      }
    });

    it('keeps a finished goal when the Director requests deletion after its Manager is fired', async () => {
      const store = new GoalStore(cwd);
      const before = await store.get(goalId);
      await fireDirectorManager(new DaemonRouting(directory), target.managerId, new AbortController().signal);

      expect(await submitDeletion()).toMatchObject({ kind: 'turn_result', result: { kind: 'error', code: 'invalid_assignment' } });
      expect(await store.get(goalId)).toEqual(before);
    });

    it.each(['notice', 'error'] as const)('restores a Manager batch %s after another attachment clears history and resumes once', async (kind) => {
      const secondGoalId = '550e8400-e29b-41d4-a716-446655440002';
      await new GoalStore(otherRepository).create({ ...goalRecord(), id: secondGoalId, status: 'completed', completion });
      await new GoalStore(cwd).create({ ...goalRecord(), id: otherGoalId, executionStatus: 'aborted' });
      if (kind === 'error') addGoalTask('unfinished-selected-task', goalId, 'pending');
      const resolve = vi.fn<ConversationRuntime['resolve']>(async () => { throw new Error('Deletion must not call a provider'); });
      const runtime = { resolve, async close() {} };
      let daemon = await conversationDaemon(directory, runtime);
      const delivery = { async deliver() { return { kind: 'delivered' as const }; } };
      const selected = await createTuiConversationPort(directory, delivery).resolve({ kind: 'workspace', workspaceId });
      const client = new ManagerClientDouble();
      let readView = client.getSnapshot();
      const report = vi.fn<(message: string) => void>();
      let batch!: ReturnType<typeof useGoalDeletionBatch>;
      function Probe() {
        const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot);
        batch = useGoalDeletionBatch(client, snapshot, 'en', report, client.refresh);
        useInput((_input, key) => { batch.handleInput(key); });
        return createElement(Text, null, batch.confirmation === null ? 'list' : 'confirm', ` ${snapshot.connection}/${snapshot.readStatus}`);
      }
      async function readSnapshot(read: SnapshotRead): Promise<ConversationClientSnapshot> {
        readView = await readConversationSnapshot(read, readView);
        return readView;
      }
      const entered = deferred<void>();
      const release = deferred<void>();
      let app: ReturnType<typeof render> | undefined;
      try {
        let opened = await daemon.input.open(selected, delivery);
        client.change(await readSnapshot(opened.read));
        client.submit.mockImplementation(async (command, onAccepted) => {
          const receipt = await daemon.input.submit({ attachmentId: opened.attachmentId, requestId: randomUUID(), speaker: selected.speaker, command });
          if (receipt.kind === 'accepted') onAccepted?.(receipt.operationId, receipt.acceptedSequence);
          return receipt;
        });
        app = render(createElement(Probe));
        const targets = client.getSnapshot().items.flatMap((item) => item.kind === 'goal' && (item.goal.id === goalId || item.goal.id === secondGoalId)
          ? [{ managerId: selected.conversationId, goal: item.goal }] : []);
        expect(targets.map(({ goal }) => goal.repositoryDirectory)).toEqual([cwd, otherRepository]);
        lockWait.before = async () => { entered.resolve(); await release.promise; };
        batch.open(targets);
        await waitFor(() => expect(app!.lastFrame()).toContain('confirm'));
        expect(client.commands()).toEqual([]);
        app.stdin.write(DOWN); app.stdin.write(ENTER);
        await entered.promise;
        const firstOperationId = await client.operation();
        client.change({ connection: 'disconnected', readStatus: 'incomplete' });
        daemon.input.detach(opened.attachmentId);
        release.resolve();
        await daemon.settled();
        expect(client.commands()).toHaveLength(1);
        expect(report).not.toHaveBeenCalled();

        const clearing = await daemon.input.open(selected, delivery);
        const beforeClear = await readSnapshot(clearing.read);
        const firstResult = beforeClear.items.find((item) => item.kind === 'turn_result' && item.operationId === firstOperationId);
        expect(firstResult).toMatchObject({ kind: 'turn_result', result: { kind } });
        const clear = await daemon.input.submit({ attachmentId: clearing.attachmentId, requestId: randomUUID(), speaker: selected.speaker,
          command: { kind: 'message', text: CLEAR_COMMAND } });
        if (clear.kind !== 'accepted') throw new Error(clear.message);
        await daemon.settled();
        const cached = await readSnapshot(await daemon.input.snapshot(clearing.attachmentId));
        expect.soft(cached.items).toContainEqual(firstResult);
        expect(cached.items).toContainEqual(expect.objectContaining({ kind: 'turn_result', operationId: clear.operationId,
          result: expect.objectContaining({ kind: 'notice' }) }));

        await daemon.close();
        daemon = await conversationDaemon(directory, runtime);
        opened = await daemon.input.open(selected, delivery);
        const restored = await readSnapshot(opened.read);
        expect.soft(restored.items).toContainEqual(firstResult);
        client.change({ ...restored, items: restored.items.filter((item) => item.kind !== 'turn_result' || item.operationId !== firstOperationId) });
        await waitFor(() => expect(app!.lastFrame()).toContain('connected/complete'));
        expect(client.commands()).toHaveLength(1);
        expect(batch.busy).toBe(true);
        expect(report).not.toHaveBeenCalled();

        client.change(restored);
        await waitFor(() => expect(client.commands()).toHaveLength(2));
        await client.operation();
        await daemon.settled();
        client.change(await readSnapshot(await daemon.input.snapshot(opened.attachmentId)));
        await waitFor(() => expect(batch.busy).toBe(false));
        client.change({ ...client.getSnapshot(), items: [...client.getSnapshot().items] });
        if (firstResult?.kind !== 'turn_result' || firstResult.result.kind !== 'notice' && firstResult.result.kind !== 'error') {
          throw new Error('Missing saved deletion result');
        }
        batch.observeResult(firstOperationId, firstResult.result);
        expect(client.commands()).toEqual(targets.map(({ goal }) => ({ kind: 'delete_goal', goalId: goal.id, repositoryDirectory: goal.repositoryDirectory })));
        expect(report).toHaveBeenCalledTimes(2);
        expect(report.mock.calls[0]![0]).toContain(cwd);
        expect(report.mock.calls[0]![0]).toContain(firstResult.result.message);
        expect(batch.deleted.has(goalDeletionTargetKey(targets[0]!))).toBe(kind === 'notice');
        expect(batch.deleted.has(goalDeletionTargetKey(targets[1]!))).toBe(true);
        expect(new GoalStore(cwd).find(goalId) !== undefined).toBe(kind === 'error');
        expect(new GoalStore(otherRepository).find(secondGoalId)).toBeUndefined();
        expect(await new GoalStore(cwd).get(otherGoalId)).toMatchObject({ id: otherGoalId });
        if (kind === 'error') {
          expect(firstResult.result.message).toContain('unfinished-selected-task');
          expect(taskNames()).toContain('unfinished-selected-task');
        }
        expect(resolve).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        app?.unmount();
        await daemon.close();
      }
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
