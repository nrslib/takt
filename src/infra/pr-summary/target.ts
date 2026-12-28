import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { marked } from 'marked';
import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';
import { canUseAmbientVcsToken } from '../git/repository-env.js';
import { detectVcsProviderFromHostname, getOriginRemoteUrl, parseRemoteRepositoryUrl } from '../git/detect.js';
import { resolveConfigValue } from '../config/resolveConfigValue.js';
import { z } from 'zod/v4';
import { parseGitHubPullRequestTarget } from '../github/pull-request-target.js';
import { runPrCommand } from '../github/pr-command.js';
import { GIT_TRACE2_DISABLED } from '../task/git-environment-settings.js';
import { requireSummaryCommit } from './git.js';

const START = '<!-- takt:pr-summary:start -->';
const END = '<!-- takt:pr-summary:end -->';

export function replacePublicSummary(body: string, text: string | undefined): string {
  const normalized = body.replace(/\r\n?/gu, '\n');
  const originalOffset = (offset: number) => {
    const prefix = normalized.slice(0, offset);
    const newlineCount = prefix.split('\n').length - 1;
    if (newlineCount === 0) return offset;
    const lines = [...body.matchAll(/\r\n|\r|\n/gu)];
    const lastNewline = lines[newlineCount - 1]!;
    return lastNewline.index + lastNewline[0].length + prefix.length - prefix.lastIndexOf('\n') - 1;
  };
  let cursor = 0;
  const starts: number[] = [];
  const ends: number[] = [];
  let insertion = normalized.length;
  for (const token of marked.lexer(normalized)) {
    const offset = normalized.indexOf(token.raw, cursor);
    if (offset === -1) throw new Error('Cannot safely locate pull request content');
    cursor = offset + token.raw.length;
    if (token.type === 'html' && token.raw.trim() === START) starts.push(offset);
    if (token.type === 'html' && token.raw.trim() === END) ends.push(offset + token.raw.indexOf(END) + END.length);
    if (token.type !== 'code' || normalized.slice(cursor).trim() !== '') continue;
    const lines = token.raw.trimEnd().split('\n');
    const opening = /^ {0,3}(`{3,}|~{3,})/u.exec(lines[0]!);
    if (opening !== null) {
      const marker = opening[1]!;
      const closing = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`, 'u');
      if (lines.length === 1 || !closing.test(lines.at(-1)!)) insertion = offset;
    }
  }
  const block = text === undefined ? '' : [START, text, END].join('\n');
  if (starts.length === 0 && ends.length === 0) {
    if (block === '') return body;
    const split = originalOffset(insertion);
    return [body.slice(0, split), block, body.slice(split)].filter(Boolean).join('\n\n');
  }
  if (starts.length !== 1 || ends.length !== 1 || starts[0]! >= ends[0]!) {
    throw new Error('Pull request has ambiguous summary markers');
  }
  return body.slice(0, originalOffset(starts[0]!)) + block + body.slice(originalOffset(ends[0]!));
}

export interface SummaryPrTarget {
  readonly url: string;
  readonly key: string;
  readonly repositoryUrl: string;
  readonly number: number;
  readonly gitlab?: { readonly host: string; readonly repository: string };
}

export function summaryPrTarget(value: string): SummaryPrTarget {
  const url = new URL(value);
  const mr = /^\/([\w.-]+(?:\/[\w.-]+)+)\/-\/merge_requests\/([1-9]\d*)\/?$/u.exec(url.pathname);
  if (mr === null) {
    const target = parseGitHubPullRequestTarget(value);
    if (!/^[\w.-]+$/u.test(target.owner) || !/^[\w.-]+$/u.test(target.repo)) throw new Error('Invalid summary repository');
    return { url: target.url, number: target.number, key: target.url.toLowerCase(),
      repositoryUrl: `${url.origin}/${target.owner}/${target.repo}` };
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !Number.isSafeInteger(Number(mr[2]))) {
    throw new Error('Invalid GitLab merge request URL');
  }
  const repository = mr[1]!;
  const number = Number(mr[2]);
  const canonical = `${url.origin}/${repository}/-/merge_requests/${number}`;
  return { url: canonical, key: canonical, number, repositoryUrl: `${url.origin}/${repository}`,
    gitlab: { host: url.host, repository } };
}

export interface SummaryPrSelection {
  readonly number?: number;
  readonly repo?: string;
  readonly publishedUrl?: string;
}

function configuredOrigin(cwd: string) {
  try {
    const url = execFileSync('git', ['config', '--get', 'remote.origin.url'], {
      cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, ...GIT_TRACE2_DISABLED },
    });
    return parseRemoteRepositoryUrl(url);
  } catch {
    return parseRemoteRepositoryUrl(getOriginRemoteUrl(cwd) ?? '');
  }
}

