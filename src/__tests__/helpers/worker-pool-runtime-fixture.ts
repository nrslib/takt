import { beforeEach, vi } from 'vitest';
import { toTaskInfo } from '../../infra/task/mapper.js';
import { GoalSchema } from '../../infra/goals/schema.js';
import { withManagerGithubAccountAsync } from '../../features/manager/githubAccount.js';
import { goalRecord } from './goal-fixtures.js';

const doubles = vi.hoisted(() => ({
  records: vi.fn(), claim: vi.fn(), recheck: vi.fn(), waiting: vi.fn(), goal: vi.fn(), config: vi.fn(),
  owner: vi.fn(), acquire: vi.fn(), release: vi.fn(), state: vi.fn(), preflight: vi.fn(), execute: vi.fn(), event: vi.fn(),
  terminate: vi.fn(), cleanup: vi.fn(),
  workflowConfig: vi.fn(), remoteOrigin: vi.fn(), remoteRecords: vi.fn(), remoteRequest: vi.fn(),
}));
vi.mock('../../infra/task/remoteTaskLifecycle.js', () => ({ RemoteTaskLifecycle: class {
  origin = doubles.remoteOrigin; records = doubles.remoteRecords; request = doubles.remoteRequest;
} }));
vi.mock('../../infra/task/runner.js', () => ({ TaskRunner: class {
  claimTask = doubles.claim;
  failUnreadableGoalTask = doubles.recheck;
  setPendingWaitingReason = doubles.waiting;
  getTasksFilePath() { return '/project/.takt/tasks.yaml'; }
} }));
vi.mock('../../infra/task/store.js', () => ({ TaskStore: class { read() { return { tasks: doubles.records() }; } } }));
vi.mock('../../infra/goals/store.js', () => ({ GoalStore: class { getSync = doubles.goal; } }));
vi.mock('../../infra/config/index.js', () => ({ invalidateGlobalConfigCache: vi.fn(), resolveWorkflowConfigValues: doubles.workflowConfig,
  resolveConfigValue: () => 'en',
}));
vi.mock('../../infra/config/managerConfig.js', () => ({ resolveManagerConfig: doubles.config }));
vi.mock('../../features/manager/githubAccount.js', () => ({ withManagerGithubAccountAsync: vi.fn() }));
vi.mock('../../infra/config/global/workspaceRegistry.js', async (original) => ({
  ...await original<typeof import('../../infra/config/global/workspaceRegistry.js')>(),
  findWorkspaceForRepository: async () => undefined,
}));
vi.mock('../../infra/task/project-execution-lock.js', () => ({ acquireProjectExecutionLock: doubles.acquire,
  getProjectExecutionOwner: doubles.owner, ProjectExecutionAlreadyRunningError: class extends Error {},
}));
vi.mock('../../features/tasks/execute/claimTasks.js', () => ({ CLAIM_RETRY_INTERVAL_MS: 5000, failInterruptedTasksWithGoalEvents: vi.fn() }));
vi.mock('../../features/tasks/execute/providerPreflight.js', () => ({ checkQueuedTaskProviders: doubles.preflight }));
vi.mock('../../features/tasks/execute/runTaskExecution.js', () => ({ executeRunTaskAndCompleteWithDetails: doubles.execute }));
vi.mock('../../infra/goals/events.js', () => ({ saveManagerEvent: doubles.event }));
vi.mock('../../shared/utils/spawn.js', async (original) => ({
  ...await original<typeof import('../../shared/utils/spawn.js')>(), terminateManagedProcesses: doubles.terminate,
}));
vi.mock('../../infra/opencode/server-pool.js', async (original) => ({
  ...await original<typeof import('../../infra/opencode/server-pool.js')>(), prepareSharedServerPoolForForcedShutdown: doubles.cleanup,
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

export { doubles, prepareMergeRetry };
