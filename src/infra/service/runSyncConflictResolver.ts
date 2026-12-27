import type { AgentResponse } from '../../core/models/index.js';
import { loadTemplate } from '../../shared/prompts/index.js';
import { withProgressNotesGuidance } from '../../shared/prompts/progress-notes.js';
import {
  getLanguage,
  resolveConfigValues,
  resolveNonWorkflowProviderModel,
  resolveNonWorkflowProviderOptions,
} from '../config/index.js';
import { getProvider, type ProviderCallOptions } from '../providers/index.js';
import { buildProviderRuntimeSystemPrompt } from '../providers/runtimeSystemPrompt.js';
import type { ProviderType, StreamCallback } from '../../shared/types/provider.js';

interface RunSyncConflictResolverOptions {
  abortSignal?: AbortSignal;
  projectCwd: string;
  cwd: string;
  originalInstruction: string;
  onStream?: ProviderCallOptions['onStream'];
  createProviderStream?: (provider: ProviderType, model: string | undefined) => StreamCallback | undefined;
}

async function autoApproveToolRequest(request: { input: Record<string, unknown> }) {
  return { behavior: 'allow' as const, updatedInput: request.input };
}

export async function runSyncConflictResolver(
  options: RunSyncConflictResolverOptions,
): Promise<AgentResponse> {
  const lang = getLanguage();
  const systemPrompt = loadTemplate('sync_conflict_resolver_system_prompt', lang);
  const prompt = loadTemplate('sync_conflict_resolver_message', lang, {
    originalInstruction: options.originalInstruction,
  });
  const config = resolveConfigValues(options.projectCwd, ['syncConflictResolver']);
  const resolvedProviderModel = resolveNonWorkflowProviderModel(options.projectCwd);

  if (!resolvedProviderModel.provider) {
    throw new Error('No provider configured. Set "provider" in ~/.takt/config.yaml');
  }

  const onPermissionRequest = config.syncConflictResolver?.autoApproveTools
    ? autoApproveToolRequest
    : undefined;

  // A runtime-v1 `defaults` profile owns its options; the legacy path keeps resolving
  // `provider_options` so provider/model/options come from one source.
  const providerOptions = resolvedProviderModel.runtimeManaged
    ? resolvedProviderModel.providerOptions
    : resolveNonWorkflowProviderOptions(
      options.projectCwd,
      undefined,
      undefined,
      resolvedProviderModel.provider,
    );
  const provider = getProvider(resolvedProviderModel.provider);
  const resolvedSystemPrompt = withProgressNotesGuidance(buildProviderRuntimeSystemPrompt(systemPrompt, lang, provider.getRuntimeInstructions()), lang);
  const agent = provider.setup({ name: 'conflict-resolver', systemPrompt: resolvedSystemPrompt });

  return agent.call(prompt, {
    cwd: options.cwd,
    projectCwd: options.projectCwd,
    ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
    model: resolvedProviderModel.model,
    permissionMode: resolvedProviderModel.permissionMode ?? 'edit',
    providerOptions,
    onPermissionRequest,
    onStream: options.createProviderStream?.(resolvedProviderModel.provider, resolvedProviderModel.model)
      ?? options.onStream,
  });
}
