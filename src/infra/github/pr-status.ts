import { z } from 'zod/v4';
import { type PrStatus, type PrStatusFetchOptions } from '../../core/workflow/system/pr-execution-context.js';
import { runPrCommand } from './pr-command.js';
import { actionsReference, readCiRerunStatus } from './pr-ci.js';
import { assertGitHubPullRequestTarget, parseGitHubPullRequestTarget, type GitHubPullRequestTarget } from './pull-request-target.js';
import { observePrCi } from '../git/pr-ci-observation.js';
import { PR_CI_OBSERVATION_WINDOW_MS } from '../../core/workflow/system/pr-ci-policy.js';

const PrMergeStatusSchema = z.object({
  number: z.number().int().safe().positive(),
  url: z.url(),
  headRefName: z.string().min(1),
  baseRefName: z.string().min(1),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  baseRefOid: z.string().regex(/^[0-9a-f]{40}$/i),
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
  mergeCommit: z.object({ oid: z.string().regex(/^[0-9a-f]{40}$/i) }).nullable(),
});

export type PrMergeStatus = z.infer<typeof PrMergeStatusSchema>;

export async function fetchPrMergeStatus(
  target: GitHubPullRequestTarget, cwd: string, options?: PrStatusFetchOptions & { readonly includeHead?: true },
): Promise<PrMergeStatus> {
  const output = await runPrCommand([
    'pr', 'view', target.url, '--json',
    `number,url,headRefName,baseRefName,state,baseRefOid,mergeCommit${options?.includeHead ? ',headRefOid' : ''}`,
  ], cwd, options);
  const status = PrMergeStatusSchema.parse(JSON.parse(output));
  assertGitHubPullRequestTarget(status.url, target);
  if (status.number !== target.number) throw new Error('PR status response does not match the requested PR');
  return status;
}

const CheckSchema = z.discriminatedUnion('__typename', [
  z.object({ __typename: z.literal('CheckRun'), name: z.string(), detailsUrl: z.string().nullish(),
    workflowName: z.string().nullish(), status: z.string(), conclusion: z.string().nullable() }),
  z.object({ __typename: z.literal('StatusContext'), context: z.string(), targetUrl: z.string().nullish(), state: z.string() }),
]);

const PrStatusSchema = z.object({
  url: z.url().optional(),
  number: z.number().int().positive(),
  headRefName: z.string().optional(),
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/i),
  state: z.string(),
  mergeable: z.string(),
  mergeStateStatus: z.string(),
  reviewDecision: z.string().nullable(),
  statusCheckRollup: z.array(CheckSchema),
});

type RawCheck = z.infer<typeof CheckSchema>;

const RunIdentitySchema = z.object({
  databaseId: z.number().int().positive(),
  url: z.string().url(),
  headSha: z.string().regex(/^[0-9a-f]{40}$/i),
  workflowDatabaseId: z.number().int().positive(),
  createdAt: z.string().datetime(),
  status: z.string(),
  conclusion: z.string().nullable(),
});

const ListedRunSchema = RunIdentitySchema.extend({ event: z.string(), headBranch: z.string().nullable() });
type ListedRun = z.infer<typeof ListedRunSchema>;
const RUN_LIST_LIMIT = 1000;

async function listHeadRuns(
  raw: z.infer<typeof PrStatusSchema>, target: GitHubPullRequestTarget, cwd: string, options?: PrStatusFetchOptions,
): Promise<ListedRun[] | 'denied' | undefined> {
  const repository = `${target.hostname}/${target.owner}/${target.repo}`;
  try {
    const runs = z.array(ListedRunSchema).parse(JSON.parse(await runPrCommand([
      'run', 'list', '--commit', raw.headRefOid, '--limit', String(RUN_LIST_LIMIT), '--json',
      'databaseId,url,headSha,workflowDatabaseId,createdAt,status,conclusion,event,headBranch', '--repo', repository,
    ], cwd, options)));
    // A truncated list cannot establish that all workflows have settled.
    if (runs.length >= RUN_LIST_LIMIT) return undefined;
    for (const run of runs) {
      const reference = actionsReference(run.url);
      if (run.headSha !== raw.headRefOid || reference.id !== run.databaseId
        || reference.repository.toLowerCase() !== repository.toLowerCase()) return undefined;
    }
    return runs;
  } catch (error) {
    options?.signal?.throwIfAborted();
    if (error instanceof Error && /HTTP 403\b/i.test(error.message)
      && !/rate limit|abuse detection/i.test(error.message)) return 'denied';
    return undefined;
  }
}

