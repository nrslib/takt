import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { spawnManagedProcess } from '../../shared/utils/spawn.js';
import { buildSafeGitEnvironment } from '../task/git-environment.js';
import { GIT_TRACE2_DISABLED } from '../task/git-environment-settings.js';
import { goalRefGitCredentialHelper } from '../task/git-credential-helper.js';
import { toLocalBranchRef, toRemoteTrackingBranchRef } from '../../shared/utils/gitBranchValidation.js';

export interface GoalGitOutput {
  output: Buffer;
  truncated: boolean;
  code: number;
}

function mergeTreeFailure(message: string, version: string | undefined): Error {
  const detected = version?.trim();
  return new Error(`Git >= 2.38 is required for git merge-tree --write-tree.${detected ? ` Detected Git: ${detected}.` : ''} ${message}`);
}

export async function buildGoalGitEnvironment(
  cwd: string, signal: AbortSignal | undefined, options?: { disableTrace2: true },
): Promise<NodeJS.ProcessEnv> {
  return buildSafeGitEnvironment(cwd, { allowGitHooks: false, allowGitFilters: false, ...options }, signal);
}

export async function runGoalGit(
  cwd: string, args: readonly string[], limit: number, signal: AbortSignal | undefined,
  acceptedCodes: readonly number[] = [0],
  env?: NodeJS.ProcessEnv,
): Promise<GoalGitOutput> {
  signal?.throwIfAborted();
  const environment = env ?? await buildGoalGitEnvironment(cwd, signal);
  const managed = spawnManagedProcess('git', [
    '-c', 'commit.gpgSign=false', '-c', 'merge.gpgSign=false', ...args,
  ], {
    cwd, env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
  }, signal);
  const { child } = managed;
  if (child.stdout === null || child.stderr === null) {
    await managed.terminate();
    throw new Error('Unable to capture goal Git output');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  let truncated = false;
  const errors: Buffer[] = [];
  let errorBytes = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    const remaining = Math.max(0, limit - bytes);
    if (chunk.length > remaining) truncated = true;
    if (remaining > 0) {
      const captured = chunk.subarray(0, remaining);
      chunks.push(Buffer.from(captured));
      bytes += captured.length;
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    const captured = chunk.subarray(0, Math.max(0, 4096 - errorBytes));
    if (captured.length > 0) { errors.push(Buffer.from(captured)); errorBytes += captured.length; }
  });
  const result = await managed.wait();
  if (result.signal !== null || result.code === null || !acceptedCodes.includes(result.code)) {
    const message = `Goal Git ${args[0]} failed (${result.signal ?? result.code}): ${Buffer.concat(errors).toString('utf8').trim()}`;
    if (result.signal === null && result.code !== null && args[0] === 'merge-tree' && args[1] === '--write-tree') {
      // Version diagnostics must not replace the original merge failure.
      const version = await goalGitText(cwd, ['--version'], signal, environment).catch(() => undefined);
      throw mergeTreeFailure(message, version);
    }
    throw new Error(message);
  }
  return { output: Buffer.concat(chunks), truncated, code: result.code };
}

export async function goalGitText(
  cwd: string, args: readonly string[], signal: AbortSignal | undefined, env?: NodeJS.ProcessEnv,
): Promise<string> {
  const result = await runGoalGit(cwd, args, 8 * 1024 * 1024, signal, [0], env);
  return completeOutput(result).trim();
}

export async function resolveGoalBranchSha(
  cwd: string, branch: string, signal: AbortSignal | undefined, env?: NodeJS.ProcessEnv,
): Promise<string> {
  return goalGitText(cwd, ['rev-parse', '--verify', `${toLocalBranchRef(branch)}^{commit}`], signal, env);
}

export async function hasGoalRemoteBranch(
  cwd: string, branch: string, signal: AbortSignal | undefined, env?: NodeJS.ProcessEnv,
  transport?: { remote: string; gitConfigArgs: readonly string[] },
): Promise<boolean> {
  const ref = toLocalBranchRef(branch);
  const timeout = AbortSignal.timeout(30_000);
  const checkSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  const result = await runGoalGit(cwd, [...(transport?.gitConfigArgs ?? []), 'ls-remote', '--exit-code', '--heads',
    transport?.remote ?? 'origin', ref], 4096, checkSignal, [0, 2], env);
  checkSignal.throwIfAborted();
  if (result.truncated) throw new Error('Goal remote ref output exceeds the limit');
  const advertisedRefs = result.output.toString('utf8').split('\n').flatMap((line) => {
    const tabIndex = line.indexOf('\t');
    return tabIndex < 0 ? [] : [line.slice(tabIndex + 1)];
  });
  return result.code === 0 && advertisedRefs.includes(ref);
}

