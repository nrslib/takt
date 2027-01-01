/**
 * Claude query executor
 *
 * Executes Claude queries using the Agent SDK and handles
 * response processing and error handling.
 */

import type {
  SDKMessage,
  SDKResultMessage,
  SDKAssistantMessage,
  SDKRateLimitEvent,
} from '@anthropic-ai/claude-agent-sdk';
import { loadManagedSdk } from '../managed-providers/loader.js';
import { managedFailureStream, withUpdateAdvice } from '../managed-providers/messages.js';
import { USAGE_MISSING_REASONS } from '../../core/logging/contracts.js';
import {
  type RateLimitInfo,
  type ProviderUsageSnapshot,
} from '../../core/models/response.js';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';
import {
  generateQueryId,
  registerQuery,
  unregisterQuery,
} from './query-manager.js';
import { sdkMessageToStreamEvent } from './stream-converter.js';
import { SdkOptionsBuilder } from './options-builder.js';
import type {
  ClaudeSpawnOptions,
  ClaudeResult,
} from './types.js';
import {
  buildRateLimitInfo,
  classifyRateLimitError,
  type RateLimitClass,
  isRateLimitMarkerNotice,
  resolveRateLimitErrorMessage,
} from '../rate-limit/detection.js';
import { RATE_LIMIT_MAX_RETRIES, waitForRateLimitRetry } from '../rate-limit/retry.js';
import { SessionDiscardedBeforeDispatch } from '../../shared/types/session-dispatch.js';
import { buildClaudePromptInput } from './image-input.js';
import { extractClaudeProviderUsage } from './usage.js';
import { nextAssistantAnswerText } from './answer-text.js';
import type { StreamEvent } from '../../shared/types/provider.js';
import { isClaudeSessionMissing } from './session-resume.js';
import { withDiagnosticLogging } from '../../shared/utils/diagnostic-context.js';

const log = createLogger('claude-sdk');
const ABORT_CLEANUP_TIMEOUT_MS = 30_000;
type QueryAttemptResult = ClaudeResult & { rateLimitClass?: RateLimitClass; toolUseObserved?: boolean };

function createInterruptedResult(): ClaudeResult {
  return {
    success: false,
    content: '',
    error: 'Query interrupted',
    interrupted: true,
  };
}

