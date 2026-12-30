import { beforeEach, expect, it, vi } from 'vitest';
import { TaskDispatcher } from '../features/daemon/taskDispatcher.js';
import { BuiltinWorkerAdapter } from '../infra/worker-pool/builtinWorkerAdapter.js';
import { BuiltinProjectRuntime } from '../features/workerPool/builtinProjectRuntime.js';
import { toTaskInfo, toTaskState } from '../infra/task/mapper.js';
import { GoalSchema } from '../infra/goals/schema.js';
import { deferred } from './helpers/controlledDaemon.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { PrivateFileLockAcquisitionError } from '../shared/utils/private-file-lock.js';
import { ProjectExecutionAlreadyRunningError } from '../infra/task/project-execution-lock.js';
import { withManagerGithubAccountAsync } from '../features/manager/githubAccount.js';
import { GithubAccountUnavailableError } from '../infra/github/account-context.js';
import { executionEnvironment, withExecutionEnvironment, withRefreshedExecutionEnvironment } from '../shared/utils/execution-env.js';
import { TaskExecutionSupersededError } from '../infra/task/taskExecutionOwnership.js';

const doubles = vi.hoisted(() => ({
  records: vi.fn(), claim: vi.fn(), recheck: vi.fn(), waiting: vi.fn(), goal: vi.fn(), config: vi.fn(),
  owner: vi.fn(), acquire: vi.fn(), release: vi.fn(), state: vi.fn(), preflight: vi.fn(), execute: vi.fn(), event: vi.fn(),
  terminate: vi.fn(), cleanup: vi.fn(),
  workflowConfig: vi.fn(), remoteOrigin: vi.fn(), remoteRecords: vi.fn(), remoteRequest: vi.fn(),
}));
vi.mock('../infra/task/remoteTaskLifecycle.js', () => ({ RemoteTaskLifecycle: class {
  origin = doubles.remoteOrigin; records = doubles.remoteRecords; request = doubles.remoteRequest;
} }));
vi.mock('../infra/task/runner.js', () => ({ TaskRunner: class {
  claimTask = doubles.claim;
  failUnreadableGoalTask = doubles.recheck;
  setPendingWaitingReason = doubles.waiting;
  getTasksFilePath() { return '/project/.takt/tasks.yaml'; }
} }));
vi.mock('../infra/task/store.js', () => ({ TaskStore: class { read() { return { tasks: doubles.records() }; } } }));
vi.mock('../infra/goals/store.js', () => ({ GoalStore: class { getSync = doubles.goal; } }));
vi.mock('../infra/config/index.js', () => ({ invalidateGlobalConfigCache: vi.fn(), resolveWorkflowConfigValues: doubles.workflowConfig }));
vi.mock('../infra/config/managerConfig.js', () => ({ resolveManagerConfig: doubles.config }));
vi.mock('../features/manager/githubAccount.js', () => ({ withManagerGithubAccountAsync: vi.fn() }));
vi.mock('../infra/config/global/workspaceRegistry.js', async (original) => ({
  ...await original<typeof import('../infra/config/global/workspaceRegistry.js')>(),
  findWorkspaceForRepository: async () => undefined,
}));
vi.mock('../infra/task/project-execution-lock.js', () => ({ acquireProjectExecutionLock: doubles.acquire,
  getProjectExecutionOwner: doubles.owner, ProjectExecutionAlreadyRunningError: class extends Error {},
}));
vi.mock('../features/tasks/execute/claimTasks.js', () => ({ CLAIM_RETRY_INTERVAL_MS: 5000, failInterruptedTasksWithGoalEvents: vi.fn() }));
vi.mock('../features/tasks/execute/providerPreflight.js', () => ({ checkQueuedTaskProviders: doubles.preflight }));
vi.mock('../features/tasks/execute/runTaskExecution.js', () => ({ executeRunTaskAndCompleteWithDetails: doubles.execute }));
vi.mock('../infra/goals/events.js', () => ({ saveManagerEvent: doubles.event }));
vi.mock('../shared/utils/spawn.js', async (original) => ({
  ...await original<typeof import('../shared/utils/spawn.js')>(), terminateManagedProcesses: doubles.terminate,
}));
vi.mock('../infra/opencode/server-pool.js', async (original) => ({
  ...await original<typeof import('../infra/opencode/server-pool.js')>(), prepareSharedServerPoolForForcedShutdown: doubles.cleanup,
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(withManagerGithubAccountAsync).mockImplementation(async (_directory, _managerId, action) => action());
  doubles.preflight.mockResolvedValue(undefined);
  doubles.terminate.mockResolvedValue(undefined);
  doubles.cleanup.mockResolvedValue(undefined);
  doubles.config.mockReturnValue({ autoRun: true });
  doubles.workflowConfig.mockReturnValue({ concurrency: 3, ignoreExceed: false });
  doubles.goal.mockReturnValue(GoalSchema.parse(goalRecord()));
  doubles.records.mockReturnValue([{ name: 'a', status: 'pending', content: 'work', goal_id: goalRecord().id,
    created_at: new Date().toISOString(), started_at: null, completed_at: null, worktree: false }]);
  doubles.acquire.mockReturnValue({ release: doubles.release, updateState: doubles.state });
  doubles.remoteOrigin.mockResolvedValue('https://example.test/repo.git');
  doubles.remoteRecords.mockReturnValue([]);
});

it('reports eligible tasks without claiming them and preserves project concurrency', async () => {
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), vi.fn());
  try {
    expect(await runtime.inspect()).toEqual({ concurrency: 3, available: true,
      tasks: [{ taskName: 'a', mergeTask: false }] });
    expect(doubles.claim).not.toHaveBeenCalled();
    expect(doubles.waiting).not.toHaveBeenCalled();
    await runtime.setWaitingReasons([{ taskName: 'a', reason: 'waiting' }]);
    expect(doubles.waiting).toHaveBeenCalledExactlyOnceWith(['a'], 'waiting');
    doubles.owner.mockReturnValue({ pid: process.pid + 1 });
    expect(await runtime.inspect()).toMatchObject({ available: false });
    doubles.config.mockReturnValue({ autoRun: false });
    expect(await runtime.inspect()).toEqual({ concurrency: 3, available: false, tasks: [] });
  } finally { await runtime.close(); }
});

