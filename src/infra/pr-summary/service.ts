import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { PrHeadObservationMismatchError } from '../../core/workflow/system/pr-execution-context.js';
import type { RunReportForSummary } from '../../core/workflow/run/run-report-summary.js';
import { createLogger } from '../../shared/utils/index.js';
import { resolveConfigValue } from '../config/resolveConfigValue.js';
import { resolveGoalBranchSha } from '../goals/git-command.js';
import { GoalStore } from '../goals/store.js';
import type { Goal } from '../goals/schema.js';
import { collectSummaryContent, readGoalWorktreeSummaryReports, readSummaryReports, restoreRunSummarySource, type RunSummarySource } from './evidence.js';
import { buildSummaryGitEnvironment, ensureSummaryBase, hasSummaryCommit, readIntegratedGoalSummaryBase,
  readRunSummaryBase, readRunSummaryHead, readSummaryDiff, readSummaryHead, type RunSummaryBase, type SummaryDiff } from './git.js';
import { readArtifactSummaryDiff, type SummaryArtifactFile } from './artifact-diff.js';
import { renderPublicSummary, renderSummaryHtml } from './content.js';
import { inspectSummaryPr, SummaryDiffPending, summaryPrTarget, updatePublicSummary, verifySummaryPrTarget,
  type SummaryPrSelection } from './target.js';
import { readPublishedSummaryMetadata, removePendingGoalSummary, summaryKey, withSummaryPublication, writeSummaryReportSnapshot } from './store.js';

const log = createLogger('pr-summary');

function summarySignal(signal: AbortSignal | undefined): AbortSignal {
  const deadline = AbortSignal.timeout(90_000);
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
}

async function bestEffort<T>(operation: string, action: () => Promise<T>): Promise<T | undefined> {
  try {
    return await action();
  } catch (error) {
    // Errors from VCS tools and inference can embed the original input.
    log.warn('Result summary operation failed', { operation, kind: error instanceof Error ? error.name : 'UnknownError' });
    return undefined;
  }
}

export async function beginRunSummary(cwd: string, executionDirectory: string, signal?: AbortSignal): Promise<RunSummaryBase | undefined> {
  return bestEffort('resolve-run-base', async () => {
    if (resolveConfigValue(cwd, 'prSummary')?.enabled === false) return undefined;
    return readRunSummaryBase(executionDirectory, summarySignal(signal));
  });
}

interface PreparedRunSummary {
  readonly cwd: string;
  readonly runId: string;
  readonly title: string;
  readonly head: string | undefined;
  readonly html: string;
  readonly signal: AbortSignal;
}

async function prepareRunSummary(
  cwd: string, runId: string, head: string | undefined, diff: SummaryDiff, run: RunSummarySource, signal: AbortSignal,
): Promise<PreparedRunSummary> {
  const content = await collectSummaryContent(cwd, head, diff, undefined, run, signal);
  return { cwd, runId, title: run.task.slice(0, 180), head, html: renderSummaryHtml(content), signal };
}

async function writeRunSummary({ cwd, runId, head, title, html, signal }: PreparedRunSummary): Promise<void> {
  await withSummaryPublication(cwd, summaryKey('run', runId), signal, (write) => write(html, { title, head }));
}

export async function savePreparedRunSummary(summary: PreparedRunSummary): Promise<void> {
  await bestEffort('save-run', () => writeRunSummary(summary));
}

type CompletedRunSummaryInput = RunSummarySource & {
  readonly cwd: string;
  readonly executionDirectory: string;
  readonly base: RunSummaryBase;
  readonly runId: string;
  readonly signal?: AbortSignal;
};

export async function prepareCompletedRunSummary(input: CompletedRunSummaryInput): Promise<PreparedRunSummary | undefined> {
  return bestEffort('prepare-run', async () => {
    const { cwd, executionDirectory, base } = input;
    if (resolveConfigValue(cwd, 'prSummary')?.enabled === false) return;
    const signal = summarySignal(input.signal);
    const head = await readRunSummaryHead(executionDirectory, signal);
    const diff = await readSummaryDiff(executionDirectory, base.kind === 'commit' ? base.sha : base.tree, undefined, signal);
    return prepareRunSummary(cwd, input.runId, head, diff, input, signal);
  });
}

