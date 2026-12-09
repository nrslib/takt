import { useEffect, useRef, useState, type Ref } from 'react';
import type { Goal } from '../../../../src/features/web-ui/director-api.js';
import { deriveGoalTitle } from '../../../../src/shared/utils/goal-title.js';
import { markdownPreview } from '../../shared/markdown-view.js';
import { canSubmit, useDirectorOperations } from '../../shared/operations.js';

type Action = 'pause' | 'resume';
type Attempt = { key: string; action: Action; synchronized: boolean };

function actionFor(goal: Goal): Action | undefined {
  if (goal.lane === 'done' || goal.executionStatus === 'aborted') return undefined;
  return goal.executionStatus === 'active' ? 'pause' : 'resume';
}

export function useGoalExecution(goals: readonly Goal[], refresh: () => void) {
  const { submissions, submit, recheck } = useDirectorOperations(refresh);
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
    const action = latest === undefined ? undefined : actionFor(latest);
    const attempt = attempts.get(goal.id);
    const result = attempt === undefined ? undefined : submissions.get(attempt.key);
    const canChange = action !== undefined && (canSubmit(result)
      || (result?.phase === 'completed' && (attempt?.synchronized === true || attempt?.action !== action)));
    return {
      action,
      canChange,
      message: result?.message,
      canRecheck: result?.phase === 'unconfirmed',
      change() {
        if (action === undefined || !canChange || submitting.current.has(goal.id)) return;
        submitting.current.add(goal.id);
        const key = JSON.stringify([goal.id, ++sequence.current]);
        setAttempts((current) => new Map(current).set(goal.id, { key, action, synchronized: false }));
        void submit(key, { kind: 'goal-execution', goal: goal.id, action }).finally(() => submitting.current.delete(goal.id));
      },
      recheck() {
        if (result?.phase === 'unconfirmed' && attempt !== undefined) void recheck(attempt.key);
      },
    };
  }
  return control;
}

type GoalControl = ReturnType<ReturnType<typeof useGoalExecution>>;

export function GoalExecution({ control }: { control: GoalControl }) {
  return (
    <div className="goal-execution small">
      {control.action !== undefined && <button type="button" disabled={!control.canChange} onClick={control.change}>
        {control.action === 'pause' ? '一時停止' : '再開'}
      </button>}
      {control.message !== undefined && <p role="status">{control.message}</p>}
      {control.canRecheck && <button type="button" onClick={control.recheck}>結果を確認</button>}
    </div>
  );
}

export function GoalDialog({ goals, control, dialogRef, onClose }: {
  goals: readonly Goal[];
  control: (goal: Goal) => GoalControl;
  dialogRef: Ref<HTMLDialogElement>;
  onClose: () => void;
}) {
  return (
    <dialog ref={dialogRef} className="goal-dialog" aria-labelledby="director-goals-title" onClose={onClose}>
      <header className="heading actions">
        <h2 id="director-goals-title">ゴール</h2>
        <form method="dialog"><button type="submit" aria-label="ゴール一覧を閉じる">×</button></form>
      </header>
      {goals.length === 0
        ? <p className="small">ゴールはありません。</p>
        : <ul>{goals.map((goal) => (
          <li key={goal.id}>
            <h3>{markdownPreview(goal.title ?? deriveGoalTitle(goal.objective))}</h3>
            <p className="small">{goal.repository} · {goal.executionStatus === 'paused' ? '一時停止中'
              : goal.executionStatus === 'aborted' ? '中止' : goal.lane === 'done' ? '完了' : '有効'}</p>
            <GoalExecution control={control(goal)} />
          </li>
        ))}</ul>}
    </dialog>
  );
}
