import * as goalPr from '../infra/goals/pull-request.js';
import * as autoRun from '../features/manager/autoRun.js';
import { readManagerEvents, saveManagerEvent } from '../infra/goals/events.js';
const actualManagerEvents = vi.hoisted(() => ({
  saveManagerEvent: undefined as undefined | typeof import('../infra/goals/events.js')['saveManagerEvent'],
}));
vi.mock('../infra/goals/events.js', async (original) => {
  const actual = await original<typeof import('../infra/goals/events.js')>();
  actualManagerEvents.saveManagerEvent = actual.saveManagerEvent;
  return { ...actual, saveManagerEvent: vi.fn() };
});
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as privateSyncFiles from '../shared/utils/private-file.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { stringify as stringifyYaml } from 'yaml';
import type { ManagerRuntimeAssignmentsConfig } from '../core/models/config-types.js';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { connectTestManagerMcp } from './helpers/manager-mcp.js';
import { createTaktMcpServer,type TaktMcpToolSet } from '../features/mcp/server.js';
import { attemptAutoRequeueTask,requeueExistingFailedTasks } from '../features/tasks/execute/parallelExecution.js';
import { resolveTaskExecution } from '../features/tasks/execute/resolveTask.js';
import { executeAndCompleteTask } from '../features/tasks/execute/taskExecution.js';
import { resetScenario,setMockScenario } from '../infra/mock/index.js';
import { loadWorkflowByIdentifier,resolveWorkflowCallTarget } from '../infra/config/index.js';
import { invalidateResolvedConfigCache } from '../infra/config/resolveConfigValue.js';
import { getWorkflowSourcePath } from '../infra/config/loaders/workflowSourceMetadata.js';
import { getGlobalConfigDir, getGlobalConfigPath, getProjectConfigPath, getRepertoireDir } from '../infra/config/paths.js';
import { invalidateGlobalConfigCache, saveGlobalConfig } from '../infra/config/global/globalConfig.js';
import { GoalStore } from '../infra/goals/store.js';
import { withGoalExecutionLockAsync } from '../infra/goals/execution-lock.js';
import { setGoalExecutionStatus } from '../infra/goals/execution.js';
import { formatGoalNotification } from '../infra/goals/notifications.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { acquireFileLock } from '../infra/fs/file-lock.js';
import { whileDaemonSaveLockIsHeld } from './helpers/daemon-save-contention.js';
import * as goalBranchSync from '../infra/goals/branch-sync.js';
import * as goalGit from '../infra/goals/git-command.js';
import { isGoalContentIncluded } from '../infra/goals/git-command.js';
import { GoalSchema } from '../infra/goals/schema.js';
import { TaskRunner } from '../infra/task/index.js';
import { LiveInterventionFileStore } from '../infra/workflow/live-intervention-store.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { TaskStore } from '../infra/task/store.js';
import { getCloneMetaPath,saveCloneMeta } from '../infra/task/clone-meta.js';
import type { TaskRecord } from '../infra/task/schema.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { resolveEpicTargets } from '../infra/epics/targets.js';
import { completeTaktGoal } from '../features/mcp/goalIntegrationOperations.js';
import { epicWorkspaceId } from './helpers/epic-fixtures.js';
import { registerFixtureGoal } from './helpers/registered-goal.js';
import { MCP_RESPONSE_MAX_BYTES } from '../features/mcp/response.js';
import { GitHubProvider } from '../infra/github/GitHubProvider.js';
import * as githubPr from '../infra/github/pr.js';
import type { CreatePrOptions } from '../infra/git/types.js';
import * as processRunner from '../shared/utils/spawn.js';
import * as goalNotifications from '../features/manager/notifications.js';
import * as slackWebhook from '../shared/utils/slackWebhook.js';
import { saveProjectConfig, loadProjectConfig } from '../infra/config/project/projectConfig.js';
import * as managerMcp from '../features/manager/managerMcp.js';
import * as turnFailureNotification from '../features/manager/turnFailureNotification.js';
import { MockProvider } from '../infra/providers/mock.js';
import { conversationDaemon } from './helpers/conversation-daemon.js';
import { createConversationRuntime } from '../features/manager/conversationRuntime.js';
import { receiveInboxChange } from '../features/daemon/inbox.js';
import { TurnToolScope } from '../features/daemonTurn/toolScope.js';
import { DaemonPersistedFiles } from '../infra/daemon/persistedFiles.js';
import { conversationId } from '../infra/conversations/identity.js';
import { deferred } from './helpers/controlledDaemon.js';
import type { TurnEvent } from '../core/daemon/events.js';

const prStatus = vi.hoisted(() => ({ command: vi.fn() }));
const sameTipCorrection = /same expectedSha[^.]*only (?:if|when)[^.]*current goal branch tip/i;
const advancedTipCorrection = /(?:if|when)[^.]*tip[^.]*advanced[^.]*review[^.]*new expectedSha[^.]*summary[^.]*humanChecks/i;
vi.mock('../infra/github/pr-command.js', () => ({ runPrCommand: prStatus.command }));
beforeEach(() => {
  prStatus.command.mockReset().mockRejectedValue(new Error('GitHub fake is unavailable'));
});

async function advanceSaveClock<T>(operation: string, time: number, start: () => Promise<T>, release?: () => void | Promise<void>): Promise<T> {
  const started = deferred<void>();
  const original = FileAsyncLock.prototype.save;
  const spy = vi.spyOn(FileAsyncLock.prototype, 'save').mockImplementation(function (this: FileAsyncLock, paths, options, action) {
    if (options.operation === operation) started.resolve();
    return original.call(this, paths, options, action);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const pending = start();
    void pending.then(() => started.reject(new Error('The save did not wait for the held lock')), started.reject);
    await started.promise;
    await vi.advanceTimersByTimeAsync(time);
    await release?.();
    return await pending;
  } finally {
    spy.mockRestore();
    vi.useRealTimers();
  }
}

vi.mock('../infra/github/pr.js', async (original) => ({
  ...await original<typeof import('../infra/github/pr.js')>(),
  findExistingPr: vi.fn(() => { throw new Error('GitHub fake was not configured'); }),
  createPullRequest: vi.fn(() => { throw new Error('GitHub fake was not configured'); }),
  fetchPrDetails: vi.fn(() => { throw new Error('GitHub fake was not configured'); }),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
}));
vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
}));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomUUID: vi.fn(actual.randomUUID) };
});

describe('manager goal task enqueue', () => {
  let cwd: string;
  let goalBranch: string;
  const purpose = '入力検証を追加する';
  const task = 'input-validation';
  const enqueueTool = 'takt_enqueue_goal_task';

  beforeEach(async () => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'takt-manager-enqueue-')));
    initializeRepository(cwd);
    mkdirSync(join(cwd, '.takt', 'workflows'), { recursive: true });
    writeFileSync(join(cwd, '.takt', 'config.yaml'), [
      'provider: mock', 'branch_name_strategy: romaji', 'base_branch: release',
      'manager:', '  workflows: all', '  auto_run: false',
    ].join('\n'));
    goalBranch = (await registerFixtureGoal(cwd)).branch;
    const goalCommit = git(cwd, ['commit-tree', 'main^{tree}', '-p', 'main', '-m', 'goal progress']);
    git(cwd, ['update-ref', `refs/heads/${goalBranch}`, goalCommit]);
    writeWorkflow('safe', [
      '  - name: work', '    persona: coder', '    instruction: Implement input validation',
      '    rules:', '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'));
  }, 120_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
    await setImmediate();
  });

  function writeWorkflow(name: string, steps: string, callable = false): void {
    writeFileSync(join(cwd, '.takt', 'workflows', `${name}.yaml`), [
      `name: ${name}`, `description: fixture ${name}`,
      ...(callable ? ['subworkflow:', '  callable: true'] : []),
      'max_steps: 4', `initial_step: ${name === 'parent' ? 'delegate' : 'work'}`,
      'steps:', steps, '',
    ].join('\n'));
  }

  async function withEnqueue<T>(action: (client: Client) => Promise<T>): Promise<T> {
    return withServer(cwd, 'manager', async (client) => {
      // 拒否テストを「ツールが未登録」のエラーで成功させない。
      expect((await client.listTools()).tools.map(({ name }) => name)).toContain(enqueueTool);
      return action(client);
    });
  }

  async function enqueue(client: Client, extra: Record<string, unknown> = {}) {
    return client.callTool({
      name: enqueueTool, arguments: { cwd, goalId, purpose, task, workflow: 'safe', ...extra },
    });
  }

  it('lists only configured manager workflows with usage descriptions', async () => {
    saveProjectConfig(cwd, { ...loadProjectConfig(cwd), manager: {
      autoRun: false, workflows: [{ safe: 'Use for input validation' }, 'missing-manager-workflow'],
    } });
    await withEnqueue(async (client) => {
      const result = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content)).workflows).toEqual([
        { name: 'safe', description: 'fixture safe', usageDescription: 'Use for input validation' },
      ]);
      expect((await enqueue(client)).isError).toBeUndefined();
    });
  });

  it('rejects disallowed manager submissions without saving tasks and explains how to configure candidates', async () => {
    saveProjectConfig(cwd, { ...loadProjectConfig(cwd), manager: { autoRun: false, workflows: ['simple'] } });
    await withEnqueue(async (client) => {
      const result = await enqueue(client);
      expect(result.isError).toBe(true);
      const reason = firstTextContent(result.content);
      for (const value of ['safe', 'simple', 'manager.workflows', 'project .takt/config.yaml', 'global .takt/config.yaml', 'TAKT_CONFIG_DIR']) expect(reason).toContain(value);
      expect(pendingTasks()).toEqual([]);
      expect(savedGoalWork()).toEqual([]);
    });
  });

  it('keeps non-manager MCP submissions and listings unrestricted', async () => {
    saveProjectConfig(cwd, { ...loadProjectConfig(cwd), manager: { autoRun: false, workflows: [] } });
    for (const toolSet of [undefined, 'all'] as const) await withServer(cwd, toolSet, async (client) => {
      const listed = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
      expect(JSON.parse(firstTextContent(listed.content)).workflows.map((entry: { name: string }) => entry.name)).toContain('safe');
      expect((await enqueue(client, { workKey: toolSet ?? 'default-tool-set' })).isError).toBeUndefined();
    });
  });

  it('returns existing work after its workflow is removed from the manager allowlist', async () => {
    await withEnqueue(async (client) => {
      const first = await enqueue(client, { workKey: 'validation' });
      expect(first.isError).toBeUndefined();
      const created = JSON.parse(firstTextContent(first.content));
      saveProjectConfig(cwd, { ...loadProjectConfig(cwd), manager: { autoRun: false, workflows: ['simple'] } });

      const repeated = await enqueue(client, { workKey: 'validation' });

      expect(repeated.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(repeated.content))).toMatchObject({ taskName: created.taskName, workflow: 'safe' });
      expect((await enqueue(client, { workKey: 'new-validation' })).isError).toBe(true);
      expect(savedGoalWork()).toEqual([{ taskName: created.taskName, purpose }]);
    });
  });

  it('waits for the task lookup lock and saves goal work once on resend', async () => {
    await withEnqueue(async (client) => {
      const release = await acquireFileLock(new TaskStore(cwd).saveLockPath(), new AbortController().signal);
      const request = () => enqueue(client, { workKey: 'locked-validation' });
      try {
        const first = await advanceSaveClock('task-store', 10_000, request, () => release());
        expect(first.isError, firstTextContent(first.content)).toBeUndefined();
        const created = JSON.parse(firstTextContent(first.content));
        const repeated = await request();
        expect(repeated.isError, firstTextContent(repeated.content)).toBeUndefined();
        expect(JSON.parse(firstTextContent(repeated.content))).toMatchObject({ taskName: created.taskName });
        expect(pendingTasks()).toHaveLength(1);
        expect(savedGoalWork()).toEqual([{ taskName: created.taskName, purpose }]);
      } finally { release(); }
    });
  });

  it.each(['project', 'global'] as const)('reflects %s configuration file edits in listings and submissions on the same manager connection', async (scope) => {
    const configPath = scope === 'project' ? join(cwd, '.takt', 'config.yaml') : join(getGlobalConfigDir(), 'config.yaml');
    if (scope === 'global') {
      saveProjectConfig(cwd, { ...loadProjectConfig(cwd), manager: { autoRun: false } });
    }
    writeFileSync(configPath, [
      'provider: mock', 'language: en', 'manager:', '  workflows: all', '  auto_run: false',
    ].join('\n'));
    await withEnqueue(async (client) => {
      const initial = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
      expect(JSON.parse(firstTextContent(initial.content)).workflows.map((entry: { name: string }) => entry.name)).toContain('safe');
      expect((await enqueue(client, { workKey: 'before-edit' })).isError).toBeUndefined();

      writeFileSync(configPath, [
        'provider: mock', 'language: ja',
        'manager:', '  auto_run: false',
      ].join('\n'));
      const updated = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
      const workflows = JSON.parse(firstTextContent(updated.content)).workflows as Array<{ name: string; usageDescription: string }>;
      expect(workflows.map(({ name }) => name)).toEqual(['default', 'simple']);
      expect(workflows.every(({ usageDescription }) => /[\u3040-\u30ff\u4e00-\u9fff]/u.test(usageDescription))).toBe(true);
      expect((await enqueue(client, { workKey: 'after-edit' })).isError).toBe(true);
      expect((await enqueue(client, { workflow: 'simple', workKey: 'allowed-after-edit' })).isError).toBeUndefined();

      writeFileSync(configPath, [
        'provider: mock', 'language: en',
        'manager:', '  auto_run: false',
      ].join('\n'));
      const next = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
      const nextWorkflows = JSON.parse(firstTextContent(next.content)).workflows as Array<{ name: string; usageDescription: string }>;
      expect(nextWorkflows.map(({ name }) => name)).toEqual(['default', 'simple']);
      expect(nextWorkflows.map(({ usageDescription }) => usageDescription)).not.toEqual(workflows.map(({ usageDescription }) => usageDescription));
    });
  });

  function pendingTasks() {
    return new TaskRunner(cwd).listPendingTaskItems();
  }

  function savedGoalWork(): Array<{ taskName: string; purpose: string }> {
    return new TaskRunner(cwd).listTaskStateItems().filter((task) => task.goalId === goalId).map((task) => ({ taskName: task.name, purpose: task.goalPurpose! }));
  }

  async function savedWorkLog(): Promise<string> {
    return JSON.stringify((await new GoalStore(cwd).get(goalId)).workLog);
  }

  it('rejects a missing goal without saving a task', async () => {
    await withEnqueue(async (client) => {
      const result = await enqueue(client, { goalId: '550e8400-e29b-41d4-a716-446655440001' });
      expect(result.isError).toBe(true);
      expect(pendingTasks()).toEqual([]);
    });
  });

  it('fixes local execution to the goal branch and preserves ownership after claim', async () => {
    await withEnqueue(async (client) => {
      expect((await enqueue(client)).isError).toBeUndefined();
      const restored = pendingTasks();
      expect(restored).toHaveLength(1);
      expect(restored[0]!.data).toMatchObject({
        goal_id: goalId, base_branch: goalBranch, worktree: true,
        auto_pr: false, should_publish_branch_to_origin: false,
      });
      const claimed = new TaskRunner(cwd).claimNextTasks(1);
      expect(claimed).toHaveLength(1);
      expect(claimed[0]!.data).toMatchObject({ goal_id: goalId, base_branch: goalBranch });
    });
  });

  it('keeps ordinary tasks pending across goal-only claims while a direct runner claims all tasks', () => {
    const runner = new TaskRunner(cwd);
    const ordinary = runner.addTask('ordinary work', { workflow: 'safe' });
    const first = runner.addTask('first goal work', { workflow: 'safe', goal_id: goalId });
    const goals = new TaskRunner(cwd, { goalTasksOnly: true });
    expect(goals.claimNextTasks(2).map(({ name }) => name)).toEqual([first.name]);
    const second = runner.addTask('second goal work', { workflow: 'safe', goal_id: goalId });
    expect(goals.claimNextTasks(2).map(({ name }) => name)).toEqual([second.name]);
    expect(goals.claimNextTasks(2)).toEqual([]);
    expect(runner.listPendingTaskItems().map(({ name }) => name)).toEqual([ordinary.name]);
    const third = runner.addTask('third goal work', { workflow: 'safe', goal_id: goalId });
    expect(runner.claimNextTasks(2).map(({ name }) => name)).toEqual([ordinary.name, third.name]);
  });

  it('creates the execution branch from the goal commit despite a different configured base branch', async () => {
    await withEnqueue(async (client) => {
      expect((await enqueue(client)).isError).toBeUndefined();
      const claimed = new TaskRunner(cwd).claimNextTasks(1)[0]!;
      // 作業ツリーの出力先だけを fixture 内へ固定し、保存済みの土台を実 resolver へ渡す。
      const resolved = await resolveTaskExecution({
        ...claimed, data: { ...claimed.data!, worktree: join(cwd, 'clones') },
      }, cwd);
      expect(resolved.isWorktree).toBe(true);
      expect(resolved.baseBranch).toBe(goalBranch);
      expect(git(resolved.execCwd, ['rev-parse', 'HEAD'])).toBe(git(cwd, ['rev-parse', goalBranch]));
      expect(git(resolved.execCwd, ['rev-parse', 'HEAD'])).not.toBe(git(cwd, ['rev-parse', 'release']));
      expect(resolved.autoPr).toBe(false);
      expect(resolved.shouldPublishBranchToOrigin).toBe(false);
    });
  });

  it.each(['relative', 'absolute'] as const)('executes a workflow given as a %s path from a goal worktree', async (kind) => {
    const identifier = kind === 'relative' ? './.takt/workflows/safe.yaml' : join(cwd, '.takt/workflows/safe.yaml');
    await withEnqueue(async (client) => {
      expect((await enqueue(client, { workflow: identifier })).isError).toBeUndefined();
      const claimed = new TaskRunner(cwd).claimNextTasks(1)[0]!;
      const resolved = await resolveTaskExecution({ ...claimed, data: { ...claimed.data!, worktree: join(cwd, 'clones') } }, cwd);
      expect(loadWorkflowByIdentifier(resolved.workflowIdentifier, cwd, { lookupCwd: resolved.execCwd })?.name).toBe('safe');
      expect(resolved.baseBranch).toBe(goalBranch);
    });
  });

  it.each([{ autoPr: true }, { shouldPublishBranchToOrigin: true }])('saves explicit goal task publication settings %j', async (extra) => {
    await withEnqueue(async (client) => {
      expect((await enqueue(client, extra)).isError).toBeUndefined();
      const task = pendingTasks()[0]!;
      expect(task.data).toMatchObject({ worktree: true, base_branch: goalBranch,
        auto_pr: 'autoPr' in extra, should_publish_branch_to_origin: 'shouldPublishBranchToOrigin' in extra });
    });
  });

  it.each([
    { baseBranch: 'release' },
    { taskContext: { baseBranch: 'release' } },
    { issue: { number: 123 } },
  ])('does not accept caller-controlled execution context: %j', async (extra) => {
    await withEnqueue(async (client) => {
      const result = await enqueue(client, extra);
      if (result.isError !== true) {
        expect(pendingTasks()[0]!.data).toMatchObject({
          base_branch: goalBranch, auto_pr: false, should_publish_branch_to_origin: false,
        });
        expect(pendingTasks()[0]!.data).not.toHaveProperty('issue');
      } else {
        expect(pendingTasks()).toEqual([]);
      }
    });
  });

  it.each(['merge_pr', 'close_pr'] as const)('accepts a direct %s effect before enqueue', async (effect) => {
    writeWorkflow('forbidden', [
      '  - name: work', '    kind: system',
      `    effects: [{type: ${effect}, pr: 1}]`,
      '    rules:', '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'));
    expect(loadWorkflowByIdentifier('forbidden', cwd)).not.toBeNull();
    await withEnqueue(async (client) => {
      expect((await enqueue(client, { workflow: 'forbidden' })).isError).toBeUndefined();
      expect(pendingTasks()).toHaveLength(1);
      const listed = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
      expect(listed.isError).toBeUndefined();
      const { workflows } = JSON.parse(firstTextContent(listed.content)) as { workflows: Array<{ name: string }> };
      expect(workflows.map(({ name }) => name)).toContain('forbidden');
    });
  });

  it.each(['project', 'user', 'builtin', 'repertoire'] as const)('loads the validated %s workflow from the same source with a worktree lookup directory', async (source) => {
    const identifier = source === 'builtin' ? 'default' : source === 'user' ? 'goal-user-fixture' : source === 'repertoire' ? '@goal/work/safe' : 'safe';
    if (source === 'user') {
      const directory = join(process.env.TAKT_CONFIG_DIR!, 'workflows');
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, `${identifier}.yaml`), readFileSync(join(cwd, '.takt/workflows/safe.yaml'), 'utf8').replace('name: safe', `name: ${identifier}`));
    }
    if (source === 'repertoire') {
      const directory = join(getRepertoireDir(), '@goal', 'work', 'workflows');
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'safe.yaml'), readFileSync(join(cwd, '.takt/workflows/safe.yaml')));
    }
    const validated = loadWorkflowByIdentifier(identifier, cwd)!;
    expect(validated).not.toBeNull();
    await withEnqueue(async (client) => {
      const listed = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
      expect(listed.isError).toBeUndefined();
      const { workflows } = JSON.parse(firstTextContent(listed.content)) as { workflows: Array<{ name: string }> };
      expect(workflows.map(({ name }) => name)).toContain(identifier);
      expect((await enqueue(client, { workflow: identifier })).isError).toBeUndefined();
      const claimed = new TaskRunner(cwd).claimNextTasks(1)[0]!;
      const execution = await resolveTaskExecution({ ...claimed, data: { ...claimed.data!, worktree: join(cwd, 'clones') } }, cwd);
      mkdirSync(join(execution.execCwd, '.takt/workflows'), { recursive: true });
      writeFileSync(join(execution.execCwd, '.takt/workflows', `${identifier.split('/').at(-1)}.yaml`), 'name: forbidden\nsteps: []\n');
      const executed = loadWorkflowByIdentifier(identifier, cwd, { lookupCwd: execution.execCwd })!;
      expect(executed).toEqual(validated);
      expect(getWorkflowSourcePath(executed)).toBe(getWorkflowSourcePath(validated));
    });
  });

  it('accepts a PR effect in a workflow_call target before enqueue', async () => {
    saveProjectConfig(cwd, { ...loadProjectConfig(cwd), manager: { autoRun: false, workflows: ['parent'] } });
    writeWorkflow('child', [
      '  - name: work', '    kind: system', '    effects:',
      '      - type: close_pr', '        pr: 1',
      '    rules:', '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'), true);
    writeWorkflow('parent', [
      '  - name: delegate', '    kind: workflow_call', '    call: child',
      '    rules:', '      - condition: COMPLETE', '        next: COMPLETE',
      '      - condition: ABORT', '        next: ABORT',
    ].join('\n'));
    const parent = loadWorkflowByIdentifier('parent', cwd)!;
    const delegate = parent.steps[0]!;
    if (delegate.kind !== 'workflow_call') throw new Error('Fixture must call a child workflow');
    expect(resolveWorkflowCallTarget(parent, delegate, cwd, cwd)).not.toBeNull();
    await withEnqueue(async (client) => {
      expect((await enqueue(client, { workflow: 'parent' })).isError).toBeUndefined();
      expect(pendingTasks()).toHaveLength(1);
      const listed = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
      expect(listed.isError).toBeUndefined();
      const { workflows } = JSON.parse(firstTextContent(listed.content)) as { workflows: Array<{ name: string }> };
      expect(workflows.map(({ name }) => name)).toContain('parent');
    });
  });

  it.each(['project', 'repertoire'] as const)('resolves a relative workflow_call from the same %s parent source at validation and execution', async (source) => {
    writeWorkflow('child', [
      '  - name: work', '    instruction: Safe child', '    rules:',
      '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'), true);
    writeWorkflow('parent', [
      '  - name: delegate', '    kind: workflow_call', '    call: ./child.yaml',
      '    rules:', '      - condition: COMPLETE', '        next: COMPLETE',
      '      - condition: ABORT', '        next: ABORT',
    ].join('\n'));
    const identifier = source === 'repertoire' ? '@goal/work/parent' : 'parent';
    if (source === 'repertoire') {
      const directory = join(getRepertoireDir(), '@goal', 'work', 'workflows');
      mkdirSync(directory, { recursive: true });
      for (const name of ['parent', 'child']) {
        writeFileSync(join(directory, `${name}.yaml`), readFileSync(join(cwd, '.takt/workflows', `${name}.yaml`)));
      }
    }
    const parent = loadWorkflowByIdentifier(identifier, cwd)!;
    const step = parent.steps[0]!;
    if (step.kind !== 'workflow_call') throw new Error('Fixture must call a child workflow');
    const validatedChild = resolveWorkflowCallTarget(parent, step, cwd, cwd)!;
    await withEnqueue(async (client) => {
      const listed = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
      expect(listed.isError).toBeUndefined();
      const { workflows } = JSON.parse(firstTextContent(listed.content)) as { workflows: Array<{ name: string }> };
      expect(workflows.map(({ name }) => name)).toContain(identifier);
      expect((await enqueue(client, { workflow: identifier })).isError).toBeUndefined();
      const worktree = join(cwd, 'different-worktree');
      mkdirSync(join(worktree, '.takt/workflows'), { recursive: true });
      writeFileSync(join(worktree, '.takt/workflows/child.yaml'), 'name: forbidden\nsteps: []\n');
      const executedParent = loadWorkflowByIdentifier(identifier, cwd, { lookupCwd: worktree })!;
      const executedStep = executedParent.steps[0]!;
      if (executedStep.kind !== 'workflow_call') throw new Error('Fixture must call a child workflow');
      const executedChild = resolveWorkflowCallTarget(executedParent, executedStep, cwd, worktree)!;
      expect(executedChild).toEqual(validatedChild);
      expect(getWorkflowSourcePath(executedChild)).toBe(getWorkflowSourcePath(validatedChild));
    });
  });

  it('allows effect names inside instructions and YAML comments without rejecting the task', async () => {
    writeWorkflow('mentions-only', [
      '  - name: work', '    persona: coder',
      '    instruction: |', '      Explain "merge_pr".',
      '      ```yaml', '      type: close_pr', '      ```',
      '      This block scalar documents merge_pr.',
      '    # type: merge_pr',
      '    rules:', '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'));
    expect(loadWorkflowByIdentifier('mentions-only', cwd)).not.toBeNull();
    await withEnqueue(async (client) => {
      expect((await enqueue(client, { workflow: 'mentions-only' })).isError).toBeUndefined();
      expect(pendingTasks()).toHaveLength(1);
    });
  });

  it('records the returned task name together with its purpose', async () => {
    await withEnqueue(async (client) => {
      const result = await enqueue(client);
      expect(result.isError).toBeUndefined();
      const { taskName } = JSON.parse(firstTextContent(result.content)) as { taskName: string };
      expect(pendingTasks().map(({ name }) => name)).toEqual([taskName]);
      expect(savedGoalWork()).toEqual([expect.objectContaining({ taskName, purpose })]);
    });
  });

  it('preserves earlier work units when the task name collides', async () => {
    await withEnqueue(async (client) => {
      const created: Array<{ taskName: string; purpose: string }> = [];
      for (const nextPurpose of ['既存の作業', '別の既存作業', purpose]) {
        const result = await enqueue(client, { purpose: nextPurpose });
        expect(result.isError).toBeUndefined();
        const { taskName } = JSON.parse(firstTextContent(result.content)) as { taskName: string };
        created.push({ taskName, purpose: nextPurpose });
      }
      expect(new Set(created.map(({ taskName }) => taskName)).size).toBe(3);
      expect(created.map(({ taskName }) => taskName)).toEqual([
        created[0]!.taskName, `${created[0]!.taskName}-1`, `${created[0]!.taskName}-2`,
      ]);
      expect(pendingTasks().map(({ name }) => name)).toEqual(created.map(({ taskName }) => taskName));
      expect(savedGoalWork()).toEqual(created.map((unit) => expect.objectContaining(unit)));
    });
  });

  it('recovers a saved task whose goal work unit was not published without enqueueing a duplicate', async () => {
    const units: Array<{ taskName: string; purpose: string }> = [];
    await withEnqueue(async (client) => {
      for (const nextPurpose of ['保存済みの作業', purpose]) {
        const result = await enqueue(client, { purpose: nextPurpose });
        expect(result.isError).toBeUndefined();
        const { taskName } = JSON.parse(firstTextContent(result.content)) as { taskName: string };
        units.push({ taskName, purpose: nextPurpose });
      }
    });
    const file = join(cwd, '.takt', 'goals', goalId, 'goal.json');
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    // タスクの保存後、対応するゴール更新だけが公開されなかった状態を再現する。
    writeFileSync(file, JSON.stringify({ ...saved, }));

    await withServer(cwd, 'manager', async (client) => {
      expect((await client.callTool({ name: 'takt_get_goal', arguments: { cwd, goalId } })).isError).toBeUndefined();
      await vi.waitFor(() => expect(savedGoalWork()).toEqual(units.map((unit) => expect.objectContaining(unit))));
    });

    expect(savedGoalWork()).toEqual(units.map((unit) => expect.objectContaining(unit)));
    expect(pendingTasks().map(({ name }) => name)).toEqual(units.map(({ taskName }) => taskName));
  });

  it('keeps both work units when two MCP clients enqueue into the same goal', async () => {
    await withEnqueue(async (first) => withEnqueue(async (second) => {
      const results = await Promise.all([
        enqueue(first, { purpose: '先行作業' }), enqueue(second, { purpose: '後続作業' }),
      ]);
      for (const result of results) expect(result.isError).toBeUndefined();
      const names = results.map((result) =>
        (JSON.parse(firstTextContent(result.content)) as { taskName: string }).taskName);
      expect(new Set(names).size).toBe(2);
      expect(savedGoalWork()).toEqual(expect.arrayContaining([
        expect.objectContaining({ taskName: names[0], purpose: '先行作業' }),
        expect.objectContaining({ taskName: names[1], purpose: '後続作業' }),
      ]));
      expect(pendingTasks()).toHaveLength(2);
    }));
  });

  it('preserves both goal updates from independent MCP server processes', async () => {
    const connections: Awaited<ReturnType<typeof connectTestManagerMcp>>[] = [];
    try {
      // 両サーバーを起動してから同じゴールへ同時に書き込む。
      const started = await Promise.allSettled([
        connectTestManagerMcp(cwd), connectTestManagerMcp(cwd),
      ]);
      for (const result of started) {
        if (result.status === 'fulfilled') connections.push(result.value);
      }
      expect(started.every((result) => result.status === 'fulfilled')).toBe(true);
      for (const connection of connections) {
        expect((await connection.client.listTools()).tools.map(({ name }) => name)).toContain(enqueueTool);
      }
      const purposes = ['入力を検証する', '出力を検証する'];
      const results = await Promise.all(connections.map(({ client }, index) => enqueue(client, { purpose: purposes[index] })));
      expect(results.every((result) => result.isError !== true)).toBe(true);
      const names = results.map((result) => (JSON.parse(firstTextContent(result.content)) as { taskName: string }).taskName);
      expect(new Set(names).size).toBe(2);
      expect(savedGoalWork()).toEqual(expect.arrayContaining(names.map((taskName, index) =>
        expect.objectContaining({ taskName, purpose: purposes[index] }))));
      expect(savedGoalWork()).toHaveLength(2);
      expect(pendingTasks().map(({ name }) => name).sort()).toEqual([...names].sort());
    } finally {
      await Promise.all(connections.map(({ dispose }) => dispose()));
    }
  });

  it('provides workflow names and descriptions through a read-only manager tool', async () => {
    await withServer(cwd, 'manager', async (client) => {
      expect((await client.listTools()).tools.map(({ name }) => name)).toContain('takt_list_workflows');
      const result = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({
        workflows: expect.arrayContaining([expect.objectContaining({ name: 'safe', description: 'fixture safe' })]),
      });
      expect(pendingTasks()).toEqual([]);
    });
  });

  function writeRuntimeAssignments(names: string[]): void {
    // runtime.yaml の provider セクションと config.yaml の旧 provider 設定は併存できないため、
    // 旧設定を外して runtime-v1 の assignments だけを定義する。
    writeFileSync(join(cwd, '.takt', 'config.yaml'), [
      'branch_name_strategy: romaji', 'base_branch: release',
      'manager:', '  workflows: all', '  auto_run: false',
    ].join('\n'));
    writeFileSync(join(cwd, '.takt', 'runtime.yaml'), stringifyYaml({
      version: 1,
      provider: {
        defaults: { profile: 'base' },
        profiles: {
          base: { provider: 'mock', model: 'base-model' },
          localFast: { provider: 'mock', model: 'local-fast-model' },
          localSlow: { provider: 'mock', model: 'local-slow-model' },
        },
        targets: { internal_agents: { selector: { profile: 'base' } } },
        assignments: Object.fromEntries(names.map((name) => [name, {
          defaults: { profile: name === 'local-fast' ? 'localFast' : 'localSlow' },
        }])),
      },
    }));
  }

  function configureManagerRuntimeAssignments(runtimeAssignments: ManagerRuntimeAssignmentsConfig): void {
    saveProjectConfig(cwd, { ...loadProjectConfig(cwd), manager: {
      autoRun: false, workflows: ['safe'],
      ...(runtimeAssignments.length === 0 ? {} : { runtimeAssignments }),
    } });
  }

  it('lists workflows even when runtime.yaml is malformed while listing runtime assignments fails', async () => {
    writeRuntimeAssignments(['local-fast']);
    configureManagerRuntimeAssignments(['local-fast']);
    writeFileSync(join(cwd, '.takt', 'runtime.yaml'), 'provider: [unterminated\n');
    invalidateResolvedConfigCache(cwd);
    await withServer(cwd, 'manager', async (client) => {
      const listed = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
      expect(listed.isError, firstTextContent(listed.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(listed.content)).workflows.map((workflow: { name: string }) => workflow.name)).toContain('safe');
      const assignments = await client.callTool({ name: 'takt_list_runtime_assignments', arguments: { cwd } });
      expect(assignments.isError).toBe(true);
      expect(firstTextContent(assignments.content)).toContain('Runtime assignment list failed:');
    });
  });

  it('lists only the runtime assignments configured for manager tasks with their usage descriptions', async () => {
    writeRuntimeAssignments(['local-fast', 'local-slow']);
    configureManagerRuntimeAssignments([{ 'local-fast': 'Fast local model' }]);
    await withServer(cwd, 'manager', async (client) => {
      expect((await client.listTools()).tools.map(({ name }) => name)).toContain('takt_list_runtime_assignments');
      const result = await client.callTool({ name: 'takt_list_runtime_assignments', arguments: { cwd } });
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content)).runtimeAssignments).toEqual([
        { name: 'local-fast', usageDescription: 'Fast local model' },
      ]);
      expect(pendingTasks()).toEqual([]);
    });
  });

  it('returns an empty runtime assignment list when manager runtime assignments are not configured', async () => {
    writeRuntimeAssignments(['local-fast']);
    configureManagerRuntimeAssignments([]);
    await withServer(cwd, 'manager', async (client) => {
      const result = await client.callTool({ name: 'takt_list_runtime_assignments', arguments: { cwd } });
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const body = JSON.parse(firstTextContent(result.content)) as { runtimeAssignments: unknown[] };
      expect(body.runtimeAssignments).toEqual([]);
    });
  });

  it('resolves runtime assignment candidates from the current global configuration after its cache is built', async () => {
    writeRuntimeAssignments(['local-fast', 'local-slow']);
    saveProjectConfig(cwd, { ...loadProjectConfig(cwd), manager: { autoRun: false, workflows: ['safe'] } });
    const globalConfigPath = join(getGlobalConfigDir(), 'config.yaml');
    const writeGlobalRuntimeAssignments = (runtimeAssignments: ManagerRuntimeAssignmentsConfig): void => {
      writeFileSync(globalConfigPath, stringifyYaml({ manager: { runtime_assignments: runtimeAssignments } }));
    };
    writeGlobalRuntimeAssignments(['local-fast']);
    invalidateGlobalConfigCache();
    await withServer(cwd, 'manager', async (client) => {
      const list = async () => {
        const result = await client.callTool({ name: 'takt_list_runtime_assignments', arguments: { cwd } });
        expect(result.isError, firstTextContent(result.content)).toBeUndefined();
        return (JSON.parse(firstTextContent(result.content)) as { runtimeAssignments: Array<{ name: string }> })
          .runtimeAssignments.map(({ name }) => name);
      };
      expect((await client.listTools()).tools.map(({ name }) => name)).toContain('takt_list_runtime_assignments');
      expect((await enqueue(client, { workKey: 'stale', runtimeAssignment: 'local-fast' })).isError).toBeUndefined();
      expect(pendingTasks().map(({ data }) => data?.runtime_assignment)).toEqual(['local-fast']);

      writeGlobalRuntimeAssignments(['local-slow']);
      const rejected = await enqueue(client, { workKey: 'updated', runtimeAssignment: 'local-fast' });
      expect(rejected.isError).toBe(true);
      expect(firstTextContent(rejected.content)).toContain('is not allowed for manager tasks');
      expect((await enqueue(client, { workKey: 'updated', runtimeAssignment: 'local-slow' })).isError).toBeUndefined();
      expect(pendingTasks().map(({ data }) => data?.runtime_assignment).sort()).toEqual(['local-fast', 'local-slow']);

      writeGlobalRuntimeAssignments(['local-fast']);
      expect(await list()).toEqual(['local-fast']);
    });
  });

  it('saves a candidate runtime assignment on the task and returns it in the task list summary', async () => {
    writeRuntimeAssignments(['local-fast']);
    configureManagerRuntimeAssignments(['local-fast']);
    await withEnqueue(async (client) => {
      expect((await enqueue(client, { workKey: 'with-runtime', runtimeAssignment: 'local-fast' })).isError).toBeUndefined();
      expect(pendingTasks()[0]!.data).toMatchObject({ runtime_assignment: 'local-fast' });
      const listed = await client.callTool({ name: 'takt_list_tasks', arguments: { cwd } });
      expect(listed.isError).toBeUndefined();
      const { tasks } = JSON.parse(firstTextContent(listed.content)) as { tasks: Array<{ runtimeAssignment?: string }> };
      expect(tasks).toEqual([expect.objectContaining({ runtimeAssignment: 'local-fast' })]);
    });
  });

  it('rejects a runtime assignment outside the manager candidates without saving the task', async () => {
    writeRuntimeAssignments(['local-fast', 'local-slow']);
    configureManagerRuntimeAssignments(['local-fast']);
    await withEnqueue(async (client) => {
      const before = await savedWorkLog();
      const result = await enqueue(client, { workKey: 'outside', runtimeAssignment: 'local-slow' });
      expect(result.isError).toBe(true);
      const reason = firstTextContent(result.content);
      expect(reason).toContain('is not allowed for manager tasks');
      expect(reason).toContain('local-fast');
      expect(pendingTasks()).toEqual([]);
      expect(savedGoalWork()).toEqual([]);
      expect(await savedWorkLog()).toEqual(before);
    });
  });

  it('rejects an out-of-candidate runtime assignment resubmitted with an existing work key', async () => {
    writeRuntimeAssignments(['local-fast', 'local-slow']);
    configureManagerRuntimeAssignments(['local-fast']);
    await withEnqueue(async (client) => {
      const created = await enqueue(client, { workKey: 'repeated', runtimeAssignment: 'local-fast' });
      expect(created.isError, firstTextContent(created.content)).toBeUndefined();
      const createdName = (JSON.parse(firstTextContent(created.content)) as { taskName: string }).taskName;
      expect(pendingTasks().map(({ name }) => name)).toEqual([createdName]);

      const before = await savedWorkLog();
      const repeated = await enqueue(client, { workKey: 'repeated', runtimeAssignment: 'local-slow' });

      expect(repeated.isError).toBe(true);
      const reason = firstTextContent(repeated.content);
      expect(reason).toContain('is not allowed for manager tasks');
      expect(reason).toContain('local-fast');
      expect(pendingTasks().map(({ name }) => name)).toEqual([createdName]);
      expect(savedGoalWork()).toEqual([{ taskName: createdName, purpose }]);
      expect(await savedWorkLog()).toEqual(before);
    });
  });

  it('returns the existing task on a resubmission with an allowed runtime assignment without creating a duplicate', async () => {
    writeRuntimeAssignments(['local-fast', 'local-slow']);
    configureManagerRuntimeAssignments(['local-fast', 'local-slow']);
    await withEnqueue(async (client) => {
      const created = await enqueue(client, { workKey: 'allowed-repeated', runtimeAssignment: 'local-fast' });
      expect(created.isError, firstTextContent(created.content)).toBeUndefined();
      const createdName = (JSON.parse(firstTextContent(created.content)) as { taskName: string }).taskName;

      const before = await savedWorkLog();
      const repeated = await enqueue(client, { workKey: 'allowed-repeated', runtimeAssignment: 'local-slow' });

      expect(repeated.isError, firstTextContent(repeated.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(repeated.content))).toMatchObject({ taskName: createdName, workflow: 'safe', runtimeAssignment: 'local-fast' });
      expect(pendingTasks().map(({ name }) => name)).toEqual([createdName]);
      expect(pendingTasks()[0]!.data).toMatchObject({ runtime_assignment: 'local-fast' });
      expect(savedGoalWork()).toEqual([{ taskName: createdName, purpose }]);
      expect(await savedWorkLog()).toEqual(before);
    });
  });

  it('rejects any runtime assignment with an explicit empty-candidate message when none are configured', async () => {
    writeRuntimeAssignments(['local-fast']);
    configureManagerRuntimeAssignments([]);
    await withEnqueue(async (client) => {
      const result = await enqueue(client, { workKey: 'no-candidates', runtimeAssignment: 'local-fast' });
      expect(result.isError).toBe(true);
      const reason = firstTextContent(result.content);
      expect(reason).toContain('is not allowed for manager tasks');
      expect(reason).toContain('Allowed runtime assignments: (none)');
      expect(pendingTasks()).toEqual([]);
    });
  });

  it('omits the runtime assignment key when the submission does not specify one', async () => {
    writeRuntimeAssignments(['local-fast']);
    configureManagerRuntimeAssignments(['local-fast']);
    await withEnqueue(async (client) => {
      const result = await enqueue(client, { workKey: 'omitted' });
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(pendingTasks()[0]!.data).not.toHaveProperty('runtime_assignment');
      const listed = await client.callTool({ name: 'takt_list_tasks', arguments: { cwd } });
      const { tasks } = JSON.parse(firstTextContent(listed.content)) as { tasks: Array<Record<string, unknown>> };
      expect(tasks[0]).not.toHaveProperty('runtimeAssignment');
    });
  });

  it('reads globally configured workflow names and descriptions through the actual manager MCP child', async () => {
    const globalDir = process.env.TAKT_CONFIG_DIR!;
    mkdirSync(join(globalDir, 'workflows'), { recursive: true });
    writeFileSync(join(globalDir, 'workflows', 'global-goal-work.yaml'), [
      'name: global-goal-work', 'description: global workflow for goal work',
      'max_steps: 2', 'initial_step: work', 'steps:', '  - name: work',
      '    instruction: Implement self-contained work', '    rules:',
      '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'));
    let connection: Awaited<ReturnType<typeof connectTestManagerMcp>> | undefined;
    try {
      connection = await connectTestManagerMcp(cwd);
      const result = await connection.client.callTool({ name: 'takt_list_workflows', arguments: { cwd } });
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({
        workflows: expect.arrayContaining([{ name: 'global-goal-work', description: 'global workflow for goal work' }]),
      });
      expect(pendingTasks()).toEqual([]);
    } finally {
      await connection?.dispose();
    }
  });

  it.each([
    { entry: 'startup', belongsToGoal: true },
    { entry: 'completion', belongsToGoal: true },
    { entry: 'startup', belongsToGoal: false },
    { entry: 'completion', belongsToGoal: false },
  ])('controls automatic requeue by persisted goal ownership: %j', ({ entry, belongsToGoal }) => {
    const runner = new TaskRunner(cwd);
    const options = { workflow: 'safe', ...(belongsToGoal ? { goal_id: goalId } : {}) };
    runner.addTask(task, options);
    const running = runner.claimNextTasks(1)[0]!;
    runner.failTask({
      task: running, success: false, response: 'retryable workflow failure',
      executionLog: [], failureStep: 'work',
      startedAt: '2026-10-06T00:00:00.000Z', completedAt: '2026-10-06T00:01:00.000Z',
    });

    const count = entry === 'startup'
      ? requeueExistingFailedTasks(new TaskRunner(cwd), 1)
      : Number(attemptAutoRequeueTask(new TaskRunner(cwd), running.name, 1));

    expect(count).toBe(belongsToGoal ? 0 : 1);
    const restored = new TaskRunner(cwd).listAllTaskItems()[0]!;
    expect(restored.kind).toBe(belongsToGoal ? 'failed' : 'pending');
    if (belongsToGoal) {
      expect(restored.data).toMatchObject({ goal_id: goalId });
      expect(restored.data).not.toHaveProperty('retry_note');
    }
  });
});


