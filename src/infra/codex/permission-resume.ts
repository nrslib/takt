import { delimiter } from 'node:path';
import type { CodexOptions } from '@openai/codex-sdk';
import { resolveCodexSdkCli } from './cli-runtime.js';
import { readCodexCurrentPermission, type CodexCurrentPermission } from './current-permission.js';
import { serializeCodexConfig } from './mcp-isolation.js';
import type { CodexCallOptions } from './types.js';

function codexPermissionResumeOverrides(permission: CodexCurrentPermission) {
  if (permission.kind === 'profile') {
    return { threadOptions: {}, configOverrides: serializeCodexConfig({ default_permissions: permission.name }) };
  }
  const policy = permission.policy;
  if (policy.type === 'workspaceWrite') {
    return { threadOptions: { sandboxMode: 'workspace-write' as const }, configOverrides: serializeCodexConfig({
      sandbox_workspace_write: {
        network_access: policy.networkAccess, writable_roots: policy.writableRoots,
        exclude_tmpdir_env_var: policy.excludeTmpdirEnvVar, exclude_slash_tmp: policy.excludeSlashTmp,
      },
    }) };
  }
  return { threadOptions: { sandboxMode: policy.type === 'readOnly' ? 'read-only' as const : 'danger-full-access' as const }, configOverrides: [] };
}

export async function prepareCodexPermissionResume(
  options: CodexCallOptions, environment: Record<string, string>,
  config: NonNullable<CodexOptions['config']>, configOverrides: readonly string[],
  managedDirectory: string | undefined,
) {
  if (options.permissionControl !== 'codex' || options.executionPhase !== 1 || options.sessionId === undefined
    || options.aiReviewPermissions || options.mcpOnlySideEffects || options.internalAgentIsolation === 'strict-readonly'
    // A selected runtime profile makes Codex reapply its current permissions on resume.
    || options.configProfile !== undefined) return undefined;
  const runtime = resolveCodexSdkCli(options.codexPathOverride, managedDirectory);
  const env = runtime.pathDirs.length === 0 ? environment : {
    ...environment, PATH: [...runtime.pathDirs, environment.PATH].filter((value) => value !== undefined).join(delimiter),
  };
  return codexPermissionResumeOverrides(await readCodexCurrentPermission({
    executablePath: runtime.executablePath, cwd: options.cwd, env, abortSignal: options.abortSignal,
    configOverrides: [...serializeCodexConfig(config), ...configOverrides],
  }));
}
