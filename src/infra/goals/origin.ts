import { toLocalBranchRef } from '../../shared/utils/gitBranchValidation.js';
import { loadProjectConfig } from '../config/project/projectConfig.js';
import { withPinnedGithubAccount } from '../github/account-context.js';
import { buildSafeGitEnvironment } from '../task/git-environment.js';
import { prepareRepositoryGoalPrPush, readRepositoryGoalPrFetchUrl } from './repository-push.js';
import { goalGitText, runGoalGit } from './git-command.js';

export async function hasGoalOrigin(cwd: string, signal: AbortSignal | undefined, env?: NodeJS.ProcessEnv): Promise<boolean> {
  return (await goalGitText(cwd, ['remote'], signal, env)).split('\n').includes('origin');
}

export async function pushReviewedGoalBranchToOrigin(
  cwd: string, sha: string, branch: string, signal: AbortSignal | undefined,
): Promise<void> {
  const refspec = `${sha}:${toLocalBranchRef(branch)}`;
  const push = async (account: string | undefined): Promise<void> => {
    if (account === undefined) {
      await runGoalGit(cwd, ['push', '--no-follow-tags', '--no-recurse-submodules', '--', 'origin', refspec], 4096, signal);
      return;
    }
    const env = await buildSafeGitEnvironment(cwd, { useRepositoryCredentials: true }, signal);
    const fetchUrl = await readRepositoryGoalPrFetchUrl(cwd, env, signal);
    const repository = await prepareRepositoryGoalPrPush(cwd, fetchUrl, account, env, signal);
    try {
      await runGoalGit(cwd, [...repository.args, '--', repository.remote, refspec], 4096, signal, [0], repository.env);
    } finally {
      await repository.close();
    }
  };
  if (loadProjectConfig(cwd).manager?.goalPrPushAuth === 'repository') {
    await withPinnedGithubAccount(push);
  } else {
    await push(undefined);
  }
}