async function awaitAbortCleanup(cleanup: Promise<void>, queryId: string): Promise<void> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      cleanup,
      new Promise<void>((resolve) => {
        timeoutId = setTimeout(() => {
          log.debug('Claude query cleanup timed out after abort', {
            queryId,
            timeoutMs: ABORT_CLEANUP_TIMEOUT_MS,
          });
          resolve();
        }, ABORT_CLEANUP_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

function isRejectedRateLimitEvent(message: SDKRateLimitEvent): boolean {
  // SDK は rate_limit_event を情報イベントとして毎回流す。
  // overage 未提供の組織では overageStatus='rejected' が恒常状態になるため、
  // ベース status が 'rejected' のときだけ rate limit と判断する。
  // status='rejected' でも overage が 'allowed'/'allowed_warning' なら救済されるので false。
  const info = message.rate_limit_info;
  if (info.status !== 'rejected') {
    return false;
  }
  return info.overageStatus !== 'allowed' && info.overageStatus !== 'allowed_warning';
}

function isRateLimitSignal(message: SDKMessage): boolean {
  if (message.type === 'rate_limit_event') {
    return isRejectedRateLimitEvent(message as SDKRateLimitEvent);
  }

  return message.type === 'assistant' && message.error === 'rate_limit';
}

function describeRateLimitSignal(message: SDKMessage): string | undefined {
  if (message.type !== 'rate_limit_event') {
    return undefined;
  }

  const info = (message as SDKRateLimitEvent).rate_limit_info;
  const parts = [
    `status=${info.status}`,
    info.rateLimitType ? `rateLimitType=${info.rateLimitType}` : undefined,
    info.overageStatus ? `overageStatus=${info.overageStatus}` : undefined,
    info.overageDisabledReason ? `overageDisabledReason=${info.overageDisabledReason}` : undefined,
    info.resetsAt ? `resetsAt=${info.resetsAt}` : undefined,
    info.overageResetsAt ? `overageResetsAt=${info.overageResetsAt}` : undefined,
    typeof info.isUsingOverage === 'boolean' ? `isUsingOverage=${info.isUsingOverage}` : undefined,
  ].filter((part): part is string => part !== undefined);

  return `Claude SDK rate limit event: ${parts.join(', ')}`;
}

function extractProviderUsage(resultMsg: SDKResultMessage): ProviderUsageSnapshot {
  const rawUsage = (resultMsg as unknown as { usage?: unknown }).usage;
  const providerUsage = extractClaudeProviderUsage(rawUsage);
  if (!providerUsage) {
    return {
      usageMissing: true,
      reason: USAGE_MISSING_REASONS.NOT_AVAILABLE,
    };
  }
  return providerUsage;
}

/**
 * Executes Claude queries using the Agent SDK.
 *
 * Handles query lifecycle (register/unregister), streaming,
 * assistant text accumulation, and error classification.
 */
export class QueryExecutor {
  /**
   * Execute a Claude query.
   * If session resume fails with a process exit error, retries without resume.
   */
  async execute(
    prompt: string,
    options: ClaudeSpawnOptions,
  ): Promise<ClaudeResult> {
    if (options.abortSignal?.aborted) {
      return createInterruptedResult();
    }
    let loaded: Awaited<ReturnType<typeof loadManagedSdk<'claude-sdk'>>>;
    try { loaded = await loadManagedSdk('claude-sdk'); }
    catch (error) {
      if (options.abortSignal?.aborted) {
        return createInterruptedResult();
      }
      return { success: false, content: '', error: getErrorMessage(error) };
    }
    if (options.abortSignal?.aborted) {
      return createInterruptedResult();
    }
    let executionOptions = { ...options, pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable || loaded.cliPath, onStream: managedFailureStream(options.onStream, loaded.stale, 'claude-sdk') };
    let result: QueryAttemptResult | undefined;
    let retries = 0;
    let resumedWithoutSession = false;
    let terminalEvent: StreamEvent | undefined;
    while (true) {
      let attemptEvent: StreamEvent | undefined;
      try {
        result = await this.executeOnce(prompt, {
          ...executionOptions,
          onStream: executionOptions.onStream === undefined ? undefined : (event) => {
            if (event.type === 'result') attemptEvent = event;
            else executionOptions.onStream?.(event);
          },
        }, loaded.modules[0]);
      } catch (error) {
        if (!(error instanceof SessionDiscardedBeforeDispatch) || result === undefined) throw error;
        // The retry was skipped. Preserve the last sent query's result and event.
        break;
      }
      terminalEvent = attemptEvent;
      if (options.returnResumeRefusal && result.failureCategory === 'session_continuation_unsupported') break;
      if (!options.callerManagedSession && result.rateLimitClass === 'Transient' && !result.toolUseObserved && retries < RATE_LIMIT_MAX_RETRIES) {
        try {
          await waitForRateLimitRetry(++retries, options.abortSignal);
        } catch {
          terminalEvent = undefined;
          result = { success: false, content: '', error: 'Query interrupted', interrupted: true };
          break;
        }
        continue;
      }
      if (result.errorKind === 'rate_limit' || result.interrupted) break;
      if (!options.returnResumeRefusal && !options.callerManagedSession && !resumedWithoutSession
        && !result.toolUseObserved && result.error && executionOptions.sessionId
        && result.error.includes('exited with code') && !result.content) {
        log.info('Session resume may have failed, retrying without resume', {
          sessionId: executionOptions.sessionId, error: result.error,
        });
        resumedWithoutSession = true;
        executionOptions = { ...executionOptions, sessionId: undefined };
        continue;
      }
      break;
    }
    delete result.rateLimitClass;
    delete result.toolUseObserved;
    let response: ClaudeResult = result;
    // callback内の代入はTypeScriptの制御フロー解析に反映されない。
    const observedTerminalEvent = terminalEvent as StreamEvent | undefined;
    if (observedTerminalEvent !== undefined) {
      try {
        const finalEvent = response.errorKind === 'rate_limit' && observedTerminalEvent.type === 'result'
          ? { ...observedTerminalEvent, data: { ...observedTerminalEvent.data, result: '', success: false, error: response.error } }
          : observedTerminalEvent;
        executionOptions.onStream?.(finalEvent);
      } catch (error) {
        response = { success: false, content: '', error: getErrorMessage(error) };
      }
    }
    return loaded.stale && response.error !== undefined ? { ...response, error: withUpdateAdvice(response.error, 'claude-sdk') } : response;
  }

  /**
   * Execute a single Claude query attempt.
   */
  private async executeOnce(
    prompt: string,
    options: ClaudeSpawnOptions,
    sdk: typeof import('@anthropic-ai/claude-agent-sdk'),
  ): Promise<QueryAttemptResult> {
    const { query, AbortError } = sdk;
    if (options.abortSignal?.aborted) {
      return createInterruptedResult();
    }
    options.onActivity?.({ kind: 'attempt_started' });
    const queryId = generateQueryId();

    log.debug('Executing Claude query via SDK', {
      queryId,
      cwd: options.cwd,
      model: options.model,
      hasSystemPrompt: !!options.systemPrompt,
      allowedTools: options.allowedTools,
    });

    const stderrChunks: string[] = [];
    const optionsWithStderr: ClaudeSpawnOptions = {
      ...options,
      onStderr: (data: string) => {
        stderrChunks.push(data);
        log.debug('Claude stderr', { queryId, data: data.trimEnd() });
        options.onStderr?.(data);
      },
    };
    const sdkOptions = new SdkOptionsBuilder(optionsWithStderr).build();
    let completePermissionMode: (() => void) | undefined;
    if (sdkOptions.permissionMode === 'bypassPermissions') {
      const permissionModeReady = new Promise<void>((resolve) => { completePermissionMode = resolve; });
      // The SDK reads control requests independently of the message iterator.
      // Hold CLI tool execution until init negotiation has settled.
      sdkOptions.hooks = {
        ...sdkOptions.hooks,
        PreToolUse: [
          { hooks: [async () => { await permissionModeReady; return { continue: true }; }] },
          ...(sdkOptions.hooks?.PreToolUse ?? []),
        ],
      };
    }

    let sessionId: string | undefined;
    let success = false;
    let resultContent: string | undefined;
    let hasResultMessage = false;
    let accumulatedAssistantText = '';
    let lastAssistantMessageText = '';
    let structuredOutput: Record<string, unknown> | undefined;
    let providerUsage: ProviderUsageSnapshot | undefined;
    let onExternalAbort: (() => void) | undefined;
    let iterator: AsyncIterator<SDKMessage> | undefined;
    let rejectAbort: ((error: unknown) => void) | undefined;
    let abortPromise: Promise<never>;
    let abortRequested = false;
    let interruptPromise: Promise<void> | undefined;
    let iteratorClosePromise: Promise<void> | undefined;
    let rateLimitInfo: RateLimitInfo | undefined;
    let rateLimitMessage: string | undefined;
    let rateLimitClass: RateLimitClass = 'NotRateLimit';
    let toolUseObserved = false;
    let rejectedResume = false;
    const applyAssistantMessage = (assistantMsg: SDKAssistantMessage): string => {
      let messageText = '';
      for (const block of assistantMsg.message.content) {
        if (block.type === 'text') {
          messageText += block.text;
        }
      }
      accumulatedAssistantText += messageText;
      lastAssistantMessageText = nextAssistantAnswerText(lastAssistantMessageText, assistantMsg.message.content, '');
      return messageText;
    };
    const applyResultMessage = (resultMsg: SDKResultMessage): void => {
      hasResultMessage = true;
      providerUsage = extractProviderUsage(resultMsg);
      const resultPayload = resultMsg as SDKResultMessage & { result?: unknown };
      const resultErrors = Array.isArray((resultMsg as { errors?: unknown }).errors)
        ? ((resultMsg as { errors?: unknown }).errors as string[]).filter((error): error is string => typeof error === 'string')
        : [];
      const resultText = typeof resultPayload.result === 'string' ? resultPayload.result : undefined;
      if (resultErrors.length > 0) {
        resultContent = resultErrors.join('\n');
      } else if (resultText) {
        resultContent = resultText;
      }

      if (resultMsg.subtype === 'success') {
        const rawStructuredOutput = (resultMsg as unknown as {
          structured_output?: unknown;
          structuredOutput?: unknown;
        }).structured_output ?? (resultMsg as unknown as { structuredOutput?: unknown }).structuredOutput;
        if (
          rawStructuredOutput
          && typeof rawStructuredOutput === 'object'
          && !Array.isArray(rawStructuredOutput)
        ) {
          structuredOutput = rawStructuredOutput as Record<string, unknown>;
        }
      }

      if (resultMsg.subtype !== 'success' || resultMsg.is_error) {
        success = false;
        rejectedResume = resultErrors.some((error) => isClaudeSessionMissing(options.sessionId, error));
        const statusCode = 'api_error_status' in resultMsg && typeof resultMsg.api_error_status === 'number'
          ? resultMsg.api_error_status : undefined;
        const classification = classifyRateLimitError(resultContent, statusCode);
        if (classification !== 'NotRateLimit') {
          rateLimitClass = classification;
          rateLimitMessage = resultContent;
          rateLimitInfo = buildRateLimitInfo('claude-sdk', 'sdk_error', resultContent);
        }
        return;
      }

      success = true;
    };

    const closeIterator = (): Promise<void> => {
      if (iteratorClosePromise !== undefined) {
        return iteratorClosePromise;
      }
      const result = iterator?.return?.();
      iteratorClosePromise = result === undefined
        ? Promise.resolve()
        : Promise.resolve(result)
            .then(() => undefined)
            .catch((closeError: unknown) => {
              log.debug('Failed to close Claude query iterator', {
                queryId,
                error: getErrorMessage(closeError),
              });
            });
      return iteratorClosePromise;
    };

    try {
      if (options.abortSignal?.aborted) {
        return createInterruptedResult();
      }
      const input = buildClaudePromptInput(prompt, options.imageAttachments);
      options.sessionDispatchGuard?.validate(sdkOptions.resume);
      const q = query({ prompt: input, options: sdkOptions });
      registerQuery(queryId, q);
      iterator = q[Symbol.asyncIterator]();
      options.sessionDispatchGuard?.markDispatched();
      abortPromise = new Promise<never>((_resolve, reject) => {
        rejectAbort = reject;
      });
      abortPromise.catch(() => undefined);
      const interruptQuery = () => {
        if (abortRequested) {
          return;
        }
        abortRequested = true;
        completePermissionMode?.();
        interruptPromise = Promise.resolve()
          .then(() => q.interrupt())
          .then(() => undefined)
          .catch((interruptError: unknown) => {
            log.debug('Failed to interrupt Claude query', {
              queryId,
              error: getErrorMessage(interruptError),
            });
          });
        void closeIterator();
        rejectAbort?.(new AbortError('Query interrupted'));
      };
      if (options.abortSignal) {
        if (options.abortSignal.aborted) {
          interruptQuery();
        } else {
          onExternalAbort = interruptQuery;
          options.abortSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      while (true) {
        const nextMessage = iterator.next();
        const messageResult = await Promise.race([nextMessage, abortPromise]);
        if (messageResult.done) {
          break;
        }
        const message = messageResult.value;
        if ('session_id' in message) {
          sessionId = message.session_id;
        }

        if (message.type === 'system' && message.subtype === 'init' && sdkOptions.permissionMode === 'bypassPermissions') {
          try {
            if (message.permissionMode !== 'bypassPermissions') {
              const modes = {
                requestedMode: sdkOptions.permissionMode,
                actualMode: message.permissionMode,
                targetMode: 'auto',
              };
              withDiagnosticLogging(() => log.warn(
                `Claude SDK permission mode requested=${modes.requestedMode}, actual=${modes.actualMode}, target=${modes.targetMode}; switching`, modes,
              ));
              try {
                await q.setPermissionMode('auto');
              } catch (error) {
                withDiagnosticLogging(() => log.warn(
                  `Claude SDK permission mode switch to auto failed; continuing with ${modes.actualMode}`, {
                    ...modes, error: getErrorMessage(error),
                  },
                ));
              }
            }
          } finally {
            completePermissionMode?.();
          }
        }

        if (message.type === 'assistant'
          && message.message.content.some((block) => block.type === 'tool_use')) {
          toolUseObserved = true;
        }

        if (isRateLimitSignal(message)) {
          rateLimitInfo = buildRateLimitInfo('claude-sdk', 'sdk_error');
          rateLimitMessage = describeRateLimitSignal(message);
          rateLimitClass = message.type === 'rate_limit_event'
            && (message.rate_limit_info.rateLimitType !== undefined
              || message.rate_limit_info.overageDisabledReason === 'out_of_credits')
            ? 'Exhausted' : 'Transient';
        }

        if (options.onStream) {
          sdkMessageToStreamEvent(message, options.onStream, true);
        }

        switch (message.type) {
          case 'assistant': {
            const messageText = applyAssistantMessage(message as SDKAssistantMessage);
            // 通知文は単独の assistant message として届く。累積テキストの部分一致だと、
            // 引用やファイル内容の報告に含まれる語で誤検知する (#1674)。
            if (isRateLimitMarkerNotice(lastAssistantMessageText)) {
              rateLimitClass = 'Exhausted';
              rateLimitInfo = buildRateLimitInfo('claude-sdk', 'stream_marker', lastAssistantMessageText);
              rateLimitMessage = lastAssistantMessageText;
            }
            if (message.error === 'rate_limit' && messageText) {
              rateLimitMessage = messageText;
              rateLimitClass = classifyRateLimitError(messageText) === 'Exhausted' ? 'Exhausted' : 'Transient';
            }
            break;
          }
          case 'result': {
            applyResultMessage(message as SDKResultMessage);
            break;
          }
          default:
            break;
        }

        if (rateLimitClass !== 'NotRateLimit') {
          void closeIterator();
          break;
        }
      }

      // A result without text (for example a structured-output turn) falls back to the answer text of
      // the last assistant messages only: earlier text and text before a tool call are working text such
      // as progress notes. A turn that ends with a tool call therefore has an empty answer.
      const finalContent = resultContent || lastAssistantMessageText;
      if (rateLimitClass !== 'NotRateLimit') {
        return {
          success: false,
          content: '',
          error: resolveRateLimitErrorMessage(rateLimitMessage || finalContent),
          errorKind: 'rate_limit',
          rateLimitClass,
          toolUseObserved,
          rateLimitInfo: rateLimitInfo ?? buildRateLimitInfo('claude-sdk', 'stream_marker', finalContent),
        };
      }

      log.info('Claude query completed', {
        queryId,
        sessionId,
        contentLength: finalContent.length,
        success,
        hasResultMessage,
      });

      const response: ClaudeResult = {
        success,
        content: finalContent.trim(),
        ...(rejectedResume ? { failureCategory: 'session_continuation_unsupported' as const } : {}),
        sessionId,
        fullContent: accumulatedAssistantText.trim(),
        structuredOutput,
        providerUsage: providerUsage ?? {
          usageMissing: true,
          reason: USAGE_MISSING_REASONS.NOT_AVAILABLE,
        },
      };
      return response;
    } catch (error) {
      if (error instanceof SessionDiscardedBeforeDispatch) throw error;
      const response = QueryExecutor.handleQueryError(
        error,
        queryId,
        sessionId,
        hasResultMessage,
        success,
        resultContent,
        accumulatedAssistantText,
        lastAssistantMessageText,
        stderrChunks,
        rateLimitInfo,
        rateLimitMessage,
        rateLimitClass,
        toolUseObserved,
        AbortError,
      );
      if (response.success || response.interrupted || response.errorKind !== undefined) return response;
      if (rejectedResume || isClaudeSessionMissing(options.sessionId, stderrChunks.join(''))) {
        return { ...response, failureCategory: 'session_continuation_unsupported' };
      }
      if (options.returnResumeRefusal && options.sessionId && !abortRequested
        && !resultContent?.trim() && !lastAssistantMessageText.trim() && structuredOutput === undefined
        && /^Claude Code process exited with code [1-9]\d*(?:\. stderr:|$)/.test(getErrorMessage(error))) {
        return { ...response, failureCategory: 'provider_error', sessionFailureReason: 'resume_process_exited' };
      }
      return response;
    } finally {
      completePermissionMode?.();
      if (onExternalAbort && options.abortSignal) {
        options.abortSignal.removeEventListener('abort', onExternalAbort);
      }
      const cleanup = Promise.all([
        closeIterator(),
        interruptPromise ?? Promise.resolve(),
      ]).then(() => undefined);
      if (abortRequested) {
        await awaitAbortCleanup(cleanup, queryId);
      } else {
        await cleanup;
      }
      unregisterQuery(queryId);
    }
  }

  /**
   * Handle query execution errors.
   * Classifies errors (abort, auth, timeout) and returns appropriate ClaudeResult.
   */
  private static handleQueryError(
    error: unknown,
    queryId: string,
    sessionId: string | undefined,
    hasResultMessage: boolean,
    success: boolean,
    resultContent: string | undefined,
    assistantText: string,
    lastAssistantMessageText: string,
    stderrChunks: string[],
    rateLimitInfo: RateLimitInfo | undefined,
    rateLimitMessage: string | undefined,
    rateLimitClass: RateLimitClass,
    toolUseObserved: boolean,
    AbortError: typeof import('@anthropic-ai/claude-agent-sdk')['AbortError'],
  ): QueryAttemptResult {
    if (error instanceof AbortError) {
      log.info('Claude query was interrupted', { queryId });
      return {
        success: false,
        content: '',
        error: 'Query interrupted',
        interrupted: true,
        toolUseObserved,
      };
    }

    const errorMessage = getErrorMessage(error);

    if (hasResultMessage && success) {
      log.info('Claude query completed with post-completion error (ignoring)', {
        queryId,
        sessionId,
        error: errorMessage,
      });
      return {
        success: true,
        content: (resultContent ?? '').trim(),
        sessionId,
        error: errorMessage,
        toolUseObserved,
      };
    }

    log.error('Claude query failed', { queryId, error: errorMessage });

    const errorClassification = classifyRateLimitError(errorMessage);
    const sdkRateLimitError = rateLimitClass !== 'NotRateLimit' || errorClassification !== 'NotRateLimit';
    // result 本文か最後の assistant message が、それ自体で rate limit 通知文のときだけ marker 扱いにする (#1674)。
    const markerText = [resultContent, lastAssistantMessageText]
      .find((candidate) => isRateLimitMarkerNotice(candidate));
    if (sdkRateLimitError || markerText !== undefined) {
      const detectedMessage = sdkRateLimitError
        ? rateLimitMessage || errorMessage || resultContent || assistantText
        : rateLimitMessage || markerText || errorMessage;
      return {
        success: false,
        content: '',
        error: resolveRateLimitErrorMessage(detectedMessage),
        errorKind: 'rate_limit',
        rateLimitClass: errorClassification === 'Exhausted' ? 'Exhausted'
          : rateLimitClass !== 'NotRateLimit' ? rateLimitClass
          : markerText !== undefined ? 'Exhausted' : errorClassification,
        toolUseObserved,
        rateLimitInfo: rateLimitInfo ?? buildRateLimitInfo('claude-sdk', sdkRateLimitError ? 'sdk_error' : 'stream_marker', errorMessage || resultContent || assistantText),
      };
    }

    if (errorMessage.includes('authentication') || errorMessage.includes('unauthorized')) {
      return { success: false, content: '', error: 'Authentication failed. Please check your API credentials.', toolUseObserved };
    }

    if (errorMessage.includes('timeout')) {
      return { success: false, content: '', error: 'Request timed out. Please try again.', toolUseObserved };
    }

    const stderrOutput = stderrChunks.join('').trim();
    const errorWithStderr = stderrOutput
      ? `${errorMessage}\nstderr: ${stderrOutput}`
      : errorMessage;
    return { success: false, content: '', error: errorWithStderr, toolUseObserved };
  }
}

export async function executeClaudeQuery(
  prompt: string,
  options: ClaudeSpawnOptions,
): Promise<ClaudeResult> {
  return new QueryExecutor().execute(prompt, options);
}
