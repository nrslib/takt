import { executionEnvironment } from '../../shared/utils/execution-env.js';
import { SessionDiscardedBeforeDispatch, type SessionDispatchGuard } from '../../shared/types/session-dispatch.js';
import { createHash, randomBytes } from 'node:crypto';
import { withUpdateAdvice } from '../managed-providers/messages.js';
import { readFileSync, realpathSync, unwatchFile, watchFile } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DeepSeekHarness, HarnessNotification } from './sdk-types.js';
import type { AgentResponse } from '../../core/models/index.js';
import {
  getNestedObservabilityEnvFingerprint,
  observabilitySnapshotOf,
  pickNestedObservabilityEnv,
} from '../../shared/telemetry/index.js';
import { pickRepositoryIdentityEnv } from '../../shared/utils/repository-identity-env.js';
import {
  AGENT_FAILURE_CATEGORIES,
  classifyAbortSignalReason,
  createPartTimeoutFailure,
  createProviderErrorFailure,
  createProviderStreamParseFailure,
  createSessionContinuationUnsupportedFailure,
  formatAgentFailure,
  type AgentFailureDetail,
} from '../../shared/types/agent-failure.js';
import type { StreamCallback, StreamEvent } from '../../shared/types/provider.js';
import {
  getErrorMessage,
  sanitizeTerminalText,
} from '../../shared/utils/index.js';
import {
  createBoundedSensitiveValues,
} from '../../shared/utils/sensitiveText.js';
import { maskSensitiveTextChunks, SensitiveTextStreamBuffer, type SensitiveTextCommit } from '../../shared/utils/sensitive-stream.js';
import { sanitizeSensitiveValueWithStringReplacer } from '../../shared/utils/sensitive-value.js';
import { maskSensitiveRanges, sensitiveTextRanges, substringSensitiveRanges } from '../../shared/utils/sensitive-text.js';
import type {
  DeepSeekHarnessProviderOptions,
  DeepSeekReasoningEffort,
} from '../../core/models/workflow-types.js';
import { DEEPSEEK_HARNESS_DEFAULT_CREDENTIAL_REFERENCE, DEEPSEEK_HARNESS_DEFAULT_MODEL, DeepSeekHarnessUnsupportedNodeError } from './constants.js';
import { assertSupportedDeepSeekHarnessPlatform } from './platform.js';
import {
  DeepSeekHarnessInstallRequiredError,
  loadManagedDeepSeekHarnessModules,
  type ManagedDeepSeekHarnessModules,
} from './managed-package.js';
import { parseDeepSeekHarnessModelReference } from './model-reference.js';
import { DeepSeekHarnessNpmPluginResolutionError } from './npm-plugin.js';
import {
  resolveDeepSeekHarnessPlugins,
  type ResolvedDeepSeekHarnessPlugins,
} from './plugin-resolution.js';
import { type DeepSeekCredentialHomeOrigin } from './credential-home.js';
import { resolveConfiguredDeepSeekEndpoint } from './endpoint-consistency.js';
import {
  resolveDeepSeekCredentialBinding,
  type DeepSeekCredentialBinding,
} from './credential-binding.js';
import {
  createDeepSeekCredentialPatch,
  type DeepSeekCredentialPatch,
} from './credential-patch.js';
import {
  buildCredentialDiagnostic,
  buildDeepSeekRuntimeFailureDiagnostic,
  buildDeepSeekSdkFailureDiagnostic,
  classifyDeepSeekRuntimeCredentialFailure,
  classifyDeepSeekRuntimeFailure,
  projectDeepSeekRuntimeMessage,
  DeepSeekCredentialDiagnosticError,
  type DeepSeekRuntimeFailureEvidence,
  type DeepSeekCredentialFailureClassification,
} from './credential-diagnostics.js';
import {
  abortError,
  createSessionDispatchQueue,
  waitForAbortable,
} from './session-dispatch.js';
import {
  assertDeepSeekRuntimeCreationAllowed,
  DeepSeekRuntimeCreationBlockedError,
  DeepSeekRuntimeBusyError,
  deepSeekCleanupBlockedMessage,
  deepSeekContinuationMessage,
  getDeepSeekRuntimePaths,
  acknowledgeDeepSeekRuntimeCleanup,
  markDeepSeekSessionUsed,
  markDeepSeekCleanupFailure,
  withDeepSeekRuntimeCreation,
} from './runtime-state.js';
import type { DeepSeekHarnessCallOptions, DeepSeekPermissionPreset } from './types.js';
const DEEPSEEK_HARNESS_STARTUP_TIMEOUT_MS = 30_000;
const DEEPSEEK_HARNESS_CALL_TIMEOUT_MS = 3_600_000;
const DEEPSEEK_HARNESS_SHUTDOWN_TIMEOUT_MS = 1_000;
const DEEPSEEK_HARNESS_DISPOSAL_GRACE_MS = 15_000;
const DEEPSEEK_HARNESS_MAX_ERROR_BYTES = 8 * 1024;
const DEEPSEEK_HARNESS_MAX_NODE_TIMER_MS = 2_147_483_647;
const DEEPSEEK_HARNESS_RUNTIME_ENV_NAMES = ['PATH'] as const;
const DEEPSEEK_HARNESS_NPM_PLUGIN_LOAD_FAILURE_MARKER = 'TAKT_DSH_CORDIS_NPM_PLUGIN_LOAD_FAILURE';
const DEEPSEEK_HARNESS_NPM_PLUGIN_LOAD_FAILURE_MESSAGE =
  'DeepSeek Harness npm plugin failed to load';
// 0.3.0-rc.4 answers in-flight requests with this error while the supervisor tears the runtime down.
const DEEPSEEK_HARNESS_SERVER_SHUTTING_DOWN_MESSAGE = 'SDK server is shutting down';

interface HarnessRunResult {
  sessionId: string;
  finalResponse: string;
  finishReason: string | null;
}

interface ResponseTextChunk {
  field: 'text' | 'thinking';
  text: string;
}

interface ResponseRedactionContext {
  pendingChunks: ResponseTextChunk[];
  buffer: SensitiveTextStreamBuffer;
  toolInputValues: ReturnType<typeof createBoundedSensitiveValues>;
  toolBoundaryText: string;
}

interface HarnessStreamState {
  initializedSessions: Set<string>;
  sawSessionEvent: boolean;
  sawTextBySession: Set<string>;
  pendingTextDeltasBySession: Set<string>;
  pendingThinkingDeltasBySession: Set<string>;
  responseRedactionContext: ResponseRedactionContext;
  answerBySession: Map<string, string>;
  emittedToolUses: Set<string>;
  emittedToolResults: Set<string>;
  finishReason?: string;
  failureReason?: string;
}

class DeepSeekHarnessProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeepSeekHarnessProtocolError';
  }
}

class DeepSeekHarnessTransportError extends Error {
  /** Attach safe transport metadata; persisted quarantine permits a completed other turn, not a claim of process exit. */
  constructor(
    message: string,
    readonly sdkCode?: string,
    readonly sdkMessage?: string,
    readonly cleanupBarrierPersisted = false,
  ) {
    super(message);
    this.name = 'DeepSeekHarnessTransportError';
  }
}

/** These failures can occur only after the runtime exit has been confirmed. */
function isPostExitDisposalError(error: unknown): boolean {
  return error instanceof DeepSeekHarnessTransportError
    && (error.sdkCode === 'credential-patch-cleanup-failed' || error.sdkCode === 'plugin-cleanup-failed');
}

class DeepSeekHarnessTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeepSeekHarnessTimeoutError';
  }
}

class DeepSeekHarnessTurnEndError extends Error {
  constructor(
    readonly responseStatus: 'blocked' | 'error',
    message: string,
  ) {
    super(message);
    this.name = 'DeepSeekHarnessTurnEndError';
  }
}

class DeepSeekHarnessProviderError extends Error {
  constructor(
    message: string,
    readonly providerCode?: string,
    readonly providerMessage?: string,
  ) {
    super(message);
    this.name = 'DeepSeekHarnessProviderError';
  }
}

interface ResolvedDeepSeekConfiguration {
  provider: string;
  model: string;
  cwd: string;
  systemPrompt?: string;
  permissionMode?: DeepSeekPermissionPreset;
  executionPhase?: 1 | 2 | 3;
  maxTokens?: number;
  requestTimeoutMs: number;
  shutdownTimeoutMs: number;
  reasoningEffort?: DeepSeekReasoningEffort;
}

interface CredentialFailureContext {
  sourceHomeOrigin?: DeepSeekCredentialHomeOrigin;
  reference?: string;
}

interface ProcessEnvironmentResolution {
  env: NodeJS.ProcessEnv;
  knownSecrets: Record<string, string>;
  nestedObservabilityFingerprint: string;
}

/** Recognize JSON objects while excluding null and arrays. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Reject malformed protocol objects using a fixed field description. */
function requireRecord(value: unknown, description: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new DeepSeekHarnessProtocolError(`DeepSeek Harness returned a malformed ${description}`);
  }
  return value;
}

/** Validate protocol text before event normalization. */
function requireString(value: unknown, description: string): string {
  if (typeof value !== 'string') {
    throw new DeepSeekHarnessProtocolError(`DeepSeek Harness returned a malformed ${description}`);
  }
  return value;
}

/** Resolve bounded timeout/token options without zero or integer overflow. */
function requirePositiveSafeInteger(
  value: number | undefined,
  name: string,
  maximum = Number.MAX_SAFE_INTEGER,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new Error(
      `DeepSeek Harness ${name} must be a positive safe integer no greater than ${maximum}`,
    );
  }
  return value;
}

