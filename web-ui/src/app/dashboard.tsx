import { useEffect, useEffectEvent, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import type { BoardProposal, Goal, Inquiry, PreparedNotice } from '../../../src/features/web-ui/director-api.js';
import { agentLogSubject, describeAgent } from '../features/agents/agent-model.js';
import { Agents } from '../features/agents/agents.js';
import { useAgentLog } from '../features/agents/use-agent-log.js';
import { Conversation } from '../features/conversation/conversation.js';
import { useComposer } from '../features/conversation/use-composer.js';
import { useConversationHistory } from '../features/conversation/use-conversation-history.js';
import { GoalDetail, GoalExecution, useGoalExecution } from '../features/goal-controls/goal-execution.js';
import { DashboardInbox, type InboxDestination } from '../features/inquiries/dashboard-inbox.js';
import { PreparedNoticeBanner, PreparedNoticeDetail, usePreparedNoticeBanner } from '../features/inquiries/prepared-notices.js';
import { ProgressBoard } from '../features/progress-board/progress-board.js';
import { ProposalPanel } from '../features/proposals/proposal-panel.js';
import { useProposals } from '../features/proposals/use-proposals.js';
import { DIRECTOR } from '../shared/director-target.js';
import { PendingOperations } from '../shared/pending-operations.js';
import { focusListItem } from '../shared/list-focus.js';
import { DashboardNavigation, dashboardGoalTitle, type ChatContext, type GoalContext, type ProposalContext } from './dashboard-navigation.js';
import { useDashboardData, type GoalChat } from './use-dashboard-data.js';

type BoardReturn = { focusKey: string; scrollY: number };
type PendingFocus = 'heading' | { goalId: string } | { boardReturn: BoardReturn }
  | { inboxReturn: InboxDestination; scrollY: number } | { detailReturn: HTMLButtonElement | null };
type WorkView = { surface: 'conversation'; target: string; boardProposal?: ProposalContext; returnToBoard?: BoardReturn }
  | { surface: 'board' } | { surface: 'agents' };
type View = WorkView | { surface: 'inbox'; previous: WorkView; destination: InboxDestination; scrollY: number };

const COMPACT_NAVIGATION_QUERY = '(max-width: 680px)';

function subscribeCompactNavigation(change: () => void) {
  const query = window.matchMedia(COMPACT_NAVIGATION_QUERY);
  query.addEventListener('change', change);
  return () => query.removeEventListener('change', change);
}

function isCompactNavigation() {
  return window.matchMedia(COMPACT_NAVIGATION_QUERY).matches;
}

export function DirectorDashboard() {
  const [view, setView] = useState<View>({ surface: 'conversation', target: DIRECTOR });
  const [showGoals, setShowGoals] = useState(false);
  const compactNavigation = useSyncExternalStore(subscribeCompactNavigation, isCompactNavigation);
  const [boardChat, setBoardChat] = useState<GoalChat | null>(null);
  const [chatTarget, setChatTarget] = useState<string>(DIRECTOR);
  const [contexts, setContexts] = useState<ReadonlyMap<string, ChatContext>>(() => new Map());
  const [detailOpen, setDetailOpen] = useState(false);
  const detailOpener = useRef<HTMLButtonElement | null>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const contextButton = useRef<HTMLButtonElement>(null);
  const [seenNotices, setSeenNotices] = useState<ReadonlySet<string>>(() => new Set());
  const [latestJump, jumpToLatest] = useReducer((current: number) => current + 1, 0);
  const [proposalSelection, setProposalSelection] = useState<{ target: string; id: string }>();
  const [proposalListOpen, setProposalListOpen] = useState(false);
  const [proposalFocus, setProposalFocus] = useState<string>();
  const [selection, setSelection] = useState<{ agent: string; task: string | null }>({ agent: DIRECTOR, task: null });
  const heading = useRef<HTMLHeadingElement>(null);
  const inboxTrigger = useRef<HTMLButtonElement>(null);
  const boardRegion = useRef<HTMLElement>(null);
  const boardHeading = useRef<HTMLHeadingElement>(null);
  const boardRows = useRef<HTMLDivElement>(null);
  const nextFocus = useRef<PendingFocus | null>(null);
  const { surface } = view;
  const workView = view.surface === 'inbox' ? view.previous : view;
  const conversation = workView.surface === 'conversation' ? workView : workView.surface === 'board' ? boardChat : null;
  const observingAgents = surface === 'agents';
  const { inventory, goal, goalMissing, target, scope: boardOrTargetScope, hasSnapshot, boardReadStatus, page, workers, feedback, inboxError, preparedNotices, boardProposals, webOperationIds, goalExecutionAvailable, refresh, refreshVersion }
    = useDashboardData(conversation, observingAgents, workView.surface === 'board');
  const inventoryAvailable = hasSnapshot && inboxError === undefined && !inventory.incomplete;
  const inquiryByGoal = new Map<string, string>();
  if (workView.surface === 'board' && inventoryAvailable && !feedback.retry) {
    for (const inquiry of inventory.inquiries) {
      if (inquiry.goal !== undefined && !inquiryByGoal.has(inquiry.goal)) inquiryByGoal.set(inquiry.goal, inquiry.id);
    }
  }
  const goalControls = useGoalExecution(inventory.goals, refresh, webOperationIds, goalExecutionAvailable);
  const hasNewNotices = preparedNotices.some(({ id }) => !seenNotices.has(id));
  const banner = usePreparedNoticeBanner(preparedNotices, hasSnapshot, surface === 'inbox', compactNavigation && showGoals);
  const conversationVisible = surface !== 'inbox' && target !== null;
  const directorConversation = workView.surface === 'conversation' && target === DIRECTOR;
  const context = workView.surface !== 'conversation' || target === null ? null
    : (workView.returnToBoard === undefined ? contexts.get(target) : workView.boardProposal) ?? null;
  const scope = context === null ? boardOrTargetScope : contextScope(target, context);
  const selectedGoal = context?.kind === 'goal' ? inventory.goals.find(({ id }) => id === context.id) : undefined;
  const selectedProposal = context?.kind === 'proposal' ? page?.proposals.find(({ proposalId }) => proposalId === context.id) : undefined;
  const detailVisible = surface === 'conversation' && detailOpen && context !== null;
  const proposalPanelVisible = detailVisible && context.kind === 'proposal';
  const goalTitle = goal === null ? '' : dashboardGoalTitle(goal);
  const proposalChanged = context?.kind === 'proposal' && selectedProposal !== undefined && selectedProposal.revision !== context.revision;
  const selectedGoalIsAssigned = selectedGoal !== undefined && (target === DIRECTOR || selectedGoal.managerId === target);
  const currentTitle = selectedGoalIsAssigned ? dashboardGoalTitle(selectedGoal) : context?.title;
  const boardAttachment = goal !== null && boardChat?.detached !== true;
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
    selectedProposalId: context?.kind === 'proposal' ? context.id : proposalSelection?.target === target ? proposalSelection?.id : undefined,
    visible: target === DIRECTOR ? proposalPanelVisible : conversationVisible,
    listOpen: target === DIRECTOR || proposalListOpen,
  });
  const pendingOperations = [
    ...goalControls.unlisted.filter(({ id }) => !detailVisible || context.kind !== 'goal' || context.id !== id)
      .map(({ key, action, title, repository, message, canRecheck, recheck, retry, release }) => ({
        key, label: `${title} · ${repository} · ${action === 'pause' ? '一時停止' : '再開'}`, message,
        recheck: canRecheck ? recheck : undefined, retry, release,
      })),
    ...proposalControls.pendingDecisions.filter((operation) => operation.target !== target
      || !(proposalPanelVisible || conversationVisible && target !== DIRECTOR)),
  ];
  const displayedConversation = useRef({ target, scope });
  useLayoutEffect(() => {
    displayedConversation.current = { target, scope };
  }, [target, scope]);
  const contextMessage = context?.kind === 'proposal'
    ? { proposalReference: selectedProposal === undefined ? undefined : {
      proposalId: context.id, revision: context.revision,
    } } : context?.kind === 'notice' ? { preparedNotice: context.id }
      : { goal: selectedGoalIsAssigned ? selectedGoal.id : boardAttachment ? goal.id : undefined };
  const contextAvailable = context?.kind === 'goal' ? selectedGoalIsAssigned && inventoryAvailable
    : context?.kind === 'proposal' ? selectedProposal !== undefined && !proposalChanged && page?.proposalDiscussion === true : true;
  const composer = useComposer(scope, target, contextMessage, context?.kind === 'proposal'
    ? `${context.title} · 第${context.revision}版` : context?.title ?? (boardAttachment ? goalTitle : undefined), conversationAvailable && contextAvailable,
    webOperationIds, page, directorConversation, conversationAvailable, (sentTarget, sentScope, proposal) => {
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
    } else if (focus !== 'heading' && 'inboxReturn' in focus) {
      window.scrollTo({ top: focus.scrollY, behavior: 'instant' });
      const opener = focus.inboxReturn.kind === 'inquiry' ? focus.inboxReturn.opener : inboxTrigger.current;
      opener?.focus({ preventScroll: true });
      if (opener?.ownerDocument.activeElement !== opener) inboxTrigger.current?.focus();
      restored = true;
    } else if (focus !== 'heading' && 'detailReturn' in focus) {
      focus.detailReturn?.focus({ preventScroll: true });
      restored = focus.detailReturn !== null && focus.detailReturn.ownerDocument.activeElement === focus.detailReturn;
      if (!restored && contextButton.current !== null) {
        contextButton.current.focus();
        restored = true;
      }
    } else if (focus !== 'heading') {
      restored = focusListItem(boardRows.current, focus.goalId, false);
    }
    if (!restored) {
      const destination = surface === 'board' && target === null ? boardHeading.current : heading.current;
      destination?.focus({ preventScroll: !returningToBoard });
    }
    nextFocus.current = null;
  }, [view, boardChat, scope, surface, target, boardReadStatus, detailVisible]);

  useLayoutEffect(() => {
    if (!detailVisible || context.kind === 'proposal' && selectedProposal !== undefined) return;
    detailHeading.current?.focus();
  }, [detailVisible, context?.id]);

  function navigate(next: WorkView, focus: PendingFocus = 'heading') {
    nextFocus.current = focus;
    setProposalFocus(undefined);
    setView(next);
    refresh();
  }

  function openChatTarget(nextTarget: string) {
    if (nextTarget !== DIRECTOR && (!inventoryAvailable || !inventory.managers.some(({ id }) => id === nextTarget))) return;
    setChatTarget(nextTarget);
    if (view.surface === 'inbox' && view.previous.surface === 'conversation' && view.previous.target === nextTarget) {
      leaveInbox();
    } else if (view.surface !== 'conversation' || view.target !== nextTarget) {
      setDetailOpen(false);
      navigate({ surface: 'conversation', target: nextTarget });
    }
  }

  function openBoard() {
    if (view.surface === 'inbox' && view.previous.surface === 'board') {
      leaveInbox();
      return;
    }
    const previous = workView.surface === 'conversation' ? workView.returnToBoard : undefined;
    if (view.surface !== 'board') {
      if (previous !== undefined) setDetailOpen(false);
      navigate({ surface: 'board' }, previous === undefined ? 'heading' : { boardReturn: previous });
    }
  }

  function showDetail(context: ChatContext, opener: HTMLButtonElement | null) {
    nextFocus.current = null;
    detailOpener.current = opener;
    setDetailOpen(true);
    if (context.kind === 'proposal') setProposalFocus(context.id);
  }

  function selectContext(target: string, context: ChatContext) {
    setContexts((current) => new Map(current).set(target, context));
    setChatTarget(target);
    if (view.surface !== 'conversation' || view.target !== target || view.returnToBoard !== undefined) {
      navigate({ surface: 'conversation', target });
    }
    setDetailOpen(false);
  }

  function openContext(next: ChatContext, opener: HTMLButtonElement) {
    if (next.kind === 'proposal' && context?.kind === 'proposal' && next.id === context.id
      && !composer.moveDraft(contextScope(DIRECTOR, next))) return false;
    selectContext(DIRECTOR, next);
    if (next.kind === 'proposal') showDetail(next, opener);
    return true;
  }

  function updateProposalAttachment() {
    if (!proposalChanged || context?.kind !== 'proposal' || selectedProposal === undefined || !conversationAvailable) return;
    const next = { ...context, title: selectedProposal.title, revision: selectedProposal.revision };
    if (!composer.moveDraft(contextScope(DIRECTOR, next))) return;
    if (view.surface === 'conversation' && view.boardProposal !== undefined) setView({ ...view, boardProposal: next });
    else setContexts((current) => new Map(current).set(DIRECTOR, next));
  }

  function assignedInquiryGoal(inquiry: Inquiry): Goal | undefined {
    if (!inventoryAvailable || inquiry.goal === undefined) return undefined;
    const goal = inventory.goals.find(({ id }) => id === inquiry.goal);
    if (goal !== undefined && inventory.managers.some(({ id, repositories }) => id === goal.managerId
      && repositories.some(({ id }) => id === goal.repositoryId))) return goal;
    return undefined;
  }

  function consultInquiry(inquiry: Inquiry) {
    const goal = assignedInquiryGoal(inquiry);
    if (surface !== 'inbox' || goal === undefined) return;
    const context: GoalContext = { kind: 'goal', id: goal.id, title: dashboardGoalTitle(goal) };
    selectContext(goal.managerId, context);
  }

  function consultNotice(notice: PreparedNotice) {
    if (surface === 'inbox' && notice.pullRequest !== undefined) {
      selectContext(DIRECTOR, { kind: 'notice', id: notice.id, title: notice.heading, notice });
    }
  }

  function openProposal(proposal: BoardProposal, focusKey: string) {
    if (view.surface !== 'board' || !boardProposals.some(({ proposalId }) => proposalId === proposal.proposalId)) return;
    const context: ProposalContext = { kind: 'proposal', id: proposal.proposalId, title: proposal.title, revision: proposal.revision };
    navigate({ surface: 'conversation', target: DIRECTOR, boardProposal: context,
      returnToBoard: { focusKey, scrollY: window.scrollY } });
    showDetail(context, null);
  }

  function closeDetail() {
    setDetailOpen(false);
    if (workView.surface === 'conversation' && workView.returnToBoard !== undefined) {
      navigate({ surface: 'board' }, { boardReturn: workView.returnToBoard });
    } else {
      nextFocus.current = { detailReturn: detailOpener.current };
    }
  }

  function clearContext() {
    if (target === null || !composer.moveDraft(boardOrTargetScope)) return;
    if (workView.surface === 'conversation' && workView.boardProposal !== undefined) {
      nextFocus.current = 'heading';
      setDetailOpen(false);
      setView({ ...workView, boardProposal: undefined });
    } else {
      nextFocus.current = 'heading';
      setDetailOpen(false);
      setContexts((current) => {
        const remaining = new Map(current);
        remaining.delete(target);
        return remaining;
      });
    }
  }

  function openInbox(destination: InboxDestination) {
    if (view.surface === 'inbox') return;
    setView({ surface: 'inbox', previous: view, destination, scrollY: window.scrollY });
    banner.dismiss();
    if (hasNewNotices) setSeenNotices(new Set(preparedNotices.map(({ id }) => id)));
  }

  function openGoalInquiry(goalId: string, opener: HTMLButtonElement) {
    const id = inquiryByGoal.get(goalId);
    if (id !== undefined) openInbox({ kind: 'inquiry', id, opener });
  }

  function leaveInbox() {
    if (view.surface !== 'inbox') return;
    nextFocus.current = { inboxReturn: view.destination, scrollY: view.scrollY };
    setView(view.previous);
    if (feedback.retry) refresh();
  }

  function selectProposal(id: string) {
    if (target !== null) setProposalSelection({ target, id });
  }

  function openGoal(selectedGoal: Goal) {
    if (surface !== 'board' || !inventory.goals.some(({ id }) => id === selectedGoal.id)) return;
    setBoardChat({ goalId: selectedGoal.id, recipient: 'manager' });
    nextFocus.current = 'heading';
    if (target !== selectedGoal.managerId) refresh();
  }

  function changeGoalTarget(recipient: GoalChat['recipient']) {
    if (view.surface !== 'board' || boardChat === null || boardChat.recipient === recipient) return;
    setBoardChat({ ...boardChat, recipient });
    nextFocus.current = 'heading';
    refresh();
  }

  const conversationName = target === null || target === DIRECTOR ? 'Director'
    : inventory.managers.find(({ id }) => id === target)?.name;
  const inboxUnavailable = inventory.incomplete ? '問い合わせの一部を取得できませんでした。' : undefined;
  const inboxStatus = inboxError ?? (hasSnapshot ? inboxUnavailable : '読み込み中');

  const attachment = context !== null && currentTitle !== undefined ? {
    kind: context.kind, title: context.kind === 'proposal' ? `${currentTitle} · 第${context.revision}版` : currentTitle, fromBoard: false, expanded: detailVisible, openRef: contextButton,
    onOpen: (button: HTMLButtonElement) => { if (detailVisible) closeDetail(); else showDetail(context, button); },
    onRemove: clearContext,
  } : boardAttachment ? {
    kind: 'goal' as const, title: goalTitle, fromBoard: true,
    onRemove: () => setBoardChat((current) => current === null ? current : { ...current, detached: true }),
  } : null;
  const attachmentStatus = context?.kind === 'proposal' && page !== null && page.proposalDiscussion !== true
    ? '接続中の daemon では登録案を指定して相談できません。'
    : proposalChanged ? '登録案が更新されました。相談する版を選び直してください。'
      : page !== null && context?.kind === 'goal' && !selectedGoalIsAssigned ? '選択したゴールを取得できません。'
      : page !== null && context?.kind === 'proposal' && selectedProposal === undefined ? '選択した登録案を取得できません。' : undefined;

  return (
    <div className="dashboard" data-director-conversation={surface === 'conversation' && directorConversation ? '' : undefined}
      data-selected-detail={detailVisible ? '' : undefined}>
      <DashboardNavigation current={surface} chatTarget={target} managers={inventoryAvailable ? inventory.managers : []}
        goals={inventory.goals} proposals={directorConversation && page !== null ? page.proposals : boardProposals} context={context}
        inquiryCount={inventory.inquiries.length} unread={hasNewNotices} inboxRef={inboxTrigger}
        showGoals={showGoals} onShowGoals={setShowGoals}
        onChat={() => openChatTarget(chatTarget)} onChatTarget={openChatTarget} onBoard={openBoard} onAgents={() => navigate({ surface: 'agents' })}
        onInbox={() => openInbox({ kind: 'inbox' })} onContext={openContext} />
      <PreparedNoticeBanner notice={banner.notice} onOpen={(notice) => openInbox({ kind: 'notice', notice })} onFocus={banner.focus} />
      <main id="surface" data-view={surface} data-board-chat={surface === 'board' && conversationVisible ? '' : undefined}>
        <PendingOperations title="確認待ちの操作" operations={pendingOperations} resultLabel="結果を確認" retryLabel="同じ操作を再試行" />
        <div className="feedback" hidden={feedback.message === '' || surface === 'inbox'}>
          <p role="status">{feedback.message}</p>
          {feedback.retry && <button type="button" onClick={refresh}>再試行</button>}
        </div>
        <ProgressBoard inventory={inventory} proposals={boardProposals} visible={surface === 'board'} selectedGoal={goal?.id}
          readStatus={boardReadStatus} onGoal={openGoal} onProposal={openProposal}
          canAnswerGoal={(id) => inquiryByGoal.has(id)} onAnswerGoal={openGoalInquiry}
          boardRef={boardRegion} rowsRef={boardRows} headingRef={boardHeading} />
        <Conversation name={conversationName} target={target ?? DIRECTOR} scope={scope} goal={goal} goalTitle={goalTitle} isDirector={target === DIRECTOR}
          visible={conversationVisible} attachment={attachment} attachmentStatus={attachmentStatus}
          onUpdateAttachment={proposalChanged && conversationAvailable && page?.proposalDiscussion === true ? updateProposalAttachment : undefined}
          onAnswerGoal={goal !== null && inquiryByGoal.has(goal.id) ? (opener) => openGoalInquiry(goal.id, opener) : undefined} goalExecution={goal === null || !goalExecutionAvailable ? null : <GoalExecution control={goalControls.control(goal)} />}
          headingRef={conversationVisible ? heading : null} page={page} history={history} latestJump={latestJump}
          proposals={target !== null && target !== DIRECTOR && <ProposalPanel controls={proposalControls}
            placement={{ kind: 'inline', open: proposalListOpen, onToggle: setProposalListOpen }}
            onSelect={selectProposal} />}
          composer={composer} conversationAvailable={conversationAvailable} boardRef={surface === 'board' ? boardRegion : null}
          onFocusedShow={() => { if (nextFocus.current === null) heading.current?.focus({ preventScroll: true }); }}
          onFocusedHide={() => {
            if (view.surface === 'board' && boardChat !== null) boardHeading.current?.focus({ preventScroll: true });
          }}
          onManager={() => changeGoalTarget('manager')} onDirector={() => changeGoalTarget('director')}
          onClose={() => {
            if (goal === null) return;
            nextFocus.current = { goalId: goal.id };
            setBoardChat(null);
            refresh();
          }} refresh={refresh} />
        {observingAgents && <Agents inventory={inventory} workers={workers.workers} agent={agent} task={task} log={activity.log}
          workerAvailability={workerAvailability} logError={activity.error} onRefresh={refresh}
          headingRef={heading} onSelect={(agent, task) => setSelection({ agent, task })}
          onChat={openChatTarget} />}
        <DashboardInbox destination={view.surface === 'inbox' ? view.destination : undefined}
          inquiries={inventory.inquiries} notices={preparedNotices} available={inventoryAvailable}
          status={inboxStatus} operationIds={webOperationIds} refresh={refresh} onBack={leaveInbox}
          onConsultNotice={consultNotice} canConsultInquiry={(inquiry) => assignedInquiryGoal(inquiry) !== undefined}
          onConsultInquiry={consultInquiry} />
      </main>
      {detailVisible && <DetailPanel headingRef={detailHeading} title={context.kind === 'proposal' ? '登録案' : context.kind === 'notice' ? '仕上げ通知' : 'ゴールの詳細'}
        onClose={closeDetail}>
        {context.kind === 'goal' ? <GoalDetail goalId={context.id} goal={selectedGoalIsAssigned ? selectedGoal : undefined} controls={goalControls} executionAvailable={goalExecutionAvailable} />
          : context.kind === 'notice' ? <div className="goal-detail">
            <h3>{context.notice.heading}</h3><PreparedNoticeDetail notice={context.notice} />
          </div> : <ProposalPanel controls={proposalControls} placement={{ kind: 'detail' }} focus={proposalFocus}
            loading={page === null && !feedback.retry} onFocused={() => setProposalFocus(undefined)} onSelect={selectProposal} />}
      </DetailPanel>}
    </div>
  );
}

function contextScope(target: string | null, context: ChatContext): string {
  return JSON.stringify([target, context.kind, context.id, context.kind === 'proposal' ? context.revision : undefined]);
}

function DetailPanel({ title, headingRef, onClose, children }: {
  title: string;
  headingRef: Ref<HTMLHeadingElement>;
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  const dismiss = useEffectEvent(onClose);
  useEffect(() => {
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (document.activeElement === document.body || panel.current?.contains(document.activeElement)) {
        event.preventDefault();
        dismiss();
      }
    }
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, []);

  return <aside id="selected-detail" ref={panel} aria-labelledby="selected-detail-title">
    <header className="heading actions">
      <h2 id="selected-detail-title" ref={headingRef} tabIndex={-1}>{title}</h2>
      <button type="button" aria-label="詳細を閉じる" onClick={onClose}>×</button>
    </header>
    {children}
  </aside>;
}
