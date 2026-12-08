import { execFile } from 'node:child_process';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { inspectManagedProvider } from '../managed-providers/package.js';

// The preflight checks the files recorded at installation and launches the verified CLI.
async function resolveBundledCli(): Promise<string> {
  const missing = 'Claude SDK is not installed or failed an integrity check. Run `takt install claude-sdk`.';
  const { state, directory, cause, cliPath } = await inspectManagedProvider('claude-sdk');
  if (state === 'missing' || directory === undefined || cliPath === undefined) throw new Error(missing, { cause });
  return cliPath;
}

export async function assertClaudeSdkRuntime(options: Options, abortSignal?: AbortSignal): Promise<void> {
  abortSignal?.throwIfAborted();
  const path = options.pathToClaudeCodeExecutable || await resolveBundledCli();
  const isScript = ['.js', '.mjs', '.tsx', '.ts', '.jsx'].some((extension) => path.endsWith(extension));
  abortSignal?.throwIfAborted();
  const help = await new Promise<string>((resolve, reject) => {
    execFile(isScript ? process.execPath : path, [...(isScript ? [path] : []), '--help'], {
      cwd: options.cwd,
      env: options.env,
      signal: abortSignal,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) reject(new Error('Cannot inspect Claude SDK CLI before startup', { cause: error }));
      else resolve(`${stdout}\n${stderr}`);
    });
  });
  const flags = [
    ...(options.tools !== undefined ? ['--tools'] : []),
    ...(options.strictMcpConfig === true ? ['--strict-mcp-config'] : []),
    ...(options.outputFormat !== undefined ? ['--json-schema'] : []),
  ];
  for (const flag of flags) {
    if (!help.includes(flag)) throw new Error(`Claude SDK CLI does not support required option ${flag}`);
  }
}
