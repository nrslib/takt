import { parseDaemonProcessMessage, parseTurnProcessMessage, TURN_PROTOCOL_VERSION } from '../core/daemon/processProtocol.js';
import { createDaemonDispatcher } from '../features/daemon/dispatcher.js';
import { createDaemonStateRequests } from '../features/daemon/stateRequests.js';
import { DaemonConversations } from '../features/daemon/conversationState.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { createTurnBusiness } from '../features/daemonTurn/turnBusiness.js';
import * as directorRuntime from '../features/director/conversationRuntime.js';
import * as conversationService from '../features/manager/conversationService.js';
import { ControlledTurnRunner, deferred, input } from './helpers/controlledDaemon.js';
import * as assignmentLocks from '../infra/conversations/assignmentLock.js';
import { withManagerLifecycleLock } from '../infra/conversations/managerLifecycleLock.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { installDaemonErrorLog } from '../infra/daemon/diagnostics.js';
import * as privateSyncFiles from '../shared/utils/private-file.js';
import * as atomicFiles from '../shared/utils/atomic-file.js';
import { DirectorManagerStateStore } from '../infra/director/managerState.js';
import type { EventInput } from '../core/daemon/events.js';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { utimes } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { getLabel } from '../shared/i18n/index.js';
import { invalidateGlobalConfigCache, loadGlobalConfig, saveGlobalConfig } from '../infra/config/global/globalConfig.js';
import { invalidateAllResolvedConfigCache } from '../infra/config/resolveConfigValue.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { DaemonNotifications, managerResultNotificationId } from '../infra/daemon/notifications.js';
import { conversationId } from '../infra/conversations/identity.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { StandaloneInquiryStore } from '../infra/goals/standalone-inquiries.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { directorConversationRecord } from './helpers/conversation-fixtures.js';
import { GoalStore } from '../infra/goals/store.js';
import { listPendingInquiries } from '../infra/goals/pending-inquiries.js';
import { createTuiConversationPort } from '../features/manager/tuiConversationPort.js';
import { createConversationIpcServer } from '../features/daemon/conversationIpcServer.js';
import { createDaemonConversationRuntime } from '../features/director/conversationRuntime.js';
import { createDirectorConversationPlan } from '../features/director/conversationPlan.js';
import { resolveFacetByName, resolveFacetByNameWithSource, resolveRefToContent } from '../infra/config/loaders/resource-resolver.js';
import { resolveAssistantProviderModel } from '../features/interactive/assistantConfig.js';
import { resolveNonWorkflowProviderOptions } from '../infra/config/index.js';
import { createDirectorMcpServer, DIRECTOR_MCP_SERVER_NAME, DIRECTOR_TOOL_NAMES, DIRECTOR_TOOL_ALLOWLIST, type DirectorStateActions } from '../features/director/mcp.js';
import { listDirectorManagers } from '../features/director/managers.js';
import { createDirectorManagerPort } from '../features/director/managerPort.js';
import { changeDirectorGoalQuestionRoute } from '../features/director/goalQuestions.js';
import type { AcceptedEvent } from '../core/daemon/events.js';
import { ConversationIpcClient } from '../features/manager/conversationIpcClient.js';
import { startLocalMcpConnection } from '../features/mcp/localConnection.js';
import { startManagerMcpConnection } from '../features/manager/managerMcpConnection.js';
import { TAKT_MANAGER_MCP_SERVER_NAME } from '../features/manager/managerMcp.js';
import * as goalPrMerge from '../features/manager/mergeGoalPr.js';
import * as goalIntegration from '../features/mcp/goalIntegrationOperations.js';
import { createManagerTurnExecutor, type ManagerTurnInput } from '../features/manager/turnExecutor.js';
import type { Goal } from '../infra/goals/schema.js';
import type { PreparedConversationRuntime, ConversationRuntime } from '../features/manager/conversationRuntime.js';
import type { PortOutput } from '../features/manager/conversationPort.js';
import { makeProvider } from './test-helpers.js';
import * as providers from '../infra/providers/index.js';
import * as readers from '../features/mcp/operations.js';
import * as slackWebhook from '../shared/utils/slackWebhook.js';
import type { ProviderAgent, Provider } from '../infra/providers/types.js';
import * as timerPromises from 'node:timers/promises';
import type { TimerOptions } from 'node:timers';
import { parse as parseYaml, stringify } from 'yaml';
import { runDaemon } from '../features/daemon/runDaemon.js';
import * as daemonOwners from '../infra/daemon/owner.js';
import * as processIdentity from '../infra/task/process.js';
import * as cliInvocation from '../shared/utils/cli-invocation.js';
import * as slackPorts from '../features/daemon/slackPorts.js';
import * as slackClient from '../infra/slack/client.js';
import type { SlackClient, SlackEvent } from '../infra/slack/client.js';
import { loadGlobalConfigTrace } from '../infra/config/traced/tracedConfigLoader.js';
import type { ConversationInput } from '../features/manager/conversationPort.js';
import * as taskRecovery from '../features/tasks/execute/claimTasks.js';
import * as autoRun from '../features/manager/autoRun.js';
import * as managerPlans from '../features/manager/conversationPlan.js';
import * as managerMcp from '../features/manager/managerMcp.js';
import { readManagerEvents } from '../infra/goals/events.js';
import { TaskStore } from '../infra/task/store.js';
import * as taskStateReader from '../infra/task/taskStateReader.js';
import * as localMcp from '../features/mcp/localConnection.js';
import type { RunMeta } from '../core/workflow/run/run-meta.js';
import { packageVersion } from '../shared/package-info.js';
import * as privateFiles from '../shared/utils/private-file.js';
import * as gitRemotes from '../infra/git/detect.js';
import * as gitRepositories from '../infra/task/gitRepositoryDirectory.js';
import * as githubCommands from '../infra/github/pr-command.js';
import * as childProcess from 'node:child_process';
import { saveManagerGithubAccount } from '../infra/config/global/managerGithubAccounts.js';
import { buildChildProcessEnv } from '../shared/utils/child-process-env.js';

vi.mock('../infra/task/repositoryDirectory.js', async (original) => ({
  ...await original<typeof import('../infra/task/repositoryDirectory.js')>(), resolveGitRepositoryDirectory: async (value: string) => value,
}));
vi.mock('../infra/task/runner.js', () => ({ TaskRunner: class { listTaskStateItems() { return []; } } }));
vi.mock('../features/daemon/lifecycle.js', () => ({ ensureDaemon: vi.fn(async () => {}) }));
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>() }));

const actions = { setQuestionRoute: vi.fn(async () => ({})), authorizeAddManager: vi.fn<() => void>(), addManager: vi.fn(async () => ({ managerId: `manager-${'a'.repeat(64)}` })),
  setManagerGithubAccount: vi.fn<DirectorStateActions['setManagerGithubAccount']>(),
  fireManager: vi.fn(async (managerId: string) => ({ managerId })),
  tellManager: vi.fn(async () => ({ kind: 'accepted' })), withdrawManagerInquiry: vi.fn(async () => ({ status: 'withdrawn' as const })), notifyHuman: vi.fn(async (message: string) => ({ id: randomUUID(), message })) };
let directory: string;
const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(() => {
  directory = getGlobalConfigDir();
  writeFileSync(join(directory, 'config.yaml'), 'provider: mock\nlanguage: en\n');
  invalidateGlobalConfigCache(); invalidateAllResolvedConfigCache();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks(); invalidateGlobalConfigCache(); invalidateAllResolvedConfigCache();
});
const signal = () => new AbortController().signal;
function decoded(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text?: string }>;
  return JSON.parse(content.find((item) => item.type === 'text')!.text!) as Record<string, unknown>;
}
async function connectMcp(stateActions: DirectorStateActions = actions, legacyBatch = false) {
  const connection = await startLocalMcpConnection((_request, _connection, resources) => createDirectorMcpServer(directory, stateActions, signal(), resources));
  const client = new Client({ name: 'director-test', version: '1' });
  const batchProtocol = '2025-03-26';
  const transport = new StreamableHTTPClientTransport(new URL(connection.config.url), {
    requestInit: { headers: connection.config.headers },
    ...(legacyBatch ? { fetch: async (url, options) => {
      if (typeof options?.body === 'string') {
        const message = JSON.parse(options.body) as { method: string; params: Record<string, unknown> };
        if (message.method === 'initialize') return fetch(url, { ...options, body: JSON.stringify({
          ...message, params: { ...message.params, protocolVersion: batchProtocol },
        }) });
      }
      return fetch(url, options);
    } } : {}),
  });
  cleanups.push(async () => { await client.close(); await connection.dispose(); });
  await client.connect(transport);
  const postBatch = async (calls: Array<{ name: string; arguments: Record<string, unknown> }>) => {
    expect(transport.protocolVersion).toBe(batchProtocol);
    const response = await fetch(connection.config.url, { method: 'POST', headers: {
      ...connection.config.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': transport.sessionId!, 'MCP-Protocol-Version': batchProtocol,
    }, body: JSON.stringify(calls.map((params, index) => ({ jsonrpc: '2.0', id: index + 100, method: 'tools/call', params }))),
    signal: AbortSignal.timeout(10000) });
    expect(response.status).toBe(200);
    const replies = await response.json() as Array<{ id: number; result: Awaited<ReturnType<Client['callTool']>> }>;
    return replies.sort((left, right) => left.id - right.id).map(({ result }) => result);
  };
  return { client, postBatch };
}
async function seedManager(name: string) {
  const repository = join(directory, name);
  mkdirSync(repository);
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  return repository;
}

function humanRouteEvent(): AcceptedEvent {
  return { eventId: randomUUID(), requestId: randomUUID(), conversationId: conversationId({ kind: 'daemon' }),
    source: 'tui', occurredAt: new Date().toISOString(), operationId: randomUUID(), acceptedSequence: 1, lane: 'human',
    event: { kind: 'human_command', command: { kind: 'message', text: 'Please change the question route' },
      speaker: { namespace: 'tui-user', id: 'human' } } };
}

