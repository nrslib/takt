import { z } from 'zod';
import type { AssistantCliOverrides } from '../../core/config/provider-resolution.js';
import { resolveNonWorkflowProviderOptions } from '../../infra/config/index.js';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import { GoalSpecificationsSchema } from '../../infra/goals/schema.js';
import { getProvider } from '../../infra/providers/index.js';
import { getLabel } from '../../shared/i18n/index.js';
import { loadTemplate } from '../../shared/prompts/index.js';
import { redactExecutionSecrets, redactExecutionValue } from '../../shared/utils/execution-secrets.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { resolveAssistantProviderModel } from '../interactive/assistantConfig.js';
import { getFormalSpecRetainedArtifactsMessage, loadFormalSpecVerifierConstraints } from '../interactive/formalSpecPrompts.js';
import {
  cleanupFormalSpecVerificationArtifacts, extractFormalSpecBlocks, runFormalSpecVerification,
  type FormalSpecVerificationResult, type QuintVerificationFeedback,
} from '../interactive/formalSpecVerification.js';
import { resolveFormalSpecConfigurationWithoutPrompt } from '../interactive/taskInstructionFormat.js';
import { toStrictManagerOutputSchema } from './outputSchema.js';

const MAX_REPAIRS = 2;
const quintSource = GoalSpecificationsSchema.required({ quint: true }).shape.quint;
const feedbackSchema = z.strictObject({
  decision: z.enum(['accept', 'repair', 'needs_clarification', 'cannot_repair']),
  source: z.string().nullable(),
  message: z.string().nullable(),
});
const feedbackOutput = toStrictManagerOutputSchema(feedbackSchema);

type Language = 'ja' | 'en';
type VerifiedModel = { quint: string; quintTrace: string };
type VerificationOutcome =
  | { kind: 'passed'; message: string; verified: VerifiedModel }
  | { kind: 'reported'; message: string }
  | { kind: 'checker_error' | 'needs_clarification' | 'cannot_repair' | 'retry_limit' | 'targets_changed' | 'feedback_error' | 'sensitive_source'; message: string };

type VerificationResultEvent = {
  kind: 'quint_proposal_verification_result';
  proposalId: string;
  revision: number;
  attempt: number;
  source: string;
  result: FormalSpecVerificationResult;
};

type Targets = NonNullable<QuintVerificationFeedback['targets']>;

interface VerificationOptions {
  cwd: string;
  language: Language;
  signal: AbortSignal;
  overrides?: AssistantCliOverrides;
  repair: boolean;
}

function proposalRequirements(proposal: PendingSummary) {
  const { objective, acceptanceCriteria, outOfScope, constraints, specifications } = proposal.summary;
  return {
    repositoryDirectory: proposal.repositoryDirectory, objective, acceptanceCriteria, outOfScope, constraints,
    gherkin: specifications?.gherkin,
  };
}

function createProposalModelAgent(
  options: VerificationOptions, comments: boolean, name: string, template: string,
) {
  const { cwd, language, signal, overrides } = options;
  const resolved = resolveAssistantProviderModel(cwd, overrides);
  if (resolved.provider === undefined) throw new Error('Provider is not configured.');
  const provider = getProvider(resolved.provider);
  const agent = provider.setup({ name, systemPrompt: loadTemplate(template, language, {
    comments, verifierConstraints: loadFormalSpecVerifierConstraints(language),
  }) });
  const providerOptions = resolved.runtimeManaged ? resolved.providerOptions
    : resolveNonWorkflowProviderOptions(cwd, undefined, undefined, resolved.provider);
  return async (input: unknown, outputSchema?: Record<string, unknown>) => {
    const response = await agent.call(JSON.stringify(redactExecutionValue(input)), {
      cwd, model: resolved.model, language, abortSignal: signal, permissionMode: 'readonly',
      internalAgentIsolation: 'strict-readonly', allowedTools: [], providerOptions,
      ...(outputSchema === undefined ? {} : { outputSchema }),
    });
    signal.throwIfAborted();
    return response;
  };
}

async function generateQuintForProposal(proposal: PendingSummary, options: VerificationOptions, comments: boolean): Promise<string> {
  const generate = createProposalModelAgent(options, comments, 'quint-proposal', 'goal_quint_generation');
  const response = await generate(proposalRequirements(proposal));
  const failure = getLabel('manager.verifyProposalQuintGenerationFailed', options.language);
  if (response.status !== 'done') throw new Error(response.error ?? failure);
  const { quint, alloy } = extractFormalSpecBlocks(response.content);
  if (quint.length !== 1 || alloy.length > 0) throw new Error(failure);
  return quintSource.parse(quint[0]);
}

