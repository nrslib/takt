
export interface McpStdioServerConfig {
  type?: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface McpSseServerConfig {
  type: 'sse';
  url: string;
  headers?: Record<string, string>;
}

export interface McpHttpServerConfig {
  type: 'http';
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig = McpStdioServerConfig | McpSseServerConfig | McpHttpServerConfig;

export interface ProviderGuardOptions {
  /** プロバイダイベントが届かない時間の上限 (ms)。既定 60 分。 */
  callTimeoutMs?: number;
}

export type ContextWindowSetting = 'auto' | number | {
  initial: number;
  auto_expand?: boolean;
};

export interface CodexProviderOptions {
  /** Resolved runtime profile setting; not part of provider_options YAML. */
  contextWindow?: ContextWindowSetting;
  baseUrl?: string;
  networkAccess?: boolean;
  permissionControl?: CodexPermissionControl;
  configProfile?: string;
  readonlyPermissionBase?: string;
  reasoningEffort?: CodexReasoningEffort;
  fastMode?: boolean;
  guards?: ProviderGuardOptions;
  skills?: {
    repo?: boolean;
    user?: boolean;
  };
}

export type CodexPermissionControl = 'takt' | 'codex';

export function assertCodexPermissionControlOptions(
  options: CodexProviderOptions | undefined,
): void {
  if (options?.configProfile !== undefined && options.permissionControl !== 'codex') {
    throw new Error(
      'Configuration error: provider_options.codex.config_profile requires permission_control: codex.',
    );
  }
  if (options?.readonlyPermissionBase !== undefined && options.permissionControl !== 'codex') {
    throw new Error(
      'Configuration error: provider_options.codex.readonly_permission_base requires permission_control: codex.',
    );
  }
}

export const OPENCODE_GUARD_PROFILES = ['standard', 'minimal'] as const;
export type OpenCodeGuardProfile = (typeof OPENCODE_GUARD_PROFILES)[number];

/**
 * OpenCode 実行ガード設定。
 * profile が切るのはヒューリスティック検出（連続エラー・burst・cycle budget・
 * 連続完全一致反復）のみ。無応答期限・有界資源（容量・イベント数・追跡ID数）・
 * 機密リダクションの fail-closed・厳密検出（edit conflict / unavailable / invalid
 * + correction）は minimal でも常時有効。idle watchdog は認証済み transport
 * の拡張として明示的に追加する場合だけ利用する。
 */
export interface OpenCodeGuardOptions {
  /** standard（既定）= 全ガード有効。minimal = ヒューリスティック検出のみ無効。 */
  profile?: OpenCodeGuardProfile;
  /** 解決済みモデル文字列に対する先勝ちの `*` ワイルドカードプロファイル。 */
  modelProfiles?: Record<string, OpenCodeGuardProfile>;
  /** プロバイダイベントが届かない時間の上限 (ms)。60,000〜86,400,000 の整数。0 不可。既定 3,600,000。 */
  callTimeoutMs?: number;
  /** 構造イベント数上限。既定 500,000。 */
  eventLimit?: number;
  /** 可視テキスト累計バイト上限。既定 1MiB。 */
  textByteLimit?: number;
  /** reasoning 累計バイト上限。既定 4MiB。 */
  reasoningByteLimit?: number;
}

export interface OpenCodeProviderOptions {
  /** Resolved runtime profile setting; not part of provider_options YAML. */
  contextWindow?: ContextWindowSetting;
  networkAccess?: boolean;
  skills?: { enabled?: boolean };
  variant?: string;
  allowedTools?: string[];
  readonlyDirectories?: string[];
  guards?: OpenCodeGuardOptions;
}

export const RUNTIME_PREPARE_PRESETS = ['gradle', 'node'] as const;
export type RuntimePreparePreset = (typeof RUNTIME_PREPARE_PRESETS)[number];
export type CodexReasoningEffort = string;
export type ClaudeEffort = string;
export type CopilotEffort = string;
export type KiroEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type KiroMode = 'default' | 'spec';
const RUNTIME_PREPARE_PRESET_SET: ReadonlySet<string> = new Set(RUNTIME_PREPARE_PRESETS);

export function isRuntimePreparePreset(entry: string): entry is RuntimePreparePreset {
  return RUNTIME_PREPARE_PRESET_SET.has(entry);
}

export type RuntimePrepareEntry = RuntimePreparePreset | string;

export interface WorkflowRuntimeConfig {
  prepare?: RuntimePrepareEntry[];
}

export interface ClaudeSandboxSettings {
  allowUnsandboxedCommands?: boolean;
  excludedCommands?: string[];
}

export interface ClaudePermissionsOptions {
  /** Claude に渡す permissions.deny の規則。 */
  deny?: string[];
  /** true のとき、~/.claude/settings.json の permissions.deny から Read( で始まる規則を取り込む。 */
  importUserReadDeny?: boolean;
}

export interface ClaudeSkillOptions {
  enabled?: boolean;
}

export interface ClaudeProviderOptions {
  baseUrl?: string;
  allowedTools?: string[];
  effort?: ClaudeEffort;
  skills?: ClaudeSkillOptions;
  sandbox?: ClaudeSandboxSettings;
  permissions?: ClaudePermissionsOptions;
  guards?: ProviderGuardOptions;
}

export interface ClaudeTerminalProviderOptions {
  backend?: 'tmux';
  guards?: ProviderGuardOptions;
  /** 旧設定。guards.callTimeoutMs が未指定の場合だけ無応答上限として使う。 */
  timeoutMs?: number;
  keepSession?: boolean;
  transcriptPollIntervalMs?: number;
}

export interface CopilotProviderOptions {
  effort?: CopilotEffort;
  guards?: ProviderGuardOptions;
}

export interface KiroProviderOptions {
  agent?: string;
  effort?: KiroEffort;
  /** kiro-cli `--mode` (V3 agent mode). An `--agent` selection overrides the mode. */
  mode?: KiroMode;
  /**
   * kiro-cli `--trust-workspace` (V3). Sent only when explicitly `true`
   * outside readonly mode: workspace `.kiro` agents/hooks/MCP then load
   * without a trust prompt — workspace-defined hooks and MCP stdio servers
   * execute without confirmation. A `true` grants the flag only when it comes
   * from user-managed configuration (the global `~/.takt/config.yaml` or an
   * env/CLI override): a `true` in project config, workflow step/persona
   * options, or promotion is ignored because shared repo files must not
   * self-grant trust, while `false` refuses from any layer. Unset also omits
   * the flag, and in readonly mode the flag is never sent. Omission controls
   * only the launch flag: a folder the user already trusted in Kiro CLI keeps
   * its persisted trust (stored outside the checkout) and may still load
   * `.kiro`.
   */
  trustWorkspace?: boolean;
  guards?: ProviderGuardOptions;
}

export interface CursorProviderOptions {
  guards?: ProviderGuardOptions;
}

export interface DevinProviderOptions {
  guards?: ProviderGuardOptions;
}

/** Configuration for the DeepSeek Harness TypeScript SDK. */
export type DeepSeekReasoningEffort = 'off' | 'low' | 'high' | 'max';

export interface DeepSeekHarnessGitPluginOption {
  id: string;
  source: string;
  ref?: string;
  config?: Record<string, unknown>;
}

export interface DeepSeekHarnessNpmPluginOption {
  source: string;
  id?: string;
  config?: Record<string, unknown>;
}

export type DeepSeekHarnessPluginOption = string
  | DeepSeekHarnessGitPluginOption
  | DeepSeekHarnessNpmPluginOption;

export interface DeepSeekHarnessProviderOptions {
  baseUrl?: string;
  maxTokens?: number;
  requestTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  reasoningEffort?: DeepSeekReasoningEffort;
  plugins?: DeepSeekHarnessPluginOption[];
}

/**
 * Pi SDK execution and resource-loading options. Bare npm sources try existing project and user
 * installs before temporary resolution; version-qualified npm and non-npm sources
 * are always temporary and explicit sources are never persisted to Pi settings.
 */
export interface PiProviderOptions {
  guards?: ProviderGuardOptions;
  extensions?: string[];
  thinkingLevel?: string;
  /**
   * How the TAKT runtime prompt is delivered to the Pi SDK.
   *
   * - `append` (default): the prompt is appended after Pi's own system prompt, which keeps Pi's
   *   built-in instructions (documentation pointers, tool guidance, skill catalog) intact.
   * - `replace`: the prompt replaces Pi's built-in system prompt (the previous behavior).
   */
  systemPromptMode?: 'append' | 'replace';
  noExtensions?: boolean;
  noSkills?: boolean;
  noPromptTemplates?: boolean;
  noThemes?: boolean;
  noContextFiles?: boolean;
}

export interface StepProviderOptions {
  codex?: CodexProviderOptions;
  opencode?: OpenCodeProviderOptions;
  claude?: ClaudeProviderOptions;
  claudeTerminal?: ClaudeTerminalProviderOptions;
  cursor?: CursorProviderOptions;
  copilot?: CopilotProviderOptions;
  kiro?: KiroProviderOptions;
  pi?: PiProviderOptions;
  deepseekHarness?: DeepSeekHarnessProviderOptions;
  devin?: DevinProviderOptions;
}

export type WorkflowStepKind = 'agent' | 'system' | 'workflow_call';
