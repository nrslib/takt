import { isAbsolute } from 'node:path';
import { resolveGitRepositoryDirectory } from '../../infra/task/gitRepositoryDirectory.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { MAX_WATCH_ENTRIES } from '../daemon/watchers/files.js';

export class ManagerRepositoriesError extends Error {
  constructor(readonly errors: readonly { repositoryDirectory: string; reason: string }[]) {
    super(errors.map(({ repositoryDirectory, reason }) => `${repositoryDirectory}: ${reason}`).join('\n'));
  }
}

export async function resolveManagerRepositories(suppliedDirectories: readonly string[], signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted();
  if (suppliedDirectories.length === 0) throw new Error('At least one repository directory is required');
  const directories: string[] = [];
  const suppliedByRoot = new Map<string, string>();
  const errors: Array<{ repositoryDirectory: string; reason: string }> = [];
  for (const supplied of suppliedDirectories) {
    signal.throwIfAborted();
    if (!isAbsolute(supplied)) {
      errors.push({ repositoryDirectory: supplied, reason: 'repository directory must be an absolute path' });
      continue;
    }
    try {
      const directory = await resolveGitRepositoryDirectory(supplied);
      signal.throwIfAborted();
      const previous = suppliedByRoot.get(directory);
      if (previous !== undefined) errors.push({ repositoryDirectory: supplied, reason: `duplicate repository (also supplied as ${previous})` });
      else {
        suppliedByRoot.set(directory, supplied);
        directories.push(directory);
      }
    } catch (error) {
      signal.throwIfAborted();
      errors.push({ repositoryDirectory: supplied, reason: getErrorMessage(error) });
    }
  }
  if (errors.length > 0) throw new ManagerRepositoriesError(errors);
  if (suppliedDirectories.length > MAX_WATCH_ENTRIES) {
    throw new Error(`Workspace repository count exceeds the limit of ${MAX_WATCH_ENTRIES}`);
  }
  return directories;
}
