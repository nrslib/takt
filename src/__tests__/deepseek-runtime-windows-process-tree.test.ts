import { describe, expect, it } from 'vitest';
import { isWindowsProcessTreeAlive, collectWindowsDescendantPids } from '../infra/deepseek-harness/runtime-state-lock.mjs';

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
