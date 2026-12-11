import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Admission, EventInput, WatchObservation } from '../core/daemon/events.js';
import type { WatchRecord } from '../features/daemon/watchers/observations.js';
import { goalRecord } from './helpers/goal-fixtures.js';

const os = vi.hoisted(() => ({
  boot: '01234567-1234-1234-1234-0123456789ab', ticks: '456', comm: 'worker',
  lstart: 'Mon Oct  5 12:00:00 2026', stat: undefined as string | undefined,
  read(path: string): string {
    if (path === '/proc/sys/kernel/random/boot_id') return this.boot;
    const pid = path.split('/')[2];
    return this.stat ?? `${pid} (${this.comm}) S ${Array<string>(18).fill('0').join(' ')} ${this.ticks}`;
  },
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, readFileSync: (...args: Parameters<typeof actual.readFileSync>) =>
    String(args[0]).startsWith('/proc/') ? os.read(String(args[0])) : Reflect.apply(actual.readFileSync, undefined, args) };
});
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), execFileSync: vi.fn(() => os.lstart),
}));
vi.mock('../infra/daemon/privateFile.js', async (original) => {
  const actual = await original<typeof import('../infra/daemon/privateFile.js')>();
  return { ...actual, readPrivateFile: (path: string, limit: number) => path.startsWith('/proc/')
    ? Promise.resolve(Buffer.from(os.read(path))) : actual.readPrivateFile(path, limit) };
});

