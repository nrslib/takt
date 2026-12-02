import type { Plugin } from '@opencode/plugin';
import { isAbsolute, resolve } from 'node:path';
import { TAKT_V2_METADATA_KEY, TAKT_V2_PLUGIN_ID } from '../../v2-contract.js';
import { isOpenCodePathWithinDirectories } from '../../external-directories.js';
import {
  isOpenCodeManagerEditAllowed,
  isOpenCodeManagerExternalDirectoryRequestAllowed,
  isOpenCodeManagerReadAllowed,
  isOpenCodeManagerSearchAllowed,
  resolveOpenCodeManagerAccess,
  resolveOpenCodeSearchPath,
} from '../../manager-access.js';

function workspacePolicy(settings: unknown) {
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)
    || !('workspaceDirectories' in settings)) return;
  const workspace = settings.workspaceDirectories;
  const directories = 'contextDirectories' in settings ? settings.contextDirectories : undefined;
  const readonly = 'readonlyDirectories' in settings ? settings.readonlyDirectories : [];
  if (!Array.isArray(workspace) || !workspace.every((directory): directory is string => typeof directory === 'string')
    || !Array.isArray(directories) || !directories.every((directory): directory is string => typeof directory === 'string')
    || !Array.isArray(readonly) || !readonly.every((directory): directory is string => typeof directory === 'string')) {
    throw new Error('TAKT workspace policy is invalid');
  }
  return { workspace, directories, readonly };
}

const plugin: Plugin.Plugin = {
  id: TAKT_V2_PLUGIN_ID,
  async setup(context) {
    const permission = await context.permission.hook('evaluate', async (request) => {
      if (!['external_directory', 'read', 'edit'].includes(request.action)) return;
      if (request.effect === 'deny') return;
      const session = await context.session.get({ sessionID: request.sessionID });
      const policy = workspacePolicy(session.metadata?.[TAKT_V2_METADATA_KEY]);
      if (policy === undefined) return;
      const { workspace, directories, readonly } = policy;
      const access = await resolveOpenCodeManagerAccess(workspace);
      if (request.action === 'external_directory') {
        request.effect = isOpenCodeManagerExternalDirectoryRequestAllowed(request.resources, [...workspace, ...directories, ...readonly], access) ? 'allow' : 'deny';
      } else {
        const paths = request.resources.map((path) => isAbsolute(path) ? path : resolve(session.location.directory, path));
        if (paths.length === 0 || paths.some((path) => request.action === 'read'
          ? !isOpenCodeManagerReadAllowed(path, access)
          : isOpenCodePathWithinDirectories(path, [...directories, ...readonly]) || !isOpenCodeManagerEditAllowed(path, access))) {
          request.effect = 'deny';
        }
      }
    });
    const registration = await context.session.hook('context', async (request) => {
      const session = await context.session.get({ sessionID: request.sessionID });
      const settings = session.metadata?.[TAKT_V2_METADATA_KEY];
      if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
        throw new Error('TAKT session policy is missing');
      }
      const system = settings.system;
      const tools = settings.tools;
      if (typeof system !== 'string' || typeof tools !== 'object' || tools === null || Array.isArray(tools)) {
        throw new Error('TAKT session policy is invalid');
      }
      if (system !== '') request.system.push({ type: 'text', text: system });
      for (const name of Object.keys(request.tools)) {
        if (tools[name] !== true) delete request.tools[name];
      }
    });
    const coercion = await context.tool.hook('execute.before', async (request) => {
      if (!['read', 'grep', 'glob'].includes(request.tool)) return;
      if (typeof request.input !== 'object' || request.input === null || Array.isArray(request.input)) return;
      const args = request.input as Record<string, unknown>;
      if (request.tool === 'grep' || request.tool === 'glob') {
        const session = await context.session.get({ sessionID: request.sessionID });
        const policy = workspacePolicy(session.metadata?.[TAKT_V2_METADATA_KEY]);
        if (policy !== undefined) {
          const path = resolveOpenCodeSearchPath(session.location.directory, args.path);
          const access = await resolveOpenCodeManagerAccess(policy.workspace);
          if (!isOpenCodeManagerSearchAllowed(path, access)) {
            const reason = access.workspaceDirectoriesWithUnknownCloneLocations === undefined
              ? 'for an unassigned clone' : 'because a clone location could not be verified';
            throw new Error(`OpenCode ${request.tool} denied ${reason}: ${path}`);
          }
        }
      }
      const fields = request.tool === 'read' ? ['offset', 'limit'] : ['limit'];
      for (const field of fields) {
        const value = args[field];
        if (typeof value !== 'string' || !/^[+-]?\d+(?:\.0+)?$/.test(value.trim())) continue;
        const number = Number(value);
        if (Number.isSafeInteger(number)) args[field] = number;
      }
    });
    const inventory = await context.rpc.register({
      id: TAKT_V2_PLUGIN_ID, events: {}, methods: {
        tools: { input: { type: 'null' }, output: { type: 'array', items: {
          type: 'object', properties: { id: { type: 'string' }, namespace: { type: 'string' } }, required: ['id'],
        } } },
      },
    }, { tools: async () => (await context.tool.list()).map((tool) => ({
      id: tool.id, ...(tool.options?.namespace === undefined ? {} : { namespace: tool.options.namespace }),
    })) });
    return async () => {
      await permission.dispose();
      await registration.dispose();
      await coercion.dispose();
      await inventory.dispose();
    };
  },
};

export default plugin;
