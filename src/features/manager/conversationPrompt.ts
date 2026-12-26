import type { ManagerGoalSummary } from '../../infra/goals/schema.js';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import type { ManagerImageAttachmentReference } from '../../shared/types/image-attachments.js';
import type { ManagerRuntimeAssignment } from './runtimeAssignmentSelection.js';
import type { ManagerDelegationRef } from '../../core/daemon/managerResult.js';
import type { TurnEvent } from '../../core/daemon/events.js';
import { loadTemplate, renderTemplate } from '../../shared/prompts/index.js';
import { buildManagerEventPrompt } from '../daemon/inboxEvent.js';

interface ManagerSystemPromptInput {
  lang: 'ja' | 'en';
  facets: { persona: string; policy: string; knowledge: string; instruction: string };
  repository: string;
  mainMerge: string;
  concurrency: number;
  runtimeAssignments: readonly { repositoryDirectory: string; assignments: readonly ManagerRuntimeAssignment[] }[];
}

export function buildManagerSystemPrompt(input: ManagerSystemPromptInput): string {
  const { lang, facets } = input;
  return [
    loadTemplate('manager_system_context', lang).trim(),
    facets.persona.trim(), facets.policy.trim(), facets.knowledge.trim(),
    renderTemplate(facets.instruction.trim(), {}),
    loadTemplate('manager_runtime_settings', lang, {
      repository: JSON.stringify(input.repository),
      mainMerge: JSON.stringify(input.mainMerge),
      concurrency: String(input.concurrency),
      runtimeAssignments: JSON.stringify(input.runtimeAssignments),
    }).trim(),
  ].join('\n\n');
}

export function proposalForPrompt<T extends { summary: ManagerGoalSummary }>(proposal: T): T {
  if (proposal.summary.specifications?.quintTrace === undefined) return proposal;
  const specifications = { ...proposal.summary.specifications };
  delete specifications.quintTrace;
  return { ...proposal, summary: { ...proposal.summary, specifications } };
}

export function buildManagerTurnPrompt(input: {
  lang: 'ja' | 'en';
  event: TurnEvent & { unreadableGoalIds?: readonly string[] };
  directorProposals?: readonly PendingSummary[];
  managerProposals?: readonly PendingSummary[];
  attachedProposal?: PendingSummary;
  availableManagerResults?: readonly ManagerDelegationRef[];
  managerResultLookupFailed?: true;
  question?: string;
  interruptedMessage?: string | null;
  imageAttachments?: readonly ManagerImageAttachmentReference[];
}): string {
  const { lang, event } = input;
  let kind: string = event.kind;
  let body: string;
  const batch = event.kind === 'human_command' && event.command.kind === 'message' && event.command.requestProposalBatch === true;
  switch (event.kind) {
    case 'goal_revised':
      body = JSON.stringify(event);
      break;
    case 'human_command':
      if (event.command.kind !== 'message') throw new Error('Only message commands start model turns');
      body = JSON.stringify({ speaker: event.speaker, text: event.command.text,
        ...(input.attachedProposal === undefined ? {} : { attachedProposal: proposalForPrompt(input.attachedProposal) }),
        ...(input.directorProposals === undefined ? {} : { proposals: input.directorProposals.map(proposalForPrompt) }),
        ...(input.managerProposals === undefined ? {} : { proposals: input.managerProposals.map(proposalForPrompt) }),
        ...(input.availableManagerResults === undefined || input.availableManagerResults.length === 0 ? {} : { availableManagerResults: input.availableManagerResults }),
        ...(input.managerResultLookupFailed ? { managerResultLookupFailed: true } : {}),
        ...(event.command.requestProposal === true ? { requestProposal: true } : {}),
        ...(event.command.requestProposalBatch === true ? { requestProposalBatch: true } : {}),
        ...(event.command.goalProposalRequest === undefined ? {} : { goalProposalRequest: event.command.goalProposalRequest }),
      });
      break;
    case 'director_message':
      if (event.inquiryAnswer !== undefined) {
        kind = 'inquiry_answered';
        body = JSON.stringify({ goalId: null, ...event.inquiryAnswer });
      } else {
        const origin = event.origin ?? 'unknown';
        kind = event.registration === undefined ? `director_message_${origin}` : 'director_goal_registration';
        body = JSON.stringify({ origin, directorConversationId: event.directorConversationId,
          ...(event.registration === undefined ? { text: event.text } : { registration: proposalForPrompt(event.registration) }),
          ...(event.repositoryDirectory === undefined ? {} : { repositoryDirectory: event.repositoryDirectory }),
        });
      }
      break;
    case 'manager_result':
      body = JSON.stringify(event);
      break;
    case 'goal_resumed':
      kind = `goal_resumed_${event.origin ?? 'unknown'}`;
      body = buildManagerEventPrompt(event);
      break;
    case 'inquiry_answered':
      body = JSON.stringify({ ...event, ...(input.question === undefined ? {} : { question: input.question }) });
      break;
    case 'inquiry_answer': throw new Error('Inquiry answers must be saved before model delivery');
    default: body = buildManagerEventPrompt(event);
  }
  return [
    ...(input.interruptedMessage == null ? [] : [renderTemplate(loadTemplate('manager_turn_interrupted', lang).trim(), { body: input.interruptedMessage })]),
    loadTemplate('manager_turn', lang, { [kind]: true, body, proposalDiscussion: input.attachedProposal !== undefined,
      managerProposalActions: input.managerProposals !== undefined && !batch,
      managerProposalBatch: input.managerProposals !== undefined && batch,
      directorProposalBatch: input.managerProposals === undefined && batch }).trim(),
    ...(input.imageAttachments?.length ? [`Image attachments: ${JSON.stringify(input.imageAttachments)}`] : []),
  ].join('\n\n');
}
