/**
 * Shared conversation loop for interactive modes (assistant & persona).
 *
 * Extracts the common patterns:
 * - Provider/session initialization
 * - Conversation loop (slash commands, AI messaging, /go summary)
 */

import chalk from 'chalk';
import {
  updatePersonaSession,
} from '../../infra/config/index.js';
import {
  createLogger,
  getErrorMessage,
  sanitizeTerminalText,
} from '../../shared/utils/index.js';
import { info, error, blankLine } from '../../shared/ui/index.js';
import { getLabel, getLabelObject } from '../../shared/i18n/index.js';
import { readPipedLine } from './lineEditor.js';
import { selectRecentSession } from './sessionSelector.js';
import { InteractiveSessionRecords } from './interactiveSessionRecords.js';
import { interactiveSessionExists } from './interactiveSessionExistence.js';
import { isDisabledVerifyCommand, matchSlashCommand } from './commandMatcher.js';
import {
  resolveFormalSpecCommandAvailability,
  type CommandAvailability,
} from './slashCommandRegistry.js';
import { SlashCommand } from '../../shared/constants.js';
import {
  type WorkflowContext,
  type InteractiveModeResult,
  type InteractiveUIText,
  type ConversationMessage,
  type InteractiveSeedInput,
  type PostSummaryAction,
  buildSummaryPrompt,
  selectPostSummaryAction,
} from './interactive.js';
import { callAIWithRetry, type CallAIResult, type SessionContext } from './aiCaller.js';
import {
  createInputLogMeta,
  createSessionLogMeta,
} from './conversationLogMeta.js';
import { resolvePreviousOrder } from './conversationPlan.js';
import { prependInitialPromptContext, type InlineUtteranceSource } from './promptSections.js';
import { prepareGoPrompt, readGoReply } from './grillSummary.js';
import { UndeliveredMessages } from './undeliveredMessages.js';
import type { PermissionMode } from '../../core/models/index.js';
import { AGENT_FAILURE_CATEGORIES } from '../../shared/types/agent-failure.js';
import type { InternalAgentIsolation } from '../../shared/types/provider.js';
import { runTellCommand } from './tellCommand.js';
import { resolveIssueCommand } from './issueCommand.js';
import type { ConversationDispatchOutcome } from './actionDispatcher.js';
import { createOperationMessage, prependOperationResults, runConversationOperation } from './operationFeedback.js';
import { runAssistantRetryCommand } from './assistantRetryCommand.js';
import {
  buildInteractiveResultWithAttachments,
  cleanupImageAttachmentStore,
  createSessionImageAttachmentStore,
  resolvePromptImageAttachments,
} from './imageAttachments.js';
import type { InteractiveImageAttachment } from './imageAttachments.js';
import {
  cleanupFormalSpecVerificationArtifacts,
  runFormalSpecVerification,
} from './formalSpecVerification.js';
import {
  buildFormalSpecGenerationPrompt,
  buildFormalSpecGenerationSystemPrompt,
  buildFormalSpecInterpretationPrompt,
  buildFormalSpecInterpretationSystemPrompt,
  getFormalSpecVerificationArtifactPaths,
  getFormalSpecRetainedArtifactsMessage,
} from './formalSpecPrompts.js';

export { type CallAIResult, type SessionContext, callAIWithRetry } from './aiCaller.js';

const log = createLogger('conversation-loop');

function findLatestAssistantMessage(history: ConversationMessage[]): ConversationMessage | undefined {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const message = history[i];
    if (message?.role === 'assistant' && !message.operationResult) {
      return message;
    }
  }
  return undefined;
}

export type { PostSummaryAction } from './interactive.js';

export interface SummaryPromptOptions {
  readonly userNoteSource?: InlineUtteranceSource;
  readonly history: ConversationMessage[];
  readonly hasSession: boolean;
  readonly lang: 'en' | 'ja';
  readonly noTranscriptNote: string;
  readonly conversationLabel: string;
  readonly workflowContext?: WorkflowContext;
  readonly sourceContext?: string;
  readonly promptContext?: string;
  readonly formalSpec: boolean;
  readonly formalSpecComments?: boolean;
  readonly userNote: string;
}

