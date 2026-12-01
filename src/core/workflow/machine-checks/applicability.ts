import { readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { MachineCheckApplicability } from '../../models/machine-check-types.js';
import { buildCommandEnv } from '../../../shared/utils/bounded-command-runner.js';
import { getErrorMessage } from '../../../shared/utils/error.js';
import { compileMachineCheckGlob } from './applicability-glob.js';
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
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') pending.push(absolutePath);
      } else {
        yield relative(root, absolutePath).split(sep).join('/');
      }
    }
  }
}

function matchesAnyPath(paths: Iterable<string>, patterns: readonly string[]): boolean {
  const globs = patterns.map(compileMachineCheckGlob);
  for (const path of paths) {
    if (globs.some((glob) => glob.match(path))) return true;
  }
  return false;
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
  toolAvailable: (tool: string) => boolean = (tool) => {
    resolveMachineCheckExecutable(tool, input.projectRoot, input.commandCwd, buildCommandEnv(process.env));
    return true;
  },
): MachineCheckApplicabilityResult {
  if (applicability.changedFiles !== undefined
    && !matchesAnyPath(input.changedFiles, applicability.changedFiles.any)) {
    return { status: 'NOT_APPLICABLE', reason: 'changed_files.any did not match the task diff' };
  }
  if (applicability.projectFiles !== undefined && !matchesAnyPath(
    listProjectFiles(input.repositoryRoot, input.excludedProjectFileRoots ?? []),
    applicability.projectFiles.any,
  )) {
    return { status: 'NOT_APPLICABLE', reason: 'project_files.any did not match a project file' };
  }
  const missingTools: string[] = [];
  for (const tool of applicability.tools?.all ?? []) {
    try {
      if (!toolAvailable(tool)) missingTools.push(tool);
    } catch (error) {
      missingTools.push(`${tool} (${getErrorMessage(error)})`);
    }
  }
  if (missingTools.length > 0) {
    return { status: 'ERROR', reason: `Required tools are unavailable: ${missingTools.join(', ')}` };
  }
  return { status: 'APPLICABLE' };
}
