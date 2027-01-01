import type { KnownBlock } from '@slack/types';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import { getLabel } from '../../shared/i18n/index.js';
import { formatCompatibility, formatSummaryList, formatGoalSpecifications, formatGoalRevision } from './summaryDisplay.js';
import type { SlackClient, SlackThread } from '../../infra/slack/client.js';
import type { ConversationCommand, ConversationInput, ConversationOpen, ConversationState } from './conversationPort.js';
import { ConversationError } from './conversationErrors.js';
import { proposalOperationError } from './conversationProposals.js';

export const SLACK_GOAL_APPROVE = 'takt_goal_approve';
export const SLACK_GOAL_VERIFY_QUINT = 'takt_goal_verify_quint';
export const SLACK_GOAL_DISMISS = 'takt_goal_dismiss';
export const SLACK_GOAL_ISSUE_CANCEL = 'takt_goal_issue_cancel';
const SLACK_GOAL_ISSUE_CREATE = 'takt_goal_issue_create';
const SLACK_GOAL_ISSUE_SKIP = 'takt_goal_issue_skip';

export function isSlackGoalProposalAction(action: string): boolean {
  return [SLACK_GOAL_APPROVE, SLACK_GOAL_VERIFY_QUINT, SLACK_GOAL_DISMISS, SLACK_GOAL_ISSUE_CREATE, SLACK_GOAL_ISSUE_SKIP, SLACK_GOAL_ISSUE_CANCEL].includes(action);
}

export async function receiveSlackGoalProposalAction(input: {
  actionId: string; value: string; endpoint: SlackThread & { messageTs?: string }; resolved: ConversationOpen;
  client: SlackClient; conversation: ConversationInput; language: 'ja' | 'en';
}): Promise<ConversationCommand | undefined> {
  const { actionId, value, endpoint, resolved, client, conversation, language } = input;
  const proposal = parseSlackGoalProposal(value);
  if (proposal === undefined || proposal.conversationId !== resolved.conversationId) return undefined;
  if (actionId === SLACK_GOAL_DISMISS) return { kind: 'dismiss_summary', ...proposal };
  if (actionId === SLACK_GOAL_VERIFY_QUINT) return { kind: 'verify_summary_quint', ...proposal };
  if (actionId === SLACK_GOAL_ISSUE_CREATE || actionId === SLACK_GOAL_ISSUE_SKIP) {
    return { kind: 'approve_summary', ...proposal, requirePending: true, createIssue: actionId === SLACK_GOAL_ISSUE_CREATE };
  }
  if (actionId === SLACK_GOAL_ISSUE_CANCEL && endpoint.messageTs !== undefined) {
    const text = getLabel('manager.summary.issueCancelled', language);
    await client.updateMessage({ channelId: endpoint.channelId, parentTs: endpoint.messageTs }, text,
      [{ type: 'section', text: { type: 'plain_text', text } }]);
    return undefined;
  }
  if (actionId !== SLACK_GOAL_APPROVE) return undefined;
  const state = await readProposalState(conversation, resolved);
  const pending = state.proposals.find((candidate) => candidate.proposalId === proposal.proposalId && candidate.revision === proposal.revision);
  if (pending === undefined) {
    await client.postThreadMessage(endpoint, proposalOperationError(state, proposal.proposalId, proposal.revision, language));
    return undefined;
  }
  if (pending.goalRevision !== undefined) return { kind: 'approve_summary', ...proposal, requirePending: true };
  const question = getLabel('manager.summary.issueQuestion', language);
  await client.postThreadMessage(endpoint, question, [
    { type: 'section', text: { type: 'plain_text', text: question } },
    { type: 'actions', elements: [
      { type: 'button', action_id: SLACK_GOAL_ISSUE_CREATE, text: { type: 'plain_text', text: getLabel('manager.summary.issueCreate', language) }, value },
      { type: 'button', action_id: SLACK_GOAL_ISSUE_SKIP, style: 'primary', text: { type: 'plain_text', text: getLabel('manager.summary.issueSkip', language) }, value },
      { type: 'button', action_id: SLACK_GOAL_ISSUE_CANCEL, text: { type: 'plain_text', text: getLabel('manager.summary.issueCancel', language) }, value },
    ] },
  ]);
  return undefined;
}