export type SummaryPromptBuilder = (options: SummaryPromptOptions) => string;

export interface NormalizedSummaryTask {
  readonly task: string;
  readonly attachments: readonly InteractiveImageAttachment[];
}

export type SummaryTaskNormalizer = (
  task: string,
  attachments: readonly InteractiveImageAttachment[],
) => NormalizedSummaryTask;

export interface ConversationPromptConfiguration {
  readonly systemPrompt: string;
  readonly formalSpec: boolean;
  readonly formalSpecComments?: boolean;
  readonly modelCheckTimeoutSeconds: number;
}

/** Strategy for customizing conversation loop behavior */
export interface ConversationStrategy {
  /** System prompt for AI calls */
  systemPrompt: string;
  /** Resolved formal specification mode for this conversation session. */
  formalSpec: boolean;
  /** Whether formal notation blocks must include natural-language meaning comments. */
  formalSpecComments?: boolean;
  /** Timeout for Quint model checking and Alloy verification stages, in seconds. */
  modelCheckTimeoutSeconds: number;
  /** Resolve prompt configuration after the user selects another session. */
  resolveResumedSessionConfiguration?: () => Promise<ConversationPromptConfiguration | null>;
  /** Resolve the prompt again immediately before a regular turn or /go summary. */
  resolveCurrentPromptConfiguration?: () => ConversationPromptConfiguration | Promise<ConversationPromptConfiguration>;
  /** Use the current conversation system prompt as /go's system prompt. */
  useCurrentSystemPromptForSummary?: boolean;
  /** Allowed tools for AI calls */
  /** Undefined delegates to native tools; an empty list is an explicit restriction. */
  allowedTools: string[] | undefined;
  /** Permission mode for AI calls. */
  permissionMode?: PermissionMode;
  /** Transform user message before sending to AI (e.g., policy injection) */
  transformPrompt: (userMessage: string, sourceContext?: string) => string;
  /** Intro message displayed at start */
  introMessage: string;
  /** Custom action selector (optional). If not provided, uses default selectPostSummaryAction. */
  selectAction?: (task: string, lang: 'en' | 'ja') => Promise<PostSummaryAction | null>;
  /** Action selector used for a generated /go proposal. */
  selectGoAction?: (task: string, lang: 'en' | 'ja') => Promise<PostSummaryAction | null>;
  /** Action selector used by /retry. */
  selectRetryAction?: (task: string, lang: 'en' | 'ja') => Promise<PostSummaryAction | null>;
  /** Dispatch a selected action and report whether it was cancelled. */
  dispatch?: (result: InteractiveModeResult) => Promise<ConversationDispatchOutcome>;
  /** Build a mode-specific /go prompt. */
  summaryPromptBuilder?: SummaryPromptBuilder;
  /** Normalize a generated summary and its attachments before confirmation. */
  normalizeSummaryTask?: SummaryTaskNormalizer;
  /** Offset newly pasted image placeholders after the canonical order's images. */
  initialImageAttachmentIndex?: number;
  /** Previous order.md content for /replay command (retry/instruct only) */
  previousOrderContent?: string;
  /** Enable /retry slash command (retry mode only) */
  enableRetryCommand?: boolean;
  /** Enable /open for a mode that can resolve a target run directory. */
  enableOpenCommand?: boolean;
  /** Explicit slash-command allowlist for modes with a guarded execution path. */
  enabledCommands?: readonly SlashCommand[];
  /** Enable the `/tell` command. */
  enableTellCommand?: boolean;
  /** Enable task requeue commands for assistant conversations. */
  enableAssistantRetryCommands?: boolean;
  /** Run to use as the initial `/tell` choice. */
  initialReferenceRunSlug?: string;
  /** Capability notice shown before the first user input. */
  mcpUnavailableNotice?: string;
  /** Context prepended to the first regular prompt in this conversation. */
  initialPromptContext?: string;
  /** Task/action content supplied to the first `/verify` generation call. */
  formalSpecInitialContext?: string;
  /** Context prepended to summary prompts. */
  summaryPromptContext?: string;
  /** Include the command source on returned results for task re-execution flows. */
  trackResultSource?: boolean;
}

