/**
 * Guards the Codex SDK's internal `child_process.spawn` against unhandled
 * 'error' events on stdio streams.
 *
 * The SDK spawns the Codex CLI binary and writes the turn input to the
 * child's stdin immediately. When the child exits before the write completes,
 * the write fails with EPIPE and the 'error' event on stdin has no listener,
 * crashing the host process. The SDK only attaches an 'error' listener to
 * the ChildProcess itself, not to its stdio streams.
 *
 * This module patches `child_process.spawn` at the CJS module layer and
 * synchronizes Node's ESM built-in bindings. The wrapper only activates for
 * Codex binary names or the SDK's argument and environment markers; every
 * other spawn passes through untouched.
 *
 * For matching spawns, `guardChildProcessStreams` attaches 'error' listeners
 * on the process and each stdio stream. The guard logs and swallows the
 * error, terminates the child when a stream fails, and tears down listeners
 * on child close. The SDK can then surface `Codex Exec exited with ...`
 * through the existing provider-error classification.
 *
 * Matching spawns also get their stdout routed through the U+2028 / U+2029
 * escape stream from `json-line-separator-stream.ts`, so the SDK's
 * readline-based JSONL parser never splits one JSON event into fragments.
 * The replacement happens synchronously inside the spawn wrapper, before the
 * SDK reads `child.stdout`.
 */

import { basename } from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { guardChildProcessStreams } from '../../shared/utils/child-process-guard.js';
import { createLogger } from '../../shared/utils/debug.js';
import { CODEX_CONFIG_PROFILE_ENV, CODEX_SPAWN_OPTIONS, type CodexSpawnEnvironment } from './types.js';
import { escapeChildStdoutLineSeparators } from './json-line-separator-stream.js';

const log = createLogger('codex-spawn-guard');

const CODEX_BINARY_BASENAMES = new Set(['codex', 'codex.exe', 'codex.cmd']);
const CODEX_SDK_ARGUMENT_PREFIX = ['exec', '--experimental-json'] as const;
const CODEX_SDK_ORIGINATOR_ENV = 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE';

type SpawnFn = (
  command: string,
  argsOrOptions?: readonly string[] | SpawnOptions,
  options?: SpawnOptions,
) => ChildProcess;

let installed = false;
const execCaptures = new WeakMap<AbortSignal, (child: ChildProcess) => void>();
const execChecks = new WeakMap<AbortSignal, { validate: () => void; markDispatched: () => void }>();

/** Associates an SDK attempt's private signal with its exec child. */
export function captureCodexSdkExec(signal: AbortSignal, capture: (child: ChildProcess) => void): void {
  execCaptures.set(signal, capture);
}

export function guardCodexSdkExec(
  signal: AbortSignal,
  check: { validate: () => void; markDispatched: () => void },
): void {
  execChecks.set(signal, check);
}

function isArgumentList(
  value: readonly string[] | SpawnOptions | undefined,
): value is readonly string[] {
  return Array.isArray(value);
}

function isCodexSpawn(
  command: string,
  args: readonly string[],
  options: SpawnOptions | undefined,
): boolean {
  const commandBasename = basename(command).toLowerCase();
  return CODEX_BINARY_BASENAMES.has(commandBasename)
    || (args[0] === CODEX_SDK_ARGUMENT_PREFIX[0]
      && args[1] === CODEX_SDK_ARGUMENT_PREFIX[1]
      && options?.env !== undefined
      && Object.hasOwn(options.env, CODEX_SDK_ORIGINATOR_ENV));
}

function findCodexConfigProfileEnvKey(
  env: NodeJS.ProcessEnv | undefined,
): string | undefined {
  if (!env) {
    return undefined;
  }
  return Object.keys(env).find((key) => key.toLowerCase() === CODEX_CONFIG_PROFILE_ENV.toLowerCase());
}

function removeCodexConfigProfileEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned = { ...env };
  for (const key of Object.keys(cleaned)) {
    if (key.toLowerCase() === CODEX_CONFIG_PROFILE_ENV.toLowerCase()) {
      delete cleaned[key];
    }
  }
  return cleaned;
}

