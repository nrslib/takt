import { useMemo, useState, type RefObject } from 'react';
import type { BoardActivity, BoardProposal, BoardRun, BoardTask, Goal, GoalAttention, Inventory } from '../../../../src/features/web-ui/director-api.js';
import { deriveGoalTitle } from '../../../../src/shared/utils/goal-title.js';
import type { BoardReadStatus } from '../../app/use-dashboard-data.js';
import { useFocusItem, useListFocus } from '../../shared/list-focus.js';
import { markdownPreview } from '../../shared/markdown-view.js';
import { GoalDeletionBatchActions, GoalDeletionCheckbox, type useGoalDeletion } from '../goal-controls/goal-deletion.js';

type BoardGoalLane = Exclude<Goal['lane'], 'work'> | 'queued' | 'running' | 'finishing';

const LANES = [
  ['proposals', 'Proposals'],
  ['queued', 'Queued'],
  ['running', 'Running'],
  ['finishing', 'Finishing'],
  ['merge', 'Awaiting merge'],
  ['done', 'Done'],
] as const satisfies readonly (readonly [BoardGoalLane | 'proposals', string])[];

function goalLane(goal: Goal, activity: BoardActivity | undefined): BoardGoalLane {
  if (goal.lane !== 'work') return goal.lane;
  if (activity?.status === 'running' || activity?.status === 'finishing') return activity.status;
  return 'queued';
}
const ATTENTION_BADGES = {
  paused: { label: 'Paused', symbol: 'Ⅱ' },
  failed: { label: 'Task failed', symbol: '!' },
} satisfies Record<Exclude<GoalAttention, 'answer'>, { label: string; symbol: string }>;

type GoalSelection = (goal: Goal, focusKey: string) => void;
type ProposalSelection = (proposal: BoardProposal, focusKey: string) => void;
type OpenRun = (run: BoardRun) => void;
type AnswerGoal = (goalId: string, opener: HTMLButtonElement) => void;
type InquiryActions = { canAnswerGoal: (goalId: string) => boolean; onAnswerGoal: AnswerGoal };

export function ProgressBoard({ inventory, proposals, selectedGoal, readStatus, onGoal, onProposal, onRun, canAnswerGoal, onAnswerGoal, visible, boardRef, headingRef, rowsRef, goalDeletion }: {
  inventory: Inventory;
  proposals: readonly BoardProposal[];
  selectedGoal: string | undefined;
  readStatus: BoardReadStatus;
  onGoal: GoalSelection;
  onProposal: ProposalSelection;
  onRun: OpenRun;
  visible: boolean;
  boardRef: RefObject<HTMLElement | null>;
  headingRef: RefObject<HTMLHeadingElement | null>;
  rowsRef: RefObject<HTMLDivElement | null>;
  goalDeletion: ReturnType<typeof useGoalDeletion>;
} & InquiryActions) {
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
  const matchesFilters = (item: { managerId?: string; repositoryId: string }) => (manager === undefined || manager.id === item.managerId)
    && (repository === undefined || repository.id === item.repositoryId);
  const goals = inventory.goals.filter(matchesFilters);
  const visibleProposals = proposals.filter(matchesFilters);
  const unassigned = visibleProposals.filter(({ managerId }) => managerId === undefined);

  return (
    <section id="board" className="board" aria-labelledby="board-title" hidden={!visible} ref={boardRef}>
      <header className="heading"><h1 id="board-title" tabIndex={-1} ref={headingRef}>Board</h1></header>
      <div className="board-content">
        <GoalDeletionBatchActions deletion={goalDeletion} />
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
          <BoardLanes goals={goals} proposals={visibleProposals} selected={selectedGoal} readStatus={readStatus} goalDeletion={goalDeletion}
            onGoal={onGoal} onProposal={onProposal} onRun={onRun} onFocusedRemoval={onFocusedRemoval}
            canAnswerGoal={canAnswerGoal} onAnswerGoal={onAnswerGoal} overview />
          {managers.map(({ id, name, repositories }) => (
            <section className="board-row" key={id}>
              <h2>{name}</h2>
              <BoardLanes goals={goals.filter((goal) => goal.managerId === id)} proposals={visibleProposals.filter((proposal) => proposal.managerId === id)}
                goalDeletion={goalDeletion}
                showRepository={repositories.length !== 1} selected={selectedGoal} readStatus={readStatus}
                onGoal={onGoal} onProposal={onProposal} onRun={onRun} onFocusedRemoval={onFocusedRemoval}
                canAnswerGoal={canAnswerGoal} onAnswerGoal={onAnswerGoal} />
            </section>
          ))}
          {unassigned.length > 0 && <section className="board-row">
            <h2>Unassigned</h2>
            <BoardLanes goals={[]} proposals={unassigned} showRepository selected={undefined} readStatus={readStatus} goalDeletion={goalDeletion}
              onGoal={onGoal} onProposal={onProposal} onRun={onRun} onFocusedRemoval={onFocusedRemoval}
              canAnswerGoal={canAnswerGoal} onAnswerGoal={onAnswerGoal} />
          </section>}
          {goals.length === 0 && visibleProposals.length === 0 && <p className="small">No goals to display.</p>}
        </div>
      </div>
    </section>
  );
}

