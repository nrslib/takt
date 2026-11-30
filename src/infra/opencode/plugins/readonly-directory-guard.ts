import { isAbsolute, resolve } from 'node:path';
import {
  isOpenCodePathWithinDirectories,
  normalizeOpenCodeExternalDirectories,
} from '../external-directories.js';
import {
  isOpenCodeManagerReadAllowed,
  isOpenCodeManagerSearchAllowed,
  resolveOpenCodeManagerAccess,
  resolveOpenCodeSearchPath,
} from '../manager-access.js';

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
      const patch = hookInput.tool === 'patch' || hookInput.tool === 'apply_patch';
      const read = hookInput.tool === 'read';
      const search = hookInput.tool === 'grep' || hookInput.tool === 'glob';
      const list = hookInput.tool === 'list';
      if (!patch && !read && !search && !list && hookInput.tool !== 'edit' && hookInput.tool !== 'write') return;
      if ((read || search || list) && workspaceDirectories === undefined) return;
      const access = await resolveOpenCodeManagerAccess(workspaceDirectories ?? []);
      if (search || list) {
        const path = output.args.path;
        const requestedPath = resolveOpenCodeSearchPath(input.directory, list && typeof path === 'string' ? path.trim() : path);
        const allowed = search ? isOpenCodeManagerSearchAllowed(requestedPath, access) : isOpenCodeManagerReadAllowed(requestedPath, access);
        if (!allowed) throw new Error(`OpenCode ${hookInput.tool} denied for an unassigned clone: ${requestedPath}`);
        return;
      }
      const protectedDirectories = [...normalizeOpenCodeExternalDirectories(readonlyDirectories), ...access.cloneDirectories];
      if (patch) {
        if (protectedDirectories.length > 0) {
          throw new Error('OpenCode patch tools are disabled while directory write protection is active');
        }
        return;
      }
      const filePath = output.args.filePath;
      if (typeof filePath !== 'string' || filePath.trim() === '') {
        throw new Error(`OpenCode ${hookInput.tool} requires a file path`);
      }
      const requestedPath = isAbsolute(filePath) ? filePath : resolve(input.directory, filePath);
      if (read) {
        if (!isOpenCodeManagerReadAllowed(requestedPath, access)) {
          throw new Error(`OpenCode read denied for an unassigned clone: ${requestedPath}`);
        }
      } else if (isOpenCodePathWithinDirectories(requestedPath, protectedDirectories)) {
        throw new Error(`OpenCode ${hookInput.tool} cannot modify a read-only directory: ${requestedPath}`);
      }
    },
  };
};