export function verifySummaryPrTarget(cwd: string, value: string, selection: SummaryPrSelection): SummaryPrTarget {
  const target = summaryPrTarget(value);
  const remote = parseRemoteRepositoryUrl(target.repositoryUrl);
  if (remote === undefined) throw new Error('Invalid summary repository');
  const env = buildChildProcessEnv();
  const origin = configuredOrigin(cwd);
  const supplied = selection.publishedUrl === undefined ? undefined : summaryPrTarget(selection.publishedUrl);
  const provider = supplied !== undefined || selection.repo !== undefined ? 'github'
    : resolveConfigValue(cwd, 'vcsProvider') ?? detectVcsProviderFromHostname(origin?.hostname ?? '') ?? 'github';
  const repo = selection.repo ?? (provider === 'github' ? env.GH_REPO : undefined);
  const expected = supplied === undefined
    ? repo === undefined ? origin : parseRemoteRepositoryUrl(repo.includes('://') ? repo
      : `https://${repo.split('/').length === 2 ? `${origin?.webHost ?? 'github.com'}/` : ''}${repo}`)
    : parseRemoteRepositoryUrl(supplied.repositoryUrl);
  const samePath = provider === 'github' ? expected?.path.toLowerCase() === remote.path.toLowerCase()
    : expected?.path === remote.path;
  if ((target.gitlab === undefined) !== (provider === 'github')
    || (supplied !== undefined && supplied.key !== target.key)
    || (selection.number !== undefined && selection.number !== target.number)
    || expected?.webHost !== remote.webHost || expected.webScheme !== remote.webScheme || !samePath
    || !canUseAmbientVcsToken(remote, provider, env)) {
    throw new Error('Summary target does not match the selected pull request');
  }
  return target;
}

interface RemoteSummaryPr {
  readonly head: string;
  readonly base: string;
  readonly headBranch: string;
  readonly baseBranch: string;
}
const githubDetails = z.object({ url: z.string(), headRefOid: z.string(), baseRefOid: z.string(),
  headRefName: z.string(), baseRefName: z.string() });
const gitlabDetails = z.object({ web_url: z.string(), iid: z.number(), source_branch: z.string(), target_branch: z.string(),
  sha: z.string(), diff_refs: z.object({ start_sha: z.string().nullish(), head_sha: z.string().nullish() }).nullish(),
  description: z.string().nullable() });

export class SummaryDiffPending extends Error {
  constructor(readonly head: string, readonly headBranch: string, readonly baseBranch: string) {
    super('GitLab merge request diff is pending');
  }
}

async function gitlab(cwd: string, target: SummaryPrTarget, signal: AbortSignal, description?: string): Promise<string> {
  const runFile = promisify(execFile);
  const { host, repository } = target.gitlab!;
  const env = buildChildProcessEnv();
  const identity = parseRemoteRepositoryUrl(target.repositoryUrl);
  if (identity === undefined || !canUseAmbientVcsToken(identity, 'gitlab', env)) {
    throw new Error('GitLab authentication does not match the summary target');
  }
  const options = { cwd, env: { ...env, ...GIT_TRACE2_DISABLED }, signal,
    encoding: 'utf8' as const, maxBuffer: 4 * 1024 * 1024, timeout: 15_000 };
  const { stdout: subfolder } = await runFile('glab', ['config', 'get', 'subfolder', '--host', host], options);
  const deployment = subfolder.trim().replace(/^\/+|\/+$/gu, '');
  const project = deployment !== '' && repository.startsWith(`${deployment}/`) ? repository.slice(deployment.length + 1) : repository;
  const endpoint = `projects/${encodeURIComponent(project)}/merge_requests/${target.number}`;
  const edit = description === undefined ? [] : ['--method', 'PUT', '--raw-field', `description=${description}`];
  const { stdout } = await runFile('glab', ['api', '--hostname', host, endpoint, ...edit], options);
  return stdout;
}

async function inspectGitLab(cwd: string, target: SummaryPrTarget, signal: AbortSignal) {
  const info = gitlabDetails.parse(JSON.parse(await gitlab(cwd, target, signal)));
  if (summaryPrTarget(info.web_url).key !== target.key || info.iid !== target.number) {
    throw new Error('GitLab merge request identity changed');
  }
  const head = requireSummaryCommit(info.sha);
  const { start_sha: base, head_sha: diffHead } = info.diff_refs ?? {};
  if (base) requireSummaryCommit(base);
  if (diffHead && requireSummaryCommit(diffHead) !== head) throw new Error('GitLab merge request diff head changed');
  if (!base || !diffHead) throw new SummaryDiffPending(head, info.source_branch, info.target_branch);
  return { head, base, headBranch: info.source_branch, baseBranch: info.target_branch, description: info.description };
}

export async function inspectSummaryPr(cwd: string, target: SummaryPrTarget, signal: AbortSignal): Promise<RemoteSummaryPr> {
  if (target.gitlab !== undefined) {
    return inspectGitLab(cwd, target, signal);
  }
  const info = githubDetails.parse(JSON.parse(await runPrCommand(['pr', 'view', target.url, '--json',
    'url,headRefOid,baseRefOid,headRefName,baseRefName'], cwd, { signal })));
  if (summaryPrTarget(info.url).key !== target.key) throw new Error('GitHub pull request identity changed');
  return { head: requireSummaryCommit(info.headRefOid), base: requireSummaryCommit(info.baseRefOid),
    headBranch: info.headRefName, baseBranch: info.baseRefName };
}

export async function updatePublicSummary(
  cwd: string, target: SummaryPrTarget, observed: RemoteSummaryPr, text: string | undefined, signal: AbortSignal,
): Promise<void> {
  const previous = target.gitlab === undefined
    ? z.object({ body: z.string() }).parse(JSON.parse(await runPrCommand(
      ['pr', 'view', target.url, '--json', 'body'], cwd, { signal },
    ))).body
    : (await inspectGitLab(cwd, target, signal)).description ?? '';
  const body = replacePublicSummary(previous, text);
  if (body === previous) return;
  const current = await inspectSummaryPr(cwd, target, signal);
  if (current.head !== observed.head || current.base !== observed.base
    || current.headBranch !== observed.headBranch || current.baseBranch !== observed.baseBranch) {
    throw new Error('Pull request changed before summary publication');
  }
  if (target.gitlab !== undefined) await gitlab(cwd, target, signal, body);
  else await runPrCommand(['pr', 'edit', target.url, '--body', body], cwd, { signal });
}
