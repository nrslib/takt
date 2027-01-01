import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createTaktMcpServer } from '../features/mcp/server.js';
import { DIRECTOR_REGISTRATION_TOOL } from '../features/mcp/directorGoalRegistration.js';
import { TurnToolScope } from '../features/daemonTurn/toolScope.js';
import { DaemonConversations } from '../features/daemon/conversationState.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { installDaemonErrorLog } from '../infra/daemon/diagnostics.js';
import * as daemonFiles from '../infra/daemon/privateFile.js';
import * as privateFiles from '../shared/utils/private-file.js';
import { createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { GoalStore } from '../infra/goals/store.js';
import { EpicStore } from '../infra/epics/store.js';
import { StandaloneInquiryStore } from '../infra/goals/standalone-inquiries.js';
import * as goalService from '../infra/goals/service.js';
import * as epicService from '../infra/epics/service.js';
import * as notifications from '../features/manager/notifications.js';
import * as autoRun from '../features/manager/autoRun.js';
import { conversationId } from '../infra/conversations/identity.js';
import { withManagerLifecycleLock } from '../infra/conversations/managerLifecycleLock.js';
import { conversationRecord } from './helpers/conversation-fixtures.js';
import { firstTextContent } from './helpers/mcp-content.js';
import type { AcceptedEvent } from '../core/daemon/events.js';
import type { DirectorRegistrationContext, DirectorRegistrationDecision } from '../core/daemon/goalRegistration.js';
import type { PortOutput } from '../features/manager/conversationPort.js';
import { deferred } from './helpers/controlledDaemon.js';
import { GitHubProvider } from '../infra/github/GitHubProvider.js';
import * as managerGithubAccount from '../features/manager/githubAccount.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function fixture({ createIssue = false, distinctEpicRepositories = false }:
  { createIssue?: boolean; distinctEpicRepositories?: boolean } = {}) {
  const directory = getGlobalConfigDir();
  writeFileSync(join(directory, 'config.yaml'), 'provider: mock\nlanguage: en\nmanager:\n  auto_run: false\n');
  const repositoryNames = distinctEpicRepositories ? ['source', 'app', 'api'] : ['app', 'api'];
  const repositories = repositoryNames.map((name) => {
    const cwd = join(directory, name);
    mkdirSync(join(cwd, '.takt'), { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture'], { cwd, stdio: 'pipe' });
    writeFileSync(join(cwd, '.takt', 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
    return cwd;
  });
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'Delivery', repositoryDirectories: repositories });
  const owner = { kind: 'workspace' as const, workspaceId: workspace.id };
  const managerId = conversationId(owner);
  const store = new ConversationStateStore(directory);
  await store.create({ ...conversationRecord(repositories[0]!), id: managerId, assignment: owner, revision: 0, proposals: [] });
  const context: DirectorRegistrationContext = { operationId: randomUUID(), proposal: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    directorConversationId: conversationId({ kind: 'daemon' }), revision: 4, managerId, repositoryDirectory: repositories[0]!,
    ...(createIssue ? { createIssue: true as const } : {}),
    summary: { title: '記事の一覧と取得', objective: '記事一覧と取得 API', acceptanceCriteria: ['記事一覧を表示できる', 'API から記事を取得できる'],
      compatibility: '既存 API を維持する', constraints: [], outOfScope: ['記事編集'],
      specifications: { gherkin: 'Feature: 記事一覧\n  Scenario: 一覧を取得する\n    Then 公開記事だけを返す' },
      startBranch: 'main', integrationBranch: 'main' },
  } };
  const event: AcceptedEvent = { eventId: 'approved-' + randomUUID(), requestId: 'request-' + randomUUID(),
    operationId: context.operationId, acceptedSequence: 1, lane: 'other', source: 'director',
    conversationId: managerId, occurredAt: new Date().toISOString(), event: { kind: 'director_message',
      directorConversationId: context.proposal.directorConversationId, text: 'Human-approved proposal', origin: 'human',
      repositoryDirectory: repositories[0]!, registration: context.proposal } };
  const events = new FileEventStore(directory);
  await events.accept(event);
  const turn = { conversationId: managerId, operationId: context.operationId, generation: 1 };
  await events.markStarted(event.eventId, turn);
  const scope = new TurnToolScope();
  let active: DirectorRegistrationContext | undefined;
  async function connect() {
    const server = createTaktMcpServer({}, { toolSet: 'manager', allowedProjectRoot: repositories[0]!, managerAssignment: owner,
      turnScope: scope, conversationTurn: () => scope.operationId === undefined ? undefined
        : { patrol: false, ...(active === undefined ? {} : { directorRegistration: active }) } });
    const client = new Client({ name: 'director-registration-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    return { client, server };
  }
  let connection = await connect();
  cleanups.push(async () => { await scope.end(); await connection.client.close(); await connection.server.close(); });
  const outputs: PortOutput[] = [];
  async function toolTurn<T>(action: (client: Client) => Promise<T>, approved = true): Promise<T> {
    active = approved ? context : undefined;
    scope.begin(new AbortController().signal, approved ? context.operationId : randomUUID());
    try { return await action(connection.client); }
    finally { await scope.end(); active = undefined; }
  }
  return { directory, repositories, workspace, owner, context, events, event, toolTurn,
    async restartManager() {
      await scope.end();
      await connection.client.close();
      await connection.server.close();
      connection = await connect();
    },
    async register(decision: DirectorRegistrationDecision, approved = true) {
      return toolTurn((client) => client.callTool({ name: DIRECTOR_REGISTRATION_TOOL, arguments: { decision } }), approved);
    },
    async settle() {
      const result = { ...turn, event, outcome: { kind: 'completed' as const, result: { kind: 'notice' as const, message: '' } } };
      await events.saveResult(event.eventId, result);
      const conversations = new DaemonConversations(store, new DaemonRouting(directory), new DaemonNotifications(directory),
        async (_id, output) => { outputs.push(output); }, (error) => { throw error; }, events);
      await conversations.apply(result);
      await conversations.close();
      await events.markSettled(event.eventId, result);
      return outputs;
    },
    progress: () => new FileEventStore(directory).readDirectorRegistration(context.operationId, new AbortController().signal),
    epicDecision: { kind: 'epic' as const, members: (distinctEpicRepositories ? repositories.slice(1) : repositories).map((repositoryDirectory, index) => ({
      repositoryDirectory, acceptanceCriteriaIndices: [index],
    })) },
  };
}

it('manager registers one goal with the approved content and director provenance', async () => {
  const f = await fixture();
  const result = await f.register({ kind: 'goal' });
  expect(result.isError, firstTextContent(result.content)).not.toBe(true);
  const progress = await f.progress();
  expect(progress).toMatchObject({ state: 'completed', decision: { kind: 'goal' } });
  expect(progress!.createdGoalIds).toHaveLength(1);
  const goal = await new GoalStore(f.repositories[0]!).get(progress!.createdGoalIds[0]!);
  expect(goal).toMatchObject({ ...f.context.proposal.summary, creationOrigin: 'director', questionRoute: 'director',
    directorProposal: { conversationId: f.context.proposal.directorConversationId, revision: 4 } });
  const outputs = await f.settle();
  expect(outputs).toContainEqual(expect.objectContaining({ kind: 'notice', message: expect.stringContaining(goal.id) }));
  expect(await new FileEventStore(f.directory).readDirectorRegistration(f.context.operationId, new AbortController().signal)).toEqual(progress);
});

it.each([
  ['goal', 'progress', 4_000], ['goal', 'goal-file', 4_000],
  ['epic', 'epic-create', 4_000], ['epic', 'epic-member', 4_000],
  ['return', 'progress', 4_000], ['return', 'progress', 3_000],
] as const)('counts %s registration writes at the %s boundary with %i ms registration lock wait', async (kind, boundary, registrationWaitMs) => {
  const f = await fixture();
  const expectedState = kind === 'return' ? 'returned' : 'completed';
  let now = 0;
  let waitedForManager = false;
  let writes = 0;
  const advanceWrite = () => { writes++; if (writes === 1) now += 2_000; };
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const acquire = FileAsyncLock.prototype.acquire;
  vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(async function (this: FileAsyncLock, path, options) {
    const release = await acquire.call(this, path, options);
    if (/\/registration-[^/]+\.lock$/u.test(path)) now += registrationWaitMs;
    if (!waitedForManager && path.includes('/manager-locks/')) { waitedForManager = true; now += 4_000; }
    return release;
  });
  const prepareWrite = daemonFiles.preparePrivateFileWrite;
  const isApprovedEventWrite = (path: string, content: string | Uint8Array) =>
    path.includes('/daemon-events/') && String(content).includes(`"eventId":${JSON.stringify(f.event.eventId)}`);
  const eventWrites = vi.fn<(path: string, content: string) => void>();
  vi.spyOn(daemonFiles, 'preparePrivateFileWrite').mockImplementation((path, content, reportCommittedCleanupFailure) => {
    const write = prepareWrite(path, content, reportCommittedCleanupFailure);
    return async (signal) => {
      eventWrites(path, content);
      if (boundary === 'progress' && isApprovedEventWrite(path, content)
        && content.includes(`"registration":{"state":"${expectedState}"`)) advanceWrite();
      await write(signal);
    };
  });
  const replaceFile = privateFiles.writePrivateFile;
  vi.spyOn(privateFiles, 'writePrivateFile').mockImplementation((path, ...args) => {
    if (boundary === 'goal-file' && path.endsWith('/goal.json') || boundary === 'epic-member' && path.endsWith('/epic.json')) advanceWrite();
    replaceFile(path, ...args);
  });
  const createFile = privateFiles.writeNewPrivateFileWithMode;
  vi.spyOn(privateFiles, 'writeNewPrivateFileWithMode').mockImplementation((path, ...args) => {
    if (boundary === 'epic-create' && path.endsWith('/epic.json')) advanceWrite();
    createFile(path, ...args);
  });
  const messages: string[] = [];
  const restore = installDaemonErrorLog(async () => {}, async (message) => { messages.push(message); });
  const returnDecision = { kind: 'return', reason: '担当リポジトリの追加が必要です' } as const;
  const decision = kind === 'epic' ? f.epicDecision : kind === 'return' ? returnDecision : { kind };
  try {
    const result = await f.register(decision);
    expect(result.isError, firstTextContent(result.content)).toBeUndefined();
    const progress = (await f.progress())!;
    expect(progress).toMatchObject({ state: expectedState, decision });
    expect(JSON.parse(firstTextContent(result.content))).toEqual(progress);
    const expectedGoalCount = kind === 'epic' ? f.epicDecision.members.length : kind === 'goal' ? 1 : 0;
    expect(progress.goals).toHaveLength(expectedGoalCount);
    expect(progress.createdGoalIds).toHaveLength(expectedGoalCount);
    const goals = (await Promise.all(f.repositories.map((repository) => new GoalStore(repository).list())))
      .flatMap((result) => result.goals.map((goal) => goal.id));
    expect(goals).toEqual(progress.createdGoalIds);
    if (kind === 'epic') {
      const epic = await new EpicStore(f.directory, f.workspace.id).get(progress.epicId!);
      expect(epic.members.map((member) => member.goalId)).toEqual(progress.createdGoalIds);
    }
    const expectedWrites = boundary === 'epic-member' ? f.epicDecision.members.length : 1;
    expect(writes).toBe(expectedWrites);
    const expectedMessages = [
      ...(registrationWaitMs === 4_000
        ? ['Daemon storage director-registration attempt=1 outcome=saved lockWaitMs=4000 writeMs=2000'] : []),
      'Daemon storage file-locks attempt=1 outcome=saved lockWaitMs=4000 writeMs=2000',
    ];
    expect([...messages].sort()).toEqual(expectedMessages);
    if (kind === 'return') expect(eventWrites.mock.calls.filter(([path, content]) => isApprovedEventWrite(path, content))).toHaveLength(1);

    const repeated = await f.register(decision);
    expect(repeated.isError).toBeUndefined();
    expect(JSON.parse(firstTextContent(repeated.content))).toEqual(progress);
    expect(await f.progress()).toEqual(progress);
    expect(writes).toBe(expectedWrites);
    expect([...messages].sort()).toEqual(expectedMessages);
    if (kind === 'return') {
      expect(eventWrites.mock.calls.filter(([path, content]) => isApprovedEventWrite(path, content))).toHaveLength(1);
      await f.settle();
      const history = await f.events.readDirectorDelegation(f.context.operationId, new AbortController().signal);
      expect(JSON.parse(history!.reply!)).toEqual({ state: 'returned', proposal: f.context.proposal, reason: returnDecision.reason });
    }
  } finally { restore(); }
});

it.each(['goal', 'epic', 'return'] as const)('honors the approved Issue choice for a Director %s decision once', async (kind) => {
  const f = await fixture({ createIssue: true, distinctEpicRepositories: kind === 'epic' });
  const cwd = f.context.proposal.repositoryDirectory;
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:owner/director.git'], { cwd, stdio: 'pipe' });
  const issue = { number: 42, url: 'https://github.com/owner/director/issues/42' };
  const create = vi.fn().mockResolvedValue(issue);
  const prepare = vi.spyOn(GitHubProvider.prototype, 'prepareTrackingIssue').mockImplementation(async (_target, _cwd, signal) => {
    if (kind === 'epic') {
      const repositoryManagerId = conversationId({ kind: 'repository', repositoryDirectory: cwd });
      await withManagerLifecycleLock(f.directory, repositoryManagerId, signal, async () => {}, { failIfLocked: true });
    }
    return { create };
  });
  const account = vi.spyOn(managerGithubAccount, 'withManagerGithubAccountAsync');
  const decision = kind === 'epic' ? f.epicDecision : kind === 'return' ? { kind, reason: 'Discuss agreement again' } : { kind };
  const result = await f.register(decision);
  expect(result.isError, firstTextContent(result.content)).not.toBe(true);
  await f.restartManager();
  expect((await f.register(decision)).isError).not.toBe(true);
  if (kind === 'return') {
    expect(create).not.toHaveBeenCalled();
    return;
  }
  expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: 'owner/director' }), cwd, expect.any(AbortSignal));
  expect(create).toHaveBeenCalledOnce();
  expect(account).toHaveBeenCalledExactlyOnceWith(f.directory, f.context.proposal.managerId, expect.any(Function), expect.any(AbortSignal));
  const progress = (await f.progress())!;
  if (kind === 'goal') {
    expect((await new GoalStore(cwd).get(progress.createdGoalIds[0]!)).trackingIssue).toEqual(issue);
  } else {
    expect((await new EpicStore(f.directory, f.workspace.id).get(progress.epicId!)).trackingIssue).toEqual(issue);
    for (const child of progress.goals) expect((await new GoalStore(child.repositoryDirectory).get(child.id)).trackingIssue).toBeUndefined();
  }
  expect(await f.settle()).toContainEqual(expect.objectContaining({ kind: 'notice', message: expect.stringContaining(issue.url) }));
});

