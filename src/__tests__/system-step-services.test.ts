import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowState } from '../core/models/index.js';
import type { SystemStepGitProvider } from '../core/workflow/system/system-step-services.js';

const {
  mockGetCurrentBranch,
  mockExecFileSync,
  mockAgentCall,
  mockFetchIssue,
  mockListOpenIssues,
  mockFetchPrReviewComments,
  mockListOpenPrs,
  mockFindExistingPr,
  mockCommentOnPr,
  mockMergePr,
  mockSaveTaskFile,
  mockCreateIssueFromTaskResult,
  mockCloseIssue,
  mockTaskRunnerListAllTaskItems,
  mockResolveBaseBranch,
  mockCreateBaseBranchIfMissing,
  mockResolveCloneBaseDir,
  mockCloneAndIsolate,
  mockRemoveClone,
  mockMaterializeCloneHeadToRootBranch,
  mockRelayPushCloneToOrigin,
  mockCaptureConflictFiles,
  mockValidateConflictFiles,
} = vi.hoisted(() => ({
  mockGetCurrentBranch: vi.fn(),
  mockExecFileSync: vi.fn(),
  mockAgentCall: vi.fn(),
  mockFetchIssue: vi.fn(),
  mockListOpenIssues: vi.fn(),
  mockFetchPrReviewComments: vi.fn(),
  mockListOpenPrs: vi.fn(),
  mockFindExistingPr: vi.fn(),
  mockCommentOnPr: vi.fn(),
  mockMergePr: vi.fn(),
  mockSaveTaskFile: vi.fn(),
  mockCreateIssueFromTaskResult: vi.fn(),
  mockCloseIssue: vi.fn(),
  mockTaskRunnerListAllTaskItems: vi.fn(),
  mockResolveBaseBranch: vi.fn(),
  mockCreateBaseBranchIfMissing: vi.fn(),
  mockResolveCloneBaseDir: vi.fn(),
  mockCloneAndIsolate: vi.fn(),
  mockRemoveClone: vi.fn(),
  mockMaterializeCloneHeadToRootBranch: vi.fn(),
  mockRelayPushCloneToOrigin: vi.fn(),
  mockCaptureConflictFiles: vi.fn(),
  mockValidateConflictFiles: vi.fn(),
}));

vi.mock('../infra/task/git-environment.js', () => ({
  buildSafeGitEnvironment: vi.fn(async () => ({ SAFE_GIT: '1' })),
}));
vi.mock('../infra/service/syncConflictFiles.js', () => ({
  captureSyncConflictFiles: (...args: unknown[]) => mockCaptureConflictFiles(...args),
}));

