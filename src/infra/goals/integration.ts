import { createHash } from 'node:crypto';
import { TaskRunner, type TaskState } from '../task/runner.js';
import { TaskStore } from '../task/store.js';
import type { TasksFileData } from '../task/schema.js';
import { cleanupOrphanedClone } from '../task/clone.js';
import { loadCloneMeta } from '../task/clone-meta.js';
import { GlobalConfigManager } from '../config/global/globalConfigCore.js';
import { getGlobalConfigPath, getProjectConfigPath } from '../config/paths.js';
import { readProjectConfigSource } from '../config/project/projectConfig.js';
import { buildSafeGitEnvironment } from '../task/git-environment.js';
import { GoalStore } from './store.js';
import { isGoalCompletedWithoutPullRequest, isGoalPaused } from './state.js';
import type { Goal } from './schema.js';
import { mergeGoalBranch, mergeGoalShaIntoLocalTarget, resumeGoalBranchMerge, targetWorktrees } from './merge-git.js';
import {
  hasGoalMergeBase, isGoalCommitIncluded, isGoalContentIncluded, isGoalContentIncludedSync,
  readGoalRefShaSync, resolveGoalBranchSha, resolveGoalBranchShaSync,
  fetchGoalIntegrationBranchSha, goalGitText, hasGoalRemoteBranch, resolveGoalRemoteBranchShaSync, runGoalGit,
} from './git-command.js';
import { GOAL_DIFF_MAX_FILES, readGoalDiffSummary } from './diff-summary.js';
import { appendGoalNotification, formatIntegratedWorkNotification, type GoalNotificationPolicy } from './notifications.js';
import { appendGoalWorkLog } from './workLog.js';
import { withdrawPendingGoalQuestions } from './questions.js';
import type { Language } from '../../core/models/types.js';
import { GoalPullRequestUnavailableError, prepareGoalPullRequest, retryGoalPullRequestBody } from './pull-request.js';
import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';
import { assertValidLocalBranchName, toLocalBranchRef, toRemoteTrackingBranchRef } from '../../shared/utils/gitBranchValidation.js';
import { hasGoalOrigin, pushReviewedGoalBranchToOrigin } from './origin.js';
import type { MainMergeMode } from '../../core/models/config-types.js';
import { saveManagerEvent } from './events.js';
import { synchronizeGoalBranch } from './branch-sync.js';
import { getLabel } from '../../shared/i18n/index.js';
import { goalPullRequestForStatus, readGoalPullRequestStatus } from './pull-request-status.js';
import { withGoalAgreementLock } from './agreement-lock.js';
import { needsRecoveredGoalPrSummary, preserveGoalRunReports, prSummaryUpdateOptions, refreshObservedGoalPrSummary,
  saveIntegratedGoalSummary, savePublishedPrSummary, type PrSummaryObservation } from '../pr-summary/service.js';
import type { MeasureSaveWrite } from '../daemon/lock.js';

type GoalIntegrationResult = Record<string, unknown> & { goal: Goal };
type GoalTaskIntegrationResult = GoalIntegrationResult & { previousGoal: Goal };

function goalTaskIntegrationIdentity(goal: Goal, taskName: string, sha: string): { ref: string; workLogId: string } {
  const hash = createHash('sha256').update(JSON.stringify(['goal-task-integration', goal.id, toLocalBranchRef(goal.branch), taskName, sha])).digest();
  const ref = `refs/takt/goal-integration/${hash.toString('hex')}`;
  // Use a UUIDv8 for the operation's work log ID so it fits the existing record schema.
  hash[6] = (hash[6]! & 0x0f) | 0x80;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.toString('hex', 0, 16);
  const workLogId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  return { ref, workLogId };
}

async function readIntegrationTask(cwd: string, taskName: string, signal: AbortSignal | undefined): Promise<TaskState | undefined> {
  const { states } = await new TaskRunner(cwd).readTaskSnapshotForSave(signal, false);
  return states.find((item) => item.name === taskName);
}

function integrationTaskPurpose(task: TaskState | undefined): string {
  if (task === undefined || task.status === 'pending' || task.status === 'running') throw new Error('Task has not ended');
  if (task.goalPurpose === undefined) throw new Error('Task has no saved work purpose');
  return task.goalPurpose;
}

export async function getGoalTaskSource(cwd: string, goal: Goal, taskName: string): Promise<string> {
  const task = new TaskRunner(cwd).listTaskStateItems().find((item) => item.name === taskName);
  return resolveGoalTaskSource(cwd, goal, task);
}

async function resolveGoalTaskSource(cwd: string, goal: Goal, task: TaskState | undefined): Promise<string> {
  if (task === undefined || task.goalId !== goal.id) throw new Error('Task does not belong to this goal');
  if (task.remoteAssignment !== undefined && (task.remoteArtifacts === undefined
    || task.remoteArtifacts.branch !== task.completion?.branch || task.remoteArtifacts.sha !== task.completion?.sha
    || task.status === 'running')) throw new Error('Remote task artifacts have not been received and verified');
  if (task.mergeTask === true) throw new Error('PR merge tasks publish directly to the goal branch and cannot be integrated');
  const branch = task.completion?.branch;
  if (branch === undefined || (task.branch !== undefined && task.branch !== branch)) {
    throw new Error('Task has no consistent saved result branch');
  }
  const { goals } = await new GoalStore(cwd).list();
  if (goals.some((saved) => saved.branch === branch)) throw new Error('A goal branch is not a task result branch');
  return branch;
}

export async function assertReviewedGoalSha(
  cwd: string, branch: string, expectedSha: string, signal: AbortSignal | undefined,
): Promise<void> {
  assertReviewedSha(expectedSha, await resolveGoalBranchSha(cwd, branch, signal));
}