it('reports the destination and marker after a Director Issue write loses its response', async () => {
  const f = await fixture({ createIssue: true });
  const cwd = f.context.proposal.repositoryDirectory;
  const targetUrl = 'https://github.com/owner/director';
  const marker = `takt-goal-registration:${f.context.proposal.proposalId}@${f.context.proposal.revision}`;
  execFileSync('git', ['remote', 'add', 'origin', `${targetUrl}.git`], { cwd, stdio: 'pipe' });
  const create = vi.fn().mockRejectedValue(new Error('Response lost'));
  vi.spyOn(GitHubProvider.prototype, 'prepareTrackingIssue').mockResolvedValue({ create });
  expect((await f.register({ kind: 'goal' })).isError).toBe(true);
  await f.restartManager();
  await f.register({ kind: 'goal' });
  expect(create).toHaveBeenCalledOnce();
  expect(await f.progress()).toMatchObject({ state: 'failed', createdGoalIds: [], registrationIssue: { state: 'started', targetUrl, marker } });
  const notice = (await f.settle()).find((output) => output.kind === 'notice' && output.message.includes(marker));
  expect(notice).toMatchObject({ kind: 'notice', message: expect.stringContaining(targetUrl) });
});

it('manager registers an Epic and repository goals covering every approved criterion', async () => {
  const f = await fixture();
  const result = await f.register(f.epicDecision);
  expect(result.isError, firstTextContent(result.content)).not.toBe(true);
  const progress = (await f.progress())!;
  expect(progress).toMatchObject({ state: 'completed', decision: f.epicDecision });
  const epic = await new EpicStore(f.directory, f.workspace.id).get(progress.epicId!);
  expect(epic.members.map((member) => member.repositoryDirectory).sort()).toEqual([...f.repositories].sort());
  expect(epic.members).toEqual(progress.goals.map((goal) => ({ repositoryDirectory: goal.repositoryDirectory, goalId: goal.id })));
  expect(epic.acceptanceCriteria.map((criterion) => criterion.description)).toEqual(f.context.proposal.summary.acceptanceCriteria);
  expect(JSON.parse(epic.changes[0]!.reason).proposal).toEqual(f.context.proposal);
  for (const [index, child] of progress.goals.entries()) {
    expect(await new GoalStore(child.repositoryDirectory).get(child.id)).toMatchObject({
      ...f.context.proposal.summary, acceptanceCriteria: [f.context.proposal.summary.acceptanceCriteria[index]],
      creationOrigin: 'director', questionRoute: 'director',
    });
  }
  const outputs = await f.settle();
  expect(outputs).toContainEqual(expect.objectContaining({ kind: 'notice', message: expect.stringContaining('Epic') }));
  for (const id of [epic.id, ...progress.createdGoalIds]) {
    expect(outputs).toContainEqual(expect.objectContaining({ kind: 'notice', message: expect.stringContaining(id) }));
  }
});

