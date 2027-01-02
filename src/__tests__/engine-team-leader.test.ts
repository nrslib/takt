import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAgent } from '../agents/runner.js';
import { mockRuleEvaluation } from './rule-evaluator-test-double.js';
import { WorkflowEngine } from '../core/workflow/engine/WorkflowEngine.js';
import { makeStep, makeRule, makeResponse, createTestTmpDir, applyDefaultMocks } from './engine-test-helpers.js';
import { runReportPhase, runStatusJudgmentPhase } from '../core/workflow/phase-runner.js';
import type { StructuredCaller } from '../agents/structured-caller.js';
import type {
  AgentResponse,
  CompanionFinding,
  TeamLeaderWorkflowStep,
  WorkflowConfig,
} from '../core/models/index.js';
import type { CompanionDiff } from '../core/workflow/companion/diff-reader.js';
import type { AutoRoutingConfig } from '../core/models/config-types.js';
import type { DelegatedAgentUsageContext, DelegatedAgentUsageResult } from '../core/workflow/types.js';
import { loadWorkflowFromFile } from '../infra/config/loaders/workflowFileLoader.js';
import { initNdjsonLog } from '../infra/fs/session.js';
import { SessionLogger } from '../features/tasks/execute/sessionLogger.js';
import { renderTraceReportFromLogs } from '../features/tasks/execute/traceReport.js';
import { createProviderEventLogger } from '../core/logging/providerEventLogger.js';
import { createUsageEventLogger, type UsageEventLoggerConfig } from '../core/logging/usageEventLogger.js';
import { USAGE_MISSING_REASONS } from '../core/logging/contracts.js';
import type { ProviderEventLogRecord } from '../core/logging/providerEvent.js';
import type { UsageEventLogRecord } from '../core/logging/usageEvent.js';
import { DebugLogger } from '../shared/utils/debug.js';
import { MAX_AGENT_FAILURE_MESSAGE_BYTES } from '../shared/types/agent-failure.js';
import { PROVIDER_CALL_TIMEOUT_MIN_MS } from '../shared/types/provider-deadline.js';
import { COMPANION_CHANGE_DEBOUNCE_MS } from '../core/workflow/companion/change-detector.js';
import { buildCompanionMailboxPath } from '../core/workflow/companion/mailbox.js';
import { createTeamLeaderPartCancellation } from '../core/workflow/engine/team-leader-part-cancellation.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

vi.mock('../core/workflow/evaluation/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/workflow/evaluation/index.js')>();
  const { MockRuleEvaluator } = await import('./rule-evaluator-test-double.js');
  return {
    ...actual,
    RuleEvaluator: MockRuleEvaluator,
  };
});

vi.mock('../core/workflow/phase-runner.js', () => ({
  runReportPhase: vi.fn().mockResolvedValue(undefined),
  runStatusJudgmentPhase: vi.fn().mockResolvedValue({ label: '', method: 'auto_select' }),
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  generateReportDir: vi.fn().mockReturnValue('test-report-dir'),
}));

function buildTeamLeaderConfig(): WorkflowConfig {
  return {
    name: 'team-leader-workflow',
    initialStep: 'implement',
    maxSteps: 5,
    steps: [
      makeStep('implement', {
        instruction: 'Task: {task}',
        teamLeader: {
          persona: '../personas/team-leader.md',
          maxConcurrency: 3,
          timeoutMs: 10000,
          partPersona: '../personas/coder.md',
          partAllowedTools: ['Read', 'Edit', 'Write'],
          partEdit: true,
          partPermissionMode: 'edit',
        },
        rules: [makeRule('done', 'COMPLETE')],
      }),
    ],
  };
}

function updateTeamLeaderStep(
  config: WorkflowConfig,
  update: (step: TeamLeaderWorkflowStep) => TeamLeaderWorkflowStep,
): void {
  const step = config.steps[0];
  if (step === undefined || step.teamLeader === undefined) {
    throw new Error('teamLeader configuration is required');
  }
  config.steps[0] = update(step);
}

function buildDynamicFacetTeamLeaderConfig(): WorkflowConfig {
  const config = buildTeamLeaderConfig();
  updateTeamLeaderStep(config, (step) => ({
    ...step,
    policyContents: [{ content: 'BASE TEAM POLICY' }],
    knowledgeContents: [{ content: 'BASE TEAM KNOWLEDGE' }],
    dynamicFacets: { pool: 'team-facets', maxSelected: 1 },
  }));
  config.facetPools = {
    'team-facets': {
      name: 'team-facets',
      source: 'inline',
      candidates: [{
        id: 'selected',
        description: 'Selected Team Leader facet',
        policyRefs: ['selected-policy'],
        knowledgeRefs: ['selected-knowledge'],
        resolvedPolicyContents: [{ content: 'SELECTED TEAM POLICY' }],
        resolvedKnowledgeContents: [{ content: 'SELECTED TEAM KNOWLEDGE' }],
      }],
    },
  };
  return config;
}

function createAutoRoutingConfig(): AutoRoutingConfig {
  return {
    strategy: 'balanced',
    router: {
      provider: 'claude-sdk',
      model: 'claude-haiku-4-5-20251001',
    },
    candidates: [
      {
        name: 'coding',
        description: 'Implementation and tests',
        provider: 'codex',
        model: 'gpt-5',
        routingTier: 'medium',
      },
    ],
    defaultPool: 'general',
    candidatePools: {
      general: { candidates: ['coding'], fallback: 'coding' },
    },
    poolRules: {
      tags: { implementation: 'general' },
      personas: { 'team-leader': 'general' },
      steps: { implement: 'general' },
    },
    rules: {
      tags: {
        implementation: 'coding',
      },
    },
  };
}

function createTeamLeaderAutoRoutingConfig(): AutoRoutingConfig {
  const autoRouting = createAutoRoutingConfig();
  return {
    ...autoRouting,
    rules: {
      ...autoRouting.rules,
      personas: {
        'team-leader': 'coding',
      },
    },
  };
}

function mockRunAgentWithPrompt(...responses: ReturnType<typeof makeResponse>[]): void {
  const mock = vi.mocked(runAgent);
  for (const response of responses) {
    mock.mockImplementationOnce(async (persona, instruction, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: instruction,
      });
      return response;
    });
  }
}

function reviewsCompanionStep(instruction: string, stepName: string): boolean {
  return instruction.includes(`"label":"step_name","value":"${stepName}"`);
}

function mockTeamLeaderPersonaResponses(input: {
  readonly teamLeader: readonly AgentResponse[];
  readonly coder: readonly AgentResponse[];
  readonly companions: Readonly<Record<string, readonly AgentResponse[]>>;
}): void {
  const teamLeaderResponses = [...input.teamLeader];
  const coderResponses = [...input.coder];
  const companionResponses = new Map(
    Object.entries(input.companions).map(([name, responses]) => [name, [...responses]]),
  );

  vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
    const personaName = typeof persona === 'string' ? persona : '';
    options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });

    const configuredCompanionResponses = companionResponses.get(personaName);
    if (configuredCompanionResponses !== undefined) {
      if (!reviewsCompanionStep(instruction, 'implement')) {
        return makeResponse({
          persona: personaName,
          structuredOutput: { findings: [], notes: null },
        });
      }
      const response = configuredCompanionResponses.shift();
      if (response === undefined) {
        throw new Error(`No response configured for Team Leader test persona: ${personaName}`);
      }
      return response;
    }

    const responses = personaName.includes('team-leader')
      ? teamLeaderResponses
      : personaName.includes('coder')
        ? coderResponses
        : undefined;
    if (responses === undefined) {
      throw new Error(`Unexpected Team Leader test persona: ${personaName}`);
    }
    const response = responses.shift();
    if (response === undefined) {
      throw new Error(`No response configured for Team Leader test persona: ${personaName}`);
    }
    return response;
  });
}

function mockRunAgentRejectingOnAbort(onWaitingForAbort?: () => void): void {
  vi.mocked(runAgent).mockImplementationOnce(async (persona, instruction, options) => {
    options?.onPromptResolved?.({
      systemPrompt: typeof persona === 'string' ? persona : '',
      userInstruction: instruction,
    });
    const abortSignal = options?.abortSignal;
    if (!abortSignal) {
      throw new Error('abortSignal is required');
    }

    return new Promise<never>((_resolve, reject) => {
      const rejectWithAbortReason = (): void => {
        reject(abortSignal.reason);
      };
      if (abortSignal.aborted) {
        rejectWithAbortReason();
        return;
      }
      abortSignal.addEventListener('abort', rejectWithAbortReason, { once: true });
      onWaitingForAbort?.();
    });
  });
}

function createBoundedParseFailure(fullTextPath: string): string {
  const prefix = 'provider stream parse error: Failed to parse item: ';
  const truncationMarker = `[TRUNCATED: 428000 bytes, full text: ${fullTextPath}]`;
  return [
    prefix,
    'x'.repeat(
      MAX_AGENT_FAILURE_MESSAGE_BYTES
      - Buffer.byteLength(prefix)
      - Buffer.byteLength(truncationMarker),
    ),
    truncationMarker,
  ].join('');
}