function git(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', args, {
    cwd, input, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Goal Test', GIT_AUTHOR_EMAIL: 'goal@example.test',
      GIT_COMMITTER_NAME: 'Goal Test', GIT_COMMITTER_EMAIL: 'goal@example.test',
      GIT_AUTHOR_DATE: '2026-10-04T14:43:00Z', GIT_COMMITTER_DATE: '2026-10-04T14:43:00Z',
    },
  }).trim();
}

function initializeRepository(cwd: string): { mainCommit: string; releaseCommit: string } {
  git(cwd, ['init', '--initial-branch=main']);
  git(cwd, ['config', 'user.name', 'Goal Test']);
  git(cwd, ['config', 'user.email', 'goal@example.test']);
  const tree = git(cwd, ['hash-object', '-w', '-t', 'tree', '--stdin'], '');
  const mainCommit = git(cwd, ['commit-tree', tree, '-m', 'main fixture']);
  const releaseCommit = git(cwd, ['commit-tree', tree, '-p', mainCommit, '-m', 'release fixture']);
  git(cwd, ['update-ref', 'refs/heads/main', mainCommit]);
  git(cwd, ['update-ref', 'refs/heads/release', releaseCommit]);
  git(cwd, ['update-ref', 'refs/heads/feature/current', releaseCommit]);
  git(cwd, ['symbolic-ref', 'HEAD', 'refs/heads/feature/current']);
  return { mainCommit, releaseCommit };
}

