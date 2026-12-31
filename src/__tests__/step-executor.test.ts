import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StepExecutor, type StepExecutorDeps } from '../core/workflow/engine/StepExecutor.js';
import {
  createStructuredOutputNormalizerRegistry,
  type StructuredOutputNormalizerRegistry,
} from '../core/workflow/engine/structured-output-normalizer.js';
import type { AgentResponse, NormalAgentWorkflowStep, WorkflowState } from '../core/models/types.js';
import type { RunPaths } from '../core/workflow/run/run-paths.js';
import type { StepProviderInfo } from '../core/workflow/types.js';
import type { PreparedStepInstruction } from '../core/workflow/instruction/prepared-instruction.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { inheritResumeReportSnapshot } from '../core/workflow/run/resume-report-snapshot.js';
import {
  makeStep,
  makeWorkflowResumePointEntry,
} from './test-helpers.js';
import { createTeamLeaderPlanningStep } from '../core/workflow/engine/team-leader-common.js';
import { runStatusJudgmentPhase } from '../core/workflow/status-judgment-phase.js';
import { normalizeRule } from '../infra/config/loaders/workflowRuleNormalizer.js';
import { PHASE1_EMPTY_OUTPUT_ERROR } from '../core/workflow/engine/phase1-empty-recovery.js';
import { buildStructuredJsonSchemaInstruction } from '../shared/prompts/index.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

import { runAgent } from '../agents/runner.js';

function makeState(): WorkflowState {
  return {
    workflowName: 'test-workflow',
    currentStep: 'implement',
    iteration: 3,
    stepOutputs: new Map(),
    structuredOutputs: new Map(),
    systemContexts: new Map(),
    effectResults: new Map(),
    userInputs: [],
    personaSessions: new Map(),
    stepIterations: new Map(),
    restoredStepIterationNames: new Set(),
    dynamicParallelSelections: new Map(),
    dynamicFacetSelections: new Map(),
    status: 'running',
  };
}

function makeDeps(cwd: string, runPaths: RunPaths, providerInfo: StepProviderInfo): StepExecutorDeps {
  return {
    optionsBuilder: {
      buildProgressNotesRequest: vi.fn(),
      buildAgentOptions: vi.fn().mockReturnValue({}),
      buildPhaseRunnerContext: vi.fn().mockReturnValue({ childProcessEnv: undefined }),
      resolveStepProviderModel: vi.fn().mockReturnValue(providerInfo),
    } as unknown as StepExecutorDeps['optionsBuilder'],
    getCwd: () => cwd,
    getProjectCwd: () => cwd,
    getReportDir: () => '.takt/reports',
    getRunPaths: () => runPaths,
    getFailureDir: () => join(runPaths.runRootAbs, 'failures'),
    getLanguage: () => undefined,
    getInteractive: () => false,
    getWorkflowSteps: () => [{ name: 'implement' }],
    getWorkflowName: () => 'test-workflow',
    getTask: () => 'test task',
    getWorkflowRules: () => undefined,
    getInheritedReportInputs: () => undefined,
    resolveDeclaredReportInputs: () => undefined,
    getRetryNote: () => undefined,
    getReviewScope: () => ({ kind: 'not_a_git_repository' } as const),
    structuredOutputNormalizers: createStructuredOutputNormalizerRegistry([]),
    executionProvider: providerInfo.provider,
    executionModel: providerInfo.model,
    emitEvent: vi.fn(),
    recordSynthesizedAgentUsage: vi.fn(),
    getRunId: () => 'test-run',
    getRunPathNamespace: () => [],
    companionEnabled: false,
    companionReviewMode: 'completion',
    onPhaseStart: vi.fn(),
    onPhaseComplete: vi.fn(),
    onJudgeStage: vi.fn(),
  };
}

function prepared(text: string): PreparedStepInstruction {
  return { text, injectedReports: [], reviewScope: { kind: 'not_a_git_repository' } };
}

