import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { FileLockContentionError, isRecordedProcessAlive, withFileLock, type FileLockAcquisitionErrorHandler } from '../fs/file-lock.js';
import { TasksFileSchema, serializeTasksFileData, type TasksFileData } from './schema.js';
import { normalizePersistedTasksFile } from './taskConfigSerialization.js';
import { createLogger } from '../../shared/utils/index.js';
import { lstatIfExists } from '../../shared/utils/pathBoundary.js';
import {
  ensurePrivateDirectory,
  readPrivateFileState,
  writePrivateFileWithMode,
} from '../../shared/utils/private-file.js';
import { FileAsyncLock, type DaemonSaveAttempt, type MeasureSaveWrite } from '../daemon/lock.js';
import { reportDaemonError, withDaemonStorageDiagnostics } from '../daemon/diagnostics.js';
import { getGlobalConfigDir } from '../config/paths.js';

const log = createLogger('task-store');
const TASKS_FILE_NAME = 'tasks.yaml';
const TASK_LOCK_RETRY_MS = 25;
const taskLockBusy = Symbol('task lock busy');

type TaskMutation = (current: TasksFileData) => TasksFileData | undefined;
type TaskWriteOptions = { deletionId?: string; measureWrite?: MeasureSaveWrite };
type TaskLockOptions = { onAcquisitionError?: FileLockAcquisitionErrorHandler };

export interface LockedTaskStore {
  read(): TasksFileData;
  update(mutator: TaskMutation, options?: TaskWriteOptions): TasksFileData;
}

export class TaskStore {
  private readonly tasksFile: string;
  private readonly taktDir: string;
  private locked = false;

  constructor(private readonly projectDir: string, private readonly onAcquisitionError?: FileLockAcquisitionErrorHandler) {
    this.taktDir = path.join(projectDir, '.takt');
    this.tasksFile = path.join(this.taktDir, TASKS_FILE_NAME);
  }

  getTasksFilePath(): string {
    return this.tasksFile;
  }

  ensureDirs(): void {
    this.ensureTaskDirectory();
  }

  read(): TasksFileData {
    return this.withLock((tasksFile) => this.readUnsafe(tasksFile));
  }

  update(mutator: TaskMutation, options?: TaskWriteOptions & TaskLockOptions): TasksFileData {
    return this.withLock((tasksFile) => this.updateLocked(tasksFile, mutator, options), options?.onAcquisitionError);
  }

  saveLockPath(): string {
    return `${path.join(this.ensureTaskDirectory(), TASKS_FILE_NAME)}.lock`;
  }

  save<T>(signal: AbortSignal | undefined, action: (tasks: LockedTaskStore) => T,
    withOuterLock?: (attempt: DaemonSaveAttempt, apply: () => T) => Promise<T>): Promise<T> {
    const lockPath = this.saveLockPath();
    return withDaemonStorageDiagnostics(getGlobalConfigDir, (diagnosticWriter) => new FileAsyncLock().save([], {
      signal: signal ?? new AbortController().signal, operation: 'task-store', diagnosticWriter,
      queueOnlyPaths: [lockPath],
    }, (attempt) => this.withSaveAttempt(attempt, action,
      withOuterLock === undefined ? undefined : (apply) => withOuterLock(attempt, apply), lockPath)));
  }

  async withSaveAttempt<T>(attempt: DaemonSaveAttempt, action: (tasks: LockedTaskStore) => T,
    withOuterLock?: (apply: () => T) => Promise<T>, lockPath = this.saveLockPath()): Promise<T> {
    const tasksFile = lockPath.slice(0, -'.lock'.length);
    const started = performance.now();
    let acquired = false;
    const apply = () => withFileLock(lockPath, () => {
      acquired = true;
      attempt.recordLockWait(performance.now() - started);
      attempt.throwIfExpired();
      return action({
        read: () => {
          const state = this.readUnsafe(tasksFile);
          attempt.throwIfExpired();
          return state;
        },
        update: (mutator, options) => this.updateLocked(tasksFile, mutator, options, attempt),
      });
    }, {
      failIfLocked: true,
      onAcquisitionError: (error) => { throw error instanceof FileLockContentionError ? taskLockBusy : error; },
      reportReleaseFailure: reportDaemonError,
    });
    try {
      for (;;) {
        attempt.throwIfExpired();
        try { return withOuterLock === undefined ? apply() : await withOuterLock(apply); }
        catch (error) { if (error !== taskLockBusy) throw error; }
        // A synchronous user of the outer lock cannot wait for this process to release it.
        try { await delay(TASK_LOCK_RETRY_MS, undefined, { signal: attempt.signal }); }
        catch (error) { attempt.signal.throwIfAborted(); throw error; }
      }
    } finally {
      if (!acquired) attempt.recordLockWait(performance.now() - started);
    }
  }

