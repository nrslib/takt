import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CodexOptions } from '@openai/codex-sdk';
import { parse } from 'smol-toml';
import { buildEnvWithNestedObservabilitySnapshot } from '../../shared/telemetry/index.js';
import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';
import { executionEnvironment } from '../../shared/utils/execution-env.js';
import { CODEX_CONFIG_PROFILE_ENV, CODEX_SPAWN_OPTIONS, type CodexCallOptions, type CodexSpawnEnvironment } from './types.js';
import { buildCodexSkillConfig } from './skill-config.js';
import { resolveCodexPermissions } from './permissions.js';
import { resolveCodexHomeDirectory } from './home.js';

function removeCodexConfigProfileMarker(environment: Record<string, string>): void {
  for (const key of Object.keys(environment)) {
    if (key.toLowerCase() === CODEX_CONFIG_PROFILE_ENV.toLowerCase()) {
      delete environment[key];
    }
  }
}

export function hasCodexShellEnvironmentFilter(
  filters: Record<string, unknown> | undefined,
  name: string,
): boolean {
  const normalizedName = name.toLowerCase();
  return Object.keys(filters ?? {}).some((key) => key.toLowerCase() === normalizedName);
}

function readCodexProfileEnvironmentExclusions(profile: string | undefined, environment: NodeJS.ProcessEnv): string[] {
  if (profile === undefined) return [];
  if (!/^[A-Za-z0-9_-]+$/.test(profile)) throw new Error('Codex config profile must be a profile name');
  let content: string;
  try {
    content = readFileSync(join(resolveCodexHomeDirectory(environment), `${profile}.config.toml`), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const configuration = parse(content, { unsafeKeyBehaviour: 'throw' });
  const policy: unknown = configuration.shell_environment_policy;
  if (policy === undefined) return [];
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new Error('Invalid Codex shell environment policy in profile');
  }
  const excludes: unknown = (policy as Record<string, unknown>).exclude;
  if (excludes === undefined) return [];
  if (!Array.isArray(excludes) || excludes.some((value) => typeof value !== 'string')) {
    throw new Error('Invalid Codex shell environment exclusions in profile');
  }
  return excludes;
}

function assertProfileKeepsAssignedGithubTokens(excludes: readonly string[]): void {
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN']) {
    const exclusion = excludes.find((pattern) => matchesCodexExclusion(name, pattern));
    if (exclusion !== undefined) {
      throw new Error(`Codex profile exclusion ${exclusion} removes the assigned GitHub account token ${name}`);
    }
  }
}

function matchesCodexExclusion(name: string, pattern: string): boolean {
  const escaped = [...pattern].map((character) => {
    if (character === '*') return '[\\s\\S]*';
    if (character === '?') return '[\\s\\S]';
    return character.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  }).join('');
  return new RegExp(`^(?:${escaped})(?![\\s\\S])`, 'iu').test(name);
}

function remapMcpHeaderEnvironment(value: unknown, aliases: ReadonlyMap<string, string>): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const server = value as Record<string, unknown>;
  const bearer = server.bearer_token_env_var;
  const headers = server.env_http_headers;
  return { ...server,
    ...(typeof bearer === 'string' ? { bearer_token_env_var: aliases.get(bearer) ?? bearer } : {}),
    ...(headers !== null && typeof headers === 'object' && !Array.isArray(headers) ? {
      env_http_headers: Object.fromEntries(Object.entries(headers).map(([name, reference]) =>
        [name, typeof reference === 'string' ? aliases.get(reference) ?? reference : reference])),
    } : {}),
  };
}

