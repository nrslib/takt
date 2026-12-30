import { withManagerGithubAccount } from './githubAccount.js';
import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { z } from 'zod/v4';
import type { TurnEvent } from '../../core/daemon/events.js';
import { conversationId } from '../../infra/conversations/identity.js';
import type { DaemonPersistedFiles } from '../../infra/daemon/persistedFiles.js';
import { hasCode, readPrivateFile, writePrivateFile } from '../../infra/daemon/privateFile.js';
import type { Goal } from '../../infra/goals/schema.js';
import { parseGitHubPullRequestTarget } from '../../infra/github/pull-request-target.js';
import { fetchPreparedPrObservation, type PreparedPrObservation } from '../../infra/github/pr-status.js';
import { GithubAccountUnavailableError } from '../../infra/github/account-context.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import type { SlackDeliveryResult } from '../../infra/slack/client.js';
import { getLabel } from '../../shared/i18n/index.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { globalDaemonConfiguration, readDaemonConfiguration } from './configuration.js';
import { ConversationError } from '../manager/conversationErrors.js';
import type { DaemonConversations } from './conversationState.js';
import { iterateWatchEntries } from './watchers/files.js';
import { readWatchTasks, type WatchTask } from './watchers/state.js';
import { resolveMergeSettings } from '../merge/settings.js';

const PREFIX = 'prepared-pr-';
const BATCH_LIMIT = 8;
const time = z.number().int().nonnegative();
const candidateSchema = z.object({
  repositoryDirectory: z.string().refine(isAbsolute),
  goalId: z.uuid(),
  taskName: z.string().min(1),
  runSlug: z.string().min(1),
  head: z.string().regex(/^[a-f0-9]{40}$/iu),
  attempts: time,
  retryAt: time,
  noticeHandled: z.boolean(),
}).strict();
type Candidate = z.infer<typeof candidateSchema>;
type CandidateIdentity = Pick<Candidate, 'repositoryDirectory' | 'goalId' | 'taskName' | 'runSlug' | 'head'>;
type PreparedPr = NonNullable<ReturnType<typeof currentPreparedGoalPr>>;
interface SlackNoticeSender { channelId: string; deliver(message: string): Promise<SlackDeliveryResult> }

export const isPreparedGoalPrNotice = (id: string): boolean => id.startsWith(PREFIX);

function preparedGoalTask(goal: Goal, task: WatchTask | undefined) {
  if (goal.status !== 'awaiting_merge' || goal.executionStatus !== 'active' || goal.pullRequest === undefined) return undefined;
  if (task?.run_slug === undefined || task.status !== 'completed' || task.merge_until !== 'prepare'
    || task.completion?.success !== true || task.completion.interrupted || task.completion.mergeOutcome !== 'prepared'
    || task.completion.preparedPrHeadSha === undefined) return undefined;
  if (task.pr_number !== goal.pullRequest.number
    || task.pr_url === undefined || task.branch !== goal.branch || task.base_branch !== goal.integrationBranch) return undefined;
  const pr = parseGitHubPullRequestTarget(goal.pullRequest.url);
  if (pr.number !== goal.pullRequest.number || parseGitHubPullRequestTarget(task.pr_url).url !== pr.url) return undefined;
  return { pr, head: task.completion.preparedPrHeadSha, branch: goal.branch, baseBranch: goal.integrationBranch,
    taskName: task.name, runSlug: task.run_slug };
}

function currentPreparedGoalPr(goal: Goal, tasks: readonly WatchTask[]) {
  return preparedGoalTask(goal, tasks.filter((task) => task.goal_id === goal.id && task.merge_task === true).at(-1));
}

function noticeId(repositoryDirectory: string, goalId: string, prepared: PreparedPr): string {
  return PREFIX + hash([repositoryDirectory, goalId, prepared.pr.url, prepared.head, prepared.taskName, prepared.runSlug]);
}

function receiptPath(directory: string, id: string): string {
  return join(directory, 'director-prepared-pr', 'slack', id + '.json');
}

export async function displayPreparedGoalPr(configDirectory: string, repositoryDirectory: string, goal: Goal,
  tasks: readonly WatchTask[]) {
  if (goal.completion === undefined) return undefined;
  // A later preparation can start at the head pushed by an earlier successful preparation.
  const heads = new Set([goal.completion.goalSha]);
  let prepared: PreparedPr | undefined;
  for (const task of tasks) {
    if (task.goal_id !== goal.id || task.merge_task !== true) continue;
    const start = task.merge_clone_head_sha ?? task.merge_initial_head_sha;
    const includesSubmission = (start !== undefined && heads.has(start)) || task.merge_retry_heads?.some((sha) => heads.has(sha));
    prepared = includesSubmission ? preparedGoalTask(goal, task) : undefined;
    if (prepared !== undefined) heads.add(prepared.head);
  }
  if (prepared === undefined) return undefined;
  const path = obsoletePath(configDirectory, { ...prepared, repositoryDirectory, goalId: goal.id });
  if (await readPrivateFile(path, 128) !== undefined) return undefined;
  return { number: prepared.pr.number, url: prepared.pr.url, head: prepared.head };
}

