import { withProviderCredentialRedaction } from '../provider-credential-redaction.js';
/**
 * GitHub Copilot CLI integration for agent interactions
 *
 * Wraps the `copilot` CLI (@github/copilot) as a child process,
 * following the same pattern as the Cursor provider.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { SessionDiscardedBeforeDispatch } from '../../shared/types/session-dispatch.js';
import type { AgentResponse } from '../../core/models/index.js';
import { buildEnvWithNestedObservabilitySnapshot } from '../../shared/telemetry/index.js';
import { formatProcessExitCause } from '../../shared/utils/process-exit.js';
import { redactExecutionSecrets } from '../../shared/utils/execution-secrets.js';
import {
  createLogger,
  ensureCurrentTmpDirExists,
  getErrorMessage,
  spawnManagedProcess,
} from '../../shared/utils/index.js';
import type { StreamEvent } from '../../shared/types/provider.js';
import { buildRateLimitedResponseFields, classifyRateLimitError, type RateLimitClass } from '../rate-limit/detection.js';
import { RATE_LIMIT_MAX_RETRIES, waitForRateLimitRetry } from '../rate-limit/retry.js';
import type { CopilotCallOptions } from './types.js';
import {
  emitStructuredEvents,
  extractStructuredText,
  firstNonEmptyString,
  parseValidJsonLines,
  toRecord,
} from '../structured-cli-output.js';

const log = createLogger('copilot-client');

export type { CopilotCallOptions } from './types.js';

const COPILOT_COMMAND = 'copilot';
const COPILOT_ABORTED_MESSAGE = 'Copilot execution aborted';
const COPILOT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const COPILOT_FORCE_KILL_DELAY_MS_DEFAULT = 1_000;
const COPILOT_ERROR_DETAIL_MAX_LENGTH = 400;

function resolveForceKillDelayMs(): number {
  const raw = process.env.TAKT_COPILOT_FORCE_KILL_DELAY_MS;
  if (!raw) {
    return COPILOT_FORCE_KILL_DELAY_MS_DEFAULT;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return COPILOT_FORCE_KILL_DELAY_MS_DEFAULT;
  }

  return parsed;
}

type CopilotExecResult = {
  stdout: string;
  stderr: string;
};

type CopilotExecError = Error & {
  code?: string | number;
  stdout?: string;
  stderr?: string;
  signal?: NodeJS.Signals | null;
};

function buildPrompt(prompt: string, systemPrompt?: string): string {
  if (!systemPrompt) {
    return prompt;
  }
  return `${systemPrompt}\n\n${prompt}`;
}

function buildArgs(options: CopilotCallOptions & { shareFilePath?: string }): string[] {
  const args = [
    '--silent',
    '--no-color',
    '--no-auto-update',
    '--output-format=json',
  ];

  if (options.model) {
    args.push('--model', options.model);
  }

  if (options.effort) {
    args.push('--effort', options.effort);
  }

  if (options.sessionId) {
    args.push('--resume', options.sessionId);
  }

  // Note: piped stdin runs Copilot CLI in non-interactive mode. --autopilot and
  // --max-autopilot-continues are not used because they conflict with
  // permission flags in Copilot CLI v0.0.418+ and piped stdin already implies
  // single-prompt execution.
  if (options.permissionMode === 'full') {
    args.push('--yolo');
  } else if (options.permissionMode === 'edit') {
    args.push('--allow-all-tools', '--no-ask-user');
  } else if (options.permissionMode === 'readonly') {
    args.push('--allow-tool=read', '--deny-tool=write', '--deny-tool=shell');
    if (options.internalAgentIsolation === 'strict-readonly') {
      args.push('--available-tools=view,glob,grep');
    }
  }

  // Runtime MCP adapter route (issue #1137): pass the adapter-prepared
  // `--additional-mcp-config=@<path>` arg so the runtime-resolved MCP
  // servers become the session's effective set (order.md:216-219).
  if (options.preparedMcp?.args && options.preparedMcp.args.length > 0) {
    args.push(...options.preparedMcp.args);
  }

  // --share exports session transcript to a markdown file, which we parse
  // to extract the session ID for later resumption.
  if (options.shareFilePath) {
    args.push('--share', options.shareFilePath);
  }

  return args;
}

function buildEnv(options: CopilotCallOptions): NodeJS.ProcessEnv {
  const env = buildEnvWithNestedObservabilitySnapshot(process.env, options.childProcessEnv);
  if (options.permissionMode === 'readonly') {
    delete env.COPILOT_ALLOW_ALL;
  }
  if (options.copilotGithubToken) {
    env.COPILOT_GITHUB_TOKEN = options.copilotGithubToken;
  }
  return env;
}

function createExecError(
  message: string,
  params: {
    code?: string | number;
    stdout?: string;
    stderr?: string;
    signal?: NodeJS.Signals | null;
    name?: string;
  } = {},
): CopilotExecError {
  const error = new Error(message) as CopilotExecError;
  if (params.name) {
    error.name = params.name;
  }
  error.code = params.code;
  error.stdout = params.stdout;
  error.stderr = params.stderr;
  error.signal = params.signal;
  return error;
}

function execCopilot(
  args: string[],
  prompt: string,
  options: CopilotCallOptions,
  onStdout: (text: string) => void,
): Promise<CopilotExecResult> {
  return new Promise<CopilotExecResult>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let terminationError: CopilotExecError | undefined;
    let overflowed = false;
    const terminationController = new AbortController();
    options.sessionDispatchGuard?.validate(options.sessionId);
    const managed = spawnManagedProcess(
      options.copilotCliPath ?? COPILOT_COMMAND,
      args,
      {
        cwd: options.cwd,
        env: buildEnv(options),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
      terminationController.signal,
      {
        terminationMode: 'child',
        terminationGraceMs: resolveForceKillDelayMs(),
      },
    );
    const child = managed.child;
    child.stdin?.on('error', () => {
      // Ignore EPIPE when the child exits before consuming stdin; exit/error is handled via managed.wait().
    });
    child.stdin?.end(prompt, 'utf8');
    options.sessionDispatchGuard?.markDispatched();

    const requestTermination = (error: CopilotExecError): void => {
      if (settled || terminationController.signal.aborted) return;
      terminationError = error;
      terminationController.abort(error);
    };

    const abortHandler = (): void => {
      requestTermination(createExecError(COPILOT_ABORTED_MESSAGE, {
        name: 'AbortError',
        stdout,
        stderr,
      }));
    };

    const cleanup = (): void => {
      if (options.abortSignal) {
        options.abortSignal.removeEventListener('abort', abortHandler);
      }
    };

    const resolveOnce = (result: CopilotExecResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const rejectOnce = (error: CopilotExecError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

    const appendChunk = (target: 'stdout' | 'stderr', text: string): void => {
      if (overflowed || settled) {
        return;
      }
      const byteLength = Buffer.byteLength(text);

      if (target === 'stdout') {
        stdoutBytes += byteLength;
        if (stdoutBytes > COPILOT_MAX_BUFFER_BYTES) {
          overflowed = true;
          requestTermination(createExecError('copilot stdout exceeded buffer limit', {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            stdout,
            stderr,
          }));
          return;
        }
        stdout += text;
        onStdout(text);
        return;
      }

      stderrBytes += byteLength;
      if (stderrBytes > COPILOT_MAX_BUFFER_BYTES) {
        overflowed = true;
        requestTermination(createExecError('copilot stderr exceeded buffer limit', {
          code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          stdout,
          stderr,
        }));
        return;
      }
      stderr += text;
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (overflowed || settled) {
        return;
      }
      const text = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
      appendChunk('stdout', text);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => appendChunk('stderr', typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk)));

    void managed.wait().then(
      ({ code, signal }) => {
        appendChunk('stdout', stdoutDecoder.end());
        appendChunk('stderr', stderrDecoder.end());
        if (code === 0) {
          resolveOnce({ stdout, stderr });
          return;
        }
        rejectOnce(createExecError(
          `copilot exited with ${formatProcessExitCause(code, signal)}`,
          {
            ...(typeof code === 'number' ? { code } : {}),
            stdout,
            stderr,
            signal,
          },
        ));
      },
      (error: NodeJS.ErrnoException) => {
        if (terminationError !== undefined) {
          rejectOnce(terminationError);
          return;
        }
        rejectOnce(createExecError(error.message, {
          code: error.code,
          stdout,
          stderr,
        }));
      },
    );

    if (options.abortSignal) {
      if (options.abortSignal.aborted) {
        abortHandler();
      } else {
        options.abortSignal.addEventListener('abort', abortHandler, { once: true });
      }
    }
  });
}

const CREDENTIAL_PATTERNS = [
  /ghp_[A-Za-z0-9_]{36,}/g,
  /ghs_[A-Za-z0-9_]{36,}/g,
  /gho_[A-Za-z0-9_]{36,}/g,
  /github_pat_[A-Za-z0-9_]{82,}/g,
];

function redactCredentials(text: string): string {
  let result = text;
  for (const pattern of CREDENTIAL_PATTERNS) {
    result = result.replace(pattern, '[REDACTED]');
  }
  return result;
}

function truncateDetail(text: string): string {
  return text.length > COPILOT_ERROR_DETAIL_MAX_LENGTH
    ? `${text.slice(0, COPILOT_ERROR_DETAIL_MAX_LENGTH)}...`
    : text;
}

function trimDetail(value: string | undefined, fallback = ''): string {
  const normalized = redactExecutionSecrets(value ?? '').trim();
  return normalized ? truncateDetail(redactCredentials(normalized)) : fallback;
}

function isAuthenticationError(error: CopilotExecError): boolean {
  const message = [error.message, error.stderr, error.stdout]
    .map((value) => truncateDetail(redactCredentials((value ?? '').trim())))
    .join('\n').toLowerCase();

  const patterns = [
    'authentication',
    'unauthorized',
    'forbidden',
    'not logged in',
    'login required',
    'token',
    'copilot_github_token',
    'gh_token',
    'github_token',
  ];
  return patterns.some((pattern) => message.includes(pattern));
}

function findRateLimitMessage(
  output: Pick<CopilotExecError, 'stdout' | 'stderr'>,
  stderrFallback = true,
): { message: string; classification: RateLimitClass } | undefined {
  // 複数の session.error がある場合は使い切りを優先する（429 の後に 402 が来ても再試行しない）
  let transient: { message: string; classification: RateLimitClass } | undefined;
  for (const line of parseValidJsonLines(output.stdout ?? '')) {
    const root = toRecord(line);
    if (root?.type !== 'session.error') {
      continue;
    }
    const data = extractCopilotEventData(root);
    const message = firstNonEmptyString([data.message]);
    const detail = [message, output.stderr].filter((value) => value !== undefined).join('\n');
    // 月間クォータ切れ（402）は再試行しても回復しないため、構造化フィールドだけで使い切りと判定する
    const isQuotaExhausted = data.statusCode === 402 || data.statusCode === '402'
      || data.errorType === 'quota' || data.errorCode === 'quota_exceeded';
    const classification = isQuotaExhausted
      ? 'Exhausted'
      : classifyRateLimitError(detail, data.statusCode === 429 || data.statusCode === '429'
        || data.errorType === 'rate_limit' || data.errorCode === 'rate_limited' ? 429 : undefined);
    if (classification === 'Exhausted') {
      return { message: trimDetail(detail, 'Copilot rate limit exceeded'), classification };
    }
    if (classification === 'Transient') {
      transient ??= { message: trimDetail(detail, 'Copilot rate limit exceeded'), classification };
    }
  }
  if (transient !== undefined) return transient;
  if (!stderrFallback) return undefined;
  const stderr = output.stderr ?? '';
  const classification = classifyRateLimitError(stderr);
  return classification !== 'NotRateLimit' ? { message: trimDetail(stderr), classification } : undefined;
}

function classifyExecutionError(error: CopilotExecError, options: CopilotCallOptions): string {
  if (options.abortSignal?.aborted || error.name === 'AbortError') {
    return COPILOT_ABORTED_MESSAGE;
  }

  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return 'Copilot CLI output exceeded buffer limit';
  }

  if (error.code === 'ENOENT') {
    return 'copilot binary not found. Install GitHub Copilot CLI (`npm install -g @github/copilot`) and ensure `copilot` is in PATH.';
  }

  if (isAuthenticationError(error)) {
    return 'Copilot authentication failed. Run `copilot auth login` or set TAKT_COPILOT_GITHUB_TOKEN / COPILOT_GITHUB_TOKEN / GH_TOKEN.';
  }

  if (typeof error.code === 'number') {
    const detail = trimDetail(error.stderr, trimDetail(error.stdout, getErrorMessage(error)));
    return `Copilot CLI exited with code ${error.code}: ${detail}`;
  }

  return getErrorMessage(error);
}

/**
 * Extract session ID from the --share markdown file content.
 *
 * The file format includes a line like:
 *   > **Session ID:** `107256ee-226c-4677-bf55-7b6b158ddadf`
 */
