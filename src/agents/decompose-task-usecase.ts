import type {
  AgentResponse,
  CompanionFinding,
  Language,
  PermissionMode,
  PartDefinition,
} from '../core/models/types.js';
import type { ProviderUsageSnapshot } from '../core/models/response.js';
import type { ProviderType } from '../core/workflow/types.js';
import type { RunAgentOptions, StreamCallback } from './runner.js';
import type { StepProviderOptions } from '../core/models/workflow-types.js';
import { renderPhaseContext, stripPhaseContext } from '../shared/prompts/phase-context.js';
import { withPhase1RecoveryInformation } from '../shared/prompts/progress-notes.js';
import type { Phase1RecoveryContext } from '../shared/types/phase1-recovery.js';
import { getErrorMessage } from '../shared/utils/index.js';
import {
  executeStructuredAgent,
  requireStructuredAgentProvider,
  StructuredAgentContractError,
  StructuredAgentResponseError,
} from './structured-caller/transport.js';
import { parseParts } from '../core/workflow/engine/task-decomposer.js';
import { phase1SessionRetryPolicy, runPhase1WithEmptyRecovery } from '../core/workflow/engine/phase1-empty-recovery.js';
import { Phase1ResumeRecoveryError } from '../core/workflow/phase1-recovery-result.js';
import { loadDecompositionSchema, loadMorePartsSchema } from '../infra/resources/schema-loader.js';
import {
  buildDecomposePrompt,
  buildMorePartsPrompt,
  toMorePartsResponse,
  toPartDefinitions,
} from './team-leader-structured-output.js';
import {
  createPublicationGuardedStreamCallback,
  requestValidTeamLeaderDecomposition,
  TeamLeaderDecompositionValidationError,
  type RejectedTeamLeaderDecomposition,
} from './team-leader-decomposition-regeneration.js';
import {
  createAgentResponseFailureError,
} from '../shared/types/agent-failure.js';

export interface TeamLeaderPartFeedbackResult {
  id: string;
  title: string;
  status: string;
  content: string;
}

export interface DecomposeTaskOptions {
  cwd: string;
  persona?: string;
  personaPath?: string;
  workflowBundleResourceRoot?: string;
  language?: Language;
  model?: string;
  provider?: ProviderType;
  resolvedModel?: string;
  resolvedProvider?: ProviderType;
  resolvedProviderOptions?: StepProviderOptions;
  permissionMode?: PermissionMode;
  edit?: RunAgentOptions['edit'];
  projectCwd?: string;
  openCodeExternalDirectories?: RunAgentOptions['openCodeExternalDirectories'];
  onStream?: StreamCallback;
  onActivity?: RunAgentOptions['onActivity'];
  workflowMeta?: RunAgentOptions['workflowMeta'];
  childProcessEnv?: RunAgentOptions['childProcessEnv'];
  abortSignal?: RunAgentOptions['abortSignal'];
  failureDir?: RunAgentOptions['failureDir'];
  mcpServers?: RunAgentOptions['mcpServers'];
  mcpAssignment?: RunAgentOptions['mcpAssignment'];
  mcpServerIdentity?: RunAgentOptions['mcpServerIdentity'];
  sessionId?: string;
  inspectTools?: string[];
  inspectGuidance?: boolean;
  onPromptResolved?: (promptParts: {
    systemPrompt: string;
    userInstruction: string;
  }) => void;
  onDispatch?: RunAgentOptions['onDispatch'];
  onAgentResponse?: (response: AgentResponse) => void;
  onAgentError?: (error: unknown, usage?: AgentResponse['providerUsage']) => void;
  onValidationError?: (error: unknown) => void;
}

export type MorePartsOptions = DecomposeTaskOptions & {
  cancellablePartIds: readonly string[];
  discardRefusedSession?: (sessionId: string | undefined) => void;
  /** Known IDs tolerated in model output but removed before the response is returned. */
  ignoredCancelPartIds?: readonly string[];
  companionFindings?: readonly CompanionFinding[];
};

type MorePartsAttemptOptions = MorePartsOptions & {
  sessionRetryPolicy?: RunAgentOptions['sessionRetryPolicy'];
  recoveryContext?: Phase1RecoveryContext;
};

export interface MorePartsResponse {
  done: boolean;
  reasoning: string;
  cancelPartIds: string[];
  parts: PartDefinition[];
  sessionId?: string;
  providerUsage?: ProviderUsageSnapshot;
}

export interface DecomposeTaskResponse {
  parts: PartDefinition[];
  sessionId?: string;
  providerUsage?: ProviderUsageSnapshot;
}

function prepareTeamLeaderTask(instruction: string, options: DecomposeTaskOptions): {
  phaseContext: string;
  taskInstruction: string;
} {
  const assignment = options.workflowMeta?.context?.assignment;
  if (assignment === undefined) return { phaseContext: '', taskInstruction: instruction };
  const phaseContext = renderPhaseContext(assignment, 1, options.language ?? 'en').trimStart();
  return {
    phaseContext,
    taskInstruction: stripPhaseContext(instruction, phaseContext),
  };
}

