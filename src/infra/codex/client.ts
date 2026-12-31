/**
 * Codex SDK integration for agent interactions
 *
 * Uses @openai/codex-sdk for native TypeScript integration.
 */

import { withProviderCredentialRedaction } from '../provider-credential-redaction.js';
import { captureCodexSdkExec, guardCodexSdkExec } from './codex-spawn-guard.js';
import { SessionDiscardedBeforeDispatch } from '../../shared/types/session-dispatch.js';
import type {
  CodexOptions,
  Input,
  TurnOptions,
} from '@openai/codex-sdk';
import { loadManagedSdk } from '../managed-providers/loader.js';
import { managedFailureStream, managedFailureResponse } from '../managed-providers/messages.js';
import { USAGE_MISSING_REASONS } from '../../core/logging/contracts.js';
import type { AgentResponse, ProviderUsageSnapshot } from '../../core/models/index.js';
import { createLogger, getErrorMessage, createStreamDiagnostics, parseStructuredOutput, type StreamDiagnostics } from '../../shared/utils/index.js';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { redactExecutionSecrets } from '../../shared/utils/execution-secrets.js';
import {
  AGENT_FAILURE_CATEGORIES,
  classifyAbortSignalReason,
  createProviderErrorFailure,
  createSessionContinuationUnsupportedFailure,
  createProviderStreamParseFailure,
  createStreamIdleTimeoutFailure,
  formatAgentFailure,
  AgentFailureCategory,
  AgentFailureDetail,
} from '../../shared/types/agent-failure.js';
import type { StreamToolUseEventData } from '../../shared/types/provider.js';
import type { CodexCallOptions } from './types.js';
import { withToolActivityCall } from '../../shared/tool-activity/stream.js';
import { buildCodexSessionConfig } from './session-config.js';
import { prepareCodexPermissionResume } from './permission-resume.js';
import { prepareCodexMcpExclusions, prepareCodexMcpIsolation } from './mcp-isolation.js';
import { validateProviderImageAttachments } from '../providers/imageAttachments.js';
import {
  type CodexEvent,
  type CodexItem,
  createStreamTrackingState,
  extractThreadId,
  emitInit,
  emitResult,
  emitCodexItemStart,
  emitCodexItemCompleted,
  isCodexToolItem,
  emitCodexItemUpdate,
} from './CodexStreamHandler.js';
import { buildRateLimitedResponseFields, classifyRateLimitError, isRateLimitNoticeResponse } from '../rate-limit/detection.js';
import { RATE_LIMIT_MAX_RETRIES, waitForRateLimitRetry } from '../rate-limit/retry.js';
import {
  boundCodexFailureMessage,
  type CodexFailureMessageOptions,
} from './failure-message.js';
import {
  createCodexRolloutObservation,
  detectCodexCompaction,
} from './compaction.js';
import { createCodexCompactionInterrupt } from './compaction-interrupt.js';

export type { CodexCallOptions } from './types.js';

const log = createLogger('codex-sdk');
const CODEX_STREAM_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const CODEX_TIMEOUT_MAX_RETRIES = 2;
const CODEX_REFUSAL_MAX_RETRIES = 2;
const CODEX_ERROR_MATCH_PREFIX_BYTES = 4 * 1024;
const CODEX_PARSE_FAILURE_PREFIX = 'Failed to parse item:';
const CODEX_RECONNECT_ERROR_PATTERNS = [
  'reconnecting...',
  'timeout waiting for child process to exit',
];
const CODEX_RETRYABLE_ERROR_PATTERNS = [
  'stream disconnected before completion',
  'transport error',
  'network error',
  'error decoding response body',
  'econnreset',
  'etimedout',
  'eai_again',
  'fetch failed',
  'at capacity',
  ...CODEX_RECONNECT_ERROR_PATTERNS,
];
// OpenAI の安全フィルタ拒否は「正常終了したターンの本文全体が拒否文」という形で届き、
// AgentResponse.error に乗らないままルール評価に流れて不一致 abort を起こす。
// 拒否文を引用しただけの長い応答を誤検出しないよう、本文が短い場合のみ照合する。
const CODEX_SAFETY_REFUSAL_PATTERNS = [
  'flagged for possible cybersecurity risk',
  'trusted access for cyber',
];
const CODEX_SAFETY_REFUSAL_MAX_CONTENT_LENGTH = 600;

function isCodexSafetyRefusal(content: string): boolean {
  if (content.length === 0 || content.length > CODEX_SAFETY_REFUSAL_MAX_CONTENT_LENGTH) {
    return false;
  }
  const lower = content.toLowerCase();
  return CODEX_SAFETY_REFUSAL_PATTERNS.some((pattern) => lower.includes(pattern));
}

