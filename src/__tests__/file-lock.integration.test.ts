import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    unlinkSync: vi.fn(actual.unlinkSync),
  };
});
vi.mock('../infra/task/process.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/task/process.js')>(),
  getSelfProcessIdentity: vi.fn(),
  getProcessIdentity: vi.fn(),
  isProcessAlive: vi.fn(),
}));

import { withFileLock } from '../infra/fs/file-lock.js';
import { getProcessIdentity, getSelfProcessIdentity, isProcessAlive } from '../infra/task/process.js';

const identity = { startTime: 'darwin-start-v2:1791244800' };
const selfContent = JSON.stringify({ pid: process.pid, processIdentity: identity });
const deadOwnerPid = 4101;
const liveOwnerPid = 4102;
const deadOwnerContent = JSON.stringify({ pid: deadOwnerPid, processIdentity: identity });
const liveOwnerContent = JSON.stringify({ pid: liveOwnerPid, processIdentity: identity });

let actualFs: typeof import('node:fs');
let directory: string;

beforeEach(async () => {
  actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
  directory = actualFs.mkdtempSync(resolve(tmpdir(), 'takt-lock-it-'));
  vi.resetAllMocks();
  vi.mocked(fs.openSync).mockImplementation(actualFs.openSync);
  vi.mocked(fs.unlinkSync).mockImplementation(actualFs.unlinkSync);
  vi.mocked(getSelfProcessIdentity).mockReturnValue(identity);
  vi.mocked(getProcessIdentity).mockReturnValue(identity);
  vi.mocked(isProcessAlive).mockImplementation((pid) => pid === liveOwnerPid || pid === process.pid);
});

