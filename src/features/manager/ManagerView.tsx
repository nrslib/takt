import { displayedConversationMessage } from '../../shared/conversations/message-attachment.js';
import { useProposalDiscussion } from './useProposalDiscussion.js';
import { useManagerImages } from './useManagerImages.js';
import { basename } from 'node:path';
import { Box, Text, useStdout } from 'ink';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import { useManagerAbortConfirmation, type ManagerGoalConfirmationTarget } from './useManagerAbortConfirmation.js';
import { useManagerQuestionAnswer, type SaveManagerAnswer } from './useManagerQuestionAnswer.js';
import { includesPendingQuestion, isPendingHumanQuestion, questionDiscussionMessage, questionProject, type PendingQuestion } from './inquiryAnswer.js';
import { useManagerSummaryApproval } from './useManagerSummaryApproval.js';
import { useManagerInput } from './useManagerInput.js';
import { ManagerAnswerDialog } from './ManagerAnswerDialog.js';
import { ManagerAbortDialog } from './ManagerAbortDialog.js';
import { ManagerSummaryDialog, summaryDialogRows } from './ManagerSummaryDialog.js';
import { formatPendingSummary } from './summaryDisplay.js';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import { ManagerSelectionDialog } from './ManagerSelectionDialog.js';
import { goalDeletionTargetKey, useGoalDeletionBatch } from './useGoalDeletionBatch.js';
import { GoalDeletionBatchDialog } from './GoalDeletionBatchDialog.js';
import { ManagerEpicDialog, formatManagerEpicDetail } from './ManagerEpicDialog.js';
import { layoutQuestionBody } from './questionBodyLayout.js';
import { useManagerEpics } from './useManagerEpics.js';
import { isGoalSelectionCandidate, useManagerSelection, type GoalOperation, type ManagerSelectedTarget, type ManagerSelectionCommand } from './useManagerSelection.js';
import { formatGoalName } from './goalDisplay.js';
import type { ManagerExecutionContext } from './startupResolution.js';
import type { ConversationClientSnapshot, ConversationIpcClient } from './conversationIpcClient.js';
import type { ConversationCommand, ConversationState, OperationResult } from './conversationPort.js';
import { CLEAR_COMMAND, MAKE_GOAL_COMMAND, MAKE_GOALS_COMMAND } from './conversationCommands.js';
import { makeGoalRequest, parseGoalProposalRequest } from './goalProposalRequest.js';
import type { ConversationActivity } from '../../shared/types/conversation-activity.js';
import { MAX_VISIBLE_ROWS, PromptInput } from '../tui/PromptInput.js';
import { layoutPromptRows } from '../tui/promptLayout.js';
import { resolveSlashCompletions } from '../tui/slashCompletion.js';
import { useConversationSkillCompletion } from '../tui/useConversationSkillCompletion.js';
import { prepareSkillSubmission } from '../tui/skillSubmission.js';
import { TranscriptView, type TranscriptEntry } from '../tui/TranscriptEntryView.js';
import { StatusLine } from '../tui/StatusLine.js';
import { layoutShortcutHints, ShortcutHints } from '../tui/ShortcutHints.js';
import { applyEditorKey, createEditorState, rememberEditorText, type EditorState } from '../tui/editorState.js';
import { FALLBACK_USER_MESSAGE_COLORS } from '../tui/terminalColors.js';
import { toDisplayText, toSingleLineText } from '../tui/displayText.js';
import { getErrorMessage } from '../../shared/utils/index.js';
import { getLabel } from '../../shared/i18n/index.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { measureWidth } from '../../shared/utils/grapheme.js';
import { conversationActivityLabel, formatElapsedTime, truncateStatusText } from '../tui/statusText.js';
import { ToolActivityView } from '../tui/ToolActivityView.js';
import { MAX_QUEUE_ROWS, QueueView } from '../tui/QueueView.js';
import { useConversationToolHistory } from './useConversationToolHistory.js';
import type { ToolActivityEntry } from '../../shared/tool-activity/types.js';
import { formatUnconfirmedIssue } from './registrationIssueOutcome.js';

const MANAGER_COMMANDS = [{ command: MAKE_GOAL_COMMAND, labelKey: 'manager.makeGoalDescription' },
  { command: MAKE_GOALS_COMMAND, labelKey: 'manager.makeGoalsDescription' },
  { command: '/verify', labelKey: 'interactive.commands.verify' }, { command: CLEAR_COMMAND, labelKey: 'manager.clearDescription' }];
const MIN_STATUS_HEADING_WIDTH = 12;
/** 画面とスクロールバックを消し、カーソルを左上へ戻す。 */
const CLEAR_TERMINAL = '\x1b[2J\x1b[3J\x1b[H';

const DEFAULT_MANAGER_REFRESH_INTERVAL_MS = 500;

type ProposalCommand = 'approve_summary' | 'verify_summary_quint' | 'dismiss_summary';