describe('WorkflowEngine Integration: TeamLeaderRunner', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.resetAllMocks();
    applyDefaultMocks();
    DebugLogger.getInstance().reset();
    tmpDir = createTestTmpDir();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    DebugLogger.getInstance().reset();
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('team leaderが分解したパートを並列実行し集約する', async () => {
    const config = buildTeamLeaderConfig();
    const reports = join(tmpDir, '.takt', 'runs', 'test-report-dir', 'reports');
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(reports, 'upstream.md'), 'LEADER-INPUT');
    updateTeamLeaderStep(config, (step) => ({
      ...step, instruction: '{report:upstream.md}', outputContracts: [{ name: 'result.md', format: 'Report the work result.' }],
    }));
    config.initialStep = 'plan';
    config.steps.unshift(makeStep('plan', { rules: [makeRule('planned', 'implement')] }));
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', { projectCwd: tmpDir, provider: 'claude' });
    engine.addUserInput('Replace the obsolete team obligation with the current requirement.');

    mockRunAgentWithPrompt(
      makeResponse({ persona: 'plan', content: 'TEAM-CONTRACT\n' + 'x'.repeat(2_100) + '\nTEAM-UPSTREAM-TAIL' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
            { id: 'part-2', title: 'Test', instruction: 'Add tests' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({ persona: 'coder', content: 'Tests done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          done: true,
          reasoning: 'enough',
          cancelPartIds: [],
          parts: [{ id: 'part-normal-ignored', title: 'Ignored', instruction: 'Do not run this part' }],
        },
      }),
      makeResponse({ persona: 'coder', content: 'Normal terminal part ran' }),
    );

    vi.mocked(mockRuleEvaluation)
      .mockReturnValueOnce({ index: 0, method: 'phase3_tag' })
      .mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(5);
    const output = state.stepOutputs.get('implement');
    expect(output).toBeDefined();
    expect(output!.content).toContain('API done');
    expect(output!.content).toContain('Tests done');
    expect(output!.content).not.toContain('Normal terminal part ran');
    expect(vi.mocked(runAgent).mock.calls[1]?.[1]).toContain('LEADER-INPUT');
    expect(vi.mocked(runAgent).mock.calls[1]?.[1]).toContain('Report the work result.');
    expect(vi.mocked(runReportPhase).mock.calls[0]?.[2].injectedReports).toEqual([
      { reference: 'upstream.md', scope: 'step', content: 'LEADER-INPUT' },
    ]);
    expect(vi.mocked(runReportPhase).mock.calls[0]?.[2].reportInputs).toEqual({
      userInputs: ['Replace the obsolete team obligation with the current requirement.'],
      previousResponse: 'TEAM-CONTRACT\n' + 'x'.repeat(2_100) + '\nTEAM-UPSTREAM-TAIL',
    });
  });

  it('Team Leader は dynamic facet を一度だけ選択し、親と全 worker part に同じ内容を渡す', async () => {
    const config = buildDynamicFacetTeamLeaderConfig();
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      selectorProvider: { provider: 'mock', model: 'mock-selector' },
      selectorGitCommandRunner: { isInsideWorkTree: async () => false, run: async () => ({ output: Buffer.from(''), bytes: 0 }) },
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'selector',
        structuredOutput: { selected_ids: ['selected'], rationale: 'The selected facet applies.' },
      }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
            { id: 'part-2', title: 'Test', instruction: 'Add tests' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({ persona: 'coder', content: 'Tests done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    );
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(5);
    const executionInstructions = vi.mocked(runAgent).mock.calls
      .slice(1)
      .map(([, instruction]) => instruction);
    expect(executionInstructions).toHaveLength(4);
    for (const instruction of executionInstructions) {
      expect(instruction).toContain('SELECTED TEAM POLICY');
      expect(instruction).toContain('SELECTED TEAM KNOWLEDGE');
    }
    expect([...state.dynamicFacetSelections.values()]).toEqual([
      expect.objectContaining({
        selected_ids: ['selected'],
        round: 1,
      }),
    ]);
  });

  it('同じ Team Leader step への再入では previous snapshot を使って dynamic facet の round を進める', async () => {
    const config = buildDynamicFacetTeamLeaderConfig();
    config.maxSteps = 2;
    config.steps[0]!.rules = [
      makeRule('repeat', 'implement'),
      makeRule('done', 'COMPLETE'),
    ];
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      selectorProvider: { provider: 'mock', model: 'mock-selector' },
      selectorGitCommandRunner: { isInsideWorkTree: async () => false, run: async () => ({ output: Buffer.from(''), bytes: 0 }) },
    });

    mockRunAgentWithPrompt(
      makeResponse({ persona: 'selector', structuredOutput: { selected_ids: ['selected'], rationale: 'first' } }),
      makeResponse({ persona: 'team-leader', structuredOutput: { parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }] } }),
      makeResponse({ persona: 'coder', content: 'first part done' }),
      makeResponse({ persona: 'team-leader', structuredOutput: { done: true, reasoning: 'repeat', parts: [] } }),
      makeResponse({ persona: 'selector', structuredOutput: { selected_ids: ['selected'], rationale: 'second' } }),
      makeResponse({ persona: 'team-leader', structuredOutput: { parts: [{ id: 'part-2', title: 'Test', instruction: 'Add tests' }] } }),
      makeResponse({ persona: 'coder', content: 'second part done' }),
      makeResponse({ persona: 'team-leader', structuredOutput: { done: true, reasoning: 'complete', parts: [] } }),
    );
    vi.mocked(mockRuleEvaluation)
      .mockReturnValueOnce({ index: 0, method: 'phase3_tag' })
      .mockReturnValueOnce({ index: 1, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    const calls = vi.mocked(runAgent).mock.calls;
    expect(calls).toHaveLength(8);
    expect(calls[4]?.[1]).toContain('Entry type:\nre-entry');
    expect(calls[4]?.[1]).toContain('round: 1');
    expect(calls[4]?.[1]).toContain('selected_ids:\n- selected');
    expect(calls[4]?.[1]).toContain('selected_policy_refs:\n- selected-policy');
    expect(calls[4]?.[1]).toContain('selected_knowledge_refs:\n- selected-knowledge');
    expect(calls[4]?.[1]).toContain('rationale:\nfirst');
    expect([...state.dynamicFacetSelections.values()]).toEqual([
      expect.objectContaining({
        selected_ids: ['selected'],
        round: 2,
      }),
    ]);
  });

  it('Team Leader は part ごとの完了レビューと Team 終端レビューを分離する', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: { ...step.teamLeader, maxConcurrency: 1 },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const expectedReviewRounds = [
      { step: 'implement.part-1', digest: 'part-1-initial-digest' },
      { step: 'implement.part-1', digest: 'part-1-fixed-digest' },
      { step: 'implement.part-2', digest: 'part-2-cumulative-digest' },
      { step: 'implement', digest: 'part-2-cumulative-digest' },
      { step: 'implement.part-3', digest: 'part-3-cumulative-digest' },
      { step: 'implement', digest: 'part-3-cumulative-digest' },
      { step: 'implement.part-4', digest: 'part-4-cumulative-digest' },
      { step: 'implement', digest: 'part-4-cumulative-digest' },
    ];
    const worktreeFile = join(tmpDir, 'src', 'a.ts');
    mkdirSync(join(tmpDir, 'src'), { recursive: true });
    const digestByWorktreeContent = new Map([
      ['part-1-initial\n', 'part-1-initial-digest'],
      ['part-1-fixed\n', 'part-1-fixed-digest'],
      ['part-2-cumulative\n', 'part-2-cumulative-digest'],
      ['part-3-cumulative\n', 'part-3-cumulative-digest'],
      ['part-4-cumulative\n', 'part-4-cumulative-digest'],
    ]);
    const companionDiffReader = {
      readBaselineSha: vi.fn()
        .mockResolvedValueOnce('team-baseline')
        .mockResolvedValue('later-head'),
      readDiff: vi.fn().mockImplementation(async (cwd: string, baseline: string) => {
        expect(cwd).toBe(tmpDir);
        expect(baseline).toBe('team-baseline');
        const worktreeContent = readFileSync(join(cwd, 'src', 'a.ts'), 'utf-8');
        const digest = digestByWorktreeContent.get(worktreeContent);
        if (digest === undefined) {
          throw new Error(`Unexpected worktree content: ${worktreeContent}`);
        }
        return {
          status: 'ok' as const,
          snapshot: {
            digest,
            changedLines: 1,
            content: `+${worktreeContent}`,
            changedFiles: ['src/a.ts'],
            fileFingerprints: { 'src/a.ts': digest },
            hunkFingerprints: { 'src/a.ts:1-1': digest },
            omittedBytes: 0,
            truncated: false,
          },
        };
      }),
    };
    const logsDir = join(tmpDir, '.takt', 'runs', 'test-report-dir', 'logs');
    const usageLogger = createUsageEventLogger({
      logsDir,
      sessionId: 'team-companion',
      runId: 'team-companion-run',
      enabled: true,
    } satisfies UsageEventLoggerConfig);
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionFixPolicy: 'loop',
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
      onDelegatedAgentUsage: (context, result) => usageLogger.logUsageFor(context, {
        success: result.success,
        usage: result.usage ?? {
          usageMissing: true,
          reason: USAGE_MISSING_REASONS.NOT_AVAILABLE,
        },
      }),
    });
    const companionStarts = vi.fn();
    const companionRounds = vi.fn();
    const companionFindings = vi.fn();
    const companionFixRounds = vi.fn();
    const companionCompletes = vi.fn();
    engine.on('companion:start', companionStarts);
    engine.on('companion:review_round', companionRounds);
    engine.on('companion:finding', companionFindings);
    engine.on('companion:fix_round', companionFixRounds);
    engine.on('companion:complete', companionCompletes);

    const partOneFinding = {
      severity: 'must_fix' as const,
      file: 'src/a.ts',
      line: 1,
      finding: 'Remove the unsafe part assignment.',
    };
    const teamFinding = {
      severity: 'must_fix' as const,
      file: 'src/a.ts',
      line: 2,
      finding: 'Remove the unsafe Team assignment.',
    };
    const secondTeamFinding = {
      severity: 'must_fix' as const,
      file: 'src/a.ts',
      line: 3,
      finding: 'Remove the second unsafe Team assignment.',
    };
    let partOneFindingReturned = false;
    let teamFindingIndex = 0;
    let teamCorrectionCount = 0;
    const partOneSessionIds: Array<string | undefined> = [];
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const personaName = typeof persona === 'string' ? persona : '';
      options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });
      if (personaName === 'reviewer') {
        const reviewsPartOne = instruction.includes(
          '"label":"step_name","value":"implement.part-1"',
        );
        const reviewsTeam = instruction.includes('"label":"step_name","value":"implement"');
        const finding = reviewsPartOne && !partOneFindingReturned
          ? partOneFinding
          : reviewsTeam && teamFindingIndex < 2
            ? [teamFinding, secondTeamFinding][teamFindingIndex]
            : undefined;
        if (finding === partOneFinding) partOneFindingReturned = true;
        if (reviewsTeam && finding !== undefined) teamFindingIndex += 1;
        return makeResponse({
          persona: 'reviewer',
          structuredOutput: {
            findings: finding === undefined ? [] : [finding],
            notes: null,
          },
        });
      }
      if (personaName.includes('team-leader')) {
        const required = options?.outputSchema?.required;
        if (!Array.isArray(required) || !required.includes('done')) {
          return makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                parts: [
                  { id: 'part-1', title: 'API', instruction: 'Implement API' },
                  { id: 'part-2', title: 'Test', instruction: 'Add tests' },
                ],
              },
            });
        }
        if (instruction.includes('"label":"team_companion_findings"')) {
          teamCorrectionCount += 1;
          return makeResponse({
            persona: 'team-leader',
            structuredOutput: {
              done: false,
              reasoning: teamCorrectionCount === 1
                ? 'apply the Team finding'
                : 'apply the second Team finding',
              cancelPartIds: [],
              parts: [teamCorrectionCount === 1
                ? { id: 'part-3', title: 'Correction', instruction: 'Fix Team finding' }
                : { id: 'part-4', title: 'Second correction', instruction: 'Fix second Team finding' }],
            },
          });
        }
        return makeResponse({
          persona: 'team-leader',
          structuredOutput: { done: true, reasoning: 'enough', cancelPartIds: [], parts: [] },
        });
      }
      if (personaName.includes('coder')) {
        const worktreeContent = instruction.includes('New companion findings')
          ? 'part-1-fixed\n'
          : instruction.includes('Implement API')
            ? 'part-1-initial\n'
            : instruction.includes('Add tests')
              ? 'part-2-cumulative\n'
              : instruction.includes('Fix second Team finding')
                ? 'part-4-cumulative\n'
                : instruction.includes('Fix Team finding')
                  ? 'part-3-cumulative\n'
                  : undefined;
        if (worktreeContent === undefined) {
          throw new Error(`Unexpected coder instruction: ${instruction}`);
        }
        if (worktreeContent.startsWith('part-1-')) {
          partOneSessionIds.push(options?.sessionId);
        }
        writeFileSync(worktreeFile, worktreeContent);
        return makeResponse({
          persona: 'coder',
          content: instruction.includes('New companion findings')
            ? 'Companion finding fixed'
            : `${personaName} done`,
          sessionId: personaName,
          providerUsage: {
            inputTokens: 5,
            outputTokens: 3,
            totalTokens: 8,
            usageMissing: false,
          },
        });
      }
      throw new Error(`Unexpected mock persona: ${personaName}`);
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(companionStarts).toHaveBeenCalledTimes(5);
    expect(companionStarts.mock.calls.map(([payload]) => payload.step)).toEqual(expect.arrayContaining([
      'implement.part-1',
      'implement.part-2',
      'implement.part-3',
      'implement.part-4',
      'implement',
    ]));
    expect(companionStarts.mock.calls.every(([payload]) => payload.companion === 'reviewer')).toBe(true);
    expect(companionRounds.mock.calls.map(([payload]) => ({
      step: payload.step,
      digest: payload.digest,
    }))).toEqual(expectedReviewRounds);
    expect(companionFindings.mock.calls.map(([payload]) => payload.step)).toEqual([
      'implement.part-1',
      'implement',
      'implement',
    ]);
    expect(companionFixRounds.mock.calls.map(([payload]) => payload.step)).toEqual([
      'implement.part-1',
      'implement',
      'implement',
    ]);
    expect(companionFixRounds.mock.calls.map(([payload]) => ({
      step: payload.step,
      sequence: payload.sequence,
    }))).toEqual([
      { step: 'implement.part-1', sequence: 2 },
      { step: 'implement', sequence: 2 },
      { step: 'implement', sequence: 3 },
    ]);
    expect(companionCompletes.mock.calls).toEqual(expect.arrayContaining([
      [expect.objectContaining({
        step: 'implement.part-1',
        completionSettled: true,
        completionFailure: false,
        followUpRounds: 1,
      })],
      [expect.objectContaining({
        step: 'implement.part-2',
        completionSettled: true,
        completionFailure: false,
        followUpRounds: 0,
      })],
      [expect.objectContaining({
        step: 'implement.part-3',
        completionSettled: true,
        completionFailure: false,
        followUpRounds: 0,
      })],
      [expect.objectContaining({
        step: 'implement.part-4',
        completionSettled: true,
        completionFailure: false,
        followUpRounds: 0,
      })],
      [expect.objectContaining({
        step: 'implement',
        completionSettled: true,
        completionFailure: false,
        followUpRounds: 2,
      })],
    ]));
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === 'reviewer')).toHaveLength(8);
    const teamLeaderInstructions = vi.mocked(runAgent).mock.calls
      .filter(([persona]) => persona?.includes('team-leader'))
      .map(([, instruction]) => instruction);
    expect(teamLeaderInstructions).toHaveLength(6);
    for (const instruction of teamLeaderInstructions) {
      expect(instruction).toContain('Inbox:');
      expect(instruction).toContain('/companion/implement');
    }
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('coder'))).toHaveLength(5);
    const partOneOutput = state.stepOutputs.get('implement.part-1');
    expect(partOneSessionIds).toEqual([undefined, partOneOutput?.sessionId]);
    expect(state.stepOutputs.get('implement.part-1')).toMatchObject({
      content: 'Companion finding fixed',
    });
    expect(state.stepOutputs.has('implement.part-3')).toBe(true);
    expect(state.stepOutputs.has('implement.part-4')).toBe(true);

    expect(companionDiffReader.readBaselineSha).toHaveBeenCalledOnce();
    expect(companionDiffReader.readDiff).toHaveBeenCalledTimes(expectedReviewRounds.length);
    expect(companionDiffReader.readDiff.mock.calls.every(([, baseline]) => (
      baseline === 'team-baseline'
    ))).toBe(true);

    const partMailboxPath = buildCompanionMailboxPath({
      cwd: tmpDir,
      runSlug: 'test-report-dir',
      runPathNamespace: [],
      stepName: 'implement.part-1',
      companionName: 'reviewer',
    });
    const teamMailboxPath = buildCompanionMailboxPath({
      cwd: tmpDir,
      runSlug: 'test-report-dir',
      runPathNamespace: [],
      stepName: 'implement',
      companionName: 'reviewer',
    });
    const partMailboxFindings = readFileSync(partMailboxPath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as CompanionFinding);
    const teamMailboxFindings = readFileSync(teamMailboxPath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as CompanionFinding);
    expect(partMailboxFindings).toEqual([{
      companion: 'reviewer',
      reviewedAt: expect.any(String),
      reviewedDigest: 'part-1-initial-digest',
      ...partOneFinding,
    }]);
    expect(teamMailboxFindings).toEqual([{
      companion: 'reviewer',
      reviewedAt: expect.any(String),
      reviewedDigest: 'part-2-cumulative-digest',
      ...teamFinding,
    }, {
      companion: 'reviewer',
      reviewedAt: expect.any(String),
      reviewedDigest: 'part-3-cumulative-digest',
      ...secondTeamFinding,
    }]);

    const usageRecords = readFileSync(usageLogger.filepath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as UsageEventLogRecord);
    const partUsageRecords = usageRecords.filter((record) => record.step.startsWith('implement.part-'));
    expect(partUsageRecords).toHaveLength(5);
    expect(partUsageRecords.map((record) => record.step)).toEqual([
      'implement.part-1',
      'implement.part-1',
      'implement.part-2',
      'implement.part-3',
      'implement.part-4',
    ]);
    expect(partUsageRecords.every((record) => record.step_type === 'team_leader')).toBe(true);
    expect(usageRecords.filter((record) => record.step === 'companion:reviewer')).toHaveLength(8);
  });

  it('Team selector が空でも part selector のレビューは Team 開始時の baseline を共有する', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: { ...step.teamLeader, maxConcurrency: 1 },
      companion: { fixed: [], pool: ['reviewer'] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const callOrder: string[] = [];
    const worktreeFile = join(tmpDir, 'src', 'a.ts');
    mkdirSync(join(tmpDir, 'src'), { recursive: true });
    const digestByWorktreeContent = new Map([
      ['part-1\n', 'part-1-digest'],
      ['part-2-cumulative\n', 'part-2-digest'],
    ]);
    const companionDiffReader = {
      readBaselineSha: vi.fn(async () => {
        callOrder.push('baseline');
        return 'team-start-baseline';
      }),
      readDiff: vi.fn(async (cwd: string, baseline: string) => {
        expect(cwd).toBe(tmpDir);
        expect(baseline).toBe('team-start-baseline');
        const worktreeContent = readFileSync(join(cwd, 'src', 'a.ts'), 'utf-8');
        const digest = digestByWorktreeContent.get(worktreeContent);
        if (digest === undefined) {
          throw new Error(`Unexpected worktree content: ${worktreeContent}`);
        }
        return {
          status: 'ok' as const,
          snapshot: {
            digest,
            changedLines: 1,
            content: `+${worktreeContent}`,
            changedFiles: ['src/a.ts'],
            fileFingerprints: { 'src/a.ts': digest },
            hunkFingerprints: { 'src/a.ts:1-1': digest },
            omittedBytes: 0,
            truncated: false,
          },
        };
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      selectorProvider: { provider: 'mock', model: 'selector-model' },
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock', model: 'reviewer-model' } },
      companionDiffReader,
    });
    const selectedReviewSteps: string[] = [];
    let selectorCallCount = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const personaName = typeof persona === 'string' ? persona : '';
      options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });
      if (personaName === 'companion-selector') {
        selectorCallCount += 1;
        callOrder.push(`selector:${selectorCallCount}`);
        return makeResponse({
          persona: 'companion-selector',
          structuredOutput: {
            selected_ids: selectorCallCount === 1 ? [] : ['reviewer'],
            rationale: selectorCallCount === 1 ? 'No Team reviewer applies.' : 'Review the part.',
          },
        });
      }
      if (personaName === 'reviewer') {
        const reviewedStep = instruction.includes('"label":"step_name","value":"implement.part-1"')
          ? 'implement.part-1'
          : instruction.includes('"label":"step_name","value":"implement.part-2"')
            ? 'implement.part-2'
            : 'unexpected';
        selectedReviewSteps.push(reviewedStep);
        return makeResponse({
          persona: 'reviewer',
          structuredOutput: { findings: [], notes: null },
        });
      }
      if (personaName.includes('team-leader')) {
        const required = options?.outputSchema?.required;
        return Array.isArray(required) && required.includes('done')
          ? makeResponse({
              persona: 'team-leader',
              structuredOutput: { done: true, reasoning: 'complete', cancelPartIds: [], parts: [] },
            })
          : makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                parts: [
                  { id: 'part-1', title: 'First', instruction: 'Implement first part' },
                  { id: 'part-2', title: 'Second', instruction: 'Implement second part' },
                ],
              },
            });
      }
      if (personaName.includes('coder')) {
        writeFileSync(
          worktreeFile,
          instruction.includes('Implement first part') ? 'part-1\n' : 'part-2-cumulative\n',
        );
        return makeResponse({ persona: 'coder', content: `${personaName} complete` });
      }
      throw new Error(`Unexpected mock persona: ${personaName}`);
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(callOrder[0]).toBe('baseline');
    expect(callOrder.indexOf('baseline')).toBeLessThan(callOrder.indexOf('selector:1'));
    expect(selectorCallCount).toBe(3);
    expect(selectedReviewSteps).toEqual(['implement.part-1', 'implement.part-2']);
    expect(companionDiffReader.readBaselineSha).toHaveBeenCalledOnce();
    expect(companionDiffReader.readDiff).toHaveBeenCalledTimes(2);
    expect(companionDiffReader.readDiff.mock.calls.every(([, baseline]) => (
      baseline === 'team-start-baseline'
    ))).toBe(true);
  });

  it('Team part の Companion follow-up 失敗を fail-soft で確定し初回応答を公開する', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: { ...step.teamLeader, maxConcurrency: 1 },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok',
        snapshot: {
          digest: 'follow-up-failure-digest',
          changedLines: 1,
          content: '+change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const companionCompletes = vi.fn();
    const companionRounds = vi.fn();
    const stepCompletes = vi.fn();
    const lifecycle: string[] = [];
    engine.on('companion:complete', (event) => {
      companionCompletes(event);
      if (event.step === 'implement.part-1' && event.completionFailure) {
        lifecycle.push('part-fail-soft');
      }
      if (event.step === 'implement') {
        lifecycle.push('team-complete');
      }
    });
    engine.on('companion:review_round', (event) => {
      companionRounds(event);
      if (event.step === 'implement') {
        lifecycle.push('team-review');
      }
    });
    engine.on('step:complete', (step, response, instruction, resumeStepName, workflowStack) => {
      stepCompletes(step, response, instruction, resumeStepName, workflowStack);
      if (step.name === 'implement') {
        lifecycle.push('parent-step-complete');
      }
    });

    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const personaName = typeof persona === 'string' ? persona : '';
      options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });
      if (personaName === 'reviewer') {
        const reviewsPartOne = instruction.includes(
          '"label":"step_name","value":"implement.part-1"',
        );
        return makeResponse({
          persona: 'reviewer',
          structuredOutput: reviewsPartOne
            ? {
                findings: [{
                  severity: 'must_fix',
                  file: 'src/a.ts',
                  line: 1,
                  finding: 'Fix the value.',
                }],
                notes: null,
              }
            : { findings: [], notes: null },
        });
      }
      if (personaName.includes('team-leader')) {
        const required = options?.outputSchema?.required;
        return Array.isArray(required) && required.includes('done')
          ? makeResponse({
              persona: 'team-leader',
              structuredOutput: { done: true, reasoning: 'enough', cancelPartIds: [], parts: [] },
            })
          : makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
              },
            });
      }
      if (personaName.includes('coder')) {
        if (instruction.includes('New companion findings')) {
          expect(options?.sessionId).toBe('part-session');
          throw new Error('follow-up provider failed');
        }
        return makeResponse({
          persona: 'coder',
          content: 'initial part response',
          sessionId: 'part-session',
        });
      }
      throw new Error(`Unexpected mock persona: ${personaName}`);
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.stepOutputs.get('implement.part-1')).toMatchObject({
      content: 'initial part response',
      sessionId: 'part-session',
    });
    expect(state.stepOutputs.get('implement')?.content).toContain('initial part response');
    expect(companionCompletes).toHaveBeenCalledWith(expect.objectContaining({
      step: 'implement.part-1',
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 1,
      reason: 'follow-up provider failed',
    }));
    expect(companionRounds).toHaveBeenCalledWith(expect.objectContaining({
      step: 'implement',
      trigger: 'completion',
      findingCount: 0,
    }));
    expect(companionCompletes).toHaveBeenCalledWith(expect.objectContaining({
      step: 'implement',
      completionSettled: true,
      completionFailure: false,
      followUpRounds: 0,
    }));
    expect(stepCompletes).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'implement' }),
      expect.objectContaining({
        status: 'done',
        content: expect.stringContaining('initial part response'),
      }),
      expect.any(String),
      expect.any(String),
      expect.any(Array),
    );
    expect(lifecycle).toEqual([
      'part-fail-soft',
      'team-review',
      'team-complete',
      'parent-step-complete',
    ]);
  });

  it('Team 終端の Companion provider 失敗を fail-soft で確定する', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: { ...step.teamLeader, maxConcurrency: 1 },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok',
        snapshot: {
          digest: 'provider-failure-digest',
          changedLines: 1,
          content: '+change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const companionCompletes = vi.fn();
    engine.on('companion:complete', companionCompletes);

    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const personaName = typeof persona === 'string' ? persona : '';
      options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });
      if (personaName === 'reviewer') {
        if (instruction.includes('"label":"step_name","value":"implement"')) {
          throw new Error('Team reviewer failed');
        }
        return makeResponse({
          persona: 'reviewer',
          structuredOutput: { findings: [], notes: null },
        });
      }
      if (personaName.includes('team-leader')) {
        const required = options?.outputSchema?.required;
        return Array.isArray(required) && required.includes('done')
          ? makeResponse({
              persona: 'team-leader',
              structuredOutput: { done: true, reasoning: 'enough', cancelPartIds: [], parts: [] },
            })
          : makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
              },
            });
      }
      if (personaName.includes('coder')) {
        return makeResponse({ persona: 'coder', content: 'part response' });
      }
      throw new Error(`Unexpected mock persona: ${personaName}`);
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.stepOutputs.get('implement.part-1')).toMatchObject({ content: 'part response' });
    expect(companionCompletes).toHaveBeenCalledWith(expect.objectContaining({
      step: 'implement',
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 0,
      reason: 'Team reviewer failed',
    }));
  });

  it('Team 終端の Companion review 中に親 AbortSignal が伝播し、補正 part と集約を停止する', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: { ...step.teamLeader, maxConcurrency: 1 },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok',
        snapshot: {
          digest: 'team-abort-digest',
          changedLines: 1,
          content: '+change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const abortController = new AbortController();
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
      abortSignal: abortController.signal,
    });
    const reviewerSteps: string[] = [];
    let teamLeaderCalls = 0;
    let coderCalls = 0;
    const abortReason = new Error('Team completion review aborted');

    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const personaName = typeof persona === 'string' ? persona : '';
      options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });
      if (personaName === 'reviewer') {
        if (instruction.includes('"label":"step_name","value":"implement"')) {
          reviewerSteps.push('implement');
          const signal = options?.abortSignal;
          if (signal === undefined) {
            throw new Error('Team completion review abortSignal is required');
          }
          abortController.abort(abortReason);
          expect(signal.aborted).toBe(true);
          throw abortReason;
        }
        reviewerSteps.push('implement.part-1');
        return makeResponse({
          persona: 'reviewer',
          structuredOutput: { findings: [], notes: null },
        });
      }
      if (personaName.includes('team-leader')) {
        teamLeaderCalls += 1;
        const required = options?.outputSchema?.required;
        return Array.isArray(required) && required.includes('done')
          ? makeResponse({
              persona: 'team-leader',
              structuredOutput: { done: true, reasoning: 'enough', cancelPartIds: [], parts: [] },
            })
          : makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
              },
            });
      }
      if (personaName.includes('coder')) {
        coderCalls += 1;
        return makeResponse({ persona: 'coder', content: 'part response' });
      }
      throw new Error(`Unexpected mock persona: ${personaName}`);
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(reviewerSteps).toEqual(['implement.part-1', 'implement']);
    expect(teamLeaderCalls).toBe(2);
    expect(coderCalls).toBe(1);
    expect(state.stepOutputs.has('implement.part-1')).toBe(true);
    expect(state.stepOutputs.get('implement')).toBeUndefined();
    expect(state.stepOutputs.has('implement.part-2')).toBe(false);
  });

  it('restores only valid part sessions when a sibling rate limit rolls back the Team Leader attempt', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: { ...step.teamLeader, maxConcurrency: 2 },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: { name: 'reviewer', description: 'Review the change', instruction: 'Review the change.',
        instructionRef: 'reviewer', intervalMs: 60_000 },
    };
    const partKey = JSON.stringify(['implement.part-1', 'mock', 'test']);
    const siblingKey = JSON.stringify(['implement.part-2', 'mock', 'test']);
    let markReplacementSaved!: () => void;
    const replacementSaved = new Promise<void>((resolve) => {
      markReplacementSaved = resolve;
    });
    const onSessionUpdate = vi.fn((key: string, id: string | undefined) => {
      if (key === partKey && id === 'replacement-session') markReplacementSaved();
    });
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      model: 'test',
      initialSessions: { [partKey]: 'refused-session', [siblingKey]: 'valid-sibling-session' },
      onSessionUpdate,
      companionEnabled: true,
      companionFixPolicy: 'single',
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader: {
        readBaselineSha: async () => 'baseline',
        readDiff: async () => ({ status: 'ok', snapshot: {
          digest: 'part-change', changedLines: 1, content: '+change', changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' }, hunkFingerprints: {}, omittedBytes: 0, truncated: false,
        } }),
      },
    });
    const partSessions: Array<string | undefined> = [];
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const personaName = typeof persona === 'string' ? persona : '';
      options.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });
      if (personaName === 'reviewer') {
        return makeResponse({ structuredOutput: {
          findings: reviewsCompanionStep(instruction, 'implement.part-1')
            ? [{ severity: 'must_fix', file: 'src/a.ts', line: 1, finding: 'Fix the value.' }]
            : [],
          notes: null,
        } });
      }
      if (personaName.includes('team-leader')) {
        const required = options.outputSchema?.required;
        return makeResponse({ structuredOutput: Array.isArray(required) && required.includes('done')
          ? { done: false, reasoning: 'Wait for the other part', cancelPartIds: [], parts: [] }
          : { parts: [
              { id: 'part-1', title: 'API', instruction: 'Implement API' },
              { id: 'part-2', title: 'Tests', instruction: 'Add tests' },
            ] } });
      }
      if (!personaName.includes('coder')) throw new Error(`Unexpected mock persona: ${personaName}`);
      if (instruction.includes('Add tests')) {
        await replacementSaved;
        return makeResponse({ status: 'rate_limited', error: 'Sibling rate limit', sessionId: 'trial-sibling-session' });
      }
      partSessions.push(options.sessionId);
      switch (partSessions.length) {
        case 1: return makeResponse({ content: 'API implemented', sessionId: 'refused-session' });
        case 2: return makeResponse({ status: 'error', content: '', error: 'Resume refused', sessionId: undefined,
          failureCategory: 'session_continuation_unsupported' });
        case 3: return makeResponse({ content: 'API fixed', sessionId: 'replacement-session' });
        default: throw new Error('Unexpected API part attempt');
      }
    });

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(partSessions).toEqual([undefined, 'refused-session', undefined]);
    expect(onSessionUpdate.mock.calls.filter(([key]) => key === siblingKey)).toEqual([
      [siblingKey, 'trial-sibling-session'], [siblingKey, 'valid-sibling-session'],
    ]);
    expect(state.personaSessions.get(siblingKey)).toBe('valid-sibling-session');
    expect(onSessionUpdate.mock.calls.filter(([key]) => key === partKey)).toEqual([
      [partKey, undefined], [partKey, 'replacement-session'], [partKey, undefined],
    ]);
    expect(state.personaSessions.has(partKey)).toBe(false);
  });

  it('Team part の Companion follow-up 中断時は初回応答を公開しない', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: { ...step.teamLeader, maxConcurrency: 2 },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok',
        snapshot: {
          digest: 'abort-digest',
          changedLines: 1,
          content: '+change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const companionCompletes = vi.fn();
    engine.on('companion:complete', companionCompletes);

    let markFollowUpStarted: (() => void) | undefined;
    const followUpStarted = new Promise<void>((resolve) => {
      markFollowUpStarted = resolve;
    });
    let followUpSessionId: string | undefined;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const personaName = typeof persona === 'string' ? persona : '';
      options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });
      if (personaName === 'reviewer') {
        const reviewsPartOne = instruction.includes(
          '"label":"step_name","value":"implement.part-1"',
        );
        return makeResponse({
          persona: 'reviewer',
          structuredOutput: reviewsPartOne
            ? {
                findings: [{
                  severity: 'must_fix',
                  file: 'src/a.ts',
                  line: 1,
                  finding: 'Fix the value.',
                }],
                notes: null,
              }
            : { findings: [], notes: null },
        });
      }
      if (personaName.includes('team-leader')) {
        const required = options?.outputSchema?.required;
        return Array.isArray(required) && required.includes('done')
          ? makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                done: true,
                reasoning: 'part-2 is sufficient',
                cancelPartIds: ['part-1'],
                parts: [],
              },
            })
          : makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                parts: [
                  { id: 'part-1', title: 'API', instruction: 'Implement API' },
                  { id: 'part-2', title: 'Test', instruction: 'Add tests' },
                ],
              },
            });
      }
      if (personaName.includes('coder')) {
        if (instruction.includes('New companion findings')) {
          followUpSessionId = options?.sessionId;
          markFollowUpStarted?.();
          const signal = options?.abortSignal;
          if (signal === undefined) throw new Error('part abortSignal is required');
          return new Promise<AgentResponse>((_resolve, reject) => {
            const rejectWithReason = (): void => reject(signal.reason);
            if (signal.aborted) {
              rejectWithReason();
              return;
            }
            signal.addEventListener('abort', rejectWithReason, { once: true });
          });
        }
        if (instruction.includes('Add tests')) {
          await followUpStarted;
          return makeResponse({ persona: 'coder', content: 'part-2 response' });
        }
        return makeResponse({
          persona: 'coder',
          content: 'part-1 initial response',
          sessionId: 'part-1-session',
        });
      }
      throw new Error(`Unexpected mock persona: ${personaName}`);
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(followUpSessionId).toBe('part-1-session');
    expect(state.stepOutputs.has('implement.part-1')).toBe(false);
    expect(state.stepOutputs.get('implement.part-2')).toMatchObject({ content: 'part-2 response' });
    expect(companionCompletes.mock.calls.some(([payload]) => payload.step === 'implement.part-1')).toBe(false);
  });

  it('WorkflowEngineのTeam Leader worker streamでcompletion前にlive reviewを開始する', async () => {
    vi.useFakeTimers();
    let releaseWorker: (() => void) | undefined;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    let workerStreamed = false;
    let liveLeaderCallCount = 0;
    const reviewOrder: string[] = [];
    const reviewedRounds: Array<{
      step: string;
      trigger: 'quiet' | 'forced' | 'completion' | 'commit';
      digest: string;
    }> = [];
    const companionStarts: Array<{ step: string; reviewMode: 'completion' | 'live' }> = [];
    const initialSnapshot: CompanionDiff = {
      digest: 'baseline-digest',
      changedLines: 0,
      content: '',
      changedFiles: [],
      fileFingerprints: {},
      hunkFingerprints: {},
      omittedBytes: 0,
      truncated: false,
    };
    let currentSnapshot = initialSnapshot;
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockImplementation(async () => ({
        status: 'ok' as const,
        snapshot: currentSnapshot,
      })),
    };
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: {
        ...step.teamLeader,
        maxConcurrency: 1,
      },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionReviewMode: 'live',
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    engine.on('companion:start', (event) => companionStarts.push({
      step: event.step,
      reviewMode: event.reviewMode,
    }));
    engine.on('companion:review_round', (event) => reviewedRounds.push({
      step: event.step,
      trigger: event.trigger,
      digest: event.digest,
    }));
    let runPromise: ReturnType<WorkflowEngine['run']> | undefined;

    try {
      vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
        const personaName = typeof persona === 'string' ? persona : '';
        options?.onPromptResolved?.({
          systemPrompt: personaName,
          userInstruction: instruction,
        });

        if (personaName.includes('team-leader')) {
          liveLeaderCallCount += 1;
          if (liveLeaderCallCount === 1) {
            currentSnapshot = {
              ...initialSnapshot,
              digest: 'live-digest',
              changedLines: 12,
              content: '+live change\n',
              changedFiles: ['src/live.ts'],
              fileFingerprints: { 'src/live.ts': 'live-file' },
              hunkFingerprints: { 'src/live.ts:1-12': 'live-hunk' },
            };
            if (options?.onStream === undefined) {
              throw new Error('Team Leader did not receive onStream');
            }
            options.onStream({
              type: 'tool_use',
              data: { tool: 'Edit', id: 'leader-edit-1', input: { file_path: 'src/live.ts' } },
            });
          }
          return liveLeaderCallCount === 1
            ? makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
              },
            })
            : makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                done: true,
                reasoning: 'enough',
                cancelPartIds: [],
                parts: [],
              },
            });
        }

        if (personaName.includes('coder')) {
          currentSnapshot = {
            ...initialSnapshot,
            digest: 'live-digest',
            changedLines: 12,
            content: '+live change\n',
            changedFiles: ['src/live.ts'],
            fileFingerprints: { 'src/live.ts': 'live-file' },
            hunkFingerprints: { 'src/live.ts:1-12': 'live-hunk' },
          };
          if (options?.onStream === undefined) {
            throw new Error('Team Leader worker did not receive onStream');
          }
          options.onStream({
            type: 'tool_use',
            data: { tool: 'Edit', id: 'edit-1', input: { file_path: 'src/live.ts' } },
          });
          workerStreamed = true;
          await workerGate;
          reviewOrder.push('worker-complete');
          return makeResponse({ persona: 'coder', content: 'worker complete' });
        }

        if (personaName === 'reviewer') {
          reviewOrder.push('review-start');
          return makeResponse({
            persona: 'reviewer',
            structuredOutput: { findings: [], notes: null },
          });
        }

        throw new Error(`Unexpected agent persona: ${personaName}`);
      });
      vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

      const workflowPromise = engine.run();
      runPromise = workflowPromise;
      await vi.waitFor(() => expect(workerStreamed).toBe(true), { timeout: 1_000 });
      await vi.advanceTimersByTimeAsync(COMPANION_CHANGE_DEBOUNCE_MS);
      await vi.waitFor(() => expect(reviewOrder).toContain('review-start'), { timeout: 1_000 });
      await vi.waitFor(() => expect(reviewedRounds).toContainEqual({
        step: 'implement.part-1',
        trigger: 'quiet',
        digest: 'live-digest',
      }), { timeout: 1_000 });
      await vi.waitFor(() => expect(reviewedRounds).toContainEqual({
        step: 'implement',
        trigger: 'quiet',
        digest: 'live-digest',
      }), { timeout: 1_000 });
      expect(reviewedRounds.filter(({ step }) => step === 'implement')).toHaveLength(1);
      expect(companionStarts).toContainEqual({ step: 'implement', reviewMode: 'live' });
      currentSnapshot = {
        ...initialSnapshot,
        digest: 'completion-digest',
        changedLines: 18,
        content: '+live change\n+completion change\n',
        changedFiles: ['src/live.ts'],
        fileFingerprints: { 'src/live.ts': 'completion-file' },
        hunkFingerprints: { 'src/live.ts:1-18': 'completion-hunk' },
      };
      releaseWorker?.();

      const state = await workflowPromise;
      expect(reviewOrder.indexOf('worker-complete'))
        .toBeGreaterThan(reviewOrder.indexOf('review-start'));
      expect(reviewedRounds).toEqual(expect.arrayContaining([
        { step: 'implement.part-1', trigger: 'quiet', digest: 'live-digest' },
        { step: 'implement.part-1', trigger: 'completion', digest: 'completion-digest' },
        { step: 'implement', trigger: 'quiet', digest: 'live-digest' },
        { step: 'implement', trigger: 'completion', digest: 'completion-digest' },
      ]));
      expect(reviewedRounds.filter(({ step }) => step === 'implement')).toHaveLength(2);
      expect(state.status).toBe('completed');
    } finally {
      releaseWorker?.();
      await runPromise?.catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it.each([
    ['明示的な無効化', false],
    ['既定の無効化', undefined],
  ] as const)('%sでは Team Leader の通常実行と親 skip event を維持する', async (
    _caseName,
    companionEnabled,
  ) => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn(),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const companionStarts = vi.fn();
    const companionReviewSkips: Array<{ step: string; reason: string }> = [];
    engine.on('companion:start', companionStarts);
    engine.on('companion:review_skipped', (payload) => {
      companionReviewSkips.push({ step: payload.step, reason: payload.reason });
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', cancelPartIds: [], parts: [] },
      }),
    );
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(companionStarts).not.toHaveBeenCalled();
    expect(companionDiffReader.readBaselineSha).not.toHaveBeenCalled();
    expect(companionDiffReader.readDiff).not.toHaveBeenCalled();
    expect(vi.mocked(runAgent).mock.calls.some(([persona]) => persona === 'reviewer')).toBe(false);
    expect(companionReviewSkips).toEqual([
      { step: 'implement', reason: 'companion_disabled' },
    ]);
  });

  it('Companion未宣言のTeam LeaderはCompanion infrastructureを使用せず通常実行する', async () => {
    const config = buildTeamLeaderConfig();
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn(),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const companionStarts = vi.fn();
    const companionRounds = vi.fn();
    const companionFindings = vi.fn();
    const companionFixRounds = vi.fn();
    const companionCompletes = vi.fn();
    engine.on('companion:start', companionStarts);
    engine.on('companion:review_round', companionRounds);
    engine.on('companion:finding', companionFindings);
    engine.on('companion:fix_round', companionFixRounds);
    engine.on('companion:complete', companionCompletes);

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    );
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.stepOutputs.get('implement')?.content).toContain('API done');
    expect(companionDiffReader.readBaselineSha).not.toHaveBeenCalled();
    expect(companionDiffReader.readDiff).not.toHaveBeenCalled();
    expect(companionStarts).not.toHaveBeenCalled();
    expect(companionRounds).not.toHaveBeenCalled();
    expect(companionFindings).not.toHaveBeenCalled();
    expect(companionFixRounds).not.toHaveBeenCalled();
    expect(companionCompletes).not.toHaveBeenCalled();
    expect(vi.mocked(runAgent).mock.calls.some(([persona]) => persona === 'reviewer')).toBe(false);
  });

  it('WorkflowEngineのTeam Leaderはcompletion modeでworker応答中のlive triggerを保留する', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let releaseWorker: (() => void) | undefined;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    let workerStreamed = false;
    let leaderCallCount = 0;
    const reviewedRounds: Array<{ step: string; trigger: string }> = [];
    const initialSnapshot: CompanionDiff = {
      digest: 'baseline-digest',
      changedLines: 0,
      content: '',
      changedFiles: [],
      fileFingerprints: {},
      hunkFingerprints: {},
      omittedBytes: 0,
      truncated: false,
    };
    let currentSnapshot = initialSnapshot;
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockImplementation(async () => ({
        status: 'ok' as const,
        snapshot: currentSnapshot,
      })),
    };
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      allowGitCommit: true,
      teamLeader: { ...step.teamLeader, maxConcurrency: 1 },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 250,
      },
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionReviewMode: 'completion',
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    engine.on('companion:review_round', (event) => reviewedRounds.push({
      step: event.step,
      trigger: event.trigger,
    }));
    let runPromise: ReturnType<WorkflowEngine['run']> | undefined;

    try {
      vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
        const personaName = typeof persona === 'string' ? persona : '';
        options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });

        if (personaName.includes('team-leader')) {
          leaderCallCount += 1;
          return leaderCallCount === 1
            ? makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
              },
            })
            : makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                done: true,
                reasoning: 'enough',
                cancelPartIds: [],
                parts: [],
              },
            });
        }

        if (personaName.includes('coder')) {
          currentSnapshot = {
            ...initialSnapshot,
            digest: 'completion-digest',
            changedLines: 12,
            content: '+completion change\n',
            changedFiles: ['src/completion.ts'],
            fileFingerprints: { 'src/completion.ts': 'completion-file' },
            hunkFingerprints: { 'src/completion.ts:1-12': 'completion-hunk' },
          };
          if (options?.onStream === undefined) {
            throw new Error('Team Leader worker did not receive onStream');
          }
          options.onStream({
            type: 'tool_use',
            data: { tool: 'Edit', id: 'edit-1', input: { file_path: 'src/completion.ts' } },
          });
          options.onStream({
            type: 'tool_use',
            data: { tool: 'Bash', id: 'commit-1', input: { command: 'git commit -am "change"' } },
          });
          workerStreamed = true;
          await workerGate;
          return makeResponse({ persona: 'coder', content: 'worker complete' });
        }

        if (personaName === 'reviewer') {
          return makeResponse({
            persona: 'reviewer',
            structuredOutput: { findings: [], notes: null },
          });
        }

        throw new Error(`Unexpected agent persona: ${personaName}`);
      });
      vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

      const workflowPromise = engine.run();
      runPromise = workflowPromise;
      await vi.waitFor(() => expect(workerStreamed).toBe(true), { timeout: 1_000 });
      await vi.advanceTimersByTimeAsync(1_000);

      expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === 'reviewer')).toHaveLength(0);
      expect(reviewedRounds).toEqual([]);

      releaseWorker?.();
      const state = await workflowPromise;

      expect(state.status).toBe('completed');
      expect(reviewedRounds).toEqual([
        { step: 'implement.part-1', trigger: 'completion' },
        { step: 'implement', trigger: 'completion' },
      ]);
      expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === 'reviewer')).toHaveLength(2);
    } finally {
      releaseWorker?.();
      await runPromise?.catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it.each([
    {
      label: 'follow-up の取消指定を通常 part に適用しない',
      normalCancelPartIds: [],
      followUpCancelPartIds: ['part-old'],
      obsoletePartRuns: true,
    },
    {
      label: '通常応答自身の取消指定を維持する',
      normalCancelPartIds: ['part-old'],
      followUpCancelPartIds: [],
      obsoletePartRuns: false,
    },
  ])('Team Leader の single policy は accepted finding を一度だけ advisory feedback に渡して終端する（$label）', async ({
    normalCancelPartIds,
    followUpCancelPartIds,
    obsoletePartRuns,
  }) => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: {
        ...step.teamLeader,
        maxConcurrency: 1,
      },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok',
        snapshot: {
          digest: 'team-leader-digest',
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const completeEvents: unknown[] = [];
    const fixRoundEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });
    engine.on('companion:fix_round', (event) => {
      if (event.step === 'implement') fixRoundEvents.push(event);
    });

    mockTeamLeaderPersonaResponses({
      teamLeader: [
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            parts: [
              { id: 'part-1', title: 'API', instruction: 'Implement API' },
              { id: 'part-old', title: 'Obsolete', instruction: 'Do obsolete work' },
            ],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: false,
            reasoning: 'replace obsolete work',
            cancelPartIds: normalCancelPartIds,
            parts: [{ id: 'part-A', title: 'Fix', instruction: 'Apply the accepted fix' }],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: true,
            reasoning: 'all work completed',
            cancelPartIds: [],
            parts: [],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: false,
            reasoning: 'advisory follow-up complete',
            cancelPartIds: followUpCancelPartIds,
            parts: [{
              id: 'part-companion-fix',
              title: 'Companion fix',
              instruction: 'Apply the accepted Companion finding',
            }],
          },
        }),
      ],
      coder: [
        makeResponse({ persona: 'coder', content: 'API done' }),
        ...(obsoletePartRuns
          ? [makeResponse({ persona: 'coder', content: 'Obsolete part kept' })]
          : []),
        makeResponse({ persona: 'coder', content: 'Fix applied' }),
        makeResponse({ persona: 'coder', content: 'Companion fix applied' }),
      ],
      companions: {
        reviewer: [makeResponse({
          persona: 'reviewer',
          structuredOutput: {
            findings: [{
              severity: 'must_fix',
              file: 'src/a.ts',
              line: 1,
              finding: 'Fix the accepted defect.',
            }],
            notes: null,
          },
        })],
      },
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.companion).toEqual(expect.objectContaining({
      completionSettled: true,
      followUpRounds: 1,
    }));
    expect(completeEvents).toHaveLength(1);
    expect(fixRoundEvents).toEqual([{
      step: 'implement',
      sequence: 2,
      findingCount: 1,
    }]);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona, prompt]) => (
      persona === 'reviewer' && reviewsCompanionStep(prompt, 'implement')
    ))).toHaveLength(1);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('coder')))
      .toHaveLength(obsoletePartRuns ? 4 : 3);
    const teamLeaderInstructions = vi.mocked(runAgent).mock.calls
      .filter(([persona]) => persona?.includes('team-leader'))
      .map(([, prompt]) => prompt);
    expect(teamLeaderInstructions).toHaveLength(4);
    const advisoryFollowUpInstruction = teamLeaderInstructions.find((prompt) => prompt.includes(
      'New companion findings were appended as advisory reference information.',
    ));
    expect(advisoryFollowUpInstruction).toContain('BEGIN COMPANION EVIDENCE');
    const output = state.stepOutputs.get('implement');
    expect(output?.content).toContain('Fix applied');
    expect(output?.content).toContain('Companion fix applied');
    if (obsoletePartRuns) {
      expect(output?.content).toContain('Obsolete part kept');
    } else {
      expect(output?.content).not.toContain('Obsolete part kept');
    }
  });

  it.each([
    {
      label: 'done=true で correction part がない',
      followUp: {
        done: true,
        reasoning: 'no correction required',
        cancelPartIds: [],
        parts: [],
      },
    },
    {
      label: 'done=false で correction part がない',
      followUp: {
        done: false,
        reasoning: 'no correction planned',
        cancelPartIds: [],
        parts: [],
      },
    },
    {
      label: '既存 part ID だけを返す',
      followUp: {
        done: false,
        reasoning: 'repeat the completed part',
        cancelPartIds: [],
        parts: [{ id: 'part-1', title: 'Duplicate', instruction: 'Repeat completed work' }],
      },
    },
  ])('Team Leader の single policy は $label follow-up を failure に確定する', async ({ followUp }) => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok' as const,
        snapshot: {
          digest: 'team-leader-no-op-correction-digest',
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const completeEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });

    mockTeamLeaderPersonaResponses({
      teamLeader: [
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: true,
            reasoning: 'initial work completed',
            cancelPartIds: [],
            parts: [],
          },
        }),
        makeResponse({ persona: 'team-leader', structuredOutput: followUp }),
      ],
      coder: [makeResponse({ persona: 'coder', content: 'API done' })],
      companions: {
        reviewer: [makeResponse({
          persona: 'reviewer',
          structuredOutput: {
            findings: [{
              severity: 'must_fix',
              file: 'src/a.ts',
              line: 1,
              finding: 'Fix the accepted defect.',
            }],
            notes: null,
          },
        })],
      },
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.companion).toEqual(expect.objectContaining({
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 1,
      reason: 'Team Companion correction planning did not schedule a correction part',
    }));
    expect(completeEvents).toEqual([expect.objectContaining({
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 1,
      reason: 'Team Companion correction planning did not schedule a correction part',
    })]);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('coder'))).toHaveLength(1);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('team-leader'))).toHaveLength(3);
  });

  it.each([
    {
      label: '成功後だけ成功',
      correctionResponse: makeResponse({ persona: 'coder', content: 'Correction applied' }),
      expectedCompletion: {
        completionSettled: true,
        followUpRounds: 1,
      },
    },
    {
      label: '失敗時は failure',
      correctionResponse: makeResponse({
        persona: 'coder',
        status: 'error',
        content: '',
        error: 'correction worker failed',
      }),
      expectedCompletion: {
        completionSettled: false,
        completionFailure: true,
        followUpRounds: 1,
        reason: 'Team leader correction failed: part-fix (error): correction worker failed',
      },
    },
  ])('Team Leader の single policy は correction worker の settle 前に complete せず $label を確定する', async ({
    correctionResponse,
    expectedCompletion,
  }) => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: {
        ...step.teamLeader,
        maxConcurrency: 1,
      },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok' as const,
        snapshot: {
          digest: 'team-leader-gated-correction-digest',
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const completeEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });
    let markCorrectionStarted: (() => void) | undefined;
    const correctionStarted = new Promise<void>((resolve) => {
      markCorrectionStarted = resolve;
    });
    let releaseCorrection: (() => void) | undefined;
    const correctionGate = new Promise<void>((resolve) => {
      releaseCorrection = resolve;
    });
    let teamLeaderCallCount = 0;
    let coderCallCount = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const personaName = typeof persona === 'string' ? persona : '';
      options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });

      if (personaName.includes('team-leader')) {
        teamLeaderCallCount += 1;
        if (teamLeaderCallCount === 1) {
          return makeResponse({
            persona: 'team-leader',
            structuredOutput: {
              parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
            },
          });
        }
        if (teamLeaderCallCount === 2) {
          return makeResponse({
            persona: 'team-leader',
            structuredOutput: {
              done: true,
              reasoning: 'initial work completed',
              cancelPartIds: [],
              parts: [],
            },
          });
        }
        if (teamLeaderCallCount === 3) {
          return makeResponse({
            persona: 'team-leader',
            structuredOutput: {
              done: false,
              reasoning: 'run one correction batch',
              cancelPartIds: [],
              parts: [{ id: 'part-fix', title: 'Fix', instruction: 'Apply the accepted fix' }],
            },
          });
        }
        throw new Error('Single correction unexpectedly resumed Team Leader planning');
      }

      if (personaName.includes('coder')) {
        coderCallCount += 1;
        if (coderCallCount === 2) {
          markCorrectionStarted?.();
          await correctionGate;
          return correctionResponse;
        }
        return makeResponse({ persona: 'coder', content: 'API done' });
      }

      if (personaName === 'reviewer') {
        if (!reviewsCompanionStep(instruction, 'implement')) {
          return makeResponse({
            persona: 'reviewer',
            structuredOutput: { findings: [], notes: null },
          });
        }
        return makeResponse({
          persona: 'reviewer',
          structuredOutput: {
            findings: [{
              severity: 'must_fix',
              file: 'src/a.ts',
              line: 1,
              finding: 'Fix the accepted defect.',
            }],
            notes: null,
          },
        });
      }

      throw new Error(`Unexpected Team Leader test persona: ${personaName}`);
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });
    let runPromise: ReturnType<WorkflowEngine['run']> | undefined;

    try {
      runPromise = engine.run();
      await correctionStarted;

      expect(completeEvents).toHaveLength(0);
      expect(teamLeaderCallCount).toBe(3);

      releaseCorrection?.();
      const state = await runPromise;

      expect(state.status).toBe('completed');
      expect(state.companion).toEqual(expect.objectContaining(expectedCompletion));
      expect(completeEvents).toEqual([expect.objectContaining(expectedCompletion)]);
      expect(teamLeaderCallCount).toBe(3);
      expect(coderCallCount).toBe(2);
    } finally {
      releaseCorrection?.();
      await runPromise?.catch(() => undefined);
    }
  });

  it('Team Leader の single policy は correction の done + rate_limited で成功 part を残し Team fallback に流さない', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: {
        ...step.teamLeader,
        maxConcurrency: 1,
      },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok' as const,
        snapshot: {
          digest: 'team-leader-correction-rate-limit-digest',
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
      rateLimitFallback: {
        switchChain: [{ provider: 'codex', model: 'fallback-model' }],
      },
    });
    const completeEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });

    mockTeamLeaderPersonaResponses({
      teamLeader: [
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: true,
            reasoning: 'initial work completed',
            cancelPartIds: [],
            parts: [],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: false,
            reasoning: 'run one correction batch',
            cancelPartIds: [],
            parts: [
              { id: 'part-fix-done', title: 'Successful fix', instruction: 'Apply the first accepted fix' },
              { id: 'part-fix-rate-limited', title: 'Rate-limited fix', instruction: 'Apply the second accepted fix' },
            ],
          },
        }),
      ],
      coder: [
        makeResponse({ persona: 'coder', content: 'API done' }),
        makeResponse({ persona: 'coder', content: 'Successful correction retained' }),
        makeResponse({
          persona: 'coder',
          status: 'rate_limited',
          content: '',
          error: 'Correction provider rate limited',
          errorKind: 'rate_limit',
          rateLimitInfo: {
            provider: 'mock',
            detectedAt: new Date('2026-08-27T00:00:00.000Z'),
            source: 'stream_marker',
          },
        }),
      ],
      companions: {
        reviewer: [makeResponse({
          persona: 'reviewer',
          structuredOutput: {
            findings: [{
              severity: 'must_fix',
              file: 'src/a.ts',
              line: 1,
              finding: 'Fix the accepted defect.',
            }],
            notes: null,
          },
        })],
      },
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    const expectedCompletion = {
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 1,
      reason: 'Team leader correction failed: part-fix-rate-limited (rate_limited): Correction provider rate limited',
    };
    expect(state.status).toBe('completed');
    expect(state.companion).toEqual(expect.objectContaining(expectedCompletion));
    expect(completeEvents).toEqual([expect.objectContaining(expectedCompletion)]);
    expect(state.pendingFallback).toBeUndefined();
    expect(state.rateLimitFallbackState).toBeUndefined();
    expect(state.stepOutputs.get('implement')?.content).toContain('API done');
    expect(state.stepOutputs.get('implement')?.content).toContain('Successful correction retained');
    expect(state.stepOutputs.get('implement')?.content).not.toContain('Correction provider rate limited');
    expect(vi.mocked(runAgent).mock.calls.filter(([persona, prompt]) => (
      persona === 'reviewer' && reviewsCompanionStep(prompt, 'implement')
    ))).toHaveLength(1);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('team-leader'))).toHaveLength(3);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('coder'))).toHaveLength(3);
    expect(vi.mocked(runAgent).mock.calls.some(([, , options]) => (
      options?.resolvedProvider === 'codex'
    ))).toBe(false);
  });

  it('Team Leader の single policy は correction の done + cancellation で成功 part だけを集約に残す', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: {
        ...step.teamLeader,
        maxConcurrency: 1,
      },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok' as const,
        snapshot: {
          digest: 'team-leader-correction-cancellation-digest',
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const completeEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });
    let teamLeaderCalls = 0;
    let coderCalls = 0;
    let teamReviewCalls = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const personaName = typeof persona === 'string' ? persona : '';
      options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });

      if (personaName === 'reviewer') {
        if (!reviewsCompanionStep(instruction, 'implement')) {
          return makeResponse({
            persona: 'reviewer',
            structuredOutput: { findings: [], notes: null },
          });
        }
        teamReviewCalls += 1;
        return makeResponse({
          persona: 'reviewer',
          structuredOutput: {
            findings: [{
              severity: 'must_fix',
              file: 'src/a.ts',
              line: 1,
              finding: 'Apply both independent corrections.',
            }],
            notes: null,
          },
        });
      }

      if (personaName.includes('team-leader')) {
        teamLeaderCalls += 1;
        if (teamLeaderCalls === 1) {
          return makeResponse({
            persona: 'team-leader',
            structuredOutput: {
              parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
            },
          });
        }
        if (teamLeaderCalls === 2) {
          return makeResponse({
            persona: 'team-leader',
            structuredOutput: {
              done: true,
              reasoning: 'initial work completed',
              cancelPartIds: [],
              parts: [],
            },
          });
        }
        if (teamLeaderCalls === 3) {
          return makeResponse({
            persona: 'team-leader',
            structuredOutput: {
              done: false,
              reasoning: 'run one correction batch',
              cancelPartIds: [],
              parts: [
                { id: 'part-fix-done', title: 'Successful fix', instruction: 'Apply the first accepted fix' },
                { id: 'part-fix-cancelled', title: 'Cancelled fix', instruction: 'Apply the second accepted fix' },
              ],
            },
          });
        }
        throw new Error('Single correction unexpectedly resumed Team Leader planning');
      }

      if (personaName.includes('coder')) {
        coderCalls += 1;
        if (coderCalls === 1) {
          return makeResponse({ persona: 'coder', content: 'API done' });
        }
        if (coderCalls === 2) {
          return makeResponse({ persona: 'coder', content: 'Successful correction retained' });
        }
        if (coderCalls === 3) {
          throw createTeamLeaderPartCancellation('part-fix-cancelled');
        }
        throw new Error(`Unexpected coder call ${coderCalls}`);
      }

      throw new Error(`Unexpected Team Leader test persona: ${personaName}`);
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    const expectedCompletion = {
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 1,
      reason: 'Team leader correction did not settle: missing results for part-fix-cancelled',
    };
    expect(state.status).toBe('completed');
    expect(state.companion).toEqual(expect.objectContaining(expectedCompletion));
    expect(completeEvents).toEqual([expect.objectContaining(expectedCompletion)]);
    expect(state.stepOutputs.get('implement')?.content).toContain('API done');
    expect(state.stepOutputs.get('implement')?.content).toContain('Successful correction retained');
    expect(state.stepOutputs.get('implement')?.content).not.toContain('part-fix-cancelled');
    expect(teamReviewCalls).toBe(1);
    expect(teamLeaderCalls).toBe(3);
    expect(coderCalls).toBe(3);
  });

  it('Team Leader の correction routing は Codex candidate の Claude alias model を worker に渡す', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: {
        ...step.teamLeader,
        partTags: ['implementation'],
      },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const autoRouting: AutoRoutingConfig = {
      strategy: 'balanced',
      router: {
        provider: 'claude-sdk',
        model: 'claude-haiku-4-5-20251001',
      },
      candidates: [
        {
          name: 'leader',
          description: 'Team leader planning',
          provider: 'mock',
          model: 'leader-model',
          routingTier: 'medium',
        },
        {
          name: 'coding',
          description: 'Implementation',
          provider: 'mock',
          model: 'coding-model',
          routingTier: 'low',
        },
        {
          name: 'codex-correction',
          description: 'Codex correction route',
          provider: 'codex',
          model: 'sonnet',
          routingTier: 'high',
        },
      ],
      defaultPool: 'general',
      candidatePools: {
        general: {
          candidates: ['coding', 'codex-correction'],
          fallback: 'coding',
        },
      },
      poolRules: {
        tags: { implementation: 'general' },
        steps: { implement: 'general' },
      },
      rules: {
        steps: { implement: 'leader' },
      },
    };
    const estimate = vi.fn().mockImplementation(async (snapshot) => ({
      requiredTier: snapshot.step.instruction.includes('Apply the accepted fix') ? 'high' : 'low',
      reasonCodes: ['focused-change'],
    }));
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok' as const,
        snapshot: {
          digest: 'team-leader-correction-routing-failure-digest',
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
      autoRouting,
      autoRoutingEstimator: { estimate },
    });
    const completeEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });

    mockTeamLeaderPersonaResponses({
      teamLeader: [
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: true,
            reasoning: 'initial work completed',
            cancelPartIds: [],
            parts: [],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: false,
            reasoning: 'run one correction batch',
            cancelPartIds: [],
            parts: [{ id: 'part-fix', title: 'Fix', instruction: 'Apply the accepted fix' }],
          },
        }),
      ],
      coder: [
        makeResponse({ persona: 'coder', content: 'API done' }),
        makeResponse({ persona: 'coder', content: 'Correction applied' }),
      ],
      companions: {
        reviewer: [makeResponse({
          persona: 'reviewer',
          structuredOutput: {
            findings: [{
              severity: 'must_fix',
              file: 'src/a.ts',
              line: 1,
              finding: 'Fix the accepted defect.',
            }],
            notes: null,
          },
        })],
      },
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    const expectedCompletion = {
      completionSettled: true,
      followUpRounds: 1,
    };
    expect(state.status).toBe('completed');
    expect(state.companion).toEqual(expect.objectContaining(expectedCompletion));
    expect(completeEvents).toEqual([expect.objectContaining(expectedCompletion)]);
    expect(estimate).toHaveBeenCalledTimes(2);
    expect(state.stepOutputs.get('implement')?.content).toContain('Correction applied');
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('coder'))).toHaveLength(2);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('team-leader'))).toHaveLength(3);
    expect(vi.mocked(runAgent).mock.calls.some(([, , options]) => (
      options?.resolvedProvider === 'codex' && options.resolvedModel === 'sonnet'
    ))).toBe(true);
  });

  it.each([
    {
      label: 'correction planner',
      abortStage: 'planner' as const,
      expectedCoderCalls: 1,
    },
    {
      label: 'correction worker',
      abortStage: 'worker' as const,
      expectedCoderCalls: 2,
    },
  ])('Team Leader の single policy は親 abort 中の $label を complete に変換しない', async ({
    abortStage,
    expectedCoderCalls,
  }) => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: {
        ...step.teamLeader,
        maxConcurrency: 1,
      },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok' as const,
        snapshot: {
          digest: `team-leader-${abortStage}-abort-digest`,
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const abortController = new AbortController();
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
      abortSignal: abortController.signal,
    });
    const completeEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });
    const abortReason = new Error(`${abortStage} parent abort`);
    let teamLeaderCalls = 0;
    let coderCalls = 0;
    let teamReviewCalls = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const personaName = typeof persona === 'string' ? persona : '';
      options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });

      if (personaName === 'reviewer') {
        if (!reviewsCompanionStep(instruction, 'implement')) {
          return makeResponse({
            persona: 'reviewer',
            structuredOutput: { findings: [], notes: null },
          });
        }
        teamReviewCalls += 1;
        return makeResponse({
          persona: 'reviewer',
          structuredOutput: {
            findings: [{
              severity: 'must_fix',
              file: 'src/a.ts',
              line: 1,
              finding: 'Fix the accepted defect.',
            }],
            notes: null,
          },
        });
      }

      if (personaName.includes('team-leader')) {
        teamLeaderCalls += 1;
        if (teamLeaderCalls === 1) {
          return makeResponse({
            persona: 'team-leader',
            structuredOutput: {
              parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
            },
          });
        }
        if (teamLeaderCalls === 2) {
          return makeResponse({
            persona: 'team-leader',
            structuredOutput: {
              done: true,
              reasoning: 'initial work completed',
              cancelPartIds: [],
              parts: [],
            },
          });
        }
        if (teamLeaderCalls === 3 && abortStage === 'planner') {
          abortController.abort(abortReason);
          expect(options?.abortSignal?.aborted).toBe(true);
          throw abortReason;
        }
        if (teamLeaderCalls === 3) {
          return makeResponse({
            persona: 'team-leader',
            structuredOutput: {
              done: false,
              reasoning: 'run one correction batch',
              cancelPartIds: [],
              parts: [{ id: 'part-fix', title: 'Fix', instruction: 'Apply the accepted fix' }],
            },
          });
        }
        throw new Error('Single correction unexpectedly resumed Team Leader planning');
      }

      if (personaName.includes('coder')) {
        coderCalls += 1;
        if (coderCalls === 1) {
          return makeResponse({ persona: 'coder', content: 'API done' });
        }
        if (coderCalls === 2 && abortStage === 'worker') {
          abortController.abort(abortReason);
          expect(options?.abortSignal?.aborted).toBe(true);
          throw abortReason;
        }
        throw new Error(`Unexpected coder call ${coderCalls} during ${abortStage} abort`);
      }

      throw new Error(`Unexpected Team Leader test persona: ${personaName}`);
    });

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(state.companion).toEqual(expect.objectContaining({
      completionSettled: false,
      followUpRounds: 0,
    }));
    expect(state.companion?.completionFailure).not.toBe(true);
    expect(completeEvents).toHaveLength(0);
    expect(teamReviewCalls).toBe(1);
    expect(teamLeaderCalls).toBe(3);
    expect(coderCalls).toBe(expectedCoderCalls);
  });

  it('Team Leader の single policy は correction planning deadline を complete に変換しない', async () => {
    vi.useFakeTimers();
    try {
      const config = buildTeamLeaderConfig();
      updateTeamLeaderStep(config, (step) => ({
        ...step,
        teamLeader: {
          ...step.teamLeader,
          maxConcurrency: 1,
        },
        companion: { fixed: ['reviewer'], pool: [] },
      }));
      config.companions = {
        reviewer: {
          name: 'reviewer',
          description: 'Review the complete Team Leader change',
          instruction: 'Review the complete change.',
          instructionRef: 'reviewer',
          intervalMs: 60_000,
        },
      };
      const companionDiffReader = {
        readBaselineSha: vi.fn().mockResolvedValue('baseline'),
        readDiff: vi.fn().mockResolvedValue({
          status: 'ok' as const,
          snapshot: {
            digest: 'team-leader-planning-deadline-digest',
            changedLines: 1,
            content: '+team leader change\n',
            changedFiles: ['src/a.ts'],
            fileFingerprints: { 'src/a.ts': 'file-1' },
            hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
            omittedBytes: 0,
            truncated: false,
          },
        }),
      };
      const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
        projectCwd: tmpDir,
        provider: 'codex',
        model: 'gpt-5',
        providerOptions: {
          codex: {
            guards: { callTimeoutMs: PROVIDER_CALL_TIMEOUT_MIN_MS },
          },
        },
        companionEnabled: true,
        companionProviders: { reviewer: { provider: 'mock' } },
        companionDiffReader,
      });
      const completeEvents: unknown[] = [];
      engine.on('companion:complete', (event) => {
        if (event.step === 'implement') completeEvents.push(event);
      });
      let teamLeaderCalls = 0;
      let coderCalls = 0;
      let teamReviewCalls = 0;
      vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
        const personaName = typeof persona === 'string' ? persona : '';
        options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });

        if (personaName === 'reviewer') {
          if (!reviewsCompanionStep(instruction, 'implement')) {
            return makeResponse({
              persona: 'reviewer',
              structuredOutput: { findings: [], notes: null },
            });
          }
          teamReviewCalls += 1;
          return makeResponse({
            persona: 'reviewer',
            structuredOutput: {
              findings: [{
                severity: 'must_fix',
                file: 'src/a.ts',
                line: 1,
                finding: 'Fix the accepted defect.',
              }],
              notes: null,
            },
          });
        }

        if (personaName.includes('team-leader')) {
          teamLeaderCalls += 1;
          if (teamLeaderCalls === 1) {
            return makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
              },
            });
          }
          if (teamLeaderCalls === 2) {
            return makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                done: true,
                reasoning: 'initial work completed',
                cancelPartIds: [],
                parts: [],
              },
            });
          }
          if (teamLeaderCalls === 3) {
            const abortSignal = options?.abortSignal;
            if (abortSignal === undefined) {
              throw new Error('Correction planning deadline signal is required');
            }
            vi.advanceTimersByTime(PROVIDER_CALL_TIMEOUT_MIN_MS);
            expect(abortSignal.aborted).toBe(true);
            abortSignal.throwIfAborted();
          }
          throw new Error('Single correction unexpectedly resumed Team Leader planning');
        }

        if (personaName.includes('coder')) {
          coderCalls += 1;
          return makeResponse({ persona: 'coder', content: 'API done' });
        }

        throw new Error(`Unexpected Team Leader test persona: ${personaName}`);
      });

      const state = await engine.run();

      expect(state.status).toBe('aborted');
      expect(state.companion).toEqual(expect.objectContaining({
        completionSettled: false,
        followUpRounds: 0,
      }));
      expect(state.companion?.completionFailure).not.toBe(true);
      expect(completeEvents).toHaveLength(0);
      expect(teamReviewCalls).toBe(1);
      expect(teamLeaderCalls).toBe(3);
      expect(coderCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Team Leader の single policy は correction worker の stream が続く間は完了済み planner の deadline で中断しない', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const config = buildTeamLeaderConfig();
      updateTeamLeaderStep(config, (step) => ({
        ...step,
        teamLeader: {
          ...step.teamLeader,
          maxConcurrency: 1,
        },
        companion: { fixed: ['reviewer'], pool: [] },
      }));
      config.companions = {
        reviewer: {
          name: 'reviewer',
          description: 'Review the complete Team Leader change',
          instruction: 'Review the complete change.',
          instructionRef: 'reviewer',
          intervalMs: 60_000,
        },
      };
      const companionDiffReader = {
        readBaselineSha: vi.fn().mockResolvedValue('baseline'),
        readDiff: vi.fn().mockResolvedValue({
          status: 'ok' as const,
          snapshot: {
            digest: 'team-leader-long-correction-worker-digest',
            changedLines: 1,
            content: '+team leader change\n',
            changedFiles: ['src/a.ts'],
            fileFingerprints: { 'src/a.ts': 'file-1' },
            hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
            omittedBytes: 0,
            truncated: false,
          },
        }),
      };
      const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
        projectCwd: tmpDir,
        provider: 'codex',
        model: 'gpt-5',
        providerOptions: {
          codex: {
            guards: { callTimeoutMs: PROVIDER_CALL_TIMEOUT_MIN_MS },
          },
        },
        companionEnabled: true,
        companionProviders: { reviewer: { provider: 'mock' } },
        companionDiffReader,
      });
      const completeEvents: unknown[] = [];
      engine.on('companion:complete', (event) => {
        if (event.step === 'implement') completeEvents.push(event);
      });
      let teamLeaderCalls = 0;
      let coderCalls = 0;
      let teamReviewCalls = 0;
      vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
        const personaName = typeof persona === 'string' ? persona : '';
        options?.onPromptResolved?.({ systemPrompt: personaName, userInstruction: instruction });

        if (personaName === 'reviewer') {
          if (!reviewsCompanionStep(instruction, 'implement')) {
            return makeResponse({
              persona: 'reviewer',
              structuredOutput: { findings: [], notes: null },
            });
          }
          teamReviewCalls += 1;
          return makeResponse({
            persona: 'reviewer',
            structuredOutput: {
              findings: [{
                severity: 'must_fix',
                file: 'src/a.ts',
                line: 1,
                finding: 'Fix the accepted defect.',
              }],
              notes: null,
            },
          });
        }

        if (personaName.includes('team-leader')) {
          teamLeaderCalls += 1;
          if (teamLeaderCalls === 1) {
            return makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
              },
            });
          }
          if (teamLeaderCalls === 2) {
            return makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                done: true,
                reasoning: 'initial work completed',
                cancelPartIds: [],
                parts: [],
              },
            });
          }
          if (teamLeaderCalls === 3) {
            return makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                done: false,
                reasoning: 'run one correction batch',
                cancelPartIds: [],
                parts: [{ id: 'part-fix', title: 'Fix', instruction: 'Apply the accepted fix' }],
              },
            });
          }
          throw new Error('Single correction unexpectedly resumed Team Leader planning');
        }

        if (personaName.includes('coder')) {
          coderCalls += 1;
          if (coderCalls === 1) {
            return makeResponse({ persona: 'coder', content: 'API done' });
          }
          if (coderCalls === 2) {
            const stream = options?.onStream;
            const workerSignal = options?.abortSignal;
            if (stream === undefined || workerSignal === undefined) {
              throw new Error('Correction worker stream and abort signal are required');
            }
            const activityInterval = PROVIDER_CALL_TIMEOUT_MIN_MS - 1;
            vi.advanceTimersByTime(activityInterval);
            stream({ type: 'text', data: { text: 'correction still running 1' } });
            vi.advanceTimersByTime(activityInterval);
            stream({ type: 'text', data: { text: 'correction still running 2' } });
            expect(workerSignal.aborted).toBe(false);
            return makeResponse({
              persona: 'coder',
              content: 'Long-running correction retained',
            });
          }
          throw new Error(`Unexpected coder call ${coderCalls}`);
        }

        throw new Error(`Unexpected Team Leader test persona: ${personaName}`);
      });
      vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

      const state = await engine.run();

      expect(state.status).toBe('completed');
      expect(state.companion).toEqual(expect.objectContaining({
        completionSettled: true,
        followUpRounds: 1,
      }));
      expect(completeEvents).toEqual([expect.objectContaining({
        completionSettled: true,
        followUpRounds: 1,
      })]);
      expect(state.stepOutputs.get('implement')?.content).toContain('Long-running correction retained');
      expect(teamReviewCalls).toBe(1);
      expect(teamLeaderCalls).toBe(3);
      expect(coderCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Team Leader の single policy は追加 part の feedback 後に completion へ再入場しない', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok',
        snapshot: {
          digest: 'team-leader-digest',
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const completeEvents: unknown[] = [];
    const fixRoundEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });
    engine.on('companion:fix_round', (event) => {
      if (event.step === 'implement') fixRoundEvents.push(event);
    });

    mockTeamLeaderPersonaResponses({
      teamLeader: [
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            parts: [
              { id: 'part-1', title: 'API', instruction: 'Implement API' },
            ],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: false,
            reasoning: 'Add tests',
            cancelPartIds: [],
            parts: [
              { id: 'part-2', title: 'Test', instruction: 'Add tests' },
            ],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: true,
            reasoning: 'enough',
            cancelPartIds: [],
            parts: [{ id: 'part-ignored', title: 'Ignored', instruction: 'Do not run this part' }],
          },
        }),
      ],
      coder: [
        makeResponse({ persona: 'coder', content: 'API done' }),
        makeResponse({ persona: 'coder', content: 'Tests done' }),
        makeResponse({ persona: 'coder', content: 'Normal terminal part ran' }),
      ],
      companions: {
        reviewer: [makeResponse({
          persona: 'reviewer',
          structuredOutput: { findings: [], notes: null },
        })],
      },
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.companion).toEqual(expect.objectContaining({
      completionSettled: true,
      followUpRounds: 0,
    }));
    expect(completeEvents).toHaveLength(1);
    expect(fixRoundEvents).toHaveLength(0);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona, prompt]) => (
      persona === 'reviewer' && reviewsCompanionStep(prompt, 'implement')
    ))).toHaveLength(1);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('coder'))).toHaveLength(2);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('team-leader'))).toHaveLength(3);
    expect(state.stepOutputs.get('implement')?.content).not.toContain('Normal terminal part ran');
  });

  it('Team Leader の single policy は feedback failure 後の最終集約でも advisory follow-up を実行する', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok' as const,
        snapshot: {
          digest: 'team-leader-digest',
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const completeEvents: unknown[] = [];
    const fixRoundEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });
    engine.on('companion:fix_round', (event) => {
      if (event.step === 'implement') fixRoundEvents.push(event);
    });

    mockTeamLeaderPersonaResponses({
      teamLeader: [
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
          },
        }),
        makeResponse({ persona: 'team-leader', status: 'error', error: 'feedback failed' }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: false,
            reasoning: 'advisory follow-up complete',
            cancelPartIds: [],
            parts: [{ id: 'part-fix', title: 'Fix', instruction: 'Apply the accepted fix' }],
          },
        }),
      ],
      coder: [
        makeResponse({ persona: 'coder', content: 'API done' }),
        makeResponse({ persona: 'coder', content: 'Final fix applied' }),
      ],
      companions: {
        reviewer: [makeResponse({
          persona: 'reviewer',
          structuredOutput: {
            findings: [{
              severity: 'must_fix',
              file: 'src/a.ts',
              line: 1,
              finding: 'Fix the accepted defect.',
            }],
            notes: null,
          },
        })],
      },
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.companion).toEqual(expect.objectContaining({
      completionSettled: true,
      followUpRounds: 1,
    }));
    expect(completeEvents).toHaveLength(1);
    expect(fixRoundEvents).toEqual([{
      step: 'implement',
      sequence: 2,
      findingCount: 1,
    }]);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona, prompt]) => (
      persona === 'reviewer' && reviewsCompanionStep(prompt, 'implement')
    ))).toHaveLength(1);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('coder'))).toHaveLength(2);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('team-leader'))).toHaveLength(3);
    expect(state.stepOutputs.get('implement')?.content).toContain('Final fix applied');
  });

  it('Team Leader の明示 loop は accepted finding 後に追加 part と次回 review を実行する', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    let diffReadCount = 0;
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockImplementation(async () => {
        diffReadCount += 1;
        const isFollowUp = diffReadCount > 2;
        return {
          status: 'ok' as const,
          snapshot: {
            digest: isFollowUp ? 'team-leader-follow-up-digest' : 'team-leader-digest',
            changedLines: isFollowUp ? 2 : 1,
            content: isFollowUp ? '+team leader fix\n' : '+team leader change\n',
            changedFiles: ['src/a.ts'],
            fileFingerprints: { 'src/a.ts': isFollowUp ? 'file-2' : 'file-1' },
            hunkFingerprints: { 'src/a.ts:1-1': isFollowUp ? 'hunk-2' : 'hunk-1' },
            omittedBytes: 0,
            truncated: false,
          },
        };
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionFixPolicy: 'loop',
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const completeEvents: unknown[] = [];
    const fixRoundEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });
    engine.on('companion:fix_round', (event) => {
      if (event.step === 'implement') fixRoundEvents.push(event);
    });

    mockTeamLeaderPersonaResponses({
      teamLeader: [
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: true,
            reasoning: 'Initial parts are complete',
            cancelPartIds: [],
            parts: [],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: false,
            reasoning: 'Add the fix part',
            cancelPartIds: [],
            parts: [{ id: 'part-2', title: 'Fix', instruction: 'Apply the accepted fix' }],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: true,
            reasoning: 'No more parts',
            cancelPartIds: [],
            parts: [{ id: 'part-ignored', title: 'Ignored', instruction: 'Do not run this part' }],
          },
        }),
      ],
      coder: [
        makeResponse({ persona: 'coder', content: 'API done' }),
        makeResponse({ persona: 'coder', content: 'Fix applied' }),
        makeResponse({ persona: 'coder', content: 'Ignored part ran' }),
      ],
      companions: {
        reviewer: [
          makeResponse({
            persona: 'reviewer',
            structuredOutput: {
              findings: [{
                severity: 'must_fix',
                file: 'src/a.ts',
                line: 1,
                finding: 'Fix the accepted defect.',
              }],
              notes: null,
            },
          }),
          makeResponse({
            persona: 'reviewer',
            structuredOutput: { findings: [], notes: null },
          }),
        ],
      },
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.companion).toEqual(expect.objectContaining({
      completionSettled: true,
      followUpRounds: 1,
    }));
    expect(completeEvents).toHaveLength(1);
    expect(fixRoundEvents).toEqual([{
      step: 'implement',
      sequence: 2,
      findingCount: 1,
    }]);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona, prompt]) => (
      persona === 'reviewer' && reviewsCompanionStep(prompt, 'implement')
    ))).toHaveLength(2);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('coder'))).toHaveLength(2);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('team-leader'))).toHaveLength(4);
    expect(state.stepOutputs.get('implement')?.content).not.toContain('Ignored part ran');
  });

  it('Team Leader の single policy は advisory follow-up failure を failure state と event に確定する', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok' as const,
        snapshot: {
          digest: 'team-leader-digest',
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const completeEvents: unknown[] = [];
    const fixRoundEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });
    engine.on('companion:fix_round', (event) => {
      if (event.step === 'implement') fixRoundEvents.push(event);
    });

    mockTeamLeaderPersonaResponses({
      teamLeader: [
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: { done: true, reasoning: 'No more parts', cancelPartIds: [], parts: [] },
        }),
        makeResponse({ persona: 'team-leader', status: 'error', error: 'advisory feedback failed' }),
      ],
      coder: [makeResponse({ persona: 'coder', content: 'API done' })],
      companions: {
        reviewer: [makeResponse({
          persona: 'reviewer',
          structuredOutput: {
            findings: [{
              severity: 'must_fix',
              file: 'src/a.ts',
              line: 1,
              finding: 'Fix the accepted defect.',
            }],
            notes: null,
          },
        })],
      },
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.companion).toEqual(expect.objectContaining({
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 1,
      reason: 'Team leader feedback failed: advisory feedback failed',
    }));
    expect(completeEvents).toEqual([expect.objectContaining({
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 1,
      reason: 'Team leader feedback failed: advisory feedback failed',
    })]);
    expect(fixRoundEvents).toEqual([{
      step: 'implement',
      sequence: 2,
      findingCount: 1,
    }]);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona, prompt]) => (
      persona === 'reviewer' && reviewsCompanionStep(prompt, 'implement')
    ))).toHaveLength(1);
  });

  it('Team Leader の single policy は part_timeout の timeout continuation 後も共有 policy の failure state に到達する', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok' as const,
        snapshot: {
          digest: 'team-leader-timeout-continuation-digest',
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    const completeEvents: unknown[] = [];
    const fixRoundEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });
    engine.on('companion:fix_round', (event) => {
      if (event.step === 'implement') fixRoundEvents.push(event);
    });

    mockTeamLeaderPersonaResponses({
      teamLeader: [
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
          },
        }),
        makeResponse({ persona: 'team-leader', status: 'error', error: 'feedback failed' }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: { done: true, reasoning: 'timeout continuation complete', cancelPartIds: [], parts: [] },
        }),
        makeResponse({ persona: 'team-leader', status: 'error', error: 'advisory feedback failed' }),
      ],
      coder: [
        makeResponse({
          persona: 'coder',
          status: 'error',
          content: '',
          error: 'Part timeout after 1000ms',
          failureCategory: 'part_timeout',
        }),
        makeResponse({ persona: 'coder', content: 'Timeout continuation complete' }),
      ],
      companions: {
        reviewer: [makeResponse({
          persona: 'reviewer',
          structuredOutput: {
            findings: [{
              severity: 'must_fix',
              file: 'src/a.ts',
              line: 1,
              finding: 'Fix the accepted defect.',
            }],
            notes: null,
          },
        })],
      },
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.companion).toEqual(expect.objectContaining({
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 1,
      reason: 'Team leader feedback failed: advisory feedback failed',
    }));
    expect(completeEvents).toEqual([expect.objectContaining({
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 1,
      reason: 'Team leader feedback failed: advisory feedback failed',
    })]);
    expect(fixRoundEvents).toEqual([{
      step: 'implement',
      sequence: 2,
      findingCount: 1,
    }]);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona, prompt]) => (
      persona === 'reviewer' && reviewsCompanionStep(prompt, 'implement')
    ))).toHaveLength(1);
    const coderInstructions = vi.mocked(runAgent).mock.calls
      .filter(([persona]) => persona?.includes('coder'))
      .map(([, prompt]) => prompt);
    expect(coderInstructions).toHaveLength(2);
    expect(coderInstructions[1]).toContain('Timed-out part: part-1');
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('team-leader'))).toHaveLength(4);
  });

  it('Team Leader の single policy は2 Companionの部分 completion failure 後に再入場しない', async () => {
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      companion: { fixed: ['reviewer-failure', 'reviewer-finding'], pool: [] },
    }));
    config.companions = {
      'reviewer-failure': {
        name: 'reviewer-failure',
        description: 'Fail while reviewing the complete Team Leader change',
        instruction: 'Review the complete change and report a provider failure.',
        instructionRef: 'reviewer-failure',
        intervalMs: 60_000,
      },
      'reviewer-finding': {
        name: 'reviewer-finding',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change and report accepted findings.',
        instructionRef: 'reviewer-finding',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok' as const,
        snapshot: {
          digest: 'team-leader-partial-completion-failure-digest',
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionProviders: {
        'reviewer-failure': { provider: 'mock' },
        'reviewer-finding': { provider: 'mock' },
      },
      companionDiffReader,
    });
    const completeEvents: unknown[] = [];
    const fixRoundEvents: unknown[] = [];
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });
    engine.on('companion:fix_round', (event) => {
      if (event.step === 'implement') fixRoundEvents.push(event);
    });

    mockTeamLeaderPersonaResponses({
      teamLeader: [
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
          },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: { done: true, reasoning: 'Initial parts are complete', cancelPartIds: [], parts: [] },
        }),
        makeResponse({
          persona: 'team-leader',
          structuredOutput: {
            done: false,
            reasoning: 'Apply the accepted finding',
            cancelPartIds: [],
            parts: [{ id: 'part-2', title: 'Fix', instruction: 'Apply the accepted fix' }],
          },
        }),
      ],
      coder: [
        makeResponse({ persona: 'coder', content: 'API done' }),
        makeResponse({ persona: 'coder', content: 'Fix applied' }),
      ],
      companions: {
        'reviewer-failure': [
          makeResponse({
            persona: 'reviewer-failure',
            status: 'error',
            content: '',
            error: 'reviewer completion failed',
            failureCategory: 'provider_stream_parse_error',
          }),
          makeResponse({
            persona: 'reviewer-failure',
            status: 'error',
            content: '',
            error: 'reviewer completion failed',
            failureCategory: 'provider_stream_parse_error',
          }),
        ],
        'reviewer-finding': [makeResponse({
          persona: 'reviewer-finding',
          structuredOutput: {
            findings: [{
              severity: 'must_fix',
              file: 'src/a.ts',
              line: 1,
              finding: 'Fix the accepted defect.',
            }],
            notes: null,
          },
        })],
      },
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.companion).toEqual(expect.objectContaining({
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 1,
      reason: expect.stringContaining('reviewer completion failed'),
    }));
    expect(completeEvents).toEqual([expect.objectContaining({
      completionSettled: false,
      completionFailure: true,
      followUpRounds: 1,
      reason: expect.stringContaining('reviewer completion failed'),
    })]);
    expect(fixRoundEvents).toEqual([{
      step: 'implement',
      sequence: 2,
      findingCount: 1,
    }]);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona, prompt]) => (
      persona === 'reviewer-failure' && reviewsCompanionStep(prompt, 'implement')
    ))).toHaveLength(2);
    expect(vi.mocked(runAgent).mock.calls.filter(([persona, prompt]) => (
      persona === 'reviewer-finding' && reviewsCompanionStep(prompt, 'implement')
    ))).toHaveLength(1);
    const coderInstructions = vi.mocked(runAgent).mock.calls
      .filter(([persona]) => persona?.includes('coder'))
      .map(([, prompt]) => prompt);
    expect(coderInstructions).toHaveLength(2);
    expect(coderInstructions[1]).toContain('Apply the accepted fix');
    expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('team-leader'))).toHaveLength(3);
  });

  it('WorkflowEngineのTeam Leader worker streamでcompletion前にlive reviewを開始する', async () => {
    vi.useFakeTimers();
    let releaseWorker: (() => void) | undefined;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    let workerStreamed = false;
    let leaderCallCount = 0;
    let coderCallCount = 0;
    const reviewOrder: string[] = [];
    const reviewRoundEvents: unknown[] = [];
    const fixRoundEvents: unknown[] = [];
    const completeEvents: unknown[] = [];
    const initialSnapshot: CompanionDiff = {
      digest: 'baseline-digest',
      changedLines: 0,
      content: '',
      changedFiles: [],
      fileFingerprints: {},
      hunkFingerprints: {},
      omittedBytes: 0,
      truncated: false,
    };
    let currentSnapshot: CompanionDiff = initialSnapshot;
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockImplementation(async () => ({
        status: 'ok' as const,
        snapshot: currentSnapshot,
      })),
    };
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: {
        ...step.teamLeader,
        maxConcurrency: 1,
      },
      companion: { fixed: ['reviewer'], pool: [], moderator: 'moderator' },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
      moderator: {
        name: 'moderator',
        description: 'Moderate reviewer findings',
        instruction: 'Moderate reviewer findings.',
        instructionRef: 'moderator',
        intervalMs: 60_000,
      },
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionReviewMode: 'live',
      companionProviders: {
        reviewer: { provider: 'mock' },
        moderator: { provider: 'mock' },
      },
      companionDiffReader,
    });
    engine.on('companion:review_round', (event) => {
      if (event.step === 'implement') reviewRoundEvents.push(event);
    });
    engine.on('companion:fix_round', (event) => {
      if (event.step === 'implement') fixRoundEvents.push(event);
    });
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') completeEvents.push(event);
    });
    let runPromise: ReturnType<WorkflowEngine['run']> | undefined;

    try {
      vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
        const personaName = typeof persona === 'string' ? persona : '';
        options?.onPromptResolved?.({
          systemPrompt: personaName,
          userInstruction: instruction,
        });

        if (personaName.includes('team-leader')) {
          leaderCallCount += 1;
          if (leaderCallCount === 1) {
            return makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
              },
            });
          }
          if (leaderCallCount === 2) {
            return makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                done: true,
                reasoning: 'normal feedback complete',
                cancelPartIds: [],
                parts: [{ id: 'part-normal-ignored', title: 'Ignored', instruction: 'Do not run this part' }],
              },
            });
          }
          return makeResponse({
            persona: 'team-leader',
            structuredOutput: {
              done: false,
              reasoning: 'advisory follow-up complete',
              cancelPartIds: [],
              parts: [{ id: 'part-fix', title: 'Fix', instruction: 'Apply the accepted fix' }],
            },
          });
        }

        if (personaName.includes('coder')) {
          coderCallCount += 1;
          currentSnapshot = {
            ...initialSnapshot,
            digest: 'live-digest',
            changedLines: 12,
            content: '+live change\n',
            changedFiles: ['src/live.ts'],
            fileFingerprints: { 'src/live.ts': 'live-file' },
            hunkFingerprints: { 'src/live.ts:1-12': 'live-hunk' },
          };
          if (options?.onStream === undefined) {
            throw new Error('Team Leader worker did not receive onStream');
          }
          options.onStream({
            type: 'tool_use',
            data: { tool: 'Edit', id: 'edit-1', input: { file_path: 'src/live.ts' } },
          });
          workerStreamed = true;
          await workerGate;
          reviewOrder.push('worker-complete');
          return makeResponse({
            persona: 'coder',
            content: coderCallCount === 1 ? 'worker complete' : 'Fix applied',
          });
        }

        if (personaName === 'reviewer') {
          if (!reviewsCompanionStep(instruction, 'implement')) {
            return makeResponse({
              persona: 'reviewer',
              structuredOutput: { findings: [], notes: null },
            });
          }
          reviewOrder.push('review-start');
          return makeResponse({
            persona: 'reviewer',
            structuredOutput: {
              findings: [{
                severity: 'must_fix',
                file: 'src/live.ts',
                line: 1,
                finding: 'Fix the accepted live defect.',
              }],
              notes: null,
            },
          });
        }

        if (personaName === 'moderator') {
          reviewOrder.push('moderator-start');
          return makeResponse({
            persona: 'moderator',
            structuredOutput: { findings: [{ action: 'accept', sourceIndex: 0 }] },
          });
        }

        throw new Error(`Unexpected agent persona: ${personaName}`);
      });
      vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

      const workflowPromise = engine.run();
      runPromise = workflowPromise;
      await vi.waitFor(() => expect(workerStreamed).toBe(true), { timeout: 1_000 });
      await vi.advanceTimersByTimeAsync(COMPANION_CHANGE_DEBOUNCE_MS);
      await vi.waitFor(() => expect(reviewOrder).toContain('review-start'), { timeout: 1_000 });
      await vi.waitFor(() => expect(reviewOrder).toContain('moderator-start'), { timeout: 1_000 });
      releaseWorker?.();

      const state = await workflowPromise;
      expect(reviewOrder.indexOf('worker-complete'))
        .toBeGreaterThan(reviewOrder.indexOf('review-start'));
      expect(state.status).toBe('completed');
      expect(state.companion).toEqual(expect.objectContaining({
        completionSettled: true,
        followUpRounds: 1,
      }));
      expect(reviewRoundEvents).toHaveLength(1);
      expect(reviewRoundEvents[0]).toEqual(expect.objectContaining({
        reviewMode: 'live',
        trigger: 'quiet',
        findingCount: 1,
        moderator: expect.objectContaining({
          name: 'moderator',
          invoked: true,
          decisions: [{ action: 'accept', sourceIndex: 0 }],
        }),
        acceptedFindings: [expect.objectContaining({ finding: 'Fix the accepted live defect.' })],
      }));
      expect(fixRoundEvents).toEqual([{
        step: 'implement',
        sequence: 2,
        findingCount: 1,
      }]);
      expect(completeEvents).toHaveLength(1);
      expect(completeEvents[0]).toEqual(expect.objectContaining({
        completionSettled: true,
        followUpRounds: 1,
      }));
      expect(vi.mocked(runAgent).mock.calls.filter(([persona, prompt]) => (
        persona === 'reviewer' && reviewsCompanionStep(prompt, 'implement')
      ))).toHaveLength(1);
      expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona === 'moderator')).toHaveLength(1);
      expect(vi.mocked(runAgent).mock.calls.filter(([persona]) => persona?.includes('coder'))).toHaveLength(2);
      const coderInstructions = vi.mocked(runAgent).mock.calls
        .filter(([persona]) => persona?.includes('coder'))
        .map(([, prompt]) => prompt);
      expect(coderInstructions[1]).toContain('Apply the accepted fix');
      const teamLeaderInstructions = vi.mocked(runAgent).mock.calls
        .filter(([persona]) => persona?.includes('team-leader'))
        .map(([, prompt]) => prompt);
      expect(teamLeaderInstructions).toHaveLength(3);
      expect(teamLeaderInstructions[2]).toContain(
        "Fix the accepted live defect.",
      );
      expect(state.stepOutputs.get('implement')?.content).toContain('Fix applied');
      expect(state.stepOutputs.get('implement')?.content).not.toContain('Normal terminal part ran');
    } finally {
      releaseWorker?.();
      await runPromise?.catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it('WorkflowEngineのTeam Leader parentは同一digestのcompletion reviewを抑止する', async () => {
    vi.useFakeTimers();
    let releaseWorker: (() => void) | undefined;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    let workerStreamed = false;
    let leaderCallCount = 0;
    const reviewedRounds: Array<{
      step: string;
      trigger: 'quiet' | 'forced' | 'completion' | 'commit';
      digest: string;
    }> = [];
    const companionStarts: Array<{ step: string; reviewMode: 'completion' | 'live' }> = [];
    const companionReviewSkips: Array<{ step: string; phase: string; reason: string }> = [];
    const companionCompletions: Array<{ step: string; completionSettled: boolean }> = [];
    const initialSnapshot: CompanionDiff = {
      digest: 'baseline-digest',
      changedLines: 0,
      content: '',
      changedFiles: [],
      fileFingerprints: {},
      hunkFingerprints: {},
      omittedBytes: 0,
      truncated: false,
    };
    let currentSnapshot = initialSnapshot;
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockImplementation(async () => ({
        status: 'ok' as const,
        snapshot: currentSnapshot,
      })),
    };
    const config = buildTeamLeaderConfig();
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      teamLeader: {
        ...step.teamLeader,
        maxConcurrency: 1,
      },
      companion: { fixed: ['reviewer'], pool: [] },
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      companionEnabled: true,
      companionReviewMode: 'live',
      companionProviders: { reviewer: { provider: 'mock' } },
      companionDiffReader,
    });
    engine.on('companion:start', (event) => companionStarts.push({
      step: event.step,
      reviewMode: event.reviewMode,
    }));
    engine.on('companion:review_round', (event) => reviewedRounds.push({
      step: event.step,
      trigger: event.trigger,
      digest: event.digest,
    }));
    engine.on('companion:review_skipped', (event) => {
      if (event.step === 'implement') {
        companionReviewSkips.push({
          step: event.step,
          phase: event.phase,
          reason: event.reason,
        });
      }
    });
    engine.on('companion:complete', (event) => {
      if (event.step === 'implement') {
        companionCompletions.push({
          step: event.step,
          completionSettled: event.completionSettled,
        });
      }
    });
    let runPromise: ReturnType<WorkflowEngine['run']> | undefined;

    try {
      vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
        const personaName = typeof persona === 'string' ? persona : '';
        options?.onPromptResolved?.({
          systemPrompt: personaName,
          userInstruction: instruction,
        });

        if (personaName.includes('team-leader')) {
          leaderCallCount += 1;
          if (leaderCallCount === 1) {
            currentSnapshot = {
              ...initialSnapshot,
              digest: 'live-digest',
              changedLines: 12,
              content: '+live change\n',
              changedFiles: ['src/live.ts'],
              fileFingerprints: { 'src/live.ts': 'live-file' },
              hunkFingerprints: { 'src/live.ts:1-12': 'live-hunk' },
            };
            if (options?.onStream === undefined) {
              throw new Error('Team Leader did not receive onStream');
            }
            options.onStream({
              type: 'tool_use',
              data: { tool: 'Edit', id: 'leader-edit-1', input: { file_path: 'src/live.ts' } },
            });
          }
          return leaderCallCount === 1
            ? makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
              },
            })
            : makeResponse({
              persona: 'team-leader',
              structuredOutput: {
                done: true,
                reasoning: 'enough',
                cancelPartIds: [],
                parts: [],
              },
            });
        }

        if (personaName.includes('coder')) {
          if (options?.onStream === undefined) {
            throw new Error('Team Leader worker did not receive onStream');
          }
          options.onStream({
            type: 'tool_use',
            data: { tool: 'Edit', id: 'edit-1', input: { file_path: 'src/live.ts' } },
          });
          workerStreamed = true;
          await workerGate;
          return makeResponse({ persona: 'coder', content: 'worker complete' });
        }

        if (personaName === 'reviewer') {
          return makeResponse({
            persona: 'reviewer',
            structuredOutput: { findings: [], notes: null },
          });
        }

        throw new Error(`Unexpected agent persona: ${personaName}`);
      });
      vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

      const workflowPromise = engine.run();
      runPromise = workflowPromise;
      await vi.waitFor(() => expect(workerStreamed).toBe(true), { timeout: 1_000 });
      await vi.advanceTimersByTimeAsync(COMPANION_CHANGE_DEBOUNCE_MS);
      await vi.waitFor(() => expect(reviewedRounds).toContainEqual({
        step: 'implement',
        trigger: 'quiet',
        digest: 'live-digest',
      }), { timeout: 1_000 });

      expect(reviewedRounds.filter(({ step }) => step === 'implement')).toHaveLength(1);
      expect(companionStarts).toContainEqual({ step: 'implement', reviewMode: 'live' });
      const reviewerCallsBeforeCompletion = vi.mocked(runAgent).mock.calls
        .filter(([persona]) => persona === 'reviewer').length;

      releaseWorker?.();
      const state = await workflowPromise;

      expect(state.status).toBe('completed');
      expect(reviewedRounds.filter(({ step }) => step === 'implement')).toHaveLength(1);
      expect(vi.mocked(runAgent).mock.calls
        .filter(([persona]) => persona === 'reviewer'))
        .toHaveLength(reviewerCallsBeforeCompletion);
      expect(companionReviewSkips).toContainEqual({
        step: 'implement',
        phase: 'completion',
        reason: 'unchanged_digest',
      });
      expect(companionCompletions).toEqual([{
        step: 'implement',
        completionSettled: true,
      }]);
    } finally {
      releaseWorker?.();
      await runPromise?.catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it('WorkflowEngineのTeam Leader再入でcompanion poolを実行ごとに再選択する', async () => {
    const config = buildTeamLeaderConfig();
    config.maxSteps = 2;
    updateTeamLeaderStep(config, (step) => ({
      ...step,
      companion: { fixed: [], pool: ['reviewer'] },
      rules: [makeRule('repeat', 'implement'), makeRule('done', 'COMPLETE')],
    }));
    config.companions = {
      reviewer: {
        name: 'reviewer',
        description: 'Review the complete Team Leader change',
        instruction: 'Review the complete change.',
        instructionRef: 'reviewer',
        intervalMs: 60_000,
      },
    };
    const companionDiffReader = {
      readBaselineSha: vi.fn().mockResolvedValue('baseline'),
      readDiff: vi.fn().mockResolvedValue({
        status: 'ok' as const,
        snapshot: {
          digest: 'team-leader-reentry-digest',
          changedLines: 1,
          content: '+team leader change\n',
          changedFiles: ['src/a.ts'],
          fileFingerprints: { 'src/a.ts': 'file-1' },
          hunkFingerprints: { 'src/a.ts:1-1': 'hunk-1' },
          omittedBytes: 0,
          truncated: false,
        },
      }),
    };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      selectorProvider: { provider: 'mock', model: 'selector-model' },
      companionEnabled: true,
      companionProviders: { reviewer: { provider: 'mock', model: 'reviewer-model' } },
      companionDiffReader,
    });
    const abortReasons: string[] = [];
    engine.on('workflow:abort', (_state, reason) => abortReasons.push(reason));
    const poolSelections: Array<{ step: string; selected: string[] }> = [];
    engine.on('companion:pool_selected', (event) => poolSelections.push({
      step: event.step,
      selected: event.selected,
    }));
    const selectorCalls: Array<{ provider?: string; model?: string }> = [];
    const reviewerCalls: Array<{ provider?: string; model?: string }> = [];
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      const personaName = typeof persona === 'string' ? persona : '';
      const execution = options?.resolvedExecution;
      options?.onPromptResolved?.({
        systemPrompt: personaName,
        userInstruction: instruction,
      });
      if (personaName === 'companion-selector') {
        selectorCalls.push({ provider: execution?.provider, model: execution?.model });
        return makeResponse({
          persona: 'companion-selector',
          structuredOutput: { selected_ids: ['reviewer'], rationale: 'reviewer applies' },
        });
      }
      if (personaName === 'reviewer') {
        reviewerCalls.push({ provider: execution?.provider, model: execution?.model });
        return makeResponse({
          persona: 'reviewer',
          structuredOutput: { findings: [], notes: null },
        });
      }
      if (personaName.includes('team-leader')) {
        const required = options?.outputSchema?.required;
        if (Array.isArray(required) && required.includes('done')) {
          return makeResponse({
            persona: 'team-leader',
            structuredOutput: { done: true, reasoning: 'complete', cancelPartIds: [], parts: [] },
          });
        }
        return makeResponse({
          persona: 'team-leader',
          structuredOutput: { parts: [{ id: 'part', title: 'Implementation', instruction: 'Implement the change' }] },
        });
      }
      if (personaName.includes('coder')) {
        return makeResponse({ persona: 'coder', content: 'part complete' });
      }
      throw new Error(`Unexpected mock persona: ${personaName}`);
    });
    vi.mocked(mockRuleEvaluation)
      .mockReturnValueOnce({ index: 0, method: 'phase3_tag' })
      .mockReturnValueOnce({ index: 1, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status, [...abortReasons, state.lastOutput?.content, state.companion?.reason]
      .filter((value): value is string => value !== undefined).join('\n')).toBe('completed');
    expect(poolSelections).toEqual([
      { step: 'implement', selected: ['reviewer'] },
      { step: 'implement.part', selected: ['reviewer'] },
      { step: 'implement', selected: ['reviewer'] },
      { step: 'implement.part', selected: ['reviewer'] },
    ]);
    expect(selectorCalls).toEqual(Array.from({ length: 4 }, () => ({
      provider: 'mock',
      model: 'selector-model',
    })));
    expect(reviewerCalls).toHaveLength(4);
    expect(reviewerCalls.every((call) => call.provider === 'mock' && call.model === 'reviewer-model')).toBe(true);
  });

  it('親 AbortSignal を decomposition call に渡し、cancel 後に再試行しない', async () => {
    const config = buildTeamLeaderConfig();
    const abortController = new AbortController();
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'claude',
      abortSignal: abortController.signal,
    });
    mockRunAgentRejectingOnAbort(() => abortController.abort());

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
    expect(vi.mocked(runAgent).mock.calls[0]?.[2]?.abortSignal?.aborted).toBe(true);
  });

  it('timeout part 後の feedback call 中に親中断された場合は継続 part を routing しない', async () => {
    const config = buildTeamLeaderConfig();
    const abortController = new AbortController();
    const autoRouting: AutoRoutingConfig = {
      ...createAutoRoutingConfig(),
      rules: undefined,
    };
    const estimate = vi.fn().mockResolvedValue({ requiredTier: 'medium', reasonCodes: ['focused-change'] });
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      abortSignal: abortController.signal,
      autoRouting,
      autoRoutingEstimator: { estimate },
    });
    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
        },
      }),
      makeResponse({
        persona: 'coder',
        status: 'error',
        content: '',
        error: 'Part timeout after 1000ms',
        failureCategory: 'part_timeout',
      }),
    );
    vi.mocked(runAgent).mockImplementationOnce(async () => {
      abortController.abort(new Error('feedback aborted'));
      throw abortController.signal.reason;
    });

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
    const feedbackAbortSignal = vi.mocked(runAgent).mock.calls[2]?.[2]?.abortSignal;
    expect(feedbackAbortSignal).not.toBe(abortController.signal);
    expect(feedbackAbortSignal?.aborted).toBe(true);
    expect(feedbackAbortSignal?.reason).toBe(abortController.signal.reason);
    expect(estimate).toHaveBeenCalled();
  });

  it('does not schedule a timeout continuation when the leader feedback handoff fails', async () => {
    const engine = new WorkflowEngine(buildTeamLeaderConfig(), tmpDir, 'implement feature', {
      projectCwd: tmpDir, provider: 'mock',
    });
    const aborted = vi.fn();
    engine.on('workflow:abort', aborted);
    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader', sessionId: 'leader-session',
        structuredOutput: { parts: [{ id: 'api', title: 'API', instruction: 'Implement API' }] },
      }),
      makeResponse({
        persona: 'coder', status: 'error', content: '', failureCategory: 'part_timeout',
        error: 'Part timeout after 1000ms',
      }),
      makeResponse({
        persona: 'team-leader', status: 'error', content: '',
        failureCategory: 'session_continuation_unsupported', error: 'Session continuation refused',
      }),
      makeResponse({ persona: 'team-leader', status: 'rate_limited', content: '', error: 'HTTP 429' }),
    );

    const state = await engine.run();

    expect(vi.mocked(runAgent).mock.calls.map(([, , options]) => options.sessionId)).toEqual([
      undefined, undefined, 'leader-session', undefined,
    ]);
    expect(state.stepOutputs.get('implement.api')).toMatchObject({ failureCategory: 'part_timeout' });
    expect(state.status).toBe('aborted');
    expect(aborted).toHaveBeenCalledExactlyOnceWith(
      state,
      expect.stringContaining('Phase 1 fresh retry after session refusal failed'),
      'runtime_error',
      expect.objectContaining({ step: 'implement' }),
    );
  });

  it('team leader と worker の auto routing decision を routing event として発行する', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.tags = ['implementation'];
    step.teamLeader.partTags = ['implementation'];
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      autoRouting: createAutoRoutingConfig(),
    });
    const routingDecision = vi.fn();
    engine.on('routing:decision', routingDecision);

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    );
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();
    const routingEvents = routingDecision.mock.calls;

    expect(state.status).toBe('completed');
    expect(routingEvents).toHaveLength(2);
    expect(routingEvents[0]?.[0]).toMatchObject({
      name: 'implement',
      tags: ['implementation'],
    });
    expect(routingEvents[0]?.[3]).toMatchObject({
      provider: 'codex',
      model: 'gpt-5',
      providerSource: 'auto.rules',
      autoRoutingDecision: {
        candidateName: 'coding',
      },
    });
    expect(routingEvents[0]?.[4]).toBe('agent');
    expect(typeof routingEvents[0]?.[5]).toBe('number');
    expect(routingEvents[1]?.[0]).toMatchObject({
      name: 'implement.part-1',
      tags: ['implementation'],
    });
    expect(routingEvents[1]?.[3]).toMatchObject({
      provider: 'codex',
      model: 'gpt-5',
      providerSource: 'auto.rules',
      autoRoutingDecision: {
        candidateName: 'coding',
      },
    });
    expect(routingEvents[1]?.[4]).toBe('agent');
    expect(typeof routingEvents[1]?.[5]).toBe('number');
  });

  it('team leader と worker の実 provider を候補ごとに JSONL へ記録する', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.providerRoutingPersonaKey = 'team-leader';
    step.teamLeader.partTags = ['implementation'];
    const autoRouting: AutoRoutingConfig = {
      strategy: 'balanced',
      router: {
        provider: 'claude-sdk',
        model: 'claude-haiku-4-5-20251001',
      },
      candidates: [
        {
          name: 'leader',
          description: 'Team leader planning',
          provider: 'mock',
          model: 'mock-1',
          routingTier: 'medium',
        },
        {
          name: 'coding',
          description: 'Implementation and tests',
          provider: 'codex',
          model: 'gpt-5',
          routingTier: 'medium',
        },
      ],
      defaultPool: 'general',
      candidatePools: {
        general: { candidates: ['leader', 'coding'], fallback: 'leader' },
      },
      poolRules: {
        tags: { implementation: 'general' },
        personas: { 'team-leader': 'general' },
        steps: { implement: 'general' },
      },
      rules: {
        tags: {
          implementation: 'coding',
        },
        personas: {
          'team-leader': 'leader',
        },
      },
    };
    const logsDir = join(tmpDir, '.takt', 'runs', 'test-report-dir', 'logs');
    const providerLogger = createProviderEventLogger({
      logsDir,
      sessionId: 'team-routing',
      runId: 'team-routing-run',
      enabled: true,
    });
    const usageLogger = createUsageEventLogger({
      logsDir,
      sessionId: 'team-routing',
      runId: 'team-routing-run',
      enabled: true,
    } satisfies UsageEventLoggerConfig);
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'claude-sdk',
      model: 'top-level-model',
      autoRouting,
      onProviderStream: (context, event) => providerLogger.logEvent(context, event),
      onDelegatedAgentUsage: (context, result) => usageLogger.logUsageFor(context, {
        success: result.success,
        usage: result.usage ?? {
          usageMissing: true,
          reason: USAGE_MISSING_REASONS.NOT_AVAILABLE,
        },
      }),
    });
    const routingDecision = vi.fn();
    engine.on('routing:decision', routingDecision);

    const responses = [
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
          ],
        },
      }),
      makeResponse({
        persona: 'coder',
        content: 'API done',
        providerUsage: {
          inputTokens: 13,
          outputTokens: 8,
          totalTokens: 21,
          usageMissing: false,
        },
      }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    ];
    let responseIndex = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: instruction,
      });
      options?.onStream?.({
        type: 'init',
        data: {
          model: options.resolvedExecution?.model ?? options.resolvedModel ?? '(default)',
          sessionId: `team-session-${responseIndex}`,
        },
      });
      const response = responses[responseIndex];
      responseIndex += 1;
      if (!response) {
        throw new Error('Unexpected team leader agent call');
      }
      return response;
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();
    const routingEvents = routingDecision.mock.calls;

    expect(state.status).toBe('completed');
    expect(routingEvents.map((event) => (event[0] as { name: string }).name)).toEqual([
      'implement',
      'implement.part-1',
    ]);
    expect(routingEvents[0]?.[3]).toMatchObject({
      provider: 'mock',
      model: 'mock-1',
      providerSource: 'auto.rules',
      autoRoutingDecision: {
        candidateName: 'leader',
      },
    });
    expect(routingEvents[1]?.[3]).toMatchObject({
      provider: 'codex',
      model: 'gpt-5',
      providerSource: 'auto.rules',
      autoRoutingDecision: {
        candidateName: 'coding',
      },
    });
    expect(vi.mocked(runAgent).mock.calls[0]?.[2]).toMatchObject({
      resolvedExecution: {
        provider: 'mock',
        model: 'mock-1',
        providerOptions: undefined,
        permissionMode: undefined,
      },
    });

    const providerRecords = readFileSync(providerLogger.filepath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ProviderEventLogRecord);
    expect(providerRecords.filter((record) => record.step === 'implement')).toHaveLength(2);
    expect(providerRecords.filter((record) => record.step === 'implement')).toEqual([
      expect.objectContaining({ provider: 'mock' }),
      expect.objectContaining({ provider: 'mock' }),
    ]);
    expect(providerRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({ step: 'implement.part-1', provider: 'codex' }),
    ]));
    expect(providerRecords).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'claude-sdk' }),
    ]));

    const usageRecords = readFileSync(usageLogger.filepath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as UsageEventLogRecord);
    expect(usageRecords.filter((record) => record.step === 'implement')).toEqual([
      expect.objectContaining({ provider: 'mock', provider_model: 'mock-1', usage_missing: true }),
      expect.objectContaining({ provider: 'mock', provider_model: 'mock-1', usage_missing: true }),
    ]);
    expect(usageRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({
        step: 'implement.part-1',
        step_type: 'team_leader',
        provider: 'codex',
        provider_model: 'gpt-5',
        usage: expect.objectContaining({ total_tokens: 21 }),
      }),
    ]));
  });

  it('長大な動的part IDを実AI batch routerでroutingし安全なJSONLを記録する', async () => {
    const debugLogSpy = vi.spyOn(DebugLogger.getInstance(), 'writeLog');
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.providerRoutingPersonaKey = 'team-leader';
    step.teamLeader.partTags = ['implementation'];
    const secret = 'Authorization: Bearer TOP_SECRET_VALUE';
    const metadataSecret = 'UNIQUE_TEAM_LEADER_METADATA_SECRET';
    const credentialUrl = `https://${'a'.repeat(980)}:${metadataSecret}@example.com`;
    const longPartId = `part-${secret}-${'x'.repeat(520)}`;
    const shortPartId = 'part-short';
    const autoRouting: AutoRoutingConfig = {
      strategy: 'balanced',
      router: {
        provider: 'claude-sdk',
        model: 'claude-haiku-4-5-20251001',
      },
      candidates: [
        {
          name: 'leader',
          description: 'Team leader planning',
          provider: 'mock',
          model: 'mock-1',
          routingTier: 'medium',
        },
        {
          name: 'coding',
          description: 'Implementation and tests',
          provider: 'codex',
          model: 'gpt-5',
          routingTier: 'medium',
        },
      ],
      defaultPool: 'general',
      candidatePools: {
        general: { candidates: ['leader', 'coding'], fallback: 'leader' },
      },
      poolRules: {
        tags: { implementation: 'general' },
        personas: { 'team-leader': 'general' },
        steps: { implement: 'general' },
      },
      rules: {
        personas: {
          'team-leader': 'leader',
        },
      },
    };
    const logsDir = join(tmpDir, '.takt', 'runs', 'test-report-dir', 'logs');
    const debugLogPath = join(logsDir, 'team-leader-debug.log');
    DebugLogger.getInstance().init({ enabled: true, logFile: debugLogPath }, tmpDir);
    const providerLogger = createProviderEventLogger({
      logsDir,
      sessionId: 'team-long-id-routing',
      runId: 'team-long-id-routing-run',
      enabled: true,
    });
    const usageLogger = createUsageEventLogger({
      logsDir,
      sessionId: 'team-long-id-routing',
      runId: 'team-long-id-routing-run',
      enabled: true,
    } satisfies UsageEventLoggerConfig);
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'claude-sdk',
      model: 'top-level-model',
      autoRouting,
      onProviderStream: (context, event) => providerLogger.logEvent(context, event),
      onDelegatedAgentUsage: (context, result) => usageLogger.logUsageFor(context, {
        success: result.success,
        usage: result.usage ?? {
          usageMissing: true,
          reason: USAGE_MISSING_REASONS.NOT_AVAILABLE,
        },
      }),
    });
    const routingDecision = vi.fn();
    engine.on('routing:decision', routingDecision);
    const nextLeaderResponse = vi.fn()
      .mockReturnValueOnce(makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: longPartId, title: credentialUrl, instruction: 'Implement API' },
            { id: shortPartId, title: 'Short ID part', instruction: 'Add tests' },
          ],
        },
      }))
      .mockReturnValueOnce(makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: credentialUrl, parts: [] },
      }));

    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: instruction,
      });
      const provider = options?.resolvedExecution?.provider ?? options?.resolvedProvider;
      if (provider === 'claude-sdk') {
        options.onStream?.({ type: 'text', data: { text: 'routing' } });
        const selections = [
          { id: longPartId, required_tier: 'medium' },
          { id: shortPartId, required_tier: 'medium' },
        ];
        return makeResponse({
          persona: 'auto-router',
          content: JSON.stringify({ required_tier: 'medium', reason_codes: ['focused-change'], confidence: null }),
          structuredOutput: { required_tier: 'medium', reason_codes: ['focused-change'], confidence: null },
        });
      }
      if (provider === 'mock') {
        return nextLeaderResponse();
      }
      if (provider === 'codex') {
        options.onStream?.({ type: 'text', data: { text: 'part execution' } });
        return makeResponse({
          persona: 'coder',
          content: 'part done',
          providerUsage: {
            inputTokens: 13,
            outputTokens: 8,
            totalTokens: 21,
            usageMissing: false,
          },
        });
      }
      throw new Error(`Unexpected provider: ${provider ?? '(missing)'}`);
    });
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();
    const routingEvents = routingDecision.mock.calls;

    expect(state.status).toBe('completed');
    expect(nextLeaderResponse).toHaveBeenCalledTimes(4);
    const partRoutingEvents = routingEvents.filter((event) => {
      const name = (event[0] as { name?: string }).name;
      return name === `implement.${longPartId}` || name === `implement.${shortPartId}`;
    });
    expect(partRoutingEvents).toHaveLength(2);
    expect(partRoutingEvents.every((event) => (
      (event[3] as { providerSource?: string }).providerSource === 'auto.dynamic'
    ))).toBe(true);
    expect(routingEvents.some((event) => (
      (event[3] as { providerSource?: string }).providerSource === 'auto.fallback'
    ))).toBe(false);

    const usageLog = readFileSync(usageLogger.filepath, 'utf-8').trim();
    const usageRecords = usageLog
      .split('\n')
      .map((line) => JSON.parse(line) as UsageEventLogRecord);
    const longPartUsage = usageRecords.find((record) => record.step.includes('[REDACTED]'));
    expect(longPartUsage).toMatchObject({
      step_type: 'team_leader',
      provider: 'mock',
      provider_model: 'mock-1',
    });
    expect(usageRecords.every((record) => !('step_digest' in record))).toBe(true);
    expect(longPartUsage?.step.length).toBeLessThanOrEqual(1_000);
    expect(usageLog).not.toContain(secret);
    expect(usageLog).not.toContain(longPartId);

    const debugLog = readFileSync(debugLogPath, 'utf-8');
    expect(debugLog).toContain('[REDACTED]');
    expect(debugLog).not.toContain('TOP_SECRET_VALUE');
    expect(debugLog).not.toContain(metadataSecret);
    expect(debugLog).not.toContain(longPartId);
    expect(debugLog.length).toBeLessThan(50_000);
  });

  it('team leader の AI routing には raw instruction だけを渡し worker part instruction は渡さない', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.tags = ['implementation'];
    step.teamLeader.partTags = ['implementation'];
    const autoRouting: AutoRoutingConfig = {
      ...createAutoRoutingConfig(),
      rules: undefined,
    };
    const estimate = vi.fn().mockResolvedValue({ requiredTier: 'medium', reasonCodes: ['focused-change'] });
    const engine = new WorkflowEngine(config, tmpDir, 'SECRET_TASK_SHOULD_NOT_REACH_ROUTER', {
      projectCwd: tmpDir,
      provider: 'mock',
      autoRouting,
      autoRoutingEstimator: { estimate },
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement SECRET_TASK_SHOULD_NOT_REACH_ROUTER API' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    );
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();
    expect(state.status).toBe('completed');
    expect(estimate).toHaveBeenCalled();
    expect(estimate.mock.calls.map(([snapshot]) => snapshot.step.instruction)).toEqual(expect.arrayContaining([
      'Task: {task}',
      'Implement [SECRET] API',
    ]));
    expect(JSON.stringify(estimate.mock.calls)).not.toContain('SECRET_TASK_SHOULD_NOT_REACH_ROUTER');
  });

  it('leader routing estimator の中断を fallback に変換せず親 AbortSignal を伝播する', async () => {
    const config = buildTeamLeaderConfig();
    const abortController = new AbortController();
    const abortReason = new Error('leader routing aborted');
    let estimatorAbortSignal: AbortSignal | undefined;
    const estimate = vi.fn().mockImplementation(async (_input, options) => {
      estimatorAbortSignal = options?.abortSignal;
      abortController.abort(abortReason);
      throw abortReason;
    });
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      abortSignal: abortController.signal,
      autoRouting: {
        ...createAutoRoutingConfig(),
        rules: undefined,
      },
      autoRoutingEstimator: { estimate },
    });

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(estimate).toHaveBeenCalledOnce();
    expect(estimatorAbortSignal).not.toBe(abortController.signal);
    expect(estimatorAbortSignal?.aborted).toBe(true);
    expect(estimatorAbortSignal?.reason).toBe(abortReason);
    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();
  });

  it('team leader worker の auto routing は Codex candidate の Claude alias model を worker に渡す', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.partPersona = 'coder';
    step.teamLeader.partTags = ['implementation'];
    const autoRouting: AutoRoutingConfig = {
      strategy: 'balanced',
      router: {
        provider: 'claude-sdk',
        model: 'claude-haiku-4-5-20251001',
      },
      candidates: [
        {
          name: 'leader',
          description: 'Team leader planning',
          provider: 'mock',
          model: 'leader-model',
          routingTier: 'medium',
        },
        {
          name: 'coding',
          description: 'Implementation and tests',
          provider: 'codex',
          model: 'sonnet',
          routingTier: 'medium',
        },
      ],
      defaultPool: 'general',
      candidatePools: {
        general: { candidates: ['leader', 'coding'], fallback: 'leader' },
      },
      poolRules: {
        tags: { implementation: 'general' },
        steps: { implement: 'general' },
      },
      rules: {
        tags: {
          implementation: 'coding',
        },
        steps: {
          implement: 'leader',
        },
      },
    };
    const workflowAborted = vi.fn();
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      autoRouting,
    });
    engine.on('workflow:abort', workflowAborted);

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API implemented' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'implementation complete', parts: [] },
      }),
    );

    vi.mocked(mockRuleEvaluation).mockReturnValue({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(workflowAborted).not.toHaveBeenCalled();
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
    expect(vi.mocked(runAgent).mock.calls.some(([, , options]) => (
      options?.resolvedProvider === 'codex' && options.resolvedModel === 'sonnet'
    ))).toBe(true);
  });

  it('team leader が feedback で追加した part に auto routing を適用する', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.tags = ['implementation'];
    step.teamLeader.maxConcurrency = 1;
    step.teamLeader.partTags = ['implementation'];
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'mock',
      autoRouting: createAutoRoutingConfig(),
    });
    const routingDecision = vi.fn();
    engine.on('routing:decision', routingDecision);

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          done: false,
          reasoning: 'add test part',
          cancelPartIds: [],
          parts: [
            { id: 'part-2', title: 'Tests', instruction: 'Add tests' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'Tests done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', cancelPartIds: [], parts: [] },
      }),
    );
    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();
    const routingEvents = routingDecision.mock.calls;

    expect(state.status).toBe('completed');
    expect(routingEvents).toHaveLength(3);
    expect(routingEvents.map((event) => (event[0] as { name: string }).name)).toEqual([
      'implement',
      'implement.part-1',
      'implement.part-2',
    ]);
    expect(vi.mocked(runAgent).mock.calls[3]?.[2]).toMatchObject({
      resolvedProvider: 'codex',
      resolvedModel: 'gpt-5',
    });
  });

  it('passes childProcessEnv to team leader decomposition and feedback calls', async () => {
    const config = buildTeamLeaderConfig();
    const childProcessEnv = { TAKT_OBSERVABILITY: '{"enabled":true}' };
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'claude',
      childProcessEnv,
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    );

    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    await engine.run();

    expect(vi.mocked(runAgent).mock.calls[0]?.[2]).toEqual(expect.objectContaining({ childProcessEnv }));
    expect(vi.mocked(runAgent).mock.calls[2]?.[2]).toEqual(expect.objectContaining({ childProcessEnv }));
  });


  it('全パートが失敗した場合はstep失敗として中断する', async () => {
    const config = buildTeamLeaderConfig();
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', { projectCwd: tmpDir, provider: 'claude' });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
            { id: 'part-2', title: 'Test', instruction: 'Add tests' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', status: 'error', error: 'api failed' }),
      makeResponse({ persona: 'coder', status: 'error', error: 'test failed' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'stop', parts: [] },
      }),
    );

    const state = await engine.run();
    const primaryError = 'api failed';
    const aggregateContent = 'All team leader parts failed: part-1: api failed; part-2: test failed';

    expect(state.status).toBe('aborted');
    expect(state.stepOutputs.get('implement')).toMatchObject({
      persona: 'implement',
      status: 'error',
      error: primaryError,
      content: aggregateContent,
    });
    expect(state.lastOutput).toMatchObject({
      persona: 'implement',
      status: 'error',
      error: primaryError,
      content: aggregateContent,
    });
  });

  it('member の provider stream parse failure は成功パートと混在しても即時 abort する', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.maxConcurrency = 2;
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'claude',
    });
    const workflowAborted = vi.fn();
    engine.on('workflow:abort', workflowAborted);
    const boundedParseFailure = createBoundedParseFailure(
      '/tmp/project/.takt/runs/sample/failures/team-leader-provider-failure-1.txt',
    );

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
            { id: 'part-2', title: 'Test', instruction: 'Add tests' },
          ],
        },
      }),
      makeResponse({
        persona: 'coder',
        status: 'error',
        content: '',
        error: boundedParseFailure,
        failureCategory: 'provider_stream_parse_error',
      }),
      makeResponse({ persona: 'coder', content: 'Tests done' }),
    );

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
    expect(mockRuleEvaluation).not.toHaveBeenCalled();
    expect(workflowAborted).toHaveBeenCalledOnce();
    const abortReason = workflowAborted.mock.calls[0]?.[1];
    const abortKind = workflowAborted.mock.calls[0]?.[2];
    const abortFailure = workflowAborted.mock.calls[0]?.[3];
    expect(abortKind).toBe('step_error');
    expect(abortReason).toBe(boundedParseFailure);
    expect(abortFailure).toMatchObject({
      kind: 'step_error',
      reason: boundedParseFailure,
      error: boundedParseFailure,
      failureCategory: 'provider_stream_parse_error',
    });
    expect(Buffer.byteLength(String(abortReason))).toBe(MAX_AGENT_FAILURE_MESSAGE_BYTES);
    expect(Buffer.byteLength(String(abortFailure?.error))).toBe(
      MAX_AGENT_FAILURE_MESSAGE_BYTES,
    );
  });

  it('team leader call が reject した場合も失敗 usage を1件だけ記録する', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.providerRoutingPersonaKey = 'team-leader';
    step.teamLeader.partTags = ['implementation'];
    const autoRouting = createTeamLeaderAutoRoutingConfig();
    const logsDir = join(tmpDir, '.takt', 'runs', 'test-report-dir', 'logs');
    const usageLogger = createUsageEventLogger({
      logsDir,
      sessionId: 'team-leader-rejection',
      runId: 'team-leader-rejection-run',
      enabled: true,
    } satisfies UsageEventLoggerConfig);
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'claude-sdk',
      model: 'top-level-model',
      autoRouting,
      onDelegatedAgentUsage: (context, result) => usageLogger.logUsageFor(context, {
        success: result.success,
        usage: result.usage ?? {
          usageMissing: true,
          reason: USAGE_MISSING_REASONS.NOT_AVAILABLE,
        },
      }),
    });
    vi.mocked(runAgent).mockRejectedValueOnce(new Error('leader provider rejected'));

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    const usageRecords = readFileSync(usageLogger.filepath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as UsageEventLogRecord);
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
    expect(usageRecords).toEqual([
      expect.objectContaining({
        step: 'implement',
        step_type: 'team_leader',
        provider: 'codex',
        provider_model: 'gpt-5',
        success: false,
      }),
    ]);
  });

  it('prompt-based team leader の意味的再生成と feedback 契約失敗を全attempt分記録する', async () => {
    vi.useFakeTimers();
    try {
      const config = buildTeamLeaderConfig();
      const step = config.steps[0];
      if (!step?.teamLeader) {
        throw new Error('teamLeader configuration is required');
      }
      step.teamLeader.maxConcurrency = 1;
      const logsDir = join(tmpDir, '.takt', 'runs', 'test-report-dir', 'logs');
      const usageLogger = createUsageEventLogger({
        logsDir,
        sessionId: 'team-leader-retries',
        runId: 'team-leader-retries-run',
        enabled: true,
      } satisfies UsageEventLoggerConfig);
      const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
        projectCwd: tmpDir,
        provider: 'cursor',
        onDelegatedAgentUsage: (context, result) => usageLogger.logUsageFor(context, {
          success: result.success,
          usage: result.usage ?? {
            usageMissing: true,
            reason: USAGE_MISSING_REASONS.NOT_AVAILABLE,
          },
        }),
      });
      vi.mocked(runAgent)
        .mockImplementationOnce(async (persona, instruction, options) => {
          options?.onPromptResolved?.({
            systemPrompt: typeof persona === 'string' ? persona : '',
            userInstruction: instruction,
          });
          return makeResponse({ persona: 'team-leader', content: 'no json' });
        })
        .mockImplementationOnce(async (persona, instruction, options) => {
          options?.onPromptResolved?.({
            systemPrompt: typeof persona === 'string' ? persona : '',
            userInstruction: instruction,
          });
          return makeResponse({
            persona: 'team-leader',
            content: [
              '```json',
              JSON.stringify([{ id: 'part-1', title: 'API', instruction: 'Implement API' }]),
              '```',
            ].join('\n'),
          });
        })
        .mockResolvedValueOnce(makeResponse({ persona: 'coder', content: 'API done' }))
        .mockResolvedValueOnce(makeResponse({
          persona: 'team-leader',
          status: 'error',
          error: 'feedback first failed',
        }));
      vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

      const runPromise = engine.run();
      await vi.advanceTimersByTimeAsync(4_000);
      const state = await runPromise;
      const usageRecords = readFileSync(usageLogger.filepath, 'utf-8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as UsageEventLogRecord);
      const leaderRecords = usageRecords.filter((record) => record.step === 'implement');

      expect(state.status).toBe('completed');
      expect(usageRecords).toHaveLength(vi.mocked(runAgent).mock.calls.length);
      expect(leaderRecords.map((record) => record.success)).toEqual([
        true,
        true,
        false,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('実際の part timeout でも失敗 usage を呼び出しごとに1件記録し親aggregateを記録しない', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.providerRoutingPersonaKey = 'team-leader';
    step.teamLeader.partTags = ['implementation'];
    step.teamLeader.timeoutMs = 5;
    const autoRouting = createTeamLeaderAutoRoutingConfig();
    const logsDir = join(tmpDir, '.takt', 'runs', 'test-report-dir', 'logs');
    const usageLogger = createUsageEventLogger({
      logsDir,
      sessionId: 'team-leader-abort',
      runId: 'team-leader-abort-run',
      enabled: true,
    } satisfies UsageEventLoggerConfig);
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'claude-sdk',
      model: 'top-level-model',
      autoRouting,
      onDelegatedAgentUsage: (context, result) => usageLogger.logUsageFor(context, {
        success: result.success,
        usage: result.usage ?? {
          usageMissing: true,
          reason: USAGE_MISSING_REASONS.NOT_AVAILABLE,
        },
      }),
    });
    const ndjsonPath = initNdjsonLog('session-team-leader-abort', 'implement feature', config.name, { logsDir });
    const sessionLogger = new SessionLogger(ndjsonPath, true);

    engine.on('step:start', (step, iteration, instruction, providerInfo) => {
      sessionLogger.onStepStart(step, iteration, instruction, undefined, providerInfo);
    });
    engine.on('step:complete', (step, response, instruction) => {
      sessionLogger.onStepComplete(step, response, instruction, undefined);
    });
    engine.on('workflow:abort', (workflowState, reason) => {
      sessionLogger.onWorkflowAbort(workflowState, reason);
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
            { id: 'part-2', title: 'Test', instruction: 'Add tests' },
          ],
        },
      }),
    );
    mockRunAgentRejectingOnAbort();
    mockRunAgentRejectingOnAbort();
    mockRunAgentWithPrompt(makeResponse({
      persona: 'team-leader',
      structuredOutput: {
        done: true,
        reasoning: 'No recovery requested',
        cancelPartIds: [],
        parts: [],
      },
    }));

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    const primaryError = 'part timeout: Part timeout after 5ms';
    const aggregateContent =
      'All team leader parts failed: part-1: part timeout: Part timeout after 5ms; part-2: part timeout: Part timeout after 5ms';

    const records = readFileSync(ndjsonPath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const stepComplete = records.find((record) => record.type === 'step_complete' && record.step === 'implement');
    const workflowAbort = records.find((record) => record.type === 'workflow_abort');

    expect(stepComplete).toMatchObject({
      type: 'step_complete',
      step: 'implement',
      status: 'error',
      error: primaryError,
      content: aggregateContent,
    });
    expect(workflowAbort).toMatchObject({
      type: 'workflow_abort',
      reason: primaryError,
    });

    const trace = renderTraceReportFromLogs(
      {
        tracePath: join(tmpDir, '.takt', 'runs', 'test-report-dir', 'trace.md'),
        workflowName: config.name,
        task: 'implement feature',
        runSlug: 'test-report-dir',
        status: 'aborted',
        iterations: 1,
        endTime: '2026-04-25T00:00:00.000Z',
        reason: primaryError,
      },
      ndjsonPath,
      undefined,
      'full',
    );

    expect(trace).toContain(aggregateContent);
    expect(trace).toContain(primaryError);

    const usageRecords = readFileSync(usageLogger.filepath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as UsageEventLogRecord);
    const leaderRecords = usageRecords.filter((record) => record.step === 'implement');
    const partRecords = usageRecords.filter((record) => record.step.startsWith('implement.part-'));
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(4);
    expect(usageRecords).toHaveLength(vi.mocked(runAgent).mock.calls.length);
    expect(leaderRecords).toHaveLength(2);
    expect(leaderRecords.every((record) => (
      record.provider === 'codex'
      && record.provider_model === 'gpt-5'
      && record.success
    ))).toBe(true);
    expect(partRecords).toHaveLength(2);
    expect(partRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({
        step: 'implement.part-1',
        step_type: 'team_leader',
        provider: 'codex',
        provider_model: 'gpt-5',
        success: false,
      }),
      expect.objectContaining({
        step: 'implement.part-2',
        step_type: 'team_leader',
        provider: 'codex',
        provider_model: 'gpt-5',
        success: false,
      }),
    ]));
  });

  it('全パート失敗時は stream idle timeout の分類を集約メッセージと trace に残す', async () => {
    const config = buildTeamLeaderConfig();
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', { projectCwd: tmpDir, provider: 'claude' });
    const logsDir = join(tmpDir, '.takt', 'runs', 'test-report-dir', 'logs');
    const ndjsonPath = initNdjsonLog('session-team-leader-stream-idle-timeout', 'implement feature', config.name, { logsDir });
    const sessionLogger = new SessionLogger(ndjsonPath, true);

    engine.on('step:start', (step, iteration, instruction, providerInfo) => {
      sessionLogger.onStepStart(step, iteration, instruction, undefined, providerInfo);
    });
    engine.on('step:complete', (step, response, instruction) => {
      sessionLogger.onStepComplete(step, response, instruction, undefined);
    });
    engine.on('workflow:abort', (workflowState, reason) => {
      sessionLogger.onWorkflowAbort(workflowState, reason);
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
            { id: 'part-2', title: 'Test', instruction: 'Add tests' },
          ],
        },
      }),
      makeResponse({
        persona: 'coder',
        status: 'error',
        content: '',
        error: 'Codex stream timed out after 10 minutes of inactivity',
        failureCategory: 'stream_idle_timeout',
      }),
      makeResponse({
        persona: 'coder',
        status: 'error',
        content: '',
        error: 'stream idle timeout: Secondary stream timed out after 2 minutes of inactivity',
        failureCategory: 'stream_idle_timeout',
      }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'stop', parts: [] },
      }),
    );

    const state = await engine.run();

    expect(state.status).toBe('aborted');

    const primaryError =
      'stream idle timeout: Codex stream timed out after 10 minutes of inactivity';
    const aggregateContent =
      'All team leader parts failed: part-1: stream idle timeout: Codex stream timed out after 10 minutes of inactivity; part-2: stream idle timeout: Secondary stream timed out after 2 minutes of inactivity';

    expect(state.stepOutputs.get('implement')).toMatchObject({
      status: 'error',
      error: primaryError,
      content: aggregateContent,
    });
    expect(state.lastOutput).toMatchObject({
      status: 'error',
      error: primaryError,
      content: aggregateContent,
    });

    const records = readFileSync(ndjsonPath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const stepComplete = records.find((record) => record.type === 'step_complete' && record.step === 'implement');
    const workflowAbort = records.find((record) => record.type === 'workflow_abort');

    expect(stepComplete).toMatchObject({
      type: 'step_complete',
      step: 'implement',
      status: 'error',
      error: primaryError,
      content: aggregateContent,
    });
    expect(workflowAbort).toMatchObject({
      type: 'workflow_abort',
      reason: primaryError,
    });

    const trace = renderTraceReportFromLogs(
      {
        tracePath: join(tmpDir, '.takt', 'runs', 'test-report-dir', 'trace.md'),
        workflowName: config.name,
        task: 'implement feature',
        runSlug: 'test-report-dir',
        status: 'aborted',
        iterations: 1,
        endTime: '2026-04-25T00:00:00.000Z',
        reason: primaryError,
      },
      ndjsonPath,
      undefined,
      'full',
    );

    expect(trace).toContain(aggregateContent);
    expect(trace).toContain(primaryError);
  });

  it('実際の親 AbortSignal でも part の失敗 usage を1件だけ記録する', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.providerRoutingPersonaKey = 'team-leader';
    step.teamLeader.partTags = ['implementation'];
    const abortController = new AbortController();
    const autoRouting = createTeamLeaderAutoRoutingConfig();
    const logsDir = join(tmpDir, '.takt', 'runs', 'test-report-dir', 'logs');
    const usageLogger = createUsageEventLogger({
      logsDir,
      sessionId: 'team-leader-external-abort',
      runId: 'team-leader-external-abort-run',
      enabled: true,
    } satisfies UsageEventLoggerConfig);
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'claude-sdk',
      model: 'top-level-model',
      autoRouting,
      abortSignal: abortController.signal,
      onDelegatedAgentUsage: (context, result) => usageLogger.logUsageFor(context, {
        success: result.success,
        usage: result.usage ?? {
          usageMissing: true,
          reason: USAGE_MISSING_REASONS.NOT_AVAILABLE,
        },
      }),
    });
    const abortFn = vi.fn();
    engine.on('workflow:abort', abortFn);

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
          ],
        },
      }),
    );
    mockRunAgentRejectingOnAbort(() => abortController.abort());

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(state.stepOutputs.get('implement')).toBeUndefined();
    expect(state.lastOutput).toBeUndefined();
    expect(abortFn).toHaveBeenCalledWith(
      state,
      expect.any(String),
      'interrupt',
      {
        kind: 'interrupt',
        step: 'implement',
        reason: expect.any(String),
        error: expect.any(String),
      },
    );

    const usageRecords = readFileSync(usageLogger.filepath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as UsageEventLogRecord);
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    expect(usageRecords).toHaveLength(2);
    expect(usageRecords.filter((record) => record.step === 'implement')).toEqual([
      expect.objectContaining({
        provider: 'codex',
        provider_model: 'gpt-5',
        success: true,
      }),
    ]);
    expect(usageRecords.filter((record) => record.step === 'implement.part-1')).toEqual([
      expect.objectContaining({
        step_type: 'team_leader',
        provider: 'codex',
        provider_model: 'gpt-5',
        success: false,
      }),
    ]);
  });

  it('全パート失敗時は診断をcontentに残し、errorは最初のprovider failureに分離する', async () => {
    const config = buildTeamLeaderConfig();
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', { projectCwd: tmpDir, provider: 'claude' });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
            { id: 'part-2', title: 'Test', instruction: 'Add tests' },
          ],
        },
      }),
      makeResponse({
        persona: 'coder',
        status: 'error',
        content: '',
        error: 'Upstream model returned 500',
        failureCategory: 'provider_error',
      }),
      makeResponse({
        persona: 'coder',
        status: 'error',
        content: '',
        error: 'Gateway unavailable',
        failureCategory: 'provider_error',
      }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'stop', parts: [] },
      }),
    );

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(state.stepOutputs.get('implement')).toMatchObject({
      status: 'error',
      error: 'Upstream model returned 500',
      failureCategory: 'provider_error',
    });
    expect(state.stepOutputs.get('implement')?.content).toEqual(
      expect.stringContaining('part-1: Upstream model returned 500; part-2: Gateway unavailable'),
    );
    expect(state.lastOutput).toMatchObject({
      status: 'error',
      error: 'Upstream model returned 500',
      failureCategory: 'provider_error',
    });
  });

  it('一部パートが失敗しても成功パートがあれば集約結果は完了する', async () => {
    const config = buildTeamLeaderConfig();
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', { projectCwd: tmpDir, provider: 'claude' });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
            { id: 'part-2', title: 'Test', instruction: 'Add tests' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({ persona: 'coder', status: 'error', error: 'test failed' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'stop', parts: [] },
      }),
    );

    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    const output = state.stepOutputs.get('implement');
    expect(output).toBeDefined();
    expect(output!.content).toContain('API done');
    expect(output!.content).toContain('[ERROR] test failed');
  });

  it('パート失敗時にerrorがなくてもcontentの詳細をエラー表示に使う', async () => {
    const config = buildTeamLeaderConfig();
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', { projectCwd: tmpDir, provider: 'claude' });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
            { id: 'part-2', title: 'Test', instruction: 'Add tests' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', status: 'error', content: 'api failed from content' }),
      makeResponse({ persona: 'coder', content: 'Tests done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'stop', parts: [] },
      }),
    );

    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    const output = state.stepOutputs.get('implement');
    expect(output).toBeDefined();
    expect(output!.content).toContain('[ERROR] api failed from content');
  });

  it('結果に応じて追加パートを生成して実行する', async () => {
    const config = buildTeamLeaderConfig();
    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', { projectCwd: tmpDir, provider: 'claude' });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
            { id: 'part-2', title: 'Test', instruction: 'Add tests' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({ persona: 'coder', content: 'Tests done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          done: false,
          reasoning: 'Need docs',
          cancelPartIds: [],
          parts: [
            { id: 'part-3', title: 'Docs', instruction: 'Write docs' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'Docs done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          done: true,
          reasoning: 'Enough',
          cancelPartIds: [],
          parts: [],
        },
      }),
    );

    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(6);
    const output = state.stepOutputs.get('implement');
    expect(output).toBeDefined();
    expect(output!.content).toContain('Docs done');
  });

  it('persona_providers で opencode に解決される part でも part_allowed_tools を runtime allowedTools として渡す', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.partPersona = 'coder';
    step.providerOptions = {
      opencode: {
        networkAccess: true,
      },
      claude: {
        allowedTools: ['Read', 'Edit', 'Bash', 'WebSearch'],
        sandbox: {
          allowUnsandboxedCommands: true,
        },
      },
    };

    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'claude',
      personaProviders: {
        coder: {
          provider: 'opencode',
          model: 'opencode/zai-coding-plan/glm-5.1',
        },
      },
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    );

    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');

    const partCall = vi.mocked(runAgent).mock.calls.find(([, , options]) => options?.resolvedProvider === 'opencode');
    expect(partCall).toBeDefined();
    expect(partCall?.[2]).toEqual(expect.objectContaining({
      allowedTools: ['Read', 'Edit', 'Write'],
      resolvedProvider: 'opencode',
      resolvedModel: 'opencode/zai-coding-plan/glm-5.1',
      providerOptions: {
        opencode: {
          networkAccess: true,
        },
        claude: {
          sandbox: {
            allowUnsandboxedCommands: true,
          },
        },
      },
    }));
    expect(partCall?.[2]?.providerOptions?.claude?.allowedTools).toBeUndefined();
  });

  it('Claude part では part_edit false の part_allowed_tools から編集系ツールを除去する', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.partAllowedTools = ['Read', 'Bash', 'Edit', 'Write', 'Grep'];
    step.teamLeader.partEdit = false;
    step.teamLeader.partPermissionMode = 'readonly';

    const engine = new WorkflowEngine(config, tmpDir, 'review feature', {
      projectCwd: tmpDir,
      provider: 'claude',
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'Review', instruction: 'Review implementation' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'Review done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    );

    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    const partCall = vi.mocked(runAgent).mock.calls.find(([persona, , options]) => (
      persona === '../personas/coder.md' && options?.resolvedProvider === 'claude'
    ));
    expect(partCall).toBeDefined();
    expect(partCall?.[2]?.allowedTools).toEqual(['Read', 'Bash', 'Grep']);
  });

  it('OpenCode part では part_edit false の part_allowed_tools から編集系ツールを除去するが bash は残す', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.partPersona = 'coder';
    step.teamLeader.partAllowedTools = ['read', 'bash', 'edit', 'write', 'grep'];
    step.teamLeader.partEdit = false;
    step.teamLeader.partPermissionMode = 'readonly';

    const engine = new WorkflowEngine(config, tmpDir, 'review feature', {
      projectCwd: tmpDir,
      provider: 'claude',
      personaProviders: {
        coder: {
          provider: 'opencode',
          model: 'opencode/zai-coding-plan/glm-5.1',
        },
      },
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'Review', instruction: 'Review implementation' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'Review done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    );

    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    const partCall = vi.mocked(runAgent).mock.calls.find(([, , options]) => options?.resolvedProvider === 'opencode');
    expect(partCall).toBeDefined();
    expect(partCall?.[2]?.allowedTools).toEqual(['read', 'bash', 'grep']);
  });

  it('Pi part では part_edit false かつ part_allowed_tools 未指定でも読み取り専用上限を適用する', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.partPersona = 'coder';
    step.teamLeader.partAllowedTools = undefined;
    step.teamLeader.partEdit = false;
    step.teamLeader.partPermissionMode = 'edit';

    const engine = new WorkflowEngine(config, tmpDir, 'review feature', {
      projectCwd: tmpDir,
      provider: 'claude',
      personaProviders: {
        coder: {
          provider: 'pi',
          model: 'test/model',
        },
      },
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'Review', instruction: 'Review implementation' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'Review done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    );

    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');
    const partCall = vi.mocked(runAgent).mock.calls.find(([persona, , options]) => (
      persona === 'coder' && options?.resolvedProvider === 'pi'
    ));
    expect(partCall).toBeDefined();
    expect(partCall?.[2]?.allowedTools).toEqual(['read', 'grep', 'find', 'ls', 'bash', 'codemode']);
  });

  it('config 層の claude.allowed_tools は opencode part 実行時に再注入されない', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.partPersona = 'coder';

    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'claude',
      providerOptions: {
        opencode: {
          networkAccess: true,
        },
        claude: {
          allowedTools: ['Read', 'Edit', 'Bash', 'WebSearch'],
          sandbox: {
            allowUnsandboxedCommands: true,
          },
        },
      },
      personaProviders: {
        coder: {
          provider: 'opencode',
          model: 'opencode/zai-coding-plan/glm-5.1',
        },
      },
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    );

    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');

    const partCall = vi.mocked(runAgent).mock.calls.find(([, , options]) => options?.resolvedProvider === 'opencode');
    expect(partCall).toBeDefined();
    expect(partCall?.[2]).toEqual(expect.objectContaining({
      allowedTools: ['Read', 'Edit', 'Write'],
      resolvedProvider: 'opencode',
      resolvedModel: 'opencode/zai-coding-plan/glm-5.1',
      providerOptions: {
        opencode: {
          networkAccess: true,
        },
        claude: {
          sandbox: {
            allowUnsandboxedCommands: true,
          },
        },
      },
    }));
    expect(partCall?.[2]?.providerOptions?.claude?.allowedTools).toBeUndefined();
  });

  it('persona_providers の provider_options は team leader part に反映されつつ claude.allowed_tools は strip される', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.partPersona = 'coder';

    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'claude',
      personaProviders: {
        coder: {
          provider: 'opencode',
          model: 'opencode/zai-coding-plan/glm-5.1',
          providerOptions: {
            opencode: {
              networkAccess: true,
            },
            claude: {
              allowedTools: ['Read', 'Edit', 'Bash', 'WebSearch'],
              sandbox: {
                allowUnsandboxedCommands: true,
              },
            },
          },
        },
      },
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    );

    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');

    const partCall = vi.mocked(runAgent).mock.calls.find(([, , options]) => options?.resolvedProvider === 'opencode');
    expect(partCall).toBeDefined();
    expect(partCall?.[2]).toEqual(expect.objectContaining({
      allowedTools: ['Read', 'Edit', 'Write'],
      resolvedProvider: 'opencode',
      resolvedModel: 'opencode/zai-coding-plan/glm-5.1',
      providerOptions: {
        opencode: {
          networkAccess: true,
        },
        claude: {
          sandbox: {
            allowUnsandboxedCommands: true,
          },
        },
      },
    }));
    expect(partCall?.[2]?.providerOptions?.claude?.allowedTools).toBeUndefined();
  });

  it('Claude part で part_allowed_tools 未指定なら provider_options.claude.allowed_tools を継承する', async () => {
    const config = buildTeamLeaderConfig();
    const step = config.steps[0];
    if (!step?.teamLeader) {
      throw new Error('teamLeader configuration is required');
    }
    step.teamLeader.partPersona = 'coder';
    step.teamLeader.partAllowedTools = undefined;

    const engine = new WorkflowEngine(config, tmpDir, 'implement feature', {
      projectCwd: tmpDir,
      provider: 'claude',
      providerOptions: {
        claude: {
          allowedTools: ['Read', 'Edit', 'Bash'],
          sandbox: {
            allowUnsandboxedCommands: true,
          },
        },
      },
    });

    mockRunAgentWithPrompt(
      makeResponse({
        persona: 'team-leader',
        structuredOutput: {
          parts: [
            { id: 'part-1', title: 'API', instruction: 'Implement API' },
          ],
        },
      }),
      makeResponse({ persona: 'coder', content: 'API done' }),
      makeResponse({
        persona: 'team-leader',
        structuredOutput: { done: true, reasoning: 'enough', parts: [] },
      }),
    );

    vi.mocked(mockRuleEvaluation).mockReturnValueOnce({ index: 0, method: 'phase3_tag' });

    const state = await engine.run();

    expect(state.status).toBe('completed');

    const partCall = vi.mocked(runAgent).mock.calls.find(([persona, , options]) => (
      persona === 'coder' && options?.resolvedProvider === 'claude'
    ));
    expect(partCall).toBeDefined();
    expect(partCall?.[2]).toEqual(expect.objectContaining({
      allowedTools: ['Read', 'Edit', 'Bash'],
      providerOptions: {
        claude: {
          allowedTools: ['Read', 'Edit', 'Bash'],
          sandbox: {
            allowUnsandboxedCommands: true,
          },
        },
      },
      resolvedProvider: 'claude',
    }));
  });

});

