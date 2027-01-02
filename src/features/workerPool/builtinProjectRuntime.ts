import { PrCiWaitQueue } from './prCiWaitQueue.js';
import { RemoteStepReviews } from './remoteStepReviews.js';
import { TaskRunner } from '../../infra/task/runner.js';
import { TaskStore } from '../../infra/task/store.js';
import { GoalStore } from '../../infra/goals/store.js';
import { toTaskInfo } from '../../infra/task/mapper.js';
import { isGoalPaused } from '../../infra/goals/state.js';
import { resolveManagerConfig } from '../../infra/config/managerConfig.js';
import { invalidateGlobalConfigCache, loadGlobalConfig, resolveConfigValue, resolveWorkflowConfigValues } from '../../infra/config/index.js';
import { acquireProjectExecutionLock, getProjectExecutionOwner, ProjectExecutionAlreadyRunningError,
  type ProjectExecutionLock } from '../../infra/task/project-execution-lock.js';
import { saveManagerEvent } from '../../infra/goals/events.js';
import { publishGoalTaskCompletion, resolveManagerNotificationOptions, sendSavedGoalNotifications } from '../manager/notifications.js';
import { deliverSlackPrState } from '../manager/slackPrFailureDelivery.js';
import { executeRunTaskAndCompleteWithDetails } from '../tasks/execute/runTaskExecution.js';
import { CLAIM_RETRY_INTERVAL_MS, failInterruptedTasksWithGoalEvents } from '../tasks/execute/claimTasks.js';
import { checkQueuedTaskProviders } from '../tasks/execute/providerPreflight.js';
import type { PendingTaskReason, ProjectClaimRetry, ProjectStartResult, ProjectWaitingResult, ProjectWork, WorkerProject } from '../../core/worker-pool/types.js';
import type { TaskInfo, TaskState } from '../../infra/task/types.js';
import { TaskClaimLockAcquisitionError, type TaskClaimResult } from '../../infra/task/taskLifecycleService.js';
import { PrivateFileLockAcquisitionError } from '../../shared/utils/private-file-lock.js';
import { createLogger } from '../../shared/utils/debug.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { terminateManagedProcesses } from '../../shared/utils/spawn.js';
import { prepareSharedServerPoolForForcedShutdown } from '../../infra/opencode/server-pool.js';
import { RemoteTaskLifecycle } from '../../infra/task/remoteTaskLifecycle.js';
import { resumesLocalRun } from '../../infra/task/taskRecordMutations.js';
import { BUILTIN_RESUME_WAITING_REASON } from '../../core/worker-pool/scheduler.js';
import { warn } from '../../shared/ui/index.js';
import { sanitizeTerminalText } from '../../shared/utils/text.js';
import { initGitProvider } from '../../infra/git/index.js';
import type { RemoteProjectRequest, RemoteProjectReply } from '../../core/worker-pool/remoteProtocol.js';
import type { ProjectSummaryRefresh } from '../../core/worker-pool/projectProtocol.js';
import { recoverObservedGoalPullRequest } from '../../infra/goals/integration.js';
import { refreshObservedGoalPrSummary } from '../../infra/pr-summary/service.js';
import { prepareRemoteExecutionInput } from './remoteExecutionInput.js';
import { resolveCurrentManagerAssignment } from '../manager/assignment.js';
import { withManagerGithubAccountAsync } from '../manager/githubAccount.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { getGlobalConfigDir } from '../../infra/config/paths.js';
import { GithubAccountUnavailableError } from '../../infra/github/account-context.js';
import { executionEnvironmentSecrets, withExecutionEnvironmentRefresher } from '../../shared/utils/execution-env.js';
import { TaskExecutionSupersededError } from '../../infra/task/taskExecutionOwnership.js';

const log = createLogger('builtin-worker');
const GITHUB_ACCOUNT_LOOKUP_LIMIT_MS = 10_000;
const PROJECT_REQUEST_REPLY_MARGIN_MS = 5_000;
// On Windows, taskkill and process settlement can each take up to five seconds.
const PROJECT_SUBPROCESS_REPLY_MARGIN_MS = process.platform === 'win32' ? 12_000 : PROJECT_REQUEST_REPLY_MARGIN_MS;

