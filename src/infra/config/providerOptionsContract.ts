import type { StepProviderOptions } from '../../core/models/workflow-types.js';
import type { EnvSpec } from './env/config-env-overrides.js';
import type { ProviderType } from '../../shared/types/provider.js';

const PROVIDER_OPTION_ROOTS: Readonly<Record<ProviderType, readonly (keyof StepProviderOptions)[]>> = {
  claude: ['claude'],
  'claude-sdk': ['claude'],
  'claude-headless': ['claude'],
  'claude-terminal': ['claude', 'claudeTerminal'],
  codex: ['codex'],
  opencode: ['opencode'],
  cursor: ['cursor'],
  copilot: ['copilot'],
  kiro: ['kiro'],
  pi: ['pi'],
  'deepseek-harness': ['deepseekHarness'],
  devin: ['devin'],
  mock: [],
};

export function getProviderOptionRoots(provider: ProviderType): readonly (keyof StepProviderOptions)[] {
  return PROVIDER_OPTION_ROOTS[provider];
}

const SELECTOR_PROVIDER_OPTION_TYPES: ReadonlySet<ProviderType> = new Set([
  'claude',
  'claude-sdk',
  'claude-headless',
  'claude-terminal',
  'codex',
  'opencode',
  'copilot',
  'kiro',
  'pi',
  'deepseek-harness',
  'devin',
]);