/**
 * Run the shared conversation loop.
 *
 * Handles: EOF, /accept, /retry, /replay, /go (summary), /cancel, regular AI messaging.
 * The Strategy object controls system prompt, tool access, and prompt transformation.
 */
export async function runConversationLoop(
  cwd: string,
  ctx: SessionContext,
  strategy: ConversationStrategy,
  workflowContext: WorkflowContext | undefined,
  initialInput: InteractiveSeedInput | undefined,
): Promise<InteractiveModeResult> {
  const records = new InteractiveSessionRecords(cwd);
  await records.clean((provider, sessionId) => interactiveSessionExists(cwd, provider, sessionId));
  const initialUserMessage = initialInput?.userMessage;
  let shouldSendSeededContext = initialUserMessage !== undefined && ctx.sessionId === undefined;
  const formalSpecInitialContext = initialUserMessage ?? strategy.formalSpecInitialContext;
  const undeliveredMessages = new UndeliveredMessages();
  const history: ConversationMessage[] = initialUserMessage
    ? [{ role: 'user', content: initialUserMessage }]
    : [];
  let sourceContext = initialInput?.sourceContext;
  let issueContextReplacement: InteractiveModeResult['issueContextReplacement'];
  let referenceRunSlug = strategy.initialReferenceRunSlug;
  let shouldSendInitialPromptContext = !!strategy.initialPromptContext;
  let sessionId = ctx.sessionId;
  let unidentifiedInputs: string[] = [];
  let selectedResumePending = false;
  let activePromptConfiguration: ConversationPromptConfiguration = {
    systemPrompt: strategy.systemPrompt,
    formalSpec: strategy.formalSpec,
    formalSpecComments: strategy.formalSpecComments ?? true,
    modelCheckTimeoutSeconds: strategy.modelCheckTimeoutSeconds,
  };
  const refreshPromptConfiguration = async (): Promise<void> => {
    const resolved = await strategy.resolveCurrentPromptConfiguration?.();
    if (resolved === undefined) {
      return;
    }
    activePromptConfiguration = resolved;
  };
  const ui = getLabelObject<InteractiveUIText>('interactive.ui', ctx.lang);
  const conversationLabel = getLabel('interactive.conversationLabel', ctx.lang);
  const noTranscript = getLabel('interactive.noTranscript', ctx.lang);
  const attachmentStore = createSessionImageAttachmentStore(
    cwd,
    initialInput?.attachments,
    strategy.initialImageAttachmentIndex,
  );

  function buildResultWithAttachments(
    result: InteractiveModeResult,
    attachmentsOverride?: readonly InteractiveImageAttachment[],
  ): InteractiveModeResult {
    return buildInteractiveResultWithAttachments({
      ...result,
      ...(issueContextReplacement === undefined ? {} : { issueContextReplacement }),
    }, attachmentStore, attachmentsOverride);
  }

  try {
    info(strategy.introMessage);
    if (strategy.mcpUnavailableNotice !== undefined) {
      info(strategy.mcpUnavailableNotice);
    }
    if (sessionId) {
      info(ui.resume);
    }
    blankLine();

    interface ConversationAICall {
      readonly result: CallAIResult | null;
      readonly sessionId: string | undefined;
    }

    /** Call AI and optionally commit its provider session to this conversation. */
    async function callConversationAI(
      prompt: string,
      sysPrompt: string,
      tools: string[] | undefined,
      callOptions: {
        permissionMode?: PermissionMode;
        internalAgentIsolation?: InternalAgentIsolation;
        allowReadonlyFileRead?: boolean;
        readonlyFileReadPaths?: string[];
        disableSessionRetry?: boolean;
        persistSession?: boolean | (() => boolean);
        onAbort?: () => void;
        commitSession?: boolean;
        onSessionResumeFailure?: () => void;
      } = {},
      callSessionId = sessionId,
    ): Promise<ConversationAICall> {
      let imageAttachments: ReturnType<typeof resolvePromptImageAttachments>;
      try {
        imageAttachments = resolvePromptImageAttachments(prompt, attachmentStore.listAttachments());
      } catch (caught) {
        error(sanitizeTerminalText(caught instanceof Error ? caught.message : String(caught)));
        blankLine();
        return { result: null, sessionId: undefined };
      }
      const { result, sessionId: newSessionId } = await callAIWithRetry(
        prompt,
        sysPrompt,
        tools,
        cwd,
        {
          ...ctx,
          sessionId: callSessionId,
          ...(callOptions.disableSessionRetry === undefined
            ? {}
            : { disableSessionRetry: callOptions.disableSessionRetry }),
        },
        {
          imageAttachments,
          permissionMode: callOptions.permissionMode ?? strategy.permissionMode,
          ...(callOptions.internalAgentIsolation === undefined
            ? {}
            : { internalAgentIsolation: callOptions.internalAgentIsolation }),
          ...(callOptions.allowReadonlyFileRead ? { allowReadonlyFileRead: true } : {}),
          ...(callOptions.readonlyFileReadPaths === undefined
            ? {}
            : { readonlyFileReadPaths: callOptions.readonlyFileReadPaths }),
          ...(callOptions.persistSession === undefined ? {} : { persistSession: callOptions.persistSession }),
          ...(callOptions.onAbort === undefined ? {} : { onAbort: callOptions.onAbort }),
          ...(callOptions.onSessionResumeFailure === undefined ? {} : { onSessionResumeFailure: callOptions.onSessionResumeFailure }),
        },
      );
      if (callOptions.commitSession !== false) {
        sessionId = newSessionId;
      }
      return { result, sessionId: newSessionId };
    }

    if (sourceContext) {
      log.debug('Loaded initial input as source context without auto-submitting to AI', {
        ...createInputLogMeta(sourceContext, sessionId),
      });
    }

    async function handleSummaryAction(
      task: string,
      source: 'go' | 'retry',
      selector?: (task: string, lang: 'en' | 'ja') => Promise<PostSummaryAction | null>,
      normalize = false,
    ): Promise<InteractiveModeResult | null> {
      const normalized = normalize && strategy.normalizeSummaryTask
        ? strategy.normalizeSummaryTask(task, attachmentStore.listAttachments())
        : {
          task,
          attachments: attachmentStore.listAttachments(),
        };
      const actionSelector = selector
        ?? (source === 'go' ? strategy.selectGoAction : strategy.selectRetryAction)
        ?? strategy.selectAction;
      while (true) {
        const selectedAction = actionSelector
          ? await actionSelector(normalized.task, ctx.lang)
          : await selectPostSummaryAction(normalized.task, ui.proposed, ui, ctx.lang);
        if (selectedAction === 'continue' || selectedAction === null) {
          if (selectedAction === 'continue' && source === 'go') {
            history.push({ role: 'assistant', content: normalized.task });
          }
          info(ui.continuePrompt);
          return null;
        }
        log.info('Conversation action selected', { action: selectedAction, messageCount: history.length });
        const sourceMetadata = strategy.trackResultSource ? { source } : {};
        const result = buildResultWithAttachments(
          { action: selectedAction, task: normalized.task, ...sourceMetadata },
          normalized.attachments,
        );
        const dispatch = strategy.dispatch;
        if (dispatch !== undefined) {
          const dispatchOutcome = await runConversationOperation(result.action, ctx.lang, () => dispatch(result));
          history.push(createOperationMessage(dispatchOutcome.notice));
          info(dispatchOutcome.notice);
          return null;
        }
        return result;
      }
    }

    async function handleVerifyCommand(): Promise<void> {
      if (!activePromptConfiguration.formalSpec) {
        info(getLabel('interactive.ui.verifyUnavailable', ctx.lang));
        return;
      }
      process.stdin.pause();
      info(getLabel('interactive.ui.thinking', ctx.lang));
      const initialFormalSpecContext = sessionId === undefined && formalSpecInitialContext
        ? strategy.transformPrompt(formalSpecInitialContext, sourceContext)
        : undefined;
      const generationCall = await callConversationAI(
        buildFormalSpecGenerationPrompt(ctx.lang, initialFormalSpecContext),
        buildFormalSpecGenerationSystemPrompt(ctx.lang),
        [],
        {
          permissionMode: 'readonly',
          internalAgentIsolation: 'strict-readonly',
          disableSessionRetry: true,
          persistSession: false,
          commitSession: false,
        },
      );
      const generated = generationCall.result;
      if (!generated) {
        return;
      }
      if (!generated.success) {
        error(generated.content);
        blankLine();
        return;
      }

      let verification;
      const verificationAbortController = new AbortController();
      const abortVerification = (): void => {
        verificationAbortController.abort();
      };
      process.on('SIGINT', abortVerification);
      try {
        verification = await runFormalSpecVerification(
          generated.content,
          cwd,
          {
            abortSignal: verificationAbortController.signal,
            modelCheckTimeoutSeconds: activePromptConfiguration.modelCheckTimeoutSeconds,
          },
        );
      } catch (caught) {
        info(sanitizeTerminalText(caught instanceof Error ? caught.message : String(caught)));
        blankLine();
        return;
      } finally {
        process.removeListener('SIGINT', abortVerification);
      }
      try {
        if (!verification.verificationStarted) {
          sessionId = generationCall.sessionId;
          if (sessionId !== undefined) {
            updatePersonaSession(cwd, ctx.personaName, sessionId, ctx.providerType);
          }
          shouldSendInitialPromptContext = false;
          shouldSendSeededContext = false;
          history.push({ role: 'assistant', content: generated.content });
          info(verification.message ?? 'Formal specification verification failed.');
          blankLine();
          return;
        }

        const interpretationCall = await callConversationAI(
          buildFormalSpecInterpretationPrompt(verification, generated.content, ctx.lang),
          buildFormalSpecInterpretationSystemPrompt(ctx.lang, verification.artifactRetention?.status),
          ['Read'],
          {
            permissionMode: 'readonly',
            internalAgentIsolation: 'strict-readonly',
            allowReadonlyFileRead: true,
            readonlyFileReadPaths: getFormalSpecVerificationArtifactPaths(verification),
            disableSessionRetry: true,
            persistSession: false,
            commitSession: false,
          },
          generationCall.sessionId,
        );
        const interpreted = interpretationCall.result;
        if (!interpreted) {
          return;
        }
        if (!interpreted.success) {
          error(interpreted.content);
          blankLine();
          return;
        }

        sessionId = interpretationCall.sessionId ?? generationCall.sessionId;
        if (sessionId !== undefined) {
          updatePersonaSession(cwd, ctx.personaName, sessionId, ctx.providerType);
        }
        shouldSendInitialPromptContext = false;
        shouldSendSeededContext = false;
        history.push(
          { role: 'assistant', content: generated.content },
          { role: 'assistant', content: interpreted.content },
        );
        blankLine();
      } finally {
        const retainedArtifactsMessage = getFormalSpecRetainedArtifactsMessage(verification, ctx.lang);
        if (retainedArtifactsMessage !== undefined) {
          info(sanitizeTerminalText(retainedArtifactsMessage));
          blankLine();
        }
        cleanupFormalSpecVerificationArtifacts(verification);
      }
    }

    let commandAvailability: CommandAvailability = resolveFormalSpecCommandAvailability({
      enableRetryCommand: strategy.enableRetryCommand,
      hasPreviousOrder: resolvePreviousOrder(strategy.previousOrderContent) !== undefined,
      ...(strategy.enableTellCommand === undefined
        ? {}
        : { enableTellCommand: strategy.enableTellCommand }),
      ...(strategy.enableAssistantRetryCommands === undefined
        ? {}
        : { enableAssistantRetryCommands: strategy.enableAssistantRetryCommands }),
      ...(strategy.enableOpenCommand === true ? { enableOpenCommand: true } : {}),
      enabledCommands: strategy.enabledCommands,
    }, activePromptConfiguration.formalSpec);

    while (true) {
      const input = await readPipedLine(chalk.green('> '));

      if (input === null) {
        blankLine();
        info(ui.cancelled);
        return buildResultWithAttachments({ action: 'cancel', task: '' });
      }

      const trimmed = input.trim();

      if (!trimmed) {
        continue;
      }

      const match = matchSlashCommand(trimmed, commandAvailability);

      // No slash command detected, treat as regular message
      if (!match) {
        if (isDisabledVerifyCommand(trimmed, commandAvailability)) {
          info(getLabel('interactive.ui.verifyUnavailable', ctx.lang));
          continue;
        }
        let recordedSessionId = sessionId;
        let inputRevision: number | undefined;
        if (recordedSessionId === undefined) {
          unidentifiedInputs = [...unidentifiedInputs, input].slice(-3);
        } else {
          inputRevision = records.recordInput({ provider: ctx.providerType, sessionId: recordedSessionId, input });
        }
        if (strategy.resolveCurrentPromptConfiguration !== undefined) {
          await refreshPromptConfiguration();
        }
        history.push({ role: 'user', content: trimmed });
        const delivery = undeliveredMessages.begin(trimmed);
        log.debug('Sending to AI', {
          messageCount: history.length,
          ...createSessionLogMeta(sessionId),
        });
        process.stdin.pause();
        info(getLabel('interactive.ui.thinking', ctx.lang));

        const promptWithTransform = prependInitialPromptContext(
          prependInitialPromptContext(
            prependOperationResults(strategy.transformPrompt(delivery.prompt, sourceContext), history, ctx.lang),
            shouldSendInitialPromptContext ? strategy.initialPromptContext : undefined,
          ),
          shouldSendSeededContext ? initialUserMessage : undefined,
        );
        let resumeFailed = false;
        const selectedSessionId = selectedResumePending ? sessionId : undefined;
        const { result, sessionId: newSessionId } = await callConversationAI(
          promptWithTransform,
          activePromptConfiguration.systemPrompt,
          strategy.allowedTools,
          {
            commitSession: false,
            persistSession: () => !delivery.interrupted,
            onAbort: () => delivery.interrupt(),
            ...(selectedSessionId === undefined ? {} : { onSessionResumeFailure: () => {
              if (delivery.interrupted || !selectedResumePending || sessionId !== selectedSessionId) return;
              resumeFailed = true;
              records.discard({ provider: ctx.providerType, sessionId: selectedSessionId });
              unidentifiedInputs = [...unidentifiedInputs, input].slice(-3);
              info(getLabel('interactive.resumeSessionFailed', ctx.lang));
            } }),
          },
        );
        if (delivery.interrupted) {
          continue;
        }
        if (result?.failureCategory === AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED) {
          delivery.fail();
          error(result.content);
          blankLine();
          history.pop();
          continue;
        }
        sessionId = newSessionId;
        selectedResumePending = false;
        if (sessionId !== undefined && recordedSessionId !== sessionId) {
          recordedSessionId = sessionId;
          if (unidentifiedInputs.length > 0) {
            for (const pendingInput of unidentifiedInputs) {
              inputRevision = records.recordInput({ provider: ctx.providerType, sessionId, input: pendingInput });
            }
            unidentifiedInputs = [];
          } else {
            inputRevision = records.recordInput({ provider: ctx.providerType, sessionId, input });
          }
        }
        if (result) {
          shouldSendInitialPromptContext = false;
          shouldSendSeededContext = false;
          if (result.referenceRunSlug !== undefined) {
            referenceRunSlug = result.referenceRunSlug;
          }
          if (!result.success) {
            delivery.fail();
            if (resumeFailed) {
              error(result.content);
              blankLine();
              history.pop();
              continue;
            }
            error(result.content);
            blankLine();
            history.pop();
            return buildResultWithAttachments({ action: 'cancel', task: '' });
          }
          delivery.complete();
          history.push({ role: 'assistant', content: result.content });
          if (sessionId !== undefined && inputRevision !== undefined) {
            records.recordResponse({ provider: ctx.providerType, sessionId, inputRevision, response: result.content });
          }
          blankLine();
        } else {
          delivery.fail();
          history.pop();
        }
        continue;
      }

      switch (match.command) {
        case SlashCommand.Accept: {
          const assistantMessage = findLatestAssistantMessage(history);
          if (!assistantMessage) {
            info(ui.acceptNoAssistant);
            continue;
          }
          return buildResultWithAttachments({
            action: 'execute',
            task: assistantMessage.content,
            ...(strategy.trackResultSource ? { source: 'accept' as const } : {}),
          });
        }

        case SlashCommand.Verify: {
          await handleVerifyCommand();
          continue;
        }

        case SlashCommand.Retry: {
          if (strategy.enableAssistantRetryCommands === true) {
            const notice = await runAssistantRetryCommand({
              cwd,
              lang: ctx.lang,
              command: 'retry',
              inlineText: match.text,
              history: [...history],
              sessionContext: { ...ctx, sessionId },
              workflowContext,
              ...(sourceContext === undefined ? {} : { sourceContext }),
              ...(strategy.summaryPromptContext === undefined
                ? {}
                : { promptContext: strategy.summaryPromptContext }),
              formalSpec: activePromptConfiguration.formalSpec,
              formalSpecComments: activePromptConfiguration.formalSpecComments,
              conversationLabel,
              noTranscriptNote: noTranscript,
            });
            info(notice);
            history.push(createOperationMessage(notice));
            continue;
          }
          const retryOrder = resolvePreviousOrder(strategy.previousOrderContent);
          if (retryOrder === undefined) {
            info(ui.retryNoOrder);
            history.push(createOperationMessage(ui.retryNoOrder));
            continue;
          }
          log.info('Retry command — using previous order.md');
          const selectedAction = strategy.selectRetryAction
            ? await handleSummaryAction(retryOrder, 'retry', strategy.selectRetryAction)
            : await handleSummaryAction(retryOrder, 'retry');
          if (selectedAction === null) {
            continue;
          }
          return selectedAction;
        }

        case SlashCommand.Requeue: {
          const notice = await runAssistantRetryCommand({
            cwd,
            lang: ctx.lang,
            command: 'requeue',
            inlineText: match.text,
            history: [...history],
            sessionContext: { ...ctx, sessionId },
            workflowContext,
            ...(sourceContext === undefined ? {} : { sourceContext }),
            ...(strategy.summaryPromptContext === undefined
              ? {}
              : { promptContext: strategy.summaryPromptContext }),
            formalSpec: activePromptConfiguration.formalSpec,
            formalSpecComments: activePromptConfiguration.formalSpecComments,
            conversationLabel,
            noTranscriptNote: noTranscript,
          });
          info(notice);
          history.push(createOperationMessage(notice));
          continue;
        }

        case SlashCommand.Go: {
          if (strategy.resolveCurrentPromptConfiguration !== undefined) {
            await refreshPromptConfiguration();
          }
          const userNote = match.text;
          const baseSummaryPrompt = strategy.summaryPromptBuilder
            ? strategy.summaryPromptBuilder({
              history,
              hasSession: !!sessionId,
              lang: ctx.lang,
              noTranscriptNote: noTranscript,
              conversationLabel,
              workflowContext,
              sourceContext,
              promptContext: strategy.summaryPromptContext,
              formalSpec: activePromptConfiguration.formalSpec,
              formalSpecComments: activePromptConfiguration.formalSpecComments ?? true,
              userNote,
            })
            : buildSummaryPrompt(
              history,
              !!sessionId,
              ctx.lang,
              noTranscript,
              conversationLabel,
              workflowContext,
              sourceContext,
              strategy.summaryPromptContext,
              activePromptConfiguration.formalSpec,
              activePromptConfiguration.formalSpecComments ?? true,
              userNote,
            );
          const summaryPrompt = prepareGoPrompt(baseSummaryPrompt, ctx.personaName, ctx.lang);
          if (!summaryPrompt) {
            info(ui.noConversation);
            continue;
          }
          process.stdin.pause();
          info(getLabel('interactive.ui.creatingInstruction', ctx.lang));
          let summaryImageAttachments: ReturnType<typeof resolvePromptImageAttachments>;
          try {
            summaryImageAttachments = resolvePromptImageAttachments(summaryPrompt, attachmentStore.listAttachments());
          } catch (caught) {
            error(sanitizeTerminalText(caught instanceof Error ? caught.message : String(caught)));
            blankLine();
            continue;
          }
          // Summary AI must not inherit the conversation session to avoid chat-mode behavior.
          const { result: summaryResult } = await callAIWithRetry(
            summaryPrompt,
            strategy.useCurrentSystemPromptForSummary
              ? activePromptConfiguration.systemPrompt
              : summaryPrompt,
            strategy.allowedTools,
            cwd,
            { ...ctx, sessionId: undefined },
            {
              imageAttachments: summaryImageAttachments,
              permissionMode: strategy.permissionMode,
              persistSession: false,
            },
          );
          if (!summaryResult) {
            info(ui.summarizeFailed);
            continue;
          }
          if (!summaryResult.success) {
            error(summaryResult.content);
            blankLine();
            return buildResultWithAttachments({ action: 'cancel', task: '' });
          }
          const reply = readGoReply(summaryResult.content, ctx.personaName, userNote);
          if (reply.question !== undefined) {
            history.push(...reply.messages);
            info(sanitizeTerminalText(reply.question));
            continue;
          }
          const { task } = reply;
          const selectedAction = await handleSummaryAction(task, 'go', strategy.selectGoAction, true);
          if (selectedAction === null) {
            continue;
          }
          return selectedAction;
        }

        case SlashCommand.Replay: {
          const replayOrder = resolvePreviousOrder(strategy.previousOrderContent);
          if (replayOrder === undefined) {
            const replayNoOrder = getLabel('instruct.ui.replayNoOrder', ctx.lang);
            info(replayNoOrder);
            continue;
          }
          log.info('Replay command');
          return buildResultWithAttachments({
            action: 'execute',
            task: replayOrder,
            ...(strategy.trackResultSource ? { source: 'replay' as const } : {}),
          });
        }

        case SlashCommand.Cancel: {
          info(ui.cancelled);
          return buildResultWithAttachments({ action: 'cancel', task: '' });
        }

        case SlashCommand.Issue: {
          try {
            const resolved = resolveIssueCommand(cwd, match.text, ctx.lang);
            sourceContext = resolved.sourceContext;
            issueContextReplacement = {
              ...(resolved.issueNumber === undefined ? {} : { issueNumber: resolved.issueNumber }),
            };
            info(resolved.notice);
          } catch (caught) {
            error(sanitizeTerminalText(getErrorMessage(caught)));
          }
          blankLine();
          continue;
        }

        case SlashCommand.Tell: {
          const notice = await runTellCommand({
            cwd,
            lang: ctx.lang,
            inlineText: match.text,
            history: [...history],
            sessionContext: ctx,
            ...(referenceRunSlug === undefined ? {} : { preferredRunSlug: referenceRunSlug }),
          });
          info(notice);
          history.push(createOperationMessage(notice));
          continue;
        }

        case SlashCommand.Resume: {
          const selectedId = await selectRecentSession(cwd, ctx.lang, ctx.providerType, records);
          if (selectedId) {
            if (await interactiveSessionExists(cwd, ctx.providerType, selectedId) === false) {
              records.discard({ provider: ctx.providerType, sessionId: selectedId });
              sessionId = undefined;
              unidentifiedInputs = [];
              selectedResumePending = false;
              info(getLabel('interactive.resumeSessionFailed', ctx.lang));
              continue;
            }
            if (strategy.resolveResumedSessionConfiguration) {
              const configuration = await strategy.resolveResumedSessionConfiguration();
              if (configuration === null) {
                continue;
              }
              activePromptConfiguration = configuration;
              commandAvailability = resolveFormalSpecCommandAvailability(
                commandAvailability,
                activePromptConfiguration.formalSpec,
              );
            }
            sessionId = selectedId;
            unidentifiedInputs = [];
            selectedResumePending = true;
            info(getLabel('interactive.resumeSessionLoaded', ctx.lang));
          }
          continue;
        }

        case SlashCommand.PasteImage: {
          info(ui.pasteImageUnavailable);
          continue;
        }
      }
    }
  } catch (caught) {
    cleanupImageAttachmentStore(attachmentStore);
    throw caught;
  }
}
