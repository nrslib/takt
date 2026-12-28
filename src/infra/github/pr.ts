import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';
/**
 * GitHub Pull Request utilities
 *
 * Creates PRs via `gh` CLI for CI/CD integration.
 */

import { execFile, execFileSync } from 'node:child_process';
import { z } from 'zod';
import { PrHeadObservationMismatchError, PrStatusTimeoutError, type PrDetails } from '../../core/workflow/system/pr-execution-context.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';
import { fetchPaginatedApi } from '../git/paginated-api.js';
import { isTaktManagedPrBody } from '../git/format.js';
import { GIT_TRACE2_DISABLED } from '../task/git-environment-settings.js';
import { checkGhCli } from './issue.js';
import { resolveRepositoryNameWithOwner } from './repository.js';
import { assertGitHubPullRequestTarget, resolvePublishedPrRepositoryUrl, type GitHubPullRequestTarget } from './pull-request-target.js';
import type {
  CreatePrOptions,
  CreatePrResult,
  ExistingPr,
  CommentResult,
  MergeResult,
  PrListItem,
  PrSelectionData,
  ListOpenPrsOptions,
  PrReviewData,
  PrReviewComment,
  PrReviewThreadState,
} from '../git/types.js';

const log = createLogger('github-pr');
export { fetchPrStatus } from './pr-status.js';

/**
 * Find an open PR for the given branch.
 * Returns undefined if no PR exists.
 */
export function findExistingPr(branch: string, cwd: string, repo?: string): ExistingPr | undefined {
  const ghStatus = checkGhCli(cwd);
  if (!ghStatus.available) return undefined;

  try {
    const args = ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url', '--limit', '1'];
    if (repo !== undefined) args.push('--repo', repo);
    const output = execFileSync(
      'gh', args,
      { cwd, env: { ...buildChildProcessEnv(), ...GIT_TRACE2_DISABLED }, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const prs = JSON.parse(output) as ExistingPr[];
    return prs[0];
  } catch (e) {
    log.debug('gh pr list failed, treating as no PR', { error: getErrorMessage(e) });
    return undefined;
  }
}

interface GhPrListResponseItem {
  number: number;
  state: 'open' | 'closed';
  user: { login: string };
  base: { ref: string; repo: { full_name: string } | null };
  head: { ref: string; repo: { full_name: string } | null };
  body: string | null;
  labels: Array<{ name: string }>;
  draft: boolean;
  updated_at: string;
}

const OPEN_PRS_PER_PAGE = 100;
const OPEN_PR_NUMBERS_QUERY = `
query($owner:String!, $name:String!, $endCursor:String) {
  repository(owner:$owner, name:$name) {
    pullRequests(first:100, after:$endCursor, states:OPEN,
      orderBy:{field:CREATED_AT, direction:ASC}) {
      nodes { number }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;
const REVIEW_THREADS_PER_PAGE = 100;
const REVIEW_THREAD_COMMENTS_PER_PAGE = 100;
const COMMIT_STATUSES_PER_PAGE = 100;
const COMMIT_STATUS_PAGINATION_HARD_CAP = 100;
const GRAPHQL_PAGINATION_HARD_CAP = 100;
// 100 bodies × 65,536 UTF-16 code units × 6 escaped JSON bytes is about 37.5 MiB.
const GITHUB_LARGE_RESPONSE_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const GITHUB_PR_NUMBERS_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const DELETED_GITHUB_USER_AUTHOR = 'deleted GitHub user';
const CODERABBIT_LOGIN = 'coderabbitai';
const CODERABBIT_RATE_LIMIT_START = '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->';
const CODERABBIT_RATE_LIMIT_END = '<!-- end of auto-generated comment: rate limited by coderabbit.ai -->';
const COMPLETED_REVIEW_STATES = new Set(['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED']);

export interface CodeRabbitReviewThread {
  id: string;
  author: string;
  body: string;
  replies: Array<{ author: string; body: string }>;
  path: string;
  line?: number;
  url: string;
  isOutdated: boolean;
}

export interface CodeRabbitReviewStatus {
  headSha: string;
  hasCodeRabbitPost: boolean;
  hasCodeRabbitReviewActivity?: true;
  hasCodeRabbitThreadReplyActivity?: true;
  hasUnknownCodeRabbitThreadActivity?: true;
  hasUnknownCodeRabbitPostActivity?: true;
  reviewedHeadShas: string[];
  reviewRateLimit?: { retryAt?: number };
  reviewSkipped?: true;
}

export interface CacciaPullRequestDetails {
  number: number;
  prUrl: string;
  title: string;
  body: string;
  headBranch: string;
  baseBranch?: string;
  headSha: string;
  headRepositoryUrl: string;
  headRepositoryPushUrls: string[];
}

export function listOpenPrNumbers(cwd: string): number[] {
  const [owner, name] = resolveRepositoryNameWithOwner(cwd).split('/');
  if (!owner || !name) throw new Error('Invalid GitHub repository name');
  const numbers: number[] = [];
  const seenNumbers = new Set<number>();
  const seenCursors = new Set<string>();
  let endCursor: string | undefined;

  while (true) {
    const raw = execFileSync('gh', [
      'api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`,
      ...(endCursor === undefined ? [] : ['-f', `endCursor=${endCursor}`]),
      '-f', `query=${OPEN_PR_NUMBERS_QUERY}`,
    ], { cwd, env: buildChildProcessEnv(), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: GITHUB_PR_NUMBERS_MAX_BUFFER_BYTES });
    const response = JSON.parse(raw) as {
      data?: { repository?: { pullRequests?: {
        nodes?: Array<{ number?: unknown } | null>;
        pageInfo?: { hasNextPage?: unknown; endCursor?: unknown };
      } } };
      errors?: Array<{ message: string }>;
    };
    if (response.errors?.length) throw new Error(response.errors.map((error) => error.message).join('; '));
    const page = response.data?.repository?.pullRequests;
    if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error('Missing GitHub open PR pagination data');
    }
    for (const node of page.nodes) {
      const number = node?.number;
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) {
        throw new Error('Invalid GitHub open PR number');
      }
      if (!seenNumbers.has(number)) {
        seenNumbers.add(number);
        numbers.push(number);
      }
    }
    if (!page.pageInfo.hasNextPage) return numbers;
    const nextCursor = page.pageInfo.endCursor;
    if (typeof nextCursor !== 'string' || !nextCursor || seenCursors.has(nextCursor)) {
      throw new Error('Invalid GitHub open PR pagination cursor');
    }
    seenCursors.add(nextCursor);
    endCursor = nextCursor;
  }
}

export function fetchPrListItem(prNumber: number, cwd: string): PrListItem | undefined {
  const raw = execFileSync('gh', ['api', `repos/{owner}/{repo}/pulls/${prNumber}`], {
    env: buildChildProcessEnv(),
    cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: GITHUB_LARGE_RESPONSE_MAX_BUFFER_BYTES,
  });
  const response = JSON.parse(raw) as GhPrListResponseItem;
  if (response.number !== prNumber || !['open', 'closed'].includes(response.state)) {
    throw new Error(`Invalid pull request #${prNumber} details`);
  }
  return response.state === 'open' ? toPrListItem(response) : undefined;
}

const prSelectionDetailsSchema = z.object({
  number: z.number().int().positive().safe(),
  title: z.string().min(1),
  body: z.string().nullable(),
  changed_files: z.number().int().nonnegative().safe(),
});
const prSelectionFilesSchema = z.array(z.object({ filename: z.string().min(1) }));

export function fetchPrSelectionData(prNumber: number, cwd: string): PrSelectionData {
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
    throw new Error('PR number must be a positive safe integer');
  }
  const repo = resolveRepositoryNameWithOwner(cwd);
  const endpoint = `repos/${repo}/pulls/${prNumber}`;
  const raw = execFileSync('gh', ['api', endpoint], {
    env: buildChildProcessEnv(),
    cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: GITHUB_LARGE_RESPONSE_MAX_BUFFER_BYTES,
  });
  const details = prSelectionDetailsSchema.parse(JSON.parse(raw) as unknown);
  if (details.number !== prNumber) throw new Error('PR selection metadata refers to a different PR');
  const files = Array.from(fetchPaginatedApi<string>({
    command: 'gh', cwd, context: `pull request #${prNumber} files`, allPages: true,
    maxBuffer: GITHUB_LARGE_RESPONSE_MAX_BUFFER_BYTES,
    initialEndpoint: `${endpoint}/files?per_page=${OPEN_PRS_PER_PAGE}&page=1`,
    parsePage: (body) => prSelectionFilesSchema.parse(JSON.parse(body) as unknown).map((file) => file.filename),
  }));
  if (files.length !== details.changed_files || new Set(files).size !== files.length) {
    throw new Error(`Incomplete file list for pull request #${prNumber}`);
  }
  return { number: details.number, title: details.title, body: details.body ?? '', files };
}