async function withdrawalFixture(assignment: { kind: 'repository'; repositoryDirectory: string } | { kind: 'workspace'; workspaceId: string },
  others: readonly { kind: 'repository'; repositoryDirectory: string }[] = [], legacyBatch = false) {
  const director = { kind: 'daemon' as const };
  const directorId = conversationId(director);
  const managerId = conversationId(assignment);
  const events = new FileEventStore(directory);
  const routing = new DaemonRouting(directory);
  const store = new ConversationStateStore(directory);
  const conversations = new DaemonConversations(store, routing, new DaemonNotifications(directory), async () => {},
    (error) => { throw error; }, events);
  await Promise.all([director, assignment, ...others].map((owner) => conversations.ensure(owner)));
  const runner = new ControlledTurnRunner();
  const dispatcher = await createDaemonDispatcher({ store: events, conversations, runner,
    stateRequests: createDaemonStateRequests({ conversations, ingress: { accept: (event) => dispatcher.accept(event) },
      connectedPorts: () => [] }),
    resources: { close: () => conversations.close() }, limits: { maxPendingEvents: 32, maxPendingBytes: 1024 * 1024 },
    onFailure: ({ error }) => { throw error; } });
  runner.bus = dispatcher;
  cleanups.push(async () => { await dispatcher.control({ kind: 'stop' }); });

  let stateActions!: DirectorStateActions;
  let operate: () => Promise<void>;
  vi.spyOn(directorRuntime, 'createDaemonConversationRuntime').mockImplementationOnce((_directory, value) => {
    stateActions = value;
    return { async resolve() { throw new Error('Provider execution is outside this test'); }, async close() {} };
  });
  vi.spyOn(conversationService, 'createConversationTurnService').mockReturnValueOnce({ async execute() {
    await operate();
    return { kind: 'completed', result: { kind: 'reply', message: 'done' } };
  } });
  const business = await createTurnBusiness(directory, director);
  cleanups.push(() => business.close());
  const { client, postBatch } = await connectMcp(stateActions, legacyBatch);

  const tool = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const relay = async (text: string, cwd?: string, origin: 'human' | 'director' = 'human') => {
    const result = await tool('takt_tell_manager', { managerId, text, origin, ...(cwd === undefined ? {} : { cwd }) });
    expect(result.isError).not.toBe(true);
    const saved = decoded(result);
    expect(saved).toMatchObject({ kind: 'accepted', managerId, operationId: expect.any(String) });
    return saved.operationId as string;
  };
  const withdraw = (operationId: string, target: Record<string, unknown>) =>
    tool('takt_withdraw_manager_inquiry', { operationId, target: { managerId, ...target } });
  const run = async (eventId: string, action: () => Promise<void>, event: Partial<Pick<EventInput, 'source' | 'event' | 'occurredAt'>> = {}) => {
    const submission = await dispatcher.accept({ ...input(eventId, directorId), occurredAt: '2026-11-18T12:00:00Z', ...event });
    expect(submission.kind).toBe('accepted');
    const active = await vi.waitFor(() => {
      const started = runner.calls.find(({ input }) => input.event.eventId === eventId);
      expect(started).toBeDefined();
      return started!;
    });
    const envelope = { protocolVersion: TURN_PROTOCOL_VERSION, launchId: 'director-inquiry-withdrawal', turn: active.turn, requestId: 'request' };
    operate = action;
    try {
      await business.execute(active.input, { signal: active.signal, progress() {}, async request(value, signal) {
        const request = parseTurnProcessMessage({ ...envelope, kind: 'daemon_request', request: value }, envelope.launchId);
        if (request.kind !== 'daemon_request') throw new Error('Expected daemon request');
        const reply = await dispatcher.request(active.turn, request.request, signal ?? active.signal);
        const response = parseDaemonProcessMessage({ ...envelope, kind: 'daemon_reply', reply }, envelope.launchId);
        if (response.kind !== 'daemon_reply') throw new Error('Expected daemon reply');
        return response.reply;
      } });
    } finally { await runner.finish(active); }
  };
  return { managerId, events, relay, withdraw, run, postBatch };
}

it('withdraws only the exact goal question after its human instruction is relayed', async () => {
  const a = await seedManager('withdraw-a');
  const b = await seedManager('withdraw-b');
  const c = await seedManager('withdraw-c');
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'withdraw', repositoryDirectories: [a, b] });
  const otherAssignment = { kind: 'repository' as const, repositoryDirectory: c };
  const f = await withdrawalFixture({ kind: 'workspace', workspaceId: workspace.id }, [otherAssignment]);
  const prior = { ...createInquiry({ body: 'May I merge this PR?', questionType: 'permission' }), createdAt: '2026-11-18T11:59:00Z' };
  const later = { ...createInquiry({ body: 'May I delete the deployment?' }), createdAt: '2026-11-18T12:01:00Z' };
  const goals = [a, b, c].map((cwd) => new GoalStore(cwd));
  const goal = { ...goalRecord(), questions: [prior, later] };
  await Promise.all(goals.map((store) => store.create(goal)));
  const target = { cwd: a, goalId: goal.id, questionId: prior.id };
  let operationId!: string;

  await f.run('merge-the-pr', async () => {
    operationId = await f.relay('Merge the saved PR', a);
    for (const [op, ref] of [[randomUUID(), target], [operationId, { ...target, cwd: b }],
      [operationId, { ...target, cwd: c, managerId: conversationId(otherAssignment) }],
      [operationId, { ...target, questionId: later.id }]] as const) {
      expect((await f.withdraw(op, ref)).isError).toBe(true);
    }
    expect(decoded(await f.withdraw(operationId, target))).toMatchObject({ status: 'withdrawn' });
  });
  await f.run('retry-the-withdrawal', async () => {
    expect(decoded(await f.withdraw(operationId, target))).toMatchObject({ status: 'withdrawn' });
  }, { source: 'slack' });

  const [updated, sameIds, otherManager] = await Promise.all(goals.map((store) => store.get(goal.id)));
  expect(updated!.questions).toEqual([{ ...prior, status: 'withdrawn', withdrawnAt: expect.any(String),
    withdrawalReason: expect.stringContaining(operationId) }, later]);
  expect(sameIds!.questions).toEqual(goal.questions);
  expect(otherManager!.questions).toEqual(goal.questions);
  expect(await f.events.readTurns(f.managerId)).toEqual([expect.objectContaining({ operationId })]);
});

it('rejects autonomous recovery and an unverified human claim before withdrawing a standalone inquiry', async () => {
  const cwd = await seedManager('withdraw-standalone');
  const assignment = { kind: 'repository' as const, repositoryDirectory: cwd };
  const inquiries = new StandaloneInquiryStore(directory, assignment);
  const question = await inquiries.create({ body: 'May I publish the standalone report?' });
  const f = await withdrawalFixture(assignment);
  const target = { inquiryId: question.id };
  const time = { occurredAt: new Date(Date.parse(question.createdAt!) + 1).toISOString() };
  const agent: EventInput['event'] = { kind: 'human_command', command: { kind: 'message', text: 'Publish it' },
    speaker: { namespace: 'agent', id: 'automation' } };
  let claimed!: string;
  let operationId!: string;
  await f.run('agent-claim', async () => {
    claimed = await f.relay('Publish it');
  }, { ...time, event: agent });
  await f.run('human-instruction', async () => {
    expect((await f.withdraw(claimed, target)).isError).toBe(true);
    const directorRequest = await f.relay('Please inspect the report', undefined, 'director');
    expect((await f.withdraw(directorRequest, target)).isError).toBe(true);
    operationId = await f.relay('Publish it');
  }, time);
  await f.run('watcher', async () => {
    expect((await f.withdraw(operationId, target)).isError).toBe(true);
  }, { ...time, source: 'watcher', event: { kind: 'watch_observation', observation: {
    kind: 'director_state_changed', managerConversationId: f.managerId, repositoryDirectory: cwd,
    goalId: null, targetId: question.id, generation: '1', observedAt: time.occurredAt, state: '{}',
  } } });
  expect(await inquiries.get(question.id)).toEqual(question);
  const managers = new DirectorManagerStateStore(directory);
  await managers.setFired(f.managerId, true, signal());
  await f.run('withdraw-after-removal', async () => {
    expect((await f.withdraw(operationId, target)).isError).toBe(true);
  }, time);
  expect(await inquiries.get(question.id)).toEqual(question);
  await managers.setFired(f.managerId, false, signal());
  await f.run('human-retry', async () => {
    expect(decoded(await f.withdraw(operationId, target))).toMatchObject({ status: 'withdrawn' });
  }, time);
  expect(await inquiries.get(question.id)).toEqual({ ...question, status: 'withdrawn', withdrawnAt: expect.any(String),
    withdrawalReason: expect.stringContaining(operationId) });
});

it.each(['goal', 'standalone', 'answered'] as const)('accounts for the actual write during %s inquiry withdrawal', async (kind) => {
  const cwd = await seedManager(`withdraw-diagnostics-${kind}`);
  const assignment = { kind: 'repository' as const, repositoryDirectory: cwd };
  const inquiries = new StandaloneInquiryStore(directory, assignment);
  const goal = goalRecord();
  const goals = new GoalStore(cwd);
  const question = kind === 'goal' ? createInquiry({ body: 'May I publish this?' })
    : await inquiries.create({ body: 'May I publish this?' });
  if (kind === 'goal') await goals.create({ ...goal, questions: [question] });
  const f = await withdrawalFixture(assignment);
  const target = kind === 'goal' ? { cwd, goalId: goal.id, questionId: question.id } : { inquiryId: question.id };

  await f.run('publish-this', async () => {
    const operationId = await f.relay('Publish this', cwd);
    if (kind === 'answered') await inquiries.answerForPublication(question.id, { text: 'Please wait' }, 'slack');
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const acquire = FileAsyncLock.prototype.acquire;
    const locks = vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(async function (this: FileAsyncLock, path, options) {
      const release = await acquire.call(this, path, options);
      if (path.endsWith(`/manager-locks/${f.managerId}.lock`) || path.endsWith(`/assignment-locks/${f.managerId}.lock`)) now += 4_000;
      return release;
    });
    const originalGoalWrite = privateSyncFiles.writePrivateFile;
    const goalWrites = vi.spyOn(privateSyncFiles, 'writePrivateFile').mockImplementation((path, ...args) => {
      if (path.endsWith(`/${goal.id}/goal.json`)) now += 2_000;
      originalGoalWrite(path, ...args);
    });
    const originalInquiryWrite = atomicFiles.writeFileAtomic;
    const inquiryWrites = vi.spyOn(atomicFiles, 'writeFileAtomic').mockImplementation((path, ...args) => {
      if (path.endsWith(`/inquiries/${question.id}.json`)) now += 2_000;
      originalInquiryWrite(path, ...args);
    });
    const messages: string[] = [];
    const restore = installDaemonErrorLog(async () => {}, async (message) => { messages.push(message); });
    try {
      const status = kind === 'answered' ? 'answered' : 'withdrawn';
      expect(decoded(await f.withdraw(operationId, target))).toMatchObject({ status });
      const saved = kind === 'goal' ? (await goals.get(goal.id)).questions?.[0] : await inquiries.get(question.id);
      expect(saved).toMatchObject({ id: question.id, status });
      expect(goalWrites.mock.calls.filter(([path]) => path.endsWith('/goal.json'))).toHaveLength(kind === 'goal' ? 1 : 0);
      expect(inquiryWrites.mock.calls.filter(([path]) => path.endsWith(`/inquiries/${question.id}.json`))).toHaveLength(kind === 'standalone' ? 1 : 0);
      expect(messages).toEqual(kind === 'answered' ? [] : Array(2).fill(
        'Daemon storage file-locks attempt=1 outcome=saved lockWaitMs=4000 writeMs=2000'));
    } finally {
      restore(); clock.mockRestore(); locks.mockRestore(); goalWrites.mockRestore(); inquiryWrites.mockRestore();
    }
  }, { occurredAt: new Date(Date.parse(question.createdAt!) + 1).toISOString() });
});

