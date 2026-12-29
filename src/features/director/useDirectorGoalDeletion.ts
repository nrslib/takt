import type { Key } from 'ink';
import { useEffect, useRef, useState } from 'react';
import { isGoalFinished } from '../../infra/goals/activity.js';
import { getLabel } from '../../shared/i18n/index.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import type { ConversationClientSnapshot, ConversationIpcClient } from '../manager/conversationIpcClient.js';
import type { ConversationCommand, OperationResult } from '../manager/conversationPort.js';
import type { SnapshotDisplayItem } from '../manager/snapshotChanges.js';
import { goalDeletionTargetKey, useGoalDeletionBatch } from '../manager/useGoalDeletionBatch.js';

type GoalItem = Extract<SnapshotDisplayItem, { kind: 'director_goal' }>;
type Target = Extract<ConversationCommand, { kind: 'delete_director_goal' }>['target'];
type Deletion =
  | { kind: 'confirming'; item: GoalItem; approve: boolean }
  | { kind: 'submitting' }
  | { kind: 'waiting'; target: Target; operationId: string }
  | { kind: 'refreshing'; target: Target };

function hasCurrentInventory(snapshot: ConversationClientSnapshot): boolean {
  return snapshot.connection === 'connected' && snapshot.readStatus === 'complete';
}

function matchesGoal(item: SnapshotDisplayItem, { goalId, repositoryDirectory }: Target): item is GoalItem {
  return item.kind === 'director_goal' && item.goal.id === goalId && item.goal.repositoryDirectory === repositoryDirectory;
}

function targetOf({ goal, managerId }: GoalItem): Target {
  return { goalId: goal.id, repositoryDirectory: goal.repositoryDirectory, managerId };
}

function matchesConfirmation(snapshot: ConversationClientSnapshot, item: GoalItem): boolean {
  const target = targetOf(item);
  return hasCurrentInventory(snapshot) && snapshot.items.some((candidate) => matchesGoal(candidate, target)
    && candidate.managerId === item.managerId && candidate.goal.objective === item.goal.objective
    && candidate.goal.status === item.goal.status && candidate.goal.executionStatus === item.goal.executionStatus);
}

export function useDirectorGoalDeletion(client: Pick<ConversationIpcClient, 'getSnapshot' | 'submit'>,
  snapshot: ConversationClientSnapshot, lang: 'ja' | 'en', report: (message: string) => void, refresh: () => void) {
  const [deletion, setDeletion] = useState<Deletion | null>(null);
  const latest = useRef<Deletion | null>(null);
  const reported = useRef(new Set<string>());
  const batch = useGoalDeletionBatch(client, snapshot, lang, report, refresh);
  const update = (next: Deletion | null): void => { latest.current = next; setDeletion(next); };
  const unconfirmed = getLabel('director.inventory.deleteUnconfirmed', lang);
  const observeResult = (operationId: string, result: OperationResult, write = report): boolean => {
    if (batch.observeResult(operationId, result)) return true;
    if (reported.current.has(operationId)) return true;
    const active = latest.current;
    if (active?.kind !== 'waiting' || operationId !== active.operationId) return false;
    reported.current.add(operationId);
    update(result.kind === 'notice' && client.getSnapshot().items.some((item) => matchesGoal(item, active.target))
      ? { kind: 'refreshing', target: active.target } : null);
    write(result.kind === 'notice' || result.kind === 'error' ? result.message : unconfirmed);
    refresh();
    return true;
  };
  const cancelStale = (): void => {
    update(null);
    report(getLabel('director.inventory.deleteStale', lang));
  };
  useEffect(() => {
    const active = latest.current;
    if (active?.kind === 'confirming' && !matchesConfirmation(snapshot, active.item)) cancelStale();
    if (active?.kind === 'waiting') {
      const saved = snapshot.items.find((item) => item.kind === 'turn_result' && item.operationId === active.operationId);
      if (saved?.kind === 'turn_result') observeResult(saved.operationId, saved.result);
    }
    if (active?.kind === 'refreshing' && hasCurrentInventory(snapshot) && !snapshot.items.some((item) => matchesGoal(item, active.target))) {
      update(null);
    }
  }, [snapshot, deletion]);

  const submit = (item: GoalItem): void => {
    if (!matchesConfirmation(client.getSnapshot(), item)) { cancelStale(); return; }
    const target = targetOf(item);
    update({ kind: 'submitting' });
    void client.submit({ kind: 'delete_director_goal', target }, (operationId) => {
      update({ kind: 'waiting', target, operationId });
    }).then((receipt) => {
      if (receipt.kind === 'error') { update(null); report(receipt.message); }
    }).catch((error: unknown) => {
      update(null);
      report(`${unconfirmed}\n${getErrorMessage(error)}`);
      refresh();
    });
  };
  const handleInput = (input: string, key: Key, selected: GoalItem | undefined, marked: readonly GoalItem[], inventoryOpen: boolean): boolean => {
    if (batch.handleInput(key)) return true;
    if (inventoryOpen && !key.ctrl && !key.meta && !key.super && !key.hyper && input.toLowerCase() === 'd'
      && selected !== undefined && marked.length > 0 && deletion === null) {
      batch.open(marked);
      return true;
    }
    if (inventoryOpen && batch.isBusy() && (key.return || input.toLowerCase() === 'd')) return true;
    const active = latest.current;
    if (active?.kind === 'confirming') {
      if (key.escape) update(null);
      else if (key.upArrow || key.downArrow) update({ ...active, approve: key.downArrow });
      else if (key.return) {
        if (active.approve) submit(active.item);
        else update(null);
      }
      return true;
    }
    if (!inventoryOpen || key.ctrl || key.meta || key.super || key.hyper || input.toLowerCase() !== 'd'
      || selected === undefined || !isGoalFinished(selected.goal)) return false;
    if (active === null) {
      if (matchesConfirmation(client.getSnapshot(), selected)) update({ kind: 'confirming', item: selected, approve: false });
      else cancelStale();
    }
    return true;
  };

  const deleted = deletion?.kind === 'refreshing' ? deletion.target : undefined;
  return {
    confirmation: deletion?.kind === 'confirming' ? deletion : null,
    waiting: deletion?.kind === 'submitting' || deletion?.kind === 'waiting',
    canConfirm: hasCurrentInventory(snapshot) && deletion === null && !batch.busy,
    items: snapshot.items.filter((item) => (deleted === undefined || !matchesGoal(item, deleted))
      && (item.kind !== 'director_goal' || !batch.deleted.has(goalDeletionTargetKey(item)))),
    handleInput, observeResult, batch,
  };
}
