import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskRecordSchema, serializeTaskRecord, type TaskRecord, type TasksFileData } from '../infra/task/schema.js';
import { randomUUID } from 'node:crypto';
import { RemoteAssignmentSchema } from '../core/worker-pool/remoteProtocol.js';
import { toTaskInfo } from '../infra/task/mapper.js';
import { TaskLifecycleService } from '../infra/task/taskLifecycleService.js';
import { TaskExecutionSupersededError } from '../infra/task/taskExecutionOwnership.js';
import type { TaskStore } from '../infra/task/store.js';
import type { TaskResult } from '../infra/task/types.js';
import { TaskExceedService } from '../infra/task/taskExceedService.js';
import {
  buildClaimedTaskRecord, buildExceededTaskRecord, buildRetryTaskRecord, buildTerminalTaskRecord,
} from '../infra/task/taskRecordMutations.js';

const { identity } = vi.hoisted(() => ({ identity: vi.fn<() => { startTime: string } | undefined>(() => ({ startTime: 'new birth' })) }));
vi.mock('../infra/task/taskProcessIdentity.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/task/taskProcessIdentity.js')>(),
  getSelfTaskProcessIdentity: identity,
}));
afterEach(() => { identity.mockReset().mockReturnValue({ startTime: 'new birth' }); });

function pending(): TaskRecord {
  return TaskRecordSchema.parse({
    name: 'owner-test', status: 'pending', content: 'run work',
    created_at: '2026-10-05T00:00:00.000Z', started_at: null, completed_at: null,
  });
}
function running(): TaskRecord {
  return { ...pending(), status: 'running', started_at: '2026-10-05T00:00:00.000Z',
    owner_pid: 12345, owner_start_time: 'old birth' };
}