async function readProposalState(conversation: ConversationInput, resolved: ConversationOpen): Promise<ConversationState> {
  const opened = await conversation.open(resolved, { async deliver(_id, output) {
    if (output.kind === 'snapshot') output.read.cancel();
    return { kind: 'delivered' };
  } });
  try {
    for await (const item of opened.read.items) {
      if (item.kind === 'state') return item.state;
    }
    throw new ConversationError('stale_summary');
  } finally { opened.read.cancel(); conversation.detach(opened.attachmentId); }
}

export function parseSlackGoalProposal(value: string): { conversationId: string; proposalId: string; revision: number } | undefined {
  let decoded: unknown;
  try { decoded = JSON.parse(value) as unknown; } catch { return undefined; }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return undefined;
  const fields = decoded as Record<string, unknown>;
  if (Object.keys(fields).length !== 3 || typeof fields.proposalId !== 'string' || fields.proposalId.length === 0 || typeof fields.conversationId !== 'string' || !Number.isSafeInteger(fields.revision)
    || (fields.revision as number) < 1) return undefined;
  return { conversationId: fields.conversationId, proposalId: fields.proposalId, revision: fields.revision as number };
}

export function buildSlackGoalProposal(conversationId: string, pending: PendingSummary, language: 'ja' | 'en',
  dismissLabel?: string): { text: string; blocks: KnownBlock[] }[] {
  const summary = pending.summary;
  const sections = [
    ...(pending.managerId === undefined ? [] : [`${getLabel('manager.summary.manager', language)}: ${pending.managerId}`]),
    `${getLabel('manager.summary.repository', language)}: ${pending.repositoryDirectory}`,
    `${getLabel('manager.summary.objective', language)}:\n${summary.objective}`,
    `${getLabel('manager.summary.outOfScope', language)}:\n${formatSummaryList(summary.outOfScope, language)}`,
    `${getLabel('manager.summary.acceptanceCriteria', language)}:\n${formatSummaryList(summary.acceptanceCriteria, language)}`,
    formatCompatibility(summary, language),
    `${getLabel('manager.summary.constraints', language)}:\n${formatSummaryList(summary.constraints, language)}`,
    ...formatGoalSpecifications(summary.specifications),
  ];
  if (summary.startBranch !== undefined) sections.push(`${getLabel('manager.summary.startBranch', language)}: ${summary.startBranch}`);
  if (summary.integrationBranch !== undefined) sections.push(`${getLabel('manager.summary.integrationBranch', language)}: ${summary.integrationBranch}`);
  if (pending.goalRevision !== undefined) sections.splice(0, sections.length, formatGoalRevision(pending, language));
  const messages: { text: string; blocks: KnownBlock[] }[] = [];
  let fragments: string[] = [];
  const flush = () => {
    messages.push({ text: fragments.join('\n'), blocks: fragments.map((text) => ({ type: 'section', text: { type: 'plain_text', text } })) });
    fragments = [];
  };
  for (const section of sections) {
    for (let offset = 0; offset < section.length;) {
      let end = Math.min(offset + 2900, section.length);
      const last = section.charCodeAt(end - 1);
      if (end < section.length && last >= 0xd800 && last <= 0xdbff) end--;
      fragments.push(section.slice(offset, end));
      if (fragments.length === 10) flush();
      offset = end;
    }
  }
  flush();
  const final = messages.at(-1)!;
  if (final.text.length === 0) final.text = getLabel('manager.makeGoalDescription', language);
  const value = JSON.stringify({ conversationId, proposalId: pending.proposalId, revision: pending.revision });
  final.blocks.push({ type: 'actions', elements: [
    { type: 'button', action_id: SLACK_GOAL_APPROVE, text: { type: 'plain_text', text: getLabel(pending.goalRevision === undefined ? 'manager.slackGoalApprove' : 'director.revisionApprove', language) }, value },
    { type: 'button', action_id: SLACK_GOAL_VERIFY_QUINT, text: { type: 'plain_text', text: getLabel('manager.verifyProposalQuintAction', language) }, value },
    { type: 'button', action_id: SLACK_GOAL_DISMISS, text: { type: 'plain_text', text: dismissLabel ?? getLabel('manager.slackGoalDismiss', language) }, value },
  ] });
  return messages;
}
