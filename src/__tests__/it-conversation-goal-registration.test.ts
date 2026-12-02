import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { registerReservedGoal } from '../infra/goals/service.js';
import { readManagerEvents, saveManagerEvent } from '../infra/goals/events.js';
import { goalRecord, goalInput } from './helpers/goal-fixtures.js';
import { GoalStore } from '../infra/goals/store.js';
import { conversationId } from '../infra/conversations/identity.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { conversationDaemon } from './helpers/conversation-daemon.js';
import { createTuiConversationPort } from '../features/manager/tuiConversationPort.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { DirectorManagerStateStore } from '../infra/director/managerState.js';
import type { ConversationCommand } from '../features/manager/conversationPort.js';
import { createConversationRuntime, type ConversationRuntime, type PreparedConversationRuntime } from '../features/manager/conversationRuntime.js';
import type { AcceptedEvent } from '../core/daemon/events.js';
import { MockProvider } from '../infra/providers/mock.js';
import type { ProviderAgent } from '../infra/providers/types.js';
import { TAKT_MANAGER_MCP_SERVER_NAME } from '../features/manager/managerMcp.js';
import { DIRECTOR_REGISTRATION_TOOL } from '../features/mcp/directorGoalRegistration.js';
import * as directorRegistration from '../features/manager/directorGoalRegistration.js';
import { firstTextContent } from './helpers/mcp-content.js';

let repository: string;
function git(...args: string[]) { return execFileSync('git', args, { cwd: repository, encoding: 'utf8', stdio: 'pipe' }).trim(); }
function request() { return { cwd: repository, ...goalInput(), id: goalRecord().id, startBranch: 'main', integrationBranch: 'main' }; }
function savedPath() { return join(repository, '.takt', 'goals', goalRecord().id, 'goal.json'); }
beforeEach(() => {
  repository = join(getGlobalConfigDir(), 'repository'); mkdirSync(repository);
  git('init', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
});
afterEach(() => vi.restoreAllMocks());

it('reuses the exact reserved goal without another branch, goal or registration event', async () => {
  const created = await registerReservedGoal(request());
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const events = readManagerEvents(repository);
  const bytes = readFileSync(savedPath());
  expect(await registerReservedGoal(request())).toEqual(created);
  expect(readFileSync(savedPath())).toEqual(bytes);
  expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(refs);
  expect(readManagerEvents(repository)).toEqual(events);
  expect(events.filter(({ event }) => event.kind === 'registered' && event.goalId === created.id)).toHaveLength(1);
  expect(readdirSync(join(repository, '.takt', 'goals'))).toEqual([created.id]);
});

it('reports a conflicting existing goal without overwriting it or issuing another event', async () => {
  await registerReservedGoal(request());
  const bytes = readFileSync(savedPath()); const events = readManagerEvents(repository);
  await expect(registerReservedGoal({ ...request(), objective: 'Different proposal' })).rejects.toMatchObject({ code: 'registration_recovery' });
  expect(readFileSync(savedPath())).toEqual(bytes); expect(readManagerEvents(repository)).toEqual(events);
});

it('reports a branch left before goal persistence without creating another timestamped branch', async () => {
  git('branch', `takt/20261024T0000-goal-${goalRecord().id.slice(0, 8)}`);
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  await expect(registerReservedGoal(request())).rejects.toMatchObject({ code: 'registration_recovery' });
  expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(refs);
  expect(readManagerEvents(repository)).toEqual([]);
});

it('preserves an existing goal with ambiguous event delivery until its registration can be reconciled', async () => {
  const goal = goalRecord(); const path = savedPath(); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(goal));
  const bytes = readFileSync(path);
  await expect(registerReservedGoal(request())).rejects.toMatchObject({ code: 'registration_recovery' });
  expect(readFileSync(path)).toEqual(bytes); expect(readManagerEvents(repository)).toEqual([]);
  saveManagerEvent(repository, { kind: 'registered', goalId: goal.id });
  const events = readManagerEvents(repository);
  expect(await registerReservedGoal(request())).toEqual(goal);
  expect(readManagerEvents(repository)).toEqual(events); expect(readFileSync(path)).toEqual(bytes);
});

