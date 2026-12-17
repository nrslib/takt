import { Fragment } from 'react';
import type { Goal, Proposal } from '../../../src/features/web-ui/director-api.js';
import { dashboardGoalTitle } from './dashboard-navigation.js';

export type GoalsSelection = { kind: 'goal' | 'proposal'; id: string };

export function DashboardGoals({ goals, proposals, onSelect }: {
  goals: readonly Goal[];
  proposals: readonly Pick<Proposal, 'proposalId' | 'title' | 'repository'>[];
  onSelect: (selection: GoalsSelection, opener: HTMLButtonElement) => void;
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
    return <ul className="goals-cards">{items.map((goal) => {
      const { id, lane, repository } = goal;
      const title = dashboardGoalTitle(goal);
      const sameTitle = lane === 'done' ? doneByTitle.get(title) : undefined;
      const shortId = goal.goalId.slice(0, 8);
      const prefixCollision = sameTitle?.some((other) => other.id !== id && other.goalId.startsWith(shortId));
      const identifier = prefixCollision ? goal.goalId : shortId;
      return <li className="goals-card" key={id}>
        <GoalRow title={title} repository={repository} states={goalStates(goal)}
          onOpen={(opener) => onSelect({ kind: 'goal', id }, opener)}
          identifier={sameTitle !== undefined && sameTitle.length > 1 ? identifier : undefined} />
      </li>;
    })}</ul>;
  }

  return <section id="sidebar-goals" className="sidebar-goals" aria-label="Goals">
    {active.length > 0 && goalRows(active)}
    {proposals.length > 0 && <>
      <h3>登録案</h3>
      <ul className="goals-cards">{proposals.map(({ proposalId, title, repository }) =>
        <li className="goals-card" key={proposalId}>
          <GoalRow title={title} repository={repository} onOpen={(opener) => onSelect({ kind: 'proposal', id: proposalId }, opener)} />
        </li>)}</ul>
    </>}
    {done.length > 0 && <details>
      <summary>完了 ({done.length})</summary>{goalRows(done)}
    </details>}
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

function GoalRow({ title, repository, states, identifier, onOpen }: {
  title: string;
  repository: string;
  states?: readonly string[];
  identifier?: string;
  onOpen: (opener: HTMLButtonElement) => void;
}) {
  return <button className="goals-row" type="button" title={title} aria-haspopup="dialog"
    onClick={(event) => onOpen(event.currentTarget)}>
    <span className="goals-row-title">{title}</span>
    <span className="goals-row-metadata">
      <span className="sr-only"> · </span><span className="small">{repository}</span>
      {states?.map((state) => <Fragment key={state}>
        <span className="sr-only"> · </span><span className="goal-row-state">{state}</span>
      </Fragment>)}
    </span>
    {identifier !== undefined && <span className="small goal-record-id">ID {identifier}</span>}
  </button>;
}
