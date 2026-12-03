import { Box, Text } from 'ink';
import { getLabel } from '../../shared/i18n/index.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import type { ConversationDisplayGoal } from '../manager/conversationPort.js';
import { formatGoalName } from '../manager/goalDisplay.js';
import { toSingleLineText } from '../tui/displayText.js';

export function DirectorGoalDeletionDialog({ goal, approve, lang }: {
  goal: ConversationDisplayGoal;
  approve: boolean;
  lang: 'ja' | 'en';
}) {
  return <Box borderStyle="round" paddingX={1} flexDirection="column">
    <Text bold>{getLabel('manager.deleteConfirmation', lang)}</Text>
    <Text>{formatGoalName(sanitizeSensitiveText(goal.objective))} · {goal.id}</Text>
    <Text>{toSingleLineText(sanitizeSensitiveText(goal.repositoryDirectory))}</Text>
    <Text>{getLabel('director.inventory.deleteWarning', lang)}</Text>
    <Text inverse={!approve}>{getLabel('manager.cancelAbort', lang)}</Text>
    <Text inverse={approve}>{getLabel('manager.confirmDelete', lang)}</Text>
    <Text dimColor>{getLabel('director.inventory.deleteChoiceHint', lang)}</Text>
  </Box>;
}
