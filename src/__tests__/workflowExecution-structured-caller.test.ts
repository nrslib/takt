import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as childProcess from 'node:child_process';
import * as gitEnvironment from '../infra/task/git-environment.js';
import type { AutoRoutingConfig, WorkflowCallStep, WorkflowConfig } from '../core/models/index.js';
import type { ProviderType } from '../shared/types/provider.js';
import { resolveWorkflowConfigValues } from '../infra/config/index.js';
import {
  ProviderNeutralStructuredCaller,
  type StructuredCaller,
} from '../agents/structured-caller.js';
import { buildWorkflowResumePointEntry, getWorkflowReference } from '../core/workflow/workflow-reference.js';
import { getWorkflowResumeFrameKind } from '../core/workflow/step-kind.js';
import { normalizeRule } from '../infra/config/loaders/workflowRuleNormalizer.js';
import type { SystemStepServicesFactory } from '../core/workflow/system/system-step-services.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
}));

const {
  MockWorkflowEngine,
  disabledObservability,
  mockEnsureCurrentTmpDirExists,
  mockGetProvider,
  mockRunAgent,
  mockResolveConfigValueWithSource,
  mockCloseOpenCodeServersForExternalDirectories,
} = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter: EE } = require('node:events') as typeof import('node:events');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir: getTmpdir } = require('node:os') as typeof import('node:os');

  class MockWorkflowEngine extends EE {
    static lastInstance: MockWorkflowEngine;
    static nextRunImpl: ((instance: MockWorkflowEngine) => Promise<{ status: string; iteration: number }>) | undefined;
    static nextOpenCodeExternalDirectories: readonly string[] | undefined;
    readonly receivedOptions: Record<string, unknown>;
    readonly receivedConfig: WorkflowConfig;
    openCodeExternalDirectories: readonly string[] = [];
    currentResumePoint: unknown;

    constructor(config: WorkflowConfig, _cwd: string, _task: string, options: Record<string, unknown>) {
      super();
      this.receivedConfig = config;
      this.receivedOptions = options;
      this.openCodeExternalDirectories = MockWorkflowEngine.nextOpenCodeExternalDirectories ?? [];
      MockWorkflowEngine.nextOpenCodeExternalDirectories = undefined;
      MockWorkflowEngine.lastInstance = this;
      this.currentResumePoint = undefined;
    }

    abort(): void {}

    getResumePoint(): unknown {
      return this.currentResumePoint;
    }

    async run(): Promise<{ status: string; iteration: number }> {
      if (MockWorkflowEngine.nextRunImpl) {
        const runImpl = MockWorkflowEngine.nextRunImpl;
        MockWorkflowEngine.nextRunImpl = undefined;
        return await runImpl(this);
      }
      const step = this.receivedConfig.steps[0];
      if (step) {
        this.emit('step:start', step, 1, step.instruction, { provider: 'cursor', model: undefined },
          this.receivedConfig.name, step.name, 1,
          [buildWorkflowResumePointEntry(this.receivedConfig, step.name, getWorkflowResumeFrameKind(step), 1, undefined,
            step.kind === 'workflow_call' ? 1 : undefined)]);
        this.emit('step:complete', step, {
          persona: step.personaDisplayName,
          status: 'done',
          content: 'ok',
          timestamp: new Date('2026-04-01T00:00:00.000Z'),
        }, step.instruction, step.name,
        [buildWorkflowResumePointEntry(this.receivedConfig, step.name, getWorkflowResumeFrameKind(step), 1, undefined,
          step.kind === 'workflow_call' ? 1 : undefined)]);
      }
      this.emit('workflow:complete', { status: 'completed', iteration: 1 });
      return { status: 'completed', iteration: 1 };
    }
  }

  return {
    MockWorkflowEngine,
    disabledObservability: {
      enabled: false,
      monitor: false,
      sessionLogExporter: false,
      usageEventsPhase: false,
    },
    mockEnsureCurrentTmpDirExists: vi.fn(() => getTmpdir()),
    mockGetProvider: vi.fn(),
    mockRunAgent: vi.fn(),
    mockResolveConfigValueWithSource: vi.fn(),
    mockCloseOpenCodeServersForExternalDirectories: vi.fn().mockResolvedValue(undefined),
  };
});

function resolvedWorkflowConfigValues(
  provider: ProviderType,
  autoRouting: AutoRoutingConfig | undefined,
): ReturnType<typeof resolveWorkflowConfigValues> {
  return {
    notificationSound: true,
    notificationSoundEvents: {},
    provider,
    runtime: undefined,
    preventSleep: false,
    model: undefined,
    logging: undefined,
    analytics: undefined,
    language: 'en',
    minimalOutput: false,
    concurrency: 1,
    taskPollIntervalMs: 500,
    interactivePreviewSteps: 3,
    syncProjectLocalTaktOnRetry: false,
    autoRequeueMaxAttempts: 0,
    ignoreExceed: false,
    autoFetch: false,
    observability: disabledObservability,
    autoRouting,
  };
}

function mockResolvedWorkflowConfigValues(values: unknown): void {
  vi.mocked(resolveWorkflowConfigValues).mockReturnValue(
    values as ReturnType<typeof resolveWorkflowConfigValues>,
  );
}

function setFirstAgentStepProvider(config: WorkflowConfig, provider: ProviderType): void {
  const step = config.steps[0];
  if (step === undefined || (step.kind !== undefined && step.kind !== 'agent')) {
    throw new Error('Expected the first workflow step to be an agent step.');
  }
  config.steps[0] = { ...step, provider };
}

vi.mock('../core/workflow/index.js', async () => {
  const errorModule = await import('../core/workflow/ask-user-question-error.js');
  return {
    WorkflowEngine: MockWorkflowEngine,
    createDenyAskUserQuestionHandler: errorModule.createDenyAskUserQuestionHandler,
  };
});

vi.mock('../features/tasks/execute/workflowRunLifecycle.js', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../features/tasks/execute/workflowRunLifecycle.js')
  >();
  const { createWorkflowRunLifecycleCompositionTestDouble } = await import(
    './helpers/run-lifecycle.js'
  );
  return {
    ...actual,
    createWorkflowRunLifecycle: (
      input: Parameters<typeof actual.createWorkflowRunLifecycle>[0],
    ) => createWorkflowRunLifecycleCompositionTestDouble(
      actual.createWorkflowRunLifecycle,
      input,
      {
        sessionId: 'test-session-id',
        startedAt: '2026-04-01T00:00:00.000Z',
        projectTerminalArtifacts: false,
      },
    ),
  };
});

vi.mock('../infra/providers/index.js', () => ({
  getProvider: mockGetProvider,
}));

vi.mock('../agents/runner.js', () => ({
  runAgent: mockRunAgent,
}));

