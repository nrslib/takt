/**
 * Type definitions for OpenCode SDK integration
 */

import type { AskUserQuestionHandler, PermissionHandler, SkillPermissionHandler } from '../../core/workflow/types.js';
import type { Language, OpenCodeGuardOptions, PermissionMode } from '../../core/models/index.js';
import type { ProviderActivityCallback, StreamCallback } from '../../shared/types/provider.js';
import { mapsToOpenCodeEditPermission } from './allowedTools.js';
import {
  normalizeOpenCodeExternalDirectories,
  openCodeExternalDirectoryPattern,
} from './external-directories.js';

/** OpenCode permission reply values */
export type OpenCodePermissionReply = 'once' | 'always' | 'reject';
export type OpenCodePermissionAction = 'ask' | 'allow' | 'deny';
export type OpenCodePermissionRule = {
  permission: string;
  pattern: string;
  action: OpenCodePermissionAction;
};

/** Map TAKT PermissionMode to OpenCode permission reply */
export function mapToOpenCodePermissionReply(mode: PermissionMode): OpenCodePermissionReply {
  const mapping: Record<PermissionMode, OpenCodePermissionReply> = {
    readonly: 'reject',
    edit: 'once',
    full: 'always',
  };
  return mapping[mode];
}

const OPEN_CODE_DOOM_LOOP_PERMISSION = 'doom_loop';

export function resolveOpenCodePermissionReply(
  mode: PermissionMode | undefined,
  permission?: string,
  allowedToolsRuleset?: readonly OpenCodePermissionRule[],
): OpenCodePermissionReply {
  if (permission === OPEN_CODE_DOOM_LOOP_PERMISSION) {
    return 'once';
  }

  if (!permission) {
    return 'reject';
  }

  if (allowedToolsRuleset !== undefined) {
    return isPermissionAllowedByRuleset(permission, allowedToolsRuleset)
      ? mapAllowedRulesetReply(mode)
      : 'reject';
  }

  if (!isOpenCodePermissionKey(permission)) {
    return 'reject';
  }

  return mode ? mapToOpenCodePermissionReply(mode) : 'once';
}

function mapAllowedRulesetReply(mode: PermissionMode | undefined): OpenCodePermissionReply {
  return mode === 'full' ? 'always' : 'once';
}

function isPermissionAllowedByRuleset(
  permission: string | undefined,
  ruleset: readonly OpenCodePermissionRule[],
): boolean {
  if (!permission) {
    return false;
  }

  return ruleset.some((rule) => (
    rule.action === 'allow'
    && (rule.permission === permission || rule.permission === '*'
      || (rule.permission.endsWith('_*') && permission.startsWith(rule.permission.slice(0, -1))))
  ));
}

const OPEN_CODE_PERMISSION_KEYS = [
  'read',
  'glob',
  'grep',
  'edit',
  'write',
  'bash',
  'task',
  'todowrite',
  'websearch',
  'webfetch',
  'question',
] as const;

export type OpenCodePermissionKey = typeof OPEN_CODE_PERMISSION_KEYS[number];

export type OpenCodePermissionMap = Record<OpenCodePermissionKey, OpenCodePermissionAction>;

function buildPermissionMap(mode?: PermissionMode): OpenCodePermissionMap {
  const allDeny: OpenCodePermissionMap = {
    read: 'deny',
    glob: 'deny',
    grep: 'deny',
    edit: 'deny',
    write: 'deny',
    bash: 'deny',
    task: 'deny',
    todowrite: 'deny',
    websearch: 'deny',
    webfetch: 'deny',
    question: 'deny',
  };

  if (mode === 'readonly') {
    return {
      ...allDeny,
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
    };
  }

  if (mode === 'full') {
    return {
      ...allDeny,
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      edit: 'allow',
      write: 'allow',
      bash: 'allow',
      task: 'allow',
      todowrite: 'allow',
      websearch: 'allow',
      webfetch: 'allow',
      question: 'allow',
    };
  }

  if (mode === 'edit') {
    return {
      ...allDeny,
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      edit: 'allow',
      write: 'allow',
      bash: 'allow',
      task: 'allow',
      todowrite: 'allow',
      websearch: 'allow',
      webfetch: 'allow',
      question: 'deny',
    };
  }

  return {
    ...allDeny,
    read: 'ask',
    glob: 'ask',
    grep: 'ask',
    edit: 'ask',
    write: 'ask',
    bash: 'ask',
    task: 'ask',
    todowrite: 'ask',
    websearch: 'ask',
    webfetch: 'ask',
    question: 'deny',
  };
}

