import { describe, expect, it } from 'vitest';
import { isWindowsProcessTreeAlive, collectWindowsDescendantPids, planWindowsProcessTreeTermination } from '../infra/deepseek-harness/runtime-state-lock.mjs';

const isAlive = isWindowsProcessTreeAlive;
const collectDescendants = collectWindowsDescendantPids;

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

  it.skipIf(!plan)('exited runtime missing creation time -> null', () => {
    const runtime = { exitCode: 0, signalCode: null };
    const processes = [{ pid: 10, ppid: 1, createdAt: 1000 }];
    expect(plan(10, runtime, undefined, processes)).toBeNull();
  });

  it.skipIf(!plan)('null runtime treated as exited', () => {
    const processes = [{ pid: 10, ppid: 1, createdAt: 1000 }];
    expect(plan(10, null, 1000, processes)).toEqual({ targets: [], alreadyDone: true });
  });
});