it('preserves the human answer saved after relay acceptance and before withdrawal', async () => {
  const cwd = await seedManager('withdraw-answer');
  const assignment = { kind: 'repository' as const, repositoryDirectory: cwd };
  const inquiries = new StandaloneInquiryStore(directory, assignment);
  const question = await inquiries.create({ body: 'May I publish this?' });
  const f = await withdrawalFixture(assignment);
  const target = { inquiryId: question.id };
  await f.run('publish-this', async () => {
    const operationId = await f.relay('Publish this');
    const saved = await inquiries.answerForPublication(question.id, { text: 'Please wait' }, 'slack');
    const result = decoded(await f.withdraw(operationId, target));
    expect(result).toMatchObject({ status: 'answered' });
    expect(await inquiries.get(question.id)).toEqual(saved);
    expect(await f.events.readTurns(f.managerId)).toEqual([expect.objectContaining({ operationId })]);
  }, { occurredAt: new Date(Date.parse(question.createdAt!) + 1).toISOString() });
});

it('serializes concurrent standalone answer and withdrawal updates', async () => {
  const cwd = await seedManager('withdraw-concurrent');
  const assignment = { kind: 'repository' as const, repositoryDirectory: cwd };
  const store = new StandaloneInquiryStore(directory, assignment);
  const question = await store.create({ body: 'May I publish this?' });
  const [withdrawn, answered] = await Promise.allSettled([
    store.withdraw(question.id, 'Superseded by the instruction'),
    new StandaloneInquiryStore(directory, assignment).answerForPublication(question.id, 'Please wait', 'slack'),
  ]);
  const saved = await store.get(question.id);
  expect(withdrawn).toEqual({ status: 'fulfilled', value: saved });
  if (answered.status === 'fulfilled') {
    expect(saved).toEqual(answered.value);
    expect(saved).toMatchObject({ status: 'answered', answerPublicationPending: true });
  } else {
    expect(saved).toMatchObject({ status: 'withdrawn' });
    expect(saved.answer).toBeUndefined();
  }
});

it.each([
  { kind: 'goal', conflicts: true },
  { kind: 'repository standalone', conflicts: true },
  { kind: 'workspace standalone', conflicts: false },
  { kind: 'other repository standalone', conflicts: false },
] as const)('handles $kind withdrawal in the same HTTP batch as manager preparation', async ({ kind, conflicts }) => {
  const cwd = await seedManager('batch-withdrawal');
  const addDirectory = kind === 'other repository standalone' ? await seedManager('batch-add') : cwd;
  vi.spyOn(gitRepositories, 'resolveGitRepositoryDirectory').mockImplementation(async (value) => value);
  const assignment = kind === 'workspace standalone'
    ? { kind: 'workspace' as const, workspaceId: (await createWorkspace({ globalConfigDirectory: directory, name: 'batch-withdrawal',
      repositoryDirectories: [cwd] })).id }
    : { kind: 'repository' as const, repositoryDirectory: cwd };
  const f = await withdrawalFixture(assignment, [], true);
  const goal = new GoalStore(cwd);
  const standalone = new StandaloneInquiryStore(directory, assignment);
  const goalRecordWithQuestion = { ...goalRecord(), questions: [createInquiry({ body: 'May I publish?' })] };
  if (kind === 'goal') await goal.create(goalRecordWithQuestion);
  const question = kind === 'goal' ? goalRecordWithQuestion.questions[0]! : await standalone.create({ body: 'May I publish?' });
  const target = kind === 'goal' ? { cwd, goalId: goalRecordWithQuestion.id, questionId: question.id } : { inquiryId: question.id };
  const readStatus = async () => kind === 'goal'
    ? (await goal.get(goalRecordWithQuestion.id))?.questions?.find(({ id }) => id === question.id)?.status
    : (await standalone.get(question.id)).status;

  await f.run('publish-after-acceptance', async () => {
    const operationId = await f.relay('Publish', kind === 'goal' ? cwd : undefined);
    const [added, result] = await f.postBatch([
      { name: 'takt_add_manager', arguments: { repositoryDirectory: addDirectory } },
      { name: 'takt_withdraw_manager_inquiry', arguments: { operationId, target: { managerId: f.managerId, ...target } } },
    ]);
    expect(added!.isError).not.toBe(true);
    const expectedManager = addDirectory === cwd ? f.managerId : conversationId({ kind: 'repository', repositoryDirectory: addDirectory });
    expect(decoded(added!)).toMatchObject({ managerId: expectedManager });
    if (conflicts) {
      expect(result!.isError).toBe(true);
      expect(result!.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining('separate MCP request') }));
      expect(await readStatus()).toBe('pending');
      expect(decoded(await f.withdraw(operationId, target))).toMatchObject({ status: 'withdrawn' });
    } else {
      expect(decoded(result!)).toMatchObject({ status: 'withdrawn' });
    }
    expect(await readStatus()).toBe('withdrawn');
  }, { occurredAt: new Date(Date.parse(question.createdAt!) + 1).toISOString() });
});

it('returns the mixed HTTP batch while a workspace update holds its manager lock and waits for the add lock', async () => {
  const addDirectory = await seedManager('competing-workspace-add');
  const cwd = await seedManager('competing-workspace-member');
  vi.spyOn(gitRepositories, 'resolveGitRepositoryDirectory').mockImplementation(async (value) => value);
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'competing-workspace', repositoryDirectories: [cwd] });
  const assignment = { kind: 'workspace' as const, workspaceId: workspace.id };
  const f = await withdrawalFixture(assignment, [], true);
  const inquiries = new StandaloneInquiryStore(directory, assignment);
  const question = await inquiries.create({ body: 'May I publish?' });

  const workspaceHeld = deferred<void>();
  const addHeld = deferred<void>();
  const workspaceWaiting = deferred<void>();
  const releaseWorkspace = deferred<void>();
  const workspaceSignal = signal();
  const repositoryLock = join(directory, 'conversations', 'assignment-locks',
    `${conversationId({ kind: 'repository', repositoryDirectory: addDirectory })}.lock`);
  const acquire = FileAsyncLock.prototype.acquire;
  vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(function (this: FileAsyncLock, path, options) {
    const pending = acquire.call(this, path, options);
    if (path === repositoryLock && options.signal === workspaceSignal) workspaceWaiting.resolve();
    return pending;
  });
  const acquireAssignments = assignmentLocks.acquireRepositoryAssignmentLocks;
  vi.spyOn(assignmentLocks, 'acquireRepositoryAssignmentLocks').mockImplementation(async (...args) => {
    const release = await acquireAssignments(...args);
    addHeld.resolve();
    await workspaceWaiting.promise;
    return release;
  });

  const competingUpdate = withManagerLifecycleLock(directory, f.managerId, workspaceSignal, async () => {
    workspaceHeld.resolve();
    await addHeld.promise;
    try {
      await assignmentLocks.withRepositoryAssignmentLocks(directory, [addDirectory], workspaceSignal, async () => {});
    } finally { await releaseWorkspace.promise; }
  });
  void competingUpdate.catch((error: unknown) => workspaceHeld.reject(error));

  try {
    await workspaceHeld.promise;
    await f.run('publish-with-batch-contention', async () => {
      const operationId = await f.relay('Publish');
      const target = { inquiryId: question.id };
      const [added, withdrawn] = await f.postBatch([
        { name: 'takt_add_manager', arguments: { repositoryDirectory: addDirectory } },
        { name: 'takt_withdraw_manager_inquiry', arguments: { operationId, target: { managerId: f.managerId, ...target } } },
      ]);
      expect(added!.isError).not.toBe(true);
      expect(withdrawn!.isError).toBe(true);
      expect(withdrawn!.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining('separate MCP request') }));
      expect(await inquiries.get(question.id)).toEqual(question);
      releaseWorkspace.resolve();
      await competingUpdate;
      expect(decoded(await f.withdraw(operationId, target))).toMatchObject({ status: 'withdrawn' });
    }, { occurredAt: new Date(Date.parse(question.createdAt!) + 1).toISOString() });
  } finally {
    addHeld.resolve();
    releaseWorkspace.resolve();
    await competingUpdate;
  }
});