function applyNetworkAccessOverride(
  map: OpenCodePermissionMap,
  networkAccess?: boolean,
): OpenCodePermissionMap {
  if (networkAccess === undefined) {
    return map;
  }

  const action: OpenCodePermissionAction = networkAccess ? 'allow' : 'deny';
  return {
    ...map,
    webfetch: action,
    websearch: action,
  };
}

export function buildOpenCodePermissionRuleset(
  mode?: PermissionMode,
  networkAccess?: boolean,
  allowedTools?: OpenCodeAllowedTools,
  allowedMcpTools?: readonly string[],
): OpenCodePermissionRule[] {
  if (allowedTools !== undefined) {
    return buildOpenCodeAllowedToolsRuleset(mode, networkAccess, allowedTools, allowedMcpTools);
  }

  if (mode === 'full' && networkAccess === undefined) {
    return [{ permission: '*', pattern: '*', action: 'allow' }];
  }

  const permissionMap = applyNetworkAccessOverride(buildPermissionMap(mode), networkAccess);
  return OPEN_CODE_PERMISSION_KEYS.map((permission) => ({
    permission,
    pattern: '**',
    action: permissionMap[permission],
  }));
}

export type OpenCodeAllowedTools = readonly string[];

/**
 * Build the permission ruleset used at session creation.
 *
 * A session-scoped `deny` can never be escalated later (verified against a
 * live OpenCode server: neither agent-level `allow` nor a new ruleset can
 * override it), while TAKT reuses one session across step phases and the
 * report phase needs file writes on read-only steps. Therefore `edit`/`write`
 * denies are lifted to `allow` at session scope (`ask` rules stay: the
 * permission auto-reply already approves them per phase) and the per-phase
 * restriction is enforced by the explicit per-prompt tools map instead
 * (see buildOpenCodePromptTools).
 *
 * Without workspace access, `external_directory` is denied except for TAKT
 * context directories. With workspace access, requests are checked against
 * literal workspace and context roots and approved once, never persisted as
 * wildcard grants. OpenCode materializes each prompt's tools map into session
 * permissions, replacing these initial rules. The server config in
 * `server-pool.ts` retains the same external policy across that rewrite;
 * the initial rules also protect the window before the first prompt.
 */
export function buildOpenCodeSessionPermission(
  mode?: PermissionMode,
  networkAccess?: boolean,
  allowedTools?: OpenCodeAllowedTools,
  allowedMcpTools?: readonly string[],
  strictToolAllowlist?: OpenCodeAllowedTools,
  externalDirectoryAllowlist?: readonly string[],
  workspaceDirectories?: readonly string[],
  readonlyDirectories?: readonly string[],
): OpenCodePermissionRule[] {
  const externalDirectoryRules = buildExternalDirectorySessionRules(externalDirectoryAllowlist, workspaceDirectories, readonlyDirectories);
  const readonlyDirectoryRules = normalizeOpenCodeExternalDirectories(readonlyDirectories).flatMap((directory) => (
    (['edit', 'write'] as const).map((permission) => ({
      permission,
      pattern: openCodeExternalDirectoryPattern(directory),
      action: 'deny' as const,
    }))
  ));
  if (strictToolAllowlist !== undefined) {
    return [
      ...buildOpenCodePermissionRuleset(mode, networkAccess, allowedTools, allowedMcpTools),
      ...externalDirectoryRules,
      ...readonlyDirectoryRules,
    ];
  }
  const rules = buildOpenCodePermissionRuleset(mode, networkAccess, allowedTools, allowedMcpTools)
    .map((rule) => (
      (rule.permission === 'edit' || rule.permission === 'write') && rule.action === 'deny'
        ? { ...rule, action: 'allow' as const }
        : rule
    ));
  for (const permission of ['edit', 'write'] as const) {
    if (!rules.some((rule) => rule.permission === permission)) {
      rules.push({ permission, pattern: '*', action: 'allow' });
    }
  }
  rules.push(...externalDirectoryRules);
  rules.push(...readonlyDirectoryRules);
  return rules;
}

