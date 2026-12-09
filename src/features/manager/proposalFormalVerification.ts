import type { AssistantCliOverrides } from '../../core/config/provider-resolution.js';
import { resolveNonWorkflowProviderOptions } from '../../infra/config/index.js';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import { GoalSpecificationsSchema } from '../../infra/goals/schema.js';
import { getProvider } from '../../infra/providers/index.js';
import { getLabel } from '../../shared/i18n/index.js';
import { loadTemplate } from '../../shared/prompts/index.js';
import { resolveAssistantProviderModel } from '../interactive/assistantConfig.js';
import { getFormalSpecRetainedArtifactsMessage, loadFormalSpecVerifierConstraints } from '../interactive/formalSpecPrompts.js';
import {
  cleanupFormalSpecVerificationArtifacts, extractFormalSpecBlocks, runFormalSpecVerification, type FormalSpecBlocks,
} from '../interactive/formalSpecVerification.js';
import { resolveFormalSpecConfigurationWithoutPrompt } from '../interactive/taskInstructionFormat.js';

type Language = 'ja' | 'en';

async function checkProposal(
  proposal: PendingSummary, blocks: FormalSpecBlocks, language: Language, signal: AbortSignal, captureQuintTrace = false,
) {
  const heading = getLabel('manager.verifyProposalRevision', language, { revision: String(proposal.revision) });
  if (blocks.quint.length === 0 && blocks.alloy.length === 0) {
    return { message: [heading, getLabel('manager.verifyProposalNoSpecifications', language)].join('\n\n') };
  }
  const { modelCheckTimeoutSeconds } = resolveFormalSpecConfigurationWithoutPrompt(proposal.repositoryDirectory);
  const result = await runFormalSpecVerification(blocks, proposal.repositoryDirectory, { abortSignal: signal, modelCheckTimeoutSeconds, ...(captureQuintTrace ? { captureQuintTrace: true } : {}) });
  try {
    signal.throwIfAborted();
    const { quintTrace, ...diagnostics } = result;
    const details = '\x60\x60\x60json\n' + JSON.stringify(diagnostics, null, 2) + '\n\x60\x60\x60';
    return {
      message: [heading, details, getFormalSpecRetainedArtifactsMessage(result, language)].filter(Boolean).join('\n\n'),
      quintTrace: result.verificationStarted && result.verdict === 'passed' && result.quint.status === 'passed'
        ? quintTrace : undefined,
    };
  } finally {
    cleanupFormalSpecVerificationArtifacts(result);
  }
}

export async function verifySavedProposalSpecifications(proposal: PendingSummary, language: Language, signal: AbortSignal): Promise<string> {
  const { quint, alloy } = proposal.summary.specifications ?? {};
  return (await checkProposal(proposal, {
    quint: quint === undefined ? [] : [quint],
    alloy: alloy === undefined ? [] : [alloy],
  }, language, signal)).message;
}

async function generateQuintForProposal(
  proposal: PendingSummary, cwd: string, language: Language, signal: AbortSignal, overrides?: AssistantCliOverrides,
): Promise<string> {
  const { comments } = resolveFormalSpecConfigurationWithoutPrompt(proposal.repositoryDirectory);
  const resolved = resolveAssistantProviderModel(cwd, overrides);
  if (resolved.provider === undefined) throw new Error('Provider is not configured.');
  const provider = getProvider(resolved.provider);
  const { objective, acceptanceCriteria, outOfScope, constraints, specifications } = proposal.summary;
  const generator = provider.setup({ name: 'quint-proposal', systemPrompt: loadTemplate('goal_quint_generation', language, {
    comments, verifierConstraints: loadFormalSpecVerifierConstraints(language),
  }) });
  const result = await generator.call(JSON.stringify({
    repositoryDirectory: proposal.repositoryDirectory, objective, acceptanceCriteria, outOfScope, constraints, gherkin: specifications?.gherkin,
  }), {
    cwd, model: resolved.model, language, abortSignal: signal, permissionMode: 'readonly',
    internalAgentIsolation: 'strict-readonly', allowedTools: [],
    providerOptions: resolved.runtimeManaged ? resolved.providerOptions
      : resolveNonWorkflowProviderOptions(cwd, undefined, undefined, resolved.provider),
  });
  signal.throwIfAborted();
  if (result.status !== 'done') throw new Error(result.error ?? getLabel('manager.verifyProposalQuintGenerationFailed', language));
  const { quint, alloy } = extractFormalSpecBlocks(result.content);
  if (quint.length !== 1 || alloy.length > 0) throw new Error(getLabel('manager.verifyProposalQuintGenerationFailed', language));
  return GoalSpecificationsSchema.required({ quint: true }).parse({ quint: quint[0] }).quint;
}

export async function verifyQuintProposal(
  proposal: PendingSummary, cwd: string, language: Language, signal: AbortSignal, overrides?: AssistantCliOverrides,
): Promise<{ message: string; verified?: { quint: string; quintTrace: string } }> {
  const existing = proposal.summary.specifications?.quint;
  const source = existing ?? await generateQuintForProposal(proposal, cwd, language, signal, overrides);
  const { message, quintTrace } = await checkProposal(proposal, { quint: [source], alloy: [] }, language, signal, true);
  if (quintTrace === undefined || quintTrace === proposal.summary.specifications?.quintTrace) return { message };
  return { message, verified: { quint: source, quintTrace } };
}
