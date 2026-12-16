import { AsyncLocalStorage } from 'node:async_hooks';
import { executionEnvironment, executionEnvironmentSecrets, hasAssignedGithubAccount, registerExecutionSecrets,
  withExecutionEnvironment } from '../../shared/utils/execution-env.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { GITHUB_ACCOUNT_GIT_CONFIG } from '../../shared/utils/github-account-git.js';

const githubAccount = new AsyncLocalStorage<() => string | undefined>();

export class GithubAccountUnavailableError extends Error {
  constructor(account: string) {
    super(`Cannot retrieve the GitHub token for ${account}. Run gh auth login --hostname github.com and log in as ${account}, then retry.`);
  }
}

export function githubAccountTokenEnvironment(token: string): NodeJS.ProcessEnv {
  const count = Number(process.env.GIT_CONFIG_COUNT ?? '0');
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid inherited GIT_CONFIG_COUNT');
  const inherited: NodeJS.ProcessEnv = {};
  for (let index = 0; index < count; index++) {
    for (const field of ['KEY', 'VALUE']) {
      const key = `GIT_CONFIG_${field}_${index}`;
      const value = process.env[key];
      if (value === undefined) throw new Error('Incomplete inherited Git environment');
      inherited[key] = value;
    }
  }
  GITHUB_ACCOUNT_GIT_CONFIG.forEach(([key, value], offset) => {
    inherited[`GIT_CONFIG_KEY_${count + offset}`] = key;
    inherited[`GIT_CONFIG_VALUE_${count + offset}`] = value;
  });
  return { ...inherited, GH_TOKEN: token, GITHUB_TOKEN: token,
    GIT_CONFIG_COUNT: String(count + GITHUB_ACCOUNT_GIT_CONFIG.length), GIT_TERMINAL_PROMPT: '0' };
}

export function withGithubAccountEnvironment<T>(env: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv),
  account: () => string | undefined, action: () => Promise<T>): Promise<T> {
  return githubAccount.run(account, () => withExecutionEnvironment(env, async () => {
    try { return await action(); }
    catch (error) {
      if (error instanceof GithubAccountUnavailableError || executionEnvironmentSecrets().length === 0) throw error;
      // Child-process errors can contain credentials in stdout, stderr or their cause.
      throw new Error(sanitizeSensitiveText(error instanceof Error ? error.message : String(error)));
    }
  }));
}

export function withPinnedGithubAccount<T>(action: (account: string | undefined) => Promise<T>): Promise<T> {
  const env = executionEnvironment({});
  const account = githubAccount.getStore()?.();
  if (account === undefined && hasAssignedGithubAccount()) {
    throw new Error('Cannot determine the assigned Manager GitHub login for goal PR push.');
  }
  if (account === undefined) return action(undefined);
  const secrets = executionEnvironmentSecrets();
  return githubAccount.run(() => account, () => withExecutionEnvironment(env, () => {
    registerExecutionSecrets(secrets);
    return action(account);
  }));
}