function assertReviewedSha(expectedSha: string, actual: string): void {
  if (actual !== expectedSha) throw new Error(`Reviewed SHA changed: expected ${expectedSha}, current ${actual}`);
}

async function cleanupIntegratedTaskClone(
  cwd: string, taskName: string, sourceBranch: string, preserveWorktree: boolean, signal: AbortSignal | undefined,
): Promise<{ cleanupWarning?: { path: string; reason: string } }> {
  if (preserveWorktree) return {};
  const meta = loadCloneMeta(cwd, sourceBranch);
  if (meta === null) return {};
  try {
    const task = await readIntegrationTask(cwd, taskName, signal);
    if (task === undefined || task.status === 'pending' || task.status === 'running') return {};
    if (task.goalId !== undefined && task.runSlug !== undefined) {
      await preserveGoalRunReports(cwd, task.goalId, meta.clonePath, task.runSlug, signal);
    }
    signal?.throwIfAborted();
    cleanupOrphanedClone(cwd, sourceBranch, { throwOnError: true });
    return {};
  } catch (error) {
    return { cleanupWarning: { path: meta.clonePath, reason: safeExternalErrorMessage(error) } };
  }
}

export async function integrateGoalTask(
  cwd: string, goalId: string, taskName: string, expectedSha: string, signal: AbortSignal | undefined,
  notifications: GoalNotificationPolicy, language: Language, preserveWorktree: boolean,
): Promise<GoalTaskIntegrationResult> {
  const integrated = await withGoalAgreementLock<{
    result: GoalTaskIntegrationResult;
    advance?: { goal: Goal; previous?: string; head: string };
  }>(cwd, goalId, signal, async (measureWrite) => {
    signal?.throwIfAborted();
    const store = new GoalStore(cwd);
    const goal = await store.get(goalId);
    if (goal.executionStatus === 'aborted') throw new Error('Goal is aborted. Work cannot continue for this goal.');
    if (isGoalPaused(goal)) throw new Error('Goal is paused. Resume it before continuing work.');
    const task = await readIntegrationTask(cwd, taskName, signal);
    const sourceBranch = await resolveGoalTaskSource(cwd, goal, task);
    await assertReviewedGoalSha(cwd, sourceBranch, expectedSha, signal);
    if (!isGoalCompletedWithoutPullRequest(goal)) {
      await synchronizeGoalBranch(cwd, goal.branch, signal);
    }
    const identity = goalTaskIntegrationIdentity(goal, taskName, expectedSha);
    const branches = { sourceBranch, expectedSha, targetBranch: goal.branch };
    let previousGoal = goal;
    const recordIntegration = (purpose: string, updateTarget: () => void, onSaved?: () => void) =>
      store.update(goalId, (current) => {
        if (current.status !== goal.status || current.executionStatus !== goal.executionStatus || current.branch !== goal.branch) {
          throw new Error('Goal changed before saving task integration');
        }
        previousGoal = current;
        return appendGoalNotification(appendGoalWorkLog(current, {
          summary: `Integrated ${taskName} (${expectedSha}) into ${goal.branch}: ${purpose}`,
        }, identity.workLogId), { kind: 'progress', body: formatIntegratedWorkNotification(purpose, language) }, notifications);
      }, onSaved, measureWrite, { signal, beforePublish: updateTarget });
    const merged = async (sha: string, saved: Goal) => ({
      status: 'merged', sha, ...branches, goal: saved, previousGoal,
      ...await cleanupIntegratedTaskClone(cwd, taskName, sourceBranch, preserveWorktree, signal),
    });
    const resume = async (sha: string) => {
      const saved = await resumeGoalBranchMerge(cwd, goal.branch, sha, identity.ref, signal, async (verifyTarget) => {
        if (goal.workLog.some(({ id }) => id === identity.workLogId)) {
          verifyTarget();
          return goal;
        }
        return recordIntegration(integrationTaskPurpose(task), verifyTarget);
      });
      const result = await merged(sha, saved ?? goal);
      return saved === undefined ? { result } : { result, advance: { goal: saved, head: sha } };
    };
    const targetSha = await resolveGoalBranchSha(cwd, goal.branch, signal);
    // 成果取り込みは内容一致だけで省略せず、厳密な到達性を維持する。
    if (await isGoalCommitIncluded(cwd, expectedSha, targetSha, signal)) return resume(targetSha);
    if (goal.status !== 'created') throw new Error('Goal cannot integrate new work');
    const purpose = integrationTaskPurpose(task);
    const result = await mergeGoalBranch(cwd, expectedSha, goal.branch, signal,
      (_sha, updateTarget, onSaved) => recordIntegration(purpose, updateTarget, onSaved), identity.ref);
    if (result.status === 'included') return resume(result.sha);
    if (result.status !== 'merged') return { result: { ...result, ...branches, goal, previousGoal } };
    return { result: await merged(result.sha, result.saved), advance: { goal: result.saved, previous: targetSha, head: result.sha } };
  }, true);
  if (integrated.advance !== undefined) {
    const { goal, previous, head } = integrated.advance;
    await saveIntegratedGoalSummary(cwd, goal, previous, head, signal);
  }
  return integrated.result;
}

const includedGoalCompletionGuidance = 'To correct evidence for an approved goal SHA already included in the target branch, use takt_complete_goal with the same expectedSha and corrected summary only if that SHA is still the current goal branch tip. If the goal branch tip has advanced, review the new tip again and resubmit takt_complete_goal with the new expectedSha, summary, and humanChecks. Without evidence corrections, use takt_check_goal_completion.';

