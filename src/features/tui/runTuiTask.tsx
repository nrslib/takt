/**
 * The retry and instruct conversations, on the Ink TUI.
 *
 * These modes talk about one task and hand a single decision back to their
 * caller — there is no workflow to pick, no mode to choose, and nothing to
 * dispatch. What they do bring is their own action selector and their own
 * `/retry` / `/replay` wiring, which the strategy carries and the conversation
 * reads.
 */

import { getLabel } from '../../shared/i18n/index.js';
import type { ConversationPlan } from '../interactive/conversationPlan.js';
import type { WorkflowContext } from '../interactive/interactive-summary.js';
import {
  selectPostSummaryAction,
  type PostSummaryAction,
} from '../interactive/interactive-summary.js';
import type { InteractiveUIText } from '../interactive/interactive.js';
import { getLabelObject } from '../../shared/i18n/index.js';
import {
  buildInteractiveResultWithAttachments,
  cleanupImageAttachmentStore,
  cleanupImageAttachmentStoreOnProcessExit,
  createSentImageAttachments,
  createSessionImageAttachmentStore,
} from '../interactive/imageAttachments.js';
import type { InteractiveModeResult } from '../interactive/interactive.js';
import { handOverAttachments } from './attachmentHandover.js';
import { runTuiConversation, type TuiHandoffOutcome } from './conversationRunner.js';
import { InteractiveSessionRecords } from '../interactive/interactiveSessionRecords.js';
import { interactiveSessionExists } from '../interactive/interactiveSessionExistence.js';
import {
  createTuiConversation,
  type InteractiveResultSource,
  type TuiConversationWithSourceContext,
  type TuiHandoffId,
} from './tuiConversation.js';
import { describeSessionModel } from './tuiSetup.js';

export interface RunTuiTaskConversationOptions {
  readonly cwd: string;
  /** Session context plus the mode's strategy, exactly as the readline modes build it. */
  readonly plan: ConversationPlan;
  /** Left out when the mode has no workflow to describe to the summary prompt. */
  readonly workflowContext?: WorkflowContext;
  readonly liveStatusReader?: () => string;
  readonly liveStatusRefreshIntervalMs?: number;
  readonly onHandoff?: (
    id: TuiHandoffId,
    text: string,
    images?: readonly string[],
  ) => Promise<TuiHandoffOutcome>;
  readonly dispatch?: (result: InteractiveModeResult) => Promise<string | null>;
}

