export type CliStatus =
  | { available: true }
  | { available: false; error: string };

export interface Issue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  comments: Array<{ author: string; body: string }>;
}

export interface ExistingPr {
  number: number;
  url: string;
}

export interface IssueListItem {
  number: number;
  title: string;
  labels: string[];
  updated_at: string;
}

export interface PrListItem {
  number: number;
  author: string;
  base_branch: string;
  head_branch: string;
  managed_by_takt: boolean;
  labels: string[];
  same_repository: boolean;
  draft: boolean;
  updated_at: string;
}

export interface ListOpenPrsOptions {
  readonly allPages?: boolean;
}

export interface PrSelectionData {
  number: number;
  title: string;
  body: string;
  files: string[];
}

export interface CreatePrOptions {
  branch: string;
  title: string;
  body: string;
  labels?: string[];
  base?: string;
  repo?: string;
  draft?: boolean;
}

export interface CreatePrResult {
  success: boolean;
  url?: string;
  error?: string;
  errorOutput?: string;
}

export interface CommentResult {
  success: boolean;
  error?: string;
}

export type IssueCommentResult =
  | { success: true }
  | { success: false; error: string };

export interface MergeResult {
  success: boolean;
  error?: string;
}

export interface CreateIssueOptions {
  title: string;
  body: string;
  labels?: string[];
}

export interface PreparedTrackingIssue {
  create(options: Pick<CreateIssueOptions, 'title' | 'body'>): Promise<{ number: number; url: string }>;
}

export type CreateIssueResult =
  | { success: true; issueNumber: number; url?: string }
  | { success: false; issueCreated: true; url?: string; error: string }
  | { success: false; issueCreated?: false; error: string };

export function normalizePublicIssueUrl(url: string | undefined): string | undefined {
  if (url === undefined || containsControlCharacter(url)) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname.length === 0) {
    return undefined;
  }

  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
}

function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 31 || code === 127) {
      return true;
    }
  }
  return false;
}

export type CloseIssueResult =
  | { success: true; commentCreated?: boolean }
  | { success: false; error: string; commentCreated?: boolean };

export type PrReviewThreadState = 'active' | 'outdated-unresolved' | 'resolved';

export interface PrReviewComment {
  author: string;
  body: string;
  path?: string;
  line?: number;
  url?: string;
  threadState?: PrReviewThreadState;
  resolvedBy?: string;
  isOutdated?: boolean;
}

export interface PrReviewData {
  number: number;
  title: string;
  body: string;
  url: string;
  headRefName: string;
  baseRefName?: string;
  comments: PrReviewComment[];
  reviews: PrReviewComment[];
  files: string[];
}

export interface GitProvider {
  checkCliStatus(cwd?: string): CliStatus;

  fetchIssue(issueNumber: number, cwd?: string): Issue;

  createIssue(options: CreateIssueOptions, cwd?: string): CreateIssueResult;

  closeIssue(issueNumber: number, comment: string, cwd?: string): CloseIssueResult;

  fetchPrReviewComments(prNumber: number, cwd?: string): PrReviewData;

  listOpenIssues(cwd?: string): IssueListItem[];

  listOpenPrs(cwd?: string, options?: { readonly allPages?: false }): PrListItem[];
  listOpenPrs(cwd: string | undefined, options: { readonly allPages: true }): Iterable<PrListItem>;
  listOpenPrs(cwd: string | undefined, options: ListOpenPrsOptions | undefined): Iterable<PrListItem>;

  listOpenPrNumbers?(cwd: string): number[];
  fetchPrListItem?(prNumber: number, cwd: string): PrListItem | undefined;
  fetchPrSelectionData?(prNumber: number, cwd: string): PrSelectionData;

  findExistingPr(branch: string, cwd?: string): ExistingPr | undefined;

  createPullRequest(options: CreatePrOptions, cwd?: string): CreatePrResult;

  commentOnPr(prNumber: number, body: string, cwd?: string): CommentResult;

  commentOnIssue(issueNumber: number, body: string, cwd?: string): IssueCommentResult;

  closePr(prNumber: number, cwd?: string): MergeResult;

  mergePr(prNumber: number, cwd?: string, method?: import('../../core/models/config-types.js').MergeMethod, expectedHeadSha?: string, options?: { deleteBranch: boolean }): MergeResult;

  fetchPrCiFailure?(prNumber: number, headSha: string, cwd: string,
    options?: import('../../core/workflow/system/pr-execution-context.js').PrStatusFetchOptions,
  ): Promise<import('../../core/workflow/system/pr-ci.js').PrCiFailure>;
  rerunPrCi?(failure: import('../../core/workflow/system/pr-ci.js').PrCiFailure, cwd: string,
    options?: import('../../core/workflow/system/pr-execution-context.js').PrStatusFetchOptions,
  ): Promise<import('../../core/workflow/system/pr-ci.js').PrCiRerunResult>;
  fetchPrStatus?(prNumber: number, cwd?: string,
    options?: import('../../core/workflow/system/pr-execution-context.js').PrStatusFetchOptions,
  ): Promise<import('../../core/workflow/system/pr-execution-context.js').PrStatus>;
  fetchPrDetails?(prNumber: number, cwd: string, signal?: AbortSignal): Promise<import('../../core/workflow/system/pr-execution-context.js').PrDetails> | import('../../core/workflow/system/pr-execution-context.js').PrDetails;
}
