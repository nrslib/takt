import { installDaemonErrorLog, reportDaemonError } from '../infra/daemon/diagnostics.js';
import { DaemonLogger } from '../infra/daemon/logger.js';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import * as spawnModule from '../shared/utils/spawn.js';
import { createTurnProcessHost } from '../features/daemon/turnProcessHost.js';
import type { DaemonProcessMessage } from '../core/daemon/processProtocol.js';
import { DAEMON_SAVE_RETRY_DELAYS_MS, DAEMON_SAVE_TIMEOUT_MS } from '../core/daemon/io.js';
import type { ConversationChange, InquiryNotice, RuntimeMessage, TurnResult, TurnStart } from '../core/daemon/messages.js';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import * as files from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskDispatcher } from '../features/daemon/taskDispatcher.js';
import { PreparedGoalPrNotices } from '../features/daemon/preparedGoalPrNotice.js';
import * as prStatusModule from '../infra/github/pr-status.js';
import { GithubAccountUnavailableError } from '../infra/github/account-context.js';
import type { DirectorNotificationDelivery } from '../features/director/notificationDelivery.js';
import * as slackPorts from '../features/daemon/slackPorts.js';
import * as slackClient from '../infra/slack/client.js';
import * as watcherModule from '../features/daemon/watchers/index.js';
import * as patrolModule from '../features/daemon/patrols.js';
import { WatchGoalReader, type WatchGoal } from '../features/daemon/watchers/goalReader.js';
import * as workspaceRegistry from '../infra/config/global/workspaceRegistry.js';
import { createDaemonDispatcher } from '../features/daemon/dispatcher.js';
import { createDaemonStateRequests } from '../features/daemon/stateRequests.js';
import { startDaemon } from '../features/daemon/runDaemon.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { WatchObservations } from '../features/daemon/watchers/observations.js';
import { FileWatchRecords } from '../infra/daemon/watchRecords.js';
import { startDirectoryWatcher } from '../features/daemon/watchers/directories.js';
import { readWatchTasks } from '../features/daemon/watchers/state.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { DaemonNotifications, managerResultNotificationId } from '../infra/daemon/notifications.js';
import { DaemonPersistedFiles } from '../infra/daemon/persistedFiles.js';
import * as daemonPrivateFiles from '../infra/daemon/privateFile.js';
import { FileDaemonWatchSource } from '../features/daemon/watchSource.js';
import { createWatchSource } from './helpers/daemon-watch-source.js';
import { receiveInboxChange, restoreLegacyConversations } from '../features/daemon/inbox.js';
import type { TurnOutcome } from '../core/daemon/messages.js';
import { projectKey } from '../features/daemon/routing.js';
import { ControlledTurnRunner, deferred, input, accepted } from './helpers/controlledDaemon.js';
import { conversationRecord, directorConversationRecord } from './helpers/conversation-fixtures.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import type { Goal } from '../infra/goals/schema.js';
import { EpicStore } from '../infra/epics/store.js';
import { epicReason } from '../features/manager/directorGoalRegistrationRecovery.js';
import { epicRecord } from './helpers/epic-fixtures.js';
import type { PortOutput } from '../features/manager/conversationPort.js';
import { createTurnProcessRuntime } from '../features/daemonTurn/processRuntime.js';
import { TurnConversationState } from '../features/daemonTurn/conversationState.js';
import type { PreparedConversationRuntime } from '../features/manager/conversationRuntime.js';
import { createConversationTurnService } from '../features/manager/conversationService.js';
import { WatchChecks } from '../features/daemon/watchers/checks.js';
import { saveManagerEvent } from '../infra/goals/events.js';
import { StandaloneInquiryStore } from '../infra/goals/standalone-inquiries.js';
import * as autoRun from '../features/manager/autoRun.js';
import { parseDaemonProcessMessage, parseTurnProcessMessage } from '../core/daemon/processProtocol.js';
import { inquiryAnswerEvent } from '../features/daemon/inquiryAnswerEvent.js';
import { EventRecordSchema } from '../infra/daemon/eventRecord.js';
import * as watchLoop from '../features/daemon/watchers/loop.js';
import { DaemonConversations } from '../features/daemon/conversationState.js';
import { createTurnBusiness } from '../features/daemonTurn/turnBusiness.js';
import * as providers from '../infra/providers/index.js';
import type { ProviderAgent } from '../infra/providers/types.js';
import { makeProvider } from './test-helpers.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { makeGoalRequest } from '../features/manager/goalProposalRequest.js';
import * as repositoryDirectory from '../infra/task/repositoryDirectory.js';
import { getLabel } from '../shared/i18n/index.js';

const turnData = (prompt: string) => JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2));
const ipc = vi.hoisted(() => ({ initializingCount: 0 }));
vi.mock('../features/daemon/conversationIpcServer.js', () => ({ createConversationIpcServer: async () => ({
  get initializingCount() { return ipc.initializingCount; }, stopAccepting() {}, async close() {},
}) }));
vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof files>() }));
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
  // 会話・イベントの検証では、タスク実行用の子プロセスを起動しない。
  vi.spyOn(TaskDispatcher.prototype, 'dispatch').mockResolvedValue(undefined);
});
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); }
});

async function fixture(seed?: (directory: string, repository: string) => Promise<void>) {
  const directory = getGlobalConfigDir();
  const repository = join(directory, 'repository');
  await mkdir(join(repository, '.takt'), { recursive: true });
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  await seed?.(directory, repository);
  // 実IPCと同様、接続準備からattachment登録までを初期化中として扱う。
  ipc.initializingCount++;
  try {
    const runner = new ControlledTurnRunner();
    const daemon = await startDaemon({ configDirectory: directory, owner: { pid: process.pid, identity: { startTime: 'fixture' }, version: 'test', cliPath: '/daemon.js' },
      tokens: undefined, signal: new AbortController().signal, runnerFactory(bus) { runner.bus = bus; return runner; } });
    cleanups.push(daemon.close);
    await daemon.watchers.drain();
    await daemon.watchers.close();
    const assignment = { kind: 'repository' as const, repositoryDirectory: repository };
    await daemon.conversations.ensure(assignment);
    const id = conversationId(assignment);
    const outputs: PortOutput[] = [];
    const opened = await daemon.input.open({ conversationId: id, assignment, speaker: { namespace: 'local', id: 'operator' },
      binding: { port: 'tui', key: 'fixture', counterpart: { namespace: 'local', id: 'operator' } } }, {
      async deliver(_id, output) { outputs.push(output); return { kind: 'delivered' }; },
    });
    opened.read.cancel();
    const post = (name: string, lane: 'human' | 'other' = 'human') => daemon.dispatcher.accept(input(name, id, lane));
    return { ...daemon, directory, repository, runner, id, opened, post, outputs };
  } finally { ipc.initializingCount--; }
}

async function failDaemonWrite(directory: string, matches: (path: string) => boolean,
  phase: 'file sync' | 'directory sync' | 'lock release' | 'temporary cleanup') {
  const { rename, open, unlink } = await vi.importActual<typeof files>('node:fs/promises');
  const failure = Object.assign(new Error(`Daemon ${phase} failed`), { code: 'EIO' });
  const fail = vi.fn(() => { throw failure; });
  let publication: { target: string; temporary: string } | undefined;
  let synchronized = process.platform === 'win32';
  vi.spyOn(files, 'rename').mockImplementation(async (source, target) => {
    await rename(source, target);
    if (publication === undefined && matches(String(target))) {
      publication = { target: String(target), temporary: String(source) };
    }
  });
  vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    const path = String(args[0]);
    if (phase === 'file sync' && dirname(path) === directory && basename(path).startsWith('.takt-private-')) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (fail.mock.calls.length === 0) fail();
        await sync();
      };
    } else if (publication !== undefined && path === directory && args[1] === 'r') {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (phase === 'directory sync' && fail.mock.calls.length === 0) fail();
        await sync();
        synchronized = true;
      };
    }
    return handle;
  });
  vi.spyOn(files, 'unlink').mockImplementation(async (path) => {
    if (publication !== undefined && synchronized && fail.mock.calls.length === 0
      && ((phase === 'temporary cleanup' && path === publication.temporary)
        || (phase === 'lock release' && path === `${publication.target}.lock`))) fail();
    await unlink(path);
  });
  return { fail, failure };
}

it.each(['lock release', 'file sync'] as const)('opens a new Manager conversation after a one-time %s failure', async (phase) => {
  const f = await fixture();
  const repository = join(f.directory, 'second-repository');
  await mkdir(repository);
  await registerProject({ globalConfigDirectory: f.directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  const assignment = { kind: 'repository' as const, repositoryDirectory: repository };
  const id = conversationId(assignment);
  const directory = join(f.directory, 'conversations');
  const path = join(directory, `${id}.json`);
  const { fail, failure } = await failDaemonWrite(directory, (target) => target === path, phase);
  const speaker = { namespace: 'local', id: 'operator' };
  const open = () => f.input.open({ conversationId: id, assignment, speaker,
    binding: { port: 'tui', key: 'new-manager', counterpart: speaker } }, {
    async deliver() { return { kind: 'delivered' }; },
  });
  if (phase === 'file sync') {
    await expect(open()).rejects.toBe(failure);
    expect(await new ConversationStateStore(f.directory).read(id)).toBeUndefined();
  }
  const opened = await open();
  const snapshot = await f.dispatcher.snapshot(id);
  expect(snapshot.turnState.version).toBe(0);
  snapshot.cancel();
  opened.read.cancel();
  expect(fail).toHaveBeenCalledOnce();

  const submit = (message: string) => f.input.submit({ attachmentId: opened.attachmentId, requestId: message, speaker,
    command: { kind: 'message', text: message } });
  const first = await submit('first');
  const next = await submit('next');
  if (first.kind !== 'accepted' || next.kind !== 'accepted') throw new Error('Expected both messages to be accepted');
  for (const [index, receipt] of [first, next].entries()) {
    await f.dispatcher.drain();
    const call = f.runner.calls[index]!;
    expect(call.turn.operationId).toBe(receipt.operationId);
    const reply = await f.dispatcher.request(call.turn, { kind: 'save_conversation', change: {
      operationId: `save-${index}`, expectedVersion: index, interruptedMessage: `saved-${index}`,
    } }, call.signal);
    expect(reply).toEqual({ kind: 'state_saved', version: index + 1, duplicate: false });
    await f.runner.finish(call);
  }
  await f.dispatcher.drain();
  expect((await new ConversationStateStore(f.directory).read(id))?.state).toMatchObject({
    version: 2, interruptedMessage: 'saved-1',
  });
  expect(await new FileEventStore(f.directory).readTurns(id)).toEqual([first, next].map((receipt, index) => ({
    operationId: receipt.operationId, acceptedSequence: receipt.acceptedSequence, pending: false,
    message: index === 0 ? 'first' : 'next', outcome: { kind: 'completed',
      result: { kind: 'reply', message: receipt.eventId } },
  })));
});

it.each(['lock release', 'file sync'] as const)('handles a one-time %s failure during the Manager pre-execution save', async (phase) => {
  const f = await fixture();
  vi.spyOn(autoRun, 'ensureManagerRun').mockResolvedValue(undefined);
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  const directory = join(f.directory, 'conversations');
  const { fail } = await failDaemonWrite(directory, (path) => path === join(directory, `${f.id}.json`), phase);
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>().mockResolvedValue({
    message: 'Manager reply', summary: null, sessionId: 'manager-session', assignment: undefined,
  });
  const service = createConversationTurnService(f.directory, { async resolve() {
    return { provider: 'mock', model: null, language: 'en', contextKey: 'manager-save', executor: { execute } };
  }, async close() {} });
  const receipts = [];
  let version = 0;
  for (const [index, message] of ['first', 'next'].entries()) {
    const receipt = await f.post(message);
    accepted(receipt);
    receipts.push(receipt);
    await f.dispatcher.drain();
    const call = f.runner.calls[index]!;
    expect(call.turn.operationId).toBe(receipt.operationId);
    expect(call.input.state.version).toBe(version);
    const request = vi.fn((value: Parameters<typeof f.dispatcher.request>[1]) => f.dispatcher.request(call.turn, value, call.signal));
    const outcome = await service.execute(call.input, { signal: call.signal, progress() {}, request });
    const saves = request.mock.calls.flatMap(([value], offset) => value.kind === 'save_conversation'
      ? [{ change: value.change, reply: request.mock.results[offset]!.value }] : []);
    if (index === 1 && phase === 'lock release') expect(saves).toEqual([]);
    else expect(saves.length).toBeGreaterThan(0);
    await f.runner.finish(call, outcome);
    if (index === 0 && phase === 'file sync') {
      await expect(saves[0]!.reply).rejects.toMatchObject({ code: 'EIO' });
      expect(outcome).toMatchObject({ kind: 'completed', result: { kind: 'error' } });
      expect(execute).not.toHaveBeenCalled();
      expect((await new ConversationStateStore(f.directory).read(f.id))?.state.version).toBe(0);
    } else {
      for (const { change, reply } of saves) {
        expect(change.expectedVersion).toBe(version);
        await expect(reply).resolves.toEqual({ kind: 'state_saved', version: ++version, duplicate: false });
      }
      expect(outcome).toMatchObject({ kind: 'completed', result: { kind: 'reply', message: 'Manager reply' },
        change: { expectedVersion: version } });
      version++;
    }
  }
  await f.dispatcher.drain();
  expect(fail).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledTimes(phase === 'lock release' ? 2 : 1);
  expect((await new ConversationStateStore(f.directory).read(f.id))?.state).toMatchObject({
    version, session: { sessionId: 'manager-session' },
  });
  const turns = await new FileEventStore(f.directory).readTurns(f.id);
  expect(turns.map(({ operationId, acceptedSequence, outcome }) => ({ operationId, acceptedSequence,
    kind: outcome?.kind === 'completed' ? outcome.result.kind : undefined }))).toEqual(receipts.map((receipt, index) => ({
    operationId: receipt.operationId, acceptedSequence: receipt.acceptedSequence,
    kind: index === 0 && phase === 'file sync' ? 'error' : 'reply',
  })));
});

async function stopWithUnsettledTurn(daemon: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  await expect(daemon.close()).rejects.toMatchObject({
    errors: [expect.objectContaining({
      errors: [expect.objectContaining({ message: 'Unsettled turns remain at shutdown' })],
    })],
  });
  cleanups.splice(cleanups.indexOf(daemon.close), 1);
}

it('releases fixture initialization protection after both successful and failed opens', async () => {
  const f = await fixture();
  expect(ipc.initializingCount).toBe(0);
  await f.close();
  const closed = vi.spyOn(ControlledTurnRunner.prototype, 'close');
  const failure = new Error('snapshot unavailable');
  vi.spyOn(DaemonConversations.prototype, 'snapshot').mockRejectedValueOnce(failure);
  await expect(fixture()).rejects.toBe(failure);
  expect(ipc.initializingCount).toBe(0);
  await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce(), { timeout: 3000 });
});

it.each([true, false])('tries unsaved completed tools once during idle shutdown (save recovers=%s)', async (recovers) => {
  const logged: string[] = [];
  const restore = installDaemonErrorLog(async (message) => { logged.push(message); });
  cleanups.push(async () => { restore(); });
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const startLoop = watchLoop.startWatchLoop;
  let checkIdle!: () => Promise<void>;
  vi.spyOn(watchLoop, 'startWatchLoop').mockImplementation((interval, check, onError) => {
    if (interval !== 500) return startLoop(interval, check, onError);
    checkIdle = () => check(new AbortController().signal);
    return { wake() {}, async drain() {}, async close() {} };
  });
  const f = await fixture();
  const toolEvent = (call: Awaited<ReturnType<typeof f.runner.started>>, event: { type: 'tool_use'; data: { id: string; tool: string; input: Record<string, unknown> } }
    | { type: 'tool_result'; data: { id: string; content: string; isError: boolean } }) => f.dispatcher.post({ kind: 'turn_progress', turn: call.turn,
    message: { kind: 'tool_event', eventId: randomUUID(), event: { ...event, toolActivity: { callId: 'call', operationId: call.turn.operationId, generation: call.turn.generation } } } });
  accepted(await f.post('failed-history'));
  const first = await f.runner.started(1);
  await toolEvent(first, { type: 'tool_use', data: { id: 'tool', tool: 'Read', input: { file_path: 'retained.ts' } } });
  const failure = new Error('History unavailable');
  const append = vi.spyOn(f.conversations.store, 'appendCompletedTool').mockRejectedValueOnce(failure);
  if (!recovers) append.mockRejectedValue(failure);
  await toolEvent(first, { type: 'tool_result', data: { id: 'tool', content: 'retained', isError: false } });
  await f.runner.finish(first); await f.dispatcher.drain();
  f.input.detach(f.opened.attachmentId);
  const reopened = await f.input.open({ conversationId: f.id, assignment: { kind: 'repository', repositoryDirectory: f.repository },
    speaker: { namespace: 'local', id: 'operator' }, binding: { port: 'tui', key: 'reconnect', counterpart: { namespace: 'local', id: 'operator' } } },
  { async deliver() { return { kind: 'delivered' }; } });
  const histories = [];
  for await (const item of reopened.read.items) if (item.kind === 'tool_history') histories.push(item.history);
  reopened.read.complete(); f.input.detach(reopened.attachmentId);
  expect(histories).toMatchObject([{ history: { entries: [{ status: 'success', input: { file_path: 'retained.ts' } }] } }]);
  expect(await new ConversationStateStore(f.directory).readToolHistories(f.id)).toEqual([]);
  now += 500; await checkIdle();
  await vi.waitFor(() => expect(f.runner.closed).toBe(true), { timeout: 3000 });
  await f.close();
  expect(append).toHaveBeenCalledTimes(2);
  const restarted = await new ConversationStateStore(f.directory).readToolHistories(f.id);
  if (recovers) {
    expect(restarted).toMatchObject([{ operationId: first.turn.operationId,
      history: { entries: [{ status: 'success', input: { file_path: 'retained.ts' } }] } }]);
    expect(restarted.flatMap((history) => history.history.entries)).toHaveLength(1);
  } else expect(restarted).toEqual([]);
  expect(logged.filter((message) => message === failure.message)).toHaveLength(recovers ? 1 : 2);
  await f.stopped;
});

it.each([0, 1])('compares idle shutdown during snapshot preparation with %s initializing connections', async (initializing) => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const startLoop = watchLoop.startWatchLoop;
  let checkIdle!: () => Promise<void>;
  vi.spyOn(watchLoop, 'startWatchLoop').mockImplementation((interval, check, onError) => {
    if (interval !== 500) return startLoop(interval, check, onError);
    checkIdle = () => check(new AbortController().signal);
    return { wake() {}, async drain() {}, async close() {} };
  });
  for (let round = 0; round < 2; round++) {
    const directory = getGlobalConfigDir();
    const repository = join(directory, 'repository');
    await mkdir(join(repository, '.takt'), { recursive: true });
    await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
    const runner = new ControlledTurnRunner();
    const daemon = await startDaemon({ configDirectory: directory,
      owner: { pid: process.pid, identity: { startTime: 'fixture' }, version: 'test', cliPath: '/daemon.js' },
      tokens: undefined, signal: new AbortController().signal, runnerFactory(bus) { runner.bus = bus; return runner; } });
    cleanups.push(daemon.close);
    await daemon.watchers.drain();
    await daemon.watchers.close();
    const assignment = { kind: 'repository' as const, repositoryDirectory: repository };
    await daemon.conversations.ensure(assignment);
    const reached = deferred<void>();
    const resume = deferred<void>();
    const snapshot = daemon.dispatcher.snapshot.bind(daemon.dispatcher);
    vi.spyOn(daemon.dispatcher, 'snapshot').mockImplementation(async (id, request) => {
      reached.resolve();
      await resume.promise;
      return snapshot(id, request);
    });
    const opening = daemon.input.open({ conversationId: conversationId(assignment), assignment,
      speaker: { namespace: 'local', id: 'operator' },
      binding: { port: 'tui', key: 'fixture', counterpart: { namespace: 'local', id: 'operator' } } },
    { async deliver() { return { kind: 'delivered' }; } }).then(
      (opened) => ({ opened }), (error: unknown) => ({ error }));
    try {
      await reached.promise;
      ipc.initializingCount = initializing;
      expect(daemon.input.attachmentCount).toBe(0);
      now += 500;
      await checkIdle();
      resume.resolve();
      const result = await opening;
      if (initializing === 0) {
        expect(result).toMatchObject({ error: { code: 'shutting_down' } });
      } else {
        if (!('opened' in result)) throw result.error;
        expect(runner.closed).toBe(false);
        expect(daemon.input.attachmentCount).toBe(1);
        result.opened.read.cancel();
        daemon.input.detach(result.opened.attachmentId);
      }
      ipc.initializingCount = 0;
      await checkIdle();
      await daemon.close();
      expect(runner.closed).toBe(true);
    } finally { resume.resolve(); ipc.initializingCount = 0; }
  }
});

it.each([
  { source: 'tui' as const, body: 'Which goal should handle this event?', text: 'Use the export goal' },
  { source: 'tui' as const, body: 'Q'.repeat(128 * 1024), text: 'Use the export goal' },
  { source: 'tui' as const, body: 'Q'.repeat(128 * 1024), text: 'A'.repeat(128 * 1024) },
  { source: 'slack' as const, body: '問'.repeat(128 * 1024), text: 'Use the export goal' },
  { source: 'slack' as const, body: '問'.repeat(128 * 1024), text: '答'.repeat(128 * 1024) },
])('delivers a saved standalone $source answer through the inbox, event store and IPC to the manager executor ($body.length/$text.length characters)', async ({ source, body, text }) => {
  const f = await fixture();
  vi.spyOn(autoRun, 'ensureManagerRun').mockResolvedValue(undefined);
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  const owner = { kind: 'repository' as const, repositoryDirectory: f.repository };
  const store = new StandaloneInquiryStore(f.directory, owner);
  const question = await store.create({ body,
    operation: { toolName: 'takt_ask_standalone_question', args: '{}', cwd: f.repository } });
  const before = await f.conversations.snapshot(f.id, { toolHistory: false });
  const pending = [];
  for await (const item of before.items) if (item.kind === 'inquiry') pending.push(item.inquiry.question.id);
  before.complete();
  expect(pending).toContain(question.id);
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>().mockResolvedValue({
    message: 'Answer received', summary: null, sessionId: 'answer-session', assignment: undefined,
  });
  const service = createConversationTurnService(f.directory, { async resolve() {
    return { provider: 'mock', model: null, language: 'en', contextKey: 'standalone-answer', executor: { execute } };
  }, async close() {} });
  const perform = async (call: Awaited<ReturnType<typeof f.runner.started>>, turnInput = call.input) => {
    const outcome = await service.execute(turnInput, { signal: call.signal, progress() {},
      request: (request) => f.dispatcher.request(call.turn, request, call.signal) });
    await f.runner.finish(call, outcome);
    return outcome;
  };

  accepted(await f.dispatcher.accept({ ...input('standalone-answer', f.id), source,
    event: { kind: 'inquiry_answer', command: { kind: 'answer_question', target: { goalId: null, owner },
      questionId: question.id, answer: { text }, source } } }));
  expect(await perform(await f.runner.started(1))).toMatchObject({ kind: 'completed', result: { kind: 'answer_saved', answerSaved: true } });
  expect(execute).not.toHaveBeenCalled();
  const saved = await store.get(question.id);
  expect(saved).toMatchObject({ status: 'answered', answer: { text, source } });
  const files = new DaemonPersistedFiles(f.directory);
  const inbox = await files.inboxDirectory(f.repository);
  const names = await readdir(inbox);
  expect(names).toHaveLength(1);
  const errors = vi.fn();
  const watcher = startDirectoryWatcher({
    targets: async () => [{ targetId: f.repository, conversationId: f.id, kind: 'inbox', directory: inbox, generation: 'answer' }],
    changed: (change) => receiveInboxChange(change, files, f.conversations, f.dispatcher), onError: errors,
  });
  cleanups.push(watcher.close);
  await watcher.drain();
  expect(errors).not.toHaveBeenCalled();
  await watcher.close();
  const turn = await f.runner.started(2);
  const expected = inquiryAnswerEvent(question.id, saved.answer!, question.body);
  expect(turn.input.event.event).toEqual(expected);
  const restored = await new FileEventStore(f.directory).restore();
  const storedEvents = [];
  for await (const record of restored.pending) storedEvents.push(record.event.event);
  expect(storedEvents).toContainEqual(expected);
  const message = parseDaemonProcessMessage(JSON.parse(JSON.stringify({ protocolVersion: 1, launchId: 'standalone-answer',
    kind: 'start_turn', input: turn.input })), 'standalone-answer');
  if (message.kind !== 'start_turn') throw new Error('Expected a manager turn');
  expect(await perform(turn, message.input)).toMatchObject({ kind: 'completed', result: { kind: 'reply', message: 'Answer received' } });
  expect(execute).toHaveBeenCalledOnce();
  expect(turnData(execute.mock.calls[0]![0].prompt)).toEqual({ goalId: null, ...expected.inquiryAnswer });
  expect(await readdir(inbox)).toEqual([]);
  const after = await f.conversations.snapshot(f.id, { toolHistory: false });
  const remaining = [];
  for await (const item of after.items) if (item.kind === 'inquiry') remaining.push(item.inquiry.question.id);
  after.complete();
  expect(remaining).not.toContain(question.id);
});

it.each([
  { publication: 'saved' as const, body: 'Q'.repeat(128 * 1024), text: 'Export' },
  { publication: 'saved' as const, body: 'Q'.repeat(128 * 1024), text: 'A'.repeat(128 * 1024) },
  { publication: 'pending' as const, body: 'Which goal?', text: 'Export' },
  { publication: 'pending' as const, body: '問'.repeat(128 * 1024), text: 'Export' },
])('delivers a $publication repository answer across daemon startup ($body.length/$text.length characters)', async ({ publication, body, text }) => {
  vi.spyOn(autoRun, 'ensureManagerRun').mockResolvedValue(undefined);
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  const f = await fixture(async (directory, repository) => {
    const store = new StandaloneInquiryStore(directory, { kind: 'repository', repositoryDirectory: repository });
    const question = await store.create({ body });
    const saved = await store.answerForPublication(question.id, { text }, 'tui');
    if (publication === 'saved') {
      saveManagerEvent(repository, { kind: 'answer', goalId: null, questionId: question.id, questionBody: body, answer: saved.answer! });
      await store.markAnswerPublished(question.id);
    }
  });
  const files = new DaemonPersistedFiles(f.directory);
  const inbox = await files.inboxDirectory(f.repository);
  const errors = vi.fn();
  const watcher = startDirectoryWatcher({
    targets: async () => [{ targetId: f.repository, conversationId: f.id, kind: 'inbox', directory: inbox, generation: 'answer' }],
    changed: (change) => receiveInboxChange(change, files, f.conversations, f.dispatcher), onError: errors,
  });
  cleanups.push(watcher.close);
  await watcher.drain();
  expect(errors).not.toHaveBeenCalled();
  await watcher.close();
  const [question] = await new StandaloneInquiryStore(f.directory, { kind: 'repository', repositoryDirectory: f.repository }).list();
  expect(question!.answerPublicationPending).toBeUndefined();
  const turn = await f.runner.started(1);
  const expected = inquiryAnswerEvent(question!.id, question!.answer!, body);
  expect(turn.input.event.event).toEqual(expected);
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>().mockResolvedValue({
    message: 'Answer received', summary: null, sessionId: 'startup-answer', assignment: undefined,
  });
  const service = createConversationTurnService(f.directory, { async resolve() {
    return { provider: 'mock', model: null, language: 'en', contextKey: 'startup-answer', executor: { execute } };
  }, async close() {} });
  const message = parseDaemonProcessMessage(JSON.parse(JSON.stringify({ protocolVersion: 1, launchId: 'startup-answer',
    kind: 'start_turn', input: turn.input })), 'startup-answer');
  if (message.kind !== 'start_turn') throw new Error('Expected a manager turn');
  const outcome = await service.execute(message.input, { signal: turn.signal, progress() {},
    request: (request) => f.dispatcher.request(turn.turn, request, turn.signal) });
  await f.runner.finish(turn, outcome);
  expect(turnData(execute.mock.calls[0]![0].prompt)).toEqual({ goalId: null, ...expected.inquiryAnswer });
  expect(await readdir(inbox)).toEqual([]);
});

it.each([
  { source: 'tui' as const, restart: false },
  { source: 'slack' as const, restart: false },
  { source: 'tui' as const, restart: true },
  { source: 'slack' as const, restart: true },
])('deduplicates a repository $source answer published before its receipt is recorded (restart=$restart)', async ({ source, restart }) => {
  const watchers = vi.spyOn(watcherModule, 'startDaemonWatchers').mockImplementation(() => ({
    changed() {}, async drain() {}, async close() {},
  }));
  let f = await fixture();
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  const owner = { kind: 'repository' as const, repositoryDirectory: f.repository };
  const store = new StandaloneInquiryStore(f.directory, owner);
  const questionInput = { body: 'Which goal?',
    operation: { toolName: 'takt_ask_standalone_question', args: '{}', cwd: f.repository } };
  const question = await store.create(questionInput);
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>().mockResolvedValue({
    message: 'Answer received', summary: null, sessionId: 'answer-session', assignment: undefined,
  });
  const service = createConversationTurnService(f.directory, { async resolve() {
    return { provider: 'mock', model: null, language: 'en', contextKey: 'answer-retry', executor: { execute } };
  }, async close() {} });
  const perform = async (call: Awaited<ReturnType<typeof f.runner.started>>) => {
    const outcome = await service.execute(call.input, { signal: call.signal, progress() {},
      request: (request) => f.dispatcher.request(call.turn, request, call.signal) });
    await f.runner.finish(call, outcome);
    return outcome;
  };
  const files = new DaemonPersistedFiles(f.directory);
  const inbox = await files.inboxDirectory(f.repository);
  const target = { targetId: f.repository, conversationId: f.id, kind: 'inbox' as const, directory: inbox, generation: 'answer' };
  const receive = async (name: string) => {
    const receipts = vi.spyOn(f.dispatcher, 'accept');
    await receiveInboxChange({ target, path: join(inbox, name), removed: false, generation: 'answer', value: {} },
      files, f.conversations, f.dispatcher);
    const receipt = await receipts.mock.results.at(-1)!.value;
    receipts.mockRestore();
    return receipt;
  };
  const finishAnswers = async () => {
    await f.dispatcher.drain();
    for (const call of f.runner.calls) if (!call.finished) await perform(call);
    await f.dispatcher.drain();
  };
  const reached = deferred<void>();
  const release = deferred<void>();
  const mark = vi.spyOn(StandaloneInquiryStore.prototype, 'markAnswerPublished').mockImplementationOnce(async () => {
    reached.resolve();
    await release.promise;
    if (restart) throw new Error('Publication receipt interrupted');
    return store.markAnswerPublished(question.id);
  });
  accepted(await f.dispatcher.accept({ ...input('answer-before-receipt', f.id), source,
    event: { kind: 'inquiry_answer', command: { kind: 'answer_question', target: { goalId: null, owner },
      questionId: question.id, answer: { text: 'Export' }, source } } }));
  const answering = perform(await f.runner.started(1));
  try {
    await reached.promise;
    expect((await store.get(question.id)).answerPublicationPending).toBe(true);
    const [original] = await readdir(inbox);
    expect(original).toBeDefined();
    const firstReceipt = await receive(original!);
    if (restart) {
      release.resolve();
      expect(await answering).toMatchObject({ kind: 'completed', result: { kind: 'error', answerSaved: true } });
      await finishAnswers();
      expect(execute).toHaveBeenCalledOnce();
      await f.close();
      f = await fixture();
    }
    await watchers.mock.calls.at(-1)![0].source.inquiries();
    const [retry] = await readdir(inbox);
    expect(retry).toBeDefined();
    expect(retry).not.toBe(original);
    const retryReceipt = await receive(retry!);
    if (!restart) {
      release.resolve();
      expect(await answering).toMatchObject({ kind: 'completed', result: { kind: 'answer_saved', answerSaved: true } });
    }
    await finishAnswers();
    const saved = await store.get(question.id);
    const expected = { goalId: null, ...inquiryAnswerEvent(question.id, saved.answer!, question.body).inquiryAnswer };
    expect.soft(execute.mock.calls.map(([value]) => turnData(value.prompt))).toEqual([expected]);
    expect.soft(retryReceipt).toEqual(firstReceipt);
    expect(saved.answerPublicationPending).toBeUndefined();
    expect(await readdir(inbox)).toEqual([]);

    const other = await store.create(questionInput);
    expect(other.id).not.toBe(question.id);
    const answered = await store.answerForPublication(other.id, { text: 'Export' }, source);
    await watchers.mock.calls.at(-1)![0].source.inquiries();
    const [next] = await readdir(inbox);
    expect(await receive(next!)).not.toEqual(firstReceipt);
    await finishAnswers();
    expect(execute.mock.calls.map(([value]) => turnData(value.prompt))).toEqual([expected,
      { goalId: null, ...inquiryAnswerEvent(other.id, answered.answer!, other.body).inquiryAnswer }]);
  } finally {
    release.resolve();
    await answering;
    mark.mockRestore();
  }
});

const savedGoalAnswer = (text: string) => ({ answeredBy: 'human' as const, text, source: 'tui' as const, answeredAt: '2026-11-08T12:00:00Z' });
const goalWithQuestion = (questionId: string, body: string, answerText: string): Goal => ({ ...goalRecord(),
  questions: [{ id: questionId, recipient: 'human' as const, body, status: 'answered' as const, answer: savedGoalAnswer(answerText) }] });

async function goalAnswerFixture(...goals: Goal[]) {
  vi.spyOn(patrolModule, 'startManagerPatrols').mockReturnValue({ wake() {}, async drain() {}, async close() {} });
  vi.spyOn(watcherModule, 'startDaemonWatchers').mockImplementation(() => ({ changed() {}, async drain() {}, async close() {} }));
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  vi.spyOn(autoRun, 'ensureManagerRun').mockResolvedValue(undefined);
  return fixture(async (_directory, repository) => {
    for (const goal of goals) {
      const directory = join(repository, '.takt', 'goals', goal.id);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'goal.json'), JSON.stringify(goal));
    }
  });
}

function goalAnswerReceiver(f: Awaited<ReturnType<typeof fixture>>, files: DaemonPersistedFiles, inbox: string) {
  const target = { targetId: f.repository, conversationId: f.id, kind: 'inbox' as const, directory: inbox, generation: 'answer' };
  return (name: string) => receiveInboxChange({ target, path: join(inbox, name), removed: false, generation: 'answer', value: {} },
    files, f.conversations, f.dispatcher);
}

function goalAnswerService(directory: string, execute: PreparedConversationRuntime['executor']['execute']) {
  return createConversationTurnService(directory, { async resolve() {
    return { provider: 'mock', model: null, language: 'en', contextKey: 'goal-answer', executor: { execute } };
  }, async close() {} });
}

