import { beforeEach, describe, expect, it, vi } from 'vitest';
import { executeDirectWorkflowWithSummary } from '../features/tasks/execute/directRunSummary.js';
import type { ExecuteTaskOptions } from '../features/tasks/execute/types.js';
import { beginRunSummary, saveCompletedRunSummary } from '../infra/pr-summary/service.js';

vi.mock('../infra/pr-summary/service.js', () => ({
  beginRunSummary: vi.fn(),
  saveCompletedRunSummary: vi.fn(),
}));

const request: ExecuteTaskOptions = {
  task: 'Summarize the current run',
  cwd: '/execution',
  projectCwd: '/project',
  workflowIdentifier: 'workflow',
};
const completedRun = {
  success: true,
  runDirectory: '/execution/.takt/runs/new-run',
  reportDirectory: '/execution/.takt/runs/new-run/reports',
};
const emptyBase = { kind: 'empty-tree', tree: 'a'.repeat(40) } as const;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(beginRunSummary).mockResolvedValue(emptyBase);
});

describe('direct workflow summary', () => {
  it('captures the base before execution and passes the completed run to the summary service', async () => {
    const execute = vi.fn(async () => completedRun);
    await expect(executeDirectWorkflowWithSummary(request, execute)).resolves.toBe(completedRun);
    expect(beginRunSummary).toHaveBeenCalledWith('/project', '/execution', undefined);
    expect(beginRunSummary).toHaveBeenCalledBefore(execute);
    expect(execute).toHaveBeenCalledWith(request);
    expect(saveCompletedRunSummary).toHaveBeenCalledWith({
      cwd: '/project', executionDirectory: '/execution', base: emptyBase, runId: 'new-run',
      task: request.task, runDirectory: completedRun.runDirectory, reportDirectory: completedRun.reportDirectory, signal: undefined,
    });
  });

  it('does not save the summary when execution is unsuccessful or cancelled', async () => {
    const failed = { ...completedRun, success: false };
    await expect(executeDirectWorkflowWithSummary(request, async () => failed)).resolves.toBe(failed);

    const controller = new AbortController();
    await executeDirectWorkflowWithSummary({ ...request, abortSignal: controller.signal }, async () => {
      controller.abort();
      return completedRun;
    });
    expect(beginRunSummary).toHaveBeenLastCalledWith('/project', '/execution', controller.signal);
    expect(saveCompletedRunSummary).not.toHaveBeenCalled();
  });

  it('skips the local summary for a run with PR context', async () => {
    const prRequest: ExecuteTaskOptions = { ...request, prContext: {
      source: 'pr_review', prNumber: 1, headBranch: 'feature', baseBranch: 'main',
      headDiffRef: 'refs/heads/feature', baseDiffRef: 'refs/takt/pr-base/main', baseBranchSource: 'pull_request',
    } };
    const execute = vi.fn(async () => completedRun);
    await expect(executeDirectWorkflowWithSummary(prRequest, execute)).resolves.toBe(completedRun);
    expect(execute).toHaveBeenCalledWith(prRequest);
    expect(beginRunSummary).not.toHaveBeenCalled();
    expect(saveCompletedRunSummary).not.toHaveBeenCalled();
  });
});
