import { useEffect, useEffectEvent, useLayoutEffect, useReducer, useRef, useState, type ReactNode, type Ref } from 'react';
import type { BoardProposal, BoardRun, Goal, Inquiry, PreparedNotice } from '../../../src/features/web-ui/director-api.js';
import { agentLogSubject, describeAgent, workerId } from '../features/agents/agent-model.js';
import { Agents } from '../features/agents/agents.js';
import { useAgentLog } from '../features/agents/use-agent-log.js';
import { Conversation } from '../features/conversation/conversation.js';
import { useComposer } from '../features/conversation/use-composer.js';
import { useConversationHistory } from '../features/conversation/use-conversation-history.js';
import { GoalDeletion, GoalDeletionBatchConfirmation, useGoalDeletion } from '../features/goal-controls/goal-deletion.js';
import { GoalDetail, GoalExecution, useGoalExecution } from '../features/goal-controls/goal-execution.js';
import { WorkflowEditorPage } from '../features/workflow-editor/workflow-editor-page.js';
import { ModalDialog } from '../shared/modal-dialog.js';
import { SideDrawer } from '../shared/side-drawer.js';
import { DashboardSettings } from '../features/settings/dashboard-settings.js';
import { DashboardInbox, InboxDetail, type InboxItem } from '../features/inquiries/dashboard-inbox.js';
import { useInquiryAnswers } from '../features/inquiries/inquiries.js';
import { PreparedNoticeBanner, PreparedNoticeDetail, usePreparedNoticeBanner } from '../features/inquiries/prepared-notices.js';
import { ProgressBoard } from '../features/progress-board/progress-board.js';
import { ProposalPanel } from '../features/proposals/proposal-panel.js';
import { isListed, useProposals } from '../features/proposals/use-proposals.js';
import { DIRECTOR } from '../shared/director-target.js';
import { PendingOperations } from '../shared/pending-operations.js';
import { focusListItem } from '../shared/list-focus.js';
import { DashboardIcon, DashboardNavigation, dashboardGoalTitle, type ChatContext, type GoalContext, type ProposalContext } from './dashboard-navigation.js';
import { DashboardGoals, proposalOwner, type GoalsSelection } from './dashboard-goals.js';
import { DrawerTab } from './drawer-tab.js';
import { SidebarResizeHandle, useDashboardSidebarLayout } from './dashboard-sidebar-layout.js';
import { useProposalPage } from './use-proposal-page.js';
import { useDashboardData, type GoalChat } from './use-dashboard-data.js';

type BoardReturn = { focusKey: string; scrollY: number };
type GoalDetailsSelection = GoalsSelection & { origin: HTMLButtonElement | BoardReturn };
type PendingFocus = 'heading' | { goalId: string } | { boardReturn: BoardReturn }
  | { detailReturn: HTMLButtonElement | null };
type View = { surface: 'conversation'; target: string }
  | { surface: 'board' } | { surface: 'agents' } | { surface: 'settings' } | { surface: 'workflow' };
type InboxSelection = { item: InboxItem; opener: HTMLButtonElement; closeDrawerOnDismiss: boolean };

