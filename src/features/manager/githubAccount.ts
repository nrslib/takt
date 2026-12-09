import { readManagerGithubAccounts } from '../../infra/config/global/managerGithubAccounts.js';
import { readManagerGithubAccountsSync } from '../../infra/config/global/managerGithubAccountsSync.js';
import { withGithubAccount } from '../../infra/github/account.js';
import { withGithubAccountAsync } from '../../infra/github/account-async.js';

export function withManagerGithubAccount<T>(directory: string, managerId: string, action: () => Promise<T>): Promise<T> {
  return withGithubAccount(() => {
    const accounts = readManagerGithubAccountsSync(directory);
    return Object.hasOwn(accounts, managerId) ? accounts[managerId] : undefined;
  }, action);
}

export async function withManagerGithubAccountAsync<T>(directory: string, managerId: string, action: () => Promise<T>,
  signal: AbortSignal, deadlineAt?: number): Promise<T> {
  signal.throwIfAborted();
  const accounts = await readManagerGithubAccounts(directory);
  return withGithubAccountAsync(Object.hasOwn(accounts, managerId) ? accounts[managerId] : undefined, action, signal, deadlineAt);
}
