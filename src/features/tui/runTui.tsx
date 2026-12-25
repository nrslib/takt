import {
  getWorkflowDescription,
  loadPersonaSessions,
} from '../../infra/config/index.js';
import { resolvePersonaSessionId } from '../../infra/config/project/sessionStore.js';
import { INTERACTIVE_MODES, type InteractiveMode } from '../../core/models/index.js';
import type { ProviderType } from '../../infra/providers/index.js';
import { resolveProviderAlias } from '../../shared/types/provider.js';
import { getLabel, getLabelObject } from '../../shared/i18n/index.js';
import { getErrorMessage, sanitizeTerminalText } from '../../shared/utils/index.js';
import { determineWorkflow } from '../tasks/index.js';
import type { TaskExecutionOptions } from '../tasks/execute/types.js';
import { getAssistantSessionPersona } from '../interactive/assistantMode.js';
import { ProviderNotConfiguredError } from '../interactive/sessionInitialization.js';
import { resolveAssistantProviderModel } from '../interactive/assistantConfig.js';
import {
  createAssistantConversationPlan,
  createPersonaConversationPlan,
  type ConversationPlan,
  type InitialTaskContext,
} from '../interactive/conversationPlan.js';
import type { ConversationMessage } from '../interactive/interactiveApplication.js';
import {
  buildInteractiveResultWithAttachments,
  cleanupImageAttachmentStore,
  cleanupImageAttachmentStoreOnProcessExit,
  createSentImageAttachments,
  createSessionImageAttachmentStore,
} from '../interactive/imageAttachments.js';
import {
  createPostSummaryActionSelector,
  type PostSummaryAction,
  type SummaryActionValue,
} from '../interactive/interactive-summary.js';
import type { TaskHistorySummaryItem } from '../interactive/interactive-summary-types.js';
import { selectInteractiveMode } from '../interactive/modeSelection.js';
import { selectInteractiveProvider } from '../interactive/providerSelection.js';
import { runTellCommand } from '../interactive/tellCommand.js';
import { UndeliveredMessages } from '../interactive/undeliveredMessages.js';
import { runAssistantRetryCommand } from '../interactive/assistantRetryCommand.js';
import { resolveTaskStateMcp } from '../interactive/taskStateMcp.js';
import type { InteractiveModeResult, InteractiveUIText } from '../interactive/interactive.js';
import { resolveIssueCommand } from '../interactive/issueCommand.js';
import {
  resolveFormalSpecConfiguration,
  resolveFormalSpecConfigurationWithoutPrompt,
  type ResolvedFormalSpecConfiguration,
} from '../interactive/taskInstructionFormat.js';
import { runTuiConversation } from './conversationRunner.js';
import { InteractiveSessionRecords } from '../interactive/interactiveSessionRecords.js';
import { interactiveSessionExists } from '../interactive/interactiveSessionExistence.js';
import { runConversationOperation } from '../interactive/operationFeedback.js';
import type { ConversationDispatchOutcome } from '../interactive/actionDispatcher.js';
import { handOverAttachments } from './attachmentHandover.js';
import type { TranscriptEntry } from './TranscriptEntryView.js';
import {
  createTuiConversation,
  type TuiConversation,
  type TuiConversationWithSourceContext,
  type TuiHandoffId,
  type TuiSubmitInput,
  type TuiSubmission,
} from './tuiConversation.js';
import { describeSessionModel } from './tuiSetup.js';

type WorkflowSummary = ReturnType<typeof getWorkflowDescription>;

export interface RunTuiOptions {
  cwd: string;
  lang: 'en' | 'ja';
  workflowId?: string;
  getWorkflowSystemCommandsPolicy?: () => import('../../core/models/config-types.js').WorkflowSystemCommandsConfig | undefined;
  previewCount: number | undefined;
  agentOverrides?: TaskExecutionOptions;
  taskHistory: TaskHistorySummaryItem[];
  userMessage?: string;
  /** Run selected by `takt list`, used as the initial conversation reference. */
  initialTellRunSlug?: string;
  /** Lightweight task metadata selected by `takt list`; reports are not loaded. */
  initialTaskContext?: InitialTaskContext;
  sourceContext?: string;
  excludeActions?: readonly SummaryActionValue[];
  continueSession?: boolean;
  dispatch?: (
    workflowId: string,
    result: InteractiveModeResult,
  ) => Promise<ConversationDispatchOutcome>;
}