function completionRecord(
  goal: Goal, expectedSha: string, targetBranch: string, summary: string,
  changeSummary: NonNullable<Goal['completion']>['changeSummary'], worktrees: string[], mode: MainMergeMode,
): NonNullable<Goal['completion']> {
  if (mode === 'branch' || mode === 'local') {
    return {
      goalBranch: goal.branch, goalSha: expectedSha, targetBranch, summary, mode,
      ...(changeSummary === undefined ? {} : { changeSummary }),
      instructions: [mode === 'branch'
        ? 'This goal was completed in branch mode with no pull request. The reviewed SHA is available on the goal branch; no PR finishing step is needed.'
        : 'This goal was completed in local mode by merging the reviewed SHA into the local integration branch. No pull request was created and nothing was pushed; no PR finishing step is needed.'],
    };
  }
  return {
    goalBranch: goal.branch, goalSha: expectedSha, targetBranch, summary, changeSummary,
    ...(worktrees.length > 0 ? { worktrees } : {}),
    instructions: [
      `For awaiting_merge without a saved PR, use takt_complete_goal to retry PR preparation (expectedSha: ${expectedSha}). Reuse saved humanChecks; if none was saved, the supplied value is saved. When humanChecks is supplied, retain the saved summary; when omitted, the new summary is saved.`,
      'Before resubmitting, inspect and verify the current goal branch tip. If it has advanced beyond the saved goalSha, review the new tip again and resubmit takt_complete_goal with the new expectedSha, summary, and humanChecks.',
      'To correct saved evidence before the approved SHA is included in the target branch, use takt_reopen_goal with a reason, then resubmit takt_complete_goal with the reviewed expectedSha, corrected summary, and humanChecks.',
      includedGoalCompletionGuidance,
      'If only reading or updating an existing PR body fails, the saved PR is retained and pullRequestBodyError is returned.',
      'Assign PR finishing to takt_merge_goal_pr. Use until: prepare for approval mode, or until: merge for automatic merging or an explicit human instruction to merge. The default merge-prepare and merge-review-fix-simple workflows handle target-branch integration, CodeRabbit feedback, and CI waiting. For both initial synchronization and resynchronization, a clean base sync skips the full review; after AI conflict resolution, review and fixes run before push. Custom merge.prepare_workflow and merge.workflow settings follow their own steps.',
    ],
  };
}

function assertCompletionUnchanged(current: Goal, previous: Goal): void {
  if (current.acceptanceCriteriaVersion !== previous.acceptanceCriteriaVersion) {
    throw new Error('Goal agreement changed during the completion check. Review the current agreement again.');
  }
  if (current.status !== previous.status) {
    throw new Error('Goal status changed during the completion check. Use takt_check_goal_completion.');
  }
  if (current.completion?.goalSha !== previous.completion?.goalSha) {
    throw new Error('Approved goal SHA changed during the completion check. Use takt_check_goal_completion.');
  }
  if (current.branch !== previous.branch || current.integrationBranch !== previous.integrationBranch) {
    throw new Error('Goal integration branch changed during the completion check. Use takt_check_goal_completion.');
  }
}

function assertCompletionCanRecord(current: Goal, previous: Goal): void {
  assertCompletionUnchanged(current, previous);
  if (current.executionStatus === 'aborted') {
    throw new Error('Goal is aborted. Work cannot continue for this goal.');
  }
}

function assertCompletionAllowed(current: Goal, previous: Goal): void {
  assertCompletionCanRecord(current, previous);
  if (current.executionStatus === 'paused') {
    throw new Error('Goal is paused. Resume it in the manager TUI before completing it.');
  }
}

function savedHumanChecksForSha(goal: Goal, expectedSha: string): string | undefined {
  return goal.status === 'awaiting_merge' && goal.completion?.goalSha === expectedSha
    ? goal.completion.humanChecks : undefined;
}

type CompletionTarget = { sha: string; source: 'local' | 'origin' };

const completionTargetChanged = 'Goal completion target changed before saving. Review the target and resubmit takt_complete_goal.';

function assertCompletionPullRequestUnchanged(current: Goal, previous: Goal): void {
  if (current.pullRequest?.number !== previous.pullRequest?.number || current.pullRequest?.url !== previous.pullRequest?.url) {
    throw new Error(completionTargetChanged);
  }
}

async function resolveCompletionTarget(cwd: string, goal: Goal, signal: AbortSignal | undefined): Promise<CompletionTarget> {
  if (goal.pullRequest === undefined) {
    return { sha: await resolveGoalBranchSha(cwd, goal.integrationBranch, signal), source: 'local' };
  }
  return { sha: await fetchGoalIntegrationBranchSha(cwd, goal.integrationBranch, signal), source: 'origin' };
}

async function resolveChangeSummaryTargetSha(
  cwd: string, goal: Goal, targetSha: string, signal: AbortSignal | undefined,
): Promise<string> {
  if (goal.pullRequest !== undefined) return targetSha;
  const remotes = (await goalGitText(cwd, ['remote'], signal)).split('\n');
  if (!remotes.includes('origin') || !await hasGoalRemoteBranch(cwd, goal.integrationBranch, signal)) return targetSha;
  return fetchGoalIntegrationBranchSha(cwd, goal.integrationBranch, signal);
}

