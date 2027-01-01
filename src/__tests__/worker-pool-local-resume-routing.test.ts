/**
 * A retry of a goal task that failed on the builtin worker resumes a run saved on the daemon
 * machine, so only the builtin worker may run it. Both pool scheduling and remote claims keep it
 * off remote workers, and a builtin concurrency of 0 is surfaced as a waiting reason with a single
 * warning instead of a silent stall.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { BUILTIN_RESUME_WAITING_REASON, REMOTE_UNAVAILABLE_WAITING_REASON, scheduleWorkerPool, workerPoolAvailability } from '../core/worker-pool/scheduler.js';
import { ProjectReplySchema } from '../core/worker-pool/projectProtocol.js';
import type { PoolProject, PoolTask, PoolWorker } from '../core/worker-pool/types.js';
import { RemoteAssignmentSchema } from '../core/worker-pool/remoteProtocol.js';
import type { WorkflowRestartPoint, WorkflowResumePoint } from '../core/models/index.js';
import { BuiltinProjectRuntime } from '../features/workerPool/builtinProjectRuntime.js';
import { RemoteTaskLifecycle } from '../infra/task/remoteTaskLifecycle.js';
import { resumesLocalRun } from '../infra/task/taskRecordMutations.js';
import { TaskStore } from '../infra/task/store.js';
import { TasksFileSchema, type TaskRecord, type TasksFileData } from '../infra/task/schema.js';
import { goalRecord } from './helpers/goal-fixtures.js';

const doubles = vi.hoisted(() => ({ git: vi.fn(), sha: vi.fn(), text: vi.fn(), goal: vi.fn(), updateGoal: vi.fn(),
  config: vi.fn(), owner: vi.fn(), acquire: vi.fn(), terminate: vi.fn(), cleanup: vi.fn(), globalConfig: vi.fn() }));
vi.mock('../infra/goals/git-command.js', () => ({ runGoalGit: doubles.git, resolveGoalBranchSha: doubles.sha, goalGitText: doubles.text }));
vi.mock('../infra/goals/store.js', () => ({ GoalStore: class { getSync = doubles.goal; update = doubles.updateGoal; } }));
vi.mock('../infra/goals/execution-lock.js', () => ({ withGoalExecutionLock: (_cwd: string, action: () => unknown) => action() }));
vi.mock('../infra/goals/agreement-lock.js', () => ({ withGoalAgreementLock: async (_cwd: string, _goalId: string,
  _signal: AbortSignal | undefined, action: (measureWrite: import('../infra/daemon/lock.js').MeasureSaveWrite) => Promise<unknown>) =>
  action((write) => write()) }));
vi.mock('../infra/goals/events.js', () => ({ saveManagerEvent: vi.fn() }));
vi.mock('../infra/config/managerConfig.js', () => ({ resolveManagerConfig: doubles.config }));
vi.mock('../infra/config/index.js', async (original) => ({
  ...await original<typeof import('../infra/config/index.js')>(),
  invalidateGlobalConfigCache: vi.fn(), loadGlobalConfig: doubles.globalConfig, resolveWorkflowConfigValues: () => ({ concurrency: 3, ignoreExceed: false }),
}));
vi.mock('../infra/task/project-execution-lock.js', () => ({ acquireProjectExecutionLock: doubles.acquire,
  getProjectExecutionOwner: doubles.owner, ProjectExecutionAlreadyRunningError: class extends Error {},
}));
vi.mock('../features/tasks/execute/claimTasks.js', async (original) => ({
  ...await original<typeof import('../features/tasks/execute/claimTasks.js')>(), failInterruptedTasksWithGoalEvents: vi.fn(),
}));
vi.mock('../features/tasks/execute/providerPreflight.js', () => ({ checkQueuedTaskProviders: vi.fn() }));
vi.mock('../features/tasks/execute/runTaskExecution.js', () => ({ executeRunTaskAndCompleteWithDetails: vi.fn() }));
vi.mock('../shared/utils/spawn.js', async (original) => ({
  ...await original<typeof import('../shared/utils/spawn.js')>(), terminateManagedProcesses: doubles.terminate,
}));
vi.mock('../infra/opencode/server-pool.js', async (original) => ({
  ...await original<typeof import('../infra/opencode/server-pool.js')>(), prepareSharedServerPoolForForcedShutdown: doubles.cleanup,
}));

const BUILTIN_RESUME_WAITING_TEXT = 'Waiting for the builtin worker: this retry resumes a run saved on the daemon machine, and the builtin worker concurrency is 0';
const NO_WORKER_REASON = 'No executable worker is available: worker concurrency is 0';
const ORIGIN = 'https://example.test/repo.git';

let state: TasksFileData;
let warnings: string[];

function resumePoint(): WorkflowResumePoint {
  return { version: 2, stack: [{ workflow: 'default', workflow_ref: 'project:default', step: 'implement', kind: 'agent', occurrence: 1 }],
    iteration: 1, elapsed_ms: 0, workflow_call_invocations: {}, workflow_step_participations: {} };
}

function restartPoint(): WorkflowRestartPoint {
  return { stack: [{ workflow: 'default', workflow_ref: 'project:default', step: 'implement', kind: 'agent' }] };
}

const LOCAL_RESUME_FIELDS = {
  source_run_slug: { source_run_slug: 'old-run', resume_mode: 'retry' },
  resume_mode: { resume_mode: 'retry' },
  start_step: { start_step: 'verify' },
  resume_point: { resume_point: resumePoint() },
  restart_point: { restart_point: restartPoint() },
  source_resume_point: { source_resume_point: resumePoint() },
} as const satisfies Record<string, Partial<TaskRecord>>;

function pendingRecord(name: string, fields: Partial<TaskRecord> = {}): TaskRecord {
  return { name, content: 'work', goal_id: goalRecord().id, status: 'pending', started_at: null, completed_at: null,
    created_at: '2026-11-13T00:00:00Z', ...fields } as TaskRecord;
}

function remoteRetryAssignment(taskName: string) {
  return RemoteAssignmentSchema.parse({ projectId: '/project', taskName, workerId: 'w1', workerName: 'w1',
    registrationGeneration: randomUUID(), requestId: 'r0', executionId: randomUUID(), assignmentGeneration: 1,
    originalSha: 'a'.repeat(40), origin: ORIGIN, branch: 'takt/remote-old', leaseExpiresAt: 60_000,
    lastAcknowledgedLogSequence: 0, controlSequence: 0, workLocation: 'old', retryReservation: true });
}

function useTasks(records: readonly TaskRecord[]): void {
  state = TasksFileSchema.parse({ tasks: records });
  vi.spyOn(TaskStore.prototype, 'read').mockImplementation(() => structuredClone(state));
  vi.spyOn(TaskStore.prototype, 'update').mockImplementation((mutate) => {
    const result = mutate(structuredClone(state));
    if (result !== undefined) state = TasksFileSchema.parse(result);
    return structuredClone(state);
  });
}

function localResumeTask(origin?: string): PoolTask {
  const task = { projectId: '/project', taskName: 'retry', mergeTask: false, builtinOnly: true, ...(origin === undefined ? {} : { origin }) };
  return task;
}

const project: PoolProject = { projectId: '/project', concurrency: 3 };
const remoteWorker: PoolWorker = { name: 'w1', kind: 'remote', concurrency: 1, registrationGeneration: 'generation' };

beforeEach(() => {
  vi.resetAllMocks();
  doubles.git.mockResolvedValue({ output: Buffer.from(`${ORIGIN}\n`), code: 0, truncated: false });
  doubles.sha.mockResolvedValue('a'.repeat(40));
  doubles.text.mockResolvedValue('b'.repeat(40));
  doubles.goal.mockReturnValue(goalRecord());
  doubles.config.mockReturnValue({ autoRun: true });
  doubles.globalConfig.mockReturnValue({});
  doubles.terminate.mockResolvedValue(undefined);
  doubles.cleanup.mockResolvedValue(undefined);
  warnings = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); });

it('keeps a local resume retry off remote workers in the pool schedule', () => {
  const task = localResumeTask(ORIGIN);
  expect(scheduleWorkerPool({ workers: [remoteWorker], projects: [project], pendingTasks: [task], activeAssignments: [] })).toEqual([]);
  const builtin: PoolWorker = { name: 'builtin', kind: 'builtin', concurrency: 1 };
  expect(scheduleWorkerPool({ workers: [remoteWorker, builtin], projects: [project], pendingTasks: [task], activeAssignments: [] }))
    .toEqual([{ projectId: '/project', taskName: 'retry', workerName: 'builtin' }]);
});

it.each(Object.keys(LOCAL_RESUME_FIELDS) as (keyof typeof LOCAL_RESUME_FIELDS)[])(
  'marks a pending retry that resumes a local run as builtin only: %s', async (field) => {
    useTasks([pendingRecord('local retry', LOCAL_RESUME_FIELDS[field]),
      pendingRecord('remote retry', { ...LOCAL_RESUME_FIELDS[field], remote_assignment: remoteRetryAssignment('remote retry') }),
      pendingRecord('ordinary')]);
    const runtime = new BuiltinProjectRuntime('/project', vi.fn(), vi.fn());
    try {
      const work = await runtime.inspect();
      if (!('tasks' in work)) throw new Error('Expected a work snapshot');
      const local = work.tasks.find((task) => task.taskName === 'local retry');
      const remote = work.tasks.find((task) => task.taskName === 'remote retry');
      const ordinary = work.tasks.find((task) => task.taskName === 'ordinary');
      expect(local).toMatchObject({ builtinOnly: true });
      expect(local).not.toHaveProperty('remoteOnly');
      expect(remote).toMatchObject({ remoteOnly: true });
      expect(remote).not.toHaveProperty('builtinOnly');
      expect(ordinary).not.toHaveProperty('builtinOnly');
      expect(ordinary).not.toHaveProperty('remoteOnly');
    } finally { await runtime.close(); }
  });

it('does not assign a local resume retry to a remote claim', async () => {
  useTasks([pendingRecord('T', LOCAL_RESUME_FIELDS.source_run_slug)]);
  const prepareInput = vi.fn(() => 1);
  const lifecycle = new RemoteTaskLifecycle('/project', new TaskStore('/project'), prepareInput, (push) => push());
  expect(await lifecycle.request({ kind: 'claim', taskName: 'T', workerId: 'w1', registrationGeneration: randomUUID(),
    requestId: 'r1', leaseExpiresAt: 60_000 }, () => 1)).toEqual({ kind: 'claim', assignment: null });
  expect(state.tasks[0]).toMatchObject({ status: 'pending', source_run_slug: 'old-run', resume_mode: 'retry' });
  expect(state.tasks[0]!.remote_assignment).toBeUndefined();
  expect(prepareInput).not.toHaveBeenCalled();
});

it('rejects a remote claim if the task becomes a local resume retry before the locked store update', async () => {
  useTasks([pendingRecord('T')]);
  const prepareInput = vi.fn(() => {
    state = TasksFileSchema.parse({ tasks: [pendingRecord('T', LOCAL_RESUME_FIELDS.source_run_slug)] });
    return 1;
  });
  const lifecycle = new RemoteTaskLifecycle('/project', new TaskStore('/project'), prepareInput, (push) => push());
  expect(await lifecycle.request({ kind: 'claim', taskName: 'T', workerId: 'w1', registrationGeneration: randomUUID(),
    requestId: 'r1', leaseExpiresAt: 60_000 }, () => 1)).toEqual({ kind: 'claim', assignment: null });
  expect(state.tasks[0]).toMatchObject({ status: 'pending', source_run_slug: 'old-run', resume_mode: 'retry' });
  expect(state.tasks[0]!.remote_assignment).toBeUndefined();
});

it('assigns tasks of a repository excluded from remote workers only to the builtin worker', async () => {
  useTasks([pendingRecord('new'), pendingRecord('remote retry', { remote_assignment: remoteRetryAssignment('remote retry') })]);
  doubles.git.mockResolvedValue({ output: Buffer.from('git@github.com:example-org/app.git\n'), code: 0, truncated: false });
  doubles.globalConfig.mockReturnValue({ daemon: { remoteWorker: { host: '127.0.0.1', port: 1, excludeRepositories: ['example-org/*'] } } });
  const builtin: PoolWorker = { name: 'builtin', kind: 'builtin', concurrency: 1 };
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), vi.fn(), true);
  try {
    const work = await runtime.inspect();
    if (!('tasks' in work)) throw new Error('Expected a work snapshot');
    const tasks: PoolTask[] = work.tasks.map((task) => ({ ...task, projectId: '/project' }));
    const input = { projects: [project], pendingTasks: tasks, activeAssignments: [] };
    expect(scheduleWorkerPool({ ...input, workers: [remoteWorker] })).toEqual([]);
    expect(scheduleWorkerPool({ ...input, workers: [remoteWorker, builtin] }))
      .toEqual([{ projectId: '/project', taskName: 'new', workerName: 'builtin' }]);
    const retry = tasks.find((task) => task.taskName === 'remote retry')!;
    expect(workerPoolAvailability(retry, project, [remoteWorker, builtin], [])).toEqual({ reason: REMOTE_UNAVAILABLE_WAITING_REASON });
  } finally { await runtime.close(); }
});

it('explains that a local resume retry waits for the builtin worker when its concurrency is 0', () => {
  expect(BUILTIN_RESUME_WAITING_REASON).toBe(BUILTIN_RESUME_WAITING_TEXT);
  const workers: PoolWorker[] = [{ name: 'builtin', kind: 'builtin', concurrency: 0 }, remoteWorker];
  expect(workerPoolAvailability(localResumeTask(ORIGIN), project, workers, [])).toEqual({ reason: BUILTIN_RESUME_WAITING_TEXT });
  const ordinary: PoolTask = { projectId: '/project', taskName: 'ordinary', mergeTask: false };
  expect(workerPoolAvailability(ordinary, project, workers, [])).toEqual({ reason: NO_WORKER_REASON });
});

it('handles boundary and adversarial routing inputs safely', async () => {
  // 1. Conflicting builtinOnly + remoteOnly selects no worker even when both kinds have capacity.
  const builtin: PoolWorker = { name: 'builtin', kind: 'builtin', concurrency: 1 };
  const conflicting: PoolTask = { projectId: '/project', taskName: 'conflict', mergeTask: false, builtinOnly: true, remoteOnly: true, origin: ORIGIN };
  expect(workerPoolAvailability(conflicting, project, [builtin, remoteWorker], [])).toEqual({ reason: BUILTIN_RESUME_WAITING_TEXT });
  expect(scheduleWorkerPool({ workers: [builtin, remoteWorker], projects: [project], pendingTasks: [conflicting], activeAssignments: [] })).toEqual([]);

  // 2. Builtin worker with undefined (unlimited) concurrency can run a local resume retry.
  const unlimitedBuiltin: PoolWorker = { name: 'builtin', kind: 'builtin', concurrency: undefined };
  expect(workerPoolAvailability(localResumeTask(ORIGIN), project, [remoteWorker, unlimitedBuiltin], [])).toEqual({ worker: unlimitedBuiltin });

  // 3. Remote retry carrying resume fields is not classified as a local resume run.
  const remoteWithResumeFields = pendingRecord('remote-with-resume', {
    source_run_slug: 'old-run',
    resume_mode: 'retry',
    start_step: 'verify',
    resume_point: resumePoint(),
    source_resume_point: resumePoint(),
    remote_assignment: remoteRetryAssignment('remote-with-resume'),
  });
  expect(resumesLocalRun(remoteWithResumeFields)).toBe(false);
  expect(resumesLocalRun(pendingRecord('ordinary'))).toBe(false);

  // 4. Control sequences in taskName are sanitized in the warning message.
  const unsafeName = 'retry\u001b[31m-bad\nname';
  useTasks([pendingRecord(unsafeName, LOCAL_RESUME_FIELDS.source_run_slug)]);
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), vi.fn());
  try {
    expect(await runtime.setWaitingReasons([{ taskName: unsafeName, reason: BUILTIN_RESUME_WAITING_TEXT }])).toEqual({ kind: 'updated' });
    const warnLine = warnings.find((line) => line.includes('[WARN]') && line.includes('daemon.builtin_worker.concurrency'));
    expect(warnLine).toBeDefined();
    expect(warnLine).not.toContain('\u001b');
    expect(warnLine).not.toContain('\n');
  } finally { await runtime.close(); }
});

it('shows and warns once that a local resume retry waits for the builtin worker, and warns again after clearing', async () => {
  useTasks([pendingRecord('local retry', LOCAL_RESUME_FIELDS.source_run_slug)]);
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), vi.fn());
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await runtime.setWaitingReasons([{ taskName: 'local retry', reason: BUILTIN_RESUME_WAITING_TEXT }])).toEqual({ kind: 'updated' });
    }
    expect(state.tasks[0]!.waiting_reason).toBe(BUILTIN_RESUME_WAITING_TEXT);
    expect(warnings.filter((line) => line.includes('[WARN]') && line.includes('local retry')
      && line.includes('daemon.builtin_worker.concurrency'))).toHaveLength(1);

    expect(await runtime.setWaitingReasons([{ taskName: 'local retry', reason: undefined }])).toEqual({ kind: 'updated' });
    expect(await runtime.setWaitingReasons([{ taskName: 'local retry', reason: BUILTIN_RESUME_WAITING_TEXT }])).toEqual({ kind: 'updated' });
    expect(warnings.filter((line) => line.includes('[WARN]') && line.includes('local retry')
      && line.includes('daemon.builtin_worker.concurrency'))).toHaveLength(2);
  } finally { await runtime.close(); }
});

it('preserves builtinOnly across ProjectReplySchema IPC snapshots into pool scheduling', async () => {
  useTasks([
    pendingRecord('local retry', LOCAL_RESUME_FIELDS.source_run_slug),
    pendingRecord('ordinary'),
  ]);
  const runtime = new BuiltinProjectRuntime('/project', vi.fn(), vi.fn(), true);
  try {
    const work = await runtime.inspect();
    if (!('tasks' in work)) throw new Error('Expected a work snapshot');
    const runtimeReply = ProjectReplySchema.safeParse({ kind: 'snapshot', id: 'inspect-runtime', work });
    expect(runtimeReply.success).toBe(true);
    if (!runtimeReply.success || runtimeReply.data.kind !== 'snapshot') throw new Error('Expected snapshot reply');

    const runtimeTasks: PoolTask[] = runtimeReply.data.work.tasks.map((task) => ({ ...task, projectId: '/project' }));
    expect(scheduleWorkerPool({ workers: [remoteWorker], projects: [project], pendingTasks: runtimeTasks, activeAssignments: [] }))
      .toEqual([{ projectId: '/project', taskName: 'ordinary', workerName: 'w1', registrationGeneration: 'generation' }]);
  } finally { await runtime.close(); }

  const explicitWork = {
    concurrency: 3,
    available: true,
    tasks: [
      { taskName: 'builtin-true', mergeTask: false, origin: ORIGIN, builtinOnly: true },
      { taskName: 'builtin-false', mergeTask: false, origin: ORIGIN, builtinOnly: false },
      { taskName: 'builtin-omitted', mergeTask: false, origin: ORIGIN },
    ],
  };
  const explicitReply = ProjectReplySchema.safeParse({ kind: 'snapshot', id: 'inspect-explicit', work: explicitWork });
  expect(explicitReply.success).toBe(true);
  if (!explicitReply.success || explicitReply.data.kind !== 'snapshot') throw new Error('Expected snapshot reply');

  expect(explicitReply.data.work.tasks).toEqual(explicitWork.tasks);
  const poolTasks: PoolTask[] = explicitReply.data.work.tasks.map((task) => ({ ...task, projectId: '/project' }));
  const wideRemote: PoolWorker = { name: 'w1', kind: 'remote', concurrency: 3, registrationGeneration: 'generation' };
  const builtin: PoolWorker = { name: 'builtin', kind: 'builtin', concurrency: 1 };

  expect(scheduleWorkerPool({ workers: [wideRemote], projects: [project], pendingTasks: poolTasks, activeAssignments: [] }))
    .toEqual([
      { projectId: '/project', taskName: 'builtin-false', workerName: 'w1', registrationGeneration: 'generation' },
      { projectId: '/project', taskName: 'builtin-omitted', workerName: 'w1', registrationGeneration: 'generation' },
    ]);
  expect(scheduleWorkerPool({ workers: [wideRemote, builtin], projects: [project], pendingTasks: poolTasks, activeAssignments: [] }))
    .toEqual([
      { projectId: '/project', taskName: 'builtin-true', workerName: 'builtin' },
      { projectId: '/project', taskName: 'builtin-false', workerName: 'w1', registrationGeneration: 'generation' },
      { projectId: '/project', taskName: 'builtin-omitted', workerName: 'w1', registrationGeneration: 'generation' },
    ]);

  expect(ProjectReplySchema.safeParse({
    kind: 'snapshot',
    id: 'inspect-invalid',
    work: { concurrency: 1, available: true, tasks: [{ taskName: 'bad', mergeTask: false, builtinOnly: 'true' }] },
  }).success).toBe(false);
});