async function interpretVerificationResult(
  proposal: PendingSummary, { result, ...event }: VerificationResultEvent, machinePassed: boolean,
  targets: Targets | undefined, options: VerificationOptions, comments: boolean,
) {
  const interpret = createProposalModelAgent(options, comments, 'quint-proposal-feedback', 'goal_quint_feedback');
  const response = await interpret({
    ...event,
    requirements: proposalRequirements(proposal),
    requiredTargets: targets,
    machinePassed,
    preserveCheckExpressions: result.quintFeedback?.assertionKeys !== undefined,
    modeledTargets: result.quintFeedback?.targets,
    diagnostics: result.quint,
    modelIssue: result.quintFeedback?.modelIssue,
  }, feedbackOutput);
  if (response.status !== 'done') return { kind: 'feedback_error' } as const;
  const parsed = feedbackSchema.safeParse(response.structuredOutput ?? parseFeedbackJson(response.content));
  if (!parsed.success) return { kind: 'feedback_error' } as const;
  const { decision, source, message } = parsed.data;
  if (decision === 'repair' && source !== null && source !== event.source && message === null && quintSource.safeParse(source).success) {
    return { kind: decision, source } as const;
  }
  if (decision === 'accept' && machinePassed && source === null && message === null) return { kind: decision } as const;
  if ((decision === 'needs_clarification' || decision === 'cannot_repair') && source === null
    && message !== null && message.trim() !== '' && message.length <= 1000) {
    return { kind: decision, message: sanitizeSensitiveText(message.trim()) } as const;
  }
  return { kind: 'feedback_error' } as const;
}

function parseFeedbackJson(content: string): unknown {
  try { return JSON.parse(content) as unknown; }
  catch { return undefined; }
}

function missingTargets(required: Targets | undefined, actual: Targets | undefined): boolean {
  if (required === undefined || actual === undefined) return false;
  return required.invariants.some((name) => !actual.invariants.includes(name))
    || required.temporal.some((name) => !actual.temporal.includes(name))
    || required.scenarios.some((name) => !actual.scenarios.includes(name));
}

function resultMessage(
  event: VerificationResultEvent, language: Language,
): string {
  const diagnostics = redactExecutionValue({ ...event.result, quintTrace: undefined, quintFeedback: undefined });
  const heading = getLabel('manager.verifyProposalRevision', language, { revision: String(event.revision) });
  const details = '```json\n' + JSON.stringify(diagnostics, null, 2) + '\n```';
  return [heading, details, getFormalSpecRetainedArtifactsMessage(diagnostics, language)].filter(Boolean).join('\n\n');
}

export async function verifyQuintProposal(
  proposal: PendingSummary, options: VerificationOptions,
): Promise<VerificationOutcome> {
  const { repair, language, signal } = options;
  const { comments, modelCheckTimeoutSeconds } = resolveFormalSpecConfigurationWithoutPrompt(proposal.repositoryDirectory);
  let source = proposal.summary.specifications?.quint ?? await generateQuintForProposal(proposal, options, comments);
  let requiredTargets: Targets | undefined;
  let requiredAssertions: QuintVerificationFeedback['assertionKeys'];
  for (let attempt = 1; ; attempt++) {
    if (repair && redactExecutionSecrets(source) !== source) {
      return { kind: 'sensitive_source', message: getLabel('manager.verifyProposalRevision', language, { revision: String(proposal.revision) }) };
    }
    const result = await runFormalSpecVerification({ quint: [source], alloy: [] }, proposal.repositoryDirectory, {
      abortSignal: signal, modelCheckTimeoutSeconds, captureQuintTrace: true,
      ...(repair ? { captureQuintFeedback: true } : {}),
    });
    const event: VerificationResultEvent = {
      kind: 'quint_proposal_verification_result', proposalId: proposal.proposalId, revision: proposal.revision, attempt, source, result,
    };
    try {
      signal.throwIfAborted();
      const message = resultMessage(event, language);
      const { quintTrace, quint, quintFeedback } = event.result;
      const passed = result.verificationStarted && result.verdict === 'passed' && quint.status === 'passed' && quintTrace !== undefined;
      if (!repair) {
        return passed && quintTrace !== proposal.summary.specifications?.quintTrace
          ? { kind: 'passed', message, verified: { quint: source, quintTrace } }
          : { kind: 'reported', message };
      }
      const currentAssertions = quintFeedback?.assertionKeys;
      if (missingTargets(requiredTargets, quintFeedback?.targets) || requiredAssertions !== undefined && currentAssertions !== undefined
        && Object.entries(requiredAssertions).some(([name, key]) => currentAssertions[name] !== key)) {
        return { kind: 'targets_changed', message };
      }
      const machinePassed = passed && quint.verify?.status === 'passed' && quintFeedback?.targets !== undefined;
      if (!machinePassed && quintFeedback?.modelIssue === undefined) return { kind: 'checker_error', message };
      requiredTargets ??= quintFeedback?.targets;
      requiredAssertions ??= currentAssertions;
      const feedback = await interpretVerificationResult(proposal, event, machinePassed, requiredTargets, options, comments);
      switch (feedback.kind) {
        case 'accept':
          return machinePassed ? { kind: 'passed', message, verified: { quint: source, quintTrace } } : { kind: 'feedback_error', message };
        case 'repair':
          if (attempt > MAX_REPAIRS) return { kind: 'retry_limit', message };
          source = feedback.source;
          break;
        case 'needs_clarification':
        case 'cannot_repair':
          return { kind: feedback.kind, message: [feedback.message, message].join('\n\n') };
        case 'feedback_error':
          return { kind: feedback.kind, message };
      }
    } finally {
      cleanupFormalSpecVerificationArtifacts(result);
    }
  }
}