vi.mock('node:child_process', () => ({
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));

vi.mock('../infra/task/index.js', () => ({
  TaskRunner: class {
    listAllTaskItems() {
      return mockTaskRunnerListAllTaskItems();
    }
  },
  getCurrentBranch: (...args: unknown[]) => mockGetCurrentBranch(...args),
  materializeCloneHeadToRootBranch: (...args: unknown[]) => mockMaterializeCloneHeadToRootBranch(...args),
  createBaseBranchIfMissing: (...args: unknown[]) => mockCreateBaseBranchIfMissing(...args),
  relayPushCloneToOrigin: (...args: unknown[]) => mockRelayPushCloneToOrigin(...args),
  resolveBaseBranch: (...args: unknown[]) => mockResolveBaseBranch(...args),
  resolveCloneBaseDir: (...args: unknown[]) => mockResolveCloneBaseDir(...args),
  removeClone: (...args: unknown[]) => mockRemoveClone(...args),
}));

vi.mock('../infra/task/clone-exec.js', () => ({
  cloneAndIsolate: (...args: unknown[]) => mockCloneAndIsolate(...args),
}));

vi.mock('../infra/task/enqueuedTaskFile.js', () => ({
  saveEnqueuedTaskFile: (...args: unknown[]) => mockSaveTaskFile(...args),
}));

vi.mock('../infra/task/issueTask.js', () => ({
  createIssueFromTaskResult: (...args: unknown[]) => mockCreateIssueFromTaskResult(...args),
}));

vi.mock('../shared/prompts/index.js', () => ({
  loadTemplate: vi.fn((name: string, _lang: string, vars?: Record<string, string>) => {
    if (name === 'sync_conflict_resolver_system_prompt') {
      return 'system-prompt';
    }
    if (name === 'sync_conflict_resolver_message') {
      return `message:${vars?.originalInstruction ?? ''}`;
    }
    return '';
  }),
}));

vi.mock('../infra/git/index.js', () => ({
  getGitProvider: vi.fn(() => ({
    checkCliStatus: vi.fn(() => ({ available: true as const })),
    fetchIssue: (...args: unknown[]) => mockFetchIssue(...args),
    createIssue: vi.fn(() => ({ success: true as const, issueNumber: 586 })),
    closeIssue: (...args: unknown[]) => mockCloseIssue(...args),
    listOpenIssues: (...args: unknown[]) => mockListOpenIssues(...args),
    fetchPrReviewComments: (...args: unknown[]) => mockFetchPrReviewComments(...args),
    listOpenPrs: (...args: unknown[]) => mockListOpenPrs(...args),
    findExistingPr: (...args: unknown[]) => mockFindExistingPr(...args),
    commentOnPr: (...args: unknown[]) => mockCommentOnPr(...args),
    mergePr: (...args: unknown[]) => mockMergePr(...args),
  })),
}));

vi.mock('../infra/config/index.js', () => ({
  getLanguage: vi.fn(() => 'en'),
  resolveConfigValues: vi.fn(() => ({ syncConflictResolver: undefined })),
  resolveNonWorkflowProviderModel: vi.fn(() => ({ provider: 'codex', model: 'gpt-5.4' })),
  resolveNonWorkflowProviderOptions: vi.fn(() => ({
    codex: { skills: { repo: false, user: false } },
  })),
}));

vi.mock('../infra/providers/index.js', () => ({
  getProvider: vi.fn(() => ({
    getRuntimeInstructions: vi.fn(() => null),
    setup: vi.fn(() => ({ call: mockAgentCall })),
  })),
}));

vi.mock('../core/config/provider-resolution.js', () => ({
  resolveAssistantProviderModelFromConfig: vi.fn(() => ({ provider: 'codex', model: 'gpt-5.4' })),
}));

vi.mock('../features/interactive/assistantConfig.js', () => ({
  resolveAssistantConfigLayers: vi.fn(() => ({ local: {}, global: {} })),
}));

import { DefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import { getGitProvider } from '../infra/git/index.js';

function createCommandError(message: string, stderr?: string): Error {
  const error = new Error(message);
  if (stderr !== undefined) {
    Object.assign(error, { stderr: Buffer.from(stderr, 'utf-8') });
  }
  return error;
}

function createWorkflowState(currentStep = 'route_context'): WorkflowState {
  return {
    workflowName: 'auto-improvement-loop',
    currentStep,
    iteration: 1,
    stepOutputs: new Map(),
    structuredOutputs: new Map(),
    systemContexts: new Map(),
    effectResults: new Map(),
    userInputs: [],
    personaSessions: new Map(),
    stepIterations: new Map(),
    restoredStepIterationNames: new Set(),
    dynamicParallelSelections: new Map(),
    dynamicFacetSelections: new Map(),
    status: 'running',
  };
}

function createSystemStepGitProvider(
  overrides: Partial<SystemStepGitProvider>,
): SystemStepGitProvider {
  return {
    checkCliStatus: vi.fn(() => ({ available: true as const })),
    fetchIssue: vi.fn(() => ({
      number: 1,
      title: 'Issue',
      body: 'Body',
      labels: [],
      comments: [],
    })),
    createIssue: vi.fn(() => ({ success: true as const, issueNumber: 1 })),
    closeIssue: vi.fn(() => ({ success: true as const })),
    fetchPrReviewComments: vi.fn(() => ({
      number: 1,
      title: 'PR',
      body: 'Body',
      url: 'https://example.com/pull/1',
      headRefName: 'task/test',
      comments: [],
      reviews: [],
      files: [],
    })),
    listOpenIssues: vi.fn(() => []),
    listOpenPrs: vi.fn(() => []),
    findExistingPr: vi.fn(() => undefined),
    commentOnPr: vi.fn(() => ({ success: true as const })),
    closePr: vi.fn(() => ({ success: true as const })),
    mergePr: vi.fn(() => ({ success: true as const })),
    ...overrides,
  };
}

function findGitCallIndex(
  predicate: (args: string[]) => boolean,
): number {
  return mockExecFileSync.mock.calls.findIndex((call) => predicate(call[1] as string[]));
}

describe('DefaultSystemStepServices', () => {
  beforeEach(() => {
    vi.mocked(getGitProvider).mockClear();
    mockGetCurrentBranch.mockReset();
    mockExecFileSync.mockReset();
    mockAgentCall.mockReset();
    mockFetchIssue.mockReset();
    mockListOpenIssues.mockReset();
    mockFetchPrReviewComments.mockReset();
    mockListOpenPrs.mockReset();
    mockFindExistingPr.mockReset();
    mockCommentOnPr.mockReset();
    mockMergePr.mockReset();
    mockSaveTaskFile.mockReset();
    mockCreateIssueFromTaskResult.mockReset();
    mockCloseIssue.mockReset();
    mockTaskRunnerListAllTaskItems.mockReset();
    mockResolveBaseBranch.mockReset();
    mockCreateBaseBranchIfMissing.mockReset();
    mockResolveCloneBaseDir.mockReset();
    mockCloneAndIsolate.mockReset();
    mockRemoveClone.mockReset();
    mockMaterializeCloneHeadToRootBranch.mockReset();
    mockRelayPushCloneToOrigin.mockReset();
    mockCaptureConflictFiles.mockReset();
    mockValidateConflictFiles.mockReset();
    mockGetCurrentBranch.mockReturnValue('task/test-branch');
    mockFindExistingPr.mockReturnValue(undefined);
    mockListOpenIssues.mockReturnValue([]);
    mockListOpenPrs.mockReturnValue([]);
    mockAgentCall.mockResolvedValue({
      status: 'done',
      content: 'resolved',
      persona: 'conflict-resolver',
      timestamp: new Date(),
    });
    mockCommentOnPr.mockReturnValue({ success: true as const });
    mockMergePr.mockReturnValue({ success: true as const });
    mockSaveTaskFile.mockResolvedValue({ taskName: 'task-1', tasksFile: '/repo/.takt/tasks.yaml' });
    mockCreateIssueFromTaskResult.mockReturnValue({ success: false, error: 'Failed to create issue from task' });
    mockCloseIssue.mockReturnValue({ success: true as const });
    mockTaskRunnerListAllTaskItems.mockReturnValue([]);
    mockResolveBaseBranch.mockImplementation((_cwd: string, branch?: string) => ({ branch: branch ?? 'main' }));
    mockCreateBaseBranchIfMissing.mockImplementation((_cwd: string, config: { name: string }) => ({
      branch: config.name,
      created: true,
    }));
    mockResolveCloneBaseDir.mockReturnValue('/repo/.takt');
    mockCaptureConflictFiles.mockReturnValue({ validateAndStage: mockValidateConflictFiles });
  });

  it('resolves issue_context from current task issue number', () => {
    mockFetchIssue.mockReturnValue({
      number: 586,
      title: 'Follow-up orchestration',
      body: 'Plan the next task',
      labels: ['automation'],
      comments: [{ author: 'reviewer', body: 'Needs follow-up' }],
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect issue context',
      taskContext: { issueNumber: 586 },
    });

    const result = services.resolveSystemInput({ type: 'issue_context', source: 'current_task', as: 'issue' });

    expect(mockFetchIssue).toHaveBeenCalledWith(586, '/repo');
    expect(result).toEqual({
      exists: true,
      number: 586,
      title: 'Follow-up orchestration',
      body: 'Plan the next task',
      labels: ['automation'],
      comments: [{ author: 'reviewer', body: 'Needs follow-up' }],
    });
  });

  it('returns exists: false for issue_context when current task has no issue number', () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect issue context',
    });

    const result = services.resolveSystemInput({ type: 'issue_context', source: 'current_task', as: 'issue' });

    expect(mockFetchIssue).not.toHaveBeenCalled();
    expect(result).toEqual({ exists: false });
  });

  it('resolves issue_list with updated_at desc ordering', () => {
    mockListOpenIssues.mockReturnValue([
      {
        number: 586,
        title: 'Oldest issue',
        labels: ['bug'],
        updated_at: '2026-04-20T10:00:00Z',
      },
      {
        number: 588,
        title: 'Newest issue',
        labels: ['takt-managed'],
        updated_at: '2026-04-20T14:00:00Z',
      },
      {
        number: 587,
        title: 'Middle issue',
        labels: ['automation'],
        updated_at: '2026-04-20T12:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect issue list',
    });

    const result = services.resolveSystemInput({
      type: 'issue_list',
      source: 'current_project',
      as: 'issues',
    });

    expect(mockListOpenIssues).toHaveBeenCalledWith('/repo');
    expect(result).toEqual([
      expect.objectContaining({ number: 588, category_codes: ['automation'] }),
      expect.objectContaining({ number: 587, category_codes: ['automation'] }),
      expect.objectContaining({ number: 586, category_codes: ['bug'] }),
    ]);
  });

  it('does not mutate the provider issue list when ordering issues', () => {
    const providerIssues = [
      {
        number: 586,
        title: 'Oldest issue',
        labels: ['bug'],
        updated_at: '2026-04-20T10:00:00Z',
      },
      {
        number: 588,
        title: 'Newest issue',
        labels: ['takt-managed'],
        updated_at: '2026-04-20T14:00:00Z',
      },
      {
        number: 587,
        title: 'Middle issue',
        labels: ['automation'],
        updated_at: '2026-04-20T12:00:00Z',
      },
    ];
    mockListOpenIssues.mockReturnValue(providerIssues);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect issue list without mutation',
    });

    services.resolveSystemInput({
      type: 'issue_list',
      source: 'current_project',
      as: 'issues',
    });

    expect(providerIssues.map((issue) => issue.number)).toEqual([586, 588, 587]);
  });

  it('resolves issue_list deterministically when updated_at is tied', () => {
    mockListOpenIssues.mockReturnValue([
      {
        number: 586,
        title: 'Earlier number',
        labels: ['bug'],
        updated_at: '2026-04-20T14:00:00Z',
      },
      {
        number: 587,
        title: 'Later number',
        labels: ['automation'],
        updated_at: '2026-04-20T14:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect deterministic issue ordering',
    });

    const result = services.resolveSystemInput({
      type: 'issue_list',
      source: 'current_project',
      as: 'issues',
    });

    expect(result).toEqual([
      expect.objectContaining({ number: 587 }),
      expect.objectContaining({ number: 586 }),
    ]);
  });

  it('returns issue_list as safe overlap metadata without raw titles', () => {
    mockListOpenIssues.mockReturnValue([
      {
        number: 586,
        title: 'ワークフロー計画のガードレール改善',
        labels: ['品質改善'],
        updated_at: '2026-04-20T10:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect Japanese issue overlap keywords',
    });

    const result = services.resolveSystemInput({
      type: 'issue_list',
      source: 'current_project',
      as: 'issues',
    }) as Array<Record<string, unknown>>;

    expect(result).toEqual([
      {
        number: 586,
        category_codes: ['quality'],
        related_open_issue_numbers: [],
        related_open_issue_count: 0,
        duplicate_candidate: false,
        max_related_issue_overlap_score: 0,
      },
    ]);
    expect(result[0]).not.toHaveProperty('title');
    expect(result[0]).not.toHaveProperty('labels');
  });

  it('issue_selection does not reuse same-step resolved bindings as the current candidate', () => {
    mockListOpenIssues.mockReturnValue([
      {
        number: 586,
        title: 'Older backlog',
        labels: ['bug'],
        updated_at: '2026-04-20T10:00:00Z',
      },
      {
        number: 587,
        title: 'Newest queue',
        labels: ['takt-managed'],
        updated_at: '2026-04-20T14:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect issue selection contract',
    });
    const state = createWorkflowState();
    state.systemContexts.set('route_context', {
      selected_issue: {
        exists: true,
        number: 587,
      },
    });
    const resolutionContext = {
      cache: new Map<string, unknown>(),
      resolvedBindings: new Map<string, unknown>([
        ['selected_issue', { exists: true, number: 586 }],
      ]),
    };

    const result = services.resolveSystemInput({
      type: 'issue_selection',
      source: 'current_project',
      as: 'selected_issue',
    }, state, 'route_context', resolutionContext);

    expect(result).toEqual({
      exists: true,
      number: 586,
      title: 'Older backlog',
    });
  });

  it('resolves issue_selection deterministically when updated_at is tied', () => {
    mockListOpenIssues.mockReturnValue([
      {
        number: 586,
        title: 'Earlier number',
        labels: ['bug'],
        updated_at: '2026-04-20T14:00:00Z',
      },
      {
        number: 587,
        title: 'Later number',
        labels: ['automation'],
        updated_at: '2026-04-20T14:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect deterministic issue selection',
    });

    const result = services.resolveSystemInput({
      type: 'issue_selection',
      source: 'current_project',
      as: 'selected_issue',
    }, createWorkflowState(), 'route_context');

    expect(result).toEqual({
      exists: true,
      number: 587,
      title: 'Later number',
    });
  });

  it('resolves issue_selection by rotating after the previously selected issue', () => {
    mockListOpenIssues.mockReturnValue([
      {
        number: 586,
        title: 'Older backlog',
        labels: ['bug'],
        updated_at: '2026-04-20T10:00:00Z',
      },
      {
        number: 587,
        title: 'Newest queue',
        labels: ['planning'],
        updated_at: '2026-04-20T14:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect issue selection',
    });
    const state = createWorkflowState();
    state.systemContexts.set('route_context', {
      selected_issue: {
        exists: true,
        number: 587,
      },
    });

    const resolveSystemInput = services.resolveSystemInput as unknown as (
      input: {
        type: 'issue_selection';
        source: 'current_project';
        as: 'selected_issue';
      },
      workflowState: WorkflowState,
      stepName: string,
    ) => unknown;

    const result = resolveSystemInput({
      type: 'issue_selection',
      source: 'current_project',
      as: 'selected_issue',
    }, state, 'route_context');

    expect(result).toEqual({
      exists: true,
      number: 586,
      title: 'Older backlog',
    });
  });

  it('issue_list can exclude the current selected issue while sharing the same candidate snapshot', () => {
    mockListOpenIssues
      .mockReturnValueOnce([
        {
          number: 586,
          title: 'Older backlog',
          labels: ['bug'],
          updated_at: '2026-04-20T10:00:00Z',
        },
        {
          number: 587,
          title: 'Newest queue',
          labels: ['planning'],
          updated_at: '2026-04-20T14:00:00Z',
        },
      ])
      .mockReturnValueOnce([
        {
          number: 999,
          title: 'Unexpected second fetch',
          labels: ['unexpected'],
          updated_at: '2026-04-20T16:00:00Z',
        },
      ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect issue snapshot consistency',
    });
    const state = createWorkflowState();
    state.systemContexts.set('route_context', {
      selected_issue: {
        exists: true,
        number: 587,
      },
    });
    const resolutionContext = {
      cache: new Map<string, unknown>(),
      resolvedBindings: new Map<string, unknown>(),
    };

    const selectedIssue = services.resolveSystemInput(
      { type: 'issue_selection', source: 'current_project', as: 'selected_issue' },
      state,
      'route_context',
      resolutionContext,
    ) as { exists: boolean; number: number };
    resolutionContext.resolvedBindings.set('selected_issue', selectedIssue);
    const issues = services.resolveSystemInput(
      {
        type: 'issue_list',
        source: 'current_project',
        as: 'tracked_issues',
        exclude_selected_from: 'selected_issue',
      },
      state,
      'route_context',
      resolutionContext,
    ) as Array<{ number: number } & Record<string, unknown>>;

    expect(mockListOpenIssues).toHaveBeenCalledTimes(1);
    expect(issues.map((issue) => issue.number)).toEqual([587]);
    expect(issues).toEqual([
      {
        number: 587,
        category_codes: ['planning'],
        related_open_issue_numbers: [],
        related_open_issue_count: 0,
        duplicate_candidate: false,
        max_related_issue_overlap_score: 0,
        selected_issue_overlap_score: 0,
        selected_issue_duplicate_candidate: false,
      },
    ]);
    expect(selectedIssue).toEqual({
      exists: true,
      number: 586,
      title: 'Older backlog',
    });
    expect(issues.some((issue) => issue.number === selectedIssue.number)).toBe(false);
  });

  it('issue_list with exclude_selected_from fails fast when the referenced issue_selection binding is not resolved yet', () => {
    mockListOpenIssues.mockReturnValue([
      {
        number: 586,
        title: 'Current issue candidate',
        labels: ['bug'],
        updated_at: '2026-04-20T10:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect issue exclusion contract',
    });

    expect(() => services.resolveSystemInput(
      {
        type: 'issue_list',
        source: 'current_project',
        as: 'tracked_issues',
        exclude_selected_from: 'selected_issue',
      },
      createWorkflowState(),
      'route_context',
      {
        cache: new Map<string, unknown>(),
        resolvedBindings: new Map<string, unknown>(),
      },
    )).toThrow(
      'issue_list.exclude_selected_from requires previously resolved issue_selection binding "selected_issue"',
    );
  });

  it('keeps repo-wide issue_selection behavior for unlabeled issues without a filter', () => {
    mockListOpenIssues.mockReturnValue([
      {
        number: 586,
        title: 'Newest unlabeled issue',
        labels: [],
        updated_at: '2026-04-20T14:00:00Z',
      },
      {
        number: 587,
        title: 'Older labeled issue',
        labels: ['takt-managed'],
        updated_at: '2026-04-20T12:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect repo-wide issue selection',
    });

    const result = services.resolveSystemInput({
      type: 'issue_selection',
      source: 'current_project',
      as: 'selected_issue',
    }, createWorkflowState(), 'route_context');

    expect(result).toEqual({
      exists: true,
      number: 586,
      title: 'Newest unlabeled issue',
    });
  });

  it('resolves pr_context when the current branch has an open PR', () => {
    mockFindExistingPr.mockReturnValue({ number: 42, url: 'https://example.test/pr/42' });
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect PR context',
    });

    const result = services.resolveSystemInput({ type: 'pr_context', source: 'current_branch', as: 'pr' });

    expect(mockFindExistingPr).toHaveBeenCalledWith('task/test-branch', '/repo');
    expect(mockFetchPrReviewComments).toHaveBeenCalledWith(42, '/repo');
    expect(result).toEqual({
      exists: true,
      number: 42,
      url: 'https://example.test/pr/42',
      branch: 'task/test-branch',
      baseBranch: 'improve',
      title: 'Follow-up PR',
      body: 'Body',
    });
  });

  it('returns branch only when pr_context has no open PR', () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect PR context',
    });

    const result = services.resolveSystemInput({ type: 'pr_context', source: 'current_branch', as: 'pr' });

    expect(result).toEqual({ exists: false, branch: 'task/test-branch' });
    expect(mockFetchPrReviewComments).not.toHaveBeenCalled();
  });

  it('resolves pr_list with where filters and updated_at desc ordering', () => {
    mockListOpenPrs.mockReturnValue([
      {
        number: 41,
        author: 'someone-else',
        base_branch: 'improve',
        head_branch: 'task/41',
        managed_by_takt: false,
        labels: ['automation'],
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T11:00:00Z',
      },
      {
        number: 42,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'task/42',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T12:00:00Z',
      },
      {
        number: 43,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'task/43',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T14:00:00Z',
      },
      {
        number: 40,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'task/40',
        managed_by_takt: true,
        same_repository: true,
        draft: true,
        updated_at: '2026-04-20T13:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect PR list',
    });

    const result = services.resolveSystemInput({
      type: 'pr_list',
      source: 'current_project',
      as: 'prs',
      where: {
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'task/*',
        draft: false,
      },
    });

    expect(mockListOpenPrs).toHaveBeenCalledWith('/repo');
    expect(result).toEqual([
      {
        number: 43,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'task/43',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
      },
      {
        number: 42,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'task/42',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
      },
    ]);
  });

  it('resolves pr_list with auto-improvement-loop filters and excludes marker-less same-repo takt PRs', () => {
    mockListOpenPrs.mockReturnValue([
      {
        number: 41,
        author: 'human-reviewer',
        base_branch: 'improve',
        head_branch: 'takt/20260420-human-spoof',
        managed_by_takt: false,
        labels: [],
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T15:00:00Z',
      },
      {
        number: 42,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/20260420-fix-pr-loop-selection',
        managed_by_takt: false,
        labels: [],
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T12:00:00Z',
      },
      {
        number: 43,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/654/fix-pr-loop-selection',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T14:00:00Z',
      },
      {
        number: 44,
        author: 'fork-user',
        base_branch: 'improve',
        head_branch: 'takt/654/spoofed-fork',
        managed_by_takt: true,
        same_repository: false,
        draft: false,
        updated_at: '2026-04-20T16:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect PR list',
    });

    const result = services.resolveSystemInput({
      type: 'pr_list',
      source: 'current_project',
      as: 'prs',
      where: {
        head_branch: 'takt/*',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
      },
    });

    expect(result).toEqual([
      {
        number: 43,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/654/fix-pr-loop-selection',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
      },
    ]);
  });

  it('resolves pr_list with explicit labels filter and excludes unlabeled TAKT PRs', () => {
    mockListOpenPrs.mockReturnValue([
      {
        number: 42,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/20260420-fix-pr-loop-selection',
        managed_by_takt: false,
        labels: [],
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T12:00:00Z',
      },
      {
        number: 43,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/654/fix-pr-loop-selection',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T14:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect labeled PR list',
    });

    const result = services.resolveSystemInput({
      type: 'pr_list',
      source: 'current_project',
      as: 'prs',
      where: {
        head_branch: 'takt/*',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
      },
    });

    expect(result).toEqual([
      {
        number: 43,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/654/fix-pr-loop-selection',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
      },
    ]);
  });

  it('resolves pr_list with managed_by_takt filter and excludes same-repo human takt PRs', () => {
    mockListOpenPrs.mockReturnValue([
      {
        number: 45,
        author: 'human-reviewer',
        base_branch: 'improve',
        head_branch: 'takt/45/manual-spoof',
        managed_by_takt: false,
        labels: [],
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T17:00:00Z',
      },
      {
        number: 46,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/46/managed-task',
        managed_by_takt: true,
        labels: [],
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T18:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect TAKT provenance filter',
    });

    expect(services.resolveSystemInput({
      type: 'pr_list',
      source: 'current_project',
      as: 'prs',
      where: {
        head_branch: 'takt/*',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
      },
    })).toEqual([
      {
        number: 46,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/46/managed-task',
        managed_by_takt: true,
        labels: [],
        same_repository: true,
        draft: false,
      },
    ]);
  });

  it('resolves pr_selection by rotating after the previously selected takt PR', () => {
    mockListOpenPrs.mockReturnValue([
      {
        number: 41,
        author: 'human-reviewer',
        base_branch: 'improve',
        head_branch: 'feature/manual-fix',
        managed_by_takt: false,
        labels: [],
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T15:00:00Z',
      },
      {
        number: 42,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/20260420-fix-pr-loop-selection',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T12:00:00Z',
      },
      {
        number: 43,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/654/fix-pr-loop-selection',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T14:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect PR selection',
    });
    const state = createWorkflowState();
    state.systemContexts.set('route_context', {
      selected_pr: {
        exists: true,
        number: 43,
      },
    });

    const resolveSystemInput = services.resolveSystemInput as unknown as (
      input: {
        type: 'pr_selection';
        source: 'current_project';
        as: 'selected_pr';
        where: {
          head_branch: string;
          managed_by_takt: boolean;
          labels?: string[];
          same_repository: boolean;
          draft: boolean;
        };
      },
      workflowState: WorkflowState,
      stepName: string,
    ) => unknown;

    const result = resolveSystemInput({
      type: 'pr_selection',
      source: 'current_project',
      as: 'selected_pr',
      where: {
        head_branch: 'takt/*',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
      },
    }, state, 'route_context');

    expect(result).toEqual({
      exists: true,
      number: 42,
      author: 'nrslib',
      base_branch: 'improve',
      head_branch: 'takt/20260420-fix-pr-loop-selection',
      managed_by_takt: true,
      same_repository: true,
      draft: false,
    });
  });

  it('resolves pr_selection from the newest candidate when the previous takt PR is no longer present', () => {
    mockListOpenPrs.mockReturnValue([
      {
        number: 42,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/20260420-fix-pr-loop-selection',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T12:00:00Z',
      },
      {
        number: 43,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/654/fix-pr-loop-selection',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T14:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect PR selection fallback',
    });
    const state = createWorkflowState();
    state.systemContexts.set('route_context', {
      selected_pr: {
        exists: true,
        number: 999,
      },
    });

    const resolveSystemInput = services.resolveSystemInput as unknown as (
      input: {
        type: 'pr_selection';
        source: 'current_project';
        as: 'selected_pr';
        where: {
          head_branch: string;
          managed_by_takt: boolean;
          same_repository: boolean;
          draft: boolean;
        };
      },
      workflowState: WorkflowState,
      stepName: string,
    ) => unknown;

    const result = resolveSystemInput({
      type: 'pr_selection',
      source: 'current_project',
      as: 'selected_pr',
      where: {
        head_branch: 'takt/*',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
      },
    }, state, 'route_context');

    expect(result).toEqual({
      exists: true,
      number: 43,
      author: 'nrslib',
      base_branch: 'improve',
      head_branch: 'takt/654/fix-pr-loop-selection',
      managed_by_takt: true,
      same_repository: true,
      draft: false,
    });
  });

  it('resolves pr_selection using the configured alias when reading the previous selection', () => {
    mockListOpenPrs.mockReturnValue([
      {
        number: 42,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/20260420-fix-pr-loop-selection',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T12:00:00Z',
      },
      {
        number: 43,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/654/fix-pr-loop-selection',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T14:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect PR selection alias',
    });
    const state = createWorkflowState();
    state.systemContexts.set('route_context', {
      current_pr: {
        exists: true,
        number: 43,
      },
    });

    const resolveSystemInput = services.resolveSystemInput as unknown as (
      input: {
        type: 'pr_selection';
        source: 'current_project';
        as: 'current_pr';
        where: {
          head_branch: string;
          managed_by_takt: boolean;
          same_repository: boolean;
          draft: boolean;
        };
      },
      workflowState: WorkflowState,
      stepName: string,
    ) => unknown;

    const result = resolveSystemInput({
      type: 'pr_selection',
      source: 'current_project',
      as: 'current_pr',
      where: {
        head_branch: 'takt/*',
        managed_by_takt: true,
        same_repository: true,
        draft: false,
      },
    }, state, 'route_context');

    expect(result).toEqual({
      exists: true,
      number: 42,
      author: 'nrslib',
      base_branch: 'improve',
      head_branch: 'takt/20260420-fix-pr-loop-selection',
      managed_by_takt: true,
      same_repository: true,
      draft: false,
    });
  });

  it('reuses the same PR candidate snapshot when pr_list and pr_selection use semantically identical where filters', () => {
    mockListOpenPrs
      .mockReturnValueOnce([
        {
          number: 43,
          author: 'nrslib',
          base_branch: 'improve',
          head_branch: 'takt/654/fix-pr-loop-selection',
          managed_by_takt: true,
          same_repository: true,
          draft: false,
          updated_at: '2026-04-20T14:00:00Z',
        },
        {
          number: 42,
          author: 'nrslib',
          base_branch: 'improve',
          head_branch: 'takt/20260420-fix-pr-loop-selection',
          managed_by_takt: true,
          same_repository: true,
          draft: false,
          updated_at: '2026-04-20T12:00:00Z',
        },
      ])
      .mockReturnValueOnce([
        {
          number: 99,
          author: 'another-user',
          base_branch: 'improve',
          head_branch: 'takt/999/unexpected-second-fetch',
          managed_by_takt: false,
          labels: [],
          same_repository: true,
          draft: false,
          updated_at: '2026-04-20T16:00:00Z',
        },
      ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect PR snapshot consistency',
    });
    const state = createWorkflowState();
    state.systemContexts.set('route_context', {
      selected_pr: {
        exists: true,
        number: 43,
      },
    });
    const resolutionContext = {
      cache: new Map<string, unknown>(),
      resolvedBindings: new Map<string, unknown>(),
    };
    const prListWhere = {
      head_branch: 'takt/*',
      managed_by_takt: true,
      same_repository: true,
      draft: false,
    };
    const prSelectionWhere = {
      draft: false,
      managed_by_takt: true,
      same_repository: true,
      head_branch: 'takt/*',
    };

    const prs = services.resolveSystemInput(
      { type: 'pr_list', source: 'current_project', as: 'prs', where: prListWhere },
      state,
      'route_context',
      resolutionContext,
    ) as Array<{ number: number }>;
    const selectedPr = services.resolveSystemInput(
      { type: 'pr_selection', source: 'current_project', as: 'selected_pr', where: prSelectionWhere },
      state,
      'route_context',
      resolutionContext,
    ) as { exists: boolean; number: number };

    expect(mockListOpenPrs).toHaveBeenCalledTimes(1);
    expect(prs.map((pr) => pr.number)).toEqual([43, 42]);
    expect(selectedPr.exists).toBe(true);
    expect(selectedPr.number).toBe(42);
    expect(prs.some((pr) => pr.number === selectedPr.number)).toBe(true);
  });

  it('resolves pr_selection with managed_by_takt filter and returns exists: false for marker-less TAKT PRs', () => {
    mockListOpenPrs.mockReturnValue([
      {
        number: 42,
        author: 'nrslib',
        base_branch: 'improve',
        head_branch: 'takt/20260420-fix-pr-loop-selection',
        managed_by_takt: false,
        labels: [],
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T12:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect labeled PR selection',
    });
    const state = createWorkflowState();

    const result = services.resolveSystemInput(
      {
        type: 'pr_selection',
        source: 'current_project',
        as: 'selected_pr',
        where: {
          head_branch: 'takt/*',
          managed_by_takt: true,
          same_repository: true,
          draft: false,
        },
      },
      state,
      'route_context',
    );

    expect(result).toEqual({ exists: false });
  });

  it('resolves pr_selection with managed_by_takt filter and returns exists: false for marker-less manual takt PRs', () => {
    mockListOpenPrs.mockReturnValue([
      {
        number: 42,
        author: 'human-reviewer',
        base_branch: 'improve',
        head_branch: 'takt/20260420-manual-pr',
        managed_by_takt: false,
        same_repository: true,
        draft: false,
        updated_at: '2026-04-20T12:00:00Z',
      },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect manual labeled PR selection',
    });
    const state = createWorkflowState();

    const result = services.resolveSystemInput(
      {
        type: 'pr_selection',
        source: 'current_project',
        as: 'selected_pr',
        where: {
          head_branch: 'takt/*',
          managed_by_takt: true,
          same_repository: true,
          draft: false,
        },
      },
      state,
      'route_context',
    );

    expect(result).toEqual({ exists: false });
  });

  it('resolves branch_context from the current branch', () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect branch context',
    });

    const result = services.resolveSystemInput({ type: 'branch_context', source: 'current_task', as: 'branch' });

    expect(mockGetCurrentBranch).toHaveBeenCalledWith('/repo/worktree');
    expect(result).toEqual({ exists: true, name: 'task/test-branch' });
  });

  it('aggregates task_queue_context counts from TaskRunner', () => {
    mockTaskRunnerListAllTaskItems.mockReturnValue([
      { kind: 'running' },
      { kind: 'running' },
      { kind: 'pending' },
      { kind: 'completed' },
      { kind: 'failed' },
      { kind: 'exceeded' },
      { kind: 'pr_failed' },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect queue',
    });

    const result = services.resolveSystemInput({ type: 'task_queue_context', source: 'current_project', as: 'queue' });

    expect(result).toEqual({
      exists: true,
      total_count: 7,
      pending_count: 1,
      running_count: 2,
      completed_count: 1,
      failed_count: 1,
      exceeded_count: 1,
      pr_failed_count: 1,
      items: [
        { task_name: undefined, kind: 'running', issue: undefined, pr: undefined },
        { task_name: undefined, kind: 'running', issue: undefined, pr: undefined },
        { task_name: undefined, kind: 'pending', issue: undefined, pr: undefined },
        { task_name: undefined, kind: 'completed', issue: undefined, pr: undefined },
        { task_name: undefined, kind: 'failed', issue: undefined, pr: undefined },
        { task_name: undefined, kind: 'exceeded', issue: undefined, pr: undefined },
        { task_name: undefined, kind: 'pr_failed', issue: undefined, pr: undefined },
      ],
    });
  });

  it('task_queue_context に items 配列を含める', () => {
    mockTaskRunnerListAllTaskItems.mockReturnValue([
      { name: 'task-1', kind: 'running', issueNumber: 586, prNumber: 42 },
      { name: 'task-2', kind: 'pending' },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect queue',
    });

    const result = services.resolveSystemInput({ type: 'task_queue_context', source: 'current_project', as: 'queue' });

    expect(result).toEqual(expect.objectContaining({
      exists: true,
      total_count: 2,
      pending_count: 1,
      running_count: 1,
      completed_count: 0,
      failed_count: 0,
      exceeded_count: 0,
      pr_failed_count: 0,
      items: [
        { task_name: 'task-1', kind: 'running', issue: 586, pr: 42 },
        { task_name: 'task-2', kind: 'pending', issue: undefined, pr: undefined },
      ],
    }));
  });

  it('task_queue_context は items と count 系で同じ queue 集合を返す', () => {
    mockTaskRunnerListAllTaskItems.mockReturnValue([
      { name: 'orchestration-loop', kind: 'running', issueNumber: 586, prNumber: 42 },
      { name: 'task-2', kind: 'pending' },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect queue',
    });

    const result = services.resolveSystemInput({ type: 'task_queue_context', source: 'current_project', as: 'queue' });

    expect(result).toEqual({
      exists: true,
      total_count: 2,
      pending_count: 1,
      running_count: 1,
      completed_count: 0,
      failed_count: 0,
      exceeded_count: 0,
      pr_failed_count: 0,
      items: [
        { task_name: 'orchestration-loop', kind: 'running', issue: 586, pr: 42 },
        { task_name: 'task-2', kind: 'pending', issue: undefined, pr: undefined },
      ],
    });
  });

  it('task_queue_context で exclude_current_task を指定すると current task を除外した queue を返す', () => {
    mockTaskRunnerListAllTaskItems.mockReturnValue([
      { name: 'orchestration-loop', runSlug: 'run-self', kind: 'running', issueNumber: 586, prNumber: 42 },
      { name: 'task-2', runSlug: 'run-other', kind: 'running', issueNumber: 587, prNumber: 43 },
      { name: 'task-3', kind: 'pending' },
    ]);

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect queue',
      taskContext: { runSlug: 'run-self' },
    });

    const result = services.resolveSystemInput({
      type: 'task_queue_context',
      source: 'current_project',
      as: 'queue',
      exclude_current_task: true,
    });

    expect(result).toEqual({
      exists: true,
      total_count: 2,
      pending_count: 1,
      running_count: 1,
      completed_count: 0,
      failed_count: 0,
      exceeded_count: 0,
      pr_failed_count: 0,
      items: [
        { task_name: 'task-2', kind: 'running', issue: 587, pr: 43 },
        { task_name: 'task-3', kind: 'pending', issue: undefined, pr: undefined },
      ],
    });
  });

  it('task_queue_context で exclude_current_task を指定した場合、run slug がなければ失敗する', () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect queue',
    });

    expect(() => services.resolveSystemInput({
      type: 'task_queue_context',
      source: 'current_project',
      as: 'queue',
      exclude_current_task: true,
    })).toThrow('task_queue_context.exclude_current_task requires current task run slug');
  });

  it('pr_list は CLI が利用不可なら listOpenPrs を呼ばずに失敗する', () => {
    vi.mocked(getGitProvider).mockReturnValueOnce({
      ...getGitProvider(),
      checkCliStatus: vi.fn(() => ({ available: false as const, error: 'gh unavailable' })),
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect PR list',
    });

    expect(() => services.resolveSystemInput({
      type: 'pr_list',
      source: 'current_project',
      as: 'prs',
    })).toThrow('gh unavailable');
    expect(mockListOpenPrs).not.toHaveBeenCalled();
  });

  it('issue_list は CLI が利用不可なら listOpenIssues を呼ばずに失敗する', () => {
    vi.mocked(getGitProvider).mockReturnValueOnce({
      ...getGitProvider(),
      checkCliStatus: vi.fn(() => ({ available: false as const, error: 'gh unavailable' })),
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect issue list',
    });

    expect(() => services.resolveSystemInput({
      type: 'issue_list',
      source: 'current_project',
      as: 'issues',
    })).toThrow('gh unavailable');
    expect(mockListOpenIssues).not.toHaveBeenCalled();
  });

  it('issue_list は SystemStepServicesOptions の gitProvider を優先する', () => {
    const requestProvider = createSystemStepGitProvider({
      listOpenIssues: vi.fn(() => [{
        number: 586,
        title: 'Implement MCP provider contract',
        labels: ['automation'],
        updated_at: '2026-07-02T00:00:00Z',
      }]),
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect issue list',
      gitProvider: requestProvider,
    });

    const result = services.resolveSystemInput({
      type: 'issue_list',
      source: 'current_project',
      as: 'issues',
    });

    expect(getGitProvider).not.toHaveBeenCalled();
    expect(requestProvider.checkCliStatus).toHaveBeenCalledWith('/repo');
    expect(requestProvider.listOpenIssues).toHaveBeenCalledWith('/repo');
    expect(result).toEqual([
      expect.objectContaining({
        number: 586,
        category_codes: ['automation'],
      }),
    ]);
  });

  it('comment_pr は SystemStepServicesOptions の gitProvider を優先する', async () => {
    const requestProvider = createSystemStepGitProvider({
      commentOnPr: vi.fn(() => ({ success: true as const })),
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Comment on PR',
      gitProvider: requestProvider,
    });

    const result = await services.executeEffect({
      type: 'comment_pr',
      pr: 938,
      body: 'done',
    }, {
      pr: 938,
      body: 'done',
    }, {} as never);

    expect(getGitProvider).not.toHaveBeenCalled();
    expect(requestProvider.commentOnPr).toHaveBeenCalledWith(938, 'done', '/repo');
    expect(result).toEqual({ success: true, failed: false });
  });

  it('enqueue_task の Issue 作成は SystemStepServicesOptions の gitProvider を優先する', async () => {
    const requestProvider = createSystemStepGitProvider({
      createIssue: vi.fn(),
      closeIssue: vi.fn(),
    });
    mockCreateIssueFromTaskResult.mockReturnValue({ success: true as const, issueNumber: 586 });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
      gitProvider: requestProvider,
    });

    const result = await services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      issue: {
        create: true,
        title: 'Implement follow-up effect with issue title',
      },
    } as never, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      issue: {
        create: true,
        title: 'Implement follow-up effect with issue title',
      },
    } as never, {} as never);

    expect(getGitProvider).not.toHaveBeenCalled();
    expect(mockCreateIssueFromTaskResult).toHaveBeenCalledWith('Implement follow-up effect', {
      cwd: '/repo',
      title: 'Implement follow-up effect with issue title',
      outputMode: 'silent',
      gitProvider: requestProvider,
    });
    expect(result).toEqual({
      success: true,
      failed: false,
      taskName: 'task-1',
      tasksFile: '/repo/.takt/tasks.yaml',
      issueNumber: 586,
    });
  });

  it('sync_with_root は SystemStepServicesOptions の gitProvider を優先する', async () => {
    const requestProvider = createSystemStepGitProvider({
      fetchPrReviewComments: vi.fn(() => ({
        number: 42,
        title: 'Follow-up PR',
        body: 'Body',
        url: 'https://example.test/pr/42',
        headRefName: 'task/test-branch',
        baseRefName: 'improve',
        comments: [],
        reviews: [],
        files: [],
      })),
    });
    mockExecFileSync.mockReturnValue('');

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Sync PR',
      gitProvider: requestProvider,
    });

    const result = await services.executeEffect(
      { type: 'sync_with_root', pr: 42 },
      { pr: 42 },
      {} as never,
    );

    expect(getGitProvider).not.toHaveBeenCalled();
    expect(requestProvider.fetchPrReviewComments).toHaveBeenCalledWith(42, '/repo');
    expect(result).toEqual({ success: true, failed: false, conflicted: false });
  });

  it('creates a new follow-up task and forwards worktree options', async () => {
    mockCreateIssueFromTaskResult.mockReturnValue({ success: true as const, issueNumber: 586 });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    const rawPayload = {
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      issue: {
        create: true,
        title: 'Implement follow-up effect with issue title',
        labels: ['bug', '', 'enhancement'],
      },
      base_branch: 'improve',
      worktree: {
        enabled: true,
        auto_pr: true,
        draft_pr: false,
        managed_pr: true,
      },
    } as never;
    const resolvedPayload = {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      issue: {
        create: true,
        title: 'Implement follow-up effect with issue title',
        labels: ['bug', '', 'enhancement'],
      },
      base_branch: 'improve',
      worktree: {
        enabled: true,
        auto_pr: true,
        draft_pr: false,
        managed_pr: true,
      },
    } as never;

    const result = await services.executeEffect(rawPayload, resolvedPayload, {} as never);

    expect(mockCreateIssueFromTaskResult).toHaveBeenCalledWith('Implement follow-up effect', {
      cwd: '/repo',
      title: 'Implement follow-up effect with issue title',
      labels: ['bug', 'enhancement'],
      outputMode: 'silent',
      gitProvider: expect.objectContaining({
        closeIssue: expect.any(Function),
      }),
    });
    expect(mockSaveTaskFile).toHaveBeenCalledWith('/repo', 'Implement follow-up effect', {
      workflow: 'takt-default',
      deduplicateActiveTargets: true,
      issue: 586,
      worktree: true,
      baseBranch: 'improve',
      autoPr: true,
      draftPr: false,
      managedPr: true,
    });
    expect(mockResolveBaseBranch).toHaveBeenCalledWith('/repo', 'improve');
    expect(result).toEqual({
      success: true,
      failed: false,
      taskName: 'task-1',
      tasksFile: '/repo/.takt/tasks.yaml',
      issueNumber: 586,
    });
  });

  it('preserves an explicit non-draft setting when enqueueing without a new issue', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    const result = await services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      worktree: {
        enabled: true,
        auto_pr: true,
        draft_pr: false,
        managed_pr: true,
      },
    } as never, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      worktree: {
        enabled: true,
        auto_pr: true,
        draft_pr: false,
        managed_pr: true,
      },
    }, {} as never);

    expect(mockSaveTaskFile).toHaveBeenCalledWith('/repo', 'Implement follow-up effect', {
      workflow: 'takt-default',
      deduplicateActiveTargets: true,
      worktree: true,
      autoPr: true,
      draftPr: false,
      managedPr: true,
    });
    expect(result).toEqual({
      success: true,
      failed: false,
      taskName: 'task-1',
      tasksFile: '/repo/.takt/tasks.yaml',
    });
  });

  it('creates a new follow-up task with opt-in base branch creation', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });
    const baseBranch = {
      name: 'improve',
      create_if_missing: {
        from: 'main',
        push: true,
      },
    };

    const result = await services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      base_branch: baseBranch,
    } as never, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      base_branch: baseBranch,
    }, {} as never);

    expect(mockCreateBaseBranchIfMissing).toHaveBeenCalledWith('/repo', baseBranch);
    expect(mockResolveBaseBranch).not.toHaveBeenCalled();
    expect(mockSaveTaskFile).toHaveBeenCalledWith('/repo', 'Implement follow-up effect', {
      workflow: 'takt-default',
      deduplicateActiveTargets: true,
      baseBranch: 'improve',
    });
    expect(result).toEqual({
      success: true,
      failed: false,
      taskName: 'task-1',
      tasksFile: '/repo/.takt/tasks.yaml',
    });
  });

  it('returns failed result when issue creation for enqueue_task fails', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    const result = await services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      issue: { create: true },
    }, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      issue: { create: true },
    }, {} as never);

    expect(result).toEqual({
      success: false,
      failed: true,
      issueCreated: false,
      taskEnqueued: false,
      stage: 'issue_creation',
      error: 'Failed to create issue from task',
    });
    expect(mockSaveTaskFile).not.toHaveBeenCalled();
  });

  it('returns partial success when an issue is created without a usable number', async () => {
    mockCreateIssueFromTaskResult.mockReturnValue({
      success: false,
      issueCreated: true,
      issueUrl: 'https://example.test/issues/unknown',
      error: 'Failed to extract issue number from created issue URL',
    });
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    const result = await services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      issue: { create: true },
    }, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      issue: { create: true },
    }, {} as never);

    expect(result).toEqual({
      success: false,
      failed: true,
      issueCreated: true,
      taskEnqueued: false,
      stage: 'issue_number_parsing',
      issueUrl: 'https://example.test/issues/unknown',
      error: 'Failed to extract issue number from created issue URL',
    });
    expect(mockSaveTaskFile).not.toHaveBeenCalled();
  });

  it('leaves the created issue open when enqueue_task task saving fails after issue creation', async () => {
    mockCreateIssueFromTaskResult.mockReturnValue({ success: true as const, issueNumber: 586 });
    mockSaveTaskFile.mockRejectedValueOnce(new Error('disk full'));

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    const result = await services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      issue: { create: true },
    }, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      issue: { create: true },
    }, {} as never);

    expect(mockCloseIssue).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      failed: true,
      issueCreated: true,
      taskEnqueued: false,
      stage: 'task_saving',
      issueNumber: 586,
      error: 'disk full',
    });
  });

  it('redacts secrets and local paths from enqueue_task issue failure results', async () => {
    mockCreateIssueFromTaskResult.mockReturnValue({ success: true as const, issueNumber: 586 });
    mockSaveTaskFile.mockRejectedValueOnce(
      new Error('token=plain-secret\nCannot write file:///Users/nrs/secret/tasks.yaml'),
    );
    mockCloseIssue.mockReturnValue({
      success: false,
      commentCreated: true,
      error: 'Authorization: Bearer ghp_123456789\nCannot close /Users/nrs/secret/issue',
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    const result = await services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      issue: { create: true },
    }, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      issue: { create: true },
    }, {} as never);

    expect(result).toEqual({
      success: false,
      failed: true,
      issueCreated: true,
      taskEnqueued: false,
      stage: 'task_saving',
      issueNumber: 586,
      error: 'token=[REDACTED]\nCannot write [path]',
    });
  });

  it('creates a PR follow-up task using pr head and base branches', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'main',
      comments: [],
      reviews: [],
      files: [],
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    const result = await services.executeEffect({
      type: 'enqueue_task',
      mode: 'from_pr',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      pr: '{context:route.pr.number}',
    }, {
      mode: 'from_pr',
      workflow: 'takt-default',
      task: 'Address review comments',
      pr: 42,
    }, {} as never);

    expect(mockSaveTaskFile).toHaveBeenCalledWith('/repo', 'Address review comments', {
      workflow: 'takt-default',
      deduplicateActiveTargets: true,
      worktree: true,
      branch: 'task/test-branch',
      baseBranch: 'main',
      autoPr: false,
      shouldPublishBranchToOrigin: true,
      prNumber: 42,
      cacciaExecutionSource: 'from_pr',
    });
    expect(mockResolveBaseBranch).toHaveBeenCalledWith('/repo', 'main');
    expect(result).toEqual({
      success: true,
      failed: false,
      taskName: 'task-1',
      tasksFile: '/repo/.takt/tasks.yaml',
      prNumber: 42,
    });
  });

  it('creates a PR follow-up task with opt-in base branch creation', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'main',
      comments: [],
      reviews: [],
      files: [],
    });
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });
    const baseBranch = {
      name: 'improve',
      create_if_missing: {
        from: 'main',
        push: true,
      },
    };

    const result = await services.executeEffect({
      type: 'enqueue_task',
      mode: 'from_pr',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      pr: '{context:route.pr.number}',
      base_branch: baseBranch,
    } as never, {
      mode: 'from_pr',
      workflow: 'takt-default',
      task: 'Address review comments',
      pr: 42,
      base_branch: baseBranch,
    }, {} as never);

    expect(mockCreateBaseBranchIfMissing).toHaveBeenCalledWith('/repo', baseBranch);
    expect(mockResolveBaseBranch).not.toHaveBeenCalled();
    expect(mockSaveTaskFile).toHaveBeenCalledWith('/repo', 'Address review comments', {
      workflow: 'takt-default',
      deduplicateActiveTargets: true,
      worktree: true,
      branch: 'task/test-branch',
      baseBranch: 'improve',
      autoPr: false,
      shouldPublishBranchToOrigin: true,
      prNumber: 42,
      cacciaExecutionSource: 'from_pr',
    });
    expect(result).toEqual({
      success: true,
      failed: false,
      taskName: 'task-1',
      tasksFile: '/repo/.takt/tasks.yaml',
      prNumber: 42,
    });
  });

  it('validates enqueue_task payload fields', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    await expect(services.executeEffect({
      type: 'enqueue_task',
      mode: 'from_pr',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      pr: '{context:route.pr.number}',
    }, {
      mode: 'from_pr',
      workflow: 'takt-default',
      task: 'Address review comments',
      pr: '42',
    }, {} as never)).rejects.toThrow('System effect requires positive safe integer field "pr"');
  });

  it('rejects unsafe enqueue_task PR numbers before fetching PR context or saving the task', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    await expect(services.executeEffect({
      type: 'enqueue_task',
      mode: 'from_pr',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      pr: '{context:route.pr.number}',
    }, {
      mode: 'from_pr',
      workflow: 'takt-default',
      task: 'Address review comments',
      pr: Number.MAX_SAFE_INTEGER + 1,
    }, {} as never)).rejects.toThrow('System effect requires positive safe integer field "pr"');

    expect(mockFetchPrReviewComments).not.toHaveBeenCalled();
    expect(mockSaveTaskFile).not.toHaveBeenCalled();
  });

  it('rejects malformed enqueue_task issue payloads at the effect boundary', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    await expect(services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      issue: '{structured:plan.issue}',
    }, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      issue: { create: 'yes', labels: ['bug'] },
    }, {} as never)).rejects.toThrow('System effect requires boolean field "issue.create"');
  });

  it('rejects non-string enqueue_task issue title at the effect boundary', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    await expect(services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      issue: '{structured:plan.issue}',
    }, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      issue: { create: true, title: 42, labels: ['bug'] },
    }, {} as never)).rejects.toThrow('System effect requires string field "issue.title"');
  });

  it('rejects malformed enqueue_task worktree payloads at the effect boundary', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    await expect(services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      worktree: {
        enabled: true,
      },
    }, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      worktree: { auto_pr: true },
    }, {} as never)).rejects.toThrow(
      'System effect requires "worktree.enabled" when auto_pr or draft_pr is true',
    );
  });

  it('rejects enqueue_task managed_pr without auto_pr at the effect boundary', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    await expect(services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      worktree: {
        enabled: true,
      },
    }, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      worktree: {
        enabled: true,
        managed_pr: true,
      },
    }, {} as never)).rejects.toThrow(
      'System effect requires "worktree.auto_pr" when "worktree.managed_pr" is true',
    );
  });

  it('rejects enqueue_task managed_pr without enabled at the effect boundary', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    await expect(services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      worktree: {
        auto_pr: true,
        managed_pr: true,
      },
    }, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      worktree: {
        auto_pr: true,
        managed_pr: true,
      },
    }, {} as never)).rejects.toThrow(
      'System effect requires "worktree.enabled" when auto_pr, draft_pr, or managed_pr is true',
    );
  });

  it('rejects malformed enqueue_task base_branch object at the effect boundary', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    await expect(services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      base_branch: {
        name: 'improve',
        create_if_missing: {
          from: 'main',
        },
      },
    } as never, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      base_branch: {
        name: 'improve',
      },
    }, {} as never)).rejects.toThrow('System effect requires object field "base_branch.create_if_missing"');
  });

  it('rejects non-boolean enqueue_task base_branch create_if_missing.push at the effect boundary', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    await expect(services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      base_branch: {
        name: 'improve',
        create_if_missing: {
          from: 'main',
          push: true,
        },
      },
    } as never, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      base_branch: {
        name: 'improve',
        create_if_missing: {
          from: 'main',
          push: 'true',
        },
      },
    }, {} as never)).rejects.toThrow('System effect requires boolean field "base_branch.create_if_missing.push"');
  });

  it('fails enqueue_task when base_branch is rejected by resolveBaseBranch', async () => {
    mockResolveBaseBranch.mockImplementation(() => {
      throw new Error('Base branch must be a branch name, not a remote-tracking ref: origin/improve');
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    await expect(services.executeEffect({
      type: 'enqueue_task',
      mode: 'new',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      base_branch: 'origin/improve',
    }, {
      mode: 'new',
      workflow: 'takt-default',
      task: 'Implement follow-up effect',
      base_branch: 'origin/improve',
    }, {} as never)).rejects.toThrow(
      'Base branch must be a branch name, not a remote-tracking ref: origin/improve',
    );
  });

  it('rejects from_pr enqueue_task payloads that include issue or worktree at the effect boundary', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Plan follow-up',
    });

    await expect(services.executeEffect({
      type: 'enqueue_task',
      mode: 'from_pr',
      workflow: 'takt-default',
      task: '{structured:plan.dummy_field}',
      pr: '{context:route.pr.number}',
      issue: '{structured:plan.issue}',
    }, {
      mode: 'from_pr',
      workflow: 'takt-default',
      task: 'Address review comments',
      pr: 42,
      issue: { create: true },
    }, {} as never)).rejects.toThrow('System effect mode "from_pr" does not allow field "issue"');
  });

  it('treats non-conflict merge failures as failed sync_with_root effects', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'merge' && argsArr[1] === '--ff') {
        throw createCommandError('merge failed', 'fatal: refusing to merge unrelated histories');
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Investigate failure',
    });

    const result = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);

    expect(result).toEqual({
      success: false,
      failed: true,
      conflicted: false,
      error: 'fatal: refusing to merge unrelated histories',
    });
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git',
      ['fetch', 'origin', 'refs/heads/task/test-branch:refs/remotes/origin/task/test-branch'],
      expect.objectContaining({ cwd: '/repo' }),
    );
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git',
      ['merge', '--ff', '--no-edit', 'refs/remotes/origin/improve'],
      expect.any(Object),
    );
  });

  it('syncs sync_with_root from a PR-scoped clone when cwd is not on the PR head branch', async () => {
    mockGetCurrentBranch.mockReturnValue('main');
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockReturnValue('');

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Investigate failure',
    });

    const result = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);
    const worktreePath = mockRemoveClone.mock.calls[0]?.[0] as string;

    expect(result).toEqual({
      success: true,
      failed: false,
      conflicted: false,
    });
    expect(mockResolveCloneBaseDir).toHaveBeenCalledWith('/repo');
    expect(mockCloneAndIsolate).toHaveBeenCalledWith('/repo', worktreePath);
    expect(worktreePath).toMatch(/^\/repo\/\.takt\/pr-sync-/);
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git',
      ['fetch', '/repo', 'refs/remotes/origin/task/test-branch:refs/takt/pr-sync/task/test-branch'],
      expect.objectContaining({ cwd: worktreePath }),
    );
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git',
      ['checkout', '-B', 'task/test-branch', 'refs/takt/pr-sync/task/test-branch'],
      expect.objectContaining({ cwd: worktreePath }),
    );
    expect(mockMaterializeCloneHeadToRootBranch).toHaveBeenCalledWith(
      worktreePath,
      '/repo',
      'task/test-branch',
    );
    expect(mockRelayPushCloneToOrigin).toHaveBeenCalledWith(
      worktreePath,
      '/repo',
      'task/test-branch',
    );
  });

  it('syncs sync_with_root when the project repo is already on the PR head branch', async () => {
    mockGetCurrentBranch.mockReturnValue('task/test-branch');
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (
        argsArr[0] === 'fetch'
        && argsArr[1] === '/repo'
        && argsArr[2] === 'refs/remotes/origin/task/test-branch:refs/heads/task/test-branch'
      ) {
        throw createCommandError(
          'checked out branch fetch',
          'fatal: refusing to fetch into branch refs/heads/task/test-branch checked out at /repo/.takt/pr-sync-1',
        );
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo',
      projectCwd: '/repo',
      task: 'Investigate failure',
    });

    const result = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);

    expect(result).toEqual({
      success: true,
      failed: false,
      conflicted: false,
    });
    expect(findGitCallIndex(
      (args) => args[0] === 'fetch'
        && args[1] === '/repo'
        && args[2] === 'refs/remotes/origin/task/test-branch:refs/heads/task/test-branch',
    )).toBe(-1);
    expect(findGitCallIndex(
      (args) => args[0] === 'fetch'
        && args[1] === '/repo'
        && args[2] === 'refs/remotes/origin/task/test-branch:refs/takt/pr-sync/task/test-branch',
    )).toBeGreaterThanOrEqual(0);
  });

  it('cleans up the PR-scoped clone when sync_with_root setup fails', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'checkout' && argsArr[1] === '-B') {
        throw createCommandError('checkout failed', 'fatal: cannot switch branch');
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Investigate failure',
    });

    const result = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);
    const worktreePath = mockRemoveClone.mock.calls[0]?.[0] as string;

    expect(result).toEqual({
      success: false,
      failed: true,
      conflicted: false,
      error: 'fatal: cannot switch branch',
    });
    expect(mockCloneAndIsolate).toHaveBeenCalledWith('/repo', worktreePath);
    expect(mockRemoveClone).toHaveBeenCalledWith(worktreePath);
  });

  it('rejects option-like PR head branch names before git fetch', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: '--help',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockGetCurrentBranch.mockReturnValue('--help');

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Investigate failure',
    });

    const result = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);

    expect(result).toEqual({
      success: false,
      failed: true,
      conflicted: false,
      error: 'Error: Refusing to fetch branch "--help" because it starts with "-"',
    });
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('marks merge conflicts as conflicted sync_with_root effects', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'merge' && argsArr[1] === '--ff') {
        throw createCommandError('merge conflict', 'CONFLICT (content): Merge conflict in src/file.ts');
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Investigate conflict',
    });

    const result = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);

    expect(result).toEqual({
      success: false,
      failed: false,
      conflicted: true,
      error: 'CONFLICT (content): Merge conflict in src/file.ts',
    });
    expect(mockExecFileSync).toHaveBeenCalledWith('git', ['merge', '--abort'], expect.any(Object));
  });

  it('cleans up the PR-scoped clone when sync_with_root conflicts without runtime state', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'merge' && argsArr[1] === '--ff') {
        throw createCommandError('merge conflict', 'CONFLICT (content): Merge conflict in src/file.ts');
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Investigate conflict',
    });

    const result = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);
    const worktreePath = mockCloneAndIsolate.mock.calls[0]?.[1] as string;

    expect(result).toEqual({
      success: false,
      failed: false,
      conflicted: true,
      error: 'CONFLICT (content): Merge conflict in src/file.ts',
    });
    expect(mockRemoveClone).toHaveBeenCalledTimes(1);
    expect(mockRemoveClone).toHaveBeenCalledWith(worktreePath);
  });

  it('fails sync_with_root when conflict cleanup cannot abort the merge', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'merge' && argsArr[1] === '--ff') {
        throw createCommandError('merge conflict', 'CONFLICT (content): Merge conflict in src/file.ts');
      }
      if (argsArr[0] === 'merge' && argsArr[1] === '--abort') {
        throw createCommandError('abort failed', 'fatal: no merge to abort');
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Investigate conflict',
    });

    const result = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);

    expect(result).toEqual({
      success: false,
      failed: true,
      conflicted: false,
      error: 'CONFLICT (content): Merge conflict in src/file.ts (merge abort failed: fatal: no merge to abort)',
    });
  });

  it('returns success for sync_with_root when base branch merge succeeds', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockReturnValue('');

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Sync branch',
    });

    const result = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);

    expect(result).toEqual({
      success: true,
      failed: false,
      conflicted: false,
    });
  });

  it('updates the PR head branch before merging the base branch in sync_with_root', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockReturnValue('');

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Sync branch',
    });

    const result = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);

    expect(result).toEqual({
      success: true,
      failed: false,
      conflicted: false,
    });
    const headFetchProject = findGitCallIndex(
      (args) => args[0] === 'fetch' && args[1] === 'origin' && args[2] === 'refs/heads/task/test-branch:refs/remotes/origin/task/test-branch',
    );
    const headFetchWorktree = findGitCallIndex(
      (args) => args[0] === 'fetch' && args[1] === '/repo' && args[2] === 'refs/remotes/origin/task/test-branch:refs/remotes/origin/task/test-branch',
    );
    const headMerge = findGitCallIndex(
      (args) => args[0] === 'merge' && args[1] === '--ff-only',
    );
    const baseFetchProject = findGitCallIndex(
      (args) => args[0] === 'fetch' && args[1] === 'origin' && args[2] === 'refs/heads/improve:refs/remotes/origin/improve',
    );
    const baseFetchWorktree = findGitCallIndex(
      (args) => args[0] === 'fetch' && args[1] === '/repo' && args[2] === 'refs/remotes/origin/improve:refs/remotes/origin/improve',
    );
    const baseMerge = findGitCallIndex(
      (args) => args[0] === 'merge' && args[1] === '--ff',
    );
    expect(headFetchProject).toBeGreaterThanOrEqual(0);
    expect(headFetchProject).toBeLessThan(headFetchWorktree);
    expect(headFetchWorktree).toBeLessThan(headMerge);
    expect(headMerge).toBeLessThan(baseFetchProject);
    expect(baseFetchProject).toBeLessThan(baseFetchWorktree);
    expect(baseFetchWorktree).toBeLessThan(baseMerge);
  });

  it('fails sync_with_root before touching the base branch when PR head fast-forward fails', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'fetch' && argsArr[2] === 'refs/heads/task/test-branch:refs/remotes/origin/task/test-branch') {
        return '';
      }
      if (argsArr[0] === 'merge' && argsArr[1] === '--ff-only') {
        throw createCommandError('fast-forward failed', 'fatal: Not possible to fast-forward, aborting.');
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Sync branch',
    });

    const result = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);

    expect(result).toEqual({
      success: false,
      failed: true,
      conflicted: false,
      error: 'fatal: Not possible to fast-forward, aborting.',
    });
    expect(mockExecFileSync).not.toHaveBeenCalledWith(
      'git',
      ['fetch', 'origin', 'refs/heads/improve:refs/remotes/origin/improve'],
      expect.any(Object),
    );
  });

  it('returns success for comment_pr effect', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Comment on PR',
    });

    const result = await services.executeEffect({ type: 'comment_pr', pr: 42, body: 'Looks good' }, {
      pr: 42,
      body: 'Looks good',
    }, {} as never);

    expect(mockCommentOnPr).toHaveBeenCalledWith(42, 'Looks good', '/repo');
    expect(result).toEqual({ success: true, failed: false });
  });

  it('returns failed comment_pr effect results with provider errors', async () => {
    mockCommentOnPr.mockReturnValue({ success: false, error: 'comment failed' });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Comment on PR',
    });

    const result = await services.executeEffect({ type: 'comment_pr', pr: 42, body: 'Looks good' }, {
      pr: 42,
      body: 'Looks good',
    }, {} as never);

    expect(result).toEqual({
      success: false,
      failed: true,
      error: 'comment failed',
    });
  });

  it('plain_textは改行と長いバッククォート列を含む本文全体を囲む', async () => {
    const services = new DefaultSystemStepServices({ cwd: '/repo/worktree', projectCwd: '/repo', task: 'Comment' });
    const body = '[unit](https://example.invalid)\n`````\n[run](https://example.invalid/run)';
    await services.executeEffect({ type: 'comment_pr', pr: 42, body, body_format: 'plain_text' },
      { pr: 42, body, body_format: 'plain_text' }, {} as never);
    expect(mockCommentOnPr).toHaveBeenCalledWith(42, `\`\`\`\`\`\`text\n${body}\n\`\`\`\`\`\``, '/repo');
  });

  it('body中の設定名は出力方式を変更せず未指定時はMarkdown本文をそのまま渡す', async () => {
    const services = new DefaultSystemStepServices({ cwd: '/repo/worktree', projectCwd: '/repo', task: 'Comment' });
    const body = 'body_format: plain_text [run](https://github.com/org/repo/actions/runs/10)';
    await services.executeEffect({ type: 'comment_pr', pr: 42, body }, { pr: 42, body }, {} as never);
    expect(mockCommentOnPr).toHaveBeenCalledWith(42, body, '/repo');
  });

  it('解決済みpayloadの不正なbody_formatは投稿前に拒否する', async () => {
    const services = new DefaultSystemStepServices({ cwd: '/repo/worktree', projectCwd: '/repo', task: 'Comment' });
    await expect(services.executeEffect({ type: 'comment_pr', pr: 42, body: 'Comment' },
      { pr: 42, body: 'Comment', body_format: 'html' }, {} as never)).rejects.toThrow();
    expect(mockCommentOnPr).not.toHaveBeenCalled();
  });

  it('validates comment_pr payload fields', async () => {
    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Comment on PR',
    });

    await expect(services.executeEffect({ type: 'comment_pr', pr: 42, body: 'Looks good' }, {
      pr: '42',
      body: 'Looks good',
    }, {} as never)).rejects.toThrow('System effect requires positive safe integer field "pr"');
  });

  it('returns success for resolve_conflicts_with_ai when AI resolves a merge conflict', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'merge' && argsArr[1] === '--ff') {
        throw createCommandError('merge conflict', 'CONFLICT (content): Merge conflict in src/file.ts');
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Resolve conflicts',
    });

    const result = await services.executeEffect({ type: 'resolve_conflicts_with_ai', pr: 42 }, { pr: 42 }, {} as never);

    expect(result).toEqual({
      success: true,
      failed: false,
      conflicted: false,
    });
    expect(mockAgentCall).toHaveBeenCalled();
    expect(mockCaptureConflictFiles).toHaveBeenCalledWith(expect.any(String), { SAFE_GIT: '1' });
    expect(mockValidateConflictFiles).toHaveBeenCalledOnce();
  });

  it('returns success for resolve_conflicts_with_ai without calling AI when there is no conflict', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockReturnValue('');

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Resolve conflicts',
    });

    const result = await services.executeEffect({ type: 'resolve_conflicts_with_ai', pr: 42 }, { pr: 42 }, {} as never);

    expect(result).toEqual({
      success: true,
      failed: false,
      conflicted: false,
    });
    expect(mockAgentCall).not.toHaveBeenCalled();
    expect(findGitCallIndex((args) => args[0] === 'merge' && args[1] === '--ff-only')).toBeGreaterThanOrEqual(0);
    expect(findGitCallIndex((args) => args[0] === 'merge' && args[1] === '--ff')).toBeGreaterThanOrEqual(0);
  });

  it('runs resolve_conflicts_with_ai on a PR-scoped clone when cwd is not on the PR head branch', async () => {
    mockGetCurrentBranch.mockReturnValue('main');
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'merge' && argsArr[1] === '--ff') {
        throw createCommandError('merge conflict', 'CONFLICT (content): Merge conflict in src/file.ts');
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Resolve conflicts',
    });

    const result = await services.executeEffect(
      { type: 'resolve_conflicts_with_ai', pr: 42 },
      { pr: 42 },
      {} as never,
    );
    const worktreePath = mockRemoveClone.mock.calls[0]?.[0] as string;

    expect(result).toEqual({
      success: true,
      failed: false,
      conflicted: false,
    });
    expect(mockResolveCloneBaseDir).toHaveBeenCalledWith('/repo');
    expect(mockCloneAndIsolate).toHaveBeenCalledWith('/repo', worktreePath);
    expect(worktreePath).toMatch(/^\/repo\/\.takt\/pr-sync-/);
    expect(mockAgentCall).toHaveBeenCalledWith(
      'message:Resolve conflicts',
      expect.objectContaining({ cwd: worktreePath }),
    );
    expect(mockMaterializeCloneHeadToRootBranch).toHaveBeenCalledWith(
      worktreePath,
      '/repo',
      'task/test-branch',
    );
    expect(mockRelayPushCloneToOrigin).toHaveBeenCalledWith(
      worktreePath,
      '/repo',
      'task/test-branch',
    );
  });

  it('hands off sync_with_root conflicts to resolve_conflicts_with_ai on the same worktree', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    let baseMergeCalls = 0;
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'merge' && argsArr[1] === '--ff') {
        baseMergeCalls += 1;
        throw createCommandError('merge conflict', 'CONFLICT (content): Merge conflict in src/file.ts');
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Resolve conflicts',
    });

    const syncResult = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);
    const resolveResult = await services.executeEffect(
      { type: 'resolve_conflicts_with_ai', pr: 42 },
      { pr: 42 },
      {} as never,
    );

    expect(syncResult).toEqual({
      success: false,
      failed: false,
      conflicted: true,
      error: 'CONFLICT (content): Merge conflict in src/file.ts',
    });
    expect(resolveResult).toEqual({
      success: true,
      failed: false,
      conflicted: false,
    });
    expect(baseMergeCalls).toBe(2);
    expect(mockExecFileSync).toHaveBeenCalledWith('git', ['merge', '--abort'], expect.any(Object));
    expect(mockAgentCall).toHaveBeenCalled();
  });

  it('reuses the same PR-scoped worktree across system service instances after sync_with_root conflict', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    let baseMergeCalls = 0;
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'merge' && argsArr[1] === '--ff') {
        baseMergeCalls += 1;
        throw createCommandError('merge conflict', 'CONFLICT (content): Merge conflict in src/file.ts');
      }
      return '';
    });

    const runtimeState = {
      cache: new Map<string, unknown>(),
      cleanupHandlers: new Set<() => void>(),
    };
    const prepareServices = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Resolve conflicts',
      runtimeState,
    });
    const resolveServices = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Resolve conflicts',
      runtimeState,
    });

    const syncResult = await prepareServices.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);
    const resolveResult = await resolveServices.executeEffect(
      { type: 'resolve_conflicts_with_ai', pr: 42 },
      { pr: 42 },
      {} as never,
    );
    const worktreePath = mockCloneAndIsolate.mock.calls[0]?.[1] as string;

    expect(syncResult).toEqual({
      success: false,
      failed: false,
      conflicted: true,
      error: 'CONFLICT (content): Merge conflict in src/file.ts',
    });
    expect(resolveResult).toEqual({
      success: true,
      failed: false,
      conflicted: false,
    });
    expect(mockCloneAndIsolate).toHaveBeenCalledTimes(1);
    expect(mockRemoveClone).toHaveBeenCalledTimes(1);
    expect(mockRemoveClone).toHaveBeenCalledWith(worktreePath);
    expect(baseMergeCalls).toBe(2);
    expect(mockAgentCall).toHaveBeenCalledWith(
      'message:Resolve conflicts',
      expect.objectContaining({ cwd: worktreePath }),
    );
  });

  it('includes merge abort failure details when AI conflict resolution fails', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockAgentCall.mockResolvedValue({
      status: 'error',
      error: 'AI conflict resolution failed',
      content: '',
      persona: 'conflict-resolver',
      timestamp: new Date(),
    });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'merge' && argsArr[1] === '--ff') {
        throw createCommandError('merge conflict', 'CONFLICT (content): Merge conflict in src/file.ts');
      }
      if (argsArr[0] === 'merge' && argsArr[1] === '--abort') {
        throw createCommandError('abort failed', 'fatal: no merge to abort');
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Resolve conflicts',
    });

    const result = await services.executeEffect({ type: 'resolve_conflicts_with_ai', pr: 42 }, { pr: 42 }, {} as never);

    expect(result).toEqual({
      success: false,
      failed: true,
      conflicted: true,
      error: 'AI conflict resolution failed (merge abort failed: fatal: no merge to abort)',
    });
  });

  it('keeps resolve_conflicts_with_ai failure reproducible after sync_with_root conflict handoff', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    mockAgentCall.mockResolvedValue({
      status: 'error',
      error: 'AI conflict resolution failed',
      content: '',
      persona: 'conflict-resolver',
      timestamp: new Date(),
    });
    let conflictMergeCalls = 0;
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'merge' && argsArr[1] === '--ff') {
        conflictMergeCalls += 1;
        throw createCommandError('merge conflict', 'CONFLICT (content): Merge conflict in src/file.ts');
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Resolve conflicts',
    });

    const syncResult = await services.executeEffect({ type: 'sync_with_root', pr: 42 }, { pr: 42 }, {} as never);
    const resolveResult = await services.executeEffect(
      { type: 'resolve_conflicts_with_ai', pr: 42 },
      { pr: 42 },
      {} as never,
    );

    expect(syncResult).toEqual({
      success: false,
      failed: false,
      conflicted: true,
      error: 'CONFLICT (content): Merge conflict in src/file.ts',
    });
    expect(resolveResult).toEqual({
      success: false,
      failed: true,
      conflicted: true,
      error: 'AI conflict resolution failed',
    });
    expect(conflictMergeCalls).toBe(2);
    expect(mockExecFileSync).toHaveBeenCalledWith('git', ['merge', '--abort'], expect.any(Object));
  });

  it('aborts stale merge state before retrying resolve_conflicts_with_ai', async () => {
    mockFetchPrReviewComments.mockReturnValue({
      number: 42,
      title: 'Follow-up PR',
      body: 'Body',
      url: 'https://example.test/pr/42',
      headRefName: 'task/test-branch',
      baseRefName: 'improve',
      comments: [],
      reviews: [],
      files: [],
    });
    let mergeBaseCalls = 0;
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'merge' && argsArr[1] === '--ff') {
        mergeBaseCalls += 1;
        if (mergeBaseCalls === 1) {
          throw createCommandError('merge in progress', 'fatal: You have not concluded your merge (MERGE_HEAD exists)');
        }
        throw createCommandError('merge conflict', 'CONFLICT (content): Merge conflict in src/file.ts');
      }
      return '';
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Resolve conflicts',
    });

    const result = await services.executeEffect(
      { type: 'resolve_conflicts_with_ai', pr: 42 },
      { pr: 42 },
      {} as never,
    );

    expect(result).toEqual({
      success: true,
      failed: false,
      conflicted: false,
    });
    expect(mockExecFileSync).toHaveBeenCalledWith('git', ['merge', '--abort'], expect.any(Object));
    expect(mockAgentCall).toHaveBeenCalled();
  });

  it('throws when branch_context cannot resolve the current branch', () => {
    mockGetCurrentBranch.mockImplementationOnce(() => {
      throw createCommandError('branch lookup failed', 'fatal: not a git repository');
    });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Inspect context',
    });

    expect(() => services.resolveSystemInput({ type: 'branch_context', source: 'current_task', as: 'branch' })).toThrow(
      'Failed to resolve current branch: fatal: not a git repository',
    );
  });

  it('returns successful merge_pr effect results', async () => {
    mockMergePr.mockReturnValue({ success: true as const });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Prepare merge',
    });

    const result = await services.executeEffect({ type: 'merge_pr', pr: 42 }, { pr: 42 }, {} as never);

    expect(mockMergePr.mock.calls[0]?.slice(0, 2)).toEqual([42, '/repo']);
    expect(result).toEqual({ success: true, failed: false });
  });

  it.each([false, true])('merge_prは現在のclone HEADを使い、preserveHeadBranch=%sを反映する', async (preserveHeadBranch) => {
    const headSha = 'b'.repeat(40);
    mockExecFileSync.mockReturnValue(headSha);
    mockMergePr.mockReturnValue({ success: true });
    const services = new DefaultSystemStepServices({
      cwd: '/repo/clone', projectCwd: '/repo', task: 'Prepare merge',
      prExecutionContext: {
        prNumber: 42, headBranch: 'feature/pr', baseBranch: 'main', headSha: 'a'.repeat(40),
        headRepositoryUrl: '/repo', headRepositoryPushUrls: ['/repo'],
        preserveHeadBranch,
      },
      prGitOperations: { fetch: vi.fn(), push: vi.fn() },
    });

    const result = await services.executeEffect({ type: 'merge_pr', pr: 42 }, { pr: 42 }, {} as never);

    expect(result).toEqual({ success: true, failed: false });
    expect(mockMergePr).toHaveBeenCalledWith(42, '/repo', undefined, headSha,
      ...(preserveHeadBranch ? [{ deleteBranch: false }] : []));
  });

  it('does not merge if the clone HEAD differs from the configured verified SHA', async () => {
    const verifiedHead = 'a'.repeat(40);
    mockExecFileSync.mockReturnValue('b'.repeat(40));
    const services = new DefaultSystemStepServices({
      cwd: '/repo/clone', projectCwd: '/repo', task: 'Merge verified head',
      prExecutionContext: {
        prNumber: 42, headBranch: 'feature/pr', baseBranch: 'main', headSha: verifiedHead,
        headRepositoryUrl: '/repo', headRepositoryPushUrls: ['/repo'],
      },
    });

    const result = await services.executeEffect(
      { type: 'merge_pr', pr: 42, head_sha: '{context:wait_ci.status.headSha}' },
      { pr: 42, head_sha: verifiedHead },
      {} as never,
    );

    expect(result).toMatchObject({ success: false });
    expect(mockMergePr).not.toHaveBeenCalled();
  });

  it('returns failed merge_pr effect results with provider errors', async () => {
    mockMergePr.mockReturnValue({ success: false, error: 'merge blocked by checks' });

    const services = new DefaultSystemStepServices({
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      task: 'Prepare merge',
    });

    const result = await services.executeEffect({ type: 'merge_pr', pr: 42 }, { pr: 42 }, {} as never);

    expect(mockMergePr.mock.calls[0]?.slice(0, 2)).toEqual([42, '/repo']);
    expect(result).toEqual({
      success: false,
      failed: true,
      error: 'merge blocked by checks',
    });
  });
});