const SESSION_ID_PATTERN = /\*\*Session ID:\*\*\s*`([0-9a-f-]{36})`/i;

export function extractSessionIdFromShareFile(content: string): string | undefined {
  const match = content.match(SESSION_ID_PATTERN);
  return match?.[1];
}

async function cleanupTmpDir(dir: string | undefined): Promise<void> {
  if (dir === undefined) {
    return;
  }
  await rm(dir, { recursive: true, force: true });
}

async function extractSessionId(shareFilePath: string): Promise<string | undefined> {
  try {
    const content = await readFile(shareFilePath, 'utf-8');
    return extractSessionIdFromShareFile(content);
  } catch (err) {
    log.debug('readFile share transcript failed', { shareFilePath, err });
    return undefined;
  }
}

interface CopilotParsedOutput {
  readonly content: string;
  readonly sessionId?: string;
  readonly events: readonly StreamEvent[];
}

function extractCopilotEventData(root: Record<string, unknown>): Record<string, unknown> {
  return toRecord(root.data) ?? root;
}

/** Text before a tool call is working text (progress notes, commentary); the answer follows the last call. */
function startsToolCall(type: unknown): boolean {
  return type === 'tool.execution_start' || type === 'tool.user_requested';
}

function isToolExecutionEvent(value: unknown): boolean {
  const type = toRecord(value)?.type;
  return type === 'tool.execution_start' || type === 'tool.execution_complete';
}

