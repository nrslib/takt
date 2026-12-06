import type { Button, KnownBlock } from '@slack/types';
import type { GoalAnswerInput, GoalQuestion } from '../../infra/goals/schema.js';
import { getLabel } from '../../shared/i18n/index.js';
import { fitSlackMarkdown, SLACK_MARKDOWN_LIMIT } from '../../shared/utils/slackText.js';
import { formatInquirySummary } from './goalDisplay.js';
import { questionProject, type PendingQuestion } from './inquiryAnswer.js';
import type { QuestionTarget } from './conversationPort.js';

export const SLACK_INQUIRY_ACTION = 'takt_inquiry_answer';
export type SlackInquiryAction = { kind: 'answer'; answer: GoalAnswerInput };
export type SlackInquirySource = 'Director' | 'Manager';

const SECTION_TEXT_LIMIT = 2900;
const VISIBLE_OPTION_LIMIT = 40;

export function parseSlackInquiryReply(text: string): { kind: 'discussion' | 'answer'; text: string } {
  const prefix = /^(?:相談\s*[:：]|discuss\s*:)/iu.exec(text.trimStart());
  return prefix === null
    ? { kind: 'answer', text }
    : { kind: 'discussion', text: text.trimStart().slice(prefix[0].length).trim() };
}

function truncate(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join('').trimEnd() + '…' : text;
}

export function slackInquiryHeading(target: QuestionTarget, question: GoalQuestion, language: 'ja' | 'en', source: SlackInquirySource): string {
  const stage = question.status === 'pending' ? question.recipient : question.status;
  const status = stage === 'human' && question.kind === 'operation_request' ? 'operation' : stage;
  const title = formatInquirySummary(question.body);
  return `${source}｜${getLabel(`manager.slack.inquiryStatus.${status}`, language)} · ${questionProject(target)} · ${title}`;
}

export function buildSlackInquiry(target: PendingQuestion, language: 'ja' | 'en', blockId: string, source: SlackInquirySource) {
  const actions = new Map<string, SlackInquiryAction>();
  const button = (key: string, label: string, action: SlackInquiryAction): Button => {
    actions.set(key, action);
    return { type: 'button', text: { type: 'plain_text', text: truncate(label, 75) },
      action_id: `${SLACK_INQUIRY_ACTION}_${key}`, value: key };
  };
  const label = (key: string) => getLabel(`manager.slack.${key}`, language);
  const question = target.question;
  const heading = truncate(slackInquiryHeading(target, question, language, source), 150);
  const blocks: KnownBlock[] = [{ type: 'header', text: { type: 'plain_text', text: heading } }];
  const fallback = [heading];
  const addContent = (heading: string, content: string, limit: number): void => {
    const prefix = '**' + heading + '**\n\n';
    const visible = fitSlackMarkdown(content, limit - prefix.length);
    blocks.push({ type: 'markdown', text: prefix + visible.text });
    fallback.push(heading + '\n' + visible.text);
    if (visible.truncated) {
      const hint = label('readInTui');
      blocks.push({ type: 'context', elements: [{ type: 'plain_text', text: hint }] });
      fallback.push(hint);
    }
  };
  addContent(question.kind === 'operation_request' ? label('requestedOperation') : label('decision'), question.body, 8000);
  if (question.recommendation !== undefined) {
    addContent(getLabel('manager.answerRecommendation', language), question.recommendation, SLACK_MARKDOWN_LIMIT - 8000);
  }
  if (question.kind === 'operation_request') {
    const buttons = (['completed', 'unable'] as const).map((report) =>
      button(`report_${report}`, getLabel(`manager.answerChoices.${report}`, language), { kind: 'answer', answer: { report } }));
    blocks.push({ type: 'actions', elements: buttons });
    fallback.push(buttons.map(({ text }) => text.text).join(' / '));
  } else if (question.kind !== 'approval') {
    if (question.options !== undefined) {
      const title = getLabel('manager.answerOptions', language);
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*${title}*` } });
      fallback.push(title);
    }
    for (const [index, option] of (question.options ?? []).entries()) {
      const choice = `${index + 1}. ${option}`;
      const action = button(`option_${index}`, choice, { kind: 'answer', answer: { text: option } });
      if (index >= VISIBLE_OPTION_LIMIT) continue;
      const text = truncate(choice, SECTION_TEXT_LIMIT);
      blocks.push({ type: 'section', text: { type: 'plain_text', text }, accessory: action });
      fallback.push(text);
    }
    if (question.options !== undefined && (question.options.length > VISIBLE_OPTION_LIMIT
      || question.options.some((option) => option.length > SECTION_TEXT_LIMIT - 5))) {
      const hint = label('readInTui');
      blocks.push({ type: 'context', elements: [{ type: 'plain_text', text: hint }] });
      fallback.push(hint);
    }
  }
  const id = getLabel('manager.slack.inquiryId', language, { id: question.id });
  const hint = label(question.kind === 'operation_request' ? 'reportHint'
    : question.kind === 'approval' ? 'historicalHint' : question.options === undefined ? 'freeTextHint' : 'replyHint');
  const context = [id, hint];
  if (question.kind !== 'approval') context.push(label('discussionHint'));
  blocks.push({ type: 'context', block_id: blockId, elements: context.map((text) => ({ type: 'plain_text', text })) });
  const text = truncate(fallback.join('\n\n'), 10_000) + '\n\n' + context.join('\n');
  return { text, blocks, actions };
}
