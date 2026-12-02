import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { WatchTask } from '../task/taskStateReader.js';
import { getCloneMetaPath, readCloneMetadata } from '../task/clone-meta.js';
import { isValidLocalBranchName } from '../../shared/utils/gitBranchValidation.js';

export async function isOpenCodeManagerCloneOwned(repository: string, task: WatchTask): Promise<boolean> {
  if (task.worktree_path === undefined || !isAbsolute(task.worktree_path)
    || task.branch === undefined || !isValidLocalBranchName(task.branch)) return false;
  const metadata = readCloneMetadata(getCloneMetaPath(repository, task.branch));
  return metadata !== undefined && metadata.branch === task.branch
    && realpathSync(metadata.clonePath) === realpathSync(task.worktree_path);
}
