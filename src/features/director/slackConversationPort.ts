import { randomUUID } from 'node:crypto';
import { conversationId } from '../../infra/conversations/identity.js';
import type { SlackClient, SlackThread } from '../../infra/slack/client.js';
import type { Language } from '../../core/models/types.js';
import type { TrackSlackPost } from '../../core/daemon/ports.js';
import { getLabel } from '../../shared/i18n/index.js';
import { reportDaemonError } from '../../infra/daemon/diagnostics.js';
import { ConversationError } from '../manager/conversationErrors.js';
import { directorGoalRequestKind, makeDirectorGoalBatchRequest, makeGoalRequest } from '../manager/goalProposalRequest.js';
import type { ConversationDelivery, ConversationInput, ConversationPort } from '../manager/conversationPort.js';
import type { DirectorNotificationDelivery } from './notificationDelivery.js';
import { SlackInquiryBindings, slackInquiryKey } from '../../infra/slack/inquiryBindings.js';
import { createSlackInquiryDelivery } from '../manager/slackInquiryDelivery.js';
import { buildSlackInquiry, parseSlackInquiryReply, SLACK_INQUIRY_ACTION } from '../manager/slackInquiryBlocks.js';
import { questionDiscussionMessage } from '../manager/inquiryAnswer.js';
import type { ConversationCommand, QuestionTarget } from '../manager/conversationPort.js';
import { buildSlackGoalProposal, isSlackGoalProposalAction, receiveSlackGoalProposalAction } from '../manager/slackGoalProposal.js';
import { ProposalDeliveries } from '../../infra/daemon/proposalDeliveries.js';
import type { KnownBlock } from '@slack/types';
import { containsSlackPrBodyCommand, escapeSlackMentions, fitSlackMarkdown, SLACK_MARKDOWN_LIMIT } from '../../shared/utils/slackText.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import type { SlackDeliveryResult } from '../../infra/slack/client.js';

interface DirectorSlackEndpoint extends SlackThread { teamId: string; userId: string; messageTs?: string }
type ReplyTarget = 'channel' | SlackThread;
type RegisteredReply = { operationId: string; replyTarget: ReplyTarget; attachmentId: string };

function safeSlackText(text: string, language: Language): string {
  return containsSlackPrBodyCommand(text) ? getLabel('manager.slack.failureDetailOmitted', language)
    : sanitizeSensitiveText(text);
}

function statusBlock(text: string): KnownBlock {
  return { type: 'header', text: { type: 'plain_text', text } };
}

function markdownBlock(text: string): KnownBlock { return { type: 'markdown', text }; }