/** Runs one task conversation and returns what the user decided. */
export async function runTuiTaskConversation(
  options: RunTuiTaskConversationOptions,
): Promise<InteractiveModeResult> {
  const { ctx, strategy } = options.plan;
  const records = new InteractiveSessionRecords(options.cwd);
  // The canonical order's own images are already numbered; a paste here has to
  // continue past them rather than claim a placeholder the order uses.
  const attachmentStore = createSessionImageAttachmentStore(
    options.cwd,
    undefined,
    strategy.initialImageAttachmentIndex,
  );
  const sentImageAttachments = createSentImageAttachments(attachmentStore);
  // The selectors this run opens end the process themselves when interrupted,
  // so the temp files get a net that does not depend on this call finishing.
  const releaseExitCleanup = cleanupImageAttachmentStoreOnProcessExit(attachmentStore);
  let handedOver = false;

  const ui = getLabelObject<InteractiveUIText>('interactive.ui', ctx.lang);
  /**
   * The same decision the readline loop makes in `handleSummaryAction`: a `/go`
   * draft is a revision of the task's order and gets the mode's approve/reject
   * selector after its attachment list is appended, while `/retry` resubmits the
   * order the mode already has.
   */
  const chooseAction = async (
    task: string,
    origin?: InteractiveResultSource,
  ): Promise<{ action: PostSummaryAction; task: string } | null> => {
    const normalized = origin === 'go' && strategy.normalizeSummaryTask
      ? strategy.normalizeSummaryTask(
          task,
          sentImageAttachments.list(),
        ).task
      : task;
    const selector = (origin === 'go' ? strategy.selectGoAction : undefined)
      ?? (origin === 'retry' ? strategy.selectRetryAction : undefined)
      ?? strategy.selectAction;
    const action = selector
      ? await selector(normalized, ctx.lang)
      : await selectPostSummaryAction(normalized, ui.proposed, ui, ctx.lang);
    return action === null ? null : { action, task: normalized };
  };

  try {
    await records.clean((provider, sessionId) => interactiveSessionExists(options.cwd, provider, sessionId));
    const baseConversation = createTuiConversation({
      cwd: options.cwd,
      interactiveSessionRecords: records,
      plan: options.plan,
      ...(options.workflowContext ? { workflowContext: options.workflowContext } : {}),
      attachmentStore,
      sentImageAttachments,
    });
    const conversation: TuiConversationWithSourceContext = {
      get lang() {
        return baseConversation.lang;
      },
      get commandAvailability() {
        return baseConversation.commandAvailability;
      },
      get tracksResultSource() {
        return baseConversation.tracksResultSource;
      },
      isCommandLine(text) {
        return baseConversation.isCommandLine(text);
      },
      resolveLocalCommand(text) {
        return baseConversation.resolveLocalCommand(text);
      },
      selectImages(text) {
        return baseConversation.selectImages(text);
      },
      withdrawImages(text, queued) {
        baseConversation.withdrawImages(text, queued);
      },
      async submit(input) {
        sentImageAttachments.record(input.images ?? []);
        return baseConversation.submit(input);
      },
      async createInstruction(input) {
        sentImageAttachments.record(input.images ?? []);
        return baseConversation.createInstruction(input);
      },
      async resumeSession(sessionId) {
        return baseConversation.resumeSession(sessionId);
      },
      getSessionId() {
        return baseConversation.getSessionId();
      },
      recordRejectedDraft(task) {
        baseConversation.recordRejectedDraft?.(task);
      },
      recordOperationResult(notice) {
        baseConversation.recordOperationResult(notice);
      },
      snapshotHistory() {
        return baseConversation.snapshotHistory?.() ?? [];
      },
      getReferenceRunSlug() {
        return baseConversation.getReferenceRunSlug?.();
      },
      setEffort(effort) {
        baseConversation.setEffort?.(effort);
      },
      setSourceContext(sourceContext) {
        baseConversation.setSourceContext(sourceContext);
      },
      getSourceContext() {
        return baseConversation.getSourceContext();
      },
      pasteClipboardImage(abortSignal) {
        return baseConversation.pasteClipboardImage(abortSignal);
      },
      sealImages() {
        baseConversation.sealImages();
      },
      saveInlineImage(image) {
        return baseConversation.saveInlineImage(image);
      },
    };
    const result = await runTuiConversation({
      cwd: options.cwd,
      lang: ctx.lang,
      interactiveSessionRecords: records,
      getProvider: () => ctx.providerType,
      conversation,
      // The intro the readline mode prints before its loop, kept as the line the
      // conversation opens with.
      initialEntries: [{ role: 'system', content: strategy.introMessage }],
      submitMode: 'chat',
      autoSubmit: false,
      modelLabel: () => getLabel('tui.ui.model', ctx.lang, { value: describeSessionModel(ctx) }),
      chooseAction,
      continuePrompt: ui.continuePrompt,
      liveStatusReader: options.liveStatusReader,
      liveStatusRefreshIntervalMs: options.liveStatusRefreshIntervalMs,
      onHandoff: options.onHandoff,
      dispatch: options.dispatch,
    });
    const handedOverResult = handOverAttachments(
      buildInteractiveResultWithAttachments(
        result,
        attachmentStore,
        sentImageAttachments.list(),
      ),
      releaseExitCleanup,
    );
    handedOver = true;
    return handedOverResult;
  } catch (error) {
    // Nothing was handed to the caller, so nothing is left to clean the pasted
    // images up but this.
    cleanupImageAttachmentStore(attachmentStore);
    throw error;
  } finally {
    if (!handedOver) {
      releaseExitCleanup();
    }
  }
}
