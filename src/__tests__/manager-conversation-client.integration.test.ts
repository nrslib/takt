import * as proposalVerification from '../features/manager/proposalFormalVerification.js';
import * as directorManagers from '../features/director/managers.js';
import { makeGoalRequest } from '../features/manager/goalProposalRequest.js';
import { connectConversationIpc } from '../features/daemon/conversationReadiness.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import * as daemonFiles from '../infra/daemon/privateFile.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import * as imageFiles from 'node:fs/promises';
import * as net from 'node:net';
import { createElement } from 'react';
import { cleanup, render } from 'ink-testing-library';
import { createSessionImageAttachmentStore } from '../features/interactive/imageAttachments.js';
import { readClipboardImage } from '../features/interactive/clipboardImage.js';
import { ManagerView } from '../features/manager/ManagerView.js';
import { ManagerImageAttachments } from '../features/manager/imageAttachments.js';
import { DirectorView } from '../features/director/DirectorView.js';
import { createDirectorTurnExecutor } from '../features/director/turnExecutor.js';
import { MAX_CONVERSATION_TEXT_BYTES } from '../shared/types/conversation-activity.js';
import { PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME } from '../shared/types/provider.js';
import * as selectionDialog from '../features/manager/ManagerSelectionDialog.js';
import * as transcriptView from '../features/tui/TranscriptEntryView.js';
import * as toolActivityView from '../features/tui/ToolActivityView.js';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConversationIpcClient } from '../features/manager/conversationIpcClient.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { EventRecordWriteSchema } from '../infra/daemon/eventRecord.js';
import type { AcceptedEvent } from '../core/daemon/events.js';
import { webOperationEventId } from '../core/daemon/webOperation.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import type { TurnResult } from '../core/daemon/messages.js';
import { ConversationTransferReceiver } from '../features/manager/conversationTransferReceiver.js';
import * as frames from '../features/daemon/conversationFrames.js';
import * as goalService from '../infra/goals/service.js';
import type { ConversationDelivery, SnapshotItem, SnapshotRead } from '../features/manager/conversationPort.js';
import { invalidateResolvedConfigCache } from '../infra/config/resolveConfigValue.js';
import * as privateFiles from '../shared/utils/private-file.js';
import { answerInquiry, createInquiry } from '../infra/goals/inquiry.js';
import { createConversationIpcServer } from '../features/daemon/conversationIpcServer.js';
import { dispatchSlackEvent } from '../features/daemon/slackPorts.js';
import { conversationDaemon } from './helpers/conversation-daemon.js';
import { createTuiConversationPort } from '../features/manager/tuiConversationPort.js';
import { createSlackConversationPort, SLACK_GOAL_VERIFY_QUINT } from '../features/manager/slackConversationPort.js';
import { createDirectorSlackConversationPort } from '../features/director/slackConversationPort.js';
import type { SlackClient } from '../infra/slack/client.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { removeDaemonOwner, writeDaemonOwner } from '../infra/daemon/owner.js';
import { writeLegacyConversation, conversationRecord } from './helpers/conversation-fixtures.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ConversationImageStore } from '../infra/conversations/imageAttachments.js';
import type { PendingSummary } from '../infra/conversations/schema.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { askTaktGoalQuestion } from '../features/mcp/goalQuestionOperations.js';
import { GoalStore } from '../infra/goals/store.js';
import { StandaloneInquiryStore } from '../infra/goals/standalone-inquiries.js';
import type { ManagerAssignment } from '../features/manager/startupResolution.js';
import type { Goal } from '../infra/goals/schema.js';
import { formatGoalNotification } from '../infra/goals/notifications.js';
import type { ManagerTurnInput } from '../features/manager/turnExecutor.js';
import { getLabel } from '../shared/i18n/index.js';
import { createManagerTurnExecutor } from '../features/manager/turnExecutor.js';
import { makeProvider } from './test-helpers.js';
import type { ProviderAgent } from '../infra/providers/types.js';
import { deferred, humanTurnText } from './helpers/daemon-turn.js';
import { whileDaemonSaveLockIsHeld } from './helpers/daemon-save-contention.js';
import { measureWidth } from '../shared/utils/grapheme.js';
import { stripAnsi } from '../shared/utils/text.js';
import { createWorkspace, removeWorkspaceRepository } from '../infra/config/global/workspaceRegistry.js';
import { abortEpic, addEpicMember, completeEpic, createEpic, getEpic, recordEpicVerificationResult,
  startEpicVerification, updateEpicDefinition } from '../infra/epics/index.js';
import { removeManagerRepository } from '../features/manager/workspaceOperations.js';
import { EpicStore } from '../infra/epics/store.js';
import { applyEpicVerificationResult, beginEpicVerification, finishEpic } from '../infra/epics/state.js';
import { completedEpicGoal, epicDefinition, epicRecord, verificationResultFor, verificationRunId, verificationStartedAt } from './helpers/epic-fixtures.js';

const doubles = vi.hoisted(() => ({ assignment: vi.fn(), resolve: vi.fn(), ensure: vi.fn(), plan: vi.fn() }));
const historyReads = vi.hoisted(() => [] as Array<{ path: string; bytes: number }>);
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, open: async (...args: Parameters<typeof fs.open>) => {
    const file = await fs.open(...args);
    const path = String(args[0]);
    const eventHistory = basename(dirname(path)) === 'daemon-events' && path.endsWith('.json');
    if (!path.endsWith('.jsonl') && !eventHistory) return file;
    return new Proxy(file, { get(target, property) {
      const value: unknown = Reflect.get(target, property);
      if ((property === 'read' || property === 'readFile') && typeof value === 'function') return async (...input: unknown[]) => {
        const result: unknown = await Reflect.apply(value, target, input);
        const bytes = Buffer.isBuffer(result) ? result.length : typeof result === 'string' ? Buffer.byteLength(result)
          : (result as { bytesRead: number }).bytesRead;
        historyReads.push({ path, bytes });
        return result;
      };
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  } };
});
vi.mock('../features/interactive/clipboardImage.js', () => ({ readClipboardImage: vi.fn() }));
vi.mock('node:net', async (original) => ({ ...await original<typeof import('node:net')>() }));
vi.mock('../features/daemon/lifecycle.js', () => ({ ensureDaemon: doubles.ensure }));
vi.mock('../infra/daemon/owner.js', async (original) => ({ ...await original<typeof import('../infra/daemon/owner.js')>(), isDaemonOwnerRunning: () => true }));
vi.mock('../features/manager/assignment.js', async (original) => ({ ...await original<typeof import('../features/manager/assignment.js')>(),
  resolveCurrentManagerAssignment: doubles.assignment, resolveAssignedProjectRoot: async (path: string) => path }));
vi.mock('../infra/task/repositoryDirectory.js', async (original) => ({ ...await original<typeof import('../infra/task/repositoryDirectory.js')>(),
  resolveGitRepositoryDirectory: async (path: string) => path }));
vi.mock('../infra/task/runner.js', () => ({ TaskRunner: class { listTaskStateItems() { return []; } } }));
vi.mock('../features/manager/conversationPlan.js', () => ({ createManagerConversationPlan: doubles.plan }));
vi.mock('../features/tui/TranscriptEntryView.js', async (original) => {
  const actual = await original<typeof import('../features/tui/TranscriptEntryView.js')>();
  return { ...actual, TranscriptView: vi.fn((props: Parameters<typeof actual.TranscriptView>[0]) =>
    createElement(actual.TranscriptView, props)) };
});
vi.mock('../features/tui/ToolActivityView.js', async (original) => {
  const actual = await original<typeof import('../features/tui/ToolActivityView.js')>();
  return { ...actual, ToolActivityView: vi.fn((props: Parameters<typeof actual.ToolActivityView>[0]) =>
    createElement(actual.ToolActivityView, props)) };
});

let directory: string;
let repository: string;
let assignment: ManagerAssignment;
let server: Awaited<ReturnType<typeof createConversationIpcServer>>;
let fixture: Awaited<ReturnType<typeof conversationDaemon>>;
let service: Awaited<ReturnType<typeof conversationDaemon>>['input'];
let client: ConversationIpcClient;
const owner = { pid: process.pid, identity: { startTime: 'client-integration-owner' }, version: 'test', cliPath: '/test/cli.js' };
// 再接続待ち（500ms）と再読込を挟む待機があるため、既定の 1 秒では負荷時に足りない。
function waitFor<T>(callback: () => T | Promise<T>): Promise<T> { return vi.waitFor(callback, { timeout: 5_000 }); }
const execute = vi.fn(async (input: ManagerTurnInput) => ({ message: 'finished', summary: null, sessionId: 'session', assignment: input.assignment }));
function saveGoal(goal: Goal, goalRepository = repository) {
  const path = join(goalRepository, '.takt', 'goals', goal.id);
  mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'goal.json'), JSON.stringify(goal));
}
beforeEach(async () => {
  vi.clearAllMocks();
  historyReads.length = 0;
  doubles.ensure.mockReset().mockImplementation(async () => {
    const socket = await connectConversationIpc(directory, owner);
    if (socket === undefined) throw new Error('Daemon IPC readiness failed');
    return socket;
  });
  vi.stubEnv('COLUMNS', '100'); vi.stubEnv('LINES', '24');
  doubles.plan.mockReturnValue({ ctx: { providerType: 'mock' } });
  directory = getGlobalConfigDir(); repository = join(directory, 'repository'); mkdirSync(repository, { recursive: true });
  assignment = { kind: 'repository', repositoryDirectory: repository, repositoryDirectories: [repository] };
  doubles.assignment.mockResolvedValue(assignment);
  const selected = await createTuiConversationPort(directory, { deliver: async () => ({ kind: 'delivered' }) }).resolve(assignment);
  const record = conversationRecord(repository); record.bindings = [selected.binding];
  writeLegacyConversation(directory, record);
  doubles.resolve.mockResolvedValue({ provider: 'mock', model: null, language: 'en', contextKey: 'test', executor: { execute } });
  fixture = await conversationDaemon(directory, { resolve: doubles.resolve, close: async () => {} });
  service = fixture.input;
  await writeDaemonOwner(directory, owner);
  server = await createConversationIpcServer(directory, owner, service);
  client = new ConversationIpcClient(assignment, { provider: 'mock', model: 'chosen-model' });
});
afterEach(async () => { cleanup(); client.close(); await fixture.close(); await server.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
async function complete() { await vi.waitFor(() => expect(client.getSnapshot().readStatus).toBe('complete'), { timeout: 10_000 }); }

function savedAdmissions() {
  const eventDirectory = join(directory, 'daemon-events');
  return readdirSync(eventDirectory).filter((file) => file.endsWith('.json'))
    .map((file) => EventRecordWriteSchema.parse(JSON.parse(readFileSync(join(eventDirectory, file), 'utf8')) as unknown))
    .map(({ event }) => event);
}

it.each([0, 6_000])('opens the original connection after a new conversation waits %i ms for its lock', async (holdMs) => {
  const id = conversationId(assignment);
  const path = join(directory, 'conversations', `${id}.json`);
  rmSync(path);
  await whileDaemonSaveLockIsHeld(`${path}.lock`, holdMs, () => client.connect());
  await complete();
  expect(client.getSnapshot()).toMatchObject({ connection: 'connected', state: { conversationId: id } });
  expect((await fixture.store.read(id))?.record.id).toBe(id);
});

it.each([
  { entry: 'Manager TUI', refresh: false }, { entry: 'Manager TUI', refresh: true },
  { entry: 'Director Web', refresh: false }, { entry: 'Director Web', refresh: true },
])('returns the original $entry admission after a 10 s event lock wait (refresh=$refresh)', async ({ entry, refresh }) => {
  const webOperation = entry === 'Director Web' ? { id: randomUUID(), fingerprint: 'a'.repeat(64) } : undefined;
  if (webOperation !== undefined) {
    client.close();
    client = new ConversationIpcClient({ kind: 'daemon' }, undefined, { reconnect: false, async connectDaemon() {
      const socket = await connectConversationIpc(directory, owner, 'director');
      if (socket === undefined) throw new Error('Director IPC readiness failed');
      return socket;
    } });
  }
  await client.connect(); await complete();
  const onAccepted = vi.fn();
  const eventDirectory = join(directory, 'daemon-events');
  const { result: [accepted] } = await whileDaemonSaveLockIsHeld(join(eventDirectory, '.lock'), 10_000, async () => {
    const submission = client.submit({ kind: 'message', text: 'Wait for the original admission' }, onAccepted, webOperation);
    return Promise.all([submission, refresh ? client.refresh() : undefined]);
  });
  await complete();
  await vi.waitFor(() => expect(client.snapshotInProgress).toBe(false));
  expect(accepted).toMatchObject({ kind: 'accepted', operationId: expect.any(String) });
  if (accepted.kind !== 'accepted') throw new Error('Missing admission');
  expect(onAccepted).toHaveBeenCalledExactlyOnceWith(accepted.operationId, accepted.acceptedSequence);
  const saved = savedAdmissions().filter((event) => event.operationId === accepted.operationId);
  expect(saved).toHaveLength(1);
  if (webOperation !== undefined) expect(saved[0]!.eventId).toBe(webOperationEventId(webOperation.id));
});

it.each((['open', 'image submission'] as const).flatMap((operation) => [
  { operation, firstHoldMs: 4_000, eventHoldMs: 0 },
  { operation, firstHoldMs: 0, eventHoldMs: 4_000 },
  { operation, firstHoldMs: 4_000, eventHoldMs: 4_000 },
]))('waits for $operation when locks hold $firstHoldMs and $eventHoldMs ms in sequence', async ({ operation, firstHoldMs, eventHoldMs }) => {
  const id = conversationId(assignment);
  const eventLockPath = join(directory, 'daemon-events', '.lock');
  const statePath = join(directory, 'conversations', `${id}.json`);
  let firstLockPath: string;
  let request: () => Promise<unknown>;
  if (operation === 'open') {
    rmSync(statePath);
    firstLockPath = `${statePath}.lock`;
    request = () => client.connect();
  } else {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const temporary = createSessionImageAttachmentStore(repository);
    await client.connect(); await complete();
    const source = await temporary.saveImage(png, 'image/png');
    const prepared = await client.prepareImage(source.tempPath).finally(() => temporary.cleanup());
    firstLockPath = join(new ConversationImageStore(repository, id).directory, '.lock');
    request = () => client.submit({ kind: 'message', text: 'Inspect ' + prepared.placeholder, imageAttachmentIds: [prepared.id] });
  }

  const lock = new FileAsyncLock();
  const options = { signal: new AbortController().signal, timeoutMs: 5_000 };
  const releaseFirst = await lock.acquire(firstLockPath, options);
  const releaseEvent = await lock.acquire(eventLockPath, options);
  const firstEntered = deferred<void>();
  const eventEntered = deferred<void>();
  const acquire = FileAsyncLock.prototype.acquire;
  const entered = vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(function (this: FileAsyncLock, path, options) {
    if (path === firstLockPath) firstEntered.resolve();
    if (path === eventLockPath) eventEntered.resolve();
    return acquire.call(this, path, options);
  });
  let firstReleased = false;
  let eventReleased = false;
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const response = request();
    const responseBeforeLock = response.then(() => { throw new Error('Request finished before reaching the expected lock'); });
    await Promise.race([firstEntered.promise, responseBeforeLock]);
    await vi.advanceTimersByTimeAsync(firstHoldMs);
    expect(entered.mock.calls.some(([path]) => path === eventLockPath)).toBe(false);
    await releaseFirst();
    firstReleased = true;
    await Promise.race([eventEntered.promise, responseBeforeLock]);
    if (operation === 'open') expect((await fixture.store.read(id))?.record.id).toBe(id);
    else expect(savedAdmissions()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(eventHoldMs);
    await releaseEvent();
    eventReleased = true;
    if (operation === 'open') await response;
    else {
      const accepted = await response;
      expect(accepted).toMatchObject({ kind: 'accepted', operationId: expect.any(String) });
      expect(savedAdmissions()).toHaveLength(1);
    }
  } finally {
    vi.useRealTimers();
    entered.mockRestore();
    if (!eventReleased) await releaseEvent();
    if (!firstReleased) await releaseFirst();
  }
});

it('receives the saving failure if all three admission trials time out', async () => {
  await client.connect(); await complete();
  const { result, times } = await whileDaemonSaveLockIsHeld(join(directory, 'daemon-events', '.lock'), 94_001,
    () => client.submit({ kind: 'message', text: 'No admission reaches disk' }));
  expect(times).toEqual([0, 31_000, 64_000]);
  expect(result).toMatchObject({ kind: 'error', code: 'storage_error' });
  expect(client.getSnapshot().connection).toBe('connected');
  expect(savedAdmissions()).toHaveLength(0);
});

function useToolProvider(call: ProviderAgent['call']): void {
  const executor = createManagerTurnExecutor(repository, {
    ctx: { providerType: 'mock', lang: 'en', model: undefined, provider: makeProvider({ setup: () => ({ call }) }) },
    strategy: { systemPrompt: 'manager' },
  });
  doubles.resolve.mockResolvedValue({ provider: 'mock', model: null, language: 'en', contextKey: 'tool-history', executor });
}

it.each((['Manager', 'Director'] as const).flatMap((view) => [
  { view, scenario: 'long text', text: 'a'.repeat(MAX_CONVERSATION_TEXT_BYTES) + 'b', expected: 'a'.repeat(MAX_CONVERSATION_TEXT_BYTES) + 'b', redacted: false },
  ...[16378, 16383].flatMap((prefix) => [' ', 'x'].map((separator) => ({
    view, scenario: `token boundary ${prefix}, separator=${JSON.stringify(separator)}`,
    text: 'a'.repeat(prefix) + separator + 'sk-abcdefghijk\n末尾',
    expected: 'a'.repeat(prefix) + separator + (separator === ' ' ? '[REDACTED]' : 'sk-abcdefghijk') + '\n末尾',
    redacted: separator === ' ',
  }))),
]))('delivers complete progress over IPC to $view with $scenario and suppresses the final-output draft', async ({ view, text, expected, redacted }) => {
  const draft = '非表示'.repeat(6000);
  const finish = deferred<void>();
  const call = vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text } });
    options.onStream!({ type: 'tool_use', data: { id: 'read', tool: 'Read', input: {} } });
    await finish.promise;
    options.onStream!({ type: 'text', data: { text: draft } });
    options.onStream!({ type: 'tool_use', data: { id: 'final', tool: 'StructuredOutput', input: {} } });
    return toolReply('確定C');
  });
  const ctx = { providerType: 'mock' as const, lang: 'en' as const, model: undefined,
    provider: makeProvider({ setup: () => ({ call }), nativeStructuredOutputToolName: PROVIDER_NATIVE_STRUCTURED_OUTPUT_TOOL_NAME }) };
  const executor = view === 'Director'
    ? createDirectorTurnExecutor({ cwd: directory, ctx, systemPrompt: 'director' }, { type: 'http', url: 'http://127.0.0.1:12345/' })
    : createManagerTurnExecutor(repository, { ctx, strategy: { systemPrompt: 'manager' } });
  doubles.resolve.mockResolvedValue({ provider: 'mock', model: null, language: 'en', contextKey: 'long-text', executor });
  if (view === 'Director') {
    client.close();
    client = new ConversationIpcClient({ kind: 'daemon' }, { provider: 'mock' });
  }
  const outputs = vi.fn();
  client.onOutput(outputs);
  await client.connect(); await complete();
  const app = view === 'Director'
    ? render(createElement(DirectorView, { client, startedAt: Date.now(), lang: 'en', onExit() {} }))
    : await snapshotView();
  const author = view === 'Director' ? 'Director｜' : '';
  const chunks = () => outputs.mock.calls.flatMap(([output]) => output.kind === 'turn_text' ? [output.message as string] : []);
  try {
    expect(await client.submit({ kind: 'message', text: 'Show complete progress' })).toMatchObject({ kind: 'accepted' });
    await waitFor(() => expect(chunks().join('')).toBe(expected));
    expect(chunks().length).toBeGreaterThan(1);
    for (const chunk of chunks()) expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(MAX_CONVERSATION_TEXT_BYTES);
    if (redacted) expect(chunks().filter((chunk) => chunk.includes('[REDACTED]'))).toHaveLength(1);
    await waitFor(() => {
      const entries = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
      const progressText = entries.filter((entry) => entry.role === 'thinking')
        .map((entry) => view === 'Director' ? entry.content.slice(author.length) : entry.content).join('');
      expect(progressText).toBe(expected);
      const frame = stripAnsi(app.lastFrame()!).replace(/\s/gu, '');
      const start = frame.indexOf(`◇${author}`);
      expect(start).toBeGreaterThanOrEqual(0);
      const progress = frame.slice(start).split(`◇${author}`).slice(1).join('');
      expect(progress.startsWith(expected.replace(/\s/gu, ''))).toBe(true);
    });
    await waitFor(() => expect(outputs.mock.calls.some(([output]) => output.kind === 'activity' && output.activity.kind === 'tool')).toBe(true));
    const delivered = outputs.mock.calls.map(([output]) => output);
    const toolIndex = delivered.findIndex((output) => output.kind === 'activity' && output.activity.kind === 'tool');
    for (const [index, output] of delivered.entries()) if (output.kind === 'turn_text') expect(index).toBeLessThan(toolIndex);
    finish.resolve(); await fixture.settled();
    await waitFor(() => {
      const frame = stripAnsi(app.lastFrame()!).replace(/\s/gu, '');
      expect(frame).toContain(`●${author}確定C`);
      expect(frame.match(/確定C/gu)).toHaveLength(1);
      expect(frame).not.toContain('非表示');
    });
    expect(chunks().join('')).toBe(expected);
    expect(outputs.mock.calls.filter(([output]) => output.kind === 'result')).toHaveLength(1);
  } finally { finish.resolve(); await fixture.settled(); }
});

it.each(['Manager', 'Director'] as const)('routes Esc during Quint verification in %s based on the displayed proposal', async (view) => {
  const release = deferred<void>();
  const verify = vi.spyOn(proposalVerification, 'verifyQuintProposal').mockImplementation(async (_proposal, { signal }) => {
    signal.addEventListener('abort', () => release.resolve(), { once: true });
    await release.promise;
    signal.throwIfAborted();
    return { kind: 'reported', message: 'Quint finished' };
  });
  if (view === 'Director') {
    client.close();
    const managerId = conversationId({ kind: 'repository', repositoryDirectory: repository });
    let proposalCount = 0;
    vi.spyOn(directorManagers, 'resolveDirectorManager').mockResolvedValue(assignment);
    doubles.resolve.mockResolvedValue({ provider: 'mock', model: null, language: 'en', contextKey: 'director', executor: {
      execute: async () => ({ message: 'Proposal ready', summary: {
        objective: 'Export CSV ' + ++proposalCount, acceptanceCriteria: ['Export a row'], constraints: [], outOfScope: [],
        repositoryDirectory: repository, managerId,
      }, proposalAction: { kind: 'create' }, sessionId: 'director', assignment: undefined }),
    } });
    client = new ConversationIpcClient({ kind: 'daemon' }, { provider: 'mock' });
  }
  await client.connect(); await complete();
  if (view === 'Director') {
    for (let index = 0; index < 2; index++) {
      expect(await client.submit(makeGoalRequest('en'))).toMatchObject({ kind: 'accepted' });
      await fixture.settled();
    }
    await waitFor(() => expect(client.getSnapshot().state?.proposals).toHaveLength(2));
  }
  const app = view === 'Director'
    ? render(createElement(DirectorView, { client, startedAt: Date.now(), lang: 'en', onExit() {} }))
    : await snapshotView();
  const { proposals: pendingProposals, conversationId: currentId } = client.getSnapshot().state!;
  const [pending, other] = pendingProposals;
  const verifyAction = getLabel('manager.verifyProposalQuintAction', 'en');
  const interruptHint = getLabel('manager.verifyProposalInterruptHint', 'en');
  const listHint = getLabel('director.proposals.listHint', 'en');
  const openList = async () => {
    app.stdin.write('\x10');
    await waitFor(() => expect(app.lastFrame()).toContain(listHint));
  };
  try {
    if (view === 'Director') {
      expect(other?.revision).toBe(pending!.revision);
      await openList();
      expect(await client.submit({ kind: 'verify_summary_quint', conversationId: currentId,
        proposalId: pending!.proposalId, revision: pending!.revision })).toMatchObject({ kind: 'accepted' });
    } else {
      await waitFor(() => expect(app.lastFrame()).toContain(verifyAction));
      app.stdin.write('\x1b[A');
      app.stdin.write('\x1b[A');
      app.stdin.write('\r');
    }
    await waitFor(() => expect(verify).toHaveBeenCalledOnce());
    await waitFor(() => expect(client.getSnapshot().state?.running?.kind).toBe('verify_summary_quint'));
    const { signal } = verify.mock.calls[0]![1];
    await client.refresh(); await complete();
    expect(client.getSnapshot().state?.running?.kind).toBe('verify_summary_quint');

    if (view === 'Director') {
      app.stdin.write('\x1b[27u');
      await waitFor(() => expect(app.lastFrame()).not.toContain(listHint));
      expect(signal.aborted).toBe(false);

      await openList();
      app.stdin.write('\x1b[B');
      app.stdin.write('\r');
      await waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.proposals.readOnlyHint', 'en')));
      expect(app.lastFrame()).toContain(other!.proposalId);
      expect(app.lastFrame()).not.toContain(interruptHint);
      app.stdin.write('\x1b[27u');
      await waitFor(() => expect(app.lastFrame()).toContain(listHint));
      expect(signal.aborted).toBe(false);

      expect(client.getSnapshot().state?.running?.verification).toEqual({ proposalId: pending!.proposalId, revision: pending!.revision });
      app.stdin.write('\x1b[A');
      app.stdin.write('\r');
    }
    await waitFor(() => expect(app.lastFrame()).toContain(view === 'Director' ? interruptHint : getLabel('tui.ui.thinking', 'en')));
    app.stdin.write('\x1b[27u');
    await waitFor(() => expect(signal.aborted).toBe(true));
    await fixture.settled();
    await waitFor(() => {
      expect(client.getSnapshot().state).toMatchObject({ proposals: pendingProposals, running: null, interrupted: true });
      expect(app.lastFrame()).toContain(verifyAction);
    });
    expect((await fixture.store.read(currentId))?.state.proposals).toEqual(pendingProposals);
  } finally { release.resolve(); await fixture.settled(); }
});

it('restores the completed Quint proposal and approves its new revision on the same screen after IPC reconnect', async () => {
  const finish = deferred<void>();
  const reconnect = deferred<void>();
  const opening = deferred<void>();
  const verified = { quint: 'module export { action init = true }', quintTrace: 'approved trace' };
  const verify = vi.spyOn(proposalVerification, 'verifyQuintProposal').mockImplementation(async () => {
    await finish.promise;
    return { kind: 'passed', message: 'Quint finished while offline', verified };
  });
  const registration = vi.spyOn(goalService, 'registerReservedGoal').mockImplementation(async ({ id, specifications }) => {
    const goal = { ...goalRecord(), id, specifications };
    saveGoal(goal);
    return goal;
  });
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  const submissions = vi.spyOn(client, 'submit');
  const { conversationId: id, proposals: [pending] } = client.getSnapshot().state!;
  const verifyLabel = getLabel('manager.verifyProposalQuintAction', 'en');
  try {
    await waitFor(() => expect(app.lastFrame()).toContain(verifyLabel));
    app.stdin.write('\x1b[A');
    app.stdin.write('\x1b[A');
    app.stdin.write('\r');
    await waitFor(() => expect(submissions).toHaveBeenCalledOnce());
    const accepted = await submissions.mock.results[0]!.value;
    if (accepted.kind !== 'accepted') throw new Error('Expected Quint verification acceptance');
    await waitFor(() => expect(client.getSnapshot().state?.running).toMatchObject({
      operationId: accepted.operationId, kind: 'verify_summary_quint',
    }));

    connections[0]!.socket.destroy();
    await waitFor(() => {
      expect(connections).toHaveLength(2);
      expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete',
        state: { running: { operationId: accepted.operationId }, proposals: [pending] } });
      expect(app.lastFrame()).toContain(getLabel('tui.ui.thinking', 'en'));
    });
    expect(app.lastFrame()).not.toContain(verifyLabel);
    app.stdin.write('\x1b[A');
    app.stdin.write('\x1b[A');
    app.stdin.write('\r');

    const open = service.open.bind(service);
    vi.spyOn(service, 'open').mockImplementation(async (...args) => {
      opening.resolve(); await reconnect.promise; return open(...args);
    });
    connections[1]!.socket.destroy();
    await opening.promise;
    finish.resolve(); await fixture.settled();
    expect(client.getSnapshot().connection).not.toBe('connected');
    expect(submissions).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledOnce();
    expect(registration).not.toHaveBeenCalled();
    const revision = pending!.revision + 1;
    expect((await fixture.store.read(id))?.record).toMatchObject({
      running: null, proposals: [{ revision, summary: { specifications: verified } }],
    });

    reconnect.resolve();
    await waitFor(() => {
      expect(client.getSnapshot().items).toContainEqual(expect.objectContaining({
        kind: 'turn_result', operationId: accepted.operationId,
        result: { kind: 'reply', message: expect.stringContaining('Quint finished while offline') },
      }));
      expect(app.lastFrame()).toContain(verifyLabel);
    });
    confirmApprovalWithoutIssue(app);
    await waitFor(() => expect(submissions).toHaveBeenCalledTimes(2));
    expect(submissions.mock.calls[1]?.[0]).toEqual({ kind: 'approve_summary', createIssue: false, proposalId: pending!.proposalId, conversationId: id, revision });
    expect(await submissions.mock.results[1]?.value).toMatchObject({ kind: 'accepted' });
    await fixture.settled();
    expect(registration).toHaveBeenCalledOnce();
    expect(registration.mock.calls[0]?.[0].specifications).toEqual(verified);
    expect((await fixture.store.read(id))?.record.approvals[0]).toMatchObject({ revision, state: 'registered' });
  } finally { finish.resolve(); reconnect.resolve(); await fixture.settled(); }
});