function BoardLanes({ goals, proposals, showRepository = false, selected, readStatus, onGoal, onProposal, onRun, onFocusedRemoval, canAnswerGoal, onAnswerGoal, overview = false, goalDeletion }: {
  goals: readonly Goal[];
  proposals: readonly BoardProposal[];
  showRepository?: boolean;
  selected: string | undefined;
  readStatus: BoardReadStatus;
  onGoal: GoalSelection;
  onProposal: ProposalSelection;
  onRun: OpenRun;
  onFocusedRemoval: (key: string) => void;
  overview?: boolean;
  goalDeletion: ReturnType<typeof useGoalDeletion>;
} & InquiryActions) {
  const placements = goals.map((goal) => {
    const activity = readStatus === 'unavailable' ? undefined : goal.activity;
    return { goal, activity, lane: goalLane(goal, activity) };
  });
  return (
    <div className={overview ? 'lanes lane-overview' : 'lanes'}>
      {LANES.map(([lane, title]) => {
        const members = lane === 'proposals' ? proposals : placements.filter((placement) => placement.lane === lane);
        return (
          <section key={lane} data-lane={lane} aria-label={overview ? undefined : title}>
            <h3 className="lane-heading"><span className="lane-title">{title}</span><span className="small">{members.length}</span></h3>
            {!overview && members.map((member) => 'proposalId' in member
              ? <BoardProposalCard key={member.proposalId} proposal={member} showRepository={showRepository}
                  onSelect={onProposal} onFocusedRemoval={onFocusedRemoval} />
              : <GoalCard key={member.goal.id} goal={member.goal} activity={member.activity} selected={member.goal.id === selected} showRepository={showRepository}
                  goalDeletion={goalDeletion}
                  readStatus={readStatus} onSelect={onGoal} onRun={onRun} onFocusedRemoval={onFocusedRemoval}
                  onAnswer={canAnswerGoal(member.goal.id) ? onAnswerGoal : undefined} />)}
          </section>
        );
      })}
    </div>
  );
}

function BoardProposalCard({ proposal, showRepository, onSelect, onFocusedRemoval }: {
  proposal: BoardProposal;
  showRepository: boolean;
  onSelect: ProposalSelection;
  onFocusedRemoval: (key: string) => void;
}) {
  const key = `proposal:${proposal.proposalId}`;
  const ref = useFocusItem(key, onFocusedRemoval);
  return (
    <button ref={ref} className="goal-card" type="button" data-focus-key={key} aria-haspopup="dialog" onClick={() => onSelect(proposal, key)}>
      <strong>{proposal.title}</strong>
      {showRepository && <span className="small">{proposal.repository}</span>}
    </button>
  );
}

function activityLabel(goal: Goal, activity: BoardActivity | undefined, readStatus: BoardReadStatus): string | undefined {
  if (activity?.status === 'waiting') return 'Waiting';
  if (activity?.status === 'unavailable') return 'Status unavailable';
  if (activity === undefined && goal.lane === 'work' && goal.executionStatus === 'active') {
    return readStatus === 'loading' ? 'Updating…' : 'Status unavailable';
  }
  return undefined;
}

