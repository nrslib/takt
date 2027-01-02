import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionLogger } from '../features/tasks/execute/sessionLogger.js';
import { initNdjsonLog, parseNdjsonRecord } from '../infra/fs/session.js';
import { ClaudeProvider } from '../infra/providers/claude.js';
import { executeClaudeCli } from '../infra/claude/process.js';
import { DebugLogger } from '../shared/utils/debug.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';
import { runPhase1WithEmptyRecovery } from '../core/workflow/engine/phase1-empty-recovery.js';
import { withPhase1RecoveryInformation } from '../shared/prompts/progress-notes.js';
import { makeStep } from './test-helpers.js';

vi.mock('../infra/claude/process.js', () => ({ executeClaudeCli: vi.fn() }));

const diagnostic = 'No conversation found with session ID: fixture-session';
const redactedDiagnostic = 'No conversation found with session ID: [REDACTED]';
const explanation = 'The words session ID appear in this explanation.';
const refusal = AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED;
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'takt-session-resume-redaction-'));
  DebugLogger.getInstance().reset();
  vi.mocked(executeClaudeCli).mockReset();
});

afterEach(() => {
  DebugLogger.getInstance().reset();
  rmSync(directory, { recursive: true, force: true });
});

describe('session resume diagnostics at persisted log boundaries', () => {
  it.each([
    { name: 'diagnostic value', text: diagnostic, expected: redactedDiagnostic },
    { name: 'ordinary explanation', text: explanation, expected: explanation },
  ])('stores the $name in every redacted phase field', ({ text, expected }) => {
    const path = initNdjsonLog('redaction-test', 'Review', 'review', { logsDir: directory });
    const logger = new SessionLogger(path, false);
    const step = makeStep({ name: 'reviewer' });
    logger.onPhaseStart(step, 1, 'execute', text,
      { systemPrompt: text, userInstruction: text }, undefined, 'reviewer:1:1:2', 1);
    logger.onPhaseComplete(step, 1, 'execute', text, 'error', text,
      undefined, 'reviewer:1:1:2', 1);

    const records = readFileSync(path, 'utf8').trim().split('\n').map(parseNdjsonRecord);
    const start = records.find((record) => record.type === 'phase_start');
    const complete = records.find((record) => record.type === 'phase_complete');
    expect(start).toMatchObject({ step: 'reviewer', phase: 1, phaseExecutionId: 'reviewer:1:1:2',
      instruction: expected, systemPrompt: expected, userInstruction: expected });
    expect(complete).toMatchObject({ step: 'reviewer', phase: 1, phaseExecutionId: 'reviewer:1:1:2',
      status: 'error', content: expected, error: expected });
  });

  it.each([false, true])('preserves the explicit full trace selection (%s)', (full) => {
    const path = initNdjsonLog('trace-test', 'Review', 'review', { logsDir: directory });
    const logger = new SessionLogger(path, full);
    logger.onPhaseStart(makeStep({ name: 'reviewer' }), 1, 'execute', diagnostic,
      { systemPrompt: diagnostic, userInstruction: diagnostic }, undefined, 'reviewer:1:1:1', 1);
    const records = readFileSync(path, 'utf8').trim().split('\n').map(parseNdjsonRecord);
    expect(records.find((record) => record.type === 'phase_start'))
      .toMatchObject({ instruction: full ? diagnostic : redactedDiagnostic });
  });

  describe.each([
    { entry: 'call', systemPrompt: undefined },
    { entry: 'callCustom', systemPrompt: 'Review carefully' },
  ])('ClaudeClient.$entry', ({ systemPrompt }) => {
    it.each([
      { text: diagnostic, expected: redactedDiagnostic },
      { text: explanation, expected: explanation },
    ])('persists a safe error and returns the original response ($text)', async ({ text, expected }) => {
      const logFile = join(directory, 'provider-debug.log');
      DebugLogger.getInstance().init({ enabled: true, logFile }, directory);
      vi.mocked(executeClaudeCli).mockResolvedValue({ success: false, content: '', error: text,
        failureCategory: refusal });

      const agent = new ClaudeProvider().setup({ name: 'reviewer', systemPrompt });
      const response = await agent.call('Review', { cwd: directory });

      expect(response).toMatchObject({ persona: 'reviewer', status: 'error', content: '',
        error: text, failureCategory: refusal });
      expect(executeClaudeCli).toHaveBeenCalledExactlyOnceWith('Review', expect.objectContaining({
        cwd: directory, systemPrompt,
      }));
      const persisted = readFileSync(logFile, 'utf8');
      const entry = persisted.slice(persisted.indexOf('[ERROR] [client]'));
      expect(entry).toContain('Agent query failed');
      const data = JSON.parse(entry.slice(entry.indexOf('\n') + 1));
      expect(data).toEqual({ agent: 'reviewer', error: expected });
    });
  });

  it.each(['ja', 'en'] as const)('keeps diagnostic meaning and observations in the real %s recovery template', async (language) => {
    const execute = vi.fn<NonNullable<Parameters<typeof runPhase1WithEmptyRecovery>[0]['execute']>>();
    execute.mockImplementationOnce(async (_attempt, observe) => {
      observe({ type: 'tool_use', data: { id: 'write', tool: 'Write', input: {} } });
      return { persona: 'reviewer', status: 'error', content: '', error: diagnostic,
        failureCategory: refusal, timestamp: new Date() };
    }).mockResolvedValueOnce({ persona: 'reviewer', status: 'done', content: 'complete', timestamp: new Date() });
    await runPhase1WithEmptyRecovery({ instruction: 'Review', initialSessionId: 'old', execute,
      discardSession: vi.fn() });

    const recovery = execute.mock.calls[1]![0].recoveryContext;
    expect(recovery).toEqual({ failureReason: redactedDiagnostic,
      tools: [{ tool: 'Write', toolUse: 1, toolOutput: 0, toolResult: 0 }] });
    const prompt = withPhase1RecoveryInformation('Review', recovery, false, language);
    expect(prompt).toContain(redactedDiagnostic);
    expect(prompt).not.toContain('fixture-session');
    expect(prompt).toContain('Write: tool_use: 1, tool_output: 0, tool_result: 0');
    expect(prompt).toContain(language === 'ja' ? '進捗メモ: なし' : 'Progress notes: absent');
  });
});