export function listOpenPrs(cwd: string, options?: { readonly allPages?: false }): PrListItem[];
export function listOpenPrs(cwd: string, options: { readonly allPages: true }): Iterable<PrListItem>;
export function listOpenPrs(cwd: string, options: ListOpenPrsOptions | undefined): Iterable<PrListItem>;
export function listOpenPrs(cwd: string, options?: ListOpenPrsOptions): Iterable<PrListItem> {
  const repo = resolveRepositoryNameWithOwner(cwd);
  const query = options?.allPages === true ? 'state=open&sort=created&direction=asc' : 'state=open';
  const prs = fetchPaginatedApi<GhPrListResponseItem>({
    command: 'gh',
    cwd,
    context: 'open pull request list',
    allPages: options?.allPages,
    maxBuffer: GITHUB_LARGE_RESPONSE_MAX_BUFFER_BYTES,
    initialEndpoint: `repos/${repo}/pulls?${query}&per_page=${OPEN_PRS_PER_PAGE}&page=1`,
    parsePage: (body) => JSON.parse(body) as GhPrListResponseItem[],
  });

  const items = toPrListItems(prs, options?.allPages === true);
  return options?.allPages === true ? items : Array.from(items);
}

function* toPrListItems(prs: Iterable<GhPrListResponseItem>, openOnly: boolean): Generator<PrListItem> {
  for (const pr of prs) {
    if (openOnly && pr.state !== 'open') continue;
    yield toPrListItem(pr);
  }
}

function toPrListItem(pr: GhPrListResponseItem): PrListItem {
  return {
    number: pr.number,
    author: pr.user.login,
    base_branch: pr.base.ref,
    head_branch: pr.head.ref,
    managed_by_takt: isTaktManagedPrBody(pr.body),
    labels: pr.labels.map((label) => label.name),
    same_repository: pr.head.repo?.full_name === pr.base.repo?.full_name,
    draft: pr.draft,
    updated_at: pr.updated_at,
  };
}

export function commentOnPr(prNumber: number, body: string, cwd: string, target?: GitHubPullRequestTarget): CommentResult {
  const ghStatus = checkGhCli(cwd);
  if (!ghStatus.available) {
    return { success: false, error: ghStatus.error };
  }

  try {
    execFileSync('gh', ['pr', 'comment', target?.url ?? String(prNumber), '--body', body], {
      cwd,
      env: buildChildProcessEnv(),
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { success: true };
  } catch (err) {
    const errorMessage = getErrorMessage(err);
    log.error('PR comment failed', { error: errorMessage });
    return { success: false, error: errorMessage };
  }
}

/** JSON fields requested from `gh pr view` for review data */
const PR_REVIEW_JSON_FIELDS = 'number,title,body,url,headRefName,baseRefName,comments,reviews,files';

/** Raw shape returned by `gh pr view --json` for review data */
interface GhPrViewReviewResponse {
  number: number;
  title: string;
  body: string;
  url: string;
  headRefName: string;
  baseRefName?: string;
  comments: Array<{ author: { login: string }; body: string }>;
  reviews: Array<{
    author: { login: string };
    body: string;
  }>;
  files: Array<{ path: string }>;
}

const REVIEW_THREADS_QUERY = `
query($owner:String!, $repo:String!, $number:Int!, $endCursor:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      reviewThreads(first:${REVIEW_THREADS_PER_PAGE}, after:$endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          resolvedBy { login }
          comments(first:${REVIEW_THREAD_COMMENTS_PER_PAGE}) {
            pageInfo { hasNextPage endCursor }
            nodes {
              path
              line
              originalLine
              body
              url
              author { login }
            }
          }
        }
      }
    }
  }
}
`;

const REVIEW_THREAD_COMMENTS_QUERY = `
query($threadId:ID!, $commentsEndCursor:String) {
  node(id:$threadId) {
    ... on PullRequestReviewThread {
      comments(first:${REVIEW_THREAD_COMMENTS_PER_PAGE}, after:$commentsEndCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          path
          line
          originalLine
          body
          url
          author { login }
        }
      }
    }
  }
}
`;

const CODERABBIT_REVIEWS_QUERY = `
query($owner:String!, $repo:String!, $number:Int!, $endCursor:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      reviews(first:${REVIEW_THREADS_PER_PAGE}, after:$endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          author { login }
          state
          submittedAt
          commit { oid }
        }
      }
    }
  }
}
`;

const CODERABBIT_ISSUE_COMMENTS_QUERY = `
query($owner:String!, $repo:String!, $number:Int!, $endCursor:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      comments(first:${REVIEW_THREADS_PER_PAGE}, after:$endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          author { login }
          body
          updatedAt
        }
      }
    }
  }
}
`;

const CODERABBIT_THREAD_STARTERS_QUERY = `
query($owner:String!, $repo:String!, $number:Int!, $endCursor:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      reviewThreads(first:${REVIEW_THREADS_PER_PAGE}, after:$endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          comments(first:1) {
            pageInfo { hasNextPage endCursor }
            nodes { author { login } }
          }
        }
      }
    }
  }
}
`;

const CODERABBIT_REVIEW_THREAD_PRESENCE_QUERY = `
query($owner:String!, $repo:String!, $number:Int!, $endCursor:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      headRefOid
      reviewThreads(first:${REVIEW_THREADS_PER_PAGE}, after:$endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          comments(first:1) {
            nodes { author { login } }
          }
        }
      }
    }
  }
}
`;

const CODERABBIT_REVIEW_THREADS_QUERY = `
query($owner:String!, $repo:String!, $number:Int!, $endCursor:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      headRefOid
      reviewThreads(first:${REVIEW_THREADS_PER_PAGE}, after:$endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          resolvedBy { login }
          comments(first:1) {
            pageInfo { hasNextPage endCursor }
            nodes {
              path
              line
              originalLine
              body
              url
              author { login }
            }
          }
        }
      }
    }
  }
}
`;

const CODERABBIT_REVIEW_THREAD_REPLIES_QUERY = `
query($threadId:ID!, $commentsEndCursor:String) {
  node(id:$threadId) {
    ... on PullRequestReviewThread {
      comments(first:${REVIEW_THREAD_COMMENTS_PER_PAGE}, after:$commentsEndCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          body
          author { login }
        }
      }
    }
  }
}
`;

const CACCIA_PULL_REQUEST_QUERY = `
query($owner:String!, $repo:String!, $number:Int!) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      number
      title
      body
      headRefName
      baseRefName
      headRefOid
      headRepository {
        sshUrl
      }
    }
  }
}
`;

const RESOLVE_REVIEW_THREAD_MUTATION = `
mutation($threadId:ID!) {
  resolveReviewThread(input:{threadId:$threadId}) {
    thread { id isResolved }
  }
}
`;

interface GhGraphqlReviewThreadsResponse {
  data?: {
    repository: {
      pullRequest: {
        reviewThreads: GhGraphqlReviewThreadsConnection;
      } | null;
    } | null;
  };
  errors?: Array<{ message: string }>;
}

interface GhGraphqlReviewThreadsConnection {
  pageInfo: {
    hasNextPage: boolean;
    endCursor: string | null;
  };
  nodes: GhGraphqlReviewThread[];
}

interface GhGraphqlReviewThreadCommentsResponse {
  data?: {
    node: GhGraphqlReviewThreadCommentsNode | null;
  };
  errors?: Array<{ message: string }>;
}

interface GhGraphqlCodeRabbitRepliesResponse {
  data?: {
    node?: {
      comments?: GhGraphqlCodeRabbitRepliesConnection | null;
    } | null;
  };
  errors?: Array<{ message: string }>;
}

interface GhGraphqlCodeRabbitRepliesConnection {
  pageInfo: {
    hasNextPage: boolean;
    endCursor: string | null;
  };
  nodes: Array<{
    body: string;
    author: { login: string } | null;
  }>;
}

interface GhGraphqlReviewThreadCommentsNode {
  comments?: GhGraphqlReviewThreadCommentsConnection;
}

interface GhGraphqlReviewThreadCommentsConnection {
  pageInfo: {
    hasNextPage: boolean;
    endCursor: string | null;
  };
  nodes: GhGraphqlReviewThreadComment[];
}

interface GhGraphqlReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  resolvedBy: { login: string } | null;
  comments: GhGraphqlReviewThreadCommentsConnection;
}

interface GhGraphqlReviewThreadComment {
  path: string;
  line: number | null;
  originalLine: number | null;
  body: string;
  url: string;
  author: { login: string } | null;
}

function buildReviewThreadsGraphqlArgs(
  owner: string,
  repo: string,
  prNumber: number,
  endCursor: string | undefined,
): string[] {
  const args = [
    'api',
    'graphql',
    '-f',
    `owner=${owner}`,
    '-f',
    `repo=${repo}`,
    '-F',
    `number=${prNumber}`,
  ];

  if (endCursor !== undefined) {
    args.push('-f', `endCursor=${endCursor}`);
  }

  args.push('-f', `query=${REVIEW_THREADS_QUERY}`);
  return args;
}

function buildReviewThreadCommentsGraphqlArgs(threadId: string, commentsEndCursor: string): string[] {
  return [
    'api',
    'graphql',
    '-f',
    `threadId=${threadId}`,
    '-f',
    `commentsEndCursor=${commentsEndCursor}`,
    '-f',
    `query=${REVIEW_THREAD_COMMENTS_QUERY}`,
  ];
}

function buildCodeRabbitReviewThreadRepliesGraphqlArgs(threadId: string, commentsEndCursor: string): string[] {
  return [
    'api',
    'graphql',
    '-f',
    `threadId=${threadId}`,
    '-f',
    `commentsEndCursor=${commentsEndCursor}`,
    '-f',
    `query=${CODERABBIT_REVIEW_THREAD_REPLIES_QUERY}`,
  ];
}

function parseReviewThreadsResponse(raw: string): GhGraphqlReviewThreadsConnection {
  const parsed = JSON.parse(raw) as GhGraphqlReviewThreadsResponse;
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((error) => error.message).join('; '));
  }

  const pullRequest = parsed.data?.repository?.pullRequest;
  if (!pullRequest) {
    throw new Error('Missing pull request reviewThreads in GraphQL response');
  }

  return pullRequest.reviewThreads;
}