async function prepareCompletionPullRequest(
  cwd: string, goal: Goal, completion: NonNullable<Goal['completion']>,
  humanChecks: string | undefined, language: Language, signal: AbortSignal | undefined, authorize?: () => Promise<void>,
): Promise<{ pullRequest?: Goal['pullRequest']; verifiedRepository?: string; previousSummary?: PrSummaryObservation;
  bodyUpdateDeferred?: Goal['pullRequest']; failure?: GoalPullRequestUnavailableError; bodyFailure?: string }> {
  const assertCurrent = async () => {
    signal?.throwIfAborted();
    const current = await new GoalStore(cwd).get(goal.id);
    assertCompletionAllowed(current, goal);
    if (current.pullRequest?.number !== goal.pullRequest?.number || current.pullRequest?.url !== goal.pullRequest?.url
      || current.completion?.pendingPullRequestBody?.url !== goal.completion?.pendingPullRequestBody?.url
      || current.completion?.pendingPullRequestBody?.number !== goal.completion?.pendingPullRequestBody?.number) {
      throw new Error('Goal PR target changed during publication');
    }
    await assertReviewedGoalSha(cwd, goal.branch, completion.goalSha, signal);
    await authorize?.();
  };
  try {
    const pending = completion.pendingPullRequestBody;
    if (pending !== undefined) {
      return await retryGoalPullRequestBody(cwd, goal, completion, language, signal, assertCurrent)
        ? { pullRequest: pending }
        : { bodyUpdateDeferred: pending };
    }
    const { verifiedRepository, previousSummary, bodyUpdateDeferred, ...pullRequest } = await prepareGoalPullRequest(
      cwd, goal, completion, humanChecks, language, signal, assertCurrent,
    );
    return { pullRequest: bodyUpdateDeferred === 'unconfirmed' ? undefined : pullRequest, verifiedRepository, previousSummary,
      bodyUpdateDeferred: bodyUpdateDeferred === undefined ? undefined : pullRequest };
  } catch (error) {
    signal?.throwIfAborted();
    if (!(error instanceof GoalPullRequestUnavailableError)) throw error;
    const failure = safeExternalErrorMessage(error);
    return { failure: error, ...(error.notificationFailure.operation === 'body' ? { bodyFailure: failure } : {}) };
  }
}

function recordPullRequestFailure(
  goal: Goal, failure: GoalPullRequestUnavailableError | undefined, notifications: GoalNotificationPolicy, language: Language,
): Goal {
  if (failure === undefined) return goal;
  const detail = safeExternalErrorMessage(failure);
  const saved = appendGoalWorkLog(goal, { summary: detail });
  return appendGoalNotification(saved, {
    kind: 'blocked', severity: 'error', prFailure: failure.notificationFailure,
    body: getLabel('manager.goalPr.preparationFailed', language, { reason: detail.replace(/\s+/gu, ' ').trim() }),
  }, notifications, saved.workLog.at(-1)!.id);
}

const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function resolveBranchComparisonSha(
  cwd: string, targetBranch: string, signal: AbortSignal | undefined,
): Promise<string | undefined> {
  for (const ref of [toLocalBranchRef(targetBranch), toRemoteTrackingBranchRef(targetBranch)]) {
    const result = await runGoalGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], 4096, signal, [0, 1]);
    if (result.code === 1) continue;
    if (result.truncated) throw new Error('Git rev-parse output exceeds the complete-output limit');
    const sha = result.output.toString('utf8').trim();
    if (!OBJECT_ID.test(sha)) throw new Error('Git rev-parse returned an incomplete object ID');
    return sha;
  }
  return undefined;
}

function assertNoActiveGoalPrMergeTask(tasks: TasksFileData, goalId: string): void {
  const active = tasks.tasks.find((task) =>
    task.goal_id === goalId && task.merge_task === true && (task.status === 'pending' || task.status === 'running'));
  if (active !== undefined) {
    throw new Error(`Goal PR merge task ${active.name} is still ${active.status}. Wait for it to finish or stop and remove it before completing without a pull request.`);
  }
}

function assertApprovedLocalTarget(cwd: string, store: GoalStore, goal: Goal): void {
  const registeredBranch = store.readRegisteredIntegrationBranch(goal.id);
  if (registeredBranch !== undefined) {
    if (registeredBranch !== goal.integrationBranch) {
      throw new Error(`Local completion requires the registered integration branch ${registeredBranch}. The saved integration branch is ${goal.integrationBranch}. Ask the person to confirm restoring the registered destination or choosing a PR completion mode.`);
    }
    return;
  }
  // An older goal's configured approval can be revoked while local completion is preparing the merge.
  const baseBranch = readProjectConfigSource(getProjectConfigPath(cwd)).config.baseBranch
    ?? GlobalConfigManager.readSource(getGlobalConfigPath()).config.baseBranch;
  if (baseBranch !== goal.integrationBranch) {
    throw new Error(`Ask the person to confirm the local destination and set base_branch to ${goal.integrationBranch} in the project or global configuration before completing this goal in local mode.`);
  }
}

