import { executionSecretRepresentations, getExecutionSecrets, withExecutionSecrets } from '../../shared/utils/execution-secrets.js';
import type { ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { randomBytes } from 'node:crypto';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { addSensitiveValue, maskSensitiveRanges, sensitiveTextRanges, substringSensitiveRanges } from '../../shared/utils/sensitive-text.js';
import { crossSpawn } from '../../shared/utils/spawn.js';
import { buildEnvWithNestedObservabilitySnapshot } from '../../shared/telemetry/index.js';
import { isMcpCredentialKey } from '../config/runtime-provider/mcp-credential-fields.js';
import type { OpenCodeRuntime } from './runtime.js';
import type { ManagedOpenCodeTransport } from './transport.js';
import { createV2Transport } from './v2-transport.js';
import type { ProtectedMcpStorage } from './protected-mcp-environment.js';
import { TAKT_MCP_RELAY_INPUT, type OpenCodeMcpRelayInput } from './v2-contract.js';

const OPENCODE_SERVER_HOSTNAME = '127.0.0.1';
const CHILD_TERMINATION_GRACE_MS = 500;
const OUTPUT_TAIL_MAX_CHARS = 2000;

export interface OpenCodeServerStartOptions {
  runtime: OpenCodeRuntime;
  port: number;
  timeoutMs: number;
  config: Record<string, unknown>;
  mcpServerNames?: readonly string[];
  mcpEnvironment?: Readonly<Record<string, string>>;
  childProcessEnv?: Readonly<Record<string, string>>;
  executionEnvironmentSnapshot?: NodeJS.ProcessEnv;
  protectedMcp?: { configHome: string; storage: ProtectedMcpStorage; input: OpenCodeMcpRelayInput };
}

export interface OpenCodeServerProcess {
  client: ManagedOpenCodeTransport;
  close: () => Promise<void>;
  onError: (listener: ServerErrorListener) => () => void;
}

type ServerErrorArgs = [error: Error, pendingSessionCreations?: Promise<void>];
type ServerErrorListener = (...args: ServerErrorArgs) => void;

class OpenCodeServerStopError extends Error {
  constructor(cause: unknown) {
    super('Failed to terminate the OpenCode server process', { cause });
    this.name = 'OpenCodeServerStopError';
  }
}

function childHasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function stopChild(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || childHasExited(child)) return Promise.resolve();

  return new Promise((resolve, reject) => {
    let settled = false;
    const timers: { kill?: NodeJS.Timeout; exitConfirmation?: NodeJS.Timeout } = {};

    const cleanup = (): void => {
      if (timers.kill !== undefined) clearTimeout(timers.kill);
      if (timers.exitConfirmation !== undefined) clearTimeout(timers.exitConfirmation);
      child.removeListener('exit', onExit);
    };

    const onExit = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const failToKill = (cause: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new OpenCodeServerStopError(cause));
    };

    const confirmExitSoon = (cause: unknown, remainingChecks = 2): void => {
      if (childHasExited(child)) {
        onExit();
        return;
      }
      // Allow two timer phases for the child-process exit event to update state before failing.
      timers.exitConfirmation = setTimeout(() => {
        timers.exitConfirmation = undefined;
        if (childHasExited(child)) onExit();
        else if (remainingChecks > 1) confirmExitSoon(cause, remainingChecks - 1);
        else failToKill(cause);
      }, 0);
    };

    child.once('exit', onExit);
    if (childHasExited(child)) {
      onExit();
      return;
    }

    try {
      child.kill('SIGTERM');
    } catch {
      // The child may exit between the state check and kill call.
    }

    if (childHasExited(child)) {
      onExit();
      return;
    }

    const killTimer = setTimeout(() => {
      if (childHasExited(child)) {
        onExit();
        return;
      }
      try {
        if (!child.kill('SIGKILL')) {
          const cause = new Error(`SIGKILL was not sent to OpenCode server process ${child.pid}`);
          if (childHasExited(child)) onExit();
          else confirmExitSoon(cause);
        }
      } catch (error) {
        if (childHasExited(child)) onExit();
        else confirmExitSoon(error);
      }
    }, CHILD_TERMINATION_GRACE_MS);
    timers.kill = killTimer;
    killTimer.unref();
  });
}

