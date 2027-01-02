import * as fs from 'node:fs';
import { basename, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', () => ({
  openSync: vi.fn(), closeSync: vi.fn(), fstatSync: vi.fn(), linkSync: vi.fn(),
  lstatSync: vi.fn(), readFileSync: vi.fn(), opendirSync: vi.fn(), statSync: vi.fn(),
  unlinkSync: vi.fn(), writeFileSync: vi.fn(),
}));
vi.mock('../infra/task/process.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/task/process.js')>(),
  getSelfProcessIdentity: vi.fn(), getProcessIdentity: vi.fn(), isProcessAlive: vi.fn(),
}));

import { acquireFileLock, FileLockContentionError, withFileLock } from '../infra/fs/file-lock.js';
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
  vi.mocked(fs.opendirSync).mockReturnValue({ readSync: () => null, closeSync: vi.fn() } as unknown as fs.Dir);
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

describe('acquireFileLock', () => {
  it.each([1, 2])('allows another save after %i transient errors releasing a committed lock', async (failures) => {
    const signal = new AbortController().signal;
    const release = await acquireFileLock(lockPath, signal);
    const unlink = vi.mocked(fs.unlinkSync).getMockImplementation()!;
    const ioError = Object.assign(new Error('cannot release lock'), { code: 'EIO' });
    let failuresRemaining = failures;
    vi.mocked(fs.unlinkSync).mockImplementation((path) => {
      if (path === lockPath && failuresRemaining > 0) {
        failuresRemaining--;
        throw ioError;
      }
      return unlink(path);
    });

    if (failures === 1) release(true);
    else expect(() => release(true)).toThrow(ioError);

    const releaseNext = await acquireFileLock(lockPath, signal, 0);
    expect(content).toBe(selfContent);
    releaseNext();
    expect(content).toBeUndefined();
  });
});