vi.mock('../infra/claude/query-manager.js', () => ({
  interruptAllQueries: vi.fn(),
}));

vi.mock('../infra/opencode/server-pool.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../infra/opencode/server-pool.js')>()),
  closeOpenCodeServersForExternalDirectories: mockCloseOpenCodeServersForExternalDirectories,
}));

vi.mock('../infra/config/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadPersonaSessions: vi.fn().mockReturnValue({}),
  updatePersonaSession: vi.fn(),
  loadWorktreeSessions: vi.fn().mockReturnValue({}),
  updateWorktreeSession: vi.fn(),
  resolveWorkflowConfigValues: vi.fn().mockReturnValue({
    notificationSound: true,
    notificationSoundEvents: {},
    provider: 'cursor',
    runtime: undefined,
    preventSleep: false,
    model: undefined,
    logging: undefined,
    analytics: undefined,
    observability: disabledObservability,
  }),
  ensureDir: vi.fn(),
  writeFileAtomic: vi.fn(),
}));

vi.mock('../infra/config/resolveConfigValue.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveConfigValueWithSource: mockResolveConfigValueWithSource,
}));

vi.mock('../shared/context.js', () => ({
  isQuietMode: vi.fn().mockReturnValue(true),
}));

vi.mock('../shared/ui/index.js', () => ({
  header: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
  status: vi.fn(),
  blankLine: vi.fn(),
  StreamDisplay: vi.fn().mockImplementation(function () {
    return {
      createHandler: vi.fn().mockReturnValue(vi.fn()),
      flush: vi.fn(),
    };
  }),
}));