function parseCopilotOutput(stdout: string): CopilotParsedOutput | { error: string } {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { error: 'copilot returned empty output' };
  }

  const lines = parseValidJsonLines(stdout);
  if (lines.length === 0) {
    // Older Copilot CLI versions only emit text. Keep the response usable, but
    // do not treat that displayed text as a structured MCP result.
    return { content: trimmed, events: [] };
  }

  const parsed = collectCopilotOutput(lines);
  // A turn that ends with a tool call has an empty answer, not an unreadable output: the session
  // continues (empty continuation) instead of a fresh session repeating the tools' side effects.
  if (parsed.content.length === 0 && parsed.events.length === 0) {
    return {
      error: `Failed to extract assistant content from copilot JSONL output: ${trimDetail(trimmed, '<empty>')}`,
    };
  }
  return parsed;
}

function collectCopilotOutput(lines: unknown[]): CopilotParsedOutput {
  const events: StreamEvent[] = [];
  let terminalResult: string | undefined;
  let sawAssistantText = false;
  let assistantMessageContent: string | undefined;
  let assistantDeltaContent = '';
  let sessionId: string | undefined;
  for (const line of lines) {
    const root = toRecord(line);
    if (root === undefined) {
      continue;
    }
    const data = extractCopilotEventData(root);
    sessionId = firstNonEmptyString([
      data.sessionId,
      data.session_id,
      root.sessionId,
      root.session_id,
    ]) ?? sessionId;
    const type = typeof root.type === 'string' ? root.type : undefined;

    if (startsToolCall(type)) {
      assistantMessageContent = undefined;
      assistantDeltaContent = '';
      const id = firstNonEmptyString([data.toolCallId, data.tool_call_id, data.id]);
      const tool = firstNonEmptyString([data.mcpToolName, data.toolName, data.tool_name]);
      if (id !== undefined && tool !== undefined) {
        const input = toRecord(data.arguments ?? data.input) ?? {};
        events.push({ type: 'tool_use', data: { id, tool, input } });
      }
      continue;
    }

    if (type === 'tool.execution_complete') {
      const id = firstNonEmptyString([data.toolCallId, data.tool_call_id, data.id]);
      if (id === undefined) {
        continue;
      }
      const result = toRecord(data.result);
      const error = toRecord(data.error);
      const resultContent = extractStructuredText(
        result?.content
          ?? result?.detailedContent
          ?? result?.contents
          ?? data.result
          ?? error?.message
          ?? data.error,
      ) ?? '';
      events.push({
        type: 'tool_result',
        data: {
          id,
          content: resultContent,
          isError: data.success === false || error !== undefined,
        },
      });
      continue;
    }

    if (type === 'assistant.message') {
      const message = extractStructuredText(data.content ?? data.deltaContent);
      if (message !== undefined && message.length > 0) {
        sawAssistantText = true;
        assistantMessageContent = message;
      }
      continue;
    }

    if (type === 'assistant.message_delta') {
      const message = extractStructuredText(data.content ?? data.deltaContent);
      if (message !== undefined && message.length > 0) {
        sawAssistantText = true;
        assistantDeltaContent += message;
      }
      continue;
    }

    if (type === 'result' || type === 'session.result') {
      const result = extractStructuredText(data.result ?? data.content ?? root.result);
      if (result !== undefined) {
        terminalResult = result;
      }
    }
  }

  // The terminal result is not known to leave out the working text before tool calls, so it is the
  // answer only when the output carries no assistant text; otherwise the text after the last tool call is.
  const content = sawAssistantText
    ? assistantMessageContent ?? assistantDeltaContent
    : terminalResult ?? '';
  return { content, sessionId, events };
}

