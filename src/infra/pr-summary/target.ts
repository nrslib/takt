import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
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
import { isSummaryPng } from './media.js';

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
  readonly requireOpen?: true;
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
  headRefName: z.string(), baseRefName: z.string(), state: z.enum(['OPEN', 'CLOSED', 'MERGED']).optional() });
const gitlabDetails = z.object({ web_url: z.string(), iid: z.number(), source_branch: z.string(), target_branch: z.string(),
  sha: z.string(), diff_refs: z.object({ start_sha: z.string().nullish(), head_sha: z.string().nullish() }).nullish(),
  description: z.string().nullable() });

export class SummaryDiffPending extends Error {
  constructor(readonly head: string, readonly headBranch: string, readonly baseBranch: string) {
    super('GitLab merge request diff is pending');
  }
}

async function gitlab(
  cwd: string, target: SummaryPrTarget, signal: AbortSignal, resource: 'merge-request' | 'project' | 'uploads',
  args: string[],
): Promise<{ stdout: string; project: string }> {
  const runFile = promisify(execFile);
  const { host, repository } = target.gitlab!;
  const env = buildChildProcessEnv();
  const identity = parseRemoteRepositoryUrl(target.repositoryUrl);
  if (identity === undefined || !canUseAmbientVcsToken(identity, 'gitlab', env)) {
    throw new Error('GitLab authentication does not match the summary target');
  }
  delete env.GLAB_DEBUG_HTTP;
  const options = { cwd, env: { ...env, ...GIT_TRACE2_DISABLED }, signal,
    encoding: 'utf8' as const, maxBuffer: 4 * 1024 * 1024, timeout: 15_000 };
  const { stdout: subfolder } = await runFile('glab', ['config', 'get', 'subfolder', '--host', host], options);
  const deployment = subfolder.trim().replace(/^\/+|\/+$/gu, '');
  const project = deployment !== '' && repository.startsWith(`${deployment}/`) ? repository.slice(deployment.length + 1) : repository;
  const projectEndpoint = 'projects/' + encodeURIComponent(project);
  const endpoint = resource === 'merge-request' ? projectEndpoint + '/merge_requests/' + target.number
    : resource === 'uploads' ? projectEndpoint + '/uploads' : projectEndpoint;
  const { stdout } = await runFile('glab', ['api', '--hostname', host, endpoint, ...args], options);
  return { stdout, project };
}

async function inspectGitLab(cwd: string, target: SummaryPrTarget, signal: AbortSignal) {
  const { stdout } = await gitlab(cwd, target, signal, 'merge-request', []);
  const info = gitlabDetails.parse(JSON.parse(stdout));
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
    `url,headRefOid,baseRefOid,headRefName,baseRefName${target.requireOpen ? ',state' : ''}`], cwd, { signal })));
  if (summaryPrTarget(info.url).key !== target.key) throw new Error('GitHub pull request identity changed');
  if (target.requireOpen && info.state !== 'OPEN') throw new Error('The recovered pull request is no longer open');
  return { head: requireSummaryCommit(info.headRefOid), base: requireSummaryCommit(info.baseRefOid),
    headBranch: info.headRefName, baseBranch: info.baseRefName };
}

async function readSummaryBody(cwd: string, target: SummaryPrTarget, signal: AbortSignal): Promise<string> {
  if (target.gitlab !== undefined) return (await inspectGitLab(cwd, target, signal)).description ?? '';
  const result = await runPrCommand(['pr', 'view', target.url, '--json', 'body'], cwd, { signal });
  return z.object({ body: z.string() }).parse(JSON.parse(result)).body;
}

async function verifyPublicationHead(
  cwd: string, target: SummaryPrTarget, observed: RemoteSummaryPr, signal: AbortSignal,
): Promise<void> {
  const current = await inspectSummaryPr(cwd, target, signal);
  if (current.head !== observed.head || current.base !== observed.base
    || current.headBranch !== observed.headBranch || current.baseBranch !== observed.baseBranch) {
    throw new Error('Pull request changed before summary publication');
  }
}

