import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { stringify as stringifyYaml } from 'yaml';
import type { AgentResponse, NormalAgentWorkflowStep, WorkflowConfig, WorkflowStep } from '../core/models/index.js';
import type { ReportPhaseRunnerContext } from '../core/workflow/phase-runner.js';
import type { LegacyProviderEnvironmentInput } from '../infra/config/runtime-provider/environment.js';

vi.mock('../agents/runner.js', () => ({ runAgent: vi.fn() }));

vi.mock('../core/workflow/evaluation/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/workflow/evaluation/index.js')>();
  const { MockRuleEvaluator } = await import('./rule-evaluator-test-double.js');
  return { ...actual, RuleEvaluator: MockRuleEvaluator };
});

vi.mock('../core/workflow/phase-runner.js', () => ({
  runReportPhase: vi.fn().mockResolvedValue(undefined),
  runStatusJudgmentPhase: vi.fn().mockResolvedValue({ label: 'approved', method: 'structured_output' }),
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  generateReportDir: vi.fn().mockReturnValue('test-report-dir'),
}));

import { runAgent } from '../agents/runner.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { OptionsBuilder } from '../core/workflow/engine/OptionsBuilder.js';
import { runReportPhase, runStatusJudgmentPhase } from '../core/workflow/phase-runner.js';
import { COMPLETION_RETRY_JUDGE_NAME } from '../core/workflow/completion-retry.js';
import { resolveCompiledProviderEnvironment } from '../infra/config/runtime-provider/provider-environment.js';
import { SessionDiscardedBeforeDispatch } from '../shared/types/session-dispatch.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';
import { mockRuleEvaluation } from './rule-evaluator-test-double.js';
import {
  applyDefaultMocks,
  cleanupWorkflowEngine,
  createTestTmpDir,
  makeResponse,
  makeRule,
  makeStep,
} from './engine-test-helpers.js';

const completion = {
  minRetry: 0,
  maxRetry: 1,
  retryInstruction: 'Recheck the identified gaps.',
};

function reviewStep(name: string, overrides: Partial<NormalAgentWorkflowStep> = {}): WorkflowStep {
  return makeStep(name, {
    completionRetry: completion,
    outputContracts: [{ name: `${name}.md`, format: name, useJudge: false }],
    rules: [makeRule('approved', 'COMPLETE')],
    ...overrides,
  });
}

function normalConfig(step: WorkflowStep): WorkflowConfig {
  return {
    name: 'review-completion-normal',
    maxSteps: 1,
    initialStep: step.name,
    steps: [step],
  };
}

function holdResponse<T>(value: T): { promise: Promise<T>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<T>((resolve) => {
    release = () => resolve(value);
  });
  return { promise, release };
}

function reviewerResponse(persona: string, content: string, sessionId: string): AgentResponse {
  return makeResponse({ persona, content, sessionId });
}

function reviewerResponseWithoutSession(persona: string, content: string): AgentResponse {
  return {
    persona,
    status: 'done',
    content,
    timestamp: new Date(),
  };
}

function judgeResponse(complete: boolean): AgentResponse {
  return makeResponse({
    persona: 'review-completion-judge',
    content: 'decision',
    sessionId: 'must-not-be-reused',
    structuredOutput: {
      complete,
      reason: complete ? 'closed' : 'missing consumer',
      missing_paths: complete ? [] : [{
        path: 'consumer.ts',
        reason: 'not inspected',
      }],
    },
  });
}

