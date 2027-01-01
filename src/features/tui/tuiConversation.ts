import type { InteractiveSessionRecords } from '../interactive/interactiveSessionRecords.js';
/**
 * Session connection layer for the Ink TUI.
 *
 * Drives the headless conversation session and translates its results into
 * outcomes the React tree renders. Nothing in this module writes to the
 * terminal — the provider runs in `silent` output mode and reports progress
 * through the per-submission stream sink.
 */

import { SlashCommand } from '../../shared/constants.js';
import type { StreamCallback } from '../../shared/types/provider.js';
import { getLabel } from '../../shared/i18n/index.js';
import { interactiveSessionExists } from '../interactive/interactiveSessionExistence.js';
import {
  isDisabledVerifyCommand,
  matchSlashCommand,
} from '../interactive/commandMatcher.js';
import {
  resolveFormalSpecCommandAvailability,
  type CommandAvailability,
} from '../interactive/slashCommandRegistry.js';
import { resolvePreviousOrder, type ConversationPlan } from '../interactive/conversationPlan.js';
import type { InteractiveModeResult } from '../interactive/interactive.js';
import {
  createConversationSession,
  type ConversationSessionErrorCode,
  type ConversationSessionResult,
} from '../interactive/conversationSession.js';
import type { WorkflowContext } from '../interactive/interactive-summary-types.js';
import type { ConversationMessage } from '../interactive/interactiveApplication.js';
import {
  createClipboardImagePasteHandler,
  createImagePasteHandler,
  createSentImageAttachments,
  type ImageAttachmentStore,
  resolvePromptImageAttachments,
  type SentImageAttachments,
} from '../interactive/imageAttachments.js';
import type { PastedImage } from '../interactive/inlineImagePaste.js';
import type { UndeliveredMessages } from '../interactive/undeliveredMessages.js';

/**
 * Which command path a task came from. Every mode carries it — the conversation
 * needs it to pick the right selector and to decide what a rejected draft means
 * — but only the modes that rewrite `order.md` publish it on the result.
 */
export type InteractiveResultSource = NonNullable<InteractiveModeResult['source']>;

export interface TuiConversationOptions {
  cwd: string;
  /** Mode-specific system prompt, tools and permission mode. */
  plan: ConversationPlan;
  /** Left out by a mode that has no workflow to describe to the summary prompt. */
  workflowContext?: WorkflowContext;
  /** Images pasted during this run; referenced from prompts by placeholder. */
  attachmentStore: ImageAttachmentStore;
  /** Images the user sent in this run; only these reach provider calls. */
  sentImageAttachments?: SentImageAttachments;
  /** Task text supplied on the command line; seeds the conversation history. */
  userMessage?: string;
  /** Previous session transcript included once as reference on the first provider call. */
  handoffHistory?: readonly ConversationMessage[];
  undeliveredMessages?: UndeliveredMessages;
  /** Keep temporary provider/model sessions out of persisted `/continue` metadata. */
  persistSession?: boolean;
  interactiveSessionRecords?: InteractiveSessionRecords;
  sourceContext?: string;
  /** Enable settings handoffs owned by the resident interactive TUI. */
  enableSettingsCommands?: boolean;
}

type SettingsSlashCommand =
  | typeof SlashCommand.Workflow
  | typeof SlashCommand.Mode
  | typeof SlashCommand.Provider
  | typeof SlashCommand.Model
  | typeof SlashCommand.Effort;

export type TuiHandoffId =
  | 'issue'
  | 'workflow'
  | 'mode'
  | 'provider'
  | 'model'
  | 'effort'
  | 'tell'
  | 'assistant-requeue'
  | 'assistant-retry'
  | 'open'
  | 'exec-setup'
  | 'exec-go';

export const TUI_HANDOFF_IDS: Readonly<Record<SettingsSlashCommand, TuiHandoffId>> = {
  [SlashCommand.Workflow]: 'workflow',
  [SlashCommand.Mode]: 'mode',
  [SlashCommand.Provider]: 'provider',
  [SlashCommand.Model]: 'model',
  [SlashCommand.Effort]: 'effort',
};

