import { useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { BoardProposal, Goal, PreparedNotice } from '../../../src/features/web-ui/director-api.js';
import { deriveGoalTitle } from '../../../src/shared/utils/goal-title.js';
import { agentLogSubject, describeAgent } from '../features/agents/agent-model.js';
import { Agents } from '../features/agents/agents.js';
import { useAgentLog } from '../features/agents/use-agent-log.js';
import { Conversation } from '../features/conversation/conversation.js';
import { useComposer } from '../features/conversation/use-composer.js';
import { useConversationHistory } from '../features/conversation/use-conversation-history.js';
import { GoalDialog, GoalExecution, useGoalExecution } from '../features/goal-controls/goal-execution.js';
import { Inquiries } from '../features/inquiries/inquiries.js';
import { PreparedNoticeBanner, PreparedNotices, usePreparedNoticeBanner } from '../features/inquiries/prepared-notices.js';
import { ProgressBoard } from '../features/progress-board/progress-board.js';
import { ProposalPanel } from '../features/proposals/proposal-panel.js';
import { useProposals } from '../features/proposals/use-proposals.js';
import { DIRECTOR } from '../shared/director-target.js';
import { focusListItem } from '../shared/list-focus.js';
import { SideDrawer } from '../shared/side-drawer.js';
import { markdownPreview } from '../shared/markdown-view.js';
import { useDashboardData, type GoalChat } from './use-dashboard-data.js';

type BoardReturn = { chat: GoalChat | null; focusKey: string; scrollY: number };
type PendingFocus = 'heading' | { goalId: string } | { boardReturn: BoardReturn };
type View = { surface: 'conversation'; target: string; returnToBoard?: BoardReturn }
  | { surface: 'board'; chat: GoalChat | null }
  | { surface: 'agents' };

type InboxDestination = { kind: 'inbox' } | { kind: 'notice'; notice: PreparedNotice }
  | { kind: 'inquiry'; id: string; opener: HTMLButtonElement };
type Drawer = InboxDestination | { kind: 'goals' };

export function DirectorDashboard() {
  const [view, setView] = useState<View>({ surface: 'conversation', target: DIRECTOR });
  const [drawer, setDrawer] = useState<Drawer | null>(null);
  const goalsOpen = drawer?.kind === 'goals';
  const inboxOpen = drawer !== null && !goalsOpen;
  const drawerOpen = drawer !== null;
  const [seenNotices, setSeenNotices] = useState<ReadonlySet<string>>(() => new Set());
  const [latestJump, jumpToLatest] = useReducer((current: number) => current + 1, 0);
  const [proposalSelection, setProposalSelection] = useState<{ target: string; id: string }>();
  const [proposalListOpen, setProposalListOpen] = useState(false);
  const [proposalFocus, setProposalFocus] = useState<string>();
  const [selection, setSelection] = useState<{ agent: string; task: string | null }>({ agent: DIRECTOR, task: null });
  const heading = useRef<HTMLHeadingElement>(null);
  const inboxTrigger = useRef<HTMLButtonElement>(null);
  const inbox = useRef<HTMLDialogElement>(null);
  const inboxContent = useRef<HTMLDivElement>(null);
  const goalDialog = useRef<HTMLDialogElement>(null);
  const goalsButton = useRef<HTMLButtonElement>(null);
  const boardRegion = useRef<HTMLElement>(null);
  const boardHeading = useRef<HTMLHeadingElement>(null);
  const boardRows = useRef<HTMLDivElement>(null);
  const nextFocus = useRef<PendingFocus | null>(null);
  const { surface } = view;
  const conversation = view.surface === 'conversation' ? view : view.surface === 'board' ? view.chat : null;
  const observingAgents = surface === 'agents';
  const { inventory, goal, goalMissing, target, scope, hasSnapshot, boardReadStatus, page, workers, feedback, inboxError, preparedNotices, boardProposals, webOperationIds, goalExecutionAvailable, refresh, refreshVersion }
    = useDashboardData(conversation, observingAgents, surface === 'board');
  const inventoryAvailable = hasSnapshot && inboxError === undefined && !inventory.incomplete;
  const inquiryByGoal = new Map<string, string>();
  if (surface === 'board' && inventoryAvailable && !feedback.retry) {
    for (const inquiry of inventory.inquiries) {
      if (inquiry.goal !== undefined && !inquiryByGoal.has(inquiry.goal)) inquiryByGoal.set(inquiry.goal, inquiry.id);
    }
  }
  const goalControls = useGoalExecution(inventory.goals, refresh, webOperationIds, goalExecutionAvailable);
  const hasNewNotices = preparedNotices.some(({ id }) => !seenNotices.has(id));
  const banner = usePreparedNoticeBanner(preparedNotices, hasSnapshot, drawerOpen);
  const conversationVisible = target !== null;
  const directorConversation = surface === 'conversation' && target === DIRECTOR;
  const objective = goal?.objective;
  const title = goal?.title;
  const goalTitle = useMemo(() => objective === undefined ? '' : markdownPreview(title ?? deriveGoalTitle(objective)), [title, objective]);
  const workerAvailability = feedback.retry ? 'loading' : workers.availability;
  const agent = describeAgent(inventory, workers.workers, workerAvailability, selection.agent);
  const task = agent.kind === 'worker' && (agent.lastTask?.id === selection.task
    || agent.tasks.some(({ id }) => id === selection.task)) ? selection.task : null;
  if (observingAgents && workerAvailability === 'available' && (selection.agent !== agent.id || selection.task !== task)) {
    setSelection({ agent: agent.id, task });
  }
  const activity = useAgentLog(agentLogSubject(agent, task), observingAgents && hasSnapshot, workers.availability, refreshVersion);
  const conversationAvailable = page !== null && !page.incomplete && !feedback.retry && !goalMissing;
  const history = useConversationHistory(target, page, conversationAvailable, refresh);
  const proposalControls = useProposals({
    target: target ?? DIRECTOR, page, conversationAvailable, operationIds: webOperationIds, refresh,
    selectedProposalId: proposalSelection?.target === target ? proposalSelection?.id : undefined,
    visible: target === DIRECTOR ? directorConversation && goalsOpen : conversationVisible,
    listOpen: target === DIRECTOR || proposalListOpen,
  });
  const displayedConversation = useRef({ target, scope });
  useLayoutEffect(() => {
    displayedConversation.current = { target, scope };
  }, [target, scope]);
  const composer = useComposer(scope, target, goal?.id, conversationAvailable, webOperationIds, page, directorConversation, (sentTarget, sentScope, proposal) => {
    const displayed = displayedConversation.current;
    if (!proposal && displayed.target === sentTarget && displayed.scope === sentScope) {
      jumpToLatest();
    }
    refresh();
  });

  useLayoutEffect(() => {
    const focus = nextFocus.current;
    if (focus === null) return;
    const returningToBoard = focus !== 'heading' && 'boardReturn' in focus;
    let restored = false;
    if (returningToBoard) {
      const boardVisible = (boardRegion.current?.getClientRects().length ?? 0) > 0;
      if (boardVisible && boardReadStatus === 'loading') return;
      if (boardVisible) {
        restored = focusListItem(boardRows.current, focus.boardReturn.focusKey);
        if (restored) {
          window.scrollTo({ top: focus.boardReturn.scrollY, behavior: 'instant' });
          const card = document.activeElement;
          if (card !== null && boardRows.current?.contains(card)) {
            card.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
          }
        }
      }
    } else if (focus !== 'heading') {
      restored = focusListItem(boardRows.current, focus.goalId, false);
    }
    if (!restored) {
      const destination = surface === 'board' && target === null ? boardHeading.current : heading.current;
      destination?.focus({ preventScroll: !returningToBoard });
    }
    nextFocus.current = null;
  }, [view, surface, target, boardReadStatus]);

  useLayoutEffect(() => {
    if (!drawerOpen) return;
    const root = inbox.current?.ownerDocument.documentElement;
    if (root === undefined) return;
    root.classList.add('director-drawer-open');
    return () => root.classList.remove('director-drawer-open');
  }, [drawerOpen]);

  function navigate(next: View, focus: PendingFocus = 'heading') {
    nextFocus.current = focus;
    setProposalFocus(undefined);
    setView(next);
    refresh();
  }

  function openDirector() {
    navigate({ surface: 'conversation', target: DIRECTOR });
  }

  function openBoard() {
    const previous = view.surface === 'conversation' ? view.returnToBoard : undefined;
    navigate({ surface: 'board', chat: previous?.chat ?? null }, previous === undefined ? 'heading' : { boardReturn: previous });
  }

  function openProposal(proposal: BoardProposal, focusKey: string) {
    if (view.surface !== 'board' || !boardProposals.some(({ proposalId }) => proposalId === proposal.proposalId)) return;
    navigate({ surface: 'conversation', target: DIRECTOR, returnToBoard: { chat: view.chat, focusKey, scrollY: window.scrollY } });
    setProposalSelection({ target: DIRECTOR, id: proposal.proposalId });
    setProposalFocus(proposal.proposalId);
    openGoalList();
  }

  function openInbox(destination: InboxDestination) {
    if (inbox.current === null || drawerOpen) return;
    inbox.current.showModal();
    setDrawer(destination);
    banner.dismiss();
    if (destination.kind === 'inbox') inboxContent.current?.scrollTo({ top: 0 });
    if (hasNewNotices) setSeenNotices(new Set(preparedNotices.map(({ id }) => id)));
  }

  function openGoalInquiry(goalId: string, opener: HTMLButtonElement) {
    const id = inquiryByGoal.get(goalId);
    if (id !== undefined) openInbox({ kind: 'inquiry', id, opener });
  }

  function restoreInboxTrigger() {
    if (inbox.current?.open) return;
    setDrawer(null);
    if (drawer?.kind === 'inquiry' && drawer.opener.isConnected) {
      drawer.opener.focus({ preventScroll: true });
      if (drawer.opener.ownerDocument.activeElement === drawer.opener) return;
    }
    const trigger = inboxTrigger.current;
    trigger?.focus({ preventScroll: true });
    if (drawer?.kind === 'inquiry') trigger?.scrollIntoView({ block: 'nearest' });
  }

  function openGoalList() {
    if (goalDialog.current === null || drawerOpen) return;
    goalDialog.current.showModal();
    setDrawer({ kind: 'goals' });
    banner.dismiss();
  }

  function restoreGoalListTrigger() {
    if (goalDialog.current?.open) return;
    setDrawer(null);
    const previous = view.surface === 'conversation' ? view.returnToBoard : undefined;
    if (previous !== undefined) navigate({ surface: 'board', chat: previous.chat }, { boardReturn: previous });
    else goalsButton.current?.focus({ preventScroll: true });
  }

  function selectProposal(id: string) {
    if (target !== null) setProposalSelection({ target, id });
  }

  function openGoal(selectedGoal: Goal) {
    if (surface !== 'board' || !inventory.goals.some(({ id }) => id === selectedGoal.id)) return;
    const next: View = { surface: 'board', chat: { goalId: selectedGoal.id, recipient: 'manager' } };
    if (target === selectedGoal.managerId) {
      nextFocus.current = 'heading';
      setView(next);
    } else {
      navigate(next);
    }
  }

  function changeGoalTarget(recipient: GoalChat['recipient']) {
    if (view.surface !== 'board' || view.chat === null || view.chat.recipient === recipient) return;
    navigate({ surface: 'board', chat: { goalId: view.chat.goalId, recipient } });
  }

  const conversationName = target === null || target === DIRECTOR ? 'Director'
    : inventory.managers.find(({ id }) => id === target)?.name;
  const inboxUnavailable = inventory.incomplete ? '問い合わせの一部を取得できませんでした。' : undefined;
  const inboxStatus = inboxError ?? (hasSnapshot ? inboxUnavailable : '読み込み中');

  return (
    <div className="dashboard" data-director-conversation={directorConversation ? '' : undefined}>
      <header className="toolbar">
        <button className="home" type="button" aria-label="Directorとの会話"
          aria-current={directorConversation ? 'page' : undefined}
          onClick={openDirector}>
          <picture>
            <source media="(prefers-color-scheme: dark)" srcSet="/takt-logo.svg" />
            <img src="/director/logo-light.svg" alt="TAKT" />
          </picture>
        </button>
        <nav aria-label="画面の切り替え">
          <button type="button" aria-current={directorConversation ? 'page' : undefined} onClick={openDirector}>Chat</button>
          <button type="button" aria-current={surface === 'board' ? 'page' : undefined}
            onClick={openBoard}>Board</button>
          <button type="button" aria-current={surface === 'agents' ? 'page' : undefined}
            onClick={() => navigate({ surface: 'agents' })}>Agents</button>
        </nav>
      </header>
      <PreparedNoticeBanner notice={banner.notice} onOpen={(notice) => openInbox({ kind: 'notice', notice })} onFocus={banner.focus} />

      <div className="dashboard-workspace">
        <div className="drawer-triggers" role="group" aria-label="サイドパネル">
          <button ref={inboxTrigger} className="inbox-button" type="button" aria-haspopup="dialog" aria-controls="inbox"
            aria-expanded={inboxOpen} onClick={() => openInbox({ kind: 'inbox' })}>
            <span>Inbox</span>
            <span className="inbox-indicators">
              <span id="inquiry-count" hidden={inventory.inquiries.length === 0}>{inventory.inquiries.length}</span>
              {hasNewNotices && <span className="inbox-new-notice"><span className="sr-only">新着通知</span></span>}
            </span>
          </button>
          {directorConversation && <button type="button" ref={goalsButton} aria-haspopup="dialog" aria-controls="goal-list"
            aria-expanded={goalsOpen} onClick={openGoalList}>Goals</button>}
        </div>
        <main id="surface" data-view={surface} data-board-chat={surface === 'board' && conversationVisible ? '' : undefined}>
          <div className="feedback" hidden={feedback.message === ''}>
            <p role="status">{feedback.message}</p>
            {feedback.retry && <button type="button" onClick={refresh}>再試行</button>}
          </div>
          <ProgressBoard inventory={inventory} proposals={boardProposals} visible={surface === 'board'} selectedGoal={goal?.id}
            readStatus={boardReadStatus} onGoal={openGoal} onProposal={openProposal}
            canAnswerGoal={(id) => inquiryByGoal.has(id)} onAnswerGoal={openGoalInquiry}
            boardRef={boardRegion} rowsRef={boardRows} headingRef={boardHeading} />
          <Conversation name={conversationName} target={target ?? DIRECTOR} scope={scope} goal={goal} goalTitle={goalTitle} isDirector={target === DIRECTOR}
            visible={conversationVisible}
            onAnswerGoal={goal !== null && inquiryByGoal.has(goal.id) ? (opener) => openGoalInquiry(goal.id, opener) : undefined} goalExecution={goal === null || !goalExecutionAvailable ? null : <GoalExecution control={goalControls.control(goal)} />}
            headingRef={conversationVisible ? heading : null} page={page} history={history} latestJump={latestJump}
            proposals={target !== null && target !== DIRECTOR && <ProposalPanel controls={proposalControls}
              placement={{ kind: 'inline', open: proposalListOpen, onToggle: setProposalListOpen }}
              onSelect={selectProposal} />}
            composer={composer} conversationAvailable={conversationAvailable} boardRef={surface === 'board' ? boardRegion : null}
            onFocusedShow={() => { if (nextFocus.current === null) heading.current?.focus({ preventScroll: true }); }}
            onFocusedHide={() => {
              if (view.surface === 'board' && view.chat !== null) boardHeading.current?.focus({ preventScroll: true });
            }}
            onManager={() => changeGoalTarget('manager')} onDirector={() => changeGoalTarget('director')}
            onClose={() => { if (goal !== null) navigate({ surface: 'board', chat: null }, { goalId: goal.id }); }} refresh={refresh} />
          {observingAgents && <Agents inventory={inventory} workers={workers.workers} agent={agent} task={task} log={activity.log}
            workerAvailability={workerAvailability} logError={activity.error} onRefresh={refresh}
            headingRef={heading} onSelect={(agent, task) => setSelection({ agent, task })}
            onChat={(target) => navigate({ surface: 'conversation', target })} />}
        </main>
      </div>

      <GoalDialog goals={inventory.goals} controls={goalControls} executionAvailable={goalExecutionAvailable} dialogRef={goalDialog}
        proposals={directorConversation && <>
          {feedback.retry && <div className="feedback">
            <p role="status">{feedback.message}</p><button type="button" onClick={refresh}>再試行</button>
          </div>}
          <ProposalPanel controls={proposalControls} placement={{ kind: 'drawer' }} focus={goalsOpen ? proposalFocus : undefined}
            loading={page === null && !feedback.retry} onFocused={() => setProposalFocus(undefined)} onSelect={selectProposal} />
        </>}
        onClose={restoreGoalListTrigger} />
      <SideDrawer id="inbox" title="Inbox" dialogRef={inbox} contentRef={inboxContent} onClose={restoreInboxTrigger}>
        <p className="feedback" role="status" hidden={inboxStatus === undefined}>{inboxStatus}</p>
        <Inquiries inquiries={inventory.inquiries} visible={inboxOpen} operationIds={webOperationIds}
          inventoryAvailable={inventoryAvailable} destination={drawer?.kind === 'inquiry' ? drawer.id : undefined} refresh={refresh} />
        <PreparedNotices notices={preparedNotices} destination={drawer?.kind === 'notice' ? drawer.notice : undefined} />
      </SideDrawer>
    </div>
  );
}
