import { execFile } from 'node:child_process';
import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';

export interface OpenCodeRuntime {
  command: string;
  version: string;
}

export function openCodeRuntimeSelection(): { command: string } {
  const command = process.env.TAKT_OPENCODE_PATH ?? 'opencode';
  if (command.trim() === '') throw new Error('TAKT_OPENCODE_PATH must not be empty');
  return { command };
}

export async function resolveOpenCodeRuntime(abortSignal?: AbortSignal): Promise<OpenCodeRuntime> {
  abortSignal?.throwIfAborted();
  const selection = openCodeRuntimeSelection();
  const version = await new Promise<string>((resolve, reject) => {
    execFile(selection.command, ['--version'], { timeout: 10_000, env: buildChildProcessEnv(), signal: abortSignal }, (error, stdout) => {
      if (error) reject(new Error('Cannot read OpenCode CLI version. Install OpenCode v2 or set TAKT_OPENCODE_PATH.', { cause: error }));
      else resolve(String(stdout).trim());
    });
  });
  const match = /^(?:opencode v)?(\d+)\.\d+\.\d+(?:[-+][\w.-]+)?$/.exec(version);
  if (match?.[1] !== '2') {
    throw new Error(`OpenCode CLI ${version} is incompatible with TAKT. Install OpenCode v2 or set TAKT_OPENCODE_PATH to a v2 executable.`);
  }
  return { ...selection, version };
}
