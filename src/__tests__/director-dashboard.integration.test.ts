import { createElement } from 'react';
import { render } from 'ink-testing-library';
import { DirectorView } from '../features/director/DirectorView.js';
import type { AssistantCliOverrides } from '../core/config/provider-resolution.js';
import { stripAnsi } from '../shared/utils/text.js';
import { appendFile, mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { z } from 'zod/v4';
import { createConversationIpcServer } from '../features/daemon/conversationIpcServer.js';
import { connectConversationIpc, DIRECTOR_HELLO_ID } from '../features/daemon/conversationReadiness.js';
import * as conversationFrames from '../features/daemon/conversationFrames.js';
import { ConversationRequestSchema } from '../features/daemon/conversationRequests.js';
import { TaskDispatcher } from '../features/daemon/taskDispatcher.js';
import { ConversationIpcClient } from '../features/manager/conversationIpcClient.js';
import { createWebUiServer, listenWebUiServer } from '../features/web-ui/server.js';
import { DirectorDashboard } from '../features/web-ui/director-dashboard.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { saveGlobalConfig } from '../infra/config/global/globalConfig.js';
import { conversationId } from '../infra/conversations/identity.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { StandaloneInquiryStore } from '../infra/goals/standalone-inquiries.js';
import { GoalStore } from '../infra/goals/store.js';
import { readDaemonOwner, writeDaemonOwner, type DaemonOwner } from '../infra/daemon/owner.js';
import { readProcessOwner } from '../infra/daemon/process.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { DirectorManagerStateStore } from '../infra/director/managerState.js';
import { conversationDaemon } from './helpers/conversation-daemon.js';
import { deferred, humanTurnText } from './helpers/daemon-turn.js';
import { saveCloneMeta } from '../infra/task/clone-meta.js';
import { goalRecord } from './helpers/goal-fixtures.js';

const doubles = vi.hoisted(() => ({ ensure: vi.fn() }));
vi.mock('../features/daemon/lifecycle.js', async (original) => ({
  ...await original<typeof import('../features/daemon/lifecycle.js')>(), ensureDaemon: doubles.ensure,
}));
vi.mock('../infra/task/repositoryDirectory.js', async (original) => ({
  ...await original<typeof import('../infra/task/repositoryDirectory.js')>(),
  resolveGitRepositoryDirectory: (directory: string) => realpath(directory),
}));

let owner: DaemonOwner;
const director = { kind: 'daemon' } as const;
const receiptSchema = z.object({ target: z.string(), operationId: z.uuid(), eventId: z.uuid(), status: z.literal('pending') });
type State = Awaited<ReturnType<DirectorDashboard['read']>>;
type Workers = Awaited<ReturnType<DirectorDashboard['workers']>>;
type Logs = Awaited<ReturnType<DirectorDashboard['log']>>;
type Operation = Awaited<ReturnType<DirectorDashboard['operation']>>;
let directory: string;
let repository: string;
let alternateRepository: string;
let fixture: Awaited<ReturnType<typeof conversationDaemon>>;
let ipc: Awaited<ReturnType<typeof createConversationIpcServer>>;
let http: Server;
let origin: string;
let token: string;
let clients: ConversationIpcClient[];
let dispatcher: TaskDispatcher;
let executionGate: Promise<void> | undefined;
const executed = vi.fn<(model: string | undefined, sessionId: string | undefined) => void>();

beforeAll(async () => {
  const processOwner = await readProcessOwner(process.pid, { signal: new AbortController().signal, timeoutMs: 5_000 });
  if (processOwner === undefined) throw new Error('The fixture process identity is unavailable');
  owner = { pid: processOwner.pid, identity: { startTime: processOwner.startTime }, version: 'test', cliPath: '/test/cli.js' };
});

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'takt-director-web-')));
  vi.stubEnv('TAKT_CONFIG_DIR', directory);
  clients = [];
  executed.mockClear();
  executionGate = undefined;
  repository = join(directory, 'project');
  alternateRepository = join(directory, 'alternate');
  for (const path of [repository, alternateRepository]) {
    await mkdir(path);
    await registerProject({ globalConfigDirectory: directory, projectDirectory: path, command: 'manager', managerUsed: true });
  }
  fixture = await conversationDaemon(directory, {
    resolve: async (_assignment, _signal, overrides) => ({
      provider: 'mock', model: overrides?.model ?? null, language: 'ja', contextKey: overrides?.model ?? 'test',
      executor: { async execute(input) {
        executed(overrides?.model, input.sessionId);
        await executionGate;
        return { message: `応答 ${humanTurnText(input.prompt).split('\n').at(-1)}`, summary: null, sessionId: 'test', assignment: input.assignment };
      } },
    }),
    async close() {},
  });
  dispatcher = new TaskDispatcher({
    projects: async () => [repository],
    factory: { create: () => ({
      inspect: async () => ({ available: true, concurrency: 1, tasks: [{ taskName: 'active-task', mergeTask: false }] }),
      start: async () => ({ kind: 'started' }),
      setWaitingReasons: async () => ({ kind: 'updated' }), async close() {},
    }) },
    workers: [{ worker: { name: 'builtin', kind: 'builtin', concurrency: 1 }, async dispatch() {} }],
    wake() {},
    onError(error) { throw error; },
  });
  const inspectWorkers = async () => dispatcher.inspectWorkers([
    { name: 'remote', kind: 'remote', status: 'disconnected', registrationGeneration: 'generation' },
  ]);
  await writeDaemonOwner(directory, owner);
  ipc = await createConversationIpcServer(directory, owner, fixture.input, false, inspectWorkers);
  doubles.ensure.mockImplementation(async () => {
    const socket = await connectConversationIpc(directory, owner);
    if (socket === undefined) throw new Error('IPC is unavailable');
    return socket;
  });
  http = await createWebUiServer({
    globalConfigDirectory: directory,
    launch: async () => { throw new Error('Unexpected Viewer launch'); },
  });
  origin = await listenWebUiServer(http, 0);
  token = z.object({ token: z.string() }).parse(await (await fetch(`${origin}/api/session`)).json()).token;
});

