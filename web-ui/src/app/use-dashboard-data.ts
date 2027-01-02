import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { getDirectorState, getDirectorWorkers, getSession } from '../../public/api.js';
import type { BoardProposal, DashboardState, Goal, Inventory, PreparedNotice, Worker } from '../../../src/features/web-ui/director-api.js';
import type { WorkerAvailability } from '../features/agents/use-agent-log.js';
import { useProposalOperations } from '../features/proposals/use-proposals.js';
import { DIRECTOR } from '../shared/director-target.js';
import { pollWhileVisible } from '../shared/poll-while-visible.js';

type Feedback = { message: string; retry: boolean; conversationUnavailable?: true };
type DashboardFeedback = { version: number; feedback: Feedback; inboxFailure?: { key: string; version: number; message: string; route: 'state' | 'inventory-fallback' } };
type DashboardReadResult = { kind: 'state'; data: DashboardState; feedback: Feedback }
  | { kind: 'inbox-failure'; feedback: Feedback; message: string };
type WorkerSnapshot = { workers: readonly Worker[]; availability: WorkerAvailability; version: number };
export type GoalChat = { goalId: string; recipient: 'manager' | 'director'; detached?: true };
export type BoardReadStatus = 'loading' | 'current' | 'unavailable';
const EMPTY_INVENTORY: Inventory = { managers: [], goals: [], inquiries: [], running: false, incomplete: false };
const EMPTY_PROPOSALS: readonly BoardProposal[] = [];
const EMPTY_NOTICES: readonly PreparedNotice[] = [];
const EMPTY_WORKERS: WorkerSnapshot = { workers: [], availability: 'loading', version: -1 };
const LOADING: Feedback = { message: '読み込み中', retry: false };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readDashboard(target: string | null, signal: AbortSignal, board: boolean, goals: boolean,
  readManagerGoal: () => string | undefined, onConversationUnavailable: (feedback: Feedback) => void
): Promise<DashboardReadResult> {
  let data: DashboardState;
  try {
    data = await getDirectorState(target, null, signal, board, goals);
  } catch (error) {
    if (target === null || target === DIRECTOR || signal.aborted || !(error instanceof Error) || !('status' in error)
      || (error.status !== 404 && error.status !== 409)) throw error;
    const directManager = !board;
    const feedback: Feedback = { message: error.message, retry: true, conversationUnavailable: directManager ? true : undefined };
    if (directManager) onConversationUnavailable(feedback);
    try {
      // An outdated Manager target can fail before the state includes the new assignment and inquiries.
      data = await getDirectorState(null, null, signal, board, goals);
    } catch (inventoryError) {
      if (!directManager) throw inventoryError;
      return { kind: 'inbox-failure', feedback, message: `Inboxを更新できませんでした（${errorMessage(inventoryError)}）。` };
    }
    const managerGoal = readManagerGoal();
    if (directManager || data.inventory.goals.some(({ id, managerId }) => id === managerGoal && managerId === target)) {
      return { kind: 'state', data, feedback };
    }
  }
  return { kind: 'state', data, feedback: {
    message: data.inventory.incomplete || data.conversation?.incomplete ? '一部のデータを読み込めませんでした。' : '', retry: false,
  } };
}