it('returns the approved proposal without creating inquiries or registration artifacts', async () => {
  const f = await fixture();
  const reason = '受け入れ条件を変えずに登録するには担当リポジトリの追加が必要です';
  const response = await f.register({ kind: 'return', reason });
  expect(response.isError, firstTextContent(response.content)).not.toBe(true);
  const progress = (await f.progress())!;
  expect(progress).toMatchObject({ state: 'returned', decision: { kind: 'return', reason }, goals: [], createdGoalIds: [] });
  expect(JSON.parse(firstTextContent(response.content))).toEqual(progress);
  await f.settle();
  const saved = await f.events.readDirectorDelegationEvent(f.context.operationId, new AbortController().signal);
  expect(saved).toEqual(f.event);
  const history = await f.events.readDirectorDelegation(f.context.operationId, new AbortController().signal);
  expect(JSON.parse(history!.reply!)).toEqual({ state: 'returned', proposal: f.context.proposal, reason });
  expect(await new StandaloneInquiryStore(f.directory, f.owner).list()).toEqual([]);
  for (const repository of f.repositories) expect((await new GoalStore(repository).list()).goals).toEqual([]);
  expect((await new EpicStore(f.directory, f.workspace.id).list()).epics).toEqual([]);
});

it('rejects inquiry, Epic and workspace operations after returning within the same turn and permits the next ordinary turn', async () => {
  const f = await fixture();
  const notify = vi.spyOn(notifications, 'sendSavedStandaloneQuestionNotification');
  const launch = vi.spyOn(autoRun, 'ensureManagerRun');
  const decision = { kind: 'return' as const, reason: '担当リポジトリの追加が必要です' };
  const question = { name: 'takt_ask_standalone_question', arguments: { cwd: f.repositories[0]!, body: '担当リポジトリを追加しますか' } };
  const epic = { name: 'takt_create_epic', arguments: { cwd: f.repositories[0]!, objective: '記事配信',
    acceptanceCriteria: [{ id: 'A1', description: '記事一覧を表示できる' }],
    verificationProcedure: { version: 1, steps: ['一覧を確認'] }, reason: '作業を分割する' } };
  const rename = { name: 'takt_rename_workspace', arguments: { name: '記事配信担当' } };
  await f.toolTurn(async (client) => {
    expect((await client.callTool({ name: DIRECTOR_REGISTRATION_TOOL, arguments: { decision } })).isError).not.toBe(true);
    for (const request of [question, epic, rename, { name: 'takt_list_goals', arguments: { cwd: f.repositories[0]! } }]) {
      expect((await client.callTool(request)).isError).toBe(true);
    }
    const repeated = await client.callTool({ name: DIRECTOR_REGISTRATION_TOOL, arguments: { decision: { kind: 'goal' } } });
    expect(repeated.isError).not.toBe(true);
    expect(JSON.parse(firstTextContent(repeated.content))).toMatchObject({ state: 'returned', decision });
  });
  expect(await new StandaloneInquiryStore(f.directory, f.owner).list()).toEqual([]);
  expect((await new EpicStore(f.directory, f.workspace.id).list()).epics).toEqual([]);
  for (const repository of f.repositories) expect((await new GoalStore(repository).list()).goals).toEqual([]);
  expect(notify).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
  expect((await f.settle()).filter((output) => output.kind === 'notice' || output.kind === 'inquiry')).toEqual([]);
  expect(JSON.parse((await f.events.readDirectorDelegation(f.context.operationId, new AbortController().signal))!.reply!))
    .toEqual({ state: 'returned', proposal: f.context.proposal, reason: decision.reason });
  await f.toolTurn(async (client) => {
    for (const request of [question, epic, rename]) expect((await client.callTool(request)).isError).not.toBe(true);
  }, false);
  expect(await new StandaloneInquiryStore(f.directory, f.owner).list()).toHaveLength(1);
  expect((await new EpicStore(f.directory, f.workspace.id).list()).epics).toHaveLength(1);
  expect(notify).toHaveBeenCalledOnce();
});