function formatServerExitError(
  output: string,
  secretRepresentations: readonly string[],
  cookieRepresentations: ReadonlySet<string>,
  code: number | null,
  signal: NodeJS.Signals | null,
): Error {
  const cause = code === null ? String(signal) : String(code);
  const tailStart = Math.max(0, output.length - OUTPUT_TAIL_MAX_CHARS);
  const ranges = [
    ...sensitiveTextRanges(output, cookieRepresentations),
    ...substringSensitiveRanges(output, secretRepresentations),
  ].filter(({ end }) => end > tailStart)
    .map(({ start, end }) => ({ start: Math.max(0, start - tailStart), end: end - tailStart }));
  const tail = maskSensitiveRanges(output.slice(tailStart), ranges).slice(-OUTPUT_TAIL_MAX_CHARS);
  const detail = tail.trim() === '' ? '' : `\nServer output: ${tail}`;
  return new Error(`OpenCode server exited with code ${cause}${detail}`);
}

function formatStreamError(stream: string, error: unknown): Error {
  return new Error(`OpenCode server ${stream} stream failed: ${sanitizeSensitiveText(getErrorMessage(error))}`);
}

export function startOpenCodeServer(options: OpenCodeServerStartOptions): Promise<OpenCodeServerProcess> {
  return withExecutionSecrets(Object.values(options.mcpEnvironment ?? {}), () => spawnOpenCodeServer(options));
}

function collectMcpHeaderSecrets(
  config: OpenCodeServerStartOptions['config'],
  secrets: Set<string>,
  headerValuesAndCookieComponents: Set<string>,
): void {
  const mcp = config.mcp;
  if (typeof mcp !== 'object' || mcp === null || !('servers' in mcp)) return;
  const { servers } = mcp;
  if (typeof servers !== 'object' || servers === null) return;

  const entries: unknown[] = Object.values(servers);
  for (const server of entries) {
    if (typeof server !== 'object' || server === null || !('type' in server) || server.type !== 'remote' || !('headers' in server)) continue;
    const { headers } = server;
    if (typeof headers !== 'object' || headers === null) continue;
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value === 'string' && isMcpCredentialKey(name)) {
        addSensitiveValue(secrets, value);
        addSensitiveValue(headerValuesAndCookieComponents, value, name);
      }
    }
  }
}