function getCodexErrorMatchPrefix(message: string): string {
  return truncateUtf8(message, CODEX_ERROR_MATCH_PREFIX_BYTES).value.toLowerCase();
}

function toNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function extractProviderUsageFromTurnCompleted(event: CodexEvent): ProviderUsageSnapshot {
  const usageRaw = event.usage;
  if (!usageRaw || typeof usageRaw !== 'object') {
    return {
      usageMissing: true,
      reason: USAGE_MISSING_REASONS.NOT_AVAILABLE,
    };
  }

  const usage = usageRaw as Record<string, unknown>;
  const inputTokens = toNumber(usage.input_tokens);
  const outputTokens = toNumber(usage.output_tokens);
  const explicitTotal = toNumber(usage.total_tokens);
  const totalTokens = explicitTotal ?? (
    inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined
  );
  const cachedInputTokens = toNumber(usage.cached_input_tokens);
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) {
    return {
      usageMissing: true,
      reason: USAGE_MISSING_REASONS.TOKENS_MISSING,
    };
  }

  const providerUsage: ProviderUsageSnapshot = {
    inputTokens,
    outputTokens,
    totalTokens,
    usageMissing: false,
  };
  if (cachedInputTokens !== undefined) {
    providerUsage.cachedInputTokens = cachedInputTokens;
  }

  return providerUsage;
}

function buildCodexInput(
  fullPrompt: string,
  imageAttachments: CodexCallOptions['imageAttachments'],
): Input {
  validateProviderImageAttachments(imageAttachments);
  if (imageAttachments === undefined || imageAttachments.length === 0) {
    return fullPrompt;
  }

  return [
    { type: 'text', text: fullPrompt },
    ...imageAttachments.flatMap((attachment) => [
      { type: 'text' as const, text: attachment.placeholder },
      { type: 'local_image' as const, path: attachment.path },
    ]),
  ];
}

/**
 * Client for Codex SDK agent interactions.
 *
 * Handles thread management, streaming event conversion,
 * and response processing.
 */
export class CodexClient {
  private isRetriableError(message: string): boolean {
    if (classifyRateLimitError(message) === 'Transient') return true;
    const lower = getCodexErrorMatchPrefix(message);
    return CODEX_RETRYABLE_ERROR_PATTERNS.some((pattern) => lower.includes(pattern));
  }

  private isReconnectFailure(message: string): boolean {
    const lower = getCodexErrorMatchPrefix(message);
    return CODEX_RECONNECT_ERROR_PATTERNS.some((pattern) => lower.includes(pattern));
  }

  private withReconnectFailureDiagnostics(
    failure: AgentFailureDetail,
    activeTool: StreamToolUseEventData | undefined,
  ): AgentFailureDetail {
    if (
      failure.category !== AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR
      || !this.isReconnectFailure(failure.reason)
    ) {
      return failure;
    }

    const lines = [
      'provider reconnect failure',
      `Original error: ${failure.reason}`,
    ];
    if (activeTool) {
      lines.push(`Active tool: ${activeTool.tool}`);
      const command = activeTool.tool === 'Bash' && typeof activeTool.input.command === 'string'
        ? activeTool.input.command
        : undefined;
      if (command) {
        lines.push(`Bash command: ${sanitizeSensitiveText(command)}`);
      }
    }
    lines.push('Command result: unknown');

    return {
      ...failure,
      reason: lines.join('\n'),
    };
  }

  private resolveFailureDetail(
    message: string,
    streamSignal: AbortSignal,
    externalSignal: AbortSignal | undefined,
    abortCause: 'timeout' | 'external' | undefined,
    timeoutMessage: string,
    resumedThreadId: string | undefined,
  ): AgentFailureDetail {
    if (abortCause === 'timeout') {
      return createStreamIdleTimeoutFailure(timeoutMessage);
    }
    if (externalSignal?.aborted) {
      return classifyAbortSignalReason(externalSignal.reason);
    }
    if (streamSignal.aborted) {
      return classifyAbortSignalReason(streamSignal.reason);
    }
    if (message.startsWith(CODEX_PARSE_FAILURE_PREFIX)) {
      return createProviderStreamParseFailure(message);
    }
    if (resumedThreadId !== undefined && message.split('\n').some((line) =>
      line.trim() === `Error: thread/resume: thread/resume failed: no rollout found for thread id ${resumedThreadId} (code -32600)`)) {
      return createSessionContinuationUnsupportedFailure('Codex rejected the saved session.');
    }
    return createProviderErrorFailure(message);
  }

