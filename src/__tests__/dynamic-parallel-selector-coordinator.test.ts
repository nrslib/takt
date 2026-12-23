import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  NormalAgentWorkflowStep,
  DynamicParallelSubSteps,
  WorkflowState,
  WorkflowStep,
} from '../core/models/types.js';
import {
  DynamicParallelSelectorCoordinator,
  type DynamicParallelSelectorCoordinatorDeps,
} from '../core/workflow/dynamic-parallel/selector-coordinator.js';
import { DynamicParallelSelectionStore } from '../core/workflow/dynamic-parallel/selection-store.js';
import { assertStrictStructuredOutputSchema } from '../core/workflow/engine/structured-output-schema-validator.js';
import type { WorkflowEngineOptions } from '../core/workflow/types.js';
import { makeStep } from './engine-test-helpers.js';
import { SelectorInputReader } from '../core/workflow/dynamic-parallel/selector-input-reader.js';
import { buildDynamicSelectorInstruction } from '../core/workflow/dynamic-parallel/selector-input.js';
import { withProviderCredentialRedaction } from '../infra/provider-credential-redaction.js';
import { DebugLogger } from '../shared/utils/debug.js';

vi.mock('../agents/structured-caller/transport.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/structured-caller/transport.js')>();
  return {
    ...actual,
    executeStructuredAgent: vi.fn(),
  };
});

vi.mock('../core/workflow/instruction/report-reference.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/workflow/instruction/report-reference.js')>();
  return {
    ...actual,
    resolveReportReferencePath: vi.fn((reportDirectory: string, reference: string) => (
      reference === 'review-resolution.md'
        ? { path: `${reportDirectory}/review-resolution.md`, scope: 'step' as const }
        : undefined
    )),
  };
});

vi.mock('../agents/agent-usecases.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/agent-usecases.js')>()),
  executeAgent: vi.fn(),
}));

import { executeStructuredAgent, type StructuredAgentResponse } from '../agents/structured-caller/transport.js';
import { executeAgent } from '../agents/agent-usecases.js';
import { normalizeClaudeTerminalResponse } from '../infra/claude-terminal/response-normalizer.js';

const mockedExecuteAgent = vi.mocked(executeStructuredAgent);

it.each([true, false])('uses original candidate ids for parallel participation (registered=%s)', async (registered) => {
  const secret = registered ? 'frontend' : 'fixture-unknown-id';
  const debug = vi.spyOn(DebugLogger.prototype, 'writeLog').mockImplementation(() => {});
  try {
    const transport = await vi.importActual<typeof import('../agents/structured-caller/transport.js')>('../agents/structured-caller/transport.js');
    mockedExecuteAgent.mockImplementationOnce(transport.executeStructuredAgent);
    vi.mocked(executeAgent).mockImplementationOnce(() => withProviderCredentialRedaction([secret], {}, async () => ({
      persona: 'selector', status: 'done', timestamp: new Date(), content: '',
      structuredOutput: { selected_ids: [secret], rationale: `Selected ${secret}` },
    })));
    const deps = dependencies();
    const run = new DynamicParallelSelectorCoordinator(deps)
      .selectParticipants(dynamicParallelStep(), workflowState(), 'review changes');
    if (registered) {
      expect((await run).some((step) => step.name === secret)).toBe(true);
      expect(JSON.stringify(debug.mock.calls).includes('Dynamic parallel selection resolved')).toBe(true);
    } else {
      const message = await run.then(() => '', (error: Error) => error.message);
      expect(message).toContain('invalid structured output');
      expect(message.includes(secret)).toBe(false);
      expect(deps.commitSelection).not.toHaveBeenCalled();
    }
    expect(JSON.stringify(debug.mock.calls).includes(secret)).toBe(false);
  } finally {
    debug.mockRestore();
  }
});

