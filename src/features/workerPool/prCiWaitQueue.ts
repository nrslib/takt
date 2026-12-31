import type { PrCiSlot } from '../../core/workflow/system/pr-execution-context.js';
import type { TaskRecord } from '../../infra/task/schema.js';
import { TaskExecutionSupersededError } from '../../infra/task/taskExecutionOwnership.js';
import { assertTaskStopHandled } from '../../infra/task/taskStop.js';

interface WaitingExecution {
  executionId: string;
  controller: AbortController;
  complete?: (error?: unknown) => void;
}

export class PrCiWaitQueue {
  private readonly waiting = new Map<string, WaitingExecution>();

  isWaiting = (task: TaskRecord): boolean => task.status === 'running' && task.execution_id !== undefined
    && this.waiting.get(task.name)?.executionId === task.execution_id;

  has(name: string): boolean {
    return this.waiting.has(name);
  }

  reconcile(tasks: readonly TaskRecord[]): void {
    for (const [name, entry] of this.waiting) {
      if (tasks.some(task => task.name === name && this.isWaiting(task))) continue;
      this.waiting.delete(name);
      const error = new TaskExecutionSupersededError(entry.executionId);
      entry.complete?.(error);
      entry.controller.abort(error);
    }
  }

  snapshot() {
    const ciWaiting = [...this.waiting.keys()];
    return {
      ciWaiting,
      ready: ciWaiting.filter(name => this.waiting.get(name)?.complete !== undefined),
    };
  }

  slot(name: string, executionId: string): PrCiSlot & { signal: AbortSignal } {
    const controller = new AbortController();
    return {
      signal: controller.signal,
      release: () => {
        controller.signal.throwIfAborted();
        if (this.waiting.has(name)) throw new Error('PR task already released its slot');
        this.waiting.set(name, { executionId, controller });
      },
      acquire: async signal => {
        controller.signal.throwIfAborted();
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
    this.reconcile(tasks);
    const entry = this.waiting.get(name);
    if (!entry?.complete) return false;
    const task = tasks.find(record => record.name === name);
    try {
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

  finish(name: string, executionId: string): void {
    if (this.waiting.get(name)?.executionId === executionId) this.waiting.delete(name);
  }
}