it('can approve a workspace proposal on the same Manager screen after reconnecting from a repository verification', async () => {
  const finish = deferred<void>();
  const verify = vi.spyOn(proposalVerification, 'verifyQuintProposal').mockImplementation(async () => {
    await finish.promise;
    return { kind: 'reported', message: 'Repository verification finished offline' };
  });
  const register = vi.spyOn(goalService, 'registerReservedGoal').mockImplementation(async ({ id }) => {
    const goal = { ...goalRecord(), id };
    saveGoal(goal);
    return goal;
  });
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  const submissions = vi.spyOn(client, 'submit');
  const label = getLabel('manager.verifyProposalQuintAction', 'en');
  try {
    await waitFor(() => expect(app.lastFrame()).toContain(label));
    app.stdin.write('\x1b[A');
    app.stdin.write('\x1b[A');
    app.stdin.write('\r');
    await waitFor(() => expect(verify).toHaveBeenCalledOnce());
    const accepted = await submissions.mock.results[0]!.value;
    if (accepted.kind !== 'accepted') throw new Error('Expected repository verification acceptance');

    const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'Promoted workspace', repositoryDirectories: [repository] });
    assignment = { kind: 'workspace', workspaceId: workspace.id, name: workspace.name, repositoryDirectories: workspace.repositoryDirectories };
    const selected = await createTuiConversationPort(directory, { deliver: async () => ({ kind: 'delivered' }) }).resolve(assignment);
    const record = conversationRecord(repository);
    const pending = { ...record.proposals[0]!, summary: { ...record.proposals[0]!.summary, objective: 'Export from the workspace' } };
    writeLegacyConversation(directory, { ...record, id: selected.conversationId, assignment: selected.assignment,
      bindings: [selected.binding], proposals: [pending] });
    doubles.assignment.mockResolvedValue(assignment);

    connections[0]!.socket.destroy();
    await waitFor(() => expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete',
      state: { conversationId: selected.conversationId, running: null, proposals: [pending] } }));
    expect(client.getSnapshot().items).not.toContainEqual(expect.objectContaining({ operationId: accepted.operationId }));
    await waitFor(() => expect(app.lastFrame()).toContain(label));
    confirmApprovalWithoutIssue(app);
    await waitFor(() => expect(submissions).toHaveBeenCalledTimes(2));
    expect(submissions.mock.calls[1]?.[0]).toEqual({ kind: 'approve_summary', createIssue: false, proposalId: pending.proposalId, conversationId: selected.conversationId, revision: pending.revision });
    await waitFor(() => expect(register).toHaveBeenCalledOnce());
  } finally { finish.resolve(); await fixture.settled(); }
});

function disconnectBeforeNextAcceptance(): Promise<string> {
  const disconnected = deferred<string>();
  const write = frames.writeConversationFrame;
  const writeFrame = vi.spyOn(frames, 'writeConversationFrame').mockImplementation(async (socket, value) => {
    const frame = value as { type: string; result?: { kind: string; operationId: string } };
    if (frame.type === 'response' && frame.result?.kind === 'accepted') {
      writeFrame.mockRestore();
      socket.destroy();
      disconnected.resolve(frame.result.operationId);
      return;
    }
    return write(socket, value);
  });
  return disconnected.promise;
}

it('blocks a duplicate Quint check after reconnecting without its acceptance response and allows a retry after failure', async () => {
  const finish = deferred<void>();
  const verify = vi.spyOn(proposalVerification, 'verifyQuintProposal')
    .mockResolvedValue({ kind: 'reported', message: 'Quint retry finished' })
    .mockImplementationOnce(async () => {
      await finish.promise;
      return { kind: 'reported', message: 'Quint did not pass' };
    });
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  const submissions = vi.spyOn(client, 'submit');
  const disconnected = disconnectBeforeNextAcceptance();
  const { conversationId: id, proposals: [pending] } = client.getSnapshot().state!;
  const verifyLabel = getLabel('manager.verifyProposalQuintAction', 'en');
  const chooseQuint = (): void => {
    app.stdin.write('\x1b[A');
    app.stdin.write('\x1b[A');
    app.stdin.write('\r');
  };
  try {
    await waitFor(() => expect(app.lastFrame()).toContain(verifyLabel));
    chooseQuint();
    const operationId = await disconnected;
    await expect(submissions.mock.results[0]?.value).rejects.toThrow();
    await waitFor(() => {
      expect(connections).toHaveLength(2);
      expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete',
        state: { proposals: [pending], running: { operationId, kind: 'verify_summary_quint' } } });
      expect(app.lastFrame()).toContain(getLabel('tui.ui.thinking', 'en'));
    });
    expect.soft(app.lastFrame()).not.toContain(verifyLabel);
    chooseQuint();
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(submissions).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledOnce();

    finish.resolve(); await fixture.settled();
    await waitFor(() => {
      expect(client.getSnapshot().state).toMatchObject({ proposals: [pending], running: null });
      expect(app.lastFrame()).toContain(verifyLabel);
    });
    chooseQuint();
    await waitFor(() => expect(submissions).toHaveBeenCalledTimes(2));
    expect(submissions.mock.calls[1]?.[0]).toEqual({ kind: 'verify_summary_quint', proposalId: pending!.proposalId, conversationId: id, revision: pending!.revision });
    expect(await submissions.mock.results[1]?.value).toMatchObject({ kind: 'accepted' });
    await fixture.settled();
    expect(verify).toHaveBeenCalledTimes(2);
  } finally { finish.resolve(); await fixture.settled(); }
});

it('rejects a duplicate queued Quint check after reconnecting without its acceptance response during an ordinary turn', async () => {
  mkdirSync(join(repository, '.takt'), { recursive: true });
  writeFileSync(join(repository, '.takt', 'config.yaml'), 'assistant:\n  formal_spec: true\n');
  const finish = deferred<void>();
  execute.mockImplementationOnce(async (input) => {
    await finish.promise;
    return { message: 'Ordinary /verify finished', summary: null, sessionId: 'session', assignment: input.assignment };
  });
  const verify = vi.spyOn(proposalVerification, 'verifyQuintProposal').mockResolvedValue({ kind: 'reported', message: 'Quint did not pass' });
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const { conversationId: id, proposals: [pending] } = client.getSnapshot().state!;
  const command = { kind: 'verify_summary_quint', proposalId: pending!.proposalId, conversationId: id, revision: pending!.revision } as const;
  try {
    const ordinary = await client.submit({ kind: 'message', text: '/verify' });
    if (ordinary.kind !== 'accepted') throw new Error('Expected the ordinary verification to be accepted');
    await fixture.executing(1);
    const disconnected = disconnectBeforeNextAcceptance();
    await expect(client.submit(command)).rejects.toThrow();
    const operationId = await disconnected;

    await waitFor(() => {
      expect(connections).toHaveLength(2);
      expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete', state: {
        proposals: [pending], queuedMessageCount: 1, running: { kind: 'turn', operationId: ordinary.operationId },
      } });
    });
    await expect(client.submit(command)).rejects.toMatchObject({ cause: 'verification_pending' });
    expect(verify).not.toHaveBeenCalled();

    finish.resolve(); await fixture.settled();
    expect(verify).toHaveBeenCalledOnce();
    expect((await fixture.store.read(id))?.state.proposals).toEqual([pending]);
    const retried = await client.submit(command);
    if (retried.kind !== 'accepted') throw new Error('Expected a new Quint verification after the first completed');
    expect(retried.operationId).not.toBe(operationId);
    await fixture.settled();
    expect(verify).toHaveBeenCalledTimes(2);
  } finally { finish.resolve(); await fixture.settled(); }
});

it.each(['Manager', 'Director'] as const)('deduplicates Slack Quint delivery for %s during and after settlement', async (role) => {
  const proposal = conversationRecord(repository);
  const managerPending = proposal.proposals[0]!;
  let pending = managerPending;
  let currentId = proposal.id;
  if (role === 'Director') {
    client.close();
    const director = { kind: 'daemon' as const };
    vi.spyOn(directorManagers, 'resolveDirectorManager').mockResolvedValue(assignment);
    doubles.resolve.mockResolvedValue({ provider: 'mock', model: null, language: 'en', contextKey: 'director', executor: {
      execute: async () => ({ message: 'Proposal ready', summary: { ...managerPending.summary, repositoryDirectory: repository,
        managerId: proposal.id }, proposalAction: { kind: 'create' }, sessionId: 'director', assignment: undefined }),
    } });
    client = new ConversationIpcClient(director, { provider: 'mock' });
    await client.connect(); await complete();
    expect(await client.submit(makeGoalRequest('en'))).toMatchObject({ kind: 'accepted' });
    await fixture.settled();
    currentId = conversationId(director);
    pending = (await fixture.store.read(currentId))!.state.proposals[0]!;
    client.close();
    await waitFor(() => expect(service.attachmentCount).toBe(0));
  }

  const settling = deferred<void>();
  const release = deferred<void>();
  const markSettled = fixture.events.markSettled.bind(fixture.events);
  vi.spyOn(fixture.events, 'markSettled').mockImplementationOnce(async (...args) => {
    settling.resolve();
    await release.promise;
    await markSettled(...args);
  });
  const verify = vi.spyOn(proposalVerification, 'verifyQuintProposal').mockResolvedValue({ kind: 'reported', message: 'Quint did not pass' });
  const postThread = vi.fn<SlackClient['postThreadMessage']>().mockResolvedValue({ kind: 'delivered' });
  const postChannel = vi.fn<SlackClient['postMessage']>().mockResolvedValue({ kind: 'delivered', parentTs: '1700000000.000001' });
  const slack: SlackClient = {
    start: vi.fn(), postMessage: postChannel, updateMessage: vi.fn(),
    postThreadMessage: postThread, stopAccepting: vi.fn(), close: vi.fn(),
  };
  const endpoint = { teamId: 'T1', channelId: 'C1', userId: 'U1', parentTs: '1700000000.000001' };
  const value = JSON.stringify({ conversationId: currentId, proposalId: pending.proposalId, revision: pending.revision });
  const options = { input: service, configDirectory: directory, channelId: endpoint.channelId, language: 'ja' as const, client: slack };
  const manager = createSlackConversationPort({ ...options, repositoryDirectory: repository, resolveAssignment: async () => assignment });
  const director = role === 'Director'
    ? { channelId: endpoint.channelId, allowedUserIds: [endpoint.userId], port: createDirectorSlackConversationPort(options) }
    : undefined;
  const ports = new Map([[endpoint.channelId, { port: manager, allowedUserIds: [endpoint.userId] }]]);
  const resultPost = role === 'Director' ? postChannel : postThread;
  const click = (actionTs: string): Promise<void> => dispatchSlackEvent({ type: 'interactive', body: {
    type: 'block_actions', team: { id: endpoint.teamId }, channel: { id: endpoint.channelId }, user: { id: endpoint.userId },
    container: { type: 'message', channel_id: endpoint.channelId, message_ts: endpoint.parentTs }, message: { ts: endpoint.parentTs },
    actions: [{ type: 'button', action_id: SLACK_GOAL_VERIFY_QUINT, value, action_ts: actionTs }],
  } }, ports, director);
  const originalClick = '1700000000.000002';
  try {
    await click(originalClick);
    await settling.promise;
    await waitFor(() => {
      expect(resultPost).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('Quint did not pass'), expect.any(Array));
      expect(service.attachmentCount).toBe(0);
    });
    expect(fixture.activeOperationCount).toBe(1);
    postThread.mockClear();
    postChannel.mockClear();
    await click(originalClick);
    expect.soft(postThread).not.toHaveBeenCalled();
    expect.soft(postChannel).not.toHaveBeenCalled();
    expect.soft(service.attachmentCount).toBe(0);
    expect(verify).toHaveBeenCalledOnce();

    postThread.mockClear();
    await click('1700000000.000003');
    expect(postThread).toHaveBeenCalledOnce();
    expect(postThread.mock.calls[0]?.[1]).toContain(getLabel('manager.conversation.verification_pending', 'ja'));
    expect(service.attachmentCount).toBe(0);
    expect(verify).toHaveBeenCalledOnce();

    release.resolve(); await fixture.settled();
    postThread.mockClear();
    postChannel.mockClear();
    await click(originalClick);
    expect(postThread).not.toHaveBeenCalled();
    expect(postChannel).not.toHaveBeenCalled();
    expect(service.attachmentCount).toBe(0);
    expect(verify).toHaveBeenCalledOnce();

    await click('1700000000.000004');
    await fixture.settled();
    await waitFor(() => expect(service.attachmentCount).toBe(0));
    expect(verify).toHaveBeenCalledTimes(2);
  } finally { release.resolve(); await fixture.settled(); await manager.close(); await director?.port.close(); }
});

it('approves a Quint proposal after a later /clear completes during disconnection on the same Manager screen', async () => {
  const finish = deferred<void>();
  const reconnect = deferred<void>();
  const opening = deferred<void>();
  const verified = { quint: 'module export { action init = true }', quintTrace: 'approved trace' };
  const verify = vi.spyOn(proposalVerification, 'verifyQuintProposal').mockImplementation(async () => {
    await finish.promise;
    return { kind: 'passed', message: 'Quint diagnostics before the clear', verified };
  });
  const registration = vi.spyOn(goalService, 'registerReservedGoal').mockImplementation(async ({ id, specifications }) => {
    const goal = { ...goalRecord(), id, specifications };
    saveGoal(goal);
    return goal;
  });
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  const submissions = vi.spyOn(client, 'submit');
  const { conversationId: id, proposals: [pending] } = client.getSnapshot().state!;
  const verifyLabel = getLabel('manager.verifyProposalQuintAction', 'en');
  try {
    await waitFor(() => expect(app.lastFrame()).toContain(verifyLabel));
    app.stdin.write('\x1b[A');
    app.stdin.write('\x1b[A');
    app.stdin.write('\r');
    await waitFor(() => expect(submissions).toHaveBeenCalledOnce());
    const verification = await submissions.mock.results[0]!.value;
    if (verification.kind !== 'accepted' || verification.acceptedSequence === undefined) throw new Error('Expected Quint verification acceptance');
    await waitFor(() => expect(verify).toHaveBeenCalledOnce());
    app.stdin.write('/clear');
    app.stdin.write('\r');
    await waitFor(() => expect(submissions).toHaveBeenCalledTimes(2));
    const clear = await submissions.mock.results[1]!.value;
    if (clear.kind !== 'accepted') throw new Error('Expected /clear acceptance');
    expect(clear.acceptedSequence).toBeGreaterThan(verification.acceptedSequence);
    expect(client.getSnapshot().state?.running?.operationId).toBe(verification.operationId);

    const open = service.open.bind(service);
    vi.spyOn(service, 'open').mockImplementation(async (...args) => {
      opening.resolve(); await reconnect.promise; return open(...args);
    });
    connections[0]!.socket.destroy();
    await opening.promise;
    finish.resolve(); await fixture.settled();
    expect(client.getSnapshot().connection).not.toBe('connected');
    const revision = pending!.revision + 1;
    expect((await fixture.store.read(id))?.record).toMatchObject({
      running: null, proposals: [{ revision, summary: { specifications: verified } }],
    });

    reconnect.resolve();
    const clearNotice = getLabel('manager.conversation.cleared', 'en');
    await waitFor(() => {
      expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' });
      expect(client.getSnapshot().items.filter((item) => item.kind === 'turn_result')).toEqual([
        expect.objectContaining({ operationId: clear.operationId, result: { kind: 'notice', message: clearNotice } }),
      ]);
      expect(app.lastFrame()).toContain(clearNotice);
      expect(app.lastFrame()).toContain(verifyLabel);
    });
    expect(app.lastFrame()).not.toContain('Quint diagnostics before the clear');
    confirmApprovalWithoutIssue(app);
    await waitFor(() => expect(submissions).toHaveBeenCalledTimes(3));
    expect(submissions.mock.calls[2]?.[0]).toEqual({ kind: 'approve_summary', createIssue: false, proposalId: pending!.proposalId, conversationId: id, revision });
    expect(await submissions.mock.results[2]?.value).toMatchObject({ kind: 'accepted' });
    await fixture.settled();
    expect(registration.mock.calls[0]?.[0].specifications).toEqual(verified);
    expect((await fixture.store.read(id))?.record.approvals[0]).toMatchObject({ revision, state: 'registered' });
  } finally { finish.resolve(); reconnect.resolve(); await fixture.settled(); }
});

function toolReply(message = 'Tool turn finished', proposalActions = true) {
  return { persona: 'manager', status: 'done' as const, content: '', timestamp: new Date(),
    structuredOutput: { message, summary: null, ...(proposalActions ? { proposalAction: null } : {}) } };
}

function currentToolPage() {
  const props = vi.mocked(toolActivityView.ToolActivityView).mock.lastCall?.[0];
  expect(props, 'ManagerView should render the shared tool activity view').toBeDefined();
  return props!;
}

function committedToolRows(): string {
  const entries = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
  const user = entries.map((entry) => entry.role).lastIndexOf('user');
  return entries.slice(user + 1).filter((entry) => entry.role === 'tool').map((entry) => entry.content).join('\n');
}

/** The expanded rows of the tool history; the view goes back to compact afterwards. */
async function expandedToolRows(app: ReturnType<typeof render>): Promise<string> {
  const rows = await browseToolPage(app, '\x0f');
  await browseToolPage(app, '\x0f');
  return rows;
}

function toolRows(): string {
  const page = currentToolPage();
  return page.state.expanded ? page.page.rows.join('\n') : [committedToolRows(), ...page.page.rows].filter(Boolean).join('\n');
}

async function browseToolPage(app: ReturnType<typeof render>, key: string): Promise<string> {
  const before = currentToolPage();
  app.stdin.write(key);
  await waitFor(() => expect(currentToolPage().state).not.toEqual(before.state));
  return toolRows();
}

it('prepares a real image over IPC and delivers its durable path and bytes with the accepted message', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const temporary = createSessionImageAttachmentStore(repository);
  const source = await temporary.saveImage(png, 'image/png');
  const calls = vi.fn<ProviderAgent['call']>().mockImplementation(async (prompt, options) => {
    expect(prompt).toContain('Inspect [Image #1]');
    expect(prompt).toContain(prepared.path);
    expect(options.imageAttachments).toBeUndefined();
    expect(readFileSync(prepared.path)).toEqual(png);
    return toolReply('Image received');
  });
  useToolProvider(calls);
  await client.connect(); await complete();
  const prepared = await client.prepareImage(source.tempPath);
  expect(prepared).toEqual({ id: expect.any(String), path: expect.stringContaining('.takt/manager-images/'), placeholder: '[Image #1]' });
  temporary.cleanup();
  const accepted = await client.submit({ kind: 'message', text: 'Inspect ' + prepared.placeholder, imageAttachmentIds: [prepared.id] });
  expect(accepted.kind).toBe('accepted');
  await waitFor(() => expect(calls).toHaveBeenCalledOnce());
  await waitFor(() => expect(client.getSnapshot().state?.running).toBeNull());
  client.close();
  await fixture.close();
  expect(readFileSync(prepared.path)).toEqual(png);
});

it.each(['delayed', 'retry', 'failed', 'cancelled'] as const)('handles %s IPC image input directory creation', async (scenario) => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const temporary = createSessionImageAttachmentStore(repository);
  const source = await temporary.saveImage(png, 'image/png');
  await client.connect(); await complete();
  const entered = deferred<void>(); const resume = deferred<void>();
  const mkdir = imageFiles.mkdir;
  const paths: string[] = [];
  const creation = vi.spyOn(imageFiles, 'mkdir').mockImplementation(async (...args) => {
    const path = String(args[0]);
    if (!path.startsWith(join(directory, 'conversation-image-inputs') + '/')) return mkdir(...args);
    paths.push(path);
    entered.resolve();
    await resume.promise;
    if (scenario === 'failed' || scenario === 'retry' && paths.length === 1) {
      throw Object.assign(new Error('Input directory creation failed'), { code: 'EIO' });
    }
    return mkdir(...args);
  });
  const preparations = vi.spyOn(service, 'prepareImage');
  const requests = vi.spyOn(service, 'openImageInputDirectory');
  const controller = new AbortController();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending = client.prepareImage(source.tempPath, controller.signal);
  void pending.catch(() => undefined);
  try {
    await Promise.race([entered.promise, pending]);
    if (scenario === 'cancelled') controller.abort(new Error('Image cancelled'));
    if (scenario !== 'retry') await vi.advanceTimersByTimeAsync(5_001);
    resume.resolve();
    if (scenario === 'cancelled') {
      await expect(pending).rejects.toThrow('Image cancelled');
      const next = await client.prepareImage(source.tempPath);
      expect(readFileSync(next.path)).toEqual(png);
    } else if (scenario === 'retry' || scenario === 'failed') {
      await expect(pending).rejects.toThrow('Input directory creation failed');
      const next = client.prepareImage(source.tempPath);
      if (scenario === 'failed') await expect(next).rejects.toThrow('Input directory creation failed');
      else expect(readFileSync((await next).path)).toEqual(png);
      expect(paths).toHaveLength(2);
      expect(paths[0]).toBe(paths[1]);
    } else {
      expect(readFileSync((await pending).path)).toEqual(png);
    }
    expect(new Set(requests.mock.calls.map(([attachmentId]) => attachmentId)).size).toBe(1);
    expect(client.getSnapshot().connection).toBe('connected');
    expect(preparations).toHaveBeenCalledTimes(scenario === 'failed' ? 0 : 1);
    expect((await new ConversationImageStore(repository, conversationId(assignment)).read()).images)
      .toHaveLength(scenario === 'failed' ? 0 : 1);
  } finally {
    resume.resolve(); vi.useRealTimers(); creation.mockRestore(); preparations.mockRestore(); requests.mockRestore(); temporary.cleanup();
  }
});

it('exits the Manager during image input directory creation and cleans the directory after disconnect', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  vi.mocked(readClipboardImage).mockResolvedValue({ data: png, mimeType: 'image/png' });
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const stopPolling = captureAndStopPolling();
  const exit = vi.fn(() => { app.unmount(); });
  const app = render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment, initialDiagnostics: [], onExit: exit }));
  await stopPolling();
  const entered = deferred<string>(); const resume = deferred<void>(); const created = deferred<void>();
  const mkdir = imageFiles.mkdir;
  const creation = vi.spyOn(imageFiles, 'mkdir').mockImplementation(async (...args) => {
    const path = String(args[0]);
    if (!path.startsWith(join(directory, 'conversation-image-inputs') + '/')) return mkdir(...args);
    entered.resolve(path);
    await resume.promise;
    try { return await mkdir(...args); } finally { created.resolve(); }
  });
  const preparations = vi.spyOn(service, 'prepareImage');
  try {
    app.stdin.write('\x16');
    const path = await entered.promise;
    app.stdin.write('\x03');
    await waitFor(() => expect(exit).toHaveBeenCalledOnce());
    await waitFor(() => expect(connections[0]!.socket.destroyed).toBe(true));
    resume.resolve();
    await created.promise;
    await waitFor(() => expect(existsSync(path)).toBe(false));
    expect(preparations).not.toHaveBeenCalled();
  } finally { resume.resolve(); creation.mockRestore(); preparations.mockRestore(); }
}, 12_000);

it('receives the original image preparation response over IPC after the storage retry budget', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const temporary = createSessionImageAttachmentStore(repository);
  const source = await temporary.saveImage(png, 'image/png');
  await client.connect(); await complete();
  const entered = deferred<void>();
  const release = deferred<void>();
  const serviceDone = deferred<void>();
  const prepare = service.prepareImage.bind(service);
  const requests = vi.spyOn(service, 'prepareImage').mockImplementation(async (input) => {
    entered.resolve();
    await release.promise;
    try { return await prepare(input); } finally { serviceDone.resolve(); }
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending = client.prepareImage(source.tempPath);
  void pending.catch(() => undefined);
  try {
    await Promise.race([entered.promise, pending]);
    await vi.advanceTimersByTimeAsync(94_000);
    release.resolve();
    const image = await pending;
    expect(requests).toHaveBeenCalledOnce();
    expect(client.getSnapshot().connection).toBe('connected');
    expect(image.placeholder).toBe('[Image #1]');
    expect(readFileSync(image.path)).toEqual(png);
  } finally {
    release.resolve();
    vi.useRealTimers();
    if (requests.mock.calls.length > 0) await serviceDone.promise;
    requests.mockRestore();
    temporary.cleanup();
  }
});

it.each(['success', 'failure', 'disconnect', 'success with submit'] as const)(
  'uses the original request for a final image sync at 100 seconds (%s)', async (outcome) => {
    const connections = observeIpcConnections();
    await client.connect(); await complete();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const temporary = createSessionImageAttachmentStore(repository);
    const source = await temporary.saveImage(png, 'image/png');
    const cwd = join(repository, '.takt', 'manager-images',
      conversationId({ kind: 'repository', repositoryDirectory: repository }));
    const metadataPath = join(cwd, 'images.json');
    const expired = [deferred<void>(), deferred<void>()];
    const entered = deferred<void>(); const release = deferred<void>(); const done = deferred<void>();
    let attempt = 0;
    const prepare = daemonFiles.preparePrivateFileWrite;
    const writes = vi.spyOn(daemonFiles, 'preparePrivateFileWrite').mockImplementation((path, content, report) => {
      const write = prepare(path, content, report);
      if (path !== metadataPath || !(JSON.parse(content) as { images: unknown[] }).images.length) return write;
      return async (signal) => {
        const previous = expired[attempt++];
        if (previous === undefined) return write(signal);
        vi.advanceTimersByTime(30_000);
        try { await write(signal); } finally { previous.resolve(); }
      };
    });
    const open = imageFiles.open;
    const opened = vi.spyOn(imageFiles, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === cwd && args[1] === 'r' && attempt === 3) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          entered.resolve();
          await release.promise;
          if (outcome === 'failure') throw Object.assign(new Error('Final sync failed'), { code: 'EIO' });
          await sync();
        };
      }
      return handle;
    });
    const servicePrepare = service.prepareImage.bind(service);
    const requests = vi.spyOn(service, 'prepareImage').mockImplementation(async (input) => {
      try { return await servicePrepare(input); } finally { done.resolve(); }
    });
    const submissions = vi.spyOn(service, 'submit');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const original = client.prepareImage(source.tempPath);
    void original.catch(() => undefined);
    try {
      await Promise.race([expired[0]!.promise, original]);
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.race([expired[1]!.promise, original]);
      await vi.advanceTimersByTimeAsync(3_000);
      await Promise.race([entered.promise, original]);
      const submission = outcome === 'success with submit' ? client.submit({ kind: 'message', text: 'After image' }) : undefined;
      void submission?.catch(() => undefined);
      await client.refresh();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(client.getSnapshot().connection).toBe('connected');
      expect(submissions).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      if (outcome === 'disconnect') {
        connections[0]!.socket.destroy();
        await expect(original).rejects.toThrow('disconnected');
        release.resolve();
        await done.promise;
        await vi.advanceTimersByTimeAsync(500);
        await complete();
        expect(connections).toHaveLength(2);
        expect(requests).toHaveBeenCalledTimes(1);
        return;
      }
      expect(client.getSnapshot().connection).toBe('connected');
      release.resolve();
      if (outcome === 'failure') await expect(original).rejects.toMatchObject({
        cause: 'operation_failed', message: expect.stringContaining('I/O deadline exceeded'),
      });
      else {
        const image = await original;
        expect(image).toMatchObject({ placeholder: '[Image #1]', path: join(cwd, 'attachments', 'image-1.png') });
        expect(image.id).toBe((JSON.parse(readFileSync(metadataPath, 'utf8')) as { images: Array<{ id: string }> }).images[0]!.id);
      }
      if (submission !== undefined) {
        await expect(submission).resolves.toMatchObject({ kind: 'accepted' });
        expect(submissions).toHaveBeenCalledOnce();
      }
      expect(requests).toHaveBeenCalledTimes(1);
      expect(attempt).toBe(3);
      expect(JSON.parse(readFileSync(metadataPath, 'utf8'))).toMatchObject({ lastIndex: 1, images: [
        { placeholder: '[Image #1]', fileName: 'image-1.png' },
      ] });
      expect(readFileSync(join(cwd, 'attachments', 'image-1.png'))).toEqual(png);
    } finally {
      release.resolve();
      vi.useRealTimers();
      if (requests.mock.calls.length > 0 && attempt === 3) await done.promise;
      writes.mockRestore(); opened.mockRestore(); requests.mockRestore(); submissions.mockRestore();
      temporary.cleanup();
    }
  }, 10_000);

