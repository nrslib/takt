import { buildStructuredJsonSchemaInstruction } from '../../shared/prompts/index.js';
import { parseStructuredOutputObject } from '../../agents/structured-caller/shared.js';
import type { PiCallOptions } from '../pi/types.js';
import type { AgentResponse } from '../../core/models/index.js';
import { createLogger } from '../../shared/utils/index.js';
import type { AgentSetup, Provider, ProviderAgent, ProviderCallOptions } from './types.js';
import { keepsPiToolWithoutEdit, PI_READONLY_TOOLS } from './pi-tool-policy.js';
import { createCompactionAssessor, resumeCompactedSession } from './compaction-recovery.js';

const log = createLogger('pi-provider');

async function callPiLazy(
  agentType: string,
  prompt: string,
  options: PiCallOptions,
): Promise<AgentResponse> {
  const { callPi } = await import('../pi/index.js');
  return callPi(agentType, prompt, options);
}

function toPiOptions(options: ProviderCallOptions, systemPrompt?: string): PiCallOptions {
  if (options.allowedTools && options.allowedTools.length > 0) {
    log.info('Pi provider maps allowedTools to Pi SDK tool names');
  }
  if (options.mcpServers && Object.keys(options.mcpServers).length > 0) {
    log.warn('Pi provider does not support mcpServers; configure integrations through Pi extensions when supported');
  }
  if (options.maxTurns !== undefined) {
    log.warn('Pi provider does not support maxTurns; ignoring');
  }
  if (options.outputSchema) {
    log.warn('Pi provider does not support outputSchema; ignoring');
  }
  if (options.imageAttachments && options.imageAttachments.length > 0) {
    log.info('Pi provider passes imageAttachments to the Pi SDK as native images');
  }

  return {
    cwd: options.cwd,
    abortSignal: options.abortSignal,
    stopOnCompaction: options.stopOnCompaction,
    retainCompactedSession: options.retainCompactedSession,
    sessionId: options.sessionId,
    sessionDispatchGuard: options.sessionDispatchGuard,
    model: options.model,
    systemPrompt,
    permissionMode: options.permissionMode,
    internalAgentIsolation: options.internalAgentIsolation,
    allowedTools: options.allowedTools,
    imageAttachments: options.imageAttachments,
    providerOptions: options.providerOptions?.pi,
    onStream: options.onStream,
    onActivity: options.onActivity,
    childProcessEnv: options.childProcessEnv,
  };
}

export class PiProvider implements Provider {
  readonly validatesSessionAtDispatch = true;
  readonly supportsStructuredOutput = false;
  readonly supportsNativeImageInput = true;
  readonly supportedMcpTransports: ReadonlySet<'stdio' | 'sse' | 'http'> = new Set();

  getRuntimeInstructions(_allowedTools?: string[]): string | null {
    return null;
  }

  keepsAllowedToolWithoutEdit(tool: string): boolean {
    return keepsPiToolWithoutEdit(tool);
  }

  getDefaultAllowedToolsWithoutEdit(): readonly string[] {
    return PI_READONLY_TOOLS;
  }

  setup(config: AgentSetup): ProviderAgent {
    const { name, systemPrompt } = config;
    const call = (prompt: string, options: ProviderCallOptions): Promise<AgentResponse> =>
      callPiLazy(name, prompt, toPiOptions(options, systemPrompt));
    return {
      call,
      recoverFromCompaction: resumeCompactedSession(name, (prompt, options) =>
        callPiLazy(name, prompt, { ...toPiOptions(options, systemPrompt), resumeCompactedSession: true })),
      assessCompactedResponse: createCompactionAssessor(config, ({ name: assessorName, systemPrompt: instructions }) => ({
        call: async (prompt, options) => {
          const { outputSchema } = options;
          if (outputSchema === undefined) throw new Error('Pi compaction assessment requires a schema');
          const { completePiCompactionAssessment } = await import('../pi/index.js');
          const response = await completePiCompactionAssessment(
            assessorName,
            buildStructuredJsonSchemaInstruction(prompt, outputSchema, options.language ?? 'en'),
            {
              cwd: options.cwd,
              sessionId: options.sessionId,
              retainCompactedSession: options.retainCompactedSession,
              systemPrompt: instructions,
              abortSignal: options.abortSignal,
              onActivity: options.onActivity,
            },
          );
          if (response.status !== 'done') return response;
          try {
            return { ...response, structuredOutput: parseStructuredOutputObject(response.content) };
          } catch {
            // The common assessor rejects an absent or malformed decision.
            return response;
          }
        },
      })),
    };
  }

}