export function pinGitRemote(url: string) {
  // A fresh alias fixes the destination without applying existing URL rewrites a second time.
  const remote = `takt-goal-pr-${randomUUID()}:`;
  const gitConfigArgs = ['-c', `url.${url}.insteadOf=${remote}`, '-c', `url.${url}.pushInsteadOf=${remote}`];
  return { remote, gitConfigArgs };
}

export function prepareGitRemote(url: string, env: NodeJS.ProcessEnv, pinDestination: boolean) {
  const destination = /^https:\/\//iu.test(url) ? new URL(url) : undefined;
  const httpsEnv = destination === undefined ? env : { ...env, ...GIT_TRACE2_DISABLED };
  if (destination === undefined || (!destination.username && !destination.password)) {
    return { ...(pinDestination ? pinGitRemote(url) : { remote: url, gitConfigArgs: [] }), env: httpsEnv };
  }

  const username = decodeURIComponent(destination.username);
  const password = decodeURIComponent(destination.password);
  const path = decodeURIComponent(destination.pathname).replace(/^\/+|\/+$/gu, '');
  if ([username, password, path].some((value) => value.includes('\0') || /[\r\n]/u.test(value))
    || destination.search || destination.hash) return;
  destination.username = '';
  destination.password = '';
  const pinned = pinGitRemote(destination.href);
  const observationEnv: NodeJS.ProcessEnv = {
    ...httpsEnv,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GIT_TRACE_CURL: '0',
    GIT_TRACE_REDACT: '1',
    TAKT_GOAL_REF_HOST: destination.host,
    TAKT_GOAL_REF_PATH: path,
    TAKT_GOAL_REF_USERNAME: username,
    TAKT_GOAL_REF_PASSWORD: password,
    TAKT_GOAL_REF_CONFIG_PARAMETERS: env.GIT_CONFIG_PARAMETERS,
  };
  delete observationEnv.GIT_CURL_VERBOSE;
  // A proxy must keep its own helper list when the repository credentials are overridden.
  const credentialScope = `credential.${destination.href}`;
  const interactiveArgs = password === '' ? ['-c', 'credential.interactive=false'] : [];
  const gitConfigArgs = [...pinned.gitConfigArgs, '-c', 'core.askPass=', '-c', 'http.followRedirects=false',
    ...interactiveArgs, '-c', `${credentialScope}.useHttpPath=true`, '-c', `${credentialScope}.helper=`,
    '-c', `${credentialScope}.helper=${goalRefGitCredentialHelper()}`];
  return { remote: pinned.remote, gitConfigArgs, env: observationEnv };
}

export async function observeRemoteHeadBeforePush(
  cwd: string, urls: readonly string[], ref: string, options: {
    signal?: AbortSignal; env: NodeJS.ProcessEnv; gitConfigArgs?: readonly string[]; timeoutMs?: number; pinDestination?: true;
  },
): Promise<string | undefined> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  try {
    let head: string | undefined;
    for (const url of urls) {
      const observation = prepareGitRemote(url, options.env, options.pinDestination === true);
      if (observation === undefined) return;
      const result = await runGoalGit(cwd, [
        ...(options.gitConfigArgs ?? []), ...observation.gitConfigArgs, 'ls-remote', '--exit-code', '--heads', '--', observation.remote, ref,
      ], 4096, signal, [0, 2], observation.env);
      signal.throwIfAborted();
      if (result.code !== 0) return;
      const row = completeOutput(result).split('\n').find((line) => line.split('\t')[1] === ref);
      if (row === undefined) return;
      const advertisedHead = parseObjectId(row.split('\t', 1)[0]!);
      if (head !== undefined && head !== advertisedHead) return;
      head = advertisedHead;
    }
    return head;
  } catch {
    options.signal?.throwIfAborted();
    return undefined;
  }
}

export async function fetchGoalIntegrationBranchSha(
  cwd: string, branch: string, signal: AbortSignal | undefined, env?: NodeJS.ProcessEnv,
  transport?: { remote: string; gitConfigArgs: readonly string[]; recurseSubmodules?: false },
): Promise<string> {
  const localRef = toLocalBranchRef(branch);
  const remoteRef = toRemoteTrackingBranchRef(branch);
  const timeout = AbortSignal.timeout(30_000);
  await goalGitText(cwd, [...(transport?.gitConfigArgs ?? []), 'fetch', '--no-tags', '--no-write-fetch-head',
    ...(transport?.recurseSubmodules === false ? ['--no-recurse-submodules'] : []),
    transport?.remote ?? 'origin', `+${localRef}:${remoteRef}`],
    signal === undefined ? timeout : AbortSignal.any([signal, timeout]), env);
  return goalGitText(cwd, ['rev-parse', '--verify', `${remoteRef}^{commit}`], signal, env);
}

