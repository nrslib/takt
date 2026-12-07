import { createElement } from 'react';
import { render } from 'ink-testing-library';
import { DirectorView } from '../features/director/DirectorView.js';
import type { AssistantCliOverrides } from '../core/config/provider-resolution.js';
import { stripAnsi } from '../shared/utils/text.js';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { createConversationIpcServer } from '../features/daemon/conversationIpcServer.js';
import { connectConversationIpc } from '../features/daemon/conversationReadiness.js';
import { TaskDispatcher } from '../features/daemon/taskDispatcher.js';
import { ConversationIpcClient } from '../features/manager/conversationIpcClient.js';
import { createWebUiServer, listenWebUiServer } from '../features/web-ui/server.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { conversationId } from '../infra/conversations/identity.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { StandaloneInquiryStore } from '../infra/goals/standalone-inquiries.js';
import { GoalStore } from '../infra/goals/store.js';
import { writeDaemonOwner } from '../infra/daemon/owner.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { conversationDaemon } from './helpers/conversation-daemon.js';
import { humanTurnText } from './helpers/daemon-turn.js';
import { goalRecord } from './helpers/goal-fixtures.js';

const doubles = vi.hoisted(() => ({ ensure: vi.fn() }));
vi.mock('../features/daemon/lifecycle.js', () => ({ ensureDaemon: doubles.ensure }));
vi.mock('../infra/task/repositoryDirectory.js', async (original) => ({
  ...await original<typeof import('../infra/task/repositoryDirectory.js')>(),
  resolveGitRepositoryDirectory: (directory: string) => realpath(directory),
}));

const owner = { pid: process.pid, identity: { startTime: 'director-web-test' }, version: 'test', cliPath: '/test/cli.js' };
const director = { kind: 'daemon' } as const;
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
const executed = vi.fn<(model: string | undefined, sessionId: string | undefined) => void>();

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'takt-director-web-')));
  vi.stubEnv('TAKT_CONFIG_DIR', directory);
  clients = [];
  executed.mockClear();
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
  token = (await (await fetch(`${origin}/api/session`)).json()).token;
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

async function json(path: string) {
  const response = await api(path);
  const body = await response.json();
  expect(response.status, body.error).toBe(200);
  return body;
}

async function openTui(assignment: Parameters<typeof conversationId>[0], overrides?: AssistantCliOverrides) {
  const tui = new ConversationIpcClient(assignment, overrides, { reconnect: false });
  clients.push(tui);
  await tui.connect();
  await vi.waitFor(() => expect(tui.getSnapshot().readStatus).toBe('complete'));
  return tui;
}

it('opens Director from Viewer and protects its state and mutation APIs with the Web session', async () => {
  const viewer = await fetch(origin);
  expect(viewer.status).toBe(200);
  const link = (await viewer.text()).match(/<a[^>]*href="(\/director)"/u)?.[1];
  expect(link).toBeDefined();
  const app = await fetch(origin + link);
  expect(app.status).toBe(200);
  const script = (await app.text()).match(/<script[^>]*src="(\/director.js)"/u)?.[1];
  expect(script).toBeDefined();
  expect((await fetch(origin + script)).status).toBe(200);
  expect((await fetch(`${origin}/api/director/state`)).status).toBe(403);
  expect((await fetch(`${origin}/api/director/commands`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://other.example', 'X-TAKT-Web-Token': token },
    body: JSON.stringify({ kind: 'message', target: 'director', text: 'test' }),
  })).status).toBe(403);
});

