import { isAbsolute, resolve } from 'node:path';
import {
  isOpenCodePathWithinDirectories,
  normalizeOpenCodeExternalDirectories,
} from '../external-directories.js';
import { resolveOpenCodeManagerCloneDirectories } from '../manager-clone-directories.js';
import { parseOpenCodeV1PatchTargets } from '../patch-targets.js';
import { isOpenCodeManagerWriteProtected, resolveOpenCodeManagerWriteProtectedPaths } from '../manager-authorization.js';

interface PluginInput {
  directory: string;
}

interface PluginOptions {
  readonlyDirectories?: unknown;
  workspaceDirectories?: unknown;
}

interface ToolExecuteBeforeInput {
  tool: string;
}

interface ToolExecuteBeforeOutput {
  args: Record<string, unknown>;
}

export const ReadonlyDirectoryGuard = async (
  input: PluginInput,
  options?: PluginOptions,
): Promise<{
  'tool.execute.before': (hookInput: ToolExecuteBeforeInput, output: ToolExecuteBeforeOutput) => Promise<void>;
}> => {
  const configuredDirectories = options?.readonlyDirectories;
  const workspaceDirectories = options?.workspaceDirectories;
  if (workspaceDirectories !== undefined && (!Array.isArray(workspaceDirectories)
    || !workspaceDirectories.every((directory): directory is string => typeof directory === 'string'))) {
    throw new Error('OpenCode workspace directories are invalid');
  }
  if (!Array.isArray(configuredDirectories)
    || (configuredDirectories.length === 0 && workspaceDirectories === undefined)
    || !configuredDirectories.every((directory): directory is string => typeof directory === 'string')) {
    throw new Error('OpenCode read-only directory guard requires configured directories');
  }
  const readonlyDirectories = normalizeOpenCodeExternalDirectories(configuredDirectories);

  return {
    'tool.execute.before': async (hookInput, output) => {
      let paths: string[];
      if (hookInput.tool === 'patch' || hookInput.tool === 'apply_patch') {
        paths = parseOpenCodeV1PatchTargets(output.args.patchText);
      } else {
        if (hookInput.tool !== 'edit' && hookInput.tool !== 'write') return;
        const filePath = output.args.filePath;
        if (typeof filePath !== 'string' || filePath.trim() === '') {
          throw new Error(`OpenCode ${hookInput.tool} requires a file path`);
        }
        paths = [filePath];
      }
      const authorizationPaths = workspaceDirectories === undefined ? []
        : await resolveOpenCodeManagerWriteProtectedPaths(workspaceDirectories);
      const cloneDirectories = workspaceDirectories === undefined ? []
        : await resolveOpenCodeManagerCloneDirectories(workspaceDirectories);
      const protectedDirectories = [...normalizeOpenCodeExternalDirectories(readonlyDirectories), ...cloneDirectories];
      for (const path of paths) {
        const requestedPath = isAbsolute(path) ? path : resolve(input.directory, path);
        if (await isOpenCodeManagerWriteProtected(requestedPath, authorizationPaths)
          || isOpenCodePathWithinDirectories(requestedPath, protectedDirectories)) {
          throw new Error(`OpenCode ${hookInput.tool} cannot modify a read-only directory: ${requestedPath}`);
        }
      }
    },
  };
};