describe('local goal integration and inspection through manager MCP', () => {
  let cwd: string;
  let branch: string;
  let base: string;
  const summary = '受け入れ条件: 出力を取得できる。根拠: fixture のテスト成功と成果物確認。';
  const mergeTool = 'takt_merge_goal_task';
  const completeTool = 'takt_complete_goal';
  const checkTool = 'takt_check_goal_completion';
  const reopenTool = 'takt_reopen_goal';

  beforeEach(async () => {
    vi.spyOn(goalPr, 'prepareGoalPullRequest').mockResolvedValue({ number: 1950, url: 'https://github.com/example/project/pull/1950' });
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'takt-goal-integration-')));
    initializeRepository(cwd);
    git(cwd, ['remote', 'add', 'origin', cwd]);
    mkdirSync(join(cwd, '.takt', 'workflows'), { recursive: true });
    writeFileSync(join(cwd, '.gitignore'), '.takt/\n');
    writeFileSync(join(cwd, '.takt', 'workflows', 'safe.yaml'), [
      'name: safe', 'description: fixture', 'max_steps: 2', 'initial_step: work', 'steps:',
      '  - name: work', '    instruction: "{task}"', '    rules:',
      '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'));
    configure('approve');
    base = await commitFiles('main', { 'tracked.txt': 'base\n', 'src/a.ts': 'old\n' });
    for (const name of ['main', 'release', 'feature/current']) git(cwd, ['update-ref', `refs/heads/${name}`, base]);
    git(cwd, ['read-tree', '--reset', '-u', 'HEAD']);
    branch = (await registerFixtureGoal(cwd)).branch;
  }, 30000);

  afterEach(async () => {
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
    await setImmediate();
  });

  async function saveLargeGoalHistory() {
    await new GoalStore(cwd).update(goalId, (goal) => ({ ...goal,
      workLog: Array.from({ length: 100 }, (_, index) => ({ id: `550e8400-e29b-41d4-a716-${String(index).padStart(12, '0')}`, summary: '作業'.repeat(20000), recordedAt: '2026-10-14T00:00:00Z' })),
      questions: Array.from({ length: 100 }, (_, index) => ({ id: `650e8400-e29b-41d4-a716-${String(index).padStart(12, '0')}`, body: '質問'.repeat(20000), recipient: 'human', status: 'pending' })),
      notifications: Array.from({ length: 100 }, (_, index) => ({ id: `750e8400-e29b-41d4-a716-${String(index).padStart(12, '0')}`, body: '通知'.repeat(20000), kind: 'custom', recordedAt: '2026-10-14T00:00:00Z' })),
    }));
  }

  it('uses the same response bound and artifact selectors in manager and read-only servers', async () => {
    await saveLargeGoalHistory();
    const runSlug = 'bounded';
    const runDir = join(cwd, '.takt', 'runs', runSlug);
    mkdirSync(join(runDir, 'logs'), { recursive: true });
    mkdirSync(join(runDir, 'reports'), { recursive: true });
    const task = 'A'.repeat(4096) + 'B'.repeat(65904);
    writeFileSync(join(runDir, 'meta.json'), JSON.stringify({ task, workflow: 'safe', runSlug,
      runRoot: `.takt/runs/${runSlug}`, reportDirectory: `.takt/runs/${runSlug}/reports`, logsDirectory: `.takt/runs/${runSlug}/logs`,
      contextDirectory: `.takt/runs/${runSlug}/context`, status: 'completed', startTime: '2026-10-14T00:00:00Z' }));
    writeFileSync(join(runDir, 'reports', 'large.md'), '日本語'.repeat(100000));
    const responses: unknown[] = [];
    for (const toolSet of ['manager', 'read-only'] as const) await withServer(cwd, toolSet, async (client) => {
      for (const name of ['takt_get_goal', 'takt_list_goals', 'takt_get_run']) {
        const result = await client.callTool({ name, arguments: { cwd, ...(name === 'takt_get_goal' ? { goalId } : name === 'takt_get_run' ? { runSlug } : {}) } });
        expect(result.isError, firstTextContent(result.content)).toBeUndefined();
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(MCP_RESPONSE_MAX_BYTES);
        responses.push(JSON.parse(firstTextContent(result.content)));
      }
      const report = await client.callTool({ name: 'takt_get_run', arguments: { cwd, runSlug, view: 'report', report: 'large.md', maxBytes: 12 } });
      expect(report.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(report.content))).toMatchObject({ report: { content: '日本語日', truncated: true, nextOffset: 12 } });
      for (const offset of [0, 4096]) {
        const result = await client.callTool({ name: 'takt_get_run', arguments: { cwd, runSlug, view: 'task', offset } });
        expect(result.isError).toBeUndefined();
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(MCP_RESPONSE_MAX_BYTES);
        const payload = JSON.parse(firstTextContent(result.content));
        expect(payload).not.toHaveProperty('taskOmission');
        expect(payload.task).toEqual({ content: (offset === 0 ? 'A' : 'B').repeat(4096),
          offset, returnedBytes: 4096, totalBytes: 70000, direction: 'forward', truncated: true, nextOffset: offset + 4096 });
        responses.push(payload);
      }
      const entry = await client.callTool({ name: 'takt_get_goal', arguments: { cwd, goalId, path: 'workLog.0.summary', textOffset: 12, maxBytes: 12 } });
      expect(entry.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(entry.content))).toMatchObject({ content: '作業作業', offset: 12, truncated: true });
      if (toolSet === 'manager') {
        const tools = (await client.listTools()).tools;
        expect(tools.find((tool) => tool.name === 'takt_list_goal_work_log')!.inputSchema.properties).toHaveProperty('limit');
        const logs = await client.callTool({ name: 'takt_list_goal_work_log', arguments: { cwd, goalId, limit: 1, offset: 1 } });
        expect(logs.isError).toBeUndefined();
        expect(JSON.parse(firstTextContent(logs.content))).toMatchObject({ returnedCount: 1, offset: 1, nextOffset: 2 });
        const workflow = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd, limit: 1 } });
        expect(workflow.isError).toBeUndefined();
        const first = JSON.parse(firstTextContent(workflow.content));
        expect(first.returnedCount).toBe(1);
        const next = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd, limit: 1, offset: first.nextOffset } });
        expect(next.isError).toBeUndefined();
        expect(JSON.parse(firstTextContent(next.content)).workflows[0].name).not.toBe(first.workflows[0].name);
      }
    });
    expect(responses.slice(0, 5)).toEqual(responses.slice(5));
  });

  it('continues individual saved-record errors through manager and read-only MCP inputs', async () => {
    const saved = await new GoalStore(cwd).get(goalId);
    const ids = Array.from({ length: 51 }, (_, index) => `650e8400-e29b-41d4-a716-${String(index).padStart(12, '0')}`);
    const corruptRecords = ['{', '{}', 'null', JSON.stringify(saved)];
    for (const [index, id] of ids.entries()) {
      const directory = join(cwd, '.takt', 'goals', id);
      mkdirSync(directory);
      writeFileSync(join(directory, 'goal.json'), corruptRecords[index % corruptRecords.length]!);
    }
    const responses: unknown[] = [];
    for (const toolSet of ['manager', 'read-only'] as const) await withServer(cwd, toolSet, async (client) => {
      const tools = (await client.listTools()).tools;
      expect(tools.find(({ name }) => name === 'takt_list_goals')!.inputSchema.properties).toHaveProperty('errorOffset');
      const first = await client.callTool({ name: 'takt_list_goals', arguments: { cwd, limit: 50, errorOffset: 0 } });
      const page = JSON.parse(firstTextContent(first.content));
      expect(first.isError).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(MCP_RESPONSE_MAX_BYTES);
      expect(page).toMatchObject({ totalCount: 1, returnedCount: 1, nextOffset: null,
        goals: [{ id: goalId }], errorPage: { collection: 'errors', totalCount: 51, returnedCount: 50,
          omittedCount: 1, offset: 0, nextOffset: 50, truncated: true } });
      expect(page.errors.map((error: { goalId: string }) => error.goalId)).toEqual(ids.slice(0, 50));
      expect(page.errorPage.retrieval).toContain('errorPage.nextOffset');
      expect(page.errorPage.retrieval).toContain('errorOffset');
      const next = await client.callTool({ name: 'takt_list_goals', arguments: { cwd, limit: 50, errorOffset: page.errorPage.nextOffset } });
      const last = JSON.parse(firstTextContent(next.content));
      expect(next.isError).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThanOrEqual(MCP_RESPONSE_MAX_BYTES);
      expect(last.goals).toEqual(page.goals);
      expect(last.errors.map((error: { goalId: string }) => error.goalId)).toEqual(ids.slice(50));
      expect(last.errorPage).toMatchObject({ totalCount: 51, returnedCount: 1, omittedCount: 50, offset: 50, nextOffset: null, truncated: true });
      for (const error of [...page.errors, ...last.errors] as { error: string }[]) {
        expect(error.error).toContain('Invalid goal file');
        expect(error.error).not.toContain(cwd);
      }
      responses.push([page, last]);
      if (toolSet === 'manager') {
        expect(tools.find(({ name }) => name === 'takt_list_workflows')!.inputSchema.properties).not.toHaveProperty('errorOffset');
        const workflow = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd, offset: 0, limit: 1 } });
        expect(workflow.isError).toBeUndefined();
        const rejected = await client.callTool({ name: 'takt_list_workflows', arguments: { cwd, offset: 0, limit: 1, errorOffset: 0 } });
        expect(rejected.isError).toBe(true);
      }
    });
    expect(responses[0]).toEqual(responses[1]);
  });

  it('filters goals by state through manager and read-only MCP inputs', async () => {
    const saved = await new GoalStore(cwd).get(goalId);
    const aborted = await new GoalStore(cwd).create({ ...saved, id: '650e8400-e29b-41d4-a716-000000000001', executionStatus: 'aborted' });
    const paused = await new GoalStore(cwd).create({ ...saved, id: '650e8400-e29b-41d4-a716-000000000002', executionStatus: 'paused' });
    for (const toolSet of ['manager', 'read-only'] as const) await withServer(cwd, toolSet, async (client) => {
      const list = async (args: Record<string, unknown>) => {
        const result = await client.callTool({ name: 'takt_list_goals', arguments: { cwd, ...args } });
        expect(result.isError).toBeUndefined();
        const page = JSON.parse(firstTextContent(result.content));
        return { ids: page.goals.map((goal: { id: string }) => goal.id), totalCount: page.totalCount, nextOffset: page.nextOffset };
      };
      expect(await list({})).toEqual({ ids: [goalId, aborted.id, paused.id], totalCount: 3, nextOffset: null });
      expect(await list({ state: 'finished' })).toEqual({ ids: [aborted.id], totalCount: 1, nextOffset: null });
      expect(await list({ state: 'open', limit: 1 })).toEqual({ ids: [goalId], totalCount: 2, nextOffset: 1 });
      expect(await list({ state: 'open', limit: 1, offset: 1 })).toEqual({ ids: [paused.id], totalCount: 2, nextOffset: null });
    });
  });

  function configure(mode: 'auto' | 'approve' | undefined, target?: string, preserveGoalWorktree = false) {
    writeFileSync(join(cwd, '.takt', 'config.yaml'), [
      'provider: mock', 'branch_name_strategy: romaji', ...(target === undefined ? [] : [`base_branch: ${target}`]),
      'manager:', '  workflows: all', '  auto_run: false', `  preserve_goal_worktree: ${preserveGoalWorktree}`,
      ...(mode === undefined ? [] : [`  main_merge: ${mode}`]),
    ].join('\n'));
  }

  async function commitFiles(parent: string, files: Record<string, string | Buffer>): Promise<string> {
    const index = join(cwd, '.git', 'fixture-index');
    const run = (args: string[], input?: string | Buffer) => execFileSync('git', args, {
      cwd, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GIT_INDEX_FILE: index },
    }).trim();
    try {
      run(['read-tree', parent]);
      for (const [path, content] of Object.entries(files)) {
        const hash = run(['hash-object', '-w', '--stdin'], content);
        run(['update-index', '--add', '--cacheinfo', '100644', hash, path]);
        // 大量の同期 Git 呼び出しで Vitest の通信を止めない。
        await setImmediate();
      }
      const tree = run(['write-tree']);
      return git(cwd, ['commit-tree', tree, '-p', parent, '-m', 'fixture changes']);
    } finally { rmSync(index, { force: true }); }
  }

  async function saveResult(files: Record<string, string | Buffer>, owner: string | null = goalId, success = true, sourceOverride?: string) {
    const sha = await commitFiles(branch, files);
    const source = sourceOverride ?? `takt/task-${sha.slice(0, 12)}`;
    git(cwd, ['update-ref', `refs/heads/${source}`, sha]);
    const runner = new TaskRunner(cwd);
    const added = runner.addTask('fixture result', { workflow: 'safe', worktree: false, ...(owner === null ? {} : { goal_id: owner, goal_purpose: 'fixture result' }), branch: source });
    const claimed = runner.claimNextTasks(1)[0]!;
    const task = runner.updateRunningTaskExecution(claimed.name, { runSlug: `run-${sha}`, branch: source });
    const result = { task, success, branch: source, completion: { success, interrupted: false, branch: source, sha },
      response: 'fixture result', executionLog: [], startedAt: '2026-10-07T00:00:00Z', completedAt: '2026-10-07T00:01:00Z' };
    if (success) runner.completeTask(result); else runner.failTask(result);
    return { taskName: added.name, sha, source };
  }

  async function call(client: Client, name: string, extra: Record<string, unknown> = {}) {
    expect((await client.listTools()).tools.map((tool) => tool.name), '拒否を未登録ツールのエラーで代替しない').toContain(name);
    return client.callTool({ name, arguments: { cwd, goalId, ...extra } });
  }

  function saveTaskClone(task: { taskName: string; source: string; sha: string }, directory?: string) {
    const cloneBase = join(cwd, '.takt', 'takt-worktrees');
    saveGlobalConfig({ language: 'ja', autoFetch: false, worktreeDir: cloneBase });
    mkdirSync(cloneBase, { recursive: true });
    const path = directory ?? join(cloneBase, task.taskName);
    git(cwd, ['clone', '--shared', '--no-checkout', '--', cwd, path]);
    git(path, ['checkout', '--detach', task.sha]);
    writeFileSync(join(path, 'task-owned.txt'), task.taskName);
    saveCloneMeta(cwd, task.source, path);
    new TaskStore(cwd).update((current) => ({ tasks: current.tasks.map((record) => record.name === task.taskName
      ? { ...record, worktree: true, worktree_path: path } : record) }));
    return { path, metadataPath: getCloneMetaPath(cwd, task.source) };
  }

  function cloneSnapshot(clone: { path: string; metadataPath: string }) {
    return { content: readFileSync(join(clone.path, 'task-owned.txt'), 'utf8'),
      metadata: readFileSync(clone.metadataPath, 'utf8') };
  }

  it.each([false, true])('[SCN-TL-CLEAN-P1] removes the integrated task clone and metadata with already included=%s', async (included) => {
    const task = await saveResult({ 'result.txt': 'integrated work\n' });
    const clone = saveTaskClone(task);
    expect(existsSync(clone.path)).toBe(true);
    expect(existsSync(clone.metadataPath)).toBe(true);
    if (included) git(cwd, ['update-ref', `refs/heads/${branch}`, task.sha]);
    const previous = await new GoalStore(cwd).get(goalId);

    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, mergeTool, { taskName: task.taskName, expectedSha: task.sha });

      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ status: 'merged' });
      expectIncluded(task.sha, branch);
      expect(existsSync(clone.path)).toBe(false);
      expect(existsSync(clone.metadataPath)).toBe(false);
      expect(new TaskRunner(cwd).listTaskStateItems()).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: task.taskName, status: 'completed' }),
      ]));
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.workLog).toHaveLength(previous.workLog.length + (included ? 0 : 1));
    });
  });

  it.each([false, true])('[SCN-TL-CLEAN-P3] preserves the integrated worktree, run artifacts, metadata, and completed task with already included=%s', async (included) => {
    const task = await saveResult({ 'result.txt': 'integrated work\n' });
    const clone = saveTaskClone(task);
    const runDir = join(clone.path, '.takt', 'runs', `run-${task.sha}`);
    mkdirSync(join(runDir, 'reports'), { recursive: true });
    mkdirSync(join(runDir, 'logs'), { recursive: true });
    writeFileSync(join(runDir, 'reports', 'result.md'), 'preserved report\n');
    writeFileSync(join(runDir, 'logs', 'execution.jsonl'), '{"event":"completed"}\n');
    const before = cloneSnapshot(clone);
    configure('approve', undefined, true);
    if (included) git(cwd, ['update-ref', `refs/heads/${branch}`, task.sha]);

    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, mergeTool, { taskName: task.taskName, expectedSha: task.sha });

      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ status: 'merged' });
      expect(JSON.parse(firstTextContent(result.content))).not.toHaveProperty('cleanupWarning');
      expectIncluded(task.sha, branch);
      expect(cloneSnapshot(clone)).toEqual(before);
      expect(readFileSync(join(runDir, 'reports', 'result.md'), 'utf8')).toBe('preserved report\n');
      expect(readFileSync(join(runDir, 'logs', 'execution.jsonl'), 'utf8')).toBe('{"event":"completed"}\n');
      expect(new TaskRunner(cwd).listTaskStateItems()).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: task.taskName, status: 'completed' }),
      ]));
    });
  });

  it('[SCN-TL-CLEAN-N1] preserves the task clone and metadata after an integration conflict', async () => {
    const task = await saveResult({ 'tracked.txt': 'task change\n' });
    const clone = saveTaskClone(task);
    const before = cloneSnapshot(clone);
    const target = await commitFiles(branch, { 'tracked.txt': 'goal change\n' });
    git(cwd, ['update-ref', `refs/heads/${branch}`, target]);

    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, mergeTool, { taskName: task.taskName, expectedSha: task.sha });

      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ status: 'conflict', conflicts: ['tracked.txt'] });
      expect(git(cwd, ['rev-parse', branch])).toBe(target);
      expect(cloneSnapshot(clone)).toEqual(before);
    });
  });

  it('[SCN-TL-CLEAN-N2] removes only the integrated clone while preserving running and unintegrated task clones', async () => {
    const task = await saveResult({ 'result.txt': 'integrate this\n' });
    const clone = saveTaskClone(task);
    const waiting = await saveResult({ 'waiting.txt': 'not integrated\n' });
    const waitingClone = saveTaskClone(waiting);
    const runner = new TaskRunner(cwd);
    const source = 'takt/running-task';
    git(cwd, ['branch', source, base]);
    const running = runner.addTask('running work', { workflow: 'safe', goal_id: goalId, goal_purpose: 'running work', branch: source });
    expect(runner.claimNextTasks(1)[0]!.name).toBe(running.name);
    runner.updateRunningTaskExecution(running.name, { runSlug: 'running-work', branch: source });
    const runningClone = saveTaskClone({ taskName: running.name, source, sha: base });
    const runningBefore = cloneSnapshot(runningClone);
    const waitingBefore = cloneSnapshot(waitingClone);

    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, mergeTool, { taskName: task.taskName, expectedSha: task.sha });

      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ status: 'merged' });
      expectIncluded(task.sha, branch);
      expect(cloneSnapshot(runningClone)).toEqual(runningBefore);
      expect(cloneSnapshot(waitingClone)).toEqual(waitingBefore);
      expect(new TaskRunner(cwd).listTaskStateItems()).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: running.name, status: 'running' }),
        expect.objectContaining({ name: waiting.taskName, status: 'completed' }),
      ]));
      expect(existsSync(clone.path)).toBe(false);
      expect(existsSync(clone.metadataPath)).toBe(false);
    });
  });

  it('[SCN-TL-CLEAN-P2] returns the failed cleanup path and reason while keeping the task integration successful', async () => {
    const task = await saveResult({ 'result.txt': 'integrated despite cleanup failure\n' });
    const clone = saveTaskClone(task);
    const before = cloneSnapshot(clone);
    const remove = fs.rmSync;
    let failedRemovals = 0;
    vi.spyOn(fs, 'rmSync').mockImplementation((path, options) => {
      if (path === clone.path) {
        failedRemovals++;
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      remove(path, options);
    });

    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, mergeTool, { taskName: task.taskName, expectedSha: task.sha });

      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ status: 'merged',
        cleanupWarning: { path: clone.path, reason: expect.stringMatching(/permission denied/i) } });
      expectIncluded(task.sha, branch);
      expect(cloneSnapshot(clone)).toEqual(before);
      expect(failedRemovals).toBeGreaterThan(0);
    });
  });

  it.each(['outside path', 'outward symlink'])('preserves a clone outside the configured base referenced through an %s', async (location) => {
    const task = await saveResult({ 'result.txt': 'safe integration\n' });
    const clone = saveTaskClone(task, join(cwd, '.takt', 'outside-clone'));
    let referencedClonePath = clone.path;
    if (location === 'outward symlink') {
      referencedClonePath = join(cwd, '.takt', 'takt-worktrees', 'linked-clone');
      symlinkSync(clone.path, referencedClonePath, 'dir');
      saveCloneMeta(cwd, task.source, referencedClonePath);
    }
    const before = cloneSnapshot(clone);

    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, mergeTool, { taskName: task.taskName, expectedSha: task.sha });

      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ status: 'merged',
        cleanupWarning: { path: referencedClonePath, reason: expect.stringMatching(/\S/) } });
      expectIncluded(task.sha, branch);
      expect(cloneSnapshot(clone)).toEqual(before);
      expect(existsSync(referencedClonePath)).toBe(true);
    });
  });

  function humanSnapshot(directory = cwd) {
    return {
      head: git(directory, ['rev-parse', 'HEAD']), symbolicHead: git(directory, ['symbolic-ref', 'HEAD']),
      index: git(directory, ['ls-files', '--stage', '-z']),
      files: ['tracked.txt', 'untracked.txt'].map((path) => readFileSync(join(directory, path))),
      status: git(directory, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', 'tracked.txt', 'untracked.txt']),
    };
  }

  function dirtyHumanTree(directory = cwd) {
    writeFileSync(join(directory, 'tracked.txt'), 'staged\n');
    const hash = git(directory, ['hash-object', '-w', 'tracked.txt']);
    git(directory, ['update-index', '--cacheinfo', '100644', hash, 'tracked.txt']);
    writeFileSync(join(directory, 'tracked.txt'), 'unstaged\n');
    writeFileSync(join(directory, 'untracked.txt'), 'human data\n');
  }

  function expectIncluded(sha: string, target: string) {
    expect(git(cwd, ['merge-base', '--is-ancestor', sha, target])).toBe('');
  }

  it.each(['other goal', 'ordinary task'])('rejects a result owned by %s without changing either goal branch', async (ownership) => {
    const otherId = '650e8400-e29b-41d4-a716-446655440001';
    const other = await registerFixtureGoal(cwd, { id: otherId });
    const task = await saveResult({ 'result.txt': 'foreign\n' }, ownership === 'other goal' ? otherId : null);
    const refs = git(cwd, ['show-ref', '--heads']);
    await withServer(cwd, 'manager', async (client) => {
      expect((await call(client, mergeTool, { taskName: task.taskName, expectedSha: task.sha })).isError).toBe(true);
      expect(git(cwd, ['show-ref', '--heads'])).toBe(refs);
      expect(git(cwd, ['rev-parse', other.branch])).toBe(base);
    });
  });

  it('rejects another goal branch even if the task itself names the requested goal', async () => {
    const other = await registerFixtureGoal(cwd, { id: '650e8400-e29b-41d4-a716-446655440001' });
    const task = await saveResult({ 'foreign.txt': 'other goal\n' }, goalId, true, other.branch);
    const refs = git(cwd, ['show-ref', '--heads']);
    await withServer(cwd, 'manager', async (client) => {
      expect((await call(client, mergeTool, { taskName: task.taskName, expectedSha: task.sha })).isError).toBe(true);
      expect(git(cwd, ['show-ref', '--heads'])).toBe(refs);
    });
  });

  it('does not permit a caller to redirect integration into another goal branch', async () => {
    const other = await registerFixtureGoal(cwd, { id: '650e8400-e29b-41d4-a716-446655440001' });
    const task = await saveResult({ 'result.txt': 'owned\n' });
    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, mergeTool, { taskName: task.taskName, expectedSha: task.sha, targetBranch: other.branch });
      if (result.isError !== true) expectIncluded(task.sha, branch);
      expect(git(cwd, ['rev-parse', other.branch])).toBe(base);
    });
  });

  it('leaves business acceptance to the manager even when a task reports failure', async () => {
    const task = await saveResult({ 'useful.txt': 'reviewed partial result\n' }, goalId, false);
    await withServer(cwd, 'manager', async (client) => {
      expect((await call(client, mergeTool, { taskName: task.taskName, expectedSha: task.sha })).isError).toBeUndefined();
      expectIncluded(task.sha, branch);
    });
  });

  it.each(['task', 'goal'])('rejects a stale reviewed %s SHA before changing references or completion state', async (kind) => {
    const task = await saveResult({ 'result.txt': 'reviewed\n' });
    const source = kind === 'task' ? task.source : branch;
    const reviewed = git(cwd, ['rev-parse', source]);
    git(cwd, ['update-ref', `refs/heads/${source}`, await commitFiles(source, { 'later.txt': 'changed\n' })]);
    configure('auto');
    const refs = git(cwd, ['show-ref', '--heads']);
    const saved = await new GoalStore(cwd).get(goalId);
    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, kind === 'task' ? mergeTool : completeTool,
        kind === 'task' ? { taskName: task.taskName, expectedSha: reviewed } : { expectedSha: reviewed, summary });
      expect(result.isError).toBe(true);
      expect(git(cwd, ['show-ref', '--heads'])).toBe(refs);
      expect(await new GoalStore(cwd).get(goalId)).toEqual(saved);
    });
  });

  it.each(['root', 'linked'])('refuses a checked-out goal branch in the %s worktree and reports its location', async (location) => {
    const task = await saveResult({ 'result.txt': 'result\n' });
    const directory = location === 'root' ? cwd : join(cwd, 'linked goal');
    if (location === 'root') git(cwd, ['switch', branch]);
    else git(cwd, ['worktree', 'add', directory, branch]);
    dirtyHumanTree(directory);
    const human = humanSnapshot(directory);
    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, mergeTool, { taskName: task.taskName, expectedSha: task.sha });
      expect(firstTextContent(result.content)).toContain(directory);
      expect(git(cwd, ['rev-parse', branch])).toBe(base);
      expect(humanSnapshot(directory)).toEqual(human);
    });
  });

  it('does not confuse detached paths or similarly named worktree branches with the destination reference', async () => {
    const task = await saveResult({ 'result.txt': 'result\n' });
    const directory = join(cwd, `branch refs/heads/${branch}\nlocked`);
    git(cwd, ['worktree', 'add', '--detach', directory, base]);
    git(cwd, ['worktree', 'lock', '--reason', branch, directory]);
    const missing = join(cwd, `prunable ${branch}`);
    git(cwd, ['worktree', 'add', '--detach', missing, base]);
    rmSync(missing, { recursive: true, force: true });
    const copy = `${branch}-copy`;
    git(cwd, ['branch', copy, base]);
    git(cwd, ['worktree', 'add', join(cwd, 'other'), copy]);
    await withServer(cwd, 'manager', async (client) => {
      expect((await call(client, mergeTool, { taskName: task.taskName, expectedSha: task.sha })).isError).toBeUndefined();
      expectIncluded(task.sha, branch);
      expect(git(cwd, ['rev-parse', copy])).toBe(base);
      expect(git(directory, ['rev-parse', 'HEAD'])).toBe(base);
    });
  });

  it('keeps the saved integration target unchanged in auto mode and rejects further ordinary work', async () => {
    configure('auto', 'release');
    const sha = await commitFiles(branch, { 'result.txt': 'ready\n' });
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    dirtyHumanTree();
    const human = humanSnapshot();
    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, completeTool, { expectedSha: sha, summary });
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.status).toBe('awaiting_merge');
      expect(saved.completion).toMatchObject({ goalSha: sha, targetBranch: 'main', summary });
      expect(git(cwd, ['rev-parse', 'main'])).toBe(base);
      expect(git(cwd, ['rev-parse', 'release'])).toBe(base);
      expect(humanSnapshot()).toEqual(human);
      expect((await call(client, 'takt_enqueue_goal_task', { task: 'new work', purpose: 'new work', workflow: 'safe' })).isError).toBe(true);
      expect(new TaskRunner(cwd).listTaskStateItems()).toEqual([]);
    });
  });

  it.each(['approve', 'default', 'auto root', 'auto linked'])('records completion evidence without moving references for %s', async (mode) => {
    configure(mode.startsWith('auto') ? 'auto' : mode === 'default' ? undefined : 'approve');
    const sha = await commitFiles(branch, { 'result.txt': 'ready\n' });
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    const directory = mode === 'auto linked' ? join(cwd, 'human main') : cwd;
    if (mode === 'auto root') git(cwd, ['switch', 'main']);
    if (mode === 'auto linked') git(cwd, ['worktree', 'add', directory, 'main']);
    dirtyHumanTree(directory);
    const human = humanSnapshot(directory);
    const refs = git(cwd, ['show-ref', '--heads']);
    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, completeTool, { expectedSha: sha, summary });
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.status).not.toBe('created');
      expect(saved.status).not.toBe('completed');
      expect(saved.completion).toMatchObject({ goalBranch: branch, goalSha: sha, targetBranch: 'main', summary });
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({
        goal: { id: goalId, status: saved.status }, completion: saved.completion,
      });
      if (mode.startsWith('auto')) expect(saved.completion?.worktrees).toContain(directory);
      expect(git(cwd, ['show-ref', '--heads'])).toBe(refs);
      expect(humanSnapshot(directory)).toEqual(human);
    });
  });

  it.each([
    { mode: 'auto', location: 'linked' },
    { mode: 'approve', location: 'linked' },
    { mode: 'approve', location: 'root' },
  ] as const)('returns completion evidence without changing the $location target worktree in $mode mode', async ({ mode, location }) => {
    configure(mode);
    const sha = await commitFiles(branch, { 'result.txt': 'ready\n', 'src/a.ts': 'new one\nnew two\n' });
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    const directory = location === 'linked' ? join(cwd, "human's main tree") : cwd;
    if (location === 'linked') git(cwd, ['worktree', 'add', directory, 'main']);
    else git(cwd, ['switch', 'main']);
    const originalBranch = git(cwd, ['symbolic-ref', 'HEAD']);
    await withServer(cwd, 'manager', async (client) => {
      const response = await call(client, completeTool, { expectedSha: sha, summary });
      expect(response.isError, firstTextContent(response.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      const completion = saved.completion!;
      expect(JSON.parse(firstTextContent(response.content))).toMatchObject({ completion });
      expect(completion.worktrees).toEqual([directory]);
      expect(completion.summary).toBe(summary);
      expect(completion.changeSummary).toEqual({
        filesChanged: 2, additions: 3, deletions: 1,
        files: [{ path: 'result.txt', additions: 1, deletions: 0 }, { path: 'src/a.ts', additions: 2, deletions: 1 }],
        truncated: false, totalsTruncated: false,
      });
      expect(completion.instructions.join('\n')).toContain('takt_merge_goal_pr');
      expect(completion.instructions.join('\n')).not.toContain('git merge');
      expect(completion.goalSha).toBe(sha);
      expect(git(cwd, ['symbolic-ref', 'HEAD'])).toBe(originalBranch);
      expect(git(directory, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/main');
      expect(existsSync(join(directory, 'result.txt'))).toBe(false);
      expect((await new GoalStore(cwd).get(goalId)).status).toBe('awaiting_merge');
    });
  });

  it.each(['auto', 'approve'] as const)('persists and returns only goal-side changes when main diverges in %s mode', async (mode) => {
    configure(mode);
    const sha = await commitFiles(branch, { 'goal-only.txt': 'goal change\n' });
    const mainSha = await commitFiles('main', { 'main-only.txt': 'main change\n' });
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    git(cwd, ['update-ref', 'refs/heads/main', mainSha]);
    await withServer(cwd, 'manager', async (client) => {
      const response = await call(client, completeTool, { expectedSha: sha, summary });
      expect(response.isError, firstTextContent(response.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      const changeSummary = {
        filesChanged: 1, additions: 1, deletions: 0,
        files: [{ path: 'goal-only.txt', additions: 1, deletions: 0 }],
        truncated: false, totalsTruncated: false,
      };
      expect(saved.completion?.changeSummary).toEqual(changeSummary);
      expect(JSON.parse(firstTextContent(response.content))).toMatchObject({
        goal: { id: saved.id, status: saved.status, completion: saved.completion }, completion: { changeSummary },
      });
      expect(saved.status).toBe('awaiting_merge');
      expect(git(cwd, ['rev-parse', 'main'])).toBe(mainSha);
      expect(git(cwd, ['show', 'main:main-only.txt'])).toBe('main change');
    });
  });

  it.each([false, true])('persists and returns a bounded change summary in approve mode (long paths: %s)', async (longPaths) => {
    const count = 60;
    const files = Object.fromEntries(Array.from({ length: count }, (_, index) => [
      `files/${String(index).padStart(3, '0')}-${'x'.repeat(longPaths ? 80 : 0)}.txt`, 'one\ntwo\n',
    ]));
    const sha = await commitFiles(branch, files);
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    await withServer(cwd, 'manager', async (client) => {
      const response = await call(client, completeTool, { expectedSha: sha, summary });
      expect(response.isError, firstTextContent(response.content)).toBeUndefined();
      const completion = (await new GoalStore(cwd).get(goalId)).completion!;
      expect(JSON.parse(firstTextContent(response.content))).toMatchObject({ completion });
      expect(completion.summary).toBe(summary);
      expect(completion.changeSummary!.truncated).toBe(true);
      expect(completion.changeSummary!.files.length).toBeLessThanOrEqual(50);
      if (!longPaths) {
        expect(completion.changeSummary).toMatchObject({ filesChanged: 60, additions: 120, deletions: 0, totalsTruncated: false });
        expect(completion.changeSummary!.files).toHaveLength(50);
      } else {
        expect(completion.changeSummary!.totalsTruncated).toBe(true);
        expect(completion.changeSummary!.filesChanged).toBeLessThan(count);
        expect(Buffer.byteLength(JSON.stringify(completion.changeSummary))).toBeLessThan(8192);
      }
      expect(git(cwd, ['rev-parse', 'main'])).toBe(base);
      expect(completion.worktrees).toBeUndefined();
      expect(completion.goalSha).toBe(sha);
    });
  });

  it('reopens the same goal, enqueues corrective work and submits a new approval notification on the same connection', async () => {
    const sha = await commitFiles(branch, { 'result.txt': 'approved\n' });
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    const store = new GoalStore(cwd);
    await withServer(cwd, 'manager', async (client) => {
      expect((await call(client, completeTool, { expectedSha: sha, summary })).isError).toBeUndefined();
      const before = await store.get(goalId);
      const firstNotification = before.notifications!.find(({ kind }) => kind === 'awaiting_merge')!;
      expect(firstNotification.body).toBe(summary);
      const reason = '  取り込み前に入力検証を修正する  ';
      const reopened = await call(client, reopenTool, { reason });
      expect(reopened.isError, firstTextContent(reopened.content)).toBeUndefined();
      const output = JSON.parse(firstTextContent(reopened.content));
      const saved = GoalSchema.parse(JSON.parse(readFileSync(join(cwd, '.takt', 'goals', goalId, 'goal.json'), 'utf8')));
      expect(saved.status).toBe('created');
      expect(output.goal.status).toBe('created');
      expect(saved.completion).toEqual(before.completion);
      expect(saved.workLog.at(-1)).toMatchObject({ id: output.workLogEntryId, summary: reason });
      expect(saved.notifications).toEqual(before.notifications);

      const enqueued = await call(client, 'takt_enqueue_goal_task', { task: '入力を検証する', purpose: '入力検証の修正', workflow: 'safe' });
      expect(enqueued.isError, firstTextContent(enqueued.content)).toBeUndefined();
      const { taskName } = JSON.parse(firstTextContent(enqueued.content));
      const runner = new TaskRunner(cwd);
      expect(runner.listPendingTaskItems()).toEqual([expect.objectContaining({ name: taskName, data: expect.objectContaining({ goal_id: goalId, base_branch: branch }) })]);
      const claimed = runner.claimNextTasks(1)[0]!;
      expect(claimed.name).toBe(taskName);
      const correctedSha = await commitFiles(branch, { 'result.txt': 'corrected and validated\n' });
      const source = 'takt/corrective-result';
      git(cwd, ['update-ref', `refs/heads/${source}`, correctedSha]);
      const task = runner.updateRunningTaskExecution(taskName, { runSlug: 'corrective-run', branch: source });
      runner.completeTask({ task, success: true, branch: source,
        completion: { success: true, interrupted: false, branch: source, sha: correctedSha },
        response: '入力検証を修正した', executionLog: [], startedAt: '2026-10-15T00:00:00Z', completedAt: '2026-10-15T00:01:00Z' });
      expect((await call(client, mergeTool, { taskName, expectedSha: correctedSha })).isError).toBeUndefined();
      expectIncluded(correctedSha, branch);
      expect((await store.get(goalId)).completion).toEqual(before.completion);
      const newSha = git(cwd, ['rev-parse', branch]);
      expect(newSha).not.toBe(sha);
      const newSummary = '入力検証の修正と追加テストを確認した';
      expect((await call(client, completeTool, { expectedSha: newSha, summary: newSummary })).isError).toBeUndefined();
      const resubmitted = await store.get(goalId);
      expect(resubmitted).toMatchObject({ status: 'awaiting_merge', completion: { goalSha: newSha, summary: newSummary } });
      const notifications = resubmitted.notifications!.filter(({ kind }) => kind === 'awaiting_merge');
      expect(notifications).toEqual([firstNotification, expect.objectContaining({ kind: 'awaiting_merge', body: newSummary })]);
      expect(notifications[1]!.id).not.toBe(firstNotification.id);
    });
  });

  it('bounds reopening a goal with large saved histories and preserves its complete evidence and maximum-length reason', async () => {
    await saveLargeGoalHistory();
    const sha = await commitFiles(branch, { 'result.txt': 'ready\n' });
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    await withServer(cwd, 'manager', async (client) => {
      expect((await call(client, completeTool, { expectedSha: sha, summary: '完成根拠'.repeat(20000) })).isError).toBeUndefined();
      const before = await new GoalStore(cwd).get(goalId);
      const reason = '理'.repeat(128 * 1024);
      const result = await call(client, reopenTool, { reason });
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(MCP_RESPONSE_MAX_BYTES);
      const payload = JSON.parse(firstTextContent(result.content));
      expect(payload.goal).toMatchObject({ id: goalId, status: 'created', completion: {
        goalSha: sha, targetBranch: 'main', instructions: before.completion!.instructions,
        reason: before.completion!.reason, truncated: true,
        omissions: [{ path: 'completion.summary', totalBytes: Buffer.byteLength(before.completion!.summary) }],
      } });
      for (const field of ['workLog', 'questions', 'notifications']) expect(payload.goal).not.toHaveProperty(field);
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.completion).toEqual(before.completion);
      expect(saved.workLog.at(-1)).toMatchObject({ id: payload.workLogEntryId, summary: reason });
      const detail = await call(client, 'takt_get_goal', { path: 'workLog.summary', recordId: payload.workLogEntryId, textOffset: 0, maxBytes: 12 });
      expect(detail.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(detail.content))).toMatchObject({ content: '理理理理', totalBytes: Buffer.byteLength(reason), nextOffset: 12 });
    });
  });

  it.each(['paused', 'aborted'] as const)('rejects reopening a %s goal and leaves saved state unchanged', async (executionStatus) => {
    const sha = await commitFiles(branch, { 'result.txt': 'ready\n' });
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    await withServer(cwd, 'manager', async (client) => {
      expect((await call(client, completeTool, { expectedSha: sha, summary })).isError).toBeUndefined();
      await new GoalStore(cwd).update(goalId, (goal) => ({ ...goal, executionStatus }));
      const file = join(cwd, '.takt', 'goals', goalId, 'goal.json');
      const before = readFileSync(file, 'utf8');
      const result = await call(client, reopenTool, { reason: '追加の修正' });
      expect(result.isError).toBe(true);
      expect(firstTextContent(result.content)).toContain(executionStatus);
      expect(readFileSync(file, 'utf8')).toBe(before);
    });
  });

  it('rejects reopening when the approved SHA is merged even if the goal tip has advanced', async () => {
    const sha = await commitFiles(branch, { 'result.txt': 'approved\n' });
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    await withServer(cwd, 'manager', async (client) => {
      expect((await call(client, completeTool, { expectedSha: sha, summary })).isError).toBeUndefined();
      const later = await commitFiles(branch, { 'later.txt': 'not reviewed\n' });
      git(cwd, ['update-ref', `refs/heads/${branch}`, later]);
      git(cwd, ['update-ref', 'refs/heads/main', sha]);
      const before = await new GoalStore(cwd).get(goalId);
      const result = await call(client, reopenTool, { reason: '追加の修正' });
      expect(result.isError).toBe(true);
      expect(firstTextContent(result.content)).toContain('takt_check_goal_completion');
      expect(await new GoalStore(cwd).get(goalId)).toEqual(before);
      expect(git(cwd, ['rev-parse', branch])).toBe(later);
    });
  });

  it('completes only after the saved approval SHA is included even when the goal branch advances', async () => {
    const sha = await commitFiles(branch, { 'result.txt': 'approved\n' });
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    await withServer(cwd, 'manager', async (client) => {
      expect((await call(client, completeTool, { expectedSha: sha, summary })).isError).toBeUndefined();
      await call(client, checkTool);
      expect((await new GoalStore(cwd).get(goalId)).status).not.toBe('completed');
      const later = await commitFiles(branch, { 'later.txt': 'not reviewed\n' });
      git(cwd, ['update-ref', `refs/heads/${branch}`, later]);
      git(cwd, ['update-ref', 'refs/heads/main', sha]);
      expect((await call(client, checkTool)).isError).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.status).toBe('completed');
      expect(JSON.stringify(saved)).toContain(summary);
      expect(git(cwd, ['rev-parse', branch])).toBe(later);
    });
  });

  it('does not let tool input grant automatic main merge permission', async () => {
    configure(undefined);
    const sha = await commitFiles(branch, { 'result.txt': 'requires approval\n' });
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, completeTool, { expectedSha: sha, summary, mainMerge: 'auto' });
      expect(git(cwd, ['rev-parse', 'main'])).toBe(base);
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.status).not.toBe('completed');
      if (result.isError !== true) expect(saved.status).not.toBe('created');
    });
  });

  it('returns ordinary file counts and the requested patch', async () => {
    const task = await saveResult({ 'src/a.ts': 'new one\nnew two\n' });
    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, 'takt_get_goal_diff', { taskName: task.taskName, file: 'src/a.ts' });
      expect(result.isError).toBeUndefined();
      const data = JSON.parse(firstTextContent(result.content));
      expect(data.files).toEqual([expect.objectContaining({ path: 'src/a.ts', additions: 2, deletions: 1 })]);
      expect(data.patch).toContain('-old');
      expect(data.patch).toContain('+new one');
      expect(data.patch).toContain('+new two');
      expect(JSON.stringify(data)).toContain(task.sha);
    });
  });

  it.each(['goal', 'task'] as const)('reports only source-side changes and patches for diverged %s branches', async (kind) => {
    const task = await saveResult({ 'source-only.txt': 'source change\n' });
    const comparisonBranch = kind === 'task' ? branch : 'main';
    if (kind === 'goal') git(cwd, ['update-ref', `refs/heads/${branch}`, task.sha]);
    const comparisonSha = await commitFiles(base, { 'comparison-only.txt': 'comparison change\n' });
    git(cwd, ['update-ref', `refs/heads/${comparisonBranch}`, comparisonSha]);
    const selection = kind === 'task' ? { taskName: task.taskName } : {};
    await withServer(cwd, 'manager', async (client) => {
      const response = await call(client, 'takt_get_goal_diff', { ...selection, file: 'source-only.txt' });
      expect(response.isError, firstTextContent(response.content)).toBeUndefined();
      const data = JSON.parse(firstTextContent(response.content));
      expect(data).toMatchObject({ sourceSha: task.sha, comparisonBranch, comparisonSha, truncated: false });
      expect(data.files).toEqual([{ path: 'source-only.txt', additions: 1, deletions: 0 }]);
      expect(data.patch).toContain('+source change');
      const comparison = await call(client, 'takt_get_goal_diff', { ...selection, file: 'comparison-only.txt' });
      expect(comparison.isError, firstTextContent(comparison.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(comparison.content)).patch).toBe('');
    });
  });

  it('preserves tabs and newlines in changed filenames when returning counts and a literal file patch', async () => {
    const path = 'docs/a\tb\nc.md';
    const task = await saveResult({ [path]: 'literal path\n', 'docs/other.md': 'other\n' });
    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, 'takt_get_goal_diff', { taskName: task.taskName, file: path });
      expect(result.isError).toBeUndefined();
      const data = JSON.parse(firstTextContent(result.content));
      expect(data.files).toHaveLength(2);
      expect(data.files).toContainEqual(expect.objectContaining({ path, additions: 1, deletions: 0 }));
      expect(data.patch).toContain('+literal path');
      expect(data.patch).not.toContain('+other');
    });
  });

  it('reports binary line counts as unknown rather than zero', async () => {
    const task = await saveResult({ 'image.bin': Buffer.from([0, 1, 2, 3]) });
    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, 'takt_get_goal_diff', { taskName: task.taskName });
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content)).files).toEqual([
        expect.objectContaining({ path: 'image.bin', additions: null, deletions: null }),
      ]);
    });
  });

  it('bounds file lists and large patches and explicitly reports truncation', async () => {
    const files = Object.fromEntries(Array.from({ length: 120 }, (_, index) => [`file-${index}.txt`, 'small\n']));
    const task = await saveResult({ ...files, 'large.txt': 'large changed line\n'.repeat(20000) });
    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, 'takt_get_goal_diff', { taskName: task.taskName, file: 'large.txt', limit: 3 });
      expect(result.isError).toBeUndefined();
      const text = firstTextContent(result.content);
      const data = JSON.parse(text);
      expect(data.files.length).toBeLessThanOrEqual(3);
      expect(data.truncated).toBe(true);
      expect(Buffer.byteLength(text)).toBeLessThan(128 * 1024);
      expect(data.patch).toContain('+large changed line');
    });
  });

  it('bounds commit history count and large messages and reports omitted results', async () => {
    let sha = base;
    for (let index = 0; index < 8; index++) sha = git(cwd, ['commit-tree', `${base}^{tree}`, '-p', sha, '-m', `history ${index}\n${'long message '.repeat(10000)}`]);
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    await withServer(cwd, 'manager', async (client) => {
      const result = await call(client, 'takt_get_goal_history', { limit: 3 });
      expect(result.isError).toBeUndefined();
      const text = firstTextContent(result.content);
      const data = JSON.parse(text);
      expect(data.commits).toHaveLength(3);
      expect(data.commits[0].sha).toBe(sha);
      expect(data.truncated).toBe(true);
      expect(Buffer.byteLength(text)).toBeLessThan(128 * 1024);
    });
  });

  it('compares against the saved integration branch despite changed configuration before and after completion', async () => {
    const first = await commitFiles(branch, { 'result.txt': 'ready\n' });
    const sha = await commitFiles(first, { 'goal-progress.txt': 'second goal commit\n' });
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    git(cwd, ['update-ref', 'refs/heads/main', await commitFiles(base, { 'main.txt': 'different\n' })]);
    configure('auto', 'release');
    await withServer(cwd, 'manager', async (client) => {
      const before = await call(client, 'takt_get_goal_relation');
      expect(before.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(before.content))).toMatchObject({ targetBranch: 'main', targetSha: git(cwd, ['rev-parse', 'main']), included: false, ahead: 2 });
      const diff = await call(client, 'takt_get_goal_diff');
      expect(diff.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(diff.content))).toMatchObject({ comparisonBranch: 'main', comparisonSha: git(cwd, ['rev-parse', 'main']) });
      expect((await call(client, completeTool, { expectedSha: sha, summary })).isError).toBeUndefined();
      const after = await call(client, 'takt_get_goal_relation');
      expect(after.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(after.content))).toMatchObject({ included: false, ahead: 2 });
    });
  });
});