it.each((['takt_ask_standalone_question', 'takt_create_epic'] as const).flatMap((name) =>
  (['creation-first', 'registration-first'] as const).flatMap((order) => [1, 2].map((attempt) => ({ name, order, attempt })))))(
  'rejects $name before registration with $order (attempt $attempt)', async ({ name, order }) => {
    const f = await fixture();
    const acquired = deferred<void>();
    const secondRequested = deferred<void>();
    const release = deferred<void>();
    const observations: string[] = [];
    const originalLock = FileEventStore.prototype.withDirectorRegistrationLock;
    const lock = vi.spyOn(FileEventStore.prototype, 'withDirectorRegistrationLock').mockImplementation(function (this: FileEventStore, operationId, signal, action) {
      observations.push('lock requested');
      const first = observations.length === 1;
      if (!first) secondRequested.resolve();
      return originalLock.call(this, operationId, signal, async (measureWrite) => {
        observations.push('lock acquired');
        if (first) { acquired.resolve(); await release.promise; }
        return action(measureWrite);
      });
    });
    const notify = vi.spyOn(notifications, 'sendSavedStandaloneQuestionNotification');
    const launch = vi.spyOn(autoRun, 'ensureManagerRun');
    const request = { name, arguments: name === 'takt_ask_standalone_question'
      ? { cwd: f.repositories[0]!, body: '担当リポジトリを追加しますか' }
      : { cwd: f.repositories[0]!, objective: '記事配信', acceptanceCriteria: [{ id: 'A1', description: '記事一覧を表示できる' }],
        verificationProcedure: { version: 1, steps: ['一覧を確認'] }, reason: '作業を分割する' } };
    const decision = { kind: 'return' as const, reason: '担当外の変更が必要です' };
    await f.toolTurn(async (client) => {
      const registration = { name: DIRECTOR_REGISTRATION_TOOL, arguments: { decision } };
      const first = client.callTool(order === 'creation-first' ? request : registration);
      let second: ReturnType<Client['callTool']> | undefined;
      try {
        const firstReached = await Promise.race([acquired.promise.then(() => 'locked'), first.then(() => 'completed')]);
        expect(await f.progress()).toBeUndefined();
        second = client.callTool(order === 'creation-first' ? registration : request);
        if (firstReached === 'locked') await Promise.race([secondRequested.promise, second]);
        release.resolve();
        const [firstResult, secondResult] = await Promise.all([first, second]);
        const creation = order === 'creation-first' ? firstResult : secondResult;
        const registered = order === 'creation-first' ? secondResult : firstResult;
        const inquiries = await new StandaloneInquiryStore(f.directory, f.owner).list();
        const epics = (await new EpicStore(f.directory, f.workspace.id).list()).epics;
        console.info(JSON.stringify({ name, order, firstReached, observations, creationRejected: creation.isError === true,
          inquiries: inquiries.length, epics: epics.length, notifications: notify.mock.calls.length }));
        expect.soft(creation.isError).toBe(true);
        expect(registered.isError).not.toBe(true);
        expect(await f.progress()).toMatchObject({ state: 'returned', decision, goals: [], createdGoalIds: [] });
        expect.soft(inquiries).toEqual([]);
        expect.soft(epics).toEqual([]);
        for (const repository of f.repositories) expect((await new GoalStore(repository).list()).goals).toEqual([]);
        expect.soft(notify).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await Promise.allSettled([first, ...(second === undefined ? [] : [second])]);
      }
    });
    expect((await f.settle()).filter((output) => output.kind === 'notice' || output.kind === 'inquiry')).toEqual([]);
    expect(JSON.parse((await f.events.readDirectorDelegation(f.context.operationId, new AbortController().signal))!.reply!))
      .toEqual({ state: 'returned', proposal: f.context.proposal, reason: decision.reason });
    const previousInquiries = (await new StandaloneInquiryStore(f.directory, f.owner).list()).length;
    const previousEpics = (await new EpicStore(f.directory, f.workspace.id).list()).epics.length;
    const previousNotifications = notify.mock.calls.length;
    await f.toolTurn(async (client) => { expect((await client.callTool(request)).isError).not.toBe(true); }, false);
    expect(await new StandaloneInquiryStore(f.directory, f.owner).list()).toHaveLength(previousInquiries + (name === 'takt_ask_standalone_question' ? 1 : 0));
    expect((await new EpicStore(f.directory, f.workspace.id).list()).epics).toHaveLength(previousEpics + (name === 'takt_create_epic' ? 1 : 0));
    expect(notify).toHaveBeenCalledTimes(previousNotifications + (name === 'takt_ask_standalone_question' ? 1 : 0));
    lock.mockRestore(); notify.mockRestore(); launch.mockRestore();
});

