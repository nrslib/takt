import { Text } from 'ink';
import { getLabel } from '../../shared/i18n/index.js';

export function RegistrationIssueChoice({ createIssue, lang }: { createIssue: boolean; lang: 'ja' | 'en' }) {
  return <>
    <Text bold>{getLabel('manager.summary.issueQuestion', lang)}</Text>
    <Text inverse={createIssue}>{getLabel('manager.summary.issueCreate', lang)}</Text>
    <Text inverse={!createIssue}>{getLabel('manager.summary.issueSkip', lang)}</Text>
  </>;
}