export async function isGoalCommitIncluded(
  cwd: string, source: string, target: string, signal: AbortSignal | undefined, env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  const result = await runGoalGit(cwd, ['merge-base', '--is-ancestor', source, target], 0, signal, [0, 1], env);
  return result.code === 0;
}

export async function hasGoalMergeBase(
  cwd: string, left: string, right: string, signal: AbortSignal | undefined,
): Promise<boolean> {
  const result = await runGoalGit(cwd, ['merge-base', left, right], 0, signal, [0, 1]);
  return result.code === 0;
}

async function readPrBranchTip(cwd: string, branch: string, signal: AbortSignal): Promise<string | undefined> {
  const ref = toLocalBranchRef(branch);
  const advertised = await runGoalGit(cwd, ['ls-remote', '--exit-code', '--heads', 'origin', ref], 4096, signal, [0, 2]);
  if (advertised.code === 2) return undefined;
  if (advertised.truncated) throw new Error('PR remote ref output exceeds the limit');
  const matches = advertised.output.toString('utf8').trimEnd().split('\n')
    .map((line) => line.split('\t'))
    .filter((fields) => fields.length === 2 && fields[1] === ref);
  if (matches.length !== 1) throw new Error('Unexpected PR remote ref');
  return parseObjectId(matches[0]![0]!);
}

