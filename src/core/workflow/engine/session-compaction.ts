import type { RunAgentOptions } from '../../../agents/runner.js';
import { getProvider } from '../../../infra/providers/index.js';
import type { Provider, ProviderType } from '../../../infra/providers/types.js';
import type { WorkflowStep } from '../../models/types.js';
import { createLogger, getErrorMessage } from '../../../shared/utils/index.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';
import { SessionDiscardedBeforeDispatch } from '../../../shared/types/session-dispatch.js';

const log = createLogger('session-compaction');

type SessionCompactionDeps = {
  getProvider: (type: ProviderType) => Provider;
  warn: (message: string, meta?: Record<string, unknown>) => void;
};

const defaultDeps: SessionCompactionDeps = {
  getProvider,
  warn: (message, meta) => log.warn(message, meta),
};

export async function compactSessionBeforePhase1(
  step: WorkflowStep,
  agentOptions: RunAgentOptions,
  deps: SessionCompactionDeps = defaultDeps,
): Promise<void> {
  if (step.session !== 'compact' || agentOptions.sessionId === undefined) {
    return;
  }

  if (agentOptions.resolvedProvider === undefined) {
    deps.warn('Session compaction skipped because provider is not resolved', {
      step: step.name,
      sessionId: agentOptions.sessionId,
    });
    return;
  }

  const provider = deps.getProvider(agentOptions.resolvedProvider);
  if (provider.compactSession === undefined) {
    return;
  }

  try {
    await provider.compactSession({
      cwd: agentOptions.cwd,
      ...(agentOptions.projectCwd === undefined ? {} : { projectCwd: agentOptions.projectCwd }),
      sessionId: agentOptions.sessionId,
      ...(agentOptions.resolvedProvider !== 'opencode' || agentOptions.openCodeExternalDirectories === undefined
        ? {}
        : { openCodeExternalDirectories: agentOptions.openCodeExternalDirectories }),
      model: agentOptions.resolvedModel,
      ...(agentOptions.allowDefaultModel === true ? { allowDefaultModel: true } : {}),
      abortSignal: agentOptions.abortSignal,
      ...(agentOptions.validateSessionForDispatch === undefined ? {} : {
        validateSessionForDispatch: agentOptions.validateSessionForDispatch,
      }),
      childProcessEnv: agentOptions.childProcessEnv,
      providerOptions: agentOptions.providerOptions,
    });
  } catch (error) {
    if (agentOptions.abortSignal?.aborted === true) {
      throw error;
    }
    // Leave the original candidate in the caller's options for Phase 1 recovery.
    if (error instanceof SessionDiscardedBeforeDispatch) return;
    const safeErrorMessage = sanitizeSensitiveText(getErrorMessage(error));
    deps.warn('Session compaction failed; stopping before reusing the session', {
      step: step.name,
      provider: agentOptions.resolvedProvider,
      error: safeErrorMessage,
    });
    throw new Error(safeErrorMessage);
  }
}
