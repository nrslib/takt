import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnManagedProcess } from '../../dist/shared/utils/spawn.js';
import { buildCodexSkillConfig } from '../../dist/infra/codex/skill-config.js';

import { currentExecutionRecord, recordProviderCalls } from './execution-record.mjs';

const evalDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function createIsolatedWorkingDirectory(sourceDirectory, copyDirectory = cpSync) {
  const isolatedRoot = mkdtempSync(join(tmpdir(), 'takt-prompt-eval-fixture-'));
  const cwd = join(isolatedRoot, 'project');
  try {
    copyDirectory(sourceDirectory, cwd, { recursive: true });
    return {
      cwd: realpathSync(cwd),
      cleanup: () => rmSync(isolatedRoot, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(isolatedRoot, { recursive: true, force: true });
    throw error;
  }
}

export function assertRequiredSnapshots(sourceDirectory, requiredSnapshots = []) {
  if (!Array.isArray(requiredSnapshots)) {
    throw new Error('required_snapshots must be an array of relative paths');
  }
  if (requiredSnapshots.length === 0) return;

  const sourceRealPath = realpathSync(sourceDirectory);
  const isOutside = (root, candidate) => {
    const candidateRelativePath = relative(root, candidate);
    return candidateRelativePath === '..'
      || candidateRelativePath.startsWith(`..${sep}`)
      || isAbsolute(candidateRelativePath);
  };

  for (const snapshot of requiredSnapshots) {
    if (typeof snapshot !== 'string' || snapshot.length === 0) {
      throw new Error('required_snapshots must contain non-empty paths');
    }
    const snapshotPath = resolve(sourceDirectory, snapshot);
    if (isAbsolute(snapshot) || isOutside(sourceDirectory, snapshotPath)) {
      throw new Error(`Required snapshot "${snapshot}" must be a regular file inside ${sourceDirectory}`);
    }

    let snapshotRealPath;
    try {
      snapshotRealPath = realpathSync(snapshotPath);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        throw new Error(`Required snapshot "${snapshot}" missing in ${sourceDirectory}`);
      }
      throw error;
    }
    if (isOutside(sourceRealPath, snapshotRealPath) || !lstatSync(snapshotPath).isFile()) {
      throw new Error(`Required snapshot "${snapshot}" must be a regular file inside ${sourceDirectory}`);
    }
  }
}

export function resolveSourceDirectory(config) {
  return resolve(evalDirectory, config.working_dir);
}

export function prepareWorkingDirectory(config) {
  const sourceDirectory = resolveSourceDirectory(config);
  assertRequiredSnapshots(sourceDirectory, config.required_snapshots);
  if (!config.isolate_working_dir) {
    return { sourceDirectory, cwd: sourceDirectory, cleanup: () => undefined };
  }

  const temporary = createIsolatedWorkingDirectory(sourceDirectory);
  const isolated = currentExecutionRecord()?.preserveProject(temporary) ?? temporary;
  try {
    assertRequiredSnapshots(isolated.cwd, config.required_snapshots);
  } catch (error) {
    isolated.cleanup();
    throw error;
  }
  return {
    sourceDirectory,
    ...isolated,
  };
}

export function mergeCliReviewConfig(providerConfig, context) {
  const promptConfig = context?.prompt?.config;
  const config = { ...providerConfig, ...promptConfig };
  const workingDir = promptConfig !== undefined && Object.hasOwn(promptConfig, 'working_dir')
    ? promptConfig.working_dir : providerConfig.working_dir;
  if (typeof workingDir !== 'string' || workingDir.trim().length === 0) {
    throw new Error('CLI review requires an explicit working_dir for the selected fixture');
  }
  return { ...config, working_dir: workingDir };
}

function fixtureMetadata({ sourceDirectory, cwd }, context) {
  const files = ['app.mjs', 'app.test.mjs'];
  return {
    fixture: {
      prompt_label: context?.prompt?.label,
      source_directory: sourceDirectory,
      working_directory: realpathSync(cwd),
      sha256: Object.fromEntries(files.map((file) => {
        const path = join(cwd, file);
        return [file, existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null];
      })),
    },
  };
}

export function rewriteWorkingDirectoryPaths(prompt, workingDirectory) {
  if (workingDirectory.sourceDirectory === workingDirectory.cwd) return prompt;
  return prompt.replaceAll(workingDirectory.sourceDirectory, workingDirectory.cwd);
}

export function resolveTimeoutMs(config) {
  const timeoutMs = config.timeout_ms;
  if (timeoutMs === undefined || timeoutMs === 0) return 0;
  if (
    typeof timeoutMs !== 'number'
    || !Number.isInteger(timeoutMs)
    || timeoutMs < 1
    || timeoutMs > 2_147_483_647
  ) {
    throw new Error('timeout_ms must be 0 (disabled) or an integer from 1 through 2147483647');
  }
  return timeoutMs;
}

export async function runProcess(command, args, { cwd, env, input, timeoutMs, abortSignal, maxOutputBytes }) {
  if (abortSignal?.aborted) {
    throw new Error(`${command} was aborted before it started`);
  }

  const record = currentExecutionRecord()?.beginProcess({ command, args, cwd, timeoutMs });
  const controller = new AbortController();
  const managed = spawnManagedProcess(
    command,
    args,
    { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
    controller.signal,
  );
  const { child } = managed;
  let exit;
  child.once('exit', (code, signal) => { exit = { code, signal }; });
  let failureMessage;
  const stdout = [];
  const stderr = [];
  let timedOut = false;
  let aborted = false;
  let outputLimitExceeded = false;
  let outputBytes = 0;
  let inputError;
  let terminationSignal;

  const stop = (reason) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  const abort = () => {
    aborted = true;
    stop(new Error(`${command} was aborted`));
  };
  const onSignal = (signal) => {
    terminationSignal ??= signal;
    aborted = true;
    stop(new Error(`${command} interrupted by ${signal}`));
  };
  const onInt = () => onSignal('SIGINT');
  const onTerm = () => onSignal('SIGTERM');
  if (record) {
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
  }
  const timer = timeoutMs > 0
    ? setTimeout(() => {
      timedOut = true;
      stop(new Error(`${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs)
    : undefined;
  abortSignal?.addEventListener('abort', abort, { once: true });

  const capture = (stream, chunks, chunk) => {
    record?.chunk(stream, chunk);
    if (outputLimitExceeded) return;
    if (maxOutputBytes === undefined) {
      chunks.push(chunk);
      return;
    }
    const remaining = maxOutputBytes - outputBytes;
    const retained = chunk.subarray(0, Math.max(0, remaining));
    if (retained.length > 0) {
      chunks.push(retained);
      outputBytes += retained.length;
    }
    if (chunk.length > remaining) {
      outputLimitExceeded = true;
      stop(new Error(`${command} output exceeded ${maxOutputBytes} bytes`));
    }
  };

  child.stdout.on('data', (chunk) => { capture('stdout', stdout, chunk); });
  child.stderr.on('data', (chunk) => { capture('stderr', stderr, chunk); });
  child.stdin.on('error', (error) => {
    inputError = error;
    stop(error);
  });

  try {
    child.stdin.end(input);
    exit = await managed.wait();
    const { code, signal } = exit;
    const output = Buffer.concat(stdout).toString('utf8');
    const errorOutput = Buffer.concat(stderr).toString('utf8');
    if (inputError !== undefined) throw inputError;
    if (aborted) throw new Error(`${command} was aborted`);
    if (outputLimitExceeded) throw new Error(`${command} output exceeded ${maxOutputBytes} bytes`);
    if (timedOut) throw new Error(`${command} timed out after ${timeoutMs}ms: ${errorOutput}`);
    if (code !== 0) {
      const diagnosticOutput = errorOutput.length > 0 ? errorOutput : output;
      throw new Error(
        `${command} exited with code ${code}${signal ? ` after signal ${signal}` : ''}: ${diagnosticOutput}`,
      );
    }
    return output;
  } catch (error) {
    let failure = error;
    if (inputError !== undefined) failure = inputError;
    else if (aborted) failure = new Error(`${command} was aborted`);
    else if (outputLimitExceeded) failure = new Error(`${command} output exceeded ${maxOutputBytes} bytes`);
    else if (timedOut) failure = new Error(`${command} timed out after ${timeoutMs}ms: ${Buffer.concat(stderr).toString('utf8')}`);
    failureMessage = failure.message;
    failure.stdout = Buffer.concat(stdout).toString('utf8');
    failure.stderr = Buffer.concat(stderr).toString('utf8');
    throw failure;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    abortSignal?.removeEventListener('abort', abort);
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    record?.finish({ code: exit?.code ?? null, signal: exit?.signal ?? null, timedOut, aborted, abortReason: terminationSignal ?? (aborted ? String(abortSignal?.reason) : null), error: failureMessage ?? null });
  }
}

export async function runCliReview(config, prompt, { cwd, abortSignal }) {
  const session = createCliReviewSession(config, { cwd, abortSignal });
  return session.run(prompt);
}

export function codexSkillOverrides(config, cwd, env = process.env) {
  if (!config.disable_inherited_skills) return [];
  const skills = buildCodexSkillConfig({ cwd, env, inheritance: { repo: false, user: false } })?.skills?.config;
  if (skills === undefined) return [];
  const entries = skills.map(({ path, enabled }) => `{ path = ${JSON.stringify(path)}, enabled = ${enabled} }`);
  return ['-c', `skills.config=[${entries.join(', ')}]`];
}

function readCodexSessionId(output) {
  for (const line of output.split(/\r?\n/)) {
    if (line.length === 0) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
        return event.thread_id;
      }
    } catch {
      // Codex JSONL may be accompanied by non-JSON diagnostics.
    }
  }
  throw new Error('Codex did not report a session ID');
}

function cliEvents(output, onEvent) {
  const events = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    events.push(event);
    onEvent?.(event);
  }
  return events;
}

export function createCliReviewSession(config, {
  cwd, abortSignal, onEvent, onInvocation, onOutput,
  sandboxMode = 'read-only', allowedTools = ['Read', 'Glob', 'Grep'], processRunner = runProcess,
}) {
  const timeoutMs = resolveTimeoutMs(config);
  const captureEvents = onEvent !== undefined || currentExecutionRecord() !== undefined;
  if (!['read-only', 'workspace-write'].includes(sandboxMode)) throw new Error(`Unsupported eval sandbox: ${sandboxMode}`);
  const run = async (command, args, prompt) => {
    onInvocation?.({ command, args, cwd });
    let output;
    try {
      output = await processRunner(command, args, { cwd, input: prompt, timeoutMs, abortSignal });
    } catch (error) {
      output = error.stdout ?? '';
      onOutput?.({ stdout: output, stderr: error.stderr ?? '' });
      cliEvents(output, onEvent);
      throw error;
    }
    onOutput?.({ stdout: output, stderr: '' });
    return output;
  };
  if (config.cli === 'claude') {
    const sessionId = randomUUID();
    let started = false;
    return {
      run: async (prompt) => {
        const args = [
          '-p',
          '--model', config.model,
          ...(captureEvents ? ['--output-format', 'stream-json', '--verbose'] : []),
          '--allowed-tools', allowedTools.join(','),
          '--permission-mode', 'dontAsk',
          '--setting-sources=project',
          ...(started ? ['--resume', sessionId] : ['--session-id', sessionId]),
        ];
        const output = await run('claude', args, prompt);
        started = true;
        if (!captureEvents) return output;
        const events = cliEvents(output, onEvent);
        const result = events.findLast((event) => event.type === 'result');
        if (result === undefined || typeof result.result !== 'string' || result.is_error) {
          throw new Error('Claude did not return a successful stream-json result');
        }
        return result.result;
      },
    };
  }

  if (config.cli === 'codex') {
    const skillOverrides = codexSkillOverrides(config, cwd);
    let sessionId;
    return {
      run: async (prompt) => {
        const tempDirectory = mkdtempSync(join(tmpdir(), 'takt-prompt-eval-'));
        const outputPath = join(tempDirectory, 'output');
        try {
          const firstRun = sessionId === undefined;
          const args = firstRun
            ? [
              'exec',
              '-m', config.model,
              '-s', sandboxMode,
              '--skip-git-repo-check',
              '-c', `model_reasoning_effort=${config.reasoning_effort}`,
              ...skillOverrides,
              '--json',
              '-o', outputPath,
              '-',
            ]
            : [
              'exec', 'resume', sessionId,
              '--json',
              '-c', `sandbox_mode=${JSON.stringify(sandboxMode)}`,
              '-m', config.model,
              '--skip-git-repo-check',
              '-c', `model_reasoning_effort=${config.reasoning_effort}`,
              ...skillOverrides,
              '-o', outputPath,
              '-',
            ];
          const processOutput = await run('codex', args, prompt);
          cliEvents(processOutput, onEvent);
          if (firstRun) sessionId = readCodexSessionId(processOutput);
          return readFileSync(outputPath, 'utf8');
        } finally {
          rmSync(tempDirectory, { recursive: true, force: true });
        }
      },
    };
  }

  throw new Error(`Unsupported CLI provider: ${config.cli}`);
}

export default class CliReviewProvider {
  constructor(options = {}) {
    this.config = options.config ?? {};
    this.callApi = recordProviderCalls(this, this.callApi);
  }

  id() {
    return `cli-review:${this.config.cli}:${this.config.model}`;
  }

  async callApi(prompt, context, options = {}) {
    let workingDirectory;
    let metadata;

    try {
      const config = mergeCliReviewConfig(this.config, context);
      workingDirectory = prepareWorkingDirectory(config);
      metadata = fixtureMetadata(workingDirectory, context);
      const { cwd } = workingDirectory;
      const isolatedPrompt = rewriteWorkingDirectoryPaths(prompt, workingDirectory);
      const output = await runCliReview(config, isolatedPrompt, {
        cwd,
        abortSignal: options.abortSignal,
      });
      return { output, metadata };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error), metadata };
    } finally {
      workingDirectory?.cleanup();
    }
  }
}
