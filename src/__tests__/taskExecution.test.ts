/**
 * Tests for execute task option propagation.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TaskInfo } from '../infra/task/index.js';
import type { ProviderPermissionProfiles } from '../core/models/provider-profiles.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import type { ExecuteTaskOptions, WorkflowExecutionResult } from '../features/tasks/execute/types.js';
import type { Goal } from '../infra/goals/schema.js';
import { resolveTaskSpecForExecution } from '../features/tasks/execute/taskSpecContext.js';
import { GithubAccountUnavailableError } from '../infra/github/account-context.js';
import { assertTaskExecutionCurrent, TaskExecutionSupersededError } from '../infra/task/taskExecutionOwnership.js';
import type { TaskRecord } from '../infra/task/schema.js';
const cleanupDoubles = vi.hoisted(() => ({ complete: vi.fn() }));
const mergeDoubles = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../features/merge/index.js', () => ({ executePersistedPrMergeTask: mergeDoubles.execute }));

vi.mock('../features/tasks/execute/taskSpecContext.js', () => ({
  resolveTaskSpecForExecution: vi.fn(),
}));

const goalDoubles = vi.hoisted(() => ({ get: vi.fn(), git: vi.fn(), tasks: vi.fn() }));
vi.mock('../infra/task/store.js', () => ({ TaskStore: class { read = goalDoubles.tasks; } }));
vi.mock('../infra/goals/store.js', () => ({ GoalStore: class {
  async get(id: string) { return goalDoubles.get(id); }
  getSync = goalDoubles.get;
} }));
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), execFileSync: goalDoubles.git,
}));
import { attachWorkflowSourcePath, attachWorkflowTrustInfo } from '../infra/config/loaders/workflowSourceMetadata.js';

const { mockResolveTaskExecution, mockResolveTaskIssue, mockExecuteWorkflow, mockExecuteWorkflowForRun, mockLoadWorkflowByIdentifier, mockIsWorkflowPath, mockLoadProjectConfig, mockLoadGlobalConfig, mockResolveWorkflowConfigValues, mockResolveProviderOptionsWithTrace, mockBuildBooleanTaskResult, mockBuildTaskResult, mockPersistExceededTaskResult, mockPersistTaskResult, mockPersistPrFailedTaskResult, mockPersistTaskError, mockPostExecutionFlow, mockUpdateRunningTaskExecution, mockCreateLoopAnalysisPublicationCoordinator, mockSettleLoopAnalysisPublication } =
  vi.hoisted(() => ({
    mockResolveTaskExecution: vi.fn(),
    mockResolveTaskIssue: vi.fn(),
    mockExecuteWorkflow: vi.fn(),
    mockExecuteWorkflowForRun: vi.fn(),
    mockLoadWorkflowByIdentifier: vi.fn(),
    mockIsWorkflowPath: vi.fn(() => false),
    mockLoadProjectConfig: vi.fn(),
    mockLoadGlobalConfig: vi.fn(),
    mockResolveWorkflowConfigValues: vi.fn(),
    mockResolveProviderOptionsWithTrace: vi.fn(),
    mockBuildBooleanTaskResult: vi.fn(),
    mockBuildTaskResult: vi.fn(),
    mockPersistExceededTaskResult: vi.fn(),
    mockPersistTaskResult: vi.fn(),
    mockPersistPrFailedTaskResult: vi.fn(),
    mockPersistTaskError: vi.fn(),
    mockPostExecutionFlow: vi.fn(),
    mockUpdateRunningTaskExecution: vi.fn(),
    mockCreateLoopAnalysisPublicationCoordinator: vi.fn(),
    mockSettleLoopAnalysisPublication: vi.fn(),
  }));

vi.mock('../features/tasks/execute/resolveTask.js', () => ({
  resolveTaskExecution: (...args: unknown[]) => mockResolveTaskExecution(...args),
  resolveTaskIssue: (...args: unknown[]) => mockResolveTaskIssue(...args),
}));

vi.mock('../features/tasks/execute/workflowExecution.js', () => ({
  executeWorkflow: (...args: unknown[]) => mockExecuteWorkflow(...args),
  executeWorkflowForRun: (...args: unknown[]) => mockExecuteWorkflowForRun(...args),
}));

vi.mock('../features/tasks/execute/taskResultHandler.js', () => ({
  buildBooleanTaskResult: (...args: unknown[]) => mockBuildBooleanTaskResult(...args),
  buildTaskResult: (...args: unknown[]) => mockBuildTaskResult(...args),
  persistExceededTaskResult: (...args: unknown[]) => mockPersistExceededTaskResult(...args),
  persistTaskResult: (...args: unknown[]) => mockPersistTaskResult(...args),
  persistPrFailedTaskResult: (...args: unknown[]) => mockPersistPrFailedTaskResult(...args),
  persistTaskError: (...args: unknown[]) => mockPersistTaskError(...args),
}));

vi.mock('../features/tasks/execute/postExecution.js', () => ({
  postExecutionFlow: (...args: unknown[]) => Reflect.apply(mockPostExecutionFlow, undefined, args),
}));

vi.mock('../features/tasks/execute/loopAnalysisPublication.js', () => ({
  createLoopAnalysisPublicationCoordinator: (...args: unknown[]) =>
    mockCreateLoopAnalysisPublicationCoordinator(...args),
  settleLoopAnalysisPublication: (...args: unknown[]) =>
    mockSettleLoopAnalysisPublication(...args),
}));

vi.mock('../infra/config/index.js', () => ({
  loadWorkflowByIdentifier: (...args: unknown[]) => mockLoadWorkflowByIdentifier(...args),
  isWorkflowPath: (...args: unknown[]) => Reflect.apply(mockIsWorkflowPath, undefined, args),
  loadProjectConfig: (...args: unknown[]) => mockLoadProjectConfig(...args),
  loadGlobalConfig: (...args: unknown[]) => mockLoadGlobalConfig(...args),
  resolveWorkflowConfigValues: (...args: unknown[]) => mockResolveWorkflowConfigValues(...args),
}));

vi.mock('../infra/config/resolveConfigValue.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveProviderOptionsWithTrace: (...args: unknown[]) => mockResolveProviderOptionsWithTrace(...args),
}));

vi.mock('../shared/ui/index.js', () => ({
  header: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  status: vi.fn(),
  success: vi.fn(),
  blankLine: vi.fn(),
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
  getErrorMessage: vi.fn((error: unknown) => String(error)),
}));

vi.mock('../shared/i18n/index.js', () => ({
  getLabel: vi.fn((key: string) => key),
}));

import { executeAndCompleteTask, executeTask, executeTaskAndCompleteWithDetails } from '../features/tasks/execute/taskExecution.js';
import { executeRunTaskAndComplete } from '../features/tasks/execute/runTaskExecution.js';
import { getInvocationRuntimeAssignment } from '../infra/config/runtime-provider/invocation.js';
import { error, info } from '../shared/ui/index.js';

const createTask = (name: string): TaskInfo => ({
  name,
  content: `Task: ${name}`,
  filePath: `/tasks/${name}.yaml`,
  createdAt: '2026-02-16T00:00:00.000Z',
  status: 'pending',
  data: { task: `Task: ${name}`, workflow: 'default' },
});

function createTaskRunnerMock() {
  return {
    updateRunningTaskExecution: mockUpdateRunningTaskExecution,
    completeReportCleanup: cleanupDoubles.complete,
  };
}

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const executeAndCompleteTaskWithoutWorkflow = executeAndCompleteTask as (
  task: TaskInfo,
  taskRunner: unknown,
  projectCwd: string,
  executeOptions?: unknown,
  parallelOptions?: unknown,
) => Promise<boolean>;
const executeTaskAndCompleteWithDetailsWithoutWorkflow = executeTaskAndCompleteWithDetails as (
  task: TaskInfo,
  taskRunner: unknown,
  projectCwd: string,
  taskExecutor: unknown,
  executeOptions?: unknown,
  parallelOptions?: unknown,
  taskContext?: unknown,
  gitProvider?: unknown,
) => Promise<{
  success: boolean;
  prFailed?: boolean;
  postExecutionFailureReason?: string;
}>;
const executeRunTaskAndCompleteWithRunOptions = executeRunTaskAndComplete as unknown as (
  task: TaskInfo,
  taskRunner: unknown,
  projectCwd: string,
  executeOptions?: unknown,
  parallelOptions?: unknown,
  runOptions?: unknown,
) => Promise<boolean>;
const mockError = vi.mocked(error);
const mockInfo = vi.mocked(info);

describe('merge task execution errors', () => {
  it('propagates an ownership rejection without reading a newer completion', async () => {
    const task = { ...createTask('merge'), executionId: 'old', data: { task: 'Merge PR', merge_task: true as const } };
    mergeDoubles.execute.mockImplementationOnce(async () => {
      assertTaskExecutionCurrent({ status: 'running', execution_id: 'new' } as TaskRecord, task.executionId);
    });
    const listTaskStateItems = vi.fn(() => []);

    await expect(executeTaskAndCompleteWithDetailsWithoutWorkflow(task, { listTaskStateItems }, '/project', vi.fn()))
      .rejects.toBeInstanceOf(TaskExecutionSupersededError);
    expect(listTaskStateItems).not.toHaveBeenCalled();
  });

  it('returns the saved completion and failure reason for an ordinary merge error', async () => {
    const task = { ...createTask('merge'), data: { task: 'Merge PR', merge_task: true as const } };
    const failure = new Error('merge failed');
    const completion = { success: false, interrupted: false, workflowResult: 'error' as const };
    mergeDoubles.execute.mockRejectedValueOnce(failure);
    const listTaskStateItems = vi.fn(() => [{ name: task.name, completion, runSlug: 'merge-run' }]);

    expect(await executeTaskAndCompleteWithDetailsWithoutWorkflow(task, { listTaskStateItems }, '/project', vi.fn()))
      .toEqual({ success: false, failureReason: String(failure), completion, runSlug: 'merge-run' });
  });
});

describe('executeAndCompleteTask', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mergeDoubles.execute.mockReset();
    goalDoubles.get.mockReset().mockImplementation(() => structuredClone(goalRecord()));
    goalDoubles.git.mockReset().mockReturnValue('a'.repeat(40));
    goalDoubles.tasks.mockReset().mockReturnValue({ tasks: [] });

    mockLoadWorkflowByIdentifier.mockReturnValue({
      name: 'default',
      steps: [],
    });
    mockIsWorkflowPath.mockReturnValue(false);
    mockResolveWorkflowConfigValues.mockReturnValue({
      language: 'en',
      provider: 'claude',
      model: undefined,
      personaProviders: {},
      providerProfiles: {},
      notificationSound: true,
      notificationSoundEvents: {},
      concurrency: 1,
      taskPollIntervalMs: 500,
    });
    mockLoadProjectConfig.mockReturnValue({
      provider: undefined,
      model: undefined,
      taktProviders: undefined,
    });
    mockLoadGlobalConfig.mockReturnValue({
      provider: undefined,
      model: undefined,
      taktProviders: undefined,
    });
    mockResolveProviderOptionsWithTrace.mockReturnValue({
      value: {
        claude: { sandbox: { allowUnsandboxedCommands: true } },
      },
      source: 'project',
      originResolver: () => 'local',
    });
    mockBuildBooleanTaskResult.mockReturnValue({ success: false });
    mockBuildTaskResult.mockReturnValue({ success: true });
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/project',
      workflowIdentifier: 'default',
      isWorktree: false,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
      taskPrompt: undefined,
      reportDirName: '20260216-task',
      branch: undefined,
      worktreePath: undefined,
      baseBranch: undefined,
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockExecuteWorkflow.mockResolvedValue({ success: true });
    mockExecuteWorkflowForRun.mockResolvedValue({ success: true });
    mockPostExecutionFlow.mockResolvedValue({});
    mockResolveTaskIssue.mockReturnValue(undefined);
    mockCreateLoopAnalysisPublicationCoordinator.mockImplementation((branch: string) => ({
      branch,
      register: vi.fn(),
      settle: vi.fn(),
    }));
    mockUpdateRunningTaskExecution.mockImplementation((taskName: string, execution: { executionId?: string; runSlug: string; worktreePath?: string; branch?: string }) => {
      assertTaskExecutionCurrent({ status: 'running', execution_id: 'execution-a' } as TaskRecord, execution.executionId);
      return {
        ...createTask(taskName),
        status: 'running',
        executionId: 'execution-a',
        runSlug: execution.runSlug,
        worktreePath: execution.worktreePath,
        ...(execution.worktreePath === undefined ? {} : { taskDir: `.takt/tasks/${taskName}` }),
        data: {
          task: `Task: ${taskName}`,
          workflow: 'default',
          ...(execution.branch ? { branch: execution.branch } : {}),
        },
      };
    });
    vi.mocked(resolveTaskSpecForExecution).mockReset().mockImplementation((projectCwd, _execCwd, taskDir, runSlug) => ({
      runSlug,
      sourceTaskDir: `${projectCwd}/${taskDir}`,
      attachmentManifest: [],
      taskPrompt: `Read .takt/runs/${runSlug}/context/task/order.md`,
      orderContent: 'Do work',
      stagedOrderContent: 'Do work',
    }));
  });

  it.each([false, true])('stops before post execution and displays safe account recovery guidance when issue authentication fails (unavailable: %s)', async (unavailable) => {
    const task = createTask('issue-authentication');
    const resolved = await mockResolveTaskExecution();
    mockResolveTaskExecution.mockResolvedValue({ ...resolved, execCwd: '/clone', isWorktree: true,
      worktreePath: '/clone', branch: 'feature/issue', issueNumber: 42 });
    const issue = { number: 42, title: 'Issue', body: 'Body', labels: [], comments: [] };
    const failure = new GithubAccountUnavailableError('account-missing');
    if (unavailable) {
      mockResolveTaskIssue.mockImplementationOnce(() => { throw failure; });
      const handler = await vi.importActual<typeof import('../features/tasks/execute/taskResultHandler.js')>(
        '../features/tasks/execute/taskResultHandler.js');
      mockPersistTaskError.mockImplementationOnce(handler.persistTaskError);
    } else mockResolveTaskIssue.mockReturnValueOnce([issue]);
    const runner = { ...createTaskRunnerMock(), failTask: vi.fn() };
    const executor = vi.fn(async (_options: ExecuteTaskOptions) => ({ success: true }));
    const result = await executeTaskAndCompleteWithDetails(task, runner as never, '/project', executor);
    expect(executor).toHaveBeenCalledOnce();
    expect(mockResolveTaskIssue).toHaveBeenCalledWith(42, '/project');
    if (unavailable) {
      expect(result).toMatchObject({ success: false, failureReason: expect.stringContaining('account-missing') });
      expect(result.failureReason).toContain('gh auth login');
      expect(mockPostExecutionFlow).not.toHaveBeenCalled();
      expect(mockPersistTaskResult).not.toHaveBeenCalled();
      expect(runner.failTask).toHaveBeenCalledWith(expect.objectContaining({ success: false,
        response: expect.stringContaining('account-missing') }));
      expect(mockError).toHaveBeenCalledWith(expect.stringContaining('gh auth login'));
      expect(mockError).toHaveBeenCalledWith(expect.stringContaining('account-missing'));
      for (const record of [result, runner.failTask.mock.calls, mockError.mock.calls]) {
        expect(JSON.stringify(record)).not.toContain('fixture-resolve-raw-secret');
      }
    } else {
      expect(result.success).toBe(true);
      expect(mockPostExecutionFlow).toHaveBeenCalledWith(expect.objectContaining({ issues: [issue] }));
      expect(runner.failTask).not.toHaveBeenCalled();
    }
  });

  it.each([1, 2, 3])('stops an old execution at intermediate update %s before workflow or terminal persistence', async (boundary) => {
    const task = { ...createTask('owned'), executionId: 'execution-old' };
    task.data = { ...task.data!, goal_id: goalId };
    const resolved = await mockResolveTaskExecution();
    mockResolveTaskExecution.mockImplementation(async (_task: TaskInfo, _cwd: string, _signal: unknown,
      options?: { onCloneCreated?: (clone: { path: string; branch: string }) => void }) => {
      options?.onCloneCreated?.({ path: '/clone', branch: 'owned-branch' });
      return resolved;
    });
    let calls = 0;
    mockUpdateRunningTaskExecution.mockImplementation((_name: string, execution: { executionId?: string; runSlug: string }) => {
      const savedId = ++calls >= boundary ? 'execution-new' : task.executionId;
      assertTaskExecutionCurrent({ status: 'running', execution_id: savedId } as TaskRecord, execution.executionId);
      return { ...task, executionId: savedId, runSlug: execution.runSlug };
    });
    const executor = vi.fn(async (_options: ExecuteTaskOptions) => ({ success: true }));
    await expect(executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor))
      .rejects.toBeInstanceOf(TaskExecutionSupersededError);
    expect(mockUpdateRunningTaskExecution).toHaveBeenCalledTimes(boundary);
    for (const [, execution] of mockUpdateRunningTaskExecution.mock.calls) {
      expect(execution).toMatchObject({ executionId: task.executionId });
    }
    expect(executor).not.toHaveBeenCalled();
    expect(mockPersistTaskError).not.toHaveBeenCalled();
    expect(mockPersistTaskResult).not.toHaveBeenCalled();
    expect(mockPersistExceededTaskResult).not.toHaveBeenCalled();
  });

  it('passes cleanup targets and persists only completed runs under the updated execution ID', async () => {
    mockUpdateRunningTaskExecution.mockReturnValue({ ...createTask('cleanup'), status: 'running',
      executionId: 'execution-a', reportCleanupRunSlugs: ['target-b', 'retired-run'] });
    const executor = vi.fn(async (options: ExecuteTaskOptions) => {
      expect(options.resumeReportCleanup?.runSlugs).toEqual(['target-b', 'retired-run']);
      await options.resumeReportCleanup!.complete(['retired-run']);
      return { success: true };
    });
    const result = await executeTaskAndCompleteWithDetails(createTask('cleanup'), createTaskRunnerMock() as never, '/project', executor);
    expect(result.success).toBe(true);
    expect(cleanupDoubles.complete).toHaveBeenCalledExactlyOnceWith('cleanup', 'execution-a', ['retired-run']);
  });

  it('retains cleanup state when the execution is aborted before completion persistence', async () => {
    mockUpdateRunningTaskExecution.mockReturnValue({ ...createTask('cleanup'), status: 'running',
      executionId: 'execution-a', reportCleanupRunSlugs: ['target-b'] });
    const controller = new AbortController();
    const executor = vi.fn(async (options: ExecuteTaskOptions) => {
      controller.abort(new Error('aborted during cleanup'));
      await options.resumeReportCleanup!.complete(['target-b']);
      return { success: true };
    });
    const result = await executeTaskAndCompleteWithDetails(createTask('cleanup'), createTaskRunnerMock() as never,
      '/project', executor, undefined, { abortSignal: controller.signal });
    expect(result.success).toBe(false);
    expect(cleanupDoubles.complete).not.toHaveBeenCalled();
  });

  it('passes a newly prepared clone spec to workflow, post execution and result persistence', async () => {
    const task = createTask('inline-clone');
    task.data = { ...task.data!, worktree: true };
    const resolved = await mockResolveTaskExecution();
    mockResolveTaskExecution.mockResolvedValue({ ...resolved,
      execCwd: '/clone', isWorktree: true, worktreePath: '/clone', branch: 'feature/clone',
    });
    const executor = vi.fn(async (_options: ExecuteTaskOptions) => ({ success: true }));

    const result = await executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor);

    expect(result.success).toBe(true);
    expect(resolveTaskSpecForExecution).toHaveBeenCalledWith('/project', '/clone', '.takt/tasks/inline-clone', resolved.reportDirName);
    const spec = vi.mocked(resolveTaskSpecForExecution).mock.results[0]!.value;
    expect(executor.mock.calls[0]![0]).toMatchObject({ task: spec.taskPrompt, taskSpec: spec, cwd: '/clone' });
    expect(mockPostExecutionFlow).toHaveBeenCalledWith(expect.objectContaining({ orderContent: spec.orderContent }));
    expect(mockBuildTaskResult.mock.calls[0]![0].task.taskDir).toBe('.takt/tasks/inline-clone');
  });

  it.each(['missing task_dir', 'resolution failure'] as const)('fails before starting a clone workflow on %s and preserves the saved task reference', async (failure) => {
    const task = createTask('inline-clone');
    const resolved = await mockResolveTaskExecution();
    mockResolveTaskExecution.mockResolvedValue({ ...resolved, execCwd: '/clone', isWorktree: true, worktreePath: '/clone' });
    const update = mockUpdateRunningTaskExecution.getMockImplementation()!;
    const saved = { ...update(task.name, { runSlug: resolved.reportDirName, worktreePath: '/clone' }),
      ...(failure === 'missing task_dir' ? { taskDir: undefined } : {}),
    };
    mockUpdateRunningTaskExecution.mockReturnValueOnce(saved);
    if (failure === 'resolution failure') vi.mocked(resolveTaskSpecForExecution).mockImplementationOnce(() => { throw new Error('cannot resolve spec'); });
    const executor = vi.fn(async (_options: ExecuteTaskOptions) => ({ success: true }));

    const result = await executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor);

    expect(result.success).toBe(false);
    expect(executor).not.toHaveBeenCalled();
    expect(mockPersistTaskError).toHaveBeenCalledWith(expect.anything(), saved,
      expect.any(String), expect.any(String), expect.any(Error), { emitStatusLog: true });
    expect(mockPostExecutionFlow).not.toHaveBeenCalled();
  });

  it.each(['goal', 'standalone', 'no execution'] as const)('provides a task signal for %s', async (kind) => {
    const task = createTask('single-task');
    if (kind === 'goal') task.data = { ...task.data!, goal_id: goalId };
    if (kind === 'standalone') task.executionId = 'execution-a';
    const executor = vi.fn(async (_options: ExecuteTaskOptions) => ({ success: true }));
    await executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor);
    const signal = executor.mock.calls[0]![0].abortSignal;
    expect(signal === undefined).toBe(kind === 'no execution');
    expect(mockResolveTaskExecution.mock.calls[0]![2]).toBe(signal);
    if (kind !== 'goal') expect(goalDoubles.get).not.toHaveBeenCalled();
  });

  it.each(([false, true] as const).flatMap((owned) =>
    (['setup', 'workflow', 'post execution'] as const).map((phase) => ({ owned, phase }))))('preserves task stop through $phase (owned=$owned) and waits for that operation to finish', async ({ owned, phase }) => {
    const task = createTask('task-stop');
    task.executionId = 'execution-a';
    if (owned) task.data = { ...task.data!, goal_id: goalId };
    const update = mockUpdateRunningTaskExecution.getMockImplementation()!;
    mockUpdateRunningTaskExecution.mockImplementation((name, execution) => ({ ...update(name, execution), data: task.data }));
    const actual = await vi.importActual<typeof import('../features/tasks/execute/taskResultHandler.js')>('../features/tasks/execute/taskResultHandler.js');
    mockBuildTaskResult.mockImplementation(actual.buildTaskResult);
    const resolved = await mockResolveTaskExecution();
    mockResolveTaskExecution.mockClear();
    const release = createDeferred<void>();
    let signal: AbortSignal | undefined;
    const waitForRelease = async (observed: AbortSignal) => { signal = observed; await release.promise; };
    if (phase === 'setup') mockResolveTaskExecution.mockImplementationOnce(async (_task, _cwd, abortSignal: AbortSignal) => {
      await waitForRelease(abortSignal); return resolved;
    });
    if (phase === 'post execution') {
      mockResolveTaskExecution.mockResolvedValue({ ...resolved, isWorktree: true, branch: 'task/stop', worktreePath: '/project' });
      mockPostExecutionFlow.mockImplementationOnce(async (options: { abortSignal: AbortSignal }) => {
        await waitForRelease(options.abortSignal); return { prFailed: true, prError: 'generic error' };
      });
    }
    const executor = vi.fn(async (options: ExecuteTaskOptions) => {
      if (phase === 'workflow') await waitForRelease(options.abortSignal!);
      return { success: true };
    });
    const execution = executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor);
    try {
      await vi.waitFor(() => expect(signal).toBeDefined());
      expect(signal!.aborted).toBe(false);
      goalDoubles.tasks.mockReturnValue({ tasks: [{ name: task.name, goal_id: owned ? goalId : undefined, status: 'running',
        execution_id: 'execution-a', stop_request: { execution_id: 'execution-a' } }] });
      await vi.waitFor(() => expect(signal!.aborted).toBe(true), { timeout: 2000 });
      expect(mockPersistTaskResult).not.toHaveBeenCalled();
      expect(mockPersistTaskError).not.toHaveBeenCalled();
      release.resolve();
      const result = await execution;
      expect(result).toMatchObject({ success: false, completion: { success: false, interrupted: true,
        failureReason: expect.stringContaining('stopped by manager') } });
      const saved = phase === 'workflow' ? mockPersistTaskResult.mock.calls[0]![1].completion
        : mockPersistTaskError.mock.calls[0]![5].completion;
      expect(saved).toEqual(result.completion);
      expect(mockPersistPrFailedTaskResult).not.toHaveBeenCalled();
    } finally { release.resolve(); await execution; }
  });

  it('ends an already aborted goal task before workflow start with an interruption reason and run identity', async () => {
    goalDoubles.get.mockReturnValue({ ...goalRecord(), executionStatus: 'aborted' });
    const task = createTask('aborted-before-start');
    task.data = { ...task.data!, goal_id: goalId };
    const executor = vi.fn(async (_options: ExecuteTaskOptions) => ({ success: true }));
    const result = await executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor);
    expect(executor).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, runSlug: expect.any(String), completion: {
      success: false, interrupted: true, workflowResult: 'error', failureReason: expect.stringMatching(/goal.*abort|ゴール.*中止/iu),
      shaUnavailableReason: expect.any(String),
    } });
    expect(mockPersistTaskError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ runSlug: result.runSlug }), expect.any(String), expect.any(String), expect.anything(), expect.objectContaining({ completion: result.completion }));
  });

  it('observes goal abort during execution and preserves its reason when the provider returns a generic interruption', async () => {
    let saved: Goal = goalRecord();
    goalDoubles.get.mockImplementation(() => structuredClone(saved));
    const task = createTask('aborted-during-work');
    task.data = { ...task.data!, goal_id: goalId };
    const update = mockUpdateRunningTaskExecution.getMockImplementation()!;
    mockUpdateRunningTaskExecution.mockImplementation((name, execution) => ({ ...update(name, execution), data: task.data }));
    const actual = await vi.importActual<typeof import('../features/tasks/execute/taskResultHandler.js')>('../features/tasks/execute/taskResultHandler.js');
    mockBuildTaskResult.mockImplementation(actual.buildTaskResult);
    const work = createDeferred<WorkflowExecutionResult>();
    const executor = vi.fn((_options: ExecuteTaskOptions) => work.promise);
    const execution = executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor);
    try {
      await vi.waitFor(() => expect(executor).toHaveBeenCalledOnce());
      const signal = executor.mock.calls[0]![0].abortSignal;
      expect(signal).toBeDefined();
      expect(signal!.aborted).toBe(false);
      saved = { ...saved, executionStatus: 'aborted' };
      await vi.waitFor(() => expect(signal!.aborted).toBe(true), { timeout: 2000 });
      work.resolve({ success: false, interrupted: true, reason: 'Workflow interrupted' });
      const result = await execution;
      expect(result).toMatchObject({ success: false, runSlug: '20260216-task', completion: {
        success: false, interrupted: true, workflowResult: 'aborted', failureReason: expect.stringMatching(/goal.*abort|ゴール.*中止/iu),
      } });
      expect(mockPersistTaskResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ success: false, response: result.failureReason, completion: result.completion }), expect.anything());
    } finally {
      work.resolve({ success: false, interrupted: true, reason: 'Workflow interrupted' });
      await execution;
    }
  });

  it('does not save success after the goal is aborted while post execution is still pending', async () => {
    let saved: Goal = goalRecord();
    goalDoubles.get.mockImplementation(() => structuredClone(saved));
    const task = createTask('abort-before-publication');
    task.data = { ...task.data!, goal_id: goalId };
    const resolved = await mockResolveTaskExecution();
    mockResolveTaskExecution.mockClear();
    mockResolveTaskExecution.mockResolvedValue({ ...resolved, isWorktree: true, branch: 'task/abort', worktreePath: '/project' });
    const post = createDeferred<Record<string, never>>();
    mockPostExecutionFlow.mockReturnValueOnce(post.promise);
    const executor = vi.fn(async (_options: ExecuteTaskOptions) => ({ success: true }));
    const execution = executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor);
    try {
      await vi.waitFor(() => expect(mockPostExecutionFlow).toHaveBeenCalledOnce());
      saved = { ...saved, executionStatus: 'aborted' };
      await vi.waitFor(() => expect(mockPostExecutionFlow.mock.calls[0]![0].abortSignal?.aborted).toBe(true), { timeout: 2000 });
      post.resolve({});
      expect(await execution).toMatchObject({ success: false, completion: { success: false, interrupted: true, failureReason: expect.stringMatching(/goal.*abort|ゴール.*中止/iu) } });
      for (const call of mockPersistTaskResult.mock.calls) expect(call[1].success).toBe(false);
    } finally { post.resolve({}); await execution; }
  });

  it('records a post execution abort as a goal interruption instead of success or PR failure', async () => {
    let saved: Goal = goalRecord();
    goalDoubles.get.mockImplementation(() => structuredClone(saved));
    const task = createTask('abort-during-publication');
    task.data = { ...task.data!, goal_id: goalId };
    const update = mockUpdateRunningTaskExecution.getMockImplementation()!;
    mockUpdateRunningTaskExecution.mockImplementationOnce((name, execution) => ({ ...update(name, execution), data: task.data }));
    mockUpdateRunningTaskExecution.mockImplementationOnce((name, execution) => ({ ...update(name, execution), data: task.data }));
    const resolved = await mockResolveTaskExecution();
    mockResolveTaskExecution.mockClear();
    mockResolveTaskExecution.mockResolvedValue({ ...resolved, isWorktree: true, branch: 'task/abort', worktreePath: '/project' });
    const publication = createDeferred<void>();
    mockPostExecutionFlow.mockImplementationOnce(async (options: { abortSignal: AbortSignal }) => {
      await publication.promise;
      options.abortSignal.throwIfAborted();
      return {};
    });
    const executor = vi.fn(async (_options: ExecuteTaskOptions) => ({ success: true }));
    const execution = executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor);
    try {
      await vi.waitFor(() => expect(mockPostExecutionFlow).toHaveBeenCalledOnce());
      const signal = mockPostExecutionFlow.mock.calls[0]![0].abortSignal as AbortSignal;
      saved = { ...saved, executionStatus: 'aborted' };
      await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 2000 });
      publication.resolve();
      const result = await execution;

      expect(result).toMatchObject({ success: false, runSlug: resolved.reportDirName, completion: {
        success: false, interrupted: true, workflowResult: 'aborted', branch: 'task/abort', sha: 'a'.repeat(40),
        failureReason: expect.stringMatching(/goal.*abort|ゴール.*中止/iu),
      } });
      expect(mockPersistTaskError).toHaveBeenCalledExactlyOnceWith(
        expect.anything(), expect.objectContaining({ runSlug: result.runSlug, data: task.data }),
        expect.any(String), expect.any(String), signal.reason,
        expect.objectContaining({ completion: result.completion }),
      );
      expect(mockPersistTaskResult).not.toHaveBeenCalled();
      expect(mockPersistPrFailedTaskResult).not.toHaveBeenCalled();
    } finally {
      publication.resolve();
      await execution;
    }
  });

  it('does not treat a goal read failure as abort and observes the next saved state in the same execution', async () => {
    const task = createTask('goal-read-retry');
    task.data = { ...task.data!, goal_id: goalId };
    const work = createDeferred<WorkflowExecutionResult>();
    const executor = vi.fn((_options: ExecuteTaskOptions) => work.promise);
    const external = new AbortController();
    const execution = executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor, undefined, { abortSignal: external.signal });
    try {
      await vi.waitFor(() => expect(executor).toHaveBeenCalledOnce());
      const signal = executor.mock.calls[0]![0].abortSignal!;
      const reads = goalDoubles.get.mock.calls.length;
      goalDoubles.get.mockImplementationOnce(() => { throw new Error('Goal read temporarily unavailable'); });
      await vi.waitFor(() => expect(goalDoubles.get.mock.calls.length).toBeGreaterThan(reads), { timeout: 2000 });
      expect(signal.aborted).toBe(false);
      expect(mockPersistTaskError).not.toHaveBeenCalled();
      expect(mockPersistTaskResult).not.toHaveBeenCalled();
      goalDoubles.get.mockReturnValue({ ...goalRecord(), executionStatus: 'aborted' });
      await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 2000 });
      expect(external.signal.aborted).toBe(false);
    } finally {
      work.resolve({ success: false, interrupted: true, reason: 'Workflow interrupted' });
      await execution;
    }
  });

  it.each(['completed', 'failed', 'setup error'] as const)('stops observing the goal after task termination through %s', async (outcome) => {
    vi.useFakeTimers();
    try {
      let saved: Goal = goalRecord();
      goalDoubles.get.mockImplementation(() => structuredClone(saved));
      const task = createTask('finished-goal-task');
      task.data = { ...task.data!, goal_id: goalId };
      const executor = vi.fn(async (_options: ExecuteTaskOptions) => ({ success: outcome === 'completed', reason: 'workflow failed' }));
      if (outcome === 'setup error') mockResolveTaskExecution.mockRejectedValueOnce(new Error('setup failed'));
      await executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor);
      const reads = goalDoubles.get.mock.calls.length;
      expect(reads).toBeGreaterThan(0);
      saved = { ...saved, executionStatus: 'aborted' };
      await vi.advanceTimersByTimeAsync(10_000);
      expect(goalDoubles.get).toHaveBeenCalledTimes(reads);
      if (outcome !== 'setup error') expect(executor.mock.calls[0]![0].abortSignal!.aborted).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it.each([1, 2])('keeps the selected goal run ID for terminal persistence when running update %s fails', async (failedUpdate) => {
    const task = createTask('goal-task');
    task.data = { ...task.data!, goal_id: goalId };
    const update = mockUpdateRunningTaskExecution.getMockImplementation()!;
    let calls = 0;
    const error = new Error('injected running update failure');
    mockUpdateRunningTaskExecution.mockImplementation((name, execution) => {
      calls++;
      if (calls === failedUpdate) throw error;
      return { ...update(name, execution), data: task.data };
    });
    const executor = vi.fn();
    const result = await executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor);
    const selected = mockUpdateRunningTaskExecution.mock.calls[failedUpdate - 1]![1].runSlug;
    expect(selected).toEqual(failedUpdate === 1 ? expect.stringMatching(/^setup-/) : '20260216-task');
    expect(result).toMatchObject({ success: false, runSlug: selected, completion: { success: false, workflowResult: 'error' } });
    expect(mockPersistTaskError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ runSlug: selected, data: expect.objectContaining({ goal_id: goalId }) }),
      expect.any(String), expect.any(String), error, expect.objectContaining({ completion: result.completion }));
    expect(executor).not.toHaveBeenCalled();
  });

  it('should pass taskDisplayLabel from parallel options into executeWorkflow', async () => {
    const task = createTask('task-with-issue');
    const taskDisplayLabel = '#12345';
    const abortController = new AbortController();

    await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
      undefined,
      {
        abortSignal: abortController.signal,
        taskPrefix: taskDisplayLabel,
        taskColorIndex: 0,
        taskDisplayLabel,
      },
    );

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      taskDisplayLabel?: string;
      taskPrefix?: string;
      providerOptions?: unknown;
      providerOptionsSource?: string;
      providerOptionsOriginResolver?: (path: string) => string;
    };
    expect(workflowExecutionOptions?.taskDisplayLabel).toBe(taskDisplayLabel);
    expect(workflowExecutionOptions?.taskPrefix).toBe(taskDisplayLabel);
    expect(workflowExecutionOptions?.providerOptions).toEqual({
      claude: { sandbox: { allowUnsandboxedCommands: true } },
    });
    expect(workflowExecutionOptions?.providerOptionsSource).toBe('project');
    expect(workflowExecutionOptions?.providerOptionsOriginResolver?.('claude.sandbox.allowUnsandboxedCommands'))
      .toBe('local');
    expect(mockUpdateRunningTaskExecution).toHaveBeenCalledWith('task-with-issue', {
      runSlug: '20260216-task',
    });
  });

  it('should pass the resolved nested restart path into workflow execution', async () => {
    const task = createTask('task-with-nested-restart');
    const restartPoint = {
      stack: [
        { workflow: 'default', workflow_ref: 'default', step: 'delegate', kind: 'workflow_call' as const, call_instance: 1 as const },
        { workflow: 'coding', workflow_ref: 'coding', step: 'review', kind: 'agent' as const },
      ],
    };
    mockResolveTaskExecution.mockResolvedValueOnce({
      execCwd: '/project',
      workflowIdentifier: 'default',
      isWorktree: false,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
      reportDirName: '20260216-task-with-nested-restart',
      startStep: 'delegate',
      restartPoint,
    });

    await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
    );

    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      restartPoint?: typeof restartPoint;
      startStep?: string;
    };
    expect(workflowExecutionOptions.restartPoint).toEqual(restartPoint);
    expect(workflowExecutionOptions.startStep).toBe('delegate');
  });

  it('Given silent task adapter options, When a task is executed, Then outputMode reaches executeWorkflow', async () => {
    const task = createTask('task-silent-output');

    await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
      undefined,
      {
        outputMode: 'silent',
      } as never,
    );

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      outputMode?: string;
    };
    expect(workflowExecutionOptions?.outputMode).toBe('silent');
  });

  it('Given run context with git provider, When run-next executes a task, Then workflow execution receives the run context', async () => {
    const task = createTask('task-with-request-provider');
    const gitProvider = { provider: 'request' };

    await executeRunTaskAndCompleteWithRunOptions(
      task,
      createTaskRunnerMock() as never,
      '/project',
      undefined,
      { outputMode: 'silent' } as never,
      { gitProvider },
    );

    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockExecuteWorkflowForRun).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflowForRun.mock.calls[0]?.[4]).toEqual({ gitProvider });
  });

  it('Given silent task adapter options, When a worktree task succeeds, Then post execution and task result logs are muted', async () => {
    const task = createTask('task-silent-post-execution');
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      taskPrompt: undefined,
      reportDirName: '20260216-task-silent-post-execution',
      branch: 'takt/task-silent-post-execution',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockPostExecutionFlow.mockResolvedValue({ prUrl: 'https://github.com/org/repo/pull/1' });

    await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
      undefined,
      { outputMode: 'silent' } as never,
    );

    expect(mockPostExecutionFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        outputMode: 'silent',
      }),
    );
    expect(mockPersistTaskResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { emitStatusLog: false },
    );
  });

  it('Given task resolution enables auto PR for a branch, When workflow execution starts, Then loop analysis receives the resolved PR context', async () => {
    const task = createTask('task-with-loop-analysis-pr');
    const taskExecutor = vi.fn().mockResolvedValue({ success: true });
    const gitProvider = { name: 'request-provider' };
    mockResolveTaskExecution.mockResolvedValueOnce({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      reportDirName: '20260216-task-with-loop-analysis-pr',
      branch: 'takt/task-with-loop-analysis-pr',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
    });
    mockPostExecutionFlow.mockResolvedValueOnce({});

    await executeTaskAndCompleteWithDetailsWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
      taskExecutor,
      undefined,
      undefined,
      undefined,
      gitProvider,
    );

    const coordinator = mockCreateLoopAnalysisPublicationCoordinator.mock.results[0]?.value;
    expect(mockCreateLoopAnalysisPublicationCoordinator).toHaveBeenCalledWith(
      'takt/task-with-loop-analysis-pr',
    );
    expect(taskExecutor).toHaveBeenCalledWith(expect.objectContaining({
      loopAnalysisPublication: coordinator,
    }));
    expect(mockSettleLoopAnalysisPublication).toHaveBeenCalledWith(coordinator);
  });

  it('Given task auto PR publication is pending, When post execution has not completed, Then loop analysis publication remains unsettled', async () => {
    const task = createTask('task-with-pending-pr-publication');
    const taskExecutor = vi.fn().mockResolvedValue({ success: true });
    const postExecution = createDeferred<Record<string, never>>();
    mockResolveTaskExecution.mockResolvedValueOnce({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      reportDirName: '20260216-task-with-pending-pr-publication',
      branch: 'takt/task-with-pending-pr-publication',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
    });
    mockPostExecutionFlow.mockReturnValueOnce(postExecution.promise);

    const execution = executeTaskAndCompleteWithDetailsWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
      taskExecutor,
    );
    await vi.waitFor(() => {
      expect(mockPostExecutionFlow).toHaveBeenCalledOnce();
    });

    expect(mockSettleLoopAnalysisPublication).not.toHaveBeenCalled();

    postExecution.resolve({});
    await execution;

    const coordinator = mockCreateLoopAnalysisPublicationCoordinator.mock.results[0]?.value;
    expect(mockSettleLoopAnalysisPublication).toHaveBeenCalledOnce();
    expect(mockSettleLoopAnalysisPublication).toHaveBeenCalledWith(coordinator);
  });

  it.each([
    {
      label: 'the workflow exceeds its iteration limit',
      runResult: {
        success: false,
        exceeded: true,
        exceededInfo: {
          currentStep: 'review',
          newMaxSteps: 4,
          currentIteration: 3,
        },
      },
      postResult: {},
    },
    {
      label: 'the workflow fails',
      runResult: { success: false, reason: 'workflow failed' },
      postResult: {},
    },
    {
      label: 'post execution fails',
      runResult: { success: true },
      postResult: { taskFailed: true, taskError: 'post execution failed' },
    },
    {
      label: 'PR creation fails',
      runResult: { success: true },
      postResult: { prFailed: true, prError: 'PR creation failed' },
    },
  ])('Given auto PR is enabled, When $label, Then loop analysis publication is settled', async ({ runResult, postResult }) => {
    const task = createTask('task-publication-settlement');
    const taskExecutor = vi.fn().mockResolvedValue(runResult);
    mockResolveTaskExecution.mockResolvedValueOnce({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      reportDirName: '20260216-task-publication-settlement',
      branch: 'takt/task-publication-settlement',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
    });
    mockPostExecutionFlow.mockResolvedValue(postResult);

    await executeTaskAndCompleteWithDetailsWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
      taskExecutor,
    );

    const coordinator = mockCreateLoopAnalysisPublicationCoordinator.mock.results[0]?.value;
    expect(mockSettleLoopAnalysisPublication).toHaveBeenCalledOnce();
    expect(mockSettleLoopAnalysisPublication).toHaveBeenCalledWith(coordinator);
  });

  it('Given silent task adapter options, When workflow execution fails, Then failure task result logs are muted', async () => {
    const task = createTask('task-silent-failure');
    mockExecuteWorkflow.mockResolvedValue({ success: false, reason: 'review rejected' });
    mockBuildTaskResult.mockReturnValue({ task, success: false });

    await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
      undefined,
      { outputMode: 'silent' } as never,
    );

    expect(mockPersistTaskResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { emitStatusLog: false },
    );
  });

  it('Given silent task adapter options, When workflow exceeds the iteration limit, Then exceeded logs are muted', async () => {
    const task = createTask('task-silent-exceeded');
    mockExecuteWorkflow.mockResolvedValue({
      success: false,
      exceeded: true,
      exceededInfo: {
        currentStep: 'review',
        newMaxSteps: 60,
        currentIteration: 50,
      },
    });

    await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
      undefined,
      { outputMode: 'silent' } as never,
    );

    expect(mockPersistExceededTaskResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        currentStep: 'review',
      }),
      expect.anything(),
      { emitStatusLog: false },
    );
  });

  it('Given silent task adapter options, When PR creation fails after task success, Then PR failure logs are muted', async () => {
    const task = createTask('task-silent-pr-failed');
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      taskPrompt: undefined,
      reportDirName: '20260216-task-silent-pr-failed',
      branch: 'takt/task-silent-pr-failed',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockPostExecutionFlow.mockResolvedValue({
      prFailed: true,
      prError: 'Failed to create pull request.',
    });

    await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
      undefined,
      { outputMode: 'silent' } as never,
    );

    expect(mockPersistPrFailedTaskResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'Failed to create pull request.',
      { emitStatusLog: false },
    );
  });

  it('Given silent task adapter options, When task resolution throws, Then error logs are muted', async () => {
    const task = createTask('task-silent-error');
    mockResolveTaskExecution.mockRejectedValue(new Error('resolve failed'));

    await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
      undefined,
      { outputMode: 'silent' } as never,
    );

    expect(mockPersistTaskError).toHaveBeenCalledWith(
      expect.anything(),
      task,
      expect.any(String),
      expect.any(String),
      expect.any(Error),
      { emitStatusLog: false },
    );
  });

  it('should pass providerRouting from resolved config into executeWorkflow', async () => {
    const providerRouting = {
      personas: {
        coder: { provider: 'codex', model: 'gpt-5' },
      },
      tags: {
        implementation: { provider: 'opencode', model: 'qwen3-coder-next' },
      },
      steps: {
        implement: { provider: 'claude' },
      },
    };
    mockResolveWorkflowConfigValues.mockReturnValueOnce({
      language: 'en',
      personaProviders: {},
      providerRouting,
      providerProfiles: {},
    });

    await executeTask({
      task: 'Task: provider routing',
      cwd: '/project',
      projectCwd: '/project',
      workflowIdentifier: 'default',
    });

    expect(mockResolveWorkflowConfigValues).toHaveBeenCalledWith(
      '/project',
      ['language', 'personaProviders', 'providerRouting', 'providerProfiles'],
    );
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      providerRouting?: unknown;
    };
    expect(workflowExecutionOptions?.providerRouting).toEqual(providerRouting);
  });

  it('should pass assistant provider config as report fallback provider into executeWorkflow', async () => {
    mockLoadProjectConfig.mockReturnValueOnce({
      provider: 'opencode',
      model: 'opencode/qwen3-coder-next',
      taktProviders: {
        assistant: {
          provider: 'mock',
          model: 'mock-report-model',
        },
      },
    });
    mockLoadGlobalConfig.mockReturnValueOnce({
      provider: 'claude',
      model: 'global-claude-model',
      taktProviders: {
        assistant: {
          provider: 'codex',
          model: 'global-codex-model',
        },
      },
    });

    await executeTask({
      task: 'Task: report fallback provider',
      cwd: '/project',
      projectCwd: '/project',
      workflowIdentifier: 'default',
      agentOverrides: {
        provider: 'opencode',
        model: 'opencode/qwen3-coder-next',
      },
    });

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      reportFallbackProvider?: unknown;
    };
    expect(workflowExecutionOptions.reportFallbackProvider).toEqual({
      provider: 'mock',
      model: 'mock-report-model',
    });
  });

  it('should pass global assistant provider config as report fallback provider when project assistant is absent', async () => {
    mockLoadProjectConfig.mockReturnValueOnce({
      provider: 'opencode',
      model: 'opencode/qwen3-coder-next',
      taktProviders: undefined,
    });
    mockLoadGlobalConfig.mockReturnValueOnce({
      provider: 'claude',
      model: 'global-claude-model',
      taktProviders: {
        assistant: {
          provider: 'codex',
          model: 'global-codex-report-model',
        },
      },
    });

    await executeTask({
      task: 'Task: global report fallback provider',
      cwd: '/project',
      projectCwd: '/project',
      workflowIdentifier: 'default',
      agentOverrides: {
        provider: 'opencode',
        model: 'opencode/qwen3-coder-next',
      },
    });

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      reportFallbackProvider?: unknown;
    };
    expect(workflowExecutionOptions.reportFallbackProvider).toEqual({
      provider: 'codex',
      model: 'global-codex-report-model',
    });
  });

  it('should not use top-level provider config as report fallback provider', async () => {
    mockLoadProjectConfig.mockReturnValueOnce({
      provider: 'opencode',
      model: 'opencode/qwen3-coder-next',
      taktProviders: undefined,
    });
    mockLoadGlobalConfig.mockReturnValueOnce({
      provider: 'claude',
      model: 'global-claude-model',
      taktProviders: undefined,
    });

    await executeTask({
      task: 'Task: no report fallback provider',
      cwd: '/project',
      projectCwd: '/project',
      workflowIdentifier: 'default',
      agentOverrides: {
        provider: 'opencode',
        model: 'opencode/qwen3-coder-next',
      },
    });

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      reportFallbackProvider?: unknown;
    };
    expect(workflowExecutionOptions.reportFallbackProvider).toBeUndefined();
  });

  it('should merge provider profile overrides with runtime defaults taking priority', async () => {
    const configProviderProfiles: ProviderPermissionProfiles = {
      codex: {
        defaultPermissionMode: 'full',
        stepPermissionOverrides: {
          worker: 'full',
          judge: 'edit',
        },
      },
    };
    const runtimeProviderProfileOverrides: ProviderPermissionProfiles = {
      codex: {
        defaultPermissionMode: 'edit',
        stepPermissionOverrides: {
          judge: 'readonly',
          replan: 'readonly',
        },
      },
      claude: {
        defaultPermissionMode: 'edit',
        stepPermissionOverrides: {
          judge: 'readonly',
        },
      },
    };
    mockResolveWorkflowConfigValues.mockReturnValueOnce({
      language: 'en',
      personaProviders: {},
      providerRouting: {},
      providerProfiles: configProviderProfiles,
    });

    await executeTask({
      task: 'Task: provider profile overrides',
      cwd: '/project',
      projectCwd: '/project',
      workflowIdentifier: 'default',
      providerProfileOverrides: runtimeProviderProfileOverrides,
    });

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      providerProfiles?: ProviderPermissionProfiles;
    };
    expect(workflowExecutionOptions.providerProfiles?.codex).toEqual({
      defaultPermissionMode: 'edit',
      stepPermissionOverrides: {
        worker: 'full',
        judge: 'readonly',
        replan: 'readonly',
      },
    });
    expect(workflowExecutionOptions.providerProfiles?.claude).toEqual({
      defaultPermissionMode: 'edit',
      stepPermissionOverrides: {
        judge: 'readonly',
      },
    });
  });

  it('should pass ignoreIterationLimit from run execution context into executeWorkflow', async () => {
    const task = createTask('task-ignore-exceed');

    await executeRunTaskAndCompleteWithRunOptions(
      task,
      createTaskRunnerMock() as never,
      '/project',
      undefined,
      undefined,
      { ignoreIterationLimit: true },
    );

    expect(mockExecuteWorkflowForRun).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    const workflowExecutionOptions = mockExecuteWorkflowForRun.mock.calls[0]?.[3] as {
      projectCwd?: string;
    };
    const runContext = mockExecuteWorkflowForRun.mock.calls[0]?.[4] as {
      ignoreIterationLimit?: boolean;
    };
    expect(workflowExecutionOptions?.projectCwd).toBe('/project');
    expect(runContext?.ignoreIterationLimit).toBe(true);
  });

  it('should pass run taskContext into task execution resolution', async () => {
    const task = createTask('task-runtime-context');
    const taskContext = {
      branch: 'takt/938/add-mcp',
      baseBranch: 'main',
      prNumber: 938,
    };

    await executeRunTaskAndCompleteWithRunOptions(
      task,
      createTaskRunnerMock() as never,
      '/project',
      undefined,
      undefined,
      { taskContext },
    );

    expect(mockResolveTaskExecution).toHaveBeenCalledWith(
      task,
      '/project',
      undefined,
      { taskContext },
    );
  });

  it('should not pass config provider/model to executeWorkflow when agent overrides are absent', async () => {
    const task = createTask('task-with-defaults');

    await executeTask({
      task: task.content,
      cwd: '/project',
      projectCwd: '/project',
      workflowIdentifier: 'default',
    });

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      provider?: string;
      model?: string;
    };
    expect(workflowExecutionOptions?.provider).toBeUndefined();
    expect(workflowExecutionOptions?.model).toBeUndefined();
  });

  it('should pass agent overrides to executeWorkflow when provided', async () => {
    const task = createTask('task-with-overrides');

    await executeTask({
      task: task.content,
      cwd: '/project',
      projectCwd: '/project',
      workflowIdentifier: 'default',
      agentOverrides: {
        provider: 'codex',
        model: 'gpt-5.3-codex',
      },
    });

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      provider?: string;
      model?: string;
    };
    expect(workflowExecutionOptions?.provider).toBe('codex');
    expect(workflowExecutionOptions?.model).toBe('gpt-5.3-codex');
  });

  it('should build trace task metadata from execute task context inside tasks feature', async () => {
    await executeTask({
      task: 'Fix the branch-specific bug',
      cwd: '/project',
      projectCwd: '/project',
      workflowIdentifier: 'default',
      traceTaskContext: {
        issueNumber: 827,
        prNumber: 826,
        branch: 'takt/827/trace-metadata',
        baseBranch: 'main',
        taskSlug: 'trace-metadata',
        worktreePath: '/project/.takt/worktrees/trace-metadata',
      },
    });

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      traceTaskMetadata?: unknown;
    };
    expect(workflowExecutionOptions?.traceTaskMetadata).toEqual({
      taskSlug: 'trace-metadata',
      taskSummary: 'Fix the branch-specific bug',
      taskSource: 'issue',
      issueNumber: 827,
      prNumber: 826,
      gitBranch: 'takt/827/trace-metadata',
      gitBaseBranch: 'main',
      worktreePath: '/project/.takt/worktrees/trace-metadata',
    });
  });

  it('should include saved context_pr_number in trace task metadata after task resolution', async () => {
    const task = {
      ...createTask('task-with-saved-pr-context'),
      data: {
        task: 'Task: task-with-saved-pr-context',
        workflow: 'default',
        context_pr_number: 938,
      },
    };
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/project',
      workflowIdentifier: 'default',
      isWorktree: false,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
      taskPrompt: undefined,
      reportDirName: '20260702-task-with-saved-pr-context',
      branch: undefined,
      worktreePath: undefined,
      baseBranch: undefined,
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
      prNumber: 938,
    });

    await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
    );

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      traceTaskMetadata?: unknown;
    };
    expect(workflowExecutionOptions?.traceTaskMetadata).toMatchObject({
      taskName: 'task-with-saved-pr-context',
      taskSummary: 'Task: task-with-saved-pr-context',
      taskSource: 'manual',
      prNumber: 938,
    });
  });

  it('should reject conflicting trace task metadata inputs before workflow execution', async () => {
    await expect(executeTask({
      task: 'Fix the branch-specific bug',
      cwd: '/project',
      projectCwd: '/project',
      workflowIdentifier: 'default',
      traceTaskMetadata: {
        taskSummary: 'prebuilt metadata',
      },
      traceTaskContext: {
        issueNumber: 827,
      },
    })).rejects.toThrow('Use either traceTaskMetadata or traceTaskContext, not both');

    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  it('should pass only currentTaskIssueNumber to executeWorkflow for system-step context', async () => {
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/project',
      workflowIdentifier: 'default',
      isWorktree: false,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
      taskPrompt: undefined,
      reportDirName: '20260216-task',
      branch: undefined,
      worktreePath: undefined,
      baseBranch: undefined,
      startStep: undefined,
      retryNote: undefined,
      issueNumber: 586,
    });

    await executeAndCompleteTaskWithoutWorkflow(
      createTask('task-with-issue-context'),
      createTaskRunnerMock() as never,
      '/project',
    );

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      currentTaskIssueNumber?: number;
      currentTaskName?: string;
    };
    expect(workflowExecutionOptions?.currentTaskIssueNumber).toBe(586);
    expect('currentTaskName' in (workflowExecutionOptions ?? {})).toBe(false);
  });

  it('should pass trace task metadata from task records and resolved execution into executeWorkflow', async () => {
    const task = {
      ...createTask('task-with-trace-metadata'),
      slug: 'trace-metadata',
      summary: 'Add trace task metadata',
      worktreePath: '/old/worktree/path',
      data: {
        task: 'Add trace task metadata',
        workflow: 'default',
        source: 'pr_review' as const,
        pr_number: 826,
        issue: 827,
        branch: 'takt/old-branch',
        base_branch: 'develop',
      },
    };
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      taskPrompt: undefined,
      reportDirName: '20260614-091130-task-with-trace-metadata',
      branch: 'takt/827/trace-metadata',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: 827,
    });

    await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
    );

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      currentTaskIssueNumber?: number;
      traceTaskMetadata?: unknown;
    };
    expect(workflowExecutionOptions?.currentTaskIssueNumber).toBe(827);
    expect(workflowExecutionOptions?.traceTaskMetadata).toEqual({
      taskName: 'task-with-trace-metadata',
      taskSlug: 'trace-metadata',
      taskSummary: 'Add trace task metadata',
      taskSource: 'pr_review',
      issueNumber: 827,
      prNumber: 826,
      gitBranch: 'takt/827/trace-metadata',
      gitBaseBranch: 'main',
      worktreePath: '/worktree/clone',
    });
  });

  it.each([undefined, 'from_pr'] as const)('should select Caccia from the saved execution source: %s', async (executionSource) => {
    const prContext = {
      source: 'pr_review' as const,
      prNumber: 826,
      baseBranch: 'release/2026.07',
      headBranch: 'takt/826/pr-context',
      baseBranchSource: 'pull_request' as const,
    };
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
      reportDirName: '20260726-pr-context',
      worktreePath: '/worktree/clone',
      branch: prContext.headBranch,
      baseBranch: prContext.baseBranch,
      prContext,
    });

    const task = createTask('task-with-pr-context');
    task.data = { ...task.data!, source: 'pr_review', pr_number: 826,
      branch: prContext.headBranch, base_branch: prContext.baseBranch,
      caccia_execution_source: executionSource };
    await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
    );

    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      prContext?: unknown;
      cacciaExecutionSource?: string;
    };
    expect(workflowExecutionOptions.prContext).toEqual(prContext);
    expect(workflowExecutionOptions.cacciaExecutionSource).toBe(executionSource);
  });

  it('should use saved summary for task_dir task trace metadata', async () => {
    const task = {
      ...createTask('task-dir-trace-metadata'),
      summary: 'Saved task directory summary',
      taskDir: '.takt/tasks/task-dir-trace-metadata',
      content: 'Implement using only the files in `.takt/runs/context/task`.',
      data: {
        task: 'Implement using only the files in `.takt/runs/context/task`.',
        workflow: 'default',
        source: 'issue' as const,
        issue: 827,
      },
    };

    await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
    );

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const workflowExecutionOptions = mockExecuteWorkflow.mock.calls[0]?.[3] as {
      traceTaskMetadata?: unknown;
    };
    expect(workflowExecutionOptions?.traceTaskMetadata).toMatchObject({
      taskName: 'task-dir-trace-metadata',
      taskSummary: 'Saved task directory summary',
      taskSource: 'issue',
      issueNumber: 827,
    });
  });

  it('should resolve workflow paths relative to execCwd when running inside a worktree', async () => {
    mockLoadWorkflowByIdentifier.mockReturnValue({
      name: 'worktree-default',
      steps: [],
    });
    mockIsWorkflowPath.mockReturnValue(true);

    await executeTask({
      task: 'Task: worktree lookup',
      cwd: '/project/.takt/worktrees/task-a',
      projectCwd: '/project',
      workflowIdentifier: './.takt/workflows/default.yaml',
    });

    expect(mockLoadWorkflowByIdentifier).toHaveBeenCalledWith(
      './.takt/workflows/default.yaml',
      '/project',
      expect.objectContaining({ lookupCwd: '/project/.takt/worktrees/task-a',
        workflowSystemCommandsPolicy: { customScripts: false },
      }),
    );
    expect(mockExecuteWorkflow.mock.calls[0]?.[0]).toMatchObject({
      name: 'worktree-default',
    });
  });

  it.each([
    { cwd: '/project', global: false, project: true, expected: true },
    { cwd: '/project', global: true, project: true, expected: true },
    { cwd: '/project', global: true, project: false, expected: false },
    { cwd: '/clone', global: false, project: true, expected: true },
    { cwd: '/clone', global: true, project: false, expected: false },
  ])('passes resolved PR command permission $expected for $cwd ($global/$project)', async ({ cwd, global, project, expected }) => {
    mockLoadGlobalConfig.mockReturnValue({ workflowSystemCommands: { customScripts: global } });
    mockLoadProjectConfig.mockReturnValue({ workflowSystemCommands: { customScripts: project } });
    await executeTask({
      task: 'Review PR', cwd, projectCwd: '/project', workflowIdentifier: 'review',
      prContext: { source: 'pr_review', prNumber: 1905, baseBranch: 'main', headBranch: 'feature/pr',
        baseBranchSource: 'pull_request' },
    });
    expect(mockLoadWorkflowByIdentifier).toHaveBeenCalledWith('review', '/project', expect.objectContaining({
      workflowSystemCommandsPolicy: { customScripts: expected },
    }));
    expect(mockExecuteWorkflow.mock.calls[0]?.[3]).toMatchObject({
      workflowSystemCommandsPolicy: { customScripts: expected },
    });
  });

  it('should execute privileged worktree workflows when explicitly selected', async () => {
    const workflow = attachWorkflowTrustInfo(attachWorkflowSourcePath({
      name: 'worktree-privileged',
      runtime: {
        prepare: ['node'],
      },
      steps: [
        {
          name: 'review',
          kind: 'agent',
          persona: 'reviewer',
          personaDisplayName: 'reviewer',
          instruction: 'Review',
          passPreviousResponse: true,
        },
      ],
      initialStep: 'review',
      maxSteps: 3,
    }, '/project/.takt/worktrees/task-a/.takt/workflows/worktree-privileged.yaml'), {
      source: 'worktree',
      sourcePath: '/project/.takt/worktrees/task-a/.takt/workflows/worktree-privileged.yaml',
      isProjectTrustRoot: false,
      isProjectWorkflowRoot: false,
    });
    mockLoadWorkflowByIdentifier.mockReturnValue(workflow);

    await expect(executeTask({
      task: 'Task: worktree trust boundary',
      cwd: '/project/.takt/worktrees/task-a',
      projectCwd: '/project',
      workflowIdentifier: './.takt/workflows/worktree-privileged.yaml',
    })).resolves.toBe(true);
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow.mock.calls[0]?.[0]).toEqual(workflow);
  });

  it('should execute allow_git_commit worktree workflows when explicitly selected', async () => {
    const workflow = attachWorkflowTrustInfo(attachWorkflowSourcePath({
      name: 'worktree-commit',
      steps: [
        {
          name: 'review',
          kind: 'agent',
          persona: 'reviewer',
          personaDisplayName: 'reviewer',
          instruction: 'Review',
          allowGitCommit: true,
          passPreviousResponse: true,
        },
      ],
      initialStep: 'review',
      maxSteps: 3,
    }, '/project/.takt/worktrees/task-a/.takt/workflows/worktree-commit.yaml'), {
      source: 'worktree',
      sourcePath: '/project/.takt/worktrees/task-a/.takt/workflows/worktree-commit.yaml',
      isProjectTrustRoot: false,
      isProjectWorkflowRoot: false,
    });
    mockLoadWorkflowByIdentifier.mockReturnValue(workflow);

    await expect(executeTask({
      task: 'Task: worktree trust boundary',
      cwd: '/project/.takt/worktrees/task-a',
      projectCwd: '/project',
      workflowIdentifier: './.takt/workflows/worktree-commit.yaml',
    })).resolves.toBe(true);
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow.mock.calls[0]?.[0]).toEqual(workflow);
  });

  it('should report a missing named workflow without executing it', async () => {
    mockLoadWorkflowByIdentifier.mockReturnValueOnce(undefined);

    const result = await executeTask({
      task: 'Task: missing workflow',
      cwd: '/project',
      projectCwd: '/project',
      workflowIdentifier: 'missing-workflow',
    });

    expect(result).toBe(false);
    expect(mockError).toHaveBeenCalledWith(expect.stringContaining('missing-workflow'));
    expect(mockInfo).toHaveBeenCalled();
  });

  it('should use workflow file terminology when workflow path is missing', async () => {
    mockLoadWorkflowByIdentifier.mockReturnValueOnce(undefined);
    mockIsWorkflowPath.mockReturnValueOnce(true);

    const result = await executeTask({
      task: 'Task: missing workflow file',
      cwd: '/project',
      projectCwd: '/project',
      workflowIdentifier: './custom-workflow.yaml',
    });

    expect(result).toBe(false);
    expect(mockError).toHaveBeenCalledWith(expect.stringContaining('./custom-workflow.yaml'));
    expect(mockInfo).not.toHaveBeenCalled();
  });

  it('should sanitize workflow identifiers in terminal errors', async () => {
    mockLoadWorkflowByIdentifier.mockReturnValueOnce(undefined);

    const result = await executeTask({
      task: 'Task: missing workflow',
      cwd: '/project',
      projectCwd: '/project',
      workflowIdentifier: 'bad\x1b[31m-name\n',
    });

    expect(result).toBe(false);
    expect(mockError).toHaveBeenCalledWith(expect.stringContaining('bad-name\\n'));
    expect(mockError.mock.calls.flat().join('')).not.toContain('\\x1b');
  });

  it('should mark task as pr_failed when PR creation fails', async () => {
    const task = createTask('task-with-pr-failure');
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      taskPrompt: undefined,
      reportDirName: '20260216-task-with-pr-failure',
      branch: 'takt/task-with-pr-failure',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockExecuteWorkflow.mockResolvedValue({ success: true });
    mockPostExecutionFlow.mockResolvedValue({ prFailed: true, prError: 'Base ref must be a branch' });

    const result = await executeAndCompleteTaskWithoutWorkflow(task, createTaskRunnerMock() as never, '/project');

    expect(result).toBe(true);
    expect(mockBuildTaskResult).toHaveBeenCalledWith(
      expect.objectContaining({
        runResult: expect.objectContaining({ success: true }),
      }),
    );
    expect(mockPersistPrFailedTaskResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'Base ref must be a branch',
      { emitStatusLog: true },
    );
    expect(mockPersistTaskResult).not.toHaveBeenCalled();
  });

  it('should expose PR creation failure in the detailed task result', async () => {
    const task = createTask('task-with-pr-failure-details');
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      taskPrompt: undefined,
      reportDirName: '20260216-task-with-pr-failure-details',
      branch: 'takt/task-with-pr-failure-details',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockExecuteWorkflow.mockResolvedValue({ success: true });
    mockPostExecutionFlow.mockResolvedValue({ prFailed: true, prError: 'Base ref must be a branch' });

    const result = await executeTaskAndCompleteWithDetailsWithoutWorkflow(
      task,
      createTaskRunnerMock(),
      '/project',
      mockExecuteWorkflow,
    );

    expect(result.success).toBe(true);
    expect(result.prFailed).toBe(true);
    expect(result.postExecutionFailureReason).toBe('Base ref must be a branch');
  });

  it('should persist full projectDir pushBranch non-fast-forward diagnostics in pr_failed', async () => {
    const task = createTask('task-projectdir-nff');
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
      taskPrompt: undefined,
      reportDirName: '20260216-task-projectdir-nff',
      branch: 'takt/task-projectdir-nff',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockExecuteWorkflow.mockResolvedValue({ success: true });
    const prError =
      'Failed to push branch to origin. Command failed: git push\n' +
      '! [rejected] (non-fast-forward)\n' +
      'Push rejected (non-fast-forward): remote is ahead; resync or recreate worktree; stale local branch may apply.';
    mockPostExecutionFlow.mockResolvedValue({ prFailed: true, prError });

    const result = await executeAndCompleteTaskWithoutWorkflow(task, createTaskRunnerMock() as never, '/project');

    expect(result).toBe(true);
    expect(mockPersistPrFailedTaskResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      prError,
      { emitStatusLog: true },
    );
    expect(mockPersistTaskResult).not.toHaveBeenCalled();
  });

  it('should mark task as completed when PR creation succeeds', async () => {
    const task = createTask('task-with-pr-success');
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      taskPrompt: undefined,
      reportDirName: '20260216-task-with-pr-success',
      branch: 'takt/task-with-pr-success',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockExecuteWorkflow.mockResolvedValue({ success: true });
    mockPostExecutionFlow.mockResolvedValue({ prUrl: 'https://github.com/org/repo/pull/1' });

    const result = await executeAndCompleteTaskWithoutWorkflow(task, createTaskRunnerMock() as never, '/project');

    expect(result).toBe(true);
    expect(mockBuildTaskResult).toHaveBeenCalledWith(
      expect.objectContaining({
        runResult: expect.objectContaining({ success: true }),
        prUrl: 'https://github.com/org/repo/pull/1',
      }),
    );
  });

  it('should resolve PR issue metadata using project cwd in worktree mode', async () => {
    const task = createTask('task-with-issue-pr');
    const issue = { number: 18, title: 'Issue', body: 'Body', labels: [], comments: [] };

    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      taskPrompt: undefined,
      reportDirName: '20260216-task-with-issue-pr',
      branch: 'takt/18/task-with-issue-pr',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: 18,
    });
    mockResolveTaskIssue.mockReturnValue([issue]);
    mockPostExecutionFlow.mockResolvedValue({ prUrl: 'https://github.com/org/repo/pull/18' });

    const result = await executeAndCompleteTaskWithoutWorkflow(task, createTaskRunnerMock() as never, '/project');

    expect(result).toBe(true);
    expect(mockResolveTaskIssue).toHaveBeenCalledWith(18, '/project');
    expect(mockPostExecutionFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        execCwd: '/worktree/clone',
        projectCwd: '/project',
        issues: [issue],
      }),
    );
  });

  it('should pass request git provider into issue resolution and post execution', async () => {
    const task = createTask('task-request-provider');
    const requestProvider = {
      checkCliStatus: vi.fn(),
      fetchIssue: vi.fn(),
    };
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      taskPrompt: undefined,
      reportDirName: '20260702-task-request-provider',
      branch: 'takt/task-request-provider',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: 938,
    });
    mockResolveTaskIssue.mockReturnValue(undefined);
    mockPostExecutionFlow.mockResolvedValue({ prUrl: 'https://github.com/org/repo/pull/938' });

    const result = await executeRunTaskAndCompleteWithRunOptions(
      task,
      createTaskRunnerMock(),
      '/project',
      undefined,
      undefined,
      { gitProvider: requestProvider },
    );

    expect(result).toBe(true);
    expect(mockResolveTaskIssue).toHaveBeenCalledWith(938, '/project', requestProvider);
    expect(mockPostExecutionFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        gitProvider: requestProvider,
      }),
    );
  });

  it.each([false, true])('passes publication settings and the executed workflow Caccia decision to post-processing (%s)', async (workflowHasCaccia) => {
    const task = createTask('task-publish-origin');
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      taskPrompt: undefined,
      reportDirName: '20260216-task-publish-origin',
      branch: 'takt/task-publish-origin',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockExecuteWorkflow.mockResolvedValue({ success: true, workflowHasCaccia });
    mockPostExecutionFlow.mockResolvedValue({});

    const result = await executeAndCompleteTaskWithoutWorkflow(task, createTaskRunnerMock() as never, '/project');

    expect(result).toBe(true);
    expect(mockPostExecutionFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldCreatePr: false,
        shouldPublishBranchToOrigin: true,
        branch: 'takt/task-publish-origin',
        execCwd: '/worktree/clone',
        workflowHasCaccia,
      }),
    );
  });

  it('should pass managedPr from resolveTaskExecution into postExecutionFlow', async () => {
    const task = createTask('task-managed-pr');
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      managedPr: true,
      draftPr: false,
      shouldPublishBranchToOrigin: true,
      taskPrompt: undefined,
      reportDirName: '20260216-task-managed-pr',
      branch: 'takt/task-managed-pr',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockExecuteWorkflow.mockResolvedValue({ success: true });
    mockPostExecutionFlow.mockResolvedValue({});

    const result = await executeAndCompleteTaskWithoutWorkflow(task, createTaskRunnerMock() as never, '/project');

    expect(result).toBe(true);
    expect(mockPostExecutionFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldCreatePr: true,
        managedPr: true,
        branch: 'takt/task-managed-pr',
      }),
    );
  });

  it('should pass an externally triggered abort signal into postExecutionFlow', async () => {
    const task = createTask('task-caccia-abort-signal');
    const controller = new AbortController();
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
      taskPrompt: undefined,
      reportDirName: '20260216-task-caccia-abort-signal',
      branch: 'takt/task-caccia-abort-signal',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockExecuteWorkflow.mockImplementationOnce(async () => {
      controller.abort();
      return { success: true };
    });
    mockPostExecutionFlow.mockResolvedValue({});

    const result = await executeAndCompleteTaskWithoutWorkflow(
      task,
      createTaskRunnerMock() as never,
      '/project',
      undefined,
      { abortSignal: controller.signal },
    );

    const postExecutionOptions = mockPostExecutionFlow.mock.calls[0]?.[0] as {
      abortSignal?: AbortSignal;
    };
    expect(result).toBe(true);
    expect(postExecutionOptions.abortSignal?.aborted).toBe(true);
  });

  it('passes the same parent task label and color to workflow execution and PR post execution', async () => {
    const task = createTask('parent-task-with-long-name');
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone', workflowIdentifier: 'default', isWorktree: true,
      autoPr: true, draftPr: false, managedPr: false, shouldPublishBranchToOrigin: true,
      reportDirName: 'parent-display-run', branch: 'takt/parent-display',
      worktreePath: '/worktree/clone', baseBranch: 'main',
    });
    const display = { outputMode: 'terminal', taskPrefix: task.name, taskDisplayLabel: 'parent-display-label', taskColorIndex: 2 };
    await executeAndCompleteTaskWithoutWorkflow(task, createTaskRunnerMock(), '/project', undefined, display);
    expect(mockExecuteWorkflow).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), '/worktree/clone', expect.objectContaining(display),
    );
    expect(mockPostExecutionFlow).toHaveBeenCalledWith(expect.objectContaining(display));
  });

  it('should pass order content from task spec into postExecutionFlow', async () => {
    const task = createTask('task-order-content');
    task.taskDir = '.takt/tasks/task-order-content';
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      reportDirName: '20260216-task-order-content',
      taskSpec: {
        runSlug: '20260216-task-order-content',
        sourceTaskDir: '/project/.takt/tasks/task-order-content',
        taskPrompt: 'Use the task spec.',
        orderContent: '## Task\n\nUse the full order.md content.',
        stagedOrderContent: '## Task\n\nUse the full order.md content.',
      },
      branch: 'takt/task-order-content',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockExecuteWorkflow.mockResolvedValue({ success: true });
    mockPostExecutionFlow.mockResolvedValue({});

    const result = await executeAndCompleteTaskWithoutWorkflow(task, createTaskRunnerMock() as never, '/project');

    expect(result).toBe(true);
    expect(resolveTaskSpecForExecution).not.toHaveBeenCalled();
    expect(mockPostExecutionFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        orderContent: '## Task\n\nUse the full order.md content.',
      }),
    );
  });

  it('should mark task as pr_failed when origin push fails for shouldPublishBranchToOrigin without auto_pr', async () => {
    const task = createTask('task-pr-style-push-failure');
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: true,
      taskPrompt: undefined,
      reportDirName: '20260216-task-pr-style-push-failure',
      branch: 'takt/task-pr-style-push-failure',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockExecuteWorkflow.mockResolvedValue({ success: true });
    mockPostExecutionFlow.mockResolvedValue({
      prFailed: true,
      prError: 'Failed to push branch to origin. non-fast-forward',
    });

    const result = await executeAndCompleteTaskWithoutWorkflow(task, createTaskRunnerMock() as never, '/project');

    expect(result).toBe(true);
    expect(mockPersistPrFailedTaskResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'Failed to push branch to origin. non-fast-forward',
      { emitStatusLog: true },
    );
    expect(mockBuildBooleanTaskResult).not.toHaveBeenCalled();
    expect(mockPersistTaskResult).not.toHaveBeenCalled();
  });

  it('should mark task as failed when postExecution returns a non-PR failure', async () => {
    const task = createTask('task-with-autocommit-failure');
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
      taskPrompt: undefined,
      reportDirName: '20260216-task-with-autocommit-failure',
      branch: 'takt/task-with-autocommit-failure',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockExecuteWorkflow.mockResolvedValue({ success: true });
    mockPostExecutionFlow.mockResolvedValue({
      taskFailed: true,
      taskError: 'Auto-commit failed before PR creation.',
    });

    const result = await executeAndCompleteTaskWithoutWorkflow(task, createTaskRunnerMock() as never, '/project');

    expect(result).toBe(false);
    expect(mockBuildBooleanTaskResult).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.objectContaining({
          name: task.name,
          runSlug: '20260216-task-with-autocommit-failure',
          worktreePath: '/worktree/clone',
          status: 'running',
        }),
        taskSuccess: false,
        failureResponse: 'Auto-commit failed before PR creation.',
        branch: 'takt/task-with-autocommit-failure',
        worktreePath: '/worktree/clone',
      }),
    );
    expect(mockPersistTaskResult).toHaveBeenCalledTimes(1);
    expect(mockPersistPrFailedTaskResult).not.toHaveBeenCalled();
    expect(mockBuildTaskResult).not.toHaveBeenCalled();
  });

  it('should mark task as failed when local push fails for a worktree task without PR creation', async () => {
    const task = createTask('task-with-local-push-failure');
    mockResolveTaskExecution.mockResolvedValue({
      execCwd: '/worktree/clone',
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: false,
      draftPr: false,
      managedPr: false,
      shouldPublishBranchToOrigin: false,
      taskPrompt: undefined,
      reportDirName: '20260216-task-with-local-push-failure',
      branch: 'takt/task-with-local-push-failure',
      worktreePath: '/worktree/clone',
      baseBranch: 'main',
      startStep: undefined,
      retryNote: undefined,
      issueNumber: undefined,
    });
    mockExecuteWorkflow.mockResolvedValue({ success: true });
    mockPostExecutionFlow.mockResolvedValue({
      taskFailed: true,
      taskError: 'Push to main repo failed after commit creation.',
    });

    const result = await executeAndCompleteTaskWithoutWorkflow(task, createTaskRunnerMock() as never, '/project');

    expect(result).toBe(false);
    expect(mockBuildBooleanTaskResult).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.objectContaining({
          name: task.name,
          runSlug: '20260216-task-with-local-push-failure',
          worktreePath: '/worktree/clone',
          status: 'running',
        }),
        taskSuccess: false,
        failureResponse: 'Push to main repo failed after commit creation.',
        branch: 'takt/task-with-local-push-failure',
        worktreePath: '/worktree/clone',
      }),
    );
    expect(mockPersistTaskResult).toHaveBeenCalledTimes(1);
    expect(mockPersistPrFailedTaskResult).not.toHaveBeenCalled();
    expect(mockBuildTaskResult).not.toHaveBeenCalled();
  });

  it('executes the task inside its runtime assignment', async () => {
    const task = createTask('task-with-runtime-assignment');
    task.data = { ...task.data!, runtime_assignment: 'slow' };
    let observed: string | undefined;
    const executor = vi.fn(async () => {
      observed = getInvocationRuntimeAssignment();
      return { success: true };
    });

    await executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor);

    expect(executor).toHaveBeenCalledOnce();
    expect(observed).toBe('slow');
  });

  it('leaves the runtime assignment unset for a task without one', async () => {
    const task = createTask('task-without-runtime-assignment');
    let observed: string | undefined = 'not-executed';
    const executor = vi.fn(async () => {
      observed = getInvocationRuntimeAssignment();
      return { success: true };
    });

    await executeTaskAndCompleteWithDetails(task, createTaskRunnerMock() as never, '/project', executor);

    expect(executor).toHaveBeenCalledOnce();
    expect(observed).toBeUndefined();
  });

  it('keeps concurrent task runtime assignments isolated', async () => {
    const slowTask = createTask('slow-task');
    slowTask.data = { ...slowTask.data!, runtime_assignment: 'slow' };
    const fastTask = createTask('fast-task');
    fastTask.data = { ...fastTask.data!, runtime_assignment: 'fast' };
    const observed = new Map<string, string | undefined>();
    const capture = (label: string) => async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      observed.set(label, getInvocationRuntimeAssignment());
      return { success: true };
    };

    await Promise.all([
      executeTaskAndCompleteWithDetails(slowTask, createTaskRunnerMock() as never, '/project', capture('slow')),
      executeTaskAndCompleteWithDetails(fastTask, createTaskRunnerMock() as never, '/project', capture('fast')),
    ]);

    expect(observed.get('slow')).toBe('slow');
    expect(observed.get('fast')).toBe('fast');
  });
});
