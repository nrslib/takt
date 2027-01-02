/**
 * Type definitions for Cursor Agent CLI integration
 */

import type { PermissionMode } from '../../core/models/index.js';
import type { ProviderActivityCallback, StreamCallback } from '../../shared/types/provider.js';

/** Options for calling Cursor Agent CLI */
import type { SessionDispatchGuard } from '../../shared/types/session-dispatch.js';

export interface CursorCallOptions {
  cwd: string;
  callerManagedMcp?: true;
  abortSignal?: AbortSignal;
  sessionId?: string;
  sessionDispatchGuard?: SessionDispatchGuard;
  model?: string;
  systemPrompt?: string;
  permissionMode?: PermissionMode;
  onStream?: StreamCallback;
  onActivity?: ProviderActivityCallback;
  cursorApiKey?: string;
  /** Custom path to cursor-agent executable */
  cursorCliPath?: string;
  childProcessEnv?: Readonly<Record<string, string>>;
  /** Provider-prepared MCP material (issue #1137). */
  preparedMcp?: import('../providers/mcp/types.js').PreparedProviderMcp;
}
