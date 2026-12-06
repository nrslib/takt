import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';
/**
 * Shared git operations for task execution
 */

import { execFileSync } from 'node:child_process';
import { createLogger } from '../../shared/utils/index.js';
import { buildSafeGitEnvironment } from './git-environment.js';
import { QUALITY_GATE_LOGS_TAKT_PATH } from './runtime-paths.js';
import {
  toLocalBranchRef,
  toPullRequestBaseRef,
  toRemoteTrackingBranchRef,
} from '../../shared/utils/gitBranchValidation.js';

const log = createLogger('git');

export const NON_FAST_FORWARD_PUSH_HINT =
  'Push rejected (non-fast-forward): remote is ahead of this branch. Sync with origin (fetch/pull or reset to remote) or recreate the worktree from the remote tip; a stale local branch as the clone source often causes this.';

export interface StageAndCommitOptions {
  allowGitHooks?: boolean;
  allowGitFilters?: boolean;
}

export function getCurrentBranch(cwd: string, env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd,
    env,
    encoding: 'utf-8',
    stdio: 'pipe',
  }).trim();
}

/**
 * Returns the short commit hash if changes were committed, undefined if no changes.
 */
export async function stageAndCommit(
  cwd: string,
  message: string,
  options: StageAndCommitOptions = {},
): Promise<string | undefined> {
  const env = await buildSafeGitEnvironment(cwd, options);

  const logPath = `.takt/${QUALITY_GATE_LOGS_TAKT_PATH}`;
  const stageOptions = { cwd, stdio: 'pipe' as const, env: { ...env, GIT_LITERAL_PATHSPECS: '0' } };
  // Ignore rules cannot protect pre-staged logs or override a local negation.
  execFileSync('git', ['reset', '--quiet', '--', `:(top,literal)${logPath}`], stageOptions);
  // A wildcard at the start keeps Git from treating an ignored .takt as an explicit add.
  const excludeLogs = `:(top,exclude,glob)[.]takt/${QUALITY_GATE_LOGS_TAKT_PATH}`;
  execFileSync('git', ['add', '-A', '--', excludeLogs, `${excludeLogs}/**`], stageOptions);

  const stagedChanges = execFileSync('git', ['diff', '--cached', '--name-only'], {
    cwd,
    stdio: 'pipe',
    encoding: 'utf-8',
    env,
  });

  if (!stagedChanges.trim()) {
    return undefined;
  }

  const commitArgs = options.allowGitHooks
    ? ['commit', '-m', message]
    : ['commit', '--no-verify', '-m', message];

  execFileSync('git', commitArgs, { cwd, stdio: 'pipe', env });

  return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd,
    stdio: 'pipe',
    encoding: 'utf-8',
    env,
  }).trim();
}

/**
 * Fetches and checks out a branch from origin. Throws on failure.
 */
export function checkoutBranch(cwd: string, branch: string): void {
  log.info('Checking out branch from origin', { branch });
  execFileSync('git', [
    'fetch',
    '--force',
    'origin',
    `${toLocalBranchRef(branch)}:${toRemoteTrackingBranchRef(branch)}`,
  ], { cwd, env: buildChildProcessEnv(), stdio: 'pipe' });
  execFileSync('git', ['checkout', '-B', branch, toRemoteTrackingBranchRef(branch)], {
    cwd,
    env: buildChildProcessEnv(),
    stdio: 'pipe',
  });
}

export function materializePullRequestBase(
  projectCwd: string,
  targetCwd: string,
  baseBranch: string,
): string {
  const baseRef = toPullRequestBaseRef(baseBranch);
  const remoteTrackingRef = toRemoteTrackingBranchRef(baseBranch);
  execFileSync('git', [
    'fetch',
    '--force',
    'origin',
    `${toLocalBranchRef(baseBranch)}:${remoteTrackingRef}`,
  ], { cwd: projectCwd, env: buildChildProcessEnv(), stdio: 'pipe' });

  if (projectCwd === targetCwd) {
    execFileSync('git', ['update-ref', baseRef, remoteTrackingRef], {
      cwd: targetCwd,
      stdio: 'pipe',
    });
  } else {
    execFileSync('git', [
      'fetch',
      '--force',
      '--no-write-fetch-head',
      projectCwd,
      `${remoteTrackingRef}:${baseRef}`,
    ], { cwd: targetCwd, stdio: 'pipe' });
  }
  return baseRef;
}