afterEach(() => {
  actualFs.rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('withFileLock (real filesystem)', () => {
  it.each([identity, undefined])('preserves a live candidate when the inspected identity is %j', (inspected) => {
    const canonical = resolve(directory, 'task.lock');
    const candidate = `${canonical}.${liveOwnerPid}.11111111-2222-4333-8444-555555555555.tmp`;
    actualFs.writeFileSync(candidate, liveOwnerContent);
    vi.mocked(getProcessIdentity).mockReturnValue(inspected);

    expect(withFileLock(canonical, () => 123)).toBe(123);

    expect(actualFs.readFileSync(candidate, 'utf8')).toBe(liveOwnerContent);
    expect(actualFs.existsSync(canonical)).toBe(false);
  });

  it('preserves the result when the action moves the parent directory before cleanup', () => {
    const canonical = resolve(directory, 'task.lock');
    const moved = `${directory}-moved`;

    expect(withFileLock(canonical, () => {
      actualFs.renameSync(directory, moved);
      directory = moved;
      return 123;
    })).toBe(123);

    expect(actualFs.existsSync(canonical)).toBe(false);
    expect(actualFs.readFileSync(resolve(moved, 'task.lock'), 'utf8')).toBe(selfContent);
  });

  it('reclaims a dead publisher hard link and dead orphan temporary file while preserving live candidates', () => {
    const canonical = resolve(directory, 'task.lock');
    const linkedTemporary = `${canonical}.${deadOwnerPid}.a2f79998-9f09-4e0e-8f9e-3ee1491fcb88.tmp`;
    const deadOrphan = `${canonical}.${deadOwnerPid}.9a21cabb-0014-46d5-b22f-a7603c083820.tmp`;
    const liveCandidate = `${canonical}.${liveOwnerPid}.c4f21234-1234-4abc-9def-0123456789ab.tmp`;
    const unrelatedFile = resolve(directory, 'notes.txt');

    actualFs.writeFileSync(linkedTemporary, deadOwnerContent);
    actualFs.linkSync(linkedTemporary, canonical);
    actualFs.writeFileSync(deadOrphan, deadOwnerContent);
    actualFs.writeFileSync(liveCandidate, liveOwnerContent);
    actualFs.writeFileSync(unrelatedFile, 'keep');

    vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
      if (flags === 'wx' && (actualFs.existsSync(canonical) || actualFs.existsSync(linkedTemporary))) {
        throw Object.assign(new Error('no free inode'), { code: 'ENOSPC' });
      }
      return actualFs.openSync(path, flags, mode);
    });

    expect(withFileLock(canonical, () => actualFs.readFileSync(canonical, 'utf8'))).toBe(selfContent);
    expect(actualFs.readdirSync(dirname(canonical)).sort()).toEqual(
      [basename(liveCandidate), basename(unrelatedFile)].sort(),
    );
  });

  it('reclaims dead orphan temporary files when the canonical lock is absent while preserving a live candidate', () => {
    const canonical = resolve(directory, 'task.lock');
    const deadWrittenOrphan = `${canonical}.${deadOwnerPid}.11111111-2222-4333-8444-555555555555.tmp`;
    const deadPartialOrphan = `${canonical}.${deadOwnerPid}.66666666-7777-4888-8999-aaaaaaaaaaaa.tmp`;
    const liveEmptyCandidate = `${canonical}.${liveOwnerPid}.bbbbbbbb-cccc-4ddd-8eee-ffffffffffff.tmp`;

    actualFs.writeFileSync(deadWrittenOrphan, deadOwnerContent);
    actualFs.writeFileSync(deadPartialOrphan, '{');
    actualFs.writeFileSync(liveEmptyCandidate, '');

    vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
      if (flags === 'wx' && (actualFs.existsSync(deadWrittenOrphan) || actualFs.existsSync(deadPartialOrphan))) {
        throw Object.assign(new Error('no free inode'), { code: 'ENOSPC' });
      }
      return actualFs.openSync(path, flags, mode);
    });

    expect(withFileLock(canonical, () => actualFs.readFileSync(canonical, 'utf8'))).toBe(selfContent);
    expect(actualFs.readdirSync(dirname(canonical))).toEqual([basename(liveEmptyCandidate)]);
  });

  it('retries removing a leftover temporary file on release after a transient post-publish EPERM', () => {
    const canonical = resolve(directory, 'task.lock');
    let failedOnce = false;
    vi.mocked(fs.unlinkSync).mockImplementation((path) => {
      if (!failedOnce && String(path).endsWith('.tmp')) {
        failedOnce = true;
        throw Object.assign(new Error('transient eperm'), { code: 'EPERM' });
      }
      actualFs.unlinkSync(path);
    });

    expect(withFileLock(canonical, () => {
      const entries = actualFs.readdirSync(dirname(canonical));
      expect(entries.some((name) => name.endsWith('.tmp'))).toBe(true);
      return 'ok';
    })).toBe('ok');

    expect(failedOnce).toBe(true);
    expect(actualFs.readdirSync(dirname(canonical))).toEqual([]);
  });

  it('does not mask an action error when release-time temporary cleanup also fails', () => {
    const canonical = resolve(directory, 'task.lock');
    const actionError = new Error('action failed');
    let tempUnlinkAttempts = 0;

    vi.mocked(fs.unlinkSync).mockImplementation((path) => {
      if (String(path).endsWith('.tmp')) {
        tempUnlinkAttempts++;
        throw Object.assign(new Error('persistent eperm'), { code: 'EPERM' });
      }
      actualFs.unlinkSync(path);
    });

    expect(() => withFileLock(canonical, () => {
      throw actionError;
    })).toThrow(actionError);

    expect(tempUnlinkAttempts).toBe(2);
    expect(actualFs.existsSync(canonical)).toBe(false);
  });

  it('reclaims an orphan temporary file when its PID was reused by a different process identity and ignores symlinks', () => {
    const canonical = resolve(directory, 'task.lock');
    const reusedPidOrphan = `${canonical}.${liveOwnerPid}.dddddddd-eeee-4fff-8000-111111111111.tmp`;
    const symlinkTarget = resolve(directory, 'protected.txt');
    const symlinkTemp = `${canonical}.${deadOwnerPid}.22222222-3333-4444-8555-666666666666.tmp`;

    actualFs.writeFileSync(
      reusedPidOrphan,
      JSON.stringify({ pid: liveOwnerPid, processIdentity: { startTime: 'darwin-start-v2:1000000000' } }),
    );
    actualFs.writeFileSync(symlinkTarget, deadOwnerContent);
    actualFs.symlinkSync(symlinkTarget, symlinkTemp);

    vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
      if (flags === 'wx' && actualFs.existsSync(reusedPidOrphan)) {
        throw Object.assign(new Error('no free inode'), { code: 'ENOSPC' });
      }
      return actualFs.openSync(path, flags, mode);
    });

    expect(withFileLock(canonical, () => actualFs.readFileSync(canonical, 'utf8'))).toBe(selfContent);
    expect(actualFs.existsSync(reusedPidOrphan)).toBe(false);
    expect(actualFs.existsSync(symlinkTarget)).toBe(true);
    expect(actualFs.lstatSync(symlinkTemp).isSymbolicLink()).toBe(true);
  });
});