async function currentCheckRuns(
  checks: RawCheck[], headSha: string, listed: ListedRun[], cwd: string, options?: PrStatusFetchOptions,
  target?: GitHubPullRequestTarget,
): Promise<{ checks: RawCheck[]; currentRuns: Array<z.infer<typeof RunIdentitySchema>>;
  supersededRuns: ReadonlyMap<number, string> }> {
  const byWorkflowName = new Map<string, Set<number>>();
  for (const check of checks) {
    if (check.__typename !== 'CheckRun' || !check.workflowName || !check.detailsUrl) continue;
    try {
      const runId = actionsReference(check.detailsUrl).id;
      const ids = byWorkflowName.get(check.workflowName) ?? new Set<number>();
      ids.add(runId);
      byWorkflowName.set(check.workflowName, ids);
    } catch {
      // Unsupported checks remain in the rollup and cannot be superseded.
    }
  }
  const candidateIds = new Set([...byWorkflowName.values()]
    .filter((ids) => ids.size > 1).flatMap((ids) => [...ids]));
  if (candidateIds.size === 0 && listed.length === 0) return { checks, currentRuns: [], supersededRuns: new Map() };

  const repositories = new Map<number, string>();
  for (const check of checks) {
    if (check.__typename !== 'CheckRun' || !check.detailsUrl) continue;
    let reference: ReturnType<typeof actionsReference>;
    try { reference = actionsReference(check.detailsUrl); }
    catch { continue; }
    if (!candidateIds.has(reference.id)) continue;
    const repository = repositories.get(reference.id);
    if (repository !== undefined && repository !== reference.repository) {
      throw new Error('Actions run repository does not match the check');
    }
    repositories.set(reference.id, reference.repository);
  }
  const listedById = new Map(listed.map(run => [run.databaseId, run]));
  const runs = await Promise.all([...candidateIds].map(async (id) => {
    const known = listedById.get(id);
    if (known && actionsReference(known.url).repository === repositories.get(id)) return known;
    const run = RunIdentitySchema.parse(JSON.parse(await runPrCommand([
      'run', 'view', String(id), '--json',
      'databaseId,url,headSha,workflowDatabaseId,createdAt,status,conclusion',
      ...(target === undefined ? [] : ['--repo', `${target.hostname}/${target.owner}/${target.repo}`]),
    ], cwd, options)));
    const reference = actionsReference(run.url);
    if (run.databaseId !== id || reference.id !== id || reference.repository !== repositories.get(id)) {
      throw new Error('Actions run does not match the check reference');
    }
    return run;
  }));
  runs.push(...listed.filter(run => !candidateIds.has(run.databaseId)));
  const byWorkflow = new Map<string, typeof runs>();
  for (const run of runs) {
    const event = listedById.get(run.databaseId)?.event;
    const key = `${actionsReference(run.url).repository}/${run.workflowDatabaseId}/${event ?? ''}`;
    byWorkflow.set(key, [...(byWorkflow.get(key) ?? []), run]);
  }
  const supersededRuns = new Map<number, string>();
  const currentRuns: typeof runs = [];
  for (const group of byWorkflow.values()) {
    const sameHead = group.every((run) => run.headSha === headSha);
    const latest = group.reduce((candidate, run) => run.createdAt > candidate.createdAt ? run : candidate);
    const uniqueLatest = group.filter((run) => run.createdAt === latest.createdAt).length === 1;
    if (sameHead && uniqueLatest) {
      for (const run of group) {
        if (run.databaseId !== latest.databaseId) {
          supersededRuns.set(run.databaseId, actionsReference(run.url).repository);
        }
      }
      currentRuns.push(latest);
    } else {
      currentRuns.push(...group.filter(run => run.headSha === headSha));
    }
  }
  return { checks: checks.filter((check) => {
    if (check.__typename !== 'CheckRun' || !check.detailsUrl) return true;
    try {
      const reference = actionsReference(check.detailsUrl);
      return supersededRuns.get(reference.id) !== reference.repository;
    }
    catch { return true; }
  }), currentRuns, supersededRuns };
}

