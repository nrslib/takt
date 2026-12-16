import { useLayoutEffect, useRef, type ReactNode } from 'react';
import type { Goal, Proposal } from '../../../src/features/web-ui/director-api.js';
import { dashboardGoalTitle } from './dashboard-navigation.js';

export type GoalsSelection = { kind: 'goal' | 'proposal'; id: string };

export function DashboardGoals({ goals, proposals, selection, onSelect, goalDetail, proposalDetail }: {
  goals: readonly Goal[];
  proposals: readonly Pick<Proposal, 'proposalId' | 'title' | 'repository'>[];
  selection: GoalsSelection | null;
  onSelect: (selection: GoalsSelection) => void;
  goalDetail: ReactNode;
  proposalDetail: ReactNode;
}) {
  const active = goals.filter(({ lane }) => lane !== 'done');
  const done = goals.filter(({ lane }) => lane === 'done');
  const doneByTitle = new Map<string, Goal[]>();
  for (const goal of done) {
    const title = dashboardGoalTitle(goal);
    const sameTitle = doneByTitle.get(title);
    if (sameTitle === undefined) doneByTitle.set(title, [goal]);
    else sameTitle.push(goal);
  }
  const doneSelected = selection?.kind === 'goal' && done.some(({ id }) => id === selection.id);
  const completed = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    if (doneSelected && completed.current !== null) completed.current.open = true;
  }, [doneSelected]);

  function goalRows(items: readonly Goal[]) {
    return <ul className="goals-cards">{items.map((goal) => {
      const { id, lane, attentionReasons, repository } = goal;
      const title = dashboardGoalTitle(goal);
      const sameTitle = lane === 'done' ? doneByTitle.get(title) : undefined;
      const shortId = goal.goalId.slice(0, 8);
      const prefixCollision = sameTitle?.some((other) => other.id !== id && other.goalId.startsWith(shortId));
      const identifier = prefixCollision ? goal.goalId : shortId;
      const expanded = selection?.kind === 'goal' && selection.id === id;
      const awaitingMerge = lane === 'merge';
      const state = lane === 'done' ? '完了' : attentionReasons?.length ? '要対応' : awaitingMerge ? undefined : '進行中';
      return <li className="goals-card" key={id}>
        <button className="goals-row" type="button" title={title} aria-expanded={expanded}
          onClick={() => onSelect({ kind: 'goal', id })}>
          <span className="sidebar-goal-dot" aria-hidden="true" data-attention={attentionReasons?.length ? '' : undefined} />
          <span className="goals-row-label">
            <span className="sidebar-item-title">{title}</span>
            <span className="goals-row-metadata">
              <RepositoryLabel repository={repository} />
              {awaitingMerge && <><span className="sr-only"> · </span><span className="goal-merge-badge">マージ待ち</span></>}
            </span>
            {sameTitle !== undefined && sameTitle.length > 1 && <span className="small goal-record-id">ID {identifier}</span>}
          </span>
          {state !== undefined && <span className="sr-only"> · {state}</span>}
        </button>
        {expanded && <div className="goals-card-detail">{goalDetail}</div>}
      </li>;
    })}</ul>;
  }

  return <section id="sidebar-goals" className="sidebar-goals" aria-label="Goals">
    {goalRows(active)}
    <h3>登録案</h3>
    {proposals.length === 0 && <p className="small">登録案はありません。</p>}
    <ul className="goals-cards">{proposals.map(({ proposalId, title, repository }) => {
      const expanded = selection?.kind === 'proposal' && selection.id === proposalId;
      return <li className="goals-card" key={proposalId}>
        <button className="goals-row" type="button" title={title} aria-expanded={expanded}
          onClick={() => onSelect({ kind: 'proposal', id: proposalId })}>
          <span className="goals-row-label">
            <span className="sidebar-item-title">{title}</span>
            <RepositoryLabel repository={repository} />
          </span>
        </button>
        {expanded && <div className="goals-card-detail">{proposalDetail}</div>}
      </li>;
    })}</ul>
    {selection?.kind === 'proposal' && !proposals.some(({ proposalId }) => proposalId === selection.id) && proposalDetail}
    {selection?.kind === 'goal' && !goals.some(({ id }) => id === selection.id) && goalDetail}
    {done.length > 0 && <details ref={completed}>
      <summary>完了 ({done.length})</summary>{goalRows(done)}
    </details>}
  </section>;
}

function RepositoryLabel({ repository }: { repository: string }) {
  return <><span className="sr-only"> · </span><span className="small">{repository}</span></>;
}
