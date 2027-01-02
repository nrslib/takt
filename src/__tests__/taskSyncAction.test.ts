import { inspect } from 'node:util';
import { describe, expect, it, vi, beforeEach } from 'vitest';

const {
  mockResolveNonWorkflowProviderModel,
  mockCaptureConflictFiles,
  mockValidateConflictFiles,
  mockDisplayFlush,
  mockGitOperation,
  mockReadMergeHead,
  mockStructuredLogger,
} = vi.hoisted(() => ({
  mockResolveNonWorkflowProviderModel: vi.fn(),
  mockCaptureConflictFiles: vi.fn(),
  mockValidateConflictFiles: vi.fn(),
  mockDisplayFlush: vi.fn(),
  mockGitOperation: vi.fn(),
  mockReadMergeHead: vi.fn(),
  mockStructuredLogger: { info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../infra/task/git-environment.js', () => ({
  buildSafeGitEnvironment: vi.fn(async () => ({ SAFE_GIT: '1' })),
}));
vi.mock('../infra/service/syncConflictFiles.js', () => ({
  captureSyncConflictFiles: (...args: unknown[]) => mockCaptureConflictFiles(...args),
}));
vi.mock('../infra/task/merge-head.js', async (original) => ({
  ...await original<typeof import('../infra/task/merge-head.js')>(),
  readMergeHead: mockReadMergeHead,
  isSameMergeHead: (_path: string, expected: unknown) => activeMerge === expected,
}));

function gitConflictError(): Error {
  return Object.assign(new Error('CONFLICT'), {
    status: 1,
    stdout: 'Automatic merge failed; fix conflicts and then commit the result.\n',
    stderr: '',
  });
}

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn((command, args, options) => {
    if (args[0] === 'rev-parse' && args.at(-1) === 'MERGE_HEAD') return `${MERGE_HEAD_PATH}\n`;
    if (args[0] === 'rev-parse' && args[1] === '--verify') return MERGE_SHA;
    try {
      const result = mockGitOperation(command, args, options);
      if (args[1] === '--abort' || args[0] === 'commit') activeMerge = undefined;
      return result;
    } catch (error) {
      if (args[0] === 'merge' && args[1] === MERGE_SHA && error instanceof Error && error.message === 'CONFLICT') {
        activeMerge = { sha: MERGE_SHA };
      }
      throw error;
    }
  }),
}));

vi.mock('../shared/ui/index.js', () => ({
  success: vi.fn(),
  error: vi.fn(),
  StreamDisplay: vi.fn(function () {
    return { createHandler: vi.fn(() => vi.fn()), flush: mockDisplayFlush };
  }),
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: vi.fn(() => mockStructuredLogger),
}));

const mockAgentCall = vi.fn();

vi.mock('../infra/providers/index.js', () => ({
  getProvider: vi.fn(() => ({
    getRuntimeInstructions: vi.fn(() => null),
    setup: vi.fn(() => ({ call: mockAgentCall })),
  })),
}));

vi.mock('../infra/config/index.js', () => ({
  getLanguage: vi.fn(() => 'en'),
  resolveConfigValues: vi.fn(() => ({ syncConflictResolver: undefined })),
  resolveNonWorkflowProviderModel: (...args: unknown[]) =>
    mockResolveNonWorkflowProviderModel(...args),
  resolveNonWorkflowProviderOptions: vi.fn(() => ({
    codex: { skills: { repo: false, user: false } },
  })),
}));

const mockRelayPushCloneToOrigin = vi.fn();
vi.mock('../infra/task/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  relayPushCloneToOrigin: (...args: unknown[]) => mockRelayPushCloneToOrigin(...args),
}));

vi.mock('../shared/prompts/index.js', () => ({
  loadTemplate: vi.fn((_name: string, _lang: string, vars?: Record<string, string>) => {
    if (_name === 'sync_conflict_resolver_system_prompt') return 'system-prompt';
    if (_name === 'sync_conflict_resolver_message') return `message:${vars?.originalInstruction ?? ''}`;
    return '';
  }),
}));

import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { error as logError } from '../shared/ui/index.js';
import { getProvider } from '../infra/providers/index.js';
import { resolveConfigValues } from '../infra/config/index.js';
import { syncBranchWithRoot } from '../features/tasks/list/taskSyncAction.js';
import type { TaskListItem } from '../infra/task/index.js';
import type { AgentResponse } from '../core/models/index.js';