const codeRabbitThreadPresencePageSchema = z.object({
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
  nodes: z.array(z.object({
    id: z.string().min(1),
    isResolved: z.boolean(),
    comments: z.object({
      nodes: z.array(z.object({ author: z.object({ login: z.string() }).nullable() })).max(1),
    }),
  })),
});

function assertCodeRabbitThreadPresenceHead(prNumber: number, expectedHeadSha: string, observedHeadSha: unknown): void {
  if (typeof observedHeadSha !== 'string' || !/^[0-9a-f]{40}$/i.test(observedHeadSha)) {
    throw new Error(`Invalid head SHA while reading review threads for pull request #${prNumber}`);
  }
  if (observedHeadSha !== expectedHeadSha) {
    throw new PrHeadObservationMismatchError(prNumber, expectedHeadSha, observedHeadSha);
  }
}

function parseCodeRabbitThreadPresencePage(raw: string, prNumber: number, expectedHeadSha: string) {
  const parsed = JSON.parse(raw) as {
    data?: { repository?: { pullRequest?: { headRefOid?: unknown; reviewThreads?: unknown } | null } | null };
    errors?: Array<{ message: string }>;
  };
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((error) => error.message).join('; '));
  }
  const pullRequest = parsed.data?.repository?.pullRequest;
  const reviewThreads = codeRabbitThreadPresencePageSchema.parse(pullRequest?.reviewThreads);
  assertCodeRabbitThreadPresenceHead(prNumber, expectedHeadSha, pullRequest?.headRefOid);
  return reviewThreads;
}

function parseCodeRabbitReviewThreadsResponse(
  raw: string,
  prNumber: number,
  expectedHeadSha: string,
): GhGraphqlReviewThreadsConnection {
  const parsed = JSON.parse(raw) as {
    data?: {
      repository?: {
        pullRequest?: {
          headRefOid?: unknown;
          reviewThreads?: GhGraphqlReviewThreadsConnection | null;
        } | null;
      } | null;
    };
    errors?: Array<{ message: string }>;
  };
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((error) => error.message).join('; '));
  }

  const pullRequest = parsed.data?.repository?.pullRequest;
  if (!pullRequest?.reviewThreads) {
    throw new Error(`Missing pull request reviewThreads in GraphQL response for pull request #${prNumber}`);
  }
  if (pullRequest.headRefOid !== expectedHeadSha) {
    throw new Error(`Pull request #${prNumber} head changed while reading review threads`);
  }
  return pullRequest.reviewThreads;
}

function parseReviewThreadCommentsResponse(raw: string): GhGraphqlReviewThreadCommentsConnection {
  const parsed = JSON.parse(raw) as GhGraphqlReviewThreadCommentsResponse;
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((error) => error.message).join('; '));
  }

  const thread = parsed.data?.node;
  if (!thread?.comments) {
    throw new Error('Missing pull request review thread comments in GraphQL response');
  }

  return thread.comments;
}

function parseCodeRabbitReviewThreadRepliesResponse(
  raw: string,
  threadId: string,
  prNumber: number,
): GhGraphqlCodeRabbitRepliesConnection {
  const parsed = JSON.parse(raw) as GhGraphqlCodeRabbitRepliesResponse;
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((error) => error.message).join('; '));
  }

  const comments = parsed.data?.node?.comments;
  if (!comments) {
    throw new Error(`Missing comments for review thread ${threadId} in pull request #${prNumber}`);
  }

  return comments;
}

function resolveThreadState(thread: GhGraphqlReviewThread): PrReviewThreadState {
  if (thread.isResolved) {
    return 'resolved';
  }
  if (thread.isOutdated) {
    return 'outdated-unresolved';
  }
  return 'active';
}

function resolveReviewThreadCommentAuthor(comment: GhGraphqlReviewThreadComment): string {
  if (comment.author) {
    return comment.author.login;
  }
  return DELETED_GITHUB_USER_AUTHOR;
}

async function fetchCodeRabbitReviewThreadReplies(
  threadId: string,
  initialEndCursor: string | null,
  cwd: string,
  prNumber: number,
  signal: AbortSignal | undefined,
  hostname?: string,
): Promise<Array<{ author: string; body: string }>> {
  if (!initialEndCursor) {
    throw new Error(`Missing starter comment cursor for review thread ${threadId} in pull request #${prNumber}`);
  }

  const replies: Array<{ author: string; body: string }> = [];
  let endCursor = initialEndCursor;
  for (let page = 1; page <= GRAPHQL_PAGINATION_HARD_CAP; page += 1) {
    const raw = await runGhCommand(
      buildCodeRabbitReviewThreadRepliesGraphqlArgs(threadId, endCursor),
      cwd,
      undefined,
      signal,
      GITHUB_LARGE_RESPONSE_MAX_BUFFER_BYTES,
      hostname,
    );
    const response = parseCodeRabbitReviewThreadRepliesResponse(raw, threadId, prNumber);
    replies.push(...response.nodes.map((comment) => ({
      author: comment.author?.login ?? DELETED_GITHUB_USER_AUTHOR,
      body: comment.body,
    })));
    if (!response.pageInfo.hasNextPage) {
      return replies;
    }
    if (!response.pageInfo.endCursor) {
      throw new Error(`Missing reply endCursor for review thread ${threadId} in pull request #${prNumber}`);
    }
    endCursor = response.pageInfo.endCursor;
  }

  throw new Error(`Pagination limit exceeded while fetching replies for review thread ${threadId} in pull request #${prNumber} (>${GRAPHQL_PAGINATION_HARD_CAP} pages)`);
}

function fetchReviewThreadComments(
  thread: GhGraphqlReviewThread,
  prNumber: number,
  cwd: string,
  hostname?: string,
): GhGraphqlReviewThreadComment[] {
  const comments = [...thread.comments.nodes];
  let pageInfo = thread.comments.pageInfo;

  for (let page = 1; page <= GRAPHQL_PAGINATION_HARD_CAP && pageInfo.hasNextPage; page += 1) {
    if (!pageInfo.endCursor) {
      throw new Error(`Missing review thread comments endCursor for next page in pull request #${prNumber}`);
    }

    const raw = execFileSync(
      'gh',
      [...buildReviewThreadCommentsGraphqlArgs(thread.id, pageInfo.endCursor),
        ...(hostname === undefined ? [] : ['--hostname', hostname])],
      { cwd, env: buildChildProcessEnv(), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: GITHUB_LARGE_RESPONSE_MAX_BUFFER_BYTES },
    );
    const nextComments = parseReviewThreadCommentsResponse(raw);
    comments.push(...nextComments.nodes);
    pageInfo = nextComments.pageInfo;
  }

  if (pageInfo.hasNextPage) {
    throw new Error(
      `Pagination limit exceeded while fetching pull request #${prNumber} review thread comments (>${GRAPHQL_PAGINATION_HARD_CAP} pages)`,
    );
  }

  return comments;
}

function mapReviewThreadComments(
  thread: GhGraphqlReviewThread,
  comments: GhGraphqlReviewThreadComment[],
): PrReviewComment[] {
  const threadState = resolveThreadState(thread);
  return comments.map((comment) => {
    const line = comment.line ?? comment.originalLine ?? undefined;
    return {
      author: resolveReviewThreadCommentAuthor(comment),
      body: comment.body,
      path: comment.path,
      ...(line !== undefined ? { line } : {}),
      url: comment.url,
      threadState,
      ...(thread.resolvedBy ? { resolvedBy: thread.resolvedBy.login } : {}),
      isOutdated: thread.isOutdated,
    };
  });
}

