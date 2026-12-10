import { formatCodeBlock } from '../../shared/utils/markdown.js';
import type { GoalSpecifications } from '../../infra/goals/schema.js';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import { getLabel } from '../../shared/i18n/index.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { toDisplayText } from '../tui/displayText.js';
import { deriveGoalTitle } from '../../shared/utils/goal-title.js';

function toDisplayBullet(item: string): string {
  return `- ${toDisplayText(item).replace(/\n/g, '\n  ')}`;
}

export function formatSummaryList(items: readonly string[], lang: 'ja' | 'en'): string {
  return (items.length === 0 ? [getLabel('manager.summary.none', lang)] : items).map(toDisplayBullet).join('\n');
}

export function formatGoalSpecifications(specifications: GoalSpecifications | undefined): string[] {
  return Object.entries(specifications ?? {}).filter(([notation]) => notation !== 'quintTrace').map(([notation, text]) =>
    `${notation === 'gherkin' ? 'Gherkin' : notation === 'quint' ? 'Quint' : 'Alloy'}:\n${formatCodeBlock(toDisplayText(text), notation)}`);
}

export function normalizeGoalObjectiveForDisplay(objective: string): string {
  return toDisplayText(objective.replace(/\r\n?/gu, '\n'));
}

export function goalObjectiveHeading(objective: string, title?: string): string {
  return title === undefined ? deriveGoalTitle(sanitizeSensitiveText(normalizeGoalObjectiveForDisplay(objective)))
    : sanitizeSensitiveText(normalizeGoalObjectiveForDisplay(title));
}

export function formatPendingSummary(pending: PendingSummary, lang: 'ja' | 'en'): string {
  const { summary } = pending;
  const lines = [
    getLabel('manager.summary.title', lang) + (summary.title === undefined ? '' : ` · ${goalObjectiveHeading(summary.objective, summary.title)}`),
    ...(pending.managerId === undefined ? [] : [`${getLabel('manager.summary.manager', lang)}: ${toDisplayText(pending.managerId)}`]),
    `${getLabel('manager.summary.repository', lang)}: ${toDisplayText(pending.repositoryDirectory)}`,
    `${getLabel('manager.summary.objective', lang)}: ${normalizeGoalObjectiveForDisplay(summary.objective).replace(/\n/g, '\n  ')}`,
    `${getLabel('manager.summary.outOfScope', lang)}:`,
    formatSummaryList(summary.outOfScope, lang),
    `${getLabel('manager.summary.acceptanceCriteria', lang)}:`,
    formatSummaryList(summary.acceptanceCriteria, lang),
    `${getLabel('manager.summary.constraints', lang)}:`,
    formatSummaryList(summary.constraints, lang),
  ];
  lines.push(...formatGoalSpecifications(summary.specifications));
  if (summary.startBranch !== undefined) lines.push(`${getLabel('manager.summary.startBranch', lang)}: ${toDisplayText(summary.startBranch)}`);
  if (summary.integrationBranch !== undefined) lines.push(`${getLabel('manager.summary.integrationBranch', lang)}: ${toDisplayText(summary.integrationBranch)}`);
  return lines.join('\n');
}
