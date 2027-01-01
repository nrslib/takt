import { displayedConversationMessage } from '../../shared/conversations/message-attachment.js';
import { useProposalDiscussion } from '../manager/useProposalDiscussion.js';
import { Box, Text, useInput, usePaste, useStdout, type Key } from 'ink';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ConversationClientSnapshot, ConversationIpcClient } from '../manager/conversationIpcClient.js';
import { MAX_VISIBLE_ROWS, PromptInput } from '../tui/PromptInput.js';
import { layoutPromptRows } from '../tui/promptLayout.js';
import { StatusLine } from '../tui/StatusLine.js';
import { layoutShortcutHints, ShortcutHints } from '../tui/ShortcutHints.js';
import { ToolActivityView } from '../tui/ToolActivityView.js';
import { TranscriptView, type TranscriptEntry } from '../tui/TranscriptEntryView.js';
import { FALLBACK_USER_MESSAGE_COLORS } from '../tui/terminalColors.js';
import { createEditorState, applyEditorKey, clearEditorInput, commitEditorInput, draftTexts, rememberEditorText, replaceEditorText } from '../tui/editorState.js';
import { prepareSkillSubmission } from '../tui/skillSubmission.js';
import { SKILL_PREFIX } from '../tui/skillInput.js';
import { useConversationSkillCompletion } from '../tui/useConversationSkillCompletion.js';
import { resolveSlashCompletions } from '../tui/slashCompletion.js';
import { resolveEditorKey } from '../tui/editorKeys.js';
import { countWrappedTextRows, toDisplayText, toSingleLineText } from '../tui/displayText.js';
import { getLabel } from '../../shared/i18n/index.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { useManagerQuestionAnswer } from '../manager/useManagerQuestionAnswer.js';
import { useManagerSelection } from '../manager/useManagerSelection.js';
import { ManagerAnswerDialog } from '../manager/ManagerAnswerDialog.js';
import { ManagerSelectionDialog } from '../manager/ManagerSelectionDialog.js';
import { includesPendingQuestion, isPendingHumanQuestion, questionDiscussionMessage, questionProject, type PendingQuestion } from '../manager/inquiryAnswer.js';
import { useConversationToolHistory } from '../manager/useConversationToolHistory.js';
import { conversationActivityLabel } from '../tui/statusText.js';
import { measureWidth } from '../../shared/utils/grapheme.js';
import type { OperationResult, PortOutput } from '../manager/conversationPort.js';
import { MAKE_GOAL_COMMAND } from '../manager/conversationCommands.js';
import { directorGoalRequestKind, makeDirectorGoalBatchRequest, makeGoalRequest } from '../manager/goalProposalRequest.js';
import { DirectorInventoryDialog, useDirectorInventory } from './DirectorInventoryDialog.js';
import { DirectorGoalDeletionDialog } from './DirectorGoalDeletionDialog.js';
import { useDirectorGoalDeletion } from './useDirectorGoalDeletion.js';
import { GoalDeletionBatchDialog } from '../manager/GoalDeletionBatchDialog.js';
import { isGoalFinished } from '../../infra/goals/activity.js';
import type { DirectorNoticeAttribution } from './notificationDisplay.js';
import { useManagerImages } from '../manager/useManagerImages.js';
import { DirectorProposalDialog } from './DirectorProposalDialog.js';
import { useDirectorProposals } from './useDirectorProposals.js';

const DIRECTOR_COMMANDS = [{ command: MAKE_GOAL_COMMAND, labelKey: 'manager.makeGoalDescription' }];
type DirectorTranscriptKind = 'status' | 'speech' | 'user' | 'queue_receipt';

