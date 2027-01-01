import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { writePrivateFile } from '../../daemon/privateFile.js';
import { reportDaemonError } from '../../daemon/diagnostics.js';
import { measureDaemonSaveWrite, type MeasureSaveWrite } from '../../daemon/lock.js';
import type { DaemonSaveLockTiming } from '../../../core/daemon/io.js';
import { resolveGitRepositoryDirectory } from '../../task/repositoryDirectory.js';
import { conversationId } from '../../conversations/identity.js';
import { withManagerLifecycleLock } from '../../conversations/managerLifecycleLock.js';
import { withRepositoryAssignmentLocks } from '../../conversations/assignmentLock.js';

const WORKSPACE_FILE_NAME = 'workspace.json';
const WorkspaceIdSchema = z.uuid();
const WorkspaceSchema = z.object({
  id: WorkspaceIdSchema,
  name: z.string().trim().min(1),
  repositoryDirectories: z.array(z.string().refine(isAbsolute)).readonly(),
}).readonly();
export type Workspace = z.infer<typeof WorkspaceSchema>;

function workspaceDirectory(globalConfigDirectory: string, id: string): string {
  return join(globalConfigDirectory, 'workspaces', WorkspaceIdSchema.parse(id));
}

async function writeWorkspace(globalConfigDirectory: string, workspace: Workspace, signal: AbortSignal,
  measureWrite: MeasureSaveWrite = (write) => write(),
  reportCommittedCleanupFailure?: (error: unknown) => void): Promise<Workspace> {
  const parsed = WorkspaceSchema.parse(workspace);
  const directory = workspaceDirectory(globalConfigDirectory, parsed.id);
  const content = `${JSON.stringify(parsed, null, 2)}\n`;
  const cleanupOptions: [] | [{ reportCommittedCleanupFailure: (error: unknown) => void }] =
    reportCommittedCleanupFailure === undefined ? [] : [{ reportCommittedCleanupFailure }];
  await measureWrite(() => writePrivateFile(join(directory, WORKSPACE_FILE_NAME), content, signal, ...cleanupOptions));
  return parsed;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export async function readWorkspace(globalConfigDirectory: string, id: string): Promise<Workspace | undefined> {
  let serialized: string;
  try {
    serialized = await readFile(join(workspaceDirectory(globalConfigDirectory, id), WORKSPACE_FILE_NAME), 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  const workspace = WorkspaceSchema.parse(JSON.parse(serialized));
  if (workspace.id !== id) throw new Error('Workspace ID differs from its directory');
  return workspace;
}

export async function readWorkspaceRegistry(globalConfigDirectory: string): Promise<readonly Workspace[]> {
  let entries;
  try {
    entries = await readdir(join(globalConfigDirectory, 'workspaces'), { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const workspaces: Workspace[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !WorkspaceIdSchema.safeParse(entry.name).success) continue;
    const workspace = await readWorkspace(globalConfigDirectory, entry.name);
    if (workspace !== undefined) workspaces.push(workspace);
  }
  return workspaces;
}

async function requireWorkspace(globalConfigDirectory: string, id: string): Promise<Workspace> {
  const workspace = await readWorkspace(globalConfigDirectory, id);
  if (workspace === undefined) throw new Error(`Workspace does not exist: ${id}`);
  return workspace;
}

async function assertUnassigned(globalConfigDirectory: string, directory: string, workspaceId: string): Promise<void> {
  const owner = (await readWorkspaceRegistry(globalConfigDirectory))
    .find((workspace) => workspace.id !== workspaceId && workspace.repositoryDirectories.includes(directory));
  if (owner !== undefined) throw new Error(`Repository already belongs to workspace ${owner.name} (${owner.id}): ${directory}`);
}

export async function findWorkspaceForRepository(globalConfigDirectory: string, repositoryDirectory: string): Promise<Workspace | undefined> {
  const directory = await resolveGitRepositoryDirectory(repositoryDirectory);
  return (await readWorkspaceRegistry(globalConfigDirectory)).find((workspace) => workspace.repositoryDirectories.includes(directory));
}

export async function createWorkspace(options: {
  readonly globalConfigDirectory: string;
  readonly name: string;
  readonly repositoryDirectories: readonly string[];
  readonly id?: string;
}): Promise<Workspace> {
  const repositoryDirectories = [...new Set(await Promise.all(options.repositoryDirectories.map(resolveGitRepositoryDirectory)))];
  const signal = new AbortController().signal;
  return withRepositoryAssignmentLocks(options.globalConfigDirectory, repositoryDirectories, signal,
    () => publishWorkspace(options.globalConfigDirectory, options.name, repositoryDirectories, signal, options.id));
}

/** Publishes a workspace when the caller already holds its repository assignment locks. */
export async function createWorkspaceWithAssignmentLocksHeld(options: {
  readonly globalConfigDirectory: string;
  readonly name: string;
  readonly repositoryDirectories: readonly string[];
  readonly id: string;
  readonly signal: AbortSignal;
  readonly measureWrite: MeasureSaveWrite;
}): Promise<Workspace> {
  return publishWorkspace(options.globalConfigDirectory, options.name, options.repositoryDirectories,
    options.signal, options.id, options.measureWrite, reportDaemonError);
}

async function publishWorkspace(globalConfigDirectory: string, name: string, repositoryDirectories: readonly string[], signal: AbortSignal,
  id: string = randomUUID(), measureWrite?: MeasureSaveWrite,
  reportCommittedCleanupFailure?: (error: unknown) => void): Promise<Workspace> {
  signal.throwIfAborted();
  const workspace = WorkspaceSchema.parse({ id, name, repositoryDirectories });
  if (await readWorkspace(globalConfigDirectory, id) !== undefined) throw new Error(`Workspace already exists: ${id}`);
  for (const directory of repositoryDirectories) await assertUnassigned(globalConfigDirectory, directory, workspace.id);
  signal.throwIfAborted();
  return writeWorkspace(globalConfigDirectory, workspace, signal, measureWrite, reportCommittedCleanupFailure);
}

// The director retains assignment locks until its response completes; reacquiring them here would deadlock.
export async function getOrCreateWorkspaceForRepositories(globalConfigDirectory: string, canonicalRepositories: readonly string[],
  signal: AbortSignal, assignmentLockTiming: DaemonSaveLockTiming): Promise<Workspace> {
  signal.throwIfAborted();
  const requested = new Set(canonicalRepositories);
  const existing = (await readWorkspaceRegistry(globalConfigDirectory)).find(workspace =>
    workspace.repositoryDirectories.length === requested.size && workspace.repositoryDirectories.every(directory => requested.has(directory)));
  signal.throwIfAborted();
  return existing ?? measureDaemonSaveWrite('workspace-create', assignmentLockTiming, (measureWrite) =>
    publishWorkspace(globalConfigDirectory, generateWorkspaceName(canonicalRepositories),
      canonicalRepositories, signal, undefined, measureWrite, reportDaemonError));
}

export function generateWorkspaceName(repositoryDirectories: readonly string[]): string {
  return repositoryDirectories.length === 0 ? 'workspace' : repositoryDirectories.map((directory) => basename(directory)).join(' + ');
}

export async function addWorkspaceRepository(globalConfigDirectory: string, id: string, repositoryDirectory: string): Promise<Workspace> {
  const directory = await resolveGitRepositoryDirectory(repositoryDirectory);
  return updateWorkspace(globalConfigDirectory, id, [directory], async (workspace) => {
    await assertUnassigned(globalConfigDirectory, directory, id);
    return workspace.repositoryDirectories.includes(directory) ? workspace
      : { ...workspace, repositoryDirectories: [...workspace.repositoryDirectories, directory] };
  });
}

export async function removeWorkspaceRepository(globalConfigDirectory: string, id: string, repositoryDirectory: string,
  measureWrite?: MeasureSaveWrite): Promise<Workspace> {
  return updateWorkspace(globalConfigDirectory, id, [repositoryDirectory], async (workspace) => ({
    ...workspace, repositoryDirectories: workspace.repositoryDirectories.filter((directory) => directory !== repositoryDirectory),
  }), measureWrite);
}

export async function renameWorkspace(globalConfigDirectory: string, id: string, name: string): Promise<Workspace> {
  return updateWorkspace(globalConfigDirectory, id, [], async (workspace) => ({ ...workspace, name }));
}

async function updateWorkspace(globalConfigDirectory: string, id: string, repositories: readonly string[],
  update: (workspace: Workspace) => Promise<Workspace>, measureOuterWrite: MeasureSaveWrite = (write) => write()): Promise<Workspace> {
  const managerId = conversationId({ kind: 'workspace', workspaceId: WorkspaceIdSchema.parse(id) });
  const signal = new AbortController().signal;
  const daemonSave = { daemonSave: true } as const;
  const save = async (measureWrite: MeasureSaveWrite) => {
    const workspace = await requireWorkspace(globalConfigDirectory, id);
    const updated = await update(workspace);
    return updated === workspace ? workspace
      : writeWorkspace(globalConfigDirectory, updated, signal, (write) => measureOuterWrite(() => measureWrite(write)), reportDaemonError);
  };
  return withManagerLifecycleLock(globalConfigDirectory, managerId, signal, (measureLifecycleWrite) =>
    repositories.length === 0 ? save(measureLifecycleWrite)
      : withRepositoryAssignmentLocks(globalConfigDirectory, repositories, signal, (measureAssignmentWrite) =>
        save((write) => measureLifecycleWrite(() => measureAssignmentWrite(write))), daemonSave), daemonSave);
}
