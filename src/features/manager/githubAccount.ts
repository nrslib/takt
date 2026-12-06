import { readManagerGithubAccountsSync } from '../../infra/config/global/managerGithubAccountsSync.js';
import { withGithubAccount } from '../../infra/github/account.js';

export async function withManagerGithubAccount<T>(directory: string, managerId: string, action: () => Promise<T>): Promise<T> {
  return withGithubAccount(() => {
    const accounts = readManagerGithubAccountsSync(directory);
    return Object.hasOwn(accounts, managerId) ? accounts[managerId] : undefined;
  }, action);
}