const pendingAnswerFailures = [
  { owner: 'goal', phase: 'temporary cleanup' },
  { owner: 'standalone', phase: 'temporary cleanup' },
  { owner: 'goal', phase: 'directory sync' },
  { owner: 'standalone', phase: 'directory sync' },
] as const;
it.each(pendingAnswerFailures.filter(({ phase }) => phase !== 'directory sync' || process.platform !== 'win32'))(
  'publishes a pending $owner answer across watcher cycles after one $phase failure', async ({ owner, phase }) => {
  const body = 'Which output format?';
  const answer = savedGoalAnswer('CSV');
  const goalQuestionId = randomUUID();
  const goal = goalWithQuestion(goalQuestionId, body, answer.text);
  const f = owner === 'goal' ? await goalAnswerFixture({
    ...goal, questions: [{ ...goal.questions![0]!, answerPublicationPending: true }],
  }) : await goalAnswerFixture();
  const persisted = new DaemonPersistedFiles(f.directory);
  const store = new StandaloneInquiryStore(f.directory, { kind: 'repository', repositoryDirectory: f.repository });
  let questionId: string = goalQuestionId;
  if (owner === 'standalone') {
    const question = await store.create({ body });
    questionId = question.id;
    await store.answerForPublication(questionId, { text: answer.text }, 'tui');
  }
  const readQuestion = async () => owner === 'standalone' ? store.get(questionId)
    : (await persisted.readGoal(f.repository, goal.id))?.questions?.find(({ id }) => id === questionId);
  const initial = await readQuestion();
  expect(initial?.answerPublicationPending).toBe(true);
  const inbox = await persisted.inboxDirectory(f.repository);
  const { fail } = await failDaemonWrite(inbox, (target) => dirname(target) === inbox && target.endsWith('.json'), phase);
  const watcher = vi.mocked(watcherModule.startDaemonWatchers).mock.calls[0]![0].source;
  await watcher.inquiries();
  expect(fail).toHaveBeenCalledOnce();
  const firstNames = (await readdir(inbox)).filter((name) => name.endsWith('.json'));
  expect(firstNames).toHaveLength(1);
  expect((await readQuestion())?.answerPublicationPending).toBe(phase === 'directory sync' ? true : undefined);
  await watcher.inquiries();
  expect((await readQuestion())?.answerPublicationPending).toBeUndefined();
  const names = (await readdir(inbox)).filter((name) => name.endsWith('.json'));
  if (phase === 'temporary cleanup') expect(names).toEqual(firstNames);
  else expect(names).toHaveLength(2);
  const receive = goalAnswerReceiver(f, persisted, inbox);
  for (const name of names) {
    expect(await persisted.readInboxEvent(f.repository, name)).toMatchObject({
      kind: 'answer', goalId: owner === 'goal' ? goal.id : null, questionId, answer: initial?.answer,
    });
    await receive(name);
  }
  await f.dispatcher.drain();
  const answerCalls = f.runner.calls.filter(({ input: { event } }) => {
    const payload = event.event;
    return payload.kind === 'inquiry_answered' ? payload.questionId === questionId
      : payload.kind === 'director_message' && payload.inquiryAnswer?.questionId === questionId;
  });
  expect(answerCalls).toHaveLength(1);
  const call = answerCalls[0]!;
  expect(call.turn.conversationId).toBe(f.id);
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>().mockResolvedValue({
    message: 'Answer received', summary: null, sessionId: 'answer-session', assignment: undefined,
  });
  const service = goalAnswerService(f.directory, execute);
  const outcome = await service.execute(call.input, { signal: call.signal, progress() {},
    request: (request) => f.dispatcher.request(call.turn, request, call.signal) });
  await f.runner.finish(call, outcome);
  await f.dispatcher.drain();
  expect(execute).toHaveBeenCalledOnce();
  expect(turnData(execute.mock.calls[0]![0].prompt)).toMatchObject(owner === 'goal' ? {
    kind: 'inquiry_answered', goalId: goal.id, questionId, question: body, answer: initial?.answer,
  } : { goalId: null, questionId, question: body, answer: initial?.answer });
  expect(f.runner.committed).toContainEqual(call.turn);
  const history = await new FileEventStore(f.directory).readTurns(f.id);
  expect(history.filter(({ operationId }) => operationId === call.turn.operationId)).toEqual([
    expect.objectContaining({ pending: false, outcome: expect.objectContaining({
      kind: 'completed', result: { kind: 'reply', message: 'Answer received' },
    }) }),
  ]);
  expect(await readdir(inbox)).toEqual([]);
});

it('deduplicates one saved goal answer delivered through different inbox files', async () => {
  const questionId = randomUUID();
  const body = 'Continue the export verification?';
  const answer = savedGoalAnswer('Continue');
  const goal = goalWithQuestion(questionId, body, answer.text);
  const f = await goalAnswerFixture(goal);
  const files = new DaemonPersistedFiles(f.directory);
  const inbox = await files.inboxDirectory(f.repository);
  saveManagerEvent(f.repository, { kind: 'answer', goalId: goal.id, questionId, answer });
  saveManagerEvent(f.repository, { kind: 'answer', goalId: goal.id, questionId, answer });
  const names = await readdir(inbox);
  expect(names).toHaveLength(2);
  const accept = vi.spyOn(f.dispatcher, 'accept');
  const receive = goalAnswerReceiver(f, files, inbox);
  for (const name of names) await receive(name);
  const ids = accept.mock.calls.map(([value]) => value.eventId);
  expect(new Set(ids).size).toBe(1);
  expect(ids[0]).toMatch(/^goal-answer-[a-f0-9]{64}$/);
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>().mockResolvedValue({
    message: 'Answer received', summary: null, sessionId: 'goal-answer', assignment: undefined,
  });
  const service = goalAnswerService(f.directory, execute);
  await f.dispatcher.drain();
  const call = await f.runner.started(1);
  const outcome = await service.execute(call.input, { signal: call.signal, progress() {},
    request: (request) => f.dispatcher.request(call.turn, request, call.signal) });
  await f.runner.finish(call, outcome);
  await f.dispatcher.drain();
  expect(execute).toHaveBeenCalledOnce();
  expect(f.runner.calls).toHaveLength(1);
  expect(turnData(execute.mock.calls[0]![0].prompt)).toMatchObject({ kind: 'inquiry_answered',
    goalId: goal.id, questionId, question: body, answer });
  expect(await readdir(inbox)).toEqual([]);
});

it('deduplicates a saved goal answer redelivered after a daemon restart', async () => {
  const questionId = randomUUID();
  const body = 'Continue after the restart?';
  const answer = savedGoalAnswer('Continue');
  const goal = goalWithQuestion(questionId, body, answer.text);
  let f = await goalAnswerFixture(goal);
  const files = new DaemonPersistedFiles(f.directory);
  const inbox = await files.inboxDirectory(f.repository);
  saveManagerEvent(f.repository, { kind: 'answer', goalId: goal.id, questionId, answer });
  saveManagerEvent(f.repository, { kind: 'answer', goalId: goal.id, questionId, answer });
  const [first] = await readdir(inbox);
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>().mockResolvedValue({
    message: 'Answer received', summary: null, sessionId: 'goal-answer', assignment: undefined,
  });
  const service = goalAnswerService(f.directory, execute);
  await goalAnswerReceiver(f, files, inbox)(first!);
  await f.dispatcher.drain();
  const call = await f.runner.started(1);
  const outcome = await service.execute(call.input, { signal: call.signal, progress() {},
    request: (request) => f.dispatcher.request(call.turn, request, call.signal) });
  await f.runner.finish(call, outcome);
  await f.dispatcher.drain();
  expect(execute).toHaveBeenCalledOnce();
  await f.close();
  f = await fixture();
  const [remaining] = await readdir(inbox);
  expect(remaining).toBeDefined();
  expect(remaining).not.toBe(first);
  await goalAnswerReceiver(f, new DaemonPersistedFiles(f.directory), inbox)(remaining!);
  await f.dispatcher.drain();
  expect(f.runner.calls).toHaveLength(0);
  expect(execute).toHaveBeenCalledOnce();
  expect(await readdir(inbox)).toEqual([]);
});

it('processes goal answers for different goals and questions as separate events', async () => {
  const sharedQuestionId = randomUUID();
  const otherQuestionId = randomUUID();
  const answer = savedGoalAnswer('Export');
  const firstGoal = goalWithQuestion(sharedQuestionId, 'Which goal handles the export?', answer.text);
  const secondGoal = { ...goalWithQuestion(sharedQuestionId, 'Which goal handles the import?', answer.text), id: randomUUID() };
  const f = await goalAnswerFixture(firstGoal, secondGoal);
  const files = new DaemonPersistedFiles(f.directory);
  const inbox = await files.inboxDirectory(f.repository);
  saveManagerEvent(f.repository, { kind: 'answer', goalId: firstGoal.id, questionId: sharedQuestionId, answer });
  saveManagerEvent(f.repository, { kind: 'answer', goalId: firstGoal.id, questionId: otherQuestionId, answer });
  saveManagerEvent(f.repository, { kind: 'answer', goalId: secondGoal.id, questionId: sharedQuestionId, answer });
  const names = await readdir(inbox);
  expect(names).toHaveLength(3);
  const accept = vi.spyOn(f.dispatcher, 'accept');
  const receive = goalAnswerReceiver(f, files, inbox);
  for (const name of names) await receive(name);
  expect(new Set(accept.mock.calls.map(([value]) => value.eventId)).size).toBe(3);
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>().mockResolvedValue({
    message: 'Answer received', summary: null, sessionId: 'goal-answer', assignment: undefined,
  });
  const service = goalAnswerService(f.directory, execute);
  const events: unknown[] = [];
  for (let index = 0; index < 3; index++) {
    await vi.waitFor(() => expect(f.runner.calls.length).toBeGreaterThan(index), { timeout: 3000 });
    const call = f.runner.calls[index]!;
    events.push(call.input.event.event);
    const outcome = await service.execute(call.input, { signal: call.signal, progress() {},
      request: (request) => f.dispatcher.request(call.turn, request, call.signal) });
    await f.runner.finish(call, outcome);
    await f.dispatcher.drain();
  }
  expect(execute).toHaveBeenCalledTimes(3);
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'inquiry_answered', goalId: firstGoal.id, questionId: sharedQuestionId }),
    expect.objectContaining({ kind: 'inquiry_answered', goalId: firstGoal.id, questionId: otherQuestionId }),
    expect.objectContaining({ kind: 'inquiry_answered', goalId: secondGoal.id, questionId: sharedQuestionId }),
  ]));
  expect(await readdir(inbox)).toEqual([]);
});

it('retains a standalone answer after storage rejection and consumes it after successful admission', async () => {
  const f = await fixture();
  const store = new StandaloneInquiryStore(f.directory, { kind: 'repository', repositoryDirectory: f.repository });
  const question = await store.create({ body: 'Q'.repeat(128 * 1024) });
  const answered = await store.answer(question.id, { text: 'A'.repeat(128 * 1024) });
  saveManagerEvent(f.repository, { kind: 'answer', goalId: null, questionId: question.id, questionBody: question.body, answer: answered.answer! });
  const files = new DaemonPersistedFiles(f.directory);
  const inbox = await files.inboxDirectory(f.repository);
  const path = join(inbox, (await readdir(inbox))[0]!);
  const change = { target: { targetId: f.repository, conversationId: f.id, kind: 'inbox' as const, directory: inbox, generation: 'answer' },
    path, removed: false, generation: 'answer', value: {} };
  const accept = vi.fn<typeof f.dispatcher.accept>().mockResolvedValueOnce({ kind: 'rejected', reason: 'storage' })
    .mockImplementation((event) => f.dispatcher.accept(event));
  await expect(receiveInboxChange(change, files, f.conversations, { accept })).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toContain(question.id);
  expect(f.runner.calls).toHaveLength(0);
  await receiveInboxChange(change, files, f.conversations, { accept });
  expect(accept.mock.calls[1]![0]).toEqual(accept.mock.calls[0]![0]);
  const turn = await f.runner.started(1);
  expect(turn.input.event.event).toMatchObject(inquiryAnswerEvent(question.id, answered.answer!, question.body));
  await f.runner.finish(turn);
  expect(f.runner.calls).toHaveLength(1);
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  { source: 'tui' as const, empty: false, operation: true },
  { source: 'slack' as const, empty: false, operation: true },
  { source: 'tui' as const, empty: true, operation: true },
  { source: 'slack' as const, empty: true, operation: false },
  { source: 'tui' as const, empty: true, operation: true, large: true },
])('delivers a workspace $source answer after assignment removal (empty=$empty, operation=$operation, large=$large)', async ({ source, empty, operation, large }) => {
  const workspaceId = '750e8400-e29b-41d4-a716-446655440001';
  const owner = { kind: 'workspace' as const, workspaceId };
  const f = await fixture(async (directory) => {
    await mkdir(join(directory, 'workspaces', workspaceId), { recursive: true });
    await mkdir(join(directory, 'other'), { recursive: true });
    await writeFile(join(directory, 'workspaces', workspaceId, 'workspace.json'), JSON.stringify({
      id: workspaceId, name: 'Workspace', repositoryDirectories: [],
    }));
  });
  await writeFile(join(f.directory, 'workspaces', workspaceId, 'workspace.json'), JSON.stringify({
    id: workspaceId, name: 'Workspace', repositoryDirectories: [f.repository, join(f.directory, 'other')],
  }));
  await f.conversations.ensure(owner);
  const id = conversationId(owner);
  const opened = await f.input.open({ conversationId: id, assignment: owner, speaker: { namespace: 'local', id: 'operator' },
    binding: { port: source, key: 'workspace-answer', counterpart: { namespace: 'local', id: 'operator' } } },
  { async deliver() { return { kind: 'delivered' }; } });
  opened.read.cancel();
  const store = new StandaloneInquiryStore(f.directory, owner);
  const body = large ? 'Q'.repeat(128 * 1024) : 'Which goal?';
  const question = await store.create({ body, ...(operation ? {
    operation: { cwd: f.repository, toolName: 'takt_ask_standalone_question', args: JSON.stringify({ cwd: f.repository, body }) },
  } : {}) });
  if (large) expect((await readFile(join(f.directory, 'workspaces', workspaceId, 'inquiries', `${question.id}.json`))).byteLength)
    .toBeGreaterThan(256 * 1024);
  await workspaceRegistry.removeWorkspaceRepository(f.directory, workspaceId, f.repository);
  if (empty) await workspaceRegistry.removeWorkspaceRepository(f.directory, workspaceId, join(f.directory, 'other'));
  const snapshot = await f.input.snapshot(opened.attachmentId);
  const pending = [];
  for await (const item of snapshot.items) if (item.kind === 'inquiry') pending.push(item.inquiry.question.id);
  snapshot.complete();
  expect(pending).toContain(question.id);
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>().mockResolvedValue({
    message: 'Answer received', summary: null, sessionId: 'workspace-answer', assignment: undefined,
  });
  const service = createConversationTurnService(f.directory, { async resolve() {
    return { provider: 'mock', model: null, language: 'en', contextKey: 'workspace-answer', executor: { execute } };
  }, async close() {} });
  const perform = async (call: Awaited<ReturnType<typeof f.runner.started>>, start = call.input) => {
    const outcome = await service.execute(start, { signal: call.signal, progress() {},
      request: (request) => f.dispatcher.request(call.turn, request, call.signal) });
    await f.runner.finish(call, outcome);
    return outcome;
  };
  expect(await f.input.submit({ attachmentId: opened.attachmentId, requestId: 'workspace-answer',
    speaker: { namespace: 'local', id: 'operator' }, command: { kind: 'answer_question', target: { goalId: null, owner },
      questionId: question.id, answer: { text: 'Export' }, source } })).toMatchObject({ kind: 'accepted' });
  expect(await perform(await f.runner.started(1))).toMatchObject({ kind: 'completed', result: { kind: 'answer_saved', answerSaved: true } });
  const saved = await store.get(question.id);
  expect(saved.operation).toEqual(question.operation);
  const next = await f.runner.started(2);
  const expected = inquiryAnswerEvent(question.id, saved.answer!, question.body);
  expect(next.input.event).toMatchObject({ conversationId: id, event: expected });
  const restored = [];
  for await (const record of (await new FileEventStore(f.directory).restore()).pending) restored.push(record.event.event);
  expect(restored).toContainEqual(expected);
  const ipc = parseDaemonProcessMessage(JSON.parse(JSON.stringify({ protocolVersion: 1, launchId: 'workspace', kind: 'start_turn', input: next.input })), 'workspace');
  if (ipc.kind !== 'start_turn') throw new Error('Expected next turn');
  expect(await perform(next, ipc.input)).toMatchObject({ kind: 'completed', result: { kind: 'reply' } });
  expect(turnData(execute.mock.calls[0]![0].prompt)).toEqual({ goalId: null, ...expected.inquiryAnswer });
  expect(f.runner.calls).toHaveLength(2);
});

it('publishes distinct saved workspace answers once and preserves their events on repeated publication', async () => {
  const f = await fixture();
  const workspace = await workspaceRegistry.createWorkspace({ globalConfigDirectory: f.directory, name: 'Workspace', repositoryDirectories: [] });
  const owner = { kind: 'workspace' as const, workspaceId: workspace.id };
  const id = conversationId(owner);
  await f.conversations.ensure(owner);
  const store = new StandaloneInquiryStore(f.directory, owner);
  const questions = [];
  for (const text of ['Export', 'Import']) {
    const question = await store.create({ body: 'Which goal?' });
    questions.push(await store.answer(question.id, { text }, 'tui'));
  }
  accepted(await f.dispatcher.accept(input('publish-answers', id)));
  const call = await f.runner.started(1);
  const publish = (questionId: string) => f.dispatcher.request(call.turn, { kind: 'publish_workspace_inquiry_answer', questionId }, call.signal);
  const receipts = [];
  for (const question of questions) receipts.push(await publish(question.id));
  expect(receipts.every((reply) => reply.kind === 'event_accepted' && reply.admission.kind === 'accepted')).toBe(true);
  expect(receipts[0]).not.toEqual(receipts[1]);
  expect(await publish(questions[0]!.id)).toEqual(receipts[0]);
  const restored = [];
  for await (const record of (await new FileEventStore(f.directory).restore()).pending) restored.push(record.event);
  const answers = restored.filter(({ event }) => event.kind === 'director_message' && event.text.includes('standalone inquiry'));
  expect(answers).toHaveLength(2);
  for (const question of questions) expect(answers).toContainEqual(expect.objectContaining({ conversationId: id,
    event: inquiryAnswerEvent(question.id, question.answer!, question.body) }));
  expect(new Set(answers.map(({ eventId }) => eventId)).size).toBe(2);
  for (const event of answers) {
    expect(event.eventId).toContain(workspace.id);
    expect(event.eventId).toBe(event.requestId);
  }
  await f.runner.finish(call);
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>().mockResolvedValue({
    message: 'Received', summary: null, sessionId: 'saved-answer', assignment: undefined,
  });
  const service = createConversationTurnService(f.directory, { async resolve() {
    return { provider: 'mock', model: null, language: 'en', contextKey: 'answer', executor: { execute } };
  }, async close() {} });
  for (let index = 2; index <= 3; index++) {
    const next = await f.runner.started(index);
    const outcome = await service.execute(next.input, { signal: next.signal, progress() {},
      request: (request) => f.dispatcher.request(next.turn, request, next.signal) });
    await f.runner.finish(next, outcome);
  }
  expect(execute.mock.calls.map(([value]) => turnData(value.prompt))).toEqual(questions.map((question) =>
    ({ goalId: null, ...inquiryAnswerEvent(question.id, question.answer!, question.body).inquiryAnswer })));
  accepted(await f.dispatcher.accept(input('publish-settled-answer', id)));
  const repeat = await f.runner.started(4);
  expect(await f.dispatcher.request(repeat.turn, { kind: 'publish_workspace_inquiry_answer', questionId: questions[0]!.id }, repeat.signal)).toEqual(receipts[0]);
  await f.runner.finish(repeat);
  expect(f.runner.calls).toHaveLength(4);
  expect(f.dispatcher.hasPendingEvents).toBe(false);
});

it.each(['pending', 'other-owner', 'repository', 'director'] as const)('rejects workspace answer publication from %s without an event', async (condition) => {
  const f = await fixture();
  const workspace = await workspaceRegistry.createWorkspace({ globalConfigDirectory: f.directory, name: 'Workspace', repositoryDirectories: [] });
  const owner = { kind: 'workspace' as const, workspaceId: workspace.id };
  const other = await workspaceRegistry.createWorkspace({ globalConfigDirectory: f.directory, name: 'Other', repositoryDirectories: [] });
  const store = new StandaloneInquiryStore(f.directory, condition === 'other-owner' ? { ...owner, workspaceId: other.id } : owner);
  const question = await store.create({ body: 'Which goal?' });
  if (condition !== 'pending') await store.answer(question.id, { text: 'Export' });
  await f.conversations.ensure(owner);
  const id = condition === 'repository' ? f.id : condition === 'director' ? conversationId({ kind: 'daemon' }) : conversationId(owner);
  accepted(await f.dispatcher.accept(input('invalid-publication', id)));
  const call = await f.runner.started(1);
  const publication = f.dispatcher.request(call.turn, { kind: 'publish_workspace_inquiry_answer', questionId: question.id }, call.signal);
  if (condition === 'other-owner') await expect(publication).rejects.toThrow();
  else expect(await publication).toMatchObject({ kind: 'error', code: 'forbidden' });
  await f.runner.finish(call);
  expect(f.runner.calls).toHaveLength(1);
  expect(f.dispatcher.hasPendingEvents).toBe(false);
});

it.each(['missing', 'invalid-json', 'invalid-schema', 'wrong-id'] as const)('rejects a workspace inquiry read with %s without publishing an event', async (condition) => {
  const f = await fixture();
  const workspace = await workspaceRegistry.createWorkspace({ globalConfigDirectory: f.directory, name: 'Workspace', repositoryDirectories: [] });
  const owner = { kind: 'workspace' as const, workspaceId: workspace.id };
  const store = new StandaloneInquiryStore(f.directory, owner);
  const question = await store.create({ body: 'Which goal?' });
  const saved = await store.answer(question.id, { text: 'Export' });
  const path = join(f.directory, 'workspaces', workspace.id, 'inquiries', `${question.id}.json`);
  if (condition === 'invalid-json') await writeFile(path, '{');
  if (condition === 'invalid-schema') await writeFile(path, JSON.stringify({ ...saved, body: null }));
  if (condition === 'wrong-id') await writeFile(path, JSON.stringify({ ...saved, id: randomUUID() }));
  await f.conversations.ensure(owner);
  accepted(await f.dispatcher.accept(input('read-inquiry', conversationId(owner))));
  const call = await f.runner.started(1);
  await expect(f.dispatcher.request(call.turn, { kind: 'publish_workspace_inquiry_answer',
    questionId: condition === 'missing' ? randomUUID() : question.id }, call.signal)).rejects.toThrow();
  await f.runner.finish(call);
  expect(f.runner.calls).toHaveLength(1);
  expect(f.dispatcher.hasPendingEvents).toBe(false);
  const remaining = [];
  for await (const record of (await new FileEventStore(f.directory).restore()).pending) remaining.push(record);
  expect(remaining).toEqual([]);
});

async function conversationProcess(f: Awaited<ReturnType<typeof fixture>>, execute: PreparedConversationRuntime['executor']['execute']) {
  const envelope = { protocolVersion: 1 as const, launchId: randomUUID() };
  const completed = new Map<string, ReturnType<typeof deferred<TurnOutcome>>>();
  const completion = (operationId: string) => {
    let value = completed.get(operationId);
    if (value === undefined) { value = deferred<TurnOutcome>(); completed.set(operationId, value); }
    return value;
  };
  const service = createConversationTurnService(f.directory, { async resolve() {
    return { provider: 'mock', model: null, language: 'en', contextKey: 'fixture', executor: { execute } };
  }, async close() {} });
  const runtime = createTurnProcessRuntime({
    createBusiness: () => ({ ...service, async close() {} }),
    onFatal(error) { for (const pending of completed.values()) pending.reject(error); },
    transport: { async send(message) {
      if (message.kind === 'daemon_request') {
        const reply = await f.dispatcher.request(message.turn, message.request, new AbortController().signal);
        await runtime.receive({ ...envelope, kind: 'daemon_reply', turn: message.turn, requestId: message.requestId, reply });
      } else if (message.kind === 'turn_finished') {
        const call = f.runner.calls.find((call) => call.turn.operationId === message.turn.operationId);
        if (call === undefined) throw new Error('Unknown conversation turn');
        await f.runner.finish(call, message.outcome);
        completion(call.turn.operationId).resolve(message.outcome);
      }
    } },
  });
  await runtime.receive({ ...envelope, kind: 'initialize', conversationId: f.id,
    assignment: { kind: 'repository', repositoryDirectory: f.repository }, configDirectory: f.directory });
  vi.spyOn(f.runner, 'resultCommitted').mockImplementation(async (turn) => {
    await runtime.receive({ ...envelope, kind: 'result_committed', turn });
  });
  f.runner.beforeClose = () => runtime.receive({ ...envelope, kind: 'shutdown' });
  cleanups.push(() => runtime.disconnect());
  return {
    async start(call: Awaited<ReturnType<typeof f.runner.started>>) {
      completion(call.turn.operationId);
      await runtime.receive({ ...envelope, kind: 'start_turn', input: call.input });
    },
    interrupt: (turn: TurnStart['turn']) => runtime.receive({ ...envelope, kind: 'interrupt', turn }),
    finished: (turn: TurnStart['turn']) => completion(turn.operationId).promise,
  };
}

it.each(['interrupt', 'shutdown'] as const)('persists interrupted manager context through %s and supplies it to the next executor turn', async (stop) => {
  const f = await fixture(async (directory, repository) => {
    await mkdir(join(directory, 'conversations'), { recursive: true });
    await writeFile(join(directory, 'conversations', `${conversationId({ kind: 'repository', repositoryDirectory: repository })}.json`),
      JSON.stringify(conversationRecord(repository)));
  });
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  const entered = deferred<void>();
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>(async () => ({
    message: 'continued', summary: null, sessionId: 'provider-session', assignment: undefined,
  }));
  execute.mockImplementationOnce(async (turn) => {
    expect(turn.sessionId).toBe('provider-session');
    entered.resolve();
    await new Promise<void>((_resolve, reject) => {
      turn.abortSignal.addEventListener('abort', () => reject(turn.abortSignal.reason), { once: true });
      turn.abortSignal.throwIfAborted();
    });
    throw new Error('Expected interruption');
  });
  const child = await conversationProcess(f, execute);
  accepted(await f.post('interrupted human request'));
  const active = await f.runner.started(1);
  await child.start(active);
  await entered.promise;
  if (stop === 'shutdown') await f.close();
  else {
    expect(await f.dispatcher.control({ kind: 'interrupt', ...active.turn })).toEqual({ kind: 'interrupted' });
    await child.interrupt(active.turn);
  }
  expect(await child.finished(active.turn)).toMatchObject({ kind: 'interrupted' });
  const saved = await new ConversationStateStore(f.directory).read(f.id);
  expect(saved?.state).toMatchObject({ session: { sessionId: 'provider-session' }, interruptedMessage: 'interrupted human request' });
  expect(f.runner.calls).toHaveLength(1);
  expect(execute).toHaveBeenCalledOnce();
  const nextDaemon = stop === 'shutdown' ? await fixture() : f;
  const nextChild = stop === 'shutdown' ? await conversationProcess(nextDaemon, execute) : child;
  accepted(await nextDaemon.post('continuation'));
  const next = await nextDaemon.runner.started(stop === 'shutdown' ? 1 : 2);
  expect(next.input.event.eventId).toBe('continuation');
  await nextChild.start(next);
  expect(await nextChild.finished(next.turn)).toMatchObject({ kind: 'completed', result: { kind: 'reply' } });
  const turn = execute.mock.calls[1]![0];
  expect(turn.sessionId).toBe('provider-session');
  expect(turn.prompt).toContain('interrupted human request');
  expect(turn.prompt.slice(0, turn.prompt.indexOf('interrupted human request'))).toMatch(/interrupt/i);
  expect(turn.prompt.indexOf('interrupted human request')).toBeLessThan(turn.prompt.indexOf('continuation'));
  expect((await new ConversationStateStore(f.directory).read(f.id))?.state).toMatchObject({ interruptedMessage: null });
});

it('preserves the session and interrupted input when shutdown interrupts /clear without a child result', async () => {
  const interruptedImageAttachmentIds = [randomUUID()];
  const f = await fixture(async (directory, repository) => {
    await mkdir(join(directory, 'conversations'), { recursive: true });
    await writeFile(join(directory, 'conversations', `${conversationId({ kind: 'repository', repositoryDirectory: repository })}.json`),
      JSON.stringify({ ...conversationRecord(repository), interruptedMessage: 'Earlier', interruptedImageAttachmentIds }));
  });
  accepted(await f.post('/clear'));
  await f.runner.started(1);
  await f.close();

  expect((await new ConversationStateStore(f.directory).read(f.id))?.state).toMatchObject({
    session: { sessionId: 'provider-session' }, interruptedMessage: 'Earlier', interruptedImageAttachmentIds,
  });
  const turns = await new FileEventStore(f.directory).readTurns(f.id);
  expect(turns).toContainEqual(expect.objectContaining({ message: '/clear', outcome: expect.objectContaining({ kind: 'interrupted' }) }));
});

it.each([
  { source: 'human' as const, invalidated: false },
  { source: 'human' as const, invalidated: true },
  { source: 'event' as const, invalidated: false },
])('preserves human context and the latest session on shutdown without a child change ($source, invalidated: $invalidated)', async ({ source, invalidated }) => {
  const interruptedMessage = source === 'human' ? 'human request without child result' : 'previous interrupted human request';
  const f = await fixture(async (directory, repository) => {
    await mkdir(join(directory, 'conversations'), { recursive: true });
    await writeFile(join(directory, 'conversations', `${conversationId({ kind: 'repository', repositoryDirectory: repository })}.json`),
      JSON.stringify({ ...conversationRecord(repository), ...(source === 'event' ? { interruptedMessage } : {}) }));
  });
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  accepted(await f.post('human request without child result', source === 'human' ? 'human' : 'other'));
  const active = await f.runner.started(1);
  if (invalidated) {
    expect(await f.dispatcher.request(active.turn, { kind: 'save_conversation', change: {
      operationId: randomUUID(), expectedVersion: active.input.state.version,
      session: { ...active.input.state.session, sessionId: null },
    } }, active.signal)).toMatchObject({ kind: 'state_saved' });
  }
  accepted(await f.post('waiting continuation'));
  await f.close();
  const store = new ConversationStateStore(f.directory);
  const saved = await store.read(f.id);
  expect(saved?.state).toMatchObject({ session: { sessionId: invalidated ? null : 'provider-session' }, interruptedMessage });
  const records = await Promise.all((await readdir(join(f.directory, 'daemon-events'))).filter((name) => name.endsWith('.json'))
    .map(async (name) => EventRecordSchema.parse(JSON.parse(await readFile(join(f.directory, 'daemon-events', name), 'utf8')) as unknown)));
  const settled = records.find((record) => record.event.eventId === active.input.event.eventId);
  if (source === 'human') {
    if (settled?.state !== 'settled') throw new Error('Expected a saved interrupted result');
    expect(settled.result.outcome).toMatchObject({ kind: 'interrupted', change: { interruptedMessage } });
    await store.apply(settled.result);
  } else expect(settled).toEqual({ state: 'queued', event: active.input.event });
  expect((await new ConversationStateStore(f.directory).read(f.id))?.state).toEqual(saved?.state);
  const restarted = await fixture();
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>(async () => ({
    message: 'continued', summary: null, sessionId: 'next-session', assignment: undefined,
  }));
  const child = await conversationProcess(restarted, execute);
  const waiting = await restarted.runner.started(1);
  expect(waiting.input.event.eventId).toBe('waiting continuation');
  await child.start(waiting);
  await child.finished(waiting.turn);
  expect(execute).toHaveBeenCalledOnce();
  expect(execute.mock.calls[0]![0].sessionId).toBe(invalidated ? undefined : 'provider-session');
  expect(execute.mock.calls[0]![0].prompt).toContain(interruptedMessage);
  if (source === 'event') {
    const redelivered = await restarted.runner.started(2);
    expect(redelivered.input.event).toEqual(active.input.event);
    await restarted.runner.finish(redelivered);
  }
  expect(restarted.runner.calls).toHaveLength(source === 'event' ? 2 : 1);
});

it('merges earlier interrupted images with a later unfinished image turn on restart', async () => {
  const earlier = randomUUID();
  const later = randomUUID();
  const f = await fixture(async (directory, repository) => {
    await mkdir(join(directory, 'conversations'), { recursive: true });
    await writeFile(join(directory, 'conversations', `${conversationId({ kind: 'repository', repositoryDirectory: repository })}.json`),
      JSON.stringify({ ...conversationRecord(repository), interruptedMessage: 'Earlier', interruptedImageAttachmentIds: [earlier] }));
  });
  const event = input('Later', f.id);
  if (event.event.kind !== 'human_command' || event.event.command.kind !== 'message') throw new Error('Expected human message');
  event.event.command.imageAttachmentIds = [later];
  accepted(await f.dispatcher.accept(event));
  await f.runner.started(1);
  await f.close();
  expect((await new ConversationStateStore(f.directory).read(f.id))?.state).toMatchObject({
    interruptedMessage: 'Earlier\n\nLater', interruptedImageAttachmentIds: [earlier, later],
  });
});

it('roundtrips message-only changes and clearing through IPC and conversation storage', async () => {
  const f = await fixture();
  accepted(await f.post('state-update'));
  const call = await f.runner.started(1);
  const state = new TurnConversationState(call.input.state, { signal: call.signal, progress() {}, async request(change) {
    const message = parseTurnProcessMessage({ protocolVersion: 1, launchId: 'message-state', kind: 'daemon_request',
      turn: call.turn, requestId: randomUUID(), request: change }, 'message-state');
    if (message.kind !== 'daemon_request') throw new Error('Expected state request');
    return f.dispatcher.request(call.turn, message.request, call.signal);
  } });
  for (const interruptedMessage of ['original interrupted text', null]) {
    const fields: Omit<ConversationChange, 'operationId' | 'expectedVersion'> & { interruptedMessage: string | null } = { interruptedMessage };
    await state.save(fields);
    expect(state.current).toMatchObject({ interruptedMessage });
    expect((await new ConversationStateStore(f.directory).read(f.id))?.state).toMatchObject({ interruptedMessage });
  }
  await f.runner.finish(call);
});

it('keeps a committed session invalidation when shutdown interrupts its reply to the manager', async () => {
  const f = await fixture(async (directory, repository) => {
    await mkdir(join(directory, 'conversations'), { recursive: true });
    const record = conversationRecord(repository);
    await writeFile(join(directory, 'conversations', `${record.id}.json`), JSON.stringify(record));
  });
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  accepted(await f.post('interrupted during invalidation'));
  const active = await f.runner.started(1);
  accepted(await f.post('waiting after invalidation'));
  const committed = deferred<void>();
  const releaseReply = deferred<void>();
  const replied = deferred<void>();
  const shutdownStarted = deferred<void>();
  const envelope = { protocolVersion: 1 as const, launchId: 'manager-invalidation-race' };
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>(async () => ({
    message: 'continued', summary: null, sessionId: 'next-session', assignment: undefined,
  }));
  execute.mockImplementationOnce(async (turn) => {
    expect(turn.sessionId).toBe('provider-session');
    await turn.recovery!.invalidateSession();
    throw new Error('Expected shutdown before invalidation reply');
  });
  const service = createConversationTurnService(f.directory, { async resolve() {
    return { provider: 'mock', model: null, language: 'en', contextKey: 'fixture', executor: { execute } };
  }, async close() {} });
  const runtime = createTurnProcessRuntime({
    createBusiness: () => ({ ...service, async close() {} }),
    onFatal(error) { committed.reject(error); },
    transport: { async send(message) {
      if (message.kind === 'daemon_request') {
        const reply = await f.dispatcher.request(message.turn, message.request, new AbortController().signal);
        const invalidation = message.request.kind === 'save_conversation' && message.request.change.session?.sessionId === null;
        if (invalidation) {
          expect(reply).toMatchObject({ kind: 'state_saved', version: 2 });
          committed.resolve();
          await releaseReply.promise;
        }
        await runtime.receive({ ...envelope, kind: 'daemon_reply', turn: message.turn, requestId: message.requestId, reply });
        if (invalidation) replied.resolve();
      } else if (message.kind === 'turn_finished') {
        expect(message.outcome).toMatchObject({ kind: 'interrupted', change: { expectedVersion: 1,
          interruptedMessage: 'interrupted during invalidation' } });
        await f.runner.finish(active, message.outcome);
      }
    } },
  });
  cleanups.push(() => runtime.disconnect());
  await runtime.receive({ ...envelope, kind: 'initialize', conversationId: f.id,
    assignment: active.input.state.assignment, configDirectory: f.directory });
  f.runner.beforeClose = () => {
    const stopping = runtime.receive({ ...envelope, kind: 'shutdown' });
    shutdownStarted.resolve();
    return stopping;
  };
  await runtime.receive({ ...envelope, kind: 'start_turn', input: active.input });
  let committedError: unknown;
  try {
    await committed.promise;
  } catch (error) { committedError = error; }
  finally {
    const stopping = f.close();
    await shutdownStarted.promise;
    releaseReply.resolve();
    await stopping;
  }
  if (committedError !== undefined) throw committedError;
  await replied.promise;
  expect((await new ConversationStateStore(f.directory).read(f.id))?.state).toMatchObject({
    version: 3, session: { sessionId: null }, interruptedMessage: 'interrupted during invalidation',
    proposals: conversationRecord(f.repository).proposals,
  });
  const restarted = await fixture();
  const child = await conversationProcess(restarted, execute);
  const waiting = await restarted.runner.started(1);
  expect(waiting.input.event.eventId).toBe('waiting after invalidation');
  await child.start(waiting);
  await child.finished(waiting.turn);
  expect(execute.mock.calls[1]![0].sessionId).toBeUndefined();
  expect(execute.mock.calls[1]![0].prompt).toContain('interrupted during invalidation');
});

it('persists H1 and H2 during a stopped turn and schedules both human messages before queued events', async () => {
  const f = await fixture();
  accepted(await f.post('active'));
  const active = await f.runner.started(1);
  for (const [id, lane] of [['E1', 'other'], ['H1', 'human'], ['E2', 'other'], ['H2', 'human']] as const) accepted(await f.post(id, lane));
  const restored = await new FileEventStore(f.directory).restore();
  const pending = [];
  for await (const item of restored.pending) pending.push(item.event.eventId);
  expect(pending).toEqual(expect.arrayContaining(['active', 'E1', 'H1', 'E2', 'H2']));
  expect(f.runner.calls).toHaveLength(1);
  await f.runner.finish(active);
  for (const [index, name] of ['H1', 'H2', 'E1', 'E2'].entries()) {
    const call = await f.runner.started(index + 2);
    expect(call.input.event.eventId).toBe(name);
    await f.runner.finish(call);
  }
});

