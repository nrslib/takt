import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { createLogger, getErrorMessage, guardChildProcessStreams } from '../../shared/utils/index.js';
import {
  toLocalBranchRef,
  toPullRequestBaseRef,
  toRemoteTrackingBranchRef,
} from '../../shared/utils/gitBranchValidation.js';
import { loadProjectConfig } from '../config/index.js';
import { isTaskAbortError, TASK_EXECUTION_ABORTED_MESSAGE } from './clone-errors.js';
import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';
import { executionEnvironment } from '../../shared/utils/execution-env.js';
import { GITHUB_ACCOUNT_GIT_CONFIG } from '../../shared/utils/github-account-git.js';
import { GIT_TRACE2_DISABLED } from './git-environment-settings.js';

const log = createLogger('clone');
const CLONE_FAILED_MESSAGE = 'Git clone failed';
// Dissociation closes the graph before checkout can lazy-load commit trees on affected Git versions.
const REFERENCE_CLONE_ARGS = ['-c', 'core.commitGraph=false', 'clone'] as const;
export const REMOTE_BRANCH_FETCH_FAILED_MESSAGE = 'Git remote branch fetch failed';
// LC_ALL=C keeps Git's stderr in English, because isShallowReferenceError() matches on the message text.
const ISOLATED_GIT_ENV = {
  LC_ALL: 'C',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.logAllRefUpdates',
  GIT_CONFIG_VALUE_0: 'false',
} as const;

export function resolveCloneSubmoduleOptions(projectDir: string): {
  args: string[];
  updateArgs: string[];
  activePaths: string[];
  label: string;
  targets: string;
} {
  const config = loadProjectConfig(projectDir);
  const resolvedSubmodules = config.submodules ?? (config.withSubmodules === true ? 'all' : undefined);

  if (resolvedSubmodules === 'all') {
    return {
      args: ['--recurse-submodules'],
      updateArgs: ['--init', '--recursive'],
      activePaths: ['.'],
      label: 'with submodule',
      targets: 'all',
    };
  }

  if (Array.isArray(resolvedSubmodules) && resolvedSubmodules.length > 0) {
    return {
      args: resolvedSubmodules.map((submodulePath) => `--recurse-submodules=${submodulePath}`),
      updateArgs: ['--init', '--recursive', '--', ...resolvedSubmodules],
      activePaths: resolvedSubmodules,
      label: 'with submodule',
      targets: resolvedSubmodules.join(', '),
    };
  }

  return {
    args: [],
    updateArgs: [],
    activePaths: [],
    label: 'without submodule',
    targets: 'none',
  };
}

function isLinkedWorktree(projectDir: string): boolean {
  try {
    return fs.statSync(path.join(projectDir, '.git')).isFile();
  } catch {
    return false;
  }
}

function getExecErrorStderr(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('stderr' in error)) {
    return '';
  }

  const stderr = (error as { stderr?: unknown }).stderr;
  if (Buffer.isBuffer(stderr)) {
    return stderr.toString();
  }
  if (typeof stderr === 'string') {
    return stderr;
  }
  return '';
}

// Git quotes the reference path into the message ("reference repository '<path>' is shallow");
// the unquoted wording is kept for output that omits the path. The quoted path may itself contain
// newlines. The match is anchored to a `fatal:` line; a destination that already holds files is
// protected separately (see destinationHasContent), so a look-alike never causes a deletion.
const SHALLOW_REFERENCE_PATTERN = /^fatal: reference repository (?:'[\s\S]*?' )?is shallow\s*$/m;

export function isShallowReferenceError(message: string): boolean {
  return SHALLOW_REFERENCE_PATTERN.test(message);
}

function cloneFailedError(error: unknown, attempt: 'reference' | 'direct'): Error {
  const stderr = getExecErrorStderr(error) || getErrorMessage(error);
  const reason = stderr.includes('failed to copy file to ')
    ? 'object-copy-failed'
    : 'other';
  log.error('Git clone failed', { attempt, reason });
  return new Error(CLONE_FAILED_MESSAGE);
}

function isolatedGitEnv(): NodeJS.ProcessEnv {
  const snapshot = executionEnvironment({});
  const env: NodeJS.ProcessEnv = {
    ...buildChildProcessEnv(process.env, { executionEnvironmentSnapshot: snapshot }),
    ...ISOLATED_GIT_ENV,
  };
  if (snapshot.GH_TOKEN !== undefined) {
    env.GIT_CONFIG_COUNT = String(1 + GITHUB_ACCOUNT_GIT_CONFIG.length);
    GITHUB_ACCOUNT_GIT_CONFIG.forEach(([key, value], offset) => {
      env[`GIT_CONFIG_KEY_${offset + 1}`] = key;
      env[`GIT_CONFIG_VALUE_${offset + 1}`] = value;
    });
  }
  return env;
}

