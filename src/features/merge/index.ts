import { DEFAULT_PR_MERGE_WORKFLOW, resolveMergeSettings } from './settings.js';
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { MergeSettings } from '../../core/models/config-types.js';
import type { WorkflowPrListWhere } from '../../core/models/workflow-system-input-types.js';
import type { PrCiRerun } from '../../core/workflow/system/pr-ci.js';
import { acceptsPrStatus, isMergeStatePending } from '../../core/workflow/system/pr-ci-policy.js';
import { matchesPrWhere } from '../../core/workflow/system/pr-matcher.js';
import { createPullRequestContext } from '../../core/workflow/pr-context.js';
import { getGitProvider } from '../../infra/git/index.js';
import { detectVcsProvider } from '../../infra/git/detect.js';
import { GitHubProvider } from '../../infra/github/GitHubProvider.js';
import { withPinnedGithubAccount } from '../../infra/github/account-context.js';
import { parseGitHubPullRequestTarget, type GitHubPullRequestTarget } from '../../infra/github/pull-request-target.js';
import type { PrListItem } from '../../infra/git/types.js';
import { isWorkflowPath, resolveConfigValue } from '../../infra/config/index.js';
import { loadProjectConfig } from '../../infra/config/project/projectConfig.js';
import { cloneAndIsolateAbortable, runGitCommandAbortable } from '../../infra/task/clone-exec.js';
import { buildSafeGitEnvironment } from '../../infra/task/git-environment.js';
import { createPrCloneGitOperations } from '../../infra/workflow/system/pr-clone-git.js';
import { assertPrMergeCloneIdentity, assertSavedPrMergeIdentity, resolvePrMergeBaseRepositoryUrl } from './pr-merge-identity.js';
import { checkForkThreats, toPublicThreatCheckComment } from './threat-check.js';
import { selectPullRequest, type PrSelectionResult } from './selection.js';
import { toLocalBranchRef, toPullRequestBaseRef } from '../../shared/utils/gitBranchValidation.js';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';
import { runWorkflowExecution } from '../tasks/execute/workflowExecutionApi.js';
import type { ResumeReportCleanup, WorkflowExecutionOptions } from '../tasks/execute/types.js';
import { TaskRunner, resolveCloneBaseDir } from '../../infra/task/index.js';
import { createTaskClonePath } from '../../infra/task/clone-path.js';
import type { TaskInfo } from '../../infra/task/index.js';
import { assertReusableWorktreePath } from '../tasks/execute/reusedWorktree.js';
import { generateExecutionReportDir } from '../../core/workflow/run/run-slug.js';
import { buildRunPaths } from '../../core/workflow/run/run-paths.js';
import { resolveTaskSpecForExecution } from '../tasks/execute/taskSpecContext.js';
import {
  GoalAbortMonitor, GoalAbortedError, GoalPausedError, GoalNotAwaitingMergeError,
} from '../tasks/execute/goalAbortMonitor.js';
import type { GoalBranchSync, GoalTaskResult } from '../../infra/goals/schema.js';
import { TaskStoppedError } from '../../infra/task/taskStop.js';
import { withGoalAgreementLock } from '../../infra/goals/agreement-lock.js';
import { withGoalExecutionLock } from '../../infra/goals/execution-lock.js';
import { isGoalCompletedWithoutPullRequest } from '../../infra/goals/state.js';
import { GoalBranchSyncError, synchronizeGoalBranch } from '../../infra/goals/branch-sync.js';
import { hasUnpublishedPrWork } from '../../infra/goals/git-command.js';
import type { GoalPrClonePushIdentity } from '../../infra/goals/repository-push.js';
import { resolveManagerConfig } from '../../infra/config/managerConfig.js';
import { createManagerFinalReview } from './managerFinalReview.js';
import { GoalStore } from '../../infra/goals/store.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { synchronizeRetryPrHead } from './retry-sync.js';

const log = createLogger('merge');

export { resolveMergeSettings } from './settings.js';

type MergeDisplayOptions = Pick<WorkflowExecutionOptions,
  'outputMode' | 'taskPrefix' | 'taskColorIndex' | 'taskDisplayLabel' | 'eventSink'>;

interface MergeOptions {
  readonly projectCwd: string;
  readonly settings: MergeSettings;
  readonly concurrency: number;
  readonly prNumber?: number;
  readonly pullRequest?: GitHubPullRequestTarget;
  readonly selectionText?: string;
  readonly onSelectionResult?: (results: readonly PrSelectionResult[]) => void;
  readonly workflow?: string;
  readonly where?: WorkflowPrListWhere;
  readonly includeDraft?: boolean;
  readonly includeForks?: boolean;
  readonly abortSignal?: AbortSignal;
  readonly display?: MergeDisplayOptions;
  readonly parentTaskName?: string;
}

