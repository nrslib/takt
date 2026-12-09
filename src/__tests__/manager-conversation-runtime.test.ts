import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConversationRuntime } from '../features/manager/conversationRuntime.js';
import { deferred } from './helpers/daemon-turn.js';
import { makeProvider } from './test-helpers.js';
import type { ManagerConversationPlan } from '../features/manager/conversationPlan.js';
import { createHash } from 'node:crypto';
import { conversationId } from '../infra/conversations/identity.js';
import type { DirectorRegistrationContext } from '../core/daemon/goalRegistration.js';

vi.mock('../infra/config/global/managerGithubAccountsSync.js', () => ({ readManagerGithubAccountsSync: vi.fn(() => ({})) }));

const doubles = vi.hoisted(() => ({ plan: vi.fn(), connect: vi.fn(), preflight: vi.fn(), dispose: vi.fn(), execute: vi.fn(), closeWorkspace: vi.fn() }));
vi.mock('../infra/opencode/server-pool.js', () => ({ closeOpenCodeWorkspaceServers: doubles.closeWorkspace }));
vi.mock('../features/manager/conversationPlan.js', () => ({ createManagerConversationPlan: doubles.plan }));
vi.mock('../features/manager/managerMcp.js', () => ({ TAKT_MANAGER_MCP_SERVER_NAME: 'takt', connectManagerMcp: doubles.connect }));
vi.mock('../features/manager/turnExecutor.js', () => ({ createManagerTurnExecutor: () => ({ execute: doubles.execute }) }));
let plan: ManagerConversationPlan;
let runtime: ReturnType<typeof createConversationRuntime>;
const assignment = { kind: 'repository' as const, repositoryDirectory: '/repository', repositoryDirectories: ['/repository'] };
const signal = new AbortController().signal;
beforeEach(() => {
  vi.resetAllMocks();
  plan = { ctx: { providerType: 'mock', model: 'model-A', lang: 'en', provider: makeProvider({ preflight: doubles.preflight }) }, strategy: { systemPrompt: 'manager-A' } };
  doubles.plan.mockImplementation(() => plan);
  doubles.connect.mockResolvedValue({ servers: {}, dispose: doubles.dispose });
  runtime = createConversationRuntime('/config');
});
afterEach(async () => { vi.restoreAllMocks(); await runtime.close().catch(() => {}); });

it('exposes the approved proposal only during its own turn on a reused runtime', async () => {
  const prepared = await runtime.resolve(assignment, signal);
  const { conversationTurn } = doubles.connect.mock.calls[0]![3] as {
    conversationTurn(): { patrol: boolean; directorRegistration?: DirectorRegistrationContext } | undefined;
  };
  const context: DirectorRegistrationContext = { operationId: 'registration', proposal: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    directorConversationId: conversationId({ kind: 'daemon' }), revision: 4, managerId: conversationId(assignment),
    repositoryDirectory: '/repository', summary: { objective: 'Approved', acceptanceCriteria: ['Works'], outOfScope: [], constraints: [] },
  } };
  const observed: Array<DirectorRegistrationContext | undefined> = [];
  doubles.execute.mockImplementation(async () => {
    observed.push(conversationTurn()?.directorRegistration);
    return { message: 'done', summary: null };
  });
  const input = { prompt: 'message', sessionId: undefined, assignment, abortSignal: signal };
  await prepared.executor.execute({ ...input, directorRegistration: context });
  expect(conversationTurn()).toBeUndefined();
  await prepared.executor.execute(input);
  expect(observed).toEqual([context, undefined]);
  expect(conversationTurn()).toBeUndefined();
});

it('reuses compatible setup while resolving the current plan for every turn', async () => {
  const first = await runtime.resolve(assignment, signal);
  expect(await runtime.resolve(assignment, signal)).toBe(first);
  expect(doubles.plan).toHaveBeenCalledTimes(2); expect(doubles.connect).toHaveBeenCalledOnce(); expect(doubles.preflight).toHaveBeenCalledOnce();
});