export async function requestDecompositionRawResponse(
  instruction: string,
  maxInitialParts: number | undefined,
  options: DecomposeTaskOptions,
  rejectedDecomposition?: RejectedTeamLeaderDecomposition,
): Promise<AgentResponse> {
  const { phaseContext, taskInstruction } = prepareTeamLeaderTask(instruction, options);
  const prompt = [phaseContext, buildDecomposePrompt(taskInstruction, {
    maxInitialParts,
    language: options.language,
    inspectTools: options.inspectTools,
    inspectGuidance: options.inspectGuidance === true,
    rejectedDecomposition,
  })].filter((part) => part.length > 0).join('\n\n');
  let response: AgentResponse;
  try {
    response = await executeStructuredAgent<Record<string, unknown>>(prompt, loadDecompositionSchema(maxInitialParts), {
      name: 'team-leader-decomposer',
      persona: options.persona,
      cwd: options.cwd,
      projectCwd: options.projectCwd,
      openCodeExternalDirectories: options.openCodeExternalDirectories,
      personaPath: options.personaPath,
      workflowBundleResourceRoot: options.workflowBundleResourceRoot,
      language: options.language,
      resolution: {
        provider: requireStructuredAgentProvider(options.resolvedProvider ?? options.provider, 'task-decomposer'),
        model: options.resolvedModel ?? options.model,
        providerOptions: options.resolvedProviderOptions,
        permissionMode: options.permissionMode,
      },
      ...(options.inspectTools === undefined ? {} : { allowedTools: options.inspectTools }),
      mcpServers: options.mcpServers,
      mcpAssignment: options.mcpAssignment,
      mcpServerIdentity: options.mcpServerIdentity,
      onStream: createPublicationGuardedStreamCallback(options.onStream, options.abortSignal),
      onActivity: options.onActivity,
      workflowMeta: options.workflowMeta,
      executionPhase: 1,
      edit: options.edit,
      childProcessEnv: options.childProcessEnv,
      abortSignal: options.abortSignal,
      failureDir: options.failureDir,
      sessionId: options.sessionId,
      onPromptResolved: options.onPromptResolved,
      onDispatch: options.onDispatch,
    });
  } catch (error) {
    if (error instanceof StructuredAgentResponseError) {
      response = error.response;
    } else {
      if (options.abortSignal?.aborted !== true) {
        options.onAgentError?.(error);
      }
      throw error;
    }
  }
  if (options.abortSignal?.aborted !== true) {
    options.onAgentResponse?.(response);
  }
  return response;
}

export async function decomposeTask(
  instruction: string,
  maxInitialParts: number | undefined,
  options: DecomposeTaskOptions,
): Promise<DecomposeTaskResponse> {
  return requestValidTeamLeaderDecomposition({
    abortSignal: options.abortSignal,
    request: async (rejectedDecomposition) => {
      const response = await requestDecompositionRawResponse(
        instruction,
        maxInitialParts,
        options,
        rejectedDecomposition,
      );
      try {
        return parseDecomposition(response, maxInitialParts);
      } catch (error) {
        if (error instanceof TeamLeaderDecompositionValidationError) {
          options.onValidationError?.(error);
        }
        throw error;
      }
    },
  });
}

function parseDecomposition(
  response: AgentResponse,
  maxInitialParts: number | undefined,
): DecomposeTaskResponse {
  if (response.status !== 'done') {
    throw createAgentResponseFailureError(response, 'Team leader failed');
  }

  const parts = response.structuredOutput?.parts;
  try {
    return {
      parts: parts == null
        ? parseParts(response.content, maxInitialParts)
        : toPartDefinitions(parts, maxInitialParts),
      ...(response.sessionId === undefined ? {} : { sessionId: response.sessionId }),
      ...(response.providerUsage !== undefined ? { providerUsage: response.providerUsage } : {}),
    };
  } catch (error) {
    throw new TeamLeaderDecompositionValidationError(
      'decomposition.parts_invalid',
      parts == null ? '$' : '$.parts',
      error,
    );
  }
}