export async function saveCompletedRunSummary(input: CompletedRunSummaryInput): Promise<void> {
  const summary = await prepareCompletedRunSummary(input);
  if (summary !== undefined) await savePreparedRunSummary(summary);
}

export async function saveCompletedArtifactRunSummary(input: RunSummarySource & {
  readonly cwd: string;
  readonly artifactRoot: string;
  readonly baseline: readonly SummaryArtifactFile[];
  readonly runDirectory: string;
}): Promise<void> {
  await bestEffort('save-artifact-run', async () => {
    const { cwd, artifactRoot, runDirectory, reportDirectory } = input;
    if (resolveConfigValue(cwd, 'prSummary')?.enabled === false) return;
    const artifactPath = relative(cwd, artifactRoot);
    if (artifactPath === '' || artifactPath === '..' || artifactPath.startsWith(`..${sep}`) || isAbsolute(artifactPath)
      || dirname(runDirectory) !== join(artifactRoot, '.takt', 'runs')
      || (reportDirectory !== undefined && reportDirectory !== join(runDirectory, 'reports'))) {
      throw new Error('Summary run is outside its artifact');
    }
    const root = join(await realpath(cwd), artifactPath);
    const runRoot = join(root, '.takt', 'runs', basename(runDirectory));
    if (await realpath(artifactRoot) !== root || await realpath(runDirectory) !== runRoot
      || (reportDirectory !== undefined && await realpath(reportDirectory) !== join(runRoot, 'reports'))) {
      throw new Error('Unsafe summary artifact directory');
    }
    const head = await bestEffort('resolve-artifact-head', () => readSummaryHead(cwd, summarySignal(undefined)));
    const signal = summarySignal(undefined);
    const diff = await readArtifactSummaryDiff(root, input.baseline, signal);
    const summary = await prepareRunSummary(cwd, relative(cwd, runDirectory).split(sep).join('/'), head, diff,
      { ...input, workflowMaker: true }, signal);
    await writeRunSummary(summary);
  });
}

interface PrBranches {
  readonly headBranch: string;
  readonly baseBranch: string;
}

interface PullRequestIdentity {
  readonly number: number;
  readonly url: string;
}

export type PrSummaryObservation = PullRequestIdentity & ObservedPrHead;

async function observePublishedPr(
  cwd: string, url: string, selection: SummaryPrSelection, signal: AbortSignal,
): Promise<ObservedPrHead> {
  const target = verifySummaryPrTarget(cwd, url, selection);
  try {
    return await inspectSummaryPr(cwd, target, signal);
  } catch (error) {
    if (error instanceof SummaryDiffPending) return error;
    throw error;
  }
}

export async function readPublishedPrSummaryHead(
  cwd: string, url: string, selection: SummaryPrSelection, branches?: PrBranches,
): Promise<string | undefined> {
  return bestEffort('observe-pr-head', async () => {
    if (resolveConfigValue(cwd, 'prSummary')?.enabled === false) return undefined;
    const observed = await observePublishedPr(cwd, url, selection, summarySignal(undefined));
    if (branches !== undefined && (observed.headBranch !== branches.headBranch || observed.baseBranch !== branches.baseBranch)) {
      return undefined;
    }
    return observed.head;
  });
}

export async function observeExistingPrSummary(
  cwd: string, findExisting: () => PullRequestIdentity | undefined,
  options: { headBranch: string; baseBranch?: string; repo?: string; signal?: AbortSignal; enabled?: boolean },
): Promise<PrSummaryObservation | undefined> {
  return bestEffort('observe-pr-head', async () => {
    const enabled = options.enabled ?? (resolveConfigValue(cwd, 'prSummary')?.enabled !== false);
    if (!enabled || options.signal?.aborted === true) return;
    const candidate = findExisting();
    if (candidate === undefined) return;
    const observed = await observePublishedPr(cwd, candidate.url, { number: candidate.number, repo: options.repo },
      summarySignal(options.signal));
    if (observed.headBranch !== options.headBranch || observed.baseBranch.length === 0
      || (options.baseBranch !== undefined && observed.baseBranch !== options.baseBranch)) return;
    return { ...candidate, head: observed.head, headBranch: observed.headBranch, baseBranch: observed.baseBranch };
  });
}