export function DirectorView({ client, lang, onExit, startedAt }: {
  client: Pick<ConversationIpcClient, 'getSnapshot' | 'subscribe' | 'onOutput' | 'submit' | 'refresh' | 'close' | 'getImageDirectory' | 'prepareImage'>;
  lang: 'ja' | 'en'; onExit(): void; startedAt: number;
}) {
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [editor, setEditor] = useState(() => createEditorState(''));
  const editorRef = useRef(editor);
  const [answerEditor, setAnswerEditor] = useState(() => createEditorState(''));
  const answerEditorRef = useRef(answerEditor);
  const [discussionEditor, setDiscussionEditor] = useState(() => createEditorState(''));
  const discussionEditorRef = useRef(discussionEditor);
  const messageQueue = useRef(Promise.resolve());
  const currentHandlers = useRef<{ pasteText(text: string): void; handleInput(input: string, key: Key): void } | null>(null);
  const exiting = useRef(false);
  const displayed = useRef(new Set<string>());
  const displayedMessages = useRef(new Set<string>());
  const displayedResults = useRef(new Set<string>());
  const [activity, setActivity] = useState<Extract<PortOutput, { kind: 'activity' }> | null>(null);
  const mounted = useRef(true);
  const snapshotRefresh = useRef<{ client: typeof client; pending: Promise<void> | undefined }>(undefined);
  const { stdout } = useStdout();
  const [columns, setColumns] = useState(stdout.columns ?? 80);
  const [rows, setRows] = useState(stdout.rows ?? 24);
  const width = Math.max(1, columns - 6);
  const questionAnswer = useManagerQuestionAnswer(width, lang);
  const { answerTarget, discussion, finishDiscussion } = questionAnswer;
  const selection = useManagerSelection();
  const savingAnswer = useRef(false);
  const running = snapshot.connection === 'connected' ? snapshot.state?.running : null;
  const active = running != null;
  const tools = useConversationToolHistory(client, running, lang, columns, snapshot.items);
  const queued = snapshot.connection === 'connected' ? snapshot.state?.queuedMessageCount ?? 0 : 0;
  const statusLabel = conversationActivityLabel(
    running?.operationId === activity?.operationId && running?.generation === activity?.generation ? activity?.activity : undefined, lang,
  ) ?? getLabel('tui.ui.thinking', lang);
  useEffect(() => {
    setActivity((current) => active && current?.operationId === running?.operationId && current?.generation === running?.generation
      ? current : null);
  }, [active, running?.operationId, running?.generation]);
  const currentSnapshot = snapshot.connection === 'connected' && snapshot.readStatus === 'complete';
  const questions: PendingQuestion[] = snapshot.items.flatMap((item): PendingQuestion[] => {
    if (item.kind !== 'inquiry' || !isPendingHumanQuestion(item.inquiry.question)) return [];
    const { target, question, objective } = item.inquiry;
    if (target.goalId === null) return [];
    if (objective === undefined) throw new Error('Missing inquiry objective');
    return [{ ...target, question, objective }];
  });
  const pendingQuestionCount = questions.length;
  const appendDisplayText = (message: string, role: TranscriptEntry['role']): void => {
    if (mounted.current) setEntries((prior) => [...prior, { role, content: toDisplayText(message) }]);
  };
  const transcriptEntry = (message: string, kind: DirectorTranscriptKind = 'status'): TranscriptEntry => ({
    role: kind === 'status' || kind === 'speech' ? 'assistant' : kind,
    content: toDisplayText(sanitizeSensitiveText(message)),
    isSpeech: kind === 'speech',
  });
  const appendEntries = (added: TranscriptEntry[]): void => {
    if (mounted.current && added.length > 0) setEntries((prior) => [...prior, ...added]);
  };
  const append = (message: string, kind?: DirectorTranscriptKind): void => {
    appendEntries([transcriptEntry(message, kind)]);
  };
  const refreshSnapshot = (): Promise<void> | undefined => {
    const activeRefresh = snapshotRefresh.current;
    if (activeRefresh?.client !== client) return undefined;
    if (activeRefresh.pending !== undefined) return activeRefresh.pending;
    if (client.getSnapshot().connection !== 'connected') return undefined;
    const request = async (): Promise<void> => {
      try {
        await client.refresh();
      } catch (error) {
        const message = getErrorMessage(error);
        if (snapshotRefresh.current === activeRefresh && client.getSnapshot().error !== message) append(message);
      }
    };
    activeRefresh.pending = request().finally(() => { activeRefresh.pending = undefined; });
    return activeRefresh.pending;
  };
  const deletion = useDirectorGoalDeletion(client, snapshot, lang, append, () => { void refreshSnapshot(); });
  const inventory = useDirectorInventory(deletion.items, rows, width, lang);
  const confirmationOpen = deletion.confirmation !== null || deletion.batch.confirmation !== null;
  const appendNotice = (message: string, attribution?: DirectorNoticeAttribution, write = append): void => {
    if (attribution?.author === 'system') { write(message); return; }
    const author = getLabel(attribution?.author === 'manager' ? 'director.managerAuthor' : 'director.author', lang);
    const content = attribution !== undefined && 'context' in attribution
      ? `${toSingleLineText(attribution.context)} · ${message.slice(attribution.prefixLength)}` : message;
    write(`${author}｜${content}`, 'speech');
  };
  const appendUserMessage = ({ operationId, message }: { operationId: string; message: string }, write = append): void => {
    if (displayedMessages.current.has(operationId)) return;
    displayedMessages.current.add(operationId);
    write(displayedConversationMessage(message).text, 'user');
  };
  const appendResult = (operationId: string, result: OperationResult, write = append): void => {
    if (displayedResults.current.has(operationId)) return;
    displayedResults.current.add(operationId);
    if (deletion.observeResult(operationId, result, write)) return;
    const message = result.kind === 'goal_registered'
      ? getLabel('manager.goalRegistered', lang, { name: result.goal.objective, id: result.goal.id, branch: result.goal.branch })
      : result.message;
    if (message === '') return;
    if (result.kind === 'reply') appendNotice(message, undefined, write);
    else write(message);
  };
  const proposalDiscussion = useProposalDiscussion();
  const proposals = useDirectorProposals(client, snapshot, rows, width, lang, append, appendResult,
    () => { void refreshSnapshot(); }, proposalDiscussion.select);
  const edit = (next: typeof editor): void => { editorRef.current = next; setEditor(next); completion.reset(); };
  const editAnswer = (next: typeof editor): void => { answerEditorRef.current = next; setAnswerEditor(next); completion.reset(); };
  const editDiscussion = (next: typeof editor): void => { discussionEditorRef.current = next; setDiscussionEditor(next); completion.reset(); };
  useEffect(() => {
    selection.refresh({ questions, goals: [] });
    if (!currentSnapshot) return;
    const target = questionAnswer.answerTarget?.pending;
    if (target !== undefined && !includesPendingQuestion(questions, target)) {
      questionAnswer.clearAnswer();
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
  }, [snapshot.items, currentSnapshot, discussion]);
  useEffect(() => {
    const resized = (): void => { setColumns(stdout.columns ?? 80); setRows(stdout.rows ?? 24); };
    stdout.on('resize', resized);
    return () => { stdout.off('resize', resized); };
  }, [stdout]);
  useEffect(() => {
    mounted.current = true;
    snapshotRefresh.current = { client, pending: undefined };
    let restoredItems: ConversationClientSnapshot['items'] | undefined;
    const restoreTranscript = (): void => {
      const current = client.getSnapshot();
      if (current.readStatus !== 'complete' || current.connection === 'disconnected' || current.items === restoredItems) return;
      restoredItems = current.items;
      const added: TranscriptEntry[] = [];
      const collect: typeof append = (message, kind) => { added.push(transcriptEntry(message, kind)); };
      for (const item of restoredItems) {
        if (item.kind === 'user_message' && (!item.pending || current.state?.running?.operationId === item.operationId)) {
          appendUserMessage(item, collect);
        } else if (item.kind === 'turn_result') appendResult(item.operationId, item.result, collect);
      }
      appendEntries(added);
    };
    const unsubscribeSnapshot = client.subscribe(restoreTranscript);
    restoreTranscript();
    const unsubscribe = client.onOutput((output) => {
      if (output.kind === 'user_message') {
        appendUserMessage(output);
      } else if (output.kind === 'result') {
        if (deletion.observeResult(output.operationId, output.result) || proposals.observeResult(output.operationId, output.result)) return;
        appendResult(output.operationId, output.result);
      } else if (output.kind === 'activity' || output.kind === 'turn_text') {
        const current = client.getSnapshot();
        const turn = current.state?.running;
        if (current.connection === 'connected' && turn?.operationId === output.operationId && turn.generation === output.generation) {
          if (output.kind === 'activity') setActivity(output);
          else appendDisplayText(`${getLabel('director.author', lang)}｜${output.message}`, 'thinking');
        }
      } else if (output.kind === 'notice') {
        if (!displayed.current.has(output.id)) { displayed.current.add(output.id); appendNotice(output.message, output.directorNotice); }
      } else if (output.kind === 'reply') appendNotice(output.message);
      else if (output.kind === 'progress') append(output.message);
    });
    const timer = setInterval(() => { void refreshSnapshot(); }, 500);
    return () => {
      snapshotRefresh.current = undefined;
      mounted.current = false;
      clearInterval(timer);
      unsubscribe();
      unsubscribeSnapshot();
      client.close();
    };
  }, [client]);
  useEffect(() => {
    for (const item of snapshot.items) {
      if (item.kind === 'display_event' && !displayed.current.has(item.event.id)) {
        displayed.current.add(item.event.id);
        if (item.directorNotificationRecordedAt === undefined) append(item.event.message);
        else if (Date.parse(item.directorNotificationRecordedAt) >= startedAt) appendNotice(item.event.message, item.directorNotice);
      }
    }
  }, [snapshot.items, startedAt]);

  const questionInput = answerTarget !== null || discussion !== null;
  const visibleEditor = discussion !== null ? discussionEditor : answerTarget !== null ? answerEditor : editor;
  const completion = useConversationSkillCompletion(visibleEditor.text,
    answerTarget === null && selection.selection === null && inventory.navigation === null && proposals.navigation === null,
    discussion === null ? resolveSlashCompletions(editor.text, lang, { formalSpec: false }, DIRECTOR_COMMANDS) : []);
  const [imageNotice, setImageNotice] = useState<string | null>(null);
  const images = useManagerImages({ lang, client, connection: snapshot.connection,
    enabled: answerTarget === null && selection.selection === null && inventory.navigation === null && proposals.navigation === null
      && !confirmationOpen && !savingAnswer.current && !exiting.current,
    keptDraft: questionInput ? draftTexts(editorRef.current) : '',
    insert: (text) => {
      if (discussion === null) edit(applyEditorKey(editorRef.current, { kind: 'insert', text }));
      else editDiscussion(applyEditorKey(discussionEditorRef.current, { kind: 'insert', text }));
    },
    notice: setImageNotice,
  });
  const modal = selection.selection !== null || questionInput || inventory.navigation !== null || proposals.navigation !== null;
  const proposalAttachment = modal || confirmationOpen ? null : proposalDiscussion.target;
  const promptRows = Math.min(MAX_VISIBLE_ROWS, layoutPromptRows(visibleEditor.text, visibleEditor.cursor, width).rows.length);
  const inquiryHint = { count: pendingQuestionCount > 0 ? `(${pendingQuestionCount})` : '' };
  const fullHint = getLabel('director.inputHint', lang, inquiryHint);
  const promptHint = discussion !== null ? getLabel('manager.discussionHint', lang)
    : measureWidth(fullHint) <= columns ? fullHint : getLabel('director.compactInputHint', lang, inquiryHint);
  const shortcutHints = layoutShortcutHints(promptHint, columns);
  const showShortcuts = !confirmationOpen && (discussion !== null || !modal);
  const statusRows = Number(queued > 0) + (active ? 2 : 0);
  const snapshotError = snapshot.error === null ? null : toDisplayText(snapshot.error);
  const interruptionNotice = snapshot.state?.interrupted ? getLabel('manager.conversation.interrupted', lang) : null;
  const notificationRows = (snapshotError === null ? 0 : countWrappedTextRows(snapshotError, columns))
    + (snapshot.connection === 'connected' ? 0 : countWrappedTextRows(getLabel('manager.conversation.disconnected', lang), columns))
    + (snapshot.readStatus === 'complete' ? 0 : countWrappedTextRows(getLabel(
      `manager.conversation.${snapshot.readStatus === 'reading' ? 'reading' : 'incomplete'}`, lang), columns))
    + (interruptionNotice === null ? 0 : countWrappedTextRows(interruptionNotice, columns));
  const deletionDialogRows = Math.max(1, rows - statusRows - notificationRows);
  const toolHeight = tools.height(modal ? 0 : Math.max(1, rows - promptRows - 2 - (showShortcuts ? shortcutHints.height : 0)
    - Number(snapshot.error !== null) - Number(imageNotice !== null) - Number(snapshot.connection !== 'connected') - Number(snapshot.readStatus !== 'complete')
    - Number(proposalAttachment !== null) - Number(snapshot.state?.interrupted === true) - Number(deletion.waiting) - statusRows - Math.min(3, completion.completions.length)));
  const pasteText = (text: string): void => {
    if (exiting.current) return;
    if (images.hasPending()) { images.defer(() => currentHandlers.current?.pasteText(text)); return; }
    images.paste.flushPending();
    if (proposals.isOpen() || selection.isOpen() || inventory.isOpen() || deletion.confirmation !== null || savingAnswer.current) return;
    if (answerTarget !== null) questionAnswer.switchToFreeText();
    if (answerTarget?.stage === 'report') return;
    if (discussion !== null) editDiscussion(applyEditorKey(discussionEditorRef.current, { kind: 'paste', text }));
    else if (answerTarget !== null) editAnswer(applyEditorKey(answerEditorRef.current, { kind: 'paste', text }));
    else edit(applyEditorKey(editorRef.current, { kind: 'paste', text }));
  };
  usePaste(pasteText);
  const sendMessage = (text: string, target: PendingQuestion | null): void => {
    const attachment = target === null ? proposalDiscussion.getTarget() : null;
    const named = images.select(text);
    const sending = messageQueue.current.then(async () => {
      if (!mounted.current || exiting.current) return;
      const resolved = await named.resolve();
      const trimmed = resolved.text.trim();
      const prepared = resolved.text.startsWith(SKILL_PREFIX)
        ? await prepareSkillSubmission(trimmed, lang)
        : { kind: 'message' as const, text: trimmed };
      if (!mounted.current || exiting.current) return;
      if (prepared.kind === 'error') { append(prepared.message); return; }
      const proposalReference = proposalDiscussion.take(attachment);
      const request = target === null ? directorGoalRequestKind(trimmed, 'tui') : undefined;
      const command = request === 'single' ? makeGoalRequest(lang, 'director')
        : request === 'batch' && attachment === null && resolved.ids.length === 0 ? makeDirectorGoalBatchRequest(trimmed)
          : { kind: 'message' as const, text: target === null ? prepared.text : questionDiscussionMessage(target, prepared.text, lang) };
      append(request === 'single' ? command.text : trimmed, 'user');
      const result = await client.submit({ ...command, ...(proposalReference === undefined ? {} : { proposalReference }),
        ...(resolved.ids.length === 0 ? {} : { imageAttachmentIds: resolved.ids }),
      }, (id) => { displayedMessages.current.add(id); named.accept(); });
      if (result.kind === 'error') append(result.message);
      else if (result.queuedMessageCount !== undefined) {
        append(getLabel('manager.conversation.queued', lang, { count: String(result.queuedMessageCount) }), 'queue_receipt');
      }
    });
    messageQueue.current = sending.catch((error: unknown) => append(getErrorMessage(error))).finally(named.release);
  };
  const handleInput = (input: string, key: Key): void => {
    if (exiting.current) return;
    if (key.ctrl && input === 'c') {
      const editable = !confirmationOpen && !selection.isOpen()
        && inventory.navigation === null && proposals.navigation === null
        && answerTarget?.stage !== 'report' && !savingAnswer.current;
      const activeEditor = discussion !== null ? discussionEditorRef.current
        : answerTarget !== null ? answerEditorRef.current : editorRef.current;
      if (editable && activeEditor.text !== '') {
        images.clearDraft(draftTexts(activeEditor));
        if (discussion !== null) editDiscussion(clearEditorInput(discussionEditorRef.current));
        else if (answerTarget !== null) editAnswer(clearEditorInput(answerEditorRef.current));
        else edit(clearEditorInput(editorRef.current));
        return;
      }
      exiting.current = true;
      void images.stop();
      onExit();
      return;
    }
    if (key.ctrl && input === 'd') { exiting.current = true; void images.stop(); onExit(); return; }
    if (images.hasPending()) {
      images.defer(() => currentHandlers.current?.handleInput(input, key), key.ctrl || key.meta ? '' : input);
      return;
    }
    const acceptsImages = answerTarget === null && !proposals.isOpen() && !selection.isOpen()
      && !inventory.isOpen() && !confirmationOpen && !savingAnswer.current;
    const trailing = acceptsImages ? null : images.paste.discardClearedRest(input, key);
    if (trailing !== null) {
      if (trailing !== '') handleInput(trailing, key);
      return;
    }
    const currentTurn = key.escape ? proposals.readVerificationTurn() : undefined;
    if (currentTurn !== undefined) {
      void client.submit({ kind: 'abort_turn', operationId: currentTurn.operationId, generation: currentTurn.generation })
        .catch((error: unknown) => append(getErrorMessage(error)));
      return;
    }
    if (proposals.handleInput(key)) return;
    if (savingAnswer.current || deletion.handleInput(input, key, inventory.readSelectedGoal(), inventory.readMarkedGoals(),
      inventory.isOpen())) return;
    if (input === ' ' && !key.ctrl && !key.meta && inventory.readSelectedGoal() !== undefined) { inventory.toggleGoal(); return; }
    if (inventory.handleInput(key)) return;
    if (selection.isOpen()) {
      selection.handleInput(input, key, (selected) => {
        if (selected.kind === 'answer') { questionAnswer.beginAnswer(selected.target, selected.onCancel); editAnswer(createEditorState('')); }
      });
      return;
    }
    if (answerTarget !== null) {
      if (questionAnswer.handleNavigation(key, answerEditorRef)) return;
      if (questionAnswer.handleInput(key, key.return, answerEditorRef, async (target, answer) => {
        if (savingAnswer.current || target.goalId === null) return;
        savingAnswer.current = true;
        try {
          const result = await client.submit({ kind: 'answer_question', target: { goalId: target.goalId, repositoryDirectory: target.repositoryDirectory },
            questionId: target.question.id, answer });
          if (result.kind === 'error') append(result.message);
          else { questionAnswer.clearAnswer(); editAnswer(createEditorState('')); await refreshSnapshot(); }
        } catch (error) { append(getErrorMessage(error)); }
        finally { savingAnswer.current = false; }
      })) return;
      const editing = key.return && (key.shift || key.meta) ? { kind: 'newline' as const } : resolveEditorKey(input, key, width);
      if (editing !== null) {
        if (editing.kind === 'insert' && editing.text !== '') questionAnswer.switchToFreeText();
        if (answerTarget.stage !== 'report') editAnswer(applyEditorKey(answerEditorRef.current, editing));
      }
      return;
    }
    if (acceptsImages) {
      if (images.paste.routeInput(input, key)) return;
      if (key.ctrl && input === 'v') { images.paste.captureClipboard(); return; }
    }
    if (discussion !== null) {
      if (key.escape) { editDiscussion(createEditorState('')); finishDiscussion(true); return; }
      if (completion.handleInput(key, (text) => editDiscussion(replaceEditorText(discussionEditorRef.current, text)))) return;
      if (key.return && !key.shift && !key.meta) {
        const text = discussionEditorRef.current.text;
        if (text.trim() === '') return;
        const target = finishDiscussion();
        if (target !== null) {
          edit(rememberEditorText(editorRef.current, text));
          editDiscussion(createEditorState(''));
          sendMessage(text, target);
        }
      } else {
        const editing = key.return ? { kind: 'newline' as const } : resolveEditorKey(input, key, width);
        if (editing !== null) editDiscussion(applyEditorKey(discussionEditorRef.current, editing));
      }
      return;
    }
    if (key.ctrl && input === 'p') { proposals.open(); return; }
    if (key.ctrl && (input === 'g' || input === 'l')) {
      inventory.open(input === 'g' ? 'director_goal' : 'director_manager');
      return;
    }
    if (key.ctrl && input === 'r') {
      if (!selection.open('answer', { questions, goals: [] })) append(getLabel('manager.selectionEmpty.answer', lang));
      return;
    }
    if (key.ctrl && input === 'o') {
      tools.browse('toggle', toolHeight);
      return;
    }
    if (tools.state.expanded && (key.pageUp || key.pageDown)) {
      tools.browse(key.pageUp ? 'previous' : 'next', toolHeight);
      return;
    }
    if (key.escape && proposalAttachment !== null && proposalDiscussion.detach()) return;
    if (completion.handleInput(key, (text) => edit(replaceEditorText(editorRef.current, text)))) return;
    if (key.escape) {
      const running = snapshot.state?.running;
      if (running !== undefined && running !== null) void client.submit({ kind: 'abort_turn', operationId: running.operationId, generation: running.generation })
        .then((result) => { if (result.kind === 'error') append(result.message); })
        .catch((error: unknown) => append(getErrorMessage(error)));
      return;
    }
    if (key.return && (key.shift || key.meta)) { edit(applyEditorKey(editorRef.current, { kind: 'newline' })); return; }
    if (key.return) {
      const text = editorRef.current.text;
      const trimmed = text.trim();
      if (trimmed.length === 0) return;
      edit(commitEditorInput(editorRef.current, text));
      sendMessage(text, null);
      return;
    }
    const editing = resolveEditorKey(input, key, width);
    if (editing !== null) edit(applyEditorKey(editorRef.current, editing));
  };
  currentHandlers.current = { pasteText, handleInput };
  useInput(handleInput);
  return <Box flexDirection="column" width={columns}>
    <TranscriptView entries={entries} userMessageColors={FALLBACK_USER_MESSAGE_COLORS} />
    <DirectorProposalDialog proposals={proposals} lang={lang} />
    {deletion.batch.confirmation !== null ? <GoalDeletionBatchDialog {...deletion.batch.confirmation} columns={columns} rows={deletionDialogRows}
      lang={lang} /> : deletion.confirmation === null
      ? <DirectorInventoryDialog inventory={inventory} lang={lang} canDeleteGoal={deletion.canConfirm
        && inventory.selectedGoal !== undefined && isGoalFinished(inventory.selectedGoal.goal)}
        readStatus={snapshot.connection === 'connected' ? snapshot.readStatus : 'incomplete'} />
      : <DirectorGoalDeletionDialog goal={deletion.confirmation.item.goal} approve={deletion.confirmation.approve} lang={lang}
        columns={columns} rows={deletionDialogRows} />}
    {deletion.waiting && <Text dimColor>{getLabel('director.inventory.deleteWaiting', lang)}</Text>}
    {selection.selection !== null && <ManagerSelectionDialog selection={selection.selection} lang={lang} />}
    {answerTarget !== null && selection.selection === null && <ManagerAnswerDialog answerTarget={answerTarget}
      bodyText={questionAnswer.bodyText} bodyRange={questionAnswer.bodyRange} lang={lang} />}
    {discussion !== null && <Text bold>{getLabel('manager.discussionHeading', lang, {
      id: discussion.pending.question.id.slice(0, 8), project: toDisplayText(questionProject(discussion.pending)),
    })}</Text>}
    {snapshotError !== null && <Text>{snapshotError}</Text>}
    {!confirmationOpen && imageNotice !== null && <Text color="yellow">{imageNotice}</Text>}
    {snapshot.connection !== 'connected' && <Text>{getLabel('manager.conversation.disconnected', lang)}</Text>}
    {snapshot.readStatus !== 'complete' && <Text>{getLabel(`manager.conversation.${snapshot.readStatus === 'reading' ? 'reading' : 'incomplete'}`, lang)}</Text>}
    {interruptionNotice !== null && <Text>{interruptionNotice}</Text>}
    {tools.state.expanded && toolHeight > 0 && <ToolActivityView page={tools.page(toolHeight)} state={tools.state} labels={tools.labels} height={toolHeight} />}
    {queued > 0 && <Text dimColor wrap="truncate-end">{getLabel('tui.ui.queuedCount', lang, { count: String(queued) })}</Text>}
    {active && <Box flexDirection="column" marginBottom={1}>
      <StatusLine busy={active} label={statusLabel} streamed="" />
    </Box>}
    {proposalAttachment !== null && <Text dimColor wrap="truncate-end">{getLabel('manager.proposalDiscussion.attached', lang, {
      objective: toDisplayText(sanitizeSensitiveText(proposalAttachment.objective)), id: proposalAttachment.proposalId.slice(0, 8),
      revision: String(proposalAttachment.revision),
    })}</Text>}
    {!confirmationOpen && <PromptInput text={visibleEditor.text} cursor={visibleEditor.cursor} contentWidth={width}
      hint={promptHint} showHint={false}
      placeholder={getLabel(discussion !== null ? 'manager.discussionPlaceholder'
        : answerTarget !== null ? 'manager.answerPrompt' : 'director.placeholder', lang)}
      completions={completion.completions} completionIndex={completion.completionIndex} maxVisibleCompletions={3}
      disabled={selection.selection !== null || inventory.navigation !== null || proposals.navigation !== null || answerTarget?.stage === 'report'} />}
    {showShortcuts && <ShortcutHints rows={shortcutHints.rows} />}
  </Box>;
}
