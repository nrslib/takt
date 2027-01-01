import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { devNull } from 'node:os';
import { parseRemoteRepositoryUrl, type RemoteRepository } from '../git/detect.js';
import { toLocalBranchRef } from '../../shared/utils/gitBranchValidation.js';
import { fetchCommitIntoIsolatedCloneAbortable } from '../task/clone-exec.js';
import { buildGoalGitEnvironment, fetchGoalIntegrationBranchSha, goalGitText, hasGoalRemoteBranch, prepareGitRemote,
  resolveGoalBranchSha, runGoalGit } from '../goals/git-command.js';
import { hasGoalOrigin } from '../goals/origin.js';
import { prepareSummaryHttpConfig, withSummaryGitConfig } from './http-config.js';

const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
export const SUMMARY_INVENTORY_LIMIT = 16 * 1024 * 1024;
export const SUMMARY_PATCH_LIMIT = 64 * 1024;

export interface SummaryDiff {
  readonly files: readonly string[];
  readonly untracked: readonly string[];
  readonly excerpt: string;
  readonly excerptTruncated: boolean;
}

export type RunSummaryBase =
  | { readonly kind: 'commit'; readonly sha: string }
  | { readonly kind: 'empty-tree'; readonly tree: string };

export function requireSummaryCommit(value: string): string {
  if (!OBJECT_ID.test(value)) throw new Error('Invalid summary commit');
  return value;
}

export function buildSummaryGitEnvironment(cwd: string, signal: AbortSignal): Promise<NodeJS.ProcessEnv> {
  return buildGoalGitEnvironment(cwd, signal, { disableTrace2: true });
}

function matchesRepository(url: string, expected: RemoteRepository): boolean {
  const actual = parseRemoteRepositoryUrl(url);
  return actual !== undefined && actual.webHost === expected.webHost
    && actual.webScheme === expected.webScheme && actual.path === expected.path;
}

async function prepareSummaryRemote(
  cwd: string, remote: string, effectiveUrl: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
) {
  if (/^http:\/\//iu.test(effectiveUrl)) {
    const url = URL.parse(effectiveUrl);
    if (url === null) throw new Error('Invalid summary HTTP remote');
    if (url.username !== '' || url.password !== '') {
      throw new Error('Use HTTPS for summary remotes containing credentials');
    }
  }
  if (!/^https:\/\//iu.test(effectiveUrl)) return { remote, gitConfigArgs: [], env };
  const prepared = prepareGitRemote(effectiveUrl, env, true);
  if (prepared === undefined) throw new Error('Invalid summary HTTPS remote');
  const http = await prepareSummaryHttpConfig(cwd, effectiveUrl, prepared.env, signal);
  const gitConfigArgs = [...prepared.gitConfigArgs, ...http.gitConfigArgs];
  if (remote !== 'origin') return { remote: prepared.remote, gitConfigArgs, env: http.env };
  // A fresh remote keeps the pinned URL independent of Git's handling of existing URL lists.
  const name = prepared.remote.slice(0, -1);
  const config = await runGoalGit(cwd, ['config', '--null', '--get-regexp', '^remote[.]origin[.](proxy|proxyauthmethod|fetch)$'],
    64 * 1024, signal, [0, 1], env);
  if (config.truncated) throw new Error('Summary remote settings exceed the limit');
  const remoteSettings: [string, string][] = [];
  for (const entry of config.output.toString('utf8').split('\0').filter(Boolean)) {
    const separator = entry.indexOf('\n');
    if (separator === -1) throw new Error('Invalid summary remote setting');
    const key = entry.slice('remote.origin.'.length, separator);
    remoteSettings.push([`remote.${name}.${key}`, entry.slice(separator + 1)]);
  }
  return { remote: name, gitConfigArgs: [...gitConfigArgs, '-c', `remote.${name}.url=${prepared.remote}`],
    env: withSummaryGitConfig(http.env, remoteSettings) };
}

export async function readIntegratedGoalSummaryBase(
  cwd: string, branch: string, signal: AbortSignal, env: NodeJS.ProcessEnv,
): Promise<string> {
  if (await hasGoalOrigin(cwd, signal, env)) {
    const effectiveUrl = await goalGitText(cwd, ['ls-remote', '--get-url', 'origin'], signal, env);
    const prepared = await prepareSummaryRemote(cwd, 'origin', effectiveUrl, env, signal);
    if (await hasGoalRemoteBranch(cwd, branch, signal, prepared.env, prepared)) {
      return fetchGoalIntegrationBranchSha(cwd, branch, signal, prepared.env, { ...prepared, recurseSubmodules: false });
    }
  }
  return resolveGoalBranchSha(cwd, branch, signal, env);
}

export async function hasSummaryCommit(directory: string, value: string, signal: AbortSignal): Promise<boolean> {
  const commit = requireSummaryCommit(value);
  const env = await buildSummaryGitEnvironment(directory, signal);
  return (await runGoalGit(directory, ['cat-file', '-e', `${commit}^{commit}`], 0, signal, [0, 1, 128], env)).code === 0;
}

export function fetchSummaryCommit(cwd: string, executionDirectory: string, commit: string, signal: AbortSignal): Promise<void> {
  return fetchCommitIntoIsolatedCloneAbortable(cwd, executionDirectory, commit, signal, {
    disableTrace2: true, recurseSubmodules: false,
  });
}

export async function ensureSummaryBranchCommit(
  cwd: string, executionDirectory: string, repositoryUrl: string, branch: string, sha: string, signal: AbortSignal,
): Promise<void> {
  const commit = requireSummaryCommit(sha);
  if (await hasSummaryCommit(executionDirectory, commit, signal)) return;
  if (cwd === executionDirectory || !await hasSummaryCommit(cwd, commit, signal)) {
    const expected = parseRemoteRepositoryUrl(repositoryUrl);
    if (expected === undefined) throw new Error('Invalid summary fetch repository');
    const env = await buildSummaryGitEnvironment(cwd, signal);
    env.GIT_ALLOW_PROTOCOL = expected.webScheme === 'http' ? 'http:https:ssh' : 'https:ssh';
    env.GIT_TERMINAL_PROMPT = '0';
    const originUrl = await goalGitText(cwd, ['ls-remote', '--get-url', 'origin'], signal, env);
    const remote = matchesRepository(originUrl, expected) ? 'origin' : `${repositoryUrl}.git`;
    const effectiveUrl = remote === 'origin' ? originUrl : await goalGitText(cwd, ['ls-remote', '--get-url', remote], signal, env);
    if (!matchesRepository(effectiveUrl, expected)) throw new Error('Summary fetch destination does not match the selected repository');
    const prepared = await prepareSummaryRemote(cwd, remote, effectiveUrl, env, signal);
    await runGoalGit(cwd, [...prepared.gitConfigArgs, 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=',
      prepared.remote, toLocalBranchRef(branch)], 4096, signal, [0], prepared.env);
  }
  if (!await hasSummaryCommit(cwd, commit, signal)) throw new Error('Verified summary commit is unavailable');
  if (cwd !== executionDirectory) await fetchSummaryCommit(cwd, executionDirectory, commit, signal);
}

export async function readSummaryDiff(
  cwd: string, base: string, head: string | undefined, signal: AbortSignal,
): Promise<SummaryDiff> {
  requireSummaryCommit(base);
  if (head !== undefined) requireSummaryCommit(head);
  const env = await buildSummaryGitEnvironment(cwd, signal);
  const git = (args: string[], limit = SUMMARY_INVENTORY_LIMIT) => runGoalGit(cwd, args, limit, signal, [0], env);
  const names = (result: Awaited<ReturnType<typeof git>>): string[] => {
    if (result.truncated) throw new Error('Summary file inventory exceeds its limit');
    return result.output.toString('utf8').split('\0').filter(Boolean);
  };
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
  const comparison = head === undefined ? [base] : [
    requireSummaryCommit((await git(['merge-base', base, head], 256)).output.toString('utf8').trim()), head,
  ];
  const files = names(await git([...diff, '--name-only', '-z', ...comparison, '--']));
  const untracked = head === undefined ? names(await git(['ls-files', '-z', '--others', '--exclude-standard'])) : [];
  const trackedPatch = await git([...diff, ...comparison, '--'], SUMMARY_PATCH_LIMIT);
  let excerptTruncated = trackedPatch.truncated;
  let remaining = SUMMARY_PATCH_LIMIT - trackedPatch.output.byteLength;
  const patches = [trackedPatch.output];
  // The full inventory remains available even if excerpts for untracked files are omitted.
  const untrackedLimit = 32;
  excerptTruncated ||= untracked.length > untrackedLimit;
  for (const file of untracked.slice(0, untrackedLimit)) {
    if (remaining === 0) {
      excerptTruncated = true;
      break;
    }
    const stat = await lstat(join(cwd, file)).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!stat?.isFile()) {
      excerptTruncated = true;
      continue;
    }
    const patch = await runGoalGit(cwd, [...diff, '--no-index', '--', devNull, file], remaining, signal, [0, 1], env);
    excerptTruncated ||= patch.truncated;
    remaining -= patch.output.byteLength;
    patches.push(patch.output);
  }
  return { files: [...new Set([...files, ...untracked])], untracked, excerpt: Buffer.concat(patches).toString('utf8'), excerptTruncated };
}