function runIsolatedGitCommandSync(gitCwd: string, args: string[]): Buffer {
  return execFileSync('git', args, {
    cwd: gitCwd,
    stdio: 'pipe',
    env: isolatedGitEnv(),
  });
}

function runIsolatedGitCommandAbortable(
  gitCwd: string,
  args: string[],
  abortSignal?: AbortSignal,
  options?: { disableTrace2?: true },
): Promise<{ stdout: string; stderr: string }> {
  const env = isolatedGitEnv();
  if (options?.disableTrace2 === true) Object.assign(env, GIT_TRACE2_DISABLED);
  return runGitCommandAbortable(gitCwd, args, abortSignal, env);
}

// A destination that already holds files was not created by this clone attempt, so a failed attempt
// must never clean it up, whatever its error message says (a path may even contain newlines).
function destinationHasContent(clonePath: string): boolean {
  try {
    return fs.readdirSync(clonePath).length > 0;
  } catch (error) {
    // Only a missing destination is known to be ours to create. Anything else (an existing regular file
    // gives ENOTDIR, an unreadable directory EACCES) means something is there, so it is not cleaned up.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function cleanupPartialClone(clonePath: string): void {
  try {
    fs.rmSync(clonePath, { recursive: true, force: true });
  } catch (err) {
    log.debug('Failed to cleanup partial clone before retry', { error: getErrorMessage(err) });
  }
}

function throwIfTaskAborted(abortSignal?: AbortSignal): void {
  if (abortSignal?.aborted) {
    throw new Error(TASK_EXECUTION_ABORTED_MESSAGE);
  }
}

function detachHeadIfBranchCheckedOut(clonePath: string, branch: string, abortSignal?: AbortSignal): void {
  throwIfTaskAborted(abortSignal);

  let currentBranch: string;
  try {
    currentBranch = execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      cwd: clonePath,
      stdio: 'pipe',
    }).toString().trim();
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 1) {
      return; // HEAD is detached
    }
    throw err;
  }

  throwIfTaskAborted(abortSignal);

  if (currentBranch === branch) {
    execFileSync('git', ['checkout', '--detach'], {
      cwd: clonePath,
      stdio: 'pipe',
    });
  }
}

export function fetchRemoteBranchIntoIsolatedClone(projectDir: string, clonePath: string, branch: string): void {
  detachHeadIfBranchCheckedOut(clonePath, branch);
  try {
    runIsolatedGitCommandSync(clonePath, [
      'fetch',
      '--force',
      '--no-write-fetch-head',
      projectDir,
      `${toRemoteTrackingBranchRef(branch)}:${toLocalBranchRef(branch)}`,
    ]);
  } catch {
    throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
  }
}

export async function fetchRemoteBranchIntoIsolatedCloneAbortable(
  projectDir: string,
  clonePath: string,
  branch: string,
  abortSignal?: AbortSignal,
): Promise<void> {
  detachHeadIfBranchCheckedOut(clonePath, branch, abortSignal);
  try {
    await runIsolatedGitCommandAbortable(clonePath, [
      'fetch',
      '--force',
      '--no-write-fetch-head',
      projectDir,
      `${toRemoteTrackingBranchRef(branch)}:${toLocalBranchRef(branch)}`,
    ], abortSignal);
  } catch (err) {
    if (isTaskAbortError(err)) {
      throw err;
    }
    throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
  }
}

export function fetchCommitIntoIsolatedClone(projectDir: string, clonePath: string, commit: string): void {
  try {
    runIsolatedGitCommandSync(clonePath, [
      'fetch',
      '--no-write-fetch-head',
      projectDir,
      commit,
    ]);
  } catch {
    throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
  }
}

export async function fetchCommitIntoIsolatedCloneAbortable(
  projectDir: string,
  clonePath: string,
  commit: string,
  abortSignal?: AbortSignal,
  options?: { disableTrace2?: true; recurseSubmodules?: false },
): Promise<void> {
  try {
    await runIsolatedGitCommandAbortable(clonePath, [
      'fetch',
      '--no-write-fetch-head',
      ...(options?.recurseSubmodules === false ? ['--no-recurse-submodules'] : []),
      projectDir,
      commit,
    ], abortSignal, options);
  } catch (err) {
    if (isTaskAbortError(err)) {
      throw err;
    }
    throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
  }
}

export function fetchPullRequestBaseIntoIsolatedClone(
  projectDir: string,
  clonePath: string,
  branch: string,
): void {
  try {
    runIsolatedGitCommandSync(clonePath, [
      'fetch',
      '--force',
      '--no-write-fetch-head',
      projectDir,
      `${toRemoteTrackingBranchRef(branch)}:${toPullRequestBaseRef(branch)}`,
    ]);
  } catch {
    throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
  }
}