it.each(['command', 'observation'] as const)('accepts human input after 32 deferred results and durably settles an aborted goal via %s', async (abortVia) => {
  const goal = { ...goalRecord(), executionStatus: 'paused' as const };
  const f = await fixture();
  const goalPath = join(f.repository, '.takt', 'goals', goal.id);
  await mkdir(goalPath, { recursive: true });
  await writeFile(join(goalPath, 'goal.json'), JSON.stringify(goal));
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>();
  const resolve = vi.fn(async () => ({ provider: 'mock' as const, model: null, language: 'en' as const,
    contextKey: 'fixture', executor: { execute } }));
  const service = createConversationTurnService(f.directory, { resolve, async close() {} });
  const perform = async (call: Awaited<ReturnType<typeof f.runner.started>>) => {
    const outcome = await service.execute(call.input, { signal: call.signal, progress() {},
      request: (request) => f.dispatcher.request(call.turn, request, call.signal) });
    await f.runner.finish(call, outcome);
    return outcome;
  };
  for (let index = 1; index <= 32; index++) {
    accepted(await f.dispatcher.accept({ ...input(`deferred-${index}`, f.id, 'other'), event: { kind: 'task_completed',
      task: { repositoryDirectory: f.repository, goalId: goal.id, taskName: `task-${index}` }, result: { success: true, interrupted: false } } }));
    expect(await perform(await f.runner.started(index))).toEqual({ kind: 'deferred' });
  }
  accepted(await f.post('human'));
  await f.runner.finish(await f.runner.started(33));
  let next = 34;
  if (abortVia === 'command') {
    accepted(await f.dispatcher.accept({ ...input('abort', f.id), event: { kind: 'human_command',
      speaker: { namespace: 'local', id: 'operator' }, command: { kind: 'abort_goal', goalId: goal.id } } }));
    expect(await perform(await f.runner.started(next++))).toMatchObject({ kind: 'completed', result: { kind: 'notice' } });
  } else {
    await writeFile(join(goalPath, 'goal.json'), JSON.stringify({ ...goal, executionStatus: 'aborted' }));
    accepted(await f.dispatcher.accept({ ...input('observed-abort', conversationId({ kind: 'daemon' }), 'other'),
      event: { kind: 'watch_observation', observation: { kind: 'director_state_changed', repositoryDirectory: f.repository, goalId: goal.id,
        managerConversationId: f.id, state: JSON.stringify({ executionStatus: 'aborted' }), targetId: 'goal', generation: 'aborted',
        observedAt: '2026-11-03T00:00:00Z' } } }));
  }
  for (let index = next; index <= 66; index++) {
    const call = await f.runner.started(index);
    if (call.input.event.event.kind === 'watch_observation') await f.runner.finish(call);
    else expect(await perform(call)).toMatchObject({ kind: 'completed', result: { kind: 'notice' } });
  }
  expect(resolve).not.toHaveBeenCalled();
  const pending = [];
  for await (const record of (await new FileEventStore(f.directory).restore()).pending) pending.push(record);
  expect(pending).toEqual([]);
});

it.each(['child', 'parent'] as const)('deduplicates child and parent failure notifications with %s saving first without a TUI attachment', async (first) => {
  const f = await fixture();
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  const goal = goalRecord();
  const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(goal));
  f.input.detach(f.opened.attachmentId);
  const service = createConversationTurnService(f.directory, { async resolve() { throw new Error('provider failed'); }, async close() {} });
  accepted(await f.dispatcher.accept({ ...input('failed-completion', f.id, 'other'), event: { kind: 'task_completed',
    task: { repositoryDirectory: f.repository, goalId: goal.id, taskName: 'task' }, result: { success: true, interrupted: false } } }));
  const call = await f.runner.started(1);
  const failure = { kind: 'failed' as const, message: 'process exited' };
  if (first === 'parent') await f.runner.finish(call, failure);
  const outcome = await service.execute(call.input, { signal: call.signal, progress() {},
    request: (request) => f.dispatcher.request(call.turn, request, call.signal) });
  expect(outcome).toMatchObject({ kind: 'completed', result: { kind: 'error' } });
  if (first === 'child') await f.runner.finish(call, failure);
  const saved = JSON.parse(await readFile(path, 'utf8')) as Goal;
  expect(saved.notifications).toEqual([expect.objectContaining({ id: call.turn.operationId, kind: 'blocked', severity: 'error' })]);
});

it('persists a blocked notification for a large goal after an unattached turn process exits and includes it in the manager snapshot', async () => {
  const f = await fixture();
  const goal = { ...goalRecord(), workLog: Array.from({ length: 3 }, () => ({
    id: randomUUID(), recordedAt: new Date().toISOString(), summary: 'x'.repeat(100 * 1024),
  })) };
  const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(goal));
  f.input.detach(f.opened.attachmentId);
  const outputCount = f.outputs.length;
  const child = Object.assign(new EventEmitter(), { connected: true }) as ChildProcess;
  const initialized = deferred<DaemonProcessMessage>();
  const started = deferred<TurnStart>();
  child.send = vi.fn((value: unknown, callback: unknown) => {
    const message = value as DaemonProcessMessage;
    if (message.kind === 'initialize') initialized.resolve(message);
    if (message.kind === 'start_turn') started.resolve(message.input);
    (callback as (error: Error | null) => void)(null);
    return true;
  }) as typeof child.send;
  const exit = deferred<spawnModule.ManagedProcessExit>();
  const spawn = spawnModule.spawnManagedProcess;
  vi.spyOn(spawnModule, 'spawnManagedProcess').mockImplementation((...args) => {
    if (!args[1].some((arg) => arg.endsWith('/app/daemon-turn/index.js'))) return spawn(...args);
    return { child, wait: () => exit.promise, waitForExit: () => exit.promise, async terminate() {} };
  });
  const finished = deferred<RuntimeMessage>();
  const host = createTurnProcessHost({ configDirectory: f.directory, onError(error) { throw error; },
    bus: { request: (...args) => f.dispatcher.request(...args), async post(message) {
      await f.dispatcher.post(message);
      finished.resolve(message);
    } } });
  cleanups.push(async () => { exit.resolve({ code: 1, signal: null }); await host.close(); });
  vi.spyOn(f.runner, 'start').mockImplementation((...args) => host.start(...args));
  vi.spyOn(f.runner, 'resultCommitted').mockImplementation((turn) => host.resultCommitted(turn));
  const admission = await f.dispatcher.accept({ ...input('crashed-completion', f.id, 'other'), event: { kind: 'task_completed',
    task: { repositoryDirectory: f.repository, goalId: goal.id, taskName: 'task' }, result: { success: true, interrupted: false } } });
  accepted(admission);
  const initialization = await initialized.promise;
  child.emit('message', { protocolVersion: initialization.protocolVersion, launchId: initialization.launchId, kind: 'ready' });
  const start = await started.promise;
  exit.resolve({ code: 1, signal: null });
  const terminal = await finished.promise;
  expect(terminal).toMatchObject({ kind: 'turn_finished', outcome: { kind: 'failed' } });
  const saved = JSON.parse(await readFile(path, 'utf8')) as Goal;
  expect(saved.notifications).toEqual([expect.objectContaining({ id: admission.operationId, kind: 'blocked', severity: 'error' })]);
  expect(f.outputs).toHaveLength(outputCount);
  const snapshot = await f.conversations.snapshot(f.id, { toolHistory: false });
  const items = [];
  for await (const item of snapshot.items) items.push(item);
  snapshot.complete();
  expect(items).toContainEqual(expect.objectContaining({ kind: 'display_event', event: expect.objectContaining({
    id: JSON.stringify([f.repository, goal.id, 'notification', admission.operationId]),
  }) }));
  if (terminal.kind !== 'turn_finished') throw new Error('Expected terminal turn result');
  await f.conversations.apply({ ...terminal.turn, event: start.event, outcome: terminal.outcome });
  expect((JSON.parse(await readFile(path, 'utf8')) as Goal).notifications).toHaveLength(1);
});

it.each(['read', 'write'] as const)('logs a notification %s failure and starts the next conversation turn', async (phase) => {
  const f = await fixture();
  const goal = goalRecord();
  const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, phase === 'read' ? '{' : JSON.stringify(goal));
  const errors: string[] = [];
  const restore = installDaemonErrorLog(async (message) => { errors.push(message); });
  cleanups.push(async () => { restore(); });
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const failure = new Error('notification save failed');
  const write = daemonPrivateFiles.writePrivateFile;
  if (phase === 'write') vi.spyOn(daemonPrivateFiles, 'writePrivateFile').mockImplementation(async (target, ...args) => {
    if (target === path) throw failure;
    return write(target, ...args);
  });
  accepted(await f.dispatcher.accept({ ...input('failed-completion', f.id, 'other'), event: { kind: 'task_completed',
    task: { repositoryDirectory: f.repository, goalId: goal.id, taskName: 'task' }, result: { success: true, interrupted: false } } }));
  const call = await f.runner.started(1);
  accepted(await f.post('next-turn'));
  await f.runner.finish(call, { kind: 'failed', message: 'process exited' });
  const next = await f.runner.started(2);
  expect(errors).toHaveLength(1);
  expect(next.input.event.eventId).toBe('next-turn');
  expect(f.outputs).toContainEqual(expect.objectContaining({ kind: 'result', operationId: call.turn.operationId }));
  await f.runner.finish(next);
});

it('waits for attachments, accepted turns and initializing IPC, then closes the runner when idle', async () => {
  const f = await fixture();
  accepted(await f.post('pending-turn'));
  const turn = await f.runner.started(1);
  f.input.detach(f.opened.attachmentId);
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(f.runner.closed).toBe(false);
  ipc.initializingCount = 1;
  try {
    await f.runner.finish(turn);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(f.runner.closed).toBe(false);
  } finally { ipc.initializingCount = 0; }
  await vi.waitFor(() => expect(f.runner.closed).toBe(true), { timeout: 3000 });
  await f.stopped;
  await f.close();
});

it.each(['paused-goal', 'pending-task', 'running-task', 'slack'] as const)('keeps an unattached daemon while %s remains and exits after it ends', async (kind) => {
  const slack = { listening: kind === 'slack', directorNotificationsEnabled: false, notifications: { async deliver() {} },
    delivery: { async deliver() { return { kind: 'delivered' as const }; } }, stopAccepting() {}, async close() {} };
  vi.spyOn(slackPorts, 'createDaemonSlackPorts').mockResolvedValue(slack);
  const goal = { ...goalRecord(), executionStatus: 'paused' as const };
  let workPath = '';
  const f = await fixture();
  const repository = f.repository;
  if (kind === 'paused-goal') {
    const path = join(repository, '.takt', 'goals', goal.id);
    await mkdir(path, { recursive: true });
    workPath = join(path, 'goal.json');
    await writeFile(workPath, JSON.stringify(goal));
  } else if (kind !== 'slack') {
    workPath = join(repository, '.takt', 'tasks.yaml');
    await writeFile(workPath, JSON.stringify({ tasks: [{ name: 'task', status: kind === 'pending-task' ? 'pending' : 'running',
      created_at: '2026-11-03T00:00:00Z', started_at: null, completed_at: null }] }));
  }
  f.input.detach(f.opened.attachmentId);
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(f.runner.closed).toBe(false);
  if (kind === 'paused-goal') await writeFile(workPath, JSON.stringify({ ...goal, executionStatus: 'aborted' }));
  else if (kind === 'slack') slack.listening = false;
  else await writeFile(workPath, '{"tasks":[]}');
  await vi.waitFor(() => expect(f.runner.closed).toBe(true), { timeout: 3000 });
  await f.close();
});

it.each([true, false])('defers a paused task result across restart and handles it once after resume (success: %s)', async (success) => {
  const f = await fixture();
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  const goal = { ...goalRecord(), executionStatus: 'paused' as const };
  const goalPath = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(goalPath, '..'), { recursive: true });
  await writeFile(goalPath, JSON.stringify(goal));
  const files = new DaemonPersistedFiles(f.directory);
  const inbox = await files.inboxDirectory(f.repository);
  const target = { targetId: f.repository, generation: 'inbox', conversationId: f.id, kind: 'inbox' as const, directory: inbox };
  saveManagerEvent(f.repository, { kind: 'completion', goalId: goal.id, taskName: 'paused-task', runSlug: 'paused-run',
    result: { success, interrupted: false, workflowResult: success ? 'completed' : 'error', shaUnavailableReason: 'No commit' } });
  const completionPath = join(inbox, (await readdir(inbox))[0]!);
  await receiveInboxChange({ target, path: completionPath, removed: false, generation: 'completion', value: {} }, files, f.conversations, f.dispatcher);
  const completion = await f.runner.started(1);
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>(async () => ({ message: 'handled', summary: null, sessionId: 'session', assignment: undefined }));
  const resolve = vi.fn(async () => ({ provider: 'mock' as const, model: null, language: 'en' as const,
    contextKey: 'fixture', executor: { execute } }));
  const service = createConversationTurnService(f.directory, { resolve, async close() {} });
  const outcome = await service.execute(completion.input, { signal: completion.signal, progress() {},
    request: (request) => f.dispatcher.request(completion.turn, request, completion.signal) });
  expect(parseTurnProcessMessage({ protocolVersion: 1, launchId: 'paused', kind: 'turn_finished',
    turn: completion.turn, outcome }, 'paused')).toMatchObject({ kind: 'turn_finished', outcome: { kind: 'deferred' } });
  await f.runner.finish(completion, outcome);
  await f.dispatcher.drain();
  expect(f.runner.calls).toHaveLength(1);
  expect(resolve).not.toHaveBeenCalled();
  expect(await readdir(inbox)).toEqual([]);
  expect(f.outputs.filter((output) => output.kind === 'result' && output.operationId === completion.turn.operationId)).toEqual([]);
  const pending = [];
  for await (const value of (await new FileEventStore(f.directory).restore()).pending) pending.push(value);
  expect(pending).toEqual([{ state: 'queued', event: completion.input.event }]);
  await f.close();
  const runner = new ControlledTurnRunner();
  const restarted = await createDaemonDispatcher({ store: new FileEventStore(f.directory), conversations: f.conversations, runner,
    stateRequests: createDaemonStateRequests({ conversations: f.conversations,
      ingress: { accept: (event) => restarted.accept(event) }, connectedPorts: () => [] }),
    resources: { async close() {} }, limits: { maxPendingEvents: 32, maxPendingBytes: 1024 * 1024 },
    onFailure({ error }) { throw error; } });
  runner.bus = restarted;
  cleanups.push(async () => { await restarted.control({ kind: 'stop' }); });
  const perform = async (call: Awaited<ReturnType<typeof runner.started>>) => {
    const outcome = await service.execute(call.input, { signal: call.signal, progress() {},
      request: (request) => restarted.request(call.turn, request, call.signal) });
    await runner.finish(call, outcome);
    return outcome;
  };
  expect(await perform(await runner.started(1))).toEqual({ kind: 'deferred' });
  expect(resolve).not.toHaveBeenCalled();
  accepted(await restarted.accept({ ...input('resume', f.id), event: { kind: 'human_command',
    speaker: { namespace: 'local', id: 'operator' }, command: { kind: 'resume_goal', goalId: goal.id } } }));
  const resumeCommand = await runner.started(2);
  expect(resumeCommand.input.event.event).toMatchObject({ kind: 'human_command', command: { kind: 'resume_goal' } });
  expect(await perform(resumeCommand)).toMatchObject({ kind: 'completed', result: { kind: 'notice' } });
  const resumedPath = join(inbox, (await readdir(inbox))[0]!);
  await receiveInboxChange({ target, path: resumedPath, removed: false, generation: 'resume', value: {} }, files, f.conversations, restarted);
  const resumed = await runner.started(3);
  expect(resumed.input.event.event).toMatchObject({ kind: 'goal_resumed', origin: 'human' });
  await perform(resumed);
  const retried = await runner.started(4);
  expect(retried.input.event).toEqual(completion.input.event);
  await perform(retried);
  await restarted.drain();
  expect(runner.calls).toHaveLength(4);
  const taskCalls = execute.mock.calls.filter(([input]) => input.prompt.includes(success ? 'task_completed' : 'task_failed'));
  expect(taskCalls).toHaveLength(1);
  expect(taskCalls[0]![0].prompt).toContain('paused-task');
  const remaining = [];
  for await (const value of (await new FileEventStore(f.directory).restore()).pending) remaining.push(value);
  expect(remaining).toEqual([]);
});

it('interrupts only the named generation and retains accepted waiting input through shutdown and restore', async () => {
  const f = await fixture();
  accepted(await f.post('active')); const active = await f.runner.started(1);
  accepted(await f.post('waiting'));
  expect(await f.dispatcher.control({ kind: 'interrupt', ...active.turn, generation: active.turn.generation + 1 })).toEqual({ kind: 'ignored' });
  expect(await f.dispatcher.control({ kind: 'interrupt', ...active.turn })).toEqual({ kind: 'interrupted' });
  expect(f.runner.calls).toHaveLength(1);
  await f.close();
  const pending = [];
  for await (const record of (await new FileEventStore(f.directory).restore()).pending) pending.push(record);
  expect(pending).toMatchObject([{ state: 'queued', event: { eventId: 'waiting' } }]);
});

it('saves state requests independently of the pending model turn and rejects stale and unauthorized requests', async () => {
  const f = await fixture();
  accepted(await f.post('human')); const call = await f.runner.started(1);
  const change = { operationId: 'session-save', expectedVersion: 0, session: { provider: 'mock', model: 'chosen', sessionId: 'kept',
    agentOverrides: { provider: 'mock' as const, model: 'chosen' } } };
  expect(await f.dispatcher.request(call.turn, { kind: 'save_conversation', change }, call.signal)).toEqual({ kind: 'state_saved', version: 1, duplicate: false });
  expect(await f.dispatcher.request(call.turn, { kind: 'save_conversation', change }, call.signal)).toEqual({ kind: 'state_saved', version: 1, duplicate: true });
  expect(await f.dispatcher.request(call.turn, { kind: 'notify_director', notificationId: randomUUID(), message: 'forged' }, call.signal)).toMatchObject({ kind: 'error', code: 'forbidden' });
  await f.runner.finish(call);
  expect(await f.dispatcher.request(call.turn, { kind: 'save_conversation', change }, call.signal)).toMatchObject({ kind: 'error', code: 'stale_turn' });
  expect((await new ConversationStateStore(f.directory).read(f.id))!.state.session).toEqual(change.session);
});

it('supplies Slack with the current workspace assignment after daemon startup', async () => {
  const ports = vi.spyOn(slackPorts, 'createDaemonSlackPorts');
  const f = await fixture(async (_directory, repository) => {
    await writeFile(join(repository, '.takt', 'config.yaml'), 'manager:\n  slack:\n    channel_id: C0123\n');
  });
  const repository = ports.mock.calls[0]![0].repositories[0]!;
  expect(await repository.resolveAssignment()).toMatchObject({ kind: 'repository', repositoryDirectory: f.repository });
  const workspace = { id: randomUUID(), name: 'new workspace', repositoryDirectories: [f.repository] };
  const path = join(f.directory, 'workspaces', workspace.id, 'workspace.json');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(workspace));
  expect(await repository.resolveAssignment()).toEqual({ kind: 'workspace', workspaceId: workspace.id,
    name: workspace.name, repositoryDirectories: workspace.repositoryDirectories });
  expect(await f.conversations.store.read(conversationId({ kind: 'workspace', workspaceId: workspace.id }))).toBeDefined();
});

async function slackAuthorizationDaemon(global: Record<string, unknown>) {
  const directory = getGlobalConfigDir();
  await writeFile(join(directory, 'config.yaml'), JSON.stringify(global));
  const repositories = [join(directory, 'repository'), join(directory, 'second')];
  for (const [index, repository] of repositories.entries()) {
    await mkdir(join(repository, '.takt'), { recursive: true });
    await writeFile(join(repository, '.takt', 'config.yaml'), JSON.stringify({ manager: { slack: { channel_id: `C_REPO_${index}` } } }));
    await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  }
  const client = {
    start: vi.fn<slackClient.SlackClient['start']>().mockResolvedValue(undefined),
    postMessage: vi.fn<slackClient.SlackClient['postMessage']>().mockResolvedValue({ kind: 'delivered', parentTs: 'posted' }),
    postThreadMessage: vi.fn<slackClient.SlackClient['postThreadMessage']>().mockResolvedValue({ kind: 'delivered' }),
    updateMessage: vi.fn<slackClient.SlackClient['updateMessage']>().mockResolvedValue({ kind: 'delivered' }),
    stopAccepting: vi.fn(), close: vi.fn<slackClient.SlackClient['close']>().mockResolvedValue(undefined),
  };
  vi.spyOn(slackClient, 'createSlackClient').mockReturnValue(client);
  const runner = new ControlledTurnRunner();
  const daemon = await startDaemon({ configDirectory: directory,
    owner: { pid: process.pid, identity: { startTime: 'slack-authorization' }, version: 'test', cliPath: '/daemon.js', resident: true },
    tokens: { appToken: 'test-app', botToken: 'test-bot' }, signal: new AbortController().signal,
    runnerFactory(bus) { runner.bus = bus; return runner; } });
  cleanups.push(daemon.close);
  await daemon.watchers.drain();
  await daemon.watchers.close();
  return { ...daemon, repositories, runner, client, receive: client.start.mock.calls[0]![0] };
}

function authorizationMessage(channel: string, user: string, ts = '1700000000.000001'): slackClient.SlackEvent {
  return { type: 'events_api', body: { team_id: 'T1', event: {
    type: 'message', channel, user, ts, text: '状況は？',
  } } };
}

it('rejects a repository allowlist before opening the Slack connection', async () => {
  const directory = getGlobalConfigDir();
  const repository = join(directory, 'repository');
  await mkdir(join(repository, '.takt'), { recursive: true });
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  await writeFile(join(directory, 'config.yaml'), JSON.stringify({ manager: { slack: { allowed_user_ids: ['U_ALLOWED'] } } }));
  await writeFile(join(repository, '.takt', 'config.yaml'), JSON.stringify({
    manager: { slack: { channel_id: 'C_REPO', allowed_user_ids: ['U_REPO'] } },
  }));
  const connect = vi.spyOn(slackClient, 'createSlackClient').mockImplementation(() => { throw new Error('Unexpected Slack connection'); });
  const runner = new ControlledTurnRunner();
  const starting = startDaemon({ configDirectory: directory,
    owner: { pid: process.pid, identity: { startTime: 'legacy-slack' }, version: 'test', cliPath: '/daemon.js' },
    tokens: { appToken: 'test-app', botToken: 'test-bot' }, signal: new AbortController().signal,
    runnerFactory(bus) { runner.bus = bus; return runner; },
  });
  await expect(starting).rejects.toThrow(/manager\.slack\.allowed_user_ids/);
  await expect(starting).rejects.toThrow(/~\/\.takt\/config\.yaml/);
  expect(connect).not.toHaveBeenCalled();
  expect(runner.calls).toEqual([]);
});

it('delivers the global allowed user as human input to both configured Managers', async () => {
  const f = await slackAuthorizationDaemon({ manager: { slack: { allowed_user_ids: ['U_ALLOWED'] } } });
  for (const [index, repository] of f.repositories.entries()) {
    await f.receive(authorizationMessage(`C_REPO_${index}`, 'U_OTHER'));
    expect(f.runner.calls).toHaveLength(index);
    await f.receive(authorizationMessage(`C_REPO_${index}`, 'U_ALLOWED'));
    await vi.waitFor(() => expect(f.runner.calls).toHaveLength(index + 1));
    const call = f.runner.calls[index]!;
    expect(call.input.event).toMatchObject({ source: 'slack', conversationId: conversationId({ kind: 'repository', repositoryDirectory: repository }),
      event: { kind: 'human_command', command: { kind: 'message', text: '状況は？' },
        speaker: { namespace: 'slack-user', id: JSON.stringify(['T1', 'U_ALLOWED']) } } });
    await f.runner.finish(call);
  }
  await f.receive(authorizationMessage('C_OTHER', 'U_ALLOWED'));
  expect(f.runner.calls).toHaveLength(2);
});

it.each([{}, { manager: {} }, { manager: { slack: {} } }, { manager: { slack: { allowed_user_ids: [] } } }])(
  'rejects Manager messages and buttons without a global allowlist: %j', async (global) => {
    const f = await slackAuthorizationDaemon({ ...global,
      director: { slack: { channel_id: 'C_DIRECTOR', allowed_user_ids: ['U_ANY'] } } });
    const submit = vi.spyOn(f.input, 'submit');
    await f.receive(authorizationMessage('C_REPO_0', 'U_ANY'));
    await f.receive({ type: 'interactive', body: { type: 'block_actions', team: { id: 'T1' }, channel: { id: 'C_REPO_0' }, user: { id: 'U_ANY' },
      container: { type: 'message', channel_id: 'C_REPO_0', message_ts: 'posted' }, message: { ts: 'posted' },
      actions: [{ type: 'button', action_id: 'takt_goal_approve', value: JSON.stringify({
        conversationId: conversationId({ kind: 'repository', repositoryDirectory: f.repositories[0]! }), revision: 1 }) }] } });
    expect(submit).not.toHaveBeenCalled();
    expect(f.runner.calls).toEqual([]);
    await f.receive(authorizationMessage('C_DIRECTOR', 'U_ANY'));
    expect(submit).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(f.runner.calls).toHaveLength(1));
    expect(f.runner.calls[0]!.input.event.conversationId).toBe(conversationId({ kind: 'daemon' }));
    await f.runner.finish(f.runner.calls[0]!);
  },
);

it('settles interruption after a save commits before its reply reaches the child and resumes queued input after restart', async () => {
  const f = await fixture();
  accepted(await f.post('active'));
  const active = await f.runner.started(1);
  accepted(await f.post('waiting'));
  const committed = deferred<void>();
  const releaseReply = deferred<void>();
  const replied = deferred<void>();
  const envelope = { protocolVersion: 1 as const, launchId: 'shutdown-race' };
  const runtime = createTurnProcessRuntime({
    onFatal(error) { throw error; },
    createBusiness: () => ({ async close() {}, async execute(input, io) {
      const state = new TurnConversationState(input.state, io);
      try {
        await state.save({ proposal: { revision: state.current.revision + 1, proposals: [] } });
        throw new Error('Expected shutdown before reply');
      } catch (error) {
        if (!io.signal.aborted) throw error;
        return { kind: 'interrupted', change: state.change({ session: { ...state.current.session, sessionId: null } }) };
      }
    } }),
    transport: { async send(message) {
      if (message.kind === 'daemon_request') {
        // 書き込みの完了と返信の到着は別に起きる。返信だけを遅らせる。
        void f.dispatcher.request(message.turn, message.request, new AbortController().signal).then(async (reply) => {
          expect(reply).toMatchObject({ kind: 'state_saved', version: 1 });
          committed.resolve();
          await releaseReply.promise;
          await runtime.receive({ ...envelope, kind: 'daemon_reply', turn: message.turn, requestId: message.requestId, reply });
        }).then(replied.resolve, replied.reject);
      } else if (message.kind === 'turn_finished') {
        expect(message.outcome).toMatchObject({ kind: 'interrupted', change: { expectedVersion: 0 } });
        await f.runner.finish(active, message.outcome);
      }
    } },
  });
  await runtime.receive({ ...envelope, kind: 'initialize', conversationId: f.id, assignment: active.input.state.assignment, configDirectory: f.directory });
  f.runner.beforeClose = () => runtime.receive({ ...envelope, kind: 'shutdown' });
  await runtime.receive({ ...envelope, kind: 'start_turn', input: active.input });
  try {
    await committed.promise;
    expect((await f.conversations.store.read(f.id))?.state).toMatchObject({ version: 1, revision: 1 });
    await f.close();
  } finally { releaseReply.resolve(); }
  await replied.promise;
  const store = new FileEventStore(f.directory);
  const restored = await store.restore();
  const pending = []; for await (const item of restored.pending) pending.push(item);
  expect(pending).toMatchObject([{ state: 'queued', event: { eventId: 'waiting' } }]);
  const state = await f.conversations.store.read(f.id);
  expect(state?.state).toMatchObject({ version: 2, revision: 1, session: { sessionId: null } });
  const persisted = await Promise.all((await readdir(join(f.directory, 'daemon-events'))).filter((name) => name.endsWith('.json'))
    .map(async (name) => JSON.parse(await readFile(join(f.directory, 'daemon-events', name), 'utf8')) as { state: string; event: { eventId: string }; result: import('../core/daemon/messages.js').TurnResult }));
  const settled = persisted.find((record) => record.event.eventId === 'active')!;
  expect(settled.state).toBe('settled');
  await new ConversationStateStore(f.directory).apply(settled.result);
  expect((await f.conversations.store.read(f.id))?.state.version).toBe(2);
  const restarted = await fixture();
  const waiting = await restarted.runner.started(1);
  expect(waiting.input.event.eventId).toBe('waiting');
  expect(waiting.input.state.version).toBe(2);
  await restarted.runner.finish(waiting);
});

it('recovers the reserved goal ID after its registration event leaves the inbox and the child exits', async () => {
  const f = await fixture();
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  const goal = goalRecord();
  const summary = { objective: goal.objective, outOfScope: goal.outOfScope, acceptanceCriteria: goal.acceptanceCriteria, constraints: goal.constraints };
  const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, JSON.stringify(goal));
  expect(await f.conversations.store.save({ conversationId: f.id, operationId: 'reserve', generation: 1 }, {
    operationId: 'reserved-goal', expectedVersion: 0, proposal: { revision: 1, proposals: [{ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',  revision: 1, repositoryDirectory: f.repository, summary }] },
    approvals: [{ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', state: 'reserved', revision: 1, goalId: goal.id, repositoryDirectory: f.repository }],
  }, new AbortController().signal)).toMatchObject({ kind: 'state_saved' });
  const files = new DaemonPersistedFiles(f.directory);
  const inbox = await files.inboxDirectory(f.repository); await mkdir(inbox, { recursive: true });
  const eventPath = join(inbox, 'registered.json');
  await writeFile(eventPath, JSON.stringify({ kind: 'registered', goalId: goal.id, createdAt: '2026-11-03T00:00:00Z' }));
  const source = createWatchSource(f.conversations, async () => {}, (error) => { throw error; });
  const target = (await source.directories()).find((target) => target.kind === 'inbox')!;
  await receiveInboxChange({ target, path: eventPath, removed: false, generation: 'registration', value: {} }, files, f.conversations, f.dispatcher);
  const registration = await f.runner.started(1);
  expect(await readdir(inbox)).toEqual([]);
  expect(((await f.conversations.store.read(f.id))?.state.approvals[0] ?? null)?.state).toBe('reserved');
  await f.runner.finish(registration, { kind: 'interrupted' });
  accepted(await f.dispatcher.accept({ ...input('reapprove', f.id), event: { kind: 'human_command',
    speaker: { namespace: 'local', id: 'operator' }, command: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'approve_summary', revision: 1, conversationId: f.id } } }));
  const retry = await f.runner.started(2);
  const resolve = vi.fn();
  const service = createConversationTurnService(f.directory, { resolve, async close() {} });
  const outcome = await service.execute(retry.input, { signal: retry.signal, progress() {},
    request: (request) => f.dispatcher.request(retry.turn, request, retry.signal) });
  expect(outcome).toMatchObject({ kind: 'completed', result: { kind: 'goal_registered', goal: { id: goal.id } } });
  await f.runner.finish(retry, outcome);
  expect(((await f.conversations.store.read(f.id))?.state.approvals[0] ?? null)).toMatchObject({ state: 'registered', goalId: goal.id });
  expect(await readdir(join(f.repository, '.takt', 'goals'))).toEqual([goal.id]);
  expect(resolve).not.toHaveBeenCalled();
});

it.each([
  { outcome: { kind: 'completed', result: { kind: 'reply', message: 'The requested check passed' } }, status: 'completed', target: 'repository' },
  { outcome: { kind: 'completed', result: { kind: 'error', code: 'operation_failed', message: 'The tool failed' } }, status: 'failed', target: 'repository' },
  { outcome: { kind: 'failed', message: 'The manager process failed' }, status: 'failed', target: 'repository' },
  { outcome: { kind: 'interrupted' }, status: 'interrupted', target: 'repository' },
  { outcome: { kind: 'completed', result: { kind: 'reply', message: 'The selected repository was checked' } }, status: 'completed', target: 'workspace' },
] satisfies Array<{ outcome: TurnOutcome; status: string; target: 'repository' | 'workspace' }>)('delivers a correlated $status result from a $target manager to director without notifying the human', async ({ outcome, status, target }) => {
  const f = await fixture();
  let managerId = f.id;
  const repositoryDirectory = target === 'workspace' ? join(f.directory, 'other-repository') : undefined;
  if (repositoryDirectory !== undefined) {
    await mkdir(repositoryDirectory);
    const workspaceId = randomUUID();
    const directory = join(f.directory, 'workspaces', workspaceId);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'workspace.json'), JSON.stringify({
      id: workspaceId, name: 'Workspace', repositoryDirectories: [f.repository, repositoryDirectory],
    }));
    const assignment = { kind: 'workspace' as const, workspaceId };
    await f.conversations.ensure(assignment);
    managerId = conversationId(assignment);
  }

  const director = conversationId({ kind: 'daemon' });
  accepted(await f.dispatcher.accept(input('director-turn', director)));
  const call = await f.runner.started(1);
  const request = { kind: 'accept_director_message' as const, conversationId: managerId, eventId: 'director-input', requestId: 'director-input',
    text: 'inspect', origin: 'human' as const, occurredAt: '2026-11-03T00:00:00Z',
    ...(repositoryDirectory === undefined ? {} : { repositoryDirectory }) };
  const receipt = await f.dispatcher.request(call.turn, request, call.signal);
  if (receipt.kind !== 'event_accepted') throw new Error('Expected manager acceptance');
  accepted(receipt.admission);
  const { operationId } = receipt.admission;
  const manager = await f.runner.started(2);
  expect(manager.turn.conversationId).toBe(managerId);
  expect(manager.input.event.event).toMatchObject({ kind: 'director_message', text: request.text, origin: request.origin,
    ...(repositoryDirectory === undefined ? {} : { repositoryDirectory }) });
  await f.runner.finish(call);
  await f.runner.finish(manager, outcome);

  const delivery = await f.runner.started(3);
  expect(delivery.turn.conversationId).toBe(director);
  expect(delivery.input.event.event).toEqual({ kind: 'manager_result', managerId, operationId, outcome: status });
  expect(await f.dispatcher.request(delivery.turn, request, delivery.signal)).toMatchObject({ kind: 'error', code: 'forbidden' });
  await f.runner.finish(delivery, { kind: 'completed', result: { kind: 'notice', message: '' } });
  await f.dispatcher.drain();
  const notices = [];
  for await (const notice of f.conversations.notifications.iterate()) notices.push(notice);
  expect(notices).toEqual([]);
  expect(f.dispatcher.hasPendingEvents).toBe(false);
  expect(f.runner.calls).toHaveLength(3);
});

it.each([
  { interrupt: false, next: 'saves a proposal on the next explicit request' },
  { interrupt: true, next: 'can still read the result after interruption' },
])('reads the complete saved result before its event turn and $next', async ({ interrupt }) => {
  const f = await fixture(async (directory) => { await writeFile(join(directory, 'config.yaml'), 'provider: mock\nlanguage: ja\n'); });
  const assignment = { kind: 'daemon' as const };
  const director = conversationId(assignment);
  const store = new ConversationStateStore(f.directory);
  const followUp = '何か結果は届いた？';
  const reply = `#2043 の調査結果\n${'調査記録'.repeat(90)}\n#2053 の調査結果\n${'確認した受け入れ条件'.repeat(90)}\n以上が2件です。`;
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const readReply = async (connection: { url: string; headers?: Record<string, string> }, operationId: string, signal: AbortSignal) => {
    const client = new Client({ name: 'director-result-test', version: 'test' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(connection.url), { requestInit: { headers: connection.headers } }));
      let offset: number | null = 0;
      let content = '';
      do {
        const result = await client.callTool({ name: 'takt_get_director_history',
          arguments: { kind: 'delegation', id: operationId, field: 'reply', offset, maxBytes: 301 } }, undefined, { signal });
        expect(result.isError).not.toBe(true);
        const first = (result.content as Array<{ text: string }>)[0]!;
        const page = (JSON.parse(first.text) as { page: { content: string; nextOffset: number | null } }).page;
        content += page.content;
        offset = page.nextOffset;
      } while (offset !== null);
      return content;
    } finally { await client.close(); }
  };

  const callProvider = vi.fn<ProviderAgent['call']>(async (prompt, options) => {
    const data = turnData(prompt) as { text: string; availableManagerResults?: Array<{ operationId: string; managerId: string }> }
      | { kind: 'manager_result'; operationId: string };
    const connection = options?.mcpServers?.takt_director;
    if (connection?.type !== 'http' || options?.abortSignal === undefined) throw new Error('No Director MCP connection');
    const operationId = 'kind' in data ? data.operationId
      : data.availableManagerResults?.[0]?.operationId ?? data.text.split(' ').at(-1)!;
    const content = await readReply(connection, operationId, options.abortSignal);
    expect(content).toBe(reply);
    const toolId = 'history';
    options.onStream?.({ type: 'tool_use', data: { id: toolId, tool: 'mcp__takt_director__takt_get_director_history', input: { id: operationId } } });
    options.onStream?.({ type: 'tool_result', data: { id: toolId, content, isError: false } });
    return { persona: 'director', status: 'done', content, sessionId: 'director-session', timestamp: new Date() };
  });
  vi.spyOn(providers, 'getProvider').mockReturnValue(makeProvider({ supportsStrictToolAllowlist: true,
    supportedMcpTransports: new Set(['http']), setup: () => ({ call: callProvider }) }));

  const executeDirector = async (call: Awaited<ReturnType<typeof f.runner.started>>) => {
    const business = await createTurnBusiness(f.directory, assignment);
    try {
      const start = parseDaemonProcessMessage({ protocolVersion: 1, launchId: 'director-replies', kind: 'start_turn', input: call.input }, 'director-replies');
      if (start.kind !== 'start_turn') throw new Error('Expected director turn start');
      return await business.execute(start.input, { signal: call.signal,
        progress: (message) => f.dispatcher.post({ kind: 'turn_progress', turn: call.turn, message }),
        request: (request, signal) => f.dispatcher.request(call.turn, request, signal ?? call.signal) });
    } finally { await business.close(); }
  };

  accepted(await f.dispatcher.accept(input('新しい Issue を調べて', director)));
  const first = await f.runner.started(1);
  const request = '最近の Issue を調べて、対応するべき候補を教えてください。';
  const receipt = await f.dispatcher.request(first.turn, { kind: 'accept_director_message', conversationId: f.id,
    eventId: 'investigate', requestId: 'investigate', text: request, origin: 'director', occurredAt: '2026-11-03T00:00:00Z' }, first.signal);
  if (receipt.kind !== 'event_accepted') throw new Error('Expected manager acceptance');
  accepted(receipt.admission);
  const { operationId } = receipt.admission;
  await f.runner.finish(first);
  const manager = await f.runner.started(2);
  expect(manager.input.event.event).toMatchObject({ kind: 'director_message', text: request, origin: 'director' });
  expect((await store.read(director))?.record.proposals).toEqual([]);

  const applying = deferred<void>();
  const apply = deferred<void>();
  const applyResult = f.conversations.apply.bind(f.conversations);
  vi.spyOn(f.conversations, 'apply').mockImplementation(async (result) => {
    if (result.operationId === operationId) { applying.resolve(); await apply.promise; }
    await applyResult(result);
  });
  const completing = f.runner.finish(manager, { kind: 'completed', result: { kind: 'reply', message: reply } });
  try {
    await applying.promise;
    accepted(await f.dispatcher.accept(input(followUp, director)));
    const call = await f.runner.started(3);
    const outcome = await executeDirector(call);
    expect(outcome).toMatchObject({ kind: 'completed', result: { kind: 'reply', message: reply } });
    expect(turnData(callProvider.mock.calls[0]![0])).toEqual({ text: followUp, proposals: [], speaker: { namespace: 'test', id: 'person' },
      availableManagerResults: [{ operationId, managerId: f.id }] });
    await f.runner.finish(call, outcome);
  } finally {
    apply.resolve();
    await completing;
  }

  const delivery = await f.runner.started(4);
  if (interrupt) {
    expect(await f.dispatcher.control({ kind: 'interrupt', ...delivery.turn })).toEqual({ kind: 'interrupted' });
    await f.runner.finish(delivery, { kind: 'interrupted' });
    expect(f.dispatcher.hasPendingEvents).toBe(false);
    accepted(await f.dispatcher.accept(input(`Read saved result ${operationId}`, director)));
    const followUp = await f.runner.started(5);
    expect(followUp.turn.conversationId).toBe(director);
    const outcome = await executeDirector(followUp);
    expect(outcome).toMatchObject({ kind: 'completed', result: { kind: 'reply', message: reply } });
    await f.runner.finish(followUp, outcome);
    expect(f.dispatcher.hasPendingEvents).toBe(false);
    return;
  }

  const outcome = await executeDirector(delivery);
  expect(turnData(callProvider.mock.calls[1]![0])).toEqual({ kind: 'manager_result', operationId, managerId: f.id, outcome: 'completed' });
  expect(callProvider.mock.calls[1]![1]?.outputSchema).toMatchObject({ properties: {
    summary: { type: 'null' }, proposalAction: { type: 'null' },
  } });
  expect(outcome).toMatchObject({ kind: 'completed', result: { kind: 'notice', message: '' } });
  await f.runner.finish(delivery, outcome);
  expect(await f.conversations.notifications.read(`result-${operationId}`)).toBeUndefined();
  expect((await store.read(director))?.record.proposals).toEqual([]);

  const snapshot = await f.dispatcher.snapshot(director, { toolHistory: true });
  try {
    const entries = [];
    for await (const item of snapshot.items) {
      if (item.kind === 'tool_history' && item.history.operationId === delivery.turn.operationId) entries.push(...item.history.history.entries);
    }
    expect(entries).toMatchObject([{ tool: 'mcp__takt_director__takt_get_director_history',
      status: 'success', transcriptSummaryOnly: true, result: reply }]);
  } finally { snapshot.cancel(); }

  vi.spyOn(repositoryDirectory, 'resolveGitRepositoryDirectory').mockResolvedValue(f.repository);
  const command = makeGoalRequest('ja', 'director');
  const agreement = { objective: '確認済みの Issue に対応する', compatibility: '該当なし', acceptanceCriteria: ['確認済みの受け入れ条件を満たす'], constraints: [], outOfScope: [] };
  callProvider.mockImplementationOnce(async (prompt, options) => {
    expect(turnData(prompt)).toMatchObject({ text: getLabel('director.goalProposalRequest', 'ja'), requestProposal: true, proposals: [] });
    expect(options?.sessionId).toBe('director-session');
    return { persona: 'director', status: 'done', content: '', sessionId: 'director-session', timestamp: new Date(), structuredOutput: {
      message: '調査結果に基づく案を用意しました。', proposalAction: { kind: 'create' },
      summary: { ...agreement, managerId: f.id, repositoryDirectory: f.repository },
    } };
  });
  accepted(await f.dispatcher.accept({ ...input('create-proposal-after-result', director),
    event: { kind: 'human_command', command, speaker: { namespace: 'test', id: 'person' } } }));
  const proposalTurn = await f.runner.started(5);
  expect(proposalTurn.turn.conversationId).toBe(director);
  const proposed = await executeDirector(proposalTurn);
  expect(proposed).toMatchObject({ kind: 'completed', proposalEvent: { proposals: [expect.objectContaining({
    managerId: f.id, repositoryDirectory: f.repository, summary: agreement,
  })] } });
  await f.runner.finish(proposalTurn, proposed);
  await f.dispatcher.drain();
  expect((await store.read(director))?.record).toMatchObject({ approvals: [], proposals: [expect.objectContaining({
    managerId: f.id, repositoryDirectory: f.repository, summary: agreement,
  })] });
});

