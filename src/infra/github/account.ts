import { execFileSync } from 'node:child_process';
import { GithubAccountSchema } from '../../core/models/daemon-config-schema.js';
import { GithubAccountUnavailableError, githubAccountTokenEnvironment, withGithubAccountEnvironment } from './account-context.js';

export function githubAccountEnvironment(account: string): NodeJS.ProcessEnv {
  GithubAccountSchema.parse(account);
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  let token: string;
  try {
    token = execFileSync('gh', ['auth', 'token', '--hostname', 'github.com', '--user', account], {
      env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, maxBuffer: 64 * 1024,
    }).trim();
    if (token.length === 0 || /\s/.test(token)) throw new GithubAccountUnavailableError(account);
  } catch { throw new GithubAccountUnavailableError(account); }
  return githubAccountTokenEnvironment(token);
}

export async function withGithubAccount<T>(account: string | undefined | (() => string | undefined), action: () => Promise<T>): Promise<T> {
  let current: string | undefined;
  let env: NodeJS.ProcessEnv = {};
  let failure: GithubAccountUnavailableError | undefined;
  const resolve = () => {
    if (failure !== undefined) throw failure;
    const selected = typeof account === 'function' ? account() : account;
    if (selected !== current) {
      try { env = selected === undefined ? {} : githubAccountEnvironment(selected); }
      catch (error) {
        if (error instanceof GithubAccountUnavailableError) failure = error;
        throw error;
      }
      current = selected;
    }
    return env;
  };
  return withGithubAccountEnvironment(resolve, () => current, async () => {
    const result = await action();
    if (failure !== undefined) throw failure;
    return result;
  });
}