it('closes owned OpenCode servers on runtime replacement and shutdown', async () => {
  plan.ctx.providerType = 'opencode';
  await runtime.resolve(assignment, signal);
  plan.ctx.model = 'model-B';
  await runtime.resolve(assignment, signal);
  expect(doubles.closeWorkspace).toHaveBeenCalledExactlyOnceWith(conversationId(assignment));
  await runtime.close();
  expect(doubles.closeWorkspace.mock.calls).toEqual([[conversationId(assignment)], [conversationId(assignment)]]);
});

it('reports OpenCode server cleanup failure while still disposing MCP', async () => {
  plan.ctx.providerType = 'opencode';
  await runtime.resolve(assignment, signal);
  doubles.closeWorkspace.mockRejectedValueOnce(new Error('server did not stop'));
  await expect(runtime.close()).rejects.toBeInstanceOf(AggregateError);
  expect(doubles.dispose).toHaveBeenCalledOnce();
});

it('changes the Codex context key so a stored manager session from the prior contract is not resumed', async () => {
  plan.ctx.providerType = 'codex';
  const oldContextKey = createHash('sha256').update(JSON.stringify({
    provider: plan.ctx.providerType, model: plan.ctx.model, options: plan.ctx.providerOptions,
    mcp: plan.ctx.mcpServers, prompt: plan.strategy.systemPrompt, assignment,
    language: plan.ctx.lang, aiReviewPermissions: plan.ctx.aiReviewPermissions,
  })).digest('hex');

  const current = await runtime.resolve(assignment, signal);

  expect(current.contextKey).not.toBe(oldContextKey);
});

it('passes the current attachment provider and model overrides to plan resolution for each turn', async () => {
  const first = { provider: 'mock' as const, model: 'chosen-A' };
  const second = { provider: 'codex' as const, model: 'chosen-B' };
  await runtime.resolve(assignment, signal, first);
  expect(doubles.plan).toHaveBeenLastCalledWith('/repository', first);
  plan = { ...plan, ctx: { ...plan.ctx, providerType: 'codex', model: 'chosen-B' } };
  const resolved = await runtime.resolve(assignment, signal, second);
  expect(doubles.plan).toHaveBeenLastCalledWith('/repository', second);
  expect(resolved).toMatchObject({ provider: 'codex', model: 'chosen-B' });
  expect(doubles.dispose).toHaveBeenCalledOnce();
});

it.each(['model', 'prompt', 'mcp', 'language', 'permission'] as const)('replaces setup and invalidates its context key when %s changes', async (change) => {
  const first = await runtime.resolve(assignment, signal);
  if (change === 'model') plan.ctx.model = 'model-B';
  if (change === 'prompt') plan.strategy.systemPrompt = 'manager-B';
  if (change === 'mcp') plan.ctx.mcpServers = { extra: { command: 'node', args: ['server.js'] } };
  if (change === 'language') plan.ctx.lang = 'ja';
  if (change === 'permission') plan.ctx.aiReviewPermissions = true;
  const second = await runtime.resolve(assignment, signal);
  expect(second.contextKey).not.toBe(first.contextKey); expect(second.executor).not.toBe(first.executor);
  expect(doubles.dispose).toHaveBeenCalledOnce();
  expect(doubles.dispose.mock.invocationCallOrder[0]).toBeLessThan(doubles.connect.mock.invocationCallOrder[1]!);
});

it.each([true, false])('passes resolved AI permission review to preflight (%s)', async (aiReviewPermissions) => {
  plan.ctx.aiReviewPermissions = aiReviewPermissions;
  await runtime.resolve(assignment, signal);
  expect(doubles.preflight).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'full', aiReviewPermissions }));
});