export function ManagerView({ cwd, lang, client, initialDiagnostics, onExit, assignment, refreshIntervalMs = DEFAULT_MANAGER_REFRESH_INTERVAL_MS }: {
  assignment: ManagerExecutionContext['assignment'];
  cwd: string; lang: 'en' | 'ja';
  client: Pick<ConversationIpcClient, 'getSnapshot' | 'subscribe' | 'onOutput' | 'submit' | 'refresh' | 'close' | 'prepareImage' | 'getImageDirectory'>;
  onExit: () => void; initialDiagnostics: readonly string[];
  /** 接続中の定期 refresh の間隔（ミリ秒）。設定 manager.refresh_interval_ms と環境変数 TAKT_MANAGER_REFRESH_INTERVAL_MS で変更できる。操作直後の refresh は待たずに即時に行う。 */
  refreshIntervalMs?: number;
}): ReactElement {
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const latest = useRef(snapshot);
  latest.current = snapshot;
  const editorRef = useRef(createEditorState(''));
  const currentInputHandlers = useRef<{ pasteText(text: string): void; handleInput(input: string, key: import('ink').Key): void } | null>(null);
  const [editor, setEditor] = useState(editorRef.current);
  const answerEditorRef = useRef(createEditorState(''));
  const [answerEditor, setAnswerEditor] = useState(answerEditorRef.current);
  const discussionEditorRef = useRef(createEditorState(''));
  const [discussionEditor, setDiscussionEditor] = useState(discussionEditorRef.current);
  const [entries, setEntries] = useState<TranscriptEntry[]>(() => initialDiagnostics.map((content) => ({ role: 'system', content: toDisplayText(content) })));
  const [transcriptGeneration, setTranscriptGeneration] = useState(0);
  const [approve, setApprove] = useState(false);
  const [proposalMenuOpen, setProposalMenuOpen] = useState(false);
  const explicitProposal = useRef<{ conversationId: string; proposalId: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [activity, setActivity] = useState<{ operationId: string; generation: number; value: ConversationActivity } | null>(null);
  const submitting = useRef(0);
  const messageQueue = useRef(Promise.resolve());
  const [summarizing, setSummarizing] = useState(false);
  const summaryOperation = useRef<string | null>(null);
  const clearOperation = useRef<string | null>(null);
  const active = useRef(false);
  const proposalOperation = useRef<{ kind: ProposalCommand; conversationId: string; operationId: string | null; acceptedSequence?: number } | null>(null);
  const selected = useRef(false);
  const mounted = useRef(true);
  const exiting = useRef(false);
  const clientClosedOnExit = useRef<typeof client | null>(null);
  const displayed = useRef(new Set<string>());
  const displayedMessages = useRef(new Set<string>());
  const displayedResults = useRef(new Set<string>());
  const handledResults = useRef(new Set<string>());
  const displayedSummaries = useRef(new Set<string>());
  const interruptedTurn = useRef<{ operationId: string; generation?: number } | null>(null);
  const clock = useRef<{ operationId: string; generation?: number; startedAt: number } | null>(null);
  const [, tick] = useState(0);
  const lastError = useRef<string | null>(null);
  const pendingAnswers = useRef(new Map<string, { text: string; questionId: string }>());
  const savingAnswer = useRef<{ operationId: string | null } | null>(null);
  const goalOperations = useRef(new Map<string, { kind: GoalOperation; goal: ManagerGoalConfirmationTarget['goal'] }>());
  const { stdout, write } = useStdout();
  const [columns, setColumns] = useState(() => stdout.columns);
  const [rows, setRows] = useState(() => stdout.rows);
  useEffect(() => {
    const handleResize = (): void => { setColumns(stdout.columns); setRows(stdout.rows); };
    stdout.on('resize', handleResize);
    return () => { stdout.off('resize', handleResize); };
  }, [stdout]);
  const contentWidth = Math.max(1, (columns ?? 80) - 6);
  const bodyWidth = Math.max(1, (columns ?? 80) - 4);
  const ja = lang === 'ja';
  const isRegistering = (current = client.getSnapshot()): boolean => {
    const proposal = proposalOperation.current;
    return current.state?.running?.kind === 'verify_summary_quint' || proposal !== null &&
      (current.connection !== 'connected' || current.readStatus !== 'complete' || current.state?.conversationId === proposal.conversationId);
  };
  const resetChoice = (): void => { selected.current = false; setApprove(false); };
  const abortConfirmation = useManagerAbortConfirmation({ selected, setApprove, resetChoice });
  const { abortTarget, setAbortTarget } = abortConfirmation;
  const questionAnswer = useManagerQuestionAnswer(bodyWidth, lang);
  const { answerTarget, clearAnswer, beginAnswer, discussion, finishDiscussion } = questionAnswer;
  const selection = useManagerSelection();
  const state = snapshot.state;
  const busy = sending || state?.running != null || (state?.queuedMessageCount ?? 0) > 0;
  const running = state?.running;
  const tools = useConversationToolHistory(client, running, lang, columns ?? 80);
  if (running == null) clock.current = null;
  else if (clock.current?.operationId !== running.operationId || clock.current?.generation !== running.generation) {
    clock.current = { operationId: running.operationId, generation: running.generation, startedAt: running.startedAt ?? Date.now() };
  }
  useEffect(() => {
    if (running == null) return;
    const timer = setInterval(() => tick((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [running?.operationId, running?.generation]);
  const currentActivity = snapshot.connection === 'connected' && running?.operationId === activity?.operationId
    && running?.generation === activity?.generation ? activity?.value : undefined;
  const activityLabel = conversationActivityLabel(currentActivity, lang);
  useEffect(() => {
    setActivity((current) => snapshot.connection === 'connected' && current?.operationId === running?.operationId
      && current?.generation === running?.generation ? current : null);
  }, [running?.operationId, running?.generation, snapshot.connection]);
  active.current = busy;
  const canApprove = (): boolean => {
    const current = client.getSnapshot();
    return current.connection === 'connected' && current.readStatus === 'complete';
  };
  const appendDisplayText = (content: string, role: TranscriptEntry['role']): void => {
    if (mounted.current) setEntries((previous) => [...previous, { role, content: toDisplayText(content) }]);
  };
  const append = (content: string, role: TranscriptEntry['role'] = 'system'): void => {
    appendDisplayText(sanitizeSensitiveText(content), role);
  };
  const appendSummary = (current: ConversationState | null, afterClear = false): void => {
    if (current === null) return;
    for (const proposal of current.proposals) {
      const key = `${current.conversationId}:${proposal.proposalId}:${proposal.revision}`;
      if (!afterClear && displayedSummaries.current.has(key)) continue;
      displayedSummaries.current.add(key);
      append(formatPendingSummary(proposal, lang), 'assistant');
    }
  };
  const appendUserMessage = (message: { operationId: string; message: string }): void => {
    if (displayedMessages.current.has(message.operationId)) return;
    displayedMessages.current.add(message.operationId);
    if (message.message !== '') append(displayedConversationMessage(message.message).text, 'user');
  };
  const appendTool = (entry: ToolActivityEntry): void => {
    const content = tools.transcript(entry);
    if (mounted.current && content !== undefined) setEntries((previous) => [...previous, { role: 'tool', content: toDisplayText(content) }]);
  };
  const send = async (command: ConversationCommand, onAccepted?: (id: string, acceptedSequence?: number) => void): Promise<string | null> => {
    submitting.current++;
    setSending(true);
    try {
      const result = await client.submit(command, onAccepted);
      // A queued message waits in the queue area above the input, not in the log:
      // a line here would land in the middle of the turn that is still running.
      if (result.kind === 'accepted') return result.operationId;
      if (command.kind === 'message' && command.display !== false) append(command.text, 'user');
      append(result.kind === 'error' ? result.message : getLabel('manager.conversation.busy', lang));
      if (result.kind === 'error') void client.refresh().catch((error: unknown) => append(getErrorMessage(error)));
      return null;
    } catch (error) {
      // Acceptance may have succeeded before the connection failed. The next
      // snapshot supplies its operationId; an anonymous local echo would duplicate it.
      append(getErrorMessage(error)); return null;
    }
    finally { submitting.current--; if (mounted.current) setSending(submitting.current > 0); }
  };
  const proposalDiscussion = useProposalDiscussion();
  const summaryApproval = useManagerSummaryApproval({
    dismissSummary: (proposal) => submitProposal({ kind: 'dismiss_summary' }, proposal),
    discussProposal: proposalDiscussion.select,
    onClose: () => { explicitProposal.current = null; },
  });
  const { pending, setPending } = summaryApproval;
  const showPendingProposal = (proposal: PendingSummary | null, selectedConversationId?: string): void => {
    explicitProposal.current = proposal === null || selectedConversationId === undefined ? null
      : { conversationId: selectedConversationId, proposalId: proposal.proposalId };
    proposalDiscussion.detach();
    setPending(proposal);
    setProposalMenuOpen(proposal !== null);
    summaryApproval.reset();
  };
  const edit = (next: EditorState): void => { editorRef.current = next; setEditor(next); };
  const editAnswer = (next: EditorState): void => { answerEditorRef.current = next; setAnswerEditor(next); };
  const editDiscussion = (next: EditorState): void => { discussionEditorRef.current = next; setDiscussionEditor(next); };
  const currentAssignment = snapshot.items.find((item) => item.kind === 'assignment')?.assignment ?? assignment;
  if (currentAssignment.kind === 'daemon') throw new Error('Manager view received a director assignment');
  const epicItems = snapshot.items.flatMap((item) => item.kind === 'epic' ? [item] : []);
  const epics = useManagerEpics(epicItems);
  const epicsOpen = epics.navigation !== null;
  const epicDetailLines = epics.navigation?.kind !== 'detail' || epics.selected === undefined
    ? [] : formatManagerEpicDetail(epics.selected, lang, bodyWidth);
  const goalDeletion = useGoalDeletionBatch(client, snapshot, lang, append, () => {
    void client.refresh().catch((error: unknown) => append(getErrorMessage(error)));
  });
  const goals = snapshot.items.flatMap((item) => item.kind === 'goal' ? [item.goal] : []).filter((goal) =>
    state === null || !goalDeletion.deleted.has(goalDeletionTargetKey({ managerId: state.conversationId, goal })));
  const questions: PendingQuestion[] = snapshot.items.flatMap((item): PendingQuestion[] => {
    if (item.kind !== 'inquiry' || !isPendingHumanQuestion(item.inquiry.question)) return [];
    const { target, question, objective } = item.inquiry;
    if (target.goalId === null) return [{ ...target, question }];
    if (objective === undefined) throw new Error('Missing inquiry objective');
    return [{ ...target, question, objective }];
  });
  const display = { questions, goals };
  useEffect(() => {
    if (snapshot.connection !== 'connected' || snapshot.readStatus === 'complete') savingAnswer.current = null;
  }, [snapshot.connection, snapshot.readStatus]);
  useEffect(() => {
    if (snapshot.connection !== 'connected' || snapshot.readStatus !== 'complete') return;
    if (answerTarget !== null && !includesPendingQuestion(questions, answerTarget.pending)) {
      clearAnswer(answerTarget.pending.question.id);
      editAnswer(createEditorState(''));
    }
    if (discussion !== null && !includesPendingQuestion(questions, discussion.pending)) {
      const draft = discussionEditorRef.current.text;
      finishDiscussion();
      editDiscussion(createEditorState(''));
      if (draft.trim() !== '') {
        edit(rememberEditorText(editorRef.current, draft));
        append(getLabel('manager.discussionDraftSaved', lang));
      } else append(getLabel('manager.discussionClosed', lang));
    }
  }, [snapshot.connection, snapshot.readStatus, snapshot.items, discussion]);
  useEffect(() => {
    const selected = state?.proposals.find(({ proposalId }) => proposalId === pending?.proposalId);
    if (explicitProposal.current?.conversationId !== state?.conversationId
      || explicitProposal.current?.proposalId !== selected?.proposalId) explicitProposal.current = null;
    setPending(selected ?? state?.proposals[0] ?? null);
    summaryApproval.reset();
    resetChoice();
  }, [state?.conversationId, state?.revision, state?.proposals[0]?.proposalId]);
  useEffect(() => {
    if (pending === null) setProposalMenuOpen(false);
  }, [pending]);
  useEffect(() => {
    appendSummary(state);
  }, [state?.conversationId, state?.proposals, lang]);
  useEffect(() => {
    if (snapshot.error !== null && snapshot.error !== lastError.current) append(snapshot.error);
    lastError.current = snapshot.error;
    for (const item of snapshot.items) {
      if (item.kind !== 'display_event' || displayed.current.has(item.event.id)) continue;
      displayed.current.add(item.event.id);
      append(item.event.message);
    }
    if (snapshot.readStatus === 'complete') selection.refresh(display);
  }, [snapshot.items, snapshot.readStatus, snapshot.error]);
  /** 結果を会話ログへ一度だけ積む。ライブの配送とスナップショットからの復元で同じ表示にする。 */
  const appendResult = (result: OperationResult, operationId: string, goal?: ManagerGoalConfirmationTarget['goal']): void => {
    if (goalDeletion.observeResult(operationId, result)) return;
    if (proposalOperation.current?.operationId === operationId) finishProposalOperation();
    if (displayedResults.current.has(operationId)) return;
    displayedResults.current.add(operationId);
    // 保存済みの結果がライブより先に届いても消すように、表示の入口で判定する。
    const cleared = clearOperation.current === operationId && result.kind === 'notice' && mounted.current;
    if (cleared) {
      // Static は書き出した行を端末に残し、何件目まで書いたかも覚えている。配列を空にするだけでは
      // 前の会話が画面に残り、続く通知も書かれないため、端末を消してから Static を作り直す。
      // 消去は新しい Static が書き出す前に済ませる必要があるので、描画後の Effect ではなくここで行う。
      if (stdout.isTTY) write(CLEAR_TERMINAL);
      setEntries([]);
      setTranscriptGeneration((generation) => generation + 1);
    }
    if (result.kind === 'goal_registered') {
      append(getLabel('manager.goalRegistered', lang, {
        name: formatGoalName(result.goal.objective, result.goal.title), id: result.goal.id, branch: result.goal.branch,
      }));
      if (result.goal.trackingIssue !== undefined) append(getLabel('manager.trackingIssue', lang, { url: result.goal.trackingIssue.url }));
      if (result.skippedTrackingIssue !== undefined) append(formatUnconfirmedIssue(result.skippedTrackingIssue, lang));
    } else {
      const message = goal !== undefined && result.kind === 'notice'
        ? formatGoalName(goal.objective, goal.title) + '\n' + result.message : result.message;
      append(message, result.kind === 'reply' ? 'assistant' : 'system');
    }
    if (cleared) appendSummary(client.getSnapshot().state, true);
    if (result.kind === 'error' && result.answerSaved) append(getLabel('manager.conversation.answer_saved', lang));
  };
  const showResult = (result: OperationResult, operationId: string): void => {
    if (goalDeletion.observeResult(operationId, result)) return;
    // 保存済みの結果がスナップショットから先に表示されていても、ライブの結果を受けた後処理は省かない。
    if (handledResults.current.has(operationId)) return;
    handledResults.current.add(operationId);
    const goalOperation = goalOperations.current.get(operationId);
    appendResult(result, operationId, goalOperation?.goal);
    goalOperations.current.delete(operationId);
    if (goalOperation?.kind === 'abort') {
      const retry = result.kind === 'error';
      if (retry) resetChoice();
      setAbortTarget(retry ? { goal: goalOperation.goal, retry: true, kind: 'abort' } : null);
    }
    if (summaryOperation.current === operationId) {
      if (result.kind === 'reply' && latest.current.state?.proposals[0] == null) append(getLabel('manager.goSummaryUnavailable', lang));
      summaryOperation.current = null;
      setSummarizing(false);
    }
    const answer = pendingAnswers.current.get(operationId);
    pendingAnswers.current.delete(operationId);
    if (savingAnswer.current?.operationId === operationId) savingAnswer.current = null;
    if ('answerSaved' in result && result.answerSaved && answer !== undefined) {
      if (clearAnswer(answer.questionId)) editAnswer(createEditorState(''));
      setEntries((previous) => [...previous, { role: 'user', content: toDisplayText(answer.text) }]);
    }
    void client.refresh().catch((error: unknown) => append(getErrorMessage(error)));
  };
  const finishProposalOperation = (): void => {
    const kind = proposalOperation.current?.kind;
    proposalOperation.current = null;
    if (kind === 'dismiss_summary') setPending(client.getSnapshot().state?.proposals[0] ?? null);
  };
  useEffect(() => {
    mounted.current = true;
    let observedRunning = client.getSnapshot().state?.running;
    const observeState = (): void => {
      const current = client.getSnapshot();
      if (current.state?.running?.kind === 'verify_summary_quint' && summaryApproval.isChoosingIssue()) {
        summaryApproval.closeIssueChoice();
      }
      if (current.connection === 'connected' && current.readStatus === 'complete') {
        if (current.state !== null && proposalOperation.current !== null
          && proposalOperation.current.conversationId !== current.state.conversationId) proposalOperation.current = null;
        for (const item of current.items) {
          if (item.kind === 'user_message') {
            if (!item.pending || current.state?.running?.operationId === item.operationId) appendUserMessage(item);
          } else if (item.kind === 'tool_history') {
            for (const entry of item.history.history.entries) appendTool(entry);
          } else if (item.kind === 'turn_result') {
            const proposal = proposalOperation.current;
            // /clear は同じ会話の人の操作を追い越さず、完了すると古い結果が履歴から省かれる。
            if (proposal?.acceptedSequence !== undefined && proposal.conversationId === current.state?.conversationId
              && item.acceptedSequence > proposal.acceptedSequence && item.result.kind === 'notice'
              && current.items.some((message) => message.kind === 'user_message' && message.operationId === item.operationId
                && message.message.trim() === CLEAR_COMMAND)) {
              finishProposalOperation();
            }
            appendResult(item.result, item.operationId);
          }
        }
      }
      const state = current.state;
      if (state?.interrupted && state.running === null && observedRunning != null) {
        interruptedTurn.current = { operationId: observedRunning.operationId, generation: observedRunning.generation };
      }
      observedRunning = state?.running;
    };
    observeState();
    const unsubscribeState = client.subscribe(observeState);
    const unsubscribe = client.onOutput((output) => {
      if (output.kind === 'user_message') {
        appendUserMessage(output);
      } else if (output.kind === 'tool_completed') {
        if (tools.liveReady()) appendTool(output.entry);
      } else if (output.kind === 'result') {
        setActivity((current) => current?.operationId === output.operationId ? null : current);
        const reopenedProposal = output.reopenProposal;
        const current = client.getSnapshot().state;
        if (reopenedProposal !== undefined && current !== null) {
          const proposal = current.proposals.find(({ proposalId, revision }) =>
            proposalId === reopenedProposal.proposalId && revision === reopenedProposal.revision);
          if (proposal !== undefined) {
            const selected = explicitProposal.current;
            const keepSelection = selected?.conversationId === current.conversationId && selected.proposalId === proposal.proposalId;
            showPendingProposal(proposal, keepSelection ? current.conversationId : undefined);
          }
        }
        showResult(output.result, output.operationId);
      } else if (output.kind === 'activity') {
        const current = client.getSnapshot();
        const running = current.state?.running;
        if (current.connection === 'connected' && running?.operationId === output.operationId && running.generation === output.generation) {
          setActivity({ operationId: output.operationId, generation: output.generation, value: output.activity });
        }
      } else if (output.kind === 'turn_text') {
        const current = client.getSnapshot();
        const running = current.state?.running;
        const interrupted = interruptedTurn.current;
        if (current.connection === 'connected'
          && !(interrupted?.operationId === output.operationId && interrupted.generation === output.generation)
          && (running == null || running.operationId === output.operationId && running.generation === output.generation)) {
          appendDisplayText(output.message, 'thinking');
        }
      } else if (output.kind === 'progress' || output.kind === 'reply' || output.kind === 'notice') {
        append(output.message, output.kind === 'reply' ? 'assistant' : 'system');
      }
    });
    const timer = setInterval(() => {
      if (latest.current.connection === 'connected' && latest.current.readStatus !== 'reading') {
        void client.refresh().catch((error: unknown) => append(getErrorMessage(error)));
      }
    }, refreshIntervalMs);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      unsubscribeState();
      unsubscribe();
      if (clientClosedOnExit.current !== client) client.close();
    };
  }, [client]);
  const submitProposal = async (decision: { kind: 'approve_summary'; createIssue: boolean } | { kind: 'verify_summary_quint' | 'dismiss_summary' },
    target: PendingSummary): Promise<void> => {
    const { kind } = decision;
    const current = client.getSnapshot();
    const selected = current.state?.proposals.find(({ proposalId }) => proposalId === target.proposalId);
    if (current.connection !== 'connected' || current.readStatus !== 'complete' || isRegistering(current)
      || selected?.revision !== target.revision || current.state === null) {
      if (kind === 'dismiss_summary') setPending(selected ?? null);
      return;
    }
    const { conversationId } = current.state;
    const proposal = { kind, conversationId, operationId: null };
    proposalOperation.current = proposal;
    resetChoice();
    summaryApproval.reset();
    const accepted = await send({ ...decision, proposalId: target.proposalId, revision: target.revision, conversationId }, (operationId, acceptedSequence) => {
      if (proposalOperation.current === proposal) proposalOperation.current = { ...proposal, operationId, acceptedSequence };
    });
    if (accepted === null && proposalOperation.current === proposal) finishProposalOperation();
  };
  const submit = (text: string): void => {
    const discussing = finishDiscussion();
    const inputRequest = discussing === null ? parseGoalProposalRequest(text, 'manager-tui') : undefined;
    const attachment = discussing === null && !['/verify', CLEAR_COMMAND].includes(text.trim()) ? proposalDiscussion.getTarget() : null;
    const selected = explicitProposal.current;
    const current = client.getSnapshot().state;
    const verificationReference = discussing === null && text.trim() === '/verify' && pending !== null
      && selected !== null && selected.proposalId === pending.proposalId && selected.conversationId === current?.conversationId
      && current.proposals.some(({ proposalId }) => proposalId === selected.proposalId)
      ? { proposalId: pending.proposalId, revision: pending.revision } : undefined;
    if (inputRequest !== undefined) setSummarizing(true);
    resetChoice();
    const sending = messageQueue.current.then(async () => {
      if (!mounted.current || exiting.current) return;
      const resolved = await images.resolve(text);
      const prepared = await prepareSkillSubmission(resolved.text, lang);
      if (!mounted.current || exiting.current) return;
      if (prepared.kind === 'error') { append(prepared.message); return; }
      const request = discussing === null ? parseGoalProposalRequest(resolved.textWithoutImages, 'manager-tui') : undefined;
      const command = request !== undefined
        ? makeGoalRequest(lang, 'manager', request, resolved.ids.length === 0 ? undefined : resolved.text)
        : { kind: 'message' as const,
        text: discussing === null ? prepared.text : questionDiscussionMessage(discussing, prepared.text, lang) };
      const reference = proposalDiscussion.take(attachment);
      const proposalReference = request?.mode === 'batch' ? undefined : verificationReference ?? reference;
      void send({ ...command, ...(proposalReference === undefined ? {} : { proposalReference }),
        ...(resolved.ids.length === 0 ? {} : { imageAttachmentIds: resolved.ids }) },
      (accepted) => {
        if (request !== undefined) summaryOperation.current = accepted;
        if (discussing === null && text.trim() === CLEAR_COMMAND) clearOperation.current = accepted;
      }).then((id) => { if (id === null && request !== undefined) setSummarizing(false); });
    });
    messageQueue.current = sending.catch((error: unknown) => {
      append(getErrorMessage(error));
      if (inputRequest !== undefined) setSummarizing(false);
    });
  };
  const changeGoal = async (kind: GoalOperation, target: ManagerGoalConfirmationTarget['goal'], confirmed = false, retry = false): Promise<void> => {
    const current = retry ? target : goals.find((goal) => goal.id === target.id && isGoalSelectionCandidate(kind, goal));
    if (current === undefined) {
      append(getLabel('manager.selectionChanged', lang));
      // 確認の途中で対象が消えたら、確認を閉じないと通常の入力に戻れない。
      if (confirmed) { setAbortTarget(null); resetChoice(); }
      return;
    }
    if ((kind === 'abort' || kind === 'delete') && !confirmed) { setAbortTarget({ goal: current, retry: false, kind }); return; }
    await send({ kind: `${kind}_goal`, goalId: current.id }, (id) => {
      goalOperations.current.set(id, { kind, goal: current });
      setAbortTarget(null);
    });
  };
  const selectTarget = (target: ManagerSelectedTarget): void => {
    if (target.kind === 'answer') {
      editAnswer(createEditorState(''));
      beginAnswer(target.target, target.onCancel);
    } else if (target.kind === 'delete_batch') {
      const managerId = client.getSnapshot().state?.conversationId;
      if (managerId !== undefined) goalDeletion.open(target.targets.map((goal) => ({ managerId, goal })));
    } else void changeGoal(target.kind, target.target);
  };
  const saveAnswer: SaveManagerAnswer = async (target, answer) => {
    if (savingAnswer.current) return;
    const saving: { operationId: string | null } = { operationId: null };
    savingAnswer.current = saving;
    const operationId = await send({ kind: 'answer_question', target: target.goalId === null
      ? { goalId: null, owner: target.owner } : { goalId: target.goalId, repositoryDirectory: target.repositoryDirectory },
      questionId: target.question.id, answer },
    (id) => {
      saving.operationId = id;
      let text = answer.text ?? '';
      if (answer.report !== undefined) {
        const choice = getLabel(`manager.answerChoices.${answer.report}`, lang);
        text = text.trim() === '' ? choice : `${choice}\n${text}`;
      }
      pendingAnswers.current.set(id, { text, questionId: target.question.id });
    });
    if (operationId === null && savingAnswer.current === saving) savingAnswer.current = null;
  };
  const openMenu = (kind: ManagerSelectionCommand): void => {
    if (kind === 'answer' && isRegistering()) return;
    summaryApproval.closeIssueChoice();
    epics.close();
    clearAnswer(); setAbortTarget(null); resetChoice();
    if (!selection.open(kind, display)) append(getLabel('manager.selectionEmpty.' + kind, lang));
    void client.refresh().catch((error: unknown) => append(getErrorMessage(error)));
  };
  const openEpics = (): void => {
    summaryApproval.closeIssueChoice();
    clearAnswer();
    if (!epicsOpen) setAbortTarget(null);
    resetChoice(); selection.close(); epics.open();
    void client.refresh().catch((error: unknown) => append(getErrorMessage(error)));
  };
  const questionInput = answerTarget !== null || discussion !== null;
  const visibleEditor = discussion !== null ? discussionEditor : answerTarget !== null ? answerEditor : editor;
  const conversationInput = !epicsOpen && answerTarget === null && selection.selection === null && abortTarget === null;
  const slashCompletion = useConversationSkillCompletion(visibleEditor.text, conversationInput,
    discussion === null ? resolveSlashCompletions(editor.text, lang, { formalSpec: true }, MANAGER_COMMANDS) : []);
  const resetCompletion = slashCompletion.reset;
  useEffect(() => { resetCompletion(); }, [discussion, resetCompletion]);
  const [imageNotice, setImageNotice] = useState<string | null>(null);
  const images = useManagerImages({ lang, client, connection: snapshot.connection, enabled: conversationInput && !exiting.current,
    insert: (text) => {
      if (discussion === null) edit(applyEditorKey(editorRef.current, { kind: 'insert', text }));
      else editDiscussion(applyEditorKey(discussionEditorRef.current, { kind: 'insert', text }));
      slashCompletion.reset();
    },
    notice: setImageNotice,
  });
  const isSummaryVisible = (current: ConversationClientSnapshot): boolean => proposalDiscussion.target === null && !epics.isOpen()
    && !isRegistering(current) && pending !== null && !selection.isOpen() && !questionInput && abortTarget === null;
  const summaryVisible = isSummaryVisible(snapshot);
  const proposalAttachment = !questionInput && conversationInput ? proposalDiscussion.target : null;
  const selectingSummary = summaryVisible && (editor.text === '' || proposalMenuOpen);
  const repositoryDirectories = currentAssignment.repositoryDirectories;
  const startupRepositoryDirectory = assignment.startupRepositoryDirectory ?? cwd;
  const headingRepository = repositoryDirectories.includes(startupRepositoryDirectory) ? startupRepositoryDirectory : repositoryDirectories[0];
  const assignmentHeading = headingRepository === undefined ? getLabel('manager.selectionEmpty.repository', lang)
    : getLabel(repositoryDirectories.length > 1 ? 'manager.assignmentHeadingMultiple' : 'manager.assignmentHeading', lang, {
      name: toSingleLineText(basename(headingRepository)), count: String(repositoryDirectories.length - 1),
    });
  const inputHint = getLabel(selectingSummary && summaryApproval.issueChoice !== null ? 'manager.summary.issueHint' : selectingSummary
    ? (busy ? 'manager.summaryInputHintWorking' : 'manager.summaryInputHint')
    : 'manager.inputHint', lang);
  const statusDetails = getLabel('manager.counts', lang, {
    goals: String(goals.filter((goal) => isGoalSelectionCandidate('abort', goal) && !goal.awaitingHumanMerge).length),
    awaiting: String(goals.filter((goal) => isGoalSelectionCandidate('abort', goal) && goal.awaitingHumanMerge).length),
    questions: String(questions.length),
  });
  const statusWidth = Math.max(1, columns ?? 80);
  const availableHeadingWidth = statusWidth - measureWidth(` | ${statusDetails}`);
  const splitStatus = availableHeadingWidth < MIN_STATUS_HEADING_WIDTH;
  const headingWidth = Math.min(measureWidth(assignmentHeading), splitStatus ? statusWidth : availableHeadingWidth);
  const epicTitleLines = epics.navigation === null ? [] : layoutQuestionBody(getLabel(
    epics.navigation.kind === 'list' ? 'manager.epics.listTitle' : 'manager.epics.detailTitle', lang), bodyWidth);
  const epicHintLines = epics.navigation === null ? [] : layoutQuestionBody(getLabel(
    epics.navigation.kind === 'list' ? 'manager.epics.listHint' : 'manager.epics.detailHint', lang), bodyWidth);
  const noticeMessages = [
    ...(snapshot.connection === 'connected' ? [] : [getLabel('manager.conversation.disconnected', lang)]),
    ...(snapshot.readStatus === 'reading' ? [getLabel('manager.conversation.reading', lang)] : []),
    ...(snapshot.readStatus === 'incomplete' ? [getLabel('manager.conversation.incomplete', lang)] : []),
    ...(state?.interrupted ? [getLabel('manager.conversation.interrupted', lang)] : []),
  ];
  const epicNoticeLines = epicsOpen ? noticeMessages.flatMap((text) => layoutQuestionBody(text, statusWidth)) : [];
  const showShortcuts = discussion !== null || (!questionInput && selection.selection?.kind !== 'answer');
  const proposalNavigationHint = selectingSummary && (state?.proposals.length ?? 0) > 1
    ? getLabel('manager.summaryNextHint', lang) : '';
  const shortcuts = layoutShortcutHints(discussion !== null ? getLabel('manager.discussionHint', lang)
    : [inputHint, proposalNavigationHint].filter(Boolean).join('  '), statusWidth);
  // Reserve dialog/prompt borders, status/footer rows and Ink's final line break.
  const epicChromeRows = 2 + epicTitleLines.length + epicHintLines.length + epicNoticeLines.length
    + 1 + 2 + shortcuts.height + (splitStatus ? 2 : 1) + 1;
  const minimumEpicRows = epics.navigation?.kind === 'list' ? 2 : 1;
  const epicPromptRows = Math.max(1, Math.min(MAX_VISIBLE_ROWS,
    epicsOpen ? layoutPromptRows(visibleEditor.text, visibleEditor.cursor, contentWidth).rows.length : MAX_VISIBLE_ROWS,
    (rows ?? 24) - epicChromeRows - minimumEpicRows));
  const epicPageRows = Math.max(minimumEpicRows, (rows ?? 24) - epicChromeRows - epicPromptRows);
  const queuedMessages = snapshot.items.flatMap((item) => item.kind === 'user_message' && item.pending
    && item.operationId !== running?.operationId ? [item.message] : []);
  const queueRows = conversationInput && queuedMessages.length > 0
    ? 1 + Math.min(MAX_QUEUE_ROWS, queuedMessages.length) : 0;
  const hiddenQueued = queuedMessages.length - Math.max(0, queueRows - 1);
  const queueHeading = [getLabel('tui.ui.queuedCount', lang, { count: String(queuedMessages.length) }),
    ...(hiddenQueued > 0 ? [getLabel('tui.ui.queuedMore', lang, { count: String(hiddenQueued) })] : [])].join('  ');
  const promptRows = Math.min(MAX_VISIBLE_ROWS, layoutPromptRows(visibleEditor.text, visibleEditor.cursor, contentWidth).rows.length);
  const visibleCompletions = conversationInput && !proposalMenuOpen ? slashCompletion.completions : [];
  const completionRows = Math.min(3, visibleCompletions.length);
  const deletionDialogRows = Math.max(1, (rows ?? 24)
    - noticeMessages.reduce((total, message) => total + layoutQuestionBody(message, statusWidth).length, 0)
    - (imageNotice === null ? 0 : layoutQuestionBody(imageNotice, statusWidth).length)
    - 1 - queueRows - Number(discussion !== null) - Number(proposalAttachment !== null)
    - (summaryVisible ? summaryDialogRows(statusWidth, lang) : 0) - promptRows - 2 - completionRows
    - (showShortcuts ? shortcuts.height : 0) - (splitStatus ? 2 : 1) - 1);
  const toolContentHeight = epicsOpen || selection.selection !== null || answerTarget !== null || abortTarget !== null
    || goalDeletion.confirmation !== null ? 0
    : Math.max(0, (rows ?? 24) - promptRows - 2 - completionRows - 1 - (showShortcuts ? shortcuts.height : 0) - queueRows
      - (splitStatus ? 2 : 1) - (summaryVisible ? summaryDialogRows(statusWidth, lang) : 0) - Number(discussion !== null) - Number(proposalAttachment !== null)
      - Number(snapshot.connection !== 'connected') - Number(snapshot.readStatus !== 'complete') - Number(state?.interrupted === true));
  const toolHeight = tools.height(toolContentHeight);
  useManagerInput({
    exiting, active, isRegistering, savingAnswer, editorRef: discussion !== null ? discussionEditorRef : answerTarget !== null ? answerEditorRef : editorRef,
    edit: discussion !== null ? editDiscussion : answerTarget !== null ? editAnswer : edit, submit, images, currentHandlers: currentInputHandlers,
    onExit: () => {
      const stopping = images.stop();
      clientClosedOnExit.current = client;
      client.close();
      void stopping.then(onExit);
    }, contentWidth, canApprove,
    abortTurn: () => {
      const running = latest.current.state?.running;
      if (running?.kind !== 'verify_summary_quint') setPending(null);
      if (running != null) void send({ kind: 'abort_turn', operationId: running.operationId, generation: running.generation }, () => {
        interruptedTurn.current = { operationId: running.operationId, generation: running.generation };
      });
    },
    abortConfirmation, questionAnswer, summaryApproval, isSummaryVisible: () => isSummaryVisible(client.getSnapshot()), selection, selectTarget,
    confirmGoalOperation: (target) => changeGoal(target.kind, target.goal, true, target.retry), saveAnswer, openMenu,
    showProposal: () => {
      const current = client.getSnapshot().state;
      const proposals = current?.proposals ?? [];
      const selected = proposalMenuOpen ? proposals.findIndex(({ proposalId }) => proposalId === pending?.proposalId) : -1;
      const next = proposals.length === 0 ? null : proposals[(selected + 1) % proposals.length]!;
      showPendingProposal(next, current?.conversationId);
    },
    proposalMenuOpen,
    register: (proposal, createIssue) => submitProposal({ kind: 'approve_summary', createIssue }, proposal),
    verifyProposal: (proposal) => submitProposal({ kind: 'verify_summary_quint' }, proposal),
    hasProposalAttachment: proposalDiscussion.target !== null,
    clearProposalDiscussion: () => proposalAttachment !== null && proposalDiscussion.detach(),
    isEpicsOpen: epics.isOpen, openEpics,
    handleEpicInput: (key) => epics.handleInput(key, Math.max(0, epicDetailLines.length - epicPageRows), epicPageRows),
    slashCompletion,
    browseTools: (direction) => tools.browse(direction, toolHeight),
    handleDeletionInput: (key) => goalDeletion.handleInput(key),
    onInputUnavailable: (confirming) => append(getLabel(confirming === 'delete'
      ? 'manager.inputUnavailableDuringDelete' : 'manager.inputUnavailableDuringAbort', lang)),
  });
  const baseLabel = activityLabel ?? (state?.queuedMessageCount
    ? getLabel('manager.conversation.waiting', lang, { count: String(state.queuedMessageCount) })
    : summarizing ? getLabel('manager.summaryWorking', lang)
    : running?.kind === 'turn' || running?.kind === 'verify_summary_quint' ? getLabel('tui.ui.thinking', lang) : ja ? '処理中' : 'Working');
  const elapsed = clock.current === null ? undefined
    : formatElapsedTime(Math.max(0, Math.floor((Date.now() - (running?.startedAt ?? clock.current.startedAt)) / 1000)));
  const displayedActivity = elapsed === undefined ? baseLabel
    : truncateStatusText(baseLabel, (columns ?? 80) - 2 - measureWidth(elapsed) - 1);
  const statusLabel = elapsed === undefined ? displayedActivity
    : displayedActivity === '' ? elapsed : `${displayedActivity} ${elapsed}`;
  return <Box flexDirection="column">
    <TranscriptView key={transcriptGeneration} entries={entries} userMessageColors={FALLBACK_USER_MESSAGE_COLORS} />
    {epicsOpen ? epicNoticeLines.length > 0 && <Text wrap="truncate-end">{epicNoticeLines.join('\n')}</Text>
      : noticeMessages.map((text) => <Text key={text}>{text}</Text>)}
    {epics.navigation !== null && <ManagerEpicDialog navigation={epics.navigation} epics={epicItems} index={epics.index}
      detailLines={epicDetailLines} pageRows={epicPageRows} titleLines={epicTitleLines} hintLines={epicHintLines}
      lang={lang} workspace={currentAssignment.kind === 'workspace'} />}
    {goalDeletion.confirmation !== null ? <GoalDeletionBatchDialog {...goalDeletion.confirmation} columns={columns ?? 80}
      rows={deletionDialogRows} lang={lang} /> : selection.selection !== null && <ManagerSelectionDialog selection={selection.selection} lang={lang} />}
    {answerTarget !== null && selection.selection === null && <ManagerAnswerDialog answerTarget={answerTarget} bodyText={questionAnswer.bodyText} bodyRange={questionAnswer.bodyRange} lang={lang} />}
    {!epicsOpen && abortTarget !== null && selection.selection === null && <ManagerAbortDialog abortTarget={abortTarget} approve={approve} lang={lang} />}
    {summaryVisible && pending !== null && <ManagerSummaryDialog pending={pending} choice={summaryApproval.choice}
      issueChoice={selectingSummary ? summaryApproval.issueChoice : null} lang={lang} />}
    {!epicsOpen && toolHeight > 0 && <ToolActivityView page={tools.page(toolHeight)} state={tools.state} labels={tools.labels} height={toolHeight} />}
    {imageNotice !== null && <Text color="red">{imageNotice}</Text>}
    <StatusLine busy={busy} label={statusLabel} streamed="" />
    {queueRows > 0 && <QueueView heading={queueHeading}
      lines={queuedMessages.slice(0, queueRows - 1).map((message) => sanitizeSensitiveText(displayedConversationMessage(message).text))} />}
    {discussion !== null && <Text bold wrap="truncate-end">{getLabel('manager.discussionHeading', lang, {
      id: discussion.pending.question.id.slice(0, 8), project: toDisplayText(questionProject(discussion.pending)),
    })}</Text>}
    {proposalAttachment !== null && <Text dimColor wrap="truncate-end">{getLabel('manager.proposalDiscussion.attached', lang, {
      objective: toDisplayText(sanitizeSensitiveText(proposalAttachment.objective)), id: proposalAttachment.proposalId.slice(0, 8),
      revision: String(proposalAttachment.revision),
    })}</Text>}
    <PromptInput text={visibleEditor.text} cursor={visibleEditor.cursor} contentWidth={contentWidth}
      placeholder={discussion !== null ? getLabel('manager.discussionPlaceholder', lang)
        : answerTarget === null ? (ja ? 'ゴールを相談してください' : 'Discuss your goal') : getLabel('manager.answerPrompt', lang)}
      hint={inputHint} showHint={false}
      maxVisibleRows={epicsOpen ? epicPromptRows : undefined}
      completions={visibleCompletions}
      completionIndex={slashCompletion.completionIndex}
      maxVisibleCompletions={editor.text.trim() === '/' ? MANAGER_COMMANDS.length : 3}
      disabled={epicsOpen || selection.selection !== null || abortTarget !== null || selectingSummary} />
    {showShortcuts && <ShortcutHints rows={shortcuts.rows} />}
    <Box flexDirection={splitStatus ? 'column' : 'row'} width={statusWidth}>
      <Box width={headingWidth} flexShrink={0}><Text dimColor wrap="truncate-middle">{assignmentHeading}</Text></Box>
      <Text dimColor wrap="truncate-end">{splitStatus ? statusDetails : ` | ${statusDetails}`}</Text>
    </Box>
  </Box>;
}