afterEach(async () => {
  for (const client of clients ?? []) client.close();
  if (http !== undefined) {
    await new Promise<void>((resolve) => { http.close(() => resolve()); http.closeAllConnections(); });
  }
  await ipc?.close();
  await fixture?.close();
  await dispatcher?.close();
  if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function manager(path: string): { kind: 'repository'; repositoryDirectory: string } {
  return { kind: 'repository', repositoryDirectory: path };
}

function api(path: string, command?: object) {
  return fetch(`${origin}/api/director/${path}`, {
    ...(command === undefined ? {} : { method: 'POST', body: JSON.stringify(command) }),
    headers: { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token },
  });
}

function json(path: 'state'): Promise<State>;
function json(path: `state?${string}`): Promise<State & { conversation: NonNullable<State['conversation']> }>;
function json(path: 'workers'): Promise<Workers>;
function json(path: `log?${string}`): Promise<Logs>;
function json(path: `operation?${string}`): Promise<Operation>;
async function json(path: string): Promise<unknown> {
  const response = await api(path);
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
}

async function openTui(assignment: Parameters<typeof conversationId>[0], overrides?: AssistantCliOverrides) {
  const tui = new ConversationIpcClient(assignment, overrides, { reconnect: false });
  clients.push(tui);
  await tui.connect();
  await vi.waitFor(() => expect(tui.getSnapshot().readStatus).toBe('complete'));
  return tui;
}

it('opens Director by default, links to Viewer and protects Director APIs with the Web session', async () => {
  const app = await fetch(origin);
  expect(app.status).toBe(200);
  const html = await app.text();
  const script = html.match(/<script[^>]*src="(\/director\.js)"/u)?.[1];
  expect(script).toBeDefined();
  expect((await fetch(origin + script)).status).toBe(200);

  const viewerLink = html.match(/<a[^>]*href="(\/viewer)"/u)?.[1];
  expect(viewerLink).toBe('/viewer');
  const viewer = await fetch(origin + viewerLink);
  expect(viewer.status).toBe(200);
  const viewerHtml = await viewer.text();
  expect(viewerHtml).toContain('id="viewer-screen"');
  expect(viewerHtml).toMatch(/<a[^>]*href="\/"[^>]*>Director<\/a>/u);

  const directLink = await fetch(`${origin}/director`);
  expect(directLink.status).toBe(200);
  expect(await directLink.text()).toContain('src="/director.js"');

  expect((await fetch(`${origin}/api/director/state`)).status).toBe(403);
  expect((await fetch(`${origin}/api/director/commands`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://other.example', 'X-TAKT-Web-Token': token },
    body: JSON.stringify({ kind: 'message', target: 'director', text: 'test' }),
  })).status).toBe(403);
});

it('keeps a running owner with unavailable IPC and attaches when that owner becomes ready again', async () => {
  await json('state');
  await ipc.close();

  const unavailable = await api('state');
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ error: expect.stringContaining('再試行') });
  expect(await readDaemonOwner(directory)).toEqual(owner);

  ipc = await createConversationIpcServer(directory, owner, fixture.input);
  expect((await json('state')).inventory.incomplete).toBe(false);
});

