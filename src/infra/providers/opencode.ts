/**
 * OpenCode provider implementation
 */

import {
  callOpenCode,
  callOpenCodeCustom,
  compactOpenCodeSession,
  type OpenCodeCallOptions,
  type OpenCodeCompactSessionOptions,
} from '../opencode/index.js';
import { keepsOpenCodeAllowedToolWithoutEdit, toOpenCodeMcpToolName } from '../opencode/allowedTools.js';
import { parseMcpToolName } from './mcp/tool-name.js';
import { createCompactionAssessor, resumeCompactedSession } from './compaction-recovery.js';
import { resolveOpenCodeAllowedPermissions } from '../opencode/types.js';
import { resolveOpenCodeRuntime } from '../opencode/runtime.js';
import { parseProviderModel } from '../../shared/utils/providerModel.js';
import { readOpenCodeModelContextWindow } from '../opencode/model-context-window.js';
import { toV2ToolName } from '../opencode/v2-contract.js';
import { resolveOpencodeApiKey } from '../config/index.js';
import type { AgentResponse } from '../../core/models/index.js';
import type { PermissionMode } from '../../core/models/index.js';
import {
  createProviderErrorFailure,
  formatAgentFailure,
} from '../../shared/types/agent-failure.js';
import { createLogger } from '../../shared/utils/index.js';
import {
  assertOutputSchema,
  type AgentSetup,
  type Provider,
  type ProviderAgent,
  type ProviderCallOptions,
  type ProviderCompactSessionOptions,
} from './types.js';

const log = createLogger('opencode-provider');

const OPENCODE_V2_TOOL_NAMING = 'OpenCode tool names are lowercase. Use shell for shell commands, glob for file discovery, grep for search, read for files and directories, and edit/write/patch for changes.';
const OPENCODE_MODEL_REQUIRED_MESSAGE = "OpenCode provider requires model in 'provider/model' format (e.g. 'opencode/big-pickle').";

function buildToolNamingInstruction(
  allowedTools: string[],
  mode: PermissionMode | undefined,
  networkAccess: boolean | undefined,
  skillsEnabled: boolean,
): string | null {
  const permissions = resolveOpenCodeAllowedPermissions(mode, networkAccess, allowedTools);
  const names = permissions.filter((name) => name !== 'todowrite').map(toV2ToolName);
  if (skillsEnabled) names.push('skill');
  if (names.length === 0) {
    return null;
  }
  return `You have ONLY these tools: ${names.join(', ')}. No other tools exist. Do not attempt to call any tool not in this list.`;
}

function shouldDisableSkills(options: ProviderCallOptions | undefined): boolean {
  return options?.internalAgentIsolation === 'strict-readonly'
    || options?.executionPhase === 2 || options?.executionPhase === 3;
}

