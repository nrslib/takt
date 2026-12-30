import { describe, expect, it } from 'vitest';
import { PrCiWaitQueue } from '../features/workerPool/prCiWaitQueue.js';
import type { TaskRecord } from '../infra/task/schema.js';
import { TaskExecutionSupersededError } from '../infra/task/taskExecutionOwnership.js';
import { TaskStoppedError } from '../infra/task/taskStop.js';

function running(name: string): TaskRecord {
  return { name, status: 'running', execution_id: name + '-run', goal_id: 'e952dd56-4013-4002-96c4-c407155d4c85',
    created_at: '2026-12-30T00:00:00Z', started_at: '2026-12-30T00:00:00Z', completed_at: null, content: name };
}

function waiting() {
  const queue = new PrCiWaitQueue();
  const task = running('merge');
  const slot = queue.slot(task.name, task.execution_id!);
  slot.release();
  const controller = new AbortController();
  return { queue, task, slot, controller };
}

describe('PRのCI待ちからの再開', () => {
  it('ポーリング中は再開せず、空きができた場合だけ同じ実行を一度再開する', async () => {
    const { queue, task, slot, controller } = waiting();
    expect(queue.snapshot()).toEqual({ ciWaiting: ['merge'], ready: [] });
    expect(queue.isWaiting(task)).toBe(true);
    expect(queue.isWaiting({ ...task, execution_id: 'new' })).toBe(false);
    expect(queue.resume(task.name, [task], 1)).toBe(false);
    const resumed = slot.acquire(controller.signal);
    queue.finish(task.name, 'superseded-run');
    expect(queue.snapshot().ready).toEqual(['merge']);
    expect(queue.resume(task.name, [task, running('other')], 1)).toBe(false);
    expect(queue.resume(task.name, [task], 1)).toBe(true);
    await resumed;
    expect(queue.resume(task.name, [task], 1)).toBe(false);
    expect(queue.isWaiting(task)).toBe(false);
  });

  it('再開待ちを中断したら枠が空かなくても終了できる', async () => {
    const { queue, task, slot, controller } = waiting();
    const resumed = slot.acquire(controller.signal);
    controller.abort();
    await resumed;
    expect(queue.resume(task.name, [task], 1)).toBe(false);
    queue.finish(task.name, task.execution_id!);
    expect(queue.snapshot()).toEqual({ ciWaiting: [], ready: [] });
  });

  it.each([
    { record: { execution_id: 'another' }, error: TaskExecutionSupersededError },
    { record: { stop_request: { execution_id: 'merge-run', requested_at: '2026-12-30T00:00:01Z' } }, error: TaskStoppedError },
  ])('再開時にタスクの実行権と停止要求を確認する $record', async ({ record, error }) => {
    const { queue, task, slot, controller } = waiting();
    const resumed = slot.acquire(controller.signal);
    expect(queue.resume(task.name, [{ ...task, ...record }], 1)).toBe(false);
    await expect(resumed).rejects.toBeInstanceOf(error);
    expect(queue.snapshot().ready).toEqual([]);
  });
});