it('permits workspace and Epic reads before registration without creating artifacts', async () => {
  const f = await fixture();
  await f.toolTurn(async (client) => {
    const workspace = await client.callTool({ name: 'takt_list_tasks', arguments: { cwd: f.repositories[0]!, view: 'workspace' } });
    expect(workspace.isError, firstTextContent(workspace.content)).not.toBe(true);
    const epics = await client.callTool({ name: 'takt_list_epics', arguments: { cwd: f.repositories[0]! } });
    expect(epics.isError, firstTextContent(epics.content)).not.toBe(true);
    expect(JSON.parse(firstTextContent(epics.content))).toMatchObject({ epics: [] });
    expect(await f.progress()).toBeUndefined();
  });
});

it('rejects a read queued before a return is saved after the registration lock is released', async () => {
  const f = await fixture();
  const enteringSave = deferred<void>();
  const allowSave = deferred<void>();
  const saved = deferred<void>();
  const release = deferred<void>();
  const save = FileEventStore.prototype.saveDirectorRegistration;
  vi.spyOn(FileEventStore.prototype, 'saveDirectorRegistration').mockImplementation(async function (this: FileEventStore, operationId, progress, measureWrite) {
    if (progress.state !== 'returned') return save.call(this, operationId, progress, measureWrite);
    enteringSave.resolve();
    await allowSave.promise;
    await save.call(this, operationId, progress, measureWrite);
    saved.resolve();
    await release.promise;
  });
  const lock = vi.spyOn(FileEventStore.prototype, 'withDirectorRegistrationLock');
  const notify = vi.spyOn(notifications, 'sendSavedStandaloneQuestionNotification');
  await f.toolTurn(async (client) => {
    const registering = client.callTool({ name: DIRECTOR_REGISTRATION_TOOL,
      arguments: { decision: { kind: 'return', reason: '担当外の変更が必要です' } } });
    let following: ReturnType<Client['callTool']> | undefined;
    try {
      await Promise.race([enteringSave.promise, registering.then((result) => {
        expect(result.isError, firstTextContent(result.content)).not.toBe(true);
      })]);
      let finished = false;
      following = client.callTool({ name: 'takt_list_goals',
        arguments: { cwd: f.repositories[0]! } }).then((result) => { finished = true; return result; });
      await vi.waitFor(() => expect(lock.mock.calls.length > 1 || finished).toBe(true));
      expect(finished).toBe(false);
      expect(await new StandaloneInquiryStore(f.directory, f.owner).list()).toEqual([]);
      allowSave.resolve();
      await saved.promise;
      release.resolve();
      expect((await registering).isError).not.toBe(true);
      expect((await following).isError).toBe(true);
      expect(await new StandaloneInquiryStore(f.directory, f.owner).list()).toEqual([]);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      allowSave.resolve(); release.resolve();
      await Promise.allSettled([registering, ...(following === undefined ? [] : [following])]);
    }
  });
  expect(await f.progress()).toMatchObject({ state: 'returned', goals: [], createdGoalIds: [] });
});

