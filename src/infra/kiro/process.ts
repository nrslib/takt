import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { executionEnvironment } from '../../shared/utils/execution-env.js';
import { crossSpawn, guardChildProcessStreams } from '../../shared/utils/index.js';
import { pickNestedObservabilityEnv } from '../../shared/telemetry/index.js';
import type { KiroCallOptions } from './types.js';

const KIRO_COMMAND = 'kiro-cli';
const KIRO_TRUSTED_WORKSPACES_ENV = 'TAKT_KIRO_TRUSTED_WORKSPACES';
const KIRO_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const KIRO_FORCE_KILL_DELAY_MS_DEFAULT = 1_000;
const KIRO_ENV_ALLOWLIST = [
  'ALL_PROXY',
  'APPDATA',
  'HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'LANG',
  'LC_ALL',
  'LOCALAPPDATA',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'PATH',
  'Path',
  'SHELL',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'SystemRoot',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'USERPROFILE',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'all_proxy',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'KIRO_HOME',
];

export type KiroExecResult = {
  cwd: string;
  stdout: string;
  stderr: string;
};

export type KiroExecError = Error & {
  code?: string | number;
  stdout?: string;
  stderr?: string;
  signal?: NodeJS.Signals | null;
};

function buildEnv(
  kiroApiKey: string | undefined,
  childProcessEnv: Readonly<Record<string, string>> | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of KIRO_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  Object.assign(env, pickNestedObservabilityEnv(childProcessEnv));

  const resolvedKiroApiKey = kiroApiKey !== undefined ? kiroApiKey : process.env.KIRO_API_KEY;
  if (resolvedKiroApiKey !== undefined) {
    env.KIRO_API_KEY = resolvedKiroApiKey;
  }

  return executionEnvironment(env);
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
): KiroExecError {
  const error = new Error(message) as KiroExecError;
  if (params.name) {
    error.name = params.name;
  }
  error.code = params.code;
  error.stdout = params.stdout;
  error.stderr = params.stderr;
  error.signal = params.signal;
  return error;
}

function buildCloseErrorMessage(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal !== null) {
    return `kiro-cli terminated by signal ${signal}`;
  }
  if (code !== null) {
    return `kiro-cli exited with code ${code}`;
  }
  return 'kiro-cli closed without exit code or signal';
}

function trustedWorkspacePath(cwd: string, verifiedWorkspace: string | undefined): string {
  const invalidConfiguration = () => createExecError(
    `${KIRO_TRUSTED_WORKSPACES_ENV} must be a JSON array of absolute workspace paths.`,
    { code: 'KIRO_WORKSPACE_TRUST' },
  );
  let allowedPaths: unknown;
  try {
    allowedPaths = JSON.parse(process.env[KIRO_TRUSTED_WORKSPACES_ENV] ?? '[]');
  } catch {
    throw invalidConfiguration();
  }
  if (!Array.isArray(allowedPaths) || !allowedPaths.every(
    (path: unknown) => typeof path === 'string' && isAbsolute(path),
  )) {
    throw invalidConfiguration();
  }

  let workspace: string;
  const requestedPath = verifiedWorkspace ?? cwd;
  try {
    workspace = realpathSync.native(requestedPath);
  } catch {
    throw createExecError(`Cannot resolve Kiro workspace ${JSON.stringify(requestedPath)}.`, { code: 'KIRO_WORKSPACE_TRUST' });
  }
  // A resume cannot move to another workspace, even when both paths were approved.
  if (verifiedWorkspace !== undefined && workspace !== verifiedWorkspace) {
    throw createExecError('The verified Kiro workspace has changed. Retry the turn.', { code: 'KIRO_WORKSPACE_TRUST' });
  }
  // Compare against literal approved paths so a retargeted symlink in the
  // allowlist cannot grant trust to a different workspace.
  if (!allowedPaths.includes(workspace)) {
    throw createExecError(
      `Kiro workspace ${JSON.stringify(workspace)} is not approved. Add this path to ${KIRO_TRUSTED_WORKSPACES_ENV} after reviewing its .kiro configuration.`,
      { code: 'KIRO_WORKSPACE_TRUST' },
    );
  }
  return workspace;
}

