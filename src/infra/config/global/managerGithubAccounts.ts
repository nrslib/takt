import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { GithubAccountSchema, ManagerIdSchema } from '../../../core/models/daemon-config-schema.js';
import { withFileLocks } from '../../daemon/fileLocks.js';
import { reportDaemonError } from '../../daemon/diagnostics.js';
import { FileAsyncLock, type MeasureSaveWrite } from '../../daemon/lock.js';
import { hasCode, PrivateFileCapacityError, readPrivateFile, writePrivateFile } from '../../daemon/privateFile.js';
import { invalidateGlobalConfigCache } from './globalConfigCache.js';

import { managerGithubConfigFilename, managerGithubConfigLockFilename, maxManagerGithubConfigBytes, parseManagerGithubConfig } from './managerGithubAccountConfig.js';
import { withManagerGithubAccountRecoveryGuard } from './managerGithubAccountsRecovery.js';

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
  signal: AbortSignal, measureLifecycleWrite?: MeasureSaveWrite): Promise<void> {
  const account = githubAccount === null ? null : GithubAccountSchema.parse(githubAccount);
  ManagerIdSchema.parse(managerId);
  await new FileAsyncLock().save([join(directory, managerGithubConfigLockFilename)], {
    signal, operation: 'manager-github-account',
    recoveryGuard: (recover, attemptSignal) => withManagerGithubAccountRecoveryGuard(directory, attemptSignal, recover, { useSignalDeadline: true }),
  }, async (attempt) => {
    const { target, document, daemon } = await accountDocument(directory);
    const accounts = { ...daemon.manager_github_accounts };
    if (account === null) delete accounts[managerId];
    else accounts[managerId] = account;
    await attempt.write((writeSignal) => writeAccounts(target, document, accounts, writeSignal, measureLifecycleWrite));
  });
}

export async function withManagerGithubAccountMove<T>(directory: string, sourceManagerId: string, targetManagerId: string,
  signal: AbortSignal, action: (measureWrite: MeasureSaveWrite) => Promise<T>, isTargetPublished?: () => Promise<boolean>,
  measureAssignmentWrite?: MeasureSaveWrite): Promise<T> {
  ManagerIdSchema.parse(sourceManagerId);
  ManagerIdSchema.parse(targetManagerId);
  return withFileLocks([join(directory, managerGithubConfigLockFilename)], signal, async (measureAccountWrite) => {
    const measureWrite: MeasureSaveWrite = measureAssignmentWrite === undefined ? measureAccountWrite
      : (write) => measureAssignmentWrite(() => measureAccountWrite(write));
    const { target, document, daemon } = await accountDocument(directory);
    const accounts = { ...daemon.manager_github_accounts };
    const sourceAccount = accounts[sourceManagerId];
    const targetAccount = accounts[targetManagerId];
    if (targetAccount !== undefined && targetAccount !== sourceAccount) {
      throw new Error('GitHub account assignment conflicts with the target Manager');
    }
    if (sourceAccount === undefined) return action(measureWrite);
    if (targetAccount === undefined) {
      accounts[targetManagerId] = sourceAccount;
      await writeAccounts(target, document, accounts, signal, measureWrite);
    }
    let result: T;
    try { result = await action(measureWrite); }
    catch (error) {
      if (targetAccount === undefined) {
        if (isTargetPublished === undefined) {
          throw new AggregateError([error], 'Workspace publication could not be verified; GitHub account assignments were preserved');
        }
        let targetPublished: boolean;
        try { targetPublished = await isTargetPublished(); }
        catch (verificationError) {
          throw new AggregateError([error, verificationError], 'Workspace publication could not be verified; GitHub account assignments were preserved');
        }
        if (targetPublished) throw error;
        delete accounts[targetManagerId];
        await writeAccounts(target, document, accounts, signal, measureWrite).catch((cleanupError: unknown) => {
          throw new AggregateError([error, cleanupError], 'Workspace creation and account rollback failed');
        });
      }
      throw error;
    }
    delete accounts[sourceManagerId];
    await writeAccounts(target, document, accounts, signal, measureWrite);
    return result;
  }, {
    daemonSave: true,
    recoveryGuard: (recover, attemptSignal) => withManagerGithubAccountRecoveryGuard(directory, attemptSignal, recover, { useSignalDeadline: true }),
  });
}

async function writeAccounts(target: string, document: ReturnType<typeof parseManagerGithubConfig>['document'],
  accounts: Record<string, string>, signal: AbortSignal, measureWrite: MeasureSaveWrite = (write) => write()): Promise<void> {
  if (Object.keys(accounts).length === 0) document.deleteIn(['daemon', 'manager_github_accounts']);
  else document.setIn(['daemon', 'manager_github_accounts'], accounts);
  const content = document.toString();
  if (Buffer.byteLength(content, 'utf8') > maxManagerGithubConfigBytes) {
    throw new PrivateFileCapacityError(`Daemon configuration exceeds capacity: ${target}`);
  }
  await measureWrite(() => writePrivateFile(target, content, signal, { reportCommittedCleanupFailure: reportDaemonError }));
  invalidateGlobalConfigCache();
}