function GoalCard({ goal, activity, selected, showRepository, readStatus, onSelect, onRun, onFocusedRemoval, onAnswer, goalDeletion }: {
  goal: Goal;
  activity: BoardActivity | undefined;
  showRepository: boolean;
  selected: boolean;
  readStatus: BoardReadStatus;
  onSelect: GoalSelection;
  onRun: OpenRun;
  onAnswer?: AnswerGoal;
  goalDeletion: ReturnType<typeof useGoalDeletion>;
  onFocusedRemoval: (key: string) => void;
}) {
  const ref = useFocusItem(goal.id, onFocusedRemoval);
  const answerKey = `answer:${goal.id}`;
  const answerRef = useFocusItem(answerKey, onFocusedRemoval);
  const deletionKey = `delete:${goal.id}`;
  const deletionRef = useFocusItem(deletionKey, onFocusedRemoval);
  const preview = useMemo(() => markdownPreview(goal.title ?? deriveGoalTitle(goal.objective)), [goal.title, goal.objective]);
  const status = activityLabel(goal, activity, readStatus);
  const tasks = activity !== undefined && 'tasks' in activity ? activity.tasks : [];
  const badges = goal.attentionReasons?.filter((reason) => reason !== 'answer') ?? [];
  const awaitingAnswer = onAnswer !== undefined || goal.attentionReasons?.includes('answer');
  return (
    <div className="goal-card-group" data-selected={selected ? '' : undefined}>
      <GoalDeletionCheckbox goal={goal} deletion={goalDeletion} focus={{ key: deletionKey, ref: deletionRef }} />
      <button ref={ref} className="goal-card" type="button" data-focus-key={goal.id} aria-pressed={selected} aria-haspopup="dialog"
        onClick={() => onSelect(goal, goal.id)}>
        <span className="goal-card-title">
          <strong>{preview || goal.goalId}</strong>
          {badges.length > 0 && <span className="goal-attention-icons">
            {badges.map((reason) => {
              const { label, symbol } = ATTENTION_BADGES[reason];
              return <span key={reason} className="goal-attention-icon" role="img" aria-label={label} title={label}>{symbol}</span>;
            })}
          </span>}
        </span>
        {(showRepository || goal.preparedPrNumber !== undefined) && <span className="small">
          {showRepository && goal.repository}
          {goal.preparedPrNumber !== undefined && `${showRepository ? ' · ' : ''}PR #${goal.preparedPrNumber}`}
        </span>}
        {status !== undefined && <span className="goal-activity-status small">{status}</span>}
      </button>
      {tasks.length > 0 && <ul className="board-card-tasks" aria-label="タスク">
        {tasks.map((task) => <BoardTaskRow key={task.id} task={task} onRun={onRun} onFocusedRemoval={onFocusedRemoval} />)}
      </ul>}
      {awaitingAnswer && (onAnswer === undefined
        ? <span className="goal-answer-label">回答待ち</span>
        : <button className="goal-answer-label" ref={answerRef} data-focus-key={answerKey} type="button" aria-haspopup="dialog"
          onClick={(event) => onAnswer(goal.id, event.currentTarget)}>回答待ち</button>)}
    </div>
  );
}

function BoardTaskRow({ task, onRun, onFocusedRemoval }: {
  task: BoardTask;
  onRun: OpenRun;
  onFocusedRemoval: (key: string) => void;
}) {
  const { id, name, workflow, currentStep, run } = task;
  const key = `run:${id}`;
  const ref = useFocusItem(key, onFocusedRemoval);
  return <li className="small">
    {run === undefined
      ? <span className="goal-task-name" title={name}>{name}</span>
      : <button ref={ref} data-focus-key={key} className="board-task-link" type="button"
          aria-label={`${name} をAgentsで開く`} onClick={() => onRun(run)}>
          <span className="goal-task-name" title={name}>{name}</span><span aria-hidden="true">↗</span>
        </button>}
    {workflow !== undefined && <span className="goal-task-meta" title={workflow}>Workflow · {workflow}</span>}
    {currentStep !== undefined && <span className="goal-task-meta" title={currentStep}>Step · {currentStep}</span>}
  </li>;
}
