import { Box, Text, useInput, usePaste, useWindowSize } from 'ink';
import stringWidth from 'string-width';
import { formatElapsedTime, truncateStatusText } from './statusText.js';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from 'react';
import type { InteractiveModeResult } from '../interactive/interactive.js';
import type { StreamEvent } from '../../shared/types/provider.js';
import { ToolActivityDisplay } from '../../shared/ui/ToolActivityDisplay.js';
import { getLabel } from '../../shared/i18n/index.js';
import { ToolActivityView } from './ToolActivityView.js';
import { MAX_QUEUE_ROWS, QueueView } from './QueueView.js';
import { MARKER_WIDTH, THINKING_MARKER } from './transcriptOutput.js';
import { toolActivityGroupSummary } from '../../shared/tool-activity/presentation.js';
import { completedToolTranscript, createToolActivityViewState, moveToolActivityView, toggleToolActivityView, toolActivityViewPage } from './toolActivityViewState.js';
import { segmentGraphemes } from '../../shared/utils/grapheme.js';
import { MAX_VISIBLE_ROWS, PromptInput } from './PromptInput.js';
import { StatusLine } from './StatusLine.js';
import { TranscriptView, type TranscriptEntry } from './TranscriptEntryView.js';
import type { UserMessageColors } from './terminalColors.js';
import { toDisplayText, toSingleLineText } from './displayText.js';
import {
  applyEditorKey,
  clearEditorInput,
  commitEditorInput,
  createEditorState,
  draftTexts,
  replaceEditorText,
  type EditorDraft,
  type EditorState,
} from './editorState.js';
import { layoutPromptRows, resolvePromptContentWidth } from './promptLayout.js';
import { resolveSlashCompletions } from './slashCompletion.js';
import { useSlashCompletion } from './useSlashCompletion.js';
import { useSkillCompletion } from './useSkillCompletion.js';
import { composeSkillMessage, parseSkillInput, SKILL_PREFIX, SKILL_TOOLS } from './skillInput.js';
import { loadSkill, SkillReadError } from './skillFiles.js';
import type {
  InteractiveResultSource,
  TuiConversation,
  TuiHandoffId,
  TuiLocalCommand,
  TuiSubmission,
} from './tuiConversation.js';
import { drainPendingWork, useImagePaste, type PendingWork } from './useImagePaste.js';

export interface ConversationUiText {
  thinking: string;
  extendedThinking: string;
  responding: string;
  hint: string;
  placeholder: string;
  /** Shown under the queued lines while the assistant is still answering. */
  queuedHint: string;
  /** `{count}` stands for the queued lines that did not fit on screen. */
  queuedMore: string;
  /** Appended to the status row while a call can still be interrupted. */
  interruptHint: string;
  /** Used when the activity, elapsed time and full hint exceed the row width. */
  interruptHintCompact: string;
  interruptHintMinimal: string;
  /** System line left behind when Esc stops an answer. */
  responseInterrupted: string;
  /** System line left behind when Esc stops `/go`. */
  instructionInterrupted: string;
}

/** What the conversation phase asks the surrounding TUI to do next. */
export type ConversationExit =
  | { kind: 'result'; result: InteractiveModeResult }
  /**
   * `origin` is the command path that produced the task. It always travels with
   * it — the selector and the meaning of a rejected draft both depend on it —
   * while whether it reaches the result is the mode's decision.
   */
  | { kind: 'choose_action'; task: string; origin?: InteractiveResultSource }
  | { kind: 'resume_session' }
  /** The caller runs `id` with Ink unmounted, then this view is mounted again. */
  | { kind: 'handoff'; id: TuiHandoffId; text?: string; images?: readonly string[] }
  | { kind: 'failed'; error: unknown };

export interface ConversationQueueEntry {
  readonly text: string;
  readonly images: readonly string[];
}

/**
 * What survives a mount: the recall history, the lines still waiting, and the
 * line that was being written when the mount ended.
 */
export interface ConversationCarryOver {
  readonly history: readonly string[];
  readonly queue: readonly ConversationQueueEntry[];
  /**
   * Absent when the prompt stood empty. That is a state the prompt is really
   * in, not a draft that failed to come along: a mount that ends on a typed
   * command has already taken the draft, and one that ends on a queued command
   * hands over whatever the user had reached by then.
   */
  readonly draft?: EditorDraft;
}

export interface ConversationViewProps {
  readonly enableSkillExpansion?: boolean;
  readonly ui: ConversationUiText;
  readonly lang: 'en' | 'ja';
  readonly conversation: TuiConversation;
  readonly initialEntries: readonly TranscriptEntry[];
  /** Colors resolved once for this run and reused when the transcript is finalized. */
  readonly userMessageColors: UserMessageColors;
  /** `summarize` turns the first input straight into an instruction. */
  readonly submitMode: 'chat' | 'summarize';
  /** Summarize the seeded input on mount, without waiting for a keystroke. */
  readonly autoSubmit: boolean;
  /**
   * Lines already submitted in this conversation. The view is unmounted and
   * mounted again around every selector, so the recall list is kept by the
   * caller and handed back on the next mount.
   */
  readonly initialHistory: readonly string[];
  /**
   * The line the mount before this one was in the middle of, put back with its
   * caret. `undefined` says there was none — every mount answers this, so a
   * draft is never dropped by omission.
   */
  readonly initialDraft: EditorDraft | undefined;
  /** Provider and model the current session calls, read again after a session rebuild. */
  readonly modelLabel: () => string;
  /**
   * True when the caller carries a decision out and mounts this view again. The
   * image store then outlives the decision, and sealing it here would refuse
   * every paste that follows.
   */
  readonly residentSession: boolean;
  /** Lines still waiting from the mount before this one. */
  readonly initialQueue: readonly ConversationQueueEntry[];
  /** Reads the live run status while this mounted view remains open. */
  readonly liveStatusReader?: () => string;
  /** Polling interval for the live run status. */
  readonly liveStatusRefreshIntervalMs?: number;
  /** Called once, with what the next mount has to carry on from. */
  readonly onExit: (exit: ConversationExit, carried: ConversationCarryOver) => void;
}

