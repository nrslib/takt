import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { error, info, warn, success } from '../shared/ui/index.js';
import { TaskPrefixWriter } from '../shared/ui/TaskPrefixWriter.js';
import { createOutputFns } from '../features/tasks/execute/outputFns.js';
import { reportWorkflowFailure } from '../features/tasks/execute/workflowExecutionReporting.js';
import { listTasksNonInteractive } from '../features/tasks/list/listNonInteractive.js';
import { createUsageEventLogger } from '../core/logging/usageEventLogger.js';
import { sendSlackNotificationWithStatus } from '../shared/utils/slackWebhook.js';
import { MAX_TERMINAL_OUTPUT_BYTES } from '../shared/utils/text.js';
import type { SessionLog } from '../shared/utils/index.js';

const runningVersion = (JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string }).version;
const note = `[takt ${runningVersion}]`;

function consoleLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => stripVTControlCharacters(call.map(String).join(' ')));
}

function stderrText(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((call) => String(call[0])).join('');
}

function sessionLog(): SessionLog {
  return {
    task: 'task', projectDir: '/project', workflowName: 'default', iterations: 1,
    startTime: '2026-01-01T00:00:00.000Z', status: 'running', history: [],
  };
}

describe('the running takt version on user-facing errors', () => {
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ends a one-line error with the running version after a space', () => {
    error('Workflow "x" not found');

    expect(consoleLines(log)).toEqual([`[ERROR] Workflow "x" not found ${note}`]);
  });

  it('puts the running version on its own last line after a multi-line error', () => {
    error('Configuration error:\n  language: expected string');

    expect(consoleLines(log)).toEqual([`[ERROR] Configuration error:\n  language: expected string\n${note}`]);
  });

  it('leaves info, warn, and success output without the version', () => {
    info('Session log: /tmp/x');
    warn('Retrying');
    success('Done');

    expect(consoleLines(log).join('\n')).not.toContain('[takt ');
  });

  it('ends a parallel task error line with the running version', () => {
    const written: string[] = [];
    const writer = new TaskPrefixWriter({ taskName: 'task', colorIndex: 0, writeFn: (text) => written.push(text) });

    createOutputFns(writer).error('Step failed');

    expect(stripVTControlCharacters(written.join(''))).toBe(`[task] [ERROR] Step failed ${note}\n`);
  });

  it('keeps nothing on silent output', () => {
    createOutputFns(undefined, 'silent').error('Step failed');

    expect(log).not.toHaveBeenCalled();
  });

  it('keeps an oversized workflow failure inside the terminal byte budget with the version at the end', () => {
    const out = createOutputFns(undefined);

    reportWorkflowFailure(out, sessionLog(), 3, '界'.repeat(MAX_TERMINAL_OUTPUT_BYTES), 'failed', '/tmp/log.jsonl', false);

    const failure = consoleLines(log).find((line) => line.startsWith('[ERROR] Workflow failed'));
    expect(failure).toBeDefined();
    const body = failure!.slice('[ERROR] '.length);
    expect(body.endsWith(` ${note}`)).toBe(true);
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(MAX_TERMINAL_OUTPUT_BYTES);
  });

  it('keeps an oversized parallel step error inside the terminal byte budget with the version at the end', () => {
    const written: string[] = [];
    const writer = new TaskPrefixWriter({ taskName: 'task', colorIndex: 0, writeFn: (text) => written.push(text) });

    reportWorkflowFailure(createOutputFns(writer), sessionLog(), 3, 'x'.repeat(MAX_TERMINAL_OUTPUT_BYTES * 2), 'aborted',
      '/tmp/log.jsonl', false);

    const failure = stripVTControlCharacters(written.join('')).split('\n').find((line) => line.includes('[ERROR] '));
    const body = failure!.slice(failure!.indexOf('[ERROR] ') + '[ERROR] '.length);
    expect(body.endsWith(` ${note}`)).toBe(true);
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(MAX_TERMINAL_OUTPUT_BYTES);
  });
});

describe('the running takt version on list failures printed at INFO level', () => {
  let project: string;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'takt-error-version-list-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(project, { recursive: true, force: true });
  });

  it('ends the missing-filter failure with the running version and keeps the INFO level', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${String(code)}`);
    }) as never);

    await expect(listTasksNonInteractive(project, { enabled: true, action: 'delete' })).rejects.toThrow('exit 1');

    const lines = consoleLines(log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[INFO\] /u);
    expect(lines[0]!.endsWith(` ${note}`)).toBe(true);
  });

  it('keeps the JSON list output free of the version', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await listTasksNonInteractive(project, { enabled: true, format: 'json' });

    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({ tasks: [] });
    expect(consoleLines(log).join('\n')).not.toContain('[takt ');
  });
});

describe('the running takt version on direct stderr diagnostics', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-error-version-stderr-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });

  it('ends the usage-log write failure with the running version', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const logger = createUsageEventLogger({
      logsDir: join(root, 'missing', 'logs'), sessionId: 'session', runId: 'run', enabled: true,
    });

    logger.logUsageFor(
      { provider: 'mock', providerModel: 'mock-model', step: 'plan', stepType: 'normal' },
      { success: true, usage: { usageMissing: false, inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
    );

    const text = stderrText(stderr);
    expect(text).toMatch(/^\[takt\] Failed to write usage event log: /u);
    expect(text.endsWith(` ${note}\n`)).toBe(true);
  });

  it('ends the Slack webhook HTTP failure with the running version', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })));

    await expect(sendSlackNotificationWithStatus('https://hooks.example.test/x', 'hello')).resolves.toBe(false);

    expect(stderrText(stderr)).toBe(`Slack webhook failed: HTTP 500 ${note}\n`);
  });

  it('ends the Slack webhook connection failure with the running version', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    }));

    await expect(sendSlackNotificationWithStatus('https://hooks.example.test/x', 'hello')).resolves.toBe(false);

    expect(stderrText(stderr)).toBe(`Slack webhook connection failed ${note}\n`);
  });
});
