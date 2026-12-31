import type { Key } from 'ink';
import { useEffect, useRef, useState } from 'react';
import { getLabel } from '../../shared/i18n/index.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import type { ConversationClientSnapshot, ConversationIpcClient } from './conversationIpcClient.js';
import type { ConversationDisplayGoal, OperationResult } from './conversationPort.js';

export interface GoalDeletionTarget {
  managerId: string;
  goal: Pick<ConversationDisplayGoal, 'id' | 'title' | 'objective' | 'status' | 'executionStatus' | 'repositoryDirectory'>;
}

type Entry = { target: GoalDeletionTarget; operationId?: string;
  status: 'queued' | 'sending' | 'waiting' | 'deleted' | 'failed' | 'unconfirmed' };
type Confirmation = { targets: readonly GoalDeletionTarget[]; approve: boolean };

export function goalDeletionTargetKey({ managerId, goal }: GoalDeletionTarget): string {
  return JSON.stringify([managerId, goal.repositoryDirectory, goal.id]);
}

function matches(snapshot: ConversationClientSnapshot, target: GoalDeletionTarget): boolean {
  return snapshot.items.some((item) => {
    if (item.kind !== 'goal' && item.kind !== 'director_goal') return false;
    const managerId = item.kind === 'director_goal' ? item.managerId : snapshot.state?.conversationId;
    return managerId === target.managerId && item.goal.repositoryDirectory === target.goal.repositoryDirectory
      && item.goal.id === target.goal.id && item.goal.objective === target.goal.objective
      && item.goal.title === target.goal.title && item.goal.status === target.goal.status
      && item.goal.executionStatus === target.goal.executionStatus;
  });
}

export function useGoalDeletionBatch(client: Pick<ConversationIpcClient, 'getSnapshot' | 'submit'>,
  snapshot: ConversationClientSnapshot, lang: 'ja' | 'en', report: (message: string) => void, refresh: () => void) {
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const confirming = useRef<Confirmation | null>(null);
  const [entries, setEntries] = useState<readonly Entry[]>([]);
  const current = useRef<readonly Entry[]>([]);
  const mounted = useRef(true);
  const latest = useRef({ client, report, refresh, lang });
  latest.current = { client, report, refresh, lang };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const update = (next: readonly Entry[]): void => { current.current = next; if (mounted.current) setEntries(next); };
  const confirm = (next: Confirmation | null): void => { confirming.current = next; setConfirmation(next); };
  const busy = () => current.current.some(({ status }) => status === 'queued' || status === 'sending' || status === 'waiting');
  const finish = (index: number, status: 'deleted' | 'failed' | 'unconfirmed', message: string): void => {
    const entry = current.current[index]!;
    update(current.current.map((item, position) => position === index ? { ...item, status } : item));
    const { goal } = entry.target;
    latest.current.report(`${goal.objective}\n${goal.repositoryDirectory} · ${goal.id}\n${message}`);
    latest.current.refresh();
    next();
  };
  const observeResult = (operationId: string, result: OperationResult): boolean => {
    const index = current.current.findIndex((entry) => entry.operationId === operationId);
    if (index < 0) return false;
    const entry = current.current[index]!;
    if (entry.status !== 'waiting' && entry.status !== 'unconfirmed') return true;
    if (entry.status === 'unconfirmed' && result.kind !== 'notice' && result.kind !== 'error') return true;
    finish(index, result.kind === 'notice' ? 'deleted' : result.kind === 'error' ? 'failed' : 'unconfirmed',
      result.kind === 'notice' || result.kind === 'error' ? result.message : getLabel('director.inventory.deleteUnconfirmed', latest.current.lang));
    return true;
  };
  function next(): void {
    if (!mounted.current || current.current.some(({ status }) => status === 'sending' || status === 'waiting')) return;
    const index = current.current.findIndex(({ status }) => status === 'queued');
    if (index < 0) return;
    const entry = current.current[index]!;
    const { client, lang } = latest.current;
    const snapshot = client.getSnapshot();
    if (snapshot.connection !== 'connected' || snapshot.readStatus !== 'complete') return;
    if (!matches(snapshot, entry.target)) {
      queueMicrotask(() => {
        if (!mounted.current || current.current[index]?.status !== 'queued') return;
        const snapshot = latest.current.client.getSnapshot();
        if (snapshot.connection !== 'connected' || snapshot.readStatus !== 'complete') return;
        if (!matches(snapshot, entry.target)) finish(index, 'failed', getLabel('director.inventory.deleteStale', latest.current.lang));
      });
      return;
    }
    update(current.current.map((item, position) => position === index ? { ...item, status: 'sending' } : item));
    const { goal, managerId } = entry.target;
    const command = snapshot.state?.assignment.kind === 'daemon'
      ? { kind: 'delete_director_goal' as const, target: { managerId, repositoryDirectory: goal.repositoryDirectory, goalId: goal.id } }
      : { kind: 'delete_goal' as const, goalId: goal.id, repositoryDirectory: goal.repositoryDirectory };
    void client.submit(command, (operationId) => {
      update(current.current.map((item, position) => position === index ? { ...item, operationId, status: 'waiting' } : item));
    }).then((receipt) => {
      if (!mounted.current) return;
      if (receipt.kind === 'error' && current.current[index]?.status === 'sending') finish(index, 'failed', receipt.message);
    }).catch((error: unknown) => {
      const status = current.current[index]?.status;
      if (mounted.current && (status === 'sending' || status === 'waiting')) {
        finish(index, 'unconfirmed', `${getLabel('director.inventory.deleteUnconfirmed', lang)}\n${getErrorMessage(error)}`);
      }
    });
  }
  useEffect(() => {
    for (const item of snapshot.items) if (item.kind === 'turn_result') observeResult(item.operationId, item.result);
    next();
  }, [snapshot]);
  const open = (targets: readonly GoalDeletionTarget[]): void => {
    if (busy() || confirming.current !== null || targets.length === 0) return;
    const unique = new Map(targets.map((target) => [goalDeletionTargetKey(target), { ...target, goal: { ...target.goal } }]));
    confirm({ targets: [...unique.values()], approve: false });
  };
  const handleInput = (key: Key): boolean => {
    const active = confirming.current;
    if (active === null) return false;
    if (key.escape) confirm(null);
    else if (key.upArrow || key.downArrow) confirm({ ...active, approve: key.downArrow });
    else if (key.return) {
      confirm(null);
      if (active.approve) {
        update([...current.current, ...active.targets.map((target): Entry => ({ target, status: 'queued' }))]);
        next();
      }
    }
    return true;
  };
  return { confirmation, open, handleInput, observeResult, busy: busy(), isBusy: busy,
    isConfirming: () => confirming.current !== null,
    deleted: new Set(entries.filter(({ status }) => status === 'deleted').map(({ target }) => goalDeletionTargetKey(target))) };
}