const mockExistsSync = vi.mocked(fs.existsSync);
const mockExecFileSync = vi.mocked(execFileSync);
const mockLogError = vi.mocked(logError);
const mockGetProvider = vi.mocked(getProvider);
const mockResolveConfigValues = vi.mocked(resolveConfigValues);

function makeTask(overrides: Partial<TaskListItem> = {}): TaskListItem {
  return {
    kind: 'completed',
    name: 'test-task',
    branch: 'task/test-task',
    createdAt: '2026-01-01T00:00:00Z',
    filePath: '/project/.takt/tasks.yaml',
    content: 'Implement feature X',
    worktreePath: '/project-worktrees/test-task',
    ...overrides,
  };
}

function makeAgentResponse(overrides: Partial<AgentResponse> = {}): AgentResponse {
  return {
    persona: 'conflict-resolver',
    status: 'done',
    content: 'Conflicts resolved',
    timestamp: new Date(),
    ...overrides,
  };
}

const PROJECT_DIR = '/project';
const MERGE_HEAD_PATH = '/project/.git/worktrees/test-task/MERGE_HEAD';
const MERGE_SHA = 'a'.repeat(40);
let activeMerge: { sha: string } | undefined;

describe('syncBranchWithRoot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGitOperation.mockReset().mockReturnValue('');
    mockReadMergeHead.mockReset().mockImplementation(() => activeMerge);
    activeMerge = undefined;
    mockExistsSync.mockReturnValue(true);
    mockAgentCall.mockResolvedValue(makeAgentResponse());
    mockResolveConfigValues.mockReturnValue({ syncConflictResolver: undefined } as never);
    mockResolveNonWorkflowProviderModel.mockReturnValue({ provider: 'claude', model: 'sonnet' });
    mockRelayPushCloneToOrigin.mockReturnValue(undefined);
    mockCaptureConflictFiles.mockReset();
    mockValidateConflictFiles.mockReset();
    mockCaptureConflictFiles.mockReturnValue({ validateAndStage: mockValidateConflictFiles });
  });

  it('throws when called with a non-task BranchActionTarget', async () => {
    const branchTarget = {
      info: { branch: 'some-branch', commit: 'abc123' },
      originalInstruction: 'Do something',
    };

    await expect(
      syncBranchWithRoot(PROJECT_DIR, branchTarget as never),
    ).rejects.toThrow('Sync requires a task target.');
  });

  it('reports failure when worktreePath is missing', async () => {
    const task = makeTask({ worktreePath: undefined });

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(result).toMatchObject({ success: false });
    expect(mockLogError).toHaveBeenCalledWith(
      expect.stringContaining('Worktree directory does not exist'),
    );
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('reports failure when worktreePath does not exist on disk', async () => {
    const task = makeTask();
    mockExistsSync.mockReturnValue(false);

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(result).toMatchObject({ success: false });
    expect(mockLogError).toHaveBeenCalledWith(
      expect.stringContaining('Worktree directory does not exist'),
    );
  });

  it('reports failure when git fetch fails', async () => {
    const task = makeTask();
    mockGitOperation.mockImplementationOnce(() => { throw new Error('fetch error'); });

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(result).toMatchObject({ success: false });
    expect(mockAgentCall).not.toHaveBeenCalled();
  });

  it('reports fetch failure without exposing the git diagnostic in the result or logs', async () => {
    const task = makeTask();
    const diagnostic = 'fixture-git-diagnostic';
    const stderr = `fatal: ${diagnostic}\n`;
    const err = Object.assign(new Error(`Command failed: git fetch\n${stderr}`), { stderr });
    mockGitOperation.mockImplementationOnce(() => { throw err; });

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(result).toMatchObject({
      success: false,
      reason: expect.stringMatching(/fetch/i),
    });
    expect(mockLogError).toHaveBeenCalledWith(expect.stringMatching(/failed to fetch/i));
    expect(result).not.toMatchObject({ reason: expect.stringContaining(diagnostic) });
    const logCalls = [mockLogError, ...Object.values(mockStructuredLogger)].flatMap((logger) => logger.mock.calls);
    expect(inspect(logCalls, { depth: null })).not.toContain(diagnostic);
  });

  it('reports success and pushes when merge succeeds without conflicts', async () => {
    const task = makeTask();
    mockGitOperation.mockReturnValue('');

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(result).toMatchObject({ success: true });
    expect(mockAgentCall).not.toHaveBeenCalled();
    // relay push: worktree → origin via root repo
    expect(mockRelayPushCloneToOrigin).toHaveBeenCalledWith(
      task.worktreePath,
      PROJECT_DIR,
      'task/test-task',
    );
  });

  it('calls provider agent when merge has conflicts', async () => {
    const task = makeTask();
    mockGitOperation
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw gitConflictError(); });

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(result).toMatchObject({ success: true });
    expect(mockResolveNonWorkflowProviderModel).toHaveBeenCalledWith(PROJECT_DIR);
    expect(mockGetProvider).toHaveBeenCalledWith('claude');
    expect(mockAgentCall).toHaveBeenCalledWith(
      expect.stringContaining('Implement feature X'),
      expect.objectContaining({
        projectCwd: PROJECT_DIR,
        cwd: task.worktreePath,
        model: 'sonnet',
        permissionMode: 'edit',
        onStream: expect.any(Function),
      }),
    );
    expect(mockCaptureConflictFiles).toHaveBeenCalledWith(task.worktreePath, { SAFE_GIT: '1' });
    expect(mockValidateConflictFiles).toHaveBeenCalledOnce();
    expect(mockDisplayFlush).toHaveBeenCalledOnce();
  });

  it('keeps the merge and reports failure when the provider throws', async () => {
    const task = makeTask();
    mockGitOperation
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw gitConflictError(); });
    mockAgentCall.mockRejectedValueOnce(new Error('resolver interrupted'));

    const operation = syncBranchWithRoot(PROJECT_DIR, task);
    await expect.soft(operation).resolves.toMatchObject({
      success: false,
      reason: expect.stringMatching(/conflict/i),
    });
    const aborted = mockExecFileSync.mock.calls.some(([, args]) => args?.[0] === 'merge' && args[1] === '--abort');
    expect(mockDisplayFlush).toHaveBeenCalledOnce();
    expect(mockDisplayFlush).toHaveBeenCalledBefore(mockLogError);
    expect(mockRelayPushCloneToOrigin).not.toHaveBeenCalled();
    expect(aborted).toBe(false);
    expect(activeMerge?.sha).toBe(MERGE_SHA);
  });

  it('refuses root sync before fetching while an existing merge is in progress', async () => {
    activeMerge = { sha: MERGE_SHA };

    const result = await syncBranchWithRoot(PROJECT_DIR, makeTask());
    const operations = mockExecFileSync.mock.calls.map(([, args]) => args?.[0]);

    expect(operations).not.toContain('fetch');
    expect(operations).not.toContain('merge');
    expect(mockCaptureConflictFiles).not.toHaveBeenCalled();
    expect(mockAgentCall).not.toHaveBeenCalled();
    expect(mockRelayPushCloneToOrigin).not.toHaveBeenCalled();
    const mergeInProgress = /unfinished merge|merge (?:is )?in progress/i;
    expect(mockLogError).toHaveBeenCalledWith(expect.stringMatching(mergeInProgress));
    expect(result).toMatchObject({ success: false, reason: expect.stringMatching(mergeInProgress) });
  });

  it('refuses to start a merge when another merge begins during fetch', async () => {
    mockGitOperation.mockImplementationOnce(() => {
      activeMerge = { sha: MERGE_SHA };
      return '';
    });

    const result = await syncBranchWithRoot(PROJECT_DIR, makeTask());

    expect(mockExecFileSync.mock.calls.some(([, args]) => args?.[0] === 'merge')).toBe(false);
    expect(mockAgentCall).not.toHaveBeenCalled();
    expect(mockRelayPushCloneToOrigin).not.toHaveBeenCalled();
    expect(activeMerge?.sha).toBe(MERGE_SHA);
    expect(result).toMatchObject({ success: false, reason: expect.stringMatching(/unfinished merge|merge (?:is )?in progress/i) });
  });

  it('stops before fetching when it cannot verify the merge state', async () => {
    mockReadMergeHead.mockImplementationOnce(() => { throw new Error('fixture inspection failure'); });

    const result = await syncBranchWithRoot(PROJECT_DIR, makeTask());

    expect(mockGitOperation).not.toHaveBeenCalled();
    expect(mockAgentCall).not.toHaveBeenCalled();
    expect(mockRelayPushCloneToOrigin).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, reason: expect.stringMatching(/verify.*merge state/i) });
  });

  it('uses non-workflow provider/model resolution for conflict resolver', async () => {
    const task = makeTask();
    mockResolveNonWorkflowProviderModel.mockReturnValue({ provider: 'codex', model: 'gpt-5.4' });
    mockGitOperation
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw gitConflictError(); });

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(result).toMatchObject({ success: true });
    expect(mockGetProvider).toHaveBeenCalledWith('codex');
    expect(mockAgentCall).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        model: 'gpt-5.4',
      }),
    );
  });

  it('does not pass auto-approve handler when sync_conflict_resolver is not configured', async () => {
    const task = makeTask();
    mockResolveConfigValues.mockReturnValue({
      syncConflictResolver: undefined,
    } as never);
    mockGitOperation
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw gitConflictError(); });

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(result).toMatchObject({ success: true });
    expect(mockAgentCall).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        onPermissionRequest: undefined,
      }),
    );
  });

  it('does not pass auto-approve handler when autoApproveTools is false', async () => {
    const task = makeTask();
    mockResolveConfigValues.mockReturnValue({
      syncConflictResolver: { autoApproveTools: false },
    } as never);
    mockGitOperation
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw gitConflictError(); });

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(result).toMatchObject({ success: true });
    expect(mockAgentCall).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        onPermissionRequest: undefined,
      }),
    );
  });

  it('passes auto-approve handler when sync_conflict_resolver config enables it', async () => {
    const task = makeTask();
    mockResolveConfigValues.mockReturnValue({
      syncConflictResolver: { autoApproveTools: true },
    } as never);
    mockGitOperation
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw gitConflictError(); });

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(result).toMatchObject({ success: true });
    expect(mockAgentCall).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        onPermissionRequest: expect.any(Function),
      }),
    );
  });

  it('keeps the merge and reports failure when AI resolution fails', async () => {
    const task = makeTask();
    mockGitOperation
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw gitConflictError(); });
    mockAgentCall.mockResolvedValue(makeAgentResponse({ status: 'error' }));

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    const aborted = mockExecFileSync.mock.calls.some(([, args]) => args?.[0] === 'merge' && args[1] === '--abort');
    expect(aborted).toBe(false);
    expect(activeMerge?.sha).toBe(MERGE_SHA);
    expect(mockRelayPushCloneToOrigin).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, reason: expect.stringMatching(/conflict/i) });
  });

  it('keeps the merge when conflict resolution preparation fails', async () => {
    mockGitOperation
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw gitConflictError(); });
    mockCaptureConflictFiles.mockImplementationOnce(() => { throw new Error('fixture capture failure'); });

    const result = await syncBranchWithRoot(PROJECT_DIR, makeTask());

    expect(mockAgentCall).not.toHaveBeenCalled();
    expect(mockRelayPushCloneToOrigin).not.toHaveBeenCalled();
    expect(activeMerge?.sha).toBe(MERGE_SHA);
    expect(result).toMatchObject({ success: false, reason: expect.stringMatching(/prepare.*conflict resolution/i) });
  });

  it('keeps the merge when validation rejects the resolution', async () => {
    const task = makeTask();
    mockGitOperation
      .mockReturnValueOnce('')
      .mockImplementationOnce(() => { throw gitConflictError(); });
    mockValidateConflictFiles.mockImplementationOnce(() => { throw new Error('unresolved conflict'); });

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(mockValidateConflictFiles).toHaveBeenCalledOnce();
    expect(activeMerge?.sha).toBe(MERGE_SHA);
    expect(mockRelayPushCloneToOrigin).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, reason: expect.stringMatching(/conflict/i) });
  });

  it('reports failure when push fails after successful merge', async () => {
    const task = makeTask();
    mockGitOperation.mockReturnValue('');
    mockRelayPushCloneToOrigin.mockImplementation(() => {
      throw new Error('push failed');
    });

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(result).toMatchObject({ success: false });
  });

  it('reports failure when push fails after AI conflict resolution', async () => {
    const task = makeTask();
    mockGitOperation.mockImplementation((_cmd, args) => {
      const argsArr = args as string[];
      if (argsArr[0] === 'merge' && !argsArr.includes('--abort')) throw gitConflictError();
      return '';
    });
    mockRelayPushCloneToOrigin.mockImplementation(() => {
      throw new Error('push failed');
    });
    mockAgentCall.mockResolvedValue(makeAgentResponse({ status: 'done' }));

    const result = await syncBranchWithRoot(PROJECT_DIR, task);

    expect(result).toMatchObject({ success: false });
  });

  it('fetches from projectDir using local path ref', async () => {
    const task = makeTask();
    mockGitOperation.mockReturnValue('');

    await syncBranchWithRoot(PROJECT_DIR, task);

    expect(mockExecFileSync).toHaveBeenCalledWith(
      'git',
      ['fetch', PROJECT_DIR, 'HEAD:refs/remotes/root/sync-target'],
      expect.objectContaining({ cwd: task.worktreePath }),
    );
  });
});