/** i18n label for every failure the session reports with a fixed cause. */
const SESSION_ERROR_LABEL_KEYS: Readonly<
  Record<Exclude<ConversationSessionErrorCode, 'provider_error'>, string>
> = {
  message_required: 'tui.errors.messageRequired',
  task_text_required: 'tui.errors.taskTextRequired',
  empty_ai_response: 'tui.errors.emptyAiResponse',
  no_conversation: 'tui.errors.noConversation',
  instruction_failed: 'tui.errors.instructionFailed',
  unsupported_command: 'tui.errors.unsupportedCommand',
};

function describeSessionError(
  code: ConversationSessionErrorCode | undefined,
  message: string,
  lang: 'en' | 'ja',
  retainedArtifactsMessage?: string,
): string {
  // No code means the producer only had human-readable text to offer.
  if (code === undefined || code === 'provider_error') {
    return message;
  }
  const label = getLabel(SESSION_ERROR_LABEL_KEYS[code], lang);
  return retainedArtifactsMessage === undefined
    ? label
    : `${label}\n\n${retainedArtifactsMessage}`;
}

function createCommandAvailability(
  strategy: ConversationPlan['strategy'],
  enableSettingsCommands: boolean,
  formalSpec: boolean,
): CommandAvailability {
  return resolveFormalSpecCommandAvailability({
    enableRetryCommand: strategy.enableRetryCommand === true,
    hasPreviousOrder: resolvePreviousOrder(strategy.previousOrderContent) !== undefined,
    ...(strategy.enableTellCommand === undefined
      ? {}
      : { enableTellCommand: strategy.enableTellCommand }),
    ...(strategy.enableAssistantRetryCommands === undefined
      ? {}
      : { enableAssistantRetryCommands: strategy.enableAssistantRetryCommands }),
    ...(strategy.enableOpenCommand === true ? { enableOpenCommand: true } : {}),
    ...(enableSettingsCommands ? { enableSettingsCommands: true } : {}),
    ...(strategy.enabledCommands ? { enabledCommands: strategy.enabledCommands } : {}),
  }, formalSpec);
}

export interface TuiSubmitInput {
  text: string;
  /** Images selected when Enter was pressed; omitted means none. */
  images?: readonly string[];
  abortSignal: AbortSignal;
  onAssistantChunk: (chunk: string) => void;
  onStreamEvent?: StreamCallback;
}

/**
 * `commit` applies whatever the turn leaves behind outside the view — the
 * transcript the caller summarizes from, the session to resume. The view calls
 * it only for a turn that is still the current one and was not interrupted, so
 * an adapter must do nothing on its own until then.
 */
export type TuiSubmission =
  | { kind: 'assistant_response'; content: string; notices?: readonly string[]; commit?: () => void }
  | {
    kind: 'task_instruction';
    task: string;
    /** The command path that produced it. */
    origin?: InteractiveResultSource;
    notices?: readonly string[];
    commit?: () => void;
  }
  | { kind: 'error'; message: string; retainedArtifactsMessage?: string; notices?: readonly string[]; commit?: () => void };

/** Commands the TUI settles itself, without contacting the provider. */
export type TuiLocalCommand =
  | { kind: 'cancel' }
  | { kind: 'execute'; task: string; origin?: InteractiveResultSource }
  | { kind: 'choose_action'; task: string; origin?: InteractiveResultSource }
  | { kind: 'resume_session' }
  /**
   * Something the caller has to run with the terminal to itself — a settings
   * menu, a workflow — after which the conversation picks up again. The id is
   * the caller's own name for it.
   */
  | {
    kind: 'handoff';
    id: TuiHandoffId;
    /** What was typed alongside the command, for the run that carries it out. */
    text?: string;
  }
  | { kind: 'paste_image' }
  | { kind: 'notice'; message: string; operationResult?: true };