interface PrWorkflowRequest {
  readonly ciSlot?: WorkflowExecutionOptions['ciSlot'];
  readonly until?: 'prepare' | 'merge';
  readonly projectCwd: string;
  readonly prNumber: number;
  readonly pullRequest?: GitHubPullRequestTarget;
  readonly workflow: string;
  readonly settings: MergeSettings;
  readonly abortSignal?: AbortSignal;
  readonly display?: MergeDisplayOptions;
  readonly parentTaskName?: string;
}

interface PrMergeResult {
  success: boolean;
  merged: boolean;
  outcome: 'prepared' | 'merged' | 'unresolved';
  completion?: GoalTaskResult;
  runSlug?: string;
}

interface MergeDependencies {
  readonly listOpenPrNumbers: (cwd: string) => number[];
  readonly fetchPrListItem: (prNumber: number, cwd: string) => PrListItem | undefined;
  readonly executePrWorkflow: (request: PrWorkflowRequest) => Promise<PrMergeResult>;
}

export async function executePrWorkflow(request: PrWorkflowRequest): Promise<PrMergeResult> {
  const runner = new TaskRunner(request.projectCwd);
  const task = await createPrMergeTask(request, runner);
  return executePersistedPrMergeTask(task, runner, request.projectCwd, request.abortSignal, request.display);
}

export async function enqueuePrMergeTask(request: PrWorkflowRequest, goal: {
  id: string; branch: string; integrationBranch: string;
}): Promise<TaskInfo> {
  return createPrMergeTask(request, new TaskRunner(request.projectCwd), goal);
}

async function createPrMergeTask(request: PrWorkflowRequest, runner: TaskRunner, goal?: {
  id: string; branch: string; integrationBranch: string;
}): Promise<TaskInfo> {
  const provider = request.pullRequest === undefined ? getGitProvider() : new GitHubProvider(request.pullRequest);
  const cli = provider.checkCliStatus(request.projectCwd);
  if (!cli.available) throw new Error(cli.error);
  if (!provider.fetchPrDetails || !provider.fetchPrStatus) {
    throw new Error('The VCS provider does not support PR merge workflow execution');
  }
  const details = await provider.fetchPrDetails(request.prNumber, request.projectCwd, request.abortSignal);
  if (details.number !== request.prNumber) throw new Error('PR metadata refers to a different PR');
  if (goal !== undefined && (!details.sameRepository || details.headBranch !== goal.branch
    || details.baseBranch !== goal.integrationBranch)) {
    throw new Error('PR does not match the goal head and integration branch');
  }
  const cloneBase = resolveCloneBaseDir(request.projectCwd);
  mkdirSync(cloneBase, { recursive: true });
  const worktreePath = createTaskClonePath(cloneBase, new Date().toISOString().replace(/[-:.]/gu, '').slice(0, 13),
    undefined, `merge-pr-${request.prNumber}`);
  const input = {
    ...(request.pullRequest === undefined ? {} : { prUrl: request.pullRequest.url }),
    prNumber: request.prNumber, headBranch: details.headBranch, baseBranch: details.baseBranch,
    headSha: details.headSha, headRepositoryUrl: details.headRepositoryUrl,
    headRepositoryPushUrls: details.headRepositoryPushUrls,
    until: request.until ?? 'merge',
    workflow: request.workflow, method: request.settings.method, worktreePath,
    threatCheckMaxDiffBytes: request.settings.threatCheckMaxDiffBytes,
    concurrency: request.settings.concurrency,
  };
  request.abortSignal?.throwIfAborted();
  return goal === undefined
    ? runner.startPrMergeTask({ ...input, parentTaskName: request.parentTaskName })
    : withGoalAgreementLock(request.projectCwd, goal.id, request.abortSignal, (measureWrite) =>
      runner.enqueuePrMergeTask({ ...input, goalId: goal.id }, request.abortSignal, measureWrite), true);
}

function readMergeGoal(projectCwd: string, goalId: string, task: TaskInfo) {
  const data = task.data!;
  const goal = withGoalExecutionLock(projectCwd, () => new GoalStore(projectCwd).getSync(goalId));
  if (goal.status !== 'awaiting_merge' || goal.executionStatus !== 'active'
    || goal.branch !== data.branch || goal.integrationBranch !== data.base_branch
    || goal.pullRequest === undefined || goal.pullRequest.number !== data.pr_number || task.prUrl === undefined
    || parseGitHubPullRequestTarget(goal.pullRequest.url).url !== parseGitHubPullRequestTarget(task.prUrl).url) {
    throw new Error('Goal is no longer available for this PR merge task');
  }
  return goal;
}

