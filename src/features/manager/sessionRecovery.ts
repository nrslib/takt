import type { ProviderAgent, ProviderCallOptions } from '../../infra/providers/types.js';
import { createAgentFailureError, isAgentFailureError } from '../../shared/types/agent-failure.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { withToolActivityCall } from '../../shared/tool-activity/stream.js';
import { getAgentOutputContext, preserveAgentOutput } from '../../shared/utils/agent-output.js';

export async function callWithManagerSessionRecovery(
  agent: ProviderAgent,
  prompts: { resume: string; fresh: string },
  options: ProviderCallOptions,
  invalidateSession: (() => Promise<void>) | undefined,
  beforeRetry?: () => void,
  allowRetry = true,
) {
  let sessionId = options.sessionId;
  let usedTools = false;
  let recoveryReason: string | undefined;
  const call = async (prompt: string) => {
    options.abortSignal?.throwIfAborted();
    const response = await agent.call(prompt, {
      ...options, sessionId,
      onStream: withToolActivityCall((event) => {
        if (event.type === 'tool_use' || event.type === 'tool_result' || event.type === 'tool_output') usedTools = true;
        options.onStream?.(event);
      }),
    });
    if (response.status !== 'done') {
      recoveryReason = getAgentOutputContext(response).original.error;
      const message = response.error ?? 'Manager provider failed';
      if (response.failureCategory !== undefined) throw createAgentFailureError(response.failureCategory, message);
      throw new Error(message);
    }
    return preserveAgentOutput(response, { ...response, sessionId: response.sessionId ?? sessionId });
  };
  try {
    return await call(sessionId === undefined ? prompts.fresh : prompts.resume);
  } catch (error) {
    if (!allowRetry) throw error;
    const rejectedResume = sessionId !== undefined && isAgentFailureError(error)
      && error.failureCategory === 'session_continuation_unsupported';
    if (rejectedResume) {
      sessionId = undefined;
      await invalidateSession?.();
    }
    if (usedTools || options.abortSignal?.aborted
      || (!rejectedResume && !/prompt is too long/i.test(recoveryReason ?? getErrorMessage(error)))) throw error;
    sessionId = undefined;
    if (!rejectedResume) await invalidateSession?.();
    // Both recovery causes share this single retry; tool side effects are never replayed.
    beforeRetry?.();
    return call(prompts.fresh);
  }
}