const uploadProject = z.object({
  path_with_namespace: z.string(),
  visibility: z.enum(['private', 'internal', 'public']),
  enforce_auth_checks_on_uploads: z.boolean().optional(),
});
const uploadResponse = z.object({ url: z.string().regex(/^\/uploads\/[a-f0-9]{32}\/takt-screenshot-\d+\.png$/u) });

interface PublishedSummaryTarget {
  readonly target: string;
  readonly head: string;
}

interface ConfirmedSummaryImages extends PublishedSummaryTarget {
  readonly state: 'confirmed';
  readonly images: readonly { index: number; digest: string; reference: string }[];
}

interface UnconfirmedSummaryImages extends PublishedSummaryTarget {
  readonly state: 'unconfirmed';
  readonly text: string;
  readonly digests: readonly string[];
}

interface PartialSummaryImages extends PublishedSummaryTarget, RemoteSummaryPr {
  readonly state: 'partial';
  readonly text: string;
  readonly digests: readonly string[];
  readonly relativeReferences: readonly string[];
  readonly previous: ReadonlyMap<number, string>;
}

export type PublishedSummaryImages = ConfirmedSummaryImages | UnconfirmedSummaryImages | PartialSummaryImages;

function screenshotDigest(image: Buffer): string {
  return createHash('sha256').update(image).digest('hex');
}

function managedImageReferences(
  body: string, provider: 'github' | 'gitlab', text?: string, relativeReferences?: readonly string[],
): Map<number, string | null> | undefined {
  const tokens = marked.lexer(body.replace(/\r\n?/gu, '\n'));
  const starts = tokens.flatMap((token, index) => token.type === 'html' && token.raw.trim() === START ? [index] : []);
  const ends = tokens.flatMap((token, index) => token.type === 'html' && token.raw.trim() === END ? [index] : []);
  const [start] = starts;
  const [end] = ends;
  if (starts.length !== 1 || ends.length !== 1 || start === undefined || end === undefined || end <= start) return undefined;
  const block = tokens.slice(start + 1, end).map((token) => token.raw).join('');
  if (text !== undefined && !block.startsWith(text + '\n')) return undefined;
  const suffix = text === undefined ? block : block.slice(text.length);
  const pattern = provider === 'github'
    ? /^!\[Screenshot ([1-9]\d*)\]\(https:\/\/[^\s()]+\)$/u
    : /^!\[Screenshot ([1-9]\d*)\]\(\/uploads\/[a-f0-9]{32}\/takt-screenshot-\d+\.png\)$/u;
  const references = new Map<number, string | null>();
  const seen = new Set<number>();
  // Only standalone top-level image paragraphs inside the management block count.
  for (const token of marked.lexer(suffix)) {
    const reference = token.raw.trim();
    const matched = token.type === 'paragraph' ? pattern.exec(reference) : null;
    const relativeIndex = token.type === 'paragraph' ? relativeReferences?.indexOf(reference) : undefined;
    const index = matched === null ? relativeIndex : Number(matched[1]) - 1;
    if (index === undefined || index === -1) {
      if (relativeReferences !== undefined && token.type !== 'space') return undefined;
      continue;
    }
    if (seen.has(index)) references.delete(index);
    else references.set(index, matched === null ? null : reference);
    seen.add(index);
  }
  return references;
}

function recoveredPartialImageReferences(partial: PartialSummaryImages, body: string): Map<number, string> | undefined {
  const current = managedImageReferences(body, 'github', partial.text, partial.relativeReferences);
  return current === undefined ? undefined : new Map([...current].flatMap(([index, uploaded]) => {
    const reference = uploaded ?? partial.previous.get(index);
    return reference === undefined ? [] : [[index, reference] as const];
  }));
}