export class BuiltinProjectRuntime implements WorkerProject {
  private readonly ciWait = new PrCiWaitQueue();
  private inspectedCiResumes: readonly string[] = [];
  private readonly runner: TaskRunner;
  private readonly store: TaskStore;
  private config: { concurrency: number; ignoreExceed: boolean } | undefined;
  private readonly active = new Map<Promise<void>, string>();
  private readonly starting = new Set<Promise<unknown>>();
  private readonly controller = new AbortController();
  private lock: ProjectExecutionLock | undefined;
  private closing: Promise<void> | undefined;
  private preparationFailure: unknown;
  private preparationStopRequested = false;
  private claimRetryAt: number | undefined;
  private readonly reviews: RemoteStepReviews;
  private readonly remoteTasks: RemoteTaskLifecycle;
  private readonly builtinResumeWarned = new Set<string>();

  constructor(private readonly cwd: string, private readonly finished: (taskName: string) => void,
    private readonly failed: (error: unknown) => void, private readonly remoteEnabled = false) {
    const onAcquisitionError = (error: unknown): never => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOSPC') {
        throw new TaskClaimLockAcquisitionError(error.message, { cause: error });
      }
      throw error;
    };
    this.runner = new TaskRunner(cwd, { goalTasksOnly: true, onAcquisitionError, isWaitingForCi: this.ciWait.isWaiting });
    this.store = new TaskStore(cwd, onAcquisitionError);
    this.reviews = new RemoteStepReviews(cwd, this.store, this.controller.signal);
    this.remoteTasks = new RemoteTaskLifecycle(cwd, this.store,
      (task, executionId) => prepareRemoteExecutionInput(cwd, task, executionId),
      (push, deadlineAt) => this.pushRemoteClaimBase(push, deadlineAt),
      this.ciWait.isWaiting,
      (task, command) => this.reviews.receive(task, command),
      () => loadGlobalConfig().daemon?.remoteWorker?.excludeRepositories ?? []);
  }

  private resolveConfig(): { concurrency: number; ignoreExceed: boolean } {
    invalidateGlobalConfigCache();
    return this.config = resolveWorkflowConfigValues(this.cwd, ['concurrency', 'ignoreExceed']);
  }

  private refreshConcurrency(): number {
    invalidateGlobalConfigCache();
    return resolveWorkflowConfigValues(this.cwd, ['concurrency']).concurrency;
  }

  private retryPending(): ProjectClaimRetry | undefined {
    return this.claimRetryAt !== undefined && Date.now() < this.claimRetryAt
      ? { kind: 'claim_retry', retryAt: this.claimRetryAt } : undefined;
  }

  private isAcquisitionFailure(error: unknown): boolean {
    return error instanceof TaskClaimLockAcquisitionError
      || error instanceof PrivateFileLockAcquisitionError && error.code === 'ENOSPC';
  }

  private acquisitionFailed(error: unknown): ProjectClaimRetry {
    if (!this.isAcquisitionFailure(error)) throw error;
    return this.scheduleClaimRetry();
  }

  private scheduleClaimRetry(): ProjectClaimRetry {
    this.claimRetryAt = Date.now() + CLAIM_RETRY_INTERVAL_MS;
    return { kind: 'claim_retry', retryAt: this.claimRetryAt };
  }

  async inspect(): Promise<ProjectWork | ProjectClaimRetry> {
    if (this.controller.signal.aborted) throw new Error('Builtin worker is closing');
    const retry = this.retryPending();
    if (retry !== undefined) return retry;
    try {
      failInterruptedTasksWithGoalEvents(this.runner, this.cwd);
      const autoRun = resolveManagerConfig(this.cwd).autoRun;
      const owner = getProjectExecutionOwner(this.cwd);
      const available = autoRun && this.preparationFailure === undefined
        && (owner === undefined || owner.pid === process.pid);
      const records = this.store.read().tasks;
      this.ciWait.reconcile(records);
      const tasks = records.filter((task) => {
        if (!available || task.status !== 'pending' || task.goal_id === undefined || task.deletion !== undefined) return false;
        try {
          const goal = new GoalStore(this.cwd).getSync(task.goal_id);
          if (isGoalPaused(goal) || goal.executionStatus === 'aborted') return false;
          return true;
        } catch (error) {
          log.error('Cannot inspect pending goal task', { taskName: task.name, error: sanitizeSensitiveText(getErrorMessage(error)) });
          return false;
        }
      });
      const { ciWaiting, ready } = this.ciWait.snapshot();
      if (this.config === undefined || (tasks.length > 0 && this.active.size === 0 && this.starting.size === 0)) {
        this.resolveConfig();
      } else if (tasks.length > 0 || ready.length > 0) {
        this.config.concurrency = this.refreshConcurrency();
      }
      const origin = this.remoteEnabled ? await this.remoteTasks.origin() : undefined;
      const remoteRecords = this.remoteEnabled ? this.remoteTasks.records() : [];
      if (remoteRecords.some((record) => record.status === 'running') && this.lock === undefined
        && (owner === undefined || owner.pid === process.pid)) {
        this.lock = acquireProjectExecutionLock(this.cwd, 'run');
        this.lock.updateState('running');
      }
      this.inspectedCiResumes = ready;
      return { concurrency: this.config!.concurrency, available: available || ready.length > 0,
        ...(ciWaiting.length === 0 ? {} : { ciWaiting }),
        ...(remoteRecords.length === 0 ? {} : { remoteRecords }),
        tasks: [...ready.map(taskName => ({ taskName, mergeTask: true })),
          ...tasks.map((task) => ({ taskName: task.name, mergeTask: task.merge_task === true,
          ...(resumesLocalRun(task) ? { builtinOnly: true } : {}),
          ...(task.remote_assignment === undefined ? {} : { remoteOnly: true,
            ...(task.remote_assignment.retryReservation ? { retryWorker: task.remote_assignment.workerName,
              retryReady: task.remote_assignment.retryReady === true } : {}) }),
          ...(origin === undefined ? {} : { origin }) }))],
      };
    } catch (error) { return this.acquisitionFailed(error); }
  }

  async setWaitingReasons(reasons: readonly PendingTaskReason[]): Promise<ProjectWaitingResult> {
    const retry = this.retryPending();
    if (retry !== undefined) return retry;
    try {
      for (const { taskName, reason } of reasons) {
        this.runner.setPendingWaitingReason([taskName], reason);
        if (reason === BUILTIN_RESUME_WAITING_REASON) {
          if (!this.builtinResumeWarned.has(taskName)) {
            this.builtinResumeWarned.add(taskName);
            warn(`Goal task ${sanitizeTerminalText(taskName)} waits for the builtin worker: it resumes a run saved on the daemon machine, and the builtin worker concurrency is 0. Set daemon.builtin_worker.concurrency above 0 to run it.`);
            log.warn('Goal task waits for the builtin worker to resume a local run', { taskName });
          }
        } else {
          this.builtinResumeWarned.delete(taskName);
        }
      }
      return { kind: 'updated' };
    } catch (error) { return this.acquisitionFailed(error); }
  }

  remote(request: RemoteProjectRequest, deadlineAt?: number): Promise<RemoteProjectReply> {
    const operation = this.requestRemote(request, deadlineAt);
    return request.kind === 'claim' ? this.trackPreparation(operation) : operation;
  }

  private async requestRemote(request: RemoteProjectRequest, deadlineAt: number | undefined): Promise<RemoteProjectReply> {
    if (!this.remoteEnabled || this.controller.signal.aborted) throw new Error('Remote worker project is unavailable');
    if (request.kind === 'claim') {
      if (!resolveManagerConfig(this.cwd).autoRun) return { kind: 'claim', assignment: null };
    }
    if (request.kind !== 'fail') {
      if (this.lock === undefined) {
        try { this.lock = acquireProjectExecutionLock(this.cwd, 'run'); this.lock.updateState('running'); }
        catch (error) {
          if (error instanceof ProjectExecutionAlreadyRunningError) return request.kind === 'claim'
            ? { kind: 'claim', assignment: null } : { kind: 'updated', record: null };
          throw error;
        }
      }
    }
    try {
      const result = await this.remoteTasks.request(request, () => this.refreshConcurrency(), deadlineAt);
      if (result.kind === 'updated' && result.record && result.record.status !== 'running') {
        this.reviews.remove(result.record.assignment.executionId);
      }
      if (result.kind === 'unreadable') {
        this.saveCompletion(this.runner.failUnreadableGoalTask(result.taskName));
        return { kind: 'claim', assignment: null };
      }
      return result;
    } finally { this.releaseIdleLock(); }
  }

  start(taskName: string, workerName: string, deadlineAt?: number): Promise<ProjectStartResult> {
    return this.trackPreparation(this.startTask(taskName, workerName, deadlineAt));
  }

  async refreshPrSummary(observation: ProjectSummaryRefresh, deadlineAt: number): Promise<void> {
    this.controller.signal.throwIfAborted();
    const operationDeadline = deadlineAt - PROJECT_SUBPROCESS_REPLY_MARGIN_MS;
    const remaining = operationDeadline - Date.now();
    if (remaining <= 0) throw new Error('PR summary refresh deadline expired');
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(remaining)]);
    const directory = getGlobalConfigDir();
    const authorize = () => this.assertSummaryManager(directory, observation.managerId);
    await this.trackPreparation(this.withAssignedGithubAccount(async () => {
      const { policy, webhookUrl } = resolveManagerNotificationOptions(this.cwd);
      const recovered = await recoverObservedGoalPullRequest(this.cwd, observation.goalId, observation,
        resolveConfigValue(this.cwd, 'language'), signal, authorize, policy);
      if (recovered !== undefined && webhookUrl !== undefined) {
        signal.throwIfAborted();
        await authorize();
        if (recovered.previous.pullRequest === undefined) {
          await sendSavedGoalNotifications(this.cwd, recovered.previous, recovered.current, webhookUrl, false, signal);
        } else if (recovered.current.notifications?.some((notice) => notice.prFailure !== undefined)) {
          await deliverSlackPrState(this.cwd, observation.goalId, webhookUrl, null, signal);
        }
      }
      await refreshObservedGoalPrSummary(this.cwd, observation.goalId, observation, signal, authorize);
    }, operationDeadline, signal, observation.managerId));
  }

  private trackPreparation<T>(operation: Promise<T>): Promise<T> {
    const tracked = operation.finally(() => {
      this.starting.delete(tracked);
      this.releaseIdleLock();
    });
    this.starting.add(tracked);
    return tracked;
  }

  private preparationFailed(error: unknown): ProjectStartResult {
    const message = sanitizeSensitiveText(getErrorMessage(error));
    this.preparationFailure = executionEnvironmentSecrets().length === 0 ? error : new Error(message);
    return { kind: 'preparation_failed', message };
  }

  private saveCompletion(task: TaskState | undefined): void {
    if (task?.goalId !== undefined && task.status === 'failed' && task.completion !== undefined && task.runSlug !== undefined) {
      saveManagerEvent(this.cwd, { kind: 'completion', goalId: task.goalId, taskName: task.name,
        runSlug: task.runSlug, result: task.completion });
    }
  }

  private async currentManagerId(directory: string): Promise<string> {
    const assignment = await resolveCurrentManagerAssignment({ kind: 'repository', repositoryDirectory: this.cwd }, directory);
    return conversationId(assignment);
  }

  private async assertSummaryManager(directory: string, managerId: string): Promise<void> {
    if (await this.currentManagerId(directory) !== managerId) throw new Error('Manager assignment changed before PR summary refresh');
    if (await new DirectorManagerStateStore(directory).isFired(managerId)) throw new Error('Manager was removed before PR summary refresh');
  }

  private async withAssignedGithubAccount<T>(action: () => Promise<T>, latestLookupAt: number | undefined,
    operationSignal?: AbortSignal, expectedManagerId?: string): Promise<T> {
    const signal = operationSignal === undefined ? this.controller.signal : AbortSignal.any([this.controller.signal, operationSignal]);
    signal.throwIfAborted();
    const directory = getGlobalConfigDir();
    if (expectedManagerId !== undefined) await this.assertSummaryManager(directory, expectedManagerId);
    const managerId = expectedManagerId ?? await this.currentManagerId(directory);
    const lookupLimit = Date.now() + GITHUB_ACCOUNT_LOOKUP_LIMIT_MS;
    const lookupDeadline = latestLookupAt === undefined ? lookupLimit : Math.min(lookupLimit, latestLookupAt);
    return withManagerGithubAccountAsync(directory, managerId, action, signal, lookupDeadline);
  }

  private async pushRemoteClaimBase(push: (signal: AbortSignal) => Promise<void>, deadlineAt: number | undefined): Promise<void> {
    const shutdown = this.controller.signal;
    if (deadlineAt === undefined) return this.withAssignedGithubAccount(() => push(shutdown), undefined);

    const pushDeadlineAt = deadlineAt - PROJECT_SUBPROCESS_REPLY_MARGIN_MS;
    const remaining = pushDeadlineAt - Date.now();
    const failure = new Error('Remote claim base push timed out');
    if (remaining <= 0) throw failure;

    const timeout = new AbortController();
    const signal = AbortSignal.any([shutdown, timeout.signal]);
    const checkDeadline = (): void => {
      if (Date.now() >= pushDeadlineAt) timeout.abort(failure);
      signal.throwIfAborted();
    };
    const timer = setTimeout(() => timeout.abort(failure), remaining).unref();
    try {
      await this.withAssignedGithubAccount(async () => {
        checkDeadline();
        await push(signal);
        checkDeadline();
      }, pushDeadlineAt);
    } finally {
      clearTimeout(timer);
    }
  }

  private async startTask(taskName: string, workerName: string, deadlineAt: number | undefined): Promise<ProjectStartResult> {
    if (this.controller.signal.aborted) return { kind: 'declined' };
    // A resume selected before a completion notification cannot claim a newly queued retry.
    if (this.inspectedCiResumes.includes(taskName) || this.ciWait.has(taskName)) {
      try {
        return this.ciWait.resume(taskName, this.store.read().tasks, this.refreshConcurrency())
          ? { kind: 'started' } : { kind: 'declined' };
      } catch (error) { return this.acquisitionFailed(error); }
    }
    if (!resolveManagerConfig(this.cwd).autoRun) return { kind: 'declined' };
    if (this.preparationFailure !== undefined) return this.preparationFailed(this.preparationFailure);
    const retry = this.retryPending();
    if (retry !== undefined) return retry;
    this.config ??= this.resolveConfig();
    // Select the git provider from this project's configuration before executing, as the remote
    // task process does; the builtin worker has no CLI initialization that reads it.
    initGitProvider(this.cwd);
    if (this.lock === undefined) {
      try { this.lock = acquireProjectExecutionLock(this.cwd, 'run'); this.lock.updateState('running'); }
      catch (error) { if (error instanceof ProjectExecutionAlreadyRunningError) return { kind: 'declined' }; throw error; }
    }
    try {
      let record;
      try { record = this.store.read().tasks.find((task) => task.name === taskName && task.status === 'pending'); }
      catch (error) { return this.acquisitionFailed(error); }
      if (record === undefined || record.goal_id === undefined || record.deletion !== undefined || record.remote_assignment !== undefined) return { kind: 'declined' };
      let pending: TaskInfo;
      try { pending = toTaskInfo(this.cwd, this.runner.getTasksFilePath(), record); }
      catch {
        let failed;
        try { failed = this.runner.failUnreadableGoalTask(taskName); }
        catch (error) { return this.acquisitionFailed(error); }
        this.saveCompletion(failed);
        return { kind: 'declined' };
      }
      const goalId = record.goal_id;
      const latestLookupAt = deadlineAt === undefined ? undefined : deadlineAt - PROJECT_REQUEST_REPLY_MARGIN_MS;
      try {
        return await this.withAssignedGithubAccount(() => this.startAssignedTask(taskName, workerName, pending, goalId), latestLookupAt);
      } catch (error) {
        if (this.controller.signal.aborted) return { kind: 'declined' };
        if (!(error instanceof GithubAccountUnavailableError)) throw error;
        return this.preparationFailed(error);
      }
    } finally { this.releaseIdleLock(); }
  }

  private async startAssignedTask(taskName: string, workerName: string, pending: TaskInfo, goalId: string): Promise<ProjectStartResult> {
    try { await checkQueuedTaskProviders(this.cwd, pending, {}, undefined, this.controller.signal); }
    catch (error) {
      if (this.controller.signal.aborted) return { kind: 'declined' };
      return this.preparationFailed(error);
    }
    if (this.controller.signal.aborted) return { kind: 'declined' };
    let claim: TaskClaimResult;
    const { ignoreExceed } = this.config!;
    try { claim = this.runner.claimTask(taskName, workerName, () => this.refreshConcurrency()); this.claimRetryAt = undefined; }
    catch (error) {
      if (this.isAcquisitionFailure(error)) return this.acquisitionFailed(error);
      return this.preparationFailed(error);
    }
    if (claim.kind !== 'claimed') {
      if (claim.kind === 'failed') this.saveCompletion(claim.task);
      return { kind: 'declined' };
    }
    const task = claim.task;
    const ciSlot = task.data?.merge_task && task.executionId ? this.ciWait.slot(taskName, task.executionId) : undefined;
    const abortSignal = ciSlot ? AbortSignal.any([this.controller.signal, ciSlot.signal]) : this.controller.signal;
    let settled = false;
    const execution = withExecutionEnvironmentRefresher(
      (action, signal) => this.withAssignedGithubAccount(action, undefined, signal),
      () => executeRunTaskAndCompleteWithDetails(task, this.runner, this.cwd, undefined,
        { abortSignal, outputMode: 'silent', ...(ciSlot ? { ciSlot } : {}) },
        ignoreExceed ? { ignoreIterationLimit: true } : undefined),
    ).then((result) => {
        ciSlot?.signal.throwIfAborted();
        if (result.completion === undefined || result.runSlug === undefined) throw new Error('Goal task result was not saved');
        void publishGoalTaskCompletion(this.cwd, this.runner, task, goalId, result.runSlug, result.completion, this.controller.signal);
        settled = true;
      })
      .catch((error: unknown) => {
        if (!(error instanceof TaskExecutionSupersededError)) throw error;
        settled = true;
      })
      .finally(() => {
        if (!settled) this.controller.abort();
        if (task.executionId) this.ciWait.finish(taskName, task.executionId);
        this.active.delete(execution);
        this.releaseIdleLock();
        if (settled && ![...this.active.values()].includes(taskName)) this.finished(taskName);
      })
      .catch((error: unknown) => {
        const safe = executionEnvironmentSecrets().length === 0 ? error : new Error(sanitizeSensitiveText(getErrorMessage(error)));
        log.error('Builtin task execution failed', { taskName, error: sanitizeSensitiveText(getErrorMessage(safe)) });
        this.controller.abort(safe);
        this.failed(safe);
        throw safe;
      });
    this.active.set(execution, taskName);
    // The child entry handles fatal errors; retain the rejection for shutdown without an unhandled rejection.
    void execution.catch(() => {});
    return { kind: 'started' };
  }

  private releaseIdleLock(): void {
    if (this.controller.signal.aborted || this.closing !== undefined || this.active.size !== 0 || this.starting.size !== 0) return;
    if (this.remoteEnabled && this.remoteTasks.records().some((record) => record.status === 'running')) return;
    if (this.preparationFailure !== undefined) {
      if (!this.preparationStopRequested) {
        this.preparationStopRequested = true;
        setImmediate(() => { if (this.closing === undefined) this.failed(this.preparationFailure); });
      }
    } else this.releaseLock();
  }

  private releaseLock(): void {
    const lock = this.lock;
    this.lock = undefined;
    lock?.release();
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      this.controller.abort();
      const errors: unknown[] = [];
      try { this.lock?.updateState('stopping'); } catch (error) { errors.push(error); }
      const cleanup = Promise.allSettled([terminateManagedProcesses(), prepareSharedServerPoolForForcedShutdown()]);
      await Promise.allSettled([...this.starting]);
      const results = [...await Promise.allSettled([...this.active.keys()]), ...await cleanup];
      try { this.releaseLock(); } catch (error) { errors.push(error); }
      errors.push(...results.flatMap((result) => result.status === 'rejected' ? [result.reason as unknown] : []));
      if (errors.length > 0) throw new AggregateError(errors, 'Builtin worker shutdown failed');
    })();
  }
}