async function completeGoalWithoutPullRequest(
  cwd: string, goal: Goal, expectedSha: string, summary: string, mode: 'branch' | 'local',
  signal: AbortSignal | undefined, notifications: GoalNotificationPolicy, humanChecks: string | undefined,
  language: Language, measureWrite: MeasureSaveWrite, pushToOrigin: boolean,
): Promise<GoalIntegrationResult> {
  const store = new GoalStore(cwd);
  const targetBranch = goal.integrationBranch;
  if (mode === 'local') assertApprovedLocalTarget(cwd, store, goal);
  const localTargetSha = mode === 'local' ? await resolveGoalBranchSha(cwd, targetBranch, signal) : undefined;
  const comparisonSha = localTargetSha ?? await resolveBranchComparisonSha(cwd, targetBranch, signal);
  const changeSummary = comparisonSha === undefined
    || (mode === 'branch' && !await hasGoalMergeBase(cwd, comparisonSha, expectedSha, signal))
    ? undefined
    : await readGoalDiffSummary(cwd, comparisonSha, expectedSha, GOAL_DIFF_MAX_FILES, signal);
  const baseCompletion = completionRecord(goal, expectedSha, targetBranch, summary, changeSummary, [], mode);
  const env = await buildSafeGitEnvironment(cwd, { allowGitHooks: false, allowGitFilters: false }, signal);
  const saveCompleted = (targetSha: string, updateTarget?: () => void, onSaved?: () => void): Promise<Goal> => {
    return store.update(goal.id, (current) => {
      signal?.throwIfAborted();
      assertCompletionAllowed(current, goal);
      const checks = humanChecks ?? savedHumanChecksForSha(current, expectedSha);
      const completion = { ...baseCompletion, targetSha, ...(checks === undefined ? {} : { humanChecks: checks }) };
      const body = checks === undefined ? summary : `${summary}\n\n${checks}`;
      const completedBody = mode === 'branch'
        ? `${getLabel('manager.notificationCompletedBranch', language, { branch: goal.branch, sha: expectedSha })}\n\n${body}`
        : body;
      return appendGoalNotification(withdrawPendingGoalQuestions({
        ...current, status: 'completed', completion,
      }, 'Goal was completed', new Date().toISOString()), { kind: 'completed', body: completedBody }, notifications);
    }, onSaved, measureWrite, { signal, verifyTasks: (tasks) => assertNoActiveGoalPrMergeTask(tasks, goal.id), beforePublish: () => {
      if (mode === 'local') assertApprovedLocalTarget(cwd, store, store.getSync(goal.id));
      const currentGoalSha = resolveGoalBranchShaSync(cwd, goal.branch, env);
      if (currentGoalSha !== expectedSha) {
        throw new Error(`Reviewed SHA changed: expected ${expectedSha}, current ${currentGoalSha}. Review the new goal branch tip and resubmit takt_complete_goal.`);
      }
      updateTarget?.();
    } });
  };
  if (localTargetSha === undefined) {
    if (pushToOrigin && await hasGoalOrigin(cwd, signal)) {
      try {
        await pushReviewedGoalBranchToOrigin(cwd, expectedSha, goal.branch, signal);
      } catch (error) {
        signal?.throwIfAborted();
        const detail = safeExternalErrorMessage(error);
        const saved = await store.update(goal.id, (current) => {
          signal?.throwIfAborted();
          // A push failure remains reportable when a human pauses the goal.
          assertCompletionCanRecord(current, goal);
          const logged = appendGoalWorkLog(current, { summary: detail });
          return appendGoalNotification(logged, { kind: 'blocked', severity: 'error', body: detail }, notifications, logged.workLog.at(-1)!.id);
        }, undefined, measureWrite);
        return { status: 'blocked', reason: detail, goal: saved };
      }
    }
    const saved = await saveCompleted(expectedSha);
    return { status: 'completed', sha: expectedSha, completion: saved.completion, goal: saved };
  }
  const result = await mergeGoalShaIntoLocalTarget(cwd, expectedSha, targetBranch, localTargetSha, signal, saveCompleted);
  if (result.status === 'checked_out') {
    throw new Error(`Local completion stopped: the integration branch ${targetBranch} is checked out in a worktree (${result.worktrees.join(', ')}). Close that worktree or move its work, then resubmit.`);
  }
  if (result.status === 'conflict') {
    throw new Error(`Local merge conflict: merging ${expectedSha} into ${targetBranch} conflicts (${result.conflicts.join(', ')}). Resolve the conflict in the integration branch and resubmit.`);
  }
  return { status: 'completed', sha: result.sha, completion: result.saved.completion, goal: result.saved };
}