export async function fetchPrStatus(prNumber: number, cwd: string, options?: PrStatusFetchOptions, target?: GitHubPullRequestTarget): Promise<PrStatus> {
  const output = await runPrCommand([
    'pr', 'view', target?.url ?? String(prNumber), '--json',
    'number,headRefName,headRefOid,state,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,url',
  ], cwd, options);
  if (target !== undefined) assertGitHubPullRequestTarget(JSON.parse(output).url, target);
  const raw = PrStatusSchema.parse(JSON.parse(output));
  if (raw.number !== prNumber) throw new Error('PR status response does not match the requested PR');
  return summarizePrStatus(raw, cwd, options, target);
}

const PreparedPrIdentitySchema = PrMergeStatusSchema.pick({ number: true, url: true, state: true });
const PreparedPrBranchesSchema = PrMergeStatusSchema.pick({ headRefName: true, baseRefName: true })
  .extend({ headRefOid: PrStatusSchema.shape.headRefOid });

export type PreparedPrObservation = { kind: 'different' } | {
  kind: 'observed';
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  head: string;
  branch: string;
  baseBranch: string;
  status?: PrStatus;
};

export async function fetchPreparedPrObservation(target: GitHubPullRequestTarget, cwd: string,
  options: PrStatusFetchOptions, expected: { head: string; branch: string; baseBranch: string }): Promise<PreparedPrObservation> {
  const raw: unknown = JSON.parse(await runPrCommand([
    'pr', 'view', target.url, '--json', 'number,url,headRefName,baseRefName,headRefOid,state,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup',
  ], cwd, options));
  const identity = PreparedPrIdentitySchema.parse(raw);
  try { assertGitHubPullRequestTarget(identity.url, target); }
  catch { return { kind: 'different' }; }
  if (identity.number !== target.number) return { kind: 'different' };
  const refs = PreparedPrBranchesSchema.safeParse(raw);
  if (!refs.success) {
    if (identity.state !== 'OPEN') return { kind: 'different' };
    throw refs.error;
  }
  const observation: PreparedPrObservation = { kind: 'observed', state: identity.state,
    head: refs.data.headRefOid, branch: refs.data.headRefName, baseBranch: refs.data.baseRefName };
  if (observation.state === 'OPEN' && observation.head === expected.head
    && observation.branch === expected.branch && observation.baseBranch === expected.baseBranch) {
    // A CI read failure must not erase the PR identity or state from the original response.
    try { observation.status = await summarizePrStatus(PrStatusSchema.parse(raw), cwd, options, target); }
    catch { /* The caller can still report the verified preparation. */ }
  }
  return observation;
}

