vi.mock('../features/tasks/execute/providerPreflight.js', () => ({ checkTaskNameProvider: vi.fn(async () => undefined), checkTaskProviders: vi.fn(async () => undefined), terminalProviderConfirmation: vi.fn(() => undefined) }));
import { describe, expect, it, vi, beforeEach } from 'vitest';

const {
  mockExecuteTaskWorkflow,
  mockLoadWorkflowByIdentifier,
  mockIsWorkflowPath,
} = vi.hoisted(() => ({
  mockExecuteTaskWorkflow: vi.fn(),
  mockLoadWorkflowByIdentifier: vi.fn(),
  mockIsWorkflowPath: vi.fn(() => false),
}));

vi.mock('../shared/prompt/index.js', () => ({
}));

vi.mock('../infra/config/index.js', () => ({
  loadWorkflowByIdentifier: (...args: unknown[]) => mockLoadWorkflowByIdentifier(...args),
  isWorkflowPath: mockIsWorkflowPath,
  resolveWorkflowConfigValues: vi.fn(() => ({
    language: 'en',
    personaProviders: {},
    providerRouting: {},
    providerProfiles: {},
  })),
  listWorkflows: vi.fn(() => ['default']),
  listWorkflowEntries: vi.fn(() => []),
}));

vi.mock('../infra/config/resolveConfigValue.js', () => ({
  resolveProviderOptionsWithTrace: vi.fn(() => ({
    value: undefined,
    source: undefined,
    originResolver: undefined,
  })),
}));

vi.mock('../infra/task/index.js', () => ({
  createSharedClone: vi.fn(),
  autoCommitAndPush: vi.fn(),
  summarizeTaskName: vi.fn(),
  resolveBaseBranch: vi.fn(() => ({ branch: 'main' })),
  buildTaskInstruction: vi.fn((_taskDir: string, orderFile: string) => `Primary spec: \`${orderFile}\`.`),
  TaskRunner: vi.fn(function () {
    return { addTask: vi.fn() };
  }),
}));

vi.mock('../shared/ui/index.js', () => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  success: vi.fn(),
  withProgress: async <T>(
    _startMessage: string,
    _completionMessage: string | ((result: T) => string),
    operation: () => Promise<T>,
  ): Promise<T> => operation(),
}));

vi.mock('../shared/ui/StatusLine.js', () => ({
  statusLine: {
    start: vi.fn(),
    stop: vi.fn(),
  },
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../infra/pr-summary/service.js', () => ({
  beginRunSummary: vi.fn(async () => undefined),
  saveCompletedRunSummary: vi.fn(),
}));

vi.mock('../infra/github/index.js', () => ({
  buildPrBody: vi.fn(),
}));

vi.mock('../features/tasks/execute/taskWorkflowExecution.js', () => ({
  executeTaskWorkflow: (...args: unknown[]) => mockExecuteTaskWorkflow(...args),
}));

vi.mock('../features/workflowSelection/index.js', () => ({
  selectWorkflow: vi.fn(),
}));

import { selectAndExecuteTask } from '../features/tasks/execute/selectAndExecute.js';
import { beginRunSummary, saveCompletedRunSummary } from '../infra/pr-summary/service.js';

describe('selectAndExecuteTask workflow execution API bridge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadWorkflowByIdentifier.mockReturnValue({ name: 'default', steps: [] });
    mockExecuteTaskWorkflow.mockResolvedValue({ success: true });
  });

  it('routes direct CLI execution through runWorkflowExecution before the workflow executor', async () => {
    await selectAndExecuteTask('/project', 'Bridge CLI path', {
      workflow: 'default',
      skipTaskList: true,
    });

    expect(mockExecuteTaskWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        task: 'Bridge CLI path',
        cwd: '/project',
        projectCwd: '/project',
        workflowIdentifier: 'default',
      }),
      expect.any(Function),
    );
  });

  it.each([true, false])('uses the starting empty tree for a direct CLI summary only on success=%s', async (success) => {
    const base = { kind: 'empty-tree', tree: 'a'.repeat(40) } as const;
    const runDirectory = '/project/.takt/runs/cli-run';
    vi.mocked(beginRunSummary).mockResolvedValueOnce(base);
    mockExecuteTaskWorkflow.mockResolvedValueOnce({ success, runDirectory });

    await expect(selectAndExecuteTask('/project', 'Bridge CLI path', {
      workflow: 'default', skipTaskList: true, failureMode: 'return',
    })).resolves.toEqual({ success });

    if (success) {
      expect(saveCompletedRunSummary).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        cwd: '/project', executionDirectory: '/project', base, runId: 'cli-run', runDirectory,
      }));
    } else {
      expect(saveCompletedRunSummary).not.toHaveBeenCalled();
    }
  });
});