function toOpenCodeOptions(options: ProviderCallOptions): OpenCodeCallOptions {
  const model = options.allowDefaultModel && options.model === undefined
    ? undefined
    : requireOpenCodeModel(options.model);

  const strictTools = options.mcpOnlySideEffects ?? options.strictToolAllowlist;
  const openCodeAllowedTools = strictTools === undefined ? options.allowedTools : strictTools.filter((tool) => {
    if (toOpenCodeMcpToolName(tool) !== undefined) return false;
    if (tool !== 'Read') throw new Error(`OpenCode strict tool allowlist does not support: ${tool}`);
    return true;
  });
  const conversationMcp = options.preparedMcp?.conversationMcpPermissions;
  const trustedMcpTools = strictTools ?? conversationMcp?.tools;
  const allowedMcpTools = trustedMcpTools
    ?.map(toOpenCodeMcpToolName)
    .filter((tool): tool is string => tool !== undefined);
  const allowedMcpToolServers = trustedMcpTools?.flatMap((tool) => {
    const parsed = parseMcpToolName(tool.trim());
    return parsed !== undefined && toOpenCodeMcpToolName(tool) !== undefined ? [parsed.serverName] : [];
  });
  const allowedMcpServers = strictTools === undefined ? conversationMcp?.serverNames : undefined;
  if (options.imageAttachments && options.imageAttachments.length > 0) {
    log.info('OpenCode provider does not support imageAttachments; ignoring');
  }

  return {
    cwd: options.cwd,
    ...(options.openCodeWorkspaceAccess === undefined ? {} : { workspaceAccess: options.openCodeWorkspaceAccess }),
    ...(options.providerOptions?.opencode?.readonlyDirectories === undefined
      ? {}
      : { readonlyDirectories: options.providerOptions.opencode.readonlyDirectories }),
    ...(options.openCodeExternalDirectories === undefined
      ? {}
      : { externalDirectoryAllowlist: options.openCodeExternalDirectories }),
    callerManagedSession: options.callerManagedSession,
    ...(options.sessionRetryPolicy === undefined ? {} : { sessionRetryPolicy: options.sessionRetryPolicy }),
    sessionDispatchGuard: options.sessionDispatchGuard,
    stopOnCompaction: options.stopOnCompaction,
    abortSignal: options.abortSignal,
    sessionId: options.sessionId,
    ...(model === undefined ? {} : { model }),
    ...(options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow }),
    ...(options.allowDefaultModel === true ? { allowDefaultModel: true } : {}),
    allowedTools: openCodeAllowedTools,
    ...(strictTools === undefined ? {} : { strictToolAllowlist: strictTools }),
    ...(allowedMcpTools === undefined ? {} : { allowedMcpTools }),
    ...(allowedMcpToolServers === undefined ? {} : { allowedMcpToolServers }),
    ...(allowedMcpServers === undefined ? {} : { allowedMcpServers }),
    permissionMode: options.permissionMode,
    internalAgentIsolation: options.internalAgentIsolation,
    allowReadonlyFileRead: options.allowReadonlyFileRead,
    networkAccess: options.providerOptions?.opencode?.networkAccess,
    variant: options.providerOptions?.opencode?.variant,
    guards: options.providerOptions?.opencode?.guards,
    skillsEnabled: options.providerOptions?.opencode?.skills?.enabled ?? false,
    disableSkills: shouldDisableSkills(options),
    onStream: options.onStream,
    onActivity: options.onActivity,
    onAskUserQuestion: options.onAskUserQuestion,
    onPermissionRequest: options.onPermissionRequest,
    onSkillPermissionRequest: options.onSkillPermissionRequest,
    opencodeApiKey: options.opencodeApiKey ?? resolveOpencodeApiKey(options.credentialProjectCwd ?? options.projectCwd ?? options.cwd),
    childProcessEnv: options.childProcessEnv,
    outputSchema: options.outputSchema,
    language: options.language,
    preparedMcp: options.preparedMcp,
  };
}

function toOpenCodeCompactSessionOptions(options: ProviderCompactSessionOptions): OpenCodeCompactSessionOptions {
  const model = options.allowDefaultModel && options.model === undefined
    ? undefined
    : requireOpenCodeModel(options.model);

  return {
    cwd: options.cwd,
    sessionId: options.sessionId,
    ...(options.openCodeExternalDirectories === undefined
      ? {}
      : { externalDirectoryAllowlist: options.openCodeExternalDirectories }),
    ...(model === undefined ? {} : { model }),
    ...(options.allowDefaultModel === true ? { allowDefaultModel: true } : {}),
    abortSignal: options.abortSignal,
    validateSessionForDispatch: options.validateSessionForDispatch,
    opencodeApiKey: resolveOpencodeApiKey(options.projectCwd ?? options.cwd),
    childProcessEnv: options.childProcessEnv,
    skillsEnabled: options.providerOptions?.opencode?.skills?.enabled ?? false,
  };
}

function requireOpenCodeModel(model: string | undefined): string {
  if (!model) {
    throw new Error(OPENCODE_MODEL_REQUIRED_MESSAGE);
  }
  return model;
}

