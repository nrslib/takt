/**
 * Unit tests for the mock scenario queue and loader.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ScenarioQueue,
  loadScenarioFile,
  setMockScenario,
  getScenarioQueue,
  resetScenario,
  type ScenarioEntry,
} from '../infra/mock/index.js';
import { MockProvider } from '../infra/providers/mock.js';
import { callMock } from '../infra/mock/client.js';
import { STATUS_VALUES } from '../core/models/status.js';
import { REPORT_INTERNAL_NAMESPACE } from '../core/models/reserved-report-names.js';

describe('ScenarioQueue', () => {
  it('should consume entries in order when no agent specified', () => {
    const queue = new ScenarioQueue([
      { status: 'done', content: 'first' },
      { status: 'done', content: 'second' },
    ]);

    expect(queue.consume('any-agent')?.content).toBe('first');
    expect(queue.consume('any-agent')?.content).toBe('second');
    expect(queue.consume('any-agent')).toBeUndefined();
  });

  it('should match persona-specific entries first', () => {
    const queue = new ScenarioQueue([
      { status: 'done', content: 'generic' },
      { persona: 'coder', status: 'done', content: 'coder response' },
      { status: 'done', content: 'second generic' },
    ]);

    // Coder should get its specific entry
    expect(queue.consume('coder')?.content).toBe('coder response');
    // Other agents get generic entries in order
    expect(queue.consume('reviewer')?.content).toBe('generic');
    expect(queue.consume('planner')?.content).toBe('second generic');
    expect(queue.remaining).toBe(0);
  });

  it('should fall back to unspecified entries when no persona match', () => {
    const queue = new ScenarioQueue([
      { persona: 'coder', status: 'done', content: 'coder only' },
      { status: 'done', content: 'fallback' },
    ]);

    // Reviewer has no specific entry -> gets the unspecified one
    expect(queue.consume('reviewer')?.content).toBe('fallback');
    // Coder still gets its own
    expect(queue.consume('coder')?.content).toBe('coder only');
    expect(queue.remaining).toBe(0);
  });

  it('should return undefined when queue is exhausted', () => {
    const queue = new ScenarioQueue([
      { status: 'done', content: 'only' },
    ]);

    queue.consume('agent');
    expect(queue.consume('agent')).toBeUndefined();
  });

  it('should track remaining count', () => {
    const queue = new ScenarioQueue([
      { status: 'done', content: 'a' },
      { status: 'done', content: 'b' },
      { status: 'done', content: 'c' },
    ]);

    expect(queue.remaining).toBe(3);
    queue.consume('x');
    expect(queue.remaining).toBe(2);
  });

  it('should not modify the original array', () => {
    const entries: ScenarioEntry[] = [
      { status: 'done', content: 'a' },
      { status: 'done', content: 'b' },
    ];

    const queue = new ScenarioQueue(entries);
    queue.consume('x');

    expect(entries).toHaveLength(2);
  });

  it('should handle mixed persona and unspecified entries correctly', () => {
    const queue = new ScenarioQueue([
      { persona: 'plan', status: 'done', content: '[PLAN:1]\nPlan done' },
      { persona: 'implement', status: 'done', content: '[IMPLEMENT:1]\nCode written' },
      { persona: 'ai_review', status: 'done', content: '[AI_REVIEW:1]\nNo issues' },
      { persona: 'supervise', status: 'done', content: '[SUPERVISE:1]\nAll good' },
    ]);

    expect(queue.consume('plan')?.content).toContain('[PLAN:1]');
    expect(queue.consume('implement')?.content).toContain('[IMPLEMENT:1]');
    expect(queue.consume('ai_review')?.content).toContain('[AI_REVIEW:1]');
    expect(queue.consume('supervise')?.content).toContain('[SUPERVISE:1]');
    expect(queue.remaining).toBe(0);
  });
});

describe('loadScenarioFile', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'takt-scenario-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('should load valid scenario JSON', () => {
    const scenario = [
      { persona: 'plan', status: 'done', content: 'Plan done' },
      { status: 'blocked', content: 'Blocked' },
    ];
    const filePath = join(tempDir, 'scenario.json');
    writeFileSync(filePath, JSON.stringify(scenario));

    const entries = loadScenarioFile(filePath);

    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({ persona: 'plan', status: 'done', content: 'Plan done' });
    expect(entries[1]).toEqual({ persona: undefined, status: 'blocked', content: 'Blocked' });
  });

  it('loads explicit MCP tool calls without altering their arguments', () => {
    const filePath = join(tempDir, 'mcp.json');
    const calls = [{ server: 'manager', tool: 'takt_enqueue_goal_task', arguments: { purpose: 'validation', goalId: 'goal' } }];
    writeFileSync(filePath, JSON.stringify([{ content: 'queued', mcp_tool_calls: calls }]));
    expect(loadScenarioFile(filePath)[0]!.mcpToolCalls).toEqual(calls);
  });

  it.each([
    [{ server: '', tool: 'enqueue', arguments: {} }],
    [{ server: 'manager', tool: '', arguments: {} }],
    [{ server: 'manager', tool: 'enqueue', arguments: [] }],
    [{ server: 'manager', tool: 'enqueue', arguments: {}, command: 'unauthorized' }],
  ])('rejects malformed MCP calls: %j', (calls) => {
    const filePath = join(tempDir, 'mcp-invalid.json');
    writeFileSync(filePath, JSON.stringify([{ content: 'valid entry' }, { content: 'queued', mcp_tool_calls: calls }]));
    expect(() => loadScenarioFile(filePath)).toThrow(expect.objectContaining({
      message: expect.stringMatching(/entry \[1\].*mcp_tool_calls/),
      cause: expect.objectContaining({ issues: expect.any(Array) }),
    }));
  });

  it('should accept all statuses from shared status contract', () => {
    const scenario = STATUS_VALUES.map((status, i) => ({ status, content: `entry-${i}` }));
    const filePath = join(tempDir, 'all-statuses.json');
    writeFileSync(filePath, JSON.stringify(scenario));

    const entries = loadScenarioFile(filePath);

    expect(entries.map((entry) => entry.status)).toEqual([...STATUS_VALUES]);
  });

  it('should default status to "done" if omitted', () => {
    const scenario = [{ content: 'Simple response' }];
    const filePath = join(tempDir, 'scenario.json');
    writeFileSync(filePath, JSON.stringify(scenario));

    const entries = loadScenarioFile(filePath);

    expect(entries[0]?.status).toBe('done');
  });

  it('should throw for non-existent file', () => {
    expect(() => loadScenarioFile('/nonexistent/file.json')).toThrow('Scenario file not found');
  });

  it('should throw for invalid JSON', () => {
    const filePath = join(tempDir, 'bad.json');
    writeFileSync(filePath, 'not json at all');

    expect(() => loadScenarioFile(filePath)).toThrow('not valid JSON');
  });

  it('should throw for non-array JSON', () => {
    const filePath = join(tempDir, 'object.json');
    writeFileSync(filePath, '{"key": "value"}');

    expect(() => loadScenarioFile(filePath)).toThrow('must contain a JSON array');
  });

  it('should throw for entry without content', () => {
    const filePath = join(tempDir, 'no-content.json');
    writeFileSync(filePath, '[{"status": "done"}]');

    expect(() => loadScenarioFile(filePath)).toThrow('must have a "content" string');
  });

  it('should reject with entry and write indexes when file_writes path is empty', () => {
    const filePath = join(tempDir, 'empty-write-path.json');
    writeFileSync(filePath, JSON.stringify([{
      content: 'response',
      file_writes: [{ path: '', content: 'changed' }],
    }]));

    expect(() => loadScenarioFile(filePath)).toThrow(
      'Scenario entry [0] file_writes[0] is invalid',
    );
  });

  it('should load a readable file condition', () => {
    const filePath = join(tempDir, 'file-condition.json');
    writeFileSync(filePath, JSON.stringify([{
      content: '[REVIEW:1]',
      mismatch_content: '[REVIEW:2]',
      file_condition: {
        filename: 'workflow-maker-doctor.md',
        state: 'readable',
        includes: 'Result: PASS',
      },
    }]));

    const entries = loadScenarioFile(filePath);

    expect(entries[0]?.fileCondition).toEqual({
      filename: 'workflow-maker-doctor.md',
      state: 'readable',
      includes: 'Result: PASS',
    });
    expect(entries[0]?.mismatchContent).toBe('[REVIEW:2]');
  });

  it.each(['', 1, {}])(
    'should reject invalid mismatch_content %j',
    (mismatchContent) => {
      const filePath = join(tempDir, 'invalid-mismatch-content.json');
      writeFileSync(filePath, JSON.stringify([{
        content: '[REVIEW:1]',
        mismatch_content: mismatchContent,
      }]));

      expect(() => loadScenarioFile(filePath)).toThrow(
        '"mismatch_content" must be a non-empty string if provided',
      );
    },
  );

  it('should reject a readable file condition without required content', () => {
    const filePath = join(tempDir, 'invalid-file-condition.json');
    writeFileSync(filePath, JSON.stringify([{
      content: '[REVIEW:1]',
      file_condition: { filename: 'workflow-maker-doctor.md', state: 'readable' },
    }]));

    expect(() => loadScenarioFile(filePath)).toThrow(
      'readable "file_condition" requires a non-empty "includes" string',
    );
  });

  it('should throw when delay_ms is a string instead of a number', () => {
    const filePath = join(tempDir, 'bad-delay-ms.json');
    writeFileSync(filePath, '[{"content": "test", "delay_ms": "30000"}]');

    expect(() => loadScenarioFile(filePath)).toThrow('"delay_ms" must be a number');
  });

  it('should accept a numeric delay_ms and expose it as delayMs', () => {
    const filePath = join(tempDir, 'valid-delay-ms.json');
    writeFileSync(filePath, '[{"content": "test", "delay_ms": 100}]');

    const entries = loadScenarioFile(filePath);

    expect(entries[0]?.delayMs).toBe(100);
  });

  it('should accept wait_for_abort and expose it as waitForAbort', () => {
    const filePath = join(tempDir, 'wait-for-abort.json');
    writeFileSync(filePath, '[{"content": "test", "wait_for_abort": true}]');

    const entries = loadScenarioFile(filePath);

    expect(entries[0]?.waitForAbort).toBe(true);
  });

  it('should reject a non-boolean wait_for_abort', () => {
    const filePath = join(tempDir, 'bad-wait-for-abort.json');
    writeFileSync(filePath, '[{"content": "test", "wait_for_abort": "yes"}]');

    expect(() => loadScenarioFile(filePath)).toThrow('"wait_for_abort" must be a boolean');
  });

  it('should map error and failure_category from scenario JSON', () => {
    const filePath = join(tempDir, 'valid-failure-category.json');
    writeFileSync(filePath, JSON.stringify([
      {
        status: 'error',
        content: 'partial response',
        error: 'provider failed',
        failure_category: 'provider_error',
      },
    ]));

    const entries = loadScenarioFile(filePath);

    expect(entries[0]).toEqual(expect.objectContaining({
      status: 'error',
      content: 'partial response',
      error: 'provider failed',
      failureCategory: 'provider_error',
    }));
  });

  it('should throw when error is not a string', () => {
    const filePath = join(tempDir, 'bad-error.json');
    writeFileSync(filePath, '[{"content": "test", "error": 123}]');

    expect(() => loadScenarioFile(filePath)).toThrow('"error" must be a string');
  });

  it('should throw when failure_category is invalid', () => {
    const filePath = join(tempDir, 'bad-failure-category.json');
    writeFileSync(filePath, '[{"content": "test", "failure_category": "unknown_failure"}]');

    expect(() => loadScenarioFile(filePath)).toThrow('"failure_category" is invalid');
  });

  it('should throw for invalid status', () => {
    const filePath = join(tempDir, 'bad-status.json');
    writeFileSync(filePath, '[{"content": "test", "status": "approved"}]');

    expect(() => loadScenarioFile(filePath)).toThrow('invalid status');
  });

  it('should throw for rejected status', () => {
    const filePath = join(tempDir, 'rejected-status.json');
    writeFileSync(filePath, '[{"content": "test", "status": "rejected"}]');

    expect(() => loadScenarioFile(filePath)).toThrow('invalid status');
  });

  it('should throw for improve status', () => {
    const filePath = join(tempDir, 'improve-status.json');
    writeFileSync(filePath, '[{"content": "test", "status": "improve"}]');

    expect(() => loadScenarioFile(filePath)).toThrow('invalid status');
  });
});

describe('scenario file conditions', () => {
  let tempDir: string;
  const itPosix = process.platform === 'win32' ? it.skip : it;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'takt-scenario-condition-'));
  });

  afterEach(() => {
    resetScenario();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('should return a response only when the readable file contains the required text', async () => {
    writeFileSync(join(tempDir, 'workflow-maker-doctor.md'), 'Result: PASS\n');
    setMockScenario([{
      status: 'done',
      content: '[REVIEW:1]',
      mismatchContent: '[REVIEW:2]',
      fileCondition: {
        filename: 'workflow-maker-doctor.md',
        state: 'readable',
        includes: 'Result: PASS',
      },
    }]);

    await expect(callMock('conductor', 'select status', { cwd: tempDir }))
      .resolves.toEqual(expect.objectContaining({ content: '[REVIEW:1]' }));

    setMockScenario([{
      status: 'done',
      content: '[REVIEW:1]',
      mismatchContent: '[REVIEW:2]',
      fileCondition: {
        filename: 'workflow-maker-doctor.md',
        state: 'readable',
        includes: 'Result: FAIL',
      },
    }]);
    await expect(callMock('conductor', 'select status', { cwd: tempDir }))
      .resolves.toEqual(expect.objectContaining({ content: '[REVIEW:2]' }));
  });

  it('should ignore pinned execution versions when locating a public report', async () => {
    writeFileSync(join(tempDir, 'workflow-maker-doctor.md'), 'Result: PASS\n');
    const versions = join(tempDir, REPORT_INTERNAL_NAMESPACE, 'executions', 'versions', 'execution-id');
    mkdirSync(versions, { recursive: true });
    writeFileSync(join(versions, 'workflow-maker-doctor.md'), 'Result: FAIL\n');
    setMockScenario([{
      status: 'done',
      content: '[REVIEW:1]',
      mismatchContent: '[REVIEW:2]',
      fileCondition: {
        filename: 'workflow-maker-doctor.md',
        state: 'readable',
        includes: 'Result: PASS',
      },
    }]);

    await expect(callMock('conductor', 'select status', { cwd: tempDir }))
      .resolves.toEqual(expect.objectContaining({ content: '[REVIEW:1]' }));
  });

  itPosix.for(['fail', 'missing', 'unreadable'] as const)(
    'should return mismatch content when the Doctor report is %s',
    async (doctorState, context) => {
      const reportPath = join(tempDir, 'workflow-maker-doctor.md');
      if (doctorState !== 'missing') {
        writeFileSync(reportPath, 'Result: FAIL\n');
      }
      if (doctorState === 'unreadable') {
        chmodSync(reportPath, 0o000);
        let readable = true;
        try {
          readFileSync(reportPath, 'utf-8');
        } catch {
          readable = false;
        }
        if (readable) {
          chmodSync(reportPath, 0o644);
          context.skip();
          return;
        }
      }
      setMockScenario([{
        status: 'done',
        content: '[REVIEW:1]',
        mismatchContent: '[REVIEW:2]',
        fileCondition: {
          filename: 'workflow-maker-doctor.md',
          state: 'readable',
          includes: 'Result: PASS',
        },
      }]);

      await expect(callMock('conductor', 'select status', { cwd: tempDir }))
        .resolves.toEqual(expect.objectContaining({ content: '[REVIEW:2]' }));
    },
  );

  it('should distinguish a missing file from a present file', async () => {
    setMockScenario([{
      status: 'done',
      content: '[REVIEW:2]',
      fileCondition: { filename: 'workflow-maker-doctor.md', state: 'missing' },
    }]);

    await expect(callMock('conductor', 'select status', { cwd: tempDir }))
      .resolves.toEqual(expect.objectContaining({ content: '[REVIEW:2]' }));

    writeFileSync(join(tempDir, 'workflow-maker-doctor.md'), 'Result: PASS\n');
    setMockScenario([{
      status: 'done',
      content: '[REVIEW:2]',
      fileCondition: { filename: 'workflow-maker-doctor.md', state: 'missing' },
    }]);
    await expect(callMock('conductor', 'select status', { cwd: tempDir }))
      .rejects.toThrow('to be missing');
  });

  itPosix('should require an unreadable file before returning its response', async (context) => {
    const doctorReport = join(tempDir, 'workflow-maker-doctor.md');
    writeFileSync(doctorReport, 'Result: PASS\n');
    chmodSync(doctorReport, 0o000);
    let readable = true;
    try {
      readFileSync(doctorReport, 'utf-8');
    } catch {
      readable = false;
    }
    if (readable) {
      chmodSync(doctorReport, 0o644);
      context.skip();
      return;
    }
    setMockScenario([{
      status: 'done',
      content: '[REVIEW:2]',
      fileCondition: { filename: 'workflow-maker-doctor.md', state: 'unreadable' },
    }]);

    await expect(callMock('conductor', 'select status', { cwd: tempDir }))
      .resolves.toEqual(expect.objectContaining({ content: '[REVIEW:2]' }));
  });
});

describe('setMockScenario / getScenarioQueue / resetScenario', () => {
  afterEach(() => {
    resetScenario();
  });

  it('reserves generic responses for the workflow and final review when step checks run asynchronously', async () => {
    const provider = new MockProvider();
    const step = provider.setupIsolatedStructured({ name: 'manager-step-review' });
    const final = provider.setupIsolatedStructured({ name: 'manager-final-review' });
    const options = { cwd: process.cwd(), outputSchema: { type: 'object' } };
    setMockScenario([
      { status: 'done', content: 'PR review', structuredOutput: { decision: 'reject', reason: 'Missing requirement' } },
      { persona: 'manager-step-review', status: 'done', content: '', structuredOutput: { decision: 'continue' } },
    ]);
    expect((await step.call('first', options)).structuredOutput).toEqual({ decision: 'continue' });
    await step.call('second', options);
    expect((await final.call('review', options)).structuredOutput).toMatchObject({ decision: 'reject' });
  });

  it('should set and retrieve scenario queue', () => {
    setMockScenario([
      { status: 'done', content: 'test' },
    ]);

    const queue = getScenarioQueue();
    expect(queue).not.toBeNull();
    expect(queue!.remaining).toBe(1);
  });

  it('should return null when no scenario is set', () => {
    expect(getScenarioQueue()).toBeNull();
  });

  it('should clear scenario when null is passed', () => {
    setMockScenario([{ status: 'done', content: 'test' }]);
    setMockScenario(null);

    expect(getScenarioQueue()).toBeNull();
  });

  it('should reset scenario state', () => {
    setMockScenario([{ status: 'done', content: 'test' }]);
    resetScenario();

    expect(getScenarioQueue()).toBeNull();
  });
});
