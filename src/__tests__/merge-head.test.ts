import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isSameMergeHead, mergeFailureCreatedState, readMergeHead } from '../infra/task/merge-head.js';

const fs = vi.hoisted(() => ({
  openSync: vi.fn(), closeSync: vi.fn(), fstatSync: vi.fn(), lstatSync: vi.fn(), readFileSync: vi.fn(),
}));
vi.mock('node:fs', async (original) => ({ ...await original<typeof import('node:fs')>(), ...fs }));

describe('merge failure that creates a merge state', () => {
  const conflict = 'Automatic merge failed; fix conflicts and then commit the result.\n';
  const stoppedCommit = "Not committing merge; use 'git commit' to complete the merge.\n";

  it.each([
    { stdout: `CONFLICT (content): Merge conflict in code.txt\n${conflict}`, stderr: '' },
    { stdout: `${conflict}\nWhen finished, apply stashed changes with 'git stash pop'`, stderr: '' },
    { stdout: '', stderr: stoppedCommit },
  ])('recognizes a failed merge that wrote a marker (%j)', (output) => {
    expect(mergeFailureCreatedState({ status: 1, ...output })).toBe(true);
  });

  it.each([
    { status: 128, stdout: '', stderr: 'fatal: Exiting because of an unresolved conflict.\n' },
    { status: 1, stdout: 'Updating local..remote\n', stderr: 'Aborting\n' },
    { status: 128, stdout: conflict, stderr: '' },
    { status: null, stdout: conflict, stderr: '' },
    new Error('task execution aborted'),
  ])('rejects a Git start refusal, unrelated failure or incomplete exit (%j)', (error) => {
    expect(mergeFailureCreatedState(error)).toBe(false);
  });
});

describe('merge head identity', () => {
  const path = '/worktree/gitdir/MERGE_HEAD';
  const sha = 'a'.repeat(40);
  const file = { isFile: () => true, dev: 1n, ino: 2n, birthtimeNs: 3n, ctimeNs: 4n };

  beforeEach(() => {
    vi.resetAllMocks();
    fs.openSync.mockReturnValue(10);
    fs.fstatSync.mockReturnValue(file);
    fs.lstatSync.mockReturnValue(file);
    fs.readFileSync.mockReturnValue(`${sha}\n`);
  });

  it('recognizes the same merge and rejects a replacement with the same commit', () => {
    const original = readMergeHead(path)!;
    expect(isSameMergeHead(path, original)).toBe(true);

    const replacement = { ...file, ino: 5n };
    fs.fstatSync.mockReturnValue(replacement);
    fs.lstatSync.mockReturnValue(replacement);

    expect(isSameMergeHead(path, original)).toBe(false);
    expect(fs.closeSync).toHaveBeenCalledTimes(3);
  });

  it('rejects a change during capture and closes the file', () => {
    fs.lstatSync.mockReturnValue({ ...file, ctimeNs: 5n });

    expect(() => readMergeHead(path)).toThrow('MERGE_HEAD changed while being read');
    expect(fs.closeSync).toHaveBeenCalledWith(10);
  });

  it('distinguishes an absent merge head from an unreadable one', () => {
    fs.openSync.mockImplementationOnce(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
    expect(readMergeHead(path)).toBeUndefined();

    fs.openSync.mockImplementationOnce(() => { throw Object.assign(new Error('unreadable'), { code: 'EACCES' }); });
    expect(() => readMergeHead(path)).toThrow('unreadable');
    expect(fs.closeSync).not.toHaveBeenCalled();
  });
});