export async function fetchPullRequestBaseIntoIsolatedCloneAbortable(
  projectDir: string,
  clonePath: string,
  branch: string,
  abortSignal?: AbortSignal,
): Promise<void> {
  try {
    await runIsolatedGitCommandAbortable(clonePath, [
      'fetch',
      '--force',
      '--no-write-fetch-head',
      projectDir,
      `${toRemoteTrackingBranchRef(branch)}:${toPullRequestBaseRef(branch)}`,
    ], abortSignal);
  } catch (err) {
    if (isTaskAbortError(err)) {
      throw err;
    }
    throw new Error(REMOTE_BRANCH_FETCH_FAILED_MESSAGE);
  }
}

export function cloneAndIsolate(
  projectDir: string,
  clonePath: string,
  branch?: string,
  deferSubmodules = false,
): void {
  const cloneSubmoduleOptions = resolveCloneSubmoduleOptions(projectDir);
  const useReferenceClone = !isLinkedWorktree(projectDir);

  fs.mkdirSync(path.dirname(clonePath), { recursive: true });

  const branchArgs = branch ? ['--branch', branch] : [];
  const commonArgs: string[] = [
    '--no-local',
    ...(deferSubmodules ? [] : cloneSubmoduleOptions.args),
    ...branchArgs,
    projectDir,
    clonePath,
  ];

  const fallbackCloneArgs = ['clone', ...commonArgs];
  const referenceCloneArgs = useReferenceClone
    ? [...REFERENCE_CLONE_ARGS, '--reference', projectDir, '--dissociate', ...commonArgs]
    : fallbackCloneArgs;

  const destinationHadContent = destinationHasContent(clonePath);

  try {
    runIsolatedGitCommandSync(projectDir, referenceCloneArgs);
  } catch (err) {
    const stderr = getExecErrorStderr(err);
    if (!destinationHadContent && isShallowReferenceError(stderr)) {
      // The git error can contain the source repository path or credentials, so it is deliberately not logged
      log.info('Reference repository is shallow, retrying clone without --reference');
      cleanupPartialClone(clonePath);
      try {
        runIsolatedGitCommandSync(projectDir, fallbackCloneArgs);
      } catch (fallbackErr) {
        throw cloneFailedError(fallbackErr, 'direct');
      }
    } else {
      throw cloneFailedError(err, useReferenceClone ? 'reference' : 'direct');
    }
  }

  // Match git clone --recurse-submodules so later updates retain the configured scope.
  if (deferSubmodules) {
    for (const submodulePath of cloneSubmoduleOptions.activePaths) {
      runIsolatedGitCommandSync(clonePath, ['config', '--local', '--add', 'submodule.active', submodulePath]);
    }
  }

  // Keep the source origin until deferred initialization resolves relative submodule URLs.
  if (!deferSubmodules) {
    execFileSync('git', ['remote', 'remove', 'origin'], {
      cwd: clonePath,
      stdio: 'pipe',
    });
  }

  for (const key of ['user.name', 'user.email']) {
    try {
      const value = execFileSync('git', ['config', '--local', key], {
        cwd: projectDir,
        stdio: 'pipe',
      }).toString().trim();
      if (value) {
        execFileSync('git', ['config', key, value], {
          cwd: clonePath,
          stdio: 'pipe',
        });
      }
    } catch (err) {
      log.debug('Local git config not found', { key, error: String(err) });
    }
  }
}

function terminateProcessGroup(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): boolean {
  if (child.pid != null) {
    try {
      return process.kill(-child.pid, signal);
    } catch {
      // Fall through to direct child signal.
    }
  }

  return child.kill(signal);
}

