import { useLayoutEffect, useRef, useState } from 'react';
import type { Goal } from '../../../src/features/web-ui/director-api.js';
import { agentLogSubject, describeAgent } from '../features/agents/agent-model.js';
import { Agents } from '../features/agents/agents.js';
import { useAgentLog } from '../features/agents/use-agent-log.js';
import { Conversation } from '../features/conversation/conversation.js';
import { useComposer } from '../features/conversation/use-composer.js';
import { Inquiries } from '../features/inquiries/inquiries.js';
import { ProgressBoard } from '../features/progress-board/progress-board.js';
import { DIRECTOR } from '../shared/director-target.js';
import { focusListItem } from '../shared/list-focus.js';
import { useDashboardData, type GoalChat, type ScopedCursor } from './use-dashboard-data.js';

type View = { surface: 'conversation'; target: string }
  | { surface: 'board'; chat: GoalChat | null }
  | { surface: 'agents' }
  | { surface: 'inbox' };

export function DirectorDashboard() {
  const [view, setView] = useState<View>({ surface: 'conversation', target: DIRECTOR });
  const [history, setHistory] = useState<ScopedCursor | null>(null);
  const [selection, setSelection] = useState<{ agent: string; task: string | null }>({ agent: DIRECTOR, task: null });
  const heading = useRef<HTMLHeadingElement>(null);
  const boardRegion = useRef<HTMLElement>(null);
  const boardHeading = useRef<HTMLHeadingElement>(null);
  const boardRows = useRef<HTMLDivElement>(null);
  const nextFocus = useRef<'heading' | { goalId: string } | null>(null);
  const { surface } = view;
  const conversation = view.surface === 'conversation' ? view : view.surface === 'board' ? view.chat : null;
  const observingAgents = surface === 'agents';
  const { inventory, goal, target, scope, before, hasSnapshot, page, nextHistory, workers, feedback, refresh, refreshVersion }
    = useDashboardData(conversation, history, observingAgents);
  const conversationVisible = target !== null;
  const agent = describeAgent(inventory, workers.workers, selection.agent);
  const task = agent.kind === 'worker' ? agent.tasks.find(({ id }) => id === selection.task)?.id ?? agent.tasks[0]?.id ?? null : null;
  if (observingAgents && (selection.agent !== agent.id || selection.task !== task)) setSelection({ agent: agent.id, task });
  const activity = useAgentLog(agentLogSubject(agent, task), observingAgents && hasSnapshot, workers.availability, refreshVersion);
  const composer = useComposer(scope, target, goal?.id,
    page !== null && !page.incomplete && !feedback.retry,
    (sentScope) => {
      setHistory((current) => current?.scope === sentScope ? null : current);
      refresh();
    });

  useLayoutEffect(() => {
    const focus = nextFocus.current;
    if (focus === null) return;
    if (focus === 'heading' || !focusListItem(boardRows.current, focus.goalId, false)) {
      const destination = surface === 'board' && target === null ? boardHeading.current : heading.current;
      destination?.focus({ preventScroll: true });
    }
    nextFocus.current = null;
  }, [view, surface, target]);

  function navigate(next: View, focus: 'heading' | { goalId: string } = 'heading') {
    nextFocus.current = focus;
    setHistory(null);
    setView(next);
    refresh();
  }

  function openGoal(selectedGoal: Goal) {
    if (surface !== 'board' || !inventory.goals.some(({ id }) => id === selectedGoal.id)) return;
    navigate({ surface: 'board', chat: { goalId: selectedGoal.id, recipient: 'manager' } });
  }

  function changeGoalTarget(recipient: GoalChat['recipient']) {
    if (view.surface !== 'board' || view.chat === null || view.chat.recipient === recipient) return;
    navigate({ surface: 'board', chat: { goalId: view.chat.goalId, recipient } });
  }

  const conversationName = target === null || target === DIRECTOR ? 'Director'
    : inventory.managers.find(({ id }) => id === target)?.name ?? 'Manager';
  const workerUnavailable = observingAgents && workers.availability === 'unavailable' && !feedback.retry;
  const connection = observingAgents && activity.error !== undefined
    ? { message: activity.error, retry: true }
    : workerUnavailable ? { message: 'Worker の状態を取得できません。', retry: true } : feedback;

  return (
    <>
      <header className="toolbar">
        <button className="home" type="button" aria-label="Directorとの会話"
          aria-current={surface === 'conversation' && target === DIRECTOR ? 'page' : undefined}
          onClick={() => navigate({ surface: 'conversation', target: DIRECTOR })}>
          <picture>
            <source media="(prefers-color-scheme: dark)" srcSet="/takt-logo.svg" />
            <img src="/director/logo-light.svg" alt="TAKT" />
          </picture>
        </button>
        <nav aria-label="画面の切り替え">
          <button type="button" aria-current={surface === 'board' ? 'page' : undefined}
            onClick={() => navigate({ surface: 'board', chat: null })}>進行ボード</button>
          <button type="button" aria-current={surface === 'agents' ? 'page' : undefined}
            onClick={() => navigate({ surface: 'agents' })}>エージェント</button>
        </nav>
        <button className="inbox-button" type="button" aria-current={surface === 'inbox' ? 'page' : undefined}
          onClick={() => navigate({ surface: 'inbox' })}>
          問い合わせ <span id="inquiry-count" hidden={inventory.inquiries.length === 0}>{inventory.inquiries.length}</span>
        </button>
      </header>

      <main id="surface" data-view={surface}>
        <div className="feedback" hidden={connection.message === ''}>
          <p role="status">{connection.message}</p>
          {connection.retry && <button type="button" onClick={refresh}>再試行</button>}
        </div>
        <ProgressBoard inventory={inventory} visible={surface === 'board'} selectedGoal={goal?.id} onGoal={openGoal}
          boardRef={boardRegion} rowsRef={boardRows} headingRef={boardHeading} />
        <Conversation name={conversationName} target={target ?? DIRECTOR} scope={scope} goal={goal} isDirector={target === DIRECTOR}
          visible={conversationVisible} headingRef={conversationVisible ? heading : null} page={page} before={before}
          nextHistory={nextHistory} composer={composer} boardRef={surface === 'board' ? boardRegion : null}
          onFocusedShow={() => { if (nextFocus.current === null) heading.current?.focus({ preventScroll: true }); }}
          onFocusedHide={() => {
            if (view.surface === 'board' && view.chat !== null) boardHeading.current?.focus({ preventScroll: true });
          }}
          onManager={() => changeGoalTarget('manager')} onDirector={() => changeGoalTarget('director')}
          onClose={() => { if (goal !== null) navigate({ surface: 'board', chat: null }, { goalId: goal.id }); }} onHistory={(cursor) => {
            if (scope !== null) setHistory(cursor === null ? null : { scope, cursor });
          }} refresh={refresh} />
        <Inquiries inquiries={inventory.inquiries} visible={surface === 'inbox'} headingRef={surface === 'inbox' ? heading : null} refresh={refresh} />
        {observingAgents && <Agents inventory={inventory} workers={workers.workers} agent={agent} task={task} log={activity.log}
          headingRef={heading} onAgent={(agent) => setSelection({ agent, task: null })}
          onTask={(task) => setSelection({ agent: agent.id, task })}
          onChat={(target) => navigate({ surface: 'conversation', target })} />}
      </main>
    </>
  );
}
