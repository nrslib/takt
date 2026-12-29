import { Box, Text } from 'ink';
import type { ReactElement } from 'react';
import { getLabel } from '../../shared/i18n/index.js';
import { formatGoalName, formatPendingQuestion } from './goalDisplay.js';
import { goalObjectiveHeading } from './summaryDisplay.js';
import { MANAGER_SELECTION_PAGE_SIZE, managerGoalKey, type ManagerSelection } from './useManagerSelection.js';

function selectionGoalId(id: string, candidates: readonly { id: string }[]): string {
  const prefix = id.slice(0, 8);
  if (!candidates.some((candidate) => candidate.id !== id && candidate.id.startsWith(prefix))) return prefix;
  const suffix = id.slice(-8);
  return candidates.some((candidate) => candidate.id !== id && candidate.id.endsWith(suffix)) ? id : `…${suffix}`;
}

export function ManagerSelectionDialog({ selection, lang }: {
  selection: ManagerSelection; lang: 'en' | 'ja';
}): ReactElement {
  const end = selection.start + MANAGER_SELECTION_PAGE_SIZE;
  const rows = selection.kind === 'answer'
    ? selection.candidates.slice(selection.start, end).map((pending) => ({
      key: JSON.stringify([pending.goalId === null ? pending.owner : pending.repositoryDirectory, pending.goalId, pending.question.id]), text: formatPendingQuestion(pending, lang),
    }))
    : selection.kind === 'action' ? selection.candidates.slice(selection.start, end).map((action) => ({
      key: action, text: getLabel(`manager.goalActions.${action}`, lang),
    })) : selection.candidates.slice(selection.start, end).map((goal) => {
      const state = goal.executionStatus === 'aborted' ? 'aborted' : goal.status === 'completed' ? 'completed'
        : goal.executionStatus === 'paused' ? 'paused' : goal.status === 'awaiting_merge' ? 'awaiting_merge' : 'active';
      return {
        key: managerGoalKey(goal),
        text: `${selection.marked.includes(managerGoalKey(goal)) ? '[x] ' : ''}${selectionGoalId(goal.id, selection.candidates)} · ${formatGoalName(goalObjectiveHeading(goal.objective, goal.title))} — ${getLabel(`manager.goalStates.${state}`, lang)}`,
      };
    });
  return (
    <Box borderStyle="round" flexDirection="column">
      <Text bold>{getLabel(`manager.selectionTitles.${selection.kind}`, lang)}</Text>
      {rows.map((row, index) => (
        <Text key={row.key} inverse={selection.start + index === selection.index} wrap="truncate-end">{row.text}</Text>
      ))}
      <Text dimColor>{getLabel('manager.selectionHint', lang)}</Text>
      {selection.kind === 'goal' && <Text dimColor>{getLabel('manager.goalBatchSelectHint', lang, { count: String(selection.marked.length) })}</Text>}
    </Box>
  );
}