function fetchPrReviewThreads(owner: string, repo: string, prNumber: number, cwd: string, hostname?: string): PrReviewComment[] {
  try {
    const comments: PrReviewComment[] = [];
    let endCursor: string | undefined;

    for (let page = 1; page <= GRAPHQL_PAGINATION_HARD_CAP; page += 1) {
      const raw = execFileSync(
        'gh',
        [...buildReviewThreadsGraphqlArgs(owner, repo, prNumber, endCursor),
          ...(hostname === undefined ? [] : ['--hostname', hostname])],
        { cwd, env: buildChildProcessEnv(), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: GITHUB_LARGE_RESPONSE_MAX_BUFFER_BYTES },
      );
      const reviewThreads = parseReviewThreadsResponse(raw);

      for (const thread of reviewThreads.nodes) {
        const threadComments = fetchReviewThreadComments(thread, prNumber, cwd, hostname);
        comments.push(...mapReviewThreadComments(thread, threadComments));
      }

      if (!reviewThreads.pageInfo.hasNextPage) {
        return comments;
      }
      if (!reviewThreads.pageInfo.endCursor) {
        throw new Error('Missing reviewThreads endCursor for next page');
      }
      endCursor = reviewThreads.pageInfo.endCursor;
    }

    throw new Error(
      `Pagination limit exceeded while fetching pull request #${prNumber} review threads (>${GRAPHQL_PAGINATION_HARD_CAP} pages)`,
    );
  } catch (err) {
    throw new Error(`GraphQL reviewThreads failed: ${getErrorMessage(err)}`);
  }
}

function parseRepositoryFromPrUrl(prUrl: string): { owner: string; repo: string } {
  const parsed = new URL(prUrl);
  const pathSegments = parsed.pathname.split('/').filter(Boolean);

  if (pathSegments.length < 4 || pathSegments[2] !== 'pull') {
    throw new Error(`Unexpected pull request URL format: ${prUrl}`);
  }

  const [owner, repo] = pathSegments;
  if (!owner || !repo) {
    throw new Error(`Repository owner/repo is missing in pull request URL: ${prUrl}`);
  }

  return { owner, repo };
}

interface PullRequestLocator {
  prUrl: string;
  owner: string;
  repo: string;
  headSha: string;
  hostname?: string;
}

class ReviewStatusDeadlineExceededError extends Error {}

function isCommandTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const commandError = error as NodeJS.ErrnoException & {
    killed?: boolean;
    signal?: NodeJS.Signals | null;
  };
  return commandError.code === 'ETIMEDOUT'
    || (commandError.killed === true && commandError.signal === 'SIGKILL');
}

function runGhCommand(
  args: string[],
  cwd: string,
  deadlineAt: number | undefined,
  signal: AbortSignal | undefined,
  maxBuffer?: number,
  hostname?: string,
): Promise<string> {
  const timeout = deadlineAt === undefined ? undefined : deadlineAt - Date.now();
  if (timeout !== undefined && timeout <= 0) {
    return Promise.reject(new ReviewStatusDeadlineExceededError());
  }

  const env = { ...buildChildProcessEnv(), ...GIT_TRACE2_DISABLED };
  const remainingTimeout = deadlineAt === undefined ? undefined : deadlineAt - Date.now();
  if (remainingTimeout !== undefined && remainingTimeout <= 0) {
    return Promise.reject(new ReviewStatusDeadlineExceededError());
  }

  const options = {
    cwd,
    env,
    encoding: 'utf-8' as const,
    ...(maxBuffer !== undefined ? { maxBuffer } : {}),
    ...(remainingTimeout !== undefined ? { timeout: remainingTimeout, killSignal: 'SIGKILL' as const } : {}),
    ...(signal !== undefined ? { signal } : {}),
  };
  return new Promise((resolve, reject) => {
    const commandArgs = hostname === undefined ? args : [...args, '--hostname', hostname];
    execFile('gh', commandArgs, options, (error, stdout) => {
      if (error) {
        if (deadlineAt !== undefined && isCommandTimeoutError(error)) {
          reject(new ReviewStatusDeadlineExceededError());
        } else {
          reject(error);
        }
        return;
      }
      resolve(stdout);
    });
  });
}

export async function requestCodeRabbitReview(
  prNumber: number,
  cwd: string,
  deadlineAt: number,
  signal?: AbortSignal,
  target?: GitHubPullRequestTarget,
): Promise<boolean> {
  try {
    await runGhCommand(['pr', 'comment', target?.url ?? String(prNumber), '--body', '@coderabbitai review'],
      cwd, deadlineAt, signal);
    return true;
  } catch (error) {
    if (error instanceof ReviewStatusDeadlineExceededError) return false;
    throw error;
  }
}

function parsePullRequestLocator(raw: string, prNumber: number, target?: GitHubPullRequestTarget): PullRequestLocator {
  const response = JSON.parse(raw) as { url?: unknown; headRefOid?: unknown };
  if (typeof response.url !== 'string' || typeof response.headRefOid !== 'string' || !response.headRefOid) {
    throw new Error(`Missing pull request URL or head SHA for pull request #${prNumber}`);
  }
  if (target !== undefined) {
    assertGitHubPullRequestTarget(response.url, target);
    if (target.number !== prNumber) {
      throw new Error('GitHub returned a different pull request than the published target');
    }
    return { prUrl: target.url, owner: target.owner, repo: target.repo, hostname: target.hostname, headSha: response.headRefOid };
  }
  return { ...parseRepositoryFromPrUrl(response.url), prUrl: response.url, headSha: response.headRefOid };
}

async function fetchPullRequestLocatorAsync(
  prNumber: number,
  cwd: string,
  deadlineAt?: number,
  signal?: AbortSignal,
  target?: GitHubPullRequestTarget,
): Promise<PullRequestLocator> {
  const raw = await runGhCommand(
    ['pr', 'view', target?.url ?? String(prNumber), '--json', 'url,headRefOid'],
    cwd,
    deadlineAt,
    signal,
  );
  return parsePullRequestLocator(raw, prNumber, target);
}

function buildCodeRabbitGraphqlArgs(
  owner: string,
  repo: string,
  prNumber: number,
  query: string,
  endCursor: string | undefined,
): string[] {
  const args = [
    'api',
    'graphql',
    '-f', `owner=${owner}`,
    '-f', `repo=${repo}`,
    '-F', `number=${prNumber}`,
  ];
  if (endCursor !== undefined) {
    args.push('-f', `endCursor=${endCursor}`);
  }
  args.push('-f', `query=${query}`);
  return args;
}

interface CodeRabbitReviewNode {
  author: { login: string } | null;
  state: string;
  submittedAt: string | null;
  commit: { oid: string } | null;
}

interface CodeRabbitReviewPage {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: CodeRabbitReviewNode[];
}

function parseCodeRabbitReviewPage(raw: string, prNumber: number): CodeRabbitReviewPage {
  const parsed = JSON.parse(raw) as {
    data?: {
      repository?: {
        pullRequest?: { reviews?: CodeRabbitReviewPage | null } | null;
      } | null;
    };
    errors?: Array<{ message: string }>;
  };
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((error) => error.message).join('; '));
  }
  const reviews = parsed.data?.repository?.pullRequest?.reviews;
  if (!reviews) {
    throw new Error(`Missing pull request reviews in GraphQL response for pull request #${prNumber}`);
  }
  return reviews;
}

async function fetchCodeRabbitReviews(
  locator: PullRequestLocator,
  prNumber: number,
  cwd: string,
  deadlineAt: number | undefined,
  signal: AbortSignal | undefined,
): Promise<CodeRabbitReviewNode[]> {
  const reviews: CodeRabbitReviewNode[] = [];
  let endCursor: string | undefined;
  for (let page = 1; page <= GRAPHQL_PAGINATION_HARD_CAP; page += 1) {
    const raw = await runGhCommand(
      buildCodeRabbitGraphqlArgs(locator.owner, locator.repo, prNumber, CODERABBIT_REVIEWS_QUERY, endCursor),
      cwd,
      deadlineAt,
      signal,
      undefined,
      locator.hostname,
    );
    const response = parseCodeRabbitReviewPage(raw, prNumber);
    reviews.push(...response.nodes);
    if (!response.pageInfo.hasNextPage) {
      return reviews;
    }
    if (!response.pageInfo.endCursor) {
      throw new Error(`Missing reviews endCursor for pull request #${prNumber}`);
    }
    endCursor = response.pageInfo.endCursor;
  }
  throw new Error(`Pagination limit exceeded while fetching pull request #${prNumber} reviews (>${GRAPHQL_PAGINATION_HARD_CAP} pages)`);
}

interface CodeRabbitThreadStarterPage {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: Array<{
    id: string;
    comments: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: Array<{ author: { login: string } | null }>;
    };
  }>;
}

