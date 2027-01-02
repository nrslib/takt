import { callClaude, callClaudeCustom } from '../claude/client.js';
import type { ClaudeCallOptions } from '../claude/types.js';
import { buildSdkOptions } from '../claude/options-builder.js';
import { resolveClaudeDenyRules } from '../claude/read-deny.js';
import { assertClaudeSdkRuntime } from '../claude/sdk-runtime.js';
import { resolveAnthropicApiKey, resolveClaudeCliPath } from '../config/index.js';
import type { AgentResponse } from '../../core/models/index.js';
import { PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME } from '../../shared/types/provider.js';
import { keepsAllowedToolWithoutEdit as keepsClaudeAllowedToolWithoutEdit } from './allowed-tool-edit-policy.js';
import {
  assertOutputSchema,
  type AgentSetup,
  type Provider,
  type ProviderAgent,
  type ProviderCallOptions,
} from './types.js';

function toClaudeOptions(options: ProviderCallOptions): ClaudeCallOptions {
  const claudeSandbox = options.providerOptions?.claude?.sandbox;
  const effort = options.effort ?? options.providerOptions?.claude?.effort;
  const skillsEnabled = options.internalAgentIsolation === 'strict-readonly'
    ? false
    : options.providerOptions?.claude?.skills?.enabled;
  return {
    cwd: options.cwd,
    callerManagedSession: options.sessionRetryPolicy === 'single_attempt' ? true : options.callerManagedSession,
    ...(options.sessionRetryPolicy === 'return_resume_refusal' ? { returnResumeRefusal: true } : {}),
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
    effort,
    skillsEnabled,
    maxTurns: options.maxTurns,
    permissionMode: options.permissionMode,
    aiReviewPermissions: options.aiReviewPermissions,
    onStream: options.onStream,
    onActivity: options.onActivity,
    onPermissionRequest: options.onPermissionRequest,
    onAskUserQuestion: options.onAskUserQuestion,
    bypassPermissions: options.bypassPermissions,
    anthropicApiKey: options.anthropicApiKey ?? resolveAnthropicApiKey(options.credentialProjectCwd ?? options.projectCwd ?? options.cwd),
    baseUrl: options.providerOptions?.claude?.baseUrl,
    outputSchema: options.outputSchema,
    imageAttachments: options.imageAttachments,
    sandbox: claudeSandbox ? {
      allowUnsandboxedCommands: claudeSandbox.allowUnsandboxedCommands,
      excludedCommands: claudeSandbox.excludedCommands,
    } : undefined,
    pathToClaudeCodeExecutable: resolveClaudeCliPath(),
    childProcessEnv: options.childProcessEnv,
  };
}

/** Adds the deny rules for one launch; preflight does not launch Claude, so it uses toClaudeOptions alone. */
function toClaudeLaunchOptions(options: ProviderCallOptions): ClaudeCallOptions {
  return {
    ...toClaudeOptions(options),
    denyRules: resolveClaudeDenyRules(options.providerOptions?.claude?.permissions),
  };
}

export class ClaudeProvider implements Provider {
  readonly validatesSessionAtDispatch = true;
  readonly nativeStructuredOutputToolName = PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME;
  readonly supportsMcpOnlySideEffects = true;
  readonly supportsStrictToolAllowlist = true;
  readonly supportsStructuredOutput = true;
  readonly supportsIsolatedStructuredExecution = true;
  readonly supportsNativeImageInput = true;
  readonly supportedMcpTransports: ReadonlySet<'stdio' | 'sse' | 'http'> = new Set(['stdio', 'sse', 'http']);
  readonly supportsStrictMcpConfig = true;

  async preflight(options: ProviderCallOptions): Promise<void> {
    await assertClaudeSdkRuntime(buildSdkOptions(toClaudeOptions(options)), options.abortSignal);
  }

  getRuntimeInstructions(_allowedTools?: string[]): string | null {
    return null;
  }

  keepsAllowedToolWithoutEdit(tool: string): boolean {
    return keepsClaudeAllowedToolWithoutEdit(tool);
  }

  setup(config: AgentSetup): ProviderAgent {
    const { name, systemPrompt } = config;
    if (systemPrompt) {
      return {
        call: (prompt: string, options: ProviderCallOptions): Promise<AgentResponse> =>
          callClaudeCustom(name, prompt, systemPrompt, toClaudeLaunchOptions(options)),
      };
    }

    return {
      call: (prompt: string, options: ProviderCallOptions): Promise<AgentResponse> =>
        callClaude(name, prompt, toClaudeLaunchOptions(options)),
    };
  }

  setupIsolatedStructured(config: AgentSetup): ProviderAgent {
    const { name, systemPrompt } = config;
    const call = (prompt: string, options: ProviderCallOptions): Promise<AgentResponse> => {
      const isolatedOptions: ProviderCallOptions = {
        ...options,
        sessionId: undefined,
        internalAgentIsolation: 'strict-readonly',
        allowedTools: [],
        mcpServers: undefined,
        preparedMcp: undefined,
        imageAttachments: undefined,
        outputSchema: assertOutputSchema(options.outputSchema, 'claude'),
      };
      const fullPrompt = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
      return callClaudeCustom(name, fullPrompt, '', toClaudeLaunchOptions(isolatedOptions));
    };
    return { call };
  }
}
