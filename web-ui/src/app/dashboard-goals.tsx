import { Fragment } from 'react';
import type { Goal, Proposal } from '../../../src/features/web-ui/director-api.js';
import { DrawerCard } from '../shared/drawer-card.js';
import { dashboardGoalTitle } from './dashboard-navigation.js';
import { GoalDeletionBatchActions, GoalDeletionCheckbox, type useGoalDeletion } from '../features/goal-controls/goal-deletion.js';

export type GoalsSelection = { kind: 'goal' | 'proposal'; id: string };

export function DashboardGoals({ goals, proposals, onSelect, goalDeletion }: {
  goals: readonly Goal[];
  proposals: readonly Pick<Proposal, 'proposalId' | 'title' | 'repository'>[];
  onSelect: (selection: GoalsSelection, opener: HTMLButtonElement) => void;
  goalDeletion: ReturnType<typeof useGoalDeletion>;
}) {
  const active = goals.filter(({ lane }) => lane !== 'done');
  const done = goals.filter(({ lane }) => lane === 'done');
  const doneByTitle = new Map<string, Goal[]>();
  for (const goal of done) {
    const title = dashboardGoalTitle(goal);
    const matching = doneByTitle.get(title);
    if (matching === undefined) doneByTitle.set(title, [goal]);
    else matching.push(goal);
  }

  function goalRows(items: readonly Goal[]) {
    return <ul className="drawer-cards">{items.map((goal) => {
      const { id, lane, repository } = goal;
      const title = dashboardGoalTitle(goal);
      const sameTitle = lane === 'done' ? doneByTitle.get(title) : undefined;
      const shortId = goal.goalId.slice(0, 8);
      const prefixCollision = sameTitle?.some((other) => other.id !== id && other.goalId.startsWith(shortId));
      const identifier = prefixCollision ? goal.goalId : shortId;
      return <DrawerCard key={id} title={title} selection={<GoalDeletionCheckbox goal={goal} deletion={goalDeletion} />}
        onOpen={(opener) => onSelect({ kind: 'goal', id }, opener)}>
        <GoalMetadata repository={repository} states={goalStates(goal)}
          identifier={sameTitle !== undefined && sameTitle.length > 1 ? identifier : undefined} />
      </DrawerCard>;
    })}</ul>;
  }

  return <section id="sidebar-goals" className="sidebar-goals" aria-label="Goals">
    <GoalDeletionBatchActions deletion={goalDeletion} />
    {active.length > 0 && <section>
      <h3>進行中</h3>
      {goalRows(active)}
    </section>}
    {proposals.length > 0 && <section>
      <h3>登録案</h3>
      <ul className="drawer-cards">{proposals.map(({ proposalId, title, repository }) =>
        <DrawerCard key={proposalId} title={title} onOpen={(opener) => onSelect({ kind: 'proposal', id: proposalId }, opener)}>
          <GoalMetadata repository={repository} />
        </DrawerCard>)}</ul>
    </section>}
    {done.length > 0 && <section>
      <h3>完了 ({done.length})</h3>
      {goalRows(done)}
    </section>}
    {goals.length === 0 && proposals.length === 0 && <p className="small">ゴールはありません。</p>}
  </section>;
}

function goalStates({ lane, attentionReasons, executionStatus }: Goal): string[] {
  if (executionStatus === 'aborted') return ['中止'];
  if (lane === 'done') return ['完了'];
  const states: string[] = [];
  if (lane === 'merge') states.push('マージ待ち');
  if (attentionReasons?.some((reason) => reason !== 'paused')) states.push('要対応');
  if (executionStatus === 'paused' || attentionReasons?.includes('paused')) states.push('停止中');
  return states.length > 0 ? states : ['進行中'];
}

function GoalMetadata({ repository, states, identifier }: {
  repository: string;
  states?: readonly string[];
  identifier?: string;
}) {
  return <>
    <span className="goals-row-metadata">
      <span className="sr-only"> · </span><span className="small">{repository}</span>
      {states?.map((state) => <Fragment key={state}>
        <span className="sr-only"> · </span><span className="goal-row-state">{state}</span>
      </Fragment>)}
    </span>
    {identifier !== undefined && <span className="small goal-record-id">ID {identifier}</span>}
  </>;
}