it('processes a director message and records the error when result candidates cannot be read', async () => {
  const f = await fixture();
  const director = conversationId({ kind: 'daemon' });
  const text = 'Check for my saved manager result';
  accepted(await f.dispatcher.accept(input(text, director)));
  const call = await f.runner.started(1);
  const service = goalAnswerService(f.directory, async ({ prompt }) => {
    expect(turnData(prompt)).toEqual({ text, proposals: [], speaker: { namespace: 'test', id: 'person' }, managerResultLookupFailed: true });
    return { message: 'I could not verify the result', summary: null, sessionId: 'director-session', assignment: undefined };
  });
  const malformed = join(f.directory, 'daemon-events', 'invalid-event.json');
  await writeFile(malformed, '{', { mode: 0o600 });
  try {
    const outcome = await service.execute({ ...call.input, managerResultCandidates: [{ operationId: randomUUID(), managerId: f.id }] },
      { signal: call.signal, progress() {}, request: (request) => f.dispatcher.request(call.turn, request, call.signal) });
    expect(outcome).toMatchObject({ kind: 'completed', result: { kind: 'reply', message: 'I could not verify the result' } });
    expect(await readFile(malformed, 'utf8')).toBe('{');
    const logDirectory = join(f.directory, 'daemon-logs');
    const logs = await Promise.all((await readdir(logDirectory)).map(async (name) => JSON.parse(await readFile(join(logDirectory, name), 'utf8')) as unknown));
    expect(logs).toContainEqual(expect.objectContaining({ level: 'error', message: expect.stringContaining('Cannot read saved manager results') }));
    await f.runner.finish(call, outcome);
  } finally { await unlink(malformed); }
});

it.each(['saved', 'no-notification', 'no-update', 'previous-subject', 'save-failure', 'partial-failure', 'partial-duplicate', 'human', 'turn-failure'] as const)(
  'preserves the Director output alongside notices according to what the turn reports (%s)', async (scenario) => {
    const delivered = vi.fn<DirectorNotificationDelivery['deliver']>(async () => {});
    vi.spyOn(slackPorts, 'createDaemonSlackPorts').mockResolvedValue({ listening: false, directorNotificationsEnabled: true, notifications: { deliver: delivered },
      delivery: { async deliver() { return { kind: 'delivered' }; } }, stopAccepting() {}, async close() {} });
    const f = await fixture();
    const assignment = { kind: 'daemon' as const };
    const director = conversationId(assignment);
    const outputs: PortOutput[] = [];
    const opened = await f.input.open({ conversationId: director, assignment, speaker: { namespace: 'local', id: 'operator' },
      binding: { port: 'tui', key: 'director', counterpart: { namespace: 'local', id: 'operator' } } }, {
      async deliver(_id, output) { outputs.push(output); return { kind: 'delivered' }; },
    });
    opened.read.cancel();
    const target = { managerId: f.id, cwd: f.repository, goalId: randomUUID() };
    const subject = { key: 'goal-scope', state: 'completed', target };
    const human = scenario === 'human';
    const observation = { kind: 'watch_failed' as const, reason: 'Could not observe progress', targetId: 'goal', generation: 'v1',
      observedAt: '2026-11-03T00:00:00Z' };
    const command = input(`director-notice-${scenario}`, director);
    const admitted = await f.dispatcher.accept(human ? command : { ...command, source: 'watcher', event: { kind: 'watch_observation', observation } });
    accepted(admitted);
    const turn = await f.runner.started(1);
    if (scenario === 'previous-subject') {
      await f.conversations.notifications.save({ id: randomUUID(), message: 'Earlier report', turnOperationId: randomUUID(), subject }, turn.signal);
    }
    if (scenario === 'save-failure') vi.spyOn(f.conversations.notifications, 'save').mockRejectedValueOnce(new Error('Cannot save report'));
    const notificationId = randomUUID();
    const text = 'The work is complete.';
    const unsent = 'A second result still needs attention.';
    const missingNotice = scenario === 'no-notification' || scenario === 'no-update';
    const partial = scenario === 'partial-failure' || scenario === 'partial-duplicate';
    const reply = scenario === 'saved' || scenario === 'no-update' ? '' : partial ? unsent : text;
    const prefix = `${target.cwd} (${target.goalId}): `;
    const message = prefix + text;
    const service = goalAnswerService(f.directory, async (request) => {
      request.onText?.('Model text preceding the tool');
      request.onActivity?.({ kind: 'thinking' });
      if (!missingNotice) {
        const receipt = request.requestDaemon!({ kind: 'notify_director', notificationId, message, subject });
        if (scenario === 'save-failure') await expect(receipt).rejects.toThrow('Cannot save report');
        else await receipt;
      }
      if (partial) {
        if (scenario === 'partial-failure') vi.spyOn(f.conversations.notifications, 'save').mockRejectedValueOnce(new Error('Cannot save second report'));
        const receipt = request.requestDaemon!({ kind: 'notify_director', notificationId: randomUUID(), message: prefix + unsent, subject });
        if (scenario === 'partial-failure') await expect(receipt).rejects.toThrow('Cannot save second report');
        else expect(await receipt).toMatchObject({ kind: 'notification_saved', saved: false });
      }
      if (scenario === 'turn-failure') throw new Error('Provider failed after saving a notice');
      return { message: reply, summary: null, sessionId: 'director-session', assignment: undefined };
    });
    const outcome = await service.execute(turn.input, { signal: turn.signal,
      progress: (message) => f.dispatcher.post({ kind: 'turn_progress', turn: turn.turn, message }),
      request: (request, signal) => f.dispatcher.request(turn.turn, request, signal ?? turn.signal) });
    await f.runner.finish(turn, outcome);
    const result = scenario === 'saved' ? { kind: 'notice', message: '' }
      : scenario === 'turn-failure' ? expect.objectContaining({ kind: 'error', code: 'operation_failed', message: expect.stringContaining('Provider failed') })
      : { kind: 'reply', message: reply };
    const saved = scenario === 'saved' || human || partial || scenario === 'turn-failure';
    await vi.waitFor(() => {
      expect(outputs.filter((output) => output.kind === 'result')).toEqual([{ kind: 'result', operationId: turn.turn.operationId, result }]);
      expect(outputs.filter((output) => output.kind === 'turn_text').map((output) => output.message))
        .toEqual(human ? ['Model text preceding the tool'] : []);
      expect(outputs).toContainEqual(expect.objectContaining({ kind: 'activity', activity: { kind: 'thinking' } }));
      expect(delivered.mock.calls.flatMap(([batch]) => batch).map(({ id, message }) => ({ id, message })))
        .toEqual(saved ? [{ id: notificationId, message }] : []);
    });
    if (saved) {
      const attribution = { author: 'director', context: 'repository', prefixLength: prefix.length };
      expect(outputs.filter((output) => output.kind === 'notice')).toEqual([{ kind: 'notice', id: notificationId, message, directorNotice: attribution }]);
      const snapshot = await f.input.snapshot(opened.attachmentId);
      try {
        const displays = [];
        for await (const item of snapshot.items) if (item.kind === 'display_event') displays.push(item);
        expect(displays).toContainEqual(expect.objectContaining({ kind: 'display_event', event: { id: notificationId, message }, directorNotice: attribution }));
      } finally { snapshot.cancel(); }
    }
  });

async function expireNotificationWrites<T>(directory: string, notificationId: string, stage: 'ready' | 'complete' | 'dispatching',
  exhausted: boolean, run: () => Promise<T>): Promise<T> {
  const recovery = join(directory, 'director-notification-recovery');
  const path = join(recovery, `${createHash('sha256').update(notificationId).digest('hex')}.json`);
  const releases = Array.from({ length: 3 }, () => deferred<void>());
  const pauses: { signal: AbortSignal; expire: () => void }[] = [];
  const { open } = await vi.importActual<typeof files>('node:fs/promises');
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const cleared = vi.spyOn(globalThis, 'clearTimeout');
  const pause = async (signal: AbortSignal) => {
    const timer = timers.mock.calls.filter(([, delay], index) => delay === DAEMON_SAVE_TIMEOUT_MS
      && !cleared.mock.calls.some(([handle]) => handle === timers.mock.results[index]?.value)).at(-1);
    if (timer === undefined) throw new Error('Expected the storage deadline timer');
    pauses.push({ signal, expire: () => { timer[0](); } });
    await releases[pauses.length - 1]!.promise;
  };
  let finalSignal: AbortSignal | undefined;
  const prepare = daemonPrivateFiles.preparePrivateFileWrite;
  const writing = vi.spyOn(daemonPrivateFiles, 'preparePrivateFileWrite').mockImplementation((...args) => {
    const write = prepare(...args);
    if (args[0] !== path || (JSON.parse(args[1].toString()) as { stage: string }).stage !== stage) return write;
    return async (signal) => {
      if (pauses.length < 2) await pause(signal);
      else finalSignal = signal;
      await write(signal);
    };
  });
  const synchronizing = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    const signal = finalSignal;
    if (signal !== undefined && args[0] === recovery && args[1] === 'r') {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        finalSignal = undefined;
        await pause(signal);
        if (exhausted) signal.throwIfAborted();
        await sync();
      };
    }
    return handle;
  });

  const operation = run();
  void operation.catch(() => undefined);
  try {
    for (const [index, release] of releases.entries()) {
      await vi.waitFor(() => expect(pauses).toHaveLength(index + 1), { timeout: 6_000 });
      if (index === 2) expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ stage });
      const { signal, expire } = pauses[index]!;
      expect(signal.aborted).toBe(false);
      expire();
      expect(signal.reason).toMatchObject({ name: 'TimeoutError', message: 'I/O deadline exceeded' });
      release.resolve();
      const delay = DAEMON_SAVE_RETRY_DELAYS_MS[index];
      if (delay !== undefined) {
        await vi.waitFor(() => expect(timers.mock.calls.some(([, wait]) => wait === delay)).toBe(true));
      }
    }
    return await operation;
  } finally {
    for (const release of releases) release.resolve();
    await operation.catch(() => undefined);
    cleared.mockRestore();
    timers.mockRestore();
    synchronizing.mockRestore();
    writing.mockRestore();
  }
}

const directorMcpNoticeScenarios = ['notice-only', 'second-target-rejected', 'batch-restart', 'batch-response-lost',
  ...(process.platform === 'win32' ? [] : ['ready-after-deadline', 'ready-deadline-exhausted'] as const)] as const;
it.each(directorMcpNoticeScenarios)('finishes a Director event through the provider and MCP (%s)', async (scenario) => {
  const acceptedNotice = 'The first PR merged.';
  const deliveryRequested = deferred<void>();
  const acceptedBatches: string[][] = [];
  const restart = scenario === 'batch-restart' || scenario === 'batch-response-lost';
  const readyDeadline = scenario === 'ready-after-deadline' || scenario === 'ready-deadline-exhausted';
  const exhausted = scenario === 'ready-deadline-exhausted';
  const noticeOnly = scenario === 'notice-only' || readyDeadline;
  const deliver = vi.fn(async (batch: readonly { id: string; message: string }[]) => {
    if (batch.some(({ message }) => message === acceptedNotice)) {
      deliveryRequested.resolve();
      if (scenario === 'batch-response-lost') throw new Error('Lost the response from the notification destination');
      acceptedBatches.push(batch.map(({ id }) => id));
    }
  });
  if (restart) {
    vi.spyOn(slackPorts, 'createDaemonSlackPorts').mockResolvedValue({ listening: false, directorNotificationsEnabled: true, notifications: { deliver },
      delivery: { async deliver() { return { kind: 'delivered' }; } }, stopAccepting() {}, async close() {} });
  }
  const f = await fixture(async (directory) => { await writeFile(join(directory, 'config.yaml'), 'provider: mock\nlanguage: en\n'); });
  const assignment = { kind: 'daemon' as const };
  const director = conversationId(assignment);
  const outputs: PortOutput[] = [];
  if (readyDeadline) {
    const speaker = { namespace: 'local', id: 'operator' };
    const opened = await f.input.open({ conversationId: director, assignment, speaker,
      binding: { port: 'tui', key: 'director-mcp-notice', counterpart: speaker } }, {
      async deliver(_id, output) { outputs.push(output); return { kind: 'delivered' }; },
    });
    opened.read.cancel();
  }
  const unsent = 'The second PR still needs human review.';
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const call = vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    const connection = options?.mcpServers?.takt_director;
    if (connection?.type !== 'http' || options?.abortSignal === undefined) throw new Error('No Director MCP connection');
    const client = new Client({ name: 'director-notice-test', version: 'test' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(connection.url), { requestInit: { headers: connection.headers } }));
      const notify = (message: string, target?: { cwd: string; managerId: string; goalId: string }) => client.callTool({ name: 'takt_notify_human',
        arguments: { message, ...(target === undefined ? {} : { target }) } }, undefined, { signal: options.abortSignal });
      const first = await notify(acceptedNotice);
      if (exhausted) {
        expect(first.isError).toBe(true);
        expect(firstTextContent(first.content)).toContain('I/O deadline exceeded');
      } else {
        expect(first.isError).not.toBe(true);
        expect(JSON.parse(firstTextContent(first.content))).toMatchObject({ message: acceptedNotice, saved: true });
      }
      if (scenario === 'second-target-rejected') {
        const rejected = await notify(unsent, { cwd: f.repository, managerId: `manager-${'a'.repeat(64)}`, goalId: randomUUID() });
        expect(rejected.isError).toBe(true);
        expect(firstTextContent(rejected.content)).toContain('Manager is outside the daemon assignment');
      }
      return { persona: 'director', status: 'done', timestamp: new Date(), content: '', structuredOutput: {
        message: noticeOnly ? '' : unsent, summary: null, proposalAction: null,
      } };
    } finally { await client.close(); }
  });
  vi.spyOn(providers, 'getProvider').mockReturnValue(makeProvider({ supportsStrictToolAllowlist: true,
    supportedMcpTransports: new Set(['http']), setup: () => ({ call }) }));
  const command = input(`director-${scenario}`, director);
  accepted(await f.dispatcher.accept(restart ? command : { ...command, source: 'watcher', event: {
    kind: 'watch_observation', observation: { kind: 'watch_failed', reason: 'Could not observe progress', targetId: 'goal', generation: 'v1',
      observedAt: '2026-11-03T00:00:00Z' },
  } }));
  const turn = await f.runner.started(1);
  const request = vi.spyOn(f.dispatcher, 'request');
  const business = await createTurnBusiness(f.directory, assignment);
  try {
    const outcome = await business.execute(turn.input, { signal: turn.signal,
      progress: (message) => f.dispatcher.post({ kind: 'turn_progress', turn: turn.turn, message }),
      request: (payload, signal) => {
        const request = () => f.dispatcher.request(turn.turn, payload, signal ?? turn.signal);
        return readyDeadline && payload.kind === 'notify_director'
          ? expireNotificationWrites(f.directory, payload.notificationId, 'ready', exhausted, request) : request();
      } });
    if (restart) {
      const logged: string[] = [];
      const restoreLog = installDaemonErrorLog(async (message) => { logged.push(message); });
      cleanups.push(async () => { restoreLog(); });
      const markSettled = FileEventStore.prototype.markSettled;
      const settlement = vi.spyOn(FileEventStore.prototype, 'markSettled').mockImplementation(async function (this: FileEventStore, eventId, result) {
        if (result.operationId !== turn.turn.operationId) return markSettled.call(this, eventId, result);
        await deliveryRequested.promise;
        throw new Error('Unable to settle after requesting notification delivery');
      });
      await f.runner.finish(turn, outcome);
      expect(deliver).toHaveBeenCalledOnce();
      expect(acceptedBatches).toHaveLength(scenario === 'batch-response-lost' ? 0 : 1);
      expect(f.runner.committed).toEqual([]);
      const batchPath = join(f.directory, 'director-notification-recovery',
        `batch-${createHash('sha256').update(turn.turn.operationId).digest('hex')}.json`);
      const stage = scenario === 'batch-response-lost' ? 'sending' : 'returned';
      expect(JSON.parse(await readFile(batchPath, 'utf8'))).toMatchObject({ stage });
      await stopWithUnsettledTurn(f);
      settlement.mockRestore();
      const store = new FileEventStore(f.directory);
      const pending = [];
      for await (const record of (await store.restore()).pending) pending.push(record);
      expect(pending).toContainEqual(expect.objectContaining({ state: 'settling', result: expect.objectContaining(turn.turn) }));
      const resumed = await fixture();
      await resumed.dispatcher.drain();
      expect(resumed.runner.committed).toContainEqual(expect.objectContaining(turn.turn));
      await resumed.close();
      const notices: { id: string }[] = [];
      for await (const notice of resumed.conversations.notifications.iterate()) if (notice.turnOperationId === turn.turn.operationId) notices.push(notice);
      expect(notices).toHaveLength(1);
      expect(deliver.mock.calls.filter(([batch]) => batch.some(({ id }) => id === notices[0]!.id))).toHaveLength(1);
      expect(acceptedBatches).toEqual(scenario === 'batch-response-lost' ? [] : [[notices[0]!.id]]);
      expect(JSON.parse(await readFile(batchPath, 'utf8'))).toMatchObject({ stage });
      if (scenario === 'batch-response-lost') {
        await vi.waitFor(() => expect(logged).toContain(`Cannot confirm Director Slack batch delivery: ${turn.turn.operationId}`));
      }
      return;
    }
    const finished = parseTurnProcessMessage({ protocolVersion: 1, launchId: 'director-notice', kind: 'turn_finished', turn: turn.turn, outcome }, 'director-notice');
    if (finished.kind !== 'turn_finished') throw new Error('Expected director turn completion');
    await f.runner.finish(turn, finished.outcome);
  } finally { await business.close(); }
  expect(request.mock.calls.filter(([, payload]) => payload.kind === 'notify_director')).toHaveLength(1);
  const notices = [];
  for await (const notice of f.conversations.notifications.iterate()) if (notice.turnOperationId === turn.turn.operationId) notices.push(notice.message);
  expect(notices).toEqual([acceptedNotice]);
  if (readyDeadline) {
    await f.conversations.close();
    expect(outputs.filter((output) => output.kind === 'notice' && output.message === acceptedNotice)).toHaveLength(exhausted ? 0 : 1);
  }
  const saves = await new FileEventStore(f.directory).readTurns(director);
  const result = { kind: noticeOnly && !exhausted ? 'notice' : 'reply', message: noticeOnly ? '' : unsent };
  expect(saves).toContainEqual(expect.objectContaining({ operationId: turn.turn.operationId, outcome: expect.objectContaining({ kind: 'completed', result }) }));
});

it.each([
  { lookup: 'stat', exhausted: false },
  { lookup: 'lstat', exhausted: false },
  { lookup: 'stat', exhausted: true },
  { lookup: 'lstat', exhausted: true },
] as const)('retries Director notification scan $lookup failures (exhausted: $exhausted)', async ({ lookup, exhausted }) => {
  const deliver = vi.fn(async (_batch: readonly { id: string; message: string }[]) => {});
  vi.spyOn(slackPorts, 'createDaemonSlackPorts').mockResolvedValueOnce({
    listening: false, directorNotificationsEnabled: true, notifications: { deliver },
    delivery: { async deliver() { return { kind: 'delivered' }; } }, stopAccepting() {}, async close() {},
  });
  const f = await fixture();
  const assignment = { kind: 'daemon' as const };
  const director = conversationId(assignment);
  const speaker = { namespace: 'local', id: 'operator' };
  const outputs: PortOutput[] = [];
  const connection = await f.input.open({ conversationId: director, assignment, speaker,
    binding: { port: 'tui', key: 'scan-recovery', counterpart: speaker } }, {
    async deliver(_id, output) { outputs.push(output); return { kind: 'delivered' }; },
  });
  connection.read.cancel();

  accepted(await f.dispatcher.accept(input('scan-recovery', director)));
  const first = await f.runner.started(1);
  const next = await f.dispatcher.accept(input('queued-during-scan-recovery', director));
  accepted(next);
  const notificationId = randomUUID();
  const message = 'The first PR merged.';
  expect(await f.dispatcher.request(first.turn, { kind: 'notify_director', notificationId, message }, first.signal))
    .toEqual({ kind: 'notification_saved', notificationId, saved: true });

  const notices = join(f.directory, 'director-notifications');
  const target = lookup === 'stat' ? notices : join(notices, `${createHash('sha256').update(notificationId).digest('hex')}.json`);
  const original = files[lookup];
  const failedRead = vi.fn();
  const starts = vi.spyOn(f.runner, 'start');
  const commits = vi.spyOn(f.runner, 'resultCommitted');
  const scan = vi.spyOn(files, lookup).mockImplementation(async (path, options) => {
    if (path === target && (failedRead.mock.calls.length === 0 || exhausted)) {
      failedRead();
      throw Object.assign(new Error('Director notification scan failed'), { code: 'EIO' });
    }
    return original(path, options);
  });
  if (!exhausted) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const finish = f.runner.finish(first);
  const firstOutputs = () => outputs.filter((output) => output.kind === 'result' && output.operationId === first.turn.operationId);
  try {
    await vi.waitFor(() => expect(failedRead).toHaveBeenCalledOnce());
    expect(firstOutputs()).toHaveLength(1);
    expect(deliver).not.toHaveBeenCalled();
    if (exhausted) {
      await finish;
      expect(failedRead).toHaveBeenCalledTimes(3);
      expect(firstOutputs()).toHaveLength(1);
      expect(deliver).not.toHaveBeenCalled();
      expect(f.runner.committed).toEqual([]);
      expect(f.runner.calls).toHaveLength(1);
      const history = await new FileEventStore(f.directory).readTurns(director);
      expect(history).toEqual([
        expect.objectContaining({ operationId: first.turn.operationId, pending: false }),
        expect.objectContaining({ operationId: next.operationId, pending: true }),
      ]);
      expect(history[0]?.outcome).toBeUndefined();
      return;
    }

    accepted(await f.post('independent-during-scan-recovery'));
    const other = await f.runner.started(2);
    expect(other.turn.conversationId).toBe(f.id);
    await f.runner.finish(other);
    expect(f.runner.committed).toEqual([other.turn]);
    expect(f.runner.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(DAEMON_SAVE_RETRY_DELAYS_MS[0]);
    await finish;
    expect(f.runner.committed).toEqual([other.turn, first.turn]);
    const after = await f.runner.started(3);
    expect(after.turn.operationId).toBe(next.operationId);
    expect(commits.mock.invocationCallOrder[1]).toBeLessThan(starts.mock.invocationCallOrder[1]!);
    expect(firstOutputs()).toEqual([{ kind: 'result', operationId: first.turn.operationId,
      result: { kind: 'reply', message: 'scan-recovery' } }]);
    expect(deliver).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ id: notificationId, message, turnOperationId: first.turn.operationId }),
    ], expect.any(Function));
    await f.runner.finish(after);
    await f.dispatcher.drain();
    expect(await new FileEventStore(f.directory).readTurns(director)).toEqual([
      expect.objectContaining({ operationId: first.turn.operationId, pending: false, outcome: { kind: 'completed', result: { kind: 'reply', message: 'scan-recovery' } } }),
      expect.objectContaining({ operationId: next.operationId, pending: false, outcome: expect.objectContaining({ kind: 'completed' }) }),
    ]);
  } finally {
    vi.useRealTimers();
    scan.mockRestore();
    if (!f.runner.committed.includes(first.turn)) await stopWithUnsettledTurn(f);
    await finish;
  }
}, 12_000);