function hash(values: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function candidateName(candidate: CandidateIdentity): string {
  return hash([candidate.repositoryDirectory, candidate.goalId, candidate.taskName, candidate.runSlug, candidate.head]) + '.json';
}

function obsoletePath(directory: string, candidate: CandidateIdentity): string {
  return join(directory, 'director-prepared-pr', 'obsolete', candidateName(candidate));
}

function matchesLivePr(value: PreparedPrObservation | undefined, prepared: PreparedPr): boolean {
  return value === undefined || value.kind === 'observed' && value.state === 'OPEN'
    && value.head === prepared.head && value.branch === prepared.branch && value.baseBranch === prepared.baseBranch;
}

/** Durable work items survive inbox retirement and daemon restarts. */
export class PreparedGoalPrNotices {
  private readonly pending: string;
  private scan?: ReturnType<typeof iterateWatchEntries>;

  constructor(private readonly files: DaemonPersistedFiles, private readonly conversations: DaemonConversations,
    private readonly onError: (error: unknown) => void, private readonly now: () => number = Date.now) {
    this.pending = join(conversations.routing.directory, 'director-prepared-pr', 'pending');
  }

  async enqueue(event: TurnEvent, signal: AbortSignal): Promise<boolean> {
    if (event.kind !== 'task_completed' || !event.result.success || event.result.interrupted || event.result.mergeOutcome !== 'prepared'
      || event.result.preparedPrHeadSha === undefined || event.task.runSlug === undefined) return false;
    const { repositoryDirectory, goalId, taskName, runSlug } = event.task;
    const candidate = candidateSchema.parse({ repositoryDirectory, goalId, taskName, runSlug,
      head: event.result.preparedPrHeadSha, attempts: 0, retryAt: 0, noticeHandled: false });
    const path = join(this.pending, candidateName(candidate));
    if (await readPrivateFile(path, 16 * 1024) === undefined) await writePrivateFile(path, JSON.stringify(candidate), signal);
    return true;
  }

  async check(sender: SlackNoticeSender | undefined, signal: AbortSignal): Promise<void> {
    this.scan ??= iterateWatchEntries(this.pending);
    for (let count = 0; count < BATCH_LIMIT; count++) {
      signal.throwIfAborted();
      const next = await this.scan.next();
      if (next.done) {
        this.scan = undefined;
        return;
      }
      const entry = next.value;
      if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/u.test(entry.name)) continue;
      const path = join(this.pending, entry.name);
      try {
        const value = await readPrivateFile(path, 16 * 1024);
        if (value === undefined) continue;
        const candidate = candidateSchema.parse(JSON.parse(value.toString('utf8')) as unknown);
        if (candidateName(candidate) !== entry.name) throw new Error('Prepared PR work item identity mismatch');
        if (candidate.retryAt > this.now()) continue;
        let finished: boolean;
        try { finished = await this.process(candidate, sender, signal); }
        catch (error) {
          if (signal.aborted) throw error;
          this.onError(error);
          await this.defer(path, candidate, candidate.noticeHandled, signal);
          continue;
        }
        if (finished) await unlink(path).catch((error: unknown) => { if (!hasCode(error, 'ENOENT')) throw error; });
        else await this.defer(path, candidate, true, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        this.onError(error);
      }
    }
  }

  private async defer(path: string, candidate: Candidate, noticeHandled: boolean, signal: AbortSignal): Promise<void> {
    const attempts = Math.min(candidate.attempts + 1, 4);
    await writePrivateFile(path, JSON.stringify({ ...candidate, attempts, noticeHandled,
      retryAt: this.now() + Math.min(5_000 * 2 ** candidate.attempts, 60_000) }), signal);
  }

  async close(): Promise<void> {
    await this.scan?.return(undefined);
    this.scan = undefined;
  }

  // Deferred work remains durable without keeping a non-resident daemon alive during backoff.
  async hasUnprocessedNotice(): Promise<boolean> {
    for await (const entry of iterateWatchEntries(this.pending)) {
      if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/u.test(entry.name)) continue;
      try {
        const raw = await readPrivateFile(join(this.pending, entry.name), 16 * 1024);
        if (raw === undefined) continue;
        const candidate = candidateSchema.parse(JSON.parse(raw.toString('utf8')) as unknown);
        if (!candidate.noticeHandled && candidate.retryAt <= this.now()) return true;
      } catch { /* The delivery loop reports unreadable work items. */ }
    }
    return false;
  }

  private async readEvidence(candidate: Candidate) {
    const { repositoryDirectory, goalId, taskName, runSlug, head } = candidate;
    const assignment = await this.conversations.routing.resolve({ kind: 'repository', repositoryDirectory }).catch((error: unknown) => {
      if (hasCode(error, 'ENOENT') || error instanceof ConversationError && error.code === 'invalid_assignment') return undefined;
      throw error;
    });
    if (assignment === undefined) return undefined;
    const managerId = conversationId(assignment);
    if (await new DirectorManagerStateStore(this.conversations.routing.directory).isFired(managerId)) return undefined;
    const goal = await this.files.readGoal(repositoryDirectory, goalId);
    if (goal === undefined) return undefined;
    const prepared = currentPreparedGoalPr(goal, await readWatchTasks(repositoryDirectory));
    if (prepared?.taskName !== taskName || prepared.runSlug !== runSlug || prepared.head !== head) return undefined;
    return { prepared, goal, managerId };
  }

  private async process(candidate: Candidate, sender: SlackNoticeSender | undefined,
    signal: AbortSignal): Promise<boolean> {
    const { repositoryDirectory, goalId } = candidate;
    const evidence = await this.readEvidence(candidate);
    if (evidence === undefined) return true;
    const { prepared } = evidence;
    const configDirectory = this.conversations.routing.directory;
    const [global, project] = await Promise.all([
      globalDaemonConfiguration(configDirectory),
      readDaemonConfiguration(join(repositoryDirectory, '.takt', 'config.yaml')),
    ]);
    if ((project.manager?.notifications?.awaiting_merge ?? global.manager?.notifications?.awaiting_merge) === false) return true;
    const preparedNoticeId = noticeId(repositoryDirectory, goalId, prepared);
    const receipt = receiptPath(configDirectory, preparedNoticeId);
    const obsolete = obsoletePath(configDirectory, candidate);
    if (await readPrivateFile(receipt, 128) !== undefined || await readPrivateFile(obsolete, 128) !== undefined) return true;
    const channelId = global.director?.slack?.channel_id;
    const canPost = sender !== undefined && sender.channelId === channelId;
    const saved = await this.conversations.notifications.read(preparedNoticeId);
    if (saved !== undefined && !canPost) return channelId === undefined;
    const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      ci: resolveMergeSettings(project.merge ?? global.merge).ci };
    const observation = await withManagerGithubAccount(configDirectory, evidence.managerId,
      () => fetchPreparedPrObservation(prepared.pr, repositoryDirectory, options, prepared).catch((error: unknown) => {
        if (error instanceof GithubAccountUnavailableError) throw error;
        return undefined;
      }), options.signal).catch(async (error: unknown) => {
      if (error instanceof GithubAccountUnavailableError) {
        const id = `github-account-${hash([preparedNoticeId, error.message])}`;
        const director = conversationId({ kind: 'daemon' });
        await this.conversations.notification(director, { id, conversationId: director, message: error.message }, signal);
      }
      throw error;
    });
    signal.throwIfAborted();
    if (!matchesLivePr(observation, prepared)) {
      await writePrivateFile(obsolete, JSON.stringify('obsolete'));
      return true;
    }
    const current = await this.readEvidence(candidate);
    if (current === undefined || current.prepared.pr.url !== prepared.pr.url
      || current.prepared.branch !== prepared.branch || current.prepared.baseBranch !== prepared.baseBranch) return true;
    const message = preparedPrMessage(candidate, current.goal, prepared, observation, global.language ?? 'en');
    if (saved === undefined) {
      const director = conversationId({ kind: 'daemon' });
      await this.conversations.notification(director, { id: preparedNoticeId, conversationId: director, message }, signal);
    }
    if (channelId === undefined) return true;
    if (!canPost) return false;
    const configured = (await globalDaemonConfiguration(configDirectory)).director?.slack?.channel_id;
    if (configured !== sender.channelId) return configured === undefined;
    signal.throwIfAborted();
    const result = await sender.deliver(message);
    if (result.kind === 'delivered') {
      // Slack already accepted the post. Finish recording success even during an orderly shutdown.
      await writePrivateFile(receipt, JSON.stringify('delivered'));
      return true;
    }
    return false;
  }
}

