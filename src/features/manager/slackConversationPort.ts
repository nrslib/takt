import { realpath } from 'node:fs/promises';
import { AsyncCommand } from '../../infra/daemon/command.js';
import { buildSafeGitEnvironment } from '../../infra/task/git-environment.js';
import type { GoalQuestion } from '../../infra/goals/schema.js';
import type { ManagerAssignment } from './startupResolution.js';
import { randomUUID } from 'node:crypto';
import { conversationId } from '../../infra/conversations/identity.js';
import type { ConversationAssignment, PendingSummary } from '../../infra/conversations/schema.js';
import type { SlackClient, SlackDeliveryResult, SlackThread } from '../../infra/slack/client.js';
import { getLabel } from '../../shared/i18n/index.js';
import type { GoalProposalRequest } from '../../shared/types/goal-proposal-request.js';
import { containsSlackPrBodyCommand, escapeSlackMentions, SLACK_MARKDOWN_LIMIT } from '../../shared/utils/slackText.js';
import { conversationErrorResult } from './conversationErrors.js';
import type { ConversationDelivery, ConversationInput, ConversationPort, ConversationCommand, QuestionTarget } from './conversationPort.js';
import { SlackInquiryBindings, slackInquiryKey } from '../../infra/slack/inquiryBindings.js';
import { questionDiscussionMessage, type PendingQuestion } from './inquiryAnswer.js';
import { buildSlackInquiry, parseSlackInquiryReply, SLACK_INQUIRY_ACTION } from './slackInquiryBlocks.js';
import { createSlackInquiryDelivery } from './slackInquiryDelivery.js';
import { formatGoalName } from './goalDisplay.js';
import { buildSlackGoalProposal, isSlackGoalProposalAction, receiveSlackGoalProposalAction } from './slackGoalProposal.js';
import type { MarkdownBlock } from '@slack/types';
import { makeGoalRequest, parseGoalProposalRequest } from './goalProposalRequest.js';
import { formatUnconfirmedIssue } from './registrationIssueOutcome.js';

export { SLACK_GOAL_APPROVE, SLACK_GOAL_DISMISS, SLACK_GOAL_VERIFY_QUINT } from './slackGoalProposal.js';

export interface SlackEndpoint extends SlackThread { teamId: string; userId: string; messageTs?: string }


