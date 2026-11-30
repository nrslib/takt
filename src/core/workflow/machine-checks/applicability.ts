import { readdirSync } from 'node:fs';
import { isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path';
import type { MachineCheckApplicability } from '../../models/machine-check-types.js';
import { buildCommandEnv } from '../../../shared/utils/bounded-command-runner.js';
import { resolveMachineCheckExecutable } from './executable.js';

export type MachineCheckApplicabilityResult =
  | { readonly status: 'APPLICABLE' }
  | { readonly status: 'NOT_APPLICABLE'; readonly reason: string }
  | { readonly status: 'ERROR'; readonly reason: string };

function isSamePathOrInside(root: string, path: string): boolean {
  const relativePath = relative(root, path);
  return relativePath === ''
    || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
}

function* listProjectFiles(root: string, excludedRoots: readonly string[]): Generator<string> {
  const resolvedExcludedRoots = [join(root, '.takt', 'runs'), ...excludedRoots].map((path) => resolve(path));
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    if (resolvedExcludedRoots.some((excludedRoot) => isSamePathOrInside(excludedRoot, directory))) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (directory === root && entry.name === '.git') continue;
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(absolutePath);
      if (!entry.isDirectory()) yield relative(root, absolutePath).split(sep).join('/');
    }
  }
}

function isMachineCheckToolAvailable(tool: string, projectRoot: string, commandCwd: string): boolean {
  try {
    resolveMachineCheckExecutable(tool, projectRoot, commandCwd, buildCommandEnv(process.env));
    return true;
  } catch {
    return false;
  }
}

export function evaluateMachineCheckApplicability(
  applicability: MachineCheckApplicability,
  input: {
    readonly repositoryRoot: string;
    readonly changedFiles: readonly string[];
    readonly excludedProjectFileRoots?: readonly string[];
    readonly projectRoot: string;
    readonly commandCwd: string;
  },
  toolAvailable: (tool: string) => boolean = (tool) => (
    isMachineCheckToolAvailable(tool, input.projectRoot, input.commandCwd)
  ),
): MachineCheckApplicabilityResult {
  if (applicability.changedFiles !== undefined
    && !applicability.changedFiles.any.some((pattern) => input.changedFiles.some((path) => matchesGlob(path, pattern)))) {
    return { status: 'NOT_APPLICABLE', reason: 'changed_files.any did not match the task diff' };
  }
  if (applicability.projectFiles !== undefined) {
    let matched = false;
    for (const path of listProjectFiles(input.repositoryRoot, input.excludedProjectFileRoots ?? [])) {
      if (applicability.projectFiles.any.some((pattern) => matchesGlob(path, pattern))) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return { status: 'NOT_APPLICABLE', reason: 'project_files.any did not match a project file' };
    }
  }
  const missingTools = applicability.tools?.all.filter((tool) => !toolAvailable(tool)) ?? [];
  if (missingTools.length > 0) {
    return { status: 'ERROR', reason: `Required tools are unavailable: ${missingTools.join(', ')}` };
  }
  return { status: 'APPLICABLE' };
}
