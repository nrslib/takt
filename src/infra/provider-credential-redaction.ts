import type { AgentResponse } from '../core/models/index.js';
import type { StreamCallback, StreamEvent } from '../shared/types/provider.js';
import { getExecutionSecrets, redactExecutionSecrets, redactExecutionValue, withExecutionSecrets } from '../shared/utils/execution-secrets.js';
import { preserveAgentOutput } from '../shared/utils/agent-output.js';

const originalStreamEvents = new WeakMap<StreamEvent['data'], StreamEvent>();

export function originalProviderStreamEvent(event: StreamEvent): StreamEvent {
  return originalStreamEvents.get(event.data) ?? event;
}

const outputFields = {
  text: ['text'],
  thinking: ['thinking'],
  tool_result: ['content'],
  tool_output: ['output', 'preview'],
  result: ['result', 'partialOutput', 'error'],
  assistant_error: ['error'],
  error: ['message', 'raw'],
} as const;

function redactStreamOutput(event: StreamEvent): StreamEvent {
  if (event.type === 'tool_use') return { ...event, data: { ...event.data, input: redactExecutionValue(event.data.input) } };
  if (!Object.hasOwn(outputFields, event.type)) return event;
  const fields = outputFields[event.type as keyof typeof outputFields];
  const data: Record<string, unknown> = { ...event.data };
  for (const field of fields) {
    const value = data[field];
    if (typeof value === 'string') data[field] = redactExecutionSecrets(value);
  }
  return { ...event, data } as StreamEvent;
}

/** Sanitize provider output while preserving session IDs, event types and response metadata. */
export function withProviderCredentialRedaction<Options extends { onStream?: StreamCallback }>(
  credentials: readonly (string | undefined)[],
  options: Options,
  invoke: (callOptions: Options) => Promise<AgentResponse>,
): Promise<AgentResponse> {
  return withExecutionSecrets(credentials, async () => {
    const secrets = getExecutionSecrets();
    if (secrets.length === 0) return invoke(options);
    const onStream = options.onStream;
    const response = await invoke(onStream === undefined ? options : {
      ...options,
      onStream: (event) => {
        const safe = redactStreamOutput(event);
        if (safe !== event) originalStreamEvents.set(safe.data, originalProviderStreamEvent(event));
        onStream(safe);
      },
    });
    return preserveAgentOutput(response, {
      ...response,
      content: redactExecutionSecrets(response.content),
      ...(response.error === undefined ? {} : { error: redactExecutionSecrets(response.error) }),
      ...(response.partialOutput === undefined ? {} : { partialOutput: redactExecutionSecrets(response.partialOutput) }),
      ...(response.status === 'done' || response.structuredOutput === undefined
        ? {}
        : { structuredOutput: redactExecutionValue(response.structuredOutput) }),
      ...(response.rejectedStructuredOutput === undefined ? {} : { rejectedStructuredOutput: redactExecutionValue(response.rejectedStructuredOutput) }),
    }, secrets);
  });
}