export async function executePersistedPrMergeTask(
  task: TaskInfo, runner: TaskRunner, projectCwd: string,
  abortSignal?: AbortSignal, display?: MergeDisplayOptions, ciSlot?: WorkflowExecutionOptions['ciSlot'],
): Promise<PrMergeResult> {
  const data = task.data;
  const worktreePath = task.worktreePath;
  if (data?.merge_task !== true || data.pr_number === undefined || data.workflow === undefined
    || data.merge_method === undefined || worktreePath === undefined) {
    throw new Error(`Task ${task.name} is not a saved PR merge task`);
  }
  const startedAt = new Date().toISOString();
  const runSlug = generateExecutionReportDir(projectCwd, task.name);
  const runningTask = runner.updateRunningTaskExecution(task.name, {
    runSlug, worktreePath, branch: data.branch, executionId: task.executionId,
  });
  const goalId = data.goal_id;
  const controller = new AbortController();
  const signal = runningTask.executionId === undefined ? abortSignal
    : abortSignal === undefined ? controller.signal : AbortSignal.any([abortSignal, controller.signal]);
  const monitor = runningTask.executionId === undefined ? undefined
    : new GoalAbortMonitor(projectCwd, data.goal_id, controller, {
      taskName: task.name, executionId: runningTask.executionId,
    }, { requireAwaitingMerge: true });
  let branchSynchronization: GoalBranchSync | undefined;
  let mergeOutcome: PrMergeResult['outcome'] = 'unresolved';
  let workflowFailure: string | undefined;
  try {
    signal?.throwIfAborted();
    if (goalId !== undefined) {
      // A retry can publish its running record without the goal lock. Read the goal only after
      // that record exists, under the same execution lock used to save a non-PR completion.
      readMergeGoal(projectCwd, goalId, task);
    }
    const settings = resolveMergeSettings(resolveConfigValue(projectCwd, 'merge'));
    const request: PrWorkflowRequest = {
      projectCwd, prNumber: data.pr_number, workflow: data.workflow,
      ...(task.prUrl === undefined ? {} : { pullRequest: parseGitHubPullRequestTarget(task.prUrl) }),
      settings: { ...settings, method: data.merge_method,
        concurrency: data.merge_concurrency ?? settings.concurrency,
        threatCheckMaxDiffBytes: data.merge_threat_check_max_diff_bytes ?? settings.threatCheckMaxDiffBytes },
      abortSignal: signal, display, ciSlot,
    };
    const run = (account: string | undefined) => runPrMergeWorkflow(request, runningTask, runner, runSlug, account);
    const useRepositoryPush = data.goal_id !== undefined && loadProjectConfig(projectCwd).manager?.goalPrPushAuth === 'repository';
    const execution = await (useRepositoryPush ? withPinnedGithubAccount(run) : run(undefined)).then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (execution.ok) mergeOutcome = execution.result.outcome;
    workflowFailure = !execution.ok ? getErrorMessage(execution.error)
      : execution.result.success ? undefined : execution.result.failureReason
        ?? `PR #${data.pr_number} has unresolved work; inspect ${task.name} with takt list`;
    if (goalId !== undefined) {
      branchSynchronization = await withGoalAgreementLock(projectCwd, goalId, undefined, async () => {
        const goal = await new GoalStore(projectCwd).get(goalId);
        if (goal.branch !== data.branch) throw new Error('Goal branch changed during PR merge execution');
        if (isGoalCompletedWithoutPullRequest(goal)) return undefined;
        return synchronizeGoalBranch(projectCwd, goal.branch, undefined,
          execution.ok && execution.result.merged && execution.result.headSha !== undefined
            ? { cwd: worktreePath, sha: execution.result.headSha } : undefined);
      });
    }
    if (!execution.ok) throw execution.error;
    const result = execution.result;
    monitor?.check();
    signal?.throwIfAborted();
    const completion: GoalTaskResult = {
      success: result.success, interrupted: false,
      workflowResult: result.success ? 'completed' : 'aborted', mergeOutcome: result.outcome,
      ...(result.preparedPrHeadSha === undefined ? {} : { preparedPrHeadSha: result.preparedPrHeadSha }),
      ...(branchSynchronization === undefined ? {} : { branchSynchronization }),
      ...(workflowFailure === undefined ? {} : { failureReason: sanitizeSensitiveText(workflowFailure) }),
    };
    const terminal = { task: runningTask, success: result.success,
      response: completion.failureReason ?? (result.merged ? 'PR merged' : 'PR prepared'), completion,
      executionLog: [], startedAt, completedAt: new Date().toISOString(),
      branch: data.branch, worktreePath };
    if (!result.success) {
      runner.failTask(terminal);
      return { ...result, completion, runSlug };
    }
    runner.completeTask(terminal);
    try {
      await runner.cleanupCompletedPrMergeWorktree(task.name, worktreePath, async () => {
        assertReusableWorktreePath(projectCwd, worktreePath);
        if (await hasUnpublishedPrWork(
          worktreePath, data.branch!, execution.result.headSha, undefined, execution.result.merged ? 'merged' : 'cleanup',
        )) return false;
        assertReusableWorktreePath(projectCwd, worktreePath);
        rmSync(worktreePath, { recursive: true, force: true });
        return true;
      });
    } catch (cleanupError) {
      log.error('PR workflow clone cleanup or task record update failed', {
        prNumber: data.pr_number, taskName: task.name, error: getErrorMessage(cleanupError),
      });
    }
    return { ...result, completion, runSlug };
  } catch (caught) {
    const error = caught instanceof TaskStoppedError ? caught
      : controller.signal.aborted ? controller.signal.reason : caught;
    const current = runner.listAllTaskItems().find((item) => item.name === task.name);
    if (current?.kind === 'running') {
      const saveFailure = (failure: unknown): GoalTaskResult => {
        const failureMessage = getErrorMessage(failure);
        const reason = sanitizeSensitiveText(workflowFailure !== undefined && workflowFailure !== failureMessage
          ? `${workflowFailure}; ${failureMessage}` : failureMessage);
        const completion: GoalTaskResult = {
          success: false,
          interrupted: failure instanceof TaskStoppedError || failure instanceof GoalPausedError,
          workflowResult: failure instanceof TaskStoppedError || failure instanceof GoalPausedError || failure instanceof GoalAbortedError
            || failure instanceof GoalNotAwaitingMergeError || mergeOutcome === 'unresolved' ? 'aborted' : 'completed', failureReason: reason, mergeOutcome,
          ...(failure instanceof GoalBranchSyncError ? { branchSynchronization: failure.result }
            : branchSynchronization === undefined ? {} : { branchSynchronization }),
        };
        runner.failTask({ task: runningTask, success: false, response: reason,
          ...(failure instanceof GoalAbortedError ? { failureRetryable: false } : {}),
          executionLog: [], startedAt, completedAt: new Date().toISOString(),
          branch: data.branch, worktreePath,
          completion });
        return completion;
      };
      try {
        const completion = saveFailure(error);
        if (error instanceof GoalPausedError && data.goal_id !== undefined) {
          return { success: false, merged: false, outcome: 'unresolved', completion, runSlug };
        }
      } catch (terminalError) {
        if (!(terminalError instanceof TaskStoppedError)) throw terminalError;
        saveFailure(terminalError);
        throw terminalError;
      }
    }
    throw error;
  } finally {
    monitor?.stop();
  }
}