it.each(['both succeed', 'first fails', 'disconnect'] as const)('sends concurrent image preparations in order when %s', async (outcome) => {
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const temporary = createSessionImageAttachmentStore(repository);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const otherBytes = Buffer.concat([png, Buffer.from('second')]);
  const firstSource = await temporary.saveImage(png, 'image/png');
  const secondSource = await temporary.saveImage(otherBytes, 'image/png');
  const firstEntered = deferred<void>(); const secondEntered = deferred<void>();
  const firstRelease = deferred<void>(); const secondRelease = deferred<void>();
  const firstDone = deferred<void>(); const secondDone = deferred<void>();
  const prepare = service.prepareImage.bind(service);
  const received: Buffer[] = [];
  const requests = vi.spyOn(service, 'prepareImage').mockImplementation(async (input) => {
    const bytes = readFileSync(input.sourcePath);
    received.push(bytes);
    if (bytes.equals(png)) {
      firstEntered.resolve();
      try {
        await firstRelease.promise;
        if (outcome === 'first fails') throw new Error('First preparation failed');
        return await prepare(input);
      } finally { firstDone.resolve(); }
    }
    secondEntered.resolve();
    try { await secondRelease.promise; return await prepare(input); }
    finally { secondDone.resolve(); }
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = client.prepareImage(firstSource.tempPath);
  const second = client.prepareImage(secondSource.tempPath);
  void first.catch(() => undefined);
  void second.catch(() => undefined);
  try {
    await Promise.race([firstEntered.promise, first]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toHaveBeenCalledTimes(1);
    if (outcome === 'disconnect') {
      connections[0]!.socket.destroy();
      await expect(first).rejects.toThrow(/disconnected/u);
      await expect(second).rejects.toThrow(/disconnected/u);
      await vi.advanceTimersByTimeAsync(500);
      await complete();
      expect(connections).toHaveLength(2);
      expect(requests).toHaveBeenCalledTimes(1);
      return;
    }
    firstRelease.resolve();
    if (outcome === 'first fails') await expect(first).rejects.toThrow();
    else {
      const image = await first;
      expect(image.placeholder).toBe('[Image #1]');
      expect(readFileSync(image.path)).toEqual(png);
    }
    await Promise.race([secondEntered.promise, second]);
    await vi.advanceTimersByTimeAsync(60_000);
    secondRelease.resolve();
    const image = await second;
    expect(image.placeholder).toBe(outcome === 'first fails' ? '[Image #1]' : '[Image #2]');
    expect(readFileSync(image.path)).toEqual(otherBytes);
    expect(client.getSnapshot().connection).toBe('connected');
    expect(received).toEqual([png, otherBytes]);
  } finally {
    firstRelease.resolve();
    secondRelease.resolve();
    vi.useRealTimers();
    if (requests.mock.calls.length > 0) await firstDone.promise;
    if (requests.mock.calls.length > 1) await secondDone.promise;
    requests.mockRestore();
    temporary.cleanup();
  }
}, 10_000);

it('cancels only the queued image and preserves sending order for the other images', async () => {
  await client.connect(); await complete();
  const temporary = createSessionImageAttachmentStore(repository);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const sources = await Promise.all([1, 2, 3].map((index) => temporary.saveImage(Buffer.concat([png, Buffer.from([index])]), 'image/png')));
  const inFlight = new AbortController();
  const controller = new AbortController();
  const entered = deferred<void>(); const release = deferred<void>();
  const prepare = service.prepareImage.bind(service);
  const received: Buffer[] = [];
  const requests = vi.spyOn(service, 'prepareImage').mockImplementation(async (input) => {
    received.push(readFileSync(input.sourcePath));
    if (received.length === 1) {
      entered.resolve();
      await release.promise;
    }
    return prepare(input);
  });
  const first = client.prepareImage(sources[0]!.tempPath, inFlight.signal);
  const cancelled = client.prepareImage(sources[1]!.tempPath, controller.signal);
  const last = client.prepareImage(sources[2]!.tempPath);
  void cancelled.catch(() => undefined);
  try {
    await entered.promise;
    controller.abort();
    inFlight.abort();
    await expect(cancelled).rejects.toBe(controller.signal.reason);
    expect(requests).toHaveBeenCalledTimes(1);
    release.resolve();
    await expect(first).resolves.toMatchObject({ placeholder: '[Image #1]' });
    await expect(last).resolves.toMatchObject({ placeholder: '[Image #2]' });
    expect(received).toEqual([Buffer.concat([png, Buffer.from([1])]), Buffer.concat([png, Buffer.from([3])])]);
  } finally {
    release.resolve();
    await Promise.allSettled([first, cancelled, last]);
    requests.mockRestore();
    temporary.cleanup();
  }
});

it.each(['clipboard', 'split OSC'] as const)('keeps %s image delivery on the same mounted workspace TUI after removing its startup repository', async (gesture) => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  vi.mocked(readClipboardImage).mockResolvedValue({ data: png, mimeType: 'image/png' });
  const secondRepository = join(directory, 'second-repository'); mkdirSync(secondRepository);
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'Image workspace',
    repositoryDirectories: [repository, secondRepository] });
  assignment = { kind: 'workspace', workspaceId: workspace.id, name: workspace.name, repositoryDirectories: workspace.repositoryDirectories };
  doubles.assignment.mockImplementation(async () => assignment);
  client.close(); client = new ConversationIpcClient(assignment, { provider: 'mock' });
  const root = join(directory, 'workspaces', workspace.id);
  const calls = vi.fn<ProviderAgent['call']>();
  calls.mockImplementation(async (prompt, options) => {
    const number = calls.mock.calls.length;
    const path = join(root, '.takt', 'manager-images', conversationId(assignment), 'attachments', `image-${number}.png`);
    expect(prompt).toContain(`前\n[Image #${number}]${gesture === 'split OSC' ? '末尾' : ''}後`);
    expect(prompt).toContain(path);
    expect(options.imageAttachments).toBeUndefined();
    expect(readFileSync(path)).toEqual(png);
    return toolReply('Image received');
  });
  useToolProvider(calls);
  await client.connect(); await complete();
  const app = await snapshotView();
  expect(existsSync(join(root, '.takt'))).toBe(false);
  const prepare = vi.spyOn(client, 'prepareImage');
  for (const number of [1, 2]) {
    if (number === 2) {
      const updated = await removeManagerRepository(assignment, repository, directory);
      assignment = { ...assignment, repositoryDirectories: updated.repositoryDirectories };
      expect(updated.repositoryDirectories).toEqual([secondRepository]);
      await client.refresh(); await complete();
    }
    app.stdin.write('\x1b[200~前\n後\x1b[201~');
    await waitFor(() => expect(app.lastFrame()).toContain('後'));
    app.stdin.write('\x01');
    if (gesture === 'clipboard') app.stdin.write('\x16');
    else {
      const payload = `1337;File=inline=1:${png.toString('base64')}`;
      app.stdin.write('\x1b]'); app.stdin.write(payload.slice(0, 20)); app.stdin.write(payload.slice(20));
      app.stdin.write('\x07末尾');
    }
    await waitFor(() => expect(app.lastFrame()).toContain(`[Image #${number}]${gesture === 'split OSC' ? '末尾' : ''}後`));
    expect(prepare).toHaveBeenCalledTimes(number);
    expect(prepare.mock.calls[number - 1]![0]).toContain(join(root, '.takt', 'tmp', 'images'));
    app.stdin.write('\r');
    await waitFor(() => expect(calls).toHaveBeenCalledTimes(number));
    await fixture.settled();
  }
});

it.each([
  { gesture: 'clipboard', readFirst: false, exit: true },
  { gesture: 'clipboard', readFirst: true, exit: true },
  { gesture: 'inline', readFirst: false, exit: true },
  { gesture: 'inline', readFirst: true, exit: true },
  { gesture: 'clipboard', readFirst: false, exit: false },
  { gesture: 'inline', readFirst: false, exit: false },
] as const)('handles $gesture during re-preparation (read: $readFirst, exit: $exit)', async ({ gesture, readFirst, exit }) => {
  const connections = observeIpcConnections();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  vi.mocked(readClipboardImage).mockResolvedValue({ data: png, mimeType: 'image/png' });
  const onExit = vi.fn();
  await client.connect(); await complete();
  const stopPolling = captureAndStopPolling();
  const app = render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment, initialDiagnostics: [], onExit }));
  await stopPolling();
  const preparing = vi.spyOn(client, 'prepareImage');
  app.stdin.write('Inspect ');
  app.stdin.write('\x16');
  await waitFor(() => expect(app.lastFrame()).toContain('[Image #1]'));
  const sourcePath = preparing.mock.calls[0]![0];
  connections[0]!.socket.destroy();
  await waitFor(() => expect(connections).toHaveLength(2)); await complete();
  const entered = deferred<void>(); const release = deferred<void>(); const finished = deferred<void>();
  const prepare = service.prepareImage.bind(service);
  const requests = vi.spyOn(service, 'prepareImage').mockImplementationOnce(async (input) => {
    try {
      if (readFirst) {
        const image = await prepare(input);
        entered.resolve(); await release.promise;
        return image;
      }
      entered.resolve(); await release.promise;
      return await prepare(input);
    } finally { finished.resolve(); }
  });
  try {
    app.stdin.write('\r');
    await waitFor(() => expect(requests).toHaveBeenCalledOnce());
    await entered.promise;
    if (gesture === 'clipboard') app.stdin.write('\x16');
    else app.stdin.write(`\x1b]1337;File=inline=1:${png.toString('base64')}\x07`);
    await waitFor(() => expect(preparing).toHaveBeenCalledTimes(3));
    if (exit) {
      app.stdin.write('\x03');
      await waitFor(() => expect(onExit).toHaveBeenCalledOnce());
      expect(requests).toHaveBeenCalledOnce();
      expect(existsSync(sourcePath)).toBe(false);
      release.resolve();
      await expect(preparing.mock.results[1]!.value).rejects.toThrow(/closed|disconnected/u);
      await expect(preparing.mock.results[2]!.value).rejects.toMatchObject({ name: 'AbortError' });
      expect(requests).toHaveBeenCalledOnce();
    } else {
      expect(onExit).not.toHaveBeenCalled();
      release.resolve();
      await expect(preparing.mock.results[2]!.value).resolves.toMatchObject({ path: expect.any(String) });
      expect(requests).toHaveBeenCalledTimes(2);
      expect(requests.mock.calls.every(([input]) => input.handedOff === true)).toBe(true);
    }
  } finally {
    release.resolve();
    if (requests.mock.calls.length > 0) await finished.promise;
    await Promise.allSettled(preparing.mock.results.map(({ value }) => value));
    requests.mockRestore();
    preparing.mockRestore();
  }
}, 12_000);

it('keeps the daemon input readable after the Manager unmounts during image re-preparation', async () => {
  const connections = observeIpcConnections();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  vi.mocked(readClipboardImage).mockResolvedValue({ data: png, mimeType: 'image/png' });
  await client.connect(); await complete();
  const stopPolling = captureAndStopPolling();
  const exit = vi.fn(() => { app.unmount(); });
  const app = render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment, initialDiagnostics: [], onExit: exit }));
  await stopPolling();
  const preparing = vi.spyOn(client, 'prepareImage');
  app.stdin.write('Inspect ');
  app.stdin.write('\x16');
  await waitFor(() => expect(app.lastFrame()).toContain('[Image #1]'));
  const original = preparing.mock.calls[0]![0];
  connections[0]!.socket.destroy();
  await waitFor(() => expect(connections).toHaveLength(2)); await complete();
  const entered = deferred<string>(); const release = deferred<void>();
  const finished = deferred<PromiseSettledResult<Buffer>>();
  const prepare = ManagerImageAttachments.prototype.prepare;
  const read = vi.spyOn(ManagerImageAttachments.prototype, 'prepare').mockImplementationOnce(async function (this: ManagerImageAttachments, ...args) {
    entered.resolve(args[3]);
    await release.promise;
    try {
      const bytes = readFileSync(args[3]);
      const image = await prepare.apply(this, args);
      finished.resolve({ status: 'fulfilled', value: bytes });
      return image;
    } catch (error) {
      finished.resolve({ status: 'rejected', reason: error });
      throw error;
    }
  });
  const requests = vi.spyOn(service, 'prepareImage');
  try {
    app.stdin.write('\r');
    const daemonSource = await entered.promise;
    app.stdin.write('\x16');
    await waitFor(() => expect(preparing).toHaveBeenCalledTimes(3));
    app.stdin.write('\x03');
    await waitFor(() => expect(exit).toHaveBeenCalledOnce());
    await waitFor(() => expect(connections[1]!.socket.destroyed).toBe(true));
    await waitFor(() => expect(existsSync(original)).toBe(false));
    expect(readFileSync(daemonSource)).toEqual(png);
    expect(requests).toHaveBeenCalledOnce();
    release.resolve();
    await expect(finished.promise).resolves.toEqual({ status: 'fulfilled', value: png });
    await waitFor(() => expect(existsSync(daemonSource)).toBe(false));
    expect(requests).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    if (read.mock.calls.length > 0) await finished.promise;
    read.mockRestore(); requests.mockRestore(); preparing.mockRestore();
  }
}, 12_000);

it.each(['clipboard', 'inline'] as const)('exits the Manager while a sent %s image has no response', async (gesture) => {
  const connections = observeIpcConnections();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  vi.mocked(readClipboardImage).mockResolvedValue({ data: png, mimeType: 'image/png' });
  await client.connect(); await complete();
  const stopPolling = captureAndStopPolling();
  const exit = vi.fn(() => { app.unmount(); });
  const app = render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment, initialDiagnostics: [], onExit: exit }));
  await stopPolling();
  const entered = deferred<void>(); const release = deferred<void>(); const ended = deferred<void>();
  const prepare = service.prepareImage.bind(service);
  const requests = vi.spyOn(service, 'prepareImage').mockImplementationOnce(async (input) => {
    entered.resolve();
    try { await release.promise; return await prepare(input); } finally { ended.resolve(); }
  });
  try {
    app.stdin.write(gesture === 'clipboard' ? '\x16' : `\x1b]1337;File=inline=1:${png.toString('base64')}\x07`);
    await entered.promise;
    app.stdin.write('\x03');
    await waitFor(() => expect(exit).toHaveBeenCalledOnce());
    await waitFor(() => expect(connections[0]!.socket.destroyed).toBe(true));
    expect(requests).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    if (requests.mock.calls.length > 0) await ended.promise;
    requests.mockRestore();
  }
}, 12_000);

it('removes a prepared but unsent image when its IPC connection detaches', async () => {
  const temporary = createSessionImageAttachmentStore(repository);
  const source = await temporary.saveImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png');
  await client.connect(); await complete();
  const prepared = await client.prepareImage(source.tempPath);
  client.close();
  await waitFor(() => expect(() => readFileSync(prepared.path)).toThrow());
  temporary.cleanup();
});

it('rejects preparation while disconnected and rejects a source outside the managed temporary directory over IPC', async () => {
  const path = join(repository, 'not-a-managed-image.png'); writeFileSync(path, 'text');
  await expect(client.prepareImage(path)).rejects.toThrow('disconnected');
  await client.connect(); await complete();
  await expect(client.prepareImage(path)).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
});

it.each(['before publication', 'after publication'])(
  'keeps completed history when a snapshot starts %s of the completion event', async (timing) => {
  const firstDone = deferred<void>(); const secondDone = deferred<void>();
  const startSecondTool = deferred<void>(); const secondResult = deferred<void>(); let invocation = 0;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    const index = ++invocation;
    if (index === 2) await startSecondTool.promise;
    options.onStream!({ type: 'tool_use', data: { id: 'tool', tool: 'Read', input: { file_path: `turn-${index}.ts` } } });
    if (index === 1) { options.onStream!({ type: 'tool_result', data: { id: 'tool', content: 'previous', isError: false } }); await firstDone.promise; }
    else { await secondResult.promise; options.onStream!({ type: 'tool_result', data: { id: 'tool', content: 'ready', isError: false } }); await secondDone.promise; }
    return toolReply();
  }));
  const connections = observeIpcConnections(); await client.connect(); await complete(); await snapshotView();
  const append = daemonFiles.appendPrivateFile;
  const saving = deferred<void>(); const publish = deferred<void>();
  try {
    await client.submit({ kind: 'message', text: 'Previous turn' });
    await waitFor(() => expect(toolRows()).toContain('previous'));
    firstDone.resolve(); await fixture.settled(); await refreshSnapshot(client, connections[0]!);
    await client.submit({ kind: 'message', text: 'Current turn' }); await fixture.executing(2);
    await waitFor(() => expect(client.getSnapshot().state?.running).toMatchObject({ operationId: expect.any(String) }));
    const operationId = client.getSnapshot().state!.running!.operationId;
    vi.spyOn(daemonFiles, 'appendPrivateFile').mockImplementation(async (path, content) => {
      if (path.endsWith(join('conversation-tool-history', `${client.getSnapshot().state!.conversationId}.jsonl`))
        && content.includes(operationId) && content.includes('turn-2.ts') && content.includes('ready')) {
        saving.resolve(); await publish.promise;
      }
      await append(path, content);
    });
    startSecondTool.resolve(); secondResult.resolve(); await saving.promise;
    const snapshot = vi.spyOn(service, 'snapshot');
    const refreshing = timing === 'before publication' ? refreshSnapshot(client, connections[0]!) : undefined;
    if (refreshing !== undefined) await waitFor(() => expect(snapshot).toHaveBeenCalled());
    publish.resolve();
    if (refreshing !== undefined) await refreshing;
    else await refreshSnapshot(client, connections[0]!);
    await waitFor(() => expect(toolRows()).toContain('turn-2.ts'));
    expect(client.getSnapshot().items.find((item) => item.kind === 'tool_history' && item.history.operationId === operationId)).toMatchObject({ history: { operationId } });
    expect(toolRows()).toContain('ready');
    secondResult.resolve();
    secondDone.resolve(); await fixture.settled();
    await waitFor(() => expect(toolRows()).toContain('ready'));
    connections[0]!.socket.destroy();
    await waitFor(() => expect(connections).toHaveLength(2)); await complete();
    expect(toolRows()).toContain('ready');
  } finally { publish.resolve(); firstDone.resolve(); startSecondTool.resolve(); secondResult.resolve(); secondDone.resolve(); await fixture.settled(); }
});

it('keeps the previous tool history after a tool-free turn and its displayed transcript on reconnect', async () => {
  const finish = deferred<void>(); let invocation = 0;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    if (invocation++ === 0) {
      options.onStream!({ type: 'tool_use', data: { id: 'tool', tool: 'Read', input: { file_path: 'previous.ts' } } });
      options.onStream!({ type: 'tool_result', data: { id: 'tool', content: 'previous-result', isError: false } });
      await finish.promise;
    }
    return toolReply();
  }));
  const connections = observeIpcConnections(); await client.connect(); await complete(); await snapshotView();
  try {
    await client.submit({ kind: 'message', text: 'Previous tools' });
    await waitFor(() => expect(toolRows()).toContain('previous-result'));
    finish.resolve(); await fixture.settled(); await refreshSnapshot(client, connections[0]!);
    await client.submit({ kind: 'message', text: 'No tools this turn' }); await fixture.settled();
    await refreshSnapshot(client, connections[0]!);
    expect(client.getSnapshot().items.filter((item) => item.kind === 'tool_history')).toHaveLength(1);
    connections[0]!.socket.destroy(); await waitFor(() => expect(connections).toHaveLength(2));
    await waitFor(() => expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' }));
    expect(client.getSnapshot().items.filter((item) => item.kind === 'tool_history')).toHaveLength(1);
    const text = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries.map((entry) => entry.content).join('\n');
    expect(text.split('previous-result')).toHaveLength(2);
  } finally { finish.resolve(); await fixture.settled(); }
});

it('restores a tool-free human turn before later background tools on attachment and reconnect', async () => {
  let invocation = 0;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    if (++invocation === 2) {
      options.onStream!({ type: 'tool_use', data: { id: 'background', tool: 'Read', input: { file_path: 'background.ts' } } });
      options.onStream!({ type: 'tool_result', data: { id: 'background', content: 'background-tool-result', isError: false } });
    }
    return toolReply('Tool turn finished', invocation === 1);
  }));
  await client.connect(); await complete();
  await client.submit({ kind: 'message', text: 'Earlier tool-free question' }); await fixture.settled();
  expect(await fixture.dispatcher.accept({ eventId: randomUUID(), requestId: randomUUID(), conversationId: conversationRecord(repository).id,
    source: 'daemon', occurredAt: new Date().toISOString(), event: { kind: 'director_message', text: 'Inspect in background',
      directorConversationId: conversationId({ kind: 'daemon' }) } })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  client.close(); client = new ConversationIpcClient(assignment);
  const connections = observeIpcConnections();
  await client.connect(); await complete(); await snapshotView();
  const assertOrder = (): void => {
    const entries = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
    const question = entries.findIndex((entry) => entry.role === 'user' && entry.content === 'Earlier tool-free question');
    const tool = entries.findIndex((entry) => entry.content.includes('background-tool-result'));
    expect(question).toBeGreaterThanOrEqual(0);
    expect(tool).toBeGreaterThan(question);
    expect(entries.filter((entry) => entry.content.includes('background-tool-result'))).toHaveLength(1);
    expect(entries.filter((entry) => entry.content === 'Earlier tool-free question')).toHaveLength(1);
  };
  await waitFor(assertOrder);
  connections[0]!.socket.destroy();
  await waitFor(() => expect(connections).toHaveLength(2)); await complete();
  await waitFor(assertOrder);
});

it('restores a saved reply after its message and tools on a restarted screen and keeps each once after reconnect', async () => {
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'tool', tool: 'Read', input: { file_path: 'reply.ts' } } });
    options.onStream!({ type: 'tool_result', data: { id: 'tool', content: 'reply-tool-result', isError: false } });
    return toolReply('Saved manager reply');
  }));
  await client.connect(); await complete();
  await client.submit({ kind: 'message', text: 'Question before restart' }); await fixture.settled();
  client.close(); client = new ConversationIpcClient(assignment);
  const connections = observeIpcConnections();
  await client.connect(); await complete(); await snapshotView();
  const assertLog = (): void => {
    const log = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries.flatMap((entry) =>
      entry.content === 'Question before restart' ? [`${entry.role}:question`] : entry.content.includes('reply-tool-result') ? [`${entry.role}:tool`]
        : entry.content === 'Saved manager reply' ? [`${entry.role}:reply`] : []);
    expect(log).toEqual(['user:question', 'tool:tool', 'assistant:reply']);
  };
  await waitFor(assertLog);
  connections[0]!.socket.destroy();
  await waitFor(() => expect(connections).toHaveLength(2)); await complete();
  await refreshSnapshot(client, connections[1]!);
  assertLog();
});

it('appends the previous tool transcript before the next user message', async () => {
  const secondTurn = deferred<void>(); let invocation = 0;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    if (invocation++ === 0) {
      options.onStream!({ type: 'tool_use', data: { id: 'previous', tool: 'Read', input: { file_path: 'previous.ts' } } });
      options.onStream!({ type: 'tool_result', data: { id: 'previous', content: 'previous-result', isError: false } });
      return toolReply();
    }
    await secondTurn.promise;
    return toolReply('Second turn');
  }));
  await client.connect(); await complete(); const app = await snapshotView();
  try {
    await client.submit({ kind: 'message', text: 'First question' }); await fixture.settled();
    await waitFor(() => expect(toolRows()).toContain('previous-result'));

    app.stdin.write('Next question'); app.stdin.write('\r');
    await fixture.executing(2);
    await waitFor(() => {
      const entries = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
      expect(entries.some((entry) => entry.content.includes('Next question'))).toBe(true);
      expect(entries.some((entry) => entry.content.includes('previous-result'))).toBe(true);
    });
    const entries = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
    const historyIndex = entries.findIndex((entry) => entry.content.includes('previous-result'));
    const questionIndex = entries.findIndex((entry) => entry.role === 'user' && entry.content.includes('Next question'));
    expect(historyIndex).toBeGreaterThanOrEqual(0);
    expect(questionIndex).toBeGreaterThan(historyIndex);
    expect(entries.filter((entry) => entry.content.includes('previous-result'))).toHaveLength(1);
  } finally { secondTurn.resolve(); await fixture.settled(); }
});

it.each(['human', 'background'] as const)('keeps a queued accepted message in snapshot state without overtaking the %s turn', async (kind) => {
  const release = deferred<void>();
  let calls = 0;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    const current = ++calls;
    if (current === 1) {
      await release.promise;
      options.onStream!({ type: 'tool_use', data: { id: 'first', tool: 'Read', input: { file_path: 'first.ts' } } });
      options.onStream!({ type: 'tool_result', data: { id: 'first', content: 'first tool result', isError: false } });
    }
    return toolReply(current === 1 ? 'first reply' : 'second reply', kind === 'human' || current > 1);
  }));
  await client.connect(); await complete(); await snapshotView();
  const log = () => vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries.flatMap((entry) =>
    entry.role === 'user' || entry.content === 'first reply' || entry.content === 'second reply' ? [entry.content]
      : entry.content.includes('first tool result') ? ['tool'] : []);
  try {
    if (kind === 'human') await client.submit({ kind: 'message', text: 'first input' });
    else await fixture.dispatcher.accept({ eventId: randomUUID(), requestId: randomUUID(), conversationId: conversationRecord(repository).id,
      source: 'daemon', occurredAt: new Date().toISOString(), event: { kind: 'director_message', text: 'Inspect', directorConversationId: conversationId({ kind: 'daemon' }) } });
    await fixture.executing(1);
    const next = await client.submit({ kind: 'message', text: 'next input' });
    expect(next.kind).toBe('accepted');
    await client.refresh(); await complete();
    expect(client.getSnapshot().items).toContainEqual(expect.objectContaining({ kind: 'user_message', message: 'next input', pending: true }));
    expect(log()).not.toContain('next input');
    release.resolve(); await fixture.settled();
    await waitFor(() => expect(log()).toEqual([...(kind === 'human' ? ['first input'] : []), 'tool', 'first reply', 'next input', 'second reply']));
    await client.refresh(); await complete();
    expect(log().filter((message) => message === 'next input')).toHaveLength(1);
  } finally { release.resolve(); await fixture.settled(); }
});

it('displays each streamed tool output in the history', async () => {
  const finish = deferred<void>();
  const lines = ['streamed-line-0', 'streamed-line-1', 'streamed-line-2'];
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'long', tool: 'Bash', input: { command: 'npm test' } } });
    for (const line of lines) {
      options.onStream!({ type: 'tool_output', data: { id: 'long', tool: 'Bash', output: `${line}\n` } });
      await waitFor(() => expect(toolRows()).toContain(line));
    }
    await finish.promise;
    return toolReply();
  }));
  await client.connect(); await complete(); await snapshotView();
  try {
    await client.submit({ kind: 'message', text: 'Run the long tool' });
    await waitFor(() => expect(toolRows()).toContain(lines.at(-1)));
  } finally { finish.resolve(); await fixture.settled(); }
});

it.each([1, 2])('retains each of %s identical completed results once after unfinished removal and display changes on the same screen', async (count) => {
  const finish = deferred<void>(); let invocation = 0;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    if (invocation++ > 0) return toolReply('Next turn');
    options.onStream!({ type: 'tool_use', data: { id: 'unfinished', tool: 'Bash', input: { command: 'background' } } });
    for (let index = 0; index < count; index++) {
      options.onStream!({ type: 'tool_use', data: { id: `completed-${index}`, tool: 'Read', input: { file_path: `file-${index}.ts` } } });
      options.onStream!({ type: 'tool_result', data: { id: `completed-${index}`, content: 'ready', isError: false } });
    }
    await finish.promise; return toolReply();
  }));
  await client.connect(); await complete(); const app = await snapshotView();
  try {
    await client.submit({ kind: 'message', text: 'Keep visible completed results' });
    await waitFor(() => expect(toolRows().split('\n').filter((row) => row === 'ready')).toHaveLength(count));
    finish.resolve(); await fixture.settled();
    await waitFor(() => expect(client.getSnapshot().state?.running).toBeNull());
    await waitFor(() => expect(toolRows()).not.toContain('background'));
    await browseToolPage(app, '\x0f');
    while (currentToolPage().page.hasMore) await browseToolPage(app, '\x1b[6~');
    const columns = vi.spyOn(app.stdout, 'columns', 'get');
    columns.mockReturnValue(40); app.stdout.emit('resize');
    await waitFor(() => { for (const row of currentToolPage().page.rows) expect(measureWidth(row)).toBeLessThanOrEqual(40); });
    await browseToolPage(app, '\x0f');
    await client.submit({ kind: 'message', text: 'Advance to the next turn' }); await fixture.settled();
    await waitFor(() => {
      const text = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries.map((entry) => entry.content).join('\n');
      expect(text.split('\n').filter((line) => line === 'ready')).toHaveLength(count);
      expect(text).not.toContain('background');
    });
  } finally { finish.resolve(); await fixture.settled(); }
});

it.each([
  'printf abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
  "printf '途中…完了'",
])('retains the exact displayed input in the next transcript after resizing the same screen: %s', async (command) => {
  const finish = deferred<void>(); let invocation = 0;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    if (invocation++ > 0) return toolReply('Next turn');
    options.onStream!({ type: 'tool_use', data: { id: 'summary', tool: 'Bash', input: { command } } });
    options.onStream!({ type: 'tool_result', data: { id: 'summary', content: 'ready', isError: false } });
    await finish.promise; return toolReply();
  }));
  await client.connect(); await complete(); const app = await snapshotView();
  const columns = vi.spyOn(app.stdout, 'columns', 'get');
  columns.mockReturnValue(40); app.stdout.emit('resize');
  try {
    await client.submit({ kind: 'message', text: 'Show the command' });
    await waitFor(() => expect(committedToolRows()).toMatch(/^Bash .* ✓(?: |$)/mu));
    const committed = committedToolRows();
    for (const row of committed.split('\n')) expect(measureWidth(row)).toBeLessThanOrEqual(40);
    columns.mockReturnValue(80); app.stdout.emit('resize');
    expect(committedToolRows()).toBe(committed);
    await browseToolPage(app, '\x0f');
    expect(toolRows()).toContain(command);
    await browseToolPage(app, '\x0f');
    finish.resolve(); await fixture.settled();
    await client.submit({ kind: 'message', text: 'Advance to another turn' }); await fixture.settled();
    await waitFor(() => {
      const text = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries.map((entry) => entry.content).join('\n');
      expect(text.split(committed)).toHaveLength(2);
    });
  } finally { finish.resolve(); await fixture.settled(); }
});

it('retains the received start and completion times once after compact display and finite expanded pages on the same screen', async () => {
  const finish = deferred<void>(); let invocation = 0;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    if (invocation++ > 0) return toolReply('Next turn');
    options.onStream!({ type: 'tool_use', data: { id: 'timed', tool: 'Bash', input: { command: 'printf ready' } } });
    options.onStream!({ type: 'tool_result', data: { id: 'timed', content: 'ready', isError: false } });
    await finish.promise; return toolReply();
  }));
  await client.connect(); await complete();
  const pending = (client.getSnapshot().state!.proposals[0] ?? null)!;
  await client.submit({ proposalId: pending.proposalId, kind: 'dismiss_summary', revision: pending.revision, conversationId: client.getSnapshot().state!.conversationId }); await fixture.settled();
  await waitFor(() => expect((client.getSnapshot().state?.proposals[0] ?? null)).toBeNull());
  const app = await snapshotView();
  vi.spyOn(app.stdout, 'columns', 'get').mockReturnValue(32); app.stdout.emit('resize');
  try {
    await client.submit({ kind: 'message', text: 'Show exact times' });
    await waitFor(() => expect(toolRows()).toMatch(/^Bash .* ✓(?: |$)/mu));
    await client.refresh(); await complete();
    const committed = committedToolRows();
    const item = client.getSnapshot().items.find((value) => value.kind === 'tool_history');
    expect(item?.kind).toBe('tool_history');
    if (item?.kind !== 'tool_history') throw new Error('Missing received tool history');
    const entry = item.history.history.entries[0]!;
    expect(entry.startedAt).toEqual(expect.any(Number)); expect(entry.completedAt).toEqual(expect.any(Number));
    const timing = `success @${entry.startedAt} → @${entry.completedAt} (${Math.max(0, entry.completedAt! - entry.startedAt!)} ms)`;
    const observed: string[] = [];
    await browseToolPage(app, '\x0f');
    for (let page = 0; page < 30; page++) {
      observed.push(...currentToolPage().page.rows);
      if (!currentToolPage().page.hasMore) break;
      await browseToolPage(app, '\x1b[6~');
    }
    expect(observed.join('')).toContain(timing);
    expect(currentToolPage().page.hasMore).toBe(false);
    finish.resolve(); await fixture.settled();
    await client.submit({ kind: 'message', text: 'Advance after viewing the times' }); await fixture.settled();
    await waitFor(() => {
      const text = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries.map((entry) => entry.content).join('\n');
      expect(text.split(committed)).toHaveLength(2);
    });
  } finally { finish.resolve(); await fixture.settled(); }
});