it('looks up only unassigned GitHub items through read-only queries', async () => {
  const assigned = await seedManager('assigned');
  const origin = vi.spyOn(gitRemotes, 'getOriginRemoteUrl');
  origin.mockImplementation((cwd) => cwd === assigned ? 'git@github.com:OWNER/Assigned.git' : undefined);
  const run = vi.spyOn(githubCommands, 'runPrCommand');
  const { client } = await connectMcp();
  const lookup = (url: string, view?: 'reviews' | 'ci') =>
    client.callTool({ name: 'takt_get_github_item', arguments: { url, ...(view === undefined ? {} : { view }) } });
  expect(decoded(await lookup('https://github.com/owner/assigned/issues/12'))).toEqual({
    kind: 'assigned', managerIds: [conversationId({ kind: 'repository', repositoryDirectory: assigned })],
  });
  origin.mockImplementation((cwd) => cwd === assigned ? 'ssh://git@ssh.github.com:443/OWNER/Assigned.git' : undefined);
  expect(decoded(await lookup('https://github.com/owner/assigned/pull/13', 'ci'))).toEqual({
    kind: 'assigned', managerIds: [conversationId({ kind: 'repository', repositoryDirectory: assigned })],
  });
  expect((await lookup('https://another.example/owner/repo/issues/12')).isError).toBe(true);
  expect(run).not.toHaveBeenCalled();
  const issue = 'https://github.com/owner/other/issues/12';
  run.mockResolvedValueOnce(JSON.stringify({ number: 12, url: issue, title: 'Issue', state: 'OPEN' }));
  expect(decoded(await lookup(issue))).toMatchObject({ kind: 'issue', result: { number: 12, url: issue, state: 'OPEN' } });
  expect(run.mock.calls[0]?.[0]).toEqual(['issue', 'view', issue, '--json', expect.any(String)]);

  const pr = 'https://github.com/owner/other/pull/13';
  const head = 'a'.repeat(40);
  run.mockResolvedValueOnce(JSON.stringify({ number: 13, url: pr, headRefOid: head, reviewDecision: 'CHANGES_REQUESTED' }));
  expect(decoded(await lookup(pr, 'reviews'))).toMatchObject({ kind: 'reviews', result: { number: 13, headRefOid: head, reviewDecision: 'CHANGES_REQUESTED' } });
  run.mockResolvedValueOnce(JSON.stringify({ number: 13, url: pr, headRefOid: head, state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    reviewDecision: null, statusCheckRollup: [{ __typename: 'CheckRun', name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }] }));
  expect(decoded(await lookup(pr, 'ci'))).toMatchObject({ kind: 'ci', url: pr, result: { headSha: head, ci: { finished: true, passed: true } } });
  expect(run.mock.calls.slice(1).map(([args]) => args.slice(0, 4))).toEqual([
    ['pr', 'view', pr, '--json'], ['pr', 'view', pr, '--json'],
  ]);
});

it('changes the question route only in a real human turn and preserves existing questions and answers across both changes', async () => {
  const repository = await seedManager('routing');
  const saved = saveGoal(repository, 'created', 'active');
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
  const pending = saved.questions[0]!;
  const permission = createInquiry({ body: 'Permission?', questionType: 'permission' });
  const history = { ...createInquiry({ body: 'Previous?' }), status: 'answered' as const,
    answer: { text: 'Earlier', source: 'tui' as const, answeredBy: 'human' as const, answeredAt: new Date().toISOString() } };
  await new GoalStore(repository).update(saved.id, goal => ({ ...goal, questions: [pending, permission, history] }));
  const target = { managerId, cwd: repository, goalId: saved.id };
  let event = humanRouteEvent();
  const setQuestionRoute = vi.fn<DirectorStateActions['setQuestionRoute']>(
    async (value, route, origin) => changeDirectorGoalQuestionRoute(directory, value, route, origin, event, signal()));
  const { client } = await connectMcp({ ...actions, setQuestionRoute });
  const change = (questionRoute: 'human' | 'director', origin = 'human') => client.callTool({ name: 'takt_set_goal_question_route',
    arguments: { ...target, questionRoute, origin } });
  expect((await change('director')).isError).toBeUndefined();
  expect(await new GoalStore(repository).get(saved.id)).toMatchObject({ creationOrigin: 'manager', questionRoute: 'director',
    questions: [{ id: pending.id, recipient: 'director' }, { id: permission.id, recipient: 'human' }, history] });
  expect((await change('human')).isError).toBeUndefined();
  expect((await new GoalStore(repository).get(saved.id)).questions).toEqual([pending, permission, history]);
  const before = await new GoalStore(repository).get(saved.id);
  expect((await change('director', 'director')).isError).toBe(true);
  event = { ...event, source: 'watcher', event: { kind: 'patrol', goalIds: [saved.id] } };
  expect((await change('director')).isError).toBe(true);
  event = { ...humanRouteEvent(), event: { kind: 'human_command', command: { kind: 'message', text: 'Fake human' },
    speaker: { namespace: 'agent', id: 'director' } } };
  expect((await change('director')).isError).toBe(true);
  expect(await new GoalStore(repository).get(saved.id)).toEqual(before);
});

it('answers only director inquiries through the dedicated tools and hands an unsure question to the human', async () => {
  const repository = await seedManager('answers');
  const saved = saveGoal(repository, 'created', 'active');
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
  const direct = createInquiry({ body: 'Use an array?', recipient: 'director' });
  const unclear = createInquiry({ body: 'Unclear requirement', recipient: 'director' });
  await new GoalStore(repository).update(saved.id, goal => ({ ...goal, creationOrigin: 'director', questionRoute: 'director',
    questions: [direct, unclear, ...saved.questions] }));
  const { client } = await connectMcp();
  const target = { managerId, cwd: repository, goalId: saved.id };
  const answer = (questionId: string, extra = {}) => client.callTool({ name: 'takt_answer_goal_question',
    arguments: { ...target, questionId, answer: { text: 'Use the existing array', ...extra } } });
  expect((await answer(saved.questions[0]!.id)).isError).toBe(true);
  expect((await answer(direct.id, { answeredBy: 'human' })).isError).toBe(true);
  expect((await client.callTool({ name: 'takt_answer_goal_question', arguments: { ...target, managerId: `manager-${'0'.repeat(64)}`,
    questionId: direct.id, answer: { text: 'Wrong owner' } } })).isError).toBe(true);
  expect((await answer(direct.id)).isError).toBeUndefined();
  expect((await new GoalStore(repository).get(saved.id)).questions?.[0]).toMatchObject({ status: 'answered',
    answer: { text: 'Use the existing array', answeredBy: 'director', source: 'mcp' } });
  expect(readManagerEvents(repository).find(({ event }) => event.kind === 'answer' && event.questionId === direct.id)).toMatchObject({
    event: { kind: 'answer', answer: { answeredBy: 'director', source: 'mcp' } } });
  expect((await client.callTool({ name: 'takt_escalate_goal_question', arguments: { ...target, questionId: unclear.id } })).isError).toBeUndefined();
  expect((await new GoalStore(repository).get(saved.id))).toMatchObject({ questionRoute: 'director',
    questions: expect.arrayContaining([expect.objectContaining({ id: direct.id, status: 'answered' }),
      expect.objectContaining({ id: unclear.id, recipient: 'human', questionType: 'unsure' })]) });
  expect((await answer(unclear.id)).isError).toBe(true);
  const listed = decoded(await client.callTool({ name: 'takt_list_goal_questions', arguments: { ...target, offset: 0, limit: 20 } }));
  expect(JSON.stringify(listed)).toContain('director');
  expect(decoded(await client.callTool({ name: 'takt_get_goal_question', arguments: { ...target, questionId: direct.id } }))).toMatchObject({
    question: { answer: { answeredBy: 'director', source: 'mcp' } } });
});
it('rejects retired approval answers after a human promotes a legacy goal', async () => {
  const repository = await seedManager('legacy-approval');
  const saved = saveGoal(repository, 'created', 'active');
  const approval = createInquiry({ body: 'Legacy tool approval', kind: 'approval',
    operation: { toolName: 'Bash', args: '{}', cwd: repository } });
  const file = join(repository, '.takt', 'goals', saved.id, 'goal.json');
  writeFileSync(file, JSON.stringify({ ...saved, creationOrigin: undefined, questionRoute: undefined,
    questions: [{ ...approval, questionType: undefined }] }));
  const target = { managerId: conversationId({ kind: 'repository', repositoryDirectory: repository }), cwd: repository, goalId: saved.id };
  const setQuestionRoute: DirectorStateActions['setQuestionRoute'] = (value, route, origin) =>
    changeDirectorGoalQuestionRoute(directory, value, route, origin, humanRouteEvent(), signal());
  const { client } = await connectMcp({ ...actions, setQuestionRoute });
  expect((await client.callTool({ name: 'takt_set_goal_question_route', arguments: { ...target,
    questionRoute: 'director', origin: 'human' } })).isError).toBeUndefined();
  expect((await new GoalStore(repository).get(saved.id)).questions?.[0]).toMatchObject({
    id: approval.id, recipient: 'director', kind: 'approval', questionType: 'routine', status: 'pending' });
  const before = readFileSync(file, 'utf8');
  const events = readManagerEvents(repository);
  for (const answer of [{ text: 'Allow the operation' }, { report: 'completed' }, { decision: 'allow' }]) {
    const result = await client.callTool({ name: 'takt_answer_goal_question', arguments: { ...target,
      questionId: approval.id, answer } });
    expect(result.isError).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(readManagerEvents(repository)).toEqual(events);
  }
  expect(decoded(await client.callTool({ name: 'takt_get_goal_question', arguments: { ...target, questionId: approval.id } })))
    .toMatchObject({ question: { kind: 'approval', status: 'pending' } });
});
function saveGoal(repository: string, status: 'created' | 'awaiting_merge', executionStatus: 'active' | 'paused') {
  const goal = { ...goalRecord(), status, executionStatus, questions: [createInquiry({ body: 'Choose the specification', recipient: 'human' })],
    notifications: [{ id: randomUUID(), kind: 'blocked', body: 'Human decision pending', recordedAt: new Date().toISOString() }],
    ...(status === 'awaiting_merge' ? { completion: {
      goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'Ready',
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false }, instructions: [],
    } } : {}) };
  const location = join(repository, '.takt', 'goals', goal.id);
  mkdirSync(location, { recursive: true });
  writeFileSync(join(location, 'goal.json'), JSON.stringify(goal));
  return goal;
}


