import { RELEASE_UNCONFIRMED_LABEL } from '../../shared/acceptance.js';
import { useEffect, useRef, useState, type Ref } from 'react';
import type { Goal } from '../../../../src/features/web-ui/director-api.js';
import { deriveGoalTitle } from '../../../../src/shared/utils/goal-title.js';
import { markdownPreview } from '../../shared/markdown-view.js';
import { canRecheck, canRelease, canRetry, canSubmit, isUnresolved, useDirectorOperations } from '../../shared/operations.js';

type Action = 'pause' | 'resume';
type Attempt = { key: string; action: Action; synchronized: boolean; title: string; repository: string };

function goalTitle(goal: Goal): string {
  return markdownPreview(goal.title ?? deriveGoalTitle(goal.objective));
}

function actionFor(goal: Goal): Action | undefined {
  if (goal.lane === 'done' || goal.executionStatus === 'aborted') return undefined;
  return goal.executionStatus === 'active' ? 'pause' : 'resume';
}

export function useGoalExecution(goals: readonly Goal[], refresh: () => void, operationIds: boolean, available: boolean) {
  const { submissions, submit, recheck, retry, release } = useDirectorOperations(refresh, operationIds);
  const [attempts, setAttempts] = useState<ReadonlyMap<string, Attempt>>(() => new Map());
  const sequence = useRef(0);
  const submitting = useRef(new Set<string>());

  useEffect(() => {
    setAttempts((current) => {
      const observed = goals.flatMap((goal) => {
        const attempt = current.get(goal.id);
        return attempt !== undefined && !attempt.synchronized && actionFor(goal) !== attempt.action
          ? [[goal.id, { ...attempt, synchronized: true }] as const] : [];
      });
      return observed.length === 0 ? current : new Map([...current, ...observed]);
    });
  }, [goals]);

  function control(goal: Goal) {
    const latest = goals.find(({ id }) => id === goal.id);
    const action = latest === undefined || !available ? undefined : actionFor(latest);
    const attempt = attempts.get(goal.id);
    const result = attempt === undefined ? undefined : submissions.get(attempt.key);
    const canChange = action !== undefined && (canSubmit(result)
      || (result?.phase === 'completed' && (attempt?.synchronized === true || attempt?.action !== action)));
    return {
      action,
      canChange,
      message: result?.message,
      canRecheck: canRecheck(result),
      change() {
        if (action === undefined || !canChange || submitting.current.has(goal.id)) return;
        submitting.current.add(goal.id);
        const key = JSON.stringify([goal.id, ++sequence.current]);
        setAttempts((current) => new Map(current).set(goal.id, {
          key, action, synchronized: false, title: goalTitle(goal), repository: goal.repository,
        }));
        void submit(key, { kind: 'goal-execution', goal: goal.id, action }).finally(() => submitting.current.delete(goal.id));
      },
      recheck() {
        if (canRecheck(result) && attempt !== undefined) void recheck(attempt.key);
      },
      release: canRelease(result) && attempt !== undefined ? () => release(attempt.key) : undefined,
      retry: operationIds && canRetry(result) && attempt !== undefined ? () => void retry(attempt.key) : undefined,
    };
  }
  const listed = new Set(goals.map(({ id }) => id));
  const unlisted = [...attempts].flatMap(([id, { key, action, title, repository }]) => {
    const result = submissions.get(key);
    return listed.has(id) || result === undefined || !isUnresolved(result) ? [] : [{
      key, action, title, repository, message: result.message, canRecheck: canRecheck(result),
      recheck: () => void recheck(key), release: canRelease(result) ? () => release(key) : undefined,
      retry: operationIds && canRetry(result) ? () => void retry(key) : undefined,
    }];
  });
  return { control, unlisted };
}

type GoalControl = ReturnType<ReturnType<typeof useGoalExecution>['control']>;

export function GoalExecution({ control }: { control: GoalControl }) {
  return (
    <div className="goal-execution small">
      {control.action !== undefined && <button type="button" disabled={!control.canChange} onClick={control.change}>
        {control.action === 'pause' ? '一時停止' : '再開'}
      </button>}
      {control.message !== undefined && <p role="status">{control.message}</p>}
      {control.canRecheck && <button type="button" onClick={control.recheck}>結果を確認</button>}
      {control.retry !== undefined && <button type="button" onClick={control.retry}>同じ操作を再試行</button>}
      {control.release !== undefined && <button type="button" onClick={control.release}>{RELEASE_UNCONFIRMED_LABEL}</button>}
    </div>
  );
}

export function GoalDialog({ goals, controls, executionAvailable, dialogRef, onClose }: {
  goals: readonly Goal[];
  executionAvailable: boolean;
  controls: ReturnType<typeof useGoalExecution>;
  dialogRef: Ref<HTMLDialogElement>;
  onClose: () => void;
}) {
  return (
    <dialog ref={dialogRef} className="goal-dialog" aria-labelledby="director-goals-title" onClose={onClose}>
      <header className="heading actions">
        <h2 id="director-goals-title">ゴール</h2>
        <form method="dialog"><button type="submit" aria-label="ゴール一覧を閉じる">×</button></form>
      </header>
      {!executionAvailable && <p className="small">接続中の daemon では Web から一時停止・再開できません。</p>}
      {controls.unlisted.map(({ key, action, title, repository, message, canRecheck, recheck, retry, release }) => (
        <div key={key} className="actions">
          <p className="small">{title} · {repository}</p>
          <p className="small" role="status">{action === 'pause' ? '一時停止' : '再開'} · {message}</p>
          {canRecheck && <button type="button" onClick={recheck}>結果を確認</button>}
          {retry !== undefined && <button type="button" onClick={retry}>同じ操作を再試行</button>}
          {release !== undefined && <button type="button" onClick={release}>{RELEASE_UNCONFIRMED_LABEL}</button>}
        </div>
      ))}
      {goals.length === 0
        ? <p className="small">ゴールはありません。</p>
        : <ul>{goals.map((goal) => (
          <li key={goal.id}>
            <h3>{goalTitle(goal)}</h3>
            <p className="small">{goal.repository} · {goal.executionStatus === 'paused' ? '一時停止中'
              : goal.executionStatus === 'aborted' ? '中止' : goal.lane === 'done' ? '完了' : '有効'}</p>
            <GoalExecution control={controls.control(goal)} />
          </li>
        ))}</ul>}
    </dialog>
  );
}