it('refreshes the project limit while a task is still executing', async () => {
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), vi.fn());
  const [pending] = doubles.records();
  const claimed = toTaskInfo('/project', '/project/.takt/tasks.yaml', {
    ...pending, status: 'running', execution_id: 'execution-a',
  });
  const result = deferred<{ runSlug: string; completion: { success: boolean; interrupted: boolean } }>();
  doubles.claim.mockReturnValueOnce({ kind: 'claimed', task: claimed }).mockReturnValueOnce({ kind: 'declined' });
  doubles.execute.mockReturnValue(result.promise);
  try {
    expect(await runtime.inspect()).toMatchObject({ concurrency: 3 });
    expect(await runtime.start('a', 'builtin')).toEqual({ kind: 'started' });
    doubles.records.mockReturnValue([{ ...pending, name: 'b' }]);
    doubles.workflowConfig.mockReturnValue({ concurrency: 1, ignoreExceed: false });
    expect(await runtime.inspect()).toMatchObject({ concurrency: 1 });
    expect(await runtime.start('b', 'builtin')).toEqual({ kind: 'declined' });
    expect(doubles.claim).toHaveBeenLastCalledWith('b', 'builtin', expect.any(Function));
    expect(doubles.claim.mock.lastCall?.[2]()).toBe(1);
    expect(doubles.execute).toHaveBeenCalledOnce();
    const executionOptions = doubles.execute.mock.calls[0]?.[4];
    expect(executionOptions.abortSignal.aborted).toBe(false);
  } finally {
    result.resolve({ runSlug: 'run-a', completion: { success: true, interrupted: false } });
    await runtime.close();
  }
});

it('uses the project lock for a remote claim without preparing a provider or executing a local workflow', async () => {
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), vi.fn(), true);
  const request = { kind: 'claim' as const, taskName: 'a', workerId: 'w1', registrationGeneration: 'generation',
    requestId: 'r1', leaseExpiresAt: 60_000 };
  doubles.remoteRequest.mockResolvedValue({ kind: 'claim', assignment: null });
  try {
    expect(await runtime.remote(request)).toEqual({ kind: 'claim', assignment: null });
    expect(doubles.acquire).toHaveBeenCalledExactlyOnceWith('/project', 'run');
    expect(doubles.remoteRequest).toHaveBeenCalledExactlyOnceWith(request, expect.any(Function), undefined);
    const resolveConcurrency = doubles.remoteRequest.mock.calls[0]![1] as () => number;
    expect(resolveConcurrency()).toBe(3);
    expect(doubles.preflight).not.toHaveBeenCalled();
    expect(doubles.execute).not.toHaveBeenCalled();
    expect(doubles.release).toHaveBeenCalledOnce();
  } finally { await runtime.close(); }
});

