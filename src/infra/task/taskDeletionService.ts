import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { toTaskState } from './mapper.js';
import type { TaskState } from './types.js';
import { getSelfProcessIdentity } from './process.js';
import type { TasksFileData, TaskRecord } from './schema.js';
import type { LockedTaskStore } from './store.js';
import type { MeasureSaveWrite } from '../daemon/lock.js';

type DeletableTaskStatus = 'pending' | 'failed' | 'completed' | 'exceeded' | 'pr_failed';

/** Runs synchronously without the tasks.yaml lock. Throw to keep the record. */
export type TaskDeletionCleanup = () => void;

export class TaskDeletionService {
  constructor(private readonly store: LockedTaskStore) {}

  deleteTaskByNameAndStatus(
    name: string,
    status: DeletableTaskStatus,
    cleanup?: TaskDeletionCleanup,
  ): void {
    if (cleanup === undefined) {
      this.store.update((current) => {
        this.assertTaskExists(current, name, status);
        return {
          tasks: current.tasks.filter((task) => !(task.name === name && task.status === status)),
        };
      });
      return;
    }

    this.deleteTaskWithCleanup(name, status, () => {
      cleanup();
      return true;
    });
  }

  deleteTaskWithCleanup(
    name: string,
    status: DeletableTaskStatus,
    cleanup: () => boolean,
  ): boolean {
    const deletionId = this.reserve(name, status);
    let cleanupSucceeded: boolean;
    try { cleanupSucceeded = cleanup(); }
    catch (error) {
      this.releaseAfterFailure(name, status, deletionId, error);
    }
    return this.finish(name, status, deletionId, cleanupSucceeded);
  }

  /** Reserve the task while cleanup inspects the clone and reports any confirmed absent path. */
  async deleteLocalTaskWithInspection(target: TaskState, cleanup: () => Promise<string | undefined>): Promise<void> {
    const { name, status } = target;
    if (status === 'running' || target.remoteAssignment !== undefined) throw new Error('Expected a stopped local task');
    const deletionId = this.reserve(name, status, target);
    let removedClone: string | undefined;
    try {
      removedClone = await cleanup();
      this.finish(name, status, deletionId, true);
    } catch (error) {
      this.releaseAfterFailure(name, status, deletionId, error, removedClone);
    }
  }

  async cleanupCompletedPrClone(target: TaskState, cleanup: () => Promise<boolean>): Promise<void> {
    if (target.status !== 'completed' || !target.mergeTask || !target.worktreePath || target.remoteAssignment !== undefined) {
      throw new Error('Expected a completed local PR task with a clone');
    }
    const deletionId = this.reserve(target.name, target.status, target);
    let removedClone: string | undefined;
    try {
      if (await cleanup()) removedClone = target.worktreePath;
      this.clearDeletionReservation(target.name, target.status, deletionId, removedClone);
    } catch (error) {
      this.releaseAfterFailure(target.name, target.status, deletionId, error, removedClone);
    }
  }

  async deleteRemoteTask(
    name: string, status: DeletableTaskStatus, signal: AbortSignal, cleanup?: () => void, expected?: TaskState,
  ): Promise<void> {
    const deletionId = this.reserve(name, status, expected);
    try {
      const deadline = Date.now() + 60_000;
      for (;;) {
        signal.throwIfAborted();
        const task = this.store.read().tasks.find((task) => task.name === name && task.deletion?.id === deletionId);
        if (task === undefined) throw new Error('Remote deletion reservation was lost');
        if (task.deletion?.remote_ack) break;
        if (Date.now() >= deadline) throw new Error('Worker did not acknowledge workspace deletion within 60 seconds');
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
      cleanup?.();
      this.finish(name, status, deletionId, true);
    } catch (error) {
      this.releaseAfterFailure(name, status, deletionId, error);
    }
  }

  private releaseAfterFailure(
    name: string, status: DeletableTaskStatus, deletionId: string, error: unknown, removedClone?: string,
  ): never {
    try {
      this.clearDeletionReservation(name, status, deletionId, removedClone);
    } catch (releaseError) {
      throw new AggregateError([error, releaseError], `Task cleanup failed and its deletion reservation could not be cleared: ${name}`);
    }
    throw error;
  }

  private reserve(name: string, status: DeletableTaskStatus, expected?: TaskState): string {
    const deletionId = randomUUID();
    const processIdentity = getSelfProcessIdentity();
    this.store.update((current) => {
      const record = this.assertTaskExists(current, name, status);
      if (expected && !isDeepStrictEqual(toTaskState(expected.filePath, record), expected)) {
        throw new Error(`Task changed before deletion: ${name}`);
      }
      if (record.deletion) {
        throw new Error(`Task deletion already in progress: ${name} (${status})`);
      }
      return {
        tasks: current.tasks.map((task) => task.name === name && task.status === status
          ? {
            ...task,
            deletion: {
              id: deletionId,
              owner_pid: process.pid,
              ...(processIdentity === undefined ? {} : { owner_start_time: processIdentity.startTime }),
            },
          }
          : task),
      };
    }, { deletionId });

    return deletionId;
  }

  private finish(name: string, status: DeletableTaskStatus, deletionId: string, cleanupSucceeded: boolean): boolean {
    if (!cleanupSucceeded) {
      this.clearDeletionReservation(name, status, deletionId);
      return false;
    }

    this.store.update((current) => {
      const exists = current.tasks.some((task) => (
        task.name === name && task.status === status && task.deletion?.id === deletionId
      ));
      if (!exists) {
        throw new Error(`Task deletion reservation not found: ${name} (${status})`);
      }
      return { tasks: current.tasks.filter((task) => task.deletion?.id !== deletionId) };
    }, { deletionId });
    return true;
  }

  /** Removes only the records; branches and clones stay as they are. */
  deleteFinishedGoalTasks(goalId: string, measureWrite?: MeasureSaveWrite): void {
    this.store.update((current) => {
      const unfinished = current.tasks.filter((task) => task.goal_id === goalId
        && (task.status === 'pending' || task.status === 'running'));
      if (unfinished.length > 0) {
        throw new Error(`Goal has pending or running tasks: ${unfinished.map((task) => task.name).join(', ')}`);
      }
      return { tasks: current.tasks.filter((task) => task.goal_id !== goalId) };
    }, { measureWrite });
  }

  private clearDeletionReservation(
    name: string, status: DeletableTaskStatus, deletionId: string, removedClone?: string,
  ): void {
    this.store.update((current) => ({
      tasks: current.tasks.map((task) => {
        if (task.name !== name || task.status !== status || task.deletion?.id !== deletionId) return task;
        const restored = { ...task };
        delete restored.deletion;
        if (removedClone !== undefined && restored.worktree_path === removedClone) delete restored.worktree_path;
        return restored;
      }),
    }), { deletionId });
  }

  private assertTaskExists(
    current: TasksFileData,
    name: string,
    status: DeletableTaskStatus,
  ): TaskRecord {
    const record = current.tasks.find((task) => task.name === name && task.status === status);
    if (!record) {
      throw new Error(`Task not found: ${name} (${status})`);
    }
    return record;
  }
}
