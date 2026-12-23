import { describe, expect, it } from 'vitest';
import * as runtimeStateLock from '../infra/deepseek-harness/runtime-state-lock.mjs';
import { isWindowsProcessTreeAlive, collectWindowsDescendantPids, planWindowsProcessTreeTermination } from '../infra/deepseek-harness/runtime-state-lock.mjs';

const isAlive = isWindowsProcessTreeAlive;
const collectDescendants = collectWindowsDescendantPids;
// Helpers added by this task; look them up at runtime so the file stays typed before the .d.mts update.
const classifyUnknownCreationTime = (runtimeStateLock as any).classifyWindowsProcessWithoutCreationTime as (
  processes: Proc[] | undefined,
  pid: number,
) => boolean | undefined;
const waitForTreeExit = (runtimeStateLock as any).waitForDeepSeekRuntimeTreeExit as (options: {
  probe: (remainingMs: number) => boolean | undefined;
  timeoutMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}) => Promise<boolean>;

type Proc = { pid: number; ppid: number; createdAt: number };

const leaderCreated = 1000;

describe('Windows process tree liveness (pure)', () => {
  it.skipIf(!isAlive)('leader alive => alive', () => {
    const processes: Proc[] = [
      { pid: 10, ppid: 1, createdAt: leaderCreated },
    ];
    expect(isAlive(processes, 10, leaderCreated)).toBe(true);
  });

  it.skipIf(!isAlive)('leader dead but descendant alive => alive', () => {
    const processes: Proc[] = [
      { pid: 20, ppid: 10, createdAt: leaderCreated + 1 },
    ];
    expect(isAlive(processes, 10, leaderCreated)).toBe(true);
  });

  it.skipIf(!isAlive)('leader and descendants dead => not alive', () => {
    const processes: Proc[] = [];
    expect(isAlive(processes, 10, leaderCreated)).toBe(false);
  });

  it.skipIf(!isAlive)('PID reuse with different creation time => not same leader', () => {
    const processes: Proc[] = [
      { pid: 10, ppid: 1, createdAt: leaderCreated + 50 },
    ];
    expect(isAlive(processes, 10, leaderCreated)).toBe(false);
  });

  it.skipIf(!isAlive)('older same-ppid process is not a descendant', () => {
    const processes: Proc[] = [
      { pid: 20, ppid: 10, createdAt: leaderCreated - 1 },
    ];
    expect(isAlive(processes, 10, leaderCreated)).toBe(false);
  });

  it.skipIf(!isAlive)('missing creation time => undefined', () => {
    const processes: any[] = [{ pid: 10, ppid: 1 }];
    expect(isAlive(processes, 10, leaderCreated)).toBeUndefined();
  });

  it.skipIf(!isAlive)('undefined process list => undefined (fail-closed)', () => {
    expect(isAlive(undefined as any, 10, leaderCreated)).toBeUndefined();
  });

  it.skipIf(!isAlive)('leader dead with undefined process list => undefined (fail-closed)', () => {
    expect(isAlive(undefined as any, 10, leaderCreated)).toBeUndefined();
  });

  it.skipIf(!collectDescendants)('collects descendant pids', () => {
    const processes: Proc[] = [
      { pid: 10, ppid: 1, createdAt: leaderCreated },
      { pid: 20, ppid: 10, createdAt: leaderCreated + 1 },
      { pid: 30, ppid: 20, createdAt: leaderCreated + 2 },
    ];
    const result = collectDescendants(processes, 10, leaderCreated);
    expect(result).toContain(20);
    expect(result).toContain(30);
  });

  it.skipIf(!collectDescendants)('undefined process list => undefined', () => {
    expect(collectDescendants(undefined as any, 10, leaderCreated)).toBeUndefined();
  });
});


const plan = planWindowsProcessTreeTermination;