export type TuiRunResult =
  | { kind: 'cancelled' }
  | { kind: 'selected'; workflowId: string; result: InteractiveModeResult };

export async function runTui(options: RunTuiOptions): Promise<TuiRunResult> {
  const records = new InteractiveSessionRecords(options.cwd);
  const attachmentStore = createSessionImageAttachmentStore(options.cwd);
  // Kept for the whole run so a rebuilt conversation still knows which images
  // the user sent earlier.
  const sentImageAttachments = createSentImageAttachments(attachmentStore);
  const releaseExitCleanup = cleanupImageAttachmentStoreOnProcessExit(attachmentStore);
  let handedOver = false;
  const summaryUi = getLabelObject<InteractiveUIText>('interactive.ui', options.lang);
  const selectAction = createPostSummaryActionSelector(
    summaryUi.proposed,
    summaryUi,
    options.lang,
    options.excludeActions ?? [],
  );
  const chooseAction = async (
    task: string,
  ): Promise<{ action: PostSummaryAction; task: string } | null> => {
    const action = await selectAction(task);
    return action === null ? null : { action, task };
  };

  function agentProviderOverrides(): { provider?: ProviderType; model?: string } {
    return {
      ...(options.agentOverrides?.provider
        ? { provider: options.agentOverrides.provider as ProviderType }
        : {}),
      ...(options.agentOverrides?.model ? { model: options.agentOverrides.model } : {}),
    };
  }

  function resolveContinuedSession(
    mode: InteractiveMode,
  ): { sessionId: string | undefined; notice: string | null } {
    if (options.continueSession !== true || (mode !== 'assistant' && mode !== 'grill-me')) {
      return { sessionId: undefined, notice: null };
    }
    const { provider } = resolveAssistantProviderModel(options.cwd, agentProviderOverrides());
    if (!provider) {
      throw new ProviderNotConfiguredError();
    }
    const saved = resolvePersonaSessionId(
      loadPersonaSessions(options.cwd, provider),
      getAssistantSessionPersona(mode),
      provider,
    );
    return saved
      ? { sessionId: saved, notice: getLabel('interactive.ui.resume', options.lang) }
      : { sessionId: undefined, notice: getLabel('interactive.continueNoSession', options.lang) };
  }

  function workflowContext(description: WorkflowSummary) {
    return {
      name: description.name,
      description: description.description,
      workflowStructure: description.workflowStructure,
      stepPreviews: description.stepPreviews,
      taskHistory: options.taskHistory,
    };
  }

  function buildInitialEntries(
    plan: ConversationPlan,
    personaFallback: boolean,
    resumeNotice: string | null,
  ): TranscriptEntry[] {
    const entries: TranscriptEntry[] = [{
      role: 'system',
      content: plan.strategy.introMessage,
    }];
    if (resumeNotice !== null) {
      entries.push({ role: 'system', content: resumeNotice });
    }
    if (plan.strategy.mcpUnavailableNotice !== undefined) {
      entries.push({ role: 'system', content: plan.strategy.mcpUnavailableNotice });
    }
    if (personaFallback) {
      entries.push({
        role: 'system',
        content: getLabel('interactive.ui.personaFallback', options.lang),
      });
    }
    if (options.userMessage) {
      entries.push({ role: 'user', content: options.userMessage });
    }
    return entries;
  }

  try {
    const initialWorkflowId = await determineWorkflow(options.cwd, options.workflowId);
    if (initialWorkflowId === null) {
      cleanupImageAttachmentStore(attachmentStore);
      return { kind: 'cancelled' };
    }
    const initialMode = await selectInteractiveMode(options.lang, INTERACTIVE_MODES);
    if (initialMode === null) {
      cleanupImageAttachmentStore(attachmentStore);
      return { kind: 'cancelled' };
    }

    let selectedWorkflowId = initialWorkflowId;
    let activeWorkflowId = initialWorkflowId;
    let selectedMode = initialMode;
    const startupOverrides = agentProviderOverrides();
    let selectedProvider = startupOverrides.provider;
    let selectedModel = startupOverrides.model;
    let selectedEffort: string | undefined;
    let temporaryProviderActive = false;
    let temporaryModelActive = false;
    let formalSpecConfiguration: ResolvedFormalSpecConfiguration | undefined;
    let currentPlan: ConversationPlan;
    let currentWorkflowContext: ReturnType<typeof workflowContext> | undefined;
    let currentConversation: TuiConversationWithSourceContext;
    let issueContextReplacement: InteractiveModeResult['issueContextReplacement'];
    const undeliveredMessages = new UndeliveredMessages();
    let pendingRebuild = false;
    let pendingProviderModel: { model: string | undefined } | undefined;
    let referenceRunSlug = options.initialTellRunSlug;
    let pendingHandoffHistory: readonly ConversationMessage[] | undefined;

    async function createCurrentConversation(
      initial: boolean,
      handoffHistory?: readonly ConversationMessage[],
    ): Promise<{ initialEntries: readonly TranscriptEntry[] }> {
      const workflowPreviewOverrides = startupOverrides.provider || startupOverrides.model
        ? {
            ...(startupOverrides.provider ? { provider: startupOverrides.provider } : {}),
            ...(startupOverrides.model ? { model: startupOverrides.model } : {}),
          }
        : undefined;
      const firstStepOverrides = temporaryProviderActive && selectedProvider
        ? { provider: selectedProvider }
        : undefined;
      const workflowSystemCommandsPolicy = options.getWorkflowSystemCommandsPolicy?.();
      const description = getWorkflowDescription(
        selectedWorkflowId,
        options.cwd,
        options.previewCount,
        options.cwd,
        workflowPreviewOverrides,
        firstStepOverrides,
        ...(workflowSystemCommandsPolicy === undefined ? [] : [workflowSystemCommandsPolicy]),
      );
      const context = workflowContext(description);
      currentWorkflowContext = context;
      const personaFallback = selectedMode === 'persona' && description.firstStep === undefined;
      const usePersonaPlan = selectedMode === 'persona' && description.firstStep !== undefined;
      if (!usePersonaPlan && formalSpecConfiguration === undefined) {
        formalSpecConfiguration = await resolveFormalSpecConfiguration(options.cwd);
      }
      const continued = initial
        ? resolveContinuedSession(selectedMode)
        : { sessionId: undefined, notice: null };
      const overrides = {
        ...(selectedProvider ? { provider: selectedProvider } : {}),
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(selectedEffort ? { effort: selectedEffort } : {}),
        ...(!initial && selectedProvider === undefined
          ? { resolvedSessionContext: currentPlan.ctx }
          : {}),
        ...((temporaryProviderActive || temporaryModelActive || selectedEffort !== undefined)
          ? { disableSessionRetry: true }
          : {}),
      };
      let nextPlan: ConversationPlan;
      if (!initial) {
        referenceRunSlug = currentConversation.getReferenceRunSlug?.() ?? referenceRunSlug;
      }
      const resolvedModelCheckTimeoutSeconds = formalSpecConfiguration?.modelCheckTimeoutSeconds
        ?? resolveFormalSpecConfigurationWithoutPrompt(options.cwd).modelCheckTimeoutSeconds;
      const overridesWithTimeout = {
        ...overrides,
        modelCheckTimeoutSeconds: resolvedModelCheckTimeoutSeconds,
      };
      if (usePersonaPlan) {
        nextPlan = createPersonaConversationPlan(options.cwd, description.firstStep!, overridesWithTimeout);
      } else {
        if (formalSpecConfiguration === undefined) {
          throw new Error('Formal specification configuration is required for assistant mode');
        }
        nextPlan = createAssistantConversationPlan(options.cwd, {
          assistantMode: selectedMode === 'grill-me' ? 'grill-me' : 'assistant',
          formalSpec: formalSpecConfiguration.mode,
          formalSpecComments: formalSpecConfiguration.comments,
          resolveResumedFormalSpecConfiguration: () => resolveFormalSpecConfiguration(options.cwd, { allowCancel: true }),
          workflowContext: context,
          ...(options.initialTaskContext
            ? { initialTaskContext: options.initialTaskContext }
            : {}),
          ...(referenceRunSlug === undefined
            ? {}
            : { initialReferenceRunSlug: referenceRunSlug }),
          ...overridesWithTimeout,
          ...(continued.sessionId ? { sessionId: continued.sessionId } : {}),
        });
      }
      const currentSourceContext = initial || currentConversation === undefined
        ? options.sourceContext
        : currentConversation.getSourceContext() ?? options.sourceContext;
      const nextConversation = createTuiConversation({
        cwd: options.cwd,
        interactiveSessionRecords: records,
        undeliveredMessages,
        plan: nextPlan,
        workflowContext: context,
        attachmentStore,
        sentImageAttachments,
        enableSettingsCommands: true,
        ...(initial && options.userMessage ? { userMessage: options.userMessage } : {}),
        ...(handoffHistory ? { handoffHistory } : {}),
        ...((temporaryProviderActive || temporaryModelActive)
          ? { persistSession: false }
          : {}),
        ...(currentSourceContext ? { sourceContext: currentSourceContext } : {}),
      });
      currentPlan = nextPlan;
      currentConversation = nextConversation;
      activeWorkflowId = selectedWorkflowId;
      return {
        initialEntries: initial
          ? buildInitialEntries(nextPlan, personaFallback, continued.notice)
          : [],
      };
    }

    function requestRebuild(): void {
      if (!pendingRebuild) {
        pendingHandoffHistory = currentConversation.snapshotHistory?.() ?? [];
      }
      pendingRebuild = true;
    }

    async function ensureCurrentConversation(): Promise<string | undefined> {
      if (!pendingRebuild) {
        return undefined;
      }
      const history = pendingHandoffHistory;
      try {
        await createCurrentConversation(false, history);
        pendingProviderModel = undefined;
        return undefined;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return getLabel('tui.errors.conversationRebuildFailed', options.lang, { error: message });
      } finally {
        pendingRebuild = false;
        pendingHandoffHistory = undefined;
      }
    }

    function describeDisplayedSessionModel(): string {
      if (!pendingRebuild) {
        return describeSessionModel(currentPlan.ctx);
      }
      // Rebuild is lazy: show explicit setting overrides while the current plan remains active.
      const pendingContext = {
        ...currentPlan.ctx,
        ...(pendingProviderModel !== undefined && selectedProvider !== undefined
          ? {
            providerType: selectedProvider,
            model: pendingProviderModel.model,
          }
          : {}),
        ...(temporaryModelActive ? { model: selectedModel } : {}),
      };
      return describeSessionModel(pendingContext);
    }

    const conversationFacade: TuiConversation & Pick<TuiConversationWithSourceContext, 'recordOperationResult'> = {
      get lang() {
        return currentConversation.lang;
      },
      get commandAvailability() {
        return currentConversation.commandAvailability;
      },
      get tracksResultSource() {
        return currentConversation.tracksResultSource;
      },
      isCommandLine(text: string): boolean {
        return currentConversation.isCommandLine(text);
      },
      resolveLocalCommand(text: string) {
        return currentConversation.resolveLocalCommand(text);
      },
      selectImages(text: string) {
        return currentConversation.selectImages(text);
      },
      withdrawImages(text: string, queued: readonly string[]) {
        currentConversation.withdrawImages(text, queued);
      },
      async submit(input: TuiSubmitInput): Promise<TuiSubmission> {
        const rebuildError = await ensureCurrentConversation();
        if (rebuildError !== undefined) {
          return { kind: 'error', message: rebuildError };
        }
        sentImageAttachments.record(input.images ?? []);
        return currentConversation.submit(input);
      },
      async createInstruction(input: TuiSubmitInput): Promise<TuiSubmission> {
        const rebuildError = await ensureCurrentConversation();
        if (rebuildError !== undefined) {
          return { kind: 'error', message: rebuildError };
        }
        sentImageAttachments.record(input.images ?? []);
        return currentConversation.createInstruction(input);
      },
      async resumeSession(sessionId: string): Promise<string | undefined> {
        const rebuildError = await ensureCurrentConversation();
        if (rebuildError !== undefined) {
          return rebuildError;
        }
        return currentConversation.resumeSession(sessionId);
      },
      getSessionId(): string | undefined {
        return currentConversation.getSessionId();
      },
      recordRejectedDraft(task: string): void {
        currentConversation.recordRejectedDraft?.(task);
      },
      recordOperationResult(notice: string): void {
        currentConversation.recordOperationResult(notice);
      },
      snapshotHistory(): readonly ConversationMessage[] {
        return currentConversation.snapshotHistory?.() ?? [];
      },
      setEffort(effort: string): void {
        currentConversation.setEffort?.(effort);
      },
      pasteClipboardImage(abortSignal: AbortSignal): Promise<string> {
        return currentConversation.pasteClipboardImage(abortSignal);
      },
      sealImages(): void {
        currentConversation.sealImages();
      },
      saveInlineImage(image) {
        return currentConversation.saveInlineImage(image);
      },
    };

    async function handleHandoff(id: TuiHandoffId, text: string) {
      switch (id) {
        case 'issue': {
          try {
            const resolved = resolveIssueCommand(options.cwd, text, options.lang);
            currentConversation.setSourceContext(resolved.sourceContext);
            issueContextReplacement = {
              ...(resolved.issueNumber === undefined ? {} : { issueNumber: resolved.issueNumber }),
            };
            return { kind: 'continue' as const, notice: resolved.notice };
          } catch (caught) {
            return {
              kind: 'continue' as const,
              notice: sanitizeTerminalText(getErrorMessage(caught)),
            };
          }
        }
        case 'workflow': {
          const workflowSystemCommandsPolicy = options.getWorkflowSystemCommandsPolicy?.();
          const workflowId = await determineWorkflow(options.cwd, undefined, ...(workflowSystemCommandsPolicy === undefined ? [] : [workflowSystemCommandsPolicy]));
          if (workflowId !== null && workflowId !== selectedWorkflowId) {
            selectedWorkflowId = workflowId;
            requestRebuild();
          }
          break;
        }
        case 'mode': {
          const mode = await selectInteractiveMode(options.lang, INTERACTIVE_MODES);
          if (mode !== null && mode !== selectedMode) {
            if (mode !== 'persona' && formalSpecConfiguration === undefined) {
              const configuration = await resolveFormalSpecConfiguration(options.cwd, { allowCancel: true });
              if (configuration === null) {
                break;
              }
              formalSpecConfiguration = configuration;
            }
            selectedMode = mode;
            requestRebuild();
          }
          break;
        }
        case 'provider': {
          const currentProvider = selectedProvider ?? currentPlan.ctx.providerType;
          const provider = await selectInteractiveProvider(options.lang, currentProvider);
          if (provider !== null && provider !== currentProvider) {
            selectedProvider = provider;
            temporaryProviderActive = true;
            const providerChanged = resolveProviderAlias(provider) !== resolveProviderAlias(currentProvider);
            if (providerChanged) {
              selectedModel = undefined;
              selectedEffort = undefined;
              temporaryModelActive = false;
            }
            // Preview the next model without turning a configured model into an explicit override.
            pendingProviderModel = {
              model: selectedModel ?? (providerChanged
                ? undefined
                : resolveAssistantProviderModel(options.cwd, { provider }).model),
            };
            requestRebuild();
            // Only the capability notice is needed here. Resolving the runtime.yaml assignments would
            // throw from this handler; an assignment the new provider rejects is reported by the rebuild.
            const capability = selectedMode === 'persona'
              ? undefined
              : resolveTaskStateMcp(options.cwd, provider, options.lang, false).unavailableNotice;
            return {
              kind: 'continue' as const,
              ...(capability === undefined ? {} : { notice: capability }),
            };
          }
          break;
        }
        case 'model':
          selectedModel = text;
          temporaryModelActive = true;
          requestRebuild();
          break;
        case 'effort':
          selectedEffort = text;
          if (pendingRebuild) {
            break;
          }
          currentConversation.setEffort?.(text);
          break;
        case 'tell':
          {
            const rebuildError = await ensureCurrentConversation();
            if (rebuildError !== undefined) {
              conversationFacade.recordOperationResult(rebuildError);
              return {
                kind: 'continue' as const,
                notice: rebuildError,
              };
            }
            const preferredRunSlug = currentConversation.getReferenceRunSlug?.() ?? referenceRunSlug;
            const sessionContext = selectedEffort === undefined
              ? currentPlan.ctx
              : { ...currentPlan.ctx, effort: selectedEffort };
            const notice = await runTellCommand({
              showProgress: true,
              cwd: options.cwd,
              lang: options.lang,
              inlineText: text,
              history: conversationFacade.snapshotHistory?.() ?? [],
              sessionContext,
              ...(preferredRunSlug === undefined
                ? {}
                : { preferredRunSlug }),
            });
            conversationFacade.recordOperationResult(notice);
            return { kind: 'continue' as const, notice };
          }
        case 'assistant-requeue':
        case 'assistant-retry': {
          const rebuildError = await ensureCurrentConversation();
          if (rebuildError !== undefined) {
            conversationFacade.recordOperationResult(rebuildError);
            return {
              kind: 'continue' as const,
              notice: rebuildError,
            };
          }
          const sessionContext = {
            ...currentPlan.ctx,
            ...(selectedEffort === undefined ? {} : { effort: selectedEffort }),
            sessionId: conversationFacade.getSessionId(),
          };
          const history = conversationFacade.snapshotHistory?.() ?? [];
          const sourceContext = currentConversation.getSourceContext() ?? options.sourceContext;
          const notice = await runAssistantRetryCommand({
            showProgress: true,
            cwd: options.cwd,
            lang: options.lang,
            command: id === 'assistant-requeue' ? 'requeue' : 'retry',
            inlineText: text,
            history,
            sessionContext,
            workflowContext: currentWorkflowContext,
            ...(sourceContext === undefined ? {} : { sourceContext }),
            ...(currentPlan.strategy.summaryPromptContext === undefined
              ? {}
              : { promptContext: currentPlan.strategy.summaryPromptContext }),
            formalSpec: currentPlan.strategy.formalSpec,
            formalSpecComments: currentPlan.strategy.formalSpecComments,
          });
          conversationFacade.recordOperationResult(notice);
          return { kind: 'continue' as const, notice };
        }
        default:
          throw new Error(`Unknown TUI hand-off: ${id}`);
      }
      return { kind: 'continue' as const };
    }

    await records.clean((provider, sessionId) => interactiveSessionExists(options.cwd, provider, sessionId));
    const setup = await createCurrentConversation(true);
    const dispatch = options.dispatch;
    const result = await runTuiConversation({
      enableSkillExpansion: true,
      cwd: options.cwd,
      lang: options.lang,
      conversation: conversationFacade,
      interactiveSessionRecords: records,
      getProvider: () => selectedProvider ?? currentPlan.ctx.providerType,
      initialEntries: setup.initialEntries,
      submitMode: 'chat',
      autoSubmit: false,
      modelLabel: () => getLabel('tui.ui.model', options.lang, {
        value: describeDisplayedSessionModel(),
      }),
      chooseAction,
      continuePrompt: summaryUi.continuePrompt,
      onHandoff: handleHandoff,
      ...(dispatch === undefined
        ? {}
        : {
          dispatch: async (result) => {
            const rebuildError = await ensureCurrentConversation();
            if (rebuildError !== undefined) {
              conversationFacade.recordOperationResult(rebuildError);
              return { kind: 'dispatched', notice: rebuildError } satisfies ConversationDispatchOutcome;
            }
            const attachments = sentImageAttachments.list();
            const resultWithIssueContext = issueContextReplacement === undefined
              ? result
              : { ...result, issueContextReplacement };
            const outcome = await runConversationOperation(result.action, options.lang, () => dispatch(activeWorkflowId, {
              ...resultWithIssueContext,
              ...(attachments.length > 0 ? { attachments } : {}),
            }));
            conversationFacade.recordOperationResult(outcome.notice);
            return outcome;
          },
        }),
    });
    const handedOverResult = handOverAttachments(
      buildInteractiveResultWithAttachments(
        issueContextReplacement === undefined
          ? result
          : { ...result, issueContextReplacement },
        attachmentStore,
        sentImageAttachments.list(),
      ),
      releaseExitCleanup,
    );
    handedOver = true;
    return { kind: 'selected', workflowId: activeWorkflowId, result: handedOverResult };
  } catch (error) {
    cleanupImageAttachmentStore(attachmentStore);
    if (error instanceof ProviderNotConfiguredError) {
      throw new Error(getLabel('tui.errors.providerNotConfigured', options.lang));
    }
    throw error;
  } finally {
    if (!handedOver) {
      releaseExitCleanup();
    }
  }
}
