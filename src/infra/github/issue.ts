import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';
/**
 * GitHub Issue utilities
 */

import { execFileSync } from 'node:child_process';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';
import { getIssueCommentFailureReason } from '../git/issue-comment-error.js';
import { fetchPaginatedApi } from '../git/paginated-api.js';
import { resolveRepositoryNameWithOwner } from './repository.js';
import type {
  CliStatus,
  CloseIssueResult,
  CreateIssueOptions,
  CreateIssueResult,
  Issue,
  IssueCommentResult,
  IssueListItem,
} from '../git/types.js';
import { normalizePublicIssueUrl } from '../git/types.js';
import { parseIssueNumberFromUrl } from '../git/format.js';
import { GithubAccountUnavailableError } from './account-context.js';

const log = createLogger('github');
const OPEN_ISSUES_PER_PAGE = 100;

interface GhIssueListResponseItem {
  number: number;
  title: string;
  labels: Array<{ name: string }>;
  updated_at: string;
  pull_request?: object;
}

/**
 * Check if `gh` CLI is available and authenticated.
 */
export function checkGhCli(cwd: string): CliStatus {
  try {
    execFileSync('gh', ['auth', 'status'], { cwd, env: buildChildProcessEnv(), stdio: 'pipe' });
    return { available: true };
  } catch (error) {
    if (error instanceof GithubAccountUnavailableError) throw error;
    try {
      execFileSync('gh', ['--version'], { cwd, env: buildChildProcessEnv(), stdio: 'pipe' });
      return {
        available: false,
        error: 'gh CLI is installed but not authenticated. Run `gh auth login` first.',
      };
    } catch (error) {
      if (error instanceof GithubAccountUnavailableError) throw error;
      return {
        available: false,
        error: 'gh CLI is not installed. Install it from https://cli.github.com/',
      };
    }
  }
}

/**
 * Fetch issue content via `gh issue view`.
 * Throws on failure (issue not found, network error, etc.).
 */
export function fetchIssue(issueNumber: number, cwd: string): Issue {
  log.debug('Fetching issue', { issueNumber });

  const raw = execFileSync(
    'gh',
    ['issue', 'view', String(issueNumber), '--json', 'number,title,body,labels,comments'],
    { cwd, env: buildChildProcessEnv(), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] },
  );

  const data = JSON.parse(raw) as {
    number: number;
    title: string;
    body: string;
    labels: Array<{ name: string }>;
    comments: Array<{ author: { login: string }; body: string }>;
  };

  return {
    number: data.number,
    title: data.title,
    body: data.body ?? '',
    labels: data.labels.map((l) => l.name),
    comments: data.comments.map((c) => ({
      author: c.author.login,
      body: c.body,
    })),
  };
}

export function commentOnIssue(issueNumber: number, body: string, cwd: string): IssueCommentResult {
  const ghStatus = checkGhCli(cwd);
  if (!ghStatus.available) {
    return { success: false, error: ghStatus.error };
  }

  try {
    execFileSync('gh', ['issue', 'comment', String(issueNumber), '--body-file', '-'], {
      cwd,
      env: buildChildProcessEnv(),
      encoding: 'utf-8',
      input: body,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { success: true };
  } catch (err) {
    const errorMessage = getIssueCommentFailureReason(err, body);
    log.error('Issue comment failed', { issueNumber, error: errorMessage });
    return { success: false, error: errorMessage };
  }
}

export function listOpenIssues(cwd: string): IssueListItem[] {
  log.debug('Listing open issues');

  const repo = resolveRepositoryNameWithOwner(cwd);
  const data = fetchPaginatedApi<GhIssueListResponseItem>({
    command: 'gh',
    cwd,
    context: 'open issue list',
    initialEndpoint: `repos/${repo}/issues?state=open&per_page=${OPEN_ISSUES_PER_PAGE}&page=1`,
    parsePage: (body) => {
      const page = JSON.parse(body) as GhIssueListResponseItem[];
      return page.filter((item) => item.pull_request === undefined);
    },
  });

  return data.map((issue) => ({
    number: issue.number,
    title: issue.title,
    labels: issue.labels.map((label) => label.name),
    updated_at: issue.updated_at,
  }));
}

/**
 * Filter labels to only those that exist on the repository.
 */
function filterExistingLabels(labels: string[], cwd: string): string[] {
  try {
    const existing = new Set(
      execFileSync('gh', ['label', 'list', '--json', 'name', '-q', '.[].name'], {
        cwd,
        env: buildChildProcessEnv(),
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      })
        .trim()
        .split('\n')
        .filter((l) => l.length > 0),
    );
    return labels.filter((l) => existing.has(l));
  } catch (err) {
    log.error('Failed to fetch labels', { error: getErrorMessage(err) });
    return [];
  }
}

/**
 * Create a GitHub Issue via `gh issue create`.
 */
export function createIssue(options: CreateIssueOptions, cwd: string): CreateIssueResult {
  const ghStatus = checkGhCli(cwd);
  if (!ghStatus.available) {
    return { success: false, error: ghStatus.error };
  }

  const args = ['issue', 'create', '--title', options.title, '--body', options.body];
  if (options.labels && options.labels.length > 0) {
    const validLabels = filterExistingLabels(options.labels, cwd);
    if (validLabels.length > 0) {
      args.push('--label', validLabels.join(','));
    }
  }

  log.info('Creating issue', { title: options.title });

  let output: string;
  try {
    output = execFileSync('gh', args, {
      cwd,
      env: buildChildProcessEnv(),
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    const errorMessage = getErrorMessage(err);
    log.error('Issue creation failed', { error: errorMessage });
    return { success: false, error: errorMessage };
  }

  const url = output.trim();
  const publicUrl = normalizePublicIssueUrl(url);
  try {
    const issueNumber = parseIssueNumberFromUrl(url);
    log.info('Issue created', { url: publicUrl, issueNumber });
    return {
      success: true,
      issueNumber,
      ...(publicUrl !== undefined ? { url: publicUrl } : {}),
    };
  } catch (err) {
    const errorMessage = 'Failed to extract issue number from created issue URL';
    log.error('Issue number extraction failed after issue creation', {
      error: getErrorMessage(err),
      ...(publicUrl !== undefined ? { url: publicUrl } : {}),
    });
    return {
      success: false,
      issueCreated: true,
      ...(publicUrl !== undefined ? { url: publicUrl } : {}),
      error: errorMessage,
    };
  }
}

export function closeIssue(issueNumber: number, comment: string, cwd: string): CloseIssueResult {
  const ghStatus = checkGhCli(cwd);
  if (!ghStatus.available) {
    return { success: false, error: ghStatus.error };
  }

  try {
    execFileSync('gh', ['issue', 'close', String(issueNumber), '--comment', comment], {
      cwd,
      env: buildChildProcessEnv(),
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { success: true, commentCreated: true };
  } catch (err) {
    const errorMessage = getErrorMessage(err);
    log.error('Issue close failed', { issueNumber, error: errorMessage });
    return { success: false, error: errorMessage };
  }
}
