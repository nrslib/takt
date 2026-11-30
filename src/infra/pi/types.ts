import type { PermissionMode } from '../../core/models/index.js';
import type { PiProviderOptions } from '../../core/models/workflow-provider-options.js';
import type { ProviderCallOptions, ProviderImageAttachment } from '../providers/types.js';
import type { InternalAgentIsolation, ProviderActivityCallback, StreamCallback } from '../../shared/types/provider.js';

/** Options for one Pi SDK session. */
export interface PiCallOptions {
  cwd: string;
  abortSignal?: AbortSignal;
  stopOnCompaction?: true;
  retainCompactedSession?: ProviderCallOptions['retainCompactedSession'];
  resumeCompactedSession?: true;
  sessionId?: string;
  model?: string;
  systemPrompt?: string;
  permissionMode?: PermissionMode;
  internalAgentIsolation?: InternalAgentIsolation;
  allowedTools?: string[];
  imageAttachments?: ProviderImageAttachment[];
  providerOptions?: PiProviderOptions;
  onStream?: StreamCallback;
  onActivity?: ProviderActivityCallback;
  childProcessEnv?: Readonly<Record<string, string>>;
}
