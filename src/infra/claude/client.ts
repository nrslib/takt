import { withProviderCredentialRedaction } from '../provider-credential-redaction.js';
/**
 * High-level Claude client for agent interactions
 *
 * Uses the Claude Agent SDK for native TypeScript integration.
 */

import { executeClaudeCli } from './process.js';
import type { ClaudeSpawnOptions, ClaudeCallOptions } from './types.js';
import type { AgentResponse, Status } from '../../core/models/index.js';
import { createLogger } from '../../shared/utils/index.js';

export type { ClaudeCallOptions } from './types.js';

const log = createLogger('client');

/**
 * High-level Claude client for calling Claude with various configurations.
 *
 * Handles agent prompts, custom agents, and AI judge evaluation.
 */
export class ClaudeClient {
  /** Determine status from execution result */
  private static determineStatus(
    result: { success: boolean; interrupted?: boolean; content: string; fullContent?: string; errorKind?: string },
  ): Status {
    if (result.errorKind === 'rate_limit') {
      return 'rate_limited';
    }
    if (!result.success) {
      return 'error';
    }
    return 'done';
  }

  /** Convert ClaudeCallOptions to ClaudeSpawnOptions */
  private static toSpawnOptions(options: ClaudeCallOptions): ClaudeSpawnOptions {
    return {
      cwd: options.cwd,
      callerManagedSession: options.callerManagedSession,
      ...(options.returnResumeRefusal ? { returnResumeRefusal: true } : {}),
      strictToolAllowlist: options.strictToolAllowlist,
      mcpOnlySideEffects: options.mcpOnlySideEffects,
      abortSignal: options.abortSignal,
      sessionId: options.sessionId,
      sessionDispatchGuard: options.sessionDispatchGuard,
      internalAgentIsolation: options.internalAgentIsolation,
      ...(options.allowReadonlyFileRead ? { allowReadonlyFileRead: true } : {}),
      ...(options.readonlyFileReadPaths === undefined
        ? {}
        : { readonlyFileReadPaths: options.readonlyFileReadPaths }),
      allowedTools: options.allowedTools,
      mcpServers: options.mcpServers,
      ...(options.preparedMcp !== undefined ? { preparedMcp: options.preparedMcp } : {}),
      model: options.model,
      effort: options.effort,
      skillsEnabled: options.skillsEnabled,
      maxTurns: options.maxTurns,
      systemPrompt: options.systemPrompt,
      agents: options.agents,
      permissionMode: options.permissionMode,
      aiReviewPermissions: options.aiReviewPermissions,
      onStream: options.onStream,
      onActivity: options.onActivity,
      onPermissionRequest: options.onPermissionRequest,
      onAskUserQuestion: options.onAskUserQuestion,
      bypassPermissions: options.bypassPermissions,
      anthropicApiKey: options.anthropicApiKey,
      baseUrl: options.baseUrl,
      outputSchema: options.outputSchema,
      sandbox: options.sandbox,
      denyRules: options.denyRules,
      pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable,
      imageAttachments: options.imageAttachments,
      childProcessEnv: options.childProcessEnv,
    };
  }

  /** Call Claude with an agent prompt */
  async call(
    agentType: string,
    prompt: string,
    options: ClaudeCallOptions,
  ): Promise<AgentResponse> {
    const spawnOptions = ClaudeClient.toSpawnOptions(options);
    const result = await executeClaudeCli(prompt, spawnOptions);
    const status = ClaudeClient.determineStatus(result);

    if (!result.success && result.error) {
      log.error('Agent query failed', { agent: agentType, error: result.error });
    }

    return {
      persona: agentType,
      status,
      content: result.content,
      timestamp: new Date(),
      sessionId: result.sessionId,
      error: result.error,
      errorKind: result.errorKind,
      failureCategory: result.failureCategory,
      ...(result.sessionFailureReason === undefined ? {} : { sessionFailureReason: result.sessionFailureReason }),
      rateLimitInfo: result.rateLimitInfo,
      structuredOutput: result.structuredOutput,
      providerUsage: result.providerUsage,
    };
  }

  /** Call Claude with a custom agent configuration */
  async callCustom(
    agentName: string,
    prompt: string,
    systemPrompt: string,
    options: ClaudeCallOptions,
  ): Promise<AgentResponse> {
    const spawnOptions: ClaudeSpawnOptions = {
      ...ClaudeClient.toSpawnOptions(options),
      systemPrompt,
    };
    const result = await executeClaudeCli(prompt, spawnOptions);
    const status = ClaudeClient.determineStatus(result);

    if (!result.success && result.error) {
      log.error('Agent query failed', { agent: agentName, error: result.error });
    }

    return {
      persona: agentName,
      status,
      content: result.content,
      timestamp: new Date(),
      sessionId: result.sessionId,
      error: result.error,
      errorKind: result.errorKind,
      failureCategory: result.failureCategory,
      ...(result.sessionFailureReason === undefined ? {} : { sessionFailureReason: result.sessionFailureReason }),
      rateLimitInfo: result.rateLimitInfo,
      structuredOutput: result.structuredOutput,
      providerUsage: result.providerUsage,
    };
  }

}

// ---- Module-level functions ----

const defaultClient = new ClaudeClient();

export async function callClaude(
  agentType: string,
  prompt: string,
  options: ClaudeCallOptions,
): Promise<AgentResponse> {
  return withProviderCredentialRedaction([options.anthropicApiKey], options, (resolved) => defaultClient.call(agentType, prompt, resolved));
}

export async function callClaudeCustom(
  agentName: string,
  prompt: string,
  systemPrompt: string,
  options: ClaudeCallOptions,
): Promise<AgentResponse> {
  return withProviderCredentialRedaction([options.anthropicApiKey], options, (resolved) => defaultClient.callCustom(agentName, prompt, systemPrompt, resolved));
}