function retainedImageReferences(
  retained: PublishedSummaryImages | undefined, target: SummaryPrTarget, observed: RemoteSummaryPr,
  digests: readonly string[], body: string,
): Map<number, string> {
  if (retained?.target !== target.key || retained.head !== observed.head) return new Map();
  if (retained.state !== 'confirmed') {
    if (target.gitlab !== undefined) return new Map();
    const current = retained.state === 'partial' ? recoveredPartialImageReferences(retained, body)
      : managedImageReferences(body, 'github', retained.text, []);
    if (current === undefined) return new Map();
    return new Map([...current].flatMap(([index, reference]) =>
      reference !== null && digests[index] !== undefined && digests[index] === retained.digests[index]
        ? [[index, reference] as const] : []));
  }
  const current = managedImageReferences(body, target.gitlab === undefined ? 'github' : 'gitlab');
  return new Map(retained.images.flatMap(({ index, digest, reference }) =>
    digests[index] === digest && current?.get(index) === reference ? [[index, reference] as const] : []));
}

async function uploadGitLabImages(
  cwd: string, target: SummaryPrTarget, observed: RemoteSummaryPr, signal: AbortSignal, files: readonly string[],
): Promise<Map<number, string>> {
  const references = new Map<number, string>();
  try {
    const { stdout, project } = await gitlab(cwd, target, signal, 'project', []);
    const permissions = uploadProject.parse(JSON.parse(stdout));
    if (project !== permissions.path_with_namespace
      || (permissions.visibility !== 'public' && permissions.enforce_auth_checks_on_uploads !== true)) return references;
  } catch {
    return references;
  }
  for (const [index, file] of files.entries()) {
    await verifyPublicationHead(cwd, target, observed, signal);
    try {
      const { stdout } = await gitlab(cwd, target, signal, 'uploads', ['--method', 'POST', '--form', 'file=@' + file]);
      const { url } = uploadResponse.parse(JSON.parse(stdout));
      references.set(index, '![Screenshot ' + (index + 1) + '](' + url + ')');
    } catch {
      signal.throwIfAborted();
    }
  }
  return references;
}

function publishedImageResults(
  target: SummaryPrTarget, observed: RemoteSummaryPr, digests: readonly string[],
  fresh: ReadonlyMap<number, string | null> | undefined, retained?: ReadonlyMap<number, string>,
): ConfirmedSummaryImages {
  return {
    state: 'confirmed',
    target: target.key,
    head: observed.head,
    images: digests.flatMap((digest, index) => {
      const reference = fresh?.get(index) ?? retained?.get(index);
      return reference === undefined ? [] : [{ index, digest, reference }];
    }),
  };
}

