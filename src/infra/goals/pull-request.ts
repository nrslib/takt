import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import type { Language } from '../../core/models/types.js';
import { PrHeadObservationMismatchError } from '../../core/workflow/system/pr-execution-context.js';
import { getLabel } from '../../shared/i18n/index.js';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import { toLocalBranchRef } from '../../shared/utils/gitBranchValidation.js';
import { createPullRequestSafely } from '../git/index.js';
import { GitHubProvider } from '../github/GitHubProvider.js';
import { withPinnedGithubAccount } from '../github/account-context.js';
import { parseGitHubPullRequestTarget, type GitHubPullRequestTarget } from '../github/pull-request-target.js';
import { runPrCommand } from '../github/pr-command.js';
import { runGoalGit } from './git-command.js';
import type { Goal, GoalPrNotificationFailure } from './schema.js';
import { resolveConfigValue } from '../config/resolveConfigValue.js';
import { loadProjectConfig } from '../config/project/projectConfig.js';
import { detectVcsProvider } from '../git/detect.js';
import { buildSafeGitEnvironment } from '../task/git-environment.js';
import {
  observeManagerGoalPrHead, observeRepositoryGoalPrHead, prepareRepositoryGoalPrPush, readRepositoryGoalPrFetchUrl,
} from './repository-push.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';
import { observeExistingPrSummary, readPrHeadWithRetry, type PrSummaryObservation } from '../pr-summary/service.js';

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
  url: z.string(), headRefName: z.string(), baseRefName: z.string(), isCrossRepository: z.boolean(), headRefOid: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']).optional(),
});
type BodyUpdateDeferral = 'deadline' | 'unconfirmed';
type PreparedGoalPullRequest = NonNullable<Goal['pullRequest']> & { bodyUpdateDeferred?: BodyUpdateDeferral };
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
  if (changes === undefined) throw new Error('Goal PR completion requires a change summary');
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
): Promise<PreparedGoalPullRequest & { verifiedRepository?: string; previousSummary?: PrSummaryObservation }> {
  signal?.throwIfAborted();
  const providerType = resolveConfigValue(cwd, 'vcsProvider') ?? detectVcsProvider(cwd);
  if (providerType !== 'github') {
    throw new GoalPullRequestUnavailableError('Goal PR creation requires a GitHub origin or vcs_provider: github', 'configuration');
  }
  const summaryEnabled = resolveConfigValue(cwd, 'prSummary')?.enabled !== false;
  const publish = async (account: string | undefined) => {
    const pushed = await pushGoalPrBranch(cwd, goal, completion.goalSha, humanChecks, signal, assertCurrent, account, summaryEnabled);
    const previousSummary = pushed.previousSummary;
    const pullRequest = await createOrUpdateGoalPullRequest(
      cwd, goal, completion, pushed.humanChecks, language, signal, assertCurrent, pushed.githubRepo,
      previousSummary, pushed.previousTarget, summaryEnabled,
    );
    const observedUpdate = previousSummary !== undefined && previousSummary.number === pullRequest.number
      && previousSummary.url === pullRequest.url && previousSummary.head !== completion.goalSha;
    return { ...pullRequest,
      ...(pushed.githubRepo === undefined ? {} : { verifiedRepository: pushed.githubRepo }),
      ...(observedUpdate ? { previousSummary } : {}) };
  };
  return loadProjectConfig(cwd).manager?.goalPrPushAuth === 'repository'
    ? withPinnedGithubAccount(publish)
    : publish(undefined);
}