  private updateLocked(tasksFile: string, mutator: TaskMutation, options?: TaskWriteOptions, attempt?: DaemonSaveAttempt): TasksFileData {
    const current = this.clearStaleDeletions(this.readUnsafe(tasksFile));
    const mutation = mutator(current);
    if (mutation === undefined) return current;
    const updated = TasksFileSchema.parse(mutation);
    this.assertDeletionsUnchanged(current, updated, options?.deletionId);
    this.writeUnsafe(tasksFile, updated, options?.measureWrite, attempt);
    return updated;
  }

  private clearStaleDeletions(state: TasksFileData): TasksFileData {
    let changed = false;
    const tasks = state.tasks.map((task) => {
      const deletion = task.deletion;
      if (!deletion || isRecordedProcessAlive(
        deletion.owner_pid,
        deletion.owner_start_time === undefined ? undefined : { startTime: deletion.owner_start_time },
      )) {
        return task;
      }

      changed = true;
      const restored = { ...task };
      delete restored.deletion;
      return restored;
    });
    return changed ? { tasks } : state;
  }

  private assertDeletionsUnchanged(
    current: TasksFileData,
    updated: TasksFileData,
    deletionId: string | undefined,
  ): void {
    const deletionIds = new Set(current.tasks
      .map((task) => task.deletion?.id)
      .filter((id): id is string => id !== undefined && id !== deletionId));

    for (const id of deletionIds) {
      const currentTasks = current.tasks.filter((task) => task.deletion?.id === id);
      const updatedTasks = updated.tasks.filter((task) => task.deletion?.id === id);
      if (!isDeepStrictEqual(currentTasks, updatedTasks)) {
        throw new Error('Cannot update a task while its deletion is in progress.');
      }
    }
  }

  private ensureTaskDirectory(): string {
    const directory = lstatIfExists(this.taktDir)?.isSymbolicLink()
      ? realpathSync(this.taktDir)
      : this.taktDir;
    ensurePrivateDirectory(directory);
    return directory;
  }

  private readUnsafe(tasksFile: string): TasksFileData {
    const snapshot = readPrivateFileState(tasksFile);
    if (!snapshot.state.exists || !('content' in snapshot)) {
      return { tasks: [] };
    }

    const raw = snapshot.content.toString('utf-8');

    try {
      const parsed = parseYaml(raw) as unknown;
      return TasksFileSchema.parse(normalizePersistedTasksFile(parsed));
    } catch (err) {
      log.error('tasks.yaml is broken. Keeping file untouched.', { file: this.tasksFile, error: String(err) });
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Invalid tasks.yaml: ${this.tasksFile}. Please fix the file and retry. Cause: ${reason}`,
      );
    }
  }

  private writeUnsafe(tasksFile: string, state: TasksFileData, measureWrite: MeasureSaveWrite = (write) => write(),
    attempt?: DaemonSaveAttempt): void {
    const yaml = stringifyYaml(serializeTasksFileData(state));
    let published = false;
    const publication = attempt === undefined ? undefined : {
      beforePublish: () => attempt.throwIfExpired(),
      afterPublish: () => { published = true; attempt.markCommitted(); },
    };
    const publicationArgs: [] | [NonNullable<typeof publication>] = publication === undefined ? [] : [publication];
    const write = () => measureWrite(() => writePrivateFileWithMode(tasksFile, yaml, 0o600, ...publicationArgs));
    attempt?.throwIfExpired();
    try {
      if (attempt === undefined) write();
      else attempt.measureWrite(write);
    } catch (error) {
      if (!published) throw error;
      reportDaemonError(error);
    }
  }

  private withLock<T>(fn: (tasksFile: string) => T, onAcquisitionError?: FileLockAcquisitionErrorHandler): T {
    if (this.locked) {
      throw new Error('TaskStore: reentrant lock detected');
    }
    this.locked = true;
    try {
      const tasksFile = path.join(this.ensureTaskDirectory(), TASKS_FILE_NAME);
      return withFileLock(`${tasksFile}.lock`, () => fn(tasksFile), {
        onAcquisitionError: onAcquisitionError ?? this.onAcquisitionError,
      });
    } finally {
      this.locked = false;
    }
  }
}