it.each([
  { code: 'EIO', showInResult: false, syncFailures: 0, stopAfterOutput: true },
  ...(process.platform === 'win32' ? [] : [
    { code: 'EIO', showInResult: false, syncFailures: 0, stopAfterOutput: true, recoveryDeadline: true } as const,
  ]),
  { code: 'EIO', showInResult: false, syncFailures: 0 },
  { code: 'EAGAIN', showInResult: false, syncFailures: 0 },
  { code: 'EAGAIN', showInResult: true, syncFailures: 0 },
  ...(process.platform === 'win32' ? [] : [
    { code: 'EAGAIN', showInResult: false, syncFailures: 1 },
    { code: 'EAGAIN', showInResult: true, syncFailures: 1 },
    { code: 'EAGAIN', showInResult: false, syncFailures: 3 },
    { code: 'EAGAIN', showInResult: true, syncFailures: 3 },
  ] as const),
] as const)('settles a Director proposal after $code (result: $showInResult, sync failures: $syncFailures, stop: $stopAfterOutput, recovery deadline: $recoveryDeadline)', async (scenario) => {
  const { code, showInResult, syncFailures } = scenario;
  const stopAfterOutput = 'stopAfterOutput' in scenario;
  const f = await fixture();
  const assignment = { kind: 'daemon' as const };
  const director = conversationId(assignment);
  const speaker = { namespace: 'local', id: 'operator' };
  const outputs: PortOutput[] = [];
  const opened = await f.input.open({ conversationId: director, assignment, speaker,
    binding: { port: 'tui', key: 'director-proposal', counterpart: speaker } }, {
    async deliver(_id, output) { outputs.push(output); return { kind: 'delivered' }; },
  });
  opened.read.cancel();
  const submit = (requestId: string) => f.input.submit({ attachmentId: opened.attachmentId, requestId, speaker,
    command: { kind: 'message', text: requestId } });
  const first = await submit('prepare-proposal');
  if (first.kind !== 'accepted') throw new Error('Expected the first Director message to be accepted');
  const firstTurn = await f.runner.started(1);
  const noticeId = `proposal-${first.operationId}`;
  const noticePath = join(f.directory, 'director-notifications', `${createHash('sha256').update(noticeId).digest('hex')}.json`);
  const proposal = { proposalId: randomUUID(), revision: 1, managerId: f.id, repositoryDirectory: f.repository,
    summary: { objective: 'Prepare a proposal', outOfScope: [], acceptanceCriteria: ['The proposal is available'], constraints: [] } };
  const proposalEvent = { proposals: [proposal], message: 'A proposal is ready' };
  const notification = { id: noticeId, conversationId: director, turnOperationId: first.operationId,
    message: proposalEvent.message, proposalEvent: { proposals: proposalEvent.proposals } };
  const firstOutcome: TurnOutcome = { kind: 'completed', result: showInResult
    ? { kind: 'notice', message: proposalEvent.message } : { kind: 'reply', message: 'Prepared the proposal' }, proposalEvent };
  const nextOutcome: TurnOutcome = { kind: 'completed', result: { kind: 'reply', message: 'Follow-up complete' } };

  const prepareWrite = daemonPrivateFiles.preparePrivateFileWrite;
  let notificationWriteCompleted = false;
  vi.spyOn(daemonPrivateFiles, 'preparePrivateFileWrite').mockImplementation((...args) => {
    const [path] = args;
    const write = prepareWrite(...args);
    if (path !== noticePath) return write;
    return async (signal) => {
      await write(signal);
      notificationWriteCompleted = true;
    };
  });
  const rename = vi.spyOn(files, 'rename');
  const lstat = files.lstat;
  const failure = Object.assign(new Error('Notification index read failed'), { code });
  let injected = 0;
  const open = files.open;
  const openSpy = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (syncFailures > 0 && args[0] === dirname(noticePath) && args[1] === 'r'
      && rename.mock.calls.some(([, destination]) => destination === noticePath)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (injected < syncFailures) {
          injected++;
          throw Object.assign(new Error('Notification directory sync failed'), { code: 'EAGAIN' });
        }
        await sync();
      };
    }
    return handle;
  });
  vi.spyOn(files, 'lstat').mockImplementation(async (path, options) => {
    if (!stopAfterOutput && syncFailures === 0 && path === noticePath && options?.bigint === true && notificationWriteCompleted && injected === 0) {
      injected++;
      throw failure;
    }
    return lstat(path, options);
  });
  const logged: string[] = [];
  const restoreLog = installDaemonErrorLog(async (message) => { logged.push(message); });
  cleanups.push(async () => { restoreLog(); });

  if (stopAfterOutput) {
    const next = await submit('follow-up');
    if (next.kind !== 'accepted') throw new Error('Expected the follow-up Director message to be accepted');
    const markSettled = FileEventStore.prototype.markSettled;
    const noticeOutputs = () => outputs.filter((output) => output.kind === 'notice' && output.id === noticeId);
    const recoveryDirectory = join(f.directory, 'director-notification-recovery');
    const recoveryPath = join(recoveryDirectory, basename(noticePath));
    const settlement = vi.spyOn(FileEventStore.prototype, 'markSettled').mockImplementation(async function (this: FileEventStore, eventId, result) {
      if (result.operationId !== first.operationId) return markSettled.call(this, eventId, result);
      expect(noticeOutputs()).toHaveLength(1);
      expect(JSON.parse(await readFile(recoveryPath, 'utf8'))).toMatchObject({ stage: 'dispatching' });
      throw new Error('Stop after the individual proposal notice');
    });
    await f.runner.finish(firstTurn, firstOutcome);
    await stopWithUnsettledTurn(f);
    expect(settlement.mock.calls.filter(([, result]) => result.operationId === first.operationId)).toHaveLength(1);
    settlement.mockRestore();
    expect(f.runner.calls.map(({ turn }) => turn.operationId)).toEqual([first.operationId]);
    expect(f.runner.committed).toEqual([]);
    expect(noticeOutputs()).toEqual([{ kind: 'notice', id: noticeId, message: notification.message }]);
    expect(JSON.parse(await readFile(recoveryPath, 'utf8'))).toMatchObject({ stage: 'dispatching' });
    const store = new FileEventStore(f.directory);
    const pending = [];
    for await (const record of (await store.restore()).pending) pending.push(record);
    expect(pending).toHaveLength(2);
    expect(pending).toEqual(expect.arrayContaining([
      expect.objectContaining({ state: 'settling', result: expect.objectContaining({ operationId: first.operationId, outcome: firstOutcome }) }),
      expect.objectContaining({ state: 'queued', event: expect.objectContaining({ operationId: next.operationId }) }),
    ]));

    const sent = vi.spyOn(DaemonConversations.prototype, 'send');
    const committed = vi.spyOn(ControlledTurnRunner.prototype, 'resultCommitted');
    const started = vi.spyOn(ControlledTurnRunner.prototype, 'start');
    const persisted = vi.fn<(operationId: string) => void>();
    vi.spyOn(FileEventStore.prototype, 'markSettled').mockImplementation(async function (this: FileEventStore, eventId, result) {
      await markSettled.call(this, eventId, result);
      persisted(result.operationId);
    });

    let resumed: Awaited<ReturnType<typeof fixture>>;
    if ('recoveryDeadline' in scenario) {
      const timers = vi.spyOn(globalThis, 'setTimeout');
      const cleared = vi.spyOn(globalThis, 'clearTimeout');
      const abort = vi.spyOn(AbortController.prototype, 'abort');
      const entered = deferred<Array<() => void>>();
      const release = deferred<void>();
      const synchronized = vi.fn();
      const failure = Object.assign(new Error('Dispatch recovery directory sync failed'), { code: 'EIO' });
      let syncAttempts = 0;
      const recoverySync = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[0] === recoveryDirectory && args[1] === 'r') {
          const sync = handle.sync.bind(handle);
          handle.sync = async () => {
            const attempt = ++syncAttempts;
            if (attempt <= 2) throw failure;
            if (attempt === 3) {
              entered.resolve(timers.mock.calls.flatMap(([callback, delay], index) =>
                delay === DAEMON_SAVE_TIMEOUT_MS && !cleared.mock.calls.some(([timer]) => timer === timers.mock.results[index]?.value)
                  ? [callback] : []));
              await release.promise;
            }
            await sync();
            synchronized();
          };
        }
        return handle;
      });
      try {
        resumed = await fixture();
        await vi.waitFor(() => expect(syncAttempts).toBe(3), { timeout: 6_000 });
        const deadlines = await entered.promise;
        expect(deadlines).toHaveLength(1);
        deadlines[0]!();
        const deadlineAborts = abort.mock.calls.filter(([reason]) => reason instanceof DOMException && reason.name === 'TimeoutError');
        expect(deadlineAborts).toEqual([[expect.objectContaining({ message: 'I/O deadline exceeded' })]]);
        expect(synchronized).not.toHaveBeenCalled();
        expect(persisted).not.toHaveBeenCalled();
        expect(committed).not.toHaveBeenCalled();
        expect(started).not.toHaveBeenCalled();
        release.resolve();
        await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
        expect(syncAttempts).toBe(3);
        expect(synchronized).toHaveBeenCalledOnce();
        expect(synchronized).toHaveBeenCalledBefore(persisted);
      } finally {
        release.resolve();
        recoverySync.mockRestore();
        abort.mockRestore();
        cleared.mockRestore();
        timers.mockRestore();
      }
    } else {
      resumed = await fixture();
      await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    }

    expect(persisted).toHaveBeenCalledExactlyOnceWith(first.operationId);
    expect(committed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(firstTurn.turn));
    expect(persisted).toHaveBeenCalledBefore(committed);
    expect(committed).toHaveBeenCalledBefore(started);
    const followUp = await resumed.runner.started(1);
    expect(followUp.turn.operationId).toBe(next.operationId);
    expect(followUp.input.event.event).toMatchObject({ kind: 'human_command', command: { kind: 'message', text: 'follow-up' } });
    expect(await store.readTurns(director)).toContainEqual(expect.objectContaining({ operationId: first.operationId, outcome: firstOutcome }));
    const history = [];
    for await (const notice of resumed.conversations.notifications.iterate()) if (notice.id === noticeId) history.push(notice);
    expect(history).toEqual([notification]);
    expect(rename.mock.calls.filter(([, destination]) => destination === noticePath)).toHaveLength(1);
    expect(sent.mock.calls.filter(([, output]) => output.kind === 'notice' && output.id === noticeId)).toHaveLength(0);
    await resumed.runner.finish(followUp, nextOutcome);
    await resumed.dispatcher.drain();
    return;
  }

  await f.runner.finish(firstTurn, firstOutcome);
  openSpy.mockRestore();
  if (syncFailures === 3) {
    const committed = f.runner.committed.some((turn) => turn.operationId === first.operationId);
    if (!committed) await stopWithUnsettledTurn(f);
    expect(injected).toBe(3);
    expect(committed).toBe(false);
    expect(outputs.filter((output) => output.kind === 'notice' && output.id === noticeId
      || output.kind === 'result' && output.operationId === first.operationId)).toEqual([]);
    expect(rename.mock.calls.filter(([, destination]) => destination === noticePath)).toHaveLength(1);
    const sent = vi.spyOn(DaemonConversations.prototype, 'send');
    const synchronize = vi.spyOn(daemonPrivateFiles, 'syncPrivateDirectory');
    const resumed = await fixture();
    await resumed.dispatcher.drain();
    const deliveries = sent.mock.calls.map(([, output]) => output);
    expect(deliveries.filter((output) => output.kind === 'notice' && output.id === noticeId)).toHaveLength(showInResult ? 0 : 1);
    expect(deliveries.filter((output) => output.kind === 'result' && output.operationId === first.operationId)).toEqual([
      expect.objectContaining({ result: firstOutcome.result }),
    ]);
    expect(await resumed.conversations.notifications.read(noticeId)).toMatchObject(notification);
    expect(synchronize.mock.calls.filter(([path]) => path === dirname(noticePath))).toHaveLength(1);
    expect(rename.mock.calls.filter(([, destination]) => destination === noticePath)).toHaveLength(1);
    expect(resumed.runner.committed).toContainEqual(expect.objectContaining(firstTurn.turn));
    return;
  }
  expect(injected).toBe(1);
  expect(notificationWriteCompleted).toBe(true);
  const next = await submit('follow-up');
  if (next.kind !== 'accepted') throw new Error('Expected the follow-up Director message to be accepted');
  await f.dispatcher.drain();
  expect(f.runner.calls.map(({ turn }) => turn.operationId)).toEqual([first.operationId, next.operationId]);
  await f.runner.finish(await f.runner.started(2), nextOutcome);
  await f.dispatcher.drain();

  expect(f.runner.committed.map(({ operationId }) => operationId)).toEqual([first.operationId, next.operationId]);
  const turns = await new FileEventStore(f.directory).readTurns(director);
  expect(turns.map(({ operationId, acceptedSequence, outcome }) => ({ operationId, acceptedSequence, outcome }))).toEqual([
    { operationId: first.operationId, acceptedSequence: first.acceptedSequence, outcome: firstOutcome },
    { operationId: next.operationId, acceptedSequence: next.acceptedSequence, outcome: nextOutcome },
  ]);
  const notifications = f.conversations.notifications;
  const saved = [];
  for await (const notice of notifications.iterate()) saved.push(notice);
  expect(saved).toEqual([notification]);
  await expect(notifications.save(notification, new AbortController().signal)).resolves.toBe(false);
  await expect(f.conversations.notification(director, notification, new AbortController().signal)).resolves.toBe(false);
  expect(outputs.filter((output) => output.kind === 'notice' && output.id === noticeId)).toEqual(showInResult ? [] : [
    { kind: 'notice', id: noticeId, message: proposalEvent.message },
  ]);
  expect(outputs.filter((output) => output.kind === 'result' && output.operationId === first.operationId))
    .toEqual([expect.objectContaining({ result: firstOutcome.result })]);
  await expect(notifications.save({ ...notification, message: 'Different proposal' }, new AbortController().signal)).rejects.toThrow();
  await expect(notifications.read(noticeId)).resolves.toMatchObject(notification);
  expect(rename.mock.calls.filter(([, destination]) => destination === noticePath)).toHaveLength(1);
  if (code === 'EIO') expect(logged.filter((message) => message === failure.message)).toHaveLength(1);
}, 15_000);

it.skipIf(process.platform === 'win32').each([
  { stage: 'complete', exhausted: false },
  { stage: 'complete', exhausted: true },
  { stage: 'dispatching', exhausted: false },
] as const)('settles a Director proposal after the $stage synchronization deadline (exhausted=$exhausted)', async ({ stage, exhausted }) => {
  const f = await fixture();
  const assignment = { kind: 'daemon' as const };
  const director = conversationId(assignment);
  const speaker = { namespace: 'local', id: 'operator' };
  const deliver = vi.fn(async (_id: string, _output: PortOutput) => ({ kind: 'delivered' as const }));
  const opened = await f.input.open({ conversationId: director, assignment, speaker,
    binding: { port: 'tui', key: 'director-proposal', counterpart: speaker } }, { deliver });
  opened.read.cancel();

  const first = await f.dispatcher.accept(input('prepare-proposal', director));
  accepted(first);
  const call = await f.runner.started(1);
  const noticeId = `proposal-${first.operationId}`;
  const proposalEvent = { message: 'A proposal is ready', proposals: [{ proposalId: randomUUID(), revision: 1,
    managerId: f.id, repositoryDirectory: f.repository,
    summary: { objective: 'Prepare a proposal', outOfScope: [], acceptanceCriteria: ['The proposal is available'], constraints: [] } }] };
  const outcome = { kind: 'completed', proposalEvent, result: stage === 'complete'
    ? { kind: 'notice', message: proposalEvent.message } : { kind: 'reply', message: 'Prepared the proposal' } } satisfies TurnOutcome;
  const started = vi.spyOn(f.runner, 'start');
  const committed = vi.spyOn(f.runner, 'resultCommitted');
  const next = await f.dispatcher.accept(input('follow-up', director));
  accepted(next);
  expect(started).not.toHaveBeenCalled();
  const logged: string[] = [];
  const restoreLog = installDaemonErrorLog(async (message) => { logged.push(message); });
  cleanups.push(async () => { restoreLog(); });

  await expireNotificationWrites(f.directory, noticeId, stage, exhausted, () => f.runner.finish(call, outcome));
  await f.dispatcher.drain();
  await f.conversations.close();
  const notices = [];
  for await (const notice of f.conversations.notifications.iterate()) notices.push(notice);
  expect(notices).toEqual([{ id: noticeId, conversationId: director, turnOperationId: first.operationId,
    message: proposalEvent.message, proposalEvent: { proposals: proposalEvent.proposals } }]);
  const outputs = deliver.mock.calls.map(([, output]) => output);
  const displayed = outputs.filter((output) => output.kind === 'result' && output.operationId === first.operationId);
  const submitted = outputs.filter((output) => output.kind === 'notice' && output.id === noticeId);
  if (exhausted) {
    await stopWithUnsettledTurn(f);
    expect(logged).toContain('Daemon settle failed: I/O deadline exceeded');
    expect(committed).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
    expect(displayed).toEqual([]);
    expect(submitted).toEqual([]);
    return;
  }

  expect(committed).toHaveBeenCalledExactlyOnceWith(call.turn);
  expect(started).toHaveBeenCalledOnce();
  expect(committed).toHaveBeenCalledBefore(started);
  const nextTurn = await f.runner.started(2);
  expect(nextTurn.turn.operationId).toBe(next.operationId);
  expect(displayed).toEqual([expect.objectContaining({ result: outcome.result })]);
  expect(submitted).toEqual(stage === 'complete' ? [] : [{ kind: 'notice', id: noticeId, message: proposalEvent.message }]);
  await f.runner.finish(nextTurn);
  const turns = await new FileEventStore(f.directory).readTurns(director);
  expect(turns.map(({ operationId }) => operationId)).toEqual([first.operationId, next.operationId]);
  expect(turns[0]?.outcome).toEqual(outcome);
}, 15_000);

it('retries a transient conversation read after saving the result state', async () => {
  const f = await fixture();
  const director = conversationId({ kind: 'daemon' });
  await f.conversations.ensure({ kind: 'daemon' });
  const admission = await f.post('first-read-failure');
  accepted(admission);
  const first = await f.runner.started(1);
  const next = await f.post('after-read-recovery');
  accepted(next);
  const { store } = f.conversations;
  const apply = store.apply.bind(store);
  const read = store.read.bind(store);
  const release = deferred<void>();
  const injected = deferred<void>();
  const failedRead = vi.fn();
  let stateSaved = false;
  let recoveringRead = true;
  vi.spyOn(store, 'apply').mockImplementation(async (result) => {
    await apply(result);
    if (result.operationId === admission.operationId) stateSaved = true;
  });
  const open = files.open;
  vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    if (stateSaved && args[0] === join(f.directory, 'conversations', `${f.id}.json`) && failedRead.mock.calls.length === 0) {
      failedRead();
      injected.resolve();
      throw Object.assign(new Error('Conversation read failed'), { code: 'EIO' });
    }
    return open(...args);
  });
  vi.spyOn(store, 'read').mockImplementation(async (id) => {
    if (id === f.id && failedRead.mock.calls.length > 0 && recoveringRead) await release.promise;
    return read(id);
  });
  const outcome: TurnOutcome = { kind: 'completed', result: { kind: 'reply', message: 'Saved once' }, change: {
    operationId: admission.operationId, expectedVersion: first.input.state.version,
    session: { ...first.input.state.session, sessionId: 'saved-session' },
  } };
  const finish = f.runner.finish(first, outcome);
  try {
    await injected.promise;
    const independent = await f.dispatcher.accept(input('independent-read-recovery', director));
    accepted(independent);
    const other = await vi.waitFor(() => {
      const call = f.runner.calls.find(({ turn }) => turn.operationId === independent.operationId);
      expect(call).toBeDefined();
      return call!;
    }, { timeout: 3_000 });
    await f.runner.finish(other);
    expect(f.runner.committed).toEqual([other.turn]);
    expect(f.runner.calls.some(({ turn }) => turn.operationId === next.operationId)).toBe(false);
    recoveringRead = false;
    release.resolve();
    await finish;
    await vi.waitFor(() => expect(f.runner.calls.at(-1)?.turn.operationId).toBe(next.operationId), { timeout: 3_000 });
    expect(f.runner.committed).toEqual([other.turn, first.turn]);
    expect(failedRead).toHaveBeenCalledOnce();
    expect(f.outputs.filter((output) => output.kind === 'result' && output.operationId === admission.operationId))
      .toEqual([expect.objectContaining({ result: outcome.result })]);
    expect((await read(f.id))?.state).toMatchObject({
      version: first.input.state.version + 1, session: { sessionId: 'saved-session' },
    });
    await f.runner.finish(f.runner.calls.at(-1)!);
    await f.dispatcher.drain();
    expect(await new FileEventStore(f.directory).readTurns(f.id)).toEqual([
      expect.objectContaining({ operationId: admission.operationId, acceptedSequence: admission.acceptedSequence, pending: false }),
      expect.objectContaining({ operationId: next.operationId, acceptedSequence: next.acceptedSequence, pending: false }),
    ]);
  } finally {
    release.resolve();
    await finish;
    if (!f.runner.committed.includes(first.turn)) await stopWithUnsettledTurn(f);
  }
}, 10_000);

it.each([
  { lookup: 'readDirectorDelegationEvent', exhausted: false },
  { lookup: 'readDirectorRegistration', exhausted: false },
  { lookup: 'readDirectorDelegationEvent', exhausted: true },
  { lookup: 'readDirectorRegistration', exhausted: true },
] as const)('recovers $lookup EIO while settling a registration (exhausted: $exhausted)', async ({ lookup, exhausted }) => {
  const f = await fixture();
  const director = conversationId({ kind: 'daemon' });
  await f.conversations.ensure({ kind: 'daemon' });
  const name = 'registration-read-recovery';
  const admission = await f.dispatcher.accept({ ...input(name, f.id), source: 'director', event: {
    kind: 'director_message', origin: 'human', directorConversationId: director, text: 'Register the approved proposal',
    repositoryDirectory: f.repository, registration: { proposalId: randomUUID(), directorConversationId: director,
      revision: 1, managerId: f.id, repositoryDirectory: f.repository,
      summary: { objective: 'Register the approved goal', acceptanceCriteria: ['Save the goal'], constraints: [], outOfScope: [] } },
  } });
  accepted(admission);
  const first = await f.runner.started(1);
  const next = await f.post('after-registration');
  accepted(next);
  const store = new FileEventStore(f.directory);
  const progress = { state: 'completed' as const, decision: { kind: 'goal' as const }, goals: [], createdGoalIds: [randomUUID()] };
  await store.saveDirectorRegistration(first.turn.operationId, progress);
  const eventPath = join(f.directory, 'daemon-events', `${createHash('sha256').update(first.input.event.eventId).digest('hex')}.json`);
  const injected = vi.fn();
  const gate = deferred<void>();
  let reading = false;
  function observeRead<T>(read: (this: FileEventStore, ...args: Parameters<FileEventStore['readDirectorRegistration']>) => Promise<T>) {
    return async function (this: FileEventStore, ...args: Parameters<FileEventStore['readDirectorRegistration']>) {
      if (args[0] === first.turn.operationId && !exhausted && injected.mock.calls.length > 0) await gate.promise;
      reading = args[0] === first.turn.operationId;
      try { return await read.call(this, ...args); } finally { reading = false; }
    };
  }
  const readDelegation = observeRead(FileEventStore.prototype.readDirectorDelegationEvent);
  const readProgress = observeRead(FileEventStore.prototype.readDirectorRegistration);
  const reads = lookup === 'readDirectorDelegationEvent'
    ? vi.spyOn(FileEventStore.prototype, lookup).mockImplementation(readDelegation)
    : vi.spyOn(FileEventStore.prototype, lookup).mockImplementation(readProgress);
  const open = files.open;
  const opened = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    if (reading && args[0] === eventPath) {
      if (exhausted || injected.mock.calls.length === 0) {
        injected();
        throw Object.assign(new Error('Cannot read registration data'), { code: 'EIO' });
      }
    }
    return open(...args);
  });
  const finish = f.runner.finish(first, { kind: 'completed', result: { kind: 'reply', message: 'Registered' },
    change: { operationId: admission.operationId, expectedVersion: first.input.state.version,
      session: { ...first.input.state.session, sessionId: 'registered' } } });
  try {
    await vi.waitFor(() => expect(injected).toHaveBeenCalledOnce(), { timeout: 3_000 });
    const other = await f.dispatcher.accept(input('independent-registration', director));
    accepted(other);
    const otherTurn = await vi.waitFor(() => {
      const call = f.runner.calls.find(({ turn }) => turn.operationId === other.operationId);
      if (call === undefined) throw new Error('Independent turn has not started');
      return call;
    }, { timeout: 3_000 });
    await f.runner.finish(otherTurn);
    expect(f.runner.committed).toEqual([otherTurn.turn]);
    expect(f.runner.calls.some(({ turn }) => turn.operationId === next.operationId)).toBe(false);
    gate.resolve();
    await finish;
    const noticeId = `director-registration-${admission.operationId}`;
    if (exhausted) {
      expect(injected).toHaveBeenCalledTimes(3);
      expect(f.runner.committed).toEqual([otherTurn.turn]);
      expect(f.runner.calls.some(({ turn }) => turn.operationId === next.operationId)).toBe(false);
      await expect(f.conversations.notifications.read(noticeId)).resolves.toBeUndefined();
    } else {
      await vi.waitFor(() => expect(f.runner.calls.some(({ turn }) => turn.operationId === next.operationId)).toBe(true),
        { timeout: 3_000 });
      expect(f.runner.committed).toContainEqual(first.turn);
      await expect(f.conversations.notifications.read(noticeId)).resolves.toMatchObject({
        id: noticeId, message: expect.stringContaining(progress.createdGoalIds[0]!),
      });
    }
    expect((await f.conversations.store.read(f.id))?.state.version).toBe(first.input.state.version + 1);
    reads.mockRestore();
    await expect(store.readDirectorRegistration(admission.operationId, new AbortController().signal)).resolves.toEqual(progress);
  } finally {
    gate.resolve(); opened.mockRestore(); reads.mockRestore();
    await finish;
    if (!f.runner.committed.includes(first.turn)) await stopWithUnsettledTurn(f);
  }
}, 12_000);

it.each((['goal', 'assignment', 'epic listing', 'epic record'] as const).flatMap((read) => [
  { read, exhausted: false }, { read, exhausted: true },
]))('recovers a running registration after $read EIO (exhausted: $exhausted)', async ({ read, exhausted }) => {
  const f = await fixture();
  const director = conversationId({ kind: 'daemon' });
  await f.conversations.ensure({ kind: 'daemon' });
  const workspace = read === 'goal' ? undefined : await workspaceRegistry.createWorkspace({
    globalConfigDirectory: f.directory, name: 'Registration recovery', repositoryDirectories: [],
  });
  const assignment = workspace === undefined ? { kind: 'repository' as const, repositoryDirectory: f.repository }
    : { kind: 'workspace' as const, workspaceId: workspace.id };
  await f.conversations.ensure(assignment);
  const managerId = conversationId(assignment);
  const summary = { title: 'Recover a registration', objective: 'Recover stored evidence', outOfScope: [],
    acceptanceCriteria: ['Use the stored artifact'], constraints: [] };
  const proposal = { proposalId: randomUUID(), directorConversationId: director, revision: 1, managerId,
    repositoryDirectory: f.repository, summary };
  const goal = { ...goalRecord(), ...summary, creationOrigin: 'director' as const,
    directorProposal: { conversationId: director, proposalId: proposal.proposalId, revision: proposal.revision } };
  const goalDirectory = join(f.repository, '.takt', 'goals', goal.id);
  const goalPath = join(goalDirectory, 'goal.json');
  const epic = epicRecord();
  let artifactPath = goalPath;
  if (workspace === undefined) {
    await mkdir(goalDirectory, { recursive: true });
    await writeFile(goalPath, JSON.stringify(goal), { mode: 0o600 });
  } else {
    await new EpicStore(f.directory, workspace.id).create({ ...epic, workspaceId: workspace.id,
      changes: [{ ...epic.changes[0]!, reason: epicReason(proposal) }] });
    artifactPath = join(f.directory, 'workspaces', workspace.id, 'epics');
  }
  const admitted = await f.dispatcher.accept({ ...input('recover-running-registration', managerId), source: 'director',
    event: { kind: 'director_message', origin: 'human', directorConversationId: director, text: 'Register the approved proposal',
      repositoryDirectory: f.repository, registration: proposal } });
  accepted(admitted);
  const first = await f.runner.started(1);
  const next = await f.dispatcher.accept(input('after-artifact-recovery', managerId));
  accepted(next);
  const events = new FileEventStore(f.directory);
  const progress = { state: 'running' as const,
    decision: workspace === undefined ? { kind: 'goal' as const } : { kind: 'epic' as const, members: [
      { repositoryDirectory: f.repository, acceptanceCriteriaIndices: [0] },
      { repositoryDirectory: join(f.directory, 'second-project'), acceptanceCriteriaIndices: [0] },
    ] },
    goals: workspace === undefined ? [{ id: goal.id, repositoryDirectory: f.repository, acceptanceCriteriaIndices: [0] }] : [],
    createdGoalIds: [] };
  await events.saveDirectorRegistration(first.turn.operationId, progress);
  const gate = deferred<void>();
  const injected = vi.fn();
  let inspecting = false;
  const originalRead = FileEventStore.prototype.readDirectorRegistration;
  const reads = vi.spyOn(FileEventStore.prototype, 'readDirectorRegistration').mockImplementation(async function (this: FileEventStore, ...args) {
    const result = await originalRead.apply(this, args);
    if (args[0] === admitted.operationId) {
      if (!exhausted && injected.mock.calls.length > 0) await gate.promise;
      inspecting = true;
    }
    return result;
  });
  const failure = Object.assign(new Error('Cannot read saved registration artifact'), { code: 'EIO' });
  const failOnce = () => {
    if (inspecting && (exhausted || injected.mock.calls.length === 0)) {
      inspecting = false;
      injected();
      throw failure;
    }
  };
  const open = files.open;
  const opened = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    const target = read === 'assignment' ? join(f.directory, 'conversations', `${managerId}.json`)
      : read === 'epic record' ? join(artifactPath, epic.id, 'epic.json') : goalPath;
    if (read !== 'epic listing' && args[0] === target) failOnce();
    return open(...args);
  });
  const readdir = files.readdir;
  const listed = vi.spyOn(files, 'readdir');
  if (read === 'epic listing') listed.mockImplementation((...args) => {
    if (args[0] === artifactPath) failOnce();
    return readdir(...args);
  });
  const finish = f.runner.finish(first, { kind: 'completed', result: { kind: 'reply', message: 'Recover saved registration' } });
  try {
    await vi.waitFor(() => expect(injected).toHaveBeenCalledOnce(), { timeout: 3_000 });
    const independent = await f.dispatcher.accept(input('independent-artifact-recovery', director));
    accepted(independent);
    const other = await vi.waitFor(() => {
      const call = f.runner.calls.find(({ turn }) => turn.operationId === independent.operationId);
      if (call === undefined) throw new Error('Independent turn has not started');
      return call;
    }, { timeout: 3_000 });
    await f.runner.finish(other);
    expect(f.runner.committed).toEqual([other.turn]);
    expect(f.runner.calls.some(({ turn }) => turn.operationId === next.operationId)).toBe(false);
    gate.resolve();
    await finish;
    reads.mockRestore();
    opened.mockRestore();
    listed.mockRestore();
    const stored = await events.readDirectorRegistration(admitted.operationId, new AbortController().signal);
    const notice = await f.conversations.notifications.read(`director-registration-${admitted.operationId}`);
    if (exhausted) {
      expect(injected).toHaveBeenCalledTimes(3);
      expect(stored).toEqual(progress);
      expect(notice).toBeUndefined();
      expect(f.runner.committed).toEqual([other.turn]);
      expect(f.runner.calls.some(({ turn }) => turn.operationId === next.operationId)).toBe(false);
    } else {
      expect(injected).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(f.runner.calls.some(({ turn }) => turn.operationId === next.operationId)).toBe(true));
      expect(f.runner.committed).toContainEqual(first.turn);
      expect(stored).toMatchObject(workspace === undefined
        ? { state: 'failed', createdGoalIds: [goal.id] } : { state: 'failed', epicId: epic.id, createdGoalIds: [] });
      expect(notice?.message).toContain(workspace === undefined ? goal.id : epic.id);
      expect(await readdir(workspace === undefined ? dirname(goalDirectory) : artifactPath))
        .toEqual([workspace === undefined ? goal.id : epic.id]);
    }
  } finally {
    gate.resolve(); reads.mockRestore(); opened.mockRestore(); listed.mockRestore();
    await finish;
    if (!f.runner.committed.includes(first.turn)) await stopWithUnsettledTurn(f);
  }
}, 12_000);

const directorNoticeFailures = [
  { failurePoint: 'before publication', registration: false, syncFailures: 0 },
  { failurePoint: 'after publication', registration: false, syncFailures: 0 },
  { failurePoint: 'during recipient read', registration: false, syncFailures: 0 },
  { failurePoint: 'during recipient read', registration: true, syncFailures: 0 },
  { failurePoint: 'during directory sync', registration: false, syncFailures: 1 },
  { failurePoint: 'during directory sync', registration: true, syncFailures: 1 },
  { failurePoint: 'during directory sync', registration: false, syncFailures: 3 },
  { failurePoint: 'during directory sync', registration: true, syncFailures: 3 },
  { failurePoint: 'during directory sync', registration: false, syncFailures: 6 },
  { failurePoint: 'after enqueue', registration: true, syncFailures: 0 },
  { failurePoint: 'after enqueue', registration: false, syncFailures: 0 },
  { failurePoint: 'before acceptance', registration: false, syncFailures: 0 },
  { failurePoint: 'during acceptance sync', registration: false, syncFailures: 0 },
  { failurePoint: 'before dispatch', registration: false, syncFailures: 0 },
  { failurePoint: 'during dispatch sync', registration: false, syncFailures: 0 },
  { failurePoint: 'after dispatch record', registration: false, syncFailures: 0 },
] as const;
it.each(directorNoticeFailures.filter(({ failurePoint, syncFailures }) => process.platform !== 'win32'
  || syncFailures === 0 && failurePoint !== 'during acceptance sync' && failurePoint !== 'during dispatch sync'))('handles Director notice failure $failurePoint (registration: $registration, sync failures: $syncFailures)',
  async ({ failurePoint, registration, syncFailures }) => {
  const deliver = vi.fn(async (_batch: readonly { id: string; message: string }[]) => {});
  vi.spyOn(slackPorts, 'createDaemonSlackPorts').mockResolvedValue({ listening: false, directorNotificationsEnabled: true, notifications: { deliver },
    delivery: { async deliver() { return { kind: 'delivered' }; } }, stopAccepting() {}, async close() {} });
  const f = await fixture();
  const director = conversationId({ kind: 'daemon' });
  await f.conversations.ensure({ kind: 'daemon' });
  const directorOutputs: PortOutput[] = [];
  const directorConnection = await f.input.open({ conversationId: director, assignment: { kind: 'daemon' },
    speaker: { namespace: 'local', id: 'operator' }, binding: { port: 'tui', key: 'director',
      counterpart: { namespace: 'local', id: 'operator' } } }, {
    async deliver(_id, output) { directorOutputs.push(output); return { kind: 'delivered' }; },
  });
  directorConnection.read.cancel();
  const admission = await f.dispatcher.accept(registration ? {
    ...input('registration-recovery', f.id), source: 'director', event: { kind: 'director_message', origin: 'human',
      directorConversationId: director, text: 'Register the approved proposal', repositoryDirectory: f.repository,
      registration: { proposalId: randomUUID(), directorConversationId: director, revision: 1, managerId: f.id,
        repositoryDirectory: f.repository,
        summary: { objective: 'Register a goal', acceptanceCriteria: ['Save the goal'], constraints: [], outOfScope: [] } } },
  } : { ...input('standalone-inquiry-answer', f.id), source: 'daemon',
    event: inquiryAnswerEvent(randomUUID(), savedGoalAnswer('Continue')) });
  accepted(admission);
  const first = await f.runner.started(1);
  const completedGoal = registration && failurePoint === 'after enqueue' ? goalRecord() : undefined;
  const goalsPath = join(f.repository, '.takt', 'goals');
  const eventStore = new FileEventStore(f.directory);
  if (completedGoal !== undefined) {
    await mkdir(join(goalsPath, completedGoal.id), { recursive: true });
    await writeFile(join(goalsPath, completedGoal.id, 'goal.json'), JSON.stringify(completedGoal), { mode: 0o600 });
    await eventStore.saveDirectorRegistration(admission.operationId, {
      state: 'completed', decision: { kind: 'goal' }, goals: [], createdGoalIds: [completedGoal.id],
    });
  }
  const noticeId = registration ? `director-registration-${admission.operationId}` : managerResultNotificationId(admission.operationId);
  const notifications = f.conversations.notifications;
  const save = notifications.save.bind(notifications);
  const injected = vi.fn();
  const noticePath = join(f.directory, 'director-notifications', `${createHash('sha256').update(noticeId).digest('hex')}.json`);
  const recoveryPath = join(f.directory, 'director-notification-recovery', basename(noticePath));
  const acceptanceFailure = failurePoint === 'before acceptance' || failurePoint === 'during acceptance sync'
    || failurePoint === 'before dispatch' || failurePoint === 'during dispatch sync' || failurePoint === 'after dispatch record';
  const prepareWrite = daemonPrivateFiles.preparePrivateFileWrite;
  let handoffPublished = false;
  const failingStage = failurePoint === 'during acceptance sync' ? 'accepted' : failurePoint === 'during dispatch sync' ? 'dispatching' : undefined;
  const accepting = deferred<void>();
  const releaseAcceptance = deferred<void>();
  const recoveryWrites = vi.spyOn(daemonPrivateFiles, 'preparePrivateFileWrite').mockImplementation((...args) => {
    const [path, serialized] = args;
    const write = prepareWrite(...args);
    if (path !== recoveryPath || !acceptanceFailure) return write;
    const { stage } = JSON.parse(serialized) as { stage: string };
    return async (signal) => {
      if (stage === 'accepted' && failurePoint === 'before acceptance' || stage === 'dispatching' && failurePoint === 'before dispatch') {
        if (failurePoint === 'before acceptance') {
          accepting.resolve();
          await releaseAcceptance.promise;
        }
        injected();
        throw Object.assign(new Error('Write failed before publication'), { code: 'EIO' });
      }
      await write(signal);
      if (stage === 'dispatching' && failurePoint === 'after dispatch record') {
        injected();
        throw new Error('Daemon stopped before the live callback');
      }
    };
  });
  const renameFile = files.rename;
  const rename = vi.spyOn(files, 'rename').mockImplementation(async (source, destination) => {
    const isHandoff = failingStage !== undefined && destination === recoveryPath
      && (JSON.parse(await readFile(source, 'utf8')) as { stage: string }).stage === failingStage;
    await renameFile(source, destination);
    if (isHandoff) handoffPublished = true;
  });
  const open = files.open;
  const opened = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (handoffPublished && args[0] === dirname(recoveryPath) && args[1] === 'r') {
      handle.sync = async () => {
        const { stage } = JSON.parse(await readFile(recoveryPath, 'utf8')) as { stage: string };
        if (stage === failingStage) injected();
        throw Object.assign(new Error('Acceptance directory sync failed'), { code: 'EAGAIN' });
      };
    }
    if (syncFailures > 0 && args[0] === dirname(noticePath) && args[1] === 'r'
      && rename.mock.calls.some(([, destination]) => destination === noticePath)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (injected.mock.calls.length < syncFailures) {
          injected();
          throw Object.assign(new Error('Director notice directory sync failed'), { code: 'EAGAIN' });
        }
        await sync();
      };
    }
    return handle;
  });
  let failRecipientRead = false;
  const read = f.conversations.store.read.bind(f.conversations.store);
  const failure = Object.assign(new Error('Director notice storage temporarily unavailable'), { code: 'EAGAIN' });
  vi.spyOn(f.conversations.store, 'read').mockImplementation(async (id) => {
    if (id === director && failRecipientRead) {
      failRecipientRead = false;
      injected();
      throw Object.assign(new Error('Director recipient read failed'), { code: 'EIO' });
    }
    return read(id);
  });
  vi.spyOn(notifications, 'save').mockImplementation(async (...args) => {
    if (failurePoint === 'after enqueue' || acceptanceFailure) return save(...args);
    if (args[0].id !== noticeId || injected.mock.calls.length > 0 || syncFailures > 0) return save(...args);
    if (failurePoint === 'during recipient read') {
      const saved = await save(...args);
      failRecipientRead = true;
      return saved;
    }
    injected();
    if (failurePoint === 'after publication') await save(...args);
    throw failure;
  });
  const outcome: TurnOutcome = { kind: 'completed', result: { kind: 'reply', message: 'Answer received' }, change: {
    operationId: admission.operationId, expectedVersion: first.input.state.version,
    session: { ...first.input.state.session, sessionId: 'answered-session' },
  } };
  const markSettled = FileEventStore.prototype.markSettled;
  const settlement = vi.spyOn(FileEventStore.prototype, 'markSettled').mockImplementation(function (this: FileEventStore, eventId, result) {
    if (failurePoint === 'after enqueue' && result.operationId === admission.operationId) {
      return Promise.reject(new Error('Stop before marking the turn settled'));
    }
    return markSettled.call(this, eventId, result);
  });

  const finishing = f.runner.finish(first, outcome);
  let followUp: { operationId: string; acceptedSequence: number } | undefined;
  try {
    if (failurePoint === 'before acceptance') {
      await Promise.race([accepting.promise, finishing.then(() => { throw new Error('Expected the acceptance write to pause'); })]);
      const nextAdmission = await f.post('after-notification-recovery');
      accepted(nextAdmission);
      followUp = nextAdmission;
      const repositoryDirectory = join(f.directory, 'unrelated-repository');
      await mkdir(join(repositoryDirectory, '.takt'), { recursive: true });
      await registerProject({ globalConfigDirectory: f.directory, projectDirectory: repositoryDirectory, command: 'manager', managerUsed: true });
      const assignment = { kind: 'repository' as const, repositoryDirectory };
      await f.conversations.ensure(assignment);
      const other = await f.dispatcher.accept(input('unrelated-manager-input', conversationId(assignment)));
      accepted(other);
      await vi.waitFor(() => expect(f.runner.calls).toHaveLength(2));
      const otherTurn = await f.runner.started(2);
      expect(otherTurn.turn.operationId).toBe(other.operationId);
      await f.runner.finish(otherTurn);
      await vi.waitFor(() => expect(f.runner.committed).toEqual([otherTurn.turn]));
      expect(f.runner.calls.some(({ turn }) => turn.operationId === nextAdmission.operationId)).toBe(false);
    }
  } finally { releaseAcceptance.resolve(); await finishing; }
  if (syncFailures !== 6) opened.mockRestore();
  await f.dispatcher.drain();

  expect(rename.mock.calls.filter(([, destination]) => destination === noticePath)).toHaveLength(1);
  if (syncFailures >= 3 || failurePoint === 'after enqueue' || acceptanceFailure) {
    const enqueued = failurePoint === 'after enqueue';
    const dispatchWasRecorded = failurePoint === 'after dispatch record';
    expect(injected).toHaveBeenCalledTimes(enqueued ? 0 : dispatchWasRecorded ? 1 : 3);
    expect(f.runner.committed.some(({ operationId }) => operationId === admission.operationId)).toBe(false);
    expect(directorOutputs.filter((output) => output.kind === 'notice' && output.id === noticeId)).toHaveLength(enqueued ? 1 : 0);
    if (enqueued) expect(JSON.parse(await readFile(recoveryPath, 'utf8'))).toMatchObject({ stage: 'dispatching' });
    if (failurePoint === 'during dispatch sync') {
      expect(handoffPublished).toBe(true);
      expect(JSON.parse(await readFile(recoveryPath, 'utf8'))).toMatchObject({ stage: 'accepted' });
    }
    await stopWithUnsettledTurn(f);
    settlement.mockRestore();
    recoveryWrites.mockRestore();
    const sent = vi.spyOn(DaemonConversations.prototype, 'send');
    const synchronize = vi.spyOn(daemonPrivateFiles, 'syncPrivateDirectory');
    const resumed = await fixture();
    await resumed.dispatcher.drain();
    if (syncFailures === 6) {
      opened.mockRestore();
      expect(injected).toHaveBeenCalledTimes(6);
      expect(sent.mock.calls.filter(([, output]) => output.kind === 'notice' && output.id === noticeId)).toHaveLength(0);
      expect(deliver.mock.calls.flatMap(([batch]) => batch).filter(({ id }) => id === noticeId)).toHaveLength(0);
      expect(resumed.runner.committed).toEqual([]);
      expect(rename.mock.calls.filter(([, destination]) => destination === noticePath)).toHaveLength(1);
      await stopWithUnsettledTurn(resumed);
      return;
    }
    await vi.waitFor(() => expect(deliver.mock.calls.flatMap(([batch]) => batch).filter(({ id }) => id === noticeId))
      .toHaveLength(dispatchWasRecorded ? 0 : 1));
    expect(sent.mock.calls.filter(([, output]) => output.kind === 'notice' && output.id === noticeId)).toHaveLength(enqueued || dispatchWasRecorded ? 0 : 1);
    expect(rename.mock.calls.filter(([, destination]) => destination === noticePath)).toHaveLength(1);
    expect(await resumed.conversations.notifications.read(noticeId)).toMatchObject({ id: noticeId });
    expect(synchronize.mock.calls.filter(([path]) => path === dirname(noticePath))).toHaveLength(syncFailures >= 3 ? 1 : 0);
    expect(resumed.runner.committed).toContainEqual(expect.objectContaining(first.turn));
    if (completedGoal !== undefined) {
      expect(await readdir(goalsPath)).toEqual([completedGoal.id]);
      expect(await resumed.conversations.notifications.read(noticeId))
        .toMatchObject({ message: expect.stringContaining(completedGoal.id) });
    }
    const reconnect = await resumed.input.open({ conversationId: director, assignment: { kind: 'daemon' },
      speaker: { namespace: 'local', id: 'operator' }, binding: { port: 'tui', key: 'director', counterpart: { namespace: 'local', id: 'operator' } } }, {
      async deliver() { return { kind: 'delivered' }; },
    });
    const visible = [];
    for await (const item of reconnect.read.items) if (item.kind === 'display_event' && item.event.id === noticeId) visible.push(item.event);
    reconnect.read.complete();
    expect(visible).toEqual([expect.objectContaining({ id: noticeId })]);
    if (followUp !== undefined) {
      const next = await resumed.runner.started(1);
      expect(next.turn.operationId).toBe(followUp.operationId);
      expect(next.input.event.acceptedSequence).toBeGreaterThan(first.input.event.acceptedSequence);
      await resumed.runner.finish(next);
      await resumed.dispatcher.drain();
      expect(await eventStore.readTurns(f.id)).toEqual([
        expect.objectContaining({ operationId: admission.operationId, acceptedSequence: admission.acceptedSequence, pending: false }),
        expect.objectContaining({ operationId: followUp.operationId, acceptedSequence: followUp.acceptedSequence, pending: false }),
      ]);
    }
    return;
  }
  expect(injected).toHaveBeenCalledOnce();
  expect(f.outputs.filter((output) => output.kind === 'result' && output.operationId === admission.operationId))
    .toEqual([expect.objectContaining({ result: outcome.result })]);
  expect((await f.conversations.store.read(f.id))?.state).toMatchObject({
    version: first.input.state.version + 1, session: { sessionId: 'answered-session' },
  });
  const saved: Array<Parameters<typeof notifications.save>[0]> = [];
  for await (const notice of notifications.iterate()) if (notice.id === noticeId) saved.push(notice);
  expect(saved).toEqual([expect.objectContaining({ id: noticeId,
    message: expect.stringContaining(registration ? 'Manager finished without registering or returning the proposal' : 'Answer received') })]);
  await expect(f.conversations.notification(director, saved[0]!, new AbortController().signal)).resolves.toBe(false);
  await vi.waitFor(() => {
    expect(directorOutputs.filter((output) => output.kind === 'notice' && output.id === noticeId))
      .toEqual([expect.objectContaining({ message: saved[0]!.message })]);
    expect(deliver.mock.calls.flatMap(([batch]) => batch).filter(({ id }) => id === noticeId))
      .toEqual([{ id: noticeId, message: saved[0]!.message }]);
  }, { timeout: 1_000 });
  expect(f.runner.committed).toEqual([first.turn]);
  if (registration) {
    const directorResult = await f.runner.started(2);
    await f.runner.finish(directorResult);
  }
}, 15_000);

