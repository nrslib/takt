import type { TaskRecord } from './schema.js';

/** Rechecks task ownership and throws TaskExecutionSupersededError when ownership has changed. */
export type TaskExecutionOwnershipAssertion = () => void;

export class TaskExecutionSupersededError extends Error {
  constructor(executionId: string) {
    super(`Task execution ${executionId} no longer owns the running task`);
    this.name = 'TaskExecutionSupersededError';
  }
}

export function assertTaskExecutionCurrent(task: TaskRecord | undefined, executionId: string | undefined): void {
  if (executionId !== undefined && (task?.status !== 'running' || task.execution_id !== executionId)) {
    throw new TaskExecutionSupersededError(executionId);
  }
}