async function pushGoalPrBranch(
  cwd: string, goal: Goal, sha: string, humanChecks: string | undefined, signal: AbortSignal | undefined,
  assertCurrent: () => Promise<void>, account: string | undefined, summaryEnabled: boolean,
): Promise<{ humanChecks: string; githubRepo?: string; previousSummary?: PrSummaryObservation;
  previousTarget?: GitHubPullRequestTarget | null }> {
  let origin: { env: NodeJS.ProcessEnv; fetchUrl: string; account: string } | undefined;
  try {
    if (account === undefined) {
      await runGoalGit(cwd, ['remote', 'get-url', 'origin'], 4096, signal);
    } else {
      const env = await buildSafeGitEnvironment(cwd, { useRepositoryCredentials: true }, signal);
      origin = { env, fetchUrl: await readRepositoryGoalPrFetchUrl(cwd, env, signal), account };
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
  await assertCurrent();
  let previousSummary: PrSummaryObservation | undefined;
  // A rejected candidate is distinct from a PR that could not be found before the push.
  let previousTarget: GitHubPullRequestTarget | null | undefined;
  const observePreviousSummary = async (repo?: string) => {
    const repoArgs: [] | [string] = repo === undefined ? [] : [repo];
    previousSummary = await observeExistingPrSummary(cwd, () => {
      const candidate = new GitHubProvider().findExistingPr(goal.branch, cwd, ...repoArgs);
      previousTarget = goalPrObservationTarget(candidate ?? goal.pullRequest, goal.pullRequest, repo);
      return previousTarget ? candidate : undefined;
    }, { headBranch: goal.branch, baseBranch: goal.integrationBranch, repo, signal, enabled: summaryEnabled });
  };
  const push = origin === undefined ? undefined
    : await prepareRepositoryGoalPrPush(cwd, origin.fetchUrl, origin.account, origin.env, signal, undefined,
      observePreviousSummary).catch(pushFailure);
  try {
    if (push === undefined) await observePreviousSummary();
    const ref = toLocalBranchRef(goal.branch);
    if (previousSummary === undefined && previousTarget) {
      const head = push === undefined
        ? await observeManagerGoalPrHead(cwd, previousTarget, ref, signal)
        : await observeRepositoryGoalPrHead(cwd, push, ref, signal);
      if (head === null) {
        previousTarget = null;
      } else if (head !== undefined) {
        previousSummary = { number: previousTarget.number, url: previousTarget.url, head,
          headBranch: goal.branch, baseBranch: goal.integrationBranch };
      }
    }
    await assertCurrent();
    try {
      const destination = ['--', push?.remote ?? 'origin', `${sha}:${ref}`];
      if (push === undefined) {
        await runGoalGit(cwd, ['push', ...destination], 4096, signal);
      } else {
        await runGoalGit(cwd, [...push.args, ...destination], 4096, signal, [0], push.env);
      }
    } catch (error) {
      pushFailure(error);
    }
    return { humanChecks, githubRepo: push?.githubRepo, previousSummary, previousTarget };
  } finally {
    await push?.close();
  }
}

function requireGoalPullRequestRepository(url: string, githubRepo: string, number?: number) {
  const target = parseGitHubPullRequestTarget(url);
  if (`${new URL(target.url).host}/${target.owner}/${target.repo}`.toLowerCase() !== githubRepo.toLowerCase()
    || (number !== undefined && target.number !== number)) {
    throw new GoalPullRequestUnavailableError('GitHub returned a pull request that does not match the verified goal PR target.');
  }
  return target;
}

function goalPrObservationTarget(
  candidate: Goal['pullRequest'], saved: Goal['pullRequest'], githubRepo: string | undefined,
): GitHubPullRequestTarget | null | undefined {
  if (candidate === undefined) return;
  try {
    const target = githubRepo === undefined ? parseGitHubPullRequestTarget(candidate.url)
      : requireGoalPullRequestRepository(candidate.url, githubRepo);
    if (target.number !== candidate.number
      || (saved !== undefined && (saved.number !== target.number || parseGitHubPullRequestTarget(saved.url).url !== target.url))) {
      return null;
    }
    return target;
  } catch {
    return null;
  }
}

async function confirmPushedGoalPullRequest(
  cwd: string, target: GitHubPullRequestTarget, goal: Goal, head: string, previousHead: string | undefined,
  githubRepo: string | undefined, summaryEnabled: boolean, signal: AbortSignal | undefined, requireOpen = false,
): Promise<{ body?: string } | BodyUpdateDeferral> {
  const provider = new GitHubProvider(target);
  const read = async (readSignal: AbortSignal | undefined) => {
    if (githubRepo !== undefined) {
      const output = await runPrCommand(['pr', 'view', target.url, '--json',
        `url,headRefName,baseRefName,isCrossRepository,headRefOid,body${requireOpen ? ',state' : ''}`], cwd, { signal: readSignal });
      const details = RepositoryPullRequestSchema.parse(JSON.parse(output));
      requireGoalPullRequestRepository(details.url, githubRepo, target.number);
      return { head: details.headRefOid, headBranch: details.headRefName, baseBranch: details.baseRefName,
        sameRepository: !details.isCrossRepository, body: details.body, state: details.state };
    }
    const details = await provider.fetchPrDetails(target.number, cwd, readSignal);
    if (details.number !== target.number || details.prUrl !== target.url) {
      throw new Error('Existing PR does not match the verified goal PR target');
    }
    return { head: details.headSha, headBranch: details.headBranch, baseBranch: details.baseBranch,
      sameRepository: details.sameRepository };
  };
  const readMatchingGoal = async (readSignal: AbortSignal | undefined) => {
    const observed = await read(readSignal);
    if (!observed.sameRepository || observed.headBranch !== goal.branch || observed.baseBranch !== goal.integrationBranch) {
      throw new Error('Existing PR does not match the goal head and integration branch');
    }
    return observed;
  };
  if (!summaryEnabled) return readMatchingGoal(signal);
  const deadline = AbortSignal.timeout(90_000);
  const active = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
  if (previousHead === undefined) {
    const observed = await readMatchingGoal(active);
    active.throwIfAborted();
    return observed.head === head && (!requireOpen || observed.state === 'OPEN') ? observed : 'unconfirmed';
  }

  const observations = { previous: false, different: false };
  try {
    const details = await readPrHeadWithRetry(async (readSignal) => {
      const observed = await readMatchingGoal(readSignal).catch((error: unknown) => {
        if (error instanceof PrHeadObservationMismatchError) observations.different = true;
        throw error;
      });
      if (observed.head === previousHead) observations.previous = true;
      else observations.different = true;
      return observed;
    }, { head, previousHead, headBranch: goal.branch, baseBranch: goal.integrationBranch,
      detailUrl: target.url }, active);
    if (details.head !== head) throw new Error('Existing PR head does not match the pushed goal commit');
    return details;
  } catch (error) {
    signal?.throwIfAborted();
    if (observations.previous && !observations.different && deadline.aborted
      && (error === deadline.reason || (error instanceof Error && error.cause === deadline.reason))) {
      return 'deadline';
    }
    throw error;
  }
}

async function editGoalPullRequestBody(cwd: string, url: string, body: string, signal: AbortSignal | undefined) {
  signal?.throwIfAborted();
  try {
    await runPrCommand(['pr', 'edit', url, '--body', body], cwd, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    const stderr = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr.trim() : '';
    const diagnostic = stderr === '' ? 'No diagnostic from GitHub CLI' : safeExternalErrorMessage(stderr);
    throw new GoalPullRequestUnavailableError('Goal PR body update failed: ' + diagnostic, 'body', diagnostic);
  }
  signal?.throwIfAborted();
}

export async function retryGoalPullRequestBody(
  cwd: string, goal: Goal, completion: NonNullable<Goal['completion']>, language: Language,
  signal: AbortSignal | undefined, assertCurrent: () => Promise<void>,
): Promise<boolean> {
  const pending = completion.pendingPullRequestBody;
  const target = goalPrObservationTarget(pending, goal.pullRequest, undefined);
  if (!target || completion.humanChecks === undefined) {
    throw new GoalPullRequestUnavailableError('The deferred PR body does not match the saved completion', 'body');
  }
  const repo = `${new URL(target.url).host}/${target.owner}/${target.repo}`;
  await assertCurrent();
  let previous: string;
  let body: string;
  try {
    const observed = await confirmPushedGoalPullRequest(cwd, target, goal, completion.goalSha, undefined, repo, true, signal, true);
    if (typeof observed === 'string') return false;
    if (observed.body === undefined) throw new Error('Verified PR body is unavailable');
    previous = observed.body;
    body = replaceGoalPullRequestBody(previous, buildGoalPullRequestBody(goal, completion, completion.humanChecks, language));
  } catch (error) {
    signal?.throwIfAborted();
    throw new GoalPullRequestUnavailableError(`Goal PR body read failed: ${safeExternalErrorMessage(error)}`, 'body');
  }
  await assertCurrent();
  if (body !== previous) await editGoalPullRequestBody(cwd, target.url, body, signal);
  return true;
}

async function createOrUpdateGoalPullRequest(
  cwd: string, goal: Goal, completion: NonNullable<Goal['completion']>, humanChecks: string,
  language: Language, signal: AbortSignal | undefined, assertCurrent: () => Promise<void>, githubRepo: string | undefined,
  previousSummary: PrSummaryObservation | undefined, previousTarget: GitHubPullRequestTarget | null | undefined,
  summaryEnabled: boolean,
): Promise<PreparedGoalPullRequest> {
  await assertCurrent();
  const provider = new GitHubProvider();
  const existing = githubRepo === undefined
    ? provider.findExistingPr(goal.branch, cwd)
    : provider.findExistingPr(goal.branch, cwd, githubRepo);
  if (existing !== undefined) {
    const target = githubRepo === undefined ? undefined : requireGoalPullRequestRepository(existing.url, githubRepo, existing.number);
    const observedHead = previousSummary?.number === existing.number && previousSummary.url === existing.url
      && previousSummary.headBranch === goal.branch && previousSummary.baseBranch === goal.integrationBranch
      ? previousSummary.head : undefined;
    let confirmation: { body?: string } | BodyUpdateDeferral = {};
    if (target === undefined && observedHead === undefined) {
      const details = await provider.fetchPrDetails(existing.number, cwd, signal);
      if (!details.sameRepository || details.headBranch !== goal.branch || details.baseBranch !== goal.integrationBranch) {
        throw new Error('Existing PR does not match the goal head and integration branch');
      }
      if (summaryEnabled) {
        if (details.number !== existing.number || details.prUrl !== parseGitHubPullRequestTarget(existing.url).url) {
          throw new GoalPullRequestUnavailableError('Existing PR does not match the verified goal PR target', 'body');
        }
        if (details.headSha !== completion.goalSha) confirmation = 'unconfirmed';
      }
    }
    let update: { body: string } | BodyUpdateDeferral;
    try {
      if (target !== undefined || observedHead !== undefined) {
        confirmation = await confirmPushedGoalPullRequest(cwd, target ?? parseGitHubPullRequestTarget(existing.url), goal,
          completion.goalSha, observedHead, githubRepo, summaryEnabled, signal);
      }
      if (typeof confirmation === 'string') {
        update = confirmation;
      } else {
        const previous = confirmation.body ?? PullRequestBodySchema.parse(JSON.parse(await runPrCommand(
          ['pr', 'view', existing.url, '--json', 'body'], cwd, { signal },
        ))).body;
        update = { body: replaceGoalPullRequestBody(previous, buildGoalPullRequestBody(goal, completion, humanChecks, language)) };
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw new GoalPullRequestUnavailableError(`Goal PR body read failed: ${safeExternalErrorMessage(error)}`, 'body');
    }
    signal?.throwIfAborted();
    await assertCurrent();
    if (typeof update === 'string') {
      if (update === 'unconfirmed') {
        const candidate = goalPrObservationTarget(existing, goal.pullRequest, githubRepo);
        if (!candidate || previousTarget === null
          || (previousTarget !== undefined && previousTarget.url !== candidate.url)) {
          throw new GoalPullRequestUnavailableError('Existing PR does not match the verified goal PR target', 'body');
        }
      }
      return { ...existing, bodyUpdateDeferred: update };
    }
    await editGoalPullRequestBody(cwd, target?.url ?? existing.url, update.body, signal);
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
