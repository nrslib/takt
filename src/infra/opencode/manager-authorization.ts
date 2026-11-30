import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getCloneMetaPath } from '../task/clone-meta.js';
import { buildSafeGitEnvironment } from '../task/git-environment.js';
import { readWatchTasks, TASKS_FILE_NAME, type WatchTask } from '../task/taskStateReader.js';
import { isValidLocalBranchName } from '../../shared/utils/gitBranchValidation.js';
import { hasMatchingIdentity, lstatOrUndefined } from '../../shared/utils/private-path-identity.js';
import { isPathInside } from '../../shared/utils/pathBoundary.js';
import { resolveOpenCodePath } from './external-directories.js';
import { isDarwinAuthorizationPathProtected } from './authorization-paths.js';

function authorizationPaths(repository: string) {
  const root = join(repository, '.takt');
  return { tasks: join(root, TASKS_FILE_NAME), goals: join(root, 'goals'), clones: join(root, 'clone-meta') };
}

export function openCodeManagerAuthorizationRecords(repository: string, task: WatchTask): string[] {
  if (task.goal_id === undefined || task.branch === undefined || !isValidLocalBranchName(task.branch)) return [];
  const paths = authorizationPaths(repository);
  return [paths.tasks, join(paths.goals, task.goal_id, 'goal.json'), getCloneMetaPath(repository, task.branch)];
}

interface AuthorizationGitState {
  protectedPaths: string[];
  trackedPaths: string[];
}

function existingDirectory(path: string): string {
  let current = path;
  while (true) {
    const state = lstatOrUndefined(current);
    if (state !== undefined) return state.isDirectory() ? current : dirname(current);
    const parent = dirname(current);
    if (parent === current) throw new Error('OpenCode authorization path has no existing ancestor');
    current = parent;
  }
}

async function readAuthorizationGitState(repository: string, paths: readonly string[], checkTracking: boolean): Promise<AuthorizationGitState> {
  const assigned = realpathSync(repository);
  const marker = join(assigned, '.git');
  // 通常の workspace ファイル編集は Git 未初期化でも維持する。認可には Git 状態が必要。
  if (lstatOrUndefined(marker) === undefined) return { protectedPaths: [], trackedPaths: [] };
  const env = { ...await buildSafeGitEnvironment(assigned, { allowGitHooks: false, allowGitFilters: false }),
    GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '0' };
  const git = (cwd: string, args: string[]): Promise<string> => new Promise((resolve, reject) => {
    execFile('git', ['--no-pager', '--no-lazy-fetch', '-c', 'core.fsmonitor=false', '-C', cwd, ...args],
      { env, encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
  });
  const line = (value: string) => value.replace(/\r?\n$/, '');
  const topLevel = realpathSync(line(await git(assigned, ['rev-parse', '--show-toplevel'])));
  if (topLevel !== assigned) return { protectedPaths: [], trackedPaths: [] };
  const repositories = new Set([assigned]);
  for (const directory of new Set(paths.map(existingDirectory))) {
    const owner = realpathSync(line(await git(directory, ['rev-parse', '--show-toplevel'])));
    if (!isPathInside(assigned, owner)) throw new Error('OpenCode authorization repository is outside the assigned repository');
    repositories.add(owner);
  }
  const protectedPaths: string[] = [];
  const trackedPaths: string[] = [];
  for (const owner of repositories) {
    protectedPaths.push(join(owner, '.git'),
      line(await git(owner, ['rev-parse', '--absolute-git-dir'])),
      line(await git(owner, ['rev-parse', '--path-format=absolute', '--git-common-dir'])));
    if (!checkTracking) continue;
    // 親の gitlink は内側のファイルを列挙しないため、記録を管理する各 repository を調べる。
    const scope = owner === assigned ? ['--', ':(icase,literal).takt'] : [];
    const index = (await git(owner, ['ls-files', '--cached', '-z', ...scope])).split('\0').filter(Boolean);
    let head: string[];
    if (owner === assigned) {
      const roots = (await git(owner, ['ls-tree', '--name-only', '-z', 'HEAD'])).split('\0')
        .filter(path => path.toLowerCase() === '.takt');
      head = [];
      for (const root of roots) head.push(...(await git(owner, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', root])).split('\0').filter(Boolean));
    } else {
      head = (await git(owner, ['ls-tree', '-r', '--name-only', '-z', 'HEAD'])).split('\0').filter(Boolean);
    }
    for (const path of new Set([...index, ...head])) {
      const tracked = join(owner, path);
      if (!isPathInside(owner, tracked)) throw new Error('OpenCode ownership tracking path is outside the repository');
      trackedPaths.push(tracked);
    }
  }
  return { protectedPaths, trackedPaths };
}

export async function areOpenCodeManagerAuthorizationRecordsLocal(repository: string, paths: readonly string[]): Promise<boolean> {
  if (paths.length === 0) return false;
  const states = paths.map(path => lstatOrUndefined(path));
  if (states.some(state => state === undefined || !state.isFile())) return false;
  const git = await readAuthorizationGitState(repository, paths, true);
  if (git.protectedPaths.length === 0) return false;
  for (const path of git.trackedPaths) {
    const state = lstatOrUndefined(path);
    if (state !== undefined && states.some(local => local !== undefined && hasMatchingIdentity(local, state))) return false;
  }
  return true;
}

export async function resolveOpenCodeManagerWriteProtectedPaths(repositories: readonly string[]): Promise<string[]> {
  const protectedPaths = new Set<string>();
  for (const repository of repositories) {
    const paths = authorizationPaths(repository);
    const records = (await readWatchTasks(repository)).flatMap(task => openCodeManagerAuthorizationRecords(repository, task));
    const roots = [paths.tasks, paths.goals, paths.clones];
    const git = await readAuthorizationGitState(repository, [...roots, ...records], false);
    for (const path of [...roots, join(repository, '.git'), ...git.protectedPaths]) {
      protectedPaths.add(resolveOpenCodePath(path));
    }
  }
  return [...protectedPaths];
}

export async function isOpenCodeManagerWriteProtected(path: string, protectedPaths: readonly string[]): Promise<boolean> {
  if (process.platform === 'darwin') return isDarwinAuthorizationPathProtected(path, protectedPaths);
  const canonical = resolveOpenCodePath(path);
  const normalize = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
  return protectedPaths.some(root => isPathInside(normalize(root), normalize(canonical)));
}

