import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { MachineCheckExecutor, MachineCheckFinding } from '../../models/machine-check-types.js';
import { DEFAULT_COMMAND_GATE_TIMEOUT_MS } from '../../models/quality-gate-defaults.js';
import { pickCommandGateNestedObservabilityEnv } from '../../../shared/telemetry/index.js';
import { buildCommandEnv, runBoundedCommand } from '../../../shared/utils/bounded-command-runner.js';
import { isRealPathInside } from '../../../shared/utils/index.js';
import { truncateUtf8 } from '../../../shared/utils/utf8.js';
import { resolveGateCwd } from '../quality-gates/commandGateCwd.js';
import { findMachineCheckExecutable } from './applicability.js';

export interface MachineCheckExecutionResult {
  readonly status: 'PASS' | 'FAIL' | 'NOT_APPLICABLE' | 'ERROR';
  readonly findings: readonly MachineCheckFinding[];
  readonly reason?: string;
  readonly exitCode?: number | null;
  readonly cwd: string;
  readonly stdout?: string;
  readonly stderr?: string;
}

function commandFailureFinding(exitCode: number | null, stdout: string, stderr: string): MachineCheckFinding {
  const output = truncateUtf8([stdout.trim(), stderr.trim()].filter((value) => value.length > 0).join('\n'), 8192).value;
  return {
    message: [`Command exited with code ${exitCode ?? 'unavailable'}.`, output].filter((value) => value.length > 0).join('\n'),
  };
}

interface ParsedCommand {
  readonly executable: string;
  readonly args: string[];
}

function parseCommand(command: string): ParsedCommand {
  const tokens: string[] = [];
  let token = '';
  let tokenStarted = false;
  let quote: "'" | '"' | undefined;
  const finishToken = () => {
    if (!tokenStarted) return;
    tokens.push(token);
    token = '';
    tokenStarted = false;
  };
  for (let index = 0; index < command.length; index++) {
    const character = command[index]!;
    if (quote === "'") {
      if (character === "'") quote = undefined;
      else token += character;
      continue;
    }
    if (quote === '"') {
      if (character === '"') {
        quote = undefined;
      } else if (character === '\\') {
        const escaped = command[++index];
        if (escaped === undefined) throw new Error('Command ends with an incomplete escape');
        token += escaped;
      } else {
        token += character;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      tokenStarted = true;
    } else if (/\s/.test(character)) {
      finishToken();
    } else if (character === '\\') {
      const escaped = command[++index];
      if (escaped === undefined) throw new Error('Command ends with an incomplete escape');
      token += escaped;
      tokenStarted = true;
    } else {
      token += character;
      tokenStarted = true;
    }
  }
  if (quote !== undefined) throw new Error('Command contains an unterminated quote');
  finishToken();
  const [executable, ...args] = tokens;
  if (executable === undefined) throw new Error('Command must include an executable');
  return { executable, args };
}

function resolveExecutable(
  executable: string,
  projectRoot: string,
  env: NodeJS.ProcessEnv,
): string {
  if (!isAbsolute(executable) && !/[\\/]/.test(executable)) {
    const resolved = findMachineCheckExecutable(executable, env.PATH ?? env.Path, env.PATHEXT);
    if (resolved === undefined) throw new Error(`Executable is unavailable on PATH: ${executable}`);
    return resolved;
  }
  const candidate = isAbsolute(executable) ? resolve(executable) : resolve(projectRoot, executable);
  const canonical = realpathSync(candidate);
  if (!isRealPathInside(projectRoot, canonical)) {
    throw new Error(`Machine check executable must stay inside the project root: ${executable}`);
  }
  if (!statSync(canonical).isFile()) {
    throw new Error(`Machine check executable is not a regular file: ${executable}`);
  }
  accessSync(canonical, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
  return canonical;
}

export async function runCommandMachineCheck(input: {
  readonly executor: Extract<MachineCheckExecutor, { type: 'command' }>;
  readonly repositoryRoot: string;
  readonly projectRoot: string;
  readonly inputPath: string;
  readonly childProcessEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}): Promise<MachineCheckExecutionResult> {
  input.signal?.throwIfAborted();
  const cwd = resolveGateCwd(input.projectRoot, input.executor.cwd);
  if (!isRealPathInside(input.projectRoot, cwd)) {
    return {
      status: 'ERROR',
      findings: [],
      reason: `Machine check cwd must stay inside the project root: ${cwd}`,
      cwd,
    };
  }
  const env = {
    ...buildCommandEnv(process.env),
    ...pickCommandGateNestedObservabilityEnv(input.childProcessEnv),
    TAKT_MACHINE_CHECK_INPUT: input.inputPath,
    TAKT_MACHINE_CHECK_REPOSITORY_ROOT: input.repositoryRoot,
  };
  let command: ParsedCommand;
  let executable: string;
  try {
    command = parseCommand(input.executor.command);
    executable = resolveExecutable(command.executable, input.projectRoot, env);
    if (!statSync(cwd).isDirectory()) throw new Error(`Machine check cwd is not a directory: ${cwd}`);
  } catch (error) {
    return {
      status: 'ERROR',
      findings: [],
      reason: `Machine check command cannot start: ${error instanceof Error ? error.message : String(error)}`,
      cwd,
    };
  }
  const timeoutMs = input.executor.timeoutMs ?? DEFAULT_COMMAND_GATE_TIMEOUT_MS;
  const result = await runBoundedCommand({
    command: executable,
    args: command.args,
    cwd,
    timeoutMs,
    env,
    signal: input.signal,
  });
  input.signal?.throwIfAborted();
  const output = {
    cwd,
    stdout: result.stdout,
    stderr: result.stderr,
  };
  if (result.error !== undefined || result.timedOut || result.outputLimitExceeded || result.aborted) {
    return {
      status: 'ERROR',
      findings: [],
      reason: result.error?.message
        ?? (result.timedOut
          ? `Command timed out after ${timeoutMs}ms`
          : result.outputLimitExceeded
            ? 'Command exceeded the bounded output limit'
            : 'Command was aborted'),
      exitCode: result.exitCode,
      ...output,
    };
  }
  if (result.exitCode === 0) return { status: 'PASS', findings: [], exitCode: 0, ...output };
  return {
    status: 'FAIL',
    findings: [commandFailureFinding(result.exitCode, result.stdout, result.stderr)],
    exitCode: result.exitCode,
    ...output,
  };
}