function parseCodeRabbitThreadStarterPage(raw: string, prNumber: number): CodeRabbitThreadStarterPage {
  const parsed = JSON.parse(raw) as {
    data?: {
      repository?: {
        pullRequest?: { reviewThreads?: CodeRabbitThreadStarterPage | null } | null;
      } | null;
    };
    errors?: Array<{ message: string }>;
  };
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((error) => error.message).join('; '));
  }
  const threads = parsed.data?.repository?.pullRequest?.reviewThreads;
  if (!threads) {
    throw new Error(`Missing pull request reviewThreads in GraphQL response for pull request #${prNumber}`);
  }
  if (!Array.isArray(threads.nodes) || typeof threads.pageInfo?.hasNextPage !== 'boolean') {
    throw new Error(`Invalid reviewThreads in GraphQL response for pull request #${prNumber}`);
  }
  return threads;
}

async function fetchCodeRabbitReplyActivityInThread(
  threadId: string,
  initialEndCursor: string,
  prNumber: number,
  cwd: string,
  deadlineAt: number | undefined,
  signal: AbortSignal | undefined,
  hostname?: string,
): Promise<{ hasReply: boolean; hasUnknownActivity: boolean }> {
  let endCursor = initialEndCursor;
  let hasUnknownActivity = false;
  for (let page = 1; page <= GRAPHQL_PAGINATION_HARD_CAP; page += 1) {
    const raw = await runGhCommand(
      buildCodeRabbitReviewThreadRepliesGraphqlArgs(threadId, endCursor),
      cwd, deadlineAt, signal, GITHUB_LARGE_RESPONSE_MAX_BUFFER_BYTES, hostname,
    );
    const response = parseCodeRabbitReviewThreadRepliesResponse(raw, threadId, prNumber);
    if (!Array.isArray(response.nodes) || typeof response.pageInfo?.hasNextPage !== 'boolean'
      || !response.nodes.every((comment) => typeof comment?.body === 'string'
        && (comment.author === null || typeof comment.author?.login === 'string'))) {
      throw new Error(`Invalid comments for review thread ${threadId} in pull request #${prNumber}`);
    }
    hasUnknownActivity ||= response.nodes.some((comment) => comment.author === null);
    if (response.nodes.some((comment) => comment.author?.login.toLowerCase() === CODERABBIT_LOGIN)) {
      return { hasReply: true, hasUnknownActivity };
    }
    if (!response.pageInfo.hasNextPage) return { hasReply: false, hasUnknownActivity };
    if (!response.pageInfo.endCursor) {
      throw new Error(`Missing reply endCursor for review thread ${threadId} in pull request #${prNumber}`);
    }
    endCursor = response.pageInfo.endCursor;
  }
  throw new Error(`Pagination limit exceeded while fetching replies for review thread ${threadId} in pull request #${prNumber}`);
}

async function fetchCodeRabbitThreadActivity(
  locator: PullRequestLocator,
  prNumber: number,
  cwd: string,
  deadlineAt: number | undefined,
  signal: AbortSignal | undefined,
): Promise<{ hasStarterPost: boolean; hasReply: boolean; hasUnknownActivity: boolean }> {
  let hasStarterPost = false;
  let hasReply = false;
  let hasUnknownActivity = false;
  let endCursor: string | undefined;
  for (let page = 1; page <= GRAPHQL_PAGINATION_HARD_CAP; page += 1) {
    const raw = await runGhCommand(
      buildCodeRabbitGraphqlArgs(locator.owner, locator.repo, prNumber, CODERABBIT_THREAD_STARTERS_QUERY, endCursor),
      cwd,
      deadlineAt,
      signal,
      undefined,
      locator.hostname,
    );
    const response = parseCodeRabbitThreadStarterPage(raw, prNumber);
    for (const thread of response.nodes) {
      if (typeof thread?.id !== 'string' || thread.id.length === 0
        || !Array.isArray(thread.comments?.nodes) || thread.comments.nodes.length > 1
        || typeof thread.comments.pageInfo?.hasNextPage !== 'boolean') {
        throw new Error(`Invalid review thread comments in pull request #${prNumber}`);
      }
      if (thread.comments.nodes.length === 0) {
        hasUnknownActivity = true;
        continue;
      }
      const starter = thread.comments.nodes[0];
      if (starter?.author !== null && typeof starter?.author?.login !== 'string') {
        throw new Error(`Invalid review thread starter in pull request #${prNumber}`);
      }
      hasUnknownActivity ||= starter.author === null;
      if (starter.author?.login.toLowerCase() === CODERABBIT_LOGIN) {
        hasStarterPost = true;
      } else if (!hasStarterPost && !hasReply && thread.comments.pageInfo.hasNextPage) {
        if (!thread.comments.pageInfo.endCursor) {
          throw new Error(`Missing starter comment cursor for review thread ${thread.id} in pull request #${prNumber}`);
        }
        const replyActivity = await fetchCodeRabbitReplyActivityInThread(
          thread.id, thread.comments.pageInfo.endCursor, prNumber, cwd, deadlineAt, signal, locator.hostname,
        );
        hasReply ||= replyActivity.hasReply;
        hasUnknownActivity ||= replyActivity.hasUnknownActivity;
      }
    }
    if (!response.pageInfo.hasNextPage) {
      return { hasStarterPost, hasReply, hasUnknownActivity };
    }
    if (!response.pageInfo.endCursor) {
      throw new Error(`Missing reviewThreads endCursor for pull request #${prNumber}`);
    }
    endCursor = response.pageInfo.endCursor;
  }
  throw new Error(`Pagination limit exceeded while fetching pull request #${prNumber} review threads (>${GRAPHQL_PAGINATION_HARD_CAP} pages)`);
}

interface CodeRabbitIssueComment {
  author: { login: string } | null;
  body: string;
  updatedAt?: string;
}

interface CodeRabbitIssueCommentPage {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: CodeRabbitIssueComment[];
}

function parseCodeRabbitIssueCommentPage(raw: string, prNumber: number): CodeRabbitIssueCommentPage {
  const parsed = JSON.parse(raw) as {
    data?: {
      repository?: {
        pullRequest?: { comments?: CodeRabbitIssueCommentPage | null } | null;
      } | null;
    };
    errors?: Array<{ message: string }>;
  };
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((error) => error.message).join('; '));
  }
  const comments = parsed.data?.repository?.pullRequest?.comments;
  if (!comments) {
    throw new Error(`Missing pull request comments in GraphQL response for pull request #${prNumber}`);
  }
  return comments;
}

async function fetchCodeRabbitIssueComments(
  locator: PullRequestLocator,
  prNumber: number,
  cwd: string,
  deadlineAt: number | undefined,
  signal: AbortSignal | undefined,
): Promise<CodeRabbitIssueComment[]> {
  const comments: CodeRabbitIssueComment[] = [];
  let endCursor: string | undefined;
  for (let page = 1; page <= GRAPHQL_PAGINATION_HARD_CAP; page += 1) {
    const raw = await runGhCommand(
      buildCodeRabbitGraphqlArgs(locator.owner, locator.repo, prNumber, CODERABBIT_ISSUE_COMMENTS_QUERY, endCursor),
      cwd,
      deadlineAt,
      signal,
      GITHUB_LARGE_RESPONSE_MAX_BUFFER_BYTES,
      locator.hostname,
    );
    const response = parseCodeRabbitIssueCommentPage(raw, prNumber);
    comments.push(...response.nodes);
    if (!response.pageInfo.hasNextPage) {
      return comments;
    }
    if (!response.pageInfo.endCursor) {
      throw new Error(`Missing comments endCursor for pull request #${prNumber}`);
    }
    endCursor = response.pageInfo.endCursor;
  }
  throw new Error(`Pagination limit exceeded while fetching pull request #${prNumber} comments (>${GRAPHQL_PAGINATION_HARD_CAP} pages)`);
}

