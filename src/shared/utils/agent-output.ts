/** Original provider output is available to validation without becoming part of the public response. */
interface AgentOutput {
  readonly content: string;
  readonly error?: string;
  readonly structuredOutput?: Record<string, unknown>;
  readonly rejectedStructuredOutput?: Record<string, unknown>;
}

type OutputContext = { readonly original: AgentOutput; readonly secrets: readonly string[] };
const contexts = new WeakMap<AgentOutput, OutputContext>();

export function preserveAgentOutput<T extends AgentOutput>(
  original: AgentOutput, response: T, secrets?: readonly string[],
): T {
  const context = contexts.get(original);
  if (secrets !== undefined) {
    contexts.set(response, { original: context?.original ?? original, secrets });
  } else if (context !== undefined) {
    contexts.set(response, context);
  }
  return response;
}

export function getAgentOutputContext(response: AgentOutput): OutputContext {
  return contexts.get(response) ?? { original: response, secrets: [] };
}