export async function readSummaryHead(cwd: string, signal: AbortSignal): Promise<string | undefined> {
  const env = await buildSummaryGitEnvironment(cwd, signal);
  const result = await runGoalGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'], 256, signal, [0, 128], env);
  return result.code === 0 ? requireSummaryCommit(result.output.toString('utf8').trim()) : undefined;
}

async function resolveRunHead(cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string | undefined> {
  const head = await runGoalGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 256, signal, [0, 1], env);
  if (head.code === 0) return requireSummaryCommit(head.output.toString('utf8').trim());

  const worktree = await goalGitText(cwd, ['rev-parse', '--is-inside-work-tree'], signal, env);
  const ref = await goalGitText(cwd, ['symbolic-ref', '--quiet', 'HEAD'], signal, env);
  if (worktree !== 'true' || !ref.startsWith('refs/heads/')) throw new Error('Summary HEAD is unavailable');
  // A missing commit can also mean a damaged branch. Only a missing branch is unborn.
  const branch = await runGoalGit(cwd, ['show-ref', '--verify', '--quiet', ref], 0, signal, [0, 1], env);
  if (branch.code === 0) throw new Error('Summary HEAD is unavailable');
  return undefined;
}

export async function readRunSummaryHead(cwd: string, signal: AbortSignal): Promise<string | undefined> {
  return resolveRunHead(cwd, await buildSummaryGitEnvironment(cwd, signal), signal);
}

export async function readRunSummaryBase(cwd: string, signal: AbortSignal): Promise<RunSummaryBase> {
  const env = await buildSummaryGitEnvironment(cwd, signal);
  const head = await resolveRunHead(cwd, env, signal);
  if (head !== undefined) return { kind: 'commit', sha: head };
  const empty = await goalGitText(cwd, ['hash-object', '-t', 'tree', '--stdin'], signal, env);
  return { kind: 'empty-tree', tree: requireSummaryCommit(empty) };
}
