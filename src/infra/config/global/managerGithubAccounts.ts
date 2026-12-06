import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { GithubAccountSchema, ManagerIdSchema } from '../../../core/models/daemon-config-schema.js';
import { withFileLocks } from '../../daemon/fileLocks.js';
import { hasCode, readPrivateFile, writePrivateFile } from '../../daemon/privateFile.js';

import { managerGithubConfigFilename, maxManagerGithubConfigBytes, parseManagerGithubConfig } from './managerGithubAccountConfig.js';

async function accountDocument(directory: string) {
  const path = join(directory, managerGithubConfigFilename);
  const entry = await lstat(path).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  const target = entry?.isSymbolicLink() ? await realpath(path) : path;
  const bytes = await readPrivateFile(target, maxManagerGithubConfigBytes);
  if (entry !== undefined && bytes === undefined) throw new Error('Daemon configuration disappeared while reading');
  return { target, ...parseManagerGithubConfig(bytes?.toString('utf8') ?? '{}') };
}

export async function readManagerGithubAccounts(directory: string): Promise<Record<string, string>> {
  return (await accountDocument(directory)).daemon.manager_github_accounts ?? {};
}

export async function saveManagerGithubAccount(directory: string, managerId: string, githubAccount: string | null,
  signal: AbortSignal): Promise<void> {
  const account = githubAccount === null ? null : GithubAccountSchema.parse(githubAccount);
  ManagerIdSchema.parse(managerId);
  await withFileLocks([join(directory, 'manager-github-accounts.lock')], signal, async () => {
    const { target, document, daemon } = await accountDocument(directory);
    const accounts = { ...daemon.manager_github_accounts };
    if (account === null) delete accounts[managerId];
    else accounts[managerId] = account;
    if (Object.keys(accounts).length === 0) document.deleteIn(['daemon', 'manager_github_accounts']);
    else document.setIn(['daemon', 'manager_github_accounts'], accounts);
    await writePrivateFile(target, document.toString(), signal);
  });
}
