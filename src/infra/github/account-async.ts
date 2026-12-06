import { execFile } from 'node:child_process';
import { GithubAccountSchema } from '../../core/models/daemon-config-schema.js';
import { GithubAccountUnavailableError, githubAccountTokenEnvironment, withGithubAccountEnvironment } from './account-context.js';

export async function githubAccountEnvironmentAsync(account: string, signal: AbortSignal): Promise<NodeJS.ProcessEnv> {
  signal.throwIfAborted();
  GithubAccountSchema.parse(account);
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  let token: string;
  try {
    token = (await new Promise<string>((resolve, reject) => {
      execFile('gh', ['auth', 'token', '--hostname', 'github.com', '--user', account], {
        env, encoding: 'utf8', signal, timeout: 30_000, maxBuffer: 64 * 1024,
      }, (error, stdout) => error === null ? resolve(stdout) : reject(new GithubAccountUnavailableError(account)));
    })).trim();
    if (token.length === 0 || /\s/.test(token)) throw new GithubAccountUnavailableError(account);
  } catch { signal.throwIfAborted(); throw new GithubAccountUnavailableError(account); }
  signal.throwIfAborted();
  return githubAccountTokenEnvironment(token);
}

export async function withGithubAccountAsync<T>(account: string | undefined, action: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const env = account === undefined ? {} : await githubAccountEnvironmentAsync(account, signal);
  signal.throwIfAborted();
  return withGithubAccountEnvironment(env, action);
}
