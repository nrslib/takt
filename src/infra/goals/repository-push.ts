import { mkdtemp, rm } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBoundedCommand } from '../../shared/utils/bounded-command-runner.js';
import { createLogger } from '../../shared/utils/debug.js';
import { lstatIfExists } from '../../shared/utils/pathBoundary.js';
import { toLocalBranchRef } from '../../shared/utils/gitBranchValidation.js';
import { parseRemoteRepositoryUrl } from '../git/detect.js';
import { resolvePublishedPrRepositoryUrl, type GitHubPullRequestTarget } from '../github/pull-request-target.js';
import { buildSafeGitEnvironment } from '../task/git-environment.js';
import { buildGoalGitEnvironment, observeRemoteHeadBeforePush, pinGitRemote, runGoalGit } from './git-command.js';

const SSH_CONFIG_TIMEOUT_MS = 5_000;
const SSH_AUTH_TIMEOUT_MS = 20_000;
const SSH_DESTINATION = /^git@([A-Za-z0-9][A-Za-z0-9.-]*):[^\s]+$/;
const SSH_URL = /^(?:ssh|git\+ssh|ssh\+git):\/\/git@([A-Za-z0-9][A-Za-z0-9.-]*)(?::([0-9]{1,5}))?\/[^\s?#]+$/;
const AUTHENTICATED_LOGIN = /^Hi ([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)! You've successfully authenticated, but GitHub does not provide shell access\.$/gim;
const log = createLogger('goal-pr-ssh');

interface SshDestination {
  host: string;
  port?: string;
  repository: string;
}

function parseSshDestination(url: string): SshDestination | undefined {
  const match = SSH_URL.exec(url) ?? SSH_DESTINATION.exec(url);
  const repository = parseRemoteRepositoryUrl(url)?.path;
  if (match?.[1] === undefined || repository?.split('/').length !== 2) return undefined;
  return { host: match[1], port: match[2], repository };
}

function requireSameGithubRepository(fetchUrl: string, push: SshDestination): void {
  const fetch = parseRemoteRepositoryUrl(fetchUrl);
  const fetchSsh = parseSshDestination(fetchUrl);
  const sameSshEndpoint = fetchSsh?.host.toLowerCase() === push.host.toLowerCase() && fetchSsh.port === push.port;
  if (fetch?.path.toLowerCase() !== push.repository.toLowerCase() || (fetch.webHost !== 'github.com' && !sameSshEndpoint)) {
    throw new Error('The origin fetch and push URLs must identify the same GitHub repository.');
  }
}

async function requireOpenSsh(cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal | undefined): Promise<void> {
  const getConfig = async (key: string) => {
    const result = await runGoalGit(cwd, ['config', '--get', key], 4096, signal, [0, 1], env);
    if (result.truncated) throw new Error('Git SSH configuration exceeds the output limit.');
    return result.code === 0 ? result.output.toString('utf8').trim() : undefined;
  };
  const command = env.GIT_SSH_COMMAND ?? await getConfig('core.sshCommand') ?? env.GIT_SSH;
  const variant = env.GIT_SSH_VARIANT ?? await getConfig('ssh.variant');
  if (await getConfig('remote.origin.vcs') !== undefined) {
    throw new Error('Repository goal PR push with an assigned Manager requires the built-in Git SSH transport. Remove the origin remote helper or use manager.goal_pr_push_auth: manager.');
  }
  if ((command !== undefined && command !== 'ssh') || (variant !== undefined && variant !== 'ssh' && variant !== 'auto')) {
    throw new Error('Repository goal PR push with an assigned Manager requires standard OpenSSH. Configure the key in ~/.ssh/config or ssh-agent instead of a custom Git SSH command or variant.');
  }
}

function sshPortArgs(port: string | undefined): string[] {
  return port === undefined ? [] : ['-p', port];
}

function muxClientArgs(controlPath: string): string[] {
  // OpenSSH otherwise opens a new connection if the verified master is gone.
  return ['-F', devNull, '-oProxyCommand=false', '-oControlMaster=no', '-S', controlPath];
}

function shellArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

interface RepositoryPush {
  gitConfigArgs: string[];
  args: string[];
  env: NodeJS.ProcessEnv;
  remote: string;
  githubRepo: string;
  close: () => Promise<void>;
}

export function observeRepositoryGoalPrHead(
  cwd: string, push: Pick<RepositoryPush, 'remote' | 'env' | 'gitConfigArgs'>, ref: string, signal: AbortSignal | undefined,
): Promise<string | undefined> {
  return observeRemoteHeadBeforePush(cwd, [push.remote], ref,
    { signal, env: push.env, gitConfigArgs: push.gitConfigArgs, timeoutMs: SSH_CONFIG_TIMEOUT_MS });
}

export async function observeManagerGoalPrHead(
  cwd: string, target: GitHubPullRequestTarget, ref: string, signal: AbortSignal | undefined,
): Promise<string | null | undefined> {
  const deadline = AbortSignal.timeout(SSH_CONFIG_TIMEOUT_MS);
  const active = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
  try {
    const env = await buildGoalGitEnvironment(cwd, active, { disableTrace2: true });
    const result = await runGoalGit(cwd, ['remote', 'get-url', '--push', '--all', 'origin'], 4096, active, [0], env);
    const url = result.output.toString('utf8').replace(/\r?\n$/, '');
    if (result.truncated || /[\r\n]/u.test(url)) return;
    const remote = parseRemoteRepositoryUrl(url);
    if (remote === undefined) return;
    if (remote.webScheme !== 'https' || remote.webHost !== new URL(target.url).host
      || remote.path.toLowerCase() !== `${target.owner}/${target.repo}`.toLowerCase()) return null;
    const helper = await runGoalGit(cwd, ['config', '--get', 'remote.origin.vcs'], 0, active, [0, 1], env);
    if (helper.code === 0) return;
    return observeRemoteHeadBeforePush(cwd, [url], ref, { signal, env, timeoutMs: SSH_CONFIG_TIMEOUT_MS, pinDestination: true });
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

export interface GoalPrClonePushIdentity {
  readonly projectCwd: string;
  readonly pullRequest: GitHubPullRequestTarget;
  readonly account: string;
  readonly headBranch: string;
  readonly headRepositoryUrl: string;
  readonly headRepositoryPushUrls: readonly string[];
}

interface PrClonePushOptions {
  readonly cwd: string;
  readonly headRepositoryUrl: string;
  readonly headRepositoryPushUrls: readonly string[];
  readonly allowGitHooks?: boolean;
  readonly allowGitFilters?: boolean;
  readonly abortSignal?: AbortSignal;
}

export async function readRepositoryGoalPrFetchUrl(cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal | undefined): Promise<string> {
  const result = await runGoalGit(cwd, ['remote', 'get-url', 'origin'], 4096, signal, [0], env);
  if (result.truncated) throw new Error('Origin URL exceeds the output limit.');
  return result.output.toString('utf8').trimEnd();
}

function assertPublishedPushUrl(url: string, githubRepo: string, identity: GoalPrClonePushIdentity): void {
  const { pullRequest, headRepositoryPushUrls } = identity;
  const { host } = new URL(pullRequest.url);
  const repository = `${pullRequest.owner}/${pullRequest.repo}`;
  const [savedPushUrl] = headRepositoryPushUrls;
  const sshPrefix = `git@${host}:`;
  const publishedSshUrl = `${sshPrefix}${repository}.git`;
  // When resolving an SSH alias, PR discovery uses the path spelling returned by GitHub.
  const repositorySshUrl = savedPushUrl?.startsWith(sshPrefix) && savedPushUrl.endsWith('.git')
    && savedPushUrl.toLowerCase() === publishedSshUrl.toLowerCase() ? savedPushUrl : publishedSshUrl;
  const observedUrl = resolvePublishedPrRepositoryUrl(url, repositorySshUrl, pullRequest);
  if (githubRepo.toLowerCase() !== `${host}/${repository}`.toLowerCase()
    || headRepositoryPushUrls.length !== 1 || savedPushUrl !== observedUrl) {
    throw new Error('The origin SSH push URL no longer matches the published goal PR destination.');
  }
}

export async function prepareRepositoryGoalPrPush(
  cwd: string, fetchUrl: string, account: string, env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined, identity?: GoalPrClonePushIdentity,
  beforeConnect?: (githubRepo: string) => Promise<void>,
): Promise<RepositoryPush> {
  if (process.platform === 'win32') {
    throw new Error('Repository goal PR push with an assigned Manager requires OpenSSH connection sharing on a Unix-like platform.');
  }

  const urls = await runGoalGit(cwd, ['remote', 'get-url', '--push', '--all', 'origin'], 4096, signal, [0], env);
  const url = urls.output.toString('utf8').replace(/\r?\n$/, '');
  if (urls.truncated || /[\r\n]/.test(url)) {
    throw new Error('Repository goal PR push with an assigned Manager requires exactly one origin push URL.');
  }
  const destination = parseSshDestination(url);
  if (destination === undefined) {
    throw new Error('Repository goal PR push with an assigned Manager requires an origin SSH push URL for GitHub.com. Use manager.goal_pr_push_auth: manager for HTTPS.');
  }
  requireSameGithubRepository(fetchUrl, destination);
  const githubRepo = `github.com/${destination.repository}`;
  if (identity !== undefined) assertPublishedPushUrl(url, githubRepo, identity);
  const cliRepo = env.GH_REPO?.toLowerCase();
  if (cliRepo && cliRepo !== githubRepo.toLowerCase() && cliRepo !== destination.repository.toLowerCase()) {
    throw new Error('GH_REPO must identify the same GitHub repository as the origin SSH push URL.');
  }
  await requireOpenSsh(cwd, env, signal);

  const ssh = (args: string[], timeoutMs: number, commandSignal: AbortSignal | undefined) => runBoundedCommand({
    command: 'ssh', args, cwd, timeoutMs, env, signal: commandSignal,
  });
  const host = `git@${destination.host}`;
  const sshArgs = [
    '-T', '-oBatchMode=yes', '-oCanonicalizeHostname=no', '-oStrictHostKeyChecking=yes',
    '-oClearAllForwardings=yes', '-oForwardAgent=no', '-oForwardX11=no', '-oPermitLocalCommand=no',
    '-oRemoteCommand=none', '-oSessionType=default',
  ];
  const effective = await ssh(['-G', ...sshArgs, ...sshPortArgs(destination.port), '--', host], SSH_CONFIG_TIMEOUT_MS, signal);
  signal?.throwIfAborted();
  if (effective.exitCode !== 0 || effective.outputLimitExceeded || effective.timedOut || effective.error !== undefined) {
    throw new Error('Unable to resolve the OpenSSH configuration for the origin push URL.');
  }
  const hostname = /^hostname (\S+)$/m.exec(effective.stdout)?.[1]?.toLowerCase();
  const port = /^port (\d+)$/m.exec(effective.stdout)?.[1];
  if (!((hostname === 'github.com' && port === '22') || (hostname === 'ssh.github.com' && port === '443'))) {
    throw new Error('The origin SSH push URL must resolve to github.com:22 or ssh.github.com:443.');
  }

  await beforeConnect?.(githubRepo);
  signal?.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'takt-ssh-'));
  const socket = join(directory, 's');
  const controlPath = socket.replaceAll('%', '%%');
  const close = async () => {
    try {
      try {
        await ssh([...muxClientArgs(controlPath), '-O', 'exit', '--', host], SSH_CONFIG_TIMEOUT_MS, undefined);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      log.warn('Failed to clean up the goal PR SSH connection', { code });
    }
  };
  try {
    const authenticated = await ssh([
      ...sshArgs, '-M', '-S', controlPath, '-oControlPersist=15s', '-oConnectTimeout=10',
      `-oHostName=${hostname}`, ...sshPortArgs(port), '--', host,
    ], SSH_AUTH_TIMEOUT_MS, signal);
    signal?.throwIfAborted();
    const greeting = `${authenticated.stdout}\n${authenticated.stderr}`;
    const matches = [...greeting.matchAll(AUTHENTICATED_LOGIN)];
    const login = matches.length === 1 ? matches[0]?.[1] : undefined;
    if (authenticated.exitCode !== 1 || authenticated.outputLimitExceeded || authenticated.timedOut
      || authenticated.error !== undefined || login === undefined) {
      throw new Error('Unable to verify the GitHub login for the origin SSH push URL. Check the SSH key and known_hosts entry.');
    }
    if (login.toLowerCase() !== account.toLowerCase()) {
      throw new Error(`Origin SSH authenticates to GitHub as ${login}, but the Manager is assigned to ${account}.`);
    }
    const ready = lstatIfExists(socket);
    if (ready?.isSocket() !== true) {
      throw new Error('The verified GitHub SSH connection is unavailable for goal PR push.');
    }
    const pushEnv = {
      ...env,
      GIT_ALLOW_PROTOCOL: 'ssh',
      GIT_SSH_VARIANT: 'ssh',
      GIT_SSH_COMMAND: ['ssh', ...muxClientArgs(controlPath)].map(shellArgument).join(' '),
    };
    const pinned = pinGitRemote(url);
    const args = [...pinned.gitConfigArgs, 'push', '--no-recurse-submodules', '--no-follow-tags',
      '--receive-pack=git-receive-pack'];
    return { ...pinned, args, env: pushEnv, githubRepo, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function pushGoalPrCloneHead(
  options: PrClonePushOptions, identity: GoalPrClonePushIdentity, refspec: string, onPushSucceeded?: () => void,
  pushOptions?: { readonly observePreviousHead: boolean },
): Promise<string | undefined> {
  if (refspec !== `HEAD:${toLocalBranchRef(identity.headBranch)}`
    || options.headRepositoryUrl !== identity.headRepositoryUrl
    || options.headRepositoryPushUrls.length !== 1
    || options.headRepositoryPushUrls[0] !== identity.headRepositoryPushUrls[0]) {
    throw new Error('PR clone push does not match the published goal PR head and destination.');
  }
  const signal = options.abortSignal;
  const env = await buildSafeGitEnvironment(options.cwd, { ...options, useRepositoryCredentials: true }, signal);
  const fetchUrl = await readRepositoryGoalPrFetchUrl(identity.projectCwd, env, signal);
  const push = await prepareRepositoryGoalPrPush(identity.projectCwd, fetchUrl, identity.account, env, signal, identity);
  try {
    const previousHead = pushOptions?.observePreviousHead === true
      ? await observeRepositoryGoalPrHead(options.cwd, push, toLocalBranchRef(identity.headBranch), signal)
      : undefined;
    await runGoalGit(options.cwd, [...push.args, '--', push.remote, refspec], 4096, signal, [0], push.env);
    onPushSucceeded?.();
    return previousHead;
  } finally {
    await push.close();
  }
}
