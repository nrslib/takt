import { basename } from 'node:path';
import { Box, Text } from 'ink';
import type { Key } from 'ink';
import { useRef, useState } from 'react';
import { conversationId } from '../../infra/conversations/identity.js';
import { getLabel } from '../../shared/i18n/index.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { snapshotItemKey, type SnapshotDisplayItem } from '../manager/snapshotChanges.js';
import { goalObjectiveHeading, normalizeGoalObjectiveForDisplay } from '../manager/summaryDisplay.js';
import { layoutQuestionBody } from '../manager/questionBodyLayout.js';
import { toDisplayText, toSingleLineText } from '../tui/displayText.js';
import { goalDeletionTargetKey } from '../manager/useGoalDeletionBatch.js';

type ManagerItem = Extract<SnapshotDisplayItem, { kind: 'director_manager' }>;
type GoalItem = Extract<SnapshotDisplayItem, { kind: 'director_goal' }>;
type InventoryKind = 'director_goal' | 'director_manager';
type Navigation = { kind: InventoryKind; key: string | null; detailOffset: number | null };
type Language = 'en' | 'ja';

function displayText(text: string): string { return toSingleLineText(sanitizeSensitiveText(toDisplayText(text))); }

function shortManagerId(id: string): string { return id.slice('manager-'.length, 'manager-'.length + 8); }

function managerName(item: ManagerItem): string {
  return displayText(item.manager.kind === 'workspace' ? item.manager.name : basename(item.manager.repositoryDirectory));
}

function goalStatus({ goal, preparedPr }: GoalItem, lang: Language): string {
  if (goal.executionStatus === 'aborted') return getLabel('manager.goalStates.aborted', lang);
  if (goal.status === 'completed') return getLabel('manager.goalStates.completed', lang);
  if (goal.executionStatus === 'paused') return getLabel('manager.goalStates.paused', lang);
  if (preparedPr !== undefined) return getLabel('director.inventory.preparedPr', lang, { number: String(preparedPr.number) });
  if (goal.status === 'awaiting_merge') return getLabel('director.inventory.pullRequestStage', lang);
  return getLabel('manager.goalStates.active', lang);
}

