import { toLocalBranchRef } from '../../shared/utils/gitBranchValidation.js';
import { goalGitText, runGoalGit } from './git-command.js';

export async function hasGoalOrigin(cwd: string, signal: AbortSignal | undefined): Promise<boolean> {
  return (await goalGitText(cwd, ['remote'], signal)).split('\n').includes('origin');
}

export async function pushGoalBranchToOrigin(
  cwd: string, sha: string, branch: string, signal: AbortSignal | undefined,
): Promise<void> {
  await runGoalGit(cwd, ['push', '--no-follow-tags', '--', 'origin', `${sha}:${toLocalBranchRef(branch)}`], 4096, signal);
}