it.each([5, 6])('fits a %s line draft and expanded results while resizing the same screen without losing its cursor', async (lineCount) => {
  const finish = deferred<void>();
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'long', tool: 'Bash', input: { command: 'printf long' } } });
    options.onStream!({ type: 'tool_result', data: { id: 'long', content: Array.from({ length: 100 }, (_, i) => `result-${i}`).join('\n'), isError: false } });
    await finish.promise; return toolReply();
  }));
  await client.connect(); await complete();
  const pending = (client.getSnapshot().state!.proposals[0] ?? null)!;
  await client.submit({ proposalId: pending.proposalId, kind: 'dismiss_summary', revision: pending.revision, conversationId: client.getSnapshot().state!.conversationId }); await fixture.settled();
  await waitFor(() => expect((client.getSnapshot().state?.proposals[0] ?? null)).toBeNull());
  const app = await snapshotView(); const submit = vi.spyOn(client, 'submit');
  const lines = Array.from({ length: lineCount }, (_, index) => `下書き${index + 1}を保持`);
  const draft = lines.join('\n');
  try {
    await client.submit({ kind: 'message', text: 'Show detailed results with my draft' });
    await waitFor(() => expect(toolRows()).toContain('result-0'));
    app.stdin.write('\x1b[200~' + draft + '\x1b[201~');
    await waitFor(() => expect(app.lastFrame()).toContain(lines.at(-1)!));
    app.stdin.write('\x1b[D'); app.stdin.write('\x1b[D');
    await browseToolPage(app, '\x0f');
    const columns = vi.spyOn(app.stdout, 'columns', 'get');
    for (const width of [80, 40, 80]) {
      columns.mockReturnValue(width); app.stdout.emit('resize');
      await waitFor(() => {
        const frame = app.lastFrame()!; const start = frame.lastIndexOf('✓ Bash');
        expect(start).toBeGreaterThanOrEqual(0);
        const live = frame.slice(start).trimEnd().split('\n');
        for (const line of lines) expect(live.join('\n')).toContain(line);
        for (const row of live) expect(measureWidth(row)).toBeLessThanOrEqual(width);
        expect(live.length).toBeLessThanOrEqual(24);
        expect(currentToolPage().state.expanded).toBe(true);
        expect(currentToolPage().page.hasMore).toBe(true);
      });
    }
    app.stdin.write('追記');
    await waitFor(() => expect(app.lastFrame()).toContain('追記保持'));
    finish.resolve(); await fixture.settled();
    app.stdin.write('\r');
    await waitFor(() => expect(submit.mock.calls.some(([command]) => command.kind === 'message'
      && command.text === draft.slice(0, -2) + '追記' + draft.slice(-2))).toBe(true));
  } finally { finish.resolve(); await fixture.settled(); }
});

it.each([false, true])('retains one timed tool entry across duplicate delivery, repeated snapshots and reconnect with failure=%s', async (isError) => {
  const result = deferred<void>(); const finish = deferred<void>();
  const call = vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'tool-1', tool: 'Bash', input: { command: 'printf history-ready' } } });
    await result.promise;
    options.onStream!({ type: 'tool_result', data: { id: 'tool-1', content: 'history-ready', isError } });
    await finish.promise;
    return toolReply();
  });
  useToolProvider(call);
  const progress = vi.spyOn(fixture.conversations, 'progress');
  const outputs = vi.fn(); client.onOutput(outputs);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  try {
    expect(await client.submit({ kind: 'message', text: 'Track one tool' })).toMatchObject({ kind: 'accepted' });
    await waitFor(() => expect(toolRows()).toMatch(/^Bash .*printf history-ready … running$/mu));
    const startedAt = (await expandedToolRows(app)).match(/running @(\d+)/u)![1];
    result.resolve();
    await waitFor(() => expect(toolRows()).toMatch(isError ? /^Bash .* ✗(?: |$)/mu : /^Bash .* ✓(?: |$)/mu));
    const completed = toolRows();
    expect(completed.split('\n').filter((row) => /^Bash .* [✓✗](?: |$)/u.test(row))).toHaveLength(1);
    expect(completed).toContain('history-ready');
    const details = await expandedToolRows(app);
    expect(details).toContain(`${isError ? 'failure' : 'success'} @${startedAt}`);
    expect(details).toMatch(/→ @\d+.*\(\d+ ms\)/u);
    const events = progress.mock.calls.filter(([, message]) => JSON.stringify(message).includes('"id":"tool-1"'));
    expect(events).toHaveLength(2);
    const toolOutputs = () => outputs.mock.calls.filter(([output]) => JSON.stringify(output).includes('"tool-1"'));
    const deliveredCount = toolOutputs().length;
    expect(deliveredCount).toBeGreaterThan(0);
    await refreshSnapshot(client, connections[0]!);
    await refreshSnapshot(client, connections[0]!);
    for (const [turn, message] of events) await fixture.dispatcher.post({ kind: 'turn_progress', turn, message });
    await fixture.dispatcher.drain();
    await refreshSnapshot(client, connections[0]!);
    expect(toolRows()).toBe(completed);
    expect(await expandedToolRows(app)).toBe(details);
    expect(toolOutputs()).toHaveLength(deliveredCount);
    connections[0]!.socket.destroy();
    await waitFor(() => expect(connections).toHaveLength(2));
    await waitFor(() => expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' }));
    expect(toolRows()).toBe(completed);
    expect(await expandedToolRows(app)).toBe(details);
    expect(toolOutputs()).toHaveLength(deliveredCount);
    expect(app.lastFrame()).toContain('history-ready');
    finish.resolve(); await fixture.settled();
    await refreshSnapshot(client, connections[1]!);
    await waitFor(() => expect(client.getSnapshot().state?.running).toBeNull());
    expect(toolRows()).toBe(completed);
    expect(app.lastFrame()).toContain('history-ready');
    expect(call).toHaveBeenCalledOnce();
  } finally { result.resolve(); finish.resolve(); await fixture.settled(); }
});

it.each(['operationId', 'generation'] as const)('rejects an old result when only %s differs while reusing the provider tool ID', async (different) => {
  const finishes = [deferred<void>(), deferred<void>()];
  const results = [deferred<void>(), deferred<void>()];
  let invocation = 0;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    const index = invocation++;
    options.onStream!({ type: 'tool_use', data: { id: 'tool-1', tool: 'Read', input: { file_path: `turn-${index}.ts` } } });
    await results[index]!.promise;
    options.onStream!({ type: 'tool_result', data: { id: 'tool-1', content: `turn-${index}-result`, isError: index === 0 } });
    await finishes[index]!.promise;
    return toolReply(`Turn ${index} finished`);
  }));
  const progress = vi.spyOn(fixture.conversations, 'progress');
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  try {
    await client.submit({ kind: 'message', text: 'First turn' });
    await waitFor(() => expect(toolRows()).toContain('turn-0.ts'));
    results[0]!.resolve();
    await waitFor(() => expect(toolRows()).toContain('turn-0-result'));
    const old = progress.mock.calls.find(([, message]) => JSON.stringify(message).includes('turn-0-result'));
    expect(old).toBeDefined();
    finishes[0]!.resolve(); await fixture.settled();
    await waitFor(() => expect(client.getSnapshot().state?.running).toBeNull());
    await client.submit({ kind: 'message', text: 'Second turn' });
    await waitFor(() => expect(toolRows()).toContain('turn-1.ts'));
    const current = client.getSnapshot().state!.running!;
    const turn = { ...old![0], operationId: current.operationId, generation: current.generation!,
      [different]: different === 'operationId' ? old![0].operationId : old![0].generation };
    expect(turn[different]).not.toBe(current[different]);
    const runningRows = toolRows();
    await fixture.dispatcher.post({ kind: 'turn_progress', turn, message: old![1] });
    await fixture.dispatcher.drain();
    await refreshSnapshot(client, connections[0]!);
    expect(toolRows()).toBe(runningRows);
    expect(toolRows()).not.toContain('turn-0-result');
    results[1]!.resolve();
    await waitFor(() => expect(toolRows()).toContain('turn-1-result'));
    expect(app.lastFrame()).toContain('turn-1-result');
    expect(toolRows()).toMatch(/^Read turn-1\.ts ✓(?: |$)/mu);
    expect(toolRows()).not.toContain('✗');
    const transcript = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
    expect(transcript.filter((entry) => JSON.stringify(entry).includes('turn-0-result'))).toHaveLength(1);
    connections[0]!.socket.destroy();
    await waitFor(() => expect(connections).toHaveLength(2));
    await waitFor(() => expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' }));
    expect(toolRows()).toContain('turn-1-result');
    expect(toolRows()).not.toContain('turn-0-result');
    expect(vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries
      .filter((entry) => JSON.stringify(entry).includes('turn-0-result'))).toHaveLength(1);
    expect(app.lastFrame()).toContain('Turn 0 finished');
  } finally { for (const value of [...results, ...finishes]) value.resolve(); await fixture.settled(); }
});

it.each([false, true])('restores a tool result completed during disconnection on the same client and screen with failure=%s', async (isError) => {
  const finish = deferred<void>(); const reconnect = deferred<void>(); const opening = deferred<void>();
  const call = vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'offline-tool', tool: 'Bash', input: { command: 'printf offline-result' } } });
    await finish.promise;
    options.onStream!({ type: 'tool_result', data: { id: 'offline-tool', content: 'offline-result', isError } });
    return toolReply();
  });
  useToolProvider(call);
  const connections = observeIpcConnections();
  await client.connect(); await complete(); const app = await snapshotView();
  const open = service.open.bind(service);
  vi.spyOn(service, 'open').mockImplementation(async (...args) => {
    opening.resolve(); await reconnect.promise; return open(...args);
  });
  try {
    await client.submit({ kind: 'message', text: 'Complete while disconnected' });
    await waitFor(() => expect(toolRows()).toMatch(/^Bash .*printf offline-result … running$/mu));
    const conversationId = client.getSnapshot().state!.conversationId;
    connections[0]!.socket.destroy();
    await opening.promise;
    expect(client.getSnapshot().connection).not.toBe('connected');
    expect(fixture.activeOperationCount).toBe(1);
    expect(call.mock.calls[0]![1].abortSignal?.aborted).toBe(false);
    finish.resolve(); await fixture.settled();
    expect(fixture.activeOperationCount).toBe(0);
    expect(client.getSnapshot().connection).not.toBe('connected');
    reconnect.resolve();
    await waitFor(() => expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete',
      state: { conversationId, running: null } }));
    await waitFor(() => expect(toolRows()).toMatch(isError ? /^Bash .* ✗(?: |$)/mu : /^Bash .* ✓(?: |$)/mu));
    expect(app.lastFrame()).toContain('offline-result');
    const completed = toolRows();
    expect(completed.split('\n').filter((row) => /^Bash .* [✓✗](?: |$)/u.test(row))).toHaveLength(1);
    await refreshSnapshot(client, connections[1]!);
    await refreshSnapshot(client, connections[1]!);
    expect(toolRows()).toBe(completed);
    expect(call).toHaveBeenCalledOnce();
    expect(app.lastFrame()).toContain('offline-result');
  } finally { finish.resolve(); reconnect.resolve(); await fixture.settled(); }
});

it('restores an accepted message after disconnect before its start notification and never appends it twice', async () => {
  const reached = deferred<void>(); const release = deferred<void>();
  const markStarted = fixture.events.markStarted.bind(fixture.events);
  vi.spyOn(fixture.events, 'markStarted').mockImplementationOnce(async (...args) => {
    reached.resolve(); await release.promise; return markStarted(...args);
  });
  const connections = observeIpcConnections();
  await client.connect(); await complete(); await snapshotView();
  const live = vi.fn(); const detach = client.onOutput(live);
  const messages = () => vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries
    .filter((entry) => entry.role === 'user' && entry.content === 'Accepted before disconnect');
  try {
    const accepted = await client.submit({ kind: 'message', text: 'Accepted before disconnect' }, () => connections[0]!.socket.destroy());
    expect(accepted.kind).toBe('accepted');
    await reached.promise;
    expect(live.mock.calls.flatMap(([output]) => output.kind === 'user_message' ? [output] : [])).toEqual([]);
    await waitFor(() => expect(connections).toHaveLength(2)); await complete();
    await waitFor(() => expect(messages()).toHaveLength(1));
    expect(client.getSnapshot().items).toContainEqual(expect.objectContaining({ kind: 'user_message', message: 'Accepted before disconnect' }));
    release.resolve(); await fixture.settled();
    await client.refresh(); await complete();
    expect(live.mock.calls.flatMap(([output]) => output.kind === 'user_message' ? [output] : [])).toHaveLength(1);
    expect(messages()).toHaveLength(1);
  } finally { release.resolve(); detach(); await fixture.settled(); }
});

it('restores the current running tool without output and excludes the old turn after reconnect', async () => {
  const finishes = [deferred<void>(), deferred<void>()];
  let invocation = 0;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    const index = invocation++;
    options.onStream!({ type: 'tool_use', data: { id: 'reused', tool: 'Read', input: { file_path: index === 0 ? 'stale.ts' : 'current.ts' } } });
    options.onStream!({ type: 'tool_output', data: { id: 'reused', tool: 'Read', output: 'streamed before disconnect\n' } });
    await finishes[index]!.promise;
    return toolReply();
  }));
  const connections = observeIpcConnections();
  await client.connect(); await complete(); await snapshotView();
  try {
    await client.submit({ kind: 'message', text: 'Start unfinished tool' });
    await waitFor(() => expect(toolRows()).toContain('stale.ts'));
    finishes[0]!.resolve(); await fixture.settled();
    await waitFor(() => expect(client.getSnapshot().state?.running).toBeNull());
    await client.submit({ kind: 'message', text: 'Start next turn' });
    await waitFor(() => expect(toolRows()).toContain('current.ts'));
    expect(toolRows()).not.toContain('stale.ts');
    connections[0]!.socket.destroy();
    await waitFor(() => expect(connections).toHaveLength(2));
    await waitFor(() => expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' }));
    expect(currentToolPage().page.rows.join('\n')).toContain('current.ts');
    expect(currentToolPage().page.rows.join('\n')).not.toContain('streamed before disconnect');
    expect(client.getSnapshot().state?.running).not.toBeNull();
    expect(toolRows()).not.toContain('stale.ts');
    const transcript = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
    expect(transcript.filter((entry) => JSON.stringify(entry).includes('stale.ts'))).toEqual([]);
  } finally { for (const value of finishes) value.resolve(); await fixture.settled(); }
});

it('reads completed tool history on refresh without duplicating the conversation log', async () => {
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'read', tool: 'Read', input: { file_path: 'refresh.ts' } } });
    options.onStream!({ type: 'tool_result', data: { id: 'read', content: 'persisted-result', isError: false } });
    return toolReply();
  }));
  await client.connect(); await complete(); await snapshotView();
  await client.submit({ kind: 'message', text: 'Run a tool' }); await fixture.settled();
  await waitFor(() => expect(committedToolRows()).toContain('persisted-result'));
  const committed = committedToolRows();
  await waitFor(() => expect(client.getSnapshot().items.some((item) => item.kind === 'tool_history'
    && item.history.history.entries.some((entry) => entry.result === 'persisted-result'))).toBe(true));
  await client.refresh(); await complete();
  expect(committedToolRows()).toBe(committed);

});

it.each([
  ['plain text', 'ready', 'ready'],
  ['stored masked text', 'secret123 ready', '[REDACTED] ready'],
  ['ANSI split secret', 'ready sec\x1b[31mret123\x1b[0m', 'ready [REDACTED]'],
  ['allowed JSON', '{"stdout":"ready secret123","api\\u005fkey":"secret123"}', 'ready [REDACTED]'],
  ['unknown JSON field', '{"private_blob":{"text":"非公開本文"}}', '[structured output omitted]'],
  ['JSON array', '[{"text":"非公開本文"}]', '[structured output omitted]'],
  ['incomplete JSON', '{"stdout":"非公開本文', '[structured output omitted]'],
])('sanitizes %s in the manager compact and expanded view before and after reconnect', async (_name, content, expected) => {
  const finish = deferred<void>();
  let invocation = 0;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    if (invocation++ > 0) return toolReply('Next turn');
    options.onStream!({ type: 'tool_use', data: { id: 'safe-json', tool: 'Bash', input: { command: 'printf ready\x1b[2J', token: 'secret123' } } });
    options.onStream!({ type: 'tool_result', data: { id: 'safe-json', content, isError: false } });
    await finish.promise;
    return toolReply();
  }));
  const connections = observeIpcConnections();
  await client.connect(); await complete(); const app = await snapshotView();
  const check = () => {
    const rows = toolRows().split('\n');
    expect(rows).toContain(expected);
    for (const row of rows) for (const forbidden of ['secret123', '非公開本文', 'private_blob', '\x1b', '{', '}']) {
      expect(row).not.toContain(forbidden);
    }
  };
  try {
    await client.submit({ kind: 'message', text: 'Show a safe result' });
    await waitFor(check);
    const saved = (await fixture.store.readToolHistories(client.getSnapshot().state!.conversationId)).at(-1);
    expect(saved?.history.entries[0]?.result).toBe(stripAnsi(content).replaceAll('secret123', '[REDACTED]'));
    expect(JSON.stringify(saved)).not.toContain('secret123');
    await browseToolPage(app, '\x0f'); check();
    expect(currentToolPage().state.expanded).toBe(true);
    connections[0]!.socket.destroy();
    await waitFor(() => expect(connections).toHaveLength(2));
    await waitFor(() => expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' }));
    check();
    await browseToolPage(app, '\x0f'); check();
    expect(currentToolPage().state.expanded).toBe(false);
    finish.resolve(); await fixture.settled();
    await waitFor(() => expect(client.getSnapshot().state?.running).toBeNull());
    await client.submit({ kind: 'message', text: 'Keep the displayed history in the transcript' });
    await fixture.settled();
    await waitFor(() => expect(vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries
      .some((entry) => entry.content.includes(expected))).toBe(true));
    for (const entry of vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries) {
      for (const forbidden of ['secret123', '非公開本文', 'private_blob', '\x1b']) expect(entry.content).not.toContain(forbidden);
    }
  } finally { finish.resolve(); await fixture.settled(); }
});

it('commits each of five completed reads to the log and exposes every path and result through bounded detail pages', async () => {
  const finish = deferred<void>();
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    for (let index = 0; index < 5; index++) {
      options.onStream!({ type: 'tool_use', data: { id: `read-${index}`, tool: 'Read', input: { file_path: `日本語-${index}.ts` } } });
      options.onStream!({ type: 'tool_result', data: { id: `read-${index}`, content: `read-result-${index}`, isError: false } });
    }
    await finish.promise;
    return toolReply();
  }));
  await client.connect(); await complete(); const app = await snapshotView();
  try {
    await client.submit({ kind: 'message', text: 'Read five files' });
    await waitFor(() => expect(committedToolRows().match(/^Read .* ✓(?: |$)/gmu)).toHaveLength(5));
    const compactResults = toolRows().match(/read-result-\d/gu) ?? [];
    expect(compactResults.length).toBeGreaterThanOrEqual(1);
    expect(compactResults).toHaveLength(5);
    const pages = [await browseToolPage(app, '\x0f')];
    for (let page = 0; page < 30 && currentToolPage().page.hasMore; page++) {
      pages.push(await browseToolPage(app, '\x1b[6~'));
    }
    expect(currentToolPage().page.hasMore).toBe(false);
    for (let index = 0; index < 5; index++) {
      expect(pages.join('\n')).toContain(`日本語-${index}.ts`);
      expect(pages.join('\n')).toContain(`read-result-${index}`);
    }
    expect(pages.length).toBeGreaterThan(1);
  } finally { finish.resolve(); await fixture.settled(); }
});

it('commits concurrent tools in completion delivery order and matches a delayed background failure', async () => {
  const finish = deferred<void>();
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'background', tool: 'Bash', input: { command: 'background-command' } } });
    options.onStream!({ type: 'tool_use', data: { id: 'later', tool: 'Grep', input: { pattern: 'later-search' } } });
    options.onStream!({ type: 'tool_result', data: { id: 'later', content: 'later-success', isError: false } });
    options.onStream!({ type: 'tool_result', data: { id: 'background', content: 'background-failure', isError: true } });
    await finish.promise;
    return toolReply();
  }));
  await client.connect(); await complete(); const app = await snapshotView();
  try {
    await client.submit({ kind: 'message', text: 'Wait for background completion' });
    await waitFor(() => expect(toolRows()).toContain('background-failure'));
    const rows = toolRows();
    const first = rows.indexOf('Grep Used Grep later-search ✓'); const second = rows.indexOf('Bash Ran background-command ✗');
    expect(first).toBeGreaterThanOrEqual(0); expect(second).toBeGreaterThan(first);
    const later = rows.slice(first, second); const background = rows.slice(second);
    expect(background).toContain('background-failure'); expect(background).not.toContain('later-success');
    expect(later).toContain('later-success'); expect(later).not.toContain('background-failure');
    const completed = (await fixture.store.readToolHistories(client.getSnapshot().state!.conversationId)).at(-1);
    const entries = completed!.history.entries;
    expect(entries.map((entry) => entry.toolId)).toEqual(['later', 'background']);
    expect(app.lastFrame()).toContain('background-failure');
    expect(app.lastFrame()).toContain('later-success');
    expect(app.lastFrame()).toContain('Bash Ran background-command ✗');
    expect(app.lastFrame()).toContain('Grep Used Grep later-search ✓');
    const pages = [await browseToolPage(app, '\x0f')];
    for (let page = 0; page < 30 && currentToolPage().page.hasMore; page++) {
      pages.push(await browseToolPage(app, '\x1b[6~'));
    }
    expect(currentToolPage().page.hasMore).toBe(false);
    const expanded = pages.join('\n');
    expect(expanded.split('\n')).toContain('✗ Bash Ran');
    expect(expanded.split('\n')).toContain('✓ Grep Used Grep');
    expect(expanded).toContain('background-command');
    expect(expanded).toContain('background-failure');
    expect(expanded).toContain('later-search');
    expect(expanded).toContain('later-success');
  } finally { finish.resolve(); await fixture.settled(); }
});

it('keeps the selected slash completion and running turn while toggling and paging tool history', async () => {
  const finish = deferred<void>();
  let signal: AbortSignal | undefined;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    signal = options.abortSignal;
    options.onStream!({ type: 'tool_use', data: { id: 'long', tool: 'Bash', input: { command: 'completion-history' } } });
    options.onStream!({ type: 'tool_result', data: { id: 'long', content: Array<string>(50).fill('completion-result').join('\n'), isError: false } });
    await finish.promise;
    return toolReply();
  }));
  await client.connect(); await complete(); const app = await snapshotView();
  const submit = vi.spyOn(client, 'submit');
  try {
    await client.submit({ kind: 'message', text: 'Show history beside completions' });
    await waitFor(() => expect(toolRows()).toContain('completion-result'));
    app.stdin.write('/');
    await waitFor(() => expect(app.lastFrame()).toContain('❯ /make-goal '));
    app.stdin.write('\x1b[B');
    await waitFor(() => expect(app.lastFrame()).toContain('❯ /make-goals '));
    app.stdin.write('\x1b[B');
    await waitFor(() => expect(app.lastFrame()).toContain('❯ /verify'));
    const running = client.getSnapshot().state!.running;
    for (const key of ['\x0f', '\x1b[6~', '\x1b[5~', '\x0f']) {
      await browseToolPage(app, key);
      expect(app.lastFrame()).toContain('❯ /verify');
      expect(client.getSnapshot().state!.running).toEqual(running);
      expect(signal?.aborted).toBe(false);
    }
    app.stdin.write('\t');
    await waitFor(() => expect(app.lastFrame()).toContain('❯ /verify '));
    expect(submit.mock.calls.filter(([command]) => command.kind === 'message')).toHaveLength(1);
  } finally { finish.resolve(); await fixture.settled(); }
});

it('preserves a Japanese draft and insertion point while paging a long result to its end, resizing and reconnecting on the same screen', async () => {
  const finish = deferred<void>();
  const lines = Array.from({ length: 180 }, (_, index) => `row-${String(index).padStart(3, '0')} ${'日本語'.repeat(20)}`);
  expect(Buffer.byteLength(lines.join('\n'))).toBeGreaterThan(16 * 1024);
  let signal: AbortSignal | undefined;
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    signal = options.abortSignal;
    options.onStream!({ type: 'tool_use', data: { id: 'long', tool: 'Bash', input: { command: 'printf long-result' } } });
    options.onStream!({ type: 'tool_result', data: { id: 'long', content: lines.join('\n'), isError: false } });
    options.onStream!({ type: 'tool_use', data: { id: 'running', tool: 'Grep', input: { pattern: 'still-running' } } });
    await finish.promise;
    return toolReply();
  }));
  const connections = observeIpcConnections();
  await client.connect(); await complete(); const app = await snapshotView();
  const submit = vi.spyOn(client, 'submit');
  try {
    await client.submit({ kind: 'message', text: 'Inspect long output' });
    await waitFor(() => expect(toolRows()).toContain('row-000'));
    const compactRows = toolRows().match(/row-\d{3}/gu) ?? [];
    expect(compactRows.length).toBeGreaterThanOrEqual(1);
    expect(compactRows.length).toBeLessThanOrEqual(3);
    app.stdin.write('日本語下書き');
    await waitFor(() => expect(app.lastFrame()).toContain('日本語下書き'));
    app.stdin.write('\x1b[D'); app.stdin.write('\x1b[D');
    const running = { ...client.getSnapshot().state!.running! };
    const pages = [await browseToolPage(app, '\x0f')];
    for (let page = 0; page < 100 && currentToolPage().page.hasMore; page++) {
      pages.push(await browseToolPage(app, '\x1b[6~'));
      expect(currentToolPage().page.rows.length).toBeLessThan(24);
    }
    expect(currentToolPage().page.hasMore).toBe(false);
    expect(pages.join('\n')).toContain('row-000');
    expect(pages.join('\n')).toContain(`row-${String(lines.length - 1).padStart(3, '0')}`);
    expect(pages.join('\n')).toContain('still-running');
    expect(pages.at(-1)).toContain('running');
    await browseToolPage(app, '\x1b[5~');
    const columns = vi.spyOn(app.stdout, 'columns', 'get');
    for (const width of [40, 100, 80]) {
      const beforeResize = toolRows();
      columns.mockReturnValue(width); app.stdout.emit('resize');
      await waitFor(() => {
        expect(app.lastFrame()).toContain('日本語下書き');
        expect(toolRows()).not.toBe(beforeResize);
        for (const row of currentToolPage().page.rows) expect(measureWidth(row)).toBeLessThanOrEqual(width);
      });
    }
    connections[0]!.socket.destroy();
    await waitFor(() => expect(connections).toHaveLength(2));
    await waitFor(() => expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' }));
    expect(client.getSnapshot().state?.running).toEqual(running);
    expect(signal?.aborted).toBe(false);
    app.stdin.write('追記');
    await waitFor(() => expect(app.lastFrame()).toContain('日本語下追記書き'));
    app.stdin.write('\r');
    await waitFor(() => expect(submit).toHaveBeenCalledWith({ kind: 'message', text: '日本語下追記書き' }, expect.any(Function)));
    app.stdin.write('\x1b[27u');
    await waitFor(() => expect(signal?.aborted).toBe(true));
  } finally { finish.resolve(); await fixture.settled(); }
});

it.each([32, 40])('reserves wrapped control hints and the draft before filling tool detail pages at width %s', async (width) => {
  const finish = deferred<void>();
  useToolProvider(vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    options.onStream!({ type: 'tool_use', data: { id: 'bounded', tool: 'Bash', input: { command: 'printf bounded-result' } } });
    options.onStream!({ type: 'tool_result', data: { id: 'bounded',
      content: Array.from({ length: 120 }, (_, index) => `result-line-${index}`).join('\n'), isError: false } });
    await finish.promise;
    return toolReply();
  }));
  await client.connect(); await complete();
  const pending = (client.getSnapshot().state!.proposals[0] ?? null)!;
  await client.submit({ proposalId: pending.proposalId, kind: 'dismiss_summary', revision: pending.revision, conversationId: client.getSnapshot().state!.conversationId }); await fixture.settled();
  await waitFor(() => expect((client.getSnapshot().state?.proposals[0] ?? null)).toBeNull());
  const app = await snapshotView();
  try {
    await client.submit({ kind: 'message', text: 'Fill the current detail page' });
    await waitFor(() => expect(toolRows()).toContain('result-line-0'));
    app.stdin.write('日本語の下書き');
    await waitFor(() => expect(app.lastFrame()).toContain('日本語の下書き'));
    await browseToolPage(app, '\x0f');
    const previousHeight = currentToolPage().height;
    vi.spyOn(app.stdout, 'columns', 'get').mockReturnValue(width); app.stdout.emit('resize');
    await waitFor(() => {
      expect(currentToolPage().height).not.toBe(previousHeight);
      expect(currentToolPage().state.expanded).toBe(true);
      expect(currentToolPage().page.hasMore).toBe(true);
      const frame = app.lastFrame()!;
      const start = frame.lastIndexOf('✓ Bash');
      expect(start).toBeGreaterThanOrEqual(0);
      const liveRows = frame.slice(start).trimEnd().split('\n');
      for (const row of liveRows) expect(measureWidth(row)).toBeLessThanOrEqual(width);
      expect(liveRows.join('\n')).toContain('日本語の下書き');
      expect(liveRows.join('').replace(/\s/gu, '')).toContain(getLabel('manager.inputHint', 'en').replace(/\s/gu, ''));
      expect(liveRows.length).toBeLessThanOrEqual(24);
    });
  } finally { finish.resolve(); await fixture.settled(); }
});

