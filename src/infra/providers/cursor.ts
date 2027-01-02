/**
 * Cursor provider implementation
 */

import { callCursor, callCursorCustom, type CursorCallOptions } from '../cursor/index.js';
import { resolveCursorApiKey, resolveCursorCliPath } from '../config/index.js';
import { createLogger } from '../../shared/utils/index.js';
import type { AgentResponse } from '../../core/models/index.js';
import type { AgentSetup, Provider, ProviderAgent, ProviderCallOptions } from './types.js';

const log = createLogger('cursor-provider');

function toCursorOptions(options: ProviderCallOptions): CursorCallOptions {
  if (options.allowedTools && options.allowedTools.length > 0) {
    log.info('Cursor provider does not support allowedTools; ignoring');
  }
  if (options.outputSchema) {
    log.info('Cursor provider does not support outputSchema; ignoring');
  }
  if (options.imageAttachments && options.imageAttachments.length > 0) {
    log.info('Cursor provider does not support imageAttachments; ignoring');
  }

  return {
    cwd: options.cwd,
    abortSignal: options.abortSignal,
    sessionId: options.sessionId,
    sessionDispatchGuard: options.sessionDispatchGuard,
    model: options.model,
    permissionMode: options.permissionMode,
    onStream: options.onStream,
    onActivity: options.onActivity,
    cursorApiKey: options.cursorApiKey ?? resolveCursorApiKey(options.projectCwd ?? options.cwd),
    cursorCliPath: resolveCursorCliPath(),
    childProcessEnv: options.childProcessEnv,
    preparedMcp: options.preparedMcp,
    callerManagedMcp: options.callerManagedMcp,
  };
}

/** Cursor provider — delegates to Cursor Agent CLI */
export class CursorProvider implements Provider {
  readonly validatesSessionAtDispatch = true;
  readonly supportsStructuredOutput = false;
  readonly supportsNativeImageInput = false;
  readonly supportedMcpTransports: ReadonlySet<'stdio' | 'sse' | 'http'> = new Set(['stdio', 'http']);

  getRuntimeInstructions(_allowedTools?: string[]): string | null {
    return null;
  }

  keepsAllowedToolWithoutEdit(_tool: string): boolean {
    return true;
  }

  setup(config: AgentSetup): ProviderAgent {
    const { name, systemPrompt } = config;
    if (systemPrompt) {
      return {
        call: async (prompt: string, options: ProviderCallOptions): Promise<AgentResponse> => {
          return callCursorCustom(name, prompt, systemPrompt, toCursorOptions(options));
        },
      };
    }

    return {
      call: async (prompt: string, options: ProviderCallOptions): Promise<AgentResponse> => {
        return callCursor(name, prompt, toCursorOptions(options));
      },
    };
  }

}