it('does not treat a corrupt saved goal as absence or start any new Git side effects', async () => {
  const path = savedPath(); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, '{broken');
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  await expect(registerReservedGoal(request())).rejects.toThrow();
  expect(readFileSync(path, 'utf8')).toBe('{broken');
  expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(refs);
  expect(readManagerEvents(repository)).toEqual([]);
});

it('persists the approved director proposal reference and director question route in the registered goal', async () => {
  const directorProposal = { conversationId: conversationId({ kind: 'daemon' }), revision: 4 };
  const input = { ...request(), creationOrigin: 'director' as const, directorProposal };
  await registerReservedGoal(input);

  expect(new GoalStore(repository).getSync(input.id)).toMatchObject({ ...goalInput(),
    creationOrigin: 'director', questionRoute: 'director', directorProposal });
  expect(JSON.parse(readFileSync(savedPath(), 'utf8'))).toMatchObject({ directorProposal });
  const bytes = readFileSync(savedPath());
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const events = readManagerEvents(repository);
  expect(await registerReservedGoal(input)).toEqual(new GoalStore(repository).getSync(input.id));
  expect(readFileSync(savedPath())).toEqual(bytes);
  expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(refs);
  expect(readManagerEvents(repository)).toEqual(events);
});

it('rejects a different approved director revision when reusing a reserved goal', async () => {
  const directorProposal = { conversationId: conversationId({ kind: 'daemon' }), revision: 4 };
  const input = { ...request(), creationOrigin: 'director' as const, directorProposal };
  await registerReservedGoal(input);
  const before = readFileSync(savedPath());
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const events = readManagerEvents(repository);
  const changed = { ...input, directorProposal: { ...directorProposal, revision: 5 } };
  await expect(registerReservedGoal(changed)).rejects.toThrow();
  expect(readFileSync(savedPath())).toEqual(before);
  expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(refs);
  expect(readManagerEvents(repository)).toEqual(events);
});