describe('withFileLock', () => {
  function injectCapacityErrors(stage: 'open' | 'write', code: 'ENOSPC' | 'EDQUOT', shouldFail: () => boolean) {
    const failure = Object.assign(new Error('disk full before recovery'), { code });
    const retryFailure = Object.assign(new Error('disk still full'), { code });
    let failures = 0;
    const fail = () => {
      throw failures++ === 0 ? failure : retryFailure;
    };
    const open = vi.mocked(fs.openSync).getMockImplementation()!;
    const write = vi.mocked(fs.writeFileSync).getMockImplementation()!;
    vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
      if (flags === 'wx' && stage === 'open' && shouldFail()) fail();
      return open(path, flags, mode);
    });
    vi.mocked(fs.writeFileSync).mockImplementation((fd, value, ...rest) => {
      if (stage === 'write' && shouldFail()) {
        temporaryContent = '{';
        fail();
      }
      return write(fd, value, ...rest);
    });
    return failure;
  }

  describe.each([0, 128])('with %i temporary candidates', (count) => {
    function injectSlowCandidates(events: { phase: string; elapsed: number; locked: boolean }[], startedAt: number) {
      const names = Array.from({ length: count }, (_, index) =>
        `${basename(lockPath)}.4101.${index.toString(16).padStart(8, '0')}-2222-4333-8444-555555555555.tmp`);
      const candidateStat = { dev: 1, ino: 500, mtimeMs: 0, isFile: () => true } as fs.Stats;
      const startScan = () => events.push({ phase: 'scan', elapsed: Date.now() - startedAt, locked: content !== undefined });
      vi.mocked(fs.opendirSync).mockImplementation(() => {
        startScan();
        let index = 0;
        return { readSync: () => index < names.length ? { name: names[index++] } : null, closeSync: vi.fn() } as unknown as fs.Dir;
      });
      vi.mocked(fs.lstatSync).mockImplementation(() => {
        vi.advanceTimersByTime(50);
        return candidateStat;
      });
      const open = vi.mocked(fs.openSync).getMockImplementation()!;
      vi.mocked(fs.openSync).mockImplementation((path, flags, mode) =>
        flags === 'r' && String(path) !== lockPath ? 44 : open(path, flags, mode));
      vi.mocked(fs.fstatSync).mockImplementation((fd) => fd === 44 ? candidateStat : fd === 43 ? temporaryStat : stat);
      vi.mocked(fs.readFileSync).mockImplementation((fd) => fd === 44 ? otherContent : content!);
      const link = vi.mocked(fs.linkSync).getMockImplementation()!;
      vi.mocked(fs.linkSync).mockImplementation((source, destination) => {
        events.push({ phase: content === undefined ? 'publish' : 'EEXIST', elapsed: Date.now() - startedAt, locked: content !== undefined });
        return link(source, destination);
      });
      const unlink = vi.mocked(fs.unlinkSync).getMockImplementation()!;
      vi.mocked(fs.unlinkSync).mockImplementation((path) => {
        if (path === lockPath) events.push({ phase: 'release', elapsed: Date.now() - startedAt, locked: content !== undefined });
        return unlink(path);
      });
      return names.map((name) => resolve(name));
    }

    it('runs the action and releases before scanning candidates', () => {
      const startedAt = Date.now();
      const events: { phase: string; elapsed: number; locked: boolean }[] = [];
      injectSlowCandidates(events, startedAt);
      const result = withFileLock(lockPath, () => {
        events.push({ phase: 'action', elapsed: Date.now() - startedAt, locked: content !== undefined });
        return 123;
      });
      console.info(JSON.stringify({ scenario: 'owner cleanup', count, events }));
      expect(result).toBe(123);
      expect(events.find((event) => event.phase === 'action')).toMatchObject({ elapsed: 0, locked: true });
      expect(events.filter((event) => event.phase === 'scan')).toEqual([{ phase: 'scan', elapsed: 0, locked: false }]);
      expect(Date.now() - startedAt).toBe(count * 50);
      expect(content).toBeUndefined();
    });

    it('acquires within the deadline when the live owner releases during contention', () => {
      content = otherContent;
      const startedAt = Date.now();
      const events: { phase: string; elapsed: number; locked: boolean }[] = [];
      injectSlowCandidates(events, startedAt);
      const releaseOwner = () => {
        if (content === otherContent && Date.now() - startedAt >= 100) {
          content = undefined;
          events.push({ phase: 'owner release', elapsed: Date.now() - startedAt, locked: false });
        }
      };
      const lstat = vi.mocked(fs.lstatSync).getMockImplementation()!;
      vi.mocked(fs.lstatSync).mockImplementation((path, options) => {
        const result = lstat(path, options);
        releaseOwner();
        return result;
      });
      vi.mocked(Atomics.wait).mockImplementation((_array, _index, _value, timeout) => {
        vi.advanceTimersByTime(timeout!);
        releaseOwner();
        return 'timed-out';
      });
      const action = vi.fn(() => {
        events.push({ phase: 'action', elapsed: Date.now() - startedAt, locked: content !== undefined });
        return 'acquired';
      });
      let failure: unknown;
      try { expect(withFileLock(lockPath, action)).toBe('acquired'); } catch (error) { failure = error; }
      console.info(JSON.stringify({ scenario: 'waiter recovery', count, events, failed: failure !== undefined, elapsed: Date.now() - startedAt }));
      if (failure !== undefined) throw failure;
      expect(action).toHaveBeenCalledTimes(1);
      expect(events.find((event) => event.phase === 'action')).toMatchObject({ elapsed: 100, locked: true });
      expect(events.filter((event) => event.phase === 'scan')).toEqual([{ phase: 'scan', elapsed: 100, locked: false }]);
      expect(content).toBeUndefined();
    });

    describe.each(['open', 'write'] as const)('capacity errors at %s', (stage) => {
      function injectWaitingCapacityError(code: 'ENOSPC' | 'EDQUOT') {
        const startedAt = Date.now();
        const events: { phase: string; elapsed: number; locked: boolean }[] = [];
        const candidates = injectSlowCandidates(events, startedAt);
        const capacityRecords: { elapsed: number; canonical: string | undefined }[] = [];
        const closedTemporaryContents: (string | undefined)[] = [];
        vi.mocked(fs.closeSync).mockImplementation((fd) => {
          if (fd === 43) closedTemporaryContents.push(temporaryContent);
        });
        const owner = content;
        const failure = injectCapacityErrors(stage, code, () => {
          if (content !== owner) return false;
          capacityRecords.push({ elapsed: Date.now() - startedAt, canonical: content });
          events.push({ phase: `${stage} ${code}`, elapsed: Date.now() - startedAt, locked: content !== undefined });
          return true;
        });
        const onAcquisitionError = vi.fn((error: unknown): never => {
          events.push({ phase: 'acquisition error', elapsed: Date.now() - startedAt, locked: content !== undefined });
          throw error;
        });
        vi.mocked(Atomics.wait).mockImplementation((_array, _index, _value, timeout) => {
          expect(temporaryContent).toBeUndefined();
          events.push({ phase: 'wait', elapsed: Date.now() - startedAt, locked: content !== undefined });
          vi.advanceTimersByTime(timeout!);
          return 'timed-out';
        });
        return { startedAt, events, candidates, capacityRecords, closedTemporaryContents, failure, onAcquisitionError };
      }

      it.each(['ENOSPC', 'EDQUOT'] as const)('acquires after the live owner releases at 100ms despite %s', (code) => {
        content = otherContent;
        const probe = injectWaitingCapacityError(code);
        setTimeout(() => {
          expect(content).toBe(otherContent);
          content = undefined;
          probe.events.push({ phase: 'owner release', elapsed: Date.now() - probe.startedAt, locked: false });
        }, 100);
        const action = vi.fn(() => {
          probe.events.push({ phase: 'action', elapsed: Date.now() - probe.startedAt, locked: content !== undefined });
          expect(content).toBe(selfContent);
          return 123;
        });

        let failure: unknown;
        try { expect(withFileLock(lockPath, action, { onAcquisitionError: probe.onAcquisitionError })).toBe(123); } catch (error) { failure = error; }
        console.info(JSON.stringify({ scenario: 'capacity live owner release', stage, code, count, ...probe, failed: failure !== undefined }));
        if (failure !== undefined) throw failure;

        expect(action).toHaveBeenCalledOnce();
        expect(probe.onAcquisitionError).not.toHaveBeenCalled();
        expect(probe.events.find((event) => event.phase === 'action')?.elapsed).toBe(100);
        expect(probe.capacityRecords.length).toBeGreaterThan(0);
        expect(probe.capacityRecords.every((record) => record.canonical === otherContent)).toBe(true);
        if (stage === 'write') expect(probe.closedTemporaryContents).toContain('{');
        for (const candidate of probe.candidates) expect(fs.unlinkSync).not.toHaveBeenCalledWith(candidate);
        expect(temporaryContent).toBeUndefined();
        expect(content).toBeUndefined();
      });

      it.each(['ENOSPC', 'EDQUOT'] as const)('keeps the live owner and times out at 5000ms with %s', (code) => {
        content = otherContent;
        const probe = injectWaitingCapacityError(code);
        const action = vi.fn();

        expect(() => withFileLock(lockPath, action, { onAcquisitionError: probe.onAcquisitionError })).toThrow(/timed out waiting for lock/);
        console.info(JSON.stringify({ scenario: 'capacity live owner timeout', stage, code, count, ...probe, elapsed: Date.now() - probe.startedAt }));

        expect(Date.now() - probe.startedAt).toBe(5_000);
        expect(probe.onAcquisitionError).toHaveBeenCalledOnce();
        expect(probe.onAcquisitionError.mock.calls[0]?.[0]).not.toBe(probe.failure);
        expect(action).not.toHaveBeenCalled();
        expect(content).toBe(otherContent);
        expect(temporaryContent).toBeUndefined();
        expect(fs.unlinkSync).not.toHaveBeenCalledWith(lockPath);
        if (stage === 'write') expect(probe.closedTemporaryContents).toContain('{');
        for (const candidate of probe.candidates) expect(fs.unlinkSync).not.toHaveBeenCalledWith(candidate);
      });

      it.each(['ENOSPC', 'EDQUOT'] as const)('keeps the young empty lock and first %s at the 375ms deadline', (code) => {
        content = '';
        stat = { ...stat, mtimeMs: 71_000 } as fs.Stats;
        const probe = injectWaitingCapacityError(code);
        const action = vi.fn();

        expect(() => withFileLock(lockPath, action, { timeoutMs: 375, onAcquisitionError: probe.onAcquisitionError })).toThrow(probe.failure);
        console.info(JSON.stringify({ scenario: 'capacity young lock timeout', stage, code, count, ...probe, elapsed: Date.now() - probe.startedAt }));

        expect(Date.now() - probe.startedAt).toBe(375);
        expect(probe.onAcquisitionError).toHaveBeenCalledExactlyOnceWith(probe.failure);
        expect(action).not.toHaveBeenCalled();
        expect(content).toBe('');
        expect(temporaryContent).toBeUndefined();
        expect(fs.unlinkSync).not.toHaveBeenCalledWith(lockPath);
        if (stage === 'write') expect(probe.closedTemporaryContents).toContain('{');
        for (const candidate of probe.candidates) expect(fs.unlinkSync).not.toHaveBeenCalledWith(candidate);
      });
    });
  });

  it.each(['open', 'read', 'close'] as const)('keeps the action result and error when directory %s fails', (stage) => {
    const directoryFailure = Object.assign(new Error('directory unavailable'), { code: 'ENOENT' });
    const directory = {
      readSync: vi.fn(() => {
        if (stage === 'read') throw directoryFailure;
        return null;
      }),
      closeSync: vi.fn(() => { if (stage === 'close') throw directoryFailure; }),
    };
    vi.mocked(fs.opendirSync).mockImplementation(() => {
      expect(content).toBeUndefined();
      if (stage === 'open') throw directoryFailure;
      return directory as unknown as fs.Dir;
    });
    const onAcquisitionError = vi.fn((error: unknown): never => { throw error; });
    expect(withFileLock(lockPath, () => 123, { onAcquisitionError })).toBe(123);
    const actionError = new Error('action failed');
    expect(() => withFileLock(lockPath, () => { throw actionError; }, { onAcquisitionError })).toThrow(actionError);
    expect(onAcquisitionError).not.toHaveBeenCalled();
    expect(content).toBeUndefined();
    expect(fs.opendirSync).toHaveBeenCalledTimes(2);
    expect(directory.closeSync).toHaveBeenCalledTimes(stage === 'open' ? 0 : 2);
  });

  it('preserves a canonical release error without scanning while the lock is still held', () => {
    const releaseError = new Error('release failed');
    const unlink = vi.mocked(fs.unlinkSync).getMockImplementation()!;
    vi.mocked(fs.unlinkSync).mockImplementation((path) => {
      if (path === lockPath) throw releaseError;
      return unlink(path);
    });
    const onAcquisitionError = vi.fn((error: unknown): never => { throw error; });
    expect(() => withFileLock(lockPath, () => 123, { onAcquisitionError })).toThrow(releaseError);
    expect(onAcquisitionError).not.toHaveBeenCalled();
    expect(fs.opendirSync).not.toHaveBeenCalled();
    expect(content).toBe(selfContent);
  });

  it.each(['4101', JSON.stringify({ pid: 4101 })])('keeps a live candidate without querying an absent identity: %s', (body) => {
    const name = `${basename(lockPath)}.4101.11111111-2222-4333-8444-555555555555.tmp`;
    let unread = true;
    const directory = {
      readSync: vi.fn(() => {
        if (!unread) return null;
        unread = false;
        return { name };
      }),
      closeSync: vi.fn(),
    };
    vi.mocked(fs.opendirSync).mockReturnValue(directory as unknown as fs.Dir);
    const candidateStat = { dev: 1, ino: 500, mtimeMs: 0, isFile: () => true } as fs.Stats;
    vi.mocked(fs.lstatSync).mockReturnValue(candidateStat);
    const open = vi.mocked(fs.openSync).getMockImplementation()!;
    vi.mocked(fs.openSync).mockImplementation((path, flags, mode) =>
      flags === 'r' && String(path) !== lockPath ? 44 : open(path, flags, mode));
    vi.mocked(fs.fstatSync).mockImplementation((fd) => fd === 44 ? candidateStat : fd === 43 ? temporaryStat : stat);
    vi.mocked(fs.readFileSync).mockImplementation((fd) => fd === 44 ? body : content!);
    vi.mocked(getProcessIdentity).mockImplementation(() => { throw new Error('inspector unavailable'); });
    expect(withFileLock(lockPath, () => 123)).toBe(123);
    expect(isProcessAlive).toHaveBeenCalledWith(4101);
    expect(getProcessIdentity).not.toHaveBeenCalled();
    expect(fs.unlinkSync).not.toHaveBeenCalledWith(resolve(name));
    expect(directory.closeSync).toHaveBeenCalledOnce();
  });

  describe('temporary candidate process identity', () => {
    function injectCandidates(startTime: string, count: number) {
      const body = JSON.stringify({ pid: 4101, processIdentity: { startTime } });
      const candidates = new Map(Array.from({ length: count }, (_, index) => [
        `${lockPath}.4101.${index.toString(16).padStart(8, '0')}-2222-4333-8444-555555555555.tmp`, body,
      ]));
      const startedAt = Date.now();
      const events: { phase: string; elapsed: number; locked: boolean }[] = [];
      const record = (phase: string) => events.push({ phase, elapsed: Date.now() - startedAt, locked: content !== undefined });
      vi.mocked(fs.opendirSync).mockImplementation(() => {
        record('scan');
        const names = [...candidates.keys()].map((path) => basename(path));
        let index = 0;
        return { readSync: () => index < names.length ? { name: names[index++] } : null,
          closeSync: vi.fn(() => record('scan end')) } as unknown as fs.Dir;
      });
      const candidateStat = { dev: 1, ino: 500, mtimeMs: 0, isFile: () => true } as fs.Stats;
      vi.mocked(fs.lstatSync).mockImplementation((path) => candidates.has(String(path)) ? candidateStat : undefined);
      let openedCandidate: string;
      const open = vi.mocked(fs.openSync).getMockImplementation()!;
      const fstat = vi.mocked(fs.fstatSync).getMockImplementation()!;
      const read = vi.mocked(fs.readFileSync).getMockImplementation()!;
      const unlink = vi.mocked(fs.unlinkSync).getMockImplementation()!;
      vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
        if (flags === 'r' && candidates.has(String(path))) {
          openedCandidate = String(path);
          return 44;
        }
        return open(path, flags, mode);
      });
      vi.mocked(fs.fstatSync).mockImplementation((fd, options) => fd === 44 ? candidateStat : fstat(fd, options));
      vi.mocked(fs.readFileSync).mockImplementation((fd, options) => fd === 44 ? candidates.get(openedCandidate)! : read(fd, options));
      vi.mocked(fs.unlinkSync).mockImplementation((path) => {
        if (candidates.delete(String(path))) return;
        unlink(path);
        if (path === lockPath) record('release');
      });
      return { body, candidates, startedAt, events, record };
    }

    it.each([1, 128])('preserves %i live unsupported candidates without inspecting their identity', (count) => {
      const probe = injectCandidates('x', count);
      vi.mocked(getProcessIdentity).mockImplementation((pid) => {
        if (pid === 4101) {
          probe.record('inspect');
          vi.advanceTimersByTime(50);
        }
        return identity;
      });
      const action = vi.fn(() => { probe.record('action'); return 123; });

      const result = withFileLock(lockPath, action);
      probe.record('return');
      const inspections = vi.mocked(getProcessIdentity).mock.calls.filter(([pid]) => pid === 4101).length;
      console.info(JSON.stringify({ scenario: 'unsupported candidate identity', count, inspections, result, events: probe.events,
        remaining: [...probe.candidates.values()] }));

      expect(result).toBe(123);
      expect(action).toHaveBeenCalledOnce();
      expect(inspections).toBe(0);
      expect(Date.now() - probe.startedAt).toBe(0);
      expect([...probe.candidates.values()]).toEqual(Array<string>(count).fill(probe.body));
      expect(isProcessAlive).toHaveBeenCalledWith(4101);
      expect(content).toBeUndefined();
    });

    it('reclaims an unsupported candidate when its recorded PID has exited', () => {
      const probe = injectCandidates('x', 1);
      vi.mocked(isProcessAlive).mockImplementation((pid) => pid !== 4101);

      expect(withFileLock(lockPath, () => 123)).toBe(123);

      expect(probe.candidates.size).toBe(0);
      expect(getProcessIdentity).not.toHaveBeenCalledWith(4101);
      expect(content).toBeUndefined();
    });

    it.each([
      ['darwin-start-v2:1000000000', 'darwin-start-v2:1791244800'],
      ['linux-start-v3:550e8400-e29b-41d4-a716-446655440000:123450', 'linux-start-v3:550e8400-e29b-41d4-a716-446655440000:123451'],
      ['2026-10-03T14:23:40.1234567Z', '2026-10-03T14:23:41.1234567Z'],
    ])('inspects a supported candidate %s and reclaims a reused PID', (recorded, current) => {
      const probe = injectCandidates(recorded, 1);
      vi.mocked(getProcessIdentity).mockReturnValue({ startTime: current });

      expect(withFileLock(lockPath, () => 123)).toBe(123);

      expect(getProcessIdentity).toHaveBeenCalledExactlyOnceWith(4101);
      expect(probe.candidates.size).toBe(0);
      expect(content).toBeUndefined();
    });

    describe.each(['open', 'write'] as const)('capacity recovery at %s', (stage) => {
      it.each([true, false])('uses PID liveness for an unsupported orphan candidate: alive=%s', (alive) => {
        const probe = injectCandidates('x', 1);
        vi.mocked(isProcessAlive).mockImplementation((pid) => pid !== 4101 || alive);
        const failure = injectCapacityErrors(stage, 'ENOSPC', () => probe.candidates.size > 0);
        const action = vi.fn(() => 123);
        const onAcquisitionError = vi.fn((error: unknown): never => { throw error; });

        if (alive) {
          expect(() => withFileLock(lockPath, action, { onAcquisitionError })).toThrow(failure);
          expect(onAcquisitionError).toHaveBeenCalledExactlyOnceWith(failure);
          expect(action).not.toHaveBeenCalled();
          expect([...probe.candidates.values()]).toEqual([probe.body]);
        } else {
          expect(withFileLock(lockPath, action, { onAcquisitionError })).toBe(123);
          expect(action).toHaveBeenCalledOnce();
          expect(onAcquisitionError).not.toHaveBeenCalled();
          expect(probe.candidates.size).toBe(0);
        }
        expect(getProcessIdentity).not.toHaveBeenCalledWith(4101);
        expect(content).toBeUndefined();
        expect(temporaryContent).toBeUndefined();
      });

      it.each([true, false])('preserves the unsupported candidate liveness decision while reclaiming a dead canonical: alive=%s', (alive) => {
        const deadCanonical = JSON.stringify({ pid: 4102, processIdentity: identity });
        content = deadCanonical;
        const probe = injectCandidates('x', 1);
        vi.mocked(isProcessAlive).mockImplementation((pid) => pid !== 4102 && (pid !== 4101 || alive));
        injectCapacityErrors(stage, 'ENOSPC', () => content === deadCanonical);

        expect(withFileLock(lockPath, () => 123)).toBe(123);

        expect(getProcessIdentity).not.toHaveBeenCalledWith(4101);
        expect([...probe.candidates.values()]).toEqual(alive ? [probe.body] : []);
        expect(content).toBeUndefined();
        expect(temporaryContent).toBeUndefined();
      });
    });
  });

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

  describe.each(['open', 'write'] as const)('capacity recovery at %s', (stage) => {
    it('rechecks a 29-second-old empty lock within the default deadline and acquires after reclaiming it', () => {
      content = '';
      stat = { ...stat, mtimeMs: 71_000 } as fs.Stats;
      injectCapacityErrors(stage, 'ENOSPC', () => content === '');
      const startedAt = Date.now();
      const action = vi.fn(() => {
        expect(Date.now() - startedAt).toBeGreaterThan(1_000);
        expect(Date.now() - startedAt).toBeLessThanOrEqual(5_000);
        expect(content).toBe(selfContent);
        expect(temporaryContent).toBeUndefined();
        return 'acquired';
      });

      expect(withFileLock(lockPath, action)).toBe('acquired');

      expect(action).toHaveBeenCalledTimes(1);
      expect(content).toBeUndefined();
      expect(temporaryContent).toBeUndefined();
    });

    it('waits only until the deadline and preserves the first ENOSPC if the empty lock is still too young', () => {
      content = '';
      stat = { ...stat, mtimeMs: 71_000 } as fs.Stats;
      const failure = injectCapacityErrors(stage, 'ENOSPC', () => true);
      const action = vi.fn();
      const onAcquisitionError = vi.fn((error: unknown): never => { throw error; });
      const startedAt = Date.now();

      expect(() => withFileLock(lockPath, action, { timeoutMs: 375, onAcquisitionError })).toThrow(failure);

      expect(Date.now() - startedAt).toBe(375);
      expect(onAcquisitionError).toHaveBeenCalledExactlyOnceWith(failure);
      expect(content).toBe('');
      expect(temporaryContent).toBeUndefined();
      expect(action).not.toHaveBeenCalled();
      expect(fs.unlinkSync).not.toHaveBeenCalledWith(lockPath);
    });

    it('preserves the first ENOSPC if reclaiming the aged empty lock does not restore capacity', () => {
      content = '';
      stat = { ...stat, mtimeMs: 71_000 } as fs.Stats;
      const failure = injectCapacityErrors(stage, 'ENOSPC', () => true);
      const action = vi.fn();
      const onAcquisitionError = vi.fn((error: unknown): never => { throw error; });
      const startedAt = Date.now();

      expect(() => withFileLock(lockPath, action, { onAcquisitionError })).toThrow(failure);

      expect(Date.now() - startedAt).toBeGreaterThan(1_000);
      expect(Date.now() - startedAt).toBeLessThanOrEqual(5_000);
      expect(onAcquisitionError).toHaveBeenCalledExactlyOnceWith(failure);
      expect(content).toBeUndefined();
      expect(temporaryContent).toBeUndefined();
      expect(action).not.toHaveBeenCalled();
    });

    it.each(['inspection failure', 'deadline overrun after removal'] as const)(
      'preserves the first ENOSPC after waiting when recovery encounters %s', (condition) => {
        content = '';
        stat = { ...stat, mtimeMs: 71_000 } as fs.Stats;
        const failure = injectCapacityErrors(stage, 'ENOSPC', () => true);
        const action = vi.fn();
        const onAcquisitionError = vi.fn((error: unknown): never => { throw error; });
        const startedAt = Date.now();
        if (condition === 'inspection failure') {
          const open = vi.mocked(fs.openSync).getMockImplementation()!;
          vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
            if (flags === 'r' && Date.now() > startedAt) throw new Error('inspection failed');
            return open(path, flags, mode);
          });
        } else {
          vi.mocked(Atomics.wait).mockImplementation((_array, _index, _value, timeout) => {
            vi.advanceTimersByTime(content === '' ? timeout! : timeout! + 375);
            content = undefined;
            return 'timed-out';
          });
        }

        expect(() => withFileLock(lockPath, action, { timeoutMs: 375, onAcquisitionError })).toThrow(failure);

        expect(onAcquisitionError).toHaveBeenCalledExactlyOnceWith(failure);
        expect(Date.now()).toBeGreaterThan(startedAt);
        expect(action).not.toHaveBeenCalled();
        expect(temporaryContent).toBeUndefined();
      },
    );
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

  it.each(['ENOSPC', 'EDQUOT'] as const)('returns contention without waiting on a young existing lock after %s', (code) => {
    content = '';
    injectCapacityErrors('open', code, () => true);
    const action = vi.fn();
    expect(() => withFileLock(lockPath, action, { failIfLocked: true })).toThrow(FileLockContentionError);
    expect(Atomics.wait).not.toHaveBeenCalled();
    expect(content).toBe('');
    expect(action).not.toHaveBeenCalled();
  });

  it.each(['ENOSPC', 'EDQUOT'] as const)('preserves %s when failIfLocked finds no owner', (code) => {
    const failure = injectCapacityErrors('open', code, () => true);
    const action = vi.fn();
    expect(() => withFileLock(lockPath, action, { failIfLocked: true })).toThrow(failure);
    expect(vi.mocked(fs.openSync).mock.calls.filter(([, flags]) => flags === 'wx')).toHaveLength(2);
    expect(action).not.toHaveBeenCalled();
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

  it('returns the saved result and reports release failure after a retry', () => {
    const releaseError = Object.assign(new Error('cannot release lock'), { code: 'EIO' });
    const reportReleaseFailure = vi.fn();
    const action = vi.fn(() => 'saved');
    const unlink = vi.mocked(fs.unlinkSync).getMockImplementation()!;
    let remainingFailures = 2;
    vi.mocked(fs.unlinkSync).mockImplementation((path) => {
      if (path === lockPath && remainingFailures-- > 0) throw releaseError;
      unlink(path);
    });

    expect(withFileLock(lockPath, action, { reportReleaseFailure })).toBe('saved');
    expect(action).toHaveBeenCalledOnce();
    expect(reportReleaseFailure).toHaveBeenCalledExactlyOnceWith(releaseError);
    expect(withFileLock(lockPath, () => 'next')).toBe('next');
    expect(content).toBeUndefined();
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

  it('retries removing the temporary file on release when post-publish unlink fails with EPERM', () => {
    const baseUnlink = vi.mocked(fs.unlinkSync).getMockImplementation()!;
    let failedPostPublish = false;
    vi.mocked(fs.unlinkSync).mockImplementation((path) => {
      if (!failedPostPublish && path !== lockPath) {
        failedPostPublish = true;
        throw Object.assign(new Error('transient eperm'), { code: 'EPERM' });
      }
      return baseUnlink(path);
    });

    expect(withFileLock(lockPath, () => {
      expect(temporaryContent).toBe(selfContent);
      return 'acquired';
    })).toBe('acquired');

    const temporaryPath = vi.mocked(fs.openSync).mock.calls[0]![0];
    expect(vi.mocked(fs.unlinkSync).mock.calls.filter(([path]) => path === temporaryPath)).toHaveLength(2);
    expect(temporaryContent).toBeUndefined();
    expect(content).toBeUndefined();
  });

  it('does not mask an action error when release-time temporary unlink fails', () => {
    const actionError = new Error('action failed');
    const baseUnlink = vi.mocked(fs.unlinkSync).getMockImplementation()!;
    vi.mocked(fs.unlinkSync).mockImplementation((path) => {
      if (path !== lockPath) {
        throw Object.assign(new Error('persistent eperm'), { code: 'EPERM' });
      }
      return baseUnlink(path);
    });

    expect(() => withFileLock(lockPath, () => {
      throw actionError;
    })).toThrow(actionError);

    const temporaryPath = vi.mocked(fs.openSync).mock.calls[0]![0];
    expect(vi.mocked(fs.unlinkSync).mock.calls.filter(([path]) => path === temporaryPath)).toHaveLength(2);
    expect(content).toBeUndefined();
  });
});
