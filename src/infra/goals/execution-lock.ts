import { join } from 'node:path';
import { runPrivateFileExclusive, runPrivateFileExclusiveAsync, type PrivateFileExclusiveAsyncOptions } from '../../shared/utils/private-file-lock.js';

function goalExecutionLockPath(cwd: string): string {
  return join(cwd, '.takt', 'goal-execution.lock');
}

/** Pause publication must serialize with claim persistence and automatic launch. */
export function withGoalExecutionLock<Result>(cwd: string, action: () => Result, onWait?: () => void): Result {
  return runPrivateFileExclusive(goalExecutionLockPath(cwd), action, onWait);
}

export function withGoalExecutionLockAsync<Result>(cwd: string, action: () => Result,
  options?: Pick<PrivateFileExclusiveAsyncOptions, 'signal' | 'reportCommittedReleaseFailure'>): Promise<Result> {
  return runPrivateFileExclusiveAsync(goalExecutionLockPath(cwd), action, options);
}
