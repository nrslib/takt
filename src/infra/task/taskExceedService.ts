import type { WorkflowResumePoint } from '../../core/models/index.js';
import type { TaskRecord } from './schema.js';
import { buildExceededTaskRecord } from './taskRecordMutations.js';
import { TaskStore } from './store.js';
import { assertTaskStopHandled } from './taskStop.js';
import { assertTaskExecutionCurrent } from './taskExecutionOwnership.js';

export interface ExceedTaskOptions {
  executionId?: string;
  completion?: import('../goals/schema.js').GoalTaskResult;
  currentStep: string;
  newMaxSteps: number;
  currentIteration: number;
  resumePoint?: WorkflowResumePoint;
  worktreePath?: string;
  branch?: string;
}

export interface RequeueExceededTaskOptions {
  retryNote?: string;
  runtimeAssignment?: string;
}

export class TaskExceedService {
  constructor(private readonly store: TaskStore) {}

  exceedTask(taskName: string, options: ExceedTaskOptions): void {
    this.store.update((current) => {
      const index = current.tasks.findIndex(
        (task) => task.name === taskName && task.status === 'running',
      );
      assertTaskExecutionCurrent(current.tasks[index], options.executionId);
      if (index === -1) {
        throw new Error(`Task not found: ${taskName} (running)`);
      }

      assertTaskStopHandled(current.tasks[index]!, options.completion);
      const updated = buildExceededTaskRecord(current.tasks[index]!, options);

      const tasks = [...current.tasks];
      tasks[index] = updated;
      return { tasks };
    });
  }

  requeueExceededTask(taskName: string, options?: RequeueExceededTaskOptions): void {
    this.store.update((current) => {
      const index = current.tasks.findIndex(
        (task) => task.name === taskName && task.status === 'exceeded',
      );
      if (index === -1) {
        throw new Error(`Task not found: ${taskName} (exceeded)`);
      }

      const target = current.tasks[index]!;
      const updated: TaskRecord = {
        ...target,
        status: 'pending',
        execution_id: undefined,
        stop_request: undefined,
        started_at: null,
        completed_at: null,
        owner_pid: null,
        owner_start_time: null,
        failure: undefined,
        ...(target.run_slug ? { source_run_slug: target.run_slug } : {}),
        resume_mode: 'requeue',
        ...(options?.retryNote === undefined ? {} : { retry_note: options.retryNote }),
        ...(options?.runtimeAssignment === undefined ? {} : { runtime_assignment: options.runtimeAssignment }),
      };

      const tasks = [...current.tasks];
      tasks[index] = updated;
      return { tasks };
    });
  }
}