export interface TuiConversation {
  /**
   * True when the line means an operation on the conversation rather than
   * something to say. A queue may merge what the user typed into one message,
   * and a command must never be merged into one — but a line that merely starts
   * with a slash (`/usr/bin/env is missing`) is text like any other.
   */
  isCommandLine(text: string): boolean;
  readonly lang: 'en' | 'ja';
  /** Which commands this run can offer, and which it refuses outright. */
  readonly commandAvailability: CommandAvailability;
  /** True when the mode records on its result which command path produced it. */
  readonly tracksResultSource: boolean;
  /**
   * Commands the TUI resolves on its own. Callers consult this before `submit`
   * so a local command never raises the thinking indicator.
   */
  resolveLocalCommand(text: string): TuiLocalCommand | null;
  /** Placeholders of stored images named by the text at the moment it was entered. */
  selectImages(text: string): readonly string[];
  /** Ctrl+C cleared this draft: a later line can no longer name its images, except those already sent or in `queued`. */
  withdrawImages(text: string, queued: readonly string[]): void;
  submit(input: TuiSubmitInput): Promise<TuiSubmission>;
  /** Summarize straight into a task instruction, skipping the chat turn. */
  createInstruction(input: TuiSubmitInput): Promise<TuiSubmission>;
  /** Continue from a session picked with /resume, or return a notice to show. */
  resumeSession(sessionId: string): Promise<string | undefined>;
  /** Current provider session held by the conversation. */
  getSessionId(): string | undefined;
  /**
   * Put a `/go` draft the user rejected back into the conversation, so the next
   * revision starts from what was proposed. Left out by a front-end whose
   * session keeps no transcript of its own (exec).
   */
  recordRejectedDraft?(task: string): void;
  recordOperationResult?(notice: string): void;
  /** Snapshot all user/assistant context needed by a recreated provider session. */
  snapshotHistory?(): readonly ConversationMessage[];
  /** Latest run confirmed by a successful task-state lookup in this conversation. */
  getReferenceRunSlug?(): string | undefined;
  /** Apply an effort override to future calls on the active session. */
  setEffort?(effort: string): void;
  /** Capture the clipboard image and return the placeholder to insert. */
  pasteClipboardImage(abortSignal: AbortSignal): Promise<string>;
  /** Refuse further images once the run ended, so a late save leaves no temp file. */
  sealImages(): void;
  /** Store an image the terminal pasted inline and return its placeholder. */
  saveInlineImage(image: PastedImage): Promise<string>;
}

export interface TuiConversationWithSourceContext extends TuiConversation {
  recordOperationResult(notice: string): void;
  /** Replace the Source Context without rebuilding the conversation. */
  setSourceContext(sourceContext: string): void;
  /** Current Source Context to retain when settings rebuild the conversation. */
  getSourceContext(): string | undefined;
}