async function runPrMergeWorkflow(
  request: PrWorkflowRequest, task: TaskInfo, runner: TaskRunner, runSlug: string,
  repositoryPushAccount: string | undefined,
): Promise<PrMergeResult & { headSha?: string; failureReason?: string; preparedPrHeadSha?: string }> {
  const provider = request.pullRequest === undefined ? getGitProvider() : new GitHubProvider(request.pullRequest);
  if (!provider.fetchPrDetails || !provider.fetchPrStatus) throw new Error('The VCS provider does not support PR merge workflow execution');
  const details = await provider.fetchPrDetails(request.prNumber, request.projectCwd, request.abortSignal);
  const data = task.data;
  if (data === null) throw new Error('Saved PR merge task has no data');
  assertSavedPrMergeIdentity(data, details, request.prNumber);
  let goalPrClonePush: GoalPrClonePushIdentity | undefined;
  if (repositoryPushAccount !== undefined) {
    if (!details.sameRepository || request.pullRequest === undefined) {
      throw new Error('Repository authentication requires a published goal PR in the same repository.');
    }
    goalPrClonePush = { projectCwd: request.projectCwd, pullRequest: request.pullRequest, account: repositoryPushAccount,
      headBranch: details.headBranch, headRepositoryUrl: details.headRepositoryUrl,
      headRepositoryPushUrls: details.headRepositoryPushUrls };
  }
  const prContext = createPullRequestContext({
    source: 'pr_review', prNumber: request.prNumber, baseBranch: details.baseBranch,
    headBranch: details.headBranch, baseBranchSource: 'pull_request',
    baseDiffRef: toPullRequestBaseRef(details.baseBranch), headDiffRef: toLocalBranchRef(details.headBranch),
  });
  const cwd = task.worktreePath!;
  const isRetry = data.merge_clone_prepared === true;
  if (isRetry) {
    assertReusableWorktreePath(request.projectCwd, cwd);
  } else if (existsSync(cwd)) {
    assertReusableWorktreePath(request.projectCwd, cwd);
    const gitDirectory = join(cwd, '.git');
    if (existsSync(gitDirectory)) {
      if (!lstatSync(gitDirectory).isDirectory()) {
        throw new Error('Incomplete PR merge clone has an invalid Git directory');
      }
      const preparationEnv = await buildSafeGitEnvironment(cwd, {
        allowGitHooks: resolveConfigValue(request.projectCwd, 'allowGitHooks'), allowGitFilters: false,
      });
      const preparationGit = (args: string[]) => runGitCommandAbortable(cwd, args, request.abortSignal, preparationEnv);
      const status = await preparationGit(['status', '--porcelain=v1', '--untracked-files=all']);
      const ignoredFiles = await preparationGit(['ls-files', '--others', '--ignored', '--exclude-standard', '-z']);
      const mergeHeadPath = (await preparationGit(['rev-parse', '--git-path', 'MERGE_HEAD'])).stdout.trim();
      if (status.stdout !== '' || ignoredFiles.stdout !== '' || existsSync(resolve(cwd, mergeHeadPath))) {
        throw new Error('Incomplete PR merge clone has local changes or an unfinished merge');
      }
      const cloneHead = (await preparationGit(['rev-parse', 'HEAD'])).stdout.trim();
      const projectHead = (await runGitCommandAbortable(request.projectCwd,
        ['rev-parse', 'HEAD'], request.abortSignal)).stdout.trim();
      if (cloneHead !== projectHead && cloneHead !== data.merge_initial_head_sha) {
        throw new Error('Incomplete PR merge clone has local commits');
      }
    } else if (readdirSync(cwd).length > 0) {
      throw new Error('Incomplete PR merge clone contains files outside Git');
    }
    rmSync(cwd, { recursive: true, force: true });
  }
  if (!isRetry) {
    mkdirSync(dirname(cwd), { recursive: true });
    await cloneAndIsolateAbortable(request.projectCwd, cwd, undefined, request.abortSignal);
  }
  const gitSafety = resolveConfigValue(request.projectCwd, 'allowGitHooks');
  const allowGitFilters = resolveConfigValue(request.projectCwd, 'allowGitFilters');
  const env = await buildSafeGitEnvironment(cwd, {
    allowGitHooks: gitSafety, allowGitFilters: false,
  });
  const git = (args: string[]) => runGitCommandAbortable(cwd, args, request.abortSignal, env);
  const baseUrl = await resolvePrMergeBaseRepositoryUrl(request.projectCwd, request.abortSignal, request.pullRequest);
  const cloneGit = await createPrCloneGitOperations({
    cwd,
    headRepositoryUrl: details.headRepositoryUrl, headRepositoryPushUrls: details.headRepositoryPushUrls,
    baseRepositoryUrl: baseUrl, allowGitHooks: gitSafety,
    allowGitFilters, abortSignal: request.abortSignal, goalPrClonePush,
  });
  const headRef = toLocalBranchRef(details.headBranch);
  if (!isRetry) {
    await git(['remote', 'add', 'origin', cloneGit.headRepositoryUrl]);
    for (const url of cloneGit.headRepositoryPushUrls) {
      await git(['remote', 'set-url', '--add', '--push', 'origin', url]);
    }
    await cloneGit.operations.fetch('origin', headRef);
    await git(['checkout', '-B', details.headBranch, 'FETCH_HEAD']);
    await git(['remote', 'add', 'base', cloneGit.baseRepositoryUrl]);
    await cloneGit.operations.fetch('base', `${toLocalBranchRef(details.baseBranch)}:${prContext.baseDiffRef}`);
  } else {
    const branch = (await git(['symbolic-ref', '--short', 'HEAD'])).stdout.trim();
    // Compare the configured identities before Git applies transport URL rewrites.
    const originUrl = (await git(['config', '--get', 'remote.origin.url'])).stdout.trim();
    const baseRemoteUrl = (await git(['config', '--get', 'remote.base.url'])).stdout.trim();
    assertPrMergeCloneIdentity(
      { branch, originUrl, baseUrl: baseRemoteUrl },
      { branch: details.headBranch, originUrl: cloneGit.headRepositoryUrl, baseUrl: cloneGit.baseRepositoryUrl },
    );
  }
  const headSha = isRetry
    ? await synchronizeRetryPrHead({
      projectCwd: request.projectCwd, cwd, headSha: details.headSha, headRef,
      knownRemoteHeadSha: data.merge_known_remote_head_sha ?? data.merge_pushed_head_sha ?? data.merge_initial_head_sha!,
      isFork: !details.sameRepository,
      operations: cloneGit.operations, environment: env, abortSignal: request.abortSignal,
    })
    : (await git(['rev-parse', 'HEAD'])).stdout.trim();
  if (!isRetry && headSha !== details.headSha) throw new Error('PR head changed since clone preparation');
  if (!isRetry) runner.recordPrMergeClonePrepared(task.name, task.executionId, headSha);
  else runner.recordPrMergeKnownRemoteHead(task.name, details.headSha, task.executionId);
  if (!details.sameRepository) {
    const check = await checkForkThreats({
      cwd, projectCwd: request.projectCwd, baseRef: prContext.baseDiffRef!,
      maxDiffBytes: request.settings.threatCheckMaxDiffBytes, abortSignal: request.abortSignal,
    });
    request.abortSignal?.throwIfAborted();
    if (!check.passed) {
      const comment = provider.commentOnPr(request.prNumber, toPublicThreatCheckComment(check.comment), request.projectCwd);
      if (!comment.success) throw new Error(comment.error);
      return { success: false, merged: false, outcome: 'unresolved' };
    }
  }
  if (task.taskDir === undefined) throw new Error('PR merge task is missing taskDir');
  const taskSpec = resolveTaskSpecForExecution(
    request.projectCwd, cwd, task.taskDir, runSlug, buildRunPaths(request.projectCwd, runSlug),
  );
  if (isRetry) {
    const latest = await provider.fetchPrDetails(request.prNumber, request.projectCwd, request.abortSignal);
    assertSavedPrMergeIdentity(data, latest, request.prNumber);
    if (latest.headSha !== details.headSha) throw new Error('PR head changed during retry synchronization');
  }
  const reusePreparedHead = data.goal_id !== undefined && data.merge_until === 'merge'
    && request.workflow === DEFAULT_PR_MERGE_WORKFLOW && request.pullRequest !== undefined
    && headSha === details.headSha && runner.hasPreparedPrHead({
      goalId: data.goal_id, prNumber: request.prNumber, prUrl: request.pullRequest.url,
      headBranch: details.headBranch, baseBranch: details.baseBranch, headSha,
    }) && (!isRetry || (await git(['status', '--porcelain=v1', '--untracked-files=all'])).stdout === '');
  let resumeReportCleanup: ResumeReportCleanup | undefined;
  if (task.reportCleanupRunSlugs !== undefined && task.reportCleanupRunSlugs.length > 0) {
    const executionId = task.executionId;
    if (executionId === undefined) throw new Error('Report cleanup requires a task executionId');
    resumeReportCleanup = {
      runSlugs: task.reportCleanupRunSlugs,
      complete(cleaned) {
        request.abortSignal?.throwIfAborted();
        runner.completeReportCleanup(task.name, executionId, cleaned);
      },
    };
  }
  const prUrl = request.pullRequest?.url ?? details.prUrl;
  const fetchStatus = provider.fetchPrStatus.bind(provider);
  const fetchDetails = provider.fetchPrDetails.bind(provider);
  const fetchCurrentHead = async () => {
    const latest = await fetchDetails(request.prNumber, request.projectCwd, request.abortSignal);
    assertSavedPrMergeIdentity(data, latest, request.prNumber);
    return latest.headSha;
  };
  const goalId = data.goal_id;
  let preparation: { head: string; rerun?: PrCiRerun } | undefined;
  const reviewConfig = goalId === undefined ? undefined : resolveManagerConfig(request.projectCwd).finalReview;
  const finalReview = goalId !== undefined && reviewConfig?.enabled
    ? createManagerFinalReview({
      config: reviewConfig, goalId, prNumber: request.prNumber,
      onPreparationComment: data.merge_until === 'prepare' ? (head, rerun) => { preparation = { head, rerun }; } : undefined,
      projectCwd: request.projectCwd, git, abortSignal: request.abortSignal,
      readGoal: () => readMergeGoal(request.projectCwd, goalId, task),
      preparedHead: reusePreparedHead ? headSha : undefined,
      refreshTarget: async () => {
        await cloneGit.operations.fetch('base', toLocalBranchRef(details.baseBranch));
        return fetchCurrentHead();
      },
      status: () => fetchStatus(request.prNumber, request.projectCwd,
        { signal: request.abortSignal, ci: request.settings.ci }),
    }) : undefined;
  const executionId = task.executionId;
  const result = await runWorkflowExecution({
    ...(goalId === undefined || executionId === undefined ? {} : {
      assertExecutionCurrent: () => runner.assertCurrentTaskExecution(task.name, executionId),
    }),
    ...(finalReview && { finalReview }),
    ...request.display,
    eventSink: (event) => {
      if (event.type === 'progress' && event.level === 'warn') {
        return request.display?.eventSink?.(event);
      }
    },
    cwd, projectCwd: request.projectCwd,
    workflowIdentifier: isWorkflowPath(request.workflow)
      ? request.workflow.startsWith('~')
        ? resolve(homedir(), request.workflow.slice(1).replace(/^\//u, ''))
        : resolve(request.projectCwd, request.workflow)
      : request.workflow,
    task: taskSpec.taskPrompt,
    ...(data.goal_id === undefined ? {} : { goalId: data.goal_id }),
    taskSpec,
    reportDirName: runSlug,
    ...(data.start_step === undefined ? {} : { startStep: data.start_step }),
    ...(data.retry_note === undefined ? {} : { retryNote: data.retry_note }),
    ...(data.resume_point === undefined ? {} : { resumePoint: data.resume_point }),
    ...(data.restart_point === undefined ? {} : { restartPoint: data.restart_point }),
    ...(data.source_resume_point === undefined ? {} : { sourceResumePoint: data.source_resume_point }),
    ...(task.resumeMode === undefined ? {} : { resumeSource: {
      ...(task.sourceRunSlug === undefined ? {} : { sourceRunSlug: task.sourceRunSlug }),
      resumeMode: task.resumeMode,
    } }),
    ciSlot: request.ciSlot,
    prContext, prExecutionContext: {
      ci: request.settings.ci,
      prNumber: request.prNumber, headBranch: details.headBranch, baseBranch: details.baseBranch,
      ...(prUrl === undefined ? {} : { prUrl }),
      ...(request.pullRequest === undefined ? {} : { selectedPrUrl: request.pullRequest.url }),
      headSha,
      headRepositoryUrl: cloneGit.headRepositoryUrl, headRepositoryPushUrls: cloneGit.headRepositoryPushUrls,
      ...(reusePreparedHead ? { preparedHeadSha: headSha } : {}),
      preserveConflictState: true,
      preserveHeadBranch: data.goal_id !== undefined,
      mergeConcurrency: request.settings.concurrency,
      threatCheckMaxDiffBytes: request.settings.threatCheckMaxDiffBytes,
    },
    prGitOperations: cloneGit.operations,
    cacciaExecutionSource: 'merge',
    ...(goalPrClonePush === undefined ? {} : { goalPrClonePush }),
    prMergePushRecorder: {
      record: (pushedHeadSha, previousRemoteHeadSha) =>
        runner.recordPrMergePushedHead(task.name, pushedHeadSha, previousRemoteHeadSha, 'caccia', task.executionId),
    },
    mergeMethod: request.settings.method, abortSignal: request.abortSignal,
    runPathsDirectory: join(request.projectCwd, '.takt', 'runs'),
    ...(resumeReportCleanup === undefined ? {} : { resumeReportCleanup }),
    skipWorktreeRuntimeProtection: true,
  }, ...(request.pullRequest === undefined ? [] : [{ gitProvider: provider }]));
  if (!result.success) log.error('PR workflow failed', { prNumber: request.prNumber });
  const notifiedHead = preparation?.head;
  // A custom comment can complete its workflow without producing a reusable prepared head.
  async function readCompletionStatus() {
    const current = await fetchStatus(request.prNumber, request.projectCwd,
      { signal: request.abortSignal, ...(preparation && { ci: request.settings.ci, rerun: preparation.rerun }) });
    if (notifiedHead && !current.merged) {
      if (current.headSha !== notifiedHead || await fetchCurrentHead() !== notifiedHead) {
        throw new Error('PR head changed after the preparation comment');
      }
      if (result.preparedPrHeadSha !== undefined && (!acceptsPrStatus(current) || isMergeStatePending(current))) {
        throw new Error('PR checks no longer pass after the preparation comment');
      }
    }
    return current;
  }
  const status = await readCompletionStatus().catch((error: unknown) => {
    if (notifiedHead && !request.abortSignal?.aborted) {
      try {
        const correction = provider.commentOnPr(request.prNumber,
          `TAKT could not confirm preparation for head ${notifiedHead}. Disregard the earlier preparation notice and recheck this PR before merging.`,
          request.projectCwd);
        if (!correction.success) throw new Error(correction.error);
      } catch (failure) {
        throw new Error(`${getErrorMessage(error)}. Could not post correction: ${sanitizeSensitiveText(getErrorMessage(failure))}`);
      }
    }
    throw error;
  });
  const { merged, headSha: publishedHeadSha } = status;
  const preparedPrHeadSha = data.goal_id !== undefined && data.merge_until === 'prepare' && result.success && !merged
    && result.preparedPrHeadSha === publishedHeadSha ? result.preparedPrHeadSha : undefined;
  if (result.success && !merged && finalReview && !notifiedHead) {
    await finalReview.run(request.prNumber, result.preparedPrHeadSha ?? publishedHeadSha, head => head);
  }
  return { success: result.success, merged, headSha: publishedHeadSha,
    ...(preparedPrHeadSha === undefined ? {} : { preparedPrHeadSha }),
    ...(!result.success && result.reason !== undefined ? { failureReason: sanitizeSensitiveText(result.reason) } : {}),
    outcome: result.success ? (merged ? 'merged' : 'prepared') : 'unresolved' };
}

export async function runMerge(
  options: MergeOptions,
  dependencies: MergeDependencies = {
    listOpenPrNumbers: (cwd) => {
      const provider = getGitProvider();
      if (!provider.listOpenPrNumbers || !provider.fetchPrListItem) {
        throw new Error('The VCS provider does not support bulk PR merge workflow execution');
      }
      return provider.listOpenPrNumbers(cwd);
    },
    fetchPrListItem: (prNumber, cwd) => {
      const provider = getGitProvider();
      if (!provider.fetchPrListItem) {
        throw new Error('The VCS provider does not support bulk PR merge workflow execution');
      }
      return provider.fetchPrListItem(prNumber, cwd);
    },
    executePrWorkflow,
  },
): Promise<{ processedCount: number; mergedCount: number; preparedCount: number; exitCode: number }> {
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error('Merge concurrency must be a positive integer');
  }
  if (options.prNumber !== undefined && (!Number.isSafeInteger(options.prNumber) || options.prNumber < 1)) {
    throw new Error('PR number must be a positive safe integer');
  }
  const cliConditions = options.where !== undefined || options.includeDraft !== undefined || options.includeForks !== undefined;
  const where = { ...(cliConditions ? options.where : options.settings.where) };
  const includeDraft = cliConditions ? options.includeDraft === true : options.settings.includeDraft;
  const includeForks = cliConditions ? options.includeForks === true : options.settings.includeForks;
  let numbers = options.prNumber !== undefined ? [options.prNumber]
    : dependencies.listOpenPrNumbers(options.projectCwd);
  const matchesSelectionConditions = (pr: PrListItem): boolean => (includeDraft || !pr.draft)
    && (includeForks || pr.same_repository === true) && matchesPrWhere(pr, where);
  const selectionText = options.prNumber === undefined ? options.selectionText : undefined;
  if (selectionText !== undefined) {
    const results: PrSelectionResult[] = [];
    for (const prNumber of numbers) {
      options.abortSignal?.throwIfAborted();
      const pr = dependencies.fetchPrListItem(prNumber, options.projectCwd);
      if (pr === undefined || !matchesSelectionConditions(pr)) continue;
      results.push(await selectPullRequest(pr, selectionText, options.projectCwd,
        getGitProvider(), options.abortSignal));
    }
    numbers = results.filter((result) => result.selected).map((result) => result.number);

    const eligibleNumbers: number[] = [];
    for (const prNumber of numbers) {
      options.abortSignal?.throwIfAborted();
      const pr = dependencies.fetchPrListItem(prNumber, options.projectCwd);
      if (pr !== undefined && matchesSelectionConditions(pr)) eligibleNumbers.push(prNumber);
    }
    numbers = eligibleNumbers;
    const eligibleNumberSet = new Set(eligibleNumbers);
    options.onSelectionResult?.(results.map((result) => ({
      ...result,
      selected: result.selected && eligibleNumberSet.has(result.number),
    })));
  }
  const workflow = options.workflow ?? options.settings.workflow;
  const running = new Set<Promise<void>>();
  let notifyCompletion: (() => void) | undefined;
  let processedCount = 0;
  let mergedCount = 0;
  let successCount = 0;
  let preparedCount = 0;

  const execute = async (prNumber: number): Promise<void> => {
    try {
      const result = await dependencies.executePrWorkflow({
        projectCwd: options.projectCwd, prNumber,
        settings: { ...options.settings, concurrency: options.concurrency },
        ...(options.pullRequest === undefined ? {} : { pullRequest: options.pullRequest }),
        workflow, abortSignal: options.abortSignal,
        display: options.display,
        parentTaskName: options.parentTaskName,
      });
      if (result.merged) mergedCount += 1;
      if (result.success) successCount += 1;
      if (result.outcome === 'prepared') preparedCount += 1;
    } catch (error) {
      log.error('PR merge workflow failed', { prNumber, error: getErrorMessage(error) });
    }
    processedCount += 1;
  };

  try {
    for (const prNumber of numbers) {
      if (options.prNumber === undefined && selectionText === undefined) {
        let pr: PrListItem | undefined;
        try {
          pr = dependencies.fetchPrListItem(prNumber, options.projectCwd);
        } catch (error) {
          log.error('PR details could not be fetched', { prNumber, error: getErrorMessage(error) });
          processedCount += 1;
          continue;
        }
        if (pr === undefined || !matchesSelectionConditions(pr)) continue;
      }
      const execution = execute(prNumber).finally(() => {
        running.delete(execution);
        notifyCompletion?.();
      });
      running.add(execution);
      if (running.size >= options.concurrency) {
        await new Promise<void>((resolve) => { notifyCompletion = resolve; });
        notifyCompletion = undefined;
      }
    }
  } finally {
    await Promise.all(running);
  }
  return { processedCount, mergedCount, preparedCount, exitCode: successCount === processedCount ? 0 : 1 };
}

export async function runLinkedMergeSafely(
  projectCwd: string,
  prUrl: string,
  abortSignal?: AbortSignal,
  display?: MergeDisplayOptions,
  parentTaskName?: string,
): Promise<void> {
  try {
    const settings = resolveMergeSettings(resolveConfigValue(projectCwd, 'merge'));
    if (!settings.autoStart) return;
    if ((resolveConfigValue(projectCwd, 'vcsProvider') ?? detectVcsProvider(projectCwd) ?? 'github') !== 'github') return;
    const pullRequest = parseGitHubPullRequestTarget(prUrl);
    const result = await runMerge({
      projectCwd, prNumber: pullRequest.number, pullRequest, settings, concurrency: settings.concurrency, abortSignal, display, parentTaskName,
    });
    if (result.exitCode !== 0) log.error('Linked merge workflow left the PR unmerged', { prUrl });
  } catch (error) {
    log.error('Linked merge workflow failed', { prUrl, error: getErrorMessage(error) });
  }
}