export function DirectorDashboard() {
  const [view, setView] = useState<View>({ surface: 'conversation', target: DIRECTOR });
  const [settingsOpened, setSettingsOpened] = useState(false);
  const [drawer, setDrawer] = useState<'goals' | 'inbox' | 'notice' | null>(null);
  const [inboxSelection, setInboxSelection] = useState<InboxSelection | null>(null);
  const restoreInboxFocus = useRef(true);
  const layout = useDashboardSidebarLayout();
  const navigationToggle = useRef<HTMLButtonElement>(null);
  const goalsToggle = useRef<HTMLButtonElement>(null);
  const [goalsSelection, setGoalsSelection] = useState<GoalDetailsSelection | null>(null);
  const [proposalConsultBlocked, setProposalConsultBlocked] = useState(false);
  const restoreGoalFocus = useRef(true);
  const [boardChat, setBoardChat] = useState<GoalChat | null>(null);
  const [contexts, setContexts] = useState<ReadonlyMap<string, ChatContext>>(() => new Map());
  const detailOpener = useRef<HTMLButtonElement | null>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const contextButton = useRef<HTMLButtonElement>(null);
  const [seenNotices, setSeenNotices] = useState<ReadonlySet<string>>(() => new Set());
  const [latestJump, jumpToLatest] = useReducer((current: number) => current + 1, 0);
  const [proposalSelection, setProposalSelection] = useState<{ target: string; id: string }>();
  const [proposalListOpen, setProposalListOpen] = useState(false);
  const [selection, setSelection] = useState<{ agent: string; task: string | null; fromBoard?: true }>({ agent: DIRECTOR, task: null });
  const heading = useRef<HTMLHeadingElement>(null);
  const inboxTrigger = useRef<HTMLButtonElement>(null);
  const boardRegion = useRef<HTMLElement>(null);
  const boardHeading = useRef<HTMLHeadingElement>(null);
  const boardRows = useRef<HTMLDivElement>(null);
  const nextFocus = useRef<PendingFocus | null>(null);
  const { surface } = view;
  const conversation = view.surface === 'conversation' ? view : view.surface === 'board' ? boardChat : null;
  const observingAgents = surface === 'agents';
  const managerDetail = goalsSelection?.kind === 'proposal' && goalsSelection.target !== DIRECTOR;
  const { inventory, goal, goalMissing, target, scope: boardOrTargetScope, hasSnapshot, boardReadStatus, page, workers, feedback, inboxError, preparedNotices, boardProposals, managerProposals, operations, webOperationIds, goalExecutionAvailable, goalDeletionAvailable, refresh, refreshVersion }
    = useDashboardData(conversation, observingAgents, view.surface === 'board', drawer === 'goals' || managerDetail);
  const inventoryAvailable = hasSnapshot && inboxError === undefined && !inventory.incomplete;
  const inquiryByGoal = new Map<string, Inquiry>();
  if (view.surface === 'board' && inventoryAvailable && !feedback.retry) {
    for (const inquiry of inventory.inquiries) {
      if (inquiry.goal !== undefined && !inquiryByGoal.has(inquiry.goal)) inquiryByGoal.set(inquiry.goal, inquiry);
    }
  }
  const goalControls = useGoalExecution(inventory.goals, refresh, webOperationIds, goalExecutionAvailable);
  const goalDeletion = useGoalDeletion(goalDeletionAvailable && webOperationIds, refresh, inventory.goals, inventoryAvailable && !feedback.retry);
  const listedGoals = goalDeletion.deleted.size === 0 ? inventory.goals : inventory.goals.filter(({ id }) => !goalDeletion.deleted.has(id));
  const visibleInventory = listedGoals === inventory.goals ? inventory : { ...inventory, goals: listedGoals };
  const hasNewNotices = preparedNotices.some(({ id }) => !seenNotices.has(id));
  const conversationVisible = target !== null;
  const context = view.surface !== 'conversation' || target === null ? null : contexts.get(target) ?? null;
  const scope = context === null ? boardOrTargetScope : contextScope(target, context);
  const selectedGoal = context?.kind === 'goal' ? inventory.goals.find(({ id }) => id === context.id) : undefined;
  const selectedProposal = context?.kind === 'proposal' && target !== null ? page?.proposals.find((proposal) =>
    proposal.proposalId === context.id && (target === DIRECTOR || !managerProposals || isListed(managerProposals, target, proposal))) : undefined;
  const detailVisible = surface === 'conversation' && drawer === 'notice' && context?.kind === 'notice';
  const configuring = surface === 'settings' || surface === 'workflow';
  const inboxOpen = drawer === 'inbox';
  const rightVisible = inboxOpen || !configuring && (drawer === 'goals' || detailVisible);
  const inquiryAnswers = useInquiryAnswers({ inquiries: inventory.inquiries, visible: inboxOpen, refresh, operationIds: webOperationIds });
  const selectedInboxItem = inboxSelection === null ? null : resolveInboxItem(inboxSelection.item, inventory.inquiries, preparedNotices);
  const inboxToggleLabel = drawer === 'inbox' ? 'Inbox を閉じる' : 'Inbox を開く';
  const detailTitle = drawerTitle(drawer);
  const questionShortcutOpen = inboxSelection?.closeDrawerOnDismiss === true;
  const banner = usePreparedNoticeBanner(preparedNotices, hasSnapshot, inboxOpen && !questionShortcutOpen,
    questionShortcutOpen || layout.overlay && rightVisible);
  const rightGoal = goalsSelection?.kind === 'goal' ? listedGoals.find(({ id }) => id === goalsSelection.id) : undefined;
  const proposalPanelVisible = goalsSelection?.kind === 'proposal';
  const proposalTarget = proposalPanelVisible ? goalsSelection.target : DIRECTOR;
  const extraPage = useProposalPage(hasSnapshot && proposalPanelVisible && target !== proposalTarget ? proposalTarget : null, refreshVersion);
  const detailPage = target === proposalTarget ? page : extraPage?.page ?? null;
  const proposalPage = !managerDetail ? detailPage
    : !managerProposals || detailPage === null || feedback.retry ? null
      : { ...detailPage, proposals: detailPage.proposals.filter((proposal) =>
        proposal.proposalId === goalsSelection.id && isListed(managerProposals, proposalTarget, proposal)) };
  const goalTitle = goal === null ? '' : dashboardGoalTitle(goal);
  const proposalChanged = context?.kind === 'proposal' && selectedProposal !== undefined && selectedProposal.revision !== context.revision;
  const selectedGoalIsAssigned = selectedGoal !== undefined && (target === DIRECTOR || selectedGoal.managerId === target);
  const currentTitle = selectedGoalIsAssigned ? dashboardGoalTitle(selectedGoal) : context?.title;
  const boardAttachment = goal !== null && boardChat?.detached !== true;
  const workerAvailability = feedback.retry ? 'loading' : workers.availability;
  const agent = describeAgent(inventory, workers.workers, workerAvailability, selection.agent);
  const task = agent.kind === 'worker' && (agent.lastTask?.id === selection.task
    || agent.tasks.some(({ id }) => id === selection.task)) ? selection.task : null;
  const boardRunUnavailable = selection.fromBoard === true && (task === null || workerAvailability !== 'available');
  if (observingAgents && selection.fromBoard !== true && workerAvailability === 'available' && (selection.agent !== agent.id || selection.task !== task)) {
    setSelection({ agent: agent.id, task });
  }
  const logSubject = boardRunUnavailable ? null : agentLogSubject(agent, task);
  const activity = useAgentLog(logSubject, observingAgents && hasSnapshot, workers.availability, refreshVersion);
  const conversationAvailable = page !== null && !page.incomplete && !feedback.retry && !goalMissing;
  const history = useConversationHistory(target, page, conversationAvailable, refresh);
  const proposalControls = useProposals({
    target: proposalTarget, page: proposalPage, operations,
    conversationAvailable: target === proposalTarget ? conversationAvailable : proposalPage !== null && !proposalPage.incomplete,
    selectedProposalId: goalsSelection?.kind === 'proposal' ? goalsSelection.id : undefined,
    visible: proposalPanelVisible, listOpen: true,
  });
  const visibleBoardProposals = boardProposals.filter((proposal) => !proposalControls.isApproved(DIRECTOR, proposal));
  const visibleGoalProposals = target === DIRECTOR && page !== null
    ? page.proposals.filter((proposal) => !proposalControls.isApproved(DIRECTOR, proposal)) : visibleBoardProposals;
  const managerProposalControls = useProposals({
    target: target ?? DIRECTOR, page: target === DIRECTOR ? null : page, conversationAvailable, operations,
    selectedProposalId: proposalSelection?.target === target ? proposalSelection?.id : undefined,
    visible: conversationVisible && target !== DIRECTOR, listOpen: proposalListOpen,
  });
  const visibleManagerProposals = (managerProposals?.proposals ?? []).filter((proposal) => !proposalControls.isApproved(proposal.target, proposal));
  const managerStatus = managerProposals?.incomplete || feedback.retry ? 'Manager の登録案をすべて取得できませんでした。'
    : managerProposals === undefined && inventory.managers.length > 0 ? 'Manager の登録案を読み込み中' : undefined;
  const pendingOperations = [
    ...goalControls.unlisted.filter(({ id }) => goalsSelection?.kind !== 'goal' || goalsSelection.id !== id)
      .map(({ key, action, title, repository, message, canRecheck, recheck, retry, release }) => ({
        key, label: `${title} · ${repository} · ${action === 'pause' ? '一時停止' : '再開'}`, message,
        recheck: canRecheck ? recheck : undefined, retry, release,
      })),
    ...goalDeletion.pending.filter(({ key }) => goalsSelection?.kind !== 'goal' || goalsSelection.id !== key)
      .map((operation) => ({ ...operation, key: `delete:${operation.key}` })),
    ...proposalControls.pendingDecisions.filter((operation) =>
      !(proposalPanelVisible && operation.target === proposalTarget) && !(target !== DIRECTOR && operation.target === target)),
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
  const contextUnavailable = context?.kind === 'goal' && (!selectedGoalIsAssigned || !inventoryAvailable)
    || context?.kind === 'proposal' && page?.proposalDiscussion !== true;
  const staleProposal = context?.kind === 'proposal' && (selectedProposal === undefined || proposalChanged);
  const contextAvailability = contextUnavailable ? 'unavailable' : staleProposal ? 'stale-proposal' : 'available';
  const composer = useComposer(scope, target, contextMessage, context?.kind === 'proposal'
    ? `${context.title} · 第${context.revision}版` : context?.title ?? (boardAttachment ? goalTitle : undefined), contextAvailability,
    webOperationIds, page, view.surface === 'conversation' && target !== null, conversationAvailable, (sentTarget, sentScope, proposal) => {
    const displayed = displayedConversation.current;
    if (displayed.target === sentTarget && (proposal === true || displayed.scope === sentScope)) {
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
      if (boardVisible) {
        restored = focusListItem(boardRows.current, focus.boardReturn.focusKey);
        if (restored) {
          window.scrollTo({ top: focus.boardReturn.scrollY, behavior: 'instant' });
          const card = document.activeElement;
          if (card !== null && boardRows.current?.contains(card)) {
            const bounds = card.getBoundingClientRect();
            if (bounds.bottom <= 0 || bounds.top >= window.innerHeight) {
              card.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
            }
          }
        }
      }
    } else if (focus !== 'heading' && 'detailReturn' in focus) {
      focus.detailReturn?.focus({ preventScroll: true });
      restored = focus.detailReturn !== null && focus.detailReturn.ownerDocument.activeElement === focus.detailReturn;
      if (!restored) {
        (contextButton.current ?? goalsToggle.current)?.focus({ preventScroll: true });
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
  }, [view, boardChat, scope, surface, target, rightVisible, goalsSelection, layout.collapsed]);

  useLayoutEffect(() => {
    const heading = detailHeading.current;
    if (rightVisible && heading !== null && !heading.closest('aside')?.contains(document.activeElement)) {
      heading.focus({ preventScroll: true });
    }
  }, [drawer, rightVisible]);

  function navigate(next: View, focus: PendingFocus = 'heading') {
    nextFocus.current = focus;
    setView(next);
    refresh();
  }

  function closeOverlayForNavigation() {
    if (!layout.overlay || !rightVisible) return;
    setDrawer(null);
  }

  function openConfiguration(surface: 'settings' | 'workflow') {
    if (view.surface === surface) return;
    if (surface === 'settings') setSettingsOpened(true);
    setDrawer(null);
    navigate({ surface });
  }

  function openChatTarget(nextTarget: string) {
    if (nextTarget !== DIRECTOR && (!inventoryAvailable || !inventory.managers.some(({ id }) => id === nextTarget))) return;
    closeOverlayForNavigation();
    if (view.surface !== 'conversation' || view.target !== nextTarget) {
      setGoalsSelection(null);
      if (drawer === 'notice') setDrawer(null);
      navigate({ surface: 'conversation', target: nextTarget });
    }
  }

  function openBoard() {
    closeOverlayForNavigation();
    if (view.surface !== 'board') {
      if (drawer === 'notice') setDrawer(null);
      navigate({ surface: 'board' });
    }
  }

  function openAgents() {
    closeOverlayForNavigation();
    navigate({ surface: 'agents' });
  }

  function openBoardRun({ taskId, workerName }: BoardRun) {
    setSelection({ agent: workerId({ name: workerName }), task: taskId, fromBoard: true });
    openAgents();
  }

  function openGoalDetails(selection: GoalsSelection, origin: GoalDetailsSelection['origin']) {
    setProposalConsultBlocked(false);
    restoreGoalFocus.current = true;
    setGoalsSelection({ ...selection, origin });
  }

  function closeGoalDetails() {
    const origin = goalsSelection?.origin;
    if (origin !== undefined && 'focusKey' in origin) {
      restoreGoalFocus.current = false;
      nextFocus.current = { boardReturn: origin };
    }
    setGoalsSelection(null);
  }

  const closeApprovedProposal = useEffectEvent(closeGoalDetails);
  useLayoutEffect(() => {
    if (proposalPanelVisible && proposalControls.approvalCompleted) closeApprovedProposal();
  }, [proposalPanelVisible, proposalControls.approvalCompleted]);

  function showDetail(context: ChatContext, opener: HTMLButtonElement) {
    if (context.kind === 'notice') {
      detailOpener.current = opener;
      setDrawer('notice');
    } else if (target !== null) {
      openGoalDetails(context.kind === 'proposal' ? { kind: 'proposal', id: context.id, target } : context, opener);
    }
  }

  function selectContext(target: string, context: ChatContext) {
    setContexts((current) => new Map(current).set(target, context));
    if (view.surface !== 'conversation' || view.target !== target) navigate({ surface: 'conversation', target });
    if (drawer === 'notice' || drawer === 'inbox' || layout.overlay) setDrawer(null);
  }

  function consultFromGoalDetails(target: string, context: GoalContext | ProposalContext) {
    restoreGoalFocus.current = false;
    setGoalsSelection(null);
    selectContext(target, context);
    nextFocus.current = 'heading';
  }

  function consultGoal(id: string, recipient: 'director' | 'manager') {
    if (!inventoryAvailable) return;
    const goal = inventory.goals.find((goal) => goal.id === id);
    if (goal === undefined || recipient === 'manager' && !hasAssignedManager(goal)) return;
    consultFromGoalDetails(recipient === 'director' ? DIRECTOR : goal.managerId,
      { kind: 'goal', id, title: dashboardGoalTitle(goal) });
  }

  function consultProposal(next: ProposalContext) {
    if (target === proposalTarget && context?.kind === 'proposal' && next.id === context.id
      && !composer.moveDraft(contextScope(proposalTarget, next))) {
      setProposalConsultBlocked(true);
      return;
    }
    consultFromGoalDetails(proposalTarget, next);
  }

  function returnToConversationDraft() {
    restoreGoalFocus.current = false;
    setGoalsSelection(null);
    if (drawer === 'inbox') setDrawer(null);
    else closeOverlayForNavigation();
    nextFocus.current = 'heading';
  }

  function updateProposalAttachment() {
    if (target === null || !proposalChanged || context?.kind !== 'proposal' || selectedProposal === undefined || !conversationAvailable) return;
    const next = { ...context, title: selectedProposal.title, revision: selectedProposal.revision };
    if (!composer.moveDraft(contextScope(target, next))) return;
    setContexts((current) => new Map(current).set(target, next));
  }

  function hasAssignedManager(goal: Goal) {
    return inventoryAvailable && inventory.managers.some(({ id, repositories }) => id === goal.managerId
      && repositories.some(({ id }) => id === goal.repositoryId));
  }

  function assignedInquiryGoal(inquiry: Inquiry): Goal | undefined {
    if (!inventoryAvailable || inquiry.goal === undefined) return undefined;
    const goal = inventory.goals.find(({ id }) => id === inquiry.goal);
    if (goal !== undefined && hasAssignedManager(goal)) return goal;
    return undefined;
  }

  function consultInquiry(inquiry: Inquiry) {
    const goal = assignedInquiryGoal(inquiry);
    if (!inboxOpen || goal === undefined) return;
    leaveInboxForConsultation();
    const context: GoalContext = { kind: 'goal', id: goal.id, title: dashboardGoalTitle(goal) };
    selectContext(goal.managerId, context);
    nextFocus.current = 'heading';
  }

  function consultNotice(notice: PreparedNotice) {
    if (inboxOpen && notice.pullRequest !== undefined) {
      leaveInboxForConsultation();
      selectContext(DIRECTOR, { kind: 'notice', id: notice.id, title: notice.heading, notice });
      nextFocus.current = 'heading';
    }
  }

  function openProposal(proposal: BoardProposal, focusKey: string) {
    if (view.surface !== 'board' || !visibleBoardProposals.some(({ proposalId }) => proposalId === proposal.proposalId)) return;
    openGoalDetails({ kind: 'proposal', id: proposal.proposalId, target: DIRECTOR }, { focusKey, scrollY: window.scrollY });
  }

  function closeDrawer() {
    if (drawer === 'inbox' && feedback.retry) refresh();
    setDrawer(null);
    nextFocus.current = { detailReturn: detailOpener.current };
  }

  function toggleDrawer(panel: 'goals' | 'inbox', button: HTMLButtonElement) {
    if (drawer === panel) {
      closeDrawer();
    } else {
      detailOpener.current = button;
      setDrawer(panel);
      if (panel === 'inbox') markInboxSeen();
    }
  }

  function clearContext() {
    if (target === null || !composer.moveDraft(boardOrTargetScope)) return;
    nextFocus.current = 'heading';
    if (drawer === 'notice') setDrawer(null);
    setContexts((current) => {
      const remaining = new Map(current);
      remaining.delete(target);
      return remaining;
    });
  }

  function openInboxItem(item: InboxItem, opener: HTMLButtonElement, closeDrawerOnDismiss: boolean) {
    restoreInboxFocus.current = true;
    if (drawer !== 'inbox') {
      detailOpener.current = inboxTrigger.current;
      setDrawer('inbox');
    }
    setInboxSelection({ item, opener, closeDrawerOnDismiss });
  }

  function closeInboxDetail() {
    if (inboxSelection?.closeDrawerOnDismiss === true) closeDrawer();
    setInboxSelection(null);
  }

  function leaveInboxForConsultation() {
    restoreInboxFocus.current = false;
    setInboxSelection(null);
  }

  function markInboxSeen() {
    banner.dismiss();
    if (hasNewNotices) setSeenNotices(new Set(preparedNotices.map(({ id }) => id)));
  }

  function openGoalInquiry(goalId: string, opener: HTMLButtonElement) {
    const inquiry = inquiryByGoal.get(goalId);
    if (inquiry !== undefined) openInboxItem({ kind: 'inquiry', inquiry }, opener, !inboxOpen);
  }

  function selectProposal(id: string) {
    if (target !== null) setProposalSelection({ target, id });
  }

  function openBoardGoal({ id }: Goal, focusKey: string) {
    if (surface !== 'board' || !listedGoals.some((goal) => goal.id === id)) return;
    openGoalDetails({ kind: 'goal', id }, { focusKey, scrollY: window.scrollY });
  }

  function openBoardConversation(goal: Goal, recipient: GoalChat['recipient']) {
    if (surface !== 'board' || !inventoryAvailable || recipient === 'manager' && !hasAssignedManager(goal)) return;
    restoreGoalFocus.current = false;
    setGoalsSelection(null);
    setBoardChat({ goalId: goal.id, recipient });
    closeOverlayForNavigation();
    nextFocus.current = 'heading';
    if (target !== (recipient === 'director' ? DIRECTOR : goal.managerId)) refresh();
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
    kind: context.kind, title: context.kind === 'proposal' ? `${currentTitle} · 第${context.revision}版` : currentTitle, fromBoard: false, expanded: context.kind === 'notice' ? detailVisible : goalsSelection?.kind === context.kind && goalsSelection.id === context.id && (context.kind !== 'proposal' || proposalTarget === target), openRef: contextButton,
    onOpen: (button: HTMLButtonElement) => {
      if (context.kind === 'notice' && detailVisible) closeDrawer();
      else showDetail(context, button);
    },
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
    <div className="dashboard" style={layout.style} data-right-open={rightVisible ? '' : undefined}
      data-left-collapsed={layout.collapsed ? '' : undefined}>
      <DashboardNavigation current={surface} chatTarget={target} managers={inventoryAvailable ? inventory.managers : []}
        collapsed={layout.collapsed} toggleRef={navigationToggle} onToggle={layout.toggle}
        onChatTarget={openChatTarget} onBoard={openBoard} onAgents={openAgents}
        onSettings={() => openConfiguration('settings')} onWorkflow={() => openConfiguration('workflow')}
        resize={<SidebarResizeHandle side="left" dimensions={layout.left} controls="dashboard-menu" label="サイドメニューの幅" />} />
      <PreparedNoticeBanner notice={banner.notice} onOpen={(notice, opener) => {
        markInboxSeen();
        openInboxItem({ kind: 'notice', notice }, opener, false);
      }} onFocus={banner.focus} />
      <main id="surface" data-view={surface} data-board-chat={surface === 'board' && conversationVisible ? '' : undefined}>
        {!configuring && <PendingOperations title="確認待ちの操作" operations={pendingOperations} resultLabel="結果を確認" retryLabel="同じ操作を再試行" />}
        <div className="feedback" hidden={feedback.message === '' || configuring}>
          <p role="status">{feedback.message}</p>
          {feedback.retry && <button type="button" onClick={refresh}>再試行</button>}
        </div>
        <ProgressBoard inventory={visibleInventory} proposals={visibleBoardProposals} visible={surface === 'board'} selectedGoal={goal?.id}
          goalDeletion={goalDeletion}
          readStatus={boardReadStatus} onGoal={openBoardGoal} onProposal={openProposal} onRun={openBoardRun}
          canAnswerGoal={(id) => inquiryByGoal.has(id)} onAnswerGoal={openGoalInquiry}
          boardRef={boardRegion} rowsRef={boardRows} headingRef={boardHeading} />
        <Conversation name={conversationName} target={target ?? DIRECTOR} scope={scope} goal={goal} goalTitle={goalTitle} isDirector={target === DIRECTOR}
          visible={conversationVisible} attachment={attachment} attachmentStatus={attachmentStatus}
          onUpdateAttachment={proposalChanged && conversationAvailable && page?.proposalDiscussion === true ? updateProposalAttachment : undefined}
          onAnswerGoal={goal !== null && inquiryByGoal.has(goal.id) ? (opener) => openGoalInquiry(goal.id, opener) : undefined} goalExecution={goal === null || !goalExecutionAvailable ? null : <GoalExecution control={goalControls.control(goal)} />}
          headingRef={conversationVisible ? heading : null} page={page} history={history} latestJump={latestJump}
          proposals={target !== null && target !== DIRECTOR && <ProposalPanel controls={managerProposalControls}
            placement={{ kind: 'inline', open: proposalListOpen, onToggle: setProposalListOpen, onSelect: selectProposal,
              retryList: page?.proposalListIncomplete ? refresh : undefined }} />}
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
        {settingsOpened && <DashboardSettings visible={surface === 'settings'} headingRef={surface === 'settings' ? heading : null} onRestarted={refresh} />}
        <WorkflowEditorPage headingRef={heading} visible={surface === 'workflow'} />
        {observingAgents && <Agents inventory={inventory} workers={workers.workers} agent={agent} task={task} log={activity.log}
          workerAvailability={workerAvailability} boardRunUnavailable={boardRunUnavailable} logError={activity.error} onRefresh={refresh}
          headingRef={heading} onSelect={(agent, task) => setSelection({ agent, task })}
          onChat={openChatTarget} />}
      </main>
      <SideDrawer className="goals-drawer" open={rightVisible} rail={
        <div className="goals-rail">
          {!configuring && <DrawerTab buttonRef={goalsToggle} expanded={drawer === 'goals'} label="Goals"
            title={drawer === 'goals' ? 'Goalsを閉じる' : 'Goalsを開く'} onToggle={(button) => toggleDrawer('goals', button)}>
            <svg aria-hidden="true" width="20" height="29" viewBox="0 0 24 35" fill="none" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="m3 5 1.5 1.5L7.5 3M11 5h10M3 11l1.5 1.5 3-3M11 11h10M3 17l1.5 1.5 3-3M11 17h10" />
              <path d={drawer === 'goals' ? 'm10 25 4 4-4 4' : 'm14 25-4 4 4 4'} />
            </svg>
          </DrawerTab>}
          <DrawerTab buttonRef={inboxTrigger} expanded={inboxOpen} label={inboxToggleLabel} title={inboxToggleLabel}
            description={`回答待ち ${inventory.inquiries.length}件${hasNewNotices ? ' · 新着通知' : ''}`} onToggle={(button) => toggleDrawer('inbox', button)}>
            <DashboardIcon name="Inbox" />
            {inventory.inquiries.length > 0 && <span className="inquiry-count">{inventory.inquiries.length}</span>}
            {hasNewNotices && <span className="inbox-new-notice"><span className="sr-only">新着通知</span></span>}
          </DrawerTab>
        </div>
      }>
        {rightVisible && <DetailPanel headingRef={detailHeading} title={detailTitle} showCloseButton={drawer !== 'goals'} onClose={closeDrawer}
          resize={<SidebarResizeHandle side="right" dimensions={layout.right} controls="selected-detail" label={`${detailTitle} の幅`} />}>
          {drawer === 'goals' && <DashboardGoals goals={listedGoals}
            proposals={visibleGoalProposals} managers={inventory.managers} managerProposals={visibleManagerProposals}
            managerStatus={managerStatus} onSelect={openGoalDetails} goalDeletion={goalDeletion} />}
          {inboxOpen && <DashboardInbox inquiries={inventory.inquiries} notices={preparedNotices}
            selectedNotice={selectedInboxItem?.kind === 'notice' ? selectedInboxItem.notice : undefined}
            available={inventoryAvailable} status={inboxStatus} answers={inquiryAnswers}
            onOpen={(item, opener) => openInboxItem(item, opener, false)} />}
          {detailVisible && <div className="goal-detail">
            <h3>{context.notice.heading}</h3><PreparedNoticeDetail notice={context.notice} />
          </div>}
        </DetailPanel>}
      </SideDrawer>
      {inboxSelection !== null && selectedInboxItem !== null && <InboxDetail
        item={selectedInboxItem} answers={inquiryAnswers} opener={inboxSelection.opener}
        fallbackFocus={inboxTrigger} shouldRestoreFocus={() => restoreInboxFocus.current}
        onClose={closeInboxDetail} onConsultNotice={consultNotice} onConsultInquiry={consultInquiry}
        canConsultInquiry={(inquiry) => assignedInquiryGoal(inquiry) !== undefined} />}
      <GoalDeletionBatchConfirmation deletion={goalDeletion} />
      {goalsSelection !== null && <ModalDialog id="goal-popup" className="detail-popup"
        title={goalsSelection.kind === 'goal' ? 'ゴールの詳細' : '登録案の詳細'} onCancel={closeGoalDetails}
        restoreFocusTo={'focusKey' in goalsSelection.origin ? null : goalsSelection.origin} fallbackFocus={goalsToggle} shouldRestoreFocus={() => restoreGoalFocus.current}>
        <button className="detail-popup-close" type="button" aria-label="詳細を閉じる" data-initial-focus onClick={closeGoalDetails}>×</button>
        {goalsSelection.kind === 'goal' ? <>
          <GoalDetail goalId={goalsSelection.id} goal={rightGoal} controls={goalControls} executionAvailable={goalExecutionAvailable} refresh={refresh} />
          {rightGoal !== undefined && ('focusKey' in goalsSelection.origin
            ? <div className="goal-consult scope">
              <button type="button" disabled={!hasAssignedManager(rightGoal)} onClick={() => openBoardConversation(rightGoal, 'manager')}>Managerと会話</button>
              <button type="button" disabled={!inventoryAvailable} onClick={() => openBoardConversation(rightGoal, 'director')}>Directorと会話</button>
            </div>
            : <div className="goal-consult scope">
              <button type="button" disabled={!inventoryAvailable} onClick={() => consultGoal(rightGoal.id, 'director')}>Directorと相談</button>
              <button type="button" disabled={!hasAssignedManager(rightGoal)} onClick={() => consultGoal(rightGoal.id, 'manager')}>Managerと相談</button>
            </div>)}
          <GoalDeletion key={goalsSelection.id} goal={rightGoal} control={goalDeletion.controls(goalsSelection.id)}
            available={goalDeletionAvailable && webOperationIds} inventoryAvailable={inventoryAvailable && !feedback.retry} />
        </> : <>
          <p className="small">{proposalOwner(proposalTarget, inventory.managers)}</p>
          {extraPage?.error && <p className="feedback" role="status">{extraPage.error}</p>}
          {proposalControls.proposal === undefined && !proposalControls.hasSelectedDecision && (
            managerDetail && (feedback.retry || managerProposals?.incomplete || detailPage?.proposalListIncomplete) ? <>
              <p role="status">登録案の担当を確認できませんでした。</p>
              <button type="button" onClick={refresh}>登録案を再取得</button>
            </> : proposalPage !== null && <p role="status">選択した登録案を取得できません。</p>
          )}
          <ProposalPanel controls={proposalControls} placement={{ kind: 'detail' }}
            loading={proposalPage === null && extraPage?.error === undefined && (!feedback.retry || !managerDetail && target !== proposalTarget)} />
          {proposalControls.proposal !== undefined && proposalPage?.proposalDiscussion === true && <div className="goal-consult scope">
            <button type="button" onClick={() => {
              const proposal = proposalControls.proposal;
              if (proposal !== undefined) consultProposal({ kind: 'proposal', id: proposal.proposalId, title: proposal.title, revision: proposal.revision });
            }}>{proposalTarget === DIRECTOR ? 'Directorと相談' : 'Managerと相談'}</button>
          </div>}
          {proposalConsultBlocked && composer.draftConflict !== undefined && <div className="goal-consult">
            <p role="status">{composer.draftConflict}</p>
            <button type="button" onClick={returnToConversationDraft}>会話に戻る</button>
          </div>}
        </>}
      </ModalDialog>}
    </div>
  );
}

function resolveInboxItem(item: InboxItem, inquiries: readonly Inquiry[], notices: readonly PreparedNotice[]): InboxItem {
  return item.kind === 'inquiry'
    ? { kind: 'inquiry', inquiry: inquiries.find(({ id }) => id === item.inquiry.id) ?? item.inquiry }
    : { kind: 'notice', notice: notices.find(({ id }) => id === item.notice.id) ?? item.notice };
}

function drawerTitle(drawer: 'goals' | 'inbox' | 'notice' | null): string {
  if (drawer === 'goals') return 'Goals';
  if (drawer === 'inbox') return 'Inbox';
  return '仕上げ通知';
}

function contextScope(target: string | null, context: ChatContext): string {
  return JSON.stringify([target, context.kind, context.id, context.kind === 'proposal' ? context.revision : undefined]);
}

function DetailPanel({ title, headingRef, showCloseButton, onClose, resize, children }: {
  title: string;
  headingRef: Ref<HTMLHeadingElement>;
  showCloseButton: boolean;
  onClose: () => void;
  resize: ReactNode;
  children: ReactNode;
}) {
  const dismiss = useEffectEvent(onClose);
  useEffect(() => {
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (document.activeElement === document.body && document.querySelector('dialog:modal') === null) {
        event.preventDefault();
        dismiss();
      }
    }
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, []);

  return <aside id="selected-detail" aria-labelledby="selected-detail-title" onKeyDown={(event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    onClose();
  }}>
    <header className="heading actions">
      <h2 id="selected-detail-title" ref={headingRef} tabIndex={-1}>{title}</h2>
      {showCloseButton && <button type="button" aria-label="詳細を閉じる" onClick={onClose}>×</button>}
    </header>
    <div className="detail-content">{children}</div>
    {resize}
  </aside>;
}