it('exposes saved director delegations and notifications with complete text through MCP pages', async () => {
  const directorId = conversationId({ kind: 'daemon' });
  const cwd = join(directory, 'history-project');
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: cwd });
  const events = new FileEventStore(directory);
  const notifications = new DaemonNotifications(directory);
  const request = 'この件を調べてください。📌\n'.repeat(350);
  const reply = '確認済みの事項と根拠 📝 "\u0000"\n'.repeat(550);
  const delegated = {
    ...humanRouteEvent(), conversationId: managerId, source: 'director', lane: 'other',
    event: { kind: 'director_message', directorConversationId: directorId, text: request, origin: 'human' },
  } satisfies AcceptedEvent;
  const otherManager = conversationId({ kind: 'repository', repositoryDirectory: join(directory, 'other-history-project') });
  const later: AcceptedEvent = {
    ...delegated, eventId: randomUUID(), requestId: randomUUID(), operationId: randomUUID(),
    acceptedSequence: 2, conversationId: otherManager, event: { ...delegated.event, text: 'Another request' },
  };
  await events.accept(delegated);
  await events.accept(later);
  for (const [entry, message] of [[later, 'Earlier manager reply'], [delegated, reply]] as const) {
    const turn = { operationId: entry.operationId, conversationId: entry.conversationId, generation: 1 };
    const outcome = { ...turn, event: entry, outcome: { kind: 'completed' as const, result: { kind: 'reply' as const, message } } };
    await events.markStarted(entry.eventId, turn);
    await events.saveResult(entry.eventId, outcome);
    await events.markSettled(entry.eventId, outcome);
    const id = managerResultNotificationId(entry.operationId);
    await notifications.save({ id, message }, signal());
    const savedAt = new Date(Date.UTC(2026, 10, 3, 0, 0, entry === later ? 0 : 1));
    const key = createHash('sha256').update(id).digest('hex');
    await utimes(join(directory, 'director-notifications', `${key}.json`), savedAt, savedAt);
  }

  const goalId = randomUUID();
  const questionId = randomUUID();
  const observed: AcceptedEvent = {
    ...humanRouteEvent(), acceptedSequence: 3, source: 'watcher', lane: 'other',
    event: { kind: 'watch_observation', observation: { kind: 'director_state_changed', managerConversationId: managerId,
      repositoryDirectory: cwd, goalId, state: JSON.stringify({ pendingQuestions: [{ id: questionId }] }),
      observedAt: '2026-11-03T00:00:00Z', targetId: goalId, generation: 'change' } },
  };
  await events.accept(observed);
  const resultId = managerResultNotificationId(delegated.operationId);
  const earlierResultId = managerResultNotificationId(later.operationId);
  const oldNotice = { id: randomUUID(), message: 'Past notification', turnOperationId: observed.operationId, subject: { key: 'legacy-hash', state: '{}' } };
  const newNotice = { id: randomUUID(), message: 'Past question', subject: { key: 'target-hash', state: '{}', target: { managerId, inquiryId: questionId } } };
  const unrelated = { id: randomUUID(), message: 'Unrelated workspace notice', conversationId: managerId };
  for (const notice of [oldNotice, newNotice, unrelated]) {
    await notifications.save(notice, signal());
  }

  const workspaceOperationId = randomUUID();
  const workspaceResultId = managerResultNotificationId(workspaceOperationId);
  const workspaceManager = conversationId({ kind: 'workspace', workspaceId: randomUUID() });
  const workspaceReply = `${workspaceManager} (${workspaceOperationId}): ${'問い合わせへの回答を受け取りました。\n'.repeat(350)}`;
  const legacyKey = createHash('sha256').update(workspaceResultId).digest('hex');
  const legacyPath = join(directory, 'director-notifications', `${legacyKey}.json`);
  writeFileSync(legacyPath, JSON.stringify({
    id: workspaceResultId, message: workspaceReply, clearOperationId: null,
  }), { mode: 0o600 });
  const workspaceSavedAt = new Date(Date.UTC(2026, 10, 3, 0, 0, 2));
  await utimes(legacyPath, workspaceSavedAt, workspaceSavedAt);

  const { client } = await connectMcp();
  const getName = 'takt_get_director_history';
  const tools = (await client.listTools()).tools;
  expect(tools.find(({ name }) => name === getName)?.inputSchema).toMatchObject({
    type: 'object', properties: { kind: { enum: ['delegation', 'notification'] }, id: { type: 'string' } },
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(64 * 1024);
    return decoded(result);
  };
  const listName = 'takt_list_director_history';
  expect(await call(listName, { kind: 'delegations', managerId })).toMatchObject({
    totalCount: 1, delegations: [{ operationId: delegated.operationId, requestBytes: Buffer.byteLength(request), replyBytes: Buffer.byteLength(reply) }],
  });
  expect(await call(listName, { kind: 'delegations' })).toMatchObject({
    delegations: [{ operationId: delegated.operationId }, { operationId: later.operationId }],
  });
  expect(await call(listName, { kind: 'delegations', order: 'newest_first', limit: 1 })).toMatchObject({
    delegations: [{ operationId: later.operationId }], totalCount: 2, nextOffset: 1,
  });
  expect(await call(listName, { kind: 'notifications', managerResultsOnly: true })).toMatchObject({
    totalCount: 3,
    notifications: [
      { id: workspaceResultId, managerResultOperationId: workspaceOperationId },
      { id: resultId, managerResultOperationId: delegated.operationId },
      { id: earlierResultId, managerResultOperationId: later.operationId },
    ],
  });
  const first = await call(listName, { kind: 'notifications', limit: 1 });
  const rest = await call(listName, { kind: 'notifications', offset: first.nextOffset });
  expect(first).toMatchObject({ totalCount: 5, nextOffset: 1 });
  expect(rest).toMatchObject({ totalCount: 5, nextOffset: null });
  expect([...(first.notifications as Array<{ id: string }>), ...(rest.notifications as Array<{ id: string }>)]
    .map(({ id }) => id).sort()).toEqual([workspaceResultId, resultId, earlierResultId, oldNotice.id, newNotice.id].sort());
  for (const [args, expected] of [
    [{ kind: 'delegation', id: delegated.operationId, field: 'request' }, request],
    [{ kind: 'delegation', id: delegated.operationId, field: 'reply' }, reply],
    [{ kind: 'notification', id: resultId }, reply],
    [{ kind: 'notification', id: workspaceResultId }, workspaceReply],
  ] as const) {
    let offset: number | null = 0;
    let content = '';
    do {
      const result = await call(getName, { ...args, offset });
      const page = result.page as { content: string; nextOffset: number | null };
      content += page.content;
      offset = page.nextOffset;
    } while (offset !== null);
    expect(content).toBe(expected);
  }
  expect(await call(getName, { kind: 'notification', id: oldNotice.id })).toMatchObject({
    target: { managerId, cwd, goalId }, targetSource: 'watch_observation', observedPendingQuestionIds: [questionId], page: { content: oldNotice.message },
  });
  expect(await call(getName, { kind: 'notification', id: newNotice.id })).toMatchObject({
    target: newNotice.subject.target, targetSource: 'notification', observedPendingQuestionIds: [], page: { content: newNotice.message },
  });
  expect((await client.callTool({ name: getName, arguments: { kind: 'notification', id: unrelated.id } })).isError).toBe(true);
  expect((await client.callTool({ name: getName, arguments: { kind: 'delegation', id: observed.operationId } })).isError).toBe(true);
  expect((await client.callTool({ name: getName, arguments: { kind: 'delegation', id: workspaceOperationId } })).isError).toBe(true);
});