describe('manager instructions to running goal work', () => {
  let cwd: string;
  let outside: string;

  beforeEach(async () => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'takt-goal-tell-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'takt-goal-tell-outside-')));
    for (const root of [cwd, outside]) {
      initializeRepository(root);
      mkdirSync(join(root, '.takt', 'workflows'), { recursive: true });
      writeFileSync(join(root, '.takt', 'config.yaml'), 'provider: mock\nbranch_name_strategy: romaji\nmanager:\n  workflows: [safe]\n  auto_run: false\n');
      writeFileSync(join(root, '.takt', 'workflows', 'safe.yaml'), [
        'name: safe', 'max_steps: 2', 'initial_step: work', 'steps:',
        '  - name: work', '    persona: coder', '    instruction: Implement validation',
        '    rules:', '      - condition: when(true)', '        next: COMPLETE',
      ].join('\n'));
      await registerFixtureGoal(root);
    }
  }, 30_000);

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  async function startGoalTask(client: Client, root = cwd) {
    const enqueued = await client.callTool({ name: 'takt_enqueue_goal_task', arguments: {
      cwd: root, goalId, purpose: '入力検証', task: '入力検証を実装する', workflow: 'safe',
    } });
    expect(enqueued.isError, firstTextContent(enqueued.content)).toBeUndefined();
    const { taskName } = JSON.parse(firstTextContent(enqueued.content)) as { taskName: string };
    const runner = new TaskRunner(root);
    expect(runner.claimNextTasks(1)[0]?.name).toBe(taskName);
    const runSlug = 'goal-active-run';
    const worktreePath = join(root, '.takt', 'worktrees', 'active');
    runner.updateRunningTaskExecution(taskName, { runSlug, worktreePath });
    const runDirectory = join(worktreePath, '.takt', 'runs', runSlug);
    mkdirSync(join(runDirectory, 'logs'), { recursive: true });
    mkdirSync(join(runDirectory, 'reports'), { recursive: true });
    writeFileSync(join(runDirectory, 'meta.json'), JSON.stringify({
      task: '入力検証を実装する', workflow: 'safe', runSlug,
      runRoot: `.takt/runs/${runSlug}`, reportDirectory: `.takt/runs/${runSlug}/reports`,
      contextDirectory: `.takt/runs/${runSlug}/context`, logsDirectory: `.takt/runs/${runSlug}/logs`,
      status: 'running', startTime: '2026-10-15T00:00:00Z', currentStep: 'work',
    }));
    return { taskName, runSlug, runDirectory, root,
      interventionPath: join(root, '.takt', 'runs', runSlug, 'interventions.jsonl') };
  }

  function snapshot(target: Awaited<ReturnType<typeof startGoalTask>>) {
    const paths = [join(target.root, '.takt', 'goals', goalId, 'goal.json'),
      join(target.root, '.takt', 'tasks.yaml'), join(target.runDirectory, 'meta.json'), target.interventionPath];
    return paths.map((path) => existsSync(path) ? readFileSync(path, 'utf8') : null);
  }

  it.each([
    { name: 'whitespace and newlines', content: '  範囲は入力検証のみ\n\t追加の変更は不要  \n' },
    { name: 'maximum-length text and large history', content: 'x'.repeat(128 * 1024) },
  ])('sends and rereads $name for the task enqueued on the same manager connection', async ({ content }) => {
    await withServer(cwd, 'manager', async (client) => {
      const target = await startGoalTask(client);
      const store = new GoalStore(cwd);
      await store.update(goalId, (goal) => ({ ...goal, workLog: Array.from({ length: 80 }, (_, index) => ({
        id: `550e8400-e29b-41d4-a716-${String(index).padStart(12, '0')}`,
        summary: '既存記録'.repeat(1000), recordedAt: '2026-10-15T00:00:00Z',
      })) }));
      const before = await store.get(goalId);
      const result = await client.callTool({ name: 'takt_tell_run', arguments: {
        cwd, goalId, taskName: target.taskName, content,
      } });
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(MCP_RESPONSE_MAX_BYTES);
      const payload = JSON.parse(firstTextContent(result.content));
      expect(payload).toEqual({ goalId, taskName: target.taskName, runSlug: target.runSlug,
        instructionId: 1, workLogEntryId: expect.any(String) });
      const saved = await store.get(goalId);
      expect(saved.workLog.slice(0, -1)).toEqual(before.workLog);
      expect(saved.workLog.at(-1)).toMatchObject({ id: payload.workLogEntryId, summary: content });
      const events = readFileSync(target.interventionPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(events).toEqual([expect.objectContaining({ type: 'issued', instructionId: payload.instructionId, content })]);
      const afterSend = snapshot(target);
      let instruction = '';
      let workLog = '';
      let instructionOffset: number | null = 0;
      let workLogOffset: number | null = 0;
      while (instructionOffset !== null) {
        const read = await client.callTool({ name: 'takt_get_run', arguments: {
          cwd, runSlug: payload.runSlug, view: 'instructions', instructionId: payload.instructionId,
          offset: instructionOffset, maxBytes: 4096,
        } });
        expect(read.isError, firstTextContent(read.content)).toBeUndefined();
        const page = JSON.parse(firstTextContent(read.content)).instruction;
        instruction += page.content;
        instructionOffset = page.nextOffset;
      }
      while (workLogOffset !== null) {
        const read = await client.callTool({ name: 'takt_get_goal', arguments: {
          cwd, goalId, path: 'workLog.summary', recordId: payload.workLogEntryId,
          textOffset: workLogOffset, maxBytes: 4096,
        } });
        expect(read.isError, firstTextContent(read.content)).toBeUndefined();
        const page = JSON.parse(firstTextContent(read.content));
        workLog += page.content;
        workLogOffset = page.nextOffset;
      }
      expect(instruction).toBe(content);
      expect(workLog).toBe(content);
      expect(snapshot(target)).toEqual(afterSend);
    });
  });

  it('reports the issued instruction identity and preserves it when the work log update fails', async () => {
    await withServer(cwd, 'manager', async (client) => {
      const target = await startGoalTask(client);
      const before = snapshot(target);
      const content = '  追加指示\n ';
      const update = vi.spyOn(GoalStore.prototype, 'update').mockRejectedValue(new Error('write failed'));
      const result = await client.callTool({ name: 'takt_tell_run', arguments: {
        cwd, goalId, taskName: target.taskName, content,
      } });
      expect(result.isError).toBe(true);
      expect(update).toHaveBeenCalledExactlyOnceWith(goalId, expect.any(Function));
      const instructionMatch = /Instruction (\d+) was issued/.exec(firstTextContent(result.content));
      expect(instructionMatch).not.toBeNull();
      const instructionId = Number(instructionMatch![1]);
      const read = await client.callTool({ name: 'takt_get_run', arguments: {
        cwd, runSlug: target.runSlug, view: 'instructions', instructionId,
      } });
      expect(read.isError, firstTextContent(read.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(read.content)).instruction).toMatchObject({ instructionId, content });
      const events = readFileSync(target.interventionPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(events).toEqual([expect.objectContaining({ type: 'issued', instructionId, content })]);
      expect(snapshot(target).slice(0, 3)).toEqual(before.slice(0, 3));
    });
  });

  it.each(['completed', 'failed'] as const)(
    'rejects a %s intervention record without changing the saved goal, task, run or instruction file', async (status) => {
      await withServer(cwd, 'manager', async (client) => {
        const target = await startGoalTask(client);
        await new LiveInterventionFileStore(cwd, target.runSlug).recordTerminal(status);
        expect(new TaskRunner(cwd).listTaskStateItems().find((task) => task.name === target.taskName)?.kind).toBe('running');
        expect(JSON.parse(readFileSync(join(target.runDirectory, 'meta.json'), 'utf8')).status).toBe('running');
        const before = snapshot(target);
        const result = await client.callTool({ name: 'takt_tell_run', arguments: {
          cwd, goalId, taskName: target.taskName, content: '  追加指示\n ',
        } });
        expect(result.isError).toBe(true);
        expect(snapshot(target)).toEqual(before);
      });
    },
  );

  it.each(['outside repository', 'different goal', 'pending task', 'aborted goal', 'paused goal', 'direct runSlug'] as const)(
    'rejects %s without changing the saved goal, task, run or instruction file', async (condition) => {
      await withServer(cwd, 'manager', async (client) => {
        const target = condition === 'outside repository'
          ? await withServer(outside, 'manager', (other) => startGoalTask(other, outside))
          : await startGoalTask(client);
        if (condition === 'aborted goal' || condition === 'paused goal') {
          await new GoalStore(cwd).update(goalId, (goal) => ({ ...goal,
            executionStatus: condition === 'aborted goal' ? 'aborted' : 'paused' }));
        }
        if (condition === 'different goal' || condition === 'pending task') {
          const path = join(cwd, '.takt', 'tasks.yaml');
          const { parse, stringify } = await import('yaml');
          const queue = parse(readFileSync(path, 'utf8'));
          if (condition === 'different goal') queue.tasks[0].goal_id = '550e8400-e29b-41d4-a716-446655440001';
          else queue.tasks[0].status = 'pending';
          writeFileSync(path, stringify(queue));
        }
        const before = snapshot(target);
        const localGoal = readFileSync(join(cwd, '.takt', 'goals', goalId, 'goal.json'), 'utf8');
        const result = await client.callTool({ name: 'takt_tell_run', arguments: {
          cwd: target.root, goalId, taskName: target.taskName, content: '追加指示',
          ...(condition === 'direct runSlug' ? { runSlug: target.runSlug } : {}),
        } });
        expect(result.isError).toBe(true);
        expect(snapshot(target)).toEqual(before);
        expect(readFileSync(join(cwd, '.takt', 'goals', goalId, 'goal.json'), 'utf8')).toBe(localGoal);
        expect(existsSync(target.interventionPath)).toBe(false);
      });
    },
  );
});

describe('goal PR publication and merge through manager MCP', () => {
  let cwd: string;
  let remote: string;
  let branch: string;
  let sha: string;
  let prs: Array<CreatePrOptions & { number: number; url: string }>;
  let prState: 'OPEN' | 'CLOSED' | 'MERGED';
  let prHeadSha: string;
  let failBodyEdit: boolean;
  let failBodyRead: boolean;
  const objective = '検証結果を人が確認できるようにする';
  const summary = '受け入れ条件を満たした。対象のテストが成功した。';
  const humanChecks = '結果の画面を開き、検証結果が表示されることを確認する。';
  const pullRequest = { number: 1950, url: 'https://github.com/example/project/pull/1950' };
  const mergeTool = 'takt_merge_goal_pr';

  beforeEach(async () => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'takt-goal-pr-')));
    initializeRepository(cwd);
    mkdirSync(join(cwd, '.takt'), { recursive: true });
    writeFileSync(join(cwd, '.takt', 'config.yaml'), [
      'provider: mock', 'language: ja', 'branch_name_strategy: romaji', 'vcs_provider: github',
      'manager:', '  main_merge: approve', '  auto_run: false', '',
    ].join('\n'));
    remote = join(cwd, '.takt', 'origin.git');
    git(cwd, ['init', '--bare', remote]);
    git(cwd, ['remote', 'add', 'origin', remote]);
    git(cwd, ['push', 'origin', 'main']);
    branch = (await registerFixtureGoal(cwd, { objective, outOfScope: [], acceptanceCriteria: ['検証結果を確認できる'] })).branch;
    const blob = git(cwd, ['hash-object', '-w', '--stdin'], 'goal result\n');
    const tree = git(cwd, ['mktree'], `100644 blob ${blob}\tgoal-result.txt\n`);
    sha = git(cwd, ['commit-tree', tree, '-p', 'main', '-m', 'Expose goal verification results']);
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    prs = [];
    prState = 'OPEN';
    prHeadSha = sha;
    failBodyEdit = false;
    failBodyRead = false;
    prStatus.command.mockImplementation(async (args: string[], root: string) => {
      expect(root).toBe(cwd);
      if (args[1] === 'edit') {
        expect(args.slice(0, 4)).toEqual(['pr', 'edit', pullRequest.url, '--body']);
        const pr = prs.find((item) => item.url === args[2]);
        if (pr === undefined || args[4] === undefined) throw new Error('Unknown fake PR or missing body');
        if (failBodyEdit) throw Object.assign(new Error('Command failed: gh ' + args.join(' ')), { stderr: 'fixture body edit failed' });
        pr.body = args[4];
        return '';
      }
      expect(args.slice(0, 3)).toEqual(['pr', 'view', pullRequest.url]);
      if (args[4] === 'body') {
        if (failBodyRead) throw new Error('fixture body read failed');
        const pr = prs.find((item) => item.url === args[2]);
        if (pr === undefined) throw new Error('Unknown fake PR');
        return JSON.stringify({ body: pr.body });
      }
      return JSON.stringify({ ...pullRequest, headRefName: branch, baseRefName: 'main',
        headRefOid: prHeadSha, baseRefOid: git(remote, ['rev-parse', 'main']),
        mergeCommit: prState === 'MERGED' ? { oid: git(remote, ['rev-parse', 'main']) } : null, state: prState });
    });
    vi.spyOn(GitHubProvider.prototype, 'checkCliStatus').mockReturnValue({ available: true });
    vi.mocked(githubPr.findExistingPr).mockReset().mockImplementation((head, root) => {
      expect(root).toBe(cwd);
      const pr = prs.find((item) => item.branch === head);
      return pr === undefined ? undefined : { number: pr.number, url: pr.url };
    });
    vi.mocked(githubPr.createPullRequest).mockReset().mockImplementation((options, root) => {
      expect(root).toBe(cwd);
      expect(git(remote, ['rev-parse', `refs/heads/${options.branch}`])).toBe(sha);
      prs.push({ ...options, ...pullRequest });
      return { success: true, url: pullRequest.url };
    });
    vi.mocked(githubPr.fetchPrDetails).mockReset().mockImplementation(async (number, root) => {
      expect(root).toBe(cwd);
      const pr = prs.find((item) => item.number === number);
      if (pr === undefined || pr.base === undefined) throw new Error('Unknown fake PR');
      return { number, headBranch: pr.branch, headSha: sha, baseBranch: pr.base, sameRepository: true,
        headRepositoryUrl: 'https://github.com/example/project.git',
        headRepositoryPushUrls: ['https://github.com/example/project.git'] };
    });
  }, 30_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
    await setImmediate();
  });

  function complete(client: Client, overrides: Record<string, unknown> = {}) {
    return client.callTool({ name: 'takt_complete_goal', arguments: { cwd, goalId, expectedSha: sha, summary, humanChecks, ...overrides } });
  }

  function markedBody(body: string) {
    return ['<!-- takt:goal-pr:start -->', body, '<!-- takt:goal-pr:end -->'].join('\n\n');
  }

  function seedPr(base = 'main') {
    prs.push({ ...pullRequest, branch, base, title: objective, body: ['## 目的', objective,
      '## 変更', '- goal-result.txt', '## 確かめたこと', 'Existing review', '## 人が確かめる手順', humanChecks].join('\n\n') });
  }

  async function saveWaitingGoal() {
    await new GoalStore(cwd).update(goalId, (goal) => ({ ...goal, status: 'awaiting_merge',
      completion: { goalBranch: branch, goalSha: sha, targetBranch: 'main', summary, instructions: [],
        changeSummary: { filesChanged: 1, additions: 1, deletions: 0,
          files: [{ path: 'goal-result.txt', additions: 1, deletions: 0 }], truncated: false, totalsTruncated: false } },
    }));
  }


  async function withMerge(action: (client: Client) => Promise<void>) {
    await withServer(cwd, 'manager', async (client) => {
      expect((await client.listTools()).tools.map(({ name }) => name)).toContain(mergeTool);
      await saveWaitingGoal();
      seedPr();
      await new GoalStore(cwd).update(goalId, (goal) => ({ ...goal, pullRequest }));
      git(cwd, ['push', 'origin', `${sha}:refs/heads/approved`]);
      await action(client);
    });
  }

  function merge(client: Client, overrides: Record<string, unknown> = {}) {
    return client.callTool({ name: mergeTool, arguments: { cwd, goalId, prNumber: pullRequest.number, until: 'merge', ...overrides } });
  }

  it.each(['R1', 'R2'] as const)('%s completes locally included work without a saved PR and preserves the summary baseline', async (regression) => {
    const base = git(cwd, ['rev-parse', 'refs/heads/main']);
    const targetBranch = regression === 'R1' ? 'local-only' : 'main';
    const localTarget = regression === 'R1'
      ? git(cwd, ['commit-tree', `${sha}^{tree}`, '-p', base, '-m', 'Squashed goal into local target'])
      : sha;
    git(cwd, ['update-ref', `refs/heads/${targetBranch}`, localTarget]);
    await new GoalStore(cwd).update(goalId, (goal) => ({ ...goal, integrationBranch: targetBranch }));
    expect((await new GoalStore(cwd).get(goalId)).pullRequest).toBeUndefined();
    expect(git(cwd, ['ls-remote', '--heads', 'origin', `refs/heads/${targetBranch}`]))
      .toBe(regression === 'R1' ? '' : `${base}\trefs/heads/main`);
    expect(await isGoalContentIncluded(cwd, sha, localTarget, undefined)).toBe(true);
    const changeSummary = {
      filesChanged: 1, additions: 1, deletions: 0,
      files: [{ path: 'goal-result.txt', additions: 1, deletions: 0 }],
      truncated: false, totalsTruncated: false,
    };

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const response = JSON.parse(firstTextContent(result.content));
      expect(response).toMatchObject({ status: 'merged', sha: localTarget, goal: { status: 'completed' } });
      expect(response.completion.changeSummary).toEqual(changeSummary);
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved).toMatchObject({ status: 'completed', completion: { targetSha: localTarget, changeSummary } });
      expect(saved.pullRequest).toBeUndefined();
      expect(prs).toEqual([]);
      expect(git(cwd, ['rev-parse', `refs/heads/${targetBranch}`])).toBe(localTarget);
      expect(git(remote, ['rev-parse', 'refs/heads/main'])).toBe(base);
    });
  });

  it.each([
    { localMainIsCurrent: false, remoteAdvancesAfterFork: false },
    { localMainIsCurrent: false, remoteAdvancesAfterFork: true },
    { localMainIsCurrent: true, remoteAdvancesAfterFork: false },
  ])('publishes only goal changes with current local main=$localMainIsCurrent and later remote changes=$remoteAdvancesAfterFork', async ({ localMainIsCurrent, remoteAdvancesAfterFork }) => {
    const oldMain = git(cwd, ['rev-parse', 'refs/heads/main']);
    function commitFiles(parent: string, files: Record<string, string>, message: string): string {
      const entries = Object.entries(files).map(([path, contents]) => {
        const blob = git(cwd, ['hash-object', '-w', '--stdin'], contents);
        return `100644 blob ${blob}\t${path}\n`;
      }).join('');
      const tree = git(cwd, ['mktree'], entries);
      return git(cwd, ['commit-tree', tree, '-p', parent, '-m', message]);
    }
    const upstreamFiles = { 'goal-result.txt': 'old result\n', 'upstream-only.txt': 'unrelated main change\n' };
    const fork = commitFiles(oldMain, upstreamFiles, 'Unrelated upstream work');
    sha = commitFiles(fork, { ...upstreamFiles, 'goal-result.txt': 'goal result\nmore evidence\n' }, 'Reviewed goal changes');
    prHeadSha = sha;
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    const remoteMain = remoteAdvancesAfterFork
      ? commitFiles(fork, { ...upstreamFiles, 'later-main.txt': 'later upstream change\n' }, 'Main advances after goal fork')
      : fork;
    git(cwd, ['push', 'origin', `${remoteMain}:refs/heads/main`]);
    const localMain = localMainIsCurrent ? fork : oldMain;
    git(cwd, ['update-ref', 'refs/heads/main', localMain]);
    git(cwd, ['update-ref', 'refs/remotes/origin/main', localMain]);
    expect(git(remote, ['rev-parse', 'refs/heads/main'])).toBe(remoteMain);
    expect(git(cwd, ['rev-parse', 'refs/remotes/origin/main'])).toBe(localMain);
    expect(git(cwd, ['merge-base', remoteMain, sha])).toBe(fork);
    const changeSummary = {
      filesChanged: 1, additions: 2, deletions: 1,
      files: [{ path: 'goal-result.txt', additions: 2, deletions: 1 }],
      truncated: false, totalsTruncated: false,
    };

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      const response = JSON.parse(firstTextContent(result.content));
      expect.soft(saved.completion?.changeSummary).toEqual(changeSummary);
      expect.soft(response.completion.changeSummary).toEqual(changeSummary);
      expect.soft(response.goal.completion.changeSummary).toEqual(changeSummary);
      expect(prs).toHaveLength(1);
      const changes = prs[0]!.body.split('## 変更\n\n')[1]!.split('\n\n## 確かめたこと')[0];
      expect.soft(changes).toBe('- goal-result.txt');
      expect.soft(git(cwd, ['rev-parse', 'refs/heads/main'])).toBe(localMain);
    });
  });

  it('observes a remote merge on the same connection while local main stays unchanged', async () => {
    const base = git(cwd, ['rev-parse', 'main']);
    writeFileSync(join(cwd, 'preserved.txt'), 'local work\n');
    const snapshot = () => ({ head: git(cwd, ['rev-parse', 'HEAD']),
      index: existsSync(join(cwd, '.git', 'index')) ? readFileSync(join(cwd, '.git', 'index')) : undefined,
      file: readFileSync(join(cwd, 'preserved.txt')) });
    const original = snapshot();
    await withMerge(async (client) => {
      const check = () => client.callTool({ name: 'takt_check_goal_completion', arguments: { cwd, goalId } });
      const before = await check();
      expect(JSON.parse(firstTextContent(before.content))).toMatchObject({ included: false, goal: { status: 'awaiting_merge' } });
      git(remote, ['update-ref', 'refs/heads/main', sha]);
      prState = 'MERGED';
      const after = await check();
      expect(JSON.parse(firstTextContent(after.content))).toMatchObject({ included: true, goal: { status: 'completed' } });
      expect((await new GoalStore(cwd).get(goalId)).completion?.targetSha).toBe(sha);
      expect(git(cwd, ['rev-parse', 'main'])).toBe(base);
      expect(snapshot()).toEqual(original);
    });
  });

  it.each([false, true])('checks the newly submitted goal after merging the published PR head (push fails: %s)', async (failPush) => {
    await withServer(cwd, 'manager', async (client) => {
      expect((await complete(client)).isError).toBeUndefined();
    });
    const previousSha = sha;
    const previousBlob = git(cwd, ['rev-parse', `${previousSha}:goal-result.txt`]);
    const nextBlob = git(cwd, ['hash-object', '-w', '--stdin'], 'additional goal result\n');
    const nextTree = git(cwd, ['mktree'], `100644 blob ${previousBlob}\tgoal-result.txt\n100644 blob ${nextBlob}\tnext-result.txt\n`);
    const nextSha = git(cwd, ['commit-tree', nextTree, '-p', previousSha, '-m', 'Additional goal result']);
    git(cwd, ['update-ref', `refs/heads/${branch}`, nextSha]);
    if (failPush) git(cwd, ['remote', 'set-url', '--push', 'origin', join(cwd, 'missing-origin.git')]);
    await withServer(cwd, 'manager', async (client) => {
      const submitted = await complete(client, { expectedSha: nextSha, summary: '追加成果を確認した。' });
      expect(submitted.isError, firstTextContent(submitted.content)).toBeUndefined();
      expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ status: 'awaiting_merge',
        completion: { goalSha: nextSha, summary: '追加成果を確認した。' } });
    });

    const before = await new GoalStore(cwd).get(goalId);
    prHeadSha = git(remote, ['rev-parse', `refs/heads/${branch}`]);
    expect(prHeadSha).toBe(failPush ? previousSha : nextSha);
    expect(git(cwd, ['ls-tree', '--name-only', prHeadSha]).includes('next-result.txt')).toBe(!failPush);
    git(remote, ['update-ref', 'refs/heads/main', prHeadSha]);
    git(cwd, ['update-ref', 'refs/heads/main', prHeadSha]);
    prState = 'MERGED';
    await withServer(cwd, 'manager', async (client) => {
      const checked = await client.callTool({ name: 'takt_check_goal_completion', arguments: { cwd, goalId } });
      expect(checked.isError, firstTextContent(checked.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(checked.content))).toMatchObject({ included: !failPush,
        goal: { status: failPush ? 'awaiting_merge' : 'completed', completion: { goalSha: nextSha } } });
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.pullRequest).toEqual(failPush ? undefined : pullRequest);
      const completed = saved.notifications?.filter(({ kind }) => kind === 'completed') ?? [];
      expect(completed).toHaveLength(failPush ? 0 : 1);
      if (failPush) {
        expect(saved).toEqual(before);
        expect(saved.workLog.at(-1)?.summary).toContain('Goal PR push failed');
        expect(saved.notifications?.at(-1)).toMatchObject({ kind: 'blocked', severity: 'error' });
        expect(saveManagerEvent).toHaveBeenLastCalledWith(cwd, expect.objectContaining({ kind: 'pr_failed', expectedSha: nextSha }), expect.any(Function));
      } else {
        expect(saved.completion?.targetSha).toBe(prHeadSha);
      }
    });
  });

  it('returns a fetch failure instead of using a stale target and preserves the goal', async () => {
    await withMerge(async (client) => {
      const check = () => client.callTool({ name: 'takt_check_goal_completion', arguments: { cwd, goalId } });
      expect((await check()).isError).toBeUndefined();
      const before = await new GoalStore(cwd).get(goalId);
      git(cwd, ['remote', 'set-url', 'origin', join(cwd, 'missing-origin.git')]);
      expect((await check()).isError).toBe(true);
      expect(await new GoalStore(cwd).get(goalId)).toEqual(before);
    });
  });

  it.each([
    { path: 'external merge', additionalCommits: 0, reopened: false },
    { path: 'two review commits', additionalCommits: 2, reopened: false },
    { path: 'reopened goal', additionalCommits: 0, reopened: true },
  ])('completes a mismatched squash through $path without corrective tasks', async ({ additionalCommits, reopened }) => {
    const base = git(cwd, ['rev-parse', 'main']);
    const blob = git(cwd, ['hash-object', '-w', '--stdin'], 'changed during PR review\n');
    const tree = git(cwd, ['mktree'], `100644 blob ${blob}\tgoal-result.txt\n`);
    const merged = git(cwd, ['commit-tree', tree, '-p', base, '-m', 'squashed PR with review changes']);
    git(cwd, ['push', 'origin', `${merged}:refs/heads/merged`]);
    for (let index = 0; index < additionalCommits; index++) {
      prHeadSha = git(cwd, ['commit-tree', tree, '-p', prHeadSha, '-m', `human review change ${index + 1}`]);
    }
    if (additionalCommits > 0) {
      expect(git(cwd, ['rev-list', '--count', `${sha}..${prHeadSha}`])).toBe('2');
      expect(prHeadSha).not.toBe(sha);
    }
    writeFileSync(join(cwd, 'preserved.txt'), 'local work\n');
    const snapshot = () => ({ head: git(cwd, ['rev-parse', 'HEAD']),
      main: git(cwd, ['rev-parse', 'main']), goal: git(cwd, ['rev-parse', branch]),
      index: existsSync(join(cwd, '.git', 'index')) ? readFileSync(join(cwd, '.git', 'index')) : undefined,
      file: readFileSync(join(cwd, 'preserved.txt')) });
    await withMerge(async (client) => {
      const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: { cwd, goalId, ...args } });
      if (reopened) {
        const result = await call('takt_reopen_goal', { reason: '追加作業のため再開する' });
        expect(result.isError, firstTextContent(result.content)).toBeUndefined();
        expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ status: 'created', pullRequest, completion: { goalSha: sha } });
      }
      const original = snapshot();
      const tasks = new TaskRunner(cwd).listTaskStateItems();
      git(remote, ['update-ref', 'refs/heads/main', merged]);
      prState = 'MERGED';
      expect(git(cwd, ['rev-parse', `${sha}^{tree}`])).not.toBe(git(cwd, ['rev-parse', `${merged}^{tree}`]));
      const check = await call('takt_check_goal_completion');
      expect(check.isError, firstTextContent(check.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(check.content))).toMatchObject({ included: true, goal: { status: 'completed' } });
      expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ status: 'completed',
        completion: { goalSha: sha, targetSha: merged } });
      expect(snapshot()).toEqual(original);
      expect(new TaskRunner(cwd).listTaskStateItems()).toEqual(tasks);
    });
  });

  it('keeps an included goal unchanged for a closed PR and completes it when only the PR state changes to merged through MCP', async () => {
    await withMerge(async (client) => {
      git(cwd, ['push', 'origin', `${sha}:refs/heads/main`]);
      expect(await isGoalContentIncluded(cwd, sha, git(remote, ['rev-parse', 'main']), undefined)).toBe(true);
      const store = new GoalStore(cwd);
      await store.update(goalId, (goal) => ({ ...goal, questions: [{
        id: '650e8400-e29b-41d4-a716-446655440001', kind: 'question', recipient: 'human',
        body: '取り込みを確認してください', status: 'pending', createdAt: '2026-11-01T00:00:00.000Z',
      }] }));
      const before = await store.get(goalId);
      const savedFile = join(cwd, '.takt', 'goals', goalId, 'goal.json');
      const savedBytes = readFileSync(savedFile);
      const tasks = new TaskRunner(cwd).listTaskStateItems();
      const check = () => client.callTool({ name: 'takt_check_goal_completion', arguments: { cwd, goalId } });
      prState = 'CLOSED';

      const closed = await check();

      expect(closed.isError, firstTextContent(closed.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(closed.content))).toMatchObject({ included: false, goal: { status: 'awaiting_merge' } });
      expect(await store.get(goalId)).toEqual(before);
      expect(readFileSync(savedFile)).toEqual(savedBytes);
      expect(new TaskRunner(cwd).listTaskStateItems()).toEqual(tasks);

      prState = 'MERGED';
      const merged = await check();
      expect(merged.isError, firstTextContent(merged.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(merged.content))).toMatchObject({ included: true, goal: { status: 'completed' } });
      const completed = await store.get(goalId);
      expect(completed.completion).toEqual({ ...before.completion, targetBranch: 'main', targetSha: sha });
      expect(completed.questions).toEqual([expect.objectContaining({ id: before.questions![0]!.id, status: 'withdrawn' })]);
      expect(completed.notifications?.filter(({ kind }) => kind === 'completed')).toEqual([
        expect.objectContaining({ body: summary }),
      ]);
      expect(new TaskRunner(cwd).listTaskStateItems()).toEqual(tasks);
    });
  });

  it.each(['closed without merge', 'different head', 'different base', 'unavailable GitHub'])('keeps an unincluded goal awaiting merge with %s through MCP', async (condition) => {
    await withMerge(async (client) => {
      if (condition === 'unavailable GitHub') prStatus.command.mockRejectedValue(new Error('not authenticated'));
      else prStatus.command.mockResolvedValue(JSON.stringify({ ...pullRequest,
        headRefName: condition === 'different head' ? 'another-goal' : branch,
        baseRefName: condition === 'different base' ? 'develop' : 'main',
        baseRefOid: git(remote, ['rev-parse', 'main']),
        mergeCommit: condition === 'closed without merge' ? null : { oid: sha },
        state: condition === 'closed without merge' ? 'CLOSED' : 'MERGED',
      }));
      const store = new GoalStore(cwd);
      const before = await store.get(goalId);
      const tasks = new TaskRunner(cwd).listTaskStateItems();
      const result = await client.callTool({ name: 'takt_check_goal_completion', arguments: { cwd, goalId } });
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ included: false, goal: { status: 'awaiting_merge' } });
      expect(await store.get(goalId)).toEqual(before);
      expect(new TaskRunner(cwd).listTaskStateItems()).toEqual(tasks);
    });
  });

  it.each(['paused', 'aborted'] as const)('rejects completion of a %s goal even with a merged PR', async (executionStatus) => {
    await withMerge(async (client) => {
      prState = 'MERGED';
      const store = new GoalStore(cwd);
      await store.update(goalId, (goal) => ({ ...goal, executionStatus }));
      const before = await store.get(goalId);
      const result = await client.callTool({ name: 'takt_check_goal_completion', arguments: { cwd, goalId } });
      expect(result.isError).toBe(true);
      expect(await store.get(goalId)).toEqual(before);
    });
  });

  it.each(['auto', 'approve'])('publishes the reviewed goal branch and creates one PR to main in %s mode', async (mode) => {
    writeFileSync(join(cwd, '.takt', 'config.yaml'), `provider: mock\nvcs_provider: github\nmanager:\n  auto_run: false\n  main_merge: ${mode}\n`);
    invalidateResolvedConfigCache(cwd);
    const base = git(cwd, ['rev-parse', 'main']);
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ status: 'awaiting_merge' });
      expect(git(remote, ['rev-parse', `refs/heads/${branch}`])).toBe(sha);
      expect(git(remote, ['rev-parse', 'refs/heads/main'])).toBe(base);
      expect(git(cwd, ['rev-parse', 'main'])).toBe(base);
      expect(prs).toHaveLength(1);
      expect(prs[0]).toMatchObject({ branch, base: 'main' });
      for (const content of [objective, 'goal-result.txt', summary, humanChecks]) expect(prs[0]!.body).toContain(content);
    });
  });

  it.each([
    { mode: 'auto', path: 'merged PR' }, { mode: 'approve', path: 'merged PR' },
    { mode: 'auto', path: 'included target' }, { mode: 'approve', path: 'included target' },
  ])('saves a legacy-compatible record in $mode mode after completion through the $path', async ({ mode, path }) => {
    writeFileSync(join(cwd, '.takt', 'config.yaml'), `provider: mock\nvcs_provider: github\nmanager:\n  auto_run: false\n  main_merge: ${mode}\n`);
    invalidateResolvedConfigCache(cwd);
    if (path === 'included target') git(cwd, ['update-ref', 'refs/heads/main', sha]);
    await withServer(cwd, 'manager', async (client) => {
      const submitted = await complete(client);
      expect(submitted.isError, firstTextContent(submitted.content)).toBeUndefined();
      if (path === 'merged PR') {
        expect(JSON.parse(firstTextContent(submitted.content))).toMatchObject({ status: 'awaiting_merge' });
        git(remote, ['update-ref', 'refs/heads/main', sha]);
        prState = 'MERGED';
        const checked = await client.callTool({ name: 'takt_check_goal_completion', arguments: { cwd, goalId } });
        expect(checked.isError, firstTextContent(checked.content)).toBeUndefined();
        expect(JSON.parse(firstTextContent(checked.content))).toMatchObject({ included: true, targetSha: sha, goal: { status: 'completed' } });
      } else {
        expect(JSON.parse(firstTextContent(submitted.content))).toMatchObject({ status: 'merged', sha, goal: { status: 'completed' } });
      }
      const saved = JSON.parse(readFileSync(join(cwd, '.takt', 'goals', goalId, 'goal.json'), 'utf8'));
      expect(saved).toMatchObject({ status: 'completed', completion: {
        goalBranch: branch, goalSha: sha, targetBranch: 'main', targetSha: sha, summary, changeSummary: expect.any(Object),
      } });
      expect(saved).not.toHaveProperty('completion.mode');
    });
  });

  it.each(['marked', 'legacy with notes', 'legacy without notes'] as const)(
    'replaces the entire expected PR body through MCP: %s', async (kind) => {
      seedPr();
      const notes = [
        '<!-- This is an auto-generated comment: release notes by coderabbit.ai -->',
        '* 改善  ', '<!-- end of auto-generated comment: release notes by coderabbit.ai -->',
      ].join('\r\n');
      const prefix = kind === 'marked' ? '## 運用メモ\r\n\r\n公開は金曜日  \r\n\r\n' : '';
      const suffix = kind === 'legacy without notes' ? '' : `\n\n${notes}`;
      prs[0]!.body = prefix + (kind === 'marked' ? markedBody(prs[0]!.body) : prs[0]!.body) + suffix;
      await withServer(cwd, 'manager', async (client) => {
        const result = await complete(client);
        expect(result.isError, firstTextContent(result.content)).toBeUndefined();
        const generated = markedBody(['## 目的', objective, '## 変更', '- goal-result.txt',
          '## 確かめたこと', summary, '## 人が確かめる手順', humanChecks].join('\n\n'));
        expect(prs[0]!.body).toBe(prefix + generated + suffix);
        expect(prs).toHaveLength(1);
        expect(githubPr.createPullRequest).not.toHaveBeenCalled();
      });
    },
  );

  it('reuses an existing branch PR across repeated completion requests without duplicating notifications', async () => {
    seedPr();
    await withServer(cwd, 'manager', async (client) => {
      const first = await complete(client);
      expect(first.isError, firstTextContent(first.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      const second = await complete(client);

      expect(second.isError, firstTextContent(second.content)).toBeUndefined();
      expect(prs).toEqual([expect.objectContaining({ ...pullRequest, branch, base: 'main' })]);
      expect(githubPr.createPullRequest).not.toHaveBeenCalled();
      expect(git(remote, ['rev-parse', `refs/heads/${branch}`])).toBe(sha);
      expect(await new GoalStore(cwd).get(goalId)).toEqual(saved);
      expect(saved).toMatchObject({ status: 'awaiting_merge', pullRequest });
    });
  });

  it('refreshes the same PR after additional changes and again at the same SHA on one MCP connection', async () => {
    await withServer(cwd, 'manager', async (client) => {
      const first = await complete(client);
      expect(first.isError, firstTextContent(first.content)).toBeUndefined();
      expect(prs).toHaveLength(1);
      expect(prs[0]!.body).toContain(summary);
      const originalBody = prs[0]!.body;
      const original = await new GoalStore(cwd).get(goalId);
      const notes = [
        '<!-- This is an auto-generated comment: release notes by coderabbit.ai -->',
        '<!-- coderabbit-ai-generated:v1 -->', '', '## Summary by CodeRabbit', '* 検証を追加  ',
        '<!-- end of auto-generated comment: release notes by coderabbit.ai -->',
      ].join('\n');
      const appendix = '## 運用メモ\n\n公開は金曜日  ';
      prs[0]!.body += `\n\n${appendix}\n\n${notes}`;
      const resultBlob = git(cwd, ['hash-object', '-w', '--stdin'], 'goal result\n');
      const testBlob = git(cwd, ['hash-object', '-w', '--stdin'], 'additional test\n');
      const tree = git(cwd, ['mktree'], `100644 blob ${testBlob}\tadditional-test.ts\n100644 blob ${resultBlob}\tgoal-result.txt\n`);
      sha = git(cwd, ['commit-tree', tree, '-p', sha, '-m', 'Add verification coverage']);
      prHeadSha = sha;
      git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
      const updatedSummary = '追加テストとレビュー指摘への対応を確認した。';
      const updatedChecks = '追加した検証結果を画面で確認する。';

      const second = await complete(client, { summary: updatedSummary, humanChecks: updatedChecks });

      expect(second.isError, firstTextContent(second.content)).toBeUndefined();
      const expectedBody = markedBody(['## 目的', objective, '## 変更', '- additional-test.ts', '- goal-result.txt',
        '## 確かめたこと', updatedSummary, '## 人が確かめる手順', updatedChecks].join('\n\n')) + `\n\n${appendix}\n\n${notes}`;
      expect(prs[0]!.body).toBe(expectedBody);
      expect(prs[0]!.body).not.toBe(originalBody);
      expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ id: goalId, branch, pullRequest,
        completion: { goalSha: sha, summary: updatedSummary, humanChecks: updatedChecks, changeSummary: { filesChanged: 2 } } });

      const finalSummary = '同じコミットの確認結果を補足した。';
      const finalChecks = '補足した手順で画面を確認する。';
      const third = await complete(client, { summary: finalSummary, humanChecks: finalChecks });
      expect(third.isError, firstTextContent(third.content)).toBeUndefined();
      expect(prs[0]!.body).toBe(markedBody(['## 目的', objective, '## 変更', '- additional-test.ts', '- goal-result.txt',
        '## 確かめたこと', finalSummary, '## 人が確かめる手順', finalChecks].join('\n\n')) + `\n\n${appendix}\n\n${notes}`);
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved).toMatchObject({ id: goalId, pullRequest, completion: { goalSha: sha, summary: finalSummary, humanChecks: finalChecks } });
      expect(saved.notifications).toEqual(original.notifications);
      expect(prs).toHaveLength(1);
      expect(githubPr.createPullRequest).toHaveBeenCalledOnce();
      expect(git(remote, ['rev-parse', `refs/heads/${branch}`])).toBe(sha);
    });
  });

  it.each([
    { operation: 'read', retry: 'summary' }, { operation: 'edit', retry: 'summary' },
    { operation: 'read', retry: 'checks' }, { operation: 'edit', retry: 'checks' },
    { operation: 'read', retry: 'omitted checks' }, { operation: 'edit', retry: 'omitted checks' },
  ])('reports a body $operation failure and retries the same PR with current $retry', async ({ operation, retry }) => {
    const sent = vi.spyOn(goalNotifications, 'sendSavedGoalNotifications').mockResolvedValue();
    await withServer(cwd, 'manager', async (client) => {
      expect((await complete(client, { summary: '初回確認\n\n- 単体テスト成功' })).isError).toBeUndefined();
      const bodyBefore = prs[0]!.body;
      const before = await new GoalStore(cwd).get(goalId);
      const updatedSummary = '追加の検証に成功した。';
      const updatedChecks = '追加の結果を確認する。';
      vi.mocked(saveManagerEvent).mockClear();
      sent.mockClear();
      sent.mockImplementation(async (_root, previous, current) => {
        expect(previous).toEqual(before);
        expect(current).toEqual(await new GoalStore(cwd).get(goalId));
        expect(current.notifications?.at(-1)).toMatchObject({ kind: 'blocked', severity: 'error' });
      });
      failBodyEdit = operation === 'edit';
      failBodyRead = operation === 'read';
      prStatus.command.mockClear();

      const failed = await complete(client, { summary: updatedSummary, humanChecks: updatedChecks });

      expect(failed.isError, firstTextContent(failed.content)).toBe(true);
      expect(JSON.parse(firstTextContent(failed.content))).toMatchObject({
        pullRequestBodyError: expect.stringContaining(`fixture body ${operation} failed`),
        completion: { summary: updatedSummary, humanChecks: updatedChecks },
      });
      expect(sent).toHaveBeenCalledOnce();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved).toMatchObject({ status: 'awaiting_merge', completion: { goalSha: sha, summary: updatedSummary, humanChecks: updatedChecks } });
      expect(saved.pullRequest).toEqual(pullRequest);
      expect(saved.workLog.at(-1)?.summary).toContain(`fixture body ${operation} failed`);
      expect(saved.notifications).toEqual([...before.notifications!, expect.objectContaining({ kind: 'blocked', severity: 'error' })]);
      expect(saveManagerEvent).toHaveBeenLastCalledWith(cwd, expect.objectContaining({ kind: 'pr_failed', goalId, expectedSha: sha,
        reason: expect.stringContaining(`fixture body ${operation} failed`) }), expect.any(Function));
      expect(prStatus.command.mock.calls.filter(([args]) => args[1] === 'edit')).toHaveLength(operation === 'read' ? 0 : 1);
      expect(prs[0]!.body).toBe(bodyBefore);
    });
    await withServer(cwd, 'manager', async (client) => {
      const saved = await new GoalStore(cwd).get(goalId);
      const updatedSummary = '追加の検証に成功した。';
      const updatedChecks = '追加の結果を確認する。';
      failBodyEdit = false;
      failBodyRead = false;
      sent.mockReset().mockResolvedValue();
      const nextSummary = retry === 'checks' ? updatedSummary : '今回の検証結果で再申請する';
      const nextChecks = retry === 'checks' ? '別の結果を確認する' : updatedChecks;

      const retried = await complete(client, { summary: nextSummary, humanChecks: retry === 'omitted checks' ? undefined : nextChecks });

      expect(retried.isError, firstTextContent(retried.content)).toBeUndefined();
      const expectedCompletion = { ...saved.completion, summary: nextSummary, humanChecks: nextChecks };
      expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ pullRequest, completion: expectedCompletion, notifications: saved.notifications });
      expect(JSON.parse(firstTextContent(retried.content))).toMatchObject({ completion: expectedCompletion,
        goal: { pullRequest, completion: expectedCompletion } });
      expect(prs[0]!.body).toBe(markedBody(['## 目的', objective, '## 変更', '- goal-result.txt',
        '## 確かめたこと', nextSummary, '## 人が確かめる手順', nextChecks].join('\n\n')));
      expect(prs).toHaveLength(1);
      expect(githubPr.createPullRequest).toHaveBeenCalledOnce();
      expect(saveManagerEvent).toHaveBeenCalledOnce();
    });
  });

  it('sends the same Slack PR failure again after a successful body update without republishing the PR', async () => {
    const webhookUrl = 'https://example.test/goal-notice';
    const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok'));
    vi.stubEnv('TAKT_NOTIFY_WEBHOOK', webhookUrl);
    try {
      await withServer(cwd, 'manager', async (client) => {
        expect((await complete(client)).isError).toBeUndefined();
        expect(post).toHaveBeenCalledOnce();

        failBodyEdit = true;
        expect((await complete(client)).isError).toBe(true);
        expect((await complete(client)).isError).toBe(true);
        expect(post).toHaveBeenCalledTimes(2);

        failBodyEdit = false;
        expect((await complete(client)).isError).toBeUndefined();
        expect(post).toHaveBeenCalledTimes(2);

        failBodyEdit = true;
        expect((await complete(client)).isError).toBe(true);
        expect(post.mock.calls.map(([url]) => url)).toEqual([webhookUrl, webhookUrl, webhookUrl]);
        expect(prs).toHaveLength(1);
      });
    } finally { vi.unstubAllEnvs(); }
  });

  it('restores saved PR identity in get and list responses after completion', async () => {
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ goal: { pullRequest } });
    });

    expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ pullRequest, completion: { humanChecks } });
    await withServer(cwd, 'manager', async (client) => {
      const get = await client.callTool({ name: 'takt_get_goal', arguments: { cwd, goalId } });
      const list = await client.callTool({ name: 'takt_list_goals', arguments: { cwd } });
      expect(get.isError).toBeUndefined();
      expect(list.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(get.content))).toMatchObject({ goal: { id: goalId, pullRequest: { ...pullRequest, state: 'open' } } });
      expect(JSON.parse(firstTextContent(list.content))).toMatchObject({ goals: [expect.objectContaining({ id: goalId, pullRequest: { ...pullRequest, state: 'open' } })] });
    });
  });

  it('preserves a body with incomplete TAKT markers and reports the reason without editing', async () => {
    seedPr();
    const body = '<!-- takt:goal-pr:start -->\n' + prs[0]!.body;
    prs[0]!.body = body;
    const sent = vi.spyOn(goalNotifications, 'sendSavedGoalNotifications').mockResolvedValue();
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);
      expect(result.isError).toBe(true);
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ pullRequestBodyError: expect.any(String) });
      expect(prs[0]!.body).toBe(body);
      expect(prStatus.command.mock.calls.filter(([args]) => args[1] === 'edit')).toEqual([]);
      expect(sent).toHaveBeenCalledOnce();
      expect((await new GoalStore(cwd).get(goalId)).notifications?.some(({ kind }) => kind === 'blocked')).toBe(true);
    });
  });

  it('uses the saved integration branch as the PR base', async () => {
    git(cwd, ['push', 'origin', 'release']);
    await new GoalStore(cwd).update(goalId, (goal) => ({ ...goal, integrationBranch: 'release' }));
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(prs).toEqual([expect.objectContaining({ branch, base: 'release' })]);
    });
  });

  it('recovers PR identity and saves missing human checks with one publication notice and prior evidence intact', async () => {
    seedPr();
    await saveWaitingGoal();
    await withServer(cwd, 'manager', async (client) => {
      const store = new GoalStore(cwd);
      const before = await store.get(goalId);

      const result = await complete(client);

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(await store.get(goalId)).toMatchObject({ pullRequest, completion: { ...before.completion, humanChecks } });
      expect((await store.get(goalId)).notifications).toEqual([
        ...(before.notifications ?? []), expect.objectContaining({ kind: 'awaiting_merge', source: 'goal_pr_published' }),
      ]);
      expect(prs).toHaveLength(1);
      expect(githubPr.createPullRequest).not.toHaveBeenCalled();
    });
  });

  it('retries PR preparation with saved human checks instead of replacing them with new input', async () => {
    vi.mocked(githubPr.createPullRequest).mockReturnValueOnce({ success: false, error: 'fixture PR creation failed' });
    await withServer(cwd, 'manager', async (client) => {
      expect((await complete(client)).isError).toBeUndefined();
      const store = new GoalStore(cwd);
      const before = await store.get(goalId);
      expect(before).toMatchObject({ status: 'awaiting_merge', completion: { humanChecks } });
      expect(before.pullRequest).toBeUndefined();
      expect(prs).toEqual([]);

      const result = await complete(client, { summary: '再試行で差し替えてはいけない根拠', humanChecks: '別の確認手順' });

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(prs).toHaveLength(1);
      expect(prs[0]!.body).toBe(markedBody(['## 目的', objective, '## 変更', '- goal-result.txt',
        '## 確かめたこと', summary, '## 人が確かめる手順', humanChecks].join('\n\n')));
      expect(await store.get(goalId)).toMatchObject({ pullRequest, completion: before.completion });
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({
        completion: before.completion, goal: { completion: before.completion },
      });
    });
  });

  it('uses and persists supplied human checks when retrying an approval without saved checks', async () => {
    await saveWaitingGoal();
    const store = new GoalStore(cwd);
    const before = await store.get(goalId);
    expect(before.completion?.humanChecks).toBeUndefined();
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client, { summary: '再試行で差し替えてはいけない根拠' });

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(prs).toHaveLength(1);
      expect(prs[0]!.body).toBe(markedBody(['## 目的', objective, '## 変更', '- goal-result.txt',
        '## 確かめたこと', summary, '## 人が確かめる手順', humanChecks].join('\n\n')));
      const completion = { ...before.completion, humanChecks };
      expect(await store.get(goalId)).toMatchObject({ status: 'awaiting_merge', pullRequest, completion });
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ completion, goal: { completion } });
    });
  });

  it('rejects a PR preparation retry without saved or supplied human checks', async () => {
    await saveWaitingGoal();
    const store = new GoalStore(cwd);
    const before = await store.get(goalId);
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client, { humanChecks: undefined });

      expect(result.isError).toBe(true);
      expect(firstTextContent(result.content)).toContain('humanChecks');
      expect(prs).toEqual([]);
      expect(githubPr.createPullRequest).not.toHaveBeenCalled();
      expect(await store.get(goalId)).toEqual(before);
    });
  });

  it('resubmits new completion evidence after an external goal branch advance on the same connection', async () => {
    vi.mocked(githubPr.createPullRequest).mockReturnValueOnce({ success: false, error: 'fixture PR creation failed' });
    await withServer(cwd, 'manager', async (client) => {
      expect((await complete(client)).isError).toBeUndefined();
      const store = new GoalStore(cwd);
      const before = await store.get(goalId);
      const previousSha = sha;
      expect(before).toMatchObject({ status: 'awaiting_merge', completion: { goalSha: previousSha, summary, humanChecks } });
      expect(before.pullRequest).toBeUndefined();

      const blob = git(remote, ['hash-object', '-w', '--stdin'], 'reviewed goal result\n');
      const tree = git(remote, ['mktree'], `100644 blob ${blob}\tgoal-result.txt\n`);
      sha = git(remote, ['commit-tree', tree, '-p', previousSha, '-m', 'Address goal review']);
      git(remote, ['update-ref', `refs/heads/${branch}`, sha, previousSha]);
      expect(git(cwd, ['rev-parse', branch])).toBe(previousSha);

      const newSummary = '更新した先端で受け入れ条件を確認し直した。';
      const newChecks = '更新後の検証結果を画面で確認する。';
      const result = await complete(client, { summary: newSummary, humanChecks: newChecks });

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(git(cwd, ['rev-parse', branch])).toBe(sha);
      const completion = { goalSha: sha, summary: newSummary, humanChecks: newChecks };
      const saved = await store.get(goalId);
      expect(saved).toMatchObject({ status: 'awaiting_merge', pullRequest, completion });
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ completion, goal: { completion } });
      expect(prs).toHaveLength(1);
      expect(prs[0]!.body).toBe(markedBody(['## 目的', objective, '## 変更', '- goal-result.txt',
        '## 確かめたこと', newSummary, '## 人が確かめる手順', newChecks].join('\n\n')));
      expect(git(remote, ['rev-parse', `refs/heads/${branch}`])).toBe(sha);

      const stale = await complete(client, { expectedSha: previousSha });
      expect(stale.isError).toBe(true);
      expect(await store.get(goalId)).toEqual(saved);
      expect(prs).toHaveLength(1);
    });
  });

  it('resubmits reviewed evidence after the approved SHA is included and the goal tip advances on the same connection', async () => {
    vi.mocked(githubPr.createPullRequest).mockReturnValueOnce({ success: false, error: 'fixture PR creation failed' });
    await withServer(cwd, 'manager', async (client) => {
      const initial = await complete(client);
      expect(initial.isError, firstTextContent(initial.content)).toBeUndefined();
      const store = new GoalStore(cwd);
      const before = await store.get(goalId);
      const approvedSha = sha;
      expect(before).toMatchObject({ status: 'awaiting_merge', completion: { goalSha: approvedSha } });
      expect(before.pullRequest).toBeUndefined();
      const instruction = before.completion!.instructions.find((text) => /already.*included/i.test(text));
      expect(instruction).toMatch(sameTipCorrection);
      expect(instruction).toMatch(advancedTipCorrection);
      expect(JSON.parse(firstTextContent(initial.content)).completion.instructions).toEqual(before.completion!.instructions);

      git(cwd, ['update-ref', 'refs/heads/main', approvedSha]);
      git(remote, ['update-ref', 'refs/heads/main', approvedSha]);
      const blob = git(remote, ['hash-object', '-w', '--stdin'], 'reviewed additional goal result\n');
      const tree = git(remote, ['mktree'], `100644 blob ${blob}\tgoal-result.txt\n`);
      sha = git(remote, ['commit-tree', tree, '-p', approvedSha, '-m', 'Review changes after inclusion']);
      git(remote, ['update-ref', `refs/heads/${branch}`, sha, approvedSha]);
      git(cwd, ['fetch', '--no-tags', 'origin', branch]);
      git(cwd, ['update-ref', `refs/heads/${branch}`, sha, approvedSha]);
      expect(await isGoalContentIncluded(cwd, approvedSha, approvedSha, undefined)).toBe(true);
      expect(await isGoalContentIncluded(cwd, sha, approvedSha, undefined)).toBe(false);

      const reopened = await client.callTool({ name: 'takt_reopen_goal', arguments: { cwd, goalId, reason: '根拠を訂正する' } });
      expect(reopened.isError).toBe(true);
      expect(firstTextContent(reopened.content)).toMatch(sameTipCorrection);
      expect(firstTextContent(reopened.content)).toMatch(advancedTipCorrection);
      expect(firstTextContent(reopened.content)).toContain('takt_check_goal_completion');
      expect(await store.get(goalId)).toEqual(before);

      const correctedEvidence = { summary: '取り込み後の追加変更を含めて完成根拠を確認し直した。', humanChecks: '追加変更の検証結果を確認する。' };
      const stale = await complete(client, { ...correctedEvidence, expectedSha: approvedSha });
      expect(stale.isError).toBe(true);
      expect(await store.get(goalId)).toEqual(before);
      expect(prs).toEqual([]);
      expect(githubPr.createPullRequest).toHaveBeenCalledTimes(1);

      const result = await complete(client, { ...correctedEvidence, expectedSha: sha });
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const completion = { goalSha: sha, ...correctedEvidence };
      const saved = await store.get(goalId);
      expect(saved).toMatchObject({ status: 'awaiting_merge', pullRequest, completion });
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ completion, goal: { completion } });
      expect(prs).toHaveLength(1);
      expect(prs[0]!.body).toBe(markedBody(['## 目的', objective, '## 変更', '- goal-result.txt',
        '## 確かめたこと', correctedEvidence.summary, '## 人が確かめる手順', correctedEvidence.humanChecks].join('\n\n')));
      expect(git(remote, ['rev-parse', `refs/heads/${branch}`])).toBe(sha);
      expect(git(cwd, ['rev-parse', 'main'])).toBe(approvedSha);
    });
  });

  it('corrects the summary for the same approved SHA after inclusion in the target on the same connection', async () => {
    vi.mocked(githubPr.createPullRequest).mockReturnValueOnce({ success: false, error: 'fixture PR creation failed' });
    await withServer(cwd, 'manager', async (client) => {
      expect((await complete(client)).isError).toBeUndefined();
      const store = new GoalStore(cwd);
      const before = await store.get(goalId);
      expect(before).toMatchObject({ status: 'awaiting_merge', completion: { goalSha: sha, summary } });
      expect(before.pullRequest).toBeUndefined();
      git(cwd, ['update-ref', 'refs/heads/main', sha]);
      git(remote, ['update-ref', 'refs/heads/main', sha]);

      const reopened = await client.callTool({ name: 'takt_reopen_goal', arguments: { cwd, goalId, reason: '根拠を訂正する' } });
      expect(reopened.isError).toBe(true);
      expect(await store.get(goalId)).toEqual(before);

      const correctedSummary = '実行済みの検証内容に合わせて完成根拠を訂正した。';
      const result = await complete(client, { summary: correctedSummary });

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const completion = { goalSha: sha, summary: correctedSummary, targetSha: sha };
      expect(await store.get(goalId)).toMatchObject({ status: 'completed', completion });
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ goal: { status: 'completed', completion } });
      expect(prs).toEqual([]);
    });
  });

  it('corrects the saved integration branch and completes the goal once its content is included in the corrected branch', async () => {
    vi.mocked(githubPr.createPullRequest).mockReturnValueOnce({ success: false, error: 'fixture PR creation failed' });
    await withServer(cwd, 'manager', async (client) => {
      expect((await complete(client)).isError).toBeUndefined();
      const store = new GoalStore(cwd);
      expect(await store.get(goalId)).toMatchObject({ status: 'awaiting_merge', integrationBranch: 'main', completion: { goalSha: sha, targetBranch: 'main' } });
      const main = git(cwd, ['rev-parse', 'main']);
      git(cwd, ['update-ref', 'refs/heads/release', sha]);
      git(remote, ['update-ref', 'refs/heads/release', sha]);
      const check = () => client.callTool({ name: 'takt_check_goal_completion', arguments: { cwd, goalId } });
      expect(JSON.parse(firstTextContent((await check()).content))).toMatchObject({ included: false });

      const reason = 'プルリクエストの宛先が release に変わったため';
      const corrected = await client.callTool({ name: 'takt_update_goal_branches', arguments: { cwd, goalId, integrationBranch: 'release', reason } });

      expect(corrected.isError, firstTextContent(corrected.content)).toBeUndefined();
      const saved = await store.get(goalId);
      expect(saved).toMatchObject({ status: 'awaiting_merge', integrationBranch: 'release', completion: { goalSha: sha, targetBranch: 'release', summary } });
      expect(saved.completion?.targetSha).toBeUndefined();
      expect(saved.workLog.at(-1)?.summary).toBe(reason);
      expect(JSON.parse(firstTextContent(corrected.content))).toMatchObject({ goal: { integrationBranch: 'release' }, workLogEntryId: saved.workLog.at(-1)!.id });

      const completed = await check();
      expect(completed.isError, firstTextContent(completed.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(completed.content))).toMatchObject({ included: true, goal: { status: 'completed' } });
      expect(await store.get(goalId)).toMatchObject({ status: 'completed', completion: { targetBranch: 'release', targetSha: sha } });
      expect(git(cwd, ['rev-parse', 'main'])).toBe(main);
    });
  });

  it.each(['completed', 'paused', 'aborted', 'goal branch', 'invalid branch', 'missing reason', 'unknown field', 'outside repository'] as const)(
    'rejects goal branch correction for %s without changing the goal', async (condition) => {
      await saveWaitingGoal();
      const store = new GoalStore(cwd);
      if (condition === 'completed') await store.update(goalId, (goal) => ({ ...goal, status: 'completed', completion: { ...goal.completion!, targetSha: sha } }));
      if (condition === 'paused' || condition === 'aborted') await store.update(goalId, (goal) => ({ ...goal, executionStatus: condition }));
      const before = await store.get(goalId);
      const overrides = condition === 'goal branch' ? { integrationBranch: branch }
        : condition === 'invalid branch' ? { integrationBranch: 'bad branch' }
        : condition === 'missing reason' ? { reason: undefined }
          : condition === 'unknown field' ? { targetBranch: 'release' }
            : condition === 'outside repository' ? { cwd: tmpdir() } : {};
      await withServer(cwd, 'manager', async (client) => {
        const result = await client.callTool({ name: 'takt_update_goal_branches',
          arguments: { cwd, goalId, integrationBranch: 'release', reason: '宛先の訂正', ...overrides } });
        expect(result.isError).toBe(true);
      });
      expect(await store.get(goalId)).toEqual(before);
    },
  );

  it('publishes completion and reopen tool guidance for resubmission and included evidence correction', async () => {
    await withServer(cwd, 'manager', async (client) => {
      const tools = (await client.listTools()).tools;
      const completion = tools.find(({ name }) => name === 'takt_complete_goal')!;
      expect(completion.description).toMatch(/(?:advanc|tip.*chang|new.*tip)/i);
      expect(completion.description).toMatch(/(?:review|recheck|re-check|verify)/i);
      for (const input of ['expectedSha', 'summary', 'humanChecks']) expect(completion.description).toContain(input);
      // 「goal branch」「target branch」は方式の説明に数えない。
      expect(completion.description).toMatch(/(?<!\b(?:goal|target|integration) )\bbranch\b/);
      expect(completion.description).toMatch(/\blocal\b/);
      expect(completion.inputSchema.properties?.humanChecks).toMatchObject({ description: expect.stringMatching(/saved/i) });

      const reopening = tools.find(({ name }) => name === 'takt_reopen_goal')!;
      expect(reopening.description).toMatch(/(?:includ|merg)/i);
      expect(reopening.description).toMatch(/(?:correct|revis|updat)/i);
      expect(reopening.description).toContain('takt_complete_goal');
      expect(reopening.description).toContain('takt_check_goal_completion');
      for (const tool of [completion, reopening]) {
        expect(tool.description).toMatch(sameTipCorrection);
        expect(tool.description).toMatch(advancedTipCorrection);
      }
    });
  });

  it.each(['push', 'PR creation'] as const)('saves local merge instructions after %s failure and recovers the PR on retry', async (failure) => {
    if (failure === 'push') git(cwd, ['remote', 'set-url', '--push', 'origin', join(cwd, 'missing-origin.git')]);
    else vi.mocked(githubPr.createPullRequest).mockReturnValueOnce({ success: false, error: 'fixture PR creation failed' });
    await withServer(cwd, 'manager', async (client) => {
      const failed = await complete(client);
      expect(failed.isError, firstTextContent(failed.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved).toMatchObject({ status: 'awaiting_merge', completion: { goalSha: sha, humanChecks } });
      expect(saved.pullRequest).toBeUndefined();
      expect(saved.workLog.at(-1)?.summary).toMatch(/PR.*failed/i);
      expect(prs).toEqual([]);
      if (failure === 'push') {
        expect(githubPr.createPullRequest).not.toHaveBeenCalled();
        git(cwd, ['config', '--unset', 'remote.origin.pushurl']);
      }

      const retried = await complete(client);
      expect(retried.isError, firstTextContent(retried.content)).toBeUndefined();
      expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ status: 'awaiting_merge', pullRequest });
      expect(prs).toHaveLength(1);
    });
  });

  it.each([false, true])('recovers the same PR after the local completion save fails (existing PR: %s)', async (existing) => {
    if (existing) await withServer(cwd, 'manager', async (client) => {
      expect((await complete(client, { summary: '初回確認\n\n- 単体テスト成功' })).isError).toBeUndefined();
    });
    const before = await new GoalStore(cwd).get(goalId);
    vi.spyOn(GoalStore.prototype, 'update').mockRejectedValueOnce(new Error('fixture save failed'));
    const failedSummary = '追加確認\n\n- 追加テスト成功';
    await withServer(cwd, 'manager', async (client) => {
      expect((await complete(client, { summary: failedSummary })).isError).toBe(true);
      expect(await new GoalStore(cwd).get(goalId)).toEqual(before);
      expect(prs).toHaveLength(1);
      expect(prs[0]!.body).toContain(failedSummary);
    });
    await withServer(cwd, 'manager', async (client) => {
      const finalSummary = '最終確認';
      const retried = await complete(client, { summary: finalSummary });
      expect(retried.isError, firstTextContent(retried.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved).toMatchObject({ status: 'awaiting_merge', pullRequest, completion: { summary: finalSummary, humanChecks } });
      expect(JSON.parse(firstTextContent(retried.content))).toMatchObject({ completion: saved.completion,
        goal: { pullRequest, completion: saved.completion } });
      expect(prs[0]!.body).toBe(markedBody(['## 目的', objective, '## 変更', '- goal-result.txt', '## 確かめたこと', finalSummary,
        '## 人が確かめる手順', humanChecks].join('\n\n')));
      expect(prs).toHaveLength(1);
      expect(githubPr.createPullRequest).toHaveBeenCalledOnce();
    });
  });

  it('rejects an existing PR with a different base instead of creating another PR', async () => {
    seedPr('release');
    const before = await new GoalStore(cwd).get(goalId);
    await withServer(cwd, 'manager', async (client) => {
      expect((await complete(client)).isError).toBe(true);
      expect(githubPr.fetchPrDetails).toHaveBeenCalledOnce();
      expect(await new GoalStore(cwd).get(goalId)).toEqual(before);
      expect(githubPr.createPullRequest).not.toHaveBeenCalled();
      expect(prs).toHaveLength(1);
    });
  });

  it.each(['no origin', 'GitLab', 'unknown host'] as const)('saves awaiting merge without publishing in an unsupported environment: %s', async (environment) => {
    if (environment === 'no origin') git(cwd, ['remote', 'remove', 'origin']);
    else {
      git(cwd, ['remote', 'set-url', 'origin', environment === 'GitLab'
        ? 'https://gitlab.com/example/project.git' : 'https://bitbucket.org/example/project.git']);
      // 外部ホストへ接続せず、PR公開の対応環境の判定を確認する。
      vi.spyOn(goalBranchSync, 'synchronizeGoalBranch').mockResolvedValue({ status: 'unpublished', localSha: sha });
      vi.spyOn(goalGit, 'hasGoalRemoteBranch').mockResolvedValue(true);
      vi.spyOn(goalGit, 'fetchGoalIntegrationBranchSha').mockResolvedValue(git(cwd, ['rev-parse', 'main']));
      writeFileSync(join(cwd, '.takt', 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
      invalidateResolvedConfigCache(cwd);
    }
    await withServer(cwd, 'manager', async (client) => {
      const result = await client.callTool({ name: 'takt_complete_goal', arguments: { cwd, goalId, expectedSha: sha, summary } });
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.status).toBe('awaiting_merge');
      expect(saved.pullRequest).toBeUndefined();
      expect(saved.completion?.goalSha).toBe(sha);
      expect(saved.workLog.at(-1)?.summary).toMatch(/PR/);
      expect(githubPr.findExistingPr).not.toHaveBeenCalled();
      expect(githubPr.createPullRequest).not.toHaveBeenCalled();
    });
  });

  it.each(['prepare', 'merge'] as const)('enqueues %s immediately without launching takt merge', async (until) => {
    saveProjectConfig(cwd, { ...loadProjectConfig(cwd), manager: { autoRun: false, workflows: [] } });
    const spawn = vi.spyOn(processRunner, 'spawnManagedProcess');
    await withMerge(async (client) => {
      const result = await merge(client, { until });
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const payload = JSON.parse(firstTextContent(result.content));
      expect(payload).toMatchObject({ goalId, prNumber: 1950, until, status: 'pending', mergeTask: true,
        workflow: until === 'prepare' ? 'merge-prepare' : 'merge-review-fix-simple' });
      const listed = await client.callTool({ name: 'takt_list_tasks', arguments: { cwd } });
      expect(JSON.parse(firstTextContent(listed.content)).tasks).toEqual([expect.objectContaining({
        name: payload.taskName, mergeTask: true, prNumber: 1950, status: 'pending', goalIntegration: 'direct_push',
      })]);
      expect(new TaskStore(cwd).read().tasks).toEqual([expect.objectContaining({ name: payload.taskName,
        status: 'pending', goal_id: goalId, merge_task: true, pr_number: 1950, branch,
        owner_pid: null, started_at: null, merge_clone_prepared: false })]);
      expect(spawn.mock.calls.filter(([command]) => command === process.execPath)).toEqual([]);
      expect((await new GoalStore(cwd).get(goalId)).status).toBe('awaiting_merge');
    });
  });

  it('rejects duplicate pending and running PR merge tasks', async () => {
    await withMerge(async (client) => {
      expect((await merge(client)).isError).toBeUndefined();
      expect((await merge(client)).isError).toBe(true);
      expect(new TaskStore(cwd).read().tasks).toHaveLength(1);
      new TaskRunner(cwd).claimNextTasks(1);
      expect((await merge(client)).isError).toBe(true);
      expect(new TaskStore(cwd).read().tasks).toHaveLength(1);
    });
  });

  it.each(['cwd', 'goalId', 'prNumber', 'until'])('requires %s and creates no task when it is absent', async (field) => {
    await withMerge(async (client) => {
      expect((await merge(client, { [field]: undefined })).isError).toBe(true);
      expect(new TaskStore(cwd).read().tasks).toEqual([]);
    });
  });

  it.each(['created', 'completed', 'missing PR', 'wrong PR', 'paused', 'aborted', 'missing goal', 'outside repository'] as const)(
    'rejects %s before starting the merge process', async (condition) => {
      const spawn = vi.spyOn(processRunner, 'spawnManagedProcess');
      await withMerge(async (client) => {
        const store = new GoalStore(cwd);
        if (condition === 'created' || condition === 'completed') await store.update(goalId, (goal) => ({ ...goal, status: condition,
          ...(condition === 'completed' ? { completion: { ...goal.completion!, targetSha: sha } } : {}) }));
        if (condition === 'missing PR') await store.update(goalId, (goal) => {
          const record: Record<string, unknown> = { ...goal };
          delete record.pullRequest;
          return GoalSchema.parse(record);
        });
        if (condition === 'paused' || condition === 'aborted') await store.update(goalId, (goal) => ({ ...goal, executionStatus: condition }));
        const overrides = condition === 'wrong PR' ? { prNumber: 1951 }
          : condition === 'missing goal' ? { goalId: '550e8400-e29b-41d4-a716-446655440001' }
            : condition === 'outside repository' ? { cwd: tmpdir() } : {};
        const before = await store.get(goalId);

        expect((await merge(client, overrides)).isError).toBe(true);
        expect(spawn.mock.calls.filter(([command]) => command === process.execPath)).toEqual([]);
        expect(await store.get(goalId)).toEqual(before);
      });
    },
  );

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1950', undefined])('rejects invalid PR number %s before starting a process', async (prNumber) => {
    const spawn = vi.spyOn(processRunner, 'spawnManagedProcess');
    await withMerge(async (client) => {
      const before = await new GoalStore(cwd).get(goalId);
      expect((await merge(client, { prNumber })).isError).toBe(true);
      expect(spawn.mock.calls.filter(([command]) => command === process.execPath)).toEqual([]);
      expect(await new GoalStore(cwd).get(goalId)).toEqual(before);
    });
  });
});

