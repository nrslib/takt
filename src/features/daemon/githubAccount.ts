import { readManagerGithubAccounts } from '../../infra/config/global/managerGithubAccounts.js';
import { withGithubAccountAsync } from '../../infra/github/account-async.js';

export async function withManagerGithubAccount<T>(directory: string, managerId: string, action: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const accounts = await readManagerGithubAccounts(directory);
  return withGithubAccountAsync(Object.hasOwn(accounts, managerId) ? accounts[managerId] : undefined, action, signal);
}