it('does not resume a returned registration through another decision or a new manager connection', async () => {
  const f = await fixture();
  const decision = { kind: 'return' as const, reason: '担当外のリポジトリが必要です' };
  expect((await f.register(decision)).isError).not.toBe(true);
  const returned = await f.progress();
  await f.settle();
  for (const nextDecision of [{ kind: 'goal' as const }, f.epicDecision, decision]) {
    await f.restartManager();
    const response = await f.register(nextDecision);
    expect(response.isError).not.toBe(true);
    expect(JSON.parse(firstTextContent(response.content))).toEqual(returned);
  }
  expect(await f.progress()).toMatchObject({ state: 'returned', decision });
  expect(await new StandaloneInquiryStore(f.directory, f.owner).list()).toEqual([]);
  for (const repository of f.repositories) expect((await new GoalStore(repository).list()).goals).toEqual([]);
  expect((await new EpicStore(f.directory, f.workspace.id).list()).epics).toEqual([]);
});

it.each(['goal', 'epic'] as const)('preserves completed %s identities after recreating the manager MCP connection', async (kind) => {
  const f = await fixture();
  const decision = kind === 'goal' ? { kind: 'goal' as const } : f.epicDecision;
  expect((await f.register(decision)).isError).not.toBe(true);
  const progress = (await f.progress())!;
  await f.settle();
  await f.restartManager();
  expect((await f.register(decision)).isError).not.toBe(true);
  expect(await f.progress()).toEqual(progress);
  const goals = (await Promise.all(f.repositories.map((repository) => new GoalStore(repository).list())))
    .flatMap((result) => result.goals.map((goal) => goal.id));
  expect(goals).toEqual(progress.createdGoalIds);
  expect((await new EpicStore(f.directory, f.workspace.id).list()).epics.map((epic) => epic.id))
    .toEqual(progress.epicId === undefined ? [] : [progress.epicId]);
});