export function createDirectorSlackConversationPort(options: {
  channelId: string; configDirectory: string; input: ConversationInput; client: SlackClient; language: Language;
}) {
  const assignment = { kind: 'daemon' as const };
  const id = conversationId(assignment);
  const bindings = new SlackInquiryBindings(options.configDirectory, id);
  const inquiryDelivery = createSlackInquiryDelivery({ ...options, bindings, source: 'Director' });
  const targets = new Map<string, RegisteredReply>();
  const attachments = new Set<string>();
  const admissions = new Set<Promise<void>>();
  const postings = new Set<Promise<unknown>>();
  const proposalRetryTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; retryAt: number }>();
  const retryingProposalNotifications = new Set<string>();
  let accepting = true;
  let closed = false;
  const proposalDeliveries = new ProposalDeliveries(options.configDirectory);
  const scheduleProposalRetry = (notice: import('../../infra/daemon/notifications.js').DirectorNotification, retryAt: number): void => {
    const existing = proposalRetryTimers.get(notice.id);
    if (existing !== undefined && existing.retryAt <= retryAt) return;
    if (existing !== undefined) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      proposalRetryTimers.delete(notice.id);
      if (closed) return;
      retryingProposalNotifications.add(notice.id);
      const retry = notifications.deliver([notice]);
      postings.add(retry);
      void retry.catch((error: unknown) => reportDaemonError(`Cannot retry Slack proposal notification: ${String(error)}`))
        .finally(() => { postings.delete(retry); retryingProposalNotifications.delete(notice.id); });
    }, Math.max(0, retryAt - Date.now()));
    timer.unref?.();
    proposalRetryTimers.set(notice.id, { timer, retryAt });
  };
  const detach = (attachmentId: string): void => {
    if (attachments.delete(attachmentId)) options.input.detach(attachmentId);
  };
  const postReply = async (target: ReplyTarget, status: string, message: string, offerProposal = false, trackSlackPost?: TrackSlackPost) => {
    const heading = getLabel(`director.slackStatuses.${status}`, options.language);
    const text = escapeSlackMentions(safeSlackText(message, options.language));
    if (text === '') return { kind: 'delivered' as const };
    const blocks = text.length <= SLACK_MARKDOWN_LIMIT ? [statusBlock(heading), markdownBlock(text)] : undefined;
    const hint = offerProposal && blocks !== undefined ? getLabel('director.slackProposalHint', options.language) : undefined;
    if (hint !== undefined) blocks?.push({ type: 'context', elements: [{ type: 'plain_text', text: hint }] });
    const fallback = [heading, text, hint].filter((part) => part !== undefined).join('\n\n');
    const sending = target === 'channel'
      ? options.client.postMessage(options.channelId, fallback, blocks ?? [])
      : options.client.postThreadMessage({ channelId: target.channelId, parentTs: target.parentTs }, fallback, blocks);
    postings.add(sending);
    try { return await (trackSlackPost?.(sending) ?? sending); }
    finally { postings.delete(sending); }
  };
  const port: ConversationPort<DirectorSlackEndpoint> = {
    async resolve(endpoint) {
      const key = JSON.stringify([endpoint.teamId, endpoint.channelId, endpoint.parentTs]);
      return { conversationId: id, assignment,
        binding: { port: 'slack', key, counterpart: { namespace: 'slack-thread', id: key } },
        speaker: { namespace: 'slack-user', id: JSON.stringify([endpoint.teamId, endpoint.userId]) },
      };
    },
    delivery: {
      async deliver(currentId, output) {
        if (output.kind === 'snapshot') output.read.cancel();
        if (currentId === id && output.kind === 'inquiry' && output.target.goalId !== null) {
          if (!accepting) return { kind: 'unavailable', reason: 'Slack port closed' };
          return inquiryDelivery.deliver(output.target, output.question, () => accepting);
        }
        return { kind: 'delivered' };
      },
    },
  };
  const receiveMessage = async (endpoint: DirectorSlackEndpoint, command: ConversationCommand, requestId: string, replyTarget: ReplyTarget): Promise<void> => {
    let attachmentId: string | undefined;
    let resolveRegistration!: (target?: RegisteredReply) => void;
    const registration = new Promise<RegisteredReply | undefined>((resolve) => { resolveRegistration = resolve; });
    let finishAcknowledgement!: () => void;
    const acknowledgement = new Promise<void>((resolve) => { finishAcknowledgement = resolve; });
    const delivery: ConversationDelivery = { async deliver(...args) {
      const [currentId, output, version, , trackSlackPost] = args;
      if (output.kind === 'pending') return { kind: 'delivered' };
      if (output.kind !== 'result') return port.delivery.deliver(...args);
      if (currentId !== id || version.operationId !== output.operationId) return { kind: 'delivered' };
      // 早く届いた結果も登録先と照合し、自分の操作の結果だけ受付返信を待つ。
      const target = await registration;
      if (target?.operationId !== output.operationId) return { kind: 'delivered' };
      await (trackSlackPost?.(acknowledgement) ?? acknowledgement);
      if (targets.get(target.operationId) !== target) return { kind: 'delivered' };
      targets.delete(target.operationId);
      try {
        const offerProposal = target.replyTarget === 'channel' && output.result.kind === 'reply'
          && command.kind === 'message' && command.requestProposal !== true;
        return output.result.kind === 'goal_registered' || output.result.kind === 'goal_handed_off' ? { kind: 'delivered' }
          : await postReply(target.replyTarget, output.result.kind === 'error' ? 'error' : 'result', output.result.message, offerProposal, trackSlackPost);
      } finally { detach(target.attachmentId); }
    } };
    try {
      const resolved = await port.resolve(endpoint);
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
        const target = { operationId: submission.operationId, replyTarget, attachmentId };
        targets.set(target.operationId, target);
        attachmentId = undefined;
        resolveRegistration(target);
        await postReply(endpoint, 'accepted', getLabel('director.slackAcceptance', options.language, { id: target.operationId }));
      } else {
        resolveRegistration();
        await postReply(endpoint, 'error', submission.message);
      }
    } catch (error) {
      resolveRegistration();
      const code = error instanceof ConversationError ? error.code : 'operation_failed';
      await postReply(endpoint, 'error', getLabel(`manager.conversation.${code}`, options.language));
    } finally {
      resolveRegistration();
      finishAcknowledgement();
      if (attachmentId !== undefined) detach(attachmentId);
    }
  };
  const loadInquiry = async (endpoint: DirectorSlackEndpoint, target: QuestionTarget, questionId: string) => {
    if (endpoint.channelId !== options.channelId || target.goalId === null) return undefined;
    const resolved = await port.resolve(endpoint);
    const opened = await options.input.open(resolved, port.delivery);
    try {
      for await (const item of opened.read.items) {
        if (item.kind !== 'inquiry' || slackInquiryKey(item.inquiry.target, item.inquiry.question.id) !== slackInquiryKey(target, questionId)) continue;
        const question = item.inquiry.question;
        if (question.status !== 'pending' || question.recipient !== 'human') return undefined;
        return { ...target, objective: item.inquiry.objective ?? question.body, question };
      }
      return undefined;
    } finally { opened.read.cancel(); options.input.detach(opened.attachmentId); }
  };
  const receive = async (endpoint: DirectorSlackEndpoint, text: string, requestId: string) => {
    const binding = await bindings.find(endpoint.channelId, endpoint.parentTs);
    if (binding === undefined) {
      const request = directorGoalRequestKind(text, 'slack');
      const command: ConversationCommand = request === 'single' ? makeGoalRequest(options.language, 'director')
        : request === 'batch' ? makeDirectorGoalBatchRequest(text) : { kind: 'message', text };
      return receiveMessage(endpoint, command, requestId, 'channel');
    }
    const current = await loadInquiry(endpoint, binding.target, binding.questionId);
    if (current === undefined || current.question.kind === 'approval') return;
    const reply = parseSlackInquiryReply(text);
    if (reply.kind === 'discussion') {
      if (reply.text === '') return;
      return receiveMessage(endpoint, { kind: 'message', text: questionDiscussionMessage(current, reply.text, options.language) }, requestId, endpoint);
    }
    if (current.question.kind === 'question') {
      return receiveMessage(endpoint, { kind: 'answer_question', target: binding.target, questionId: binding.questionId,
        answer: { text: reply.text }, source: 'slack' }, requestId, endpoint);
    }
  };
  const receiveAction = async (endpoint: DirectorSlackEndpoint, actionId: string, value: string, requestId: string) => {
    if (endpoint.channelId !== options.channelId) return;
    if (isSlackGoalProposalAction(actionId)) {
      try {
        const resolved = await port.resolve(endpoint);
        if (!accepting) return;
        const command = await receiveSlackGoalProposalAction({ actionId, value, endpoint, resolved, client: options.client,
          conversation: options.input, language: options.language });
        if (command !== undefined) await receiveMessage(endpoint, command, requestId, 'channel');
      } catch (error) {
        const code = error instanceof ConversationError ? error.code : 'operation_failed';
        await postReply(endpoint, 'error', getLabel(`manager.conversation.${code}`, options.language));
      }
      return;
    }
    const binding = await bindings.find(endpoint.channelId, endpoint.parentTs);
    if (binding === undefined || actionId !== `${SLACK_INQUIRY_ACTION}_${value}`) return;
    const current = await loadInquiry(endpoint, binding.target, binding.questionId);
    if (current === undefined) return;
    const action = buildSlackInquiry(current, options.language, slackInquiryKey(binding.target, binding.questionId), 'Director').actions.get(value);
    if (action === undefined) return;
    return receiveMessage(endpoint, { kind: 'answer_question', target: binding.target, questionId: binding.questionId, answer: action.answer, source: 'slack' }, requestId, endpoint);
  };
  const notifications: DirectorNotificationDelivery = {
    async deliver(batch, trackSlackPost) {
      if (closed || batch.length === 0) return;
      const heading = getLabel('director.slackStatuses.notice', options.language);
      const sending = (async () => {
        let messages: string[] = [];
        let chars = 0;
        const post = async (): Promise<void> => {
          if (messages.length === 0) return;
          const blocks = [statusBlock(heading), ...messages.map(markdownBlock)];
          const response = options.client.postMessage(options.channelId, [heading, ...messages].join('\n\n'), blocks);
          const result = await (trackSlackPost?.(response) ?? response);
          if (result.kind === 'unavailable') reportDaemonError('Cannot post director Slack notifications');
          messages = [];
          chars = 0;
        };
        for (const notice of batch) {
          if (notice.proposalEvent !== undefined) {
            await post();
            const proposalMessages = notice.proposalEvent.proposals.length === 0
              ? [[{ text: escapeSlackMentions(safeSlackText(notice.message, options.language)), blocks: [] as KnownBlock[] }]]
              : notice.proposalEvent.proposals.map((proposal) =>
                buildSlackGoalProposal(id, proposal, options.language, getLabel('director.dismissProposal', options.language)));
            const batch = await proposalDeliveries.prepareEvent(notice.id, options.channelId,
              proposalMessages.map((group) => group.map((message) => JSON.stringify(message))));
            let fragmentOffset = 0;
            for (const messages of batch.groups) {
              for (const [fragmentIndex, content] of messages.entries()) {
                const index = fragmentOffset + fragmentIndex;
                const key = JSON.stringify([notice.id, index]);
                const attempt = await proposalDeliveries.begin(key, content, batch.target);
                if (attempt.state === 'completed') continue;
                if (attempt.state === 'deferred') { scheduleProposalRetry(notice, attempt.retryAt); break; }
                if (attempt.state === 'uncertain') {
                  reportDaemonError(`Unconfirmed Slack proposal delivery: ${notice.id} fragment ${index}`);
                  break;
                }
                if (attempt.state === 'unreplayable') {
                  reportDaemonError(`Cannot safely replay Slack proposal delivery: ${notice.id} fragment ${index}`);
                  break;
                }
                const saved: unknown = JSON.parse(attempt.content);
                if (typeof saved !== 'object' || saved === null || !('text' in saved) || typeof saved.text !== 'string'
                  || !('blocks' in saved) || !Array.isArray(saved.blocks)) throw new Error('Invalid saved Slack proposal payload');
                const response = options.client.postMessage(attempt.target, saved.text, saved.blocks as KnownBlock[]);
                const delivered = await (trackSlackPost?.(response) ?? response);
                if (delivered.kind === 'unavailable') {
                  if (delivered.rejection !== undefined) {
                    await proposalDeliveries.reject(attempt.key, delivered.rejection);
                    if (delivered.rejection.retryAt !== undefined) scheduleProposalRetry(notice, delivered.rejection.retryAt);
                  }
                  reportDaemonError(`Unconfirmed Slack proposal delivery: ${notice.id} fragment ${index}: ${delivered.reason}`);
                  break;
                }
                await proposalDeliveries.complete(attempt.key, delivered.parentTs);
              }
              fragmentOffset += messages.length;
            }
            continue;
          }
          const message = safeSlackText(notice.message, options.language);
          const display = notice.id.startsWith('prepared-pr-') ? message.replace(/^[^\n]+/u, '**$&**') : message;
          const { text: visible } = fitSlackMarkdown(display, SLACK_MARKDOWN_LIMIT,
            '\n\n' + getLabel('director.slackReadNoticeDetails', options.language, { id: notice.id }));
          if (chars + visible.length > SLACK_MARKDOWN_LIMIT || messages.length >= 40) await post();
          messages.push(visible);
          chars += visible.length;
        }
        await post();
      })();
      postings.add(sending);
      try { await sending; }
      finally { postings.delete(sending); }
    },
  };
  const deliverPreparedNotice = async (message: string): Promise<SlackDeliveryResult> => {
    if (closed) return { kind: 'unavailable', reason: 'Slack port closed' };
    const heading = getLabel('director.slackStatuses.notice', options.language);
    const display = safeSlackText(message, options.language).replace(/^[^\n]+/u, '**$&**');
    const { text } = fitSlackMarkdown(display, SLACK_MARKDOWN_LIMIT,
      '\n\n' + getLabel('director.slackReadDetails', options.language));
    const sending = options.client.postMessage(options.channelId, heading + '\n\n' + text, [statusBlock(heading), markdownBlock(text)]);
    postings.add(sending);
    try { return await sending; }
    finally { postings.delete(sending); }
  };
  return { ...port, notifications, deliverPreparedNotice,
    async isInquiryThread(channelId: string, parentTs: string): Promise<boolean> { return await bindings.find(channelId, parentTs) !== undefined; },
    receiveAction(endpoint: DirectorSlackEndpoint, actionId: string, value: string, requestId: string = randomUUID()): Promise<void> {
      if (!accepting) return Promise.resolve();
      const receiving = receiveAction(endpoint, actionId, value, requestId);
      admissions.add(receiving);
      return receiving.finally(() => { admissions.delete(receiving); });
    },
    receive(endpoint: DirectorSlackEndpoint, text: string, requestId: string = randomUUID()): Promise<void> {
      if (!accepting) return Promise.resolve();
      const receiving = receive(endpoint, text, requestId);
      admissions.add(receiving);
      return receiving.finally(() => { admissions.delete(receiving); });
    },
    stopAccepting(): void { accepting = false; },
    get hasPendingProposalRetries(): boolean { return proposalRetryTimers.size > 0 || retryingProposalNotifications.size > 0; },
    async close(): Promise<void> {
      accepting = false;
      await Promise.allSettled([...admissions]);
      await inquiryDelivery.close();
      closed = true;
      for (const { timer } of proposalRetryTimers.values()) clearTimeout(timer);
      proposalRetryTimers.clear();
      await Promise.allSettled([...postings]);
      targets.clear();
      for (const attachmentId of attachments) detach(attachmentId);
    },
  };
}
