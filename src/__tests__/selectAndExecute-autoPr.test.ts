vi.mock('../features/tasks/execute/providerPreflight.js', () => ({ checkTaskNameProvider: vi.fn(async () => undefined), checkTaskProviders: vi.fn(async () => undefined), terminalProviderConfirmation: vi.fn(() => undefined) }));
/**
 * Tests for selectAndExecuteTask behavior in execute path
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { executeTaskWithResult } from '../features/tasks/execute/taskExecution.js';
import type { TaskRunner } from '../infra/task/index.js';

const {
  mockAddTask,
  mockCompleteTask,
  mockFailTask,
  mockExecuteTask,
  mockResolveWorkflowConfigValue,
} = vi.hoisted(() => ({
  mockAddTask: vi.fn<TaskRunner['addTask']>(() => ({
    name: 'test-task',
    content: 'test task',
    filePath: '/project/.takt/tasks.yaml',
    createdAt: '2026-02-14T00:00:00.000Z',
    status: 'pending',
    data: { task: 'test task' },
  })),
  mockCompleteTask: vi.fn(),
  mockFailTask: vi.fn(),
  mockExecuteTask: vi.fn<typeof executeTaskWithResult>(),
  mockResolveWorkflowConfigValue: vi.fn((_: string, key: string) => (key === 'autoPr' ? undefined : 'default')),
}));

vi.mock('../infra/config/index.js', () => ({
  resolveWorkflowConfigValue: mockResolveWorkflowConfigValue,
  listWorkflows: vi.fn(() => ['default']),
  listWorkflowEntries: vi.fn(() => []),
  loadWorkflowByIdentifier: vi.fn((identifier: string) => (identifier === 'default' ? { name: 'default' } : null)),
  isWorkflowPath: vi.fn(() => false),
}));

vi.mock('../infra/task/index.js', () => ({
  createSharedClone: vi.fn(),
  autoCommitAndPush: vi.fn(),
  summarizeTaskName: vi.fn(),
  resolveBaseBranch: vi.fn(() => ({ branch: 'main' })),
  TaskRunner: vi.fn(function () {
    return {
      addTask: mockAddTask,
      completeTask: (...args: unknown[]) => mockCompleteTask(...args),
      failTask: (...args: unknown[]) => mockFailTask(...args),
    };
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

vi.mock('../features/tasks/execute/taskExecution.js', () => ({
  executeTaskWithResult: mockExecuteTask,
}));

vi.mock('../features/workflowSelection/index.js', () => ({
  warnMissingWorkflows: vi.fn(),
  selectWorkflowFromCategorizedWorkflows: vi.fn(),
  selectWorkflowFromEntries: vi.fn(),
  selectWorkflow: vi.fn(),
}));

import { loadWorkflowByIdentifier } from '../infra/config/index.js';
import { autoCommitAndPush } from '../infra/task/index.js';
import { selectWorkflow } from '../features/workflowSelection/index.js';
import { selectAndExecuteTask, determineWorkflow } from '../features/tasks/execute/selectAndExecute.js';
import { error } from '../shared/ui/index.js';

const mockLoadWorkflowByIdentifier = vi.mocked(loadWorkflowByIdentifier);
const mockAutoCommitAndPush = vi.mocked(autoCommitAndPush);
const mockSelectWorkflow = vi.mocked(selectWorkflow);
const mockError = vi.mocked(error);

beforeEach(() => {
  vi.clearAllMocks();
  mockExecuteTask.mockResolvedValue({ success: true });
});

describe('selectAndExecuteTask (execute path)', () => {
  it('should execute in-place without worktree setup or PR prompts', async () => {
    await selectAndExecuteTask('/project', 'test task', {
      workflow: 'default',
    });

    expect(mockAutoCommitAndPush).not.toHaveBeenCalled();
    expect(mockAddTask).toHaveBeenCalledWith('test task', { workflow: 'default' });
    expect(mockExecuteTask).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/project', projectCwd: '/project' }),
    );
  });

  it('should call selectWorkflow when no override is provided', async () => {
    mockSelectWorkflow.mockResolvedValue('selected-workflow');

    const selected = await determineWorkflow('/project');

    expect(selected).toBe('selected-workflow');
    expect(mockSelectWorkflow).toHaveBeenCalledWith('/project');
  });

  it('should accept repertoire scoped workflow override when it exists', async () => {
    mockLoadWorkflowByIdentifier.mockReturnValueOnce({ name: '@nrslib/takt-ensembles/critical-thinking' } as never);

    const selected = await determineWorkflow('/project', '@nrslib/takt-ensembles/critical-thinking');

    expect(selected).toBe('@nrslib/takt-ensembles/critical-thinking');
  });

  it('should reject a missing workflow override', async () => {
    mockLoadWorkflowByIdentifier.mockReturnValueOnce(null);

    const selected = await determineWorkflow('/project', 'missing-workflow');

    expect(selected).toBeNull();
    expect(mockError).toHaveBeenCalledWith(expect.stringContaining('missing-workflow'));
  });

  it('should sanitize workflow override before terminal output', async () => {
    mockLoadWorkflowByIdentifier.mockReturnValueOnce(null);

    const selected = await determineWorkflow('/project', 'bad\x1b[31m-workflow\n');

    expect(selected).toBeNull();
    expect(mockError).toHaveBeenCalledWith(expect.stringContaining('bad-workflow\\n'));
  });

  it('should fail task record when executeTaskWithResult throws', async () => {
    mockExecuteTask.mockRejectedValue(new Error('boom'));

    await expect(selectAndExecuteTask('/project', 'test task', {
      workflow: 'default',
    })).rejects.toThrow('boom');

    expect(mockAddTask).toHaveBeenCalledTimes(1);
    expect(mockFailTask).toHaveBeenCalledTimes(1);
    expect(mockCompleteTask).not.toHaveBeenCalled();
  });

  it('should record task and complete when executeTaskWithResult succeeds', async () => {
    mockExecuteTask.mockResolvedValue({ success: true });

    await selectAndExecuteTask('/project', 'test task', {
      workflow: 'default',
    });

    expect(mockAddTask).toHaveBeenCalledWith('test task', { workflow: 'default' });
    expect(mockCompleteTask).toHaveBeenCalledTimes(1);
    expect(mockFailTask).not.toHaveBeenCalled();
  });

  it('should record task and fail when executeTaskWithResult fails', async () => {
    mockExecuteTask.mockResolvedValue({ success: false });

    const processExitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process exit');
    }) as (code?: string | number | null | undefined) => never);

    await expect(selectAndExecuteTask('/project', 'test task', {
      workflow: 'default',
    })).rejects.toThrow('process exit');

    expect(mockAddTask).toHaveBeenCalledWith('test task', { workflow: 'default' });
    expect(mockFailTask).toHaveBeenCalledTimes(1);
    expect(mockCompleteTask).not.toHaveBeenCalled();
    processExitSpy.mockRestore();
  });
});
