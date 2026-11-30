import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { WatchTask } from '../task/taskStateReader.js';
import { readPrivateFileState } from '../../shared/utils/private-file.js';
import { areOpenCodeManagerAuthorizationRecordsLocal, openCodeManagerAuthorizationRecords } from './manager-authorization.js';

export async function isOpenCodeManagerCloneOwned(repository: string, task: WatchTask): Promise<boolean> {
  if (task.worktree_path === undefined || !isAbsolute(task.worktree_path)) return false;
  const paths = openCodeManagerAuthorizationRecords(repository, task);
  if (!await areOpenCodeManagerAuthorizationRecordsLocal(repository, paths)) return false;
  const snapshot = readPrivateFileState(paths[2]!);
  if (!('content' in snapshot)) return false;
  const value: unknown = JSON.parse(snapshot.content.toString('utf8'));
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && 'branch' in value && value.branch === task.branch
    && 'clonePath' in value && typeof value.clonePath === 'string' && isAbsolute(value.clonePath)
    && realpathSync(value.clonePath) === realpathSync(task.worktree_path);
}