export function prSummaryUpdateOptions(
  observed: PrSummaryObservation | undefined, published: PullRequestIdentity, head: string,
): Pick<PublishedSummaryInput, 'previousHead' | 'waitForPreviousHead' | 'headBranch' | 'baseBranch'> {
  if (observed === undefined || observed.url !== published.url || observed.number !== published.number || observed.head === head) return {};
  return { previousHead: observed.head, waitForPreviousHead: true,
    headBranch: observed.headBranch, baseBranch: observed.baseBranch };
}

interface PublishedSummaryInput {
  readonly cwd: string;
  readonly executionDirectory: string;
  readonly url: string;
  readonly selection?: SummaryPrSelection;
  readonly head?: string;
  readonly previousHead?: string;
  readonly waitForPreviousHead?: true;
  readonly headBranch?: string;
  readonly baseBranch?: string;
  readonly goal?: Goal;
  readonly run?: RunSummarySource;
  readonly preferredRun?: RunSummarySource;
  readonly signal?: AbortSignal;
}

interface ExpectedPrHead extends Partial<PrBranches> {
  readonly head: string;
  readonly previousHead?: string;
  readonly detailUrl?: string;
}

interface ObservedPrHead extends PrBranches {
  readonly head: string;
}

function isPreviousPublishedHead(expected: ExpectedPrHead, remote: ObservedPrHead): boolean {
  return expected.head !== expected.previousHead && remote.head === expected.previousHead
    && remote.headBranch === expected.headBranch && remote.baseBranch === expected.baseBranch;
}

function isPendingHeadTransition(error: unknown, expected: ExpectedPrHead): boolean {
  if (error instanceof SummaryDiffPending) {
    return isPreviousPublishedHead(expected, error) || (error.head === expected.head
      && (expected.headBranch === undefined || expected.headBranch === error.headBranch)
      && (expected.baseBranch === undefined || expected.baseBranch === error.baseBranch));
  }
  return error instanceof PrHeadObservationMismatchError
    && expected.detailUrl !== undefined && error.details?.url === expected.detailUrl
    && error.details.headBranch === expected.headBranch && error.details.baseBranch === expected.baseBranch
    && expected.previousHead !== undefined && expected.previousHead !== expected.head
    && ((error.firstHeadSha === expected.previousHead && error.lastHeadSha === expected.head)
      || (error.firstHeadSha === expected.head && error.lastHeadSha === expected.previousHead));
}

/** Retry the verified previous head. The caller validates the returned observation before publication. */
export async function readPrHeadWithRetry<T extends ObservedPrHead>(
  read: (signal: AbortSignal) => Promise<T>,
  expected: ExpectedPrHead,
  signal = summarySignal(undefined),
): Promise<T> {
  while (true) {
    signal.throwIfAborted();
    try {
      const remote = await read(signal);
      signal.throwIfAborted();
      if (!isPreviousPublishedHead(expected, remote)) return remote;
    } catch (error) {
      if (!isPendingHeadTransition(error, expected)) throw error;
    }
    await sleep(250, undefined, { signal });
  }
}

export async function savePublishedPrSummary(input: PublishedSummaryInput): Promise<void> {
  await publishPrSummary(input);
}

type WorkflowSummarySource = RunSummarySource & { readonly runDirectory: string; readonly reportDirectory: string };
type WorkflowSummaryInput = Omit<PublishedSummaryInput, 'goal' | 'run' | 'preferredRun'> & {
  readonly retainedExecutionDirectory?: string;
  readonly captureDiff?: true;
};

interface PublishedDiff {
  readonly head: string;
  readonly base: string;
  readonly diff: SummaryDiff;
}

interface WorkflowPublication {
  readonly input: PublishedSummaryInput;
  readonly reports: ReadonlyMap<string, string>;
  readonly diff?: PublishedDiff;
}

interface WorkflowSummaryPublicationOptions {
  readonly run: WorkflowSummarySource;
  readonly trackFinalReports?: boolean;
  readonly captureDiff?: true;
  readonly finalReports?: RunReportForSummary[];
  readonly retainedDiff?: PublishedDiff;
}

export interface WorkflowPrSummary {
  publish(input: WorkflowSummaryInput): Promise<void>;
  finish(signal?: AbortSignal): Promise<void>;
}

function reportHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export function createWorkflowPrSummary(run: WorkflowSummarySource, trackFinalReports: boolean): WorkflowPrSummary {
  const publications = new Map<string, WorkflowPublication>();
  return {
    async publish({ retainedExecutionDirectory, captureDiff, ...input }) {
      const published = await publishPrSummary(input, { run, trackFinalReports, captureDiff });
      if (published === undefined) return;
      const { key, reports, head, headBranch, baseBranch, retainedDiff } = published;
      publications.set(key, {
        input: { cwd: input.cwd, url: input.url, selection: input.selection, head, headBranch, baseBranch,
          executionDirectory: retainedExecutionDirectory ?? input.executionDirectory },
        reports, diff: retainedDiff,
      });
    },
    async finish(signal) {
      if (publications.size === 0 || signal?.aborted === true) return;
      await bestEffort('refresh-workflow-pr-summaries', async () => {
        const finalReports = await readSummaryReports(run.reportDirectory);
        if (finalReports.length === 0) return;
        const finalHashes = finalReports.map(({ filename, content }) => [filename, reportHash(content)] as const);
        for (const { input, reports, diff } of publications.values()) {
          if (finalHashes.some(([filename, hash]) => reports.get(filename) !== hash)) {
            await publishPrSummary({ ...input, signal }, { run, finalReports, retainedDiff: diff });
          }
        }
      });
    },
  };
}

async function publishPrSummary(
  input: PublishedSummaryInput,
  workflow?: WorkflowSummaryPublicationOptions,
) {
  const finalReports = workflow?.finalReports;
  return bestEffort(finalReports === undefined ? 'save-pr' : 'refresh-pr', async () => {
    const { cwd, executionDirectory } = input;
    const config = resolveConfigValue(cwd, 'prSummary');
    if (config?.enabled === false || input.signal?.aborted === true) return;
    if (input.previousHead !== undefined && input.previousHead === input.head) return;
    const signal = summarySignal(input.signal);
    const target = verifySummaryPrTarget(cwd, input.url, input.selection ?? {});
    const head = input.head ?? await readSummaryHead(executionDirectory, signal);
    if (head === undefined || head === input.previousHead) return;
    const remote = await readPrHeadWithRetry((active) => inspectSummaryPr(cwd, target, active), {
      head, previousHead: input.waitForPreviousHead === true ? input.previousHead : undefined,
      headBranch: input.headBranch, baseBranch: input.baseBranch,
    }, signal);
    if (input.previousHead === remote.head) return;
    if ((input.head !== undefined && input.head !== remote.head)
      || (input.headBranch !== undefined && input.headBranch !== remote.headBranch)
      || (input.baseBranch !== undefined && input.baseBranch !== remote.baseBranch)) {
      throw new Error('Observed pull request does not match the published result');
    }
    const key = summaryKey('pr', target.key);
    if (head !== remote.head) throw new Error('Pull request head does not match the worktree');
    const shouldWrite = (stored: Awaited<ReturnType<typeof readPublishedSummaryMetadata>>) => {
      if (finalReports !== undefined) {
        return stored?.head === head && stored.runDirectory === workflow?.run.runDirectory
          && stored.reportDirectory === workflow?.run.reportDirectory;
      }
      return input.previousHead === undefined || stored?.head !== head;
    };
    const previous = await readPublishedSummaryMetadata(cwd, key, signal);
    if (!shouldWrite(previous)) return;
    const goal = input.goal ?? (await new GoalStore(cwd).list()).goals.find((candidate) =>
      candidate.pullRequest !== undefined && summaryPrTarget(candidate.pullRequest.url).key === target.key);
    if (finalReports !== undefined && goal !== undefined) return;
    const workflowRun = goal === undefined ? workflow?.run : undefined;
    const run = goal === undefined ? input.run ?? workflowRun ?? input.preferredRun ?? await restoreRunSummarySource(cwd, executionDirectory, target.key, {
      task: previous?.task ?? previous?.title ?? `Pull request #${target.number}`,
      runDirectory: previous?.runDirectory,
      reportDirectory: previous?.reportDirectory,
    }) : undefined;
    const snapshot = workflow?.retainedDiff;
    let diff = snapshot?.head === remote.head && snapshot.base === remote.base ? snapshot.diff : undefined;
    if (diff === undefined) {
      if (snapshot !== undefined && !await hasSummaryCommit(executionDirectory, remote.head, signal)) return;
      await ensureSummaryBase(cwd, executionDirectory, target.repositoryUrl, remote.baseBranch, remote.base, signal);
      diff = await readSummaryDiff(executionDirectory, remote.base, remote.head, signal);
    }
    const capturedReports = workflowRun !== undefined && workflow?.trackFinalReports === true
      ? await readSummaryReports(workflowRun.reportDirectory)
      : finalReports;
    const goalSource = goal === undefined ? undefined : { goal, executionDirectory };
    const content = await collectSummaryContent(cwd, remote.head, diff, goalSource, run, signal, capturedReports);
    const html = renderSummaryHtml(content);
    const text = renderPublicSummary(content, config?.publish ?? 'text');
    let published = false;
    await withSummaryPublication(cwd, key, signal, async (write) => {
      const current = await inspectSummaryPr(cwd, target, signal);
      if (current.head !== remote.head || current.base !== remote.base || current.headBranch !== remote.headBranch
        || current.baseBranch !== remote.baseBranch) throw new Error('Pull request changed during summary preparation');
      const stored = await readPublishedSummaryMetadata(cwd, key, signal);
      if (!shouldWrite(stored)) return;
      if (goal !== undefined) {
        const saved = await new GoalStore(cwd).get(goal.id);
        if (saved.acceptanceCriteriaVersion !== goal.acceptanceCriteriaVersion
          || saved.pullRequest === undefined || summaryPrTarget(saved.pullRequest.url).key !== target.key) {
          throw new Error('Goal changed during summary preparation');
        }
      }
      await write(html, { title: (goal?.objective ?? run?.task ?? basename(target.url)).slice(0, 180),
        head: remote.head, published: true, task: run?.task.slice(0, 8000), runDirectory: run?.runDirectory, reportDirectory: run?.reportDirectory });
      await updatePublicSummary(cwd, target, current, text, signal);
      if (goal !== undefined) {
        await bestEffort('remove-pending-goal-summary', () => removePendingGoalSummary(cwd, goal.id, executionDirectory, remote.head, signal));
      }
      published = true;
    });
    if (published && capturedReports !== undefined && finalReports === undefined) {
      const reports = new Map(capturedReports.map(({ filename, content }) => [filename, reportHash(content)]));
      const retainedDiff = workflow?.captureDiff === true ? { head, base: remote.base, diff } : undefined;
      return { key, head, headBranch: remote.headBranch, baseBranch: remote.baseBranch, reports, retainedDiff };
    }
    return undefined;
  });
}