async function startDelegatedResult(f: Awaited<ReturnType<typeof slackAuthorizationDaemon>>, director: string, manager: string) {
  accepted(await f.dispatcher.accept(input('delegate', director)));
  const entry = await f.runner.started(1);
  const receipt = await f.dispatcher.request(entry.turn, {
    kind: 'accept_director_message', conversationId: manager, eventId: 'manager-request', requestId: 'manager-request',
    text: 'inspect', origin: 'director', occurredAt: '2026-11-03T00:00:00Z',
  }, entry.signal);
  if (receipt.kind !== 'event_accepted') throw new Error('Expected manager acceptance');
  accepted(receipt.admission);
  await f.runner.finish(entry);
  await f.runner.finish(await f.runner.started(2));
  const result = await f.runner.started(3);
  expect(result.input.event.event).toMatchObject({ kind: 'manager_result', operationId: receipt.admission.operationId });
  return { result, noticeId: `result-${receipt.admission.operationId}` };
}

it.each([
  ['notification scan', 'normal'],
  ['notification scan', 'retry'],
  ['notification scan', 'exhausted'],
  ['notification scan', 'permanent'],
  ['notification scan', 'shutdown'],
  ['Slack', 'unknown response'],
  ['Slack', 'pending response'],
  ['result display', 'retry'],
  ['result display', 'exhausted'],
  ['result display', 'shutdown'],
] as const)('settles a Manager result before attempting notification delivery (%s: %s)', async (stage, scenario) => {
  const f = await slackAuthorizationDaemon({ director: { slack: { channel_id: 'C_DIRECTOR', allowed_user_ids: [] } } });
  const directory = getGlobalConfigDir();
  const director = conversationId({ kind: 'daemon' });
  const manager = conversationId({ kind: 'repository', repositoryDirectory: f.repositories[0]! });
  const speaker = { namespace: 'local', id: 'operator' };
  const display = vi.fn<(output: PortOutput) => void>();
  const opened = await f.input.open({ conversationId: director, assignment: { kind: 'daemon' }, speaker,
    binding: { port: 'tui', key: 'settled-result', counterpart: speaker } }, {
    async deliver(_id, output) { display(output); return { kind: 'delivered' }; },
  });
  opened.read.cancel();

  const { result, noticeId } = await startDelegatedResult(f, director, manager);
  const message = 'The delegated inspection completed.';
  expect(await f.dispatcher.request(result.turn, { kind: 'notify_director', notificationId: randomUUID(), message }, result.signal))
    .toEqual({ kind: 'notification_saved', notificationId: noticeId, saved: true });
  const next = await f.dispatcher.accept(input('follow-up', director));
  accepted(next);

  const started = vi.spyOn(f.runner, 'start');
  const committed = vi.spyOn(f.runner, 'resultCommitted');
  const saved = vi.spyOn(FileEventStore.prototype, 'saveResult');
  const applied = vi.spyOn(f.conversations, 'apply');
  const settled = vi.spyOn(FileEventStore.prototype, 'markSettled');
  const outcome = { kind: 'completed', result: { kind: 'reply', message: 'Result recorded' } } satisfies TurnOutcome;
  const store = new FileEventStore(directory);
  const noticeDirectory = join(directory, 'director-notifications');
  const stat = files.stat;
  const scans = vi.spyOn(f.conversations.notifications, 'iterate');
  const observed = vi.fn();
  const readFailure = Object.assign(new Error(`Settled result ${stage} read failed`), {
    code: scenario === 'permanent' ? 'EACCES' : 'EIO',
  });
  const displayPath = join(directory, 'conversations', `${director}.json`);
  const publish = f.conversations.publishSettledResult.bind(f.conversations);
  let publishing = false;
  vi.spyOn(f.conversations, 'publishSettledResult').mockImplementation(async (value) => {
    publishing = value.operationId === result.turn.operationId;
    try { await publish(value); }
    finally { publishing = false; }
  });
  const open = files.open;
  const displayReads = vi.fn();
  const displayRead = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    if (stage === 'result display' && publishing && args[0] === displayPath) {
      displayReads();
      observed((await store.readTurns(director)).find(({ operationId }) => operationId === result.turn.operationId));
      if (scenario === 'exhausted' || displayReads.mock.calls.length === 1) throw readFailure;
    }
    return open(...args);
  });
  let scanned = 0;
  const scan = vi.spyOn(files, 'stat').mockImplementation(async (path, options) => {
    if (path === noticeDirectory && scans.mock.calls.length > scanned) {
      scanned = scans.mock.calls.length;
      if (stage !== 'result display') {
        observed((await store.readTurns(director)).find(({ operationId }) => operationId === result.turn.operationId));
        if (scenario === 'exhausted' || (scenario === 'retry' || scenario === 'shutdown' || scenario === 'permanent')
          && scanned === 1) throw readFailure;
      }
    }
    return stat(path, options);
  });
  const post = f.client.postMessage;
  const respond = deferred<Awaited<ReturnType<typeof post>>>();
  if (scenario === 'unknown response') {
    post.mockResolvedValueOnce({ kind: 'unavailable', reason: 'Lost the Slack response' });
  }
  if (scenario === 'pending response') post.mockReturnValueOnce(respond.promise);
  const posts = () => post.mock.calls.filter(([channel, text]) => channel === 'C_DIRECTOR' && text.includes(message));
  const displays = () => display.mock.calls.filter(([output]) => output.kind === 'result' && output.operationId === result.turn.operationId);
  const followUpStarted = () => f.runner.calls.some(({ turn }) => turn.operationId === next.operationId);
  const diagnostics = vi.spyOn(process.stderr, 'write');
  const setTimer = globalThis.setTimeout;
  const retries = new Map<number, { handle: ReturnType<typeof setTimeout>; resume(): void }>();
  const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    if (delay !== DAEMON_SAVE_RETRY_DELAYS_MS[0] && delay !== DAEMON_SAVE_RETRY_DELAYS_MS[1]) {
      return setTimer(callback, delay, ...args);
    }
    const handle = setTimer(callback, DAEMON_SAVE_TIMEOUT_MS, ...args).unref();
    retries.set(delay, { handle, resume() { clearTimeout(handle); callback(...args); } });
    return handle;
  });
  const cleared = vi.spyOn(globalThis, 'clearTimeout');
  const waitForRetry = async (delay: number) => {
    await vi.waitFor(() => expect(retries.has(delay)).toBe(true));
    return retries.get(delay)!;
  };
  const finishing = f.runner.finish(result, outcome);
  try {
    await vi.waitFor(() => expect(observed).toHaveBeenCalled());
    expect(observed.mock.calls[0]?.[0]).toMatchObject({ operationId: result.turn.operationId, pending: false, outcome });
    expect(await f.conversations.notifications.read(noticeId)).toMatchObject({ message, turnOperationId: result.turn.operationId });
    if (scenario === 'pending response') {
      await vi.waitFor(() => expect(posts()).toHaveLength(1));
      const repositoryDirectory = f.repositories[0]!;
      const patrolEvent = { kind: 'patrol' as const, repositoryDirectory, goalIds: [randomUUID()] };
      const patrol = await f.dispatcher.accept({ ...input('patrol-during-slack-response', manager, 'other'),
        source: 'daemon', event: patrolEvent });
      accepted(patrol);
      const call = await vi.waitFor(() => {
        const startedPatrol = f.runner.calls.find(({ turn }) => turn.operationId === patrol.operationId);
        expect(startedPatrol?.input.event.event).toEqual(patrolEvent);
        return startedPatrol!;
      });
      await f.runner.finish(call);
      expect(await store.readTurns(manager)).toContainEqual(expect.objectContaining({
        operationId: patrol.operationId, pending: false, outcome: expect.objectContaining({ kind: 'completed' }),
      }));
      expect(followUpStarted()).toBe(false);
      respond.resolve({ kind: 'delivered', parentTs: 'posted' });
    }
    if (scenario === 'retry') {
      const retry = await waitForRetry(DAEMON_SAVE_RETRY_DELAYS_MS[0]);
      expect(posts()).toHaveLength(0);
      if (stage === 'result display') {
        expect(displays()).toHaveLength(0);
        expect(scans).not.toHaveBeenCalled();
      } else {
        const other = await f.dispatcher.accept(input('independent-while-retrying', manager));
        accepted(other);
        await vi.waitFor(() => expect(f.runner.calls.some(({ turn }) => turn.operationId === other.operationId)).toBe(true));
        await f.runner.finish(f.runner.calls.find(({ turn }) => turn.operationId === other.operationId)!);
        expect(f.runner.committed).toContainEqual(expect.objectContaining({ operationId: other.operationId }));
      }
      expect(followUpStarted()).toBe(false);
      expect(posts()).toHaveLength(0);
      retry.resume();
    }
    if (scenario === 'exhausted') {
      for (const delay of DAEMON_SAVE_RETRY_DELAYS_MS) {
        const retry = await waitForRetry(delay);
        expect(followUpStarted()).toBe(false);
        retry.resume();
      }
    }
    if (scenario === 'shutdown') {
      const pending = await waitForRetry(DAEMON_SAVE_RETRY_DELAYS_MS[0]);
      await f.close();
      expect(cleared).toHaveBeenCalledWith(pending.handle);
      expect(scans).toHaveBeenCalledTimes(stage === 'result display' ? 0 : 1);
      expect(f.dispatcher.activeTurnCount).toBe(0);
    }
    await finishing;
    await f.dispatcher.drain();
    const requestedPost = scenario === 'normal' || scenario === 'retry' || scenario === 'unknown response' || scenario === 'pending response';
    expect(posts()).toHaveLength(requestedPost ? 1 : 0);
    if (scenario === 'retry' && stage === 'notification scan') expect(scans).toHaveBeenCalledTimes(2);
    if (stage === 'result display') {
      expect(scans).toHaveBeenCalledTimes(requestedPost ? 1 : 0);
      if (scenario === 'retry') expect(displayReads).toHaveBeenCalledTimes(2);
    }
    if (scenario === 'permanent' || scenario === 'unknown response') {
      expect(scans).toHaveBeenCalledOnce();
      expect(retries.size).toBe(0);
    }
    if (!requestedPost || scenario === 'unknown response') {
      const reason = scenario === 'unknown response' ? 'Cannot post director Slack notifications' : readFailure.message;
      expect(diagnostics.mock.calls.some(([chunk]) => String(chunk).includes(reason))).toBe(true);
    }
    expect(saved.mock.calls.filter(([, turn]) => turn.operationId === result.turn.operationId)).toHaveLength(1);
    expect(applied.mock.calls.filter(([turn]) => turn.operationId === result.turn.operationId)).toHaveLength(1);
    expect(settled.mock.calls.filter(([, turn]) => turn.operationId === result.turn.operationId)).toHaveLength(1);
    const displayIndex = display.mock.calls.findIndex(([output]) => output.kind === 'result' && output.operationId === result.turn.operationId);
    expect(displays()).toHaveLength(stage === 'result display' && !requestedPost ? 0 : 1);
    expect(committed.mock.calls.filter(([turn]) => turn.operationId === result.turn.operationId)).toHaveLength(1);
    const commitOrder = committed.mock.invocationCallOrder[committed.mock.calls.findIndex(([turn]) => turn.operationId === result.turn.operationId)]!;
    if (displayIndex >= 0) expect(commitOrder).toBeLessThan(display.mock.invocationCallOrder[displayIndex]!);
    displayRead.mockRestore();
    scan.mockRestore();
    const history = [];
    for await (const notice of f.conversations.notifications.iterate()) if (notice.id === noticeId) history.push(notice);
    expect(history).toEqual([expect.objectContaining({ id: noticeId, message, turnOperationId: result.turn.operationId })]);
    expect(await store.readTurns(director)).toContainEqual(expect.objectContaining({ operationId: result.turn.operationId, pending: false, outcome }));
    const after = f.runner.calls.find(({ turn }) => turn.operationId === next.operationId);
    if (scenario === 'shutdown') {
      expect(after).toBeUndefined();
    } else {
      expect(after?.input.event.event).toMatchObject({ kind: 'human_command', command: { kind: 'message', text: 'follow-up' } });
      if (requestedPost) {
        const postOrder = post.mock.invocationCallOrder[post.mock.calls.indexOf(posts()[0]!)]!;
        const startOrder = started.mock.invocationCallOrder[started.mock.calls.findIndex(([value]) => value.turn.operationId === next.operationId)]!;
        expect(display.mock.invocationCallOrder[displayIndex]!).toBeLessThan(postOrder);
        expect(postOrder).toBeLessThan(startOrder);
      }
      await f.runner.finish(after!);
      await f.dispatcher.drain();
    }
  } finally {
    respond.resolve({ kind: 'delivered', parentTs: 'posted' });
    for (const { handle } of retries.values()) clearTimeout(handle);
    cleared.mockRestore();
    timers.mockRestore();
    scan.mockRestore();
    displayRead.mockRestore();
  }
}, 10_000);

it.each(['Director Slack response', 'Manager result read', 'Director Slack result reply'] as const)('settles another conversation while awaiting %s', async (wait) => {
  const f = await slackAuthorizationDaemon({ director: { slack: { channel_id: 'C_DIRECTOR', allowed_user_ids: ['U_ALLOWED'] } } });
  const directory = getGlobalConfigDir();
  const director = conversationId({ kind: 'daemon' });
  const repositoryDirectory = f.repositories[0]!;
  const manager = conversationId({ kind: 'repository', repositoryDirectory });
  const speaker = { namespace: 'local', id: 'operator' };
  const display = vi.fn<(output: PortOutput) => void>();
  const opened = await f.input.open({ conversationId: director, assignment: { kind: 'daemon' }, speaker,
    binding: { port: 'tui', key: 'director-wait', counterpart: speaker } }, {
    async deliver(_id, output) { display(output); return { kind: 'delivered' }; },
  });
  opened.read.cancel();

  const waitingForRead = wait === 'Manager result read';
  const waitingForReply = wait === 'Director Slack result reply';
  let prepared;
  if (waitingForRead) prepared = await startDelegatedResult(f, director, manager);
  else {
    if (waitingForReply) await f.receive(authorizationMessage('C_DIRECTOR', 'U_ALLOWED'));
    else accepted(await f.dispatcher.accept(input('director-result', director)));
    prepared = { result: await f.runner.started(1), noticeId: randomUUID() };
  }
  const { result, noticeId } = prepared;
  const operationId = result.turn.operationId;
  const message = 'A notification for the result';
  const notificationId = waitingForRead ? randomUUID() : noticeId;
  expect(await f.dispatcher.request(result.turn, { kind: 'notify_director', notificationId, message }, result.signal))
    .toEqual({ kind: 'notification_saved', notificationId: noticeId, saved: true });
  const next = await f.dispatcher.accept(input('follow-up', director));
  accepted(next);

  const saved = vi.spyOn(FileEventStore.prototype, 'saveResult');
  const applied = vi.spyOn(f.conversations, 'apply');
  const settled = vi.spyOn(FileEventStore.prototype, 'markSettled');
  const committed = vi.spyOn(f.runner, 'resultCommitted');
  const started = vi.spyOn(f.runner, 'start');
  const store = new FileEventStore(directory);
  const readResult = async () => (await store.readTurns(director)).find((value) => value.operationId === operationId);
  const entered = vi.fn();
  const release = deferred<void>();
  const post = f.client.postMessage;
  const reply = 'Result recorded';
  const releaseReply = vi.fn();
  if (waitingForRead) {
    const publish = f.conversations.publishSettledResult.bind(f.conversations);
    const path = join(directory, 'conversations', `${director}.json`);
    const open = files.open;
    vi.spyOn(f.conversations, 'publishSettledResult').mockImplementation(async (value) => {
      if (value.operationId !== operationId) return publish(value);
      const pendingRead = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
        if (args[0] === path) {
          entered();
          await release.promise;
        }
        return open(...args);
      });
      try { await publish(value); }
      finally { pendingRead.mockRestore(); }
    });
  } else {
    post.mockImplementation(async (_channel, text) => {
      if (text.includes(waitingForReply ? reply : message)) {
        entered();
        await release.promise;
        if (waitingForReply) releaseReply();
      }
      return { kind: 'delivered', parentTs: 'posted' };
    });
  }
  const targetPosts = () => post.mock.calls.filter(([channel, text]) => channel === 'C_DIRECTOR' && text.includes(message));
  const replyPosts = () => post.mock.calls.filter(([channel, text]) => channel === 'C_DIRECTOR' && text.includes(reply));
  const targetDisplays = () => display.mock.calls.filter(([output]) => output.kind === 'result' && output.operationId === operationId);
  const outcome = { kind: 'completed', result: { kind: 'reply', message: reply } } satisfies TurnOutcome;
  const finishing = f.runner.finish(result, outcome);
  try {
    await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
    const before = await readResult();
    expect(before).toMatchObject({ operationId });
    if (waitingForRead) expect(before).toMatchObject({ pending: false, outcome });
    else expect(before).not.toHaveProperty('outcome');
    expect(targetPosts()).toHaveLength(waitingForRead || waitingForReply ? 0 : 1);
    if (waitingForReply) {
      expect(replyPosts()).toHaveLength(1);
      expect(committed.mock.calls.filter(([turn]) => turn.operationId === operationId)).toHaveLength(0);
    }
    expect(targetDisplays()).toHaveLength(waitingForRead ? 0 : 1);

    const patrolEvent = { kind: 'patrol' as const, repositoryDirectory, goalIds: [randomUUID()] };
    const patrol = await f.dispatcher.accept({ ...input('patrol-during-director-wait', manager, 'other'),
      source: 'daemon', event: patrolEvent });
    accepted(patrol);
    const call = await vi.waitFor(() => {
      const startedPatrol = f.runner.calls.find(({ turn }) => turn.operationId === patrol.operationId);
      expect(startedPatrol?.input.event.event).toEqual(patrolEvent);
      return startedPatrol!;
    });
    await f.runner.finish(call);
    expect(await store.readTurns(manager)).toContainEqual(expect.objectContaining({
      operationId: patrol.operationId, pending: false, outcome: expect.objectContaining({ kind: 'completed' }),
    }));
    expect(f.runner.calls.some(({ turn }) => turn.operationId === next.operationId)).toBe(false);
    expect(targetPosts()).toHaveLength(waitingForRead || waitingForReply ? 0 : 1);
    expect(targetDisplays()).toHaveLength(waitingForRead ? 0 : 1);
  } finally {
    release.resolve();
  }

  await finishing;
  const after = await vi.waitFor(() => {
    const followUp = f.runner.calls.find(({ turn }) => turn.operationId === next.operationId);
    expect(followUp).toBeDefined();
    return followUp!;
  });
  expect(await readResult()).toMatchObject({ pending: false, outcome });
  expect(saved.mock.calls.filter(([, value]) => value.operationId === operationId)).toHaveLength(1);
  expect(applied.mock.calls.filter(([value]) => value.operationId === operationId)).toHaveLength(1);
  expect(settled.mock.calls.filter(([, value]) => value.operationId === operationId)).toHaveLength(1);
  expect(committed.mock.calls.filter(([value]) => value.operationId === operationId)).toHaveLength(1);
  expect(targetPosts()).toHaveLength(1);
  expect(targetDisplays()).toHaveLength(1);
  const displayOrder = display.mock.invocationCallOrder[display.mock.calls.indexOf(targetDisplays()[0]!)]!;
  const postOrder = post.mock.invocationCallOrder[post.mock.calls.indexOf(targetPosts()[0]!)]!;
  const commitOrder = committed.mock.invocationCallOrder[committed.mock.calls.findIndex(([value]) => value.operationId === operationId)]!;
  const startOrder = started.mock.invocationCallOrder[started.mock.calls.findIndex(([value]) => value.turn.operationId === next.operationId)]!;
  expect(displayOrder).toBeLessThan(postOrder);
  expect(postOrder).toBeLessThan(startOrder);
  expect(commitOrder).toBeLessThan(startOrder);
  if (waitingForReply) {
    expect(replyPosts()).toHaveLength(1);
    expect(releaseReply).toHaveBeenCalledOnce();
    expect(releaseReply.mock.invocationCallOrder[0]).toBeLessThan(postOrder);
  }
  if (waitingForRead) expect(commitOrder).toBeLessThan(displayOrder);
  else expect(postOrder).toBeLessThan(commitOrder);
  await f.runner.finish(after);
}, 10_000);

it.each(['immediate', 'held'] as const)('settles the previous Director result and a patrol when the next Slack acknowledgement is %s', async (acknowledgement) => {
  const channel = 'C_DIRECTOR';
  const f = await slackAuthorizationDaemon({ director: { slack: { channel_id: channel, allowed_user_ids: ['U_ALLOWED'] } } });
  const firstTs = '1700000000.000001';
  const nextTs = '1700000000.000002';
  await f.receive(authorizationMessage(channel, 'U_ALLOWED', firstTs));
  const first = await f.runner.started(1);
  const director = first.turn.conversationId;
  const store = new FileEventStore(getGlobalConfigDir());
  const markSettled = vi.spyOn(FileEventStore.prototype, 'markSettled');
  const start = vi.spyOn(f.runner, 'start');
  const deliver = vi.spyOn(f.input, 'deliver');
  const events: string[] = [];
  const release = deferred<void>();
  const initialAck = f.client.postThreadMessage.mock.calls[0];
  const post = f.client.postMessage;
  const threadPost = f.client.postThreadMessage;
  threadPost.mockImplementation(async ({ parentTs }) => {
    if (parentTs === nextTs) {
      if (acknowledgement === 'held') await release.promise;
      events.push('next acknowledgement completed');
    }
    return { kind: 'delivered' };
  });
  const firstReply = 'Previous Director result';
  const nextReply = 'Next Director result';
  post.mockImplementation(async (_channel, message) => {
    if (message.includes(firstReply)) events.push('previous result posted');
    if (message.includes(nextReply)) events.push('next result posted');
    return { kind: 'delivered', parentTs: 'posted' };
  });
  const receiving = f.receive(authorizationMessage(channel, 'U_ALLOWED', nextTs));
  try {
    await vi.waitFor(() => expect(threadPost.mock.calls.map(([{ parentTs }]) => parentTs)).toContain(nextTs));
    expect(initialAck?.[0]).toEqual({ channelId: channel, parentTs: firstTs });
    const pending = await store.readTurns(director);
    expect(pending).toHaveLength(2);
    const nextId = pending.find(({ operationId }) => operationId !== first.turn.operationId)!.operationId;
    expect(pending).toContainEqual(expect.objectContaining({ operationId: nextId, pending: true }));

    const repositoryDirectory = f.repositories[0]!;
    const manager = conversationId({ kind: 'repository', repositoryDirectory });
    const patrol = await f.dispatcher.accept({ ...input('patrol-during-acknowledgement', manager, 'other'), source: 'daemon',
      event: { kind: 'patrol', repositoryDirectory, goalIds: [randomUUID()] } });
    accepted(patrol);
    const firstOutcome = { kind: 'completed', result: { kind: 'reply', message: firstReply } } satisfies TurnOutcome;
    const firstFinished = f.runner.finish(first, firstOutcome);
    await vi.waitFor(() => expect(events).toContain('previous result posted'));
    await vi.waitFor(() => expect(f.runner.committed).toContainEqual(first.turn));
    await firstFinished;
    expect(await store.readTurns(director)).toContainEqual(expect.objectContaining({ operationId: first.turn.operationId, outcome: firstOutcome }));
    const findStarted = (id: string) => vi.waitFor(() => {
      const call = f.runner.calls.find(({ turn }) => turn.operationId === id);
      expect(call).toBeDefined();
      return call!;
    });
    await f.runner.finish(await findStarted(patrol.operationId));
    expect(await store.readTurns(manager)).toContainEqual(expect.objectContaining({
      operationId: patrol.operationId, outcome: expect.objectContaining({ kind: 'completed' }),
    }));

    const next = await findStarted(nextId);
    const firstSettleIndex = markSettled.mock.calls.findIndex(([, value]) => value.operationId === first.turn.operationId);
    const nextStartIndex = start.mock.calls.findIndex(([value]) => value.turn.operationId === nextId);
    expect(markSettled.mock.invocationCallOrder[firstSettleIndex]).toBeLessThan(start.mock.invocationCallOrder[nextStartIndex]!);
    const nextOutcome = { kind: 'completed', result: { kind: 'reply', message: nextReply } } satisfies TurnOutcome;
    const nextFinished = f.runner.finish(next, nextOutcome);
    await vi.waitFor(() => expect(deliver.mock.calls.some(([, output]) => output.kind === 'result' && output.operationId === nextId)).toBe(true));
    if (acknowledgement === 'held') {
      expect(events).toEqual(['previous result posted']);
      const settling = (await store.readTurns(director)).find(({ operationId }) => operationId === nextId);
      expect(settling).toMatchObject({ operationId: nextId, pending: false });
      expect(settling).not.toHaveProperty('outcome');
    }
    release.resolve();
    await Promise.all([receiving, nextFinished]);
    expect(events).toHaveLength(3);
    expect(events.indexOf('next acknowledgement completed')).toBeLessThan(events.indexOf('next result posted'));
    expect(events.indexOf('previous result posted')).toBeLessThan(events.indexOf('next result posted'));
    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenNthCalledWith(1, channel, expect.stringContaining(firstReply), expect.any(Array));
    expect(post).toHaveBeenNthCalledWith(2, channel, expect.stringContaining(nextReply), expect.any(Array));
    expect(threadPost.mock.calls.map(([target]) => target)).toEqual([
      { channelId: channel, parentTs: firstTs }, { channelId: channel, parentTs: nextTs },
    ]);
    expect((await store.readTurns(director)).map(({ operationId, outcome }) => [operationId, outcome]))
      .toEqual([[first.turn.operationId, firstOutcome], [nextId, nextOutcome]]);
    expect(markSettled.mock.calls.filter(([, value]) => value.conversationId === director).map(([, value]) => value.operationId))
      .toEqual([first.turn.operationId, nextId]);
    expect(f.runner.committed.filter(({ conversationId }) => conversationId === director).map(({ operationId }) => operationId))
      .toEqual([first.turn.operationId, nextId]);
  } finally {
    release.resolve();
    await receiving;
  }
}, 10_000);

it.each(['disabled', 'empty batch'] as const)('prioritizes queued human input when Director Slack delivery is %s', async (delivery) => {
  const f = await slackAuthorizationDaemon(delivery === 'disabled' ? {} : {
    director: { slack: { channel_id: 'C_DIRECTOR', allowed_user_ids: [] } },
  });
  const director = conversationId({ kind: 'daemon' });
  const repositoryDirectory = f.repositories[0]!;
  const manager = conversationId({ kind: 'repository', repositoryDirectory });
  accepted(await f.dispatcher.accept(input('director-result', director)));
  const result = await f.runner.started(1);
  if (delivery === 'disabled') {
    const notificationId = randomUUID();
    expect(await f.dispatcher.request(result.turn, { kind: 'notify_director', notificationId, message: 'Saved notice' }, result.signal))
      .toEqual({ kind: 'notification_saved', notificationId, saved: true });
  }
  const next = await f.dispatcher.accept(input('follow-up', director));
  accepted(next);
  const patrol = await f.dispatcher.accept({ ...input('patrol', manager, 'other'), source: 'daemon',
    event: { kind: 'patrol', repositoryDirectory, goalIds: [randomUUID()] } });
  accepted(patrol);
  const begin = vi.spyOn(f.conversations, 'begin');
  await f.runner.finish(result);
  expect(begin.mock.calls.map(([turn]) => turn.operationId)).toEqual([next.operationId, patrol.operationId]);
  const started = [await f.runner.started(2), await f.runner.started(3)];
  expect(started.map(({ turn }) => turn.operationId)).toEqual(expect.arrayContaining([next.operationId, patrol.operationId]));
  const store = new FileEventStore(getGlobalConfigDir());
  for (const call of started) {
    await f.runner.finish(call);
    expect(await store.readTurns(call.turn.conversationId)).toContainEqual(expect.objectContaining({
      operationId: call.turn.operationId, pending: false,
    }));
  }
  expect(f.client.postMessage).not.toHaveBeenCalled();
  expect(f.client.postThreadMessage).not.toHaveBeenCalled();
}, 10_000);

it('posts one Slack batch after restoring a saved result whose settlement failed', async () => {
  const deliver = vi.fn(async (_batch: readonly { id: string; message: string }[]) => {});
  vi.spyOn(slackPorts, 'createDaemonSlackPorts').mockResolvedValue({ listening: false, directorNotificationsEnabled: true, notifications: { deliver },
    delivery: { async deliver() { return { kind: 'delivered' }; } }, stopAccepting() {}, async close() {} });
  const f = await fixture();
  const director = conversationId({ kind: 'daemon' });
  accepted(await f.dispatcher.accept(input('director-turn', director)));
  const call = await f.runner.started(1);
  const receipt = await f.dispatcher.request(call.turn, {
    kind: 'accept_director_message', conversationId: f.id, eventId: 'manager-request', requestId: 'manager-request', text: 'inspect',
    origin: 'director', occurredAt: '2026-11-03T00:00:00Z',
  }, call.signal);
  if (receipt.kind !== 'event_accepted') throw new Error('Expected manager acceptance');
  accepted(receipt.admission);
  const { operationId } = receipt.admission;
  await f.runner.finish(call);
  await f.runner.finish(await f.runner.started(2), { kind: 'completed', result: { kind: 'reply', message: 'Check completed' } });
  const result = await f.runner.started(3);
  expect(result.turn.conversationId).toBe(director);
  expect(result.input.event.event).toEqual({ kind: 'manager_result', managerId: f.id, operationId, outcome: 'completed' });
  const id = `result-${operationId}`;
  const request = { kind: 'notify_director' as const, notificationId: randomUUID(), message: 'The check completed' };
  expect(await f.dispatcher.request(result.turn, request, result.signal)).toEqual({ kind: 'notification_saved', notificationId: id, saved: true });
  await f.close();
  expect(deliver.mock.calls.flatMap(([batch]) => batch)).toEqual([]);

  const resumed = await fixture();
  const retry = await resumed.runner.started(1);
  expect(retry.turn.operationId).toBe(result.turn.operationId);
  expect(await resumed.dispatcher.request(retry.turn, { ...request, notificationId: randomUUID() }, retry.signal))
    .toEqual({ kind: 'notification_saved', notificationId: id, saved: false });
  expect(await resumed.dispatcher.request(retry.turn, { ...request, notificationId: randomUUID(), message: 'Replacement notice' }, retry.signal))
    .toMatchObject({ kind: 'error', code: 'forbidden' });
  const markSettled = FileEventStore.prototype.markSettled;
  let failed = false;
  const settle = vi.spyOn(FileEventStore.prototype, 'markSettled').mockImplementation(async function (this: FileEventStore, eventId, result) {
    if (result.operationId === retry.turn.operationId && !failed) {
      failed = true;
      throw new Error('Simulated settlement failure');
    }
    await markSettled.call(this, eventId, result);
  });
  await resumed.runner.finish(retry, { kind: 'completed', result: { kind: 'notice', message: '' } });
  await resumed.dispatcher.drain();
  expect(deliver.mock.calls.flatMap(([batch]) => batch)).toEqual([]);
  expect(resumed.runner.committed).toEqual([]);
  expect(resumed.runner.calls).toHaveLength(1);
  await stopWithUnsettledTurn(resumed);
  const store = new FileEventStore(resumed.directory);
  const pending = [];
  for await (const record of (await store.restore()).pending) pending.push(record);
  expect(pending).toEqual([expect.objectContaining({
    state: 'settling', result: expect.objectContaining({ ...retry.turn, outcome: { kind: 'completed', result: { kind: 'notice', message: '' } } }),
  })]);
  settle.mockRestore();

  const restored = await fixture();
  await restored.dispatcher.drain();
  expect(await restored.conversations.notifications.read(id)).toMatchObject({ id, message: request.message, turnOperationId: retry.turn.operationId });
  expect(await store.accept(retry.input.event)).toMatchObject({ kind: 'duplicate', state: 'settled' });
  expect(restored.dispatcher.hasPendingEvents).toBe(false);
  expect(restored.runner.calls).toEqual([]);
  expect(restored.runner.committed).toMatchObject([retry.turn]);
  await restored.close();
  expect(deliver.mock.calls.map(([batch]) => batch).filter((batch) => batch.length > 0)).toMatchObject([[{ id, message: request.message }]]);
});

