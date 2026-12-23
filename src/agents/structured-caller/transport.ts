import type { AgentResponse, Language, PermissionMode } from '../../core/models/types.js';
import type { StepProviderOptions } from '../../core/models/workflow-types.js';
import { validateStructuredOutputAgainstSchema } from '../../core/workflow/engine/structured-output-schema-validator.js';
import { resolveAllowedToolsForProvider } from '../../core/workflow/engine/engine-provider-options.js';
import {
  providerSupportsAllowedTools,
  providerSupportsPermissionControls,
  providerSupportsStructuredOutput,
} from '../../infra/providers/provider-capabilities.js';
import { buildStructuredJsonSchemaInstruction } from '../../shared/prompts/index.js';
import {
  AGENT_FAILURE_CATEGORIES,
  AgentFailureError,
  createAgentResponseFailureError,
  type AgentFailureResponseLike,
} from '../../shared/types/agent-failure.js';
import type { ProviderType } from '../../shared/types/provider.js';
import type { RunAgentOptions } from '../runner.js';
import { executeAgent } from '../agent-usecases.js';
import { parseStructuredOutputObject } from './shared.js';
import { getAgentOutputContext, preserveAgentOutput } from '../../shared/utils/agent-output.js';
import { redactExecutionSecrets, redactExecutionValue, withExecutionSecrets } from '../../shared/utils/execution-secrets.js';

export type StructuredAgentControlSource = 'explicit' | 'synthetic';

export interface StructuredAgentResolution {
  readonly provider: ProviderType;
  readonly model?: string;
  readonly allowDefaultModel?: boolean;
  readonly providerOptions?: StepProviderOptions;
  readonly permissionMode?: PermissionMode;
  /** Omitted means an explicit caller constraint; synthetic defaults are marked explicitly. */
  readonly permissionModeSource?: StructuredAgentControlSource;
}

export interface StructuredAgentCallOptions {
  readonly name: string;
  readonly cwd: string;
  readonly projectCwd?: string;
  readonly persona?: string;
  readonly personaPath?: string;
  readonly workflowBundleResourceRoot?: string;
  readonly systemPrompt?: string;
  readonly resolution: StructuredAgentResolution;
  readonly maxTurns?: number;
  readonly language?: Language;
  readonly abortSignal?: AbortSignal;
  readonly sessionId?: string;
  readonly executionPhase?: RunAgentOptions['executionPhase'];
  readonly edit?: RunAgentOptions['edit'];
  readonly childProcessEnv?: Readonly<Record<string, string>>;
  readonly failureDir?: RunAgentOptions['failureDir'];
  readonly onStream?: RunAgentOptions['onStream'];
  readonly onActivity?: RunAgentOptions['onActivity'];
  readonly onPromptResolved?: RunAgentOptions['onPromptResolved'];
  readonly onDispatch?: RunAgentOptions['onDispatch'];
  readonly workflowMeta?: RunAgentOptions['workflowMeta'];
  readonly allowedTools?: RunAgentOptions['allowedTools'];
  /** Omitted means explicit caller tools; synthetic defaults are marked explicitly. */
  readonly allowedToolsSource?: StructuredAgentControlSource;
  readonly mcpServers?: RunAgentOptions['mcpServers'];
  readonly mcpAssignment?: RunAgentOptions['mcpAssignment'];
  readonly mcpServerIdentity?: RunAgentOptions['mcpServerIdentity'];
  readonly openCodeExternalDirectories?: RunAgentOptions['openCodeExternalDirectories'];
  readonly outputSchema?: RunAgentOptions['outputSchema'];
}

export interface StructuredAgentResponse<T extends Record<string, unknown>> extends AgentResponse {
  structuredOutput: T;
}

export class StructuredAgentResponseError extends Error {
  constructor(
    message: string,
    readonly response: AgentResponse,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'StructuredAgentResponseError';
  }
}