async function directorRegistrationFixture(registrationContext?: 'forward' | 'omit') {
  const directory = getGlobalConfigDir();
  const toolResults: Array<Awaited<ReturnType<Client['callTool']>>> = [];
  const providerCall = vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    const config = options.mcpServers?.[TAKT_MANAGER_MCP_SERVER_NAME];
    if (config?.type !== 'http') throw new Error('Expected the manager runtime HTTP MCP configuration');
    const client = new Client({ name: 'approved-proposal-provider', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: DIRECTOR_REGISTRATION_TOOL, arguments: { decision: { kind: 'goal' } } });
      toolResults.push(result);
      await transport.terminateSession();
      return { persona: 'manager', status: 'done', timestamp: new Date(),
        content: JSON.stringify({ message: 'Registration decision processed', summary: null }) };
    } finally {
      try { await client.close(); } finally { await transport.close(); }
    }
  });
  if (registrationContext !== undefined) {
    const config = 'provider: mock\nlanguage: en\nmanager:\n  auto_run: false\n';
    writeFileSync(join(directory, 'config.yaml'), config);
    mkdirSync(join(repository, '.takt'), { recursive: true });
    writeFileSync(join(repository, '.takt', 'config.yaml'), config);
    vi.spyOn(MockProvider.prototype, 'setup').mockReturnValue({ call: providerCall });
  }
  const managerRuntime = registrationContext === undefined ? undefined : createConversationRuntime(directory);
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
  const summary = { ...goalInput(), acceptanceCriteria: ['公開記事を一覧できる', '非公開記事は表示されない'],
    constraints: ['既存の公開 API を維持する'], specifications: { gherkin: 'Feature: 記事一覧\n  Scenario: 公開記事だけを表示する\n    Then 非公開記事は表示されない' },
    managerId, repositoryDirectory: repository, startBranch: 'main', integrationBranch: 'main' };
  const directorExecute = vi.fn<PreparedConversationRuntime['executor']['execute']>(async (input) => ({ message: input.eventTurn ? '' : '登録案',
    summary: input.eventTurn ? null : summary, sessionId: undefined, assignment: undefined }));
  const managerExecute = vi.fn<PreparedConversationRuntime['executor']['execute']>(async () => ({ message: '作業を開始します', summary: null, sessionId: undefined, assignment: undefined }));
  const runtime: ConversationRuntime = { close: async () => { await managerRuntime?.close(); },
    async resolve(assignment, signal, overrides) {
      if (assignment.kind !== 'daemon' && managerRuntime !== undefined) {
        const prepared = await managerRuntime.resolve(assignment, signal, overrides);
        managerExecute.mockImplementation(async (input) => {
          const forwarded = { ...input };
          if (registrationContext === 'omit') delete forwarded.directorRegistration;
          return prepared.executor.execute(forwarded);
        });
        return { ...prepared, executor: { execute: managerExecute } };
      }
      return { provider: 'mock', model: null, contextKey: 'test', language: 'en',
      executor: { execute: assignment.kind === 'daemon' ? directorExecute : managerExecute } }; } };
  let daemon = await conversationDaemon(directory, runtime);
  const delivery = { deliver: vi.fn(async () => ({ kind: 'delivered' as const })) };
  const selected = await createTuiConversationPort(directory, delivery).resolve({ kind: 'daemon' });
  let opened = await daemon.input.open(selected, delivery);
  opened.read.cancel();
  let requestNumber = 0;
  const submit = (command: ConversationCommand) => daemon.input.submit({ attachmentId: opened.attachmentId,
    requestId: `request-${++requestNumber}`, speaker: selected.speaker, command });
  return { directory, managerId, summary, managerExecute, directorExecute, providerCall, toolResults, submit,
    daemon: () => daemon,
    async restart() {
      await daemon.close();
      daemon = await conversationDaemon(directory, runtime);
      opened = await daemon.input.open(selected, delivery);
      opened.read.cancel();
      await daemon.settled();
    },
    close: () => daemon.close(),
    async propose() {
      expect(await submit({ kind: 'message', text: 'ブログに記事一覧を足して' })).toMatchObject({ kind: 'accepted' });
      await daemon.settled();
      const proposed = await daemon.store.read(selected.conversationId);
      expect(proposed?.state.pending).toMatchObject({ managerId, repositoryDirectory: repository });
      expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
      expect(managerExecute).not.toHaveBeenCalled();
      if (proposed?.state.pending == null) throw new Error('Expected a saved director proposal');
      return proposed.state.pending;
    },
  };
}

async function savedDirectorProposal(directory: string, managerId: string) {
  const events = new FileEventStore(directory);
  const signal = new AbortController().signal;
  const history = await events.readDirectorDelegations(0, 10, managerId, signal);
  expect(history.totalCount).toBe(1);
  const entry = history.entries[0]!;
  const event = await events.readDirectorDelegationEvent(entry.operationId, signal);
  expect(event).toMatchObject({ conversationId: managerId, source: 'director',
    event: { kind: 'director_message', directorConversationId: conversationId({ kind: 'daemon' }) } });
  if (event === undefined) throw new Error('Expected a durably handed-off director proposal');
  return { event, entry };
}

function expectApprovedContent(event: AcceptedEvent, summary: Awaited<ReturnType<typeof directorRegistrationFixture>>['summary']) {
  const serialized = JSON.stringify(event.event);
  for (const value of [summary.objective, ...summary.acceptanceCriteria, ...summary.constraints, ...summary.outOfScope,
    summary.specifications.gherkin]) {
    expect(serialized).toContain(JSON.stringify(value));
  }
}