/** Read cancellation state without requiring a caller-provided signal. */
function isAbortSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Resolve ancestor symlinks while preserving a not-yet-created path tail. */
function canonicalizePathWithMissingTail(pathValue: string): string {
  const missingSegments: string[] = [];
  let current = pathValue;
  while (true) {
    try {
      const canonicalPath = realpathSync(current);
      return missingSegments.reduceRight(
        (parent, segment) => path.join(parent, segment),
        canonicalPath,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new Error(`DeepSeek Harness path cannot be resolved: ${pathValue}`, { cause: error });
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw new Error(`DeepSeek Harness path cannot be resolved: ${pathValue}`, { cause: error });
      }
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

/** Reject unsafe SDK IDs before using them in runtime state or output. */
function assertSafeSessionId(sessionId: string | undefined): void {
  if (sessionId === undefined) {
    return;
  }
  if (
    sessionId.length === 0
    || sessionId === '.'
    || sessionId === '..'
    || [0, 10, 13].some((code) => sessionId.includes(String.fromCharCode(code)))
    || path.isAbsolute(sessionId)
    || path.win32.isAbsolute(sessionId)
    || /^[A-Za-z]:/u.test(sessionId)
    || sessionId.includes('/')
    || sessionId.includes('\\')
  ) {
    throw new Error(
      'DeepSeek Harness sessionId must be a non-empty path-safe identifier without NUL, '
      + 'carriage-return, line-feed, or path separators',
    );
  }
}

/** Prevent identifiers from carrying credentials into non-text stream fields. */
function assertOpaqueProtocolIdentifier(
  identifier: string,
  knownSecrets: Record<string, string>,
  description: string,
): void {
  if (sanitizeKnownSecrets(identifier, knownSecrets) !== identifier) {
    throw new Error(`DeepSeek Harness ${description} must not contain configured secret values`);
  }
}

/** Enforce credential-safe session IDs without rewriting their identity. */
function assertOpaqueSessionId(
  sessionId: string | undefined,
  knownSecrets: Record<string, string>,
): void {
  if (sessionId !== undefined) {
    assertOpaqueProtocolIdentifier(sessionId, knownSecrets, 'sessionId');
  }
}

/** Refuse credential-bearing tool IDs without breaking call/result correlation. */
function assertOpaqueToolId(id: string, knownSecrets: Record<string, string>): void {
  assertOpaqueProtocolIdentifier(id, knownSecrets, 'tool ID');
}

/** Build the supported provider configuration before process creation. */
function resolveDeepSeekConfiguration(
  options: DeepSeekHarnessCallOptions,
  providerOptions: DeepSeekHarnessProviderOptions | undefined,
): ResolvedDeepSeekConfiguration {
  const modelReference = options.model ?? DEEPSEEK_HARNESS_DEFAULT_MODEL;
  const { provider, model } = parseDeepSeekHarnessModelReference(modelReference);
  assertSafeSessionId(options.sessionId);
  const cwd = canonicalizePathWithMissingTail(path.resolve(options.cwd));
  const maxTokens = requirePositiveSafeInteger(providerOptions?.maxTokens, 'maxTokens');
  const requestTimeoutMs = requirePositiveSafeInteger(
    providerOptions?.requestTimeoutMs,
    'requestTimeoutMs',
    DEEPSEEK_HARNESS_MAX_NODE_TIMER_MS,
  ) ?? DEEPSEEK_HARNESS_CALL_TIMEOUT_MS;
  const shutdownTimeoutMs = requirePositiveSafeInteger(
    providerOptions?.shutdownTimeoutMs,
    'shutdownTimeoutMs',
    DEEPSEEK_HARNESS_MAX_NODE_TIMER_MS,
  ) ?? DEEPSEEK_HARNESS_SHUTDOWN_TIMEOUT_MS;
  const reasoningEffort = providerOptions?.reasoningEffort;
  if (reasoningEffort !== undefined && !['off', 'low', 'high', 'max'].includes(reasoningEffort)) {
    throw new Error(`Invalid DeepSeek reasoning_effort ${JSON.stringify(reasoningEffort)}; expected off, low, high, or max`);
  }
  return {
    provider,
    model,
    cwd,
    ...(options.systemPrompt === undefined ? {} : { systemPrompt: options.systemPrompt }),
    ...(options.permissionMode === undefined ? {} : { permissionMode: options.permissionMode }),
    ...(options.executionPhase === undefined ? {} : { executionPhase: options.executionPhase }),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    requestTimeoutMs,
    shutdownTimeoutMs,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  };
}

interface ConfiguredDeepSeekCredential {
  referenceValue: string | undefined;
  baseUrl: string | undefined;
}

/** Resolve the environment credential without opening the secret store. */
function resolveConfiguredDeepSeekCredential(
  providerOptions: DeepSeekHarnessProviderOptions | undefined,
  childProcessEnv: Readonly<Record<string, string>> | undefined,
  reference: string,
): ConfiguredDeepSeekCredential {
  return {
    referenceValue: childProcessEnv?.[reference] ?? process.env[reference],
    baseUrl: resolveConfiguredDeepSeekEndpoint({ providerOptions, childProcessEnv, ambientEnv: process.env }),
  };
}

/** Collect available environment secrets solely for output redaction. */
function resolveKnownSecrets(
  providerOptions: DeepSeekHarnessProviderOptions | undefined,
  childProcessEnv: Readonly<Record<string, string>> | undefined,
  reference: string,
): Record<string, string> {
  const configured = resolveConfiguredDeepSeekCredential(providerOptions, childProcessEnv, reference);
  return {
    ...(configured.referenceValue === undefined ? {} : { [reference]: configured.referenceValue }),
    ...(configured.baseUrl === undefined ? {} : { DEEPSEEK_BASE_URL: configured.baseUrl }),
  };
}

// URL validation can fail before the process record exists; retain raw configured values so
// reporting that failure does not throw again before the redactor can sanitize it.
/** Build redaction context even when setup fails before runtime creation. */
function resolveKnownSecretsForFailure(
  providerOptions: DeepSeekHarnessProviderOptions | undefined,
  childProcessEnv: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const configured = resolveConfiguredDeepSeekCredential(
    providerOptions,
    childProcessEnv,
    DEEPSEEK_HARNESS_DEFAULT_CREDENTIAL_REFERENCE,
  );
  return {
    ...(configured.referenceValue === undefined
      ? {}
      : { [DEEPSEEK_HARNESS_DEFAULT_CREDENTIAL_REFERENCE]: configured.referenceValue }),
    ...(configured.baseUrl === undefined ? {} : { DEEPSEEK_BASE_URL: configured.baseUrl }),
  };
}

/** Snapshot defined environment values for deterministic credential binding. */
function getAmbientEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      environment[key] = value;
    }
  }
  return environment;
}

/** Include nested-observability settings in runtime reuse compatibility. */
function getProcessNestedObservabilityFingerprint(
  childProcessEnv: Readonly<Record<string, string>> | undefined,
  executionEnvironmentSnapshot: NodeJS.ProcessEnv,
): string {
  const environment = observabilitySnapshotOf(childProcessEnv) ?? getAmbientEnvironment();
  return getNestedObservabilityEnvFingerprint({
    ...environment,
    ...pickRepositoryIdentityEnv(childProcessEnv),
  }, executionEnvironmentSnapshot);
}

/** Separate credential source from runtime home and disable unsafe SDK logs. */
function resolveProcessEnvironment(
  providerOptions: DeepSeekHarnessProviderOptions | undefined,
  childProcessEnv: Readonly<Record<string, string>> | undefined,
  dshHomeDir: string,
  credentialReference: string,
): ProcessEnvironmentResolution {
  const env: NodeJS.ProcessEnv = {};
  for (const name of DEEPSEEK_HARNESS_RUNTIME_ENV_NAMES) {
    const value = childProcessEnv?.[name] ?? process.env[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  Object.assign(
    env,
    pickNestedObservabilityEnv(observabilitySnapshotOf(childProcessEnv) ?? getAmbientEnvironment()),
    pickRepositoryIdentityEnv(childProcessEnv),
  );

  // Only the selected reference is propagated: an unselected credential variable must
  // never stand in for the reference the settings selector chose.
  const referenceValue = childProcessEnv?.[credentialReference] ?? process.env[credentialReference];
  const configuredBaseUrl = resolveConfiguredDeepSeekEndpoint({ providerOptions, childProcessEnv, ambientEnv: process.env });
  if (configuredBaseUrl !== undefined) {
    env.DEEPSEEK_BASE_URL = configuredBaseUrl;
  }
  if (referenceValue !== undefined) {
    env[credentialReference] = referenceValue;
  }
  env.DSH_HOME = dshHomeDir;
  const executionEnvironmentSnapshot = executionEnvironment(env);
  return {
    env: executionEnvironmentSnapshot,
    knownSecrets: resolveKnownSecrets(providerOptions, childProcessEnv, credentialReference),
    nestedObservabilityFingerprint: getProcessNestedObservabilityFingerprint(childProcessEnv, executionEnvironmentSnapshot),
  };
}

/** Canonicalize key order for stable runtime configuration fingerprints. */
function stableValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, stableValue(entry)]),
  );
}

/**
 * Identify a live SDK configuration without embedding credential values.
 */
function processKey(
  configuration: ResolvedDeepSeekConfiguration,
  providerOptions: DeepSeekHarnessProviderOptions | undefined,
  environment: ProcessEnvironmentResolution,
  binding: DeepSeekCredentialBinding,
  denyUserQuestions: boolean,
  includePermissionMode = true,
  includeSystemPrompt = true,
): string {
  const { systemPrompt, permissionMode, ...baseIdentityConfiguration } = configuration;
  const identityConfiguration = includePermissionMode && permissionMode !== undefined
    ? { ...baseIdentityConfiguration, permissionMode }
    : baseIdentityConfiguration;
  const secretFingerprint = createHash('sha256')
    .update(JSON.stringify(environment.knownSecrets))
    .digest('hex');
  const nonSecretProviderOptions = Object.fromEntries(
    Object.entries(providerOptions ?? {})
      .filter(([name, value]) => value !== undefined && name !== 'baseUrl'),
  );
  return JSON.stringify({
    configuration: identityConfiguration,
    ...(!includeSystemPrompt || systemPrompt === undefined
      ? {}
      : { systemPromptFingerprint: createHash('sha256').update(systemPrompt).digest('hex') }),
    denyUserQuestions,
    providerOptions: stableValue(nonSecretProviderOptions),
    secretFingerprint,
    credentialFingerprint: binding.fingerprint,
    nestedObservabilityFingerprint: environment.nestedObservabilityFingerprint,
  });
}

/** Configured credentials retain DeepSeek's substring contract; input candidates retain the shared rules. */
function sanitizeKnownSecrets(text: string, knownSecrets: Record<string, string>, values?: ReadonlySet<string>): string {
  if (values === undefined) {
    const configured = createBoundedSensitiveValues();
    configured.collect({ token: Object.values(knownSecrets) });
    values = configured.values;
  }
  return maskSensitiveRanges(text, [
    ...sensitiveTextRanges(text, values),
    ...substringSensitiveRanges(text, Object.values(knownSecrets)),
  ]);
}

/** Convert diagnostic values into redacted, control-character-safe text. */
function safeMessage(value: unknown, knownSecrets: Record<string, string>, toolInputValues: ReturnType<typeof createBoundedSensitiveValues>): string {
  const known = createBoundedSensitiveValues();
  known.collect({ token: Object.values(knownSecrets) });
  known.collect(toolInputValues);
  const sanitized = sanitizeTerminalText(
    sanitizeKnownSecrets(getErrorMessage(value), knownSecrets, known.values),
  );
  if (Buffer.byteLength(sanitized, 'utf8') <= DEEPSEEK_HARNESS_MAX_ERROR_BYTES) {
    return sanitized;
  }
  return `${Buffer.from(sanitized).subarray(0, DEEPSEEK_HARNESS_MAX_ERROR_BYTES).toString('utf8')}...`;
}

