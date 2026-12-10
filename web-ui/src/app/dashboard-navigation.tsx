import { useRef, type Ref } from 'react';
import type { Goal, Inventory, PreparedNotice, Proposal } from '../../../src/features/web-ui/director-api.js';
import { deriveGoalTitle } from '../../../src/shared/utils/goal-title.js';
import { DIRECTOR } from '../shared/director-target.js';
import { markdownPreview } from '../shared/markdown-view.js';

export type DashboardPage = 'conversation' | 'board' | 'agents' | 'inbox';
export type GoalContext = { kind: 'goal'; id: string; title: string };
export type ProposalContext = { kind: 'proposal'; id: string; title: string; revision: number };
export type ChatContext = GoalContext | ProposalContext | { kind: 'notice'; id: string; title: string; notice: PreparedNotice };

export function dashboardGoalTitle(goal: Goal): string {
  return markdownPreview(goal.title ?? deriveGoalTitle(goal.objective));
}

export function DashboardNavigation({ current, goals, proposals, context, managers, chatTarget, unread, inquiryCount, inboxRef, showGoals, onShowGoals, onChat, onChatTarget, onBoard, onAgents, onInbox, onContext }: {
  current: DashboardPage | null;
  goals: readonly Goal[];
  proposals: readonly Pick<Proposal, 'proposalId' | 'revision' | 'title' | 'repository'>[];
  context: ChatContext | null;
  managers: Inventory['managers'];
  chatTarget: string | null;
  unread: boolean;
  inquiryCount: number;
  inboxRef: Ref<HTMLButtonElement>;
  showGoals: boolean;
  onShowGoals: (open: boolean) => void;
  onChat: () => void;
  onChatTarget: (target: string) => void;
  onBoard: () => void;
  onAgents: () => void;
  onInbox: () => void;
  onContext: (context: ChatContext, opener: HTMLButtonElement) => boolean;
}) {
  const goalsToggle = useRef<HTMLButtonElement>(null);
  const active = goals.filter(({ lane }) => lane !== 'done');
  const done = goals.filter(({ lane }) => lane === 'done');

  function choose(context: ChatContext, opener: HTMLButtonElement): void {
    if (onContext(context, opener)) onShowGoals(false);
  }

  const chatDestinations = [
    { id: DIRECTOR, name: 'Director' },
    ...managers.map(({ id, name }) => ({ id, name: `Manager · ${name}` })),
  ].map(({ id, name }) =>
    <button type="button" key={id} title={name} aria-pressed={current === 'conversation' && chatTarget === id}
      onClick={() => { onShowGoals(false); onChatTarget(id); }}>
      <span className="sidebar-item-title">{name}</span>
    </button>);

  function goalRows(items: readonly Goal[]) {
    return <ul>{items.map((goal) => {
      const { id, lane, attentionReasons } = goal;
      const title = dashboardGoalTitle(goal);
      const state = lane === 'done' ? '完了' : attentionReasons?.length ? '要対応' : lane === 'merge' ? '取り込み待ち' : '進行中';
      return <li key={id}><button type="button" title={title}
        aria-pressed={context?.kind === 'goal' && context.id === id}
        onClick={(event) => choose({ kind: 'goal', id, title }, event.currentTarget)}>
        <span className="sidebar-goal-dot" aria-hidden="true" data-attention={attentionReasons?.length ? '' : undefined} />
        <span className="sidebar-item-title">{title}</span><span className="sr-only"> · {state}</span>
      </button></li>;
    })}</ul>;
  }

  return <aside className="dashboard-navigation" aria-label="TAKT" onKeyDown={(event) => {
    if (event.key === 'Escape' && showGoals) {
      event.preventDefault();
      onShowGoals(false);
      goalsToggle.current?.focus();
    }
  }}>
    <header className="toolbar">
      <button className="home" type="button" aria-label="Directorとの会話" onClick={() => { onShowGoals(false); onChatTarget(DIRECTOR); }}>
        <picture>
          <source media="(prefers-color-scheme: dark)" srcSet="/takt-logo.svg" />
          <img src="/director/logo-light.svg" alt="TAKT" />
        </picture>
      </button>
      <nav aria-label="画面の切り替え">
        <button type="button" aria-current={current === 'conversation' ? 'page' : undefined} onClick={() => { onShowGoals(false); onChat(); }}>Chat</button>
        <div className="chat-destinations desktop-destinations" role="group" aria-label="会話相手">{chatDestinations}</div>
        <button type="button" aria-current={current === 'board' ? 'page' : undefined} onClick={() => { onShowGoals(false); onBoard(); }}>Board</button>
        <button type="button" aria-current={current === 'agents' ? 'page' : undefined} onClick={() => { onShowGoals(false); onAgents(); }}>Agents</button>
        <button ref={inboxRef} className="inbox-button" type="button" aria-controls="inbox" aria-current={current === 'inbox' ? 'page' : undefined}
          onClick={() => { onShowGoals(false); onInbox(); }}>
          <span>Inbox</span>
          <span className="inbox-indicators">
            <span id="inquiry-count" hidden={inquiryCount === 0}>{inquiryCount}</span>
            {unread && <span className="inbox-new-notice"><span className="sr-only">新着通知</span></span>}
          </span>
        </button>
      </nav>
      <button ref={goalsToggle} className="compact-goals" type="button" aria-controls="sidebar-goals" aria-expanded={showGoals}
        onClick={() => onShowGoals(!showGoals)}>Goals</button>
    </header>
    <section className="sidebar-goals" id="sidebar-goals" aria-labelledby="sidebar-goals-title" data-expanded={showGoals ? '' : undefined}>
      <div className="chat-destinations compact-destinations" role="group" aria-label="会話相手">{chatDestinations}</div>
      <h2 id="sidebar-goals-title">Goals</h2>
      {goalRows(active)}
      <h3>登録案</h3>
      {proposals.length === 0 && <p className="small">登録案はありません。</p>}
      <ul>{proposals.map(({ proposalId, revision, title, repository }) => <li key={proposalId}>
        <button type="button" title={title} aria-pressed={context?.kind === 'proposal' && context.id === proposalId}
          onClick={(event) => choose({ kind: 'proposal', id: proposalId, title, revision }, event.currentTarget)}>
          <span className="sidebar-item-title">{title}</span><span className="sr-only"> · {repository}</span>
        </button>
      </li>)}</ul>
      {done.length > 0 && <details><summary>完了 ({done.length})</summary>{goalRows(done)}</details>}
    </section>
  </aside>;
}