it('lists all repository and workspace managers and reuses the existing paged goal and inquiry readers', async () => {
  const a = await seedManager('repository-a');
  const b = await seedManager('repository-b');
  const c = await seedManager('repository-c');
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'two repositories', repositoryDirectories: [b, c] });
  const empty = await createWorkspace({ globalConfigDirectory: directory, name: 'empty', repositoryDirectories: [] });
  const goalA = saveGoal(a, 'awaiting_merge', 'active');
  saveGoal(b, 'created', 'paused');
  const goalC = saveGoal(c, 'created', 'active');
  await new GoalStore(c).update(goalC.id, (goal) => ({ ...goal, questions: [createInquiry({ body: 'Earlier question', options: ['A', 'B'] })]
    .map((question) => ({ ...question, createdAt: '2026-01-01T00:00:00.000Z' })) }));
  const standaloneStore = new StandaloneInquiryStore(directory, { kind: 'workspace', workspaceId: workspace.id });
  const approval = await new StandaloneInquiryStore(directory, { kind: 'workspace', workspaceId: workspace.id }).create({ body: 'Approve a decision' });
  const list = vi.spyOn(readers, 'listTaktGoals');
  const detail = vi.spyOn(readers, 'getTaktGoal');
  const run = vi.spyOn(readers, 'getTaktRun');
  const { client } = await connectMcp();
  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  expect(tools.sort()).toEqual([...DIRECTOR_TOOL_NAMES].sort());
  for (const tool of ['Bash', 'Write', 'Edit', 'takt_get_run', 'takt_merge_goal_pr', 'takt_enqueue_task', 'takt_complete_goal', 'takt_abort_goal']) {
    expect((await client.callTool({ name: tool, arguments: {} })).isError).toBe(true);
  }
  const { managers, errors } = await listDirectorManagers(directory);
  expect(errors).toEqual([]);
  expect(managers).toHaveLength(3);
  expect(managers.map((assignment) => conversationId(assignment))).toEqual(expect.arrayContaining([
    conversationId({ kind: 'repository', repositoryDirectory: a }), conversationId({ kind: 'workspace', workspaceId: workspace.id }),
    conversationId({ kind: 'workspace', workspaceId: empty.id }),
  ]));
  const first = decoded(await client.callTool({ name: 'takt_list_managers', arguments: { limit: 1 } }));
  expect(first).toMatchObject({ totalCount: 3, returnedCount: 1, nextOffset: 1 });
  for (let offset = 0; offset <= managers.length; offset++) {
    const page = decoded(await client.callTool({ name: 'takt_list_managers', arguments: { offset, limit: 1 } }));
    expect(page).toMatchObject({ totalCount: 3, managers: managers.slice(offset, offset + 1).map((assignment) => ({ id: conversationId(assignment), assignment })),
      returnedCount: offset < 3 ? 1 : 0, nextOffset: offset < 2 ? offset + 1 : null });
  }
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: a });
  expect(decoded(await client.callTool({ name: 'takt_list_goals', arguments: { managerId, cwd: a } }))).toMatchObject({
    goals: [expect.objectContaining({ id: goalA.id, status: 'awaiting_merge' })],
  });
  expect(list).toHaveBeenCalledOnce();
  expect(decoded(await client.callTool({ name: 'takt_get_goal', arguments: { managerId, cwd: a, goalId: goalA.id, path: 'objective', maxBytes: 4 } })))
    .toMatchObject({ goalId: goalA.id, path: 'objective', truncated: true });
  expect(detail).toHaveBeenCalledOnce();
  expect(decoded(await client.callTool({ name: 'takt_get_goal', arguments: { managerId, cwd: a, goalId: goalA.id, path: 'notifications' } })))
    .toMatchObject({ items: [expect.objectContaining({ kind: 'blocked', body: 'Human decision pending' })] });
  const workspaceId = conversationId({ kind: 'workspace', workspaceId: workspace.id });
  expect(decoded(await client.callTool({ name: 'takt_list_goals', arguments: { managerId: workspaceId, cwd: b } })))
    .toMatchObject({ goals: [expect.objectContaining({ executionStatus: 'paused' })] });
  expect(decoded(await client.callTool({ name: 'takt_list_manager_inquiries', arguments: { managerId: workspaceId } })))
    .toMatchObject({ totalCount: 3, inquiries: expect.arrayContaining([expect.objectContaining({ goalId: null, question: approval })]) });
  const expected = await listPendingInquiries(directory, { kind: 'workspace', workspaceId: workspace.id, repositoryDirectories: [b, c] });
  for (let offset = 0; offset <= expected.inquiries.length; offset++) {
    const page = decoded(await client.callTool({ name: 'takt_list_manager_inquiries', arguments: { managerId: workspaceId, offset, limit: 1 } }));
    expect(page).toMatchObject({ totalCount: 3, inquiries: expected.inquiries.slice(offset, offset + 1),
      nextOffset: offset < 2 ? offset + 1 : null });
  }
  await standaloneStore.withdraw(approval.id, 'No longer needed');
  expect(decoded(await client.callTool({ name: 'takt_list_manager_inquiries', arguments: { managerId: workspaceId, limit: 1 } })))
    .toMatchObject({ totalCount: 2, inquiries: [expect.objectContaining({ repositoryDirectory: c })] });
  writeFileSync(join(b, '.takt', 'goals', goalC.id, 'goal.json'), '{invalid');
  const partial = await client.callTool({ name: 'takt_list_manager_inquiries', arguments: { managerId: workspaceId, limit: 1 } });
  expect(partial.isError).toBe(true);
  expect(decoded(partial)).toMatchObject({ totalCount: 1, inquiries: [expect.objectContaining({ repositoryDirectory: c })],
    errors: [{ repositoryDirectory: b, goalId: goalC.id }] });
  expect((await client.callTool({ name: 'takt_list_goals', arguments: { managerId, cwd: b } })).isError).toBe(true);
  expect((await client.callTool({ name: 'takt_list_goals', arguments: { managerId: `manager-${'0'.repeat(64)}`, cwd: a } })).isError).toBe(true);
  writeFileSync(join(a, '.takt', 'goals', goalA.id, 'goal.json'), '{invalid');
  const broken = await client.callTool({ name: 'takt_list_goals', arguments: { managerId, cwd: a } });
  expect(broken.isError).toBe(true);
  expect(decoded(broken)).toMatchObject({ errors: [expect.objectContaining({ goalId: goalA.id })] });
  expect(run).not.toHaveBeenCalled();
});

it('reads fresh, scoped task activity through the Director tool with active work first', async () => {
  const repository = await seedManager('task-activity');
  const other = await seedManager('other-activity');
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'Activity', repositoryDirectories: [repository] });
  const managerId = conversationId({ kind: 'workspace', workspaceId: workspace.id });
  const goal = saveGoal(repository, 'created', 'active');
  const emptyGoal = await new GoalStore(repository).create({ ...goalRecord(), id: randomUUID() });
  const terminal = '2026-01-01T10:00:00.000Z';
  const task = { goal_id: goal.id, created_at: terminal, started_at: null, completed_at: null };
  const file = join(repository, '.takt', 'tasks.yaml');
  writeFileSync(file, stringify({ tasks: [
    { ...task, name: 'finished', status: 'completed', completed_at: terminal },
    { ...task, name: 'waiting', status: 'pending' },
    { ...task, name: 'normal work', status: 'running', started_at: terminal, owner_pid: process.pid },
    { ...task, name: 'PR preparation', status: 'running', merge_task: true },
    { ...task, name: 'orphan', status: 'pending', goal_id: randomUUID() },
    { ...task, name: 'standalone', status: 'running', goal_id: undefined },
  ] }));
  const { client } = await connectMcp();
  const name = 'takt_list_goal_activity';
  expect(DIRECTOR_TOOL_ALLOWLIST).toContain(`mcp__takt_director__${name}`);
  const call = (args: Record<string, unknown> = {}) => client.callTool({ name, arguments: { managerId, cwd: repository, ...args } });
  const before = Date.now();
  const page = decoded(await call({ limit: 2 }));
  expect(page).toMatchObject({
    scope: { managerId, cwd: repository }, processLiveness: 'unverified', nextOffset: 2, totalCount: 4,
    tasks: [
      { goalId: goal.id, name: 'PR preparation', activity: 'finishing', completedAt: null },
      { goalId: goal.id, name: 'normal work', activity: 'running', startedAt: terminal, completedAt: null },
    ],
  });
  expect(Date.parse(String(page.observedAt))).toBeGreaterThanOrEqual(before);
  expect(Date.parse(String(page.observedAt))).toBeLessThanOrEqual(Date.now());
  expect(page.tasks).not.toEqual(expect.arrayContaining([expect.objectContaining({ owner_pid: expect.anything() })]));
  expect(decoded(await call({ goalId: goal.id, offset: 2 }))).toMatchObject({
    scope: { managerId, cwd: repository, goalId: goal.id }, goalStatus: 'created', totalCount: 4, nextOffset: null,
    tasks: [{ name: 'waiting', activity: 'queued' }, { name: 'finished', activity: 'completed', completedAt: terminal }],
  });
  expect(decoded(await call({ goalId: emptyGoal.id }))).toMatchObject({ goalStatus: 'created', totalCount: 0, tasks: [] });
  expect((await call({ cwd: other })).isError).toBe(true);
  expect((await call({ goalId: randomUUID() })).isError).toBe(true);
  writeFileSync(file, 'tasks: [invalid');
  expect((await call()).isError).toBe(true);

  rmSync(file);
  const empty = decoded(await call());
  expect(empty).toMatchObject({ tasks: [], totalCount: 0, observedAt: expect.any(String) });
  const displaced = join(directory, 'no-longer-assigned-checkout');
  const readTasks = taskStateReader.readWatchTasks;
  const replaceOnRead = vi.spyOn(taskStateReader, 'readWatchTasks').mockImplementationOnce(async (cwd) => {
    const tasks = await readTasks(cwd);
    renameSync(repository, displaced);
    mkdirSync(repository);
    return tasks;
  });
  try {
    const replaced = await call();
    expect(replaced.isError).toBe(true);
    expect(JSON.stringify(replaced.content)).toContain('changed during observation');
  } finally {
    replaceOnRead.mockRestore();
    rmSync(repository, { recursive: true });
  }
  const missing = await call();
  expect(missing.isError).toBe(true);
  expect(JSON.stringify(missing.content)).not.toContain('observedAt');
});

it.each([
  { path: 'objective', tokenAvailable: true },
  { path: 'objective', tokenAvailable: false },
  { path: undefined, tokenAvailable: true },
  { path: undefined, tokenAvailable: false },
])('separates director saved goal path $path from GitHub authentication (token available: $tokenAvailable)', async ({ path, tokenAvailable }) => {
  const repository = await seedManager('goal-authentication');
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
  const goal = { ...goalRecord(), pullRequest: { number: 12, url: 'https://github.com/owner/repo/pull/12' } };
  await new GoalStore(repository).create(goal);
  await saveManagerGithubAccount(directory, managerId, 'account-a', signal());
  const token = vi.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
    if (!tokenAvailable) throw new Error('fixture token unavailable');
    return 'fixture-goal-token';
  });
  const readPr = vi.spyOn(githubCommands, 'runPrCommand').mockImplementation(async () => {
    expect(buildChildProcessEnv()).toMatchObject({ GH_TOKEN: 'fixture-goal-token', GITHUB_TOKEN: 'fixture-goal-token' });
    return JSON.stringify({ number: 12, url: goal.pullRequest.url, headRefName: goal.branch,
      baseRefName: goal.integrationBranch, state: 'OPEN', baseRefOid: 'a'.repeat(40), mergeCommit: null });
  });
  const { client } = await connectMcp();
  const result = await client.callTool({ name: 'takt_get_goal', arguments: { managerId, cwd: repository, goalId: goal.id,
    ...(path === undefined ? {} : { path }) } });
  if (path !== undefined) {
    expect(result.isError).toBeUndefined();
    expect(decoded(result)).toMatchObject({ goalId: goal.id, path, content: goal.objective });
    expect(token).not.toHaveBeenCalled();
    expect(readPr).not.toHaveBeenCalled();
    expect((await client.callTool({ name: 'takt_get_goal', arguments: {
      managerId, cwd: join(directory, 'unassigned'), goalId: goal.id, path,
    } })).isError).toBe(true);
    expect(token).not.toHaveBeenCalled();
  } else {
    expect(token).toHaveBeenCalledWith('gh', ['auth', 'token', '--hostname', 'github.com', '--user', 'account-a'], expect.any(Object));
    if (tokenAvailable) {
      expect(result.isError).toBeUndefined();
      expect(decoded(result)).toMatchObject({ goal: { id: goal.id, pullRequest: { state: 'open' } } });
      expect(readPr).toHaveBeenCalledOnce();
    } else {
      expect(result.isError).toBe(true);
      expect(readPr).not.toHaveBeenCalled();
    }
  }
});