  private shouldRetry(
    failure: AgentFailureDetail,
    standardRetryCount: number,
    timeoutRetryCount: number,
  ): boolean {
    if (failure.category === AGENT_FAILURE_CATEGORIES.PROVIDER_STREAM_PARSE_ERROR) {
      return false;
    }
    if (failure.category === AGENT_FAILURE_CATEGORIES.STREAM_IDLE_TIMEOUT) {
      return timeoutRetryCount < CODEX_TIMEOUT_MAX_RETRIES;
    }
    if (failure.category !== AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR) {
      return false;
    }
    return standardRetryCount < RATE_LIMIT_MAX_RETRIES && this.isRetriableError(failure.reason);
  }

  private recordRetry(
    failureCategory: AgentFailureCategory,
    standardRetryCount: number,
    timeoutRetryCount: number,
  ): { standardRetryCount: number; timeoutRetryCount: number; retryAttempt: number } {
    const nextStandardRetryCount = failureCategory === AGENT_FAILURE_CATEGORIES.STREAM_IDLE_TIMEOUT
      ? standardRetryCount
      : standardRetryCount + 1;
    const nextTimeoutRetryCount = failureCategory === AGENT_FAILURE_CATEGORIES.STREAM_IDLE_TIMEOUT
      ? timeoutRetryCount + 1
      : timeoutRetryCount;
    return {
      standardRetryCount: nextStandardRetryCount,
      timeoutRetryCount: nextTimeoutRetryCount,
      retryAttempt: nextStandardRetryCount + nextTimeoutRetryCount,
    };
  }

  private buildErrorResponse(
    agentType: string,
    sessionId: string | undefined,
    failure: AgentFailureDetail,
    options: CodexCallOptions,
    retryCount: number,
  ): AgentResponse {
    const message = boundCodexFailureMessage(formatAgentFailure(failure), options, true);
    return {
      persona: agentType,
      status: 'error',
      content: message,
      error: message,
      timestamp: new Date(),
      sessionId,
      failureCategory: failure.category,
      ...(retryCount > 0 ? { retryCount } : {}),
    };
  }

  private buildRateLimitedResponse(
    agentType: string,
    sessionId: string | undefined,
    message: string,
    options: CodexFailureMessageOptions,
    retryCount: number,
    source: Parameters<typeof buildRateLimitedResponseFields>[1] = 'sdk_error',
  ): AgentResponse {
    const response = buildRateLimitedResponseFields('codex', source, message);
    const rateLimitClass = classifyRateLimitError(message);
    const { resetAtRaw } = response.rateLimitInfo;
    return {
      persona: agentType,
      timestamp: new Date(),
      sessionId,
      ...response,
      rateLimitInfo: {
        ...response.rateLimitInfo,
        ...(rateLimitClass === 'NotRateLimit' ? {} : { rateLimitClass }),
        ...(resetAtRaw === undefined ? {} : { resetAtRaw: redactExecutionSecrets(resetAtRaw) }),
      },
      error: boundCodexFailureMessage(response.error, options, true),
      ...(retryCount > 0 ? { retryCount } : {}),
    };
  }

  /** Call Codex with an agent prompt */
  async call(
    agentType: string,
    prompt: string,
    options: CodexCallOptions,
  ): Promise<AgentResponse> {
    return withProviderCredentialRedaction([options.openaiApiKey], options, async (options) => {
      if (options.mcpOnlySideEffects && (options.permissionControl === 'codex' || options.configProfile !== undefined)) {
        throw new Error('Codex-controlled permissions conflict with MCP-only side effects');
      }
      let loaded: Awaited<ReturnType<typeof loadManagedSdk<'codex'>>>;
      try {
        loaded = await loadManagedSdk('codex');
      } catch (error) {
        const failure = createProviderErrorFailure(getErrorMessage(error));
        const response = this.buildErrorResponse(agentType, options.sessionId, failure, options, 0);
        emitResult(options.onStream, false, response.error ?? response.content, options.sessionId, failure.category);
        return response;
      }
      const canInterruptCompaction = options.executionPhase === 1 && options.stopOnCompaction === true
        && options.codexPathOverride === undefined && !loaded.stale
        && (process.platform === 'darwin' || process.platform === 'linux');
      const response = await this.callWithSdk(agentType, prompt, {
        ...options,
        onStream: managedFailureStream(options.onStream, loaded.stale, 'codex'),
      }, loaded.modules[0].Codex, canInterruptCompaction, loaded.directory);
      return managedFailureResponse(response, loaded.stale, 'codex');
    });
  }