export class StructuredAgentContractError extends StructuredAgentResponseError {
  constructor(
    message: string,
    response: AgentResponse,
    options?: ErrorOptions,
  ) {
    super(message, response, options);
    this.name = 'StructuredAgentContractError';
  }
}

/**
 * The provider parsed the output and rejected it against the schema. It stays the provider_error
 * failure it was before the rejected output was kept, so every caller stops as it did. Only the
 * selectors read the rejected output; it is not enumerable, so logging or serializing the error
 * does not print it.
 */
export class StructuredOutputRejectedError extends AgentFailureError {
  declare readonly rejectedStructuredOutput: Record<string, unknown>;

  constructor(response: AgentFailureResponseLike, rejectedStructuredOutput: Record<string, unknown>) {
    super({
      category: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
      reason: response.error || response.content || response.status,
    });
    Object.defineProperty(this, 'rejectedStructuredOutput', { value: rejectedStructuredOutput, enumerable: false });
  }
}

function isRejectedProviderError(response: AgentResponse): response is AgentResponse & {
  rejectedStructuredOutput: Record<string, unknown>;
} {
  return response.status !== 'rate_limited'
    && response.rejectedStructuredOutput !== undefined
    && (response.failureCategory === undefined
      || response.failureCategory === AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR);
}

export function requireStructuredAgentProvider(
  provider: ProviderType | undefined,
  name: string,
): ProviderType {
  if (provider === undefined) {
    throw new Error(`Structured agent "${name}" requires a resolved provider`);
  }
  return provider;
}

/** Fresh-session provider-neutral transport shared by every TAKT-owned synthetic agent. */
async function executeFreshAgent(
  instruction: string,
  options: StructuredAgentCallOptions,
): Promise<AgentResponse> {
  const supportsPermissionControls = providerSupportsPermissionControls(options.resolution.provider) !== false;
  const supportsAllowedTools = providerSupportsAllowedTools(options.resolution.provider) !== false;
  const profileAllowedTools = supportsAllowedTools
    ? resolveAllowedToolsForProvider(
      options.resolution.providerOptions,
      false,
      undefined,
      options.resolution.provider,
    )
    : undefined;
  const allowedTools = supportsAllowedTools || options.allowedToolsSource !== 'synthetic'
    ? options.allowedTools ?? profileAllowedTools
    : undefined;
  const permissionMode = supportsPermissionControls || options.resolution.permissionModeSource !== 'synthetic'
    ? options.resolution.permissionMode
    : undefined;
  return executeAgent(options.persona, instruction, {
    cwd: options.cwd,
    projectCwd: options.projectCwd,
    personaPath: options.personaPath,
    workflowBundleResourceRoot: options.workflowBundleResourceRoot,
    ...(options.systemPrompt === undefined
      ? {}
      : { internalSystemPrompt: options.systemPrompt, internalAgentName: options.name }),
    resolvedExecution: {
      provider: options.resolution.provider,
      model: options.resolution.model,
      providerOptions: options.resolution.providerOptions,
      permissionMode,
    },
    ...(options.resolution.allowDefaultModel === true ? { allowDefaultModel: true } : {}),
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(options.mcpServers === undefined ? {} : { mcpServers: options.mcpServers }),
    ...(options.mcpAssignment === undefined ? {} : { mcpAssignment: options.mcpAssignment }),
    ...(options.mcpServerIdentity === undefined ? {} : { mcpServerIdentity: options.mcpServerIdentity }),
    ...(options.openCodeExternalDirectories === undefined
      ? {}
      : { openCodeExternalDirectories: options.openCodeExternalDirectories }),
    ...(options.maxTurns === undefined ? {} : { maxTurns: options.maxTurns }),
    ...(options.language === undefined ? {} : { language: options.language }),
    ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
    ...(options.childProcessEnv === undefined ? {} : { childProcessEnv: options.childProcessEnv }),
    ...(options.failureDir === undefined ? {} : { failureDir: options.failureDir }),
    ...(options.onStream === undefined ? {} : { onStream: options.onStream }),
    ...(options.onActivity === undefined ? {} : { onActivity: options.onActivity }),
    ...(options.onPromptResolved === undefined ? {} : { onPromptResolved: options.onPromptResolved }),
    ...(options.onDispatch === undefined ? {} : { onDispatch: options.onDispatch }),
    ...(options.workflowMeta === undefined ? {} : { workflowMeta: options.workflowMeta }),
    ...(options.outputSchema === undefined ? {} : { outputSchema: options.outputSchema }),
    sessionId: options.sessionId,
    edit: options.edit,
    ...(options.executionPhase === undefined ? {} : { executionPhase: options.executionPhase }),
  });
}