export function installCodexSpawnGuard(): void {
  if (installed) {
    return;
  }
  const require = createRequire(import.meta.url);
  const childProcessModule = require('node:child_process') as {
    spawn: SpawnFn;
  };
  const originalSpawn = childProcessModule.spawn;

  const guardedSpawn: SpawnFn = (command, argsOrOptions, options) => {
    const args = isArgumentList(argsOrOptions) ? argsOrOptions : [];
    const spawnOptions = isArgumentList(argsOrOptions) ? options : argsOrOptions;
    const codexSpawn = isCodexSpawn(command, args, spawnOptions);
    let childArgsOrOptions = argsOrOptions;
    let childOptions = options;
    const metadata = (spawnOptions?.env as CodexSpawnEnvironment | undefined)?.[CODEX_SPAWN_OPTIONS];
    const profileEnvKey = findCodexConfigProfileEnvKey(spawnOptions?.env);
    if (codexSpawn && (metadata !== undefined || profileEnvKey !== undefined) && spawnOptions?.env !== undefined) {
      const configProfile = metadata !== undefined ? metadata.configProfile : spawnOptions.env[profileEnvKey!];
      const childEnv = metadata?.preserveConfigProfileEnv
        ? { ...spawnOptions.env } as CodexSpawnEnvironment
        : removeCodexConfigProfileEnv(spawnOptions.env);
      delete (childEnv as CodexSpawnEnvironment)[CODEX_SPAWN_OPTIONS];
      const cleanedOptions: SpawnOptions = {
        ...spawnOptions,
        env: childEnv,
      };
      if (isArgumentList(argsOrOptions)) {
        childArgsOrOptions = args[0] === 'exec'
          ? [args[0], ...(metadata?.execArgs ?? []),
              ...(typeof configProfile === 'string' ? ['--profile', configProfile] : []), ...args.slice(1)]
          : argsOrOptions;
        childOptions = cleanedOptions;
      } else {
        childArgsOrOptions = cleanedOptions;
        childOptions = undefined;
      }
    }

    const signal = spawnOptions?.signal;
    const sdkSignal = signal !== undefined && args[0] === CODEX_SDK_ARGUMENT_PREFIX[0]
      && args[1] === CODEX_SDK_ARGUMENT_PREFIX[1]
      && spawnOptions?.env?.[CODEX_SDK_ORIGINATOR_ENV] !== undefined ? signal : undefined;
    const capture = sdkSignal === undefined ? undefined : execCaptures.get(sdkSignal);
    const check = sdkSignal === undefined ? undefined : execChecks.get(sdkSignal);
    if (sdkSignal !== undefined) {
      execCaptures.delete(sdkSignal);
      execChecks.delete(sdkSignal);
    }
    check?.validate();
    const child = originalSpawn(command, childArgsOrOptions, childOptions);
    if (!codexSpawn) {
      return child;
    }

    escapeChildStdoutLineSeparators(child);

    let streamFailureHandled = false;
    const teardown = guardChildProcessStreams(child, (error, source) => {
      log.debug('Swallowed stdio error from Codex child process', {
        source,
        message: error.message,
        code: (error as NodeJS.ErrnoException).code,
      });

      if (source === 'process' || streamFailureHandled) {
        return;
      }
      streamFailureHandled = true;
      if (child.exitCode !== null || child.signalCode !== null || child.killed) {
        return;
      }
      try {
        child.kill();
      } catch (killError) {
        log.debug('Failed to terminate Codex child after stdio error', {
          message: killError instanceof Error ? killError.message : String(killError),
        });
      }
    });

    let settled = false;
    const finalize = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      child.removeListener('close', onClose);
      child.removeListener('error', onError);
      teardown();
    };
    const onClose = (): void => finalize();
    const onError = (): void => finalize();
    child.on('close', onClose);
    child.on('error', onError);

    capture?.(child);
    try {
      check?.markDispatched();
    } catch (error) {
      // The SDK does not own the child yet when the dispatch callback fails.
      try {
        child.kill();
      } catch (killError) {
        log.debug('Failed to terminate Codex child after dispatch callback error', {
          message: killError instanceof Error ? killError.message : String(killError),
        });
      }
      throw error;
    }
    return child;
  };

  childProcessModule.spawn = guardedSpawn;
  syncBuiltinESMExports();
  installed = true;
}

installCodexSpawnGuard();