function confirmedGitHubAttachmentWrite(error: unknown, target: SummaryPrTarget): boolean {
  if (!(error instanceof Error) || !('stdout' in error) || typeof error.stdout !== 'string') return false;
  // gh prints the PR URL after writing the body, even if some uploads failed.
  const url = error.stdout.trim();
  if (!/^https:\/\/[^\s?#]+$/u.test(url)) return false;
  try {
    return summaryPrTarget(url).key === target.key;
  } catch {
    return false;
  }
}

type AttachmentFinalization = ConfirmedSummaryImages | PartialSummaryImages;
type AttachmentAttemptResult = AttachmentFinalization | 'retry';
export type SummaryEditAuthorization = () => Promise<void>;
export type RunPublicationAttempt = <T>(attempt: (authorize?: SummaryEditAuthorization) => Promise<T>) => Promise<T>;

export async function completePartialGitHubAttachment(
  cwd: string, target: SummaryPrTarget, partial: PartialSummaryImages, signal: AbortSignal,
  runAttempt: RunPublicationAttempt,
): Promise<AttachmentFinalization> {
  if (target.gitlab !== undefined || target.key !== partial.target) return partial;
  try {
    while (!signal.aborted) {
      const result = await runAttempt<AttachmentAttemptResult>(async (authorize) => {
        let body: string;
        try {
          body = await readSummaryBody(cwd, target, signal);
        } catch {
          return 'retry';
        }
        const references = recoveredPartialImageReferences(partial, body);
        if (references === undefined) return partial;
        const publication = publishedImageResults(target, partial, partial.digests, references);
        await writePublicSummary(cwd, target, partial,
          [partial.text, ...publication.images.map(({ reference }) => reference)].join('\n\n'), body, signal, authorize);
        return publication;
      });
      if (result !== 'retry') return result;
      await sleep(250, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return partial;
}

async function publishGitHubImages(
  cwd: string, target: SummaryPrTarget, observed: RemoteSummaryPr, text: string, temporary: string,
  screenshots: readonly Buffer[], digests: readonly string[], signal: AbortSignal, runAttempt: RunPublicationAttempt,
  retained: PublishedSummaryImages | undefined,
): Promise<PublishedSummaryImages> {
  const workingDirectories = [cwd, await realpath(cwd)];
  const initial = await runAttempt(async (authorize) => {
    const body = await readSummaryBody(cwd, target, signal);
    const files = githubAttachmentPaths(temporary, workingDirectories, replacePublicSummary(body, text), screenshots.length);
    for (const [index, image] of screenshots.entries()) await writeFile(files[index]!, image, { mode: 0o600 });
    const relativeReferences = files.map((file, index) => '![Screenshot ' + (index + 1) + '](./' + basename(file) + ')');
    const bodyFile = join(temporary, 'body.md');
    const previous = retainedImageReferences(retained, target, observed, digests, body);
    await writeFile(bodyFile, replacePublicSummary(body, [text, ...relativeReferences].join('\n\n')), { mode: 0o600 });
    await verifyPublicationHead(cwd, target, observed, signal);
    const attachments = files.flatMap((file) => ['--attach', file]);
    await authorize?.();
    signal.throwIfAborted();
    let result: 'succeeded' | 'partial' | 'failed' = 'succeeded';
    try {
      await runPrCommand(['pr', 'edit', target.url, '--body-file', bodyFile, ...attachments], cwd,
        { signal, includeStdoutOnNonzeroExit: true });
    } catch (error) {
      signal.throwIfAborted();
      result = confirmedGitHubAttachmentWrite(error, target) ? 'partial' : 'failed';
    }
    const referencesBeforeUpload = managedImageReferences(body, 'github');
    return { result, referencesBeforeUpload, relativeReferences, previous };
  });
  if (initial.result === 'partial') {
    return completePartialGitHubAttachment(cwd, target, {
      ...observed, state: 'partial', target: target.key, text, digests,
      relativeReferences: initial.relativeReferences, previous: initial.previous,
    }, signal, runAttempt);
  }
  if (initial.result === 'failed') {
    return runAttempt(async (authorize) => {
      const body = await readSummaryBody(cwd, target, signal);
      const current = managedImageReferences(body, 'github', text, initial.relativeReferences);
      const fresh = new Map<number, string>();
      const previous = retainedImageReferences(retained, target, observed, digests, body);
      for (const [index, reference] of current ?? []) {
        if (reference === null) {
          // Our unique relative reference still occupies the slot after the upload attempt.
          const retainedReference = initial.previous.get(index);
          if (retainedReference !== undefined) previous.set(index, retainedReference);
        } else if (reference !== initial.referencesBeforeUpload?.get(index)) {
          fresh.set(index, reference);
        }
      }
      const publication = publishedImageResults(target, observed, digests, fresh, previous);
      await writePublicSummary(cwd, target, observed, summaryWithImageLinks(text, publication), body, signal, authorize);
      return publication;
    });
  }
  const latestBody = await readSummaryBody(cwd, target, signal).catch(() => {
    signal.throwIfAborted();
    return undefined;
  });
  return latestBody === undefined ? { state: 'unconfirmed', target: target.key, head: observed.head, text, digests }
    : publishedImageResults(target, observed, digests, managedImageReferences(latestBody, 'github', text));
}

function summaryWithImageLinks(text: string, publication: ConfirmedSummaryImages): string {
  return [text, ...publication.images.map(({ reference }) => reference)].join('\n\n');
}

async function publishWithImages(
  cwd: string, target: SummaryPrTarget, observed: RemoteSummaryPr, text: string,
  screenshots: readonly Buffer[], signal: AbortSignal, runAttempt: RunPublicationAttempt,
  retained: PublishedSummaryImages | undefined,
): Promise<PublishedSummaryImages> {
  const digests = screenshots.map(screenshotDigest);
  const temporary = await mkdtemp(join(tmpdir(), 'takt-summary-publication-'));
  try {
    if (target.gitlab === undefined) {
      return await publishGitHubImages(cwd, target, observed, text, temporary, screenshots, digests, signal, runAttempt, retained);
    }
    const files = screenshots.map((_, index) => join(temporary, 'takt-screenshot-' + (index + 1) + '.png'));
    for (const [index, image] of screenshots.entries()) await writeFile(files[index]!, image, { mode: 0o600 });
    const fresh = await uploadGitLabImages(cwd, target, observed, signal, files);
    return await runAttempt(async (authorize) => {
      const body = await readSummaryBody(cwd, target, signal);
      const previous = retainedImageReferences(retained, target, observed, digests, body);
      const publication = publishedImageResults(target, observed, digests, fresh, previous);
      await writePublicSummary(cwd, target, observed, summaryWithImageLinks(text, publication), body, signal, authorize);
      return publication;
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function githubAttachmentPaths(directory: string, workingDirectories: readonly string[], body: string, count: number): string[] {
  const occupied = new Set<string>();
  // gh resolves Markdown destinations from the body file and from its working directory.
  const bases = new Set([directory, ...workingDirectories]);
  marked.walkTokens(marked.lexer(body, { gfm: false }), (token) => {
    if (token.type !== 'link' && token.type !== 'image') return;
    const spellings = [token.href];
    try {
      spellings.push(decodeURIComponent(token.href));
    } catch {
      // A malformed percent escape still leaves the literal spelling.
    }
    for (const spelling of spellings) {
      for (const base of bases) occupied.add(resolve(base, spelling));
    }
  });
  const prefix = 'takt-' + randomUUID();
  return Array.from({ length: count }, (_, index) => {
    const stem = prefix + '-' + (index + 1);
    let file = join(directory, stem + '.png');
    for (let suffix = 2; occupied.has(resolve(file)); suffix += 1) {
      file = join(directory, stem + '-' + suffix + '.png');
    }
    return file;
  });
}

async function writePublicSummary(
  cwd: string, target: SummaryPrTarget, observed: RemoteSummaryPr, text: string | undefined, previous: string, signal: AbortSignal,
  authorize: SummaryEditAuthorization | undefined,
): Promise<void> {
  const body = replacePublicSummary(previous, text);
  if (body === previous) return;
  await verifyPublicationHead(cwd, target, observed, signal);
  await authorize?.();
  signal.throwIfAborted();
  if (target.gitlab !== undefined) {
    await gitlab(cwd, target, signal, 'merge-request', ['--method', 'PUT', '--raw-field', 'description=' + body]);
  } else {
    await runPrCommand(['pr', 'edit', target.url, '--body', body], cwd, { signal });
  }
}

export async function updatePublicSummary(
  cwd: string, target: SummaryPrTarget, observed: RemoteSummaryPr, text: string | undefined, signal: AbortSignal,
  runAttempt: RunPublicationAttempt, screenshots?: readonly string[], retained?: PublishedSummaryImages,
): Promise<PublishedSummaryImages | undefined> {
  const images = (screenshots ?? []).map((image) => Buffer.from(image, 'base64')).filter(isSummaryPng);
  if (text !== undefined && images.length > 0) {
    return publishWithImages(cwd, target, observed, text, images, signal, runAttempt, retained);
  }
  await runAttempt(async (authorize) => {
    const previous = await readSummaryBody(cwd, target, signal);
    await writePublicSummary(cwd, target, observed, text, previous, signal, authorize);
  });
  return undefined;
}
