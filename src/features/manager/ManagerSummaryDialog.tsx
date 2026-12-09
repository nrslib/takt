import { Box, Text } from 'ink';
import type { ReactElement } from 'react';
import { getLabel } from '../../shared/i18n/index.js';
import { RegistrationIssueChoice } from './RegistrationIssueChoice.js';

export function ManagerSummaryDialog({ approve, issueChoice, lang }: {
  approve: boolean; issueChoice: boolean | null; lang: 'ja' | 'en';
}): ReactElement {
  return (
    <Box borderStyle="round" flexDirection="column">
      {issueChoice === null ? <>
        <Text bold>{getLabel('manager.summary.confirmation', lang)}</Text>
        <Text inverse={approve}>{getLabel('manager.summary.approve', lang)}</Text>
        <Text inverse={!approve}>{getLabel('manager.summary.continue', lang)}</Text>
        <Text dimColor>{getLabel('manager.summary.dismissHint', lang)}</Text>
      </> : <RegistrationIssueChoice createIssue={issueChoice} lang={lang} />}
    </Box>
  );
}