it('refreshes human merge wait and ongoing counts through IPC when finishing work runs, fails and is retried', async () => {
  const goal: Goal = { ...goalRecord(), status: 'awaiting_merge', completion: {
    goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'verified', instructions: [],
    changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
  } };
  saveGoal(goal);
  await client.connect(); await complete();
  const app = await snapshotView();
  const check = async (awaiting: boolean) => {
    await waitFor(() => {
      expect(displayedGoals(client)).toMatchObject([{ id: goal.id, awaitingHumanMerge: awaiting }]);
      expect(app.lastFrame()).toContain(getLabel('manager.counts', 'en', {
        goals: awaiting ? '0' : '1', awaiting: awaiting ? '1' : '0', questions: '0',
      }));
    });
  };
  await check(true);
  for (const { statuses, awaiting } of [
    { statuses: ['pending'], awaiting: false },
    { statuses: ['running'], awaiting: false },
    { statuses: ['failed'], awaiting: false },
    { statuses: ['exceeded'], awaiting: false },
    { statuses: ['pr_failed'], awaiting: false },
    { statuses: ['failed', 'pending'], awaiting: false },
    { statuses: ['failed', 'completed'], awaiting: true },
  ]) {
    writeFileSync(join(repository, '.takt', 'tasks.yaml'), JSON.stringify({ tasks: statuses.map((status, index) => ({
      name: `finishing-work-${index}`, goal_id: goal.id, merge_task: true, status,
      created_at: '2026-11-08T00:00:00.000Z', started_at: null, completed_at: null,
    })) }));
    await client.refresh(); await complete();
    await check(awaiting);
  }
});

it.each([false, true])('delivers Bash descriptions and ordered text through IPC with final JSON streamed=%s without saving transient output or sending it to Slack', async (streamFinal) => {
  const prose = 'コードを読んでいるところです。';
  const useTool = deferred<void>();
  const respond = deferred<void>();
  const finish = deferred<void>();
  const call = vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    options.onStream!({ type: 'thinking', data: { thinking: 'private-reasoning-marker' } });
    options.onStream!({ type: 'thinking', data: { thinking: 'private-reasoning-marker' } });
    await useTool.promise;
    options.onStream!({ type: 'text', data: { text: prose.slice(0, 7) } });
    options.onStream!({ type: 'text', data: { text: prose.slice(7) } });
    options.onStream!({ type: 'tool_use', data: { id: 'activity-tool', tool: 'Bash', input: {
      description: '見回りの予定のコードを読む', command: 'private-input-marker', timeout: 1000,
    } } });
    await respond.promise;
    options.onStream!({ type: 'tool_result', data: { id: 'activity-tool', content: 'private-result-marker', isError: false } });
    options.onStream!({ type: 'text', data: { text: '調べがつきました。' } });
    await finish.promise;
    const structuredOutput = { message: 'Final activity reply', summary: null, proposalAction: null };
    if (streamFinal) options.onStream!({ type: 'text', data: { text: JSON.stringify(structuredOutput) } });
    return { persona: 'manager', status: 'done',
      content: `${prose}\n調べがつきました。\n${JSON.stringify(structuredOutput)}`,
      timestamp: new Date(), structuredOutput };
  });
  const executor = createManagerTurnExecutor(repository, {
    ctx: { providerType: 'mock', lang: 'en', model: undefined, provider: makeProvider({ setup: () => ({ call }) }) },
    strategy: { systemPrompt: 'manager' },
  });
  doubles.resolve.mockResolvedValue({ provider: 'mock', model: null, language: 'en', contextKey: 'activity', executor });
  const outputs = vi.fn();
  client.onOutput(outputs);
  const writes = vi.spyOn(daemonFiles, 'writePrivateFile');
  const recoverableWrites = vi.spyOn(daemonFiles, 'preparePrivateFileWrite');
  const savedResults = vi.spyOn(fixture.events, 'saveResult');
  await client.connect(); await complete();
  const selected = await createTuiConversationPort(directory, { deliver: async () => ({ kind: 'delivered' }) }).resolve(assignment);
  const slack = { deliver: vi.fn<ConversationDelivery['deliver']>(async () => ({ kind: 'delivered' })) };
  const slackOpen = await service.open({ ...selected, binding: { ...selected.binding, port: 'slack' } }, slack);
  slackOpen.read.cancel();
  const app = await snapshotView();
  const transcript = () => vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
  const activities = () => outputs.mock.calls.map(([value]) => value).filter((value) => value.kind === 'activity');
  await waitFor(() => expect(transcript()).toHaveLength(1));
  const initialEntries = [...transcript()];
  try {
    expect(await client.submit({ kind: 'message', text: 'Show activity' })).toMatchObject({ kind: 'accepted' });
    await waitFor(() => expect(app.lastFrame()).toContain(getLabel('tui.ui.extendedThinking', 'en')));
    expect(transcript()).toEqual([...initialEntries, { role: 'user', content: 'Show activity' }]);
    useTool.resolve();
    await waitFor(() => expect(app.lastFrame()).toContain('見回りの予定のコードを読む'));
    const activityRow = app.lastFrame()!.split('\n').find((row) => row.includes('見回りの予定のコードを読む'))!;
    expect(activityRow).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] 見回りの予定のコードを読む.*\b\d+s\b/u);
    expect(measureWidth(activityRow)).toBeLessThanOrEqual(80);
    expect(transcript()).toEqual([...initialEntries, { role: 'user', content: 'Show activity' },
      { role: 'thinking', content: prose }]);
    const beforeTool = outputs.mock.calls.map(([output]) => output);
    const beforeIndex = beforeTool.findIndex((output) => output.message === prose);
    expect(beforeIndex).toBeGreaterThanOrEqual(0);
    expect(beforeIndex).toBeLessThan(beforeTool.findIndex((output) => output.kind === 'activity' && output.activity.kind === 'tool'));
    // A periodic snapshot must not clear the active tool from the same running turn.
    await client.refresh(); await complete();
    expect(app.lastFrame()).toContain('見回りの予定のコードを読む');
    respond.resolve();
    await waitFor(() => expect(app.lastFrame()).toContain(getLabel('tui.ui.responding', 'en')));
    finish.resolve();
    await fixture.settled();
    await waitFor(() => {
      expect(app.lastFrame()).toContain('Final activity reply');
      expect(app.lastFrame()).not.toContain('見回りの予定のコードを読む');
      expect(app.lastFrame()).not.toContain(getLabel('tui.ui.responding', 'en'));
    });
    expect(activities()[0].activity).toEqual({ kind: 'thinking' });
    expect(activities().filter((output) => output.activity.kind === 'tool').map((output) => output.activity)).toEqual([
      { kind: 'tool', tool: 'Bash', description: '見回りの予定のコードを読む' },
    ]);
    expect(activities().at(-1).activity).toEqual({ kind: 'responding' });
    expect(transcript()).toEqual([...initialEntries, { role: 'user', content: 'Show activity' },
      { role: 'thinking', content: prose },
      { role: 'tool', content: expect.stringContaining('private-result-marker') },
      { role: 'assistant', content: 'Final activity reply' }]);
    const delivered = outputs.mock.calls.map(([output]) => output);
    expect(delivered.filter((output) => output.kind === 'turn_text').map((output) => output.message)).toEqual([
      prose,
    ]);
    expect(delivered.filter((output) => output.kind === 'result')).toHaveLength(1);
    const finalIndex = delivered.findIndex((output) => output.kind === 'result' && output.result.message === 'Final activity reply');
    const textIndex = delivered.findIndex((output) => output.message === prose);
    expect(textIndex).toBeGreaterThanOrEqual(0);
    expect(textIndex).toBeLessThan(finalIndex);
    const transientKinds = new Set(delivered.filter((output) =>
      [prose, '調べがつきました。'].includes(output.message)).map((output) => output.kind));
    const slackOutputs = slack.deliver.mock.calls.map((args) => args[1]);
    expect(slackOutputs).toContainEqual(expect.objectContaining({ kind: 'result', result: { kind: 'reply', message: 'Final activity reply' } }));
    for (const output of slackOutputs) {
      expect(output).not.toMatchObject({ kind: 'activity' });
      expect(transientKinds.has(output.kind)).toBe(false);
      const json = JSON.stringify(output);
      for (const transient of ['見回りの予定のコードを読む', prose, '調べがつきました。']) expect(json).not.toContain(transient);
    }
    const read = await fixture.dispatcher.snapshot(client.getSnapshot().state!.conversationId);
    const items = [];
    for await (const item of read.items) items.push(item);
    read.cancel();
    for (const persisted of [writes.mock.calls, recoverableWrites.mock.calls, savedResults.mock.calls, items, client.getSnapshot()]) {
      const json = JSON.stringify(persisted);
      for (const transient of [prose, '調べがつきました。', 'private-reasoning-marker']) expect(json).not.toContain(transient);
      JSON.parse(json, (key, value: unknown) => {
        expect(key).not.toBe('activity');
        return value;
      });
    }
    expect(JSON.stringify(outputs.mock.calls)).not.toContain('private-reasoning-marker');
  } finally { useTool.resolve(); respond.resolve(); finish.resolve(); await fixture.settled(); service.detach(slackOpen.attachmentId); }
});

it('does not transfer text after interruption during its conversation read', async () => {
  const finish = deferred<void>();
  execute.mockImplementationOnce(async (input) => {
    await finish.promise;
    return { message: 'Held read turn completed', summary: null, sessionId: 'session', assignment: input.assignment };
  });
  const outputs = vi.fn(); client.onOutput(outputs);
  await client.connect(); await complete();
  try {
    await client.submit({ kind: 'message', text: 'Hold the conversation read' });
    await fixture.executing(1);
    await waitFor(() => expect(client.getSnapshot().state?.running).not.toBeNull());
    const state = client.getSnapshot().state!;
    const turn = { conversationId: state.conversationId, operationId: state.running!.operationId, generation: state.running!.generation! };
    const entered = deferred<void>();
    const release = deferred<void>();
    const read = fixture.store.read.bind(fixture.store);
    vi.spyOn(fixture.store, 'read').mockImplementationOnce(async (id) => { entered.resolve(); await release.promise; return read(id); });
    // 会話の区間を読取で止めている間に中断し、止めを解いた後に本文が配送されないことを確かめる。
    const refreshing = fixture.conversations.refresh(turn.conversationId);
    await entered.promise;
    const controller = new AbortController();
    const interrupted = fixture.conversations.progress(turn, { kind: 'turn_text', message: '本文を配送しない' }, controller.signal);
    controller.abort();
    release.resolve();
    await Promise.all([refreshing, interrupted]);
    await fixture.conversations.progress(turn, { kind: 'turn_text', message: '中断していない本文' }, new AbortController().signal);
    await waitFor(() => expect(outputs).toHaveBeenCalledWith(expect.objectContaining({ kind: 'turn_text', message: '中断していない本文' })));
    expect(outputs.mock.calls.flatMap(([output]) => output.kind === 'turn_text' ? [output.message] : [])).toEqual(['中断していない本文']);
  } finally { finish.resolve(); await fixture.settled(); }
});

it('suppresses patrol text while showing its Bash description and elapsed time on the connected screen', async () => {
  const finish = deferred<void>();
  const goal: Goal = { ...goalRecord(), executionStatus: 'active' };
  saveGoal(goal);
  const call = vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: '見回りの途中の文' } });
    options.onStream!({ type: 'tool_use', data: { id: 'patrol', tool: 'Bash', input: { description: '見回りの状態を調べる' } } });
    await finish.promise;
    options.onStream!({ type: 'text', data: { text: '見回りの終了前の文' } });
    return { persona: 'manager', status: 'done', content: '', timestamp: new Date(), structuredOutput: { message: 'Patrol final reply', summary: null } };
  });
  const executor = createManagerTurnExecutor(repository, { ctx: { providerType: 'mock', lang: 'en', model: undefined,
    provider: makeProvider({ setup: () => ({ call }) }) }, strategy: { systemPrompt: 'manager' } });
  doubles.resolve.mockResolvedValue({ provider: 'mock', model: null, language: 'en', contextKey: 'patrol-text', executor });
  const outputs = vi.fn(); client.onOutput(outputs);
  await client.connect(); await complete();
  const app = await snapshotView();
  try {
    expect(await fixture.dispatcher.accept({ conversationId: client.getSnapshot().state!.conversationId,
      eventId: randomUUID(), requestId: randomUUID(), source: 'daemon', occurredAt: new Date().toISOString(),
      event: { kind: 'patrol', repositoryDirectory: repository, goalIds: [goal.id] } })).toMatchObject({ kind: 'accepted' });
    await waitFor(() => expect(call).toHaveBeenCalledOnce());
    await waitFor(() => {
      const row = app.lastFrame()!.split('\n').find((line) => line.includes('見回りの状態を調べる'));
      expect(row).toBeDefined();
      expect(row).toMatch(/\b\d+s\b/u);
    });
    finish.resolve(); await fixture.settled();
    await waitFor(() => expect(app.lastFrame()).toContain('Patrol final reply'));
    const transcript = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
    for (const message of ['見回りの途中の文', '見回りの終了前の文']) {
      expect(outputs.mock.calls.map(([output]) => output.message)).not.toContain(message);
      expect(transcript.map((entry) => entry.content)).not.toContain(message);
    }
  } finally { finish.resolve(); await fixture.settled(); }
});

it('keeps already displayed text but suppresses buffered and late text after interruption of the same turn', async () => {
  const finish = deferred<void>();
  const call = vi.fn<ProviderAgent['call']>(async (_prompt, options) => {
    options.onStream!({ type: 'text', data: { text: '中断前に表示する文' } });
    options.onStream!({ type: 'tool_use', data: { id: 'before', tool: 'Bash', input: {} } });
    options.onStream!({ type: 'text', data: { text: '中断時に未確定の文' } });
    await finish.promise;
    options.onStream!({ type: 'tool_use', data: { id: 'after', tool: 'Read', input: {} } });
    options.onStream!({ type: 'text', data: { text: '中断後に届く文' } });
    return { persona: 'manager', status: 'done', content: '', timestamp: new Date(), structuredOutput: { message: 'Cancelled final reply', summary: null } };
  });
  const executor = createManagerTurnExecutor(repository, { ctx: { providerType: 'mock', lang: 'en', model: undefined,
    provider: makeProvider({ setup: () => ({ call }) }) }, strategy: { systemPrompt: 'manager' } });
  doubles.resolve.mockResolvedValue({ provider: 'mock', model: null, language: 'en', contextKey: 'interrupt-text', executor });
  const outputs = vi.fn(); client.onOutput(outputs);
  await client.connect(); await complete();
  const app = await snapshotView();
  const transcript = () => vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
  try {
    expect(await client.submit({ kind: 'message', text: 'Interrupt the running turn' })).toMatchObject({ kind: 'accepted' });
    await waitFor(() => expect(transcript()).toContainEqual({ role: 'thinking', content: '中断前に表示する文' }));
    const running = client.getSnapshot().state!.running!;
    expect(await client.submit({ kind: 'abort_turn', operationId: running.operationId, generation: running.generation! })).toMatchObject({ kind: 'accepted' });
    const deliveredBefore = outputs.mock.calls.length;
    finish.resolve(); await fixture.settled();
    await waitFor(() => expect(client.getSnapshot().state?.running).toBeNull());
    expect(transcript()).toContainEqual({ role: 'thinking', content: '中断前に表示する文' });
    for (const message of ['中断時に未確定の文', '中断後に届く文', 'Cancelled final reply']) {
      expect(transcript().map((entry) => entry.content)).not.toContain(message);
      expect(outputs.mock.calls.slice(deliveredBefore).map(([output]) => output.message)).not.toContain(message);
    }
    expect(app.lastFrame()).toContain('中断前に表示する文');
  } finally { finish.resolve(); await fixture.settled(); }
});

it('displays next-turn text once after an interrupted turn on the same FIFO connection', async () => {
  const finishFirst = deferred<void>();
  const emitText = deferred<void>();
  const finishNext = deferred<void>();
  const message = '次のターンを調べています。';
  execute.mockImplementationOnce(async (input) => {
    input.onText!('中断前に表示する文');
    await finishFirst.promise;
    return { message: 'Interrupted reply', summary: null, sessionId: 'session', assignment: input.assignment };
  });
  execute.mockImplementationOnce(async (input) => {
    await emitText.promise;
    input.onText!(message);
    await finishNext.promise;
    return { message: 'Next turn completed', summary: null, sessionId: 'session', assignment: input.assignment };
  });
  const outputs = vi.fn(); client.onOutput(outputs);
  await client.connect(); await complete();
  const app = await snapshotView();
  const transcript = () => vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
  const textEntries = () => transcript().filter((entry) => entry.role === 'thinking' && entry.content === message);
  try {
    await client.submit({ kind: 'message', text: 'Start the first turn' });
    await waitFor(() => {
      expect(client.getSnapshot().state?.running).not.toBeNull();
      expect(transcript()).toContainEqual({ role: 'thinking', content: '中断前に表示する文' });
    });
    const first = client.getSnapshot().state!.running!;
    expect(await client.submit({ kind: 'abort_turn', operationId: first.operationId, generation: first.generation! })).toMatchObject({ kind: 'accepted' });
    finishFirst.resolve(); await fixture.settled();
    await waitFor(() => expect(client.getSnapshot().state).toMatchObject({ running: null, interrupted: true }));
    await waitFor(() => expect(app.lastFrame()).toContain('Turn interrupted'));

    const accepted = await client.submit({ kind: 'message', text: 'Start the next turn' });
    expect(accepted.kind).toBe('accepted');
    if (accepted.kind !== 'accepted') throw new Error('Turn was not accepted');
    await waitFor(() => expect(client.getSnapshot().state?.running?.operationId).toBe(accepted.operationId));
    emitText.resolve();
    await waitFor(() => expect(outputs).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'turn_text', operationId: accepted.operationId, message,
    })));
    await waitFor(() => expect(textEntries()).toEqual([{ role: 'thinking', content: message }]));
    await waitFor(() => expect(client.getSnapshot().state?.running?.operationId).toBe(accepted.operationId));
    expect(textEntries()).toHaveLength(1);
    finishNext.resolve(); await fixture.settled();
    await waitFor(() => expect(app.lastFrame()).toContain('Next turn completed'));
    expect(textEntries()).toHaveLength(1);
    expect(transcript()).toContainEqual({ role: 'thinking', content: '中断前に表示する文' });
    expect(transcript().findIndex((entry) => entry.content === message))
      .toBeLessThan(transcript().findIndex((entry) => entry.content === 'Next turn completed'));
  } finally {
    finishFirst.resolve(); emitText.resolve(); finishNext.resolve(); await fixture.settled();
  }
});

it.each([false, true])('preserves next-turn text while settling with a snapshot before text delivery=%s', async (refreshBeforeText) => {
  const finishFirst = deferred<void>();
  const emitText = deferred<void>();
  const finishNext = deferred<void>();
  const deliveringText = deferred<void>();
  const releaseText = deferred<void>();
  const finished = deferred<void>();
  const message = '次のターンを調べています。';
  execute.mockImplementationOnce(async (input) => {
    input.onText!('中断前に表示する文');
    await finishFirst.promise;
    return { message: 'Interrupted reply', summary: null, sessionId: 'session', assignment: input.assignment };
  });
  execute.mockImplementationOnce(async (input) => {
    await emitText.promise;
    input.onText!(message);
    await finishNext.promise;
    return { message: 'Next turn completed', summary: null, sessionId: 'session', assignment: input.assignment };
  });
  const outputs = vi.fn(); client.onOutput(outputs);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  const transcript = () => vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
  const replyAndProgressEntries = () => transcript().filter((entry) => entry.role === 'assistant' || entry.role === 'thinking');
  await waitFor(() => expect(replyAndProgressEntries()).toHaveLength(1));
  const initialEntries = [...replyAndProgressEntries()];
  const id = client.getSnapshot().state!.conversationId;
  const readState = async () => {
    const read = await fixture.dispatcher.snapshot(id);
    try {
      for await (const item of read.items) {
        if (item.kind === 'state') return { operationId: read.operationId, state: item.state };
      }
      throw new Error('Snapshot state was not delivered');
    } finally { read.cancel(); }
  };
  try {
    await client.submit({ kind: 'message', text: 'Start the first turn' });
    await waitFor(() => {
      expect(client.getSnapshot().state?.running).not.toBeNull();
      expect(replyAndProgressEntries()).toEqual([...initialEntries, { role: 'thinking', content: '中断前に表示する文' }]);
    });
    const first = client.getSnapshot().state!.running!;
    expect(await client.submit({ kind: 'abort_turn', operationId: first.operationId, generation: first.generation! })).toMatchObject({ kind: 'accepted' });
    finishFirst.resolve(); await fixture.settled();
    await waitFor(() => expect(client.getSnapshot().state).toMatchObject({ running: null, interrupted: true }));
    await waitFor(() => expect(app.lastFrame()).toContain('Turn interrupted'));
    expect((await readState()).state).toMatchObject({ running: null, interrupted: true });

    const deliver = service.deliver.bind(service);
    vi.spyOn(service, 'deliver').mockImplementation(async (conversationId, output, version, signal) => {
      if (output.kind === 'turn_text' && output.message === message) {
        deliveringText.resolve();
        await releaseText.promise;
      }
      await deliver(conversationId, output, version, signal);
    });
    const post = fixture.dispatcher.post.bind(fixture.dispatcher);
    vi.spyOn(fixture.dispatcher, 'post').mockImplementation((event) => {
      const pending = post(event);
      if (event.kind === 'turn_finished') finished.resolve();
      return pending;
    });
    const apply = vi.spyOn(fixture.conversations, 'apply');
    const accepted = await client.submit({ kind: 'message', text: 'Start the next turn' });
    expect(accepted.kind).toBe('accepted');
    if (accepted.kind !== 'accepted') throw new Error('Turn was not accepted');
    await waitFor(() => expect(client.getSnapshot().state).toMatchObject({
      running: { operationId: accepted.operationId }, interrupted: false,
    }));
    const started = await readState();
    expect(started.operationId).toBe(accepted.operationId);
    emitText.resolve();
    await deliveringText.promise;
    finishNext.resolve();
    await finished.promise;
    const settling = await readState();
    expect(settling).toMatchObject({ operationId: accepted.operationId, state: { running: { operationId: accepted.operationId } } });
    expect(apply).not.toHaveBeenCalled();
    expect(outputs).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'turn_text', message }));
    expect(replyAndProgressEntries()).toEqual([...initialEntries, { role: 'thinking', content: '中断前に表示する文' }]);
    if (refreshBeforeText) await refreshSnapshot(client, connections[0]!);
    const beforeText = client.getSnapshot().state!;
    releaseText.resolve();
    await waitFor(() => expect(outputs).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'turn_text', operationId: accepted.operationId, message,
    })));
    await fixture.settled();
    await waitFor(() => expect(app.lastFrame()).toContain('Next turn completed'));
    if (!refreshBeforeText) await refreshSnapshot(client, connections[0]!);
    expect({
      startedInterrupted: started.state.interrupted,
      settlingInterrupted: settling.state.interrupted,
      clientBeforeText: { operationId: beforeText.running?.operationId ?? null, interrupted: beforeText.interrupted },
      entries: replyAndProgressEntries(),
    }).toEqual({
      startedInterrupted: false,
      settlingInterrupted: false,
      clientBeforeText: { operationId: accepted.operationId, interrupted: false },
      entries: [
        ...initialEntries,
        { role: 'thinking', content: '中断前に表示する文' },
        { role: 'thinking', content: message },
        { role: 'assistant', content: 'Next turn completed' },
      ],
    });
    expect(outputs.mock.calls.filter(([output]) => output.kind === 'turn_text' && output.message === message)).toHaveLength(1);
    expect(client.getSnapshot().state).toMatchObject({ running: null, interrupted: false });
  } finally {
    finishFirst.resolve(); emitText.resolve(); finishNext.resolve(); releaseText.resolve(); await fixture.settled();
  }
});

it('restores current activity for a late TUI and after reconnect, then forgets it when the turn ends', async () => {
  const finish = deferred<void>();
  execute.mockImplementationOnce(async (input) => {
    input.onActivity!({ kind: 'thinking' });
    input.onActivity!({ kind: 'tool', tool: 'ReconnectTool' });
    await finish.promise;
    return { message: 'Reconnected turn completed', summary: null, sessionId: 'session', assignment: input.assignment };
  });
  const connections = observeIpcConnections();
  const firstOutputs = vi.fn();
  client.onOutput(firstOutputs);
  await client.connect(); await complete();
  const beforeTurn = Date.now();
  await client.submit({ kind: 'message', text: 'Start before attaching' });
  await fixture.executing(1);
  await waitFor(() => expect(firstOutputs).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'activity', activity: { kind: 'tool', tool: 'ReconnectTool' },
  })));
  await waitFor(() => expect(client.getSnapshot().state?.running?.startedAt).toBeGreaterThanOrEqual(beforeTurn));
  const startedAt = client.getSnapshot().state!.running!.startedAt;
  expect(startedAt).toBeLessThanOrEqual(Date.now());
  client.close();
  client = new ConversationIpcClient(assignment, { provider: 'mock' });
  const outputs = vi.fn();
  client.onOutput(outputs);
  const activities = () => outputs.mock.calls.map(([output]) => output).filter((output) => output.kind === 'activity');
  try {
    await client.connect(); await complete();
    expect(client.getSnapshot().state?.running?.startedAt).toBe(startedAt);
    await waitFor(() => expect(activities()).toHaveLength(1));
    expect(activities()[0]).toMatchObject({ activity: { kind: 'tool', tool: 'ReconnectTool' } });
    // 接続完了後にマウントしても、初期配送の現在値を表示できる。
    const app = await snapshotView();
    await waitFor(() => expect(app.lastFrame()).toContain('ReconnectTool'));
    await client.refresh(); await complete();
    expect(client.getSnapshot().state?.running?.startedAt).toBe(startedAt);
    expect(activities()).toHaveLength(1);
    connections[1]!.socket.destroy();
    await waitFor(() => expect(activities()).toHaveLength(2));
    await waitFor(() => {
      expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' });
      expect(client.getSnapshot().state?.running?.startedAt).toBe(startedAt);
      expect(app.lastFrame()).toContain('ReconnectTool');
    });
    finish.resolve();
    await fixture.settled();
    await waitFor(() => {
      expect(app.lastFrame()).toContain('Reconnected turn completed');
      expect(app.lastFrame()).not.toContain('ReconnectTool');
    });
    connections[2]!.socket.destroy();
    await waitFor(() => expect(connections).toHaveLength(4));
    await waitFor(() => expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' }));
    expect(activities()).toHaveLength(2);
    expect(app.lastFrame()).not.toContain('ReconnectTool');
  } finally { finish.resolve(); await fixture.settled(); }
});

it('restores cached activity after an initial transfer fails and a snapshot retry succeeds', async () => {
  const finish = deferred<void>();
  execute.mockImplementationOnce(async (input) => {
    input.onActivity!({ kind: 'tool', tool: 'RetriedTool' });
    await finish.promise;
    return { message: 'Retried turn completed', summary: null, sessionId: 'session', assignment: input.assignment };
  });
  const originalOutputs = vi.fn();
  client.onOutput(originalOutputs);
  await client.connect(); await complete();
  await client.submit({ kind: 'message', text: 'Start before failed attachment' });
  try {
    await waitFor(() => expect(originalOutputs).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'activity', activity: { kind: 'tool', tool: 'RetriedTool' },
    })));
    client.close();
    const write = frames.writeConversationFrame;
    let failed = false;
    vi.spyOn(frames, 'writeConversationFrame').mockImplementation(async (socket, value) => {
      const envelope = value as { output?: { kind: string } };
      if (!failed && envelope.output?.kind === 'transfer_end') {
        failed = true;
        throw new Error('Initial snapshot write failed');
      }
      return write(socket, value);
    });
    client = new ConversationIpcClient(assignment, { provider: 'mock' });
    const outputs = vi.fn();
    client.onOutput(outputs);
    await client.connect();
    await waitFor(() => expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'incomplete' }));
    expect(outputs).not.toHaveBeenCalled();
    await client.refresh(); await complete();
    await waitFor(() => expect(outputs).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      kind: 'activity', activity: { kind: 'tool', tool: 'RetriedTool' },
    })));
    const app = await snapshotView();
    await waitFor(() => expect(app.lastFrame()).toContain('RetriedTool'));
    await client.refresh(); await complete();
    expect(outputs).toHaveBeenCalledOnce();
    finish.resolve();
    await fixture.settled();
    await waitFor(() => {
      expect(app.lastFrame()).toContain('Retried turn completed');
      expect(app.lastFrame()).not.toContain('RetriedTool');
    });
  } finally { finish.resolve(); await fixture.settled(); }
});