describe('task integration status through MCP with real Git', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'takt-task-integration-')));
    const { mainCommit } = initializeRepository(cwd);
    const integrated = git(cwd, ['commit-tree', 'main^{tree}', '-p', mainCommit, '-m', 'integrated task']);
    const goalTip = git(cwd, ['commit-tree', 'main^{tree}', '-p', integrated, '-m', 'later goal work']);
    const unmerged = git(cwd, ['commit-tree', 'main^{tree}', '-p', mainCommit, '-m', 'unmerged task']);
    const goal = goalRecord();
    git(cwd, ['update-ref', `refs/heads/${goal.branch}`, goalTip]);
    git(cwd, ['update-ref', 'refs/heads/unmerged-task', unmerged]);
    await new GoalStore(cwd).create(goal);
    writeFileSync(join(cwd, '.takt', 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
    const timestamp = '2026-10-30T00:00:00Z';
    const outcomes: Pick<TaskRecord, 'name' | 'status' | 'completion' | 'failure'>[] = [
      { name: 'integrated-task', status: 'completed', completion: { success: true, interrupted: false, sha: integrated } },
      { name: 'unmerged-task', status: 'completed', completion: { success: true, interrupted: false, sha: unmerged } },
      { name: 'pending-task', status: 'pending' },
      { name: 'failed-task', status: 'failed', failure: { error: 'task failed' } },
      { name: 'missing-commit-task', status: 'completed', completion: { success: true, interrupted: false, sha: 'f'.repeat(40) } },
    ];
    const records = outcomes.map<TaskRecord>((record) => ({
      ...record, content: record.name, goal_id: goalId, workflow: 'default', worktree: false, auto_pr: false,
      created_at: timestamp, started_at: record.status === 'pending' ? null : timestamp,
      completed_at: record.status === 'pending' ? null : timestamp,
    }));
    new TaskStore(cwd).update(() => ({ tasks: records }));
  });

  afterEach(() => { rmSync(cwd, { recursive: true, force: true }); });

  async function readTasks() {
    return withServer(cwd, 'manager', async (client) => {
      const result = await client.callTool({ name: 'takt_list_tasks', arguments: { cwd } });
      expect(result.isError).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(MCP_RESPONSE_MAX_BYTES);
      const output = JSON.parse(firstTextContent(result.content)) as { tasks: Record<string, unknown>[] };
      return output.tasks;
    });
  }

  function expectIntegrationStates(tasks: Record<string, unknown>[]) {
    expect(tasks.map(({ name, status, goalIntegration }) => ({ name, status, goalIntegration }))).toEqual([
      { name: 'integrated-task', status: 'completed', goalIntegration: 'integrated' },
      { name: 'unmerged-task', status: 'completed', goalIntegration: 'not_integrated' },
      { name: 'pending-task', status: 'pending', goalIntegration: 'not_integrated' },
      { name: 'failed-task', status: 'failed', goalIntegration: 'not_integrated' },
      { name: 'missing-commit-task', status: 'completed', goalIntegration: 'unknown' },
    ]);
    expect(tasks[4]?.goalIntegrationReason).toEqual(expect.stringMatching(/commit.*(?:missing|not found|unavailable|cannot|could not)|コミット.*(?:見つから|存在し|読み取れ)/i));
    for (const entry of tasks.slice(0, 4)) expect(entry).not.toHaveProperty('goalIntegrationReason');
  }

  it('returns all four integration outcomes from persisted tasks and actual commit ancestry', async () => {
    expectIntegrationStates(await readTasks());
  });

  it('returns the same integration states after recreating the MCP server without persisting them', async () => {
    const tasksPath = join(cwd, '.takt', 'tasks.yaml');
    const goalPath = join(cwd, '.takt', 'goals', goalId, 'goal.json');
    const savedTasks = readFileSync(tasksPath, 'utf8');
    const savedGoal = readFileSync(goalPath, 'utf8');
    const first = await readTasks();
    const restored = await readTasks();
    expectIntegrationStates(first);
    expectIntegrationStates(restored);
    expect(restored.map(({ name, goalIntegration }) => ({ name, goalIntegration })))
      .toEqual(first.map(({ name, goalIntegration }) => ({ name, goalIntegration })));
    expect(readFileSync(tasksPath, 'utf8')).toBe(savedTasks);
    expect(readFileSync(goalPath, 'utf8')).toBe(savedGoal);
  });
});