function throwPushFailureWithStderr(err: unknown, extraHint: string): never {
  const stderr = ((err as { stderr?: Buffer }).stderr ?? Buffer.alloc(0)).toString();
  const base = err instanceof Error ? err.message : String(err);
  if (stderr && /non-fast-forward/i.test(stderr)) {
    throw new Error(
      `${base}\n${stderr.trim()}\n${extraHint}`,
    );
  }
  throw err;
}

/**
 * Throws on failure.
 */
export function pushBranch(cwd: string, branch: string): void {
  log.info('Pushing branch to origin', { branch });
  pushBranchToRemote(cwd, 'origin', branch);
}

function pushBranchToRemote(cwd: string, remote: string, branch: string): void {
  log.info('Pushing branch', { branch, remote });
  try {
    execFileSync('git', ['push', remote, branch], {
      cwd,
      stdio: 'pipe',
      env: {
        ...buildChildProcessEnv(),
        GIT_TERMINAL_PROMPT: '0',
        // An empty value also prevents fallback to core.askPass or SSH_ASKPASS.
        GIT_ASKPASS: '',
        GCM_INTERACTIVE: '0',
      },
    });
  } catch (err) {
    throwPushFailureWithStderr(err, NON_FAST_FORWARD_PUSH_HINT);
  }
}

function resolvePublicationRemote(cwd: string): string | undefined {
  const output = execFileSync('git', ['remote'], {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
  }).trim();
  const remotes = output.length > 0 ? output.split(/\r?\n/).filter((remote) => remote.length > 0) : [];

  if (remotes.length === 0) {
    return undefined;
  }
  if (remotes.includes('origin')) {
    return 'origin';
  }
  if (remotes.length === 1) {
    return remotes[0];
  }
  throw new Error(`Cannot determine publication remote: multiple remotes configured (${remotes.join(', ')}).`);
}

export function publishTaskBranch(cloneCwd: string, projectCwd: string, branch: string): void {
  const remote = resolvePublicationRemote(cloneCwd);
  if (remote !== undefined) {
    pushBranchToRemote(cloneCwd, remote, branch);
    return;
  }

  execFileSync('git', ['fetch', cloneCwd, `${branch}:${branch}`], {
    cwd: projectCwd,
    stdio: 'pipe',
  });
  pushBranch(projectCwd, branch);
}

export function materializeCloneHeadToRootBranch(cloneCwd: string, rootCwd: string, branch: string): void {
  log.info('Materializing clone HEAD to root branch', { cloneCwd, rootCwd, branch });
  execFileSync('git', ['fetch', cloneCwd, `HEAD:refs/heads/${branch}`], {
    cwd: rootCwd,
    stdio: 'pipe',
  });
}

/**
 * Relay push: fetches clone HEAD into a temporary ref in the root repo,
 * pushes that ref to origin, then cleans up the temp ref (always, even on failure).
 *
 * This avoids the unsafe `git push <projectDir> HEAD` pattern which can push
 * to a checked-out branch and cause data loss.
 */
export function pushHeadToOriginBranch(cwd: string, branch: string): void {
  log.info('Pushing HEAD to origin branch', { branch });
  pushBranchToRemote(cwd, 'origin', `HEAD:refs/heads/${branch}`);
}

export function relayPushCloneToOrigin(cloneCwd: string, rootCwd: string, branch: string): void {
  const tempRef = `refs/takt-relay/${branch}`;
  log.info('Relay push: fetching clone HEAD', { cloneCwd, rootCwd, tempRef });
  try {
    execFileSync('git', ['fetch', cloneCwd, `HEAD:${tempRef}`], { cwd: rootCwd, stdio: 'pipe' });
    log.info('Relay push: pushing to origin', { rootCwd, branch });
    pushBranchToRemote(rootCwd, 'origin', `${tempRef}:refs/heads/${branch}`);
    log.info('Relay push: succeeded', { rootCwd, branch });
  } finally {
    try {
      execFileSync('git', ['update-ref', '-d', tempRef], { cwd: rootCwd, stdio: 'pipe' });
      log.debug('Relay push: temp ref cleaned up', { tempRef });
    } catch {
      // eslint-disable-next-line takt/catch-log-includes-error -- The git error can contain the source repository path or credentials, so it is deliberately not logged
      log.debug('Relay push: temp ref cleanup failed (non-fatal)', { tempRef });
    }
  }
}