export function useDashboardData(conversation: { target: string } | GoalChat | null,
  observingAgents: boolean, observingBoard: boolean, observingGoals: boolean) {
  const [snapshot, setSnapshot] = useState<{ key: string; target: string | null; data: DashboardState } | null>(null);
  const [responseFeedback, setFeedback] = useState<DashboardFeedback>({ version: -1, feedback: LOADING });
  const feedback = responseFeedback.feedback;
  const [workers, setWorkers] = useState<WorkerSnapshot>(EMPTY_WORKERS);
  const [version, refresh] = useReducer((current: number) => current + 1, 0);
  const webOperationIds = snapshot?.data.webOperationIds === true;
  const operations = useProposalOperations(refresh, webOperationIds, feedback.retry ? undefined : snapshot?.data.managerProposals);
  const includeGoals = observingGoals || operations.needsManagerProposals;
  const initialized = useRef(false);
  const inventory = snapshot?.data.inventory ?? EMPTY_INVENTORY;
  const goalChat = conversation !== null && 'goalId' in conversation ? conversation : null;
  const currentGoal = goalChat === null ? undefined : inventory.goals.find(({ id }) => id === goalChat.goalId);
  const [lastGoal, setLastGoal] = useState<Goal>();
  const goalMissing = currentGoal === undefined && goalChat !== null && inventory.incomplete;
  const observedGoal = currentGoal ?? (goalMissing && goalChat.goalId === lastGoal?.id ? lastGoal : undefined);
  if (observedGoal !== lastGoal) setLastGoal(observedGoal);
  const goal = observedGoal ?? null;
  const target = conversation === null ? null : 'target' in conversation ? conversation.target
    : goal === null ? null : conversation.recipient === 'director' ? DIRECTOR : goal.managerId;
  const scope = target === null ? null : JSON.stringify([target, goal?.id]);
  const managerGoal = goalChat?.recipient === 'manager' ? goal?.id : undefined;
  const managerGoalRef = useRef(managerGoal);
  const requestKey = JSON.stringify([target]);
  const { inboxFailure } = responseFeedback;
  const inboxError = inboxFailure?.key === requestKey && inboxFailure.version === version ? inboxFailure.message : undefined;

  useLayoutEffect(() => {
    managerGoalRef.current = managerGoal;
  }, [managerGoal]);

  useEffect(() => pollWhileVisible(async (signal) => {
    try {
      if (!initialized.current) {
        await getSession(signal);
        if (signal.aborted) return;
        initialized.current = true;
      }
      const result = await readDashboard(target, signal, observingBoard, includeGoals, () => managerGoalRef.current, (feedback) => {
        setFeedback((current) => ({ ...current, version, feedback }));
      });
      if (signal.aborted) return;
      if (result.kind === 'inbox-failure') {
        setFeedback({
          version,
          feedback: result.feedback,
          inboxFailure: { key: requestKey, version, message: result.message, route: 'inventory-fallback' },
        });
        return;
      }
      const { data, feedback } = result;
      setSnapshot((current) => {
        const unavailableManager = feedback.conversationUnavailable && current?.target === target;
        const incompleteBoard = observingBoard && data.inventory.incomplete && data.conversation === undefined && current?.key === requestKey;
        const preparedNotices = data.preparedNotices ?? current?.data.preparedNotices;
        if (current !== null && (unavailableManager || incompleteBoard)) {
          return { ...current, data: { ...data, preparedNotices, conversation: current.data.conversation } };
        }
        const previous = current?.key === requestKey ? current.data.conversation : undefined;
        const page = data.conversation;
        const conversation = previous !== undefined && page?.historyStatus !== undefined
          && (page.clearedThrough ?? 0) <= (previous.clearedThrough ?? 0)
          ? { ...page, messages: previous.messages, next: previous.next, clearedThrough: previous.clearedThrough }
          : page;
        return { key: requestKey, target, data: { ...data, preparedNotices, conversation } };
      });
      setFeedback({ version, feedback });
    } catch (error) {
      if (!signal.aborted) {
        const message = errorMessage(error);
        setFeedback({ version, feedback: { message, retry: true },
          inboxFailure: { key: requestKey, version, message: `Inboxを更新できませんでした（${message}）。`, route: 'state' } });
        if (observingAgents) setWorkers((current) => ({ ...current, version, availability: 'unavailable' }));
      }
      return;
    }
    if (!observingAgents) return;
    try {
      const result = await getDirectorWorkers(signal);
      if (!signal.aborted) setWorkers({ workers: result.workers, version, availability: result.availability ?? 'available' });
    } catch {
      if (signal.aborted) return;
      setWorkers((current) => ({ ...current, version, availability: 'unavailable' }));
    }
  }), [target, requestKey, observingAgents, observingBoard, includeGoals, version]);

  const boardReadStatus: BoardReadStatus = responseFeedback.version !== version ? 'loading'
    : feedback.retry ? 'unavailable' : 'current';
  const page = snapshot?.key === requestKey ? snapshot.data.conversation ?? null : null;
  return {
    inventory, goal, goalMissing, target, scope, hasSnapshot: snapshot !== null,
    managerProposals: snapshot?.data.managerProposals,
    boardProposals: snapshot?.data.boardProposals ?? EMPTY_PROPOSALS,
    webOperationIds, operations,
    goalExecutionAvailable: snapshot?.data.goalExecutionUnavailable !== true,
    goalDeletionAvailable: snapshot?.data.directorGoalDeletion === true,
    preparedNotices: snapshot?.data.preparedNotices ?? EMPTY_NOTICES,
    preparedNoticesReady: snapshot?.data.preparedNotices !== undefined,
    boardReadStatus,
    page: feedback.retry && page !== null ? { ...page, running: false } : page,
    workers: workers.version === version ? workers : { ...workers, availability: 'loading' as const },
    feedback: inboxError !== undefined && inboxFailure?.route === 'inventory-fallback'
      ? { ...feedback, message: `${feedback.message} ${inboxError}` } : feedback,
    inboxError,
    refresh,
    refreshVersion: version,
  };
}