/** Mask the whole committed span before splitting it back into its original channels. */
function drainResponseRedactedChunks(
  context: ResponseRedactionContext,
  commit: SensitiveTextCommit,
): ResponseTextChunk[] {
  const { committed, pending } = maskSensitiveTextChunks(commit, context.pendingChunks);
  context.pendingChunks = pending;
  return committed;
}

/** Convert a redacted text/thinking chunk into a provider-neutral event. */
function responseTextEvent(chunk: ResponseTextChunk): StreamEvent {
  return chunk.field === 'text'
    ? { type: 'text', data: { text: chunk.text } }
    : { type: 'thinking', data: { thinking: chunk.text } };
}

/** Mask a current chunk even when it contains only the next, still-incomplete part of a known value. */
function knownContinuationRanges(boundary: string, text: string, values: ReadonlySet<string>) {
  const ranges: { start: number; end: number }[] = [];
  let complete = false;
  for (const value of values) {
    for (let split = 1; split < value.length; split += 1) {
      if (!boundary.endsWith(value.slice(0, split))) continue;
      const remainder = value.slice(split);
      const length = text.startsWith(remainder)
        ? remainder.length
        : remainder.startsWith(text) ? text.length : 0;
      if (length > 0) ranges.push({ start: 0, end: length });
      if (text.startsWith(remainder)) complete = true;
    }
  }
  return { ranges, complete };
}

/** Buffer text so credentials split across notifications remain redacted. */
function writeResponseRedactedChunks(
  context: ResponseRedactionContext,
  text: string,
  field: ResponseTextChunk['field'],
  knownSecrets: Record<string, string>,
): ResponseTextChunk[] {
  if (field === 'text' && context.toolBoundaryText.length > 0 && text.length > 0) {
    const combined = context.toolBoundaryText + text;
    const boundary = context.toolBoundaryText.length;
    const values = new Set(Object.values(knownSecrets));
    for (const value of context.buffer.sensitiveValues.values) values.add(value);
    const knownRanges = substringSensitiveRanges(combined, values);
    // Do not join a capitalized natural-language sentence to the earlier assignment. Short credential
    // fragments still need the generic pattern check, including when the next chunk completes them.
    const startsNaturalLanguage = /^[A-Z]/u.test(text) && /\s/u.test(text);
    const candidateRanges = startsNaturalLanguage ? [] : sensitiveTextRanges(combined, new Set());
    const boundaryRanges = [...knownRanges, ...candidateRanges]
      .filter((range) => range.end > boundary)
      .map((range) => ({
        start: Math.max(0, range.start - boundary),
        end: Math.min(text.length, range.end - boundary),
      }));
    const continuation = knownContinuationRanges(context.toolBoundaryText, text, values);
    const ranges = [...boundaryRanges, ...continuation.ranges];
    text = maskSensitiveRanges(text, ranges);
    context.toolBoundaryText = continuation.complete || /\s/u.test(text) ? '' : combined.slice(-4096);
  }
  const previous = context.pendingChunks.at(-1);
  if (previous?.field === field) {
    previous.text += text;
  } else {
    context.pendingChunks.push({ field, text });
  }
  return drainResponseRedactedChunks(context, context.buffer.write(text, { token: Object.values(knownSecrets) }, Object.values(knownSecrets)));
}

/** Deliver sanitized events while preserving already-validated opaque identifier fields. */
function invokeStream(
  onStream: StreamCallback | undefined,
  event: StreamEvent,
  knownSecrets: Record<string, string>,
  preserveValidatedField?: 'sessionId' | 'id',
  responseRedactionContext?: ResponseRedactionContext,
  streamField?: 'text' | 'thinking',
): void {
  if (responseRedactionContext !== undefined && streamField !== undefined) {
    const eventData = event.data as unknown as Record<string, unknown>;
    const streamValue = eventData[streamField];
    if (typeof streamValue === 'string') {
      const chunks = writeResponseRedactedChunks(responseRedactionContext, streamValue, streamField, knownSecrets);
      for (const chunk of chunks) onStream?.(responseTextEvent(chunk));
      return;
    }
  }
  if (responseRedactionContext !== undefined) {
    if (event.type === 'tool_use') {
      responseRedactionContext.toolInputValues.collect(event.data.input);
      responseRedactionContext.buffer.sensitiveValues.collect(event.data.input);
      responseRedactionContext.toolBoundaryText = responseRedactionContext.pendingChunks
        .map((chunk) => chunk.text).join('').slice(-4096);
    }
    flushHarnessResponseRedactor(responseRedactionContext, onStream, knownSecrets);
  }
  const known = createBoundedSensitiveValues();
  known.collect({ token: Object.values(knownSecrets) });
  if (responseRedactionContext !== undefined) known.collect(responseRedactionContext.toolInputValues);
  known.collect(event);
  const sanitized = { ...event, data: sanitizeSensitiveValueWithStringReplacer(event.data,
    (text) => ({ value: sanitizeKnownSecrets(text, knownSecrets, known.values) })) } as StreamEvent;
  if (preserveValidatedField === undefined) {
    onStream?.(sanitized);
    return;
  }
  const value = (event.data as unknown as Record<string, unknown>)[preserveValidatedField];
  if (typeof value !== 'string') {
    onStream?.(sanitized);
    return;
  }
  onStream?.({
    ...sanitized,
    data: {
      ...(sanitized.data as unknown as Record<string, unknown>),
      [preserveValidatedField]: value,
    },
  } as unknown as StreamEvent);
}

/** Non-text delivery, completion and failure use the same masked flush. */
function flushHarnessResponseRedactor(
  context: ResponseRedactionContext,
  onStream: StreamCallback | undefined,
  knownSecrets: Record<string, string>,
): void {
  for (const chunk of drainResponseRedactedChunks(context, context.buffer.flush({ token: Object.values(knownSecrets) }, Object.values(knownSecrets)))) {
    onStream?.(responseTextEvent(chunk));
  }
}

/** Sanitize the final SDK response independently of streamed delivery. */
function redactFinalResponse(
  context: ResponseRedactionContext,
  value: string,
  knownSecrets: Record<string, string>,
): string {
  const known = createBoundedSensitiveValues();
  known.collect({ token: Object.values(knownSecrets) });
  known.collect(context.buffer.sensitiveValues);
  known.collect(value);
  return sanitizeKnownSecrets(value, knownSecrets, known.values);
}

/** Require an SDK event data object before reading type-specific fields. */
function eventData(event: Record<string, unknown>): Record<string, unknown> {
  return requireRecord(event.data, 'session event data');
}

/** Validate structured SDK content blocks instead of trusting arbitrary payloads. */
function contentBlocks(value: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.every(isRecord)) {
    throw new DeepSeekHarnessProtocolError('DeepSeek Harness returned malformed content blocks');
  }
  return value;
}

/** Extract text blocks for provider-neutral tool output. */
function textFromContentBlocks(value: unknown): string {
  return contentBlocks(value)
    .filter((block) => block.type === 'text')
    .map((block) => requireString(block.text, 'text content block'))
    .join('');
}

/** Redact final values against unfinished streamed credential boundaries. */
function redactCrossBoundaryFinalValue(
  value: string,
  pendingText: string,
  knownSecrets: Record<string, string>,
): string {
  const combined = pendingText + value;
  const ranges = sensitiveTextRanges(combined, new Set(Object.values(knownSecrets)))
    .filter((range) => range.end > pendingText.length)
    .map((range) => ({
      start: Math.max(0, range.start - pendingText.length),
      end: Math.min(value.length, range.end - pendingText.length),
    }));
  return maskSensitiveRanges(value, ranges);
}

/**
 * Text before a message's last tool call is working text, so only the text after it can be the answer.
 * Redact it against that earlier text: a credential split by the tool call must not leave its suffix.
 */
function redactedAnswerAfterLastToolCall(
  blocks: readonly Record<string, unknown>[],
  knownSecrets: Record<string, string>,
): string {
  const answerStart = blocks.reduce((start, block, index) => (block.type === 'tool-call' ? index + 1 : start), 0);
  return redactCrossBoundaryFinalValue(
    textFromContentBlocks(blocks.slice(answerStart)),
    textFromContentBlocks(blocks.slice(0, answerStart)),
    knownSecrets,
  );
}

/** Decode tool arguments into a validated object or fixed protocol failure. */
function parseToolArguments(raw: unknown): Record<string, unknown> {
  const text = requireString(raw, 'tool-call arguments');
  if (text.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new DeepSeekHarnessProtocolError('DeepSeek Harness returned invalid JSON tool-call arguments');
  }
  if (!isRecord(parsed)) {
    throw new DeepSeekHarnessProtocolError('DeepSeek Harness tool-call arguments must be a JSON object');
  }
  return parsed;
}

/** Construct a correlated invocation event from validated SDK fields. */
function toolUseEvent(
  id: string,
  name: string,
  input: Record<string, unknown>,
): StreamEvent {
  return { type: 'tool_use', data: { id, tool: name, input } };
}

/** Construct a result preserving its invocation ID and error flag. */
function toolResultEvent(id: string, content: string, isError: boolean): StreamEvent {
  return { type: 'tool_result', data: { id, content, isError } };
}

/** Record fixed failure evidence without retaining credential-bearing upstream details. */
function recordFailureReason(state: HarnessStreamState, _reason: Record<string, unknown>): void {
  state.failureReason = 'DeepSeek Harness turn ended with an error';
}

