import { useMemo, useState, type RefObject } from 'react';
import type { BoardActivity, Goal, Inventory } from '../../../../src/features/web-ui/director-api.js';
import { useFocusItem, useListFocus } from '../../shared/list-focus.js';
import { markdownPreview } from '../../shared/markdown-view.js';

const LANES = [
  ['attention', 'Attention'],
  ['work', 'Active'],
  ['merge', 'Awaiting merge'],
  ['done', 'Done'],
] as const satisfies readonly (readonly [Goal['lane'], string])[];
const ACTIVITY_LABELS = {
  running: 'Running',
  finishing: 'Finishing',
  queued: 'Queued',
  waiting: 'Waiting',
  unavailable: 'Status unavailable',
} satisfies Record<BoardActivity['status'], string>;

type GoalSelection = (goal: Goal) => void;

export function ProgressBoard({ inventory, selectedGoal, activityCurrent, onGoal, visible, boardRef, headingRef, rowsRef }: {
  inventory: Inventory;
  selectedGoal: string | undefined;
  activityCurrent: boolean;
  onGoal: GoalSelection;
  visible: boolean;
  boardRef: RefObject<HTMLElement | null>;
  headingRef: RefObject<HTMLHeadingElement | null>;
  rowsRef: RefObject<HTMLDivElement | null>;
}) {
  const [managerFilter, setManagerFilter] = useState('');
  const [repositoryFilter, setRepositoryFilter] = useState('');
  const onFocusedRemoval = useListFocus(rowsRef, headingRef);
  const manager = inventory.managers.find(({ id }) => id === managerFilter);
  const repository = manager?.repositories.find(({ id }) => id === repositoryFilter);
  if (managerFilter !== '' && manager === undefined) {
    setManagerFilter('');
    setRepositoryFilter('');
  } else if (repositoryFilter !== '' && repository === undefined) {
    setRepositoryFilter('');
  }
  const managers = manager === undefined ? inventory.managers : [manager];
  const goals = inventory.goals.filter((goal) => (manager === undefined || manager.id === goal.managerId)
    && (repository === undefined || repository.id === goal.repositoryId));

  return (
    <section id="board" className="board" aria-labelledby="board-title" hidden={!visible} ref={boardRef}>
      <header className="heading"><h1 id="board-title" tabIndex={-1} ref={headingRef}>Board</h1></header>
      <div className="board-content">
        <div className="scope">
          <div className="board-filter">
            <label htmlFor="manager-filter">Manager</label>
            <select id="manager-filter" value={manager?.id ?? ''} onChange={(event) => {
              setManagerFilter(event.currentTarget.value);
              setRepositoryFilter('');
            }}>
              <option value="">All managers</option>
              {inventory.managers.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </div>
          <div className="board-filter" hidden={manager === undefined || manager.repositories.length < 2}>
            <label htmlFor="repository-filter">Repository</label>
            <select id="repository-filter" value={repository?.id ?? ''} onChange={(event) => setRepositoryFilter(event.currentTarget.value)}>
              <option value="">All repositories</option>
              {manager?.repositories.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </div>
        </div>
        <div id="board-rows" aria-label="Goal progress" ref={rowsRef}>
          <BoardLanes goals={goals} selected={selectedGoal} activityCurrent={activityCurrent} onGoal={onGoal} onFocusedRemoval={onFocusedRemoval} overview />
          {managers.map(({ id, name }) => (
            <section className="board-row" key={id}>
              <h2>{name}</h2>
              <BoardLanes goals={goals.filter((goal) => goal.managerId === id)} selected={selectedGoal} activityCurrent={activityCurrent}
                onGoal={onGoal} onFocusedRemoval={onFocusedRemoval} />
            </section>
          ))}
          {goals.length === 0 && <p className="small">No goals to display.</p>}
        </div>
      </div>
    </section>
  );
}

function BoardLanes({ goals, selected, activityCurrent, onGoal, onFocusedRemoval, overview = false }: {
  goals: readonly Goal[];
  selected: string | undefined;
  activityCurrent: boolean;
  onGoal: GoalSelection;
  onFocusedRemoval: (key: string) => void;
  overview?: boolean;
}) {
  return (
    <div className={overview ? 'lanes lane-overview' : 'lanes'}>
      {LANES.map(([lane, title]) => {
        const members = goals.filter((goal) => goal.lane === lane);
        return (
          <section key={lane} data-lane={lane} aria-label={overview ? undefined : title}>
            <h3 className="lane-heading">{title}<span className="small">{members.length}</span></h3>
            {!overview && members.map((goal) => (
              <GoalCard key={goal.id} goal={goal} selected={goal.id === selected} activity={activityCurrent ? goal.activity : undefined}
                onSelect={onGoal} onFocusedRemoval={onFocusedRemoval} />
            ))}
          </section>
        );
      })}
    </div>
  );
}

function GoalCard({ goal, selected, activity, onSelect, onFocusedRemoval }: {
  goal: Goal;
  selected: boolean;
  activity: BoardActivity | undefined;
  onSelect: GoalSelection;
  onFocusedRemoval: (key: string) => void;
}) {
  const ref = useFocusItem(goal.id, onFocusedRemoval);
  const preview = useMemo(() => markdownPreview(goal.objective), [goal.objective]);
  return (
    <button ref={ref} className="goal-card" type="button" data-focus-key={goal.id} aria-pressed={selected} onClick={() => onSelect(goal)}>
      <strong>{preview || goal.goalId}</strong>
      <span className="small">{goal.repository}{goal.preparedPrNumber === undefined ? '' : ` · PR #${goal.preparedPrNumber}`}</span>
      {(activity !== undefined || goal.lane === 'work' && goal.executionStatus === 'active') && <GoalTaskActivity activity={activity} />}
    </button>
  );
}

function GoalTaskActivity({ activity }: { activity: BoardActivity | undefined }) {
  const hasTask = activity !== undefined && 'task' in activity;
  return (
    <span className="goal-activity small">
      <span className="goal-activity-status">{ACTIVITY_LABELS[activity?.status ?? 'unavailable']}
        {hasTask && activity.taskCount > 1 && ` · +${activity.taskCount - 1} more`}
      </span>
      {hasTask && <>
        <span className="goal-task-name" title={activity.task.name}>{activity.task.name}</span>
        {activity.task.workflow !== undefined && <span className="goal-workflow" title={activity.task.workflow}>Workflow · {activity.task.workflow}</span>}
      </>}
    </span>
  );
}