const CANCELLED: InteractiveModeResult = { action: 'cancel', task: '' };

interface Activity {
  readonly kind: 'waiting' | 'thinking' | 'responding' | 'tool';
}

/** `/go` asks the session for a task instruction rather than for a reply. */
function isInstructionRequest(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed === '/go' || trimmed.startsWith('/go ');
}

function transcriptEntry(role: TranscriptEntry['role'], content: string): TranscriptEntry {
  return { role, content: toDisplayText(content) };
}

/** Owns the editable conversation frame, queued turns and terminal handoffs. */
export function ConversationView({
  enableSkillExpansion,
  ui,
  lang,
  conversation,
  initialEntries,
  userMessageColors,
  submitMode,
  autoSubmit,
  initialHistory,
  initialDraft,
  modelLabel,
  residentSession,
  initialQueue,
  liveStatusReader,
  liveStatusRefreshIntervalMs = 1000,
  onExit,
}: ConversationViewProps): ReactElement {
  const [transcript, setTranscriptView] = useState<readonly TranscriptEntry[]>(
    () => initialEntries.map((entry) => transcriptEntry(entry.role, entry.content)),
  );
  const transcriptRef = useRef(transcript);
  // Ink can deliver several keypresses before React re-renders, so the ref is the
  // authoritative buffer that handlers read and edit; the state is its render mirror.
  const editorRef = useRef<EditorState>({
    ...createEditorState(initialDraft?.text ?? ''),
    // Put back where the caret stood, not at the end of the line: the user was
    // in the middle of the sentence when the selector took the terminal.
    cursor: initialDraft?.cursor ?? 0,
    history: initialHistory,
  });
  const [editor, setEditorView] = useState<EditorState>(editorRef.current);
  const [streamingRaw, setStreamingRaw] = useState('');
  /**
   * The thinking text of the segment in progress. It is shown live and enters
   * the transcript once, when the segment ends. The ref is what the stream
   * handlers read and commit, the state is its render mirror.
   */
  const thinkingRef = useRef('');
  const [thinkingRaw, setThinkingRaw] = useState('');
  const [turn, setTurn] = useState<{ readonly id: number; readonly startedAt: number } | null>(null);
  const [activity, setActivity] = useState<Activity>({ kind: 'waiting' });
  const [toolDisplay, setToolDisplay] = useState(() => new ToolActivityDisplay('silent', false, () => undefined, false));
  const [toolView, setToolView] = useState(createToolActivityViewState);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const isBusy = turn !== null;
  /**
   * Lines submitted while the assistant was still answering. The ref is what the
   * key handlers and the drain read, the state is its render mirror — the same
   * split the editor buffer uses, for the same reason.
   */
  const queueRef = useRef<readonly ConversationQueueEntry[]>(initialQueue);
  const [queue, setQueueView] = useState<readonly ConversationQueueEntry[]>(initialQueue);
  /**
   * The call Esc would stop, and the id that says whose outcome may still be
   * applied: an interrupted call settles later, and by then its answer belongs
   * to a turn the user already walked away from.
   */
  const inFlightRef = useRef<{
    readonly id: number;
    readonly controller: AbortController;
    /** True while the call is building a task instruction rather than a reply. */
    readonly isInstruction: boolean;
  } | null>(null);
  const submissionCountRef = useRef(0);
  /** True from the moment this view decides to hand the terminal to a selector. */
  const [isFinishing, setIsFinishing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const liveStatusRef = useRef('');
  const liveStatusListenersRef = useRef(new Set<() => void>());
  const liveStatus = useSyncExternalStore(
    (listener) => {
      liveStatusListenersRef.current.add(listener);
      return () => liveStatusListenersRef.current.delete(listener);
    },
    () => liveStatusRef.current,
    () => liveStatusRef.current,
  );
  const pendingRef = useRef<Set<PendingWork>>(new Set());
  /** Set late, because the drain is built out of callbacks defined below it. */
  const drainQueueRef = useRef<() => void>(() => undefined);
  const exitedRef = useRef(false);
  /** Set once this view reported an exit, whether or not it ended the run. */
  const exitReportedRef = useRef(false);
  /** Set when the reported exit ended the run rather than handing the terminal over. */
  const finalExitRef = useRef(false);
  const cancellingRef = useRef(false);

  useEffect(() => {
    if (turn === null) return;
    const interval = setInterval(() => {
      if (!exitedRef.current && !cancellingRef.current && inFlightRef.current?.id === turn.id) {
        setElapsedSeconds(Math.floor((performance.now() - turn.startedAt) / 1000));
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [turn]);

  const { columns, rows } = useWindowSize();
  useEffect(() => {
    if (liveStatusReader === undefined) {
      return undefined;
    }
    const refresh = (): void => {
      const nextStatus = toSingleLineText(liveStatusReader());
      if (nextStatus === liveStatusRef.current) {
        return;
      }
      liveStatusRef.current = nextStatus;
      for (const listener of liveStatusListenersRef.current) {
        listener();
      }
    };
    refresh();
    const interval = setInterval(refresh, Math.max(1, liveStatusRefreshIntervalMs));
    return () => clearInterval(interval);
  }, [liveStatusReader, liveStatusRefreshIntervalMs]);
  // Resolved once per render: the keys and the box must agree on the row width.
  // The IME caret must fit the reported width, even below the legacy minimum.
  const contentWidth = resolvePromptContentWidth(columns, 1);
  const skillCompletion = useSkillCompletion(editor.text, enableSkillExpansion === true);
  const skillTabReadyRef = useRef(false);
  const allCompletions = useMemo(
    () => skillCompletion.active ? skillCompletion.candidates
      : resolveSlashCompletions(editor.text, lang, conversation.commandAvailability),
    [conversation.commandAvailability, editor.text, lang, skillCompletion.active, skillCompletion.candidates],
  );
  const slashCompletion = useSlashCompletion(allCompletions);
  const { completions, completionIndex, reset: resetCompletion } = slashCompletion;
  const streamingPreview = useMemo(() => toDisplayText(streamingRaw), [streamingRaw]);
  /** The live thinking row shows the latest line, like the status row does for the reply. */
  const thinkingLine = useMemo(
    () => toDisplayText(thinkingRaw.trim()).split('\n').filter((line) => line.trim() !== '').at(-1) ?? '',
    [thinkingRaw],
  );
  const elapsed = formatElapsedTime(elapsedSeconds);
  const allToolGroups = toolDisplay.groups().map((group) => ({
    ...group,
    entries: turn === null ? group.entries.filter((entry) => entry.status !== 'running') : group.entries,
  })).filter((group) => group.entries.length > 0);
  const toolGroups = allToolGroups.flatMap((group) => {
    if (toolView.expanded) return [group];
    const entries = group.entries.filter((entry) => entry.status === 'running');
    return entries.length === 0 ? [] : [{ ...group, summary: toolActivityGroupSummary(entries[0]!, entries.length), entries }];
  });
  const activeTool = activity.kind === 'tool'
    ? toolGroups.flatMap((group) => group.entries).filter((entry) => entry.status === 'running').at(-1) : undefined;
  const activityLabel = activeTool !== undefined ? activeTool.tool
    : activity.kind === 'thinking' ? ui.extendedThinking
    : activity.kind === 'responding' ? ui.responding : ui.thinking;
  // Reserve the spinner and its following space before choosing the hint.
  let interruptHint = stringWidth(`${activityLabel} ${elapsed} ${ui.interruptHint}`) + 2 > columns
    ? ui.interruptHintCompact : ui.interruptHint;
  const activityStart = segmentGraphemes(activityLabel).slice(0, 1).join('');
  if (stringWidth(`${activityStart} ${elapsed} ${interruptHint}`) + 2 > columns) {
    interruptHint = ui.interruptHintMinimal;
  }
  const statusSuffix = `${elapsed} ${interruptHint}`;
  const activityColumns = columns - 2 - stringWidth(statusSuffix) - 1;
  let displayedActivity = activityColumns > 0
    ? truncateStatusText(activityLabel, activityColumns)
    : '';
  if (displayedActivity === '…' && stringWidth(activityStart) <= activityColumns) {
    displayedActivity = activityStart;
  }
  const requiredStatus = displayedActivity === '' ? statusSuffix : `${displayedActivity} ${statusSuffix}`;
  const rawInputSummary = activeTool !== undefined
    ? truncateStatusText(toSingleLineText(activeTool.input), columns - 2 - stringWidth(requiredStatus) - 1)
    : '';
  const inputSummary = rawInputSummary === '…' ? '' : rawInputSummary;
  const statusLabel = `${requiredStatus}${inputSummary === '' ? '' : ` ${inputSummary}`}`;
  // The model name comes from config or `--model`, so it crosses the display
  // boundary like any other outside text before it reaches a fixed-height row.
  // A submission can lazily replace the session before this component renders
  // its response, so read the current value on every render.
  const modelRow = toSingleLineText(modelLabel());
  const promptLayout = layoutPromptRows(editor.text, editor.cursor, contentWidth);
  const promptRowCount = promptLayout.rows.length - promptLayout.cursorRow
    + Number(promptLayout.cursorRow > 0);

  // The running area and the queue sit between the transcript and the input,
  // the order in which they happen; the prompt's caret row is offset by them.
  // Leave one terminal row free for Ink's trailing line break.
  let remainingLiveRows = Math.max(1, (rows || 24) - 1) - 1;
  const showStatusLine = remainingLiveRows > 0;
  if (showStatusLine) {
    remainingLiveRows -= 1;
  }
  const showNotice = notice !== null && remainingLiveRows > 0;
  if (showNotice) {
    remainingLiveRows -= 1;
  }
  // A notice and a queued-input summary take priority over the two border rows.
  const showPromptBorder = remainingLiveRows > 1 + Number(queue.length > 0);
  if (showPromptBorder) {
    remainingLiveRows -= 2;
  }

  const showQueueSummary = queue.length > 0 && remainingLiveRows > 0;
  if (showQueueSummary) {
    remainingLiveRows -= 1;
  }
  const visibleCompletionRows = completions.length > 0 && remainingLiveRows > 0 ? 1 : 0;
  remainingLiveRows -= visibleCompletionRows;
  const showLiveStatus = liveStatusReader !== undefined
    && liveStatus !== ''
    && remainingLiveRows > 0;
  if (showLiveStatus) {
    remainingLiveRows -= 1;
  }
  const showPromptHint = remainingLiveRows > 0;
  if (showPromptHint) {
    remainingLiveRows -= 1;
  }
  const visibleQueueRows = showQueueSummary
    ? Math.min(MAX_QUEUE_ROWS, queue.length, remainingLiveRows)
    : 0;
  remainingLiveRows -= visibleQueueRows;
  const visiblePromptRows = Math.min(
    MAX_VISIBLE_ROWS,
    promptRowCount,
    1 + remainingLiveRows,
  );
  remainingLiveRows -= visiblePromptRows - 1;
  const visibleCompletionCount = visibleCompletionRows > 0
    ? Math.min(completions.length, visibleCompletionRows + remainingLiveRows)
    : 0;
  remainingLiveRows -= visibleCompletionCount - visibleCompletionRows;
  const showModelRow = remainingLiveRows > 0;
  remainingLiveRows -= Number(showModelRow);
  const showThinkingRow = thinkingLine !== '' && remainingLiveRows > 0;
  remainingLiveRows -= Number(showThinkingRow);
  const toolHistoryHeight = allToolGroups.length === 0 ? 0
    : toolGroups.length === 0 ? Math.min(1, Math.max(0, remainingLiveRows)) : Math.max(0, remainingLiveRows);
  const toolLabels = {
    compact: getLabel('tui.ui.toolHistoryCompact', lang),
    expanded: getLabel('tui.ui.toolHistoryExpanded', lang),
    more: getLabel('tui.ui.toolHistoryMore', lang),
    end: getLabel('tui.ui.toolHistoryEnd', lang),
    completion: getLabel('tui.ui.toolHistoryCompletion', lang),
    running: getLabel('tui.ui.toolHistoryRunning', lang),
  };
  const toolPageColumns = columns - MARKER_WIDTH;
  const toolPage = toolActivityViewPage(toolDisplay, toolGroups, toolView, toolPageColumns,
    Math.max(0, toolHistoryHeight - 1), toolLabels);
  const queuedSummary = [
    getLabel('tui.ui.queuedCount', lang, { count: String(queue.length) }),
    ui.queuedHint,
    ...(queue.length > visibleQueueRows ? [ui.queuedMore.replace('{count}', String(queue.length - visibleQueueRows))] : []),
  ].join('  ');
  const rowsAbovePrompt = Number(showThinkingRow)
    + (toolHistoryHeight > 0 ? toolPage.rows.length + 1 : 0)
    + (showQueueSummary ? 1 + visibleQueueRows : 0);

  /**
   * Every exit ends this mount, but not always the run: a hand-off gives the
   * terminal to a selector, and in a resident session even a finished decision
   * comes back here once it has been carried out. Only an exit that nothing
   * follows may seal the image store — the mount after it pastes into that very
   * store.
   */
  const isFinalExit = (next: ConversationExit): boolean =>
    next.kind === 'failed' || (next.kind === 'result' && !residentSession);

  const exit = useCallback((requested: ConversationExit) => {
    if (exitedRef.current) {
      return;
    }
    exitedRef.current = true;
    setTurn(null);
    exitReportedRef.current = true;
    if (isFinalExit(requested)) {
      // Sealed synchronously with the settle: a capture that finishes afterwards
      // must not write a file the caller has already cleaned up. A hand-off does
      // not seal — the next mount pastes into this very store.
      conversation.sealImages();
      finalExitRef.current = true;
    }
    const { text, cursor, history } = editorRef.current;
    onExit(requested, {
      history,
      queue: queueRef.current,
      // Only a line that is actually standing there travels: an empty prompt
      // has nothing to hand over.
      ...(text === '' ? {} : { draft: { text, cursor } }),
    });
  }, [conversation, onExit]);

  // A teardown started outside this view must stop an in-flight submission from
  // touching state or leaving the provider call running.
  useEffect(() => () => {
    exitedRef.current = true;
    for (const work of pendingRef.current) {
      work.controller.abort();
    }
    // Sealed synchronously with the teardown: a capture that ignores the abort
    // must not write a file after the caller cleaned the store up. An unmount
    // that follows a hand-off is not the end of the run, so it leaves the store
    // open for the mount that comes next.
    if (finalExitRef.current || !exitReportedRef.current) {
      conversation.sealImages();
    }
  }, [conversation]);

  const writeEditor = useCallback((next: EditorState) => {
    editorRef.current = next;
    setEditorView(next);
  }, []);

  const updateEditor = useCallback((next: EditorState) => {
    writeEditor(next);
    skillTabReadyRef.current = false;
    resetCompletion();
  }, [writeEditor, resetCompletion]);

  const writeQueue = useCallback((next: readonly ConversationQueueEntry[]) => {
    queueRef.current = next;
    setQueueView(next);
  }, []);

  const appendTranscript = useCallback((...entries: readonly TranscriptEntry[]) => {
    const next = [...transcriptRef.current, ...entries];
    transcriptRef.current = next;
    setTranscriptView(next);
  }, []);

  /**
   * Ends the thinking segment in progress: what was shown live goes into the
   * transcript once, at the point where the segment ended. A provider that sends
   * no thinking text leaves nothing here, and the status row's label is all the
   * user sees of it.
   */
  const commitThinking = useCallback(() => {
    if (thinkingRef.current === '') return;
    const text = thinkingRef.current.trim();
    thinkingRef.current = '';
    setThinkingRaw('');
    if (text !== '') appendTranscript(transcriptEntry('thinking', text));
  }, [appendTranscript]);

  const trackPendingWork = useCallback((work: PendingWork) => {
    pendingRef.current.add(work);
    void work.completion.finally(() => pendingRef.current.delete(work));
  }, []);

  const runSubmission = useCallback(async (
    text: string,
    images: readonly string[],
    controller: AbortController,
    submissionId: number,
    display: ToolActivityDisplay,
  ): Promise<void> => {
    /** False once this call was interrupted or the view moved on. */
    const isCurrent = (): boolean =>
      !exitedRef.current
      && !cancellingRef.current
      && inFlightRef.current?.id === submissionId;
    try {
      let submissionText = text;
      let skillError: string | undefined;
      const request = enableSkillExpansion === true ? parseSkillInput(text) : null;
      if (request?.kind === 'error') {
        skillError = getLabel(`tui.skills.${request.code}`, lang, { tools: SKILL_TOOLS.join(', ') });
      } else if (request?.kind === 'skill') {
        try {
          submissionText = composeSkillMessage(request, await loadSkill(request.tool, request.name));
        } catch (error) {
          if (!(error instanceof SkillReadError)) throw error;
          skillError = getLabel('tui.skills.readFailed', lang, {
            reference: `${request.tool}:${request.name}`, paths: error.paths.join('\n'),
          });
        }
        if (!isCurrent()) return;
      }
      const submitInput = {
        text: submissionText,
        images,
        abortSignal: controller.signal,
        onAssistantChunk: (chunk: string) => {
          if (!isCurrent()) {
            return;
          }
          commitThinking();
          setStreamingRaw((streamed) => streamed + chunk);
          setActivity((current) => ({ ...current, kind: 'responding' }));
        },
        onStreamEvent: (event: StreamEvent) => {
          if (!isCurrent()) return;
          switch (event.type) {
            case 'thinking':
              thinkingRef.current += event.data.thinking;
              setThinkingRaw(thinkingRef.current);
              setActivity((current) => ({ ...current, kind: 'thinking' }));
              break;
            case 'tool_use':
              commitThinking();
              display.handle(event);
              setActivity({ kind: 'tool' });
              break;
            case 'tool_result': {
              const completed = display.history.entries().filter((entry) => entry.status !== 'running');
              for (const entry of display.handle(event)) {
                if (entry.status !== 'running' && !completed.some((previous) => previous.key === entry.key)) {
                  appendTranscript(transcriptEntry('tool', completedToolTranscript(entry, columns, toolLabels)));
                }
              }
              setActivity((current) => ({
                kind: current.kind === 'tool' && !display.groups().some((group) => group.entries.some((entry) => entry.status === 'running'))
                  ? 'waiting' : current.kind,
              }));
              break;
            }
            case 'tool_output':
              display.handle(event);
              setActivity((current) => ({ ...current }));
              break;
          }
        },
      };
      const outcome: TuiSubmission = skillError !== undefined
        ? { kind: 'error', message: skillError }
        : submitMode === 'summarize'
        ? await conversation.createInstruction(submitInput)
        : await conversation.submit(submitInput);
      if (!isCurrent()) {
        if (!exitedRef.current && outcome.kind === 'error' && outcome.retainedArtifactsMessage !== undefined) {
          appendTranscript(transcriptEntry('system', outcome.retainedArtifactsMessage));
        }
        return;
      }
      inFlightRef.current = null;
      // Past the interruption check, so an adapter that keeps a transcript of its
      // own records exactly the turns the view accepted.
      outcome.commit?.();
      // The finished work goes in ahead of the reply or the failure it led to.
      commitThinking();
      setStreamingRaw('');
      setTurn(null);
      // What the call would have told a terminal it does not own — the provider
      // taking images as paths, for one — belongs above the answer it came with.
      const notices = outcome.notices ?? [];
      if (notices.length > 0) {
        appendTranscript(...notices.map((note) => transcriptEntry('system', note)));
      }
      switch (outcome.kind) {
        case 'assistant_response':
          appendTranscript(transcriptEntry('assistant', outcome.content));
          drainQueueRef.current();
          return;
        case 'error':
          // Into the transcript, not the one-line notice: the next send clears
          // that row, and the queue may start the next send immediately.
          appendTranscript({ ...transcriptEntry('system', outcome.message), isError: true });
          drainQueueRef.current();
          return;
        case 'task_instruction':
          void finishRun({
            kind: 'choose_action',
            task: outcome.task,
            ...(outcome.origin ? { origin: outcome.origin } : {}),
          });
          return;
      }
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      inFlightRef.current = null;
      exit({ kind: 'failed', error });
    }
  }, [appendTranscript, commitThinking, columns, conversation, exit, submitMode, lang, enableSkillExpansion]);

  /**
   * Opens a turn for `text`, leaving the prompt alone.
   *
   * The draft belongs to the key handler: this runs for a queued line too, and
   * by then the user may well be typing the next one. Clearing the buffer here
   * would take that half-written line away from them.
   */
  const startSubmission = useCallback((text: string, images: readonly string[]) => {
    // The seeded auto-submit carries no note of its own; its user line is already
    // in the initial transcript, so an empty row would just be noise.
    if (text !== '') {
      appendTranscript(transcriptEntry('user', text));
    }
    setNotice(null);
    setStreamingRaw('');
    const controller = new AbortController();
    submissionCountRef.current += 1;
    const submissionId = submissionCountRef.current;
    setTurn({ id: submissionId, startedAt: performance.now() });
    setElapsedSeconds(0);
    setActivity({ kind: 'waiting' });
    const display = new ToolActivityDisplay('silent', false, () => undefined, false);
    setToolDisplay(display);
    setToolView(createToolActivityViewState());
    inFlightRef.current = {
      id: submissionId,
      controller,
      isInstruction: submitMode === 'summarize' || isInstructionRequest(text),
    };
    trackPendingWork({ controller, completion: runSubmission(text, images, controller, submissionId, display) });
  }, [appendTranscript, runSubmission, submitMode, trackPendingWork]);

  /**
   * Esc while a call is running. The call is aborted, and whatever was typed
   * while it ran goes out as the next turn — stopping an answer is not a reason
   * to hold back the messages the user already sent. With an empty queue the
   * view simply returns to an idle prompt.
   *
   * The partial answer is dropped rather than committed: what is on screen is a
   * one-line tail of a stream, and writing that into the transcript would leave
   * a torn message standing next to the finished ones. The system line below it
   * is what records that the turn was stopped.
   */
  const interruptSubmission = useCallback((): boolean => {
    const inFlight = inFlightRef.current;
    if (inFlight === null) {
      return false;
    }
    inFlightRef.current = null;
    inFlight.controller.abort();
    // What was already thought stays, and the interruption is recorded after it.
    commitThinking();
    setStreamingRaw('');
    setTurn(null);
    setNotice(null);
    appendTranscript(transcriptEntry('system', inFlight.isInstruction
      ? ui.instructionInterrupted
      : ui.responseInterrupted));
    // Read after the note is recorded, so the transcript reads: interrupted,
    // then the queued line, then the answer to it.
    drainQueueRef.current();
    return true;
  }, [appendTranscript, commitThinking, ui.instructionInterrupted, ui.responseInterrupted]);

  /**
   * Every exit drains the in-flight work first. A clipboard capture writes a
   * temp file the caller deletes on teardown, and its placeholder may be part of
   * the text being handed back, so leaving it running past the exit would either
   * resurrect the file or hand over a placeholder with no file behind it.
   */
  const finishRun = useCallback(async (next: ConversationExit): Promise<void> => {
    cancellingRef.current = true;
    setTurn(null);
    // The terminal is about to belong to a selector, so the prompt stops taking
    // keys at the moment the decision is made rather than when the tree goes.
    setIsFinishing(true);
    // Drain everything: a submission and a clipboard capture can be in flight at
    // the same time, and each one still owns state the caller cleans up after.
    await drainPendingWork(pendingRef.current);
    exit(next);
  }, [exit]);

  const insertAtCaret = useCallback((text: string): void => {
    updateEditor(applyEditorKey(editorRef.current, { kind: 'insert', text }));
  }, [updateEditor]);

  const {
    routeInput: routeImagePasteInput,
    flushPending: flushPendingImagePasteText,
    captureClipboard: captureClipboardImage,
    discardPendingInserts: discardPendingImageInserts,
    discardClearedRest: discardClearedImageRest,
  } = useImagePaste({
    sink: conversation,
    lang,
    insertAtCaret,
    setNotice,
    track: trackPendingWork,
    isStopped: () => exitedRef.current || cancellingRef.current,
    onClearedImageSaved: (placeholder) => conversation.withdrawImages(placeholder, []),
  });

  usePaste((text) => {
    if (exitedRef.current || cancellingRef.current) {
      return;
    }
    flushPendingImagePasteText();
    updateEditor(applyEditorKey(editorRef.current, { kind: 'paste', text }));
  });

  const applyLocalCommand = useCallback((command: TuiLocalCommand, text: string, images: readonly string[]) => {
    switch (command.kind) {
      case 'cancel':
        void finishRun({ kind: 'result', result: CANCELLED });
        return;
      case 'execute':
        void finishRun({
          kind: 'result',
          result: {
            action: 'execute',
            task: command.task,
            ...(conversation.tracksResultSource && command.origin
              ? { source: command.origin }
              : {}),
          },
        });
        return;
      case 'choose_action':
        void finishRun({
          kind: 'choose_action',
          task: command.task,
          ...(command.origin ? { origin: command.origin } : {}),
        });
        return;
      case 'resume_session':
        // Consumed here, so the command is on record and the picker opens over a
        // prompt that no longer shows it.
        appendTranscript(transcriptEntry('user', text));
        setNotice(null);
        void finishRun({ kind: 'resume_session' });
        return;
      case 'handoff':
        appendTranscript(transcriptEntry('user', text));
        setNotice(null);
        void finishRun({
          kind: 'handoff',
          id: command.id,
          ...(command.text === undefined ? {} : { text: command.text }),
          ...(images.length === 0 ? {} : { images }),
        });
        return;
      // Neither of these ends the mount, so whatever was queued behind them
      // still has to go out.
      case 'paste_image':
        // The placeholder lands wherever the caret is: typed on its own the
        // prompt is empty by now, and out of the queue it joins the line the
        // user is writing, which is where they would want the image.
        captureClipboardImage();
        drainQueueRef.current();
        return;
      case 'notice': {
        appendTranscript(transcriptEntry('user', text));
        const notice = toSingleLineText(command.message);
        setNotice(notice);
        if (command.operationResult) {
          conversation.recordOperationResult?.(notice);
        }
        drainQueueRef.current();
        return;
      }
    }
  }, [appendTranscript, captureClipboardImage, finishRun]);

  /** One queued or typed line, sent exactly as if it had just been typed. */
  const submitLine = useCallback((text: string, images: readonly string[]) => {
    const command = conversation.resolveLocalCommand(text);
    if (command) {
      applyLocalCommand(command, text, images);
      return;
    }
    startSubmission(text, images);
  }, [applyLocalCommand, conversation, startSubmission]);

  /**
   * Sends what was typed while the assistant was answering.
   *
   * Consecutive plain lines go out as one turn, joined by line breaks: they were
   * written as one thought and the session takes them as one message. A command
   * line is sent on its own, because merging it into a message would strip it of
   * its meaning. Whatever a command leaves behind is dropped with the mount when
   * that command ends the conversation phase.
   */
  const drainQueue = useCallback(() => {
    if (exitedRef.current || cancellingRef.current) {
      return;
    }
    const queued = queueRef.current;
    const isBoundary = (entry: ConversationQueueEntry): boolean => conversation.isCommandLine(entry.text)
      || (enableSkillExpansion === true && entry.text.startsWith(SKILL_PREFIX));
    const [head] = queued;
    if (head === undefined) {
      return;
    }
    if (isBoundary(head)) {
      writeQueue(queued.slice(1));
      submitLine(head.text, head.images);
      return;
    }
    let end = 0;
    while (end < queued.length) {
      const entry = queued[end];
      if (entry === undefined || isBoundary(entry)) {
        break;
      }
      end += 1;
    }
    writeQueue(queued.slice(end));
    const batch = queued.slice(0, end);
    submitLine(batch.map((entry) => entry.text).join('\n'), batch.flatMap((entry) => entry.images));
  }, [conversation, submitLine, writeQueue, enableSkillExpansion]);
  // Assigned in an effect rather than during render: React may throw a render
  // away, and the ref must hold the function of the render that was committed.
  useEffect(() => {
    drainQueueRef.current = drainQueue;
  }, [drainQueue]);

  const autoSubmittedRef = useRef(false);
  useEffect(() => {
    if (autoSubmit && !autoSubmittedRef.current) {
      autoSubmittedRef.current = true;
      startSubmission('', []);
    }
  }, [autoSubmit, startSubmission]);

  // Lines carried over from the mount before this one were already submitted by
  // the user, so this mount sends them rather than waiting for another key.
  const carriedQueueRef = useRef(false);
  useEffect(() => {
    if (carriedQueueRef.current || autoSubmit || queueRef.current.length === 0) {
      return;
    }
    carriedQueueRef.current = true;
    drainQueueRef.current();
  }, [autoSubmit]);

  useInput((input, key) => {
    if (exitedRef.current) {
      return;
    }
    // Ctrl+C clears a draft with text and cancels only when the input is empty;
    // Ctrl+D cancels even when the draft has text.
    if (key.ctrl && (input === 'c' || input === 'd')) {
      // A second interrupt stops waiting on a provider that ignores the abort.
      if (cancellingRef.current) {
        exit({ kind: 'result', result: CANCELLED });
        return;
      }
      if (input === 'c' && editorRef.current.text !== '') {
        discardPendingImageInserts();
        conversation.withdrawImages(draftTexts(editorRef.current), queueRef.current.flatMap(({ images }) => images));
        updateEditor(clearEditorInput(editorRef.current));
        return;
      }
      void finishRun({ kind: 'result', result: CANCELLED });
      return;
    }
    // Only a teardown stops the keyboard: the draft stays editable while the
    // assistant answers, and what is submitted then joins the queue.
    if (cancellingRef.current) {
      discardClearedImageRest(input, key);
      return;
    }

    // A terminal pastes a screenshot as raw OSC 1337 bytes, which must be
    // recognized before any key handling or display sanitization sees them.
    if (routeImagePasteInput(input, key)) {
      return;
    }

    if (key.ctrl && input === 'o') {
      setToolView((state) => toggleToolActivityView(state));
      return;
    }
    if (key.pageUp || key.pageDown) {
      if (toolHistoryHeight > 1) {
        setToolView((state) => moveToolActivityView(state,
          toolActivityViewPage(toolDisplay, toolGroups, state, toolPageColumns, Math.max(0, toolHistoryHeight - 1), toolLabels),
          key.pageUp ? 'previous' : 'next'));
      }
      return;
    }

    if (skillCompletion.active && key.tab) {
      if (completions.length === 1 || skillTabReadyRef.current) {
        const selected = completions[completionIndex];
        if (selected !== undefined) updateEditor(replaceEditorText(editorRef.current, selected.command));
      } else if (completions.length > 1) {
        skillTabReadyRef.current = true;
      }
      return;
    }
    if (skillCompletion.active && completions.length > 0 && (key.upArrow || key.downArrow)) {
      skillTabReadyRef.current = true;
    }
    if (slashCompletion.handleInput(key, (text) => {
      updateEditor(replaceEditorText(editorRef.current, text));
    })) return;
    if (key.escape) {
      interruptSubmission();
      return;
    }

    // Shift+Enter and Option+Enter insert a line break; plain Enter submits.
    // Both arrive as CSI-u reports once the kitty protocol is negotiated, and
    // Option+Enter also arrives as ESC CR on terminals without it.
    if (key.return && (key.shift || key.meta)) {
      updateEditor(applyEditorKey(editorRef.current, { kind: 'newline' }));
      return;
    }
    if (key.return) {
      const text = editorRef.current.text.trim();
      if (!text) {
        return;
      }
      const images = conversation.selectImages(text);
      // Read from the ref, not the rendered flag: two Enters can arrive before
      // React re-renders, and the second must still see the call the first one
      // started.
      const busy = inFlightRef.current !== null;
      // Leaving the conversation must not wait behind the queue.
      const leaving = busy ? conversation.resolveLocalCommand(text) : null;
      // The one place the draft is handed over, and so the only one that clears
      // it. Everything downstream — a queued line going out, a command coming
      // back off the queue — runs while the user may be typing the next line,
      // and that line is theirs to keep.
      updateEditor(commitEditorInput(editorRef.current, text));
      if (leaving?.kind === 'cancel') {
        applyLocalCommand(leaving, text, images);
        return;
      }
      if (busy) {
        writeQueue([...queueRef.current, { text, images }]);
        return;
      }
      submitLine(text, images);
      return;
    }
    if (key.backspace) {
      updateEditor(applyEditorKey(editorRef.current, { kind: 'backspace' }));
      return;
    }
    if (key.delete) {
      updateEditor(applyEditorKey(editorRef.current, { kind: 'delete' }));
      return;
    }
    if (key.leftArrow) {
      updateEditor(applyEditorKey(editorRef.current, { kind: 'left' }));
      return;
    }
    if (key.rightArrow) {
      updateEditor(applyEditorKey(editorRef.current, { kind: 'right' }));
      return;
    }
    // With nothing typed, Up reaches for the queue before the history: what was
    // just queued is the nearest thing the user may want to change.
    if (key.upArrow && editorRef.current.text === '' && queueRef.current.length > 0) {
      const queued = queueRef.current;
      const last = queued[queued.length - 1];
      writeQueue(queued.slice(0, -1));
      if (last !== undefined) {
        updateEditor(replaceEditorText(editorRef.current, last.text));
      }
      return;
    }
    // Inside a multi-line draft the arrows move between its lines; the history
    // takes over at the first and last line, where there is no line to move to.
    if (key.upArrow) {
      updateEditor(applyEditorKey(editorRef.current, { kind: 'up', contentWidth }));
      return;
    }
    if (key.downArrow) {
      updateEditor(applyEditorKey(editorRef.current, { kind: 'down', contentWidth }));
      return;
    }
    // Home/End keys, plus their readline equivalents.
    if (key.home || (key.ctrl && input === 'a')) {
      updateEditor(applyEditorKey(editorRef.current, { kind: 'home' }));
      return;
    }
    if (key.end || (key.ctrl && input === 'e')) {
      updateEditor(applyEditorKey(editorRef.current, { kind: 'end' }));
      return;
    }
    if (key.ctrl && input === 'k') {
      updateEditor(applyEditorKey(editorRef.current, { kind: 'deleteToLineEnd' }));
      return;
    }
    // Ctrl+V pastes the clipboard image, the same gesture the readline editor
    // offered. Terminal text pastes arrive on the separate usePaste channel.
    if (key.ctrl && input === 'v') {
      captureClipboardImage();
      return;
    }
    if (key.ctrl || key.meta || key.escape || key.tab || key.pageUp || key.pageDown) {
      return;
    }
    updateEditor(applyEditorKey(editorRef.current, { kind: 'insert', text: input }));
  });

  return (
    <>
      <TranscriptView entries={transcript} userMessageColors={userMessageColors} />
      <Box flexDirection="column">
        {showThinkingRow && <Text dimColor wrap="truncate-end">{`${THINKING_MARKER}${thinkingLine}`}</Text>}
        <ToolActivityView page={toolPage} state={toolView} labels={toolLabels} height={toolHistoryHeight} />
        {showQueueSummary && (
          <QueueView
            heading={queuedSummary}
            lines={queue.slice(queue.length - visibleQueueRows).map((entry) => entry.text)}
          />
        )}
        <PromptInput
          text={editor.text}
          cursor={editor.cursor}
          contentWidth={contentWidth}
          cursorRowOffset={rowsAbovePrompt}
          cursorFirst
          placeholder={ui.placeholder}
          hint={ui.hint}
          completions={completions}
          completionIndex={completionIndex}
          disabled={isFinishing}
          maxVisibleRows={visiblePromptRows}
          maxVisibleCompletions={visibleCompletionCount}
          showHint={false}
          showBorder={showPromptBorder}
        />
        {showStatusLine && (
          <StatusLine
            busy={isBusy}
            label={statusLabel}
            streamed={activity.kind === 'responding' && stringWidth(statusLabel) + 2 < columns
              ? streamingPreview : ''}
          />
        )}
        {showLiveStatus && (
          <Text dimColor wrap="truncate-end">{liveStatus || ' '}</Text>
        )}
        {showNotice && <Text color="red" wrap="truncate-end">{notice ?? ' '}</Text>}
        {showPromptHint && <Text dimColor wrap="truncate-end">{ui.hint}</Text>}
        {showModelRow && <Text dimColor wrap="truncate-end">{modelRow}</Text>}
      </Box>
    </>
  );
}
