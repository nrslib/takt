import { useEffect, useReducer, useRef, useState } from 'react';
import { getDirectorLog, getDirectorState, getDirectorWorkers, getSession } from '../public/api.js';
import type { AgentLog, DashboardState, HistoryCursor, Inventory, LogSubject, Worker } from '../../src/features/web-ui/director-api.js';
import { DIRECTOR, type DisplayLog } from './agents.js';
import { REFRESH_INTERVAL_MS } from './operations.js';

type Feedback = { message: string; retry: boolean };
type WorkerSnapshot = { workers: readonly Worker[]; unavailable: boolean };
export type GoalChat = { goalId: string; recipient: 'manager' | 'director' };
export type ScopedCursor = { scope: string; cursor: HistoryCursor };
const EMPTY_INVENTORY: Inventory = { managers: [], goals: [], inquiries: [], running: false, incomplete: false };
const EMPTY_WORKERS: WorkerSnapshot = { workers: [], unavailable: false };
const LOADING: Feedback = { message: '読み込み中', retry: false };

function pollWhileVisible(read: (signal: AbortSignal) => Promise<void>): () => void {
  let timer: number | undefined;
  let active: AbortController | undefined;

  function cancel() {
    window.clearTimeout(timer);
    active?.abort();
  }

  async function load() {
    cancel();
    if (document.visibilityState === 'hidden') return;
    active = new AbortController();
    const { signal } = active;
    try {
      await read(signal);
    } finally {
      if (!signal.aborted) timer = window.setTimeout(() => void load(), REFRESH_INTERVAL_MS);
    }
  }

  function onVisibility() {
    if (document.visibilityState === 'hidden') cancel();
    else void load();
  }

  function onShow(event: PageTransitionEvent) {
    if (event.persisted) void load();
  }

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', cancel);
  window.addEventListener('pageshow', onShow);
  void load();
  return () => {
    cancel();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', cancel);
    window.removeEventListener('pageshow', onShow);
  };
}

async function readDashboard(target: string | null, before: HistoryCursor | null, managerGoal: string | undefined,
  signal: AbortSignal): Promise<{ data: DashboardState; feedback: Feedback }> {
  let data: DashboardState;
  try {
    data = await getDirectorState(target, before, signal);
  } catch (error) {
    if (managerGoal === undefined || signal.aborted || !(error instanceof Error) || !('status' in error)
      || (error.status !== 404 && error.status !== 409)) throw error;
    // An outdated Manager target can fail before the state response includes the new assignment.
    data = await getDirectorState(null, null, signal);
    if (data.inventory.goals.some(({ id, managerId }) => id === managerGoal && managerId === target)) {
      return { data, feedback: { message: error.message, retry: true } };
    }
  }
  return { data, feedback: {
    message: data.inventory.incomplete || data.conversation?.incomplete ? '一部のデータを読み込めませんでした。' : '', retry: false,
  } };
}

export function useDashboardData(conversation: { target: string } | GoalChat | null, history: ScopedCursor | null, observingAgents: boolean) {
  const [snapshot, setSnapshot] = useState<{ key: string; scope: string | null; data: DashboardState } | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(LOADING);
  const [workers, setWorkers] = useState<WorkerSnapshot>(EMPTY_WORKERS);
  const [version, refresh] = useReducer((current: number) => current + 1, 0);
  const initialized = useRef(false);
  const inventory = snapshot?.data.inventory ?? EMPTY_INVENTORY;
  const goalChat = conversation !== null && 'goalId' in conversation ? conversation : null;
  const goal = goalChat === null ? null : inventory.goals.find(({ id }) => id === goalChat.goalId) ?? null;
  const target = conversation === null ? null : 'target' in conversation ? conversation.target
    : goal === null ? null : conversation.recipient === 'director' ? DIRECTOR : goal.managerId;
  const scope = target === null ? null : JSON.stringify([target, goal?.id]);
  const before = history?.scope === scope ? history.cursor : null;
  const managerGoal = goalChat?.recipient === 'manager' ? goal?.id : undefined;
  const requestKey = JSON.stringify([scope, before]);

  useEffect(() => pollWhileVisible(async (signal) => {
    try {
      if (!initialized.current) {
        await getSession(signal);
        if (signal.aborted) return;
        initialized.current = true;
      }
      const result = await readDashboard(target, before, managerGoal, signal);
      if (signal.aborted) return;
      setSnapshot({ key: requestKey, scope, data: result.data });
      setFeedback(result.feedback);
      if (observingAgents) {
        const result = await getDirectorWorkers(signal);
        if (!signal.aborted) setWorkers({ workers: result.workers, unavailable: false });
      }
    } catch (error) {
      if (!signal.aborted) {
        setFeedback({ message: error instanceof Error ? error.message : String(error), retry: true });
        if (observingAgents) setWorkers((current) => ({ workers: current.workers, unavailable: true }));
      }
    }
  }), [target, scope, before, managerGoal, requestKey, observingAgents, version]);

  return {
    inventory, goal, target, scope, before,
    page: snapshot?.key === requestKey ? snapshot.data.conversation ?? null : null,
    nextHistory: snapshot?.scope === scope ? snapshot.data.conversation?.next ?? null : null,
    workers,
    feedback,
    refresh,
    refreshVersion: version,
  };
}

export function useAgentLog(subject: LogSubject | null, observing: boolean, snapshot: WorkerSnapshot, refreshVersion: number): {
  log: DisplayLog;
  error?: string;
} {
  const [loaded, setLoaded] = useState<{ key: string; log: AgentLog; error?: string } | null>(null);
  const agent = subject !== null && 'agent' in subject ? subject.agent : undefined;
  const task = subject !== null && 'task' in subject ? subject.task : undefined;
  const key = JSON.stringify([agent, task]);
  const ready = snapshot !== EMPTY_WORKERS && !snapshot.unavailable;
  useEffect(() => {
    const lookup = agent !== undefined ? { agent } : task !== undefined ? { task } : null;
    if (!observing || !ready || lookup === null) {
      setLoaded(null);
      return;
    }
    return pollWhileVisible(async (signal) => {
      try {
        const log = await getDirectorLog(lookup, signal);
        if (!signal.aborted) setLoaded({ key, log });
      } catch (error) {
        if (!signal.aborted) {
          setLoaded({ key, log: { status: 'unavailable' }, error: error instanceof Error ? error.message : String(error) });
        }
      }
    });
  }, [agent, task, key, observing, ready, refreshVersion]);

  if (snapshot.unavailable) return { log: { status: 'unavailable' } };
  if (subject === null) return { log: { status: 'unassigned' } };
  return loaded?.key === key ? loaded : { log: { status: 'loading' } };
}
