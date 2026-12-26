import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: vi.fn(),
}));

import {
  assertDeepSeekRuntimeCreationAllowedLocked,
  publishDeepSeekStartupBarrierLocked,
  releaseDeepSeekStartupBarrierLocked,
  withDeepSeekRuntimeStateFileLock,
} from '../infra/deepseek-harness/runtime-state-lock.mjs';

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
const realKill = process.kill.bind(process);
let root: string;
let stateDirectory: string;
let savedSystemRoot: string | undefined;
let savedWindir: string | undefined;

beforeEach(async () => {
  savedSystemRoot = process.env.SystemRoot;
  savedWindir = process.env.windir;
  root = await mkdtemp(join(tmpdir(), 'takt-deepseek-lock-reclaim-'));
  stateDirectory = join(root, 'state');
  await mkdir(stateDirectory, { recursive: true });
  const { spawnSync } = await import('node:child_process');
  vi.mocked(spawnSync).mockReset().mockReturnValue({
    status: 1, stdout: '', stderr: '', error: null, signal: null, output: [],
  } as any);
});

afterEach(async () => {
  Object.defineProperty(process, 'platform', platformDescriptor);
  if (savedSystemRoot === undefined) delete process.env.SystemRoot;
  else process.env.SystemRoot = savedSystemRoot;
  if (savedWindir === undefined) delete process.env.windir;
  else process.env.windir = savedWindir;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function overridePlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

function unusedProcessPid(): number {
  let pid = process.pid + 200_000;
  while (true) {
    try {
      realKill(pid, 0);
      pid += 200_000;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return pid;
      throw error;
    }
  }
}

/** Keep the reclaim decision inside the deadline; expire it only if the code retries or wrongly permits reclaim. */
function expireLockDeadline(): void {
  let calls = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => {
    calls += 1;
    return calls <= 8 ? 0 : 20_000;
  });
}

describe('stale lock reclaim', () => {
  it('reclaims lock when owner pid is dead', async () => {
    overridePlatform('linux' as any);
    const deadPid = unusedProcessPid();
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, 'owner'), `${deadPid}\n\n`, { mode: 0o600 });

    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === deadPid) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      return realKill(pid, signal);
    });

    await withDeepSeekRuntimeStateFileLock(stateDirectory, async () => 'ok');
    expect(existsSync(lockDir)).toBe(false);
  });

  it('reclaims when pid is reused with different creation time (windows)', async () => {
    overridePlatform('win32');
    process.env.SystemRoot = 'C:\\Windows';
    const alivePid = process.pid;
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    // owner creation time differs from current process (PID reused)
    await writeFile(join(lockDir, 'owner'), `${alivePid}\n1000\n`, { mode: 0o600 });

    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      stdout: JSON.stringify([{ ProcessId: alivePid, ParentProcessId: 1, CreationDate: new Date(999999).toISOString() }]),
      stderr: '', error: null, signal: null, output: [],
    } as any);

    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => realKill(pid, signal));

    await withDeepSeekRuntimeStateFileLock(stateDirectory, async () => 'ok');
    expect(existsSync(lockDir)).toBe(false);
  });

  it('does not reclaim when pid is alive with matching creation time (windows)', async () => {
    overridePlatform('win32');
    process.env.SystemRoot = 'C:\\Windows';
    const alivePid = process.pid;
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    const createdAt = 1_700_000_000_000;
    await writeFile(join(lockDir, 'owner'), `${alivePid}\n${createdAt}\n`, { mode: 0o600 });
    expireLockDeadline();

    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      stdout: JSON.stringify([{ ProcessId: alivePid, ParentProcessId: 1, CreationDate: new Date(createdAt).toISOString() }]),
      stderr: '', error: null, signal: null, output: [],
    } as any);

    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => realKill(pid, signal));

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, async () => 'ok')).rejects.toThrow();
  });

  it('does not reclaim a malformed owner record', async () => {
    expireLockDeadline();
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, 'owner'), 'not-a-pid\n', { mode: 0o600 });

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, async () => 'ok')).rejects.toThrow();
    expect(existsSync(lockDir)).toBe(true);
  });

  it('does not reclaim a legacy single-line owner record whose PID is dead', async () => {
    overridePlatform('linux' as any);
    expireLockDeadline();
    const deadPid = unusedProcessPid();
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, 'owner'), `${deadPid}\n`, { mode: 0o600 });
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === deadPid) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      return realKill(pid, signal);
    });

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, async () => 'ok'))
      .rejects.toThrow('runtime cleanup is unconfirmed');
    expect(existsSync(lockDir)).toBe(true);
  });

  it('does not reclaim a live owner when the windows process list is unavailable', async () => {
    overridePlatform('win32');
    process.env.SystemRoot = 'C:\\Windows';
    expireLockDeadline();
    const alivePid = process.pid;
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, 'owner'), `${alivePid}\n1000\n`, { mode: 0o600 });

    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({
      status: 1,
      stdout: '',
      stderr: 'process list unavailable',
      error: null,
      signal: null,
      output: [],
    } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => realKill(pid, signal));

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, async () => 'ok')).rejects.toThrow();
    expect(existsSync(lockDir)).toBe(true);
  });

  it('does not reclaim a live owner whose creation time was not recorded', async () => {
    overridePlatform('win32');
    process.env.SystemRoot = 'C:\\Windows';
    expireLockDeadline();
    const alivePid = process.pid;
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, 'owner'), `${alivePid}\n\n`, { mode: 0o600 });

    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      stdout: JSON.stringify([{ ProcessId: alivePid, ParentProcessId: 1, CreationDate: new Date(1000).toISOString() }]),
      stderr: '', error: null, signal: null, output: [],
    } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => realKill(pid, signal));

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, async () => 'ok')).rejects.toThrow();
    expect(existsSync(lockDir)).toBe(true);
  });

  it('writes the owner record with the pid and process creation time', async () => {
    overridePlatform('win32');
    process.env.SystemRoot = 'C:\\Windows';
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      stdout: JSON.stringify([{ ProcessId: process.pid, ParentProcessId: 1, CreationDate: new Date(1234).toISOString() }]),
      stderr: '', error: null, signal: null, output: [],
    } as any);

    let ownerRecord: string | undefined;
    await withDeepSeekRuntimeStateFileLock(stateDirectory, async () => {
      ownerRecord = await readFile(join(stateDirectory, '.runtime-state-lock', 'owner'), 'utf8');
    });

    expect(ownerRecord?.trim().split(/\n/)).toEqual([String(process.pid), '1234']);
  });

  it('bounds windows process enumeration while a live owner holds the lock', async () => {
    overridePlatform('win32');
    process.env.SystemRoot = 'C:\\Windows';
    const alivePid = process.pid;
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    const createdAt = 1_700_000_000_000;
    await writeFile(join(lockDir, 'owner'), `${alivePid}\n${createdAt}\n`, { mode: 0o600 });

    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      stdout: JSON.stringify([{ ProcessId: alivePid, ParentProcessId: 1, CreationDate: new Date(createdAt).toISOString() }]),
      stderr: '', error: null, signal: null, output: [],
    } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => realKill(pid, signal));
    let clock = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      const value = clock;
      clock += 100;
      return value;
    });

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, async () => 'ok')).rejects.toThrow();
    // Without caching this is one enumeration per retry (~30+); with the coarse cache it stays
    // proportional to elapsed simulated time divided by the cache interval.
    expect(vi.mocked(spawnSync).mock.calls.length).toBeLessThanOrEqual(20);
  });

  it('re-enumerates once when a live owner is missing from the cached snapshot', async () => {
    overridePlatform('win32');
    process.env.SystemRoot = 'C:\\Windows';
    const alivePid = process.pid;
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    const createdAt = 1_700_000_000_000;
    await writeFile(join(lockDir, 'owner'), `${alivePid}\n${createdAt}\n`, { mode: 0o600 });

    const { spawnSync } = await import('node:child_process');
    const unrelated = { ProcessId: 1, ParentProcessId: 0, CreationDate: new Date(1).toISOString() };
    const owner = { ProcessId: alivePid, ParentProcessId: 1, CreationDate: new Date(createdAt).toISOString() };
    vi.mocked(spawnSync)
      .mockReturnValueOnce({ status: 0, stdout: JSON.stringify([unrelated]), stderr: '', error: null, signal: null, output: [] } as any)
      .mockReturnValueOnce({ status: 0, stdout: JSON.stringify([owner]), stderr: '', error: null, signal: null, output: [] } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => realKill(pid, signal));
    expireLockDeadline();

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, async () => 'ok')).rejects.toThrow();

    expect(existsSync(lockDir)).toBe(true);
    expect(vi.mocked(spawnSync).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('fails closed when a live owner stays absent from every process list', async () => {
    overridePlatform('win32');
    process.env.SystemRoot = 'C:\\Windows';
    const alivePid = process.pid;
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, 'owner'), `${alivePid}\n1700000000000\n`, { mode: 0o600 });

    const { spawnSync } = await import('node:child_process');
    const unrelated = { ProcessId: 1, ParentProcessId: 0, CreationDate: new Date(1).toISOString() };
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: JSON.stringify([unrelated]), stderr: '', error: null, signal: null, output: [] } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => realKill(pid, signal));
    expireLockDeadline();

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, async () => 'ok')).rejects.toThrow();

    expect(existsSync(lockDir)).toBe(true);
    expect(vi.mocked(spawnSync).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('serializes concurrent contenders reclaiming one stale lock', async () => {
    overridePlatform('linux' as any);
    const deadPid = unusedProcessPid();
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, 'owner'), `${deadPid}\n\n`, { mode: 0o600 });
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === deadPid) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      return realKill(pid, signal);
    });

    let active = 0;
    let maxActive = 0;
    const contender = (name: string) => withDeepSeekRuntimeStateFileLock(stateDirectory, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 200));
      active -= 1;
      return name;
    });

    // A contender can lose the narrow read-then-claim window and fail closed; the
    // invariant is that no two operations ever overlap and a loser never deletes
    // another contender's lock.
    const results = await Promise.allSettled([contender('a'), contender('b')]);

    expect(maxActive).toBe(1);
    expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
    for (const result of results) {
      if (result.status === 'rejected') {
        expect(String(result.reason)).toContain('runtime cleanup is unconfirmed');
      }
    }
  });

  it('retains the lock when the owner record changes during the operation', async () => {
    const lockDir = join(stateDirectory, '.runtime-state-lock');

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, async () => {
      await writeFile(join(lockDir, 'owner'), '999999\n1700000000000\n', { mode: 0o600 });
      return 'ok';
    })).rejects.toThrow();

    expect(existsSync(lockDir)).toBe(true);
  });

  it('serializes two separate processes reclaiming one stale lock', async () => {
    const deadPid = unusedProcessPid();
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, 'owner'), `${deadPid}\n1700000000000\n`, { mode: 0o600 });
    const logPath = join(root, 'entries.log');
    await writeFile(logPath, '');
    const moduleUrl = pathToFileURL(
      fileURLToPath(new URL('../infra/deepseek-harness/runtime-state-lock.mjs', import.meta.url)),
    ).href;
    const script = [
      "import { appendFileSync } from 'node:fs';",
      `import { withDeepSeekRuntimeStateFileLock } from ${JSON.stringify(moduleUrl)};`,
      'const [stateDirectory, logPath, name] = process.argv.slice(1);',
      'await withDeepSeekRuntimeStateFileLock(stateDirectory, async () => {',
      '  const start = Date.now();',
      '  await new Promise((resolve) => setTimeout(resolve, 300));',
      "  appendFileSync(logPath, name + ' ' + start + ' ' + (start + 300) + '\\n');",
      '});',
    ].join('\n');
    const runChild = (name: string): Promise<number | null> => new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', script, stateDirectory, logPath, name],
        { stdio: 'ignore' },
      );
      child.once('error', reject);
      child.once('exit', (code) => resolve(code));
    });

    expect(await Promise.all([runChild('a'), runChild('b')])).toEqual([0, 0]);

    const entries = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => {
      const [name, start, end] = line.split(' ');
      return { name, start: Number(start), end: Number(end) };
    });
    expect(entries.map((entry) => entry.name).sort()).toEqual(['a', 'b']);
    const ordered = [...entries].sort((left, right) => left.start - right.start);
    expect(ordered[1]!.start).toBeGreaterThanOrEqual(ordered[0]!.end);
  });

  it('does not reclaim a retained safety lock whose owner is dead', async () => {
    overridePlatform('linux' as any);
    expireLockDeadline();
    const deadPid = unusedProcessPid();
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, 'owner'), `${deadPid}\n\n`, { mode: 0o600 });
    await writeFile(join(lockDir, 'retained'), 'retained\n', { mode: 0o600 });
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === deadPid) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      return realKill(pid, signal);
    });

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, async () => 'ok'))
      .rejects.toThrow('runtime cleanup is unconfirmed');
    expect(existsSync(lockDir)).toBe(true);
  });

  it('fails closed while another reclamation claim exists', async () => {
    overridePlatform('linux' as any);
    expireLockDeadline();
    const deadPid = unusedProcessPid();
    const lockDir = join(stateDirectory, '.runtime-state-lock');
    const claimPath = join(stateDirectory, '.runtime-state-lock.reclaim');
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, 'owner'), `${deadPid}\n\n`, { mode: 0o600 });
    await writeFile(claimPath, `${deadPid}\n`, { mode: 0o600 });
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === deadPid) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      return realKill(pid, signal);
    });

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, async () => 'ok'))
      .rejects.toThrow('runtime cleanup is unconfirmed');
    expect(existsSync(lockDir)).toBe(true);
    expect(existsSync(claimPath)).toBe(true);
  });

  it('publishes a fail-closed startup barrier until it is released', async () => {
    const ownerDirectory = join(root, 'owners');
    await mkdir(ownerDirectory, { recursive: true });

    await withDeepSeekRuntimeStateFileLock(stateDirectory, async (lock) => {
      await publishDeepSeekStartupBarrierLocked(stateDirectory);
      await expect(assertDeepSeekRuntimeCreationAllowedLocked(
        stateDirectory,
        ownerDirectory,
        process.pid,
        lock,
      )).rejects.toThrow('runtime cleanup is unconfirmed');
      await releaseDeepSeekStartupBarrierLocked(stateDirectory);
      await expect(assertDeepSeekRuntimeCreationAllowedLocked(
        stateDirectory,
        ownerDirectory,
        process.pid,
        lock,
      )).resolves.toBeUndefined();
    });
  });
});