function requireIsolatedStructuredOutput(
  agentType: string,
  response: AgentResponse,
): AgentResponse {
  if (response.status !== 'done' || response.structuredOutput !== undefined) {
    return response;
  }
  const excerpt = response.content.trim();
  const failure = createProviderErrorFailure(
    excerpt === ''
      ? 'OpenCode isolated structured execution returned an empty response with no structured output'
      : `OpenCode isolated structured execution returned no structured output: ${excerpt.slice(0, 200)}`,
  );
  const content = formatAgentFailure(failure);
  log.warn('OpenCode isolated structured execution produced no structured output', {
    agentType,
    contentLength: response.content.length,
  });
  return {
    ...response,
    status: 'error',
    content,
    error: content,
    failureCategory: failure.category,
  };
}

/** OpenCode provider — delegates to OpenCode SDK */
export class OpenCodeProvider implements Provider {
  readonly validatesSessionAtDispatch = true;
  readonly supportsMcpOnlySideEffects = true;
  readonly supportsStrictToolAllowlist = true;
  readonly supportsStructuredOutput = true;
  readonly supportsIsolatedStructuredExecution = true;
  readonly supportsNativeImageInput = false;
  readonly supportedMcpTransports: ReadonlySet<'stdio' | 'sse' | 'http'> = new Set(['stdio', 'http']);

  getContextWindowLimits(options: ProviderCallOptions) {
    return readOpenCodeModelContextWindow(options);
  }

  async preflight(options: ProviderCallOptions): Promise<void> {
    const resolved = toOpenCodeOptions(options);
    if (resolved.model !== undefined) parseProviderModel(resolved.model, 'OpenCode model');
    if (resolved.strictToolAllowlist !== undefined && (
      resolved.permissionMode !== 'readonly' || options.bypassPermissions === true
    )) {
      throw new Error('OpenCode strict tool execution requires readonly permissions');
    }
    await resolveOpenCodeRuntime(options.abortSignal);
  }

  getRuntimeInstructions(allowedTools?: string[], permissionMode?: PermissionMode, networkAccess?: boolean, callOptions?: ProviderCallOptions): string | null {
    if (allowedTools === undefined) {
      return OPENCODE_V2_TOOL_NAMING;
    }
    const skillsEnabled = callOptions?.providerOptions?.opencode?.skills?.enabled === true && !shouldDisableSkills(callOptions);
    if (allowedTools.length === 0 && !skillsEnabled) {
      return null;
    }
    return buildToolNamingInstruction(allowedTools, permissionMode, networkAccess, skillsEnabled);
  }

  keepsAllowedToolWithoutEdit(tool: string): boolean {
    return keepsOpenCodeAllowedToolWithoutEdit(tool);
  }

  async compactSession(options: ProviderCompactSessionOptions): Promise<void> {
    await compactOpenCodeSession(toOpenCodeCompactSessionOptions(options));
  }

  setup(config: AgentSetup): ProviderAgent {
    const { name, systemPrompt } = config;
    const call = async (prompt: string, options: ProviderCallOptions): Promise<AgentResponse> => systemPrompt
      ? callOpenCodeCustom(name, prompt, systemPrompt, toOpenCodeOptions(options))
      : callOpenCode(name, prompt, toOpenCodeOptions(options));
    return {
      call,
      recoverFromCompaction: resumeCompactedSession(name, call),
      assessCompactedResponse: createCompactionAssessor(config, (assessor) => this.setupIsolatedStructured(assessor)),
    };
  }

  setupIsolatedStructured(config: AgentSetup): ProviderAgent {
    const { name, systemPrompt } = config;
    const call = async (prompt: string, options: ProviderCallOptions): Promise<AgentResponse> => {
      const isolatedOptions: ProviderCallOptions = {
        ...options,
        sessionId: undefined,
        internalAgentIsolation: 'strict-readonly',
        permissionMode: 'readonly',
        allowedTools: [],
        mcpServers: undefined,
        preparedMcp: undefined,
        imageAttachments: undefined,
        outputSchema: assertOutputSchema(options.outputSchema, 'opencode'),
      };
      const fullPrompt = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
      const response = await callOpenCodeCustom(
        name,
        fullPrompt,
        '',
        toOpenCodeOptions(isolatedOptions),
      );
      return requireIsolatedStructuredOutput(name, response);
    };
    return { call };
  }
}
