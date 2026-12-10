import { basename } from 'node:path';
import { Box, Text } from 'ink';
import type { ReactElement } from 'react';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import type { GoalProposalChoice } from './useManagerSummaryApproval.js';
import { getLabel } from '../../shared/i18n/index.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { countWrappedTextRows, toDisplayText, toSingleLineText } from '../tui/displayText.js';
import { goalObjectiveHeading } from './summaryDisplay.js';
import { RegistrationIssueChoice } from './RegistrationIssueChoice.js';

type Language = 'ja' | 'en';

function summaryDialogCopy(lang: Language) {
  return {
    details: getLabel('manager.summary.detailsInTranscript', lang),
    confirmation: getLabel('manager.summary.confirmation', lang),
    discuss: getLabel('manager.proposalDiscussion.action', lang),
    quint: getLabel('manager.verifyProposalQuintAction', lang),
    approve: getLabel('manager.summary.approve', lang),
    dismiss: getLabel('manager.summary.continue', lang),
    hint: getLabel('manager.summary.dismissHint', lang),
  };
}

export function summaryDialogRows(columns: number, lang: Language): number {
  const borderAndPreviewRows = 4;
  return Object.values(summaryDialogCopy(lang)).reduce(
    (rows, line) => rows + countWrappedTextRows(line, columns - 2), borderAndPreviewRows,
  );
}

export function ManagerSummaryDialog({ pending, choice, issueChoice, lang }: {
  pending: PendingSummary; choice: GoalProposalChoice; issueChoice: boolean | null; lang: Language;
}): ReactElement {
  const copy = summaryDialogCopy(lang);
  const objective = goalObjectiveHeading(pending.summary.objective, pending.summary.title);
  const repository = toSingleLineText(sanitizeSensitiveText(toDisplayText(basename(pending.repositoryDirectory))));
  return (
    <Box borderStyle="round" flexDirection="column">
      <Text bold wrap="truncate-end">{objective}</Text>
      <Text dimColor wrap="truncate-end">{getLabel('manager.summary.repository', lang)}: {repository}</Text>
      <Text dimColor>{copy.details}</Text>
      {issueChoice === null ? <>
        <Text bold>{copy.confirmation}</Text>
        <Text inverse={choice === 'discuss'}>{copy.discuss}</Text>
        <Text inverse={choice === 'quint'}>{copy.quint}</Text>
        <Text inverse={choice === 'approve'}>{copy.approve}</Text>
        <Text inverse={choice === 'dismiss'}>{copy.dismiss}</Text>
        <Text dimColor>{copy.hint}</Text>
      </> : <RegistrationIssueChoice createIssue={issueChoice} lang={lang} />}
    </Box>
  );
}