it('TUI approval durably hands the unchanged proposal to the selected manager without creating a goal', async () => {
  const f = await directorRegistrationFixture();
  try {
    const { revision } = await f.propose();
    expect(await f.submit({ kind: 'approve_summary', revision, conversationId: conversationId({ kind: 'daemon' }) })).toMatchObject({ kind: 'accepted' });
    await f.daemon().settled();
    const { event } = await savedDirectorProposal(f.directory, f.managerId);
    expectApprovedContent(event, f.summary);
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
    expect(readManagerEvents(repository)).toEqual([]);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    expect(f.managerExecute.mock.calls[0]![0].assignment).toEqual({ kind: 'repository', repositoryDirectory: repository });
    const prompt = f.managerExecute.mock.calls[0]![0].prompt;
    for (const value of [f.summary.objective, ...f.summary.acceptanceCriteria, ...f.summary.constraints, ...f.summary.outOfScope]) {
      expect(prompt).toContain(value);
    }
  } finally { await f.close(); }
});

it.each(['forward', 'omit'] as const)(
  'registers an approved proposal through the real manager runtime only with its event context (context=%s)', async (context) => {
    const register = vi.spyOn(directorRegistration, 'registerDirectorGoal');
    const f = await directorRegistrationFixture(context);
    try {
      const pending = await f.propose();
      expect(f.providerCall).not.toHaveBeenCalled();
      await f.submit({ kind: 'approve_summary', revision: pending.revision, conversationId: conversationId({ kind: 'daemon' }) });
      await f.daemon().settled();
      const { event } = await savedDirectorProposal(f.directory, f.managerId);
      if (event.event.kind !== 'director_message' || event.event.registration === undefined) throw new Error('Expected the approved manager event');
      expect(event.event.registration).toEqual({ directorConversationId: conversationId({ kind: 'daemon' }), ...pending });
      expect(f.managerExecute.mock.calls[0]![0].directorRegistration).toEqual({
        operationId: event.operationId, proposal: event.event.registration,
      });
      expect(f.providerCall).toHaveBeenCalledOnce();
      expect(register).toHaveBeenCalledExactlyOnceWith(f.directory,
        { kind: 'repository', repositoryDirectory: repository, repositoryDirectories: [repository] },
        context === 'forward' ? { operationId: event.operationId, proposal: event.event.registration } : undefined,
        { kind: 'goal' }, expect.any(AbortSignal));
      expect(f.toolResults).toHaveLength(1);
      const progress = await f.daemon().events.readDirectorRegistration(event.operationId, new AbortController().signal);
      const goals = (await new GoalStore(repository).list()).goals;
      const notices = [];
      for await (const notice of new DaemonNotifications(f.directory).iterate()) notices.push(notice);
      if (context === 'forward') {
        expect(f.toolResults[0]!.isError).not.toBe(true);
        expect(progress).toMatchObject({ state: 'completed', decision: { kind: 'goal' } });
        expect(goals).toHaveLength(1);
        const goal = goals[0]!;
        expect(goal).toMatchObject({ ...pending.summary, creationOrigin: 'director', questionRoute: 'director',
          directorProposal: { conversationId: event.event.directorConversationId, revision: pending.revision } });
        expect(progress!.createdGoalIds).toEqual([goal.id]);
        expect(JSON.parse(firstTextContent(f.toolResults[0]!.content))).toEqual(progress);
        expect(notices).toContainEqual(expect.objectContaining({ id: `director-registration-${event.operationId}`,
          message: expect.stringContaining(goal.id) }));
      } else {
        expect(f.toolResults[0]!.isError).toBe(true);
        expect(goals).toEqual([]);
        expect(readManagerEvents(repository)).toEqual([]);
        expect(progress).toMatchObject({ state: 'failed', createdGoalIds: [] });
      }
    } finally { await f.close(); }
  },
);

