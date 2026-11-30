import { readdirSync, type Dirent } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { readWatchTasks } from '../task/taskStateReader.js';
import { readClonePaths } from '../task/clone-meta.js';
import { resolveOpenCodeManagerCloneDirectories } from './manager-clone-directories.js';
import {
  isOpenCodeExternalDirectoryRequestAllowed,
  isOpenCodePathWithinDirectories,
  resolveOpenCodePath,
} from './external-directories.js';

interface OpenCodeManagerAccess {
  cloneDirectories: readonly string[];
  ownedCloneDirectories: readonly string[];
}

export async function resolveOpenCodeManagerAccess(repositories: readonly string[]): Promise<OpenCodeManagerAccess> {
  const paths = new Set<string>();
  for (const repository of repositories) {
    for (const task of await readWatchTasks(repository)) {
      if (task.worktree_path !== undefined && isAbsolute(task.worktree_path)) paths.add(resolveOpenCodePath(task.worktree_path));
    }
    for (const clone of readClonePaths(repository)) paths.add(resolveOpenCodePath(clone));
    const directory = join(repository, '.takt', 'worktrees');
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      entries = [];
    }
    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) paths.add(resolveOpenCodePath(join(directory, entry.name)));
    }
  }
  return {
    cloneDirectories: [...paths],
    ownedCloneDirectories: await resolveOpenCodeManagerCloneDirectories(repositories),
  };
}

export function isOpenCodeManagerReadAllowed(path: string, access: OpenCodeManagerAccess): boolean {
  const clone = access.cloneDirectories
    .filter((directory) => isOpenCodePathWithinDirectories(path, [directory]))
    .sort((left, right) => right.length - left.length)[0];
  return clone === undefined || access.ownedCloneDirectories.includes(clone);
}

export function resolveOpenCodeSearchPath(directory: string, path: unknown): string {
  if (path !== undefined && typeof path !== 'string') throw new Error('OpenCode search path must be a string');
  return resolve(directory, path ?? '.');
}

export function isOpenCodeManagerSearchAllowed(path: string, access: OpenCodeManagerAccess): boolean {
  if (!isOpenCodeManagerReadAllowed(path, access)) return false;
  const root = resolveOpenCodePath(path);
  return access.cloneDirectories.every((clone) => !isOpenCodePathWithinDirectories(clone, [root])
    || isOpenCodeManagerReadAllowed(clone, access));
}

export function isOpenCodeManagerExternalDirectoryRequestAllowed(
  resources: readonly string[],
  directories: readonly string[],
  access: OpenCodeManagerAccess,
): boolean {
  return isOpenCodeExternalDirectoryRequestAllowed(resources, [...directories, ...access.ownedCloneDirectories])
    && resources.every((resource) => isOpenCodeManagerReadAllowed(resource.slice(0, -1), access));
}