export function useDirectorInventory(items: readonly SnapshotDisplayItem[], rows: number, width: number, lang: Language) {
  const [navigation, setNavigation] = useState<Navigation | null>(null);
  const current = useRef<Navigation | null>(null);
  const [marked, setMarked] = useState<ReadonlySet<string>>(() => new Set());
  const markedRef = useRef<ReadonlySet<string>>(marked);
  const update = (next: Navigation | null): void => { current.current = next; setNavigation(next); };
  const managers = new Map(items.flatMap((item) => item.kind === 'director_manager' ? [[conversationId(item.manager), item]] : []));
  const candidates = navigation === null ? [] : items.filter((item): item is ManagerItem | GoalItem => item.kind === navigation.kind);
  const managerLabel = (id: string) => {
    const item = managers.get(id);
    return item === undefined ? `Manager ${shortManagerId(id)}` : `${managerName(item)} · ${shortManagerId(id)}`;
  };
  const index = Math.max(0, candidates.findIndex((item) => snapshotItemKey(item) === navigation?.key));
  const selected = candidates.find((item) => snapshotItemKey(item) === navigation?.key);
  const selectedGoal = navigation?.detailOffset === null && selected?.kind === 'director_goal' ? selected : undefined;
  const readSelectedGoal = (): GoalItem | undefined => {
    const target = current.current;
    if (target?.kind !== 'director_goal' || target.detailOffset !== null) return undefined;
    return items.find((item): item is GoalItem => item.kind === 'director_goal' && snapshotItemKey(item) === target.key);
  };
  const readMarkedGoals = (): GoalItem[] => items.filter((item): item is GoalItem => item.kind === 'director_goal'
    && markedRef.current.has(goalDeletionTargetKey(item)));
  const toggleGoal = (): void => {
    const item = readSelectedGoal();
    if (item === undefined) return;
    const key = goalDeletionTargetKey(item);
    const next = new Set(markedRef.current);
    if (next.has(key)) next.delete(key); else next.add(key);
    markedRef.current = next;
    setMarked(next);
  };
  const pageRows = Math.max(2, Math.min(12, rows - 9));
  const pageSize = Math.floor(pageRows / 2);
  const pageStart = Math.floor(index / pageSize) * pageSize;
  const detail = navigation?.detailOffset === null || selected === undefined ? [] : detailLines(selected);
  const lastOffset = Math.max(0, detail.length - pageRows);
  function detailLines(selected: ManagerItem | GoalItem): string[] {
    if (selected.kind === 'director_manager') {
      const { manager } = selected;
      return [managerName(selected), conversationId(manager),
        getLabel('director.inventory.repositories', lang),
        ...(manager.repositoryDirectories.length === 0 ? [getLabel('director.inventory.noRepositories', lang)]
          : manager.repositoryDirectories.map(displayText)),
      ].flatMap((line) => layoutQuestionBody(line, width));
    }
    return [`${goalStatus(selected, lang)} · ${selected.goal.id}`, displayText(selected.goal.repositoryDirectory),
      managerLabel(selected.managerId),
      ...(selected.preparedPr === undefined ? [] : [displayText(selected.preparedPr.url),
        getLabel('director.inventory.preparedHead', lang, { head: selected.preparedPr.head }),
        getLabel('director.inventory.verifyPreparedPr', lang)]),
      '', sanitizeSensitiveText(normalizeGoalObjectiveForDisplay(selected.goal.objective))].flatMap((line) => layoutQuestionBody(line, width));
  }
  const open = (kind: InventoryKind): void => {
    const first = items.find((item) => item.kind === kind);
    update({ kind, key: first === undefined ? null : snapshotItemKey(first), detailOffset: null });
  };
  const handleInput = (key: Key): boolean => {
    const target = current.current;
    if (target === null) return false;
    if (key.escape) {
      update(target.detailOffset === null ? null : { ...target, detailOffset: null });
      return true;
    }
    const step = key.upArrow ? -1 : key.downArrow ? 1 : key.pageUp ? -pageSize : key.pageDown ? pageSize : 0;
    if (target.detailOffset !== null) {
      if (step !== 0) update({ ...target, detailOffset: Math.max(0, Math.min(lastOffset,
        Math.min(lastOffset, target.detailOffset) + (key.pageUp ? -pageRows : key.pageDown ? pageRows : step))) });
    } else if (key.return || step !== 0) {
      const targetIndex = Math.max(0, candidates.findIndex((item) => snapshotItemKey(item) === target.key));
      const item = candidates[Math.max(0, Math.min(candidates.length - 1, targetIndex + step))];
      if (item !== undefined) update({ ...target, key: snapshotItemKey(item), detailOffset: key.return ? 0 : null });
    }
    return true;
  };
  const entries = candidates.slice(pageStart, pageStart + pageSize).map((item) => {
    const key = snapshotItemKey(item);
    const selected = key === navigation?.key;
    if (item.kind === 'director_manager') {
      const assignment = item.manager;
      const title = `${shortManagerId(conversationId(assignment))} · ${managerName(item)}`;
      const description = assignment.kind === 'workspace'
        ? getLabel('director.inventory.workspaceCount', lang, { count: String(assignment.repositoryDirectories.length) })
        : displayText(assignment.repositoryDirectory);
      return { key, selected, title, description };
    }
    const title = goalObjectiveHeading(item.goal.objective, item.goal.title);
    const description = `${displayText(basename(item.goal.repositoryDirectory))} · ${goalStatus(item, lang)} · ${item.goal.id.slice(0, 8)} · ${managerLabel(item.managerId)}`;
    return { key, selected, title: `${marked.has(goalDeletionTargetKey(item)) ? '[x] ' : ''}${title}`, description };
  });
  const offset = Math.min(navigation?.detailOffset ?? 0, lastOffset);
  return { navigation, entries, detail: detail.slice(offset, offset + pageRows), count: candidates.length,
    open, handleInput, selectedGoal, readSelectedGoal, readMarkedGoals, toggleGoal,
    isOpen: () => current.current !== null };
}

export function DirectorInventoryDialog({ inventory, lang, readStatus, canDeleteGoal }: {
  inventory: ReturnType<typeof useDirectorInventory>;
  lang: Language;
  readStatus: 'reading' | 'complete' | 'incomplete';
  canDeleteGoal: boolean;
}) {
  if (inventory.navigation === null) return null;
  const label = (key: string) => getLabel(`director.inventory.${key}`, lang);
  const goals = inventory.navigation.kind === 'director_goal';
  const detail = inventory.navigation.detailOffset !== null;
  return <Box borderStyle="round" paddingX={1} flexDirection="column">
    <Text bold wrap="truncate-end">{label(goals ? 'goals' : 'managers')} · {inventory.count}</Text>
    {readStatus !== 'complete' && <Text color="yellow">{label(readStatus)}</Text>}
    {detail ? <Text>{inventory.detail.length === 0 ? label('missing') : inventory.detail.join('\n')}</Text>
      : inventory.entries.length === 0 ? readStatus === 'complete' && <Text>{label(goals ? 'noGoals' : 'noManagers')}</Text>
        : inventory.entries.map((item) => <Box key={item.key} flexDirection="column">
          <Text inverse={item.selected} wrap="truncate-end">{item.title}</Text>
          <Text dimColor wrap="truncate-end">{item.description}</Text>
        </Box>)}
    <Text dimColor>{label(detail ? 'detailHint' : 'listHint')}{canDeleteGoal && ` / ${label('deleteHint')}`}</Text>
    {goals && !detail && inventory.count > 0 && <Text dimColor>{getLabel('manager.goalBatchSelectHint', lang, { count: String(inventory.readMarkedGoals().length) })}</Text>}
  </Box>;
}