export async function completeGoal(
  cwd: string, goalId: string, expectedSha: string, summary: string,
  mainMerge: MainMergeMode, signal: AbortSignal | undefined,
  notifications: GoalNotificationPolicy,
  humanChecks: string | undefined, language: Language,
): Promise<GoalIntegrationResult> {
  const store = new GoalStore(cwd);
  const goal = await store.get(goalId);
  if (mainMerge === 'branch' || mainMerge === 'local') {
    return withGoalAgreementLock(cwd, goalId, signal, async (measureWrite) => {
      signal?.throwIfAborted();
      const current = await store.get(goalId);
      assertCompletionAllowed(current, goal);
      if (current.status !== 'completed') {
        await new TaskStore(cwd).save(signal, (tasks) => assertNoActiveGoalPrMergeTask(tasks.read(), goalId));
      }
      await assertReviewedGoalSha(cwd, current.branch, expectedSha, signal);
      if (current.status === 'completed') return { goal: current };
      return completeGoalWithoutPullRequest(cwd, current, expectedSha, summary, mainMerge, signal, notifications, humanChecks, language,
        measureWrite, mainMerge === 'branch');
    }, true);
  }
  if (!isGoalCompletedWithoutPullRequest(goal)) {
    await synchronizeGoalBranch(cwd, goal.branch, signal, undefined, (fastForward) =>
      withGoalAgreementLock(cwd, goalId, signal, async () => {
        assertCompletionUnchanged(await store.get(goalId), goal);
        return fastForward();
      }));
  }
  await assertReviewedGoalSha(cwd, goal.branch, expectedSha, signal);
  if (goal.status === 'completed') return { goal };
  assertCompletionAllowed(goal, goal);
  const targetBranch = goal.integrationBranch;
  const { sha: targetSha } = await resolveCompletionTarget(cwd, goal, signal);
  const included = await isGoalContentIncluded(cwd, expectedSha, targetSha, signal);
  const lockArgs: [] | [true] = included ? [true] : [];
  const outcome = await withGoalAgreementLock(cwd, goalId, signal, async (measureWrite) => {
    signal?.throwIfAborted();
    const current = await store.get(goalId);
    assertCompletionAllowed(current, goal);
    let includedTarget: CompletionTarget | undefined;
    if (included) {
      await assertReviewedGoalSha(cwd, current.branch, expectedSha, signal);
      assertCompletionPullRequestUnchanged(current, goal);
      includedTarget = await resolveCompletionTarget(cwd, current, signal);
      if (!await isGoalContentIncluded(cwd, expectedSha, includedTarget.sha, signal)) {
        throw new Error(completionTargetChanged);
      }
    }
    if (goal.status === 'awaiting_merge' && goal.completion?.goalSha === expectedSha && !included) {
      if (goal.pullRequest !== undefined && await needsRecoveredGoalPrSummary(cwd, goal, {
        ...goal.pullRequest, head: expectedSha, headBranch: goal.branch, baseBranch: targetBranch,
      }, signal)) {
        return { status: goal.status, completion: goal.completion, goal, retryRecoveredSummary: true as const,
          verifiedRepository: undefined, previousSummary: undefined, bodyUpdateDeferred: undefined };
      }
      if (goal.pullRequest === undefined || goal.completion.pendingPullRequestBody !== undefined) {
        const retryHumanChecks = goal.completion.humanChecks ?? humanChecks;
        if (retryHumanChecks === undefined) {
          throw new Error('humanChecks is required to retry PR preparation. Provide humanChecks and call takt_complete_goal again.');
        }
        const retryCompletion = {
          ...goal.completion,
          ...(goal.completion.pendingPullRequestBody === undefined && humanChecks === undefined ? { summary } : {}),
          humanChecks: retryHumanChecks,
        };
        const { pullRequest, verifiedRepository, previousSummary, bodyUpdateDeferred, failure, bodyFailure } = await prepareCompletionPullRequest(
          cwd, goal, retryCompletion, retryHumanChecks, language, signal,
        );
        const recoveredPullRequestBody = retryCompletion.pendingPullRequestBody === undefined ? undefined : pullRequest;
        await store.update(goalId, (current) => {
          signal?.throwIfAborted();
          assertCompletionAllowed(current, goal);
          const completion = { ...retryCompletion, recoveredPullRequestBody,
            pendingPullRequestBody: failure === undefined ? bodyUpdateDeferred : retryCompletion.pendingPullRequestBody };
          const updated = { ...current, completion,
            ...(bodyFailure === undefined && pullRequest !== undefined
              ? { pullRequest: current.pullRequest ?? pullRequest }
              : {}) };
          const saved = recordPullRequestFailure(updated, failure, notifications, language);
          return failure === undefined && pullRequest !== undefined && current.pullRequest === undefined
            ? appendGoalNotification(saved, { kind: 'awaiting_merge', source: 'goal_pr_published', body: completion.summary }, notifications)
            : saved;
        }, undefined, measureWrite, { signal });
        if (failure !== undefined) {
          saveManagerEvent(cwd, { kind: 'pr_failed', goalId, expectedSha, reason: safeExternalErrorMessage(failure) }, measureWrite);
        }
        const current = store.getSync(goalId);
        assertCompletionUnchanged(current, goal);
        return { status: current.status, completion: current.completion, goal: current, verifiedRepository, previousSummary, bodyUpdateDeferred,
          retryRecoveredSummary: recoveredPullRequestBody === undefined ? undefined : true as const,
          ...(bodyFailure === undefined ? {} : { pullRequestBodyError: bodyFailure }) };
      }
    }
    const comparisonSha = await resolveChangeSummaryTargetSha(cwd, goal, includedTarget?.sha ?? targetSha, signal);
    const changeSummary = await readGoalDiffSummary(cwd, comparisonSha, expectedSha, GOAL_DIFF_MAX_FILES, signal);
    const completion = completionRecord(goal, expectedSha, targetBranch, summary, changeSummary, [], mainMerge);
    if (includedTarget !== undefined) {
      const { sha, source } = includedTarget;
      const sourceRef = toLocalBranchRef(goal.branch);
      const targetRef = source === 'local' ? toLocalBranchRef(targetBranch) : toRemoteTrackingBranchRef(targetBranch);
      const env = await buildSafeGitEnvironment(cwd, { allowGitHooks: false, allowGitFilters: false }, signal);
      const saved = await store.update(goalId, (current) => {
        assertCompletionAllowed(current, goal);
        assertCompletionPullRequestUnchanged(current, goal);
        return appendGoalNotification(withdrawPendingGoalQuestions({
          ...current, status: 'completed', completion: { ...completion, targetSha: sha },
        }, 'Goal was completed', new Date().toISOString()), { kind: 'completed', body: summary }, notifications);
      }, undefined, measureWrite, { signal, beforePublish: () => {
        // The commits are already verified. Reading just the refs avoids object lookup during publication.
        assertReviewedSha(expectedSha, readGoalRefShaSync(cwd, sourceRef, env));
        if (readGoalRefShaSync(cwd, targetRef, env) !== sha) throw new Error(completionTargetChanged);
      } });
      return { status: 'merged', sha, completion: saved.completion, goal: saved, verifiedRepository: undefined, previousSummary: undefined,
        bodyUpdateDeferred: undefined, retryRecoveredSummary: undefined };
    }
    const worktrees = await targetWorktrees(cwd, targetBranch, signal);
    const resolvedHumanChecks = humanChecks ?? savedHumanChecksForSha(goal, expectedSha);
    const waiting = {
      ...completionRecord(goal, expectedSha, targetBranch, summary, changeSummary, worktrees, mainMerge),
      ...(resolvedHumanChecks === undefined ? {} : { humanChecks: resolvedHumanChecks }),
      reason: 'Goal PR requires preparation through a PR merge task',
    };
    const { pullRequest, verifiedRepository, previousSummary, bodyUpdateDeferred, failure, bodyFailure } = await prepareCompletionPullRequest(
      cwd, goal, waiting, resolvedHumanChecks, language, signal,
    );
    const saved = await store.update(goalId, (current) => {
      signal?.throwIfAborted();
      assertCompletionAllowed(current, goal);
      const savedPullRequest = bodyFailure !== undefined || (bodyUpdateDeferred && current.pullRequest !== undefined)
        ? current.pullRequest : pullRequest;
      const updated = recordPullRequestFailure({
        ...current, status: 'awaiting_merge', pullRequest: savedPullRequest,
        completion: { ...waiting, pendingPullRequestBody: bodyUpdateDeferred },
      }, failure, notifications, language);
      const changedPublication = failure === undefined && savedPullRequest !== undefined
        && current.pullRequest?.url !== savedPullRequest.url;
      return current.status === 'awaiting_merge' && !changedPublication
        ? updated : appendGoalNotification(updated, {
          kind: 'awaiting_merge', body: summary,
          ...(changedPublication ? { source: 'goal_pr_published' as const } : {}),
        }, notifications);
    }, undefined, measureWrite, { signal });
    if (failure !== undefined) {
      saveManagerEvent(cwd, { kind: 'pr_failed', goalId, expectedSha, reason: safeExternalErrorMessage(failure) }, measureWrite);
    }
    return { status: 'awaiting_merge', completion: saved.completion, goal: saved, verifiedRepository, previousSummary, bodyUpdateDeferred,
      retryRecoveredSummary: undefined,
      ...(bodyFailure === undefined ? {} : { pullRequestBodyError: bodyFailure }) };
  }, ...lockArgs);
  const { verifiedRepository, previousSummary, bodyUpdateDeferred, retryRecoveredSummary, ...result } = outcome;
  const published = result.goal.pullRequest;
  if (bodyUpdateDeferred !== undefined) {
    await saveIntegratedGoalSummary(cwd, result.goal, targetSha, expectedSha, signal, { base: targetSha });
  } else if (retryRecoveredSummary === true && published !== undefined) {
    await refreshObservedGoalPrSummary(cwd, goalId, {
      ...published, head: expectedSha, headBranch: result.goal.branch, baseBranch: targetBranch,
    }, signal ?? new AbortController().signal, () => assertReviewedGoalSha(cwd, result.goal.branch, expectedSha, signal));
  } else if (result.status === 'awaiting_merge' && published !== undefined && !('pullRequestBodyError' in result)) {
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url: published.url, head: expectedSha,
      selection: { number: published.number, repo: verifiedRepository },
      headBranch: result.goal.branch, baseBranch: targetBranch, goal: result.goal, signal,
      ...prSummaryUpdateOptions(previousSummary, published, expectedSha) });
  }
  return { ...result, ...(bodyUpdateDeferred ? { pullRequestBodyUpdateDeferred: true } : {}) };
}