it('retains partial registration results and stops after an operation fails', async () => {
  const f = await fixture();
  const original = goalService.registerReservedGoal;
  const register = vi.spyOn(goalService, 'registerReservedGoal').mockImplementationOnce(original)
    .mockRejectedValueOnce(new Error('second repository unavailable'));
  expect((await f.register(f.epicDecision)).isError).toBe(true);
  const progress = (await f.progress())!;
  expect(progress).toMatchObject({ state: 'failed' });
  expect(progress.createdGoalIds).toHaveLength(1);
  expect(progress.epicId).toBeDefined();
  expect((await new GoalStore(f.repositories[0]!).list()).goals.map((goal) => goal.id)).toEqual(progress.createdGoalIds);
  expect((await new GoalStore(f.repositories[1]!).list()).goals).toEqual([]);
  await f.register(f.epicDecision);
  expect(register).toHaveBeenCalledTimes(2);
  const outputs = await f.settle();
  expect(outputs).toContainEqual(expect.objectContaining({ kind: 'notice', message: expect.stringContaining('second repository unavailable') }));
});

it.each(['goal', 'epic'] as const)('reconciles started %s creation from durable artifacts after manager restart without replay', async (kind) => {
  const f = await fixture();
  const decision = kind === 'goal' ? { kind: 'goal' as const } : f.epicDecision;
  expect((await f.register(decision)).isError).not.toBe(true);
  const completed = (await f.progress())!;
  const interrupted = { ...completed, state: 'running' as const, createdGoalIds: [] };
  delete interrupted.epicId;
  await f.events.saveDirectorRegistration(f.context.operationId, interrupted);
  await f.restartManager();
  const createGoal = vi.spyOn(goalService, 'registerReservedGoal');
  const createEpic = vi.spyOn(epicService, 'createEpic');
  expect((await f.register(decision)).isError).not.toBe(true);
  const recovered = (await f.progress())!;
  expect(recovered).toMatchObject({ state: 'failed', createdGoalIds: completed.createdGoalIds });
  expect(recovered.epicId).toEqual(completed.epicId);
  expect(createGoal).not.toHaveBeenCalled();
  expect(createEpic).not.toHaveBeenCalled();
  await f.settle();
  expect((await new EpicStore(f.directory, f.workspace.id).list()).epics).toHaveLength(kind === 'epic' ? 1 : 0);
  for (const goal of completed.goals) expect((await new GoalStore(goal.repositoryDirectory).list()).goals.map((saved) => saved.id)).toEqual([goal.id]);
});

