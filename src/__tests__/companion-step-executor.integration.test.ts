import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompanionFixPolicy } from '../core/models/companion-types.js';
import type { AgentResponse, CompanionReviewMode, NormalAgentWorkflowStep, WorkflowState } from '../core/models/types.js';
import type { CompanionDiffReader } from '../core/workflow/companion/diff-reader.js';
import { CompanionReviewQueue } from '../core/workflow/companion/review-queue.js';
import { CompanionStepRuntime } from '../core/workflow/companion/step-runtime.js';
import { StepExecutor, type StepExecutorDeps } from '../core/workflow/engine/StepExecutor.js';
import { buildInactivityAbortSignal } from '../core/workflow/engine/abort-signal.js';
import {
  recordWorkflowStepProviderActivity,
  recordWorkflowStepProviderEventActivity,
} from '../core/workflow/engine/step-deadline.js';
import { createStructuredOutputNormalizerRegistry } from '../core/workflow/engine/structured-output-normalizer.js';
import { buildRunPaths, type RunPaths } from '../core/workflow/run/run-paths.js';
import { runAgent } from '../agents/runner.js';
import { callMock, resetScenario, setMockScenario } from '../infra/mock/index.js';
import { loadWorkflowByIdentifier } from '../infra/config/index.js';
import type { LegacyProviderEnvironmentInput } from '../infra/config/runtime-provider/environment.js';
import { resolveRuntimeEnvironment } from '../infra/config/runtime-provider/provider-environment.js';
import { executeTaskWithResult } from '../features/tasks/execute/taskExecution.js';
import type { WorkflowExecutionEvent } from '../features/tasks/execute/types.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';
import { initializeGitFixture } from './helpers/git-fixture.js';
import { makeStep } from './test-helpers.js';

vi.mock('../agents/runner.js', () => ({ runAgent: vi.fn() }));