it('shows a goal event reply once while connected and does not copy it to workLog', async () => {
  const goal = goalRecord();
  saveGoal(goal);
  const message = 'Goal event reply';
  execute.mockResolvedValueOnce({ message, summary: null, sessionId: 'event-session', assignment });
  const connections = observeIpcConnections();
  const outputs = vi.fn();
  client.onOutput(outputs);
  await client.connect(); await complete();
  await snapshotView();
  const observation = connections[0]!;
  const previous = observation.snapshots.length;
  const refreshMarker = 'Goal notification after connecting';
  // スナップショットの転送と、その内容の画面への反映を両方待つための通知。
  saveGoal({ ...goal, notifications: [{ id: randomUUID(), kind: 'custom', body: refreshMarker, recordedAt: new Date().toISOString() }] });

  expect(await fixture.dispatcher.accept({ eventId: randomUUID(), requestId: randomUUID(),
    conversationId: conversationRecord(repository).id, source: 'daemon', occurredAt: new Date().toISOString(),
    event: { kind: 'goal_registered', repositoryDirectory: repository, goalId: goal.id } })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  await waitFor(() => expect(outputs).toHaveBeenCalledWith(expect.objectContaining({ kind: 'result', result: { kind: 'reply', message } })));
  await waitFor(() => {
    expect(observation.snapshots.length).toBeGreaterThan(previous);
    expect(observation.snapshots.at(-1)!.complete).toBe(true);
  });
  await waitFor(() => {
    const entries = vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries;
    expect(entries.some((entry) => entry.content.includes(refreshMarker))).toBe(true);
    expect(entries.filter((entry) => entry.content.includes(message))).toHaveLength(1);
  });
  expect((await new GoalStore(repository).get(goal.id)).workLog).toEqual([]);
  expect(execute).toHaveBeenCalledOnce();
});

it.each([
  { size: 'short', text: 'Keep reading while this request is admitted' },
  { size: 'larger than an input batch', text: 'x'.repeat(16 * 1024) },
])('starts both snapshots independently while a $size message response is pending', async ({ text }) => {
  const second = new ConversationIpcClient(assignment, { provider: 'mock' });
  const pendingReads: Promise<SnapshotRead>[] = [];
  try {
    await client.connect(); await complete(); await second.connect();
    await vi.waitFor(() => expect(second.getSnapshot().readStatus).toBe('complete'));
    const released = gate(); const submitted = gate(); const readsEntered = gate();
    let reads = 0;
    vi.spyOn(service, 'submit').mockImplementationOnce(async () => {
      submitted.release(); await released.promise;
      return { kind: 'accepted', operationId: randomUUID() };
    });
    const snapshot = service.snapshot.bind(service);
    vi.spyOn(service, 'snapshot').mockImplementation((id, request) => {
      const reading = snapshot(id, request).then(async (read) => {
        if (++reads >= 2) readsEntered.release();
        await released.promise; return read;
      });
      pendingReads.push(reading); return reading;
    });
    try {
      const message = client.submit({ kind: 'message', text });
      await submitted.promise;
      const snapshots = [client.refresh(), second.refresh()];
      await readsEntered.promise;
      released.release();
      await expect(Promise.all([message, ...snapshots])).resolves.toEqual([
        { kind: 'accepted', operationId: expect.any(String) }, undefined, undefined,
      ]);
    } finally { released.release(); }
    await complete();
    expect(second.getSnapshot().connection).toBe('connected');
  } finally { await Promise.allSettled(pendingReads); second.close(); }
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function heldRead(read: SnapshotRead, entered: ReturnType<typeof gate>, released: ReturnType<typeof gate>): SnapshotRead {
  return { ...read, items: (async function* () {
    let held = false;
    for await (const item of read.items) {
      yield item;
      if (!held) { held = true; entered.release(); await released.promise; }
    }
    if (!held) { entered.release(); await released.promise; }
  })() };
}

function captureAndStopPolling() {
  const intervals = vi.spyOn(globalThis, 'setInterval');
  return async () => {
    await vi.waitFor(() => expect(intervals.mock.calls.some(([, milliseconds]) => milliseconds === 500)).toBe(true));
    for (const [index, [, milliseconds]] of intervals.mock.calls.entries()) {
      if (milliseconds === 500) clearInterval(intervals.mock.results[index]!.value as ReturnType<typeof setInterval>);
    }
  };
}

it('connects to the current daemon when the previous daemon stops during assignment resolution', async () => {
  client.close();
  let expired = false;
  let restarted = false;
  const port = createTuiConversationPort(directory, { deliver: async () => ({ kind: 'unavailable', reason: 'IPC only' }) });
  doubles.ensure.mockImplementationOnce(async () => {
    if (expired) {
      await writeDaemonOwner(directory, owner);
      server = await createConversationIpcServer(directory, owner, service);
      restarted = true;
    }
    const socket = await connectConversationIpc(directory, owner);
    if (socket === undefined) throw new Error('Daemon IPC readiness failed');
    return socket;
  });
  client = new ConversationIpcClient(assignment, undefined, { reconnect: false, port: { ...port, async resolve(selected) {
    const resolved = await port.resolve(selected);
    await server.close();
    await removeDaemonOwner(directory, owner, new AbortController().signal);
    expired = true;
    return resolved;
  } } });
  try {
    await client.connect();
    await complete();
    expect(client.getSnapshot()).toMatchObject({ connection: 'connected', state: { proposals: [{ revision: 4 }] } });
    expect(execute).not.toHaveBeenCalled();
  } finally {
    if (expired && !restarted) {
      await writeDaemonOwner(directory, owner);
      server = await createConversationIpcServer(directory, owner, service);
    }
  }
});

it('rejects an unsolicited summary and preserves the pending proposal during ordinary TUI consultation', async () => {
  const summary = { objective: 'Unsolicited proposal', outOfScope: [], acceptanceCriteria: ['done'], constraints: [] };
  const generate = vi.fn(async (_input: ManagerTurnInput) => ({ message: 'Use /make-goal', summary,
    proposalAction: { kind: 'create' as const }, sessionId: 'session', assignment }));
  doubles.resolve.mockResolvedValue({ provider: 'mock', model: null, language: 'en', contextKey: 'test', executor: { execute: generate } });
  const registration = vi.spyOn(goalService, 'registerReservedGoal');
  await client.connect(); await complete();
  const app = render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment, initialDiagnostics: [], onExit() {} }));
  await waitFor(() => expect(app.lastFrame()).toContain('CSV出力'));
  const submissions = vi.spyOn(client, 'submit');

  app.stdin.write('\x1b[200~We have agreed\x1b[201~');
  await waitFor(() => expect(app.lastFrame()).toContain('❯ We have agreed'));
  app.stdin.write('\r');
  await waitFor(() => expect(submissions).toHaveBeenCalledWith({ kind: 'message', text: 'We have agreed' }, expect.any(Function)));
  await submissions.mock.results.at(-1)!.value;
  await fixture.settled();

  await waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.conversation.invalid_input', 'en')));
  expect(app.lastFrame()).not.toContain(summary.objective);
  const record = conversationRecord(repository);
  expect(client.getSnapshot().state).toMatchObject({ proposals: record.proposals, approvals: [], running: null });
  expect((await new ConversationStateStore(directory).read(record.id))?.record).toMatchObject({ proposals: record.proposals, approvals: [] });
  expect((await new GoalStore(repository).list()).goals).toEqual([]);
  expect(registration).not.toHaveBeenCalled();
});

function confirmApprovalWithoutIssue(app: ReturnType<typeof render>): void {
  app.stdin.write('\x1b[A');
  app.stdin.write('\r');
  app.stdin.write('\r');
}

it('revises with /make-goal and registers only the updated proposal after confirming the Issue choice on the same screen', async () => {
  const outputs: unknown[] = []; client.onOutput((output) => outputs.push(output));
  const summary = { objective: 'Replacement JSON export', outOfScope: ['CSV'], acceptanceCriteria: ['JSON exists'], constraints: [] };
  const original = conversationRecord(repository).proposals[0]!;
  const generate = vi.fn(async (_input: ManagerTurnInput) => ({ message: 'Replacement ready', summary,
    proposalAction: { kind: 'revise' as const, proposalId: original.proposalId, revision: original.revision }, sessionId: 'session', assignment }));
  doubles.resolve.mockResolvedValue({ provider: 'mock', model: null, language: 'en', contextKey: 'test', executor: { execute: generate } });
  const registration = vi.spyOn(goalService, 'registerReservedGoal');
  await client.connect(); await complete();
  const app = render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment, initialDiagnostics: [], onExit() {} }));
  await waitFor(() => expect(app.lastFrame()).toContain('CSV出力'));
  const submissions = vi.spyOn(client, 'submit');
  let draft = '';
  for (const character of '/make-goal') {
    draft += character;
    app.stdin.write(character);
    await waitFor(() => expect(app.lastFrame()).toContain('❯ ' + draft));
  }
  app.stdin.write('\r');
  await waitFor(() => expect(submissions.mock.calls.map(([command]) => command)).toEqual([
    { kind: 'message', text: getLabel('manager.goSummaryRequest', 'en'), display: false, requestProposal: true, goalProposalRequest: { mode: 'single' } },
  ]));
  await expect(submissions.mock.results[0]!.value).resolves.toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  expect(generate).toHaveBeenCalledOnce();
  await waitFor(() => expect(outputs).toContainEqual(expect.objectContaining({ kind: 'result', result: { kind: 'reply', message: 'Replacement ready' } })));
  await waitFor(() => {
    expect(client.getSnapshot().state).toMatchObject({ proposals: [{ revision: 5, summary }], approvals: [], running: null });
    const frame = stripAnsi(app.lastFrame()!);
    const objectiveLabel = getLabel('manager.summary.objective', 'en');
    expect(frame.split(`${objectiveLabel}: ${summary.objective}`)).toHaveLength(2);
    expect(frame.split(`${objectiveLabel}: CSV出力`)).toHaveLength(2);
    expect(frame.split('\n').find((row) => row.startsWith('│') && row.includes(summary.objective))).toBeDefined();
  });
  const record = conversationRecord(repository);
  expect((await new ConversationStateStore(directory).read(record.id))?.record).toMatchObject({
    proposals: [{ revision: 5, summary }], approvals: [], running: null,
  });
  const proposalId = client.getSnapshot().state!.proposals[0]!.proposalId;
  expect(proposalId).toBe(record.proposals[0]!.proposalId);
  expect((await new ConversationStateStore(directory).read(record.id))!.record.proposals[0]!.proposalId).toBe(proposalId);
  expect(humanTurnText(generate.mock.calls[0]![0].prompt)).toBe(getLabel('manager.goSummaryRequest', 'en'));
  expect(registration).not.toHaveBeenCalled();
  expect((await new GoalStore(repository).list()).goals).toEqual([]);
  registration.mockImplementation(async ({ id, objective, outOfScope, acceptanceCriteria, constraints }) => {
    const goal = { ...goalRecord(), id, objective, outOfScope, acceptanceCriteria, constraints }; saveGoal(goal); return goal;
  });
  confirmApprovalWithoutIssue(app);
  await waitFor(async () => expect(((await new ConversationStateStore(directory).read(record.id))?.record?.approvals[0] ?? null))
    .toMatchObject({ proposalId, revision: 5, state: 'registered' }));
  const receipt = ((await new ConversationStateStore(directory).read(record.id))?.record!.approvals[0] ?? null)!;
  if (!('goalId' in receipt)) throw new Error('Expected a manager registration receipt');
  const goals = (await new GoalStore(repository).list()).goals;
  expect(goals).toHaveLength(1);
  expect(await new GoalStore(repository).get(receipt.goalId)).toMatchObject(summary);
  expect(registration).toHaveBeenCalledOnce();
});

it.each(['response', 'transfer'] as const)('approves the displayed proposal once while a background %s is held', async (phase) => {
  const connection = vi.spyOn(net.Socket.prototype, 'write');
  await client.connect(); await complete();
  const entered = gate(); const released = gate();
  const snapshot = service.snapshot.bind(service);
  vi.spyOn(service, 'snapshot').mockImplementation(async (id, request) => {
    const read = await snapshot(id);
    if (phase === 'transfer') { const held = heldRead(read, entered, released); request?.enqueueSnapshot?.(held); return held; }
    entered.release(); await released.promise; request?.enqueueSnapshot?.(read); return read;
  });
  const registration = vi.spyOn(goalService, 'registerReservedGoal').mockImplementation(async ({ id, objective, outOfScope, acceptanceCriteria, constraints }) => {
    const goal = { ...goalRecord(), id, objective, outOfScope, acceptanceCriteria, constraints }; saveGoal(goal); return goal;
  });
  const app = render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment, initialDiagnostics: [], onExit() {} }));
  await waitFor(() => {
    expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' });
    expect(app.lastFrame()).not.toContain(getLabel('manager.conversation.reading', 'en'));
    expect(app.lastFrame()).not.toContain(getLabel('manager.conversation.incomplete', 'en'));
    expect(app.lastFrame()!.replace(/\s/gu, '')).toContain(getLabel('manager.summaryInputHint', 'en').replace(/\s/gu, ''));
  });
  const submissions = vi.spyOn(client, 'submit');
  const refreshing = client.refresh();
  try {
    await entered.promise;
    await waitFor(() => expect(service.snapshot).toHaveBeenCalled());
    expect.soft(app.lastFrame()).not.toContain(getLabel('manager.conversation.reading', 'en'));
    expect.soft(app.lastFrame()!.replace(/\s/gu, '')).toContain(getLabel('manager.summaryInputHint', 'en').replace(/\s/gu, ''));
    confirmApprovalWithoutIssue(app);
    await waitFor(() => expect(submissions.mock.calls.map(([command]) => command)).toEqual([
      { kind: 'approve_summary', createIssue: false, proposalId: conversationRecord(repository).proposals[0]!.proposalId, revision: 4, conversationId: conversationRecord(repository).id },
    ]));
    expect(connection.mock.calls.filter(([bytes]) => String(bytes).includes('"kind":"approve_summary"'))).toHaveLength(1);
    const record = conversationRecord(repository);
    await waitFor(async () => expect(((await new ConversationStateStore(directory).read(record.id))?.record?.approvals[0] ?? null))
      .toMatchObject({ revision: 4, state: 'registered' }));
    let answered = false;
    const submitted = (submissions.mock.results[0]!.value as Promise<unknown>).then((value) => { answered = true; return value; });
    if (phase === 'transfer') {
      // 応答も同じ接続の FIFO に積まれるため、送り始めた読取が終わるまで受理の応答は届かない。
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(answered).toBe(false);
    }
    released.release();
    expect(await submitted).toMatchObject({ kind: 'accepted' });
    expect(registration).toHaveBeenCalledOnce();
  } finally { released.release(); await refreshing.catch(() => {}); app.unmount(); }
});

it('does not send approval before the initial transfer ends and enables it on the same screen after completion', async () => {
  const entered = gate(); const released = gate();
  const open = service.open.bind(service);
  vi.spyOn(service, 'open').mockImplementation(async (...args) => {
    return open(args[0], args[1], (read, attachmentId) => args[2]?.(heldRead(read, entered, released), attachmentId));
  });
  await client.connect();
  const app = render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment, initialDiagnostics: [], onExit() {} }));
  const submissions = vi.spyOn(client, 'submit');
  try {
    await entered.promise;
    await waitFor(() => {
      expect(app.lastFrame()).toContain('CSV出力');
      expect(app.lastFrame()).toContain(getLabel('manager.conversation.reading', 'en'));
    });
    confirmApprovalWithoutIssue(app);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(submissions).not.toHaveBeenCalled();
    expect(client.getSnapshot().readStatus).not.toBe('complete');
    released.release(); await complete();
    await waitFor(() => {
    expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' });
    expect(app.lastFrame()).not.toContain(getLabel('manager.conversation.reading', 'en'));
    expect(app.lastFrame()).not.toContain(getLabel('manager.conversation.incomplete', 'en'));
    expect(app.lastFrame()!.replace(/\s/gu, '')).toContain(getLabel('manager.summaryInputHint', 'en').replace(/\s/gu, ''));
  });
    confirmApprovalWithoutIssue(app);
    await waitFor(() => expect(submissions).toHaveBeenCalledOnce());
    expect(submissions.mock.calls[0]![0]).toEqual({ kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      revision: 4, conversationId: conversationRecord(repository).id });
    expect(await submissions.mock.results[0]!.value).toMatchObject({ kind: 'accepted' });
  } finally { released.release(); app.unmount(); }
});

it.each(['read failure', 'disconnect'] as const)('blocks approval after a background %s until a fresh transfer completes on the same screen', async (failure) => {
  const connection = vi.spyOn(net.Socket.prototype, 'write');
  await client.connect(); await complete();
  const app = render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment, initialDiagnostics: [], onExit() {} }));
  await waitFor(() => {
    expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' });
    expect(app.lastFrame()).not.toContain(getLabel('manager.conversation.reading', 'en'));
    expect(app.lastFrame()).not.toContain(getLabel('manager.conversation.incomplete', 'en'));
    expect(app.lastFrame()!.replace(/\s/gu, '')).toContain(getLabel('manager.summaryInputHint', 'en').replace(/\s/gu, ''));
  });
  const submissions = vi.spyOn(client, 'submit');
  const entered = gate(); const released = gate();
  let refreshing: Promise<void> | undefined;
  try {
    if (failure === 'read failure') {
      const goal = goalRecord(); saveGoal(goal);
      writeFileSync(join(repository, '.takt', 'goals', goal.id, 'goal.json'), '{broken');
      await Promise.allSettled([client.refresh()]);
      await waitFor(() => expect(client.getSnapshot().readStatus).toBe('incomplete'));
      saveGoal(goal);
      const snapshot = service.snapshot.bind(service);
      vi.spyOn(service, 'snapshot').mockImplementation(async (id, request) => {
        const held = heldRead(await snapshot(id), entered, released); request?.enqueueSnapshot?.(held); return held;
      });
      refreshing = client.refresh();
    } else {
      const open = service.open.bind(service);
      vi.spyOn(service, 'open').mockImplementation(async (...args) => {
        return open(args[0], args[1], (read, attachmentId) => args[2]?.(heldRead(read, entered, released), attachmentId));
      });
      const index = connection.mock.calls.findIndex(([bytes]) => String(bytes).includes('"method":"open"'));
      (connection.mock.contexts[index] as net.Socket).destroy();
    }
    await entered.promise;
    await waitFor(() => {
      expect(app.lastFrame()).toContain(getLabel('manager.conversation.reading', 'en'));
      expect(app.lastFrame()).toContain('CSV出力');
    });
    confirmApprovalWithoutIssue(app);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(submissions).not.toHaveBeenCalled();
    expect(client.getSnapshot().readStatus).not.toBe('complete');
    released.release(); await refreshing; await complete();
    await waitFor(() => {
    expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' });
    expect(app.lastFrame()).not.toContain(getLabel('manager.conversation.reading', 'en'));
    expect(app.lastFrame()).not.toContain(getLabel('manager.conversation.incomplete', 'en'));
    expect(app.lastFrame()!.replace(/\s/gu, '')).toContain(getLabel('manager.summaryInputHint', 'en').replace(/\s/gu, ''));
  });
    confirmApprovalWithoutIssue(app);
    await waitFor(() => expect(submissions).toHaveBeenCalledOnce());
    expect(submissions.mock.calls[0]![0]).toEqual({ kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      revision: 4, conversationId: conversationRecord(repository).id });
    expect(await submissions.mock.results[0]!.value).toMatchObject({ kind: 'accepted' });
  } finally { released.release(); await refreshing?.catch(() => {}); app.unmount(); }
});

it.each([
  { kind: 'approve_summary', concurrent: false }, { kind: 'approve_summary', concurrent: true },
  { kind: 'dismiss_summary', concurrent: false }, { kind: 'dismiss_summary', concurrent: true },
] as const)('restores a complete latest proposal after stale $kind (concurrent refresh: $concurrent)', async ({ kind, concurrent }) => {
  const connection = vi.spyOn(net.Socket.prototype, 'write');
  const notifications = gate();
  const open = service.open.bind(service);
  vi.spyOn(service, 'open').mockImplementation((input, delivery, enqueueSnapshot) => open(input, {
    deliver: async (...args) => { await notifications.promise; return delivery.deliver(...args); },
  }, enqueueSnapshot));
  let pending: PendingSummary = { ...conversationRecord(repository).proposals[0]!, revision: 5,
    summary: { objective: 'Latest proposal five', outOfScope: [], acceptanceCriteria: ['Latest accepted'], constraints: [] } };
  doubles.resolve.mockResolvedValue({ provider: 'mock', model: null, language: 'en', contextKey: 'test', executor: {
    execute: async () => ({ message: 'updated', summary: pending.summary,
      proposalAction: { kind: 'revise' as const, proposalId: pending.proposalId, revision: pending.revision - 1 }, sessionId: 'session', assignment }),
  } });
  const registration = vi.spyOn(goalService, 'registerReservedGoal').mockImplementation(async ({ id }) => {
    const goal = { ...goalRecord(), ...pending.summary, id }; saveGoal(goal); return goal;
  });
  const trace: Array<{ kind: string; transferId?: string; requestId?: string }> = [];
  const write = frames.writeConversationFrame;
  vi.spyOn(frames, 'writeConversationFrame').mockImplementation(async (socket, value) => {
    const frame = value as { type: string; requestId?: string; result?: { read?: { transferId: string } }; output?: { kind: string; transferId: string } };
    trace.push({ kind: frame.output?.kind ?? frame.type, requestId: frame.requestId,
      transferId: frame.output?.transferId ?? frame.result?.read?.transferId });
    return write(socket, value);
  });
  const transferFrames = frames.conversationTransferFrames;
  vi.spyOn(frames, 'conversationTransferFrames').mockImplementation((id, metadata, ...args) => {
    const iterator = transferFrames(id, metadata, ...args);
    const stop = iterator.return.bind(iterator);
    iterator.return = (value) => { trace.push({ kind: 'cancel', transferId: metadata.transferId }); return stop(value); };
    return iterator;
  });
  const reads: Array<{ read: SnapshotRead; release(): void }> = [];
  const snapshot = service.snapshot.bind(service);
  let app: ReturnType<typeof render> | undefined;
  try {
    await client.connect(); await complete();
    const intervals = vi.spyOn(globalThis, 'setInterval');
    app = render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment, initialDiagnostics: [], onExit() {} }));
    await waitFor(() => expect(app!.lastFrame()).toContain('CSV出力'));
    // この競合は明示 refresh だけを入力とし、定期 refresh は停止して比較する。
    for (const [index, [, milliseconds]] of intervals.mock.calls.entries()) {
      if (milliseconds === 500) clearInterval(intervals.mock.results[index]!.value as ReturnType<typeof setInterval>);
    }
    const selected = await createTuiConversationPort(directory, { deliver: async () => ({ kind: 'delivered' }) }).resolve(assignment);
    const other = await open(selected, { deliver: async () => ({ kind: 'delivered' }) });
    await other.read.items[Symbol.asyncIterator]().return?.();
    await service.submit({ attachmentId: other.attachmentId, requestId: randomUUID(), speaker: selected.speaker,
      command: { kind: 'message', text: 'Produce the next proposal', requestProposal: true } });
    await waitFor(async () => expect((await fixture.store.read(selected.conversationId))?.record).toMatchObject({
      proposals: [{ revision: pending.revision, summary: pending.summary }], running: null }));
    pending = (await fixture.store.read(selected.conversationId))!.record.proposals[0]!;
    expect(pending.proposalId).toBe(conversationRecord(repository).proposals[0]!.proposalId);
    expect((client.getSnapshot().state?.proposals[0] ?? null)?.revision).toBe(4);
    vi.spyOn(service, 'snapshot').mockImplementation(async (id, request) => {
      const read = await snapshot(id); const wait = gate(); reads.push({ read, release: wait.release });
      await wait.promise; trace.push({ kind: 'snapshot_resolved', transferId: read.transferId }); request?.enqueueSnapshot?.(read); return read;
    });
    const openWrite = connection.mock.calls.findIndex(([bytes]) => String(bytes).includes('"method":"open"'));
    const socket = connection.mock.contexts[openWrite] as net.Socket;
    const submissions = vi.spyOn(client, 'submit');
    const choice = kind === 'approve_summary' ? { createIssue: false } : {};
    if (concurrent) socket.cork();
    if (kind === 'approve_summary') confirmApprovalWithoutIssue(app);
    else app.stdin.write('\r');
    await waitFor(() => expect(submissions).toHaveBeenCalledOnce());
    let refreshed: Promise<void> | undefined;
    if (concurrent) { refreshed = client.refresh(); socket.uncork(); }
    const stale = await submissions.mock.results[0]!.value;
    expect(stale).toMatchObject({ kind: 'error', code: 'stale_summary' });
    refreshed ??= client.refresh();
    await waitFor(() => expect(reads).toHaveLength(1));
    expect((await fixture.store.read(selected.conversationId))?.record).toMatchObject({ proposals: [pending], approvals: [], running: null });
    expect(registration).not.toHaveBeenCalled();
    reads[0]!.release();
    await refreshed;
    await complete();
    await waitFor(() => expect(app!.lastFrame()).toContain(pending.summary.objective));
    expect((client.getSnapshot().state?.proposals[0] ?? null)).toEqual(pending);
    const transferId = reads[0]!.read.transferId;
    const transfer = trace.filter((entry) => entry.transferId === transferId).map(({ kind }) => kind);
    expect(transfer.indexOf('response')).toBeGreaterThanOrEqual(0);
    expect(transfer.indexOf('response')).toBeLessThan(transfer.indexOf('transfer_start'));
    expect(transfer.indexOf('transfer_start')).toBeLessThan(transfer.indexOf('transfer_end'));
    expect(transfer).not.toContain('cancel');
    expect(submissions.mock.calls.map(([command]) => command)).toEqual([{ kind, ...choice, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      revision: 4, conversationId: selected.conversationId }]);
    expect(((await fixture.store.read(selected.conversationId))?.record?.approvals[0] ?? null)).toBeNull();
    expect(registration).not.toHaveBeenCalled();
    expect((await new GoalStore(repository).list()).goals).toEqual([]);
    if (kind === 'approve_summary') confirmApprovalWithoutIssue(app);
    else app.stdin.write('\r');
    await waitFor(() => expect(submissions).toHaveBeenCalledTimes(2));
    expect(submissions.mock.calls[1]![0]).toEqual({ kind, ...choice, proposalId: pending.proposalId, revision: 5, conversationId: selected.conversationId });
    expect(await submissions.mock.results[1]!.value).toMatchObject({ kind: 'accepted' });
    await waitFor(async () => expect((await fixture.store.read(selected.conversationId))?.record).toMatchObject({ proposals: [], running: null }));
    if (kind === 'approve_summary') {
      const receipt = ((await fixture.store.read(selected.conversationId))!.record.approvals[0] ?? null)!;
      if (!('goalId' in receipt)) throw new Error('Expected a manager registration receipt');
      expect(receipt).toMatchObject({ proposalId: pending.proposalId, revision: 5, state: 'registered' });
      expect((await new GoalStore(repository).get(receipt.goalId)).objective).toBe(pending.summary.objective);
      expect(registration).toHaveBeenCalledOnce();
    } else {
      expect((await fixture.store.read(selected.conversationId))?.record.approvals).toEqual([
        { proposalId: pending.proposalId, revision: pending.revision, repositoryDirectory: pending.repositoryDirectory,
          managerId: selected.conversationId, state: 'dismissed' },
      ]);
      expect((await new GoalStore(repository).list()).goals).toEqual([]);
      expect(registration).not.toHaveBeenCalled();
    }
  } finally {
    app?.unmount();
    for (const read of reads) read.release();
    notifications.release();
  }
});
async function displayedSelection(key: string, kind: 'answer' | 'goal') {
  const stopPolling = captureAndStopPolling();
  const component = vi.spyOn(selectionDialog, 'ManagerSelectionDialog');
  const app = render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment,
    initialDiagnostics: [], onExit() {} }));
  await stopPolling();
  let readCompleted = false;
  const unsubscribe = client.subscribe(() => {
    if (client.getSnapshot().readStatus === 'complete') readCompleted = true;
  });
  try {
    app.stdin.write(key);
    await waitFor(() => expect(component.mock.calls.some(([props]) => props.selection.kind === kind)).toBe(true));
    await waitFor(() => expect(readCompleted).toBe(true));
  } finally {
    unsubscribe();
    await stopPolling();
  }
  return { selection: [...component.mock.calls].reverse().find(([props]) => props.selection.kind === kind)![0].selection,
    frame: () => app.lastFrame() };
}

it('re-resolves an invalidated repository attachment into its new workspace without replaying a rejected mutation', async () => {
  await client.connect(); await complete();
  const original = client.getSnapshot().state!.conversationId;
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'Promoted workspace', repositoryDirectories: [repository] });
  assignment = { kind: 'workspace', workspaceId: workspace.id, name: workspace.name, repositoryDirectories: workspace.repositoryDirectories };
  doubles.assignment.mockResolvedValue(assignment);
  const rejected = await client.submit({ kind: 'message', text: 'Do not replay this request' });
  expect(rejected).toMatchObject({ kind: 'error', code: 'invalid_assignment' });
  await complete();
  expect(client.getSnapshot().state?.conversationId).not.toBe(original);
  expect(client.getSnapshot().state?.assignment).toEqual({ kind: 'workspace', workspaceId: assignment.workspaceId });
  expect(client.getSnapshot().items).toContainEqual({ kind: 'assignment', assignment });
  expect(execute).not.toHaveBeenCalled();
  expect(service.attachmentCount).toBe(1);
});

it('retains the corrupt-record diagnostic and incomplete status until a repaired read completes on the same client', async () => {
  const goal = goalRecord();
  saveGoal(goal);
  const file = join(repository, '.takt', 'goals', goal.id, 'goal.json');
  writeFileSync(file, '{broken');
  await client.connect();
  await waitFor(() => expect(client.getSnapshot().readStatus).toBe('incomplete'));
  expect(client.getSnapshot().connection).toBe('connected');
  expect((client.getSnapshot().state?.proposals[0] ?? null)?.revision).toBe(4);
  expect(client.getSnapshot().items).toContainEqual({ kind: 'display_event', event: expect.objectContaining({
    message: expect.stringContaining(file),
  }) });
  saveGoal(goal);
  await client.refresh(); await complete();
  expect(client.getSnapshot().items.filter((item) => item.kind === 'goal')).toEqual([
    { kind: 'goal', goal: { id: goal.id, objective: goal.objective, status: goal.status,
      executionStatus: goal.executionStatus, awaitingHumanMerge: false, repositoryDirectory: repository } },
  ]);
  expect(client.getSnapshot().items.some((item) => item.kind === 'display_event' && item.event.message.includes(file))).toBe(false);
});