async function spawnOpenCodeServer(options: OpenCodeServerStartOptions): Promise<OpenCodeServerProcess> {
  const password = randomBytes(32).toString('base64url');
  const secrets = new Set([...getExecutionSecrets(), password]);
  const protection = options.protectedMcp;
  if (protection !== undefined) secrets.add(protection.input.token);
  const headerValuesAndCookieComponents = new Set<string>();
  collectMcpHeaderSecrets(options.config, secrets, headerValuesAndCookieComponents);
  const secretRepresentations = executionSecretRepresentations([...secrets]);
  const cookieComponents = [...headerValuesAndCookieComponents].filter((value) => !secrets.has(value));
  const cookieRepresentations = executionSecretRepresentations(cookieComponents);
  const cookieSensitiveValues = new Set(cookieRepresentations);
  // A value that straddles the display boundary must still be present in full for matching.
  const longestRepresentation = Math.max(secretRepresentations[0]!.length, cookieRepresentations[0]?.length ?? 0);
  const outputCaptureLength = OUTPUT_TAIL_MAX_CHARS + longestRepresentation - 1;
  const child = crossSpawn(
    options.runtime.command,
    ['serve', `--hostname=${OPENCODE_SERVER_HOSTNAME}`, `--port=${options.port}`],
    {
      env: {
        ...buildEnvWithNestedObservabilitySnapshot(process.env, options.childProcessEnv, options.executionEnvironmentSnapshot),
        ...options.mcpEnvironment,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(options.config),
        OPENCODE_PASSWORD: password,
        [TAKT_MCP_RELAY_INPUT]: protection === undefined ? undefined : '1',
        ...(protection === undefined ? {} : {
          XDG_CONFIG_HOME: protection.configHome,
          XDG_DATA_HOME: protection.storage.dataHome,
          OPENCODE_DB: protection.storage.databasePath,
          OPENCODE_CONFIG: undefined,
          OPENCODE_CONFIG_DIR: undefined,
          OPENCODE_CLI_CONFIG_CONTENT: undefined,
          OPENCODE_CONFIG_PROJECT_DISABLE: '1',
          OPENCODE_DISABLE_AUTOUPDATE: 'true',
          OPENCODE_SERVER_PASSWORD: undefined,
        }),
      },
    },
  );

  let output = '';
  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  let stdoutDecoderEnded = false;
  let stderrDecoderEnded = false;
  const appendOutput = (text: string): void => {
    output = (output + text).slice(-outputCaptureLength);
  };
  const finishStdoutOutput = (): void => {
    if (stdoutDecoderEnded) return;
    stdoutDecoderEnded = true;
    appendOutput(stdoutDecoder.end());
  };
  const finishStderrOutput = (): void => {
    if (stderrDecoderEnded) return;
    stderrDecoderEnded = true;
    appendOutput(stderrDecoder.end());
  };
  const finishOutput = (): void => {
    finishStdoutOutput();
    finishStderrOutput();
  };
  let started = false;
  let closing = false;
  let runtimeError: ServerErrorArgs | undefined;
  const errorListeners = new Set<ServerErrorListener>();
  let removeProcessListeners: () => void = () => {};

  const notifyRuntimeError: ServerErrorListener = (...args) => {
    if (runtimeError !== undefined || closing) return;
    runtimeError = args;
    for (const listener of errorListeners) listener(...args);
  };

  const url = await new Promise<string>((resolve, reject) => {
    let settled = false;
    let stdoutLineBuffer = '';
    let stderrLineBuffer = '';
    let removeStartupDataListeners: () => void = () => {};

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      closing = true;
      removeProcessEventHandlers();
      void stopChild(child).then(
        () => reject(error),
        (stopError: unknown) => reject(new AggregateError(
          [error, stopError],
          'OpenCode server startup failed and the child process could not be stopped',
        )),
      );
    };

    const onChildStreamError = (stream: string) => (error: unknown): void => {
      const streamError = formatStreamError(stream, error);
      if (started) notifyRuntimeError(streamError);
      else fail(streamError);
    };

    const onStdinError = onChildStreamError('stdin');
    const onStdoutError = onChildStreamError('stdout');
    const onStderrError = onChildStreamError('stderr');

    const processOutputLine = (line: string): void => {
      if (started || settled || !line.startsWith('server listening')) return;
      const match = line.match(/on\s+(https?:\/\/[^\s]+)/);
      if (!match) {
        fail(new Error(`Failed to parse server url from output: ${line}`));
        return;
      }
      const serverUrl = match[1];
      if (serverUrl === undefined) {
        fail(new Error(`Failed to parse server url from output: ${line}`));
        return;
      }
      started = true;
      settled = true;
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      resolve(serverUrl);
    };

    const onOutput = (stream: 'stdout' | 'stderr') => (chunk: Buffer | string): void => {
      const decoder = stream === 'stdout' ? stdoutDecoder : stderrDecoder;
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      appendOutput(text);
      if (started || settled) return;
      const buffered = stream === 'stdout' ? stdoutLineBuffer + text : stderrLineBuffer + text;
      const lines = buffered.split('\n');
      const incompleteLine = lines.pop() ?? '';
      if (stream === 'stdout') stdoutLineBuffer = incompleteLine;
      else stderrLineBuffer = incompleteLine;
      for (const line of lines) {
        processOutputLine(line);
        if (started || settled) return;
      }
    };

    const onStdoutData = onOutput('stdout');
    const onStderrData = onOutput('stderr');
    const onStdoutEnd = (): void => finishStdoutOutput();
    const onStderrEnd = (): void => finishStderrOutput();
    const onChildError = (error: unknown): void => {
      if (started) {
        notifyRuntimeError(formatStreamError('process', error));
        closing = true;
        removeProcessListeners();
        return;
      }
      fail(error instanceof Error ? error : new Error(String(error)));
    };
    const onChildExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (started) {
        if (!closing) {
          notifyRuntimeError(formatServerExitError(output, secretRepresentations, cookieSensitiveValues, code, signal));
          closing = true;
        }
        // `exit` is not stdio EOF; keep the data/end listeners so bytes that
        // arrive afterwards are still decoded, and finalize on `close`.
        removeProcessEventHandlers();
        return;
      }
      fail(formatServerExitError(output, secretRepresentations, cookieSensitiveValues, code, signal));
    };
    const onChildClose = (): void => {
      finishOutput();
      removeProcessListeners();
    };

    removeStartupDataListeners = (): void => {
      child.stdout?.removeListener('data', onStdoutData);
      child.stderr?.removeListener('data', onStderrData);
      child.stdout?.removeListener('end', onStdoutEnd);
      child.stderr?.removeListener('end', onStderrEnd);
    };
    const removeProcessEventHandlers = (): void => {
      child.stdin?.removeListener('error', onStdinError);
      child.stdout?.removeListener('error', onStdoutError);
      child.stderr?.removeListener('error', onStderrError);
      child.removeListener('error', onChildError);
      child.removeListener('exit', onChildExit);
    };
    removeProcessListeners = (): void => {
      removeProcessEventHandlers();
      removeStartupDataListeners();
      child.removeListener('close', onChildClose);
    };

    const timeoutId = setTimeout(() => {
      fail(new Error(`Timeout waiting for OpenCode server to start after ${options.timeoutMs}ms`));
    }, options.timeoutMs);

    child.stdin?.on('error', onStdinError);
    child.stdout?.on('error', onStdoutError);
    child.stderr?.on('error', onStderrError);
    child.on('error', onChildError);
    child.on('exit', onChildExit);
    child.once('close', onChildClose);
    child.stdout?.on('data', onStdoutData);
    child.stderr?.on('data', onStderrData);
    child.stdout?.once('end', onStdoutEnd);
    child.stderr?.once('end', onStderrEnd);
    if (protection !== undefined) {
      if (child.stdin == null) fail(new Error('OpenCode MCP relay requires a private startup input pipe'));
      else child.stdin.end(JSON.stringify(protection.input));
    }
  });

  try {
    const protectionArgs: [] | [ServerErrorListener] = protection === undefined ? [] : [notifyRuntimeError];
    const client = await createV2Transport(url, password, options.mcpServerNames, ...protectionArgs);
    let closePromise: Promise<void> | undefined;
    return {
      client,
      close: () => {
        if (closePromise !== undefined) return closePromise;
        closing = true;
        errorListeners.clear();
        removeProcessListeners();
        closePromise = stopChild(child);
        return closePromise;
      },
      onError: (listener) => {
        if (runtimeError !== undefined) {
          listener(...runtimeError);
          return () => {};
        }
        errorListeners.add(listener);
        return () => errorListeners.delete(listener);
      },
    };
  } catch (error) {
    closing = true;
    errorListeners.clear();
    removeProcessListeners();
    try {
      await stopChild(child);
    } catch (stopError) {
      throw new AggregateError(
        [error, stopError],
        'OpenCode server transport creation failed and the child process could not be stopped',
      );
    }
    throw error;
  }
}