export function execKiro(
  args: string[],
  options: KiroCallOptions & { verifiedWorkspace?: string },
  stdinInput?: string,
): Promise<KiroExecResult> {
  return new Promise<KiroExecResult>((resolve, reject) => {
    if (options.abortSignal?.aborted) {
      reject(createExecError('Kiro execution aborted', { name: 'AbortError' }));
      return;
    }
    // Headless Kiro can run workspace hooks and MCP servers before applying
    // tool permissions. Session listing uses the same launch boundary.
    const env = buildEnv(options.kiroApiKey, options.childProcessEnv);
    const cwd = trustedWorkspacePath(options.cwd, options.verifiedWorkspace);
    // The session listing has no prompt and does not resume a conversation.
    const dispatchGuard = stdinInput === undefined ? undefined : options.sessionDispatchGuard;
    dispatchGuard?.validate(options.sessionId);
    const child = crossSpawn(options.kiroCliPath ?? KIRO_COMMAND, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let outputFinished = false;
    let settled = false;
    let terminationTimer: ReturnType<typeof setTimeout> | undefined;
    let childClosed = false;

    const clearTerminationTimer = (): void => {
      if (terminationTimer !== undefined) {
        clearTimeout(terminationTimer);
        terminationTimer = undefined;
      }
    };

    const scheduleForceKill = (): void => {
      if (terminationTimer === undefined) {
        terminationTimer = setTimeout(() => {
          if (!childClosed) {
            child.kill('SIGKILL');
          }
          terminationTimer = undefined;
        }, KIRO_FORCE_KILL_DELAY_MS_DEFAULT);
        terminationTimer.unref?.();
      }
    };

    const terminateChild = (): void => {
      child.kill('SIGTERM');
      scheduleForceKill();
    };

    const abortHandler = (): void => {
      if (settled) return;
      terminateChild();
    };

    const cleanup = (): void => {
      if (childClosed) {
        clearTerminationTimer();
      }
      if (options.abortSignal) {
        options.abortSignal.removeEventListener('abort', abortHandler);
      }
      guardTeardown();
    };

    const rejectOnce = (error: KiroExecError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(finalizeError(error));
    };

    const rejectAfterTermination = (error: KiroExecError): void => {
      if (settled) return;
      settled = true;
      terminateChild();
      cleanup();
      reject(finalizeError(error));
    };

    const finishOutput = (): void => {
      if (outputFinished) return;
      outputFinished = true;
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
    };

    const finalizeError = (error: KiroExecError): KiroExecError => {
      finishOutput();
      error.stdout = stdout;
      error.stderr = stderr;
      return error;
    };

    const resolveOnce = (): void => {
      if (settled) return;
      finishOutput();
      settled = true;
      cleanup();
      resolve({ cwd, stdout, stderr });
    };

    const appendChunk = (target: 'stdout' | 'stderr', chunk: Buffer | string): void => {
      const byteLength = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      const text = typeof chunk === 'string'
        ? chunk
        : target === 'stdout' ? stdoutDecoder.write(chunk) : stderrDecoder.write(chunk);

      if (target === 'stdout') {
        stdoutBytes += byteLength;
        if (stdoutBytes > KIRO_MAX_BUFFER_BYTES) {
          rejectAfterTermination(createExecError('kiro-cli stdout exceeded buffer limit', {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            stdout,
            stderr,
          }));
          return;
        }
        stdout += text;
        return;
      }

      stderrBytes += byteLength;
      if (stderrBytes > KIRO_MAX_BUFFER_BYTES) {
        rejectAfterTermination(createExecError('kiro-cli stderr exceeded buffer limit', {
          code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          stdout,
          stderr,
        }));
        return;
      }
      stderr += text;
    };

    child.stdout?.on('data', (chunk: Buffer | string) => appendChunk('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer | string) => appendChunk('stderr', chunk));

    const guardTeardown = guardChildProcessStreams(child, (error, source) => {
      if (source === 'process') {
        rejectOnce(createExecError(error.message, {
          code: (error as NodeJS.ErrnoException).code,
          stdout,
          stderr,
        }));
        return;
      }
      rejectAfterTermination(createExecError(`kiro-cli ${source} stream error: ${error.message}`, {
        stdout,
        stderr,
      }));
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      childClosed = true;
      clearTerminationTimer();
      if (settled) return;

      if (options.abortSignal?.aborted) {
        rejectOnce(createExecError('Kiro execution aborted', {
          name: 'AbortError',
          stdout,
          stderr,
          signal,
        }));
        return;
      }

      if (code === 0) {
        resolveOnce();
        return;
      }

      rejectOnce(createExecError(
        buildCloseErrorMessage(code, signal),
        {
          code: code === null ? undefined : code,
          stdout,
          stderr,
          signal,
        },
      ));
    });

    if (options.abortSignal) {
      if (options.abortSignal.aborted) {
        abortHandler();
      } else {
        options.abortSignal.addEventListener('abort', abortHandler, { once: true });
      }
    }

    // The prompt is delivered via stdin, not as a positional argv element:
    // a single argument is capped by MAX_ARG_STRLEN (128KiB on Linux, ~32KiB
    // total command line on Windows), so large composed prompts would fail
    // at spawn time with E2BIG. kiro-cli reads stdin when INPUT is omitted.
    if (stdinInput !== undefined) {
      try {
        dispatchGuard?.markDispatched();
      } catch (error) {
        settled = true;
        terminateChild();
        cleanup();
        reject(error);
        return;
      }
      child.stdin?.write(stdinInput);
    }
    child.stdin?.end();
  });
}
