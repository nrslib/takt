import type { AgentResponse } from '../../core/models/index.js';
import type { AskUserQuestionHandler } from '../../core/workflow/types.js';
import type { DeepSeekHarnessProviderOptions } from '../../core/models/workflow-types.js';
import type { StreamCallback } from '../../shared/types/provider.js';

export interface DeepSeekHarnessCallOptions {
  cwd: string;
  systemPrompt?: string;
  permissionMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  executionPhase?: 1 | 2 | 3;
  onUserQuestion?: AskUserQuestionHandler;
  abortSignal?: AbortSignal;
  sessionId?: string;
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
