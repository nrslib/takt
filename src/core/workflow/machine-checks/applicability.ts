import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path';
import type { MachineCheckApplicability } from '../../models/machine-check-types.js';

export type MachineCheckApplicabilityResult =
  | { readonly status: 'APPLICABLE' }
  | { readonly status: 'NOT_APPLICABLE'; readonly reason: string }
  | { readonly status: 'ERROR'; readonly reason: string };

function isSamePathOrInside(root: string, path: string): boolean {
  const relativePath = relative(root, path);
  return relativePath === ''
    || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
}

function listProjectFiles(root: string, excludedRoots: readonly string[]): string[] {
  const files: string[] = [];
  const resolvedExcludedRoots = [join(root, '.takt', 'runs'), ...excludedRoots].map((path) => resolve(path));
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    if (resolvedExcludedRoots.some((excludedRoot) => isSamePathOrInside(excludedRoot, directory))) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (directory === root && entry.name === '.git') continue;
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(absolutePath);
      if (!entry.isDirectory()) files.push(relative(root, absolutePath).split(sep).join('/'));
    }
  }
  return files;
}

function executableCandidates(tool: string, pathExt: string | undefined): string[] {
  if (process.platform !== 'win32') return [tool];
  const extensions = (pathExt ?? '.EXE;.CMD;.BAT;.COM').split(';');
  return [tool]
    .concat(extensions.map((extension) => `${tool}${extension.toLowerCase()}`))
    .concat(extensions.map((extension) => `${tool}${extension.toUpperCase()}`));
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findMachineCheckExecutable(
  tool: string,
  pathValue: string | undefined,
  pathExt: string | undefined,
): string | undefined {
  const pathEntries = (pathValue ?? '').split(delimiter).filter((entry) => entry.length > 0);
  for (const entry of pathEntries) {
    for (const candidate of executableCandidates(tool, pathExt)) {
      const path = join(entry, candidate);
      if (isExecutableFile(path)) return path;
    }
  }
  return undefined;
}

export function isMachineCheckToolAvailable(tool: string): boolean {
  return findMachineCheckExecutable(tool, process.env.PATH, process.env.PATHEXT) !== undefined;
}

export function evaluateMachineCheckApplicability(
  applicability: MachineCheckApplicability,
  input: {
    readonly repositoryRoot: string;
    readonly changedFiles: readonly string[];
    readonly excludedProjectFileRoots?: readonly string[];
  },
  toolAvailable: (tool: string) => boolean = isMachineCheckToolAvailable,
): MachineCheckApplicabilityResult {
  if (applicability.changedFiles !== undefined
    && !applicability.changedFiles.any.some((pattern) => input.changedFiles.some((path) => matchesGlob(path, pattern)))) {
    return { status: 'NOT_APPLICABLE', reason: 'changed_files.any did not match the task diff' };
  }
  if (applicability.projectFiles !== undefined) {
    const projectFiles = listProjectFiles(input.repositoryRoot, input.excludedProjectFileRoots ?? []);
    if (!applicability.projectFiles.any.some((pattern) => projectFiles.some((path) => matchesGlob(path, pattern)))) {
      return { status: 'NOT_APPLICABLE', reason: 'project_files.any did not match a project file' };
    }
  }
  const missingTools = applicability.tools?.all.filter((tool) => !toolAvailable(tool)) ?? [];
  if (missingTools.length > 0) {
    return { status: 'ERROR', reason: `Required tools are unavailable: ${missingTools.join(', ')}` };
  }
  return { status: 'APPLICABLE' };
}
