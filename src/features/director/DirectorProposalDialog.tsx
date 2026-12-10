import { Box, Text } from 'ink';
import { getLabel } from '../../shared/i18n/index.js';
import type { useDirectorProposals } from './useDirectorProposals.js';
import { RegistrationIssueChoice } from '../manager/RegistrationIssueChoice.js';

export function DirectorProposalDialog({ proposals, lang }: {
  proposals: ReturnType<typeof useDirectorProposals>;
  lang: 'ja' | 'en';
}) {
  const view = proposals.navigation;
  if (view === null) return null;
  const label = (key: string) => getLabel(`director.proposals.${key}`, lang);
  return <Box borderStyle="round" paddingX={1} flexDirection="column">
    <Text bold>{label('title')}{proposals.readStatus === 'complete' ? ` · ${proposals.count}` : ''}</Text>
    {proposals.readStatus !== 'complete' && <Text color="yellow">{getLabel(`director.inventory.${proposals.readStatus}`, lang)}</Text>}
    {view.detail === null ? <>
      {proposals.entries.length === 0 ? proposals.readStatus === 'complete' && <Text>{label('empty')}</Text>
        : proposals.entries.map((entry) => <Box key={entry.proposalId} flexDirection="column">
          <Text inverse={entry.selected}>{entry.proposalId} (v{entry.revision})</Text>
          <Text wrap="truncate-end">{entry.objective}</Text>
        </Box>)}
      <Text dimColor>{label('listHint')}</Text>
    </> : view.detail.createIssue !== undefined && !proposals.verifying ? <>
      {proposals.selected !== undefined && <Text>{proposals.selected.proposalId} (v{proposals.selected.revision})</Text>}
      <RegistrationIssueChoice createIssue={view.detail.createIssue} lang={lang} />
      <Text dimColor>{getLabel(proposals.canDecide ? 'manager.summary.issueHint' : 'director.proposals.readOnlyHint', lang)}</Text>
    </> : <>
      {proposals.selected !== undefined && <Text>{proposals.selected.proposalId} (v{proposals.selected.revision})</Text>}
      <Text>{proposals.detail.join('\n')}</Text>
      {proposals.canDecide && <>
        <Text inverse={view.detail.choice === 'approve_summary'}>{getLabel(proposals.selected?.goalRevision === undefined ? 'manager.summary.approve' : 'director.revisionApprove', lang)}</Text>
        <Text inverse={view.detail.choice === 'verify_summary_quint'}>{getLabel('manager.verifyProposalQuintAction', lang)}</Text>
        <Text inverse={view.detail.choice === 'discuss'}>{getLabel('manager.proposalDiscussion.action', lang)}</Text>
        <Text inverse={view.detail.choice === 'dismiss_summary'}>{getLabel('director.dismissProposal', lang)}</Text>
      </>}
      <Text dimColor>{proposals.verifying ? getLabel('manager.verifyProposalInterruptHint', lang)
        : proposals.canDecide && proposals.selected?.goalRevision !== undefined
          ? getLabel('director.revisionHint', lang) : label(proposals.canDecide ? 'detailHint' : 'readOnlyHint')}</Text>
    </>}
    {proposals.waiting && <Text dimColor>{label('waiting')}</Text>}
  </Box>;
}