it('sends a goal reference through the same Manager and Director conversations and rejects a mismatched Manager', async () => {
  const record = await new GoalStore(repository).create(goalRecord());
  const { inventory } = await json('state');
  const goal = inventory.goals.find(({ goalId }: { goalId: string }) => goalId === record.id);
  const managerId = conversationId(manager(repository));
  if (goal === undefined) throw new Error('Expected goal in Director inventory');
  expect(goal).toMatchObject({ managerId, lane: 'work' });

  const different = await api('commands', { kind: 'message', target: conversationId(manager(alternateRepository)), goal: goal.id, text: '質問' });
  expect(different.status).toBe(409);
  expect(await fixture.events.readTurns(conversationId(manager(alternateRepository)))).toEqual([]);

  for (const [target, assignment] of [[managerId, manager(repository)], ['director', director]] as const) {
    const tui = await openTui(assignment);
    const seen: string[] = [];
    const replies: string[] = [];
    tui.onOutput((output) => {
      if (output.kind === 'user_message') seen.push(output.message);
      if (output.kind === 'result' && output.result.kind === 'reply') replies.push(output.result.message);
    });
    const response = await api('commands', { kind: 'message', target, goal: goal.id, text: '進捗を教えてください' });
    expect(response.status, await response.clone().text()).toBe(202);
    await fixture.settled();
    await vi.waitFor(() => {
      expect(seen).toHaveLength(1);
      expect(replies).toEqual(['応答 進捗を教えてください']);
    });
    const [, reference, , text] = seen[0]!.split('\n');
    expect(JSON.parse(reference!)).toEqual({ goalId: record.id, repositoryDirectory: repository, managerId });
    expect(text).toBe('進捗を教えてください');
    const { conversation } = await json(`state?target=${target}`);
    expect(conversation.messages).toMatchObject([{ role: 'user', text: seen[0] }, { role: 'assistant', text: '応答 進捗を教えてください' }]);
  }
});

