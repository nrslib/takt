import { createHash } from 'node:crypto';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod/v4';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { iterateWatchEntries, readSmallJson, MAX_WATCH_ENTRIES } from './watchers/files.js';

const RegistrationSchema = z.object({
  version: z.literal(2), locationId: z.string().regex(/^[a-f0-9]{64}$/u), stateId: z.uuid(),
  canonicalDirectory: z.string().refine(isAbsolute),
  managerUsed: z.boolean().optional(),
});
const WorkspaceSchema = z.object({
  id: z.uuid(), name: z.string().trim().min(1), repositoryDirectories: z.array(z.string().refine(isAbsolute)).max(MAX_WATCH_ENTRIES),
});

export interface DaemonProjectRoute {
  repositoryDirectory: string;
  workspaceId: string | null;
}

function projectLocation(directory: string): string {
  return createHash('sha256').update(directory).digest('hex');
}

function reportProjectReadError(error: unknown): void {
  process.stderr.write(`Cannot read daemon project state: ${sanitizeSensitiveText(getErrorMessage(error))}\n`);
}

async function readProjectRegistration(projectsDirectory: string, name: string,
  onReadError: ((error: unknown) => void) | undefined) {
  try {
    const project = RegistrationSchema.parse(await readSmallJson(join(projectsDirectory, name)));
    if (`${project.locationId}.json` !== name || projectLocation(project.canonicalDirectory) !== project.locationId) {
      throw new Error('Project registration identity differs from its filename');
    }
    let available = false;
    try {
      const directory = await realpath(project.canonicalDirectory);
      await access(directory, constants.R_OK | constants.X_OK);
      const info = await stat(directory);
      if (directory !== project.canonicalDirectory || !info.isDirectory()) {
        throw new Error(`Project registration changed identity: ${project.canonicalDirectory}`);
      }
      available = true;
    } catch (error) { onReadError?.(error); }
    return { directory: project.canonicalDirectory, available, managerUsed: project.managerUsed === true };
  } catch (error) { onReadError?.(error); return undefined; }
}

async function readWorkspaceProjectRegistration(projectsDirectory: string, directory: string) {
  const name = `${projectLocation(directory)}.json`;
  try {
    if (!(await lstat(join(projectsDirectory, name))).isFile()) return undefined;
  } catch {
    // 登録の読取診断は先行するproject走査で報告済み。欠落や非通常ファイルは登録として扱わない。
    return undefined;
  }
  // 同じ登録の再読で診断を重複させず、可用性だけを再確認する。
  return readProjectRegistration(projectsDirectory, name, undefined);
}

function setRoute(routes: Map<string, DaemonProjectRoute>, route: DaemonProjectRoute): void {
  const assigned = routes.get(route.repositoryDirectory);
  if (assigned !== undefined && assigned.workspaceId !== null && assigned.workspaceId !== route.workspaceId) {
    throw new Error('Repository is assigned to multiple workspaces');
  }
  if (assigned === undefined && routes.size >= MAX_WATCH_ENTRIES) throw new Error('Daemon project count exceeds the watch limit');
  routes.set(route.repositoryDirectory, route);
}

export async function readDaemonProjectRoutes(globalConfigDirectory: string,
  onReadError: (error: unknown) => void = reportProjectReadError): Promise<readonly DaemonProjectRoute[]> {
  const routes = new Map<string, DaemonProjectRoute>();
  const projectsDirectory = join(globalConfigDirectory, 'projects');
  for await (const entry of iterateWatchEntries(projectsDirectory)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const project = await readProjectRegistration(projectsDirectory, entry.name, onReadError);
    if (project?.available && project.managerUsed) {
      setRoute(routes, { repositoryDirectory: project.directory, workspaceId: null });
    }
  }
  const workspacesDirectory = join(globalConfigDirectory, 'workspaces');
  for await (const entry of iterateWatchEntries(workspacesDirectory)) {
    if (!entry.isDirectory() || !z.uuid().safeParse(entry.name).success) continue;
    const workspace = WorkspaceSchema.parse(await readSmallJson(join(workspacesDirectory, entry.name, 'workspace.json')));
    if (workspace.id !== entry.name) throw new Error('Workspace ID differs from its directory');
    for (const candidate of workspace.repositoryDirectories) {
      let directory;
      try {
        directory = await realpath(candidate);
        await access(directory, constants.R_OK | constants.X_OK);
        if (!(await stat(directory)).isDirectory()) throw new Error('Workspace project is not a directory');
      } catch (error) { onReadError(error); continue; }
      const registration = await readWorkspaceProjectRegistration(projectsDirectory, directory);
      if (registration?.available === false) continue;
      setRoute(routes, { repositoryDirectory: directory, workspaceId: workspace.id });
    }
  }
  return [...routes.values()].sort((left, right) => left.repositoryDirectory.localeCompare(right.repositoryDirectory));
}
