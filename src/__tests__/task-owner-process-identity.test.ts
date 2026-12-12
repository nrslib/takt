import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord, TasksFileData } from '../infra/task/schema.js';
import { randomUUID } from 'node:crypto';
import { RemoteAssignmentSchema } from '../core/worker-pool/remoteProtocol.js';

const { inspect, readStat } = vi.hoisted(() => ({ inspect: vi.fn(), readStat: vi.fn() }));
const bootId = '01234567-1234-1234-1234-0123456789ab';
const linuxBirth = `linux-start-v3:${bootId}:456`;
function linuxStat(pid: number, ticks: string): string {
  return `${pid} (worker ) name) S ${Array<string>(18).fill('0').join(' ')} ${ticks}`;
}
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFileSync: inspect,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
    const path = String(args[0]);
    if (path === '/proc/sys/kernel/random/boot_id') return '01234567-1234-1234-1234-0123456789ab';
    if (path.startsWith('/proc/')) return readStat(path);
    return Reflect.apply(actual.readFileSync, undefined, args);
  } };
});

beforeEach(() => {
  vi.resetModules();
  inspect.mockReset().mockReturnValue('Mon Oct  5 12:00:00 2026\n');
  readStat.mockReset().mockImplementation((path: string) => linuxStat(Number(path.split('/')[2]), '456'));
  vi.stubGlobal('process', { ...process, platform: 'linux' });
  vi.spyOn(process, 'kill').mockReturnValue(true);
});