it.each([7, 9])('restores every pending constraint for %i large entries through the production receiver', async (count) => {
  const record = conversationRecord(repository);
  (record.proposals[0] ?? null)!.summary.constraints = Array.from({ length: count }, (_, index) => String(index).padEnd(128 * 1024, 'a'));
  writeLegacyConversation(directory, record);
  await client.connect(); await complete();
  expect(client.getSnapshot().state).toMatchObject({ conversationId: record.id, revision: 4, proposals: [record.proposals[0]!] });
  const component = vi.mocked(transcriptView.TranscriptView);
  render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment, initialDiagnostics: [], onExit() {} }));
  await waitFor(() => {
    const entries = component.mock.calls.at(-1)![0].entries.filter((entry) => entry.content.includes((record.proposals[0] ?? null)!.summary.objective));
    expect(entries).toHaveLength(1);
    for (const value of (record.proposals[0] ?? null)!.summary.constraints) expect(entries[0]!.content).toContain(value);
  });
  expect(((await new ConversationStateStore(directory).read(record.id))?.record?.proposals[0] ?? null)).toEqual((record.proposals[0] ?? null));
});

it.each([7, 9])('restores the exact IDs, order and objectives of %i large goals through the production receiver', async (count) => {
  const goals = Array.from({ length: count }, (_, index) => ({ ...goalRecord(),
    id: String(index + 1).padStart(8, '0') + '-1111-4111-8111-111111111111', objective: String(index).padEnd(128 * 1024, 'a') }));
  for (const goal of [...goals].reverse()) saveGoal(goal);
  await client.connect(); await complete();
  expect(client.getSnapshot().items.flatMap((item) => item.kind === 'goal' ? [item.goal] : []))
    .toEqual(goals.map(({ id, objective, status, executionStatus }) => ({ id, objective, status, executionStatus, awaitingHumanMerge: false, repositoryDirectory: repository })));
  const { selection } = await displayedSelection('\x07', 'goal');
  if (selection.kind !== 'goal') throw new Error('Expected goal selection');
  expect(selection.candidates).toEqual(goals.map(({ id, objective, status, executionStatus }) => ({
    id, objective, status, executionStatus, awaitingHumanMerge: false, repositoryDirectory: repository,
  })));
});

it.each([7, 9])('restores every option created by the real question operation for %i large options', async (count) => {
  const goal = goalRecord(); saveGoal(goal);
  const options = Array.from({ length: count }, (_, index) => String(index).padEnd(128 * 1024, 'a'));
  const producer = await askTaktGoalQuestion({ cwd: repository, goalId: goal.id, body: 'Choose', options }, {}, new AbortController().signal);
  expect(producer.isError).not.toBe(true);
  const saved = (await new GoalStore(repository).get(goal.id)).questions![0]!;
  await client.connect(); await complete();
  expect(client.getSnapshot().items.filter((item) => item.kind === 'inquiry')).toEqual([{ kind: 'inquiry', inquiry: {
    target: { goalId: goal.id, repositoryDirectory: repository }, question: saved, objective: goal.objective,
  } }]);
  const { selection } = await displayedSelection('\x12', 'answer');
  if (selection.kind !== 'answer') throw new Error('Expected inquiry selection');
  expect(selection.candidates).toEqual([{ goalId: goal.id, repositoryDirectory: repository, objective: goal.objective, question: saved }]);
});

it('removes the same standalone approval after withdrawal and refresh on the same client', async () => {
  const connections = observeIpcConnections();
  const inquiry = await new StandaloneInquiryStore(directory, { kind: 'repository', repositoryDirectory: repository }).create({ body: 'Please confirm the operation' });
  await client.connect(); await complete();
  const inquiries = () => client.getSnapshot().items.flatMap((item) => item.kind === 'inquiry' ? [item.inquiry] : []);
  expect(inquiries()).toEqual([{ target: { goalId: null, owner: { kind: 'repository', repositoryDirectory: repository } }, question: expect.objectContaining(inquiry) }]);
  const { selection, frame } = await displayedSelection('\x12', 'answer');
  if (selection.kind !== 'answer') throw new Error('Expected inquiry selection');
  expect(selection.candidates).toEqual([{ goalId: null, owner: { kind: 'repository', repositoryDirectory: repository }, question: expect.objectContaining(inquiry) }]);
  await waitFor(() => expect(frame()).toContain(inquiry.body));
  await vi.waitFor(() => expect(connections[0]!.snapshots.at(-1)!.complete).toBe(true), { timeout: 10_000 });
  await new StandaloneInquiryStore(directory, assignment).withdraw(inquiry.id);
  await refreshSnapshot(client, connections[0]!);
  expect(inquiries()).toEqual([]);
  await waitFor(() => expect(frame()).not.toContain(inquiry.body));
});

it('forwards attachment overrides into the daemon runtime and delivers the completed operation result', async () => {
  const output = vi.fn(); client.onOutput(output);
  await client.connect(); await complete();
  const result = await client.submit({ kind: 'message', text: 'continue' });
  expect(result.kind).toBe('accepted');
  await waitFor(() => expect(output).toHaveBeenCalledWith(expect.objectContaining({ kind: 'result', result: { kind: 'reply', message: 'finished' } })));
  expect(doubles.resolve).toHaveBeenCalledWith(assignment, expect.any(AbortSignal), { provider: 'mock', model: 'chosen-model' });
  expect(execute.mock.calls.map(([input]) => humanTurnText(input.prompt))).toContain('continue');
  expect(client.getSnapshot().state).toMatchObject({ running: null, revision: 4, proposals: conversationRecord(repository).proposals });
});

it('uses the explicit provider when opening even if the default provider plan is unavailable', async () => {
  doubles.plan.mockImplementation((_cwd: string, overrides: { provider?: string }) => {
    if (overrides.provider !== 'mock') throw new Error('Default provider plan is unavailable');
    return { ctx: { providerType: 'mock' } };
  });
  await client.connect(); await complete();
  expect(client.getSnapshot()).toMatchObject({ connection: 'connected', state: { conversationId: conversationRecord(repository).id } });
  expect(doubles.plan).not.toHaveBeenCalled();
});

interface ReceivedSnapshot {
  transferId: string;
  items: SnapshotItem[];
  complete: boolean;
}

function observeIpcConnections() {
  const connections: Array<{ socket: net.Socket; bytes: number; snapshots: ReceivedSnapshot[]; failures: number }> = [];
  const connect = net.createConnection;
  vi.spyOn(net, 'createConnection').mockImplementation((path, listener) => {
    const socket = connect(path, listener);
    const observation = { socket, bytes: 0, snapshots: [] as ReceivedSnapshot[], failures: 0 };
    connections.push(observation);
    const decoder = new frames.ConversationFrameDecoder();
    const fragments = new Map<string, Buffer[]>();
    socket.on('data', (chunk: Buffer) => {
      observation.bytes += chunk.length;
      for (const raw of decoder.decode(chunk)) {
        const envelope = raw as { type: string; output?: { kind: string; transferId: string; purpose?: string;
          itemIndex: number; finalFragment: boolean; data: string } };
        const output = envelope.output;
        if (envelope.type !== 'event' || output === undefined) continue;
        if (output.kind === 'transfer_start' && output.purpose === 'snapshot') {
          observation.snapshots.push({ transferId: output.transferId, items: [], complete: false });
        }
        const snapshot = observation.snapshots.find((read) => read.transferId === output.transferId);
        if (snapshot === undefined) continue;
        if (output.kind === 'transfer_data') {
          const key = JSON.stringify([output.transferId, output.itemIndex]);
          const parts = fragments.get(key) ?? [];
          parts.push(Buffer.from(output.data, 'base64'));
          if (output.finalFragment) {
            snapshot.items.push(JSON.parse(Buffer.concat(parts).toString('utf8')) as SnapshotItem);
            fragments.delete(key);
          } else fragments.set(key, parts);
        } else if (output.kind === 'transfer_end') snapshot.complete = true;
        else if (output.kind === 'transfer_error') observation.failures++;
      }
    });
    return socket;
  });
  return connections;
}

type IpcObservation = ReturnType<typeof observeIpcConnections>[number];

async function refreshSnapshot(value: ConversationIpcClient, observation: IpcObservation) {
  const previous = observation.snapshots.length;
  await value.refresh();
  await vi.waitFor(() => {
    expect(observation.snapshots).toHaveLength(previous + 1);
    expect(observation.snapshots.at(-1)!.complete).toBe(true);
  }, { timeout: 10_000 });
  expect(value.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete', error: null });
  return observation.snapshots.at(-1)!;
}

function refreshHistoryEvent(index: number, ownerId = conversationId(assignment)): AcceptedEvent {
  return { eventId: `refresh-event-${index}`, requestId: `refresh-request-${index}`,
    conversationId: ownerId, operationId: `refresh-operation-${index}`, acceptedSequence: index,
    source: 'tui', lane: 'human', occurredAt: '2026-11-03T00:00:00Z',
    event: { kind: 'human_command', command: { kind: 'message', text: `Saved question ${index}` },
      speaker: { namespace: 'test', id: 'human' } } };
}

function refreshHistoryResult(event: AcceptedEvent, message: string): TurnResult {
  return { conversationId: event.conversationId, operationId: event.operationId, generation: 1, event,
    outcome: { kind: 'completed', result: { kind: 'reply', message } } };
}

function refreshHistoryTool(event: AcceptedEvent, index: number) {
  return { key: `refresh-tool-${index}`, toolId: `refresh-tool-${index}`, tool: 'Read', input: { file_path: `saved-${index}.ts` },
    output: '', result: `Saved tool result ${index}`, status: 'success' as const, association: 'matched' as const,
    context: { callId: 'saved-call', operationId: event.operationId, generation: 1 } };
}

async function seedLongRefreshHistory(ownerId: string, sequenceOffset: number) {
  const events = Array.from({ length: 752 }, (_, index) => refreshHistoryEvent(sequenceOffset + index + 1, ownerId));
  let eventBytes = 0;
  for (const event of events) {
    const result = refreshHistoryResult(event, 'Saved reply');
    const saved = EventRecordWriteSchema.parse({ state: 'settled', event, result });
    if (saved.state !== 'settled' || saved.result.outcome.kind !== 'completed' || saved.result.outcome.result.kind !== 'reply') {
      throw new Error('Expected a settled reply fixture');
    }
    saved.result.outcome.result.message += 'r'.repeat(Math.max(0, Math.ceil(4_800_000 / events.length) - Buffer.byteLength(JSON.stringify(saved))));
    const serialized = JSON.stringify(saved);
    eventBytes += Buffer.byteLength(serialized);
    const key = createHash('sha256').update(event.eventId).digest('hex');
    await daemonFiles.writePrivateFile(join(directory, 'daemon-events', `${key}.json`), serialized);
  }
  const rows = Array.from({ length: 10_880 }, (_, index) => {
    const entry = refreshHistoryTool(events[index % events.length]!, index);
    const row = { kind: 'completed', entry };
    entry.result += 't'.repeat(Math.max(0, Math.ceil(57_000_000 / 10_880) - Buffer.byteLength(JSON.stringify(row))));
    return JSON.stringify(row) + '\n';
  }).join('');
  const toolPath = join(directory, 'conversation-tool-history', `${ownerId}.jsonl`);
  await daemonFiles.writePrivateFile(toolPath, rows);
  expect(Buffer.byteLength(rows)).toBeGreaterThanOrEqual(57_000_000);
  expect(eventBytes).toBeGreaterThanOrEqual(4_800_000);
  return { events, toolPath };
}

it('refreshes 10880 saved tools and 752 settled turns within the IPC timeout without rereading history or reconnecting', async () => {
  const { events, toolPath } = await seedLongRefreshHistory(conversationId(assignment), 0);
  const connections = observeIpcConnections();
  const opening = performance.now();
  await client.connect();
  expect(performance.now() - opening).toBeLessThan(5_000);
  await complete();
  const observation = connections[0]!;
  expect(observation.snapshots.at(-1)?.complete).toBe(true);
  const histories = client.getSnapshot().items.filter((item) => item.kind === 'tool_history');
  expect(histories.flatMap((item) => item.history.history.entries)).toHaveLength(10_880);
  expect(client.getSnapshot().items.filter((item) => item.kind === 'user_message')).toHaveLength(752);
  expect(client.getSnapshot().items.filter((item) => item.kind === 'turn_result')).toHaveLength(752);
  expect(historyReads.filter(({ path }) => path === toolPath).reduce((sum, { bytes }) => sum + bytes, 0)).toBeGreaterThanOrEqual(57_000_000);

  const states: string[] = [];
  const unsubscribe = client.subscribe(() => { states.push(client.getSnapshot().connection); });
  try {
    for (let index = 0; index < 3; index++) {
      historyReads.length = 0;
      const started = performance.now();
      const snapshot = await refreshSnapshot(client, observation);
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(snapshot.items).toEqual([]);
      expect(historyReads.reduce((sum, { bytes }) => sum + bytes, 0)).toBe(0);
      expect(connections).toHaveLength(1);
      expect(observation.failures).toBe(0);
    }
    const appended = refreshHistoryTool(events[0]!, 10_880);
    const content = `\n${JSON.stringify({ kind: 'completed', entry: appended })}\n`;
    await appendFile(toolPath, content);
    historyReads.length = 0;
    await refreshSnapshot(client, observation);
    expect(historyReads.filter(({ path }) => path === toolPath).reduce((sum, { bytes }) => sum + bytes, 0)).toBe(Buffer.byteLength(content));
    expect(historyReads.filter(({ path }) => path !== toolPath).reduce((sum, { bytes }) => sum + bytes, 0)).toBe(0);
    expect(client.getSnapshot().items.filter((item) => item.kind === 'tool_history')
      .flatMap((item) => item.history.history.entries)).toHaveLength(10_881);
    expect(connections).toHaveLength(1);
    expect(states.every((state) => state === 'connected')).toBe(true);
  } finally { unsubscribe(); }
}, 60_000);

it('releases sequential long repository and workspace histories after their final TUI disconnect and restores them on reopening', async () => {
  const secondRepository = join(directory, 'other-repository');
  mkdirSync(secondRepository, { recursive: true });
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'Long history workspace',
    repositoryDirectories: [repository, secondRepository] });
  const targets: ManagerAssignment[] = [assignment,
    { kind: 'repository', repositoryDirectory: secondRepository, repositoryDirectories: [secondRepository] },
    { kind: 'workspace', workspaceId: workspace.id, name: workspace.name, repositoryDirectories: workspace.repositoryDirectories }];
  const turns = Reflect.get(fixture.events, 'managerHistories') as Map<string, { turns: Map<string, unknown> }>;
  const tools = Reflect.get(fixture.store, 'toolHistories') as Map<string, {
    state: { turns: Map<string, { entries: Map<string, unknown> }> } | undefined;
  }>;
  const connections = vi.spyOn(net, 'createConnection');
  const refresh = async () => {
    const previous = client.getSnapshot();
    await client.refresh();
    await vi.waitFor(() => expect(client.getSnapshot()).not.toBe(previous), { timeout: 10_000 });
    expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete', error: null });
  };
  client.close();
  for (const [index, target] of targets.entries()) {
    const ownerId = conversationId(target);
    assignment = target;
    doubles.assignment.mockResolvedValue(target);
    client = new ConversationIpcClient(target, { provider: 'mock', model: 'chosen-model' });
    const { events, toolPath } = await seedLongRefreshHistory(ownerId, index * 752);
    await fixture.events.restore();
    expect(turns.size).toBe(0);
    expect(tools.size).toBe(0);
    try {
      const started = performance.now();
      await client.connect();
      expect(performance.now() - started).toBeLessThan(5_000);
      await complete();
      expect(connections).toHaveBeenCalledOnce();
      expect([...turns.keys()]).toEqual([ownerId]);
      expect([...tools.keys()]).toEqual([ownerId]);
      expect(turns.get(ownerId)!.turns.size).toBe(752);
      expect([...tools.get(ownerId)!.state!.turns.values()].reduce((sum, turn) => sum + turn.entries.size, 0)).toBe(10_880);
      expect(client.getSnapshot().items.filter((item) => item.kind === 'user_message')).toHaveLength(752);
      expect(client.getSnapshot().items.filter((item) => item.kind === 'turn_result')).toHaveLength(752);
      historyReads.length = 0;
      const refreshed = performance.now();
      await refresh();
      expect(performance.now() - refreshed).toBeLessThan(5_000);
      expect(historyReads.reduce((sum, { bytes }) => sum + bytes, 0)).toBe(0);

      const appended = refreshHistoryTool(events[0]!, 10_880);
      const content = `\n${JSON.stringify({ kind: 'completed', entry: appended })}\n`;
      await appendFile(toolPath, content);
      historyReads.length = 0;
      await refresh();
      expect(historyReads.reduce((sum, { bytes }) => sum + bytes, 0)).toBe(Buffer.byteLength(content));
      const entries = client.getSnapshot().items.flatMap((item) => item.kind === 'tool_history' ? item.history.history.entries : []);
      expect(entries).toHaveLength(10_881);
      expect(new Set(entries.map((entry) => entry.key)).size).toBe(10_881);
      expect(connections).toHaveBeenCalledOnce();

      if (index === 0) {
        const previous = client;
        client = new ConversationIpcClient(target, { provider: 'mock', model: 'chosen-model' });
        try { await client.connect(); await complete(); }
        finally { previous.close(); }
        await waitFor(() => expect(service.attachmentCount).toBe(1));
        expect(turns.get(ownerId)!.turns.size).toBe(752);
        historyReads.length = 0;
        await refresh();
        expect(historyReads.reduce((sum, { bytes }) => sum + bytes, 0)).toBe(0);
        expect(connections).toHaveBeenCalledTimes(2);
      }
    } finally {
      client.close();
      await waitFor(() => expect(service.attachmentCount).toBe(0));
      expect(turns.size).toBe(0);
      expect(tools.size).toBe(0);
      connections.mockClear();
    }
  }
  assignment = targets[0]!;
  doubles.assignment.mockResolvedValue(assignment);
  client = new ConversationIpcClient(assignment, { provider: 'mock', model: 'chosen-model' });
  await client.connect(); await complete();
  expect(client.getSnapshot().items.flatMap((item) => item.kind === 'tool_history' ? item.history.history.entries : [])).toHaveLength(10_881);
  expect(client.getSnapshot().items.filter((item) => item.kind === 'user_message')).toHaveLength(752);
  historyReads.length = 0;
  await refresh();
  expect(historyReads.reduce((sum, { bytes }) => sum + bytes, 0)).toBe(0);
  client.close();
  await waitFor(() => expect(service.attachmentCount).toBe(0));
  expect(turns.size).toBe(0);
  expect(tools.size).toBe(0);
}, 120_000);

it('keeps earlier messages and tools once while another store appends and settles a turn on the same Manager screen', async () => {
  const writer = new FileEventStore(directory);
  const tools = new ConversationStateStore(directory);
  const first = refreshHistoryEvent(1);
  const firstResult = refreshHistoryResult(first, 'Earlier manager reply');
  const firstTool = refreshHistoryTool(first, 1);
  await writer.accept(first);
  await writer.markStarted(first.eventId, firstResult);
  await tools.appendCompletedTool(firstResult, firstTool);
  await writer.saveResult(first.eventId, firstResult);
  await writer.markSettled(first.eventId, firstResult);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  const transcript = () => vi.mocked(transcriptView.TranscriptView).mock.lastCall![0].entries.flatMap((entry) =>
    entry.content.startsWith('Saved question ') || entry.content === 'Earlier manager reply' || entry.content === 'New manager reply'
      ? [`${entry.role}:${entry.content}`] : entry.content.includes('Saved tool result 1') ? ['tool:earlier']
        : entry.content.includes('Saved tool result 2') ? ['tool:new'] : []);
  const before = ['user:Saved question 1', 'tool:earlier', 'assistant:Earlier manager reply'];
  await waitFor(() => expect(transcript()).toEqual(before));
  const second = refreshHistoryEvent(2);
  const secondResult = refreshHistoryResult(second, 'New manager reply');
  await writer.accept(second);
  await refreshSnapshot(client, connections[0]!);
  await waitFor(() => {
    expect(transcript()).toEqual(before);
    expect(app.lastFrame()).toContain('Saved question 2');
  });
  await writer.markStarted(second.eventId, secondResult);
  await tools.appendCompletedTool(secondResult, refreshHistoryTool(second, 2));
  await writer.saveResult(second.eventId, secondResult);
  await refreshSnapshot(client, connections[0]!);
  await waitFor(() => expect(transcript()).toEqual([...before, 'user:Saved question 2', 'tool:new']));
  await writer.markSettled(second.eventId, secondResult);
  for (let index = 0; index < 3; index++) {
    await refreshSnapshot(client, connections[0]!);
    await waitFor(() => expect(transcript()).toEqual([...before, 'user:Saved question 2', 'tool:new', 'assistant:New manager reply']));
  }
  expect(app.lastFrame()).toContain('New manager reply');
  expect(connections).toHaveLength(1);
});

function seedSnapshotGoals(count: number, recordsPerGoal: number, noticesPerGoal: number): Goal[] {
  const recordedAt = '2000-01-01T00:00:00.000Z';
  const goals: Goal[] = Array.from({ length: count }, (_, goalIndex) => ({
    ...goalRecord(), id: `${String(goalIndex + 1).padStart(8, '0')}-1111-4111-8111-111111111111`,
    objective: `Snapshot goal ${goalIndex + 1}`,
    questions: [createInquiry({ body: `Snapshot question ${goalIndex + 1}`, options: ['CSV', 'JSON'] })],
    workLog: Array.from({ length: recordsPerGoal }, (_, index) => ({ id: randomUUID(), recordedAt,
      summary: `Historical work ${goalIndex}/${index} `.padEnd(1024, 'w') })),
    notifications: Array.from({ length: noticesPerGoal }, (_, index) => ({ id: randomUUID(), recordedAt,
      kind: 'custom', body: `Historical notice ${goalIndex}/${index} `.padEnd(1024, 'n') })),
  }));
  for (const goal of goals) saveGoal(goal);
  return goals;
}

function displayedGoals(value: ConversationIpcClient) {
  return value.getSnapshot().items.flatMap((item) => item.kind === 'goal' ? [item.goal] : []);
}

function displayedInquiries(value: ConversationIpcClient) {
  return value.getSnapshot().items.flatMap((item) => item.kind === 'inquiry' ? [item.inquiry] : []);
}

async function snapshotView() {
  const stopPolling = captureAndStopPolling();
  const app = render(createElement(ManagerView, { cwd: repository, lang: 'en', client, assignment,
    initialDiagnostics: [], onExit() {} }));
  await stopPolling();
  vi.spyOn(app.stdout, 'columns', 'get').mockReturnValue(80);
  app.stdout.emit('resize');
  await stopPolling();
  // バイト計測と差分の観測には明示 refresh だけを使う。
  return app;
}

async function openSnapshotMenu(app: ReturnType<typeof render>, kind: 'answer' | 'goal', observation: IpcObservation) {
  const previous = observation.snapshots.length;
  app.stdin.write(kind === 'answer' ? '\x12' : '\x07');
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel(`manager.selectionTitles.${kind}`, 'en'));
    expect(observation.snapshots).toHaveLength(previous + 1);
    expect(observation.snapshots.at(-1)!.complete).toBe(true);
  });
}

it('[SCN-SNAP-SIZE-P1] receives at most 4096 IPC bytes for an unchanged refresh and retains the displayed goals and inquiries', async () => {
  seedSnapshotGoals(30, 100, 10);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const observation = connections[0]!;
  const goals = displayedGoals(client);
  const inquiries = displayedInquiries(client);
  expect(goals).toHaveLength(30);
  expect(inquiries).toHaveLength(30);
  const app = await snapshotView();
  const headings = [getLabel('manager.assignmentHeading', 'en', { name: 'repository' }),
    getLabel('manager.counts', 'en', { goals: String(goals.length), awaiting: '0', questions: String(inquiries.length) })];
  await vi.waitFor(() => expect(app.lastFrame()).toContain(headings.join(' | ')));
  const bytes = observation.bytes;

  const received = await refreshSnapshot(client, observation);

  console.info(`Unchanged snapshot IPC bytes: ${observation.bytes - bytes}`);
  expect.soft(observation.bytes - bytes).toBeGreaterThan(0);
  expect.soft(observation.bytes - bytes).toBeLessThanOrEqual(4096);
  expect.soft(received.items).toHaveLength(0);
  expect.soft(displayedGoals(client)).toEqual(goals);
  expect.soft(displayedInquiries(client)).toEqual(inquiries);
  await vi.waitFor(() => expect(app.lastFrame()).toContain(headings.join(' | ')));
});

it('[SCN-SNAP-SIZE-P2] initially receives all thirty goals and pending inquiries without historical events or notice items', async () => {
  const goals = seedSnapshotGoals(30, 100, 10);
  const connections = observeIpcConnections();

  await client.connect(); await complete();

  const received = connections[0]!.snapshots[0]!;
  expect(received.complete).toBe(true);
  expect(received.items.flatMap((item) => item.kind === 'goal' ? [item.goal.id] : [])).toEqual(goals.map((goal) => goal.id));
  expect(received.items.flatMap((item) => item.kind === 'inquiry' ? [item.inquiry.question.id] : []))
    .toEqual(goals.map((goal) => goal.questions![0]!.id));
  expect(received.items.map((item) => item.kind).filter((kind) => !['state', 'assignment', 'goal', 'inquiry'].includes(kind))).toHaveLength(0);
  expect(displayedGoals(client)).toHaveLength(30);
  expect(displayedInquiries(client)).toHaveLength(30);
});

it('[SCN-SNAP-DELTA-P1] hides appended work logs while displaying the changed goal, notification and manager reply', async () => {
  const [goal] = seedSnapshotGoals(2, 1, 1);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  const record = { id: randomUUID(), recordedAt: new Date().toISOString(), summary: 'New work after attachment' };
  saveGoal({ ...goal!, workLog: [...goal!.workLog, record] });
  const workOnly = await refreshSnapshot(client, connections[0]!);
  expect(workOnly.items).toEqual([]);
  expect(app.lastFrame()).not.toContain(record.summary);
  const notification = { id: randomUUID(), recordedAt: record.recordedAt, kind: 'progress' as const, body: 'Visible progress after attachment' };
  saveGoal({ ...goal!, executionStatus: 'paused', workLog: [...goal!.workLog, record],
    notifications: [...goal!.notifications!, notification] });

  const received = await refreshSnapshot(client, connections[0]!);

  expect.soft(received.items.filter((item) => item.kind !== 'state')).toEqual([
    { kind: 'goal', goal: { id: goal!.id, objective: goal!.objective, status: goal!.status,
      executionStatus: 'paused', awaitingHumanMerge: false, repositoryDirectory: repository } },
    { kind: 'display_event', event: { id: JSON.stringify([repository, goal!.id, 'notification', notification.id]),
      message: formatGoalNotification(goal!, notification, 'en', 'repository', 'tui') }, directorNotificationRecordedAt: notification.recordedAt },
  ]);
  await vi.waitFor(() => expect(app.lastFrame()!.split(notification.body)).toHaveLength(2));
  expect(await client.submit({ kind: 'message', text: 'Reply after recording internal work' })).toMatchObject({ kind: 'accepted' });
  await vi.waitFor(() => expect(app.lastFrame()).toContain('finished'));
  await refreshSnapshot(client, connections[0]!);
  await vi.waitFor(() => expect(app.lastFrame()!.split(notification.body)).toHaveLength(2));
  for (const [props] of vi.mocked(transcriptView.TranscriptView).mock.calls) {
    expect(props.entries.some((entry) => entry.content.includes(record.summary))).toBe(false);
  }
  expect((await new GoalStore(repository).get(goal!.id)).workLog).toEqual([...goal!.workLog, record]);
  expect(displayedGoals(client)).toHaveLength(2);
});

it('[SCN-SNAP-DELTA-P2] updates a paused goal and removes its answered inquiry while preserving other rows on the same screen', async () => {
  const [goal, other] = seedSnapshotGoals(2, 0, 0);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  await openSnapshotMenu(app, 'answer', connections[0]!);
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Snapshot goal 1'));
  const unchangedGoal = displayedGoals(client).find((row) => row.id === other!.id);
  const unchangedInquiry = displayedInquiries(client).find((row) => row.target.goalId === other!.id);
  saveGoal({ ...goal!, executionStatus: 'paused', questions: [answerInquiry(goal!.questions![0]!, 'CSV', 'tui', 'human')] });

  await refreshSnapshot(client, connections[0]!);

  expect(displayedGoals(client).find((row) => row.id === goal!.id)?.executionStatus).toBe('paused');
  expect(displayedGoals(client).find((row) => row.id === other!.id)).toEqual(unchangedGoal);
  expect(displayedInquiries(client)).toEqual([unchangedInquiry]);
  await vi.waitFor(() => {
    expect(app.lastFrame()).not.toContain('Snapshot goal 1');
    expect(app.lastFrame()).toContain('Snapshot goal 2');
    expect(app.lastFrame()).toContain(getLabel('manager.counts', 'en', { goals: '2', awaiting: '0', questions: '1' }));
  });
  app.stdin.write('\x1b[27u');
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain(getLabel('manager.selectionTitles.answer', 'en')));
  app.stdin.write('\x07');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(`Snapshot goal 1 — ${getLabel('manager.goalStates.paused', 'en')}`));
});

