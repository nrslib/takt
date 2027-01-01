import { useEffect, useLayoutEffect, useRef, useState, type Ref } from 'react';
import type { Goal } from '../../../../src/features/web-ui/director-api.js';
import { deriveGoalTitle } from '../../../../src/shared/utils/goal-title.js';
import { RELEASE_UNCONFIRMED_LABEL } from '../../shared/acceptance.js';
import { markdownPreview } from '../../shared/markdown-view.js';
import { ModalDialog, useDialogBackdropDismiss } from '../../shared/modal-dialog.js';
import { canRecheck, canRelease, canRetry, canSubmit, isUnresolved, useDirectorOperations } from '../../shared/operations.js';

export function useGoalDeletion(available: boolean, refresh: () => void, goals: readonly Goal[], inventoryAvailable: boolean) {
  const { submissions, submit, recheck, retry, release } = useDirectorOperations(refresh, available);
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [selected, setSelected] = useState<ReadonlyMap<string, Goal>>(() => new Map());
  const [confirmation, setConfirmation] = useState<readonly Goal[] | null>(null);
  const [batchTargets, setBatchTargets] = useState<readonly Goal[]>([]);
  const [stale, setStale] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [unsentReasons, setUnsentReasons] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [working, setWorking] = useState(false);
  const submitting = useRef(false);
  const batchActionFocus = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const latest = useRef({ available, inventoryAvailable, goals });
  latest.current = { available, inventoryAvailable, goals };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const deleted = new Set([...submissions].filter(([, entry]) => entry.phase === 'completed').map(([key]) => key));
  useEffect(() => {
    setSelected((current) => {
      const retained = [...current].filter(([id]) => submissions.get(id)?.phase !== 'completed'
        && (!inventoryAvailable || goals.some((goal) => goal.id === id)));
      if (retained.length !== current.size) return new Map(retained);
      let changed = false;
      const next = new Map(current);
      for (const [id, selectedGoal] of current) {
        if (!inventoryAvailable) continue;
        const latestGoal = goals.find((goal) => goal.id === id);
        if (latestGoal !== undefined && (latestGoal.deletionVersion !== selectedGoal.deletionVersion
          || latestGoal.managerId !== selectedGoal.managerId || latestGoal.repositoryId !== selectedGoal.repositoryId
          || latestGoal.repository !== selectedGoal.repository || latestGoal.goalId !== selectedGoal.goalId
          || latestGoal.title !== selectedGoal.title
          || latestGoal.objective !== selectedGoal.objective || latestGoal.lane !== selectedGoal.lane
          || latestGoal.executionStatus !== selectedGoal.executionStatus)) {
          next.set(id, latestGoal);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [goals, inventoryAvailable, submissions]);

  function currentTarget(target: Goal): boolean {
    const current = latest.current;
    return current.available && current.inventoryAvailable && current.goals.some((goal) => goal.id === target.id
      && goal.managerId === target.managerId && goal.repositoryId === target.repositoryId && goal.goalId === target.goalId
      && goal.deletionVersion !== undefined && goal.deletionVersion === target.deletionVersion);
  }

  function canSelect(goal: Goal): boolean {
    return available && inventoryAvailable && !working && (selected.has(goal.id)
      || goal.deletionVersion !== undefined && canSubmit(submissions.get(goal.id)));
  }

  function toggle(goal: Goal): void {
    if (!available || !inventoryAvailable || working) return;
    setSelected((current) => {
      const next = new Map(current);
      if (next.has(goal.id)) next.delete(goal.id);
      else {
        if (goal.deletionVersion === undefined || !canSubmit(submissions.get(goal.id))) return current;
        next.set(goal.id, { ...goal });
      }
      return next;
    });
  }

  function remove(goal: Goal, version: string) {
    setTitles((current) => new Map(current).set(goal.id, `${titleOf(goal)} · ${goal.repository}`));
    return submit(goal.id, { kind: 'delete-goal', goal: goal.id, confirmation: version });
  }

  function approve(): void {
    if (submitting.current || confirmation === null || !confirmation.every(currentTarget)) return;
    const targets = confirmation;
    submitting.current = true;
    setWorking(true);
    setConfirmation(null);
    setBatchTargets(targets);
    setStale(new Map());
    setUnsentReasons(new Map());
    setSelected((current) => new Map([...current].filter(([id]) => !targets.some((goal) => goal.id === id))));
    void (async () => {
      try {
        for (const goal of targets) {
          if (!mounted.current) break;
          if (!currentTarget(goal) || goal.deletionVersion === undefined) {
            setStale((current) => new Map(current).set(goal.id, 'ゴールの情報が変わりました。内容を確認し直してください。'));
            continue;
          }
          const submission = submissions.get(goal.id);
          if (!canSubmit(submission)) {
            if (submission !== undefined && submission.phase !== 'completed') {
              setUnsentReasons((current) => new Map(current).set(goal.id, '既存の操作があるため、この一括削除では送信しませんでした。'));
            }
            continue;
          }
          await remove(goal, goal.deletionVersion);
        }
      } finally {
        submitting.current = false;
        if (mounted.current) setWorking(false);
      }
    })();
  }

  function controls(id: string) {
    const entry = submissions.get(id);
    return {
      message: entry?.message,
      canDelete: available && !working && canSubmit(entry),
      delete(goal: Goal, confirmation: string) {
        if (!available || !canSubmit(entry) || goal.id !== id || goal.deletionVersion !== confirmation) return;
        void remove(goal, confirmation);
      },
      recheck: canRecheck(entry) ? () => void recheck(id) : undefined,
      retry: available && canRetry(entry) ? () => void retry(id) : undefined,
      release: canRelease(entry) ? () => { release(id); } : undefined,
    };
  }

  const pending = [...submissions].flatMap(([id, entry]) => {
    if (!isUnresolved(entry)) return [];
    const { message, recheck, retry, release } = controls(id);
    return [{ key: id, label: `${titles.get(id) ?? 'ゴール'} · 削除`, message: message ?? entry.message, recheck, retry, release }];
  });

  const failures = batchTargets.flatMap((goal) => {
    const entry = submissions.get(goal.id);
    const staleMessage = stale.get(goal.id);
    const unsentMessage = unsentReasons.get(goal.id);
    if (staleMessage !== undefined) return [{ goal, message: staleMessage }];
    if (entry !== undefined) {
      if (!isUnresolved(entry) && entry.phase !== 'failed' && entry.phase !== 'rejected') return [];
      return [{ goal, message: entry.message }];
    }
    return unsentMessage === undefined ? [] : [{ goal, message: unsentMessage }];
  });
  const completedCount = batchTargets.filter((goal) => deleted.has(goal.id)).length;
  return { deleted, controls, pending, available, selected, canSelect, toggle, working, confirmation, failures, completedCount,
    batchActionFocus,
    canConfirm: confirmation !== null && !working && confirmation.every(currentTarget), approve,
    openConfirmation: (focusTarget?: HTMLDivElement | null) => {
      if (selected.size === 0 || submitting.current || !available || !inventoryAvailable) return;
      if (focusTarget !== undefined) batchActionFocus.current = focusTarget;
      const targets = [...selected.values()];
      targets.sort((left, right) => goals.findIndex(({ id }) => id === left.id) - goals.findIndex(({ id }) => id === right.id));
      setConfirmation(targets);
    },
    cancelConfirmation: () => setConfirmation(null) };
}

export function GoalDeletionCheckbox({ goal, deletion, focus }: {
  goal: Goal;
  deletion: ReturnType<typeof useGoalDeletion>;
  focus?: { key: string; ref: Ref<HTMLInputElement> };
}) {
  if (!deletion.available || goal.deletionVersion === undefined) return null;
  return <label className="goal-selection"><input type="checkbox" ref={focus?.ref} data-focus-key={focus?.key}
    checked={deletion.selected.has(goal.id)} disabled={!deletion.canSelect(goal)}
    onChange={() => deletion.toggle(goal)} aria-label={`${titleOf(goal)} · ${goal.repository} · ${goal.goalId} を削除対象に選択`} /></label>;
}

export function GoalDeletionBatchActions({ deletion }: { deletion: ReturnType<typeof useGoalDeletion> }) {
  if (!deletion.available) return null;
  return <div ref={deletion.batchActionFocus} className="goal-consult small" tabIndex={-1}>
    <span aria-live="polite">{deletion.selected.size}件選択中</span>{' '}
    <button type="button" disabled={deletion.selected.size === 0 || deletion.working}
      onClick={(event) => deletion.openConfirmation(event.currentTarget.closest<HTMLDivElement>('.goal-consult'))}>
      削除
    </button>
    {deletion.working && <p role="status">処理結果を確認しています。</p>}
    {deletion.completedCount > 0 && <p role="status">{deletion.completedCount}件のゴールを削除しました。</p>}
    {deletion.failures.map(({ goal, message }) => <p key={goal.id} role="status">
      {titleOf(goal)} · {goal.repository} · ID {goal.goalId} · {goal.managerId}: <span>{message}</span>
    </p>)}
  </div>;
}

export function GoalDeletionBatchConfirmation({ deletion }: { deletion: ReturnType<typeof useGoalDeletion> }) {
  if (deletion.confirmation === null) return null;
  return <ModalDialog title="ゴールを削除しますか？" className="goal-delete-dialog" onCancel={deletion.cancelConfirmation}
    fallbackFocus={deletion.batchActionFocus}>
    <ul style={{ maxHeight: '50vh', overflowY: 'auto' }}>{deletion.confirmation.map((goal) => <li key={goal.id}>
      <p>{titleOf(goal)} · {goal.repository}</p><p className="goal-record-id">ID {goal.goalId}</p>
      <p className="goal-record-id">Manager {goal.managerId}</p>
    </li>)}</ul>
    <p>ゴール、関連タスク、保存済みの Manager イベントの記録を削除します。削除は取り消せません。</p>
    {!deletion.canConfirm && <p role="status">ゴールの情報が変わりました。内容を確認し直してください。</p>}
    <div className="scope"><button type="button" data-initial-focus onClick={deletion.cancelConfirmation}>キャンセル</button>
      <button type="button" disabled={!deletion.canConfirm} onClick={deletion.approve}>削除する</button></div>
  </ModalDialog>;
}

function titleOf(goal: Goal): string {
  return markdownPreview(goal.title ?? deriveGoalTitle(goal.objective));
}

export function GoalDeletion({ goal, control, available, inventoryAvailable }: {
  goal: Goal | undefined;
  control: ReturnType<ReturnType<typeof useGoalDeletion>['controls']>;
  available: boolean;
  inventoryAvailable: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [confirmation, setConfirmation] = useState<{ version: string; title: string; repository: string; goalId: string; stale?: true }>();
  const version = goal?.deletionVersion;
  const canOpen = inventoryAvailable && control.canDelete && goal !== undefined && version !== undefined;
  const matches = canOpen && confirmation !== undefined && version === confirmation.version;
  const canConfirm = matches && confirmation.stale !== true;
  const visible = goal?.lane === 'done' || control.message !== undefined || confirmation !== undefined;
  const close = () => dialog.current?.close();
  useDialogBackdropDismiss(dialog, close, visible);
  useLayoutEffect(() => {
    if (confirmation !== undefined && !matches && confirmation.stale !== true) {
      setConfirmation({ ...confirmation, stale: true });
    }
  }, [confirmation, matches]);

  if (!visible) return null;

  return <div className="goal-consult small">
    {goal?.lane === 'done' && (available
      ? <button type="button" disabled={!canOpen} onClick={() => {
        if (!canOpen || dialog.current === null) return;
        setConfirmation({ version, title: titleOf(goal), repository: goal.repository, goalId: goal.goalId });
        dialog.current.showModal();
        cancel.current?.focus();
      }}>ゴールを削除</button>
      : <p>接続中の daemon では Web からゴールを削除できません。</p>)}
    {control.message !== undefined && <p role="status">{control.message}</p>}
    <div className="scope">
      {control.recheck && <button type="button" onClick={control.recheck}>結果を確認</button>}
      {control.retry && <button type="button" onClick={control.retry}>同じ操作を再試行</button>}
      {control.release && <button type="button" onClick={control.release}>{RELEASE_UNCONFIRMED_LABEL}</button>}
    </div>
    <dialog className="goal-delete-dialog" ref={dialog} aria-labelledby="goal-delete-title" aria-describedby="goal-delete-target goal-delete-warning"
      onClose={() => setConfirmation(undefined)} onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
      <h2 id="goal-delete-title">ゴールを削除しますか？</h2>
      <div id="goal-delete-target">
        <p>{confirmation?.title} · {confirmation?.repository}</p>
        <p className="small goal-record-id">ID {confirmation?.goalId}</p>
      </div>
      <p id="goal-delete-warning">ゴール、関連タスク、保存済みの Manager イベントの記録を削除します。削除は取り消せません。</p>
      {confirmation !== undefined && !canConfirm && <p role="status">ゴールの情報が変わりました。内容を確認し直してください。</p>}
      <div className="scope">
        <button ref={cancel} type="button" onClick={close}>キャンセル</button>
        <button type="button" disabled={!canConfirm} onClick={() => {
          if (!canConfirm) return;
          control.delete(goal, confirmation.version);
          dialog.current?.close();
        }}>削除する</button>
      </div>
    </dialog>
  </div>;
}
