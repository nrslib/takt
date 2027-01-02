import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReviewGitEnvironment } from '../../../infra/task/review-git-environment.js';

interface SourceLineRange {
  readonly start: number;
  readonly count: number;
}

export interface SourceDiffHunk {
  readonly before: SourceLineRange;
  readonly after: SourceLineRange;
}

const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu;

export function diffSourceLines(before: string, after: string): SourceDiffHunk[] {
  if (before === after) return [];

  const directory = mkdtempSync(join(tmpdir(), 'takt-check-diff-'));
  try {
    const previous = join(directory, 'base');
    writeFileSync(previous, before, { mode: 0o600 });
    // Compare the actual text inspected by the check, including any local edits on top of a PR.
    const diff = spawnSync('git', [
      'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--text', '--no-color',
      '--unified=0', '--inter-hunk-context=0', '--diff-algorithm=myers', '--no-indent-heuristic', '--', previous, '-',
    ], {
      cwd: directory,
      env: { ...buildReviewGitEnvironment(directory), GIT_DIFF_OPTS: undefined },
      input: after,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (diff.error !== undefined) throw diff.error;
    if (diff.status !== 1) throw new Error('Git could not compare the task review source');
    const hunks = [...diff.stdout.matchAll(hunkHeader)].map(([, beforeStart, beforeCount, afterStart, afterCount]) => ({
      before: { start: Number(beforeStart), count: Number(beforeCount ?? 1) },
      after: { start: Number(afterStart), count: Number(afterCount ?? 1) },
    }));
    if (hunks.length === 0) throw new Error('Git did not report line changes for the task review source');
    return hunks;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
