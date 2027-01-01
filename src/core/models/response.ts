/**
 * Agent response and session state types
 */

import type { Status, RuleMatchMethod } from './status.js';
import { AGENT_FAILURE_CATEGORIES, type AgentFailureCategory } from '../../shared/types/agent-failure.js';
import type { ProviderType } from '../../shared/types/provider.js';
import type { MachineCheckEvidence } from './machine-check-types.js';

export type AgentErrorKind = 'rate_limit';
export const RATE_LIMIT_ERROR_MESSAGE = 'Rate limit exceeded. Please try again later.';

export function resolveAgentErrorMessage(
  errorKind: AgentErrorKind | undefined,
  fallbackMessage: string,
): string {
  if (errorKind === 'rate_limit' && fallbackMessage.trim().length === 0) {
    return RATE_LIMIT_ERROR_MESSAGE;
  }

  return fallbackMessage;
}

export function sumRetryCounts(
  responses: readonly Pick<AgentResponse, 'retryCount'>[],
): number | undefined {
  const retryCount = responses.reduce((sum, response) => sum + (response.retryCount ?? 0), 0);
  return retryCount > 0 ? retryCount : undefined;
}

export interface ProviderUsageSnapshot {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  usageMissing: boolean;
  reason?: string;
}

export interface RateLimitInfo {
  provider: ProviderType;
  detectedAt: Date;
  resetAtRaw?: string;
  source: 'sdk_error' | 'stream_marker' | 'error_text';
  /** Classification of the full provider text, made before the error message is truncated. */
  rateLimitClass?: 'Transient' | 'Exhausted';
}

/** Response from an agent execution */
export interface AgentResponse {
  persona: string;
  status: Status;
  content: string;
  /** Provider-confirmed visible assistant text from an incomplete turn, never diagnostics. */
  partialOutput?: string;
  timestamp: Date;
  sessionId?: string;
  /** Error message when the query failed (e.g., API error, rate limit) */
  error?: string;
  /** Machine-readable error classification normalized at the provider boundary */
  errorKind?: AgentErrorKind;
  /** Rate limit metadata normalized at the provider boundary */
  rateLimitInfo?: RateLimitInfo;
  /** Machine-readable failure classification normalized at the provider boundary */
  failureCategory?: AgentFailureCategory;
  /** Session failure evidence used by Phase 1 recovery independently of the reported diagnostic. */
  sessionFailureReason?: 'new_session_id_collision' | 'resume_refused' | 'resume_process_exited';
  /** Matched rule index (0-based) when rules-based detection was used */
  matchedRuleIndex?: number;
  /** How the rule match was detected */
  matchedRuleMethod?: RuleMatchMethod;
  systemWaitTimeout?: boolean;
  /** Workflow-side failure that must be sent to the next work attempt. */
  beforeReportGateFailed?: true;
  beforeReportGateGuidance?: string;
  /** Machine-check terminal failures bypass agent error rules and AI recovery decisions. */
  machineCheckAbort?: true;
  /** Final structured evidence propagated to the dedicated workflow abort contract. */
  machineCheckEvidence?: MachineCheckEvidence;
  /** Failures from the latest parallel attempt, scoped to their originating child. */
  parallelBeforeReportGateFailures?: readonly AgentResponse[];
  /** Structured output returned by provider SDK (JSON Schema mode) */
  structuredOutput?: Record<string, unknown>;
  /** Structured output the provider parsed but rejected against the requested schema */
  rejectedStructuredOutput?: Record<string, unknown>;
  /** Provider-native usage payload normalized for TAKT observability */
  providerUsage?: ProviderUsageSnapshot;
  /** Number of provider-level retry attempts performed before this response */
  retryCount?: number;
  /**
   * Provider 内部のデバッグスナップショット（例: OpenCode の tool health
   * メトリクス）。閾値校正・調査用の観測データであり、制御フローには使わない。
   */
  debugInfo?: Record<string, unknown>;
}

export function isRecoverableSessionResumeFailure(response: AgentResponse): boolean {
  if (response.status !== 'error' || response.sessionFailureReason === 'new_session_id_collision') return false;
  return response.failureCategory === AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED
    || (response.failureCategory === AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR
      && (response.sessionFailureReason === 'resume_refused' || response.sessionFailureReason === 'resume_process_exited'));
}