describe('goal creation through the standalone MCP', () => {
  let cwd: string;
  const createGoalTool = 'takt_create_goal';
  const createdId = '750e8400-e29b-41d4-a716-446655440000';
  const objective = 'MCP から登録したゴールを扱えるようにする';
  const purpose = '入力検証を追加する';

  beforeEach(async () => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'takt-goal-create-')));
    initializeRepository(cwd);
    mkdirSync(join(cwd, '.takt', 'workflows'), { recursive: true });
    writeFileSync(join(cwd, '.takt', 'config.yaml'), [
      'provider: mock', 'branch_name_strategy: romaji', 'base_branch: release',
      'manager:', '  workflows: all', '  auto_run: false',
    ].join('\n'));
    writeFileSync(join(cwd, '.takt', 'workflows', 'safe.yaml'), [
      'name: safe', 'description: fixture safe', 'max_steps: 4', 'initial_step: work',
      'steps:', '  - name: work', '    persona: coder', '    instruction: Implement input validation',
      '    rules:', '      - condition: when(true)', '        next: COMPLETE', '',
    ].join('\n'));
    // registered イベントの配信を検証するため、この describe では実際の保存処理に戻す。
    vi.mocked(saveManagerEvent).mockImplementation(actualManagerEvents.saveManagerEvent!);
  }, 120_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(saveManagerEvent).mockReset();
    rmSync(cwd, { recursive: true, force: true });
    await setImmediate();
  });

  function goalBranches(): string[] {
    return git(cwd, ['for-each-ref', '--format=%(refname)', `refs/heads/takt/*-goal-${createdId.slice(0, 8)}`])
      .split('\n').filter((ref) => ref.length > 0);
  }

  function createArguments(): Record<string, unknown> {
    return {
      cwd, id: createdId, objective, outOfScope: ['GitHub連携'],
      acceptanceCriteria: ['登録したゴールが一覧に現れる'], constraints: ['TypeScript を使う'],
    };
  }

  function createGoalThroughMcp(client: Client) {
    return client.callTool({ name: createGoalTool, arguments: createArguments() });
  }

  it.each([4_000, 31_000])('logs a measured standalone registration with its lifecycle lock held %i ms', async (duration) => {
    await withServer(cwd, 'all', async (client) => {
      const directory = realpathSync(getGlobalConfigDir());
      const managerId = conversationId({ kind: 'repository', repositoryDirectory: cwd });
      const lockPath = join(directory, 'conversations', 'manager-locks', `${managerId}.lock`);
      const original = privateSyncFiles.writePrivateFile;
      const write = vi.spyOn(privateSyncFiles, 'writePrivateFile').mockImplementation((file, ...args) => {
        if (file.startsWith(join(cwd, '.takt', '.goal-registration-')) && file.endsWith('/goal.json')) vi.advanceTimersByTime(2_000);
        original(file, ...args);
      });
      const { result, times } = await whileDaemonSaveLockIsHeld(lockPath, duration, () => createGoalThroughMcp(client));
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(times).toEqual(duration === 4_000 ? [0] : [0, 31_000]);
      expect(new GoalStore(cwd).getSync(createdId).id).toBe(createdId);
      expect(goalBranches()).toHaveLength(1);
      expect(readManagerEvents(cwd).map(({ event }) => event.goalId)).toEqual([createdId]);
      expect(write.mock.calls.filter(([file]) => file.endsWith('/goal.json'))).toHaveLength(1);
      const logs = join(directory, 'daemon-logs');
      const messages = fs.readdirSync(logs).map((file) => (JSON.parse(readFileSync(join(logs, file), 'utf8')) as {message: string}).message);
      expect(messages.filter((message) => message.startsWith('Daemon storage file-locks')).sort()).toEqual(duration === 4_000
        ? ['Daemon storage file-locks attempt=1 outcome=saved lockWaitMs=4000 writeMs=2000']
        : ['Daemon storage file-locks attempt=1 outcome=retry lockWaitMs=30000 writeMs=0',
          'Daemon storage file-locks attempt=2 outcome=saved lockWaitMs=0 writeMs=2000']);
    });
  });

  it.each([10_000, 94_000])('uses the daemon save deadline for a standalone goal registration held %i ms', async (durationMs) => {
    await withServer(cwd, 'all', async (client) => {
      const directory = realpathSync(getGlobalConfigDir());
      const managerId = conversationId({ kind: 'repository', repositoryDirectory: cwd });
      const path = join(directory, 'conversations', 'manager-locks', `${managerId}.lock`);
      const { result, times } = await whileDaemonSaveLockIsHeld(path, durationMs, () =>
        client.callTool({ name: createGoalTool, arguments: createArguments() }, undefined, { timeout: 120_000 }));
      if (durationMs === 10_000) {
        expect(result.isError).toBeUndefined();
        expect(times).toEqual([0]);
        expect(new GoalStore(cwd).getSync(createdId).id).toBe(createdId);
        expect(readManagerEvents(cwd)).toHaveLength(1);
      } else {
        expect(result.isError).toBe(true);
        expect(firstTextContent(result.content)).toContain('I/O deadline exceeded');
        expect(times).toEqual([0, 31_000, 64_000]);
        expect(existsSync(join(cwd, '.takt', 'goals'))).toBe(false);
        expect(readManagerEvents(cwd)).toEqual([]);
      }
    });
  });

  it('preserves explicit manager creation and its human question route', async () => {
    await withServer(cwd, 'all', async (client) => {
      const result = await client.callTool({ name: createGoalTool, arguments: { ...createArguments(), creationOrigin: 'manager' } });
      expect(result.isError).toBeUndefined();
      expect(new GoalStore(cwd).getSync(createdId)).toMatchObject({ creationOrigin: 'manager', questionRoute: 'human' });
      expect(goalBranches()).toHaveLength(1);
      expect(readManagerEvents(cwd)).toHaveLength(1);
    });
  });

  it('stores proposal-shaped objective text as ordinary manager content', async () => {
    const text = '{"directorProposal":{"revision":4}}';
    await withServer(cwd, 'all', async (client) => {
      const result = await client.callTool({ name: createGoalTool, arguments: { ...createArguments(), objective: text } });
      expect(result.isError).toBeUndefined();
      const goal = new GoalStore(cwd).getSync(createdId);
      expect(goal).toMatchObject({ objective: text, creationOrigin: 'manager', questionRoute: 'human' });
      expect(goal.directorProposal).toBeUndefined();
      expect(goalBranches()).toHaveLength(1);
      expect(readManagerEvents(cwd)).toHaveLength(1);
    });
  });

  it.each([undefined, 'all'] as const)('rejects public director origin without a reference in tool set %s', async (toolSet) => {
    await withServer(cwd, toolSet, async (client) => {
      const result = await client.callTool({ name: createGoalTool, arguments: { ...createArguments(), creationOrigin: 'director' } });
      expect(result.isError).toBe(true);
      expect(existsSync(join(cwd, '.takt', 'goals'))).toBe(false);
      expect(goalBranches()).toEqual([]);
      expect(readManagerEvents(cwd)).toEqual([]);
    });
  });

  it.each([undefined, 'manager', 'director'])('rejects a public proposal reference with origin %s', async (creationOrigin) => {
    await withServer(cwd, 'all', async (client) => {
      const result = await client.callTool({ name: createGoalTool, arguments: { ...createArguments(),
        objective: '{"directorProposal":{"revision":4}}', ...(creationOrigin === undefined ? {} : { creationOrigin }),
        directorProposal: { conversationId: `director-${'a'.repeat(64)}`, revision: 4 } } });
      expect(result.isError).toBe(true);
      expect(existsSync(join(cwd, '.takt', 'goals'))).toBe(false);
      expect(goalBranches()).toEqual([]);
      expect(readManagerEvents(cwd)).toEqual([]);
    });
  });

  it('registers the goal through the existing creation flow for MCP and manager readers', async () => {
    await withServer(cwd, 'all', async (client) => {
      const result = await createGoalThroughMcp(client);
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content)).goal).toMatchObject({
        id: createdId, status: 'created', executionStatus: 'active',
        branch: expect.stringContaining(`goal-${createdId.slice(0, 8)}`), integrationBranch: 'release',
      });

      const goalJson = JSON.parse(readFileSync(join(cwd, '.takt', 'goals', createdId, 'goal.json'), 'utf8'));
      expect(goalJson).toMatchObject({
        id: createdId, objective, mode: 'local', status: 'created', executionStatus: 'active', integrationBranch: 'release',
      });
      expect(goalBranches()).toHaveLength(1);
      expect(readManagerEvents(cwd).map(({ event }) => event)).toEqual([
        { kind: 'registered', goalId: createdId, createdAt: expect.any(String) },
      ]);

      const listed = await client.callTool({ name: 'takt_list_goals', arguments: { cwd } });
      expect(listed.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(listed.content)).goals.map((goal: { id: string }) => goal.id)).toContain(createdId);
    });
    await expect(new GoalStore(cwd).get(createdId)).resolves.toMatchObject({ id: createdId, status: 'created' });
  });

  it.each([undefined, 'all'] as const)('rejects a subdirectory without creating a goal with tool set %s', async (toolSet) => {
    const subdirectory = join(cwd, 'sub');
    mkdirSync(subdirectory);

    await withServer(cwd, toolSet, async (client) => {
      const result = await client.callTool({ name: createGoalTool, arguments: {
        ...createArguments(), cwd: subdirectory,
      } });

      expect(result.isError).toBe(true);
      expect(existsSync(join(cwd, '.takt', 'goals'))).toBe(false);
      expect(existsSync(join(subdirectory, '.takt', 'goals'))).toBe(false);
      expect(goalBranches()).toEqual([]);
      expect(readManagerEvents(cwd)).toEqual([]);
    });
  });

  it('rejects a duplicate id with the existing creation error and keeps the saved goal', async () => {
    await withServer(cwd, 'all', async (client) => {
      expect((await createGoalThroughMcp(client)).isError).toBeUndefined();
      const savedGoal = readFileSync(join(cwd, '.takt', 'goals', createdId, 'goal.json'), 'utf8');

      const duplicate = await createGoalThroughMcp(client);

      expect(duplicate.isError).toBe(true);
      const reason = firstTextContent(duplicate.content);
      expect(reason).toContain('Goal creation failed');
      expect(reason).toContain(`Goal already exists: ${createdId}`);
      expect(readFileSync(join(cwd, '.takt', 'goals', createdId, 'goal.json'), 'utf8')).toBe(savedGoal);
      expect(goalBranches()).toHaveLength(1);
      expect(readManagerEvents(cwd)).toHaveLength(1);
    });
  });

  it('rejects schema-invalid input at the tool boundary without creating anything', async () => {
    await withServer(cwd, 'all', async (client) => {
      const result = await client.callTool({ name: createGoalTool, arguments: {
        cwd, id: 'not-a-uuid', objective: '不正な入力', outOfScope: [], acceptanceCriteria: [], constraints: [],
      } });
      expect(result.isError).toBe(true);
      expect(firstTextContent(result.content)).toContain('Input validation error');
      expect(existsSync(join(cwd, '.takt', 'goals'))).toBe(false);
      expect(goalBranches()).toEqual([]);
      expect(readManagerEvents(cwd)).toEqual([]);
    });
  });

  it.each([undefined, 'all', 'manager', 'read-only'] as const)('exposes takt_create_goal only on the standalone tool set %s', async (toolSet) => {
    await withServer(cwd, toolSet, async (client) => {
      const tools = (await client.listTools()).tools;
      const tool = tools.find(({ name }) => name === createGoalTool);
      if (toolSet === undefined || toolSet === 'all') {
        expect(tool).toBeDefined();
        expect(tool!.description).toContain('64 KiB');
        expect(tool!.description).toContain('truncation');
      } else {
        expect(tool).toBeUndefined();
      }
    });
  });

  it.each([undefined, 'all', 'manager', 'read-only'] as const)('exposes takt_answer_goal_question only on the standalone tool set %s', async (toolSet) => {
    await withServer(cwd, toolSet, async (client) => {
      const tools = (await client.listTools()).tools;
      const tool = tools.find(({ name }) => name === 'takt_answer_goal_question');
      if (toolSet === undefined || toolSet === 'all') {
        expect(tool).toBeDefined();
        expect(tool!.description).toContain('64 KiB');
        expect(tool!.description).toContain('truncation');
      } else {
        expect(tool).toBeUndefined();
      }
    });
  });

  it('answers a pending question through the standalone MCP and records the answer and the manager event', async () => {
    const questionId = '650e8400-e29b-41d4-a716-446655440001';
    await withServer(cwd, 'all', async (client) => {
      expect((await createGoalThroughMcp(client)).isError).toBeUndefined();
      await new GoalStore(cwd).update(createdId, (goal) => ({ ...goal, questions: [{
        id: questionId, kind: 'question', recipient: 'human',
        body: '出力形式はどれですか', status: 'pending', createdAt: '2026-11-01T00:00:00.000Z',
      }] }));

      const runSpy = vi.spyOn(autoRun, 'ensureManagerRun').mockResolvedValue(undefined);
      let result;
      try {
        result = await client.callTool({ name: 'takt_answer_goal_question', arguments: {
          cwd, goalId: createdId, questionId, answer: { text: 'CSV' },
        } });
        expect(runSpy).toHaveBeenCalledExactlyOnceWith(cwd);
      } finally {
        runSpy.mockRestore();
      }

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({
        questionId, answer: { text: 'CSV', source: 'mcp' },
      });

      const saved = JSON.parse(readFileSync(join(cwd, '.takt', 'goals', createdId, 'goal.json'), 'utf8'));
      expect(saved.questions).toMatchObject([{
        id: questionId, status: 'answered', answer: { text: 'CSV', source: 'mcp' },
      }]);
      const events = readManagerEvents(cwd).map(({ event }) => event);
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        kind: 'answer', goalId: createdId, questionId, answer: { text: 'CSV', source: 'mcp' },
      });
    });
  });

  it('accepts a goal task enqueue against the created goal', async () => {
    await withServer(cwd, 'all', async (client) => {
      expect((await createGoalThroughMcp(client)).isError).toBeUndefined();
    });
    await withServer(cwd, 'manager', async (client) => {
      const enqueued = await client.callTool({ name: 'takt_enqueue_goal_task', arguments: {
        cwd, goalId: createdId, purpose, task: 'input-validation', workflow: 'safe',
      } });
      expect(enqueued.isError).toBeUndefined();
      const saved = JSON.parse(firstTextContent(enqueued.content));
      expect(saved.workflow).toBe('safe');
      const pending = new TaskRunner(cwd).listPendingTaskItems();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ goalId: createdId, name: saved.taskName });
      expect(await new GoalStore(cwd).get(createdId)).toMatchObject({
        workLog: [expect.objectContaining({ summary: `Submitted ${saved.taskName}: ${purpose}` })],
      });
    });
  });

  it('delivers the registered event to the manager conversation as a known goal', async () => {
    await withServer(cwd, 'all', async (client) => {
      expect((await createGoalThroughMcp(client)).isError).toBeUndefined();
    });
    const saved = readManagerEvents(cwd);
    expect(saved).toHaveLength(1);
    const processed: TurnEvent[] = [];
    const failures = vi.spyOn(turnFailureNotification, 'notifyManagerTurnFailure');
    vi.spyOn(managerMcp, 'connectManagerMcp').mockResolvedValue({ client: new Client({ name: 'run-fixture', version: '1' }), servers: {}, dispose: async () => {} });
    vi.spyOn(MockProvider.prototype, 'setup').mockImplementation(function (this: MockProvider, config) {
      return { call: async (prompt, options) => {
        if (config.name !== 'manager') throw new Error(`Unexpected persona: ${config.name}`);
        expect(options.cwd).toBe(cwd);
        const payload = prompt.split('\n').map((line) => line.trim()).find((line) => line.startsWith('{"event":'));
        if (payload === undefined) throw new Error('Manager event payload was not sent');
        processed.push((JSON.parse(payload) as { event: TurnEvent }).event);
        return { persona: 'manager', status: 'done', timestamp: new Date(), content: '', structuredOutput: { message: 'Goal registration received', summary: null }, sessionId: 'run-manager' };
      } };
    });
    const directory = getGlobalConfigDir();
    const daemon = await conversationDaemon(directory, createConversationRuntime(directory));
    const files = new DaemonPersistedFiles(directory);
    const done = deferred<void>();
    let applied = 0;
    const outcomes: unknown[] = [];
    const apply = daemon.conversations.apply.bind(daemon.conversations);
    vi.spyOn(daemon.conversations, 'apply').mockImplementation(async (result) => {
      outcomes.push(result.outcome);
      await apply(result); if (++applied === saved.length) done.resolve();
    });
    try {
      const inbox = await files.inboxDirectory(cwd);
      for (const record of readManagerEvents(cwd)) await receiveInboxChange({ target: { targetId: cwd, generation: 'inbox',
        conversationId: conversationId({ kind: 'repository', repositoryDirectory: cwd }), kind: 'inbox', directory: inbox },
        path: record.filePath, generation: record.event.createdAt, value: record.event, removed: false }, files, daemon.conversations, daemon.dispatcher);
      await done.promise; await daemon.dispatcher.drain();
    } finally { await daemon.close(); }
    expect(failures).not.toHaveBeenCalled();
    expect(outcomes).toEqual([expect.objectContaining({ kind: 'completed', result: { kind: 'reply', message: 'Goal registration received' } })]);
    expect(processed).toEqual([expect.objectContaining({ kind: 'goal_registered', repositoryDirectory: cwd, goalId: createdId })]);
    expect(readManagerEvents(cwd)).toEqual([]);
    await expect(new GoalStore(cwd).get(createdId)).resolves.toMatchObject({ id: createdId });
  });
});