it('filters an assigned manager repository goal list by state', async () => {
  const repository = await seedManager('repository-state');
  const open = { ...goalRecord(), id: '650e8400-e29b-41d4-a716-000000000001' };
  const completed = { ...goalRecord(), id: '650e8400-e29b-41d4-a716-000000000002', status: 'completed' as const, completion: {
    goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', targetSha: 'b'.repeat(40), summary: 'Done',
    changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false }, instructions: [],
  } };
  const aborted = { ...goalRecord(), id: '650e8400-e29b-41d4-a716-000000000003', executionStatus: 'aborted' as const };
  for (const goal of [open, completed, aborted]) await new GoalStore(repository).create(goal);
  const { client } = await connectMcp();
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
  const list = async (args: Record<string, unknown>) => {
    const page = decoded(await client.callTool({ name: 'takt_list_goals', arguments: { managerId, cwd: repository, ...args } }));
    return { ids: (page.goals as { id: string }[]).map(({ id }) => id), totalCount: page.totalCount, nextOffset: page.nextOffset };
  };
  expect(await list({})).toEqual({ ids: [open.id, completed.id, aborted.id], totalCount: 3, nextOffset: null });
  expect(await list({ state: 'all' })).toEqual({ ids: [open.id, completed.id, aborted.id], totalCount: 3, nextOffset: null });
  expect(await list({ state: 'open' })).toEqual({ ids: [open.id], totalCount: 1, nextOffset: null });
  expect(await list({ state: 'finished', limit: 1 })).toEqual({ ids: [completed.id], totalCount: 2, nextOffset: 1 });
  expect(await list({ state: 'finished', limit: 1, offset: 1 })).toEqual({ ids: [aborted.id], totalCount: 2, nextOffset: null });
});

it('reads human answered history through director tools with question paging and answer text continuation', async () => {
  const repository = await seedManager('human-answer-history');
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
  const goal = saveGoal(repository, 'created', 'active');
  const questionId = goal.questions[0]!.id;
  const answerText = '日本語の回答'.repeat(20);
  const file = join(repository, '.takt', 'goals', goal.id, 'goal.json');
  const saved = JSON.stringify({ ...goal, questions: [{ ...goal.questions[0], status: 'answered',
    answer: { answeredBy: 'human' as const, text: answerText, source: 'mcp', answeredAt: '2026-11-18T00:00:00.000Z' } }] });
  writeFileSync(file, saved);
  const { client } = await connectMcp();
  const args = { managerId, cwd: repository, goalId: goal.id };

  const history = await client.callTool({ name: 'takt_get_goal', arguments: { ...args, path: 'questions', limit: 1 } });
  expect(history.isError).toBeUndefined();
  expect(decoded(history)).toMatchObject({ totalCount: 1, items: [{ id: questionId, status: 'answered',
    answer: { text: answerText, source: 'mcp', answeredBy: 'human' } }] });
  const detail = await client.callTool({ name: 'takt_get_goal', arguments: { ...args, path: 'questions.answer', recordId: questionId } });
  expect(detail.isError).toBeUndefined();
  expect(decoded(detail)).toMatchObject({ value: { source: 'mcp', answeredBy: 'human', text: answerText } });
  const textArgs = { ...args, path: 'questions.answer.text', recordId: questionId, maxBytes: 9 };
  const first = decoded(await client.callTool({ name: 'takt_get_goal', arguments: textArgs }));
  expect(first).toMatchObject({ content: '日本語', nextOffset: 9, truncated: true });
  expect(decoded(await client.callTool({ name: 'takt_get_goal', arguments: { ...textArgs, textOffset: first.nextOffset } })))
    .toMatchObject({ content: 'の回答', offset: 9 });
  expect((await client.callTool({ name: 'takt_get_goal', arguments: { ...args, cwd: join(directory, 'unassigned'), path: 'questions' } })).isError).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe(saved);
});

it.each(['ja', 'en'] as const)('assembles the %s director instructions, policy, and shared Gherkin guidance into the system prompt', (language) => {
  writeFileSync(join(directory, 'config.yaml'), `provider: mock\nlanguage: ${language}\n`);
  invalidateGlobalConfigCache(); invalidateAllResolvedConfigCache();
  const plan = createDirectorConversationPlan(directory, {});
  const context = { projectDir: directory, lang: language };
  const instructionSource = resolveFacetByNameWithSource('director', 'instructions', context);
  const instructions = instructionSource === undefined ? undefined
    : resolveRefToContent('director', { director: instructionSource }, directory, 'instructions', context);
  const policy = resolveFacetByName('director', 'policies', context);
  expect(instructions).toBeDefined();
  expect(policy).toBeDefined();
  expect(plan.systemPrompt).toContain(instructions!.trim());
  expect(plan.systemPrompt).toContain(policy!.trim());
  expect(plan.ctx.lang).toBe(language);

  const gherkin = readFileSync(join(process.cwd(), 'builtins', language, 'facets', 'partials', 'instructions', 'goal-proposal-gherkin.md'), 'utf8');
  expect(plan.systemPrompt).toContain(gherkin.trim());
  expect.soft(gherkin, 'externally observable outcomes belong in Gherkin').toMatch(language === 'ja'
    ? /外(?:部)?から(?:確かめ|確認でき|観測でき)/u : /(?:externally (?:observable|verifiable)|(?:check|verify|observe)[^\n.]*from the outside)/iu);
  expect.soft(gherkin, 'internal implementation details are excluded').toMatch(language === 'ja'
    ? /内部[^\n。]*(?:関数|行番号)[^\n。]*(?:書かない|含めない|書きません|含めません)/u
    : /(?:do not|omit|leave out|exclude)[^\n.]*internal[^\n.]*(?:functions|line numbers)|keep internal[^\n.]*(?:functions|line numbers)[^\n.]*out of/iu);
});

it.each(['ja', 'en'] as const)('gives the Director %s guidance for turning an agreement into a proposal', (language) => {
  writeFileSync(join(directory, 'config.yaml'), `provider: mock\nlanguage: ${language}\n`);
  invalidateGlobalConfigCache(); invalidateAllResolvedConfigCache();
  const { systemPrompt } = createDirectorConversationPlan(directory, {});

  expect.soft(systemPrompt, 'the proposal records the agreed outcome and scope').toMatch(language === 'ja'
    ? /(?:何を達成|何を)[^\n。]*どこまで[^\n。]*(?:合意|記録)/u
    : /(?:agreed|agreement)[^\n.]*(?:what to achieve|outcome)[^\n.]*(?:how far|scope)|(?:what to achieve|outcome)[^\n.]*(?:how far|scope)[^\n.]*(?:agreed|agreement)/iu);
  expect.soft(systemPrompt, 'the assigned Manager decides how to carry it out at registration').toMatch(language === 'ja'
    ? /(?=[^\n。]*進め方)(?=[^\n。]*登録)(?=[^\n。]*manager[^\n。]*決め)[^\n。]+/iu
    : /(?=[^\n.]*(?:how|approach))(?=[^\n.]*(?:registration|registering))(?=[^\n.]*manager[^\n.]*(?:decides?|chooses?))[^\n.]+/iu);
  expect.soft(systemPrompt, 'one outcome across repositories under one Manager stays one proposal').toMatch(language === 'ja'
    ? /(?=[^\n。]*manager)(?=[^\n。]*(?:一|1)つの成果)(?=[^\n。]*リポジトリ[^\n。]*また)(?=[^\n。]*(?:一|1)つの案)[^\n。]+/iu
    : /(?=[^\n.]*manager)(?=[^\n.]*(?:one|single) outcome)(?=[^\n.]*(?:across|span|multiple)[^\n.]*repositor)(?=[^\n.]*(?:one|single) proposal)[^\n.]+/iu);
  expect.soft(systemPrompt, 'different Managers require separate proposals').toMatch(language === 'ja'
    ? /担当[^\n。]*(?:違|異)[^\n。]*(?:別[^\n。]*案|案[^\n。]*分け)/u
    : /different managers[^\n.]*separate proposals|separate proposals[^\n.]*different managers/iu);
  expect.soft(systemPrompt, 'different objectives under the same Manager require separate proposals').toMatch(language === 'ja'
    ? /目的[^\n。]*(?:違|異|別々)[^\n。]*(?:別[^\n。]*案|案[^\n。]*分け)/u
    : /(?:different|separate) objectives?[^\n.]*separate proposals|separate proposals[^\n.]*(?:different|separate) objectives?/iu);
  expect.soft(systemPrompt, 'select a single path from the Manager assignment').toMatch(language === 'ja'
    ? /repositoryDirectory[^\n。]*(?:担当[^\n。]*(?:一つ|1つ|どれか)|(?:一つ|1つ)[^\n。]*担当)/u
    : /repositoryDirectory[^\n.]*(?:one|single)[^\n.]*repositor[^\n.]*assign|repositoryDirectory[^\n.]*assign[^\n.]*(?:one|single)/iu);
  expect.soft(systemPrompt, 'Issues may be grouped by outcome').toMatch(language === 'ja'
    ? /(?:同じ|一つの|1つの)成果[^\n。]*Issue[^\n。]*(?:一つ|1つ)の案|Issue[^\n。]*(?:同じ|一つの|1つの)成果[^\n。]*(?:一つ|1つ)の案/u
    : /(?:same|one) outcome[^\n.]*issues[^\n.]*(?:one|single) proposal|issues[^\n.]*(?:same|one) outcome[^\n.]*(?:one|single) proposal/iu);
  const paragraphs = systemPrompt.split('\n\n');
  const batchInstructions = paragraphs.find((paragraph) => paragraph.includes('"create_batch"'));
  expect.soft(batchInstructions, 'keep the verified Issue reference when the explicit grouping is compatible')
    .toMatch(language === 'ja'
      ? /1\s*Issue\s*につき\s*1\s*案[^。]*両立[^。]*確認済みの\s*Issue\s*番号とリンク/u
      : /one proposal per issue[^.]*compatible[^.]*verified number and link/iu);
  const conflictInstructions = paragraphs.find((paragraph) => (language === 'ja'
    ? /1\s*Issue\s*につき\s*1\s*案[^。]*異なる\s*Manager/u
    : /one proposal per issue[^.]*conflicts[^.]*\.\s*[^.]*one issue[^.]*different managers/iu).test(paragraph));
  expect.soft(conflictInstructions, 'explain the split in the reply and ask the person before creating proposals')
    .toMatch(language === 'ja'
      ? /分ける[^。]*理由[^。]*`message`[^。]*説明[^。]*人に確認/u
      : /explain in `message` why[^.]*split[^.]*ask the person/iu);
  expect(conflictInstructions, 'hold the whole batch and return no proposal action or summary on the conflicting turn')
    .toMatch(language === 'ja'
      ? /案を一件も作らず[^。]*`summary`[^。]*`proposalAction`[^。]*null/u
      : /create no proposals[^.]*return null for both `summary` and `proposalAction`/iu);
});

