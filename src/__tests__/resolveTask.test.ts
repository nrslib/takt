import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TaskInfo } from '../infra/task/index.js';
import * as infraTask from '../infra/task/index.js';
import { TaskRunner } from '../infra/task/runner.js';
import { TaskStore } from '../infra/task/store.js';
import * as runOrderContent from '../core/workflow/run/order-content.js';
import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';
import { invalidateAllResolvedConfigCache } from '../infra/config/resolveConfigValue.js';
import { buildWorkflowRestartPointEntry, buildWorkflowResumePointEntry } from '../core/workflow/workflow-reference.js';
import { generateExecutionReportDir } from '../core/workflow/run/run-slug.js';
import { buildOpaqueWorkflowRef } from '../infra/config/loaders/workflowSourceMetadata.js';
import { loadWorkflowByIdentifier } from '../infra/config/index.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { getCloneMetaPath } from '../infra/task/clone-meta.js';
import {
  createWorkflowCallResolver,
  createWorkflowExecutionContext,
} from '../features/tasks/execute/workflowExecutionContext.js';
import {
  prepareWorkflowExecutionBundle,
  publishWorkflowExecutionBundle,
} from '../features/tasks/execute/workflowExecutionBundle.js';

const mockGetGitProvider = vi.hoisted(() => vi.fn());
let originalTaktConfigDir: string | undefined;

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
}));

vi.mock('../infra/git/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getGitProvider: mockGetGitProvider,
}));

import { resolveTaskExecution, resolveTaskIssue } from '../features/tasks/execute/resolveTask.js';
import * as childProcesses from 'node:child_process';
import { GitHubProvider } from '../infra/github/GitHubProvider.js';
import { withGithubAccount } from '../infra/github/account.js';
import { GithubAccountUnavailableError } from '../infra/github/account-context.js';

const tempRoots = new Set<string>();

afterEach(() => {
  vi.useRealTimers();
  for (const root of tempRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  tempRoots.clear();
  if (originalTaktConfigDir === undefined) {
    delete process.env.TAKT_CONFIG_DIR;
  } else {
    process.env.TAKT_CONFIG_DIR = originalTaktConfigDir;
  }
  invalidateGlobalConfigCache();
  invalidateAllResolvedConfigCache();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  originalTaktConfigDir = process.env.TAKT_CONFIG_DIR;
  invalidateGlobalConfigCache();
  invalidateAllResolvedConfigCache();
});

function createTempProjectDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-resolve-task-test-'));
  tempRoots.add(root);
  return root;
}

function createTask(overrides: Partial<TaskInfo> = {}): TaskInfo {
  const baseData = { task: 'Run task', workflow: 'default' } as NonNullable<TaskInfo['data']>;
  const data = overrides.data === undefined
    ? baseData
    : overrides.data === null
      ? null
      : ({
          ...baseData,
          ...(overrides.data as Record<string, unknown>),
        } as NonNullable<TaskInfo['data']>);

  return {
    filePath: '/tasks/task.yaml',
    name: 'task-name',
    content: 'Run task',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'pending',
    ...overrides,
    data,
  };
}

function configureIsolatedGlobalConfig(projectRoot: string, yaml = 'language: en\n'): void {
  const globalConfigDir = path.join(projectRoot, '.test-global-takt');
  fs.mkdirSync(globalConfigDir, { recursive: true });
  process.env.TAKT_CONFIG_DIR = globalConfigDir;
  fs.writeFileSync(path.join(globalConfigDir, 'config.yaml'), yaml, 'utf-8');
  invalidateGlobalConfigCache();
  invalidateAllResolvedConfigCache();
}