export function getSelectorProviderOptionRoots(
  provider: ProviderType,
): readonly (keyof StepProviderOptions)[] {
  return SELECTOR_PROVIDER_OPTION_TYPES.has(provider) ? getProviderOptionRoots(provider) : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reject DeepSeek effort in legacy file or root JSON option objects before overrides merge.
 * Dedicated leaf env and runtime profile options are validated through their own paths.
 */
export function assertNoRemovedProviderOptionConfigurationValues(
  configuration: unknown,
): void {
  if (!isRecord(configuration)) {
    return;
  }
  const providerOptions = configuration.provider_options;
  if (!isRecord(providerOptions)) {
    return;
  }
  const deepSeekHarness = providerOptions.deepseek_harness;
  if (!isRecord(deepSeekHarness) || deepSeekHarness.reasoning_effort === undefined) {
    return;
  }
  throw new Error(
    'Configuration error: provider_options.deepseek_harness.reasoning_effort is supported only '
    + 'in runtime profile options or the standard environment override.',
  );
}

/** Reject removed Python/runtime-mode environment variables before provider option resolution can ignore them. */
export function assertNoRemovedProviderOptionEnvironmentVariables(
  environment: NodeJS.ProcessEnv = process.env,
): void {
  for (const removedName of [
    'TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_RUNTIME_MODE',
    'TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_PYTHON_PATH',
  ]) {
    if (environment[removedName] !== undefined) {
      throw new Error(
        `Configuration error: ${removedName} was removed; unset this environment variable.`,
      );
    }
  }
}

const PROVIDER_OPTIONS_ENV_SPEC_ENTRIES = [
  { path: 'provider_options', type: 'json' },
  { path: 'provider_options.codex.base_url', type: 'string' },
  { path: 'provider_options.codex.fast_mode', type: 'boolean' },
  { path: 'provider_options.codex.network_access', type: 'boolean' },
  { path: 'provider_options.codex.permission_control', type: 'string' },
  { path: 'provider_options.codex.config_profile', type: 'string' },
  { path: 'provider_options.codex.readonly_permission_base', type: 'string' },
  { path: 'provider_options.codex.reasoning_effort', type: 'string' },
  { path: 'provider_options.codex.guards.call_timeout_ms', type: 'number' },
  { path: 'provider_options.codex.skills.repo', type: 'boolean' },
  { path: 'provider_options.codex.skills.user', type: 'boolean' },
  { path: 'provider_options.opencode.network_access', type: 'boolean' },
  { path: 'provider_options.opencode.skills.enabled', type: 'boolean' },
  { path: 'provider_options.opencode.variant', type: 'string' },
  { path: 'provider_options.opencode.allowed_tools', type: 'json' },
  { path: 'provider_options.opencode.readonly_directories', type: 'json' },
  { path: 'provider_options.opencode.guards.profile', type: 'string' },
  { path: 'provider_options.opencode.guards.model_profiles', type: 'json' },
  { path: 'provider_options.opencode.guards.call_timeout_ms', type: 'number' },
  { path: 'provider_options.opencode.guards.event_limit', type: 'number' },
  { path: 'provider_options.opencode.guards.text_byte_limit', type: 'number' },
  { path: 'provider_options.opencode.guards.reasoning_byte_limit', type: 'number' },
  { path: 'provider_options.claude.base_url', type: 'string' },
  { path: 'provider_options.claude.effort', type: 'string' },
  { path: 'provider_options.claude.guards.call_timeout_ms', type: 'number' },
  { path: 'provider_options.claude.skills.enabled', type: 'boolean' },
  { path: 'provider_options.claude.sandbox.allow_unsandboxed_commands', type: 'boolean' },
  { path: 'provider_options.claude.sandbox.excluded_commands', type: 'json' },
  { path: 'provider_options.claude.permissions.deny', type: 'json' },
  { path: 'provider_options.claude.permissions.import_user_read_deny', type: 'boolean' },
  { path: 'provider_options.claude_terminal.backend', type: 'string' },
  { path: 'provider_options.claude_terminal.guards.call_timeout_ms', type: 'number' },
  { path: 'provider_options.claude_terminal.timeout_ms', type: 'number' },
  { path: 'provider_options.claude_terminal.keep_session', type: 'boolean' },
  { path: 'provider_options.claude_terminal.transcript_poll_interval_ms', type: 'number' },
  { path: 'provider_options.copilot.effort', type: 'string' },
  { path: 'provider_options.copilot.guards.call_timeout_ms', type: 'number' },
  { path: 'provider_options.kiro.agent', type: 'string' },
  { path: 'provider_options.kiro.effort', type: 'string' },
  { path: 'provider_options.kiro.mode', type: 'string' },
  { path: 'provider_options.kiro.trust_workspace', type: 'boolean' },
  { path: 'provider_options.kiro.guards.call_timeout_ms', type: 'number' },
  { path: 'provider_options.cursor.guards.call_timeout_ms', type: 'number' },
  { path: 'provider_options.devin.guards.call_timeout_ms', type: 'number' },
  { path: 'provider_options.deepseek_harness.base_url', type: 'string' },
  { path: 'provider_options.deepseek_harness.max_tokens', type: 'number' },
  { path: 'provider_options.deepseek_harness.request_timeout_ms', type: 'number' },
  { path: 'provider_options.deepseek_harness.shutdown_timeout_ms', type: 'number' },
  { path: 'provider_options.deepseek_harness.reasoning_effort', type: 'string' },
  { path: 'provider_options.deepseek_harness.plugins', type: 'json' },
  { path: 'provider_options.pi.extensions', type: 'json' },
  { path: 'provider_options.pi.thinking_level', type: 'string' },
  { path: 'provider_options.pi.system_prompt_mode', type: 'string' },
  { path: 'provider_options.pi.guards.call_timeout_ms', type: 'number' },
  { path: 'provider_options.pi.no_extensions', type: 'boolean' },
  { path: 'provider_options.pi.no_skills', type: 'boolean' },
  { path: 'provider_options.pi.no_prompt_templates', type: 'boolean' },
  { path: 'provider_options.pi.no_themes', type: 'boolean' },
  { path: 'provider_options.pi.no_context_files', type: 'boolean' },
] as const satisfies readonly EnvSpec[];

const PROVIDER_OPTIONS_TRACE_PATH_ENTRIES = [
  'provider_options',
  'provider_options.codex',
  'provider_options.codex.base_url',
  'provider_options.codex.fast_mode',
  'provider_options.codex.network_access',
  'provider_options.codex.permission_control',
  'provider_options.codex.config_profile',
  'provider_options.codex.readonly_permission_base',
  'provider_options.codex.reasoning_effort',
  'provider_options.codex.guards',
  'provider_options.codex.guards.call_timeout_ms',
  'provider_options.codex.skills',
  'provider_options.codex.skills.repo',
  'provider_options.codex.skills.user',
  'provider_options.opencode',
  'provider_options.opencode.network_access',
  'provider_options.opencode.skills',
  'provider_options.opencode.skills.enabled',
  'provider_options.opencode.variant',
  'provider_options.opencode.allowed_tools',
  'provider_options.opencode.readonly_directories',
  'provider_options.opencode.guards',
  'provider_options.opencode.guards.profile',
  'provider_options.opencode.guards.model_profiles',
  'provider_options.opencode.guards.call_timeout_ms',
  'provider_options.opencode.guards.event_limit',
  'provider_options.opencode.guards.text_byte_limit',
  'provider_options.opencode.guards.reasoning_byte_limit',
  'provider_options.claude',
  'provider_options.claude.base_url',
  'provider_options.claude.allowed_tools',
  'provider_options.claude.effort',
  'provider_options.claude.guards',
  'provider_options.claude.guards.call_timeout_ms',
  'provider_options.claude.skills',
  'provider_options.claude.skills.enabled',
  'provider_options.claude.sandbox',
  'provider_options.claude.sandbox.allow_unsandboxed_commands',
  'provider_options.claude.sandbox.excluded_commands',
  'provider_options.claude.permissions',
  'provider_options.claude.permissions.deny',
  'provider_options.claude.permissions.import_user_read_deny',
  'provider_options.claude_terminal',
  'provider_options.claude_terminal.backend',
  'provider_options.claude_terminal.guards',
  'provider_options.claude_terminal.guards.call_timeout_ms',
  'provider_options.claude_terminal.timeout_ms',
  'provider_options.claude_terminal.keep_session',
  'provider_options.claude_terminal.transcript_poll_interval_ms',
  'provider_options.copilot',
  'provider_options.copilot.effort',
  'provider_options.copilot.guards',
  'provider_options.copilot.guards.call_timeout_ms',
  'provider_options.kiro',
  'provider_options.kiro.agent',
  'provider_options.kiro.effort',
  'provider_options.kiro.mode',
  'provider_options.kiro.trust_workspace',
  'provider_options.kiro.guards',
  'provider_options.kiro.guards.call_timeout_ms',
  'provider_options.cursor',
  'provider_options.cursor.guards',
  'provider_options.cursor.guards.call_timeout_ms',
  'provider_options.devin',
  'provider_options.devin.guards',
  'provider_options.devin.guards.call_timeout_ms',
  'provider_options.deepseek_harness',
  'provider_options.deepseek_harness.base_url',
  'provider_options.deepseek_harness.max_tokens',
  'provider_options.deepseek_harness.request_timeout_ms',
  'provider_options.deepseek_harness.shutdown_timeout_ms',
  'provider_options.deepseek_harness.reasoning_effort',
  'provider_options.deepseek_harness.plugins',
  'provider_options.pi',
  'provider_options.pi.guards',
  'provider_options.pi.guards.call_timeout_ms',
  'provider_options.pi.extensions',
  'provider_options.pi.thinking_level',
  'provider_options.pi.system_prompt_mode',
  'provider_options.pi.no_extensions',
  'provider_options.pi.no_skills',
  'provider_options.pi.no_prompt_templates',
  'provider_options.pi.no_themes',
  'provider_options.pi.no_context_files',
] as const;

const PROVIDER_OPTIONS_FILE_PREFERRED_ENV_PATH_ENTRIES = [
  'provider_options.codex.base_url',
  'provider_options.claude.base_url',
  'provider_options.deepseek_harness.base_url',
  'provider_options.deepseek_harness.plugins',
] as const;

// Boolean options where `false` is a refusal, not a preference: when the file
// and the dedicated env variable disagree, `false` must survive into rawConfig
// so the cross-layer deny-wins merge can see it.
const PROVIDER_OPTIONS_DENY_WINS_ENV_PATH_ENTRIES = [
  'provider_options.kiro.trust_workspace',
] as const;

const PROVIDER_OPTIONS_INTERNAL_PATH_ENTRIES = [
  'codex.baseUrl',
  'codex.fastMode',
  'codex.networkAccess',
  'codex.permissionControl',
  'codex.configProfile',
  'codex.readonlyPermissionBase',
  'codex.reasoningEffort',
  'codex.guards.callTimeoutMs',
  'codex.skills.repo',
  'codex.skills.user',
  'opencode.networkAccess',
  'opencode.skills.enabled',
  'opencode.variant',
  'opencode.allowedTools',
  'opencode.guards.profile',
  'opencode.guards.modelProfiles',
  'opencode.guards.callTimeoutMs',
  'opencode.guards.eventLimit',
  'opencode.guards.textByteLimit',
  'opencode.guards.reasoningByteLimit',
  'claude.baseUrl',
  'claude.allowedTools',
  'claude.effort',
  'claude.guards.callTimeoutMs',
  'claude.sandbox.allowUnsandboxedCommands',
  'claude.sandbox.excludedCommands',
  'claude.permissions.deny',
  'claude.permissions.importUserReadDeny',
  'claude.skills.enabled',
  'claudeTerminal.backend',
  'claudeTerminal.guards.callTimeoutMs',
  'claudeTerminal.timeoutMs',
  'claudeTerminal.keepSession',
  'claudeTerminal.transcriptPollIntervalMs',
  'copilot.effort',
  'copilot.guards.callTimeoutMs',
  'kiro.agent',
  'kiro.effort',
  'kiro.mode',
  'kiro.trustWorkspace',
  'kiro.guards.callTimeoutMs',
  'cursor.guards.callTimeoutMs',
  'devin.guards.callTimeoutMs',
  'deepseekHarness.baseUrl',
  'deepseekHarness.maxTokens',
  'deepseekHarness.requestTimeoutMs',
  'deepseekHarness.shutdownTimeoutMs',
  'deepseekHarness.reasoningEffort',
  'deepseekHarness.plugins',
  'pi.extensions',
  'pi.thinkingLevel',
  'pi.systemPromptMode',
  'pi.guards.callTimeoutMs',
  'pi.noExtensions',
  'pi.noSkills',
  'pi.noPromptTemplates',
  'pi.noThemes',
  'pi.noContextFiles',
] as const;

export type ProviderOptionsTracePath = (typeof PROVIDER_OPTIONS_TRACE_PATH_ENTRIES)[number];
export type ProviderOptionsInternalPath = (typeof PROVIDER_OPTIONS_INTERNAL_PATH_ENTRIES)[number];

export const PROVIDER_OPTIONS_ENV_SPECS: readonly EnvSpec[] = PROVIDER_OPTIONS_ENV_SPEC_ENTRIES;
export const PROVIDER_OPTIONS_TRACE_PATHS: readonly ProviderOptionsTracePath[] = PROVIDER_OPTIONS_TRACE_PATH_ENTRIES;
export const PROVIDER_OPTIONS_FILE_PREFERRED_ENV_PATHS: readonly ProviderOptionsTracePath[] =
  PROVIDER_OPTIONS_FILE_PREFERRED_ENV_PATH_ENTRIES;
export const PROVIDER_OPTIONS_DENY_WINS_ENV_PATHS: readonly ProviderOptionsTracePath[] =
  PROVIDER_OPTIONS_DENY_WINS_ENV_PATH_ENTRIES;
export const PROVIDER_OPTIONS_TRACKED_KEYS = [
  'provider_options',
  'provider_options.codex',
  'provider_options.codex.skills',
  'provider_options.opencode',
  'provider_options.opencode.guards',
  'provider_options.opencode.skills',
  'provider_options.claude',
  'provider_options.claude.skills',
  'provider_options.claude.sandbox',
  'provider_options.claude.permissions',
  'provider_options.claude_terminal',
  'provider_options.copilot',
  'provider_options.kiro',
  'provider_options.devin',
  ...PROVIDER_OPTIONS_ENV_SPEC_ENTRIES.map((spec) => spec.path).filter((path) => path !== 'provider_options'),
  'provider_options.claude.allowed_tools',
] as const;

export function hasProviderOptionsPath(
  providerOptions: StepProviderOptions | undefined,
  path: string,
): boolean {
  if (!providerOptions) {
    return false;
  }
  if (path.length === 0) {
    return true;
  }

  let current: unknown = providerOptions;
  for (const segment of path.split('.')) {
    if (typeof current !== 'object' || current === null || !(segment in current)) {
      return false;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current !== undefined;
}

export function getPresentProviderOptionPaths(
  providerOptions: StepProviderOptions | undefined,
): readonly ProviderOptionsInternalPath[] {
  return PROVIDER_OPTIONS_INTERNAL_PATH_ENTRIES.filter((path) => hasProviderOptionsPath(providerOptions, path));
}

export function toProviderOptionsTracePath(path: string): string {
  if (path.length === 0) {
    return 'provider_options';
  }

  const converted = path.split('.').map((segment) => {
    if (segment === 'networkAccess') return 'network_access';
    if (segment === 'allowedTools') return 'allowed_tools';
    if (segment === 'allowUnsandboxedCommands') return 'allow_unsandboxed_commands';
    if (segment === 'excludedCommands') return 'excluded_commands';
    return segment.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  });

  return `provider_options.${converted.join('.')}`;
}