it.each(['renew', 'finish'] as const)('refuses remote %s when another manual owner holds the project lock', async (kind) => {
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), vi.fn(), true);
  const assignment = { projectId: '/project', taskName: 'a', workerId: 'w1', registrationGeneration: 'generation',
    executionId: 'execution', assignmentGeneration: 1 };
  const owner = { ownerId: 'manual', pid: process.pid + 1, processIdentity: { startTime: 'start' }, kind: 'watch' as const, state: 'running' as const };
  doubles.acquire.mockImplementation(() => { throw new ProjectExecutionAlreadyRunningError(owner); });
  try {
    expect(await runtime.remote({ kind, assignment, now: 1, leaseExpiresAt: 60_001, success: true }))
      .toEqual({ kind: 'updated', record: null });
    expect(doubles.remoteRequest).not.toHaveBeenCalled();
    doubles.remoteRequest.mockResolvedValue({ kind: 'updated', record: null });
    expect(await runtime.remote({ kind: 'fail', assignment, reason: 'Connection lost' })).toEqual({ kind: 'updated', record: null });
    expect(doubles.remoteRequest).toHaveBeenCalledOnce();
  } finally { await runtime.close(); }
});

it('rechecks unreadable remote input after the claim and publishes the saved terminal result', async () => {
  const record = doubles.records()[0];
  const saved = toTaskState('/project/.takt/tasks.yaml', { ...record, status: 'failed', run_slug: 'setup-remote',
    completion: { success: false, interrupted: false, workflowResult: 'error' } });
  doubles.remoteRequest.mockResolvedValue({ kind: 'unreadable', taskName: 'a' });
  doubles.recheck.mockReturnValue(saved);
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), vi.fn(), true);
  try {
    const claim = { kind: 'claim' as const, taskName: 'a', workerId: 'w1', registrationGeneration: 'generation', requestId: 'r1', leaseExpiresAt: 60_000 };
    expect(await runtime.remote(claim)).toEqual({ kind: 'claim', assignment: null });
    expect(doubles.recheck).toHaveBeenCalledExactlyOnceWith('a');
    expect(doubles.event).toHaveBeenCalledExactlyOnceWith('/project', { kind: 'completion', goalId: saved.goalId,
      taskName: saved.name, runSlug: saved.runSlug, result: saved.completion });
    const failure = new Error('Cannot notify manager');
    doubles.event.mockImplementation(() => { throw failure; });
    await expect(runtime.remote(claim)).rejects.toBe(failure);
    doubles.recheck.mockClear(); doubles.remoteRequest.mockRejectedValueOnce(new Error('Git or storage failed'));
    await expect(runtime.remote(claim)).rejects.toThrow('Git or storage failed');
    expect(doubles.recheck).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('leaves the task retryable and reports a preparation failure when the assigned account is unavailable', async () => {
  const failure = new GithubAccountUnavailableError('missing-account');
  vi.mocked(withManagerGithubAccountAsync).mockRejectedValueOnce(failure);
  const failed = vi.fn();
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), failed);
  try {
    expect(await runtime.start('a', 'builtin')).toMatchObject({ kind: 'preparation_failed', message: expect.stringContaining('missing-account') });
    expect(doubles.execute).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(failed).toHaveBeenCalledExactlyOnceWith(failure));
    expect(await runtime.inspect()).toMatchObject({ available: false });
    expect(doubles.event).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('declines a task when shutdown interrupts the assigned account lookup', async () => {
  const lookupStarted = deferred<void>();
  vi.mocked(withManagerGithubAccountAsync).mockImplementationOnce(async (_directory, _managerId, _action, signal) => {
    lookupStarted.resolve();
    return new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const failed = vi.fn();
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), failed);
  const starting = runtime.start('a', 'builtin');
  try {
    await lookupStarted.promise;
    const closing = runtime.close();
    await expect(starting).resolves.toEqual({ kind: 'declined' });
    await closing;
    expect(doubles.claim).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect(doubles.release).toHaveBeenCalledOnce();
  } finally { await runtime.close(); }
});

it('redacts provider preparation errors before the failure callback leaves the account scope', async () => {
  const token = 'fixture-preparation-private-value';
  const failure = Object.assign(new Error(`Preparation failed: ${token}`), { stdout: token, cause: new Error(token) });
  doubles.preflight.mockRejectedValue(failure);
  vi.mocked(withManagerGithubAccountAsync).mockImplementation(async (_directory, _managerId, action) =>
    withExecutionEnvironment({ GH_TOKEN: token }, action));
  const failed = vi.fn<(error: unknown) => void>();
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), failed);
  try {
    expect(await runtime.start('a', 'builtin')).toEqual({ kind: 'preparation_failed', message: 'Preparation failed: [REDACTED]' });
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
    const reported = failed.mock.calls[0]![0] as Error;
    expect(reported).toBeInstanceOf(Error);
    expect(reported.message).toBe('Preparation failed: [REDACTED]');
    expect(reported).not.toHaveProperty('cause'); expect(reported).not.toHaveProperty('stdout');
    expect(reported.stack).not.toContain(token);
    expect(doubles.execute).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('scopes runtime account refresh to each claimed task and uses its current assignment', async () => {
  const claimed = toTaskInfo('/project', '/project/.takt/tasks.yaml', {
    ...doubles.records()[0], status: 'running', execution_id: 'execution-a',
  });
  doubles.claim.mockReturnValue({ kind: 'claimed', task: claimed });
  const finished = vi.fn();
  const values: Array<string | undefined> = [];
  let selected: string | undefined = 'fixture-first-account';
  vi.mocked(withManagerGithubAccountAsync).mockImplementation(async (_directory, _managerId, action) =>
    withExecutionEnvironment(selected === undefined ? {} : { GH_TOKEN: selected }, action));
  doubles.execute.mockImplementation(async () => {
    values.push(executionEnvironment({}).GH_TOKEN);
    for (const assignment of ['fixture-first-account', 'fixture-next-account', undefined]) {
      selected = assignment;
      values.push(await withRefreshedExecutionEnvironment(async () => executionEnvironment({}).GH_TOKEN));
    }
    values.push(executionEnvironment({}).GH_TOKEN);
    return { runSlug: 'run-a', completion: { success: true, interrupted: false } };
  });
  const runtime = new BuiltinProjectRuntime('/project', finished, vi.fn());
  try {
    expect(await runtime.start('a', 'builtin')).toEqual({ kind: 'started' });
    await vi.waitFor(() => expect(finished).toHaveBeenCalledWith('a'));
    expect(values).toEqual(['fixture-first-account', 'fixture-first-account', 'fixture-next-account', undefined, 'fixture-first-account']);
    expect(withManagerGithubAccountAsync).toHaveBeenCalledTimes(4);
    expect(await withRefreshedExecutionEnvironment(async () => executionEnvironment({}).GH_TOKEN)).toBeUndefined();
  } finally { await runtime.close(); }
});

it('passes only a confirmed assignment to execution and saves completion before releasing it', async () => {
  const finished = vi.fn();
  const runtime = new BuiltinProjectRuntime('/project', finished, vi.fn());
  const claimed = toTaskInfo('/project', '/project/.takt/tasks.yaml', {
    ...doubles.records()[0], status: 'running', execution_id: 'execution-a',
  });
  doubles.claim.mockReturnValue({ kind: 'claimed', task: claimed });
  const result = deferred<{ runSlug: string; completion: { success: boolean; interrupted: boolean } }>();
  doubles.execute.mockReturnValue(result.promise);
  expect(await runtime.start('a', 'builtin')).toEqual({ kind: 'started' });
  expect(doubles.claim).toHaveBeenCalledExactlyOnceWith('a', 'builtin', expect.any(Function));
  expect(doubles.claim.mock.lastCall?.[2]()).toBe(3);
  expect(doubles.execute).toHaveBeenCalledWith(claimed, expect.anything(), '/project', undefined,
    { abortSignal: expect.any(AbortSignal), outputMode: 'silent' }, undefined);
  expect(doubles.release).not.toHaveBeenCalled();
  result.resolve({ runSlug: 'run-a', completion: { success: true, interrupted: false } });
  await vi.waitFor(() => expect(finished).toHaveBeenCalledExactlyOnceWith('a'));
  expect(doubles.event.mock.invocationCallOrder[0]).toBeLessThan(finished.mock.invocationCallOrder[0]!);
  expect(doubles.release).toHaveBeenCalledOnce();
  await runtime.close();
  expect(doubles.terminate).toHaveBeenCalledOnce();
  expect(doubles.cleanup).toHaveBeenCalledOnce();
});

it.each(['recheck', 'claim'] as const)('propagates %s completion notification failures outside acquisition retry', async (operation) => {
  const record = doubles.records()[0];
  const saved = toTaskState('/project/.takt/tasks.yaml', { ...record, status: 'failed', run_slug: 'setup-b',
    completion: { success: false, interrupted: false, workflowResult: 'error' } });
  if (operation === 'recheck') {
    doubles.records.mockReturnValue([{ ...record, content: undefined }]);
    doubles.recheck.mockReturnValue(saved);
  } else doubles.claim.mockReturnValue({ kind: 'failed', task: saved });
  const failure = new PrivateFileLockAcquisitionError('notification failed', 'ENOSPC', undefined, { cause: new Error('disk full') });
  doubles.event.mockImplementation(() => { throw failure; });
  const finished = vi.fn();
  const runtime = new BuiltinProjectRuntime('/project', finished, vi.fn());
  try {
    await expect(runtime.start('a', 'builtin')).rejects.toBe(failure);
    expect(doubles.event).toHaveBeenCalledExactlyOnceWith('/project', {
      kind: 'completion', goalId: saved.goalId, taskName: saved.name, runSlug: saved.runSlug, result: saved.completion,
    });
    expect(doubles.execute).not.toHaveBeenCalled();
    expect(finished).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('keeps the worker available when a superseded execution settles beside its retry', async () => {
  const old = deferred<never>();
  const current = deferred<{ runSlug: string; completion: { success: boolean; interrupted: boolean } }>();
  const record = doubles.records()[0];
  for (const executionId of ['old-execution', 'new-execution']) {
    doubles.claim.mockReturnValueOnce({ kind: 'claimed', task: toTaskInfo('/project', '/project/.takt/tasks.yaml', {
      ...record, status: 'running', execution_id: executionId,
    }) });
  }
  doubles.execute.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const finished = vi.fn();
  const fatal = vi.fn();
  const runtime = new BuiltinProjectRuntime('/project', finished, fatal);
  try {
    expect(await runtime.start('a', 'builtin')).toEqual({ kind: 'started' });
    expect(await runtime.inspect()).toMatchObject({ tasks: [{ taskName: 'a' }] });
    expect(await runtime.start('a', 'builtin')).toEqual({ kind: 'started' });
    old.reject(new TaskExecutionSupersededError('old-execution'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fatal).not.toHaveBeenCalled();
    expect(finished).not.toHaveBeenCalled();
    expect(await runtime.inspect()).toMatchObject({ available: true });
    current.resolve({ runSlug: 'new-run', completion: { success: true, interrupted: false } });
    await vi.waitFor(() => expect(finished).toHaveBeenCalledExactlyOnceWith('a'));
  } finally {
    if (doubles.execute.mock.calls.length > 0) old.reject(new TaskExecutionSupersededError('old-execution'));
    current.resolve({ runSlug: 'new-run', completion: { success: true, interrupted: false } });
    await runtime.close();
  }
});

function prepareMergeRetry() {
  const pending = { ...doubles.records()[0], source: 'pr_review', pr_number: 123, branch: 'feature/pr',
    base_branch: 'main', worktree: true, workflow: 'merge-review', merge_task: true, merge_method: 'squash',
    merge_head_repository_url: '/remote', merge_head_repository_push_urls: ['/remote'],
    merge_initial_head_sha: 'a'.repeat(40), merge_clone_prepared: true, merge_threat_check_max_diff_bytes: 1000 };
  doubles.records.mockReturnValue([pending]);
  const running = (id: string) => ({ ...pending, status: 'running', execution_id: id });
  for (const id of ['old', 'new']) {
    doubles.claim.mockReturnValueOnce({ kind: 'claimed',
      task: toTaskInfo('/project', '/project/.takt/tasks.yaml', running(id)) });
  }
  return { pending, running };
}

it.each(['polling', 'ready', 'before-resume'] as const)('CI待機中に再投入したタスクの旧実行だけを中断する (%s)', async (phase) => {
  const { pending, running } = prepareMergeRetry();
  const current = deferred<{ runSlug: string; completion: { success: boolean; interrupted: boolean } }>();
  doubles.execute.mockImplementationOnce(async (_task, _runner, _cwd, _options, { ciSlot, abortSignal }) => {
    ciSlot.release();
    if (phase !== 'polling') await ciSlot.acquire(abortSignal);
    else await new Promise<void>(resolve => abortSignal.addEventListener('abort', () => resolve(), { once: true }));
    if (abortSignal.reason instanceof TaskExecutionSupersededError) throw abortSignal.reason;
    return { runSlug: 'old', completion: { success: false, interrupted: true } };
  }).mockReturnValueOnce(current.promise);
  const fatal = vi.fn();
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), fatal);
  try {
    expect(await runtime.start('a', 'builtin')).toEqual({ kind: 'started' });
    const previous = doubles.execute.mock.calls[0]![4].abortSignal;
    doubles.records.mockReturnValue([running('old')]);
    expect(await runtime.inspect()).toMatchObject({ ciWaiting: ['a'] });
    doubles.records.mockReturnValue([pending]);
    if (phase === 'before-resume') {
      expect(await runtime.start('a', 'builtin')).toEqual({ kind: 'declined' });
      expect(doubles.claim).toHaveBeenCalledOnce();
    }
    expect(await runtime.inspect()).toEqual({ available: true, concurrency: 3, tasks: [{ taskName: 'a', mergeTask: true }] });
    expect(previous.reason).toBeInstanceOf(TaskExecutionSupersededError);
    expect(await runtime.start('a', 'builtin')).toEqual({ kind: 'started' });
    expect(doubles.execute).toHaveBeenCalledTimes(2);
    expect(doubles.execute.mock.calls[1]![4].abortSignal.aborted).toBe(false);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(fatal).not.toHaveBeenCalled();
  } finally {
    current.resolve({ runSlug: 'retry', completion: { success: true, interrupted: false } });
    await runtime.close();
  }
});

it('旧実行の終了通知が再開予約の直後に届いても1枠で別プロジェクトと再試行を同時実行しない', async () => {
  const { pending, running } = prepareMergeRetry();
  const stop = new AbortController();
  const finished = deferred<void>();
  const current = deferred<{ runSlug: string; completion: { success: boolean; interrupted: boolean } }>();
  doubles.execute.mockImplementationOnce(async (_task, _runner, _cwd, _options, { ciSlot, abortSignal }) => {
    ciSlot.release();
    await ciSlot.acquire(AbortSignal.any([abortSignal, stop.signal]));
    throw new TaskExecutionSupersededError('old');
  }).mockReturnValueOnce(current.promise);
  const other = vi.fn(async () => ({ kind: 'started' as const }));
  let finishOther!: () => void;
  let interruptResume = false;
  const errors = vi.fn();
  const pool = new TaskDispatcher({
    projects: async () => ['/project', '/other'], wake: vi.fn(), onError: errors,
    workers: [new BuiltinWorkerAdapter({ name: 'builtin', kind: 'builtin', concurrency: 1 })],
    factory: { create(cwd, done) {
      if (cwd === '/other') {
        finishOther = () => done('b');
        return {
          inspect: async () => ({ available: true, concurrency: 1, tasks: [{ taskName: 'b', mergeTask: false }] }),
          start: other, setWaitingReasons: async () => ({ kind: 'updated' }), close: async () => {},
        };
      }
      const runtime = new BuiltinProjectRuntime(cwd, name => { done(name); finished.resolve(); }, errors);
      return {
        inspect: () => runtime.inspect(), close: () => runtime.close(),
        setWaitingReasons: reasons => runtime.setWaitingReasons(reasons),
        start: async (name, worker) => {
          if (interruptResume) {
            interruptResume = false;
            doubles.records.mockReturnValue([pending]);
            stop.abort();
            await finished.promise;
          }
          return runtime.start(name, worker);
        },
      };
    } },
  });
  try {
    await pool.dispatch();
    doubles.records.mockReturnValue([running('old')]);
    interruptResume = true;
    await pool.dispatch();
    expect(other).toHaveBeenCalledExactlyOnceWith('b', 'builtin');
    expect(doubles.execute).toHaveBeenCalledOnce();
    expect(errors).not.toHaveBeenCalled();
    finishOther();
    await pool.dispatch();
    expect(doubles.execute).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledOnce();
  } finally {
    current.resolve({ runSlug: 'retry', completion: { success: true, interrupted: false } });
    await pool.close();
  }
});

it('does not execute an assignment removed before starting and releases project ownership', async () => {
  const finished = vi.fn();
  const runtime = new BuiltinProjectRuntime('/project', finished, vi.fn());
  doubles.records.mockReturnValue([]);
  expect(await runtime.start('a', 'builtin')).toEqual({ kind: 'declined' });
  expect(doubles.execute).not.toHaveBeenCalled();
  expect(doubles.release).toHaveBeenCalledOnce();
  expect(finished).not.toHaveBeenCalled();
  await runtime.close();
});

it('cleans managed resources even if saving the stopping state fails', async () => {
  const result = deferred<{ runSlug: string; completion: { success: boolean; interrupted: boolean } }>();
  doubles.claim.mockReturnValue({ kind: 'claimed', task: toTaskInfo('/project', '/project/.takt/tasks.yaml', {
    ...doubles.records()[0], status: 'running', execution_id: 'execution-a',
  }) });
  doubles.execute.mockReturnValue(result.promise);
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), vi.fn());
  await runtime.start('a', 'builtin');
  doubles.state.mockImplementation(() => { throw new Error('disk full'); });
  const closed = expect(runtime.close()).rejects.toThrow('shutdown failed');
  expect(doubles.terminate).toHaveBeenCalledOnce();
  expect(doubles.cleanup).toHaveBeenCalledOnce();
  result.resolve({ runSlug: 'run-a', completion: { success: false, interrupted: true } });
  await closed;
  expect(doubles.release).toHaveBeenCalledOnce();
});

it('retains project ownership until task settlement and provider cleanup have both finished', async () => {
  const result = deferred<{ runSlug: string; completion: { success: boolean; interrupted: boolean } }>();
  const cleaned = deferred<void>();
  doubles.claim.mockReturnValue({ kind: 'claimed', task: toTaskInfo('/project', '/project/.takt/tasks.yaml', {
    ...doubles.records()[0], status: 'running', execution_id: 'execution-a',
  }) });
  doubles.execute.mockReturnValue(result.promise);
  doubles.cleanup.mockReturnValue(cleaned.promise);
  const finished = vi.fn();
  const runtime = new BuiltinProjectRuntime('/project', finished, vi.fn());
  await runtime.start('a', 'builtin');
  const closed = runtime.close();
  result.resolve({ runSlug: 'run-a', completion: { success: false, interrupted: true } });
  await vi.waitFor(() => expect(finished).toHaveBeenCalledOnce());
  expect(doubles.release).not.toHaveBeenCalled();
  cleaned.resolve();
  await closed;
  expect(doubles.release).toHaveBeenCalledOnce();
});

it.each(['execution', 'completion notification'] as const)('retains project ownership after an unsaved %s failure until cleanup finishes', async (stage) => {
  const result = deferred<{ runSlug: string; completion: { success: boolean; interrupted: boolean } }>();
  const cleaned = deferred<void>();
  doubles.claim.mockReturnValue({ kind: 'claimed', task: toTaskInfo('/project', '/project/.takt/tasks.yaml', {
    ...doubles.records()[0], status: 'running', execution_id: 'execution-a',
  }) });
  doubles.execute.mockReturnValue(result.promise);
  doubles.cleanup.mockReturnValue(cleaned.promise);
  const fatal = vi.fn();
  const finished = vi.fn();
  const runtime = new BuiltinProjectRuntime('/project', finished, fatal);
  const failure = stage === 'execution' ? new Error('cannot save terminal result')
    : new PrivateFileLockAcquisitionError('cannot notify completion', 'ENOSPC', undefined, { cause: new Error('disk full') });
  if (stage === 'completion notification') doubles.event.mockImplementation(() => { throw failure; });
  await runtime.start('a', 'builtin');
  if (stage === 'execution') result.reject(failure);
  else result.resolve({ runSlug: 'run-a', completion: { success: true, interrupted: false } });
  await vi.waitFor(() => expect(fatal).toHaveBeenCalledExactlyOnceWith(failure));
  const closed = runtime.close();
  try {
    expect(finished).not.toHaveBeenCalled();
    expect(doubles.release).not.toHaveBeenCalled();
  } finally {
    cleaned.resolve();
    await closed;
  }
  expect(doubles.release).toHaveBeenCalledOnce();
});
