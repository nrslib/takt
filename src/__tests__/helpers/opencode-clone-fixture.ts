import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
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

function fixtureGit(repository: string, args: string[], input?: Buffer): string {
  return execFileSync('git', [
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd: repository, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
  }).trim();
}

export function createOpenCodeStateSubmodule(repository: string): string {
  const child = join(repository, '.takt');
  fixtureGit(child, ['init', '--quiet']);
  const head = fixtureGit(child, ['commit-tree', fixtureGit(child, ['write-tree']), '-m', 'state fixture']);
  fixtureGit(child, ['update-ref', 'HEAD', head]);
  fixtureGit(repository, ['update-index', '--add', '--cacheinfo', '160000', head, '.takt']);
  fixtureGit(repository, ['update-ref', 'HEAD', fixtureGit(repository, ['commit-tree', fixtureGit(repository, ['write-tree']), '-m', 'submodule fixture'])]);
  const directory = join(repository, '.git', 'modules', 'takt');
  mkdirSync(dirname(directory), { recursive: true });
  renameSync(join(child, '.git'), directory);
  writeFileSync(join(child, '.git'), 'gitdir: ../.git/modules/takt\n');
  return child;
}

export function trackOpenCodeStateFile(repository: string, file: string, origin: 'index' | 'HEAD only'): () => void {
  const git = (args: string[], input?: Buffer) => fixtureGit(repository, args, input);
  const head = git(['rev-parse', 'HEAD']);
  const path = relative(repository, file);
  const blob = git(['hash-object', '-w', '--no-filters', '--stdin'], readFileSync(file));
  git(['update-index', '--add', '--cacheinfo', '100644', blob, path]);
  if (origin === 'HEAD only') {
    git(['update-ref', 'HEAD', git(['commit-tree', git(['write-tree']), '-m', 'checkout record'])]);
    git(['checkout-index', '-f', '--', path]);
    git(['update-index', '--force-remove', '--', path]);
  }
  return () => { git(['update-ref', 'HEAD', head]); git(['read-tree', head]); };
}