async function summarizePrStatus(raw: z.infer<typeof PrStatusSchema>, cwd: string, options?: PrStatusFetchOptions,
  target?: GitHubPullRequestTarget): Promise<PrStatus> {
  const observedTarget = target ?? (raw.url === undefined ? undefined : parseGitHubPullRequestTarget(raw.url));
  if (observedTarget !== undefined && observedTarget.number !== raw.number) {
    throw new Error('PR status URL does not match the requested PR');
  }
  const elapsedMs = observedTarget === undefined ? undefined : await observePrCi(cwd,
    ['github', observedTarget.hostname, observedTarget.owner.toLowerCase(), observedTarget.repo.toLowerCase(), raw.number],
    raw.headRefOid, true);
  const observed = elapsedMs !== undefined && elapsedMs >= PR_CI_OBSERVATION_WINDOW_MS;
  const inferAbsence = (options?.ci ?? 'auto') === 'auto' && raw.statusCheckRollup.length === 0
    && raw.mergeStateStatus === 'CLEAN' && observed && options?.rerun === undefined;
  const inspectRuns = observedTarget !== undefined && raw.state === 'OPEN' && options?.ci !== 'skip'
    && raw.statusCheckRollup.every(check => check.__typename === 'CheckRun'
      ? check.status === 'COMPLETED' : check.state !== 'PENDING');
  const result = inspectRuns ? await listHeadRuns(raw, observedTarget, cwd, options) : undefined;
  const listed = Array.isArray(result) ? result : undefined;
  // Only an empty unfiltered list proves absence. Other events are not PR verdicts.
  const relevant = listed?.filter(run => ['pull_request', 'push', 'workflow_dispatch'].includes(run.event)
    && (raw.headRefName === undefined || run.headBranch === raw.headRefName));
  const externalOnly = result === 'denied' && raw.statusCheckRollup.length > 0
    && raw.statusCheckRollup.every(check => check.__typename === 'StatusContext'
      || (!check.workflowName && check.detailsUrl && !check.detailsUrl.includes('/actions/runs/')));
  const current = await currentCheckRuns(raw.statusCheckRollup, raw.headRefOid, relevant ?? [], cwd, options, target);
  const checks = current.checks.map((check) => {
    if (check.__typename === 'StatusContext') {
      return {
        kind: check.__typename,
        name: check.context,
        url: check.targetUrl ?? null,
        finished: ['SUCCESS', 'FAILURE', 'ERROR'].includes(check.state),
        passed: check.state === 'SUCCESS',
      };
    }
    return {
      kind: check.__typename,
      name: check.name,
      url: check.detailsUrl ?? null,
      finished: check.status === 'COMPLETED',
      passed: check.status === 'COMPLETED' && ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion ?? ''),
    };
  });
  for (const run of current.currentRuns) {
    if (run.status !== 'completed' || ['success', 'neutral', 'skipped'].includes(run.conclusion ?? '')) continue;
    if (!checks.some(check => !check.passed && (check.url === run.url || check.url?.startsWith(run.url + '/')))) {
      checks.push({ kind: 'CheckRun', name: `Actions run ${run.databaseId}`, url: run.url, finished: true, passed: false });
    }
  }
  const finished = checks.length > 0 && checks.every((check) => check.finished);
  const status: PrStatus = {
    number: raw.number,
    headSha: raw.headRefOid,
    ci: { finished, passed: finished && checks.every((check) => check.passed), checks },
    mergeable: raw.mergeable,
    mergeStateStatus: raw.mergeStateStatus,
    reviewDecision: raw.reviewDecision ?? '',
    merged: raw.state === 'MERGED',
  };
  if (inferAbsence && listed?.length === 0) status.ci.none = true;
  if (options?.rerun !== undefined) {
    status.ci = await readCiRerunStatus(status, options.rerun, cwd, options, current.supersededRuns, target);
  }
  const skippedOnly = current.checks.length > 0 && current.checks.every(check =>
    check.__typename === 'CheckRun' && check.conclusion === 'SKIPPED');
  if (current.currentRuns.some(run => run.status !== 'completed')
    || (inspectRuns && listed === undefined && !externalOnly)
    || (inspectRuns && skippedOnly && !observed && status.ci.passed)) {
    status.ci.finished = false;
    status.ci.passed = false;
  }
  if (options?.ci === 'skip') status.ci.skipped = true;
  return status;
}
