import { basename } from 'node:path';
import { Box, Text } from 'ink';
import type { ReactElement } from 'react';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import { getLabel } from '../../shared/i18n/index.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { countWrappedTextRows, toDisplayText, toSingleLineText } from '../tui/displayText.js';
import { goalObjectiveHeading } from './summaryDisplay.js';

type Language = 'ja' | 'en';
type Dismissal = { label: string; hint: string };

function summaryDialogCopy(lang: Language, dismissal: Dismissal | undefined) {
  return {
    details: getLabel('manager.summary.detailsInTranscript', lang),
    confirmation: getLabel('manager.summary.confirmation', lang),
    approve: getLabel('manager.summary.approve', lang),
    dismiss: dismissal?.label ?? getLabel('manager.summary.continue', lang),
    hint: dismissal?.hint ?? getLabel('manager.summary.dismissHint', lang),
  };
}

export function summaryDialogRows(columns: number, lang: Language, dismissal?: Dismissal): number {
  const borderAndPreviewRows = 4;
  return Object.values(summaryDialogCopy(lang, dismissal)).reduce(
    (rows, line) => rows + countWrappedTextRows(line, columns - 2), borderAndPreviewRows,
  );
}

export function ManagerSummaryDialog({ pending, approve, lang, dismissal }: {
  pending: PendingSummary; approve: boolean; lang: Language; dismissal?: Dismissal;
}): ReactElement {
  const copy = summaryDialogCopy(lang, dismissal);
  const objective = goalObjectiveHeading(pending.summary.objective, pending.summary.title);
  const repository = toSingleLineText(sanitizeSensitiveText(toDisplayText(basename(pending.repositoryDirectory))));
  return (
    <Box borderStyle="round" flexDirection="column">
      <Text bold wrap="truncate-end">{objective}</Text>
      <Text dimColor wrap="truncate-end">{getLabel('manager.summary.repository', lang)}: {repository}</Text>
      <Text dimColor>{copy.details}</Text>
      <Text bold>{copy.confirmation}</Text>
      <Text inverse={approve}>{copy.approve}</Text>
      <Text inverse={!approve}>{copy.dismiss}</Text>
      <Text dimColor>{copy.hint}</Text>
    </Box>
  );
}