function state(): WorkflowState {
  return {
    workflowName: 'test-workflow',
    currentStep: 'implement',
    iteration: 1,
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

function runPaths(cwd: string): RunPaths {
  return buildRunPaths(cwd, 'test-run');
}

function diffReader(): CompanionDiffReader {
  return {
    readBaselineSha: vi.fn().mockResolvedValue('baseline'),
    readDiff: vi.fn().mockResolvedValue({
      status: 'ok',
      snapshot: {
        digest: 'empty',
        changedLines: 0,
        content: '',
        changedFiles: [],
        fileFingerprints: {},
        hunkFingerprints: {},
        omittedBytes: 0,
        truncated: false,
      },
    }),
  };
}

function reviewableDiffReader(): CompanionDiffReader {
  return {
    readBaselineSha: vi.fn().mockResolvedValue('baseline'),
    readDiff: vi.fn().mockResolvedValue({
      status: 'ok',
      snapshot: {
        digest: 'digest-1',
        changedLines: 1,
        content: '+const unsafe = true;\n',
        changedFiles: ['src/a.ts'],
        fileFingerprints: { 'src/a.ts': 'file-1' },
        hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
        omittedBytes: 0,
        truncated: false,
      },
    }),
  };
}

function deps(input: {
  cwd: string;
  paths: RunPaths;
  companionEnabled: boolean;
  companionReviewMode?: CompanionReviewMode;
  companionFixPolicy?: CompanionFixPolicy;
  companionDiffReader: CompanionDiffReader;
  emitEvent: StepExecutorDeps['emitEvent'];
}): StepExecutorDeps {
  return {
    optionsBuilder: {
      buildWorkflowMeta: vi.fn<StepExecutorDeps['optionsBuilder']['buildWorkflowMeta']>((step) => ({
        workflowName: 'test-workflow',
        currentStep: step.name,
      })),
      buildProgressNotesRequest: vi.fn(),
      buildAgentOptions: vi.fn().mockReturnValue({
        cwd: input.cwd,
        resolvedExecution: {
          provider: 'mock',
          model: undefined,
          providerOptions: undefined,
          permissionMode: 'edit',
        },
      }),
      buildProviderCallCallbacks: vi.fn().mockReturnValue({ finish: vi.fn() }),
      buildPhaseRunnerContext: vi.fn().mockReturnValue({ childProcessEnv: undefined }),
      resolveStepProviderModel: vi.fn().mockReturnValue({ provider: 'mock', model: undefined }),
    },
    getCwd: () => input.cwd,
    getProjectCwd: () => input.cwd,
    getReportDir: () => input.paths.reportsRel,
    getRunPaths: () => input.paths,
    getFailureDir: () => join(input.paths.runRootAbs, 'failures'),
    getLanguage: () => 'en',
    getInteractive: () => false,
    getWorkflowSteps: () => [{ name: 'implement' }],
    getWorkflowName: () => 'test-workflow',
    getTask: () => 'task',
    getWorkflowDescription: () => undefined,
    getInheritedReportInputs: () => undefined,
    resolveDeclaredReportInputs: () => undefined,
    getRetryNote: () => undefined,
    getReviewScope: () => ({ kind: 'not_a_git_repository' }),
    structuredOutputNormalizers: createStructuredOutputNormalizerRegistry([]),
    executionProvider: 'mock',
    executionModel: undefined,
    emitEvent: input.emitEvent,
    recordSynthesizedAgentUsage: vi.fn(),
    getRunId: () => 'test-run',
    getRunPathNamespace: () => [],
    companionEnabled: input.companionEnabled,
    companionReviewMode: input.companionReviewMode ?? 'completion',
    companionFixPolicy: input.companionFixPolicy ?? 'single',
    companionDefinitions: {
      reviewer: {
        name: 'reviewer',
        description: 'review',
        instruction: 'review',
        intervalMs: 60_000,
      },
      moderator: {
        name: 'moderator',
        description: 'moderate',
        instruction: 'moderate',
        intervalMs: 60_000,
      },
    },
    companionProviders: {
      reviewer: { provider: 'mock' },
      moderator: { provider: 'mock' },
    },
    companionDiffReader: input.companionDiffReader,
    onPhaseStart: vi.fn(),
    onPhaseComplete: vi.fn(),
    onJudgeStage: vi.fn(),
  } as unknown as StepExecutorDeps;
}

describe('companion StepExecutor lifecycle', () => {
  let cwd: string;
  let paths: RunPaths;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'companion-step-executor-'));
    paths = runPaths(cwd);
    mkdirSync(paths.contextPreviousResponsesAbs, { recursive: true });
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: 'system', userInstruction: prompt });
      return callMock(options.internalAgentName ?? persona ?? 'default', prompt, options);
    });
  });

  afterEach(() => {
    resetScenario();
    rmSync(cwd, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it.each([false, true])('records only the sent Companion follow-up (discarded before dispatch: %s)', async (discard) => {
    const initialUsage = { inputTokens: 60, outputTokens: 40, totalTokens: 100, usageMissing: false };
    const followUpUsage = { inputTokens: 120, outputTokens: 80, totalTokens: 200, usageMissing: false };
    const workflowState = state();
    const step = makeStep({ name: 'implement', persona: 'coder', instruction: 'Implement.',
      companion: { fixed: ['reviewer'], pool: [] }, rules: [] }) as NormalAgentWorkflowStep;
    const executorDeps = deps({ cwd, paths, companionEnabled: true,
      companionDiffReader: reviewableDiffReader(), emitEvent: vi.fn() });
    const executor = new StepExecutor(executorDeps);
    const runtime = await executor.createCompanionRuntime(step, 'task', workflowState);
    const initialResponse: AgentResponse = { persona: 'coder', status: 'done', content: 'initial',
      timestamp: new Date(), sessionId: 'initial', providerUsage: initialUsage };
    const recordUsage = vi.fn();
    const discardSession = vi.fn();
    let discarded = false;
    recordUsage(true, initialResponse.providerUsage);
    setMockScenario([
      { persona: 'reviewer', status: 'done', content: 'reviewed', structuredOutput: {
        findings: [{ severity: 'must_fix', file: 'src/a.ts', line: 1, finding: 'Fix the path.' }], notes: null,
      } },
      { persona: 'coder', status: 'done', content: 'fixed' },
    ]);
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options, recovery) => {
      options.onPromptResolved?.({ systemPrompt: 'system', userInstruction: prompt });
      if (discard && persona === 'coder') {
        if (options.sessionId === 'initial') {
          discarded = true;
          options.validateSessionForDispatch?.(options.sessionId);
          throw new Error('Expected dispatch validation to stop the discarded session');
        }
        expect(options.sessionId).toBeUndefined();
        expect(recovery?.failureReason).toBe('The previous session was discarded.');
      }
      const result = await callMock(options.internalAgentName ?? persona ?? 'default', prompt, options);
      return persona === 'coder' ? { ...result, providerUsage: followUpUsage } : result;
    });
    let sequence = 2;
    try {
      const result = await executor.completeCompanionReview({
        phase1Instruction: 'Implement.', phase1RecoveryInstruction: 'Implement.',
        eventStep: step, executableStep: step, state: workflowState, initialResponse,
        usageOwner: 'caller', agentOptions: { cwd }, companionRuntime: runtime,
        providerInfo: { provider: 'mock', model: undefined }, nextSequence: () => sequence++,
        resolveSessionId: (id) => discarded && id === 'initial' ? undefined : id,
        discardSession, abortSignal: undefined, recordUsage,
      });
      expect(result.response.content).toBe('fixed');
      expect(recordUsage.mock.calls).toEqual([[true, initialUsage], [true, followUpUsage]]);
      expect(discardSession.mock.calls).toEqual(discard ? [['initial']] : []);
      const starts = vi.mocked(executorDeps.onPhaseStart!).mock.calls.map((args) => args[5]);
      const completions = vi.mocked(executorDeps.onPhaseComplete!).mock.calls.map((args) => [args[4], args[6]]);
      expect(completions).toEqual(discard ? [['cancelled', starts[0]], ['done', starts[1]]] : [['done', starts[0]]]);
      expect(new Set(starts).size).toBe(discard ? 2 : 1);
    } finally {
      runtime?.[Symbol.dispose]();
    }
  });

  it('does not create or wait for a runtime when companion is disabled', async () => {
    const reader = diffReader();
    const emitEvent = vi.fn();
    const workflowState = state();
    const step = makeStep({
      name: 'implement',
      persona: 'coder',
      instruction: 'Implement.',
      companion: { fixed: ['reviewer'], pool: [] },
      rules: [],
    });

    const result = await new StepExecutor(deps({
      cwd,
      paths,
      companionEnabled: false,
      companionDiffReader: reader,
      emitEvent,
    })).runNormalStep(step, workflowState, 'task', 5, vi.fn(), { text: 'Implement.', injectedReports: [], reviewScope: { kind: 'not_a_git_repository' } });

    expect(result.response.status).toBe('done');
    expect(workflowState.companion).toBeUndefined();
    expect(reader.readBaselineSha).not.toHaveBeenCalled();
    expect(reader.readDiff).not.toHaveBeenCalled();
    expect(emitEvent).toHaveBeenCalledWith('companion:review_skipped', expect.objectContaining({
      reason: 'companion_disabled',
    }));
  });

  it('fails before companion startup when workflow assignment cannot be built', async () => {
    const reader = diffReader();
    const emitEvent = vi.fn();
    const workflowState = state();
    const executorDeps = deps({ cwd, paths, companionEnabled: true, companionDiffReader: reader, emitEvent });
    const assignmentError = new Error('Workflow prompt tree has no matching step');
    vi.mocked(executorDeps.optionsBuilder.buildWorkflowMeta).mockImplementation(() => {
      throw assignmentError;
    });
    const createRuntime = vi.spyOn(CompanionStepRuntime, 'create');

    await expect(new StepExecutor(executorDeps).createCompanionRuntime({
      name: 'implement',
      personaDisplayName: 'Coder',
      instruction: 'Implement.',
      companion: { fixed: ['reviewer'], pool: [] },
    }, 'task', workflowState)).rejects.toBe(assignmentError);

    expect(createRuntime).not.toHaveBeenCalled();
    expect(reader.readBaselineSha).not.toHaveBeenCalled();
    expect(workflowState.companion).toBeUndefined();
    expect(emitEvent).not.toHaveBeenCalled();
  });

  it('propagates runtime.yaml live mode from the task entry to a live commit review', async () => {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'value.ts'), 'export const value = 1;\n', 'utf8');
    initializeGitFixture(cwd, ['src/value.ts']);
    mkdirSync(join(cwd, '.takt', 'workflows'), { recursive: true });
    mkdirSync(join(cwd, '.takt', 'companions'), { recursive: true });
    writeFileSync(join(cwd, '.takt', 'companions', 'reviewer.yaml'), [
      'name: reviewer',
      'description: Review implementation changes',
      'interval_ms: 60000',
    ].join('\n'), 'utf8');
    writeFileSync(join(cwd, '.takt', 'runtime.yaml'), [
      'version: 1',
      'companion:',
      '  enabled: true',
      '  review_mode: live',
      'provider:',
      '  defaults:',
      '    profile: default',
      '  profiles:',
      '    default:',
      '      provider: mock',
      '      model: mock-model',
      '    reviewer:',
      '      provider: mock',
      '      model: mock-model',
      '  targets:',
      '    companions:',
      '      reviewer:',
      '        profile: reviewer',
    ].join('\n'), 'utf8');
    writeFileSync(join(cwd, '.takt', 'workflows', 'task-live.yaml'), [
      'name: task-live',
      'initial_step: implement',
      'max_steps: 1',
      'steps:',
      '  - name: implement',
      '    persona: coder',
      '    instruction: Implement the requested change.',
      '    edit: true',
      '    allow_git_commit: true',
      '    companion: [reviewer]',
      '    rules:',
      '      - condition: done',
      '        next: COMPLETE',
    ].join('\n'), 'utf8');

    expect(loadWorkflowByIdentifier('task-live', cwd)?.steps[0]).toMatchObject({
      companion: { fixed: ['reviewer'] },
      allowGitCommit: true,
    });
    const resolvedEnvironment = resolveRuntimeEnvironment({
      projectCwd: cwd,
      executionCwd: cwd,
      legacy: {
        provider: undefined,
        providerSource: 'default',
        model: undefined,
        modelSource: 'default',
        personaProviders: undefined,
        providerRouting: undefined,
        autoRouting: undefined,
        providerOptions: undefined,
      } satisfies LegacyProviderEnvironmentInput,
      legacySignals: [],
    });
    expect(resolvedEnvironment.companionEnabled).toBe(true);
    expect(resolvedEnvironment.companionReviewMode).toBe('live');
    setMockScenario([{
      persona: 'reviewer',
      status: 'done',
      content: 'reviewed',
      structuredOutput: { findings: [], notes: null },
    }]);
    let coderReleased!: () => void;
    const coderGate = new Promise<void>((resolve) => { coderReleased = resolve; });
    let coderReturned = false;
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: 'system', userInstruction: prompt });
      if (persona === 'coder') {
        writeFileSync(join(cwd, 'src', 'value.ts'), 'export const value = 2;\n', 'utf8');
        options?.onStream?.({
          type: 'tool_use',
          data: {
            tool: 'Bash',
            input: { command: 'git commit -am "change"' },
            id: 'commit-1',
          },
        });
        await coderGate;
        coderReturned = true;
        return {
          persona: 'coder',
          status: 'done',
          content: 'implemented',
          timestamp: new Date(),
        };
      }
      return callMock(options?.internalAgentName ?? persona ?? 'default', prompt, options);
    });
    const events: WorkflowExecutionEvent[] = [];
    let taskPromise: ReturnType<typeof executeTaskWithResult> | undefined;

    try {
      taskPromise = executeTaskWithResult({
        task: 'Implement the requested change.',
        cwd,
        projectCwd: cwd,
        workflowIdentifier: 'task-live',
        outputMode: 'silent',
        eventSink: (event) => { events.push(event); },
      });
      let taskError: unknown;
      const taskOutcome = taskPromise.then(
        (result) => ({ result }),
        (error: unknown) => {
          taskError = error;
          return { error };
        },
      );

      await vi.waitFor(async () => {
        if (taskError !== undefined) throw taskError;
        expect(events).toEqual(expect.arrayContaining([
          expect.objectContaining({
            type: 'companion',
            action: 'review_round',
            reviewMode: 'live',
            trigger: 'commit',
          }),
        ]));
      }, { timeout: 30_000 });
      expect(coderReturned).toBe(false);
      coderReleased();
      const outcome = await taskOutcome;
      if ('error' in outcome) throw outcome.error;
      const result = outcome.result;

      expect(result.success).toBe(true);
      expect(events.filter((event) => (
        event.type === 'companion' && event.action === 'review_round'
      ))).toHaveLength(1);
    } finally {
      coderReleased();
      await taskPromise?.catch(() => undefined);
    }
  });

  it.each([
    {
      label: 'explicit loop policy',
      fixPolicyYaml: '  fix_policy: loop\n',
      expectedRoundsPerStep: 2,
    },
    {
      label: 'default single policy',
      fixPolicyYaml: '',
      expectedRoundsPerStep: 1,
    },
  ])('propagates runtime.yaml companion policy through the main and child workflow execution path ($label)', async ({
    fixPolicyYaml,
    expectedRoundsPerStep,
  }) => {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'root.ts'), 'export const root = 0;\n', 'utf8');
    writeFileSync(join(cwd, 'src', 'child.ts'), 'export const child = 0;\n', 'utf8');
    initializeGitFixture(cwd, ['src/root.ts', 'src/child.ts']);
    mkdirSync(join(cwd, '.takt', 'workflows'), { recursive: true });
    mkdirSync(join(cwd, '.takt', 'companions'), { recursive: true });
    writeFileSync(join(cwd, '.takt', 'companions', 'reviewer.yaml'), [
      'name: reviewer',
      'description: Review implementation changes',
      'interval_ms: 60000',
    ].join('\n'), 'utf8');
    writeFileSync(join(cwd, '.takt', 'runtime.yaml'), [
      'version: 1',
      'companion:',
      '  enabled: true',
      '  review_mode: completion',
      fixPolicyYaml.trimEnd(),
      'provider:',
      '  defaults:',
      '    profile: default',
      '  profiles:',
      '    default:',
      '      provider: mock',
      '      model: mock-model',
      '    reviewer:',
      '      provider: mock',
      '      model: mock-model',
      '  targets:',
      '    companions:',
      '      reviewer:',
      '        profile: reviewer',
    ].filter((line) => line.length > 0).join('\n'), 'utf8');
    writeFileSync(join(cwd, '.takt', 'workflows', 'runtime-main-child.yaml'), [
      'name: runtime-main-child',
      'initial_step: implement',
      'max_steps: 3',
      'steps:',
      '  - name: implement',
      '    persona: coder',
      '    instruction: Implement the main workflow change.',
      '    edit: true',
      '    companion: [reviewer]',
      '    rules:',
      '      - condition: when(true)',
      '        next: delegate',
      '  - name: delegate',
      '    kind: workflow_call',
      '    call: child',
      '    rules:',
      '      - condition: COMPLETE',
      '        next: COMPLETE',
    ].join('\n'), 'utf8');
    writeFileSync(join(cwd, '.takt', 'workflows', 'child.yaml'), [
      'name: child',
      'subworkflow:',
      '  callable: true',
      'initial_step: implement',
      'max_steps: 1',
      'steps:',
      '  - name: implement',
      '    persona: coder',
      '    instruction: Implement the child workflow change.',
      '    edit: true',
      '    companion: [reviewer]',
      '    rules:',
      '      - condition: when(true)',
      '        next: COMPLETE',
    ].join('\n'), 'utf8');

    const reviewerFinding = (file: string) => ({
      severity: 'should_fix' as const,
      file,
      line: 1,
      finding: 'Fix the changed implementation.',
    });
    const reviewerEntries = expectedRoundsPerStep === 2
      ? [
          { persona: 'reviewer', status: 'done' as const, content: 'root finding', structuredOutput: { findings: [reviewerFinding('src/root.ts')], notes: null } },
          { persona: 'reviewer', status: 'done' as const, content: 'root clean', structuredOutput: { findings: [], notes: null } },
          { persona: 'reviewer', status: 'done' as const, content: 'child finding', structuredOutput: { findings: [reviewerFinding('src/child.ts')], notes: null } },
          { persona: 'reviewer', status: 'done' as const, content: 'child clean', structuredOutput: { findings: [], notes: null } },
        ]
      : [
          { persona: 'reviewer', status: 'done' as const, content: 'root finding', structuredOutput: { findings: [reviewerFinding('src/root.ts')], notes: null } },
          { persona: 'reviewer', status: 'done' as const, content: 'child finding', structuredOutput: { findings: [reviewerFinding('src/child.ts')], notes: null } },
        ];
    setMockScenario([
      {
        persona: 'coder',
        status: 'done',
        content: 'root implementation',
        fileWrites: [{ path: 'src/root.ts', content: 'export const root = 1;\n' }],
      },
      {
        persona: 'coder',
        status: 'done',
        content: 'root follow-up',
        fileWrites: [{ path: 'src/root.ts', content: 'export const root = 2;\n' }],
      },
      {
        persona: 'coder',
        status: 'done',
        content: 'child implementation',
        fileWrites: [{ path: 'src/child.ts', content: 'export const child = 1;\n' }],
      },
      {
        persona: 'coder',
        status: 'done',
        content: 'child follow-up',
        fileWrites: [{ path: 'src/child.ts', content: 'export const child = 2;\n' }],
      },
      ...reviewerEntries,
    ]);

    const events: WorkflowExecutionEvent[] = [];
    const result = await executeTaskWithResult({
      task: 'Implement the main and child changes.',
      cwd,
      projectCwd: cwd,
      workflowIdentifier: 'runtime-main-child',
      outputMode: 'silent',
      eventSink: (event) => { events.push(event); },
    });

    expect(result.success).toBe(true);
    const reviewRounds = events.filter((event) => (
      event.type === 'companion' && event.action === 'review_round'
    ));
    const rootReviewRounds = reviewRounds.filter((event) => (
      (event as { runPathNamespace?: string[] }).runPathNamespace === undefined
    ));
    const childReviewRounds = reviewRounds.filter((event) => (
      (event as { runPathNamespace?: string[] }).runPathNamespace !== undefined
    ));
    expect(rootReviewRounds).toHaveLength(expectedRoundsPerStep);
    expect(childReviewRounds).toHaveLength(expectedRoundsPerStep);
    expect(reviewRounds.filter((event) => event.type === 'companion' && event.findingCount === 0))
      .toHaveLength(expectedRoundsPerStep === 2 ? 2 : 0);
    expect(events.filter((event) => event.type === 'companion' && event.action === 'fix_round'))
      .toHaveLength(2);
    expect(events.filter((event) => event.type === 'companion' && event.action === 'complete'))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ completionSettled: true, followUpRounds: 1 }),
      ]));
  });

  it.each(['completion', 'live'] as const)(
    'delivers moderator-accepted findings in one advisory follow-up without re-review in %s mode',
    async (reviewMode) => {
      const finding = 'Remove the unsafe assignment.';
      setMockScenario([
        { persona: 'coder', status: 'done', content: 'implemented' },
        {
          persona: 'reviewer',
          status: 'done',
          content: 'reviewed',
          structuredOutput: {
            findings: [{
              severity: 'must_fix',
              file: 'src/a.ts',
              line: 1,
              finding,
            }],
            notes: null,
          },
        },
        {
          persona: 'moderator',
          status: 'done',
          content: 'moderated',
          structuredOutput: {
            findings: [{ action: 'accept', sourceIndex: 0 }],
          },
        },
        { persona: 'coder', status: 'done', content: 'fixed' },
      ]);
      if (reviewMode === 'live') {
        vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
          options?.onPromptResolved?.({ systemPrompt: 'system', userInstruction: prompt });
          if (persona === 'coder' && prompt.includes(finding)) {
            options?.onStream?.({
              type: 'tool_use',
              data: {
                tool: 'Write',
                id: 'follow-up-write',
                input: { path: 'src/a.ts', content: 'fixed' },
              },
            });
            await new Promise<void>((resolve) => setTimeout(resolve, 350));
          }
          return callMock(options?.internalAgentName ?? persona ?? 'default', prompt, options);
        });
      }
      const drain = vi.spyOn(CompanionReviewQueue.prototype, 'drain');
      const workflowState = state();
      const step = makeStep({
        name: 'implement',
        persona: 'coder',
        instruction: 'Implement.',
        companion: { fixed: ['reviewer'], pool: [], moderator: 'moderator' },
        rules: [],
      });
      const emitEvent = vi.fn();

      const executorDeps = deps({
        cwd,
        paths,
        companionEnabled: true,
        companionReviewMode: reviewMode,
        companionFixPolicy: 'single',
        companionDiffReader: reviewableDiffReader(),
        emitEvent,
      });
      const onStream = vi.fn();
      const onActivity = vi.fn();
      const companionCallbackPairs: Array<{
        onStream: ReturnType<typeof vi.fn>;
        onActivity: ReturnType<typeof vi.fn>;
      }> = [];
      vi.mocked(executorDeps.optionsBuilder.buildAgentOptions).mockReturnValue({
        cwd,
        onStream,
        onActivity,
        resolvedExecution: {
          provider: 'mock',
          model: undefined,
          providerOptions: undefined,
          permissionMode: 'edit',
        },
      });
      vi.mocked(executorDeps.optionsBuilder.buildProviderCallCallbacks)
        .mockImplementation(() => {
          const callbacks = { onStream: vi.fn(), onActivity: vi.fn() };
          companionCallbackPairs.push(callbacks);
          return { ...callbacks, finish: vi.fn() };
        });
      const createRuntime = vi.spyOn(CompanionStepRuntime, 'create');

      const result = await new StepExecutor(executorDeps)
        .runNormalStep(step, workflowState, 'task', 5, vi.fn(), { text: 'Implement.', injectedReports: [], reviewScope: { kind: 'not_a_git_repository' } });

      expect(createRuntime).toHaveBeenCalledWith(expect.objectContaining({
        buildProviderCallCallbacks: expect.any(Function),
      }));
      expect(vi.mocked(executorDeps.optionsBuilder.buildAgentOptions).mock.invocationCallOrder[0])
        .toBeLessThan(createRuntime.mock.invocationCallOrder[0]!);
      const runtimeInput = createRuntime.mock.calls[0]?.[0];
      expect(runtimeInput).toMatchObject({ reviewMode });
      expect(runtimeInput).not.toHaveProperty('onStream');
      expect(runtimeInput).not.toHaveProperty('onActivity');
      const executionUnitKeys = vi.mocked(executorDeps.optionsBuilder.buildProviderCallCallbacks)
        .mock.calls.map((call) => call[3]);
      expect(executionUnitKeys).toHaveLength(2);
      expect(new Set(executionUnitKeys).size).toBe(2);
      for (const key of executionUnitKeys) {
        expect(JSON.parse(key)).toEqual([
          'companion',
          'implement',
          expect.any(String),
          expect.stringMatching(/^(reviewer|moderator)$/),
          expect.any(Number),
        ]);
      }
      expect(companionCallbackPairs).toHaveLength(2);
      expect(companionCallbackPairs.every((callbacks) => callbacks.onStream !== onStream)).toBe(true);
      expect(companionCallbackPairs.every((callbacks) => callbacks.onActivity !== onActivity)).toBe(true);
      createRuntime.mockRestore();

      const runAgentMock = vi.mocked(runAgent);
      const coderCallIndices = runAgentMock.mock.calls
        .flatMap(([persona], index) => persona === 'coder' ? [index] : []);
      const coderPrompts = coderCallIndices.map((index) => runAgentMock.mock.calls[index]![1]);
      expect(drain).toHaveBeenCalledOnce();
      expect(coderPrompts).toHaveLength(2);
      expect(drain.mock.invocationCallOrder[0]).toBeLessThan(
        runAgentMock.mock.invocationCallOrder[coderCallIndices[1]!]!,
      );
      expect(coderPrompts[1]).toContain(finding);
      expect(runAgentMock.mock.calls.filter(([persona]) => persona === 'reviewer')).toHaveLength(1);
      expect(runAgentMock.mock.calls.filter(([persona]) => persona === 'moderator')).toHaveLength(1);
      expect(emitEvent.mock.calls.filter(([event]) => event === 'companion:review_round')).toHaveLength(1);
      expect(emitEvent.mock.calls.filter(([event]) => event === 'companion:review_skipped')).toHaveLength(0);
      expect(emitEvent.mock.calls.filter(([event]) => event === 'companion:complete')).toHaveLength(1);
      expect(result.response).toMatchObject({ status: 'done', content: 'fixed' });
      expect(workflowState.companion).toEqual({
        completionSettled: true,
        followUpRounds: 1,
      });
    },
  );

  it('resumes live loop scheduling during a follow-up and completes the next zero-finding review', async () => {
    const finding = 'Fix the changed implementation.';
    let currentSnapshot = {
      digest: 'digest-1',
      changedLines: 12,
      content: '+const unsafe = true;\n',
      changedFiles: ['src/a.ts'],
      fileFingerprints: { 'src/a.ts': 'file-1' },
      hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
      omittedBytes: 0,
      truncated: false,
    };
    const companionDiffReader: CompanionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockImplementation(async () => ({
        status: 'ok' as const,
        snapshot: currentSnapshot,
      })),
    };
    setMockScenario([
      { persona: 'coder', status: 'done', content: 'implemented' },
      {
        persona: 'reviewer',
        status: 'done',
        content: 'reviewed initial change',
        structuredOutput: {
          findings: [{
            severity: 'should_fix',
            file: 'src/a.ts',
            line: 1,
            finding,
          }],
          notes: null,
        },
      },
      { persona: 'coder', status: 'done', content: 'fixed and changed the file' },
      {
        persona: 'reviewer',
        status: 'done',
        content: 'reviewed follow-up change',
        structuredOutput: { findings: [], notes: null },
      },
    ]);

    let followUpReleased!: () => void;
    const followUpGate = new Promise<void>((resolve) => { followUpReleased = resolve; });
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: 'system', userInstruction: prompt });
      if (persona === 'coder' && prompt.includes(finding)) {
        currentSnapshot = {
          ...currentSnapshot,
          digest: 'digest-2',
          content: '+const safe = true;\n',
          fileFingerprints: { 'src/a.ts': 'file-2' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-2' },
        };
        options?.onStream?.({
          type: 'tool_use',
          data: {
            tool: 'Write',
            id: 'follow-up-write',
            input: { path: 'src/a.ts', content: 'const safe = true;\n' },
          },
        });
        await followUpGate;
      }
      return callMock(options?.internalAgentName ?? persona ?? 'default', prompt, options);
    });

    const workflowState = state();
    const emitEvent = vi.fn();
    const step = makeStep({
      name: 'implement',
      persona: 'coder',
      instruction: 'Implement.',
      companion: { fixed: ['reviewer'], pool: [] },
      rules: [],
    });
    vi.useFakeTimers();
    const runPromise = new StepExecutor(deps({
      cwd,
      paths,
      companionEnabled: true,
      companionReviewMode: 'live',
      companionFixPolicy: 'loop',
      companionDiffReader,
      emitEvent,
    })).runNormalStep(step, workflowState, 'task', 5, vi.fn(), { text: 'Implement.', injectedReports: [], reviewScope: { kind: 'not_a_git_repository' } });

    try {
      await vi.waitFor(() => {
        expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === 'reviewer'))
          .toHaveLength(2);
      }, { timeout: 10_000 });
      followUpReleased();
      const result = await runPromise;

      expect(result.response).toMatchObject({ status: 'done', content: 'fixed and changed the file' });
      expect(emitEvent.mock.calls.filter(([event]) => event === 'companion:review_round'))
        .toHaveLength(2);
      expect(emitEvent.mock.calls.filter(([event]) => event === 'companion:review_round')[1]?.[1])
        .toEqual(expect.objectContaining({ trigger: 'quiet', findingCount: 0 }));
      expect(emitEvent.mock.calls.filter(([event]) => event === 'companion:fix_round'))
        .toEqual([['companion:fix_round', { step: 'implement', sequence: 2, findingCount: 1 }]]);
      expect(workflowState.companion).toEqual({
        completionSettled: true,
        followUpRounds: 1,
      });
    } finally {
      followUpReleased();
      await runPromise.catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it('discards a failed queue attempt unfinished tool before retrying with a new execution unit', async () => {
    vi.useFakeTimers();
    const deadline = buildInactivityAbortSignal(100, undefined);
    try {
      setMockScenario([
        { persona: 'coder', status: 'done', content: 'implemented' },
        {
          persona: 'reviewer',
          status: 'error',
          content: 'provider retry',
        },
        {
          persona: 'reviewer',
          status: 'error',
          content: 'queue retry',
          streamEvents: [{
            type: 'tool_use',
            tool: 'Read',
            id: 'unfinished-tool',
            input: { path: 'src/a.ts' },
          }],
        },
        {
          persona: 'reviewer',
          status: 'done',
          content: 'reviewed',
          structuredOutput: { findings: [], notes: null },
        },
      ]);
      const executorDeps = deps({
        cwd,
        paths,
        companionEnabled: true,
        companionDiffReader: reviewableDiffReader(),
        emitEvent: vi.fn(),
      });
      vi.mocked(executorDeps.optionsBuilder.buildProviderCallCallbacks)
        .mockImplementation((_, __, ___, executionUnitKey) => ({
          onStream: (event) => recordWorkflowStepProviderEventActivity(
            deadline.recordActivity,
            executionUnitKey,
            event,
          ),
          onActivity: (activity) => recordWorkflowStepProviderActivity(
            deadline.recordActivity,
            executionUnitKey,
            activity,
          ),
          finish: () => deadline.recordActivity({
            kind: 'execution_unit_finished',
            executionUnitKey,
          }),
        }));
      const step = makeStep({
        name: 'implement',
        persona: 'coder',
        instruction: 'Implement.',
        companion: { fixed: ['reviewer'], pool: [] },
        rules: [],
      });

      await new StepExecutor(executorDeps)
        .runNormalStep(step, state(), 'task', 5, vi.fn(), { text: 'Implement.', injectedReports: [], reviewScope: { kind: 'not_a_git_repository' } });

      const executionUnitKeys = vi.mocked(executorDeps.optionsBuilder.buildProviderCallCallbacks)
        .mock.calls.map((call) => call[3]);
      expect(executionUnitKeys).toHaveLength(3);
      expect(executionUnitKeys[0]).toBe(executionUnitKeys[1]);
      expect(executionUnitKeys[2]).not.toBe(executionUnitKeys[1]);
      expect(JSON.parse(executionUnitKeys[0]!)).toEqual([
        'companion',
        'implement',
        'reviewer',
        'reviewer',
        1,
      ]);
      expect(JSON.parse(executionUnitKeys[2]!)).toEqual([
        'companion',
        'implement',
        'reviewer',
        'reviewer',
        2,
      ]);

      await vi.advanceTimersByTimeAsync(99);
      expect(deadline.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(deadline.signal.aborted).toBe(true);
    } finally {
      deadline.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    { fixPolicy: 'single', status: 'error', freshThrows: false },
    { fixPolicy: 'loop', status: 'error', freshThrows: false },
    { fixPolicy: 'single', status: 'error', freshThrows: true },
    { fixPolicy: 'loop', status: 'error', freshThrows: true },
    { fixPolicy: 'single', status: 'rate_limited', freshThrows: false },
    { fixPolicy: 'single', status: 'blocked', freshThrows: false },
  ] as const)(
    'retains the latest successful $fixPolicy companion response after $status (fresh retry throws: $freshThrows)',
    async ({ fixPolicy, status, freshThrows }) => {
      setMockScenario([
        { persona: 'coder', status: 'done', content: 'implemented' },
        {
          persona: 'reviewer',
          status: 'done',
          content: 'reviewed',
          structuredOutput: {
            findings: [{
              severity: 'should_fix',
              file: 'src/a.ts',
              line: 1,
              finding: 'Fix the accepted defect.',
            }],
            notes: null,
          },
        },
        {
          persona: 'moderator',
          status: 'done',
          content: 'moderated',
          structuredOutput: {
            findings: [{ action: 'accept', sourceIndex: 0 }],
          },
        },
        {
          persona: 'coder',
          status,
          content: `follow-up ${status}`,
          ...(status === 'error'
            ? { error: 'follow-up failed: token=secret at /private/project/file.ts' }
            : {}),
        },
        // error 終端の follow-up はエンジンの fresh retry が 1 回走るため再試行分も並べる
        ...(status === 'error' && !freshThrows
          ? [{
              persona: 'coder',
              status,
              content: `follow-up ${status}`,
              error: 'follow-up failed: token=secret at /private/project/file.ts',
            }]
          : []),
      ]);
      const runAgentMock = vi.mocked(runAgent);
      let coderCallCount = 0;
      runAgentMock.mockImplementation(async (persona, prompt, options) => {
        options?.onPromptResolved?.({ systemPrompt: 'system', userInstruction: prompt });
        if (persona === 'coder' && ++coderCallCount === 3 && freshThrows) {
          throw new Error('follow-up failed: token=secret at /private/project/file.ts');
        }
        const response = await callMock(options.internalAgentName ?? persona ?? 'default', prompt, options);
        return persona === 'coder' && response.status === status
          ? { ...response, sessionId: undefined }
          : response;
      });
      const workflowState = state();
      const sessionKey = JSON.stringify(['coder', 'mock']);
      const onSessionUpdate = vi.fn<(key: string, id: string | undefined) => void>();
      const updatePersonaSession = (key: string, id: string | undefined): void => {
        if (workflowState.personaSessions.get(key) === id) return;
        if (id === undefined) workflowState.personaSessions.delete(key);
        else workflowState.personaSessions.set(key, id);
        onSessionUpdate(key, id);
      };
      const step = makeStep({
        name: 'implement',
        persona: 'coder',
        instruction: 'Implement.',
        companion: { fixed: ['reviewer'], pool: [], moderator: 'moderator' },
        rules: [],
      });

      const emitEvent = vi.fn();
      const executorDeps = deps({
        cwd,
        paths,
        companionEnabled: true,
        companionFixPolicy: fixPolicy,
        companionDiffReader: reviewableDiffReader(),
        emitEvent,
      });
      const result = await new StepExecutor(executorDeps)
        .runNormalStep(step, workflowState, 'task', 5, updatePersonaSession, { text: 'Implement.', injectedReports: [], reviewScope: { kind: 'not_a_git_repository' } });

      expect(result.response).toMatchObject({ status: 'done', content: 'implemented' });
      if (freshThrows) {
        const failedAttemptId = vi.mocked(executorDeps.onPhaseStart!).mock.calls.at(-1)?.[5];
        expect(failedAttemptId).toBeDefined();
        const completions = vi.mocked(executorDeps.onPhaseComplete!).mock.calls
          .filter((args) => args[6] === failedAttemptId);
        expect(completions.map((args) => args[4])).toEqual(['error']);
      }
      const coderCalls = runAgentMock.mock.calls.filter(([persona]) => persona === 'coder');
      expect(coderCalls).toHaveLength(status === 'error' ? 3 : 2);
      const originalSessionId = coderCalls[1]?.[2]?.sessionId;
      expect(originalSessionId).toBeDefined();
      if (status === 'error') {
        expect(coderCalls[2]?.[2]?.sessionId).toBeUndefined();
        expect(onSessionUpdate.mock.calls).toEqual([
          [sessionKey, originalSessionId], [sessionKey, undefined],
        ]);
      }
      const expectedSessionId = status === 'error' ? undefined : originalSessionId;
      expect(result.response.sessionId).toBe(expectedSessionId);
      expect(workflowState.personaSessions.get(sessionKey)).toBe(expectedSessionId);
      expect(workflowState.stepOutputs.get('implement')).toEqual(result.response);
      expect(workflowState.lastOutput).toEqual(result.response);
      expect(workflowState.companion).toEqual({
        completionSettled: false,
        completionFailure: true,
        followUpRounds: 1,
        reason: status === 'error'
          ? 'follow-up failed: token=[REDACTED] at [path]'
          : `follow-up ${status}`,
      });
      const reason = status === 'error'
        ? 'follow-up failed: token=[REDACTED] at [path]'
        : `follow-up ${status}`;
      expect(emitEvent.mock.calls.filter(([event]) => event === 'companion:complete')).toEqual([
        ['companion:complete', {
          step: 'implement',
          completionSettled: false,
          completionFailure: true,
          followUpRounds: 1,
          reason,
        }],
      ]);
    },
  );

  it.each(['single', 'loop'] as const)('fails the step when a %s Companion follow-up after resume refusal fails validation', async (fixPolicy) => {
    const workflowState = state();
    const step = makeStep({
      name: 'implement', persona: 'coder', instruction: 'Implement.',
      companion: { fixed: ['reviewer'], pool: [] }, rules: [],
      structuredOutput: {
        schemaRef: 'implement-result',
        schema: { type: 'object', properties: { accepted: { type: 'boolean' } }, required: ['accepted'] },
      },
    });
    const executorDeps = deps({
      cwd, paths, companionEnabled: true, companionFixPolicy: fixPolicy,
      companionDiffReader: reviewableDiffReader(), emitEvent: vi.fn(),
    });
    setMockScenario([
      { persona: 'coder', status: 'done', content: 'implemented', structuredOutput: { accepted: true } },
      { persona: 'reviewer', status: 'done', content: 'reviewed', structuredOutput: {
        findings: [{ severity: 'must_fix', file: 'src/a.ts', line: 1, finding: 'Fix the accepted defect.' }],
        notes: null,
      } },
      {
        persona: 'coder', status: 'error', content: '', error: 'resume refused',
        failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_CONTINUATION_UNSUPPORTED,
      },
      { persona: 'coder', status: 'done', content: 'invalid fix', structuredOutput: { accepted: 42 } },
    ]);
    const updatePersonaSession = (key: string, id: string | undefined): void => {
      if (id === undefined) workflowState.personaSessions.delete(key);
      else workflowState.personaSessions.set(key, id);
    };

    const result = await new StepExecutor(executorDeps).runNormalStep(
      step, workflowState, 'task', 5, updatePersonaSession,
      { text: 'Implement.', injectedReports: [], reviewScope: { kind: 'not_a_git_repository' } },
    );

    const coderCalls = vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === 'coder');
    expect(coderCalls.map(([, , options]) => options.sessionId))
      .toEqual([undefined, expect.any(String), undefined]);
    expect(result.response).toMatchObject({ status: 'error' });
    expect(workflowState.stepOutputs.get(step.name)).toMatchObject({ status: 'error' });
    expect(workflowState.structuredOutputs.has(step.name)).toBe(false);
    expect(vi.mocked(executorDeps.onPhaseComplete!).mock.calls
      .filter(([completedStep, phase]) => completedStep.name === step.name && phase === 1)
      .at(-1)?.[4]).toBe('error');
  });

  it('continues completion retry after a failed single follow-up without re-entering Companion', async () => {
    setMockScenario([
      { persona: 'coder', status: 'done', content: 'initial review' },
      {
        persona: 'reviewer',
        status: 'done',
        content: 'reviewed',
        structuredOutput: {
          findings: [{
            severity: 'should_fix',
            file: 'src/a.ts',
            line: 1,
            finding: 'Fix the accepted defect.',
          }],
          notes: null,
        },
      },
      {
        persona: 'moderator',
        status: 'done',
        content: 'moderated',
        structuredOutput: {
          findings: [{ action: 'accept', sourceIndex: 0 }],
        },
      },
      {
        persona: 'coder',
        status: 'error',
        content: 'follow-up failed',
        error: 'follow-up failed',
      },
      // エンジンの fresh retry が 1 回走り、同じ error で確定する
      {
        persona: 'coder',
        status: 'error',
        content: 'follow-up failed',
        error: 'follow-up failed',
      },
      {
        persona: 'review-completion-judge',
        status: 'done',
        content: 'incomplete',
        structuredOutput: {
          complete: false,
          reason: 'consumer not checked',
          missing_paths: [{
            path: 'src/a.ts',
            reason: 'retry the review',
          }],
        },
      },
      { persona: 'coder', status: 'done', content: 'retry review complete' },
      {
        persona: 'review-completion-judge',
        status: 'done',
        content: 'complete',
        structuredOutput: {
          complete: true,
          reason: 'closed',
          missing_paths: [],
        },
      },
    ]);
    let companionCompleteEmissions = 0;
    const emitEvent = vi.fn((event: string) => {
      if (event === 'companion:complete' && companionCompleteEmissions++ === 0) {
        throw new Error('companion completion audit failed');
      }
    });
    const workflowState = state();
    const step = makeStep({
      name: 'implement',
      persona: 'coder',
      instruction: 'Implement.',
      companion: { fixed: ['reviewer'], pool: [], moderator: 'moderator' },
      completionRetry: {
        minRetry: 0,
        maxRetry: 1,
        retryInstruction: 'Recheck the identified gaps.',
      },
      rules: [],
    });

    const result = await new StepExecutor(deps({
      cwd,
      paths,
      companionEnabled: true,
      companionDiffReader: reviewableDiffReader(),
      emitEvent,
    })).runNormalStep(step, workflowState, 'task', 5, vi.fn(), { text: 'Implement.', injectedReports: [], reviewScope: { kind: 'not_a_git_repository' } });

    const runAgentMock = vi.mocked(runAgent);
    expect(result.response).toMatchObject({ status: 'done', content: 'retry review complete' });
    expect(workflowState.companion).toEqual({
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 1,
      reason: 'follow-up failed',
    });
    const coderCalls = runAgentMock.mock.calls.filter(([persona]) => persona === 'coder');
    expect(coderCalls).toHaveLength(4);
    expect(coderCalls[1]?.[2]?.sessionId).toBeDefined();
    expect(coderCalls[2]?.[2]?.sessionId).toBeUndefined();
    expect(coderCalls[3]?.[2]?.sessionId).toBeUndefined();
    expect(runAgentMock.mock.calls.filter(([persona]) => persona === 'reviewer')).toHaveLength(1);
    expect(runAgentMock.mock.calls.filter(([persona]) => persona === 'moderator')).toHaveLength(1);
    const terminalEvents = emitEvent.mock.calls.filter(([event]) => event === 'companion:complete');
    expect(terminalEvents).toEqual([
      ['companion:complete', {
        step: 'implement',
        completionSettled: false,
        completionFailure: true,
        followUpRounds: 1,
        reason: 'follow-up failed',
      }],
    ]);
    const firstCompleteOrder = emitEvent.mock.invocationCallOrder[
      emitEvent.mock.calls.findIndex(([event]) => event === 'companion:complete')
    ]!;
    const retryStartOrder = emitEvent.mock.invocationCallOrder[
      emitEvent.mock.calls.findIndex(([event]) => event === 'review_completion:retry:start')
    ]!;
    const lastCompleteIndex = emitEvent.mock.calls
      .map(([event]) => event)
      .lastIndexOf('companion:complete');
    expect(lastCompleteIndex).toBeGreaterThanOrEqual(0);
    expect(firstCompleteOrder).toBeLessThan(retryStartOrder);
    expect(lastCompleteIndex).toBe(
      emitEvent.mock.calls.findIndex(([event]) => event === 'companion:complete'),
    );
  });

  it('does not re-enter Companion after a successful single follow-up during completion retry', async () => {
    const finding = 'Fix the accepted defect.';
    setMockScenario([
      { persona: 'coder', status: 'done', content: 'initial review' },
      {
        persona: 'reviewer',
        status: 'done',
        content: 'reviewed',
        structuredOutput: {
          findings: [{
            severity: 'should_fix',
            file: 'src/a.ts',
            line: 1,
            finding,
          }],
          notes: null,
        },
      },
      {
        persona: 'moderator',
        status: 'done',
        content: 'moderated',
        structuredOutput: {
          findings: [{ action: 'accept', sourceIndex: 0 }],
        },
      },
      { persona: 'coder', status: 'done', content: 'single follow-up fixed' },
      {
        persona: 'review-completion-judge',
        status: 'done',
        content: 'incomplete',
        structuredOutput: {
          complete: false,
          reason: 'consumer not checked',
          missing_paths: [{ path: 'src/a.ts', reason: 'retry the review' }],
        },
      },
      { persona: 'coder', status: 'done', content: 'completion retry complete' },
      {
        persona: 'review-completion-judge',
        status: 'done',
        content: 'complete',
        structuredOutput: {
          complete: true,
          reason: 'closed',
          missing_paths: [],
        },
      },
    ]);
    const emitEvent = vi.fn();
    const workflowState = state();
    const step = makeStep({
      name: 'implement',
      persona: 'coder',
      instruction: 'Implement.',
      companion: { fixed: ['reviewer'], pool: [], moderator: 'moderator' },
      completionRetry: {
        minRetry: 0,
        maxRetry: 1,
        retryInstruction: 'Recheck the identified gaps.',
      },
      rules: [],
    });

    const result = await new StepExecutor(deps({
      cwd,
      paths,
      companionEnabled: true,
      companionDiffReader: reviewableDiffReader(),
      emitEvent,
    })).runNormalStep(step, workflowState, 'task', 5, vi.fn(), { text: 'Implement.', injectedReports: [], reviewScope: { kind: 'not_a_git_repository' } });

    expect(result.response).toMatchObject({ status: 'done', content: 'completion retry complete' });
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === 'coder'))
      .toHaveLength(3);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === 'reviewer'))
      .toHaveLength(1);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === 'moderator'))
      .toHaveLength(1);
    expect(emitEvent.mock.calls.filter(([event]) => event === 'companion:review_round'))
      .toHaveLength(1);
    expect(emitEvent.mock.calls.filter(([event]) => event === 'companion:fix_round'))
      .toEqual([['companion:fix_round', { step: 'implement', sequence: 2, findingCount: 1 }]]);
    expect(emitEvent.mock.calls.filter(([event]) => event === 'companion:complete'))
      .toHaveLength(1);
    expect(workflowState.companion).toEqual({
      completionSettled: true,
      followUpRounds: 1,
    });
  });
});