interface CopilotCallOutcome {
  readonly status: 'done' | 'error' | 'rate_limited';
  readonly content: string;
  readonly sessionId?: string;
  readonly error?: string;
  readonly rateLimitClass?: RateLimitClass;
  readonly toolExecutionObserved?: boolean;
}

function executionErrorOutcome(
  message: string,
  sessionId: string | undefined,
): CopilotCallOutcome {
  return {
    status: 'error',
    content: message,
    error: message,
    sessionId,
  };
}

async function executeCopilotCall(
  prompt: string,
  options: CopilotCallOptions,
  shareFilePath: string | undefined,
): Promise<CopilotCallOutcome> {
  const resumableSessionId = options.sessionId;
  let toolExecutionObserved = false;
  try {
    const args = buildArgs({ ...options, shareFilePath });
    const fullPrompt = buildPrompt(prompt, options.systemPrompt);
    let pendingLine = '';
    let streamedContent = '';
    const emitText = (content: string): void => {
      const remaining = content.startsWith(streamedContent) ? content.slice(streamedContent.length) : content;
      if (remaining.length > 0) {
        options.onStream?.({ type: 'text', data: { text: remaining } });
      }
      streamedContent = content;
    };
    const processLine = (line: string): void => {
      let value: unknown;
      try {
        value = JSON.parse(line) as unknown;
      } catch {
        // Plain-text CLI responses are handled by the final output parser.
        return;
      }
      if (isToolExecutionEvent(value)) toolExecutionObserved = true;
      const parsed = collectCopilotOutput([value]);
      emitStructuredEvents(options.onStream, parsed.events);
      const root = toRecord(value);
      // Matches the final content, which starts over at each tool call, so it is not emitted twice.
      if (startsToolCall(root?.type)) streamedContent = '';
      if (root?.type === 'assistant.message_delta') {
        emitText(streamedContent + parsed.content);
      } else if (root?.type === 'assistant.message') {
        emitText(parsed.content);
      }
    };
    const { stdout, stderr } = await execCopilot(args, fullPrompt, options, (text) => {
      pendingLine += text;
      let newline: number;
      while ((newline = pendingLine.indexOf('\n')) !== -1) {
        processLine(pendingLine.slice(0, newline));
        pendingLine = pendingLine.slice(newline + 1);
      }
    });
    if (pendingLine.trim().length > 0) {
      processLine(pendingLine);
    }
    const rateLimitMessage = findRateLimitMessage({ stdout, stderr }, false);
    if (rateLimitMessage !== undefined) {
      return {
        status: 'rate_limited',
        content: rateLimitMessage.message,
        error: rateLimitMessage.message,
        rateLimitClass: rateLimitMessage.classification,
        sessionId: resumableSessionId,
        toolExecutionObserved,
      };
    }
    const parsed = parseCopilotOutput(stdout);
    if ('error' in parsed) {
      return executionErrorOutcome(parsed.error, resumableSessionId);
    }
    emitText(parsed.content);
    const extractedSessionId = shareFilePath === undefined
      ? undefined
      : await extractSessionId(shareFilePath);
    return {
      status: 'done',
      content: parsed.content,
      sessionId: extractedSessionId ?? parsed.sessionId ?? resumableSessionId,
    };
  } catch (rawError) {
    if (rawError instanceof SessionDiscardedBeforeDispatch) throw rawError;
    const error = rawError as CopilotExecError;
    if (!toolExecutionObserved && error.stdout !== undefined) {
      toolExecutionObserved = parseValidJsonLines(error.stdout).some(isToolExecutionEvent);
    }
    const aborted = options.abortSignal?.aborted || error.name === 'AbortError';
    const rateLimitMessage = aborted ? undefined : findRateLimitMessage(error);
    if (rateLimitMessage !== undefined) {
      return {
        status: 'rate_limited',
        content: rateLimitMessage.message,
        error: rateLimitMessage.message,
        rateLimitClass: rateLimitMessage.classification,
        sessionId: resumableSessionId,
        toolExecutionObserved,
      };
    }
    return executionErrorOutcome(classifyExecutionError(error, options), resumableSessionId);
  }
}

