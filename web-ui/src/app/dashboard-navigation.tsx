import { useRef, type ReactNode, type Ref } from 'react';
import type { Goal, Inventory, PreparedNotice } from '../../../src/features/web-ui/director-api.js';
import { deriveGoalTitle } from '../../../src/shared/utils/goal-title.js';
import { DIRECTOR, managerTargetLabel } from '../shared/director-target.js';
import { markdownPreview } from '../shared/markdown-view.js';

const navigationIcons = {
  Chat: 'M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9l-5 4v-4H3V6a1 1 0 0 1 1-1Z',
  Board: 'M3 4h18v16H3zM9 4v16M15 4v16M5.5 8h1M11.5 8h1M17.5 8h1',
  Agents: 'M9 3h6v5H9zM3 16h6v5H3zM15 16h6v5h-6zM12 8v4M6 16v-4h12v4',
  Workflow: 'M3 3h7v5H3zM14 16h7v5h-7zM6.5 8v10.5H14M12 12h6v4',
  設定: 'M4 6h16M4 12h16M4 18h16M8 3v6M16 9v6M10 15v6',
  Inbox: 'M5 4h14l3 9v6H2v-6l3-9Zm-3 9h6l1.5 3h5l1.5-3h6',
};

function NavigationLabel({ label }: { label: keyof typeof navigationIcons }) {
  return <span className="navigation-label">
    <DashboardIcon name={label} />
    <span>{label}</span>
  </span>;
}

export function DashboardIcon({ name }: { name: keyof typeof navigationIcons }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={navigationIcons[name]} /></svg>;
}

export type DashboardPage = 'conversation' | 'board' | 'agents' | 'inbox' | 'settings' | 'workflow';
export type GoalContext = { kind: 'goal'; id: string; title: string };
export type ProposalContext = { kind: 'proposal'; id: string; title: string; revision: number };
export type ChatContext = GoalContext | ProposalContext | { kind: 'notice'; id: string; title: string; notice: PreparedNotice };

export function dashboardGoalTitle(goal: Goal): string {
  return markdownPreview(goal.title ?? deriveGoalTitle(goal.objective));
}

export function DashboardNavigation({ current, managers, chatTarget, unread, inquiryCount, inboxRef, toggleRef, collapsed, onToggle,
  onChatTarget, onBoard, onAgents, onInbox, onSettings, onWorkflow, resize }: {
  current: DashboardPage;
  managers: Inventory['managers'];
  chatTarget: string | null;
  unread: boolean;
  inquiryCount: number;
  inboxRef: Ref<HTMLButtonElement>;
  toggleRef: Ref<HTMLButtonElement>;
  collapsed: boolean;
  onToggle: () => void;
  onChatTarget: (target: string) => void;
  onBoard: () => void;
  onAgents: () => void;
  onInbox: () => void;
  onSettings: () => void;
  onWorkflow: () => void;
  resize: ReactNode;
}) {
  const compactChats = useRef<HTMLDetailsElement>(null);
  function choose(target: string) {
    if (compactChats.current !== null) compactChats.current.open = false;
    onChatTarget(target);
  }

  const chatDestinations = [
    { id: DIRECTOR, name: 'Director' },
    ...managers.map(({ id, name }) => ({ id, name: managerTargetLabel(name) })),
  ].map(({ id, name }) =>
    <button type="button" key={id} title={name} aria-pressed={current === 'conversation' && chatTarget === id}
      onClick={() => choose(id)}><span className="sidebar-item-title">{name}</span></button>);

  const viewerLink = <a className="viewer-link" href="/viewer">旧Viewerを開く</a>;
  const workflowButton = <button type="button" className="workflow-nav-button"
    aria-current={current === 'workflow' ? 'page' : undefined} onClick={(event) => {
      const menu = compactChats.current;
      if (menu?.open) {
        menu.open = false;
        if (current === 'workflow' && menu.contains(event.currentTarget)) menu.querySelector('summary')?.focus();
      }
      onWorkflow();
    }}><NavigationLabel label="Workflow" /></button>;
  const toggleLabel = collapsed ? 'サイドメニューを展開' : 'サイドメニューを折りたたむ';
  return <aside className="dashboard-navigation" aria-label="TAKT">
    <header className="toolbar-heading" data-collapsed={collapsed ? '' : undefined}>
      <button className="home" type="button" aria-label="Directorとの会話" hidden={collapsed} onClick={() => choose(DIRECTOR)}>
        <picture>
          <source media="(prefers-color-scheme: dark)" srcSet="/takt-logo.svg" />
          <img src="/director/logo-light.svg" alt="TAKT" />
        </picture>
      </button>
      <button ref={toggleRef} className="sidebar-toggle" type="button" aria-controls="dashboard-menu"
        aria-expanded={!collapsed} aria-label={toggleLabel} title={toggleLabel} onClick={onToggle}>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
          <rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" />
        </svg>
      </button>
    </header>
    <div className="toolbar" id="dashboard-menu" hidden={collapsed}>
      <nav aria-label="画面の切り替え">
        <button type="button" aria-current={current === 'conversation' ? 'page' : undefined} onClick={() => choose(DIRECTOR)}><NavigationLabel label="Chat" /></button>
        <div className="chat-destinations desktop-destinations" role="group" aria-label="会話相手">{chatDestinations}</div>
        <button type="button" aria-current={current === 'board' ? 'page' : undefined} onClick={onBoard}><NavigationLabel label="Board" /></button>
        <button type="button" aria-current={current === 'agents' ? 'page' : undefined} onClick={onAgents}><NavigationLabel label="Agents" /></button>
        <button ref={inboxRef} className="inbox-button" type="button" aria-controls="inbox" aria-current={current === 'inbox' ? 'page' : undefined}
          onClick={onInbox}>
          <NavigationLabel label="Inbox" />
          <span className="inbox-indicators">
            <span className="inquiry-count" hidden={inquiryCount === 0}>{inquiryCount}</span>
            {unread && <span className="inbox-new-notice"><span className="sr-only">新着通知</span></span>}
          </span>
        </button>
        <div className="navigation-settings" role="group" aria-label="設定">
          {workflowButton}
          <button type="button" aria-current={current === 'settings' ? 'page' : undefined} onClick={onSettings}><NavigationLabel label="設定" /></button>
        </div>
      </nav>
    </div>
    <div className="desktop-viewer-link" hidden={collapsed}>{viewerLink}</div>
    <details ref={compactChats} className="compact-destinations" onKeyDown={(event) => {
      if (event.key === 'Escape' && compactChats.current?.open) {
        event.preventDefault();
        compactChats.current.open = false;
        compactChats.current.querySelector('summary')?.focus();
      }
    }}>
      <summary>会話先</summary>
      <div className="compact-chat-menu">
        <div className="chat-destinations" role="group" aria-label="会話相手">{chatDestinations}</div>
        {workflowButton}
        {viewerLink}
      </div>
    </details>
    {!collapsed && resize}
  </aside>;
}