function writeTaktFile(baseDir: string, relativePath: string, content: string): string {
  const filePath = path.join(baseDir, '.takt', relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

function readTaktFile(baseDir: string, relativePath: string): string {
  return fs.readFileSync(path.join(baseDir, '.takt', relativePath), 'utf-8');
}

function projectWorkflowRef(
  root: string,
  relativePath: string,
): string {
  return buildOpaqueWorkflowRef(
    path.join(root, '.takt', 'workflows', relativePath),
    { source: 'project' },
  );
}

function worktreeWorkflowRef(
  root: string,
  relativePath: string,
): string {
  return buildOpaqueWorkflowRef(
    path.join(root, '.takt', 'workflows', relativePath),
    { source: 'worktree' },
  );
}

function publishTestExecutionBundle(
  projectRoot: string,
  lookupCwd: string,
  sourceRunSlug: string,
  workflowIdentifier = 'default',
): void {
  const workflow = loadWorkflowByIdentifier(workflowIdentifier, projectRoot, { lookupCwd });
  if (workflow === null) throw new Error(`Test workflow not found: ${workflowIdentifier}`);
  publishWorkflowExecutionBundle(
    buildRunPaths(lookupCwd, sourceRunSlug),
    prepareWorkflowExecutionBundle({
      rootWorkflow: workflow,
      workflowCallResolver: createWorkflowCallResolver(
        createWorkflowExecutionContext(workflow, projectRoot),
      ),
      projectCwd: projectRoot,
      lookupCwd,
    }),
  );
}

const resolveTaskExecutionStrict = resolveTaskExecution as (task: TaskInfo, projectCwd: string) => ReturnType<typeof resolveTaskExecution>;

describe('resolveTaskExecution', () => {
  it('should throw when task data is null', async () => {
    const root = createTempProjectDir();
    const task = createTask({ data: null });

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow();
  });

  it('should throw when task data does not include workflow', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Run task without workflow',
        workflow: undefined,
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow();
  });

  it('should return defaults for valid task data', async () => {
    const root = createTempProjectDir();
    const task = createTask();

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result).toMatchObject({
      execCwd: root,
      workflowIdentifier: 'default',
      isWorktree: false,
      autoPr: false,
      draftPr: false,
      shouldPublishBranchToOrigin: false,
    });
  });

  it('should resolve workflowIdentifier from workflow', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Run task',
        workflow: 'workflow-only',
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.workflowIdentifier).toBe('workflow-only');
  });

  it('should resolve startStep from start_step', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Run task',
        start_step: 'implement',
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.startStep).toBe('implement');
  });

  it('should preserve resume metadata through exceed, requeue, claim, and execution resolution', async () => {
    const root = createTempProjectDir();
    writeTaktFile(root, 'workflows/default.yaml', [
      'name: default',
      'initial_step: reviewers',
      'max_steps: 5',
      'steps:',
      '  - name: reviewers',
      '    persona: reviewer',
      '    instruction: Review',
      '    rules:',
      '      - condition: approved',
      '        next: COMPLETE',
    ].join('\n'));
    const invocationIdentity = '{"workflow":"default","step":"delegate","calls":[]}' as const;
    const resumePoint = {
      version: 2 as const,
      stack: [{
        workflow: 'default',
        workflow_ref: projectWorkflowRef(root, 'default.yaml'),
        step: 'reviewers',
        kind: 'agent' as const,
        occurrence: 1,
      }],
      iteration: 30,
      elapsed_ms: 183245,
      workflow_call_invocations: {
        [invocationIdentity]: {
          call_instance: 2,
          report_namespace_segment: 'iteration-30--step-delegate--workflow-child',
        },
      },
      workflow_step_participations: {},
    };
    const runner = new TaskRunner(root);
    runner.addTask('Run task', { workflow: 'default' });
    const running = runner.claimNextTasks(1)[0]!;
    const sourceRunSlug = 'source-run';
    runner.updateRunningTaskExecution(running.name, { runSlug: sourceRunSlug });
    publishTestExecutionBundle(root, root, sourceRunSlug);

    runner.exceedTask(running.name, {
      currentStep: 'reviewers',
      newMaxSteps: 60,
      currentIteration: 30,
      resumePoint,
    });
    runner.requeueExceededTask(running.name);
    const reclaimed = runner.claimNextTasks(1)[0]!;

    const result = await resolveTaskExecutionStrict(reclaimed, root);

    expect(result.startStep).toBe('reviewers');
    expect(result.initialIterationOverride).toBe(30);
    expect(result.resumePoint).toEqual(resumePoint);
    expect(result.resumeSource).toEqual({
      sourceRunSlug,
      resumeMode: 'requeue',
    });
    expect(result.reportDirName).not.toBe(sourceRunSlug);
  });

  it.each(['requeue', 'retry', 'instruct'] as const)(
    'should reset the target run iteration for %s while retaining its resume location',
    async (resumeMode) => {
      const root = createTempProjectDir();
      writeTaktFile(root, 'workflows/default.yaml', [
        'name: default',
        'initial_step: implement',
        'max_steps: 5',
        'steps:',
        '  - name: implement',
        '    persona: coder',
        '    instruction: Implement',
        '    rules:',
        '      - condition: done',
        '        next: COMPLETE',
      ].join('\n'));
      const resumePoint = {
        version: 2 as const,
        stack: [{
          workflow: 'default',
          workflow_ref: projectWorkflowRef(root, 'default.yaml'),
          step: 'implement',
          kind: 'agent' as const,
          occurrence: 3,
          step_iterations: { implement: 3 },
        }],
        iteration: 17,
        elapsed_ms: 183245,
        workflow_call_invocations: {},
        workflow_step_participations: {},
      };
      const runner = new TaskRunner(root);
      const queued = runner.addTask('Run task', { workflow: 'default' });
      const running = runner.claimNextTasks(1)[0]!;
      runner.updateRunningTaskExecution(running.name, { runSlug: 'source-run' });
      runner.forceFailRunningTask(running.name, {
        step: 'implement',
        error: 'source run failed',
      });
      let task: TaskInfo;
      if (resumeMode === 'requeue') {
        runner.requeueTask(
          queued.name,
          ['failed'],
          {
            resumePoint,
            sourceRunSlug: 'source-run',
          },
        );
        task = runner.claimNextTasks(1)[0]!;
      } else {
        task = runner.startReExecution(
          queued.name,
          ['failed'],
          resumeMode,
          {
            resumePoint,
            sourceRunSlug: 'source-run',
          },
        );
      }

      const result = await resolveTaskExecutionStrict(task, root);

      expect(result.startStep).toBe('implement');
      expect(result.resumePoint).toEqual(resumePoint);
      expect(result.initialIterationOverride).toBeUndefined();
      expect(result.resumeSource).toEqual({
        sourceRunSlug: 'source-run',
        resumeMode,
      });
    },
  );

  it('should reset the target run iteration for auto requeue while retaining its resume location', async () => {
    const root = createTempProjectDir();
    writeTaktFile(root, 'workflows/default.yaml', [
      'name: default',
      'initial_step: implement',
      'max_steps: 5',
      'steps:',
      '  - name: implement',
      '    persona: coder',
      '    instruction: Implement',
      '    rules:',
      '      - condition: done',
      '        next: COMPLETE',
    ].join('\n'));
    const resumePoint = {
      version: 2 as const,
      stack: [{
        workflow: 'default',
        workflow_ref: projectWorkflowRef(root, 'default.yaml'),
        step: 'implement',
        kind: 'agent' as const,
        occurrence: 2,
        step_iterations: { implement: 2 },
      }],
      iteration: 9,
      elapsed_ms: 1200,
      workflow_call_invocations: {},
      workflow_step_participations: {},
    };
    const runner = new TaskRunner(root);
    const queued = runner.addTask('Auto requeue task', { workflow: 'default' });
    const running = runner.claimNextTasks(1)[0]!;
    runner.updateRunningTaskExecution(running.name, { runSlug: 'source-run' });
    runner.forceFailRunningTask(running.name, {
      step: 'implement',
      error: 'retryable failure',
      retryable: true,
    });
    const store = new TaskStore(root);
    store.update((current) => ({
      tasks: current.tasks.map((task) => (
        task.name === queued.name ? { ...task, resume_point: resumePoint } : task
      )),
    }));

    expect(runner.autoRequeueFailedTask(queued.name, { maxAttempts: 1 })).toMatchObject({
      requeued: true,
    });
    const task = runner.claimNextTasks(1)[0]!;
    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.startStep).toBe('implement');
    expect(result.resumePoint).toEqual(resumePoint);
    expect(result.initialIterationOverride).toBeUndefined();
    expect(result.resumeSource).toEqual({
      sourceRunSlug: 'source-run',
      resumeMode: 'requeue',
    });
  });

  it('should prefer resume_point root step over stored start_step on workflow_call retry', async () => {
    const root = createTempProjectDir();
    const workflowDir = path.join(root, '.takt', 'workflows');
    fs.mkdirSync(workflowDir, { recursive: true });
    fs.writeFileSync(path.join(workflowDir, 'default.yaml'), [
      'name: default',
      'initial_step: delegate',
      'max_steps: 5',
      'steps:',
      '  - name: delegate',
      '    kind: workflow_call',
      '    call: takt/coding',
      '    rules:',
      '      - condition: COMPLETE',
      '        next: COMPLETE',
    ].join('\n'));
    fs.mkdirSync(path.join(workflowDir, 'takt'), { recursive: true });
    fs.writeFileSync(path.join(workflowDir, 'takt', 'coding.yaml'), [
      'name: takt/coding',
      'subworkflow:',
      '  callable: true',
      'initial_step: review',
      'max_steps: 5',
      'steps:',
      '  - name: review',
      '    persona: reviewer',
      '    instruction: Review',
      '    rules:',
      '      - condition: done',
      '        next: COMPLETE',
    ].join('\n'));

    const task = createTask({
      data: ({
        task: 'Run task',
        start_step: 'review',
        resume_point: {
          version: 2,
          stack: [
            {
              workflow: 'default',
              workflow_ref: projectWorkflowRef(root, 'default.yaml'),
              step: 'delegate',
              kind: 'workflow_call',
              occurrence: 1,
              call_instance: 1,
            },
            { workflow: 'takt/coding', workflow_ref: 'takt/coding', step: 'review', kind: 'agent', occurrence: 1 },
          ],
          iteration: 7,
          elapsed_ms: 183245,
          workflow_call_invocations: {},
          workflow_step_participations: {},
        },
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.startStep).toBe('delegate');
    expect(result.resumePoint).toEqual(task.data?.resume_point);
    expect(result.initialIterationOverride).toBeUndefined();
  });

  it('should reject resume_point when child workflow step no longer resolves', async () => {
    const root = createTempProjectDir();
    const workflowDir = path.join(root, '.takt', 'workflows');
    fs.mkdirSync(path.join(workflowDir, 'takt'), { recursive: true });
    fs.writeFileSync(path.join(workflowDir, 'default.yaml'), [
      'name: default',
      'initial_step: delegate',
      'max_steps: 5',
      'steps:',
      '  - name: delegate',
      '    kind: workflow_call',
      '    call: takt/coding',
      '    rules:',
      '      - condition: COMPLETE',
      '        next: COMPLETE',
    ].join('\n'));
    fs.writeFileSync(path.join(workflowDir, 'takt', 'coding.yaml'), [
      'name: takt/coding',
      'subworkflow:',
      '  callable: true',
      'initial_step: fix',
      'max_steps: 5',
      'steps:',
      '  - name: fix',
      '    persona: fixer',
      '    instruction: Fix',
      '    rules:',
      '      - condition: done',
      '        next: COMPLETE',
    ].join('\n'));

    const resumePoint = {
      version: 2 as const,
      stack: [
        {
          workflow: 'default',
          workflow_ref: projectWorkflowRef(root, 'default.yaml'),
          step: 'delegate',
          kind: 'workflow_call' as const,
          occurrence: 1,
          call_instance: 1,
        },
        {
          workflow: 'takt/coding',
          workflow_ref: projectWorkflowRef(root, 'takt/coding.yaml'),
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
    const task = createTask({
      data: ({
        task: 'Run task',
        resume_point: resumePoint,
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow(/takt\/coding\/review.*step not found/);
  });

  it('should reject resume_point when child workflow no longer exists', async () => {
    const root = createTempProjectDir();
    const workflowDir = path.join(root, '.takt', 'workflows');
    fs.mkdirSync(workflowDir, { recursive: true });
    fs.writeFileSync(path.join(workflowDir, 'default.yaml'), [
      'name: default',
      'initial_step: delegate',
      'max_steps: 5',
      'steps:',
      '  - name: delegate',
      '    kind: workflow_call',
      '    call: takt/coding',
      '    rules:',
      '      - condition: COMPLETE',
      '        next: COMPLETE',
    ].join('\n'));

    const resumePoint = {
      version: 2 as const,
      stack: [
        {
          workflow: 'default',
          workflow_ref: projectWorkflowRef(root, 'default.yaml'),
          step: 'delegate',
          kind: 'workflow_call' as const,
          occurrence: 1,
          call_instance: 1,
        },
        { workflow: 'takt/coding', workflow_ref: 'takt/coding', step: 'review', kind: 'agent' as const, occurrence: 1 },
      ],
      iteration: 7,
      elapsed_ms: 183245,
      workflow_call_invocations: {},
      workflow_step_participations: {},
    };
    const task = createTask({
      data: ({
        task: 'Run task',
        resume_point: resumePoint,
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow(/delegate.*takt\/coding/);
  });

  it('should preserve child resume_point entries when worktree workflow exists only under execCwd', async () => {
    const root = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'task-name');
    const worktreeRootWorkflowDir = path.join(worktreePath, '.takt', 'workflows');
    const worktreeWorkflowDir = path.join(worktreePath, '.takt', 'workflows', 'takt');
    writeTaktFile(root, 'config.yaml', 'sync_project_local_takt_on_retry: false\n');
    fs.mkdirSync(worktreeRootWorkflowDir, { recursive: true });
    fs.mkdirSync(worktreeWorkflowDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeRootWorkflowDir, 'default.yaml'), [
      'name: default',
      'initial_step: delegate',
      'max_steps: 5',
      'steps:',
      '  - name: delegate',
      '    kind: workflow_call',
      '    call: ./takt/coding.yaml',
      '    rules:',
      '      - condition: COMPLETE',
      '        next: COMPLETE',
    ].join('\n'));
    fs.writeFileSync(path.join(worktreeWorkflowDir, 'coding.yaml'), [
      'name: takt/coding',
      'subworkflow:',
      '  callable: true',
      'initial_step: review',
      'max_steps: 5',
      'steps:',
      '  - name: review',
      '    persona: reviewer',
      '    instruction: Review',
      '    rules:',
      '      - condition: done',
      '        next: COMPLETE',
    ].join('\n'));

    const resumePoint = {
      version: 2 as const,
      stack: [
        {
          workflow: 'default',
          workflow_ref: worktreeWorkflowRef(worktreePath, 'default.yaml'),
          step: 'delegate',
          kind: 'workflow_call' as const,
          occurrence: 1,
          call_instance: 1,
        },
        {
          workflow: 'takt/coding',
          workflow_ref: worktreeWorkflowRef(worktreePath, 'takt/coding.yaml'),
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
    const task = createTask({
      worktreePath,
      data: ({
        task: 'Run task',
        workflow: './.takt/workflows/default.yaml',
        worktree: true,
        resume_point: resumePoint,
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.execCwd).toBe(worktreePath);
    expect(result.startStep).toBe('delegate');
    expect(result.resumePoint).toEqual(resumePoint);
    expect(result.initialIterationOverride).toBeUndefined();
  });

  it('should reject resume_point when a deep child step no longer resolves', async () => {
    const root = createTempProjectDir();
    const workflowDir = path.join(root, '.takt', 'workflows');
    fs.mkdirSync(path.join(workflowDir, 'takt'), { recursive: true });
    fs.writeFileSync(path.join(workflowDir, 'default.yaml'), [
      'name: default',
      'initial_step: delegate',
      'max_steps: 5',
      'steps:',
      '  - name: delegate',
      '    kind: workflow_call',
      '    call: takt/coding',
      '    rules:',
      '      - condition: COMPLETE',
      '        next: COMPLETE',
    ].join('\n'));
    fs.writeFileSync(path.join(workflowDir, 'takt', 'coding.yaml'), [
      'name: takt/coding',
      'subworkflow:',
      '  callable: true',
      'initial_step: delegate_review',
      'max_steps: 5',
      'steps:',
      '  - name: delegate_review',
      '    kind: workflow_call',
      '    call: takt/review-loop',
      '    rules:',
      '      - condition: COMPLETE',
      '        next: COMPLETE',
    ].join('\n'));
    fs.writeFileSync(path.join(workflowDir, 'takt', 'review-loop.yaml'), [
      'name: takt/review-loop',
      'subworkflow:',
      '  callable: true',
      'initial_step: fix',
      'max_steps: 5',
      'steps:',
      '  - name: fix',
      '    persona: fixer',
      '    instruction: Fix',
      '    rules:',
      '      - condition: done',
      '        next: COMPLETE',
    ].join('\n'));

    const resumePoint = {
      version: 2 as const,
      stack: [
        {
          workflow: 'default',
          workflow_ref: projectWorkflowRef(root, 'default.yaml'),
          step: 'delegate',
          kind: 'workflow_call' as const,
          occurrence: 1,
          call_instance: 1,
        },
        {
          workflow: 'takt/coding',
          workflow_ref: projectWorkflowRef(root, 'takt/coding.yaml'),
          step: 'delegate_review',
          kind: 'workflow_call' as const,
          occurrence: 1,
          call_instance: 1,
        },
        {
          workflow: 'takt/review-loop',
          workflow_ref: projectWorkflowRef(root, 'takt/review-loop.yaml'),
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
    const task = createTask({
      data: ({
        task: 'Run task',
        resume_point: resumePoint,
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow(/takt\/review-loop\/review.*step not found/);
  });

  it.each(['terminal', 'silent'] as const)('should reject an invalid resume_point despite a valid start_step in %s mode', async (outputMode) => {
    const root = createTempProjectDir();
    const workflowDir = path.join(root, '.takt', 'workflows');
    fs.mkdirSync(workflowDir, { recursive: true });
    fs.writeFileSync(path.join(workflowDir, 'default.yaml'), [
      'name: default',
      'initial_step: implement',
      'max_steps: 5',
      'steps:',
      '  - name: implement',
      '    persona: coder',
      '    instruction: Implement',
      '    rules:',
      '      - condition: done',
      '        next: COMPLETE',
    ].join('\n'));

    const task = createTask({
      data: ({
        task: 'Run task',
        start_step: 'implement',
        resume_point: {
          version: 2,
          stack: [
            { workflow: 'default', workflow_ref: 'default', step: 'delegate', kind: 'workflow_call', occurrence: 1, call_instance: 1 },
            { workflow: 'takt/coding', workflow_ref: 'takt/coding', step: 'review', kind: 'agent', occurrence: 1 },
          ],
          iteration: 7,
          elapsed_ms: 183245,
          workflow_call_invocations: {},
          workflow_step_participations: {},
        },
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    await expect(resolveTaskExecution(task, root, undefined, { outputMode })).rejects.toThrow();
  });

  it('should reject saved resume information when the workflow cannot be loaded', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const task = createTask({ data: {
      task: 'Reject missing retry workflow',
      workflow: 'missing-retry-workflow',
      start_step: 'plan',
      resume_point: {
        version: 2,
        stack: [{ workflow: 'missing-retry-workflow', workflow_ref: 'missing-retry-workflow', step: 'reviewers', kind: 'agent', occurrence: 1 }],
        iteration: 2,
        elapsed_ms: 100,
        workflow_call_invocations: {},
        workflow_step_participations: {},
      },
    } });

    await expect(resolveTaskExecution(task, root)).rejects.toThrow();
  });


  it('should resolve issue-bearing task spec without creating the run context', async () => {
    const root = createTempProjectDir();
    const taskDir = '.takt/tasks/issue-task-123';
    const sourceTaskDir = path.join(root, taskDir);
    const sourceOrderPath = path.join(sourceTaskDir, 'order.md');
    fs.mkdirSync(sourceTaskDir, { recursive: true });
    fs.writeFileSync(sourceOrderPath, '# task instruction');

    const task = createTask({
      taskDir,
      data: {
        task: 'Run issue task',
        issue: 12345,
        auto_pr: true,
      },
    });

    const result = await resolveTaskExecutionStrict(task, root);
    const expectedReportOrderPath = path.join(root, '.takt', 'runs', result.reportDirName, 'context', 'task', 'order.md');

    expect(result).toMatchObject({
      execCwd: root,
      workflowIdentifier: 'default',
      isWorktree: false,
      autoPr: true,
      draftPr: false,
      shouldPublishBranchToOrigin: true,
      issueNumber: 12345,
      taskSpec: {
        orderContent: '# task instruction',
        taskPrompt: expect.stringContaining(
          `Primary spec: \`.takt/runs/${result.reportDirName}/context/task/order.md\``,
        ),
      },
    });
    expect(result.reportDirName).not.toBe('issue-task-123');
    expect(fs.existsSync(expectedReportOrderPath)).toBe(false);
  });

  it('should resolve separate run identities for repeated task_dir execution without staging', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-16T01:02:03.000Z'));
    const root = createTempProjectDir();
    const taskDir = '.takt/tasks/reused-task-123';
    const sourceTaskDir = path.join(root, taskDir);
    fs.mkdirSync(sourceTaskDir, { recursive: true });
    fs.writeFileSync(path.join(sourceTaskDir, 'order.md'), '# reused task instruction');

    const task = createTask({
      taskDir,
      name: 'reused-task',
      content: 'Implement using only the files in the run context.',
      data: {
        task: 'Run reused task',
        workflow: 'default',
      },
    });
    vi.spyOn(Math, 'random')
      .mockReturnValueOnce(0.1)
      .mockReturnValueOnce(0.2)
      .mockReturnValue(0.1);

    const first = await resolveTaskExecutionStrict(task, root);
    const second = await resolveTaskExecutionStrict(task, root);

    expect(first.reportDirName).toContain('-reused-task-');
    expect(second.reportDirName).not.toBe('reused-task-123');
    expect(second.reportDirName).not.toBe(first.reportDirName);
    const other = await resolveTaskExecutionStrict({ ...task, name: 'other-task' }, root);
    expect(other.reportDirName).toContain('-other-task-');
    expect(other.reportDirName).not.toBe(first.reportDirName);
    expect(first.taskSpec?.orderContent).toBe('# reused task instruction');
    expect(second.taskSpec?.orderContent).toBe('# reused task instruction');
    expect(fs.existsSync(
      path.join(root, '.takt', 'runs', first.reportDirName),
    )).toBe(false);
    expect(fs.existsSync(
      path.join(root, '.takt', 'runs', second.reportDirName),
    )).toBe(false);
  });

  it('should resolve worktree task spec without staging before run reservation', async () => {
    const root = createTempProjectDir();
    const worktreePath = createTempProjectDir();
    const taskDir = '.takt/tasks/worktree-task-123';
    const sourceTaskDir = path.join(root, taskDir);
    const sourceOrderPath = path.join(sourceTaskDir, 'order.md');
    const orderContent = '# worktree task instruction';
    fs.mkdirSync(sourceTaskDir, { recursive: true });
    fs.writeFileSync(sourceOrderPath, orderContent);

    const task = createTask({
      slug: 'worktree-task-123',
      taskDir,
      data: ({
        task: 'Run worktree task',
        workflow: 'default',
        worktree: true,
        branch: 'feature/worktree-task-123',
        auto_pr: true,
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath: undefined,
      status: 'pending',
    });

    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'main',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: worktreePath,
      branch: 'feature/worktree-task-123',
    });

    const result = await resolveTaskExecutionStrict(task, root);
    const stagedOrderPath = path.join(worktreePath, '.takt', 'runs', result.reportDirName, 'context', 'task', 'order.md');

    expect(result).toMatchObject({
      execCwd: worktreePath,
      workflowIdentifier: 'default',
      isWorktree: true,
      autoPr: true,
      draftPr: false,
      shouldPublishBranchToOrigin: true,
      branch: 'feature/worktree-task-123',
      worktreePath,
      taskSpec: {
        orderContent,
        taskPrompt: expect.stringContaining(
          `Primary spec: \`.takt/runs/${result.reportDirName}/context/task/order.md\``,
        ),
      },
    });
    expect(result.reportDirName).not.toBe('worktree-task-123');
    expect(fs.existsSync(stagedOrderPath)).toBe(false);

    mockCreateSharedClone.mockRestore();
    mockResolveBaseBranch.mockRestore();
  });

  it('should sequence worktree reportDirName against existing run directories in execCwd', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-16T01:02:03.000Z'));
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const root = createTempProjectDir();
    const worktreePath = createTempProjectDir();
    const taskDir = '.takt/tasks/worktree-collision-task';
    const sourceTaskDir = path.join(root, taskDir);
    const orderContent = '# worktree collision instruction';
    const taskContent = 'Run worktree task';
    const taskName = 'worktree-collision-task';
    fs.mkdirSync(sourceTaskDir, { recursive: true });
    fs.writeFileSync(path.join(sourceTaskDir, 'order.md'), orderContent);

    const existingReportDirName = generateExecutionReportDir(worktreePath, taskName);
    fs.mkdirSync(path.join(worktreePath, '.takt', 'runs', existingReportDirName), { recursive: true });

    const task = createTask({
      name: taskName,
      slug: 'worktree-collision-task',
      content: taskContent,
      taskDir,
      data: ({
        task: taskContent,
        workflow: 'default',
        worktree: true,
        branch: 'feature/worktree-collision-task',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath: undefined,
      status: 'pending',
    });

    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'main',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: worktreePath,
      branch: 'feature/worktree-collision-task',
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.reportDirName).toBe(`${existingReportDirName}-2`);
    expect(fs.existsSync(path.join(worktreePath, '.takt', 'runs', existingReportDirName, 'context', 'task', 'order.md'))).toBe(false);
    expect(result.taskSpec?.orderContent).toBe(orderContent);
    expect(fs.existsSync(
      path.join(worktreePath, '.takt', 'runs', result.reportDirName),
    )).toBe(false);

    mockCreateSharedClone.mockRestore();
    mockResolveBaseBranch.mockRestore();
  });

  it('should reject symlinked order.md before staging task context', async () => {
    const root = createTempProjectDir();
    const taskDir = '.takt/tasks/symlink-task-123';
    const sourceTaskDir = path.join(root, taskDir);
    const linkedOrderPath = path.join(root, 'shared-order.md');
    const orderContent = '# symlink task instruction';
    fs.mkdirSync(sourceTaskDir, { recursive: true });
    fs.writeFileSync(linkedOrderPath, orderContent);
    fs.symlinkSync(linkedOrderPath, path.join(sourceTaskDir, 'order.md'));

    const task = createTask({
      taskDir,
      data: ({
        task: 'Run symlink task',
        workflow: 'default',
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow(
      `Task spec file must be a regular file: ${path.join(sourceTaskDir, 'order.md')}`,
    );
    expect(fs.existsSync(path.join(root, '.takt', 'runs', 'symlink-task-123'))).toBe(false);
  });

  it('should not read run context order content when task_dir is absent', async () => {
    const root = createTempProjectDir();
    const readRunContextOrderContentSpy = vi.spyOn(runOrderContent, 'readRunContextOrderContent');
    const task = createTask({
      content: 'Run task without task_dir',
      data: ({
        task: 'Run task without task_dir',
        workflow: 'default',
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.taskSpec).toBeUndefined();
    expect(readRunContextOrderContentSpy).not.toHaveBeenCalled();
    readRunContextOrderContentSpy.mockRestore();
  });

  it('should pass base_branch to shared clone options when worktree task has base_branch', async () => {
    const root = createTempProjectDir();
    const taskData = {
      task: 'Run task with base branch',
      worktree: true,
      branch: 'feature/base-branch',
      base_branch: 'release/main',
    };
    const task = createTask({
      data: ({
        ...taskData,
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath: undefined,
      status: 'pending',
    });

    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'release/main',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: '/tmp/shared-clone',
      branch: 'feature/base-branch',
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(mockResolveBaseBranch).toHaveBeenCalledWith(root, 'release/main');
    expect(mockCreateSharedClone).toHaveBeenCalledWith(
      root,
      expect.objectContaining({
        worktree: true,
        branch: 'feature/base-branch',
        baseBranch: 'release/main',
      }),
      undefined,
    );
    expect(result.baseBranch).toBe('release/main');

    mockCreateSharedClone.mockRestore();
    mockResolveBaseBranch.mockRestore();
  });

  it('should materialize and propagate exact PR diff refs for a worktree task', async () => {
    const root = createTempProjectDir();
    const worktreePath = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Review the PR changes',
        workflow: 'default',
        worktree: true,
        source: 'pr_review',
        pr_number: 938,
        branch: 'feature/pr-context',
        base_branch: 'release/2026.07',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath: undefined,
    });
    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'release/2026.07',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: worktreePath,
      branch: 'feature/pr-context',
      pullRequestBaseRef: 'refs/takt/pr-base/release/2026.07',
      pullRequestHeadRef: 'refs/heads/feature/pr-context',
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(mockCreateSharedClone).toHaveBeenCalledWith(
      root,
      expect.objectContaining({
        branch: 'feature/pr-context',
        baseBranch: 'release/2026.07',
        pullRequestBaseBranch: 'release/2026.07',
      }),
      undefined,
    );
    expect(result.prContext).toMatchObject({
      baseDiffRef: 'refs/takt/pr-base/release/2026.07',
      headDiffRef: 'refs/heads/feature/pr-context',
    });
    expect(mockResolveBaseBranch).not.toHaveBeenCalled();
  });

  it('should reject a reused PR worktree whose local head ref is missing', async () => {
    const root = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'pr-task');
    fs.mkdirSync(worktreePath, { recursive: true });
    const task = createTask({
      data: ({
        task: 'Review the PR changes',
        workflow: 'default',
        worktree: true,
        source: 'pr_review',
        pr_number: 938,
        branch: 'feature/pr-context',
        base_branch: 'release/2026.07',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
    });
    const materializeSpy = vi.spyOn(infraTask, 'materializePullRequestBase').mockReturnValue(
      'refs/takt/pr-base/release/2026.07',
    );
    vi.spyOn(infraTask, 'getCurrentBranch').mockReturnValue('feature/pr-context');
    vi.spyOn(infraTask, 'localBranchExists').mockReturnValue(false);

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow(
      'PR review task "task-name" worktree is missing head ref refs/heads/feature/pr-context.',
    );
    expect(materializeSpy).not.toHaveBeenCalled();
  });

  it('should reject a reused PR worktree checked out on a different branch', async () => {
    const root = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'pr-task');
    fs.mkdirSync(worktreePath, { recursive: true });
    const task = createTask({
      data: ({
        task: 'Review the PR changes',
        workflow: 'default',
        worktree: true,
        source: 'pr_review',
        pr_number: 938,
        branch: 'feature/pr-context',
        base_branch: 'release/2026.07',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
    });
    const materializeSpy = vi.spyOn(infraTask, 'materializePullRequestBase');
    vi.spyOn(infraTask, 'getCurrentBranch').mockReturnValue('main');

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow(
      'PR review task "task-name" worktree is checked out on "main", expected "feature/pr-context".',
    );
    expect(materializeSpy).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'pr_number',
      taskContext: {
        branch: 'feature/saved-branch',
        baseBranch: 'release/saved-base',
        prNumber: 938,
      },
      message: 'PR review task "task-name" cannot override saved pr_number 100 with runtime taskContext.prNumber 938.',
    },
    {
      label: 'branch',
      taskContext: {
        branch: 'feature/runtime-branch',
        baseBranch: 'release/saved-base',
        prNumber: 100,
      },
      message: 'PR review task "task-name" cannot override saved branch "feature/saved-branch" with runtime taskContext.branch "feature/runtime-branch".',
    },
    {
      label: 'base_branch',
      taskContext: {
        branch: 'feature/saved-branch',
        baseBranch: 'release/runtime-base',
        prNumber: 100,
      },
      message: 'PR review task "task-name" cannot override saved base_branch "release/saved-base" with runtime taskContext.baseBranch "release/runtime-base".',
    },
  ])('should reject a runtime $label that conflicts with saved PR review metadata', async ({
    taskContext,
    message,
  }) => {
    const root = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Run task with runtime context',
        worktree: true,
        branch: 'feature/saved-branch',
        base_branch: 'release/saved-base',
        source: 'pr_review',
        pr_number: 100,
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath: undefined,
      status: 'pending',
    });

    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: '/tmp/shared-clone',
      branch: 'takt/938/add-mcp',
    });

    await expect(resolveTaskExecution(task, root, undefined, {
      taskContext,
    })).rejects.toThrow(message);
    expect(mockCreateSharedClone).not.toHaveBeenCalled();

    mockCreateSharedClone.mockRestore();
  });

  it('should normalize a saved PR review task into prompt context', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Review the PR changes',
        workflow: 'default',
        source: 'pr_review',
        pr_number: 938,
        base_branch: 'release/2026.07',
        branch: 'feature/pr-context',
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result).toMatchObject({
      branch: 'feature/pr-context',
      baseBranch: 'release/2026.07',
      prNumber: 938,
      prContext: {
        source: 'pr_review',
        prNumber: 938,
        baseBranch: 'release/2026.07',
        headBranch: 'feature/pr-context',
        baseBranchSource: 'pull_request',
      },
    });
  });

  it('should reject a PR review task without a head branch', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Review the PR changes',
        workflow: 'default',
        source: 'pr_review',
        pr_number: 938,
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow(
      /branch is required when source is \\"pr_review\\"/,
    );
  });

  it('should reject a PR review task with an empty head branch', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Review the PR changes',
        workflow: 'default',
        source: 'pr_review',
        pr_number: 938,
        branch: '',
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow(
      'branch must be a non-empty branch name without surrounding whitespace.',
    );
  });

  it.each([
    [
      '   ',
      'branch must be a non-empty branch name without surrounding whitespace.',
    ],
    [
      'HEAD',
      'branch must be a branch name, not a pseudo-ref: HEAD',
    ],
  ])('should reject a PR review task with invalid head branch %s', async (branch, message) => {
    const root = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Review the PR changes',
        workflow: 'default',
        source: 'pr_review',
        pr_number: 938,
        branch,
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow(message);
  });

  it.each(['refs/heads/feature/pr-context', 'origin/feature/pr-context'])(
    'should accept the Git-valid short PR branch name %s',
    async (branch) => {
      const root = createTempProjectDir();
      const task = createTask({
        data: ({
          task: 'Review the PR changes',
          workflow: 'default',
          source: 'pr_review',
          pr_number: 938,
          branch,
        } as unknown) as NonNullable<TaskInfo['data']>,
      });

      await expect(resolveTaskExecutionStrict(task, root)).resolves.toMatchObject({
        branch,
        prContext: { headBranch: branch },
      });
    },
  );

  it('should record default branch fallback in PR prompt context only when saved base is missing', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Review the PR changes',
        workflow: 'default',
        source: 'pr_review',
        pr_number: 938,
        branch: 'feature/pr-context',
      } as unknown) as NonNullable<TaskInfo['data']>,
    });
    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({ branch: 'main' });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.prContext).toEqual({
      source: 'pr_review',
      prNumber: 938,
      baseBranch: 'main',
      headBranch: 'feature/pr-context',
      baseBranchSource: 'default_branch_fallback',
    });
    expect(mockResolveBaseBranch).toHaveBeenCalledWith(root);
  });

  it('should resolve saved context_pr_number as runtime PR context when no override is provided', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Run task with saved PR context',
        workflow: 'default',
        context_pr_number: 938,
      } as unknown) as NonNullable<TaskInfo['data']>,
      status: 'pending',
    });

    const result = await resolveTaskExecution(task, root);

    expect(result.prNumber).toBe(938);
    expect(result.prContext).toBeUndefined();
  });

  it('should prefer runtime prNumber over saved context_pr_number', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Run task with saved and runtime PR context',
        workflow: 'default',
        context_pr_number: 100,
      } as unknown) as NonNullable<TaskInfo['data']>,
      status: 'pending',
    });

    const result = await resolveTaskExecution(task, root, undefined, {
      taskContext: {
        prNumber: 938,
      },
    });

    expect(result.prNumber).toBe(938);
  });

  it('clone の保存通知が失敗したら作成済みの clone とメタデータを削除して元の例外を返す', async () => {
    const root = createTempProjectDir();
    const clonePath = path.join(root, 'clone');
    fs.mkdirSync(clonePath);
    fs.writeFileSync(path.join(clonePath, 'created.txt'), 'clone contents');
    const branch = 'feature/save-failure';
    infraTask.saveCloneMeta(root, branch, clonePath);
    const metaPath = getCloneMetaPath(root, branch);
    expect(fs.existsSync(metaPath)).toBe(true);
    vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({ branch: 'main' });
    vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({ path: clonePath, branch });
    const task = createTask({ slug: 'save-failure', data: { task: 'Run task', workflow: 'default', worktree: true, branch } });
    const error = new Error('Task record could not be saved');
    const onCloneCreated = vi.fn(() => { throw error; });

    await expect(resolveTaskExecution(task, root, undefined, { outputMode: 'silent', onCloneCreated })).rejects.toBe(error);

    expect(onCloneCreated).toHaveBeenCalledWith({ path: clonePath, branch });
    expect(fs.existsSync(clonePath)).toBe(false);
    expect(fs.existsSync(metaPath)).toBe(false);
  });

  it('should forward abortSignal to shared clone creation', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      slug: 'abortable-clone',
      data: ({
        task: 'Run abortable clone task',
        worktree: true,
        branch: 'feature/abortable-clone',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath: undefined,
      status: 'pending',
    });
    const abortController = new AbortController();

    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'main',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: '/tmp/shared-clone',
      branch: 'feature/abortable-clone',
    });

    await resolveTaskExecution(task, root, abortController.signal);

    expect(mockCreateSharedClone).toHaveBeenCalledWith(
      root,
      expect.objectContaining({
        worktree: true,
        branch: 'feature/abortable-clone',
        taskSlug: 'abortable-clone',
      }),
      abortController.signal,
    );

    mockCreateSharedClone.mockRestore();
    mockResolveBaseBranch.mockRestore();
  });

  it('should prefer base_branch over legacy baseBranch when both are present', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      slug: 'prefer-base-branch',
      data: ({
        task: 'Run task with both base branch fields',
        worktree: true,
        branch: 'feature/base-branch',
        base_branch: 'release/main',
        baseBranch: 'legacy/main',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath: undefined,
      status: 'pending',
    });

    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'release/main',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: '/tmp/shared-clone',
      branch: 'feature/base-branch',
    });

    const result = await resolveTaskExecutionStrict(task, root);
    const cloneOptions = mockCreateSharedClone.mock.calls[0]?.[1] as Record<string, unknown> | undefined;

    expect(mockResolveBaseBranch).toHaveBeenCalledWith(root, 'release/main');
    expect(cloneOptions).toBeDefined();
    expect(cloneOptions).toMatchObject({
      worktree: true,
      branch: 'feature/base-branch',
      taskSlug: 'prefer-base-branch',
      baseBranch: 'release/main',
    });
    expect(cloneOptions).not.toMatchObject({ baseBranch: 'legacy/main' });
    expect(result.baseBranch).toBe('release/main');

    mockCreateSharedClone.mockRestore();
    mockResolveBaseBranch.mockRestore();
  });

  it('should ignore legacy baseBranch field when base_branch is not set', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      slug: 'legacy-base-branch',
      data: ({
        task: 'Run task with legacy baseBranch',
        worktree: true,
        branch: 'feature/base-branch',
        baseBranch: 'legacy/main',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath: undefined,
      status: 'pending',
    });

    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'develop',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: '/tmp/shared-clone',
      branch: 'feature/base-branch',
    });

    const result = await resolveTaskExecutionStrict(task, root);
    const cloneOptions = mockCreateSharedClone.mock.calls[0]?.[1] as Record<string, unknown> | undefined;

    expect(mockResolveBaseBranch).toHaveBeenCalledWith(root, undefined);
    expect(cloneOptions).toBeDefined();
    expect(cloneOptions).toMatchObject({
      worktree: true,
      branch: 'feature/base-branch',
      taskSlug: 'legacy-base-branch',
    });
    expect(cloneOptions).not.toHaveProperty('baseBranch');
    expect(result.baseBranch).toBe('develop');

    mockCreateSharedClone.mockRestore();
    mockResolveBaseBranch.mockRestore();
  });

  it('should preserve base_branch when reusing an existing worktree path', async () => {
    const root = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    const task = createTask({
      data: ({
        task: 'Run task with base branch',
        worktree: true,
        branch: 'feature/base-branch',
        base_branch: 'release/main',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'release/main',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: worktreePath,
      branch: 'feature/base-branch',
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.execCwd).toBe(worktreePath);
    expect(result.isWorktree).toBe(true);
    expect(result.baseBranch).toBe('release/main');
    expect(mockCreateSharedClone).not.toHaveBeenCalled();

    mockCreateSharedClone.mockRestore();
    mockResolveBaseBranch.mockRestore();
  });

  it('should allow runtime branch override when reused worktree metadata has no saved branch', async () => {
    const root = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    const task = createTask({
      data: ({
        task: 'Run task with reused worktree and runtime branch',
        worktree: true,
        base_branch: 'release/main',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: '/tmp/new-clone',
      branch: 'takt/938/add-mcp',
    });

    const result = await resolveTaskExecution(task, root, undefined, {
      taskContext: {
        branch: 'takt/938/add-mcp',
      },
    });

    expect(result.execCwd).toBe(worktreePath);
    expect(result.isWorktree).toBe(true);
    expect(result.branch).toBeUndefined();
    expect(mockCreateSharedClone).not.toHaveBeenCalled();

    mockCreateSharedClone.mockRestore();
    branchExistsSpy.mockRestore();
  });

  it('should reject runtime branch override that conflicts with a reused worktree branch', async () => {
    const root = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    const task = createTask({
      data: ({
        task: 'Run task with saved worktree branch',
        worktree: true,
        branch: 'feature/saved-branch',
        base_branch: 'release/main',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: '/tmp/new-clone',
      branch: 'takt/938/add-mcp',
    });

    await expect(resolveTaskExecution(task, root, undefined, {
      taskContext: {
        branch: 'takt/938/add-mcp',
      },
    })).rejects.toThrow(
      `Task "task-name" has existing worktree ${worktreePath} for branch "feature/saved-branch", but runtime taskContext.branch is "takt/938/add-mcp".`,
    );
    expect(mockCreateSharedClone).not.toHaveBeenCalled();

    mockCreateSharedClone.mockRestore();
    branchExistsSpy.mockRestore();
  });

  it('should reject runtime baseBranch override that conflicts with reused worktree metadata', async () => {
    const root = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    const task = createTask({
      data: ({
        task: 'Run task with saved worktree base branch',
        worktree: true,
        branch: 'feature/saved-branch',
        base_branch: 'release/main',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: '/tmp/new-clone',
      branch: 'feature/saved-branch',
    });

    await expect(resolveTaskExecution(task, root, undefined, {
      taskContext: {
        branch: 'feature/saved-branch',
        baseBranch: 'main',
      },
    })).rejects.toThrow(
      `Task "task-name" has existing worktree ${worktreePath} with base_branch "release/main", but runtime taskContext.baseBranch is "main".`,
    );
    expect(mockCreateSharedClone).not.toHaveBeenCalled();

    mockCreateSharedClone.mockRestore();
    branchExistsSpy.mockRestore();
  });

  it('should allow runtime baseBranch override when reused worktree metadata has no saved base_branch', async () => {
    const root = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    const task = createTask({
      data: ({
        task: 'Run task with unsaved worktree base branch',
        worktree: true,
        branch: 'feature/saved-branch',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: '/tmp/new-clone',
      branch: 'feature/saved-branch',
    });

    const result = await resolveTaskExecution(task, root, undefined, {
      taskContext: {
        branch: 'feature/saved-branch',
        baseBranch: 'main',
      },
    });

    expect(result.execCwd).toBe(worktreePath);
    expect(result.baseBranch).toBe('main');
    expect(mockCreateSharedClone).not.toHaveBeenCalled();

    mockCreateSharedClone.mockRestore();
    branchExistsSpy.mockRestore();
  });

  it('should prefer base_branch over legacy baseBranch when reusing an existing worktree path', async () => {
    const root = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    const task = createTask({
      data: ({
        task: 'Run task with both base branch fields',
        worktree: true,
        branch: 'feature/base-branch',
        base_branch: 'release/main',
        baseBranch: 'legacy/main',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'release/main',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: worktreePath,
      branch: 'feature/base-branch',
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(mockResolveBaseBranch).toHaveBeenCalledWith(root, 'release/main');
    expect(mockCreateSharedClone).not.toHaveBeenCalled();
    expect(result.execCwd).toBe(worktreePath);
    expect(result.isWorktree).toBe(true);
    expect(result.baseBranch).toBe('release/main');

    mockCreateSharedClone.mockRestore();
    mockResolveBaseBranch.mockRestore();
  });

  it('should ignore legacy baseBranch when reusing an existing worktree path', async () => {
    const root = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    const task = createTask({
      data: ({
        task: 'Run task with legacy base branch',
        worktree: true,
        branch: 'feature/base-branch',
        baseBranch: 'legacy/main',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'develop',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: worktreePath,
      branch: 'feature/base-branch',
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(mockResolveBaseBranch).toHaveBeenCalledWith(root, undefined);
    expect(mockCreateSharedClone).not.toHaveBeenCalled();
    expect(result.execCwd).toBe(worktreePath);
    expect(result.isWorktree).toBe(true);
    expect(result.baseBranch).toBe('develop');

    mockCreateSharedClone.mockRestore();
    mockResolveBaseBranch.mockRestore();
  });

  it('should not reuse existing worktree path outside clone base directory', async () => {
    const root = createTempProjectDir();
    const outsidePath = path.join(os.tmpdir(), `takt-outside-${Date.now()}`);
    fs.mkdirSync(outsidePath, { recursive: true });

    const task = createTask({
      data: ({
        task: 'Run task with untrusted worktree path',
        worktree: true,
        branch: 'feature/outside-worktree',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath: outsidePath,
      status: 'pending',
    });

    const safeClonePath = path.join(root, '.takt', 'worktrees', 'safe-clone');
    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'main',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: safeClonePath,
      branch: 'feature/outside-worktree',
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(mockCreateSharedClone).toHaveBeenCalled();
    expect(result.execCwd).toBe(safeClonePath);
    expect(result.worktreePath).toBe(safeClonePath);
    expect(result.isWorktree).toBe(true);

    mockCreateSharedClone.mockRestore();
    mockResolveBaseBranch.mockRestore();
    fs.rmSync(outsidePath, { recursive: true, force: true });
  });

  it('should not reuse a symlinked worktree path that resolves outside clone base directory', async () => {
    const root = createTempProjectDir();
    const outsidePath = createTempProjectDir();
    const worktreeLinkPath = path.join(root, '.takt', 'worktrees', 'linked-worktree');
    fs.mkdirSync(path.dirname(worktreeLinkPath), { recursive: true });
    fs.symlinkSync(outsidePath, worktreeLinkPath, 'dir');

    const task = createTask({
      data: ({
        task: 'Run task with symlinked worktree path',
        worktree: true,
        branch: 'feature/symlink-worktree',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath: worktreeLinkPath,
      status: 'pending',
    });

    const safeClonePath = path.join(root, '.takt', 'worktrees', 'safe-clone');
    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'main',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: safeClonePath,
      branch: 'feature/symlink-worktree',
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(mockCreateSharedClone).toHaveBeenCalled();
    expect(result.execCwd).toBe(safeClonePath);
    expect(result.worktreePath).toBe(safeClonePath);
    expect(result.isWorktree).toBe(true);

    mockCreateSharedClone.mockRestore();
    mockResolveBaseBranch.mockRestore();
  });

  it('should reuse existing worktree path within clone base directory', async () => {
    const root = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    const task = createTask({
      data: ({
        task: 'Run task with safe worktree path',
        worktree: true,
        branch: 'feature/safe-worktree',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    const mockResolveBaseBranch = vi.spyOn(infraTask, 'resolveBaseBranch').mockReturnValue({
      branch: 'main',
    });
    const mockCreateSharedClone = vi.spyOn(infraTask, 'createSharedCloneAbortable').mockResolvedValue({
      path: worktreePath,
      branch: 'feature/safe-worktree',
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(mockCreateSharedClone).not.toHaveBeenCalled();
    expect(result.execCwd).toBe(worktreePath);
    expect(result.worktreePath).toBe(worktreePath);
    expect(result.isWorktree).toBe(true);

    mockCreateSharedClone.mockRestore();
    mockResolveBaseBranch.mockRestore();
  });

  it('should sync project-local .takt resources into a reused worktree by default', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    writeTaktFile(root, 'config.yaml', 'language: ja\n');
    writeTaktFile(root, 'workflows/default.yaml', 'name: root-default\n');
    writeTaktFile(root, 'facets/output-contracts/summary.md', '# root summary\n');
    writeTaktFile(worktreePath, 'config.yaml', 'language: en\n');
    writeTaktFile(worktreePath, 'workflows/default.yaml', 'name: stale-default\n');
    writeTaktFile(worktreePath, 'facets/output-contracts/summary.md', '# stale summary\n');
    writeTaktFile(worktreePath, 'runs/keep/log.md', 'keep runtime log\n');

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const task = createTask({
      data: ({
        task: 'Run task with synced worktree',
        worktree: true,
        branch: 'feature/retry-sync',
        retry_note: 'retry with latest takt',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.execCwd).toBe(worktreePath);
    expect(result.worktreePath).toBe(worktreePath);
    expect(result.isWorktree).toBe(true);
    expect(readTaktFile(worktreePath, 'config.yaml')).toBe('language: ja\n');
    expect(readTaktFile(worktreePath, 'workflows/default.yaml')).toBe('name: root-default\n');
    expect(readTaktFile(worktreePath, 'facets/output-contracts/summary.md')).toBe('# root summary\n');
    expect(readTaktFile(worktreePath, 'runs/keep/log.md')).toBe('keep runtime log\n');

    branchExistsSpy.mockRestore();
  });

  it('should remove deleted project-local .takt resources from a reused worktree without deleting runtime data', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    writeTaktFile(root, 'config.yaml', 'language: ja\n');
    writeTaktFile(root, 'facets/personas/coder.md', 'You are root coder.\n');
    writeTaktFile(worktreePath, 'workflows/stale.yaml', 'name: stale\n');
    writeTaktFile(worktreePath, 'facets/personas/legacy.md', 'legacy persona\n');
    writeTaktFile(worktreePath, 'runs/existing/log.md', 'keep run history\n');
    writeTaktFile(worktreePath, 'tasks/existing.yaml', 'keep queued task\n');
    writeTaktFile(worktreePath, 'worktree-sessions/existing.json', '{"session":"keep"}\n');

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const task = createTask({
      data: ({
        task: 'Run task with synced worktree',
        worktree: true,
        branch: 'feature/retry-sync',
        retry_note: 'retry with latest takt',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
    });

    await resolveTaskExecutionStrict(task, root);

    expect(fs.existsSync(path.join(worktreePath, '.takt', 'workflows', 'stale.yaml'))).toBe(false);
    expect(fs.existsSync(path.join(worktreePath, '.takt', 'facets', 'personas', 'legacy.md'))).toBe(false);
    expect(readTaktFile(worktreePath, 'facets/personas/coder.md')).toBe('You are root coder.\n');
    expect(readTaktFile(worktreePath, 'runs/existing/log.md')).toBe('keep run history\n');
    expect(readTaktFile(worktreePath, 'tasks/existing.yaml')).toBe('keep queued task\n');
    expect(readTaktFile(worktreePath, 'worktree-sessions/existing.json')).toBe('{"session":"keep"}\n');

    branchExistsSpy.mockRestore();
  });

  it('should remove synced .takt resources from a reused worktree when the project-local .takt has no syncable resources', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    writeTaktFile(worktreePath, 'config.yaml', 'language: en\n');
    writeTaktFile(worktreePath, 'workflows/stale.yaml', 'name: stale\n');
    writeTaktFile(worktreePath, 'facets/personas/legacy.md', 'legacy persona\n');
    writeTaktFile(worktreePath, 'runs/existing/log.md', 'keep run history\n');
    writeTaktFile(worktreePath, 'tasks/existing.yaml', 'keep queued task\n');
    writeTaktFile(worktreePath, 'worktree-sessions/existing.json', '{"session":"keep"}\n');

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const task = createTask({
      data: ({
        task: 'Run task with synced worktree',
        worktree: true,
        branch: 'feature/retry-sync',
        retry_note: 'retry with latest takt',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
    });

    await resolveTaskExecutionStrict(task, root);

    expect(fs.existsSync(path.join(worktreePath, '.takt', 'config.yaml'))).toBe(false);
    expect(fs.existsSync(path.join(worktreePath, '.takt', 'workflows', 'stale.yaml'))).toBe(false);
    expect(fs.existsSync(path.join(worktreePath, '.takt', 'facets', 'personas', 'legacy.md'))).toBe(false);
    expect(readTaktFile(worktreePath, 'runs/existing/log.md')).toBe('keep run history\n');
    expect(readTaktFile(worktreePath, 'tasks/existing.yaml')).toBe('keep queued task\n');
    expect(readTaktFile(worktreePath, 'worktree-sessions/existing.json')).toBe('{"session":"keep"}\n');

    branchExistsSpy.mockRestore();
  });

  it('should sync project-local .takt resources for a reused worktree re-execution started from start_step', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    writeTaktFile(root, 'config.yaml', 'language: ja\n');
    writeTaktFile(root, 'workflows/default.yaml', 'name: root-default\n');
    writeTaktFile(worktreePath, 'config.yaml', 'language: en\n');
    writeTaktFile(worktreePath, 'workflows/default.yaml', 'name: stale-default\n');
    writeTaktFile(worktreePath, 'runs/existing/log.md', 'keep run history\n');
    writeTaktFile(worktreePath, 'tasks/existing.yaml', 'keep queued task\n');
    writeTaktFile(worktreePath, 'worktree-sessions/existing.json', '{"session":"keep"}\n');

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const task = createTask({
      data: ({
        task: 'Run task with start_step retry',
        worktree: true,
        branch: 'feature/retry-sync',
        start_step: 'implement',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    await resolveTaskExecutionStrict(task, root);

    expect(readTaktFile(worktreePath, 'config.yaml')).toBe('language: ja\n');
    expect(readTaktFile(worktreePath, 'workflows/default.yaml')).toBe('name: root-default\n');
    expect(readTaktFile(worktreePath, 'runs/existing/log.md')).toBe('keep run history\n');
    expect(readTaktFile(worktreePath, 'tasks/existing.yaml')).toBe('keep queued task\n');
    expect(readTaktFile(worktreePath, 'worktree-sessions/existing.json')).toBe('{"session":"keep"}\n');

    branchExistsSpy.mockRestore();
  });

  it('should sync project-local .takt resources for a reused worktree re-execution resumed from resume_point', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    writeTaktFile(root, 'config.yaml', 'language: ja\n');
    writeTaktFile(root, 'facets/personas/coder.md', 'You are root coder.\n');
    writeTaktFile(worktreePath, 'config.yaml', 'language: en\n');
    writeTaktFile(worktreePath, 'facets/personas/coder.md', 'You are stale coder.\n');
    writeTaktFile(worktreePath, 'runs/existing/log.md', 'keep run history\n');
    writeTaktFile(worktreePath, 'tasks/existing.yaml', 'keep queued task\n');
    writeTaktFile(worktreePath, 'worktree-sessions/existing.json', '{"session":"keep"}\n');

    const workflowDefinition = [
      'name: default',
      'initial_step: fix',
      'steps:',
      '  - name: fix',
      '    persona: coder',
      '    instruction: Fix',
    ].join('\n');
    writeTaktFile(root, 'workflows/default.yaml', workflowDefinition);
    writeTaktFile(worktreePath, 'workflows/default.yaml', workflowDefinition);
    const workflow = loadWorkflowByIdentifier('default', root, { lookupCwd: worktreePath });
    if (workflow === null) {
      throw new Error('Expected retry workflow');
    }

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const task = createTask({
      data: ({
        task: 'Run task with resume_point retry',
        worktree: true,
        branch: 'feature/retry-sync',
        resume_point: {
          version: 2,
          stack: [
            buildWorkflowResumePointEntry(workflow, 'fix', 'agent', 1),
          ],
          iteration: 3,
          elapsed_ms: 1200,
          workflow_call_invocations: {},
          workflow_step_participations: {},
        },
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    await resolveTaskExecutionStrict(task, root);

    expect(readTaktFile(worktreePath, 'config.yaml')).toBe('language: ja\n');
    expect(readTaktFile(worktreePath, 'facets/personas/coder.md')).toBe('You are root coder.\n');
    expect(readTaktFile(worktreePath, 'runs/existing/log.md')).toBe('keep run history\n');
    expect(readTaktFile(worktreePath, 'tasks/existing.yaml')).toBe('keep queued task\n');
    expect(readTaktFile(worktreePath, 'worktree-sessions/existing.json')).toBe('{"session":"keep"}\n');

    branchExistsSpy.mockRestore();
  });

  it('should sync project-local .takt resources when a reused worktree re-executes with only restart_point', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });
    const rootWorkflow = [
      'name: root-default',
      'initial_step: implement',
      'max_steps: 3',
      'steps:',
      '  - name: implement',
      '    persona: coder',
      '    instruction: Implement',
    ].join('\n');
    const staleWorkflow = rootWorkflow.replace('instruction: Implement', 'instruction: Stale');

    writeTaktFile(root, 'config.yaml', 'language: ja\n');
    writeTaktFile(root, 'workflows/default.yaml', rootWorkflow);
    writeTaktFile(worktreePath, 'config.yaml', 'language: en\n');
    writeTaktFile(worktreePath, 'workflows/default.yaml', staleWorkflow);
    const workflow = loadWorkflowByIdentifier('default', root);
    if (workflow === null) {
      throw new Error('Expected root workflow');
    }

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const task = createTask({
      data: ({
        task: 'Run task with restart_point retry',
        worktree: true,
        branch: 'feature/retry-sync',
        workflow: 'default',
        restart_point: {
          stack: [buildWorkflowRestartPointEntry(workflow, 'implement', 'agent')],
        },
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    await resolveTaskExecutionStrict(task, root);

    expect(readTaktFile(worktreePath, 'config.yaml')).toBe('language: ja\n');
    expect(readTaktFile(worktreePath, 'workflows/default.yaml')).toBe(rootWorkflow);

    branchExistsSpy.mockRestore();
  });

  it('should fail fast when syncing project-local .takt into a reused worktree fails', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const outsideRoot = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    const outsideWorkflowsDir = path.join(outsideRoot, 'outside-workflows');
    fs.mkdirSync(worktreePath, { recursive: true });

    writeTaktFile(root, 'config.yaml', 'language: ja\n');
    fs.mkdirSync(outsideWorkflowsDir, { recursive: true });
    fs.writeFileSync(path.join(outsideWorkflowsDir, 'outside.yaml'), 'outside workflow\n', 'utf-8');
    fs.symlinkSync(outsideWorkflowsDir, path.join(root, '.takt', 'workflows'));
    writeTaktFile(worktreePath, 'config.yaml', 'language: en\n');

    vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const task = createTask({
      data: ({
        task: 'Run task with sync failure',
        worktree: true,
        branch: 'feature/retry-sync',
        retry_note: 'retry with latest takt',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow('Refusing to sync symbolic link');
  });

  it('should fail fast when a project-local .takt sync source is a dangling symlink', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    const missingConfigTarget = path.join(root, 'missing-config.yaml');
    fs.mkdirSync(worktreePath, { recursive: true });

    fs.mkdirSync(path.join(root, '.takt'), { recursive: true });
    fs.symlinkSync(missingConfigTarget, path.join(root, '.takt', 'config.yaml'));
    writeTaktFile(worktreePath, 'config.yaml', 'language: en\n');

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const task = createTask({
      data: ({
        task: 'Run task with dangling source symlink',
        worktree: true,
        branch: 'feature/retry-sync',
        retry_note: 'retry with latest takt',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    await expect(resolveTaskExecutionStrict(task, root)).rejects.toThrow('Refusing to sync symbolic link');
    expect(readTaktFile(worktreePath, 'config.yaml')).toBe('language: en\n');

    branchExistsSpy.mockRestore();
  });

  it('should replace a symlinked config.yaml in a reused worktree without touching the linked file', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const outsideRoot = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    const outsideConfigPath = path.join(outsideRoot, 'outside-config.yaml');
    fs.mkdirSync(path.join(worktreePath, '.takt'), { recursive: true });
    fs.writeFileSync(outsideConfigPath, 'outside config\n', 'utf-8');

    writeTaktFile(root, 'config.yaml', 'language: ja\n');
    fs.symlinkSync(outsideConfigPath, path.join(worktreePath, '.takt', 'config.yaml'));

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const task = createTask({
      data: ({
        task: 'Run task with symlinked config',
        worktree: true,
        branch: 'feature/retry-sync',
        retry_note: 'retry with latest takt',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    await resolveTaskExecutionStrict(task, root);

    expect(fs.readFileSync(outsideConfigPath, 'utf-8')).toBe('outside config\n');
    expect(readTaktFile(worktreePath, 'config.yaml')).toBe('language: ja\n');
    expect(fs.lstatSync(path.join(worktreePath, '.takt', 'config.yaml')).isSymbolicLink()).toBe(false);

    branchExistsSpy.mockRestore();
  });

  it('should replace a symlinked workflows directory in a reused worktree without touching the linked directory', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const outsideRoot = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    const outsideWorkflowsDir = path.join(outsideRoot, 'outside-workflows');
    fs.mkdirSync(path.join(worktreePath, '.takt'), { recursive: true });
    fs.mkdirSync(outsideWorkflowsDir, { recursive: true });
    fs.writeFileSync(path.join(outsideWorkflowsDir, 'outside.yaml'), 'outside workflow\n', 'utf-8');

    writeTaktFile(root, 'workflows/default.yaml', 'name: root-default\n');
    fs.symlinkSync(outsideWorkflowsDir, path.join(worktreePath, '.takt', 'workflows'));

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const task = createTask({
      data: ({
        task: 'Run task with symlinked workflows',
        worktree: true,
        branch: 'feature/retry-sync',
        retry_note: 'retry with latest takt',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    await resolveTaskExecutionStrict(task, root);

    expect(fs.readFileSync(path.join(outsideWorkflowsDir, 'outside.yaml'), 'utf-8')).toBe('outside workflow\n');
    expect(readTaktFile(worktreePath, 'workflows/default.yaml')).toBe('name: root-default\n');
    expect(fs.lstatSync(path.join(worktreePath, '.takt', 'workflows')).isSymbolicLink()).toBe(false);

    branchExistsSpy.mockRestore();
  });

  it('should replace a symlinked .takt directory in a reused worktree without touching the linked directory', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const outsideRoot = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    const outsideTaktDir = path.join(outsideRoot, 'outside-takt');
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.mkdirSync(outsideTaktDir, { recursive: true });
    fs.writeFileSync(path.join(outsideTaktDir, 'outside.txt'), 'outside takt\n', 'utf-8');

    writeTaktFile(root, 'config.yaml', 'language: ja\n');
    fs.symlinkSync(outsideTaktDir, path.join(worktreePath, '.takt'));

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const task = createTask({
      data: ({
        task: 'Run task with symlinked takt dir',
        worktree: true,
        branch: 'feature/retry-sync',
        retry_note: 'retry with latest takt',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'pending',
    });

    await resolveTaskExecutionStrict(task, root);

    expect(fs.readFileSync(path.join(outsideTaktDir, 'outside.txt'), 'utf-8')).toBe('outside takt\n');
    expect(readTaktFile(worktreePath, 'config.yaml')).toBe('language: ja\n');
    expect(fs.lstatSync(path.join(worktreePath, '.takt')).isSymbolicLink()).toBe(false);

    branchExistsSpy.mockRestore();
  });

  it('should skip syncing a reused worktree when sync_project_local_takt_on_retry is disabled in project config', async () => {
    const root = createTempProjectDir();
    configureIsolatedGlobalConfig(root);
    const worktreePath = path.join(root, '.takt', 'worktrees', 'existing-safe-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });

    writeTaktFile(root, 'config.yaml', ['language: ja', 'sync_project_local_takt_on_retry: false'].join('\n'));
    writeTaktFile(root, 'workflows/default.yaml', 'name: root-default\n');
    writeTaktFile(worktreePath, 'config.yaml', 'language: en\n');
    writeTaktFile(worktreePath, 'workflows/default.yaml', 'name: stale-default\n');

    const branchExistsSpy = vi.spyOn(infraTask, 'branchExists').mockReturnValue(true);
    const task = createTask({
      data: ({
        task: 'Run task with synced worktree',
        worktree: true,
        branch: 'feature/retry-sync',
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
      status: 'failed',
    });

    await resolveTaskExecutionStrict(task, root);

    expect(readTaktFile(worktreePath, 'config.yaml')).toBe('language: en\n');
    expect(readTaktFile(worktreePath, 'workflows/default.yaml')).toBe('name: stale-default\n');

    branchExistsSpy.mockRestore();
  });

  it('draft_pr: true が draftPr: true として解決される', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: {
        task: 'Run draft task',
        auto_pr: true,
        draft_pr: true,
      },
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.draftPr).toBe(true);
    expect(result.autoPr).toBe(true);
    expect(result.shouldPublishBranchToOrigin).toBe(true);
  });

  it('managed_pr: true が managedPr: true として解決される', async () => {
    const root = createTempProjectDir();
    const worktreePath = path.join(root, '.takt', 'worktrees', 'managed-pr-worktree');
    fs.mkdirSync(worktreePath, { recursive: true });
    const task = createTask({
      data: ({
        task: 'Run managed PR task',
        worktree: true,
        branch: 'feature/managed-pr',
        auto_pr: true,
        managed_pr: true,
      } as unknown) as NonNullable<TaskInfo['data']>,
      worktreePath,
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result).toMatchObject({
      managedPr: true,
      autoPr: true,
    });
  });

  it('should_publish_branch_to_origin: true が shouldPublishBranchToOrigin: true として解決される', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: {
        task: 'Run publish task',
        should_publish_branch_to_origin: true,
      },
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.shouldPublishBranchToOrigin).toBe(true);
  });

  it('auto_pr: true のみでも shouldPublishBranchToOrigin: true として解決される', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: {
        task: 'Run auto PR task',
        auto_pr: true,
      },
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.autoPr).toBe(true);
    expect(result.shouldPublishBranchToOrigin).toBe(true);
  });

  it('auto_pr: true のとき should_publish_branch_to_origin: false でも shouldPublishBranchToOrigin は true（OR 解決・#557）', async () => {
    const root = createTempProjectDir();
    const task = createTask({
      data: ({
        task: 'Run task',
        workflow: 'default',
        auto_pr: true,
        should_publish_branch_to_origin: false,
      } as unknown) as NonNullable<TaskInfo['data']>,
    });

    const result = await resolveTaskExecutionStrict(task, root);

    expect(result.autoPr).toBe(true);
    expect(result.shouldPublishBranchToOrigin).toBe(true);
  });
});

describe('resolveTaskIssue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['check', true], ['check', false], ['diagnostic', true], ['diagnostic', false], ['fetch', true], ['fetch', false],
  ] as const)('distinguishes account lookup failure from optional issue handling at %s (unavailable: %s)', async (stage, unavailable) => {
    vi.stubEnv('GH_TOKEN', 'fixture-resolve-parent');
    vi.stubEnv('GITHUB_TOKEN', 'fixture-resolve-parent-alias');
    let account = stage === 'diagnostic' && unavailable ? 'account-b' : 'account-a';
    const issue = { number: 42, title: 'Issue', body: 'Body', labels: [], comments: [] };
    const operations: string[][] = [];
    const afterResolution = vi.fn();
    vi.spyOn(childProcesses, 'execFileSync').mockImplementation(((_command: string, args: string[]) => {
      if (args[0] === 'auth' && args[1] === 'token') {
        if (args.at(-1) === 'account-b' && unavailable) throw Object.assign(new Error('fixture-resolve-raw-secret'), {
          stdout: 'fixture-resolve-raw-secret', stderr: 'fixture-resolve-raw-secret', status: 1,
        });
        return `fixture-resolve-${args.at(-1)}\n`;
      }
      operations.push([...args]);
      if (args[0] === 'auth') {
        account = 'account-b';
        if (stage === 'diagnostic' && !unavailable) throw new Error('Not authenticated');
        return '';
      }
      if (args[0] === '--version') return 'gh version fixture';
      return JSON.stringify(issue);
    }) as typeof childProcesses.execFileSync);
    const operation = withGithubAccount(() => account, async () => {
      if (stage === 'check') account = 'account-b';
      const resolve = () => {
        const result = resolveTaskIssue(42, '/project', new GitHubProvider());
        afterResolution(result);
        return result;
      };
      if (unavailable) {
        expect(resolve).toThrowError(GithubAccountUnavailableError);
        expect(afterResolution).not.toHaveBeenCalled();
        expect(operations.some(args => args[0] === 'issue' || args[0] === '--version')).toBe(false);
      } else {
        expect(resolve()).toEqual(stage === 'diagnostic' ? undefined : [issue]);
        expect(afterResolution).toHaveBeenCalledOnce();
      }
    });
    if (unavailable) {
      const error = await operation.catch((value: unknown) => value);
      expect(error).toBeInstanceOf(GithubAccountUnavailableError);
      expect(String(error)).toContain('account-b'); expect(String(error)).toContain('gh auth login');
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('fixture-resolve-raw-secret');
    } else await operation;
    expect(process.env.GH_TOKEN).toBe('fixture-resolve-parent');
    expect(process.env.GITHUB_TOKEN).toBe('fixture-resolve-parent-alias');
  });

  it('issueNumber が undefined の場合は undefined を返す', () => {
    const result = resolveTaskIssue(undefined, '/tmp/test');

    expect(result).toBeUndefined();
  });

  it('CLI が利用不可の場合は undefined を返し、projectCwd を checkCliStatus に渡す', () => {
    const mockProvider = {
      checkCliStatus: vi.fn().mockReturnValue({ available: false, error: 'not installed' }),
      fetchIssue: vi.fn(),
    };
    mockGetGitProvider.mockReturnValue(mockProvider);

    const result = resolveTaskIssue(42, '/my/project');

    expect(result).toBeUndefined();
    expect(mockProvider.checkCliStatus).toHaveBeenCalledWith('/my/project');
    expect(mockProvider.fetchIssue).not.toHaveBeenCalled();
  });

  it('fetchIssue が成功した場合は issue 配列を返す', () => {
    const issue = { number: 42, title: 'Test', body: 'Body', labels: [], comments: [] };
    const mockProvider = {
      checkCliStatus: vi.fn().mockReturnValue({ available: true }),
      fetchIssue: vi.fn().mockReturnValue(issue),
    };
    mockGetGitProvider.mockReturnValue(mockProvider);

    const result = resolveTaskIssue(42, '/my/project');

    expect(result).toEqual([issue]);
    expect(mockProvider.checkCliStatus).toHaveBeenCalledWith('/my/project');
    expect(mockProvider.fetchIssue).toHaveBeenCalledWith(42, '/my/project');
  });

  it('fetchIssue が例外を投げた場合は undefined を返す', () => {
    const mockProvider = {
      checkCliStatus: vi.fn().mockReturnValue({ available: true }),
      fetchIssue: vi.fn().mockImplementation(() => { throw new Error('API error'); }),
    };
    mockGetGitProvider.mockReturnValue(mockProvider);

    const result = resolveTaskIssue(42, '/my/project');

    expect(result).toBeUndefined();
    expect(mockProvider.checkCliStatus).toHaveBeenCalledWith('/my/project');
    expect(mockProvider.fetchIssue).toHaveBeenCalledWith(42, '/my/project');
  });
});
