import { basename } from 'node:path';
import { beginRunSummary, saveCompletedRunSummary } from '../../../infra/pr-summary/service.js';
import type { ExecuteTaskOptions, WorkflowExecutionResult } from './types.js';

export async function executeDirectWorkflowWithSummary(
  request: ExecuteTaskOptions,
  execute: (request: ExecuteTaskOptions) => Promise<WorkflowExecutionResult>,
): Promise<WorkflowExecutionResult> {
  const { projectCwd: cwd, cwd: executionDirectory, prContext, abortSignal: signal } = request;
  const base = prContext === undefined && !signal?.aborted
    ? await beginRunSummary(cwd, executionDirectory, signal)
    : undefined;
  const result = await execute(request);
  if (base !== undefined && result.success && result.runDirectory !== undefined && !signal?.aborted) {
    await saveCompletedRunSummary({
      cwd,
      executionDirectory,
      base,
      runId: basename(result.runDirectory),
      task: request.taskSpec?.orderContent ?? request.task,
      runDirectory: result.runDirectory,
      reportDirectory: result.reportDirectory,
      signal,
    });
  }
  return result;
}