function buildExternalDirectorySessionRules(
  directories: readonly string[] | undefined,
  workspaceDirectories: readonly string[] | undefined,
  readonlyDirectories: readonly string[] | undefined,
): OpenCodePermissionRule[] {
  const normalized = normalizeOpenCodeExternalDirectories(directories);
  const readonly = normalizeOpenCodeExternalDirectories(readonlyDirectories);
  if (workspaceDirectories !== undefined) return [{ permission: 'external_directory', pattern: '*', action: 'ask' }];
  return [
    { permission: 'external_directory', pattern: '*', action: 'deny' },
    ...[...new Set([...normalized, ...readonly])].map((directory) => ({
      permission: 'external_directory',
      pattern: openCodeExternalDirectoryPattern(directory),
      action: 'allow' as const,
    })),
  ];
}

/**
 * OpenCode tool ids grouped by the permission that governs them.
 * `task` is intentionally absent: TAKT disables subagent spawning at the
 * agent level and never re-enables it per prompt. `skill` loads skill files
 * (read-shaped), so it follows the read permission.
 *
 * バージョン差への頑健性（opencode 1.17.18 実測）: 'list' / 'patch' /
 * 'todoread' は 1.17.18 の tool registry に存在しない（'ls' への改名でもなく
 * 削除。プローブで tools 配列を実測: 既定有効集合は bash, edit, glob, grep,
 * question, read, skill, todowrite, webfetch, write）。未知 ID を per-prompt
 * tools マップで送ってもサーバは黙って無視する（実測で無害）一方、マップは
 * 全ツールを明示制御する full-coverage 契約なので、これらの ID が実在する
 * 旧バージョンでのフェーズ制限リークを防ぐため**送信は継続**する。ただし
 * モデルへ提示する「有効ツール一覧」（unavailable-tool recovery の前置文）には
 * 載せない — OPEN_CODE_WIRE_ONLY_TOOL_IDS を参照。
 */
const OPEN_CODE_TOOL_IDS_BY_PERMISSION: Record<Exclude<OpenCodePermissionKey, 'task'>, readonly string[]> = {
  read: ['read', 'list', 'skill'],
  glob: ['glob'],
  grep: ['grep'],
  // 'apply_patch' は 1.17.18 の registry に実在する（tool.ids で実測）。
  // edit 権限で明示制御し、report フェーズ等での漏れを防ぐ。
  edit: ['edit', 'write', 'patch', 'apply_patch'],
  write: ['write'],
  bash: ['bash'],
  todowrite: ['todowrite', 'todoread'],
  websearch: ['websearch'],
  webfetch: ['webfetch'],
  question: ['question'],
};

/**
 * ワイヤ（per-prompt tools マップ）でのみ送る ID。現行 opencode（1.17.18 の
 * `/experimental/tool/ids` で実測: invalid, question, bash, read, glob, grep,
 * edit, write, task, webfetch, todowrite, websearch, skill, apply_patch）の
 * registry に存在せず、モデルからは呼べない。旧バージョン互換の制御のため
 * だけに送り続けるが、モデル向けの有効ツール一覧には決して載せない
 * （v3-r4: recovery 前置文が 'list' を「利用可能」と誤誘導し、fresh session
 * 後も同名再発 → 確定失敗した死因の再発防止）。
 *
 * 'list' の扱い: TAKT の list 互換シム（plugins/list-tool.ts）が登録された
 * サーバでは 'list' は実ツールになり、写像 read → list:true がそのまま可視性
 * 制御として機能する（read 無効フェーズでは非表示）。シムの登録は起動時の
 * registry プローブで upstream 衝突を排除した場合のみ（client.ts の
 * shouldRegisterListToolShim）。シム無効時もワイヤ送信は継続する（無害・
 * 旧バージョン互換）。
 */
export const OPEN_CODE_WIRE_ONLY_TOOL_IDS: readonly string[] = Object.freeze(['list', 'patch', 'todoread']);