describe('goal completion without a pull request through manager MCP', () => {
  let cwd: string;
  let remote: string;
  let branch: string;
  let base: string;
  let sha: string;
  const summary = '受け入れ条件を満たした。対象のテストが成功した。';
  const humanChecks = '結果の画面を開き、検証結果が表示されることを確認する。';

  beforeEach(async () => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'takt-goal-without-pr-')));
    base = initializeRepository(cwd).mainCommit;
    mkdirSync(join(cwd, '.takt'), { recursive: true });
    // git のテンプレートが info ディレクトリを作らない環境がある。
    mkdirSync(join(cwd, '.git', 'info'), { recursive: true });
    writeFileSync(join(cwd, '.git', 'info', 'exclude'), '.takt/\n');
    remote = join(cwd, '.takt', 'origin.git');
    git(cwd, ['init', '--bare', remote]);
    git(cwd, ['remote', 'add', 'origin', remote]);
    git(cwd, ['push', 'origin', 'main']);
    invalidateGlobalConfigCache();
    configure(undefined);
    branch = (await registerFixtureGoal(cwd)).branch;
    sha = commitFile(base, 'goal-result.txt', 'goal result\n');
    git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
    // PR を作る誤った実装が成功できる状態にして、呼び出しの有無で区別する。
    vi.spyOn(GitHubProvider.prototype, 'checkCliStatus').mockReturnValue({ available: true });
    vi.mocked(githubPr.findExistingPr).mockReset().mockReturnValue(undefined);
    vi.mocked(githubPr.createPullRequest).mockReset().mockReturnValue({
      success: true, url: 'https://github.com/example/project/pull/1950',
    });
  }, 30_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
    await setImmediate();
  });

  function configure(mainMerge: string | undefined, options: { blockedNotifications?: boolean; baseBranch?: string } = {}) {
    writeFileSync(join(cwd, '.takt', 'config.yaml'), [
      'provider: mock', 'branch_name_strategy: romaji', 'vcs_provider: github',
      ...(options.baseBranch === undefined ? [] : [`base_branch: ${options.baseBranch}`]),
      'manager:', '  auto_run: false',
      ...(mainMerge === undefined ? [] : [`  main_merge: ${mainMerge}`]),
      ...(options.blockedNotifications === false ? ['  notifications:', '    blocked: false'] : []), '',
    ].join('\n'));
    invalidateResolvedConfigCache(cwd);
  }

  function commitFile(parent: string, path: string, content: string): string {
    const blob = git(cwd, ['hash-object', '-w', '--stdin'], content);
    const entries = git(cwd, ['ls-tree', parent]).split('\n').filter((line) => line !== '' && !line.endsWith(`\t${path}`));
    const tree = git(cwd, ['mktree'], [...entries, `100644 blob ${blob}\t${path}`, ''].join('\n'));
    return git(cwd, ['commit-tree', tree, '-p', parent, '-m', `change ${path}`]);
  }

  function commitUnrelatedFile(path: string, content: string): string {
    const blob = git(cwd, ['hash-object', '-w', '--stdin'], content);
    const entries = git(cwd, ['ls-tree', base]).split('\n').filter((line) => line !== '' && !line.endsWith(`\t${path}`));
    const tree = git(cwd, ['mktree'], [...entries, `100644 blob ${blob}\t${path}`, ''].join('\n'));
    return git(cwd, ['commit-tree', tree, '-m', `unrelated ${path}`]);
  }

  function complete(client: Client, overrides: Record<string, unknown> = {}) {
    return client.callTool({ name: 'takt_complete_goal', arguments: { cwd, goalId, expectedSha: sha, summary, ...overrides } });
  }

  async function saveAwaitingMergeWithPullRequest() {
    const pullRequest = { number: 1950, url: 'https://github.com/example/project/pull/1950' };
    await new GoalStore(cwd).update(goalId, (goal) => ({
      ...goal, status: 'awaiting_merge', pullRequest,
      completion: {
        goalBranch: branch, goalSha: sha, targetBranch: 'main', summary, humanChecks, instructions: [],
        changeSummary: { filesChanged: 1, additions: 1, deletions: 0,
          files: [{ path: 'goal-result.txt', additions: 1, deletions: 0 }], truncated: false, totalsTruncated: false },
      },
    }));
    return pullRequest;
  }

  function installPushHook(lines: string[]) {
    mkdirSync(join(remote, 'hooks'), { recursive: true });
    writeFileSync(join(remote, 'hooks', 'pre-receive'), ['#!/bin/sh', ...lines, ''].join('\n'), { mode: 0o755 });
  }

  function localBranches(): string {
    return git(cwd, ['show-ref', '--heads']);
  }

  function remoteBranches(): string[] {
    return git(remote, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']).split('\n');
  }

  function workingCopy(directory: string) {
    return { head: git(directory, ['symbolic-ref', 'HEAD']), commit: git(directory, ['rev-parse', 'HEAD']),
      status: git(directory, ['status', '--porcelain']), files: fs.readdirSync(directory).sort() };
  }

  async function completedNotifications() {
    return (await new GoalStore(cwd).get(goalId)).notifications?.filter(({ kind }) => kind === 'completed') ?? [];
  }

  async function expectNotCompleted() {
    const saved = await new GoalStore(cwd).get(goalId);
    expect(saved.status).toBe('created');
    expect(saved.completion?.targetSha).toBeUndefined();
    expect(await completedNotifications()).toEqual([]);
  }

  async function expectNoPullRequest() {
    expect(githubPr.findExistingPr).not.toHaveBeenCalled();
    expect(githubPr.createPullRequest).not.toHaveBeenCalled();
    const saved = await new GoalStore(cwd).get(goalId);
    expect(saved.pullRequest).toBeUndefined();
    for (const instruction of saved.completion!.instructions) {
      expect(instruction).not.toMatch(/takt_merge_goal_pr|PR preparation/i);
    }
  }

  async function waitsForGoalAgreementLock<T>(
    start: () => Promise<T>,
    whileHeld: () => Promise<void>,
  ): Promise<T> {
    const lockPath = join(cwd, '.takt', `goal-agreement-${goalId}.lock`);
    const acquired = deferred<void>();
    const done = deferred<void>();
    const holding = new FileAsyncLock().exclusive(lockPath, async () => {
      acquired.resolve();
      await done.promise;
    }, { signal: new AbortController().signal, timeoutMs: 30_000 });
    await acquired.promise;
    const waiting = deferred<void>();
    const acquire = FileAsyncLock.prototype.acquire;
    const spy = vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(function (this: FileAsyncLock, path, options) {
      if (path === lockPath) waiting.resolve();
      return acquire.call(this, path, options);
    });
    let pending: Promise<T> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const release = async () => {
      done.resolve();
      await holding;
    };
    try {
      pending = start();
      const timeoutPromise = new Promise<{ kind: 'timeout' }>((resolve) => {
        timeout = setTimeout(() => resolve({ kind: 'timeout' }), 3_000);
      });
      const outcome = await Promise.race([
        waiting.promise.then(() => ({ kind: 'acquire' as const })),
        pending.then(() => ({ kind: 'settled' as const }), () => ({ kind: 'settled' as const })),
        timeoutPromise,
      ]);
      expect(outcome.kind).toBe('acquire');
      await whileHeld();
      await release();
      return await pending;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      spy.mockRestore();
      await release();
      if (pending !== undefined) await pending.catch(() => undefined);
    }
  }

  function saveCompletedTaskResult(existing?: { sha: string; source: string }): { taskName: string; sha: string; source: string } {
    const taskSha = existing?.sha ?? commitFile(base, 'task-result.txt', 'task result\n');
    const source = existing?.source ?? `takt/task-${taskSha.slice(0, 12)}`;
    if (existing === undefined) git(cwd, ['update-ref', `refs/heads/${source}`, taskSha]);
    const runner = new TaskRunner(cwd);
    const added = runner.addTask(existing === undefined ? 'fixture result' : 'another task with the same result', {
      workflow: 'safe', worktree: false, goal_id: goalId, goal_purpose: 'fixture result', branch: source,
    });
    const claimed = runner.claimNextTasks(1)[0]!;
    const task = runner.updateRunningTaskExecution(claimed.name, { runSlug: `run-${taskSha}`, branch: source });
    runner.completeTask({ task, success: true, branch: source,
      completion: { success: true, interrupted: false, branch: source, sha: taskSha },
      response: 'fixture result', executionLog: [], startedAt: '2026-10-07T00:00:00Z', completedAt: '2026-10-07T00:01:00Z' });
    return { taskName: added.name, sha: taskSha, source };
  }

  async function withGoalLockHeld<T>(path: string, kind: 'record' | 'agreement', action: (release: () => Promise<void>) => Promise<T>): Promise<T> {
    const module = pathToFileURL(join(process.cwd(), kind === 'record' ? 'dist/infra/fs/file-lock.js' : 'dist/infra/daemon/lock.js')).href;
    const source = kind === 'record'
      ? `import { withFileLock } from ${JSON.stringify(module)};
        import { existsSync } from 'node:fs';
        withFileLock(process.argv[1], () => {
          process.send('ready');
          const sleep = new Int32Array(new SharedArrayBuffer(4));
          const deadline = Date.now() + 30_000;
          while (!existsSync(process.argv[2]) && Date.now() < deadline) Atomics.wait(sleep, 0, 0, 20);
        });`
      : `import { FileAsyncLock } from ${JSON.stringify(module)};
        const deadline = AbortSignal.timeout(30_000);
        await new FileAsyncLock().exclusiveWithAcquisitionTimeout(process.argv[1], async () => {
          process.send('ready');
          await once(process, 'message', { signal: deadline }).catch((error) => { if (!deadline.aborted) throw error; });
        },
          { signal: new AbortController().signal, timeoutMs: 5000 });`;
    const release = `${path}.test-release`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { once } from 'node:events';\n${source}`, path, release],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const closed = once(child, 'close');
    let released = false;
    const unlock = async () => {
      if (!released) {
        released = true;
        if (kind === 'record') writeFileSync(release, '');
        else if (child.connected) child.send('release');
      }
      const [code] = await closed;
      expect(code).toBe(0);
    };
    try {
      await Promise.race([once(child, 'message'), closed.then(([code]) => { throw new Error(`Lock holder exited: ${code}`); })]);
      return await action(unlock);
    } finally {
      await unlock();
      if (kind === 'record') rmSync(release, { force: true });
    }
  }

  function goalSaveMessages(operation: string): string[] {
    const logs = join(getGlobalConfigDir(), 'daemon-logs');
    return fs.readdirSync(logs).map((file) => (JSON.parse(readFileSync(join(logs, file), 'utf8')) as { message: string }).message)
      .filter((message) => message.startsWith(`Daemon storage ${operation} `));
  }

  it('pushes only the reviewed goal branch and completes without a PR in branch mode', async () => {
    configure('branch');
    const branches = localBranches();

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved).toMatchObject({ status: 'completed', completion: {
        goalBranch: branch, goalSha: sha, targetBranch: 'main', targetSha: sha, mode: 'branch', summary,
      } });
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ completion: saved.completion, goal: { status: 'completed' } });
      expect(remoteBranches()).toEqual([`refs/heads/main ${base}`, `refs/heads/${branch} ${sha}`]);
      expect(localBranches()).toBe(branches);
      await expectNoPullRequest();
    });
  });

  it('checks branch completion against the current target refs without rewriting the record', async () => {
    configure('branch');
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      const check = async (included: boolean) => {
        const checked = await client.callTool({ name: 'takt_check_goal_completion', arguments: { cwd, goalId } });
        expect(checked.isError, firstTextContent(checked.content)).toBeUndefined();
        expect(JSON.parse(firstTextContent(checked.content))).toMatchObject({ included, goal: { status: 'completed' } });
      };

      await check(false);
      git(cwd, ['update-ref', 'refs/heads/main', sha]);
      await check(true);
      git(cwd, ['push', 'origin', 'main']);
      git(cwd, ['update-ref', '-d', 'refs/heads/main']);
      await check(true);
      git(cwd, ['update-ref', '-d', 'refs/remotes/origin/main']);
      await check(false);

      expect(await new GoalStore(cwd).get(goalId)).toEqual(saved);
    });
  });

  it('completes without pushing when a branch mode repository has no origin', async () => {
    configure('branch');
    git(cwd, ['remote', 'remove', 'origin']);
    const branches = localBranches();
    const spawn = vi.spyOn(processRunner, 'spawnManagedProcess');

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ status: 'completed', completion: { targetSha: sha, mode: 'branch' } });
      const gitCommands = spawn.mock.calls.filter(([command]) => command === 'git').map(([, args]) => args);
      expect(gitCommands.length).toBeGreaterThan(0);
      expect(gitCommands.filter((args) => args.includes('push'))).toEqual([]);
      expect(localBranches()).toBe(branches);
      await expectNoPullRequest();
    });
  });

  it('completes branch mode without changeSummary when the target and goal branch have no common ancestor', async () => {
    configure('branch');
    const unrelated = commitUnrelatedFile('goal-result.txt', 'unrelated goal result\n');
    git(cwd, ['update-ref', `refs/heads/${branch}`, unrelated]);
    sha = unrelated;
    const branches = localBranches();

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved).toMatchObject({ status: 'completed', completion: {
        goalBranch: branch, goalSha: unrelated, targetBranch: 'main', targetSha: unrelated, mode: 'branch',
      } });
      expect(saved.completion).not.toHaveProperty('changeSummary');
      expect(git(cwd, ['rev-parse', 'main'])).toBe(base);
      expect(remoteBranches()).toContain(`refs/heads/${branch} ${unrelated}`);
      expect(localBranches()).toBe(branches);
      await expectNoPullRequest();
    });
  });

  it('pushes the goal branch without annotated tags when push.followTags is enabled', async () => {
    configure('branch');
    git(cwd, ['config', 'push.followTags', 'true']);
    git(cwd, ['tag', '-a', 'release-candidate', '-m', 'annotated fixture tag', sha]);
    expect(git(cwd, ['tag'])).toBe('release-candidate');

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(await new GoalStore(cwd).get(goalId))
        .toMatchObject({ status: 'completed', completion: { mode: 'branch', targetSha: sha } });
      expect(remoteBranches()).toContain(`refs/heads/${branch} ${sha}`);
      expect(git(remote, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/tags'])).toBe('');
    });
  });

  it.each([
    { name: 'origin and remote-tracking target', removeOrigin: false, removeTracking: false, pushed: true },
    { name: 'origin without a local or remote-tracking target', removeOrigin: false, removeTracking: true, pushed: true },
    { name: 'no origin and no local target', removeOrigin: true, removeTracking: false, pushed: false },
  ])('completes in branch mode without a local integration branch: $name', async ({ removeOrigin, removeTracking, pushed }) => {
    configure('branch');
    if (removeOrigin) git(cwd, ['remote', 'remove', 'origin']);
    if (removeTracking) git(cwd, ['update-ref', '-d', 'refs/remotes/origin/main']);
    git(cwd, ['update-ref', '-d', 'refs/heads/main']);
    const branches = localBranches();
    const copy = workingCopy(cwd);

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client, { humanChecks: 'Check the goal result' });

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved).toMatchObject({ status: 'completed', completion: {
        goalBranch: branch, goalSha: sha, targetBranch: 'main', targetSha: sha, mode: 'branch',
        humanChecks: 'Check the goal result',
      } });
      if (pushed && !removeTracking) {
        expect(saved.completion?.changeSummary?.files.map((file) => file.path)).toContain('goal-result.txt');
      } else {
        expect(saved.completion).not.toHaveProperty('changeSummary');
      }
      if (pushed) expect(remoteBranches()).toContain(`refs/heads/${branch} ${sha}`);
      expect(localBranches()).toBe(branches);
      expect(localBranches()).not.toContain('refs/heads/main');
      expect(workingCopy(cwd)).toEqual(copy);
      await expectNoPullRequest();
    });
  });

  it('does not complete in local mode when only the remote-tracking integration branch exists', async () => {
    configure('local');
    git(cwd, ['update-ref', '-d', 'refs/heads/main']);
    const tracking = git(cwd, ['rev-parse', 'refs/remotes/origin/main']);
    const branches = localBranches();

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError).toBe(true);
      await expectNotCompleted();
      expect(localBranches()).toBe(branches);
      expect(localBranches()).not.toContain('refs/heads/main');
      expect(git(cwd, ['rev-parse', 'refs/remotes/origin/main'])).toBe(tracking);
    });
  });

  it('keeps the goal incomplete and returns the reason with a blocked notice when the branch push fails', async () => {
    configure('branch');
    installPushHook(['echo "fixture push rejected" >&2', 'exit 1']);
    const branches = localBranches();
    const before = await new GoalStore(cwd).get(goalId);

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const payload = JSON.parse(firstTextContent(result.content));
      expect(payload).toMatchObject({ status: 'blocked', goal: { status: 'created' } });
      expect(payload.reason).toContain('fixture push rejected');
      await expectNotCompleted();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.workLog.slice(before.workLog.length).map((entry) => entry.summary).join('\n')).toContain('fixture push rejected');
      expect(payload.reason).toBe(saved.workLog.at(-1)?.summary);
      expect(saved.notifications?.at(-1)).toMatchObject({ kind: 'blocked', body: payload.reason });
      expect(saved.notifications?.at(-1)).not.toHaveProperty('prFailure');
      expect(localBranches()).toBe(branches);
      expect(remoteBranches()).toEqual([`refs/heads/main ${base}`]);
      expect(githubPr.createPullRequest).not.toHaveBeenCalled();
    });
  });

  it('returns the blocked reason without a blocked notification when blocked notifications are disabled', async () => {
    configure('branch', { blockedNotifications: false });
    installPushHook(['echo "fixture push rejected" >&2', 'exit 1']);

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const payload = JSON.parse(firstTextContent(result.content));
      expect(payload).toMatchObject({ status: 'blocked' });
      expect(payload.reason).toContain('fixture push rejected');
      await expectNotCompleted();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.workLog.at(-1)?.summary).toBe(payload.reason);
      expect(saved.notifications?.some(({ kind }) => kind === 'blocked')).toBeFalsy();
    });
  });

  it('does not complete in branch mode when the goal branch tip advances before the completion is saved', async () => {
    configure('branch');
    const advanced = commitFile(sha, 'advanced.txt', 'advanced goal work\n');
    const script = join(cwd, '.takt', 'advance-goal.cjs');
    writeFileSync(script, [
      "const { execFileSync } = require('node:child_process');",
      "const env = { ...process.env };",
      "for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];",
      `execFileSync('git', ['--git-dir', ${JSON.stringify(join(cwd, '.git'))}, 'update-ref', ${JSON.stringify(`refs/heads/${branch}`)}, ${JSON.stringify(advanced)}], { env });`,
    ].join('\n'));
    installPushHook([`"${process.execPath}" "${script}"`]);

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError).toBe(true);
      await expectNotCompleted();
      expect(git(cwd, ['rev-parse', 'main'])).toBe(base);
      expect(git(cwd, ['rev-parse', branch])).toBe(advanced);
    });
  });

  it('does not complete a goal that is paused while its branch is being pushed', async () => {
    configure('branch');
    const script = join(cwd, '.takt', 'pause-goal.cjs');
    const goalFile = join(cwd, '.takt', 'goals', goalId, 'goal.json');
    writeFileSync(script, [
      "const fs = require('node:fs');",
      `const file = ${JSON.stringify(goalFile)};`,
      "fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), executionStatus: 'paused' }));",
    ].join('\n'));
    installPushHook([`"${process.execPath}" "${script}"`]);

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError).toBe(true);
      expect((await new GoalStore(cwd).get(goalId)).executionStatus).toBe('paused');
      await expectNotCompleted();
    });
  });

  it('does not record a push failure when completion is cancelled during the branch push', async () => {
    configure('branch');
    const started = join(cwd, '.takt', 'push-started');
    installPushHook([`: > "${started}"`, 'sleep 10']);
    const before = await new GoalStore(cwd).get(goalId);
    const controller = new AbortController();

    const pending = completeTaktGoal({ cwd, goalId, expectedSha: sha, summary }, {}, controller.signal);
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 8_000 });
    controller.abort();

    expect((await pending).isError).toBe(true);
    expect(await new GoalStore(cwd).get(goalId)).toEqual(before);
  });

  it('uses the recorded reviewed SHA for an Epic member completed in branch mode', async () => {
    configure('branch');
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
    });
    git(cwd, ['update-ref', `refs/heads/${branch}`, commitFile(sha, 'later.txt', 'later work\n')]);
    const member = { repositoryDirectory: cwd, goalId };

    expect(await resolveEpicTargets({ id: epicWorkspaceId, name: 'epic', repositoryDirectories: [cwd] }, [member]))
      .toEqual([{ ...member, targetSha: sha }]);
  });

  it.each(['fast-forward', 'diverged target', 'same content without ancestry', 'already included'])(
    'merges the reviewed SHA into the local target without pushing or a PR: %s', async (condition) => {
      configure('local');
      const previousTarget = condition === 'diverged target' ? commitFile(base, 'main-only.txt', 'main change\n')
        : condition === 'same content without ancestry' ? git(cwd, ['commit-tree', `${sha}^{tree}`, '-p', base, '-m', 'same content'])
          : condition === 'already included' ? commitFile(sha, 'main-only.txt', 'main change\n')
            : base;
      git(cwd, ['update-ref', 'refs/heads/main', previousTarget]);
      const published = remoteBranches();
      const copy = workingCopy(cwd);

      await withServer(cwd, 'manager', async (client) => {
        const result = await complete(client);

        expect(result.isError, firstTextContent(result.content)).toBeUndefined();
        const merged = git(cwd, ['rev-parse', 'main']);
        const saved = await new GoalStore(cwd).get(goalId);
        expect(saved).toMatchObject({ status: 'completed', completion: {
          goalSha: sha, targetBranch: 'main', targetSha: merged, mode: 'local',
        } });
        expect(git(cwd, ['rev-list', '--count', `${merged}..${sha}`])).toBe('0');
        expect(git(cwd, ['rev-list', '--count', `${merged}..${previousTarget}`])).toBe('0');
        expect(git(cwd, ['ls-tree', '--name-only', merged]).split('\n')).toEqual(
          condition === 'diverged target' || condition === 'already included'
            ? ['goal-result.txt', 'main-only.txt'] : ['goal-result.txt']);
        expect(git(cwd, ['rev-parse', branch])).toBe(sha);
        expect(remoteBranches()).toEqual(published);
        expect(workingCopy(cwd)).toEqual(copy);
        await expectNoPullRequest();
      });
    },
  );

  it.each([
    { location: 'root', included: false }, { location: 'linked', included: false }, { location: 'linked', included: true },
  ])('stops local completion for a target checked out in the $location worktree (already included: $included)', async ({ location, included }) => {
    configure('local');
    if (included) git(cwd, ['update-ref', 'refs/heads/main', sha]);
    const directory = location === 'root' ? cwd : join(cwd, '.takt', 'human main');
    if (location === 'root') git(cwd, ['switch', 'main']);
    else git(cwd, ['worktree', 'add', directory, 'main']);
    const branches = localBranches();
    const copy = workingCopy(directory);

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(firstTextContent(result.content)).toMatch(/checked[ _-]?out|チェックアウト/i);
      await expectNotCompleted();
      expect(localBranches()).toBe(branches);
      expect(workingCopy(directory)).toEqual(copy);
    });
  });

  it('reports a local merge conflict without changing the target or completing the goal', async () => {
    configure('local');
    git(cwd, ['update-ref', 'refs/heads/main', commitFile(base, 'goal-result.txt', 'conflicting main change\n')]);
    const branches = localBranches();
    const published = remoteBranches();

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(firstTextContent(result.content)).toMatch(/conflict|衝突/i);
      await expectNotCompleted();
      expect(localBranches()).toBe(branches);
      expect(remoteBranches()).toEqual(published);
      expect(new TaskRunner(cwd).listTaskStateItems()).toEqual([]);
    });
  });

  it.each(['the goal is paused', 'the target is checked out', 'the target advances', 'the goal branch advances'])(
    'does not update the local target when %s while the merge is being prepared', async (change) => {
    configure('local');
    // origin を外し、ゴールブランチの同期で Git の比較が先に走らないようにする。
    git(cwd, ['remote', 'remove', 'origin']);
    const unrelatedWorktree = join(cwd, '.takt', 'unrelated-worktree');
    if (change === 'the target is checked out') {
      git(cwd, ['config', 'gc.worktreePruneExpire', 'now']);
      git(cwd, ['worktree', 'add', '--detach', unrelatedWorktree, base]);
      rmSync(unrelatedWorktree, { recursive: true });
    }
    const advanced = commitFile(base, 'main-only.txt', 'concurrent main change\n');
    const goalAdvanced = commitFile(sha, 'goal-only.txt', 'concurrent goal change\n');
    const goalFile = join(cwd, '.takt', 'goals', goalId, 'goal.json');
    const spawnManagedProcess = processRunner.spawnManagedProcess;
    let changed = false;
    vi.spyOn(processRunner, 'spawnManagedProcess').mockImplementation((...args) => {
      const [command, gitArgs] = args;
      // 取り込み先の SHA を読んだ後、ref を書き換える前に起きる変化を再現する。
      if (!changed && command === 'git' && (gitArgs.includes('merge-base') || gitArgs.includes('merge-tree'))) {
        changed = true;
        if (change === 'the goal is paused') {
          writeFileSync(goalFile, JSON.stringify({ ...JSON.parse(readFileSync(goalFile, 'utf-8')), executionStatus: 'paused' }));
        } else if (change === 'the target is checked out') {
          git(cwd, ['worktree', 'add', join(cwd, '.takt', 'human main'), 'main']);
        } else if (change === 'the target advances') {
          git(cwd, ['update-ref', 'refs/heads/main', advanced]);
        } else {
          git(cwd, ['update-ref', `refs/heads/${branch}`, goalAdvanced]);
        }
      }
      return spawnManagedProcess(...args);
    });

    await withServer(cwd, 'manager', async (client) => {
      await complete(client);

      expect(changed).toBe(true);
      expect(git(cwd, ['rev-parse', 'main'])).toBe(change === 'the target advances' ? advanced : base);
      await expectNotCompleted();
      if (change === 'the target is checked out') {
        expect(git(cwd, ['worktree', 'list', '--porcelain'])).toContain(`worktree ${unrelatedWorktree}`);
      }
    });
  });

  it('leaves a newer target untouched when it advances during change summary calculation', async () => {
    configure('local');
    const advanced = commitFile(base, 'main-only.txt', 'concurrent main change\n');
    const spawn = processRunner.spawnManagedProcess;
    let advancedDuringSummary = false;
    vi.spyOn(processRunner, 'spawnManagedProcess').mockImplementation((...args) => {
      if (args[0] === 'git' && args[1].includes('--numstat') && args[1].includes(`${base}...${sha}`)) {
        advancedDuringSummary = true;
        git(cwd, ['update-ref', 'refs/heads/main', advanced]);
      }
      return spawn(...args);
    });

    await withServer(cwd, 'manager', async (client) => {
      expect((await complete(client)).isError).toBe(true);
    });

    expect(advancedDuringSummary).toBe(true);
    expect(git(cwd, ['rev-parse', 'main'])).toBe(advanced);
    await expectNotCompleted();
  });

  it('holds the target in a temporary worktree during the local update and removes it even if locked', async () => {
    configure('local');
    const spawnManagedProcess = processRunner.spawnManagedProcess;
    let temporaryWorktree: string | undefined;
    let existsDuringUpdate = false;
    let attempted = false;
    let rejected = false;
    const worktreesBefore = git(cwd, ['worktree', 'list', '--porcelain']);
    vi.spyOn(processRunner, 'spawnManagedProcess').mockImplementation((...args) => {
      const [command, gitArgs] = args;
      if (command === 'git' && gitArgs.includes('worktree') && gitArgs.includes('--no-checkout')) {
        const index = gitArgs.indexOf('--no-checkout');
        temporaryWorktree = gitArgs[index + 1];
      }
      return spawnManagedProcess(...args);
    });
    const updateRef = goalGit.compareAndUpdateGoalBranch;
    vi.spyOn(goalGit, 'compareAndUpdateGoalBranch').mockImplementation((...args) => {
      attempted = true;
      existsDuringUpdate = temporaryWorktree !== undefined && existsSync(temporaryWorktree);
      git(cwd, ['worktree', 'lock', temporaryWorktree!]);
      try {
        git(cwd, ['checkout', 'main']);
      } catch {
        rejected = true;
      }
      return updateRef(...args);
    });

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
    });

    expect(attempted).toBe(true);
    expect(temporaryWorktree).toBeDefined();
    expect(existsDuringUpdate).toBe(true);
    expect(rejected).toBe(true);
    expect(git(cwd, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/feature/current');
    const saved = await new GoalStore(cwd).get(goalId);
    expect(saved).toMatchObject({ status: 'completed', completion: { mode: 'local', targetBranch: 'main' } });
    expect(git(cwd, ['rev-parse', 'main'])).toBe(saved.completion!.targetSha);
    expect(existsSync(temporaryWorktree!)).toBe(false);
    expect(git(cwd, ['worktree', 'list', '--porcelain'])).toBe(worktreesBefore);
  });

  it('removes the temporary worktree when the local target update fails', async () => {
    configure('local');
    const spawnManagedProcess = processRunner.spawnManagedProcess;
    const advanced = commitFile(base, 'main-only.txt', 'concurrent main change\n');
    const worktreesBefore = git(cwd, ['worktree', 'list', '--porcelain']);
    let temporaryWorktree: string | undefined;
    let advancedTarget = false;
    vi.spyOn(processRunner, 'spawnManagedProcess').mockImplementation((...args) => {
      const [command, gitArgs] = args;
      if (command === 'git' && gitArgs.includes('worktree') && gitArgs.includes('--no-checkout')) {
        const index = gitArgs.indexOf('--no-checkout');
        temporaryWorktree = gitArgs[index + 1];
      }
      return spawnManagedProcess(...args);
    });
    const updateRef = goalGit.compareAndUpdateGoalBranch;
    vi.spyOn(goalGit, 'compareAndUpdateGoalBranch').mockImplementation((...args) => {
      advancedTarget = true;
      git(cwd, ['update-ref', 'refs/heads/main', advanced]);
      return updateRef(...args);
    });

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError).toBe(true);
    });

    expect(advancedTarget).toBe(true);
    expect(temporaryWorktree).toBeDefined();
    await expectNotCompleted();
    expect(git(cwd, ['rev-parse', 'main'])).toBe(advanced);
    expect(existsSync(temporaryWorktree!)).toBe(false);
    expect(git(cwd, ['worktree', 'list', '--porcelain'])).toBe(worktreesBefore);
  });

  it('leaves the target unchanged when a pause is saved while reserving the target worktree', async () => {
    configure('local');
    const spawn = processRunner.spawnManagedProcess;
    let paused = false;
    const worktreesBefore = git(cwd, ['worktree', 'list', '--porcelain']);
    vi.spyOn(processRunner, 'spawnManagedProcess').mockImplementation((...args) => {
      const [command, gitArgs] = args;
      const child = spawn(...args);
      if (command !== 'git' || !gitArgs.includes('--no-checkout')) return child;
      return {
        ...child,
        wait: async () => {
          const result = await child.wait();
          await setGoalExecutionStatus(cwd, goalId, 'paused', new AbortController().signal, 'human');
          paused = true;
          return result;
        },
      };
    });

    await withServer(cwd, 'manager', async (client) => {
      expect((await complete(client)).isError).toBe(true);
    });

    expect(paused).toBe(true);
    expect((await new GoalStore(cwd).get(goalId)).executionStatus).toBe('paused');
    await expectNotCompleted();
    expect(git(cwd, ['rev-parse', 'main'])).toBe(base);
    expect(git(cwd, ['worktree', 'list', '--porcelain'])).toBe(worktreesBefore);
  });

  it('restores the local target after a failed completion record write and accepts a retry', async () => {
    configure('local');
    const goalFile = join(cwd, '.takt', 'goals', goalId, 'goal.json');
    const rename = fs.renameSync;
    let targetAtWrite: string | undefined;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(target) === goalFile) {
        targetAtWrite = git(cwd, ['rev-parse', 'main']);
        throw new Error('fixture record write failed');
      }
      rename(source, target);
    });

    await withServer(cwd, 'manager', async (client) => {
      const failure = await complete(client);
      expect(failure.isError).toBe(true);
      expect(firstTextContent(failure.content)).toContain('fixture record write failed');
      expect(targetAtWrite).toBe(sha);
      expect(git(cwd, ['rev-parse', 'main'])).toBe(base);
      await expectNotCompleted();

      spy.mockRestore();
      expect((await complete(client)).isError).toBeUndefined();
      expect(git(cwd, ['rev-parse', 'main'])).toBe(sha);
      expect((await new GoalStore(cwd).get(goalId)).completion?.targetSha).toBe(sha);
    });
  });

  it('does not locally update a destination changed through PR correction before switching modes', async () => {
    configure('approve');

    await withServer(cwd, 'manager', async (client) => {
      const result = await client.callTool({
        name: 'takt_update_goal_branches', arguments: { cwd, goalId, integrationBranch: 'release', reason: 'PR retargeted' },
      });
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
    });
    expect((await new GoalStore(cwd).get(goalId)).integrationBranch).toBe('release');
    configure('local', { baseBranch: 'release' });
    const branches = localBranches();

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);
      expect(result.isError).toBe(true);
      expect(firstTextContent(result.content)).toMatch(/registered integration branch main/u);
    });

    expect(localBranches()).toBe(branches);
    await expectNotCompleted();
  });

  it.each(['project', 'global'] as const)('honors a new %s base_branch for an old goal on the same manager connection', async (scope) => {
    rmSync(join(cwd, '.takt', 'goals', goalId, 'registered-integration-branch.json'));
    configure('local');
    saveGlobalConfig({ language: 'en', autoFetch: false, baseBranch: 'release' });
    const branches = localBranches();
    const configPath = scope === 'project' ? getProjectConfigPath(cwd) : getGlobalConfigPath();

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);
      expect(result.isError).toBe(true);
      expect(firstTextContent(result.content)).toContain('base_branch');
      expect(localBranches()).toBe(branches);

      const config = scope === 'project' ? readFileSync(configPath, 'utf8') : '';
      writeFileSync(configPath, `base_branch: main\n${config}`);
      const retry = await complete(client);
      expect(retry.isError, firstTextContent(retry.content)).toBeUndefined();
    });
    expect(git(cwd, ['rev-parse', 'main'])).toBe(sha);
    expect((await new GoalStore(cwd).get(goalId)).completion?.targetSha).toBe(sha);
  });

  it.each(['project', 'global'] as const)('leaves an old goal incomplete when its %s base_branch approval changes during preparation', async (scope) => {
    rmSync(join(cwd, '.takt', 'goals', goalId, 'registered-integration-branch.json'));
    configure('local', scope === 'project' ? { baseBranch: 'main' } : {});
    saveGlobalConfig({ language: 'en', autoFetch: false, baseBranch: 'main' });
    const configPath = scope === 'project' ? getProjectConfigPath(cwd) : getGlobalConfigPath();
    const revokedConfig = scope === 'project'
      ? readFileSync(configPath, 'utf8').replace('base_branch: main\n', 'base_branch: release\n')
      : '{}\n';
    const spawn = processRunner.spawnManagedProcess;
    let approvalChanged = false;
    vi.spyOn(processRunner, 'spawnManagedProcess').mockImplementation((...args) => {
      if (args[0] === 'git' && args[1].includes('--numstat') && args[1].includes(`${base}...${sha}`)) {
        writeFileSync(configPath, revokedConfig);
        approvalChanged = true;
      }
      return spawn(...args);
    });

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);
      expect(result.isError).toBe(true);
      expect(firstTextContent(result.content)).toContain('base_branch');
    });

    expect(approvalChanged).toBe(true);
    expect(git(cwd, ['rev-parse', 'main'])).toBe(base);
    await expectNotCompleted();
  });

  it('rejects an invalid registered destination even with a matching base_branch', async () => {
    configure('local', { baseBranch: 'main' });
    writeFileSync(join(cwd, '.takt', 'goals', goalId, 'registered-integration-branch.json'), 'null');
    const branches = localBranches();

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);
      expect(result.isError).toBe(true);
      expect(firstTextContent(result.content)).toMatch(/Invalid registered integration branch/u);
    });

    expect(localBranches()).toBe(branches);
    await expectNotCompleted();
  });

  it('completes local mode when invoked from a linked worktree', async () => {
    configure('local');
    const linked = join(cwd, '.takt', 'linked');
    git(cwd, ['worktree', 'add', '--detach', linked, base]);
    mkdirSync(join(linked, '.takt', 'goals', goalId), { recursive: true });
    writeFileSync(join(linked, '.takt', 'config.yaml'), readFileSync(join(cwd, '.takt', 'config.yaml')));
    for (const name of ['goal.json', 'registered-integration-branch.json']) {
      writeFileSync(join(linked, '.takt', 'goals', goalId, name), readFileSync(join(cwd, '.takt', 'goals', goalId, name)));
    }
    const worktreesBefore = git(cwd, ['worktree', 'list', '--porcelain']);
    const rootCopyBefore = workingCopy(cwd);
    const linkedHeadBefore = git(linked, ['rev-parse', 'HEAD']);

    await withServer(linked, 'manager', async (client) => {
      const result = await client.callTool({
        name: 'takt_complete_goal', arguments: { cwd: linked, goalId, expectedSha: sha, summary },
      });

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
    });

    const saved = await new GoalStore(linked).get(goalId);
    expect(saved).toMatchObject({ status: 'completed', completion: { mode: 'local', targetBranch: 'main' } });
    expect(git(cwd, ['rev-parse', 'main'])).toBe(saved.completion!.targetSha);
    expect(workingCopy(cwd)).toEqual(rootCopyBefore);
    expect(git(linked, ['rev-parse', 'HEAD'])).toBe(linkedHeadBefore);
    expect(git(cwd, ['worktree', 'list', '--porcelain'])).toBe(worktreesBefore);
  });

  it('does not run a configured merge driver while merging into the local target', async () => {
    configure('local');
    git(cwd, ['update-ref', 'refs/heads/main', commitFile(base, 'goal-result.txt', 'conflicting main change\n')]);
    const marker = join(cwd, '.takt', 'driver-ran');
    git(cwd, ['config', 'merge.probe.driver', `: > "${marker}"`]);
    writeFileSync(join(cwd, '.git', 'info', 'attributes'), 'goal-result.txt merge=probe\n');

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.status === 'completed' || /conflict|衝突/i.test(firstTextContent(result.content)),
        firstTextContent(result.content)).toBe(true);
      expect(existsSync(marker)).toBe(false);
    });
  });

  it.each(['branch', 'local'] as const)('waits for the goal agreement lock before completing in %s mode', async (mode) => {
    configure(mode);
    await withServer(cwd, 'manager', async (client) => {
      const result = await waitsForGoalAgreementLock(
        () => complete(client),
        async () => {
          const saved = await new GoalStore(cwd).get(goalId);
          expect(saved.status).toBe('created');
          expect(saved.notifications?.some(({ kind }) => kind === 'completed')).toBeFalsy();
        },
      );

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(await new GoalStore(cwd).get(goalId))
        .toMatchObject({ status: 'completed', completion: { mode, targetSha: sha } });
    });
  });

  it('waits for an agreement lock retry before pushing the reviewed branch to origin once', async () => {
    configure('branch');
    const remoteBefore = remoteBranches();
    const lock = join(cwd, '.takt', `goal-agreement-${goalId}.lock`);
    const run = vi.spyOn(goalGit, 'runGoalGit');
    await withServer(cwd, 'manager', async (client) => {
      const { result, times } = await whileDaemonSaveLockIsHeld(lock, 31_000, () => complete(client));

      expect(times).toEqual([0, 31_000]);
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(run.mock.calls.filter(([, args]) => args[0] === 'push')).toHaveLength(1);
      expect(remoteBranches()).not.toEqual(remoteBefore);
      expect(git(remote, ['rev-parse', `refs/heads/${branch}`])).toBe(sha);
      expect(await completedNotifications()).toHaveLength(1);
    });
  });

  it.each(['branch', 'local'] as const)('completes without external operations in %s mode after ten seconds of lock contention', async (mode) => {
    configure(mode);
    git(cwd, ['remote', 'remove', 'origin']);
    const lock = join(cwd, '.takt', `goal-agreement-${goalId}.lock`);
    await withServer(cwd, 'manager', async (client) => {
      await withGoalLockHeld(lock, 'agreement', async (release) => {
        const pending = complete(client);
        void pending.catch(() => {});
        await delay(10_000);
        await expectNotCompleted();
        expect(git(cwd, ['rev-parse', 'main'])).toBe(base);
        await release();
        const result = await pending;
        expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      });
      expect((await complete(client)).isError).toBeUndefined();
      expect(await completedNotifications()).toHaveLength(1);
      expect(git(cwd, ['rev-parse', 'main'])).toBe(mode === 'local' ? sha : base);
      expect(goalSaveMessages('goal-agreement')).toEqual(expect.arrayContaining([
        expect.stringMatching(/attempt=1 outcome=saved lockWaitMs=\d{4,} writeMs=\d+/u),
      ]));
    });
  }, 25_000);

  it.each(['approve', 'auto'] as const)('records already included work once after %s agreement lock contention', async (mode) => {
    configure(mode);
    git(cwd, ['remote', 'remove', 'origin']);
    git(cwd, ['update-ref', 'refs/heads/main', sha]);
    const lock = join(cwd, '.takt', `goal-agreement-${goalId}.lock`);
    await withServer(cwd, 'manager', async (client) => {
      const { result, times } = await whileDaemonSaveLockIsHeld(lock, 10_000, () => complete(client));
      expect(times).toEqual([0]);
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ status: 'merged', sha });
      expect((await complete(client)).isError).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved).toMatchObject({ status: 'completed', completion: { goalSha: sha, targetSha: sha } });
      expect(saved.pullRequest).toBeUndefined();
      expect(await completedNotifications()).toHaveLength(1);
      expect(git(cwd, ['rev-parse', 'main'])).toBe(sha);
    });
  });

  it.each(['approve', 'auto'] as const)('records already included work with a saved PR after %s agreement lock contention', async (mode) => {
    configure(mode);
    git(cwd, ['push', 'origin', `${sha}:refs/heads/main`, branch]);
    const pullRequest = await saveAwaitingMergeWithPullRequest();
    const store = new GoalStore(cwd);
    const branches = localBranches();
    const remoteBefore = remoteBranches();
    const lock = join(cwd, '.takt', `goal-agreement-${goalId}.lock`);
    const spawn = vi.spyOn(processRunner, 'spawnManagedProcess');
    await withServer(cwd, 'manager', async (client) => {
      const { result, times } = await whileDaemonSaveLockIsHeld(lock, 10_000, () => complete(client));

      expect(times).toEqual([0]);
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ status: 'merged', sha });
      const saved = await store.get(goalId);
      expect(saved).toMatchObject({ status: 'completed', pullRequest, completion: { goalSha: sha, targetSha: sha } });
      expect((await complete(client)).isError).toBeUndefined();
      expect(await store.get(goalId)).toEqual(saved);
      expect(await completedNotifications()).toHaveLength(1);
      expect(goalSaveMessages('goal-agreement')).toContainEqual(
        expect.stringMatching(/attempt=1 outcome=saved lockWaitMs=10000 writeMs=\d+/u),
      );
      expect(githubPr.findExistingPr).not.toHaveBeenCalled();
      expect(githubPr.createPullRequest).not.toHaveBeenCalled();
      expect(prStatus.command).not.toHaveBeenCalled();
      const gitCommands = spawn.mock.calls.filter(([command]) => command === 'git').map(([, args]) => args);
      expect(gitCommands.some((args) => args.includes('push') || args.includes('update-ref'))).toBe(false);
      expect(localBranches()).toBe(branches);
      expect(remoteBranches()).toEqual(remoteBefore);
    });
  });

  it.each([
    { mode: 'approve', target: 'origin' },
    { mode: 'auto', target: 'local' },
  ] as const)('records the advanced $target target once in $mode mode after waiting for the agreement lock', async ({ mode, target }) => {
    configure(mode);
    const nextTargetSha = commitFile(sha, 'other-work.txt', 'other work\n');
    const targetRepo = target === 'origin' ? remote : cwd;
    if (target === 'origin') {
      git(cwd, ['push', 'origin', `${sha}:refs/heads/main`, branch]);
      git(remote, ['fetch', '--no-write-fetch-head', cwd, nextTargetSha]);
      await saveAwaitingMergeWithPullRequest();
    } else {
      git(cwd, ['update-ref', 'refs/heads/main', sha, base]);
    }
    const store = new GoalStore(cwd);
    const before = await store.get(goalId);
    const spawn = vi.spyOn(processRunner, 'spawnManagedProcess');
    const inclusion = vi.spyOn(goalGit, 'isGoalContentIncluded');
    const webhookUrl = 'https://example.test/goal-notice';
    const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok'));
    vi.stubEnv('TAKT_NOTIFY_WEBHOOK', webhookUrl);
    try {
      await withServer(cwd, 'manager', async (client) => {
        const result = await waitsForGoalAgreementLock(() => complete(client), async () => {
          expect(inclusion).toHaveBeenCalledExactlyOnceWith(cwd, sha, sha, expect.any(AbortSignal));
          expect(await store.get(goalId)).toEqual(before);
          expect(post).not.toHaveBeenCalled();
          git(targetRepo, ['update-ref', 'refs/heads/main', nextTargetSha, sha]);
        });

        expect(result.isError, firstTextContent(result.content)).toBeUndefined();
        expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ status: 'merged', sha: nextTargetSha });
        const saved = await store.get(goalId);
        expect(saved).toMatchObject({ status: 'completed', completion: { goalSha: sha, targetSha: nextTargetSha } });
        expect(saved.pullRequest).toEqual(before.pullRequest);
        expect(post.mock.calls.map(([url]) => url)).toEqual([webhookUrl]);

        expect((await complete(client)).isError).toBeUndefined();
        expect(await store.get(goalId)).toEqual(saved);
        expect(await completedNotifications()).toHaveLength(1);
        expect(post.mock.calls.map(([url]) => url)).toEqual([webhookUrl]);
        expect(githubPr.findExistingPr).not.toHaveBeenCalled();
        expect(githubPr.createPullRequest).not.toHaveBeenCalled();
        expect(prStatus.command).not.toHaveBeenCalled();
        const gitCommands = spawn.mock.calls.filter(([command]) => command === 'git').map(([, args]) => args);
        expect(gitCommands.some((args) => args.includes('push') || args.includes('update-ref'))).toBe(false);
        const comparisonSha = target === 'origin' ? nextTargetSha : base;
        expect(gitCommands).toContainEqual(expect.arrayContaining(['diff', `${comparisonSha}...${sha}`]));
        expect(git(cwd, ['rev-parse', 'main'])).toBe(target === 'local' ? nextTargetSha : base);
        expect(git(remote, ['rev-parse', 'main'])).toBe(target === 'origin' ? nextTargetSha : base);
        expect(git(cwd, ['rev-parse', branch])).toBe(sha);
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { mode: 'auto', change: 'local target' },
    { mode: 'approve', change: 'origin target' },
    { mode: 'auto', change: 'reviewed branch' },
    { mode: 'approve', change: 'cancellation' },
  ] as const)('rejects included $mode completion after $change during the goal save lock wait', async ({ mode, change }) => {
    configure(mode);
    const advanced = commitFile(sha, 'later.txt', 'later work\n');
    if (change === 'origin target') {
      git(cwd, ['push', 'origin', `${sha}:refs/heads/main`, branch]);
      await saveAwaitingMergeWithPullRequest();
    } else {
      git(cwd, ['remote', 'remove', 'origin']);
      git(cwd, ['update-ref', 'refs/heads/main', sha, base]);
    }
    const store = new GoalStore(cwd);
    const before = await store.get(goalId);
    const recordLock = join(cwd, '.takt', 'goals', goalId, 'goal.json.lock');
    const controller = new AbortController();
    vi.spyOn(slackWebhook, 'getSlackWebhookUrl').mockReturnValue('https://example.test/goal-hook');
    const notify = vi.spyOn(slackWebhook, 'sendSlackNotification').mockResolvedValue();
    const held = deferred<void>();
    const release = deferred<void>();
    const holder = withGoalExecutionLockAsync(cwd, async () => {
      held.resolve();
      await release.promise;
    });
    await Promise.race([held.promise, holder]);
    const pending = completeTaktGoal({ cwd, goalId, expectedSha: sha, summary }, {}, controller.signal);
    try {
      await vi.waitFor(() => expect(existsSync(recordLock)).toBe(true), { timeout: 5_000 });
      expect(await store.get(goalId)).toEqual(before);
      if (change === 'cancellation') controller.abort();
      else if (change === 'origin target') {
        git(cwd, ['push', 'origin', `${advanced}:refs/heads/main`]);
        expect(git(cwd, ['rev-parse', 'refs/remotes/origin/main'])).toBe(advanced);
      } else {
        const ref = change === 'local target' ? 'refs/heads/main' : `refs/heads/${branch}`;
        git(cwd, ['update-ref', ref, advanced, sha]);
      }
    } finally {
      release.resolve();
      await holder;
      await pending;
    }
    const result = await pending;
    const saved = await store.get(goalId);
    expect({
      error: result.isError, status: saved.status, targetSha: saved.completion?.targetSha,
      notifications: saved.notifications, deliveries: notify.mock.calls.length,
    }, firstTextContent(result.content)).toEqual({
      error: true, status: before.status, targetSha: before.completion?.targetSha,
      notifications: before.notifications, deliveries: 0,
    });
    expect(saved).toEqual(before);
  });

  it.each(['branch', 'local', 'approve'] as const)('leaves the ref and record unchanged when %s completion exhausts agreement lock retries', async (mode) => {
    configure(mode);
    git(cwd, ['remote', 'remove', 'origin']);
    if (mode === 'approve') git(cwd, ['update-ref', 'refs/heads/main', sha]);
    const lock = join(cwd, '.takt', `goal-agreement-${goalId}.lock`);
    await withServer(cwd, 'manager', async (client) => {
      const { result, times } = await whileDaemonSaveLockIsHeld(lock, 94_000,
        () => client.callTool({ name: 'takt_complete_goal', arguments: { cwd, goalId, expectedSha: sha, summary } }, undefined, { timeout: 120_000 }));
      expect(times).toEqual([0, 31_000, 64_000]);
      expect(result.isError).toBe(true);
      expect(firstTextContent(result.content)).toContain('I/O deadline exceeded');
      await expectNotCompleted();
      expect(git(cwd, ['rev-parse', 'main'])).toBe(mode === 'approve' ? sha : base);
      expect(goalSaveMessages('goal-agreement').sort()).toEqual([
        'Daemon storage goal-agreement attempt=1 outcome=retry lockWaitMs=30000 writeMs=0',
        'Daemon storage goal-agreement attempt=2 outcome=retry lockWaitMs=30000 writeMs=0',
        'Daemon storage goal-agreement attempt=3 outcome=exhausted lockWaitMs=30000 writeMs=0',
      ]);
    });
  }, 20_000);

  it('waits for the real goal record lock before moving the integration ref and records the result once', async () => {
    configure('branch');
    const task = saveCompletedTaskResult();
    const record = join(cwd, '.takt', 'goals', goalId, 'goal.json');
    await withServer(cwd, 'manager', async (client) => {
      const integrate = () => client.callTool({ name: 'takt_merge_goal_task', arguments: { cwd, goalId, taskName: task.taskName, expectedSha: task.sha } });
      await withGoalLockHeld(`${record}.lock`, 'record', async (release) => {
        const pending = integrate();
        void pending.catch(() => {});
        await delay(10_000);
        expect(git(cwd, ['rev-parse', branch])).toBe(sha);
        expect((await new GoalStore(cwd).get(goalId)).workLog).toEqual([]);
        await release();
        const result = await pending;
        expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      });
      expect((await integrate()).isError).toBeUndefined();
      expect(git(cwd, ['merge-base', '--is-ancestor', task.sha, branch])).toBe('');
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.workLog).toHaveLength(1);
      expect(saved.notifications?.filter(({ kind }) => kind === 'progress')).toHaveLength(1);
      expect(goalSaveMessages('goal-store-update')).toEqual(expect.arrayContaining([
        expect.stringMatching(/attempt=1 outcome=saved lockWaitMs=\d{4,} writeMs=\d+/u),
      ]));
    });
  }, 25_000);

  it('restores the integration ref after an unpublished record and reuses a published record on resubmission', async () => {
    configure('branch');
    const task = saveCompletedTaskResult();
    const record = join(cwd, '.takt', 'goals', goalId, 'goal.json');
    const rename = fs.renameSync;
    let published = false;
    let writes = 0;
    let retryContents: string | undefined;
    const write = privateSyncFiles.writePrivateFile;
    vi.spyOn(privateSyncFiles, 'writePrivateFile').mockImplementation((file, ...args) => {
      if (file === record && !published) expect(git(cwd, ['rev-parse', branch])).toBe(sha);
      write(file, ...args);
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to !== record) return rename(from, to);
      writes++;
      expect(git(cwd, ['rev-parse', branch])).not.toBe(sha);
      if (!published) throw new Error('Integration record was not published');
      if (writes === 2) {
        retryContents = readFileSync(from, 'utf8');
        throw Object.assign(new Error('Transient failure before publication'), { code: 'EIO' });
      }
      expect(readFileSync(from, 'utf8')).toBe(retryContents);
      rename(from, to);
      throw Object.assign(new Error('Integration record publication result was lost'), { code: 'EIO' });
    });
    await withServer(cwd, 'manager', async (client) => {
      const integrate = () => client.callTool({ name: 'takt_merge_goal_task', arguments: { cwd, goalId, taskName: task.taskName, expectedSha: task.sha } });
      const failure = await integrate();
      expect(failure.isError).toBe(true);
      expect(firstTextContent(failure.content)).toContain('Integration record was not published');
      expect(git(cwd, ['rev-parse', branch])).toBe(sha);
      expect(git(cwd, ['for-each-ref', 'refs/takt/goal-integration'])).toBe('');
      expect((await new GoalStore(cwd).get(goalId)).workLog).toEqual([]);
      published = true;
      expect((await integrate()).isError).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect((await integrate()).isError).toBeUndefined();
      expect(writes).toBe(3);
      expect(await new GoalStore(cwd).get(goalId)).toEqual(saved);
      expect(saved.workLog).toHaveLength(1);
      expect(saved.notifications?.filter(({ kind }) => kind === 'progress')).toHaveLength(1);
    });
  });

  it.each(['create', 'delete'] as const)('recovers from a Git operation ref %s failure during publication', async (operation) => {
    configure('branch');
    const task = saveCompletedTaskResult();
    const hooks = join(cwd, '.git', 'fault-hooks');
    const injected = join(hooks, 'injected');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'reference-transaction'), [
      '#!/bin/sh',
      '[ "$1" = prepared ] || exit 0',
      'while read -r old new ref; do',
      '  case "$ref" in refs/takt/goal-integration/*) ;; *) continue ;; esac',
      operation === 'create'
        ? '  path=".git/$ref.lock"'
        : '  case "$new" in *[!0]*) continue ;; esac; path=".git/packed-refs.new"',
      '  if [ -f "$path" ]; then',
      '    rm -- "$path" || exit 1',
      '    touch .git/fault-hooks/injected',
      '  fi',
      'done',
      'exit 0',
    ].join('\n') + '\n', { mode: 0o755 });
    // Enable the fault hook only in this fixture's goal Git calls.
    const environment = goalGit.buildGoalGitEnvironment;
    const envSpy = vi.spyOn(goalGit, 'buildGoalGitEnvironment').mockImplementation(async (project, signal) => {
      const env = await environment(project, signal);
      const count = Number(env.GIT_CONFIG_COUNT ?? '0');
      return { ...env, GIT_CONFIG_COUNT: String(count + 1),
        [`GIT_CONFIG_KEY_${count}`]: 'core.hooksPath', [`GIT_CONFIG_VALUE_${count}`]: hooks };
    });
    const record = join(cwd, '.takt', 'goals', goalId, 'goal.json');
    const rename = fs.renameSync;
    const writer = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (operation === 'delete' && to === record) {
        git(cwd, ['pack-refs', '--all']);
        throw new Error('Fixture goal publication failed');
      }
      rename(from, to);
    });
    vi.spyOn(slackWebhook, 'getSlackWebhookUrl').mockReturnValue('https://example.test/goal-hook');
    const notify = vi.spyOn(slackWebhook, 'sendSlackNotification').mockResolvedValue();

    await withServer(cwd, 'manager', async (client) => {
      const integrate = () => client.callTool({
        name: 'takt_merge_goal_task', arguments: { cwd, goalId, taskName: task.taskName, expectedSha: task.sha },
      });
      const first = await integrate();
      envSpy.mockRestore();
      writer.mockRestore();
      expect(existsSync(injected)).toBe(true);
      expect(first.isError).toBe(true);
      const afterFailure = {
        branchSha: git(cwd, ['rev-parse', branch]),
        operationSha: git(cwd, ['for-each-ref', '--format=%(objectname)', 'refs/takt/goal-integration']),
      };
      const unchanged = await new GoalStore(cwd).get(goalId);
      expect(unchanged.workLog).toEqual([]);
      expect(unchanged.notifications ?? []).toEqual([]);
      expect(notify).not.toHaveBeenCalled();

      const retry = await integrate();
      const saved = await new GoalStore(cwd).get(goalId);
      expect({
        refRestored: afterFailure.branchSha === sha,
        operationRetained: afterFailure.operationSha !== '',
        retryError: retry.isError,
        logs: saved.workLog.length,
        notices: saved.notifications?.length ?? 0,
        deliveries: notify.mock.calls.length,
      }, firstTextContent(retry.content)).toEqual({
        refRestored: true, operationRetained: operation === 'delete', retryError: undefined,
        logs: 1, notices: 1, deliveries: 1,
      });
      const mergedSha = git(cwd, ['rev-parse', branch]);
      expect(git(cwd, ['merge-base', task.sha, mergedSha])).toBe(task.sha);
      expect(JSON.parse(firstTextContent(retry.content))).toMatchObject({ status: 'merged', sha: mergedSha });
      expect(saved.notifications?.map(({ kind }) => kind)).toEqual(['progress']);
      expect((await integrate()).isError).toBeUndefined();
      expect(await new GoalStore(cwd).get(goalId)).toEqual(saved);
      expect(git(cwd, ['for-each-ref', 'refs/takt/goal-integration'])).toBe('');
      expect(notify).toHaveBeenCalledOnce();
    });
  });

  describe('goal storage after publication', () => {
    it.each([
      { operation: 'integration', readFails: false },
      { operation: 'integration', readFails: true },
      { operation: 'local completion', readFails: true },
    ])('preserves a published $operation after cleanup fails (read fails: $readFails)', async ({ operation, readFails }) => {
      const local = operation === 'local completion';
      configure(local ? 'local' : 'branch');
      const task = local ? undefined : saveCompletedTaskResult();
      const record = join(cwd, '.takt', 'goals', goalId, 'goal.json');
      const ref = local ? 'main' : branch;
      const expected = task?.sha ?? sha;
      const rename = fs.renameSync;
      const unlink = fs.unlinkSync;
      const read = privateSyncFiles.readPrivateFileState;
      let publishedTemp: fs.PathLike | undefined;
      let cleanupFailures = 0;
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        rename(from, to);
        if (to === record) publishedTemp = from;
      });
      vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
        if (file === publishedTemp && cleanupFailures++ === 0) throw new Error('Fixture post-publication cleanup failed');
        unlink(file);
      });
      const reader = vi.spyOn(privateSyncFiles, 'readPrivateFileState').mockImplementation((file) => {
        if (file === record && cleanupFailures > 0 && readFails) throw new Error('Fixture published goal cannot be read');
        return read(file);
      });
      vi.spyOn(slackWebhook, 'getSlackWebhookUrl').mockReturnValue('https://example.test/goal-hook');
      const notify = vi.spyOn(slackWebhook, 'sendSlackNotification').mockResolvedValue();
      await withServer(cwd, 'manager', async (client) => {
        const run = () => task === undefined ? complete(client) : client.callTool({
          name: 'takt_merge_goal_task', arguments: { cwd, goalId, taskName: task.taskName, expectedSha: expected },
        });
        const first = await run();
        reader.mockRestore();
        const saved = await new GoalStore(cwd).get(goalId);
        const observedRef = git(cwd, ['rev-parse', ref]);
        expect(cleanupFailures).toBe(1);
        expect({
          error: first.isError, containsRequestedSha: git(cwd, ['merge-base', expected, observedRef]) === expected,
          notifications: saved.notifications?.map(({ kind }) => kind), deliveries: notify.mock.calls.length,
        }, firstTextContent(first.content)).toEqual({
          error: undefined, containsRequestedSha: true,
          notifications: [local ? 'completed' : 'progress'], deliveries: 1,
        });
        expect(JSON.parse(firstTextContent(first.content))).toMatchObject({ status: local ? 'completed' : 'merged', sha: observedRef });
        if (local) expect(saved.completion?.targetSha).toBe(observedRef);
        expect(saved.workLog).toHaveLength(local ? 0 : 1);
        expect((await run()).isError).toBeUndefined();
        expect(await new GoalStore(cwd).get(goalId)).toEqual(saved);
        expect(notify).toHaveBeenCalledOnce();
      });
    });

    it.each([false, true])('reconciles an uncertain integration publication (renamed: %s)', async (renamed) => {
      configure('branch');
      const task = saveCompletedTaskResult();
      const otherTask = renamed ? undefined : saveCompletedTaskResult(task);
      const record = join(cwd, '.takt', 'goals', goalId, 'goal.json');
      const rename = fs.renameSync;
      const read = privateSyncFiles.readPrivateFileState;
      let publicationAttempts = 0;
      const writer = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to !== record) return rename(from, to);
        publicationAttempts++;
        if (renamed) rename(from, to);
        throw Object.assign(new Error('Fixture rename result was lost'), { code: 'EIO' });
      });
      const reader = vi.spyOn(privateSyncFiles, 'readPrivateFileState').mockImplementation((file) => {
        if (file === record && publicationAttempts > 0) throw new Error('Fixture published goal cannot be read');
        return read(file);
      });
      vi.spyOn(slackWebhook, 'getSlackWebhookUrl').mockReturnValue('https://example.test/goal-hook');
      const notify = vi.spyOn(slackWebhook, 'sendSlackNotification').mockResolvedValue();
      await withServer(cwd, 'manager', async (client) => {
        const integrate = (taskName = task.taskName) => client.callTool({
          name: 'takt_merge_goal_task', arguments: { cwd, goalId, taskName, expectedSha: task.sha },
        });
        const first = await integrate();
        reader.mockRestore();
        writer.mockRestore();
        expect(first.isError).toBe(true);
        expect(firstTextContent(first.content)).toContain('Fixture rename result was lost');
        const integratedSha = git(cwd, ['rev-parse', branch]);
        expect(git(cwd, ['merge-base', task.sha, integratedSha])).toBe(task.sha);
        const firstSaved = await new GoalStore(cwd).get(goalId);
        expect(firstSaved.workLog).toHaveLength(renamed ? 1 : 0);
        expect(firstSaved.notifications ?? []).toHaveLength(renamed ? 1 : 0);
        expect(notify).not.toHaveBeenCalled();
        const integrationRefs = () => git(cwd, ['for-each-ref', '--format=%(objectname)', 'refs/takt/goal-integration']);
        expect(integrationRefs()).toBe(integratedSha);
        if (otherTask !== undefined) {
          const other = await integrate(otherTask.taskName);
          expect(other.isError).toBeUndefined();
          expect(JSON.parse(firstTextContent(other.content))).toMatchObject({ status: 'merged', sha: integratedSha });
          expect(await new GoalStore(cwd).get(goalId)).toEqual(firstSaved);
          expect(integrationRefs()).toBe(integratedSha);
          expect(notify).not.toHaveBeenCalled();
        }
        if (renamed) {
          vi.spyOn(goalGit, 'removeGoalIntegrationRef').mockImplementationOnce(() => {
            throw new Error('Fixture integration ref cleanup failed');
          });
          expect((await integrate()).isError).toBeUndefined();
          expect(integrationRefs()).toBe(integratedSha);
          expect(await new GoalStore(cwd).get(goalId)).toEqual(firstSaved);
        }
        for (const retry of await Promise.all([integrate(), integrate()])) {
          expect(retry.isError).toBeUndefined();
          expect(JSON.parse(firstTextContent(retry.content))).toMatchObject({ status: 'merged', sha: integratedSha });
        }
        const saved = await new GoalStore(cwd).get(goalId);
        expect(publicationAttempts).toBe(1);
        expect(saved.workLog).toHaveLength(1);
        expect(saved.workLog[0]?.summary).toContain(task.taskName);
        expect(saved.notifications?.map(({ kind }) => kind)).toEqual(['progress']);
        if (renamed) expect(saved).toEqual(firstSaved);
        expect((await integrate()).isError).toBeUndefined();
        expect(await new GoalStore(cwd).get(goalId)).toEqual(saved);
        expect(git(cwd, ['rev-parse', branch])).toBe(integratedSha);
        expect(integrationRefs()).toBe('');
        expect(notify).toHaveBeenCalledTimes(renamed ? 0 : 1);
      });
    });

    it.each([
      { operation: 'work log', releaseFails: false },
      { operation: 'work log', releaseFails: true },
      { operation: 'notification', releaseFails: true },
    ])('returns the first $operation result after lock release (EIO: $releaseFails)', async ({ operation, releaseFails }) => {
      const lock = join(cwd, '.takt', 'goal-execution.lock');
      const unlink = fs.unlinkSync;
      let releases = 0;
      vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
        if (file === lock && ++releases === 1 && releaseFails) {
          throw Object.assign(new Error('Fixture execution lock release failed'), { code: 'EIO' });
        }
        unlink(file);
      });
      vi.spyOn(slackWebhook, 'getSlackWebhookUrl').mockReturnValue('https://example.test/goal-hook');
      const notify = vi.spyOn(slackWebhook, 'sendSlackNotification').mockResolvedValue();
      const notification = operation === 'notification';
      await withServer(cwd, 'manager', async (client) => {
        const record = (text: string) => client.callTool({
          name: 'takt_record_goal_work_log', arguments: { cwd, goalId, summary: text },
        });
        const send = () => client.callTool({
          name: 'takt_notify_goal', arguments: { cwd, goalId, kind: 'custom', body: summary },
        });
        const first = await (notification ? send() : record(summary));
        const store = new GoalStore(cwd);
        const saved = await store.get(goalId);
        expect({
          error: first.isError, lockHeld: existsSync(lock), releases, deliveries: notify.mock.calls.length,
          records: saved.workLog.length, notices: saved.notifications?.length ?? 0,
        }, firstTextContent(first.content)).toEqual({
          error: undefined, lockHeld: false, releases: releaseFails ? 2 : 1, deliveries: notification ? 1 : 0,
          records: notification ? 0 : 1, notices: notification ? 1 : 0,
        });
        const result = JSON.parse(firstTextContent(first.content));
        if (notification) {
          expect(result.notificationId).toBe(saved.notifications?.[0]?.id);
          const replay = await send();
          expect(replay.isError).toBeUndefined();
          expect(JSON.parse(firstTextContent(replay.content)).notificationId).toBe(result.notificationId);
          expect(notify).toHaveBeenCalledOnce();
          expect((await store.get(goalId)).notifications).toEqual(saved.notifications);
        } else {
          expect(result).toMatchObject({ entry: { id: saved.workLog[0]!.id }, totalCount: 1 });
        }
        const next = await record('A subsequent work log entry');
        expect(next.isError, firstTextContent(next.content)).toBeUndefined();
        expect((await store.get(goalId)).workLog).toHaveLength(notification ? 1 : 2);
      }, goalId);
    });
  });

  it('retries the held goal record for a notification and returns a deadline error for an exhausted work log', async () => {
    configure('branch');
    const lock = join(cwd, '.takt', 'goals', goalId, 'goal.json.lock');
    await withServer(cwd, 'manager', async (client) => {
      const record = () => client.callTool({ name: 'takt_record_goal_work_log', arguments: { cwd, goalId, summary } }, undefined, { timeout: 120_000 });
      const notify = () => client.callTool({ name: 'takt_notify_goal', arguments: { cwd, goalId, kind: 'custom', body: summary } }, undefined, { timeout: 120_000 });
      const rejected = await withGoalLockHeld(lock, 'record', () => advanceSaveClock('goal-store-update', 94_000, record));
      expect(rejected.isError).toBe(true);
      expect(firstTextContent(rejected.content)).toContain('I/O deadline exceeded');
      expect((await new GoalStore(cwd).get(goalId)).workLog).toEqual([]);

      const notified = await withGoalLockHeld(lock, 'record', (release) => advanceSaveClock('goal-store-update', 31_000, notify, release));
      expect(notified.isError, firstTextContent(notified.content)).toBeUndefined();
      const notificationId = JSON.parse(firstTextContent(notified.content)).notificationId;
      expect(notificationId).toEqual(expect.any(String));
      const replay = await notify();
      expect(JSON.parse(firstTextContent(replay.content)).notificationId).toBe(notificationId);
      const recorded = await withGoalLockHeld(lock, 'record', (release) => advanceSaveClock('goal-store-update', 10_000, record, release));
      expect(recorded.isError, firstTextContent(recorded.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.workLog).toHaveLength(1);
      expect(saved.notifications?.map(({ id }) => id)).toEqual([notificationId]);
      expect(goalSaveMessages('goal-store-update')).toEqual(expect.arrayContaining([
        'Daemon storage goal-store-update attempt=1 outcome=retry lockWaitMs=30000 writeMs=0',
        'Daemon storage goal-store-update attempt=2 outcome=retry lockWaitMs=30000 writeMs=0',
        'Daemon storage goal-store-update attempt=3 outcome=exhausted lockWaitMs=30000 writeMs=0',
        expect.stringMatching(/attempt=2 outcome=saved lockWaitMs=\d+ writeMs=\d+/u),
        expect.stringMatching(/attempt=1 outcome=saved lockWaitMs=10000 writeMs=\d+/u),
      ]));
    }, goalId);
  }, 20_000);

  it('waits for the goal agreement lock before integrating a task into the goal branch', async () => {
    configure('branch');
    mkdirSync(join(cwd, '.takt', 'workflows'), { recursive: true });
    writeFileSync(join(cwd, '.takt', 'workflows', 'safe.yaml'), [
      'name: safe', 'description: fixture', 'max_steps: 2', 'initial_step: work',
      'steps:', '  - name: work', '    instruction: "{task}"', '    rules:',
      '      - condition: when(true)', '        next: COMPLETE', '',
    ].join('\n'));
    const task = saveCompletedTaskResult();
    const before = await new GoalStore(cwd).get(goalId);

    await withServer(cwd, 'manager', async (client) => {
      const result = await waitsForGoalAgreementLock(
        () => client.callTool({ name: 'takt_merge_goal_task', arguments: { cwd, goalId, taskName: task.taskName, expectedSha: task.sha } }),
        async () => {
          expect(git(cwd, ['rev-parse', branch])).toBe(sha);
          expect((await new GoalStore(cwd).get(goalId)).workLog).toEqual(before.workLog);
        },
      );

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ status: 'merged' });
      expect(git(cwd, ['merge-base', '--is-ancestor', task.sha, branch])).toBe('');
      expect(git(cwd, ['rev-parse', 'main'])).toBe(base);
    });
  });

  it.each(['branch', 'local'])('completes in %s mode when humanChecks is omitted', async (mode) => {
    configure(mode);
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const saved = await new GoalStore(cwd).get(goalId);
      expect(saved.status).toBe('completed');
      expect(saved.completion).not.toHaveProperty('humanChecks');
    });
  });

  it.each(['branch', 'local'])('records supplied humanChecks and includes them in the completed notice in %s mode', async (mode) => {
    configure(mode);
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client, { humanChecks });

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ status: 'completed', completion: { humanChecks } });
      const notices = await completedNotifications();
      expect(notices).toHaveLength(1);
      expect(notices[0]!.body).toContain(summary);
      expect(notices[0]!.body).toContain(humanChecks);
    });
  });

  it.each([
    { mode: 'branch', retry: 'same SHA', advance: false, supplied: undefined, saved: humanChecks },
    { mode: 'local', retry: 'same SHA', advance: false, supplied: undefined, saved: humanChecks },
    { mode: 'branch', retry: 'same SHA with new checks', advance: false, supplied: 'Read the revised instructions', saved: 'Read the revised instructions' },
    { mode: 'local', retry: 'new SHA', advance: true, supplied: undefined, saved: undefined },
  ])('records humanChecks for $retry after switching to $mode following a failed PR', async ({ mode, advance, supplied, saved }) => {
    configure('approve');
    vi.mocked(githubPr.createPullRequest).mockReturnValueOnce({ success: false, error: 'fixture PR creation failed' });
    await withServer(cwd, 'manager', async (client) => {
      const initial = await complete(client, { humanChecks });
      expect(initial.isError, firstTextContent(initial.content)).toBeUndefined();
      const waiting = await new GoalStore(cwd).get(goalId);
      expect(waiting).toMatchObject({ status: 'awaiting_merge', completion: { goalSha: sha, humanChecks } });
      expect(waiting.pullRequest).toBeUndefined();

      configure(mode);
      if (advance) {
        sha = commitFile(sha, 'new-evidence.txt', 'reviewed changes\n');
        git(cwd, ['update-ref', `refs/heads/${branch}`, sha]);
      }
      const result = await complete(client, supplied === undefined ? {} : { humanChecks: supplied });
      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const completed = await new GoalStore(cwd).get(goalId);
      expect(completed).toMatchObject({ status: 'completed', completion: { mode, goalSha: sha } });
      expect(completed.completion?.humanChecks).toBe(saved);
      const notices = await completedNotifications();
      expect(notices).toHaveLength(1);
      expect(notices[0]!.body).toContain(saved === undefined ? summary : `${summary}\n\n${saved}`);
      if (saved !== humanChecks) expect(notices[0]!.body).not.toContain(humanChecks);
    });
  });

  it.each([
    { label: 'omitted', humanChecks: undefined },
    { label: 'supplied', humanChecks },
  ])('includes the goal branch and reviewed SHA before the summary in branch mode completed notices (humanChecks $label)', async ({ humanChecks: checks }) => {
    configure('branch');
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client, checks === undefined ? {} : { humanChecks: checks });

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const notices = await completedNotifications();
      expect(notices).toHaveLength(1);
      const body = notices[0]!.body;
      expect(body).toContain(summary);
      expect(body).toContain(branch);
      expect(body).toContain(sha);
      expect(body.indexOf(branch)).toBeLessThan(body.indexOf(summary));
      expect(body.indexOf(sha)).toBeLessThan(body.indexOf(summary));
      if (checks !== undefined) expect(body).toContain(checks);
    });
  });

  it.each([
    { label: 'omitted', humanChecks: undefined },
    { label: 'supplied', humanChecks },
  ])('keeps the local mode completed notice body to the summary and humanChecks (humanChecks $label)', async ({ humanChecks: checks }) => {
    configure('local');
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client, checks === undefined ? {} : { humanChecks: checks });

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      const notices = await completedNotifications();
      expect(notices).toHaveLength(1);
      expect(notices[0]!.body).toBe(checks === undefined ? summary : `${summary}\n\n${checks}`);
    });
  });

  it('shows the goal branch and reviewed SHA in Slack and TUI displays of branch mode completed notices', async () => {
    configure('branch');
    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client, { humanChecks });

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
    });
    const saved = await new GoalStore(cwd).get(goalId);
    const notice = saved.notifications?.find(({ kind }) => kind === 'completed');
    expect(notice).toBeDefined();
    for (const destination of ['slack', 'tui'] as const) {
      const rendered = formatGoalNotification(saved, notice!, 'ja', 'project', destination);
      expect(rendered).toContain(branch);
      expect(rendered).toContain(sha);
    }
  });

  it.each(['branch', 'local'])('rejects a stale reviewed SHA in %s mode before changing any branch', async (mode) => {
    configure(mode);
    git(cwd, ['update-ref', `refs/heads/${branch}`, commitFile(sha, 'later.txt', 'later work\n')]);
    const branches = localBranches();
    const published = remoteBranches();

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError).toBe(true);
      await expectNotCompleted();
      expect(localBranches()).toBe(branches);
      expect(remoteBranches()).toEqual(published);
    });
  });

  it('completes with the global main_merge when the project does not set one', async () => {
    writeFileSync(join(getGlobalConfigDir(), 'config.yaml'), 'provider: mock\nmanager:\n  main_merge: branch\n');
    invalidateGlobalConfigCache();
    invalidateResolvedConfigCache(cwd);

    await withServer(cwd, 'manager', async (client) => {
      const result = await complete(client);

      expect(result.isError, firstTextContent(result.content)).toBeUndefined();
      expect(await new GoalStore(cwd).get(goalId)).toMatchObject({ status: 'completed', completion: { mode: 'branch', targetSha: sha } });
      await expectNoPullRequest();
    });
  });
});

describe('goal flow without an origin through manager MCP', () => {
  let root: string;
  let cwd: string;
  let mainCommit: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-goal-without-origin-')));
    // タスクのクローンはリポジトリの隣に作られるため、まとめて消せる親の下に置く。
    cwd = join(root, 'project');
    mkdirSync(cwd);
    mainCommit = initializeRepository(cwd).mainCommit;
    mkdirSync(join(cwd, '.takt', 'workflows'), { recursive: true });
    writeFileSync(join(cwd, '.takt', 'workflows', 'safe.yaml'), [
      'name: safe', 'description: fixture safe', 'max_steps: 4', 'initial_step: work',
      'steps:', '  - name: work', '    persona: coder', '    instruction: Implement input validation',
      '    rules:', '      - condition: when(true)', '        next: COMPLETE', '',
    ].join('\n'));
    invalidateGlobalConfigCache();
    resetScenario();
    vi.mocked(saveManagerEvent).mockImplementation(actualManagerEvents.saveManagerEvent!);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(saveManagerEvent).mockReset();
    resetScenario();
    rmSync(root, { recursive: true, force: true });
    await setImmediate();
  });

  it.each(['branch', 'local'] as const)('runs from registration to completion in %s mode', async (mode) => {
    writeFileSync(join(cwd, '.takt', 'config.yaml'), [
      'provider: mock', 'branch_name_strategy: romaji', 'base_branch: main',
      'manager:', '  workflows: all', '  auto_run: false', `  main_merge: ${mode}`, '',
    ].join('\n'));
    invalidateResolvedConfigCache(cwd);
    setMockScenario([{
      persona: 'coder', status: 'done', content: 'Implemented.',
      fileWrites: [{ path: 'goal-result.txt', content: 'goal result\n' }],
    }]);
    expect(git(cwd, ['remote'])).toBe('');
    expect(git(cwd, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/feature/current');

    await withServer(cwd, 'all', async (client) => {
      const created = await client.callTool({ name: 'takt_create_goal', arguments: {
        cwd, id: goalId, objective: '入力検証を追加する', outOfScope: [],
        acceptanceCriteria: ['検証結果が保存される'], constraints: [],
      } });
      expect(created.isError, firstTextContent(created.content)).toBeUndefined();
    });
    const goalBranch = (await new GoalStore(cwd).get(goalId)).branch;

    await withServer(cwd, 'manager', async (client) => {
      const enqueued = await client.callTool({ name: 'takt_enqueue_goal_task', arguments: {
        cwd, goalId, purpose: '入力検証を追加する', task: 'input-validation', workflow: 'safe',
      } });
      expect(enqueued.isError, firstTextContent(enqueued.content)).toBeUndefined();
      const { taskName } = JSON.parse(firstTextContent(enqueued.content)) as { taskName: string };

      const runner = new TaskRunner(cwd);
      const claimed = runner.claimNextTasks(1)[0]!;
      expect(claimed.name).toBe(taskName);
      expect(await executeAndCompleteTask(claimed, runner, cwd, { provider: 'mock' }, { outputMode: 'silent' }),
        JSON.stringify(runner.listAllTaskItems().map((item) => item.failure))).toBe(true);
      const executed = runner.listTaskStateItems().find((item) => item.name === taskName)!;
      expect(executed.status).toBe('completed');
      const resultSha = git(cwd, ['rev-parse', executed.completion!.branch!]);
      expect(git(cwd, ['show', `${resultSha}:goal-result.txt`])).toBe('goal result');
      // 取り込み前のゴールブランチは成果を含まないので、以降の成功は取り込みを通った結果になる。
      expect(git(cwd, ['rev-parse', goalBranch])).toBe(mainCommit);

      const merged = await client.callTool({ name: 'takt_merge_goal_task', arguments: {
        cwd, goalId, taskName, expectedSha: resultSha,
      } });
      expect(merged.isError, firstTextContent(merged.content)).toBeUndefined();
      expect(JSON.parse(firstTextContent(merged.content))).toMatchObject({ status: 'merged' });
      const reviewedSha = git(cwd, ['rev-parse', goalBranch]);
      expect(git(cwd, ['rev-list', '--count', `${reviewedSha}..${resultSha}`])).toBe('0');

      const completed = await client.callTool({ name: 'takt_complete_goal', arguments: {
        cwd, goalId, expectedSha: reviewedSha, summary: '受け入れ条件を満たした。対象のテストが成功した。',
      } });
      expect(completed.isError, firstTextContent(completed.content)).toBeUndefined();
    });

    const saved = await new GoalStore(cwd).get(goalId);
    expect(saved).toMatchObject({ status: 'completed', completion: { mode, targetBranch: 'main' } });
    expect(git(cwd, ['remote'])).toBe('');
    if (mode === 'branch') {
      expect(git(cwd, ['rev-parse', 'main'])).toBe(mainCommit);
    } else {
      expect(git(cwd, ['rev-list', '--count', `main..${saved.completion!.goalSha}`])).toBe('0');
    }
  }, 120_000);
});

async function withServer<T>(
  cwd: string,
  toolSet: TaktMcpToolSet | undefined,
  action: (client: Client) => Promise<T>,
  turnOperationId?: string,
): Promise<T> {
  const client = new Client({ name: 'goal-test-client', version: '1.0.0' });
  const options = { allowedProjectRoot: cwd, toolSet: toolSet as TaktMcpToolSet };
  const turnScope = turnOperationId === undefined ? undefined : new TurnToolScope();
  if (turnScope !== undefined) turnScope.begin(new AbortController().signal, turnOperationId);
  const server = createTaktMcpServer({}, { ...options, turnScope });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const names = (await client.listTools()).tools.map(({ name }) => name);
    expect(names).toContain('takt_list_goals');
    expect(names).toContain('takt_get_goal');
    if (toolSet === undefined || toolSet === 'all') expect(names).toContain('takt_create_goal');
    else expect(names).not.toContain('takt_create_goal');
    return await action(client);
  } finally {
    await turnScope?.end();
    await client.close();
    await server.close();
  }
}
