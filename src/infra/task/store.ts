import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { isRecordedProcessAlive, withFileLock, type FileLockAcquisitionErrorHandler } from '../fs/file-lock.js';
import { TasksFileSchema, serializeTasksFileData, type TasksFileData } from './schema.js';
import { normalizePersistedTasksFile } from './taskConfigSerialization.js';
import { createLogger } from '../../shared/utils/index.js';
import { lstatIfExists } from '../../shared/utils/pathBoundary.js';
import {
  ensurePrivateDirectory,
  readPrivateFileState,
  writePrivateFileWithMode,
} from '../../shared/utils/private-file.js';
import type { MeasureSaveWrite } from '../daemon/lock.js';

const log = createLogger('task-store');
const TASKS_FILE_NAME = 'tasks.yaml';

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

  update(
    mutator: (current: TasksFileData) => TasksFileData | undefined,
    options?: { deletionId?: string; onAcquisitionError?: FileLockAcquisitionErrorHandler; measureWrite?: MeasureSaveWrite },
  ): TasksFileData {
    return this.withLock((tasksFile) => {
      const current = this.clearStaleDeletions(this.readUnsafe(tasksFile));
      const mutation = mutator(current);
      if (mutation === undefined) return current;
      const updated = TasksFileSchema.parse(mutation);
      this.assertDeletionsUnchanged(current, updated, options?.deletionId);
      this.writeUnsafe(tasksFile, updated, options?.measureWrite);
      return updated;
    }, options?.onAcquisitionError);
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

  private writeUnsafe(tasksFile: string, state: TasksFileData, measureWrite: MeasureSaveWrite = (write) => write()): void {
    const yaml = stringifyYaml(serializeTasksFileData(state));
    measureWrite(() => writePrivateFileWithMode(tasksFile, yaml, 0o600));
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