function getReviewedHeadShaFromIssueComment(body: string): string | undefined {
  const match = /<!--\s*final_review_risk_coverage:(\{[\s\S]*?\})\s*-->/u.exec(body);
  if (!match?.[1]) {
    return undefined;
  }

  try {
    const coverage = JSON.parse(match[1]) as { coveredCommitId?: unknown; kind?: unknown };
    if (coverage.kind === 'reviewed' && typeof coverage.coveredCommitId === 'string') {
      return coverage.coveredCommitId;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseReviewRetryDelayMs(block: string): number | undefined {
  const duration = /\*\*Next review available in:\*\*\s*\*\*([^*]+)\*\*/u.exec(block)?.[1]
    ?? /Please wait \*\*([^*]+)\*\* before requesting another review/u.exec(block)?.[1];
  if (duration === undefined) return undefined;
  const parts = [...duration.matchAll(/(\d+)\s+(hours?|minutes?|seconds?)/gu)];
  if (parts.length === 0 || duration.replace(/\d+\s+(?:hours?|minutes?|seconds?)/gu, '')
    .replace(/\b(?:and)\b|[\s,]/gu, '') !== '') return undefined;
  const delayMs = parts.reduce((total, [, amount, unit]) => {
    const multiplier = unit?.startsWith('hour') ? 3_600_000
      : unit?.startsWith('minute') ? 60_000 : 1_000;
    return total + Number(amount) * multiplier;
  }, 0);
  return Number.isSafeInteger(delayMs) ? delayMs : undefined;
}

function parseCodeRabbitReviewRateLimit(
  comment: CodeRabbitIssueComment,
  headSha: string,
): { observedAt: number; retryAt?: number } | undefined {
  const start = comment.body.indexOf(CODERABBIT_RATE_LIMIT_START);
  if (start < 0) return undefined;
  const end = comment.body.indexOf(CODERABBIT_RATE_LIMIT_END, start);
  if (end < 0) return undefined;
  const block = comment.body.slice(start, end);
  const reviewedRange = /\bbetween [0-9a-f]{40} and ([0-9a-f]{40})\b/iu.exec(block);
  if (!/^>\s*## (?:Rate limit exceeded|Review limit reached)$/mu.test(block)
    || reviewedRange?.[1]?.toLowerCase() !== headSha.toLowerCase()) return undefined;
  const observedAt = Date.parse(comment.updatedAt ?? '');
  if (!Number.isFinite(observedAt)) return undefined;
  const delayMs = parseReviewRetryDelayMs(block);
  return { observedAt, ...(delayMs === undefined ? {} : { retryAt: observedAt + delayMs }) };
}

export async function hasCodeRabbitReviewThreads(
  prNumber: number,
  cwd: string,
  expectedHeadSha: string,
  signal?: AbortSignal,
  target?: GitHubPullRequestTarget,
  deadlineAt?: number,
): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    const locator = await fetchPullRequestLocatorAsync(prNumber, cwd, deadlineAt, signal, target);
    assertCodeRabbitThreadPresenceHead(prNumber, expectedHeadSha, locator.headSha);
    let endCursor: string | undefined;
    for (let page = 1; page <= GRAPHQL_PAGINATION_HARD_CAP; page += 1) {
      const raw = await runGhCommand(
        buildCodeRabbitGraphqlArgs(locator.owner, locator.repo, prNumber, CODERABBIT_REVIEW_THREAD_PRESENCE_QUERY, endCursor),
        cwd,
        deadlineAt,
        signal,
        undefined,
        locator.hostname,
      );
      const response = parseCodeRabbitThreadPresencePage(raw, prNumber, expectedHeadSha);
      for (const thread of response.nodes) {
        if (thread.isResolved) continue;
        const starter = thread.comments.nodes[0];
        if (!starter) {
          throw new Error(`Missing starter comment for review thread ${thread.id} in pull request #${prNumber}`);
        }
        if (starter.author?.login.toLowerCase() === CODERABBIT_LOGIN) return true;
      }
      if (!response.pageInfo.hasNextPage) return false;
      if (!response.pageInfo.endCursor) {
        throw new Error(`Missing reviewThreads endCursor for pull request #${prNumber}`);
      }
      endCursor = response.pageInfo.endCursor;
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ReviewStatusDeadlineExceededError) throw new PrStatusTimeoutError();
    throw error;
  }
  throw new Error(`Pagination limit exceeded while fetching pull request #${prNumber} review threads (>${GRAPHQL_PAGINATION_HARD_CAP} pages)`);
}

/** Returns unresolved review threads whose first comment was created by CodeRabbit. */
export async function fetchCodeRabbitReviewThreads(
  prNumber: number,
  cwd: string,
  expectedHeadSha: string,
  signal?: AbortSignal,
  target?: GitHubPullRequestTarget,
): Promise<CodeRabbitReviewThread[]> {
  const locator = await fetchPullRequestLocatorAsync(prNumber, cwd, undefined, signal, target);
  if (locator.headSha !== expectedHeadSha) {
    throw new Error(`Pull request #${prNumber} head changed before reading review threads`);
  }
  const threads: CodeRabbitReviewThread[] = [];
  let endCursor: string | undefined;

  for (let page = 1; page <= GRAPHQL_PAGINATION_HARD_CAP; page += 1) {
    const raw = await runGhCommand(
      buildCodeRabbitGraphqlArgs(locator.owner, locator.repo, prNumber, CODERABBIT_REVIEW_THREADS_QUERY, endCursor),
      cwd,
      undefined,
      signal,
      GITHUB_LARGE_RESPONSE_MAX_BUFFER_BYTES,
      locator.hostname,
    );
    const response = parseCodeRabbitReviewThreadsResponse(raw, prNumber, expectedHeadSha);
    for (const thread of response.nodes) {
      if (thread.isResolved) {
        continue;
      }
      const starter = thread.comments.nodes[0];
      if (!starter) {
        throw new Error(`Missing starter comment for review thread ${thread.id} in pull request #${prNumber}`);
      }
      if (starter.author?.login.toLowerCase() !== CODERABBIT_LOGIN) {
        continue;
      }
      const line = starter.line ?? starter.originalLine ?? undefined;
      threads.push({
        id: thread.id,
        author: starter.author.login,
        body: starter.body,
        replies: thread.comments.pageInfo.hasNextPage
          ? await fetchCodeRabbitReviewThreadReplies(
            thread.id,
            thread.comments.pageInfo.endCursor,
            cwd,
            prNumber,
            signal,
            locator.hostname,
          )
          : [],
        path: starter.path,
        ...(line === undefined ? {} : { line }),
        url: starter.url,
        isOutdated: thread.isOutdated,
      });
    }
    if (!response.pageInfo.hasNextPage) {
      return threads;
    }
    if (!response.pageInfo.endCursor) {
      throw new Error(`Missing reviewThreads endCursor for pull request #${prNumber}`);
    }
    endCursor = response.pageInfo.endCursor;
  }
  throw new Error(`Pagination limit exceeded while fetching pull request #${prNumber} review threads (>${GRAPHQL_PAGINATION_HARD_CAP} pages)`);
}

async function fetchCodeRabbitCommitStatus(
  locator: PullRequestLocator,
  cwd: string,
  deadlineAt: number | undefined,
  signal: AbortSignal | undefined,
): Promise<{
  completed: boolean;
  completedAt?: number;
  rateLimited: boolean;
  rateLimitedAt?: number;
  skipped: boolean;
  skippedAt?: number;
}> {
  let fetchedStatusCount = 0;
  for (let page = 1; page <= COMMIT_STATUS_PAGINATION_HARD_CAP; page += 1) {
    const raw = await runGhCommand(
      [
        'api',
        `repos/${locator.owner}/${locator.repo}/commits/${locator.headSha}/status?per_page=${COMMIT_STATUSES_PER_PAGE}&page=${page}`,
      ],
      cwd,
      deadlineAt,
      signal,
      undefined,
      locator.hostname,
    );
    const response = JSON.parse(raw) as {
      statuses?: Array<{ context: string; state: string; description?: string; updated_at?: string }>;
      total_count?: number;
    };
    if (!Array.isArray(response.statuses)) {
      throw new Error(`Missing commit statuses for pull request head ${locator.headSha}`);
    }
    const codeRabbitStatus = response.statuses.find((status) => status.context === 'CodeRabbit');
    if (codeRabbitStatus !== undefined) {
      const completed = codeRabbitStatus.state === 'success'
        && (codeRabbitStatus.description === 'Review completed'
          || codeRabbitStatus.description === 'Review complete');
      const rateLimited = codeRabbitStatus.state === 'success'
        && codeRabbitStatus.description === 'Review rate limited';
      const skipped = codeRabbitStatus.state === 'success'
        && codeRabbitStatus.description === 'Review skipped';
      const updatedAt = Date.parse(codeRabbitStatus.updated_at ?? '');
      return {
        completed,
        ...(completed && Number.isFinite(updatedAt) ? { completedAt: updatedAt } : {}),
        rateLimited,
        ...(rateLimited && Number.isFinite(updatedAt) ? { rateLimitedAt: updatedAt } : {}),
        skipped,
        ...(skipped && Number.isFinite(updatedAt) ? { skippedAt: updatedAt } : {}),
      };
    }

    fetchedStatusCount += response.statuses.length;
    const totalCount = typeof response.total_count === 'number' ? response.total_count : undefined;
    const hasNextPage = totalCount === undefined
      ? response.statuses.length === COMMIT_STATUSES_PER_PAGE
      : fetchedStatusCount < totalCount;
    if (!hasNextPage) {
      return { completed: false, rateLimited: false, skipped: false };
    }
  }
  throw new Error(
    `Pagination limit exceeded while fetching commit statuses for pull request head ${locator.headSha} (>${COMMIT_STATUS_PAGINATION_HARD_CAP} pages)`,
  );
}

/** Returns CodeRabbit review events, commit status and post coverage for wait and re-review checks. */
export async function fetchCodeRabbitReviewStatus(
  prNumber: number,
  cwd: string,
  deadlineAt?: number,
  signal?: AbortSignal,
  target?: GitHubPullRequestTarget,
): Promise<CodeRabbitReviewStatus | undefined> {
  let locator: PullRequestLocator;
  let reviews: CodeRabbitReviewNode[];
  let threadActivity: Awaited<ReturnType<typeof fetchCodeRabbitThreadActivity>>;
  let issueComments: CodeRabbitIssueComment[];
  let headCommitReviewStatus: {
    completed: boolean;
    completedAt?: number;
    rateLimited: boolean;
    rateLimitedAt?: number;
    skipped: boolean;
    skippedAt?: number;
  };
  try {
    locator = await fetchPullRequestLocatorAsync(prNumber, cwd, deadlineAt, signal, target);
    reviews = await fetchCodeRabbitReviews(locator, prNumber, cwd, deadlineAt, signal);
    threadActivity = await fetchCodeRabbitThreadActivity(locator, prNumber, cwd, deadlineAt, signal);
    issueComments = await fetchCodeRabbitIssueComments(locator, prNumber, cwd, deadlineAt, signal);
    headCommitReviewStatus = await fetchCodeRabbitCommitStatus(locator, cwd, deadlineAt, signal);
  } catch (error) {
    if (error instanceof ReviewStatusDeadlineExceededError) {
      return undefined;
    }
    throw error;
  }

  const coderabbitReviews = reviews.filter((review) =>
    review.author?.login.toLowerCase() === CODERABBIT_LOGIN
    && review.submittedAt !== null
    && COMPLETED_REVIEW_STATES.has(review.state));
  const coderabbitIssueComments = issueComments.filter((comment) =>
    comment.author?.login.toLowerCase() === CODERABBIT_LOGIN);
  const rateLimit = coderabbitIssueComments
    .map((comment) => parseCodeRabbitReviewRateLimit(comment, locator.headSha))
    .filter((limit): limit is NonNullable<typeof limit> => limit !== undefined)
    .sort((left, right) => right.observedAt - left.observedAt)[0];
  const latestReviewAt = Math.max(
    ...coderabbitReviews
      .filter((review) => review.commit?.oid === locator.headSha)
      .map((review) => Date.parse(review.submittedAt ?? ''))
      .filter((timestamp) => Number.isFinite(timestamp)),
    ...coderabbitIssueComments
      .filter((comment) => getReviewedHeadShaFromIssueComment(comment.body) === locator.headSha)
      .map((comment) => Date.parse(comment.updatedAt ?? ''))
      .filter((timestamp) => Number.isFinite(timestamp)),
    ...(headCommitReviewStatus.completedAt === undefined ? [] : [headCommitReviewStatus.completedAt]),
  );
  const statusRateLimitApplies = headCommitReviewStatus.rateLimited
    && (headCommitReviewStatus.rateLimitedAt === undefined
      ? latestReviewAt === -Infinity
      : latestReviewAt <= headCommitReviewStatus.rateLimitedAt);
  const statusSkipApplies = headCommitReviewStatus.skipped
    && (headCommitReviewStatus.skippedAt === undefined
      ? latestReviewAt === -Infinity
      : latestReviewAt <= headCommitReviewStatus.skippedAt)
    && (rateLimit === undefined || (headCommitReviewStatus.skippedAt !== undefined
      && headCommitReviewStatus.skippedAt > rateLimit.observedAt));
  const currentRateLimit = rateLimit !== undefined && latestReviewAt <= rateLimit.observedAt
    ? rateLimit : undefined;
  const reviewRateLimitApplies = !statusSkipApplies
    && (currentRateLimit !== undefined || statusRateLimitApplies);
  return {
    headSha: locator.headSha,
    hasCodeRabbitPost: coderabbitReviews.length > 0
      || threadActivity.hasStarterPost
      || coderabbitIssueComments.length > 0,
    ...(threadActivity.hasReply ? { hasCodeRabbitThreadReplyActivity: true as const } : {}),
    ...(threadActivity.hasUnknownActivity ? { hasUnknownCodeRabbitThreadActivity: true as const } : {}),
    ...(reviews.some((review) => review.author === null)
      || issueComments.some((comment) => comment.author === null)
      ? { hasUnknownCodeRabbitPostActivity: true as const } : {}),
    ...(coderabbitReviews.length === 0 && reviews.some((review) =>
      review.author?.login.toLowerCase() === CODERABBIT_LOGIN)
      ? { hasCodeRabbitReviewActivity: true as const } : {}),
    reviewedHeadShas: [...new Set([
      ...coderabbitReviews
        .map((review) => review.commit?.oid)
        .filter((sha): sha is string => sha !== null && sha !== undefined),
      ...coderabbitIssueComments
        .map((comment) => getReviewedHeadShaFromIssueComment(comment.body))
        .filter((sha): sha is string => sha !== undefined),
      ...(headCommitReviewStatus.completed ? [locator.headSha] : []),
    ])],
    ...(reviewRateLimitApplies
      ? { reviewRateLimit: currentRateLimit?.retryAt === undefined ? {} : { retryAt: currentRateLimit.retryAt } }
      : {}),
    ...(statusSkipApplies ? { reviewSkipped: true as const } : {}),
  };
}

function resolveCacciaHeadRepositoryUrl(
  originUrl: string,
  headRepositorySshUrl: string,
  locator: PullRequestLocator,
  prNumber: number,
  target?: GitHubPullRequestTarget,
): string {
  if (target !== undefined) {
    return resolvePublishedPrRepositoryUrl(originUrl, headRepositorySshUrl, target);
  }
  const headMatch = /^git@github\.com:([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\.git$/u.exec(headRepositorySshUrl);
  if (!headMatch?.[1]) {
    throw new Error(`Invalid GitHub SSH URL for pull request #${prNumber}`);
  }
  if (headMatch[1].endsWith('/.') || headMatch[1].endsWith('/..')) {
    throw new Error(`Invalid GitHub SSH URL for pull request #${prNumber}`);
  }

  const originMatch = /^(git@github\.com:|(?:https|ssh):\/\/[^\s/?#]+\/)([^\s/?#]+\/[^\s/?#]+)\/?$/u.exec(originUrl);
  if (!originMatch?.[1] || !originMatch[2]) {
    throw new Error(`Invalid GitHub origin URL for pull request #${prNumber}`);
  }
  if (originMatch[1] !== 'git@github.com:') {
    const parsed = new URL(originUrl);
    if (parsed.hostname !== 'github.com') {
      throw new Error(`Invalid GitHub origin host for pull request #${prNumber}`);
    }
  }

  const headRepository = headMatch[1];
  const originRepository = originMatch[2].replace(/\.git$/iu, '');
  if (originRepository.toLowerCase() === headRepository.toLowerCase()) {
    return originUrl;
  }
  if (originRepository.toLowerCase() !== `${locator.owner}/${locator.repo}`.toLowerCase()) {
    throw new Error(`Origin does not match the base or head repository for pull request #${prNumber}`);
  }
  return `${originMatch[1]}${headRepository}.git`;
}

function readCacciaOriginUrlOutput(
  cwd: string,
  mode: 'fetch' | 'push',
  signal: AbortSignal | undefined,
): Promise<string> {
  const args = mode === 'push' ? ['--push', '--all', 'origin'] : ['origin'];
  return new Promise((resolve, reject) => {
    execFile('git', ['remote', 'get-url', ...args], {
      cwd,
      env: { ...process.env, ...GIT_TRACE2_DISABLED },
      encoding: 'utf-8',
      ...(signal === undefined ? {} : { signal }),
    }, (error, stdout) => {
      if (error) {
        reject(error);
      } else {
        resolve(stdout.trim());
      }
    });
  });
}

/** Reads the current PR head and its remote targets without changing the project worktree. */
export async function fetchCacciaPullRequestDetails(
  prNumber: number,
  cwd: string,
  signal?: AbortSignal,
  target?: GitHubPullRequestTarget,
): Promise<CacciaPullRequestDetails> {
  const locator = await fetchPullRequestLocatorAsync(prNumber, cwd, undefined, signal, target);
  const raw = await runGhCommand(
    buildCodeRabbitGraphqlArgs(locator.owner, locator.repo, prNumber, CACCIA_PULL_REQUEST_QUERY, undefined),
    cwd,
    undefined,
    signal,
    undefined,
    locator.hostname,
  );
  const parsed = JSON.parse(raw) as {
    data?: {
      repository?: {
        pullRequest?: {
          number: number;
          title: string;
          body: string;
          headRefName: string;
          baseRefName?: string;
          headRefOid: string;
          headRepository: { sshUrl: string } | null;
        } | null;
      } | null;
    };
    errors?: Array<{ message: string }>;
  };
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((error) => error.message).join('; '));
  }
  const pullRequest = parsed.data?.repository?.pullRequest;
  if (!pullRequest || pullRequest.number !== prNumber || !pullRequest.headRepository) {
    throw new Error(`Missing pull request head repository for pull request #${prNumber}`);
  }
  if (pullRequest.headRefOid !== locator.headSha) {
    throw new PrHeadObservationMismatchError(prNumber, locator.headSha, pullRequest.headRefOid,
      { url: locator.prUrl, headBranch: pullRequest.headRefName, baseBranch: pullRequest.baseRefName });
  }
  if (typeof pullRequest.title !== 'string' || typeof pullRequest.body !== 'string') {
    throw new Error(`Missing pull request title or body for pull request #${prNumber}`);
  }
  const headRepositorySshUrl = pullRequest.headRepository.sshUrl;
  const originUrl = await readCacciaOriginUrlOutput(cwd, 'fetch', signal);
  const headRepositoryUrl = resolveCacciaHeadRepositoryUrl(
    originUrl, headRepositorySshUrl, locator, prNumber, target,
  );
  const pushUrlOutput = await readCacciaOriginUrlOutput(cwd, 'push', signal);
  const headRepositoryPushUrls = pushUrlOutput.split(/\r?\n/u).map((pushUrl) => (
    resolveCacciaHeadRepositoryUrl(pushUrl, headRepositorySshUrl, locator, prNumber, target)
  ));
  return {
    number: pullRequest.number,
    prUrl: locator.prUrl,
    title: pullRequest.title,
    body: pullRequest.body,
    headBranch: pullRequest.headRefName,
    ...(typeof pullRequest.baseRefName === 'string' && pullRequest.baseRefName.length > 0
      ? { baseBranch: pullRequest.baseRefName } : {}),
    headSha: pullRequest.headRefOid,
    headRepositoryUrl,
    headRepositoryPushUrls,
  };
}

export async function fetchPrDetails(prNumber: number, cwd: string, signal?: AbortSignal, target?: GitHubPullRequestTarget): Promise<PrDetails> {
  const head = await fetchCacciaPullRequestDetails(prNumber, cwd, signal, target);
  const raw = await runGhCommand(['pr', 'view', target?.url ?? String(prNumber), '--json',
    target === undefined ? 'baseRefName,isCrossRepository' : 'url,baseRefName,isCrossRepository'], cwd, undefined, signal);
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || !('baseRefName' in parsed)
    || typeof parsed.baseRefName !== 'string' || parsed.baseRefName.length === 0
    || !('isCrossRepository' in parsed) || typeof parsed.isCrossRepository !== 'boolean') {
    throw new Error('Missing PR base branch');
  }
  if (target !== undefined) {
    if (!('url' in parsed) || typeof parsed.url !== 'string') throw new Error('Missing PR URL');
    assertGitHubPullRequestTarget(parsed.url, target);
  }
  return { ...head, baseBranch: parsed.baseRefName, sameRepository: !parsed.isCrossRepository };
}

/** Reads the current PR head SHA without fetching the additional clone metadata. */
export async function fetchCacciaPullRequestHeadSha(
  prNumber: number,
  cwd: string,
  signal?: AbortSignal,
  deadlineAt?: number,
  target?: GitHubPullRequestTarget,
): Promise<string> {
  const locator = await fetchPullRequestLocatorAsync(prNumber, cwd, deadlineAt, signal, target);
  return locator.headSha;
}

/** Resolves the supplied GitHub review thread through its GraphQL thread ID. */
export async function resolveReviewThread(
  threadId: string, cwd: string, signal?: AbortSignal, target?: GitHubPullRequestTarget,
): Promise<void> {
  const raw = await runGhCommand(
    ['api', 'graphql', '-f', `threadId=${threadId}`, '-f', `query=${RESOLVE_REVIEW_THREAD_MUTATION}`],
    cwd,
    undefined,
    signal,
    undefined,
    target?.hostname,
  );
  const parsed = JSON.parse(raw) as {
    data?: { resolveReviewThread?: { thread?: { id: string; isResolved: boolean } | null } | null };
    errors?: Array<{ message: string }>;
  };
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((error) => error.message).join('; '));
  }
  const thread = parsed.data?.resolveReviewThread?.thread;
  if (!thread || thread.id !== threadId || !thread.isResolved) {
    throw new Error(`GitHub did not resolve review thread ${threadId}`);
  }
}