/** Translate SDK turn events into redacted TAKT text, thinking, tool and end events. */
function normalizeHarnessEvent(
  sessionId: string,
  event: Record<string, unknown>,
  state: HarnessStreamState,
  onStream: StreamCallback | undefined,
  knownSecrets: Record<string, string>,
): void {
  state.sawSessionEvent = true;
  const type = requireString(event.type, 'session event type');
  if (type === 'assistant/chunk') {
    const data = eventData(event);
    const chunk = requireRecord(data.chunk, 'assistant chunk');
    const chunkType = requireString(chunk.type, 'assistant chunk type');
    if (chunkType === 'text-delta') {
      const text = requireString(chunk.text, 'assistant text delta');
      if (text.length > 0) {
        state.answerBySession.delete(sessionId);
        state.sawTextBySession.add(sessionId);
        state.pendingTextDeltasBySession.add(sessionId);
        invokeStream(
          onStream,
          { type: 'text', data: { text } },
          knownSecrets,
          undefined,
          state.responseRedactionContext,
          'text',
        );
      }
    } else if (chunkType === 'reasoning-delta') {
      const thinking = requireString(chunk.text, 'assistant reasoning delta');
      if (thinking.length > 0) {
        state.pendingThinkingDeltasBySession.add(sessionId);
        invokeStream(
          onStream,
          { type: 'thinking', data: { thinking } },
          knownSecrets,
          undefined,
          state.responseRedactionContext,
          'thinking',
        );
      }
    }
    return;
  }

  if (type === 'assistant/message') {
    const data = eventData(event);
    const message = requireRecord(data.message, 'assistant message');
    const blocks = contentBlocks(message.content);
    const hasTextDelta = state.pendingTextDeltasBySession.delete(sessionId);
    const text = textFromContentBlocks(blocks);
    state.answerBySession.set(sessionId, redactedAnswerAfterLastToolCall(blocks, knownSecrets));
    if (!hasTextDelta && text.length > 0) {
      state.sawTextBySession.add(sessionId);
      invokeStream(
        onStream,
        { type: 'text', data: { text } },
        knownSecrets,
        undefined,
        state.responseRedactionContext,
        'text',
      );
    }
    const hasThinkingDelta = state.pendingThinkingDeltasBySession.delete(sessionId);
    const thinking = blocks
      .filter((block) => block.type === 'reasoning')
      .map((block) => requireString(block.text, 'reasoning content block'))
      .join('');
    if (!hasThinkingDelta && thinking.length > 0) {
      invokeStream(
        onStream,
        { type: 'thinking', data: { thinking } },
        knownSecrets,
        undefined,
        state.responseRedactionContext,
        'thinking',
      );
    }
    for (const block of blocks) {
      if (block.type === 'tool-call') {
        const id = requireString(block.id, 'tool-call id');
        assertOpaqueToolId(id, knownSecrets);
        const name = requireString(block.name, 'tool-call name');
        if (!state.emittedToolUses.has(id)) {
          state.emittedToolUses.add(id);
          invokeStream(onStream, toolUseEvent(id, name, parseToolArguments(block.arguments)), knownSecrets, 'id', state.responseRedactionContext);
        }
      }
      if (block.type === 'tool-result') {
        const id = requireString(block.toolCallId, 'tool-result id');
        assertOpaqueToolId(id, knownSecrets);
        if (!state.emittedToolResults.has(id)) {
          state.emittedToolResults.add(id);
          invokeStream(onStream, toolResultEvent(
            id,
            textFromContentBlocks(block.content),
            block.isError === true,
          ), knownSecrets, 'id', state.responseRedactionContext);
        }
      }
    }
    return;
  }

  if (type === 'tool/call') {
    const data = eventData(event);
    const id = requireString(data.callId, 'tool-call id');
    assertOpaqueToolId(id, knownSecrets);
    const name = requireString(data.name, 'tool-call name');
    if (!state.emittedToolUses.has(id)) {
      state.emittedToolUses.add(id);
      invokeStream(onStream, toolUseEvent(id, name, parseToolArguments(data.arguments)), knownSecrets, 'id', state.responseRedactionContext);
    }
    return;
  }

  if (type === 'tool/result') {
    const data = eventData(event);
    const message = requireRecord(data.message, 'tool-result message');
    const source = requireRecord(message.source, 'tool-result source');
    const id = requireString(source.callId, 'tool-result id');
    assertOpaqueToolId(id, knownSecrets);
    if (!state.emittedToolResults.has(id)) {
      state.emittedToolResults.add(id);
      const messageBlocks = contentBlocks(message.content);
      const toolResultBlock = messageBlocks.find((block) => block.type === 'tool-result');
      const resultContent = toolResultBlock === undefined
        ? textFromContentBlocks(messageBlocks)
        : textFromContentBlocks(toolResultBlock.content);
      invokeStream(onStream, toolResultEvent(
        id,
        resultContent,
        toolResultBlock?.isError === true || (data.error !== undefined && data.error !== null),
      ), knownSecrets, 'id', state.responseRedactionContext);
    }
    return;
  }

  if (type === 'turn/end') {
    const data = eventData(event);
    const reason = requireRecord(data.reason, 'turn end reason');
    state.finishReason = requireString(reason.kind, 'turn end reason kind');
    if (state.finishReason === 'error') {
      recordFailureReason(state, reason);
    }
    flushHarnessResponseRedactor(state.responseRedactionContext, onStream, knownSecrets);
  }
}

/** Route known notifications after validating their session identity. */
function normalizeHarnessNotification(
  notification: HarnessNotification,
  state: HarnessStreamState,
  onStream: StreamCallback | undefined,
  model: string,
  knownSecrets: Record<string, string>,
): void {
  const method = requireString(notification.method, 'notification method');
  if (method !== 'session.started' && method !== 'session.event' && method !== 'session.status') {
    return;
  }
  const payload = requireRecord(notification.params, 'session notification payload');
  const sessionId = requireString(payload.sessionId, 'session notification sessionId');
  assertSafeSessionId(sessionId);
  assertOpaqueSessionId(sessionId, knownSecrets);
  if (method === 'session.started') {
    if (!state.initializedSessions.has(sessionId)) {
      state.initializedSessions.add(sessionId);
      invokeStream(onStream, { type: 'init', data: { model, sessionId } }, knownSecrets, 'sessionId', state.responseRedactionContext);
    }
    return;
  }
  if (method !== 'session.event') {
    return;
  }
  const event = requireRecord(payload.event, 'session event');
  normalizeHarnessEvent(sessionId, event, state, onStream, knownSecrets);
}

class DeepSeekHarnessProcess {
  get stale(): boolean { return this.modules.stale === true; }
  private closed = false;
  private runtimeStartAttempted = false;
  private resourceDisposal: Promise<void> | undefined;
  private cleanupReconciliation: {
    allowMissingOwnerAfterSdkClose: boolean;
    promise: Promise<boolean | undefined | null>;
  } | undefined;
  private cleanupReceiptListener: (() => void) | undefined;
  private npmPluginLoadFailureObserved = false;
  activeTurns = 1;
  lastUsed = ++runtimeUseSequence;
  sessionId: string | undefined;
  private readonly cleanupConfirmationPath: string;
  private readonly npmPluginFailureMarkerPath: string;