it.each(['saveResult', 'apply', 'markSettled'] as const)('reports %s I/O failure without automatically retrying settlement', async (stage) => {
  const f = await fixture();
  accepted(await f.post('settlement-io-failure'));
  const turn = await f.runner.started(1);
  const failure = Object.assign(new Error('Settlement write failed'), { code: 'EIO' });
  const writes = vi.fn<(result: TurnResult) => void>();
  const check = (result: TurnResult) => {
    if (result.operationId !== turn.turn.operationId) return;
    writes(result);
    if (writes.mock.calls.length === 1) throw failure;
  };
  if (stage === 'apply') {
    const apply = f.conversations.apply.bind(f.conversations);
    vi.spyOn(f.conversations, 'apply').mockImplementation(async (result) => {
      check(result);
      await apply(result);
    });
  } else {
    const save = FileEventStore.prototype[stage];
    vi.spyOn(FileEventStore.prototype, stage).mockImplementation(async function (this: FileEventStore, eventId, result) {
      check(result);
      await save.call(this, eventId, result);
    });
  }
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await f.runner.finish(turn);
    await f.dispatcher.drain();
    await vi.advanceTimersByTimeAsync(1_000);
    await f.dispatcher.drain();
    expect(stderr.mock.calls.filter(([message]) => typeof message === 'string'
      && message.includes('Daemon settle failed: Settlement write failed'))).toHaveLength(1);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(f.runner.committed).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
  await stopWithUnsettledTurn(f);
  const pending = [];
  for await (const record of (await new FileEventStore(f.directory).restore()).pending) pending.push(record);
  expect(pending).toEqual([expect.objectContaining({
    event: turn.input.event, state: stage === 'saveResult' ? 'running' : 'settling',
  })]);
  expect(writes).toHaveBeenCalledTimes(1);
  expect(f.runner.committed).toEqual([]);
});

it('redelivers an executing director request after shutdown in its original order and reports explicit interruption', async () => {
  const f = await fixture();
  const director = conversationId({ kind: 'daemon' });
  accepted(await f.dispatcher.accept(input('director-turn', director)));
  const call = await f.runner.started(1);
  const operationIds = [];
  for (const id of ['first', 'second']) {
    const response = await f.dispatcher.request(call.turn, { kind: 'accept_director_message', conversationId: f.id,
      eventId: id, requestId: id, text: id, origin: 'director', occurredAt: '2026-11-03T00:00:00Z' }, call.signal);
    if (response.kind !== 'event_accepted') throw new Error('Expected manager acceptance');
    accepted(response.admission);
    operationIds.push(response.admission.operationId);
  }
  await f.runner.finish(call);
  expect((await f.runner.started(2)).turn.operationId).toBe(operationIds[0]);
  await f.close();

  const restarted = await fixture();
  const first = await restarted.runner.started(1);
  expect(first.turn).toMatchObject({ conversationId: f.id, operationId: operationIds[0] });
  expect(await restarted.dispatcher.control({ kind: 'interrupt', ...first.turn })).toEqual({ kind: 'interrupted' });
  await restarted.runner.finish(first, { kind: 'interrupted' });

  const calls = [await restarted.runner.started(2), await restarted.runner.started(3)];
  const nextManager = calls.find(({ turn }) => turn.conversationId === f.id)!;
  const result = calls.find(({ turn }) => turn.conversationId === director)!;
  expect(nextManager.turn.operationId).toBe(operationIds[1]);
  expect(result.input.event.event).toEqual({ kind: 'manager_result', managerId: f.id, operationId: operationIds[0], outcome: 'interrupted' });
  await restarted.runner.finish(result, { kind: 'completed', result: { kind: 'notice', message: '' } });
});

it.each([false, true])('settles a durable manager result exactly once on restart (event already saved: %s)', async (priorDelivery) => {
  const director = conversationId({ kind: 'daemon' });
  const operationId = randomUUID();
  const deliveryOperationId = randomUUID();
  const message = 'Saved before daemon exit';
  const f = await fixture(async (directory, repository) => {
    const events = new FileEventStore(directory);
    const managerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
    const occurredAt = '2026-11-03T00:00:00Z';
    const event = { eventId: 'manager-request', requestId: 'manager-request', conversationId: managerId, source: 'director',
      operationId, acceptedSequence: 1, lane: 'other', occurredAt,
      event: { kind: 'director_message', directorConversationId: director, text: 'Check the issue', origin: 'director' } } as const;
    const turn = { operationId, conversationId: managerId, generation: 1 };
    await events.accept(event);
    await events.markStarted(event.eventId, turn);
    await events.saveResult(event.eventId, { ...turn, event, outcome: { kind: 'completed', result: { kind: 'reply', message } } });
    if (priorDelivery) {
      const id = `manager-result-${operationId}`;
      await events.accept({ eventId: id, requestId: id, conversationId: director, source: 'daemon',
        operationId: deliveryOperationId, acceptedSequence: 2, lane: 'other', occurredAt,
        event: { kind: 'manager_result', managerId, operationId, outcome: 'completed' } });
    }
  });
  const delivery = await f.runner.started(1);
  expect(delivery.turn.conversationId).toBe(director);
  expect(delivery.input.event.event).toEqual({ kind: 'manager_result', managerId: f.id, operationId, outcome: 'completed' });
  if (priorDelivery) expect(delivery.turn.operationId).toBe(deliveryOperationId);
  await f.runner.finish(delivery, { kind: 'completed', result: { kind: 'notice', message: '' } });
  await f.dispatcher.drain();
  expect(await new FileEventStore(f.directory).readDirectorDelegation(operationId, delivery.signal)).toMatchObject({
    state: 'settled', reply: message,
  });
  expect(f.runner.calls).toHaveLength(1);
  expect(f.dispatcher.hasPendingEvents).toBe(false);
});

it('retires an unread legacy patrol without starting a turn and only deletes other inbox files after acceptance', async () => {
  const f = await fixture();
  const files = new DaemonPersistedFiles(f.directory);
  const inbox = await files.inboxDirectory(f.repository); await mkdir(inbox, { recursive: true });
  const path = join(inbox, 'legacy.json');
  const target = { targetId: f.repository, generation: 'inbox', conversationId: f.id, kind: 'inbox' as const, directory: inbox };
  await writeFile(path, JSON.stringify({ kind: 'patrol', goalId: goalRecord().id, createdAt: '2026-11-03T00:00:00Z' }));
  await receiveInboxChange({ path, target, generation: '1', value: null, removed: false }, files, f.conversations, f.dispatcher);
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(f.runner.calls).toHaveLength(0);
  await writeFile(path, JSON.stringify({ kind: 'registered', goalId: goalRecord().id, createdAt: '2026-11-03T00:00:00Z' }));
  const blocked = deferred<Awaited<ReturnType<typeof f.dispatcher.accept>>>();
  const receiving = receiveInboxChange({ path, target, generation: '2', value: null, removed: false }, files, f.conversations, { accept: () => blocked.promise });
  expect(await readFile(path, 'utf8')).toContain('registered');
  blocked.resolve({ kind: 'rejected', reason: 'storage' });
  await expect(receiving).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toContain('registered');
});

it('reads legacy proposal, session and accepted human/director queues while preserving hidden patrol history', async () => {
  let record!: ReturnType<typeof conversationRecord>;
  const f = await fixture(async (directory, repository) => {
    record = conversationRecord(repository);
    record.directorMessages = [{ operationId: randomUUID(), text: 'kept human input', speaker: { namespace: 'local', id: 'operator' } }];
    await mkdir(join(directory, 'conversations'), { recursive: true });
    await writeFile(join(directory, 'conversations', `${record.id}.json`), JSON.stringify(record));
  });
  const goal = { ...goalRecord(), workLog: [{ id: randomUUID(), kind: 'patrol', summary: 'old history', recordedAt: '2026-11-02T00:00:00Z' }] };
  await mkdir(join(f.repository, '.takt', 'goals', goal.id), { recursive: true });
  await writeFile(join(f.repository, '.takt', 'goals', goal.id, 'goal.json'), JSON.stringify(goal));
  const call = await f.runner.started(1);
  expect(call.input.event.event).toMatchObject({ kind: 'human_command', command: { text: 'kept human input' } });
  expect(call.input.state).toMatchObject({ revision: 4, session: { sessionId: 'provider-session' }, proposals: [record.proposals[0]!] });
  const read = await f.dispatcher.snapshot(f.id); const items = [];
  for await (const item of read.items) items.push(item);
  read.complete();
  expect(items.filter((item) => item.kind === 'display_event')).toEqual([]);
  expect(items).toContainEqual({ kind: 'goal', goal: { id: goal.id, objective: goal.objective, status: goal.status,
    executionStatus: goal.executionStatus, awaitingHumanMerge: false, repositoryDirectory: f.repository } });
  expect(JSON.parse(await readFile(join(f.repository, '.takt', 'goals', goal.id, 'goal.json'), 'utf8'))).toEqual(goal);
  expect((await new ConversationStateStore(f.directory).read(f.id))!.record.directorMessages).toEqual([]);
});

it('reads legacy director notices and persists notification IDs and subjects idempotently', async () => {
  const f = await fixture();
  const id = randomUUID();
  const directory = join(f.directory, 'director-notifications');
  await mkdir(directory, { recursive: true });
  const subject = { key: 'goal:waiting', state: 'awaiting_merge' };
  await writeFile(join(directory, `${id}.json`), JSON.stringify({ id, message: 'Legacy notice', subject }));
  const notices = [];
  for await (const notice of f.conversations.notifications.iterate()) notices.push(notice);
  expect(notices).toEqual([{ id, message: 'Legacy notice', subject }]);
  const signal = new AbortController().signal;
  expect(await f.conversations.notifications.save({ id, message: 'Legacy notice', subject }, signal)).toBe(false);
  expect(await f.conversations.notifications.save({ id: randomUUID(), message: 'Duplicate subject', subject }, signal)).toBe(false);
  const input = { id: randomUUID(), message: 'New notice' };
  expect(await f.conversations.notifications.save(input, signal)).toBe(true);
  expect(await f.conversations.notifications.save(input, signal)).toBe(false);
  await expect(f.conversations.notifications.save({ ...input, message: 'Changed' }, signal)).rejects.toThrow('Notification ID reused');
});

it('uses the saved PR head and integration branches and distinguishes copied goals in different repositories', async () => {
  const f = await fixture();
  const other = join(f.directory, 'other');
  await mkdir(other);
  await registerProject({ globalConfigDirectory: f.directory, projectDirectory: other, command: 'manager', managerUsed: true });
  const goal = { ...goalRecord(), status: 'awaiting_merge', integrationBranch: 'release',
    pullRequest: { number: 42, url: 'https://github.com/example/project/pull/42' },
    completion: { goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'release', summary: 'Ready', instructions: [],
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } } };
  for (const directory of [f.repository, other]) {
    const root = join(directory, '.takt', 'goals', goal.id);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'goal.json'), JSON.stringify(goal));
  }
  const source = createWatchSource(f.conversations, async () => {}, (error) => { throw error; });
  const targets = await source.pullRequests();
  expect(targets).toHaveLength(2);
  expect(new Set(targets.map((target) => target.targetId)).size).toBe(2);
  for (const target of targets) expect(target).toMatchObject({ headBranch: goal.branch, baseBranch: 'release', goalId: goal.id });
});

it('starts observation while Slack connection setup remains pending', async () => {
  const entered = deferred<void>();
  const released = deferred<void>();
  const createPorts = slackPorts.createDaemonSlackPorts;
  vi.spyOn(slackPorts, 'createDaemonSlackPorts').mockImplementationOnce(async (options) => {
    entered.resolve(); await released.promise; return createPorts(options);
  });
  const startWatchers = vi.spyOn(watcherModule, 'startDaemonWatchers');
  const runner = new ControlledTurnRunner();
  const starting = startDaemon({ configDirectory: getGlobalConfigDir(),
    owner: { pid: process.pid, identity: { startTime: 'pending-slack' }, version: 'test', cliPath: '/daemon.js' },
    tokens: undefined, signal: new AbortController().signal, runnerFactory(bus) { runner.bus = bus; return runner; } });
  try {
    await entered.promise;
    expect(startWatchers).toHaveBeenCalledOnce();
    await startWatchers.mock.results[0]!.value.drain();
    expect(runner.calls).toHaveLength(0);
  } finally {
    released.resolve();
    await (await starting).close();
  }
});

it('releases pending goal reads before awaiting watcher shutdown', async () => {
  const directory = getGlobalConfigDir();
  const repository = join(directory, 'repository');
  const goal = goalRecord();
  await mkdir(join(repository, '.takt', 'goals', goal.id), { recursive: true });
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  const entered = deferred<void>();
  let rejectRead!: (error: Error) => void;
  const pending = new Promise<WatchGoal>((_resolve, reject) => { rejectRead = reject; });
  vi.spyOn(WatchGoalReader.prototype, 'read').mockImplementation(() => { entered.resolve(); return pending; });
  const closeReader = WatchGoalReader.prototype.close;
  const close = vi.spyOn(WatchGoalReader.prototype, 'close').mockImplementation(async function (this: WatchGoalReader) {
    rejectRead(new Error('reader closed'));
    await closeReader.call(this);
  });
  const restoreErrorLog = installDaemonErrorLog(async () => {});
  const daemon = await startDaemon({ configDirectory: directory,
    owner: { pid: process.pid, identity: { startTime: 'pending-goal' }, version: 'test', cliPath: '/daemon.js' },
    tokens: undefined, signal: new AbortController().signal, runnerFactory: () => new ControlledTurnRunner() });
  await entered.promise;
  const closing = daemon.close();
  try {
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce(), { timeout: 2000 });
    await closing;
  } finally {
    rejectRead(new Error('test cleanup'));
    await closing;
    restoreErrorLog();
  }
});

it('persists daemon diagnostics through the owned asynchronous logger before shutdown', async () => {
  const directory = getGlobalConfigDir();
  const logger = new DaemonLogger(directory);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const restore = installDaemonErrorLog((message) => logger.write('error', message));
  try {
    reportDaemonError(new Error('diagnostic fixture'));
    await logger.close();
    const names = await readdir(join(directory, 'daemon-logs'));
    expect(names).toHaveLength(1);
    expect(JSON.parse(await readFile(join(directory, 'daemon-logs', names[0]!), 'utf8')))
      .toMatchObject({ level: 'error', message: 'diagnostic fixture' });
    expect(stderr).toHaveBeenCalledWith('diagnostic fixture\n');
  } finally { restore(); await logger.close(); }
});

it('observes every running task when one saved worktree path is empty', async () => {
  const f = await fixture();
  const goal = goalRecord();
  const goalDirectory = join(f.repository, '.takt', 'goals', goal.id);
  await mkdir(goalDirectory, { recursive: true });
  await writeFile(join(goalDirectory, 'goal.json'), JSON.stringify(goal));
  const startedAt = '2026-11-03T00:00:00Z';
  const tasks = ['empty-worktree', 'no-worktree'].map((name) => ({
    name, status: 'running', goal_id: goal.id, run_slug: name,
    created_at: startedAt, started_at: startedAt, completed_at: null,
    ...(name === 'empty-worktree' ? { worktree_path: '' } : {}),
  }));
  await writeFile(join(f.repository, '.takt', 'tasks.yaml'), JSON.stringify({ tasks }));
  for (const task of tasks) {
    const logs = join(f.repository, '.takt', 'runs', task.run_slug, 'logs');
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, 'run.jsonl'), '{}\n');
  }
  expect(await readWatchTasks(f.repository)).toHaveLength(2);
  const errors = vi.fn();
  const source = createWatchSource(f.conversations, async () => {}, errors);
  expect(await source.runs()).toMatchObject(tasks.map((task) => ({
    task: { taskName: task.name },
  })));
  expect(errors).not.toHaveBeenCalled();
});

it('pages more than 128 inbox files while goals and tasks exceed the old total count limit', async () => {
  const f = await fixture(); const files = new DaemonPersistedFiles(f.directory);
  const inbox = await files.inboxDirectory(f.repository); await mkdir(inbox, { recursive: true });
  const timestamp = '2026-11-03T00:00:00Z';
  for (let index = 0; index < 130; index++) {
    const goal = { ...goalRecord(), id: randomUUID(), createdAt: timestamp };
    const directory = join(f.repository, '.takt', 'goals', goal.id); await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'goal.json'), JSON.stringify(goal));
    await writeFile(join(inbox, `${index.toString().padStart(3, '0')}.json`), JSON.stringify({ kind: 'registered', goalId: goal.id, createdAt: timestamp }));
  }
  await writeFile(join(f.repository, '.takt', 'tasks.yaml'), JSON.stringify({ tasks: Array.from({ length: 130 }, (_, index) => ({
    name: `task-${index}`, status: 'completed', created_at: timestamp, started_at: timestamp, completed_at: timestamp,
  })) }));
  expect(await readWatchTasks(f.repository)).toHaveLength(130);
  const source = createWatchSource(f.conversations, async () => {}, (error) => { throw error; });
  await source.inquiries();
  const targets = (await source.directories()).filter((target) => target.kind === 'inbox');
  const accept = vi.fn(async () => ({ kind: 'accepted' as const, eventId: 'accepted', operationId: randomUUID(), acceptedSequence: 1 }));
  const errors = vi.fn();
  const watcher = startDirectoryWatcher({ targets: async () => targets, onError: errors,
    changed: (change) => receiveInboxChange(change, files, f.conversations, { accept }) });
  try {
    await watcher.drain();
    expect(accept.mock.calls.length).toBeGreaterThanOrEqual(128);
    expect(accept.mock.calls.length).toBeLessThanOrEqual(130);
    watcher.wake(); await watcher.drain();
    expect(accept).toHaveBeenCalledTimes(130);
    expect(await readdir(inbox)).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
    expect(await f.post('human-still-accepted')).toMatchObject({ kind: 'accepted' });
  } finally { await watcher.close(); }
});

it('admits director turns for saved goal and inquiry changes and deduplicates unchanged state across restart', async () => {
  const f = await fixture();
  const goal = { ...goalRecord(), createdAt: '2026-11-01T00:00:00Z' };
  const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json'); await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(goal));
  const source = () => createWatchSource(f.conversations, (notice) => f.dispatcher.inquiry(notice), (error) => { throw error; },
    new WatchObservations(new FileWatchRecords(f.directory), f.dispatcher, Date.now));
  await source().inquiries();
  const first = await f.runner.started(1);
  expect(first.turn.conversationId).toBe(conversationId({ kind: 'daemon' }));
  await f.runner.finish(first);
  await source().inquiries(); expect(f.runner.calls).toHaveLength(1);
  const completion = { goalBranch: goal.branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'Ready', instructions: [],
    changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } };
  await writeFile(path, JSON.stringify({ ...goal, status: 'awaiting_merge', completion }));
  await source().inquiries();
  const second = await f.runner.started(2);
  expect(second.input.event.event).toMatchObject({ kind: 'watch_observation', observation: { kind: 'director_state_changed', goalId: goal.id } });
  await f.runner.finish(second);
  await writeFile(path, JSON.stringify({ ...goal, questions: [{ id: randomUUID(), body: 'question', status: 'pending', recipient: 'human' }] }));
  await source().inquiries(); await f.runner.started(3);
  await source().inquiries(); expect(f.runner.calls).toHaveLength(3);
});

const completedGoal = (goal: Goal): Partial<Goal> => ({ status: 'completed', completion: { goalBranch: goal.branch, goalSha: 'a'.repeat(40), targetBranch: 'main',
  targetSha: 'b'.repeat(40), summary: 'Done', instructions: [],
  changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } } });
it.each([completedGoal, (): Partial<Goal> => ({ executionStatus: 'aborted' })])('records a settled goal without a director turn when first seen (case %#) and admits its later change', async (settled) => {
  const f = await fixture();
  const base = goalRecord();
  const goal: Goal = { ...base, ...settled(base) };
  const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, JSON.stringify(goal));
  const source = () => createWatchSource(f.conversations, async () => {}, (error) => { throw error; },
    new WatchObservations(new FileWatchRecords(f.directory), f.dispatcher, Date.now));
  await source().inquiries(); await source().inquiries();
  const blocked = randomUUID();
  await writeFile(path, JSON.stringify({ ...goal, notifications: [{ id: blocked, kind: 'blocked', body: '作業が停止', recordedAt: '2026-11-03T00:00:00Z' }] }));
  await source().inquiries();
  const call = await f.runner.started(1);
  expect(call.input.event.event).toMatchObject({ kind: 'watch_observation', observation: { kind: 'director_state_changed', goalId: goal.id } });
  const event = call.input.event.event;
  if (event.kind !== 'watch_observation' || event.observation.kind !== 'director_state_changed') throw new Error('Unexpected event');
  expect(JSON.parse(event.observation.state)).toMatchObject({ blockedNotifications: [blocked] });
  await f.runner.finish(call);
  await source().inquiries();
  expect(f.runner.calls).toHaveLength(1);
});

it('admits a director event for each new blocked notification and deduplicates it across restart', async () => {
  const f = await fixture();
  const goal: Goal = goalRecord();
  const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, JSON.stringify(goal));
  const source = () => createWatchSource(f.conversations, async () => {}, (error) => { throw error; },
    new WatchObservations(new FileWatchRecords(f.directory), f.dispatcher, Date.now));
  await source().inquiries(); await f.runner.finish(await f.runner.started(1));
  for (let index = 0; index < 2; index++) {
    goal.notifications = [...(goal.notifications ?? []), { id: randomUUID(), kind: 'blocked', body: '作業が停止', recordedAt: '2026-11-03T00:00:00Z' }];
    await writeFile(path, JSON.stringify(goal));
    await source().inquiries();
    const call = await f.runner.started(index + 2);
    expect(call.turn.conversationId).toBe(conversationId({ kind: 'daemon' }));
    expect(call.input.event.event).toMatchObject({ kind: 'watch_observation', observation: { kind: 'director_state_changed', goalId: goal.id } });
    await f.runner.finish(call);
    await source().inquiries();
    expect(f.runner.calls).toHaveLength(index + 2);
  }
});

it.each(['run', undefined])('watches a running PID without a start time and accepts its loss and completion (slug: %s)', async (runSlug) => {
  const f = await fixture();
  const timestamp = '2026-11-03T00:00:00Z'; const goal = goalRecord();
  const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, JSON.stringify(goal));
  await writeFile(join(f.repository, '.takt', 'tasks.yaml'), JSON.stringify({ tasks: [{ name: 'windows-run', status: 'running',
    goal_id: goal.id, run_slug: runSlug, execution_id: 'execution', owner_pid: 12345, owner_start_time: null, created_at: timestamp, started_at: timestamp, completed_at: null }] }));
  const source = createWatchSource(f.conversations, async () => {}, (error) => { throw error; });
  const targets = await source.runs();
  expect(targets).toMatchObject([{ owner: { pid: 12345, startTime: null }, task: { executionId: 'execution' } }]);
  const target = targets[0]!;
  expect(target.task.runSlug).toBe(runSlug);
  const checks = new WatchChecks(new WatchObservations(new FileWatchRecords(f.directory), f.dispatcher, Date.now), Date.now,
    (_target, error) => { throw error; }, 'process');
  await checks.process(target, { inspect: async () => ({ kind: 'dead' }) }, { signal: new AbortController().signal, timeoutMs: 1000 }, () => source.run(target.targetId));
  const lost = await f.runner.started(1);
  expect(lost.input.event.event).toMatchObject({ kind: 'watch_observation', observation: { kind: 'run_process_lost',
    task: { executionId: 'execution' }, pid: 12345, startTime: null } });
  if (lost.input.event.event.kind !== 'watch_observation' || lost.input.event.event.observation.kind !== 'run_process_lost') throw new Error('Expected process loss');
  expect(lost.input.event.event.observation.task.runSlug).toBe(runSlug);
  expect(parseDaemonProcessMessage({ protocolVersion: 1, launchId: 'watch', kind: 'start_turn', input: lost.input }, 'watch')).toMatchObject({ kind: 'start_turn' });
  await f.runner.finish(lost);
  saveManagerEvent(f.repository, { kind: 'completion', goalId: goal.id, taskName: 'windows-run', runSlug,
    result: { success: false, interrupted: true, workflowResult: 'error', failureReason: 'Process lost', shaUnavailableReason: 'Process lost' } });
  const files = new DaemonPersistedFiles(f.directory);
  const inbox = await files.inboxDirectory(f.repository);
  const inboxTarget = (await source.directories()).find((target) => target.kind === 'inbox')!;
  const [name] = await readdir(inbox);
  await receiveInboxChange({ target: inboxTarget, path: join(inbox, name!), removed: false, generation: 'completion', value: {} }, files, f.conversations, f.dispatcher);
  const completion = await f.runner.started(2);
  expect(completion.input.event.event).toMatchObject({ kind: 'task_failed', task: { taskName: 'windows-run' }, result: { interrupted: true } });
  if (completion.input.event.event.kind !== 'task_failed') throw new Error('Expected task failure');
  expect(completion.input.event.event.task.runSlug).toBe(runSlug);
  expect(parseDaemonProcessMessage({ protocolVersion: 1, launchId: 'completion', kind: 'start_turn', input: completion.input }, 'completion')).toMatchObject({ kind: 'start_turn' });
  await f.runner.finish(completion);
});

it.each([false, true])('records a legacy running interruption before retiring it, preserving queued input (director: %s)', async (director) => {
  const operationId = randomUUID();
  const f = await fixture(async (directory, repository) => {
    const record = conversationRecord(repository);
    if (director) record.lastSpeaker = { namespace: 'agent', id: 'director' };
    record.running = { operationId, kind: 'message', ...(director ? { directorConversationId: conversationId({ kind: 'daemon' }) } : {}),
      owner: { pid: 123, identity: { startTime: 'old' } } };
    record.directorMessages = [{ operationId: randomUUID(), text: 'waiting', speaker: record.counterpart }];
    await mkdir(join(directory, 'conversations'), { recursive: true });
    await writeFile(join(directory, 'conversations', `${record.id}.json`), JSON.stringify(record));
  });
  const calls = [await f.runner.started(1)];
  if (director) calls.push(await f.runner.started(2));
  const call = calls.find(({ turn }) => turn.conversationId === f.id)!;
  if (director) {
    const delivery = calls.find(({ turn }) => turn.conversationId === conversationId({ kind: 'daemon' }))!;
    expect(delivery.input.event.event).toEqual({ kind: 'manager_result', managerId: f.id, operationId, outcome: 'interrupted' });
    await f.runner.finish(delivery, { kind: 'completed', result: { kind: 'notice', message: '' } });
  }
  await f.dispatcher.drain();
  expect(call.input.event.event).toMatchObject({ kind: 'human_command', command: { text: 'waiting' } });
  expect(call.turn.operationId).not.toBe(operationId);
  expect((await f.conversations.store.read(f.id))?.record.running).toBeNull();
  const stored = (await readdir(join(f.directory, 'daemon-events'))).filter((name) => name.endsWith('.json'));
  const records = await Promise.all(stored.map(async (name) => JSON.parse(await readFile(join(f.directory, 'daemon-events', name), 'utf8')) as unknown));
  expect(records).toContainEqual(expect.objectContaining({ state: 'settled', result: expect.objectContaining({ operationId, outcome: { kind: 'interrupted' } }) }));
  const notice = await f.conversations.notifications.read(`result-${operationId}`);
  expect(notice?.id).toBe(director ? undefined : `result-${operationId}`);
});

it.each([
  { slack: false, running: false },
  { slack: true, running: false },
  { slack: false, running: true },
  { slack: true, running: true },
])('restores a legacy Director conversation at startup (Slack: $slack, running: $running)', async ({ slack, running }) => {
  const directory = getGlobalConfigDir();
  const { proposals: _proposals, approvals: _approvals, ...record } = directorConversationRecord();
  const interruptedId = randomUUID();
  const nextId = randomUUID();
  record.directorMessages = [{ operationId: nextId, text: 'waiting', speaker: record.counterpart }];
  if (running) {
    record.running = { operationId: interruptedId, kind: 'message', owner: { pid: 123, identity: { startTime: 'old' } } };
  }
  const records = join(directory, 'conversations');
  await mkdir(records, { recursive: true });
  await writeFile(join(records, `${record.id}.json`), JSON.stringify({ ...record, schemaVersion: 1, pending: null, approval: null }));
  if (slack) {
    await writeFile(join(directory, 'config.yaml'), 'director:\n  slack:\n    channel_id: C_DIRECTOR\n    allowed_user_ids: []\n');
  }
  const client = {
    start: vi.fn<slackClient.SlackClient['start']>().mockResolvedValue(undefined),
    postMessage: vi.fn<slackClient.SlackClient['postMessage']>().mockResolvedValue({ kind: 'delivered', parentTs: 'posted' }),
    postThreadMessage: vi.fn<slackClient.SlackClient['postThreadMessage']>().mockResolvedValue({ kind: 'delivered' }),
    updateMessage: vi.fn<slackClient.SlackClient['updateMessage']>().mockResolvedValue({ kind: 'delivered' }),
    stopAccepting: vi.fn(), close: vi.fn<slackClient.SlackClient['close']>().mockResolvedValue(undefined),
  };
  vi.spyOn(slackClient, 'createSlackClient').mockReturnValue(client);
  const store = new ConversationStateStore(directory);
  const beforeNext = vi.fn();
  const markStarted = FileEventStore.prototype.markStarted;
  vi.spyOn(FileEventStore.prototype, 'markStarted').mockImplementation(async function (this: FileEventStore, eventId, turn) {
    if (turn.operationId === nextId) {
      const history = await this.readTurns(record.id);
      beforeNext((await store.read(record.id))?.record.running, history.find(({ operationId }) => operationId === interruptedId));
    }
    return markStarted.call(this, eventId, turn);
  });
  const runner = new ControlledTurnRunner();
  const abort = new AbortController();
  const startup = vi.fn();
  const starting = startDaemon({ configDirectory: directory,
    owner: { pid: process.pid, identity: { startTime: 'legacy-director' }, version: 'test', cliPath: '/daemon.js', resident: true },
    tokens: slack ? { appToken: 'test-app', botToken: 'test-bot' } : undefined, signal: abort.signal,
    runnerFactory(bus) { runner.bus = bus; return runner; },
  }).then((daemon) => { cleanups.push(daemon.close); startup(); return daemon; });
  void starting.catch(startup);
  try {
    await vi.waitFor(() => expect(startup).toHaveBeenCalled(), { timeout: 3_000 });
  } catch (error) {
    abort.abort();
    throw error;
  }
  const daemon = await starting;
  expect(client.start).toHaveBeenCalledTimes(slack ? 1 : 0);
  const next = await runner.started(1);
  expect(next.turn).toMatchObject({ conversationId: record.id, operationId: nextId });
  expect(next.input.event.event).toMatchObject({ kind: 'human_command', command: { kind: 'message', text: 'waiting' } });
  expect(beforeNext.mock.calls).toEqual([[null, running
    ? expect.objectContaining({ operationId: interruptedId, outcome: { kind: 'interrupted' } }) : undefined]]);
  await runner.finish(next);
  await daemon.dispatcher.drain();
  const history = await new FileEventStore(directory).readTurns(record.id);
  expect(history).toHaveLength(running ? 2 : 1);
  expect(history).toContainEqual(expect.objectContaining({ operationId: nextId, outcome: expect.objectContaining({ kind: 'completed' }) }));
});

it('delivers all notifications from a director turn as a single batch after its result', async () => {
  const deliver = vi.fn(async (_batch: readonly { id: string; message: string }[]) => {});
  vi.spyOn(slackPorts, 'createDaemonSlackPorts').mockResolvedValueOnce({ listening: false, directorNotificationsEnabled: true, notifications: { deliver },
    delivery: { async deliver() { return { kind: 'delivered' }; } }, stopAccepting() {}, async close() {} });
  const f = await fixture();
  accepted(await f.dispatcher.accept(input('notify', conversationId({ kind: 'daemon' }))));
  const call = await f.runner.started(1);
  for (const message of ['one', 'two']) await f.dispatcher.request(call.turn, { kind: 'notify_director', notificationId: randomUUID(), message }, call.signal);
  expect(deliver).not.toHaveBeenCalled();
  await f.runner.finish(call);
  await f.conversations.close();
  expect(deliver).toHaveBeenCalledOnce();
  expect(deliver.mock.calls[0]?.[0]).toEqual(expect.arrayContaining([expect.objectContaining({ message: 'one' }), expect.objectContaining({ message: 'two' })]));
});

it.skipIf(process.platform === 'win32').each(['before publication', 'during directory sync'] as const)(
  'delivers a Director notification once when the batch deadline expires %s', async (phase) => {
    const deliver = vi.fn(async (_batch: readonly { id: string; message: string }[]) => {});
    vi.spyOn(slackPorts, 'createDaemonSlackPorts').mockResolvedValueOnce({
      listening: false, directorNotificationsEnabled: true, notifications: { deliver },
      delivery: { async deliver() { return { kind: 'delivered' }; } }, stopAccepting() {}, async close() {},
    });
    const f = await fixture();
    const director = conversationId({ kind: 'daemon' });
    accepted(await f.dispatcher.accept(input('notify-with-deadline', director)));
    const call = await f.runner.started(1);
    const notificationId = randomUUID();
    const message = 'The first PR merged.';
    expect(await f.dispatcher.request(call.turn, { kind: 'notify_director', notificationId, message }, call.signal))
      .toMatchObject({ kind: 'notification_saved', notificationId, saved: true });

    const directory = join(f.directory, 'director-notification-recovery');
    const batchPath = join(directory, `batch-${createHash('sha256').update(call.turn.operationId).digest('hex')}.json`);
    const lockStates: string[] = [];
    deliver.mockImplementation(async () => {
      try {
        await files.access(`${batchPath}.lock`);
        lockStates.push('held');
      } catch (error) {
        if (!daemonPrivateFiles.hasCode(error, 'ENOENT')) throw error;
        lockStates.push('released');
      }
    });
    const release = deferred<void>();
    const reached = vi.fn();
    const prepare = daemonPrivateFiles.preparePrivateFileWrite;
    const writeSignals: AbortSignal[] = [];
    vi.spyOn(daemonPrivateFiles, 'preparePrivateFileWrite').mockImplementation((...args) => {
      const [path, content] = args;
      const write = prepare(...args);
      if (path !== batchPath || (JSON.parse(content) as { stage: string }).stage !== 'sending') return write;
      return async (signal) => {
        writeSignals.push(signal);
        if (phase === 'before publication' && writeSignals.length === 1) {
          reached();
          await release.promise;
        }
        await write(signal);
      };
    });
    const open = files.open;
    vi.spyOn(files, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (phase === 'during directory sync' && args[0] === directory && args[1] === 'r'
        && writeSignals.length === 1 && reached.mock.calls.length === 0) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          reached();
          await release.promise;
          await sync();
        };
      }
      return handle;
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const retry = f.runner.finish(call);
    try {
      await vi.waitFor(() => expect(reached).toHaveBeenCalledOnce());
      if (phase === 'before publication') await expect(readFile(batchPath)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(JSON.parse(await readFile(batchPath, 'utf8'))).toMatchObject({ stage: 'sending' });
      expect(writeSignals[0]?.aborted).toBe(false);
      expect(deliver).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(DAEMON_SAVE_TIMEOUT_MS + 1);
      expect(writeSignals[0]?.reason).toHaveProperty('name', 'TimeoutError');
    } finally {
      vi.useRealTimers();
      release.resolve();
      await retry;
      if (!f.runner.committed.includes(call.turn)) await stopWithUnsettledTurn(f);
    }
    expect(f.runner.committed).toEqual([call.turn]);
    expect(deliver).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ id: notificationId, message, turnOperationId: call.turn.operationId }),
    ], expect.any(Function));
    expect(lockStates).toEqual(['released']);
    expect(writeSignals).toHaveLength(phase === 'before publication' ? 2 : 1);
    expect(JSON.parse(await readFile(batchPath, 'utf8'))).toMatchObject({ stage: 'returned' });
    const history = [];
    for await (const notice of f.conversations.notifications.iterateHistory()) {
      if (notice.turnOperationId === call.turn.operationId) history.push(notice);
    }
    expect(history).toEqual([expect.objectContaining({ id: notificationId, message })]);
    expect(await new FileEventStore(f.directory).readTurns(director)).toEqual([
      expect.objectContaining({ operationId: call.turn.operationId, pending: false, outcome: expect.objectContaining({ kind: 'completed' }) }),
    ]);
  }, 10_000,
);

