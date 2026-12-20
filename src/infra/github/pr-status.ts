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
  mergeCommit: z.object({ oid: z.string().regex(/^[0-9a-f]{40}$/i) }).nullable(),
});

export type PrMergeStatus = z.infer<typeof PrMergeStatusSchema>;

export async function fetchPrMergeStatus(
  target: GitHubPullRequestTarget, cwd: string, options?: PrStatusFetchOptions,
): Promise<PrMergeStatus> {
  const output = await runPrCommand([
    'pr', 'view', target.url, '--json', 'number,url,headRefName,baseRefName,state,baseRefOid,mergeCommit',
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

async function currentCheckRuns(
  checks: RawCheck[], headSha: string, cwd: string, options?: PrStatusFetchOptions,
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
  if (candidateIds.size === 0) return { checks, currentRuns: [], supersededRuns: new Map() };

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
  const runs = await Promise.all([...candidateIds].map(async (id) => {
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
  const byWorkflow = new Map<string, typeof runs>();
  for (const run of runs) {
    const key = `${actionsReference(run.url).repository}/${run.workflowDatabaseId}`;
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
    }
  }
  return { checks: checks.filter((check) => {
    if (check.__typename !== 'CheckRun' || !check.detailsUrl) return true;
    try { return !supersededRuns.has(actionsReference(check.detailsUrl).id); }
    catch { return true; }
  }), currentRuns, supersededRuns };
}

export async function fetchPrStatus(prNumber: number, cwd: string, options?: PrStatusFetchOptions, target?: GitHubPullRequestTarget): Promise<PrStatus> {
  const output = await runPrCommand([
    'pr', 'view', target?.url ?? String(prNumber), '--json',
    'number,headRefOid,state,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,url',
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
  const current = await currentCheckRuns(raw.statusCheckRollup, raw.headRefOid, cwd, options, target);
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
  const finished = checks.length > 0 && checks.every((check) => check.finished)
    && current.currentRuns.every((run) => run.status === 'completed');
  const status: PrStatus = {
    number: raw.number,
    headSha: raw.headRefOid,
    ci: { finished, passed: finished && checks.every((check) => check.passed)
      && current.currentRuns.every((run) => ['success', 'neutral', 'skipped'].includes(run.conclusion ?? '')), checks },
    mergeable: raw.mergeable,
    mergeStateStatus: raw.mergeStateStatus,
    reviewDecision: raw.reviewDecision ?? '',
    merged: raw.state === 'MERGED',
  };
  const observedTarget = target ?? (raw.url === undefined ? undefined : parseGitHubPullRequestTarget(raw.url));
  if (observedTarget !== undefined && observedTarget.number !== raw.number) {
    throw new Error('PR status URL does not match the requested PR');
  }
  const elapsedMs = observedTarget === undefined ? undefined : await observePrCi(cwd,
    ['github', observedTarget.hostname, observedTarget.owner.toLowerCase(), observedTarget.repo.toLowerCase(), raw.number],
    raw.headRefOid, true);
  if ((options?.ci ?? 'auto') === 'auto' && checks.length === 0 && raw.mergeStateStatus === 'CLEAN'
    && elapsedMs !== undefined && elapsedMs >= PR_CI_OBSERVATION_WINDOW_MS
    && observedTarget !== undefined && options?.rerun === undefined) {
    try {
      const runs = z.array(RunIdentitySchema.pick({ databaseId: true, headSha: true })).parse(JSON.parse(await runPrCommand([
        'run', 'list', '--repo', `${observedTarget.hostname}/${observedTarget.owner}/${observedTarget.repo}`,
        '--commit', raw.headRefOid, '--limit', '1', '--json', 'databaseId,headSha',
      ], cwd, options)));
      if (runs.length === 0) status.ci.none = true;
    } catch {
      options?.signal?.throwIfAborted();
      // Missing Actions access is unconfirmed, not evidence of an empty run list.
    }
  }
  if (options?.rerun !== undefined) {
    status.ci = await readCiRerunStatus(status, options.rerun, cwd, options, current.supersededRuns, target);
    status.ci.finished = status.ci.finished && current.currentRuns.every((run) => run.status === 'completed');
    status.ci.passed = status.ci.passed && status.ci.finished
      && current.currentRuns.every((run) => ['success', 'neutral', 'skipped'].includes(run.conclusion ?? ''));
  }
  if (options?.ci === 'skip') status.ci.skipped = true;
  return status;
}
