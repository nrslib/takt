import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowStep } from '../core/models/types.js';
import { runStatusJudgmentPhase } from '../core/workflow/status-judgment-phase.js';
import { runAgent } from '../agents/runner.js';
import { ProviderNeutralStructuredCaller } from '../agents/structured-caller.js';
import { normalizeRule } from '../infra/config/loaders/workflowRuleNormalizer.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

describe('runStatusJudgmentPhase with structuredCaller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should delegate phase 3 judgment to structuredCaller instead of legacy judgeStatus', async () => {
    const structuredCaller = new ProviderNeutralStructuredCaller();
    vi.spyOn(structuredCaller, 'judgeStatus').mockImplementation(async (_structured, _tag, _rules, options) => {
      options.onStructuredPromptResolved?.({
        systemPrompt: 'judge-system',
        userInstruction: 'judge-instruction',
      });
      return { candidateIndex: 1, method: 'phase3_tag' as const };
    });

    const step: WorkflowStep = {
      name: 'review',
      persona: 'reviewer',
      personaDisplayName: 'reviewer',
      instruction: 'Review',
      passPreviousResponse: true,
      rules: [
        normalizeRule({ condition: 'needs_fix', next: 'fix' }),
        normalizeRule({ condition: 'approved', next: 'COMPLETE' }),
      ],
    };

    const result = await runStatusJudgmentPhase(step, {
      cwd: '/tmp/clone',
      projectCwd: '/tmp/project',
      workflowName: 'test-workflow',
      reportDir: '/tmp/project/.takt/reports',
      lastResponse: 'response body',
      iteration: 2,
      resolveStepProviderModel: vi.fn().mockReturnValue({ provider: 'cursor', model: undefined }),
      resolveStatusPhaseConstraints: (_step, permissionMode) => ({ permissionMode, allowedToolsSource: 'explicit' as const }),
      structuredCaller,
    });

    expect(result).toEqual({
      label: 'approved',
      method: 'phase3_tag',
    });
    expect(structuredCaller.judgeStatus).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      [
        { label: 'needs_fix' },
        { label: 'approved' },
      ],
      expect.objectContaining({
        cwd: '/tmp/clone',
        projectCwd: '/tmp/project',
        stepName: 'review',
        provider: 'cursor',
      }),
    );
  });

  it('should pass resolvedProvider and resolvedModel to judgeStatus aligned with step resolution (#556)', async () => {
    const structuredCaller = new ProviderNeutralStructuredCaller();
    vi.spyOn(structuredCaller, 'judgeStatus').mockImplementation(async (_structured, _tag, _rules, options) => {
      options.onStructuredPromptResolved?.({
        systemPrompt: 'judge-system',
        userInstruction: 'judge-instruction',
      });
      return { candidateIndex: 0, method: 'structured_output' as const };
    });

    const step: WorkflowStep = {
      name: 'review',
      persona: 'reviewer',
      personaDisplayName: 'reviewer',
      instruction: 'Review',
      passPreviousResponse: true,
      rules: [
        normalizeRule({ condition: 'needs_fix', next: 'fix' }),
        normalizeRule({ condition: 'approved', next: 'COMPLETE' }),
      ],
    };

    await runStatusJudgmentPhase(step, {
      cwd: '/tmp/project',
      workflowName: 'test-workflow',
      reportDir: '/tmp/project/.takt/reports',
      lastResponse: 'response body',
      iteration: 2,
      resolveStepProviderModel: vi.fn().mockReturnValue({ provider: 'codex', model: 'gpt-5.2-codex' }),
      resolveStatusPhaseConstraints: (_step, permissionMode) => ({ permissionMode, allowedToolsSource: 'explicit' as const }),
      structuredCaller,
    });

    expect(structuredCaller.judgeStatus).toHaveBeenCalledTimes(1);
    const judgeOptions = vi.mocked(structuredCaller.judgeStatus).mock.calls[0]?.[3];
    expect(judgeOptions).toEqual(
      expect.objectContaining({
        cwd: '/tmp/project',
        stepName: 'review',
        provider: 'codex',
        resolvedProvider: 'codex',
        resolvedModel: 'gpt-5.2-codex',
      }),
    );
  });

  it('passes childProcessEnv to phase 3 structured caller judgment', async () => {
    const childProcessEnv = { TAKT_OBSERVABILITY: '{"enabled":true}' };
    const failureDir = '/tmp/project/.takt/runs/sample/failures';
    const structuredCaller = new ProviderNeutralStructuredCaller();
    vi.spyOn(structuredCaller, 'judgeStatus').mockImplementation(async (_structured, _tag, _rules, options) => {
      options.onStructuredPromptResolved?.({
        systemPrompt: 'judge-system',
        userInstruction: 'judge-instruction',
      });
      return { candidateIndex: 0, method: 'structured_output' as const };
    });
    const step: WorkflowStep = {
      name: 'review',
      persona: 'reviewer',
      personaDisplayName: 'reviewer',
      instruction: 'Review',
      passPreviousResponse: true,
      rules: [
        normalizeRule({ condition: 'needs_fix', next: 'fix' }),
        normalizeRule({ condition: 'approved', next: 'COMPLETE' }),
      ],
    };

    await runStatusJudgmentPhase(step, {
      cwd: '/tmp/project',
      workflowName: 'test-workflow',
      reportDir: '/tmp/project/.takt/reports',
      lastResponse: 'response body',
      iteration: 2,
      childProcessEnv,
      failureDir,
      resolveStepProviderModel: vi.fn().mockReturnValue({ provider: 'codex', model: 'gpt-5.2-codex' }),
      resolveStatusPhaseConstraints: (_step, permissionMode) => ({ permissionMode, allowedToolsSource: 'explicit' as const }),
      structuredCaller,
    });

    expect(structuredCaller.judgeStatus).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      [
        { label: 'needs_fix' },
        { label: 'approved' },
      ],
      expect.objectContaining({ childProcessEnv, failureDir }),
    );
  });

  it('records provider usage for every structured judgment stage', async () => {
    const providerUsage = {
      inputTokens: 9,
      outputTokens: 2,
      totalTokens: 11,
      usageMissing: false,
    };
    const structuredCaller = new ProviderNeutralStructuredCaller();
    vi.spyOn(structuredCaller, 'judgeStatus').mockImplementation(async (_structured, _tag, _rules, options) => {
      options.onStructuredPromptResolved?.({
        systemPrompt: 'judge-system',
        userInstruction: 'judge-instruction',
      });
      options.onJudgeStage?.({
        stage: 1,
        method: 'structured_output',
        status: 'done',
        instruction: 'judge-instruction',
        response: '{"step":1}',
        providerUsage,
      });
      return { candidateIndex: 0, method: 'structured_output' as const };
    });
    const step: WorkflowStep = {
      name: 'review',
      persona: 'reviewer',
      personaDisplayName: 'reviewer',
      instruction: 'Review',
      passPreviousResponse: true,
      rules: [
        normalizeRule({ condition: 'approved', next: 'COMPLETE' }),
        normalizeRule({ condition: 'needs_fix', next: 'fix' }),
      ],
    };
    const onProviderAttempt = vi.fn();

    await runStatusJudgmentPhase(step, {
      cwd: '/tmp/project',
      workflowName: 'test-workflow',
      reportDir: '/tmp/project/.takt/reports',
      lastResponse: 'response body',
      iteration: 2,
      resolveStepProviderModel: vi.fn().mockReturnValue({ provider: 'codex', model: 'gpt-5' }),
      resolveStatusPhaseConstraints: (_step, permissionMode) => ({ permissionMode, allowedToolsSource: 'explicit' as const }),
      structuredCaller,
      onProviderAttempt,
    });

    expect(onProviderAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'codex', model: 'gpt-5' }),
      true,
      providerUsage,
    );
  });

  it('records a rejected second provider attempt and continues to the third judgment stage', async () => {
    vi.mocked(runAgent)
      .mockImplementationOnce(async (_persona, _instruction, options) => {
        options?.onPromptResolved?.({
          systemPrompt: 'judge-system',
          userInstruction: 'judge-instruction',
        });
        return {
          persona: 'conductor',
          status: 'done',
          content: 'not-json',
          timestamp: new Date(),
        };
      })
      .mockRejectedValueOnce(new Error('tag attempt rejected'))
      .mockResolvedValueOnce({
        persona: 'condition-evaluator',
        status: 'done',
        content: '',
        structuredOutput: { matched_index: 1, reason: 'approved' },
        timestamp: new Date(),
      });
    const step: WorkflowStep = {
      name: 'review',
      persona: 'reviewer',
      personaDisplayName: 'reviewer',
      instruction: 'Review',
      passPreviousResponse: true,
      rules: [
        normalizeRule({ condition: 'approved', next: 'COMPLETE' }),
        normalizeRule({ condition: 'needs_fix', next: 'fix' }),
      ],
    };
    const onProviderAttempt = vi.fn();

    await expect(runStatusJudgmentPhase(step, {
      cwd: '/tmp/project',
      workflowName: 'test-workflow',
      reportDir: '/tmp/project/.takt/reports',
      lastResponse: 'response body',
      iteration: 2,
      resolveStepProviderModel: vi.fn().mockReturnValue({ provider: 'cursor', model: undefined }),
      resolveStatusPhaseConstraints: (_step, permissionMode) => ({ permissionMode, allowedToolsSource: 'explicit' as const }),
      structuredCaller: new ProviderNeutralStructuredCaller(),
      onProviderAttempt,
    })).resolves.toEqual({
      label: 'approved',
      method: 'ai_judge',
    });

    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
    expect(onProviderAttempt).toHaveBeenCalledTimes(3);
    expect(onProviderAttempt.mock.calls.map(([, success]) => success)).toEqual([true, false, true]);
  });

  it('records a rejected third provider attempt after two completed judgment responses', async () => {
    vi.mocked(runAgent)
      .mockImplementationOnce(async (_persona, _instruction, options) => {
        options?.onPromptResolved?.({
          systemPrompt: 'judge-system',
          userInstruction: 'judge-instruction',
        });
        return {
          persona: 'conductor',
          status: 'done',
          content: 'not-json',
          timestamp: new Date(),
        };
      })
      .mockResolvedValueOnce({
        persona: 'conductor',
        status: 'done',
        content: '',
        structuredOutput: { content: 'no matching tag' },
        timestamp: new Date(),
      })
      .mockRejectedValueOnce(new Error('ai judge attempt rejected'));
    const step: WorkflowStep = {
      name: 'review',
      persona: 'reviewer',
      personaDisplayName: 'reviewer',
      instruction: 'Review',
      passPreviousResponse: true,
      rules: [
        normalizeRule({ condition: 'approved', next: 'COMPLETE' }),
        normalizeRule({ condition: 'needs_fix', next: 'fix' }),
      ],
    };
    const onProviderAttempt = vi.fn();

    await expect(runStatusJudgmentPhase(step, {
      cwd: '/tmp/project',
      workflowName: 'test-workflow',
      reportDir: '/tmp/project/.takt/reports',
      lastResponse: 'response body',
      iteration: 2,
      resolveStepProviderModel: vi.fn().mockReturnValue({ provider: 'cursor', model: undefined }),
      resolveStatusPhaseConstraints: (_step, permissionMode) => ({ permissionMode, allowedToolsSource: 'explicit' as const }),
      structuredCaller: new ProviderNeutralStructuredCaller(),
      onProviderAttempt,
    })).rejects.toThrow('ai judge attempt rejected');

    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
    expect(onProviderAttempt).toHaveBeenCalledTimes(3);
    expect(onProviderAttempt.mock.calls.map(([, success]) => success)).toEqual([true, true, false]);
  });
});