describe('persisted ordinary task owner metadata', () => {
  it.each(['complete', 'fail', 'pr fail', 'exceed'] as const)('rejects an old execution at %s without changing the retried task', (operation) => {
    const current = { ...running(), execution_id: 'new-execution', report_cleanup_run_slugs: ['old-run'] };
    let saved: TasksFileData = { tasks: [current] };
    const store = { update(mutator: Parameters<TaskStore['update']>[0]) {
      const changed = mutator(saved);
      if (changed !== undefined) saved = { tasks: changed.tasks.map((task) => TaskRecordSchema.parse(task)) };
      return saved;
    } } as unknown as TaskStore;
    const lifecycle = new TaskLifecycleService('/project', '/project/.takt/tasks.yaml', store);
    const result: TaskResult = {
      task: toTaskInfo('/project', '/project/.takt/tasks.yaml', { ...current, execution_id: 'old-execution' }),
      success: operation === 'complete', response: 'old result', executionLog: [],
      startedAt: '2026-10-05T00:00:00.000Z', completedAt: '2026-10-05T01:00:00.000Z',
    };
    const finish = () => {
      if (operation === 'exceed') return new TaskExceedService(store).exceedTask(current.name, {
        executionId: 'old-execution', currentStep: 'work', newMaxSteps: 4, currentIteration: 4,
      });
      if (operation === 'complete') return lifecycle.completeTask(result);
      if (operation === 'fail') return lifecycle.failTask(result);
      return lifecycle.prFailTask(result, 'old PR failure');
    };
    expect(finish).toThrow();
    expect(saved.tasks).toEqual([current]);
  });

  it.each(['pending', 'running'] as const)('retains cleanup ownership across a %s retry, reload and another claim', (status) => {
    const first = buildRetryTaskRecord({ ...running(), run_slug: 'target-b', report_cleanup_run_slugs: ['older-run', 'target-b'] }, status, {});
    const saved = TaskRecordSchema.parse(serializeTaskRecord(first));
    expect(saved.run_slug).toBeUndefined();
    expect(saved.report_cleanup_run_slugs).toEqual(['older-run', 'target-b']);
    const next = buildClaimedTaskRecord({ ...saved, status: 'pending', started_at: null, owner_pid: null, owner_start_time: null });
    expect(toTaskInfo('/project', '/project/.takt/tasks.yaml', next).reportCleanupRunSlugs).toEqual(['older-run', 'target-b']);
    const interrupted = buildTerminalTaskRecord({ ...next, run_slug: 'target-c' }, {
      status: 'failed', completed_at: '2026-10-05T01:00:00.000Z', owner_pid: null, failure: { error: 'interrupted' },
    });
    const retry = TaskRecordSchema.parse(serializeTaskRecord(buildRetryTaskRecord(interrupted, 'pending', {})));
    expect(retry.report_cleanup_run_slugs).toEqual(['older-run', 'target-b', 'target-c']);
  });

  it('captures an exceeded run when it is claimed without going through retry', () => {
    const claimed = buildClaimedTaskRecord({ ...pending(), run_slug: 'exceeded-run' });
    expect(claimed.run_slug).toBeUndefined();
    expect(TaskRecordSchema.parse(serializeTaskRecord(claimed)).report_cleanup_run_slugs).toEqual(['exceeded-run']);
  });

  it('applies cleanup completion only to the matching execution and preserves other pending runs', () => {
    let saved: TasksFileData = { tasks: [{ ...running(), execution_id: 'new-execution', report_cleanup_run_slugs: ['target-b', 'target-c'] }] };
    const store = { update(mutator: Parameters<TaskStore['update']>[0]) {
      const changed = mutator(saved);
      if (changed !== undefined) saved = { tasks: changed.tasks.map((task) => TaskRecordSchema.parse(task)) };
      return saved;
    } } as unknown as TaskStore;
    const lifecycle = new TaskLifecycleService('/project', '/project/.takt/tasks.yaml', store);
    expect(() => lifecycle.completeReportCleanup('owner-test', 'old-execution', ['target-b']))
      .toThrow(TaskExecutionSupersededError);
    expect(saved.tasks[0]!.report_cleanup_run_slugs).toEqual(['target-b', 'target-c']);
    lifecycle.completeReportCleanup('owner-test', 'new-execution', ['target-b']);
    expect(saved.tasks[0]!.report_cleanup_run_slugs).toEqual(['target-c']);
    lifecycle.completeReportCleanup('owner-test', 'new-execution', ['target-c']);
    expect(saved.tasks[0]!.report_cleanup_run_slugs).toBeUndefined();
  });

  it.each([{ cleaned: [] }, { cleaned: ['target-b'] }])('rejects stale cleanup without changing the task store (cleaned=$cleaned)', ({ cleaned }) => {
    const current = { ...running(), execution_id: 'new-execution', report_cleanup_run_slugs: ['target-b', 'target-c'] };
    let saved: TasksFileData = { tasks: [current] };
    const store = { update(mutator: Parameters<TaskStore['update']>[0]) {
      const changed = mutator(saved);
      if (changed !== undefined) saved = { tasks: changed.tasks.map((task) => TaskRecordSchema.parse(task)) };
      return saved;
    } } as unknown as TaskStore;
    const lifecycle = new TaskLifecycleService('/project', '/project/.takt/tasks.yaml', store);
    expect(() => lifecycle.completeReportCleanup(current.name, 'old-execution', cleaned))
      .toThrow(TaskExecutionSupersededError);
    expect(saved.tasks).toEqual([current]);
    lifecycle.completeReportCleanup(current.name, 'new-execution', []);
    expect(saved.tasks).toEqual([current]);
    lifecycle.forceFailRunningTask(current.name, { error: 'interrupted' });
    const failed = structuredClone(saved);
    expect(() => lifecycle.completeReportCleanup(current.name, 'new-execution', cleaned))
      .toThrow(TaskExecutionSupersededError);
    expect(saved).toEqual(failed);
  });

  it('round-trips the identity captured at claim through the task schema and serializer', () => {
    const claimed = buildClaimedTaskRecord(pending());
    const stored = TaskRecordSchema.parse(serializeTaskRecord(claimed));
    expect(stored).toMatchObject({ status: 'running', owner_pid: process.pid, owner_start_time: 'new birth' });
  });

  it('records an unknown birth when the owner inspector is unavailable', () => {
    identity.mockReturnValueOnce(undefined);
    expect(TaskRecordSchema.parse(buildClaimedTaskRecord(pending()))).toMatchObject({
      owner_pid: process.pid, owner_start_time: null,
    });
  });

  it('captures the new owner when retry starts running', () => {
    const retried = buildRetryTaskRecord(running(), 'running', { resumeSource: { resumeMode: 'retry' } });
    expect(retried).toMatchObject({ owner_pid: process.pid, owner_start_time: 'new birth' });
  });

  it('clears both owner fields when retry queues a task', () => {
    const retried = buildRetryTaskRecord(running(), 'pending', { resumeSource: { resumeMode: 'retry' } });
    expect(TaskRecordSchema.parse(retried)).toMatchObject({ owner_pid: null, owner_start_time: null });
  });

  it('retains the remote reservation on retry while keeping its generation and clearing attempt readiness', () => {
    const assignment = RemoteAssignmentSchema.parse({ projectId: '/project', taskName: 'owner-test', workerId: 'w1', workerName: 'w1',
      registrationGeneration: randomUUID(), executionId: randomUUID(), assignmentGeneration: 3, requestId: 'r1',
      originalSha: 'a'.repeat(40), origin: 'https://example.test/repo.git', branch: 'result', leaseExpiresAt: 60_000,
      lastAcknowledgedLogSequence: 0, controlSequence: 0, workLocation: randomUUID(), retryReservation: true,
      retryReady: true, retryWaitUntil: 60_000 });
    const retried = buildRetryTaskRecord({ ...running(), status: 'failed', completed_at: '2026-10-05T01:00:00.000Z',
      failure: { error: 'remote failure' }, owner_pid: null, owner_start_time: null,
      run_slug: 'remote-run', remote_assignment: assignment, assignment_generation: 3, worker_name: 'w1' }, 'pending', {});
    const saved = TaskRecordSchema.parse(serializeTaskRecord(retried));
    expect(saved.remote_assignment).toEqual({ ...assignment, retryReady: false, retryWaitUntil: undefined });
    expect(saved.worker_name).toBe('w1');
    expect(saved.assignment_generation).toBe(3);
    expect(saved.owner_pid).toBeNull();
    expect(saved.owner_start_time).toBeNull();
    expect(saved.report_cleanup_run_slugs).toBeUndefined();
  });

  it('keeps the saved runtime assignment on retry unless a replacement is given', () => {
    const task = { ...running(), runtime_assignment: 'local-slow' };
    expect(buildRetryTaskRecord(task, 'pending', {})).toMatchObject({ runtime_assignment: 'local-slow' });
    expect(buildRetryTaskRecord(task, 'pending', { runtimeAssignment: 'local-fast' }))
      .toMatchObject({ runtime_assignment: 'local-fast' });
  });

  it('clears the identity when a task becomes failed', () => {
    const failed = buildTerminalTaskRecord(running(), {
      status: 'failed', completed_at: '2026-10-05T01:00:00.000Z', owner_pid: null, failure: { error: 'interrupted' },
    });
    expect(TaskRecordSchema.parse(failed)).toMatchObject({ owner_pid: null, owner_start_time: null });
  });

  it('clears the identity when a task exceeds its iteration limit', () => {
    const exceeded = buildExceededTaskRecord(running(), { currentStep: 'implement', newMaxSteps: 10, currentIteration: 10 });
    expect(TaskRecordSchema.parse(exceeded)).toMatchObject({ status: 'exceeded', owner_pid: null, owner_start_time: null });
  });

  it.each([undefined, null])('accepts a live legacy or unknown owner identity %s', (owner_start_time) => {
    expect(TaskRecordSchema.parse({ ...running(), owner_start_time }).owner_start_time).toBe(owner_start_time);
  });

  it('rejects an identity without an owner PID', () => {
    expect(() => TaskRecordSchema.parse({ ...running(), owner_pid: null })).toThrow(/owner_start_time/);
  });

  it.each(['pending', 'completed', 'failed', 'exceeded', 'pr_failed'] as const)('rejects a birth identity on a %s task', (status) => {
    expect(() => TaskRecordSchema.parse({
      ...running(), status, owner_pid: null,
      started_at: status === 'pending' ? null : '2026-10-05T00:00:00.000Z',
      completed_at: status === 'pending' ? null : '2026-10-05T01:00:00.000Z',
      ...(status === 'failed' ? { failure: { error: 'failed' } } : {}),
    })).toThrow(/owner_start_time/);
  });
});