async function finalizeCopilotCall(
  shareTmpDir: string | undefined,
): Promise<void> {
  try {
    await cleanupTmpDir(shareTmpDir);
  } catch (error) {
    log.debug('Failed to clean up tmp dir', { dir: shareTmpDir, err: error });
  }
}

function emitResult(
  outcome: CopilotCallOutcome,
  options: CopilotCallOptions,
): void {
  if (options.onStream === undefined) {
    return;
  }
  options.onStream({
    type: 'result',
    data: outcome.status === 'done'
      ? {
        result: outcome.content,
        success: true,
        sessionId: outcome.sessionId ?? '',
      }
      : {
        result: '',
        success: false,
        error: outcome.error ?? outcome.content,
        sessionId: outcome.sessionId ?? '',
      },
  });
}

/**
 * Client for GitHub Copilot CLI interactions.
 */
export class CopilotClient {
  async call(agentType: string, prompt: string, options: CopilotCallOptions): Promise<AgentResponse> {
    let outcome: CopilotCallOutcome;
    let previousOutcome: CopilotCallOutcome | undefined;
    let retries = 0;
    while (true) {
      if (options.abortSignal?.aborted) {
        outcome = executionErrorOutcome(COPILOT_ABORTED_MESSAGE, options.sessionId);
        break;
      }
      let shareTmpDir: string | undefined;
      let shareFilePath: string | undefined;
      try {
        const shareTmpParentDir = ensureCurrentTmpDirExists();
        shareTmpDir = await mkdtemp(join(shareTmpParentDir, 'takt-copilot-'));
        shareFilePath = join(shareTmpDir, 'session.md');
      } catch (err) {
        log.debug('mkdtemp failed, skipping session extraction', { err });
      }
      options.onActivity?.({ kind: 'attempt_started' });
      try {
        outcome = await executeCopilotCall(prompt, options, shareFilePath);
      } catch (error) {
        if (!(error instanceof SessionDiscardedBeforeDispatch) || previousOutcome === undefined) throw error;
        outcome = previousOutcome;
        break;
      } finally {
        await finalizeCopilotCall(shareTmpDir);
      }
      if (outcome.rateLimitClass !== 'Transient' || outcome.toolExecutionObserved
        || retries >= RATE_LIMIT_MAX_RETRIES) break;
      previousOutcome = outcome;
      try {
        await waitForRateLimitRetry(++retries, options.abortSignal);
      } catch {
        outcome = executionErrorOutcome(COPILOT_ABORTED_MESSAGE, options.sessionId);
        break;
      }
    }
    emitResult(outcome, options);
    if (outcome.status === 'rate_limited') {
      return {
        persona: agentType,
        timestamp: new Date(),
        sessionId: outcome.sessionId,
        ...buildRateLimitedResponseFields('copilot', 'sdk_error', outcome.error),
      };
    }
    return {
      persona: agentType,
      status: outcome.status,
      content: outcome.content,
      timestamp: new Date(),
      sessionId: outcome.sessionId,
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    };
  }

  async callCustom(
    agentName: string,
    prompt: string,
    systemPrompt: string,
    options: CopilotCallOptions,
  ): Promise<AgentResponse> {
    return this.call(agentName, prompt, {
      ...options,
      systemPrompt,
    });
  }
}

const defaultClient = new CopilotClient();

export async function callCopilot(
  agentType: string,
  prompt: string,
  options: CopilotCallOptions,
): Promise<AgentResponse> {
  return withProviderCredentialRedaction([options.copilotGithubToken], options, (resolved) => defaultClient.call(agentType, prompt, resolved));
}

export async function callCopilotCustom(
  agentName: string,
  prompt: string,
  systemPrompt: string,
  options: CopilotCallOptions,
): Promise<AgentResponse> {
  return withProviderCredentialRedaction([options.copilotGithubToken], options, (resolved) => defaultClient.callCustom(agentName, prompt, systemPrompt, resolved));
}