export async function recoverObservedGoalPullRequest(
  cwd: string, goalId: string, observed: PrSummaryObservation, language: Language, signal: AbortSignal,
  authorize: () => Promise<void>, notifications: GoalNotificationPolicy,
): Promise<{ previous: Goal; current: Goal } | undefined> {
  const store = new GoalStore(cwd);
  const matches = (goal: Goal) => goal.status === 'awaiting_merge' && goal.executionStatus !== 'paused'
    && goal.executionStatus !== 'aborted' && goal.completion?.goalSha === observed.head
    && goal.completion.pendingPullRequestBody?.number === observed.number
    && goal.completion.pendingPullRequestBody.url === observed.url && goal.branch === observed.headBranch
    && goal.integrationBranch === observed.baseBranch;
  if (!matches(await store.get(goalId))) return undefined;
  return withGoalAgreementLock(cwd, goalId, signal, async (measureWrite) => {
    signal.throwIfAborted();
    const goal = await store.get(goalId);
    if (!matches(goal)) return undefined;
    const completion = goal.completion!;
    const { pullRequest, failure } = await prepareCompletionPullRequest(
      cwd, goal, completion, completion.humanChecks, language, signal, authorize,
    );
    if (failure !== undefined) throw failure;
    if (pullRequest === undefined) return undefined;
    await authorize();
    const saved = await store.update(goalId, (current) => {
      signal.throwIfAborted();
      assertCompletionAllowed(current, goal);
      if (!matches(current)) throw new Error('Deferred PR body changed before recovery could be saved');
      const updated: Goal = { ...current, pullRequest, completion: {
        ...completion, pendingPullRequestBody: undefined, recoveredPullRequestBody: pullRequest,
      } };
      return current.pullRequest === undefined ? appendGoalNotification(updated, {
        kind: 'awaiting_merge', source: 'goal_pr_published', body: completion.summary,
      }, notifications) : updated;
    }, undefined, measureWrite, { signal });
    return { previous: goal, current: saved };
  });
}

export async function reopenGoal(
  cwd: string, goalId: string, reason: string, signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  const store = new GoalStore(cwd);
  const goal = await store.get(goalId);
  if (goal.status !== 'awaiting_merge' || goal.completion === undefined) throw new Error('Goal is not awaiting a human merge');
  const approvedSha = goal.completion.goalSha;
  const target = await resolveCompletionTarget(cwd, goal, signal);
  if (await isGoalContentIncluded(cwd, approvedSha, target.sha, signal)) {
    throw new Error(includedGoalCompletionGuidance);
  }
  signal?.throwIfAborted();
  const env = await buildSafeGitEnvironment(cwd, { allowGitHooks: false, allowGitFilters: false });
  const saved = await store.update(goalId, (current) => {
    signal?.throwIfAborted();
    if (current.status !== 'awaiting_merge') throw new Error('Goal is not awaiting a human merge');
    if (current.completion?.goalSha !== approvedSha) {
      throw new Error('Approved goal SHA changed during the reopen check. Use takt_check_goal_completion.');
    }
    if (current.integrationBranch !== goal.integrationBranch) {
      throw new Error('Goal integration branch changed during the reopen check. Use takt_check_goal_completion.');
    }
    // 保存ロックを保持したまま、ロック待機中の対象ブランチ更新も確認する。
    const currentTargetSha = target.source === 'local'
      ? resolveGoalBranchShaSync(cwd, current.integrationBranch, env)
      : resolveGoalRemoteBranchShaSync(cwd, current.integrationBranch, env);
    const included = isGoalContentIncludedSync(cwd, approvedSha, currentTargetSha, env);
    signal?.throwIfAborted();
    if (included) {
      throw new Error(includedGoalCompletionGuidance);
    }
    return appendGoalWorkLog({
      ...current, status: 'created', completion: {
        ...current.completion, pendingPullRequestBody: undefined, recoveredPullRequestBody: undefined,
      },
    }, { summary: reason });
  });
  return { goal: saved, workLogEntryId: saved.workLog.at(-1)!.id };
}

