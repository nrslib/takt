import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import CliReviewProvider, {
  assertRequiredSnapshots,
  createIsolatedWorkingDirectory,
  mergeCliReviewConfig,
  prepareWorkingDirectory,
  resolveTimeoutMs,
  rewriteWorkingDirectoryPaths,
  runProcess,
} from './cli-review.mjs';

const PROVIDERS_DIR = dirname(fileURLToPath(import.meta.url));
const EVAL_DIR = resolve(PROVIDERS_DIR, '..');

const PROCESS_TREE_SCRIPT = [
  'const { spawn } = require("node:child_process");',
  'const { writeFileSync } = require("node:fs");',
  'const grandchild = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });',
  'process.on("SIGTERM", () => {});',
  'writeFileSync(process.argv[1], JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));',
  'setInterval(() => {}, 1000);',
].join('\n');

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Condition was not met before the deadline');
    await delay(10);
  }
}

async function verifyTreeTermination(trigger) {
  const directory = mkdtempSync(join(tmpdir(), 'takt-cli-review-provider-'));
  const readyPath = join(directory, 'ready.json');
  const controller = new AbortController();
  const run = runProcess(process.execPath, ['-e', PROCESS_TREE_SCRIPT, readyPath], {
    cwd: directory,
    input: '',
    timeoutMs: trigger === 'timeout' ? 500 : 5_000,
    abortSignal: controller.signal,
  });
  let pids;

  try {
    await waitFor(() => existsSync(readyPath));
    pids = JSON.parse(readFileSync(readyPath, 'utf8'));
    if (trigger === 'abort') controller.abort();

    await assert.rejects(run, new RegExp(trigger === 'timeout' ? 'timed out' : 'was aborted'));
    assert.equal(isProcessRunning(pids.child), false);
    await waitFor(() => !isProcessRunning(pids.grandchild));
  } finally {
    controller.abort();
    await run.catch(() => undefined);
    for (const pid of Object.values(pids ?? {})) {
      if (isProcessRunning(pid)) process.kill(pid, 'SIGKILL');
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

test('timeout terminates the entire CLI process tree', {
  skip: process.platform === 'win32',
}, async () => {
  await verifyTreeTermination('timeout');
});

test('abort terminates the entire CLI process tree', {
  skip: process.platform === 'win32',
}, async () => {
  await verifyTreeTermination('abort');
});

test('zero and default timeout modes run non-inactivity shell wrappers without starting a watchdog', {
  skip: process.platform === 'win32',
}, () => {
  const directory = mkdtempSync(join(tmpdir(), 'takt-review-wrapper-'));
  const binDirectory = join(directory, 'bin');
  mkdirSync(binDirectory);
  const claudePath = join(binDirectory, 'claude');
  const codexPath = join(binDirectory, 'codex');
  const nodePath = join(binDirectory, 'node');
  const sleepPath = join(binDirectory, 'sleep');
  const watchdogMarker = join(directory, 'watchdog-started');
  writeFileSync(claudePath, [
    '#!/bin/sh',
    '/bin/sleep 0.05',
    "printf 'claude-ok\\n'",
  ].join('\n'));
  writeFileSync(codexPath, [
    '#!/bin/sh',
    "output=''",
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    '    -o) output="$2"; shift 2 ;;',
    '    *) shift ;;',
    '  esac',
    'done',
    '/bin/sleep 0.05',
    "printf 'codex-ok\\n' > \"$output\"",
  ].join('\n'));
  const watchdogSentinel = [
    '#!/bin/sh',
    'printf "started\\n" >> "$WATCHDOG_MARKER"',
    'exit 97',
  ].join('\n');
  writeFileSync(nodePath, watchdogSentinel);
  writeFileSync(sleepPath, watchdogSentinel);
  chmodSync(claudePath, 0o755);
  chmodSync(codexPath, 0o755);
  chmodSync(nodePath, 0o755);
  chmodSync(sleepPath, 0o755);

  try {
    for (const timeoutMode of ['default', 'explicit-zero']) {
      rmSync(watchdogMarker, { force: true });
      const env = {
        ...process.env,
        PATH: `${binDirectory}:${process.env.PATH ?? ''}`,
        WATCHDOG_MARKER: watchdogMarker,
      };
      if (timeoutMode === 'explicit-zero') {
        env.CLAUDE_CODER_TIMEOUT_SECONDS = '0';
        env.CLAUDE_REVIEW_TIMEOUT_SECONDS = '0';
        env.CLAUDE_JUDGE_TIMEOUT_SECONDS = '0';
        env.CODEX_JUDGE_TIMEOUT_SECONDS = '0';
      } else {
        delete env.CLAUDE_CODER_TIMEOUT_SECONDS;
        delete env.CLAUDE_REVIEW_TIMEOUT_SECONDS;
        delete env.CLAUDE_JUDGE_TIMEOUT_SECONDS;
        delete env.CODEX_JUDGE_TIMEOUT_SECONDS;
      }

      const claude = spawnSync('bash', [
        'providers/claude-review.sh',
        'fake-opus',
        'fixtures/review-adjudication',
        'prompt',
      ], { cwd: EVAL_DIR, env, encoding: 'utf8' });
      assert.equal(claude.status, 0, claude.stderr);
      assert.equal(claude.stdout, 'claude-ok\n');

      const claudeCoder = spawnSync('bash', [
        'providers/claude-coder.sh',
        'fake-opus',
        'fixtures/review-adjudication',
        'prompt',
      ], { cwd: EVAL_DIR, env, encoding: 'utf8' });
      assert.equal(claudeCoder.status, 0, claudeCoder.stderr);
      assert.equal(claudeCoder.stdout, 'claude-ok\n');

      const claudeJudge = spawnSync('bash', [
        'providers/claude-judge.sh',
        'fake-opus',
        'prompt',
      ], { cwd: EVAL_DIR, env, encoding: 'utf8' });
      assert.equal(claudeJudge.status, 0, claudeJudge.stderr);
      assert.equal(claudeJudge.stdout, 'claude-ok\n');

      const codexJudge = spawnSync('bash', [
        'providers/codex-judge.sh',
        'fake-sol',
        'max',
        'prompt',
      ], { cwd: EVAL_DIR, env, encoding: 'utf8' });
      assert.equal(codexJudge.status, 0, codexJudge.stderr);
      assert.equal(codexJudge.stdout, 'codex-ok\n');
      assert.equal(
        existsSync(watchdogMarker),
        false,
        `${timeoutMode} mode must not start a watchdog process`,
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('explicit Claude shell timeout terminates a TERM-resistant descendant', {
  skip: process.platform === 'win32',
  timeout: 25_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'takt-claude-wrapper-tree-'));
  const binDirectory = join(directory, 'bin');
  const pidPath = join(directory, 'grandchild.pid');
  mkdirSync(binDirectory);
  const claudePath = join(binDirectory, 'claude');
  writeFileSync(claudePath, [
    '#!/bin/bash',
    `"${process.execPath}" -e 'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' "$GRANDCHILD_PID_FILE" &`,
    'wait',
  ].join('\n'));
  chmodSync(claudePath, 0o755);
  let grandchildPid;

  try {
    const result = spawnSync('bash', [
      'providers/claude-review.sh',
      'fake-opus',
      'fixtures/review-adjudication',
      'prompt',
    ], {
      cwd: EVAL_DIR,
      env: {
        ...process.env,
        PATH: `${binDirectory}:${process.env.PATH ?? ''}`,
        GRANDCHILD_PID_FILE: pidPath,
        CLAUDE_REVIEW_TIMEOUT_SECONDS: '2',
      },
      encoding: 'utf8',
      timeout: 22_000,
    });
    assert.equal(result.status, 124, result.stderr);
    grandchildPid = Number(readFileSync(pidPath, 'utf8'));
    await waitFor(() => !isProcessRunning(grandchildPid));
  } finally {
    if (grandchildPid !== undefined && isProcessRunning(grandchildPid)) {
      process.kill(grandchildPid, 'SIGKILL');
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('runProcess allows completion when timeout is disabled', async () => {
  const output = await runProcess(process.execPath, ['-e', 'setTimeout(() => console.log("ok"), 25)'], {
    cwd: EVAL_DIR,
    input: '',
    timeoutMs: 0,
  });
  assert.equal(output, 'ok\n');
});

test('CLI review provider has no elapsed-time deadline unless explicitly configured', () => {
  assert.equal(resolveTimeoutMs({}), 0);
  assert.equal(resolveTimeoutMs({ timeout_ms: 0 }), 0);
  assert.equal(resolveTimeoutMs({ timeout_ms: 12_345 }), 12_345);
});

for (const [name, timeoutMs] of [
  ['negative value', -1],
  ['fractional value', 1.5],
  ['numeric string', '1000'],
  ['NaN', Number.NaN],
  ['infinity', Number.POSITIVE_INFINITY],
  ['timer overflow', 2_147_483_648],
]) {
  test(`CLI review provider rejects ${name} as timeout_ms`, () => {
    assert.throws(
      () => resolveTimeoutMs({ timeout_ms: timeoutMs }),
      /timeout_ms must be 0 \(disabled\) or an integer from 1 through 2147483647/,
    );
  });
}

test('isolated working directory copies only the provider fixture', () => {
  const outerDirectory = mkdtempSync(join(tmpdir(), 'takt-cli-review-source-'));
  const source = join(outerDirectory, 'fixture');
  const answerKey = join(outerDirectory, 'answer-key.txt');
  mkdirSync(source);
  writeFileSync(join(source, 'source.txt'), 'fixture');
  writeFileSync(answerKey, 'hidden');

  const isolated = prepareWorkingDirectory({
    working_dir: source,
    isolate_working_dir: true,
  });
  try {
    assert.equal(readFileSync(join(isolated.cwd, 'source.txt'), 'utf8'), 'fixture');
    assert.equal(existsSync(join(isolated.cwd, '..', 'answer-key.txt')), false);
    assert.equal(
      rewriteWorkingDirectoryPaths(
        `Read ${isolated.sourceDirectory}/source.txt`,
        isolated,
      ),
      `Read ${isolated.cwd}/source.txt`,
    );
  } finally {
    isolated.cleanup();
    rmSync(outerDirectory, { recursive: true, force: true });
  }
});

test('prompt config selects the source fixture without changing the provider base config', () => {
  const outerDirectory = mkdtempSync(join(tmpdir(), 'takt-cli-review-prompt-config-'));
  const baseDirectory = join(outerDirectory, 'base');
  const selectedDirectory = join(outerDirectory, 'selected');
  mkdirSync(baseDirectory);
  mkdirSync(selectedDirectory);
  writeFileSync(join(baseDirectory, 'base-only.txt'), 'base');
  writeFileSync(join(selectedDirectory, 'selected-only.txt'), 'selected');

  const providerConfig = {
    cli: 'codex',
    model: 'fake-luna',
    working_dir: baseDirectory,
    isolate_working_dir: true,
  };
  const config = mergeCliReviewConfig(providerConfig, {
    prompt: { config: { working_dir: selectedDirectory } },
  });
  const isolated = prepareWorkingDirectory(config);

  try {
    assert.equal(readFileSync(join(isolated.cwd, 'selected-only.txt'), 'utf8'), 'selected');
    assert.equal(existsSync(join(isolated.cwd, 'base-only.txt')), false);
    assert.equal(providerConfig.working_dir, baseDirectory);
    assert.equal(config.model, 'fake-luna');
  } finally {
    isolated.cleanup();
    rmSync(outerDirectory, { recursive: true, force: true });
  }
});

test('provider call uses the prompt-selected fixture through the normal CLI path', async () => {
  const outerDirectory = mkdtempSync(join(tmpdir(), 'takt-cli-review-provider-config-'));
  const baseDirectory = join(outerDirectory, 'base');
  const selectedDirectory = join(outerDirectory, 'selected');
  const binDirectory = join(outerDirectory, 'bin');
  const claudePath = join(binDirectory, 'claude');
  mkdirSync(baseDirectory);
  mkdirSync(selectedDirectory);
  mkdirSync(binDirectory);
  writeFileSync(join(baseDirectory, 'which-fixture.txt'), 'base');
  writeFileSync(join(selectedDirectory, 'which-fixture.txt'), 'selected');
  writeFileSync(claudePath, [
    '#!/bin/sh',
    'cat which-fixture.txt',
  ].join('\n'));
  chmodSync(claudePath, 0o755);

  const provider = new CliReviewProvider({
    config: {
      cli: 'claude',
      model: 'fake-opus',
      working_dir: baseDirectory,
      isolate_working_dir: true,
    },
  });
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDirectory}:${previousPath ?? ''}`;
  try {
    const result = await provider.callApi('prompt', {
      prompt: { config: { working_dir: selectedDirectory } },
    });
    assert.equal(result.output, 'selected');
    assert.equal(result.metadata.fixture.source_directory, selectedDirectory);
    assert.equal(existsSync(result.metadata.fixture.working_directory), false);

    writeFileSync(claudePath, '#!/bin/sh\nexit 9\n');
    const failed = await provider.callApi('prompt', {
      prompt: { config: { working_dir: selectedDirectory } },
    });
    assert.ok(failed.error);
    assert.equal(failed.metadata.fixture.source_directory, selectedDirectory);
    assert.equal(existsSync(failed.metadata.fixture.working_directory), false);
  } finally {
    process.env.PATH = previousPath;
    rmSync(outerDirectory, { recursive: true, force: true });
  }
});

test('provider call fails when a required snapshot disappears after preparation', async () => {
  const outerDirectory = mkdtempSync(join(tmpdir(), 'takt-cli-review-required-snapshot-'));
  const sourceDirectory = join(outerDirectory, 'fixture');
  const snapshotDirectory = join(sourceDirectory, '.takt', 'eval-snapshots');
  const snapshot = '.takt/eval-snapshots/frontend-review-policies.md';
  mkdirSync(snapshotDirectory, { recursive: true });
  writeFileSync(join(snapshotDirectory, 'frontend-review-policies.md'), '# policies\n');

  const initialPreparation = prepareWorkingDirectory({
    working_dir: sourceDirectory,
    isolate_working_dir: true,
    required_snapshots: [snapshot],
  });
  initialPreparation.cleanup();
  rmSync(join(sourceDirectory, '.takt', 'eval-snapshots', 'frontend-review-policies.md'), { force: true });

  const provider = new CliReviewProvider({
    config: {
      cli: 'claude',
      model: 'fake-opus',
      working_dir: sourceDirectory,
      isolate_working_dir: true,
    },
  });
  try {
    const result = await provider.callApi('prompt', {
      prompt: { config: { working_dir: sourceDirectory, required_snapshots: [snapshot] } },
    });
    assert.match(result.error, /Required snapshot .*frontend-review-policies\.md.*missing/);
  } finally {
    rmSync(outerDirectory, { recursive: true, force: true });
  }
});

test('case working directory cannot silently fall back to a suite fixture', async () => {
  const provider = new CliReviewProvider({ config: {
    cli: 'codex', model: 'gpt-6-sol', working_dir: 'fixtures/review-adjudication',
  } });
  for (const working_dir of [undefined, null, '', '   ', 42]) {
    const result = await provider.callApi('prompt', { prompt: { config: { working_dir } } });
    assert.ok(result.error);
    assert.equal(result.output, undefined);
    assert.equal(result.metadata, undefined);
  }
  const caseProvider = new CliReviewProvider({ config: { cli: 'codex', model: 'gpt-6-sol' } });
  const missing = await caseProvider.callApi('prompt', { prompt: { label: 'missing-case-config' } });
  assert.ok(missing.error);
  assert.equal(missing.output, undefined);
  const empty = await caseProvider.callApi('prompt', { prompt: { config: {} } });
  assert.ok(empty.error);
  assert.equal(empty.output, undefined);
});

test('required snapshots reject paths outside the source directory and non-files', {
  skip: process.platform === 'win32',
}, () => {
  const outerDirectory = mkdtempSync(join(tmpdir(), 'takt-cli-review-snapshot-boundary-'));
  const sourceDirectory = join(outerDirectory, 'fixture');
  const outsidePath = join(outerDirectory, 'outside.md');
  const directoryPath = join(sourceDirectory, 'directory.md');
  const externalLinkPath = join(sourceDirectory, 'external-link.md');
  const internalTargetPath = join(sourceDirectory, 'internal-target.md');
  const internalLinkPath = join(sourceDirectory, 'internal-link.md');
  mkdirSync(sourceDirectory);
  writeFileSync(outsidePath, '# outside\n');
  mkdirSync(directoryPath);
  writeFileSync(internalTargetPath, '# internal\n');
  symlinkSync(outsidePath, externalLinkPath);
  symlinkSync(internalTargetPath, internalLinkPath);

  try {
    for (const snapshot of [
      outsidePath,
      '../outside.md',
      'directory.md',
      'external-link.md',
      'internal-link.md',
    ]) {
      assert.throws(
        () => assertRequiredSnapshots(sourceDirectory, [snapshot]),
        /must be a regular file inside/,
      );
    }
  } finally {
    rmSync(outerDirectory, { recursive: true, force: true });
  }
});

test('isolated working directory is removed when copying fails', () => {
  let copiedDestination;
  assert.throws(
    () => createIsolatedWorkingDirectory('/missing', (_source, destination) => {
      copiedDestination = destination;
      throw new Error('copy failed');
    }),
    /copy failed/,
  );
  assert.equal(existsSync(join(copiedDestination, '..')), false);
});

test('invalid provider timeout returns an error without creating an isolated fixture', async () => {
  const prefix = 'takt-prompt-eval-fixture-';
  const before = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith(prefix)));
  const provider = new CliReviewProvider({
    config: {
      cli: 'claude',
      model: 'fake-opus',
      working_dir: 'fixtures/review-adjudication',
      isolate_working_dir: true,
      timeout_ms: -1,
    },
  });

  const result = await provider.callApi('prompt');
  const leaked = readdirSync(tmpdir()).filter((name) => name.startsWith(prefix) && !before.has(name));

  assert.match(result.error, /timeout_ms must be 0/);
  assert.deepEqual(leaked, []);
});

test('Codex saves JSONL events on initial and resume calls while returning final text', async () => {
  const { createCliReviewSession } = await import('./cli-review.mjs');
  const invocations = [];
  const recorded = [];
  const session = createCliReviewSession({ cli: 'codex', model: 'offline', reasoning_effort: 'low' }, {
    cwd: '/tmp', onEvent: (event) => recorded.push(event),
    processRunner: async (cli, args) => {
      invocations.push({ cli, args });
      writeFileSync(args[args.indexOf('-o') + 1], `answer-${invocations.length}`);
      return [
        { type: 'thread.started', thread_id: 'same-thread' },
        { type: 'item.completed', item: { id: 'command', type: 'command_execution', command: 'head -n 2 record', aggregated_output: 'two lines' } },
        { type: 'turn.completed' },
      ].map((event) => JSON.stringify(event)).join('\n');
    },
  });
  assert.equal(await session.run('phase 1'), 'answer-1');
  assert.equal(await session.run('phase 2'), 'answer-2');
  assert.equal(recorded.length, 6);
  for (const { cli, args } of invocations) {
    assert.equal(cli, 'codex');
    assert.ok(args.includes('--json'));
  }
  assert.deepEqual(invocations[1].args.slice(0, 3), ['exec', 'resume', 'same-thread']);
  assert.ok(invocations[1].args.includes('sandbox_mode="read-only"'));
});

test('Claude preserves text output on initial and resume calls without event capture', async () => {
  const { createCliReviewSession } = await import('./cli-review.mjs');
  const invocations = [];
  const outputs = ['[]\n', '{"type":"result","result":"literal"}\n'];
  const session = createCliReviewSession({ cli: 'claude', model: 'opus' }, {
    cwd: '/tmp',
    processRunner: async (cli, args) => {
      invocations.push({ cli, args });
      return outputs[invocations.length - 1];
    },
  });
  assert.equal(await session.run('phase 1'), outputs[0]);
  assert.equal(await session.run('phase 2'), outputs[1]);
  for (const { cli, args } of invocations) {
    assert.equal(cli, 'claude');
    assert.equal(args.includes('--output-format'), false);
    assert.equal(args.includes('--verbose'), false);
    assert.equal(args[args.indexOf('--allowed-tools') + 1], 'Read,Glob,Grep');
  }
  const sessionId = invocations[0].args[invocations[0].args.indexOf('--session-id') + 1];
  assert.equal(invocations[1].args[invocations[1].args.indexOf('--resume') + 1], sessionId);
});

test('Claude saves stream-json events on initial and resume calls while returning final text', async () => {
  const { createCliReviewSession } = await import('./cli-review.mjs');
  const invocations = [];
  const recorded = [];
  const session = createCliReviewSession({ cli: 'claude', model: 'opus' }, {
    cwd: '/tmp', onEvent: (event) => recorded.push(event),
    processRunner: async (cli, args) => {
      invocations.push({ cli, args });
      return [
        { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', id: 'read', input: { limit: 2 } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'two lines' }] } },
        { type: 'result', subtype: 'success', result: `answer-${invocations.length}` },
      ].map((event) => JSON.stringify(event)).join('\n');
    },
  });
  assert.equal(await session.run('phase 1'), 'answer-1');
  assert.equal(await session.run('phase 2'), 'answer-2');
  assert.equal(recorded.length, 6);
  for (const { cli, args } of invocations) {
    assert.equal(cli, 'claude');
    assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
    assert.ok(args.includes('--verbose'));
    assert.equal(args[args.indexOf('--allowed-tools') + 1], 'Read,Glob,Grep');
  }
  const sessionId = invocations[0].args[invocations[0].args.indexOf('--session-id') + 1];
  assert.equal(invocations[1].args[invocations[1].args.indexOf('--resume') + 1], sessionId);
});

test('Claude event capture rejects missing, invalid and failed stream results', async () => {
  const { createCliReviewSession } = await import('./cli-review.mjs');
  for (const output of [
    '[]\n',
    '{"type":"result","result":null}\n',
    '{"type":"result","result":"failed","is_error":true}\n',
  ]) {
    const session = createCliReviewSession({ cli: 'claude', model: 'opus' }, {
      cwd: '/tmp', onEvent: () => {}, processRunner: async () => output,
    });
    await assert.rejects(session.run('phase 2'));
  }
});

test('eval sandbox override reaches initial and resumed Codex CLI without changing its default', async () => {
  const { createCliReviewSession } = await import('./cli-review.mjs');
  const invocations = [];
  const session = createCliReviewSession({ cli: 'codex', model: 'offline', reasoning_effort: 'medium' }, {
    cwd: '/tmp', sandboxMode: 'workspace-write', onInvocation: (value) => invocations.push(value),
    processRunner: async (_cli, args) => {
      writeFileSync(args[args.indexOf('-o') + 1], 'answer');
      return '{"type":"thread.started","thread_id":"offline"}\n';
    },
  });
  await session.run('first');
  await session.run('second');
  assert.equal(invocations[0].args[invocations[0].args.indexOf('-s') + 1], 'workspace-write');
  assert.ok(invocations[1].args.includes('sandbox_mode="workspace-write"'));
});

for (const cli of ['claude', 'codex']) {
  test(`${cli} preserves failed process events and stdout for adjudicator audit`, async () => {
    const { createCliReviewSession } = await import('./cli-review.mjs');
    const events = [];
    const outputs = [];
    const raw = '{"type":"error","message":"partial"}\n';
    const session = createCliReviewSession({ cli, model: 'offline', reasoning_effort: 'low' }, {
      cwd: '/tmp', onEvent: (event) => events.push(event), onOutput: (output) => outputs.push(output),
      processRunner: async () => { throw Object.assign(new Error('timeout'), { stdout: raw, stderr: 'diagnostic' }); },
    });
    await assert.rejects(session.run('prompt'), /timeout/);
    assert.deepEqual(events, [{ type: 'error', message: 'partial' }]);
    assert.deepEqual(outputs, [{ stdout: raw, stderr: 'diagnostic' }]);
  });
}

test('runProcess preserves partial stdout when a CLI exits unsuccessfully', async () => {
  await assert.rejects(runProcess(process.execPath, ['-e', 'console.log("partial"); process.exitCode = 7'], {
    cwd: EVAL_DIR, input: '', timeoutMs: 0,
  }), (error) => error.stdout === 'partial\n' && error.message.includes('code 7'));
});

test('runProcess preserves partial event stdout on timeout', { timeout: 10000 }, async () => {
  await assert.rejects(runProcess(process.execPath, ['-e', 'console.log(JSON.stringify({ type: "turn.started" })); setInterval(() => {}, 1000)'], {
    cwd: EVAL_DIR, input: '', timeoutMs: 2000,
  }), (error) => error.message.includes('timed out') && JSON.parse(error.stdout).type === 'turn.started');
});

test('runProcess terminates a process that exceeds the combined output byte limit', { timeout: 10000 }, async () => {
  await assert.rejects(runProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(40)); process.stderr.write("y".repeat(40)); setInterval(() => {}, 1000)'], {
    cwd: EVAL_DIR, input: '', timeoutMs: 5000, maxOutputBytes: 64,
  }), (error) => error.message.includes('output exceeded 64 bytes')
    && Buffer.byteLength(error.stdout) + Buffer.byteLength(error.stderr) === 64);
});