it.each(['ja', 'en'] as const)('gives the Director %s guidance on proposal content and pending investigation results', (language) => {
  writeFileSync(join(directory, 'config.yaml'), `provider: mock\nlanguage: ${language}\n`);
  invalidateGlobalConfigCache(); invalidateAllResolvedConfigCache();
  const { systemPrompt } = createDirectorConversationPlan(directory, {});

  expect.soft(systemPrompt, 'record observable promises in acceptance criteria and Gherkin').toMatch(language === 'ja'
    ? /(?:受け入れ条件|acceptanceCriteria)[^\n。]*Gherkin[^\n。]*外から(?:確かめ|確認でき|観測でき)/u
    : /(?:acceptance criteria|acceptanceCriteria)[^\n.]*(?:Gherkin)[^\n.]*(?:observable|outside)|(?:observable|outside)[^\n.]*(?:acceptance criteria|acceptanceCriteria)[^\n.]*Gherkin/iu);
  expect.soft(systemPrompt, 'record tentative implementation details only as sourced background').toMatch(language === 'ja'
    ? /(?=[^\n。]*背景)(?=[^\n。]*見立て)(?=[^\n。]*出所)[^\n。]+/u
    : /(?=[^\n.]*background)(?=[^\n.]*(?:tentative|assumption|finding|assessment))(?=[^\n.]*(?:source|provenance))[^\n.]+/iu);
  expect.soft(systemPrompt, 'keep prescribed commands and steps as constraints').toMatch(language === 'ja'
    ? /人が指定[^\n。]*(?:手順|順序)[^\n。]*コマンド[^\n。]*(?:制約|constraints)/u
    : /(?:human|person)[^\n.]*(?:specified|requires?)[^\n.]*commands?[^\n.]*constraints|constraints[^\n.]*(?:human|person)[^\n.]*(?:specified|requires?)[^\n.]*commands?/iu);
  expect.soft(systemPrompt, 'describe cross-repository checks as whole-outcome criteria').toMatch(language === 'ja'
    ? /リポジトリ[^\n。]*(?:また|通し)[^\n。]*(?:全体)[^\n。]*条件/u
    : /(?:across|multiple)[^\n.]*repositories[^\n.]*(?:whole|overall|entire)[^\n.]*outcome/iu);
  expect.soft(systemPrompt, 'wait for the Manager result before creating a proposal on a later human turn').toMatch(language === 'ja'
    ? /(?:結果が届|結果を受け取)[^\n。]*(?:次|その後)[^\n。]*(?:ターン|依頼)[^\n。]*案/u
    : /(?:after|once)[^\n.]*(?:result|repl(?:y|ies)|responds)[^\n.]*(?:later|next|subsequent)[^\n.]*(?:human|person)[^\n.]*(?:turn|request)/iu);
});

it('uses global assistant settings and runtime profiles and rejects providers without strict tool support', () => {
  const project = join(directory, 'launching-repository', '.takt');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'config.yaml'), 'provider: codex\nmodel: project-model\n');
  expect(createDirectorConversationPlan(directory, { model: 'cli-model' }).ctx).toMatchObject({ providerType: 'mock', model: 'cli-model' });
  writeFileSync(join(directory, 'config.yaml'), 'provider: mock\nmodel: global-default\ntakt_providers:\n  assistant:\n    provider: mock\n    model: global-assistant\n');
  invalidateGlobalConfigCache(); invalidateAllResolvedConfigCache();
  expect(createDirectorConversationPlan(directory, {}).ctx).toMatchObject({ providerType: 'mock', model: 'global-assistant' });
  writeFileSync(join(directory, 'config.yaml'), 'language: en\n');
  writeFileSync(join(directory, 'runtime.yaml'), [
    'version: 1', 'provider:', '  profiles:', '    chosen:', '      provider: mock', '      model: runtime-model',
    '  defaults:', '    profile: chosen', '  targets:', '    internal_agents:', '      assistant:', '        profile: chosen',
  ].join('\n'));
  invalidateGlobalConfigCache(); invalidateAllResolvedConfigCache();
  expect(createDirectorConversationPlan(directory, {}).ctx).toMatchObject({ providerType: 'mock', model: 'runtime-model' });
  expect(createDirectorConversationPlan(directory, { model: 'override' }).ctx.model).toBe('override');
  expect(() => createDirectorConversationPlan(directory, { provider: 'codex' })).toThrow();
});

it.each(['legacy', 'runtime'] as const)('disables director skills after resolving %s options without changing other settings', async (source) => {
  const configured = { network_access: false, variant: 'high', guards: { profile: 'minimal' }, skills: { enabled: true } };
  writeFileSync(join(directory, 'config.yaml'), JSON.stringify({ language: 'en',
    ...(source === 'legacy' ? { provider: 'opencode', model: 'probe/probe', provider_options: { opencode: configured } } : {}) }));
  if (source === 'runtime') {
    writeFileSync(join(directory, 'runtime.yaml'), JSON.stringify({ version: 1, provider: {
      profiles: { chosen: { provider: 'opencode', model: 'probe/probe', options: configured } },
      defaults: { profile: 'chosen' }, targets: { internal_agents: { assistant: { profile: 'chosen' } } },
    } }));
  }
  invalidateGlobalConfigCache(); invalidateAllResolvedConfigCache();
  const original = source === 'legacy' ? resolveNonWorkflowProviderOptions(directory, undefined, undefined, 'opencode')
    : resolveAssistantProviderModel(directory, {}).providerOptions;
  const preflight = vi.fn<NonNullable<Provider['preflight']>>(async () => {});
  const call = vi.fn<ProviderAgent['call']>(async () => ({ persona: 'director', status: 'done', content: 'reply', timestamp: new Date() }));
  vi.spyOn(providers, 'getProvider').mockReturnValue(makeProvider({ supportsStrictToolAllowlist: true,
    supportedMcpTransports: new Set(['http']), preflight, setup: () => ({ call }) }));
  const plan = createDirectorConversationPlan(directory, {});
  const expected = { opencode: { networkAccess: false, variant: 'high', guards: { profile: 'minimal' }, skills: { enabled: false } } };
  expect(plan.ctx).toMatchObject({ providerType: 'opencode', model: 'probe/probe', providerOptions: expected });
  const runtime = createDaemonConversationRuntime(directory, actions);
  cleanups.push(runtime.close);
  const prepared = await runtime.resolve({ kind: 'daemon', repositoryDirectories: [] }, signal());
  await prepared.executor.execute({ prompt: 'task', sessionId: undefined, assignment: undefined, abortSignal: signal() });
  for (const options of [preflight.mock.calls[0]![0], call.mock.calls[0]![1]]) {
    expect(options).toMatchObject({ providerOptions: expected, permissionMode: 'readonly', strictToolAllowlist: DIRECTOR_TOOL_ALLOWLIST });
  }
  expect(original?.opencode?.skills?.enabled).toBe(true);
  expect(source === 'legacy' ? resolveNonWorkflowProviderOptions(directory, undefined, undefined, 'opencode')
    : resolveAssistantProviderModel(directory, {}).providerOptions).toEqual(original);
});

it.each([
  { source: 'legacy', enabled: undefined }, { source: 'legacy', enabled: false },
  { source: 'runtime', enabled: undefined }, { source: 'runtime', enabled: false },
])('explicitly disables director skills for $source with enabled=$enabled', ({ source, enabled }) => {
  writeFileSync(join(directory, 'config.yaml'), JSON.stringify(source === 'legacy'
    ? { provider: 'opencode', model: 'probe/probe',
      ...(enabled === undefined ? {} : { provider_options: { opencode: { skills: { enabled } } } }) }
    : { language: 'en' }));
  if (source === 'runtime') {
    writeFileSync(join(directory, 'runtime.yaml'), JSON.stringify({ version: 1, provider: {
      profiles: { chosen: { provider: 'opencode', model: 'probe/probe',
        ...(enabled === undefined ? {} : { options: { skills: { enabled } } }) } },
      defaults: { profile: 'chosen' }, targets: { internal_agents: { assistant: { profile: 'chosen' } } },
    } }));
  }
  invalidateGlobalConfigCache(); invalidateAllResolvedConfigCache();
  expect(createDirectorConversationPlan(directory, {}).ctx.providerOptions).toMatchObject({ opencode: { skills: { enabled: false } } });
});

it('preserves skill settings for a non-OpenCode director provider', () => {
  writeFileSync(join(directory, 'config.yaml'), JSON.stringify({ provider: 'claude-sdk', model: 'sonnet',
    provider_options: { claude: { skills: { enabled: true } } } }));
  invalidateGlobalConfigCache(); invalidateAllResolvedConfigCache();
  expect(createDirectorConversationPlan(directory, {}).ctx).toMatchObject({ providerType: 'claude-sdk', model: 'sonnet',
    providerOptions: { claude: { skills: { enabled: true } } } });
});

it('roundtrips director Slack configuration and traces both keys to the global file', () => {
  const configPath = join(directory, 'config.yaml');
  const slack = { channel_id: 'C0DIR', allowed_user_ids: ['U0AAA'] };
  writeFileSync(configPath, JSON.stringify({ provider: 'mock', language: 'en', director: { slack },
    manager: { auto_run: false } }));
  invalidateGlobalConfigCache();
  const loaded = loadGlobalConfig();
  expect(loaded).toMatchObject({ director: { slack: { channelId: 'C0DIR', allowedUserIds: ['U0AAA'] } } });
  saveGlobalConfig(loaded);
  expect(parseYaml(readFileSync(configPath, 'utf8'))).toMatchObject({ director: { slack },
    manager: { auto_run: false } });
  invalidateGlobalConfigCache();
  expect(loadGlobalConfig()).toEqual(loaded);
  const traced = loadGlobalConfigTrace(configPath, (value) => value, []);
  expect(traced.rawConfig).toMatchObject({ director: { slack } });
  for (const key of ['director.slack.channel_id', 'director.slack.allowed_user_ids']) {
    expect(traced.trace.getOrigin(key), key).toBe('global');
  }
});