  /** Configure the stock SDK with the managed supervisor executable, credential patch and per-instance exit receipt. */
  constructor(
    private readonly configuration: ResolvedDeepSeekConfiguration,
    private readonly environment: ProcessEnvironmentResolution,
    private readonly credentialPatch: DeepSeekCredentialPatch,
    private readonly pluginResolution: ResolvedDeepSeekHarnessPlugins,
    readonly identity: string,
    readonly sessionConfigIdentity: string,
    readonly credentialFingerprint: string,
    private readonly modules: ManagedDeepSeekHarnessModules,
    private readonly denyUserQuestions = false,
  ) {
    const runtimePaths = getDeepSeekRuntimePaths();
    const patchDirectory = path.dirname(credentialPatch.path);
    this.cleanupConfirmationPath = path.join(
      runtimePaths.state,
      'cleanup-receipts',
      `${path.basename(patchDirectory)}.confirmed`,
    );
    this.npmPluginFailureMarkerPath = path.join(patchDirectory, 'npm-plugin-load-failure.marker');
    const supervisorPath = fileURLToPath(new URL('./runtime-supervisor.mjs', import.meta.url));
    const env: NodeJS.ProcessEnv = {
      ...environment.env,
      TAKT_DSH_OWNER_DIRECTORY: runtimePaths.owners,
      TAKT_DSH_STATE_DIRECTORY: runtimePaths.state,
      TAKT_DSH_PARENT_PID: String(process.pid),
      TAKT_DSH_CLEANUP_CONFIRMATION: this.cleanupConfirmationPath,
      TAKT_DSH_CLEANUP_ROOT: path.dirname(patchDirectory),
      TAKT_DSH_CLEANUP_PATHS: JSON.stringify([
        patchDirectory,
        ...pluginResolution.cleanupPaths,
      ]),
      TAKT_DSH_NPM_PLUGIN_ENTRYPOINTS: JSON.stringify(pluginResolution.npmPluginEntrypoints),
      TAKT_DSH_NPM_PLUGIN_FAILURE_MARKER_PATH: this.npmPluginFailureMarkerPath,
      TAKT_DSH_MANAGED_PACKAGE_DIRECTORY: modules.directory,
    };
    this.harness = new modules.sdk.DeepSeekHarness({
      dshBin: supervisorPath,
      profile: 'sdk',
      patches: [credentialPatch.path],
      dshHome: runtimePaths.dshHome,
      processCwd: configuration.cwd,
      env,
      initializeTimeoutMs: DEEPSEEK_HARNESS_STARTUP_TIMEOUT_MS,
      requestTimeoutMs: configuration.requestTimeoutMs,
      shutdownTimeoutMs: configuration.shutdownTimeoutMs,
      disposeEofGraceMs: DEEPSEEK_HARNESS_DISPOSAL_GRACE_MS,
      disposeGraceMs: DEEPSEEK_HARNESS_DISPOSAL_GRACE_MS,
      cwd: configuration.cwd,
      provider: configuration.provider,
      model: configuration.model,
      ...(configuration.maxTokens === undefined ? {} : { maxTokens: configuration.maxTokens }),
      ...(configuration.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: modules.llm.ReasoningEffortId(configuration.reasoningEffort) }),
      ...(denyUserQuestions
        ? { onUserQuestion: async () => ({ cancelled: true as const }) }
        : {}),
    });
  }

  private readonly harness: DeepSeekHarness;
  private readonly appliedPermissionPresets = new Map<string, string>();

  get isClosed(): boolean {
    return this.closed;
  }

  get knownSecrets(): Record<string, string> {
    return this.environment.knownSecrets;
  }

  /** Start under the durable gate and clean up failed initialization. */
  async start(abortSignal?: AbortSignal): Promise<void> {
    if (this.closed) throw new this.modules.sdk.TransportClosedError('closed');
    if (isAbortSignalAborted(abortSignal)) throw abortError(abortSignal?.reason);
    try {
      await withDeepSeekRuntimeCreation(
        async () => {
          if (isAbortSignalAborted(abortSignal)) throw abortError(abortSignal?.reason);
          this.runtimeStartAttempted = true;
          await waitForAbortable(this.harness.start(), abortSignal);
        },
        async () => {
          if (this.closed) return true;
          // Failure cleanup removes the marker directory, so retain the authenticated observation first.
          this.observeNpmPluginLoadFailure();
          try {
            await this.harness.close();
            return true;
          } catch {
            return this.hasCleanupConfirmation();
          }
        },
      );
    } catch (error) {
      if (isAbortSignalAborted(abortSignal)) {
        if (!this.closed) await this.close();
        throw abortError(abortSignal?.reason);
      }
      if (error instanceof this.modules.sdk.TransportClosedError) {
        try {
          await assertDeepSeekRuntimeCreationAllowed();
        } catch (gateError) {
          if (gateError instanceof DeepSeekRuntimeBusyError) throw gateError;
          throw new DeepSeekHarnessTransportError(deepSeekCleanupBlockedMessage(), 'cleanup-failed');
        }
      }
      throw mapSdkError(error, this.modules.sdk, this.observeNpmPluginLoadFailure());
    }
  }

  /** Apply a configured permission preset once per SDK session through the native command path. */
  private async applyPermissionPreset(
    session: ReturnType<DeepSeekHarness['session']>,
    abortSignal: AbortSignal | undefined,
    onDispatch?: () => void,
  ): Promise<void> {
    const preset = this.configuration.permissionMode;
    if (preset === undefined || this.appliedPermissionPresets.get(session.id) === preset) {
      return;
    }
    const request = session.run(`/permission ${preset}`);
    onDispatch?.();
    const result = await waitForAbortable(request, abortSignal);
    const events = result.events as Array<{ type: string; data?: Record<string, unknown> }> | undefined;
    const presetEvent = events?.find((event) => event.type === 'permission/preset');
    if (presetEvent !== undefined && presetEvent.data?.preset !== preset) {
      throw new DeepSeekHarnessProviderError(
        `DeepSeek Harness applied permission preset "${String(presetEvent.data?.preset)}" instead of the requested "${preset}"; configure the preset or compose dsh-permission-presets`,
        'permission-preset-mismatch',
        `permission preset mismatch: requested ${preset}`,
      );
    }
    if (result.finishReason === 'error') {
      throw new DeepSeekHarnessProviderError(
        `DeepSeek Harness could not apply permission preset "${preset}"; compose dsh-permission-presets and configure the preset, or choose another provider`,
        'permission-preset-unavailable',
        `permission preset ${preset} could not be applied`,
      );
    }
    this.appliedPermissionPresets.set(session.id, preset);
  }

  /** Execute one serialized SDK turn and translate typed upstream failures. */
  async run(
    prompt: string,
    sessionId: string | undefined,
    state: HarnessStreamState,
    onStream: StreamCallback | undefined,
    abortSignal: AbortSignal | undefined,
    sessionDispatchGuard: SessionDispatchGuard | undefined,
  ): Promise<HarnessRunResult> {
    await this.start(abortSignal);
    sessionDispatchGuard?.validate(sessionId);
    try {
      let dispatched = false;
      const markDispatched = (): void => {
        if (dispatched) return;
        dispatched = true;
        sessionDispatchGuard?.markDispatched();
      };
      // The preset is applied through the SDK's native /permission command on
      // the session; harness.run() options do not accept a permission field.
      let promptSessionId = sessionId;
      if (this.configuration.permissionMode !== undefined) {
        const session = this.harness.session(sessionId);
        await this.applyPermissionPreset(session, abortSignal, markDispatched);
        promptSessionId = session.id;
      }
      const request = this.harness.run(prompt, {
        ...(promptSessionId === undefined ? {} : { sessionId: promptSessionId }),
        onNotification: (notification) => normalizeHarnessNotification(
          notification,
          state,
          onStream,
          this.configuration.model,
          this.knownSecrets,
        ),
      });
      markDispatched();
      const result = await waitForAbortable(request, abortSignal);
      const activeSessionId = requireString(result.sessionId, 'run result sessionId');
      assertSafeSessionId(activeSessionId);
      assertOpaqueSessionId(activeSessionId, this.knownSecrets);
      if (sessionId !== undefined && activeSessionId !== sessionId) {
        throw new DeepSeekHarnessProtocolError(
          'DeepSeek Harness returned a sessionId different from the requested session',
        );
      }
      const finishReason = state.finishReason ?? null;
      return {
        sessionId: activeSessionId,
        finalResponse: requireString(result.finalResponse, 'run result finalResponse'),
        finishReason,
      };
    } catch (error) {
      if (isAbortSignalAborted(abortSignal)) {
        await this.close();
        throw abortError(abortSignal?.reason);
      }
      throw mapSdkError(error, this.modules.sdk, this.observeNpmPluginLoadFailure(), sessionId);
    }
  }

  /** Close the SDK runtime and dispose resources only after its supervisor confirms process-group exit. */
  async close(): Promise<void> {
    if (this.closed) return;
    let sdkCloseSucceeded = false;
    try {
      await this.harness.close();
      sdkCloseSucceeded = true;
    } catch {
      // A failed SDK close needs a durable supervisor receipt before cleanup is acknowledged.
    }
    let cleanupConfirmed = false;
    let cleanupBarrierPersisted = false;
    cleanupConfirmed = await this.waitForRuntimeExitConfirmation(sdkCloseSucceeded);
    if (cleanupConfirmed) {
      return;
    }

    try {
      await markDeepSeekCleanupFailure();
      cleanupBarrierPersisted = true;
    } catch {
      // Admission retains its fail-closed lock; do not claim a durable barrier.
    }
    this.retainPendingCleanupOwnership();
    throw new DeepSeekHarnessTransportError(
      deepSeekCleanupBlockedMessage(), 'cleanup-failed', undefined, cleanupBarrierPersisted,
    );
  }

  /** Reconcile the durable owner and dispose resources only after process-group exit is proven. */
  async disposeAfterConfirmedExit(allowMissingOwnerAfterSdkClose = false): Promise<boolean> {
    return (await this.reconcileRuntimeExit(allowMissingOwnerAfterSdkClose)) === true;
  }

  /** Share receipt consumption and disposal with close so neither can recreate a resolved barrier. */
  private async reconcileRuntimeExit(allowMissingOwnerAfterSdkClose: boolean): Promise<boolean | undefined | null> {
    if (this.closed) {
      this.releasePendingCleanupOwnership();
      return true;
    }
    const pending = this.cleanupReconciliation;
    if (pending !== undefined) {
      const confirmation = await pending.promise;
      if (pending.allowMissingOwnerAfterSdkClose === allowMissingOwnerAfterSdkClose || this.closed) {
        return confirmation;
      }
      // Different policies still serialize receipt consumption, then confirm under their own policy.
      return this.reconcileRuntimeExit(allowMissingOwnerAfterSdkClose);
    }
    const reconciliation = (async (): Promise<boolean | undefined | null> => {
      const confirmation = await this.confirmRuntimeExit(allowMissingOwnerAfterSdkClose);
      if (confirmation !== true) return confirmation;
      await this.disposeResources();
      this.closed = true;
      this.releasePendingCleanupOwnership();
      return true;
    })();
    this.cleanupReconciliation = { allowMissingOwnerAfterSdkClose, promise: reconciliation };
    try {
      return await reconciliation;
    } finally {
      if (this.cleanupReconciliation?.promise === reconciliation) this.cleanupReconciliation = undefined;
    }
  }

  /** Wait a bounded grace period for durable process-group exit evidence. */
  private async waitForRuntimeExitConfirmation(allowMissingOwnerAfterSdkClose: boolean): Promise<boolean> {
    const deadline = Date.now() + DEEPSEEK_HARNESS_DISPOSAL_GRACE_MS;
    while (true) {
      let cleanupAcknowledged: boolean | undefined | null;
      try {
        cleanupAcknowledged = await this.reconcileRuntimeExit(allowMissingOwnerAfterSdkClose);
      } catch (error) {
        // Exit confirmation failure is quarantinable; resource disposal failure must withhold completion.
        if (isPostExitDisposalError(error)) {
          throw error;
        }
        return false;
      }
      if (cleanupAcknowledged === true) return true;
      if (cleanupAcknowledged === undefined || cleanupAcknowledged === null || Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** Reconcile this runtime's receipt, permitting a missing owner only after successful SDK close. */
  private async confirmRuntimeExit(
    allowMissingOwnerAfterSdkClose: boolean,
  ): Promise<boolean | undefined | null> {
    if (!this.runtimeStartAttempted) return true;
    const cleanupAcknowledged = await acknowledgeDeepSeekRuntimeCleanup(this.cleanupConfirmationPath);
    if (cleanupAcknowledged === undefined && allowMissingOwnerAfterSdkClose) return true;
    return cleanupAcknowledged;
  }

  /** Share concurrent resource disposal and classify failures without exposing plugin or credential data. */
  private async disposeResources(): Promise<void> {
    if (this.resourceDisposal !== undefined) return this.resourceDisposal;
    const disposal = (async (): Promise<void> => {
      const [patchResult, pluginResult] = await Promise.allSettled([
        this.credentialPatch.dispose(),
        this.pluginResolution.dispose(),
      ]);
      if (patchResult.status === 'rejected') {
        throw new DeepSeekHarnessTransportError(
          'DeepSeek Harness credential patch cleanup failed.',
          'credential-patch-cleanup-failed',
        );
      }
      if (pluginResult.status === 'rejected') {
        throw new DeepSeekHarnessTransportError(
          'DeepSeek Harness plugin cleanup failed.',
          'plugin-cleanup-failed',
          'DeepSeek Harness plugin cleanup failed',
        );
      }
    })();
    this.resourceDisposal = disposal;
    try {
      await disposal;
    } finally {
      if (this.resourceDisposal === disposal) this.resourceDisposal = undefined;
    }
  }

  /** Retain cleanup ownership and retry when a delayed supervisor receipt changes. */
  private retainPendingCleanupOwnership(): void {
    pendingCleanupProcesses.add(this);
    if (this.cleanupReceiptListener === undefined) {
      const listener = (): void => {
        void this.disposeAfterConfirmedExit().then(
          () => undefined,
          (error: unknown) => { pendingCleanupFailures.set(this, error); },
        );
      };
      this.cleanupReceiptListener = listener;
      try {
        watchFile(this.cleanupConfirmationPath, { interval: 100, persistent: false }, listener);
      } catch (error) {
        pendingCleanupFailures.set(this, error);
      }
    }
    this.cleanupReceiptListener?.();
  }

  /** Release receipt watching and pending-failure bookkeeping after confirmed cleanup. */
  private releasePendingCleanupOwnership(): void {
    pendingCleanupProcesses.delete(this);
    pendingCleanupFailures.delete(this);
    if (this.cleanupReceiptListener !== undefined) {
      unwatchFile(this.cleanupConfirmationPath, this.cleanupReceiptListener);
      this.cleanupReceiptListener = undefined;
    }
  }

  /** Accept only this instance's supervisor receipt written after proven group exit. */
  private async hasCleanupConfirmation(): Promise<boolean> {
    try {
      return await readFile(this.cleanupConfirmationPath, 'utf8') === 'confirmed\n';
    } catch {
      return false;
    }
  }

  /** Accept only this invocation's supervisor marker, written after token-validated observation. */
  private observeNpmPluginLoadFailure(): boolean {
    if (!this.npmPluginLoadFailureObserved) {
      try {
        this.npmPluginLoadFailureObserved =
          readFileSync(this.npmPluginFailureMarkerPath, 'utf8') === 'npm-plugin-load-failure\n';
      } catch {
        // The marker is gone or unreadable; keep any observation already retained.
      }
    }
    return this.npmPluginLoadFailureObserved;
  }
}

const pendingCleanupProcesses = new Set<DeepSeekHarnessProcess>();
const pendingCleanupFailures = new Map<DeepSeekHarnessProcess, unknown>();

/** Fixed transport error for an official npm plugin load failure, however the SDK surfaces it. */
function npmPluginLoadFailureTransportError(): DeepSeekHarnessTransportError {
  return new DeepSeekHarnessTransportError(
    `${DEEPSEEK_HARNESS_NPM_PLUGIN_LOAD_FAILURE_MESSAGE}. Check the package entrypoint and configuration, then retry.`,
    'npm-plugin-load-failed',
    DEEPSEEK_HARNESS_NPM_PLUGIN_LOAD_FAILURE_MESSAGE,
  );
}

/** Map SDK error types to fixed diagnostics without exposing raw upstream data. */
function mapSdkError(
  error: unknown,
  sdk: ManagedDeepSeekHarnessModules['sdk'],
  npmPluginLoadFailureObserved = false,
  resumedSessionId?: string,
): Error {
  if (error instanceof DeepSeekRuntimeBusyError) return error;
  if (error instanceof DeepSeekHarnessProviderError) return error;
  if (error instanceof DeepSeekRuntimeCreationBlockedError) {
    return new DeepSeekHarnessTransportError(deepSeekCleanupBlockedMessage(), 'cleanup-failed');
  }
  if (error instanceof AggregateError) {
    return new DeepSeekHarnessTransportError(deepSeekCleanupBlockedMessage(), 'cleanup-failed');
  }
  if (npmPluginLoadFailureObserved) return npmPluginLoadFailureTransportError();
  if (error instanceof sdk.RequestTimeoutError) {
    return new DeepSeekHarnessTimeoutError('DeepSeek Harness SDK request timed out; the runtime was closed.');
  }
  if (error instanceof sdk.JsonRpcResponseError) {
    if (
      error.code === -32603
      && error.data === undefined
      && /^session "[^"\r\n]+" already exists$/u.test(error.message)
    ) {
      return new DeepSeekHarnessContinuationError(
        resumedSessionId === undefined ? 'new_session_id_collision' : 'resume_refused',
      );
    }
    if (
      error.code === -32603
      && error.data === undefined
      && error.message === DEEPSEEK_HARNESS_SERVER_SHUTTING_DOWN_MESSAGE
    ) {
      return npmPluginLoadFailureTransportError();
    }
    return new DeepSeekHarnessProviderError(
      'DeepSeek Harness runtime returned a JSON-RPC error. Upstream error details are withheld.',
      'jsonrpc-error',
      'DeepSeek Harness runtime returned a JSON-RPC error',
    );
  }
  if (error instanceof sdk.SdkProtocolError) {
    return new DeepSeekHarnessProtocolError('DeepSeek Harness SDK protocol validation failed');
  }
  if (error instanceof sdk.TransportClosedError) {
    if (error.message.includes(DEEPSEEK_HARNESS_NPM_PLUGIN_LOAD_FAILURE_MARKER)) {
      return npmPluginLoadFailureTransportError();
    }
    return new DeepSeekHarnessTransportError(
      'DeepSeek Harness runtime connection closed. Upstream error details are withheld.',
      'transport-closed',
      'DeepSeek Harness runtime connection closed',
    );
  }
  if (error instanceof Error && error.name === 'AbortError') return error;
  return new DeepSeekHarnessTransportError(
    'DeepSeek Harness runtime failed. Upstream error details are withheld.',
    'runtime-failure',
    'DeepSeek Harness runtime failed',
  );
}

interface SessionBinding {
  identity: string;
  sessionConfigIdentity: string;
  credentialFingerprint: string;
}

const processes = new Map<string, DeepSeekHarnessProcess>();
const sessionBindings = new Map<string, SessionBinding>();
const sessionDispatchQueue = createSessionDispatchQueue();
let oneShotProcessSequence = 0;
let runtimeUseSequence = 0;
const MAX_IDLE_RUNTIMES = 8;
const sessionRequests = new Map<string, number>();
let idlePruning: Promise<void> = Promise.resolve();

/** Evict idle runtimes, preserving a completed turn only when failed eviction is durably quarantined. */
async function pruneIdleProcesses(completedProcess: DeepSeekHarnessProcess): Promise<void> {
  const prune = async (): Promise<void> => {
    completedProcess.activeTurns -= 1;
    // A long turn is freshly used when it completes, not an eviction target
    // merely because shorter turns started after it.
    completedProcess.lastUsed = ++runtimeUseSequence;
    while (true) {
      const idle = [...new Set(processes.values())].filter((item) => item.activeTurns === 0
        && (item.sessionId === undefined
          || (sessionRequests.get(item.sessionId) ?? 0) <= (item === completedProcess ? 1 : 0)))
        .sort((left, right) => left.lastUsed - right.lastUsed);
      if (idle.length <= MAX_IDLE_RUNTIMES) return;
      const oldest = idle[0]!;
      removeProcess(oldest);
      try {
        await oldest.close();
      } catch (error) {
        if (error instanceof DeepSeekHarnessTransportError
          && error.sdkCode === 'cleanup-failed'
          && error.cleanupBarrierPersisted) continue;
        throw error;
      }
    }
  };
  const result = idlePruning.then(prune, prune);
  idlePruning = result.catch(() => undefined);
  await result;
}

/** Namespace session keys separately from fresh runtime keys. */
function sessionProcessKey(sessionId: string): string {
  return `session:${createHash('sha256').update(sessionId).digest('hex')}`;
}

/** Remove every cache alias and live credential binding for a disposed runtime. */
function removeProcess(processRecord: DeepSeekHarnessProcess): void {
  for (const [key, value] of processes) {
    if (value === processRecord) processes.delete(key);
  }
  if (processRecord.sessionId !== undefined) sessionBindings.delete(processRecord.sessionId);
}

class DeepSeekHarnessContinuationError extends Error {
  /** Create the fixed unsupported-continuation error without exposing raw SDK history details. */
  constructor(readonly sessionFailureReason?: AgentResponse['sessionFailureReason']) {
    super(deepSeekContinuationMessage());
    this.name = 'DeepSeekHarnessContinuationError';
  }
}

/** Reuse only compatible live sessions; create runtimes only for ID-less requests. */
async function getOrCreateProcess(
  options: DeepSeekHarnessCallOptions,
  credentialFailureContext: CredentialFailureContext,
): Promise<{ process: DeepSeekHarnessProcess; startsFreshSession: boolean }> {
  assertSupportedDeepSeekHarnessPlatform();
  const providerOptions = options.providerOptions;
  const configuration = resolveDeepSeekConfiguration(options, providerOptions);
  const sourceBinding = await resolveDeepSeekCredentialBinding({
    childProcessEnv: options.childProcessEnv,
    ambientEnv: getAmbientEnvironment(),
    userHome: os.homedir(),
    providerOptions,
  });
  const explicitCredential = options.childProcessEnv?.[sourceBinding.ref];
  const preferLaunchEnvironmentCredential = (explicitCredential?.length ?? 0) > 0;
  // The same selected value can come from ambient env or an explicit per-call
  // override. rc.2 gives those modes different store precedence, so they must
  // never share a live session even when the source binding is otherwise equal.
  const binding: DeepSeekCredentialBinding = {
    ...sourceBinding,
    fingerprint: createHash('sha256').update(JSON.stringify({
      sourceFingerprint: sourceBinding.fingerprint,
      preferLaunchEnvironmentCredential,
    })).digest('hex'),
  };
  credentialFailureContext.sourceHomeOrigin = binding.home.origin;
  credentialFailureContext.reference = binding.ref;
  const runtimePaths = getDeepSeekRuntimePaths();
  const environment = resolveProcessEnvironment(
    providerOptions,
    options.childProcessEnv,
    runtimePaths.dshHome,
    binding.ref,
  );
  assertOpaqueSessionId(options.sessionId, environment.knownSecrets);

  const denyUserQuestions = options.denyUserQuestions === true;
  const identity = processKey(configuration, providerOptions, environment, binding, denyUserQuestions);
  // Excludes only the prompt fingerprint and permission preset so a changed
  // step prompt or permission starts a fresh SDK session instead of reusing
  // an incompatible runtime or failing the workflow.
  const sessionConfigIdentity = processKey(
    configuration,
    providerOptions,
    environment,
    binding,
    denyUserQuestions,
    false,
    false,
  );
  const oneShotKey = `one-shot:${++oneShotProcessSequence}`;
  const sessionKey = options.sessionId === undefined
    ? oneShotKey
    : sessionProcessKey(options.sessionId);
  let startsFreshSession = options.sessionId === undefined;

  if (options.sessionId !== undefined) {
    const priorBinding = sessionBindings.get(options.sessionId);
    const priorProcess = processes.get(sessionKey);
    if (priorBinding !== undefined) {
      if (priorBinding.credentialFingerprint !== binding.fingerprint) {
        throw new DeepSeekCredentialDiagnosticError(
          'binding-changed',
          'DeepSeek Harness credential binding changed during this session; start a new run or session',
          { sourceHomeOrigin: binding.home.origin, reference: binding.ref },
        );
      }
      if (priorBinding.identity !== identity) {
        if (priorBinding.sessionConfigIdentity === sessionConfigIdentity) {
          // Only the prompt or permission preset changed: keep runtimes
          // isolated and start a fresh SDK session with the new configuration.
          startsFreshSession = true;
        } else {
          throw new DeepSeekHarnessContinuationError();
        }
      } else if (priorProcess !== undefined && !priorProcess.isClosed) {
        priorProcess.activeTurns += 1;
        priorProcess.lastUsed = ++runtimeUseSequence;
        return { process: priorProcess, startsFreshSession: false };
      }
    }
    // A supplied ID is a continuation request: refuse unless the compatibility
    // checks above allowed a fresh session for a permission-only change.
    // Preserve cleanup-barrier diagnostics before refusing it.
    if (!startsFreshSession) {
      await assertDeepSeekRuntimeCreationAllowed();
      throw new DeepSeekHarnessContinuationError();
    }
  }

  await assertDeepSeekRuntimeCreationAllowed();
  const managedModules = await loadManagedDeepSeekHarnessModules();
  const pluginResolution = await resolveDeepSeekHarnessPlugins(providerOptions?.plugins, options.abortSignal);
  let credentialPatch: DeepSeekCredentialPatch | undefined;
  let processRecord: DeepSeekHarnessProcess | undefined;
  try {
    // The SDK's local provider resolves stored references before ambient environment.
    // A per-runtime reference selects the explicit value without copying or changing the store.
    const runtimeCredentialReference = preferLaunchEnvironmentCredential
      ? `TAKT_DSH_EXPLICIT_${randomBytes(16).toString('hex').toUpperCase()}`
      : binding.ref;
    if (preferLaunchEnvironmentCredential && explicitCredential !== undefined) {
      environment.env[runtimeCredentialReference] = explicitCredential;
    }
    credentialPatch = await createDeepSeekCredentialPatch(
      binding,
      configuration.systemPrompt,
      pluginResolution.plugins,
      preferLaunchEnvironmentCredential ? { runtimeCredentialReference } : {},
    );
    processRecord = new DeepSeekHarnessProcess(
      configuration,
      environment,
      credentialPatch,
      pluginResolution,
      identity,
      sessionConfigIdentity,
      binding.fingerprint,
      managedModules,
      denyUserQuestions,
    );
    processes.set(oneShotKey, processRecord);
    return { process: processRecord, startsFreshSession };
  } catch (error) {
    if (processRecord !== undefined) removeProcess(processRecord);
    if (credentialPatch !== undefined) await credentialPatch.dispose().catch(() => undefined);
    await pluginResolution.dispose();
    throw error;
  }
}

/** Format classified binding failures without reading stored secrets. */
function credentialDiagnosticDetail(
  classification: DeepSeekCredentialFailureClassification,
  errorContext: { sourceHomeOrigin?: DeepSeekCredentialHomeOrigin; reference?: string },
  failureContext: CredentialFailureContext,
): AgentFailureDetail | undefined {
  const sourceHomeOrigin = errorContext.sourceHomeOrigin ?? failureContext.sourceHomeOrigin;
  if (sourceHomeOrigin === undefined) {
    return undefined;
  }
  const reference = errorContext.reference ?? failureContext.reference;
  return createProviderErrorFailure(buildCredentialDiagnostic({
    classification,
    sourceHomeOrigin,
    reference,
  }));
}

/** Recognize only adapter-owned typed, fixed diagnostic evidence. */
function hasSafeRuntimeFailureEvidence(
  evidence: DeepSeekRuntimeFailureEvidence,
  knownSecrets: Record<string, string>,
): boolean {
  const { code, message } = evidence;
  if (
    code === undefined
    || message === undefined
    || code.length === 0
    || message.length === 0
    || Buffer.byteLength(message, 'utf8') > 8 * 1024
    || sanitizeTerminalText(code) !== code
    || sanitizeTerminalText(message) !== message
  ) {
    return false;
  }
  const projected = projectDeepSeekRuntimeMessage(message);
  return projected !== undefined
    && !Object.values(knownSecrets).some((value) => value.length > 0 && projected.includes(value));
}

/** Extract safe evidence without inspecting raw SDK exception causes. */
function runtimeFailureEvidence(
  error: DeepSeekHarnessTransportError | DeepSeekHarnessProviderError,
): DeepSeekRuntimeFailureEvidence {
  return error instanceof DeepSeekHarnessTransportError
    ? { code: error.sdkCode, message: error.sdkMessage }
    : { code: error.providerCode, message: error.providerMessage };
}

/** Classify adapter-owned evidence and leave unknown failures unclassified. */
function safeRuntimeFailureClassification(
  error: DeepSeekHarnessTransportError | DeepSeekHarnessProviderError,
  knownSecrets: Record<string, string>,
): ReturnType<typeof classifyDeepSeekRuntimeFailure> {
  const evidence = runtimeFailureEvidence(error);
  if (!hasSafeRuntimeFailureEvidence(evidence, knownSecrets)) {
    return 'unknown';
  }
  return classifyDeepSeekRuntimeFailure(evidence);
}

/** Preserve terminal failure categories and redact their user-facing diagnostics. */
function failureDetail(
  error: unknown,
  options: DeepSeekHarnessCallOptions,
  knownSecrets: Record<string, string>,
  credentialFailureContext: CredentialFailureContext = {},
): AgentFailureDetail {
  if (error instanceof DeepSeekRuntimeBusyError) {
    return createProviderErrorFailure(error.message);
  }
  if (error instanceof DeepSeekRuntimeCreationBlockedError) {
    return createProviderErrorFailure(deepSeekCleanupBlockedMessage());
  }
  if (error instanceof DeepSeekHarnessInstallRequiredError) {
    return createProviderErrorFailure(error.message);
  }
  if (error instanceof DeepSeekHarnessUnsupportedNodeError) {
    return createProviderErrorFailure(error.message);
  }
  if (isAbortSignalAborted(options.abortSignal) || (error instanceof Error && error.name === 'AbortError')) {
    return classifyAbortSignalReason(options.abortSignal?.reason ?? error);
  }
  if (
    error instanceof DeepSeekHarnessTimeoutError
    || (error instanceof Error && error.name === 'TimeoutError')
  ) {
    return createPartTimeoutFailure(error.message);
  }
  if (error instanceof DeepSeekHarnessProtocolError) {
    return createProviderStreamParseFailure('DeepSeek Harness SDK protocol validation failed');
  }
  if (error instanceof DeepSeekHarnessContinuationError) {
    return createSessionContinuationUnsupportedFailure(deepSeekContinuationMessage());
  }
  if (error instanceof DeepSeekHarnessNpmPluginResolutionError) {
    const diagnostic = {
      source: 'DeepSeek Harness npm plugin source acquisition failed. Verify the package spec and registry access, then retry.',
      install: 'DeepSeek Harness npm plugin installation failed. Check package dependencies and npm configuration, then retry.',
      entrypoint: 'DeepSeek Harness npm plugin entrypoint could not be resolved. Add a valid exports or main entrypoint, then retry.',
    }[error.stage];
    return createProviderErrorFailure(diagnostic);
  }
  if (error instanceof DeepSeekCredentialDiagnosticError) {
    const diagnostic = credentialDiagnosticDetail(
      error.classification,
      { sourceHomeOrigin: error.sourceHomeOrigin, reference: error.reference },
      credentialFailureContext,
    );
    if (diagnostic !== undefined) {
      if (error.classification === 'binding-changed') {
        return { ...diagnostic, category: AGENT_FAILURE_CATEGORIES.CREDENTIAL_BINDING_CHANGED };
      }
      return diagnostic;
    }
  }
  if (error instanceof DeepSeekHarnessTransportError || error instanceof DeepSeekHarnessProviderError) {
    if (error instanceof DeepSeekHarnessTransportError && error.sdkCode === 'cleanup-failed') {
      return createProviderErrorFailure(deepSeekCleanupBlockedMessage());
    }
    if (error instanceof DeepSeekHarnessProviderError && error.providerCode === 'jsonrpc-error') {
      return createProviderErrorFailure(
        'DeepSeek Harness runtime returned a JSON-RPC error. Upstream error details are withheld.',
      );
    }
    if (error instanceof DeepSeekHarnessProviderError
      && (error.providerCode === 'permission-preset-unavailable'
        || error.providerCode === 'permission-preset-mismatch')) {
      return createProviderErrorFailure(error.message);
    }
    const runtimeClassification = safeRuntimeFailureClassification(
      error,
      knownSecrets,
    );
    if (runtimeClassification !== 'unknown') {
      const evidence = runtimeFailureEvidence(error);
      return createProviderErrorFailure(buildDeepSeekRuntimeFailureDiagnostic(
        runtimeClassification,
        projectDeepSeekRuntimeMessage(evidence.message ?? ''),
      ));
    }
    const classification = classifyDeepSeekRuntimeCredentialFailure(getErrorMessage(error));
    if (classification !== 'unknown') {
      const diagnostic = credentialDiagnosticDetail(classification, {}, credentialFailureContext);
      if (diagnostic !== undefined) {
        return diagnostic;
      }
    }
    const sdkDiagnostic = error instanceof DeepSeekHarnessTransportError
      ? buildDeepSeekSdkFailureDiagnostic(error.sdkCode)
      : undefined;
    if (sdkDiagnostic !== undefined) {
      return createProviderErrorFailure(sdkDiagnostic);
    }
    // Store-only values are deliberately unknown to TAKT. Never expose an
    // unclassified upstream message or stderr tail based on partial redaction.
    return credentialDiagnosticDetail('runtime-failure', {}, credentialFailureContext)
      ?? createProviderErrorFailure('DeepSeek Harness runtime failed; verify credentials and endpoint, then retry.');
  }
  return createProviderErrorFailure(getErrorMessage(error));
}

/** Emit terminal failure with the requested session retention policy. */
function emitFailure(
  onStream: StreamCallback | undefined,
  content: string,
  sessionId: string | undefined,
  detail: AgentFailureDetail,
  responseStatus: 'blocked' | 'error',
  knownSecrets: Record<string, string>,
  preserveSessionId: boolean,
): void {
  invokeStream(onStream, { type: 'error', data: { message: content, raw: content } }, knownSecrets);
  invokeStream(onStream, {
    type: 'result',
    data: {
      result: content,
      success: false,
      sessionId: sessionId ?? 'unknown',
      error: content,
      ...(responseStatus === 'error' ? { failureCategory: detail.category } : {}),
    },
  }, knownSecrets, preserveSessionId ? 'sessionId' : undefined);
}

/** Reject missing/unsupported completion evidence instead of reporting success. */
function finishReasonFailure(state: HarnessStreamState): Error {
  const reason = state.failureReason ?? 'DeepSeek Harness turn ended with an error';
  return new DeepSeekHarnessProviderError(reason);
}

/** Validate completion and produce a redacted response before queue release. */
function createSuccessResponse(
  agentType: string,
  result: HarnessRunResult,
  state: HarnessStreamState,
  options: DeepSeekHarnessCallOptions,
  knownSecrets: Record<string, string>,
): AgentResponse {
  if (result.finishReason === 'error') {
    throw finishReasonFailure(state);
  }
  if (result.finishReason === 'aborted') {
    throw abortError(state.failureReason ?? 'DeepSeek Harness turn was aborted');
  }
  if (result.finishReason === 'blocked') {
    throw new DeepSeekHarnessTurnEndError(
      'blocked',
      state.failureReason ?? 'DeepSeek Harness turn was blocked',
    );
  }
  if (result.finishReason === 'max-tokens') {
    throw new DeepSeekHarnessTurnEndError(
      'error',
      state.failureReason ?? 'DeepSeek Harness turn reached the maximum token limit',
    );
  }
  if (result.finishReason === 'interrupted') {
    throw new DeepSeekHarnessTurnEndError(
      'error',
      state.failureReason ?? 'DeepSeek Harness turn was interrupted',
    );
  }
  if (result.finishReason === null) {
    throw new DeepSeekHarnessProtocolError('DeepSeek Harness returned no turn completion reason');
  }
  if (result.finishReason !== 'completed') {
    throw new DeepSeekHarnessProtocolError('DeepSeek Harness returned an unsupported turn completion reason');
  }
  // The SDK's finalResponse joins every text block of the last assistant message, including text
  // before its tool calls, so it is the answer only when no assistant message was observed.
  flushHarnessResponseRedactor(state.responseRedactionContext, options.onStream, knownSecrets);
  const answer = redactFinalResponse(
    state.responseRedactionContext,
    state.answerBySession.get(result.sessionId) ?? result.finalResponse,
    knownSecrets,
  );
  assertSafeSessionId(result.sessionId);
  assertOpaqueSessionId(result.sessionId, knownSecrets);
  // A turn that ends with a tool call has no answer yet; returning an empty done keeps
  // its session for the empty continuation instead of a fresh retry that repeats the tools.
  if (answer.length === 0 && state.emittedToolUses.size === 0) {
    throw new DeepSeekHarnessProtocolError('DeepSeek Harness returned no assistant text');
  }
  if (answer.length > 0 && !state.sawTextBySession.has(result.sessionId)) {
    invokeStream(options.onStream, { type: 'text', data: { text: answer } }, knownSecrets);
  }
  invokeStream(options.onStream, {
    type: 'result',
    data: {
      result: answer,
      success: true,
      sessionId: result.sessionId,
    },
  }, knownSecrets, 'sessionId');
  return {
    persona: agentType,
    status: 'done',
    content: answer,
    timestamp: new Date(),
    sessionId: result.sessionId,
  };
}

/**
 * Capture this turn's options and execute it in session order. Bind an initial
 * runtime to the SDK-returned session before publishing its successful response;
 * terminate failed runtimes before releasing the session queue slot.
 */
export async function callDeepSeekHarness(
  agentType: string,
  prompt: string,
  options: DeepSeekHarnessCallOptions,
): Promise<AgentResponse> {
  const turnOptions: DeepSeekHarnessCallOptions = {
    ...options,
    ...(options.providerOptions === undefined
      ? {}
      : { providerOptions: { ...options.providerOptions } }),
    ...(options.childProcessEnv === undefined
      ? {}
      : { childProcessEnv: { ...options.childProcessEnv } }),
  };
  let processRecord: DeepSeekHarnessProcess | undefined;
  let sessionFailureReason: AgentResponse['sessionFailureReason'];
  const requestedSessionId = turnOptions.sessionId;
  if (requestedSessionId !== undefined) {
    sessionRequests.set(requestedSessionId, (sessionRequests.get(requestedSessionId) ?? 0) + 1);
  }
  const credentialFailureContext: CredentialFailureContext = {};
  const state: HarnessStreamState = {
    initializedSessions: new Set(),
    sawSessionEvent: false,
    sawTextBySession: new Set(),
    pendingTextDeltasBySession: new Set(),
    pendingThinkingDeltasBySession: new Set(),
    responseRedactionContext: {
      pendingChunks: [],
      buffer: new SensitiveTextStreamBuffer(),
      toolInputValues: createBoundedSensitiveValues(),
      toolBoundaryText: '',
    },
    answerBySession: new Map(),
    emittedToolUses: new Set(),
    emittedToolResults: new Set(),
  };
  try {
    const run = async (): Promise<AgentResponse> => {
      const {
        process: currentProcess,
        startsFreshSession,
      } = await getOrCreateProcess(turnOptions, credentialFailureContext);
      processRecord = currentProcess;
      let turnReleased = false;
      try {
        const result = await currentProcess.run(
          prompt,
          startsFreshSession ? undefined : requestedSessionId,
          state,
          turnOptions.onStream,
          turnOptions.abortSignal,
          turnOptions.sessionDispatchGuard,
        );
        if (startsFreshSession) {
          if (!(await markDeepSeekSessionUsed(result.sessionId))) {
            throw new DeepSeekHarnessContinuationError('new_session_id_collision');
          }
          const sessionKey = sessionProcessKey(result.sessionId);
          const existingProcess = processes.get(sessionKey);
          if (existingProcess !== undefined && existingProcess !== currentProcess) {
            throw new DeepSeekHarnessContinuationError('new_session_id_collision');
          }
          removeProcess(currentProcess);
          currentProcess.sessionId = result.sessionId;
          processes.set(sessionKey, currentProcess);
          sessionBindings.set(result.sessionId, {
            identity: currentProcess.identity,
            sessionConfigIdentity: currentProcess.sessionConfigIdentity,
            credentialFingerprint: currentProcess.credentialFingerprint,
          });
        }
        // Keep validation and cleanup inside the session queue: the next turn
        // must not acquire this process before its response has been validated.
        // Serialize release and pruning: simultaneous completions must not
        // all observe one another as active and exceed the idle cap.
        turnReleased = true;
        await pruneIdleProcesses(currentProcess);
        const response = createSuccessResponse(agentType, result, state, turnOptions, currentProcess.knownSecrets);
        if (turnOptions.executionPhase === 2 || turnOptions.executionPhase === 3) {
          // Report and status phases run in fresh sessions that are never
          // resumed; release them so they cannot evict a live Phase 1 runtime
          // from the shared idle pool.
          removeProcess(currentProcess);
          await currentProcess.close();
        }
        return response;
      } catch (error) {
        if (error instanceof SessionDiscardedBeforeDispatch) throw error;
        if (error instanceof DeepSeekHarnessContinuationError) {
          sessionFailureReason = error.sessionFailureReason;
        }
        const isTimeout = error instanceof DeepSeekHarnessTimeoutError
          || (error instanceof Error && error.name === 'TimeoutError');
        try {
          await currentProcess.close();
        } catch (cleanupError) {
          removeProcess(currentProcess);
          if (isTimeout) throw error;
          throw cleanupError;
        }
        removeProcess(currentProcess);
        throw error;
      } finally {
        if (!turnReleased) currentProcess.activeTurns -= 1;
      }
    };
    const response = requestedSessionId === undefined
      ? await run()
      : await sessionDispatchQueue.run(requestedSessionId, turnOptions.abortSignal, run);
    return response;
  } catch (error) {
    if (error instanceof SessionDiscardedBeforeDispatch) throw error;
    const knownSecrets = processRecord?.knownSecrets
      ?? resolveKnownSecretsForFailure(turnOptions.providerOptions, turnOptions.childProcessEnv);
    flushHarnessResponseRedactor(state.responseRedactionContext, turnOptions.onStream, knownSecrets);
    let reportedError = error;
    if (processRecord !== undefined) {
      try {
        await processRecord.close();
      } catch (cleanupError) {
        const isTimeout = error instanceof DeepSeekHarnessTimeoutError
          || (error instanceof Error && error.name === 'TimeoutError');
        if (!isTimeout) reportedError = cleanupError;
      }
      removeProcess(processRecord);
    }
    const classified = failureDetail(
      reportedError,
      turnOptions,
      knownSecrets,
      credentialFailureContext,
    );
    const detail = { ...classified, reason: safeMessage(classified.reason, knownSecrets, state.responseRedactionContext.toolInputValues) };
    const content = processRecord?.stale === true
      ? withUpdateAdvice(formatAgentFailure(detail), 'deepseek-harness')
      : formatAgentFailure(detail);
    const responseStatus = error instanceof DeepSeekHarnessTurnEndError
      ? error.responseStatus
      : 'error';
    // An unconfirmed exit still blocks startup. Preserve refusal evidence only
    // when the diagnostic changed to a disposal failure after confirmed exit.
    if (sessionFailureReason === 'resume_refused'
      && (detail.category !== AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR || !isPostExitDisposalError(reportedError))) {
      sessionFailureReason = undefined;
    }
    const preserveRequestedSessionId = requestedSessionId !== undefined
      && (
        processRecord !== undefined
        || detail.category === AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED
        || (error instanceof DeepSeekCredentialDiagnosticError && error.classification === 'binding-changed')
      );
    emitFailure(
      turnOptions.onStream,
      content,
      requestedSessionId,
      detail,
      responseStatus,
      knownSecrets,
      preserveRequestedSessionId,
    );
    return {
      persona: agentType,
      status: responseStatus,
      content,
      error: content,
      ...(responseStatus === 'error' ? { failureCategory: detail.category } : {}),
      ...(sessionFailureReason === undefined ? {} : { sessionFailureReason }),
      timestamp: new Date(),
      sessionId: preserveRequestedSessionId ? requestedSessionId : undefined,
    };
  } finally {
    if (requestedSessionId !== undefined) {
      const remaining = (sessionRequests.get(requestedSessionId) ?? 1) - 1;
      if (remaining > 0) sessionRequests.set(requestedSessionId, remaining);
      else sessionRequests.delete(requestedSessionId);
    }
  }
}

/** Close every live SDK runtime while retaining durable session and cleanup markers. */
export async function closeDeepSeekHarnessProcesses(): Promise<void> {
  await idlePruning;
  const active = [...processes.values()];
  processes.clear();
  sessionBindings.clear();
  const results = await Promise.allSettled(active.map((processRecord) => processRecord.close()));
  const pending = [...pendingCleanupProcesses];
  const pendingResults = await Promise.allSettled(
    pending.map((processRecord) => processRecord.disposeAfterConfirmedExit()),
  );
  sessionDispatchQueue.clear();
  if (
    results.some((result) => result.status === 'rejected')
    || pendingResults.some((result, index) => result.status === 'rejected'
      || (result.status === 'fulfilled' && !result.value
        && (pendingCleanupProcesses.has(pending[index]!) || pendingCleanupFailures.has(pending[index]!))))
    || pendingCleanupProcesses.size > 0
    || pendingCleanupFailures.size > 0
  ) {
    throw new Error(deepSeekCleanupBlockedMessage());
  }
}
