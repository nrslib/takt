import { Box, Text } from 'ink';
import { getLabel } from '../../shared/i18n/index.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import type { ConversationDisplayGoal } from '../manager/conversationPort.js';
import { formatGoalName } from '../manager/goalDisplay.js';
import { countWrappedTextRows, toSingleLineText } from '../tui/displayText.js';

export function DirectorGoalDeletionDialog({ goal, approve, lang, columns, rows }: {
  goal: ConversationDisplayGoal;
  approve: boolean;
  lang: 'ja' | 'en';
  columns: number;
  rows: number;
}) {
  const heading = getLabel('manager.deleteConfirmation', lang);
  const target = `${formatGoalName(sanitizeSensitiveText(goal.objective))} · ${goal.id}`;
  const repository = toSingleLineText(sanitizeSensitiveText(goal.repositoryDirectory));
  const warning = getLabel('director.inventory.deleteWarning', lang);
  const cancel = getLabel('manager.cancelAbort', lang);
  const confirm = getLabel('manager.confirmDelete', lang);
  const hint = getLabel('director.inventory.deleteChoiceHint', lang);
  const contentWidth = columns - 4; // Border and padding occupy two columns on each side.
  const textRows = [heading, target, repository, warning, cancel, confirm, hint].reduce((height, text) =>
    height + countWrappedTextRows(text, contentWidth), 0);
  const gapRows = rows - textRows - 2; // The top and bottom borders each occupy one row.

  return <Box borderStyle="round" paddingX={1} flexDirection="column">
    <Box flexDirection="column" marginBottom={Number(gapRows >= 3)}>
      <Text bold>{heading}</Text>
      <Text>{target}</Text>
      <Text>{repository}</Text>
    </Box>
    <Box flexDirection="column" marginBottom={Number(gapRows >= 1)}>
      <Text>{warning}</Text>
    </Box>
    <Box flexDirection="column" marginBottom={Number(gapRows >= 2)}>
      <Text inverse={!approve}>{cancel}</Text>
      <Text inverse={approve}>{confirm}</Text>
    </Box>
    <Text dimColor>{hint}</Text>
  </Box>;
}
