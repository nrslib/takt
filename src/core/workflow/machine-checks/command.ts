import { statSync } from 'node:fs';
import type { MachineCheckExecutor, MachineCheckFinding } from '../../models/machine-check-types.js';
import { DEFAULT_COMMAND_GATE_TIMEOUT_MS } from '../../models/quality-gate-defaults.js';
import { pickCommandGateNestedObservabilityEnv } from '../../../shared/telemetry/index.js';
import { buildCommandEnv, runBoundedCommand } from '../../../shared/utils/bounded-command-runner.js';
import { truncateUtf8 } from '../../../shared/utils/utf8.js';
import { executionEnvironment, withRefreshedExecutionEnvironment } from '../../../shared/utils/execution-env.js';
import { getExecutionSecrets, redactExecutionSecrets } from '../../../shared/utils/execution-secrets.js';
import { resolveGateCwd } from '../quality-gates/commandGateCwd.js';
import { resolveMachineCheckExecutable } from './executable.js';

export interface MachineCheckExecutionResult {
  readonly status: 'PASS' | 'FAIL' | 'NOT_APPLICABLE' | 'ERROR';
  readonly findings: readonly MachineCheckFinding[];
  readonly reason?: string;
  readonly exitCode?: number | null;
  readonly cwd: string;
  readonly stdout?: string;
  readonly stderr?: string;
}

function commandExitMessage(exitCode: number, stdout: string, stderr: string): string {
  const output = truncateUtf8([stdout.trim(), stderr.trim()].filter((value) => value.length > 0).join('\n'), 8192).value;
  return [`Command exited with code ${exitCode}.`, output].filter((value) => value.length > 0).join('\n');
}

interface ParsedCommand {
  readonly executable: string;
  readonly args: string[];
}

function parseCommand(command: string): ParsedCommand {
  const tokens: string[] = [];
  const windows = process.platform === 'win32';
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
    if (windows && character === '\\') {
      let end = index + 1;
      while (command[end] === '\\') end++;
      const next = command[end];
      if (next === '"' || (quote === undefined && next === "'")) {
        const count = end - index;
        token += '\\'.repeat(Math.floor(count / 2));
        if (count % 2 === 1) {
          token += next;
          end++;
        }
      } else {
        token += command.slice(index, end);
      }
      tokenStarted = true;
      index = end - 1;
      continue;
    }
    if (quote === '"') {
      if (character === '"') {
        quote = undefined;
      } else if (character === '\\' && (command[index + 1] === '"' || command[index + 1] === '\\')) {
        token += command[++index];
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
      const escaped = command[index + 1];
      if (escaped !== undefined && (/\s/.test(escaped) || escaped === '\\' || escaped === '"' || escaped === "'")) {
        token += escaped;
        index++;
      } else {
        token += character;
      }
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

interface CommandMachineCheckInput {
  readonly executor: Extract<MachineCheckExecutor, { type: 'command' }>;
  readonly repositoryRoot: string;
  readonly projectRoot: string;
  readonly inputPath: string;
  readonly bundledScript?: boolean;
  readonly quintTracePath?: string;
  readonly childProcessEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export async function runCommandMachineCheck(input: CommandMachineCheckInput): Promise<MachineCheckExecutionResult> {
  input.signal?.throwIfAborted();
  return withRefreshedExecutionEnvironment(() => executeCommandMachineCheck(input), input.signal);
}

async function executeCommandMachineCheck(input: CommandMachineCheckInput): Promise<MachineCheckExecutionResult> {
  input.signal?.throwIfAborted();
  const cwd = resolveGateCwd(input.projectRoot, input.executor.cwd);
  const env = executionEnvironment({
    ...buildCommandEnv(process.env),
    ...pickCommandGateNestedObservabilityEnv(input.childProcessEnv),
    TAKT_MACHINE_CHECK_INPUT: input.inputPath,
    ...(input.quintTracePath === undefined ? {} : { TAKT_MACHINE_CHECK_QUINT_TRACE: input.quintTracePath }),
    TAKT_MACHINE_CHECK_REPOSITORY_ROOT: input.repositoryRoot,
  });
  const secrets = getExecutionSecrets();
  const redact = (text: string): string => redactExecutionSecrets(text, secrets);
  let command: ParsedCommand;
  let executablePath: string;
  try {
    command = input.executor.script === undefined
      ? parseCommand(input.executor.command)
      : { executable: input.executor.command, args: [input.executor.script] };
    executablePath = resolveMachineCheckExecutable(command.executable, input.projectRoot, cwd, env);
    if (!statSync(cwd).isDirectory()) throw new Error(`Machine check cwd is not a directory: ${cwd}`);
  } catch (error) {
    return {
      status: 'ERROR',
      findings: [],
      reason: redact(`Machine check command cannot start: ${error instanceof Error ? error.message : String(error)}`),
      cwd,
    };
  }
  const timeoutMs = input.executor.timeoutMs ?? DEFAULT_COMMAND_GATE_TIMEOUT_MS;
  const result = await runBoundedCommand({
    command: executablePath,
    args: command.args,
    argv0: command.executable,
    cwd,
    timeoutMs,
    env,
    signal: input.signal,
  });
  input.signal?.throwIfAborted();
  const output = {
    cwd,
    stdout: redact(result.stdout),
    stderr: redact(result.stderr),
  };
  if (result.error !== undefined || result.timedOut || result.outputLimitExceeded || result.aborted) {
    return {
      status: 'ERROR',
      findings: [],
      reason: redact(result.error?.message
        ?? (result.timedOut
          ? `Command timed out after ${timeoutMs}ms`
          : result.outputLimitExceeded
            ? 'Command exceeded the bounded output limit'
            : 'Command was aborted')),
      exitCode: result.exitCode,
      ...output,
    };
  }
  if (result.signal !== undefined) {
    return {
      status: 'ERROR',
      findings: [],
      reason: `Command terminated by signal ${result.signal}`,
      exitCode: result.exitCode,
      ...output,
    };
  }
  if (result.exitCode === null) {
    return {
      status: 'ERROR',
      findings: [],
      reason: 'Command exited without an exit code or signal',
      exitCode: null,
      ...output,
    };
  }
  if (result.exitCode === 0) return { status: 'PASS', findings: [], exitCode: 0, ...output };
  const message = commandExitMessage(result.exitCode, output.stdout, output.stderr);
  if (input.bundledScript === true && result.exitCode !== 1) {
    return { status: 'ERROR', findings: [], reason: message, exitCode: result.exitCode, ...output };
  }
  return {
    status: 'FAIL',
    findings: [{ message }],
    exitCode: result.exitCode,
    ...output,
  };
}