export function runGitCommandAbortable(
  gitCwd: string,
  args: string[],
  abortSignal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
  timeoutMs?: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(new Error(TASK_EXECUTION_ABORTED_MESSAGE));
      return;
    }

    const child = spawn('git', args, {
      cwd: gitCwd,
      stdio: 'pipe',
      detached: true,
      env: env ?? buildChildProcessEnv(),
    });

    let stdout = '';
    let stderr = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let outputFinished = false;
    let settled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutKillTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
      guardTeardown();
    };

    const finishOutput = (): void => {
      if (outputFinished) {
        return;
      }
      outputFinished = true;
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
    };

    const resolveOnce = (): void => {
      if (settled) {
        return;
      }
      finishOutput();
      settled = true;
      cleanup();
      resolve({ stdout, stderr });
    };

    const rejectOnce = (error: Error, terminateChild = false): void => {
      if (settled) {
        return;
      }
      finishOutput();
      settled = true;
      if (terminateChild) {
        terminateProcessGroup(child, 'SIGTERM');
      }
      cleanup();
      reject(error);
    };

    const onAbort = (): void => {
      terminateProcessGroup(child, 'SIGINT');
      const killTimer = setTimeout(() => {
        if (!settled) {
          terminateProcessGroup(child, 'SIGKILL');
        }
      }, 500);
      killTimer.unref?.();
      rejectOnce(new Error(TASK_EXECUTION_ABORTED_MESSAGE));
    };

    const onTimeout = (): void => {
      timeoutKillTimer = setTimeout(() => {
        terminateProcessGroup(child, 'SIGKILL');
      }, 500);
      timeoutKillTimer.unref?.();
      rejectOnce(new Error(`git ${args[0]} timed out after ${timeoutMs} ms`), true);
    };

    abortSignal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
    });
    const guardTeardown = guardChildProcessStreams(child, (error, source) => {
      rejectOnce(
        source === 'process'
          ? error
          : new Error(`git ${args[0]} ${source} stream error: ${error.message}`),
        source !== 'process',
      );
    });
    child.on('close', (code) => {
      finishOutput();
      if (timeoutKillTimer) {
        clearTimeout(timeoutKillTimer);
      }
      if (abortSignal?.aborted) {
        rejectOnce(new Error(TASK_EXECUTION_ABORTED_MESSAGE));
        return;
      }
      if (code === 0) {
        resolveOnce();
        return;
      }
      const message = stderr.trim() || `git ${args[0]} exited with code ${code}`;
      rejectOnce(Object.assign(new Error(message), { status: code }));
    });

    if (timeoutMs !== undefined) {
      timeoutTimer = setTimeout(onTimeout, timeoutMs);
      timeoutTimer.unref?.();
    }
  });
}

function runGitCloneAbortable(
  gitCwd: string,
  args: string[],
  abortSignal?: AbortSignal,
): Promise<void> {
  return runIsolatedGitCommandAbortable(gitCwd, args, abortSignal).then(() => undefined);
}

export async function cloneAndIsolateAbortable(
  projectDir: string,
  clonePath: string,
  branch?: string,
  abortSignal?: AbortSignal,
  deferSubmodules = false,
): Promise<void> {
  const cloneSubmoduleOptions = resolveCloneSubmoduleOptions(projectDir);
  const useReferenceClone = !isLinkedWorktree(projectDir);

  fs.mkdirSync(path.dirname(clonePath), { recursive: true });

  const branchArgs = branch ? ['--branch', branch] : [];
  const commonArgs: string[] = [
    '--no-local',
    ...(deferSubmodules ? [] : cloneSubmoduleOptions.args),
    ...branchArgs,
    projectDir,
    clonePath,
  ];

  const fallbackCloneArgs = ['clone', ...commonArgs];
  const referenceCloneArgs = useReferenceClone
    ? [...REFERENCE_CLONE_ARGS, '--reference', projectDir, '--dissociate', ...commonArgs]
    : fallbackCloneArgs;

  const destinationHadContent = destinationHasContent(clonePath);

  try {
    await runGitCloneAbortable(projectDir, referenceCloneArgs, abortSignal);
  } catch (err) {
    if (isTaskAbortError(err)) {
      throw err;
    }

    const stderr = getErrorMessage(err);
    if (!destinationHadContent && isShallowReferenceError(stderr)) {
      // The git error can contain the source repository path or credentials, so it is deliberately not logged
      log.info('Reference repository is shallow, retrying clone without --reference');
      cleanupPartialClone(clonePath);
      try {
        await runGitCloneAbortable(projectDir, fallbackCloneArgs, abortSignal);
      } catch (fallbackErr) {
        if (isTaskAbortError(fallbackErr)) {
          throw fallbackErr;
        }
        throw cloneFailedError(fallbackErr, 'direct');
      }
    } else {
      throw cloneFailedError(err, useReferenceClone ? 'reference' : 'direct');
    }
  }

  // Match git clone --recurse-submodules so later updates retain the configured scope.
  if (deferSubmodules) {
    for (const submodulePath of cloneSubmoduleOptions.activePaths) {
      await runIsolatedGitCommandAbortable(
        clonePath,
        ['config', '--local', '--add', 'submodule.active', submodulePath],
        abortSignal,
      );
    }
  }

  // Keep the source origin until deferred initialization resolves relative submodule URLs.
  if (!deferSubmodules) {
    execFileSync('git', ['remote', 'remove', 'origin'], {
      cwd: clonePath,
      stdio: 'pipe',
    });
  }

  for (const key of ['user.name', 'user.email']) {
    try {
      const value = execFileSync('git', ['config', '--local', key], {
        cwd: projectDir,
        stdio: 'pipe',
      }).toString().trim();
      if (value) {
        execFileSync('git', ['config', key, value], {
          cwd: clonePath,
          stdio: 'pipe',
        });
      }
    } catch (err) {
      log.debug('Local git config not found', { key, error: String(err) });
    }
  }
}