describe('WorkflowEngine Integration: team_leader report phase fallback', () => {
  let tmpDir: string;
  let engine: WorkflowEngine | undefined;

  function executionEntriesFromReportPrompt(): Array<Record<string, unknown>> {
    const reportCall = vi.mocked(runAgent).mock.calls.find(([, , options]) => options?.executionPhase === 2);
    const logPath = reportCall?.[1].split('\n').find((line) => line.startsWith('- Path: '))?.slice('- Path: '.length);
    if (logPath === undefined) throw new Error('Phase 1 execution log reference missing from report prompt');
    return readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) as Array<Record<string, unknown>>;
  }

  function createReportPhaseStructuredCaller(): StructuredCaller {
    return {
      judgeStatus: async () => {
        throw new Error('judgeStatus should not be called in this test');
      },
      evaluateCondition: async (content, conditions) => {
        for (const condition of conditions) {
          if (content.includes(condition.text)) {
            return condition.index;
          }
        }
        return -1;
      },
      decomposeTask: async (instruction, _maxInitialParts, options) => {
        options.onPromptResolved?.({
          systemPrompt: options.persona ?? 'testing-reviewer',
          userInstruction: instruction,
        });
        return { parts: [
          {
            id: 'part-1',
            title: 'Audit flow',
            instruction: 'Inspect the workflow end-to-end',
          },
        ] };
      },
      requestMoreParts: async () => ({
        done: true,
        reasoning: 'enough coverage',
        cancelPartIds: [],
        parts: [],
      }),
    };
  }

  function createReportPhaseConfig(): WorkflowConfig {
    return {
      name: 'team-leader-report-fallback',
      description: 'Tests team leader report fallback',
      maxSteps: 5,
      initialStep: 'audit',
      steps: [
        {
          name: 'audit',
          persona: 'testing-reviewer',
          personaDisplayName: 'Testing Reviewer',
          instruction: 'Audit task: {task}',
          passPreviousResponse: false,
          teamLeader: {
            maxConcurrency: 1,
            timeoutMs: 1_000,
            partPersona: 'testing-reviewer',
            partEdit: false,
            partPermissionMode: 'readonly',
          },
          outputContracts: [
            {
              name: '02-e2e-audit.md',
              format: '# E2E Audit Report',
            },
          ],
          rules: [
            makeRule('when(true)', 'COMPLETE'),
          ],
        },
      ],
    };
  }

  beforeEach(async () => {
    vi.resetAllMocks();
    applyDefaultMocks();
    // These tests exercise the real report phase, status judgment, and rule
    // evaluation (file-wide mocks are delegated back to the actual modules).
    const actualPhaseRunner = await vi.importActual<typeof import('../core/workflow/phase-runner.js')>(
      '../core/workflow/phase-runner.js',
    );
    vi.mocked(runReportPhase).mockImplementation(actualPhaseRunner.runReportPhase);
    vi.mocked(runStatusJudgmentPhase).mockImplementation(actualPhaseRunner.runStatusJudgmentPhase);
    const actualEvaluation = await vi.importActual<typeof import('../core/workflow/evaluation/index.js')>(
      '../core/workflow/evaluation/index.js',
    );
    vi.mocked(mockRuleEvaluation).mockImplementation((step, selection, context) =>
      new actualEvaluation.RuleEvaluator(step, context).evaluate(selection));
    tmpDir = createTestTmpDir();
  });

  afterEach(() => {
    engine?.removeAllListeners();
    engine = undefined;
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('should generate the report in a new session when the team_leader root session is missing', async () => {
    // Given
    const reportDirName = 'test-report-dir';
    const reportPath = join(tmpDir, '.takt', 'runs', reportDirName, 'reports', '02-e2e-audit.md');
    mockRunAgentWithPrompt(
      {
        persona: 'testing-reviewer',
        status: 'done',
        content: 'Part audit finished',
        timestamp: new Date('2026-04-22T01:45:00Z'),
        sessionId: 'part-session-1',
      },
      {
        persona: 'testing-reviewer',
        status: 'done',
        content: '# Audit Report\nEverything passed',
        timestamp: new Date('2026-04-22T01:45:01Z'),
        sessionId: 'report-session-1',
      },
    );
    engine = new WorkflowEngine(createReportPhaseConfig(), tmpDir, 'run audit', {
      projectCwd: tmpDir,
      provider: 'mock',
      reportDirName,
      structuredCaller: createReportPhaseStructuredCaller(),
    });

    // When
    const state = await engine.run();

    // Then
    expect(state.status).toBe('completed');
    expect(readFileSync(reportPath, 'utf-8')).toContain('Everything passed');

    const runAgentMock = vi.mocked(runAgent);
    expect(runAgentMock).toHaveBeenCalledTimes(2);

    const reportInstruction = runAgentMock.mock.calls[1]?.[1] as string;
    const reportOptions = runAgentMock.mock.calls[1]?.[2] as { sessionId?: string };
    expect(reportOptions.sessionId).toBeUndefined();
    expect(reportInstruction).toContain('Part audit finished');
    expect(state.personaSessions.get('["audit.part-1","mock"]')).toBe('part-session-1');
    expect(state.personaSessions.get('["testing-reviewer","mock"]')).toBe('report-session-1');
  });

  it('records every decomposition validation retry prompt and raw response', async () => {
    mockRunAgentWithPrompt(
      makeResponse({ persona: 'testing-reviewer', content: 'Part audit finished' }),
      makeResponse({ persona: 'testing-reviewer', content: '# Audit Report' }),
    );
    const caller: StructuredCaller = { ...createReportPhaseStructuredCaller(), decomposeTask: async (_instruction, _limit, options) => {
      for (const [attempt, content] of ['invalid decomposition', 'valid decomposition'].entries()) {
        options.onPromptResolved?.({ systemPrompt: 'leader', userInstruction: `decomposition attempt ${attempt + 1}` });
        options.onDispatch?.(options.permissionMode);
        options.onAgentResponse?.(makeResponse({ persona: 'leader', content }));
        if (attempt === 0) options.onValidationError?.(new Error('invalid decomposition'));
      }
      return { parts: [{ id: 'part-1', title: 'Audit flow', instruction: 'Inspect the workflow' }] };
    } };
    engine = new WorkflowEngine(createReportPhaseConfig(), tmpDir, 'run audit', {
      projectCwd: tmpDir, provider: 'mock', reportDirName: 'decomposition-log', structuredCaller: caller,
    });

    expect((await engine.run()).status).toBe('completed');
    const entries = executionEntriesFromReportPrompt().filter((entry) => entry.source === 'leader');
    expect(entries.filter((entry) => entry.kind === 'instruction')).toHaveLength(2);
    expect(entries.filter((entry) => entry.kind === 'attempt_result').map((entry) => [entry.status, entry.content, entry.error]))
      .toEqual([
        ['done', 'invalid decomposition', undefined],
        ['error', '', 'invalid decomposition'],
        ['done', 'valid decomposition', undefined],
      ]);
  });

  it.each(['provider', 'validation'] as const)('records a failed feedback attempt before completing the report (%s)', async (mode) => {
    mockRunAgentWithPrompt(
      makeResponse({ persona: 'testing-reviewer', content: 'Part audit finished' }),
      makeResponse({ persona: 'testing-reviewer', content: '# Audit Report' }),
    );
    const caller: StructuredCaller = { ...createReportPhaseStructuredCaller(), requestMoreParts: async (_instruction, _results, _ids, options) => {
      options.onPromptResolved?.({ systemPrompt: 'leader', userInstruction: 'feedback attempt' });
      options.onDispatch?.(options.permissionMode);
      if (mode === 'provider') options.onAgentError?.(new Error('feedback provider failure'));
      else {
        options.onAgentResponse?.(makeResponse({ persona: 'leader', content: 'invalid feedback' }));
        options.onValidationError?.(new Error('feedback validation failure'));
      }
      throw new Error(mode === 'provider' ? 'feedback provider failure' : 'feedback validation failure');
    } };
    engine = new WorkflowEngine(createReportPhaseConfig(), tmpDir, 'run audit', {
      projectCwd: tmpDir, provider: 'mock', reportDirName: 'feedback-log', structuredCaller: caller,
    });

    await engine.run();
    const entries = executionEntriesFromReportPrompt().filter((entry) => entry.source === 'leader');
    expect(entries.some((entry) => entry.kind === 'instruction'
      && (entry.prompt as { userInstruction: string }).userInstruction === 'feedback attempt')).toBe(true);
    expect(entries).toContainEqual(expect.objectContaining({
      kind: 'attempt_result', status: 'error', error: mode === 'provider'
        ? 'feedback provider failure' : 'feedback validation failure',
    }));
    if (mode === 'validation') {
      expect(entries).toContainEqual(expect.objectContaining({
        kind: 'attempt_result', status: 'done', content: 'invalid feedback',
      }));
    }
    expect(entries.some((entry) => entry.status === 'synthetic_fallback')).toBe(false);
  });

  it('preserves an empty native structured feedback response and masks its secret in Phase 2', async () => {
    mockRunAgentWithPrompt(
      makeResponse({ persona: 'testing-reviewer', content: 'Part audit finished' }),
      makeResponse({ persona: 'testing-reviewer', content: '# Audit Report' }),
    );
    const reasoning = 'token=synthetic-secret-123';
    const caller: StructuredCaller = { ...createReportPhaseStructuredCaller(), requestMoreParts: async (_instruction, _results, _ids, options) => {
      options.onPromptResolved?.({ systemPrompt: 'leader', userInstruction: 'native feedback attempt' });
      options.onDispatch?.(options.permissionMode);
      options.onAgentResponse?.(makeResponse({ persona: 'leader', content: '', structuredOutput: {
        done: true, reasoning, cancelPartIds: [], parts: [],
      } }));
      return { done: true, reasoning, cancelPartIds: [], parts: [] };
    } };
    engine = new WorkflowEngine(createReportPhaseConfig(), tmpDir, 'run audit', {
      projectCwd: tmpDir, provider: 'mock', reportDirName: 'native-feedback-log', structuredCaller: caller,
    });

    expect((await engine.run()).status).toBe('completed');
    const entries = executionEntriesFromReportPrompt().filter((entry) => entry.source === 'leader');
    const feedback = entries.find((entry) => entry.kind === 'attempt_result' && entry.content === '');
    expect(feedback).toMatchObject({ status: 'done', structuredOutput: {
      done: true, reasoning: 'token=[REDACTED]', cancelPartIds: [], parts: [],
    } });
    const reportPrompt = vi.mocked(runAgent).mock.calls.find(([, , options]) => options?.executionPhase === 2)?.[1];
    expect(reportPrompt).not.toContain('synthetic-secret-123');
  });

  it('should record team_leader part and report attempts across retry and fallback providers', async () => {
    // Given
    const reportDirName = 'test-report-dir';
    const reportPath = join(tmpDir, '.takt', 'runs', reportDirName, 'reports', '02-e2e-audit.md');
    const partUsage = {
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
      usageMissing: false as const,
    };
    const firstReportUsage = {
      inputTokens: 13,
      outputTokens: 1,
      totalTokens: 14,
      usageMissing: false as const,
    };
    const retryReportUsage = {
      inputTokens: 17,
      outputTokens: 1,
      totalTokens: 18,
      usageMissing: false as const,
    };
    const fallbackReportUsage = {
      inputTokens: 19,
      outputTokens: 5,
      totalTokens: 24,
      usageMissing: false as const,
    };
    mockRunAgentWithPrompt(
      {
        persona: 'testing-reviewer',
        status: 'done',
        content: 'Part audit finished',
        timestamp: new Date('2026-04-22T01:55:00Z'),
        sessionId: 'part-session-1',
        providerUsage: partUsage,
      },
      {
        persona: 'testing-reviewer',
        status: 'done',
        content: '   ',
        timestamp: new Date('2026-04-22T01:55:01Z'),
        sessionId: 'leader-session',
        providerUsage: firstReportUsage,
      },
      {
        persona: 'testing-reviewer',
        status: 'done',
        content: '   ',
        timestamp: new Date('2026-04-22T01:55:02Z'),
        sessionId: 'report-retry-session',
        providerUsage: retryReportUsage,
      },
      {
        persona: 'testing-reviewer',
        status: 'done',
        content: '# E2E Audit Report\nRecovered with fallback',
        timestamp: new Date('2026-04-22T01:55:03Z'),
        sessionId: 'report-fallback-session',
        providerUsage: fallbackReportUsage,
      },
    );
    const delegatedUsage = vi.fn<(
      context: DelegatedAgentUsageContext,
      result: DelegatedAgentUsageResult,
    ) => void>();
    engine = new WorkflowEngine(createReportPhaseConfig(), tmpDir, 'run audit', {
      projectCwd: tmpDir,
      provider: 'opencode',
      model: 'opencode/qwen3-coder-next',
      reportFallbackProvider: {
        provider: 'mock',
        model: 'mock/fallback',
      },
      reportDirName,
      structuredCaller: createReportPhaseStructuredCaller(),
      initialSessions: {
        '["testing-reviewer","opencode","opencode/qwen3-coder-next"]': 'leader-session',
      },
      onDelegatedAgentUsage: delegatedUsage,
    });

    // When
    const state = await engine.run();

    // Then
    expect(state.status).toBe('completed');
    expect(readFileSync(reportPath, 'utf-8')).toContain('Recovered with fallback');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(4);
    expect(delegatedUsage.mock.calls
      .filter(([, result]) => result.usage !== undefined)
      .map(([context, result]) => ({ context, result }))).toEqual([
      {
        context: {
          step: 'audit.part-1',
          stepType: 'team_leader',
          provider: 'opencode',
          providerModel: 'opencode/qwen3-coder-next',
        },
        result: { success: true, usage: partUsage },
      },
      {
        context: {
          step: 'audit',
          stepType: 'team_leader',
          provider: 'opencode',
          providerModel: 'opencode/qwen3-coder-next',
        },
        result: { success: false, usage: firstReportUsage },
      },
      {
        context: {
          step: 'audit',
          stepType: 'team_leader',
          provider: 'opencode',
          providerModel: 'opencode/qwen3-coder-next',
        },
        result: { success: false, usage: retryReportUsage },
      },
      {
        context: {
          step: 'audit',
          stepType: 'team_leader',
          provider: 'mock',
          providerModel: 'mock/fallback',
        },
        result: { success: true, usage: fallbackReportUsage },
      },
    ]);
  });

});