export function createSlackConversationPort(options: {
  repositoryDirectory: string; configDirectory: string; resolveAssignment(): Promise<ManagerAssignment>; channelId: string; input: ConversationInput; client: SlackClient; language: 'ja' | 'en';
}) {
  const targets = new Map<string, { endpoint: SlackEndpoint; attachmentId: string; conversationId: string;
    proposalMode: GoalProposalRequest['mode'] | undefined; beforeRevision?: number;
    batchPosting?: Promise<SlackDeliveryResult>; batchReplyStarted?: true;
    redisplay?: { revision: number; stateSequence: number; proposals: readonly PendingSummary[] };
    verification?: { proposalId: string; revision: number }; verifiedProposal?: PendingSummary }>();
  const attachments = new Set<string>();
  const bindings = new SlackInquiryBindings(options.configDirectory, options.repositoryDirectory);
  const inquiryDelivery = createSlackInquiryDelivery({ ...options, bindings, source: 'Manager' });
  const messageFor = (current: { pending: PendingQuestion }) => {
    return buildSlackInquiry(current.pending, options.language, randomUUID(), 'Manager');
  };
  let accepting = true;
  const detach = (id: string): void => { attachments.delete(id); options.input.detach(id); };
  const postProposal = async (endpoint: SlackEndpoint, id: string, pending: PendingSummary) => {
    for (const message of buildSlackGoalProposal(id, pending, options.language)) {
      const result = await options.client.postThreadMessage(endpoint, message.text, message.blocks);
      if (result.kind !== 'delivered') return result;
    }
    return { kind: 'delivered' } as const;
  };
  const postProposals = async (endpoint: SlackEndpoint, id: string, proposals: readonly PendingSummary[],
    beforeRevision: number | undefined): Promise<SlackDeliveryResult> => {
    let failure: Extract<SlackDeliveryResult, { kind: 'unavailable' }> | undefined;
    for (const proposal of proposals) {
      if (beforeRevision !== undefined && proposal.revision <= beforeRevision) continue;
      const result = await postProposal(endpoint, id, proposal);
      if (result.kind === 'unavailable') failure ??= result;
    }
    return failure ?? { kind: 'delivered' };
  };
  const ownsInquiry = (target: QuestionTarget, assignment: ConversationAssignment): boolean => target.goalId === null
    ? conversationId(target.owner) === conversationId(assignment)
    : target.repositoryDirectory === options.repositoryDirectory;
  const matchesInquiryRepository = async (target: QuestionTarget, question: GoalQuestion, assignment: ConversationAssignment): Promise<boolean> => {
    if (!ownsInquiry(target, assignment)) return false;
    if (target.goalId !== null || question.operation === undefined) return true;
    const cwd = question.operation.cwd;
    const result = await new AsyncCommand().run({ executable: 'git', args: ['rev-parse', '--show-toplevel'], cwd,
      env: await buildSafeGitEnvironment(cwd, { allowGitHooks: false, allowGitFilters: false }), maxOutputBytes: 16 * 1024 },
    { signal: new AbortController().signal, timeoutMs: 5000 });
    if (result.code !== 0 || result.truncated) throw new Error('Cannot resolve inquiry repository');
    return await realpath(Buffer.from(result.stdout).toString('utf8').replace(/\r?\n$/u, '')) === options.repositoryDirectory;
  };
  const findInquiryBinding = (channelId: string, parentTs: string) => bindings.find(channelId, parentTs);
  const resolveEndpoint = (endpoint: SlackEndpoint, assignment: ConversationAssignment) => {
    const key = JSON.stringify([endpoint.teamId, endpoint.channelId, endpoint.parentTs]);
    return { conversationId: conversationId(assignment), assignment,
      binding: { port: 'slack', key, counterpart: { namespace: 'slack-thread', id: key } },
      speaker: { namespace: 'slack-user', id: JSON.stringify([endpoint.teamId, endpoint.userId]) } };
  };
  const resolveInquiryEndpoint = async (endpoint: SlackEndpoint, target: QuestionTarget) =>
    target.goalId === null && target.owner.kind === 'workspace'
      ? resolveEndpoint(endpoint, target.owner) : port.resolve(endpoint);
  const loadInquiry = async (endpoint: SlackEndpoint, target: QuestionTarget, questionId: string) => {
    if (endpoint.channelId !== options.channelId) return undefined;
    const resolved = await resolveInquiryEndpoint(endpoint, target);
    const { assignment } = resolved;
    if (!ownsInquiry(target, assignment)) return undefined;
    const opened = await options.input.open(resolved, port.delivery);
    try {
      for await (const item of opened.read.items) {
        if (item.kind === 'inquiry' && item.inquiry.question.id === questionId
          && slackInquiryKey(item.inquiry.target, questionId) === slackInquiryKey(target, questionId)) {
          const question = item.inquiry.question;
          if (question.status !== 'pending' || question.recipient !== 'human' || !await matchesInquiryRepository(target, question, assignment)) return undefined;
          const pending: PendingQuestion = target.goalId === null ? { ...target, question }
            : { ...target, question, objective: item.inquiry.objective ?? question.body };
          return { pending, conversationId: resolved.conversationId };
        }
      }
      return undefined;
    } finally { opened.read.cancel(); options.input.detach(opened.attachmentId); }
  };
  const port: ConversationPort<SlackEndpoint> = {
    async resolve(endpoint) {
      const current = await options.resolveAssignment();
      const assignment: ConversationAssignment = current.kind === 'workspace'
        ? { kind: 'workspace', workspaceId: current.workspaceId }
        : { kind: 'repository', repositoryDirectory: current.repositoryDirectory };
      return resolveEndpoint(endpoint, assignment);
    },
    delivery: {
      async deliver(currentConversationId, output, version) {
        if (output.kind === 'snapshot') {
          output.read.cancel();
        }
        if (output.kind === 'inquiry') {
          if (!accepting) return { kind: 'unavailable', reason: 'Slack port closed' };
          const assignment = await options.resolveAssignment();
          if (currentConversationId !== conversationId(assignment) || !await matchesInquiryRepository(output.target, output.question, assignment)) return { kind: 'delivered' };
          return inquiryDelivery.deliver(output.target, output.question, async () => {
            const current = await options.resolveAssignment();
            return accepting && currentConversationId === conversationId(current);
          });
        }
        if ((output.kind === 'running' || output.kind === 'pending') && version.operationId !== null) {
          const target = targets.get(version.operationId);
          if (target === undefined || target.conversationId !== currentConversationId
            || output.state.conversationId !== currentConversationId) return { kind: 'delivered' };
          if (output.kind === 'running') {
            target.beforeRevision = output.state.revision;
            if (target.redisplay !== undefined && target.redisplay.stateSequence < version.stateSequence) delete target.redisplay;
            return { kind: 'delivered' };
          }
          if (target.verification !== undefined) {
            const { proposalId, revision } = target.verification;
            target.verifiedProposal = output.state.proposals.find((proposal) =>
              proposal.proposalId === proposalId && proposal.revision > revision);
            return { kind: 'delivered' };
          }
          if (target.proposalMode === undefined) return { kind: 'delivered' };
          const beforeRevision = target.beforeRevision;
          if (target.proposalMode === 'batch') {
            // Capture the posting before any Slack call can yield to result delivery.
            target.batchPosting ??= Promise.resolve().then(() =>
              postProposals(target.endpoint, currentConversationId, output.state.proposals, beforeRevision));
            return target.batchPosting;
          }
          if (beforeRevision === version.revision && output.state.revision === version.revision
            && (target.redisplay === undefined || target.redisplay.stateSequence < version.stateSequence)) {
            target.redisplay = { revision: version.revision, stateSequence: version.stateSequence, proposals: output.state.proposals };
          }
          const posted = await postProposals(target.endpoint, currentConversationId, output.state.proposals, beforeRevision);
          if (posted.kind === 'unavailable') {
            if (targets.get(version.operationId) === target) {
              targets.delete(version.operationId);
              detach(target.attachmentId);
            }
            return posted;
          }
          target.beforeRevision = output.state.revision;
          return { kind: 'delivered' };
        }
        if (output.kind !== 'result' || version.operationId !== output.operationId) return { kind: 'delivered' };
        const target = targets.get(output.operationId);
        if (target === undefined || target.conversationId !== currentConversationId) return { kind: 'delivered' };
        if (target.proposalMode === 'batch') {
          if (target.batchReplyStarted === true) return { kind: 'delivered' };
          target.batchReplyStarted = true;
        } else targets.delete(output.operationId);
        try {
          if (target.batchPosting !== undefined && (await target.batchPosting).kind === 'unavailable') {
            return await options.client.postThreadMessage(target.endpoint, getLabel('manager.slack.batchApprovalDeliveryFailed', options.language));
          }
          if (output.result.kind === 'reply') {
            const { reopenProposal } = output;
            const { redisplay } = target;
            const reopened = reopenProposal !== undefined && redisplay !== undefined
              && redisplay.revision === version.revision && redisplay.stateSequence < version.stateSequence
              ? redisplay.proposals.find(({ proposalId, revision }) =>
                proposalId === reopenProposal.proposalId && revision === reopenProposal.revision) : undefined;
            const proposal = target.verifiedProposal ?? reopened;
            if (proposal !== undefined) {
              const posted = await postProposal(target.endpoint, currentConversationId, proposal);
              if (posted.kind !== 'delivered') return posted;
            }
          }
          if (output.result.kind === 'goal_registered') {
            const goal = output.result.goal;
            const message = getLabel('manager.goalRegistered', options.language,
              { name: formatGoalName(goal.objective), id: goal.id, branch: goal.branch });
            const issue = goal.trackingIssue === undefined ? undefined : getLabel('manager.trackingIssue', options.language, { url: goal.trackingIssue.url });
            const warning = output.result.skippedTrackingIssue === undefined ? undefined : formatUnconfirmedIssue(output.result.skippedTrackingIssue, options.language);
            return await options.client.postThreadMessage(target.endpoint, [message, issue, warning].filter((part) => part !== undefined).join('\n'));
          }
          if (output.result.kind !== 'reply' && output.result.kind !== 'notice' && output.result.kind !== 'error') return { kind: 'delivered' };
          const text = escapeSlackMentions(containsSlackPrBodyCommand(output.result.message)
            ? getLabel('manager.slack.failureDetailOmitted', options.language) : output.result.message);
          const blocks: MarkdownBlock[] | undefined = text.length <= SLACK_MARKDOWN_LIMIT ? [{ type: 'markdown', text }] : undefined;
          return await options.client.postThreadMessage(target.endpoint, text, blocks);
        } finally {
          if (target.proposalMode === 'batch') targets.delete(output.operationId);
          detach(target.attachmentId);
        }
      },
    },
  };
  const submitCommand = async (endpoint: SlackEndpoint, command: ConversationCommand, expectedConversationId?: string, requestId: string = randomUUID(), discussionTarget?: QuestionTarget): Promise<void> => {
    if (!accepting || endpoint.channelId !== options.channelId) return;
    let attachmentId: string | undefined;
    let ownedOperationId: string | undefined;
    let admitted!: () => void;
    const admission = new Promise<void>((resolve) => { admitted = resolve; });
    // A fast executor may publish its result before submit returns its operation ID.
    const delivery: ConversationDelivery = { deliver: async (...args) => {
      await admission;
      const [, output, outputVersion] = args;
      if ((output.kind === 'running' || output.kind === 'pending' || output.kind === 'result') && outputVersion.operationId !== ownedOperationId) {
        return { kind: 'delivered' };
      }
      return port.delivery.deliver(...args);
    } };
    try {
      const inquiryTarget = command.kind === 'answer_question' ? command.target : discussionTarget;
      const resolved = inquiryTarget === undefined ? await port.resolve(endpoint) : await resolveInquiryEndpoint(endpoint, inquiryTarget);
      if (inquiryTarget !== undefined && !ownsInquiry(inquiryTarget, resolved.assignment)) return;
      if (expectedConversationId !== undefined && resolved.conversationId !== expectedConversationId) return;
      if (command.kind === 'answer_question') {
        const key = JSON.stringify([endpoint.teamId, endpoint.channelId]);
        resolved.binding = { port: 'slack-inquiry', key, counterpart: { namespace: 'slack-channel', id: key } };
      }
      if (!accepting) return;
      const opened = await options.input.open(resolved, delivery);
      attachmentId = opened.attachmentId;
      attachments.add(attachmentId);
      opened.read.cancel();
      if (!accepting) return;
      const submission = await options.input.submit({ attachmentId, requestId, speaker: resolved.speaker,
        command });
      if (submission.kind === 'accepted') {
        if (submission.terminalReplay === true || targets.has(submission.operationId)) return;
        ownedOperationId = submission.operationId;
        const proposalMode = command.kind === 'message' ? command.goalProposalRequest?.mode : undefined;
        targets.set(submission.operationId, { endpoint, attachmentId, conversationId: resolved.conversationId, proposalMode,
          ...(command.kind === 'verify_summary_quint' ? { verification: { proposalId: command.proposalId, revision: command.revision } } : {}) });
        attachmentId = undefined;
        await options.client.postThreadMessage(endpoint, options.language === 'ja' ? '受け付けて保存しました。' : 'Accepted and saved.');
      } else {
        const message = escapeSlackMentions(submission.message);
        await options.client.postThreadMessage(endpoint, message);
      }
    } catch (error) {
      await options.client.postThreadMessage(endpoint, escapeSlackMentions(conversationErrorResult(error, options.language).message));
    } finally {
      admitted();
      if (attachmentId !== undefined) detach(attachmentId);
    }
  };
  const receiver = {
    ...port,
    async isInquiryThread(channelId: string, parentTs: string): Promise<boolean> {
      return await findInquiryBinding(channelId, parentTs) !== undefined;
    },
    async receive(endpoint: SlackEndpoint, text: string, requestId?: string): Promise<void> {
      if (!accepting) return;
      const binding = await findInquiryBinding(endpoint.channelId, endpoint.parentTs);
      if (binding === undefined) {
        const request = parseGoalProposalRequest(text, 'slack');
        await submitCommand(endpoint, request === undefined ? { kind: 'message', text }
          : makeGoalRequest(options.language, 'manager', request), undefined, requestId);
        return;
      }
      const current = await loadInquiry(endpoint, binding.target, binding.questionId);
      if (current === undefined || current.pending.question.kind === 'approval') return;
      const reply = parseSlackInquiryReply(text);
      if (reply.kind === 'discussion') {
        if (reply.text === '') return;
        await submitCommand(endpoint, { kind: 'message', text: questionDiscussionMessage(current.pending, reply.text, options.language) },
          current.conversationId, requestId, binding.target);
      } else if (current.pending.question.kind === 'question') {
        await submitCommand(endpoint, { kind: 'answer_question', target: binding.target, questionId: binding.questionId,
          answer: { text: reply.text }, source: 'slack' }, current.conversationId, requestId);
      }
    },
    async receiveAction(endpoint: SlackEndpoint, actionId: string, value: string, requestId?: string): Promise<void> {
      if (!accepting || endpoint.channelId !== options.channelId) return;
      if (isSlackGoalProposalAction(actionId)) {
        try {
          const resolved = await port.resolve(endpoint);
          if (!accepting) return;
          const command = await receiveSlackGoalProposalAction({ actionId, value, endpoint, resolved, client: options.client,
            conversation: options.input, language: options.language });
          if (command?.kind === 'approve_summary' || command?.kind === 'verify_summary_quint' || command?.kind === 'dismiss_summary') {
            await submitCommand(endpoint, command, resolved.conversationId, requestId);
          }
        } catch (error) {
          await options.client.postThreadMessage(endpoint, escapeSlackMentions(conversationErrorResult(error, options.language).message));
        }
        return;
      }
      const binding = await bindings.find(endpoint.channelId, endpoint.parentTs);
      if (binding === undefined) return;
      const current = await loadInquiry(endpoint, binding.target, binding.questionId);
      if (current === undefined || !accepting || actionId !== `${SLACK_INQUIRY_ACTION}_${value}`) return;
      const message = messageFor(current);
      const action = message.actions.get(value);
      if (action === undefined) return;
      await submitCommand(endpoint, { kind: 'answer_question', target: binding.target, questionId: binding.questionId,
        answer: action.answer, source: 'slack' }, undefined, requestId);
    },
    stopAccepting() { accepting = false; },
    close() {
      accepting = false;
      targets.clear();
      for (const id of attachments) detach(id);
    },
  };
  const active = new Set<Promise<unknown>>();
  const track = <T>(action: () => Promise<T>): Promise<T> => {
    const pending = action();
    active.add(pending);
    return pending.finally(() => { active.delete(pending); });
  };
  const deliver = port.delivery.deliver;
  port.delivery.deliver = (...args) => track(() => deliver(...args));
  return { ...receiver,
    receive: (...args: Parameters<typeof receiver.receive>) => track(() => receiver.receive(...args)),
    receiveAction: (...args: Parameters<typeof receiver.receiveAction>) => track(() => receiver.receiveAction(...args)),
    async close(): Promise<void> {
      accepting = false;
      await Promise.allSettled([...active]);
      await inquiryDelivery.close();
      receiver.close();
    },
  };
}