it('[SCN-SNAP-RECONNECT-P1] reconnects the same client and screen with a complete latest list without replaying disconnected history', async () => {
  const [goal] = seedSnapshotGoals(1, 1, 1);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  const entered = gate(); const released = gate();
  const open = service.open.bind(service);
  vi.spyOn(service, 'open').mockImplementation(async (...args) => {
    entered.release(); await released.promise; return open(...args);
  });
  const states: string[] = [];
  const unsubscribe = client.subscribe(() => states.push(client.getSnapshot().connection));
  connections[0]!.socket.destroy();
  try {
    await entered.promise;
    const duringDisconnect = { id: randomUUID(), recordedAt: new Date(Date.now() - 1).toISOString(), summary: 'Work while disconnected' };
    const disconnectedNotification = { id: randomUUID(), recordedAt: duringDisconnect.recordedAt,
      kind: 'progress' as const, body: 'Progress while disconnected' };
    const disconnectedGoal = { ...goal!, workLog: [...goal!.workLog, duringDisconnect],
      notifications: [...goal!.notifications!, disconnectedNotification] };
    saveGoal(disconnectedGoal);
    const added = { ...goalRecord(), id: '650e8400-e29b-41d4-a716-446655440000', objective: 'Added while disconnected' };
    saveGoal(added);
    released.release();
    await vi.waitFor(() => expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' }), { timeout: 2000 });
    expect(states).toContain('disconnected');
    expect(displayedGoals(client).map((row) => row.id)).toEqual([goal!.id, added.id]);
    const received = connections[1]!.snapshots[0]!;
    expect(received.items.flatMap((item) => item.kind === 'goal' ? [item.goal.id] : [])).toEqual([goal!.id, added.id]);
    expect.soft(received.items.map((item) => item.kind).filter((kind) => !['state', 'assignment', 'goal', 'inquiry'].includes(kind))).toEqual([]);
    await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.counts', 'en', { goals: '2', awaiting: '0', questions: '1' })));
    expect(app.lastFrame()).not.toContain(duringDisconnect.summary);
    expect(app.lastFrame()).not.toContain(disconnectedNotification.body);
    const notification = { id: randomUUID(), recordedAt: new Date().toISOString(),
      kind: 'progress' as const, body: 'Progress after reconnection' };
    saveGoal({ ...disconnectedGoal, notifications: [...disconnectedGoal.notifications, notification] });
    const refreshed = await refreshSnapshot(client, connections[1]!);
    expect(refreshed.items.flatMap((item) => item.kind === 'display_event' ? [item.event] : [])).toEqual([
      { id: JSON.stringify([repository, goal!.id, 'notification', notification.id]),
        message: formatGoalNotification(goal!, notification, 'en', 'repository', 'tui') },
    ]);
    await vi.waitFor(() => expect(app.lastFrame()!.split(notification.body)).toHaveLength(2));
    const unchanged = await refreshSnapshot(client, connections[1]!);
    expect(unchanged.items).toEqual([]);
    expect(app.lastFrame()!.split(notification.body)).toHaveLength(2);
    expect(app.lastFrame()).not.toContain(disconnectedNotification.body);
    app.stdin.write('\x07');
    await vi.waitFor(() => expect(app.lastFrame()).toContain(added.objective));
  } finally { released.release(); unsubscribe(); }
});

it('keeps events for identical goals in different workspace repositories across delta reads', async () => {
  const secondRepository = join(directory, 'second-repository');
  mkdirSync(secondRepository, { recursive: true });
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'Workspace', repositoryDirectories: [repository, secondRepository] });
  assignment = { kind: 'workspace', workspaceId: workspace.id, name: workspace.name, repositoryDirectories: workspace.repositoryDirectories };
  doubles.assignment.mockResolvedValue(assignment);
  client.close();
  client = new ConversationIpcClient(assignment, { provider: 'mock' });
  const connections = observeIpcConnections();
  await client.connect(); await complete();

  const record = { id: randomUUID(), recordedAt: new Date().toISOString(), summary: 'Shared work' };
  const notification = { id: randomUUID(), kind: 'progress' as const, body: 'Shared notice', recordedAt: record.recordedAt };
  const goal = { ...goalRecord(), workLog: [record], notifications: [notification] };
  saveGoal(goal, repository); saveGoal(goal, secondRepository);
  const received = await refreshSnapshot(client, connections[0]!);
  const events = received.items.flatMap((item) => item.kind === 'display_event' ? [item.event] : []);
  expect(received.complete).toBe(true);
  expect(events.map((event) => event.id).sort()).toEqual([repository, secondRepository].flatMap((path) => [
    JSON.stringify([path, goal.id, 'notification', notification.id]),
  ]).sort());
  expect(client.getSnapshot().items.filter((item) => item.kind === 'goal')).toHaveLength(2);
  expect(client.getSnapshot().items.filter((item) => item.kind === 'display_event')).toHaveLength(2);

  const unchanged = await refreshSnapshot(client, connections[0]!);
  expect(unchanged.items).toEqual([]);
  saveGoal({ ...goal, workLog: [], notifications: [] }, repository);
  const changed = await refreshSnapshot(client, connections[0]!);
  expect(changed.items).toContainEqual({ kind: 'remove', key: JSON.stringify(['display_event', JSON.stringify([repository, goal.id, 'notification', notification.id])]) });
  expect(client.getSnapshot().readStatus).toBe('complete');
  expect(client.getSnapshot().items.flatMap((item) => item.kind === 'display_event' ? [item.event.id] : []).sort())
    .toEqual(events.map((event) => event.id).filter((id) => id !== JSON.stringify([repository, goal.id, 'notification', notification.id])).sort());
});

it('[SCN-SNAP-MULTI-N1] delivers the same new notification once to each attachment when the second client refreshes first', async () => {
  const [goal] = seedSnapshotGoals(1, 0, 0);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const second = new ConversationIpcClient(assignment, { provider: 'mock' });
  try {
    await second.connect();
    await vi.waitFor(() => expect(second.getSnapshot().readStatus).toBe('complete'));
    const record = { id: randomUUID(), recordedAt: new Date().toISOString(), summary: 'Work for both attachments' };
    const notification = { id: randomUUID(), recordedAt: record.recordedAt, kind: 'progress' as const, body: 'Progress for both attachments' };
    saveGoal({ ...goal!, workLog: [record], notifications: [notification] });

    const fromSecond = await refreshSnapshot(second, connections[1]!);
    const fromFirst = await refreshSnapshot(client, connections[0]!);

    const expected = [{ id: JSON.stringify([repository, goal!.id, 'notification', notification.id]),
      message: formatGoalNotification(goal!, notification, 'en', 'repository', 'tui') }];
    for (const received of [fromFirst, fromSecond]) {
      expect(received.items.flatMap((item) => item.kind === 'display_event' ? [item.event] : [])).toEqual(expected);
    }
    for (const [value, observation] of [[client, connections[0]!], [second, connections[1]!]] as const) {
      const unchanged = await refreshSnapshot(value, observation);
      expect.soft(unchanged.items).toEqual([]);
      expect(value.getSnapshot().items.flatMap((item) => item.kind === 'display_event' ? [item.event] : [])).toEqual(expected);
    }
  } finally { second.close(); }
});

it('[SCN-SNAP-UI-P1] preserves the width eighty headings and both menus and displays a new notification exactly once', async () => {
  const goals = seedSnapshotGoals(2, 1, 1);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  const headings = [getLabel('manager.assignmentHeading', 'en', { name: 'repository' }),
    getLabel('manager.counts', 'en', { goals: '2', awaiting: '0', questions: '2' })];
  await vi.waitFor(() => expect(app.lastFrame()).toContain(headings.join(' | ')));
  expect(app.lastFrame()).not.toMatch(/Historical (?:work|notice)/u);
  await openSnapshotMenu(app, 'answer', connections[0]!);
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en'));
    for (const goal of goals) expect(app.lastFrame()).toContain(goal.objective);
  });
  app.stdin.write('\x1b[27u');
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain(getLabel('manager.selectionTitles.answer', 'en')));
  await openSnapshotMenu(app, 'goal', connections[0]!);
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('manager.selectionTitles.goal', 'en'));
    for (const goal of goals) expect(app.lastFrame()).toContain(`${goal.objective} — ${getLabel('manager.goalStates.active', 'en')}`);
  });
  app.stdin.write('\x1b[27u');
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain(getLabel('manager.selectionTitles.goal', 'en')));
  const notification = { id: randomUUID(), recordedAt: new Date().toISOString(), kind: 'custom' as const, body: 'New notification after attachment' };
  saveGoal({ ...goals[0]!, notifications: [...goals[0]!.notifications!, notification] });

  await refreshSnapshot(client, connections[0]!);

  await vi.waitFor(() => expect(app.lastFrame()!.split(notification.body)).toHaveLength(2));
  await refreshSnapshot(client, connections[0]!);
  await vi.waitFor(() => expect(app.lastFrame()!.split(notification.body)).toHaveLength(2));
  expect(app.lastFrame()).toContain(headings.join(' | '));
  expect(app.lastFrame()).not.toMatch(/Historical (?:work|notice)/u);
});

it.each(['transfer_data', 'transfer_end'] as const)('releases the read and retries every uncommitted change after %s fails on the same attachment', async (failedKind) => {
  const [goal] = seedSnapshotGoals(2, 0, 0);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const previousInquiries = displayedInquiries(client);
  const record = { id: randomUUID(), recordedAt: new Date().toISOString(), summary: 'Work retained after failed transfer' };
  const notification = { id: randomUUID(), recordedAt: record.recordedAt, kind: 'progress' as const, body: 'Progress retained after failed transfer' };
  const updated = { ...goal!, executionStatus: 'paused' as const,
    questions: [answerInquiry(goal!.questions![0]!, 'CSV', 'tui', 'human')], workLog: [record], notifications: [notification] };
  saveGoal(updated);
  const released = vi.fn();
  const snapshot = service.snapshot.bind(service);
  vi.spyOn(service, 'snapshot').mockImplementation(async (id, request) => {
    const read = await snapshot(id);
    const observed = { ...read, items: (async function* () {
      try { yield* read.items; }
      finally { released(); }
    })() };
    request?.enqueueSnapshot?.(observed); return observed;
  });
  const write = frames.writeConversationFrame;
  let failedTransfer: string | undefined;
  vi.spyOn(frames, 'writeConversationFrame').mockImplementation(async (socket, value) => {
    const envelope = value as { output?: { kind: string; transferId: string } };
    if (failedTransfer === undefined && envelope.output?.kind === failedKind) {
      failedTransfer = envelope.output.transferId;
      throw new Error('Snapshot write failed');
    }
    return write(socket, value);
  });

  await client.refresh();
  await vi.waitFor(() => expect(client.getSnapshot().readStatus).toBe('incomplete'));
  expect(connections[0]!.failures).toBe(1);
  expect(released).toHaveBeenCalledOnce();
  expect(displayedInquiries(client)).toEqual(previousInquiries);
  const received = await refreshSnapshot(client, connections[0]!);

  expect(received.items).toContainEqual({ kind: 'goal', goal: { id: goal!.id, objective: goal!.objective, status: goal!.status,
    executionStatus: 'paused', awaitingHumanMerge: false, repositoryDirectory: repository } });
  expect(received.items).toContainEqual({ kind: 'display_event', event: { id: JSON.stringify([repository, goal!.id, 'notification', notification.id]),
    message: formatGoalNotification(goal!, notification, 'en', 'repository', 'tui') }, directorNotificationRecordedAt: notification.recordedAt });
  expect(displayedInquiries(client)).toEqual([previousInquiries[1]]);
  expect(displayedGoals(client)).toHaveLength(2);
  expect(released).toHaveBeenCalledTimes(2);
});

it('reuses unchanged goal files and reloads modified or deleted goals on the same attachment', async () => {
  const [goal, other] = seedSnapshotGoals(2, 0, 0);
  const connections = observeIpcConnections();
  const reads = vi.spyOn(daemonFiles, 'readPrivateFile');
  const goalReads = () => reads.mock.calls.map(([path]) => path).filter((path) => basename(path) === 'goal.json');
  await client.connect(); await complete();
  expect(goalReads()).toHaveLength(2);
  reads.mockClear();

  await refreshSnapshot(client, connections[0]!);
  expect.soft(goalReads()).toEqual([]);
  reads.mockClear();
  saveGoal({ ...goal!, objective: 'Changed objective after initial snapshot' });
  await refreshSnapshot(client, connections[0]!);
  expect.soft(goalReads()).toEqual([join(repository, '.takt', 'goals', goal!.id, 'goal.json')]);
  expect(displayedGoals(client).find((row) => row.id === goal!.id)?.objective).toBe('Changed objective after initial snapshot');
  rmSync(join(repository, '.takt', 'goals', other!.id), { recursive: true });
  await refreshSnapshot(client, connections[0]!);
  expect(displayedGoals(client).map((row) => row.id)).toEqual([goal!.id]);
});

it.each(['corruption', 'symlink'] as const)('reports %s after a successful read instead of hiding it behind cached goal data and recovers after repair', async (failure) => {
  const [goal] = seedSnapshotGoals(1, 0, 0);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const path = join(repository, '.takt', 'goals', goal!.id, 'goal.json');
  const saved = join(directory, 'saved-goal.json');
  if (failure === 'corruption') writeFileSync(path, '{broken');
  else {
    renameSync(path, saved);
    symlinkSync(saved, path);
  }

  await client.refresh();
  await vi.waitFor(() => expect(client.getSnapshot().readStatus).toBe('incomplete'));

  expect(client.getSnapshot().connection).toBe('connected');
  expect(connections[0]!.failures).toBe(1);
  expect(displayedGoals(client).map((row) => row.id)).toEqual([goal!.id]);
  if (failure === 'symlink') rmSync(path);
  saveGoal({ ...goal!, objective: 'Repaired goal file' });
  await refreshSnapshot(client, connections[0]!);
  expect(displayedGoals(client).map((row) => row.objective)).toEqual(['Repaired goal file']);
});

it('applies multiple updates and removals to a thirty-goal list while retaining unrelated entries and their order', async () => {
  const goals = seedSnapshotGoals(30, 0, 0);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const previousGoals = displayedGoals(client);
  const previousInquiries = displayedInquiries(client);
  const changed = [goals[0]!, goals[14]!, goals[29]!];
  const removed = [goals[1]!, goals[15]!];
  for (const goal of changed) saveGoal({ ...goal, executionStatus: 'paused' });
  for (const goal of removed) rmSync(join(repository, '.takt', 'goals', goal.id), { recursive: true });

  const received = await refreshSnapshot(client, connections[0]!);

  expect.soft(received.items.flatMap((item) => item.kind === 'goal' ? [item.goal.id] : [])).toEqual(changed.map((goal) => goal.id));
  expect(displayedGoals(client)).toEqual(previousGoals.filter((row) => !removed.some((goal) => goal.id === row.id))
    .map((row) => changed.some((goal) => goal.id === row.id) ? { ...row, executionStatus: 'paused' } : row));
  expect(displayedInquiries(client)).toEqual(previousInquiries.filter((row) => !removed.some((goal) => goal.id === row.target.goalId)));
});

it('reprojects unchanged goal files when notification policy changes on the same attachment', async () => {
  const [goal] = seedSnapshotGoals(1, 0, 0);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const observation = connections[0]!;
  saveGoal({ ...goal!, notifications: [{ id: randomUUID(), kind: 'custom', body: 'Policy-controlled notice', recordedAt: new Date().toISOString() }] });
  await refreshSnapshot(client, observation);
  const events = () => client.getSnapshot().items.filter((item) => item.kind === 'display_event');
  expect(events()).toHaveLength(1);
  writeFileSync(join(repository, '.takt', 'config.yaml'), 'manager:\n  notifications:\n    custom: false\n');
  invalidateResolvedConfigCache(repository);
  const disabled = await refreshSnapshot(client, observation);
  expect(disabled.items.filter((item) => item.kind === 'remove')).toHaveLength(1);
  expect(events()).toEqual([]);
  writeFileSync(join(repository, '.takt', 'config.yaml'), 'manager:\n  notifications:\n    custom: true\n');
  invalidateResolvedConfigCache(repository);
  await refreshSnapshot(client, observation);
  expect(events()).toHaveLength(1);
  expect(events()[0]).toMatchObject({ event: { message: expect.stringContaining('Policy-controlled notice') } });
});

async function seedEpicSnapshot() {
  const secondRepository = join(directory, 'second-repository');
  mkdirSync(secondRepository);
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: '連携確認',
    repositoryDirectories: [repository, secondRepository] });
  assignment = { kind: 'workspace', workspaceId: workspace.id, name: workspace.name,
    repositoryDirectories: workspace.repositoryDirectories };
  doubles.assignment.mockResolvedValue(assignment);
  const goal = completedEpicGoal('b'.repeat(40), 'a'.repeat(40));
  saveGoal(goal);
  saveGoal(goal, secondRepository);
  const members = [repository, secondRepository].map((repositoryDirectory) => ({ repositoryDirectory, goalId: goal.id }));
  const started = beginEpicVerification({ ...epicRecord(), workspaceId: workspace.id, members,
    targets: members.map((member) => ({ ...member, targetSha: goal.completion!.targetSha! })) }, verificationRunId, verificationStartedAt);
  const completed = finishEpic(applyEpicVerificationResult(started.epic, verificationResultFor(started.run)));
  await new EpicStore(directory, workspace.id).create(completed);
  client.close();
  client = new ConversationIpcClient(assignment, { provider: 'mock' });
  return { workspace, completed, run: started.run,
    context: { globalConfigDirectory: directory, workspaceId: workspace.id, epicId: completed.id } };
}

function displayedEpics(value: ConversationIpcClient) {
  return value.getSnapshot().items.filter((item: { kind: string }) => item.kind === 'epic');
}

async function openEpicDetail(app: ReturnType<typeof render>, objective: string, targetSha: string) {
  vi.spyOn(app.stdout, 'columns', 'get').mockReturnValue(160);
  Object.defineProperty(app.stdout, 'rows', { configurable: true, value: 80 });
  app.stdout.emit('resize');
  await waitFor(() => expect(app.lastFrame()).toContain('╭'));
  app.stdin.write('\x14');
  await waitFor(() => expect(app.lastFrame()).toContain(objective));
  app.stdin.write('\r');
  await waitFor(() => expect(app.lastFrame()).toContain(targetSha));
}

function epicEvidenceRow(app: ReturnType<typeof render>): string {
  const row = app.lastFrame()!.split('\n').find((line) => /current.*evidence/iu.test(line));
  expect(row, '現在の証拠を検証履歴と区別して表示する').toBeDefined();
  return row!;
}

function epicStatusRow(app: ReturnType<typeof render>): string {
  const row = app.lastFrame()!.split('\n').find((line) => /status\s*:/iu.test(line));
  expect(row, 'Epic自体の状態をメンバーの状態と区別して表示する').toBeDefined();
  return row!;
}

it('updates existing Epic evidence on the same IPC client and restores one current item after reconnect', async () => {
  const f = await seedEpicSnapshot();
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  expect(displayedEpics(client)).toMatchObject([{ kind: 'epic', epic: { ...f.completed,
    currentEvidence: { id: f.run.id, result: verificationResultFor(f.run) } },
    memberProgress: f.completed.members.map((member) => ({ ...member, status: 'completed', executionStatus: 'active' })), recovery: [] }]);
  expect((await refreshSnapshot(client, connections[0]!)).items).toEqual([]);
  const app = await snapshotView();
  await openEpicDetail(app, f.completed.objective, f.completed.targets[0]!.targetSha);
  expect(epicEvidenceRow(app)).toContain(f.run.id);

  const reason = '接続中に結合確認手順を改訂する';
  await updateEpicDefinition({ ...f.context, changes: { verificationProcedure: { version: 2, steps: ['改訂した手順'] } }, reason });
  const changed = await getEpic(f.context);
  const delta = await refreshSnapshot(client, connections[0]!);
  expect(delta.items.filter((item: { kind: string }) => item.kind === 'epic')).toHaveLength(1);
  expect(displayedEpics(client)).toMatchObject([{ epic: { ...changed, status: 'active',
    verificationRuns: [expect.objectContaining({ id: f.run.id, invalidationReason: reason })] } }]);
  expect(displayedEpics(client)[0]).not.toHaveProperty('epic.currentEvidence');
  await waitFor(() => {
    expect(app.lastFrame()).toContain(reason);
    expect(epicEvidenceRow(app)).not.toContain(f.run.id);
    expect(epicStatusRow(app)).toMatch(/active|in progress/iu);
  });
  expect((await refreshSnapshot(client, connections[0]!)).items).toEqual([]);

  connections[0]!.socket.destroy();
  await waitFor(() => {
    expect(connections).toHaveLength(2);
    expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' });
    expect(connections[1]!.snapshots[0]?.complete).toBe(true);
  });
  expect(displayedEpics(client)).toMatchObject([{ epic: changed }]);
  expect(displayedEpics(client)[0]).not.toHaveProperty('epic.currentEvidence');
  expect(displayedGoals(client)).toHaveLength(2);
  await waitFor(() => {
    expect(app.lastFrame()).toContain(reason);
    expect(epicEvidenceRow(app)).not.toContain(f.run.id);
  });
  app.stdin.write('\x1b[27u');
  await waitFor(() => {
    expect(app.lastFrame()).not.toContain(f.completed.targets[0]!.targetSha);
    expect(app.lastFrame()!.split(f.completed.objective)).toHaveLength(2);
  });
});

it('shows creation, member changes and stale results on the same IPC-backed Epic screen before explicit completion', async () => {
  const f = await seedEpicSnapshot();
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  await openEpicDetail(app, f.completed.objective, f.completed.targets[0]!.targetSha);

  const replacement = { ...completedEpicGoal('d'.repeat(40), 'e'.repeat(40)), id: randomUUID() };
  saveGoal(replacement);
  const reason = 'Add the corrected API goal';
  await addEpicMember({ ...f.context, member: { repositoryDirectory: repository, goalId: replacement.id }, reason });
  await refreshSnapshot(client, connections[0]!);
  await waitFor(() => {
    expect(app.lastFrame()).toContain(replacement.id);
    expect(app.lastFrame()).toMatch(/3\s*\/\s*3/u);
    expect(app.lastFrame()).toContain(reason);
    expect(epicEvidenceRow(app)).not.toContain(f.run.id);
  });

  const old = await startEpicVerification(f.context);
  await updateEpicDefinition({ ...f.context, changes: { verificationProcedure: { version: 2, steps: ['Recheck the corrected API'] } },
    reason: 'Change the integration procedure while verification is running' });
  const current = await startEpicVerification(f.context);
  await recordEpicVerificationResult({ ...f.context, result: verificationResultFor(old) });
  await refreshSnapshot(client, connections[0]!);
  await waitFor(() => {
    expect(app.lastFrame()).toContain(current.id);
    expect(app.lastFrame()).toContain(old.id);
    expect(app.lastFrame()).toMatch(/stale/iu);
    expect(epicEvidenceRow(app)).not.toContain(old.id);
  });
  await expect(completeEpic(f.context)).rejects.toThrow();
  expect(await getEpic(f.context)).toMatchObject({ status: 'active', runningVerification: { id: current.id } });

  await recordEpicVerificationResult({ ...f.context, result: verificationResultFor(current) });
  await refreshSnapshot(client, connections[0]!);
  await waitFor(() => expect(epicEvidenceRow(app)).toContain(current.id));
  await completeEpic(f.context);
  await refreshSnapshot(client, connections[0]!);
  await waitFor(() => expect(epicStatusRow(app)).toMatch(/completed/iu));

  app.stdin.write('\x1b[27u');
  await waitFor(() => expect(app.lastFrame()).not.toContain(f.completed.targets[0]!.targetSha));
  const created = await createEpic({ globalConfigDirectory: directory, workspaceId: f.workspace.id,
    ...epicDefinition(), objective: 'New Epic created while the list is open', reason: 'Request another integration check' });
  await refreshSnapshot(client, connections[0]!);
  await waitFor(() => expect(app.lastFrame()).toContain(created.objective));
  expect(displayedEpics(client)).toHaveLength(2);
});

it('retains a running verification for result recovery across an IPC reconnect without replaying it', async () => {
  const f = await seedEpicSnapshot();
  await updateEpicDefinition({ ...f.context, changes: { verificationProcedure: { version: 2, steps: ['Explicit recovery check'] } }, reason: 'Require another check' });
  const run = await startEpicVerification(f.context);
  const stored = await getEpic(f.context);
  const connections = observeIpcConnections();
  const submit = vi.spyOn(client, 'submit');
  await client.connect(); await complete();
  const app = await snapshotView();
  await openEpicDetail(app, stored.objective, stored.targets[0]!.targetSha);
  await waitFor(() => {
    expect(app.lastFrame()).toContain(run.id);
    expect(app.lastFrame()).toMatch(/recover|confirm.*result|result.*confirm/iu);
    expect(epicEvidenceRow(app)).not.toContain(run.id);
  });
  connections[0]!.socket.destroy();
  await waitFor(() => {
    expect(connections).toHaveLength(2);
    expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' });
    expect(connections[1]!.snapshots[0]?.complete).toBe(true);
    expect(app.lastFrame()).toContain(run.id);
    expect(app.lastFrame()).toMatch(/recover|confirm.*result|result.*confirm/iu);
  });
  expect(submit).not.toHaveBeenCalled();
  expect(await getEpic(f.context)).toEqual(stored);
  expect(displayedEpics(client)).toMatchObject([{ epic: { runningVerification: { id: run.id } }, recovery: [{ id: run.id }] }]);
});

it.each(['complete', 'abort'] as const)('updates the same Epic detail after %s and repository removal while preserving its saved history', async (operation) => {
  const f = await seedEpicSnapshot();
  await updateEpicDefinition({ ...f.context, changes: { objective: 'Epic retained across repository removal' }, reason: 'Reopen integration work' });
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  const app = await snapshotView();
  await openEpicDetail(app, 'Epic retained across repository removal', f.completed.targets[0]!.targetSha);
  await expect(removeManagerRepository(assignment, repository, directory)).rejects.toThrow();
  if (operation === 'complete') {
    const run = await startEpicVerification(f.context);
    await recordEpicVerificationResult({ ...f.context, result: verificationResultFor(run) });
    await completeEpic(f.context);
  } else await abortEpic({ ...f.context, reason: 'Stop integration without changing member goals' });
  const saved = await getEpic(f.context);
  await refreshSnapshot(client, connections[0]!);
  await waitFor(() => expect(epicStatusRow(app)).toMatch(operation === 'complete' ? /completed/iu : /aborted/iu));

  for (const repositoryDirectory of f.workspace.repositoryDirectories) {
    await removeManagerRepository(assignment, repositoryDirectory, directory);
  }
  assignment = { ...assignment, repositoryDirectories: [] };
  doubles.assignment.mockResolvedValue(assignment);
  await refreshSnapshot(client, connections[0]!);
  await waitFor(() => {
    expect(app.lastFrame()).toContain(saved.objective);
    expect(app.lastFrame()).toContain(saved.targets[0]!.targetSha);
    expect(app.lastFrame()).toContain(f.run.id);
    expect(app.lastFrame()).toMatch(/unknown|unavailable|not (?:available|loaded)/iu);
  });
  expect(displayedGoals(client)).toEqual([]);
  expect(displayedEpics(client)).toMatchObject([{ epic: saved, memberProgress: [] }]);
  expect(await getEpic(f.context)).toEqual(saved);
});

it('restores completed Epic history after repository removal without reading removed member goals', async () => {
  const f = await seedEpicSnapshot();
  for (const repositoryDirectory of assignment.repositoryDirectories) {
    await removeWorkspaceRepository(directory, f.workspace.id, repositoryDirectory);
  }
  assignment = { ...assignment, repositoryDirectories: [] };
  doubles.assignment.mockResolvedValue(assignment);
  const reads = vi.spyOn(daemonFiles, 'readPrivateFile');
  await client.connect(); await complete();
  expect(displayedEpics(client)).toMatchObject([{ epic: { ...f.completed,
    currentEvidence: { id: f.run.id } } }]);
  expect(reads.mock.calls.filter(([path]) => basename(path) === 'goal.json')).toEqual([]);
  expect(displayedGoals(client)).toEqual([]);
});

it('does not commit the delta baseline after a later Epic read failure and resends the repaired change', async () => {
  const f = await seedEpicSnapshot();
  const later = { ...epicRecord(), id: '950e8400-e29b-41d4-a716-446655440000', workspaceId: f.workspace.id };
  await new EpicStore(directory, f.workspace.id).create(later);
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  expect(displayedEpics(client)).toHaveLength(2);
  await updateEpicDefinition({ ...f.context, changes: { objective: 'Changed before later read failure' }, reason: 'Update objective' });
  const path = join(directory, 'workspaces', f.workspace.id, 'epics', later.id, 'epic.json');
  writeFileSync(path, '{');
  await client.refresh();
  await waitFor(() => expect(client.getSnapshot().readStatus).toBe('incomplete'));
  expect(displayedEpics(client)).toMatchObject([{ epic: { id: f.completed.id, objective: 'Changed before later read failure' } }, { epic: later }]);
  writeFileSync(path, JSON.stringify(later));
  const repaired = await refreshSnapshot(client, connections.at(-1)!);
  expect(repaired.items.filter((item) => item.kind === 'epic')).toMatchObject([{ epic: { id: f.completed.id, objective: 'Changed before later read failure' } }]);
  expect(displayedEpics(client)).toMatchObject([{ epic: { id: f.completed.id, objective: 'Changed before later read failure' } }, { epic: later }]);
  expect((await refreshSnapshot(client, connections.at(-1)!)).items).toEqual([]);
});

it('rejects an Epic from another workspace before replacing the existing item and accepts a repaired transfer', async () => {
  const f = await seedEpicSnapshot();
  const connections = observeIpcConnections();
  await client.connect(); await complete();
  expect(displayedEpics(client)).toHaveLength(1);
  const before = displayedEpics(client);
  const transfer = frames.conversationTransferFrames;
  const foreignWorkspaceId = randomUUID();
  const corrupted = vi.spyOn(frames, 'conversationTransferFrames').mockImplementation((id, metadata, purpose, items) =>
    transfer(id, metadata, purpose, (async function* () {
      for await (const item of items) {
        if (purpose === 'snapshot' && typeof item === 'object' && item !== null && 'kind' in item && item.kind === 'epic'
          && 'epic' in item && typeof item.epic === 'object' && item.epic !== null) {
          yield { ...item, epic: { ...item.epic, workspaceId: foreignWorkspaceId } };
        } else yield item;
      }
    })()));
  await updateEpicDefinition({ ...f.context, changes: { objective: '転送中に改訂した目的' }, reason: '目的を改訂する' });
  await client.refresh();
  await waitFor(() => expect(client.getSnapshot().readStatus).toBe('incomplete'));
  expect(displayedEpics(client)).toEqual(before);
  corrupted.mockRestore();
  await waitFor(() => expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete' }));
  await refreshSnapshot(client, connections.at(-1)!);
  expect(displayedEpics(client)).toMatchObject([{ epic: { id: f.completed.id, workspaceId: f.workspace.id,
    objective: '転送中に改訂した目的' } }]);
});
