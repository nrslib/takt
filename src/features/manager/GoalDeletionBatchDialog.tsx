import { Box, Text, useInput } from 'ink';
import { useState } from 'react';
import { getLabel } from '../../shared/i18n/index.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { toDisplayText } from '../tui/displayText.js';
import { layoutQuestionBody } from './questionBodyLayout.js';
import type { GoalDeletionTarget } from './useGoalDeletionBatch.js';

export function GoalDeletionBatchDialog({ targets, approve, columns, rows, lang }: {
  targets: readonly GoalDeletionTarget[]; approve: boolean;
  columns: number; rows: number; lang: 'ja' | 'en';
}) {
  const [offset, setOffset] = useState(0);
  const lines = targets.flatMap(({ managerId, goal }) => [
    `${goal.title ?? goal.objective} · ${goal.id}`, goal.repositoryDirectory, managerId,
  ].flatMap((line) => layoutQuestionBody(toDisplayText(sanitizeSensitiveText(line)), Math.max(1, columns - 4))));
  const warning = layoutQuestionBody(getLabel('manager.deleteWarning', lang), Math.max(1, columns - 4));
  const hint = layoutQuestionBody(getLabel('manager.goalBatchConfirmHint', lang), Math.max(1, columns - 4));
  const height = Math.max(1, rows - warning.length - hint.length - 5);
  const maximum = Math.max(0, lines.length - height);
  const start = Math.min(offset, maximum);
  useInput((_input, key) => {
    if (key.pageUp || key.pageDown) setOffset((current) => Math.max(0, Math.min(maximum,
      Math.min(current, maximum) + (key.pageUp ? -height : height))));
  });
  return <Box borderStyle="round" paddingX={1} flexDirection="column" width={columns}>
    <Text bold>{getLabel('manager.deleteConfirmation', lang)}</Text>
    <Text>{lines.slice(start, start + height).join('\n')}</Text>
    <Text dimColor>{warning.join('\n')}</Text>
    <Text inverse={!approve}>{getLabel('manager.cancelAbort', lang)}</Text>
    <Text inverse={approve}>{getLabel('manager.confirmDelete', lang)}</Text>
    <Text dimColor>{hint.join('\n')}</Text>
  </Box>;
}