/**
 * Fetch PR review comments and metadata via `gh pr view`.
 * Throws on failure (PR not found, network error, etc.).
 */
export function fetchPrReviewComments(prNumber: number, cwd: string, target?: GitHubPullRequestTarget): PrReviewData {
  log.debug('Fetching PR review comments', { prNumber });

  const raw = execFileSync(
    'gh',
    ['pr', 'view', target?.url ?? String(prNumber), '--json', PR_REVIEW_JSON_FIELDS],
    { cwd, env: buildChildProcessEnv(), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: GITHUB_LARGE_RESPONSE_MAX_BUFFER_BYTES },
  );

  const data = JSON.parse(raw) as GhPrViewReviewResponse;
  if (target !== undefined) assertGitHubPullRequestTarget(data.url, target);
  const { owner, repo } = parseRepositoryFromPrUrl(data.url);
  const threadReviewComments = fetchPrReviewThreads(owner, repo, prNumber, cwd, target?.hostname);

  const comments: PrReviewComment[] = data.comments.map((c) => ({
    author: c.author.login,
    body: c.body,
  }));

  const reviews: PrReviewComment[] = [];
  for (const review of data.reviews) {
    if (review.body) {
      reviews.push({ author: review.author.login, body: review.body });
    }
  }
  reviews.push(...threadReviewComments);

  return {
    number: data.number,
    title: data.title,
    body: data.body,
    url: data.url,
    headRefName: data.headRefName,
    baseRefName: data.baseRefName,
    comments,
    reviews,
    files: data.files.map((f) => f.path),
  };
}

