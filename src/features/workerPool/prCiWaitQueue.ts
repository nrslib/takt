import type { PrCiSlot } from '../../core/workflow/system/pr-execution-context.js';
import type { TaskRecord } from '../../infra/task/schema.js';
import { assertTaskExecutionCurrent } from '../../infra/task/taskExecutionOwnership.js';
import { assertTaskStopHandled } from '../../infra/task/taskStop.js';

interface WaitingExecution {
  executionId: string;
  complete?: (error?: unknown) => void;
}

export class PrCiWaitQueue {
  private readonly waiting = new Map<string, WaitingExecution>();

  isWaiting = (task: TaskRecord): boolean => task.execution_id !== undefined
    && this.waiting.get(task.name)?.executionId === task.execution_id;

  snapshot() {
    const ciWaiting = [...this.waiting.keys()];
    return {
      ciWaiting,
      ready: ciWaiting.filter(name => this.waiting.get(name)?.complete !== undefined),
    };
  }

  slot(name: string, executionId: string): PrCiSlot {
    return {
      release: () => {
        if (this.waiting.has(name)) throw new Error('PR task already released its slot');
        this.waiting.set(name, { executionId });
      },
      acquire: async signal => {
        const entry = this.waiting.get(name);
        if (!entry || entry.executionId !== executionId || entry.complete) throw new Error('Invalid PR slot request');
        if (signal.aborted) return;
        await new Promise<void>((resolve, reject) => {
          const abort = () => entry.complete?.();
          entry.complete = error => {
            signal.removeEventListener('abort', abort);
            delete entry.complete;
            if (error === undefined) resolve();
            else reject(error);
          };
          signal.addEventListener('abort', abort, { once: true });
        });
      },
    };
  }

  resume(name: string, tasks: readonly TaskRecord[], concurrency: number): boolean {
    const entry = this.waiting.get(name);
    if (!entry?.complete) return false;
    const task = tasks.find(record => record.name === name);
    try {
      assertTaskExecutionCurrent(task, entry.executionId);
      assertTaskStopHandled(task!);
    } catch (error) {
      entry.complete(error);
      return false;
    }
    const occupied = tasks.filter(record => record.status === 'running' && record.goal_id !== undefined && !this.isWaiting(record));
    if (occupied.length >= concurrency) return false;
    this.waiting.delete(name);
    entry.complete();
    return true;
  }

  finish(name: string): void {
    this.waiting.delete(name);
  }
}