it.each([
  { repositories: ['/first', '/second'], cwd: '/first' },
  { repositories: [], cwd: '/config/workspaces/workspace-1' },
])('uses the workspace manager cwd for configuration: %j', async ({ repositories, cwd }) => {
  await runtime.resolve({ kind: 'workspace', workspaceId: 'workspace-1', name: 'workspace', repositoryDirectories: repositories }, signal);
  expect(doubles.plan).toHaveBeenCalledWith(cwd, { repositoryDirectories: repositories });
});

it('disposes MCP after failed preflight and permits another preparation', async () => {
  doubles.preflight.mockRejectedValueOnce(new Error('preflight failed'));
  await expect(runtime.resolve(assignment, signal)).rejects.toThrow('preflight failed');
  expect(doubles.dispose).toHaveBeenCalledOnce();
  await runtime.resolve(assignment, signal); expect(doubles.connect).toHaveBeenCalledTimes(2);
});

it('waits for MCP disposal during close and reports its failure', async () => {
  await runtime.resolve(assignment, signal);
  doubles.dispose.mockRejectedValueOnce(new Error('cleanup failed'));
  await expect(runtime.close()).rejects.toBeInstanceOf(AggregateError);
  expect(doubles.dispose).toHaveBeenCalledOnce();
});

it.each([false, true])('keeps the tool scope and patrol metadata active only during the current non-aborted turn (patrol: %s)', async (patrol) => {
  const prepared = await runtime.resolve(assignment, signal);
  const { turnScope, conversationTurn } = doubles.connect.mock.calls[0]![3] as {
    turnScope: import('../features/daemonTurn/toolScope.js').TurnToolScope;
    conversationTurn(): { patrol: boolean } | undefined;
  };
  expect(conversationTurn()).toBeUndefined();
  await expect(turnScope.run(async () => 'outside')).rejects.toThrow('No active tool turn');
  const controller = new AbortController(); const gate = deferred<void>(); const started = deferred<void>();
  doubles.execute.mockImplementation(async () => { started.resolve(); await gate.promise; return { message: 'done', summary: null }; });
  const execution = prepared.executor.execute({ prompt: 'message',
    sessionId: 'session', assignment: { kind: 'repository', repositoryDirectory: '/repository' }, abortSignal: controller.signal, patrol });
  await started.promise;
  await expect(turnScope.run(async () => 'inside')).resolves.toBe('inside');
  expect(conversationTurn()).toEqual({ patrol });
  controller.abort();
  expect(conversationTurn()).toBeUndefined();
  await expect(turnScope.run(async () => 'outside')).rejects.toThrow();
  gate.resolve(); await execution;
  expect(conversationTurn()).toBeUndefined();
  await expect(turnScope.run(async () => 'outside')).rejects.toThrow();
});

it('routes MCP requests to the current turn and releases the request route when the turn ends', async () => {
  const prepared = await runtime.resolve(assignment, signal);
  const { requestDaemon } = doubles.connect.mock.calls[0]![3] as {
    requestDaemon: NonNullable<import('../features/manager/turnExecutor.js').ManagerTurnInput['requestDaemon']>;
  };
  const request = { kind: 'wait_command' as const, command: 'gh run watch 1 --exit-status',
    description: 'CI', cwd: '/repository', timeoutSeconds: 3600 };
  expect(() => requestDaemon(request)).toThrow();
  const first = vi.fn().mockResolvedValue({ kind: 'wait_command_registered', id: 'first' });
  const second = vi.fn().mockResolvedValue({ kind: 'wait_command_registered', id: 'second' });
  doubles.execute.mockImplementation(async () => {
    await requestDaemon(request);
    return { message: 'registered', summary: null };
  });
  for (const route of [first, second]) {
    await prepared.executor.execute({ prompt: 'wait', sessionId: undefined, assignment: undefined,
      abortSignal: signal, requestDaemon: route });
    expect(route).toHaveBeenCalledExactlyOnceWith(request);
    expect(() => requestDaemon(request)).toThrow();
  }
});
