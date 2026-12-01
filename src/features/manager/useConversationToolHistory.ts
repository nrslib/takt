import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getLabel } from '../../shared/i18n/index.js';
import { groupToolActivities, projectToolActivityDetail, toolActivityGroupSummary } from '../../shared/tool-activity/presentation.js';
import type { ToolActivityEntry } from '../../shared/tool-activity/types.js';
import { MARKER_WIDTH } from '../tui/transcriptOutput.js';
import {
  completedToolTranscript, createToolActivityViewState, moveToolActivityView, toggleToolActivityView, toolActivityViewPage,
  type ToolActivityViewState,
} from '../tui/toolActivityViewState.js';
import type { ConversationClientSnapshot, ConversationIpcClient } from './conversationIpcClient.js';
import { ToolActivityDisplayStore, toolTurnKey } from './toolActivityDisplayStore.js';

export function useConversationToolHistory(
  client: Pick<ConversationIpcClient, 'subscribe' | 'getSnapshot' | 'onOutput'>,
  running: NonNullable<ConversationClientSnapshot['state']>['running'] | undefined,
  lang: 'ja' | 'en',
  columns: number,
  snapshotItems?: ConversationClientSnapshot['items'],
) {
  const [store] = useState(() => new ToolActivityDisplayStore(client));
  const { display, ready } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [navigation, setNavigation] = useState(createToolActivityViewState);
  const previousTurn = useRef<string | undefined>(undefined);
  const context = display.history.entries().at(-1)?.context;
  const turn = running != null ? toolTurnKey(running) : context?.operationId === undefined ? undefined
    : toolTurnKey({ operationId: context.operationId, generation: context.generation });
  const state = previousTurn.current === turn ? navigation : createToolActivityViewState();
  useEffect(() => {
    if (previousTurn.current === turn) return;
    previousTurn.current = turn;
    setNavigation(createToolActivityViewState());
  }, [turn]);

  const turnGroups = ready ? display.groups() : [];
  const pastEntries = useMemo(() => {
    const entries = new Map<string, ToolActivityEntry>();
    if (!ready || !state.expanded || snapshotItems === undefined) return entries;
    for (const item of snapshotItems.slice().reverse()) {
      if (item.kind !== 'tool_history' || toolTurnKey(item.history) === turn) continue;
      for (const entry of item.history.history.entries) {
        if (entry.status !== 'running') entries.set(entry.key, entry);
      }
    }
    return entries;
  }, [ready, snapshotItems, state.expanded, turn]);
  const pastGroups = useMemo(() => groupToolActivities([...pastEntries.values()]), [pastEntries]);
  const compactGroups = turnGroups.flatMap((group) => {
    const entries = group.entries.filter((entry) => entry.status === 'running');
    return entries.length === 0 ? [] : [{ ...group, summary: toolActivityGroupSummary(entries[0]!, entries.length), entries }];
  });
  const labels = {
    compact: getLabel('tui.ui.toolHistoryCompact', lang), expanded: getLabel('tui.ui.toolHistoryExpanded', lang),
    more: getLabel('tui.ui.toolHistoryMore', lang), end: getLabel('tui.ui.toolHistoryEnd', lang),
    completion: getLabel('tui.ui.toolHistoryCompletion', lang), running: getLabel('tui.ui.toolHistoryRunning', lang),
  };
  const groupsFor = (view: ToolActivityViewState) => view.expanded ? [...turnGroups, ...pastGroups] : compactGroups;
  const reader = {
    detail(key: string, offset: number) {
      const entry = pastEntries.get(key);
      return entry === undefined ? display.detail(key, offset) : projectToolActivityDetail(entry, offset);
    },
  };
  const page = (height: number, view = state) => toolActivityViewPage(reader, groupsFor(view), view, columns - MARKER_WIDTH,
    Math.max(0, height - 1), labels);
  const hasHistory = turnGroups.length > 0 || (ready && snapshotItems?.some((item) => item.kind === 'tool_history') === true);
  const height = (availableRows: number): number => !hasHistory ? 0
    : groupsFor(state).length === 0 ? Math.min(1, availableRows) : availableRows;

  const committed = useRef(new Set<string>());
  const transcriptLayout = useRef({ columns, labels });
  transcriptLayout.current = { columns, labels };
  const transcript = (entry: ToolActivityEntry): string | undefined => {
    const key = JSON.stringify([entry.context?.operationId, entry.context?.generation, entry.key]);
    if (entry.status === 'running' || committed.current.has(key)) return;
    committed.current.add(key);
    return completedToolTranscript(entry, transcriptLayout.current.columns, transcriptLayout.current.labels);
  };
  return {
    liveReady: () => store.getSnapshot().ready, state, labels, page, height, transcript,
    browse(direction: 'toggle' | 'previous' | 'next', height: number): void {
      if (height <= 0) return;
      setNavigation((current) => direction === 'toggle' ? toggleToolActivityView(current)
        : moveToolActivityView(current, page(height, current), direction));
    },
  };
}
