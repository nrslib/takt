/**
 * Type definitions for Codex SDK integration
 */

import type { PermissionMode } from '../../core/models/index.js';
import type { CodexPermissionControl } from '../../core/models/workflow-types.js';
import type { ProviderImageAttachment } from '../providers/types.js';
import type { ProviderActivityCallback, StreamCallback } from '../../shared/types/provider.js';
import type { InternalAgentIsolation } from '../../shared/types/provider.js';
import type { SessionDispatchGuard } from '../../shared/types/session-dispatch.js';

/** Codex sandbox mode values */
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/** Map TAKT PermissionMode to Codex sandbox mode */
export function mapToCodexSandboxMode(mode: PermissionMode): CodexSandboxMode {
  const mapping: Record<PermissionMode, CodexSandboxMode> = {
    readonly: 'read-only',
    edit: 'workspace-write',
    full: 'danger-full-access',
  };
  return mapping[mode];
}

/** Options for calling Codex */
export interface CodexCallOptions {
  sessionDispatchGuard?: SessionDispatchGuard;
  executionPhase?: 1 | 2 | 3;
  cwd: string;
  callerManagedSession?: true;
  stopOnCompaction?: true;
  internalAgentIsolation?: InternalAgentIsolation;
  abortSignal?: AbortSignal;
  sessionId?: string;
  model?: string;
  contextWindow?: number;
  reasoningEffort?: string;
  fastMode?: boolean;
  systemPrompt?: string;
  /** Permission mode for the TAKT-controlled sandbox */
  permissionMode?: PermissionMode;
  aiReviewPermissions?: boolean;
  edit?: boolean;
  /** Select whether TAKT or Codex controls permissions. */
  permissionControl?: CodexPermissionControl;
  /** Name of the Codex config profile selected by the caller. */
  configProfile?: string;
  /** Base permission profile that Phase 2 and strict-readonly calls inherit from. */
  readonlyPermissionBase?: string;
  /** Enable network access for the TAKT-controlled sandbox */
  networkAccess?: boolean;
  /** Enable streaming mode with callback (best-effort) */
  onStream?: StreamCallback;
  /** Notify the workflow inactivity deadline immediately before each provider attempt. */
  onActivity?: ProviderActivityCallback;
  /** OpenAI API key (bypasses CLI auth) */
  openaiApiKey?: string;
  /** OpenAI-compatible API base URL */
  baseUrl?: string;
  /** Ambient Codex Skill scopes inherited by this call */
  skills?: {
    repo: boolean;
    user: boolean;
  };
  /** Override path to external Codex CLI binary (bypasses SDK vendored binary) */
  codexPathOverride?: string;
  /** JSON Schema for structured output */
  outputSchema?: Record<string, unknown>;
  imageAttachments?: ProviderImageAttachment[];
  /** Directory for full oversized failure text, written as private 0600 files; omission disables persistence. */
  failureDir?: string;
  childProcessEnv?: Readonly<Record<string, string>>;
  /** Provider-prepared MCP material (issue #1137). */
  preparedMcp?: import('../providers/mcp/types.js').PreparedProviderMcp;
  /** Isolate side effects to the TAKT-prepared MCP servers. */
  mcpOnlySideEffects?: boolean;
}

export const CODEX_CONFIG_PROFILE_ENV = 'TAKT_CODEX_CONFIG_PROFILE';

// Enumerable symbols survive the SDK's Object.assign environment copy without
// occupying a user-controlled environment variable name.
export const CODEX_SPAWN_OPTIONS = Symbol('codexSpawnOptions');
export type CodexSpawnEnvironment = Record<string, string> & {
  [CODEX_SPAWN_OPTIONS]?: {
    configProfile?: string;
    execArgs: readonly string[];
    preserveConfigProfileEnv: boolean;
  };
};