describe('WorkflowEngine completion retry wiring', () => {
  let cwd: string;
  let engine: WorkflowEngine | undefined;

  beforeEach(() => {
    vi.resetAllMocks();
    applyDefaultMocks();
    vi.mocked(mockRuleEvaluation).mockReturnValue({ index: 0, method: 'phase3_tag' });
    cwd = createTestTmpDir();
  });

  afterEach(() => {
    cleanupWorkflowEngine(engine);
    if (existsSync(cwd)) rmSync(cwd, { recursive: true, force: true });
  });

  it('runs the normal reviewer and fresh judge twice for min_retry and reports the latest session', async () => {
    const step = reviewStep('reviewer', {
      completionRetry: { ...completion, minRetry: 1 },
    });
    engine = new WorkflowEngine(normalConfig(step), cwd, 'task', { projectCwd: cwd, provider: 'mock' });
    let reviewerCalls = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') {
        expect(options.sessionId).toBeUndefined();
        expect(options.onStream).toEqual(expect.any(Function));
        expect(options.onActivity).toEqual(expect.any(Function));
        return judgeResponse(true);
      }
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      reviewerCalls++;
      expect(options.sessionId).toBe(reviewerCalls === 1 ? undefined : 'review-session-1');
      return reviewerResponse(String(persona), `review-${reviewerCalls}`, `review-session-${reviewerCalls}`);
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(reviewerCalls).toBe(2);
    expect(vi.mocked(runAgent).mock.calls.filter(([, , options]) => (
      options.internalAgentName === 'review-completion-judge'
    ))).toHaveLength(2);
    expect(runReportPhase).toHaveBeenCalledOnce();
    const phase2 = vi.mocked(runReportPhase).mock.calls[0]![2] as ReportPhaseRunnerContext;
    expect(phase2.getSessionId(phase2.resolveSessionKey(step))).toBe('review-session-2');
  });

  it('passes external run context directories to the Phase 3 completion judge', async () => {
    const cloneCwd = join(cwd, 'clone');
    mkdirSync(cloneCwd, { recursive: true });
    const step = reviewStep('reviewer', { completionRetry: { ...completion, maxRetry: 0 } });
    engine = new WorkflowEngine(normalConfig(step), cloneCwd, 'task', {
      projectCwd: cwd,
      provider: 'opencode',
      model: 'opencode/probe',
      runPathsDirectory: join(cwd, '.takt', 'runs'),
      reportDirName: 'external-run-context',
    });
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === COMPLETION_RETRY_JUDGE_NAME) return judgeResponse(true);
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      return reviewerResponse(String(persona), 'review', 'review-session');
    });

    await expect(engine.run()).resolves.toMatchObject({ status: 'completed' });

    const judgeCall = vi.mocked(runAgent).mock.calls.find(([, , options]) => (
      options.internalAgentName === COMPLETION_RETRY_JUDGE_NAME
    ));
    expect(judgeCall?.[2].openCodeExternalDirectories).toEqual([
      realpathSync(join(cwd, '.takt', 'runs', 'external-run-context', 'context')),
    ]);
  });

  it('loads the review-completion judge runtime seat through to the common transport', async () => {
    const step = reviewStep('reviewer', {
      provider: 'mock',
      providerSpecified: true,
      completionRetry: { ...completion, maxRetry: 0 },
    });
    mkdirSync(join(cwd, '.takt'), { recursive: true });
    writeFileSync(join(cwd, '.takt', 'runtime.yaml'), stringifyYaml({
      version: 1,
      provider: {
        defaults: { profile: 'default' },
        profiles: {
          default: { provider: 'mock', model: 'default-model' },
          judge: {
            provider: 'claude',
            model: 'judge-model',
            permission_mode: 'readonly',
            options: { allowed_tools: ['Read'] },
          },
        },
        targets: {
          internal_agents: {
            'review-completion-judge': { profile: 'judge' },
          },
        },
      },
    }));
    const legacy: LegacyProviderEnvironmentInput = {
      provider: 'mock',
      providerSource: 'default',
      model: undefined,
      modelSource: 'default',
      personaProviders: undefined,
      providerRouting: undefined,
      autoRouting: undefined,
      providerOptions: undefined,
    };
    const environment = resolveCompiledProviderEnvironment({
      projectCwd: cwd,
      legacy,
      legacySignals: [],
    });
    expect(environment.internalAgents?.completionRetryJudge).toEqual({
      provider: 'claude',
      model: 'judge-model',
      permissionMode: 'readonly',
      providerOptions: { claude: { allowedTools: ['Read'] } },
    });
    engine = new WorkflowEngine(normalConfig(step), cwd, 'task', {
      projectCwd: cwd,
      provider: environment.provider,
      providerSource: environment.providerSource,
      model: environment.model,
      modelSource: environment.modelSource,
      providerOptions: environment.providerOptions,
      providerPermissionMode: environment.permissionMode,
      internalAgentSeats: environment.internalAgents,
    });
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') {
        expect(options.sessionId).toBeUndefined();
        expect(options.resolvedExecution).toEqual({
          provider: 'claude',
          model: 'judge-model',
          permissionMode: 'readonly',
          providerOptions: { claude: { allowedTools: ['Read'] } },
        });
        expect(options.allowedTools).toEqual(['Read']);
        expect(options.failureDir).toContain('.takt');
        return judgeResponse(true);
      }
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      return reviewerResponse(String(persona), 'review', 'review-session');
    });

    await expect(engine.run()).resolves.toMatchObject({ status: 'completed' });
  });

  it.each([undefined, 'selected-model'])(
    'preserves the selected review-completion judge profile model %s through execution',
    async (model) => {
      const step = reviewStep('reviewer', {
        provider: 'mock',
        providerSpecified: true,
        completionRetry: { ...completion, maxRetry: 0 },
      });
      mkdirSync(join(cwd, '.takt'), { recursive: true });
      writeFileSync(join(cwd, '.takt', 'runtime.yaml'), stringifyYaml({
        version: 1,
        provider: {
          defaults: { profile: 'base' },
          profiles: {
            base: { provider: 'codex', model: 'base-model' },
            selected: { provider: 'codex', ...(model === undefined ? {} : { model }) },
          },
          targets: { internal_agents: { 'review-completion-judge': { profile: 'selected' } } },
        },
      }));
      const environment = resolveCompiledProviderEnvironment({
        projectCwd: cwd,
        legacySignals: [],
        legacy: {
          provider: undefined, providerSource: 'default', model: undefined, modelSource: 'default',
          personaProviders: undefined, providerRouting: undefined, autoRouting: undefined,
          providerOptions: undefined,
        },
      });
      expect(environment.internalAgents?.completionRetryJudge).toBeDefined();
      engine = new WorkflowEngine(normalConfig(step), cwd, 'task', {
        projectCwd: cwd,
        provider: environment.provider,
        providerSource: environment.providerSource,
        model: environment.model,
        modelSource: environment.modelSource,
        internalAgentSeats: environment.internalAgents,
      });
      vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
        if (options.internalAgentName === 'review-completion-judge') {
          return judgeResponse(true);
        }
        options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
        return reviewerResponse(String(persona), 'review', 'review-session');
      });

      await expect(engine.run()).resolves.toMatchObject({ status: 'completed' });

      const judgeCalls = vi.mocked(runAgent).mock.calls.filter(([, , options]) => (
        options.internalAgentName === 'review-completion-judge'
      ));
      expect(judgeCalls).toHaveLength(1);
      const options = judgeCalls[0]![2];
      expect(options.resolvedExecution).toMatchObject({ provider: 'codex' });
      if (model === undefined) {
        expect(options.resolvedExecution?.model).toBeUndefined();
      } else {
        expect(options.resolvedExecution?.model).toBe('selected-model');
      }
    },
  );

  it('keeps the normal reviewer session when repeated same-session recovery succeeds', async () => {
    const step = reviewStep('reviewer');
    const delegatedUsage = vi.fn();
    engine = new WorkflowEngine(normalConfig(step), cwd, 'task', {
      projectCwd: cwd,
      provider: 'mock',
      onDelegatedAgentUsage: delegatedUsage,
    });
    let reviewerCalls = 0;
    let judgeCalls = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') {
        judgeCalls += 1;
        return judgeResponse(judgeCalls === 2);
      }
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      reviewerCalls += 1;
      expect(options.sessionId).toBe([
        undefined,
        'review-session',
        'review-session',
        'review-session',
      ][reviewerCalls - 1]);
      if (reviewerCalls === 1) {
        return reviewerResponse(String(persona), 'initial review', 'review-session');
      }
      return reviewerResponseWithoutSession(
        String(persona),
        reviewerCalls < 4 ? '  ' : 'fresh review',
      );
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(reviewerCalls).toBe(4);
    const reviewerUsage = delegatedUsage.mock.calls
      .filter(([context]) => context.step === step.name)
      .map(([, result]) => result.success);
    expect(reviewerUsage.length).toBeGreaterThan(0);
    expect(reviewerUsage).toEqual([true, true, true]);
    const phase2 = vi.mocked(runReportPhase).mock.calls[0]![2] as ReportPhaseRunnerContext;
    expect(phase2.getSessionId(phase2.resolveSessionKey(step))).toBe('review-session');
  });

  it('includes bounded repository source and diff in the judge prompt without relying on tools', async () => {
    execFileSync('git', ['init'], { cwd });
    // Match the runtime-data exclusion in a configured TAKT repository.
    mkdirSync(`${cwd}/.git/info`, { recursive: true });
    writeFileSync(`${cwd}/.git/info/exclude`, '.takt/runs/\n');
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd });
    writeFileSync(`${cwd}/review-target.ts`, 'export const version = 1;\n');
    execFileSync('git', ['add', 'review-target.ts'], { cwd });
    execFileSync('git', ['commit', '-m', 'base'], { cwd });
    writeFileSync(`${cwd}/review-target.ts`, 'export const version = 2;\n');
    const step = reviewStep('reviewer', {
      completionRetry: { ...completion, maxRetry: 0 },
    });
    engine = new WorkflowEngine(normalConfig(step), cwd, 'task', { projectCwd: cwd, provider: 'mock' });
    let judgeInstruction: string | undefined;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') {
        judgeInstruction = instruction;
        expect(options.allowedTools).toEqual(['Read', 'Glob', 'Grep']);
        return judgeResponse(true);
      }
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      return reviewerResponse(String(persona), 'review report', 'review-session');
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    const judgePayload = JSON.parse(judgeInstruction!.slice(judgeInstruction!.indexOf('{')));
    expect(judgePayload.code_evidence.files).toEqual([expect.objectContaining({
      path: 'review-target.ts',
      content: 'export const version = 2;\n',
    })]);
    expect(judgePayload.code_evidence.diff).toMatch(/-export const version = 1;[\s\S]*\+export const version = 2;/);
  });

  it('validates and adds a prior judge gap path to the next attempt evidence', async () => {
    execFileSync('git', ['init'], { cwd });
    mkdirSync(`${cwd}/.git/info`, { recursive: true });
    writeFileSync(`${cwd}/.git/info/exclude`, '.takt/runs/\n');
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd });
    writeFileSync(`${cwd}/review-target.ts`, 'export const version = 1;\n');
    writeFileSync(`${cwd}/consumer.ts`, 'export const consumer = true;\n');
    execFileSync('git', ['add', '.'], { cwd });
    execFileSync('git', ['commit', '-m', 'base'], { cwd });
    writeFileSync(`${cwd}/review-target.ts`, 'export const version = 2;\n');
    const step = reviewStep('reviewer');
    engine = new WorkflowEngine(normalConfig(step), cwd, 'task', { projectCwd: cwd, provider: 'mock' });
    const judgeInstructions: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') {
        judgeInstructions.push(instruction);
        return judgeInstructions.length === 1 ? makeResponse({
          persona: 'review-completion-judge',
          content: 'decision',
          structuredOutput: {
            complete: false,
            reason: 'consumer not checked',
            missing_paths: [{
              path: 'consumer.ts',
              reason: 'consumer path is unverified',
            }],
          },
        }) : judgeResponse(true);
      }
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      return reviewerResponse(String(persona), 'review report', 'review-session');
    });

    await engine.run();

    const secondPayload = JSON.parse(judgeInstructions[1]!.slice(judgeInstructions[1]!.indexOf('{')));
    expect(secondPayload.code_evidence.files).toEqual([
      expect.objectContaining({ path: 'review-target.ts' }),
    ]);
    expect(secondPayload.code_evidence.priorGapPaths).toEqual(['consumer.ts']);
    expect(judgeInstructions[1]).not.toContain('export const consumer = true');
  });

  it('retries a reviewer with no findings when metadata exposes an unvisited consumer', async () => {
    execFileSync('git', ['init'], { cwd });
    mkdirSync(`${cwd}/.git/info`, { recursive: true });
    writeFileSync(`${cwd}/.git/info/exclude`, '.takt/runs/\n');
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd });
    writeFileSync(`${cwd}/review-target.ts`, 'export const stableContract = 1;\n');
    writeFileSync(
      `${cwd}/consumer.ts`,
      'import { stableContract } from "./review-target.js";\nconst privateConsumerBody = stableContract;\n',
    );
    execFileSync('git', ['add', '.'], { cwd });
    execFileSync('git', ['commit', '-m', 'base'], { cwd });
    writeFileSync(`${cwd}/review-target.ts`, 'export const stableContract = 2;\n');
    const step = reviewStep('reviewer');
    engine = new WorkflowEngine(normalConfig(step), cwd, 'task', { projectCwd: cwd, provider: 'mock' });
    const judgeInstructions: string[] = [];
    let reviewerCalls = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') {
        judgeInstructions.push(instruction);
        const payload = JSON.parse(instruction.slice(instruction.indexOf('{')));
        const consumerWasDiscovered = payload.code_evidence.references.some(
          (reference: { path: string }) => reference.path === 'consumer.ts',
        );
        const reviewerCoveredConsumer = payload.review_result.includes('consumer.ts');
        return consumerWasDiscovered && !reviewerCoveredConsumer
          ? makeResponse({
            persona: 'review-completion-judge',
            content: 'decision',
            structuredOutput: {
              complete: false,
              reason: 'tracked consumer was not reviewed',
              missing_paths: [{
                path: 'consumer.ts',
                reason: 'metadata identifies an unvisited consumer',
              }],
            },
          })
          : judgeResponse(true);
      }
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      reviewerCalls += 1;
      return makeResponse({
        persona: String(persona),
        content: reviewerCalls === 1 ? 'changed target reviewed' : 'consumer.ts reviewed',
        sessionId: `review-session-${reviewerCalls}`,
        structuredOutput: { records: [] },
      });
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(reviewerCalls).toBe(2);
    const firstPayload = JSON.parse(judgeInstructions[0]!.slice(judgeInstructions[0]!.indexOf('{')));
    expect(firstPayload.code_evidence.references).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: 'consumer.ts',
        line: 1,
        relationKind: 'module_name',
        seed: 'review-target',
      }),
    ]));
    expect(judgeInstructions.join('\n')).not.toContain('privateConsumerBody');
  });

  it('keeps parallel reviewer completion episodes independent', async () => {
    const reviewerA = reviewStep('reviewer-a');
    const reviewerB = reviewStep('reviewer-b');
    const parent = makeStep('reviewers', {
      parallel: [reviewerA, reviewerB],
      rules: [makeRule('all("approved")', 'COMPLETE')],
    });
    const delegatedUsage = vi.fn();
    engine = new WorkflowEngine({
      name: 'review-completion-parallel',
      maxSteps: 1,
      initialStep: parent.name,
      steps: [parent],
    }, cwd, 'task', {
      projectCwd: cwd,
      provider: 'mock',
      onDelegatedAgentUsage: delegatedUsage,
    });
    const reviewerCalls = new Map<string, number>();
    const reviewerBSessions: Array<string | undefined> = [];
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') {
        return judgeResponse(!instruction.includes('reviewer-b-first'));
      }
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      const name = String(persona).includes('reviewer-a') ? 'reviewer-a' : 'reviewer-b';
      const count = (reviewerCalls.get(name) ?? 0) + 1;
      reviewerCalls.set(name, count);
      if (name === 'reviewer-b') {
        reviewerBSessions.push(options.sessionId);
        if (count === 1) {
          return reviewerResponse(name, `${name}-first`, `${name}-session-1`);
        }
        return reviewerResponseWithoutSession(name, count < 4 ? '  ' : `${name}-fresh`);
      }
      return reviewerResponse(name, `${name}-first`, `${name}-session-1`);
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(Object.fromEntries(reviewerCalls)).toEqual({ 'reviewer-a': 1, 'reviewer-b': 4 });
    expect(reviewerBSessions).toEqual([
      undefined,
      'reviewer-b-session-1',
      'reviewer-b-session-1',
      'reviewer-b-session-1',
    ]);
    const reviewerBUsage = delegatedUsage.mock.calls
      .filter(([context]) => context.step === 'reviewer-b')
      .map(([, result]) => result.success);
    expect(reviewerBUsage).toEqual([true, true, true, true]);
    expect(runReportPhase).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runReportPhase).mock.calls.map(([reportedStep]) => reportedStep.name).sort())
      .toEqual(['reviewer-a', 'reviewer-b']);
    const reviewerBPhase2 = vi.mocked(runReportPhase).mock.calls
      .find(([reportedStep]) => reportedStep.name === 'reviewer-b')![2] as ReportPhaseRunnerContext;
    expect(reviewerBPhase2.getSessionId(reviewerBPhase2.resolveSessionKey(reviewerB))).toBe('reviewer-b-session-1');
  });

  it('keeps a judge failure in Phase 2 without leaking it to response, state, or Phase 3', async () => {
    const step = reviewStep('reviewer', {
      completionRetry: { ...completion, maxRetry: 0 },
      rules: [makeRule('approved', 'COMPLETE'), makeRule('rejected', 'ABORT')],
    });
    engine = new WorkflowEngine(normalConfig(step), cwd, 'task', { projectCwd: cwd, provider: 'mock' });
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') throw new Error('judge unavailable');
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      return reviewerResponse(String(persona), 'authoritative report', 'review-session');
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    const phase2 = vi.mocked(runReportPhase).mock.calls[0]![2] as ReportPhaseRunnerContext;
    expect(phase2.completionRetryDiagnostic).toContain('judge_unavailable');
    const phase3 = vi.mocked(runStatusJudgmentPhase).mock.calls[0]![1];
    expect(phase3).not.toHaveProperty('completionRetryDiagnostic');
    expect(state.stepOutputs.get(step.name)?.content).toBe('authoritative report');
    expect(vi.mocked(runAgent).mock.calls.filter(([, , options]) => (
      options.internalAgentName !== 'review-completion-judge'
    ))).toHaveLength(1);
    expect(JSON.stringify([...state.structuredOutputs.values()])).not.toContain('judge_unavailable');
  });

  it('preserves a judge provider-resolution failure when usage cannot be attributed', async () => {
    const step = reviewStep('reviewer', {
      completionRetry: { ...completion, maxRetry: 0 },
    });
    const resolveStepProviderModel = OptionsBuilder.prototype.resolveStepProviderModel;
    const providerResolution = vi
      .spyOn(OptionsBuilder.prototype, 'resolveStepProviderModel')
      .mockImplementation(function (this: OptionsBuilder, candidate, runtime) {
        if (candidate.providerRoutingPersonaKey === COMPLETION_RETRY_JUDGE_NAME) {
          throw new Error('judge provider resolution failed');
        }
        return resolveStepProviderModel.call(this, candidate, runtime);
      });
    engine = new WorkflowEngine(normalConfig(step), cwd, 'task', { projectCwd: cwd, provider: 'mock' });
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      return reviewerResponse(String(persona), 'authoritative report', 'review-session');
    });

    const state = await engine.run().finally(() => providerResolution.mockRestore());

    expect(state.status).toBe('completed');
    const phase2 = vi.mocked(runReportPhase).mock.calls[0]![2] as ReportPhaseRunnerContext;
    expect(phase2.completionRetryDiagnostic).toContain('judge provider resolution failed');
    expect(phase2.completionRetryDiagnostic).not.toContain('has no resolved provider');
  });

  it('stops before the mandatory retry when min_retry is one and the judge stays unavailable', async () => {
    const step = reviewStep('reviewer', {
      completionRetry: { ...completion, minRetry: 1, maxRetry: 2 },
    });
    engine = new WorkflowEngine(normalConfig(step), cwd, 'task', { projectCwd: cwd, provider: 'mock' });
    let reviewerCalls = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') throw new Error('judge unavailable');
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      reviewerCalls++;
      return reviewerResponse(String(persona), `review-${reviewerCalls}`, `session-${reviewerCalls}`);
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(reviewerCalls).toBe(1);
    expect(state.stepOutputs.get(step.name)?.content).toBe('review-1');
    const phase2 = vi.mocked(runReportPhase).mock.calls[0]![2] as ReportPhaseRunnerContext;
    expect(phase2.completionRetryDiagnostic).toContain('judge_unavailable');
    expect(phase2.completionRetryDiagnostic).toContain('attempts: 1');
    expect(phase2.completionRetryDiagnostic).toContain('retries_used: 0');
  });

  it('fails soft at the engine boundary when the reviewer retry throws', async () => {
    const step = reviewStep('reviewer');
    engine = new WorkflowEngine(normalConfig(step), cwd, 'task', { projectCwd: cwd, provider: 'mock' });
    let reviewerCalls = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') return judgeResponse(false);
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      reviewerCalls++;
      if (reviewerCalls > 1) throw new Error('retry failed');
      return reviewerResponse(String(persona), 'latest valid report', 'review-session');
    });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.stepOutputs.get(step.name)?.content).toBe('latest valid report');
    const phase2 = vi.mocked(runReportPhase).mock.calls[0]![2] as ReportPhaseRunnerContext;
    expect(phase2.completionRetryDiagnostic).toContain('reviewer_retry_failed');
  });

  it.each([false, true])('pairs phase records when a completion retry is discarded before dispatch (parallel: %s)', async (parallel) => {
    const reviewer = reviewStep('reviewer');
    const entry = parallel
      ? makeStep('reviewers', { parallel: [reviewer], rules: [makeRule('all("approved")', 'COMPLETE')] })
      : reviewer;
    engine = new WorkflowEngine(normalConfig(entry), cwd, 'task', { projectCwd: cwd, provider: 'mock' });
    const starts: (string | undefined)[] = [];
    const completions: [string, string | undefined][] = [];
    engine.on('phase:start', (step, phase, _name, _instruction, _prompt, id) => {
      if (step.name === reviewer.name && phase === 1) starts.push(id);
    });
    engine.on('phase:complete', (step, phase, _name, _content, status, _error, id) => {
      if (step.name === reviewer.name && phase === 1) completions.push([status, id]);
    });
    const send = vi.fn();
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options, recovery) => {
      if (options.internalAgentName === COMPLETION_RETRY_JUDGE_NAME) return judgeResponse(send.mock.calls.length === 2);
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      if (options.sessionId === 'old') throw new SessionDiscardedBeforeDispatch(options.sessionId);
      send(options.sessionId, recovery?.failureReason);
      return send.mock.calls.length === 1
        ? reviewerResponse(String(persona), 'initial review', 'old')
        : reviewerResponse(String(persona), 'recovered review', 'fresh');
    });

    const result = await engine.run();

    expect(result.status).toBe('completed');
    expect(result.stepOutputs.get(reviewer.name)).toMatchObject({ content: 'recovered review', sessionId: 'fresh' });
    expect(send.mock.calls).toEqual([[undefined, undefined], [undefined, 'The previous session was discarded.']]);
    expect(new Set(starts).size).toBe(3);
    expect(completions).toEqual([['done', starts[0]], ['cancelled', starts[1]], ['done', starts[2]]]);
  });

  it.each([
    { parallel: false, maxRetry: 1, discard: true },
    { parallel: false, maxRetry: 2, discard: true },
    { parallel: true, maxRetry: 1, discard: true },
    { parallel: true, maxRetry: 2, discard: true },
    { parallel: false, maxRetry: 2, discard: false },
  ])('keeps the successful review after retry validation fails ($parallel, $maxRetry, $discard)', async ({
    parallel, maxRetry, discard,
  }) => {
    const sessionKey = JSON.stringify(['review-session-key', 'mock', 'test']);
    const reviewer = reviewStep('reviewer', {
      session: 'continue',
      sessionKey: 'review-session-key',
      completionRetry: { ...completion, maxRetry },
      structuredOutput: { schemaRef: 'review-result', schema: {
        type: 'object',
        properties: { accepted: { type: 'boolean' } },
        required: ['accepted'],
      } },
      rules: [makeRule('approved', parallel ? 'COMPLETE' : 'after-review')],
    });
    const initial = parallel ? makeStep('reviewers', {
      parallel: [reviewer],
      rules: [makeRule('all("approved")', 'after-review')],
    }) : reviewer;
    const after = makeStep('after-review', {
      session: 'continue',
      sessionKey: 'review-session-key',
      rules: [makeRule('approved', 'COMPLETE')],
    });
    const onSessionUpdate = vi.fn();
    engine = new WorkflowEngine({
      ...normalConfig(initial), maxSteps: 8, steps: [initial, after],
    }, cwd, 'task', { projectCwd: cwd, provider: 'mock', model: 'test', onSessionUpdate });

    const requestedSessions: Array<string | undefined> = [];
    const laterSessions: Array<string | undefined> = [];
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === COMPLETION_RETRY_JUDGE_NAME) return judgeResponse(false);
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      if (options.workflowMeta?.currentStep === 'after-review') {
        laterSessions.push(options.sessionId);
        return makeResponse({ sessionId: undefined });
      }
      requestedSessions.push(options.sessionId);
      if (requestedSessions.length === 1) {
        return makeResponse({
          content: 'latest valid report', sessionId: 'old', structuredOutput: { accepted: true },
        });
      }
      if (discard && requestedSessions.length === 2) {
        return makeResponse({ status: 'error', error: 'provider retry failed', content: '', sessionId: 'old' });
      }
      return makeResponse({ content: 'invalid review', sessionId: undefined, structuredOutput: { accepted: 42 } });
    });

    const state = await engine.run();

    const expectedSession = discard ? undefined : 'old';
    expect(state.status).toBe('completed');
    expect(requestedSessions).toEqual([
      undefined, 'old', ...Array.from({ length: maxRetry - 1 + Number(discard) }, () => expectedSession),
    ]);
    expect(laterSessions).toEqual([expectedSession]);
    expect(state.stepOutputs.get('reviewer')).toMatchObject({ content: 'latest valid report' });
    expect(state.stepOutputs.get('reviewer')?.sessionId).toBe(expectedSession);
    expect(onSessionUpdate.mock.calls.filter(([key]) => key === sessionKey)).toEqual(
      discard ? [[sessionKey, 'old'], [sessionKey, undefined]] : [[sessionKey, 'old']],
    );
    const phase2 = vi.mocked(runReportPhase).mock.calls[0]![2] as ReportPhaseRunnerContext;
    expect(phase2.completionRetryDiagnostic).toContain('reviewer_retry_failed');
    expect(phase2.completionRetryDiagnostic).toContain('invalid structured_output');
  });

  it.each([
    { mode: 'normal', resumedOn: 'completion retry' },
    { mode: 'parallel', resumedOn: 'completion retry' },
    { mode: 'parallel', resumedOn: 'initial attempt' },
  ])('aborts a $mode review when the fresh retry after refusal on the $resumedOn fails validation', async ({
    mode, resumedOn,
  }) => {
    const isInitialResume = resumedOn === 'initial attempt';
    const reviewer = reviewStep('reviewer', {
      session: 'continue',
      sessionKey: 'review-session-key',
      completionRetry: { ...completion, maxRetry: 2 },
      structuredOutput: {
        schemaRef: 'review-result',
        schema: { type: 'object', properties: { accepted: { type: 'boolean' } }, required: ['accepted'] },
      },
    });
    const entry = mode === 'parallel' ? makeStep('reviewers', {
      parallel: [reviewer],
      rules: [makeRule('all("approved")', 'COMPLETE'), makeRule('any("error")', 'reviewers')],
    }) : reviewer;
    engine = new WorkflowEngine({ ...normalConfig(entry), maxSteps: 4 }, cwd, 'task', {
      projectCwd: cwd, provider: 'mock', model: 'test',
      ...(isInitialResume ? { initialSessions: { '["review-session-key","mock","test"]': 'old' } } : {}),
    });
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    const completions: string[] = [];
    engine.on('phase:complete', (step, phase, _name, _content, status) => {
      if (step.name === reviewer.name && phase === 1) completions.push(status);
    });
    const reviewerResponses = [
      ...(isInitialResume ? [] : [
        makeResponse({ content: 'valid review', sessionId: 'old', structuredOutput: { accepted: true } }),
      ]),
      makeResponse({
        status: 'error', content: '', error: 'resume refused', sessionId: 'old',
        failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
      }),
      makeResponse({ content: 'invalid review', sessionId: undefined, structuredOutput: { accepted: 42 } }),
    ];
    const requestedSessions: Array<string | undefined> = [];
    const judge = vi.fn(() => judgeResponse(false));
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === COMPLETION_RETRY_JUDGE_NAME) return judge();
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      const response = reviewerResponses[requestedSessions.length];
      requestedSessions.push(options.sessionId);
      if (response === undefined) throw new Error('Unexpected reviewer retry');
      return response;
    });

    const state = await engine.run();

    expect(requestedSessions).toEqual(isInitialResume ? ['old', undefined] : [undefined, 'old', undefined]);
    expect(judge).toHaveBeenCalledTimes(isInitialResume ? 0 : 1);
    expect(state.status).toBe('aborted');
    expect(abort).toHaveBeenCalledWith(expect.anything(), expect.any(String), 'step_error', expect.anything());
    expect(state.stepOutputs.get(entry.name)).toMatchObject({ status: 'error' });
    expect(state.stepOutputs.get(reviewer.name)).toMatchObject({ status: 'error' });
    expect(completions).toEqual(isInitialResume ? ['error', 'error'] : ['done', 'error', 'error']);
    expect(runReportPhase).not.toHaveBeenCalled();
    expect(runStatusJudgmentPhase).not.toHaveBeenCalled();
  });

  it('propagates a parent abort raised during the reviewer retry', async () => {
    const controller = new AbortController();
    const step = reviewStep('reviewer');
    engine = new WorkflowEngine(normalConfig(step), cwd, 'task', {
      projectCwd: cwd,
      provider: 'mock',
      abortSignal: controller.signal,
    });
    let reviewerCalls = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      if (options.internalAgentName === 'review-completion-judge') return judgeResponse(false);
      options.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: instruction });
      reviewerCalls++;
      if (reviewerCalls > 1) {
        controller.abort(new Error('parent stopped'));
        const error = new Error('parent stopped');
        error.name = 'AbortError';
        throw error;
      }
      return reviewerResponse(String(persona), 'latest valid report', 'review-session');
    });

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(runReportPhase).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: 'invalid response resolves first', first: 'invalid-review', failWaiting: false },
    { scenario: 'valid response resolves first', first: 'valid-review', failWaiting: false },
    { scenario: 'valid retry arrives during cleanup', first: 'invalid-review', failWaiting: true },
    { scenario: 'invalid retry arrives during cleanup', first: 'valid-review', failWaiting: true },
    { scenario: 'both retries arrive during cleanup', first: undefined, failWaiting: true },
  ] as const)('settles parallel refusal recovery when $scenario', async ({ first, failWaiting }) => {
    const retries = [
      { name: 'invalid-review', accepted: 42, status: 'error' },
      { name: 'valid-review', accepted: true, status: 'done' },
    ].map(({ name, accepted, status }) => ({
      name, status,
      refusal: holdResponse(undefined),
      response: holdResponse(makeResponse({ content: name, structuredOutput: { accepted } })),
    }));
    const parallel = retries.map(({ name }) => makeStep(name, {
      session: 'continue', sessionKey: name,
      structuredOutput: {
        schemaRef: 'review-result',
        schema: { type: 'object', properties: { accepted: { type: 'boolean' } }, required: ['accepted'] },
      },
    }));
    const parent = makeStep('reviewers', {
      parallel, concurrency: 2,
      rules: [makeRule('all("approved")', 'COMPLETE'), makeRule('any("error")', 'reviewers')],
    });
    // The workflow tracer caches its first provider even after global deregistration.
    vi.resetModules();
    const { WorkflowEngine: IsolatedWorkflowEngine } = await import('../core/workflow/index.js');
    engine = new IsolatedWorkflowEngine({ ...normalConfig(parent), maxSteps: 4 }, cwd, 'task', {
      projectCwd: cwd, provider: 'mock', model: 'test',
      initialSessions: Object.fromEntries(retries.map(({ name }) => [`["${name}","mock","test"]`, `session-${name}`])),
      observability: { enabled: true, monitor: false, sessionLogExporter: false, usageEventsPhase: false },
    });
    const exporter = new InMemorySpanExporter();
    const exportSpans = vi.spyOn(exporter, 'export');
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    expect(trace.setGlobalTracerProvider(provider)).toBe(true);
    const shutdown = vi.spyOn(provider, 'shutdown');
    const disable = vi.spyOn(trace, 'disable');
    const completed = vi.fn();
    const aborted = vi.fn();
    engine.on('phase:complete', completed);
    engine.on('workflow:abort', aborted);

    const arrived = new Set<string>();
    vi.mocked(runAgent).mockImplementation(async (_persona, instruction, options) => {
      const retry = retries.find(({ name }) => instruction.includes(`Run ${name}`));
      if (retry === undefined) throw new Error('Unexpected parallel review prompt');
      const { name } = retry;
      options.onPromptResolved?.({ systemPrompt: name, userInstruction: instruction });
      if (options.sessionId === `session-${name}`) {
        await retry.refusal.promise;
        return makeResponse({
          status: 'error', error: 'resume refused', content: '',
          failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
        });
      }
      expect(options.sessionId).toBeUndefined();
      arrived.add(name);
      return retry.response.promise;
    });

    const retryCompletions = (name: string) => completed.mock.calls.filter(([step, phase, , , , , id]) => (
      step.name === name && phase === 1 && id === `${name}:1:1:2`
    ));
    const retrySpans = (name: string) => exportSpans.mock.calls.flatMap(([spans]) => spans).filter(({ attributes }) => (
      attributes['takt.phase.execution_id'] === `${name}:1:1:2`
    ));
    const waitingFailure = new Error('Timed out waiting for both fresh retries');
    const run = engine.run();
    const observeRecovery = async () => {
      try {
        for (const retry of retries) {
          if (!failWaiting || retry.name === first) retry.refusal.release();
        }
        if (failWaiting) {
          if (first !== undefined) await vi.waitFor(() => expect(arrived).toContain(first));
          await vi.waitFor(() => {
            if (arrived.size !== retries.length) throw waitingFailure;
          }, { timeout: 100 });
        }

        await vi.waitFor(() => expect(arrived.size).toBe(retries.length));
        for (const { name } of retries) {
          expect(retryCompletions(name)).toHaveLength(0);
          expect(retrySpans(name)).toHaveLength(0);
        }
        const earlier = retries.find(({ name }) => name === first)!;
        const later = retries.find(({ name }) => name !== first)!;
        earlier.response.release();
        await vi.waitFor(() => expect(retryCompletions(earlier.name)).toHaveLength(1));
        expect(retryCompletions(earlier.name)[0]?.[4]).toBe(earlier.status);
        expect(retrySpans(earlier.name).map(({ attributes }) => attributes['takt.phase.status'])).toEqual([earlier.status]);
        expect(retryCompletions(later.name)).toHaveLength(0);
        expect(retrySpans(later.name)).toHaveLength(0);
        expect(aborted).not.toHaveBeenCalled();
        later.response.release();
      } finally {
        for (const retry of retries) {
          retry.response.release();
          retry.refusal.release();
        }
        try {
          await run.catch(() => {});
          await provider.shutdown();
        } finally {
          trace.disable();
        }
      }
    };

    try {
      if (failWaiting) {
        await expect(observeRecovery()).rejects.toBe(waitingFailure);
      } else {
        await observeRecovery();
      }
      expect(shutdown).toHaveBeenCalledOnce();
      expect(disable).toHaveBeenCalledOnce();
      expect(shutdown).toHaveBeenCalledBefore(disable);
    } finally {
      shutdown.mockRestore();
      disable.mockRestore();
    }

    const state = await run;
    expect(state.status).toBe('aborted');
    expect(state.stepOutputs.get('valid-review')).toMatchObject({ status: 'done', content: 'valid-review' });
    for (const { name, status } of retries) {
      expect(retryCompletions(name).map((completion) => completion[4])).toEqual([status]);
      expect(retrySpans(name).map(({ attributes }) => attributes['takt.phase.status'])).toEqual([status]);
    }
    expect(aborted).toHaveBeenCalledOnce();
    expect(runAgent).toHaveBeenCalledTimes(4);
  });
});