describe('StepExecutor', () => {
  let cwd: string;
  let runPaths: RunPaths;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'step-executor-'));
    runPaths = buildRunPaths(cwd, 'test-run');
    mkdirSync(runPaths.contextPreviousResponsesAbs, { recursive: true });
    vi.clearAllMocks();
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('provider が未解決なら structured_output を fail fast にする', () => {
    const step = makeStep({
      name: 'implement',
      persona: 'coder',
      instruction: 'Plan the next follow-up action.',
      structuredOutput: {
        schemaRef: 'test-result',
        schema: {
          type: 'object',
          properties: {
            result: { type: 'string' },
          },
          required: ['result'],
          additionalProperties: false,
        },
      },
    });
    const deps = makeDeps(cwd, runPaths, { provider: undefined, model: undefined });
    const executor = new StepExecutor(deps);

    expect(() => executor.buildPhase1Instruction(
      'Plan the next follow-up action.',
      step,
      undefined,
    )).toThrow(/structured_output.*provider is not resolved/i);
  });

  it('非native structured_output fallback は解決済みワークフロー言語を使う', () => {
    const executor = new StepExecutor({
      optionsBuilder: {
        resolveStepProviderModel: vi.fn().mockReturnValue({ provider: 'cursor', model: undefined }),
      },
      getLanguage: () => 'ja',
    } as unknown as StepExecutorDeps);
    const schema = { type: 'object', properties: {}, required: [] };
    const step = makeStep({ structuredOutput: { schemaRef: 'test-result', schema } });

    const instruction = executor.buildPhase1Instruction('指示', step);
    expect(instruction).toBe(buildStructuredJsonSchemaInstruction('指示', schema, 'ja'));
    const schemaBlock = instruction.match(/```json\s+([\s\S]*?)```/);
    expect(schemaBlock).not.toBeNull();
    expect(JSON.parse(schemaBlock![1]!)).toEqual(schema);
  });

  it.each([true, false])('再開拒否後の JSON を検証し失敗時は本文を診断に出さない (valid: %s)', (valid) => {
    const step: NormalAgentWorkflowStep = {
      name: 'implement',
      personaDisplayName: 'Coder',
      instruction: 'Return the result.',
      structuredOutput: { schemaRef: 'test-result', schema: { type: 'object' } },
    };
    const deps = makeDeps(cwd, runPaths, { provider: 'cursor', model: undefined });
    const fallback = vi.spyOn(deps.structuredOutputNormalizers, 'buildFailureFallback');
    const executor = new StepExecutor(deps);
    const marker = 'replyMark';
    const json = valid ? JSON.stringify({ result: marker }) : `{"result":${marker}}`;

    const result = executor.validateResumeRefusalRetry(step, {
      persona: 'coder',
      status: 'done',
      content: `\`\`\`json\n${json}\n\`\`\``,
      timestamp: new Date('2026-04-01T00:00:00.000Z'),
    }, undefined);

    if (valid) {
      expect(result).toMatchObject({ response: { status: 'done', structuredOutput: { result: marker } } });
    } else {
      expect(result).toEqual({ error: expect.stringMatching(/\S/) });
      expect(result).toHaveProperty('error', expect.not.stringContaining(marker));
    }
    expect(fallback).not.toHaveBeenCalled();
  });





  it('非対応 provider の structured_output fallback で required 欠落を失敗にする', async () => {
    vi.mocked(runAgent).mockImplementation(async (_persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: 'system prompt',
        userInstruction: prompt,
      });
      return {
        persona: 'coder',
        status: 'done',
        content: '```json\n{}\n```',
        timestamp: new Date('2026-04-01T00:00:00.000Z'),
      };
    });

    const step = makeStep({
      name: 'implement',
      persona: 'coder',
      instruction: 'Plan the next follow-up action.',
      structuredOutput: {
        schemaRef: 'test-result',
        schema: {
          type: 'object',
          properties: {
            result: { type: 'string' },
          },
          required: ['result'],
          additionalProperties: false,
        },
      },
    });
    const deps = makeDeps(cwd, runPaths, { provider: 'cursor', model: undefined });
    const executor = new StepExecutor(deps);
    const state = makeState();

    await expect(
      executor.runNormalStep(
        step,
        state,
        'test task',
        5,
        vi.fn(),
        prepared('Plan the next follow-up action.'),
        undefined,
      ),
    ).rejects.toThrow('Step "implement" requires structured_output for provider "cursor": $.result is required');
  });

  it('非対応 provider の structured_output fallback で additionalProperties false を強制する', async () => {
    vi.mocked(runAgent).mockImplementation(async (_persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: 'system prompt',
        userInstruction: prompt,
      });
      return {
        persona: 'coder',
        status: 'done',
        content: '```json\n{"result":"ok","extra":true}\n```',
        timestamp: new Date('2026-04-01T00:00:00.000Z'),
      };
    });

    const step = makeStep({
      name: 'implement',
      persona: 'coder',
      instruction: 'Plan the next follow-up action.',
      structuredOutput: {
        schemaRef: 'test-result',
        schema: {
          type: 'object',
          properties: {
            result: { type: 'string' },
          },
          required: ['result'],
          additionalProperties: false,
        },
      },
    });
    const deps = makeDeps(cwd, runPaths, { provider: 'cursor', model: undefined });
    const executor = new StepExecutor(deps);
    const state = makeState();

    await expect(
      executor.runNormalStep(
        step,
        state,
        'test task',
        5,
        vi.fn(),
        prepared('Plan the next follow-up action.'),
        undefined,
      ),
    ).rejects.toThrow(
      'Step "implement" requires structured_output for provider "cursor": $.extra is not allowed by the schema',
    );
  });

  it('非対応 provider の structured_output fallback で oneOf と format を含む schema を受け付ける', async () => {
    vi.mocked(runAgent).mockImplementation(async (_persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: 'system prompt',
        userInstruction: prompt,
      });
      return {
        persona: 'coder',
        status: 'done',
        content: '```json\n{"result":"user@example.com"}\n```',
        timestamp: new Date('2026-04-01T00:00:00.000Z'),
      };
    });

    const step = makeStep({
      name: 'implement',
      persona: 'coder',
      instruction: 'Plan the next follow-up action.',
      structuredOutput: {
        schemaRef: 'test-result',
        schema: {
          type: 'object',
          properties: {
            result: {
              oneOf: [
                { type: 'string', format: 'email' },
                { type: 'null' },
              ],
            },
          },
          required: ['result'],
          additionalProperties: false,
        },
      },
    });
    const deps = makeDeps(cwd, runPaths, { provider: 'cursor', model: undefined });
    const executor = new StepExecutor(deps);
    const state = makeState();

    const { response } = await executor.runNormalStep(
      step,
      state,
      'test task',
      5,
      vi.fn(),
      prepared('Plan the next follow-up action.'),
      undefined,
    );

    expect(response.structuredOutput).toEqual({
      result: 'user@example.com',
    });
  });

  it('native structured output 対応 provider でも structuredOutput 欠落を通さない', async () => {
    vi.mocked(runAgent).mockImplementation(async (_persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: 'system prompt',
        userInstruction: prompt,
      });
      return {
        persona: 'coder',
        status: 'done',
        content: 'plain text response',
        timestamp: new Date('2026-04-01T00:00:00.000Z'),
      };
    });

    const step = makeStep({
      name: 'implement',
      persona: 'coder',
      instruction: 'Plan the next follow-up action.',
      structuredOutput: {
        schemaRef: 'test-result',
        schema: {
          type: 'object',
          properties: {
            result: { type: 'string' },
          },
          required: ['result'],
          additionalProperties: false,
        },
      },
    });
    const deps = makeDeps(cwd, runPaths, { provider: 'claude', model: 'sonnet' });
    const executor = new StepExecutor(deps);
    const state = makeState();

    await expect(
      executor.runNormalStep(
        step,
        state,
        'test task',
        5,
        vi.fn(),
        prepared('Plan the next follow-up action.'),
        undefined,
      ),
    ).rejects.toThrow('Step "implement" requires structured_output for provider "claude"');
  });

  it('native structured output 対応 provider でも required 欠落を通さない', async () => {
    vi.mocked(runAgent).mockImplementation(async (_persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: 'system prompt',
        userInstruction: prompt,
      });
      return {
        persona: 'coder',
        status: 'done',
        content: 'plain text response',
        structuredOutput: {},
        timestamp: new Date('2026-04-01T00:00:00.000Z'),
      };
    });

    const step = makeStep({
      name: 'implement',
      persona: 'coder',
      instruction: 'Plan the next follow-up action.',
      structuredOutput: {
        schemaRef: 'test-result',
        schema: {
          type: 'object',
          properties: {
            result: { type: 'string' },
          },
          required: ['result'],
          additionalProperties: false,
        },
      },
    });
    const deps = makeDeps(cwd, runPaths, { provider: 'claude', model: 'sonnet' });
    const executor = new StepExecutor(deps);
    const state = makeState();

    await expect(
      executor.runNormalStep(
        step,
        state,
        'test task',
        5,
        vi.fn(),
        prepared('Plan the next follow-up action.'),
        undefined,
      ),
    ).rejects.toThrow('Step "implement" requires structured_output for provider "claude": $.result is required');
  });

  it('native structured output 対応 provider でも additionalProperties false を強制する', async () => {
    vi.mocked(runAgent).mockImplementation(async (_persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: 'system prompt',
        userInstruction: prompt,
      });
      return {
        persona: 'coder',
        status: 'done',
        content: 'plain text response',
        structuredOutput: {
          result: 'ok',
          extra: true,
        },
        timestamp: new Date('2026-04-01T00:00:00.000Z'),
      };
    });

    const step = makeStep({
      name: 'implement',
      persona: 'coder',
      instruction: 'Plan the next follow-up action.',
      structuredOutput: {
        schemaRef: 'test-result',
        schema: {
          type: 'object',
          properties: {
            result: { type: 'string' },
          },
          required: ['result'],
          additionalProperties: false,
        },
      },
    });
    const deps = makeDeps(cwd, runPaths, { provider: 'claude', model: 'sonnet' });
    const executor = new StepExecutor(deps);
    const state = makeState();

    await expect(
      executor.runNormalStep(
        step,
        state,
        'test task',
        5,
        vi.fn(),
        prepared('Plan the next follow-up action.'),
        undefined,
      ),
    ).rejects.toThrow(
      'Step "implement" requires structured_output for provider "claude": $.extra is not allowed by the schema',
    );
  });
});