it.each(['goal', 'epic'] as const)('recovers an existing %s identity after losing its creation response without creating again', async (kind) => {
  const f = await fixture();
  const originalGoal = goalService.registerReservedGoal;
  const originalEpic = epicService.createEpic;
  const create = kind === 'goal'
    ? vi.spyOn(goalService, 'registerReservedGoal').mockImplementationOnce(async (...args) => { await originalGoal(...args); throw new Error('creation response lost'); })
    : vi.spyOn(epicService, 'createEpic').mockImplementationOnce(async (...args) => { await originalEpic(...args); throw new Error('creation response lost'); });
  const decision = kind === 'goal' ? { kind: 'goal' as const } : f.epicDecision;
  expect((await f.register(decision)).isError).toBe(true);
  const progress = (await f.progress())!;
  expect(progress.state).toBe('failed');
  if (kind === 'goal') expect(progress.createdGoalIds).toHaveLength(1);
  else expect(progress.epicId).toBeDefined();
  await f.settle();
  await f.register(decision);
  expect(create).toHaveBeenCalledOnce();
  expect(await f.progress()).toEqual(progress);
  expect((await new EpicStore(f.directory, f.workspace.id).list()).epics).toHaveLength(kind === 'epic' ? 1 : 0);
  expect((await new GoalStore(f.repositories[0]!).list()).goals).toHaveLength(kind === 'goal' ? 1 : 0);
});

it('rejects a conflicting reserved goal identity without overwrite or replacement creation', async () => {
  const f = await fixture();
  const id = '11111111-1111-4111-8111-111111111111';
  const cwd = f.repositories[0]!;
  await goalService.registerReservedGoal({ ...f.context.proposal.summary, creationOrigin: 'manager', objective: '既存作業', id, cwd });
  const path = join(cwd, '.takt', 'goals', id, 'goal.json');
  const original = readFileSync(path);
  await f.events.saveDirectorRegistration(f.context.operationId, { state: 'running', decision: { kind: 'goal' },
    goals: [{ id, repositoryDirectory: cwd, acceptanceCriteriaIndices: [0, 1] }], createdGoalIds: [] });
  const register = vi.spyOn(goalService, 'registerReservedGoal');
  const result = await f.register({ kind: 'goal' });
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ state: 'failed', createdGoalIds: [] });
  expect(register).not.toHaveBeenCalled();
  expect(readFileSync(path)).toEqual(original);
  expect((await new GoalStore(cwd).list()).goals.map((goal) => goal.id)).toEqual([id]);
});

it('records unreadable artifacts as a failure without treating them as absent or creating replacements', async () => {
  const f = await fixture();
  const originalGoal = goalService.registerReservedGoal;
  let path = '';
  const create = vi.spyOn(goalService, 'registerReservedGoal').mockImplementationOnce(async (...args) => {
    const goal = await originalGoal(...args);
    path = join(f.repositories[0]!, '.takt', 'goals', goal.id, 'goal.json');
    writeFileSync(path, '{broken');
    throw new Error('creation response lost');
  });
  expect((await f.register({ kind: 'goal' })).isError).toBe(true);
  const progress = (await f.progress())!;
  expect(progress).toMatchObject({ state: 'failed', createdGoalIds: [], error: expect.stringContaining('Cannot inspect reserved goal') });
  const outputs = await f.settle();
  expect(outputs).toContainEqual(expect.objectContaining({ kind: 'notice', message: expect.stringContaining('Cannot inspect reserved goal') }));
  await f.register({ kind: 'goal' });
  expect(create).toHaveBeenCalledOnce();
  expect(readFileSync(path, 'utf8')).toBe('{broken');
  expect(await f.progress()).toEqual(progress);
});

it('rejects an ordinary turn on the same MCP connection after the approved registration turn ends', async () => {
  const f = await fixture();
  expect((await f.register({ kind: 'goal' }, false)).isError).toBe(true);
  expect((await new GoalStore(f.repositories[0]!).list()).goals).toEqual([]);
  expect((await f.register({ kind: 'goal' })).isError).not.toBe(true);
  const progress = await f.progress();
  expect((await f.register({ kind: 'goal' }, false)).isError).toBe(true);
  expect(await f.progress()).toEqual(progress);
  expect((await new GoalStore(f.repositories[0]!).list()).goals).toHaveLength(1);
  expect((await new EpicStore(f.directory, f.workspace.id).list()).epics).toEqual([]);
});