describe('interrupted task recovery outside the update lock', () => {
  const birthTime = linuxBirth;
  let state: TasksFileData;
  let store: import('../infra/task/store.js').TaskStore;
  let lifecycle: import('../infra/task/taskLifecycleService.js').TaskLifecycleService;

  beforeEach(async () => {
    const { TaskStore } = await import('../infra/task/store.js');
    const { TaskLifecycleService } = await import('../infra/task/taskLifecycleService.js');
    const { TaskRecordSchema, TasksFileSchema } = await import('../infra/task/schema.js');
    state = { tasks: [TaskRecordSchema.parse({
      name: 'task-a', content: 'Task', status: 'running', owner_pid: 12345,
      owner_start_time: birthTime, created_at: '2026-10-06T00:00:00Z',
      started_at: '2026-10-06T00:00:00Z', completed_at: null,
    })] };
    store = new TaskStore('/project');
    vi.spyOn(store, 'read').mockImplementation(() => structuredClone(state));
    vi.spyOn(store, 'update').mockImplementation((mutator) => {
      const next = mutator(state);
      if (next !== undefined) state = TasksFileSchema.parse(next);
      return state;
    });
    lifecycle = new TaskLifecycleService('/project', store.getTasksFilePath(), store);
  });

  it('does not update when every owner is alive with the recorded birth time', () => {
    const before = structuredClone(state);
    const onRecovered = vi.fn();

    expect(lifecycle.failInterruptedRunningTasks(undefined, onRecovered)).toBe(0);

    expect(store.read).toHaveBeenCalledOnce();
    expect(readStat).toHaveBeenCalledTimes(1);
    expect(store.update).not.toHaveBeenCalled();
    expect(state).toEqual(before);
    expect(onRecovered).not.toHaveBeenCalled();
  });

  it('leaves remote ownership and lease expiry to the remote assignment owner without inspecting a PID', () => {
    const assignment = RemoteAssignmentSchema.parse({ projectId: '/project', taskName: 'task-a', workerId: 'w1', workerName: 'w1',
      registrationGeneration: randomUUID(), executionId: randomUUID(), assignmentGeneration: 1, requestId: 'r1',
      originalSha: 'a'.repeat(40), origin: 'https://example.test/repo.git', branch: 'result', leaseExpiresAt: 0,
      lastAcknowledgedLogSequence: 0, controlSequence: 0, workLocation: null, retryReservation: false });
    state.tasks[0] = { ...state.tasks[0]!, owner_pid: null, owner_start_time: null, worker_name: 'w1',
      execution_id: assignment.executionId, remote_assignment: assignment, assignment_generation: 1 };
    const original = structuredClone(state);
    expect(lifecycle.failInterruptedRunningTasks()).toBe(0);
    expect(state).toEqual(original);
    expect(store.update).not.toHaveBeenCalled();
    expect(readStat).not.toHaveBeenCalled();
  });

  it('checks owners before updating and notifies only after saving the recovered task', () => {
    readStat.mockImplementation((path: string) => linuxStat(Number(path.split('/')[2]), '457'));
    const update = vi.mocked(store.update).getMockImplementation()!;
    let inUpdate = false;
    vi.mocked(store.update).mockImplementationOnce((mutator) => {
      expect(readStat).toHaveBeenCalledTimes(1);
      inUpdate = true;
      try { return update(mutator); }
      finally { inUpdate = false; }
    });
    readStat.mockImplementation((path: string) => {
      expect(inUpdate).toBe(false);
      return linuxStat(Number(path.split('/')[2]), '457');
    });
    vi.mocked(process.kill).mockImplementation(() => {
      expect(inUpdate).toBe(false);
      return true;
    });
    const onRecovered = vi.fn(() => {
      expect(inUpdate).toBe(false);
      expect(state.tasks[0]?.status).toBe('failed');
    });

    expect(lifecycle.failInterruptedRunningTasks(undefined, onRecovered)).toBe(1);

    expect(store.update).toHaveBeenCalledOnce();
    expect(readStat).toHaveBeenCalledTimes(1);
    expect(process.kill).toHaveBeenCalledTimes(1);
    expect(state.tasks[0]).toMatchObject({ status: 'failed', owner_pid: null, owner_start_time: null,
      failure: { error: expect.stringContaining('interrupted') }, completed_at: expect.any(String) });
    expect(onRecovered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'task-a', status: 'failed' }));
  });

  it.each(['status', 'owner_pid', 'owner_start_time'] as const)('preserves a concurrent change to %s', (field) => {
    const original = state.tasks[0]!;
    if (field === 'status') {
      state = { tasks: [{ ...original, owner_pid: null, owner_start_time: null }] };
    }
    readStat.mockImplementation((path: string) => linuxStat(Number(path.split('/')[2]), '457'));
    const onRecovered = vi.fn();
    let changed: TaskRecord;
    vi.mocked(store.update).mockImplementationOnce((mutator) => {
      const task = state.tasks[0]!;
      changed = field === 'status'
        ? { ...task, status: 'completed', completed_at: '2026-10-06T00:01:00Z' }
        : { ...task, [field]: field === 'owner_pid' ? 23456 : 'new owner birth time' };
      state = { tasks: [changed] };
      expect(mutator(state)).toBeUndefined();
      return state;
    });

    expect(lifecycle.failInterruptedRunningTasks(undefined, onRecovered)).toBe(0);

    expect(store.update).toHaveBeenCalledOnce();
    expect(state.tasks).toEqual([changed!]);
    expect(state.tasks[0]?.status).toBe(field === 'status' ? 'completed' : 'running');
    expect(onRecovered).not.toHaveBeenCalled();
  });

  it.each(['goalTasksOnly', 'goalId'] as const)('inspects and recovers only the scope selected by %s', async (scope) => {
    const { TaskLifecycleService } = await import('../infra/task/taskLifecycleService.js');
    const goalId = '650e8400-e29b-41d4-a716-446655440000';
    const original = state.tasks[0]!;
    state = { tasks: [
      { ...original, goal_id: goalId },
      { ...original, name: 'ordinary', owner_pid: 23456 },
      { ...original, name: 'other-goal', owner_pid: 34567, goal_id: '650e8400-e29b-41d4-a716-446655440001' },
      { ...original, name: 'pending', status: 'pending', started_at: null, owner_pid: null, owner_start_time: null },
    ] };
    readStat.mockImplementation((path: string) => linuxStat(Number(path.split('/')[2]), '457'));
    lifecycle = new TaskLifecycleService('/project', store.getTasksFilePath(), store, undefined, scope === 'goalTasksOnly');

    expect(lifecycle.failInterruptedRunningTasks(scope === 'goalId' ? goalId : undefined)).toBe(scope === 'goalId' ? 1 : 2);

    expect(readStat.mock.calls.map(([path]) => path)).toEqual(scope === 'goalId'
      ? ['/proc/12345/stat'] : ['/proc/12345/stat', '/proc/34567/stat']);
    expect(state.tasks.map(({ status }) => status)).toEqual(scope === 'goalId'
      ? ['failed', 'running', 'running', 'pending'] : ['failed', 'running', 'failed', 'pending']);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ordinary task owner process identity', () => {
  it.each([
    ['linux', linuxBirth, linuxBirth, false],
    ['linux', linuxBirth, `linux-start-v3:${bootId}:457`, true],
    ['linux', 'Mon Oct  5 12:00:00 2026', linuxBirth, false],
    ['linux', linuxBirth, undefined, false],
    ['linux', undefined, linuxBirth, false],
    ['darwin', 'Mon Oct  5 12:00:00 2026', 'Mon Oct  5 12:00:01 2026', true],
    ['darwin', 'Mon Oct  5 12:00:00 2026', 'Mon Oct  5 12:00:00 2026', false],
    ['darwin', 'unknown', 'Mon Oct  5 12:00:00 2026', false],
    ['darwin', 'Mon Oct  5 12:00:00 2026\n', 'Mon Oct  5 12:00:01 2026', false],
    ['win32', 'stored', 'different', false],
  ] as const)('proves a task identity mismatch on %s only for comparable values (%s, %s)', async (platform, recorded, current, expected) => {
    vi.stubGlobal('process', { ...process, platform });
    const { hasTaskProcessIdentityMismatch } = await import('../infra/task/taskProcessIdentity.js');
    expect(hasTaskProcessIdentityMismatch(recorded === undefined ? undefined : { startTime: recorded },
      current === undefined ? undefined : { startTime: current })).toBe(expected);
  });

  it('uses boot ID and start ticks for Linux task identities across a clock correction', async () => {
    const { getTaskProcessIdentity, getSelfTaskProcessIdentity } = await import('../infra/task/taskProcessIdentity.js');
    expect(getSelfTaskProcessIdentity()).toEqual({ startTime: linuxBirth });
    expect(getTaskProcessIdentity(12345)).toEqual({ startTime: linuxBirth });
    inspect.mockReturnValue('Mon Oct  5 11:00:00 2026');
    expect(getTaskProcessIdentity(12345)).toEqual({ startTime: linuxBirth });
    expect(getSelfTaskProcessIdentity()).toEqual({ startTime: linuxBirth });
  });

  it.each(['Mon Oct  5 11:00:00 2026', 'unknown', `linux-start-v3:${bootId}:18446744073709551616`])(
    'does not recover a live Linux owner from an incomparable recorded identity %s', async (recorded) => {
      const { isStaleRunningTask } = await import('../infra/task/process.js');
      expect(isStaleRunningTask(12345, recorded)).toBe(false);
    });

  it.each(['12345 (worker S 0', linuxStat(12346, '456'), linuxStat(12345, '-1'), linuxStat(12345, '18446744073709551616')])(
    'does not recover a live owner from malformed proc stat %s', async (stat) => {
      readStat.mockReturnValue(stat);
      const { getTaskProcessIdentity } = await import('../infra/task/taskProcessIdentity.js');
      const { isStaleRunningTask } = await import('../infra/task/process.js');
      expect(getTaskProcessIdentity(12345)).toBeUndefined();
      expect(isStaleRunningTask(12345, linuxBirth)).toBe(false);
    });

  it('normalizes the inspector locale and timezone', async () => {
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
    const { getTaskProcessIdentity } = await import('../infra/task/taskProcessIdentity.js');
    expect(getTaskProcessIdentity(12345)).toEqual({ startTime: 'Mon Oct  5 12:00:00 2026' });
    expect(inspect).toHaveBeenCalledWith('ps', ['-o', 'lstart=', '-p', '12345'],
      expect.objectContaining({
        shell: false, timeout: 1_000,
        env: expect.objectContaining({ LC_ALL: 'C', LANG: 'C', TZ: 'UTC' }),
      }));
  });

  it('keeps the existing central lock inspector and its cache separate', async () => {
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
    inspect.mockReturnValueOnce('Mon Oct  5 12:00:00 2026\n').mockReturnValueOnce('Mon Oct  5 12:00:01 2026');
    const { getSelfProcessIdentity } = await import('../infra/task/process.js');
    const { getSelfTaskProcessIdentity } = await import('../infra/task/taskProcessIdentity.js');
    const lockIdentity = { startTime: 'darwin-start-v2:1791201600' };
    expect(getSelfProcessIdentity()).toEqual(lockIdentity);
    expect(getSelfTaskProcessIdentity()).toEqual({ startTime: 'Mon Oct  5 12:00:01 2026' });
    expect(getSelfProcessIdentity()).toEqual(lockIdentity);
    expect(getSelfTaskProcessIdentity()).toEqual({ startTime: 'Mon Oct  5 12:00:01 2026' });
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(inspect.mock.calls[0]?.[0]).toBe('/bin/ps');
    expect(inspect.mock.calls[1]?.[0]).toBe('ps');
  });

  it('preserves a live owner with the same recorded birth time', async () => {
    const { isStaleRunningTask } = await import('../infra/task/process.js');
    expect(isStaleRunningTask(12345, linuxBirth)).toBe(false);
  });

  it('recovers an interrupted task when the live PID has a different birth time', async () => {
    const { isStaleRunningTask } = await import('../infra/task/process.js');
    expect(isStaleRunningTask(12345, `linux-start-v3:${bootId}:455`)).toBe(true);
  });

  it('preserves a live legacy owner without a recorded identity', async () => {
    const { isStaleRunningTask } = await import('../infra/task/process.js');
    expect(isStaleRunningTask(12345)).toBe(false);
    expect(inspect).not.toHaveBeenCalled();
  });

  it.each(['empty', 'error'])('preserves a live owner when inspection returns %s', async (result) => {
    if (result === 'empty') readStat.mockReturnValue('');
    else readStat.mockImplementation(() => { throw new Error('proc unavailable'); });
    const { isStaleRunningTask } = await import('../infra/task/process.js');
    expect(isStaleRunningTask(12345, linuxBirth)).toBe(false);
  });

  it('preserves a live owner on an unsupported platform', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    const { isStaleRunningTask } = await import('../infra/task/process.js');
    expect(isStaleRunningTask(12345, 'stored birth')).toBe(false);
    expect(inspect).not.toHaveBeenCalled();
  });

  it('recovers a dead owner without inspecting its birth time', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('dead'), { code: 'ESRCH' });
    });
    const { isStaleRunningTask } = await import('../infra/task/process.js');
    expect(isStaleRunningTask(12345, 'stored birth')).toBe(true);
    expect(inspect).not.toHaveBeenCalled();
  });

  it('recovers an owner with no PID', async () => {
    const { isStaleRunningTask } = await import('../infra/task/process.js');
    expect(isStaleRunningTask(undefined, 'stored birth')).toBe(true);
    expect(inspect).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])('rejects invalid inspector PID %s', async (pid) => {
    const { getTaskProcessIdentity } = await import('../infra/task/taskProcessIdentity.js');
    expect(getTaskProcessIdentity(pid)).toBeUndefined();
    expect(inspect).not.toHaveBeenCalled();
  });
});