it('retains the same handed-off proposal across duplicate approval and daemon restart without replaying the manager turn', async () => {
  const f = await directorRegistrationFixture();
  try {
    const { revision } = await f.propose();
    const command: ConversationCommand = { kind: 'approve_summary', revision, conversationId: conversationId({ kind: 'daemon' }) };
    expect(await f.submit(command)).toMatchObject({ kind: 'accepted' });
    await f.daemon().settled();
    const saved = await savedDirectorProposal(f.directory, f.managerId);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    await f.submit(command);
    await f.daemon().settled();
    await f.restart();
    await f.submit(command);
    await f.daemon().settled();
    expect((await savedDirectorProposal(f.directory, f.managerId)).event).toEqual(saved.event);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    expectApprovedContent(saved.event, f.summary);
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
    expect(readManagerEvents(repository)).toEqual([]);
  } finally { await f.close(); }
});

it('retains the approved proposal and notifies a manager turn failure without retrying after restart', async () => {
  const f = await directorRegistrationFixture();
  f.managerExecute.mockRejectedValueOnce(new Error('registration unavailable'));
  try {
    const { revision } = await f.propose();
    await f.submit({ kind: 'approve_summary', revision, conversationId: conversationId({ kind: 'daemon' }) });
    await f.daemon().settled();
    const saved = await savedDirectorProposal(f.directory, f.managerId);
    expectApprovedContent(saved.event, f.summary);
    expect(saved.entry).toMatchObject({ state: 'settled' });
    expect(f.managerExecute).toHaveBeenCalledOnce();
    const notices = [];
    for await (const notice of new DaemonNotifications(f.directory).iterate()) notices.push(notice);
    expect(notices).toContainEqual(expect.objectContaining({ message: expect.stringContaining('registration unavailable') }));
    await f.restart();
    expect((await savedDirectorProposal(f.directory, f.managerId)).event).toEqual(saved.event);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
  } finally { await f.close(); }
});

it('does not replay a started registration turn after daemon shutdown and restart', async () => {
  const f = await directorRegistrationFixture();
  f.managerExecute.mockImplementationOnce(async ({ abortSignal }) => {
    if (abortSignal === undefined) throw new Error('Expected a cancellable manager turn');
    return new Promise((_resolve, reject) => {
      abortSignal.addEventListener('abort', () => reject(new Error('registration interrupted')), { once: true });
    });
  });
  try {
    const { revision } = await f.propose();
    await f.submit({ kind: 'approve_summary', revision, conversationId: conversationId({ kind: 'daemon' }) });
    await f.daemon().executing(2);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    const saved = await savedDirectorProposal(f.directory, f.managerId);
    expect(saved.entry.state).toBe('running');
    expectApprovedContent(saved.event, f.summary);
    await f.restart();
    expect((await savedDirectorProposal(f.directory, f.managerId)).event).toEqual(saved.event);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
    expect(readManagerEvents(repository)).toEqual([]);
  } finally { await f.close(); }
});

it('keeps an undeliverable proposal and reports failure without retrying when its manager was removed', async () => {
  const f = await directorRegistrationFixture();
  try {
    const pending = await f.propose();
    await new DirectorManagerStateStore(f.directory).setFired(f.managerId, true, new AbortController().signal);
    await f.submit({ kind: 'approve_summary', revision: pending.revision, conversationId: conversationId({ kind: 'daemon' }) });
    await f.daemon().settled();
    expect((await f.daemon().store.read(conversationId({ kind: 'daemon' })))?.state.pending).toEqual(pending);
    const turns = await f.daemon().events.readTurns(conversationId({ kind: 'daemon' }));
    expect(turns.at(-1)).toMatchObject({ outcome: { kind: 'completed', result: { kind: 'error' } } });
    await f.restart();
    expect((await f.daemon().store.read(conversationId({ kind: 'daemon' })))?.state.pending).toEqual(pending);
    expect(f.managerExecute).not.toHaveBeenCalled();
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
    expect(readManagerEvents(repository)).toEqual([]);
  } finally { await f.close(); }
});