export function createPullRequest(options: CreatePrOptions, cwd: string): CreatePrResult {
  const ghStatus = checkGhCli(cwd);
  if (!ghStatus.available) {
    return { success: false, error: ghStatus.error };
  }

  const args = [
    'pr', 'create',
    '--title', options.title,
    '--body', options.body,
    '--head', options.branch,
  ];

  if (options.base) {
    args.push('--base', options.base);
  }

  if (options.repo) {
    args.push('--repo', options.repo);
  }

  if (options.draft) {
    args.push('--draft');
  }

  for (const label of options.labels ?? []) {
    args.push('--label', label);
  }

  log.info('Creating PR', { branch: options.branch, title: options.title, draft: options.draft });

  try {
    const output = execFileSync('gh', args, {
      cwd,
      env: buildChildProcessEnv(),
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const url = output.trim();
    log.info('PR created', { url });

    return { success: true, url };
  } catch (err) {
    const detail = getErrorMessage(err);
    const stderr = err instanceof Error && 'stderr' in err && typeof err.stderr === 'string' ? err.stderr.trim() : '';
    const error = stderr !== '' ? sanitizeSensitiveText(stderr)
      : detail.startsWith('Command failed:') ? 'No diagnostic from GitHub CLI' : sanitizeSensitiveText(detail);
    log.error('PR creation failed', { error });
    return { success: false, error, ...(stderr === '' ? {} : { errorOutput: error }) };
  }
}

export function mergePr(prNumber: number, cwd: string, method: import('../../core/models/config-types.js').MergeMethod = 'merge', expectedHeadSha?: string, target?: GitHubPullRequestTarget, options?: { deleteBranch: boolean }): MergeResult {
  const ghStatus = checkGhCli(cwd);
  if (!ghStatus.available) {
    return { success: false, error: ghStatus.error };
  }

  try {
    execFileSync('gh', ['pr', 'merge', target?.url ?? String(prNumber), `--${method}`,
      ...(options?.deleteBranch === false ? [] : ['--delete-branch']),
      ...(expectedHeadSha === undefined ? [] : ['--match-head-commit', expectedHeadSha])], {
      cwd,
      env: buildChildProcessEnv(),
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { success: true };
  } catch (err) {
    const errorMessage = getErrorMessage(err);
    log.error('PR merge failed', { error: errorMessage });
    return { success: false, error: errorMessage };
  }
}

export function closePr(prNumber: number, cwd: string, target?: GitHubPullRequestTarget): MergeResult {
  const ghStatus = checkGhCli(cwd);
  if (!ghStatus.available) {
    return { success: false, error: ghStatus.error };
  }

  try {
    execFileSync('gh', ['pr', 'close', target?.url ?? String(prNumber)], {
      cwd,
      env: buildChildProcessEnv(),
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { success: true };
  } catch (err) {
    const errorMessage = getErrorMessage(err);
    log.error('PR close failed', { error: errorMessage });
    return { success: false, error: errorMessage };
  }
}