it('queues a Web message on a current daemon and inherits the preceding TUI turn model and session', async () => {
  const tuiA = await openTui(director, { provider: 'mock', model: 'first-tui-model' });
  const tuiB = await openTui(director, { provider: 'mock', model: 'selected-in-tui' });
  const held = deferred<void>();
  executionGate = held.promise;
  try {
    expect(await tuiA.submit({ kind: 'message', text: 'TUIで開始' })).toMatchObject({ kind: 'accepted' });
    await vi.waitFor(() => expect(executed).toHaveBeenCalledExactlyOnceWith('first-tui-model', undefined));
    expect(await tuiB.submit({ kind: 'message', text: 'TUIでモデルを変更' })).toMatchObject({ kind: 'accepted', queuedMessageCount: 1 });

    const response = await api('commands', { kind: 'message', target: 'director', text: 'Webで継続' });
    expect(response.status, await response.clone().text()).toBe(202);
  } finally { held.resolve(); }
  await fixture.settled();
  expect(executed.mock.calls).toEqual([['first-tui-model', undefined], ['selected-in-tui', undefined], ['selected-in-tui', 'test']]);
  expect((await fixture.store.read(conversationId(director)))?.state.session).toMatchObject({
    sessionId: 'test', agentOverrides: { provider: 'mock', model: 'selected-in-tui' },
  });

  const freshTui = await openTui(director);
  expect(await freshTui.submit({ kind: 'message', text: '既定のTUIで開始' })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  expect(executed).toHaveBeenLastCalledWith(undefined, undefined);
});

function useLegacyHello() {
  const hello = z.object({ protocolVersion: z.literal(1), type: z.literal('response'), requestId: z.literal(DIRECTOR_HELLO_ID),
    result: z.object({ owner: z.unknown() }) });
  const writeFrame = conversationFrames.writeConversationFrame;
  return vi.spyOn(conversationFrames, 'writeConversationFrame').mockImplementation((socket, value) => {
    const response = hello.safeParse(value);
    return writeFrame(socket, response.success ? response.data : value);
  });
}

it('waits for legacy queued turns before sending once with saved overrides and skips unsupported Worker requests', async () => {
  const frame = useLegacyHello();
  const inspection = vi.fn();
  const submitted = vi.fn<(text: string) => void>();
  const parseRequest = ConversationRequestSchema.parse.bind(ConversationRequestSchema);
  const parser = vi.spyOn(ConversationRequestSchema, 'parse').mockImplementation((input, options) => {
    const request = parseRequest(input, options);
    if (request.method === 'worker_status') {
      inspection();
      throw new Error('Unsupported legacy request');
    }
    if (request.method === 'submit' && request.params.command.kind === 'message') {
      submitted(request.params.command.text);
      if ('inheritAgentOverrides' in request.params.command) throw new Error('Unsupported legacy message field');
    }
    return request;
  });
  const held = deferred<void>();
  try {
    await json('state?target=director');
    const tuiA = await openTui(director, { provider: 'mock', model: 'legacy-model-a' });
    const tuiB = await openTui(director, { provider: 'mock', model: 'legacy-model-b' });
    executionGate = held.promise;
    expect(await tuiA.submit({ kind: 'message', text: 'モデルAの発言' })).toMatchObject({ kind: 'accepted' });
    await vi.waitFor(() => expect(executed).toHaveBeenCalledExactlyOnceWith('legacy-model-a', undefined));
    const send = () => api('commands', { kind: 'message', target: 'director', text: 'Webで一度だけ送信' });
    const running = await send();
    expect(running.status, await running.clone().text()).toBe(409);
    expect(await running.json()).toMatchObject({ error: expect.stringMatching(/\S/u) });
    expect(submitted.mock.calls).toEqual([['モデルAの発言']]);

    expect(await tuiB.submit({ kind: 'message', text: 'モデルBの発言' })).toMatchObject({ kind: 'accepted', queuedMessageCount: 1 });
    const queued = await send();
    expect(queued.status, await queued.clone().text()).toBe(409);
    expect(submitted.mock.calls).toEqual([['モデルAの発言'], ['モデルBの発言']]);

    held.resolve();
    await fixture.settled();
    expect(executed).toHaveBeenLastCalledWith('legacy-model-b', undefined);

    const response = await send();
    expect(response.status, await response.clone().text()).toBe(202);
    await fixture.settled();
    expect(submitted.mock.calls).toEqual([['モデルAの発言'], ['モデルBの発言'], ['Webで一度だけ送信']]);
    expect(executed.mock.calls).toEqual([['legacy-model-a', undefined], ['legacy-model-b', undefined], ['legacy-model-b', 'test']]);
    const [workers, log] = await Promise.all([json('workers'), json('log?agent=director')]);
    expect(workers).toEqual({ workers: [], availability: 'unsupported' });
    expect(inspection).not.toHaveBeenCalled();
    expect(log.events).toContainEqual({ type: '応答', message: '応答 Webで一度だけ送信' });
    expect(await readDaemonOwner(directory)).toEqual(owner);
  } finally {
    held.resolve();
    parser.mockRestore();
    frame.mockRestore();
  }
});

it('requests a new legacy snapshot after a preceding Web display read before submitting once', async () => {
  const frame = useLegacyHello();
  const captured = deferred<void>();
  const release = deferred<void>();
  const enteredSubmit = deferred<void>();
  const trace: string[] = [];
  let display: Promise<Response> | undefined;
  let submission: Promise<Response> | undefined;
  const parseRequest = ConversationRequestSchema.parse.bind(ConversationRequestSchema);
  const wire = vi.spyOn(ConversationRequestSchema, 'parse').mockImplementation((input, options) => {
    const request = parseRequest(input, options);
    if (request.method === 'snapshot' || request.method === 'submit') trace.push(request.method);
    return request;
  });
  const originalSnapshot = fixture.input.snapshot.bind(fixture.input);
  const snapshot = vi.spyOn(fixture.input, 'snapshot');
  const send = DirectorDashboard.prototype.send;
  const entered = vi.spyOn(DirectorDashboard.prototype, 'send').mockImplementation(function (this: DirectorDashboard, input) {
    const result = send.call(this, input);
    enteredSubmit.resolve();
    return result;
  });
  try {
    await json('state?target=director');
    trace.length = 0;
    snapshot.mockImplementationOnce((id, request) => originalSnapshot(id, {
      enqueueSnapshot(read) {
        captured.resolve();
        request?.enqueueSnapshot?.({ ...read, items: (async function* () {
          await release.promise;
          yield* read.items;
        })() });
      },
    }));
    display = api('state?target=director');
    await captured.promise;
    submission = api('commands', { kind: 'message', target: 'director', text: '表示取得中の相談' });
    await enteredSubmit.promise;
    expect(trace).toEqual(['snapshot']);
    release.resolve();
    expect((await display).status).toBe(200);
    const response = await submission;
    expect(response.status, await response.clone().text()).toBe(202);
    expect(trace).toEqual(['snapshot', 'snapshot', 'submit']);
    await fixture.settled();
    expect(executed).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    await Promise.allSettled([display, submission]);
    entered.mockRestore();
    snapshot.mockRestore();
    wire.mockRestore();
    frame.mockRestore();
  }
});

it('renders saved Web turns in a reopened Director TUI and appends later turns once', async () => {
  for (const text of ['最初の相談', '次の相談']) {
    expect((await api('commands', { kind: 'message', target: 'director', text })).status).toBe(202);
    await fixture.settled();
  }
  const client = await openTui(director);
  // Drive the real refresh below, after the live output and its persistence have both completed.
  const refresh = client.refresh.bind(client);
  const polling = vi.spyOn(client, 'refresh').mockResolvedValue(undefined);
  const app = render(createElement(DirectorView, { client, startedAt: Date.now(), lang: 'en', onExit() {} }));
  const frame = () => stripAnsi(app.lastFrame()!).replace(/\s/gu, '');
  try {
    await vi.waitFor(() => expect(frame()).toMatch(/最初の相談.*Director｜応答最初の相談.*次の相談.*Director｜応答次の相談/u));
    expect((await api('commands', { kind: 'message', target: 'director', text: '新しい相談' })).status).toBe(202);
    await fixture.settled();
    await vi.waitFor(() => expect(frame()).toContain('Director｜応答新しい相談'));
    // Wait for the persisted result to arrive on the same connection after the live result.
    await refresh();
    await vi.waitFor(() => expect(client.getSnapshot().items.filter((item) => item.kind === 'turn_result')).toHaveLength(3));
    expect(frame().match(/新しい相談/gu)).toHaveLength(2);
    expect(frame().match(/最初の相談/gu)).toHaveLength(2);
  } finally {
    app.unmount();
    polling.mockRestore();
  }
});

it('shows the selected Director or Manager conversation logs without mixing the histories', async () => {
  const managerId = conversationId(manager(repository));
  for (const [target, text] of [['director', '進捗の相談'], [managerId, '実装の相談']] as const) {
    expect((await api('commands', { kind: 'message', target, text })).status).toBe(202);
    await fixture.settled();
  }
  expect((await json('log?agent=director')).events).toMatchObject([
    { type: 'あなた', message: '進捗の相談' },
    { type: '応答', message: '応答 進捗の相談' },
  ]);
  const notice = { id: 'manager-progress', conversationId: managerId, message: 'Managerの通知' };
  await fixture.conversations.notification(managerId, notice, new AbortController().signal);
  const stored = await new DaemonNotifications(directory).read(notice.id);
  expect(stored?.recordedAt).toBeDefined();
  expect((await json(`log?agent=${managerId}`)).events).toMatchObject([
    { type: '通知', message: notice.message, timestamp: stored!.recordedAt },
    { type: 'あなた', message: '実装の相談' },
    { type: '応答', message: '応答 実装の相談' },
  ]);
});

it('keeps role logs readable when the daemon disconnects on worker inspection', async () => {
  const managerId = conversationId(manager(repository));
  for (const [target, text] of [['director', 'Directorの活動'], [managerId, 'Managerの活動']] as const) {
    expect((await api('commands', { kind: 'message', target, text })).status).toBe(202);
    await fixture.settled();
  }
  // Simulate the legacy parser rejecting worker_status before it can return an IPC response.
  const openDirector = vi.fn();
  const parseRequest = ConversationRequestSchema.parse.bind(ConversationRequestSchema);
  const parser = vi.spyOn(ConversationRequestSchema, 'parse').mockImplementation((input, options) => {
    const request = parseRequest(input, options);
    if (request.method === 'worker_status') throw new Error('Unsupported worker inspection');
    if (request.method === 'open' && request.params.assignment.kind === 'daemon') openDirector();
    return request;
  });
  try {
    const unavailable = await api('workers');
    expect(unavailable.status).toBe(503);
    const openedBeforeRead = openDirector.mock.calls.length;

    const current = await json('log?agent=director');
    expect(current.events).toContainEqual({ type: 'あなた', message: 'Directorの活動' });
    expect(openDirector).toHaveBeenCalledTimes(openedBeforeRead);

    const [retry, directorLog, managerLog] = await Promise.all([
      api('workers'), json('log?agent=director'), json(`log?agent=${managerId}`),
    ]);
    expect(retry.status).toBe(503);
    expect(directorLog.events).toContainEqual({ type: 'あなた', message: 'Directorの活動' });
    expect(managerLog.events).toContainEqual({ type: 'あなた', message: 'Managerの活動' });
  } finally { parser.mockRestore(); }
});

it('paginates the saved user and assistant messages together in groups of ten', async () => {
  const tui = await openTui(director);
  for (let index = 1; index <= 6; index++) {
    expect(await tui.submit({ kind: 'message', text: `質問 ${index}` })).toMatchObject({ kind: 'accepted' });
    await fixture.settled();
  }
  expect(await tui.submit({ kind: 'message', display: false, text: '記録だけを残す' })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const { conversation: latest } = await json('state?target=director');
  expect(latest.messages.map(({ text }: { text: string }) => text)).toEqual([
    '応答 質問 2',
    ...[3, 4, 5, 6].flatMap((index) => [`質問 ${index}`, `応答 質問 ${index}`]),
    '応答 記録だけを残す',
  ]);

  const { conversation: earlier } = await json(`state?target=director&beforeSequence=${latest.next!.sequence}&beforeRole=${latest.next!.reply ? 'assistant' : 'user'}`);
  expect(earlier.messages).toMatchObject([
    { role: 'user', text: '質問 1' }, { role: 'assistant', text: '応答 質問 1' }, { role: 'user', text: '質問 2' },
  ]);
  expect(earlier.next).toBeNull();
});

it('reports a standalone operation request through its owning Manager conversation', async () => {
  const store = new StandaloneInquiryStore(directory, manager(repository));
  const request = await store.create({
    kind: 'operation_request', body: '表示結果を確認する', questionType: 'humanTask',
    operation: { toolName: 'check', args: '{}', cwd: repository },
  });
  const question = createInquiry({ kind: 'question', body: '新しい表示順を使いますか？' });
  await new GoalStore(repository).create({ ...goalRecord(), questions: [question] });
  const removedManager = manager(alternateRepository);
  await new StandaloneInquiryStore(directory, removedManager).create({ body: '解除済みManagerへの質問' });
  await new DirectorManagerStateStore(directory).setFired(conversationId(removedManager), true, new AbortController().signal);

  const tui = await openTui(director);
  expect(tui.getSnapshot().items.flatMap((item) => item.kind === 'inquiry' ? [item.inquiry.question.id] : [])).toEqual([question.id]);
  const { inventory } = await json('state');
  expect(inventory.inquiries).toMatchObject([
    { kind: 'operation', body: request.body },
    { kind: 'question', body: question.body },
  ]);
  expect(inventory.goals[0]!.lane).toBe('attention');
  const selected = inventory.inquiries.find(({ kind }) => kind === 'operation')!;

  const response = await api('commands', { kind: 'inquiry', inquiry: selected.id, report: 'completed', text: '確認しました。' });
  expect(response.status, await response.clone().text()).toBe(202);
  const receipt = receiptSchema.parse(await response.json());
  expect(receipt).toMatchObject({ status: 'pending', target: conversationId(manager(repository)) });
  await fixture.settled();
  expect(await json(operationPath(receipt))).toMatchObject({ status: 'completed' });
  expect(await store.get(request.id)).toMatchObject({ status: 'answered', answer: { report: 'completed', text: '確認しました。' } });
  expect((await json('state')).inventory.inquiries.map(({ kind }: { kind: string }) => kind)).toEqual(['question']);
});

function operationPath({ target, operationId, eventId }: Omit<z.infer<typeof receiptSchema>, 'status'>): `operation?${string}` {
  return `operation?${new URLSearchParams({ target, id: operationId, eventId })}`;
}

it('retrieves a queued answer by its receipt and leaves failed answers available for retry', async () => {
  const assignment = manager(repository);
  const target = conversationId(assignment);
  const store = new StandaloneInquiryStore(directory, assignment);
  const question = await store.create({ body: '回答の保存を確認する' });
  const { inventory } = await json('state');
  const inquiry = inventory.inquiries[0]!.id;
  const answer = { kind: 'inquiry', inquiry, text: '再利用する回答' };
  const held = deferred<void>();
  executionGate = held.promise;
  const save = vi.spyOn(StandaloneInquiryStore.prototype, 'answerForPublication').mockRejectedValueOnce(new Error('Answer save failed'));
  try {
    const ordinary = await openTui(assignment);
    const normal = await ordinary.submit({ kind: 'message', text: '前の作業を実行中' });
    expect(normal.kind).toBe('accepted');
    if (normal.kind !== 'accepted') throw new Error('The first turn could not be queued');
    expect((await api(operationPath({ target, operationId: normal.operationId, eventId: normal.eventId! }))).status).toBe(404);

    const posted = await api('commands', answer);
    expect(posted.status, await posted.clone().text()).toBe(202);
    const receipt = receiptSchema.parse(await posted.json());
    expect(await json(operationPath(receipt))).toEqual({ status: 'pending' });
    expect((await api(operationPath({ ...receipt, target: 'director' }))).status).toBe(404);
    expect((await api(operationPath({ ...receipt, operationId: randomUUID() }))).status).toBe(404);
    expect((await api(operationPath({ ...receipt, eventId: randomUUID() }))).status).toBe(404);

    held.resolve();
    await fixture.settled();
    expect(await json(operationPath(receipt))).toMatchObject({ status: 'failed', message: expect.stringMatching(/\S/u) });
    expect(await store.get(question.id)).toMatchObject({ status: 'pending' });

    const retry = await api('commands', answer);
    expect(retry.status, await retry.clone().text()).toBe(202);
    await fixture.settled();
    expect(await json(operationPath(receiptSchema.parse(await retry.json())))).toMatchObject({ status: 'completed' });
    expect(await store.get(question.id)).toMatchObject({ status: 'answered', answer: { text: answer.text } });
  } finally {
    held.resolve();
    save.mockRestore();
  }
});

it.each(['standalone', 'goal'] as const)('keeps competing %s inquiry replies unconfirmed when the saved answer differs', async (scope) => {
  const assignment = manager(repository);
  const input = { kind: 'operation_request' as const, body: '同時に届いた回答を確認する', questionType: 'humanTask' as const,
    operation: { toolName: 'fixture', args: '{}', cwd: repository } };
  if (scope === 'standalone') await new StandaloneInquiryStore(directory, assignment).create(input);
  else await new GoalStore(repository).create({ ...goalRecord(), questions: [createInquiry(input)] });
  const { inventory } = await json('state');
  const inquiry = inventory.inquiries[0]!.id;
  const held = deferred<void>();
  executionGate = held.promise;
  try {
    const client = await openTui(scope === 'standalone' ? assignment : director);
    expect(await client.submit({ kind: 'message', text: '前の作業を実行中' })).toMatchObject({ kind: 'accepted' });
    const receipts = [];
    for (const answer of [{ report: 'completed', text: '保存した報告' },
      { report: 'unable', text: '保存した報告' }, { report: 'completed', text: '競合した報告' }]) {
      const response = await api('commands', { kind: 'inquiry', inquiry, ...answer });
      expect(response.status, await response.clone().text()).toBe(202);
      receipts.push(receiptSchema.parse(await response.json()));
    }
    held.resolve();
    await fixture.settled();

    const [saved, ...conflicts] = receipts;
    expect(await json(operationPath(saved!))).toMatchObject({ status: 'completed' });
    for (const receipt of conflicts) {
      expect(await json(operationPath(receipt))).toMatchObject({ status: 'unconfirmed', message: expect.stringMatching(/\S/u) });
    }
  } finally { held.resolve(); }
});

it.each(['question', 'operation_request'] as const)('checks durable %s answer storage when a turn is interrupted after saving', async (kind) => {
  const assignment = manager(repository);
  const store = new StandaloneInquiryStore(directory, assignment);
  const question = await store.create({
    kind, body: '中断した回答の保存を確認する',
    ...(kind === 'operation_request' ? { operation: { toolName: 'fixture', args: '{}', cwd: repository } } : {}),
  });
  const answer = kind === 'question' ? { text: '保存済みの回答' } : { report: 'completed' };
  const { inventory } = await json('state');
  const client = await openTui(assignment);
  const saved = deferred<void>();
  const release = deferred<void>();
  const saveAnswer = StandaloneInquiryStore.prototype.answerForPublication;
  const save = vi.spyOn(StandaloneInquiryStore.prototype, 'answerForPublication').mockImplementationOnce(async function (
    this: StandaloneInquiryStore, ...args: Parameters<typeof saveAnswer>
  ) {
    const record = await saveAnswer.apply(this, args);
    saved.resolve();
    await release.promise;
    return record;
  });
  try {
    const posted = await api('commands', { kind: 'inquiry', inquiry: inventory.inquiries[0]!.id, ...answer });
    expect(posted.status, await posted.clone().text()).toBe(202);
    const receipt = receiptSchema.parse(await posted.json());
    await saved.promise;
    await vi.waitFor(() => expect(client.getSnapshot().state?.running).toMatchObject({
      operationId: receipt.operationId, generation: expect.any(Number),
    }));
    const generation = client.getSnapshot().state?.running?.generation;
    expect(await client.submit({ kind: 'abort_turn', operationId: receipt.operationId, generation }))
      .toMatchObject({ kind: 'accepted' });
    release.resolve();
    await fixture.settled();

    const outcome = await fixture.events.readInquiryOrProposalResult(receipt.target, receipt.operationId, receipt.eventId);
    expect(outcome?.outcome?.kind).toBe('interrupted');
    expect(await store.get(question.id)).toMatchObject({ status: 'answered', answer: { text: '', ...answer } });
    expect(await json(operationPath(receipt))).toMatchObject({ status: 'saved', message: expect.stringMatching(/\S/u) });

    const get = vi.spyOn(StandaloneInquiryStore.prototype, 'get').mockRejectedValueOnce(new Error('Answer storage unavailable'));
    try {
      expect(await json(operationPath(receipt))).toMatchObject({ status: 'unconfirmed', message: expect.stringMatching(/\S/u) });
    } finally { get.mockRestore(); }
  } finally {
    release.resolve();
    save.mockRestore();
  }
});

it('checks a saved proposal result only while its Manager remains assigned', async () => {
  const assignment = manager(repository);
  const target = conversationId(assignment);
  const client = await openTui(assignment);
  const summary = { objective: '登録案を確認する', acceptanceCriteria: ['状態が分かる'], constraints: [], outOfScope: [] };
  expect(await client.submit({ kind: 'propose_summary', conversationId: target, summary })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();

  const { conversation } = await json(`state?target=${target}`);
  expect(conversation.proposal?.objective).toBe(summary.objective);
  const posted = await api('commands', { kind: 'proposal', target, revision: conversation.proposal!.revision, approve: false });
  expect(posted.status, await posted.clone().text()).toBe(202);
  const receipt = receiptSchema.parse(await posted.json());
  await fixture.settled();
  expect(await json(operationPath(receipt))).toMatchObject({ status: 'completed' });
  expect((await json(`state?target=${target}`)).conversation.proposal).toBeNull();

  await new DirectorManagerStateStore(directory).setFired(target, true, new AbortController().signal);
  expect((await api(operationPath(receipt))).status).toBe(409);
});

it('shows the Worker assignment and its validated live log, then releases the relationship', async () => {
  await dispatcher.restore();
  const task = dispatcher.pull('builtin');
  expect(task).toBeDefined();
  const runSlug = 'assigned-run';
  const parent = join(directory, 'real-worktree-parent');
  const alias = join(directory, 'worktree-parent');
  await mkdir(parent);
  await symlink(parent, alias, 'dir');
  const cloneBase = join(alias, 'clones');
  await mkdir(join(repository, '.takt'), { recursive: true });
  saveGlobalConfig({ language: 'en', autoFetch: false, worktreeDir: cloneBase });
  const worktreePath = join(cloneBase, 'fixture');
  const runDirectory = join(worktreePath, '.takt', 'runs', runSlug);
  await mkdir(join(runDirectory, 'logs'), { recursive: true });
  saveCloneMeta(repository, 'takt/fixture', worktreePath);
  const taskRecord = {
    name: task!.taskName, status: 'running', worker_name: 'builtin', run_slug: runSlug, execution_id: 'local-execution',
    worktree: true, worktree_path: worktreePath, branch: 'takt/fixture',
    created_at: '2026-11-02T10:00:00Z', started_at: '2026-11-02T10:00:00Z', completed_at: null,
  };
  const taskFile = join(repository, '.takt', 'tasks.yaml');
  await writeFile(taskFile, stringify({ tasks: [taskRecord] }));
  await writeFile(join(runDirectory, 'meta.json'), JSON.stringify({
    runSlug, task: 'internal-task-instruction', workflow: 'test-workflow', currentStep: 'build', phase: 1, status: 'running',
    startTime: '2026-11-02T10:00:00Z', reportDirectory: `.takt/runs/${runSlug}/reports`, logsDirectory: `.takt/runs/${runSlug}/logs`,
  }));
  const session = join(runDirectory, 'logs', 'session.jsonl');
  await writeFile(session, [
    { type: 'step_start', step: 'build', timestamp: '2026-11-02T10:00:00Z' },
    { type: 'phase_start', step: 'build', phase: 1, timestamp: '2026-11-02T10:00:01Z', instruction: 'internal-phase-instruction' },
  ].map((event) => JSON.stringify(event) + '\n').join(''));

  const { workers } = await json('workers');
  expect(workers).toEqual([
    { name: 'builtin', kind: 'builtin', status: 'ready', tasks: [
      { id: expect.any(String), managerId: conversationId(manager(repository)), name: task!.taskName, repository: 'project', status: 'running' },
    ] },
    { name: 'remote', kind: 'remote', status: 'disconnected', tasks: [] },
  ]);
  const selected = workers[0]!.tasks[0]!.id;
  expect(await json(`log?task=${selected}`)).toEqual({
    status: 'available', run: { workflow: 'test-workflow', currentStep: 'build', phase: 1 },
    events: [
      { type: 'phase_start', step: 'build', phase: 1, timestamp: '2026-11-02T10:00:01Z', message: '' },
      { type: 'step_start', step: 'build', timestamp: '2026-11-02T10:00:00Z', message: '' },
    ],
  });

  await appendFile(session, [
    { type: 'phase_complete', step: 'build', phase: 1, status: 'done', content: '検証が完了しました。\nsk-\u001b[31mfixture-secret-key\u001b[0m' },
    { type: 'phase_complete', step: 'build', phase: 3, content: 'internal-judgment' },
    { type: 'phase_judge_stage', step: 'build', response: 'internal-judge-response' },
    { type: 'step_complete', step: 'build', status: 'error', content: 'Superseded output', error: 'コンパイルに失敗しました。' },
    { type: 'workflow_abort', reason: '実行が中止されました。' },
  ].map((event) => JSON.stringify(event) + '\n').join(''));
  await writeFile(join(runDirectory, 'logs', 'session-provider-events.jsonl'), JSON.stringify({
    type: 'step_complete', content: 'internal-provider-event',
  }) + '\n');
  const activity = await json(`log?task=${selected}`);
  expect(activity.events?.map(({ type, message }) => [type, message])).toEqual([
    ['workflow_abort', '実行が中止されました。'],
    ['step_complete', 'コンパイルに失敗しました。'],
    ['phase_complete', ''],
    ['phase_complete', '検証が完了しました。\n[REDACTED]'],
    ['phase_start', ''],
    ['step_start', ''],
  ]);
  expect(JSON.stringify(activity)).not.toMatch(/internal-|fixture-secret-key/u);

  const logs = join(runDirectory, 'logs');
  const realLogs = join(runDirectory, 'real-logs');
  await rename(logs, realLogs);
  await symlink(realLogs, logs, 'dir');
  expect((await json(`log?task=${selected}`)).status).toBe('incomplete');
  await rm(logs);
  await rename(realLogs, logs);

  await writeFile(taskFile, stringify({ tasks: [{ ...taskRecord, execution_id: 'new-local-execution' }] }));
  expect(await json(`log?task=${selected}`)).toEqual({ status: 'unavailable' });
  const newId = (await json('workers')).workers[0]!.tasks[0]!.id;
  await writeFile(taskFile, stringify({ tasks: [{ ...taskRecord, execution_id: 'new-local-execution', worktree_path: alternateRepository }] }));
  expect(await json(`log?task=${newId}`)).toEqual({ status: 'incomplete' });

  await writeFile(taskFile, 'tasks: [invalid');
  const partial = (await json('workers')).workers[0]!.tasks[0]!;
  expect(partial).toMatchObject({ status: 'incomplete' });
  expect(await json(`log?task=${partial.id}`)).toEqual({ status: 'incomplete' });

  dispatcher.release(task!);
  expect((await json('workers')).workers[0]!.tasks).toEqual([]);
  expect(await json(`log?task=${selected}`)).toEqual({ status: 'unavailable' });
});
