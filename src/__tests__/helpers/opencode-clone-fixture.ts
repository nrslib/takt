import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CloneManager } from '../../infra/task/clone.js';
import { initializeGitFixture } from './git-fixture.js';

export function initializeOpenCodeCloneRepository(repository: string): void {
  if (existsSync(join(repository, '.git'))) {
    const head = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {
      cwd: repository, encoding: 'utf8', stdio: 'pipe',
    });
    if (head.error) throw head.error;
    if (head.status === 0) return;
    if (head.status !== 1) throw new Error(`Cannot inspect fixture HEAD: ${head.stderr}`);
  }
  writeFileSync(join(repository, 'seed.txt'), 'clone fixture');
  initializeGitFixture(repository, ['seed.txt']);
}

export function createOpenCodeOwnedClone(repository: string, clone: string) {
  initializeOpenCodeCloneRepository(repository);
  const baseBranch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
    cwd: repository, encoding: 'utf8', stdio: 'pipe',
  }).trim();
  return new CloneManager().createSharedClone(repository, {
    worktree: clone, taskSlug: 'owned-clone', branch: 'takt/fixture-owned', baseBranch,
    skipProjectLocalTaktSync: true,
  });
}