export async function updateGoalBranches(
  cwd: string, goalId: string, integrationBranch: string, reason: string, signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  assertValidLocalBranchName(integrationBranch);
  const store = new GoalStore(cwd);
  const goal = await store.get(goalId);
  if (goal.status === 'completed') throw new Error('Goal is already completed. Its saved branches cannot be corrected.');
  signal?.throwIfAborted();
  const saved = await store.update(goalId, (current) => {
    signal?.throwIfAborted();
    if (current.status === 'completed') throw new Error('Goal is already completed. Its saved branches cannot be corrected.');
    if (current.executionStatus === 'paused') throw new Error('Goal is paused. Resume it before continuing work.');
    if (current.executionStatus === 'aborted') throw new Error('Goal is aborted. Work cannot continue for this goal.');
    if (integrationBranch === current.branch) throw new Error('The integration branch must differ from the goal branch.');
    const mergeTaskRunning = new TaskRunner(cwd).listTaskStateItems()
      .some((task) => task.goalId === goalId && task.mergeTask === true && task.status === 'running');
    if (mergeTaskRunning) {
      throw new Error('A PR merge task is running for this goal. Stop it or wait for it to finish before correcting the branches.');
    }
    const completion = current.completion === undefined ? undefined : {
      ...current.completion, targetBranch: integrationBranch,
      pendingPullRequestBody: integrationBranch === current.integrationBranch ? current.completion.pendingPullRequestBody : undefined,
      recoveredPullRequestBody: integrationBranch === current.integrationBranch ? current.completion.recoveredPullRequestBody : undefined,
    };
    return appendGoalWorkLog({ ...current, integrationBranch, ...(completion === undefined ? {} : { completion }) }, { summary: reason });
  });
  return { goal: saved, workLogEntryId: saved.workLog.at(-1)!.id };
}

export async function checkGoalCompletion(
  cwd: string, goalId: string, signal: AbortSignal | undefined, notifications: GoalNotificationPolicy,
): Promise<Record<string, unknown>> {
  const store = new GoalStore(cwd);
  const goal = await store.get(goalId);
  if (goal.status === 'completed' && goal.completion?.mode === 'branch') {
    const targetSha = await resolveBranchComparisonSha(cwd, goal.completion.targetBranch, signal);
    const included = targetSha !== undefined && await isGoalCommitIncluded(cwd, goal.completion.goalSha, targetSha, signal);
    return { included, goal };
  }
  if (goal.status === 'completed') return { included: true, goal };
  signal?.throwIfAborted();
  if (goal.completion === undefined) throw new Error('Goal is not awaiting a human merge');
  assertCompletionAllowed(goal, goal);
  const approvedSha = goal.completion.goalSha;
  const pullRequest = goalPullRequestForStatus(goal);
  const prStatus = await readGoalPullRequestStatus(cwd, goal, signal);
  const mergedPr = prStatus?.status === 'available' && prStatus.pullRequest.state === 'MERGED'
    ? prStatus.pullRequest : undefined;
  if (goal.status === 'created' && mergedPr === undefined) throw new Error('Goal is not awaiting a human merge');
  if ((goal.pullRequest === undefined && prStatus?.status === 'mismatch')
    || (prStatus?.status === 'available' && prStatus.pullRequest.state === 'CLOSED')) {
    const current = store.getSync(goalId);
    assertCompletionUnchanged(current, goal);
    return { included: false, goal: current };
  }
  const mergedSha = mergedPr?.mergeCommit?.oid;
  const targetSha = mergedSha ?? (await resolveCompletionTarget(cwd, goal, signal)).sha;
  const included = mergedSha !== undefined || await isGoalContentIncluded(cwd, approvedSha, targetSha, signal);
  if (!included) {
    const current = store.getSync(goalId);
    assertCompletionUnchanged(current, goal);
    return { included: false, goal: current };
  }
  const saved = await store.update(goalId, (current) => {
    signal?.throwIfAborted();
    assertCompletionAllowed(current, goal);
    const currentPr = goalPullRequestForStatus(current);
    if (mergedPr !== undefined && (current.branch !== goal.branch
      || currentPr?.number !== pullRequest?.number || currentPr?.url !== pullRequest?.url)) {
      throw new Error('Goal PR changed during the completion check. Use takt_check_goal_completion.');
    }
    const completion = { ...current.completion!, targetBranch: current.integrationBranch, targetSha,
      pendingPullRequestBody: undefined, recoveredPullRequestBody: undefined };
    return appendGoalNotification(withdrawPendingGoalQuestions({
      ...current, status: 'completed', completion, ...(mergedPr === undefined ? {} : { pullRequest: currentPr }),
    }, 'Goal was completed', new Date().toISOString()), { kind: 'completed', body: completion.summary }, notifications);
  });
  return { included: true, targetSha, goal: saved };
}
