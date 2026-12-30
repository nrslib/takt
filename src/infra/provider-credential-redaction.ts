import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentResponse } from '../core/models/index.js';
import type { StreamCallback, StreamEvent } from '../shared/types/provider.js';
import { createAgentFailureError, isAgentFailureError } from '../shared/types/agent-failure.js';
import { getExecutionSecrets, redactExecutionSecrets, withExecutionSecrets } from '../shared/utils/execution-secrets.js';

export function redactStreamDiagnostic(event: StreamEvent): StreamEvent {
  switch (event.type) {
    case 'error':
      return { ...event, data: {
        ...event.data,
        message: redactExecutionSecrets(event.data.message),
        ...(event.data.raw === undefined ? {} : { raw: redactExecutionSecrets(event.data.raw) }),
      } };
    case 'assistant_error':
      return { ...event, data: { ...event.data, error: redactExecutionSecrets(event.data.error) } };
    case 'tool_result':
      return event.data.isError
        ? { ...event, data: { ...event.data, content: redactExecutionSecrets(event.data.content) } }
        : event;
    case 'result': {
      if (event.data.success || event.data.error === undefined) return event;
      const error = redactExecutionSecrets(event.data.error);
      return { ...event, data: {
        ...event.data,
        error,
        result: event.data.result === event.data.error ? error : event.data.result,
      } };
    }
    default:
      return event;
  }
}

/** Scope credentials to provider diagnostics and dispatch events in the caller's context. */
export function withProviderCredentialRedaction<Options extends { onStream?: StreamCallback }>(
  credentials: readonly (string | undefined)[],
  options: Options,
  invoke: (callOptions: Options) => Promise<AgentResponse>,
): Promise<AgentResponse> {
  const onStream = options.onStream === undefined ? undefined : AsyncLocalStorage.bind(options.onStream);
  return withExecutionSecrets(credentials, async () => {
    if (getExecutionSecrets().length === 0) return invoke(options);
    let response: AgentResponse;
    try {
      response = await invoke(onStream === undefined ? options : {
        ...options,
        onStream: (event) => onStream(redactStreamDiagnostic(event)),
      });
    } catch (error) {
      if (isAgentFailureError(error)) {
        const reason = redactExecutionSecrets(error.reason);
        if (reason === error.reason) throw error;
        throw createAgentFailureError(error.failureCategory, reason);
      }
      const detail = error instanceof Error ? error.message : String(error);
      const message = redactExecutionSecrets(detail);
      if (message === detail) throw error;
      throw Object.assign(new Error(message), { name: error instanceof Error ? error.name : 'Error' });
    }
    if (response.status === 'done') return response;
    const { error, rateLimitInfo } = response;
    const safeError = error === undefined ? undefined : redactExecutionSecrets(error);
    const resetAtRaw = rateLimitInfo?.resetAtRaw;
    const safeResetAtRaw = resetAtRaw === undefined ? undefined : redactExecutionSecrets(resetAtRaw);
    if (safeError === error && safeResetAtRaw === resetAtRaw) return response;
    return {
      ...response,
      ...(safeError === error ? {} : {
        error: safeError,
        content: response.content === error && safeError !== undefined ? safeError : response.content,
      }),
      ...(safeResetAtRaw === resetAtRaw || rateLimitInfo === undefined ? {} : {
        rateLimitInfo: { ...rateLimitInfo, resetAtRaw: safeResetAtRaw },
      }),
    };
  });
}
