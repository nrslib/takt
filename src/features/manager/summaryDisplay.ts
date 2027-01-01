import { formatCodeBlock } from '../../shared/utils/markdown.js';
import type { GoalAgreement, GoalSpecifications } from '../../infra/goals/schema.js';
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

export function formatCompatibility(agreement: GoalAgreement, lang: 'ja' | 'en'): string {
  const value = agreement.compatibility ?? getLabel('manager.summary.unconfirmed', lang);
  return `${getLabel('manager.summary.compatibility', lang)}: ${toDisplayText(value).replace(/\n/g, '\n  ')}`;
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
  if (pending.goalRevision !== undefined) return formatGoalRevision(pending, lang);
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
    formatCompatibility(summary, lang),
    `${getLabel('manager.summary.constraints', lang)}:`,
    formatSummaryList(summary.constraints, lang),
  ];
  lines.push(...formatGoalSpecifications(summary.specifications));
  if (summary.startBranch !== undefined) lines.push(`${getLabel('manager.summary.startBranch', lang)}: ${toDisplayText(summary.startBranch)}`);
  if (summary.integrationBranch !== undefined) lines.push(`${getLabel('manager.summary.integrationBranch', lang)}: ${toDisplayText(summary.integrationBranch)}`);
  return lines.join('\n');
}

function formatAgreement(agreement: GoalAgreement, lang: 'ja' | 'en'): string {
  return [
    `${getLabel('manager.summary.objective', lang)}: ${toDisplayText(agreement.objective)}`,
    `${getLabel('manager.summary.outOfScope', lang)}:\n${formatSummaryList(agreement.outOfScope, lang)}`,
    `${getLabel('manager.summary.acceptanceCriteria', lang)}:\n${formatSummaryList(agreement.acceptanceCriteria, lang)}`,
    formatCompatibility(agreement, lang),
    `${getLabel('manager.summary.constraints', lang)}:\n${formatSummaryList(agreement.constraints, lang)}`,
    ...formatGoalSpecifications(agreement.specifications),
  ].join('\n');
}

export function formatGoalRevision(pending: PendingSummary, lang: 'ja' | 'en'): string {
  const revision = pending.goalRevision;
  if (revision === undefined || pending.managerId === undefined) throw new Error('Goal revision requires its target and manager');
  return [getLabel('director.revisionTitle', lang),
    `${getLabel('manager.summary.manager', lang)}: ${toDisplayText(pending.managerId)}`,
    `${getLabel('manager.summary.repository', lang)}: ${toDisplayText(pending.repositoryDirectory)}`,
    `${getLabel('director.revisionTarget', lang)}: ${revision.goalId} (v${revision.baseVersion} → v${revision.baseVersion + 1})`,
    `${getLabel('director.revisionReason', lang)}: ${toDisplayText(revision.reason)}`,
    getLabel('director.revisionAfter', lang), formatAgreement(pending.summary, lang),
    `${getLabel('director.revisionBefore', lang)} (v${revision.baseVersion})`, formatAgreement(revision.previous, lang),
  ].join('\n');
}
