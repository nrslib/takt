import { getProvider } from '../../infra/providers/index.js';
import { resolveConfigValue, resolveNonWorkflowProviderOptions } from '../../infra/config/index.js';
import { resolveAssistantProviderModel } from '../interactive/assistantConfig.js';
import { resolveConversationFacets } from '../interactive/conversationFacets.js';
import type { AssistantCliOverrides } from '../../core/config/provider-resolution.js';
import type { ManagerConversationContext } from '../manager/conversationPlan.js';

export interface DirectorConversationPlan {
  cwd: string;
  ctx: ManagerConversationContext;
  systemPrompt: string;
}

export function createDirectorConversationPlan(configDirectory: string, overrides: AssistantCliOverrides): DirectorConversationPlan {
  // The daemon's global directory is the resolution base, never the launching repository.
  const cwd = configDirectory;
  const resolved = resolveAssistantProviderModel(cwd, overrides);
  if (resolved.provider === undefined) throw new Error('Director provider is not configured');
  const provider = getProvider(resolved.provider);
  if (provider.supportsStrictToolAllowlist !== true || !provider.supportedMcpTransports?.has('http')) {
    throw new Error(`Provider "${resolved.provider}" cannot enforce director MCP-only tool access`);
  }
  const lang = resolveConfigValue(cwd, 'language');
  const context = { projectDir: cwd, lang };
  const { persona, policy, knowledge, instruction } = resolveConversationFacets('director', context);
  const systemPrompt = [persona, policy, knowledge, instruction].map((facet) => facet.trim()).join('\n\n');
  const configured = resolved.runtimeManaged ? resolved.providerOptions
    : resolveNonWorkflowProviderOptions(cwd, undefined, undefined, resolved.provider);
  const providerOptions = resolved.provider === 'opencode'
    ? { ...configured, opencode: { ...configured?.opencode, skills: { enabled: false } } }
    : configured;
  return { cwd, systemPrompt,
    ctx: { provider, providerType: resolved.provider, model: resolved.model, lang,
      providerOptions } };
}