export async function requestMorePartsRawResponse(
  originalInstruction: string,
  allResults: TeamLeaderPartFeedbackResult[],
  existingIds: string[],
  options: MorePartsAttemptOptions,
): Promise<AgentResponse> {
  const { phaseContext, taskInstruction } = prepareTeamLeaderTask(originalInstruction, options);
  const prompt = [phaseContext, buildMorePartsPrompt(
    taskInstruction,
    allResults,
    existingIds,
    options.language,
    options.cancellablePartIds,
    options.inspectTools,
    options.inspectGuidance === true,
    options.companionFindings,
  )].filter((part) => part.length > 0).join('\n\n');

  let response: AgentResponse;
  try {
    const instruction = withPhase1RecoveryInformation(prompt, options.recoveryContext, false, options.language ?? 'en');
    response = await executeStructuredAgent<Record<string, unknown>>(instruction, loadMorePartsSchema(), {
      name: 'team-leader-more-parts',
      persona: options.persona,
      cwd: options.cwd,
      projectCwd: options.projectCwd,
      openCodeExternalDirectories: options.openCodeExternalDirectories,
      personaPath: options.personaPath,
      workflowBundleResourceRoot: options.workflowBundleResourceRoot,
      language: options.language,
      resolution: {
        provider: requireStructuredAgentProvider(options.resolvedProvider ?? options.provider, 'task-more-parts'),
        model: options.resolvedModel ?? options.model,
        providerOptions: options.resolvedProviderOptions,
        permissionMode: options.permissionMode,
      },
      ...(options.inspectTools === undefined ? {} : { allowedTools: options.inspectTools }),
      mcpServers: options.mcpServers,
      mcpAssignment: options.mcpAssignment,
      mcpServerIdentity: options.mcpServerIdentity,
      onStream: createPublicationGuardedStreamCallback(options.onStream, options.abortSignal),
      onActivity: options.onActivity,
      workflowMeta: options.workflowMeta,
      executionPhase: 1,
      edit: options.edit,
      childProcessEnv: options.childProcessEnv,
      abortSignal: options.abortSignal,
      failureDir: options.failureDir,
      sessionId: options.sessionId,
      ...(options.sessionRetryPolicy === undefined ? {} : { sessionRetryPolicy: options.sessionRetryPolicy }),
      onPromptResolved: options.onPromptResolved,
      onDispatch: options.onDispatch,
    });
  } catch (error) {
    if (error instanceof StructuredAgentResponseError && !(
      options.sessionRetryPolicy === 'single_attempt' && error instanceof StructuredAgentContractError
    )) {
      response = error.response;
    } else {
      if (options.abortSignal?.aborted !== true) {
        options.onAgentError?.(
          error,
          error instanceof StructuredAgentResponseError ? error.response.providerUsage : undefined,
        );
      }
      throw error;
    }
  }
  if (options.abortSignal?.aborted !== true) {
    options.onAgentResponse?.(response);
  }
  return response;
}

export async function requestMoreParts(
  originalInstruction: string,
  allResults: TeamLeaderPartFeedbackResult[],
  existingIds: string[],
  options: MorePartsOptions,
): Promise<MorePartsResponse> {
  const execute = (instruction: string, attemptOptions: MorePartsAttemptOptions) =>
    requestMorePartsRawResponse(instruction, allResults, existingIds, attemptOptions);
  const discardSession = options.discardRefusedSession;
  if (discardSession === undefined) {
    return parseMorePartsResponse(await execute(originalInstruction, options), options);
  }

  const result = await runPhase1WithEmptyRecovery({
    instruction: originalInstruction,
    initialSessionId: options.sessionId,
    workflowMeta: options.workflowMeta,
    language: options.language,
    resumeRefusalOnly: true,
    discardSession,
    execute: (attempt, observe) => execute(attempt.instruction, {
      ...options,
      sessionId: attempt.sessionId,
      sessionRetryPolicy: phase1SessionRetryPolicy(attempt),
      recoveryContext: attempt.recoveryContext,
      onStream: (event) => {
        observe(event);
        options.onStream?.(event);
      },
    }),
    validateResumeRefusalRetry: (response) => {
      try {
        parseMorePartsResponse(response, options);
        return { response };
      } catch (error) {
        return { error: getErrorMessage(error) };
      }
    },
  });
  if (result.recovery?.resumeRecoveryFailed === true) {
    throw new Phase1ResumeRecoveryError(createAgentResponseFailureError(result.response, 'Team leader feedback failed'));
  }
  return parseMorePartsResponse(result.response, options);
}

function parseMorePartsResponse(response: AgentResponse, options: MorePartsOptions): MorePartsResponse {
  if (response.status !== 'done') {
    throw createAgentResponseFailureError(response, 'Team leader feedback failed');
  }

  const ignoredCancelPartIds = new Set(options.ignoredCancelPartIds ?? []);
  let parsedResponse: ReturnType<typeof toMorePartsResponse>;
  try {
    parsedResponse = toMorePartsResponse(response.structuredOutput, [
      ...options.cancellablePartIds,
      ...ignoredCancelPartIds,
    ]);
  } catch (error) {
    options.onValidationError?.(error);
    throw error;
  }
  return {
    ...parsedResponse,
    cancelPartIds: parsedResponse.cancelPartIds.filter((partId) => !ignoredCancelPartIds.has(partId)),
    ...(response.sessionId === undefined ? {} : { sessionId: response.sessionId }),
    ...(response.providerUsage !== undefined ? { providerUsage: response.providerUsage } : {}),
  };
}