/** 全プロンプトで明示するツール ID の完全集合（固着リーク防止の契約） */
export const OPEN_CODE_MANAGED_TOOL_IDS = Object.freeze([
  'task',
  ...new Set(Object.values(OPEN_CODE_TOOL_IDS_BY_PERMISSION).flat()),
]);

/**
 * Build the explicit per-prompt tools map that enforces the current phase's
 * tool restriction on a shared session.
 *
 * The map is sent with every prompt and always covers the full managed tool
 * set: OpenCode persists the last explicit map on the session, so omitting a
 * key would silently leak the previous phase's restriction into the next one
 * (verified against a live OpenCode server).
 */
export function buildOpenCodePromptTools(
  mode?: PermissionMode,
  networkAccess?: boolean,
  allowedTools?: OpenCodeAllowedTools,
  allowedMcpTools?: readonly string[],
  strictToolAllowlist?: OpenCodeAllowedTools,
  readonlyDirectories?: readonly string[],
  workspaceDirectories?: readonly string[],
): Record<string, boolean> {
  const enabledPermissions = new Set<string>();
  if (allowedTools !== undefined) {
    for (const permission of resolveOpenCodeAllowedPermissions(
      mode,
      networkAccess,
      allowedTools,
      allowedMcpTools,
    )) {
      enabledPermissions.add(permission);
    }
  } else {
    const permissionMap = applyNetworkAccessOverride(buildPermissionMap(mode), networkAccess);
    for (const [permission, action] of Object.entries(permissionMap)) {
      if (action !== 'deny') {
        enabledPermissions.add(permission);
      }
    }
  }
  for (const permission of allowedMcpTools ?? []) {
    enabledPermissions.add(permission);
  }

  const tools: Record<string, boolean> = { ...(strictToolAllowlist === undefined ? {} : { '*': false }), task: false };
  for (const [permission, toolIds] of Object.entries(OPEN_CODE_TOOL_IDS_BY_PERMISSION)) {
    for (const toolId of toolIds) {
      tools[toolId] = (tools[toolId] ?? false) || enabledPermissions.has(
        strictToolAllowlist === undefined ? permission : toolId,
      );
    }
  }
  for (const permission of allowedMcpTools ?? []) {
    tools[permission] = enabledPermissions.has(permission);
  }
  if ((readonlyDirectories?.length ?? 0) > 0 || workspaceDirectories !== undefined) tools.bash = false;
  return tools;
}

function buildOpenCodeAllowedToolsRuleset(
  mode: PermissionMode | undefined,
  networkAccess: boolean | undefined,
  allowedTools: OpenCodeAllowedTools,
  allowedMcpTools: readonly string[] | undefined,
): OpenCodePermissionRule[] {
  const mcpRules = (allowedMcpTools ?? [])
    .filter((permission) => permission.length > 0)
    .map((permission) => ({ permission, pattern: '*', action: 'allow' as const }));

  if (allowedTools.length === 0 && mcpRules.length === 0) {
    return [{ permission: '*', pattern: '*', action: 'deny' }];
  }

  const uniqueAllowed = resolveOpenCodeAllowedPermissions(mode, networkAccess, allowedTools);

  return [
    { permission: '*', pattern: '*', action: 'deny' },
    ...uniqueAllowed.map((permission) => ({ permission, pattern: '*', action: 'allow' as const })),
    ...mcpRules,
  ];
}

export function resolveOpenCodeAllowedPermissions(
  mode: PermissionMode | undefined,
  networkAccess: boolean | undefined,
  allowedTools: OpenCodeAllowedTools,
  allowedMcpTools: readonly string[] = [],
): string[] {
  const allowed = allowedTools
    .map(toOpenCodeAllowedPermission)
    .filter((permission): permission is string => (
      permission !== null
      && isOpenCodePermissionKey(permission)
      && (permission !== 'edit' || isAllowedByPermissionMode(permission, mode))
      && (networkAccess !== false || !isOpenCodeWebPermission(permission))
    ));
  return Array.from(new Set([...allowed, ...allowedMcpTools]));
}

function isOpenCodeWebPermission(permission: string): boolean {
  return permission === 'websearch' || permission === 'webfetch';
}