export async function preserveGoalRunReports(
  cwd: string, goalId: string, worktree: string, runSlug: string, signal?: AbortSignal,
): Promise<void> {
  await bestEffort('preserve-goal-reports', async () => {
    if (resolveConfigValue(cwd, 'prSummary')?.enabled === false) return;
    const active = summarySignal(signal);
    const reports = await readGoalWorktreeSummaryReports(cwd, worktree, runSlug);
    if (reports.length > 0) await writeSummaryReportSnapshot(cwd, goalId, runSlug, reports, active);
  });
}

export async function saveIntegratedGoalSummary(
  cwd: string, goal: Goal, previousHead: string, head: string, signal?: AbortSignal,
): Promise<void> {
  if (previousHead === head) return;
  await bestEffort('save-goal', async () => {
    const settings = resolveConfigValue(cwd, 'prSummary');
    if (settings?.enabled === false) return;
    const active = summarySignal(signal);
    const env = await buildSummaryGitEnvironment(cwd, active);
    const base = await readIntegratedGoalSummaryBase(cwd, goal.integrationBranch, active, env);
    const diff = await readSummaryDiff(cwd, base, head, active);
    const content = await collectSummaryContent(cwd, head, diff, { goal, executionDirectory: cwd }, undefined, active);
    const html = renderSummaryHtml(content);
    const key = summaryKey('goal', goal.id);
    await withSummaryPublication(cwd, key, active, async (write) => {
      const current = await new GoalStore(cwd).get(goal.id);
      if (current.acceptanceCriteriaVersion !== goal.acceptanceCriteriaVersion
        || current.pullRequest?.url !== goal.pullRequest?.url
        || await resolveGoalBranchSha(cwd, goal.branch, active, env) !== head) return;
      await write(html, { title: goal.objective.slice(0, 180), head });
    });
  });
}