const STRUCTURED_TEXT_SCHEMA = {
  type: 'object',
  properties: { content: { type: 'string' } },
  required: ['content'],
  additionalProperties: false,
} as const;

/** Typed text-result adapter for synthetic agents whose domain output remains natural language. */
export async function executeStructuredTextAgent(
  instruction: string,
  options: StructuredAgentCallOptions,
): Promise<AgentResponse> {
  const response = await executeStructuredAgent<{ content: string }>(
    instruction,
    STRUCTURED_TEXT_SCHEMA,
    options,
  );
  const { structuredOutput, ...domainResponse } = response;
  return { ...domainResponse, content: structuredOutput.content };
}

/**
 * Provider-neutral transport for TAKT-owned structured agents.
 *
 * The transport owns only fresh-session execution and the structured response contract. Explicit
 * permission and allowed-tool constraints remain visible to providers so unsupported controls can
 * fail at the provider boundary. Only controls marked as synthetic are omitted for unsupported
 * providers.
 */
export async function executeStructuredAgent<T extends Record<string, unknown>>(
  instruction: string,
  schema: Record<string, unknown>,
  options: StructuredAgentCallOptions,
): Promise<StructuredAgentResponse<T>> {
  const nativeStructuredOutput = providerSupportsStructuredOutput(options.resolution.provider) === true;
  const response = await executeFreshAgent(
    nativeStructuredOutput
      ? instruction
      : buildStructuredJsonSchemaInstruction(instruction, schema, options.language ?? 'en'),
    {
      ...options,
      ...(nativeStructuredOutput ? { outputSchema: schema } : {}),
    },
  );

  if (response.status !== 'done') {
    if (isRejectedProviderError(response)) {
      throw new StructuredOutputRejectedError(response, response.rejectedStructuredOutput);
    }
    if (response.failureCategory !== undefined) {
      throw createAgentResponseFailureError(response, `Structured agent "${options.name}" did not complete`);
    }
    throw new StructuredAgentResponseError(
      response.error || response.content || `Structured agent "${options.name}" did not complete`,
      response,
    );
  }
  const { original, secrets } = getAgentOutputContext(response);
  let structuredOutput: Record<string, unknown>;
  try {
    structuredOutput = original.structuredOutput ?? parseStructuredOutputObject(original.content);
    validateStructuredOutputAgainstSchema(structuredOutput, schema);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Structured output validation failed';
    const message = redactExecutionSecrets(detail, secrets);
    const rejectedOutput = response.structuredOutput;
    const rejectedResponse = secrets.length === 0 || rejectedOutput === undefined
      ? response
      : preserveAgentOutput(response, {
        ...response,
        structuredOutput: withExecutionSecrets(secrets, () => redactExecutionValue(rejectedOutput)),
      });
    throw new StructuredAgentContractError(message, rejectedResponse, {
      cause: secrets.length === 0 ? error : new Error(message),
    });
  }
  const parsedResponse = { ...response, structuredOutput: structuredOutput as T };
  return secrets.length === 0
    ? parsedResponse
    : preserveAgentOutput({ ...original, structuredOutput }, parsedResponse, secrets);
}