export async function hasUnpublishedPrWork(
  cwd: string, branch: string, publishedHeadSha: string | undefined, signal: AbortSignal | undefined,
  purpose: 'cleanup' | 'merged' | 'removal' = 'cleanup',
): Promise<boolean> {
  const timeout = AbortSignal.timeout(30_000);
  const checkSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  if (await goalGitText(cwd, ['status', '--porcelain', '--untracked-files=all'], checkSignal) !== '') return true;
  const tip = publishedHeadSha === undefined ? await readPrBranchTip(cwd, branch, checkSignal) : parseObjectId(publishedHeadSha);
  if (tip === undefined) return true;
  const local = await runGoalGit(cwd, ['rev-parse', '--verify', '--quiet', `${tip}^{commit}`], 0, checkSignal, [0, 1]);
  if (local.code === 1) {
    if (purpose !== 'removal') return true;
    // Caccia can push from a different clone. Fetch only the observed commit without moving any refs.
    await goalGitText(cwd, [
      'fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--refmap=', 'origin', tip,
    ], checkSignal);
  }
  const head = parseObjectId(await goalGitText(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'], checkSignal));
  if (!await isGoalCommitIncluded(cwd, head, tip, checkSignal)) return true;
  const currentTip = await readPrBranchTip(cwd, branch, checkSignal);
  // A merged PR can lose its branch as part of the merge itself.
  const deletedAfterMerge = purpose === 'merged' && publishedHeadSha !== undefined && currentTip === undefined;
  if (currentTip !== tip && !deletedAfterMerge) return true;

  // Check the worktree and the inspected commit together, with no separate Git call after status.
  const status = await goalGitText(cwd, [
    'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--untracked-files=all', '-z',
  ], checkSignal);
  const records = status.split('\0');
  return !records.includes(`# branch.oid ${head}`) || records.some((line) => line !== '' && !line.startsWith('# '));
}

const CONTENT_OUTPUT_LIMIT = 8 * 1024 * 1024;

function completeOutput(result: GoalGitOutput): string {
  if (result.truncated) throw new Error('Goal Git output exceeds the complete-output limit');
  return result.output.toString('utf8');
}

function parseObjectId(output: string): string {
  const oid = output.trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw new Error('Goal Git returned an incomplete object ID');
  return oid;
}

function parseMergeTree(output: string): string {
  return parseObjectId(output.split('\n', 1)[0]!);
}

export async function isGoalContentIncluded(
  cwd: string, source: string, target: string, signal: AbortSignal | undefined,
): Promise<boolean> {
  if (await isGoalCommitIncluded(cwd, source, target, signal)) return true;
  const merged = await runGoalGit(cwd, ['merge-tree', '--write-tree', target, source], CONTENT_OUTPUT_LIMIT, signal, [0, 1]);
  const mergedTree = parseMergeTree(completeOutput(merged));
  if (merged.code === 1) return false;
  const targetTree = parseObjectId(await goalGitText(cwd, ['rev-parse', `${target}^{tree}`], signal));
  return mergedTree === targetTree;
}

function runGoalGitSync(
  cwd: string, args: readonly string[], env: NodeJS.ProcessEnv, acceptedCodes: readonly number[], input?: string,
) {
  const result = spawnSync('git', [
    '-c', 'commit.gpgSign=false', '-c', 'merge.gpgSign=false', ...args,
  ], {
    cwd, env,
    encoding: 'buffer', input: input === undefined ? undefined : Buffer.from(input),
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], maxBuffer: CONTENT_OUTPUT_LIMIT,
  });
  if (result.error !== undefined) throw result.error;
  if (result.signal !== null || result.status === null || !acceptedCodes.includes(result.status)) {
    const message = `Goal Git ${args[0]} failed (${result.signal ?? result.status}): ${result.stderr.toString('utf8').trim()}`;
    if (result.signal === null && result.status !== null && args[0] === 'merge-tree' && args[1] === '--write-tree') {
      let version: string | undefined;
      try {
        version = runGoalGitSync(cwd, ['--version'], env, [0]).stdout.toString('utf8');
      } catch {
        // Version diagnostics must not replace the original merge failure.
      }
      throw mergeTreeFailure(message, version);
    }
    throw new Error(message);
  }
  return result;
}

export function compareAndUpdateGoalBranch(
  cwd: string, branch: string, sha: string, previousSha: string, env: NodeJS.ProcessEnv,
  integrationRef?: { name: string; sha: string },
): void {
  const ref = toLocalBranchRef(branch);
  if (integrationRef === undefined) {
    runGoalGitSync(cwd, ['update-ref', '--no-deref', ref, sha, previousSha], env, [0]);
    return;
  }
  runGoalGitSync(cwd, ['update-ref', '--no-deref', '--stdin'], env, [0],
    `verify ${integrationRef.name} ${integrationRef.sha}\nupdate ${ref} ${sha} ${previousSha}\n`);
}

export function compareAndWriteGoalIntegrationRef(
  cwd: string, ref: string, sha: string, previousSha: string | undefined, env: NodeJS.ProcessEnv,
): void {
  const expectedSha = previousSha ?? '0'.repeat(sha.length);
  runGoalGitSync(cwd, ['update-ref', '--no-deref', ref, sha, expectedSha], env, [0]);
}

export async function readGoalIntegrationRef(
  cwd: string, ref: string, signal: AbortSignal | undefined, env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const output = await goalGitText(cwd, ['for-each-ref', '--format=%(refname) %(objectname)', ref], signal, env);
  const entry = output.split('\n').find((line) => line.startsWith(`${ref} `));
  return entry === undefined ? undefined : parseObjectId(entry.slice(ref.length + 1));
}

export function removeGoalIntegrationRef(cwd: string, ref: string, sha: string, env: NodeJS.ProcessEnv): void {
  runGoalGitSync(cwd, ['update-ref', '--no-deref', '-d', ref, sha], env, [0]);
}

export function readGoalWorktreePorcelainSync(cwd: string, env: NodeJS.ProcessEnv): string {
  return runGoalGitSync(cwd, ['worktree', 'list', '--porcelain', '-z'], env, [0]).stdout.toString('utf8');
}

export function readGoalRefShaSync(cwd: string, ref: string, env: NodeJS.ProcessEnv): string {
  const result = runGoalGitSync(cwd, ['rev-parse', '--verify', ref], env, [0]);
  return parseObjectId(result.stdout.toString('utf8'));
}

export function resolveGoalBranchShaSync(cwd: string, branch: string, env: NodeJS.ProcessEnv): string {
  const result = runGoalGitSync(cwd, ['rev-parse', '--verify', `${toLocalBranchRef(branch)}^{commit}`], env, [0]);
  return parseObjectId(result.stdout.toString('utf8'));
}

export function resolveGoalRemoteBranchShaSync(cwd: string, branch: string, env: NodeJS.ProcessEnv): string {
  const result = runGoalGitSync(cwd, ['rev-parse', '--verify', `${toRemoteTrackingBranchRef(branch)}^{commit}`], env, [0]);
  return parseObjectId(result.stdout.toString('utf8'));
}

export function isGoalContentIncludedSync(cwd: string, source: string, target: string, env: NodeJS.ProcessEnv): boolean {
  if (runGoalGitSync(cwd, ['merge-base', '--is-ancestor', source, target], env, [0, 1]).status === 0) return true;
  const merged = runGoalGitSync(cwd, ['merge-tree', '--write-tree', target, source], env, [0, 1]);
  const mergedTree = parseMergeTree(merged.stdout.toString('utf8'));
  if (merged.status === 1) return false;
  const targetTree = parseObjectId(runGoalGitSync(cwd, ['rev-parse', `${target}^{tree}`], env, [0]).stdout.toString('utf8'));
  return mergedTree === targetTree;
}