export function buildCodexSessionConfig(options: CodexCallOptions): {
  config: NonNullable<CodexOptions['config']>;
  env: Record<string, string>;
  configOverrides: string[];
  permissionThreadOptions: ReturnType<typeof resolveCodexPermissions>['threadOptions'];
} {
  const permissions = resolveCodexPermissions(options);
  const skillScopes = options.mcpOnlySideEffects ? { repo: false, user: false } : options.skills;
  let codexSkillConfig = skillScopes
    ? buildCodexSkillConfig({
        cwd: options.cwd,
        env: { ...buildChildProcessEnv(), ...options.childProcessEnv },
        inheritance: skillScopes,
      })
    : undefined;

  // Runtime MCP adapter route (issue #1137): merge prepared MCP `mcp_servers`
  // into the Codex CLI config so resolved servers become the thread's
  // effective MCP set (order.md:177-182). The adapter materializes the
  // provider-native config shape; cast through `unknown` because the SDK's
  // `CodexConfigValue` is not exported and the structure is provider-native.
  const preparedMcpConfig = options.preparedMcp?.config;
  const accountEnv = executionEnvironment({});
  const originalHeaderFilters = preparedMcpConfig?.shell_environment_policy?.filters;
  const aliases = new Map<string, string>();
  const reserved = new Set([...Object.keys(process.env), ...Object.keys(options.childProcessEnv ?? {}),
    ...Object.keys(originalHeaderFilters ?? {})].map((name) => name.toLowerCase()));
  for (const name of Object.keys(originalHeaderFilters ?? {})) {
    if (accountEnv.GH_TOKEN === undefined || !hasCodexShellEnvironmentFilter(accountEnv, name)) continue;
    const base = `TAKT_MANAGER_MCP_${name}`;
    let alias = base;
    for (let suffix = 1; reserved.has(alias.toLowerCase()); suffix++) alias = `${base}_${suffix}`;
    reserved.add(alias.toLowerCase());
    aliases.set(name, alias);
  }
  if (preparedMcpConfig?.mcp_servers !== undefined) {
    codexSkillConfig = {
      ...(codexSkillConfig ?? {}),
      mcp_servers: aliases.size === 0 ? preparedMcpConfig.mcp_servers : Object.fromEntries(
        Object.entries(preparedMcpConfig.mcp_servers).map(([name, server]) => [name, remapMcpHeaderEnvironment(server, aliases)])),
    } as unknown as CodexOptions['config'];
  }

  const codexEnvironment = buildEnvWithNestedObservabilitySnapshot(
    buildChildProcessEnv(),
    options.childProcessEnv,
  ) as CodexSpawnEnvironment;
  const headerFilters = originalHeaderFilters === undefined ? undefined : Object.fromEntries(
    Object.entries(originalHeaderFilters).map(([name, filter]) => [aliases.get(name) ?? name, filter]));
  for (const name of Object.keys(originalHeaderFilters ?? {})) {
    const value = options.childProcessEnv?.[name] ?? options.preparedMcp?.env?.[name] ?? (aliases.has(name) ? process.env[name] : undefined);
    if (value !== undefined) codexEnvironment[aliases.get(name) ?? name] = value;
  }
  const referencesProfileEnv = hasCodexShellEnvironmentFilter(headerFilters, CODEX_CONFIG_PROFILE_ENV);
  codexEnvironment[CODEX_SPAWN_OPTIONS] = {
    ...(options.configProfile === undefined ? {} : { configProfile: options.configProfile }),
    execArgs: permissions.execArgs,
    preserveConfigProfileEnv: referencesProfileEnv,
  };
  if (!referencesProfileEnv) {
    removeCodexConfigProfileMarker(codexEnvironment);
    if (options.configProfile !== undefined) {
      codexEnvironment[CODEX_CONFIG_PROFILE_ENV] = options.configProfile;
    }
  }
  const shellPath = codexEnvironment.PATH;
  const excludesPath = hasCodexShellEnvironmentFilter(headerFilters, 'PATH');
  const profileExcludes = accountEnv.GH_TOKEN === undefined ? []
    : readCodexProfileEnvironmentExclusions(options.configProfile, codexEnvironment);
  assertProfileKeepsAssignedGithubTokens(profileExcludes);
  const accountExcludes = accountEnv.GH_TOKEN === undefined ? undefined
    : Object.keys(codexEnvironment).filter((key) => /KEY|SECRET|TOKEN/i.test(key) && !Object.hasOwn(accountEnv, key));
  const shellPolicy = {
    ...(shellPath === undefined || excludesPath ? {} : { set: { PATH: shellPath } }),
    ...(accountExcludes === undefined
      ? (headerFilters === undefined ? {} : { filters: headerFilters })
      : { inherit: 'all', ignore_default_excludes: true,
        exclude: [...new Set([...profileExcludes, ...accountExcludes, ...Object.keys(headerFilters ?? {})])] }),
  };
  const codexConfig: CodexOptions['config'] = {
    ...(codexSkillConfig ?? {}),
    ...permissions.config,
    ...(options.systemPrompt === undefined ? {} : { developer_instructions: options.systemPrompt }),
    ...(options.reasoningEffort === undefined
      ? {}
      : { model_reasoning_effort: options.reasoningEffort }),
    ...(options.contextWindow === undefined ? {} : { model_context_window: options.contextWindow }),
    ...((options.fastMode !== undefined || options.internalAgentIsolation === 'strict-readonly') ? {
      features: {
        ...(codexSkillConfig?.features as Record<string, boolean> | undefined),
        ...(options.fastMode === undefined ? {} : { fast_mode: options.fastMode }),
        ...(options.internalAgentIsolation === 'strict-readonly' ? { hooks: false } : {}),
      },
    } : {}),
    model_reasoning_summary: 'auto',
    ...(Object.keys(shellPolicy).length === 0
      ? {}
      : {
          shell_environment_policy: shellPolicy,
        }),
  };
  return {
    config: codexConfig,
    env: codexEnvironment,
    configOverrides: permissions.configOverrides,
    permissionThreadOptions: permissions.threadOptions,
  };
}