vi.mock('../infra/fs/index.js', () => ({
  generateSessionId: vi.fn().mockReturnValue('test-session-id'),
  createSessionLog: vi.fn().mockImplementation((
    task,
    projectDir,
    workflowName,
    options,
  ) => ({
    task,
    projectDir,
    workflowName,
    startTime: options.startTime,
    iterations: 0,
    status: 'running',
    history: [],
  })),
  finalizeSessionLog: vi.fn().mockImplementation((log, status) => ({
    ...log,
    status,
    endTime: new Date().toISOString(),
  })),
  initNdjsonLog: vi.fn((
    sessionId: string,
    _task: string,
    _workflowName: string,
    options: { logsDir: string },
  ) => join(options.logsDir, `${sessionId}.jsonl`)),
  appendNdjsonLine: vi.fn(),
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: vi.fn().mockReturnValue({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  preventSleep: vi.fn(),
  isDebugEnabled: vi.fn().mockReturnValue(false),
  generateReportDir: vi.fn().mockReturnValue('test-report-dir'),
  ensureCurrentTmpDirExists: mockEnsureCurrentTmpDirExists,
  isValidReportDirName: vi.fn().mockReturnValue(true),
  playWarningSound: vi.fn(),
}));

vi.mock('../core/logging/providerEventLogger.js', () => ({
  createProviderEventLogger: vi.fn().mockReturnValue({
    filepath: '/tmp/provider-events.jsonl',
    logEvent: vi.fn(),
    flush: vi.fn(),
  }),
  isProviderEventsEnabled: vi.fn().mockReturnValue(false),
}));

vi.mock('../core/logging/usageEventLogger.js', () => ({
  createUsageEventLogger: vi.fn().mockReturnValue({
    filepath: '/tmp/usage-events.jsonl',
    logUsageFor: vi.fn(),
  }),
  isUsageEventsEnabled: vi.fn().mockReturnValue(false),
}));

vi.mock('../shared/i18n/index.js', () => ({
  getLabel: vi.fn().mockImplementation((key: string) => key),
}));

import { executeWorkflow } from '../features/tasks/execute/workflowExecution.js';
import { loadWorkflowByIdentifier } from '../infra/config/loaders/workflowLoader.js';
import { invalidateAllResolvedConfigCache } from '../infra/config/resolutionCache.js';
import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';

function makeConfig(): WorkflowConfig {
  return {
    name: 'test-workflow',
    maxSteps: 5,
    initialStep: 'implement',
    steps: [
      {
        name: 'implement',
        persona: '../agents/coder.md',
        personaDisplayName: 'coder',
        instruction: 'Implement task',
        passPreviousResponse: true,
        rules: [normalizeRule({ condition: 'done', next: 'COMPLETE' })],
      },
    ],
  };
}

function writeWorkflow(baseDir: string, relativePath: string, content: string): void {
  const filePath = join(baseDir, relativePath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf-8');
}

function writeResumeChildWorkflow(projectCwd: string): void {
  writeWorkflow(projectCwd, '.takt/workflows/resume-child.yaml', `name: resume-child
subworkflow:
  callable: true
initial_step: review
max_steps: 1
steps:
  - name: review
    persona: reviewer
    instruction: Review
    rules:
      - condition: done
        next: COMPLETE
`);
}

function expectStructuredCallerShape(value: unknown): void {
  expect(value).toEqual(
    expect.objectContaining({
      judgeStatus: expect.any(Function),
      evaluateCondition: expect.any(Function),
      decomposeTask: expect.any(Function),
      requestMoreParts: expect.any(Function),
    }),
  );
}

function getInjectedStructuredCaller(): StructuredCaller {
  const structuredCaller = MockWorkflowEngine.lastInstance.receivedOptions.structuredCaller;
  expectStructuredCallerShape(structuredCaller);
  return structuredCaller as StructuredCaller;
}

function mockResolvedProviderModel(provider: ProviderType, model: string | undefined): void {
  mockResolveConfigValueWithSource.mockImplementation((_cwd, key) => key === 'provider'
    ? { value: provider, source: 'global' }
    : model === undefined
      ? { value: undefined, source: 'default' }
      : { value: model, source: 'global', modelProvider: provider });
}

describe('executeWorkflow structuredCaller injection', () => {
  const originalTaktConfigDir = process.env.TAKT_CONFIG_DIR;
  let cleanupDirs: string[];
  let projectCwd: string;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetProvider.mockReturnValue({ supportsStructuredOutput: false });
    mockResolvedProviderModel('cursor', undefined);
    MockWorkflowEngine.nextRunImpl = undefined;
    MockWorkflowEngine.nextOpenCodeExternalDirectories = undefined;
    cleanupDirs = [];
    projectCwd = mkdtempSync(join(tmpdir(), 'takt-structured-caller-project-'));
    cleanupDirs.push(projectCwd);
    process.env.TAKT_CONFIG_DIR = join(projectCwd, 'global-config');
  });

  afterEach(() => {
    if (originalTaktConfigDir === undefined) {
      delete process.env.TAKT_CONFIG_DIR;
    } else {
      process.env.TAKT_CONFIG_DIR = originalTaktConfigDir;
    }
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();
    for (const dir of cleanupDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('global provider が cursor のとき prompt-based judge へ委譲できること', async () => {
    mockGetProvider.mockReturnValue({ supportsStructuredOutput: false });
    mockResolvedWorkflowConfigValues({
      notificationSound: true,
      notificationSoundEvents: {},
      provider: 'cursor',
      runtime: undefined,
      preventSleep: false,
      model: undefined,
      logging: undefined,
      analytics: undefined,
      observability: disabledObservability,
    });
    mockResolvedProviderModel('cursor', undefined);
    await executeWorkflow(makeConfig(), 'task', projectCwd, {
      projectCwd,
    });

    mockGetProvider.mockReturnValue({ supportsStructuredOutput: false });
    mockRunAgent.mockResolvedValue({
      persona: 'default',
      status: 'done',
      content: '[JUDGE:1]',
      timestamp: new Date('2026-04-01T00:00:00.000Z'),
    });

    const structuredCaller = getInjectedStructuredCaller();
    expect(structuredCaller).toBeInstanceOf(ProviderNeutralStructuredCaller);
    const result = await structuredCaller.evaluateCondition(
      'agent output',
      [{ index: 5, text: 'approved' }],
      { cwd: projectCwd, provider: MockWorkflowEngine.lastInstance.receivedOptions.provider as 'cursor' },
    );

    expect(result).toBe(5);
    expect(mockGetProvider).toHaveBeenCalledWith('cursor');
    expect(MockWorkflowEngine.lastInstance.receivedOptions.callAiJudge).toBeUndefined();
    expect(MockWorkflowEngine.lastInstance.receivedOptions.provider).toBe('cursor');
    expect(MockWorkflowEngine.lastInstance.receivedOptions.model).toBeUndefined();
    const [, , runOptions] = mockRunAgent.mock.calls[0] ?? [];
    expect(runOptions).toEqual(expect.objectContaining({
      cwd: projectCwd,
      resolvedExecution: expect.objectContaining({ provider: 'cursor' }),
    }));
    expect(runOptions).not.toHaveProperty('outputSchema');
  });

  it('外部にある run context の OpenCode server を run 完了時に閉じる', async () => {
    const runPathsDirectory = mkdtempSync(join(tmpdir(), 'takt-structured-caller-runs-'));
    cleanupDirs.push(runPathsDirectory);
    const contextDirectory = join(runPathsDirectory, 'external-context-run', 'context');
    mkdirSync(contextDirectory, { recursive: true });
    const resolvedContextDirectory = realpathSync(contextDirectory);
    MockWorkflowEngine.nextOpenCodeExternalDirectories = [resolvedContextDirectory];
    MockWorkflowEngine.nextRunImpl = async (instance) => {
      const result = await instance.run();
      rmSync(contextDirectory, { recursive: true, force: true });
      return result;
    };

    await executeWorkflow(makeConfig(), 'task', projectCwd, {
      projectCwd,
      reportDirName: 'external-context-run',
      runPathsDirectory,
    });

    expect(mockCloseOpenCodeServersForExternalDirectories).toHaveBeenCalledWith([
      resolvedContextDirectory,
    ]);
  });

  it('PR実行APIが同じPRとcloneのcontextおよび方式をengineへ渡す', async () => {
    const { runWorkflowExecution } = await import('../features/tasks/execute/workflowExecutionApi.js');
    const cloneCwd = join(projectCwd, 'clone');
    mkdirSync(cloneCwd);
    writeWorkflow(projectCwd, '.takt/workflows/merge-context-test.yaml', `name: merge-context-test
initial_step: check
steps:
  - name: check
    mode: system
    rules:
      - condition: when(true)
        next: COMPLETE
`);
    const prExecutionContext = { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main',
      headSha: 'a'.repeat(40), headRepositoryUrl: '/fork', headRepositoryPushUrls: ['/fork'] };
    const prGitOperations = { fetch: vi.fn().mockResolvedValue(undefined), push: vi.fn().mockResolvedValue(undefined) };
    await runWorkflowExecution({
      task: 'Review PR 123', cwd: cloneCwd, projectCwd,
      workflowIdentifier: 'merge-context-test', prExecutionContext, mergeMethod: 'rebase', prGitOperations,
      runPathsDirectory: join(projectCwd, '.takt', 'runs'), skipWorktreeRuntimeProtection: true,
    });
    expect(MockWorkflowEngine.lastInstance.receivedOptions).toMatchObject({
      projectCwd, prExecutionContext, mergeMethod: 'rebase',
      runPathsDirectory: join(projectCwd, '.takt', 'runs'),
    });
    const received = MockWorkflowEngine.lastInstance.receivedOptions;
    const git = vi.spyOn(childProcess, 'execFileSync').mockReturnValue('feature/pr');
    const environment = vi.spyOn(gitEnvironment, 'buildSafeGitEnvironment').mockResolvedValue({});
    const services = (received.systemStepServicesFactory as SystemStepServicesFactory)({
      stepName: 'check',
      cwd: cloneCwd, projectCwd, task: 'Review PR 123', prExecutionContext: received.prExecutionContext as typeof prExecutionContext,
      prGitOperations: received.prGitOperations as typeof prGitOperations,
    });
    try {
      const result = await Reflect.apply(services.executeEffect, services, [
        { type: 'sync_with_root', pr: 123 }, { pr: 123 }, { systemContexts: new Map(), effectResults: new Map() },
      ]);
      expect(result).toMatchObject({ success: true, conflicted: false });
      expect(prGitOperations.fetch).toHaveBeenCalledWith('base', 'refs/heads/main:refs/takt/pr-base/main');
      expect(git.mock.calls.some(([, args]) => Array.isArray(args) && args[0] === 'fetch')).toBe(false);
      expect(received.childProcessEnv).toBeUndefined();
    } finally {
      git.mockRestore();
      environment.mockRestore();
    }
  });

  it('global provider が claude のとき structured output caller へ委譲できること', async () => {
    mockGetProvider.mockReturnValue({ supportsStructuredOutput: true });
    mockResolvedWorkflowConfigValues({
      notificationSound: true,
      notificationSoundEvents: {},
      provider: 'claude',
      runtime: undefined,
      preventSleep: false,
      model: undefined,
      logging: undefined,
      analytics: undefined,
      observability: disabledObservability,
    });
    mockResolvedProviderModel('claude', undefined);

    await executeWorkflow(makeConfig(), 'task', projectCwd, {
      projectCwd,
    });

    mockRunAgent.mockResolvedValue({
      persona: 'default',
      status: 'done',
      content: '[JUDGE:1]',
      structuredOutput: { matched_index: 2, reason: 'needs_fix matched' },
      timestamp: new Date('2026-04-01T00:00:00.000Z'),
    });

    const structuredCaller = getInjectedStructuredCaller();
    expect(structuredCaller).toBeInstanceOf(ProviderNeutralStructuredCaller);
    const result = await structuredCaller.evaluateCondition(
      'agent output',
      [
        { index: 2, text: 'approved' },
        { index: 5, text: 'needs_fix' },
      ],
      { cwd: projectCwd, provider: MockWorkflowEngine.lastInstance.receivedOptions.provider as 'claude' },
    );

    expect(result).toBe(5);
    expect(mockGetProvider).toHaveBeenCalledWith('claude');
    expect(MockWorkflowEngine.lastInstance.receivedOptions.callAiJudge).toBeUndefined();
    expect(MockWorkflowEngine.lastInstance.receivedOptions.provider).toBe('claude');
    const [, prompt, runOptions] = mockRunAgent.mock.calls[0] ?? [];
    expect(prompt).toContain('needs_fix');
    expect(runOptions).toEqual(expect.objectContaining({
      cwd: projectCwd,
      resolvedExecution: expect.objectContaining({ provider: 'claude' }),
    }));
    expect(runOptions).toHaveProperty('outputSchema');
  });

  it('judgeStatus は unsupported provider で prompt-based fallback を使うこと', async () => {
    mockGetProvider.mockImplementation((provider: string) => ({
      supportsStructuredOutput: provider === 'claude',
    }));
    mockResolvedWorkflowConfigValues({
      notificationSound: true,
      notificationSoundEvents: {},
      provider: 'cursor',
      runtime: undefined,
      preventSleep: false,
      model: undefined,
      logging: undefined,
      analytics: undefined,
      observability: disabledObservability,
    });
    mockResolvedProviderModel('cursor', undefined);

    await executeWorkflow(makeConfig(), 'task', projectCwd, {
      projectCwd,
    });

    mockRunAgent
      .mockResolvedValueOnce({
        persona: 'conductor',
        status: 'done',
        content: 'plain text',
        timestamp: new Date('2026-04-01T00:00:00.000Z'),
      })
      .mockResolvedValueOnce({
        persona: 'conductor',
        status: 'done',
        content: '```json\n{"content":"[IMPLEMENT:1]"}\n```',
        timestamp: new Date('2026-04-01T00:00:01.000Z'),
      });

    const structuredCaller = getInjectedStructuredCaller();
    const structuredPrompt = 'structured judge prompt';
    const tagPrompt = 'tag judge prompt';
    const result = await structuredCaller.judgeStatus(
      structuredPrompt,
      tagPrompt,
      [
        { label: 'approved' },
        { label: 'needs_fix' },
      ],
      {
        judgmentInput: 'work result',
        cwd: projectCwd,
        stepName: 'implement',
        provider: 'cursor',
        resolvedProvider: 'cursor',
      },
    );

    expect(result).toEqual({ candidateIndex: 0, method: 'phase3_tag' });
    expect(mockGetProvider).toHaveBeenCalledWith('cursor');
    expect(mockRunAgent).toHaveBeenCalledTimes(2);
    const [, firstPrompt, firstRunOptions] = mockRunAgent.mock.calls[0] ?? [];
    expect(firstPrompt).toContain(structuredPrompt);
    expect(firstRunOptions).toEqual(expect.objectContaining({
      cwd: projectCwd,
      resolvedExecution: expect.objectContaining({ provider: 'cursor' }),
    }));
    expect(firstRunOptions).not.toHaveProperty('outputSchema');
    const [, secondPrompt, secondRunOptions] = mockRunAgent.mock.calls[1] ?? [];
    expect(secondPrompt).toContain(tagPrompt);
    expect(secondRunOptions).not.toHaveProperty('outputSchema');
  });

  it('judgeStatus は supported provider で native structured output を使うこと', async () => {
    mockGetProvider.mockImplementation((provider: string) => ({
      supportsStructuredOutput: provider === 'claude',
    }));
    mockResolvedWorkflowConfigValues({
      notificationSound: true,
      notificationSoundEvents: {},
      provider: 'claude',
      runtime: undefined,
      preventSleep: false,
      model: 'sonnet',
      logging: undefined,
      analytics: undefined,
      observability: disabledObservability,
    });
    mockResolvedProviderModel('claude', 'sonnet');

    await executeWorkflow(makeConfig(), 'task', projectCwd, {
      projectCwd,
    });

    mockRunAgent.mockResolvedValue({
      persona: 'conductor',
      status: 'done',
      content: '{"step":1}',
      structuredOutput: { step: 1, reason: 'approved matched' },
      timestamp: new Date('2026-04-01T00:00:00.000Z'),
    });

    const structuredCaller = getInjectedStructuredCaller();
    const structuredPrompt = 'structured judge prompt';
    const tagPrompt = 'tag judge prompt';
    const result = await structuredCaller.judgeStatus(
      structuredPrompt,
      tagPrompt,
      [
        { label: 'approved' },
        { label: 'needs_fix' },
      ],
      {
        judgmentInput: 'work result',
        cwd: projectCwd,
        stepName: 'implement',
        provider: 'claude',
        resolvedProvider: 'claude',
        resolvedModel: 'sonnet',
      },
    );

    expect(result).toEqual({ candidateIndex: 0, method: 'structured_output' });
    expect(mockGetProvider).toHaveBeenCalledWith('claude');
    const [, prompt, runOptions] = mockRunAgent.mock.calls[0] ?? [];
    expect(prompt).toContain(structuredPrompt);
    expect(runOptions).toEqual(expect.objectContaining({
      cwd: projectCwd,
      resolvedExecution: expect.objectContaining({ provider: 'claude', model: 'sonnet' }),
    }));
    expect(runOptions).toHaveProperty('outputSchema');
  });

  it('should pass the effective model from global config to WorkflowEngine when no override is provided', async () => {
    mockResolvedWorkflowConfigValues({
      notificationSound: true,
      notificationSoundEvents: {},
      provider: 'cursor',
      runtime: undefined,
      preventSleep: false,
      model: 'cursor-fast',
      logging: undefined,
      analytics: undefined,
      observability: disabledObservability,
    });
    mockResolvedProviderModel('cursor', 'cursor-fast');

    await executeWorkflow(makeConfig(), 'task', projectCwd, {
      projectCwd,
    });

    expect(MockWorkflowEngine.lastInstance.receivedOptions.provider).toBe('cursor');
    expect(MockWorkflowEngine.lastInstance.receivedOptions.model).toBe('cursor-fast');
  });

  it('should pass resolved phase 1 process safety to WorkflowEngine', async () => {
    await executeWorkflow({ ...makeConfig(), name: 'takt-default' }, 'task', projectCwd, {
      projectCwd,
    });

    expect(MockWorkflowEngine.lastInstance.receivedOptions.phase1ProcessSafetyByStep).toEqual({
      implement: { protectedParentRunPid: process.pid },
    });
  });

  it('should not pass phase 1 process safety to WorkflowEngine for non target workflows', async () => {
    await executeWorkflow(makeConfig(), 'task', projectCwd, {
      projectCwd,
    });

    expect(MockWorkflowEngine.lastInstance.receivedOptions.phase1ProcessSafetyByStep).toBeUndefined();
  });

  it('should resolve workflow_call named lookup in project -> user -> builtin order when executeWorkflow wires it', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-project-'));
    const configDir = mkdtempSync(join(tmpdir(), 'takt-config-'));
    const externalDir = mkdtempSync(join(tmpdir(), 'takt-external-'));
    cleanupDirs.push(projectDir, configDir, externalDir);

    process.env.TAKT_CONFIG_DIR = configDir;
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();

    writeWorkflow(configDir, 'workflows/takt/coding.yaml', `name: takt/coding
subworkflow:
  callable: true
initial_step: review
max_steps: 2
steps:
  - name: review
    persona: user-reviewer
    instruction: "User child"
    rules:
      - condition: done
        next: COMPLETE
`);
    writeWorkflow(projectDir, '.takt/workflows/takt/coding.yaml', `name: takt/coding
subworkflow:
  callable: true
initial_step: review
max_steps: 2
steps:
  - name: review
    persona: project-reviewer
    instruction: "Project child"
    rules:
      - condition: done
        next: COMPLETE
`);
    const externalParentPath = join(externalDir, 'parent.yaml');
    writeWorkflow(externalDir, 'parent.yaml', `name: external-parent
initial_step: delegate
max_steps: 2
steps:
  - name: delegate
    kind: workflow_call
    call: takt/coding
    rules:
      - condition: COMPLETE
        next: COMPLETE
      - condition: ABORT
        next: ABORT
`);

    const externalParent = loadWorkflowByIdentifier(externalParentPath, projectDir);
    expect(externalParent).not.toBeNull();

    await executeWorkflow(externalParent!, 'task', projectDir, {
      projectCwd: projectDir,
    });

    const childWorkflow = (
      MockWorkflowEngine.lastInstance.receivedOptions.workflowCallResolver as (args: {
        parentWorkflow: WorkflowConfig;
        step: WorkflowCallStep;
        projectCwd: string;
        lookupCwd: string;
      }) => WorkflowConfig | null
    )({
      parentWorkflow: MockWorkflowEngine.lastInstance.receivedConfig,
      step: MockWorkflowEngine.lastInstance.receivedConfig.steps[0] as WorkflowCallStep,
      projectCwd: projectDir,
      lookupCwd: projectDir,
    });

    expect(childWorkflow).not.toBeNull();
    expect(childWorkflow?.steps[0]).toMatchObject({
      kind: 'agent',
      persona: 'project-reviewer',
    });
  });

  it('should resolve workflow_call named lookup to builtin when project と user に child が無い', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-project-'));
    const configDir = mkdtempSync(join(tmpdir(), 'takt-config-'));
    const externalDir = mkdtempSync(join(tmpdir(), 'takt-external-'));
    cleanupDirs.push(projectDir, configDir, externalDir);

    process.env.TAKT_CONFIG_DIR = configDir;
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();

    const externalParentPath = join(externalDir, 'parent.yaml');
    writeWorkflow(externalDir, 'parent.yaml', `name: external-parent
initial_step: delegate
max_steps: 2
steps:
  - name: delegate
    kind: workflow_call
    call: default
    rules:
      - condition: COMPLETE
        next: COMPLETE
      - condition: ABORT
        next: ABORT
`);

    const externalParent = loadWorkflowByIdentifier(externalParentPath, projectDir);
    expect(externalParent).not.toBeNull();

    await executeWorkflow(externalParent!, 'task', projectDir, {
      projectCwd: projectDir,
    });

    const childWorkflow = (
      MockWorkflowEngine.lastInstance.receivedOptions.workflowCallResolver as (args: {
        parentWorkflow: WorkflowConfig;
        step: WorkflowCallStep;
        projectCwd: string;
        lookupCwd: string;
      }) => WorkflowConfig | null
    )({
      parentWorkflow: MockWorkflowEngine.lastInstance.receivedConfig,
      step: MockWorkflowEngine.lastInstance.receivedConfig.steps[0] as WorkflowCallStep,
      projectCwd: projectDir,
      lookupCwd: projectDir,
    });

    expect(childWorkflow).not.toBeNull();
    expect(childWorkflow?.name).toBe('default');
  });

  it('should resolve a relative workflow_call from the bundled workflow identity', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-project-'));
    const externalDir = mkdtempSync(join(tmpdir(), 'takt-external-'));
    cleanupDirs.push(projectDir, externalDir);

    const externalParentPath = join(externalDir, 'parent.yaml');
    writeWorkflow(externalDir, 'parent.yaml', `name: external-parent
initial_step: delegate
max_steps: 2
steps:
  - name: delegate
    kind: workflow_call
    call: ./child.yaml
    rules:
      - condition: COMPLETE
        next: COMPLETE
      - condition: ABORT
        next: ABORT
`);
    writeWorkflow(externalDir, 'child.yaml', `name: external-child
subworkflow:
  callable: true
initial_step: review
max_steps: 2
steps:
  - name: review
    persona: external-reviewer
    instruction: "External child"
    rules:
      - condition: done
        next: COMPLETE
`);

    const externalParent = loadWorkflowByIdentifier(externalParentPath, projectDir);
    expect(externalParent).not.toBeNull();

    await executeWorkflow(externalParent!, 'task', projectDir, {
      projectCwd: projectDir,
    });

    expect(getWorkflowReference(MockWorkflowEngine.lastInstance.receivedConfig)).toBe(
      getWorkflowReference(externalParent!),
    );

    const childWorkflow = (
      MockWorkflowEngine.lastInstance.receivedOptions.workflowCallResolver as (args: {
        parentWorkflow: WorkflowConfig;
        step: WorkflowCallStep;
        projectCwd: string;
        lookupCwd: string;
      }) => WorkflowConfig | null
    )({
      parentWorkflow: MockWorkflowEngine.lastInstance.receivedConfig,
      step: MockWorkflowEngine.lastInstance.receivedConfig.steps[0] as WorkflowCallStep,
      projectCwd: projectDir,
      lookupCwd: projectDir,
    });

    expect(childWorkflow).not.toBeNull();
    expect(childWorkflow?.steps[0]).toMatchObject({
      kind: 'agent',
      persona: 'external-reviewer',
    });
  });

  it('should persist the latest parent resume_point when workflow aborts after a workflow_call step completes', async () => {
    const { writeFileAtomic } = await import('../infra/config/index.js');
    writeResumeChildWorkflow(projectCwd);
    const workflowCallStep: WorkflowConfig['steps'][number] = {
      name: 'delegate',
      kind: 'workflow_call',
      call: 'resume-child',
      instruction: '',
      personaDisplayName: 'delegate',
      rules: [normalizeRule({ condition: 'COMPLETE', next: 'COMPLETE' })],
    };
    const childResumePoint = {
      version: 2 as const,
      stack: [
        {
          workflow: 'default',
          workflow_ref: 'default',
          step: 'delegate',
          kind: 'workflow_call' as const,
          occurrence: 1,
          call_instance: 1,
        },
        {
          workflow: 'resume-child',
          workflow_ref: 'resume-child',
          step: 'review',
          kind: 'agent' as const,
          occurrence: 1,
        },
      ],
      iteration: 7,
      elapsed_ms: 183245,
      workflow_call_invocations: {},
      workflow_step_participations: {},
    };
    const parentResumePoint = {
      version: 2 as const,
      stack: [
        {
          workflow: 'default',
          workflow_ref: 'default',
          step: 'delegate',
          kind: 'workflow_call' as const,
          occurrence: 1,
          call_instance: 1,
        },
      ],
      iteration: 7,
      elapsed_ms: 183900,
      workflow_call_invocations: {},
      workflow_step_participations: {},
    };

    MockWorkflowEngine.nextRunImpl = async (instance) => {
      instance.currentResumePoint = childResumePoint;
      instance.emit('step:start', workflowCallStep, 7, workflowCallStep.instruction, { provider: 'cursor', model: undefined },
        instance.receivedConfig.name, workflowCallStep.name, 1,
        [buildWorkflowResumePointEntry(instance.receivedConfig, workflowCallStep.name, 'workflow_call', 1, undefined, 1)]);
      instance.emit('step:complete', workflowCallStep, {
        persona: 'delegate',
        status: 'done',
        content: 'COMPLETE',
        timestamp: new Date('2026-04-01T00:00:00.000Z'),
      }, workflowCallStep.instruction, workflowCallStep.name,
      [buildWorkflowResumePointEntry(instance.receivedConfig, workflowCallStep.name, 'workflow_call', 1, undefined, 1)]);
      instance.currentResumePoint = parentResumePoint;
      instance.emit(
        'workflow:abort',
        { status: 'aborted', iteration: 7 },
        'post child failure',
        'runtime_error',
        {
          kind: 'runtime_error',
          step: workflowCallStep.name,
          reason: 'post child failure',
          error: 'post child failure',
        },
      );
      return { status: 'aborted', iteration: 7 };
    };

    const result = await executeWorkflow({
      name: 'default',
      maxSteps: 10,
      initialStep: 'delegate',
      steps: [workflowCallStep],
    }, 'task', projectCwd, {
      projectCwd,
    });

    expect(result.success).toBe(false);
    const metaWrites = vi.mocked(writeFileAtomic).mock.calls.filter(([filePath]) =>
      String(filePath).endsWith('/meta.json'));
    const lastWrite = metaWrites.at(-1);
    expect(lastWrite).toBeDefined();
    const serialized = JSON.parse(String(lastWrite?.[1]));
    expect(serialized.status).toBe('failed');
    expect(serialized.resume_point).toEqual(parentResumePoint);
  });

  it('should persist the latest parent resume_point when workflow engine throws after a workflow_call step completes', async () => {
    const { writeFileAtomic } = await import('../infra/config/index.js');
    writeResumeChildWorkflow(projectCwd);
    const workflowCallStep: WorkflowConfig['steps'][number] = {
      name: 'delegate',
      kind: 'workflow_call',
      call: 'resume-child',
      instruction: '',
      personaDisplayName: 'delegate',
      rules: [normalizeRule({ condition: 'COMPLETE', next: 'COMPLETE' })],
    };
    const childResumePoint = {
      version: 2 as const,
      stack: [
        {
          workflow: 'default',
          workflow_ref: 'default',
          step: 'delegate',
          kind: 'workflow_call' as const,
          occurrence: 1,
          call_instance: 1,
        },
        {
          workflow: 'resume-child',
          workflow_ref: 'resume-child',
          step: 'review',
          kind: 'agent' as const,
          occurrence: 1,
        },
      ],
      iteration: 7,
      elapsed_ms: 183245,
      workflow_call_invocations: {},
      workflow_step_participations: {},
    };
    const parentResumePoint = {
      version: 2 as const,
      stack: [
        {
          workflow: 'default',
          workflow_ref: 'default',
          step: 'delegate',
          kind: 'workflow_call' as const,
          occurrence: 1,
          call_instance: 1,
        },
      ],
      iteration: 7,
      elapsed_ms: 183900,
      workflow_call_invocations: {},
      workflow_step_participations: {},
    };

    MockWorkflowEngine.nextRunImpl = async (instance) => {
      instance.currentResumePoint = childResumePoint;
      instance.emit('step:start', workflowCallStep, 7, workflowCallStep.instruction, { provider: 'cursor', model: undefined },
        instance.receivedConfig.name, workflowCallStep.name, 1,
        [buildWorkflowResumePointEntry(instance.receivedConfig, workflowCallStep.name, 'workflow_call', 1, undefined, 1)]);
      instance.emit('step:complete', workflowCallStep, {
        persona: 'delegate',
        status: 'done',
        content: 'COMPLETE',
        timestamp: new Date('2026-04-01T00:00:00.000Z'),
      }, workflowCallStep.instruction, workflowCallStep.name,
      [buildWorkflowResumePointEntry(instance.receivedConfig, workflowCallStep.name, 'workflow_call', 1, undefined, 1)]);
      instance.currentResumePoint = parentResumePoint;
      throw new Error('engine crashed after child completion');
    };

    await expect(executeWorkflow({
      name: 'default',
      maxSteps: 10,
      initialStep: 'delegate',
      steps: [workflowCallStep],
    }, 'task', projectCwd, {
      projectCwd,
    })).rejects.toThrow('engine crashed after child completion');
    const metaWrites = vi.mocked(writeFileAtomic).mock.calls.filter(([filePath]) =>
      String(filePath).endsWith('/meta.json'));
    const lastWrite = metaWrites.at(-1);
    expect(lastWrite).toBeDefined();
    const serialized = JSON.parse(String(lastWrite?.[1]));
    expect(serialized.status).toBe('failed');
    expect(serialized.resume_point).toEqual(parentResumePoint);
  });

  it('should pass provider override through to WorkflowEngine', async () => {
    mockGetProvider.mockImplementation((provider: string) => ({
      supportsStructuredOutput: provider === 'mock',
    }));
    mockResolvedWorkflowConfigValues({
      notificationSound: true,
      notificationSoundEvents: {},
      provider: 'claude',
      runtime: undefined,
      preventSleep: false,
      model: undefined,
      logging: undefined,
      analytics: undefined,
      observability: disabledObservability,
    });

    await executeWorkflow(makeConfig(), 'task', projectCwd, {
      projectCwd,
      provider: 'mock',
    });

    const structuredCaller = getInjectedStructuredCaller();
    expect(structuredCaller).toBeInstanceOf(ProviderNeutralStructuredCaller);
    expect(structuredCaller).toBeInstanceOf(ProviderNeutralStructuredCaller);
    expect(MockWorkflowEngine.lastInstance.receivedOptions.provider).toBe('mock');
  });

  it('should pass effective auto_routing and its strategy override separately to WorkflowEngine', async () => {
    const autoRouting = {
      strategy: 'cost',
      router: { provider: 'claude-sdk', model: 'claude-haiku-4-5-20251001' },
      candidates: [
        {
          name: 'reasoning',
          description: 'Reasoning',
          provider: 'claude-sdk',
          model: 'claude-opus-4-20250514',
          routingTier: 'high',
        },
        {
          name: 'coding',
          description: 'Implementation',
          provider: 'codex',
          model: 'gpt-5',
          routingTier: 'medium',
        },
      ],
      defaultPool: 'general',
      candidatePools: { general: { candidates: ['reasoning', 'coding'], fallback: 'reasoning' } },
    } satisfies AutoRoutingConfig;
    const config = makeConfig();
    mockResolvedWorkflowConfigValues(
      resolvedWorkflowConfigValues('cursor', autoRouting),
    );

    await executeWorkflow(config, 'task', projectCwd, {
      projectCwd,
      autoStrategy: 'performance',
    });

    expect(MockWorkflowEngine.lastInstance.receivedOptions.autoRouting).toEqual(autoRouting);
    expect(MockWorkflowEngine.lastInstance.receivedOptions.autoStrategyOverride).toBe('performance');
  });

  it('should delegate autoStrategy override application to WorkflowEngine', async () => {
    const config = makeConfig();
    const autoRouting = {
        strategy: 'cost',
        router: { provider: 'claude-sdk', model: 'claude-haiku-4-5-20251001' },
        candidates: [
          {
            name: 'reasoning',
            description: 'Reasoning',
            provider: 'claude-sdk',
            model: 'claude-opus-4-20250514',
            routingTier: 'high',
          },
          {
            name: 'coding',
            description: 'Implementation',
            provider: 'codex',
            model: 'gpt-5',
            routingTier: 'medium',
          },
        ],
        defaultPool: 'general',
        candidatePools: { general: { candidates: ['reasoning', 'coding'], fallback: 'reasoning' } },
      } satisfies AutoRoutingConfig;
    mockResolvedWorkflowConfigValues(
      resolvedWorkflowConfigValues('mock', autoRouting),
    );

    await executeWorkflow(config, 'task', projectCwd, {
      projectCwd,
      provider: 'mock',
      autoStrategy: 'performance',
    });

    expect(MockWorkflowEngine.lastInstance.receivedOptions.autoStrategyOverride).toBe('performance');
    expect(MockWorkflowEngine.lastInstance.receivedOptions.autoRouting).toEqual(expect.objectContaining({
      strategy: 'cost',
    }));
  });

  it('should avoid native structured output judge calls when the step provider override is unsupported', async () => {
    mockGetProvider.mockImplementation((provider: string) => ({
      supportsStructuredOutput: provider === 'claude',
    }));
    mockResolvedWorkflowConfigValues({
      notificationSound: true,
      notificationSoundEvents: {},
      provider: 'claude',
      runtime: undefined,
      preventSleep: false,
      model: undefined,
      logging: undefined,
      analytics: undefined,
      observability: disabledObservability,
    });

    const config = makeConfig();
    setFirstAgentStepProvider(config, 'cursor');

    await executeWorkflow(config, 'task', projectCwd, {
      projectCwd,
    });

    mockRunAgent.mockResolvedValue({
      persona: 'default',
      status: 'done',
      content: '[JUDGE:1]',
      timestamp: new Date('2026-04-01T00:00:00.000Z'),
    });

    const structuredCaller = getInjectedStructuredCaller();
    const result = await structuredCaller.evaluateCondition(
      'agent output',
      [{ index: 0, text: 'approved' }],
      { cwd: projectCwd, provider: 'cursor', resolvedProvider: 'cursor' },
    );

    expect(result).toBe(0);
    const [, , runOptions] = mockRunAgent.mock.calls[0] ?? [];
    expect(runOptions).toEqual(expect.objectContaining({
      cwd: projectCwd,
      resolvedExecution: expect.objectContaining({ provider: 'cursor' }),
    }));
    expect(runOptions).not.toHaveProperty('outputSchema');
  });

  it('should use native structured output judge calls when a step provider override is supported', async () => {
    mockGetProvider.mockImplementation((provider: string) => ({
      supportsStructuredOutput: provider === 'claude',
    }));
    mockResolvedWorkflowConfigValues({
      notificationSound: true,
      notificationSoundEvents: {},
      provider: 'cursor',
      runtime: undefined,
      preventSleep: false,
      model: undefined,
      logging: undefined,
      analytics: undefined,
      observability: disabledObservability,
    });

    const config = makeConfig();
    setFirstAgentStepProvider(config, 'claude');

    await executeWorkflow(config, 'task', projectCwd, {
      projectCwd,
    });

    mockRunAgent.mockResolvedValue({
      persona: 'default',
      status: 'done',
      content: '[JUDGE:1]',
      structuredOutput: { matched_index: 1, reason: 'approved matched' },
      timestamp: new Date('2026-04-01T00:00:00.000Z'),
    });

    const structuredCaller = getInjectedStructuredCaller();
    const result = await structuredCaller.evaluateCondition(
      'agent output',
      [{ index: 0, text: 'approved' }],
      { cwd: projectCwd, provider: 'claude', resolvedProvider: 'claude' },
    );

    expect(result).toBe(0);
    const [, , runOptions] = mockRunAgent.mock.calls[0] ?? [];
    expect(runOptions).toEqual(expect.objectContaining({
      cwd: projectCwd,
      resolvedExecution: expect.objectContaining({ provider: 'claude' }),
    }));
    expect(runOptions).toHaveProperty('outputSchema');
  });

  it('should use prompt-based team leader decomposition when resolvedProvider is unsupported', async () => {
    mockGetProvider.mockImplementation((provider: string) => ({
      supportsStructuredOutput: provider === 'claude',
    }));
    mockResolvedWorkflowConfigValues({
      notificationSound: true,
      notificationSoundEvents: {},
      provider: 'claude',
      runtime: undefined,
      preventSleep: false,
      model: undefined,
      logging: undefined,
      analytics: undefined,
      observability: disabledObservability,
    });

    await executeWorkflow(makeConfig(), 'task', projectCwd, {
      projectCwd,
    });

    mockRunAgent.mockResolvedValue({
      persona: 'team-leader',
      status: 'done',
      content: '```json\n[{"id":"part-1","title":"API","instruction":"Implement API"}]\n```',
      timestamp: new Date('2026-04-01T00:00:00.000Z'),
    });

    const structuredCaller = getInjectedStructuredCaller();
    const result = await structuredCaller.decomposeTask(
      'break down the work',
      2,
      { cwd: projectCwd, resolvedProvider: 'cursor', resolvedModel: 'cursor-fast', persona: 'team-leader' },
    );

    expect(result.parts).toEqual([
      { id: 'part-1', title: 'API', instruction: 'Implement API' },
    ]);
    const [, , runOptions] = mockRunAgent.mock.calls[0] ?? [];
    expect(runOptions).toEqual(expect.objectContaining({
      cwd: projectCwd,
      resolvedExecution: expect.objectContaining({ provider: 'cursor', model: 'cursor-fast' }),
    }));
    expect(runOptions).not.toHaveProperty('outputSchema');
  });

  it('should keep native team leader decomposition when resolvedProvider is supported', async () => {
    mockGetProvider.mockImplementation((provider: string) => ({
      supportsStructuredOutput: provider === 'claude',
    }));
    mockResolvedWorkflowConfigValues({
      notificationSound: true,
      notificationSoundEvents: {},
      provider: 'cursor',
      runtime: undefined,
      preventSleep: false,
      model: undefined,
      logging: undefined,
      analytics: undefined,
      observability: disabledObservability,
    });

    await executeWorkflow(makeConfig(), 'task', projectCwd, {
      projectCwd,
    });

    mockRunAgent.mockResolvedValue({
      persona: 'team-leader',
      status: 'done',
      content: 'ignored',
      structuredOutput: {
        parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }],
      },
      timestamp: new Date('2026-04-01T00:00:00.000Z'),
    });

    const structuredCaller = getInjectedStructuredCaller();
    const result = await structuredCaller.decomposeTask(
      'break down the work',
      2,
      { cwd: projectCwd, resolvedProvider: 'claude', resolvedModel: 'sonnet', persona: 'team-leader' },
    );

    expect(result.parts).toEqual([
      { id: 'part-1', title: 'API', instruction: 'Implement API' },
    ]);
    const [, , runOptions] = mockRunAgent.mock.calls[0] ?? [];
    expect(runOptions).toEqual(expect.objectContaining({
      cwd: projectCwd,
      resolvedExecution: expect.objectContaining({ provider: 'claude', model: 'sonnet' }),
    }));
    expect(runOptions).toHaveProperty('outputSchema');
  });

  it('should use prompt-based team leader feedback when resolvedProvider is unsupported', async () => {
    mockGetProvider.mockImplementation((provider: string) => ({
      supportsStructuredOutput: provider === 'claude',
    }));

    await executeWorkflow(makeConfig(), 'task', projectCwd, {
      projectCwd,
    });

    mockRunAgent.mockResolvedValue({
      persona: 'team-leader',
      status: 'done',
      content: '```json\n{\"done\":false,\"reasoning\":\"need tests\",\"cancelPartIds\":[],\"parts\":[{\"id\":\"part-2\",\"title\":\"Tests\",\"instruction\":\"Add tests\"}]}\n```',
      timestamp: new Date('2026-04-01T00:00:00.000Z'),
    });

    const structuredCaller = getInjectedStructuredCaller();
    const result = await structuredCaller.requestMoreParts(
      'break down the work',
      [{ id: 'part-1', title: 'API', status: 'done', content: 'Implemented API' }],
      ['part-1'],
      {
        cwd: projectCwd,
        resolvedProvider: 'cursor',
        resolvedModel: 'cursor-fast',
        persona: 'team-leader',
        cancellablePartIds: [],
      },
    );

    expect(result).toEqual({
      done: false,
      reasoning: 'need tests',
      cancelPartIds: [],
      parts: [{ id: 'part-2', title: 'Tests', instruction: 'Add tests' }],
    });
    const [, , runOptions] = mockRunAgent.mock.calls[0] ?? [];
    expect(runOptions).toEqual(expect.objectContaining({
      cwd: projectCwd,
      resolvedExecution: expect.objectContaining({ provider: 'cursor', model: 'cursor-fast' }),
    }));
    expect(runOptions).not.toHaveProperty('outputSchema');
  });

  it('should keep native team leader feedback when resolvedProvider is supported', async () => {
    mockGetProvider.mockImplementation((provider: string) => ({
      supportsStructuredOutput: provider === 'claude',
    }));

    await executeWorkflow(makeConfig(), 'task', projectCwd, {
      projectCwd,
    });

    mockRunAgent.mockResolvedValue({
      persona: 'team-leader',
      status: 'done',
      content: 'ignored',
      structuredOutput: {
        done: false,
        reasoning: 'need tests',
        cancelPartIds: [],
        parts: [{ id: 'part-2', title: 'Tests', instruction: 'Add tests' }],
      },
      timestamp: new Date('2026-04-01T00:00:00.000Z'),
    });

    const structuredCaller = getInjectedStructuredCaller();
    const result = await structuredCaller.requestMoreParts(
      'break down the work',
      [{ id: 'part-1', title: 'API', status: 'done', content: 'Implemented API' }],
      ['part-1'],
      {
        cwd: projectCwd,
        resolvedProvider: 'claude',
        resolvedModel: 'sonnet',
        persona: 'team-leader',
        cancellablePartIds: [],
      },
    );

    expect(result).toEqual({
      done: false,
      reasoning: 'need tests',
      cancelPartIds: [],
      parts: [{ id: 'part-2', title: 'Tests', instruction: 'Add tests' }],
    });
    const [, , runOptions] = mockRunAgent.mock.calls[0] ?? [];
    expect(runOptions).toEqual(expect.objectContaining({
      cwd: projectCwd,
      resolvedExecution: expect.objectContaining({ provider: 'claude', model: 'sonnet' }),
    }));
    expect(runOptions).toHaveProperty('outputSchema');
  });
});
vi.mock('../infra/managed-providers/loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../infra/managed-providers/loader.js')>()),
  inspectProviderInstallation: vi.fn(async () => ({ state: 'ready', directory: '/test/managed' })),
}));