  private async callWithSdk(
    agentType: string, prompt: string, options: CodexCallOptions, Codex: typeof import('@openai/codex-sdk')['Codex'],
    canInterruptCompaction: boolean, managedDirectory: string | undefined,
  ): Promise<AgentResponse> {
    let threadId = options.sessionId;

    let input: Input;
    try {
      input = buildCodexInput(prompt, options.imageAttachments);
    } catch (error) {
      const failure = createProviderErrorFailure(getErrorMessage(error));
      const errorResponse = this.buildErrorResponse(agentType, threadId, failure, options, 0);
      emitResult(options.onStream, false, errorResponse.error ?? errorResponse.content, threadId, failure.category);
      return errorResponse;
    }
    let standardRetryCount = 0;
    let timeoutRetryCount = 0;
    let refusalRetryCount = 0;
    const totalRetryCount = (): number => standardRetryCount + timeoutRetryCount + refusalRetryCount;
    const dispatchGuard = options.sessionDispatchGuard;
    let lastSentFailure: (() => AgentResponse) | undefined;
    const rememberRetryFailure = (
      failure: AgentFailureDetail,
      sessionId: string | undefined,
      activeTool: StreamToolUseEventData | undefined,
      rateLimitMessage?: string,
    ): void => {
      if (dispatchGuard === undefined) return;
      const retriesSent = totalRetryCount();
      lastSentFailure = rateLimitMessage === undefined
        ? () => this.buildErrorResponse(agentType, sessionId,
          this.withReconnectFailureDiagnostics(failure, activeTool), options, retriesSent)
        : () => this.buildRateLimitedResponse(agentType, sessionId, rateLimitMessage, options, retriesSent);
    };
    let sessionConfig: ReturnType<typeof buildCodexSessionConfig>;
    try {
      sessionConfig = buildCodexSessionConfig(options);
    } catch (error) {
      const failure = createProviderErrorFailure(
        `Failed to discover Codex Skills: ${getErrorMessage(error)}`,
      );
      const errorResponse = this.buildErrorResponse(agentType, threadId, failure, options, 0);
      emitResult(
        options.onStream,
        false,
        errorResponse.error ?? errorResponse.content,
        threadId,
        failure.category,
      );
      return errorResponse;
    }
    let isolation: Awaited<ReturnType<typeof prepareCodexMcpIsolation>> | undefined;
    let mcpExclusions: string[] = [];
    let callRolloutObservation: ReturnType<typeof createCodexRolloutObservation>;
    try {
      const restored = await prepareCodexPermissionResume(options, sessionConfig.env, sessionConfig.config, sessionConfig.configOverrides, managedDirectory);
      if (restored !== undefined) {
        sessionConfig = {
          ...sessionConfig,
          permissionThreadOptions: { ...sessionConfig.permissionThreadOptions, ...restored.threadOptions },
          configOverrides: [...sessionConfig.configOverrides, ...restored.configOverrides],
        };
      }
      isolation = options.mcpOnlySideEffects || options.internalAgentIsolation === 'strict-readonly'
        ? await prepareCodexMcpIsolation(options, sessionConfig.config, sessionConfig.env, sessionConfig.configOverrides, managedDirectory)
        : undefined;
      if (isolation === undefined) {
        mcpExclusions = await prepareCodexMcpExclusions(options, sessionConfig.config, sessionConfig.env, managedDirectory);
      }
      callRolloutObservation = createCodexRolloutObservation(sessionConfig.env, threadId, new Date());
    } catch (error) {
      const failure = options.abortSignal?.aborted
        ? classifyAbortSignalReason(options.abortSignal.reason)
        : createProviderErrorFailure(getErrorMessage(error));
      const errorResponse = this.buildErrorResponse(agentType, threadId, failure, options, 0);
      emitResult(
        options.onStream,
        false,
        errorResponse.error ?? errorResponse.content,
        threadId,
        failure.category,
      );
      return errorResponse;
    }
    const { config: codexConfig, env: codexEnvironment, configOverrides: permissionConfigOverrides } = sessionConfig;
    const threadOptions = {
      ...(options.model ? { model: options.model } : {}),
      workingDirectory: options.cwd,
      skipGitRepoCheck: true,
      ...sessionConfig.permissionThreadOptions,
    };

    // Codex exposes no verified compaction cause. Reinjection intentionally includes
    // confirmed compacted events/rollout records after explicit new_context, not only automatic compaction.
    const compactedThreadIds = new Set<string | undefined>();
    const signalCompaction = (sessionId: string | undefined): void => {
      if (compactedThreadIds.has(sessionId)) return;
      compactedThreadIds.add(sessionId);
      options.onStream?.({
        type: 'context_compacted',
        data: { ...(sessionId !== undefined ? { sessionId } : {}) },
      });
    };

    while (true) {
      const attempt = standardRetryCount + timeoutRetryCount + refusalRetryCount + 1;
      const attemptRolloutObservation = canInterruptCompaction
        ? (attempt === 1 ? callRolloutObservation : createCodexRolloutObservation(codexEnvironment, threadId, new Date()))
        : undefined;
      const onStream = withToolActivityCall(options.onStream);
      options.onActivity?.({ kind: 'attempt_started' });
      let currentThreadId = threadId;
      const codexClientOptions: CodexOptions = {
        ...(options.openaiApiKey ? { apiKey: options.openaiApiKey } : {}),
        ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
        ...(isolation === undefined ? {
          env: codexEnvironment, config: codexConfig,
          ...(permissionConfigOverrides.length === 0 && mcpExclusions.length === 0
            ? {}
            : { configOverrides: [...permissionConfigOverrides, ...mcpExclusions] }),
          ...(options.codexPathOverride ? { codexPathOverride: options.codexPathOverride } : {}),
        } : isolation),
      };
      const codex = new Codex(codexClientOptions);
      const thread = threadId
        ? await codex.resumeThread(threadId, threadOptions)
        : await codex.startThread(threadOptions);
      currentThreadId = extractThreadId(thread) || threadId;

      let idleTimeoutId: ReturnType<typeof setTimeout> | undefined;
      const streamAbortController = new AbortController();
      const compactionInterrupt = attemptRolloutObservation === undefined
        ? undefined
        : createCodexCompactionInterrupt(attemptRolloutObservation, streamAbortController.signal);
      if (compactionInterrupt !== undefined) {
        captureCodexSdkExec(streamAbortController.signal, compactionInterrupt.capture);
      }
      if (dispatchGuard !== undefined) {
        const requestSessionId = threadId;
        guardCodexSdkExec(streamAbortController.signal, {
          validate: () => {
            streamAbortController.signal.throwIfAborted();
            dispatchGuard.validate(requestSessionId);
          },
          markDispatched: () => dispatchGuard.markDispatched(),
        });
      }
      const timeoutMessage = `Codex stream timed out after ${Math.floor(CODEX_STREAM_IDLE_TIMEOUT_MS / 60000)} minutes of inactivity`;
      let abortCause: 'timeout' | 'external' | undefined;
      let diagRef: StreamDiagnostics | undefined;
      const state = createStreamTrackingState();

      const resetIdleTimeout = (): void => {
        if (idleTimeoutId !== undefined) {
          clearTimeout(idleTimeoutId);
        }
        idleTimeoutId = setTimeout(() => {
          diagRef?.onIdleTimeoutFired();
          abortCause = 'timeout';
          streamAbortController.abort(new Error(timeoutMessage));
        }, CODEX_STREAM_IDLE_TIMEOUT_MS);
      };

      const onExternalAbort = (): void => {
        abortCause = 'external';
        streamAbortController.abort(options.abortSignal?.reason);
      };

      if (options.abortSignal) {
        if (options.abortSignal.aborted) {
          abortCause = 'external';
          streamAbortController.abort(options.abortSignal.reason);
        } else {
          options.abortSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      try {
        log.debug('Executing Codex thread', {
          agentType,
          model: options.model,
          hasSystemPrompt: !!options.systemPrompt,
          configProfile: options.configProfile,
          permissionControl: options.permissionControl ?? 'takt',
          attempt,
        });

        const diag = createStreamDiagnostics('codex-sdk', { agentType, model: options.model, attempt });
        diagRef = diag;

        const turnOptions: TurnOptions = {
          signal: streamAbortController.signal,
          ...(options.outputSchema ? { outputSchema: options.outputSchema } : {}),
        };
        const { events } = await thread.runStreamed(input, turnOptions);
        resetIdleTimeout();
        diag.onConnected();

        // The latest agent message after the last tool call is the answer; earlier messages are working
        // text (progress notes, commentary). Only a completed message is final enough for notices and
        // structured output.
        let lastAgentMessage = { text: '', completed: false };
        let sawAgentText = false;
        let success = true;
        let failureMessage = '';
        let providerUsage: ProviderUsageSnapshot | undefined;
        let sawTurnCompleted = false;
        let lastStreamErrorMessage: string | undefined;
        let stoppedForCompaction = false;

        try {
          for await (const event of events as AsyncGenerator<CodexEvent>) {
            resetIdleTimeout();
            diag.onFirstEvent(event.type);
            diag.onEvent(event.type);

            if (event.type === 'thread.started') {
              currentThreadId = typeof event.thread_id === 'string' ? event.thread_id : currentThreadId;
              emitInit(onStream, options.model, currentThreadId);
              continue;
            }

            if (event.type === 'turn.started') {
              compactionInterrupt?.start(currentThreadId);
              continue;
            }

            if (event.type === 'compacted') {
              signalCompaction(currentThreadId);
              continue;
            }

            if (event.type === 'turn.completed') {
              compactionInterrupt?.stopWatching();
              sawTurnCompleted = true;
              providerUsage = extractProviderUsageFromTurnCompleted(event);
              continue;
            }

            if (event.type === 'turn.failed') {
              compactionInterrupt?.stopWatching();
              success = false;
              if (event.error && typeof event.error === 'object' && 'message' in event.error) {
                failureMessage = String((event.error as { message?: unknown }).message ?? '');
              }
              diag.onStreamError('turn.failed', failureMessage);
              break;
            }

            if (event.type === 'error') {
              // Exec also emits reconnect notices as errors without its retry marker.
              lastStreamErrorMessage = typeof event.message === 'string' ? event.message : 'Unknown error';
              diag.onStreamError('error', lastStreamErrorMessage);
              continue;
            }

            if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
              const item = event.item as CodexItem | undefined;
              if (!item) {
                continue;
              }
              if (isCodexToolItem(item)) {
                lastAgentMessage = { text: '', completed: false };
              } else if (event.type !== 'item.started' && item.type === 'agent_message' && typeof item.text === 'string') {
                lastAgentMessage = { text: item.text, completed: event.type === 'item.completed' };
                sawAgentText ||= item.text.trim().length > 0;
              }
              if (event.type === 'item.started') {
                emitCodexItemStart(item, onStream, state);
              } else if (event.type === 'item.updated') {
                emitCodexItemUpdate(item, onStream, state);
              } else {
                emitCodexItemCompleted(item, onStream, state);
              }
              continue;
            }
          }
        } catch (error) {
          // Exec exposes an interrupted turn as exit 1 with no terminal JSONL event.
          // Its independently persisted turn record must confirm that this was our interrupt.
          if (sawTurnCompleted || !getErrorMessage(error).startsWith('Codex Exec exited with code 1:')
            || !await compactionInterrupt?.confirmStopped()) throw error;
          streamAbortController.signal.throwIfAborted();
          signalCompaction(currentThreadId);
          stoppedForCompaction = true;
        }

        const finalAnswer = stoppedForCompaction && !lastAgentMessage.completed ? '' : lastAgentMessage.text.trim();
        const completedAnswer = lastAgentMessage.completed ? finalAnswer : '';
        const streamErrorFailureMessage = success
          && !sawTurnCompleted
          && !stoppedForCompaction
          && !sawAgentText
          ? lastStreamErrorMessage
          : undefined;
        const failedAfterStreamError = streamErrorFailureMessage !== undefined;
        if (failedAfterStreamError) {
          success = false;
          failureMessage = streamErrorFailureMessage;
        }

        const boundedStreamFailureMessage = success
          ? undefined
          : boundCodexFailureMessage(failureMessage, options, false);
        diag.onCompleted(success ? 'normal' : 'error', boundedStreamFailureMessage);

        if (!success) {
          const failure = this.resolveFailureDetail(
            failureMessage || 'Codex execution failed',
            streamAbortController.signal,
            options.abortSignal,
            abortCause,
            timeoutMessage,
            threadId,
          );
          const rateLimitClass = classifyRateLimitError(failureMessage);
          if (
            failure.category === AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR
            && (rateLimitClass === 'Exhausted'
              || (rateLimitClass === 'Transient'
                && (compactionInterrupt?.wasRequested() || state.observedToolUse || standardRetryCount >= RATE_LIMIT_MAX_RETRIES)))
          ) {
            const rateLimitedResponse = this.buildRateLimitedResponse(
              agentType,
              currentThreadId,
              failureMessage,
              options,
              totalRetryCount(),
            );
            emitResult(onStream, false, rateLimitedResponse.error ?? rateLimitedResponse.content, currentThreadId);
            return rateLimitedResponse;
          }

          if (!options.callerManagedSession && !compactionInterrupt?.wasRequested()
            && (!failedAfterStreamError || rateLimitClass === 'Transient')
            && this.shouldRetry(failure, standardRetryCount, timeoutRetryCount)) {
            rememberRetryFailure(failure, currentThreadId, state.activeTool,
              failure.category === AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR && rateLimitClass === 'Transient'
                ? failureMessage : undefined);
            const boundedFailureMessage = boundCodexFailureMessage(failure.reason, options, true);
            log.info('Retrying Codex call after transient failure', {
              agentType,
              attempt,
              message: boundedFailureMessage,
            });
            threadId = currentThreadId;
            const retryState = this.recordRetry(failure.category, standardRetryCount, timeoutRetryCount);
            standardRetryCount = retryState.standardRetryCount;
            timeoutRetryCount = retryState.timeoutRetryCount;
            await waitForRateLimitRetry(retryState.retryAttempt, options.abortSignal);
            continue;
          }

          const finalFailure = this.withReconnectFailureDiagnostics(failure, state.activeTool);
          const errorResponse = this.buildErrorResponse(
            agentType,
            currentThreadId,
            finalFailure,
            options,
            totalRetryCount(),
          );
          emitResult(
            onStream,
            false,
            errorResponse.error ?? errorResponse.content,
            currentThreadId,
            finalFailure.category,
          );
          return errorResponse;
        }

        if (isRateLimitNoticeResponse(completedAnswer)) {
          const rateLimitedResponse = this.buildRateLimitedResponse(
            agentType,
            currentThreadId,
            completedAnswer,
            options,
            totalRetryCount(),
            'error_text',
          );
          emitResult(onStream, false, rateLimitedResponse.error ?? rateLimitedResponse.content, currentThreadId);
          return {
            ...rateLimitedResponse,
            providerUsage: providerUsage ?? {
              usageMissing: true,
              reason: USAGE_MISSING_REASONS.NOT_AVAILABLE,
            },
          };
        }

        const structuredOutput = parseStructuredOutput(completedAnswer, !!options.outputSchema);
        // JSON（または fence）で始まる純粋な structured 応答は、拒否文を引用していても拒否ではない。
        // 拒否文で始まる応答は、末尾に JSON が続いていてもこの除外に該当しない。
        // 判定は content と同じ最後の agent message だけを対象とし、それより前の進捗メモは見ない。
        // 長い前置きに続く拒否は見逃す可能性があるが、その場合は従来どおりルール不一致の fail-fast に落ちるだけで、正常応答を
        // 誤って拒否扱いして枯渇エラーにする誤検出よりも安全側である。
        const looksLikePureStructuredOutput = structuredOutput !== undefined
          && (finalAnswer.startsWith('{') || finalAnswer.startsWith('```'));
        const refusalDetected = !looksLikePureStructuredOutput && isCodexSafetyRefusal(finalAnswer);
        if (refusalDetected) {
          if (!options.callerManagedSession && !stoppedForCompaction && refusalRetryCount < CODEX_REFUSAL_MAX_RETRIES) {
            rememberRetryFailure(createProviderErrorFailure(
              `Codex safety filter refused the request after ${attempt} attempts: ${finalAnswer.slice(0, 200)}`,
            ), currentThreadId, undefined);
            refusalRetryCount += 1;
            log.info('Retrying Codex call after safety-filter refusal', { agentType, attempt, refusalRetryCount });
            // 拒否文脈を持ち越さないため、この call がセッションを開始した場合は
            // 新セッションでやり直す。呼び出し元から渡された既存セッションは
            // 後続フェーズの継続に必要なので破棄せず、同一セッションで再試行する。
            threadId = options.sessionId;
            await waitForRateLimitRetry(refusalRetryCount, options.abortSignal);
            continue;
          }
          const failure = createProviderErrorFailure(
            `Codex safety filter refused the request after ${attempt} attempt${attempt === 1 ? '' : 's'}: ${finalAnswer.slice(0, 200)}`,
          );
          const errorResponse = this.buildErrorResponse(
            agentType,
            currentThreadId,
            failure,
            options,
            totalRetryCount(),
          );
          emitResult(
            onStream,
            false,
            errorResponse.error ?? errorResponse.content,
            currentThreadId,
            failure.category,
          );
          return errorResponse;
        }

        if (!compactedThreadIds.has(currentThreadId)
          && await detectCodexCompaction(callRolloutObservation, currentThreadId)) {
          signalCompaction(currentThreadId);
        }
        emitResult(onStream, true, finalAnswer, currentThreadId);

        const response: AgentResponse = {
          persona: agentType,
          status: 'done',
          content: finalAnswer,
          timestamp: new Date(),
          sessionId: currentThreadId,
          ...(stoppedForCompaction && !lastAgentMessage.completed && lastAgentMessage.text.trim() !== ''
            ? { partialOutput: lastAgentMessage.text } : {}),
          structuredOutput,
          providerUsage: providerUsage ?? {
            usageMissing: true,
            reason: USAGE_MISSING_REASONS.NOT_AVAILABLE,
          },
          ...(totalRetryCount() > 0 ? { retryCount: totalRetryCount() } : {}),
        };
        return response;
      } catch (error) {
        if (error instanceof SessionDiscardedBeforeDispatch) {
          if (lastSentFailure === undefined) throw error;
          const response = lastSentFailure();
          emitResult(onStream, false, response.error ?? response.content, response.sessionId, response.failureCategory);
          return response;
        }
        const rawErrorMessage = error instanceof Error ? error.message : String(error);
        let failure = this.resolveFailureDetail(
          redactExecutionSecrets(rawErrorMessage),
          streamAbortController.signal,
          options.abortSignal,
          abortCause,
          timeoutMessage,
          threadId,
        );
        const rateLimitClass = classifyRateLimitError(rawErrorMessage);
        if (
          failure.category === AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR
          && (rateLimitClass === 'Exhausted'
            || (rateLimitClass === 'Transient'
              && (compactionInterrupt?.wasRequested() || state.observedToolUse || standardRetryCount >= RATE_LIMIT_MAX_RETRIES)))
        ) {
          const rateLimitedResponse = this.buildRateLimitedResponse(
            agentType,
            currentThreadId,
            rawErrorMessage,
            options,
            totalRetryCount(),
          );
          emitResult(onStream, false, rateLimitedResponse.error ?? rateLimitedResponse.content, currentThreadId);
          return rateLimitedResponse;
        }

        const errorMessage = formatAgentFailure(failure);

        const boundedErrorMessage = boundCodexFailureMessage(errorMessage, options, false);
        diagRef?.onCompleted(
          failure.category === AGENT_FAILURE_CATEGORIES.STREAM_IDLE_TIMEOUT
            ? 'timeout'
            : failure.category === AGENT_FAILURE_CATEGORIES.EXTERNAL_ABORT
              || failure.category === AGENT_FAILURE_CATEGORIES.PART_TIMEOUT
              ? 'abort'
              : 'error',
          boundedErrorMessage,
        );

        if (!options.callerManagedSession && !compactionInterrupt?.wasRequested()
          && this.shouldRetry(failure, standardRetryCount, timeoutRetryCount)) {
          rememberRetryFailure(failure, currentThreadId, state.activeTool,
            failure.category === AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR && rateLimitClass === 'Transient'
              ? rawErrorMessage : undefined);
          const retryErrorMessage = boundCodexFailureMessage(errorMessage, options, true);
          log.info('Retrying Codex call after transient exception', {
            agentType,
            attempt,
            errorMessage: retryErrorMessage,
          });
          threadId = currentThreadId;
          const retryState = this.recordRetry(failure.category, standardRetryCount, timeoutRetryCount);
          standardRetryCount = retryState.standardRetryCount;
          timeoutRetryCount = retryState.timeoutRetryCount;
          try {
            await waitForRateLimitRetry(retryState.retryAttempt, options.abortSignal);
            continue;
          } catch (retryError) {
            failure = this.resolveFailureDetail(getErrorMessage(retryError), streamAbortController.signal,
              options.abortSignal, abortCause, timeoutMessage, threadId);
          }
        }

        const finalFailure = this.withReconnectFailureDiagnostics(failure, state.activeTool);
        const errorResponse = this.buildErrorResponse(
          agentType,
          currentThreadId,
          finalFailure,
          options,
          totalRetryCount(),
        );
        emitResult(
          onStream,
          false,
          errorResponse.error ?? errorResponse.content,
          currentThreadId,
          finalFailure.category,
        );

        return errorResponse;
      } finally {
        compactionInterrupt?.stopWatching();
        if (idleTimeoutId !== undefined) {
          clearTimeout(idleTimeoutId);
        }
        if (options.abortSignal) {
          options.abortSignal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    throw new Error('Unreachable: Codex retry loop exhausted without returning');
  }

  /** Call Codex with a custom agent configuration (system prompt + prompt) */
  async callCustom(
    agentName: string,
    prompt: string,
    systemPrompt: string,
    options: CodexCallOptions,
  ): Promise<AgentResponse> {
    return this.call(agentName, prompt, {
      ...options,
      systemPrompt,
    });
  }
}

const defaultClient = new CodexClient();

export async function callCodex(
  agentType: string,
  prompt: string,
  options: CodexCallOptions,
): Promise<AgentResponse> {
  return defaultClient.call(agentType, prompt, options);
}

export async function callCodexCustom(
  agentName: string,
  prompt: string,
  systemPrompt: string,
  options: CodexCallOptions,
): Promise<AgentResponse> {
  return defaultClient.callCustom(agentName, prompt, systemPrompt, options);
}