export function createTuiConversation(options: TuiConversationOptions): TuiConversationWithSourceContext {
  const { ctx, strategy } = options.plan;
  const sentImages = options.sentImageAttachments ?? createSentImageAttachments(options.attachmentStore);

  const session = createConversationSession({
    cwd: options.cwd,
    interactiveSessionRecords: options.interactiveSessionRecords,
    outputMode: 'silent',
    ctx,
    undeliveredMessages: options.undeliveredMessages,
    strategy,
    formalSpec: strategy.formalSpec,
    formalSpecComments: strategy.formalSpecComments,
    modelCheckTimeoutSeconds: strategy.modelCheckTimeoutSeconds,
    ...(options.workflowContext ? { workflowContext: options.workflowContext } : {}),
    // `--continue` and `/resume` hand the TUI a live session with no local
    // transcript; summarizing it straight away has to work.
    summarizeResumedSession: true,
    ...(options.userMessage ? { initialUserMessage: options.userMessage } : {}),
    ...(options.handoffHistory && options.handoffHistory.length > 0
      ? { handoffHistory: options.handoffHistory }
      : {}),
    ...(options.persistSession === false ? { persistSession: false } : {}),
    ...(options.sourceContext ? { sourceContext: options.sourceContext } : {}),
    resolveImageAttachments: (prompt) =>
      resolvePromptImageAttachments(prompt, sentImages.list()),
  });

  const previousOrder = resolvePreviousOrder(strategy.previousOrderContent);
  let commandAvailability = createCommandAvailability(
    strategy,
    options.enableSettingsCommands === true,
    strategy.formalSpec === true,
  );

  return {
    lang: ctx.lang,
    get commandAvailability(): CommandAvailability {
      return commandAvailability;
    },
    // Only the modes that rewrite the task's `order.md` put the command path on
    // the result, exactly as in the readline loop.
    tracksResultSource: strategy.trackResultSource === true,

    isCommandLine(text: string): boolean {
      // The registry decides, not the leading character: `/go` is a command,
      // `/usr/bin/env is missing` is a sentence. A disabled `/verify` remains a
      // command line so it can produce the mode's unavailable notice locally.
      const trimmed = text.trim();
      return matchSlashCommand(trimmed, commandAvailability) !== null
        || isDisabledVerifyCommand(trimmed, commandAvailability);
    },

    recordRejectedDraft(task: string): void {
      session.recordRejectedDraft(task);
    },

    recordOperationResult(notice: string): void {
      session.recordOperationResult(notice);
    },

    snapshotHistory(): readonly ConversationMessage[] {
      return session.snapshotHistory();
    },

    getReferenceRunSlug(): string | undefined {
      return session.getReferenceRunSlug?.();
    },

    setEffort(effort: string): void {
      session.setEffort(effort);
    },

    setSourceContext(sourceContext: string): void {
      session.setSourceContext(sourceContext);
    },

    getSourceContext(): string | undefined {
      return session.getSourceContext();
    },

    selectImages(text: string): readonly string[] {
      return sentImages.select(text);
    },

    withdrawImages(text: string, queued: readonly string[]): void {
      sentImages.withdraw(text, queued);
    },

    resolveLocalCommand(text: string): TuiLocalCommand | null {
      const trimmed = text.trim();
      const match = matchSlashCommand(trimmed, commandAvailability);
      if (!match) {
        if (isDisabledVerifyCommand(trimmed, commandAvailability)) {
          return {
            kind: 'notice',
            message: getLabel('interactive.ui.verifyUnavailable', ctx.lang),
          };
        }
        return null;
      }
      switch (match.command) {
        case SlashCommand.Cancel:
          return { kind: 'cancel' };
        case SlashCommand.Accept: {
          const latest = session.getLatestAssistantMessage();
          return latest === null
            ? { kind: 'notice', message: getLabel('interactive.ui.acceptNoAssistant', ctx.lang) }
            : { kind: 'execute', task: latest, origin: 'accept' };
        }
        case SlashCommand.Replay:
          return previousOrder === undefined
            ? { kind: 'notice', message: getLabel('instruct.ui.replayNoOrder', ctx.lang) }
            : { kind: 'execute', task: previousOrder, origin: 'replay' };
        case SlashCommand.Retry: {
          if (strategy.enableAssistantRetryCommands === true) {
            return { kind: 'handoff', id: 'assistant-retry', text: match.text || undefined };
          }
          return previousOrder === undefined
            ? { kind: 'notice', message: getLabel('interactive.ui.retryNoOrder', ctx.lang), operationResult: true }
            : { kind: 'choose_action', task: previousOrder, origin: 'retry' };
        }
        case SlashCommand.Requeue:
          return { kind: 'handoff', id: 'assistant-requeue', text: match.text || undefined };
        case SlashCommand.Resume:
          return { kind: 'resume_session' };
        case SlashCommand.PasteImage:
          return { kind: 'paste_image' };
        case SlashCommand.Issue:
          return { kind: 'handoff', id: 'issue', text: match.text };
        case SlashCommand.Workflow:
        case SlashCommand.Mode:
        case SlashCommand.Provider:
          return match.text === ''
            ? { kind: 'handoff', id: TUI_HANDOFF_IDS[match.command] }
            : {
              kind: 'notice',
              message: getLabel('tui.errors.settingNoArguments', ctx.lang, { command: match.command }),
            };
        case SlashCommand.Model:
        case SlashCommand.Effort:
          return match.text !== ''
            ? { kind: 'handoff', id: TUI_HANDOFF_IDS[match.command], text: match.text }
            : {
              kind: 'notice',
              message: getLabel('tui.errors.settingValueRequired', ctx.lang, { command: match.command }),
              };
        case SlashCommand.Open:
          return { kind: 'handoff', id: 'open', text: match.text || undefined };
        case SlashCommand.Tell:
          return { kind: 'handoff', id: 'tell', text: match.text || undefined };
        case SlashCommand.Go:
        case SlashCommand.Setup:
        case SlashCommand.Verify:
          return null;
      }
    },

    async submit(input: TuiSubmitInput): Promise<TuiSubmission> {
      // This turn's own sinks, closed when the turn ends: a provider that keeps
      // streaming or reporting past its abort reaches a sink nobody is drawing
      // any more, never the turn that took its place.
      const notices: string[] = [];
      let turnEnded = false;
      let result: ConversationSessionResult;
      try {
        result = await session.handleUserMessage({
          text: input.text,
          abortSignal: input.abortSignal,
          // Installation prompts belong to the bare-terminal mount preparation.
          confirmManagedProvider: async () => false,
          onStream: (event) => {
            if (turnEnded) return;
            input.onStreamEvent?.(event);
            if (event.type === 'text') {
              input.onAssistantChunk(event.data.text);
            }
          },
          onNotice: (message) => {
            if (!turnEnded) {
              notices.push(message);
            }
          },
        });
      } finally {
        turnEnded = true;
      }

      switch (result.kind) {
        case 'assistant_response':
          return { kind: 'assistant_response', content: result.content, notices };
        case 'workflow_execution_requested':
          return { kind: 'task_instruction', task: result.task, origin: 'go', notices };
        case 'error':
          return {
            kind: 'error',
            message: describeSessionError(result.code, result.message, ctx.lang, result.retainedArtifactsMessage),
            ...(result.retainedArtifactsMessage === undefined ? {} : { retainedArtifactsMessage: result.retainedArtifactsMessage }),
            notices,
          };
      }
    },

    async createInstruction(input: TuiSubmitInput): Promise<TuiSubmission> {
      const notices: string[] = [];
      let turnEnded = false;
      let result: ConversationSessionResult;
      try {
        result = await session.createTaskInstruction({
          userNote: input.text.trim(),
          abortSignal: input.abortSignal,
          confirmManagedProvider: async () => false,
          onStream: (event) => {
            if (turnEnded) return;
            input.onStreamEvent?.(event);
            if (event.type === 'text') {
              input.onAssistantChunk(event.data.text);
            }
          },
          onNotice: (message) => {
            if (!turnEnded) {
              notices.push(message);
            }
          },
        });
      } finally {
        turnEnded = true;
      }
      if (result.kind === 'assistant_response') return { kind: result.kind, content: result.content, notices };
      return result.kind === 'workflow_execution_requested'
        ? { kind: 'task_instruction', task: result.task, origin: 'go', notices }
        : { kind: 'error', message: describeSessionError(result.code, result.message, ctx.lang), notices };
    },

    async resumeSession(sessionId: string): Promise<string | undefined> {
      if (await interactiveSessionExists(options.cwd, ctx.providerType, sessionId) === false) {
        options.interactiveSessionRecords?.discard({ provider: ctx.providerType, sessionId });
        session.setSessionId(undefined);
        return getLabel('interactive.resumeSessionFailed', ctx.lang);
      }
      if (strategy.resolveResumedSessionConfiguration) {
        const configuration = await strategy.resolveResumedSessionConfiguration();
        if (configuration === null) {
          return getLabel('interactive.ui.cancelled', ctx.lang);
        }
        session.setPromptConfiguration(configuration);
        commandAvailability = createCommandAvailability(
          strategy,
          options.enableSettingsCommands === true,
          configuration.formalSpec === true,
        );
      }
      session.setSessionId(sessionId);
      return undefined;
    },

    getSessionId(): string | undefined {
      return session.getSessionId();
    },

    pasteClipboardImage(abortSignal: AbortSignal): Promise<string> {
      return createClipboardImagePasteHandler(options.attachmentStore)(abortSignal);
    },

    sealImages(): void {
      options.attachmentStore.seal();
    },

    saveInlineImage(image: PastedImage): Promise<string> {
      return createImagePasteHandler(options.attachmentStore)(image);
    },
  };
}
