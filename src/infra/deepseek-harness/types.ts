import type { AgentResponse } from '../../core/models/index.js';
import type { DeepSeekHarnessProviderOptions } from '../../core/models/workflow-types.js';
import type { StreamCallback } from '../../shared/types/provider.js';

import type { SessionDispatchGuard } from '../../shared/types/session-dispatch.js';
export type DeepSeekPermissionPreset = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface DeepSeekHarnessCallOptions {
  cwd: string;
  systemPrompt?: string;
  permissionMode?: DeepSeekPermissionPreset;
  executionPhase?: 1 | 2 | 3;
  denyUserQuestions?: boolean;
  abortSignal?: AbortSignal;
  sessionId?: string;
  sessionDispatchGuard?: SessionDispatchGuard;
  model?: string;
  providerOptions?: DeepSeekHarnessProviderOptions;
  onStream?: StreamCallback;
  childProcessEnv?: Readonly<Record<string, string>>;
}

export type DeepSeekHarnessCall = (
  agentType: string,
  prompt: string,
  options: DeepSeekHarnessCallOptions,
) => Promise<AgentResponse>;