function dynamicParallelStep(selection: unknown = { mode: 'replace' }): WorkflowStep {
  const participant = (name: string): NormalAgentWorkflowStep => ({ name, personaDisplayName: name, instruction: 'review' });
  return makeStep('reviewers', {
    parallel: {
      kind: 'dynamic',
      fixed: [participant('architecture')],
      pool: [
        { ...participant('frontend'), description: 'frontend review' },
        { ...participant('backend'), description: 'backend review' },
      ],
      selection: selection as DynamicParallelSubSteps['selection'],
    },
  });
}

function workflowState(): WorkflowState {
  return {
    workflowName: 'test-workflow',
    currentStep: 'reviewers',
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

function dependencies(
  selectorProvider: WorkflowEngineOptions['selectorProvider'] = {
    provider: 'mock',
    model: undefined,
    providerOptions: {},
  },
): DynamicParallelSelectorCoordinatorDeps {
  const engineOptions: WorkflowEngineOptions = {
    projectCwd: '/project',
    workflowBundleResourceRoot: '/project/.takt/runs/bundle/resources',
    selectorProvider,
  };
  const inputReader = new SelectorInputReader({ run: vi.fn() });
  vi.spyOn(inputReader, 'readInputs').mockImplementation(async (reportDirectory, reportNames) => ({
    reportDirectory, reportNames, changedPaths: ['src/changed.ts'],
  }));
  return {
    engineOptions,
    failureDir: '/project/.takt/runs/run/failures',
    selectionStore: new DynamicParallelSelectionStore(new Map()),
    getCwd: () => '/project',
    getReportDirectory: () => '.takt/reports',
    getReportsRootDirectory: () => '.takt/reports',
    getReportNames: () => [],
    getWorkflowReference: () => 'test-workflow',
    workflowCallPath: [],
    commitSelection: vi.fn().mockResolvedValue(undefined),
    inputReader,
  };
}

describe('buildDynamicSelectorInstruction', () => {
  it('should render reviewer roles and optional selection hints for a mixed pool', () => {
    const instruction = buildDynamicSelectorInstruction({
      task: 'review changes',
      reportDirectory: '.takt/reports',
      reportNames: [],
      changedPaths: [],
      pool: [
        {
          name: 'backend',
          personaDisplayName: 'backend',
          instruction: 'review',
          description: 'API とドメインロジックをレビューする',
        },
        {
          name: 'security',
          personaDisplayName: 'security',
          instruction: 'review',
          description: '秘密情報と権限にかかわる変更をレビューする',
          selectionHint: '認証・権限にかかわる変更がある場合に選ぶ',
        },
      ],
      selection: { mode: 'replace' },
    });

    expect(instruction.split('\n').slice(0, 3)).toEqual([
      'Select the pool reviewer IDs that are required for this task.',
      'Return only the requested structured output.',
      'Each candidate line states what the reviewer does. When a candidate has a "Selection hint", follow it to decide whether to select that candidate; otherwise decide from what the reviewer does.',
    ]);
    expect(instruction.split('Candidates:\n')[1]).toBe([
      '- backend: API とドメインロジックをレビューする',
      '- security: 秘密情報と権限にかかわる変更をレビューする',
      '  Selection hint: 認証・権限にかかわる変更がある場合に選ぶ',
    ].join('\n'));
  });
});

describe('DynamicParallelSelectorCoordinator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should redact secrets from selection hints when the selector echoes them in an error', async () => {
    mockedExecuteAgent.mockRejectedValueOnce(new Error('selector failed: hint-secret'));
    const coordinator = new DynamicParallelSelectorCoordinator(dependencies());
    const step = makeStep('reviewers', {
      parallel: {
        kind: 'dynamic',
        fixed: [],
        pool: [{
          name: 'security',
          personaDisplayName: 'security',
          instruction: 'review',
          description: 'security review',
          selectionHint: 'Inspect token=hint-secret when reviewing authentication changes.',
        }],
        selection: { mode: 'replace' },
      },
    });

    await expect(coordinator.selectParticipants(step, workflowState(), 'review changes'))
      .rejects.toThrow('selector failed: [REDACTED]');
  });

  it('should send a provider-compatible schema and validate the returned selection', async () => {
    const response: StructuredAgentResponse<Record<string, unknown>> = {
      persona: 'selector',
      status: 'done',
      content: '',
      timestamp: new Date(),
      structuredOutput: { selected_ids: ['frontend'], rationale: 'frontend is relevant' },
    };
    mockedExecuteAgent.mockResolvedValueOnce(response);
    const deps = dependencies();
    const coordinator = new DynamicParallelSelectorCoordinator(deps);

    const participants = await coordinator.selectParticipants(
      dynamicParallelStep(),
      workflowState(),
      'review frontend changes',
    );

    expect(deps.inputReader?.readInputs).toHaveBeenCalledWith(
      '.takt/reports',
      [],
      '/project',
      undefined,
    );
    const outputSchema = mockedExecuteAgent.mock.calls[0]?.[1];
    if (outputSchema === undefined) throw new Error('Selector output schema was not sent');
    expect(() => assertStrictStructuredOutputSchema(outputSchema)).not.toThrow();
    expect(outputSchema).not.toHaveProperty('properties.selected_ids.uniqueItems');
    expect(participants.map(({ name }) => name)).toEqual(['architecture', 'frontend']);
    expect(deps.commitSelection).toHaveBeenCalledOnce();
  });

  it('passes configured selector reports to the input reader', async () => {
    mockedExecuteAgent.mockResolvedValueOnce({
      persona: 'selector',
      status: 'done',
      content: '',
      timestamp: new Date(),
      structuredOutput: { selected_ids: ['frontend'], rationale: 'frontend is relevant' },
    });
    const reportDirectory = '/project/.takt/reports';
    const reportPath = `${reportDirectory}/review-resolution.md`;
    const deps = {
      ...dependencies(),
      getReportDirectory: () => reportDirectory,
      getReportsRootDirectory: () => reportDirectory,
    };
    const coordinator = new DynamicParallelSelectorCoordinator(deps);

    await coordinator.selectParticipants(
      dynamicParallelStep({
        mode: 'replace',
        reports: ['review-resolution.md', 'missing-report.md'],
      }),
      workflowState(),
      'review frontend changes',
    );

    expect(deps.inputReader?.readInputs).toHaveBeenCalledWith(
      reportDirectory,
      [reportPath],
      '/project',
      undefined,
    );
  });

  it('passes selector runtime options without changing participant selection', async () => {
    mockedExecuteAgent.mockResolvedValueOnce({
      persona: 'selector',
      status: 'done',
      content: '',
      timestamp: new Date(),
      structuredOutput: { selected_ids: ['frontend'], rationale: 'frontend changes are present' },
    });
    const onActivity = vi.fn();
    const baseDeps = dependencies();
    const deps = { ...baseDeps, onActivity, engineOptions: { ...baseDeps.engineOptions } };
    const coordinator = new DynamicParallelSelectorCoordinator(deps);
    const step = dynamicParallelStep({
      mode: 'replace',
      selector: {
        persona: 'reviewer-selector',
        personaPath: '/project/.takt/facets/personas/reviewer-selector.md',
        instruction: 'Select reviewers from the changed paths and prior reports.',
      },
    });

    const participants = await coordinator.selectParticipants(
      step,
      workflowState(),
      'review frontend changes',
    );

    const [, outputSchema, options] = mockedExecuteAgent.mock.calls[0] ?? [];
    expect(outputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['selected_ids', 'rationale'],
      properties: {
        selected_ids: {
          type: 'array',
          items: { type: 'string', enum: ['frontend', 'backend'] },
        },
        rationale: { type: 'string' },
      },
    });
    expect(options).toEqual(expect.objectContaining({
      persona: 'reviewer-selector',
      personaPath: '/project/.takt/facets/personas/reviewer-selector.md',
      workflowBundleResourceRoot: '/project/.takt/runs/bundle/resources',
      onActivity,
      allowedTools: ['Read', 'Glob', 'Grep'],
      resolution: expect.objectContaining({ permissionMode: 'readonly' }),
    }));
    expect(participants.map(({ name }) => name)).toEqual(['architecture', 'frontend']);
  });

  it('preserves an explicitly configured selector permission mode', async () => {
    mockedExecuteAgent.mockResolvedValueOnce({
      persona: 'selector',
      status: 'done',
      content: '',
      timestamp: new Date(),
      structuredOutput: { selected_ids: ['frontend'], rationale: 'explicit policy applies' },
    });
    const coordinator = new DynamicParallelSelectorCoordinator(dependencies({
      provider: 'deepseek-harness',
      model: 'deepseek-v4-flash',
      providerOptions: {},
      permissionMode: 'full',
    }));

    await coordinator.selectParticipants(dynamicParallelStep(), workflowState(), 'review changes');

    const options = mockedExecuteAgent.mock.calls[0]?.[2];
    expect(options?.resolution).toEqual(expect.objectContaining({
      permissionMode: 'full',
      permissionModeSource: 'explicit',
    }));
  });

  it('names the returned and allowed ids when the selector selects an id outside the pool', async () => {
    const transport = await vi.importActual<typeof import('../agents/structured-caller/transport.js')>(
      '../agents/structured-caller/transport.js',
    );
    mockedExecuteAgent.mockImplementationOnce(transport.executeStructuredAgent);
    vi.mocked(executeAgent).mockResolvedValueOnce({
      persona: 'selector',
      status: 'done',
      content: '',
      timestamp: new Date(),
      structuredOutput: { selected_ids: ['security'], rationale: 'x' },
    });
    const coordinator = new DynamicParallelSelectorCoordinator(dependencies());

    const failure = await coordinator
      .selectParticipants(dynamicParallelStep(), workflowState(), 'review changes')
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const reason = (failure as Error).message;
    expect(reason).toContain('Dynamic parallel selector for "reviewers"');
    expect(reason).toContain('returned selected_ids: ["security"]');
    expect(reason).toContain('allowed candidate ids: ["frontend","backend"]');
  });

  it('names the returned and allowed ids when Claude Terminal rejects an id outside the pool against the schema', async () => {
    const transport = await vi.importActual<typeof import('../agents/structured-caller/transport.js')>(
      '../agents/structured-caller/transport.js',
    );
    mockedExecuteAgent.mockImplementationOnce(transport.executeStructuredAgent);
    vi.mocked(executeAgent).mockImplementationOnce(async (_persona, _instruction, options) => normalizeClaudeTerminalResponse({
      agentName: 'selector',
      sessionId: 'terminal-session',
      assistantText: '{"selected_ids":["security"],"rationale":"x"}',
      lastAssistantText: '{"selected_ids":["security"],"rationale":"x"}',
      outputSchema: options.outputSchema,
    }));
    const coordinator = new DynamicParallelSelectorCoordinator(dependencies({
      provider: 'claude-terminal',
      model: undefined,
      providerOptions: {},
    }));

    const failure = await coordinator
      .selectParticipants(dynamicParallelStep(), workflowState(), 'review changes')
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const reason = (failure as Error).message;
    expect(reason).toContain('Dynamic parallel selector for "reviewers"');
    expect(reason).toContain('returned selected_ids: ["security"]');
    expect(reason).toContain('allowed candidate ids: ["frontend","backend"]');
  });

  it('should run the selector when run-local state has no resume selection', async () => {
    const response: StructuredAgentResponse<Record<string, unknown>> = {
      persona: 'selector',
      status: 'done',
      content: '',
      timestamp: new Date(),
      structuredOutput: { selected_ids: ['backend'], rationale: 'backend is relevant' },
    };
    mockedExecuteAgent.mockResolvedValueOnce(response);
    const deps = dependencies();
    const coordinator = new DynamicParallelSelectorCoordinator(deps);

    const participants = await coordinator.selectParticipants(
      dynamicParallelStep(),
      workflowState(),
      'review backend changes',
    );

    expect(mockedExecuteAgent).toHaveBeenCalledOnce();
    expect(participants.map(({ name }) => name)).toEqual(['architecture', 'backend']);
  });
});
