import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { WatchTask } from '../task/taskStateReader.js';
import { getCloneMetaPath } from '../task/clone-meta.js';
import { isValidLocalBranchName } from '../../shared/utils/gitBranchValidation.js';

export async function isOpenCodeManagerCloneOwned(repository: string, task: WatchTask): Promise<boolean> {
  if (task.worktree_path === undefined || !isAbsolute(task.worktree_path)
    || task.branch === undefined || !isValidLocalBranchName(task.branch)) return false;
  let content: string;
  try {
    content = readFileSync(getCloneMetaPath(repository, task.branch), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
  const value: unknown = JSON.parse(content);
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && 'branch' in value && value.branch === task.branch
    && 'clonePath' in value && typeof value.clonePath === 'string' && isAbsolute(value.clonePath)
    && realpathSync(value.clonePath) === realpathSync(task.worktree_path);
}
