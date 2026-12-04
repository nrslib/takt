import * as fs from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', () => ({
  openSync: vi.fn(), closeSync: vi.fn(), fstatSync: vi.fn(), linkSync: vi.fn(),
  lstatSync: vi.fn(), readFileSync: vi.fn(), readdirSync: vi.fn(), statSync: vi.fn(),
  unlinkSync: vi.fn(), writeFileSync: vi.fn(),
}));
vi.mock('../infra/task/process.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/task/process.js')>(),
  getSelfProcessIdentity: vi.fn(), getProcessIdentity: vi.fn(), isProcessAlive: vi.fn(),
}));

import { withFileLock } from '../infra/fs/file-lock.js';
import { getProcessIdentity, getSelfProcessIdentity, isProcessAlive } from '../infra/task/process.js';

const lockPath = resolve('test.lock');
const identity = { startTime: 'darwin-start-v2:1791244800' };
const selfContent = JSON.stringify({ pid: process.pid, processIdentity: identity });
const otherContent = JSON.stringify({ pid: 4101, processIdentity: identity });
let content: string | undefined;
let stat: fs.Stats;
let temporaryContent: string | undefined;
let temporaryStat: fs.Stats;

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  content = undefined;
  temporaryContent = undefined;
  stat = { dev: 1, ino: 1, mtimeMs: Date.now() } as fs.Stats;
  vi.mocked(getSelfProcessIdentity).mockReturnValue(identity);
  vi.mocked(getProcessIdentity).mockReturnValue(identity);
  vi.mocked(isProcessAlive).mockReturnValue(true);
  vi.mocked(fs.openSync).mockImplementation((_path, flags) => {
    if (flags === 'wx') {
      temporaryContent = '';
      temporaryStat = { ...stat, ino: stat.ino + 1, mtimeMs: Date.now() } as fs.Stats;
      return 43;
    } else if (content === undefined) {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    }
    return 42;
  });
  vi.mocked(fs.fstatSync).mockImplementation((fd) => fd === 43 ? temporaryStat : stat);
  vi.mocked(fs.readFileSync).mockImplementation(() => content!);
  vi.mocked(fs.writeFileSync).mockImplementation((_fd, value) => { temporaryContent = String(value); });
  vi.mocked(fs.linkSync).mockImplementation(() => {
    if (content !== undefined) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
    content = temporaryContent;
    stat = temporaryStat;
  });
  vi.mocked(fs.unlinkSync).mockImplementation((path) => {
    if (path === lockPath) content = undefined;
    else temporaryContent = undefined;
  });
  vi.spyOn(Atomics, 'wait').mockImplementation((_array, _index, _value, timeout) => {
    vi.advanceTimersByTime(timeout!);
    return 'timed-out';
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('withFileLock', () => {
  it.each(['create', 'metadata'] as const)('notifies only acquisition errors at %s and permits reacquisition', (stage) => {
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const converted = new Error('acquisition failed', { cause: failure });
    const onAcquisitionError = vi.fn((error: unknown): never => {
      expect(error).toBe(failure);
      throw converted;
    });
    if (stage === 'create') {
      const open = vi.mocked(fs.openSync).getMockImplementation()!;
      let failuresRemaining = 2;
      vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
        if (flags === 'wx' && failuresRemaining > 0) {
          failuresRemaining--;
          throw failure;
        }
        return open(path, flags, mode);
      });
    } else {
      const fail = () => { temporaryContent = '{'; throw failure; };
      vi.mocked(fs.writeFileSync).mockImplementationOnce(fail).mockImplementationOnce(fail);
    }
    const action = vi.fn();

    expect(() => withFileLock(lockPath, action, { onAcquisitionError })).toThrow(converted);

    expect(onAcquisitionError).toHaveBeenCalledExactlyOnceWith(failure);
    expect(action).not.toHaveBeenCalled();
    expect(content).toBeUndefined();
    expect(withFileLock(lockPath, () => 'recovered')).toBe('recovered');
  });

  it.each(['owner', 'action', 'release'] as const)('does not notify acquisition failure for %s errors', (stage) => {
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const onAcquisitionError = vi.fn((_error: unknown): never => { throw new Error('unexpected conversion'); });
    if (stage === 'owner') {
      vi.mocked(getSelfProcessIdentity).mockImplementationOnce(() => { throw failure; });
    } else if (stage === 'release') {
      vi.mocked(fs.unlinkSync).mockImplementation((path) => { if (path === lockPath) throw failure; });
    }
    const action = vi.fn(() => {
      if (stage === 'action') throw failure;
    });

    expect(() => withFileLock(lockPath, action, { onAcquisitionError })).toThrow(failure);

    expect(onAcquisitionError).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledTimes(stage === 'owner' ? 0 : 1);
  });

  it('preserves native acquisition ENOSPC when no handler is supplied', () => {
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const open = vi.mocked(fs.openSync).getMockImplementation()!;
    vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
      if (flags === 'wx') throw failure;
      return open(path, flags, mode);
    });
    expect(() => withFileLock(lockPath, vi.fn())).toThrow(failure);
  });

  it('writes the process identity with exclusive creation, returns the result, and releases', () => {
    expect(withFileLock(lockPath, () => {
      expect(content).toBe(selfContent);
      expect(fs.closeSync).toHaveBeenCalledWith(43);
      return 123;
    })).toBe(123);
    const temporaryPath = vi.mocked(fs.openSync).mock.calls[0]![0];
    expect(temporaryPath).not.toBe(lockPath);
    expect(fs.openSync).toHaveBeenCalledWith(temporaryPath, 'wx', 0o600);
    expect(fs.linkSync).toHaveBeenCalledWith(temporaryPath, lockPath);
    expect(vi.mocked(fs.writeFileSync).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(fs.closeSync).mock.invocationCallOrder[0]!);
    expect(vi.mocked(fs.closeSync).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(fs.linkSync).mock.invocationCallOrder[0]!);
    expect(content).toBeUndefined();
    expect(temporaryContent).toBeUndefined();
  });

  it('does not publish the lock path before writing the owner record', () => {
    let lockContentDuringWrite: string | undefined = 'unobserved';
    const baseWrite = vi.mocked(fs.writeFileSync).getMockImplementation()!;
    vi.mocked(fs.writeFileSync).mockImplementationOnce((fd, value, ...rest) => {
      lockContentDuringWrite = content;
      return baseWrite(fd, value, ...rest);
    });

    expect(withFileLock(lockPath, () => content)).toBe(selfContent);
    expect(lockContentDuringWrite).toBeUndefined();
  });

  it('releases its own lock when closing the write handle changes the mtime', () => {
    vi.mocked(fs.closeSync).mockImplementationOnce(() => {
      temporaryStat = { ...temporaryStat, mtimeMs: temporaryStat.mtimeMs + 1_000 } as fs.Stats;
    });

    withFileLock(lockPath, () => {
      expect(fs.closeSync).toHaveBeenCalledWith(43);
      expect(stat.mtimeMs).toBe(101_000);
      expect(content).toBe(selfContent);
    });

    expect(content).toBeUndefined();
    expect(withFileLock(lockPath, () => 'next')).toBe('next');
  });

  it('waits for another holder to release before running the action', () => {
    content = otherContent;
    vi.spyOn(Atomics, 'wait').mockImplementation(() => {
      content = undefined;
      vi.advanceTimersByTime(25);
      return 'timed-out';
    });
    const action = vi.fn(() => {
      expect(content).toBe(selfContent);
      return 'acquired';
    });
    expect(withFileLock(lockPath, action)).toBe('acquired');
    expect(isProcessAlive).toHaveBeenCalledWith(4101);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('recovers a dead owner without waiting for the mtime threshold', () => {
    content = otherContent;
    vi.mocked(isProcessAlive).mockReturnValue(false);
    expect(withFileLock(lockPath, () => content)).toBe(selfContent);
    expect(vi.mocked(fs.unlinkSync).mock.calls.filter(([path]) => path === lockPath)).toHaveLength(2);
  });

  it.each(['ENOSPC', 'EDQUOT'])('recovers a dead owner when candidate creation fails with %s', (code) => {
    content = otherContent;
    vi.mocked(isProcessAlive).mockReturnValue(false);
    const open = vi.mocked(fs.openSync).getMockImplementation()!;
    vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
      if (flags === 'wx' && content !== undefined) {
        throw Object.assign(new Error('no free inode'), { code });
      }
      return open(path, flags, mode);
    });

    expect(withFileLock(lockPath, () => content)).toBe(selfContent);
    expect(content).toBeUndefined();
  });

  it('reclaims the dead publisher’s temporary hard link without removing a different inode', async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const { tmpdir } = await import('node:os');
    const directory = actual.mkdtempSync(resolve(tmpdir(), 'takt-lock-link-'));
    const canonical = resolve(directory, 'task.lock');
    const temporary = `${canonical}.4101.a2f79998-9f09-4e0e-8f9e-3ee1491fcb88.tmp`;
    const unrelated = `${canonical}.4101.9a21cabb-0014-46d5-b22f-a7603c083820.tmp`;
    try {
      actual.writeFileSync(temporary, otherContent);
      actual.linkSync(temporary, canonical);
      actual.writeFileSync(unrelated, otherContent);
      vi.mocked(isProcessAlive).mockReturnValue(false);
      vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
        if (flags === 'wx' && (actual.existsSync(canonical) || actual.existsSync(temporary))) {
          throw Object.assign(new Error('no free inode'), { code: 'ENOSPC' });
        }
        return actual.openSync(path, flags, mode);
      });
      vi.mocked(fs.closeSync).mockImplementation(actual.closeSync);
      vi.mocked(fs.fstatSync).mockImplementation(actual.fstatSync);
      vi.mocked(fs.linkSync).mockImplementation(actual.linkSync);
      vi.mocked(fs.lstatSync).mockImplementation(actual.lstatSync);
      vi.mocked(fs.readFileSync).mockImplementation(actual.readFileSync);
      vi.mocked(fs.readdirSync).mockImplementation(actual.readdirSync);
      vi.mocked(fs.unlinkSync).mockImplementation(actual.unlinkSync);
      vi.mocked(fs.writeFileSync).mockImplementation(actual.writeFileSync);

      expect(withFileLock(canonical, () => actual.readFileSync(canonical, 'utf8'))).toBe(selfContent);
      expect(actual.readdirSync(dirname(canonical))).toEqual([basename(unrelated)]);
    } finally {
      actual.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['open', 'write'] as const)('waits for a live owner to free capacity at %s', (stage) => {
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    content = otherContent;
    const open = vi.mocked(fs.openSync).getMockImplementation()!;
    const write = vi.mocked(fs.writeFileSync).getMockImplementation()!;
    vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
      if (stage === 'open' && flags === 'wx' && content === otherContent) throw failure;
      return open(path, flags, mode);
    });
    vi.mocked(fs.writeFileSync).mockImplementation((fd, value, ...rest) => {
      if (stage === 'write' && content === otherContent) throw failure;
      return write(fd, value, ...rest);
    });
    const releaseAt = Date.now() + 100;
    vi.mocked(Atomics.wait).mockImplementation((_array, _index, _value, timeout) => {
      vi.advanceTimersByTime(timeout!);
      if (Date.now() >= releaseAt) content = undefined;
      return 'timed-out';
    });

    expect(withFileLock(lockPath, () => content, { timeoutMs: 5_000 })).toBe(selfContent);
    expect(Date.now()).toBe(releaseAt);
    expect(content).toBeUndefined();
  });

  it.each(['open', 'write'] as const)('retries when the lock is released just after capacity runs out at %s', (stage) => {
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    content = otherContent;
    const release = () => {
      content = undefined;
      throw failure;
    };
    if (stage === 'open') vi.mocked(fs.openSync).mockImplementationOnce(release);
    else vi.mocked(fs.writeFileSync).mockImplementationOnce(release);
    const startedAt = Date.now();

    expect(withFileLock(lockPath, () => content)).toBe(selfContent);
    expect(Date.now()).toBe(startedAt + 25);
    expect(temporaryContent).toBeUndefined();
  });

  it('waits for the new owner if it replaces a stale lock during ENOSPC recovery', () => {
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const replacement = JSON.stringify({ pid: 4102, processIdentity: identity });
    content = otherContent;
    vi.mocked(isProcessAlive).mockImplementationOnce(() => {
      stat = { ...stat, ino: stat.ino + 1 } as fs.Stats;
      content = replacement;
      return false;
    });
    const open = vi.mocked(fs.openSync).getMockImplementation()!;
    vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
      if (flags === 'wx' && content !== undefined) throw failure;
      return open(path, flags, mode);
    });
    const releaseAt = Date.now() + 100;
    vi.mocked(Atomics.wait).mockImplementation((_array, _index, _value, timeout) => {
      expect(content).toBe(replacement);
      vi.advanceTimersByTime(timeout!);
      if (Date.now() >= releaseAt) content = undefined;
      return 'timed-out';
    });

    expect(withFileLock(lockPath, () => content)).toBe(selfContent);
    expect(Date.now()).toBe(releaseAt);
    expect(vi.mocked(fs.unlinkSync).mock.calls.filter(([path]) => path === lockPath)).toHaveLength(1);
  });

  it('preserves the first ENOSPC when the lock is absent and capacity stays full', () => {
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const retryFailure = Object.assign(new Error('still full'), { code: 'ENOSPC' });
    const open = vi.mocked(fs.openSync).getMockImplementation()!;
    vi.mocked(fs.openSync).mockImplementationOnce(() => { throw failure; });
    vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
      if (flags === 'wx') throw retryFailure;
      return open(path, flags, mode);
    });
    const startedAt = Date.now();
    const action = vi.fn();
    const onAcquisitionError = vi.fn((error: unknown): never => { throw error; });

    expect(() => withFileLock(lockPath, action, { timeoutMs: 15, onAcquisitionError })).toThrow(failure);
    expect(onAcquisitionError).toHaveBeenCalledExactlyOnceWith(failure);
    expect(Date.now()).toBe(startedAt + 15);
    expect(vi.mocked(fs.openSync).mock.calls.filter(([, flags]) => flags === 'wx')).toHaveLength(2);
    expect(action).not.toHaveBeenCalled();
  });

  it.each(['ENOSPC', 'EDQUOT'])('cleans up a write candidate that failed with %s before recovering a dead owner', (code) => {
    const failure = Object.assign(new Error('no free blocks'), { code });
    content = otherContent;
    const write = vi.mocked(fs.writeFileSync).getMockImplementation()!;
    vi.mocked(fs.writeFileSync).mockImplementation((fd, value, ...rest) => {
      if (content === otherContent) {
        temporaryContent = '{';
        throw failure;
      }
      expect(content).toBeUndefined();
      return write(fd, value, ...rest);
    });
    vi.mocked(isProcessAlive).mockImplementation(() => {
      expect(fs.closeSync).toHaveBeenCalledWith(43);
      expect(temporaryContent).toBeUndefined();
      return false;
    });

    expect(withFileLock(lockPath, () => content)).toBe(selfContent);
    expect(content).toBeUndefined();
    expect(temporaryContent).toBeUndefined();
  });

  it.each(['fresh invalid record', 'failed removal', 'failed cleanup', 'still full at write', 'still full at open'] as const)(
    'preserves write acquisition ENOSPC with %s', (condition) => {
      const failure = Object.assign(new Error('no free blocks'), { code: 'ENOSPC' });
      const retryFailure = Object.assign(new Error('still no capacity'), { code: 'ENOSPC' });
      const retries = condition.startsWith('still full');
      const owner = condition === 'fresh invalid record' ? '{' : otherContent;
      const replacement = JSON.stringify({ pid: 4102, processIdentity: identity });
      content = owner;
      vi.mocked(isProcessAlive).mockReturnValue(false);
      vi.mocked(fs.writeFileSync).mockImplementationOnce(() => { throw failure; });
      if (condition === 'still full at write') {
        const fail = () => { throw retryFailure; };
        vi.mocked(fs.writeFileSync).mockImplementationOnce(fail).mockImplementationOnce(fail);
      } else if (condition === 'still full at open') {
        const open = vi.mocked(fs.openSync).getMockImplementation()!;
        vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
          if (flags === 'wx' && content === undefined) {
            content = replacement;
            stat = { ...stat, ino: stat.ino + 1 } as fs.Stats;
            throw retryFailure;
          }
          return open(path, flags, mode);
        });
      } else if (condition === 'failed removal' || condition === 'failed cleanup') {
        const unlink = vi.mocked(fs.unlinkSync).getMockImplementation()!;
        vi.mocked(fs.unlinkSync).mockImplementation((path) => {
          if ((path === lockPath) === (condition === 'failed removal')) throw new Error('unlink failed');
          return unlink(path);
        });
      }
      const expected = retries ? retryFailure : failure;
      const onAcquisitionError = vi.fn((error: unknown): never => { throw error; });
      const action = vi.fn();

      expect(() => withFileLock(lockPath, action, { onAcquisitionError })).toThrow(expected);

      expect(onAcquisitionError).toHaveBeenCalledExactlyOnceWith(expected);
      expect(action).not.toHaveBeenCalled();
      expect(content).toBe(condition === 'still full at open' ? replacement : retries ? undefined : owner);
    },
  );

  it('returns link ENOSPC after recovering the dead owner during contention', () => {
    const failure = Object.assign(new Error('no room for a new directory entry'), { code: 'ENOSPC' });
    content = otherContent;
    vi.mocked(isProcessAlive).mockReturnValue(false);
    const link = vi.mocked(fs.linkSync).getMockImplementation()!;
    vi.mocked(fs.linkSync).mockImplementation((source, destination) => {
      if (content === undefined) throw failure;
      return link(source, destination);
    });
    const action = vi.fn();

    expect(() => withFileLock(lockPath, action)).toThrow(failure);

    expect(content).toBeUndefined();
    expect(temporaryContent).toBeUndefined();
    expect(action).not.toHaveBeenCalled();
  });

  it.each(['failed inspection', 'still full'] as const)(
    'preserves acquisition ENOSPC with %s', (condition) => {
      const failure = Object.assign(new Error('no free inode'), { code: 'ENOSPC' });
      content = otherContent;
      stat = { ...stat, mtimeMs: 0 } as fs.Stats;
      vi.mocked(isProcessAlive).mockReturnValue(false);
      const open = vi.mocked(fs.openSync).getMockImplementation()!;
      vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
        if (flags === 'wx') throw failure;
        if (condition === 'failed inspection') throw new Error('inspection failed');
        return open(path, flags, mode);
      });
      const onAcquisitionError = vi.fn((error: unknown): never => { throw error; });
      const action = vi.fn();

      expect(() => withFileLock(lockPath, action, { onAcquisitionError })).toThrow(failure);

      expect(onAcquisitionError).toHaveBeenCalledExactlyOnceWith(failure);
      expect(action).not.toHaveBeenCalled();
      expect(content).toBe(condition === 'still full' ? undefined : otherContent);
    },
  );

  it.each(['contended', 'disk full'] as const)('times out without deleting an old live owner when %s', (condition) => {
    content = otherContent;
    stat = { ...stat, mtimeMs: 0 } as fs.Stats;
    if (condition === 'disk full') {
      const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      const open = vi.mocked(fs.openSync).getMockImplementation()!;
      vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
        if (flags === 'wx') throw failure;
        return open(path, flags, mode);
      });
    }
    const action = vi.fn();
    expect(() => withFileLock(lockPath, action)).toThrow(/timed out waiting for lock/);
    expect(Date.now()).toBe(105_000);
    expect(content).toBe(otherContent);
    expect(action).not.toHaveBeenCalled();
    expect(fs.unlinkSync).not.toHaveBeenCalledWith(lockPath);
  });

  it('waits for an old live PID-only owner and recovers it once the owner dies', () => {
    const legacyContent = ' \t4101\n';
    content = legacyContent;
    stat = { ...stat, mtimeMs: 0 } as fs.Stats;
    const action = vi.fn();

    expect(() => withFileLock(lockPath, action, { timeoutMs: 25 })).toThrow(/timed out/);
    expect(content).toBe(legacyContent);
    expect(isProcessAlive).toHaveBeenCalledWith(4101);
    expect(fs.unlinkSync).not.toHaveBeenCalledWith(lockPath);
    expect(action).not.toHaveBeenCalled();

    vi.mocked(isProcessAlive).mockReturnValue(false);
    expect(withFileLock(lockPath, () => content)).toBe(selfContent);
    expect(content).toBeUndefined();
    expect(vi.mocked(fs.unlinkSync).mock.calls.filter(([path]) => path === lockPath)).toHaveLength(2);
  });

  it.each(['{', '0\n', JSON.stringify({ pid: 0 }), JSON.stringify({ pid: 4101, processIdentity: [] })])(
    'keeps a fresh invalid record and recovers it only after the stale threshold: %s', (invalid) => {
      content = invalid;
      const action = vi.fn();
      expect(() => withFileLock(lockPath, action, { timeoutMs: 50 })).toThrow(/timed out/);
      expect(content).toBe(invalid);
      expect(action).not.toHaveBeenCalled();
      expect(isProcessAlive).not.toHaveBeenCalled();
      stat = { ...stat, mtimeMs: Date.now() - 30_001 } as fs.Stats;
      expect(withFileLock(lockPath, () => content)).toBe(selfContent);
      expect(content).toBeUndefined();
    },
  );

  it.each(['contended', 'full at open', 'full at write'] as const)('does not remove a new holder after checking a stale snapshot when %s', (condition) => {
    content = otherContent;
    const failure = Object.assign(new Error('no free inode'), { code: 'ENOSPC' });
    if (condition === 'full at open') {
      vi.mocked(fs.openSync).mockImplementationOnce(() => { throw failure; });
    } else if (condition === 'full at write') {
      vi.mocked(fs.writeFileSync).mockImplementationOnce(() => { throw failure; });
    }
    vi.mocked(isProcessAlive).mockImplementationOnce(() => {
      stat = { ...stat, ino: stat.ino + 1 } as fs.Stats;
      content = JSON.stringify({ pid: 4102, processIdentity: identity });
      return false;
    });
    const action = vi.fn();
    expect(() => withFileLock(lockPath, action, { timeoutMs: 25 }))
      .toThrow(/timed out/);
    expect(JSON.parse(content!).pid).toBe(4102);
    expect(fs.unlinkSync).not.toHaveBeenCalledWith(lockPath);
    expect(action).not.toHaveBeenCalled();
  });

  it('keeps an unreadable fresh record and recovers it only after the stale threshold', () => {
    content = otherContent;
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw Object.assign(new Error('unreadable'), { code: 'EIO' });
    });
    const action = vi.fn();
    expect(() => withFileLock(lockPath, action, { timeoutMs: 25 })).toThrow(/timed out/);
    expect(content).toBe(otherContent);
    expect(action).not.toHaveBeenCalled();
    stat = { ...stat, mtimeMs: Date.now() - 30_001 } as fs.Stats;
    expect(withFileLock(lockPath, () => 'recovered')).toBe('recovered');
    // The new owner's readable content must be confirmed before release.
    expect(content).toBe(selfContent);
    expect(vi.mocked(fs.unlinkSync).mock.calls.filter(([path]) => path === lockPath)).toHaveLength(1);
  });

  it('releases after an action throws and permits the next acquisition', () => {
    const failure = new Error('update failed');
    expect(() => withFileLock(lockPath, () => { throw failure; })).toThrow(failure);
    expect(content).toBeUndefined();
    expect(withFileLock(lockPath, () => 'next')).toBe('next');
  });

  it('leaves a different owner untouched during release', () => {
    withFileLock(lockPath, () => { content = otherContent; });
    expect(content).toBe(otherContent);
    expect(fs.unlinkSync).not.toHaveBeenCalledWith(lockPath);
  });

  it('rejects nested acquisition of the same path without releasing the outer lock', () => {
    withFileLock(lockPath, () => {
      expect(() => withFileLock(lockPath, vi.fn())).toThrow(/reentrant lock detected/);
      expect(content).toBe(selfContent);
    });
    expect(content).toBeUndefined();
  });

  it('propagates creation errors without running the action', () => {
    const failure = Object.assign(new Error('denied'), { code: 'EACCES' });
    vi.mocked(fs.openSync).mockImplementationOnce(() => { throw failure; });
    const action = vi.fn();
    expect(() => withFileLock(lockPath, action)).toThrow(failure);
    expect(action).not.toHaveBeenCalled();
  });

  it('closes and removes a partial record if writing fails', () => {
    const failure = new Error('write failed');
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => { temporaryContent = '{'; throw failure; });
    const action = vi.fn();
    expect(() => withFileLock(lockPath, action)).toThrow(failure);
    expect(content).toBeUndefined();
    expect(temporaryContent).toBeUndefined();
    expect(fs.linkSync).not.toHaveBeenCalled();
    expect(fs.closeSync).toHaveBeenCalledWith(43);
    expect(action).not.toHaveBeenCalled();
  });

  it.each(['write', 'fstat', 'close', 'link'])(
    'preserves the acquisition error when temporary cleanup fails after %s', (operation) => {
      const failure = new Error('acquisition failed');
      const cleanupFailure = new Error('cleanup failed');
      if (operation === 'write') vi.mocked(fs.writeFileSync).mockImplementationOnce(() => { throw failure; });
      else if (operation === 'fstat') vi.mocked(fs.fstatSync).mockImplementationOnce(() => { throw failure; });
      else if (operation === 'close') vi.mocked(fs.closeSync).mockImplementationOnce(() => { throw failure; });
      else vi.mocked(fs.linkSync).mockImplementationOnce(() => { throw failure; });
      vi.mocked(fs.unlinkSync).mockImplementationOnce(() => { throw cleanupFailure; });
      const action = vi.fn();

      expect(() => withFileLock(lockPath, action)).toThrow(failure);
      expect(fs.closeSync).toHaveBeenCalledWith(43);
      expect(content).toBeUndefined();
      expect(action).not.toHaveBeenCalled();
    },
  );
});
