import { toDisplayText } from '../tui/displayText.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { getLabel } from '../../shared/i18n/index.js';
import { questionProject, type PendingQuestion } from './inquiryAnswer.js';

const GOAL_NAME_LIMIT = 24;
const INQUIRY_SUMMARY_LIMIT = 40;
const ELLIPSIS = '…';

function formatShortText(raw: string, limit: number): string {
  const text = sanitizeSensitiveText(toDisplayText(raw.replace(/\r\n?/gu, '\n'))).replace(/\s+/gu, ' ').trim();
  let count = 0;
  let cutoff = 0;
  for (const { index } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) {
    count += 1;
    if (count === limit) cutoff = index;
    if (count > limit) return text.slice(0, cutoff).trimEnd() + ELLIPSIS;
  }
  return text;
}

export function formatGoalName(objective: string, title?: string): string {
  const name = formatShortText(title ?? objective, GOAL_NAME_LIMIT);
  return name === '' ? '—' : name;
}

export function formatInquirySummary(body: string): string {
  return formatShortText(body, INQUIRY_SUMMARY_LIMIT);
}

export function formatPendingQuestion(pending: PendingQuestion, lang: 'en' | 'ja'): string {
  const { question } = pending;
  const objective = pending.goalId === null ? getLabel('manager.inquiryNoGoal', lang) : pending.objective;
  return `${getLabel(`manager.inquiryKinds.${question.kind ?? 'question'}`, lang)}: ${formatInquirySummary(question.body)} · ${question.id.slice(0, 8)} · ${formatGoalName(objective)} · ${formatGoalName(questionProject(pending))}`;
}
