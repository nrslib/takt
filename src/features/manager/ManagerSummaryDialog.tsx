import { Box, Text } from 'ink';
import type { ReactElement } from 'react';
import type { GoalProposalChoice } from './useManagerSummaryApproval.js';
import { getLabel } from '../../shared/i18n/index.js';
import { RegistrationIssueChoice } from './RegistrationIssueChoice.js';

export function ManagerSummaryDialog({ choice, issueChoice, lang }: {
  choice: GoalProposalChoice; issueChoice: boolean | null; lang: 'ja' | 'en';
}): ReactElement {
  return (
    <Box borderStyle="round" flexDirection="column">
      {issueChoice === null ? <>
        <Text bold>{getLabel('manager.summary.confirmation', lang)}</Text>
        <Text inverse={choice === 'discuss'}>{getLabel('manager.proposalDiscussion.action', lang)}</Text>
        <Text inverse={choice === 'quint'}>{getLabel('manager.verifyProposalQuintAction', lang)}</Text>
        <Text inverse={choice === 'approve'}>{getLabel('manager.summary.approve', lang)}</Text>
        <Text inverse={choice === 'dismiss'}>{getLabel('manager.summary.continue', lang)}</Text>
        <Text dimColor>{getLabel('manager.summary.dismissHint', lang)}</Text>
      </> : <RegistrationIssueChoice createIssue={issueChoice} lang={lang} />}
    </Box>
  );
}
