import { lstatSync, readdirSync, type Dirent } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { readWatchTasks } from '../task/taskStateReader.js';
import { readClonePathInventory } from '../task/clone-meta.js';
import { resolveOpenCodeManagerCloneDirectories } from './manager-clone-directories.js';
import {
  isOpenCodeExternalDirectoryRequestAllowed,
  isOpenCodePathWithinDirectories,
  resolveOpenCodePath,
} from './external-directories.js';

interface OpenCodeManagerAccess {
  cloneDirectories: readonly string[];
  ownedCloneDirectories: readonly string[];
  workspaceDirectoriesWithUnknownCloneLocations?: readonly string[];
}

export async function resolveOpenCodeManagerAccess(repositories: readonly string[]): Promise<OpenCodeManagerAccess> {
  const paths = new Set<string>();
  let hasUnknownPath = false;
  for (const repository of repositories) {
    for (const task of await readWatchTasks(repository)) {
      if (task.worktree_path !== undefined && isAbsolute(task.worktree_path)) paths.add(resolveOpenCodePath(task.worktree_path));
    }
    const inventory = readClonePathInventory(repository);
    hasUnknownPath ||= inventory.hasUnknownPath;
    for (const clone of inventory.paths) paths.add(resolveOpenCodePath(clone));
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
  const ownedCloneDirectories = await resolveOpenCodeManagerCloneDirectories(repositories);
  // Ownership resolution can see clones created after the inventory was read.
  for (const directory of ownedCloneDirectories) paths.add(directory);
  return {
    cloneDirectories: [...paths],
    ownedCloneDirectories,
    // A custom clone can be inside any registered workspace, regardless of where its metadata is stored.
    ...(hasUnknownPath ? { workspaceDirectoriesWithUnknownCloneLocations: repositories.map(resolveOpenCodePath) } : {}),
  };
}

export function isOpenCodeManagerReadAllowed(path: string, access: OpenCodeManagerAccess): boolean {
  const clone = access.cloneDirectories
    .filter((directory) => isOpenCodePathWithinDirectories(path, [directory]))
    .sort((left, right) => right.length - left.length)[0];
  return (clone === undefined || access.ownedCloneDirectories.includes(clone))
    && canAccessFileWithUnknownCloneLocations(path, access);
}

export function isOpenCodeManagerEditAllowed(path: string, access: OpenCodeManagerAccess): boolean {
  return !isOpenCodePathWithinDirectories(path, access.cloneDirectories)
    && canAccessFileWithUnknownCloneLocations(path, access);
}

function canAccessFileWithUnknownCloneLocations(path: string, access: OpenCodeManagerAccess): boolean {
  const workspace = access.workspaceDirectoriesWithUnknownCloneLocations;
  if (workspace === undefined) return true;
  const file = resolveOpenCodePath(path);
  const parent = dirname(file);
  // An interrupted clone removal can leave files in a nested directory after deleting its .git.
  return (workspace.includes(parent) || access.ownedCloneDirectories.includes(parent))
    && lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

export function resolveOpenCodeSearchPath(directory: string, path: unknown): string {
  if (path !== undefined && typeof path !== 'string') throw new Error('OpenCode search path must be a string');
  return resolve(directory, path ?? '.');
}

export function isOpenCodeManagerSearchAllowed(path: string, access: OpenCodeManagerAccess): boolean {
  if (access.workspaceDirectoriesWithUnknownCloneLocations !== undefined || !isOpenCodeManagerReadAllowed(path, access)) return false;
  const root = resolveOpenCodePath(path);
  return access.cloneDirectories.every((clone) => !isOpenCodePathWithinDirectories(clone, [root])
    || isOpenCodeManagerReadAllowed(clone, access) || isMissingClonePath(clone));
}

function isMissingClonePath(path: string): boolean {
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return false;
  let ancestor = dirname(path);
  while (true) {
    const entry = lstatSync(ancestor, { throwIfNoEntry: false });
    // A dangling symlink (including an intermediate one) can also produce ENOENT.
    if (entry !== undefined) return entry.isDirectory();
    const parent = dirname(ancestor);
    if (parent === ancestor) return false;
    ancestor = parent;
  }
}

export function isOpenCodeManagerExternalDirectoryRequestAllowed(
  resources: readonly string[],
  directories: readonly string[],
  access: OpenCodeManagerAccess,
): boolean {
  // File tools and shell share this directory wildcard, so it cannot identify an individual file.
  return access.workspaceDirectoriesWithUnknownCloneLocations === undefined
    && isOpenCodeExternalDirectoryRequestAllowed(resources, [...directories, ...access.ownedCloneDirectories])
    && resources.every((resource) => isOpenCodeManagerReadAllowed(resource.slice(0, -1), access));
}