it('sends a goal reference through the same Manager and Director conversations and rejects a mismatched Manager', async () => {
  const record = await new GoalStore(repository).create(goalRecord());
  const { inventory } = await json('state');
  const goal = inventory.goals.find(({ goalId }: { goalId: string }) => goalId === record.id);
  const managerId = conversationId(manager(repository));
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

it('keeps the model and session from the previous TUI turn when sending from Web', async () => {
  const tui = await openTui(director, { provider: 'mock', model: 'selected-in-tui' });
  expect(await tui.submit({ kind: 'message', text: 'TUIで開始' })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  expect(executed).toHaveBeenLastCalledWith('selected-in-tui', undefined);

  const response = await api('commands', { kind: 'message', target: 'director', text: 'Webで継続' });
  expect(response.status, await response.clone().text()).toBe(202);
  await fixture.settled();
  expect(executed).toHaveBeenLastCalledWith('selected-in-tui', 'test');
  expect((await fixture.store.read(conversationId(director)))?.state.session).toMatchObject({
    sessionId: 'test', agentOverrides: { provider: 'mock', model: 'selected-in-tui' },
  });

  const freshTui = await openTui(director);
  expect(await freshTui.submit({ kind: 'message', text: '既定のTUIで開始' })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  expect(executed).toHaveBeenLastCalledWith(undefined, undefined);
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

  const { conversation: earlier } = await json(`state?target=director&beforeSequence=${latest.next.sequence}&beforeRole=${latest.next.reply ? 'assistant' : 'user'}`);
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

  const { inventory } = await json('state');
  expect(inventory.inquiries).toMatchObject(expect.arrayContaining([
    expect.objectContaining({ kind: 'question', body: question.body }),
    expect.objectContaining({ kind: 'operation', body: request.body }),
  ]));
  expect(inventory.goals[0].lane).toBe('attention');
  const selected = inventory.inquiries.find(({ kind }: { kind: string }) => kind === 'operation');

  const response = await api('commands', { kind: 'inquiry', inquiry: selected.id, report: 'completed', text: '確認しました。' });
  expect(response.status, await response.clone().text()).toBe(202);
  await fixture.settled();
  expect(await store.get(request.id)).toMatchObject({ status: 'answered', answer: { report: 'completed', text: '確認しました。' } });
  expect((await json('state')).inventory.inquiries.map(({ kind }: { kind: string }) => kind)).toEqual(['question']);
});

it('shows the Worker assignment and its validated live log, then releases the relationship', async () => {
  await dispatcher.restore();
  const task = dispatcher.pull('builtin');
  expect(task).toBeDefined();
  const runSlug = 'assigned-run';
  const worktreePath = join(repository, '.takt', 'worktrees', 'fixture');
  const runDirectory = join(worktreePath, '.takt', 'runs', runSlug);
  await mkdir(join(runDirectory, 'logs'), { recursive: true });
  const taskRecord = {
    name: task!.taskName, status: 'running', worker_name: 'builtin', run_slug: runSlug, execution_id: 'local-execution',
    worktree: true, worktree_path: worktreePath, branch: 'takt/fixture',
    created_at: '2026-11-02T10:00:00Z', started_at: '2026-11-02T10:00:00Z', completed_at: null,
  };
  const taskFile = join(repository, '.takt', 'tasks.yaml');
  await writeFile(taskFile, stringify({ tasks: [taskRecord] }));
  await writeFile(join(runDirectory, 'meta.json'), JSON.stringify({
    runSlug, task: 'read file', workflow: 'test-workflow', status: 'running',
    startTime: '2026-11-02T10:00:00Z', reportDirectory: `.takt/runs/${runSlug}/reports`, logsDirectory: `.takt/runs/${runSlug}/logs`,
  }));
  await writeFile(join(runDirectory, 'logs', 'session.jsonl'), JSON.stringify({
    type: 'step_start', step: 'build', timestamp: '2026-11-02T10:00:00Z',
  }) + '\n');

  const { workers } = await json('workers');
  expect(workers).toEqual([
    { name: 'builtin', kind: 'builtin', status: 'ready', tasks: [
      { id: expect.any(String), managerId: conversationId(manager(repository)), name: task!.taskName, repository: 'project', status: 'running' },
    ] },
    { name: 'remote', kind: 'remote', status: 'disconnected', tasks: [] },
  ]);
  const selected = workers[0].tasks[0].id;
  expect(await json(`log?task=${selected}`)).toMatchObject({
    status: 'available', events: [{ type: 'step_start', step: 'build' }],
  });

  await writeFile(taskFile, stringify({ tasks: [{ ...taskRecord, execution_id: 'new-local-execution' }] }));
  expect(await json(`log?task=${selected}`)).toEqual({ status: 'unavailable' });
  const newId = (await json('workers')).workers[0].tasks[0].id;
  await writeFile(taskFile, stringify({ tasks: [{ ...taskRecord, execution_id: 'new-local-execution', worktree_path: alternateRepository }] }));
  expect(await json(`log?task=${newId}`)).toEqual({ status: 'incomplete' });

  dispatcher.release(task!);
  expect((await json('workers')).workers[0].tasks).toEqual([]);
  expect(await json(`log?task=${selected}`)).toEqual({ status: 'unavailable' });
});
