import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type BigIntStats } from 'node:fs';

export interface MergeHead {
  readonly sha: string;
  readonly file: BigIntStats;
}

export function mergeFailureCreatedState(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error) || error.status !== 1) return false;

  // Git can return 1 before creating a merge state, for example on a failed fast-forward.
  return ('stdout' in error && typeof error.stdout === 'string'
    && /(?:^|\n)Automatic merge failed; fix conflicts and then commit the result\.$/u.test(error.stdout.trimEnd()))
    || ('stderr' in error && typeof error.stderr === 'string'
      && /(?:^|\n)Not committing merge; use 'git commit' to complete the merge\.$/u.test(error.stderr.trimEnd()));
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino
    && left.birthtimeNs === right.birthtimeNs && left.ctimeNs === right.ctimeNs;
}

export function readMergeHead(path: string): MergeHead | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    const file = fstatSync(fd, { bigint: true });
    if (!file.isFile()) throw new Error('MERGE_HEAD is not a regular file');
    const sha = readFileSync(fd, 'utf8').trim();
    if (!sameFile(file, lstatSync(path, { bigint: true }))) {
      throw new Error('MERGE_HEAD changed while being read');
    }
    return { sha, file };
  } catch (error) {
    if (fd === undefined && error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function isSameMergeHead(path: string, expected: MergeHead): boolean {
  const current = readMergeHead(path);
  return current !== undefined && current.sha === expected.sha && sameFile(current.file, expected.file);
}