describe('Windows process tree termination plan (pure)', () => {
  it.skipIf(!plan)('missing creation time but live runtime -> targets leader', () => {
    const runtime = { exitCode: null, signalCode: null };
    const result = plan(10, runtime, undefined, undefined);
    expect(result).toEqual({ targets: [10], alreadyDone: false });
  });

  it.skipIf(!plan)('live runtime -> targets leader even when processes show reused pid', () => {
    const runtime = { exitCode: null, signalCode: null };
    const processes = [{ pid: 10, ppid: 1, createdAt: 9999 }];
    const result = plan(10, runtime, 1000, processes);
    expect(result).toEqual({ targets: [10], alreadyDone: false });
  });

  it.skipIf(!plan)('exited runtime with reused pid -> leader not targeted', () => {
    const runtime = { exitCode: 0, signalCode: null };
    const processes = [{ pid: 10, ppid: 1, createdAt: 9999 }];
    const result = plan(10, runtime, 1000, processes);
    expect(result?.targets).not.toContain(10);
  });

  it.skipIf(!plan)('exited runtime with no descendants -> alreadyDone', () => {
    const runtime = { exitCode: 0, signalCode: null };
    const processes: any[] = [];
    const result = plan(10, runtime, 1000, processes);
    expect(result).toEqual({ targets: [], alreadyDone: true });
  });

  it.skipIf(!plan)('exited runtime missing processes -> null', () => {
    const runtime = { exitCode: 0, signalCode: null };
    expect(plan(10, runtime, 1000, undefined)).toBeNull();
  });

  it.skipIf(!plan)('exited runtime with unrecorded creation time but pid present -> null', () => {
    const runtime = { exitCode: 0, signalCode: null };
    const processes = [{ pid: 10, ppid: 1, createdAt: 1000 }];
    expect(plan(10, runtime, undefined, processes)).toBeNull();
  });

  it.skipIf(!plan)('exited runtime with unrecorded creation time and no processes -> alreadyDone', () => {
    const runtime = { exitCode: 0, signalCode: null };
    expect(plan(10, runtime, undefined, [])).toEqual({ targets: [], alreadyDone: true });
  });

  it.skipIf(!plan)('exited runtime with unrecorded creation time but a possible descendant -> null', () => {
    const runtime = { exitCode: 0, signalCode: null };
    const processes = [{ pid: 20, ppid: 10, createdAt: 1000 }];
    expect(plan(10, runtime, undefined, processes)).toBeNull();
  });

  it.skipIf(!plan)('exited runtime with unrecorded creation time and unavailable processes -> null', () => {
    const runtime = { exitCode: 0, signalCode: null };
    expect(plan(10, runtime, undefined, undefined)).toBeNull();
  });

  it.skipIf(!plan)('null runtime treated as exited', () => {
    const processes = [{ pid: 10, ppid: 1, createdAt: 1000 }];
    expect(plan(10, null, 1000, processes)).toEqual({ targets: [], alreadyDone: true });
  });
});

describe('Windows process classification without a recorded creation time (pure)', () => {
  it('absent pid with no possible descendants => exited', () => {
    const processes: Proc[] = [{ pid: 99, ppid: 1, createdAt: 1000 }];
    expect(classifyUnknownCreationTime(processes, 10)).toBe(false);
  });

  it('empty process list => exited', () => {
    expect(classifyUnknownCreationTime([], 10)).toBe(false);
  });

  it('pid present => indeterminate', () => {
    const processes: Proc[] = [{ pid: 10, ppid: 1, createdAt: 1000 }];
    expect(classifyUnknownCreationTime(processes, 10)).toBeUndefined();
  });

  it('possible descendant present => indeterminate', () => {
    const processes: Proc[] = [{ pid: 20, ppid: 10, createdAt: 1000 }];
    expect(classifyUnknownCreationTime(processes, 10)).toBeUndefined();
  });

  it('unavailable process list => indeterminate', () => {
    expect(classifyUnknownCreationTime(undefined, 10)).toBeUndefined();
  });

  it('malformed process entry => indeterminate', () => {
    expect(classifyUnknownCreationTime([{ pid: 10 } as any], 10)).toBeUndefined();
  });
});

describe('DeepSeek runtime tree exit wait (pure)', () => {
  it('keeps probing until the process exits before the deadline', async () => {
    let now = 0;
    const probes = [true, true, true, false];
    let index = 0;
    const result = await waitForTreeExit({
      probe: () => probes[Math.min(index++, probes.length - 1)],
      timeoutMs: 100,
      now: () => now,
      sleep: async (ms) => { now += Math.max(ms, 1); },
    });
    expect(result).toBe(true);
  });

  it('returns false at the deadline without hanging when the process never exits', async () => {
    let now = 0;
    let probes = 0;
    const result = await waitForTreeExit({
      probe: () => { probes += 1; return true; },
      timeoutMs: 100,
      now: () => now,
      sleep: async (ms) => { now += Math.max(ms, 1); },
    });
    expect(result).toBe(false);
    expect(probes).toBeGreaterThan(1);
  });

  it('does not treat an indeterminate probe as an exited process', async () => {
    let now = 0;
    const result = await waitForTreeExit({
      probe: () => undefined,
      timeoutMs: 100,
      now: () => now,
      sleep: async (ms) => { now += Math.max(ms, 1); },
    });
    expect(result).toBe(false);
  });

  it('bounds the whole wait when each probe consumes its remaining budget', async () => {
    let now = 0;
    const receivedBudgets: number[] = [];
    const result = await waitForTreeExit({
      probe: (remainingMs) => {
        receivedBudgets.push(remainingMs);
        now += Math.min(5_000, remainingMs);
        return true;
      },
      timeoutMs: 13_000,
      now: () => now,
      sleep: async (ms) => { now += Math.max(ms, 1); },
    });
    expect(result).toBe(false);
    expect(receivedBudgets.length).toBeGreaterThan(1);
    expect(receivedBudgets.at(-1)!).toBeLessThan(5_000);
    expect(now).toBeLessThanOrEqual(13_000);
  });
});
