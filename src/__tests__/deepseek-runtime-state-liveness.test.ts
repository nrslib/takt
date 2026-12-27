import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));
import {
  acknowledgeDeepSeekRuntimeCleanup,
  assertDeepSeekRuntimeCreationAllowedLocked,
  listWindowsProcesses,
  markDeepSeekCleanupBarrierLocked,
  withDeepSeekRuntimeStateFileLock,
} from '../infra/deepseek-harness/runtime-state-lock.mjs';

// The fourth argument is added by this task; keep the test typed independently of the .d.mts update.
const markCleanupBarrier = markDeepSeekCleanupBarrierLocked as (
  stateDirectory: string,
  ownerDirectory: string,
  unregisteredRuntimePid?: number,
  unregisteredRuntimeCreatedAt?: number,
) => Promise<void>;

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
const realKill = process.kill.bind(process);
let root: string;
let stateDirectory: string;
let ownerDirectory: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'takt-deepseek-runtime-liveness-'));
  stateDirectory = join(root, 'state');
  ownerDirectory = join(root, 'owners');
  await mkdir(ownerDirectory, { recursive: true });
  const { spawnSync } = await import('node:child_process');
  vi.mocked(spawnSync).mockReset().mockReturnValue({
    status: 1, stdout: '', stderr: '', error: null, signal: null, output: [],
  } as any);
});