const birth = 'linux-start-v3:01234567-1234-1234-1234-0123456789ab:456';
const workerPid = process.pid + 1;
let directory: string;
const closers: Array<() => Promise<void>> = [];
beforeEach(async () => {
  vi.resetModules();
  os.boot = '01234567-1234-1234-1234-0123456789ab'; os.ticks = '456'; os.comm = 'worker';
  os.lstart = 'Mon Oct  5 12:00:00 2026'; os.stat = undefined;
  directory = mkdtempSync(join(tmpdir(), 'takt-process-clock-'));
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  vi.spyOn(process, 'kill').mockReturnValue(true);
  const { AsyncCommand } = await import('../infra/daemon/command.js');
  vi.spyOn(AsyncCommand.prototype, 'run').mockImplementation(async () => ({
    code: 0, signal: null, stdout: Buffer.from(os.lstart), stderr: Buffer.alloc(0), truncated: false,
  }));
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

async function harness(recorded?: string) {
  const { TaskStore } = await import('../infra/task/store.js');
  const { TaskRecordSchema } = await import('../infra/task/schema.js');
  const { buildClaimedTaskRecord } = await import('../infra/task/taskRecordMutations.js');
  const { FileDaemonWatchSource } = await import('../features/daemon/watchSource.js');
  const { DaemonConversations } = await import('../features/daemon/conversationState.js');
  const { DaemonRouting } = await import('../features/daemon/routing.js');
  const { DaemonNotifications } = await import('../infra/daemon/notifications.js');
  const { ConversationStateStore } = await import('../infra/daemon/conversationStateStore.js');
  const { registerProject } = await import('../infra/config/global/projectRegistry.js');
  const { WatchChecks } = await import('../features/daemon/watchers/checks.js');
  const { WatchObservations } = await import('../features/daemon/watchers/observations.js');
  const { AsyncProcess } = await import('../infra/daemon/process.js');
  const { reconcileLostRun } = await import('../features/daemonTurn/reconcileLostRun.js');
  const { assertTaskExecutionCurrent } = await import('../infra/task/taskExecutionOwnership.js');
  const { GoalStore } = await import('../infra/goals/store.js');
  const goal = goalRecord();
  await new GoalStore(directory).create(goal);
  const store = new TaskStore(directory);
  const claimed = buildClaimedTaskRecord(TaskRecordSchema.parse({ name: 'task', status: 'pending', content: 'work',
    goal_id: goal.id, created_at: '2026-10-05T12:00:00Z', started_at: null, completed_at: null }));
  // watcher は別プロセスが保存した worker を観測する。OS fixture の開始情報は両 PID で同じ。
  store.update(() => ({ tasks: [{ ...claimed, owner_pid: workerPid, run_slug: 'run',
    ...(recorded === undefined ? {} : { owner_start_time: recorded }) }] }));
  const original = store.read().tasks[0]!;
  const globalDirectory = join(directory, 'global');
  await registerProject({ globalConfigDirectory: globalDirectory, projectDirectory: directory, command: 'manager', managerUsed: true });
  const errors = vi.fn();
  const conversations = new DaemonConversations(new ConversationStateStore(globalDirectory), new DaemonRouting(globalDirectory),
    new DaemonNotifications(globalDirectory), async () => {}, errors, { readTurns: async () => [] });
  closers.push(() => conversations.close());
  const source = new FileDaemonWatchSource(conversations, async () => {}, errors);
  closers.push(() => source.close());
  const saved = new Map<string, WatchRecord>();
  const accepted: WatchObservation[] = [];
  const signal = new AbortController().signal;
  const accept = async (input: EventInput): Promise<Admission> => {
    if (input.event.kind !== 'watch_observation') throw new Error('Unexpected event');
    const observation = input.event.observation;
    accepted.push(observation);
    if (observation.kind === 'run_process_lost') reconcileLostRun(observation, signal);
    return { kind: 'accepted', eventId: input.eventId, operationId: input.eventId, acceptedSequence: accepted.length };
  };
  const observations = new WatchObservations({
    async read(key) { const value = saved.get(key); return value === undefined ? undefined : structuredClone(value); },
    async write(key, record) { saved.set(key, structuredClone(record)); },
  }, { accept }, Date.now);
  const checks = new WatchChecks(observations, Date.now, errors, 'process');
  const processes = new AsyncProcess();
  const target = (await source.runs())[0]!;
  expect(target.task.executionId).toBe(original.execution_id);
  const poll = () => checks.check(target, () => checks.process(target, processes, { signal, timeoutMs: 1000 }, () => source.run(target.targetId)));
  const read = () => store.read().tasks[0]!;
  const assertOwned = () => expect(() => assertTaskExecutionCurrent(read(), original.execution_id)).not.toThrow();
  const lost = () => accepted.filter((event) => event.kind === 'run_process_lost');
  return { original, claimed, target, processes, poll, read, assertOwned, lost, accepted, errors, signal, reconcileLostRun };
}

describe('Linux run identity through persistence, watcher and reconciliation', () => {
  it('keeps the same saved run and watcher across a clock correction', async () => {
    const h = await harness();
    await h.poll();
    expect(h.lost()).toEqual([]);
    h.assertOwned();
    os.lstart = 'Mon Oct  5 11:00:00 2026';
    await h.poll();
    expect(h.lost()).toEqual([]);
    expect(h.read()).toEqual(h.original);
    expect(h.read()).toMatchObject({ status: 'running', owner_start_time: birth, execution_id: h.original.execution_id });
    h.assertOwned();
    expect(h.errors).not.toHaveBeenCalled();
  });

  it('emits process loss and saves interruption when the recorded process exits', async () => {
    const h = await harness(birth);
    await h.poll();
    expect(h.lost()).toEqual([]);
    vi.mocked(process.kill).mockImplementation((pid) => {
      if (pid === workerPid) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    });
    await h.poll();
    expect(h.lost()).toMatchObject([{ pid: workerPid, startTime: birth, task: { executionId: h.original.execution_id } }]);
    expect(h.read()).toMatchObject({ status: 'failed', owner_pid: null, owner_start_time: null, completion: { interrupted: true } });
    expect(h.errors).not.toHaveBeenCalled();
  });

  it.each(['ticks', 'boot'] as const)('rejects PID reuse after %s changes even when lstart stays equal', async (changed) => {
    const h = await harness(birth);
    await h.poll();
    expect(h.lost()).toEqual([]);
    if (changed === 'ticks') os.ticks = '457';
    else os.boot = '11234567-1234-1234-1234-0123456789ab';
    await h.poll();
    expect(h.lost()).toHaveLength(1);
    expect(h.read()).toMatchObject({ status: 'failed', completion: { interrupted: true } });
    expect(h.errors).not.toHaveBeenCalled();
  });

  it('keeps matching boot ID and ticks alive with parentheses in comm', async () => {
    os.comm = 'worker ) name';
    const h = await harness(birth);
    expect(await h.processes.inspect(h.target.owner!, { signal: h.signal, timeoutMs: 1000 })).toMatchObject({ kind: 'alive' });
    await h.poll();
    expect(h.lost()).toEqual([]);
    expect(h.read()).toEqual(h.original);
    expect(h.errors).not.toHaveBeenCalled();
  });

  it.each([
    `${workerPid} (worker S 0`, `${workerPid + 1} (worker) S ${Array<string>(18).fill('0').join(' ')} 456`,
    `${workerPid} (worker) S ${Array<string>(18).fill('0').join(' ')} -1`,
    `${workerPid} (worker) S ${Array<string>(18).fill('0').join(' ')} 18446744073709551616`,
  ])('does not emit process loss for malformed stat %s', async (stat) => {
    const h = await harness(birth);
    os.stat = stat;
    expect(await h.processes.inspect(h.target.owner!, { signal: h.signal, timeoutMs: 1000 })).toMatchObject({ kind: 'unknown' });
    await h.poll();
    expect(h.lost()).toEqual([]);
    expect(h.errors).toHaveBeenCalledOnce();
    expect(h.read()).toEqual(h.original);
  });

  it('preserves a saved legacy owner across correction and recovers it only after exit', async () => {
    const h = await harness(os.lstart);
    await h.poll();
    os.lstart = 'Mon Oct  5 11:00:00 2026';
    await h.poll();
    expect(h.lost()).toEqual([]);
    expect(h.read()).toEqual(h.original);
    h.assertOwned();
    expect(h.reconcileLostRun({ ...h.target, kind: 'run_process_lost', task: h.target.task,
      observedAt: new Date().toISOString(), pid: workerPid, startTime: h.original.owner_start_time! }, h.signal)).toBe(false);
    expect(h.read()).toEqual(h.original);
    vi.mocked(process.kill).mockImplementation((pid) => {
      if (pid === workerPid) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    });
    await h.poll();
    expect(h.lost()).toHaveLength(1);
    expect(h.read()).toMatchObject({ status: 'failed', completion: { interrupted: true } });
  });

  it('uses the same Linux identity for claimed tasks, generic owners and daemon owners', async () => {
    const h = await harness();
    const { getProcessIdentity } = await import('../infra/task/process.js');
    const { getTaskProcessIdentity } = await import('../infra/task/taskProcessIdentity.js');
    const { readProcessOwner } = await import('../infra/daemon/process.js');
    const { buildRetryTaskRecord } = await import('../infra/task/taskRecordMutations.js');
    expect(h.claimed.owner_start_time).toBe(birth);
    expect(buildRetryTaskRecord(h.original, 'running', {}).owner_start_time).toBe(birth);
    expect(h.target.owner).toEqual({ pid: workerPid, startTime: birth });
    expect(getTaskProcessIdentity(workerPid)).toEqual({ startTime: birth });
    expect(getProcessIdentity(workerPid)).toEqual({ startTime: birth });
    expect(await readProcessOwner(workerPid, { signal: h.signal, timeoutMs: 1000 })).toEqual(h.target.owner);
  });
});