function isAllowedByPermissionMode(permission: string, mode: PermissionMode | undefined): boolean {
  if (!isOpenCodePermissionKey(permission)) {
    return false;
  }

  if (mode === undefined || mode === 'full') {
    return true;
  }

  const permissionMap = buildPermissionMap(mode);
  return permissionMap[permission] === 'allow';
}

function isOpenCodePermissionKey(permission: string): permission is OpenCodePermissionKey {
  return (OPEN_CODE_PERMISSION_KEYS as readonly string[]).includes(permission);
}

function toOpenCodeAllowedPermission(tool: string): string | null {
  const trimmed = tool.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.includes('*')) {
    throw new Error(`OpenCode allowedTools does not accept wildcard permission: ${trimmed}`);
  }
  if (mapsToOpenCodeEditPermission(trimmed)) {
    return 'edit';
  }

  switch (trimmed.toLowerCase()) {
    case 'read':
      return 'read';
    case 'glob':
      return 'glob';
    case 'grep':
      return 'grep';
    case 'bash':
      return 'bash';
    case 'task':
      return 'task';
    case 'todowrite':
    case 'todo_write':
      return 'todowrite';
    case 'websearch':
      return 'websearch';
    case 'webfetch':
      return 'webfetch';
    case 'question':
      return 'question';
    default:
      return trimmed;
  }
}

/** Options for calling OpenCode */
export interface OpenCodeCallOptions {
  callerManagedSession?: true;
  cwd: string;
  /** Exact TAKT-owned context directories approved for external reads. */
  externalDirectoryAllowlist?: readonly string[];
  /** User-configured external directories with read-only access. */
  readonlyDirectories?: readonly string[];
  workspaceAccess?: import('../providers/types.js').OpenCodeWorkspaceAccess;
  abortSignal?: AbortSignal;
  sessionId?: string;
  model?: string;
  contextWindow?: number;
  /** Workflow-only permission to resolve an omitted model through OpenCode. */
  allowDefaultModel?: boolean;
  systemPrompt?: string;
  /** Resolved OpenCode tool allowlist from provider_options.opencode.allowed_tools. */
  allowedTools?: OpenCodeAllowedTools;
  strictToolAllowlist?: OpenCodeAllowedTools;
  /** Trusted task-state MCP tools in OpenCode's normalized permission names. */
  allowedMcpTools?: readonly string[];
  /** Conversation-approved MCP server names as assigned (every tool of each server is allowed). */
  allowedMcpServers?: readonly string[];
  permissionMode?: PermissionMode;
  internalAgentIsolation?: import('../../shared/types/provider.js').InternalAgentIsolation;
  allowReadonlyFileRead?: boolean;
  networkAccess?: boolean;
  variant?: string;
  /** Guard feature switches from provider_options.opencode.guards. */
  guards?: OpenCodeGuardOptions;
  /** Resolved step setting, also used to identify the shared server. */
  skillsEnabled?: boolean;
  /** Per-call restriction for reports and internal structured execution. */
  disableSkills?: boolean;
  onStream?: StreamCallback;
  onActivity?: ProviderActivityCallback;
  onAskUserQuestion?: AskUserQuestionHandler;
  onPermissionRequest?: PermissionHandler;
  onSkillPermissionRequest?: SkillPermissionHandler;
  opencodeApiKey?: string;
  interactionTimeoutMs?: number;
  childProcessEnv?: Readonly<Record<string, string>>;
  /** JSON schema: native format on v1; prompt/extraction for strict calls and v2. */
  outputSchema?: Record<string, unknown>;
  language?: Language;
  /** Provider-prepared MCP material (issue #1137). */
  preparedMcp?: import('../providers/mcp/types.js').PreparedProviderMcp;
}

export interface OpenCodeCompactSessionOptions {
  cwd: string;
  sessionId: string;
  /** Exact TAKT-owned context directories approved for external reads. */
  externalDirectoryAllowlist?: readonly string[];
  model?: string;
  /** Workflow-only permission to use the model stored on the OpenCode session. */
  allowDefaultModel?: boolean;
  abortSignal?: AbortSignal;
  opencodeApiKey?: string;
  childProcessEnv?: Readonly<Record<string, string>>;
  skillsEnabled?: boolean;
}