afterEach(async () => {
  Object.defineProperty(process, 'platform', platformDescriptor);
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function overridePlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

/** Find a PID that no process owns, for deterministic dead-owner fixtures. */
function unusedProcessPid(): number {
  let pid = process.pid + 100_000;
  while (true) {
    try {
      realKill(pid, 0);
      pid += 100_000;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return pid;
      throw error;
    }
  }
}

describe('DeepSeek runtime liveness on Windows', () => {
  let savedSystemRoot: string | undefined;
  let savedWindir: string | undefined;
  beforeEach(() => {
    savedSystemRoot = process.env.SystemRoot;
    savedWindir = process.env.windir;
    process.env.SystemRoot = 'C:\\Windows';
  });
  afterEach(() => {
    if (savedSystemRoot === undefined) {
      delete process.env.SystemRoot;
    } else {
      process.env.SystemRoot = savedSystemRoot;
    }
    if (savedWindir === undefined) {
      delete process.env.windir;
    } else {
      process.env.windir = savedWindir;
    }
  });

  it('keeps a live owner when a POSIX process-group probe would report the group exited', async () => {
    overridePlatform('win32');
    const deadParentPid = unusedProcessPid();
    const runtimePid = deadParentPid + 1;
    const ownerPath = join(ownerDirectory, 'live-runtime.json');
    await writeFile(ownerPath, JSON.stringify({
      parentPid: deadParentPid,
      supervisorPid: process.pid,
      runtimePid,
    }));
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === -runtimePid) {
        throw Object.assign(new Error('no such process group'), { code: 'ESRCH' });
      }
      if (signal === 0 && pid === runtimePid) return true;
      return realKill(pid, signal);
    });

    await withDeepSeekRuntimeStateFileLock(stateDirectory, (lock) =>
      assertDeepSeekRuntimeCreationAllowedLocked(stateDirectory, ownerDirectory, deadParentPid, lock));

    expect(JSON.parse(await readFile(ownerPath, 'utf8'))).toMatchObject({ runtimePid });
  });

  it('keeps a cleanup barrier for a live Windows runtime PID', async () => {
    overridePlatform('win32');
    const runtimePid = unusedProcessPid();
    const barrierPath = join(stateDirectory, 'cleanup-blocked');
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(barrierPath, JSON.stringify({ runtimePids: [runtimePid], runtimeCreationTimes: [1000], unknownRuntime: false }));
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: JSON.stringify([{ ProcessId: runtimePid, ParentProcessId: 1, CreationDate: new Date(1000).toISOString() }]), stderr: '', error: null, signal: null, output: [] } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === -runtimePid) {
        throw Object.assign(new Error('no such process group'), { code: 'ESRCH' });
      }
      if (signal === 0 && pid === runtimePid) return true;
      return realKill(pid, signal);
    });

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, (lock) =>
      assertDeepSeekRuntimeCreationAllowedLocked(stateDirectory, ownerDirectory, process.pid, lock)))
      .rejects.toThrow('cleanup is unconfirmed');

    expect(existsSync(barrierPath)).toBe(true);
  });

  it('removes a dead Windows runtime owner when the PID no longer exists', async () => {
    overridePlatform('win32');
    const runtimePid = unusedProcessPid();
    const ownerPath = join(ownerDirectory, 'dead-runtime.json');
    await writeFile(ownerPath, JSON.stringify({
      parentPid: process.pid,
      supervisorPid: process.pid,
      runtimePid,
      runtimeCreatedAt: 1000,
    }));
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: '[]', stderr: '', error: null, signal: null, output: [] } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === runtimePid) {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      }
      return realKill(pid, signal);
    });

    await withDeepSeekRuntimeStateFileLock(stateDirectory, (lock) =>
      assertDeepSeekRuntimeCreationAllowedLocked(stateDirectory, ownerDirectory, process.pid, lock));

    expect(existsSync(ownerPath)).toBe(false);
  });

  it('removes a Windows runtime owner whose creation time was not recorded once its PID is dead', async () => {
    overridePlatform('win32');
    const runtimePid = unusedProcessPid();
    const ownerPath = join(ownerDirectory, 'indeterminate-runtime.json');
    await writeFile(ownerPath, JSON.stringify({
      parentPid: process.pid,
      supervisorPid: process.pid,
      runtimePid,
    }));
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: '[]', stderr: '', error: null, signal: null, output: [] } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === runtimePid) {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      }
      return realKill(pid, signal);
    });

    await withDeepSeekRuntimeStateFileLock(stateDirectory, (lock) =>
      assertDeepSeekRuntimeCreationAllowedLocked(stateDirectory, ownerDirectory, process.pid, lock));

    expect(existsSync(ownerPath)).toBe(false);
  });

  it('removes a cleanup barrier for a dead Windows runtime PID', async () => {
    overridePlatform('win32');
    const runtimePid = unusedProcessPid();
    const barrierPath = join(stateDirectory, 'cleanup-blocked');
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(barrierPath, JSON.stringify({ runtimePids: [runtimePid], runtimeCreationTimes: [1000], unknownRuntime: false }));
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: '[]', stderr: '', error: null, signal: null, output: [] } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === runtimePid) {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      }
      return realKill(pid, signal);
    });

    await withDeepSeekRuntimeStateFileLock(stateDirectory, (lock) =>
      assertDeepSeekRuntimeCreationAllowedLocked(stateDirectory, ownerDirectory, process.pid, lock));

    expect(existsSync(barrierPath)).toBe(false);
  });

  it('clears a cleanup barrier for a dead Windows runtime whose creation time was not recorded', async () => {
    overridePlatform('win32');
    const runtimePid = unusedProcessPid();
    const barrierPath = join(stateDirectory, 'cleanup-blocked');
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(barrierPath, JSON.stringify({ runtimePids: [runtimePid], runtimeCreationTimes: [null], unknownRuntime: false }));
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: '[]', stderr: '', error: null, signal: null, output: [] } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === runtimePid) {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      }
      return realKill(pid, signal);
    });

    await withDeepSeekRuntimeStateFileLock(stateDirectory, (lock) =>
      assertDeepSeekRuntimeCreationAllowedLocked(stateDirectory, ownerDirectory, process.pid, lock));

    expect(existsSync(barrierPath)).toBe(false);
  });

  it('keeps a cleanup barrier for a live Windows runtime whose creation time was not recorded', async () => {
    overridePlatform('win32');
    const runtimePid = unusedProcessPid();
    const barrierPath = join(stateDirectory, 'cleanup-blocked');
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(barrierPath, JSON.stringify({ runtimePids: [runtimePid], runtimeCreationTimes: [null], unknownRuntime: false }));
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      stdout: JSON.stringify([{ ProcessId: runtimePid, ParentProcessId: 1, CreationDate: new Date(1000).toISOString() }]),
      stderr: '',
      error: null,
      signal: null,
      output: [],
    } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === runtimePid) return true;
      return realKill(pid, signal);
    });

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, (lock) =>
      assertDeepSeekRuntimeCreationAllowedLocked(stateDirectory, ownerDirectory, process.pid, lock)))
      .rejects.toThrow('cleanup is unconfirmed');

    expect(existsSync(barrierPath)).toBe(true);
  });

  it('keeps a cleanup barrier when the Windows process list is unavailable and the creation time is unknown', async () => {
    overridePlatform('win32');
    const runtimePid = unusedProcessPid();
    const barrierPath = join(stateDirectory, 'cleanup-blocked');
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(barrierPath, JSON.stringify({ runtimePids: [runtimePid], runtimeCreationTimes: [null], unknownRuntime: false }));
    // The default spawnSync mock returns status 1, so listWindowsProcesses() is undefined.
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === runtimePid) {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      }
      return realKill(pid, signal);
    });

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, (lock) =>
      assertDeepSeekRuntimeCreationAllowedLocked(stateDirectory, ownerDirectory, process.pid, lock)))
      .rejects.toThrow('cleanup is unconfirmed');

    expect(existsSync(barrierPath)).toBe(true);
  });

  it('keeps a cleanup barrier and owner when a live descendant remains on Windows', async () => {
    overridePlatform('win32');
    const runtimePid = unusedProcessPid();
    const childPid = runtimePid + 1;
    const createdAt = 1000;
    const ownerPath = join(ownerDirectory, 'live-descendant-runtime.json');
    await writeFile(ownerPath, JSON.stringify({
      parentPid: process.pid,
      supervisorPid: process.pid,
      runtimePid,
      runtimeCreatedAt: createdAt,
    }));
    const barrierPath = join(stateDirectory, 'cleanup-blocked');
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(barrierPath, JSON.stringify({ runtimePids: [runtimePid], runtimeCreationTimes: [createdAt], unknownRuntime: false }));
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      stdout: JSON.stringify([{ ProcessId: childPid, ParentProcessId: runtimePid, CreationDate: new Date(createdAt).toISOString() }]),
      stderr: '',
      error: null,
      signal: null,
      output: [],
    } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === runtimePid) {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      }
      return realKill(pid, signal);
    });

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, (lock) =>
      assertDeepSeekRuntimeCreationAllowedLocked(stateDirectory, ownerDirectory, process.pid, lock)))
      .rejects.toThrow('cleanup is unconfirmed');

    expect(existsSync(barrierPath)).toBe(true);
    expect(existsSync(ownerPath)).toBe(true);
  });

  it('treats an older child as PID reuse and clears the barrier on Windows', async () => {
    overridePlatform('win32');
    const runtimePid = unusedProcessPid();
    const childPid = runtimePid + 1;
    const createdAt = 1000;
    const ownerPath = join(ownerDirectory, 'stale-descendant-runtime.json');
    await writeFile(ownerPath, JSON.stringify({
      parentPid: process.pid,
      supervisorPid: process.pid,
      runtimePid,
      runtimeCreatedAt: createdAt,
    }));
    const barrierPath = join(stateDirectory, 'cleanup-blocked');
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(barrierPath, JSON.stringify({ runtimePids: [runtimePid], runtimeCreationTimes: [createdAt], unknownRuntime: false }));
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      stdout: JSON.stringify([{ ProcessId: childPid, ParentProcessId: runtimePid, CreationDate: new Date(createdAt - 100).toISOString() }]),
      stderr: '',
      error: null,
      signal: null,
      output: [],
    } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === runtimePid) {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      }
      return realKill(pid, signal);
    });

    await withDeepSeekRuntimeStateFileLock(stateDirectory, (lock) =>
      assertDeepSeekRuntimeCreationAllowedLocked(stateDirectory, ownerDirectory, process.pid, lock));

    expect(existsSync(barrierPath)).toBe(false);
    expect(existsSync(ownerPath)).toBe(false);
  });

  it('ignores an entry whose ProcessId is not a positive integer', async () => {
    overridePlatform('win32');
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      stdout: JSON.stringify([
        { ProcessId: 0, ParentProcessId: 0, CreationDate: new Date().toISOString() },
        { ProcessId: 123, ParentProcessId: 1, CreationDate: new Date(1000).toISOString() },
      ]),
      stderr: '',
      error: null,
      signal: null,
      output: [],
    } as any);

    expect(listWindowsProcesses()).toEqual([{ pid: 123, ppid: 1, createdAt: 1000 }]);
  });

  it('fails closed when a positive ProcessId has an invalid ParentProcessId', async () => {
    overridePlatform('win32');
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      stdout: JSON.stringify([
        { ProcessId: 123, ParentProcessId: -1, CreationDate: new Date(1000).toISOString() },
      ]),
      stderr: '',
      error: null,
      signal: null,
      output: [],
    } as any);

    expect(listWindowsProcesses()).toBeUndefined();
  });

  it('fails closed when a positive ProcessId has an invalid CreationDate', async () => {
    overridePlatform('win32');
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({
      status: 0,
      stdout: JSON.stringify([
        { ProcessId: 123, ParentProcessId: 1, CreationDate: 'not-a-date' },
      ]),
      stderr: '',
      error: null,
      signal: null,
      output: [],
    } as any);

    expect(listWindowsProcesses()).toBeUndefined();
  });

  it('uses the SystemRoot-based PowerShell absolute path', async () => {
    overridePlatform('win32');
    const systemRoot = 'C:\\Windows';
    process.env.SystemRoot = systemRoot;
    const childProcess = await import('node:child_process');
    vi.mocked(childProcess.spawnSync).mockReturnValue({ status: 0, stdout: '[]', stderr: '', error: null, signal: null, output: [] } as any);
    listWindowsProcesses();
    expect(vi.mocked(childProcess.spawnSync)).toHaveBeenCalled();
    expect(vi.mocked(childProcess.spawnSync).mock.calls.at(-1)?.[0]).toBe(
      join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    );
  });

  it('falls back to windir for the PowerShell absolute path', async () => {
    overridePlatform('win32');
    const windir = 'C:\\Windows';
    delete process.env.SystemRoot;
    process.env.windir = windir;
    const childProcess = await import('node:child_process');
    vi.mocked(childProcess.spawnSync).mockReturnValue({ status: 0, stdout: '[]', stderr: '', error: null, signal: null, output: [] } as any);
    listWindowsProcesses();
    expect(vi.mocked(childProcess.spawnSync).mock.calls.at(-1)?.[0]).toBe(
      join(windir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    );
  });

  it('passes the caller budget to Windows process enumeration', async () => {
    overridePlatform('win32');
    const childProcess = await import('node:child_process');
    vi.mocked(childProcess.spawnSync).mockReturnValue({ status: 0, stdout: '[]', stderr: '', error: null, signal: null, output: [] } as any);

    listWindowsProcesses(700);
    expect(vi.mocked(childProcess.spawnSync).mock.calls.at(-1)?.[2]).toMatchObject({ timeout: 700 });

    listWindowsProcesses();
    expect(vi.mocked(childProcess.spawnSync).mock.calls.at(-1)?.[2]).toMatchObject({ timeout: 5_000 });
  });

  it('gives up lock acquisition at the supplied deadline', async () => {
    const lockDirectory = join(stateDirectory, '.runtime-state-lock');
    await mkdir(lockDirectory, { recursive: true });
    await writeFile(join(lockDirectory, 'owner'), `${process.pid}\n\n`);
    const startedAt = Date.now();

    await expect(withDeepSeekRuntimeStateFileLock(stateDirectory, async () => undefined, {
      deadline: startedAt + 200,
    })).rejects.toThrow();

    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(2_000);
  }, 10_000);

  it('returns undefined when neither SystemRoot nor windir is set', () => {
    overridePlatform('win32');
    delete process.env.SystemRoot;
    delete process.env.windir;
    expect(listWindowsProcesses()).toBeUndefined();
  });

  it('does not duplicate an already-registered runtime pid in the cleanup barrier', async () => {
    overridePlatform('win32');
    const runtimePid = unusedProcessPid();
    const createdAt = 12345;
    const ownerPath = join(ownerDirectory, 'owner.json');
    await writeFile(ownerPath, JSON.stringify({
      parentPid: process.pid,
      supervisorPid: process.pid,
      runtimePid,
      runtimeCreatedAt: createdAt,
    }));
    await withDeepSeekRuntimeStateFileLock(stateDirectory, (lock) =>
      markDeepSeekCleanupBarrierLocked(stateDirectory, ownerDirectory, runtimePid));
    const barrier = JSON.parse(await readFile(join(stateDirectory, 'cleanup-blocked'), 'utf8'));
    expect(barrier.runtimePids).toEqual([runtimePid]);
    expect(barrier.runtimeCreationTimes).toEqual([createdAt]);

    const childProcess = await import('node:child_process');
    vi.mocked(childProcess.spawnSync).mockReturnValue({ status: 0, stdout: '[]', stderr: '', error: null, signal: null, output: [] } as any);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === runtimePid) {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      }
      return realKill(pid, signal);
    });

  });

  it('records the creation time of an unregistered runtime in the cleanup barrier', async () => {
    overridePlatform('win32');
    const runtimePid = unusedProcessPid();
    const createdAt = 1797976128076;

    await withDeepSeekRuntimeStateFileLock(stateDirectory, () =>
      markCleanupBarrier(stateDirectory, ownerDirectory, runtimePid, createdAt));

    const barrier = JSON.parse(await readFile(join(stateDirectory, 'cleanup-blocked'), 'utf8'));
    expect(barrier.runtimePids).toEqual([runtimePid]);
    expect(barrier.runtimeCreationTimes).toEqual([createdAt]);
  });

  it('retries Windows process enumeration before recording the lock owner creation time', async () => {
    overridePlatform('win32');
    const createdAt = 1797976128076;
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync)
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: '', error: null, signal: null, output: [] } as any)
      .mockReturnValue({
        status: 0,
        stdout: JSON.stringify([{ ProcessId: process.pid, ParentProcessId: 1, CreationDate: new Date(createdAt).toISOString() }]),
        stderr: '',
        error: null,
        signal: null,
        output: [],
      } as any);

    let ownerRecord: string | undefined;
    await withDeepSeekRuntimeStateFileLock(stateDirectory, async () => {
      ownerRecord = await readFile(join(stateDirectory, '.runtime-state-lock', 'owner'), 'utf8');
    });

    expect(ownerRecord?.split('\n')[1]).toBe(String(createdAt));
  });

  it('does not accumulate owner, receipt, or barrier records across many runtime cycles', async () => {
    overridePlatform('win32');
    const { spawnSync } = await import('node:child_process');
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: '[]', stderr: '', error: null, signal: null, output: [] } as any);
    const cleanupRoot = join(root, 'cleanup-root');
    await mkdir(cleanupRoot, { recursive: true });

    for (let index = 0; index < 5; index += 1) {
      const runtimePid = unusedProcessPid();
      const createdAt = index % 2 === 0 ? undefined : 1797976128076 + index;
      const cleanupPath = join(cleanupRoot, `takt-deepseek-cycle-${index}`);
      await mkdir(cleanupPath, { recursive: true });
      const receiptPath = join(stateDirectory, 'cleanup-receipts', `takt-deepseek-cycle-${index}.confirmed`);
      const ownerPath = join(ownerDirectory, `cycle-${index}.json`);
      await writeFile(ownerPath, JSON.stringify({
        parentPid: process.pid,
        supervisorPid: process.pid,
        runtimePid,
        ...(createdAt === undefined ? {} : { runtimeCreatedAt: createdAt }),
        cleanupPaths: [cleanupPath],
        cleanupConfirmationPath: receiptPath,
        cleanupRoot,
      }));
      await mkdir(stateDirectory, { recursive: true });
      await writeFile(join(stateDirectory, 'cleanup-blocked'), JSON.stringify({
        runtimePids: [runtimePid],
        runtimeCreationTimes: [createdAt ?? null],
        unknownRuntime: false,
      }));

      await expect(acknowledgeDeepSeekRuntimeCleanup(stateDirectory, ownerDirectory, receiptPath)).resolves.toBe(true);
      expect(await readdir(ownerDirectory)).toEqual([]);
      expect(existsSync(join(stateDirectory, 'cleanup-blocked'))).toBe(false);
      expect(existsSync(receiptPath)).toBe(false);
    }
  });
});