describe('StepExecutor dynamic facet integration', () => {
  it('includes selected dynamic facet checks in Phase 1 and rejects a missing pool', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'takt-df-'));
    const runPaths = buildRunPaths(cwd, 'test-run');
    mkdirSync(join(cwd, runPaths.contextPolicyRel), { recursive: true });
    mkdirSync(join(cwd, runPaths.contextKnowledgeRel), { recursive: true });
    try {
      const step = makeStep({
        name: 'fix',
        personaDisplayName: 'coder',
        instruction: 'Fix',
        dynamicFacets: { pool: 'fix', maxSelected: 4 },
      });
      const pool = {
        name: 'fix',
        candidates: [
          {
            id: 'backend',
            description: 'backend',
            policyRefs: [],
            knowledgeRefs: [],
            resolvedPolicyContents: [],
            resolvedKnowledgeContents: [],
          },
        ],
      };
      const coordinator = {
        resolveDynamicFacets: vi.fn().mockResolvedValue({
          selectedIds: ['backend'],
          effectivePolicyContents: ['policy-content'],
          effectiveKnowledgeContents: ['knowledge-content'],
          machineCheckIds: ['project/selected-check'],
          snapshot: {
            identity: 'id',
            step_name: 'fix',
            round: 1,
            selected_ids: ['backend'],
            selected_policy_refs: [],
            selected_knowledge_refs: [],
            rationale: 'r',
          },
        }),
      };
      const getFacetPool = vi.fn().mockReturnValue(pool);
      const deps: StepExecutorDeps = {
        optionsBuilder: {
          buildProgressNotesRequest: vi.fn(),
          buildAgentOptions: vi.fn().mockReturnValue({}),
          buildPhaseRunnerContext: vi.fn().mockReturnValue({ childProcessEnv: undefined }),
          resolveStepProviderModel: vi.fn().mockReturnValue({ provider: 'cursor', model: undefined }),
        } as unknown as StepExecutorDeps['optionsBuilder'],
        getCwd: () => cwd,
        getProjectCwd: () => cwd,
        getReportDir: () => '.takt/reports',
        getRunPaths: () => runPaths,
        getFailureDir: () => join(runPaths.runRootAbs, 'failures'),
        getLanguage: () => undefined,
        getInteractive: () => false,
        getWorkflowSteps: () => [{ name: 'fix' }],
        getWorkflowName: () => 'test-workflow',
        getTask: () => 'task',
        getWorkflowRules: () => undefined,
        getInheritedReportInputs: () => undefined,
        resolveDeclaredReportInputs: () => undefined,
        getRetryNote: () => undefined,
        getReviewScope: () => ({ kind: 'not_a_git_repository' } as const),
        structuredOutputNormalizers: createStructuredOutputNormalizerRegistry([]),
        dynamicFacetSelectorCoordinator: coordinator as unknown as StepExecutorDeps['dynamicFacetSelectorCoordinator'],
        getFacetPool,
        executionProvider: 'cursor',
        executionModel: undefined,
        emitEvent: vi.fn(),
        recordSynthesizedAgentUsage: vi.fn(),
        getRunId: () => 'test-run',
        getRunPathNamespace: () => [],
        companionEnabled: false,
        companionReviewMode: 'completion',
      };
      const executor = new StepExecutor(deps);
      const state = makeState();
      const prepared = await executor.prepareNormalStepExecution(step, state, 'task', 5, 1);

      expect(coordinator.resolveDynamicFacets).toHaveBeenCalledWith(
        step,
        state,
        'task',
        pool,
        { stepIteration: 1 },
      );
      expect(prepared.executableStep.policyContents?.map(({ content }) => content)).toEqual(['policy-content']);
      expect(prepared.executableStep.knowledgeContents).toEqual([{ content: 'knowledge-content' }]);
      const results = prepared.phase1Instruction.match(/^\{\n(?=  "current_step":)[\s\S]*?^\}$/m);
      expect(results?.[0]).toBeDefined();
      expect(JSON.parse(results![0]!)).toMatchObject({
        current_results: [{ check_id: 'project/selected-check', status: 'NOT_RUN', attempts: [] }],
      });

      getFacetPool.mockReturnValueOnce(undefined);
      await expect(
        executor.prepareNormalStepExecution(step, state, 'task', 5, 1),
      ).rejects.toThrow('Configuration error: step "fix" references unknown facet pool "fix"');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
