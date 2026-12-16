import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import type { Language } from '../../core/models/types.js';
import { getLabel } from '../../shared/i18n/index.js';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import { toLocalBranchRef } from '../../shared/utils/gitBranchValidation.js';
import { createPullRequestSafely } from '../git/index.js';
import { GitHubProvider } from '../github/GitHubProvider.js';
import { withPinnedGithubAccount } from '../github/account-context.js';
import { parseGitHubPullRequestTarget } from '../github/pull-request-target.js';
import { runPrCommand } from '../github/pr-command.js';
import { runGoalGit } from './git-command.js';
import type { Goal, GoalPrNotificationFailure } from './schema.js';
import { resolveConfigValue } from '../config/resolveConfigValue.js';
import { loadProjectConfig } from '../config/project/projectConfig.js';
import { detectVcsProvider } from '../git/detect.js';
import { buildSafeGitEnvironment } from '../task/git-environment.js';
import { prepareRepositoryGoalPrPush } from './repository-push.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';

export class GoalPullRequestUnavailableError extends Error {
  readonly notificationFailure: GoalPrNotificationFailure;

  constructor(message: string, readonly operation: GoalPrNotificationFailure['operation'] = 'create', diagnostic: string = message) {
    super(message);
    const cause = /could not resolve to a repository|repository not found/iu.test(diagnostic) ? 'repository_unavailable'
      : /resource not accessible|permission denied|403 forbidden|write access to repository not granted/iu.test(diagnostic) ? 'access_denied'
      : /auth login|authentication required|not logged in|401 unauthorized/iu.test(diagnostic) ? 'authentication_required'
      : 'unknown';
    const fingerprint = createHash('sha256').update(JSON.stringify([operation, sanitizeSensitiveText(diagnostic).replace(/\s+/gu, ' ').trim()])).digest('hex');
    this.notificationFailure = { operation, cause, fingerprint };
  }
}

const TAKT_BODY_START = '<!-- takt:goal-pr:start -->';
const TAKT_BODY_END = '<!-- takt:goal-pr:end -->';
const PullRequestBodySchema = z.object({ body: z.string() });
const RepositoryPullRequestSchema = PullRequestBodySchema.extend({
  url: z.string(), headRefName: z.string(), baseRefName: z.string(), isCrossRepository: z.boolean(),
});
const CODERABBIT_RELEASE_NOTES_START = '<!-- This is an auto-generated comment: release notes by coderabbit.ai -->';
const CODERABBIT_RELEASE_NOTES_END = '<!-- end of auto-generated comment: release notes by coderabbit.ai -->';