it('preserves another conversation final result while a slow attachment fills its delivery slots', async () => {
  const f = await fixture(); const stalled = deferred<void>();
  const slow = await f.input.open({ conversationId: f.id, assignment: { kind: 'repository', repositoryDirectory: f.repository },
    speaker: { namespace: 'local', id: 'operator' }, binding: { port: 'tui', key: 'slow', counterpart: { namespace: 'local', id: 'operator' } } },
    { async deliver() { await stalled.promise; return { kind: 'delivered' }; } });
  slow.read.cancel();
  const directorId = conversationId({ kind: 'daemon' }); const outputs: PortOutput[] = [];
  const fast = await f.input.open({ conversationId: directorId, assignment: { kind: 'daemon' }, speaker: { namespace: 'local', id: 'operator' },
    binding: { port: 'tui', key: 'fast', counterpart: { namespace: 'local', id: 'operator' } } },
    { async deliver(_id, output) { outputs.push(output); return { kind: 'delivered' }; } }); fast.read.cancel();
  try {
    const operationId = randomUUID();
    for (let index = 0; index < 40; index++) f.conversations.send(f.id, { kind: 'progress', operationId, message: 'progress' },
      { revision: 0, stateSequence: index + 1, operationId });
    const event = { ...input('other-conversation', directorId), operationId, acceptedSequence: 1, lane: 'human' as const };
    await f.conversations.apply({ conversationId: directorId, operationId, generation: 1, event,
      outcome: { kind: 'completed', result: { kind: 'reply', message: 'final reply' } } });
    expect(outputs).toContainEqual({ kind: 'result', operationId, result: { kind: 'reply', message: 'final reply' } });
  } finally { stalled.resolve(); await f.conversations.close(); }
});

it.each([
  { kind: 'reply' as const, message: 'completed before restart' },
  { kind: 'error' as const, code: 'operation_failed', message: 'failed before restart' },
  { kind: 'error' as const, code: 'interrupted', message: 'interrupted before restart' },
])('reuses a saved legacy director result before retiring running: $kind', async (savedResult) => {
  const operationId = randomUUID();
  const directorConversationId = conversationId({ kind: 'daemon' });
  const priorNotice = savedResult.kind === 'error' && savedResult.code === 'operation_failed'
    ? { id: `result-${operationId}`, message: 'Previously delivered result' } : undefined;
  const f = await fixture(async (directory, repository) => {
    const record = conversationRecord(repository);
    record.lastSpeaker = { namespace: 'agent', id: 'director' };
    record.running = { operationId, kind: 'message', directorConversationId,
      owner: { pid: 123, identity: { startTime: 'old' } } };
    await mkdir(join(directory, 'conversations'), { recursive: true });
    await writeFile(join(directory, 'conversations', `${record.id}.json`), JSON.stringify(record));
    await mkdir(join(directory, 'director-message-results'), { recursive: true });
    await writeFile(join(directory, 'director-message-results', `${operationId}.json`), JSON.stringify({
      operationId, conversationId: record.id, directorConversationId, result: savedResult,
    }));
    if (priorNotice !== undefined) await new DaemonNotifications(directory).save(priorNotice, new AbortController().signal);
  });
  const delivery = await f.runner.started(1);
  expect(delivery.turn.conversationId).toBe(directorConversationId);
  const status = savedResult.kind === 'reply' ? 'completed' : savedResult.code === 'interrupted' ? 'interrupted' : 'failed';
  expect(delivery.input.event.event).toEqual({ kind: 'manager_result', managerId: f.id, operationId, outcome: status });
  if (priorNotice !== undefined) {
    expect(await f.dispatcher.request(delivery.turn, { kind: 'notify_director', notificationId: randomUUID(),
      message: priorNotice.message }, delivery.signal)).toEqual({ kind: 'notification_saved', notificationId: priorNotice.id, saved: false });
    expect(await f.dispatcher.request(delivery.turn, { kind: 'notify_director', notificationId: randomUUID(),
      message: 'Another summary of the same result' }, delivery.signal)).toMatchObject({ kind: 'error', code: 'forbidden' });
  }
  await f.runner.finish(delivery, { kind: 'completed', result: { kind: 'notice', message: '' } });
  await f.dispatcher.drain();
  expect((await f.conversations.store.read(f.id))?.record.running).toBeNull();
  const names = await readdir(join(f.directory, 'daemon-events'));
  const records = await Promise.all(names.filter((name) => name.endsWith('.json')).map(async (name) =>
    JSON.parse(await readFile(join(f.directory, 'daemon-events', name), 'utf8')) as unknown));
  expect(records).toContainEqual(expect.objectContaining({ state: 'settled', result: expect.objectContaining({
    operationId, outcome: { kind: 'completed', result: savedResult },
  }) }));
  await restoreLegacyConversations(f.conversations, new FileEventStore(f.directory));
  const notices = []; for await (const notice of f.conversations.notifications.iterate()) notices.push(notice);
  expect(notices).toEqual(priorNotice === undefined ? [] : [priorNotice]);
  expect(f.runner.calls).toHaveLength(1);
});

it('seeds manager inquiries without publishing, delivers saved goal questions to director and publishes later changes', async () => {
  const f = await fixture();
  const question = { id: randomUUID(), body: 'existing', status: 'pending', recipient: 'human' };
  const history = { ...question, id: randomUUID(), status: 'answered',
    answer: { text: 'Earlier answer', answeredBy: 'human', source: 'tui', answeredAt: new Date().toISOString() } };
  const goal = { ...goalRecord(), questions: [question, history] };
  const goalPath = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(goalPath, '..'), { recursive: true });
  await writeFile(goalPath, JSON.stringify(goal));
  const inquiryDirectory = join(f.directory, 'projects', projectKey(f.repository), 'inquiries');
  await mkdir(inquiryDirectory, { recursive: true });
  const standalone = { ...question, id: randomUUID() };
  await writeFile(join(inquiryDirectory, `${standalone.id}.json`), JSON.stringify(standalone));
  const publish = vi.fn(async (_notice: InquiryNotice) => {});
  const source = createWatchSource(f.conversations, publish, (error) => { throw error; });
  await source.inquiries();
  await source.inquiries();
  const directorId = conversationId({ kind: 'daemon' });
  expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conversationId: directorId,
    question: expect.objectContaining({ id: question.id }) }));
  publish.mockClear();
  const next = { ...question, id: randomUUID(), body: 'new' };
  await writeFile(goalPath, JSON.stringify({ ...goal, questions: [question, history, next] }));
  await source.inquiries();
  expect(publish).toHaveBeenCalledTimes(2);
  expect(publish.mock.calls.map(([notice]) => notice.conversationId).sort()).toEqual([f.id, directorId].sort());
  for (const [notice] of publish.mock.calls) expect(notice.question.id).toBe(next.id);
  publish.mockClear();
  await source.inquiries();
  expect(publish).not.toHaveBeenCalled();
  await createWatchSource(f.conversations, publish, (error) => { throw error; }).inquiries();
  expect(publish).toHaveBeenCalledTimes(2);
  for (const [notice] of publish.mock.calls) expect(notice.conversationId).toBe(directorId);
});

it('observes tasks and goals above 256 KiB without excluding runs, PRs or inquiries', async () => {
  const f = await fixture();
  const timestamp = '2026-11-03T00:00:00Z';
  const question = { id: randomUUID(), body: 'pending', status: 'pending', recipient: 'human' };
  const goal = { ...goalRecord(), status: 'awaiting_merge', questions: [question], createdAt: timestamp,
    pullRequest: { number: 42, url: 'https://github.com/example/project/pull/42' },
    completion: { goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'Ready', instructions: [],
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } },
    workLog: Array.from({ length: 3 }, () => ({ id: randomUUID(), kind: 'patrol', summary: 'x'.repeat(100_000), recordedAt: timestamp })),
  };
  const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, JSON.stringify(goal));
  await writeFile(join(f.repository, '.takt', 'tasks.yaml'), JSON.stringify({ tasks: [{
    name: 'running', content: 'x'.repeat(300_000), status: 'running', goal_id: goal.id, run_slug: 'run',
    created_at: timestamp, started_at: timestamp, completed_at: null,
  }] }));
  const errors = vi.fn();
  const source = createWatchSource(f.conversations, async () => {}, errors);
  expect(await source.runs()).toMatchObject([{ task: { goalId: goal.id } }]);
  expect(await source.pullRequests()).toMatchObject([{ goalId: goal.id }]);
  await source.inquiries();
  expect(errors).not.toHaveBeenCalled();
});

it('continues monitoring later repositories after an unreadable tasks file', async () => {
  const f = await fixture(); const other = join(f.directory, 'z-other');
  await mkdir(join(other, '.takt'), { recursive: true });
  await registerProject({ globalConfigDirectory: f.directory, projectDirectory: other, command: 'manager', managerUsed: true });
  const timestamp = '2026-11-03T00:00:00Z';
  const goal = { ...goalRecord(), createdAt: timestamp };
  const path = join(other, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, JSON.stringify(goal));
  await writeFile(join(f.repository, '.takt', 'tasks.yaml'), 'tasks: [broken');
  const tasks = ['running', 'pending'].map((status) => ({ name: status, status, goal_id: goal.id,
    ...(status === 'running' ? { run_slug: 'run' } : {}), created_at: timestamp, started_at: null, completed_at: null }));
  await writeFile(join(other, '.takt', 'tasks.yaml'), JSON.stringify({ tasks }));
  const errors = vi.fn(); const source = createWatchSource(f.conversations, async () => {}, errors);
  expect(await source.runs()).toMatchObject([{ task: { repositoryDirectory: other } }]);
  expect(await source.launches()).toMatchObject([{ repositoryDirectory: other }]);
  expect(errors).toHaveBeenCalledTimes(2);
});

it('excludes awaiting-merge goals from patrol and resolves project, global and default intervals', async () => {
  const f = await fixture();
  const source = createWatchSource(f.conversations, async () => {}, (error) => { throw error; });
  const active = goalRecord();
  const awaiting = { ...active, id: randomUUID(), status: 'awaiting_merge' as const,
    completion: { goalBranch: active.branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'Ready', instructions: [],
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } },
    pullRequest: { number: 1, url: 'https://github.com/test/repo/pull/1' } };
  const paused = { ...active, id: randomUUID(), executionStatus: 'paused', pullRequest: awaiting.pullRequest };
  const aborted = { ...paused, id: randomUUID(), executionStatus: 'aborted' };
  const completed = { ...awaiting, id: randomUUID(), status: 'completed', completion: { ...awaiting.completion, targetSha: 'b'.repeat(40) } };
  const goals = [active, awaiting, paused, aborted, completed];
  for (const goal of goals) {
    const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
    await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, JSON.stringify(goal));
  }
  expect(await source.patrols()).toEqual([{ conversationId: f.id, repositoryDirectory: f.repository,
    intervalSeconds: 1800 }]);
  expect(await source.patrolGoalIds(f.repository)).toEqual([active.id]);
  const prTargets = await source.pullRequests();
  expect(prTargets).toHaveLength(4);
  expect(prTargets).toEqual(expect.arrayContaining([
    expect.objectContaining({ goalId: awaiting.id, awaitingMerge: true, paused: false, goalFinished: false }),
    expect.objectContaining({ goalId: paused.id, awaitingMerge: false, paused: true, goalFinished: false }),
    expect.objectContaining({ goalId: aborted.id, goalFinished: true }),
    expect.objectContaining({ goalId: completed.id, goalFinished: true }),
  ]));
  await writeFile(join(f.repository, '.takt', 'goals', active.id, 'goal.json'), JSON.stringify({ ...active, executionStatus: 'paused' }));
  expect(await source.patrolGoalIds(f.repository)).toEqual([]);
  await writeFile(join(f.directory, 'config.yaml'), 'manager:\n  patrol_interval: 900\n');
  expect((await source.patrols())[0]!.intervalSeconds).toBe(900);
  await writeFile(join(f.repository, '.takt', 'config.yaml'), 'manager:\n  patrol_interval: 60\n');
  expect((await source.patrols())[0]!.intervalSeconds).toBe(60);
});

it('delivers one patrol result to the connected TUI without displaying inspection work records again', async () => {
  const f = await fixture();
  vi.spyOn(workspaceRegistry, 'findWorkspaceForRepository').mockResolvedValue(undefined);
  const goal = goalRecord();
  const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(goal));
  const message = '見回り: ゴール 1 件、異常なし';
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>(async () => {
    await writeFile(path, JSON.stringify({ ...goal, workLog: [{ id: randomUUID(), recordedAt: new Date().toISOString(),
      kind: 'patrol', summary: 'Detailed inspection of run records' }] }));
    return { message, summary: null, sessionId: 'patrol-session', assignment: undefined };
  });
  const service = createConversationTurnService(f.directory, { async resolve() {
    return { provider: 'mock', model: null, language: 'ja', contextKey: 'patrol', executor: { execute } };
  }, async close() {} });
  await f.dispatcher.accept({ ...input('patrol-result', f.id, 'other'), event: {
    kind: 'patrol', repositoryDirectory: f.repository, goalIds: [goal.id] } });
  const turn = await f.runner.started(1);
  const outcome = await service.execute(turn.input, { signal: turn.signal, progress() {},
    request: (request) => f.dispatcher.request(turn.turn, request, turn.signal) });
  await f.runner.finish(turn, outcome);
  await f.conversations.close();
  expect(f.outputs.filter((output) => output.kind === 'result')).toEqual([
    { kind: 'result', operationId: turn.turn.operationId, result: { kind: 'reply', message } },
  ]);
  const snapshot = await f.conversations.snapshot(f.id, { toolHistory: false });
  const messages: string[] = [];
  for await (const item of snapshot.items) if (item.kind === 'display_event') messages.push(item.event.message);
  snapshot.complete();
  expect(messages).toEqual([]);
  expect(await readdir(join(f.directory, 'director-notifications')).catch(() => [])).toEqual([]);
});

it('interrupts a patrol for TUI input without delivering partial patrol output', async () => {
  const f = await fixture();
  accepted(await f.dispatcher.accept({ ...input('patrol-interrupted', f.id, 'other'), source: 'daemon', event: {
    kind: 'patrol', repositoryDirectory: f.repository, goalIds: [randomUUID()] } }));
  const patrol = await f.runner.started(1);
  await f.runner.progress(patrol, 'partial inspection');
  const submission = await f.input.submit({ attachmentId: f.opened.attachmentId, requestId: 'human-during-patrol',
    speaker: { namespace: 'local', id: 'operator' }, command: { kind: 'message', text: 'human message' } });
  expect(submission.kind).toBe('accepted');
  expect(patrol.signal.aborted).toBe(true);
  expect(f.runner.calls).toHaveLength(1);
  await f.runner.progress(patrol, 'late inspection');
  await f.runner.finish(patrol, { kind: 'completed', result: { kind: 'reply', message: 'partial patrol result' } });
  const human = await f.runner.started(2);
  expect(human.input.event.event).toMatchObject({ kind: 'human_command', command: { kind: 'message', text: 'human message' } });
  await f.runner.finish(human, { kind: 'completed', result: { kind: 'reply', message: 'human reply' } });
  await f.conversations.close();
  expect(f.outputs.filter((output) => output.kind === 'progress')).toEqual([]);
  expect(f.outputs.filter((output) => output.kind === 'result')).toEqual([
    { kind: 'result', operationId: patrol.turn.operationId, result: { kind: 'error', code: 'interrupted', message: expect.any(String) } },
    { kind: 'result', operationId: human.turn.operationId, result: { kind: 'reply', message: 'human reply' } },
  ]);
  expect(f.dispatcher.hasPendingEvents).toBe(false);
  expect(f.runner.calls).toHaveLength(2);
});

it('marks work records from a patrol tool call even when the model omits kind', async () => {
  const f = await fixture();
  const goal = goalRecord();
  const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, JSON.stringify(goal));
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { createTaktMcpServer } = await import('../features/mcp/server.js');
  let patrol = true;
  const server = createTaktMcpServer({}, { allowedProjectRoot: f.repository,
    conversationTurn: () => ({ operationId: randomUUID(), directorMessage: false, patrol }) });
  const client = new Client({ name: 'patrol-record-test', version: 'test' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b); await client.connect(a);
    for (const summary of ['Inspection details', 'Real progress']) {
      const result = await client.callTool({ name: 'takt_record_goal_work_log', arguments: { cwd: f.repository, goalId: goal.id, summary } });
      expect(result.isError).not.toBe(true);
      patrol = false;
    }
    const saved = JSON.parse(await readFile(path, 'utf8')) as Goal;
    expect(saved.workLog.map((entry) => entry.kind)).toEqual(['patrol', undefined]);
  } finally { await client.close(); await server.close(); }
});

it('delivers a saved PR publication failure through inbox admission to the manager', async () => {
  const goal = goalRecord();
  const f = await fixture();
  const path = join(f.repository, '.takt', 'goals', goal.id, 'goal.json');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify({ ...goal, pullRequestFailure: { error: 'old failure' } }));
  const failure = { kind: 'pr_failed' as const, goalId: goal.id, expectedSha: 'a'.repeat(40), reason: 'push failed' };
  saveManagerEvent(f.repository, failure);
  const files = new DaemonPersistedFiles(f.directory);
  expect(await files.readGoal(f.repository, goal.id)).toEqual(goal);
  const inbox = await files.inboxDirectory(f.repository);
  const names = await readdir(inbox);
  expect(names).toHaveLength(1);
  const target = { targetId: f.repository, generation: 'inbox', conversationId: f.id, kind: 'inbox' as const, directory: inbox };
  await receiveInboxChange({ path: join(inbox, names[0]!), target, generation: 'failure', value: null, removed: false },
    files, f.conversations, f.dispatcher);
  const turn = await f.runner.started(1);
  expect(turn.input.event.event).toEqual({ kind: 'goal_pr_failed', repositoryDirectory: f.repository,
    goalId: goal.id, expectedSha: failure.expectedSha, reason: failure.reason });
  expect(await readdir(inbox)).toEqual([]);
  await f.runner.finish(turn);
});


it.each(['verified', 'no-ci', 'skip-ci', 'empty-ci', 'offline', 'missing-account', 'missing-account-new-run', 'stale-head', 'closed', 'disabled', 'superseded', 'retry-storage', 'no-slack', 'configured-offline', 'post-in-flight', 'same-head-new-run', 'retry', 'retry-closed'] as const)(
  'routes the saved preparation result to Director independently of the manager turn (%s)', async (condition) => {
    let manualOwner: PreparedGoalPrNotices | undefined;
    let automaticChecksEnabled = false;
    const automaticChecks: Promise<void>[] = [];
    const check = PreparedGoalPrNotices.prototype.check;
    // 手動で操作するキューへの定期チェックを止め、再起動時の自動処理は実際に通す。
    vi.spyOn(PreparedGoalPrNotices.prototype, 'check').mockImplementation(function (this: PreparedGoalPrNotices, ...args: Parameters<PreparedGoalPrNotices['check']>) {
      if (this === manualOwner) return check.apply(this, args);
      if (!automaticChecksEnabled) return Promise.resolve();
      const checking = check.apply(this, args);
      automaticChecks.push(checking);
      return checking;
    });
    const restartFixture = async () => {
      automaticChecksEnabled = true;
      try { return await fixture(); }
      finally {
        automaticChecksEnabled = false;
        await Promise.all(automaticChecks.splice(0));
      }
    };
    vi.spyOn(FileDaemonWatchSource.prototype, 'pullRequests').mockResolvedValue([]);
    vi.spyOn(autoRun, 'ensureManagerRun').mockResolvedValue(undefined);
    const ordinary = vi.fn<DirectorNotificationDelivery['deliver']>().mockResolvedValue(undefined);
    const post = vi.fn<(message: string) => Promise<{ kind: 'delivered' } | { kind: 'unavailable'; reason: string }>>().mockResolvedValue({ kind: 'delivered' });
    const sender = { channelId: 'C-DIRECTOR', deliver: post };
    vi.spyOn(slackPorts, 'createDaemonSlackPorts').mockResolvedValue({ listening: false, directorNotificationsEnabled: true, notifications: { deliver: ordinary },
      delivery: { async deliver() { return { kind: 'delivered' }; } }, stopAccepting() {}, async close() {},
      preparedNoticeSender: sender });
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const errors = vi.fn();
    const posting = deferred<void>();
    const posted = deferred<{ kind: 'delivered' }>();
    if (condition === 'post-in-flight') post.mockImplementationOnce(async () => {
      posting.resolve();
      return posted.promise;
    });
    const signal = new AbortController().signal;
    const base = goalRecord();
    const preparedHead = 'c'.repeat(40);
    const result = { success: true, interrupted: false, workflowResult: 'completed' as const,
      mergeOutcome: 'prepared' as const, preparedPrHeadSha: preparedHead };
    const pullRequest = { number: 313, url: 'https://github.com/example/repository/pull/313' };
    const goal: Goal = { ...base, status: 'awaiting_merge', objective: 'Ship the configuration change', pullRequest, completion: {
      goalBranch: base.branch, goalSha: condition === 'verified' ? 'a'.repeat(40) : preparedHead, targetBranch: base.integrationBranch, summary: 'Update the timeout',
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false }, instructions: [],
    } };
    const observed = { kind: 'observed' as const, state: condition === 'closed' ? 'CLOSED' as const : 'OPEN' as const,
      head: condition === 'stale-head' ? 'e'.repeat(40) : preparedHead, branch: goal.branch, baseBranch: goal.integrationBranch,
      status: { number: pullRequest.number, headSha: preparedHead,
        merged: false, mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED',
        ci: { finished: false, passed: false, checks: [{ kind: 'CheckRun' as const, name: 'build', url: null, passed: false, finished: false }] } } };
    if (condition === 'no-ci' || condition === 'skip-ci' || condition === 'empty-ci') {
      observed.status.mergeStateStatus = 'CLEAN';
      observed.status.ci = { finished: false, passed: false, checks: [],
        ...{ none: condition === 'no-ci', skipped: condition === 'skip-ci' } };
    }
    const observation = vi.spyOn(prStatusModule, 'fetchPreparedPrObservation').mockResolvedValue(observed);
    const finishObservation = deferred<typeof observed>();
    const observationEntered = deferred<void>();
    if (condition === 'offline') observation.mockRejectedValue(new Error('GitHub unavailable'));
    if (condition === 'missing-account' || condition === 'missing-account-new-run') {
      observation.mockRejectedValue(new GithubAccountUnavailableError('account-missing'));
    }
    if (condition === 'superseded') observation.mockImplementation(async () => {
      observationEntered.resolve();
      return finishObservation.promise;
    });
    const retrying = condition === 'retry' || condition === 'retry-closed' || condition === 'configured-offline';
    if (condition === 'retry' || condition === 'retry-closed') post.mockResolvedValueOnce({ kind: 'unavailable', reason: 'Slack offline' });
    const initialPosts = condition === 'configured-offline' || condition === 'no-slack' ? 0 : 1;
    const f = await fixture(async (directory) => {
      if (condition !== 'no-slack') await writeFile(join(directory, 'config.yaml'),
        'director:\n  slack:\n    channel_id: C-DIRECTOR\n    allowed_user_ids: [U-OPERATOR]\n'
        + (condition === 'skip-ci' ? 'merge:\n  ci: skip\n' : ''));
    });
    const directory = join(f.repository, '.takt', 'goals', goal.id);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'goal.json'), JSON.stringify(goal));
    const taskName = 'prepare-313';
    const runSlug = 'prepare-313-run';
    const taskFile = join(f.repository, '.takt', 'tasks.yaml');
    const task = {
      name: taskName, run_slug: runSlug, goal_id: goal.id, branch: goal.branch, base_branch: goal.integrationBranch,
      merge_task: true, merge_until: 'prepare', pr_url: pullRequest.url, pr_number: pullRequest.number, completion: result,
      content: 'Prepare PR #313', source: 'pr_review', worktree: true, worktree_path: join(f.repository, 'clone'),
      merge_method: 'squash', merge_head_repository_url: 'git@github.com:example/repository.git',
      merge_head_repository_push_urls: ['git@github.com:example/repository.git'], merge_initial_head_sha: condition === 'verified' ? 'b'.repeat(40) : preparedHead,
      merge_threat_check_max_diff_bytes: 1000, merge_clone_prepared: true,
      status: 'completed', created_at: '2026-11-30T00:00:00Z', started_at: '2026-11-30T00:00:01Z', completed_at: '2026-11-30T00:00:10Z',
    };
    await writeFile(taskFile, JSON.stringify({ tasks: [task] }));
    if (condition === 'disabled') {
      await writeFile(join(f.repository, '.takt', 'config.yaml'), 'manager:\n  notifications:\n    awaiting_merge: false\n');
    }
    const files = new DaemonPersistedFiles(f.directory);
    const inbox = await files.inboxDirectory(f.repository);
    const target = { targetId: f.repository, generation: 'inbox', conversationId: f.id, kind: 'inbox' as const, directory: inbox };
    const directorAssignment = { kind: 'daemon' as const };
    const director = conversationId(directorAssignment);
    const output: PortOutput[] = [];
    const opened = await f.input.open({ conversationId: director, assignment: directorAssignment, speaker: { namespace: 'local', id: 'operator' },
      binding: { port: 'tui', key: 'director-notice', counterpart: { namespace: 'local', id: 'operator' } } },
    { async deliver(_id, value) { output.push(value); return { kind: 'delivered' }; } });
    opened.read.cancel();

    const prepared = new PreparedGoalPrNotices(files, f.conversations, errors, () => now);
    manualOwner = prepared;
    let checking: Promise<void> | undefined;
    cleanups.push(async () => {
      finishObservation.resolve(observed);
      posted.resolve({ kind: 'delivered' });
      await Promise.allSettled([checking]);
      await prepared.close();
    });
    const enqueue = async (daemon = f, notices = prepared, name = taskName, run = runSlug) => {
      saveManagerEvent(f.repository, { kind: 'completion', goalId: goal.id, taskName: name, runSlug: run, result });
      const path = join(inbox, (await readdir(inbox))[0]!);
      await receiveInboxChange({ target, path, removed: false, generation: 'task-completed', value: {} }, files, daemon.conversations, daemon.dispatcher,
        signal, { notices, wake() {} });
      expect(await readdir(inbox)).toEqual([]);
    };
    await enqueue();
    await enqueue();
    expect(observation).not.toHaveBeenCalled();
    if (condition === 'retry-storage') {
      await writeFile(taskFile, '{bad');
      await prepared.check(sender, signal);
      expect(errors).toHaveBeenCalledOnce();
      expect(await prepared.hasUnprocessedNotice()).toBe(false);
      expect(observation).not.toHaveBeenCalled();
      await writeFile(taskFile, JSON.stringify({ tasks: [task] }));
      await prepared.check(sender, signal);
      expect(errors).toHaveBeenCalledOnce();
      expect(post).not.toHaveBeenCalled();
      expect(observation).not.toHaveBeenCalled();
      now += 5_000;
      expect(await prepared.hasUnprocessedNotice()).toBe(true);
      errors.mockClear();
    }
    checking = prepared.check(condition === 'configured-offline' ? undefined : sender, signal);
    void checking.catch(() => {});
    if (condition === 'superseded') {
      await observationEntered.promise;
      await writeFile(taskFile, JSON.stringify({ tasks: [task, { ...task, name: 'prepare-again', run_slug: 'new-run',
        created_at: '2026-11-30T00:01:00Z', started_at: '2026-11-30T00:01:01Z', completed_at: '2026-11-30T00:01:02Z' }] }));
      finishObservation.resolve(observed);
    }
    if (condition === 'post-in-flight') {
      await posting.promise;
      await enqueue();
      await f.conversations.notification(director, { id: 'ordinary-while-posting', message: 'Ordinary Director notice',
        conversationId: director }, signal);
      await vi.waitFor(() => expect(ordinary).toHaveBeenCalledExactlyOnceWith([
        { id: 'ordinary-while-posting', message: 'Ordinary Director notice' },
      ]));
      posted.resolve({ kind: 'delivered' });
    }
    await checking;
    if (condition === 'missing-account' || condition === 'missing-account-new-run') {
      expect(errors).toHaveBeenCalledWith(expect.any(GithubAccountUnavailableError));
      const notices = [];
      for await (const notice of new DaemonNotifications(f.directory).iterate()) {
        if (notice.id.startsWith('github-account-')) notices.push(notice);
      }
      expect(notices).toHaveLength(1);
      const notice = notices[0]!;
      expect(notice.conversationId).toBe(director);
      expect(notice.message).toContain('account-missing'); expect(notice.message).toContain('gh auth login');
      if (condition === 'missing-account-new-run') {
        const newTask = { ...task, name: 'prepare-again', run_slug: 'new-run', created_at: '2026-11-30T00:01:00Z' };
        await writeFile(taskFile, JSON.stringify({ tasks: [task, newTask] }));
        await enqueue(f, prepared, newTask.name, newTask.run_slug);
        await prepared.check(sender, signal);

        const repeatedNotices: Array<{ id: string; message: string }> = [];
        for await (const saved of new DaemonNotifications(f.directory).iterate()) {
          if (saved.id.startsWith('github-account-')) repeatedNotices.push(saved);
        }
        expect(repeatedNotices).toHaveLength(2);
        expect(new Set(repeatedNotices.map((saved) => saved.id)).size).toBe(2);
        expect(repeatedNotices.map((saved) => saved.message)).toEqual([notice.message, notice.message]);
        expect(observation).toHaveBeenCalledTimes(2);
        expect(errors).toHaveBeenCalledTimes(2);
        await vi.waitFor(() => {
          const deliveredIds = output.flatMap((value) => value.kind === 'notice' && value.id.startsWith('github-account-')
            ? [value.id] : []);
          expect(new Set(deliveredIds)).toEqual(new Set(repeatedNotices.map((saved) => saved.id)));
        });
      } else {
        await vi.waitFor(() => expect(output).toContainEqual(expect.objectContaining({ kind: 'notice', id: notice.id, message: notice.message })));
      }
      expect(post).not.toHaveBeenCalled();
      return;
    }
    expect(errors).not.toHaveBeenCalled();
    expect(await prepared.hasUnprocessedNotice()).toBe(false);

    const notices = [];
    for await (const notice of new DaemonNotifications(f.directory).iterate()) {
      if (notice.conversationId === director && notice.id.startsWith('prepared-pr-')) notices.push(notice);
    }
    if (condition !== 'verified' && condition !== 'no-ci' && condition !== 'skip-ci' && condition !== 'empty-ci' && condition !== 'offline' && condition !== 'no-slack' && condition !== 'post-in-flight' && condition !== 'retry-storage' && condition !== 'same-head-new-run' && !retrying) {
      expect(notices).toEqual([]);
      expect(post).not.toHaveBeenCalled();
      expect(ordinary.mock.calls.flatMap(([batch]) => batch)).toEqual([]);
      return;
    }
    expect(notices).toHaveLength(1);
    const notice = notices[0]!;
    expect(notice.message).toContain('PR #313');
    expect(notice.message).toContain(preparedHead);
    expect(notice.message).toContain(pullRequest.url);
    if (condition === 'no-ci') {
      expect(notice.message).toMatch(/no CI|CI not applicable/i);
      expect(notice.message).not.toMatch(/CI.*passed|CI.*unconfirmed|checks are pending/i);
    } else if (condition === 'skip-ci') {
      expect(notice.message).toMatch(/CI: waiting explicitly skipped/i);
    } else if (condition === 'empty-ci') {
      expect(notice.message).not.toMatch(/no CI|CI not applicable/i);
      expect(notice.message).toMatch(/CI.*no checks could be confirmed/i);
    } else expect(notice.message).toContain(condition === 'offline' ? 'could not be verified' : 'checks are pending');
    expect(notice.message).not.toMatch(/ready for merge|Caccia/iu);
    await vi.waitFor(() => {
      if (condition !== 'post-in-flight') expect(ordinary.mock.calls.flatMap(([batch]) => batch)).toEqual([]);
      expect(output.filter((value) => value.kind === 'notice' && value.id === notice.id))
        .toEqual([{ kind: 'notice', id: notice.id, message: notice.message, directorNotice: { author: 'system' } }]);
    });
    expect(post.mock.calls).toEqual(initialPosts === 1 ? [[notice.message]] : []);
    expect(observation).toHaveBeenCalledOnce();
    expect(observation.mock.calls[0]?.[2]).toMatchObject({ ci: condition === 'skip-ci' ? 'skip' : 'auto' });
    if (!retrying) {
      await enqueue();
      await prepared.check(sender, signal);
      expect(post).toHaveBeenCalledTimes(initialPosts);
      expect(await readdir(join(f.directory, 'director-prepared-pr', 'pending'))).toEqual([]);
      if (condition === 'same-head-new-run') {
        observation.mockResolvedValue({ ...observed, state: 'CLOSED', status: undefined });
        await f.close();
        const restarted = await restartFixture();
        const afterRestart = new PreparedGoalPrNotices(files, restarted.conversations, errors, () => now);
        manualOwner = afterRestart;
        await enqueue(restarted, afterRestart);
        await afterRestart.check(sender, signal);
        expect(post).toHaveBeenCalledOnce();

        observation.mockResolvedValue(observed);
        const newTask = { ...task, name: 'prepare-after-reopening', run_slug: 'reopened-run', created_at: '2026-11-30T00:01:00Z' };
        await writeFile(taskFile, JSON.stringify({ tasks: [task, newTask] }));
        await enqueue(restarted, afterRestart, newTask.name, newTask.run_slug);
        await afterRestart.check(sender, signal);
        await enqueue(restarted, afterRestart, newTask.name, newTask.run_slug);
        await afterRestart.check(sender, signal);
        expect(post).toHaveBeenCalledTimes(2);
        const preparedIds = [];
        for await (const item of restarted.conversations.notifications.iterate()) {
          if (item.id.startsWith('prepared-pr-')) preparedIds.push(item.id);
        }
        expect(preparedIds).toHaveLength(2);
        expect(new Set(preparedIds).size).toBe(2);
      }
      return;
    }

    // Startup uses the persisted queue and respects the backoff written by the previous daemon.
    await prepared.check(sender, signal);
    expect(post).toHaveBeenCalledTimes(initialPosts);
    if (condition === 'retry-closed') observation.mockResolvedValue({ ...observed, state: 'CLOSED', status: undefined });
    await f.close();
    now += 5_000;
    const restarted = await restartFixture();
    await vi.waitFor(() => {
      expect(observation).toHaveBeenCalledTimes(2);
      expect(post).toHaveBeenCalledTimes(initialPosts + (condition === 'retry-closed' ? 0 : 1));
    });
    const afterRestart = new PreparedGoalPrNotices(files, restarted.conversations, errors, () => now);
    manualOwner = afterRestart;
    await vi.waitFor(async () => expect(await readdir(join(f.directory, 'director-prepared-pr', 'pending'))).toEqual([]));
    await enqueue(restarted, afterRestart);
    await afterRestart.check(sender, signal);
    expect(post).toHaveBeenCalledTimes(initialPosts + (condition === 'retry-closed' ? 0 : 1));
    expect(await restarted.conversations.notifications.read(notice.id)).toMatchObject({ message: notice.message });
    const snapshotGoals = async () => {
      const reopened = await restarted.input.open({ conversationId: director, assignment: directorAssignment,
        speaker: { namespace: 'local', id: 'operator' }, binding: { port: 'tui', key: 'late-director', counterpart: { namespace: 'local', id: 'operator' } } },
        { async deliver() { return { kind: 'delivered' }; } });
      const entries = [];
      for await (const item of reopened.read.items) if (item.kind === 'director_goal') entries.push(item);
      reopened.read.complete();
      restarted.input.detach(reopened.attachmentId);
      expect(entries).toHaveLength(1);
      return entries[0]?.preparedPr;
    };
    const currentPreparation = { ...pullRequest, head: preparedHead };
    expect(await snapshotGoals()).toEqual(condition === 'retry-closed' ? undefined : currentPreparation);
    if (condition === 'retry-closed') {
      observation.mockResolvedValue(observed);
      const newTask = { ...task, name: 'prepare-again', run_slug: 'new-run', created_at: '2026-11-30T00:01:00Z' };
      await writeFile(taskFile, JSON.stringify({ tasks: [task, newTask] }));
      await enqueue(restarted, afterRestart, newTask.name, newTask.run_slug);
      await afterRestart.check(sender, signal);
      expect(post).toHaveBeenCalledTimes(2);
      expect(await snapshotGoals()).toEqual(currentPreparation);
      await enqueue(restarted, afterRestart, newTask.name, newTask.run_slug);
      await afterRestart.check(sender, signal);
      expect(post).toHaveBeenCalledTimes(2);
    }
    expect(errors).not.toHaveBeenCalled();
  });