function preparedPrMessage(candidate: Candidate, goal: Goal, prepared: PreparedPr,
  observation: PreparedPrObservation | undefined, language: 'en' | 'ja'): string {
  const label = (key: string, vars?: Record<string, string>) => getLabel('director.preparedPr.' + key, language, vars);
  const lines = [
    label('heading', { project: basename(candidate.repositoryDirectory), number: String(prepared.pr.number) }),
    '',
    sanitizeSensitiveText(goal.objective.split(/\r?\n/u)[0]!.slice(0, 200)),
    label('preparedHead', { head: prepared.head, goalId: candidate.goalId.slice(0, 8) }),
  ];
  const status = observation?.kind === 'observed' ? observation.status : undefined;
  if (status === undefined) lines.push(label('statusUnavailable'));
  else {
    const count = status.ci.checks?.length ?? 0;
    const ci = status.ci.none === true ? 'none' : status.ci.skipped === true ? 'skipped'
      : count === 0 ? 'unconfirmed' : !status.ci.finished ? 'pending' : status.ci.passed ? 'passed' : 'failed';
    const review = status.reviewDecision === 'APPROVED' ? 'approved'
      : status.reviewDecision === 'CHANGES_REQUESTED' ? 'changes' : status.reviewDecision === 'REVIEW_REQUIRED' ? 'required' : 'unconfirmed';
    lines.push(label('ci.' + ci, { count: String(count) }), label('review.' + review));
  }
  lines.push('', label('next', { branch: prepared.baseBranch }), prepared.pr.url);
  return lines.join('\n');
}