function escapeGoalBodyMarkers(value: string): string {
  let escaped = value;
  for (const marker of [TAKT_BODY_START, TAKT_BODY_END, CODERABBIT_RELEASE_NOTES_START, CODERABBIT_RELEASE_NOTES_END]) {
    escaped = escaped.replaceAll(marker, marker.replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
  }
  return escaped;
}

function buildGoalPullRequestBody(
  goal: Goal, completion: NonNullable<Goal['completion']>, humanChecks: string, language: Language,
): string {
  const changes = completion.changeSummary;
  return [
    TAKT_BODY_START,
    `## ${getLabel('manager.goalPr.objective', language)}`, escapeGoalBodyMarkers(goal.objective),
    `## ${getLabel('manager.goalPr.changes', language)}`,
    ...changes.files.map((file) => `- ${escapeGoalBodyMarkers(file.path)}`),
    ...(changes.truncated ? [getLabel('manager.goalPr.truncated', language)] : []),
    `## ${getLabel('manager.goalPr.verification', language)}`, escapeGoalBodyMarkers(completion.summary),
    `## ${getLabel('manager.goalPr.humanChecks', language)}`, escapeGoalBodyMarkers(humanChecks), TAKT_BODY_END,
  ].join('\n\n');
}

function codeRabbitRanges(body: string): Array<{ start: number; end: number }> {
  const notes: Array<{ start: number; end: number }> = [];
  let offset = 0;
  while (offset < body.length) {
    const start = body.indexOf(CODERABBIT_RELEASE_NOTES_START, offset);
    const end = body.indexOf(CODERABBIT_RELEASE_NOTES_END, offset);
    if (start === -1 && end === -1) break;
    if (start === -1 || end === -1 || end < start) {
      throw new Error('CodeRabbit release note markers are incomplete');
    }
    const nextStart = body.indexOf(CODERABBIT_RELEASE_NOTES_START, start + CODERABBIT_RELEASE_NOTES_START.length);
    if (nextStart !== -1 && nextStart < end) {
      throw new Error('CodeRabbit release note markers are nested');
    }
    const afterEnd = end + CODERABBIT_RELEASE_NOTES_END.length;
    notes.push({ start, end: afterEnd });
    offset = afterEnd;
  }
  return notes;
}

function replaceGoalPullRequestBody(body: string, replacement: string): string {
  const start = body.indexOf(TAKT_BODY_START);
  const end = body.indexOf(TAKT_BODY_END);
  if (start === -1 && end === -1) {
    const notes = codeRabbitRanges(body).map((range) => body.slice(range.start, range.end));
    return [replacement, ...notes].join('\n\n');
  }
  if (start === -1 || end < start
    || body.indexOf(TAKT_BODY_START, start + TAKT_BODY_START.length) !== -1
    || body.indexOf(TAKT_BODY_END, end + TAKT_BODY_END.length) !== -1) {
    throw new Error('TAKT PR body markers are incomplete or duplicated');
  }
  const afterEnd = end + TAKT_BODY_END.length;
  if (codeRabbitRanges(body).some((range) => start < range.end && range.start < afterEnd)) {
    throw new Error('TAKT PR body markers overlap CodeRabbit release notes');
  }
  return body.slice(0, start) + replacement + body.slice(afterEnd);
}

export async function prepareGoalPullRequest(
  cwd: string, goal: Goal, completion: NonNullable<Goal['completion']>,
  humanChecks: string | undefined, language: Language, signal: AbortSignal | undefined,
  assertCurrent: () => Promise<void>,
): Promise<NonNullable<Goal['pullRequest']>> {
  signal?.throwIfAborted();
  const providerType = resolveConfigValue(cwd, 'vcsProvider') ?? detectVcsProvider(cwd);
  if (providerType !== 'github') {
    throw new GoalPullRequestUnavailableError('Goal PR creation requires a GitHub origin or vcs_provider: github', 'configuration');
  }
  const publish = async (account: string | undefined) => {
    const pushed = await pushGoalPrBranch(cwd, goal.branch, completion.goalSha, humanChecks, signal, assertCurrent, account);
    return createOrUpdateGoalPullRequest(cwd, goal, completion, pushed.humanChecks, language, signal, assertCurrent, pushed.githubRepo);
  };
  return loadProjectConfig(cwd).manager?.goalPrPushAuth === 'repository'
    ? withPinnedGithubAccount(publish)
    : publish(undefined);
}

async function pushGoalPrBranch(
  cwd: string, branch: string, sha: string, humanChecks: string | undefined, signal: AbortSignal | undefined,
  assertCurrent: () => Promise<void>, account: string | undefined,
): Promise<{ humanChecks: string; githubRepo?: string }> {
  let origin: { env: NodeJS.ProcessEnv; fetchUrl: string; account: string } | undefined;
  try {
    const args = ['remote', 'get-url', 'origin'];
    if (account === undefined) {
      await runGoalGit(cwd, args, 4096, signal);
    } else {
      const env = await buildSafeGitEnvironment(cwd, { useRepositoryCredentials: true }, signal);
      const result = await runGoalGit(cwd, args, 4096, signal, [0], env);
      if (result.truncated) throw new Error('Origin URL exceeds the output limit.');
      origin = { env, fetchUrl: result.output.toString('utf8').trimEnd(), account };
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw new GoalPullRequestUnavailableError(`Goal PR origin unavailable: ${safeExternalErrorMessage(error)}`, 'origin');
  }
  if (humanChecks === undefined || humanChecks.trim().length === 0) {
    throw new Error('humanChecks is required for a goal PR');
  }
  const pushFailure = (error: unknown): never => {
    signal?.throwIfAborted();
    throw new GoalPullRequestUnavailableError(`Goal PR push failed: ${safeExternalErrorMessage(error)}`, 'push');
  };
  const push = origin === undefined ? undefined
    : await prepareRepositoryGoalPrPush(cwd, origin.fetchUrl, origin.account, origin.env, signal).catch(pushFailure);
  try {
    await assertCurrent();
    try {
      const destination = ['--', push?.remote ?? 'origin', `${sha}:${toLocalBranchRef(branch)}`];
      if (push === undefined) {
        await runGoalGit(cwd, ['push', ...destination], 4096, signal);
      } else {
        await runGoalGit(cwd, [...push.args, ...destination], 4096, signal, [0], push.env);
      }
    } catch (error) {
      pushFailure(error);
    }
  } finally {
    await push?.close();
  }
  return { humanChecks, githubRepo: push?.githubRepo };
}

function requireGoalPullRequestRepository(url: string, githubRepo: string, number?: number) {
  const target = parseGitHubPullRequestTarget(url);
  if (`${new URL(target.url).host}/${target.owner}/${target.repo}`.toLowerCase() !== githubRepo.toLowerCase()
    || (number !== undefined && target.number !== number)) {
    throw new GoalPullRequestUnavailableError('GitHub returned a pull request that does not match the verified goal PR target.');
  }
  return target;
}

async function createOrUpdateGoalPullRequest(
  cwd: string, goal: Goal, completion: NonNullable<Goal['completion']>, humanChecks: string,
  language: Language, signal: AbortSignal | undefined, assertCurrent: () => Promise<void>, githubRepo: string | undefined,
): Promise<NonNullable<Goal['pullRequest']>> {
  await assertCurrent();
  const provider = new GitHubProvider();
  const existing = githubRepo === undefined
    ? provider.findExistingPr(goal.branch, cwd)
    : provider.findExistingPr(goal.branch, cwd, githubRepo);
  if (existing !== undefined) {
    const target = githubRepo === undefined ? undefined : requireGoalPullRequestRepository(existing.url, githubRepo, existing.number);
    if (target === undefined) {
      const details = await provider.fetchPrDetails(existing.number, cwd, signal);
      if (!details.sameRepository || details.headBranch !== goal.branch || details.baseBranch !== goal.integrationBranch) {
        throw new Error('Existing PR does not match the goal head and integration branch');
      }
    }
    const generated = buildGoalPullRequestBody(goal, completion, humanChecks, language);
    let body: string;
    try {
      const fields = target === undefined ? 'body' : 'url,headRefName,baseRefName,isCrossRepository,body';
      const output = await runPrCommand(['pr', 'view', target?.url ?? existing.url, '--json', fields], cwd, { signal });
      const previous = JSON.parse(output);
      if (githubRepo !== undefined) {
        const details = RepositoryPullRequestSchema.parse(previous);
        requireGoalPullRequestRepository(details.url, githubRepo, existing.number);
        if (details.isCrossRepository || details.headRefName !== goal.branch || details.baseRefName !== goal.integrationBranch) {
          throw new Error('Existing PR does not match the goal head and integration branch');
        }
        body = replaceGoalPullRequestBody(details.body, generated);
      } else {
        body = replaceGoalPullRequestBody(PullRequestBodySchema.parse(previous).body, generated);
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw new GoalPullRequestUnavailableError(`Goal PR body read failed: ${safeExternalErrorMessage(error)}`, 'body');
    }
    signal?.throwIfAborted();
    await assertCurrent();
    try {
      await runPrCommand(['pr', 'edit', target?.url ?? existing.url, '--body', body], cwd, { signal });
    } catch (error) {
      signal?.throwIfAborted();
      const stderr = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr.trim() : '';
      const diagnostic = stderr === '' ? 'No diagnostic from GitHub CLI' : safeExternalErrorMessage(stderr);
      throw new GoalPullRequestUnavailableError('Goal PR body update failed: ' + diagnostic, 'body', diagnostic);
    }
    signal?.throwIfAborted();
    return target === undefined ? existing : { number: target.number, url: target.url };
  }
  const body = buildGoalPullRequestBody(goal, completion, humanChecks, language);
  signal?.throwIfAborted();
  await assertCurrent();
  const result = createPullRequestSafely(provider, {
    branch: goal.branch, base: goal.integrationBranch, title: truncateUtf8(goal.objective, 200).value, body,
    ...(githubRepo === undefined ? {} : { repo: githubRepo }),
  }, cwd);
  if (!result.success) {
    // Child-process errors embed the generated PR body in the command line; use stderr for categorization instead.
    const diagnostic = result.errorOutput ?? (result.error?.startsWith('Command failed:') === false
      ? result.error : 'No diagnostic from GitHub CLI');
    throw new GoalPullRequestUnavailableError(`Goal PR creation failed: ${result.error}`, 'create', diagnostic);
  }
  if (result.url === undefined) throw new Error('Goal PR creation returned no URL');
  const { number, url } = githubRepo === undefined ? parseGitHubPullRequestTarget(result.url)
    : requireGoalPullRequestRepository(result.url, githubRepo);
  signal?.throwIfAborted();
  return { number, url };
}
